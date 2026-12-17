# Implementation Status

**Authoritative Spec:** `docs/wa-assistant-srd.md`  
**Reference Implementations:** `../Baileys`, `../pi`  
**Gates:** `npm run check:types` (`tsc --noEmit`), `npm test` (`vitest run`), `npm run build` (`tsc -p tsconfig.build.json`)  
**Regressions Location:** `tests/regressions/`  
**Journal:** `docs/journal.md`  
**Report:** `docs/report.md`  

---

## Settled Decisions
1. **Runtime & Language:** Node.js 24 + TypeScript (ESM, strict mode).
2. **Test Runner:** Vitest with strict TDD (write failing test first, verify all gates before commit).
3. **Single Owner, Single WhatsApp Account, Single Container:** Scoped to one Baileys multi-device pairing.
4. **Data Isolation:** All data in `DATA_DIR` (`/data` by default). `storage.sqlite` and `schedules.sqlite` per session; `registry.sqlite` for routing.
5. **Fail-safe Addressing & Gatekeeping:** Uninitialized chats produce zero response on wrong secrets. Groups >2 require `@mention` of the bot.

---

## Phase Checklist

### Phase 0: Skeleton
- [x] Config loading and validation (`SECRET_WORD`, `PROVIDER`, `PROVIDER_API_KEY`, `PROVIDER_MODEL_ID`, optional vars)
- [x] Baileys connection lifecycle & reconnect policy (§8.1)
- [x] Outbound message ID tracking & self-echo suppression (§8.1)
- [x] Text extraction from incoming WhatsApp messages (§8.1)
- [x] QR code display handling via `qrcode-terminal` (§8.1)
- [x] Structured logging setup with Pino (§8.1, §11)
- [x] Phase 0 test suite passing

### Phase 1: Core Loop
- [x] Addressing Gate logic: DMs, small groups (<=2), large groups (>2 with @mention) (§8.2.1)
- [x] Session Registry (`registry.sqlite`): schema, CRUD, status management (§8.2.2)
- [x] Session Gatekeeper: `/init-session <secret> [uuid]` and `/deinit-session` (§8.2.2)
- [x] ModelRuntime initialization & model resolution fast-fail at startup (§8.3)
- [x] Agent Session Manager: lazy instantiation of Pi `AgentSession`, prompt injection with `followUp`, typing presence (`composing`/`paused`), outbound send (§8.3)
- [x] Phase 1 test suite passing

### Phase 2: Memory
- [x] `sqlite_storage` tool implementation (§8.4)
  - `schema`, `all`, `run`, `exec`, `backup` actions
  - Auto-backup on destructive statements (pruned to last N)
  - Result row & character truncation limits
  - WAL mode & busy timeout
- [x] Skill file at `pi-agent-home/skills/sqlite-storage/SKILL.md` (§8.4)
- [x] Phase 2 test suite passing

### Phase 3: Scheduler
- [x] Schedules database (`schedules.sqlite`) per session (§8.5.2)
- [x] In-process Scheduler Engine min-heap + single timer (§8.5.3)
- [x] Catch-up policy on startup and resume (§8.5.4)
- [x] Scheduler guardrails (`MIN_SCHEDULE_INTERVAL_SECONDS`, `MAX_SCHEDULES_PER_SESSION`) (§8.5.5)
- [x] `schedule` tool (`create`, `list`, `cancel`) (§8.5.6)
- [x] Integration with pause/resume and delivery loop (§8.5.3, §8.5.4)
- [x] Phase 3 test suite passing

### Phase 4: Hardening & Verification
- [x] Long reply chunking (~4000 chars on paragraph boundaries) (§8.3)
- [x] Graceful shutdown handlers (SIGINT, SIGTERM)
- [x] Dockerfile and docker-compose.yml verification (§10)
- [x] Acceptance checklist verification (§dev-rules.md)
- [x] Final report written (`docs/report.md`)

---

## Non-Text Media Phases (docs/media-processing-plan.md)

