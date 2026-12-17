import { describe, it, expect, vi, beforeEach } from "vitest";
import { WhatsAppLink, createMemoryCacheStore } from "../src/whatsapp-link.js";
import { EchoTracker } from "../src/echo-tracker.js";
import { EventEmitter } from "events";
import pino from "pino";

describe("WhatsAppLink message handling", () => {
  let echoTracker: EchoTracker;
  let mockSocket: any;
  let events: EventEmitter;
  let receivedMessages: any[];

  beforeEach(() => {
    echoTracker = new EchoTracker(60_000);
    events = new EventEmitter();
    receivedMessages = [];

    mockSocket = {
      ev: events,
      user: { id: "1234567890:1@s.whatsapp.net" },
      sendMessage: vi.fn().mockResolvedValue({}),
      sendPresenceUpdate: vi.fn().mockResolvedValue({}),
      readMessages: vi.fn().mockResolvedValue(undefined),
      fetchMessageHistory: vi.fn().mockResolvedValue("hist-req-1"),
    };
  });

  it("drops outbound echoed messages tracked in EchoTracker", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: async (msg) => {
        receivedMessages.push(msg);
      },
    });

    link.attachSocketEvents(mockSocket);

    // Track a message ID
    echoTracker.track("sent-by-me-123");

    // Simulate incoming upsert with echoed message
    events.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: {
            remoteJid: "chat-1@s.whatsapp.net",
            id: "sent-by-me-123",
            fromMe: true,
          },
          message: {
            conversation: "Hello",
          },
        },
      ],
    });

    expect(receivedMessages).toHaveLength(0);
  });

  it("forwards legitimate non-echo messages to onMessage callback", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: async (msg) => {
        receivedMessages.push(msg);
      },
    });

    link.attachSocketEvents(mockSocket);

    events.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: {
            remoteJid: "chat-1@s.whatsapp.net",
            id: "other-msg-456",
            fromMe: false,
          },
          message: {
            conversation: "Hello from someone else",
          },
        },
      ],
    });

    expect(receivedMessages).toHaveLength(1);
    expect(receivedMessages[0].text).toBe("Hello from someone else");
    expect(receivedMessages[0].chatJid).toBe("chat-1@s.whatsapp.net");
  });

  it("sends message with tracked message ID so it won't echo back", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    const sentId = await link.sendMessage("chat-1@s.whatsapp.net", "Assistant reply");

    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "chat-1@s.whatsapp.net",
      { text: "Assistant reply", mentions: undefined },
      { messageId: sentId }
    );
    expect(echoTracker.isSelfEcho(sentId)).toBe(true);
  });

  it("automatically extracts @phone numbers and passes them to mentions array in sendMessage", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    const sentId = await link.sendMessage(
      "group-1@g.us",
      "Hello @6281234567890 and @1234567890 please check this out"
    );

    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "group-1@g.us",
      {
        text: "Hello @6281234567890 and @1234567890 please check this out",
        mentions: ["6281234567890@s.whatsapp.net", "1234567890@s.whatsapp.net"],
      },
      { messageId: sentId }
    );
  });

  it("resolves mentions to @lid when participant is known to be an @lid user", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    // Track an inbound message from an @lid user in the group
    events.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: {
            remoteJid: "group-1@g.us",
            participant: "82003911291129:1@lid",
            id: "msg-lid-1",
            fromMe: false,
          },
          message: { conversation: "Hello" },
        },
      ],
    });

    // Assistant sends message tagging the @lid user
    await link.sendMessage("group-1@g.us", "Calling @82003911291129 for help");

    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "group-1@g.us",
      {
        text: "Calling @82003911291129 for help",
        mentions: ["82003911291129@lid"],
      },
      expect.anything()
    );
  });

  it("fires onGroupUpdate callback on group-participants.update and groups.update events", () => {
    const onGroupUpdate = vi.fn();
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      onGroupUpdate,
    });

    link.attachSocketEvents(mockSocket);

    events.emit("group-participants.update", {
      id: "group-123@g.us",
      participants: ["user-new@s.whatsapp.net"],
      action: "add",
    });
    expect(onGroupUpdate).toHaveBeenCalledWith("group-123@g.us");

    events.emit("groups.update", [{ id: "group-456@g.us", subject: "New Name" }]);
    expect(onGroupUpdate).toHaveBeenCalledWith("group-456@g.us");
  });

  it("createMemoryCacheStore supports get, set, del, and flushAll", () => {
    const cache = createMemoryCacheStore();
    expect(cache.get("k1")).toBeUndefined();
    cache.set("k1", 42);
    expect(cache.get("k1")).toBe(42);
    cache.del("k1");
    expect(cache.get("k1")).toBeUndefined();
    cache.set("k2", "val2");
    cache.flushAll();
    expect(cache.get("k2")).toBeUndefined();
  });

  it("starts and stops QR HTTP server when qrHttpPort is provided", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      qrHttpPort: 18999,
    });

    // Verify stop shuts down HTTP server cleanly
    await link.stop();
  });

  it("sends image file via sendFile with image payload", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    // Create a temp file to send
    const tmpFile = "./test-auth-temp-img.png";
    await import("fs/promises").then((fs) => fs.writeFile(tmpFile, "png-bytes"));

    try {
      const msgId = await link.sendFile("chat-1@s.whatsapp.net", {
        filePath: tmpFile,
        caption: "Check this picture",
      });

      expect(mockSocket.sendMessage).toHaveBeenCalledWith(
        "chat-1@s.whatsapp.net",
        expect.objectContaining({
          image: expect.any(Buffer),
          caption: "Check this picture",
        }),
        { messageId: msgId }
      );
      expect(echoTracker.isSelfEcho(msgId)).toBe(true);
    } finally {
      await import("fs/promises").then((fs) => fs.unlink(tmpFile).catch(() => {}));
    }
  });

  it("sends document file via sendFile with document payload", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    const tmpFile = "./test-auth-temp-doc.pdf";
    await import("fs/promises").then((fs) => fs.writeFile(tmpFile, "pdf-bytes"));

    try {
      const msgId = await link.sendFile("chat-1@s.whatsapp.net", {
        filePath: tmpFile,
        caption: "Here is your report",
        fileName: "annual-report.pdf",
      });

      expect(mockSocket.sendMessage).toHaveBeenCalledWith(
        "chat-1@s.whatsapp.net",
        expect.objectContaining({
          document: expect.any(Buffer),
          fileName: "annual-report.pdf",
          mimetype: "application/pdf",
        }),
        { messageId: msgId }
      );
    } finally {
      await import("fs/promises").then((fs) => fs.unlink(tmpFile).catch(() => {}));
    }
  });

  it("edits an existing message using editMessage with target key payload", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    const targetKey = { remoteJid: "chat-1@s.whatsapp.net", id: "msg-orig-123", fromMe: true };
    const editId = await link.editMessage("chat-1@s.whatsapp.net", targetKey, "Updated progress text");

    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "chat-1@s.whatsapp.net",
      expect.objectContaining({
        text: "Updated progress text",
        edit: targetKey,
      }),
      { messageId: editId }
    );
    expect(echoTracker.isSelfEcho(editId)).toBe(true);
  });

  it("marks valid incoming messages as read via sock.readMessages", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    const dmKey = { remoteJid: "user-1@s.whatsapp.net", id: "msg-in-1", fromMe: false };
    await link.markAsRead(dmKey);

    expect(mockSocket.readMessages).toHaveBeenCalledTimes(1);
    expect(mockSocket.readMessages).toHaveBeenCalledWith([dmKey]);
  });

  it("filters out fromMe and invalid keys when calling markAsRead", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    const validGroupKey = {
      remoteJid: "group-1@g.us",
      id: "msg-in-2",
      participant: "111222333@lid",
      fromMe: false,
    };

    await link.markAsRead([
      { remoteJid: "user-1@s.whatsapp.net", id: "self-1", fromMe: true },
      { remoteJid: "user-1@s.whatsapp.net", fromMe: false },
      validGroupKey,
    ]);

    expect(mockSocket.readMessages).toHaveBeenCalledTimes(1);
    expect(mockSocket.readMessages).toHaveBeenCalledWith([validGroupKey]);

    mockSocket.readMessages.mockClear();
    await link.markAsRead({ remoteJid: "user-1@s.whatsapp.net", id: "self-2", fromMe: true });
    expect(mockSocket.readMessages).not.toHaveBeenCalled();
  });

  it("no-ops safely in markAsRead when disconnected or when readMessages fails", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    // Disconnected socket -> should not throw
    await expect(
      link.markAsRead({ remoteJid: "user-1@s.whatsapp.net", id: "msg-1", fromMe: false })
    ).resolves.toBeUndefined();

    // Rejecting socket -> should swallow non-fatally
    mockSocket.readMessages.mockRejectedValueOnce(new Error("network timeout"));
    link.attachSocketEvents(mockSocket);
    await expect(
      link.markAsRead({ remoteJid: "user-1@s.whatsapp.net", id: "msg-2", fromMe: false })
    ).resolves.toBeUndefined();
  });

  it("forwards upsert (notify/append) and messaging-history.set to onHistoryMessages and supports fetchMessageHistory", async () => {
    const historyBatches: any[] = [];
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      onHistoryMessages: (msgs) => {
        historyBatches.push(...msgs);
      },
    });

    link.attachSocketEvents(mockSocket);

    events.emit("messages.upsert", {
      type: "append",
      messages: [{ key: { remoteJid: "c1@s.whatsapp.net", id: "app-1", fromMe: true }, message: { conversation: "hi" } }],
    });
    events.emit("messaging-history.set", {
      chats: [],
      contacts: [],
      messages: [{ key: { remoteJid: "c1@s.whatsapp.net", id: "sync-1", fromMe: false }, message: { conversation: "old" } }],
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(historyBatches.map((m) => m.key.id)).toEqual(["app-1", "sync-1"]);

    const anchorKey = { remoteJid: "c1@s.whatsapp.net", id: "sync-1", fromMe: false };
    const reqId = await link.fetchMessageHistory(50, anchorKey, 1700000000000);
    expect(reqId).toBe("hist-req-1");
    expect(mockSocket.fetchMessageHistory).toHaveBeenCalledWith(50, anchorKey, 1700000000000);
  });

  it("marks non-extracted user media read when readAllMessages is true, skipping stories/fromMe/protocol", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      readAllMessages: true,
    });

    link.attachSocketEvents(mockSocket);

    const albumKey = { remoteJid: "chat-1@s.whatsapp.net", id: "alb-1", fromMe: false };
    const eventKey = { remoteJid: "group-1@g.us", participant: "111@s.whatsapp.net", id: "evt-1", fromMe: false };
    const storyKey = { remoteJid: "status@broadcast", id: "story-1", fromMe: false };
    const selfVideoKey = { remoteJid: "chat-1@s.whatsapp.net", id: "self-vid", fromMe: true };
    const protoKey = { remoteJid: "chat-1@s.whatsapp.net", id: "proto-1", fromMe: false };
    const skdmKey = { remoteJid: "group-1@g.us", id: "skdm-1", fromMe: false };

    events.emit("messages.upsert", {
      type: "notify",
      messages: [
        { key: albumKey, message: { albumMessage: { expectedImageCount: 3 } } },
        { key: eventKey, message: { eventMessage: { name: "Standup" } } },
        { key: storyKey, message: { videoMessage: { mimetype: "video/mp4" } } },
        { key: selfVideoKey, message: { videoMessage: { mimetype: "video/mp4" } } },
        { key: protoKey, message: { protocolMessage: { type: 0 } } },
        { key: skdmKey, message: { senderKeyDistributionMessage: { groupId: "group-1@g.us" } } },
      ],
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(mockSocket.readMessages).toHaveBeenCalledTimes(2);
    expect(mockSocket.readMessages).toHaveBeenNthCalledWith(1, [albumKey]);
    expect(mockSocket.readMessages).toHaveBeenNthCalledWith(2, [eventKey]);
  });

  it("does not mark non-extracted user media read when readAllMessages is false", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    events.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: "chat-1@s.whatsapp.net", id: "vid-ignored", fromMe: false },
          message: { videoMessage: { mimetype: "video/mp4" } },
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(mockSocket.readMessages).not.toHaveBeenCalled();
  });

  it("supports quoted replies on sendMessage/sendFile and emoji reactions via sendReaction", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });

    link.attachSocketEvents(mockSocket);

    const quotedMsg = {
      key: { remoteJid: "group-1@g.us", participant: "111@s.whatsapp.net", id: "q-orig-1", fromMe: false },
      message: { conversation: "hello" },
    };

    const replyId = await link.sendMessage("group-1@g.us", "Replying here", undefined, {
      quoted: quotedMsg,
    });
    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "group-1@g.us",
      { text: "Replying here", mentions: undefined },
      { messageId: replyId, quoted: quotedMsg }
    );

    const reactId = await link.sendReaction(
      "group-1@g.us",
      { id: "q-orig-1", fromMe: false },
      "👍"
    );
    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "group-1@g.us",
      {
        react: {
          text: "👍",
          key: { id: "q-orig-1", fromMe: false, remoteJid: "group-1@g.us" },
        },
      },
      { messageId: reactId }
    );
    expect(echoTracker.isSelfEcho(reactId)).toBe(true);

    const onPollCreated = vi.fn();
    const linkWithPollHook = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      onPollCreated,
    });
    linkWithPollHook.attachSocketEvents(mockSocket);

    const pollId = await linkWithPollHook.sendPoll("group-1@g.us", {
      question: "Best day?",
      values: ["Sat", "Sun"],
      selectableCount: 1,
      quoted: quotedMsg,
    });
    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "group-1@g.us",
      {
        poll: {
          name: "Best day?",
          values: ["Sat", "Sun"],
          selectableCount: 1,
          messageSecret: expect.any(Buffer),
        },
      },
      { messageId: pollId, quoted: quotedMsg }
    );
    expect(onPollCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        chatJid: "group-1@g.us",
        messageId: pollId,
        question: "Best day?",
        options: ["Sat", "Sun"],
        selectableCount: 1,
      })
    );
    expect(echoTracker.isSelfEcho(pollId)).toBe(true);
  });

  it("forwards messages.update events to onMessageUpdates callback", async () => {
    const capturedUpdates: any[] = [];
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      onMessageUpdates: (u) => {
        capturedUpdates.push(...u);
      },
    });

    link.attachSocketEvents(mockSocket);

    events.emit("messages.update", [
      {
        key: { remoteJid: "chat-1@s.whatsapp.net", id: "orig-1", fromMe: false },
        update: { message: null, messageStubType: 1 },
      },
    ]);

    await new Promise((r) => setTimeout(r, 10));
    expect(capturedUpdates).toHaveLength(1);
    expect(capturedUpdates[0].key.id).toBe("orig-1");
  });

  it("sends native location pins and contact cards via sendLocation and sendContact", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });
    link.attachSocketEvents(mockSocket);

    const locId = await link.sendLocation("chat-1@s.whatsapp.net", {
      latitude: -6.2,
      longitude: 106.8,
      name: "Hub",
      address: "Jakarta",
    });
    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "chat-1@s.whatsapp.net",
      {
        location: {
          degreesLatitude: -6.2,
          degreesLongitude: 106.8,
          name: "Hub",
          address: "Jakarta",
          url: undefined,
        },
      },
      { messageId: locId }
    );
    expect(echoTracker.isSelfEcho(locId)).toBe(true);

    const contactId = await link.sendContact("chat-1@s.whatsapp.net", {
      displayName: "Alice",
      contacts: [{ displayName: "Alice", vcard: "BEGIN:VCARD\nFN:Alice\nEND:VCARD" }],
    });
    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "chat-1@s.whatsapp.net",
      {
        contacts: {
          displayName: "Alice",
          contacts: [{ displayName: "Alice", vcard: "BEGIN:VCARD\nFN:Alice\nEND:VCARD" }],
        },
      },
      { messageId: contactId }
    );
    expect(echoTracker.isSelfEcho(contactId)).toBe(true);
  });

  it("forwards inbound messages.reaction events and skips self-echo reactions", async () => {
    const receivedReactions: any[] = [];
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      onReaction: (evt) => {
        receivedReactions.push(evt);
      },
    });
    link.attachSocketEvents(mockSocket);

    echoTracker.track("rx-self-1");

    events.emit("messages.reaction", [
      {
        key: { remoteJid: "group-1@g.us", id: "target-1", fromMe: false },
        reaction: {
          text: "👀",
          key: { remoteJid: "group-1@g.us", id: "rx-self-1", fromMe: true },
        },
      },
      {
        key: { remoteJid: "group-1@g.us", id: "target-2", fromMe: true },
        reaction: {
          text: "📌",
          key: {
            remoteJid: "group-1@g.us",
            participant: "628111@s.whatsapp.net",
            id: "rx-user-1",
            fromMe: false,
          },
        },
      },
    ]);

    await new Promise((r) => setTimeout(r, 10));
    expect(receivedReactions).toHaveLength(1);
    expect(receivedReactions[0]).toMatchObject({
      chatJid: "group-1@g.us",
      targetMessageId: "target-2",
      targetFromMe: true,
      reactorJid: "628111@s.whatsapp.net",
      emoji: "📌",
    });
  });

  it("transcodes and sends native Opus PTT voice notes when voiceNote is true", async () => {
    const transcodedOpus = Buffer.from("OggS-fake-opus-stream");
    const voiceTranscoder = vi.fn().mockResolvedValue(transcodedOpus);
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
      voiceTranscoder,
    });
    link.attachSocketEvents(mockSocket);

    const pttId = await link.sendFile("chat-1@s.whatsapp.net", {
      filePath: "/tmp/speech.wav",
      caption: "Ignored on PTT",
      voiceNote: true,
    });

    expect(voiceTranscoder).toHaveBeenCalledWith("/tmp/speech.wav");
    expect(mockSocket.sendMessage).toHaveBeenCalledWith(
      "chat-1@s.whatsapp.net",
      {
        audio: transcodedOpus,
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
      },
      { messageId: pttId }
    );
    expect(echoTracker.isSelfEcho(pttId)).toBe(true);
  });

  it("sends video files via sendFile with native video payload", async () => {
    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });
    link.attachSocketEvents(mockSocket);

    const tmpFile = "./test-auth-temp-vid.mp4";
    await import("fs/promises").then((fs) => fs.writeFile(tmpFile, "mp4-bytes"));

    try {
      const msgId = await link.sendFile("chat-1@s.whatsapp.net", {
        filePath: tmpFile,
        caption: "Demo recording",
      });

      expect(mockSocket.sendMessage).toHaveBeenCalledWith(
        "chat-1@s.whatsapp.net",
        expect.objectContaining({
          video: expect.any(Buffer),
          mimetype: "video/mp4",
          caption: "Demo recording",
        }),
        { messageId: msgId }
      );
      expect(echoTracker.isSelfEcho(msgId)).toBe(true);
    } finally {
      await import("fs/promises").then((fs) => fs.unlink(tmpFile).catch(() => {}));
    }
  });

  it("fetches normalized group metadata and registers participants in getGroupInfo", async () => {
    mockSocket.groupMetadata = vi.fn().mockResolvedValue({
      id: "group-meta@g.us",
      subject: "Product Team",
      desc: "Roadmap discussions",
      owner: "628111@s.whatsapp.net",
      participants: [
        { id: "628111@s.whatsapp.net", admin: "superadmin" },
        { id: "999888@lid", phoneNumber: "628222@s.whatsapp.net", admin: "admin" },
      ],
    });

    const link = new WhatsAppLink({
      authDir: "./test-auth",
      echoTracker,
      logger: pino({ level: "silent" }),
      onMessage: vi.fn(),
    });
    link.attachSocketEvents(mockSocket);

    expect(await link.getGroupInfo("dm@s.whatsapp.net")).toBeNull();

    const info = await link.getGroupInfo("group-meta@g.us");
    expect(info).toEqual({
      subject: "Product Team",
      description: "Roadmap discussions",
      owner: "628111@s.whatsapp.net",
      participants: [
        { id: "628111@s.whatsapp.net", phoneNumber: undefined, lid: undefined, admin: "superadmin" },
        { id: "999888@lid", phoneNumber: "628222@s.whatsapp.net", lid: undefined, admin: "admin" },
      ],
    });
  });
});
