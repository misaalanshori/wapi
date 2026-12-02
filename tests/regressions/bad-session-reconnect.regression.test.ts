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
import { getDisconnectAction, DisconnectAction } from "../../src/reconnect-policy.js";

describe("BadSession (500) Auth Preservation Regression Suite", () => {
  let tmpDir: string;
  let authDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-badsession-reg-"));
    authDir = path.join(tmpDir, "baileys-auth");
    await fs.mkdir(authDir, { recursive: true });
    await fs.writeFile(path.join(authDir, "creds.json"), JSON.stringify({ registered: true }), "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("reconnects with backoff on badSession (500) and never wipes authDir", async () => {
    const decision = getDisconnectAction(new Boom("Stream Errored (unknown)", { statusCode: DisconnectReason.badSession }));
    expect(decision.action).toBe(DisconnectAction.Reconnect);

    const events = new EventEmitter();
    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    // Stub start() so reconnect timer does not hit real WA servers
    const startSpy = vi.spyOn(link, "start").mockResolvedValue(undefined);

    link.attachSocketEvents({ ev: events } as any);

    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Stream Errored (unknown)", { statusCode: DisconnectReason.badSession }),
      },
    });

    // Give async handler a tick to run
    await new Promise((r) => setTimeout(r, 20));
    await link.stop();
    startSpy.mockRestore();

    const credsStillPresent = await fs
      .access(path.join(authDir, "creds.json"))
      .then(() => true)
      .catch(() => false);
    expect(credsStillPresent).toBe(true);
  });

  it("still wipes authDir on genuine loggedOut (401)", async () => {
    const events = new EventEmitter();
    const link = new WhatsAppLink({
      authDir,
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    const startSpy = vi.spyOn(link, "start").mockResolvedValue(undefined);
    link.attachSocketEvents({ ev: events } as any);

    events.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: new Boom("Intentional Logout", { statusCode: DisconnectReason.loggedOut }),
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    await link.stop();
    startSpy.mockRestore();

    const credsStillPresent = await fs
      .access(path.join(authDir, "creds.json"))
      .then(() => true)
      .catch(() => false);
    expect(credsStillPresent).toBe(false);
  });
});
