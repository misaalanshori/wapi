import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  MessageDebouncer,
  formatCoalescedPrompts,
  type FlushedDebounceBatch,
} from "../src/message-debouncer.js";

describe("MessageDebouncer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes a single message unchanged after the debounce window", async () => {
    const flushed: FlushedDebounceBatch[] = [];
    const debouncer = new MessageDebouncer({
      debounceMs: 2000,
      onFlush: async (batch) => {
        flushed.push(batch);
      },
    });

    const key1 = { remoteJid: "dm@s.whatsapp.net", id: "msg-1", fromMe: false };
    debouncer.enqueue("sess-1", "dm@s.whatsapp.net", {
      attributedPrompt: "[From: Isa]: Check this please",
      messageKey: key1,
    });

    expect(debouncer.hasPending("sess-1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1999);
    expect(flushed).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(debouncer.hasPending("sess-1")).toBe(false);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toEqual({
      sessionId: "sess-1",
      chatJid: "dm@s.whatsapp.net",
      combinedPrompt: "[From: Isa]: Check this please",
      images: undefined,
      preambleInfo: undefined,
      messageKeys: key1,
      count: 1,
    });
  });

  it("coalesces a sliding-window burst of messages, images, and messageKeys in order", async () => {
    const flushed: FlushedDebounceBatch[] = [];
    const debouncer = new MessageDebouncer({
      debounceMs: 2000,
      onFlush: async (batch) => {
        flushed.push(batch);
      },
    });

    const keys = [1, 2, 3, 4].map((n) => ({ remoteJid: "grp@g.us", id: `m-${n}`, fromMe: false }));
    debouncer.enqueue("sess-burst", "grp@g.us", {
      attributedPrompt: "[From: Alice]: first",
      images: [{ type: "image", data: "img1", mimeType: "image/jpeg" }],
      messageKey: keys[0],
    });

    await vi.advanceTimersByTimeAsync(400);
    debouncer.enqueue("sess-burst", "grp@g.us", {
      attributedPrompt: "[From: Alice]: second",
      messageKey: keys[1],
    });

    await vi.advanceTimersByTimeAsync(500);
    debouncer.enqueue("sess-burst", "grp@g.us", {
      attributedPrompt: "[From: Bob]: third",
      images: [{ type: "image", data: "img3", mimeType: "image/png" }],
      messageKey: keys[2],
    });

    await vi.advanceTimersByTimeAsync(400);
    debouncer.enqueue("sess-burst", "grp@g.us", {
      attributedPrompt: "[From: Alice]: fourth",
      messageKey: keys[3],
    });

    // At t=2000ms (1300ms + 700ms), sliding window must NOT have flushed yet
    await vi.advanceTimersByTimeAsync(700);
    expect(flushed).toHaveLength(0);

    // At t=3299ms (1ms before window ends), still pending
    await vi.advanceTimersByTimeAsync(1299);
    expect(flushed).toHaveLength(0);

    // At t=3300ms (2000ms after last message at 1300ms), flushes once
    await vi.advanceTimersByTimeAsync(1);
    expect(flushed).toHaveLength(1);

    const batch = flushed[0];
    expect(batch.count).toBe(4);
    expect(batch.messageKeys).toEqual(keys);
    expect(batch.images).toEqual([
      { type: "image", data: "img1", mimeType: "image/jpeg" },
      { type: "image", data: "img3", mimeType: "image/png" },
    ]);
    expect(batch.combinedPrompt).toBe(
      formatCoalescedPrompts([
        "[From: Alice]: first",
        "[From: Alice]: second",
        "[From: Bob]: third",
        "[From: Alice]: fourth",
      ])
    );
    expect(batch.combinedPrompt).toContain(
      "[4 messages arrived together — address all of them in a single cohesive response:]"
    );
    expect(batch.combinedPrompt).toContain("--- Message 1 of 4 ---");
    expect(batch.combinedPrompt).toContain("--- Message 4 of 4 ---");
  });

  it("preserves arrival order via reserve()/commit() even when earlier media download finishes late", async () => {
    const flushed: FlushedDebounceBatch[] = [];
    const debouncer = new MessageDebouncer({
      debounceMs: 2000,
      onFlush: async (batch) => {
        flushed.push(batch);
      },
    });

    const slowSlot = debouncer.reserve("sess-media", "dm@s.whatsapp.net");
    await vi.advanceTimersByTimeAsync(50);
    const fastSlot = debouncer.reserve("sess-media", "dm@s.whatsapp.net");
    fastSlot.commit({
      attributedPrompt: "[From: Isa]: Here is the context",
      messageKey: { id: "k-text" },
    });

    // At t=2500ms, fastSlot's 2s timer would have expired, but slowSlot is still pending!
    await vi.advanceTimersByTimeAsync(2450);
    expect(flushed).toHaveLength(0);

    slowSlot.commit({
      attributedPrompt: "[From: Isa]: [Attached Image]",
      images: [{ type: "image", data: "slow-img", mimeType: "image/jpeg" }],
      messageKey: { id: "k-img" },
    });

    // Window runs from last commit (t=2500ms) -> flushes at t=4500ms
    await vi.advanceTimersByTimeAsync(1999);
    expect(flushed).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(flushed).toHaveLength(1);
    expect(flushed[0].count).toBe(2);
    expect(flushed[0].messageKeys).toEqual([{ id: "k-img" }, { id: "k-text" }]);
    const idxImg = flushed[0].combinedPrompt.indexOf("--- Message 1 of 2 ---");
    const idxText = flushed[0].combinedPrompt.indexOf("--- Message 2 of 2 ---");
    expect(idxImg).toBeGreaterThan(-1);
    expect(idxText).toBeGreaterThan(idxImg);
    expect(flushed[0].combinedPrompt.slice(idxImg, idxText)).toContain("[Attached Image]");
    expect(flushed[0].combinedPrompt.slice(idxText)).toContain("Here is the context");
  });

  it("recovers cleanly when reserved slots abort", async () => {
    const flushed: FlushedDebounceBatch[] = [];
    const debouncer = new MessageDebouncer({
      debounceMs: 2000,
      onFlush: async (batch) => {
        flushed.push(batch);
      },
    });

    // Case 1: One slot aborts while another commits
    const badSlot = debouncer.reserve("sess-partial-abort", "dm@s.whatsapp.net");
    await vi.advanceTimersByTimeAsync(50);
    debouncer.enqueue("sess-partial-abort", "dm@s.whatsapp.net", {
      attributedPrompt: "[From: Isa]: survivor",
      messageKey: { id: "k-ok" },
    });

    await vi.advanceTimersByTimeAsync(250);
    badSlot.abort();

    await vi.advanceTimersByTimeAsync(1950);
    expect(flushed).toHaveLength(1);
    expect(flushed[0].count).toBe(1);
    expect(flushed[0].combinedPrompt).toBe("[From: Isa]: survivor");

    // Case 2: All slots abort -> batch is deleted and never flushes
    const onlySlot = debouncer.reserve("sess-all-abort", "dm@s.whatsapp.net");
    expect(debouncer.hasPending("sess-all-abort")).toBe(true);
    onlySlot.abort();
    expect(debouncer.hasPending("sess-all-abort")).toBe(false);

    await vi.advanceTimersByTimeAsync(5000);
    expect(flushed).toHaveLength(1);
  });

  it("enforces bounded maxWaitMs so continuous bursts cannot starve indefinitely", async () => {
    const flushed: FlushedDebounceBatch[] = [];
    const debouncer = new MessageDebouncer({
      debounceMs: 2000,
      maxWaitMs: 5000,
      onFlush: async (batch) => {
        flushed.push(batch);
      },
    });

    // Enqueue at t=0, 1500, 3000, 4500 -> sliding window alone would push past 5000 to 6500
    debouncer.enqueue("sess-cap", "dm@s.whatsapp.net", { attributedPrompt: "m1" });
    await vi.advanceTimersByTimeAsync(1500);
    debouncer.enqueue("sess-cap", "dm@s.whatsapp.net", { attributedPrompt: "m2" });
    await vi.advanceTimersByTimeAsync(1500);
    debouncer.enqueue("sess-cap", "dm@s.whatsapp.net", { attributedPrompt: "m3" });
    await vi.advanceTimersByTimeAsync(1500);
    debouncer.enqueue("sess-cap", "dm@s.whatsapp.net", { attributedPrompt: "m4" });

    // At t=4999ms not flushed yet
    await vi.advanceTimersByTimeAsync(499);
    expect(flushed).toHaveLength(0);

    // At t=5000ms (maxWaitMs ceiling), flushes all 4 messages
    await vi.advanceTimersByTimeAsync(1);
    expect(flushed).toHaveLength(1);
    expect(flushed[0].count).toBe(4);
  });

  it("cancels pending batches via cancelSession, cancelByChatJid, and cancelAll", async () => {
    const flushed: FlushedDebounceBatch[] = [];
    const debouncer = new MessageDebouncer({
      debounceMs: 2000,
      onFlush: async (batch) => {
        flushed.push(batch);
      },
    });

    debouncer.enqueue("s1", "c1@g.us", { attributedPrompt: "one" });
    debouncer.enqueue("s2", "c2@g.us", { attributedPrompt: "two" });
    debouncer.enqueue("s3", "c3@g.us", { attributedPrompt: "three" });

    debouncer.cancelSession("s1");
    debouncer.cancelByChatJid("c2@g.us");
    expect(debouncer.hasPending("s1")).toBe(false);
    expect(debouncer.hasPending("s2")).toBe(false);
    expect(debouncer.hasPending("s3")).toBe(true);

    debouncer.cancelAll();
    expect(debouncer.hasPending("s3")).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(flushed).toHaveLength(0);
  });
});
