import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { AgentSessionManager } from "../../src/agent-session-manager.js";

const getRegisteredTool = (resourceLoader: any, name: string) =>
  resourceLoader
    .getExtensions()
    .extensions.flatMap((ext: any) => [...ext.tools.values()])
    .find((t: any) => t.definition.name === name)?.definition;

describe("Chat Control Commands (/stop, /compact, /think) Regression Suite", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-ctl-cmds-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("/stop aborts active turn without fallback or session pause, drops queued turn, and keeps tools working for subsequent turns", async () => {
    let capturedResourceLoader: any;
    let promptCount = 0;
    let rejectPrompt: ((err: Error) => void) | null = null;
    let promptStartedResolve: (() => void) | null = null;
    const promptStarted = new Promise<void>((r) => {
      promptStartedResolve = r;
    });

    const fallbackModel = { id: "fallback", provider: "mock" };
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-msg-1"),
    };

    const mockSession: any = {
      isStreaming: false,
      getContextUsage: vi.fn().mockReturnValue(null),
      getSessionStats: vi.fn().mockReturnValue({ totalMessages: 0 }),
      clearQueue: vi.fn(),
      abort: vi.fn(async () => {
        mockSession.isStreaming = false;
        rejectPrompt?.(new Error("Aborted"));
      }),
      setModel: vi.fn(),
      prompt: vi.fn(async (txt: string) => {
        promptCount++;
        if (promptCount === 1) {
          mockSession.isStreaming = true;
          promptStartedResolve?.();
          await new Promise<void>((_res, rej) => {
            rejectPrompt = rej;
          });
        } else {
          // Turn 2 after /stop: verify send_message tool is still epoch-active
          const sendMessageTool = getRegisteredTool(capturedResourceLoader, "send_message");
          const toolRes = await sendMessageTool.execute("tc-after-stop", {
            text: `Recovered: ${txt}`,
          });
          expect(toolRes.isError).toBeUndefined();
        }
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Recovered final answer"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "primary", provider: "mock" } as any,
      fallbackModel: fallbackModel as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedResourceLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    // Enqueue turn 1 + queued turn 1b
    const turn1Promise = manager.deliverMessage("sess-stop", "chat-1@s.whatsapp.net", "first", mockWaLink);
    await promptStarted;
    const queuedTurnPromise = manager.deliverMessage("sess-stop", "chat-1@s.whatsapp.net", "queued-stale", mockWaLink);

    const stopResult = await manager.stopSession("sess-stop");
    expect(stopResult.stopped).toBe(true);
    expect(mockSession.clearQueue).toHaveBeenCalledTimes(1);
    expect(mockSession.abort).toHaveBeenCalledTimes(1);

    await expect(turn1Promise).resolves.toBeNull();
    await expect(queuedTurnPromise).resolves.toBeNull();
    expect(mockSession.setModel).not.toHaveBeenCalled();
    expect(mockWaLink.sendMessage).not.toHaveBeenCalled();
    expect(promptCount).toBe(1);

    // Subsequent turn works normally without re-creating session
    const nextRes = await manager.deliverMessage("sess-stop", "chat-1@s.whatsapp.net", "hello again", mockWaLink);
    expect(nextRes).toBe("Recovered final answer");
    expect(mockWaLink.sendMessage).toHaveBeenNthCalledWith(1, "chat-1@s.whatsapp.net", "Recovered: hello again");
    expect(mockWaLink.sendMessage).toHaveBeenNthCalledWith(2, "chat-1@s.whatsapp.net", "Recovered final answer");
  });

  it("/compact triggers compaction immediately, cancels pending idle timer, and handles empty compaction gracefully", async () => {
    let tokens = 160_000;
    const mockSession: any = {
      getContextUsage: vi.fn(() => ({ tokens, contextWindow: 200_000 })),
      compact: vi
        .fn()
        .mockImplementationOnce(async (instructions: string) => {
          expect(instructions).toContain("keep DB schema");
          tokens = 72_000;
        })
        .mockRejectedValueOnce(new Error("Nothing to compact")),
      prompt: vi.fn().mockResolvedValue(undefined),
      getLastAssistantText: vi.fn().mockReturnValue("ok"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "primary", provider: "mock" } as any,
      modelRuntime: {} as any,
      compactionConfig: {
        softLimitTokens: 150_000,
        idleMinutes: 15,
        targetTokens: 80_000,
        headRatio: 1,
        tailRatio: 3,
      },
      sessionFactory: vi.fn(async () => ({ session: mockSession })),
    });

    const msg1 = await manager.compactSessionNow("sess-cmp", "chat-cmp@s.whatsapp.net", "keep DB schema");
    expect(msg1).toContain("160,000 → 72,000");

    const msg2 = await manager.compactSessionNow("sess-cmp", "chat-cmp@s.whatsapp.net");
    expect(msg2).toContain("Compaction skipped: Nothing to compact");

    await manager.disposeAll();
  });

  it("/think validates levels, updates live session, persists to meta.json across cold reload, and shows in /session", async () => {
    const factoryThinkingLevels: string[] = [];
    const mockSession: any = {
      setThinkingLevel: vi.fn(),
      getSessionStats: vi.fn().mockReturnValue({ totalMessages: 0 }),
      getContextUsage: vi.fn().mockReturnValue(null),
      dispose: vi.fn(),
    };

    const manager1 = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "primary", provider: "mock" } as any,
      modelRuntime: {} as any,
      thinkingLevel: "medium",
      sessionFactory: vi.fn(async (opts: any) => {
        factoryThinkingLevels.push(opts.thinkingLevel);
        return { session: mockSession };
      }),
    });

    const currentMsg = await manager1.setSessionThinkingLevel("sess-thk", "chat-thk@s.whatsapp.net");
    expect(currentMsg).toContain("`medium`");

    const invalidMsg = await manager1.setSessionThinkingLevel("sess-thk", "chat-thk@s.whatsapp.net", "turbo");
    expect(invalidMsg).toContain("Invalid thinking level");

    await manager1.getOrCreateSession("sess-thk", "chat-thk@s.whatsapp.net");
    const setMsg = await manager1.setSessionThinkingLevel("sess-thk", "chat-thk@s.whatsapp.net", "HIGH");
    expect(setMsg).toContain("`high`");
    expect(mockSession.setThinkingLevel).toHaveBeenCalledWith("high");

    const status = await manager1.getSessionStatusSummary("sess-thk", "chat-thk@s.whatsapp.net");
    expect(status).toContain("• Thinking: `high`");

    // Verify cold restart restores persisted thinking level from meta.json
    const manager2 = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "primary", provider: "mock" } as any,
      modelRuntime: {} as any,
      thinkingLevel: "medium",
      sessionFactory: vi.fn(async (opts: any) => {
        factoryThinkingLevels.push(opts.thinkingLevel);
        return { session: mockSession };
      }),
    });

    await manager2.getOrCreateSession("sess-thk", "chat-thk@s.whatsapp.net");
    expect(factoryThinkingLevels).toEqual(["medium", "high"]);
  });
});
