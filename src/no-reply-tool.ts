import { Type } from "@sinclair/typebox";

/**
 * Registers the session-scoped `no_reply` Pi tool, allowing the assistant to suppress its
 * automatic end-of-turn WhatsApp message (for example, when a scheduled check finds nothing
 * worth notifying the user about, or after delivering everything via `send_message`).
 */
export function registerNoReplyTool(
  onNoReply: (reason?: string) => void,
  isActiveEpoch?: () => boolean
) {
  return (pi: any) => {
    pi.registerTool({
      name: "no_reply",
      label: "Suppress Final Reply",
      description:
        "Suppress your automatic end-of-turn WhatsApp message for the current turn. " +
        "Use when a scheduled check or hook has nothing worth notifying the user about, " +
        "or after you already sent everything needed via `send_message`, `send_file`, or `react`.",
      parameters: Type.Object({
        reason: Type.Optional(
          Type.String({
            description:
              "Optional short internal reason why no final reply is needed (never sent to WhatsApp).",
          })
        ),
      }),
      execute: async (_toolCallId: string, params: { reason?: string }) => {
        if (isActiveEpoch && !isActiveEpoch()) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Session is no longer active for this chat.",
              },
            ],
          };
        }

        const cleanedReason =
          typeof params?.reason === "string" ? params.reason.trim() || undefined : undefined;
        onNoReply(cleanedReason);

        return {
          content: [
            {
              type: "text",
              text: "No-reply armed for this turn: your final assistant text will not be sent to WhatsApp. You may now end your turn.",
            },
          ],
        };
      },
    });
  };
}
