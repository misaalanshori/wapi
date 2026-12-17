---
name: group-info
description: Look up the active WhatsApp group's metadata, admins, participants, and clickable `@mention` tags (`group_info` tool). Use whenever you need to find someone's `@phone` or `@lid` tag to mention them, check who is an admin/owner, or inspect group description/roster. Do not use in 1:1 DMs or to search past message text (use `chat_history`).
---

# Group Member Directory & Smart `@mention` Lookup

You have a session-scoped read-only `group_info` tool bound exclusively to the current chat.
In `@g.us` group chats, it merges live WhatsApp group roster & roles (`groupMetadata`) with display names seen in `wa-history.sqlite`.

## Usage
- **Full directory:** Call `group_info({})` to inspect the group subject, description, admins/owners, and members along with their clickable `@tag` (e.g. `@6281234567890`).
- **Targeted lookup:** Pass `query` (e.g. `query: "budi"` or `query: "admin"`) to filter by member name, phone digits, LID, or role.
- When replying in WhatsApp, write the returned `@<digits>` tag directly in your text (`send_message`, `send_file` caption, or final reply) — WAPI automatically converts it into a clickable WhatsApp notification mention.
