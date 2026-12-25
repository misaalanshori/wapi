import crypto from "crypto";
import type { SessionRegistry } from "./session-registry.js";
import type { MessageKind } from "./message-extractor.js";
import {
  parseHistoryCommandArgs,
  type HistoryCommandOptions,
} from "./session-history-formatter.js";

export type GatekeeperDecision =
  | { type: "drop" }
  | { type: "reply"; text: string; sessionId?: string }
  | { type: "steer"; sessionId: string; text: string }
  | {
      type: "forward";
      sessionId: string;
      text: string;
      kind: MessageKind;
      rawMessage?: any;
      mediaInfo?: any;
    };

export interface SchedulesCommandOptions {
  includeInactive: boolean;
  includePrompt: boolean;
}

export interface SessionGatekeeperOptions {
  secretWord: string;
  registry: SessionRegistry;
  sessionExistsOnDisk: (uuid: string) => boolean | Promise<boolean>;
  onSessionPaused?: (sessionId: string) => void | Promise<void>;
  onSessionResumed?: (sessionId: string, chatJid: string) => void | Promise<void>;
  onSessionStatus?: (sessionId: string, chatJid: string) => Promise<string> | string;
  onOllamaCommand?: (command: string, chatJid: string) => Promise<string> | string;
  onStop?: (sessionId: string, chatJid: string) => Promise<string> | string;
  onCompact?: (sessionId: string, chatJid: string, instructions?: string) => Promise<string> | string;
  onThink?: (sessionId: string, chatJid: string, level?: string) => Promise<string> | string;
  onSchedules?: (sessionId: string, chatJid: string, options: SchedulesCommandOptions) => Promise<string> | string;
  onSchedulesLog?: (sessionId: string, chatJid: string, limit: number) => Promise<string> | string;
  onHistory?: (sessionId: string, chatJid: string, options: HistoryCommandOptions) => Promise<string> | string;
  audioTranscriptionEnabled?: boolean;
}

/**
 * Formats the WhatsApp command reference shown by `/help` in active sessions.
 */
export function formatHelpMessage(): string {
  return [
    "*Available WAPI Commands*",
    "",
    "• `/help` — Show this command reference and usage guide.",
    "• `/init-session <secret> [uuid]` — Start a new session in an uninitialized chat, or resume/move an existing session by UUID (requires `<secret>`). In an active chat, shows your current session ID.",
    "• `/deinit-session` — Pause the active session in this chat (stops scheduled tasks and hooks from firing here, and prints the session ID to resume later without losing files or memory).",
    "• `/session` — Show current session diagnostics: session ID, active/fallback model, token/cache/cost usage, active schedules, and active hooks.",
    "• `/schedules [--inactive] [--prompt]` — List active schedules in this session (pass `--inactive` to include completed/canceled schedules, `--prompt` to include prompt text).",
    "• `/schedules-log [-n <count>]` — Show recent schedule run logs (default 20, max 200, e.g. `/schedules-log -n 100`).",
    "• `/history [-n <count>] [--thinking] [--full|--full-long]` — Peek into the session's Pi transcript from the last N user messages (default 5, max 50). Tool calls default to compact 1-line previews; `--full` shows capped args/results, `--full-long` sends untruncated output, and `--thinking` includes full thinking text.",
    "• `/steer <instructions>` — Redirect or interrupt an in-progress assistant turn mid-flight (e.g. `/steer stop searching and summarize what you have`).",
    "• `/stop` (alias `/cancel`) — Abort the active turn and clear queued messages without pausing the session.",
    "• `/compact [instructions]` — Compact conversation context immediately instead of waiting for idle auto-compaction.",
    "• `/think [off|low|medium|high]` — View or change reasoning effort for this session.",
    "• `/ollama [status | models | info <model>]` — Manage/inspect Ollama providers (aliases: `/ollama-status`, `/ollama-models`, `/ollama-info <model>`):",
    "  - `/ollama` or `/ollama status` — Check local and cloud Ollama connection status.",
    "  - `/ollama models` — List available local and cloud Ollama models.",
    "  - `/ollama info <model>` — Show model family, parameter size, context window, vision, and reasoning capabilities.",
    "",
    "*Tips*",
    "• In groups with 3+ participants, `@mention` the bot, swipe-reply to one of its messages, or send a voice note as a swipe-reply to chat (e.g. `@bot /help`).",
    "",
    "*Reaction Shortcuts*",
    "• React ❌ or 🛑 on an active `⏳ Working...` progress bubble — Abort the running turn (same as `/stop`).",
    "• React 📌 on any message — Bookmark it into this session's SQLite `bookmarks` table for later recall.",
    "• React 🔁 on a previous message — Re-run / retry that message as a fresh prompt.",
  ].join("\n");
}

