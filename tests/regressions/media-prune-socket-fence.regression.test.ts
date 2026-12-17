import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "node:events";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { MediaManager } from "../../src/media-manager.js";
import { WhatsAppLink } from "../../src/whatsapp-link.js";
import { EchoTracker } from "../../src/echo-tracker.js";

describe("Issue 8: Media Frame Directory Pruning & Stale Socket Listener Fences", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-media-sock-sm-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("8.1 prunes companion <safeId>-frames directories and orphaned frame dirs when pruning old media", async () => {
    const manager = new MediaManager({
      dataDir: tmpDir,
      maxMediaPerSession: 2,
      downloadFn: async () => Buffer.from("fake-video-bytes"),
      extractVideoFramesFn: async (_videoPath, outDir) => {
        await fs.mkdir(outDir, { recursive: true });
        const f1 = path.join(outDir, "frame-01.jpg");
        await fs.writeFile(f1, Buffer.from("jpeg"));
        return [f1];
      },
    });

    const sessionId = "sess-prune-frames";
    const mediaDir = manager.getMediaDir(sessionId);
    await fs.mkdir(mediaDir, { recursive: true });

    // Pre-existing orphaned frames dir whose .mp4 is already gone
    const orphanDir = path.join(mediaDir, "orphan_msg-frames");
    await fs.mkdir(orphanDir, { recursive: true });
    await fs.writeFile(path.join(orphanDir, "frame-01.jpg"), Buffer.from("old"));

    for (let i = 1; i <= 3; i++) {
      await manager.downloadAndProcessVideo(sessionId, {
        key: { id: `vid-${i}` },
        message: { videoMessage: { mimetype: "video/mp4", seconds: 3 } },
      } as any);
      // Ensure distinct mtime ordering
      await new Promise((r) => setTimeout(r, 20));
    }

    const entries = (await fs.readdir(mediaDir)).sort();
    // Only the 2 newest videos (vid-2, vid-3) and their frame dirs should remain
    expect(entries).toEqual(["vid-2-frames", "vid-2.mp4", "vid-3-frames", "vid-3.mp4"]);
  });

  it("8.2 ignores messaging-history.set, group-participants.update, and groups.update from superseded sockets", async () => {
    const onHistoryMessages = vi.fn();
    const onGroupUpdate = vi.fn();

    const waLink = new WhatsAppLink({
      authDir: path.join(tmpDir, "auth"),
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      onHistoryMessages,
      onGroupUpdate,
    });

    const makeMockSocket = () => ({
      ev: new EventEmitter(),
      end: vi.fn(),
    });

    const staleSock: any = makeMockSocket();
    const freshSock: any = makeMockSocket();

    waLink.attachSocketEvents(staleSock);
    // Attach newer socket (superseded socket listeners must be ignored even if invoked manually)
    waLink.attachSocketEvents(freshSock);

    staleSock.ev.emit("messaging-history.set", { messages: [{ key: { id: "stale-h1" } }] });
    staleSock.ev.emit("group-participants.update", { id: "stale-grp@g.us" });
    staleSock.ev.emit("groups.update", [{ id: "stale-grp-2@g.us" }]);

    expect(onHistoryMessages).not.toHaveBeenCalled();
    expect(onGroupUpdate).not.toHaveBeenCalled();

    // Fresh socket events still fire normally
    freshSock.ev.emit("messaging-history.set", { messages: [{ key: { id: "fresh-h1" } }] });
    freshSock.ev.emit("group-participants.update", { id: "fresh-grp@g.us" });
    freshSock.ev.emit("groups.update", [{ id: "fresh-grp-2@g.us" }]);

    expect(onHistoryMessages).toHaveBeenCalledTimes(1);
    expect(onGroupUpdate).toHaveBeenCalledTimes(2);

    await waLink.stop();
  });
});
