import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { ChatHistoryStore } from "../src/chat-history-store.js";
import { registerChatHistoryTool } from "../src/chat-history-tool.js";

describe("chat_history tool", () => {
  let db: Database.Database;
  let store: ChatHistoryStore;
  let registeredTool: any;
  let mockFetcher: any;

  const chatA = "group-a@g.us";
  const chatB = "dm-b@s.whatsapp.net";

  beforeEach(() => {
    db = new Database(":memory:");
    store = new ChatHistoryStore(db);
    mockFetcher = {
      fetchMessageHistory: vi.fn().mockResolvedValue("req-sync-123"),
    };

    const mockPi = {
      registerTool: (tool: any) => {
        registeredTool = tool;
      },
    };
    registerChatHistoryTool(chatA, store, "Asia/Jakarta", mockFetcher)(mockPi);
  });

  afterEach(() => {
    store.close();
  });

  function seedMsg(chatJid: string, id: string, isoTime: string, pushName: string, text: string, fromMe = false) {
    store.ingestRawMessages([
      {
        key: {
          remoteJid: chatJid,
          id,
          fromMe,
          participant: chatJid.endsWith("@g.us") && !fromMe ? "628111111@s.whatsapp.net" : undefined,
        },
        pushName,
        messageTimestamp: Math.floor(new Date(isoTime).getTime() / 1000),
        message: { conversation: text },
      } as any,
    ]);
  }

  it("searches messages by keyword and returns timezone-formatted lines with archive bounds", async () => {
    seedMsg(chatA, "m1", "2026-12-01T10:00:00+07:00", "Alice", "Let's finalize the budget");
    seedMsg(chatA, "m2", "2026-12-02T14:30:00+07:00", "Assistant", "Budget approved", true);
    seedMsg(chatB, "m3", "2026-12-02T15:00:00+07:00", "Other", "Private budget in another chat");

    const res = await registeredTool.execute("tc-1", {
      action: "search",
      query: "budget",
    });

    const out = res.content[0].text;
    expect(res.isError).toBeUndefined();
    expect(out).toContain("m1");
    expect(out).toContain("m2");
    expect(out).not.toContain("Private budget in another chat");
    expect(out).toContain("2026-12-01");
    expect(out).toContain("local archive spans");
  });

  it("supports time-based range queries using YYYY-MM-DD in session timezone", async () => {
    seedMsg(chatA, "m-dec1", "2026-12-01T23:30:00+07:00", "Alice", "Late Dec 1 Jakarta");
    seedMsg(chatA, "m-dec2-am", "2026-12-02T09:00:00+07:00", "Bob", "Morning Dec 2 Jakarta");
    seedMsg(chatA, "m-dec2-pm", "2026-12-02T16:00:00+07:00", "Alice", "Afternoon Dec 2 Jakarta");

    const res = await registeredTool.execute("tc-2", {
      action: "range",
      after: "2026-12-02",
      before: "2026-12-02",
    });

    const out = res.content[0].text;
    expect(out).not.toContain("Late Dec 1 Jakarta");
    expect(out).toContain("Morning Dec 2 Jakarta");
    expect(out).toContain("Afternoon Dec 2 Jakarta");
  });

  it("supports around action to fetch surrounding messages", async () => {
    seedMsg(chatA, "m1", "2026-12-02T08:00:00+07:00", "Alice", "Context before");
    seedMsg(chatA, "m2", "2026-12-02T08:05:00+07:00", "Bob", "Sure, 7pm works");
    seedMsg(chatA, "m3", "2026-12-02T08:10:00+07:00", "Alice", "Context after");

    const res = await registeredTool.execute("tc-3", {
      action: "around",
      messageId: "m2",
      beforeCount: 1,
      afterCount: 1,
    });

    const out = res.content[0].text;
    expect(out).toContain("Context before");
    expect(out).toContain("Sure, 7pm works");
    expect(out).toContain("Context after");
  });

  it("supports backfill action using oldest local message anchor", async () => {
    seedMsg(chatA, "oldest-1", "2026-12-01T08:00:00+07:00", "Alice", "Oldest known");

    const res = await registeredTool.execute("tc-4", {
      action: "backfill",
      count: 40,
    });

    expect(mockFetcher.fetchMessageHistory).toHaveBeenCalledWith(
      40,
      expect.objectContaining({ remoteJid: chatA, id: "oldest-1" }),
      new Date("2026-12-01T08:00:00+07:00").getTime()
    );
    expect(res.content[0].text).toContain("req-sync-123");
  });

  it("returns clear isError messages when required params are missing", async () => {
    const r1 = await registeredTool.execute("tc-e1", { action: "search" });
    expect(r1.isError).toBe(true);

    const r2 = await registeredTool.execute("tc-e2", { action: "around" });
    expect(r2.isError).toBe(true);
  });

  it("includes [file: ...] media paths in search output even when body text is truncated", async () => {
    const longCaption = `Invoice report ${"detail ".repeat(100)}`;
    seedMsg(chatA, "media-1", "2026-12-03T10:00:00+07:00", "Alice", longCaption);
    store.attachMediaPath(chatA, "media-1", "/data/sessions/s1/media/invoice-1.pdf");

    const res = await registeredTool.execute("tc-media", {
      action: "search",
      query: "Invoice",
    });

    const out = res.content[0].text;
    expect(out).toContain("...[file:".replace("...[file:", "... [file: /data/sessions/s1/media/invoice-1.pdf]"));
    expect(out).toContain("[file: /data/sessions/s1/media/invoice-1.pdf]");
  });

  it("renders (edited) and [Message deleted] markers in history output", async () => {
    seedMsg(chatA, "ed-1", "2026-12-03T11:00:00+07:00", "Alice", "Initial wording");
    seedMsg(chatA, "del-1", "2026-12-03T11:05:00+07:00", "Bob", "Oops typo secret");
    store.applyMessageEdit(chatA, "ed-1", "Updated wording", 1700001234000);
    store.applyMessageRevoke(chatA, "del-1");

    const res = await registeredTool.execute("tc-sync", {
      action: "range",
      order: "asc",
    });
    const out = res.content[0].text;
    expect(out).toContain("Alice (+628111111): Updated wording (edited)");
    expect(out).toContain("Bob (+628111111): [Message deleted]");
    expect(out).not.toContain("Oops typo secret");
  });
});
