import type { proto } from "@whiskeysockets/baileys";

export type MessageKind =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "document"
  | "location"
  | "contact"
  | "poll";

export interface QuotedMessageInfo {
  stanzaId?: string;
  participant?: string;
  phone?: string;
  lid?: string;
  text?: string;
  rawMessage?: proto.IWebMessageInfo;
}

export interface ExtractedMessage {
  chatJid: string;
  senderJid: string;
  senderName?: string;
  senderPhone?: string;
  senderLid?: string;
  fromMe: boolean;
  messageId: string;
  kind: MessageKind;
  text: string;
  mentionedJids: string[];
  quoted?: QuotedMessageInfo;
  rawMessage?: proto.IWebMessageInfo;
  mediaInfo?: {
    mimeType: string;
    fileName?: string;
    fileLength?: number;
    seconds?: number;
    isPtt?: boolean;
  };
}

export function unwrapMessageContent(m: proto.IMessage | null | undefined): proto.IMessage | null | undefined {
  if (!m) return m;
  if (m.viewOnceMessage?.message) return unwrapMessageContent(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2?.message) return unwrapMessageContent(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension?.message) return unwrapMessageContent(m.viewOnceMessageV2Extension.message);
  if (m.ephemeralMessage?.message) return unwrapMessageContent(m.ephemeralMessage.message);
  if (m.documentWithCaptionMessage?.message) return unwrapMessageContent(m.documentWithCaptionMessage.message);
  return m;
}

export function parseVcardSummary(vcard?: string | null, fallbackName?: string | null): string {
  const raw = typeof vcard === "string" ? vcard : "";
  const lines = raw.split(/\r?\n/);
  let fn = "";
  const phones: string[] = [];
  const emails: string[] = [];
  let org = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const left = line.slice(0, colonIdx);
    const val = line.slice(colonIdx + 1).trim();
    const key = left.split(";")[0].toUpperCase();

    if (key === "FN" && val && !fn) {
      fn = val;
    } else if (key === "TEL") {
      if (val && !phones.includes(val)) {
        phones.push(val);
      } else {
        const waidMatch = left.match(/waid=([^;:]+)/i);
        if (waidMatch?.[1]) {
          const waPhone = `+${waidMatch[1].replace(/^\+/, "")}`;
          if (!phones.includes(waPhone)) phones.push(waPhone);
        }
      }
    } else if (key === "EMAIL" && val && !emails.includes(val)) {
      emails.push(val);
    } else if (key === "ORG" && val && !org) {
      org = val.replace(/;+$/, "").replace(/;/g, ", ").trim();
    }
  }

  const name = fn || fallbackName?.trim() || "Unknown Contact";
  const details = [...phones, ...emails, ...(org ? [org] : [])];
  return details.length > 0 ? `${name} (${details.join(", ")})` : name;
}

