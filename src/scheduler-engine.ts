import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { CronExpressionParser } from "cron-parser";
import {
  SchedulesDatabase,
  type ScheduleRecord,
  type ScheduleRunRecord,
} from "./schedules-db.js";
import type { SessionRegistry } from "./session-registry.js";

function formatTimestampInTz(iso: string, tz: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return iso;
  }
}

export function formatSchedulesList(
  records: ScheduleRecord[],
  tz: string,
  options?: boolean | { includeInactive?: boolean; includePrompt?: boolean }
): string {
  const includeInactive =
    typeof options === "boolean" ? options : (options?.includeInactive ?? false);
  const includePrompt = typeof options === "boolean" ? false : (options?.includePrompt ?? false);
  const active = records.filter((r) => r.enabled === 1);
  const inactive = records.filter((r) => r.enabled === 0);

  if (!includeInactive) {
    if (active.length === 0) {
      return inactive.length > 0
        ? `No active schedules for this session. Use \`/schedules --inactive\` to view ${inactive.length} inactive/completed schedule(s).`
        : "No active schedules for this session.";
    }
  } else if (records.length === 0) {
    return "No schedules found for this session.";
  }

  const formatEntry = (rec: ScheduleRecord): string => {
    const title = rec.label ? `*${rec.label}*` : `\`${rec.id}\``;
    const idPart = rec.label ? ` (\`${rec.id}\`)` : "";
    const status = rec.enabled === 1 ? "ACTIVE" : "INACTIVE";
    const kindPart = rec.kind === "recurring" && rec.cronExpr ? `recurring \`${rec.cronExpr}\`` : rec.kind;
    const timePart =
      rec.enabled === 1
        ? `Next: ${formatTimestampInTz(rec.nextFireAt, tz)} (${tz})`
        : rec.lastFiredAt
        ? `Last fired: ${formatTimestampInTz(rec.lastFiredAt, tz)} (${tz})`
        : `Was due: ${formatTimestampInTz(rec.nextFireAt, tz)} (${tz})`;
    const header = `• [${status}] ${title}${idPart}\n  ${kindPart} | ${timePart}`;
    if (!includePrompt) {
      return header;
    }
    const promptPreview = rec.prompt.length > 100 ? `${rec.prompt.slice(0, 97)}...` : rec.prompt;
    return `${header}\n  Prompt: "${promptPreview}"`;
  };

  if (!includeInactive) {
    const sections: string[] = [
      `*Active Schedules* (${active.length})`,
      "",
      ...active.map(formatEntry),
    ];
    if (inactive.length > 0) {
      sections.push(
        "",
        `_${inactive.length} inactive/completed schedule(s) hidden (use /schedules --inactive to view)_`
      );
    }
    return sections.join("\n");
  }

  const sections: string[] = [
    `*Schedules for this session* (${active.length} active, ${inactive.length} inactive)`,
  ];

  if (active.length > 0) {
    sections.push("", "*Active*", ...active.map(formatEntry));
  }
  if (inactive.length > 0) {
    sections.push("", "*Inactive / Completed*", ...inactive.map(formatEntry));
  }
  return sections.join("\n");
}

export function formatScheduleRunsLog(
  runs: ScheduleRunRecord[],
  limit: number,
  tz: string
): string {
  if (runs.length === 0) {
    return "No schedule runs recorded for this session yet.";
  }

  const lines = [
    `*Schedule Run Log* (showing ${runs.length}, limit ${limit}, ${tz})`,
    "",
  ];

  for (const run of runs) {
    const ts = formatTimestampInTz(run.firedAt, tz);
    const name = run.label || run.scheduleId;
    const dur =
      run.durationMs !== null && run.durationMs !== undefined ? ` | ${run.durationMs}ms` : "";
    const detail = run.error ? ` — ${run.error}` : "";
    lines.push(
      `• [${run.status.toUpperCase()}] ${ts} | ${name} (${run.kind}, ${run.triggerType}${dur})${detail}`
    );
  }
  return lines.join("\n");
}

export interface ScheduledFireEvent {
  sessionId: string;
  chatJid: string;
  scheduleId: string;
  prompt: string;
}

