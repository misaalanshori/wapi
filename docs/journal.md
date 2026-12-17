# Development Journal

## 2025-09-27 — Cycle Start & Phase 0 Complete
- Initialized project environment: Node 24 ESM, TypeScript, Vitest, Baileys, Pi SDK, Better-SQLite3, Pino.
- Created `status.md`, `journal.md`, `report.md`.
- Implemented Phase 0 via TDD:
  - `src/config.ts`: Config loading, strict validation of required credentials, defaults.
  - `src/echo-tracker.ts`: Outbound message ID cache with TTL expiration to suppress Baileys self-echo.
  - `src/message-extractor.ts`: Robust text and mention extraction, ignoring media/unsupported types.
  - `src/reconnect-policy.ts`: Comprehensive disconnect categorization and backoff/wipe decision engine.
  - `src/whatsapp-link.ts`: Baileys socket lifecycle, QR terminal rendering, multi-file auth persistence, reconnects, outbound message tracking.
  - Gates verified green: `check:types`, `test` (19 tests passing), `build`.
  - Driven verification: Tested startup with missing env (exits 1 with clear missing variable list) and valid env.

## 2025-09-27 — Phase 1 Complete
- Implemented Phase 1 via TDD:
  - `src/addressing-gate.ts`: Filtering DMs, small groups (<=2), and >2 participant groups via `@mention` with normalized JIDs.
  - `src/session-registry.ts`: `registry.sqlite` schema and CRUD operations (create, find, pause, resume into new chat, touch, list).
  - `src/session-gatekeeper.ts`: State machine for uninitialized vs active chats, secret validation, UUID extraction and validation, `/init-session`, `/deinit-session`.
  - `src/agent-session-manager.ts`: Lazy Pi `AgentSession` lifecycle, directory structure, prompt delivery with `{ streamingBehavior: "followUp" }`, presence typing indicators, and session disposal.
  - `src/model-runtime.ts`: ModelRuntime creation, runtime API key setting, and startup fast-fail validation if model ID is invalid.
  - `tests/core-loop.integration.test.ts`: End-to-end integration test verifying addressing -> init -> chat -> deinit -> resume.
  - Driven verification: Tested startup with invalid model ID, verifying fast-fail before QR display.
  - All gates green: `check:types`, `test` (45 tests passing), `build`.

## 2025-09-27 — Phase 2 Complete
- Implemented Phase 2 via TDD:
  - `src/sqlite-storage.ts`: `SqliteStorageService` supporting `schema`, `all`, `run`, `exec`, `backup`.
  - Safety rails: WAL mode, busy timeout 5000ms, auto-backup before destructive SQL (`DROP TABLE`, `DELETE FROM` without WHERE, `ALTER TABLE ... DROP COLUMN`), backup pruning to maxBackups (default 10), result truncation (200 rows / 8000 chars).
  - Pi extension tool registration: `registerSqliteStorageTool` exposing the `sqlite_storage` tool.
  - Pi Skill file: `pi-agent-home/skills/sqlite-storage/SKILL.md` specifying database design habits, schema inspection, and upsert usage.
  - Wired into `AgentSessionManager` to register `sqlite_storage` on each session's own private `storage.sqlite`.
  - Driven verification: Tested table creation, parameterized queries, row count reporting, and auto-backup creation on disk.
  - All gates green: `check:types`, `test` (56 tests passing), `build`.

## 2025-09-27 — Phase 3 Complete
- Implemented Phase 3 via TDD:
  - `src/schedules-db.ts`: `SchedulesDatabase` for per-session `schedules.sqlite` (CRUD, enabled state, fire updates).
  - `src/scheduler-engine.ts`: In-memory min-heap with single `setTimeout`, scanning `DATA_DIR/sessions/*/schedules.sqlite` on startup.
  - Guardrails: enforced interval check (>= 60s) for cron expressions, max 25 schedules per session, clamping past dates to now.
  - Catch-up policy: one-shot missed tasks fire with `(catch-up)` tag upon resume or startup; recurring schedules advance to next future occurrence without duplicate fires.
  - State gating: paused sessions in `registry.sqlite` have schedule execution safely skipped.
  - `src/schedule-tool.ts`: Registered `schedule` tool (`create`, `list`, `cancel`) for Pi agent sessions.
  - Driven verification: Created live schedule in temporary session directory, verified timer firing, callback delivery, and SQLite record update.
  - All gates green: `check:types`, `test` (67 tests passing), `build`.

