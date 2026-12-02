import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { AgentSessionManager, buildDefaultPreamble } from "../../src/agent-session-manager.js";

const getRegisteredTool = (resourceLoader: any, name: string) =>
  resourceLoader
    .getExtensions()
    .extensions.flatMap((ext: any) => [...ext.tools.values()])
    .find((t: any) => t.definition.name === name)?.definition;

describe("Send Message Tool Regression Suite", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-send-msg-reg-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("includes send_message and send_file in session tools allowlist and documents send_message in preamble", async () => {
    let capturedOpts: any;
    const mockSession: any = { dispose: vi.fn() };
    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedOpts = opts;
        return { session: mockSession };
      }),
    });

    await manager.getOrCreateSession("sess-allowlist", "chat-1@s.whatsapp.net");

    expect(capturedOpts.tools).toEqual(expect.arrayContaining(["send_message", "send_file"]));

    const preamble = buildDefaultPreamble(
      { chatJid: "chat-1@s.whatsapp.net", sessionId: "sess-allowlist" },
      "Asia/Jakarta"
    );
    expect(preamble).toContain("'send_message'");
    expect(preamble).toContain("do not repeat text already sent via 'send_message'");
  });

  it("supports cold /session warmup before deliverMessage and defaultSender binding", async () => {
    let capturedResourceLoader: any;
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-msg-cold-1"),
    };

    const mockSession: any = {
      getSessionStats: vi.fn().mockReturnValue({ totalMessages: 0 }),
      getContextUsage: vi.fn().mockReturnValue(null),
      prompt: vi.fn(async () => {
        const sendMessageTool = getRegisteredTool(capturedResourceLoader, "send_message");
        expect(sendMessageTool).toBeDefined();
        const res = await sendMessageTool.execute("tc-cold", { text: "Mid-turn hello" });
        expect(res.isError).toBeUndefined();
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Turn complete"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedResourceLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    // Warm session via /session status lookup without any sender passed
    await manager.getSessionStatusSummary("sess-cold", "chat-cold@s.whatsapp.net");

    // Subsequent deliverMessage dynamically binds mockWaLink for the cached session
    await manager.deliverMessage("sess-cold", "chat-cold@s.whatsapp.net", "hi", mockWaLink);

    expect(mockWaLink.sendMessage).toHaveBeenNthCalledWith(
      1,
      "chat-cold@s.whatsapp.net",
      "Mid-turn hello"
    );
    expect(mockWaLink.sendMessage).toHaveBeenNthCalledWith(
      2,
      "chat-cold@s.whatsapp.net",
      "Turn complete"
    );

    // Also verify defaultSender works directly on a cold session
    const defaultSender = {
      sendMessage: vi.fn().mockResolvedValue("default-sender-msg-1"),
      sendFile: vi.fn().mockResolvedValue("default-sender-file-1"),
    };
    let capturedDefaultLoader: any;
    const managerWithDefault = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      defaultSender,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedDefaultLoader = opts.resourceLoader;
        return { session: { dispose: vi.fn() } as any };
      }),
    });

    await managerWithDefault.getSessionStatusSummary("sess-default-sender", "chat-def@g.us");
    const tool = getRegisteredTool(capturedDefaultLoader, "send_message");
    expect(tool).toBeDefined();
    await tool.execute("tc-def", { text: "Via defaultSender" });
    expect(defaultSender.sendMessage).toHaveBeenCalledWith("chat-def@g.us", "Via defaultSender");
  });

  it("delivers mid-turn update and distinct final reply in order", async () => {
    let capturedLoader: any;
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-msg-1"),
    };

    const mockSession: any = {
      prompt: vi.fn(async () => {
        const tool = getRegisteredTool(capturedLoader, "send_message");
        await tool.execute("tc-1", { text: "Checking logs now..." });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Found root cause in worker.ts."),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    const reply = await manager.deliverMessage("sess-distinct", "chat@g.us", "investigate", mockWaLink);

    expect(reply).toBe("Found root cause in worker.ts.");
    expect(mockWaLink.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockWaLink.sendMessage).toHaveBeenNthCalledWith(1, "chat@g.us", "Checking logs now...");
    expect(mockWaLink.sendMessage).toHaveBeenNthCalledWith(
      2,
      "chat@g.us",
      "Found root cause in worker.ts."
    );
  });

  it("suppresses verbatim end-of-turn duplicate when identical text was already sent via send_message", async () => {
    let capturedLoader: any;
    let subscriberCallback: any;
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi
        .fn()
        .mockResolvedValueOnce("prog-msg-1")
        .mockResolvedValueOnce("mid-turn-msg-1"),
      editMessage: vi.fn().mockResolvedValue("prog-msg-1"),
    };

    const mockSession: any = {
      subscribe: vi.fn((cb: any) => {
        subscriberCallback = cb;
        return () => {};
      }),
      prompt: vi.fn(async () => {
        await subscriberCallback({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [
              {
                type: "toolCall",
                name: "send_message",
                arguments: { text: "All tasks completed!" },
              },
            ],
          },
        });
        const tool = getRegisteredTool(capturedLoader, "send_message");
        await tool.execute("tc-dup", { text: "All tasks completed!" });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("<TimeAware>now</TimeAware>  All tasks completed!  "),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      progressMinSteps: 0,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    await manager.deliverMessage("sess-dup", "chat-dup@g.us", "run", mockWaLink);

    const directCalls = mockWaLink.sendMessage.mock.calls.filter(
      ([, body]) => body === "All tasks completed!"
    );
    expect(directCalls).toHaveLength(1);
    expect(mockWaLink.editMessage).toHaveBeenCalledWith(
      "chat-dup@g.us",
      { remoteJid: "chat-dup@g.us", id: "prog-msg-1", fromMe: true },
      expect.stringContaining("Completed")
    );
    expect(mockWaLink.sendPresenceUpdate).toHaveBeenLastCalledWith("chat-dup@g.us", "paused");
  });

  it("does NOT suppress final reply when mid-turn send_message fails", async () => {
    let capturedLoader: any;
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi
        .fn()
        .mockRejectedValueOnce(new Error("Transient send error"))
        .mockResolvedValueOnce("final-msg-1"),
    };

    let toolResult: any;
    const mockSession: any = {
      prompt: vi.fn(async () => {
        const tool = getRegisteredTool(capturedLoader, "send_message");
        toolResult = await tool.execute("tc-fail", { text: "Final answer" });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Final answer"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    await manager.deliverMessage("sess-fail", "chat-fail@g.us", "go", mockWaLink);

    expect(toolResult.isError).toBe(true);
    expect(mockWaLink.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockWaLink.sendMessage).toHaveBeenNthCalledWith(2, "chat-fail@g.us", "Final answer");
  });

  it("blocks mid-turn send_message after disposeSession bumps epoch", async () => {
    let capturedLoader: any;
    let toolResult: any;
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("should-not-send"),
    };

    let manager!: AgentSessionManager;
    const mockSession: any = {
      prompt: vi.fn(async () => {
        await manager.disposeSession("sess-epoch");
        const tool = getRegisteredTool(capturedLoader, "send_message");
        toolResult = await tool.execute("tc-paused", { text: "After deinit" });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Ignored final"),
      dispose: vi.fn(),
    };

    manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    const reply = await manager.deliverMessage("sess-epoch", "chat-epoch@g.us", "work", mockWaLink);

    expect(reply).toBeNull();
    expect(toolResult.isError).toBe(true);
    expect(toolResult.content[0].text).toContain("Session is no longer active");
    expect(mockWaLink.sendMessage).not.toHaveBeenCalled();
  });

  it("renders a truncated preview of send_message tool calls inside progress bubbles", async () => {
    let subscriberCallback: any;
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("prog-msg-preview"),
      editMessage: vi.fn().mockResolvedValue("prog-msg-preview"),
    };

    const mockSession: any = {
      subscribe: vi.fn((cb: any) => {
        subscriberCallback = cb;
        return () => {};
      }),
      prompt: vi.fn(async () => {
        await subscriberCallback({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [
              {
                type: "toolCall",
                name: "send_message",
                arguments: {
                  text: "Heads up: deploying container build now and verifying healthcheck",
                },
              },
            ],
          },
        });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Deploy complete"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      progressMinSteps: 0,
      sessionFactory: vi.fn().mockResolvedValue({ session: mockSession }),
    });

    await manager.deliverMessage("sess-preview", "chat-preview@g.us", "deploy", mockWaLink);

    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(
      "chat-preview@g.us",
      expect.stringContaining('• 🛠 `send_message`: "Heads up: deploying container build now ..."')
    );
  });
});
