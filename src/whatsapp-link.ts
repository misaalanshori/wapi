import makeWASocket, {
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  isJidGroup,
  jidNormalizedUser,
  type proto,
  type WASocket,
  type ConnectionState,
} from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import crypto from "crypto";
import qrcode from "qrcode-terminal";
import fs from "fs/promises";
import os from "os";
import path from "path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Transcodes an audio file to mono 48kHz Opus OGG suitable for native WhatsApp PTT voice notes.
 */
export async function transcodeToOpusVoiceNote(inputPath: string): Promise<Buffer> {
  const tmpOutPath = path.join(
    os.tmpdir(),
    `wapi-ptt-${Date.now()}-${Math.random().toString(36).slice(2)}.ogg`
  );
  try {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", inputPath, "-c:a", "libopus", "-b:a", "32k", "-ar", "48000", "-ac", "1", "-f", "ogg", tmpOutPath],
      { timeout: 30_000 }
    );
    return await fs.readFile(tmpOutPath);
  } finally {
    await fs.unlink(tmpOutPath).catch(() => {});
  }
}
import { EchoTracker } from "./echo-tracker.js";
import { extractMessageInfo, type ExtractedMessage } from "./message-extractor.js";
import { getDisconnectAction, DisconnectAction, isDefinitiveLogoutError } from "./reconnect-policy.js";
import { normalizeMessageTimestampMs } from "./chat-history-store.js";
import {
  createSqliteAuthState,
  archiveAndResetAuthDir,
  type SqliteAuthStateHandle,
} from "./sqlite-auth-state.js";

const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SENT_MESSAGE_CACHE = 500;
const AMBIGUOUS_401_RETRY_MS = 5000;
const NON_READABLE_MESSAGE_KEYS = new Set([
  "protocolMessage",
  "senderKeyDistributionMessage",
  "messageContextInfo",
]);

function isUserReadableRawMessage(rawMsg: any): boolean {
  const key = rawMsg?.key;
  if (!key || key.fromMe || !key.remoteJid || !key.id || key.remoteJid === "status@broadcast") {
    return false;
  }
  const msgObj = rawMsg.message;
  if (!msgObj || typeof msgObj !== "object") {
    return false;
  }
  return Object.keys(msgObj).some((k) => !NON_READABLE_MESSAGE_KEYS.has(k));
}

export interface PollCreatedEvent {
  chatJid: string;
  messageId: string;
  creatorJid: string;
  question: string;
  options: string[];
  selectableCount: number;
  messageSecret: Uint8Array;
}

export interface InboundReactionEvent {
  chatJid: string;
  targetMessageId: string;
  targetFromMe: boolean;
  reactorJid: string;
  fromMe: boolean;
  emoji: string;
  rawKey: proto.IMessageKey;
  timestampMs?: number;
}

export interface SendMessageOptions {
  quoted?: proto.IWebMessageInfo;
  mentions?: string[];
  skipArchive?: boolean;
}

export interface GroupInfoSnapshot {
  subject?: string;
  description?: string;
  owner?: string;
  participants: Array<{
    id: string;
    phoneNumber?: string;
    lid?: string;
    admin?: string | null;
  }>;
}

export interface WhatsAppLinkOptions {
  authDir: string;
  echoTracker: EchoTracker;
  logger: Logger;
  onMessage: (msg: ExtractedMessage, sock: WASocket) => Promise<void> | void;
  onHistoryMessages?: (messages: proto.IWebMessageInfo[]) => Promise<void> | void;
  onMessageUpdates?: (updates: any[]) => Promise<void> | void;
  onPollCreated?: (event: PollCreatedEvent) => void;
  onReaction?: (event: InboundReactionEvent) => Promise<void> | void;
  onOutboundMedia?: (chatJid: string, messageId: string, filePath: string) => void;
  voiceTranscoder?: (inputPath: string) => Promise<Buffer>;
  onReady?: () => void;
  onGroupUpdate?: (chatJid: string) => void;
  qrHttpPort?: number;
  logoutConfirmThreshold?: number;
  readAllMessages?: boolean;
}

