---
name: poll-results
description: Inspect live decrypted vote counts and voter breakdowns for WhatsApp polls in this chat (`poll_results` tool). Use whenever the user asks who voted, what the current poll tally is, or which option is winning. Do not use to create a new poll (use `send_poll`).
---

# Inspecting WhatsApp Poll Results

You have a session-scoped read-only `poll_results` tool backed by `wa-history.sqlite` (`poll_metadata` + decrypted `poll_votes`).
Queries are strictly isolated to the active `chatJid`.

## Usage
- **Inspect one specific poll:** Pass `pollMessageId` (obtained from `send_poll`, `chat_history`, or `[From: ... | msg:<id>]`) for full option percentages and individual voter identities.
- **Browse recent polls:** Omit `pollMessageId` (and optionally pass `limit`, default `5`, max `20`) to list recent polls and tallies in this chat.
- Inline vote totals also appear directly next to `kind: "poll"` messages inside `chat_history` results.
