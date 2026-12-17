import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import Database from "better-sqlite3";
import { proto } from "@whiskeysockets/baileys";
import { ChatHistoryStore } from "../../src/chat-history-store.js";

function encryptTestPollVote(params: {
  selectedOptionNames: string[];
  pollCreatorJid: string;
  pollMsgId: string;
  pollEncKey: Buffer;
  voterJid: string;
}): { encPayload: Buffer; encIv: Buffer } {
  const hmacSign = (data: Buffer | Uint8Array, key: Buffer | Uint8Array) =>
    crypto.createHmac("sha256", key).update(data).digest();

  const sign = Buffer.concat([
    Buffer.from(params.pollMsgId),
    Buffer.from(params.pollCreatorJid),
    Buffer.from(params.voterJid),
    Buffer.from("Poll Vote"),
    new Uint8Array([1]),
  ]);
  const key0 = hmacSign(params.pollEncKey, new Uint8Array(32));
  const encKey = hmacSign(sign, key0);
  const encIv = crypto.randomBytes(12);
  const aad = Buffer.from(`${params.pollMsgId}\u0000${params.voterJid}`);

  const selectedOptions = params.selectedOptionNames.map((name) =>
    crypto.createHash("sha256").update(Buffer.from(name, "utf8")).digest()
  );
  const encoded = proto.Message.PollVoteMessage.encode({ selectedOptions }).finish();

  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, encIv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(encoded), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    encPayload: Buffer.concat([encrypted, tag]),
    encIv,
  };
}

