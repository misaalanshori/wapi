import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { createInboundMessageHandler, createInboundReactionHandler } from "../../src/index.js";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { AgentSessionManager } from "../../src/agent-session-manager.js";
import { ChatHistoryBuffer } from "../../src/chat-history-buffer.js";
import { ChatHistoryStore } from "../../src/chat-history-store.js";

describe("UX-3: Failed Turn Progress Status & User Error Notification", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-ux3-err-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("marks visible progress bubble as Failed (not Completed) when prompt rejects", async () => {
    let subscriber: ((ev: any) => Promise<void>) | undefined;
    const editedBubbles: string[] = [];

    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("prog-fail-1"),
      editMessage: vi.fn(async (_jid: string, _key: any, text: string) => {
        editedBubbles.push(text);
        return "edit-1";
      }),
    };

    const mockSession: any = {
      subscribe: vi.fn((cb) => {
        subscriber = cb;
        return () => {};
      }),
      prompt: vi.fn(async () => {
        await subscriber?.({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", name: "bash", arguments: { command: "echo hi" } }],
          },
        });
        throw new Error("Upstream API 500");
      }),
      getLastAssistantText: vi.fn().mockReturnValue(""),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      progressMinSteps: 0,
      progressMinSeconds: 0,
      sessionFactory: vi.fn(async () => ({ session: mockSession })),
    });

    await expect(
      manager.deliverMessage("sess-fail-bub", "dm@s.whatsapp.net", "fail please", mockWaLink)
    ).rejects.toThrow("Upstream API 500");

    expect(editedBubbles).toEqual(["❌ _Failed_"]);
    await manager.disposeAll();
  });

  it("notifies active chats on direct, debounced, and 🔁 retry failures, while staying silent if paused", async () => {
    const dmJid = "user-ux3@s.whatsapp.net";
    const sessionId = "sess-ux3-active";
    registry.createSession(sessionId, dmJid);

    const mockWaLink: any = {
      getBotUserJid: () => "bot@s.whatsapp.net",
      getBotLid: () => null,
      getBotJids: () => ["bot@s.whatsapp.net"],
      registerParticipants: vi.fn(),
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-err-1"),
      markAsRead: vi.fn().mockResolvedValue(undefined),
    };

    const mockSession: any = {
      prompt: vi.fn().mockRejectedValue(new Error("Model unavailable")),
      getLastAssistantText: vi.fn().mockReturnValue(""),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async () => ({ session: mockSession })),
    });

    const gatekeeper = new SessionGatekeeper({
      secretWord: "sec",
      registry,
      sessionExistsOnDisk: (id) => manager.sessionExistsOnDisk(id),
    });

    // 1. Direct delivery error notifies user
    const directHandler = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager: manager,
      waLink: mockWaLink,
      mediaManager: { downloadAndSaveImage: vi.fn(), downloadAndSaveDocument: vi.fn() } as any,
      chatHistoryBuffer: new ChatHistoryBuffer(15),
      groupMetadataCache: new Map(),
    });

    await directHandler(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "m1",
        kind: "text",
        text: "hello",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: dmJid, id: "m1", fromMe: false } },
      },
      {}
    );
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(
      dmJid,
      expect.stringContaining("ran into an error")
    );

    // 2. Debounced delivery error notifies user
    mockWaLink.sendMessage.mockClear();
    const debouncedHandler = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager: manager,
      waLink: mockWaLink,
      mediaManager: { downloadAndSaveImage: vi.fn(), downloadAndSaveDocument: vi.fn() } as any,
      chatHistoryBuffer: new ChatHistoryBuffer(15),
      groupMetadataCache: new Map(),
      debounceEnabled: true,
      debounceMs: 15,
    });

    await debouncedHandler(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "m2",
        kind: "text",
        text: "coalesced fail",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: dmJid, id: "m2", fromMe: false } },
      },
      {}
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(
      dmJid,
      expect.stringContaining("ran into an error")
    );

    // 3. 🔁 reaction retry error notifies user instead of throwing unhandled
    mockWaLink.sendMessage.mockClear();
    const historyStore = new ChatHistoryStore(new Database(":memory:"));
    historyStore.ingestRawMessages([
      {
        key: { remoteJid: dmJid, id: "hist-1", fromMe: false },
        messageTimestamp: 1700000000,
        message: { conversation: "Retry me" },
      } as any,
    ]);
    const reactionHandler = createInboundReactionHandler({
      logger: pino({ level: "silent" }),
      registry,
      agentManager: manager,
      chatHistoryStore: historyStore,
      waLink: mockWaLink,
    });

    await expect(
      reactionHandler({
        chatJid: dmJid,
        targetMessageId: "hist-1",
        targetFromMe: false,
        reactorJid: dmJid,
        fromMe: false,
        emoji: "🔁",
        rawKey: { remoteJid: dmJid, id: "hist-1", fromMe: false },
      })
    ).resolves.toBeUndefined();
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(
      dmJid,
      expect.stringContaining("ran into an error")
    );

    // 4. Paused session stays silent on late failure
    mockWaLink.sendMessage.mockClear();
    mockSession.prompt.mockImplementationOnce(async () => {
      registry.pauseSession(sessionId);
      throw new Error("Late failure after pause");
    });
    await directHandler(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "m3",
        kind: "text",
        text: "paused mid-turn",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: dmJid, id: "m3", fromMe: false } },
      },
      {}
    );
    expect(mockWaLink.sendMessage).not.toHaveBeenCalled();

    historyStore.close();
    await manager.disposeAll();
  });
});
