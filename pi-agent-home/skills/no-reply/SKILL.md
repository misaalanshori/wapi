---
name: no-reply
description: Suppress the automatic end-of-turn WhatsApp message for the current turn using the `no_reply` tool. Use when a scheduled check or hook finds nothing worth notifying the user about, or after delivering everything via `send_message`, `send_file`, or `react`.
---

# Silent Turns (`no_reply`)

Call `no_reply` whenever you want to finish the current turn **without sending any automatic final message** to WhatsApp.

## When to Use
- **Scheduled checks & hooks with nothing new:** A recurring `schedule` or `hook` wakes you up, you check logs/email/data/APIs, and there is nothing actionable or worth bothering the user with.
- **Already replied mid-turn:** You already sent everything needed using `send_message`, `send_file`, or `react` and do not want a redundant closing text message at the end of the turn.
- **Pure acknowledgement via emoji:** You reacted with `react` (e.g. `👍` or `✅`) and no follow-up prose is warranted.

## Usage

```json
{
  "reason": "No new alerts since last hourly check"
}
```

`reason` is optional and strictly internal — it is never sent to WhatsApp.

## Behavior & Guardrails
- `no_reply` is scoped strictly to the **current turn**; subsequent turns reply normally.
- Any messages already sent earlier in the turn via `send_message`, `send_file`, or `react` remain delivered.
- WAPI still clears any `ACK_REACTION`, stops the typing indicator, and avoids spawning a new `⏳ Working...` progress bubble for the suppressed turn.
- Do **not** call `no_reply` if the user asked a direct question that has not yet been answered.