### Phase M1: Media Extractor & Audio Notice
- [x] Extend `src/message-extractor.ts` to support `text`, `image`, and `audio` message kinds
- [x] Extract image captions, mimetypes, and viewOnce wrapped images
- [x] Extract audio metadata (mimetype, seconds, ptt/voice note)
- [x] Handle audio notice in `SessionGatekeeper` (polite refusal when active/addressed, silent drop otherwise)
- [x] Phase M1 test suite passing

### Phase M2: Media Manager & File Persistence
- [x] Implement `src/media-manager.ts`
- [x] Download media via Baileys `downloadMediaMessage`
- [x] Persist files to `sessions/<uuid>/media/<messageId>.<ext>`
- [x] Enforce `MAX_MEDIA_PER_SESSION` rolling pruning
- [x] Return `{ filePath, base64Data, mimeType }` for model consumption
- [x] Phase M2 test suite passing

### Phase M3: Multimodal Prompting Integration
- [x] Update `AgentSessionManager.deliverMessage` to accept optional `images?: ImageContent[]`
- [x] Pass `images` to `session.prompt(text, { images, streamingBehavior: "followUp" })`
- [x] Wire image download and multimodal prompting into `src/index.ts`
- [x] Integration test for image message delivery
- [x] Phase M3 test suite passing

### Phase M4: Hardening & Regressions
- [x] Add regression tests (empty caption fallback, corrupted download handling, voice note in group)
- [x] Verify all gates (`check:types`, `vitest run`, `build`, Docker build)
- [x] Update `docs/journal.md` and `docs/report.md`

---

## Sender & Group Context Awareness (docs/sender-and-group-context-plan.md)
- [x] Phase C1: Message Extractor identity enrichment (`pushName`, phone number)
- [x] Phase C2: Group metadata subject caching & real-time invalidation
- [x] Phase C3: Turn attribution envelope & rich session preamble
- [x] Phase C4: Regression tests, typecheck, build, and deployment verification

---

## Conversational Context, Replies & Group Situational Awareness (docs/conversational-context-and-replies-plan.md)
- [x] Phase R1: Quoted message extraction & reply-to-bot addressing
- [x] Phase R2: Quoted message prompt attribution envelope
- [x] Phase R3: Rolling ambient group chatter buffer (last 15 messages)
- [x] Phase R4: Group roster & topic/description in session preamble
- [x] Phase R5: Verification, regression suite, and deployment

---

## Sticker Ingestion & Processing (docs/sticker-processing-plan.md)
- [x] Phase S1: Extract `stickerMessage` in `src/message-extractor.ts` as `kind: "image"` with `mimeType: "image/webp"`
- [x] Phase S2: Download and pass `.webp` stickers through `MediaManager` into `session.prompt()`
- [x] Phase S3: Quoted sticker image download & vision prompting when replying to stickers
- [x] Phase S4: Regression suite, typecheck, build, and deployment

---

## Document & General File Retrieval
- [x] Extract `documentMessage` (PDF, CSV, TXT, code, archives) with metadata (fileName, mimeType, fileLength)
- [x] Download and persist documents to `sessions/<uuid>/media/<msgId>-<safeFileName>`
- [x] Support quoted document messages with `[Quoted Document: ...]`
- [x] Installed `poppler-utils` (`pdftotext`), `curl`, `wget`, `python3` in Docker container
- [x] Regression test suite (`document-processing.regression.test.ts`), all gates green, deployed

---

## Outbound Media & File Sending (`send_file`)
- [x] Implemented `WhatsAppLink.sendFile` supporting images (`.png`, `.jpg`, `.webp`), audio (`.mp3`, `.ogg`, `.wav`), and documents (`.pdf`, `.csv`, `.docx`, etc.)
- [x] Created `send_file` tool registered per session with relative/absolute path resolution
- [x] Added `send_file` to agent session tools and updated system prompt preamble
- [x] Regression test suite (`send-file.regression.test.ts`), all gates green, deployed

---

