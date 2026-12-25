import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SchedulerEngine } from "../src/scheduler-engine.js";
import { SchedulesDatabase } from "../src/schedules-db.js";
import { SessionRegistry } from "../src/session-registry.js";
import Database from "better-sqlite3";
import fs from "fs/promises";
import path from "path";
import os from "os";

describe("SchedulerEngine", () => {
  let tmpDir: string;
  let registryDb: Database.Database;
  let registry: SessionRegistry;
  let engine: SchedulerEngine;
  let dispatched: any[];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-engine-"));
    registryDb = new Database(":memory:");
    registry = new SessionRegistry(registryDb);
    dispatched = [];

    engine = new SchedulerEngine({
      dataDir: tmpDir,
      registry,
      tz: "UTC",
      minScheduleIntervalSeconds: 60,
      maxSchedulesPerSession: 5,
      onFire: async (item) => {
        dispatched.push(item);
      },
    });
  });

  afterEach(async () => {
    engine.stop();
    registryDb.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces cron interval guardrail (rejects cron intervals < 60s)", () => {
    // "* * * * * *" is every second (if 6-field) or every minute (if 5-field)
    // In 5-field cron, "* * * * *" is every minute (60s) which is valid
    expect(engine.validateCronInterval("* * * * *")).toBe(true);

    // If an expression fires more frequently than 60s, it should be rejected
    // For standard 5-field cron, minimum standard interval is 1 minute (60s).
    // An invalid cron expression should throw or return false
    expect(engine.validateCronInterval("invalid cron expr")).toBe(false);
  });

  it("creates a one-shot schedule and fires when due", async () => {
    const sessionId = "session-1";
    const chatJid = "chat-1@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);

    const sessionDir = path.join(tmpDir, "sessions", sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    // Schedule 50ms in future
    const res = await engine.createSchedule(sessionId, {
      kind: "once",
      prompt: "Time to drink water",
      label: "Water",
      runInSeconds: 0.05,
    });

    expect(res.id).toBeDefined();

    // Wait 120ms
    await new Promise((r) => setTimeout(r, 120));

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].prompt).toContain("Time to drink water");
    expect(dispatched[0].sessionId).toBe(sessionId);
    expect(dispatched[0].chatJid).toBe(chatJid);
  });

  it("skips execution if session is paused at fire time", async () => {
    const sessionId = "session-paused";
    const chatJid = "chat-paused@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);
    registry.pauseSession(sessionId); // PAUSED

    const sessionDir = path.join(tmpDir, "sessions", sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    await engine.createSchedule(sessionId, {
      kind: "once",
      prompt: "Alert while paused",
      runInSeconds: 0.05,
    });

    await new Promise((r) => setTimeout(r, 100));

    // Execution should be skipped
    expect(dispatched).toHaveLength(0);
  });

  it("enforces maxSchedulesPerSession limit", async () => {
    const sessionId = "session-limit";
    registry.createSession(sessionId, "chat-limit@s.whatsapp.net");
    const sessionDir = path.join(tmpDir, "sessions", sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    // maxSchedulesPerSession is 5
    for (let i = 0; i < 5; i++) {
      await engine.createSchedule(sessionId, {
        kind: "once",
        prompt: `Task ${i}`,
        runInSeconds: 1000 + i,
      });
    }

    await expect(
      engine.createSchedule(sessionId, {
        kind: "once",
        prompt: "Task 6",
        runInSeconds: 2000,
      })
    ).rejects.toThrow(/Maximum schedules limit/);
  });

  it("fires late one-shot schedule on catchUpSession() with catch-up tag", async () => {
    const sessionId = "session-catchup";
    const chatJid = "chat-catchup@s.whatsapp.net";
    registry.createSession(sessionId, chatJid);
    const sessionDir = path.join(tmpDir, "sessions", sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    const schedDb = new SchedulesDatabase(path.join(sessionDir, "schedules.sqlite"));
    // Insert a schedule whose nextFireAt was 10 minutes ago
    schedDb.createSchedule({
      id: "late-task",
      label: "Late Alert",
      kind: "once",
      prompt: "Check oven",
      nextFireAt: new Date(Date.now() - 600_000).toISOString(),
    });
    schedDb.close();

    await engine.catchUpSession(sessionId);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].prompt).toContain("catch-up");
    expect(dispatched[0].prompt).toContain("Check oven");
  });

  it("returns true on first cancelSchedule and false when schedule ID is missing or already canceled", async () => {
    const sessionId = "session-cancel";
    registry.createSession(sessionId, "chat-cancel@s.whatsapp.net");
    await fs.mkdir(path.join(tmpDir, "sessions", sessionId), { recursive: true });

    const created = await engine.createSchedule(sessionId, {
      kind: "once",
      prompt: "Cancel me",
      runInSeconds: 600,
    });

    expect(await engine.cancelSchedule(sessionId, created.id)).toBe(true);
    expect(await engine.cancelSchedule(sessionId, created.id)).toBe(false);
    expect(await engine.cancelSchedule(sessionId, "nonexistent-id")).toBe(false);
  });

  it("records succeeded, failed, catch-up, and skipped runs without creating DBs on empty sessions", async () => {
    // Reading from a session with no schedules.sqlite returns [] without creating the file
    expect(await engine.listAllSchedules("missing-session")).toEqual([]);
    expect(await engine.listScheduleRuns("missing-session")).toEqual([]);
    await expect(
      fs.access(path.join(tmpDir, "sessions", "missing-session", "schedules.sqlite"))
    ).rejects.toThrow();

    // Succeeded scheduled run
    const okSession = "session-run-ok";
    registry.createSession(okSession, "chat-ok@s.whatsapp.net");
    await fs.mkdir(path.join(tmpDir, "sessions", okSession), { recursive: true });
    const createdOk = await engine.createSchedule(okSession, {
      kind: "once",
      label: "Hydrate",
      prompt: "Drink water",
      runInSeconds: 0.03,
    });
    await new Promise((r) => setTimeout(r, 120));
    const okRuns = await engine.listScheduleRuns(okSession);
    expect(okRuns).toHaveLength(1);
    expect(okRuns[0].scheduleId).toBe(createdOk.id);
    expect(okRuns[0].status).toBe("succeeded");
    expect(okRuns[0].triggerType).toBe("scheduled");
    expect(okRuns[0].durationMs).toBeGreaterThanOrEqual(0);

    // Failed run when onFire throws
    const failEngine = new SchedulerEngine({
      dataDir: tmpDir,
      registry,
      tz: "UTC",
      minScheduleIntervalSeconds: 60,
      maxSchedulesPerSession: 5,
      onFire: async () => {
        throw new Error("delivery exploded");
      },
    });
    try {
      const failSession = "session-run-fail";
      registry.createSession(failSession, "chat-fail@s.whatsapp.net");
      await fs.mkdir(path.join(tmpDir, "sessions", failSession), { recursive: true });
      await failEngine.createSchedule(failSession, {
        kind: "once",
        label: "Broken Job",
        prompt: "Will fail",
        runInSeconds: 0.03,
      });
      await new Promise((r) => setTimeout(r, 120));
      const failRuns = await failEngine.listScheduleRuns(failSession);
      expect(failRuns).toHaveLength(1);
      expect(failRuns[0].status).toBe("failed");
      expect(failRuns[0].error).toContain("delivery exploded");

      // Catch-up one-shot and skipped recurring on resume
      const cuSession = "session-run-cu";
      registry.createSession(cuSession, "chat-cu@s.whatsapp.net");
      const cuDir = path.join(tmpDir, "sessions", cuSession);
      await fs.mkdir(cuDir, { recursive: true });
      const cuDb = new SchedulesDatabase(path.join(cuDir, "schedules.sqlite"));
      cuDb.createSchedule({
        id: "cu-once",
        label: "Missed Once",
        kind: "once",
        prompt: "Run late",
        nextFireAt: new Date(Date.now() - 120_000).toISOString(),
      });
      cuDb.createSchedule({
        id: "cu-rec",
        label: "Missed Cron",
        kind: "recurring",
        cronExpr: "0 8 * * *",
        prompt: "Morning",
        nextFireAt: new Date(Date.now() - 86_400_000).toISOString(),
      });
      cuDb.close();

      await failEngine.catchUpSession(cuSession);
      const cuRuns = await failEngine.listScheduleRuns(cuSession);
      expect(cuRuns).toHaveLength(2);
      expect(cuRuns.find((r) => r.scheduleId === "cu-once")?.triggerType).toBe("catch_up");
      expect(cuRuns.find((r) => r.scheduleId === "cu-once")?.status).toBe("failed");
      expect(cuRuns.find((r) => r.scheduleId === "cu-rec")?.triggerType).toBe("skipped_paused");
      expect(cuRuns.find((r) => r.scheduleId === "cu-rec")?.status).toBe("skipped");
    } finally {
      failEngine.stop();
    }

    // Missed recurring on startup logs missed_restart
    const restartSession = "session-run-restart";
    registry.createSession(restartSession, "chat-restart@s.whatsapp.net");
    const restartDir = path.join(tmpDir, "sessions", restartSession);
    await fs.mkdir(restartDir, { recursive: true });
    const restartDb = new SchedulesDatabase(path.join(restartDir, "schedules.sqlite"));
    restartDb.createSchedule({
      id: "rec-restart",
      label: "Daily",
      kind: "recurring",
      cronExpr: "0 8 * * *",
      prompt: "Daily note",
      nextFireAt: new Date(Date.now() - 86_400_000).toISOString(),
    });
    restartDb.close();

    await engine.start();
    const restartRuns = await engine.listScheduleRuns(restartSession);
    expect(restartRuns).toHaveLength(1);
    expect(restartRuns[0].triggerType).toBe("missed_restart");
    expect(restartRuns[0].status).toBe("skipped");
  });
});
