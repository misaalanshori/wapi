import Database from "better-sqlite3";
import crypto from "crypto";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";

/**
 * Legacy Baileys `useMultiFileAuthState` key prefixes ordered longest-first so compound
 * prefixes (e.g. `sender-key-memory-` vs `sender-key-`) never misclassify filenames.
 */
export const LEGACY_KEY_CATEGORIES: readonly (keyof SignalDataTypeMap)[] = [
  "app-state-sync-version",
  "app-state-sync-key",
  "sender-key-memory",
  "sender-key",
  "identity-key",
  "lid-mapping",
  "device-list",
  "pre-key",
  "session",
  "tctoken",
];

export interface AuthStoreLogger {
  info?: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
}

export interface SqliteAuthStateOptions {
  logger?: AuthStoreLogger;
  maxBackups?: number;
}

export interface SqliteAuthStateHandle {
  state: AuthenticationState;
  dbPath: string;
  saveCreds: () => Promise<void>;
  snapshotCreds: (reason?: string) => void;
  archiveAndReset: (reason: string) => Promise<string | null>;
  close: () => void;
  hasStoredCreds: () => boolean;
  getPragmas: () => { journalMode: string; synchronous: number };
}

/**
 * Reverses Baileys `useMultiFileAuthState` filename escaping back into `(category, keyId)`.
 */
export function parseLegacyAuthFileName(
  fileName: string
): { category: keyof SignalDataTypeMap; keyId: string } | null {
  if (!fileName.endsWith(".json") || fileName === "creds.json") {
    return null;
  }

  const base = fileName.slice(0, -".json".length);
  for (const category of LEGACY_KEY_CATEGORIES) {
    const prefix = `${category}-`;
    if (base.startsWith(prefix)) {
      const rawId = base.slice(prefix.length);
      if (!rawId) return null;

      let keyId = rawId;
      if (category === "sender-key") {
        // Baileys escapes `::` separators in `SenderKeyName.serialize()` to `--`
        keyId = rawId.replace(/--/g, "::");
      } else if (category === "app-state-sync-key") {
        // Baileys escapes `/` in base64 sync key IDs to `__`
        keyId = rawId.replace(/__/g, "/");
      }
      return { category, keyId };
    }
  }
  return null;
}

