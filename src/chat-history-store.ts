import Database from "better-sqlite3";
import { proto } from "@whiskeysockets/baileys";
import { extractMessageInfo, extractMessageText } from "./message-extractor.js";

export interface StoredChatMessage {
  rowid: number;
  chatJid: string;
  messageId: string;
  senderJid: string;
  senderName: string | null;
  senderPhone: string | null;
  senderLid: string | null;
  fromMe: boolean;
  kind: string;
  text: string;
  quotedAuthor: string | null;
  quotedText: string | null;
  timestampMs: number;
  mediaPath: string | null;
  isDeleted: boolean;
  editedAtMs: number | null;
  rawKey: proto.IMessageKey;
}

export interface ChatArchiveBounds {
  count: number;
  oldestTimestampMs: number | null;
  newestTimestampMs: number | null;
  oldestKey: proto.IMessageKey | null;
}

export interface SearchMessagesOptions {
  chatJid: string;
  query: string;
  sender?: string;
  afterMs?: number;
  beforeMs?: number;
  limit?: number;
}

export interface RangeMessagesOptions {
  chatJid: string;
  sender?: string;
  afterMs?: number;
  beforeMs?: number;
  limit?: number;
  order?: "asc" | "desc";
}

export interface AroundMessageOptions {
  chatJid: string;
  messageId: string;
  beforeCount?: number;
  afterCount?: number;
}

/**
 * Normalizes Baileys messageTimestamp (seconds number, Long-like, or ms) to epoch milliseconds.
 */
export function normalizeMessageTimestampMs(rawTs: unknown): number {
  let num: number;
  if (typeof rawTs === "object" && rawTs !== null && typeof (rawTs as any).toNumber === "function") {
    num = (rawTs as any).toNumber();
  } else if (rawTs !== undefined && rawTs !== null) {
    num = Number(rawTs);
  } else {
    num = NaN;
  }

  if (!Number.isFinite(num) || num <= 0) {
    return Date.now();
  }
  return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
}

/**
 * Extracts quoted terms safe for FTS5 MATCH, or null when the query has no alphanumeric tokens.
 */
function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => /[\p{L}\p{N}]/u.test(t));

  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(" ");
}

function buildFilterClauses(
  alias: string,
  options: { chatJid: string; sender?: string; afterMs?: number; beforeMs?: number }
): { whereSql: string; params: any[] } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const clauses: string[] = [`${col("chat_jid")} = ?`];
  const params: any[] = [options.chatJid];

  if (typeof options.afterMs === "number" && Number.isFinite(options.afterMs)) {
    clauses.push(`${col("timestamp_ms")} >= ?`);
    params.push(options.afterMs);
  }
  if (typeof options.beforeMs === "number" && Number.isFinite(options.beforeMs)) {
    clauses.push(`${col("timestamp_ms")} <= ?`);
    params.push(options.beforeMs);
  }
  if (options.sender && options.sender.trim().length > 0) {
    const needle = `%${options.sender.trim().toLowerCase()}%`;
    clauses.push(
      `LOWER(COALESCE(${col("sender_name")}, '') || ' ' || COALESCE(${col("sender_phone")}, '') || ' ' || COALESCE(${col("sender_lid")}, '') || ' ' || ${col("sender_jid")}) LIKE ?`
    );
    params.push(needle);
  }

  return { whereSql: clauses.join(" AND "), params };
}

/**
 * Persistent SQLite + FTS5 archive of WhatsApp messages, strictly queryable per chatJid.
 */
export class ChatHistoryStore {
  private readonly db: Database.Database;
  private readonly upsertStmt: Database.Statement;
  private readonly attachMediaStmt: Database.Statement;
  private readonly editMessageStmt: Database.Statement;
  private readonly revokeMessageStmt: Database.Statement;

