import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { proto, WAMessageStubType } from "@whiskeysockets/baileys";
import { ChatHistoryStore } from "../src/chat-history-store.js";
import { applyWhatsAppMessageUpdates } from "../src/index.js";

describe("ChatHistoryStore", () => {
  let db: Database.Database;
  let store: ChatHistoryStore;

  const chatA = "chat-a@g.us";
  const chatB = "chat-b@s.whatsapp.net";

  beforeEach(() => {
    db = new Database(":memory:");
    store = new ChatHistoryStore(db);
  });

  afterEach(() => {
    store.close();
  });

  function makeMsg(opts: {
    chatJid?: string;
    id: string;
    senderJid?: string;
    pushName?: string;
    fromMe?: boolean;
    text: string;
    tsSec: number;
    quotedText?: string;
    quotedParticipant?: string;
  }) {
    const message: any = opts.quotedText
      ? {
          extendedTextMessage: {
            text: opts.text,
            contextInfo: {
              stanzaId: "q-1",
              participant: opts.quotedParticipant ?? "99999@s.whatsapp.net",
              quotedMessage: { conversation: opts.quotedText },
            },
          },
        }
      : { conversation: opts.text };

    return {
      key: {
        remoteJid: opts.chatJid ?? chatA,
        id: opts.id,
        fromMe: Boolean(opts.fromMe),
        participant: (opts.chatJid ?? chatA).endsWith("@g.us")
          ? opts.senderJid ?? "628111111@s.whatsapp.net"
          : undefined,
      },
      pushName: opts.pushName,
      messageTimestamp: opts.tsSec,
      message,
    } as any;
  }

  it("ingests messages idempotently, handles Long timestamps, and tracks oldest anchor", () => {
    const longTs = { toNumber: () => 1700000100 }; // seconds as Long-like object

    store.ingestRawMessages([
      makeMsg({ id: "m2", pushName: "Bob", text: "Second message", tsSec: 1700000200 }),
      makeMsg({ id: "m1", pushName: "Alice", text: "First message", tsSec: longTs as any }),
      // Duplicate m1 should not double-insert
      makeMsg({ id: "m1", pushName: "Alice", text: "First message", tsSec: longTs as any }),
      // Protocol / empty message should be ignored
      { key: { remoteJid: chatA, id: "proto-1", fromMe: false }, message: { protocolMessage: { type: 0 } } } as any,
    ]);

    const bounds = store.getArchiveBounds(chatA);
    expect(bounds.count).toBe(2);
    expect(bounds.oldestTimestampMs).toBe(1700000100 * 1000);
    expect(bounds.newestTimestampMs).toBe(1700000200 * 1000);
    expect(bounds.oldestKey?.id).toBe("m1");
    expect(bounds.oldestKey?.remoteJid).toBe(chatA);
  });

  it("searches with FTS5 including punctuation and isolates strictly by chatJid", () => {
    store.ingestRawMessages([
      makeMsg({ chatJid: chatA, id: "a1", pushName: "Alice", text: "Deploying v2.1-rc tonight at 8pm", tsSec: 1700000100 }),
      makeMsg({ chatJid: chatA, id: "a2", pushName: "Bob", text: "Invoice #42 is ready", tsSec: 1700000200 }),
      makeMsg({ chatJid: chatB, id: "b1", pushName: "Eve", text: "Secret v2.1-rc in another chat", tsSec: 1700000300 }),
    ]);

    const hits = store.searchMessages({ chatJid: chatA, query: "v2.1-rc" });
    expect(hits).toHaveLength(1);
    expect(hits[0].messageId).toBe("a1");
    expect(hits[0].senderName).toBe("Alice");

    // Sender filter + special chars fallback should not crash FTS5
    const senderHits = store.searchMessages({ chatJid: chatA, query: "Invoice #42", sender: "Bob" });
    expect(senderHits).toHaveLength(1);
    expect(senderHits[0].messageId).toBe("a2");

    // Pure punctuation query falls back cleanly without FTS syntax error
    expect(() => store.searchMessages({ chatJid: chatA, query: "???" })).not.toThrow();
  });

  it("supports chronological range queries by afterMs/beforeMs and sender", () => {
    store.ingestRawMessages([
      makeMsg({ id: "m1", pushName: "Alice", text: "Morning msg", tsSec: 1000 }),
      makeMsg({ id: "m2", pushName: "Bob", text: "Noon msg", tsSec: 2000 }),
      makeMsg({ id: "m3", pushName: "Alice", text: "Afternoon msg", tsSec: 3000 }),
      makeMsg({ id: "m4", pushName: "Bob", text: "Night msg", tsSec: 4000 }),
    ]);

    const window = store.rangeMessages({
      chatJid: chatA,
      afterMs: 1500 * 1000,
      beforeMs: 3500 * 1000,
    });
    expect(window.map((m) => m.messageId)).toEqual(["m2", "m3"]);

    // Default latest N returns chronological order (oldest -> newest of the latest tail)
    const latestTwo = store.rangeMessages({ chatJid: chatA, limit: 2 });
    expect(latestTwo.map((m) => m.messageId)).toEqual(["m3", "m4"]);

    const aliceOnly = store.rangeMessages({ chatJid: chatA, sender: "alice", order: "asc" });
    expect(aliceOnly.map((m) => m.messageId)).toEqual(["m1", "m3"]);
  });

  it("retrieves surrounding messages with aroundMessage", () => {
    store.ingestRawMessages([
      makeMsg({ id: "m1", pushName: "Alice", text: "one", tsSec: 1000 }),
      makeMsg({ id: "m2", pushName: "Bob", text: "two", tsSec: 2000 }),
      makeMsg({ id: "m3", pushName: "Alice", text: "target", tsSec: 3000 }),
      makeMsg({ id: "m4", pushName: "Bob", text: "four", tsSec: 4000 }),
      makeMsg({ id: "m5", pushName: "Alice", text: "five", tsSec: 5000 }),
    ]);

    const ctx = store.aroundMessage({
      chatJid: chatA,
      messageId: "m3",
      beforeCount: 1,
      afterCount: 2,
    });
    expect(ctx?.map((m) => m.messageId)).toEqual(["m2", "m3", "m4", "m5"]);
    expect(store.aroundMessage({ chatJid: chatB, messageId: "m3" })).toBeNull();
  });

  it("migrates legacy DBs without media_path, attaches mediaPath, and preserves it across re-ingest", () => {
    const legacyDb = new Database(":memory:");
    legacyDb.exec(`
      CREATE TABLE chat_messages (
        rowid         INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_jid      TEXT NOT NULL,
        message_id    TEXT NOT NULL,
        sender_jid    TEXT NOT NULL,
        sender_name   TEXT,
        sender_phone  TEXT,
        sender_lid    TEXT,
        from_me       INTEGER NOT NULL DEFAULT 0,
        kind          TEXT NOT NULL,
        text          TEXT NOT NULL,
        quoted_author TEXT,
        quoted_text   TEXT,
        timestamp_ms  INTEGER NOT NULL,
        raw_key_json  TEXT NOT NULL,
        UNIQUE(chat_jid, message_id)
      );
    `);

    const migratedStore = new ChatHistoryStore(legacyDb);
    try {
      const docMsg = {
        key: { remoteJid: chatA, id: "doc-1", participant: "628111@s.whatsapp.net", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000600,
        message: {
          documentMessage: {
            fileName: "invoice-q4.pdf",
            caption: "Q4 invoice attached",
            mimetype: "application/pdf",
          },
        },
      } as any;

      migratedStore.ingestRawMessages([docMsg]);
      expect(migratedStore.getMessageById(chatA, "doc-1")?.mediaPath).toBeNull();

      const updated = migratedStore.attachMediaPath(chatA, "doc-1", "/data/sessions/s1/media/invoice-q4.pdf");
      expect(updated).toBe(true);
      expect(migratedStore.getMessageById(chatA, "doc-1")?.mediaPath).toBe(
        "/data/sessions/s1/media/invoice-q4.pdf"
      );

      // Missing ID returns false cleanly
      expect(migratedStore.attachMediaPath(chatB, "doc-1", "/tmp/wrong.pdf")).toBe(false);

      // Re-ingesting the same message must preserve stored media_path
      migratedStore.ingestRawMessages([docMsg]);
      expect(migratedStore.getMessageById(chatA, "doc-1")?.mediaPath).toBe(
        "/data/sessions/s1/media/invoice-q4.pdf"
      );
    } finally {
      migratedStore.close();
    }
  });

  it("syncs MESSAGE_EDIT and REVOKE updates, re-indexing/scrubbing FTS5 and handling legacy schemas", () => {
    const legacyDb = new Database(":memory:");
    legacyDb.exec(`
      CREATE TABLE chat_messages (
        rowid         INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_jid      TEXT NOT NULL,
        message_id    TEXT NOT NULL,
        sender_jid    TEXT NOT NULL,
        sender_name   TEXT,
        sender_phone  TEXT,
        sender_lid    TEXT,
        from_me       INTEGER NOT NULL DEFAULT 0,
        kind          TEXT NOT NULL,
        text          TEXT NOT NULL,
        quoted_author TEXT,
        quoted_text   TEXT,
        timestamp_ms  INTEGER NOT NULL,
        raw_key_json  TEXT NOT NULL,
        UNIQUE(chat_jid, message_id)
      );
    `);
    const s = new ChatHistoryStore(legacyDb);
    try {
      s.ingestRawMessages([
        makeMsg({ id: "e1", pushName: "Alice", text: "Deploy at alphatime", tsSec: 1700001000 }),
        makeMsg({ id: "r1", pushName: "Bob", text: "Secret passwordxyz", tsSec: 1700001100 }),
      ]);
      s.attachMediaPath(chatA, "r1", "/data/sessions/s1/media/secret.jpg");

      // Edit via protocol message
      s.ingestRawMessages([
        {
          key: { remoteJid: chatA, id: "proto-edit-1", fromMe: false },
          messageTimestamp: 1700001200,
          message: {
            protocolMessage: {
              type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
              key: { remoteJid: chatA, id: "e1", fromMe: false },
              timestampMs: 1700001200000,
              editedMessage: { conversation: "Deploy at betatime" },
            },
          },
        } as any,
      ]);

      const edited = s.getMessageById(chatA, "e1");
      expect(edited?.text).toBe("Deploy at betatime");
      expect(edited?.editedAtMs).toBe(1700001200000);
      expect(edited?.isDeleted).toBe(false);
      expect(s.searchMessages({ chatJid: chatA, query: "alphatime" })).toHaveLength(0);
      expect(s.searchMessages({ chatJid: chatA, query: "betatime" })).toHaveLength(1);

      // Revoke via protocol message scrubs text, FTS index, and mediaPath
      s.ingestRawMessages([
        {
          key: { remoteJid: chatA, id: "proto-rev-1", fromMe: false },
          message: {
            protocolMessage: {
              type: proto.Message.ProtocolMessage.Type.REVOKE,
              key: { remoteJid: chatA, id: "r1", fromMe: false },
            },
          },
        } as any,
      ]);

      const revoked = s.getMessageById(chatA, "r1");
      expect(revoked?.text).toBe("[Message deleted]");
      expect(revoked?.isDeleted).toBe(true);
      expect(revoked?.mediaPath).toBeNull();
      expect(s.searchMessages({ chatJid: chatA, query: "passwordxyz" })).toHaveLength(0);

      // Verify applyWhatsAppMessageUpdates handles Baileys messages.update events
      s.ingestRawMessages([
        makeMsg({ id: "upd-edit", pushName: "Alice", text: "v1", tsSec: 1700001300 }),
        makeMsg({ id: "upd-del", pushName: "Alice", text: "delete me", tsSec: 1700001305 }),
      ]);
      applyWhatsAppMessageUpdates(
        [
          {
            key: { remoteJid: chatA, id: "upd-edit", fromMe: false },
            update: {
              message: { editedMessage: { message: { conversation: "v2 edited" } } },
              messageTimestamp: 1700001350,
            },
          },
          {
            key: { remoteJid: chatA, id: "upd-del", fromMe: false },
            update: {
              message: null,
              messageStubType: WAMessageStubType.REVOKE,
            },
          },
        ],
        s
      );
      expect(s.getMessageById(chatA, "upd-edit")?.text).toBe("v2 edited");
      expect(s.getMessageById(chatA, "upd-edit")?.editedAtMs).toBe(1700001350 * 1000);
      expect(s.getMessageById(chatA, "upd-del")?.isDeleted).toBe(true);
    } finally {
      s.close();
    }
  });
});