function formatLocationText(loc: any, isLive: boolean): string | undefined {
  if (!loc) return undefined;
  const lat = Number(loc.degreesLatitude);
  const lng = Number(loc.degreesLongitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;

  const label = [loc.name?.trim(), loc.address?.trim()].filter(Boolean).join(" — ");
  const note = (loc.comment ?? loc.caption)?.trim();
  const url = loc.url?.trim();
  const tag = isLive ? "Location (Live)" : "Location";

  const parts = [label ? `${label} (${lat}, ${lng})` : `${lat}, ${lng}`];
  if (note) parts.push(`"${note}"`);
  if (url) parts.push(url);
  return `[${tag}: ${parts.join(" | ")}]`;
}

function formatContactsText(m: proto.IMessage): string | undefined {
  if (m.contactMessage) {
    return `[Contact: ${parseVcardSummary(m.contactMessage.vcard, m.contactMessage.displayName)}]`;
  }
  if (m.contactsArrayMessage) {
    const items = m.contactsArrayMessage.contacts ?? [];
    if (items.length === 0) {
      const dn = m.contactsArrayMessage.displayName?.trim() || "Contacts";
      return `[Contacts: ${dn}]`;
    }
    const summaries = items.map((c) => parseVcardSummary(c.vcard, c.displayName));
    return `[Contacts (${items.length}): ${summaries.join("; ")}]`;
  }
  return undefined;
}

function getPollCreationContent(m: proto.IMessage): proto.Message.IPollCreationMessage | null | undefined {
  return (
    m.pollCreationMessage ??
    m.pollCreationMessageV2 ??
    m.pollCreationMessageV3 ??
    m.pollCreationMessageV5
  );
}

function formatPollText(poll: proto.Message.IPollCreationMessage | null | undefined): string | undefined {
  if (!poll) return undefined;
  const question = poll.name?.trim();
  const opts = Array.isArray(poll.options)
    ? poll.options.map((o) => o?.optionName?.trim()).filter((x): x is string => Boolean(x))
    : [];
  if (!question && opts.length === 0) return undefined;

  const count = poll.selectableOptionsCount ?? 1;
  const choiceHint =
    count === 0 ? "multiple choice" : count > 1 ? `up to ${count} choices` : "single choice";
  const optsText = opts.map((o, idx) => `${idx + 1}. ${o}`).join(" | ");
  return `[Poll: "${question || "Untitled"}"${optsText ? ` | Options: ${optsText}` : ""} (${choiceHint})]`;
}

export function extractMessageText(msg: proto.IWebMessageInfo): string | null {
  const m = unwrapMessageContent(msg.message);
  if (!m) return null;

  const pollText = formatPollText(getPollCreationContent(m));
  const locationText =
    formatLocationText(m.locationMessage, false) ??
    formatLocationText(m.liveLocationMessage, true);
  const contactText = formatContactsText(m);

  const text =
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    (m.videoMessage
      ? m.videoMessage.caption?.trim() || (m.videoMessage.gifPlayback ? "[GIF]" : "[Video]")
      : undefined) ??
    (m.stickerMessage ? (m.stickerMessage.isAnimated ? "[Animated Sticker]" : "[Sticker]") : undefined) ??
    (m.documentMessage
      ? m.documentMessage.caption?.trim() || `[Document: ${m.documentMessage.fileName || "document"}]`
      : undefined) ??
    locationText ??
    contactText ??
    pollText ??
    (m as any).buttonsResponseMessage?.selectedButtonId ??
    (m as any).listResponseMessage?.singleSelectReply?.selectedRowId ??
    (m as any).templateButtonReplyMessage?.selectedId;
  if (!text || text.trim().length === 0) {
    return null;
  }
  return text;
}

export function extractMessageInfo(msg: proto.IWebMessageInfo): ExtractedMessage | null {
  const key = msg.key;
  if (!key) return null;

  const chatJid = key.remoteJid;
  if (!chatJid) return null;

  const m = unwrapMessageContent(msg.message);
  if (!m) return null;

  const senderJid = key.participant ?? chatJid;
  const fromMe = Boolean(key.fromMe);
  const messageId = key.id ?? "";
  const senderName = msg.pushName?.trim() || undefined;

  let senderPhone: string | undefined;
  let senderLid: string | undefined;
  const userPart = senderJid.split("@")[0].split(":")[0];
  if (senderJid.endsWith("@s.whatsapp.net") && /^\d+$/.test(userPart)) {
    senderPhone = `+${userPart}`;
  } else if (senderJid.endsWith("@lid")) {
    senderLid = userPart;
  }

  const pollContent = getPollCreationContent(m);
  const contextInfo =
    m.extendedTextMessage?.contextInfo ??
    m.imageMessage?.contextInfo ??
    m.videoMessage?.contextInfo ??
    m.audioMessage?.contextInfo ??
    m.documentMessage?.contextInfo ??
    (m.stickerMessage as any)?.contextInfo ??
    m.locationMessage?.contextInfo ??
    m.liveLocationMessage?.contextInfo ??
    m.contactMessage?.contextInfo ??
    m.contactsArrayMessage?.contextInfo ??
    pollContent?.contextInfo ??
    (m as any).buttonsResponseMessage?.contextInfo ??
    (m as any).listResponseMessage?.contextInfo;

  let quoted: QuotedMessageInfo | undefined;
  if (contextInfo?.quotedMessage) {
    const quotedText = extractMessageText({ message: contextInfo.quotedMessage } as any) ?? "";
    const quotedParticipant = contextInfo.participant;
    let quotedPhone: string | undefined;
    let quotedLid: string | undefined;
    if (quotedParticipant) {
      const uPart = quotedParticipant.split("@")[0].split(":")[0];
      if (quotedParticipant.endsWith("@s.whatsapp.net") && /^\d+$/.test(uPart)) {
        quotedPhone = `+${uPart}`;
      } else if (quotedParticipant.endsWith("@lid")) {
        quotedLid = uPart;
      }
    }
    quoted = {
      stanzaId: contextInfo.stanzaId ?? undefined,
      participant: quotedParticipant ?? undefined,
      phone: quotedPhone,
      lid: quotedLid,
      text: quotedText,
      rawMessage: {
        key: {
          id: contextInfo.stanzaId ?? undefined,
          remoteJid: chatJid,
          participant: contextInfo.participant ?? undefined,
        },
        message: contextInfo.quotedMessage,
      },
    };
  }

  // 1. Text message
  const textContent =
    m.conversation ??
    m.extendedTextMessage?.text ??
    (m as any).buttonsResponseMessage?.selectedButtonId ??
    (m as any).listResponseMessage?.singleSelectReply?.selectedRowId ??
    (m as any).templateButtonReplyMessage?.selectedId;
  if (textContent !== undefined && textContent !== null && textContent.trim().length > 0) {
    const mentionedJids = contextInfo?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "text",
      text: textContent,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
    };
  }

  // 2. Image message
  if (m.imageMessage) {
    const caption = m.imageMessage.caption ?? "";
    const mentionedJids = m.imageMessage.contextInfo?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "image",
      text: caption,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
      mediaInfo: {
        mimeType: m.imageMessage.mimetype ?? "image/jpeg",
      },
    };
  }

  // 3. Sticker message
  if (m.stickerMessage) {
    const isAnim = Boolean(m.stickerMessage.isAnimated);
    const caption = isAnim ? "[User sent an animated sticker]" : "[User sent a sticker]";
    const mentionedJids = (m.stickerMessage as any).contextInfo?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "image",
      text: caption,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
      mediaInfo: {
        mimeType: m.stickerMessage.mimetype ?? "image/webp",
      },
    };
  }

  // 4. Document / File message
  if (m.documentMessage) {
    const fileName = m.documentMessage.fileName?.trim() || "document";
    const caption = m.documentMessage.caption?.trim();
    const text = caption || `[User sent a document: ${fileName}]`;
    const mentionedJids = (m.documentMessage as any).contextInfo?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "document",
      text,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
      mediaInfo: {
        fileName,
        mimeType: m.documentMessage.mimetype ?? "application/octet-stream",
        fileLength: (m.documentMessage.fileLength as any) ? Number(m.documentMessage.fileLength) : undefined,
      },
    };
  }

  // 5. Location / Live Location message
  const locText =
    formatLocationText(m.locationMessage, false) ??
    formatLocationText(m.liveLocationMessage, true);
  if (locText) {
    const locContext = m.locationMessage?.contextInfo ?? m.liveLocationMessage?.contextInfo;
    const mentionedJids = locContext?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "location",
      text: locText,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
    };
  }

  // 6. Contact Card / vCard(s) message
  const contactText = formatContactsText(m);
  if (contactText) {
    const contactCtx = m.contactMessage?.contextInfo ?? m.contactsArrayMessage?.contextInfo;
    const mentionedJids = contactCtx?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "contact",
      text: contactText,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
    };
  }

  // 7. Poll creation message
  const pollText = formatPollText(pollContent);
  if (pollText) {
    const mentionedJids = pollContent?.contextInfo?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "poll",
      text: pollText,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
    };
  }

  // 8. Video / Screen-Recording message
  if (m.videoMessage) {
    const caption = m.videoMessage.caption ?? "";
    const mentionedJids = m.videoMessage.contextInfo?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "video",
      text: caption,
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
      mediaInfo: {
        mimeType: m.videoMessage.mimetype ?? "video/mp4",
        seconds: m.videoMessage.seconds ?? undefined,
        fileLength: (m.videoMessage.fileLength as any) ? Number(m.videoMessage.fileLength) : undefined,
      },
    };
  }

  // 9. Audio / Voice message
  if (m.audioMessage) {
    const mentionedJids = m.audioMessage.contextInfo?.mentionedJid ?? [];
    return {
      chatJid,
      senderJid,
      senderName,
      senderPhone,
      senderLid,
      fromMe,
      messageId,
      kind: "audio",
      text: "",
      mentionedJids: mentionedJids.filter(Boolean) as string[],
      quoted,
      rawMessage: msg,
      mediaInfo: {
        mimeType: m.audioMessage.mimetype ?? "audio/ogg",
        seconds: m.audioMessage.seconds ?? undefined,
        isPtt: Boolean(m.audioMessage.ptt),
      },
    };
  }

  return null;
}

