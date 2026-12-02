import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { Boom } from "@hapi/boom";
import { DisconnectReason } from "@whiskeysockets/baileys";
import { WhatsAppLink } from "../../src/whatsapp-link.js";
import { EchoTracker } from "../../src/echo-tracker.js";

describe("WhatsAppLink & EchoTracker State Machine Regression Suite", () => {
  let tmpDir: string;
  let authDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-walink-sm-"));
    authDir = path.join(tmpDir, "baileys-auth");
    await fs.mkdir(authDir, { recursive: true });
    await fs.writeFile(path.join(authDir, "creds.json"), JSON.stringify({ registered: true }), "utf8");
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("3.1 retries again if start() rejects during scheduleReconnect instead of deadlocking", async () => {
    vi.useFakeTimers();
    const events = new EventEmitter();
    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    let attempts = 0;
    const startSpy = vi.spyOn(link, "start").mockImplementation(async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error("Transient EBUSY reading authDir");
      }
    });

    link.attachSocketEvents({ ev: events } as any);

    // 515 restartRequired triggers immediate scheduleReconnect(0) -> start() rejects on attempt 1
    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Restart required", { statusCode: DisconnectReason.restartRequired }),
      },
    });

    // Flush microtasks for immediate attempt 1 + scheduling attempt 2
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);

    // Advance past backoff (retryCount=2 -> up to 5000ms) -> attempt 2 runs
    await vi.advanceTimersByTimeAsync(6000);
    expect(attempts).toBeGreaterThanOrEqual(2);

    await link.stop();
    startSpy.mockRestore();
  });

  it("3.2a does not leave a live socket if stop() is called while start() is mid-flight", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    const startPromise = link.start();
    await link.stop();
    await startPromise;

    expect(link.getSocket()).toBeNull();
  });

  it("3.2b ignores stale close/loggedOut events from a superseded socket", async () => {
    const events1 = new EventEmitter();
    const events2 = new EventEmitter();
    const sock1: any = { ev: events1, end: vi.fn() };
    const sock2: any = { ev: events2, end: vi.fn() };

    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    const startSpy = vi.spyOn(link, "start").mockResolvedValue(undefined);

    link.attachSocketEvents(sock1);
    link.attachSocketEvents(sock2);

    expect(sock1.end).toHaveBeenCalledTimes(1);

    // Stale sock1 fires 401 loggedOut — must be completely ignored
    events1.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Stale socket logout", { statusCode: DisconnectReason.loggedOut }),
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    const credsStillPresent = await fs
      .access(path.join(authDir, "creds.json"))
      .then(() => true)
      .catch(() => false);
    expect(credsStillPresent).toBe(true);
    expect(startSpy).not.toHaveBeenCalled();

    await link.stop();
  });

  it("SM-6 EchoTracker refreshes TTL timer on duplicate track(id) and cancels timers on clear()", () => {
    vi.useFakeTimers();
    const tracker = new EchoTracker(60);
    tracker.track("msg-dup");

    vi.advanceTimersByTime(40);
    // Refresh TTL at 40ms -> should remain tracked at 75ms (35ms after refresh, >60ms from original)
    tracker.track("msg-dup");

    vi.advanceTimersByTime(35);
    expect(tracker.isSelfEcho("msg-dup")).toBe(true);

    // After full refreshed TTL passes, expires cleanly
    vi.advanceTimersByTime(30);
    expect(tracker.isSelfEcho("msg-dup")).toBe(false);

    tracker.track("msg-clear");
    tracker.clear();
    expect(tracker.isSelfEcho("msg-clear")).toBe(false);
    expect((tracker as any).timers.size).toBe(0);
  });
});
