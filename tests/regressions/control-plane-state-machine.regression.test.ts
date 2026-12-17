import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { AgentSessionManager } from "../../src/agent-session-manager.js";

describe("Issue 6: Control-Plane Head-of-Line Deadlock & Cold-Init /think Race", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-ctl-sm-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("6.1a does not deadlock /stop or /steer behind a queued /compact waiting on an active turn", async () => {
    const chatJid = "ctl-deadlock@s.whatsapp.net";
    const sessionId = "sess-ctl-1";
    registry.createSession(sessionId, chatJid);

    let turnStartedResolve!: () => void;
    const turnStarted = new Promise<void>((r) => {
      turnStartedResolve = r;
    });
    let rejectPrompt!: (err: Error) => void;

    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
    };

    const mockSession: any = {
      isStreaming: false,
      getContextUsage: vi.fn().mockReturnValue({ tokens: 1000 }),
      clearQueue: vi.fn(),
      abort: vi.fn(async () => {
        mockSession.isStreaming = false;
        rejectPrompt(new Error("Aborted"));
      }),
      compact: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn(async () => {
        mockSession.isStreaming = true;
        turnStartedResolve();
        await new Promise<void>((_res, rej) => {
          rejectPrompt = rej;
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
      sessionFactory: vi.fn(async () => ({ session: mockSession })),
    });

    const gatekeeper = new SessionGatekeeper({
      secretWord: "sec",
      registry,
      sessionExistsOnDisk: (id) => agentManager.sessionExistsOnDisk(id),
      onStop: async (sid) => {
        const { stopped } = await agentManager.stopSession(sid);
        return stopped ? "🛑 Stopped" : "Nothing running";
      },
      onCompact: async (sid, jid, instr) => agentManager.compactSessionNow(sid, jid, instr),
      onSessionPaused: async (sid) => agentManager.disposeSession(sid),
    });

    // 1. Start active turn T1
    const turnPromise = agentManager.deliverMessage(sessionId, chatJid, "long work", mockWaLink);
    await turnStarted;

    // 2. Send /compact while T1 is running (queues behind T1)
    const compactPromise = gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/compact",
    });
    // Let /compact enter _decideLocked and queue on sessionQueues
    await new Promise((r) => setTimeout(r, 10));

    // 3. /steer and /stop must NOT hang waiting for compactPromise / T1
    const steerDecision = await Promise.race([
      gatekeeper.handleMessage({ chatJid, senderJid: chatJid, text: "/steer pivot now" }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("/steer deadlocked")), 250)),
    ]);
    expect(steerDecision.type).toBe("steer");

    const stopDecision = await Promise.race([
      gatekeeper.handleMessage({ chatJid, senderJid: chatJid, text: "/stop" }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("/stop deadlocked")), 250)),
    ]);
    expect(stopDecision).toEqual({
      type: "reply",
      text: "🛑 Stopped",
      sessionId,
    });

    await expect(turnPromise).resolves.toBeNull();
    const compactDecision = await compactPromise;
    expect(compactDecision).toEqual({
      type: "reply",
      text: "ℹ️ Compaction cancelled.",
      sessionId,
    });
    expect(mockSession.compact).not.toHaveBeenCalled();

    await agentManager.disposeAll();
  });

  it("6.1b allows /deinit-session immediately even while /compact is queued behind an active turn", async () => {
    const chatJid = "ctl-pause@s.whatsapp.net";
    const sessionId = "sess-ctl-pause";
    registry.createSession(sessionId, chatJid);

    let turnStartedResolve!: () => void;
    const turnStarted = new Promise<void>((r) => {
      turnStartedResolve = r;
    });
    let resolvePrompt!: () => void;

    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
    };

    const mockSession: any = {
      getContextUsage: vi.fn().mockReturnValue({ tokens: 1000 }),
      compact: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn(async () => {
        turnStartedResolve();
        await new Promise<void>((r) => {
          resolvePrompt = r;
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
      sessionFactory: vi.fn(async () => ({ session: mockSession })),
    });

    const gatekeeper = new SessionGatekeeper({
      secretWord: "sec",
      registry,
      sessionExistsOnDisk: (id) => agentManager.sessionExistsOnDisk(id),
      onCompact: async (sid, jid, instr) => agentManager.compactSessionNow(sid, jid, instr),
      onSessionPaused: async (sid) => agentManager.disposeSession(sid),
    });

    const turnPromise = agentManager.deliverMessage(sessionId, chatJid, "work", mockWaLink);
    await turnStarted;

    const compactPromise = gatekeeper.handleMessage({ chatJid, senderJid: chatJid, text: "/compact" });
    await new Promise((r) => setTimeout(r, 10));

    const deinitDecision = await Promise.race([
      gatekeeper.handleMessage({ chatJid, senderJid: chatJid, text: "/deinit-session" }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("/deinit-session deadlocked")), 250)),
    ]);
    expect(deinitDecision.type).toBe("reply");
    expect((deinitDecision as any).text).toContain("session paused");
    expect(registry.findActiveByChatJid(chatJid)).toBeNull();

    resolvePrompt();
    await turnPromise;
    const compactDecision = await compactPromise;
    expect((compactDecision as any).text).toBe("ℹ️ Compaction cancelled.");
    expect(mockSession.compact).not.toHaveBeenCalled();

    await agentManager.disposeAll();
  });

  it("6.2 preserves /think update in both meta.json and live session during concurrent cold getOrCreateSession", async () => {
    const chatJid = "ctl-think@s.whatsapp.net";
    const sessionId = "sess-ctl-think";

    let factoryEnteredResolve!: () => void;
    const factoryEntered = new Promise<void>((r) => {
      factoryEnteredResolve = r;
    });
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((r) => {
      releaseFactory = r;
    });

    const mockSession: any = {
      setThinkingLevel: vi.fn(),
      dispose: vi.fn(),
    };

    const agentManager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      thinkingLevel: "medium",
      sessionFactory: vi.fn(async () => {
        factoryEnteredResolve();
        await factoryGate;
        return { session: mockSession };
      }),
    });

    const createPromise = agentManager.getOrCreateSession(sessionId, chatJid);
    await factoryEntered;

    // Concurrent /think while sessionFactory is still initializing cold session
    const thinkReply = await agentManager.setSessionThinkingLevel(sessionId, chatJid, "high");
    expect(thinkReply).toContain("`high`");

    releaseFactory();
    await createPromise;

    // Both live session and persisted meta.json must reflect "high"
    expect(mockSession.setThinkingLevel).toHaveBeenCalledWith("high");
    const metaRaw = await fs.readFile(path.join(tmpDir, "sessions", sessionId, "meta.json"), "utf8");
    const meta = JSON.parse(metaRaw);
    expect(meta.thinkingLevel).toBe("high");
    expect(meta.piSessionFile).toBeTruthy();

    await agentManager.disposeAll();
  });
});
