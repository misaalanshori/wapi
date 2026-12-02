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

describe("Session Lifecycle State Machine Regression Suite", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;

  const SECRET = "secret-pass-sm";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-sess-sm-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("2.1 disposes old chat binding and rebinds live session & meta.json on cross-chat migration", async () => {
    const chatA = "chat-a@s.whatsapp.net";
    const chatB = "chat-b@s.whatsapp.net";
    const sessionId = "11112222-3333-4444-a555-666677778888";

    const createdSessions: Array<{ chatJidFromPreamble: string; session: any }> = [];
    const mockFactory = vi.fn(async (opts: any) => {
      const dummy: any = {
        prompt: vi.fn().mockResolvedValue(undefined),
        getLastAssistantText: vi.fn().mockReturnValue("ok"),
        dispose: vi.fn(),
      };
      // Inspect preamble via resourceLoader.getSystemPrompt() or appendSystemPromptOverride
      const appended = opts.resourceLoader?.getSystemPrompt?.() || "";
      createdSessions.push({ chatJidFromPreamble: appended, session: dummy });
      return { session: dummy };
    });

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "primary-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: mockFactory,
    });

    const gatekeeper = new SessionGatekeeper({
      secretWord: SECRET,
      registry,
      sessionExistsOnDisk: (uuid) => manager.sessionExistsOnDisk(uuid),
      onSessionPaused: (id) => manager.disposeSession(id),
    });

    const waLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
    };

    // Start in chatA and warm up liveSession
    registry.createSession(sessionId, chatA);
    await manager.deliverMessage(sessionId, chatA, "hello in A", waLink);
    expect(mockFactory).toHaveBeenCalledTimes(1);
    const sessionA = createdSessions[0].session;

    // Directly resume same session UUID in chatB without prior /deinit-session in chatA
    const dec = await gatekeeper.handleMessage({
      chatJid: chatB,
      senderJid: chatB,
      text: `/init-session ${SECRET} ${sessionId}`,
    });
    expect(dec.type).toBe("reply");
    expect(registry.findActiveByChatJid(chatA)).toBeNull();
    expect(registry.findActiveByChatJid(chatB)?.id).toBe(sessionId);
    expect(sessionA.dispose).toHaveBeenCalledTimes(1);

    // Next message in chatB must re-create session bound to chatB and update meta.json
    await manager.deliverMessage(sessionId, chatB, "hello in B", waLink);
    expect(mockFactory).toHaveBeenCalledTimes(2);
    const meta = JSON.parse(
      await fs.readFile(path.join(tmpDir, "sessions", sessionId, "meta.json"), "utf8")
    );
    expect(meta.chatJid).toBe(chatB);

    await manager.disposeAll();
  });

  it("2.2 prevents duplicate active sessions per chatJid under concurrent /init-session and SQLite constraint", async () => {
    const chatJid = "concurrent-chat@s.whatsapp.net";
    const uuid1 = "aaaaaaaa-1111-4111-8111-111111111111";
    const uuid2 = "bbbbbbbb-2222-4222-8222-222222222222";

    await fs.mkdir(path.join(tmpDir, "sessions", uuid1), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "sessions", uuid2), { recursive: true });

    const gatekeeper = new SessionGatekeeper({
      secretWord: SECRET,
      registry,
      sessionExistsOnDisk: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return true;
      },
    });

    const [d1, d2] = await Promise.all([
      gatekeeper.handleMessage({
        chatJid,
        senderJid: chatJid,
        text: `/init-session ${SECRET} ${uuid1}`,
      }),
      gatekeeper.handleMessage({
        chatJid,
        senderJid: chatJid,
        text: `/init-session ${SECRET} ${uuid2}`,
      }),
    ]);

    expect(d1.type).toBe("reply");
    expect(d2.type).toBe("reply");

    const activeRows = db
      .prepare(`SELECT id FROM sessions WHERE chat_jid = ? AND status = 'active'`)
      .all(chatJid) as Array<{ id: string }>;
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0].id).toBe(uuid1);

    // Direct registry.createSession for same chatJid pauses previous active session rather than duplicating
    registry.createSession("cccccccc-3333-4333-8333-333333333333", chatJid);
    const afterDirect = db
      .prepare(`SELECT id FROM sessions WHERE chat_jid = ? AND status = 'active'`)
      .all(chatJid) as Array<{ id: string }>;
    expect(afterDirect).toHaveLength(1);
    expect(afterDirect[0].id).toBe("cccccccc-3333-4333-8333-333333333333");
  });

  it("2.3 fences queued turns across pause, clears fallbackActiveSessions on dispose, and clears ambient buffer on /deinit-session", async () => {
    const sessionId = "sess-pause-fence";
    const groupJid = "group-fence@g.us";
    registry.createSession(sessionId, groupJid);

    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });

    let promptCalls = 0;
    let shouldFailPrimary = false;
    const primaryModel = { id: "primary-model", provider: "mock" };
    const fallbackModel = { id: "fallback-model", provider: "mock-fb" };

    const mockSession: any = {
      model: primaryModel,
      setModel: vi.fn(async (m: any) => {
        mockSession.model = m;
      }),
      prompt: vi.fn(async (text: string) => {
        promptCalls++;
        if (text === "turn-1") {
          await turn1Gate;
          return;
        }
        if (shouldFailPrimary && mockSession.model === primaryModel) {
          throw new Error("primary down");
        }
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Assistant reply"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: primaryModel,
      fallbackModel,
      fallbackCheckIdleMs: 60_000,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async () => {
        mockSession.model = primaryModel;
        return { session: mockSession };
      }),
    });

    const waLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
    };

    // Start turn-1 and queue turn-2 behind it
    const p1 = manager.deliverMessage(sessionId, groupJid, "turn-1", waLink);
    const p2 = manager.deliverMessage(sessionId, groupJid, "turn-2", waLink);

    await vi.waitFor(() => {
      expect(promptCalls).toBe(1);
    });

    // Pause session while turn-1 is running and turn-2 is queued
    await manager.disposeSession(sessionId);
    releaseTurn1();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBeNull();
    expect(r2).toBeNull();
    // turn-2 must NOT execute or reply after pause
    expect(promptCalls).toBe(1);
    expect(waLink.sendMessage).not.toHaveBeenCalled();

    // Now test fallbackActiveSessions reset across disposeSession:
    shouldFailPrimary = true;
    await manager.deliverMessage(sessionId, groupJid, "trigger-fallback", waLink);
    expect(mockSession.model).toBe(fallbackModel);

    // Pause/dispose within fallbackCheckIdleMs, then resume immediately
    await manager.disposeSession(sessionId);
    await expect(
      manager.deliverMessage(sessionId, groupJid, "after-resume-primary-still-down", waLink)
    ).resolves.toBe("Assistant reply");
    expect(mockSession.setModel).toHaveBeenLastCalledWith(fallbackModel);

    // Verify /deinit-session clears ambient ChatHistoryBuffer for the chat
    const chatHistoryBuffer = new ChatHistoryBuffer(15);
    chatHistoryBuffer.push(groupJid, { senderName: "Alice", text: "ambient chatter before pause" });

    const gatekeeper = new SessionGatekeeper({
      secretWord: SECRET,
      registry,
      sessionExistsOnDisk: () => true,
      onSessionPaused: (id) => manager.disposeSession(id),
    });

    const botJid = "bot@s.whatsapp.net";
    const handler = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager: manager,
      waLink: {
        getBotUserJid: () => botJid,
        getBotLid: () => null,
        getBotJids: () => [botJid],
        registerParticipants: vi.fn(),
        sendMessage: vi.fn().mockResolvedValue("out-cmd"),
        sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
        markAsRead: vi.fn().mockResolvedValue(undefined),
      },
      mediaManager: {
        downloadAndSaveImage: vi.fn(),
        downloadAndSaveDocument: vi.fn(),
      },
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
    });

    await handler(
      {
        chatJid: groupJid,
        senderJid: "user@s.whatsapp.net",
        fromMe: false,
        messageId: "deinit-1",
        kind: "text",
        text: "/deinit-session",
        mentionedJids: [botJid],
        rawMessage: { key: { remoteJid: groupJid, id: "deinit-1", fromMe: false } },
      },
      { groupMetadata: vi.fn().mockResolvedValue({ subject: "Grp", participants: [{ id: botJid }, { id: "u@s.whatsapp.net" }, { id: "v@s.whatsapp.net" }] }) }
    );

    expect(chatHistoryBuffer.flushFormattedContext(groupJid)).toBeUndefined();
    await manager.disposeAll();
  });

  it("2.4 deduplicates concurrent getOrCreateSession calls and shows active fallback model in /session status", async () => {
    const sessionId = "sess-dedupe-status";
    const chatJid = "chat-dedupe@s.whatsapp.net";

    const primaryModel = { id: "primary-m", provider: "prov-a" };
    const fallbackModel = { id: "fallback-m", provider: "prov-b" };

    const mockSession: any = {
      model: primaryModel,
      setModel: vi.fn(async (m: any) => {
        mockSession.model = m;
      }),
      prompt: vi.fn(async () => {
        if (mockSession.model === primaryModel) {
          throw new Error("primary fail");
        }
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Fallback ok"),
      getSessionStats: vi.fn().mockReturnValue({ totalMessages: 2, userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, tokens: {} }),
      getContextUsage: vi.fn().mockReturnValue({ tokens: 100, contextWindow: 1000, percent: 10 }),
      dispose: vi.fn(),
    };

    const sessionFactory = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 35));
      return { session: mockSession };
    });

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: primaryModel,
      fallbackModel,
      modelRuntime: {} as any,
      sessionFactory,
    });

    const waLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
    };

    const [s1, statusSummary] = await Promise.all([
      manager.getOrCreateSession(sessionId, chatJid),
      manager.getSessionStatusSummary(sessionId, chatJid),
    ]);

    expect(s1).toBe(mockSession);
    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(statusSummary).toContain("prov-a/primary-m");

    await manager.deliverMessage(sessionId, chatJid, "trigger fallback", waLink);
    const statusAfterFallback = await manager.getSessionStatusSummary(sessionId, chatJid);
    expect(statusAfterFallback).toContain("prov-b/fallback-m");

    await manager.disposeAll();
  });
});
