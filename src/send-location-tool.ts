import { Type } from "@sinclair/typebox";
import type { proto } from "@whiskeysockets/baileys";

export interface SendLocationPayload {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
  url?: string;
  quoted?: proto.IWebMessageInfo;
}

export interface SendLocationSender {
  sendLocation: (chatJid: string, payload: SendLocationPayload) => Promise<string>;
}

/**
 * Registers the session-scoped `send_location` Pi tool for sending native clickable
 * WhatsApp location pins in the bound `chatJid`.
 */
export function registerSendLocationTool(
  chatJid: string,
  sender: SendLocationSender,
  isActiveEpoch?: () => boolean,
  resolveQuotedMessage?: (messageId: string) => proto.IWebMessageInfo | null
) {
  return (pi: any) => {
    pi.registerTool({
      name: "send_location",
      label: "Send WhatsApp Location Pin",
      description:
        "Send a native clickable WhatsApp map location pin to the active chat using latitude/longitude and optional place name, address, or URL.",
      parameters: Type.Object({
        latitude: Type.Number({
          description: "Latitude in decimal degrees (-90 to 90).",
        }),
        longitude: Type.Number({
          description: "Longitude in decimal degrees (-180 to 180).",
        }),
        name: Type.Optional(
          Type.String({ description: "Optional place or venue name (e.g. 'Monas')." })
        ),
        address: Type.Optional(
          Type.String({ description: "Optional street address or area label." })
        ),
        url: Type.Optional(
          Type.String({ description: "Optional map or website URL." })
        ),
        replyToMessageId: Type.Optional(
          Type.String({
            description:
              "Optional WhatsApp message ID (e.g. from msg:<id> or chat_history) to swipe-reply/quote with this location pin.",
          })
        ),
      }),
      execute: async (
        _toolCallId: string,
        params: {
          latitude: number;
          longitude: number;
          name?: string;
          address?: string;
          url?: string;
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
                  text: "Session is no longer active for this chat; location was not sent.",
                },
              ],
            };
          }

          const lat = Number(params.latitude);
          const lng = Number(params.longitude);
          if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Invalid latitude (${params.latitude}). Must be a finite number between -90 and 90.`,
                },
              ],
            };
          }
          if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Invalid longitude (${params.longitude}). Must be a finite number between -180 and 180.`,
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

          const payload: SendLocationPayload = {
            latitude: lat,
            longitude: lng,
          };
          if (params.name?.trim()) payload.name = params.name.trim();
          if (params.address?.trim()) payload.address = params.address.trim();
          if (params.url?.trim()) payload.url = params.url.trim();
          if (quoted) payload.quoted = quoted;

          const messageId = await sender.sendLocation(chatJid, payload);
          const label = payload.name ? `"${payload.name}" (${lat}, ${lng})` : `(${lat}, ${lng})`;
          return {
            content: [
              {
                type: "text",
                text: `Location pin sent to WhatsApp: ${label} (ID: ${messageId})`,
              },
            ],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to send location to WhatsApp: ${err?.message || String(err)}`,
              },
            ],
          };
        }
      },
    });
  };
}
