import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { createInboundMessageHandler } from "../../src/index.js";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { AgentSessionManager } from "../../src/agent-session-manager.js";
import { ChatHistoryBuffer } from "../../src/chat-history-buffer.js";
import { HookEngine } from "../../src/hook-engine.js";
import { HooksDatabase } from "../../src/hooks-db.js";

const getRegisteredTool = (resourceLoader: any, name: string) =>
  resourceLoader
    .getExtensions()
    .extensions.flatMap((ext: any) => [...ext.tools.values()])
    .find((t: any) => t.definition.name === name)?.definition;

describe("Issue 7: ACK_REACTION + READ_ALL_MESSAGES, Progress/Compaction Fencing, & Atomic Hook Catch-Up", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-ack-hook-sm-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("7.1 fires and clears ACK_REACTION and caches message key for react tool even when readAllMessages=true", async () => {
    const dmJid = "owner-ra-ack@s.whatsapp.net";
    const sessionId = "sess-ra-ack";
    registry.createSession(sessionId, dmJid);

    const events: string[] = [];
    let capturedResourceLoader: any;

    const mockWaLink: any = {
      getBotUserJid: () => "bot@s.whatsapp.net",
      getBotLid: () => null,
      getBotJids: () => ["bot@s.whatsapp.net"],
      registerParticipants: vi.fn(),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      markAsRead: vi.fn(async (k: any) => {
        events.push(`read:${k.id}`);
      }),
      sendReaction: vi.fn(async (_jid: string, k: any, emoji: string) => {
        events.push(`react:${k.id}:${emoji}`);
        return "rx-out";
      }),
    };

    const mockSession: any = {
      getContextUsage: vi.fn().mockReturnValue(null),
      prompt: vi.fn(async () => {
        const reactTool = getRegisteredTool(capturedResourceLoader, "react");
        const res = await reactTool.execute("tc-rx", { messageId: "msg-ack-1", emoji: "👍" });
        expect(res.isError).toBeUndefined();
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Noted!"),
      dispose: vi.fn(),
    };

    // Intentionally omit chatHistoryStore to verify recentMessageKeysByChat works under readAllMessages=true
    const agentManager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      ackReaction: "👀",
      sessionFactory: vi.fn(async (opts: any) => {
        capturedResourceLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    const gatekeeper = new SessionGatekeeper({
      secretWord: "sec",
      registry,
      sessionExistsOnDisk: (id) => agentManager.sessionExistsOnDisk(id),
    });

    const handler = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager,
      waLink: mockWaLink,
      mediaManager: {
        downloadAndSaveImage: vi.fn(),
        downloadAndSaveDocument: vi.fn(),
      } as any,
      chatHistoryBuffer: new ChatHistoryBuffer(15),
      groupMetadataCache: new Map(),
      readAllMessages: true,
    });

    const key = { remoteJid: dmJid, id: "msg-ack-1", fromMe: false };
    await handler(
      {
        chatJid: dmJid,
        senderJid: dmJid,
        fromMe: false,
        messageId: "msg-ack-1",
        kind: "text",
        text: "Check this",
        mentionedJids: [],
        rawMessage: { key },
      },
      {}
    );

    expect(mockWaLink.markAsRead).toHaveBeenCalledTimes(1);
    expect(mockWaLink.markAsRead).toHaveBeenCalledWith(key);
    expect(events).toEqual([
      "read:msg-ack-1",
      "react:msg-ack-1:👀",
      "react:msg-ack-1:👍",
      "react:msg-ack-1:",
    ]);

    await agentManager.disposeAll();
  });

  it("7.2 fences progress bubbles & queued runCompaction on stopSession and disposeSession", async () => {
    const chatJid = "progress-fence@s.whatsapp.net";
    const sessionId = "sess-prog-fence";

    let subscriber: ((ev: any) => Promise<void>) | undefined;
    let promptReject!: (err: Error) => void;
    let stepStartedResolve!: () => void;
    const stepStarted = new Promise<void>((r) => {
      stepStartedResolve = r;
    });

    const sentBubbles: string[] = [];
    const editedBubbles: Array<{ id: string; text: string }> = [];

    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn(async (_jid: string, text: string) => {
        sentBubbles.push(text);
        return `bubble-${sentBubbles.length}`;
      }),
      editMessage: vi.fn(async (_jid: string, key: any, text: string) => {
        editedBubbles.push({ id: key.id, text });
      }),
    };

    const mockSession: any = {
      isStreaming: false,
      getContextUsage: vi.fn().mockReturnValue({ tokens: 1000 }),
      subscribe: vi.fn((fn: any) => {
        subscriber = fn;
        return () => {
          subscriber = undefined;
        };
      }),
      clearQueue: vi.fn(),
      abort: vi.fn(async () => {
        mockSession.isStreaming = false;
        promptReject(new Error("Stopped"));
      }),
      compact: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn(async () => {
        mockSession.isStreaming = true;
        // Emit step 1 (creates bubble)
        await subscriber?.({
          type: "message_end",
          message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }] },
        });
        stepStartedResolve();
        await new Promise<void>((_res, rej) => {
          promptReject = rej;
        });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("done"),
      dispose: vi.fn(),
    };

    const agentManager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      progressMinSteps: 0,
      progressMinSeconds: 0,
      presenceHeartbeatMs: 20,
      sessionFactory: vi.fn(async () => ({ session: mockSession })),
    });

    // Part A: enqueue turn + queued runCompaction, then pause via disposeSession
    const turnPromise = agentManager.deliverMessage(sessionId, chatJid, "run", mockWaLink);
    await stepStarted;

    // Bubble 1 was sent during active turn
    expect(sentBubbles).toHaveLength(1);
    const compactPromise = agentManager.runCompaction(sessionId, "idle compact");

    // Pause session while turn is mid-flight -> bubble must finalize to _Stopped_, NOT _Completed_
    await agentManager.disposeSession(sessionId);
    // Late message_end arrives after pause before prompt settles -> must NOT send/edit bubble
    await subscriber?.({
      type: "message_end",
      message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "ls", arguments: {} }] },
    });

    promptReject(new Error("Disposed"));
    await expect(turnPromise).resolves.toBeNull();
    await compactPromise;

    expect(mockSession.compact).not.toHaveBeenCalled();
    expect(editedBubbles).toHaveLength(1);
    expect(editedBubbles[0].text).toBe("⏹️ _Stopped_");

    // Part B: enqueue another turn + runCompaction, then call stopSession -> runCompaction is cancelled
    sentBubbles.length = 0;
    editedBubbles.length = 0;
    const turn2 = agentManager.deliverMessage(sessionId, chatJid, "run 2", mockWaLink);
    await new Promise((r) => setTimeout(r, 15));
    const compact2 = agentManager.runCompaction(sessionId, "idle compact 2");
    await agentManager.stopSession(sessionId);
    await expect(turn2).resolves.toBeNull();
    await compact2;
    expect(mockSession.compact).not.toHaveBeenCalled();

    await agentManager.disposeAll();
  });

  it("7.3 claims caught-up hook events atomically per event so mid-catch-up pause preserves remaining events", async () => {
    const chatJid = "hook-catchup@s.whatsapp.net";
    const sessionId = "sess-hook-catchup";
    registry.createSession(sessionId, chatJid);
    registry.pauseSession(sessionId);

    const hooksDir = path.join(tmpDir, "sessions", sessionId);
    await fs.mkdir(hooksDir, { recursive: true });
    const hdb = new HooksDatabase(path.join(hooksDir, "hooks.sqlite"));
    hdb.enqueuePendingEvent({ id: "evt-1", hookId: "hk_1", reason: "triggered", promptText: "First event" });
    await new Promise((r) => setTimeout(r, 5));
    hdb.enqueuePendingEvent({ id: "evt-2", hookId: "hk_2", reason: "triggered", promptText: "Second event" });
    hdb.close();

    const fired: string[] = [];
    const engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (item) => {
        fired.push(item.prompt);
        if (fired.length === 1) {
          // Pause session while evt-1 is being delivered
          registry.pauseSession(sessionId);
        }
      },
    });

    registry.resumeSession(sessionId, chatJid);
    await engine.catchUpSession(sessionId);

    // Only evt-1 was claimed & delivered; evt-2 remains undelivered in SQLite
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain("First event");

    const hdbCheck = new HooksDatabase(path.join(hooksDir, "hooks.sqlite"));
    const remaining = hdbCheck.listUndeliveredEvents();
    hdbCheck.close();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe("evt-2");

    // Re-resuming delivers evt-2 exactly once even under concurrent catchUpSession calls
    registry.resumeSession(sessionId, chatJid);
    await Promise.all([engine.catchUpSession(sessionId), engine.catchUpSession(sessionId)]);
    expect(fired).toHaveLength(2);
    expect(fired[1]).toContain("Second event");

    await engine.stop();
  });
});
