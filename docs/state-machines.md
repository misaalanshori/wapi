# WAPI State Machines & Concurrency Audit

This document catalogs every explicit and implicit state machine in WAPI, defines its state carriers, invariants, and transition tables, and tracks confirmed reachable invalid states and transitions (including under retries and concurrency).

---

## Inventory

| ID | State Machine | Kind | Primary Files |
|---|---|---|---|
| **SM-1** | WhatsApp Transport & Reconnect Lifecycle | Implicit | [whatsapp-link.ts](../src/whatsapp-link.ts), [reconnect-policy.ts](../src/reconnect-policy.ts) |
| **SM-2** | Chat & Session Routing Lifecycle | Explicit (SQLite) + Implicit (RAM/`meta.json`) | [session-registry.ts](../src/session-registry.ts), [session-gatekeeper.ts](../src/session-gatekeeper.ts), [agent-session-manager.ts](../src/agent-session-manager.ts), [index.ts](../src/index.ts) |
| **SM-3** | Self-Managed Schedule & Engine Lifecycle | Explicit (SQLite) + Implicit (Min-Heap/Timer) | [scheduler-engine.ts](../src/scheduler-engine.ts), [schedules-db.ts](../src/schedules-db.ts) |
| **SM-4** | Turn Execution, Model Fallback, Steering, & Progress Bubble | Implicit | [agent-session-manager.ts](../src/agent-session-manager.ts) |
| **SM-5** | 3-Tier Idle Compaction | Implicit | [compaction-coordinator.ts](../src/compaction-coordinator.ts), [agent-session-manager.ts](../src/agent-session-manager.ts) |
| **SM-6** | Outbound Echo Suppression | Implicit | [echo-tracker.ts](../src/echo-tracker.ts) |
| **SM-7** | Ambient Group Chatter Buffer | Implicit | [chat-history-buffer.ts](../src/chat-history-buffer.ts), [index.ts](../src/index.ts) |
| **SM-8** | Group Metadata Cache | Implicit | [index.ts](../src/index.ts), [whatsapp-link.ts](../src/whatsapp-link.ts) |
| **SM-9** | Inbound Message Debouncing & Coalescing | Implicit | [message-debouncer.ts](../src/message-debouncer.ts), [index.ts](../src/index.ts) |
| **SM-10** | Programmatic Self-Triggering Hooks | Explicit (SQLite) + Implicit (Loopback HTTP & Timer) | [hook-engine.ts](../src/hook-engine.ts), [hooks-db.ts](../src/hooks-db.ts) |
| **SM-11** | Chat History Archive, Edit/Revoke Sync, & Media Recall | Explicit (SQLite + FTS5) | [chat-history-store.ts](../src/chat-history-store.ts), [chat-history-tool.ts](../src/chat-history-tool.ts), [index.ts](../src/index.ts) |
| **SM-12** | Encrypted Poll Lifecycle & Vote Tallying | Explicit (SQLite) + Implicit (Crypto) | [chat-history-store.ts](../src/chat-history-store.ts), [poll-results-tool.ts](../src/poll-results-tool.ts) |
| **SM-13** | Reaction Tracking, `ACK_REACTION`, & Reaction Shortcuts | Explicit (SQLite) + Implicit (Turn/Bookmark) | [chat-history-store.ts](../src/chat-history-store.ts), [index.ts](../src/index.ts), [react-tool.ts](../src/react-tool.ts) |
| **SM-14** | Session Media Storage & Keyframe Pruning | Implicit (Filesystem) | [media-manager.ts](../src/media-manager.ts), [index.ts](../src/index.ts) |
| **SM-15** | SQLite Auth State & Credential Self-Healing | Explicit (SQLite WAL + Backups) | [sqlite-auth-state.ts](../src/sqlite-auth-state.ts), [whatsapp-link.ts](../src/whatsapp-link.ts) |

---

## SM-1: WhatsApp Transport & Reconnect Lifecycle

### State Carrier
- `WhatsAppLink`: `socket`, `authStateHandle`, `isStopping`, `reconnectTimeout`, `retryCount`, `consecutive401Count`, `currentQrText`, `startGeneration`, `cachedWaVersion`, `sentMessageCache`
- Disk: `DATA_DIR/baileys-auth/auth.sqlite` (`journal_mode = WAL`, `synchronous = FULL`, `creds_backups`), `DATA_DIR/baileys-auth/backups/`

### States
`Stopped`, `Starting` (`start()` awaiting cached/fetched WA version & `createSqliteAuthState`), `Connecting`, `ShowingQR`, `Open`, `BackoffWait`, `Confirming401` (ambiguous first `401`, credentials preserved), `ArchivingAuth` (definitive logout or `consecutive401Count >= 2`).

### Invariants
1. **Single active socket:** At most one active `WASocket` emits handled lifecycle events (`this.socket === sock`).
2. **Shutdown finality:** Once `stop()` is called, no in-flight `start()`, `close` event, or reconnect timer may attach a socket or schedule another reconnect until an explicit `start()`, and `authStateHandle` is cleanly checkpointed and closed.
3. **Liveness under transient failure:** While `!isStopping`, any disconnect or failed reconnect `start()` must transition to `BackoffWait` / `Confirming401` / `Connecting` — never wedged at `socket === null && reconnectTimeout === null && !isStopping`.
4. **Auth preservation & confirmed logout boundary:** Ambiguous `401` errors retry once (`Confirming401`, 5s delay) with credentials preserved (`Open` resets `consecutive401Count = 0`). Credentials are archived to `backups/` and cleared if and only if logout is definitive (`device_removed` / `Intentional Logout`) or confirmed across consecutive `401` retries.

```mermaid
stateDiagram-v2
    [*] --> Stopped
    Stopped --> Starting : "start()"
    Starting --> Connecting : "makeWASocket + attachSocketEvents"
    Starting --> BackoffWait : "start() rejects while !isStopping"
    Starting --> Stopped : "stop() during await"
    Connecting --> ShowingQR : "connection.update qr"
    ShowingQR --> ShowingQR : "new qr (~20s)"
    ShowingQR --> Open : "connection === open"
    Connecting --> Open : "connection === open (snapshotCreds, consecutive401Count=0)"
    Open --> BackoffWait : "connection === close (not 401)"
    Connecting --> BackoffWait : "connection === close (not 401)"
    ShowingQR --> BackoffWait : "connection === close (not 401)"
    Open --> Confirming401 : "close (ambiguous 401, count < threshold)"
    Connecting --> Confirming401 : "close (ambiguous 401, count < threshold)"
    Open --> ArchivingAuth : "close (definitive 401 or count >= threshold)"
    Connecting --> ArchivingAuth : "close (definitive 401 or count >= threshold)"
    Confirming401 --> Starting : "5s retry timer fires (creds intact)"
    ArchivingAuth --> Starting : "archiveAndResetAuthDir() + scheduleReconnect(0)"
    BackoffWait --> Starting : "timer fires / backoff <= 0"
    Open --> Stopped : "stop()"
    Connecting --> Stopped : "stop()"
    ShowingQR --> Stopped : "stop()"
    BackoffWait --> Stopped : "stop()"
```

