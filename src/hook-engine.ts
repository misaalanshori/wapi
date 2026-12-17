import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import http from "node:http";
import { HooksDatabase, type HookMode, type HookRecord } from "./hooks-db.js";
import type { SessionRegistry } from "./session-registry.js";

export type HookFireReason = "triggered" | "timeout" | "catch_up";

export interface HookFireEvent {
  sessionId: string;
  chatJid: string;
  hookId: string;
  prompt: string;
  reason: HookFireReason;
}

export interface HookEngineOptions {
  dataDir: string;
  registry: SessionRegistry;
  tz?: string;
  host?: string;
  port?: number;
  maxHooksPerSession?: number;
  minHookCooldownSeconds?: number;
  defaultHookTtlSeconds?: number;
  minTtlSeconds?: number;
  maxBodyBytes?: number;
  inlinePayloadMaxChars?: number;
  onFire: (item: HookFireEvent) => Promise<void> | void;
}

interface TokenIndexEntry {
  sessionId: string;
  expiresAtMs: number;
  notifyOnTimeout: boolean;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload exceeds maximum allowed size");
  }
}

const HOOK_PATH_REGEX = /^\/hooks\/(hk_[a-f0-9]{32})$/;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

export class HookEngine {
  private readonly dataDir: string;
  private readonly registry: SessionRegistry;
  private readonly tz: string;
  private readonly host: string;
  private readonly configuredPort: number;
  private readonly maxHooksPerSession: number;
  private readonly minHookCooldownSeconds: number;
  private readonly defaultHookTtlSeconds: number;
  private readonly minTtlSeconds: number;
  private readonly maxBodyBytes: number;
  private readonly inlinePayloadMaxChars: number;
  private readonly onFire: (item: HookFireEvent) => Promise<void> | void;

  private readonly tokenIndex = new Map<string, TokenIndexEntry>();
  private readonly inFlightTriggers = new Set<string>();
  private server: http.Server | null = null;
  private boundPort: number;
  private expiryTimer: NodeJS.Timeout | null = null;
  private isStopped = false;
  private isSweeping = false;
  private needsResweep = false;

  constructor(options: HookEngineOptions) {
    this.dataDir = options.dataDir;
    this.registry = options.registry;
    this.tz = options.tz || "UTC";
    this.host = options.host || "127.0.0.1";
    this.configuredPort = options.port ?? 18790;
    this.boundPort = this.configuredPort;
    this.maxHooksPerSession = options.maxHooksPerSession ?? 25;
    this.minHookCooldownSeconds = options.minHookCooldownSeconds ?? 15;
    this.defaultHookTtlSeconds = options.defaultHookTtlSeconds ?? 86400;
    this.minTtlSeconds = options.minTtlSeconds ?? 1;
    this.maxBodyBytes = options.maxBodyBytes ?? 262_144;
    this.inlinePayloadMaxChars = options.inlinePayloadMaxChars ?? 8000;
    this.onFire = options.onFire;
  }

  private getSessionHooksDbPath(sessionId: string): string {
    return path.join(this.dataDir, "sessions", sessionId, "hooks.sqlite");
  }

  private async openSessionDb(sessionId: string): Promise<HooksDatabase> {
    const sessionDir = path.join(this.dataDir, "sessions", sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    return new HooksDatabase(path.join(sessionDir, "hooks.sqlite"));
  }

  getBaseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  getHookUrl(hookId: string): string {
    return `${this.getBaseUrl()}/hooks/${hookId}`;
  }

  async start(): Promise<void> {
    this.isStopped = false;
    this.tokenIndex.clear();

    const sessionsDir = path.join(this.dataDir, "sessions");
    try {
      const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          await this.loadSessionHooks(entry.name);
        }
      }
    } catch {
      // No sessions directory yet
    }

