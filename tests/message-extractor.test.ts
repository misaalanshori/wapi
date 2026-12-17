import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import {
  extractMessageInfo,
  formatUserPromptWithAttribution,
  parseVcardSummary,
} from "../src/message-extractor.js";
import { ChatHistoryStore } from "../src/chat-history-store.js";
import type { proto } from "@whiskeysockets/baileys";

describe("extractMessageInfo", () => {
  it("extracts text from simple conversation message", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "123456789@s.whatsapp.net",
        participant: undefined,
        fromMe: false,
        id: "msg-abc",
      },
      message: {
        conversation: "Hello world",
      },
    };

    const info = extractMessageInfo(msg);
    expect(info).not.toBeNull();
    expect(info?.text).toBe("Hello world");
    expect(info?.chatJid).toBe("123456789@s.whatsapp.net");
    expect(info?.senderJid).toBe("123456789@s.whatsapp.net");
    expect(info?.senderPhone).toBe("+123456789");
    expect(info?.fromMe).toBe(false);
    expect(info?.mentionedJids).toEqual([]);
  });

  it("extracts pushName as senderName when present", () => {
    const msg: any = {
      key: {
        remoteJid: "123456789@s.whatsapp.net",
        id: "msg-push",
        fromMe: false,
      },
      pushName: "M Isa",
      message: {
        conversation: "Checking name",
      },
    };

    const info = extractMessageInfo(msg);
    expect(info?.senderName).toBe("M Isa");
    expect(info?.senderPhone).toBe("+123456789");
    expect(info?.senderLid).toBeUndefined();
  });

  it("handles @lid senderJid as senderLid without fake phone number prefix", () => {
    const msg: any = {
      key: {
        remoteJid: "120363021644444504@g.us",
        participant: "82003911291129:1@lid",
        id: "msg-lid-sender",
        fromMe: false,
      },
      pushName: "Habli Z.A",
      message: {
        conversation: "Yo",
      },
    };

    const info = extractMessageInfo(msg);
    expect(info?.senderName).toBe("Habli Z.A");
    expect(info?.senderPhone).toBeUndefined();
    expect(info?.senderLid).toBe("82003911291129");
  });

  it("extracts text and mentions from extendedTextMessage", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "12345-67890@g.us",
        participant: "sender@s.whatsapp.net",
        fromMe: false,
        id: "msg-ext",
      },
      message: {
        extendedTextMessage: {
          text: "@bot do this",
          contextInfo: {
            mentionedJid: ["bot@s.whatsapp.net"],
          },
        },
      },
    };

    const info = extractMessageInfo(msg);
    expect(info).not.toBeNull();
    expect(info?.text).toBe("@bot do this");
    expect(info?.chatJid).toBe("12345-67890@g.us");
    expect(info?.senderJid).toBe("sender@s.whatsapp.net");
    expect(info?.mentionedJids).toEqual(["bot@s.whatsapp.net"]);
  });

  it("extracts quoted message details when message is a reply", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "12345-67890@g.us",
        participant: "sender@s.whatsapp.net",
        fromMe: false,
        id: "msg-reply",
      },
      message: {
        extendedTextMessage: {
          text: "@bot repeat this please",
          contextInfo: {
            participant: "123456789@s.whatsapp.net",
            stanzaId: "target-123",
            quotedMessage: {
              conversation: "Original secret message from Alice",
            },
          },
        },
      },
    };

    const info = extractMessageInfo(msg);
    expect(info?.quoted).toBeDefined();
    expect(info?.quoted?.text).toBe("Original secret message from Alice");
    expect(info?.quoted?.participant).toBe("123456789@s.whatsapp.net");
    expect(info?.quoted?.phone).toBe("+123456789");
  });

  it("extracts sticker message as kind image with webp mimetype", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "123456789@s.whatsapp.net",
        id: "msg-sticker",
        fromMe: false,
      },
      message: {
        stickerMessage: {
          url: "https://example.com/sticker",
          mimetype: "image/webp",
          isAnimated: false,
        },
      },
    };

    const info = extractMessageInfo(msg);
    expect(info).not.toBeNull();
    expect(info?.kind).toBe("image");
    expect(info?.text).toBe("[User sent a sticker]");
    expect(info?.mediaInfo?.mimeType).toBe("image/webp");
  });

  it("extracts quoted sticker message with [Sticker] snippet", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "12345-67890@g.us",
        participant: "sender@s.whatsapp.net",
        fromMe: false,
        id: "msg-reply-sticker",
      },
      message: {
        extendedTextMessage: {
          text: "@bot what is this sticker?",
          contextInfo: {
            participant: "123456789@s.whatsapp.net",
            stanzaId: "target-stk",
            quotedMessage: {
              stickerMessage: {
                mimetype: "image/webp",
              },
            },
          },
        },
      },
    };

    const info = extractMessageInfo(msg);
    expect(info?.quoted).toBeDefined();
    expect(info?.quoted?.text).toBe("[Sticker]");
    expect(info?.quoted?.rawMessage).toBeDefined();
  });

  it("extracts documentMessage as kind document with fileName and mimeType", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "123456789@s.whatsapp.net",
        id: "msg-doc-1",
        fromMe: false,
      },
      message: {
        documentMessage: {
          fileName: "contract.pdf",
          mimetype: "application/pdf",
          fileLength: 1048576,
          caption: "Please review this contract",
        },
      },
    };

    const info = extractMessageInfo(msg);
    expect(info).not.toBeNull();
    expect(info?.kind).toBe("document");
    expect(info?.text).toBe("Please review this contract");
    expect(info?.mediaInfo?.fileName).toBe("contract.pdf");
    expect(info?.mediaInfo?.mimeType).toBe("application/pdf");
    expect(info?.mediaInfo?.fileLength).toBe(1048576);
  });

  it("extracts documentMessage with fallback text when caption is omitted", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "123456789@s.whatsapp.net",
        id: "msg-doc-2",
        fromMe: false,
      },
      message: {
        documentMessage: {
          fileName: "data.csv",
          mimetype: "text/csv",
        },
      },
    };

    const info = extractMessageInfo(msg);
    expect(info?.kind).toBe("document");
    expect(info?.text).toBe("[User sent a document: data.csv]");
  });

  it("extracts quoted document message with [Document: fileName] snippet", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "12345-67890@g.us",
        participant: "sender@s.whatsapp.net",
        fromMe: false,
        id: "msg-reply-doc",
      },
      message: {
        extendedTextMessage: {
          text: "@bot summarize this file",
          contextInfo: {
            participant: "123456789@s.whatsapp.net",
            stanzaId: "target-doc",
            quotedMessage: {
              documentMessage: {
                fileName: "research.pdf",
                mimetype: "application/pdf",
              },
            },
          },
        },
      },
    };

    const info = extractMessageInfo(msg);
    expect(info?.quoted).toBeDefined();
    expect(info?.quoted?.text).toBe("[Document: research.pdf]");
  });

  it("returns null if text is empty or missing", () => {
    const msg: proto.IWebMessageInfo = {
      key: {
        remoteJid: "123456789@s.whatsapp.net",
        id: "msg-empty",
      },
      message: {
        conversation: "",
      },
    };

    expect(extractMessageInfo(msg)).toBeNull();
  });

  it("extracts text from button responses and list responses", () => {
    const btnMsg: proto.IWebMessageInfo = {
      key: { remoteJid: "user@s.whatsapp.net", id: "btn-1" },
      message: {
        buttonsResponseMessage: {
          selectedButtonId: "CONFIRM_ACTION",
        },
      },
    };
    expect(extractMessageInfo(btnMsg)?.text).toBe("CONFIRM_ACTION");

    const listMsg: proto.IWebMessageInfo = {
      key: { remoteJid: "user@s.whatsapp.net", id: "list-1" },
      message: {
        listResponseMessage: {
          singleSelectReply: {
            selectedRowId: "ITEM_42",
          },
        },
      },
    };
    expect(extractMessageInfo(listMsg)?.text).toBe("ITEM_42");
  });

  it("extracts static and live location messages", () => {
    const locMsg: proto.IWebMessageInfo = {
      key: { remoteJid: "user@s.whatsapp.net", id: "loc-1" },
      message: {
        locationMessage: {
          degreesLatitude: -6.208763,
          degreesLongitude: 106.845599,
          name: "Monas",
          address: "Jakarta Pusat",
          comment: "Meet at main gate",
        },
      },
    };
    const info = extractMessageInfo(locMsg);
    expect(info?.kind).toBe("location");
    expect(info?.text).toBe(
      '[Location: Monas — Jakarta Pusat (-6.208763, 106.845599) | "Meet at main gate"]'
    );

    const liveMsg: proto.IWebMessageInfo = {
      key: { remoteJid: "group@g.us", participant: "111@s.whatsapp.net", id: "loc-live-1" },
      message: {
        liveLocationMessage: {
          degreesLatitude: -6.175392,
          degreesLongitude: 106.827153,
          caption: "On my way",
        },
      },
    };
    const liveInfo = extractMessageInfo(liveMsg);
    expect(liveInfo?.kind).toBe("location");
    expect(liveInfo?.text).toBe('[Location (Live): -6.175392, 106.827153 | "On my way"]');
  });

  it("extracts single contact vCards and contactsArrayMessage, and supports quoted contacts/locations", () => {
    const vcard = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:Alice Dev",
      "ORG:OpenDesign;",
      "TEL;type=CELL;waid=62812345678:+62 812-3456-78",
      "EMAIL:alice@example.com",
      "END:VCARD",
    ].join("\n");

    expect(parseVcardSummary(vcard, "Fallback")).toBe(
      "Alice Dev (+62 812-3456-78, alice@example.com, OpenDesign)"
    );

    const singleContact: proto.IWebMessageInfo = {
      key: { remoteJid: "user@s.whatsapp.net", id: "c-1" },
      message: {
        contactMessage: {
          displayName: "Alice Dev",
          vcard,
        },
      },
    };
    const singleInfo = extractMessageInfo(singleContact);
    expect(singleInfo?.kind).toBe("contact");
    expect(singleInfo?.text).toBe(
      "[Contact: Alice Dev (+62 812-3456-78, alice@example.com, OpenDesign)]"
    );

    const arrayContacts: proto.IWebMessageInfo = {
      key: { remoteJid: "group@g.us", id: "c-arr-1" },
      message: {
        contactsArrayMessage: {
          contacts: [
            { displayName: "Bob", vcard: "BEGIN:VCARD\nFN:Bob\nTEL:+628111\nEND:VCARD" },
            { displayName: "Cara", vcard: "BEGIN:VCARD\nFN:Cara\nTEL;waid=628222:\nEND:VCARD" },
          ],
        },
      },
    };
    const arrInfo = extractMessageInfo(arrayContacts);
    expect(arrInfo?.kind).toBe("contact");
    expect(arrInfo?.text).toBe("[Contacts (2): Bob (+628111); Cara (+628222)]");

    // Quoted location renders nicely inside reply attribution
    const quotedLocReply: proto.IWebMessageInfo = {
      key: { remoteJid: "group@g.us", participant: "111@s.whatsapp.net", id: "rep-loc-1" },
      message: {
        extendedTextMessage: {
          text: "@bot find cafes near this",
          contextInfo: {
            participant: "222@s.whatsapp.net",
            stanzaId: "loc-1",
            quotedMessage: {
              locationMessage: {
                degreesLatitude: -6.2,
                degreesLongitude: 106.8,
                name: "Coffee Spot",
              },
            },
          },
        },
      },
    };
    expect(extractMessageInfo(quotedLocReply)?.quoted?.text).toBe(
      "[Location: Coffee Spot (-6.2, 106.8)]"
    );
  });

  it("extracts inbound polls (including V3) and archives native types into ChatHistoryStore", () => {
    const pollMsg: proto.IWebMessageInfo = {
      key: { remoteJid: "group@g.us", participant: "111@s.whatsapp.net", id: "poll-1" },
      messageTimestamp: 1700000500,
      message: {
        pollCreationMessageV3: {
          name: "Friday dinner?",
          options: [{ optionName: "Ramen" }, { optionName: "Tacos" }],
          selectableOptionsCount: 1,
        },
      },
    };
    const info = extractMessageInfo(pollMsg);
    expect(info?.kind).toBe("poll");
    expect(info?.text).toBe('[Poll: "Friday dinner?" | Options: 1. Ramen | 2. Tacos (single choice)]');

    const db = new Database(":memory:");
    const store = new ChatHistoryStore(db);
    try {
      const ingested = store.ingestRawMessages([
        pollMsg,
        {
          key: { remoteJid: "group@g.us", participant: "111@s.whatsapp.net", id: "loc-arch-1" },
          messageTimestamp: 1700000510,
          message: { locationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8, name: "Office" } },
        } as any,
      ]);
      expect(ingested).toBe(2);
      const hits = store.searchMessages({ chatJid: "group@g.us", query: "Ramen" });
      expect(hits).toHaveLength(1);
      expect(hits[0].kind).toBe("poll");
    } finally {
      store.close();
    }
  });

  it("extracts video messages and quoted video snippets", () => {
    const vidMsg: proto.IWebMessageInfo = {
      key: { remoteJid: "user@s.whatsapp.net", id: "vid-1" },
      message: {
        videoMessage: {
          caption: "Screen recording of crash",
          mimetype: "video/mp4",
          seconds: 8,
          fileLength: 102400 as any,
        },
      },
    };
    const info = extractMessageInfo(vidMsg);
    expect(info?.kind).toBe("video");
    expect(info?.text).toBe("Screen recording of crash");
    expect(info?.mediaInfo).toEqual({
      mimeType: "video/mp4",
      seconds: 8,
      fileLength: 102400,
    });

    const quotedVidReply: proto.IWebMessageInfo = {
      key: { remoteJid: "group@g.us", participant: "111@s.whatsapp.net", id: "rep-vid-1" },
      message: {
        extendedTextMessage: {
          text: "@bot what happened at second 3?",
          contextInfo: {
            participant: "222@s.whatsapp.net",
            stanzaId: "vid-0",
            quotedMessage: {
              videoMessage: { mimetype: "video/mp4", gifPlayback: false },
            },
          },
        },
      },
    };
    expect(extractMessageInfo(quotedVidReply)?.quoted?.text).toBe("[Video]");
  });
});

