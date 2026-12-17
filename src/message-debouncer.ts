import type { ImageContent, SessionPreambleInfo } from "./agent-session-manager.js";

export interface DebouncedTurnPayload {
  attributedPrompt: string;
  images?: ImageContent[];
  preambleInfo?: Partial<SessionPreambleInfo>;
  messageKey?: any;
}

export interface FlushedDebounceBatch {
  sessionId: string;
  chatJid: string;
  combinedPrompt: string;
  images?: ImageContent[];
  preambleInfo?: Partial<SessionPreambleInfo>;
  messageKeys?: any | any[];
  count: number;
}

export interface ReservedDebounceSlot {
  commit: (payload: DebouncedTurnPayload) => void;
  abort: () => void;
}

interface SlotItem {
  state: "pending" | "ready" | "aborted";
  payload?: DebouncedTurnPayload;
}

interface PendingBatch {
  sessionId: string;
  chatJid: string;
  startedAt: number;
  lastActivityAt: number;
  items: SlotItem[];
  timer: ReturnType<typeof setTimeout> | null;
}

export interface MessageDebouncerOptions {
  debounceMs: number;
  maxWaitMs?: number;
  onFlush: (batch: FlushedDebounceBatch) => Promise<void>;
  onError?: (err: unknown, sessionId: string, chatJid?: string) => void;
}

/**
 * Formats one or more attributed user prompts into a single coherent prompt payload.
 */
export function formatCoalescedPrompts(prompts: string[]): string {
  if (prompts.length <= 1) {
    return prompts[0] ?? "";
  }
  const header = `[${prompts.length} messages arrived together — address all of them in a single cohesive response:]`;
  const sections = prompts.map(
    (prompt, index) => `--- Message ${index + 1} of ${prompts.length} ---\n${prompt}`
  );
  return `${header}\n\n${sections.join("\n\n")}`;
}

/**
 * Coalesces rapid bursts of inbound addressed messages per active session using a sliding
 * debounce window bounded by `maxWaitMs`, while preserving arrival order across async media slots.
 */
export class MessageDebouncer {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly onFlush: (batch: FlushedDebounceBatch) => Promise<void>;
  private readonly onError?: (err: unknown, sessionId: string, chatJid?: string) => void;
  private readonly batches = new Map<string, PendingBatch>();

  constructor(options: MessageDebouncerOptions) {
    this.debounceMs = Math.max(0, options.debounceMs);
    this.maxWaitMs = Math.max(this.debounceMs, options.maxWaitMs ?? Math.max(this.debounceMs * 5, 10_000));
    this.onFlush = options.onFlush;
    this.onError = options.onError;
  }

  /**
   * Reserves an ordered slot in the session's current batch before async work (such as media
   * downloads) starts, preventing out-of-order delivery or premature flushes.
   */
  reserve(sessionId: string, chatJid: string): ReservedDebounceSlot {
    const now = Date.now();
    let batch = this.batches.get(sessionId);

    if (batch && batch.chatJid !== chatJid) {
      this.cancelBatch(batch);
      batch = undefined;
    }

    if (!batch) {
      batch = {
        sessionId,
        chatJid,
        startedAt: now,
        lastActivityAt: now,
        items: [],
        timer: null,
      };
      this.batches.set(sessionId, batch);
    } else {
      batch.lastActivityAt = now;
    }

    const slot: SlotItem = { state: "pending" };
    batch.items.push(slot);
    this.scheduleTimer(batch);

    const capturedBatch = batch;
    return {
      commit: (payload: DebouncedTurnPayload) => {
        if (this.batches.get(sessionId) !== capturedBatch || slot.state !== "pending") {
          return;
        }
        slot.state = "ready";
        slot.payload = payload;
        capturedBatch.lastActivityAt = Date.now();
        this.scheduleTimer(capturedBatch);
      },
      abort: () => {
        if (this.batches.get(sessionId) !== capturedBatch || slot.state !== "pending") {
          return;
        }
        slot.state = "aborted";
        if (capturedBatch.items.every((item) => item.state === "aborted")) {
          this.cancelBatch(capturedBatch);
          return;
        }
        this.scheduleTimer(capturedBatch);
      },
    };
  }

  /**
   * Synchronously enqueues an already-prepared prompt payload into the session's batch.
   */
  enqueue(sessionId: string, chatJid: string, payload: DebouncedTurnPayload): void {
    this.reserve(sessionId, chatJid).commit(payload);
  }

  hasPending(sessionId: string): boolean {
    return this.batches.has(sessionId);
  }

  cancelSession(sessionId: string): void {
    const batch = this.batches.get(sessionId);
    if (batch) {
      this.cancelBatch(batch);
    }
  }

  cancelByChatJid(chatJid: string): void {
    for (const batch of Array.from(this.batches.values())) {
      if (batch.chatJid === chatJid) {
        this.cancelBatch(batch);
      }
    }
  }

  cancelAll(): void {
    for (const batch of Array.from(this.batches.values())) {
      this.cancelBatch(batch);
    }
  }

  private cancelBatch(batch: PendingBatch): void {
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (this.batches.get(batch.sessionId) === batch) {
      this.batches.delete(batch.sessionId);
    }
  }

  private scheduleTimer(batch: PendingBatch): void {
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (this.batches.get(batch.sessionId) !== batch) {
      return;
    }
    // Wait until all in-flight reserved slots (e.g. media downloads) either commit or abort
    if (batch.items.some((item) => item.state === "pending")) {
      return;
    }

    const now = Date.now();
    const delayUntilQuiet = Math.max(0, batch.lastActivityAt + this.debounceMs - now);
    const delayUntilMaxWait = Math.max(0, batch.startedAt + this.maxWaitMs - now);
    const delay = Math.min(delayUntilQuiet, delayUntilMaxWait);

    batch.timer = setTimeout(() => {
      void this.flushBatch(batch);
    }, delay);
  }

  private async flushBatch(batch: PendingBatch): Promise<void> {
    if (this.batches.get(batch.sessionId) !== batch) {
      return;
    }
    if (batch.items.some((item) => item.state === "pending")) {
      return;
    }

    batch.timer = null;
    this.batches.delete(batch.sessionId);

    const readyPayloads = batch.items
      .filter((item): item is { state: "ready"; payload: DebouncedTurnPayload } =>
        item.state === "ready" && Boolean(item.payload)
      )
      .map((item) => item.payload);

    if (readyPayloads.length === 0) {
      return;
    }

    const combinedPrompt = formatCoalescedPrompts(readyPayloads.map((p) => p.attributedPrompt));
    const mergedImages: ImageContent[] = [];
    const messageKeys: any[] = [];
    let preambleInfo: Partial<SessionPreambleInfo> | undefined;

    for (const payload of readyPayloads) {
      if (payload.images && payload.images.length > 0) {
        mergedImages.push(...payload.images);
      }
      if (payload.preambleInfo !== undefined) {
        preambleInfo = payload.preambleInfo;
      }
      if (payload.messageKey !== undefined) {
        messageKeys.push(payload.messageKey);
      }
    }

    const resolvedKeys =
      messageKeys.length === 0 ? undefined : messageKeys.length === 1 ? messageKeys[0] : messageKeys;

    try {
      await this.onFlush({
        sessionId: batch.sessionId,
        chatJid: batch.chatJid,
        combinedPrompt,
        images: mergedImages.length > 0 ? mergedImages : undefined,
        preambleInfo,
        messageKeys: resolvedKeys,
        count: readyPayloads.length,
      });
    } catch (err) {
      this.onError?.(err, batch.sessionId, batch.chatJid);
    }
  }
}
