import pino from "pino";
import path from "path";
import fs from "fs/promises";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import fsSync from "fs";
import { isJidGroup, WAMessageStubType } from "@whiskeysockets/baileys";
import { loadConfig } from "./config.js";
import { EchoTracker } from "./echo-tracker.js";
import { detectMimeType, WhatsAppLink, type InboundReactionEvent } from "./whatsapp-link.js";
import { initModelRuntime } from "./model-runtime.js";
import { SessionRegistry } from "./session-registry.js";
import { SessionGatekeeper } from "./session-gatekeeper.js";
import { AgentSessionManager, type ImageContent } from "./agent-session-manager.js";
import {
  SchedulerEngine,
  formatSchedulesList,
  formatScheduleRunsLog,
} from "./scheduler-engine.js";
import { MediaManager, type SavedAudio } from "./media-manager.js";
import { AsrEngine, type AsrTranscriptionResult } from "./asr-engine.js";
import { isMessageAddressed } from "./addressing-gate.js";
import {
  extractMessageText,
  formatUserPromptWithAttribution,
  unwrapMessageContent,
  type ExtractedMessage,
} from "./message-extractor.js";
import { ChatHistoryBuffer } from "./chat-history-buffer.js";
import { ChatHistoryStore, normalizeMessageTimestampMs } from "./chat-history-store.js";
import { MessageDebouncer } from "./message-debouncer.js";
import { HookEngine } from "./hook-engine.js";
import { chunkMessage } from "./message-chunker.js";

export function applyWhatsAppMessageUpdates(
  updates: any[],
  store: Pick<ChatHistoryStore, "applyMessageEdit" | "applyMessageRevoke">
): void {
  if (!Array.isArray(updates)) return;
  for (const item of updates) {
    const chatJid = item?.key?.remoteJid;
    const msgId = item?.key?.id;
    const update = item?.update;
    if (!chatJid || !msgId || !update) continue;

    if (update.messageStubType === WAMessageStubType.REVOKE || update.message === null) {
      store.applyMessageRevoke(chatJid, msgId);
      continue;
    }

    const editedInner = update.message?.editedMessage?.message;
    if (editedInner) {
      const editedText = extractMessageText({ message: editedInner } as any);
      if (editedText) {
        const editedAtMs = update.messageTimestamp
          ? normalizeMessageTimestampMs(update.messageTimestamp)
          : Date.now();
        store.applyMessageEdit(chatJid, msgId, editedText, editedAtMs);
      }
    }
  }
}

const TURN_ERROR_NOTICE =
  "⚠️ Sorry, I ran into an error while processing your request. Please try again in a moment (or check `/session`).";

async function notifyActiveChatOfTurnError(
  registry: Pick<SessionRegistry, "findActiveByChatJid">,
  waLink: { sendMessage?: (chatJid: string, text: string) => Promise<any> },
  chatJid: string,
  sessionId: string
): Promise<void> {
  if (typeof waLink.sendMessage !== "function") return;
  const current = registry.findActiveByChatJid(chatJid);
  if (!current || current.id !== sessionId) {
    return;
  }
  await waLink.sendMessage(chatJid, TURN_ERROR_NOTICE).catch(() => {});
}

export interface InboundReactionHandlerDeps {
  logger: pino.Logger;
  registry: Pick<SessionRegistry, "findActiveByChatJid">;
  agentManager: Pick<
    AgentSessionManager,
    "isActiveProgressMessage" | "stopSession" | "getSessionDir" | "deliverMessage"
  >;
  chatHistoryStore: Pick<ChatHistoryStore, "recordReaction" | "getMessageById">;
  waLink: Partial<Pick<WhatsAppLink, "sendMessage" | "sendReaction">> & Pick<WhatsAppLink, "sendPresenceUpdate">;
  debouncer?: Pick<MessageDebouncer, "cancelSession">;
  groupMetadataCache?: Map<string, GroupMetadataCacheEntry>;
}

