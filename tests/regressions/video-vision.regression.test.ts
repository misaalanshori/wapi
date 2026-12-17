import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import pino from "pino";
import { createInboundMessageHandler } from "../../src/index.js";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { ChatHistoryBuffer } from "../../src/chat-history-buffer.js";
import { ChatHistoryStore } from "../../src/chat-history-store.js";
import { extractMessageInfo } from "../../src/message-extractor.js";

describe("Short Video Vision Regression Suite", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let historyStore: ChatHistoryStore;
  const chatJid = "dm-vid@s.whatsapp.net";
  const sessionId = "sess-vid-1";

  beforeEach(() => {
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    historyStore = new ChatHistoryStore(new Database(":memory:"));
    registry.createSession(sessionId, chatJid);
  });

  afterEach(() => {
    historyStore.close();
    db.close();
  });

  it("attaches extracted video keyframes as prompt images, records mediaPath, and replies clearly on oversized videos", async () => {
    const deliverMessage = vi.fn().mockResolvedValue("Analyzed frames");
    const waLink: any = {
      getBotUserJid: () => "628000000000@s.whatsapp.net",
      getBotLid: () => null,
      getBotJids: () => ["628000000000@s.whatsapp.net"],
      registerParticipants: vi.fn(),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      markAsRead: vi.fn().mockResolvedValue(undefined),
    };

    const mediaManager = {
      downloadAndSaveImage: vi.fn(),
      downloadAndSaveDocument: vi.fn(),
      downloadAndProcessVideo: vi
        .fn()
        .mockResolvedValueOnce({
          filePath: "/data/sessions/sess-vid-1/media/vid-1.mp4",
          fileName: "vid-1.mp4",
          mimeType: "video/mp4",
          sizeBytes: 20480,
          durationSeconds: 7,
          frames: [
            { filePath: "/tmp/f1.jpg", base64Data: "frame1b64", mimeType: "image/jpeg" },
            { filePath: "/tmp/f2.jpg", base64Data: "frame2b64", mimeType: "image/jpeg" },
          ],
        })
        .mockRejectedValueOnce(
          new Error("Video size (25000000 bytes) exceeds maximum allowed size (15728640 bytes)")
        ),
    };

    const handler = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper: new SessionGatekeeper({
        secretWord: "sec",
        registry,
        sessionExistsOnDisk: () => true,
      }),
      agentManager: { deliverMessage } as any,
      waLink,
      mediaManager,
      chatHistoryBuffer: new ChatHistoryBuffer(15),
      chatHistoryStore: historyStore,
      groupMetadataCache: new Map(),
    });

    const rawVidOk: any = {
      key: { remoteJid: chatJid, id: "vid-1", fromMe: false },
      pushName: "Isa",
      messageTimestamp: 1700000100,
      message: {
        videoMessage: { caption: "What bug happened here?", mimetype: "video/mp4", seconds: 7 },
      },
    };
    historyStore.ingestRawMessages([rawVidOk]);
    await handler(extractMessageInfo(rawVidOk)!, {} as any);

    expect(deliverMessage).toHaveBeenCalledTimes(1);
    const [, , promptText, , images] = deliverMessage.mock.calls[0];
    expect(promptText).toContain('[Attached Video: "vid-1.mp4" saved at "/data/sessions/sess-vid-1/media/vid-1.mp4" (7s, 20 KB, 2 keyframe(s) attached)]');
    expect(promptText).toContain("What bug happened here?");
    expect(images).toEqual([
      { type: "image", data: "frame1b64", mimeType: "image/jpeg" },
      { type: "image", data: "frame2b64", mimeType: "image/jpeg" },
    ]);
    expect(historyStore.getMessageById(chatJid, "vid-1")?.mediaPath).toBe(
      "/data/sessions/sess-vid-1/media/vid-1.mp4"
    );

    const rawVidHuge: any = {
      key: { remoteJid: chatJid, id: "vid-2", fromMe: false },
      pushName: "Isa",
      messageTimestamp: 1700000200,
      message: { videoMessage: { caption: "Huge movie", mimetype: "video/mp4" } },
    };
    await handler(extractMessageInfo(rawVidHuge)!, {} as any);
    expect(deliverMessage).toHaveBeenCalledTimes(1);
    expect(waLink.sendMessage).toHaveBeenCalledWith(
      chatJid,
      "Sorry, that video is too large to process (max 15 MB)."
    );
  });
});
