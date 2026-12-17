import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import EventEmitter from "node:events";
import pino from "pino";
import { AgentSessionManager } from "../../src/agent-session-manager.js";
import { ChatHistoryStore } from "../../src/chat-history-store.js";
import { formatUserPromptWithAttribution } from "../../src/message-extractor.js";
import { WhatsAppLink } from "../../src/whatsapp-link.js";
import { EchoTracker } from "../../src/echo-tracker.js";

const getRegisteredTool = (resourceLoader: any, name: string) =>
  resourceLoader
    .getExtensions()
    .extensions.flatMap((ext: any) => [...ext.tools.values()])
    .find((t: any) => t.definition.name === name)?.definition;

describe("Quote-Reply, React Tool & ACK_REACTION Regression Suite", () => {
  let tmpDir: string;
  let db: Database.Database;
  let store: ChatHistoryStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-react-reg-"));
    db = new Database(":memory:");
    store = new ChatHistoryStore(db);
  });

  afterEach(async () => {
    store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("isolates ChatHistoryStore.getMessageById per chatJid and includes msg:<id> in attributed prompts", () => {
    store.ingestRawMessages([
      {
        key: { remoteJid: "chat-a@g.us", id: "msg-a-1", participant: "111@s.whatsapp.net", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000000,
        message: { conversation: "Need review" },
      } as any,
      {
        key: { remoteJid: "chat-b@s.whatsapp.net", id: "msg-b-1", fromMe: false },
        pushName: "Bob",
        messageTimestamp: 1700000005,
        message: { conversation: "Secret DM" },
      } as any,
    ]);

    expect(store.getMessageById("chat-a@g.us", "msg-a-1")?.text).toBe("Need review");
    expect(store.getMessageById("chat-a@g.us", "msg-b-1")).toBeNull();

    const attributed = formatUserPromptWithAttribution({
      text: "Please check",
      senderName: "Alice",
      senderPhone: "+628111",
      isGroup: true,
      groupSubject: "Team",
      messageId: "msg-a-1",
    });
    expect(attributed).toBe('[From: Alice (+628111) in "Team" | msg:msg-a-1]: Please check');
  });

  it("supports quote-reply via replyToMessageId and react tool inside an active session", async () => {
    const chatA = "chat-a@g.us";
    store.ingestRawMessages([
      {
        key: { remoteJid: chatA, id: "msg-alice-1", participant: "111@s.whatsapp.net", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000100,
        message: { conversation: "Can you deploy v2?" },
      } as any,
      {
        key: { remoteJid: "other-chat@g.us", id: "msg-other-99", participant: "222@s.whatsapp.net", fromMe: false },
        pushName: "Mallory",
        messageTimestamp: 1700000101,
        message: { conversation: "Cross chat msg" },
      } as any,
    ]);

    let capturedResourceLoader: any;
    let capturedTools: string[] = [];
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-quote-1"),
      sendReaction: vi.fn().mockResolvedValue("out-react-1"),
    };

    const mockSession: any = {
      getContextUsage: vi.fn().mockReturnValue(null),
      prompt: vi.fn(async () => {
        const reactTool = getRegisteredTool(capturedResourceLoader, "react");
        const sendMessageTool = getRegisteredTool(capturedResourceLoader, "send_message");
        expect(reactTool).toBeDefined();
        expect(sendMessageTool).toBeDefined();

        // Cross-chat reaction must be blocked
        const crossRes = await reactTool.execute("tc-cross", {
          messageId: "msg-other-99",
          emoji: "👀",
        });
        expect(crossRes.isError).toBe(true);

        // Same-chat reaction succeeds
        const reactRes = await reactTool.execute("tc-react", {
          messageId: "msg-alice-1",
          emoji: "🚀",
        });
        expect(reactRes.isError).toBeUndefined();

        // Same-chat quote-reply succeeds
        const replyRes = await sendMessageTool.execute("tc-quote", {
          text: "Deploying v2 now!",
          replyToMessageId: "msg-alice-1",
        });
        expect(replyRes.isError).toBeUndefined();
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Deploying v2 now!"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      chatHistoryStore: store,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedResourceLoader = opts.resourceLoader;
        capturedTools = opts.tools;
        return { session: mockSession };
      }),
    });

    await manager.deliverMessage(
      "sess-react-1",
      chatA,
      "trigger",
      mockWaLink,
      undefined,
      { isGroup: true },
      { remoteJid: chatA, id: "msg-alice-1", fromMe: false }
    );

    expect(capturedTools).toContain("react");
    expect(mockWaLink.sendReaction).toHaveBeenCalledWith(
      chatA,
      expect.objectContaining({ remoteJid: chatA, id: "msg-alice-1" }),
      "🚀"
    );
    expect(mockWaLink.sendMessage).toHaveBeenCalledWith(chatA, "Deploying v2 now!", {
      quoted: {
        key: expect.objectContaining({ remoteJid: chatA, id: "msg-alice-1" }),
        message: { conversation: "Can you deploy v2?" },
      },
    });
  });

  it("applies ACK_REACTION on receipt and always clears it in finally, even on error or coalesced batch", async () => {
    const events: string[] = [];
    const mockWaLink = {
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
      sendReaction: vi.fn(async (_jid: string, key: any, emoji: string) => {
        events.push(`react:${key.id}:${emoji}`);
        return "react-ack-1";
      }),
    };

    const mockSession: any = {
      getContextUsage: vi.fn().mockReturnValue(null),
      prompt: vi
        .fn()
        .mockImplementationOnce(async () => {
          events.push("prompt-ok");
        })
        .mockRejectedValueOnce(new Error("LLM upstream down")),
      getLastAssistantText: vi.fn().mockReturnValue("Done!"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      ackReaction: "👀",
      sessionFactory: vi.fn(async () => ({ session: mockSession })),
    });

    // Coalesced batch of 2 keys should ack the latest message and clear in finally
    const key1 = { remoteJid: "chat-ack@g.us", id: "m-burst-1", fromMe: false };
    const key2 = { remoteJid: "chat-ack@g.us", id: "m-burst-2", fromMe: false };
    await manager.deliverMessage(
      "sess-ack",
      "chat-ack@g.us",
      "burst prompt",
      mockWaLink,
      undefined,
      undefined,
      [key1, key2]
    );

    expect(events).toEqual([
      "react:m-burst-2:👀",
      "prompt-ok",
      "react:m-burst-2:",
    ]);

    events.length = 0;
    const key3 = { remoteJid: "chat-ack@g.us", id: "m-fail-3", fromMe: false };
    await expect(
      manager.deliverMessage("sess-ack", "chat-ack@g.us", "fail prompt", mockWaLink, undefined, undefined, key3)
    ).rejects.toThrow("LLM upstream down");

    expect(events).toEqual([
      "react:m-fail-3:👀",
      "react:m-fail-3:",
    ]);
  });

  it("wires send_message replyToMessageId cleanly through real WhatsAppLink without crashing on options 3rd arg", async () => {
    const chatA = "chat-real-wa@g.us";
    store.ingestRawMessages([
      {
        key: { remoteJid: chatA, id: "msg-orig-wa", participant: "111@s.whatsapp.net", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000200,
        message: { conversation: "Need a quote reply" },
      } as any,
    ]);

    const mockSocket: any = {
      ev: new EventEmitter(),
      user: { id: "bot:1@s.whatsapp.net" },
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue({}),
      readMessages: vi.fn().mockResolvedValue(undefined),
    };

    const waLink = new WhatsAppLink({
      authDir: path.join(tmpDir, "auth"),
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });
    waLink.attachSocketEvents(mockSocket);

    let capturedResourceLoader: any;
    const mockSession: any = {
      getContextUsage: vi.fn().mockReturnValue(null),
      prompt: vi.fn(async () => {
        const sendMessageTool = getRegisteredTool(capturedResourceLoader, "send_message");
        const res = await sendMessageTool.execute("tc-real-quote", {
          text: "Quoted via real WhatsAppLink!",
          replyToMessageId: "msg-orig-wa",
        });
        expect(res.isError).toBeUndefined();
      }),
      getLastAssistantText: vi.fn().mockReturnValue("Quoted via real WhatsAppLink!"),
      dispose: vi.fn(),
    };

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "test-model", provider: "mock" } as any,
      modelRuntime: {} as any,
      chatHistoryStore: store,
      sessionFactory: vi.fn(async (opts: any) => {
        capturedResourceLoader = opts.resourceLoader;
        return { session: mockSession };
      }),
    });

    await manager.deliverMessage(
      "sess-real-quote",
      chatA,
      "reply please",
      waLink,
      undefined,
      { isGroup: true },
      { remoteJid: chatA, id: "msg-orig-wa", fromMe: false }
    );

    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      chatA,
      { text: "Quoted via real WhatsAppLink!", mentions: undefined },
      expect.objectContaining({
        quoted: {
          key: expect.objectContaining({ remoteJid: chatA, id: "msg-orig-wa" }),
          message: { conversation: "Need a quote reply" },
        },
      })
    );
    await waLink.stop();
    await manager.disposeAll();
  });
});