## 2025-09-27 — Phase 4 & Cycle Complete
- Implemented Phase 4 via TDD:
  - `src/message-chunker.ts`: Clean splitting of long assistant outputs at ~4000 char paragraph and line boundaries, ensuring comfortable bubble length without truncation.
  - Added named permanent regression tests in `tests/regressions/`:
    - `long-message-chunking.regression.test.ts`: Verifies messages >4000 characters chunk into multiple bubbles without dropping text.
    - `whitespace-command-handling.regression.test.ts`: Verifies resilient handling of irregular whitespace and newlines around `/init-session` and `/deinit-session`.
  - Docker deployment verified: Multi-stage `Dockerfile` and `docker-compose.yml` created and built with `docker build`, verified container startup fast-fail and execution in Debian Bookworm Slim with native SQLite3/Better-SQLite3.
  - All gates green: `check:types`, `test` (74 tests passing), `build`.
  - Wrote cycle close-out report in `docs/report.md`.

## 2025-09-27 — Non-Text Media (Images & Audio) Complete
- Implemented media processing plan according to `docs/media-processing-plan.md` via TDD:
  - Phase M1: Extended `src/message-extractor.ts` to detect `image` and `audio` kinds, unpack viewOnce messages, and extract audio metadata. Updated `SessionGatekeeper` to deliver polite refusal notice for audio/voice notes in active chats while maintaining complete silence in uninitialized/unaddressed chats.
  - Phase M2: Implemented `src/media-manager.ts` to download WhatsApp media, persist binary files to `sessions/<uuid>/media/<messageId>.<ext>`, enforce `maxBytes` (10MB) bounds, and roll-prune to `maxMediaPerSession` (50).
  - Phase M3: Extended `AgentSessionManager.deliverMessage` to accept optional `ImageContent[]` and pass multimodal images to `session.prompt(text, { images, streamingBehavior: "followUp" })`. Connected image download and fallback prompting in `src/index.ts`.
  - Phase M4: Added permanent regression tests for empty captions, voice note group tags, and download error recovery. Verified Docker container build.
  - All gates green: `check:types`, `test` (90 tests passing), `build`.

## 2026-09-27 — pi-time-aware Extension Wired to WAPI
- Installed `pi-time-aware` via GitHub dependency (`github:misaalanshori/pi-time-aware`).
- Added `defaultTimeAwareExtension` to default extension factories in `AgentSessionManager.getOrCreateSession`.
- Added `stripTimeAwareTags(reply)` in `deliverMessage` before WhatsApp chunking and transmission, ensuring `<TimeAware>` tags enrich the agent's context without leaking to the user.
- Verified Docker build with multi-stage npm git resolution.
- All gates green: `check:types`, `test` (91 tests passing), `build`.

## 2026-09-27 — Architecture Plan: Sender & Group Context Awareness
- Authored comprehensive plan in `docs/sender-and-group-context-plan.md` to enrich LLM prompts with:
  - Sender identity (`pushName`, formatted international phone number, and owner indicator).
  - Chat context (group subject/title, group JID, participant count, DM vs Group).
  - Rich session system prompt preambles and per-turn conversational attribution headers `[From: ... in "..."]: <text>`.
  - Phased TDD implementation strategy across 4 phases (C1–C4).
  - Completed all phases C1–C4: 29 test files, 108 tests passing, Docker deployed.

## 2026-09-27 — Synchronization & Concurrency Hardening
- Root cause:
  1. WhatsApp client auto-cancels `"composing"` presence after 10–15 seconds of inactivity. During long tool runs (e.g. bash queries), typing bubble disappeared.
  2. Concurrent messages for the same chat invoked `session.prompt()` in parallel while turn was active. Second prompt returned immediately with previous turn's text or empty, while the real turn finished silently in the background until the next prompt called `getLastAssistantText()`.
