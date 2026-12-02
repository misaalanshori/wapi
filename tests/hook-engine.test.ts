import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { SessionRegistry } from "../src/session-registry.js";
import { HookEngine, type HookFireEvent } from "../src/hook-engine.js";

describe("HookEngine", () => {
  let tmpDir: string;
  let db: Database.Database;
  let registry: SessionRegistry;
  let engine: HookEngine | undefined;
  let firedEvents: HookFireEvent[];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-hook-engine-"));
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    firedEvents = [];
  });

  afterEach(async () => {
    if (engine) {
      await engine.stop();
      engine = undefined;
    }
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("triggers once hooks over loopback HTTP with JSON payload and returns 410 on repeat POST", async () => {
    registry.createSession("sess-1", "chat-1@s.whatsapp.net");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const healthRes = await fetch(`${engine.getBaseUrl()}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const { record, url } = await engine.createHook("sess-1", {
      label: "scraper",
      prompt: "Summarize scraped results and email user.",
    });
    expect(record.mode).toBe("once");
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hooks\/hk_[a-f0-9]{32}$/);

    const res1 = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rows: 42, status: "ok" }),
    });
    expect(res1.status).toBe(202);
    expect(await res1.json()).toMatchObject({ ok: true, status: "accepted", hookId: record.id });

    await vi.waitFor(() => {
      expect(firedEvents).toHaveLength(1);
    });
    expect(firedEvents[0].sessionId).toBe("sess-1");
    expect(firedEvents[0].chatJid).toBe("chat-1@s.whatsapp.net");
    expect(firedEvents[0].reason).toBe("triggered");
    expect(firedEvents[0].prompt).toContain("Summarize scraped results and email user.");
    expect(firedEvents[0].prompt).toContain('"rows": 42');

    // Second POST must return 410 Gone and never re-fire
    const res2 = await fetch(url, {
      method: "POST",
      body: "duplicate",
    });
    expect(res2.status).toBe(410);
    expect(firedEvents).toHaveLength(1);
  });

  it("accepts plain text bodies and empty POST with query parameters", async () => {
    registry.createSession("sess-text", "chat-text@s.whatsapp.net");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const h1 = await engine.createHook("sess-text", { prompt: "Check plain text" });
    const resText = await fetch(h1.url, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "Worker exited cleanly with 0 warnings",
    });
    expect(resText.status).toBe(202);

    const h2 = await engine.createHook("sess-text", { prompt: "Check query param" });
    const resQuery = await fetch(`${h2.url}?message=build%20ok&code=0`, {
      method: "POST",
    });
    expect(resQuery.status).toBe(202);

    await vi.waitFor(() => {
      expect(firedEvents).toHaveLength(2);
    });
    expect(firedEvents[0].prompt).toContain("Worker exited cleanly with 0 warnings");
    expect(firedEvents[1].prompt).toContain("build ok");
  });

  it("enforces cooldown and maxFires on persistent hooks", async () => {
    registry.createSession("sess-persist", "chat-p@g.us");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      minHookCooldownSeconds: 0.1,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const { url } = await engine.createHook("sess-persist", {
      mode: "persistent",
      cooldownSeconds: 0.2,
      maxFires: 2,
      prompt: "Inspect watcher event",
    });

    const f1 = await fetch(url, { method: "POST", body: "event-1" });
    expect(f1.status).toBe(202);

    // Immediate trigger inside cooldown -> 429
    const fTooFast = await fetch(url, { method: "POST", body: "event-too-soon" });
    expect(fTooFast.status).toBe(429);
    expect(fTooFast.headers.get("retry-after")).toBeTruthy();

    await new Promise((r) => setTimeout(r, 250));
    const f2 = await fetch(url, { method: "POST", body: "event-2" });
    expect(f2.status).toBe(202);

    // maxFires=2 reached -> consumed -> 410
    const f3 = await fetch(url, { method: "POST", body: "event-3" });
    expect(f3.status).toBe(410);

    await vi.waitFor(() => {
      expect(firedEvents).toHaveLength(2);
    });
    expect(firedEvents[0].prompt).toContain("event-1");
    expect(firedEvents[1].prompt).toContain("event-2");
  });

  it("routes triggered hooks dynamically to migrated chatJid after resumeSession", async () => {
    registry.createSession("sess-mig", "chat-A@s.whatsapp.net");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const { url } = await engine.createHook("sess-mig", { prompt: "Report completion" });

    // Migrate session from chat-A to chat-B
    registry.resumeSession("sess-mig", "chat-B@g.us");

    const res = await fetch(url, { method: "POST", body: "migrated-ok" });
    expect(res.status).toBe(202);

    await vi.waitFor(() => {
      expect(firedEvents).toHaveLength(1);
    });
    expect(firedEvents[0].chatJid).toBe("chat-B@g.us");
  });

  it("queues triggers while paused and delivers once with (catch-up) on resume", async () => {
    registry.createSession("sess-pause", "chat-pause@s.whatsapp.net");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const { url } = await engine.createHook("sess-pause", {
      label: "etl",
      prompt: "Analyze ETL finish",
    });

    registry.pauseSession("sess-pause");

    const res = await fetch(url, { method: "POST", body: "ETL rows=1200" });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: true, status: "queued_paused" });
    expect(firedEvents).toHaveLength(0);

    // Resume and catch up
    registry.resumeSession("sess-pause", "chat-pause@s.whatsapp.net");
    await engine.catchUpSession("sess-pause");

    expect(firedEvents).toHaveLength(1);
    expect(firedEvents[0].reason).toBe("catch_up");
    expect(firedEvents[0].prompt).toContain("(catch-up)");
    expect(firedEvents[0].prompt).toContain("ETL rows=1200");

    // Second catch-up does not duplicate
    await engine.catchUpSession("sess-pause");
    expect(firedEvents).toHaveLength(1);
  });

  it("supports dead-man notifyOnTimeout when TTL expires without firing", async () => {
    registry.createSession("sess-ttl", "chat-ttl@s.whatsapp.net");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      minTtlSeconds: 0.05,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    await engine.createHook("sess-ttl", {
      label: "loud-timeout",
      prompt: "Run fallback inspection",
      ttlSeconds: 0.08,
      notifyOnTimeout: true,
    });

    await engine.createHook("sess-ttl", {
      label: "silent-timeout",
      prompt: "Silent",
      ttlSeconds: 0.08,
      notifyOnTimeout: false,
    });

    await vi.waitFor(
      () => {
        expect(firedEvents).toHaveLength(1);
      },
      { timeout: 2000 }
    );

    expect(firedEvents[0].reason).toBe("timeout");
    expect(firedEvents[0].prompt).toContain("Hook Timed Out Without Firing");
    expect(firedEvents[0].prompt).toContain("loud-timeout");
    expect(firedEvents[0].prompt).toContain("Run fallback inspection");
  });

  it("spills oversized inline payloads to disk and rejects >maxBodyBytes with 413", async () => {
    registry.createSession("sess-payload", "chat-pay@s.whatsapp.net");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      inlinePayloadMaxChars: 120,
      maxBodyBytes: 512,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const { url } = await engine.createHook("sess-payload", { prompt: "Inspect output" });

    // > 512 bytes -> 413, hook must remain active
    const tooLargeRes = await fetch(url, {
      method: "POST",
      body: "X".repeat(600),
    });
    expect(tooLargeRes.status).toBe(413);
    expect(firedEvents).toHaveLength(0);

    // 300 bytes (>120 inline max, <512 body max) -> 202 and spills to disk
    const spillBody = "LINE-" + "Y".repeat(280);
    const spillRes = await fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: spillBody,
    });
    expect(spillRes.status).toBe(202);

    await vi.waitFor(() => {
      expect(firedEvents).toHaveLength(1);
    });
    expect(firedEvents[0].prompt).toContain("hook-events");
    expect(firedEvents[0].prompt).toContain("truncated");
  });

  it("enforces quotas, rejects malformed tokens, and persists hooks across engine restarts", async () => {
    registry.createSession("sess-restart", "chat-r@s.whatsapp.net");
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      maxHooksPerSession: 2,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const h1 = await engine.createHook("sess-restart", { prompt: "first" });
    await engine.createHook("sess-restart", { prompt: "second" });
    await expect(engine.createHook("sess-restart", { prompt: "third" })).rejects.toThrow(/Maximum hooks/);

    const badRes = await fetch(`${engine.getBaseUrl()}/hooks/not-a-valid-token`, { method: "POST" });
    expect(badRes.status).toBe(404);

    await engine.stop();

    // Start new engine instance against same dataDir
    engine = new HookEngine({
      dataDir: tmpDir,
      registry,
      port: 0,
      onFire: async (evt) => {
        firedEvents.push(evt);
      },
    });
    await engine.start();

    const rehydratedUrl = engine.getHookUrl(h1.record.id);
    const postRes = await fetch(rehydratedUrl, { method: "POST", body: "after-restart" });
    expect(postRes.status).toBe(202);

    await vi.waitFor(() => {
      expect(firedEvents).toHaveLength(1);
    });
    expect(firedEvents[0].prompt).toContain("after-restart");
  });
});
