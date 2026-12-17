---
name: sqlite-storage
description: Persistent per-session structured memory backed by SQLite (`sqlite_storage` tool). Use whenever you need to save or look up notes, user preferences, facts, tasks, or structured tables across turns and restarts. Do not use to search past WhatsApp chat messages (use `chat_history`) or to set timed wake-ups/reminders (use `schedule`).
---

# Persistent storage

You have a private SQLite database for this conversation (`storage.sqlite`,
accessed only through the `sqlite_storage` tool). It survives restarts and is
isolated to this session (the only platform writer is WAPI's `📌` bookmark
shortcut into `bookmarks`). There is no vector search here; design real tables
and query them with real SQL.

## Before you do anything else in a fresh conversation
Call `sqlite_storage` with `action: "schema"`. Don't assume what tables exist —
check. If nothing exists yet, that's normal; design tables as you need them.

## Design habits that avoid losing data
- Prefer a few well-named tables over one giant blob column. If you don't yet
  know the shape of what you're storing, start with a generic
  `notes(id INTEGER PRIMARY KEY, created_at TEXT, tag TEXT, body TEXT)` table
  rather than inventing throwaway schemas per message.
- Always pass values via parameterized `?` placeholders in `params` (for `all`
  and `run`) instead of string interpolation so quotes and special characters
  never break queries.
- Use `INSERT ... ON CONFLICT (...) DO UPDATE` for anything that should be
  "set this value" rather than "add another row" — read-modify-write races are
  rare here (one conversation, mostly one writer) but upserts are still the
  simplest way to avoid silent duplicates.
- Never `DROP TABLE` or bulk `DELETE` because a request sounds like it implies
  cleanup. Confirm with the person first if the instruction is ambiguous, and
  call `action: "backup"` explicitly before risky migrations.
- Automatic snapshots are written to `storage-backups/` (up to `10` rotating
  backups) before `DROP TABLE`, unqualified `DELETE FROM`, or
  `ALTER TABLE ... DROP COLUMN`.
- Use `exec` only for schema changes (`CREATE TABLE`, `ALTER TABLE`) or one-off
  multi-statement scripts. Use `run` for everyday single-statement writes so
  you get back `changes`/`lastInsertRowid` to confirm what happened.
- `all` permits only `SELECT`, `PRAGMA`, or `EXPLAIN`, and truncates results
  beyond `200` rows or `8000` characters. If `all` reports truncation, narrow
  the query (`WHERE`, `LIMIT`, fewer columns) instead of assuming you saw
  everything.

## User-Pinned Bookmarks (`📌` Reaction Shortcut)
- When a participant reacts with `📌` on a WhatsApp message in this chat, WAPI
  automatically upserts that message into `bookmarks(id, message_id, created_at, sender, body, media_path)`.
- If the user asks about "bookmarks", "pinned messages", or things they saved
  with `📌`, query `bookmarks` directly via `sqlite_storage` (`action: "all"`).
