import { Type } from "@sinclair/typebox";
import type { proto } from "@whiskeysockets/baileys";

export interface ContactCardInput {
  fullName: string;
  phone: string;
  email?: string;
  org?: string;
}

export interface SendContactPayload {
  displayName: string;
  contacts: Array<{ displayName: string; vcard: string }>;
  quoted?: proto.IWebMessageInfo;
}

export interface SendContactSender {
  sendContact: (chatJid: string, payload: SendContactPayload) => Promise<string>;
}

function sanitizeVcardValue(val: string): string {
  return val.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Builds an RFC-compliant vCard 3.0 string with WhatsApp `waid` metadata.
 */
export function buildVcard(contact: ContactCardInput): string {
  const fullName = sanitizeVcardValue(contact.fullName);
  const phone = sanitizeVcardValue(contact.phone);
  const digits = phone.replace(/\D/g, "");

  const parts = fullName.split(/\s+/).filter(Boolean);
  const firstName = parts[0] || fullName;
  const lastName = parts.length > 1 ? parts.slice(1).join(" ") : "";

  const lines: string[] = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:${lastName};${firstName};;;`,
    `FN:${fullName}`,
  ];

  if (contact.org?.trim()) {
    lines.push(`ORG:${sanitizeVcardValue(contact.org)};`);
  }

  lines.push(
    digits
      ? `TEL;type=CELL;type=VOICE;waid=${digits}:${phone}`
      : `TEL;type=CELL;type=VOICE:${phone}`
  );

  if (contact.email?.trim()) {
    lines.push(`EMAIL:${sanitizeVcardValue(contact.email)}`);
  }

  lines.push("END:VCARD");
  return lines.join("\n");
}

/**
 * Registers the session-scoped `send_contact` Pi tool for sharing native clickable
 * WhatsApp contact cards (vCards) in the bound `chatJid`.
 */
export function registerSendContactTool(
  chatJid: string,
  sender: SendContactSender,
  isActiveEpoch?: () => boolean,
  resolveQuotedMessage?: (messageId: string) => proto.IWebMessageInfo | null
) {
  return (pi: any) => {
    pi.registerTool({
      name: "send_contact",
      label: "Send WhatsApp Contact Card",
      description:
        "Send one or more native clickable WhatsApp contact cards (vCards) with name, phone number, and optional email or organization.",
      parameters: Type.Object({
        fullName: Type.Optional(
          Type.String({ description: "Contact's full display name (when sending a single contact)." })
        ),
        phone: Type.Optional(
          Type.String({
            description: "Contact's phone number in international format, e.g. '+6281234567890'.",
          })
        ),
        email: Type.Optional(Type.String({ description: "Optional email address." })),
        org: Type.Optional(Type.String({ description: "Optional company or organization name." })),
        contacts: Type.Optional(
          Type.Array(
            Type.Object({
              fullName: Type.String(),
              phone: Type.String(),
              email: Type.Optional(Type.String()),
              org: Type.Optional(Type.String()),
            }),
            { description: "Optional array to send multiple contacts together in one card bundle." }
          )
        ),
        replyToMessageId: Type.Optional(
          Type.String({
            description:
              "Optional WhatsApp message ID (e.g. from msg:<id> or chat_history) to swipe-reply/quote with this contact card.",
          })
        ),
      }),
      execute: async (
        _toolCallId: string,
        params: {
          fullName?: string;
          phone?: string;
          email?: string;
          org?: string;
          contacts?: ContactCardInput[];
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
                  text: "Session is no longer active for this chat; contact card was not sent.",
                },
              ],
            };
          }

          const rawList: ContactCardInput[] =
            Array.isArray(params.contacts) && params.contacts.length > 0
              ? params.contacts
              : params.fullName || params.phone
              ? [
                  {
                    fullName: params.fullName ?? "",
                    phone: params.phone ?? "",
                    email: params.email,
                    org: params.org,
                  },
                ]
              : [];

          if (rawList.length === 0) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Provide 'fullName' and 'phone', or a non-empty 'contacts' array.",
                },
              ],
            };
          }

          const builtContacts: Array<{ displayName: string; vcard: string }> = [];
          for (const entry of rawList) {
            const name = entry.fullName?.trim();
            const phone = entry.phone?.trim();
            const digits = phone?.replace(/\D/g, "") ?? "";
            if (!name) {
              return {
                isError: true,
                content: [{ type: "text", text: "Each contact requires a non-empty 'fullName'." }],
              };
            }
            if (!phone || digits.length < 3) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Contact "${name}" requires a valid phone number with digits.`,
                  },
                ],
              };
            }
            builtContacts.push({
              displayName: name,
              vcard: buildVcard({ ...entry, fullName: name, phone }),
            });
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

          const displayName =
            builtContacts.length === 1
              ? builtContacts[0].displayName
              : `${builtContacts[0].displayName} and ${builtContacts.length - 1} more`;

          const payload: SendContactPayload = {
            displayName,
            contacts: builtContacts,
          };
          if (quoted) payload.quoted = quoted;

          const messageId = await sender.sendContact(chatJid, payload);
          return {
            content: [
              {
                type: "text",
                text: `Contact card(s) sent to WhatsApp: ${builtContacts.map((c) => c.displayName).join(", ")} (ID: ${messageId})`,
              },
            ],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to send contact card to WhatsApp: ${err?.message || String(err)}`,
              },
            ],
          };
        }
      },
    });
  };
}