export function detectMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".webm":
      return "video/webm";
    case ".pdf":
      return "application/pdf";
    case ".csv":
      return "text/csv";
    case ".txt":
    case ".log":
      return "text/plain";
    case ".md":
      return "text/markdown";
    case ".html":
    case ".htm":
      return "text/html";
    case ".xml":
      return "application/xml";
    case ".json":
      return "application/json";
    case ".mp3":
      return "audio/mpeg";
    case ".ogg":
    case ".opus":
      return "audio/ogg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
      return "audio/mp4";
    case ".aac":
      return "audio/aac";
    case ".flac":
      return "audio/flac";
    case ".zip":
      return "application/zip";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    default:
      return "application/octet-stream";
  }
}

export function createMemoryCacheStore() {
  const map = new Map<string, any>();
  return {
    get: <T>(key: string): T | undefined => map.get(key),
    set: (key: string, value: any): boolean => {
      map.set(key, value);
      return true;
    },
    del: (key: string): boolean => {
      map.delete(key);
      return true;
    },
    flushAll: (): void => {
      map.clear();
    },
  };
}

export class WhatsAppLink {
  private readonly authDir: string;
  private readonly echoTracker: EchoTracker;
  private readonly logger: Logger;
  private readonly onMessage: (msg: ExtractedMessage, sock: WASocket) => Promise<void> | void;
  private readonly onHistoryMessages?: (messages: proto.IWebMessageInfo[]) => Promise<void> | void;
  private readonly onMessageUpdates?: (updates: any[]) => Promise<void> | void;
  private readonly onPollCreated?: (event: PollCreatedEvent) => void;
  private readonly onReaction?: (event: InboundReactionEvent) => Promise<void> | void;
  private readonly onOutboundMedia?: (chatJid: string, messageId: string, filePath: string) => void;
  private readonly voiceTranscoder: (inputPath: string) => Promise<Buffer>;
  private readonly onReady?: () => void;
  private readonly onGroupUpdate?: (chatJid: string) => void;
  private readonly qrHttpPort?: number;
  private readonly logoutConfirmThreshold: number;
  private readonly readAllMessages: boolean;
  private readonly msgRetryCounterCache = createMemoryCacheStore();
  private readonly knownParticipantsByChat = new Map<string, Set<string>>();
  private readonly sentMessageCache = new Map<string, proto.IMessage>();

  private socket: WASocket | null = null;
  private authStateHandle: SqliteAuthStateHandle | null = null;
  private retryCount = 0;
  private consecutive401Count = 0;
  private isStopping = false;
  private startGeneration = 0;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private httpServer: http.Server | null = null;
  private currentQrText: string | null = null;
  private cachedWaVersion?: { version: [number, number, number]; fetchedAt: number };

  constructor(options: WhatsAppLinkOptions) {
    this.authDir = options.authDir;
    this.echoTracker = options.echoTracker;
    this.logger = options.logger;
    this.onMessage = options.onMessage;
    this.onHistoryMessages = options.onHistoryMessages;
    this.onMessageUpdates = options.onMessageUpdates;
    this.onPollCreated = options.onPollCreated;
    this.onReaction = options.onReaction;
    this.onOutboundMedia = options.onOutboundMedia;
    this.voiceTranscoder = options.voiceTranscoder ?? transcodeToOpusVoiceNote;
    this.onReady = options.onReady;
    this.onGroupUpdate = options.onGroupUpdate;
    this.qrHttpPort = options.qrHttpPort;
    this.logoutConfirmThreshold = Math.max(1, options.logoutConfirmThreshold ?? 2);
    this.readAllMessages = Boolean(options.readAllMessages);

    if (this.qrHttpPort) {
      this.startHttpServer(this.qrHttpPort);
    }
  }