## Intelligent Prompt Compaction (docs/intelligent-compaction-plan.md)
- [x] Created clean `.env.example` with documented environment variable schemas and default values
- [x] Configured 3-tier compaction parameters (`COMPACTION_SOFT_LIMIT_TOKENS`, `COMPACTION_IDLE_MINUTES`, `COMPACTION_TARGET_TOKENS`, `COMPACTION_HEAD_RATIO`, `COMPACTION_TAIL_RATIO`)
- [x] Built `CompactionCoordinator` managing 15-minute debounced idle timers that reset on active conversation
- [x] Implemented 1:3 Head-to-Tail preservation sandwich instructions, keeping ~60k tokens of verbatim tail and foundational head goals intact
- [x] Integrated background compaction queue into `AgentSessionManager` ensuring zero mid-turn collision
- [x] Regression test suite (`intelligent-compaction.regression.test.ts`), all gates green, deployed

---

## Fallback Model System & Dynamic Model Registration
- [x] Fixed `.gitignore` to un-ignore `.env.example`
- [x] Dynamic custom model registration (`ensureCustomModelInModelsJson`) so uncataloged models like `space-bunny-free` resolve
- [x] Configured primary model (`space-bunny-free`) and fallback model (`mimo-v2.6-flash`)
- [x] Seamless turn retry on fallback via `session.setModel()` preserving 100% transcript history
- [x] Automatic re-activation of primary model after session idle window (`COMPACTION_IDLE_MINUTES`)
- [x] Regression test suite (`fallback-model.regression.test.ts`), all gates green, deployed

---

## Session Status Command (`/session`)
- [x] Added `/session` command to `SessionGatekeeper` mirroring Pi TUI's session inspection
- [x] Implemented `AgentSessionManager.getSessionStatusSummary` querying native Pi `session.getSessionStats()` and `session.getContextUsage()`
- [x] Displays active context token usage, total prompt volume, cache hit rate, token counts, cost estimate, and active schedules
- [x] Fixed session persistence across Docker restarts: `SessionManager.open(meta.piSessionFile)` / `continueRecent()` instead of `SessionManager.create()`
- [x] Unit tests and regression suite green, deployed

---

## Active Turn Steering (`/steer`)
- [x] Added `/steer <instructions>` command to `SessionGatekeeper`
- [x] Standard addressing support (`/steer` in DMs, `@bot /steer` or swipe-to-reply in groups)
- [x] Wired to Pi's native `session.steer()` during active streaming turns, injecting prompt before next tool call
- [x] Fallback to normal delivery when session is idle
- [x] Regression test suite (`steering.regression.test.ts`), all gates green, deployed

---

## Live Mid-Turn Progress Streaming & In-Place Message Editing
- [x] Implemented `WhatsAppLink.editMessage` using native Baileys protocol edit payload
- [x] Subscribed `AgentSessionManager` to Pi turn lifecycle detecting `stopReason: "toolUse"`
- [x] Dispatches initial progress bubble on first tool call and edits in-place on subsequent steps
- [x] Configurable debounce threshold (`PROGRESS_MIN_STEPS` default 3, `PROGRESS_MIN_SECONDS` default 90): tasks finishing within 3 turns or under 90s do not emit progress bubbles
- [x] Edits to `✅ _Completed (N turns)_` on turn settlement and dispatches final response as separate message
- [x] Single-turn Q&A without tool calls does not create progress bubbles
- [x] Regression test suite (`mid-turn-progress.regression.test.ts`), all gates green, deployed

---

## Image Pipeline Disambiguation & Quoted Media Tracking
- [x] Injected explicit `[Attached Image: ... saved at ...]` path into prompt text so the agent always correlates vision tokens with the exact local disk file
- [x] Injected explicit `[Quoted Image: ... saved at ...]` when replying to images or stickers
- [x] Regression test suite (`image-pipeline.regression.test.ts`), all gates green, deployed

---

