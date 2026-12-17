import { describe, it, expect } from "vitest";
import { extractMessageInfo } from "../../src/message-extractor.js";
import { isMessageAddressed } from "../../src/addressing-gate.js";

describe("UX-2: Group Swipe-Reply Addressing for Document, Sticker, & Audio Messages", () => {
  const chatJid = "group-ux2@g.us";
  const senderJid = "628111111@s.whatsapp.net";
  const botJid = "628999999@s.whatsapp.net";

  const quotedBotContext = {
    stanzaId: "bot-msg-1",
    participant: "628999999:1@s.whatsapp.net",
    quotedMessage: { conversation: "Upload the file or sticker here" },
  };

  it("extracts quoted context and passes addressing gate when swipe-replying with a document", () => {
    const extracted = extractMessageInfo({
      key: { remoteJid: chatJid, participant: senderJid, id: "doc-reply-1", fromMe: false },
      pushName: "Alice",
      message: {
        documentMessage: {
          fileName: "report.pdf",
          mimetype: "application/pdf",
          contextInfo: quotedBotContext,
        },
      },
    } as any)!;

    expect(extracted.kind).toBe("document");
    expect(extracted.quoted?.stanzaId).toBe("bot-msg-1");
    expect(extracted.quoted?.text).toBe("Upload the file or sticker here");
    expect(
      isMessageAddressed({
        chatJid,
        isGroup: true,
        participantCount: 8,
        mentionedJids: extracted.mentionedJids,
        quotedParticipant: extracted.quoted?.participant,
        botJid,
        botJids: [botJid],
        text: extracted.text,
      })
    ).toBe(true);
  });

  it("extracts quoted context and passes addressing gate when swipe-replying with a sticker", () => {
    const extracted = extractMessageInfo({
      key: { remoteJid: chatJid, participant: senderJid, id: "stk-reply-1", fromMe: false },
      pushName: "Alice",
      message: {
        stickerMessage: {
          mimetype: "image/webp",
          isAnimated: false,
          contextInfo: quotedBotContext,
        } as any,
      },
    } as any)!;

    expect(extracted.kind).toBe("image");
    expect(extracted.quoted?.stanzaId).toBe("bot-msg-1");
    expect(
      isMessageAddressed({
        chatJid,
        isGroup: true,
        participantCount: 8,
        mentionedJids: extracted.mentionedJids,
        quotedParticipant: extracted.quoted?.participant,
        botJid,
        botJids: [botJid],
        text: extracted.text,
      })
    ).toBe(true);
  });

  it("extracts quoted context and passes addressing gate when swipe-replying with a voice note/audio", () => {
    const extracted = extractMessageInfo({
      key: { remoteJid: chatJid, participant: senderJid, id: "aud-reply-1", fromMe: false },
      pushName: "Alice",
      message: {
        audioMessage: {
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
          seconds: 4,
          contextInfo: quotedBotContext,
        },
      },
    } as any)!;

    expect(extracted.kind).toBe("audio");
    expect(extracted.quoted?.stanzaId).toBe("bot-msg-1");
    expect(
      isMessageAddressed({
        chatJid,
        isGroup: true,
        participantCount: 8,
        mentionedJids: extracted.mentionedJids,
        quotedParticipant: extracted.quoted?.participant,
        botJid,
        botJids: [botJid],
        text: extracted.text,
      })
    ).toBe(true);
  });
});