  constructor(dbPathOrDb: string | Database.Database) {
    if (typeof dbPathOrDb === "string") {
      this.db = new Database(dbPathOrDb);
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("busy_timeout = 5000");
    } else {
      this.db = dbPathOrDb;
    }

    this.initSchema();

    this.attachMediaStmt = this.db.prepare(
      `UPDATE chat_messages SET media_path = ? WHERE chat_jid = ? AND message_id = ?`
    );
    this.editMessageStmt = this.db.prepare(
      `UPDATE chat_messages SET text = ?, edited_at_ms = ? WHERE chat_jid = ? AND message_id = ? AND is_deleted = 0`
    );
    this.revokeMessageStmt = this.db.prepare(
      `UPDATE chat_messages SET text = '[Message deleted]', quoted_text = NULL, media_path = NULL, is_deleted = 1 WHERE chat_jid = ? AND message_id = ?`
    );

    this.upsertStmt = this.db.prepare(`
      INSERT INTO chat_messages (
        chat_jid, message_id, sender_jid, sender_name, sender_phone, sender_lid,
        from_me, kind, text, quoted_author, quoted_text, timestamp_ms, raw_key_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_jid, message_id) DO UPDATE SET
        sender_name = COALESCE(excluded.sender_name, chat_messages.sender_name),
        text = CASE
          WHEN length(excluded.text) > length(chat_messages.text) THEN excluded.text
          ELSE chat_messages.text
        END
    `);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages (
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
        media_path    TEXT,
        is_deleted    INTEGER NOT NULL DEFAULT 0,
        edited_at_ms  INTEGER,
        UNIQUE(chat_jid, message_id)
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_chat_ts
        ON chat_messages(chat_jid, timestamp_ms, rowid);

      CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_fts USING fts5(
        text,
        sender_name,
        quoted_text,
        content='chat_messages',
        content_rowid='rowid',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS chat_messages_ai AFTER INSERT ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(rowid, text, sender_name, quoted_text)
        VALUES (new.rowid, new.text, COALESCE(new.sender_name, ''), COALESCE(new.quoted_text, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS chat_messages_ad AFTER DELETE ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(chat_messages_fts, rowid, text, sender_name, quoted_text)
        VALUES ('delete', old.rowid, old.text, COALESCE(old.sender_name, ''), COALESCE(old.quoted_text, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS chat_messages_au AFTER UPDATE ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(chat_messages_fts, rowid, text, sender_name, quoted_text)
        VALUES ('delete', old.rowid, old.text, COALESCE(old.sender_name, ''), COALESCE(old.quoted_text, ''));
        INSERT INTO chat_messages_fts(rowid, text, sender_name, quoted_text)
        VALUES (new.rowid, new.text, COALESCE(new.sender_name, ''), COALESCE(new.quoted_text, ''));
      END;
    `);

    const cols = this.db.prepare("PRAGMA table_info(chat_messages)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "media_path")) {
      this.db.exec(`ALTER TABLE chat_messages ADD COLUMN media_path TEXT;`);
    }
    if (!cols.some((c) => c.name === "is_deleted")) {
      this.db.exec(`ALTER TABLE chat_messages ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!cols.some((c) => c.name === "edited_at_ms")) {
      this.db.exec(`ALTER TABLE chat_messages ADD COLUMN edited_at_ms INTEGER;`);
    }
  }

  ingestRawMessages(rawMessages: proto.IWebMessageInfo[]): number {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return 0;

    let ingested = 0;
    const runTx = this.db.transaction((items: proto.IWebMessageInfo[]) => {
      for (const raw of items) {
        const rawProto =
          raw.message?.protocolMessage ?? raw.message?.editedMessage?.message?.protocolMessage;
        const chatJid = raw.key?.remoteJid;
        if (rawProto && chatJid && rawProto.key?.id) {
          if (rawProto.type === proto.Message.ProtocolMessage.Type.REVOKE) {
            this.revokeMessageStmt.run(chatJid, rawProto.key.id);
            continue;
          }
          if (rawProto.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && rawProto.editedMessage) {
            const editedText = extractMessageText({ message: rawProto.editedMessage } as any);
            if (editedText) {
              const editedAtMs = rawProto.timestampMs
                ? normalizeMessageTimestampMs(rawProto.timestampMs)
                : normalizeMessageTimestampMs((raw as any).messageTimestamp);
              this.editMessageStmt.run(editedText, editedAtMs, chatJid, rawProto.key.id);
            }
            continue;
          }
        }

        const extracted = extractMessageInfo(raw);
        if (!extracted || !extracted.messageId) continue;

        const text =
          extracted.text && extracted.text.trim().length > 0
            ? extracted.text
            : extracted.kind === "image"
            ? "[Image]"
            : extracted.kind === "audio"
            ? "[Audio]"
            : extracted.kind === "document"
            ? `[Document: ${extracted.mediaInfo?.fileName || "document"}]`
            : "";

        if (!text) continue;

        const quotedAuthor = extracted.quoted
          ? extracted.quoted.phone ||
            (extracted.quoted.lid ? `@${extracted.quoted.lid}` : extracted.quoted.participant) ||
            null
          : null;
        const quotedText = extracted.quoted?.text?.trim() || null;
        const timestampMs = normalizeMessageTimestampMs((raw as any).messageTimestamp);

        const rawKey: proto.IMessageKey = raw.key ?? {
          remoteJid: extracted.chatJid,
          id: extracted.messageId,
          fromMe: extracted.fromMe,
        };

        this.upsertStmt.run(
          extracted.chatJid,
          extracted.messageId,
          extracted.senderJid,
          extracted.senderName ?? null,
          extracted.senderPhone ?? null,
          extracted.senderLid ?? null,
          extracted.fromMe ? 1 : 0,
          extracted.kind,
          text,
          quotedAuthor,
          quotedText,
          timestampMs,
          JSON.stringify(rawKey)
        );
        ingested++;
      }
    });

    runTx(rawMessages);
    return ingested;
  }

  getArchiveBounds(chatJid: string): ChatArchiveBounds {
    const stats = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(timestamp_ms) AS oldest_ms, MAX(timestamp_ms) AS newest_ms
         FROM chat_messages WHERE chat_jid = ?`
      )
      .get(chatJid) as { count: number; oldest_ms: number | null; newest_ms: number | null };

    const oldestRow = this.db
      .prepare(
        `SELECT raw_key_json FROM chat_messages
         WHERE chat_jid = ?
         ORDER BY timestamp_ms ASC, rowid ASC LIMIT 1`
      )
      .get(chatJid) as { raw_key_json: string } | undefined;

    let oldestKey: proto.IMessageKey | null = null;
    if (oldestRow?.raw_key_json) {
      try {
        oldestKey = JSON.parse(oldestRow.raw_key_json);
      } catch {
        oldestKey = null;
      }
    }

    return {
      count: stats?.count ?? 0,
      oldestTimestampMs: stats?.oldest_ms ?? null,
      newestTimestampMs: stats?.newest_ms ?? null,
      oldestKey,
    };
  }

  searchMessages(options: SearchMessagesOptions): StoredChatMessage[] {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 50));
    const ftsQuery = buildSafeFtsQuery(options.query);

    if (ftsQuery) {
      try {
        const { whereSql, params } = buildFilterClauses("m", options);
        const rows = this.db
          .prepare(
            `SELECT m.* FROM chat_messages_fts f
             JOIN chat_messages m ON m.rowid = f.rowid
             WHERE chat_messages_fts MATCH ? AND ${whereSql}
             ORDER BY m.timestamp_ms DESC, m.rowid DESC
             LIMIT ?`
          )
          .all(ftsQuery, ...params, limit) as any[];

        if (rows.length > 0) {
          return rows.reverse().map((r) => this.mapRow(r));
        }
      } catch {
        // Fall through to literal substring search if FTS MATCH errors
      }
    }

    const trimmed = options.query.trim().toLowerCase();
    if (!trimmed) return [];

    const { whereSql, params } = buildFilterClauses("", options);
    const needle = `%${trimmed}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_messages
         WHERE ${whereSql} AND (LOWER(text) LIKE ? OR LOWER(COALESCE(quoted_text, '')) LIKE ?)
         ORDER BY timestamp_ms DESC, rowid DESC
         LIMIT ?`
      )
      .all(...params, needle, needle, limit) as any[];

    return rows.reverse().map((r) => this.mapRow(r));
  }

  rangeMessages(options: RangeMessagesOptions): StoredChatMessage[] {
    const limit = Math.max(1, Math.min(options.limit ?? 30, 50));
    const effectiveOrder = options.order ?? (options.afterMs !== undefined ? "asc" : "desc");
    const { whereSql, params } = buildFilterClauses("", options);

    const rows = this.db
      .prepare(
        `SELECT * FROM chat_messages
         WHERE ${whereSql}
         ORDER BY timestamp_ms ${effectiveOrder === "asc" ? "ASC" : "DESC"}, rowid ${
           effectiveOrder === "asc" ? "ASC" : "DESC"
         }
         LIMIT ?`
      )
      .all(...params, limit) as any[];

    const mapped = rows.map((r) => this.mapRow(r));
    return effectiveOrder === "desc" ? mapped.reverse() : mapped;
  }

  attachMediaPath(chatJid: string, messageId: string, mediaPath: string): boolean {
    if (!chatJid || !messageId || !mediaPath) return false;
    const info = this.attachMediaStmt.run(mediaPath, chatJid, messageId);
    return info.changes > 0;
  }

  applyMessageEdit(
    chatJid: string,
    messageId: string,
    newText: string,
    editedAtMs: number = Date.now()
  ): boolean {
    if (!chatJid || !messageId || !newText || !newText.trim()) return false;
    const info = this.editMessageStmt.run(newText, editedAtMs, chatJid, messageId);
    return info.changes > 0;
  }

  applyMessageRevoke(chatJid: string, messageId: string): boolean {
    if (!chatJid || !messageId) return false;
    const info = this.revokeMessageStmt.run(chatJid, messageId);
    return info.changes > 0;
  }

  getMessageById(chatJid: string, messageId: string): StoredChatMessage | null {
    const row = this.db
      .prepare(`SELECT * FROM chat_messages WHERE chat_jid = ? AND message_id = ? LIMIT 1`)
      .get(chatJid, messageId) as any;

    return row ? this.mapRow(row) : null;
  }

  aroundMessage(options: AroundMessageOptions): StoredChatMessage[] | null {
    const target = this.db
      .prepare(`SELECT * FROM chat_messages WHERE chat_jid = ? AND message_id = ? LIMIT 1`)
      .get(options.chatJid, options.messageId) as any;

    if (!target) return null;

    const beforeCount = Math.max(0, Math.min(options.beforeCount ?? 5, 20));
    const afterCount = Math.max(0, Math.min(options.afterCount ?? 5, 20));

    const beforeRows =
      beforeCount > 0
        ? (this.db
            .prepare(
              `SELECT * FROM chat_messages
               WHERE chat_jid = ?
                 AND (timestamp_ms < ? OR (timestamp_ms = ? AND rowid < ?))
               ORDER BY timestamp_ms DESC, rowid DESC
               LIMIT ?`
            )
            .all(options.chatJid, target.timestamp_ms, target.timestamp_ms, target.rowid, beforeCount) as any[])
        : [];

    const afterRows =
      afterCount > 0
        ? (this.db
            .prepare(
              `SELECT * FROM chat_messages
               WHERE chat_jid = ?
                 AND (timestamp_ms > ? OR (timestamp_ms = ? AND rowid > ?))
               ORDER BY timestamp_ms ASC, rowid ASC
               LIMIT ?`
            )
            .all(options.chatJid, target.timestamp_ms, target.timestamp_ms, target.rowid, afterCount) as any[])
        : [];

    return [...beforeRows.reverse(), target, ...afterRows].map((r) => this.mapRow(r));
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private mapRow(row: any): StoredChatMessage {
    let rawKey: proto.IMessageKey;
    try {
      rawKey = JSON.parse(row.raw_key_json);
    } catch {
      rawKey = { remoteJid: row.chat_jid, id: row.message_id, fromMe: Boolean(row.from_me) };
    }

    return {
      rowid: row.rowid,
      chatJid: row.chat_jid,
      messageId: row.message_id,
      senderJid: row.sender_jid,
      senderName: row.sender_name,
      senderPhone: row.sender_phone,
      senderLid: row.sender_lid,
      fromMe: Boolean(row.from_me),
      kind: row.kind,
      text: row.text,
      quotedAuthor: row.quoted_author,
      quotedText: row.quoted_text,
      timestampMs: row.timestamp_ms,
      mediaPath: row.media_path ?? null,
      isDeleted: Boolean(row.is_deleted),
      editedAtMs: row.edited_at_ms ?? null,
      rawKey,
    };
  }
}
