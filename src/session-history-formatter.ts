import path from "path";
import { stripTimeAwareTags } from "pi-time-aware";

export type HistoryDetailLevel = "compact" | "full" | "full_long";

export interface HistoryCommandOptions {
  count: number;
  includeThinking: boolean;
  detail: HistoryDetailLevel;
}

const DEFAULT_HISTORY_COUNT = 5;
const MAX_HISTORY_COUNT = 50;
const MAX_TOOL_ARGS_CHARS = 600;
const MAX_TOOL_RESULT_CHARS = 800;
const MAX_COMPACT_RESULT_CHARS = 80;
const MAX_COMPACT_ERROR_CHARS = 120;

export const HISTORY_USAGE =
  "Usage: /history [-n <user_messages>] [--thinking] [--full|--full-long] (default -n 5, max 50; flags can be in any order)";

export function parseHistoryCommandArgs(
  rawArgs: string
): { ok: true; options: HistoryCommandOptions } | { ok: false; usage: string } {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return {
      ok: true,
      options: { count: DEFAULT_HISTORY_COUNT, includeThinking: false, detail: "compact" },
    };
  }

  const tokens = trimmed.split(/\s+/);
  let count = DEFAULT_HISTORY_COUNT;
  let includeThinking = false;
  let detail: HistoryDetailLevel = "compact";

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();

    if (lower === "--thinking") {
      includeThinking = true;
      continue;
    }

    if (lower === "--full-long") {
      detail = "full_long";
      continue;
    }

    if (lower === "--full") {
      if (detail !== "full_long") {
        detail = "full";
      }
      continue;
    }

    if (lower === "-n") {
      const next = tokens[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        return { ok: false, usage: HISTORY_USAGE };
      }
      const parsed = Number.parseInt(next, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return { ok: false, usage: HISTORY_USAGE };
      }
      count = Math.min(MAX_HISTORY_COUNT, parsed);
      i += 1;
      continue;
    }

    if (lower.startsWith("-n=")) {
      const val = token.slice(3);
      if (!/^\d+$/.test(val)) {
        return { ok: false, usage: HISTORY_USAGE };
      }
      const parsed = Number.parseInt(val, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return { ok: false, usage: HISTORY_USAGE };
      }
      count = Math.min(MAX_HISTORY_COUNT, parsed);
      continue;
    }

    if (/^\d+$/.test(token)) {
      const parsed = Number.parseInt(token, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return { ok: false, usage: HISTORY_USAGE };
      }
      count = Math.min(MAX_HISTORY_COUNT, parsed);
      continue;
    }

    return { ok: false, usage: HISTORY_USAGE };
  }

  return { ok: true, options: { count, includeThinking, detail } };
}

function formatTimestampInTz(value: string | number | undefined, tz: string): string {
  if (value === undefined || value === null || value === "") return "unknown time";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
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
    return date.toISOString();
  }
}

