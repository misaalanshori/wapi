import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { SchedulerEngine } from "../../src/scheduler-engine.js";
import { SchedulesDatabase } from "../../src/schedules-db.js";
import { SessionRegistry } from "../../src/session-registry.js";

describe("SchedulerEngine State Machine Regression Suite", () => {
  let tmpDir: string;
  let registryDb: Database.Database;
  let registry: SessionRegistry;
  let engine: SchedulerEngine;
  let dispatched: Array<{ sessionId: string; chatJid: string; scheduleId: string; prompt: string }>;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-sched-sm-"));
    registryDb = new Database(":memory:");
    registry = new SessionRegistry(registryDb);
    dispatched = [];
  });

  afterEach(async () => {
    engine?.stop();
    registryDb.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1.1 preserves one-shot schedule that becomes due while session is paused and fires it on catchUpSession", async () => {
    const sessionId = "sess-paused-once";
    const chatJid = "chat-paused@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);
    await fs.mkdir(path.join(tmpDir, "sessions", sessionId), { recursive: true });

    engine = new SchedulerEngine({
      dataDir: tmpDir,
      registry,
      tz: "UTC",
      onFire: async (item) => {
        dispatched.push(item);
      },
    });

    await engine.createSchedule(sessionId, {
      kind: "once",
      label: "Paused Reminder",
      prompt: "Call mom",
      runInSeconds: 0.05,
    });

    registry.pauseSession(sessionId);

    // Wait past fire time so tick() processes the due schedule while paused
    await new Promise((r) => setTimeout(r, 120));
    expect(dispatched).toHaveLength(0);

    // Resume and catch up
    registry.resumeSession(sessionId, chatJid);
    await engine.catchUpSession(sessionId);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].prompt).toContain("(catch-up)");
    expect(dispatched[0].prompt).toContain("Call mom");
  });

  it("1.2 serializes tick() and prevents catchUpSession() from double-firing an in-flight schedule", async () => {
    const sessionId = "sess-reentrant";
    const chatJid = "chat-reentrant@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);
    await fs.mkdir(path.join(tmpDir, "sessions", sessionId), { recursive: true });

    let releaseFirstFire!: () => void;
    const firstFireGate = new Promise<void>((resolve) => {
      releaseFirstFire = resolve;
    });
    let inFlightCount = 0;
    let maxConcurrent = 0;

    engine = new SchedulerEngine({
      dataDir: tmpDir,
      registry,
      tz: "UTC",
      onFire: async (item) => {
        inFlightCount++;
        maxConcurrent = Math.max(maxConcurrent, inFlightCount);
        try {
          dispatched.push(item);
          if (item.prompt.includes("Job 1")) {
            await firstFireGate;
          }
        } finally {
          inFlightCount--;
        }
      },
    });

    await engine.createSchedule(sessionId, {
      kind: "once",
      prompt: "Job 1",
      runInSeconds: 0.02,
    });
    await engine.createSchedule(sessionId, {
      kind: "once",
      prompt: "Job 2",
      runInSeconds: 0.02,
    });

    // Wait until Job 1 is actively awaiting inside onFire
    await new Promise((r) => setTimeout(r, 60));
    expect(dispatched.filter((d) => d.prompt.includes("Job 1"))).toHaveLength(1);

    // Trigger armTimer() via createSchedule AND catchUpSession() while Job 1 is in flight
    await engine.createSchedule(sessionId, {
      kind: "once",
      prompt: "Job 3 later",
      runInSeconds: 60,
    });
    await engine.catchUpSession(sessionId);

    // Release Job 1 and allow Job 2 to finish
    releaseFirstFire();
    await new Promise((r) => setTimeout(r, 80));

    expect(maxConcurrent).toBe(1);
    expect(dispatched.filter((d) => d.prompt.includes("Job 1"))).toHaveLength(1);
    expect(dispatched.filter((d) => d.prompt.includes("Job 2"))).toHaveLength(1);
  });

  it("1.3a does not re-arm timer or refill heap if stop() is called while recurring tick() awaits onFire", async () => {
    const sessionId = "sess-stop-race";
    const chatJid = "chat-stop@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);
    await fs.mkdir(path.join(tmpDir, "sessions", sessionId), { recursive: true });

    let releaseFire!: () => void;
    const fireGate = new Promise<void>((resolve) => {
      releaseFire = resolve;
    });

    engine = new SchedulerEngine({
      dataDir: tmpDir,
      registry,
      tz: "UTC",
      minScheduleIntervalSeconds: 1,
      onFire: async (item) => {
        dispatched.push(item);
        await fireGate;
      },
    });

    // Seed a recurring schedule directly with nextFireAt in the past so start() -> tick() fires immediately
    const db = new SchedulesDatabase(path.join(tmpDir, "sessions", sessionId, "schedules.sqlite"));
    db.createSchedule({
      id: "rec-stop",
      kind: "recurring",
      cronExpr: "* * * * *",
      prompt: "Recurring heartbeat",
      nextFireAt: new Date(Date.now() + 20).toISOString(),
    });
    db.close();

    await engine.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(dispatched).toHaveLength(1);

    // Stop while onFire is awaiting
    engine.stop();
    releaseFire();
    await new Promise((r) => setTimeout(r, 30));

    expect((engine as any).timer).toBeNull();
    expect((engine as any).heap).toHaveLength(0);
  });

  it("1.3b tags overdue one-shot schedules loaded at startup with (catch-up)", async () => {
    const sessionId = "sess-startup-catchup";
    const chatJid = "chat-startup@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);
    await fs.mkdir(path.join(tmpDir, "sessions", sessionId), { recursive: true });

    const db = new SchedulesDatabase(path.join(tmpDir, "sessions", sessionId, "schedules.sqlite"));
    db.createSchedule({
      id: "missed-at-boot",
      label: "Boot Catchup",
      kind: "once",
      prompt: "Missed while down",
      nextFireAt: new Date(Date.now() - 300_000).toISOString(),
    });
    db.close();

    engine = new SchedulerEngine({
      dataDir: tmpDir,
      registry,
      tz: "UTC",
      onFire: async (item) => {
        dispatched.push(item);
      },
    });

    await engine.start();
    await new Promise((r) => setTimeout(r, 50));

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].prompt).toContain("(catch-up)");
    expect(dispatched[0].prompt).toContain("Missed while down");
  });
});
