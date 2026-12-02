import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { SessionRegistry } from "../src/session-registry.js";
import { SessionGatekeeper } from "../src/session-gatekeeper.js";
import { AgentSessionManager } from "../src/agent-session-manager.js";
import { ChatHistoryBuffer } from "../src/chat-history-buffer.js";
import { createInboundMessageHandler } from "../src/index.js";

describe("Read Receipt Handler Routing", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;
  let gatekeeper: SessionGatekeeper;
  let agentManager: AgentSessionManager;
  let chatHistoryBuffer: ChatHistoryBuffer;
  let mockWaLink: any;
  let mockMediaManager: any;
  let mockAgentSession: any;
  let mockSock: any;
  let handleMessage: (msg: any, sock: any) => Promise<void>;

  const SECRET = "secret-pass";
  const BOT_JID = "1234567890@s.whatsapp.net";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-read-receipts-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    chatHistoryBuffer = new ChatHistoryBuffer(15);

    mockAgentSession = {
      prompt: vi.fn().mockResolvedValue(undefined),
      getLastAssistantText: vi.fn().mockReturnValue("Got it!"),
      steer: vi.fn().mockResolvedValue(undefined),
      isStreaming: false,
      dispose: vi.fn(),
    };

    agentManager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn().mockResolvedValue({ session: mockAgentSession }),
    });

    gatekeeper = new SessionGatekeeper({
      secretWord: SECRET,
      registry,
      sessionExistsOnDisk: (uuid) => agentManager.sessionExistsOnDisk(uuid),
    });

    mockWaLink = {
      getBotUserJid: () => BOT_JID,
      getBotLid: () => null,
      getBotJids: () => [BOT_JID],
      registerParticipants: vi.fn(),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      markAsRead: vi.fn().mockResolvedValue(undefined),
    };

    mockMediaManager = {
      downloadAndSaveImage: vi.fn().mockRejectedValue(new Error("download failed")),
      downloadAndSaveDocument: vi.fn().mockRejectedValue(new Error("download failed")),
    };

    mockSock = {
      groupMetadata: vi.fn().mockResolvedValue({
        subject: "Test Group",
        participants: [
          { id: BOT_JID },
          { id: "1111111111@s.whatsapp.net" },
          { id: "2222222222@s.whatsapp.net" },
        ],
      }),
    };

    handleMessage = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager,
      waLink: mockWaLink,
      mediaManager: mockMediaManager,
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
    });
  });

  afterEach(async () => {
    await agentManager.disposeAll();
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("never sends read receipts for uninitialized chats or wrong secrets", async () => {
    const dmJid = "stranger@s.whatsapp.net";

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "msg-1",
        kind: "text",
        text: "Hello anyone there?",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: dmJid, id: "msg-1", fromMe: false } },
      },
      mockSock
    );

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "msg-2",
        kind: "text",
        text: "/init-session wrong-secret",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: dmJid, id: "msg-2", fromMe: false } },
      },
      mockSock
    );

    expect(mockWaLink.markAsRead).not.toHaveBeenCalled();
    expect(mockWaLink.sendMessage).not.toHaveBeenCalled();
  });

  it("never sends read receipts for unaddressed passive chatter in an active group", async () => {
    const groupJid = "active-group@g.us";
    registry.createSession("sess-group-1", groupJid);

    await handleMessage(
      {
        chatJid: groupJid,
        senderJid: "1111111111@s.whatsapp.net",
        senderName: "Alice",
        fromMe: false,
        messageId: "msg-ambient-1",
        kind: "text",
        text: "Hey everyone, lunch at 12?",
        mentionedJids: [],
        rawMessage: {
          key: {
            remoteJid: groupJid,
            participant: "1111111111@s.whatsapp.net",
            id: "msg-ambient-1",
            fromMe: false,
          },
        },
      },
      mockSock
    );

    expect(mockWaLink.markAsRead).not.toHaveBeenCalled();
    expect(mockWaLink.sendMessage).not.toHaveBeenCalled();
  });

  it("marks valid commands and agent-forwarded messages as read", async () => {
    const dmJid = "owner@s.whatsapp.net";
    const initKey = { remoteJid: dmJid, id: "msg-init", fromMe: false };

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "msg-init",
        kind: "text",
        text: `/init-session ${SECRET}`,
        mentionedJids: [],
        rawMessage: { key: initKey },
      },
      mockSock
    );

    expect(mockWaLink.markAsRead).toHaveBeenCalledWith(initKey);
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(dmJid, expect.stringContaining("session started"));

    mockWaLink.markAsRead.mockClear();

    const chatKey = { remoteJid: dmJid, id: "msg-chat-1", fromMe: false };
    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        senderName: "Owner",
        fromMe: false,
        messageId: "msg-chat-1",
        kind: "text",
        text: "Summarize my day",
        mentionedJids: [],
        rawMessage: { key: chatKey },
      },
      mockSock
    );

    expect(mockWaLink.markAsRead).toHaveBeenCalledTimes(1);
    expect(mockWaLink.markAsRead).toHaveBeenCalledWith(chatKey);
    expect(mockAgentSession.prompt).toHaveBeenCalledTimes(1);
  });

  it("marks /steer and failed media messages as read in active chats", async () => {
    const dmJid = "owner@s.whatsapp.net";
    registry.createSession("sess-active-dm", dmJid);
    await agentManager.getOrCreateSession("sess-active-dm", dmJid);

    mockAgentSession.isStreaming = true;
    const steerKey = { remoteJid: dmJid, id: "msg-steer-1", fromMe: false };

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "msg-steer-1",
        kind: "text",
        text: "/steer stop and reply",
        mentionedJids: [],
        rawMessage: { key: steerKey },
      },
      mockSock
    );

    expect(mockWaLink.markAsRead).toHaveBeenCalledWith(steerKey);
    expect(mockAgentSession.steer).toHaveBeenCalledWith("stop and reply");

    mockWaLink.markAsRead.mockClear();

    const imgKey = { remoteJid: dmJid, id: "msg-img-fail", fromMe: false };
    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "msg-img-fail",
        kind: "image",
        text: "",
        mentionedJids: [],
        rawMessage: { key: imgKey, message: { imageMessage: {} } },
      },
      mockSock
    );

    expect(mockWaLink.markAsRead).toHaveBeenCalledWith(imgKey);
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(
      dmJid,
      "Failed to download image. Please try sending it again."
    );
  });
});