export interface UserPromptAttributionParams {
  text: string;
  senderName?: string;
  senderPhone?: string;
  senderLid?: string;
  isGroup: boolean;
  groupSubject?: string;
  messageId?: string;
  quoted?: QuotedMessageInfo;
  ambientContext?: string;
}

export function formatUserPromptWithAttribution(params: UserPromptAttributionParams): string {
  let identity = params.senderName?.trim() || "";
  if (params.senderPhone) {
    identity = identity ? `${identity} (${params.senderPhone})` : params.senderPhone;
  } else if (params.senderLid) {
    identity = identity ? `${identity} (@${params.senderLid})` : `@${params.senderLid}`;
  }
  if (!identity) {
    identity = "Unknown User";
  }

  const groupPart = params.isGroup
    ? params.groupSubject
      ? ` in "${params.groupSubject}"`
      : " in group"
    : "";

  let prefix = "";
  if (params.ambientContext) {
    prefix += `${params.ambientContext}\n\n`;
  }

  if (params.quoted) {
    const quotedAuthor =
      params.quoted.phone || (params.quoted.lid ? `@${params.quoted.lid}` : params.quoted.participant) || "someone";
    const quotedSnippet = params.quoted.text ? `"${params.quoted.text}"` : "[media / non-text]";
    prefix += `[Replying to ${quotedAuthor}: ${quotedSnippet}]\n`;
  }

  const msgIdTag = params.messageId?.trim() ? ` | msg:${params.messageId.trim()}` : "";
  return `${prefix}[From: ${identity}${groupPart}${msgIdTag}]: ${params.text}`;
}
