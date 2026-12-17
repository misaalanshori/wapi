---
name: send-poll
description: Create and send a native interactive WhatsApp poll in the active chat (`send_poll` tool). Use when gathering votes, scheduling meetups, or asking people to choose among 2 to 12 distinct options instead of listing numbered text choices. Do not use for ordinary text updates (use `send_message`).
---

# Native WhatsApp Polls

You have a session-scoped `send_poll` tool (`question`, `options`, optional `allowMultiple`, `maxSelections`, `replyToMessageId`) bound to the active `chatJid`.

## Parameters & Limits
- **`question`:** Concise poll title shown at the top of the poll card.
- **`options`:** Array of `2` to `12` distinct, non-empty option strings (duplicates are automatically deduplicated before validation).
- **`allowMultiple`:** `false` by default (single choice). Set `true` for unlimited multi-choice.
- **`maxSelections`:** Optional integer (`1..options.length`) to cap how many options a voter can pick.
- **`replyToMessageId`:** Optional WhatsApp message ID (from `msg:<id>` or `chat_history`) to attach the poll as a quote-reply to someone's message.

## Best Practices
- Keep option labels short and readable on mobile screens.
- Use single choice (`allowMultiple: false`) for mutually exclusive decisions, and `allowMultiple: true` for availability or multi-select checklists.
- Don't repeat the same poll options as a redundant numbered list in your final reply unless adding context.