## Preinstalled Container Tooling Suite
- [x] Preinstalled all requested system APT tools (`tmux`, `ffmpeg`, `imagemagick`, `tesseract-ocr`, `tesseract-ocr-ind`, `jq`, `yq`, `ripgrep`, `fd-find`, `fzf`, `sqlite3`, `unzip`, `zip`, `p7zip-full`, `pandoc`, `poppler-utils`, `qpdf`, `dnsutils`, `whois`, `nmap`, `netcat-openbsd`, `mtr-tiny`, `traceroute`, `httpie`, `wget`, `curl`, `aria2`, `lynx`, `w3m`, `tree`, `file`, `bc`, `xxd`, `hexdump`, `rsync`, `zstd`, `brotli`, `htop`, `espeak-ng`, `sox`, `python3-pip`, `python3-venv`)
- [x] Linked `/usr/local/bin/fd` -> `/usr/bin/fdfind`
- [x] Preinstalled Python automation & research stack (`playwright`, `requests>=2.32`, `httpx`, `beautifulsoup4`, `lxml`, `lxml_html_clean`, `trafilatura`, `pandas`, `openpyxl`, `matplotlib`, `pillow`, `pytesseract`, `pyyaml`, `rich`, `tqdm`, `selenium`)
- [x] Preinstalled Chromium browser & dependencies for Playwright (`python3 -m playwright install --with-deps chromium`) with `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`
- [x] Preinstalled global Node packages (`playwright`, `ws`, `axios`, `cheerio`) with `NODE_PATH=/usr/local/lib/node_modules`
- [x] Verified tool execution, test suites green, Docker deployed

---