  private startHttpServer(port: number): void {
    try {
      this.httpServer = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        const body = this.currentQrText
          ? `<h2>Scan QR to pair WhatsApp</h2><pre style="font-family:monospace;line-height:1;font-size:12px;">${this.currentQrText}</pre>`
          : `<h2>WhatsApp Status</h2><p>Connected or waiting for QR code...</p>`;
        res.end(`<!DOCTYPE html><html><body>${body}</body></html>`);
      });
      this.httpServer.listen(port, () => {
        this.logger.info({ port }, "QR HTTP server listening");
      });
    } catch (err) {
      this.logger.error({ err, port }, "Failed to start QR HTTP server");
    }
  }

  getSocket(): WASocket | null {
    return this.socket;
  }

  getBotUserJid(): string | null {
    if (!this.socket?.user?.id) return null;
    return jidNormalizedUser(this.socket.user.id);
  }

  getBotLid(): string | null {
    if (!(this.socket?.user as any)?.lid) return null;
    return jidNormalizedUser((this.socket!.user as any).lid);
  }

  getBotJids(): string[] {
    const list: string[] = [];
    if (this.socket?.user?.id) list.push(jidNormalizedUser(this.socket.user.id));
    if ((this.socket?.user as any)?.lid) list.push(jidNormalizedUser((this.socket!.user as any).lid));
    return list;
  }

  registerParticipant(chatJid: string, participantJid: string): void {
    let set = this.knownParticipantsByChat.get(chatJid);
    if (!set) {
      set = new Set<string>();
      this.knownParticipantsByChat.set(chatJid, set);
    }
    set.add(jidNormalizedUser(participantJid));
  }

  registerParticipants(chatJid: string, participantJids: string[]): void {
    for (const p of participantJids) {
      this.registerParticipant(chatJid, p);
    }
  }

  private detachSocket(sock: WASocket | null): void {
    if (!sock) return;
    try {
      (sock.ev as any)?.removeAllListeners?.();
      sock.end?.(undefined);
    } catch {
      // ignore on detach
    }
  }

  private closeAuthHandle(): void {
    const handle = this.authStateHandle;
    this.authStateHandle = null;
    if (handle) {
      handle.close();
    }
  }

  private cacheSentMessage(messageId: string, content: proto.IMessage): void {
    if (this.sentMessageCache.has(messageId)) {
      this.sentMessageCache.delete(messageId);
    }
    this.sentMessageCache.set(messageId, content);
    while (this.sentMessageCache.size > MAX_SENT_MESSAGE_CACHE) {
      const oldestKey = this.sentMessageCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.sentMessageCache.delete(oldestKey);
    }
  }

  async getCachedMessage(key: proto.IMessageKey | undefined): Promise<proto.IMessage | undefined> {
    if (!key?.id) return undefined;
    return this.sentMessageCache.get(key.id);
  }

  private async archiveOutboundMessage(
    chatJid: string,
    messageId: string,
    fallbackMessage: proto.IMessage
  ): Promise<void> {
    if (!this.onHistoryMessages) return;
    const rawMsg: proto.IWebMessageInfo = {
      key: {
        remoteJid: chatJid,
        id: messageId,
        fromMe: true,
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: fallbackMessage,
    };
    try {
      await this.onHistoryMessages([rawMsg]);
    } catch {
      // non-fatal history archiving error
    }
  }

  private async resolveWaVersion(): Promise<[number, number, number] | undefined> {
    const now = Date.now();
    if (
      this.cachedWaVersion &&
      now - this.cachedWaVersion.fetchedAt < WA_VERSION_CACHE_TTL_MS
    ) {
      return this.cachedWaVersion.version;
    }
    const fetched = await fetchLatestBaileysVersion().catch(() => ({
      version: undefined as [number, number, number] | undefined,
    }));
    if (fetched.version) {
      this.cachedWaVersion = { version: fetched.version, fetchedAt: now };
      return fetched.version;
    }
    return this.cachedWaVersion?.version;
  }

  async start(): Promise<void> {
    const gen = ++this.startGeneration;
    this.isStopping = false;

    if (this.socket) {
      const prev = this.socket;
      this.socket = null;
      this.detachSocket(prev);
    }
    this.closeAuthHandle();

    const version = await this.resolveWaVersion();
    if (this.isStopping || gen !== this.startGeneration) return;

    const authHandle = await createSqliteAuthState(this.authDir, {
      logger: this.logger,
    });
    if (this.isStopping || gen !== this.startGeneration) {
      authHandle.close();
      return;
    }
    this.authStateHandle = authHandle;

    let sock: WASocket;
    try {
      sock = makeWASocket({
        version,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        keepAliveIntervalMs: 25_000,
        auth: {
          creds: authHandle.state.creds,
          keys: makeCacheableSignalKeyStore(
            authHandle.state.keys,
            this.logger.child({ module: "baileys-keys" }) as any
          ),
        },
        getMessage: async (key) => this.getCachedMessage(key),
        msgRetryCounterCache: this.msgRetryCounterCache,
        logger: this.logger.child({ module: "baileys" }) as any,
        printQRInTerminal: false,
      });
    } catch (err) {
      this.closeAuthHandle();
      throw err;
    }

    if (this.isStopping || gen !== this.startGeneration) {
      this.detachSocket(sock);
      this.closeAuthHandle();
      return;
    }

    this.attachSocketEvents(sock, authHandle.saveCreds);
  }

  attachSocketEvents(sock: WASocket, saveCreds?: () => Promise<void>): void {
    if (this.socket && this.socket !== sock) {
      const prev = this.socket;
      this.socket = null;
      this.detachSocket(prev);
    }
    this.socket = sock;

    sock.ev.on("creds.update", async () => {
      if (this.socket !== sock) return;
      if (saveCreds) {
        try {
          await saveCreds();
        } catch (err) {
          this.logger.error({ err }, "Failed to save Baileys credentials");
        }
      }
    });

    sock.ev.on("connection.update", async (update: Partial<ConnectionState>) => {
      if (this.socket !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.logger.info("Scan the QR code below to link WhatsApp account:");
        qrcode.generate(qr, { small: true }, (ascii) => {
          this.currentQrText = ascii;
          console.log(ascii);
        });
      }

      if (connection === "open") {
        this.retryCount = 0;
        this.consecutive401Count = 0;
        this.currentQrText = null;
        this.authStateHandle?.snapshotCreds("connection_open");
        this.logger.info(
          { user: sock.user?.id },
          "WhatsApp connection opened successfully"
        );
        this.onReady?.();
      } else if (connection === "close") {
        if (this.isStopping) return;

        const decision = getDisconnectAction(lastDisconnect?.error, this.retryCount);
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        this.logger.warn(
          { statusCode, error: lastDisconnect?.error, decision, retryCount: this.retryCount },
          "WhatsApp connection closed"
        );

        if (decision.action === DisconnectAction.WipeAndRepair) {
          this.consecutive401Count++;
          const definitive = isDefinitiveLogoutError(lastDisconnect?.error);
          const confirmed =
            definitive || this.consecutive401Count >= this.logoutConfirmThreshold;

          if (!confirmed) {
            this.logger.warn(
              {
                statusCode,
                consecutive401Count: this.consecutive401Count,
                logoutConfirmThreshold: this.logoutConfirmThreshold,
              },
              "Received ambiguous 401 disconnect; preserving auth credentials and retrying once to confirm"
            );
            this.retryCount++;
            await this.scheduleReconnect(AMBIGUOUS_401_RETRY_MS);
          } else {
            this.logger.error(
              { statusCode, definitive, consecutive401Count: this.consecutive401Count },
              "Confirmed WhatsApp logout (401). Archiving auth backup and resetting credentials to re-pair."
            );
            try {
              await archiveAndResetAuthDir(
                this.authDir,
                "logged_out",
                this.authStateHandle,
                { logger: this.logger }
              );
            } catch (err) {
              this.logger.error({ err }, "Error archiving and resetting auth credentials");
            }
            this.retryCount = 0;
            this.consecutive401Count = 0;
            await this.scheduleReconnect(0);
          }
        } else {
          this.retryCount++;
          await this.scheduleReconnect(decision.backoffMs);
        }
      }
    });

    sock.ev.on("messages.upsert", async (upsert: { type: string; messages: any[] }) => {
      if (this.socket !== sock) return;
      if (this.onHistoryMessages && Array.isArray(upsert.messages) && upsert.messages.length > 0) {
        try {
          await this.onHistoryMessages(upsert.messages);
        } catch (err) {
          this.logger.debug({ err }, "Failed to archive upsert messages");
        }
      }

      if (upsert.type !== "notify") return;

      for (const rawMsg of upsert.messages) {
        try {
          if (rawMsg?.key?.remoteJid && rawMsg?.key?.participant) {
            this.registerParticipant(rawMsg.key.remoteJid, rawMsg.key.participant);
          }

          const msgId = rawMsg?.key?.id;
          if (msgId && this.echoTracker.isSelfEcho(msgId)) {
            this.logger.debug({ msgId }, "Dropped self-echo outbound message");
            continue;
          }

          const info = extractMessageInfo(rawMsg);
          if (!info) {
            if (this.readAllMessages && isUserReadableRawMessage(rawMsg)) {
              await this.markAsRead(rawMsg.key);
            }
            continue;
          }

          await this.onMessage(info, sock);
        } catch (err) {
          this.logger.error({ err, rawMsg }, "Error processing inbound message");
        }
      }
    });

    sock.ev.on("messaging-history.set", async (data: { messages?: any[] }) => {
      if (this.socket !== sock) return;
      if (this.onHistoryMessages && Array.isArray(data?.messages) && data.messages.length > 0) {
        try {
          await this.onHistoryMessages(data.messages);
        } catch (err) {
          this.logger.debug({ err }, "Failed to archive history sync messages");
        }
      }
    });

    sock.ev.on("messages.update", async (updates: any[]) => {
      if (this.socket !== sock) return;
      if (this.onMessageUpdates && Array.isArray(updates) && updates.length > 0) {
        try {
          await this.onMessageUpdates(updates);
        } catch (err) {
          this.logger.debug({ err }, "Failed to process message updates");
        }
      }
    });

    sock.ev.on("messages.reaction", async (reactions: any[]) => {
      if (this.socket !== sock || !this.onReaction || !Array.isArray(reactions)) return;
      for (const item of reactions) {
        try {
          const reactionMsgId = item?.reaction?.key?.id;
          if (reactionMsgId && this.echoTracker.isSelfEcho(reactionMsgId)) {
            continue;
          }
          const targetKey = item?.key;
          const chatJid = targetKey?.remoteJid || item?.reaction?.key?.remoteJid;
          const targetMessageId = targetKey?.id;
          if (!chatJid || !targetMessageId) continue;

          const reactionKey = item?.reaction?.key;
          const fromMe = Boolean(reactionKey?.fromMe);
          const reactorJid =
            (fromMe && sock.user?.id ? sock.user.id : reactionKey?.participant || reactionKey?.remoteJid) ||
            targetKey?.participant ||
            chatJid;

          const rawTs = item?.reaction?.senderTimestampMs;
          const timestampMs =
            rawTs !== undefined && rawTs !== null ? normalizeMessageTimestampMs(rawTs) : undefined;

          await this.onReaction({
            chatJid,
            targetMessageId,
            targetFromMe: Boolean(targetKey?.fromMe),
            reactorJid,
            fromMe,
            emoji: String(item?.reaction?.text ?? "").trim(),
            rawKey: targetKey,
            timestampMs,
          });
        } catch (err) {
          this.logger.debug({ err, item }, "Failed to process inbound reaction");
        }
      }
    });

    sock.ev.on("group-participants.update", (update: { id: string }) => {
      if (this.socket !== sock) return;
      if (update?.id && this.onGroupUpdate) {
        this.onGroupUpdate(update.id);
      }
    });

    sock.ev.on("groups.update", (updates: any[]) => {
      if (this.socket !== sock) return;
      if (Array.isArray(updates) && this.onGroupUpdate) {
        for (const u of updates) {
          if (u?.id) {
            this.onGroupUpdate(u.id);
          }
        }
      }
    });
  }

  private async scheduleReconnect(backoffMs: number): Promise<void> {
    if (this.isStopping) return;

    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    const attemptStart = async () => {
      if (this.isStopping) return;
      try {
        await this.start();
      } catch (err) {
        this.logger.error(
          { err, retryCount: this.retryCount },
          "Error during reconnect start; scheduling next retry"
        );
        if (!this.isStopping) {
          this.retryCount++;
          const next = getDisconnectAction(err as any, this.retryCount);
          await this.scheduleReconnect(Math.max(1000, next.backoffMs));
        }
      }
    };

    if (backoffMs <= 0) {
      await attemptStart();
      return;
    }

    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      void attemptStart();
    }, backoffMs);
  }

  extractMentions(text: string, chatJid?: string): string[] {
    const matches = Array.from(text.matchAll(/@(\d{7,16})\b/g));
    const set = new Set<string>();
    const known = chatJid ? this.knownParticipantsByChat.get(chatJid) : undefined;

    for (const m of matches) {
      const id = m[1];
      if (known) {
        let matched = false;
        for (const p of known) {
          const user = p.split("@")[0].split(":")[0];
          if (user === id) {
            set.add(jidNormalizedUser(p));
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }
      set.add(`${id}@s.whatsapp.net`);
    }
    return Array.from(set);
  }

  async sendMessage(
    chatJid: string,
    text: string,
    explicitMentionsOrOptions?: string[] | SendMessageOptions,
    options?: SendMessageOptions
  ): Promise<string> {
    if (!this.socket) {
      throw new Error("Cannot send message: WhatsApp socket is not connected");
    }

    const resolvedOptions = Array.isArray(explicitMentionsOrOptions)
      ? options
      : (explicitMentionsOrOptions ?? options);
    const explicitMentions = Array.isArray(explicitMentionsOrOptions)
      ? explicitMentionsOrOptions
      : resolvedOptions?.mentions;

    const messageId = generateMessageIDV2(this.socket.user?.id);
    this.echoTracker.track(messageId);
    this.cacheSentMessage(messageId, { conversation: text });

    const autoMentions = this.extractMentions(text, chatJid);
    const mentions = Array.from(new Set([...autoMentions, ...(explicitMentions || [])]));

    const sendOpts: any = { messageId };
    if (resolvedOptions?.quoted) {
      sendOpts.quoted = resolvedOptions.quoted;
    }

    await this.socket.sendMessage(
      chatJid,
      { text, mentions: mentions.length > 0 ? mentions : undefined },
      sendOpts
    );

    if (!resolvedOptions?.skipArchive) {
      await this.archiveOutboundMessage(chatJid, messageId, { conversation: text });
    }

    return messageId;
  }

  async sendFile(
    chatJid: string,
    options: {
      filePath: string;
      caption?: string;
      fileName?: string;
      voiceNote?: boolean;
      quoted?: proto.IWebMessageInfo;
    }
  ): Promise<string> {
    if (!this.socket) {
      throw new Error("Cannot send file: WhatsApp socket is not connected");
    }

    const messageId = generateMessageIDV2(this.socket.user?.id);
    this.echoTracker.track(messageId);

    const sendOpts: any = { messageId };
    if (options.quoted) {
      sendOpts.quoted = options.quoted;
    }

    if (options.voiceNote) {
      let opusBuffer: Buffer;
      try {
        opusBuffer = await this.voiceTranscoder(options.filePath);
      } catch (err: any) {
        if (err?.code === "ENOENT" && path.extname(options.filePath).toLowerCase() === ".ogg") {
          opusBuffer = await fs.readFile(options.filePath);
        } else {
          throw new Error(`Failed to transcode voice note via ffmpeg: ${err?.message || String(err)}`);
        }
      }

      await this.socket.sendMessage(
        chatJid,
        {
          audio: opusBuffer,
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
        },
        sendOpts
      );
      await this.archiveOutboundMessage(chatJid, messageId, {
        audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true },
      });
      this.onOutboundMedia?.(chatJid, messageId, options.filePath);
      return messageId;
    }

    const buffer = await fs.readFile(options.filePath);
    const mimeType = detectMimeType(options.filePath);
    const baseName = options.fileName || path.basename(options.filePath);

    const autoMentions = options.caption ? this.extractMentions(options.caption, chatJid) : [];
    const mentions = autoMentions.length > 0 ? autoMentions : undefined;

    let payload: any;
    let fallbackArchiveMsg: proto.IMessage;
    if (mimeType.startsWith("image/")) {
      payload = {
        image: buffer,
        mimetype: mimeType,
        caption: options.caption,
        mentions,
      };
      fallbackArchiveMsg = {
        imageMessage: { mimetype: mimeType, caption: options.caption },
      };
    } else if (mimeType.startsWith("video/")) {
      payload = {
        video: buffer,
        mimetype: mimeType,
        caption: options.caption,
        mentions,
      };
      fallbackArchiveMsg = {
        videoMessage: { mimetype: mimeType, caption: options.caption },
      };
    } else if (mimeType.startsWith("audio/")) {
      payload = {
        audio: buffer,
        mimetype: mimeType,
        caption: options.caption,
        mentions,
      };
      fallbackArchiveMsg = {
        audioMessage: { mimetype: mimeType, ptt: false },
      };
    } else {
      payload = {
        document: buffer,
        mimetype: mimeType,
        fileName: baseName,
        caption: options.caption,
        mentions,
      };
      fallbackArchiveMsg = {
        documentMessage: { mimetype: mimeType, fileName: baseName, caption: options.caption },
      };
    }

    await this.socket.sendMessage(chatJid, payload, sendOpts);
    await this.archiveOutboundMessage(chatJid, messageId, fallbackArchiveMsg);
    this.onOutboundMedia?.(chatJid, messageId, options.filePath);
    return messageId;
  }

  async sendReaction(chatJid: string, targetKey: proto.IMessageKey, emoji: string): Promise<string> {
    if (!this.socket) {
      throw new Error("Cannot send reaction: WhatsApp socket is not connected");
    }

    const messageId = generateMessageIDV2(this.socket.user?.id);
    this.echoTracker.track(messageId);

    const normalizedKey: proto.IMessageKey = {
      ...targetKey,
      remoteJid: targetKey.remoteJid || chatJid,
    };

    await this.socket.sendMessage(
      chatJid,
      {
        react: {
          text: emoji,
          key: normalizedKey,
        },
      },
      { messageId }
    );

    return messageId;
  }

  async sendPoll(
    chatJid: string,
    options: {
      question: string;
      values: string[];
      selectableCount?: number;
      quoted?: proto.IWebMessageInfo;
    }
  ): Promise<string> {
    if (!this.socket) {
      throw new Error("Cannot send poll: WhatsApp socket is not connected");
    }

    const messageId = generateMessageIDV2(this.socket.user?.id);
    this.echoTracker.track(messageId);
    const messageSecret = crypto.randomBytes(32);
    const selectableCount = options.selectableCount ?? 1;

    const sendOpts: any = { messageId };
    if (options.quoted) {
      sendOpts.quoted = options.quoted;
    }

    await this.socket.sendMessage(
      chatJid,
      {
        poll: {
          name: options.question,
          values: options.values,
          selectableCount,
          messageSecret,
        },
      },
      sendOpts
    );

    const creatorJid = this.socket.user?.id ? jidNormalizedUser(this.socket.user.id) : "";
    this.onPollCreated?.({
      chatJid,
      messageId,
      creatorJid,
      question: options.question,
      options: options.values,
      selectableCount,
      messageSecret,
    });
    await this.archiveOutboundMessage(chatJid, messageId, {
      pollCreationMessageV3: {
        name: options.question,
        options: options.values.map((v) => ({ optionName: v })),
        selectableOptionsCount: selectableCount,
      },
      messageContextInfo: { messageSecret },
    });

    return messageId;
  }

  async sendLocation(
    chatJid: string,
    options: {
      latitude: number;
      longitude: number;
      name?: string;
      address?: string;
      url?: string;
      quoted?: proto.IWebMessageInfo;
    }
  ): Promise<string> {
    if (!this.socket) {
      throw new Error("Cannot send location: WhatsApp socket is not connected");
    }

    const messageId = generateMessageIDV2(this.socket.user?.id);
    this.echoTracker.track(messageId);

    const sendOpts: any = { messageId };
    if (options.quoted) {
      sendOpts.quoted = options.quoted;
    }

    await this.socket.sendMessage(
      chatJid,
      {
        location: {
          degreesLatitude: options.latitude,
          degreesLongitude: options.longitude,
          name: options.name,
          address: options.address,
          url: options.url,
        },
      },
      sendOpts
    );
    await this.archiveOutboundMessage(chatJid, messageId, {
      locationMessage: {
        degreesLatitude: options.latitude,
        degreesLongitude: options.longitude,
        name: options.name,
        address: options.address,
        url: options.url,
      },
    });

    return messageId;
  }

  async sendContact(
    chatJid: string,
    options: {
      displayName: string;
      contacts: Array<{ displayName: string; vcard: string }>;
      quoted?: proto.IWebMessageInfo;
    }
  ): Promise<string> {
    if (!this.socket) {
      throw new Error("Cannot send contact: WhatsApp socket is not connected");
    }

    const messageId = generateMessageIDV2(this.socket.user?.id);
    this.echoTracker.track(messageId);

    const sendOpts: any = { messageId };
    if (options.quoted) {
      sendOpts.quoted = options.quoted;
    }

    await this.socket.sendMessage(
      chatJid,
      {
        contacts: {
          displayName: options.displayName,
          contacts: options.contacts,
        },
      },
      sendOpts
    );
    await this.archiveOutboundMessage(
      chatJid,
      messageId,
      options.contacts.length === 1
        ? {
            contactMessage: {
              displayName: options.contacts[0].displayName,
              vcard: options.contacts[0].vcard,
            },
          }
        : {
            contactsArrayMessage: {
              displayName: options.displayName,
              contacts: options.contacts,
            },
          }
    );

    return messageId;
  }

  async editMessage(
    chatJid: string,
    targetKey: { remoteJid: string; id: string; fromMe?: boolean },
    newText: string
  ): Promise<string> {
    if (!this.socket) {
      throw new Error("Cannot edit message: WhatsApp socket is not connected");
    }

    const editKey = {
      remoteJid: targetKey.remoteJid || chatJid,
      id: targetKey.id,
      fromMe: targetKey.fromMe ?? true,
    };

    const messageId = generateMessageIDV2(this.socket.user?.id);
    this.echoTracker.track(messageId);

    const autoMentions = this.extractMentions(newText, chatJid);
    const mentions = autoMentions.length > 0 ? autoMentions : undefined;

    await this.socket.sendMessage(
      chatJid,
      {
        text: newText,
        edit: editKey,
        mentions,
      },
      { messageId }
    );

    return messageId;
  }

  async sendPresenceUpdate(chatJid: string, presence: "composing" | "paused"): Promise<void> {
    if (!this.socket) return;
    try {
      await this.socket.sendPresenceUpdate(presence, chatJid);
    } catch (err) {
      this.logger.debug({ err, chatJid, presence }, "Failed to send presence update");
    }
  }

  async getGroupInfo(chatJid: string): Promise<GroupInfoSnapshot | null> {
    if (!this.socket || !isJidGroup(chatJid)) {
      return null;
    }
    try {
      const meta = await this.socket.groupMetadata(chatJid);
      if (!meta) return null;

      const participants = Array.isArray(meta.participants)
        ? meta.participants.map((p: any) => {
            if (p?.id) this.registerParticipant(chatJid, p.id);
            if (p?.lid) this.registerParticipant(chatJid, p.lid);
            if (p?.phoneNumber) this.registerParticipant(chatJid, p.phoneNumber);
            return {
              id: p.id,
              phoneNumber: p.phoneNumber ?? undefined,
              lid: p.lid ?? undefined,
              admin: p.admin ?? null,
            };
          })
        : [];

      return {
        subject: meta.subject ?? undefined,
        description: meta.desc ?? undefined,
        owner: meta.owner ?? undefined,
        participants,
      };
    } catch (err) {
      this.logger.debug({ err, chatJid }, "Failed to fetch live groupMetadata");
      return null;
    }
  }

  async markAsRead(keys: proto.IMessageKey | proto.IMessageKey[]): Promise<void> {
    if (!this.socket || typeof this.socket.readMessages !== "function") return;
    const list = Array.isArray(keys) ? keys : [keys];
    const validKeys = list.filter(
      (k): k is proto.IMessageKey => Boolean(k && k.remoteJid && k.id && !k.fromMe)
    );
    if (validKeys.length === 0) return;

    try {
      await this.socket.readMessages(validKeys);
    } catch (err) {
      this.logger.debug({ err, count: validKeys.length }, "Failed to send read receipt");
    }
  }

  async fetchMessageHistory(
    count: number,
    oldestMsgKey: proto.IMessageKey,
    oldestMsgTimestampMs: number
  ): Promise<string> {
    if (!this.socket || typeof this.socket.fetchMessageHistory !== "function") {
      throw new Error("Cannot fetch message history: WhatsApp socket is not connected");
    }
    return this.socket.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestampMs);
  }

  async stop(): Promise<void> {
    this.startGeneration++;
    this.isStopping = true;
    this.currentQrText = null;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {
        // ignore
      }
      this.httpServer = null;
    }

    if (this.socket) {
      const current = this.socket;
      this.socket = null;
      this.detachSocket(current);
    }

    this.closeAuthHandle();
  }
}
