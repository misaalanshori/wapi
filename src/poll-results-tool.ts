import { Type } from "@sinclair/typebox";
import type { ChatHistoryStore, PollResultsSummary } from "./chat-history-store.js";
import { formatTimestampInTz } from "./chat-history-tool.js";

function formatSinglePoll(poll: PollResultsSummary, tz: string, includeVoters: boolean): string {
  const choiceLabel =
    poll.selectableCount === 0
      ? "multiple choice"
      : poll.selectableCount > 1
      ? `up to ${poll.selectableCount} choices`
      : "single choice";

  const lines: string[] = [
    `Poll "${poll.question}" (id:${poll.pollMessageId}, created ${formatTimestampInTz(poll.createdAtMs, tz)}, ${choiceLabel})`,
    `Total voters: ${poll.totalVoters}`,
  ];

  for (const opt of poll.options) {
    const pct =
      poll.totalVoters > 0 ? ` (${Math.round((opt.count / poll.totalVoters) * 100)}%)` : "";
    const voterList =
      includeVoters && opt.voters.length > 0 ? ` — Voters: ${opt.voters.join(", ")}` : "";
    lines.push(`- ${opt.name}: ${opt.count} vote(s)${pct}${voterList}`);
  }

  return lines.join("\n");
}

/**
 * Registers the session-scoped read-only `poll_results` tool for inspecting live WhatsApp
 * poll tallies and voter breakdowns in the bound `chatJid`.
 */
export function registerPollResultsTool(
  chatJid: string,
  store: ChatHistoryStore,
  tz: string
) {
  return (pi: any) => {
    pi.registerTool({
      name: "poll_results",
      label: "WhatsApp Poll Results",
      description:
        "Inspect live decrypted vote counts and voter breakdowns for WhatsApp polls in THIS chat. " +
        "Pass pollMessageId for full voter details on one poll, or omit it to list recent polls and tallies.",
      parameters: Type.Object({
        pollMessageId: Type.Optional(
          Type.String({
            description:
              "Optional poll message ID (e.g. from send_poll or chat_history). Omit to list recent polls in this chat.",
          })
        ),
        limit: Type.Optional(
          Type.Number({
            description: "When pollMessageId is omitted, max recent polls to show (default 5, max 20).",
          })
        ),
      }),
      execute: async (_toolCallId: string, params: { pollMessageId?: string; limit?: number }) => {
        try {
          const pollId = params.pollMessageId?.trim();
          if (pollId) {
            const summary = store.getPollResults(chatJid, pollId);
            if (!summary) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Poll "${pollId}" was not found in the local archive for this chat.`,
                  },
                ],
              };
            }
            return {
              content: [{ type: "text", text: formatSinglePoll(summary, tz, true) }],
            };
          }

          const polls = store.listRecentPolls(chatJid, params.limit ?? 5);
          if (polls.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: "No polls have been archived in this chat yet.",
                },
              ],
            };
          }

          const rendered = polls.map((p) => formatSinglePoll(p, tz, true)).join("\n\n");
          return {
            content: [
              {
                type: "text",
                text: `Recent polls in this chat (${polls.length}):\n\n${rendered}`,
              },
            ],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: err?.message || String(err),
              },
            ],
          };
        }
      },
    });
  };
}
