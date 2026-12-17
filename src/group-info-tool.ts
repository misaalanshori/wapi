import { Type } from "@sinclair/typebox";
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import type { GroupInfoSnapshot } from "./whatsapp-link.js";
import type { ObservedParticipant } from "./chat-history-store.js";

export type GroupInfoFetcher = (chatJid: string) => Promise<GroupInfoSnapshot | null>;

interface ResolvedMember {
  displayName: string | null;
  phone: string | null;
  lid: string | null;
  role: "owner" | "admin" | "member";
  mentionTag: string | null;
  ids: Set<string>;
}

function extractUserDigits(jid?: string | null): string | null {
  if (!jid) return null;
  const userPart = jid.split("@")[0].split(":")[0];
  return /^\d+$/.test(userPart) ? userPart : null;
}

function normalizeCandidateIds(values: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (!v) continue;
    try {
      out.push(jidNormalizedUser(v));
    } catch {
      out.push(v);
    }
    const digits = extractUserDigits(v);
    if (digits) out.push(digits);
  }
  return out;
}

/**
 * Registers the session-scoped read-only `group_info` tool for inspecting group metadata,
 * member roles, display names, and clickable `@mention` tags in the bound group chat.
 */
export function registerGroupInfoTool(
  chatJid: string,
  fetchGroupInfo?: GroupInfoFetcher,
  listObservedParticipants?: (chatJid: string) => ObservedParticipant[]
) {
  return (pi: any) => {
    pi.registerTool({
      name: "group_info",
      label: "Group Member Directory",
      description:
        "Inspect the current WhatsApp group's metadata, admins, participants, and clickable `@mention` tags " +
        "(merging live group directory with observed display names). Optionally pass `query` to filter by name, phone, LID, or 'admin'.",
      parameters: Type.Object({
        query: Type.Optional(
          Type.String({
            description:
              "Optional case-insensitive filter by member name, phone digits, @lid, or 'admin' / 'owner'.",
          })
        ),
      }),
      execute: async (_toolCallId: string, params: { query?: string }) => {
        try {
          if (!chatJid.endsWith("@g.us")) {
            return {
              content: [
                {
                  type: "text",
                  text: "This conversation is a 1:1 direct message, not a WhatsApp group.",
                },
              ],
            };
          }

          const live = fetchGroupInfo ? await fetchGroupInfo(chatJid).catch(() => null) : null;
          const observed = listObservedParticipants ? listObservedParticipants(chatJid) : [];

          const members: ResolvedMember[] = [];
          const findMatchingMember = (candidates: string[]): ResolvedMember | undefined =>
            members.find((m) => candidates.some((c) => m.ids.has(c)));

          if (live) {
            for (const p of live.participants) {
              const ids = new Set(normalizeCandidateIds([p.id, p.phoneNumber, p.lid]));
              const phoneDigits =
                extractUserDigits(p.phoneNumber) ??
                (p.id?.endsWith("@s.whatsapp.net") ? extractUserDigits(p.id) : null);
              const lidDigits =
                extractUserDigits(p.lid) ?? (p.id?.endsWith("@lid") ? extractUserDigits(p.id) : null);
              const phone = phoneDigits ? `+${phoneDigits}` : null;
              const role: "owner" | "admin" | "member" =
                p.admin === "superadmin" ? "owner" : p.admin === "admin" ? "admin" : "member";
              const mentionDigits = phoneDigits ?? lidDigits;

              members.push({
                displayName: null,
                phone,
                lid: lidDigits,
                role,
                mentionTag: mentionDigits ? `@${mentionDigits}` : null,
                ids,
              });
            }
          }

          for (const obs of observed) {
            const candidates = normalizeCandidateIds([
              obs.senderJid,
              obs.senderPhone ? `${obs.senderPhone.replace(/^\+/, "")}@s.whatsapp.net` : null,
              obs.senderLid ? `${obs.senderLid}@lid` : null,
            ]);
            const existing = findMatchingMember(candidates);
            const obsPhoneDigits =
              obs.senderPhone?.replace(/\D/g, "") ||
              (obs.senderJid.endsWith("@s.whatsapp.net") ? extractUserDigits(obs.senderJid) : null);
            const obsLidDigits =
              obs.senderLid || (obs.senderJid.endsWith("@lid") ? extractUserDigits(obs.senderJid) : null);

            if (existing) {
              if (!existing.displayName && obs.senderName) {
                existing.displayName = obs.senderName;
              }
              if (!existing.phone && obsPhoneDigits) {
                existing.phone = `+${obsPhoneDigits}`;
              }
              if (!existing.lid && obsLidDigits) {
                existing.lid = obsLidDigits;
              }
              if (obsPhoneDigits) {
                existing.mentionTag = `@${obsPhoneDigits}`;
              } else if (!existing.mentionTag && obsLidDigits) {
                existing.mentionTag = `@${obsLidDigits}`;
              }
              for (const c of candidates) existing.ids.add(c);
            } else {
              const mentionDigits = obsPhoneDigits ?? obsLidDigits;
              members.push({
                displayName: obs.senderName,
                phone: obsPhoneDigits ? `+${obsPhoneDigits}` : null,
                lid: obsLidDigits,
                role: "member",
                mentionTag: mentionDigits ? `@${mentionDigits}` : null,
                ids: new Set(candidates),
              });
            }
          }

          const query = params.query?.trim().toLowerCase();
          const filtered = query
            ? members.filter((m) => {
                const haystack = [
                  m.displayName || "",
                  m.phone || "",
                  m.lid || "",
                  m.mentionTag || "",
                  m.role,
                ]
                  .join(" ")
                  .toLowerCase();
                return haystack.includes(query);
              })
            : members;

          const lines: string[] = [];
          if (live?.subject) {
            lines.push(`Group: "${live.subject}" (${chatJid})`);
          } else {
            lines.push(`Group: ${chatJid}`);
          }
          if (live?.description?.trim()) {
            lines.push(`Description: "${live.description.trim()}"`);
          }
          if (!live && observed.length > 0) {
            lines.push("Note: Live group roster unavailable; showing recently observed speakers from chat archive.");
          }
          lines.push(
            query
              ? `Matching members (${filtered.length} of ${members.length}) for "${params.query?.trim()}":`
              : `Members (${members.length}):`
          );

          if (filtered.length === 0) {
            lines.push("No matching group members found.");
          } else {
            for (const m of filtered) {
              const namePart = m.displayName || m.phone || (m.lid ? `@${m.lid}` : "Unknown");
              const idParts: string[] = [];
              if (m.phone) idParts.push(m.phone);
              if (m.lid) idParts.push(`lid:${m.lid}`);
              const tagPart = m.mentionTag ? `tag: \`${m.mentionTag}\`` : "";
              const rolePart = m.role !== "member" ? ` [${m.role}]` : "";
              const meta = [...idParts, ...(tagPart ? [tagPart] : [])].join(" | ");
              lines.push(`- ${namePart}${rolePart}${meta ? ` (${meta})` : ""}`);
            }
          }

          return {
            content: [{ type: "text", text: lines.join("\n") }],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [{ type: "text", text: err?.message || String(err) }],
          };
        }
      },
    });
  };
}