- Fixes implemented:
  - **Presence Heartbeat:** `AgentSessionManager` sets a 7-second heartbeat repeating `sendPresenceUpdate("composing")` throughout the entire prompt lifecycle until `"paused"`.
  - **Per-Session FIFO Queue:** `sessionQueues` promise chain ensures messages arriving for the same session are processed strictly sequentially in FIFO order without overlapping turns or stale text extraction.
  - **Parallelism preserved:** Independent sessions/chats process concurrently without blocking each other.
  - All 30 test files, 119 tests passing. Deployed to Docker.

## 2026-09-27 — Sticker Ingestion & Quoted Sticker Vision
- Root cause:
  - `src/message-extractor.ts` previously had zero handling for `stickerMessage`, causing incoming stickers to return `null` and drop silently at the transport layer.
  - Quoted stickers in replies had empty text, falling back to `[media / non-text]`, and the underlying image was never downloaded or fed to multimodal vision.
- Fixes implemented:
  - `src/message-extractor.ts`: Ingests `stickerMessage` as `kind: "image"` with `mimeType: "image/webp"` and `text: "[User sent a sticker]"`. Quoted stickers extract with `[Sticker]` snippet and `quoted.rawMessage`.
  - `src/media-manager.ts`: Added `stickerMessage` support to `downloadAndSaveImage`, persisting `.webp` binary files and encoding base64 image data.
  - `src/index.ts`: When a message quotes a sticker or image without attaching a new image, it downloads the quoted sticker and feeds it into `images` for multimodal LLM vision.
  - Added permanent regression test `tests/regressions/sticker-processing.regression.test.ts`.
  - All 31 test files, 124 tests passing. Deployed to Docker.

## 2026-09-27 — Document & General File Retrieval
- Added end-to-end file/document processing:
  - Ingestion: `src/message-extractor.ts` extracts `documentMessage` (PDF, CSV, TXT, code, etc.) as `kind: "document"`, capturing `fileName`, `mimeType`, and `fileLength`. Quoted documents extract with `[Document: fileName]`.
  - Persistence: `src/media-manager.ts` adds `downloadAndSaveDocument`, storing clean files under `sessions/<uuid>/media/<msgId>-<safeFileName>`.
  - Router Delivery: In `src/index.ts`, downloaded documents (and quoted documents) inject an explicit file path note into the user prompt: `[Attached Document: "fileName" saved at "filePath" (size, mime)]`.
  - Container Tooling: Added `poppler-utils` (`pdftotext`), `curl`, `wget` to `Dockerfile`. The agent can inspect text files via `read` tool, parse PDFs via `pdftotext`, or run scripts via `python3`.
  - Added regression test `tests/regressions/document-processing.regression.test.ts`.
  - All 32 test files, 130 tests passing. Deployed to Docker.

## 2026-09-27 — Outbound Media & File Sending (`send_file`)
- Implemented outbound file and media sending:
  - `src/whatsapp-link.ts`: Implemented `sendFile(chatJid, options)` using native Baileys payloads (`image`, `audio`, or `document`), auto-detecting MIME types based on file extensions and auto-parsing mentions in captions.
  - `src/send-file-tool.ts`: Created `send_file` tool registered per session with relative/absolute path resolution, existence validation, and clean execution feedback.
  - `src/agent-session-manager.ts`: Registered `send_file` in `defaultFactories` and added to session tools allowlist; instructed model in system preamble on how to dispatch files to the user.
  - Added regression suite `tests/regressions/send-file.regression.test.ts` and unit tests in `tests/send-file-tool.test.ts`.
  - All 34 test files, 138 tests passing. Deployed to Docker.

