import { ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

export interface AsrSegment {
  start: number;
  end: number;
  text: string;
}

export interface AsrTranscriptionResult {
  text: string;
  language: string;
  languageProbability: number;
  durationSeconds: number;
  segments: AsrSegment[];
}

export interface AsrTranscribeOptions {
  audioPath: string;
  language?: string | null;
  initialPrompt?: string | null;
}

export interface AsrEngineOptions {
  enabled: boolean;
  modelPath: string;
  computeType?: string;
  cpuThreads?: number;
  maxAudioSeconds?: number;
  maxAudioBytes?: number;
  idleUnloadMinutes?: number;
  /** Loopback HTTP port (default 18791). Set to 0 to skip HTTP server startup. */
  port?: number;
  /** Bind to an ephemeral port (overrides port > 0 for isolated unit tests). */
  ephemeralPort?: boolean;
  defaultLanguage?: string;
  pythonBin?: string;
  workerScriptPath?: string;
  modelExistsFn?: (modelPath: string) => boolean;
  transcribeOverrideFn?: (options: AsrTranscribeOptions) => Promise<AsrTranscriptionResult>;
}

interface PendingJob {
  id: string;
  resolve: (result: AsrTranscriptionResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function resolveDefaultPythonBin(): string {
  for (const candidate of ["python3", "python"]) {
    const res = spawnSync(candidate, ["-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout.trim() === "3") {
      return candidate;
    }
  }
  return "python3";
}

function resolveDefaultWorkerScript(): string {
  const fromCwd = path.resolve(process.cwd(), "scripts", "wapi-asr-worker.py");
  if (fs.existsSync(fromCwd)) {
    return fromCwd;
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(moduleDir, "..", "scripts", "wapi-asr-worker.py");
}

function defaultModelExists(modelPath: string): boolean {
  if (!modelPath) return false;
  try {
    return fs.statSync(modelPath).isDirectory() && fs.statSync(path.join(modelPath, "model.bin")).isFile();
  } catch {
    return false;
  }
}

export class AsrEngine {
  private readonly enabled: boolean;
  private readonly modelPath: string;
  private readonly computeType: string;
  private readonly cpuThreads: number;
  private readonly maxAudioSeconds: number;
  private readonly maxAudioBytes: number;
  private readonly idleUnloadMinutes: number;
  private configuredPort: number;
  private readonly ephemeralPort: boolean;
  private readonly defaultLanguage?: string;
  private readonly pythonBin?: string;
  private readonly workerScriptPath: string;
  private readonly modelExistsFn: (modelPath: string) => boolean;
  private readonly transcribeOverrideFn?: (options: AsrTranscribeOptions) => Promise<AsrTranscriptionResult>;

  private server: http.Server | null = null;
  private boundPort = 0;

  private worker: ChildProcessWithoutNullStreams | null = null;
  private workerReadyPromise: Promise<void> | null = null;
  private pendingJob: PendingJob | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private queueTail: Promise<void> = Promise.resolve();
  private stopping = false;

  constructor(options: AsrEngineOptions) {
    this.enabled = options.enabled;
    this.modelPath = options.modelPath;
    this.computeType = options.computeType ?? "int8";
    this.cpuThreads = Math.max(1, options.cpuThreads ?? 6);
    this.maxAudioSeconds = Math.max(10, options.maxAudioSeconds ?? 600);
    this.maxAudioBytes = Math.max(1024, options.maxAudioBytes ?? 25 * 1024 * 1024);
    this.idleUnloadMinutes = Math.max(0, options.idleUnloadMinutes ?? 10);
    this.configuredPort = options.port ?? 18791;
    this.ephemeralPort = options.ephemeralPort ?? false;
    this.defaultLanguage = options.defaultLanguage?.trim() || undefined;
    this.pythonBin = options.pythonBin;
    this.workerScriptPath = options.workerScriptPath ?? resolveDefaultWorkerScript();
    this.modelExistsFn = options.modelExistsFn ?? defaultModelExists;
    this.transcribeOverrideFn = options.transcribeOverrideFn;
  }

  isAvailable(): boolean {
    if (!this.enabled) return false;
    if (this.transcribeOverrideFn) return true;
    return this.modelExistsFn(this.modelPath) && fs.existsSync(this.workerScriptPath);
  }

  getPort(): number {
    return this.boundPort;
  }

  getMaxAudioSeconds(): number {
    return this.maxAudioSeconds;
  }

  getMaxAudioBytes(): number {
    return this.maxAudioBytes;
  }

  hasWarmWorker(): boolean {
    return this.worker !== null && !this.worker.killed;
  }

  async start(): Promise<void> {
    this.stopping = false;
    if (!this.isAvailable()) {
      return;
    }
    if (!this.ephemeralPort && this.configuredPort <= 0) {
      return;
    }
    if (this.server) {
      return;
    }

    const srv = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      const listenPort = this.ephemeralPort ? 0 : this.configuredPort;
      srv.listen(listenPort, "127.0.0.1", () => {
        srv.off("error", reject);
        const addr = srv.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : listenPort;
        this.server = srv;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearIdleTimer();

    if (this.pendingJob) {
      clearTimeout(this.pendingJob.timer);
      this.pendingJob.reject(new Error("ASR engine stopped"));
      this.pendingJob = null;
    }

    this.killWorker();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.boundPort = 0;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }

  async transcribe(options: AsrTranscribeOptions): Promise<AsrTranscriptionResult> {
    if (!this.isAvailable()) {
      throw new Error("Offline ASR is unavailable (disabled or model weights missing)");
    }

    const resolvedPath = path.resolve(options.audioPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      throw new Error(`Audio file not found: ${resolvedPath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Audio path is not a file: ${resolvedPath}`);
    }
    if (stat.size > this.maxAudioBytes) {
      throw new Error(
        `Audio file exceeds max size limit (${stat.size} bytes > ${this.maxAudioBytes} bytes)`
      );
    }

    const effectiveLanguage =
      options.language === undefined ? (this.defaultLanguage ?? null) : (options.language?.trim() || null);
    const effectivePrompt = options.initialPrompt?.trim() || null;

    // Serialize all inference jobs strictly 1-at-a-time (FIFO) so CPU threads and RAM stay bounded.
    const runTask = async (): Promise<AsrTranscriptionResult> => {
      if (this.stopping) {
        throw new Error("ASR engine is stopping");
      }
      this.clearIdleTimer();
      try {
        if (this.transcribeOverrideFn) {
          return await this.transcribeOverrideFn({
            audioPath: resolvedPath,
            language: effectiveLanguage,
            initialPrompt: effectivePrompt,
          });
        }
        return await this.runOnWorker({
          audioPath: resolvedPath,
          language: effectiveLanguage,
          initialPrompt: effectivePrompt,
        });
      } finally {
        if (!this.stopping) {
          this.scheduleIdleUnload();
        }
      }
    };

    const next = this.queueTail.then(runTask, runTask);
    this.queueTail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    if (this.idleUnloadMinutes <= 0 || !this.worker) {
      return;
    }
    const ms = Math.round(this.idleUnloadMinutes * 60_000);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.pendingJob) {
        this.killWorker();
      }
    }, ms);
    this.idleTimer.unref?.();
  }

  private killWorker(): void {
    const proc = this.worker;
    this.worker = null;
    this.workerReadyPromise = null;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const forceTimer = setTimeout(() => {
      if (!proc.killed) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1500);
    forceTimer.unref?.();
  }

  private async ensureWorker(): Promise<ChildProcessWithoutNullStreams> {
    if (this.worker && this.workerReadyPromise && !this.worker.killed) {
      await this.workerReadyPromise;
      if (this.worker && !this.worker.killed) {
        return this.worker;
      }
    }

    const py = this.pythonBin ?? resolveDefaultPythonBin();
    const child = spawn(
      py,
      [
        this.workerScriptPath,
        "--model-path",
        this.modelPath,
        "--compute-type",
        this.computeType,
        "--cpu-threads",
        String(this.cpuThreads),
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1",
          PYTHONUNBUFFERED: "1",
        },
      }
    );

    this.worker = child;
    const stderrChunks: string[] = [];
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
      if (stderrChunks.length > 20) stderrChunks.shift();
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

    let readyResolved = false;
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    this.workerReadyPromise = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    const startupTimer = setTimeout(() => {
      if (!readyResolved) {
        readyResolved = true;
        this.killWorker();
        rejectReady(new Error("ASR worker timed out during model initialization"));
      }
    }, 120_000);
    startupTimer.unref?.();

    rl.on("line", (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "ready") {
        if (!readyResolved) {
          readyResolved = true;
          clearTimeout(startupTimer);
          resolveReady();
        }
        return;
      }

      if (msg.type === "startup_error") {
        const errMsg = typeof msg.error === "string" ? msg.error : "ASR worker startup error";
        if (!readyResolved) {
          readyResolved = true;
          clearTimeout(startupTimer);
          this.killWorker();
          rejectReady(new Error(errMsg));
        }
        return;
      }

      const id = typeof msg.id === "string" ? msg.id : null;
      if (this.pendingJob && id === this.pendingJob.id) {
        const job = this.pendingJob;
        this.pendingJob = null;
        clearTimeout(job.timer);
        if (msg.ok === true) {
          const segmentsRaw = Array.isArray(msg.segments) ? msg.segments : [];
          const segments: AsrSegment[] = segmentsRaw.map((s) => {
            const seg = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
            return {
              start: Number(seg.start ?? 0),
              end: Number(seg.end ?? 0),
              text: typeof seg.text === "string" ? seg.text : "",
            };
          });
          job.resolve({
            text: typeof msg.text === "string" ? msg.text : "",
            language: typeof msg.language === "string" ? msg.language : "",
            languageProbability: Number(msg.languageProbability ?? 0),
            durationSeconds: Number(msg.durationSeconds ?? 0),
            segments,
          });
        } else {
          const errStr = typeof msg.error === "string" ? msg.error : "ASR transcription failed";
          job.reject(new Error(errStr));
        }
      }
    });

    child.once("exit", (code, signal) => {
      rl.close();
      const stderrSummary = stderrChunks.join("").trim();
      const exitDesc = `ASR worker exited (code=${code}, signal=${signal})${stderrSummary ? `: ${stderrSummary.slice(-400)}` : ""}`;
      if (this.worker === child) {
        this.worker = null;
        this.workerReadyPromise = null;
      }
      if (!readyResolved) {
        readyResolved = true;
        clearTimeout(startupTimer);
        rejectReady(new Error(exitDesc));
      }
      if (this.pendingJob) {
        const job = this.pendingJob;
        this.pendingJob = null;
        clearTimeout(job.timer);
        job.reject(new Error(exitDesc));
      }
    });

    await this.workerReadyPromise;
    return child;
  }

  private async runOnWorker(options: {
    audioPath: string;
    language: string | null;
    initialPrompt: string | null;
  }): Promise<AsrTranscriptionResult> {
    const child = await this.ensureWorker();
    const id = randomUUID();
    const timeoutMs = Math.max(120_000, this.maxAudioSeconds * 3 * 1000);

    return await new Promise<AsrTranscriptionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingJob && this.pendingJob.id === id) {
          this.pendingJob = null;
        }
        this.killWorker();
        reject(new Error(`ASR worker transcription timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingJob = { id, resolve, reject, timer };
      const payload = JSON.stringify({
        id,
        audioPath: options.audioPath,
        language: options.language,
        initialPrompt: options.initialPrompt,
      });
      child.stdin.write(payload + "\n", (err) => {
        if (err) {
          if (this.pendingJob && this.pendingJob.id === id) {
            clearTimeout(this.pendingJob.timer);
            this.pendingJob = null;
          }
          reject(err);
        }
      });
    });
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };

    try {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && reqUrl.pathname === "/health") {
        sendJson(200, {
          ok: true,
          available: this.isAvailable(),
          workerAlive: this.hasWarmWorker(),
          busy: this.pendingJob !== null,
        });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/transcribe") {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxReqBytes = 64 * 1024;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxReqBytes) {
            sendJson(413, { error: "Request body too large" });
            return;
          }
          chunks.push(buf);
        }

        let body: Record<string, unknown>;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {
          sendJson(400, { error: "Invalid JSON body" });
          return;
        }

        const audioPath = typeof body.audioPath === "string" ? body.audioPath.trim() : "";
        if (!audioPath) {
          sendJson(400, { error: "audioPath is required" });
          return;
        }

        const language =
          body.language === undefined
            ? undefined
            : typeof body.language === "string"
              ? body.language
              : null;
        const initialPrompt =
          typeof body.initialPrompt === "string" ? body.initialPrompt : null;

        try {
          const result = await this.transcribe({ audioPath, language, initialPrompt });
          sendJson(200, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg.includes("exceeds max size") ? 413 : msg.includes("not found") ? 404 : 500;
          sendJson(status, { error: msg });
        }
        return;
      }

      sendJson(404, { error: "Not found" });
    } catch (err) {
      sendJson(500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