function saveMessageBookmark(
  sessionDir: string,
  stored: {
    messageId: string;
    senderName: string | null;
    senderPhone: string | null;
    senderLid: string | null;
    text: string;
    mediaPath: string | null;
  }
): void {
  fsSync.mkdirSync(sessionDir, { recursive: true });
  const dbPath = path.join(sessionDir, "storage.sqlite");
  const db = new Database(dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS bookmarks (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL,
        sender     TEXT,
        body       TEXT NOT NULL,
        media_path TEXT
      );
    `);
    const sender =
      stored.senderName ||
      stored.senderPhone ||
      (stored.senderLid ? `@${stored.senderLid}` : null);
    db.prepare(
      `INSERT INTO bookmarks (message_id, created_at, sender, body, media_path)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         sender = COALESCE(excluded.sender, bookmarks.sender),
         body = excluded.body,
         media_path = COALESCE(excluded.media_path, bookmarks.media_path)`
    ).run(
      stored.messageId,
      new Date().toISOString(),
      sender,
      stored.text,
      stored.mediaPath ?? null
    );
  } finally {
    db.close();
  }
}

/**
 * Handles inbound WhatsApp emoji reactions: records reaction counts in history storage
 * and runs reaction shortcuts (❌/🛑 stop, 📌 bookmark, 🔁 retry) in active sessions only.
 */
export function createInboundReactionHandler(deps: InboundReactionHandlerDeps) {
  const { logger, registry, agentManager, chatHistoryStore, waLink, debouncer, groupMetadataCache } = deps;

  return async (event: InboundReactionEvent): Promise<void> => {
    chatHistoryStore.recordReaction(
      event.chatJid,
      event.targetMessageId,
      event.reactorJid,
      event.emoji,
      event.timestampMs
    );

    if (!event.emoji) {
      return;
    }

    const activeSession = registry.findActiveByChatJid(event.chatJid);
    if (!activeSession) {
      return;
    }

    // 1. ❌ or 🛑 on active progress bubble -> abort active turn without pausing session
    if (
      (event.emoji === "❌" || event.emoji === "🛑") &&
      agentManager.isActiveProgressMessage(activeSession.id, event.targetMessageId)
    ) {
      debouncer?.cancelSession(activeSession.id);
      const { stopped } = await agentManager.stopSession(activeSession.id);
      if (stopped && typeof waLink.sendMessage === "function") {
        await waLink
          .sendMessage(event.chatJid, "🛑 Stopped the active turn via reaction shortcut.")
          .catch(() => {});
      }
      return;
    }

    // 2. 📌 on any archived message -> bookmark into session storage.sqlite
    if (event.emoji === "📌") {
      const stored = chatHistoryStore.getMessageById(event.chatJid, event.targetMessageId);
      if (!stored || stored.isDeleted) return;

      try {
        saveMessageBookmark(agentManager.getSessionDir(activeSession.id), stored);
        if (typeof waLink.sendReaction === "function") {
          await waLink.sendReaction(event.chatJid, stored.rawKey ?? event.rawKey, "✅").catch(() => {});
        }
      } catch (err) {
        logger.error({ err, sessionId: activeSession.id }, "Failed to bookmark message from reaction");
      }
      return;
    }

    // 3. 🔁 on a user message -> retry/re-deliver prompt to the agent
    if (event.emoji === "🔁") {
      const stored = chatHistoryStore.getMessageById(event.chatJid, event.targetMessageId);
      if (!stored || stored.fromMe || stored.isDeleted || !stored.text.trim()) {
        return;
      }
      const isGroup = Boolean(isJidGroup(event.chatJid));
      const cachedMeta = isGroup ? groupMetadataCache?.get(event.chatJid) : undefined;
      const freshMeta = cachedMeta && cachedMeta.expiresAt > Date.now() ? cachedMeta : undefined;

      let retryText = stored.text;
      let retryImages: ImageContent[] | undefined;

      if (stored.mediaPath) {
        const fileName = path.basename(stored.mediaPath);
        if (stored.kind === "image") {
          try {
            const buf = await fs.readFile(stored.mediaPath);
            retryImages = [
              {
                type: "image",
                data: buf.toString("base64"),
                mimeType: detectMimeType(stored.mediaPath),
              },
            ];
            const notice = `[Attached Image: "${fileName}" saved at "${stored.mediaPath}"]`;
            retryText =
              stored.text && stored.text !== "[Image]" && stored.text !== "[User sent an image]"
                ? `${notice}\n${stored.text}`
                : notice;
          } catch {
            retryText = `[Attached Image: "${fileName}" saved at "${stored.mediaPath}"]\n${stored.text}`;
          }
        } else if (stored.kind === "video") {
          const framesDir = path.join(
            path.dirname(stored.mediaPath),
            `${path.parse(stored.mediaPath).name}-frames`
          );
          try {
            const frameEntries = (await fs.readdir(framesDir))
              .filter((f) => /^frame-\d+\.jpg$/i.test(f))
              .sort()
              .slice(0, 4);
            const loadedFrames: ImageContent[] = [];
            for (const f of frameEntries) {
              const fBuf = await fs.readFile(path.join(framesDir, f));
              loadedFrames.push({
                type: "image",
                data: fBuf.toString("base64"),
                mimeType: "image/jpeg",
              });
            }
            if (loadedFrames.length > 0) {
              retryImages = loadedFrames;
            }
          } catch {
            // companion frames optional / pruned
          }
          const notice = `[Attached Video: "${fileName}" saved at "${stored.mediaPath}"]`;
          retryText =
            stored.text && stored.text !== "[Video]" ? `${notice}\n${stored.text}` : notice;
        } else if (stored.kind === "document") {
          const notice = `[Attached Document: "${fileName}" saved at "${stored.mediaPath}"]`;
          retryText = `${notice}\n${stored.text}`;
        } else if (stored.kind === "audio") {
          const notice = `[Attached Audio: "${fileName}" saved at "${stored.mediaPath}"]`;
          retryText = `${notice}\n${stored.text}`;
        }
      }

      const retryPrompt = formatUserPromptWithAttribution({
        text: retryText,
        senderName: stored.senderName ?? undefined,
        senderPhone: stored.senderPhone ?? undefined,
        senderLid: stored.senderLid ?? undefined,
        isGroup,
        groupSubject: freshMeta?.subject,
        messageId: stored.messageId,
        quoted: stored.quotedText
          ? {
              participant: stored.quotedAuthor ?? undefined,
              text: stored.quotedText,
            }
          : undefined,
      });

      const preambleInfo = freshMeta
        ? {
            isGroup,
            groupSubject: freshMeta.subject,
            groupDescription: freshMeta.description,
            groupAdmins: freshMeta.admins,
            participantCount: freshMeta.count,
          }
        : { isGroup };

      try {
        await agentManager.deliverMessage(
          activeSession.id,
          event.chatJid,
          retryPrompt,
          waLink as any,
          retryImages,
          preambleInfo,
          stored.rawKey,
          { skipMarkAsRead: true }
        );
      } catch (err) {
        logger.error({ err, sessionId: activeSession.id }, "Error retrying message via reaction shortcut");
        await notifyActiveChatOfTurnError(registry, waLink, event.chatJid, activeSession.id);
      }
    }
  };
}

export interface GroupMetadataCacheEntry {
  count: number;
  subject?: string;
  description?: string;
  admins?: string[];
  expiresAt: number;
}

export interface InboundMessageHandlerDeps {
  logger: pino.Logger;
  registry: SessionRegistry;
  gatekeeper: SessionGatekeeper;
  agentManager: AgentSessionManager;
  waLink: Pick<
    WhatsAppLink,
    | "getBotUserJid"
    | "getBotLid"
    | "getBotJids"
    | "registerParticipants"
    | "sendMessage"
    | "sendPresenceUpdate"
    | "markAsRead"
  >;
  mediaManager: Pick<MediaManager, "downloadAndSaveImage" | "downloadAndSaveDocument"> &
    Partial<Pick<MediaManager, "downloadAndProcessVideo" | "downloadAndSaveAudio">>;
  chatHistoryBuffer: ChatHistoryBuffer;
  chatHistoryStore?: Pick<ChatHistoryStore, "attachMediaPath"> &
    Partial<Pick<ChatHistoryStore, "updateMessageText" | "getMessageById">>;
  groupMetadataCache: Map<string, GroupMetadataCacheEntry>;
  debounceEnabled?: boolean;
  debounceMs?: number;
  debouncer?: MessageDebouncer;
  readAllMessages?: boolean;
  asrEngine?: Pick<AsrEngine, "isAvailable" | "transcribe" | "getMaxAudioSeconds">;
  asrGroupWakeWords?: string[];
}

export function matchesWakeWord(transcriptText: string, wakeWords: string[]): boolean {
  if (!transcriptText || wakeWords.length === 0) return false;
  const norm = transcriptText
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return false;
  const padded = ` ${norm} `;
  return wakeWords.some((raw) => {
    const w = raw
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    return w.length > 0 && padded.includes(` ${w} `);
  });
}

function formatAudioTranscriptNotice(
  kindLabel: "Attached" | "Quoted",
  saved: SavedAudio,
  transcript: AsrTranscriptionResult
): string {
  const typeLabel = saved.isPtt ? "voice note" : "audio";
  const rawDur = transcript.durationSeconds > 0 ? transcript.durationSeconds : saved.durationSeconds ?? 0;
  const durPart = rawDur > 0 ? `${Math.round(rawDur)}s, ` : "";
  const langPart = transcript.language ? `lang: ${transcript.language}, ` : "";
  const spoken = transcript.text.trim() || "(no speech detected)";
  return `[${kindLabel} Audio (${typeLabel}, ${durPart}${langPart}file: "${saved.fileName}" saved at "${saved.filePath}"): "${spoken}"]`;
}

/**
 * Creates the inbound WhatsApp message router enforcing addressing, gatekeeping,
 * context enrichment, and read-receipt emission only for messages the bot/agent reads.
 */
export function createInboundMessageHandler(deps: InboundMessageHandlerDeps) {
  const {
    logger,
    registry,
    gatekeeper,
    agentManager,
    waLink,
    mediaManager,
    chatHistoryBuffer,
    chatHistoryStore,
    groupMetadataCache,
    readAllMessages = false,
    asrEngine,
    asrGroupWakeWords = [],
  } = deps;

  const activeDebouncer =
    deps.debouncer ??
    (deps.debounceEnabled && (deps.debounceMs ?? 2000) > 0
      ? new MessageDebouncer({
          debounceMs: deps.debounceMs ?? 2000,
          onFlush: async (batch) => {
            await agentManager.deliverMessage(
              batch.sessionId,
              batch.chatJid,
              batch.combinedPrompt,
              waLink as any,
              batch.images,
              batch.preambleInfo,
              batch.messageKeys,
              { skipMarkAsRead: readAllMessages }
            );
          },
          onError: async (err, sessionId, chatJid) => {
            logger.error({ err, sessionId }, "Error delivering coalesced messages to agent");
            if (chatJid) {
              await notifyActiveChatOfTurnError(registry, waLink, chatJid, sessionId);
            }
          },
        })
      : undefined);

  return async (msg: ExtractedMessage, sock: any): Promise<void> => {
    const rawKey = msg.rawMessage?.key;
    if (
      readAllMessages &&
      rawKey &&
      !msg.fromMe &&
      msg.chatJid !== "status@broadcast"
    ) {
      await waLink.markAsRead(rawKey);
    }

    const isGroup = Boolean(isJidGroup(msg.chatJid));
    let participantCount = 2;
    let groupSubject: string | undefined;
    let groupDescription: string | undefined;
    let groupAdmins: string[] | undefined;

    if (isGroup) {
      const cached = groupMetadataCache.get(msg.chatJid);
      const now = Date.now();
      if (cached && cached.expiresAt > now) {
        participantCount = cached.count;
        groupSubject = cached.subject;
        groupDescription = cached.description;
        groupAdmins = cached.admins;
      } else {
        try {
          const meta = await sock.groupMetadata(msg.chatJid);
          participantCount = meta.participants?.length ?? 3;
          groupSubject = meta.subject;
          groupDescription = meta.desc ? meta.desc.toString() : undefined;
          groupAdmins = meta.participants
            ?.filter((p: any) => p.admin)
            ?.map((p: any) => p.id.split("@")[0].split(":")[0])
            ?.map((pn: string) => `+${pn}`);
          if (Array.isArray(meta.participants)) {
            const participantIds = meta.participants
              .flatMap((p: any) => [p?.id, p?.lid, p?.phoneNumber])
              .filter((v: any): v is string => typeof v === "string" && v.length > 0);
            waLink.registerParticipants(msg.chatJid, participantIds);
          }
          groupMetadataCache.set(msg.chatJid, {
            count: participantCount,
            subject: groupSubject,
            description: groupDescription,
            admins: groupAdmins,
            expiresAt: now + 300_000,
          });
        } catch (err) {
          logger.debug({ err, chatJid: msg.chatJid }, "Could not fetch group metadata; defaulting count to 3");
          participantCount = 3;
        }
      }
    }

    const isInitAttempt = /^(?:@\S+\s+)?\/init-session\b/i.test(msg.text.trim());
    let addressed =
      isInitAttempt ||
      isMessageAddressed({
        chatJid: msg.chatJid,
        isGroup,
        participantCount,
        mentionedJids: msg.mentionedJids,
        quotedParticipant: msg.quoted?.participant,
        botJid: waLink.getBotUserJid(),
        botLid: waLink.getBotLid(),
        botJids: waLink.getBotJids(),
        text: msg.text,
      });

    let preTranscribedAudio: { saved: SavedAudio; transcript: AsrTranscriptionResult } | undefined;
    if (
      !addressed &&
      isGroup &&
      msg.kind === "audio" &&
      msg.rawMessage &&
      asrEngine?.isAvailable() &&
      asrGroupWakeWords.length > 0 &&
      mediaManager.downloadAndSaveAudio
    ) {
      const activeGroupSession = registry.findActiveByChatJid(msg.chatJid);
      if (activeGroupSession) {
        try {
          const maxAudioSec = asrEngine.getMaxAudioSeconds?.() ?? 600;
          const saved = await mediaManager.downloadAndSaveAudio(
            activeGroupSession.id,
            msg.rawMessage,
            sock
          );
          if (msg.messageId) {
            chatHistoryStore?.attachMediaPath(msg.chatJid, msg.messageId, saved.filePath);
          }
          if (saved.durationSeconds === undefined || saved.durationSeconds <= maxAudioSec) {
            const transcript = await asrEngine.transcribe({ audioPath: saved.filePath });
            if (transcript.durationSeconds <= maxAudioSec) {
              preTranscribedAudio = { saved, transcript };
              const spoken = transcript.text.trim();
              if (msg.messageId) {
                chatHistoryStore?.updateMessageText?.(
                  msg.chatJid,
                  msg.messageId,
                  spoken ? `[Voice note: ${spoken}]` : "[Voice note: no speech detected]"
                );
              }
              if (spoken && matchesWakeWord(spoken, asrGroupWakeWords)) {
                addressed = true;
              }
            }
          }
        } catch (err) {
          logger.debug({ err, chatJid: msg.chatJid }, "Could not pre-transcribe group voice note for wake words");
        }
      }
    }

    if (!addressed) {
      const ambientText =
        msg.text.trim() ||
        (msg.kind === "image"
          ? "[Image]"
          : msg.kind === "video"
          ? "[Video]"
          : msg.kind === "audio"
          ? preTranscribedAudio?.transcript.text.trim()
            ? `[Voice note: "${preTranscribedAudio.transcript.text.trim()}"]`
            : "[Voice note / Audio]"
          : "");
      if (isGroup && registry.findActiveByChatJid(msg.chatJid) && ambientText) {
        let replyTo: { author?: string; text?: string } | undefined;
        if (msg.quoted) {
          replyTo = {
            author: msg.quoted.phone || (msg.quoted.lid ? `@${msg.quoted.lid}` : msg.quoted.participant),
            text: msg.quoted.text,
          };
        }
        chatHistoryBuffer.push(msg.chatJid, {
          senderName: msg.senderName,
          senderPhone: msg.senderPhone,
          senderLid: msg.senderLid,
          text: ambientText,
          replyTo,
        });
      }
      logger.debug({ chat: msg.chatJid }, "Message not addressed to assistant; dropped");
      return;
    }

    const decision = await gatekeeper.handleMessage({
      chatJid: msg.chatJid,
      senderJid: msg.senderJid,
      text: msg.text,
      kind: msg.kind,
      rawMessage: msg.rawMessage,
      mediaInfo: msg.mediaInfo,
    });

    if (decision.type === "drop") {
      logger.debug({ chat: msg.chatJid }, "Gatekeeper dropped message");
      return;
    }

    const messageKey = rawKey;

    if (decision.type === "reply") {
      if (!readAllMessages && messageKey) {
        await waLink.markAsRead(messageKey);
      }
      if (!registry.findActiveByChatJid(msg.chatJid)) {
        activeDebouncer?.cancelByChatJid(msg.chatJid);
        chatHistoryBuffer.clear(msg.chatJid);
      }
      const chunks = chunkMessage(decision.text, 4000);
      for (const chunk of chunks) {
        await waLink.sendMessage(msg.chatJid, chunk);
      }
      return;
    }

    if (decision.type === "steer") {
      if (
        activeDebouncer &&
        activeDebouncer.hasPending(decision.sessionId) &&
        !agentManager.isSessionStreaming(decision.sessionId)
      ) {
        const ambientContext = isGroup ? chatHistoryBuffer.flushFormattedContext(msg.chatJid) : undefined;
        const attributedSteer = formatUserPromptWithAttribution({
          text: decision.text,
          senderName: msg.senderName,
          senderPhone: msg.senderPhone,
          senderLid: msg.senderLid,
          isGroup,
          groupSubject,
          messageId: msg.messageId || undefined,
          quoted: msg.quoted,
          ambientContext,
        });
        activeDebouncer.enqueue(decision.sessionId, msg.chatJid, {
          attributedPrompt: attributedSteer,
          preambleInfo: { isGroup, groupSubject, groupDescription, groupAdmins, participantCount },
          messageKey,
        });
        return;
      }

      try {
        const steered = await agentManager.steerSession(
          decision.sessionId,
          msg.chatJid,
          decision.text,
          waLink as any,
          messageKey,
          { skipMarkAsRead: readAllMessages }
        );
        if (steered) {
          await waLink.sendMessage(msg.chatJid, `Steering active turn: "${decision.text}"`);
        }
      } catch (err) {
        logger.error({ err, sessionId: decision.sessionId }, "Error steering agent session");
      }
      return;
    }

    if (decision.type === "forward") {
      // Reserve an ordered slot and flush ambient context immediately on arrival so async
      // media downloads cannot reorder messages or let trailing text flush prematurely.
      const slot = activeDebouncer ? activeDebouncer.reserve(decision.sessionId, msg.chatJid) : undefined;
      const ambientContext = isGroup ? chatHistoryBuffer.flushFormattedContext(msg.chatJid) : undefined;

      try {
        let images: ImageContent[] | undefined;
        let promptText = decision.text;

        if (decision.kind === "audio" && decision.rawMessage) {
          if (!mediaManager.downloadAndSaveAudio || !asrEngine || !asrEngine.isAvailable()) {
            slot?.abort();
            if (!readAllMessages && messageKey) {
              await waLink.markAsRead(messageKey);
            }
            await waLink.sendMessage(
              msg.chatJid,
              "Offline audio transcription is currently unavailable in this environment."
            );
            return;
          }

          try {
            const maxAudioSec = asrEngine.getMaxAudioSeconds?.() ?? 600;
            const saved =
              preTranscribedAudio?.saved ??
              (await mediaManager.downloadAndSaveAudio(decision.sessionId, decision.rawMessage, sock));

            if (msg.messageId && !preTranscribedAudio) {
              chatHistoryStore?.attachMediaPath(msg.chatJid, msg.messageId, saved.filePath);
            }

            if (saved.durationSeconds !== undefined && saved.durationSeconds > maxAudioSec) {
              slot?.abort();
              if (!readAllMessages && messageKey) {
                await waLink.markAsRead(messageKey);
              }
              await waLink.sendMessage(
                msg.chatJid,
                `Sorry, that audio clip is too long to transcribe (${Math.round(saved.durationSeconds)}s > ${maxAudioSec}s max).`
              );
              return;
            }

            const transcript =
              preTranscribedAudio?.transcript ??
              (await asrEngine.transcribe({ audioPath: saved.filePath }));

            if (transcript.durationSeconds > maxAudioSec) {
              slot?.abort();
              if (!readAllMessages && messageKey) {
                await waLink.markAsRead(messageKey);
              }
              await waLink.sendMessage(
                msg.chatJid,
                `Sorry, that audio clip is too long to transcribe (${Math.round(transcript.durationSeconds)}s > ${maxAudioSec}s max).`
              );
              return;
            }

            const spoken = transcript.text.trim();
            if (!spoken) {
              if (msg.messageId && !preTranscribedAudio) {
                chatHistoryStore?.updateMessageText?.(
                  msg.chatJid,
                  msg.messageId,
                  "[Voice note: no speech detected]"
                );
              }
              slot?.abort();
              if (!readAllMessages && messageKey) {
                await waLink.markAsRead(messageKey);
              }
              await waLink.sendMessage(
                msg.chatJid,
                "I received your voice note, but didn't detect any speech in it."
              );
              return;
            }

            if (msg.messageId && !preTranscribedAudio) {
              chatHistoryStore?.updateMessageText?.(
                msg.chatJid,
                msg.messageId,
                `[Voice note: ${spoken}]`
              );
            }

            const audioNotice = formatAudioTranscriptNotice("Attached", saved, transcript);
            promptText = promptText ? `${audioNotice}\n${promptText}` : audioNotice;
          } catch (mediaErr: any) {
            slot?.abort();
            logger.error({ err: mediaErr, sessionId: decision.sessionId }, "Failed to process audio message");
            if (!readAllMessages && messageKey) {
              await waLink.markAsRead(messageKey);
            }
            const tooLarge = /exceeds maximum allowed size|exceeds max size/i.test(
              String(mediaErr?.message || "")
            );
            await waLink.sendMessage(
              msg.chatJid,
              tooLarge
                ? "Sorry, that audio file is too large to process."
                : "Failed to transcribe audio. Please try sending it again or send a text message."
            );
            return;
          }
        }

        if (decision.kind === "image" && decision.rawMessage) {
          try {
            const saved = await mediaManager.downloadAndSaveImage(
              decision.sessionId,
              decision.rawMessage,
              sock
            );
            if (msg.messageId) {
              chatHistoryStore?.attachMediaPath(msg.chatJid, msg.messageId, saved.filePath);
            }
            images = [
              {
                type: "image",
                data: saved.base64Data,
                mimeType: saved.mimeType,
              },
            ];
            const imgNotice = `[Attached Image: "${saved.fileName}" saved at "${saved.filePath}"]`;
            promptText = promptText && promptText !== "[User sent an image]"
              ? `${imgNotice}\n${promptText}`
              : imgNotice;
          } catch (mediaErr) {
            slot?.abort();
            logger.error({ err: mediaErr, sessionId: decision.sessionId }, "Failed to download image message");
            if (!readAllMessages && messageKey) {
              await waLink.markAsRead(messageKey);
            }
            await waLink.sendMessage(msg.chatJid, "Failed to download image. Please try sending it again.");
            return;
          }
        }

        if (decision.kind === "video" && decision.rawMessage && mediaManager.downloadAndProcessVideo) {
          try {
            const saved = await mediaManager.downloadAndProcessVideo(
              decision.sessionId,
              decision.rawMessage,
              sock
            );
            if (msg.messageId) {
              chatHistoryStore?.attachMediaPath(msg.chatJid, msg.messageId, saved.filePath);
            }
            if (saved.frames.length > 0) {
              images = saved.frames.map((f) => ({
                type: "image",
                data: f.base64Data,
                mimeType: f.mimeType,
              }));
            }
            const sizeKb = Math.round(saved.sizeBytes / 1024);
            const durPart = saved.durationSeconds ? `${saved.durationSeconds}s, ` : "";
            const vidNotice = `[Attached Video: "${saved.fileName}" saved at "${saved.filePath}" (${durPart}${sizeKb} KB, ${saved.frames.length} keyframe(s) attached)]`;
            promptText = promptText ? `${vidNotice}\n${promptText}` : vidNotice;
          } catch (mediaErr: any) {
            slot?.abort();
            logger.error({ err: mediaErr, sessionId: decision.sessionId }, "Failed to process video message");
            if (!readAllMessages && messageKey) {
              await waLink.markAsRead(messageKey);
            }
            const tooLarge = /exceeds maximum allowed size/i.test(String(mediaErr?.message || ""));
            await waLink.sendMessage(
              msg.chatJid,
              tooLarge
                ? "Sorry, that video is too large to process (max 15 MB)."
                : "Failed to process video. Please try sending a shorter clip."
            );
            return;
          }
        }

        // If current message has no image, but quotes an image, sticker, or video, download quoted media
        const quotedUnwrapped = unwrapMessageContent(msg.quoted?.rawMessage?.message);
        const hasQuotedImage = Boolean(
          quotedUnwrapped?.imageMessage || quotedUnwrapped?.stickerMessage
        );
        if (!images && hasQuotedImage && msg.quoted?.rawMessage) {
          try {
            const saved = await mediaManager.downloadAndSaveImage(
              decision.sessionId,
              msg.quoted.rawMessage,
              sock
            );
            if (msg.quoted.stanzaId) {
              chatHistoryStore?.attachMediaPath(msg.chatJid, msg.quoted.stanzaId, saved.filePath);
            }
            images = [
              {
                type: "image",
                data: saved.base64Data,
                mimeType: saved.mimeType,
              },
            ];
            const quotedImgNotice = `[Quoted Image: "${saved.fileName}" saved at "${saved.filePath}"]`;
            promptText = `${quotedImgNotice}\n${promptText}`;
          } catch (mediaErr) {
            logger.debug(
              { err: mediaErr, sessionId: decision.sessionId },
              "Could not download quoted media; proceeding with text prompt"
            );
          }
        }

        // If current message has no image/video, and quotes a videoMessage, attach quoted video frames
        if (!images && quotedUnwrapped?.videoMessage && msg.quoted?.rawMessage && mediaManager.downloadAndProcessVideo) {
          try {
            const saved = await mediaManager.downloadAndProcessVideo(
              decision.sessionId,
              msg.quoted.rawMessage,
              sock
            );
            if (msg.quoted.stanzaId) {
              chatHistoryStore?.attachMediaPath(msg.chatJid, msg.quoted.stanzaId, saved.filePath);
            }
            if (saved.frames.length > 0) {
              images = saved.frames.map((f) => ({
                type: "image",
                data: f.base64Data,
                mimeType: f.mimeType,
              }));
            }
            const sizeKb = Math.round(saved.sizeBytes / 1024);
            const quotedVidNotice = `[Quoted Video: "${saved.fileName}" saved at "${saved.filePath}" (${sizeKb} KB, ${saved.frames.length} keyframe(s) attached)]`;
            promptText = `${quotedVidNotice}\n${promptText}`;
          } catch (mediaErr) {
            logger.debug({ err: mediaErr, sessionId: decision.sessionId }, "Could not process quoted video");
          }
        }

        if (decision.kind === "document" && decision.rawMessage) {
          try {
            const saved = await mediaManager.downloadAndSaveDocument(
              decision.sessionId,
              decision.rawMessage,
              sock
            );
            if (msg.messageId) {
              chatHistoryStore?.attachMediaPath(msg.chatJid, msg.messageId, saved.filePath);
            }
            const sizeKb = Math.round(saved.sizeBytes / 1024);
            const docNotice = `[Attached Document: "${saved.fileName}" saved at "${saved.filePath}" (${sizeKb} KB, mime: ${saved.mimeType})]`;
            promptText = promptText ? `${docNotice}\n${promptText}` : docNotice;
          } catch (mediaErr) {
            slot?.abort();
            logger.error({ err: mediaErr, sessionId: decision.sessionId }, "Failed to download document message");
            if (!readAllMessages && messageKey) {
              await waLink.markAsRead(messageKey);
            }
            await waLink.sendMessage(msg.chatJid, "Failed to download document. Please try sending it again.");
            return;
          }
        }

        // If current message quotes a document, download the quoted document for the agent
        if (quotedUnwrapped?.documentMessage && msg.quoted?.rawMessage) {
          try {
            const saved = await mediaManager.downloadAndSaveDocument(
              decision.sessionId,
              msg.quoted.rawMessage,
              sock
            );
            if (msg.quoted.stanzaId) {
              chatHistoryStore?.attachMediaPath(msg.chatJid, msg.quoted.stanzaId, saved.filePath);
            }
            const sizeKb = Math.round(saved.sizeBytes / 1024);
            const quotedDocNotice = `[Quoted Document: "${saved.fileName}" saved at "${saved.filePath}" (${sizeKb} KB, mime: ${saved.mimeType})]`;
            promptText = `${quotedDocNotice}\n${promptText}`;
          } catch (mediaErr) {
            logger.debug({ err: mediaErr, sessionId: decision.sessionId }, "Could not download quoted document");
          }
        }

        // If current message quotes an audio/voice note, reuse cached transcript or transcribe offline
        if (
          quotedUnwrapped?.audioMessage &&
          msg.quoted?.rawMessage &&
          mediaManager.downloadAndSaveAudio &&
          asrEngine?.isAvailable()
        ) {
          try {
            const quotedId = msg.quoted.stanzaId;
            const cached = quotedId
              ? chatHistoryStore?.getMessageById?.(msg.chatJid, quotedId)
              : undefined;
            if (
              cached?.text?.startsWith("[Voice note: ") &&
              cached.text !== "[Voice note: no speech detected]" &&
              cached.mediaPath
            ) {
              const spoken = cached.text.slice("[Voice note: ".length, -1);
              const quotedNotice = `[Quoted Audio (saved at "${cached.mediaPath}"): "${spoken}"]`;
              promptText = promptText ? `${quotedNotice}\n${promptText}` : quotedNotice;
            } else {
              const maxAudioSec = asrEngine.getMaxAudioSeconds?.() ?? 600;
              const saved = await mediaManager.downloadAndSaveAudio(
                decision.sessionId,
                msg.quoted.rawMessage,
                sock
              );
              if (quotedId) {
                chatHistoryStore?.attachMediaPath(msg.chatJid, quotedId, saved.filePath);
              }
              if (saved.durationSeconds === undefined || saved.durationSeconds <= maxAudioSec) {
                const transcript = await asrEngine.transcribe({ audioPath: saved.filePath });
                if (transcript.durationSeconds <= maxAudioSec) {
                  const spoken = transcript.text.trim();
                  if (quotedId) {
                    chatHistoryStore?.updateMessageText?.(
                      msg.chatJid,
                      quotedId,
                      spoken ? `[Voice note: ${spoken}]` : "[Voice note: no speech detected]"
                    );
                  }
                  const quotedNotice = formatAudioTranscriptNotice("Quoted", saved, transcript);
                  promptText = promptText ? `${quotedNotice}\n${promptText}` : quotedNotice;
                }
              }
            }
          } catch (mediaErr) {
            logger.debug({ err: mediaErr, sessionId: decision.sessionId }, "Could not transcribe quoted audio");
          }
        }

        const attributedPrompt = formatUserPromptWithAttribution({
          text: promptText,
          senderName: msg.senderName,
          senderPhone: msg.senderPhone,
          senderLid: msg.senderLid,
          isGroup,
          groupSubject,
          messageId: msg.messageId || undefined,
          quoted: msg.quoted,
          ambientContext,
        });

        const preambleInfo = { isGroup, groupSubject, groupDescription, groupAdmins, participantCount };
        if (slot) {
          slot.commit({
            attributedPrompt,
            images,
            preambleInfo,
            messageKey,
          });
          return;
        }

        await agentManager.deliverMessage(
          decision.sessionId,
          msg.chatJid,
          attributedPrompt,
          waLink as any,
          images,
          preambleInfo,
          messageKey,
          { skipMarkAsRead: readAllMessages }
        );
      } catch (err) {
        slot?.abort();
        logger.error({ err, sessionId: decision.sessionId }, "Error delivering message to agent");
        await notifyActiveChatOfTurnError(registry, waLink, msg.chatJid, decision.sessionId);
      }
    }
  };
}

export async function main() {
  const config = loadConfig();
  process.env.TZ = config.tz;

  const logger = pino({
    level: config.logLevel,
    transport: {
      target: "pino-pretty",
      options: { colorize: true },
    },
  });

  logger.info("Starting WhatsApp Personal Assistant...");
  await fs.mkdir(config.dataDir, { recursive: true });

  const agentHomeDir = path.join(config.dataDir, "pi-agent-home");

  // Initialize Offline ASR Engine early so skills & agent preamble reflect actual availability
  const asrEngine = new AsrEngine({
    enabled: config.asr.enabled,
    modelPath: config.asr.modelPath,
    computeType: config.asr.computeType,
    cpuThreads: config.asr.cpuThreads,
    defaultLanguage: config.asr.defaultLanguage,
    maxAudioSeconds: config.asr.maxAudioSeconds,
    maxAudioBytes: config.asr.maxAudioBytes,
    idleUnloadMinutes: config.asr.idleUnloadMinutes,
    port: config.asr.port,
  });

  // Copy bundled skills to agentHomeDir if present (and prune audio-transcription if ASR is unavailable)
  try {
    const bundledSkillsDir = path.resolve("pi-agent-home/skills");
    const targetSkillsDir = path.join(agentHomeDir, "skills");
    await fs.mkdir(targetSkillsDir, { recursive: true });
    await fs.cp(bundledSkillsDir, targetSkillsDir, { recursive: true });
    if (!asrEngine.isAvailable()) {
      await fs.rm(path.join(targetSkillsDir, "audio-transcription"), { recursive: true, force: true });
    }
  } catch (err) {
    logger.debug({ err }, "No bundled skills copied");
  }

  logger.info("Initializing Pi model runtime and checking model availability...");
  const { modelRuntime, model, fallbackModel } = await initModelRuntime({
    provider: config.provider,
    providerApiKey: config.providerApiKey,
    providerModelId: config.providerModelId,
    fallbackProvider: config.fallbackProvider,
    fallbackModelId: config.fallbackModelId,
    fallbackApiKey: config.fallbackApiKey,
    ollamaHost: config.ollamaHost,
    opendesignBaseUrl: config.opendesignBaseUrl,
    agentHomeDir,
  });
  logger.info(
    {
      provider: config.provider,
      modelId: config.providerModelId,
      fallbackModelId: config.fallbackModelId,
    },
    "Models verified successfully"
  );

  // Initialize SQLite Session Registry
  const registryDbPath = path.join(config.dataDir, "registry.sqlite");
  const registryDb = new Database(registryDbPath);
  registryDb.pragma("journal_mode = WAL");
  registryDb.pragma("busy_timeout = 5000");

  const registry = new SessionRegistry(registryDb);
  const chatHistoryStore = new ChatHistoryStore(path.join(config.dataDir, "wa-history.sqlite"));

  let waLink: WhatsAppLink;

  // Initialize Scheduler Engine
  const scheduler = new SchedulerEngine({
    dataDir: config.dataDir,
    registry,
    tz: config.tz,
    minScheduleIntervalSeconds: config.minScheduleIntervalSeconds,
    maxSchedulesPerSession: config.maxSchedulesPerSession,
    onFire: async (item) => {
      logger.info({ sessionId: item.sessionId, scheduleId: item.scheduleId }, "Scheduler fired task");
      try {
        await agentManager.deliverMessage(item.sessionId, item.chatJid, item.prompt, waLink);
      } catch (err) {
        logger.error({ err, sessionId: item.sessionId }, "Failed to deliver scheduled prompt to chat");
        throw err;
      }
    },
  });

  // Initialize Programmatic Hook Engine (loopback 127.0.0.1 HTTP triggers)
  const hookEngine = new HookEngine({
    dataDir: config.dataDir,
    registry,
    tz: config.tz,
    port: config.hookPort,
    maxHooksPerSession: config.maxHooksPerSession,
    minHookCooldownSeconds: config.minHookCooldownSeconds,
    defaultHookTtlSeconds: config.defaultHookTtlSeconds,
    onFire: async (item) => {
      logger.info(
        { sessionId: item.sessionId, hookId: item.hookId, reason: item.reason },
        "Programmatic hook fired"
      );
      try {
        await agentManager.deliverMessage(item.sessionId, item.chatJid, item.prompt, waLink);
      } catch (err) {
        logger.error({ err, sessionId: item.sessionId, hookId: item.hookId }, "Failed to deliver hook prompt to chat");
      }
    },
  });

  // Initialize Agent Session Manager
  const agentManager = new AgentSessionManager({
    dataDir: config.dataDir,
    sharedAgentDir: agentHomeDir,
    model,
    fallbackModel,
    modelRuntime,
    thinkingLevel: config.thinkingLevel,
    tz: config.tz,
    customSystemPrompt: config.systemPrompt,
    compactionConfig: config.compaction,
    progressMinSteps: config.progressMinSteps,
    progressMinSeconds: config.progressMinSeconds,
    ackReaction: config.ackReaction,
    ollamaHost: config.ollamaHost,
    opendesignBaseUrl: config.opendesignBaseUrl,
    schedulerEngine: scheduler,
    hookEngine,
    defaultSender: {
      sendFile: (jid, payload) => waLink.sendFile(jid, payload),
      sendMessage: (jid, text, options) => waLink.sendMessage(jid, text, undefined, options),
      sendPoll: (jid, payload) => waLink.sendPoll(jid, payload),
      sendLocation: (jid, payload) => waLink.sendLocation(jid, payload),
      sendContact: (jid, payload) => waLink.sendContact(jid, payload),
      sendReaction: (jid, targetKey, emoji) => waLink.sendReaction(jid, targetKey, emoji),
    },
    chatHistoryStore,
    chatHistoryFetcher: {
      fetchMessageHistory: (count, oldestMsgKey, oldestMsgTimestampMs) =>
        waLink.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestampMs),
    },
    groupInfoFetcher: (jid) => waLink.getGroupInfo(jid),
    asrEnabled: asrEngine.isAvailable(),
  });

  const messageDebouncer =
    config.messageDebounceEnabled && config.messageDebounceMs > 0
      ? new MessageDebouncer({
          debounceMs: config.messageDebounceMs,
          onFlush: async (batch) => {
            await agentManager.deliverMessage(
              batch.sessionId,
              batch.chatJid,
              batch.combinedPrompt,
              waLink,
              batch.images,
              batch.preambleInfo,
              batch.messageKeys,
              { skipMarkAsRead: config.readAllMessages }
            );
          },
          onError: async (err, sessionId, chatJid) => {
            logger.error({ err, sessionId }, "Error delivering coalesced messages to agent");
            if (chatJid) {
              await notifyActiveChatOfTurnError(registry, waLink, chatJid, sessionId);
            }
          },
        })
      : undefined;

  // Initialize Session Gatekeeper
  const gatekeeper = new SessionGatekeeper({
    secretWord: config.secretWord,
    registry,
    sessionExistsOnDisk: (uuid) => agentManager.sessionExistsOnDisk(uuid),
    onSessionPaused: async (id) => {
      messageDebouncer?.cancelSession(id);
      await agentManager.disposeSession(id);
    },
    onSessionResumed: async (id) => {
      await scheduler.catchUpSession(id);
      await hookEngine.catchUpSession(id);
    },
    onSessionStatus: async (sessionId, chatJid) => {
      return agentManager.getSessionStatusSummary(sessionId, chatJid);
    },
    onOllamaCommand: async (cmd, chatJid) => {
      return agentManager.handleOllamaCommand(cmd, chatJid);
    },
    onStop: async (sessionId) => {
      const hadDebounced = Boolean(messageDebouncer?.hasPending(sessionId));
      messageDebouncer?.cancelSession(sessionId);
      const { stopped } = await agentManager.stopSession(sessionId);
      return stopped || hadDebounced
        ? "🛑 Stopped the active turn and cleared queued messages. Your session is still active."
        : "Nothing is currently running in this session.";
    },
    onCompact: async (sessionId, chatJid, instructions) => {
      return agentManager.compactSessionNow(sessionId, chatJid, instructions);
    },
    onThink: async (sessionId, chatJid, level) => {
      return agentManager.setSessionThinkingLevel(sessionId, chatJid, level);
    },
    onSchedules: async (sessionId, _chatJid, includeInactive) => {
      const records = await scheduler.listAllSchedules(sessionId);
      return formatSchedulesList(records, scheduler.getTimezone(), includeInactive);
    },
    onSchedulesLog: async (sessionId, _chatJid, limit) => {
      const runs = await scheduler.listScheduleRuns(sessionId, { limit });
      return formatScheduleRunsLog(runs, limit, scheduler.getTimezone());
    },
    onHistory: async (sessionId, _chatJid, options) => {
      return agentManager.getSessionTranscript(sessionId, options);
    },
    audioTranscriptionEnabled: asrEngine.isAvailable(),
  });

  const echoTracker = new EchoTracker();
  const authDir = path.join(config.dataDir, "baileys-auth");
  const mediaManager = new MediaManager({
    dataDir: config.dataDir,
    maxAudioBytes: config.asr.maxAudioBytes,
  });
  const chatHistoryBuffer = new ChatHistoryBuffer(15);

  // Group metadata cache (5 min TTL)
  const groupMetadataCache = new Map<string, GroupMetadataCacheEntry>();

  let inboundHandler: (msg: ExtractedMessage, sock: any) => Promise<void>;
  let reactionHandler: (event: InboundReactionEvent) => Promise<void>;

  waLink = new WhatsAppLink({
    authDir,
    echoTracker,
    logger,
    onGroupUpdate: (chatJid) => {
      groupMetadataCache.delete(chatJid);
      logger.debug({ chatJid }, "Invalidated group metadata cache on group update");
    },
    onHistoryMessages: (messages) => {
      chatHistoryStore.ingestRawMessages(messages, waLink.getBotJids());
    },
    onOutboundMedia: (chatJid, messageId, filePath) => {
      chatHistoryStore.attachMediaPath(chatJid, messageId, filePath);
    },
    onMessageUpdates: (updates) => {
      applyWhatsAppMessageUpdates(updates, chatHistoryStore);
    },
    onPollCreated: (poll) => {
      chatHistoryStore.recordPollMetadata({
        chatJid: poll.chatJid,
        pollMessageId: poll.messageId,
        creatorJid: poll.creatorJid,
        question: poll.question,
        options: poll.options,
        selectableCount: poll.selectableCount,
        encKey: poll.messageSecret,
      });
    },
    onReaction: (event) => reactionHandler(event),
    onMessage: (msg, sock) => inboundHandler(msg, sock),
    qrHttpPort: config.qrHttpPort,
    readAllMessages: config.readAllMessages,
  });

  inboundHandler = createInboundMessageHandler({
    logger,
    registry,
    gatekeeper,
    agentManager,
    waLink,
    mediaManager,
    chatHistoryBuffer,
    chatHistoryStore,
    groupMetadataCache,
    debouncer: messageDebouncer,
    readAllMessages: config.readAllMessages,
    asrEngine,
    asrGroupWakeWords: config.asr.groupWakeWords,
  });

  reactionHandler = createInboundReactionHandler({
    logger,
    registry,
    agentManager,
    chatHistoryStore,
    waLink,
    debouncer: messageDebouncer,
    groupMetadataCache,
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down gracefully...");
    scheduler.stop();
    await hookEngine.stop();
    await asrEngine.stop();
    messageDebouncer?.cancelAll();
    await waLink.stop();
    await agentManager.disposeAll();
    chatHistoryStore.close();
    registryDb.close();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await scheduler.start();
  await hookEngine.start();
  logger.info({ url: hookEngine.getBaseUrl() }, "Programmatic hook server listening on loopback");
  await asrEngine.start();
  if (asrEngine.isAvailable()) {
    logger.info(
      { port: asrEngine.getPort(), modelPath: config.asr.modelPath },
      "Offline ASR engine ready"
    );
  } else {
    logger.info("Offline ASR engine disabled or model weights unavailable");
  }
  await waLink.start();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("Fatal startup error:", err.message);
    process.exit(1);
  });
}