### Transition Table
| Current State | Event / Trigger | Guard | Next State | Side Effects |
|---|---|---|---|---|
| `Stopped` | `start()` | `isStopping = false` | `Starting` -> `Connecting` | Resolves cached/latest WA version, opens `auth.sqlite` (migrating legacy JSON if needed), creates & attaches `WASocket` |
| `Starting` | `stop()` | `isStopping` becomes `true` | `Stopped` | Cancels pending socket creation and closes `authStateHandle` on next checkpoint |
| `Connecting` | `connection.update (qr)` | `this.socket === sock` | `ShowingQR` | Renders QR ASCII, updates `currentQrText` |
| `Connecting` / `ShowingQR` | `connection.update (open)` | `this.socket === sock` | `Open` | `retryCount = 0`, `consecutive401Count = 0`, `currentQrText = null`, `snapshotCreds("connection_open")`, calls `onReady()` |
| `Open` / `Connecting` / `ShowingQR` | `connection.update (close)` | `!isStopping && this.socket === sock && statusCode !== 401` | `BackoffWait` | `retryCount++`, `scheduleReconnect(decision.backoffMs)` |
| `Open` / `Connecting` | `connection.update (close)` | `!isStopping && this.socket === sock && statusCode === 401 && !definitive && consecutive401Count < 2` | `Confirming401` -> `Starting` | Keeps auth intact, `retryCount++`, `scheduleReconnect(5000)` |
| `Open` / `Connecting` | `connection.update (close)` | `!isStopping && this.socket === sock && statusCode === 401 && (definitive \|\| consecutive401Count >= 2)` | `ArchivingAuth` -> `Starting` | Calls `archiveAndResetAuthDir()`, `retryCount = 0`, `consecutive401Count = 0`, `scheduleReconnect(0)` |
| `BackoffWait` / `Confirming401` | Reconnect timer fires | `!isStopping` | `Starting` | Calls `start()`; on rejection schedules retry via `scheduleReconnect` |
| Any active state | `stop()` | — | `Stopped` | `isStopping = true`, clears `reconnectTimeout`, closes HTTP server, detaches `socket`, closes `authStateHandle` |

---

## SM-2: Chat & Session Routing Lifecycle

### State Carrier
- SQLite (`DATA_DIR/registry.sqlite`): `sessions(id, chat_jid, status IN ('active', 'paused'), created_at, last_active_at)`
- `SessionGatekeeper` RAM: two-phase `chatLocks: Map<chatJid, Promise<GatekeeperLockedOutcome>>` (serializes registry state transitions while releasing before long-running `/compact`, `/stop`, `/think`, `/session`, `/ollama` callbacks)
- `AgentSessionManager` RAM: `liveSessions`, `sessionQueues`, `fallbackActiveSessions`, `sessionChatJids`, `pendingCreations`, `sessionEpochs`, monotonic `turnCancelEpochs`, `sessionThinkingLevels`
- Disk: `DATA_DIR/sessions/<uuid>/meta.json` (`chatJid`, `piSessionFile`, `thinkingLevel`)

### States
- **Per Session UUID:** `NonExistent`, `ActiveCold` (`active` in SQLite, not in `liveSessions`), `ActiveWarm` (`active` in SQLite, cached in `liveSessions` bound to `chatJid`), `Paused` (`paused` in SQLite, disposed from `liveSessions`).
- **Per Chat JID:** `Locked/Uninitialized` (0 `active` rows), `Unlocked/Active` (exactly 1 `active` row).

### Invariants
1. **One-Active-Per-Chat:** For any `chat_jid`, `COUNT(*) WHERE chat_jid = ? AND status = 'active'` is `0` or `1`.
2. **Chat-Binding Coherence:** If `liveSessions.get(S)` exists, its `send_file`/`send_message`/`send_poll`/`send_location`/`send_contact`/`react`/`group_info` JID, `chat_history` JID, system preamble, and `meta.json.chatJid` match `registry.findById(S).chatJid`.
3. **Paused Silence & Disposal:** Pausing `S` disposes `liveSessions.get(S)`, cancels `messageDebouncer`, clears `fallbackActiveSessions`, clears `ChatHistoryBuffer` for its chat, and bumps `sessionEpochs` so queued/in-flight turns cannot re-create `S`, flush progress bubbles, or emit outbound replies.
4. **Non-Blocking Control Plane & Thinking Coherence:** `SessionGatekeeper.chatLocks` only wraps fast registry/pause/resume decisions; `/stop`, `/deinit-session`, and `/steer` never block behind a queued `/compact`. Concurrent `/think` updates during cold `getOrCreateSession()` merge into `meta.json` and apply to the created session before activation.
5. **Single Instantiation:** Concurrent `getOrCreateSession(S, ...)` callers share one in-flight creation promise.

```mermaid
stateDiagram-v2
    [*] --> NonExistent
    NonExistent --> ActiveCold : "/init-session secret (no uuid)"
    ActiveCold --> ActiveWarm : "getOrCreateSession(S, chatJid)"
    ActiveWarm --> ActiveWarm : "deliverMessage / /session / /steer"
    ActiveWarm --> Paused : "/deinit-session or chat migration"
    ActiveCold --> Paused : "/deinit-session"
    Paused --> ActiveCold : "/init-session secret uuid"
    ActiveWarm --> ActiveCold : "disposeAll() or cross-chat resume"
```

### Transition Table
| Current State | Event / Trigger | Guard | Next State | Side Effects |
|---|---|---|---|---|
| `Locked` (`NonExistent`) | Non-init msg or wrong secret | `!activeSession` | `Locked` | `drop` (no reply, no read receipt, no typing) |
| `Locked` | `/init-session <secret>` | Valid secret, no UUID | `ActiveCold` | `createSession(uuid, chatJid)`, reply with UUID |
| `Locked` | `/init-session <secret> <uuid>` | Valid secret, UUID exists on disk | `ActiveCold` | Disposes prior chat binding if migrating; `resumeSession(uuid, chatJid)`, `catchUpSession(uuid)` |
| `ActiveCold` | `deliverMessage` / `/session` | `epoch` unchanged | `ActiveWarm` | Single-flight `sessionFactory`, binds `send_file`/`chat_history`/preamble to `chatJid` |
| `ActiveWarm` / `ActiveCold` | `/deinit-session` | Active session in chat | `Paused` | `pauseSession(id)`, `disposeSession(id)` (bumps epoch, clears fallback/timers), clears `ChatHistoryBuffer` |
| `ActiveWarm` / `ActiveCold` | `/think <level>` | Valid level (`off\|low\|medium\|high`) | Unchanged | Updates `sessionThinkingLevels`, live `session.setThinkingLevel`, and `meta.json` (preserved across cold `getOrCreateSession`) |
| `ActiveWarm` | `/init-session <secret> <S>` in `chatB` | `chatB !== chatA` | `ActiveCold` (`chatB`) | Disposes old `chatA` `AgentSession`, updates `registry` + `meta.json` to `chatB` |

---

## SM-3: Self-Managed Schedule & Engine Lifecycle

### State Carrier
- SQLite (`sessions/<uuid>/schedules.sqlite`): `schedules(id, kind, cron_expr, next_fire_at, last_fired_at, enabled)`
- `SchedulerEngine` RAM: `heap`, `timer`, `isRunning`, `isStopped`, `isTicking`, `needsRetick`, `inFlightKeys`

### States
- **Per Schedule:** `Armed` (`enabled = 1`, in heap), `Firing` (in `inFlightKeys`), `MissedPendingCatchUp` (`enabled = 1`, `next_fire_at <= now` while paused/offline), `CompletedOrCanceled` (`enabled = 0`).
- **Engine:** `Idle` (empty heap), `TimerArmed`, `Ticking`, `Stopped`.

### Invariants
1. **Single-Flight `tick()`:** At most one `tick()` executes at any instant (`isTicking`), and no schedule ID runs concurrently between `tick()` and `catchUpSession()` (`inFlightKeys`).
2. **Paused One-Shot Preservation:** A `kind = 'once'` schedule only transitions `enabled = 1 -> 0` when dispatched to an active session or explicitly canceled — never when skipped because its session is `paused`.
3. **Catch-Up Provenance:** Overdue one-shot schedules fired on `start()` or `catchUpSession()` include `(catch-up)` in their prompt.
4. **Stop Finality:** Once `stop()` runs, no in-flight `tick()` may push onto `heap` or re-arm `timer`.

