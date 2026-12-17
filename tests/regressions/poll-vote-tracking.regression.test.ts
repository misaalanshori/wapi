import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import Database from "better-sqlite3";
import { proto } from "@whiskeysockets/baileys";
import { ChatHistoryStore } from "../../src/chat-history-store.js";
import { registerChatHistoryTool } from "../../src/chat-history-tool.js";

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

describe("Encrypted Poll Vote Tracking Regression Suite", () => {
  let db: Database.Database;
  let store: ChatHistoryStore;
  const chatJid = "team-poll@g.us";
  const creatorJid = "628111111@s.whatsapp.net";

  beforeEach(() => {
    db = new Database(":memory:");
    store = new ChatHistoryStore(db);
  });

  afterEach(() => {
    store.close();
  });

  it("decrypts Baileys pollUpdateMessage votes, tracks changes/unvotes, and surfaces tallies in chat_history", async () => {
    const encKey = crypto.randomBytes(32);
    const pollMsgId = "poll-msg-real-1";

    // 1. Ingest poll creation message with messageSecret
    store.ingestRawMessages([
      {
        key: {
          remoteJid: chatJid,
          participant: "628111111:2@s.whatsapp.net",
          id: pollMsgId,
          fromMe: false,
        },
        pushName: "Creator",
        messageTimestamp: 1700000100,
        message: {
          pollCreationMessageV3: {
            name: "Where to eat?",
            options: [{ optionName: "Sushi" }, { optionName: "Ramen" }, { optionName: "Pizza" }],
            selectableOptionsCount: 0,
          },
          messageContextInfo: {
            messageSecret: encKey,
          },
        },
      } as any,
    ]);

    const voterAlice = "628222222@s.whatsapp.net";
    const voterBob = "628333333@s.whatsapp.net";

    // 2. Alice votes for Sushi & Ramen
    const aliceVote1 = encryptTestPollVote({
      selectedOptionNames: ["Sushi", "Ramen"],
      pollCreatorJid: creatorJid,
      pollMsgId,
      pollEncKey: encKey,
      voterJid: voterAlice,
    });
    // 3. Bob votes for Ramen
    const bobVote = encryptTestPollVote({
      selectedOptionNames: ["Ramen"],
      pollCreatorJid: creatorJid,
      pollMsgId,
      pollEncKey: encKey,
      voterJid: voterBob,
    });

    store.ingestRawMessages([
      {
        key: { remoteJid: chatJid, participant: "628222222:1@s.whatsapp.net", id: "v-a1", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000110,
        message: {
          pollUpdateMessage: {
            pollCreationMessageKey: { remoteJid: chatJid, participant: creatorJid, id: pollMsgId, fromMe: false },
            vote: aliceVote1,
            senderTimestampMs: 1700000110000,
          },
        },
      } as any,
      {
        key: { remoteJid: chatJid, participant: voterBob, id: "v-b1", fromMe: false },
        pushName: "Bob",
        messageTimestamp: 1700000120,
        message: {
          pollUpdateMessage: {
            pollCreationMessageKey: { remoteJid: chatJid, participant: creatorJid, id: pollMsgId, fromMe: false },
            vote: bobVote,
            senderTimestampMs: 1700000120000,
          },
        },
      } as any,
    ]);

    const midTally = store.getPollResults(chatJid, pollMsgId)!;
    expect(midTally.totalVoters).toBe(2);
    expect(midTally.options.find((o) => o.name === "Ramen")?.count).toBe(2);
    expect(midTally.options.find((o) => o.name === "Sushi")?.count).toBe(1);

    // 4. Alice unvotes completely (empty selection)
    const aliceUnvote = encryptTestPollVote({
      selectedOptionNames: [],
      pollCreatorJid: creatorJid,
      pollMsgId,
      pollEncKey: encKey,
      voterJid: voterAlice,
    });
    store.ingestRawMessages([
      {
        key: { remoteJid: chatJid, participant: voterAlice, id: "v-a2", fromMe: false },
        pushName: "Alice",
        messageTimestamp: 1700000130,
        message: {
          pollUpdateMessage: {
            pollCreationMessageKey: { remoteJid: chatJid, participant: creatorJid, id: pollMsgId, fromMe: false },
            vote: aliceUnvote,
            senderTimestampMs: 1700000130000,
          },
        },
      } as any,
    ]);

    const finalTally = store.getPollResults(chatJid, pollMsgId)!;
    expect(finalTally.totalVoters).toBe(1);
    expect(finalTally.options.find((o) => o.name === "Ramen")?.count).toBe(1);
    expect(finalTally.options.find((o) => o.name === "Sushi")?.count).toBe(0);

    // 5. Verify chat_history renders inline live tally on the poll message
    let chatHistoryTool: any;
    registerChatHistoryTool(chatJid, store, "Asia/Jakarta")({
      registerTool: (t: any) => {
        chatHistoryTool = t;
      },
    });
    const hist = await chatHistoryTool.execute("tc-hist", { action: "search", query: "eat" });
    expect(hist.content[0].text).toContain("[Votes (1): Sushi: 0, Ramen: 1, Pizza: 0]");
  });
});