export interface SchedulerEngineOptions {
  dataDir: string;
  registry: SessionRegistry;
  tz?: string;
  minScheduleIntervalSeconds?: number;
  maxSchedulesPerSession?: number;
  onFire: (item: ScheduledFireEvent) => Promise<void> | void;
}

interface HeapItem {
  sessionId: string;
  scheduleId: string;
  nextFireAt: number;
  catchUp?: boolean;
}

export class SchedulerEngine {
  private readonly dataDir: string;
  private readonly registry: SessionRegistry;
  private readonly tz: string;
  private readonly minScheduleIntervalSeconds: number;
  private readonly maxSchedulesPerSession: number;
  private readonly onFire: (item: ScheduledFireEvent) => Promise<void> | void;

  private heap: HeapItem[] = [];
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private isStopped = false;
  private isTicking = false;
  private needsRetick = false;
  private readonly inFlightKeys = new Set<string>();

  constructor(options: SchedulerEngineOptions) {
    this.dataDir = options.dataDir;
    this.registry = options.registry;
    this.tz = options.tz || "UTC";
    this.minScheduleIntervalSeconds = options.minScheduleIntervalSeconds ?? 60;
    this.maxSchedulesPerSession = options.maxSchedulesPerSession ?? 25;
    this.onFire = options.onFire;
  }

  private getSessionDb(sessionId: string): SchedulesDatabase {
    const sessionDir = path.join(this.dataDir, "sessions", sessionId);
    const dbPath = path.join(sessionDir, "schedules.sqlite");
    return new SchedulesDatabase(dbPath);
  }

  validateCronInterval(cronExpr: string): boolean {
    try {
      const parser = CronExpressionParser.parse(cronExpr, { tz: this.tz });
      const first = parser.next().toDate().getTime();
      const second = parser.next().toDate().getTime();
      const diffSec = (second - first) / 1000;
      return diffSec >= this.minScheduleIntervalSeconds;
    } catch {
      return false;
    }
  }