function sanitizeFencedCode(text: string): string {
  return text.replace(/```/g, "`\u200b`\u200b`");
}

function sanitizeInlineCode(text: string): string {
  return text.replace(/`/g, "'");
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... (truncated, ${text.length} chars total)`;
}

function truncateSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars)}...`;
}

function quoteLines(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function extractTextAndImageBlocks(content: unknown): string {
  if (typeof content === "string") {
    return stripTimeAwareTags(content).trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      const cleaned = stripTimeAwareTags(b.text).trim();
      if (cleaned) parts.push(cleaned);
    } else if (b.type === "image") {
      parts.push("_[Image attached]_");
    }
  }
  return parts.join("\n");
}

export function formatCompactToolCallPreview(name: string, rawArgs: unknown): string {
  const args =
    rawArgs && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>) : undefined;
  if (!args) return "";

  if (name === "bash" && args.command) {
    const cmd = sanitizeInlineCode(String(args.command).trim().replace(/\s+/g, " "));
    return `: \`${cmd.slice(0, 40)}${cmd.length > 40 ? "..." : ""}\``;
  }
  if (name === "sqlite_storage" && args.action) {
    return `: ${String(args.action)}`;
  }
  if (name === "schedule" && args.action) {
    return `: ${String(args.action)}${args.label ? ` (${String(args.label)})` : ""}`;
  }
  if (name === "hook" && args.action) {
    return `: ${String(args.action)}${args.label ? ` (${String(args.label)})` : ""}`;
  }
  if (name === "send_file" && args.filePath) {
    return `: ${path.basename(String(args.filePath))}`;
  }
  if (name === "send_message" && args.text) {
    const preview = stripTimeAwareTags(String(args.text)).trim().replace(/\s+/g, " ");
    return `: "${preview.slice(0, 40)}${preview.length > 40 ? "..." : ""}"`;
  }
  if (name === "react" && args.emoji !== undefined) {
    return args.emoji ? `: ${String(args.emoji)}` : ": clear";
  }
  if (name === "send_poll" && args.question) {
    const q = String(args.question).trim();
    return `: "${q.slice(0, 35)}${q.length > 35 ? "..." : ""}"`;
  }
  if (name === "send_location") {
    return args.name
      ? `: ${String(args.name)}`
      : `: (${String(args.latitude)}, ${String(args.longitude)})`;
  }
  if (name === "send_contact" && args.fullName) {
    return `: ${String(args.fullName)}`;
  }
  if (name === "poll_results") {
    return args.pollMessageId ? `: ${String(args.pollMessageId)}` : ": recent";
  }
  if (name === "group_info") {
    return args.query ? `: "${String(args.query)}"` : "";
  }
  if (name === "no_reply") {
    return args.reason ? `: "${truncateSingleLine(String(args.reason), 40)}"` : "";
  }
  if ((name === "read" || name === "write" || name === "edit") && args.path) {
    return `: \`${sanitizeInlineCode(path.basename(String(args.path)))}\``;
  }
  if (name === "grep" && args.pattern) {
    return `: "${truncateSingleLine(String(args.pattern), 40)}"`;
  }
  if ((name === "find" || name === "ls") && (args.pattern || args.path)) {
    const target = args.pattern ?? args.path;
    return `: \`${sanitizeInlineCode(truncateSingleLine(String(target), 40))}\``;
  }

  let fallback = "";
  try {
    fallback = JSON.stringify(args);
  } catch {
    fallback = String(args);
  }
  if (!fallback || fallback === "{}") return "";
  return `: \`${sanitizeInlineCode(truncateSingleLine(fallback, 60))}\``;
}

function formatToolArgs(args: unknown, detail: HistoryDetailLevel): string {
  if (args === undefined || args === null) return "";
  let serialized: string;
  if (typeof args === "string") {
    serialized = args.trim();
  } else {
    try {
      serialized = JSON.stringify(args, null, 2);
    } catch {
      serialized = String(args);
    }
  }
  if (!serialized || serialized === "{}") return "";
  const body =
    detail === "full_long" ? serialized : truncateText(serialized, MAX_TOOL_ARGS_CHARS);
  if (!body.includes("\n") && body.length <= 100 && !body.includes("`")) {
    return `\`${body}\``;
  }
  return `\n\`\`\`${sanitizeFencedCode(body)}\`\`\``;
}

