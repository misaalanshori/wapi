import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  parseHistoryCommandArgs,
  formatSessionTranscript,
} from "../src/session-history-formatter.js";
import { SessionRegistry } from "../src/session-registry.js";
import { SessionGatekeeper, formatHelpMessage } from "../src/session-gatekeeper.js";
import { AgentSessionManager } from "../src/agent-session-manager.js";

describe("/history command", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-history-cmd-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("parses -n and --thinking flags in any order and validates invalid inputs", () => {
    expect(parseHistoryCommandArgs("")).toEqual({
      ok: true,
      options: { count: 5, includeThinking: false },
    });
    expect(parseHistoryCommandArgs("-n 3")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: false },
    });
    expect(parseHistoryCommandArgs("--thinking")).toEqual({
      ok: true,
      options: { count: 5, includeThinking: true },
    });
    expect(parseHistoryCommandArgs("-n 3 --thinking")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true },
    });
    expect(parseHistoryCommandArgs("--thinking -n 3")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true },
    });
    expect(parseHistoryCommandArgs("--thinking -n=10")).toEqual({
      ok: true,
      options: { count: 10, includeThinking: true },
    });
    expect(parseHistoryCommandArgs("3 --thinking")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true },
    });
    expect(parseHistoryCommandArgs("--thinking 3")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true },
    });
    expect(parseHistoryCommandArgs("-n 999 --thinking")).toEqual({
      ok: true,
      options: { count: 50, includeThinking: true },
    });

    expect(parseHistoryCommandArgs("-n").ok).toBe(false);
    expect(parseHistoryCommandArgs("-n 0").ok).toBe(false);
    expect(parseHistoryCommandArgs("-n abc").ok).toBe(false);
    expect(parseHistoryCommandArgs("--unknown").ok).toBe(false);
    expect(parseHistoryCommandArgs("--thinking foo").ok).toBe(false);
  });

  it("formats last N user turns with WhatsApp syntax, tool calls/results, no_reply, and optional full thinking", () => {
    const entries: any[] = [
      {
        type: "message",
        timestamp: "2026-12-25T01:00:00.000Z",
        message: { role: "user", content: "Old turn 1" },
      },
      {
        type: "message",
        timestamp: "2026-12-25T01:00:05.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Old reply 1" }] },
      },
      {
        type: "message",
        timestamp: "2026-12-25T02:00:00.000Z",
        message: { role: "user", content: "[Scheduled task] Check alerts" },
      },
      {
        type: "message",
        timestamp: "2026-12-25T02:00:02.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Step 1: inspect sqlite alerts table carefully.\nStep 2: decide whether to notify." },
            { type: "text", text: "Checking alerts now." },
            { type: "toolCall", name: "bash", arguments: { command: "echo hi ```md```" } },
          ],
        },
      },
      {
        type: "message",
        timestamp: "2026-12-25T02:00:03.000Z",
        message: {
          role: "toolResult",
          toolName: "bash",
          isError: false,
          content: [{ type: "text", text: "output with ```fences``` inside" }],
        },
      },
      {
        type: "message",
        timestamp: "2026-12-25T02:00:04.000Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "no_reply", arguments: { reason: "nothing new" } }],
        },
      },
      {
        type: "message",
        timestamp: "2026-12-25T02:00:05.000Z",
        message: {
          role: "toolResult",
          toolName: "no_reply",
          isError: true,
          content: [{ type: "text", text: "sample error" }],
        },
      },
      {
        type: "message",
        timestamp: "2026-12-25T02:00:06.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Internal closing note after no_reply." }],
        },
      },
    ];

    const hidden = formatSessionTranscript(entries, {
      count: 1,
      includeThinking: false,
      tz: "Asia/Jakarta",
    });
    expect(hidden).not.toContain("Old turn 1");
    expect(hidden).toContain("*Session Transcript*");
    expect(hidden).toContain("_Last 1 of 2 user turn(s) | TZ: Asia/Jakarta_");
    expect(hidden).toContain("*User* _[2026-12-25 09:00:00]_");
    expect(hidden).toContain("> [Scheduled task] Check alerts");
    expect(hidden).toContain("_Thinking hidden (use --thinking to view)_");
    expect(hidden).not.toContain("Step 1: inspect sqlite alerts table carefully.");
    expect(hidden).toContain("Checking alerts now.");
    expect(hidden).toContain("- `bash`");
    expect(hidden).toContain("_[OK]_");
    expect(hidden).toContain("- `no_reply`");
    expect(hidden).toContain("*ERROR*");
    expect(hidden).toContain("Internal closing note after no_reply.");
    // Triple backticks inside payload are sanitized so WhatsApp code blocks don't break
    expect(hidden).toContain("`\u200b`\u200b`fences`\u200b`\u200b`");

    const shown = formatSessionTranscript(entries, {
      count: 1,
      includeThinking: true,
      tz: "Asia/Jakarta",
    });
    expect(shown).toContain("_+ full thinking_");
    expect(shown).toContain("_Thinking:_");
    expect(shown).toContain("> Step 1: inspect sqlite alerts table carefully.");
    expect(shown).toContain("> Step 2: decide whether to notify.");
  });

  it("routes /history through SessionGatekeeper and documents it in /help", async () => {
    const db = new Database(":memory:");
    const registry = new SessionRegistry(db);
    const chatJid = "628111222333@s.whatsapp.net";
    const sessionId = "sess-hist";
    registry.createSession(sessionId, chatJid);

    const onHistory = vi.fn().mockResolvedValue("TRANSCRIPT");
    const gatekeeper = new SessionGatekeeper({
      secretWord: "secret",
      registry,
      sessionExistsOnDisk: () => true,
      onHistory,
    });

    expect(formatHelpMessage()).toContain("/history");

    const res = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/history --thinking -n 2",
    });
    expect(res).toEqual({ type: "reply", text: "TRANSCRIPT", sessionId });
    expect(onHistory).toHaveBeenCalledWith(sessionId, chatJid, {
      count: 2,
      includeThinking: true,
    });

    const bad = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/history --bogus",
    });
    expect(bad.type).toBe("reply");
    if (bad.type === "reply") {
      expect(bad.text).toContain("Usage: /history");
    }

    db.close();
  });

  it("reads transcripts from both persisted Pi JSONL files and live sessions via AgentSessionManager", async () => {
    const sessionId = "sess-disk-hist";
    const sessionDir = path.join(tmpDir, "sessions", sessionId);
    const piSessionDir = path.join(sessionDir, "pi-sessions");
    await fs.mkdir(piSessionDir, { recursive: true });

    const sm = SessionManager.create(sessionDir, piSessionDir);
    sm.appendMessage({
      role: "user",
      content: "Disk user message",
      timestamp: Date.parse("2026-12-25T03:00:00.000Z"),
    } as any);
    sm.appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Deep disk reasoning" },
        { type: "text", text: "Disk assistant answer" },
      ],
      timestamp: Date.parse("2026-12-25T03:00:05.000Z"),
    } as any);
    const filePath = sm.getSessionFile();
    await fs.writeFile(
      path.join(sessionDir, "meta.json"),
      JSON.stringify({ piSessionFile: filePath }),
      "utf8"
    );

    const manager = new AgentSessionManager({
      dataDir: tmpDir,
      sharedAgentDir: path.join(tmpDir, "pi-agent-home"),
      model: { id: "mock" },
      modelRuntime: {},
      tz: "Asia/Jakarta",
    });

    const empty = await manager.getSessionTranscript("nonexistent-session", {
      count: 5,
      includeThinking: false,
    });
    expect(empty).toBe("No session transcript recorded yet.");

    const fromDisk = await manager.getSessionTranscript(sessionId, {
      count: 5,
      includeThinking: true,
    });
    expect(fromDisk).toContain("Disk user message");
    expect(fromDisk).toContain("Deep disk reasoning");
    expect(fromDisk).toContain("Disk assistant answer");

    // Live session takes precedence over disk
    (manager as any).liveSessions.set(sessionId, {
      sessionManager: {
        getBranch: () => [
          {
            type: "message",
            timestamp: "2026-12-25T04:00:00.000Z",
            message: { role: "user", content: "Live user message" },
          },
          {
            type: "message",
            timestamp: "2026-12-25T04:00:02.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "Live reply" }] },
          },
        ],
      },
    });

    const fromLive = await manager.getSessionTranscript(sessionId, {
      count: 5,
      includeThinking: false,
    });
    expect(fromLive).toContain("Live user message");
    expect(fromLive).toContain("Live reply");
  });
});