  async start(): Promise<void> {
    this.isStopped = false;
    this.isRunning = true;
    const sessionsDir = path.join(this.dataDir, "sessions");
    try {
      const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const sessionId = entry.name;
          await this.loadSessionSchedules(sessionId);
        }
      }
    } catch {
      // no sessions dir yet
    }

    this.armTimer();
  }

  private async loadSessionSchedules(sessionId: string): Promise<void> {
    const sessionDbPath = path.join(this.dataDir, "sessions", sessionId, "schedules.sqlite");
    try {
      await fs.access(sessionDbPath);
    } catch {
      return;
    }

    const db = this.getSessionDb(sessionId);
    try {
      const records = db.listEnabledSchedules();
      const now = Date.now();

      for (const rec of records) {
        let fireAtMs = new Date(rec.nextFireAt).getTime();

        if (rec.kind === "recurring") {
          // If fire time passed, compute next future occurrence
          if (fireAtMs <= now && rec.cronExpr) {
            try {
              const parser = CronExpressionParser.parse(rec.cronExpr, {
                tz: this.tz,
                currentDate: new Date(),
              });
              const nextDate = parser.next().toDate();
              fireAtMs = nextDate.getTime();
              db.markFired(rec.id, new Date(rec.nextFireAt).toISOString(), nextDate.toISOString());
              try {
                db.recordSkippedRun({
                  scheduleId: rec.id,
                  label: rec.label,
                  kind: rec.kind,
                  triggerType: "missed_restart",
                  firedAt: rec.nextFireAt,
                  note: "Advanced past missed occurrence on startup",
                });
              } catch {
                // non-fatal to scheduler startup
              }
            } catch {
              continue;
            }
          }
        }

        this.heap.push({
          sessionId,
          scheduleId: rec.id,
          nextFireAt: fireAtMs,
          catchUp: rec.kind === "once" && fireAtMs <= now,
        });
      }
    } finally {
      db.close();
    }
  }

  async createSchedule(
    sessionId: string,
    params: {
      kind: "once" | "recurring";
      prompt: string;
      label?: string;
      cronExpr?: string;
      runAt?: string;
      runInSeconds?: number;
    }
  ): Promise<ScheduleRecord> {
    const db = this.getSessionDb(sessionId);
    try {
      const current = db.listEnabledSchedules();
      if (current.length >= this.maxSchedulesPerSession) {
        throw new Error(
          `Maximum schedules limit (${this.maxSchedulesPerSession}) reached for this session. Cancel existing schedules before creating new ones.`
        );
      }

      let nextFireAtDate: Date;

      if (params.kind === "recurring") {
        if (!params.cronExpr) {
          throw new Error("Missing required 'cronExpr' parameter for recurring schedule");
        }
        if (!this.validateCronInterval(params.cronExpr)) {
          throw new Error(
            `Invalid cron expression or interval shorter than ${this.minScheduleIntervalSeconds}s: "${params.cronExpr}"`
          );
        }

        const parser = CronExpressionParser.parse(params.cronExpr, {
          tz: this.tz,
          currentDate: new Date(),
        });
        nextFireAtDate = parser.next().toDate();
      } else {
        // Once
        if (params.runInSeconds !== undefined) {
          const ms = Math.max(0, params.runInSeconds * 1000);
          nextFireAtDate = new Date(Date.now() + ms);
        } else if (params.runAt) {
          const parsed = new Date(params.runAt);
          if (isNaN(parsed.getTime())) {
            throw new Error(`Invalid ISO date format for 'runAt': "${params.runAt}"`);
          }
          // Clamp past dates to now
          nextFireAtDate = parsed.getTime() < Date.now() ? new Date() : parsed;
        } else {
          throw new Error("One-shot schedule requires either 'runInSeconds' or 'runAt'");
        }
      }

      const id = crypto.randomUUID();
      const record = db.createSchedule({
        id,
        label: params.label,
        kind: params.kind,
        cronExpr: params.cronExpr,
        prompt: params.prompt,
        nextFireAt: nextFireAtDate.toISOString(),
      });

      this.heap.push({
        sessionId,
        scheduleId: id,
        nextFireAt: nextFireAtDate.getTime(),
      });

      this.armTimer();
      return record;
    } finally {
      db.close();
    }
  }

  getTimezone(): string {
    return this.tz;
  }

  async listSchedules(sessionId: string): Promise<ScheduleRecord[]> {
    const db = this.getSessionDb(sessionId);
    try {
      return db.listEnabledSchedules();
    } finally {
      db.close();
    }
  }

  async listAllSchedules(sessionId: string): Promise<ScheduleRecord[]> {
    const sessionDbPath = path.join(this.dataDir, "sessions", sessionId, "schedules.sqlite");
    try {
      await fs.access(sessionDbPath);
    } catch {
      return [];
    }

    const db = this.getSessionDb(sessionId);
    try {
      return db.listAllSchedules();
    } finally {
      db.close();
    }
  }

  async listScheduleRuns(
    sessionId: string,
    options?: { scheduleId?: string; limit?: number }
  ): Promise<ScheduleRunRecord[]> {
    const sessionDbPath = path.join(this.dataDir, "sessions", sessionId, "schedules.sqlite");
    try {
      await fs.access(sessionDbPath);
    } catch {
      return [];
    }

    const db = this.getSessionDb(sessionId);
    try {
      return db.listRuns(options);
    } finally {
      db.close();
    }
  }

  async cancelSchedule(sessionId: string, scheduleId: string): Promise<boolean> {
    const db = this.getSessionDb(sessionId);
    try {
      const canceled = db.cancelSchedule(scheduleId);
      this.heap = this.heap.filter(
        (item) => !(item.sessionId === sessionId && item.scheduleId === scheduleId)
      );
      this.armTimer();
      return canceled;
    } finally {
      db.close();
    }
  }

  async catchUpSession(sessionId: string): Promise<void> {
    const db = this.getSessionDb(sessionId);
    try {
      const records = db.listEnabledSchedules();
      const now = Date.now();
      const session = this.registry.findById(sessionId);
      if (!session || session.status !== "active") return;

      for (const rec of records) {
        const fireAtMs = new Date(rec.nextFireAt).getTime();
        const flightKey = `${sessionId}:${rec.id}`;
        if (this.inFlightKeys.has(flightKey)) {
          continue;
        }
        if (this.isTicking && this.heap.some((i) => i.sessionId === sessionId && i.scheduleId === rec.id)) {
          continue;
        }

        if (rec.kind === "once" && fireAtMs <= now) {
          const firedAtIso = new Date().toISOString();
          const formattedPrompt = `[Scheduled task "${rec.label || rec.id}" fired at ${firedAtIso} (catch-up)] ${rec.prompt}`;
          db.markFired(rec.id, firedAtIso, null);
          let runId: number | null = null;
          try {
            runId = db.recordRunStart({
              scheduleId: rec.id,
              label: rec.label,
              kind: rec.kind,
              triggerType: "catch_up",
              firedAt: firedAtIso,
            });
          } catch {
            // non-fatal to execution
          }

          this.heap = this.heap.filter(
            (i) => !(i.sessionId === sessionId && i.scheduleId === rec.id)
          );

          this.inFlightKeys.add(flightKey);
          const startedMs = Date.now();
          let runError: string | null = null;
          try {
            await this.onFire({
              sessionId,
              chatJid: session.chatJid,
              scheduleId: rec.id,
              prompt: formattedPrompt,
            });
          } catch (err) {
            runError = err instanceof Error ? err.message : String(err);
          } finally {
            this.inFlightKeys.delete(flightKey);
            if (runId !== null) {
              try {
                db.completeRun(runId, {
                  status: runError === null ? "succeeded" : "failed",
                  durationMs: Date.now() - startedMs,
                  error: runError,
                });
              } catch {
                // non-fatal to execution
              }
            }
          }
        } else if (rec.kind === "recurring" && fireAtMs <= now && rec.cronExpr) {
          try {
            const parser = CronExpressionParser.parse(rec.cronExpr, {
              tz: this.tz,
              currentDate: new Date(),
            });
            const nextDate = parser.next().toDate();
            db.markFired(rec.id, new Date(rec.nextFireAt).toISOString(), nextDate.toISOString());
            try {
              db.recordSkippedRun({
                scheduleId: rec.id,
                label: rec.label,
                kind: rec.kind,
                triggerType: "skipped_paused",
                firedAt: rec.nextFireAt,
                note: "Advanced past missed occurrence while paused",
              });
            } catch {
              // non-fatal to execution
            }

            this.heap = this.heap.filter(
              (i) => !(i.sessionId === sessionId && i.scheduleId === rec.id)
            );
            if (!this.isStopped) {
              this.heap.push({
                sessionId,
                scheduleId: rec.id,
                nextFireAt: nextDate.getTime(),
              });
            }
          } catch {
            // ignore
          }
        }
      }

      if (!this.isStopped) {
        this.armTimer();
      }
    } finally {
      db.close();
    }
  }

  private armTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (this.isStopped) return;

    if (this.isTicking) {
      this.needsRetick = true;
      return;
    }

    if (this.heap.length === 0) return;

    this.heap.sort((a, b) => a.nextFireAt - b.nextFireAt);
    const earliest = this.heap[0];
    const delay = Math.max(0, earliest.nextFireAt - Date.now());

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
  }

  private async tick(): Promise<void> {
    if (this.isStopped) return;
    if (this.isTicking) {
      this.needsRetick = true;
      return;
    }

    this.isTicking = true;
    this.needsRetick = false;

    try {
      while (!this.isStopped && this.heap.length > 0) {
        const now = Date.now();
        this.heap.sort((a, b) => a.nextFireAt - b.nextFireAt);
        if (this.heap[0].nextFireAt > now) {
          break;
        }

        const item = this.heap.shift()!;
        const flightKey = `${item.sessionId}:${item.scheduleId}`;
        if (this.inFlightKeys.has(flightKey)) {
          continue;
        }

        let sched: ScheduleRecord | null = null;
        let chatJid = "";
        let shouldFire = false;
        let formattedPrompt = "";
        let nextRecurringFireAt: number | null = null;
        let runId: number | null = null;

        const db = this.getSessionDb(item.sessionId);
        try {
          sched = db.getSchedule(item.scheduleId);
          if (!sched || sched.enabled === 0) {
            continue;
          }

          const session = this.registry.findById(item.sessionId);
          const isActive = Boolean(session && session.status === "active");

          if (sched.kind === "once") {
            if (!isActive) {
              // Preserve enabled=1 in SQLite so catchUpSession fires it when resumed
              continue;
            }
            const firedAtIso = new Date().toISOString();
            db.markFired(sched.id, firedAtIso, null);
            try {
              runId = db.recordRunStart({
                scheduleId: sched.id,
                label: sched.label,
                kind: sched.kind,
                triggerType: item.catchUp ? "catch_up" : "scheduled",
                firedAt: firedAtIso,
              });
            } catch {
              // non-fatal to execution
            }
            shouldFire = true;
            chatJid = session!.chatJid;
            formattedPrompt = item.catchUp
              ? `[Scheduled task "${sched.label || sched.id}" fired at ${firedAtIso} (catch-up)] ${sched.prompt}`
              : `[Scheduled task "${sched.label || sched.id}" fired at ${firedAtIso}] ${sched.prompt}`;
          } else if (sched.kind === "recurring" && sched.cronExpr) {
            const firedAtIso = new Date().toISOString();
            try {
              const parser = CronExpressionParser.parse(sched.cronExpr, {
                tz: this.tz,
                currentDate: new Date(),
              });
              const nextDate = parser.next().toDate();
              db.markFired(sched.id, firedAtIso, nextDate.toISOString());
              nextRecurringFireAt = nextDate.getTime();
            } catch {
              db.cancelSchedule(sched.id);
              continue;
            }
            if (isActive) {
              try {
                runId = db.recordRunStart({
                  scheduleId: sched.id,
                  label: sched.label,
                  kind: sched.kind,
                  triggerType: "scheduled",
                  firedAt: firedAtIso,
                });
              } catch {
                // non-fatal to execution
              }
              shouldFire = true;
              chatJid = session!.chatJid;
              formattedPrompt = `[Scheduled task "${sched.label || sched.id}" fired at ${firedAtIso}] ${sched.prompt}`;
            } else {
              try {
                db.recordSkippedRun({
                  scheduleId: sched.id,
                  label: sched.label,
                  kind: sched.kind,
                  triggerType: "skipped_paused",
                  firedAt: firedAtIso,
                  note: "Session paused",
                });
              } catch {
                // non-fatal to execution
              }
            }
          }
        } finally {
          db.close();
        }

        if (nextRecurringFireAt !== null && !this.isStopped) {
          this.heap.push({
            sessionId: item.sessionId,
            scheduleId: sched!.id,
            nextFireAt: nextRecurringFireAt,
          });
        }

        if (shouldFire && !this.isStopped) {
          this.inFlightKeys.add(flightKey);
          const startedMs = Date.now();
          let runError: string | null = null;
          try {
            await this.onFire({
              sessionId: item.sessionId,
              chatJid,
              scheduleId: sched!.id,
              prompt: formattedPrompt,
            });
          } catch (err) {
            runError = err instanceof Error ? err.message : String(err);
          } finally {
            this.inFlightKeys.delete(flightKey);
            if (runId !== null) {
              try {
                const logDb = this.getSessionDb(item.sessionId);
                try {
                  logDb.completeRun(runId, {
                    status: runError === null ? "succeeded" : "failed",
                    durationMs: Date.now() - startedMs,
                    error: runError,
                  });
                } finally {
                  logDb.close();
                }
              } catch {
                // non-fatal to execution
              }
            }
          }
        }
      }
    } finally {
      this.isTicking = false;
      if (!this.isStopped) {
        if (this.needsRetick) {
          this.needsRetick = false;
          void this.tick();
        } else {
          this.armTimer();
        }
      }
    }
  }

  stop(): void {
    this.isStopped = true;
    this.isRunning = false;
    this.needsRetick = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.heap = [];
  }
}
