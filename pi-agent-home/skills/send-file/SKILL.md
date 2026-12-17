---
name: send-file
description: Send a local file, image, chart, audio clip, or document (PDF, CSV, XLSX, DOCX, TXT, ZIP, etc.) to the active WhatsApp chat (`send_file` tool). Use whenever you generate, render, export, screenshot, or need to share a file with the user instead of pasting large raw output into text.
---

# Sending Files & Media to WhatsApp

You have a session-scoped `send_file` tool (`filePath`, optional `caption`, optional `fileName`, optional `replyToMessageId`) bound to the active `chatJid`.
`filePath` accepts either a session-relative path (resolved from your session directory, e.g. `report.pdf` or `charts/summary.png`) or an absolute path. Pass `replyToMessageId` (from `msg:<id>` or `chat_history`) to swipe-reply/quote a specific message when sending the file.

## Automatic Media Type Routing
WAPI detects how to send the file from its file extension:
- **Images (`.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`):** Sent inline as a WhatsApp image with optional `caption`.
- **Videos (`.mp4`, `.mov`, `.webm`):** Sent inline as a playable WhatsApp video with optional `caption`.
- **Audio (`.mp3`, `.ogg`, `.opus`, `.wav`, `.m4a`, `.aac`, `.flac`):** Sent as an audio file with optional `caption`, OR pass `voiceNote: true` to transcode via `ffmpeg` to Opus OGG and send as a native playable WhatsApp voice note (`ptt: true`; e.g. paired with `espeak-ng` / `wapi-tts` speech synthesis; captions are omitted on PTT voice notes).
- **Documents (`.pdf`, `.csv`, `.txt`, `.md`, `.html`, `.xml`, `.log`, `.json`, `.zip`, `.docx`, `.xlsx`, `.pptx`, and all other extensions):** Sent as a downloadable WhatsApp document attachment using `fileName` (or the basename of `filePath`) plus optional `caption`.

## Best Practices
- **Always use accurate extensions** (`.png` for screenshots/charts, `.pdf` for formatted reports, `.csv` for spreadsheets) so WhatsApp renders the right preview instead of a generic attachment.
- **Verify on disk first:** Make sure the file exists and is non-empty before calling `send_file`.
- **Save inside your session workspace:** Prefer relative paths in the current session directory over `/tmp` so outputs remain organized and reproducible.
- **Keep large payloads out of chat text:** Send reports, tables, CSVs, JSON dumps, or logs via `send_file` rather than pasting walls of text into WhatsApp. Keep `caption` brief, use `@phone` mentions if tagging someone in a group, and do not repeat the file contents in your final reply.
- Epoch-fenced: fails cleanly if the session was paused (`/deinit-session`) or rebound to another chat.
