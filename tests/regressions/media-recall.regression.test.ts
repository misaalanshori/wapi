import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import pino from "pino";
import { createInboundMessageHandler } from "../../src/index.js";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { ChatHistoryBuffer } from "../../src/chat-history-buffer.js";
import { ChatHistoryStore } from "../../src/chat-history-store.js";
import { registerChatHistoryTool } from "../../src/chat-history-tool.js";
import { extractMessageInfo } from "../../src/message-extractor.js";

describe("Media Recall in chat_history Regression Suite", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let historyStore: ChatHistoryStore;
  const chatJid = "team-media@g.us";
  const sessionId = "sess-media-recall-1";

  beforeEach(() => {
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    historyStore = new ChatHistoryStore(new Database(":memory:"));
    registry.createSession(sessionId, chatJid);
  });

  afterEach(() => {
    historyStore.close();
    db.close();
  });

  it("persists saved image, document, and quoted document paths to ChatHistoryStore and surfaces them in chat_history", async () => {
    const mediaManager = {
      downloadAndSaveImage: vi.fn().mockResolvedValue({
        filePath: "/data/sessions/sess-media-recall-1/media/receipt-1.jpg",
        fileName: "receipt-1.jpg",
        mimeType: "image/jpeg",
        base64Data: "abc",
      }),
      downloadAndSaveDocument: vi
        .fn()
        .mockResolvedValueOnce({
          filePath: "/data/sessions/sess-media-recall-1/media/budget-2026.pdf",
          fileName: "budget-2026.pdf",
          mimeType: "application/pdf",
          sizeBytes: 4096,
        })
        .mockResolvedValueOnce({
          filePath: "/data/sessions/sess-media-recall-1/media/quoted-contract.docx",
          fileName: "quoted-contract.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: 8192,
        }),
    };

    const gatekeeper = new SessionGatekeeper({
      secretWord: "secret",
      registry,
      sessionExistsOnDisk: () => true,
    });

    const deliverMessage = vi.fn().mockResolvedValue("ok");
    const waLink: any = {
      getBotUserJid: () => "628000000000@s.whatsapp.net",
      getBotLid: () => null,
      getBotJids: () => ["628000000000@s.whatsapp.net"],
      registerParticipants: vi.fn(),
      sendMessage: vi.fn().mockResolvedValue("out-1"),
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      markAsRead: vi.fn().mockResolvedValue(undefined),
    };

    const handler = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager: { deliverMessage } as any,
      waLink,
      mediaManager,
      chatHistoryBuffer: new ChatHistoryBuffer(15),
      chatHistoryStore: historyStore,
      groupMetadataCache: new Map([[chatJid, { count: 2, expiresAt: Date.now() + 60_000 }]]),
    });

    const rawImg: any = {
      key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "img-msg-1", fromMe: false },
      pushName: "Alice",
      messageTimestamp: 1700001000,
      message: { imageMessage: { caption: "Dinner receipt", mimetype: "image/jpeg" } },
    };

    const rawDoc: any = {
      key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "doc-msg-2", fromMe: false },
      pushName: "Alice",
      messageTimestamp: 1700001100,
      message: {
        documentMessage: { fileName: "budget-2026.pdf", caption: "Annual budget", mimetype: "application/pdf" },
      },
    };

    const rawPriorQuotedDoc: any = {
      key: { remoteJid: chatJid, participant: "222@s.whatsapp.net", id: "quoted-doc-0", fromMe: false },
      pushName: "Bob",
      messageTimestamp: 1700000900,
      message: { documentMessage: { fileName: "quoted-contract.docx", mimetype: "application/octet-stream" } },
    };

    const rawReplyToDoc: any = {
      key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "reply-3", fromMe: false },
      pushName: "Alice",
      messageTimestamp: 1700001200,
      message: {
        extendedTextMessage: {
          text: "@bot check this contract",
          contextInfo: {
            stanzaId: "quoted-doc-0",
            participant: "222@s.whatsapp.net",
            quotedMessage: rawPriorQuotedDoc.message,
          },
        },
      },
    };

    // Simulate WhatsAppLink upsert archiving + forwarding
    historyStore.ingestRawMessages([rawPriorQuotedDoc, rawImg, rawDoc, rawReplyToDoc]);
    await handler(extractMessageInfo(rawImg)!, {} as any);
    await handler(extractMessageInfo(rawDoc)!, {} as any);
    await handler(extractMessageInfo(rawReplyToDoc)!, {} as any);

    // Register chat_history tool and recall the media
    let registeredTool: any;
    registerChatHistoryTool(chatJid, historyStore, "Asia/Jakarta")({
      registerTool: (t: any) => {
        registeredTool = t;
      },
    });

    const receiptRes = await registeredTool.execute("tc-r", { action: "search", query: "receipt" });
    expect(receiptRes.content[0].text).toContain("[file: /data/sessions/sess-media-recall-1/media/receipt-1.jpg]");

    const budgetRes = await registeredTool.execute("tc-b", { action: "search", query: "budget" });
    expect(budgetRes.content[0].text).toContain("[file: /data/sessions/sess-media-recall-1/media/budget-2026.pdf]");

    const contractRes = await registeredTool.execute("tc-c", { action: "search", query: "contract" });
    expect(contractRes.content[0].text).toContain(
      "[file: /data/sessions/sess-media-recall-1/media/quoted-contract.docx]"
    );
  });
});
