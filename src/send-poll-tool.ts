import { Type } from "@sinclair/typebox";
import type { proto } from "@whiskeysockets/baileys";

export interface SendPollPayload {
  question: string;
  values: string[];
  selectableCount?: number;
  quoted?: proto.IWebMessageInfo;
}

export interface SendPollSender {
  sendPoll: (chatJid: string, payload: SendPollPayload) => Promise<string>;
}

/**
 * Registers the session-scoped `send_poll` Pi tool for creating native WhatsApp polls
 * inside the active `chatJid`.
 */
export function registerSendPollTool(
  chatJid: string,
  sender: SendPollSender,
  isActiveEpoch?: () => boolean,
  resolveQuotedMessage?: (messageId: string) => proto.IWebMessageInfo | null
) {
  return (pi: any) => {
    pi.registerTool({
      name: "send_poll",
      label: "Send WhatsApp Poll",
      description:
        "Create and send a native interactive WhatsApp poll in the active chat with 2 to 12 options " +
        "(single choice by default, or multi-choice).",
      parameters: Type.Object({
        question: Type.String({
          description: "Poll question or title shown at the top of the poll.",
        }),
        options: Type.Array(Type.String(), {
          description: "List of 2 to 12 distinct poll options.",
        }),
        allowMultiple: Type.Optional(
          Type.Boolean({
            description: "Allow participants to select more than one option (default false = single choice).",
          })
        ),
        maxSelections: Type.Optional(
          Type.Number({
            description:
              "Optional maximum number of choices when allowMultiple is true (omit for unlimited multi-choice).",
          })
        ),
        replyToMessageId: Type.Optional(
          Type.String({
            description:
              "Optional WhatsApp message ID (e.g. from msg:<id> or chat_history) to swipe-reply/quote with this poll.",
          })
        ),
      }),
      execute: async (
        _toolCallId: string,
        params: {
          question: string;
          options: string[];
          allowMultiple?: boolean;
          maxSelections?: number;
          replyToMessageId?: string;
        }
      ) => {
        try {
          if (isActiveEpoch && !isActiveEpoch()) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Session is no longer active for this chat; poll was not sent.",
                },
              ],
            };
          }

          const question = params.question?.trim();
          if (!question) {
            return {
              isError: true,
              content: [{ type: "text", text: "Poll question cannot be empty." }],
            };
          }

          const rawOptions = Array.isArray(params.options) ? params.options : [];
          const uniqueOptions: string[] = [];
          const seen = new Set<string>();
          for (const opt of rawOptions) {
            const trimmed = String(opt ?? "").trim();
            if (!trimmed) continue;
            const key = trimmed.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              uniqueOptions.push(trimmed);
            }
          }

          if (uniqueOptions.length < 2 || uniqueOptions.length > 12) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `WhatsApp polls require between 2 and 12 distinct non-empty options (got ${uniqueOptions.length}).`,
                },
              ],
            };
          }

          let selectableCount = 1;
          if (params.maxSelections !== undefined) {
            const n = Math.floor(params.maxSelections);
            if (!Number.isFinite(n) || n < 1 || n > uniqueOptions.length) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `maxSelections must be between 1 and ${uniqueOptions.length}.`,
                  },
                ],
              };
            }
            selectableCount = n;
          } else if (params.allowMultiple) {
            selectableCount = 0; // WhatsApp convention for unlimited multi-select
          }

          let quoted: proto.IWebMessageInfo | undefined;
          const replyId = params.replyToMessageId?.trim();
          if (replyId) {
            const resolved = resolveQuotedMessage?.(replyId) ?? null;
            if (!resolved) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Message ID "${replyId}" was not found in this chat.`,
                  },
                ],
              };
            }
            quoted = resolved;
          }

          const payload: SendPollPayload = {
            question,
            values: uniqueOptions,
            selectableCount,
          };
          if (quoted) {
            payload.quoted = quoted;
          }

          const messageId = await sender.sendPoll(chatJid, payload);
          return {
            content: [
              {
                type: "text",
                text: `Poll sent to WhatsApp: "${question}" (${uniqueOptions.length} options, ID: ${messageId})`,
              },
            ],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to send poll to WhatsApp: ${err?.message || String(err)}`,
              },
            ],
          };
        }
      },
    });
  };
}