describe("formatUserPromptWithAttribution", () => {
  it("formats group message with sender name, phone, and group subject", () => {
    const formatted = formatUserPromptWithAttribution({
      text: "hello team",
      senderName: "M Isa",
      senderPhone: "+6281234567890",
      isGroup: true,
      groupSubject: "Project Alpha",
    });
    expect(formatted).toBe('[From: M Isa (+6281234567890) in "Project Alpha"]: hello team');
  });

  it("formats DM message without group subject", () => {
    const formatted = formatUserPromptWithAttribution({
      text: "yo",
      senderName: "M Isa",
      senderPhone: "+6281234567890",
      isGroup: false,
    });
    expect(formatted).toBe("[From: M Isa (+6281234567890)]: yo");
  });

  it("handles missing senderName gracefully", () => {
    const formatted = formatUserPromptWithAttribution({
      text: "query",
      senderPhone: "+6281234567890",
      isGroup: true,
      groupSubject: "Devs",
    });
    expect(formatted).toBe('[From: +6281234567890 in "Devs"]: query');
  });

  it("prepends quoted reply context header when message is replying to another message", () => {
    const formatted = formatUserPromptWithAttribution({
      text: "what does this mean?",
      senderName: "M Isa",
      senderPhone: "+6281234567890",
      isGroup: true,
      groupSubject: "Devs",
      quoted: {
        phone: "+628111111",
        text: "Deploying to production at 8 PM",
      },
    });

    expect(formatted).toBe(
      '[Replying to +628111111: "Deploying to production at 8 PM"]\n[From: M Isa (+6281234567890) in "Devs"]: what does this mean?'
    );
  });
});
