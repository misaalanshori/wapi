---
name: schedule
description: Self-managed one-shot and recurring wall-clock wake-ups (`schedule` tool). Use whenever the user asks for a reminder, alarm, delayed follow-up, or recurring cron check-in (e.g. "remind me in 20 minutes", "every morning at 8am", "follow up Friday"). Do not use to wait for a background script or process to finish (use `hook`).
---

# Scheduled Wake-Ups

You have a session-scoped `schedule` tool (`actions: "create"`, `"list"`, `"cancel"`, `"history"`) persisted in `schedules.sqlite`.
When a schedule fires, WAPI wakes you up in this exact WhatsApp chat with your configured `prompt`, and your response is sent **straight to the WhatsApp chat**.

## One-Shot vs. Recurring Schedules
- **One-shot (`kind: "once"`):** Provide either `runInSeconds` (relative delay in seconds from now) or `runAt` (ISO 8601 timestamp with UTC `Z` or explicit timezone offset; past timestamps clamp to immediate fire).
- **Recurring (`kind: "recurring"`):** Provide a 5-field `cronExpr` (e.g. `0 8 * * *` for 08:00 daily). Cron expressions are evaluated in the session's configured timezone (`TZ`), with a minimum interval of `60s`.

## Writing Effective Wake-Up Prompts
- Because fired schedule responses go directly to the user in WhatsApp, make every `prompt` self-contained: include what to check (files, `sqlite_storage` tables, scripts, or web lookups), what action to take, and in groups include `@phone` if you need to tag someone specific.
- If a fired schedule checks something and finds nothing actionable or worth notifying the user about, call `no_reply({ reason: "..." })` so WAPI stays silent instead of sending a useless update.
- Always provide a concise `label` (e.g. `"morning-brief"`, `"dentist-reminder"`) so schedules stay readable in `list` and `/session`.

## Hygiene & Guardrails
- Call `schedule({ action: "list" })` before creating, updating, or cancelling schedules to avoid duplicates and locate exact IDs.
- Use `schedule({ action: "history", limit: 20 })` (with optional `id`) to inspect recent run logs, delivery errors, catch-up fires, and skipped runs.
- Maximum `25` active schedules per session; cancel obsolete schedules when no longer needed.
- **Catch-up behavior:** Missed one-shot schedules fire as catch-up when the session resumes or restarts, whereas missed recurring schedules advance to their next future occurrence.
- For completion- or event-driven waits (scripts, builds, scrapers), use `hook` instead of guessing a delay with `schedule`.
