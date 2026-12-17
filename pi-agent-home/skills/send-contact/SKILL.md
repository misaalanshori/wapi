---
name: send-contact
description: Send one or more native clickable WhatsApp contact cards / vCards (`send_contact` tool) with full name, phone number, and optional email or organization. Use when sharing someone's contact info so the user can tap once to message or save them. Do not use to look up group members' `@mention` tags (use `group_info` once available or `chat_history`).
---

# Sending WhatsApp Contact Cards (vCards)

You have a session-scoped `send_contact` tool bound to the active `chatJid`.

## Usage
- **Single contact:** Pass `fullName` and `phone` (international format preferred, e.g. `+6281234567890`), plus optional `email` and `org`.
- **Multiple contacts together:** Pass `contacts: [{ fullName, phone, email?, org? }, ...]` to bundle them into one multi-contact WhatsApp card.
- **`replyToMessageId` (optional):** Quote a specific message ID (`msg:<id>` or from `chat_history`) when replying with a contact card.
