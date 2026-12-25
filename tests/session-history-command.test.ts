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

  it("parses -n, --thinking, --full, and --full-long flags in any order and validates invalid inputs", () => {
    expect(parseHistoryCommandArgs("")).toEqual({
      ok: true,
      options: { count: 5, includeThinking: false, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("-n 3")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: false, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("--thinking")).toEqual({
      ok: true,
      options: { count: 5, includeThinking: true, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("-n 3 --thinking")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("--thinking -n 3")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("--full --thinking -n 2")).toEqual({
      ok: true,
      options: { count: 2, includeThinking: true, detail: "full" },
    });
    expect(parseHistoryCommandArgs("-n 2 --full-long --thinking")).toEqual({
      ok: true,
      options: { count: 2, includeThinking: true, detail: "full_long" },
    });
    expect(parseHistoryCommandArgs("--full-long --full 4")).toEqual({
      ok: true,
      options: { count: 4, includeThinking: false, detail: "full_long" },
    });
    expect(parseHistoryCommandArgs("--thinking -n=10")).toEqual({
      ok: true,
      options: { count: 10, includeThinking: true, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("3 --thinking")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("--thinking 3")).toEqual({
      ok: true,
      options: { count: 3, includeThinking: true, detail: "compact" },
    });
    expect(parseHistoryCommandArgs("-n 999 --thinking")).toEqual({
      ok: true,
      options: { count: 50, includeThinking: true, detail: "compact" },
    });

    expect(parseHistoryCommandArgs("-n").ok).toBe(false);
    expect(parseHistoryCommandArgs("-n 0").ok).toBe(false);
    expect(parseHistoryCommandArgs("-n abc").ok).toBe(false);
    expect(parseHistoryCommandArgs("--unknown").ok).toBe(false);
    expect(parseHistoryCommandArgs("--thinking foo").ok).toBe(false);
  });

  it("formats compact (default), --full (capped), and --full-long (untruncated) tool calls and results", () => {
    const longCmd = "echo " + "A".repeat(750);
    const longOutput = "OUTPUT_" + "B".repeat(1000) + "_END";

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
            {
              type: "thinking",
              thinking: "Step 1: inspect sqlite alerts table carefully.\nStep 2: decide whether to notify.",
            },
            { type: "text", text: "Checking alerts now." },
            { type: "toolCall", name: "bash", arguments: { command: longCmd } },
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
          content: [{ type: "text", text: `output with \`\`\`fences\`\`\` ${longOutput}` }],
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

    // 1. Default compact mode: 1-line previews matching progress log style
    const compact = formatSessionTranscript(entries, {
      count: 1,
      includeThinking: false,
      tz: "Asia/Jakarta",
    });
    expect(compact).not.toContain("Old turn 1");
    expect(compact).toContain("*Session Transcript*");
    expect(compact).toContain("_Last 1 of 2 user turn(s) | TZ: Asia/Jakarta_");
    expect(compact).toContain("*User* _[2026-12-25 09:00:00]_");
    expect(compact).toContain("> [Scheduled task] Check alerts");
    expect(compact).toContain("_Thinking hidden (use --thinking to view)_");
    expect(compact).not.toContain("Step 1: inspect sqlite alerts table carefully.");
    expect(compact).toContain("Checking alerts now.");
    expect(compact).toContain(`- \`bash\`: \`echo ${"A".repeat(35)}...\``);
    expect(compact).not.toContain("_END");
    expect(compact).not.toContain("```");
    expect(compact).toContain('- `no_reply`: "nothing new"');
    expect(compact).toContain("- `no_reply` *ERROR*: `sample error`");
    expect(compact).toContain("Internal closing note after no_reply.");

    // 2. --full mode: capped fenced args/results with truncation notice & backtick sanitization
    const full = formatSessionTranscript(entries, {
      count: 1,
      includeThinking: false,
      detail: "full",
      tz: "Asia/Jakarta",
    });
    expect(full).toContain("_+ full_");
    expect(full).toContain("```");
    expect(full).toContain("... (truncated,");
    expect(full).not.toContain("_END");
    expect(full).toContain("`\u200b`\u200b`fences`\u200b`\u200b`");

    // 3. --full-long + --thinking: completely untruncated args, outputs, and full thinking
    const fullLong = formatSessionTranscript(entries, {
      count: 1,
      includeThinking: true,
      detail: "full_long",
      tz: "Asia/Jakarta",
    });
    expect(fullLong).toContain("_+ full-long_");
    expect(fullLong).toContain("_+ full thinking_");
    expect(fullLong).toContain("_Thinking:_");
    expect(fullLong).toContain("> Step 1: inspect sqlite alerts table carefully.");
    expect(fullLong).toContain("> Step 2: decide whether to notify.");
    expect(fullLong).toContain(longCmd);
    expect(fullLong).toContain(longOutput);
    expect(fullLong).not.toContain("... (truncated,");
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

    const help = formatHelpMessage();
    expect(help).toContain("/history");
    expect(help).toContain("--full-long");

    const res = await gatekeeper.handleMessage({
      chatJid,
      senderJid: chatJid,
      text: "/history --thinking -n 2 --full-long",
    });
    expect(res).toEqual({ type: "reply", text: "TRANSCRIPT", sessionId });
    expect(onHistory).toHaveBeenCalledWith(sessionId, chatJid, {
      count: 2,
      includeThinking: true,
      detail: "full_long",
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
