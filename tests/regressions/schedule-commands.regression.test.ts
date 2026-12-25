import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { SessionRegistry } from "../../src/session-registry.js";
import { SessionGatekeeper, formatHelpMessage } from "../../src/session-gatekeeper.js";
import {
  formatSchedulesList,
  formatScheduleRunsLog,
} from "../../src/scheduler-engine.js";

describe("/schedules and /schedules-log commands", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  const chatJid = "6281234567890@s.whatsapp.net";
  const sessionId = "sess-sched-cmds";

  beforeEach(() => {
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    registry.createSession(sessionId, chatJid);
  });

  afterEach(() => {
    db.close();
  });

  it("documents /schedules [--inactive] [--prompt] and /schedules-log in /help", () => {
    const help = formatHelpMessage();
    expect(help).toContain("/schedules [--inactive] [--prompt]");
    expect(help).toContain("/schedules-log");
  });

  it("dispatches /schedules and parses /schedules-log limits cleanly", async () => {
    const onSchedules = vi.fn().mockResolvedValue("SCHEDULES_OUT");
    const onSchedulesLog = vi.fn().mockResolvedValue("LOGS_OUT");

    const gatekeeper = new SessionGatekeeper({
      secretWord: "secret",
      registry,
      sessionExistsOnDisk: () => true,
      onSchedules,
      onSchedulesLog,
    });

    const listRes = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules",
    });
    expect(listRes).toEqual({ type: "reply", text: "SCHEDULES_OUT", sessionId });
    expect(onSchedules).toHaveBeenLastCalledWith(sessionId, chatJid, {
      includeInactive: false,
      includePrompt: false,
    });

    const listInactiveRes = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules --inactive",
    });
    expect(listInactiveRes).toEqual({ type: "reply", text: "SCHEDULES_OUT", sessionId });
    expect(onSchedules).toHaveBeenLastCalledWith(sessionId, chatJid, {
      includeInactive: true,
      includePrompt: false,
    });

    await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules --prompt",
    });
    expect(onSchedules).toHaveBeenLastCalledWith(sessionId, chatJid, {
      includeInactive: false,
      includePrompt: true,
    });

    await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules --prompt --inactive",
    });
    expect(onSchedules).toHaveBeenLastCalledWith(sessionId, chatJid, {
      includeInactive: true,
      includePrompt: true,
    });

    await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules --inactive --prompt",
    });
    expect(onSchedules).toHaveBeenLastCalledWith(sessionId, chatJid, {
      includeInactive: true,
      includePrompt: true,
    });

    const badSchedCalls = onSchedules.mock.calls.length;
    const badSchedRes = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules --bogus",
    });
    expect(badSchedRes.type).toBe("reply");
    if (badSchedRes.type === "reply") {
      expect(badSchedRes.text).toContain("Usage: /schedules [--inactive] [--prompt]");
    }
    expect(onSchedules).toHaveBeenCalledTimes(badSchedCalls);

    // Default limit = 20
    const logDefault = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules-log",
    });
    expect(logDefault).toEqual({ type: "reply", text: "LOGS_OUT", sessionId });
    expect(onSchedulesLog).toHaveBeenLastCalledWith(sessionId, chatJid, 20);

    // Explicit -n 100
    await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules-log -n 100",
    });
    expect(onSchedulesLog).toHaveBeenLastCalledWith(sessionId, chatJid, 100);

    // Bare numeric 50
    await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules-log 50",
    });
    expect(onSchedulesLog).toHaveBeenLastCalledWith(sessionId, chatJid, 50);

    // -n=75 form
    await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules-log -n=75",
    });
    expect(onSchedulesLog).toHaveBeenLastCalledWith(sessionId, chatJid, 75);

    // Clamped to max 200
    await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules-log -n 999",
    });
    expect(onSchedulesLog).toHaveBeenLastCalledWith(sessionId, chatJid, 200);

    // Invalid arg returns usage hint without invoking handler
    const callsBefore = onSchedulesLog.mock.calls.length;
    const invalidRes = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules-log -n abc",
    });
    expect(invalidRes.type).toBe("reply");
    if (invalidRes.type === "reply") {
      expect(invalidRes.text).toContain("Usage: /schedules-log");
    }
    expect(onSchedulesLog).toHaveBeenCalledTimes(callsBefore);

    // Zero is rejected
    const zeroRes = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/schedules-log -n 0",
    });
    expect(zeroRes.type).toBe("reply");
    if (zeroRes.type === "reply") {
      expect(zeroRes.text).toContain("Usage: /schedules-log");
    }
    expect(onSchedulesLog).toHaveBeenCalledTimes(callsBefore);
  });

  it("formats schedule lists and run logs cleanly in the configured timezone", () => {
    expect(formatSchedulesList([], "Asia/Jakarta")).toContain("No active schedules");
    expect(formatSchedulesList([], "Asia/Jakarta", true)).toContain("No schedules found");
    expect(formatScheduleRunsLog([], 20, "Asia/Jakarta")).toContain("No schedule runs recorded");

    const sampleRecords = [
      {
        id: "id-active",
        label: "Morning Brief",
        kind: "recurring" as const,
        cronExpr: "0 8 * * *",
        prompt: "Summarize today's calendar and emails",
        createdAt: "2026-12-20T00:00:00.000Z",
        nextFireAt: "2026-12-26T01:00:00.000Z",
        lastFiredAt: "2026-12-25T01:00:00.000Z",
        enabled: 1,
      },
      {
        id: "id-done",
        label: null,
        kind: "once" as const,
        cronExpr: null,
        prompt: "One-off reminder",
        createdAt: "2026-12-20T00:00:00.000Z",
        nextFireAt: "2026-12-21T01:00:00.000Z",
        lastFiredAt: "2026-12-21T01:00:02.000Z",
        enabled: 0,
      },
    ];

    // Default: active only, no prompt text, with subtle hint about hidden inactive schedules
    const activeOnlyText = formatSchedulesList(sampleRecords, "Asia/Jakarta");
    expect(activeOnlyText).toContain("*Active Schedules* (1)");
    expect(activeOnlyText).toContain("Morning Brief");
    expect(activeOnlyText).toContain("2026-12-26 08:00:00");
    expect(activeOnlyText).not.toContain("Summarize today's calendar");
    expect(activeOnlyText).not.toContain("id-done");
    expect(activeOnlyText).toContain("/schedules --inactive");

    // Empty active with hidden inactive
    const onlyInactiveDefault = formatSchedulesList([sampleRecords[1]], "Asia/Jakarta");
    expect(onlyInactiveDefault).toContain("No active schedules");
    expect(onlyInactiveDefault).toContain("/schedules --inactive");

    // With --inactive (no prompt)
    const listText = formatSchedulesList(sampleRecords, "Asia/Jakarta", true);
    expect(listText).toContain("1 active, 1 inactive");
    expect(listText).toContain("Morning Brief");
    expect(listText).toContain("2026-12-26 08:00:00");
    expect(listText).toContain("id-done");
    expect(listText).toContain("INACTIVE");
    expect(listText).not.toContain("Summarize today's calendar");
    expect(listText).not.toContain("One-off reminder");

    // With --inactive and --prompt
    const withPromptText = formatSchedulesList(sampleRecords, "Asia/Jakarta", {
      includeInactive: true,
      includePrompt: true,
    });
    expect(withPromptText).toContain('Prompt: "Summarize today\'s calendar and emails"');
    expect(withPromptText).toContain('Prompt: "One-off reminder"');

    const logText = formatScheduleRunsLog(
      [
        {
          id: 2,
          scheduleId: "id-active",
          label: "Morning Brief",
          kind: "recurring",
          triggerType: "scheduled",
          status: "succeeded",
          firedAt: "2026-12-25T01:00:00.000Z",
          completedAt: "2026-12-25T01:00:01.250Z",
          durationMs: 1250,
          error: null,
        },
        {
          id: 1,
          scheduleId: "id-done",
          label: null,
          kind: "once",
          triggerType: "catch_up",
          status: "failed",
          firedAt: "2026-12-24T01:00:00.000Z",
          completedAt: "2026-12-24T01:00:00.500Z",
          durationMs: 500,
          error: "network timeout",
        },
      ],
      100,
      "Asia/Jakarta"
    );
    expect(logText).toContain("showing 2, limit 100, Asia/Jakarta");
    expect(logText).toContain("[SUCCEEDED] 2026-12-25 08:00:00 | Morning Brief");
    expect(logText).toContain("1250ms");
    expect(logText).toContain("[FAILED] 2026-12-24 08:00:00 | id-done");
    expect(logText).toContain("network timeout");
  });
});
