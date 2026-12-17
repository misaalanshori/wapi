import { Type } from "@sinclair/typebox";
import type { proto } from "@whiskeysockets/baileys";
import { stripTimeAwareTags } from "pi-time-aware";
import { chunkMessage } from "./message-chunker.js";

export interface SendMessageSender {
  sendMessage: (
    chatJid: string,
    text: string,
    options?: { quoted?: proto.IWebMessageInfo }
  ) => Promise<string>;
}

/**
 * Registers the session-scoped `send_message` Pi tool, bound exclusively to `chatJid`.
 * Enforces optional active-epoch checks before every chunk and invokes `onSent` only after
 * all chunks are delivered so callers can suppress verbatim end-of-turn duplicates safely.
 */
export function registerSendMessageTool(
  chatJid: string,
  sender: SendMessageSender,
  isActiveEpoch?: () => boolean,
  onSent?: (cleanText: string) => void,
  resolveQuotedMessage?: (messageId: string) => proto.IWebMessageInfo | null
) {
  return (pi: any) => {
    pi.registerTool({
      name: "send_message",
      label: "Send Message to WhatsApp",
      description:
        "Send a standalone regular text message immediately to the active WhatsApp chat mid-turn " +
        "(for example, a quick heads-up, status update, or intermediate result before continuing long work). " +
        "Your final turn response is delivered automatically at the end of the turn, so do not repeat text you already sent with this tool.",
      parameters: Type.Object({
        text: Type.String({
          description:
            "The text message to send immediately to the active WhatsApp chat. Supports WhatsApp formatting and @phone mentions.",
        }),
        replyToMessageId: Type.Optional(
          Type.String({
            description:
              "Optional WhatsApp message ID (e.g. from msg:<id> or chat_history) to swipe-reply/quote in WhatsApp.",
          })
        ),
      }),
      execute: async (
        _toolCallId: string,
        params: { text: string; replyToMessageId?: string }
      ) => {
        try {
          const cleanText = stripTimeAwareTags(params.text ?? "");
          if (!cleanText || cleanText.trim().length === 0) {
            return {
              isError: true,
              content: [{ type: "text", text: "Cannot send an empty message to WhatsApp." }],
            };
          }

          if (isActiveEpoch && !isActiveEpoch()) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Session is no longer active for this chat; message was not sent.",
                },
              ],
            };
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

          const chunks = chunkMessage(cleanText, 4000);
          const messageIds: string[] = [];

          for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            if (isActiveEpoch && !isActiveEpoch()) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Session was paused or rebound mid-send; remaining chunks were not sent.",
                  },
                ],
              };
            }
            const msgId =
              i === 0 && quoted
                ? await sender.sendMessage(chatJid, chunk, { quoted })
                : await sender.sendMessage(chatJid, chunk);
            messageIds.push(msgId);
          }

          onSent?.(cleanText.trim());

          const idSummary =
            messageIds.length === 1
              ? `ID: ${messageIds[0]}`
              : `${messageIds.length} chunks, IDs: ${messageIds.join(", ")}`;

          return {
            content: [
              {
                type: "text",
                text: `Message successfully sent to WhatsApp (${idSummary})`,
              },
            ],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to send message to WhatsApp: ${err?.message || String(err)}`,
              },
            ],
          };
        }
      },
    });
  };
}
