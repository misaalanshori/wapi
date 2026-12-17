import { Type } from "@sinclair/typebox";
import type { proto } from "@whiskeysockets/baileys";
import path from "path";
import fs from "fs/promises";

export interface SendFilePayload {
  filePath: string;
  caption?: string;
  fileName?: string;
  voiceNote?: boolean;
  quoted?: proto.IWebMessageInfo;
}

export interface SendFileSender {
  sendFile: (chatJid: string, payload: SendFilePayload) => Promise<string>;
}

export function registerSendFileTool(
  chatJid: string,
  sessionDir: string,
  sender: SendFileSender,
  resolveQuotedMessage?: (messageId: string) => proto.IWebMessageInfo | null
) {
  return (pi: any) => {
    pi.registerTool({
      name: "send_file",
      label: "Send File to WhatsApp",
      description:
        "Send a local file, image, video, document (PDF, CSV, TXT, etc.), or audio back to the active WhatsApp chat.",
      parameters: Type.Object({
        filePath: Type.String({
          description:
            "Absolute or session-relative path of the file to send (e.g. 'report.pdf' or '/data/sessions/.../file.png')",
        }),
        caption: Type.Optional(
          Type.String({ description: "Optional caption text to accompany the file or image" })
        ),
        fileName: Type.Optional(
          Type.String({
            description: "Optional custom file name for document attachments (e.g. 'summary.pdf')",
          })
        ),
        voiceNote: Type.Optional(
          Type.Boolean({
            description:
              "When true, transcodes audio to Opus OGG and sends it as a native playable WhatsApp voice note (PTT).",
          })
        ),
        replyToMessageId: Type.Optional(
          Type.String({
            description:
              "Optional WhatsApp message ID (e.g. from msg:<id> or chat_history) to swipe-reply/quote in WhatsApp.",
          })
        ),
      }),
      execute: async (
        _toolCallId: string,
        params: {
          filePath: string;
          caption?: string;
          fileName?: string;
          voiceNote?: boolean;
          replyToMessageId?: string;
        }
      ) => {
        try {
          const resolvedPath = path.isAbsolute(params.filePath)
            ? params.filePath
            : path.resolve(sessionDir, params.filePath);

          let stat;
          try {
            stat = await fs.stat(resolvedPath);
          } catch {
            return {
              isError: true,
              content: [{ type: "text", text: `File not found on disk at: ${resolvedPath}` }],
            };
          }

          if (!stat.isFile()) {
            return {
              isError: true,
              content: [{ type: "text", text: `Path is not a regular file: ${resolvedPath}` }],
            };
          }

          if (stat.size === 0) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `File is empty (0 bytes) and cannot be sent: ${resolvedPath}`,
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

          const payload: SendFilePayload = {
            filePath: resolvedPath,
            caption: params.caption,
            fileName: params.fileName,
          };
          if (params.voiceNote === true) {
            payload.voiceNote = true;
          }
          if (quoted) {
            payload.quoted = quoted;
          }

          const messageId = await sender.sendFile(chatJid, payload);

          return {
            content: [
              {
                type: "text",
                text: `File successfully sent to WhatsApp (${path.basename(resolvedPath)}, ID: ${messageId})`,
              },
            ],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to send file to WhatsApp: ${err?.message || String(err)}`,
              },
            ],
          };
        }
      },
    });
  };
}
