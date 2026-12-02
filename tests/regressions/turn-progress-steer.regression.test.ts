import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { AgentSessionManager } from "../../src/agent-session-manager.js";

describe("Turn Progress & Steering State Machine Regression Suite", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-turn-sm-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("4.1 serializes progress flushes so rapid tool steps emit one progress bubble and finally edits it to completed", async () => {
    let subscriberCallback: any;
    const sentMessages: string[] = [];
    const editedMessages: Array<{ id: string; text: string }> = [];

    const mockWaLink: any = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn(async (_jid: string, text: string) => {
        if (text.includes("Working on your request")) {
          // Simulate WhatsApp network latency while second event + finally arrive
          await new Promise((r) => setTimeout(r, 60));
        }
        sentMessages.push(text);
        return `msg-${sentMessages.length}`;
      }),
      editMessage: vi.fn(async (_jid: string, key: any, text: string) => {
        editedMessages.push({ id: key.id, text });
        return `edit-${editedMessages.length}`;
      }),
    };

    const mockSession: any = {
      subscribe: vi.fn((cb) => {
        subscriberCallback = cb;
        return () => {};
      }),
      prompt: vi.fn(async () => {
        // Emit two rapid toolUse events without awaiting subscriber (matches Pi event emitter)
        void subscriberCallback({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }],
          },
        });
        await new Promise((r) => setTimeout(r, 10));
        void subscriberCallback({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", name: "bash", arguments: { command: "pwd" } }],
          },
        });
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Final answer"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test", provider: "mock" } as any,
      modelRuntime: {} as any,
      progressMinSteps: 0,
      progressMinSeconds: 90,
      sessionFactory: vi.fn().mockResolvedValue({ session: mockSession }),
    });

    await manager.deliverMessage("sess-prog-race", "chat@g.us", "run tools", mockWaLink);

    const progressCreates = sentMessages.filter((t) => t.includes("Working on your request"));
    expect(progressCreates).toHaveLength(1);
    expect(sentMessages.at(-1)).toBe("Final answer");
    expect(editedMessages.some((e) => e.text.includes("Completed (2 turns)"))).toBe(true);

    await manager.disposeAll();
  });

  it("4.2 invokes session.steer synchronously before awaiting markAsRead to prevent TOCTOU race", async () => {
    const events: string[] = [];
    const mockSession: any = {
      isStreaming: true,
      steer: vi.fn(async () => {
        expect(mockSession.isStreaming).toBe(true);
        events.push("steer");
      }),
      dispose: vi.fn(),
    };

    const mockWaLink: any = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
      markAsRead: vi.fn(async () => {
        // Turn completes during markAsRead network call
        mockSession.isStreaming = false;
        events.push("markAsRead");
      }),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn().mockResolvedValue({ session: mockSession }),
    });

    await manager.getOrCreateSession("sess-steer-toctou", "chat@g.us");

    const steered = await manager.steerSession(
      "sess-steer-toctou",
      "chat@g.us",
      "stop now",
      mockWaLink,
      { remoteJid: "chat@g.us", id: "steer-1", fromMe: false }
    );

    expect(steered).toBe(true);
    expect(mockSession.steer).toHaveBeenCalledWith("stop now");
    expect(events[0]).toBe("steer");

    await manager.disposeAll();
  });
});
