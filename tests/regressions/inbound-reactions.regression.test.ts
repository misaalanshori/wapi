import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { createInboundReactionHandler } from "../../src/index.js";
import { SessionRegistry } from "../../src/session-registry.js";
import { ChatHistoryStore } from "../../src/chat-history-store.js";
import { registerChatHistoryTool } from "../../src/chat-history-tool.js";
import { AgentSessionManager } from "../../src/agent-session-manager.js";

describe("Inbound Reaction Tracking & Shortcuts Regression Suite", () => {
  let tmpDir: string;
  let registryDb: Database.Database;
  let registry: SessionRegistry;
  let historyStore: ChatHistoryStore;
  const chatJid = "team-rx@g.us";
  const sessionId = "sess-rx-1";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-rx-reg-"));
    registryDb = new Database(":memory:");
    registry = new SessionRegistry(registryDb);
    historyStore = new ChatHistoryStore(new Database(":memory:"));
  });

  afterEach(async () => {
    historyStore.close();
    registryDb.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("archives reaction counts, clears empty reactions, and surfaces tallies in chat_history", async () => {
    historyStore.ingestRawMessages([
      {
        key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "msg-1", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000100,
        message: { conversation: "Ship it!" },
      } as any,
    ]);

    historyStore.recordReaction(chatJid, "msg-1", "111@s.whatsapp.net", "👍", 100);
    historyStore.recordReaction(chatJid, "msg-1", "222:1@s.whatsapp.net", "👍", 200);
    historyStore.recordReaction(chatJid, "msg-1", "333@s.whatsapp.net", "🚀", 300);
    // Clear 333's reaction
    historyStore.recordReaction(chatJid, "msg-1", "333@s.whatsapp.net", "", 400);

    let chatHistoryTool: any;
    registerChatHistoryTool(chatJid, historyStore, "Asia/Jakarta")({
      registerTool: (t: any) => {
        chatHistoryTool = t;
      },
    });
    const res = await chatHistoryTool.execute("c1", { action: "search", query: "Ship" });
    expect(res.content[0].text).toContain("[Reactions: 👍×2]");
    expect(res.content[0].text).not.toContain("🚀");
  });

  it("handles ❌ stop, 📌 bookmark, and 🔁 retry shortcuts in active sessions while ignoring uninitialized chats", async () => {
    const waLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("bot-msg-1"),
      sendReaction: vi.fn().mockResolvedValue("rx-ack-1"),
    };
    const debouncer = { cancelSession: vi.fn() };
    const agentManager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      progressMinSteps: 0,
      progressMinSeconds: 0,
      sessionFactory: vi.fn(async () => ({
        session: {
          getContextUsage: vi.fn().mockReturnValue(null),
          prompt: vi.fn(),
          getLastAssistantText: vi.fn().mockReturnValue("Retried answer"),
          dispose: vi.fn(),
        } as any,
      })),
    });

    const deliverSpy = vi.spyOn(agentManager, "deliverMessage").mockResolvedValue("ok");
    const stopSpy = vi.spyOn(agentManager, "stopSession").mockResolvedValue({ stopped: true });
    vi.spyOn(agentManager, "isActiveProgressMessage").mockImplementation(
      (sid, msgId) => sid === sessionId && msgId === "progress-msg-9"
    );

    const handler = createInboundReactionHandler({
      logger: pino({ level: "silent" }),
      registry,
      agentManager,
      chatHistoryStore: historyStore,
      waLink,
      debouncer,
    });

    // Archive user message + media
    historyStore.ingestRawMessages([
      {
        key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "user-msg-5", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000500,
        message: { conversation: "Analyze Q4 sales" },
      } as any,
    ]);
    historyStore.attachMediaPath(chatJid, "user-msg-5", "/data/sessions/s1/media/q4.csv");

    // 1. Uninitialized chat -> silently ignores 📌 / ❌ / 🔁 shortcuts
    await handler({
      chatJid,
      targetMessageId: "user-msg-5",
      targetFromMe: false,
      reactorJid: "111@s.whatsapp.net",
      fromMe: false,
      emoji: "📌",
      rawKey: { remoteJid: chatJid, id: "user-msg-5", fromMe: false },
    });
    expect(waLink.sendReaction).not.toHaveBeenCalled();

    // Activate session
    registry.createSession(sessionId, chatJid);

    // 2. ❌ on active progress bubble -> stops turn & cancels debouncer
    await handler({
      chatJid,
      targetMessageId: "progress-msg-9",
      targetFromMe: true,
      reactorJid: "111@s.whatsapp.net",
      fromMe: false,
      emoji: "❌",
      rawKey: { remoteJid: chatJid, id: "progress-msg-9", fromMe: true },
    });
    expect(debouncer.cancelSession).toHaveBeenCalledWith(sessionId);
    expect(stopSpy).toHaveBeenCalledWith(sessionId);
    expect(waLink.sendMessage).toHaveBeenCalledWith(
      chatJid,
      expect.stringContaining("Stopped the active turn via reaction shortcut")
    );

    // 3. 📌 bookmarks into session storage.sqlite & acks with ✅
    await handler({
      chatJid,
      targetMessageId: "user-msg-5",
      targetFromMe: false,
      reactorJid: "111@s.whatsapp.net",
      fromMe: false,
      emoji: "📌",
      rawKey: { remoteJid: chatJid, id: "user-msg-5", fromMe: false },
    });
    expect(waLink.sendReaction).toHaveBeenCalledWith(
      chatJid,
      expect.objectContaining({ remoteJid: chatJid, id: "user-msg-5" }),
      "✅"
    );
    const storageDb = new Database(path.join(tmpDir, "sessions", sessionId, "storage.sqlite"));
    try {
      const bm = storageDb.prepare(`SELECT * FROM bookmarks WHERE message_id = ?`).get("user-msg-5") as any;
      expect(bm).toBeDefined();
      expect(bm.body).toBe("Analyze Q4 sales");
      expect(bm.media_path).toBe("/data/sessions/s1/media/q4.csv");
    } finally {
      storageDb.close();
    }

    // 4. 🔁 retries the historical user message into deliverMessage
    await handler({
      chatJid,
      targetMessageId: "user-msg-5",
      targetFromMe: false,
      reactorJid: "111@s.whatsapp.net",
      fromMe: false,
      emoji: "🔁",
      rawKey: { remoteJid: chatJid, id: "user-msg-5", fromMe: false },
    });
    expect(deliverSpy).toHaveBeenCalledWith(
      sessionId,
      chatJid,
      expect.stringContaining("Analyze Q4 sales"),
      waLink,
      undefined,
      { isGroup: true },
      expect.objectContaining({ id: "user-msg-5" }),
      { skipMarkAsRead: true }
    );
  });

  it("preserves saved media, quoted context, and cached group metadata when retrying via 🔁", async () => {
    registry.createSession(sessionId, chatJid);
    const imgPath = path.join(tmpDir, "chart.png");
    await fs.writeFile(imgPath, Buffer.from("fake-png-data"));

    historyStore.ingestRawMessages([
      {
        key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "img-retry-1", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000600,
        message: {
          extendedTextMessage: undefined,
          imageMessage: {
            mimetype: "image/png",
            caption: "Explain this chart",
            contextInfo: {
              stanzaId: "q-prev",
              participant: "222@s.whatsapp.net",
              quotedMessage: { conversation: "Here are Q4 metrics" },
            },
          },
        },
      } as any,
    ]);
    historyStore.attachMediaPath(chatJid, "img-retry-1", imgPath);

    const deliverSpy = vi.fn().mockResolvedValue("ok");
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn(),
    };
    const groupMetadataCache = new Map([
      [
        chatJid,
        {
          count: 5,
          subject: "Finance Sync",
          description: "Weekly numbers",
          admins: ["+628111"],
          expiresAt: Date.now() + 60_000,
        },
      ],
    ]);

    const handler = createInboundReactionHandler({
      logger: pino({ level: "silent" }),
      registry,
      agentManager: {
        isActiveProgressMessage: vi.fn().mockReturnValue(false),
        stopSession: vi.fn(),
        getSessionDir: vi.fn(),
        deliverMessage: deliverSpy,
      },
      chatHistoryStore: historyStore,
      waLink: mockWaLink,
      groupMetadataCache,
    });

    await handler({
      chatJid,
      targetMessageId: "img-retry-1",
      targetFromMe: false,
      reactorJid: "111@s.whatsapp.net",
      fromMe: false,
      emoji: "🔁",
      rawKey: { remoteJid: chatJid, id: "img-retry-1", fromMe: false },
    });

    expect(deliverSpy).toHaveBeenCalledWith(
      sessionId,
      chatJid,
      expect.stringMatching(/\[Replying to \+222: "Here are Q4 metrics"\].*\[Attached Image: "chart\.png" saved at .*\]\nExplain this chart/s),
      mockWaLink,
      [
        {
          type: "image",
          data: Buffer.from("fake-png-data").toString("base64"),
          mimeType: "image/png",
        },
      ],
      {
        isGroup: true,
        groupSubject: "Finance Sync",
        groupDescription: "Weekly numbers",
        groupAdmins: ["+628111"],
        participantCount: 5,
      },
      expect.objectContaining({ id: "img-retry-1" }),
      { skipMarkAsRead: true }
    );
  });
});
