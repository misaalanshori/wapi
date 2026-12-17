import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { ChatHistoryStore } from "../src/chat-history-store.js";
import { registerPollResultsTool } from "../src/poll-results-tool.js";

describe("registerPollResultsTool", () => {
  let db: Database.Database;
  let store: ChatHistoryStore;
  let registeredTool: any;

  const chatA = "group-poll@g.us";
  const chatB = "other-poll@g.us";

  beforeEach(() => {
    db = new Database(":memory:");
    store = new ChatHistoryStore(db);
    registerPollResultsTool(chatA, store, "Asia/Jakarta")({
      registerTool: (t: any) => {
        registeredTool = t;
      },
    });
  });

  afterEach(() => {
    store.close();
  });

  it("reports empty state cleanly when no polls exist", async () => {
    const res = await registeredTool.execute("c0", {});
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("No polls have been archived");
  });

  it("inspects single poll results and lists recent polls while enforcing chatJid isolation", async () => {
    store.recordPollMetadata({
      chatJid: chatA,
      pollMessageId: "poll-1",
      creatorJid: "111@s.whatsapp.net",
      question: "Sprint demo time?",
      options: ["10am", "2pm"],
      selectableCount: 1,
      createdAtMs: 1700000100000,
    });
    store.recordPollVote({
      chatJid: chatA,
      pollMessageId: "poll-1",
      voterJid: "222@s.whatsapp.net",
      voterName: "Alice",
      selectedOptions: ["2pm"],
      updatedAtMs: 1700000200000,
    });
    store.recordPollVote({
      chatJid: chatA,
      pollMessageId: "poll-1",
      voterJid: "333@s.whatsapp.net",
      voterName: "Bob",
      selectedOptions: ["10am"],
      updatedAtMs: 1700000300000,
    });

    // Poll in chat B must never leak to chat A
    store.recordPollMetadata({
      chatJid: chatB,
      pollMessageId: "poll-secret-b",
      creatorJid: "999@s.whatsapp.net",
      question: "Secret poll?",
      options: ["X", "Y"],
      createdAtMs: 1700000400000,
    });

    const single = await registeredTool.execute("c1", { pollMessageId: "poll-1" });
    expect(single.isError).toBeUndefined();
    expect(single.content[0].text).toContain('Poll "Sprint demo time?"');
    expect(single.content[0].text).toContain("Total voters: 2");
    expect(single.content[0].text).toContain("Alice (+222)");
    expect(single.content[0].text).toContain("Bob (+333)");

    const cross = await registeredTool.execute("c-cross", { pollMessageId: "poll-secret-b" });
    expect(cross.isError).toBe(true);

    const recent = await registeredTool.execute("c-list", { limit: 5 });
    expect(recent.isError).toBeUndefined();
    expect(recent.content[0].text).toContain("Sprint demo time?");
    expect(recent.content[0].text).not.toContain("Secret poll?");
  });
});