    await this.startHttpServer();
    await this.sweepExpired();
    this.armExpiryTimer();
  }

  private async loadSessionHooks(sessionId: string): Promise<void> {
    const dbPath = this.getSessionHooksDbPath(sessionId);
    try {
      await fs.access(dbPath);
    } catch {
      return;
    }

    const db = new HooksDatabase(dbPath);
    try {
      const active = db.listActiveHooks();
      for (const rec of active) {
        this.tokenIndex.set(rec.id, {
          sessionId,
          expiresAtMs: new Date(rec.expiresAt).getTime(),
          notifyOnTimeout: rec.notifyOnTimeout === 1,
        });
      }
    } finally {
      db.close();
    }
  }

  private startHttpServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch(() => {
          if (!res.headersSent) {
            this.sendJson(res, 500, { error: "Internal server error" });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
      });

      const onError = (err: Error) => {
        srv.removeListener("listening", onListening);
        reject(err);
      };

      const onListening = () => {
        srv.removeListener("error", onError);
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        this.server = srv;
        resolve();
      };

      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(this.configuredPort, this.host);
    });
  }

  async stop(): Promise<void> {
    this.isStopped = true;
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.tokenIndex.clear();

    const srv = this.server;
    this.server = null;
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }

  async createHook(
    sessionId: string,
    params: {
      prompt: string;
      label?: string;
      mode?: HookMode;
      ttlSeconds?: number;
      cooldownSeconds?: number;
      maxFires?: number;
      notifyOnTimeout?: boolean;
    }
  ): Promise<{ record: HookRecord; url: string }> {
    const trimmedPrompt = params.prompt?.trim();
    if (!trimmedPrompt) {
      throw new Error("Missing required 'prompt' parameter for hook");
    }

    const mode: HookMode = params.mode ?? "once";
    const ttlSeconds = params.ttlSeconds ?? this.defaultHookTtlSeconds;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < this.minTtlSeconds) {
      throw new Error(`Invalid ttlSeconds: must be >= ${this.minTtlSeconds}`);
    }

    let cooldownSeconds = params.cooldownSeconds ?? (mode === "persistent" ? this.minHookCooldownSeconds : 0);
    if (mode === "persistent") {
      if (!Number.isFinite(cooldownSeconds) || cooldownSeconds < this.minHookCooldownSeconds) {
        throw new Error(
          `Persistent hook cooldownSeconds must be >= ${this.minHookCooldownSeconds}s (got ${cooldownSeconds})`
        );
      }
    } else {
      cooldownSeconds = 0;
    }

    if (params.maxFires !== undefined && (!Number.isInteger(params.maxFires) || params.maxFires < 1)) {
      throw new Error("Invalid maxFires: must be a positive integer");
    }

    await this.sweepExpiredForSession(sessionId);

    const db = await this.openSessionDb(sessionId);
    try {
      const current = db.listActiveHooks();
      if (current.length >= this.maxHooksPerSession) {
        throw new Error(
          `Maximum hooks limit (${this.maxHooksPerSession}) reached for this session. Cancel existing hooks before creating new ones.`
        );
      }

      const id = `hk_${crypto.randomBytes(16).toString("hex")}`;
      const expiresAtMs = Date.now() + Math.round(ttlSeconds * 1000);
      const expiresAt = new Date(expiresAtMs).toISOString();

      const record = db.createHook({
        id,
        label: params.label?.trim() || null,
        mode,
        prompt: trimmedPrompt,
        expiresAt,
        cooldownSeconds,
        maxFires: mode === "once" ? 1 : (params.maxFires ?? null),
        notifyOnTimeout: Boolean(params.notifyOnTimeout),
      });

      this.tokenIndex.set(id, {
        sessionId,
        expiresAtMs,
        notifyOnTimeout: record.notifyOnTimeout === 1,
      });
      this.armExpiryTimer();

      return { record, url: this.getHookUrl(id) };
    } finally {
      db.close();
    }
  }

  async listHooks(sessionId: string): Promise<HookRecord[]> {
    await this.sweepExpiredForSession(sessionId);
    const dbPath = this.getSessionHooksDbPath(sessionId);
    try {
      await fs.access(dbPath);
    } catch {
      return [];
    }
    const db = new HooksDatabase(dbPath);
    try {
      return db.listActiveHooks();
    } finally {
      db.close();
    }
  }

  async cancelHook(sessionId: string, hookId: string): Promise<boolean> {
    const dbPath = this.getSessionHooksDbPath(sessionId);
    try {
      await fs.access(dbPath);
    } catch {
      return false;
    }
    const db = new HooksDatabase(dbPath);
    try {
      const cancelled = db.cancelHook(hookId);
      if (cancelled) {
        this.tokenIndex.delete(hookId);
        this.armExpiryTimer();
      }
      return cancelled;
    } finally {
      db.close();
    }
  }

  async catchUpSession(sessionId: string): Promise<void> {
    if (this.isStopped) return;
    const regSession = this.registry.findById(sessionId);
    if (!regSession || regSession.status !== "active") {
      return;
    }

    const dbPath = this.getSessionHooksDbPath(sessionId);
    try {
      await fs.access(dbPath);
    } catch {
      return;
    }

    const db = new HooksDatabase(dbPath);
    try {
      const pending = db.listUndeliveredEvents();
      for (const evt of pending) {
        if (this.isStopped) return;
        const latest = this.registry.findById(sessionId);
        if (!latest || latest.status !== "active") {
          return;
        }
        if (!db.claimEventDelivered(evt.id, new Date().toISOString())) {
          continue;
        }
        await this.onFire({
          sessionId,
          chatJid: latest.chatJid,
          hookId: evt.hookId,
          prompt: `(catch-up) ${evt.promptText}`,
          reason: "catch_up",
        });
      }
    } finally {
      db.close();
    }
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const urlObj = new URL(req.url || "/", this.getBaseUrl());

    if (method === "GET" && urlObj.pathname === "/health") {
      this.sendJson(res, 200, { ok: true });
      return;
    }

    const match = HOOK_PATH_REGEX.exec(urlObj.pathname);
    if (!match) {
      this.sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (method !== "POST") {
      this.sendJson(res, 405, { error: "Method not allowed; use POST" });
      return;
    }

    const token = match[1];
    if (this.inFlightTriggers.has(token)) {
      this.sendJson(res, 409, { error: "Hook trigger already in progress" });
      return;
    }

    this.inFlightTriggers.add(token);
    try {
      let rawBody: string;
      try {
        rawBody = await this.readBodyWithLimit(req, this.maxBodyBytes);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          this.sendJson(res, 413, {
            error: `Payload exceeds maximum size of ${this.maxBodyBytes} bytes`,
          });
          return;
        }
        throw err;
      }

      const entry = this.tokenIndex.get(token);
      if (!entry) {
        const persisted = await this.findPersistedHookByToken(token);
        if (!persisted) {
          this.sendJson(res, 404, { error: "Unknown hook token" });
          return;
        }
        this.sendJson(res, 410, { error: `Hook is no longer active (${persisted.status})` });
        return;
      }

      const dbPath = this.getSessionHooksDbPath(entry.sessionId);
      const db = new HooksDatabase(dbPath);
      let updated: HookRecord | null = null;
      let hookRecord: HookRecord | null = null;

      try {
        hookRecord = db.getHook(token);
        if (!hookRecord || hookRecord.status !== "active") {
          this.tokenIndex.delete(token);
          this.sendJson(res, 410, {
            error: `Hook is no longer active (${hookRecord?.status || "missing"})`,
          });
          return;
        }

        const nowMs = Date.now();
        if (new Date(hookRecord.expiresAt).getTime() <= nowMs) {
          db.markExpired(token);
          this.tokenIndex.delete(token);
          this.armExpiryTimer();
          this.sendJson(res, 410, { error: "Hook has expired" });
          return;
        }

        if (hookRecord.mode === "persistent" && hookRecord.cooldownSeconds > 0 && hookRecord.lastFiredAt) {
          const lastFiredMs = new Date(hookRecord.lastFiredAt).getTime();
          const elapsedMs = nowMs - lastFiredMs;
          const cooldownMs = hookRecord.cooldownSeconds * 1000;
          if (elapsedMs < cooldownMs) {
            const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
            res.setHeader("Retry-After", String(retryAfterSec));
            this.sendJson(res, 429, {
              error: `Hook is cooling down; retry in ${retryAfterSec}s`,
              retryAfterSeconds: retryAfterSec,
            });
            return;
          }
        }

        const formatted = await this.formatTriggerPrompt(
          entry.sessionId,
          hookRecord,
          rawBody,
          urlObj,
          String(req.headers["content-type"] || "")
        );

        const firedAtIso = new Date(nowMs).toISOString();
        updated = db.recordFire(token, firedAtIso);
        if (!updated) {
          this.tokenIndex.delete(token);
          this.sendJson(res, 410, { error: "Hook is no longer active" });
          return;
        }

        if (updated.status !== "active") {
          this.tokenIndex.delete(token);
          this.armExpiryTimer();
        }

        const regSession = this.registry.findById(entry.sessionId);
        const remainingFires =
          updated.maxFires !== null && updated.maxFires !== undefined
            ? Math.max(0, updated.maxFires - updated.fireCount)
            : null;

        if (!regSession || regSession.status !== "active") {
          db.enqueuePendingEvent({
            id: `he_${crypto.randomBytes(8).toString("hex")}`,
            hookId: token,
            reason: "triggered",
            promptText: formatted,
          });
          this.sendJson(res, 202, {
            ok: true,
            status: "queued_paused",
            hookId: token,
            remainingFires,
          });
          return;
        }

        this.sendJson(res, 202, {
          ok: true,
          status: "accepted",
          hookId: token,
          remainingFires,
        });

        void Promise.resolve(
          this.onFire({
            sessionId: entry.sessionId,
            chatJid: regSession.chatJid,
            hookId: token,
            prompt: formatted,
            reason: "triggered",
          })
        ).catch(() => {});
      } finally {
        db.close();
      }
    } finally {
      this.inFlightTriggers.delete(token);
    }
  }

  private async findPersistedHookByToken(token: string): Promise<HookRecord | null> {
    const sessionsDir = path.join(this.dataDir, "sessions");
    const entries = await fs.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dbPath = this.getSessionHooksDbPath(entry.name);
      const exists = await fs.access(dbPath).then(() => true).catch(() => false);
      if (!exists) continue;
      const db = new HooksDatabase(dbPath);
      try {
        const rec = db.getHook(token);
        if (rec) return rec;
      } finally {
        db.close();
      }
    }
    return null;
  }

  private async formatTriggerPrompt(
    sessionId: string,
    record: HookRecord,
    rawBody: string,
    urlObj: URL,
    contentType: string
  ): Promise<string> {
    let bodyText = rawBody.trim();
    let fileExt = "txt";

    if (!bodyText && urlObj.searchParams.toString()) {
      const msgParam = urlObj.searchParams.get("message");
      if (urlObj.searchParams.size === 1 && msgParam !== null) {
        bodyText = msgParam;
      } else {
        const obj: Record<string, string> = {};
        for (const [k, v] of urlObj.searchParams.entries()) {
          obj[k] = v;
        }
        bodyText = JSON.stringify(obj, null, 2);
        fileExt = "json";
      }
    } else if (bodyText && (contentType.includes("application/json") || bodyText.startsWith("{") || bodyText.startsWith("["))) {
      try {
        const parsed = JSON.parse(bodyText);
        bodyText = JSON.stringify(parsed, null, 2);
        fileExt = "json";
      } catch {
        // Keep raw body text if not valid JSON
      }
    }

    const headerLines = [
      `[Programmatic Hook Triggered]`,
      `Hook: ${record.label || record.id} (ID: ${record.id}, Mode: ${record.mode}, Tz: ${this.tz})`,
      `Instructions: ${record.prompt}`,
    ];

    if (!bodyText) {
      return `${headerLines.join("\n")}\n\n(No payload body provided.)`;
    }

    if (bodyText.length > this.inlinePayloadMaxChars) {
      const eventsDir = path.join(this.dataDir, "sessions", sessionId, "hook-events");
      await fs.mkdir(eventsDir, { recursive: true });
      const fileName = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${fileExt}`;
      const savedPath = path.join(eventsDir, fileName);
      await fs.writeFile(savedPath, bodyText, "utf8");
      const preview = bodyText.slice(0, this.inlinePayloadMaxChars);
      return [
        ...headerLines,
        "",
        `Payload (truncated from ${bodyText.length} chars; full payload saved at "${savedPath}"):`,
        preview,
      ].join("\n");
    }

    return [...headerLines, "", "Payload:", bodyText].join("\n");
  }

  private async sweepExpiredForSession(sessionId: string): Promise<void> {
    const dbPath = this.getSessionHooksDbPath(sessionId);
    const exists = await fs.access(dbPath).then(() => true).catch(() => false);
    if (!exists) return;

    const nowMs = Date.now();
    const expiredNotifications: HookFireEvent[] = [];
    const db = new HooksDatabase(dbPath);
    try {
      const active = db.listActiveHooks();
      for (const rec of active) {
        if (new Date(rec.expiresAt).getTime() <= nowMs) {
          this.tokenIndex.delete(rec.id);
          const marked = db.markExpired(rec.id);
          if (marked && rec.notifyOnTimeout === 1 && rec.fireCount === 0) {
            const timeoutPrompt = this.formatTimeoutPrompt(rec);
            const regSession = this.registry.findById(sessionId);
            if (!regSession || regSession.status !== "active") {
              db.enqueuePendingEvent({
                id: `he_${crypto.randomBytes(8).toString("hex")}`,
                hookId: rec.id,
                reason: "timeout",
                promptText: timeoutPrompt,
              });
            } else {
              expiredNotifications.push({
                sessionId,
                chatJid: regSession.chatJid,
                hookId: rec.id,
                prompt: timeoutPrompt,
                reason: "timeout",
              });
            }
          }
        }
      }
    } finally {
      db.close();
    }

    for (const evt of expiredNotifications) {
      if (this.isStopped) return;
      await Promise.resolve(this.onFire(evt)).catch(() => {});
    }
  }

  private async sweepExpired(): Promise<void> {
    if (this.isStopped) return;
    if (this.isSweeping) {
      this.needsResweep = true;
      return;
    }

    this.isSweeping = true;
    try {
      do {
        this.needsResweep = false;
        const nowMs = Date.now();
        const dueBySession = new Map<string, string[]>();

        for (const [hookId, entry] of this.tokenIndex.entries()) {
          if (entry.expiresAtMs <= nowMs) {
            let list = dueBySession.get(entry.sessionId);
            if (!list) {
              list = [];
              dueBySession.set(entry.sessionId, list);
            }
            list.push(hookId);
          }
        }

        for (const sessionId of dueBySession.keys()) {
          if (this.isStopped) return;
          await this.sweepExpiredForSession(sessionId);
        }
      } while (this.needsResweep && !this.isStopped);
    } finally {
      this.isSweeping = false;
      if (!this.isStopped) {
        this.armExpiryTimer();
      }
    }
  }

  private formatTimeoutPrompt(record: HookRecord): string {
    return [
      `[Hook Timed Out Without Firing]`,
      `Hook: ${record.label || record.id} (ID: ${record.id}, TTL expired at: ${record.expiresAt})`,
      `Original instructions: ${record.prompt}`,
      `Note: This hook expired after ${record.createdAt} -> ${record.expiresAt} with 0 triggers. Check any background job logs (e.g. ./hook-logs/ or tmux) to see whether it hung, crashed, or exceeded its TTL.`,
    ].join("\n");
  }

  private armExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (this.isStopped || this.tokenIndex.size === 0) {
      return;
    }

    let earliestMs = Infinity;
    for (const entry of this.tokenIndex.values()) {
      if (entry.expiresAtMs < earliestMs) {
        earliestMs = entry.expiresAtMs;
      }
    }

    if (!Number.isFinite(earliestMs)) {
      return;
    }

    const rawDelay = Math.max(1, earliestMs - Date.now());
    const clampedDelay = Math.min(rawDelay, MAX_NODE_TIMEOUT_MS);

    this.expiryTimer = setTimeout(() => {
      void this.sweepExpired();
    }, clampedDelay);
  }

  private readBodyWithLimit(req: http.IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let rejected = false;

      req.on("data", (chunk: Buffer | string) => {
        if (rejected) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          rejected = true;
          reject(new PayloadTooLargeError());
          return;
        }
        chunks.push(buf);
      });

      req.on("end", () => {
        if (!rejected) {
          resolve(Buffer.concat(chunks).toString("utf8"));
        }
      });

      req.on("error", (err) => {
        if (!rejected) {
          reject(err);
        }
      });
    });
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(json),
    });
    res.end(json);
  }
}
