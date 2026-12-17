import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

function runHelper(scriptRelPath: string, args: string[]) {
  return spawnSync(PY, [path.resolve(scriptRelPath), ...args], {
    encoding: "utf8",
  });
}

describe("embedded wapi-* CLI helpers and Dockerfile utilities", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wapi-cli-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("wapi-render validates options, supports --help and --dry-run, and rejects unsupported extensions", () => {
    const helpRes = runHelper("scripts/wapi-render", ["--help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("Render an HTML file");

    const htmlPath = path.join(tmpDir, "card.html");
    fs.writeFileSync(htmlPath, "<h1>Hello</h1>", "utf8");
    const pdfOut = path.join(tmpDir, "out", "card.pdf");

    const dryPdf = runHelper("scripts/wapi-render", [
      htmlPath,
      pdfOut,
      "--landscape",
      "--format",
      "Letter",
      "--dry-run",
    ]);
    expect(dryPdf.status).toBe(0);
    const parsedPdf = JSON.parse(dryPdf.stdout);
    expect(parsedPdf.mode).toBe("pdf");
    expect(parsedPdf.landscape).toBe(true);
    expect(parsedPdf.format).toBe("Letter");
    expect(parsedPdf.sourceKind).toBe("file");

    const pngOut = path.join(tmpDir, "shot.png");
    const dryShot = runHelper("scripts/wapi-render", [
      "https://example.com",
      pngOut,
      "--width",
      "1440",
      "--full-page",
      "--dry-run",
    ]);
    expect(dryShot.status).toBe(0);
    const parsedShot = JSON.parse(dryShot.stdout);
    expect(parsedShot.mode).toBe("screenshot");
    expect(parsedShot.fullPage).toBe(true);
    expect(parsedShot.width).toBe(1440);
    expect(parsedShot.sourceKind).toBe("url");

    const badExt = runHelper("scripts/wapi-render", ["-", path.join(tmpDir, "bad.txt"), "--dry-run"]);
    expect(badExt.status).toBe(2);
    expect(badExt.stderr).toContain("Unsupported output extension");
  });

  it("wapi-tts resolves en/id presets, --voice, --file, and --dry-run JSON cleanly", () => {
    const helpRes = runHelper("scripts/wapi-tts", ["--help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("edge-tts");

    const mp3Out = path.join(tmpDir, "voice.mp3");
    const dryEn = runHelper("scripts/wapi-tts", ["Hello world", mp3Out, "--dry-run"]);
    expect(dryEn.status).toBe(0);
    const parsedEn = JSON.parse(dryEn.stdout);
    expect(parsedEn.voice).toBe("en-US-AriaNeural");
    expect(parsedEn.textLength).toBe(11);

    const textFile = path.join(tmpDir, "script.txt");
    fs.writeFileSync(textFile, "Selamat pagi tim!", "utf8");
    const dryId = runHelper("scripts/wapi-tts", ["--file", textFile, "--lang", "id", mp3Out, "--dry-run"]);
    expect(dryId.status).toBe(0);
    expect(JSON.parse(dryId.stdout).voice).toBe("id-ID-GadisNeural");

    const customVoice = runHelper("scripts/wapi-tts", [
      "Custom voice check",
      mp3Out,
      "--voice",
      "id-ID-ArdiNeural",
      "--dry-run",
    ]);
    expect(customVoice.status).toBe(0);
    expect(JSON.parse(customVoice.stdout).voice).toBe("id-ID-ArdiNeural");

    const emptyErr = runHelper("scripts/wapi-tts", ["   ", mp3Out, "--dry-run"]);
    expect(emptyErr.status).toBe(2);
  });

  it("wapi-transcript cleans rolling VTT captions, strips inline tags/entities, deduplicates lines, and supports --max-chars & --out", () => {
    const helpRes = runHelper("scripts/wapi-transcript", ["--help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("yt-dlp");

    const vttPath = path.join(tmpDir, "sample.en.vtt");
    fs.writeFileSync(
      vttPath,
      [
        "WEBVTT",
        "Kind: captions",
        "Language: en",
        "",
        "1",
        "00:00:00.000 --> 00:00:02.000 align:start position:0%",
        "<00:00:00.100><c>Welcome to</c> WAPI &amp; friends",
        "",
        "2",
        "00:00:02.000 --> 00:00:04.000",
        "Welcome to WAPI &amp; friends",
        "Welcome to WAPI &amp; friends today!",
        "",
        "3",
        "00:00:04.000 --> 00:00:06.000",
        "Second paragraph &nbsp; clean text.",
      ].join("\n"),
      "utf8"
    );

    const outTxt = path.join(tmpDir, "clean.txt");
    const cleanRes = runHelper("scripts/wapi-transcript", ["--clean-vtt", vttPath, "--out", outTxt]);
    expect(cleanRes.status).toBe(0);
    const cleaned = fs.readFileSync(outTxt, "utf8").trim();
    expect(cleaned).toBe("Welcome to WAPI & friends today!\nSecond paragraph clean text.");

    const capped = runHelper("scripts/wapi-transcript", ["--clean-vtt", vttPath, "--max-chars", "28"]);
    expect(capped.status).toBe(0);
    expect(capped.stdout).toContain("...[truncated]");
  });

  it("wapi-asr and wapi-asr-worker.py support --help, --dry-run, and valid argument handling", () => {
    const helpRes = runHelper("scripts/wapi-asr", ["--help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("wapi-asr");
    expect(helpRes.stdout).toContain("large-v3-turbo");

    const sampleAudio = path.join(tmpDir, "note.ogg");
    const outTxt = path.join(tmpDir, "out.txt");
    const dryRes = runHelper("scripts/wapi-asr", [
      sampleAudio,
      "--lang",
      "id",
      "--prompt",
      "WAPI project",
      "--timestamps",
      "--out",
      outTxt,
      "--dry-run",
    ]);
    expect(dryRes.status).toBe(0);
    const parsed = JSON.parse(dryRes.stdout);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.language).toBe("id");
    expect(parsed.prompt).toBe("WAPI project");
    expect(parsed.timestamps).toBe(true);
    expect(parsed.out).toBe(path.resolve(outTxt));

    const autoDry = runHelper("scripts/wapi-asr", [sampleAudio, "--lang", "auto", "--direct", "--dry-run"]);
    expect(autoDry.status).toBe(0);
    const parsedAuto = JSON.parse(autoDry.stdout);
    expect(parsedAuto.language).toBeNull();
    expect(parsedAuto.direct).toBe(true);
    expect(parsedAuto.daemonUrl).toBeNull();

    const missingFile = runHelper("scripts/wapi-asr", [path.join(tmpDir, "missing.ogg")]);
    expect(missingFile.status).toBe(2);
    expect(missingFile.stderr).toContain("Input file not found");

    const workerDry = runHelper("scripts/wapi-asr-worker.py", [
      "--model-path",
      tmpDir,
      "--compute-type",
      "int8",
      "--cpu-threads",
      "4",
      "--dry-run",
    ]);
    expect(workerDry.status).toBe(0);
    const parsedWorker = JSON.parse(workerDry.stdout);
    expect(parsedWorker.computeType).toBe("int8");
    expect(parsedWorker.cpuThreads).toBe(4);
    expect(parsedWorker.offline).toBe(true);
    expect(parsedWorker.task).toBe("transcribe");
  });

  it("embeds all Groups 1-3 packages and wapi-* helpers in Dockerfile with executable permissions", () => {
    const dockerfile = fs.readFileSync(path.resolve("Dockerfile"), "utf8");

    for (const aptPkg of [
      "qrencode",
      "zbar-tools",
      "graphviz",
      "fonts-dejavu-core",
      "fonts-noto-color-emoji",
    ]) {
      expect(dockerfile).toContain(aptPkg);
    }

    for (const pyPkg of [
      "edge-tts",
      "yt-dlp",
      "pdfplumber",
      "pymupdf",
      "python-docx",
      "python-pptx",
      "icalendar",
      "dateparser",
      "duckdb",
    ]) {
      expect(dockerfile).toContain(pyPkg);
    }

    for (const bin of ["wapi-hook", "wapi-render", "wapi-tts", "wapi-transcript", "wapi-asr"]) {
      expect(dockerfile).toContain(`scripts/${bin}`);
      expect(dockerfile).toContain(`/usr/local/bin/${bin}`);
    }

    expect(dockerfile).toContain("ARG ENABLE_ASR=true");
    expect(dockerfile).toContain("deepdml/faster-whisper-large-v3-turbo-ct2");
    expect(dockerfile).toContain("4df90f75321148c3a29a9e2351b7ddf8f5b115a8");
    expect(dockerfile).toContain("faster-whisper");
    expect(dockerfile).toContain("scripts/wapi-asr-worker.py");
    expect(dockerfile).toContain("/app/scripts/wapi-asr-worker.py");

    // Syntax check python scripts in-memory cleanly (avoids writing __pycache__)
    for (const script of [
      "scripts/wapi-render",
      "scripts/wapi-tts",
      "scripts/wapi-transcript",
      "scripts/wapi-asr",
      "scripts/wapi-asr-worker.py",
    ]) {
      const code = `import ast, pathlib; ast.parse(pathlib.Path(r"${path.resolve(script)}").read_text(encoding="utf-8"))`;
      expect(() => execFileSync(PY, ["-c", code])).not.toThrow();
    }
  });
});
