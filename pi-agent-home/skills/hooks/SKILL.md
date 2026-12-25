---
name: hooks
description: Language-agnostic self-triggering loopback webhooks (`hook` tool + `wapi-hook`) for launching long-running or event-driven background scripts without blocking the active chat turn. Use whenever a command or script takes more than ~15-20 seconds, runs scrapes/builds/downloads/training in the background, or waits on an external event in Python, Node, Bash, or tmux. Do not use for fixed wall-clock reminders or cron jobs (use `schedule`).
---

# Programmatic Self-Triggering Hooks

You have a session-scoped `hook` tool backed by a loopback-only HTTP server (`127.0.0.1`), plus `wapi-hook` preinstalled on `PATH` (`/usr/local/bin/wapi-hook`).
It lets code you launch in `bash` wake you up asynchronously when finished or when an event occurs — returning control to you inside this exact WhatsApp chat.

## Decision Rule: `hook` vs `schedule` vs `send_message`
- **`hook`**: Event- or completion-driven ("wake me when this Python scraper, build, test suite, or watcher script finishes or detects something").
- **`schedule`**: Wall-clock time-driven ("wake me every morning at 8am" or "in 30 minutes").
- **`send_message`**: Immediate heads-up mid-turn before ending the turn or moving to the next tool step.
- **`no_reply`**: Suppress the automatic end-of-turn message when a hook wakes you up with nothing worth notifying the user about (or after sending everything via `send_message`).
- **Never** run `sleep 30`, polling loops, or slow multi-minute scripts inline inside a blocking `bash` call when you can detach them with a `hook`.

## Recommended Workflow (Crash-Safe Pattern)

1. **Create the hook first** using `hook({ action: "create", label: "...", prompt: "...", notifyOnTimeout: true })`:
   - `mode: "once"` (default) auto-consumes after firing once so retries never spam duplicate turns.
   - Default `ttlSeconds` is `86400` (24h). Set `notifyOnTimeout: true` and an appropriate `ttlSeconds` for long jobs so you still wake up if the process is OOM-killed before finishing.
2. **Launch detached in background** (using `wapi-hook run` or inside a `tmux` session):
   ```bash
   wapi-hook run <HOOK_URL> -- python3 my_job.py
   ```
   `wapi-hook run` redirects stdout/stderr to `./hook-logs/hook-*.log`, runs completely detached (`nohup ... </dev/null >/dev/null 2>&1 &`), and **always** POSTs `{ status, exitCode, durationSeconds, logPath, tail }` back to `<HOOK_URL>` whether `my_job.py` succeeds or crashes.
3. **End your turn concisely**: Tell the user the job is running in the background and that you'll follow up automatically when the hook triggers. Do **not** sleep or wait in `bash`.

## Direct Language-Agnostic Usage (Custom Payloads / `tmux`)

If your script wants to send custom structured payloads or stay running as a `persistent` watcher inside `tmux`:

- **Python:**
  ```python
  import json, urllib.request
  req = urllib.request.Request(
      HOOK_URL,
      data=json.dumps({"rows": 120, "outFile": "result.csv"}).encode(),
      headers={"Content-Type": "application/json"},
      method="POST",
  )
  urllib.request.urlopen(req, timeout=10)
  ```
- **Node / JS:**
  ```js
  await fetch(HOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ok: true, file: "report.pdf" }),
  });
  ```
- **Bash:**
  ```bash
  wapi-hook fire "$HOOK_URL" '{"status":"ok"}'
  # or: curl -fsS -X POST -H "Content-Type: application/json" -d '{"status":"ok"}' "$HOOK_URL"
  ```

## Persistent Watcher Guardrails & Server Limits
- For continuous monitors/daemons, create the hook with `mode: "persistent"`, `cooldownSeconds: 30` (server default minimum cooldown is `15s`), and `maxFires` (or `ttlSeconds`).
- Always `hook({ action: "cancel", id: "hk_..." })` when you stop the watcher.
- Session limit is up to `25` active hooks per session (default), and POST body limit is `256KB` (`262144` bytes).
- Payloads larger than `8000` characters are automatically spilled to `hook-events/<file>` and summarized inline with the file path so your context stays small.