export function formatSessionTranscript(
  entries: any[],
  options: { count: number; includeThinking: boolean; tz: string; detail?: HistoryDetailLevel }
): string {
  if (!Array.isArray(entries) || entries.length === 0) {
    return "No session transcript recorded yet.";
  }

  const userIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.type === "message" && entry?.message?.role === "user") {
      userIndices.push(i);
    }
  }

  if (userIndices.length === 0) {
    return "No session transcript recorded yet.";
  }

  const detail: HistoryDetailLevel = options.detail ?? "compact";
  const targetCount = Math.min(
    MAX_HISTORY_COUNT,
    Math.max(1, Math.trunc(options.count || DEFAULT_HISTORY_COUNT))
  );
  const shownUserCount = Math.min(targetCount, userIndices.length);
  const startIdx = userIndices[userIndices.length - shownUserCount];
  const slice = entries.slice(startIdx);

  const metaExtras: string[] = [];
  if (detail === "full") metaExtras.push("_+ full_");
  else if (detail === "full_long") metaExtras.push("_+ full-long_");
  if (options.includeThinking) metaExtras.push("_+ full thinking_");
  const extrasSuffix = metaExtras.length > 0 ? ` | ${metaExtras.join(" | ")}` : "";

  const blocks: string[] = [
    `*Session Transcript*\n_Last ${shownUserCount} of ${userIndices.length} user turn(s) | TZ: ${options.tz}_${extrasSuffix}`,
  ];

  for (const entry of slice) {
    if (!entry || typeof entry !== "object") continue;

    if (entry.type === "compaction") {
      const ts = formatTimestampInTz(entry.timestamp, options.tz);
      blocks.push(`_Context compacted [${ts}]_`);
      continue;
    }

    if (entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const ts = formatTimestampInTz(entry.timestamp ?? msg.timestamp, options.tz);

    if (msg.role === "user") {
      const body = extractTextAndImageBlocks(msg.content) || "_(empty message)_";
      blocks.push(`*User* _[${ts}]_\n${quoteLines(body)}`);
      continue;
    }

    if (msg.role === "assistant") {
      const parts: string[] = [`*Assistant* _[${ts}]_`];
      const content = Array.isArray(msg.content) ? msg.content : [];
      let hadHiddenThinking = false;
      const toolCalls: Array<{ name: string; arguments: unknown }> = [];
      const textParts: string[] = [];

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" && typeof block.thinking === "string") {
          const thinkingText = block.thinking.trim();
          if (!thinkingText) continue;
          if (options.includeThinking) {
            parts.push(`_Thinking:_\n${quoteLines(thinkingText)}`);
          } else {
            hadHiddenThinking = true;
          }
        } else if (block.type === "text" && typeof block.text === "string") {
          const cleaned = stripTimeAwareTags(block.text).trim();
          if (cleaned) textParts.push(cleaned);
        } else if (block.type === "toolCall") {
          toolCalls.push({
            name: String(block.name || "unknown"),
            arguments: block.arguments,
          });
        }
      }

      if (!options.includeThinking && hadHiddenThinking) {
        parts.push("_Thinking hidden (use --thinking to view)_");
      }

      for (const t of textParts) {
        parts.push(t);
      }

      for (const tc of toolCalls) {
        if (detail === "compact") {
          const preview = formatCompactToolCallPreview(tc.name, tc.arguments);
          parts.push(`- \`${tc.name}\`${preview}`);
        } else {
          const formattedArgs = formatToolArgs(tc.arguments, detail);
          parts.push(
            formattedArgs
              ? formattedArgs.startsWith("\n")
                ? `- \`${tc.name}\`${formattedArgs}`
                : `- \`${tc.name}\` ${formattedArgs}`
              : `- \`${tc.name}\``
          );
        }
      }

      if (parts.length === 1) {
        if (msg.errorMessage) {
          parts.push(`*Error:* ${String(msg.errorMessage)}`);
        } else {
          parts.push("_(empty assistant message)_");
        }
      }

      blocks.push(parts.join("\n"));
      continue;
    }

    if (msg.role === "toolResult") {
      const toolName = String(msg.toolName || "tool");
      const statusBadge = msg.isError ? "*ERROR*" : "_[OK]_";
      const resultText = extractTextAndImageBlocks(msg.content);
      if (!resultText) {
        blocks.push(`- \`${toolName}\` ${statusBadge}`);
      } else if (detail === "compact") {
        const cap = msg.isError ? MAX_COMPACT_ERROR_CHARS : MAX_COMPACT_RESULT_CHARS;
        const snippet = sanitizeInlineCode(truncateSingleLine(resultText, cap));
        blocks.push(`- \`${toolName}\` ${statusBadge}: \`${snippet}\``);
      } else {
        const body =
          detail === "full_long" ? resultText : truncateText(resultText, MAX_TOOL_RESULT_CHARS);
        blocks.push(`- \`${toolName}\` ${statusBadge}\n\`\`\`${sanitizeFencedCode(body)}\`\`\``);
      }
      continue;
    }
  }

  return blocks.join("\n\n");
}
