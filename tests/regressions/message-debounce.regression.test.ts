import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { AgentSessionManager } from "../../src/agent-session-manager.js";
import { ChatHistoryBuffer } from "../../src/chat-history-buffer.js";
import { createInboundMessageHandler } from "../../src/index.js";

describe("Inbound Message Debounce Regression Suite", () => {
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

  const SECRET = "secret-pass";
  const BOT_JID = "1234567890@s.whatsapp.net";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-debounce-reg-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    chatHistoryBuffer = new ChatHistoryBuffer(15);

    mockAgentSession = {
      prompt: vi.fn().mockResolvedValue(undefined),
      getLastAssistantText: vi.fn().mockReturnValue("Coalesced reply!"),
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
      onSessionPaused: (id) => agentManager.disposeSession(id),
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
      downloadAndSaveImage: vi.fn().mockResolvedValue({
        fileName: "fwd.jpg",
        filePath: "/data/sessions/s/media/fwd.jpg",
        base64Data: "base64-img-data",
        mimeType: "image/jpeg",
      }),
      downloadAndSaveDocument: vi.fn(),
    };

    mockSock = {
      groupMetadata: vi.fn().mockResolvedValue({
        subject: "Project Group",
        participants: [
          { id: BOT_JID },
          { id: "1111111111@s.whatsapp.net" },
          { id: "2222222222@s.whatsapp.net" },
          { id: "3333333333@s.whatsapp.net" },
        ],
      }),
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    await agentManager.disposeAll();
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("coalesces a forwarded DM burst of image + texts into one turn and one markAsRead batch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));

    const dmJid = "owner@s.whatsapp.net";
    registry.createSession("sess-dm-burst", dmJid);

    const handleMessage = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager,
      waLink: mockWaLink,
      mediaManager: mockMediaManager,
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
      debounceEnabled: true,
      debounceMs: 2000,
    });

    const key1 = { remoteJid: dmJid, id: "fwd-img-1", fromMe: false };
    const key2 = { remoteJid: dmJid, id: "fwd-txt-2", fromMe: false };
    const key3 = { remoteJid: dmJid, id: "fwd-txt-3", fromMe: false };

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        senderName: "Owner",
        fromMe: false,
        messageId: "fwd-img-1",
        kind: "image",
        text: "invoice photo",
        mentionedJids: [],
        rawMessage: { key: key1, message: { imageMessage: {} } },
      },
      mockSock
    );

    await vi.advanceTimersByTimeAsync(250);
    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        senderName: "Owner",
        fromMe: false,
        messageId: "fwd-txt-2",
        kind: "text",
        text: "please extract the total",
        mentionedJids: [],
        rawMessage: { key: key2 },
      },
      mockSock
    );

    await vi.advanceTimersByTimeAsync(250);
    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        senderName: "Owner",
        fromMe: false,
        messageId: "fwd-txt-3",
        kind: "text",
        text: "and log it under utilities",
        mentionedJids: [],
        rawMessage: { key: key3 },
      },
      mockSock
    );

    // Within 2s window: zero agent turns yet
    expect(mockAgentSession.prompt).not.toHaveBeenCalled();

    // Advance past 2000ms from last message (at t=500ms -> t=2500ms)
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();

    await vi.waitFor(() => {
      expect(mockWaLink.sendMessage).toHaveBeenCalledTimes(1);
    });

    expect(mockAgentSession.prompt).toHaveBeenCalledTimes(1);
    const [promptArg, optionsArg] = mockAgentSession.prompt.mock.calls[0];
    expect(promptArg).toContain("[3 messages arrived together");
    expect(promptArg).toContain("invoice photo");
    expect(promptArg).toContain("please extract the total");
    expect(promptArg).toContain("and log it under utilities");
    expect(optionsArg.images).toEqual([
      { type: "image", data: "base64-img-data", mimeType: "image/jpeg" },
    ]);

    expect(mockWaLink.markAsRead).toHaveBeenCalledTimes(1);
    expect(mockWaLink.markAsRead).toHaveBeenCalledWith([key1, key2, key3]);
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(dmJid, "Coalesced reply!");
  });

  it("coalesces multiple simultaneous group @mentions and flushes ambient chatter once", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));

    const groupJid = "multi-tag@g.us";
    registry.createSession("sess-grp-burst", groupJid);

    const handleMessage = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager,
      waLink: mockWaLink,
      mediaManager: mockMediaManager,
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
      debounceEnabled: true,
      debounceMs: 2000,
    });

    // Unaddressed chatter first
    await handleMessage(
      {
        chatJid: groupJid,
        senderJid: "3333333333@s.whatsapp.net",
        senderName: "Carol",
        senderPhone: "+3333333333",
        fromMe: false,
        messageId: "amb-1",
        kind: "text",
        text: "Dinner at 7pm?",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: groupJid, id: "amb-1", fromMe: false } },
      },
      mockSock
    );

    // Alice tags bot at t=0
    await handleMessage(
      {
        chatJid: groupJid,
        senderJid: "1111111111@s.whatsapp.net",
        senderName: "Alice",
        senderPhone: "+1111111111",
        fromMe: false,
        messageId: "tag-1",
        kind: "text",
        text: "@bot book it",
        mentionedJids: [BOT_JID],
        rawMessage: { key: { remoteJid: groupJid, id: "tag-1", fromMe: false } },
      },
      mockSock
    );

    // Bob tags bot 1.2s later
    await vi.advanceTimersByTimeAsync(1200);
    await handleMessage(
      {
        chatJid: groupJid,
        senderJid: "2222222222@s.whatsapp.net",
        senderName: "Bob",
        senderPhone: "+2222222222",
        fromMe: false,
        messageId: "tag-2",
        kind: "text",
        text: "@bot actually make it 8pm for 4 people",
        mentionedJids: [BOT_JID],
        rawMessage: { key: { remoteJid: groupJid, id: "tag-2", fromMe: false } },
      },
      mockSock
    );

    expect(mockAgentSession.prompt).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();

    await vi.waitFor(() => {
      expect(mockWaLink.sendMessage).toHaveBeenCalledTimes(1);
    });

    expect(mockAgentSession.prompt).toHaveBeenCalledTimes(1);
    const [promptArg] = mockAgentSession.prompt.mock.calls[0];
    expect(promptArg).toContain("Dinner at 7pm?");
    expect(promptArg.match(/Recent group context before this message/g)).toHaveLength(1);
    expect(promptArg).toContain("Alice (+1111111111)");
    expect(promptArg).toContain("@bot book it");
    expect(promptArg).toContain("Bob (+2222222222)");
    expect(promptArg).toContain("make it 8pm for 4 people");
  });

  it("processes messages immediately as separate turns when debouncing is disabled", async () => {
    vi.useFakeTimers();
    const dmJid = "instant@s.whatsapp.net";
    registry.createSession("sess-no-debounce", dmJid);

    const handleMessage = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager,
      waLink: mockWaLink,
      mediaManager: mockMediaManager,
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
      debounceEnabled: false,
      debounceMs: 2000,
    });

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "imm-1",
        kind: "text",
        text: "first immediate",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: dmJid, id: "imm-1", fromMe: false } },
      },
      mockSock
    );

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "imm-2",
        kind: "text",
        text: "second immediate",
        mentionedJids: [],
        rawMessage: { key: { remoteJid: dmJid, id: "imm-2", fromMe: false } },
      },
      mockSock
    );

    expect(mockAgentSession.prompt).toHaveBeenCalledTimes(2);
  });

  it("cancels pending debounced batch when /deinit-session pauses the chat", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));

    const dmJid = "pause-debounce@s.whatsapp.net";
    registry.createSession("sess-pause-db", dmJid);

    const handleMessage = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager,
      waLink: mockWaLink,
      mediaManager: mockMediaManager,
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
      debounceEnabled: true,
      debounceMs: 2000,
    });

    const msgKey1 = { remoteJid: dmJid, id: "p-1", fromMe: false };
    const msgKey2 = { remoteJid: dmJid, id: "p-2", fromMe: false };
    const deinitKey = { remoteJid: dmJid, id: "deinit-1", fromMe: false };

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "p-1",
        kind: "text",
        text: "msg 1 before deinit",
        mentionedJids: [],
        rawMessage: { key: msgKey1 },
      },
      mockSock
    );

    await vi.advanceTimersByTimeAsync(400);
    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "p-2",
        kind: "text",
        text: "msg 2 before deinit",
        mentionedJids: [],
        rawMessage: { key: msgKey2 },
      },
      mockSock
    );

    await vi.advanceTimersByTimeAsync(500);
    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "deinit-1",
        kind: "text",
        text: "/deinit-session",
        mentionedJids: [],
        rawMessage: { key: deinitKey },
      },
      mockSock
    );

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockAgentSession.prompt).not.toHaveBeenCalled();
    expect(mockWaLink.markAsRead).toHaveBeenCalledTimes(1);
    expect(mockWaLink.markAsRead).toHaveBeenCalledWith(deinitKey);
  });

  it("coalesces idle /steer into the pending debounce batch instead of jumping ahead", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));

    const dmJid = "steer-order@s.whatsapp.net";
    registry.createSession("sess-steer-db", dmJid);

    const handleMessage = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager,
      waLink: mockWaLink,
      mediaManager: mockMediaManager,
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
      debounceEnabled: true,
      debounceMs: 2000,
    });

    const key1 = { remoteJid: dmJid, id: "st-1", fromMe: false };
    const key2 = { remoteJid: dmJid, id: "st-2", fromMe: false };

    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        senderName: "Owner",
        fromMe: false,
        messageId: "st-1",
        kind: "text",
        text: "Review these notes",
        mentionedJids: [],
        rawMessage: { key: key1 },
      },
      mockSock
    );

    await vi.advanceTimersByTimeAsync(600);
    await handleMessage(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        senderName: "Owner",
        fromMe: false,
        messageId: "st-2",
        kind: "text",
        text: "/steer focus on deadlines",
        mentionedJids: [],
        rawMessage: { key: key2 },
      },
      mockSock
    );

    expect(mockAgentSession.prompt).not.toHaveBeenCalled();
    expect(mockAgentSession.steer).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();

    await vi.waitFor(() => {
      expect(mockWaLink.sendMessage).toHaveBeenCalledTimes(1);
    });

    expect(mockAgentSession.prompt).toHaveBeenCalledTimes(1);
    const [promptArg] = mockAgentSession.prompt.mock.calls[0];
    const idx1 = promptArg.indexOf("Review these notes");
    const idx2 = promptArg.indexOf("focus on deadlines");
    expect(idx1).toBeGreaterThan(-1);
    expect(idx2).toBeGreaterThan(idx1);
    expect(mockWaLink.markAsRead).toHaveBeenCalledWith([key1, key2]);
  });
});