```mermaid
stateDiagram-v2
    [*] --> Armed : "createSchedule() / loadSessionSchedules()"
    Armed --> Firing : "tick() due & session active"
    Armed --> MissedPendingCatchUp : "tick() due while session paused"
    MissedPendingCatchUp --> Firing : "catchUpSession() on resume"
    Firing --> CompletedOrCanceled : "kind=once -> enabled=0"
    Firing --> Armed : "kind=recurring -> next future fire"
    Armed --> CompletedOrCanceled : "cancelSchedule()"
    MissedPendingCatchUp --> CompletedOrCanceled : "cancelSchedule()"
```

### Transition Table
| Current State | Event / Trigger | Guard | Next State | Side Effects |
|---|---|---|---|---|
| `Idle` / `TimerArmed` | `createSchedule` | Not stopped; `< maxSchedules` | `TimerArmed` | Inserts SQLite row (`enabled=1`), pushes heap, `armTimer()` |
| `Armed` (`once`) | `tick()` due | `session.status === 'active'` | `CompletedOrCanceled` | Marks `enabled=0` before awaiting `onFire(...)` |
| `Armed` (`once`) | `tick()` due | `session.status !== 'active'` | `MissedPendingCatchUp` | Skips `onFire`, keeps `enabled=1` in SQLite |
| `Armed` (`recurring`) | `tick()` due | Valid `cronExpr` | `Armed` | Updates `next_fire_at` to next future occurrence, dispatches `onFire` if active |
| `MissedPendingCatchUp` | `catchUpSession(id)` or `start()` | `session.status === 'active'` & not in `inFlightKeys` | `CompletedOrCanceled` (`once`) / `Armed` (`recurring`) | Marks fired, dispatches `(catch-up)` prompt for `once` |
| `Ticking` | `stop()` | — | `Stopped` | `isStopped = true`, clears `timer` and `heap`; in-flight `tick()` skips re-arm |

---

## SM-4: Turn Execution, Model Fallback, `/stop`, Steering, & Progress Bubble

### State Carrier
- `AgentSessionManager` RAM: `sessionQueues`, `fallbackActiveSessions`, `lastTurnTimestampBySession`, `sessionEpochs`, monotonic `turnCancelEpochs`, `activeProgressMessageIds`, `activeTurnSentTexts`, `recentMessageKeysByChat`
- Per-turn locals in `_executeDeliverMessage`: `turnsCount`, `startTime`, `progressSteps`, `progressKey`, `turnFinished`, `progressFlushChain`, `heartbeat`, `isStale()`

### States
- **Turn:** `Idle` -> `Queued` -> `ExecutingTurn` -> `Settling` -> `Idle` (or `Aborted` via `/stop` / `/deinit-session`)
- **Model:** `PrimaryActive` <-> `FallbackActive`
- **Progress Bubble:** `SilentDebounce` -> `CreatingBubble` -> `EditingInPlace` -> `CompletedBubble` (`✅ Completed` or `⏹️ Stopped`)

### Invariants
1. **FIFO Per Session:** At most one turn (or queued compaction) executes per `sessionId` at any time.
2. **Stale-Epoch & Cancel Fencing:** Every flush (`flushProgress`), heartbeat, fallback transition, final reply chunk, and queued compaction checks `isStale()` (`sessionEpochs` or `turnCancelEpochs` mismatch). `/stop` (`stopSession`) bumps monotonic `turnCancelEpochs`, calls `clearQueue()` + `abort()`, cancels queued `/compact` and idle `runCompaction()`, skips fallback retries, and keeps the session `active`.
3. **Single Progress Bubble & Non-Stranding Finalization:** At most one `"⏳ Working..."` message is sent per turn; `flushProgress()` never emits a new bubble once `turnFinished || isStale()`; `finally` awaits `progressFlushChain` and edits any sent bubble to `"⏹️ _Stopped_"` when stopped/paused (`isStale()`) or `"✅ _Completed ..._"` when finished cleanly.
4. **Decoupled Read Receipts & `ACK_REACTION`:** `markAsRead` suppression under `READ_ALL_MESSAGES=true` is controlled explicitly via `deliveryOptions.skipMarkAsRead`, keeping `messageKey` intact so `ACK_REACTION` (set before prompt, cleared in `finally`) and `recentMessageKeysByChat` still operate reliably.
5. **Synchronous Steer Guard:** `steerSession` calls `session.steer(text)` synchronously while `session.isStreaming` is `true` before any async `markAsRead` yield.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Queued : "deliverMessage()"
    Queued --> ExecutingTurn : "prior turn settles and epochs valid"
    Queued --> Idle : "epoch or turnCancelEpoch bumped"
    ExecutingTurn --> ExecutingTurn : "primary fails (not stopped) -> setModel(fallback) + retry"
    ExecutingTurn --> Settling : "prompt resolves/throws or /stop aborts"
    Settling --> Idle : "await progressFlushChain -> edit ✅ or ⏹️ -> clear ACK -> presence paused"
```

---

## SM-5: 3-Tier Idle & Manual (`/compact`) Compaction

- **Files:** [compaction-coordinator.ts](../src/compaction-coordinator.ts), [agent-session-manager.ts](../src/agent-session-manager.ts)
- **State Carrier:** `timers: Map<sessionId, Timeout>`, `sessionTokens: Map<sessionId, number>`, plus `sessionQueues`, `sessionEpochs`, and `turnCancelEpochs` in `AgentSessionManager`.
- **States:** `BelowThreshold` (`tokens < softLimitTokens`), `IdleCountdown` (`tokens >= softLimitTokens`, timer armed), `Compacting` (queued onto `sessionQueues` via idle `runCompaction` or manual `compactSessionNow`), `Disposed`.
- **Invariants:** `recordTurnTokens(id, n)` cancels any prior timer and arms a new `idleMinutes` timer iff `n >= softLimitTokens`. Both `deliverMessage` and `compactSessionNow` cancel any active idle timer. Both `runCompaction` and `compactSessionNow` capture `(enqueueEpoch, cancelEpoch)` before awaiting `previous` so `/stop` or `/deinit-session` cancels queued compaction safely, and both refresh `CompactionCoordinator.recordTurnTokens` with post-compaction token usage. `/compact` releases `SessionGatekeeper.chatLocks` immediately after resolving `sessionId` so subsequent `/stop` or `/deinit-session` commands cannot deadlock behind it.

---

## SM-6: Outbound Echo Suppression

- **Files:** [echo-tracker.ts](../src/echo-tracker.ts)
- **State Carrier:** `ids: Set<string>`, `timers: Map<string, NodeJS.Timeout>` (post-fix)
- **States:** `Untracked` -> `TrackedTTL` -> `Expired`.
- **Invariant:** Re-tracking an existing `id` resets its TTL timer rather than leaving an earlier timer to prematurely delete `id`; `clear()` cancels all pending timers.

---

## SM-7: Ambient Group Chatter Buffer

- **Files:** [chat-history-buffer.ts](../src/chat-history-buffer.ts), [index.ts](../src/index.ts)
- **State Carrier:** `buffers: Map<chatJid, AmbientChatMessage[]>` (max 15)
- **States:** `Empty` -> `Accumulating (1..15)` -> `Empty` (via `flushFormattedContext` on addressed `forward` or `clear` on `/deinit-session`).

---

## SM-8: Group Metadata Cache

- **Files:** [index.ts](../src/index.ts#L432-L445), [whatsapp-link.ts](../src/whatsapp-link.ts#L311-L325)
- **State Carrier:** `groupMetadataCache: Map<chatJid, GroupMetadataCacheEntry>` (5-minute TTL)
- **States:** `Cold` -> `Fresh` (`expiresAt > now`) -> `Expired` (`expiresAt <= now`) / `Invalidated` (deleted via `onGroupUpdate` on `group-participants.update` / `groups.update`).

---

## SM-9: Inbound Message Debouncing & Coalescing

### State Carrier
- `MessageDebouncer`: `batches: Map<sessionId, PendingBatch>` where each `PendingBatch` stores `{ sessionId, chatJid, startedAt, lastActivityAt, items: SlotItem[], timer }` and each `SlotItem` transitions across `"pending" -> "ready" | "aborted"`.

### States
`Idle` (no entry for `sessionId`), `AwaitingMediaSlots` (at least one `pending` reserved slot; timer paused until media downloads resolve or abort), `DebounceWindowArmed` (all slots settled with at least one `ready` item; timer set for `min(lastActivityAt + debounceMs, startedAt + maxWaitMs) - now`), `Flushing` (batch removed from `batches`; coalesced prompt, images, and `messageKeys` dispatched to `deliverMessage`).

### Invariants
1. **Arrival-order slot reservation:** Slots are appended to `batch.items` via `reserve()` **before** awaiting async media downloads so earlier messages cannot be overtaken or excluded by later text messages.
2. **No premature flush:** No timer fires while any slot in `batch.items` remains `"pending"`.
3. **Bounded wait ceiling:** Continuous bursts cannot starve indefinitely; `delay` is capped at `startedAt + maxWaitMs`.
4. **Pause / migration / shutdown finality:** `cancelSession()`, `cancelByChatJid()`, `/deinit-session`, and `cancelAll()` clear timers and drop pending batches so cancelled messages never trigger agent execution or mark-as-read calls.
5. **Idle `/steer` ordering:** If a batch is waiting in the debounce window while the session is not streaming (`!isSessionStreaming`), `/steer` is enqueued after existing batch items rather than bypassing the buffer.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> AwaitingMediaSlots : "reserve() / download starts"
    Idle --> DebounceWindowArmed : "enqueue() or immediate commit()"
    AwaitingMediaSlots --> AwaitingMediaSlots : "another reserve() or commit() while pending > 0"
    AwaitingMediaSlots --> DebounceWindowArmed : "last pending slot commits or aborts with >=1 ready item"
    AwaitingMediaSlots --> Idle : "all slots abort() or cancel*()"
    DebounceWindowArmed --> DebounceWindowArmed : "enqueue() / commit() slides timer (<= maxWaitMs)"
    DebounceWindowArmed --> AwaitingMediaSlots : "new reserve() while media downloads"
    DebounceWindowArmed --> Idle : "cancelSession() / cancelByChatJid() / cancelAll()"
    DebounceWindowArmed --> Flushing : "timer fires -> delete batch -> onFlush()"
    Flushing --> Idle : "deliverMessage dispatched"
```

