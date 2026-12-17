import Database from "better-sqlite3";

export type HookMode = "once" | "persistent";
export type HookStatus = "active" | "consumed" | "cancelled" | "expired";
export type HookEventReason = "triggered" | "timeout";

export interface HookRecord {
  id: string;
  label?: string | null;
  mode: HookMode;
  prompt: string;
  createdAt: string;
  expiresAt: string;
  lastFiredAt?: string | null;
  cooldownSeconds: number;
  maxFires?: number | null;
  fireCount: number;
  notifyOnTimeout: number;
  status: HookStatus;
}

export interface PendingHookEvent {
  id: string;
  hookId: string;
  reason: HookEventReason;
  promptText: string;
  createdAt: string;
  deliveredAt?: string | null;
}

export class HooksDatabase {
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
      CREATE TABLE IF NOT EXISTS hooks (
        id                TEXT PRIMARY KEY,
        label             TEXT,
        mode              TEXT NOT NULL CHECK (mode IN ('once','persistent')),
        prompt            TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        expires_at        TEXT NOT NULL,
        last_fired_at     TEXT,
        cooldown_seconds  REAL NOT NULL DEFAULT 0,
        max_fires         INTEGER,
        fire_count        INTEGER NOT NULL DEFAULT 0,
        notify_on_timeout INTEGER NOT NULL DEFAULT 0,
        status            TEXT NOT NULL CHECK (status IN ('active','consumed','cancelled','expired')) DEFAULT 'active'
      );
      CREATE INDEX IF NOT EXISTS idx_hooks_status ON hooks(status);
      CREATE INDEX IF NOT EXISTS idx_hooks_expires ON hooks(expires_at);

      CREATE TABLE IF NOT EXISTS pending_hook_events (
        id           TEXT PRIMARY KEY,
        hook_id      TEXT NOT NULL,
        reason       TEXT NOT NULL CHECK (reason IN ('triggered','timeout')),
        prompt_text  TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        delivered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pending_hook_events_undelivered ON pending_hook_events(delivered_at, created_at);
    `);
  }

  createHook(record: {
    id: string;
    label?: string | null;
    mode: HookMode;
    prompt: string;
    expiresAt: string;
    cooldownSeconds: number;
    maxFires?: number | null;
    notifyOnTimeout: boolean;
  }): HookRecord {
    const createdAt = new Date().toISOString();
    const notifyInt = record.notifyOnTimeout ? 1 : 0;
    const maxFiresVal = record.maxFires ?? (record.mode === "once" ? 1 : null);

    this.db
      .prepare(
        `
        INSERT INTO hooks (
          id, label, mode, prompt, created_at, expires_at,
          cooldown_seconds, max_fires, fire_count, notify_on_timeout, status
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active')
      `
      )
      .run(
        record.id,
        record.label || null,
        record.mode,
        record.prompt,
        createdAt,
        record.expiresAt,
        record.cooldownSeconds,
        maxFiresVal,
        notifyInt
      );

    return {
      id: record.id,
      label: record.label || null,
      mode: record.mode,
      prompt: record.prompt,
      createdAt,
      expiresAt: record.expiresAt,
      lastFiredAt: null,
      cooldownSeconds: record.cooldownSeconds,
      maxFires: maxFiresVal,
      fireCount: 0,
      notifyOnTimeout: notifyInt,
      status: "active",
    };
  }

  getHook(id: string): HookRecord | null {
    const row = this.db.prepare(`SELECT * FROM hooks WHERE id = ?`).get(id) as any;
    return row ? this.mapHookRow(row) : null;
  }

  listActiveHooks(): HookRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM hooks WHERE status = 'active' ORDER BY created_at ASC`)
      .all() as any[];
    return rows.map((r) => this.mapHookRow(r));
  }

  recordFire(id: string, firedAt: string): HookRecord | null {
    const tx = this.db.transaction((): HookRecord | null => {
      const current = this.getHook(id);
      if (!current || current.status !== "active") {
        return null;
      }
      const nextCount = current.fireCount + 1;
      const shouldConsume =
        current.mode === "once" ||
        (current.maxFires !== null && current.maxFires !== undefined && nextCount >= current.maxFires);
      const nextStatus: HookStatus = shouldConsume ? "consumed" : "active";

      const info = this.db
        .prepare(
          `
          UPDATE hooks
          SET fire_count = ?, last_fired_at = ?, status = ?
          WHERE id = ? AND status = 'active'
        `
        )
        .run(nextCount, firedAt, nextStatus, id);

      if (info.changes !== 1) {
        return null;
      }

      return {
        ...current,
        fireCount: nextCount,
        lastFiredAt: firedAt,
        status: nextStatus,
      };
    });

    return tx();
  }

  cancelHook(id: string): boolean {
    const info = this.db
      .prepare(`UPDATE hooks SET status = 'cancelled' WHERE id = ? AND status = 'active'`)
      .run(id);
    return info.changes === 1;
  }

  markExpired(id: string): boolean {
    const info = this.db
      .prepare(`UPDATE hooks SET status = 'expired' WHERE id = ? AND status = 'active'`)
      .run(id);
    return info.changes === 1;
  }

  enqueuePendingEvent(evt: {
    id: string;
    hookId: string;
    reason: HookEventReason;
    promptText: string;
  }): PendingHookEvent {
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO pending_hook_events (id, hook_id, reason, prompt_text, created_at, delivered_at)
        VALUES (?, ?, ?, ?, ?, NULL)
      `
      )
      .run(evt.id, evt.hookId, evt.reason, evt.promptText, createdAt);

    return {
      id: evt.id,
      hookId: evt.hookId,
      reason: evt.reason,
      promptText: evt.promptText,
      createdAt,
      deliveredAt: null,
    };
  }

  listUndeliveredEvents(): PendingHookEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM pending_hook_events WHERE delivered_at IS NULL ORDER BY created_at ASC`
      )
      .all() as any[];
    return rows.map((r) => this.mapPendingRow(r));
  }

  markEventDelivered(eventId: string, deliveredAt: string = new Date().toISOString()): void {
    this.db
      .prepare(`UPDATE pending_hook_events SET delivered_at = ? WHERE id = ?`)
      .run(deliveredAt, eventId);
  }

  claimEventDelivered(eventId: string, deliveredAt: string = new Date().toISOString()): boolean {
    const info = this.db
      .prepare(`UPDATE pending_hook_events SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL`)
      .run(deliveredAt, eventId);
    return info.changes === 1;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private mapHookRow(row: any): HookRecord {
    return {
      id: row.id,
      label: row.label,
      mode: row.mode,
      prompt: row.prompt,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastFiredAt: row.last_fired_at,
      cooldownSeconds: row.cooldown_seconds,
      maxFires: row.max_fires,
      fireCount: row.fire_count,
      notifyOnTimeout: row.notify_on_timeout,
      status: row.status,
    };
  }

  private mapPendingRow(row: any): PendingHookEvent {
    return {
      id: row.id,
      hookId: row.hook_id,
      reason: row.reason,
      promptText: row.prompt_text,
      createdAt: row.created_at,
      deliveredAt: row.delivered_at,
    };
  }
}
