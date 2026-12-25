---
name: send-message
description: Send an immediate standalone text message to the active WhatsApp chat mid-turn (`send_message` tool). Use when you need to give a quick heads-up before long work, share an intermediate result mid-turn, or split distinct updates into separate chat messages. Do not use for ordinary end-of-turn replies (delivered automatically) or for sending files/images (use `send_file`).
---

# Mid-Turn WhatsApp Messaging

You have a session-scoped `send_message` tool (`text`, optional `replyToMessageId`) locked exclusively to the active `chatJid`.
Use it to push real-time text updates into WhatsApp **before** your current turn ends, or to swipe-reply/quote a specific message via `replyToMessageId` (using `msg:<id>` or `id:<messageId>` from `chat_history`).

## When to Use vs. When Not to Use
- **Use `send_message` for:**
  - A brief acknowledgment or heads-up right before starting multi-step work (e.g., launching background scripts, browser automation, or deep analysis).
  - Delivering an intermediate result as soon as it is ready while you continue the remaining steps.
  - Splitting two genuinely separate chat messages (e.g., a concise notification followed later by a distinct summary).
- **Do NOT use `send_message` for:**
  - Ordinary single-reply turns — your final assistant message is already delivered automatically when the turn finishes.
  - Sending images, charts, audio, or documents — use `send_file`.

## Duplicate Suppression Rule
- WAPI suppresses your final end-of-turn response **only if** it matches a text already sent via `send_message` **verbatim** (after trimming).
- If you send an update via `send_message` and then paraphrase or repeat it in your final reply ("Just sent that over! Here is the summary again..."), the user will receive two redundant chat bubbles.
- Either end the turn with only genuinely new follow-up information, match verbatim, or call `no_reply` when the update was already sent in full and no final message should be delivered.

## Behavior & Limits
- Supports WhatsApp formatting and `@phone` mentions (which WAPI converts to clickable group mentions).
- Automatically strips `<TimeAware>` tags and rejects empty/whitespace-only text.
- Messages longer than `4000` characters are automatically chunked cleanly along paragraphs/lines.
- Epoch-fenced: fails safely if the session is paused (`/deinit-session`) or rebound mid-send.
