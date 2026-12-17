---
name: react
description: Send or clear an emoji reaction on a specific WhatsApp message in the active chat (`react` tool). Use for lightweight acknowledgments (👍, ✅, 👀) or clearing a reaction (`""`) when a full text reply would add clutter, using the target `messageId` from `msg:<id>` or `chat_history`. Do not use to send text replies (use `send_message`).
---

# Emoji Reactions on WhatsApp Messages

You have a session-scoped `react` tool (`messageId`, `emoji`) bound exclusively to the active `chatJid`.
Use it to acknowledge, confirm, or remove a reaction on any message in this chat without adding extra text bubbles.

## When to Use `react` vs. `send_message`
- **Use `react` when:**
  - A quick emoji acknowledgment fits naturally (e.g. 👀 when noting a message in a group, 👍 when confirming someone's update, ✅ when a task requested in a specific message finishes).
  - Multiple messages arrived in a burst and you want to react individually to one message while answering another.
  - You want to remove a reaction (`emoji: ""`).
- **Do NOT use `react` when:**
  - You need to convey words, explanations, links, or status details — use `send_message` or your final reply (with `replyToMessageId` if quoting a specific message).

## Finding Target Message IDs
- Incoming prompts carry `| msg:<id>` in the `[From: ... | msg:<id>]` header.
- Historical messages returned by `chat_history` (`search`, `range`, `around`) include `| id:<messageId>`.
- Pass `messageId` along with a single emoji (e.g. `"👍"`, `"👀"`, `"✅"`) or `""` to clear. Rejections occur cleanly if the message ID is not in this chat or the session is paused.
