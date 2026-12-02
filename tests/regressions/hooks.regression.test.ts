import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { SessionRegistry } from "../../src/session-registry.js";
import { HookEngine } from "../../src/hook-engine.js";
import { AgentSessionManager, buildDefaultPreamble } from "../../src/agent-session-manager.js";

const getRegisteredTool = (resourceLoader: any, name: string) =>
  resourceLoader
    .getExtensions()
    .extensions.flatMap((ext: any) => [...ext.tools.values()])
    .find((t: any) => t.definition.name === name)?.definition;

describe("Programmatic Hook System Regression Suite", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;
  let hookEngine: HookEngine | undefined;
  let manager: AgentSessionManager | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-hooks-reg-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
  });

  afterEach(async () => {
    if (hookEngine) {
      await hookEngine.stop();
      hookEngine = undefined;
    }
    if (manager) {
      await manager.disposeAll();
      manager = undefined;
    }
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("wires hook tool, preamble, /session status summary, and progress previews in AgentSessionManager", async () => {
    const sessionId = "sess-hook-mgr";
    const chatJid = "chat-hook-mgr@g.us";
    registry.createSession(sessionId, chatJid);

    hookEngine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: vi.fn(),
    });
    await hookEngine.start();

    let capturedOpts: any;
    let subscriberCallback: any;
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
                name: "hook",
                arguments: { action: "create", label: "nightly-sync", prompt: "Summarize" },
              },
            ],
          },
        });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Started job"),
      getSessionStats: vi.fn().mockReturnValue({ totalMessages: 2 }),
      getContextUsage: vi.fn().mockReturnValue(null),
      dispose: vi.fn(),
    };

    manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      hookEngine,
      progressMinSteps: 0,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedOpts = opts;
        return { session: mockSession };
      }),
    });

    await hookEngine.createHook(sessionId, { label: "nightly-sync", prompt: "Summarize" });
    const summary = await manager.getSessionStatusSummary(sessionId, chatJid);

    expect(capturedOpts.tools).toEqual(expect.arrayContaining(["hook"]));
    expect(summary).toContain("*Hooks*");
    expect(summary).toContain("Active: 1 hook(s)");

    const preamble = buildDefaultPreamble({ chatJid, sessionId }, "Asia/Jakarta");
    expect(preamble).toContain("'hook'");

    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("prog-1"),
      editMessage: vi.fn().mockResolvedValue("prog-1"),
    };

    await manager.deliverMessage(sessionId, chatJid, "run nightly", mockWaLink);
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(
      chatJid,
      expect.stringContaining("• 🛠 `hook`: create (nightly-sync)")
    );
  });

  it("allows strictly 1 successful trigger across concurrent simultaneous POST requests to a once hook", async () => {
    const sessionId = "sess-race-once";
    const chatJid = "chat-race@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);

    const onFireCalls: any[] = [];
    hookEngine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (evt) => {
        onFireCalls.push(evt);
      },
    });
    await hookEngine.start();

    const { url } = await hookEngine.createHook(sessionId, {
      mode: "once",
      prompt: "Process result",
    });

    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        fetch(url, {
          method: "POST",
          body: `attempt-${i}`,
        })
      )
    );

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 202)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409 || s === 410)).toHaveLength(4);

    await new Promise((r) => setTimeout(r, 30));
    expect(onFireCalls).toHaveLength(1);
  });

  it("delivers end-to-end hook trigger through AgentSessionManager to WhatsApp chat", async () => {
    const sessionId = "sess-e2e-hook";
    const chatJid = "chat-e2e@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);

    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-hook-reply-1"),
    };

    let capturedLoader: any;
    const mockSession: any = {
      prompt: vi.fn().mockResolvedValue(undefined),
      getLastAssistantText: vi.fn().mockReturnValue("Your export finished cleanly!"),
      dispose: vi.fn(),
    };

    hookEngine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (evt) => {
        await manager!.deliverMessage(evt.sessionId, evt.chatJid, evt.prompt, mockWaLink);
      },
    });
    await hookEngine.start();

    manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      hookEngine,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    await manager.getOrCreateSession(sessionId, chatJid, undefined, mockWaLink);
    const hookTool = getRegisteredTool(capturedLoader, "hook");
    expect(hookTool).toBeDefined();

    const createdRes = await hookTool.execute("tc-create", {
      action: "create",
      label: "export-csv",
      prompt: "Send the exported CSV summary to the user.",
    });
    const text: string = createdRes.content[0].text;
    const urlMatch = text.match(/http:\/\/127\.0\.0\.1:\d+\/hooks\/hk_[a-f0-9]{32}/);
    expect(urlMatch).not.toBeNull();

    const fireRes = await fetch(urlMatch![0], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: "/tmp/out.csv", rows: 150 }),
    });
    expect(fireRes.status).toBe(202);

    await vi.waitFor(() => {
      expect(mockWaLink.sendMessage).toHaveBeenCalledWith(
        chatJid,
        "Your export finished cleanly!"
      );
    });

    expect(mockSession.prompt).toHaveBeenCalledTimes(1);
    const [promptArg] = mockSession.prompt.mock.calls[0];
    expect(promptArg).toContain("Send the exported CSV summary to the user.");
    expect(promptArg).toContain('"rows": 150');
  });

  it("cancels pending dead-man expiry timers on stop() so nothing fires post-shutdown", async () => {
    registry.createSession("sess-stop", "chat-stop@s.whatsapp.net");
    const onFire = vi.fn();

    hookEngine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      minTtlSeconds: 0.05,
      onFire,
    });
    await hookEngine.start();

    await hookEngine.createHook("sess-stop", {
      label: "cancelled-by-stop",
      prompt: "Must not fire",
      ttlSeconds: 0.08,
      notifyOnTimeout: true,
    });

    await hookEngine.stop();
    await new Promise((r) => setTimeout(r, 150));
    expect(onFire).not.toHaveBeenCalled();
  });
});
