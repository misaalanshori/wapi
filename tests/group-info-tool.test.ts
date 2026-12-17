import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { ChatHistoryStore } from "../src/chat-history-store.js";
import { registerGroupInfoTool } from "../src/group-info-tool.js";

describe("registerGroupInfoTool", () => {
  let db: Database.Database;
  let store: ChatHistoryStore;

  const groupJid = "team-eng@g.us";
  const dmJid = "user-1@s.whatsapp.net";

  beforeEach(() => {
    db = new Database(":memory:");
    store = new ChatHistoryStore(db);
  });

  afterEach(() => {
    store.close();
  });

  it("explains cleanly when invoked inside a 1:1 DM", async () => {
    let tool: any;
    registerGroupInfoTool(dmJid, async () => null)({
      registerTool: (t: any) => {
        tool = t;
      },
    });

    const res = await tool.execute("dm-1", {});
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("1:1 direct message, not a WhatsApp group");
  });

  it("merges live groupMetadata roles/IDs with observed speaker display names and filters via query", async () => {
    // Seed observed speakers in archive (LID user + phone user)
    store.ingestRawMessages([
      {
        key: { remoteJid: groupJid, participant: "111222333:1@lid", id: "m1", fromMe: false },
        pushName: "Budi",
        messageTimestamp: 1700000100,
        message: { conversation: "Morning team" },
      } as any,
      {
        key: { remoteJid: groupJid, participant: "628999888777@s.whatsapp.net", id: "m2", fromMe: false },
        pushName: "Sari",
        messageTimestamp: 1700000200,
        message: { conversation: "Deploying now" },
      } as any,
    ]);

    const liveFetcher = async () => ({
      subject: "Engineering Core",
      description: "Production releases and incident triage",
      owner: "628999888777@s.whatsapp.net",
      participants: [
        {
          id: "111222333@lid",
          phoneNumber: "628111222333@s.whatsapp.net",
          lid: "111222333@lid",
          admin: "admin",
        },
        {
          id: "628999888777@s.whatsapp.net",
          admin: "superadmin",
        },
        {
          id: "444555666@lid",
          admin: null,
        },
      ],
    });

    let tool: any;
    registerGroupInfoTool(groupJid, liveFetcher, (jid) => store.listObservedParticipants(jid))({
      registerTool: (t: any) => {
        tool = t;
      },
    });

    const full = await tool.execute("g-all", {});
    const out = full.content[0].text;
    expect(out).toContain('Group: "Engineering Core"');
    expect(out).toContain('Description: "Production releases and incident triage"');
    expect(out).toContain("Budi [admin]");
    expect(out).toContain("`@628111222333`");
    expect(out).toContain("Sari [owner]");
    expect(out).toContain("`@628999888777`");
    expect(out).toContain("`@444555666`");

    const filteredByName = await tool.execute("g-budi", { query: "budi" });
    expect(filteredByName.content[0].text).toContain("Matching members (1 of 3)");
    expect(filteredByName.content[0].text).toContain("@628111222333");
    expect(filteredByName.content[0].text).not.toContain("Sari");

    const filteredAdmins = await tool.execute("g-admins", { query: "admin" });
    expect(filteredAdmins.content[0].text).toContain("Matching members (1 of 3)");
    expect(filteredAdmins.content[0].text).toContain("Budi");
  });

  it("falls back to observed archive speakers when live groupMetadata returns null", async () => {
    store.ingestRawMessages([
      {
        key: { remoteJid: groupJid, participant: "6285550001@s.whatsapp.net", id: "m-fb", fromMe: false },
        pushName: "Andi",
        messageTimestamp: 1700000300,
        message: { conversation: "Here" },
      } as any,
    ]);

    let tool: any;
    registerGroupInfoTool(
      groupJid,
      async () => null,
      (jid) => store.listObservedParticipants(jid)
    )({
      registerTool: (t: any) => {
        tool = t;
      },
    });

    const res = await tool.execute("g-fallback", {});
    expect(res.content[0].text).toContain("Live group roster unavailable");
    expect(res.content[0].text).toContain("Andi");
    expect(res.content[0].text).toContain("`@6285550001`");
  });
});
