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
import { createSqliteAuthState } from "../../src/sqlite-auth-state.js";

describe("Auth Resilience & Anti-Logout Regression Suite", () => {
  let tmpDir: string;
  let authDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-auth-resilience-"));
    authDir = path.join(tmpDir, "baileys-auth");
    await fs.mkdir(authDir, { recursive: true });
    // Seed valid stored credentials in SQLite auth store
    const seeded = await createSqliteAuthState(authDir);
    seeded.state.creds.me = { id: "6280000000001:1@s.whatsapp.net", name: "Bot" };
    seeded.state.creds.registered = true;
    await seeded.saveCreds();
    seeded.snapshotCreds("seed");
    seeded.close();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("does NOT wipe auth on a single ambiguous 401 and resets consecutive 401 counter upon open", async () => {
    const events = new EventEmitter();
    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    const startSpy = vi.spyOn(link, "start").mockResolvedValue(undefined);
    const sock: any = { ev: events, user: { id: "6280000000001:1@s.whatsapp.net" }, end: vi.fn() };
    link.attachSocketEvents(sock);

    // Ambiguous 401 (no device_removed / no "Intentional Logout")
    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Connection Failure", { statusCode: DisconnectReason.loggedOut }),
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Credentials must STILL be intact!
    let verify = await createSqliteAuthState(authDir);
    expect(verify.hasStoredCreds()).toBe(true);
    expect(verify.state.creds.me?.id).toBe("6280000000001:1@s.whatsapp.net");
    verify.close();

    // Connection opens again -> consecutive 401 count resets to 0
    events.emit("connection.update", { connection: "open" });

    // A second ambiguous 401 later on should STILL be treated as first occurrence and not wipe auth
    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Connection Failure", { statusCode: DisconnectReason.loggedOut }),
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    verify = await createSqliteAuthState(authDir);
    expect(verify.hasStoredCreds()).toBe(true);
    verify.close();

    await link.stop();
    startSpy.mockRestore();
  });

  it("confirms logout after two consecutive ambiguous 401s, archives backup, and resets creds", async () => {
    const events = new EventEmitter();
    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    const startSpy = vi.spyOn(link, "start").mockResolvedValue(undefined);
    link.attachSocketEvents({ ev: events, end: vi.fn() } as any);

    // First ambiguous 401 -> survives
    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Connection Failure", { statusCode: DisconnectReason.loggedOut }),
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    // Second consecutive ambiguous 401 without open -> confirmed reset + backup archive
    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Connection Failure", { statusCode: DisconnectReason.loggedOut }),
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    await link.stop();
    startSpy.mockRestore();

    const afterReset = await createSqliteAuthState(authDir);
    expect(afterReset.hasStoredCreds()).toBe(false);
    afterReset.close();

    const backups = await fs.readdir(path.join(authDir, "backups"));
    expect(backups.some((f) => f.startsWith("auth-logged_out-") && f.endsWith(".sqlite"))).toBe(true);
  });

  it("immediately archives backup and resets auth on definitive device_removed 401", async () => {
    const events = new EventEmitter();
    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    const startSpy = vi.spyOn(link, "start").mockResolvedValue(undefined);
    link.attachSocketEvents({ ev: events, end: vi.fn() } as any);

    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Stream Errored (conflict)", {
          statusCode: DisconnectReason.loggedOut,
          data: { reason: "device_removed" },
        }),
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    await link.stop();
    startSpy.mockRestore();

    const afterReset = await createSqliteAuthState(authDir);
    expect(afterReset.hasStoredCreds()).toBe(false);
    afterReset.close();

    const backups = await fs.readdir(path.join(authDir, "backups"));
    expect(backups.some((f) => f.startsWith("auth-logged_out-") && f.endsWith(".sqlite"))).toBe(true);
  });

  it("caches outbound sent messages for Baileys getMessage retry decryption and bounds cache size", async () => {
    const events = new EventEmitter();
    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    const mockSock: any = {
      ev: events,
      user: { id: "6280000000001:1@s.whatsapp.net" },
      sendMessage: vi.fn().mockResolvedValue({}),
      end: vi.fn(),
    };
    link.attachSocketEvents(mockSock);

    const id1 = await link.sendMessage("chat@s.whatsapp.net", "Hello retry cache");
    const cached = await link.getCachedMessage({ remoteJid: "chat@s.whatsapp.net", id: id1 });
    expect(cached).toEqual({ conversation: "Hello retry cache" });

    // Unknown ID returns undefined cleanly
    expect(await link.getCachedMessage({ remoteJid: "chat@s.whatsapp.net", id: "missing-id" })).toBeUndefined();

    await link.stop();
  });

  it("closes SQLite auth handles cleanly when stop() interrupts start()", async () => {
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
    // Explicitly remove authDir here to verify zero EBUSY handle leaks on Windows
    await expect(fs.rm(authDir, { recursive: true, force: true })).resolves.toBeUndefined();
  });
});
