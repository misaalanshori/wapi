import crypto from "crypto";
import Database from "better-sqlite3";
import { decryptPollVote, jidNormalizedUser, proto } from "@whiskeysockets/baileys";
import { extractMessageInfo, extractMessageText, unwrapMessageContent } from "./message-extractor.js";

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

export interface PollOptionTally {
  name: string;
  count: number;
  voters: string[];
}

export interface PollResultsSummary {
  pollMessageId: string;
  chatJid: string;
  question: string;
  selectableCount: number;
  createdAtMs: number;
  totalVoters: number;
  options: PollOptionTally[];
}

export interface ObservedParticipant {
  senderJid: string;
  senderName: string | null;
  senderPhone: string | null;
  senderLid: string | null;
  lastSeenMs: number;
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
      `UPDATE chat_messages SET media_path = ? WHERE chat_jid = ? AND message_id = ? AND is_deleted = 0`
    );
    this.editMessageStmt = this.db.prepare(
      `UPDATE chat_messages
       SET text = ?, edited_at_ms = ?
       WHERE chat_jid = ? AND message_id = ? AND is_deleted = 0
         AND (edited_at_ms IS NULL OR edited_at_ms <= ?)`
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
          WHEN chat_messages.is_deleted = 0
           AND chat_messages.edited_at_ms IS NULL
           AND length(excluded.text) > length(chat_messages.text)
          THEN excluded.text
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

      CREATE TABLE IF NOT EXISTS poll_metadata (
        chat_jid         TEXT NOT NULL,
        poll_message_id  TEXT NOT NULL,
        creator_jid      TEXT NOT NULL,
        question         TEXT NOT NULL,
        options_json     TEXT NOT NULL,
        selectable_count INTEGER NOT NULL DEFAULT 1,
        enc_key_b64      TEXT,
        created_at_ms    INTEGER NOT NULL,
        PRIMARY KEY (chat_jid, poll_message_id)
      );

      CREATE TABLE IF NOT EXISTS poll_votes (
        chat_jid              TEXT NOT NULL,
        poll_message_id       TEXT NOT NULL,
        voter_jid             TEXT NOT NULL,
        voter_name            TEXT,
        selected_options_json TEXT NOT NULL,
        updated_at_ms         INTEGER NOT NULL,
        PRIMARY KEY (chat_jid, poll_message_id, voter_jid)
      );

      CREATE TABLE IF NOT EXISTS message_reactions (
        chat_jid      TEXT NOT NULL,
        message_id    TEXT NOT NULL,
        reactor_jid   TEXT NOT NULL,
        emoji         TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (chat_jid, message_id, reactor_jid)
      );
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

  ingestRawMessages(rawMessages: proto.IWebMessageInfo[], meJids: string[] = []): number {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return 0;

    let ingested = 0;
    const runTx = this.db.transaction((items: proto.IWebMessageInfo[]) => {
      const deferredMutations: proto.IWebMessageInfo[] = [];

      for (const raw of items) {
        const rawProto =
          raw.message?.protocolMessage ?? raw.message?.editedMessage?.message?.protocolMessage;
        const chatJid = raw.key?.remoteJid;
        if (rawProto && chatJid && rawProto.key?.id) {
          if (
            rawProto.type === proto.Message.ProtocolMessage.Type.REVOKE ||
            (rawProto.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && rawProto.editedMessage)
          ) {
            deferredMutations.push(raw);
            continue;
          }
        }

        const unwrapped = unwrapMessageContent(raw.message);
        if (unwrapped?.pollUpdateMessage || unwrapped?.reactionMessage?.key?.id) {
          deferredMutations.push(raw);
          continue;
        }

        const extracted = extractMessageInfo(raw);
        if (!extracted || !extracted.messageId) continue;

        const text =
          extracted.text && extracted.text.trim().length > 0
            ? extracted.text
            : extracted.kind === "image"
            ? "[Image]"
            : extracted.kind === "video"
            ? "[Video]"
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

        const pollCreation =
          unwrapped?.pollCreationMessage ??
          unwrapped?.pollCreationMessageV2 ??
          unwrapped?.pollCreationMessageV3 ??
          unwrapped?.pollCreationMessageV5;
        if (extracted.kind === "poll" && pollCreation) {
          const opts = Array.isArray(pollCreation.options)
            ? pollCreation.options.map((o) => o?.optionName?.trim()).filter((x): x is string => Boolean(x))
            : [];
          const encKey = raw.message?.messageContextInfo?.messageSecret ?? pollCreation.encKey ?? null;
          const creatorRaw = extracted.fromMe && meJids[0] ? meJids[0] : extracted.senderJid;
          this.recordPollMetadata({
            chatJid: extracted.chatJid,
            pollMessageId: extracted.messageId,
            creatorJid: creatorRaw,
            question: pollCreation.name?.trim() || "Untitled",
            options: opts,
            selectableCount: pollCreation.selectableOptionsCount ?? 1,
            encKey,
            createdAtMs: timestampMs,
          });
        }
      }

      for (const raw of deferredMutations) {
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
              this.editMessageStmt.run(editedText, editedAtMs, chatJid, rawProto.key.id, editedAtMs);
            }
            continue;
          }
        }

        const unwrapped = unwrapMessageContent(raw.message);
        if (unwrapped?.pollUpdateMessage) {
          this.processPollUpdateMessage(raw, meJids);
          continue;
        }
        if (unwrapped?.reactionMessage?.key?.id) {
          const rxKey = unwrapped.reactionMessage.key;
          const targetId = rxKey.id!;
          const rxChatJid = raw.key?.remoteJid || rxKey.remoteJid;
          const reactorRaw =
            (raw.key?.fromMe && meJids[0] ? meJids[0] : raw.key?.participant || raw.key?.remoteJid) ||
            rxChatJid;
          if (rxChatJid && reactorRaw) {
            const tsMs = unwrapped.reactionMessage.senderTimestampMs
              ? normalizeMessageTimestampMs(unwrapped.reactionMessage.senderTimestampMs)
              : normalizeMessageTimestampMs((raw as any).messageTimestamp);
            this.recordReaction(
              rxChatJid,
              targetId,
              reactorRaw,
              unwrapped.reactionMessage.text ?? "",
              tsMs
            );
          }
        }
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

  /**
   * Updates the stored text of a non-deleted message (for example, filling in an offline
   * audio transcript so FTS5 search and retry shortcuts index the spoken words).
   */
  updateMessageText(chatJid: string, messageId: string, text: string): boolean {
    if (!chatJid || !messageId) return false;
    const info = this.db
      .prepare(
        `UPDATE chat_messages
         SET text = ?
         WHERE chat_jid = ? AND message_id = ? AND is_deleted = 0`
      )
      .run(text, chatJid, messageId);
    return info.changes > 0;
  }

  applyMessageEdit(
    chatJid: string,
    messageId: string,
    newText: string,
    editedAtMs: number = Date.now()
  ): boolean {
    if (!chatJid || !messageId || !newText || !newText.trim()) return false;
    const info = this.editMessageStmt.run(newText, editedAtMs, chatJid, messageId, editedAtMs);
    return info.changes > 0;
  }

  applyMessageRevoke(chatJid: string, messageId: string): boolean {
    if (!chatJid || !messageId) return false;
    const info = this.revokeMessageStmt.run(chatJid, messageId);
    return info.changes > 0;
  }

  recordReaction(
    chatJid: string,
    messageId: string,
    reactorJid: string,
    emoji: string,
    updatedAtMs: number = Date.now()
  ): void {
    if (!chatJid || !messageId || !reactorJid) return;
    const normalizedReactor = jidNormalizedUser(reactorJid);
    const trimmedEmoji = emoji.trim();

    this.db
      .prepare(
        `INSERT INTO message_reactions (chat_jid, message_id, reactor_jid, emoji, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid, message_id, reactor_jid) DO UPDATE SET
           emoji = excluded.emoji,
           updated_at_ms = excluded.updated_at_ms
         WHERE excluded.updated_at_ms >= message_reactions.updated_at_ms`
      )
      .run(chatJid, messageId, normalizedReactor, trimmedEmoji, updatedAtMs);
  }

  getReactionsSummary(chatJid: string, messageId: string): Array<{ emoji: string; count: number }> {
    return this.db
      .prepare(
        `SELECT emoji, COUNT(*) AS count
         FROM message_reactions
         WHERE chat_jid = ? AND message_id = ? AND emoji != ''
         GROUP BY emoji
         ORDER BY count DESC, emoji ASC`
      )
      .all(chatJid, messageId) as Array<{ emoji: string; count: number }>;
  }

  listObservedParticipants(chatJid: string): ObservedParticipant[] {
    const rows = this.db
      .prepare(
        `SELECT sender_jid,
                MAX(sender_name) AS sender_name,
                MAX(sender_phone) AS sender_phone,
                MAX(sender_lid) AS sender_lid,
                MAX(timestamp_ms) AS last_seen_ms
         FROM chat_messages
         WHERE chat_jid = ? AND from_me = 0
         GROUP BY sender_jid
         ORDER BY last_seen_ms DESC`
      )
      .all(chatJid) as any[];

    return rows.map((r) => ({
      senderJid: r.sender_jid,
      senderName: r.sender_name ?? null,
      senderPhone: r.sender_phone ?? null,
      senderLid: r.sender_lid ?? null,
      lastSeenMs: Number(r.last_seen_ms || 0),
    }));
  }

  recordPollMetadata(params: {
    chatJid: string;
    pollMessageId: string;
    creatorJid: string;
    question: string;
    options: string[];
    selectableCount?: number;
    encKey?: Uint8Array | Buffer | null;
    createdAtMs?: number;
  }): void {
    const encKeyB64 = params.encKey ? Buffer.from(params.encKey).toString("base64") : null;
    const normalizedCreator = params.creatorJid ? jidNormalizedUser(params.creatorJid) : "";
    this.db
      .prepare(
        `INSERT INTO poll_metadata (
          chat_jid, poll_message_id, creator_jid, question, options_json,
          selectable_count, enc_key_b64, created_at_ms
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_jid, poll_message_id) DO UPDATE SET
          creator_jid = CASE WHEN excluded.creator_jid != '' THEN excluded.creator_jid ELSE poll_metadata.creator_jid END,
          question = excluded.question,
          options_json = excluded.options_json,
          selectable_count = excluded.selectable_count,
          enc_key_b64 = COALESCE(excluded.enc_key_b64, poll_metadata.enc_key_b64)`
      )
      .run(
        params.chatJid,
        params.pollMessageId,
        normalizedCreator,
        params.question,
        JSON.stringify(params.options),
        params.selectableCount ?? 1,
        encKeyB64,
        params.createdAtMs ?? Date.now()
      );
  }

  recordPollVote(params: {
    chatJid: string;
    pollMessageId: string;
    voterJid: string;
    voterName?: string | null;
    selectedOptions: string[];
    updatedAtMs?: number;
  }): void {
    const normalizedVoter = jidNormalizedUser(params.voterJid);
    const updatedAtMs = params.updatedAtMs ?? Date.now();

    this.db
      .prepare(
        `INSERT INTO poll_votes (
          chat_jid, poll_message_id, voter_jid, voter_name, selected_options_json, updated_at_ms
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_jid, poll_message_id, voter_jid) DO UPDATE SET
          voter_name = COALESCE(excluded.voter_name, poll_votes.voter_name),
          selected_options_json = excluded.selected_options_json,
          updated_at_ms = excluded.updated_at_ms
        WHERE excluded.updated_at_ms >= poll_votes.updated_at_ms`
      )
      .run(
        params.chatJid,
        params.pollMessageId,
        normalizedVoter,
        params.voterName ?? null,
        JSON.stringify(params.selectedOptions),
        updatedAtMs
      );
  }

  processPollUpdateMessage(rawMsg: proto.IWebMessageInfo, meJids: string[] = []): boolean {
    const unwrapped = unwrapMessageContent(rawMsg.message);
    const pollUpdate = unwrapped?.pollUpdateMessage;
    const creationKey = pollUpdate?.pollCreationMessageKey;
    const encVote = pollUpdate?.vote;
    const chatJid = creationKey?.remoteJid || rawMsg.key?.remoteJid;
    const pollMsgId = creationKey?.id;

    if (!pollUpdate || !creationKey || !encVote?.encPayload || !encVote?.encIv || !chatJid || !pollMsgId) {
      return false;
    }

    const metaRow = this.db
      .prepare(`SELECT * FROM poll_metadata WHERE chat_jid = ? AND poll_message_id = ? LIMIT 1`)
      .get(chatJid, pollMsgId) as any;
    if (!metaRow || !metaRow.enc_key_b64) {
      return false;
    }

    const pollEncKey = Buffer.from(metaRow.enc_key_b64, "base64");
    const normMeJids = Array.from(new Set(meJids.filter(Boolean).map((j) => jidNormalizedUser(j))));

    const creatorCandidates = new Set<string>();
    if (metaRow.creator_jid) creatorCandidates.add(jidNormalizedUser(metaRow.creator_jid));
    if (creationKey.fromMe) {
      for (const me of normMeJids) creatorCandidates.add(me);
    }
    const keyCreator = creationKey.participant || creationKey.remoteJid;
    if (keyCreator) creatorCandidates.add(jidNormalizedUser(keyCreator));

    const voterCandidates = new Set<string>();
    if (rawMsg.key?.fromMe) {
      for (const me of normMeJids) voterCandidates.add(me);
    }
    const rawVoter = rawMsg.key?.participant || rawMsg.key?.remoteJid;
    if (rawVoter) voterCandidates.add(jidNormalizedUser(rawVoter));

    let decrypted: proto.Message.PollVoteMessage | null = null;
    let resolvedVoterJid = Array.from(voterCandidates)[0] || "";

    outer: for (const pollCreatorJid of creatorCandidates) {
      if (!pollCreatorJid) continue;
      for (const voterJid of voterCandidates) {
        if (!voterJid) continue;
        try {
          decrypted = decryptPollVote(
            { encPayload: encVote.encPayload, encIv: encVote.encIv },
            {
              pollCreatorJid,
              pollMsgId,
              pollEncKey,
              voterJid,
            }
          );
          resolvedVoterJid = voterJid;
          break outer;
        } catch {
          // try next creator/voter identity candidate
        }
      }
    }

    if (!decrypted) {
      return false;
    }

    let optionNames: string[] = [];
    try {
      optionNames = JSON.parse(metaRow.options_json);
    } catch {
      optionNames = [];
    }

    const hashToOption = new Map<string, string>();
    for (const opt of optionNames) {
      const hex = crypto.createHash("sha256").update(Buffer.from(opt, "utf8")).digest("hex");
      hashToOption.set(hex, opt);
    }

    const selectedOptions: string[] = [];
    for (const rawOpt of decrypted.selectedOptions || []) {
      const hex = Buffer.from(rawOpt).toString("hex");
      const matched = hashToOption.get(hex);
      if (matched) selectedOptions.push(matched);
    }

    const updatedAtMs = pollUpdate.senderTimestampMs
      ? Number(pollUpdate.senderTimestampMs)
      : normalizeMessageTimestampMs((rawMsg as any).messageTimestamp);

    this.recordPollVote({
      chatJid,
      pollMessageId: pollMsgId,
      voterJid: resolvedVoterJid,
      voterName: rawMsg.pushName?.trim() || null,
      selectedOptions,
      updatedAtMs,
    });
    return true;
  }

  getPollResults(chatJid: string, pollMessageId: string): PollResultsSummary | null {
    const meta = this.db
      .prepare(`SELECT * FROM poll_metadata WHERE chat_jid = ? AND poll_message_id = ? LIMIT 1`)
      .get(chatJid, pollMessageId) as any;
    if (!meta) return null;
    return this.buildPollResultsSummary(meta);
  }

  listRecentPolls(chatJid: string, limit = 5): PollResultsSummary[] {
    const safeLimit = Math.max(1, Math.min(limit, 20));
    const rows = this.db
      .prepare(
        `SELECT * FROM poll_metadata WHERE chat_jid = ? ORDER BY created_at_ms DESC LIMIT ?`
      )
      .all(chatJid, safeLimit) as any[];
    return rows.map((r) => this.buildPollResultsSummary(r));
  }

  private buildPollResultsSummary(meta: any): PollResultsSummary {
    let optionNames: string[] = [];
    try {
      optionNames = JSON.parse(meta.options_json);
    } catch {
      optionNames = [];
    }

    const tallyMap = new Map<string, string[]>();
    for (const name of optionNames) {
      tallyMap.set(name, []);
    }

    const voteRows = this.db
      .prepare(
        `SELECT voter_jid, voter_name, selected_options_json FROM poll_votes
         WHERE chat_jid = ? AND poll_message_id = ? ORDER BY updated_at_ms ASC`
      )
      .all(meta.chat_jid, meta.poll_message_id) as any[];

    let totalVoters = 0;
    for (const vr of voteRows) {
      let chosen: string[] = [];
      try {
        chosen = JSON.parse(vr.selected_options_json);
      } catch {
        chosen = [];
      }
      if (chosen.length === 0) continue;
      totalVoters++;

      const userPart = String(vr.voter_jid || "").split("@")[0].split(":")[0];
      const phoneOrLid = String(vr.voter_jid || "").endsWith("@s.whatsapp.net")
        ? `+${userPart}`
        : `@${userPart}`;
      const voterLabel = vr.voter_name ? `${vr.voter_name} (${phoneOrLid})` : phoneOrLid;

      for (const opt of chosen) {
        const list = tallyMap.get(opt);
        if (list) {
          list.push(voterLabel);
        } else {
          tallyMap.set(opt, [voterLabel]);
        }
      }
    }

    const options: PollOptionTally[] = Array.from(tallyMap.entries()).map(([name, voters]) => ({
      name,
      count: voters.length,
      voters,
    }));

    return {
      pollMessageId: meta.poll_message_id,
      chatJid: meta.chat_jid,
      question: meta.question,
      selectableCount: meta.selectable_count,
      createdAtMs: meta.created_at_ms,
      totalVoters,
      options,
    };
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
