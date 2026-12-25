import Database from "better-sqlite3";

export interface ScheduleRecord {
  id: string;
  label?: string | null;
  kind: "once" | "recurring";
  cronExpr?: string | null;
  prompt: string;
  createdAt: string;
  nextFireAt: string;
  lastFiredAt?: string | null;
  enabled: number;
}

export type ScheduleRunTrigger =
  | "scheduled"
  | "catch_up"
  | "skipped_paused"
  | "missed_restart";

export type ScheduleRunStatus = "running" | "succeeded" | "failed" | "skipped";

export interface ScheduleRunRecord {
  id: number;
  scheduleId: string;
  label?: string | null;
  kind: "once" | "recurring";
  triggerType: ScheduleRunTrigger;
  status: ScheduleRunStatus;
  firedAt: string;
  completedAt?: string | null;
  durationMs?: number | null;
  error?: string | null;
}

const DEFAULT_MAX_SCHEDULE_RUNS = 500;

export class SchedulesDatabase {
  private readonly db: Database.Database;

  constructor(dbPathOrDb: string | Database.Database) {
    if (typeof dbPathOrDb === "string") {
      this.db = new Database(dbPathOrDb);
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("busy_timeout = 5000");
    } else {
      this.db = dbPathOrDb;
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schedules (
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
      CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(enabled);
      CREATE INDEX IF NOT EXISTS idx_schedules_next_fire ON schedules(next_fire_at);

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        schedule_id   TEXT NOT NULL,
        label         TEXT,
        kind          TEXT NOT NULL CHECK (kind IN ('once','recurring')),
        trigger_type  TEXT NOT NULL CHECK (trigger_type IN ('scheduled','catch_up','skipped_paused','missed_restart')),
        status        TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','skipped')),
        fired_at      TEXT NOT NULL,
        completed_at  TEXT,
        duration_ms   INTEGER,
        error         TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_fired_at ON schedule_runs(fired_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule_id ON schedule_runs(schedule_id, fired_at DESC, id DESC);
    `);
  }

  createSchedule(record: {
    id: string;
    label?: string | null;
    kind: "once" | "recurring";
    cronExpr?: string | null;
    prompt: string;
    nextFireAt: string;
  }): ScheduleRecord {
    const createdAt = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO schedules (id, label, kind, cron_expr, prompt, created_at, next_fire_at, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `);
    stmt.run(
      record.id,
      record.label || null,
      record.kind,
      record.cronExpr || null,
      record.prompt,
      createdAt,
      record.nextFireAt
    );

    return {
      id: record.id,
      label: record.label || null,
      kind: record.kind,
      cronExpr: record.cronExpr || null,
      prompt: record.prompt,
      createdAt,
      nextFireAt: record.nextFireAt,
      lastFiredAt: null,
      enabled: 1,
    };
  }

  getSchedule(id: string): ScheduleRecord | null {
    const row = this.db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id) as any;
    if (!row) return null;
    return this.mapRow(row);
  }

  listEnabledSchedules(): ScheduleRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM schedules WHERE enabled = 1 ORDER BY next_fire_at ASC`)
      .all() as any[];
    return rows.map((r) => this.mapRow(r));
  }

  listAllSchedules(): ScheduleRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM schedules ORDER BY enabled DESC, next_fire_at ASC`)
      .all() as any[];
    return rows.map((r) => this.mapRow(r));
  }

  recordRunStart(input: {
    scheduleId: string;
    label?: string | null;
    kind: "once" | "recurring";
    triggerType: ScheduleRunTrigger;
    firedAt?: string;
    maxRuns?: number;
  }): number {
    const firedAt = input.firedAt ?? new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO schedule_runs (schedule_id, label, kind, trigger_type, status, fired_at)
         VALUES (?, ?, ?, ?, 'running', ?)`
      )
      .run(input.scheduleId, input.label ?? null, input.kind, input.triggerType, firedAt);
    this.pruneRuns(input.maxRuns ?? DEFAULT_MAX_SCHEDULE_RUNS);
    return Number(info.lastInsertRowid);
  }

  completeRun(
    runId: number,
    input: {
      status: "succeeded" | "failed";
      completedAt?: string;
      durationMs?: number;
      error?: string | null;
    }
  ): void {
    const completedAt = input.completedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE schedule_runs
         SET status = ?, completed_at = ?, duration_ms = ?, error = ?
         WHERE id = ?`
      )
      .run(
        input.status,
        completedAt,
        input.durationMs !== undefined ? Math.max(0, Math.round(input.durationMs)) : null,
        input.error ?? null,
        runId
      );
  }

  recordSkippedRun(input: {
    scheduleId: string;
    label?: string | null;
    kind: "once" | "recurring";
    triggerType: "skipped_paused" | "missed_restart";
    firedAt?: string;
    note?: string | null;
    maxRuns?: number;
  }): number {
    const firedAt = input.firedAt ?? new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO schedule_runs (schedule_id, label, kind, trigger_type, status, fired_at, completed_at, duration_ms, error)
         VALUES (?, ?, ?, ?, 'skipped', ?, ?, 0, ?)`
      )
      .run(
        input.scheduleId,
        input.label ?? null,
        input.kind,
        input.triggerType,
        firedAt,
        firedAt,
        input.note ?? null
      );
    this.pruneRuns(input.maxRuns ?? DEFAULT_MAX_SCHEDULE_RUNS);
    return Number(info.lastInsertRowid);
  }

  listRuns(options?: { scheduleId?: string; limit?: number }): ScheduleRunRecord[] {
    const rawLimit = options?.limit ?? 20;
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 20;
    const rows = options?.scheduleId
      ? (this.db
          .prepare(
            `SELECT * FROM schedule_runs
             WHERE schedule_id = ?
             ORDER BY fired_at DESC, id DESC
             LIMIT ?`
          )
          .all(options.scheduleId, limit) as any[])
      : (this.db
          .prepare(
            `SELECT * FROM schedule_runs
             ORDER BY fired_at DESC, id DESC
             LIMIT ?`
          )
          .all(limit) as any[]);
    return rows.map((r) => this.mapRunRow(r));
  }

  private pruneRuns(maxRuns: number): void {
    const cap = Math.max(1, Math.trunc(maxRuns));
    this.db
      .prepare(
        `DELETE FROM schedule_runs
         WHERE id NOT IN (
           SELECT id FROM schedule_runs ORDER BY fired_at DESC, id DESC LIMIT ?
         )`
      )
      .run(cap);
  }

  cancelSchedule(id: string): boolean {
    const info = this.db
      .prepare(`UPDATE schedules SET enabled = 0 WHERE id = ? AND enabled = 1`)
      .run(id);
    return info.changes === 1;
  }

  markFired(id: string, firedAt: string, nextFireAt: string | null): void {
    if (nextFireAt) {
      this.db
        .prepare(`UPDATE schedules SET last_fired_at = ?, next_fire_at = ? WHERE id = ?`)
        .run(firedAt, nextFireAt, id);
    } else {
      this.db
        .prepare(
          `UPDATE schedules SET last_fired_at = ?, enabled = 0 WHERE id = ?`
        )
        .run(firedAt, id);
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private mapRow(row: any): ScheduleRecord {
    return {
      id: row.id,
      label: row.label,
      kind: row.kind,
      cronExpr: row.cron_expr,
      prompt: row.prompt,
      createdAt: row.created_at,
      nextFireAt: row.next_fire_at,
      lastFiredAt: row.last_fired_at,
      enabled: row.enabled,
    };
  }

  private mapRunRow(row: any): ScheduleRunRecord {
    return {
      id: row.id,
      scheduleId: row.schedule_id,
      label: row.label,
      kind: row.kind,
      triggerType: row.trigger_type,
      status: row.status,
      firedAt: row.fired_at,
      completedAt: row.completed_at,
      durationMs: row.duration_ms,
      error: row.error,
    };
  }
}
