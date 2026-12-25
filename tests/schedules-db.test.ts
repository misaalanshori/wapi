import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { SchedulesDatabase } from "../src/schedules-db.js";
import fs from "fs/promises";
import path from "path";
import os from "os";

describe("SchedulesDatabase", () => {
  let tmpDir: string;
  let dbPath: string;
  let db: SchedulesDatabase;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-sched-"));
    dbPath = path.join(tmpDir, "schedules.sqlite");
    db = new SchedulesDatabase(dbPath);
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("creates and retrieves a one-shot schedule", () => {
    const record = db.createSchedule({
      id: "sched-1",
      label: "Test Reminder",
      kind: "once",
      prompt: "Remind me to call John",
      nextFireAt: new Date(Date.now() + 60_000).toISOString(),
    });

    expect(record.id).toBe("sched-1");
    expect(record.enabled).toBe(1);
    expect(record.kind).toBe("once");

    const retrieved = db.getSchedule("sched-1");
    expect(retrieved?.prompt).toBe("Remind me to call John");
  });

  it("creates and retrieves a recurring schedule", () => {
    const record = db.createSchedule({
      id: "sched-2",
      label: "Morning Briefing",
      kind: "recurring",
      cronExpr: "0 8 * * *",
      prompt: "Give me a daily morning update",
      nextFireAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    expect(record.kind).toBe("recurring");
    expect(record.cronExpr).toBe("0 8 * * *");
  });

  it("lists all enabled schedules", () => {
    db.createSchedule({
      id: "sched-a",
      kind: "once",
      prompt: "Task A",
      nextFireAt: new Date().toISOString(),
    });
    db.createSchedule({
      id: "sched-b",
      kind: "once",
      prompt: "Task B",
      nextFireAt: new Date().toISOString(),
    });

    expect(db.listEnabledSchedules()).toHaveLength(2);

    db.cancelSchedule("sched-a");
    expect(db.listEnabledSchedules()).toHaveLength(1);
    expect(db.listEnabledSchedules()[0].id).toBe("sched-b");
  });

  it("updates schedule on fire", () => {
    db.createSchedule({
      id: "sched-once",
      kind: "once",
      prompt: "Task Once",
      nextFireAt: new Date().toISOString(),
    });

    const fireTime = new Date().toISOString();
    db.markFired("sched-once", fireTime, null); // disabled once fired

    const updated = db.getSchedule("sched-once");
    expect(updated?.enabled).toBe(0);
    expect(updated?.lastFiredAt).toBe(fireTime);
  });

  it("upgrades a legacy schedules.sqlite additively without losing existing schedules", async () => {
    const legacyPath = path.join(tmpDir, "legacy.sqlite");
    const raw = new Database(legacyPath);
    raw.exec(`
      CREATE TABLE schedules (
        id             TEXT PRIMARY KEY,
        label          TEXT,
        kind           TEXT NOT NULL CHECK (kind IN ('once','recurring')),
        cron_expr      TEXT,
        prompt         TEXT NOT NULL,
        created_at     TEXT NOT NULL,
        next_fire_at   TEXT NOT NULL,
        last_fired_at  TEXT,
        enabled        INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO schedules (id, label, kind, cron_expr, prompt, created_at, next_fire_at, last_fired_at, enabled)
      VALUES ('legacy-1', 'Old Job', 'recurring', '0 9 * * *', 'Say hi', '2026-01-01T00:00:00.000Z', '2026-01-02T02:00:00.000Z', NULL, 1);
    `);
    raw.close();

    const migrated = new SchedulesDatabase(legacyPath);
    try {
      const existing = migrated.getSchedule("legacy-1");
      expect(existing?.label).toBe("Old Job");
      expect(existing?.prompt).toBe("Say hi");
      expect(migrated.listRuns()).toEqual([]);

      const runId = migrated.recordRunStart({
        scheduleId: "legacy-1",
        label: "Old Job",
        kind: "recurring",
        triggerType: "scheduled",
        firedAt: "2026-01-02T02:00:00.000Z",
      });
      migrated.completeRun(runId, {
        status: "succeeded",
        durationMs: 120,
      });

      const runs = migrated.listRuns({ scheduleId: "legacy-1" });
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe("succeeded");
      expect(runs[0].durationMs).toBe(120);
    } finally {
      migrated.close();
    }
  });

  it("lists all schedules (active and inactive), records skipped/failed runs, and prunes old logs", () => {
    db.createSchedule({
      id: "s-active",
      label: "Active",
      kind: "once",
      prompt: "Active task",
      nextFireAt: "2026-02-01T00:00:00.000Z",
    });
    db.createSchedule({
      id: "s-done",
      label: "Done",
      kind: "once",
      prompt: "Done task",
      nextFireAt: "2026-01-01T00:00:00.000Z",
    });
    db.cancelSchedule("s-done");

    const all = db.listAllSchedules();
    expect(all.map((s) => s.id)).toEqual(["s-active", "s-done"]);

    const id1 = db.recordRunStart({
      scheduleId: "s-active",
      label: "Active",
      kind: "once",
      triggerType: "scheduled",
      firedAt: "2026-01-01T00:00:01.000Z",
      maxRuns: 3,
    });
    db.completeRun(id1, { status: "failed", durationMs: 45, error: "boom" });

    db.recordSkippedRun({
      scheduleId: "s-active",
      label: "Active",
      kind: "once",
      triggerType: "skipped_paused",
      firedAt: "2026-01-01T00:00:02.000Z",
      note: "Session paused",
      maxRuns: 3,
    });
    db.recordRunStart({
      scheduleId: "s-done",
      label: "Done",
      kind: "once",
      triggerType: "catch_up",
      firedAt: "2026-01-01T00:00:03.000Z",
      maxRuns: 3,
    });
    db.recordSkippedRun({
      scheduleId: "s-done",
      label: "Done",
      kind: "once",
      triggerType: "missed_restart",
      firedAt: "2026-01-01T00:00:04.000Z",
      maxRuns: 3,
    });

    const runs = db.listRuns({ limit: 10 });
    expect(runs).toHaveLength(3);
    expect(runs[0].triggerType).toBe("missed_restart");
    expect(runs[1].triggerType).toBe("catch_up");
    expect(runs[2].triggerType).toBe("skipped_paused");
    expect(db.listRuns({ scheduleId: "s-done" })).toHaveLength(2);
  });
});