type GatekeeperLockedOutcome =
  | { kind: "immediate"; decision: GatekeeperDecision }
  | { kind: "deferred"; run: () => Promise<GatekeeperDecision> };

export class SessionGatekeeper {
  private readonly secretWord: string;
  private readonly registry: SessionRegistry;
  private readonly sessionExistsOnDisk: (uuid: string) => boolean | Promise<boolean>;
  private readonly onSessionPaused?: (sessionId: string) => void | Promise<void>;
  private readonly onSessionResumed?: (sessionId: string, chatJid: string) => void | Promise<void>;
  private readonly onSessionStatus?: (sessionId: string, chatJid: string) => Promise<string> | string;
  private readonly onOllamaCommand?: (command: string, chatJid: string) => Promise<string> | string;
  private readonly onStop?: (sessionId: string, chatJid: string) => Promise<string> | string;
  private readonly onCompact?: (sessionId: string, chatJid: string, instructions?: string) => Promise<string> | string;
  private readonly onThink?: (sessionId: string, chatJid: string, level?: string) => Promise<string> | string;
  private readonly onSchedules?: (sessionId: string, chatJid: string, options: SchedulesCommandOptions) => Promise<string> | string;
  private readonly onSchedulesLog?: (sessionId: string, chatJid: string, limit: number) => Promise<string> | string;
  private readonly onHistory?: (sessionId: string, chatJid: string, options: HistoryCommandOptions) => Promise<string> | string;
  private readonly audioTranscriptionEnabled: boolean;

  private readonly initRegex = /^\/init-session\s+(\S+)(?:\s+([0-9a-f-]{36}))?$/i;
  private readonly chatLocks = new Map<string, Promise<any>>();

  constructor(options: SessionGatekeeperOptions) {
    this.secretWord = options.secretWord;
    this.registry = options.registry;
    this.sessionExistsOnDisk = options.sessionExistsOnDisk;
    this.onSessionPaused = options.onSessionPaused;
    this.onSessionResumed = options.onSessionResumed;
    this.onSessionStatus = options.onSessionStatus;
    this.onOllamaCommand = options.onOllamaCommand;
    this.onStop = options.onStop;
    this.onCompact = options.onCompact;
    this.onThink = options.onThink;
    this.onSchedules = options.onSchedules;
    this.onSchedulesLog = options.onSchedulesLog;
    this.onHistory = options.onHistory;
    this.audioTranscriptionEnabled = options.audioTranscriptionEnabled ?? false;
  }

  async handleMessage(msg: {
    chatJid: string;
    senderJid: string;
    text: string;
    kind?: MessageKind;
    rawMessage?: any;
    mediaInfo?: any;
  }): Promise<GatekeeperDecision> {
    const previous = this.chatLocks.get(msg.chatJid) || Promise.resolve();
    const currentTask = (async (): Promise<GatekeeperLockedOutcome> => {
      try {
        await previous;
      } catch {
        // Ignore prior failure so subsequent messages are not blocked
      }
      return this._decideLocked(msg);
    })();

    this.chatLocks.set(msg.chatJid, currentTask);
    let outcome: GatekeeperLockedOutcome;
    try {
      outcome = await currentTask;
    } finally {
      if (this.chatLocks.get(msg.chatJid) === currentTask) {
        this.chatLocks.delete(msg.chatJid);
      }
    }

    if (outcome.kind === "deferred") {
      return outcome.run();
    }
    return outcome.decision;
  }

