import { Type } from "@sinclair/typebox";
import type { proto } from "@whiskeysockets/baileys";

export interface ReactSender {
  sendReaction: (chatJid: string, targetKey: proto.IMessageKey, emoji: string) => Promise<string>;
}

/**
 * Registers the session-scoped `react` Pi tool for sending or clearing WhatsApp emoji
 * reactions on messages in the active `chatJid`.
 */
export function registerReactTool(
  chatJid: string,
  sender: ReactSender,
  resolveMessageKey: (messageId: string) => proto.IMessageKey | null,
  isActiveEpoch?: () => boolean
) {
  return (pi: any) => {
    pi.registerTool({
      name: "react",
      label: "React to WhatsApp Message",
      description:
        "Send or clear an emoji reaction on a specific WhatsApp message in the active chat " +
        "(for example 👍, ✅, 👀, or empty string \"\" to remove your reaction). " +
        "Great for lightweight acknowledgments without adding noisy text replies.",
      parameters: Type.Object({
        messageId: Type.String({
          description: "Target WhatsApp message ID (e.g. from msg:<id> or chat_history) to react to.",
        }),
        emoji: Type.String({
          description: "Single emoji reaction (e.g. '👍', '✅', '👀'), or '' (empty string) to remove reaction.",
        }),
      }),
      execute: async (_toolCallId: string, params: { messageId: string; emoji: string }) => {
        try {
          const messageId = params.messageId?.trim();
          if (!messageId) {
            return {
              isError: true,
              content: [{ type: "text", text: "Missing required parameter 'messageId'." }],
            };
          }

          if (isActiveEpoch && !isActiveEpoch()) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Session is no longer active for this chat; reaction was not sent.",
                },
              ],
            };
          }

          const targetKey = resolveMessageKey(messageId);
          if (!targetKey) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Message ID "${messageId}" was not found in this chat.`,
                },
              ],
            };
          }

          const emoji = (params.emoji ?? "").trim();
          const sentId = await sender.sendReaction(chatJid, targetKey, emoji);

          return {
            content: [
              {
                type: "text",
                text: emoji
                  ? `Reacted with ${emoji} to message ${messageId} (ID: ${sentId})`
                  : `Cleared reaction on message ${messageId} (ID: ${sentId})`,
              },
            ],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to send reaction: ${err?.message || String(err)}`,
              },
            ],
          };
        }
      },
    });
  };
}
