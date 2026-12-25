import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerNoReplyTool } from "../src/no-reply-tool.js";
import { AgentSessionManager, buildDefaultPreamble } from "../src/agent-session-manager.js";

describe("no_reply tool", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-noreply-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("registers no_reply, records trimmed reason, and enforces isActiveEpoch", async () => {
    const onNoReply = vi.fn();
    let active = true;
    let registeredTool: any;

    registerNoReplyTool(onNoReply, () => active)({
      registerTool: (tool: any) => {
        registeredTool = tool;
      },
    });

    expect(registeredTool.name).toBe("no_reply");

    const okRes = await registeredTool.execute("call-1", { reason: "  nothing new  " });
    expect(okRes.isError).toBeUndefined();
    expect(onNoReply).toHaveBeenCalledWith("nothing new");

    active = false;
    const staleRes = await registeredTool.execute("call-2", { reason: "stale" });
    expect(staleRes.isError).toBe(true);
    expect(onNoReply).toHaveBeenCalledTimes(1);
  });

  it("suppresses final WhatsApp reply when called mid-turn, preserves send_message, and resets next turn", async () => {
    const sendMessage = vi.fn().mockResolvedValue("msg-1");
    const sendReaction = vi.fn().mockResolvedValue(undefined);
    const sendPresenceUpdate = vi.fn().mockResolvedValue(undefined);
    const markAsRead = vi.fn().mockResolvedValue(undefined);
    const waLink: any = {
      sendMessage,
      sendReaction,
      sendPresenceUpdate,
      markAsRead,
    };

    let registeredTools = new Map<string, any>();
    let turnNumber = 0;

    const mockSession: any = {
      prompt: vi.fn(async () => {
        turnNumber += 1;
        if (turnNumber === 1) {
          // Turn 1: scheduled check finds nothing useful -> calls no_reply
          await registeredTools.get("no_reply").execute("t1-nr", { reason: "no new alerts" });
        } else if (turnNumber === 2) {
          // Turn 2: sends mid-turn update via send_message, then suppresses closing text
          await registeredTools.get("send_message").execute("t2-sm", { text: "Heads up: done!" });
          await registeredTools.get("no_reply").execute("t2-nr", { reason: "already sent" });
        }
      }),
      getLastAssistantText: vi.fn(() => {
        if (turnNumber === 1) return "Checked everything, nothing to report.";
        if (turnNumber === 2) return "Closing note that should not be sent.";
        return "Normal reply on turn 3.";
      }),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "pi-agent-home"),
      model: { id: "mock-model" },
      modelRuntime: {},
      ackReaction: "👀",
      sessionFactory: async (opts: any) => {
        registeredTools = new Map();
        const factories = opts.resourceLoader?.extensionFactories ?? [];
        const pi = {
          registerTool: (tool: any) => {
            registeredTools.set(tool.name, tool);
          },
          registerProvider: vi.fn(),
          registerCommand: vi.fn(),
          on: vi.fn(),
        };
        for (const f of factories) {
          if (typeof f === "function") f(pi);
        }
        return { session: mockSession };
      },
    });

    const sessionId = "sess-noreply";
    const chatJid = "6281234567890@s.whatsapp.net";
    const key = { remoteJid: chatJid, id: "in-1", fromMe: false };

    // Turn 1: no_reply suppresses final text, still clears ack reaction and sets presence paused
    const r1 = await manager.deliverMessage(sessionId, chatJid, "check alerts", waLink, undefined, undefined, key);
    expect(r1).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendReaction).toHaveBeenLastCalledWith(chatJid, key, "");
    expect(sendPresenceUpdate).toHaveBeenLastCalledWith(chatJid, "paused");

    // Turn 2: send_message delivers mid-turn update; no_reply suppresses closing text
    const r2 = await manager.deliverMessage(sessionId, chatJid, "run task", waLink);
    expect(r2).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(chatJid, "Heads up: done!");

    // Turn 3: per-turn flag reset -> replies normally
    const r3 = await manager.deliverMessage(sessionId, chatJid, "hello", waLink);
    expect(r3).toBe("Normal reply on turn 3.");
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenLastCalledWith(chatJid, "Normal reply on turn 3.");

    await manager.disposeAll();
  });

  it("mentions no_reply in default preamble", () => {
    const preamble = buildDefaultPreamble(
      { chatJid: "62812345@s.whatsapp.net", isGroup: false, sessionId: "s-1" },
      "Asia/Jakarta"
    );
    expect(preamble).toContain("no_reply");
  });
});