### Transition Table
| Current State | Event / Trigger | Guard | Next State | Side Effects |
|---|---|---|---|---|
| `Idle` | `reserve(sessionId, chatJid)` | `MESSAGE_DEBOUNCE_ENABLED` & `ms > 0` | `AwaitingMediaSlots` | Creates `PendingBatch`, appends `"pending"` slot, records `startedAt` |
| `AwaitingMediaSlots` | `slot.commit(payload)` | Pending slots remain `> 0` | `AwaitingMediaSlots` | Marks slot `"ready"`, updates `lastActivityAt` |
| `AwaitingMediaSlots` | `slot.commit(payload)` | Zero `"pending"` slots remain | `DebounceWindowArmed` | Arms timer for `min(debounceMs, remainingMaxWait)` |
| `AwaitingMediaSlots` | `slot.abort()` | All slots are `"aborted"` | `Idle` | Clears batch from `batches` |
| `DebounceWindowArmed` | New message `reserve()` | Same `chatJid` | `AwaitingMediaSlots` | Clears timer, appends `"pending"` slot |
| `DebounceWindowArmed` | New message `enqueue()` | Same `chatJid` | `DebounceWindowArmed` | Appends `"ready"` slot, re-arms sliding timer (`<= maxWaitMs`) |
| `DebounceWindowArmed` | Chat migrated (`chatJid` changed) | New `chatJid !== batch.chatJid` | Reset -> new batch | Cancels stale batch before creating new batch |
| `AwaitingMediaSlots` / `DebounceWindowArmed` | `/deinit-session` / `cancel*()` | — | `Idle` | Clears timer, deletes batch |
| `DebounceWindowArmed` | Debounce / `maxWaitMs` timer fires | Zero `"pending"` slots | `Flushing` -> `Idle` | Removes batch, invokes `onFlush(combinedPrompt, images, messageKeys)` |

---

## SM-10: Programmatic Self-Triggering Hooks (`HookEngine`)

### State Carrier
- SQLite (`DATA_DIR/sessions/<uuid>/hooks.sqlite`):
  - `hooks(id, label, mode IN ('once','persistent'), prompt, created_at, expires_at, last_fired_at, cooldown_seconds, max_fires, fire_count, notify_on_timeout, status IN ('active','consumed','cancelled','expired'))`
  - `pending_hook_events(id, hook_id, reason IN ('triggered','timeout'), prompt_text, created_at, delivered_at)`
- `HookEngine` RAM: `tokenIndex`, `inFlightTriggers`, `expiryTimer`, loopback `http.Server` (`127.0.0.1`), `isStopped`, `isSweeping`, `needsResweep`.

### States
- **Per Hook Token:** `Active`, `Consumed` (`once` first fire or `persistent` `fire_count >= max_fires`), `Cancelled`, `Expired`.
- **Per Paused-Session Event:** `PendingCatchUp` (`delivered_at IS NULL`) -> `Delivered`.

### Invariants
1. **Session isolation:** Hook tokens resolve dynamically via `tokenIndex -> sessionId -> registry.findById(sessionId)` so cross-chat migrations automatically route triggers to the live chat.
2. **Once mutual exclusion:** Concurrent HTTP `POST` requests against the same token are serialized via `inFlightTriggers` and atomic SQLite `recordFire` (`WHERE status = 'active'`); a `once` hook fires at most once (`202` -> `410`/`409`).
3. **Cooldown & quota guardrails:** `persistent` hooks reject premature triggers with `429 Retry-After` when `now - lastFiredAt < cooldownSeconds * 1000`; active hooks per session are bounded by `MAX_HOOKS_PER_SESSION`.
4. **Paused silence & atomic catch-up:** Triggers or dead-man timeouts arriving while a session is `paused` enqueue into `pending_hook_events` and deliver with `(catch-up)` upon `catchUpSession()` after `/init-session` resume. Each pending event is atomically claimed via `claimEventDelivered(event.id, ...)` (`WHERE delivered_at IS NULL`) immediately before `await onFire(...)`, ensuring a pause or stop mid-catch-up preserves all subsequent undelivered events cleanly without duplicate delivery.
5. **Shutdown finality:** `stop()` sets `isStopped = true`, clears `expiryTimer` (clamped <= `2^31 - 1` ms), closes the loopback server, and prevents post-stop timeout dispatches.

```mermaid
stateDiagram-v2
    [*] --> Active : "createHook()"
    Active --> Consumed : "POST /hooks/<token> (mode === 'once' or fire_count >= max_fires)"
    Active --> Active : "POST /hooks/<token> (mode === 'persistent', fire_count < max_fires)"
    Active --> Cancelled : "cancelHook()"
    Active --> Expired : "sweepExpired() -> expires_at <= now (fires timeout if notify_on_timeout && fire_count === 0)"
```

### Transition Table
| Current State | Event / Trigger | Guard | Next State | Side Effects |
|---|---|---|---|---|
| `Idle` | `createHook(sessionId, ...)` | Active count `< maxHooksPerSession`, valid TTL/cooldown | `Active` | Generates `hk_*` token, writes SQLite, updates `tokenIndex`, arms `expiryTimer` |
| `Active` | `POST /hooks/<token>` | Not in-flight, not expired, outside cooldown | `Consumed` or `Active` | Records fire atomically; if session `active` fires `onFire`, else enqueues `pending_hook_events` |
| `Active` | `POST /hooks/<token>` (`persistent`) | Elapsed `< cooldownSeconds` | `Active` | Responds `429 Too Many Requests` + `Retry-After` |
| `Active` | `cancelHook(sessionId, hookId)` | `status === 'active'` | `Cancelled` | Removes from `tokenIndex`, updates `expiryTimer` |
| `Active` | `sweepExpired()` (`expires_at <= now`) | `!isStopped` | `Expired` | Marks `expired`; if `notify_on_timeout && fire_count === 0`, fires or queues timeout alert |
| `Consumed` / `Cancelled` / `Expired` | `POST /hooks/<token>` | — | Unchanged | Responds `410 Gone` |