## 2026-09-27 — Intelligent Prompt Compaction Architecture
- Created `.env.example` documenting all configuration parameters with clean placeholder values (zero secret leaks).
- Implemented 3-tier compaction architecture:
  - Tier 1: Below 150k tokens, zero compaction runs (verbatim history preserved).
  - Tier 2: At or above 150k tokens, a 15-minute idle countdown begins. Resets on every incoming message so active chat is never interrupted.
  - Tier 3: Hard limit at ~950k tokens (Pi's built-in emergency recovery).
- Compaction Sandwich:
  - Computes 1:3 Head-to-Tail preservation ratio targeting ~80k tokens.
  - Tail (~60k tokens) is kept 100% verbatim.
  - Head (initial project context, goals, and user preferences) is explicitly extracted and embedded at the top of the compaction summary node.
  - Intermediate middle discussion is summarized.
- Implementation:
  - `src/compaction-coordinator.ts`: Manages debounced idle timers and sandwich parameter calculations.
  - `src/agent-session-manager.ts`: Runs background compaction serialized onto `sessionQueues` without collision.
  - Added unit tests in `tests/compaction-coordinator.test.ts` and regression tests in `tests/regressions/intelligent-compaction.regression.test.ts`.
  - All 36 test files, 144 tests passing. Deployed to Docker.

## 2026-09-27 — Session Persistence Across Restarts Bug Fix
- Root cause:
  - `AgentSessionManager.getOrCreateSession` previously called `SessionManager.create(sessionDir, piSessionDir)`.
  - In Pi SDK, `SessionManager.create(...)` explicitly creates a brand-new empty session file with 0 messages every time.
  - On every Docker container reboot or restart, all previous history in the `.jsonl` transcript was orphaned and ignored.
- Fixes implemented:
  - `AgentSessionManager.getOrCreateSession` now persists `meta.piSessionFile` in `sessions/<uuid>/meta.json`.
  - When re-awakening a session, it checks `meta.piSessionFile` and calls `SessionManager.open(meta.piSessionFile, piSessionDir)`, or falls back to `SessionManager.continueRecent(sessionDir, piSessionDir)`.
  - Only creates a new file if `piSessionDir` has no `.jsonl` files at all.
  - Pointed the active session `aaec552f-...` back to its authoritative 136-message transcript (1.3MB) containing all prior video extraction and geoguessr analysis.
  - Added unit test in `tests/agent-manager.test.ts`.
  - All 36 test files, 148 tests passing. Deployed to Docker.

## 2026-09-27 — Fallback Model System & Dynamic Model Registration
- Features & Bug Fixes:
  - Fixed `.gitignore` to track `.env.example` via whitelist exclusion `!.env.example`.
  - `src/model-runtime.ts`: Added dynamic custom model registration (`ensureCustomModelInModelsJson`) into `models.json` so custom API model IDs like `space-bunny-free` resolve directly.
  - Implemented dual model support: primary (`space-bunny-free`) and fallback (`mimo-v2.6-flash`).
  - `src/agent-session-manager.ts`: On primary prompt failure, catches error and calls `session.setModel(fallbackModel)`, preserving 100% transcript history and retrying turn immediately.
  - Added idle window check: after the session has been idle for >= `COMPACTION_IDLE_MINUTES` (15m), automatically attempts to revert back to primary model.
  - Added regression test `tests/regressions/fallback-model.regression.test.ts`.
  - All 37 test files, 154 tests passing. Deployed to Docker.

## 2026-09-27 — Real-Time Steering Command (/steer)
- Implemented `/steer <instructions>`:
  - `src/session-gatekeeper.ts`: Recognizes `/steer <text>` with standard addressing (`@bot /steer` in groups, direct in DMs).
  - `src/agent-session-manager.ts`: Implemented `steerSession()`. If `session.isStreaming` is active, invokes native Pi `session.steer(text)`, immediately injecting the steering instruction into the agent loop before the next tool call. If the session is idle, routes as a new turn.
  - User feedback: Sends immediate WhatsApp ack confirming steering was injected into the running turn.
  - Added regression suite `tests/regressions/steering.regression.test.ts` and unit tests in `tests/session-gatekeeper.test.ts` and `tests/agent-manager.test.ts`.
  - All 38 test files, 161 tests passing. Deployed to Docker.

## 2026-09-27 — Live Mid-Turn Progress Streaming & Debounce Thresholds
- Implemented real-time progress updates via WhatsApp message editing with configurable thresholds:
  - Added debounce controls: `PROGRESS_MIN_STEPS` (default: 3 turns) and `PROGRESS_MIN_SECONDS` (default: 90s).
  - Quick tasks finishing in <= 3 turns or under 90s remain completely silent with zero progress bubbles, delivering only the final response directly.
  - Multi-step tasks exceeding 3 turns (turn 4+) or taking >= 90s send an initial progress bubble and edit it in-place on subsequent steps.
  - Upon completion, the progress bubble edits to `✅ _Completed (N turns)_`, and the final answer is sent cleanly below it.
  - Configurable via `.env` (`PROGRESS_MIN_STEPS=0` disables the delay and shows immediately).
  - All 40 test files, 169 tests passing. Deployed to Docker.

## 2026-09-27 — Image Pipeline Disambiguation & Quoted Image Tracking
- Root cause:
  - When an image arrived, `promptText` only contained `[User sent an image]` without the local file path on disk.
  - When the agent attempted to inspect the image using bash/read/sharp tools, it ran `ls media/` and guessed the wrong file (an older image from earlier in the session), causing severe confusion and contradictions in its reasoning.
  - Quoted images in replies also lacked explicit file path tagging.
- Fixes implemented:
  - `src/index.ts`: Injects `[Attached Image: "filename.jpg" saved at "/path/to/file.jpg"]` into `promptText` so the model always knows the exact disk path corresponding to the vision attachment.
  - Quoted images inject `[Quoted Image: "filename.jpg" saved at "/path/to/file.jpg"]`.
  - Added regression suite `tests/regressions/image-pipeline.regression.test.ts`.
  - All 40 test files, 167 tests passing. Deployed to Docker.

## 2026-10-10 — Container Tooling & Automation Suite Preinstalled
- Upgraded production `Dockerfile` to bake in full agent tool stack:
  - **APT Packages:** `tmux`, `ffmpeg`, `imagemagick`, `tesseract-ocr` (with Indonesian language pack `tesseract-ocr-ind`), `libimage-exiftool-perl`, `jq`, `yq`, `ripgrep`, `fd-find` (symlinked to `/usr/local/bin/fd`), `fzf`, `sqlite3`, `unzip`, `zip`, `p7zip-full`, `pandoc`, `poppler-utils`, `qpdf`, `dnsutils`, `whois`, `nmap`, `netcat-openbsd`, `mtr-tiny`, `traceroute`, `httpie`, `wget`, `curl`, `aria2`, `lynx`, `w3m`, `tree`, `file`, `bc`, `xxd`, `hexdump`, `rsync`, `zstd`, `brotli`, `htop`, `espeak-ng`, `sox`, `python3-pip`, `python3-venv`.
  - **Python Stack:** `playwright`, `requests>=2.32`, `httpx`, `beautifulsoup4`, `lxml`, `lxml_html_clean`, `trafilatura`, `pandas`, `openpyxl`, `matplotlib`, `pillow`, `pytesseract`, `pyyaml`, `rich`, `tqdm`, `selenium`.
  - **Playwright Chromium:** Full headless browser with OS dependencies preinstalled under `/ms-playwright` with global access (`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`).
  - **Global Node Packages:** `playwright`, `ws`, `axios`, `cheerio` with global lookup enabled via `NODE_PATH=/usr/local/lib/node_modules`.
  - Verified headless Chromium launches cleanly, all python imports pass, and node requires resolve.
  - Deployed live to container `wapi-wa-assistant-1`.

## 2026-10-10 — OpenDesign Cloud & Ollama Provider Integration
- Integrated `pi-opendesigncloud` (OpenDesign AI models provider) and `pi-ollama` (unified local + cloud Ollama):
  - `src/providers/opendesign.ts`:
    - Provider ID: `opendesign` (`https://amr-link.open-design.ai/v1`).
    - Full default catalog: `deepseek-v4.1-flash`, `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `deepseek-v4-pro`, `claude-haiku-5.5`, `glm-5.3-flash`, `glm-5.3-flashx`, `gpt-6-luna`, `kimi-k2.7-code`, `mimo-v2.6-flash`, `mimo-v2.6-pro`.
    - Dynamic discovery via `refreshOpenDesignModels()`.
    - Extension factory `createOpenDesignExtension()` registering provider into Pi session.
  - `src/providers/ollama.ts`:
    - Local Ollama provider: `ollama` (`http://localhost:11434/v1`).
    - Ollama Cloud provider: `ollama-cloud` (`https://ollama.com/v1`).
    - Automatic context-window resolution (1M for deepseek-v4, 256k for kimi/qwen3, 128k default).
    - Accurate capability detection: reasoning detection (`hasReasoningCapability`) and vision detection (`hasVisionCapability`).
    - Extension factory `createOllamaExtension()` registering providers and commands.
    - CLI command handler `executeOllamaCli()` powering `/ollama`, `/ollama status`, `/ollama models`, `/ollama info <model>`.
  - `src/model-runtime.ts`:
    - `registerSupportedProviders()` ensures `ModelRuntime` automatically resolves `opendesign`, `ollama`, and `ollama-cloud` at boot time without failing fast or requiring manual JSON tampering.
  - `src/session-gatekeeper.ts` & `src/agent-session-manager.ts`:
    - Routes `/ollama` commands in active chats directly to `handleOllamaCommand()`, allowing users to check Ollama health and model context sizes straight from WhatsApp.
  - Added unit test suites (`tests/opendesign-provider.test.ts`, `tests/ollama-provider.test.ts`) and regression suite (`tests/regressions/providers-opendesign-ollama.regression.test.ts`).
  - Fixed root cause of Ollama requests failing before reaching the server:
    1. Model clobbering: `createOllamaExtension()` was registering a fallback 3-model array during session creation, which wiped the configured model (`lfm3-vl`) out of Pi's provider registry. Fixed by omitting `models` on extension reload and explicitly preserving `this.model`.
    2. Vision detection: `hasVisionCapability()` now inspects model name for vision tags (`-vl`, `_vl`, `vl:`, `vision`, `llava`) ensuring `model.input` includes `"image"`, preventing Pi SDK from stripping visual tokens with `(image omitted: model does not support images)`.
    3. URL normalization: `normalizeOllamaUrl()` now cleanly formats any host string, protocol, or port generically without hardcoding specific hostnames.
    4. Host environment collision: On Windows machines running Ollama server, `OLLAMA_HOST=0.0.0.0` is set in the system environment, causing Docker Compose to override `.env`'s `OLLAMA_HOST` with `0.0.0.0` (unreachable inside containers). Added `OLLAMA_BASE_URL` override support and automatic container loopback translation to `host.docker.internal`.
  - All 43 test files, 185/185 tests passing. Tree clean.

## 2026-12-02 — Dependency Upgrades & Read Receipt Handler
- Bumped all outdated npm dependencies (`@earendil-works/pi-coding-agent` `^1.7.0`, `@whiskeysockets/baileys` `^7.0.0`, `better-sqlite3` `^13.2.0`, `cron-parser` `^5.10.7`, `pino` `^10.4.0`, `pino-pretty` `^13.2.0`, `@types/node` `^26.6.11`, `vitest` `^5.1.2`).
- Implemented read receipt handling via TDD:
  - `src/whatsapp-link.ts`: Added `WhatsAppLink.markAsRead(keys)` calling Baileys `sock.readMessages`, filtering out `fromMe` and malformed keys, and swallowing transient errors non-fatally.
  - `src/agent-session-manager.ts`: Added `WaLinkTransport.markAsRead` and `messageKey` delivery so FIFO-queued messages are marked as read right when the agent begins executing their turn (and on active `/steer`).
  - `src/index.ts`: Extracted `createInboundMessageHandler` to mark handled commands, steering instructions, and agent-forwarded messages as read while preserving complete silence (zero read receipts) on dropped or unaddressed messages.
  - Added tests in `tests/whatsapp-link.test.ts`, `tests/agent-manager.test.ts`, and `tests/read-receipts.test.ts`.
  - All gates green: `check:types`, `vitest run` (44 files, 194 tests), `build`.
- Hardened WhatsApp auth persistence against transient `badSession` (500) disconnects:
  - Annotated `docs/wa-assistant-srd.md` to supersede wiping `baileys-auth` on `badSession` (500), since Baileys maps uncoded `<stream:error>` and `<failure>` nodes to `500`.
  - Updated `src/reconnect-policy.ts` to reconnect with exponential backoff on `badSession` (500) and reserve `WipeAndRepair` strictly for `loggedOut` (401).
  - Updated `src/whatsapp-link.ts` disconnect logs to record `statusCode` explicitly.
  - Added regression suite `tests/regressions/bad-session-reconnect.regression.test.ts`.
- Verified Playwright inside `wapi-wa-assistant-1`: caught revision mismatch between Python Playwright (`1.63.0` -> `chromium-1243`) and global Node Playwright (`1.64+` -> `chromium-1255`). Updated `Dockerfile` to also run `playwright install --with-deps chromium` and `chmod -R 777 /ms-playwright`, rebuilt, and confirmed both Python (`153.0.8010.12`) and Node (`159.0.8154.6`) launch Chromium cleanly.
- Implemented persistent WhatsApp chat history archive & read-only `chat_history` tool via TDD:
  - `src/chat-history-store.ts`: SQLite + FTS5 store (`wa-history.sqlite`) archiving incoming/synced/sent messages, with sanitized FTS5 + substring search, time-window `range` queries, `around` context lookup, oldest-key anchor tracking, and strict per-`chatJid` isolation.
  - `src/chat-history-tool.ts`: Session-scoped `chat_history` tool (`search`, `range`, `around`, `backfill`) with timezone-aware `after`/`before` parsing, archive coverage bounds, passive-record framing, and 8000-char truncation cap.
  - `src/whatsapp-link.ts`, `src/agent-session-manager.ts`, `src/index.ts`: Wired `messages.upsert`, `messaging-history.set`, and `fetchMessageHistory` into `ChatHistoryStore` and `AgentSessionManager`.
  - All gates green: `check:types`, `vitest run` (47 files, 207 tests), `build`.
- Completed state machine audit & prioritized concurrency hardening (`docs/state-machines.md`):
  - **Issue 1 (P0 — Scheduler):** Fixed paused one-shot loss, `tick()`/`catchUpSession()` re-entrancy & duplicate firing, post-`stop()` timer resurrection, and startup `(catch-up)` tagging (`tests/regressions/scheduler-state-machine.regression.test.ts`).
  - **Issue 2 (P0 — Session Lifecycle):** Enforced one active session per `chat_jid` (`idx_sessions_one_active_per_chat` + `SessionGatekeeper` per-chat lock), fixed cross-chat migration split-brain, deduplicated `getOrCreateSession`, fenced paused turns/compaction via `sessionEpochs`, cleared `fallbackActiveSessions` on dispose, and cleared `ChatHistoryBuffer` on `/deinit-session` (`tests/regressions/session-lifecycle-state-machine.regression.test.ts`).
  - **Issue 3 (P1 — Transport & Echo):** Fixed `scheduleReconnect` deadlock on `start()` failure, fenced `stop()`/`start()` and stale sockets in `WhatsAppLink`, and fixed `EchoTracker` duplicate TTL timers (`tests/regressions/whatsapp-link-state-machine.regression.test.ts`).
  - **Issue 4 (P2 — Progress & Steer):** Serialized progress bubble flushes before final reply/`finally` and eliminated `/steer` TOCTOU across `markAsRead` (`tests/regressions/turn-progress-steer.regression.test.ts`).
- Added session-scoped mid-turn `send_message` tool:
  - `src/send-message-tool.ts`: Registers `send_message` locked strictly to the session's `chatJid`, strips `<TimeAware>` tags, chunks >4,000-char payloads, checks `isActiveEpoch` before each chunk, and invokes `onSent` only after successful delivery.
  - `src/agent-session-manager.ts` & `src/index.ts`: Dynamically resolves per-session outbound senders so cold `/session` warmups don't strand tools, wires `defaultSender`, formats `send_message` previews in progress bubbles, suppresses verbatim end-of-turn duplicates, and documents `send_message` in `buildDefaultPreamble`.
  - Verified with `tests/send-message-tool.test.ts` and `tests/regressions/send-message.regression.test.ts` — all gates green (`check:types`, 53 test files / 235 tests, `build`).
- Added configurable inbound message debouncing & coalescing:
  - `src/config.ts`, `docker-compose.yml`, `.env.example`: Added `MESSAGE_DEBOUNCE_ENABLED` (default `true`) and `MESSAGE_DEBOUNCE_MS` (default `2000`).
  - `src/message-debouncer.ts`: Implemented `MessageDebouncer` and `formatCoalescedPrompts` supporting sliding-window burst coalescing, bounded `maxWaitMs`, arrival-ordered `reserve()`/`commit()`/`abort()` slots across async media downloads, merged image attachments, batched read receipts, and cancellation hooks.
  - `src/index.ts` & `src/agent-session-manager.ts`: Wired `MessageDebouncer` into `createInboundMessageHandler` and `main()`, flushed ambient context once on slot reservation, ordered idle `/steer` into pending batches when `!isSessionStreaming()`, cancelled batches on `/deinit-session` and shutdown, and documented as SM-9 in `docs/state-machines.md`.
  - Verified with `tests/config.test.ts`, `tests/message-debouncer.test.ts`, and `tests/regressions/message-debounce.regression.test.ts` — all gates green (`check:types`, 55 test files / 247 tests, `build`).
- Added language-agnostic programmatic self-triggering hook system:
  - `src/hooks-db.ts` & `src/hook-engine.ts`: Implemented per-session `hooks.sqlite` + loopback HTTP webhook server (`127.0.0.1:18790`) supporting `once` and `persistent` modes, concurrent `once` trigger mutual exclusion, persistent cooldown (`429 Retry-After`), dead-man `notifyOnTimeout` alerts, oversized payload disk spill, paused-session catch-up queueing, and dynamic `SessionRegistry` chat resolution.
  - `src/hook-tool.ts`, `scripts/wapi-hook`, `pi-agent-home/skills/hooks/SKILL.md`: Added session-scoped `hook` tool (`create`, `list`, `cancel`), preinstalled crash-safe `/usr/local/bin/wapi-hook` detached runner/trigger CLI, and bundled `hooks` skill.
  - `src/agent-session-manager.ts`, `src/index.ts`, `src/config.ts`, `Dockerfile`, `docker-compose.yml`: Wired lifecycle, preamble instructions, `/session` active-hook count, progress previews, and documented **SM-10** in `docs/state-machines.md`.
  - Verified with `tests/hooks-db.test.ts`, `tests/hook-engine.test.ts`, `tests/hook-tool.test.ts`, and `tests/regressions/hooks.regression.test.ts` — all gates green (`check:types`, 59 test files / 269 tests, `build`).
- Upgraded Baileys auth storage & anti-logout resilience:
  - `src/sqlite-auth-state.ts`: Replaced `useMultiFileAuthState` with transactional SQLite (`auth.sqlite`, WAL + `synchronous = FULL`), rolling `creds_backups` snapshots with corruption recovery, atomic batch `keys.set`, and one-time lossless migration from existing JSON auth files (preserving legacy files untouched as rollback backup).
  - `src/reconnect-policy.ts` & `src/whatsapp-link.ts`: Added `isDefinitiveLogoutError()` distinguishing explicit `device_removed` / `Intentional Logout` from ambiguous `401` errors (which now confirm via a 5s reconnect retry before resetting), archived backups under `baileys-auth/backups/` prior to clearing, cached WA Web version (6h TTL), added `getMessage` outbound cache for Signal retries, and enabled `syncFullHistory: false` / `markOnlineOnConnect: false` / `keepAliveIntervalMs: 25000`.
  - Verified with `tests/sqlite-auth-state.test.ts` and `tests/regressions/auth-resilience.regression.test.ts` — all gates green (`check:types`, 61 test files / 279 tests, `build`).
- Added configurable `READ_ALL_MESSAGES` universal read-receipt toggle:
  - `src/config.ts`, `docker-compose.yml`, `.env.example`: Added `READ_ALL_MESSAGES` (`MARK_ALL_READ` alias, default `false`).
  - `src/whatsapp-link.ts` & `src/index.ts`: When `READ_ALL_MESSAGES=true`, emits `markAsRead` on every incoming user chat message (addressed, unaddressed chatter, uninitialized chats, dropped messages, and non-extracted user media like video/location) without sending duplicate receipts or touching `status@broadcast`, `fromMe`, or protocol frames.
  - Verified with `tests/config.test.ts`, `tests/read-receipts.test.ts`, and `tests/whatsapp-link.test.ts` — all gates green (`check:types`, 61 test files / 286 tests, `build`).