describe("Issue 5: ChatHistoryStore Sync, Edit/Revoke, Poll & Reaction State Machine", () => {
  let db: Database.Database;
  let store: ChatHistoryStore;
  const chatJid = "audit-history@g.us";

  beforeEach(() => {
    db = new Database(":memory:");
    store = new ChatHistoryStore(db);
  });

  afterEach(() => {
    store.close();
  });

  it("5.1a never resurrects revoked message text or FTS hits on backfill/retry and rejects attachMediaPath", () => {
    const rawOriginal = {
      key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "rev-1", fromMe: false },
      pushName: "Alice",
      messageTimestamp: 1700000100,
      message: { conversation: "Confidential secret token xyz-9876543210" },
    } as any;

    store.ingestRawMessages([rawOriginal]);
    expect(store.applyMessageRevoke(chatJid, "rev-1")).toBe(true);

    // Re-ingest same longer original message via history sync / retry / backfill
    store.ingestRawMessages([rawOriginal]);

    const stored = store.getMessageById(chatJid, "rev-1")!;
    expect(stored.isDeleted).toBe(true);
    expect(stored.text).toBe("[Message deleted]");
    expect(store.searchMessages({ chatJid, query: "xyz-9876543210" })).toHaveLength(0);

    // Late media download must not re-attach onto a revoked row
    expect(store.attachMediaPath(chatJid, "rev-1", "/tmp/secret.jpg")).toBe(false);
    expect(store.getMessageById(chatJid, "rev-1")?.mediaPath).toBeNull();
  });

  it("5.1b preserves shortened edits on re-sync and rejects out-of-order older edits", () => {
    const rawOriginal = {
      key: { remoteJid: chatJid, participant: "111@s.whatsapp.net", id: "edit-1", fromMe: false },
      pushName: "Alice",
      messageTimestamp: 1700000200,
      message: { conversation: "This is a much longer original message before being edited" },
    } as any;

    store.ingestRawMessages([rawOriginal]);
    expect(store.applyMessageEdit(chatJid, "edit-1", "Short edit v2", 2_000_000)).toBe(true);

    // Stale older edit arrives out-of-order
    expect(store.applyMessageEdit(chatJid, "edit-1", "Stale edit v1", 1_000_000)).toBe(false);

    // Re-ingest longer original message on sync
    store.ingestRawMessages([rawOriginal]);

    const stored = store.getMessageById(chatJid, "edit-1")!;
    expect(stored.text).toBe("Short edit v2");
    expect(stored.editedAtMs).toBe(2_000_000);
  });

  it("5.2 processes newest-first batch containing poll votes, revokes, and edits before base messages", () => {
    const encKey = crypto.randomBytes(32);
    const creatorJid = "628111@s.whatsapp.net";
    const voterJid = "628222@s.whatsapp.net";
    const pollMsgId = "poll-batch-1";

    const encryptedVote = encryptTestPollVote({
      selectedOptionNames: ["Go"],
      pollCreatorJid: creatorJid,
      pollMsgId,
      pollEncKey: encKey,
      voterJid,
    });

    // Reverse chronological order: mutations appear BEFORE their base messages in the same batch
    store.ingestRawMessages([
      // 1. Poll vote BEFORE pollCreationMessage
      {
        key: { remoteJid: chatJid, participant: voterJid, id: "vote-1", fromMe: false },
        pushName: "Bob",
        messageTimestamp: 1700000310,
        message: {
          pollUpdateMessage: {
            pollCreationMessageKey: { remoteJid: chatJid, participant: creatorJid, id: pollMsgId, fromMe: false },
            vote: encryptedVote,
            senderTimestampMs: 1700000310000,
          },
        },
      } as any,
      // 2. REVOKE BEFORE original message
      {
        key: { remoteJid: chatJid, participant: creatorJid, id: "prot-rev", fromMe: false },
        messageTimestamp: 1700000305,
        message: {
          protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.REVOKE,
            key: { remoteJid: chatJid, id: "base-rev-1", fromMe: false },
          },
        },
      } as any,
      // 3. MESSAGE_EDIT BEFORE original message
      {
        key: { remoteJid: chatJid, participant: creatorJid, id: "prot-edit", fromMe: false },
        messageTimestamp: 1700000306,
        message: {
          protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
            key: { remoteJid: chatJid, id: "base-edit-1", fromMe: false },
            editedMessage: { conversation: "Edited final" },
            timestampMs: 1700000306000,
          },
        },
      } as any,
      // 4. Base messages at tail
      {
        key: { remoteJid: chatJid, participant: creatorJid, id: pollMsgId, fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000300,
        message: {
          pollCreationMessageV3: {
            name: "Lang?",
            options: [{ optionName: "Go" }, { optionName: "Rust" }],
            selectableOptionsCount: 1,
          },
          messageContextInfo: { messageSecret: encKey },
        },
      } as any,
      {
        key: { remoteJid: chatJid, participant: creatorJid, id: "base-rev-1", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000301,
        message: { conversation: "Oops secret" },
      } as any,
      {
        key: { remoteJid: chatJid, participant: creatorJid, id: "base-edit-1", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000302,
        message: { conversation: "Original longer draft text" },
      } as any,
    ]);

    const pollTally = store.getPollResults(chatJid, pollMsgId)!;
    expect(pollTally.totalVoters).toBe(1);
    expect(pollTally.options.find((o) => o.name === "Go")?.count).toBe(1);

    const revMsg = store.getMessageById(chatJid, "base-rev-1")!;
    expect(revMsg.isDeleted).toBe(true);
    expect(revMsg.text).toBe("[Message deleted]");

    const editMsg = store.getMessageById(chatJid, "base-edit-1")!;
    expect(editMsg.text).toBe("Edited final");
  });

  it("5.3a enforces LWW timestamps and unvote tombstones on poll_votes", () => {
    store.recordPollMetadata({
      chatJid,
      pollMessageId: "poll-lww",
      creatorJid: "628111@s.whatsapp.net",
      question: "Lunch?",
      options: ["A", "B"],
    });

    // Newer vote B at T=200 arrives first, then stale vote A at T=100
    store.recordPollVote({
      chatJid,
      pollMessageId: "poll-lww",
      voterJid: "628222@s.whatsapp.net",
      selectedOptions: ["B"],
      updatedAtMs: 200,
    });
    store.recordPollVote({
      chatJid,
      pollMessageId: "poll-lww",
      voterJid: "628222@s.whatsapp.net",
      selectedOptions: ["A"],
      updatedAtMs: 100,
    });

    let res = store.getPollResults(chatJid, "poll-lww")!;
    expect(res.options.find((o) => o.name === "B")?.count).toBe(1);
    expect(res.options.find((o) => o.name === "A")?.count).toBe(0);

    // Unvote at T=300 clears vote; stale older vote at T=250 must not resurrect it
    store.recordPollVote({
      chatJid,
      pollMessageId: "poll-lww",
      voterJid: "628222@s.whatsapp.net",
      selectedOptions: [],
      updatedAtMs: 300,
    });
    store.recordPollVote({
      chatJid,
      pollMessageId: "poll-lww",
      voterJid: "628222@s.whatsapp.net",
      selectedOptions: ["A"],
      updatedAtMs: 250,
    });

    res = store.getPollResults(chatJid, "poll-lww")!;
    expect(res.totalVoters).toBe(0);
    expect(res.options.find((o) => o.name === "A")?.count).toBe(0);

    // Older unvote at T=350 cannot clear newer vote at T=400
    store.recordPollVote({
      chatJid,
      pollMessageId: "poll-lww",
      voterJid: "628222@s.whatsapp.net",
      selectedOptions: ["A"],
      updatedAtMs: 400,
    });
    store.recordPollVote({
      chatJid,
      pollMessageId: "poll-lww",
      voterJid: "628222@s.whatsapp.net",
      selectedOptions: [],
      updatedAtMs: 350,
    });

    res = store.getPollResults(chatJid, "poll-lww")!;
    expect(res.totalVoters).toBe(1);
    expect(res.options.find((o) => o.name === "A")?.count).toBe(1);
  });

  it("5.3b enforces LWW timestamps and clear tombstones on message_reactions", () => {
    // Newer reaction 🚀 at T=200 arrives before stale 👍 at T=100
    store.recordReaction(chatJid, "msg-rx", "628222@s.whatsapp.net", "🚀", 200);
    store.recordReaction(chatJid, "msg-rx", "628222@s.whatsapp.net", "👍", 100);
    expect(store.getReactionsSummary(chatJid, "msg-rx")).toEqual([{ emoji: "🚀", count: 1 }]);

    // Clear reaction at T=300; stale 👍 at T=250 must NOT resurrect it; tombstone hidden from summary
    store.recordReaction(chatJid, "msg-rx", "628222@s.whatsapp.net", "", 300);
    store.recordReaction(chatJid, "msg-rx", "628222@s.whatsapp.net", "👍", 250);
    expect(store.getReactionsSummary(chatJid, "msg-rx")).toEqual([]);

    // Older clear at T=350 cannot wipe newer 🔥 at T=400
    store.recordReaction(chatJid, "msg-rx", "628222@s.whatsapp.net", "🔥", 400);
    store.recordReaction(chatJid, "msg-rx", "628222@s.whatsapp.net", "", 350);
    expect(store.getReactionsSummary(chatJid, "msg-rx")).toEqual([{ emoji: "🔥", count: 1 }]);
  });
});
