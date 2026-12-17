---
name: background-jobs-tmux
description: Run long-lived processes, interactive watchers, dev servers, or multi-step pipelines safely in the background using tmux, wapi-hook (run/fire), htop, and python3-venv without blocking WhatsApp chat turns. Use whenever starting a persistent service, monitoring live logs, or supervising long tasks alongside the hook tool.
---

# Detached Jobs, Watchers & `tmux`

Never block an active WhatsApp chat turn with `sleep`, foreground dev servers, or polling loops.

## Choose the Right Background Pattern
1. **One-shot long commands (`wapi-hook run`):** For builds, test suites, scrapers, or `ffmpeg`/`yt-dlp` jobs, create a `once` hook (`hooks` skill) and run:
   ```bash
   wapi-hook run <HOOK_URL> -- python3 my_job.py
   ```
   It detaches cleanly (`nohup`), captures `./hook-logs/`, and automatically wakes you up via HTTP POST when done or crashed.
2. **Interactive sessions, dev servers & persistent daemons (`tmux`):**
   ```bash
   tmux new-session -d -s worker "bash -lc 'python3 watcher.py 2>&1 | tee worker.log'"
   ```
   - List / inspect / stop sessions cleanly from later turns:
     - `tmux ls`
     - `tmux capture-pane -pt worker -S -60`
     - `tmux kill-session -t worker`
   - Pair long-running watchers with a `persistent` `hook` (`wapi-hook fire "$HOOK_URL" '...'`) so the watcher notifies you in chat only when an event occurs.
   - Use `htop` inside `tmux` or `ps`/`free` for resource monitoring, and `python3 -m venv` to keep watcher dependencies isolated inside the session directory.