---

## SM-11: Chat History Archive, Edit/Revoke Sync, & Media Recall (`ChatHistoryStore`)

### State Carrier
- SQLite + FTS5 (`DATA_DIR/wa-history.sqlite`): `chat_messages(chat_jid, message_id, text, quoted_text, media_path, is_deleted, edited_at_ms, timestamp_ms, raw_key_json)`, `chat_messages_fts` (synced via `AFTER INSERT`/`DELETE`/`UPDATE` triggers).

### States
`Absent` -> `Stored` (`is_deleted = 0`, `edited_at_ms IS NULL`) -> `MediaAttached` (`media_path IS NOT NULL`, `is_deleted = 0`) / `Edited` (`edited_at_ms IS NOT NULL`, `is_deleted = 0`) -> `Revoked` (`is_deleted = 1`, `text = '[Message deleted]'`, `media_path = NULL`, `quoted_text = NULL`).

### Invariants
1. **Strict per-chat isolation:** Every query (`searchMessages`, `rangeMessages`, `aroundMessage`, `getMessageById`, `getArchiveBounds`) scopes strictly by `chat_jid = ?`.
2. **Revoke finality (no sync/retry resurrection):** Once `is_deleted = 1`, neither `upsertStmt` (retries, `messaging-history.set`, or `backfill`), `applyMessageEdit`, nor `attachMediaPath` may overwrite `[Message deleted]`, restore FTS5 tokens, or re-attach `media_path`.
3. **Edit monotonicity & sync preservation:** Re-ingesting a longer original body never overwrites an `Edited` row (`edited_at_ms IS NOT NULL`), and out-of-order edits only apply when `edited_at_ms IS NULL OR edited_at_ms <= excluded`.
4. **Order-independent batch ingestion:** `ingestRawMessages` executes a single SQLite transaction in two passes — base messages & `poll_metadata` first, then protocol mutations (`REVOKE`, `MESSAGE_EDIT`), `pollUpdateMessage`, and `reactionMessage` — so newest-first history-sync batches converge deterministically.

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Stored : "ingestRawMessages() pass 1 (upsertStmt)"
    Stored --> MediaAttached : "attachMediaPath() while is_deleted=0"
    Stored --> Edited : "MESSAGE_EDIT with ts >= edited_at_ms"
    Edited --> Edited : "newer MESSAGE_EDIT (ts >= edited_at_ms)"
    MediaAttached --> Edited : "MESSAGE_EDIT (preserves media_path)"
    Stored --> Revoked : "REVOKE / stubType=REVOKE -> is_deleted=1"
    MediaAttached --> Revoked : "REVOKE -> clears media_path & FTS"
    Edited --> Revoked : "REVOKE -> is_deleted=1"
    Revoked --> Revoked : "upsert / edit / attachMedia blocked"
```

### Transition Table
| Current State | Event / Trigger | Guard | Next State | Side Effects |
|---|---|---|---|---|
| `Absent` | Base message ingested | Valid `messageId` & text | `Stored` | Inserts `chat_messages` & FTS5 row |
| `Stored` | Re-sync / retry `upsertStmt` | `is_deleted = 0 && edited_at_ms IS NULL && len(new) > len(old)` | `Stored` | Updates `text` with richer extraction (else keeps existing) |
| `Stored` / `Edited` | `attachMediaPath()` | `is_deleted = 0` | `MediaAttached` | Sets `media_path` for historical `chat_history` recall |
| `Stored` / `Edited` | `MESSAGE_EDIT` | `is_deleted = 0 && (edited_at_ms IS NULL \|\| ts >= edited_at_ms)` | `Edited` | Updates `text`, `edited_at_ms`, and `chat_messages_fts` |
| `Stored` / `MediaAttached` / `Edited` | `REVOKE` (`protocolMessage` or `WAMessageStubType.REVOKE`) | Matching `(chat_jid, message_id)` | `Revoked` | Sets `text='[Message deleted]'`, clears `quoted_text` & `media_path`, sets `is_deleted=1`, refreshes FTS5 |

---

## SM-12: Encrypted Poll Lifecycle & Vote Tallying

### State Carrier
- SQLite (`wa-history.sqlite`): `poll_metadata(chat_jid, poll_message_id, creator_jid, question, options_json, selectable_count, enc_key_b64, created_at_ms)`, `poll_votes(chat_jid, poll_message_id, voter_jid, voter_name, selected_options_json, updated_at_ms)`

### States
- **Poll Metadata:** `Unknown` -> `MetadataRegistered` (`enc_key_b64` present for AES-256-GCM decryption).
- **Per Voter:** `NoVote` -> `Voted` (`selected_options_json` non-empty array) <-> `UnvotedTombstone` (`selected_options_json = '[]'`).

### Invariants
1. **Creation-before-vote within batch:** Two-pass `ingestRawMessages` persists `poll_metadata` (including outbound `onPollCreated` or inbound `pollCreationMessage*`) before decrypting any `pollUpdateMessage` in the same batch.
2. **Last-Write-Wins (LWW) monotonicity with unvote tombstones:** Both votes (`selectedOptions.length > 0`) and unvotes (`selectedOptions.length === 0`, stored as `'[]'`) write `updated_at_ms` under `WHERE excluded.updated_at_ms >= poll_votes.updated_at_ms`, preventing older synced votes from resurrecting cleared votes or clobbering newer selections.

```mermaid
stateDiagram-v2
    [*] --> NoVote
    NoVote --> Voted : "decryptPollVote() with >=1 option"
    Voted --> Voted : "recordPollVote(ts >= updated_at_ms)"
    Voted --> UnvotedTombstone : "recordPollVote([], ts >= updated_at_ms)"
    UnvotedTombstone --> Voted : "recordPollVote(opts, ts >= updated_at_ms)"
