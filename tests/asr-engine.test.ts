import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AsrEngine } from "../src/asr-engine.js";

const execFileAsync = promisify(execFile);

function resolvePythonBin(): string {
  for (const candidate of ["python3", "python"]) {
    const res = spawnSync(candidate, ["-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8",
    });
    if (res.status === 0 && res.stdout.trim() === "3") {
      return candidate;
    }
  }
  throw new Error("Python 3 interpreter not found on PATH");
}

const PY = resolvePythonBin();

describe("AsrEngine", () => {
  let tmpDir: string;
  let audioFile: string;
  let fakeModelDir: string;
  let mockWorkerPath: string;
  let engine: AsrEngine | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wapi-asr-test-"));
    audioFile = path.join(tmpDir, "voice.ogg");
    fs.writeFileSync(audioFile, Buffer.from("OggS-dummy-audio-payload"));

    fakeModelDir = path.join(tmpDir, "model");
    fs.mkdirSync(fakeModelDir, { recursive: true });
    fs.writeFileSync(path.join(fakeModelDir, "model.bin"), Buffer.from("weights"));

    mockWorkerPath = path.join(tmpDir, "mock_worker.py");
    fs.writeFileSync(
      mockWorkerPath,
      [
        "import json, os, sys, time",
        "pid = os.getpid()",
        "print(json.dumps({'type': 'ready', 'pid': pid}), flush=True)",
        "for raw in sys.stdin:",
        "    line = raw.strip()",
        "    if not line: continue",
        "    req = json.loads(line)",
        "    ap = req.get('audioPath', '')",
        "    if 'crash' in ap:",
        "        sys.exit(42)",
        "    if 'slow' in ap:",
        "        time.sleep(0.15)",
        "    text = f\"heard:{os.path.basename(ap)}:lang={req.get('language')}:pid={pid}\"",
        "    print(json.dumps({",
        "        'id': req['id'],",
        "        'ok': True,",
        "        'text': text,",
        "        'language': req.get('language') or 'en',",
        "        'languageProbability': 0.98,",
        "        'durationSeconds': 2.5,",
        "        'segments': [{'start': 0.0, 'end': 2.5, 'text': text}],",
        "    }), flush=True)",
      ].join("\n"),
      "utf8"
    );
  });

  afterEach(async () => {
    if (engine) {
      await engine.stop();
      engine = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports availability accurately based on enabled flag and model weights", () => {
    const disabled = new AsrEngine({
      enabled: false,
      modelPath: fakeModelDir,
      workerScriptPath: mockWorkerPath,
    });
    expect(disabled.isAvailable()).toBe(false);

    const missingModel = new AsrEngine({
      enabled: true,
      modelPath: path.join(tmpDir, "does-not-exist"),
      workerScriptPath: mockWorkerPath,
    });
    expect(missingModel.isAvailable()).toBe(false);

    const available = new AsrEngine({
      enabled: true,
      modelPath: fakeModelDir,
      workerScriptPath: mockWorkerPath,
    });
    expect(available.isAvailable()).toBe(true);
  });

  it("lazily spawns Python worker, reuses it across sequential jobs, and serializes concurrent calls", async () => {
    const slowFile = path.join(tmpDir, "slow-clip.ogg");
    fs.writeFileSync(slowFile, Buffer.from("OggS-slow"));

    engine = new AsrEngine({
      enabled: true,
      modelPath: fakeModelDir,
      workerScriptPath: mockWorkerPath,
      pythonBin: PY,
      port: 0,
      defaultLanguage: "id",
    });

    expect(engine.hasWarmWorker()).toBe(false);

    const [r1, r2] = await Promise.all([
      engine.transcribe({ audioPath: slowFile }),
      engine.transcribe({ audioPath: audioFile, language: "en" }),
    ]);

    expect(engine.hasWarmWorker()).toBe(true);
    expect(r1.text).toContain("heard:slow-clip.ogg:lang=id:");
    expect(r2.text).toContain("heard:voice.ogg:lang=en:");

    // Same worker PID proves single warm worker instance reused serially
    const pid1 = r1.text.split(":pid=")[1];
    const pid2 = r2.text.split(":pid=")[1];
    expect(pid1).toBe(pid2);
  });

  it("recovers automatically after a worker crash on subsequent requests", async () => {
    const crashFile = path.join(tmpDir, "crash-clip.ogg");
    fs.writeFileSync(crashFile, Buffer.from("OggS-crash"));

    engine = new AsrEngine({
      enabled: true,
      modelPath: fakeModelDir,
      workerScriptPath: mockWorkerPath,
      pythonBin: PY,
      port: 0,
    });

    const first = await engine.transcribe({ audioPath: audioFile });
    const firstPid = first.text.split(":pid=")[1];

    await expect(engine.transcribe({ audioPath: crashFile })).rejects.toThrow(/exited/);

    const recovered = await engine.transcribe({ audioPath: audioFile });
    const secondPid = recovered.text.split(":pid=")[1];
    expect(secondPid).not.toBe(firstPid);
  });

  it("exposes loopback HTTP /health + /transcribe, enforces size limits, and serves wapi-asr CLI", async () => {
    engine = new AsrEngine({
      enabled: true,
      modelPath: fakeModelDir,
      workerScriptPath: mockWorkerPath,
      pythonBin: PY,
      ephemeralPort: true,
      maxAudioBytes: 2048,
    });
    await engine.start();
    const port = engine.getPort();
    expect(port).toBeGreaterThan(0);

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; available: boolean };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.available).toBe(true);

    // Oversized file should return 413 cleanly
    const bigFile = path.join(tmpDir, "too-big.ogg");
    fs.writeFileSync(bigFile, Buffer.alloc(4096, 1));
    const bigRes = await fetch(`http://127.0.0.1:${port}/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audioPath: bigFile }),
    });
    expect(bigRes.status).toBe(413);

    // Run real wapi-asr CLI asynchronously so the in-process HTTP server event loop stays active
    const outFile = path.join(tmpDir, "transcript.txt");
    const cliRes = await execFileAsync(
      PY,
      [
        path.resolve("scripts/wapi-asr"),
        audioFile,
        "--lang",
        "id",
        "--timestamps",
        "--out",
        outFile,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ASR_PORT: String(port),
          ASR_ENABLED: "true",
        },
      }
    );
    expect(cliRes.stdout).toContain("Wrote transcription");
    const saved = fs.readFileSync(outFile, "utf8");
    expect(saved).toContain("[00:00 --> 00:02] heard:voice.ogg:lang=id:");
  });
});
