import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { BufferJSON, initAuthCreds, proto } from "@whiskeysockets/baileys";
import {
  createSqliteAuthState,
  archiveAndResetAuthDir,
  parseLegacyAuthFileName,
  type SqliteAuthStateHandle,
} from "../src/sqlite-auth-state.js";

describe("sqlite-auth-state", () => {
  let tmpDir: string;
  let authDir: string;
  let handles: SqliteAuthStateHandle[];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-sqlite-auth-"));
    authDir = path.join(tmpDir, "baileys-auth");
    handles = [];
  });

  afterEach(async () => {
    for (const h of handles) {
      h.close();
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("initializes WAL/FULL SQLite auth store, saves creds with Buffers, and writes/deletes keys atomically", async () => {
    const handle = await createSqliteAuthState(authDir);
    handles.push(handle);

    expect(handle.hasStoredCreds()).toBe(false);
    expect(handle.state.creds.registrationId).toBeGreaterThan(0);

    // Check WAL + synchronous=FULL pragmas directly on the active connection
    expect(handle.getPragmas()).toEqual({ journalMode: "wal", synchronous: 2 });

    handle.state.creds.me = { id: "6280000000001:1@s.whatsapp.net", name: "WAPI" };
    await handle.saveCreds();
    expect(handle.hasStoredCreds()).toBe(true);

    const appSyncKey = proto.Message.AppStateSyncKeyData.create({
      keyData: new Uint8Array([1, 2, 3, 4]),
    });
    await handle.state.keys.set({
      "pre-key": {
        "1": {
          public: Buffer.from("pub-1"),
          private: Buffer.from("priv-1"),
        },
        "2": {
          public: Buffer.from("pub-2"),
          private: Buffer.from("priv-2"),
        },
      },
      "app-state-sync-key": {
        "AAAA/test": appSyncKey,
      },
      tctoken: {
        __index: { token: Buffer.from('["123@lid"]') },
      },
    });

    // Atomicity check: if one item in a batch fails serialization before commit, zero changes land
    const cyclic: any = {};
    cyclic.self = cyclic;
    await expect(
      handle.state.keys.set({
        "pre-key": {
          "3": { public: Buffer.from("p3"), private: Buffer.from("s3") },
        },
        session: {
          "bad-session": cyclic,
        },
      })
    ).rejects.toThrow();

    const preKeysAfterFailedBatch = await handle.state.keys.get("pre-key", ["1", "2", "3"]);
    expect(preKeysAfterFailedBatch["3"]).toBeUndefined();
    expect(Buffer.from(preKeysAfterFailedBatch["1"].public).toString()).toBe("pub-1");

    // Delete pre-key 2 cleanly
    await handle.state.keys.set({ "pre-key": { "2": null } });

    handle.close();

    // Reopen and verify Buffers, proto objects, and deletes persisted atomically
    const reopened = await createSqliteAuthState(authDir);
    handles.push(reopened);

    expect(reopened.state.creds.me?.id).toBe("6280000000001:1@s.whatsapp.net");
    expect(Buffer.isBuffer(reopened.state.creds.noiseKey.public) || reopened.state.creds.noiseKey.public instanceof Uint8Array).toBe(true);

    const loadedPreKeys = await reopened.state.keys.get("pre-key", ["1", "2"]);
    expect(loadedPreKeys["1"]).toBeDefined();
    expect(loadedPreKeys["2"]).toBeUndefined();

    const loadedAppSync = await reopened.state.keys.get("app-state-sync-key", ["AAAA/test"]);
    expect(Buffer.from(loadedAppSync["AAAA/test"]!.keyData!).toString("hex")).toBe("01020304");

    const loadedTc = await reopened.state.keys.get("tctoken", ["__index"]);
    expect(Buffer.from(loadedTc.__index!.token).toString()).toBe('["123@lid"]');
  });

  it("parses all Baileys v7 legacy filenames accurately without corrupting tctoken __index", () => {
    expect(parseLegacyAuthFileName("creds.json")).toBeNull();
    expect(parseLegacyAuthFileName("sender-key-120363123456@g.us--628123456_0--0.json")).toEqual({
      category: "sender-key",
      keyId: "120363123456@g.us::628123456_0::0",
    });
    expect(parseLegacyAuthFileName("sender-key-memory-120363123456@g.us.json")).toEqual({
      category: "sender-key-memory",
      keyId: "120363123456@g.us",
    });
    expect(parseLegacyAuthFileName("app-state-sync-key-AAAA__yl.json")).toEqual({
      category: "app-state-sync-key",
      keyId: "AAAA/yl",
    });
    expect(parseLegacyAuthFileName("app-state-sync-version-regular_high.json")).toEqual({
      category: "app-state-sync-version",
      keyId: "regular_high",
    });
    expect(parseLegacyAuthFileName("tctoken-__index.json")).toEqual({
      category: "tctoken",
      keyId: "__index",
    });
    expect(parseLegacyAuthFileName("identity-key-10000000000001_0.1.json")).toEqual({
      category: "identity-key",
      keyId: "10000000000001_0.1",
    });
    expect(parseLegacyAuthFileName("lid-mapping-12345_reverse.json")).toEqual({
      category: "lid-mapping",
      keyId: "12345_reverse",
    });
  });

  it("migrates legacy JSON auth directory once cleanly, skips corrupt files, and leaves JSON rollback intact", async () => {
    await fs.mkdir(authDir, { recursive: true });
    const creds = initAuthCreds();
    creds.me = { id: "6280000000001:1@s.whatsapp.net", name: "Migrated" };
    creds.registered = true;

    const legacyFiles: Record<string, any> = {
      "creds.json": creds,
      "pre-key-1.json": { public: Buffer.from("pk1"), private: Buffer.from("sk1") },
      "session-12345_0.1.json": { enc: Buffer.from("sess") },
      "identity-key-12345_0.1.json": Buffer.from("idkey"),
      "sender-key-120363000111@g.us--628111_0--0.json": Buffer.from("sender-k"),
      "sender-key-memory-120363000111@g.us.json": { "628111@s.whatsapp.net": true },
      "app-state-sync-key-AAAA__yl.json": proto.Message.AppStateSyncKeyData.create({
        keyData: new Uint8Array([9, 8, 7]),
      }),
      "app-state-sync-version-regular_high.json": { version: 3, hash: Buffer.from("h"), indexValueMap: {} },
      "device-list-628111.json": ["0", "13"],
      "lid-mapping-9999_reverse.json": "628111",
      "tctoken-__index.json": { token: Buffer.from('["9999@lid"]') },
    };

    for (const [name, val] of Object.entries(legacyFiles)) {
      await fs.writeFile(path.join(authDir, name), JSON.stringify(val, BufferJSON.replacer), "utf8");
    }
    // Inject one corrupted legacy JSON file to verify migration survives partial corruption
    await fs.writeFile(path.join(authDir, "session-corrupt.json"), "{truncated", "utf8");

    const warnings: any[] = [];
    const handle = await createSqliteAuthState(authDir, {
      logger: { warn: (...args: any[]) => warnings.push(args), info: vi.fn() },
    });
    handles.push(handle);

    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(handle.state.creds.me?.name).toBe("Migrated");
    expect(handle.state.creds.registered).toBe(true);

    expect(await handle.state.keys.get("sender-key", ["120363000111@g.us::628111_0::0"])).toHaveProperty(
      ["120363000111@g.us::628111_0::0"]
    );
    expect(await handle.state.keys.get("app-state-sync-key", ["AAAA/yl"])).toHaveProperty(["AAAA/yl"]);
    expect(await handle.state.keys.get("tctoken", ["__index"])).toHaveProperty("__index");
    expect(await handle.state.keys.get("device-list", ["628111"])).toEqual({ "628111": ["0", "13"] });
    expect(await handle.state.keys.get("lid-mapping", ["9999_reverse"])).toEqual({ "9999_reverse": "628111" });

    // Original JSON files are preserved untouched as rollback copy
    const legacyStillExists = await fs
      .access(path.join(authDir, "creds.json"))
      .then(() => true)
      .catch(() => false);
    expect(legacyStillExists).toBe(true);

    // Mutate creds.json on disk and ensure reopening auth.sqlite does NOT re-import legacy files
    await fs.writeFile(path.join(authDir, "creds.json"), JSON.stringify({ stale: true }), "utf8");
    handle.close();

    const reopened = await createSqliteAuthState(authDir);
    handles.push(reopened);
    expect(reopened.state.creds.me?.name).toBe("Migrated");
  });

  it("self-heals corrupted auth_creds from rolling creds_backups snapshots", async () => {
    const handle = await createSqliteAuthState(authDir, { maxBackups: 3 });
    handles.push(handle);

    handle.state.creds.me = { id: "6280000000001:1@s.whatsapp.net", name: "GoodV1" };
    await handle.saveCreds();
    handle.snapshotCreds("snap-1");
    handle.snapshotCreds("snap-2");
    handle.state.creds.me = { id: "6280000000001:1@s.whatsapp.net", name: "GoodLatest" };
    await handle.saveCreds();
    handle.snapshotCreds("snap-3");
    handle.snapshotCreds("snap-4");

    // Verify rolling prune kept maxBackups = 3 rows
    const inspectDb = new Database(handle.dbPath);
    const countRow = inspectDb.prepare("SELECT COUNT(*) as cnt FROM creds_backups").get() as { cnt: number };
    expect(countRow.cnt).toBe(3);

    // Deliberately corrupt the active auth_creds JSON
    inspectDb.prepare("UPDATE auth_creds SET data = ? WHERE id = 1").run("{broken-json");
    inspectDb.close();
    handle.close();

    const recovered = await createSqliteAuthState(authDir);
    handles.push(recovered);
    expect(recovered.state.creds.me?.name).toBe("GoodLatest");
  });

  it("archives SQLite backup and moves legacy creds.json on archiveAndResetAuthDir", async () => {
    await fs.mkdir(authDir, { recursive: true });
    const legacyCreds = initAuthCreds();
    legacyCreds.me = { id: "6280000000001:1@s.whatsapp.net", name: "BeforeReset" };
    await fs.writeFile(path.join(authDir, "creds.json"), JSON.stringify(legacyCreds, BufferJSON.replacer));

    const handle = await createSqliteAuthState(authDir);
    handles.push(handle);
    expect(handle.hasStoredCreds()).toBe(true);

    await archiveAndResetAuthDir(authDir, "confirmed_logout", handle);
    expect(handle.hasStoredCreds()).toBe(false);

    const backupsDir = path.join(authDir, "backups");
    const backupFiles = await fs.readdir(backupsDir);
    expect(backupFiles.some((f) => f.startsWith("auth-confirmed_logout-") && f.endsWith(".sqlite"))).toBe(true);
    expect(backupFiles.some((f) => f.startsWith("creds-legacy-") && f.endsWith(".json"))).toBe(true);

    // Next start must initialize fresh credentials rather than re-importing dead creds
    handle.close();
    const fresh = await createSqliteAuthState(authDir);
    handles.push(fresh);
    expect(fresh.hasStoredCreds()).toBe(false);
    expect(fresh.state.creds.me).toBeUndefined();
  });
});