```

---

## SM-13: Reaction Tracking, `ACK_REACTION`, & Reaction Shortcuts

### State Carrier
- SQLite (`wa-history.sqlite`): `message_reactions(chat_jid, message_id, reactor_jid, emoji, updated_at_ms)`
- Session storage (`DATA_DIR/sessions/<uuid>/storage.sqlite`): `bookmarks(message_id, created_at, sender, body, media_path)`
- `AgentSessionManager`: `activeProgressMessageIds`, `recentMessageKeysByChat`

### States
- **Stored Reaction:** `Unreacted` -> `Reacted` (`emoji != ''`) <-> `ClearedTombstone` (`emoji = ''`, hidden from `getReactionsSummary`).
- **Ephemeral `ACK_REACTION`:** `Idle` -> `AckApplied` (on inbound `ackTargetKey` if configured) -> `AckCleared` (in `finally` block regardless of success, error, or `/stop`).
- **Reaction Shortcut:** Ignored if session paused/uninitialized -> `StopTurn` (`❌`/`🛑` on active progress bubble), `Bookmark` (`📌` -> SQLite `bookmarks` + `✅` ack), `RetryTurn` (`🔁` on non-deleted user message -> `deliverMessage` with `skipMarkAsRead: true`).

### Invariants
1. **LWW monotonicity & tombstone hiding:** `recordReaction` uses `WHERE excluded.updated_at_ms >= message_reactions.updated_at_ms` for both non-empty reactions and `emoji = ''` tombstones; `getReactionsSummary` filters `AND emoji != ''`.
2. **`ACK_REACTION` guaranteed cleanup & independence:** Applied when `ackReaction` and `ackTargetKey` exist (even when `READ_ALL_MESSAGES=true`) and always cleared in `finally`.

---

## SM-14: Session Media Storage & Keyframe Pruning (`MediaManager`)

### State Carrier
- Disk: `DATA_DIR/sessions/<uuid>/media/<safeId>.<ext>` (images/docs/videos) and `<safeId>-frames/frame-XX.jpg` (ffmpeg-extracted keyframes).

### States
`Downloading` -> `Validated` (within `maxBytes` / `maxVideoBytes`) -> `Stored` -> (`ExtractingFrames` for video -> `FramesCached`) -> `Pruned` (when total regular files exceed `maxMediaPerSession`).

### Invariants
1. **Atomic limit enforcement:** Oversized buffers reject before writing to disk; failed or zero-frame `extractVideoFramesWithFfmpeg` runs remove empty `outDir`.
2. **No orphaned frame directories:** `pruneMedia` tolerates concurrent `ENOENT` stats, deletes both evicted media files beyond `maxMediaPerSession` and their companion `<stem>-frames/` directories, and sweeps any orphaned `*-frames/` directory whose parent media file is absent.

---

## SM-15: SQLite Auth State & Credential Self-Healing

### State Carrier
- SQLite (`DATA_DIR/baileys-auth/auth.sqlite`, `journal_mode = WAL`, `synchronous = FULL`): `auth_creds(id = 1)`, `auth_keys(category, key_id)`, `creds_backups(id, data, reason, created_at)`, `auth_meta`
- Disk backups: `DATA_DIR/baileys-auth/backups/auth-<reason>-<stamp>.sqlite` (bounded by `maxBackups`)

### States
`Uninitialized` -> `LegacyMigrating` (one-time reversible import from `creds.json` + Signal key JSON files if `auth_creds` absent) -> `PrimaryHealthy` (loaded from `auth_creds`) / `SelfHealingFromBackup` (loaded from newest valid `creds_backups` row if primary corrupt) / `FreshInitCreds` (`initAuthCreds()`) -> `Checkpointed` (`snapshotCreds("connection_open")`) -> `ArchivedReset` (on confirmed 401 logout: WAL truncate, `.sqlite` copy to `backups/`, table wipe, fresh `initAuthCreds()`).

### Invariants
1. **Write atomicity:** Both `saveCreds` (`writeCredsAtomic`) and Signal `keys.set` serialize all payloads before opening `tx.immediate()` transactions so partial serialization errors never land in SQLite.
2. **Self-healing recovery:** Primary `auth_creds` corruption falls back cleanly across verified `creds_backups` snapshots without forcing an accidental logout/re-pair.
3. **Closed handle guard:** After `close()`, `saveCreds`, `snapshotCreds`, `keys.get`, `keys.set`, and `keys.clear` become safe no-ops without throwing on a closed DB handle.

---

## Prioritized Confirmed Defects & Issue Tracker

### Issue 1 (P0): `SchedulerEngine` Drops Paused One-Shot Reminders, Allows Concurrent `tick()`, & Resurrects After `stop()`
- **Defect 1.1 — Silent permanent loss of paused one-shot schedules:**
  - *Evidence:* [scheduler-engine.ts:316-335](../src/scheduler-engine.ts#L316-L335)
  - *Reachability:* A `once` schedule is created, then `/deinit-session` pauses the session. When `nextFireAt` arrives, `tick()` sets `isActive = false`, skips `onFire`, and unconditionally executed `db.markFired(sched.id, ..., null)`, setting `enabled = 0`. Subsequent `catchUpSession()` on resume read only `enabled = 1` rows and never fired the missed task.
  - *Status:* **Fixed** — paused `once` schedules keep `enabled = 1` in SQLite; verified in [scheduler-state-machine.regression.test.ts](../tests/regressions/scheduler-state-machine.regression.test.ts).
- **Defect 1.2 — `tick()` re-entrancy & `catchUpSession()` duplicate firing:**
  - *Evidence:* [scheduler-engine.ts:284-360](../src/scheduler-engine.ts#L284-L360), [230-282](../src/scheduler-engine.ts#L230-L282)
  - *Reachability:* `tick()` cleared `this.timer = null` and `await`ed `this.onFire(...)` before calling `db.markFired`. Calls to `armTimer()` during `await onFire` launched concurrent `tick()` loops, while `catchUpSession()` saw `enabled = 1` in SQLite and fired the in-flight job twice.
  - *Status:* **Fixed** — serialized `tick()` via `isTicking`/`needsRetick`, added `inFlightKeys` deduplication across `tick()` and `catchUpSession()`, and committed `db.markFired` before `await onFire(...)`; verified in [scheduler-state-machine.regression.test.ts](../tests/regressions/scheduler-state-machine.regression.test.ts).
- **Defect 1.3 — Post-`stop()` timer resurrection & missing `(catch-up)` tag on startup:**
  - *Evidence:* [scheduler-engine.ts:100-125, 320, 344-369](../src/scheduler-engine.ts#L100-L125)
  - *Reachability:* Calling `stop()` while `tick()` awaited `onFire()` was undone when `tick()` resumed and pushed recurring jobs onto `heap` and called `armTimer()`. Overdue one-shot jobs loaded by `loadSessionSchedules()` fired via `tick()` without `(catch-up)` in the prompt.
  - *Status:* **Fixed** — gated `heap`/`armTimer()`/`tick()` on `isStopped` and tagged overdue `loadSessionSchedules()` one-shots with `catchUp: true`; verified in [scheduler-state-machine.regression.test.ts](../tests/regressions/scheduler-state-machine.regression.test.ts).

### Issue 2 (P0): Session Lifecycle Split-Brain, Duplicate Active Sessions, Post-Pause Resurrection, & Double Creation
- **Defect 2.1 — Cross-chat migration split-brain & isolation breach:**
  - *Evidence:* [session-gatekeeper.ts:89-106](../src/session-gatekeeper.ts#L89-L106), [agent-session-manager.ts:243-246, 296-308](../src/agent-session-manager.ts#L243-L246)
  - *Reachability:* Resuming an already-warm session `S1` from `chatA` into `chatB` via `/init-session <secret> <S1>` updated `registry.sqlite` to `chatB`, while `getOrCreateSession` returned the cached `liveSessions.get(S1)` whose `send_file`, `chat_history`, system preamble, and `meta.json` remained bound to `chatA`.
  - *Status:* **Fixed** — `SessionGatekeeper` disposes active sessions when migrating chats, and `AgentSessionManager` tracks `sessionChatJids` and updates `meta.json.chatJid`; verified in [session-lifecycle-state-machine.regression.test.ts](../tests/regressions/session-lifecycle-state-machine.regression.test.ts).
- **Defect 2.2 — Shadowed duplicate `active` sessions per `chat_jid`:**
  - *Evidence:* [session-gatekeeper.ts:60-106](../src/session-gatekeeper.ts#L60-L106), [session-registry.ts:20-48, 81-94](../src/session-registry.ts#L20-L48)
  - *Reachability:* Two concurrent `/init-session` commands interleaved across `await this.sessionExistsOnDisk(providedUuid)` and inserted/resumed two `status = 'active'` rows for one `chat_jid`. `/deinit-session` paused only `LIMIT 1`, leaving the shadowed session active.
  - *Status:* **Fixed** — serialized `SessionGatekeeper.handleMessage` per `chatJid`, wrapped `SessionRegistry.createSession`/`resumeSession` in transactions pausing prior active rows for `chat_jid`, and added partial unique index `idx_sessions_one_active_per_chat`; verified in [session-lifecycle-state-machine.regression.test.ts](../tests/regressions/session-lifecycle-state-machine.regression.test.ts).
- **Defect 2.3 — Post-pause queued turn resurrection, stale `fallbackActiveSessions`, & stale ambient buffer:**
  - *Evidence:* [agent-session-manager.ts:398-415, 486, 555, 668, 718-729](../src/agent-session-manager.ts#L718-L729), [index.ts:159-165](../src/index.ts#L159-L165)
  - *Reachability:* A turn queued in `sessionQueues` before `/deinit-session` ran after `disposeSession()`, called `getOrCreateSession()`, and replied into a paused chat. Meanwhile `disposeSession()` left `sessionId` in `fallbackActiveSessions`, breaking fallback retry on immediate resume, `/session` displayed `this.model` instead of the active fallback model, `runCompaction` ignored pause epochs and didn't refresh `CompactionCoordinator` token counts, and `/deinit-session` left group chatter in `ChatHistoryBuffer`.
  - *Status:* **Fixed** — added `sessionEpochs` fencing across `deliverMessage`/`_executeDeliverMessage`/`getOrCreateSession`/`runCompaction`, cleared `fallbackActiveSessions`/`sessionChatJids` in `disposeSession`/`disposeAll`, refreshed `CompactionCoordinator` post-compaction, displayed active fallback model in `getSessionStatusSummary`, and cleared `chatHistoryBuffer` on pause in `src/index.ts`; verified in [session-lifecycle-state-machine.regression.test.ts](../tests/regressions/session-lifecycle-state-machine.regression.test.ts).
- **Defect 2.4 — Concurrent `getOrCreateSession` double-instantiation:**
  - *Evidence:* [agent-session-manager.ts:237-386, 486, 655](../src/agent-session-manager.ts#L237-L246)
  - *Reachability:* Calling `/session` (`getSessionStatusSummary`, unqueued) concurrently with `deliverMessage` on an `ActiveCold` session invoked `sessionFactory` twice for the same `.jsonl` file.
  - *Status:* **Fixed** — deduplicated concurrent initialization via `pendingCreations`; verified in [session-lifecycle-state-machine.regression.test.ts](../tests/regressions/session-lifecycle-state-machine.regression.test.ts).

### Issue 3 (P1): `WhatsAppLink` Reconnect Deadlock, `stop()`/`start()` Race, & `EchoTracker` Timer Collision
- **Defect 3.1 — Permanent reconnect deadlock when `start()` fails during retry:**
  - *Evidence:* [whatsapp-link.ts:328-349](../src/whatsapp-link.ts#L328-L349)
  - *Reachability:* When `scheduleReconnect` invoked `this.start().catch(...)`, a rejection in `useMultiFileAuthState` / `makeWASocket` was swallowed without scheduling another retry, leaving `socket === null && reconnectTimeout === null && !isStopping`.
  - *Status:* **Fixed** — `scheduleReconnect` catches `start()` rejections, increments `retryCount`, and schedules the next retry via `getDisconnectAction`; verified in [whatsapp-link-state-machine.regression.test.ts](../tests/regressions/whatsapp-link-state-machine.regression.test.ts).
- **Defect 3.2 — `stop()` vs `start()` zombie socket & unfenced stale socket events:**
  - *Evidence:* [whatsapp-link.ts:177-264, 510-535](../src/whatsapp-link.ts#L177-L203)
  - *Reachability:* `stop()` called while `start()` awaited `fetchLatestBaileysVersion` / `useMultiFileAuthState` let `start()` attach a live `WASocket` after `stop()` returned; `connection.update` also processed late `close` events from superseded sockets. In `EchoTracker` ([echo-tracker.ts:9-24](../src/echo-tracker.ts#L9-L24)), re-tracking an ID did not cancel the earlier timer.
  - *Status:* **Fixed** — added `startGeneration` + `isStopping` checkpoints across `start()`, detached superseded sockets in `start()`/`attachSocketEvents()`/`stop()`, fenced `creds.update`/`connection.update`/`messages.upsert` on `this.socket === sock`, and tracked/cleared per-ID timers in `EchoTracker`; verified in [whatsapp-link-state-machine.regression.test.ts](../tests/regressions/whatsapp-link-state-machine.regression.test.ts).

### Issue 4 (P2): Progress Bubble Race & `/steer` TOCTOU Window
- **Defect 4.1 — Concurrent `flushProgress()` duplicate bubbles & `finally` race:**
  - *Evidence:* [agent-session-manager.ts:459-481, 521, 590-601](../src/agent-session-manager.ts#L459-L481)
  - *Reachability:* `heartbeat` and `message_end` called `flushProgress()` concurrently while `waLink.sendMessage` was awaiting, producing duplicate `"⏳ Working..."` bubbles or stranding `"⏳ Working..."` after the final reply when `finally` saw `progressKey === undefined`.
  - *Status:* **Fixed** — serialized `flushProgress()` onto `progressFlushChain`, guarded late bubble creation with `turnFinished`, and awaited `progressFlushChain` + `finalizeProgressBubble()` before final reply dispatch and in `finally`; verified in [turn-progress-steer.regression.test.ts](../tests/regressions/turn-progress-steer.regression.test.ts).
- **Defect 4.2 — `/steer` TOCTOU race across `await markAsRead`:**
  - *Evidence:* [agent-session-manager.ts:643-650](../src/agent-session-manager.ts#L643-L650)
  - *Reachability:* `steerSession` checked `session.isStreaming` and then awaited `waLink.markAsRead(messageKey)` before calling `session.steer(text)`. If the active turn finished during `markAsRead`, `steer()` ran on an idle session instead of falling back to `deliverMessage`.
  - *Status:* **Fixed** — `steerSession` invokes `session.steer(text)` synchronously while `isStreaming` is `true` before awaiting `markAsRead`; verified in [turn-progress-steer.regression.test.ts](../tests/regressions/turn-progress-steer.regression.test.ts).

---

### Issue 5 (P0): `ChatHistoryStore` Revoked/Edited Sync Resurrection, Reverse-Ordered Batch Loss, & Out-of-Order Poll/Reaction State Regression
- **Defect 5.1 — Deleted/edited message resurrection & late media attachment on revoked rows:**
  - *Evidence:* [chat-history-store.ts:163-185](../src/chat-history-store.ts#L163-L185)
  - *Reachability:* `upsertStmt` unconditionally replaced `text` whenever `length(excluded.text) > length(chat_messages.text)`, so any Baileys retry, `messaging-history.set`, or `chat_history` `backfill` re-ingesting a revoked message (`"[Message deleted]"`) or shortened edit resurrected the pre-delete/pre-edit text and re-indexed it into `chat_messages_fts`. Meanwhile `applyMessageEdit` did not guard against older out-of-order `editedAtMs`, and `attachMediaPath` could attach files onto revoked rows.
  - *Status:* **Fixed** — guarded `upsertStmt` on `is_deleted = 0 AND edited_at_ms IS NULL`, guarded `editMessageStmt` on `(edited_at_ms IS NULL OR edited_at_ms <= ?)`, and guarded `attachMediaStmt` on `is_deleted = 0`; verified in [history-poll-reaction-state-machine.regression.test.ts](../tests/regressions/history-poll-reaction-state-machine.regression.test.ts).
- **Defect 5.2 — Single-pass `ingestRawMessages` drops poll votes, edits, and revokes in newest-first sync batches:**
  - *Evidence:* [chat-history-store.ts:284-413](../src/chat-history-store.ts#L284-L413)
  - *Reachability:* In a single `messaging-history.set` or backfill batch where `pollUpdateMessage`, `REVOKE`, or `MESSAGE_EDIT` precedes its parent `pollCreationMessage` or base message, single-pass ingestion failed poll decryption (`poll_metadata` missing) or affected 0 rows for revoke/edit.
  - *Status:* **Fixed** — split `ingestRawMessages` transaction into two passes (Pass 1 base messages + `poll_metadata`; Pass 2 protocol revokes/edits, poll votes, and reactions); verified in [history-poll-reaction-state-machine.regression.test.ts](../tests/regressions/history-poll-reaction-state-machine.regression.test.ts).
- **Defect 5.3 — Out-of-order timestamp regression & missing unvote/unreact tombstones:**
  - *Evidence:* [chat-history-store.ts:533-576, 640-681](../src/chat-history-store.ts#L533-L576), [whatsapp-link.ts:546-579](../src/whatsapp-link.ts#L546-L579), [index.ts:127-137](../src/index.ts#L127-L137)
  - *Reachability:* `recordPollVote` and `recordReaction` overwrote `selected_options_json` / `emoji` unconditionally even when `excluded.updated_at_ms` was older than stored state, and executed `DELETE` on clear (`[]` / `""`) instead of storing a timestamped tombstone — letting older out-of-order updates resurrect cleared votes or reactions. Live `messages.reaction` events also omitted `senderTimestampMs` relative to `Date.now()`.
  - *Status:* **Fixed** — added LWW `WHERE excluded.updated_at_ms >= ...` update clauses, timestamped empty-selection/empty-emoji tombstones (filtering `emoji != ''` in `getReactionsSummary`), and forwarded normalized `senderTimestampMs` from `messages.reaction`; verified in [history-poll-reaction-state-machine.regression.test.ts](../tests/regressions/history-poll-reaction-state-machine.regression.test.ts).

---

### Issue 6 (P0): `SessionGatekeeper.chatLocks` Control-Plane Head-of-Line Deadlock & Cold-Init `/think` Race
- **Defect 6.1 — `/compact` queued behind an active turn blocks `/stop`, `/steer`, and `/deinit-session`:**
  - *Evidence:* [session-gatekeeper.ts:89-115, 265-276](../src/session-gatekeeper.ts#L89-L115)
  - *Reachability:* Sending `/compact` while a turn ran awaited `agentManager.compactSessionNow()` inside per-`chatJid` `chatLocks`, which itself awaited `sessionQueues` (the active turn). Any subsequent `/stop`, `/steer`, or `/deinit-session` in that chat blocked indefinitely behind `chatLocks` instead of aborting/pausing the running turn.
  - *Status:* **Fixed** — refactored `SessionGatekeeper.handleMessage()` into two phases so `chatLocks` serializes fast registry transitions and releases immediately before awaiting slow/queued command callbacks (`/compact`, `/session`, `/ollama`, `/stop`, `/think`); verified in [control-plane-state-machine.regression.test.ts](../tests/regressions/control-plane-state-machine.regression.test.ts).
- **Defect 6.2 — Concurrent `/think` overwritten by cold `getOrCreateSession` `meta.json` write:**
  - *Evidence:* [agent-session-manager.ts:605-652, 1350-1390](../src/agent-session-manager.ts#L605-L616)
  - *Reachability:* Calling `/think <level>` while a cold session's `getOrCreateSession` awaited `sessionFactory` updated `meta.json` and `sessionThinkingLevels`, only for `getOrCreateSession` to overwrite `meta.json` with its stale local `meta` object (`piSessionFile`) and initialize the session with the pre-`/think` level.
  - *Status:* **Fixed** — merged `this.sessionThinkingLevels.get(sessionId)` before `getOrCreateSession` writes `meta.json` and re-applied any updated level via `session.setThinkingLevel` upon factory completion; verified in [control-plane-state-machine.regression.test.ts](../tests/regressions/control-plane-state-machine.regression.test.ts).

---

### Issue 7 (P1): `READ_ALL_MESSAGES` + `ACK_REACTION` Breakage, Progress/Compaction Fencing Gaps, & `HookEngine` Catch-Up Durability Loss
- **Defect 7.1 — `READ_ALL_MESSAGES=true` silently disables `ACK_REACTION` & message key caching:**
  - *Evidence:* [index.ts:379, 793-803](../src/index.ts#L379-L435), [agent-session-manager.ts:665-749, 1071-1091](../src/agent-session-manager.ts#L732-L749)
  - *Reachability:* `createInboundMessageHandler` set `messageKey = readAllMessages ? undefined : rawKey` to avoid duplicate `markAsRead` calls inside `AgentSessionManager`. Passing `undefined` starves `extractAckTargetKey(messageKey)` (`ACK_REACTION`) and `recordInboundMessageKeys` whenever `READ_ALL_MESSAGES=true`.
  - *Status:* **Fixed** — preserved `messageKey = rawKey` and introduced explicit `deliveryOptions: { skipMarkAsRead }` across `deliverMessage`/`steerSession` and debouncer flushes; verified in [turn-ack-hook-state-machine.regression.test.ts](../tests/regressions/turn-ack-hook-state-machine.regression.test.ts).
- **Defect 7.2 — `flushProgress`, heartbeat, pause bubble finalization, & `runCompaction` race with `/stop` and `/deinit-session`:**
  - *Evidence:* [agent-session-manager.ts:771-820, 1024-1059, 1392-1431](../src/agent-session-manager.ts#L771-L820)
  - *Reachability:* `flushProgress()` and `heartbeat` could send a new `⏳ Working...` bubble into a stopped/paused session; `finalizeProgressBubble()` marked paused sessions `"✅ Completed"` instead of `"⏹️ Stopped"`; `runCompaction()` did not check `turnCancelEpochs` against `/stop`; and `disposeSession`/`disposeAll` deleted `turnCancelEpochs` entries rather than keeping them monotonic.
  - *Status:* **Fixed** — fenced `flushProgress()`, `heartbeat`, and `runCompaction()` on `isStale()` (`sessionEpochs` & monotonic `turnCancelEpochs`), finalized both stopped and paused bubbles as `"⏹️ _Stopped_"`, and kept `turnCancelEpochs` monotonic; verified in [turn-ack-hook-state-machine.regression.test.ts](../tests/regressions/turn-ack-hook-state-machine.regression.test.ts).
- **Defect 7.3 — `HookEngine.catchUpSession` marks all pending events delivered before dispatching any:**
  - *Evidence:* [hook-engine.ts:313-352](../src/hook-engine.ts#L313-L352), [hooks-db.ts:217-240](../src/hooks-db.ts#L217-L240)
  - *Reachability:* With 2+ queued events in `pending_hook_events`, calling `markEventDelivered` on all rows before iterating `await onFire(...)` permanently dropped subsequent events if `/deinit-session`, `stop()`, or a crash happened during event 1.
  - *Status:* **Fixed** — added atomic `claimEventDelivered()` (`WHERE delivered_at IS NULL`) and claimed each event inside the dispatch loop immediately prior to `await onFire(...)`; verified in [turn-ack-hook-state-machine.regression.test.ts](../tests/regressions/turn-ack-hook-state-machine.regression.test.ts).

---

### Issue 8 (P2): `MediaManager.pruneMedia` Video Frame Directory Leak & Unfenced Socket Event Handlers
- **Defect 8.1 — Video keyframe subdirectories (`<safeId>-frames/`) survive `pruneMedia` forever:**
  - *Evidence:* [media-manager.ts:74-95, 328-354](../src/media-manager.ts#L328-L354)
  - *Reachability:* `pruneMedia` only unlinked regular files beyond `maxMediaPerSession`, never removing companion `<stem>-frames/` directories or empty failed `outDir` folders, and could abort the scan on a single concurrent `ENOENT` stat.
  - *Status:* **Fixed** — cleaned up empty `outDir` on failure/zero frames, caught per-entry `stat` `ENOENT`, deleted companion `<stem>-frames/` on file eviction, and swept orphaned `-frames` dirs; verified in [media-prune-socket-fence.regression.test.ts](../tests/regressions/media-prune-socket-fence.regression.test.ts).
- **Defect 8.2 — Remaining `WhatsAppLink` event listeners lack superseded-socket guard:**
  - *Evidence:* [whatsapp-link.ts:525-595](../src/whatsapp-link.ts#L525-L595)
  - *Reachability:* Unlike `connection.update` / `messages.upsert`, `messaging-history.set`, `group-participants.update`, and `groups.update` lacked `if (this.socket !== sock) return;`, allowing late emissions from a superseded socket to trigger group metadata invalidations or history ingestion.
  - *Status:* **Fixed** — added `if (this.socket !== sock) return;` guards to all three listeners; verified in [media-prune-socket-fence.regression.test.ts](../tests/regressions/media-prune-socket-fence.regression.test.ts).
