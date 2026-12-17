import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "node:events";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import pino from "pino";
import { WhatsAppLink } from "../../src/whatsapp-link.js";
import { EchoTracker } from "../../src/echo-tracker.js";
import { ChatHistoryStore } from "../../src/chat-history-store.js";
import { AgentSessionManager } from "../../src/agent-session-manager.js";
import { SessionRegistry } from "../../src/session-registry.js";
import { createInboundReactionHandler } from "../../src/index.js";

describe("UX-5: Outbound Assistant Messages & Files Archived Directly into ChatHistoryStore", () => {
  let tmpDir: string;
  let registryDb: Database.Database;
  let registry: SessionRegistry;
  let historyStore: ChatHistoryStore;
  let waLink: WhatsAppLink;
  let mockSocket: any;

  const chatJid = "ux5-chat@g.us";
  const sessionId = "sess-ux5";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-ux5-out-"));
    registryDb = new Database(":memory:");
    registry = new SessionRegistry(registryDb);
    registry.createSession(sessionId, chatJid);
    historyStore = new ChatHistoryStore(new Database(":memory:"));

    mockSocket = {
      ev: new EventEmitter(),
      user: { id: "bot:1@s.whatsapp.net" },
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue({}),
      readMessages: vi.fn().mockResolvedValue(undefined),
    };

    waLink = new WhatsAppLink({
      authDir: path.join(tmpDir, "auth"),
      echoTracker: new EchoTracker(),
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      onHistoryMessages: (msgs) => {
        historyStore.ingestRawMessages(msgs, waLink.getBotJids());
      },
      onOutboundMedia: (jid, messageId, filePath) => {
        historyStore.attachMediaPath(jid, messageId, filePath);
      },
    });
    waLink.attachSocketEvents(mockSocket);
  });

  afterEach(async () => {
    await waLink.stop();
    historyStore.close();
    registryDb.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("archives outbound text, file (+mediaPath), poll, location, and contact immediately for search and 📌 bookmarks", async () => {
    // 1. Outbound text message -> searchable & 📌 bookmarkable
    const textId = await waLink.sendMessage(chatJid, "Deploy checklist ready for release v3");
    const storedText = historyStore.getMessageById(chatJid, textId)!;
    expect(storedText).not.toBeNull();
    expect(storedText.fromMe).toBe(true);
    expect(storedText.text).toBe("Deploy checklist ready for release v3");

    // 2. Outbound PDF document -> archived with mediaPath attached
    const pdfPath = path.join(tmpDir, "release-notes.pdf");
    await fs.writeFile(pdfPath, "%PDF-1.4 mock");
    const fileId = await waLink.sendFile(chatJid, {
      filePath: pdfPath,
      caption: "Attached release notes PDF",
    });
    const storedFile = historyStore.getMessageById(chatJid, fileId)!;
    expect(storedFile.kind).toBe("document");
    expect(storedFile.mediaPath).toBe(pdfPath);

    // 3. Outbound poll, location, contact -> all archived
    const pollId = await waLink.sendPoll(chatJid, {
      question: "Ship tonight?",
      values: ["Yes", "Tomorrow"],
    });
    expect(historyStore.getMessageById(chatJid, pollId)?.kind).toBe("poll");

    const locId = await waLink.sendLocation(chatJid, {
      latitude: -6.2,
      longitude: 106.8,
      name: "HQ Office",
    });
    expect(historyStore.getMessageById(chatJid, locId)?.kind).toBe("location");

    const contactId = await waLink.sendContact(chatJid, {
      displayName: "Ops OnCall",
      contacts: [
        { displayName: "Ops OnCall", vcard: "BEGIN:VCARD\nFN:Ops OnCall\nTEL:+628111\nEND:VCARD" },
      ],
    });
    expect(historyStore.getMessageById(chatJid, contactId)?.kind).toBe("contact");

    // 4. React 📌 on the bot's own archived message -> saves bookmark in storage.sqlite
    const agentManager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      sessionFactory: vi.fn(),
    });
    const rxHandler = createInboundReactionHandler({
      logger: pino({ level: "silent" }),
      registry,
      agentManager,
      chatHistoryStore: historyStore,
      waLink,
    });
    await rxHandler({
      chatJid,
      targetMessageId: fileId,
      targetFromMe: true,
      reactorJid: "628222@s.whatsapp.net",
      fromMe: false,
      emoji: "📌",
      rawKey: { remoteJid: chatJid, id: fileId, fromMe: true },
    });

    const storageDb = new Database(path.join(tmpDir, "sessions", sessionId, "storage.sqlite"));
    try {
      const bm = storageDb.prepare(`SELECT * FROM bookmarks WHERE message_id = ?`).get(fileId) as any;
      expect(bm).toBeDefined();
      expect(bm.body).toContain("Attached release notes PDF");
      expect(bm.media_path).toBe(pdfPath);
    } finally {
      storageDb.close();
    }
  });

  it("skips archiving ephemeral progress bubbles when { skipArchive: true } is used", async () => {
    let subscriber: ((ev: any) => Promise<void>) | undefined;
    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "agent-home"),
      model: { id: "m1", provider: "mock" } as any,
      modelRuntime: {} as any,
      progressMinSteps: 0,
      progressMinSeconds: 0,
      sessionFactory: vi.fn(async () => ({
        session: {
          subscribe: (cb: any) => {
            subscriber = cb;
            return () => {};
          },
          prompt: async () => {
            await subscriber?.({
              type: "message_end",
              message: {
                role: "assistant",
                stopReason: "toolUse",
                content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }],
              },
            });
          },
          getLastAssistantText: () => "All done!",
          dispose: vi.fn(),
        } as any,
      })),
    });

    await manager.deliverMessage(sessionId, chatJid, "run", waLink);

    const all = historyStore.rangeMessages({ chatJid, order: "asc" });
    expect(all.some((m) => m.text.includes("Working on your request"))).toBe(false);
    expect(all.some((m) => m.text === "All done!")).toBe(true);

    await manager.disposeAll();
  });
});
