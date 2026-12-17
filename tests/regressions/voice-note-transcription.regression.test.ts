import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { AsrEngine } from "../../src/asr-engine.js";
import { ChatHistoryBuffer } from "../../src/chat-history-buffer.js";
import { ChatHistoryStore } from "../../src/chat-history-store.js";
import { MediaManager } from "../../src/media-manager.js";
import { SessionGatekeeper } from "../../src/session-gatekeeper.js";
import { SessionRegistry } from "../../src/session-registry.js";
import {
  createInboundMessageHandler,
  createInboundReactionHandler,
} from "../../src/index.js";

describe("Voice-note & audio transcription pipeline", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;
  let historyStore: ChatHistoryStore;
  const logger = pino({ level: "silent" });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wapi-voice-reg-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    historyStore = new ChatHistoryStore(path.join(tmpDir, "wa-history.sqlite"));
  });

  afterEach(() => {
    historyStore.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeHarness(opts: {
    asrEnabled?: boolean;
    maxAudioSeconds?: number;
    groupWakeWords?: string[];
    transcribeFn?: (audioPath: string) => Promise<{
      text: string;
      language: string;
      languageProbability: number;
      durationSeconds: number;
      segments: Array<{ start: number; end: number; text: string }>;
    }>;
  }) {
    const asrEnabled = opts.asrEnabled ?? true;
    const asrEngine = new AsrEngine({
      enabled: asrEnabled,
      modelPath: tmpDir,
      maxAudioSeconds: opts.maxAudioSeconds ?? 600,
      port: 0,
      transcribeOverrideFn: asrEnabled
        ? async ({ audioPath }) =>
            opts.transcribeFn
              ? opts.transcribeFn(audioPath)
              : {
                  text: "Tolong cek jadwal meeting besok pagi",
                  language: "id",
                  languageProbability: 0.97,
                  durationSeconds: 4.2,
                  segments: [{ start: 0, end: 4.2, text: "Tolong cek jadwal meeting besok pagi" }],
                }
        : undefined,
    });

    const deliverMessage = vi.fn().mockResolvedValue(undefined);
    const agentManager: any = {
      deliverMessage,
      steerSession: vi.fn().mockResolvedValue(false),
      isSessionStreaming: vi.fn().mockReturnValue(false),
      sessionExistsOnDisk: vi.fn().mockReturnValue(true),
      disposeSession: vi.fn().mockResolvedValue(undefined),
      isActiveProgressMessage: vi.fn().mockReturnValue(false),
      stopSession: vi.fn().mockResolvedValue({ stopped: false }),
      getSessionDir: vi.fn((id: string) => path.join(tmpDir, "sessions", id)),
    };

    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const markAsRead = vi.fn().mockResolvedValue(undefined);
    const sendPresenceUpdate = vi.fn().mockResolvedValue(undefined);
    const waLink: any = {
      getBotUserJid: () => "628111000@s.whatsapp.net",
      getBotLid: () => "99999@lid",
      getBotJids: () => ["628111000@s.whatsapp.net", "99999@lid"],
      registerParticipants: vi.fn(),
      sendMessage,
      sendPresenceUpdate,
      markAsRead,
      sendReaction: vi.fn().mockResolvedValue(undefined),
    };

    const gatekeeper = new SessionGatekeeper({
      secretWord: "secret",
      registry,
      sessionExistsOnDisk: () => true,
      audioTranscriptionEnabled: asrEngine.isAvailable(),
    });

    const downloadFn = vi.fn().mockResolvedValue(Buffer.from("OggS-audio-bytes"));
    const mediaManager = new MediaManager({
      dataDir: tmpDir,
      maxAudioBytes: 5 * 1024 * 1024,
      downloadFn,
    });

    const chatHistoryBuffer = new ChatHistoryBuffer(15);
    const groupMetadataCache = new Map();

    const handler = createInboundMessageHandler({
      logger,
      registry,
      gatekeeper,
      agentManager,
      waLink,
      mediaManager,
      chatHistoryBuffer,
      chatHistoryStore: historyStore,
      groupMetadataCache,
      asrEngine,
      asrGroupWakeWords: opts.groupWakeWords,
    });

    const reactionHandler = createInboundReactionHandler({
      logger,
      registry,
      agentManager,
      chatHistoryStore: historyStore,
      waLink,
      groupMetadataCache,
    });

    const mockSock: any = {
      groupMetadata: vi.fn().mockResolvedValue({
        subject: "Team Chat",
        participants: [
          { id: "628111000@s.whatsapp.net" },
          { id: "628222000@s.whatsapp.net" },
          { id: "628333000@s.whatsapp.net" },
        ],
      }),
    };

    return {
      asrEngine,
      deliverMessage,
      sendMessage,
      markAsRead,
      downloadFn,
      chatHistoryBuffer,
      handler,
      reactionHandler,
      mockSock,
    };
  }

  it("transcribes DM voice note, updates history FTS index, delivers to agent, and supports retry reaction", async () => {
    const h = makeHarness({});
    const chatJid = "628222000@s.whatsapp.net";
    const session = registry.createSession("sess-dm-1", chatJid);

    const rawAudioMsg: any = {
      key: { remoteJid: chatJid, id: "vn-dm-1", fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      pushName: "Alice",
      message: {
        audioMessage: {
          mimetype: "audio/ogg; codecs=opus",
          seconds: 4,
          ptt: true,
        },
      },
    };
    historyStore.ingestRawMessages([rawAudioMsg], ["628111000@s.whatsapp.net"]);

    await h.handler(
      {
        chatJid,
        senderJid: chatJid,
        senderPhone: "+628222000",
        senderName: "Alice",
        fromMe: false,
        messageId: "vn-dm-1",
        text: "",
        kind: "audio",
        mentionedJids: [],
        rawMessage: rawAudioMsg,
        mediaInfo: { mimeType: "audio/ogg; codecs=opus", seconds: 4, isPtt: true },
      },
      h.mockSock
    );

    expect(h.deliverMessage).toHaveBeenCalledTimes(1);
    const [deliveredSid, , promptText] = h.deliverMessage.mock.calls[0];
    expect(deliveredSid).toBe(session.id);
    expect(promptText).toContain("Attached Audio (voice note, 4s, lang: id, file:");
    expect(promptText).toContain("Tolong cek jadwal meeting besok pagi");

    // Stored text & FTS5 search index should now find the spoken transcript
    const hits = historyStore.searchMessages({ chatJid, query: "jadwal" });
    expect(hits.length).toBe(1);
    expect(hits[0].mediaPath).toContain("vn-dm-1.ogg");

    // 🔁 retry shortcut on the audio message includes both file path and transcript
    await h.reactionHandler({
      chatJid,
      targetMessageId: "vn-dm-1",
      targetFromMe: false,
      reactorJid: chatJid,
      fromMe: false,
      emoji: "🔁",
      timestampMs: Date.now(),
      rawKey: rawAudioMsg.key,
    });
    expect(h.deliverMessage).toHaveBeenCalledTimes(2);
    expect(h.deliverMessage.mock.calls[1][2]).toContain("[Attached Audio: \"vn-dm-1.ogg\"");
    expect(h.deliverMessage.mock.calls[1][2]).toContain("Tolong cek jadwal meeting besok pagi");
  });

  it("handles silent voice notes and oversized durations gracefully without waking the LLM", async () => {
    const h = makeHarness({
      maxAudioSeconds: 30,
      transcribeFn: async () => ({
        text: "   ",
        language: "en",
        languageProbability: 0.9,
        durationSeconds: 3,
        segments: [],
      }),
    });
    const chatJid = "628222000@s.whatsapp.net";
    registry.createSession("sess-dm-limits", chatJid);

    await h.handler(
      {
        chatJid,
        senderJid: chatJid,
        fromMe: false,
        messageId: "vn-silent",
        text: "",
        kind: "audio",
        mentionedJids: [],
        rawMessage: {
          key: { remoteJid: chatJid, id: "vn-silent" },
          message: { audioMessage: { mimetype: "audio/ogg", seconds: 3, ptt: true } },
        },
        mediaInfo: { mimeType: "audio/ogg", seconds: 3, isPtt: true },
      },
      h.mockSock
    );

    expect(h.deliverMessage).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenCalledWith(
      chatJid,
      "I received your voice note, but didn't detect any speech in it."
    );
    expect(h.markAsRead).toHaveBeenCalledTimes(1);

    await h.handler(
      {
        chatJid,
        senderJid: chatJid,
        fromMe: false,
        messageId: "vn-too-long",
        text: "",
        kind: "audio",
        mentionedJids: [],
        rawMessage: {
          key: { remoteJid: chatJid, id: "vn-too-long" },
          message: { audioMessage: { mimetype: "audio/ogg", seconds: 90, ptt: true } },
        },
        mediaInfo: { mimeType: "audio/ogg", seconds: 90, isPtt: true },
      },
      h.mockSock
    );

    expect(h.deliverMessage).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenLastCalledWith(
      chatJid,
      expect.stringContaining("too long to transcribe")
    );
  });

  it("transcribes quoted voice notes in groups once and reuses the cached transcript on follow-up replies", async () => {
    const transcribeSpy = vi.fn().mockResolvedValue({
      text: "Please deploy staging tonight",
      language: "en",
      languageProbability: 0.99,
      durationSeconds: 5,
      segments: [{ start: 0, end: 5, text: "Please deploy staging tonight" }],
    });
    const h = makeHarness({ transcribeFn: transcribeSpy });
    const groupJid = "1203630001@g.us";
    registry.createSession("sess-grp-q", groupJid);

    const quotedAudioRaw: any = {
      key: { remoteJid: groupJid, id: "vn-q-1", fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { audioMessage: { mimetype: "audio/ogg", seconds: 5, ptt: true } },
    };
    historyStore.ingestRawMessages([quotedAudioRaw], ["628111000@s.whatsapp.net"]);

    // First reply quotes the voice note
    await h.handler(
      {
        chatJid: groupJid,
        senderJid: "628222000@s.whatsapp.net",
        fromMe: false,
        messageId: "reply-1",
        text: "@628111000 summarize this",
        kind: "text",
        mentionedJids: ["628111000@s.whatsapp.net"],
        quoted: {
          stanzaId: "vn-q-1",
          participant: "628333000@s.whatsapp.net",
          text: "[Audio]",
          rawMessage: quotedAudioRaw,
        },
        rawMessage: { key: { remoteJid: groupJid, id: "reply-1" }, message: { conversation: "hi" } },
      },
      h.mockSock
    );

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    expect(h.downloadFn).toHaveBeenCalledTimes(1);
    expect(h.deliverMessage).toHaveBeenCalledTimes(1);
    expect(h.deliverMessage.mock.calls[0][2]).toContain("Please deploy staging tonight");

    // Second reply quotes the same voice note -> reuses cached transcript without re-downloading/transcribing
    await h.handler(
      {
        chatJid: groupJid,
        senderJid: "628333000@s.whatsapp.net",
        fromMe: false,
        messageId: "reply-2",
        text: "@628111000 translate to Indonesian",
        kind: "text",
        mentionedJids: ["628111000@s.whatsapp.net"],
        quoted: {
          stanzaId: "vn-q-1",
          participant: "628333000@s.whatsapp.net",
          text: "[Audio]",
          rawMessage: quotedAudioRaw,
        },
        rawMessage: { key: { remoteJid: groupJid, id: "reply-2" }, message: { conversation: "hi" } },
      },
      h.mockSock
    );

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    expect(h.downloadFn).toHaveBeenCalledTimes(1);
    expect(h.deliverMessage).toHaveBeenCalledTimes(2);
    expect(h.deliverMessage.mock.calls[1][2]).toContain("Please deploy staging tonight");
  });

  it("triggers unaddressed group voice notes only when a configured wake word matches, without double transcribing", async () => {
    let callIdx = 0;
    const transcribeSpy = vi.fn().mockImplementation(async () => {
      callIdx += 1;
      return {
        text: callIdx === 1 ? "Just chatting about lunch today" : "Hey Jarvis, summarize the sprint!",
        language: "en",
        languageProbability: 0.95,
        durationSeconds: 3,
        segments: [],
      };
    });

    const h = makeHarness({
      groupWakeWords: ["hey jarvis"],
      transcribeFn: transcribeSpy,
    });
    const groupJid = "1203630002@g.us";
    registry.createSession("sess-grp-wake", groupJid);

    // 1. No wake word -> stays unaddressed, goes to ambient buffer
    await h.handler(
      {
        chatJid: groupJid,
        senderJid: "628222000@s.whatsapp.net",
        senderName: "Bob",
        fromMe: false,
        messageId: "vn-grp-miss",
        text: "",
        kind: "audio",
        mentionedJids: [],
        rawMessage: {
          key: { remoteJid: groupJid, id: "vn-grp-miss" },
          message: { audioMessage: { mimetype: "audio/ogg", seconds: 3, ptt: true } },
        },
      },
      h.mockSock
    );
    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    expect(h.deliverMessage).not.toHaveBeenCalled();

    // 2. Contains wake word -> addressed & delivered WITHOUT calling transcribe a second time
    await h.handler(
      {
        chatJid: groupJid,
        senderJid: "628222000@s.whatsapp.net",
        senderName: "Bob",
        fromMe: false,
        messageId: "vn-grp-hit",
        text: "",
        kind: "audio",
        mentionedJids: [],
        rawMessage: {
          key: { remoteJid: groupJid, id: "vn-grp-hit" },
          message: { audioMessage: { mimetype: "audio/ogg", seconds: 3, ptt: true } },
        },
      },
      h.mockSock
    );
    expect(transcribeSpy).toHaveBeenCalledTimes(2); // 1 per voice note, zero double-transcription
    expect(h.deliverMessage).toHaveBeenCalledTimes(1);
    expect(h.deliverMessage.mock.calls[0][2]).toContain("Hey Jarvis, summarize the sprint!");
    expect(h.deliverMessage.mock.calls[0][2]).toContain("Just chatting about lunch today");
  });
});
