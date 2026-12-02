import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { HooksDatabase } from "../src/hooks-db.js";

describe("HooksDatabase", () => {
  let db: HooksDatabase;

  beforeEach(() => {
    db = new HooksDatabase(new Database(":memory:"));
  });

  afterEach(() => {
    db.close();
  });

  it("creates once and persistent hooks and lists active hooks in order", () => {
    const h1 = db.createHook({
      id: "hk_00000000000000000000000000000001",
      label: "build-job",
      mode: "once",
      prompt: "Summarize build output",
      cooldownSeconds: 0,
      maxFires: 1,
      notifyOnTimeout: false,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const h2 = db.createHook({
      id: "hk_00000000000000000000000000000002",
      label: "log-watcher",
      mode: "persistent",
      prompt: "Inspect new alert",
      cooldownSeconds: 15,
      maxFires: 5,
      notifyOnTimeout: true,
      expiresAt: new Date(Date.now() + 7200_000).toISOString(),
    });

    expect(h1.status).toBe("active");
    expect(h1.fireCount).toBe(0);
    expect(h2.mode).toBe("persistent");
    expect(h2.notifyOnTimeout).toBe(1);

    const active = db.listActiveHooks();
    expect(active.map((h) => h.id)).toEqual([h1.id, h2.id]);
  });

  it("consumes a once hook atomically on first recordFire", () => {
    const id = "hk_00000000000000000000000000000003";
    db.createHook({
      id,
      mode: "once",
      prompt: "Done",
      cooldownSeconds: 0,
      maxFires: 1,
      notifyOnTimeout: false,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const firedAt = new Date().toISOString();
    const updated = db.recordFire(id, firedAt);
    expect(updated).not.toBeNull();
    expect(updated!.fireCount).toBe(1);
    expect(updated!.lastFiredAt).toBe(firedAt);
    expect(updated!.status).toBe("consumed");
    expect(db.listActiveHooks()).toHaveLength(0);

    // Second recordFire returns null because hook is no longer active
    expect(db.recordFire(id, new Date().toISOString())).toBeNull();
  });

  it("keeps persistent hook active until maxFires is reached", () => {
    const id = "hk_00000000000000000000000000000004";
    db.createHook({
      id,
      mode: "persistent",
      prompt: "Handle event",
      cooldownSeconds: 10,
      maxFires: 2,
      notifyOnTimeout: false,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const first = db.recordFire(id, "2026-12-02T10:00:00.000Z");
    expect(first!.fireCount).toBe(1);
    expect(first!.status).toBe("active");

    const second = db.recordFire(id, "2026-12-02T10:01:00.000Z");
    expect(second!.fireCount).toBe(2);
    expect(second!.status).toBe("consumed");
  });

  it("transitions active hooks to cancelled and expired cleanly without affecting consumed hooks", () => {
    const id1 = "hk_00000000000000000000000000000005";
    const id2 = "hk_00000000000000000000000000000006";
    const id3 = "hk_00000000000000000000000000000007";

    for (const id of [id1, id2, id3]) {
      db.createHook({
        id,
        mode: "once",
        prompt: "p",
        cooldownSeconds: 0,
        maxFires: 1,
        notifyOnTimeout: true,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
    }

    expect(db.cancelHook(id1)).toBe(true);
    expect(db.cancelHook(id1)).toBe(false);
    expect(db.getHook(id1)!.status).toBe("cancelled");

    expect(db.markExpired(id2)).toBe(true);
    expect(db.markExpired(id2)).toBe(false);
    expect(db.getHook(id2)!.status).toBe("expired");

    db.recordFire(id3, new Date().toISOString());
    expect(db.markExpired(id3)).toBe(false);
    expect(db.cancelHook(id3)).toBe(false);
    expect(db.getHook(id3)!.status).toBe("consumed");
  });

  it("persists and drains pending paused-session catch-up events in order", () => {
    const id = "hk_00000000000000000000000000000008";
    db.createHook({
      id,
      mode: "persistent",
      prompt: "handle",
      cooldownSeconds: 0,
      maxFires: null,
      notifyOnTimeout: false,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const e1 = db.enqueuePendingEvent({
      id: "evt-1",
      hookId: id,
      reason: "triggered",
      promptText: "First payload",
    });
    const e2 = db.enqueuePendingEvent({
      id: "evt-2",
      hookId: id,
      reason: "timeout",
      promptText: "Timeout notice",
    });

    expect(e1.deliveredAt).toBeNull();
    const undelivered = db.listUndeliveredEvents();
    expect(undelivered.map((e) => e.id)).toEqual(["evt-1", "evt-2"]);

    db.markEventDelivered(e1.id, "2026-12-02T10:05:00.000Z");
    const remaining = db.listUndeliveredEvents();
    expect(remaining.map((e) => e.id)).toEqual(["evt-2"]);

    db.markEventDelivered(e2.id, "2026-12-02T10:05:01.000Z");
    expect(db.listUndeliveredEvents()).toHaveLength(0);
  });
});