  private async _decideLocked(msg: {
    chatJid: string;
    senderJid: string;
    text: string;
    kind?: MessageKind;
    rawMessage?: any;
    mediaInfo?: any;
  }): Promise<GatekeeperLockedOutcome> {
    const kind: MessageKind = msg.kind ?? "text";
    const trimmed = msg.text.trim();
    const cleanCommand = trimmed.replace(/^@\S+\s*/, "").trim();
    const activeSession = this.registry.findActiveByChatJid(msg.chatJid);

    if (!activeSession) {
      // Chat is UNINITIALIZED
      if (kind === "audio") {
        return { kind: "immediate", decision: { type: "drop" } };
      }

      const match = cleanCommand.match(this.initRegex);
      if (!match) {
        return { kind: "immediate", decision: { type: "drop" } };
      }

      const [, providedSecret, providedUuid] = match;
      if (providedSecret !== this.secretWord) {
        return { kind: "immediate", decision: { type: "drop" } };
      }

      if (!providedUuid) {
        // New session
        const newUuid = crypto.randomUUID();
        this.registry.createSession(newUuid, msg.chatJid);

        return {
          kind: "immediate",
          decision: {
            type: "reply",
            text: `session started — save this id to resume it later: ${newUuid}`,
            sessionId: newUuid,
          },
        };
      } else {
        // Resume session by UUID
        const exists = await this.sessionExistsOnDisk(providedUuid);
        if (!exists) {
          // Do not leak whether UUID exists
          return { kind: "immediate", decision: { type: "drop" } };
        }

        const existingRecord = this.registry.findById(providedUuid);
        if (existingRecord && existingRecord.status === "active" && existingRecord.chatJid !== msg.chatJid) {
          // Dispose live session bound to the previous chat before rebinding to msg.chatJid
          if (this.onSessionPaused) {
            await this.onSessionPaused(providedUuid);
          }
        }
        if (existingRecord) {
          this.registry.resumeSession(providedUuid, msg.chatJid);
        } else {
          this.registry.createSession(providedUuid, msg.chatJid);
        }

        if (this.onSessionResumed) {
          await this.onSessionResumed(providedUuid, msg.chatJid);
        }

        return {
          kind: "immediate",
          decision: {
            type: "reply",
            text: `session resumed: ${providedUuid}`,
            sessionId: providedUuid,
          },
        };
      }
    }

    // Chat is ACTIVE
    if (kind === "audio") {
      if (!this.audioTranscriptionEnabled) {
        return {
          kind: "immediate",
          decision: {
            type: "reply",
            text: "Sorry, I cannot understand audio or voice notes yet. Please send a text message or image.",
            sessionId: activeSession.id,
          },
        };
      }
      return {
        kind: "immediate",
        decision: {
          type: "forward",
          text: msg.text,
          kind: "audio",
          sessionId: activeSession.id,
          rawMessage: msg.rawMessage,
          mediaInfo: msg.mediaInfo,
        },
      };
    }

    if (/^\/deinit-session$/i.test(cleanCommand)) {
      this.registry.pauseSession(activeSession.id);
      if (this.onSessionPaused) {
        await this.onSessionPaused(activeSession.id);
      }
      return {
        kind: "immediate",
        decision: {
          type: "reply",
          text: `session paused. Resume anytime with /init-session <secret> ${activeSession.id}`,
          sessionId: activeSession.id,
        },
      };
    }

    if (/^\/init-session(\s+.*)?$/i.test(cleanCommand)) {
      return {
        kind: "immediate",
        decision: {
          type: "reply",
          text: `already active. Session ID: ${activeSession.id}`,
          sessionId: activeSession.id,
        },
      };
    }

    if (/^\/help$/i.test(cleanCommand)) {
      return {
        kind: "immediate",
        decision: {
          type: "reply",
          text: formatHelpMessage(),
          sessionId: activeSession.id,
        },
      };
    }

    const historyMatch = cleanCommand.match(/^\/history(?:\s+(.*))?$/i);
    if (historyMatch) {
      const parsed = parseHistoryCommandArgs(historyMatch[1] ?? "");
      if (!parsed.ok) {
        return {
          kind: "immediate",
          decision: {
            type: "reply",
            text: parsed.usage,
            sessionId: activeSession.id,
          },
        };
      }
      const sessionId = activeSession.id;
      return {
        kind: "deferred",
        run: async () => {
          const text = this.onHistory
            ? await this.onHistory(sessionId, msg.chatJid, parsed.options)
            : "Session history is not configured for this session.";
          return { type: "reply", text, sessionId };
        },
      };
    }

    const schedulesMatch = cleanCommand.match(/^\/schedules(?:\s+(.*))?$/i);
    if (schedulesMatch) {
      const arg = schedulesMatch[1]?.trim() || "";
      let includeInactive = false;
      let includePrompt = false;
      if (arg) {
        for (const token of arg.split(/\s+/)) {
          const lower = token.toLowerCase();
          if (lower === "--inactive") {
            includeInactive = true;
          } else if (lower === "--prompt") {
            includePrompt = true;
          } else {
            return {
              kind: "immediate",
              decision: {
                type: "reply",
                text: "Usage: /schedules [--inactive] [--prompt]",
                sessionId: activeSession.id,
              },
            };
          }
        }
      }
      const sessionId = activeSession.id;
      const options: SchedulesCommandOptions = { includeInactive, includePrompt };
      return {
        kind: "deferred",
        run: async () => {
          const text = this.onSchedules
            ? await this.onSchedules(sessionId, msg.chatJid, options)
            : "Schedule listing is not configured for this session.";
          return { type: "reply", text, sessionId };
        },
      };
    }

    const schedulesLogMatch = cleanCommand.match(/^\/schedules-log(?:\s+(.*))?$/i);
    if (schedulesLogMatch) {
      const arg = schedulesLogMatch[1]?.trim() || "";
      let limit = 20;
      if (arg) {
        const parsedMatch = arg.match(/^(?:-n(?:\s+|=))?(\d+)$/i);
        const parsed = parsedMatch ? Number.parseInt(parsedMatch[1], 10) : Number.NaN;
        if (!Number.isFinite(parsed) || parsed < 1) {
          return {
            kind: "immediate",
            decision: {
              type: "reply",
              text: "Usage: /schedules-log [-n <count>] (default 20, max 200, e.g. /schedules-log -n 100)",
              sessionId: activeSession.id,
            },
          };
        }
        limit = Math.min(200, parsed);
      }
      const sessionId = activeSession.id;
      return {
        kind: "deferred",
        run: async () => {
          const text = this.onSchedulesLog
            ? await this.onSchedulesLog(sessionId, msg.chatJid, limit)
            : "Schedule run logs are not configured for this session.";
          return { type: "reply", text, sessionId };
        },
      };
    }

    if (/^\/session$/i.test(cleanCommand)) {
      if (this.onSessionStatus) {
        const sessionId = activeSession.id;
        return {
          kind: "deferred",
          run: async () => {
            const text = await this.onSessionStatus!(sessionId, msg.chatJid);
            return { type: "reply", text, sessionId };
          },
        };
      }
      return {
        kind: "immediate",
        decision: {
          type: "reply",
          text: `Active Session ID: ${activeSession.id}`,
          sessionId: activeSession.id,
        },
      };
    }

    const ollamaMatch = cleanCommand.match(/^\/ollama(?:-([a-z]+))?(?:\s+(.*))?$/i);
    if (ollamaMatch) {
      if (this.onOllamaCommand) {
        const sessionId = activeSession.id;
        return {
          kind: "deferred",
          run: async () => {
            const text = await this.onOllamaCommand!(cleanCommand, msg.chatJid);
            return { type: "reply", text, sessionId };
          },
        };
      }
    }

    if (/^\/(?:stop|cancel)$/i.test(cleanCommand)) {
      const sessionId = activeSession.id;
      return {
        kind: "deferred",
        run: async () => {
          const text = this.onStop
            ? await this.onStop(sessionId, msg.chatJid)
            : "Nothing is currently running.";
          return { type: "reply", text, sessionId };
        },
      };
    }

    const compactMatch = cleanCommand.match(/^\/compact(?:\s+(.*))?$/i);
    if (compactMatch) {
      const instructions = compactMatch[1]?.trim() || undefined;
      const sessionId = activeSession.id;
      return {
        kind: "deferred",
        run: async () => {
          const text = this.onCompact
            ? await this.onCompact(sessionId, msg.chatJid, instructions)
            : "Compaction is not configured for this session.";
          return { type: "reply", text, sessionId };
        },
      };
    }

    const thinkMatch = cleanCommand.match(/^\/think(?:\s+(.*))?$/i);
    if (thinkMatch) {
      const level = thinkMatch[1]?.trim() || undefined;
      const sessionId = activeSession.id;
      return {
        kind: "deferred",
        run: async () => {
          const text = this.onThink
            ? await this.onThink(sessionId, msg.chatJid, level)
            : "Thinking level control is not configured.";
          return { type: "reply", text, sessionId };
        },
      };
    }

    const steerMatch = cleanCommand.match(/^\/steer(?:\s+(.*))?$/i);
    if (steerMatch) {
      const steerText = steerMatch[1]?.trim();
      if (!steerText) {
        return {
          kind: "immediate",
          decision: {
            type: "reply",
            text: "Please provide steering instructions, e.g. /steer you can stop now and summarize.",
            sessionId: activeSession.id,
          },
        };
      }
      return {
        kind: "immediate",
        decision: {
          type: "steer",
          sessionId: activeSession.id,
          text: steerText,
        },
      };
    }

    // Forward message to Pi agent
    this.registry.touchSession(activeSession.id);
    return {
      kind: "immediate",
      decision: {
        type: "forward",
        sessionId: activeSession.id,
        text: msg.text,
        kind,
        rawMessage: msg.rawMessage,
        mediaInfo: msg.mediaInfo,
      },
    };
  }
}