## OpenDesign Cloud & Ollama Provider Integration
- [x] Integrated `pi-opendesigncloud` provider (`src/providers/opendesign.ts`):
  - Provider `opendesign` (`https://amr-link.open-design.ai/v1`)
  - Full catalog support (`deepseek-v4.1-flash`, `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `deepseek-v4-pro`, `claude-haiku-5.5`, `glm-5.3-flash`, `glm-5.3-flashx`, `gpt-6-luna`, `kimi-k2.7-code`, `mimo-v2.6-flash`, `mimo-v2.6-pro`)
  - Dynamic discovery via `refreshOpenDesignModels`
- [x] Integrated `pi-ollama` provider & tooling (`src/providers/ollama.ts`):
  - Local Ollama provider `ollama` (`http://localhost:11434/v1`)
  - Ollama Cloud provider `ollama-cloud` (`https://ollama.com/v1`)
  - Accurate context-window heuristics (1M for deepseek-v4, 256k for kimi/qwen3, 128k default)
  - Reasoning detection (`hasReasoningCapability`) and vision detection
  - Chat commands: `/ollama`, `/ollama status`, `/ollama models`, `/ollama info <model>` routed via `SessionGatekeeper`
- [x] Wired extensions into `ModelRuntime` resolution at startup and `AgentSession` factory
- [x] Fixed model clobbering bug where session extension registration wiped out configured model from provider
- [x] Fixed vision capability detection for vision-language models (`-vl`, `vision`, `llava`) ensuring `model.input` includes `image` so Pi SDK does not omit images
- [x] Implemented generic `normalizeOllamaUrl` parsing any host, protocol, or port dynamically without hardcoding
- [x] Added `OLLAMA_BASE_URL` override support preventing Windows host `OLLAMA_HOST=0.0.0.0` environment variable from hijacking Docker container networking
- [x] Regression test suite (`tests/regressions/providers-opendesign-ollama.regression.test.ts`), all gates green

---

## Read Receipt Handling
- [x] Implemented `WhatsAppLink.markAsRead` wrapping Baileys `readMessages` with `fromMe` and invalid-key filtering
- [x] Wired read receipts into `AgentSessionManager` (`deliverMessage` at turn start in FIFO order, `steerSession` on active steer)
- [x] Extracted `createInboundMessageHandler` in `src/index.ts` preserving stealth silence on unaddressed/dropped messages while marking handled commands and agent-read messages as read
- [x] Unit and routing tests (`tests/whatsapp-link.test.ts`, `tests/agent-manager.test.ts`, `tests/read-receipts.test.ts`), all gates green (44 files, 194 tests)

---

## Reconnect & Auth Preservation Hardening
- [x] Annotated `docs/wa-assistant-srd.md` superseding `badSession` (500) auth-wipe rule
- [x] Updated `src/reconnect-policy.ts` so `badSession` (500) reconnects with backoff while only `loggedOut` (401) triggers `WipeAndRepair`
- [x] Regression test suite (`tests/regressions/bad-session-reconnect.regression.test.ts`), all gates green
- [x] Installed matching Chromium browser (`playwright install --with-deps chromium`) for global Node Playwright in `Dockerfile`, verified both Python (`153.0.8010.12`) and Node (`159.0.8154.6`) launch inside container

---

## WhatsApp Chat History Archive & Search (`chat_history`)
- [x] Implemented `ChatHistoryStore` (`src/chat-history-store.ts`) backed by SQLite FTS5 (`DATA_DIR/wa-history.sqlite`) with strict per-`chatJid` isolation
- [x] Implemented `registerChatHistoryTool` (`src/chat-history-tool.ts`) exposing `search`, `range`, `around`, and `backfill` actions with timezone-aware parsing and 8000-char output cap
- [x] Wired `messages.upsert` (`notify`/`append`), `messaging-history.set`, and `fetchMessageHistory` in `WhatsAppLink`, `AgentSessionManager`, and `src/index.ts`
- [x] Unit tests (`tests/chat-history-store.test.ts`, `tests/chat-history-tool.test.ts`, `tests/whatsapp-link.test.ts`, `tests/agent-manager.test.ts`), all gates green (47 files, 207 tests)

---

## State Machine Audit & Concurrency Hardening (`docs/state-machines.md`)
- [x] Documented all 8 explicit and implicit state machines (SM-1..SM-8), state carriers, invariants, Mermaid diagrams, and transition tables in `docs/state-machines.md`
- [x] **Issue 1 (P0):** Preserved paused one-shot schedules (`enabled=1`) for resume catch-up, serialized `SchedulerEngine.tick()` with `inFlightKeys` deduplication, fenced `stop()`, and tagged startup overdue one-shots with `(catch-up)` (`tests/regressions/scheduler-state-machine.regression.test.ts`)
- [x] **Issue 2 (P0):** Enforced one active session per `chat_jid` in SQLite (`idx_sessions_one_active_per_chat`), serialized `SessionGatekeeper.handleMessage` per chat, rebound cross-chat migrated sessions & `meta.json`, deduplicated concurrent `getOrCreateSession`, fenced paused turns/compaction via `sessionEpochs`, reset `fallbackActiveSessions` on dispose, displayed active fallback model in `/session`, and cleared `ChatHistoryBuffer` on pause (`tests/regressions/session-lifecycle-state-machine.regression.test.ts`)
- [x] **Issue 3 (P1):** Recovered `WhatsAppLink.scheduleReconnect` when `start()` rejects, fenced `start()` against `stop()` and superseded sockets, and tracked/reset per-ID TTL timers in `EchoTracker` (`tests/regressions/whatsapp-link-state-machine.regression.test.ts`)
- [x] **Issue 4 (P2):** Serialized progress bubble flushes (`progressFlushChain`) before final reply and `finally`, and invoked `session.steer()` synchronously before awaiting `markAsRead` (`tests/regressions/turn-progress-steer.regression.test.ts`)

---

## Mid-Turn Outbound Messaging (`send_message`)
- [x] Implemented session-scoped `registerSendMessageTool` (`src/send-message-tool.ts`) bound to active `chatJid` with `<TimeAware>` stripping, 4,000-char chunking, and per-chunk active-epoch fencing
- [x] Wired `send_message` into `AgentSessionManager` (`src/agent-session-manager.ts`) with dynamic per-session sender resolution (surviving cold `/session` warmups), `defaultSender` fallback in `src/index.ts`, progress bubble previews, and verbatim end-of-turn duplicate suppression
- [x] Unit & regression suites (`tests/send-message-tool.test.ts`, `tests/regressions/send-message.regression.test.ts`), all gates green (53 files, 235 tests)

---

## Inbound Message Debouncing & Coalescing (`MessageDebouncer`)
- [x] Added env configuration (`MESSAGE_DEBOUNCE_ENABLED`, default `true`; `MESSAGE_DEBOUNCE_MS`, default `2000`) in `src/config.ts`, `docker-compose.yml`, `.env.example`, and local `.env`
- [x] Implemented `MessageDebouncer` & `formatCoalescedPrompts` (`src/message-debouncer.ts`) with ordered `reserve()`/`commit()`/`abort()` slots for async media downloads, sliding window + bounded `maxWaitMs`, and pause/shutdown cancellation
- [x] Wired debouncing into `createInboundMessageHandler` and `main()` (`src/index.ts`), plus `AgentSessionManager.isSessionStreaming` for idle `/steer` coalescing; documented as SM-9 in `docs/state-machines.md`
- [x] Unit & regression suites (`tests/config.test.ts`, `tests/message-debouncer.test.ts`, `tests/regressions/message-debounce.regression.test.ts`), all gates green (55 files, 247 tests)

---

## Programmatic Self-Triggering Hooks (`hook`, `HookEngine`, `wapi-hook`)
- [x] Added per-session `HooksDatabase` (`src/hooks-db.ts`) and loopback HTTP `HookEngine` (`src/hook-engine.ts`) with `once`/`persistent` modes, atomic single-fire mutual exclusion, persistent cooldowns, `notifyOnTimeout` dead-man alerts, large-payload file spill, and paused-session `(catch-up)` queueing
- [x] Added `HOOK_PORT` (`18790`), `MAX_HOOKS_PER_SESSION` (`25`), `MIN_HOOK_COOLDOWN_SECONDS` (`15`), and `DEFAULT_HOOK_TTL_SECONDS` (`86400`) in `src/config.ts`, `docker-compose.yml`, and `.env.example`
- [x] Implemented Pi `hook` tool (`src/hook-tool.ts`), crash-safe `/usr/local/bin/wapi-hook` container CLI (`scripts/wapi-hook` + `Dockerfile`), and bundled skill (`pi-agent-home/skills/hooks/SKILL.md`)
- [x] Wired `hookEngine` into `AgentSessionManager` (`tools`, preamble, `/session` summary, progress preview) and `src/index.ts` (`start`, `stop`, `catchUpSession`); documented **SM-10** in `docs/state-machines.md`
- [x] Unit & regression suites (`tests/config.test.ts`, `tests/hooks-db.test.ts`, `tests/hook-engine.test.ts`, `tests/hook-tool.test.ts`, `tests/regressions/hooks.regression.test.ts`), all gates green (59 files, 269 tests)

---

## Atomic SQLite Auth Storage & Anti-Logout Hardening
- [x] Implemented `createSqliteAuthState` & `archiveAndResetAuthDir` (`src/sqlite-auth-state.ts`) replacing loose JSON writes with transactional SQLite (`journal_mode = WAL`, `synchronous = FULL`), `creds_backups` rolling snapshots & self-healing, and one-time lossless migration from legacy JSON files
- [x] Added `isDefinitiveLogoutError` (`src/reconnect-policy.ts`) and 2-step ambiguous `401` confirmation + backup archiving before reset in `WhatsAppLink` (`src/whatsapp-link.ts`), plus cached WA Web version (6h TTL) and bounded `getMessage` outbound cache
- [x] Unit & regression suites (`tests/sqlite-auth-state.test.ts`, `tests/regressions/auth-resilience.regression.test.ts`), updated **SM-1** in `docs/state-machines.md`, all gates green (61 files, 279 tests)

---

## Universal Read Receipts Toggle (`READ_ALL_MESSAGES`)
- [x] Added `READ_ALL_MESSAGES` / `MARK_ALL_READ` toggle (`false` default) in `src/config.ts`, `docker-compose.yml`, `.env.example`, and enabled (`true`) in local `.env`
- [x] Wired universal read receipts into `WhatsAppLink` (`src/whatsapp-link.ts`) for non-extracted user media and `createInboundMessageHandler` (`src/index.ts`) for all incoming chat messages without duplicate `markAsRead` calls or `status@broadcast`/`fromMe`/protocol frame noise
- [x] Unit & routing tests (`tests/config.test.ts`, `tests/read-receipts.test.ts`, `tests/whatsapp-link.test.ts`), all gates green (61 files, 286 tests)
