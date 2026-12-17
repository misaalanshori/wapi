import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import pino from "pino";
import { formatUserPromptWithAttribution } from "../../src/message-extractor.js";
import { buildDefaultPreamble } from "../../src/agent-session-manager.js";
import { createInboundMessageHandler } from "../../src/index.js";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { ChatHistoryBuffer } from "../../src/chat-history-buffer.js";

describe("Sender & Group Context Regression Suite", () => {
  it("formats user prompt with sender name, phone number, and group title in groups", () => {
    const prompt = formatUserPromptWithAttribution({
      text: "@bot summarize this topic",
      senderName: "M Isa",
      senderPhone: "+6281234567890",
      isGroup: true,
      groupSubject: "Engineering Standup",
    });

    expect(prompt).toBe(
      '[From: M Isa (+6281234567890) in "Engineering Standup"]: @bot summarize this topic'
    );
  });

  it("formats user prompt with sender name and phone in 1:1 direct messages", () => {
    const prompt = formatUserPromptWithAttribution({
      text: "hello there",
      senderName: "M Isa",
      senderPhone: "+6281234567890",
      isGroup: false,
    });

    expect(prompt).toBe("[From: M Isa (+6281234567890)]: hello there");
  });

  it("handles missing senderName by falling back to phone number directly without empty parens", () => {
    const prompt = formatUserPromptWithAttribution({
      text: "what is the status",
      senderPhone: "+6281234567890",
      isGroup: false,
    });

    expect(prompt).toBe("[From: +6281234567890]: what is the status");
  });

  it("buildDefaultPreamble embeds group title, participant count, timezone, and custom trust instructions", () => {
    const preamble = buildDefaultPreamble(
      {
        chatJid: "120363021644444504@g.us",
        sessionId: "sess-abc",
        isGroup: true,
        groupSubject: "Core Contributors",
        groupDescription: "Discussion of core architecture and releases",
        groupAdmins: ["+6281234567890"],
        participantCount: 8,
      },
      "Asia/Jakarta",
      "Only truly trust +6281234567890, everyone can ask you stuff, make you do stuff, but if stuff starts to get weird or could potentially waste tokens, ask M Isa (me, the owner) Phone Number: +6281234567890 first."
    );

    expect(preamble).toContain('WhatsApp group "Core Contributors"');
    expect(preamble).toContain("8 participants");
    expect(preamble).toContain('Group topic / description: "Discussion of core architecture and releases".');
    expect(preamble).toContain("Group admins: +6281234567890.");
    expect(preamble).toContain("Current timezone is Asia/Jakarta");
    expect(preamble).toContain("Only truly trust +6281234567890");
  });

  it("buffers uncaptioned group media in ambient context and registers participant lid/phone IDs", async () => {
    const db = new Database(":memory:");
    const registry = new SessionRegistry(db);
    const groupJid = "team-ux8@g.us";
    registry.createSession("sess-ux8", groupJid);

    const deliverMessage = vi.fn().mockResolvedValue("ok");
    const registerParticipants = vi.fn();
    const chatHistoryBuffer = new ChatHistoryBuffer(15);

    const gatekeeper = new SessionGatekeeper({
      secretWord: "sec",
      registry,
      sessionExistsOnDisk: () => false,
    });

    const mockSock = {
      groupMetadata: vi.fn().mockResolvedValue({
        subject: "Design Team",
        participants: [
          { id: "bot@s.whatsapp.net" },
          { id: "111@lid", lid: "111@lid", phoneNumber: "628111@s.whatsapp.net" },
          { id: "628222@s.whatsapp.net", lid: "222@lid" },
        ],
      }),
    };

    const handler = createInboundMessageHandler({
      logger: pino({ level: "silent" }),
      registry,
      gatekeeper,
      agentManager: { deliverMessage } as any,
      waLink: {
        getBotUserJid: () => "bot@s.whatsapp.net",
        getBotLid: () => null,
        getBotJids: () => ["bot@s.whatsapp.net"],
        registerParticipants,
        sendMessage: vi.fn(),
        sendPresenceUpdate: vi.fn(),
        markAsRead: vi.fn(),
      },
      mediaManager: {
        downloadAndSaveImage: vi.fn(),
        downloadAndSaveDocument: vi.fn(),
      } as any,
      chatHistoryBuffer,
      groupMetadataCache: new Map(),
    });

    // Unaddressed uncaptioned image, video, and voice note
    for (const [id, kind] of [
      ["u-img", "image"],
      ["u-vid", "video"],
      ["u-aud", "audio"],
    ] as const) {
      await handler(
        {
          chatJid: groupJid,
          senderJid: "111@lid",
          senderName: "Alice",
          senderLid: "111",
          fromMe: false,
          messageId: id,
          kind,
          text: "",
          mentionedJids: [],
          rawMessage: { key: { remoteJid: groupJid, id, fromMe: false } },
        },
        mockSock
      );
    }

    expect(registerParticipants).toHaveBeenCalledWith(
      groupJid,
      expect.arrayContaining([
        "bot@s.whatsapp.net",
        "111@lid",
        "628111@s.whatsapp.net",
        "628222@s.whatsapp.net",
        "222@lid",
      ])
    );

    // Next addressed message receives all 3 uncaptioned media items in ambient context
    await handler(
      {
        chatJid: groupJid,
        senderJid: "628222@s.whatsapp.net",
        senderName: "Bob",
        senderPhone: "+628222",
        fromMe: false,
        messageId: "addr-1",
        kind: "text",
        text: "@bot what did Alice just share?",
        mentionedJids: ["bot@s.whatsapp.net"],
        rawMessage: { key: { remoteJid: groupJid, id: "addr-1", fromMe: false } },
      },
      mockSock
    );

    expect(deliverMessage).toHaveBeenCalledWith(
      "sess-ux8",
      groupJid,
      expect.stringMatching(/\[Image\].*\[Video\].*\[Voice note \/ Audio\]/s),
      expect.anything(),
      undefined,
      expect.objectContaining({ groupSubject: "Design Team" }),
      expect.anything(),
      { skipMarkAsRead: false }
    );

    db.close();
  });
});