function makeBackupStamp(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${iso}-${suffix}`;
}

async function moveFileToBackup(srcPath: string, destPath: string): Promise<void> {
  try {
    await fs.rename(srcPath, destPath);
  } catch (err: any) {
    if (err?.code === "EXDEV") {
      await fs.copyFile(srcPath, destPath);
      await fs.unlink(srcPath);
    } else {
      throw err;
    }
  }
}

async function moveLegacyCredsToBackups(authDir: string, stamp: string): Promise<void> {
  const legacyCredsPath = path.join(authDir, "creds.json");
  const exists = await fs
    .access(legacyCredsPath)
    .then(() => true)
    .catch(() => false);
  if (!exists) return;

  const backupsDir = path.join(authDir, "backups");
  await fs.mkdir(backupsDir, { recursive: true });
  await moveFileToBackup(legacyCredsPath, path.join(backupsDir, `creds-legacy-${stamp}.json`));
}

async function pruneBackupFiles(backupsDir: string, prefix: string, ext: string, maxKeep: number): Promise<void> {
  const entries = await fs.readdir(backupsDir).catch(() => []);
  const matching = entries.filter((f) => f.startsWith(prefix) && f.endsWith(ext)).sort();
  if (matching.length <= maxKeep) return;
  const toDelete = matching.slice(0, matching.length - maxKeep);
  for (const name of toDelete) {
    await fs.unlink(path.join(backupsDir, name)).catch(() => {});
  }
}

function isValidCredsObject(value: unknown): value is AuthenticationCreds {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export async function createSqliteAuthState(
  authDir: string,
  options?: SqliteAuthStateOptions
): Promise<SqliteAuthStateHandle> {
  const logger = options?.logger;
  const maxBackups = Math.max(1, options?.maxBackups ?? 5);

  await fs.mkdir(authDir, { recursive: true });
  const dbPath = path.join(authDir, "auth.sqlite");
  const db = new Database(dbPath);

  let closed = false;
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
    db.pragma("busy_timeout = 5000");
    db.pragma("temp_store = MEMORY");

    db.exec(`
      CREATE TABLE IF NOT EXISTS auth_creds (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        data       TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_keys (
        category   TEXT NOT NULL,
        key_id     TEXT NOT NULL,
        data       TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (category, key_id)
      );
      CREATE INDEX IF NOT EXISTS idx_auth_keys_category ON auth_keys(category);

      CREATE TABLE IF NOT EXISTS creds_backups (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        data       TEXT NOT NULL,
        reason     TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const getCredsStmt = db.prepare(`SELECT data FROM auth_creds WHERE id = 1`);
    const upsertCredsStmt = db.prepare(`
      INSERT INTO auth_creds (id, data, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `);
    const insertBackupStmt = db.prepare(`
      INSERT INTO creds_backups (data, reason, created_at)
      VALUES (?, ?, ?)
    `);
    const pruneBackupsStmt = db.prepare(`
      DELETE FROM creds_backups
      WHERE id NOT IN (SELECT id FROM creds_backups ORDER BY id DESC LIMIT ?)
    `);
    const upsertKeyStmt = db.prepare(`
      INSERT INTO auth_keys (category, key_id, data, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(category, key_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `);
    const deleteKeyStmt = db.prepare(`
      DELETE FROM auth_keys WHERE category = ? AND key_id = ?
    `);
    const clearKeysStmt = db.prepare(`DELETE FROM auth_keys`);
    const setMetaStmt = db.prepare(`
      INSERT INTO auth_meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    // 1. One-time reversible migration from legacy `useMultiFileAuthState` JSON files
    const existingCredsRow = getCredsStmt.get() as { data: string } | undefined;
    const legacyCredsPath = path.join(authDir, "creds.json");
    if (!existingCredsRow && fsSync.existsSync(legacyCredsPath)) {
      let legacyCredsSerialized: string | null = null;
      try {
        const rawCreds = await fs.readFile(legacyCredsPath, "utf8");
        const parsedCreds = JSON.parse(rawCreds, BufferJSON.reviver);
        if (isValidCredsObject(parsedCreds)) {
          legacyCredsSerialized = JSON.stringify(parsedCreds, BufferJSON.replacer);
        } else {
          logger?.warn?.("Legacy creds.json did not contain a valid credentials object");
        }
      } catch (err) {
        logger?.warn?.({ err }, "Failed to read legacy creds.json during SQLite auth migration");
      }

      if (legacyCredsSerialized) {
        const files = await fs.readdir(authDir).catch(() => []);
        const keyRows: Array<{ category: string; keyId: string; serialized: string }> = [];
        let skippedCorruptFiles = 0;

        for (const fileName of files) {
          const parsedName = parseLegacyAuthFileName(fileName);
          if (!parsedName) continue;
          try {
            const raw = await fs.readFile(path.join(authDir, fileName), "utf8");
            if (!raw || raw.trim().length === 0) {
              skippedCorruptFiles++;
              logger?.warn?.({ fileName }, "Skipped empty legacy Baileys key file during migration");
              continue;
            }
            const parsedVal = JSON.parse(raw, BufferJSON.reviver);
            keyRows.push({
              category: parsedName.category,
              keyId: parsedName.keyId,
              serialized: JSON.stringify(parsedVal, BufferJSON.replacer),
            });
          } catch (err) {
            skippedCorruptFiles++;
            logger?.warn?.({ fileName, err }, "Skipped corrupted legacy Baileys key file during migration");
          }
        }

        const nowIso = new Date().toISOString();
        const migrateTx = db.transaction(() => {
          upsertCredsStmt.run(legacyCredsSerialized!, nowIso);
          for (const row of keyRows) {
            upsertKeyStmt.run(row.category, row.keyId, row.serialized, nowIso);
          }
          insertBackupStmt.run(legacyCredsSerialized!, "legacy_migration", nowIso);
          pruneBackupsStmt.run(maxBackups);
          setMetaStmt.run("migrated_from_json_at", nowIso);
        });
        migrateTx.immediate();

        logger?.info?.(
          { migratedKeys: keyRows.length, skippedCorruptFiles },
          "Migrated legacy Baileys auth files into SQLite"
        );
      }
    }

    // 2. Load credentials with self-healing fallback to verified `creds_backups` snapshots
    let creds: AuthenticationCreds | null = null;
    const storedRow = getCredsStmt.get() as { data: string } | undefined;
    if (storedRow?.data) {
      try {
        const parsed = JSON.parse(storedRow.data, BufferJSON.reviver);
        if (isValidCredsObject(parsed)) {
          creds = parsed;
        }
      } catch (err) {
        logger?.warn?.({ err }, "Primary auth_creds row failed JSON parse; checking backup snapshots");
      }
    }

    if (!creds) {
      const backups = db
        .prepare(`SELECT id, reason, data FROM creds_backups ORDER BY id DESC`)
        .all() as Array<{ id: number; reason: string; data: string }>;

      for (const snap of backups) {
        try {
          const parsedSnap = JSON.parse(snap.data, BufferJSON.reviver);
          if (isValidCredsObject(parsedSnap)) {
            creds = parsedSnap;
            const nowIso = new Date().toISOString();
            upsertCredsStmt.run(JSON.stringify(parsedSnap, BufferJSON.replacer), nowIso);
            logger?.warn?.(
              { backupId: snap.id, reason: snap.reason },
              "Recovered Baileys creds from verified backup snapshot"
            );
            break;
          }
        } catch {
          // Try older snapshot
        }
      }
    }

    if (!creds) {
      creds = initAuthCreds();
    }

    const writeCredsAtomic = (): void => {
      if (closed) return;
      const serialized = JSON.stringify(creds, BufferJSON.replacer);
      if (!serialized || serialized.length === 0) {
        throw new Error("Refusing to write empty serialized credentials");
      }
      const nowIso = new Date().toISOString();
      const tx = db.transaction(() => {
        upsertCredsStmt.run(serialized, nowIso);
      });
      tx.immediate();
    };

    const snapshotCreds = (reason: string = "connection_open"): void => {
      if (closed || !creds) return;
      try {
        const serialized = JSON.stringify(creds, BufferJSON.replacer);
        if (!serialized) return;
        const nowIso = new Date().toISOString();
        const tx = db.transaction(() => {
          insertBackupStmt.run(serialized, reason, nowIso);
          pruneBackupsStmt.run(maxBackups);
        });
        tx.immediate();
      } catch (err) {
        logger?.warn?.({ err, reason }, "Failed to checkpoint Baileys creds snapshot");
      }
    };

    const archiveAndReset = async (reason: string): Promise<string | null> => {
      const stamp = makeBackupStamp();
      const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, "_");
      const backupsDir = path.join(authDir, "backups");
      await fs.mkdir(backupsDir, { recursive: true });

      let backupDbPath: string | null = null;
      if (!closed) {
        try {
          db.pragma("wal_checkpoint(TRUNCATE)");
        } catch {
          // ignore
        }
        backupDbPath = path.join(backupsDir, `auth-${safeReason}-${stamp}.sqlite`);
        await fs.copyFile(dbPath, backupDbPath);
        await pruneBackupFiles(backupsDir, "auth-", ".sqlite", maxBackups);

        const clearTx = db.transaction(() => {
          db.prepare(`DELETE FROM auth_creds`).run();
          clearKeysStmt.run();
          db.prepare(`DELETE FROM creds_backups`).run();
        });
        clearTx.immediate();
      }

      await moveLegacyCredsToBackups(authDir, stamp);
      await pruneBackupFiles(backupsDir, "creds-legacy-", ".json", maxBackups);

      creds = initAuthCreds();
      state.creds = creds;
      return backupDbPath;
    };

    const close = (): void => {
      if (closed) return;
      closed = true;
      try {
        db.pragma("wal_checkpoint(TRUNCATE)");
      } catch {
        // ignore checkpoint errors during close
      }
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    };

    const state: AuthenticationState = {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          if (closed || ids.length === 0) {
            return data;
          }

          const uniqueIds = Array.from(new Set(ids));
          const placeholders = uniqueIds.map(() => "?").join(", ");
          const rows = db
            .prepare(`SELECT key_id, data FROM auth_keys WHERE category = ? AND key_id IN (${placeholders})`)
            .all(type, ...uniqueIds) as Array<{ key_id: string; data: string }>;

          for (const row of rows) {
            try {
              let value = JSON.parse(row.data, BufferJSON.reviver);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              if (value !== null && value !== undefined) {
                data[row.key_id] = value;
              }
            } catch (err) {
              logger?.warn?.(
                { category: type, keyId: row.key_id, err },
                "Corrupted auth_keys entry skipped during read"
              );
            }
          }
          return data;
        },

        set: async (data: SignalDataSet) => {
          if (closed) return;
          // Serialize every entry before opening a write transaction so partial errors never land
          const ops: Array<{ category: string; keyId: string; serialized: string | null }> = [];
          for (const category of Object.keys(data) as (keyof SignalDataSet)[]) {
            const entries = data[category];
            if (!entries) continue;
            for (const keyId of Object.keys(entries)) {
              const value = entries[keyId];
              if (value === null || value === undefined) {
                ops.push({ category, keyId, serialized: null });
              } else {
                const serialized = JSON.stringify(value, BufferJSON.replacer);
                ops.push({ category, keyId, serialized });
              }
            }
          }

          if (ops.length === 0) return;

          const nowIso = new Date().toISOString();
          const tx = db.transaction(() => {
            for (const op of ops) {
              if (op.serialized === null) {
                deleteKeyStmt.run(op.category, op.keyId);
              } else {
                upsertKeyStmt.run(op.category, op.keyId, op.serialized, nowIso);
              }
            }
          });
          tx.immediate();
        },

        clear: async () => {
          if (closed) return;
          const tx = db.transaction(() => {
            clearKeysStmt.run();
          });
          tx.immediate();
        },
      },
    };

    return {
      state,
      dbPath,
      saveCreds: async () => {
        writeCredsAtomic();
      },
      snapshotCreds,
      archiveAndReset,
      close,
      hasStoredCreds: () => {
        if (closed) return false;
        const row = getCredsStmt.get() as { data: string } | undefined;
        return Boolean(row?.data);
      },
      getPragmas: () => ({
        journalMode: String(db.pragma("journal_mode", { simple: true })),
        synchronous: Number(db.pragma("synchronous", { simple: true })),
      }),
    };
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Safely archives any existing SQLite or legacy `creds.json` auth state into `authDir/backups/`
 * and clears active credentials so the next start initiates fresh QR pairing.
 */
export async function archiveAndResetAuthDir(
  authDir: string,
  reason: string,
  activeHandle?: SqliteAuthStateHandle | null,
  options?: SqliteAuthStateOptions
): Promise<string | null> {
  if (activeHandle) {
    return activeHandle.archiveAndReset(reason);
  }

  const dbPath = path.join(authDir, "auth.sqlite");
  if (fsSync.existsSync(dbPath)) {
    const tempHandle = await createSqliteAuthState(authDir, options);
    try {
      return await tempHandle.archiveAndReset(reason);
    } finally {
      tempHandle.close();
    }
  }

  const stamp = makeBackupStamp();
  await moveLegacyCredsToBackups(authDir, stamp);
  return null;
}
