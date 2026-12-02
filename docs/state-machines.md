# WAPI State Machines & Concurrency Audit

This document catalogs every explicit and implicit state machine in WAPI, defines its state carriers, invariants, and transition tables, and tracks confirmed reachable invalid states and transitions (including under retries and concurrency).

---

## Inventory

| ID | State Machine | Kind | Primary Files |
|---|---|---|---|
| **SM-1** | WhatsApp Transport & Reconnect Lifecycle | Implicit | [whatsapp-link.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/whatsapp-link.ts), [reconnect-policy.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/reconnect-policy.ts) |
| **SM-2** | Chat & Session Routing Lifecycle | Explicit (SQLite) + Implicit (RAM/`meta.json`) | [session-registry.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/session-registry.ts), [session-gatekeeper.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/session-gatekeeper.ts), [agent-session-manager.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts), [index.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/index.ts) |
| **SM-3** | Self-Managed Schedule & Engine Lifecycle | Explicit (SQLite) + Implicit (Min-Heap/Timer) | [scheduler-engine.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/scheduler-engine.ts), [schedules-db.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/schedules-db.ts) |
| **SM-4** | Turn Execution, Model Fallback, Steering, & Progress Bubble | Implicit | [agent-session-manager.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts) |
| **SM-5** | 3-Tier Idle Compaction | Implicit | [compaction-coordinator.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/compaction-coordinator.ts), [agent-session-manager.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts) |
| **SM-6** | Outbound Echo Suppression | Implicit | [echo-tracker.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/echo-tracker.ts) |
| **SM-7** | Ambient Group Chatter Buffer | Implicit | [chat-history-buffer.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/chat-history-buffer.ts), [index.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/index.ts) |
| **SM-8** | Group Metadata Cache | Implicit | [index.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/index.ts), [whatsapp-link.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/whatsapp-link.ts) |
| **SM-9** | Inbound Message Debouncing & Coalescing | Implicit | [message-debouncer.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/message-debouncer.ts), [index.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/index.ts) |
| **SM-10** | Programmatic Self-Triggering Hooks | Explicit (SQLite) + Implicit (Loopback HTTP & Timer) | [hook-engine.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/hook-engine.ts), [hooks-db.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/hooks-db.ts) |

---

## SM-1: WhatsApp Transport & Reconnect Lifecycle

### State Carrier
- `WhatsAppLink`: `socket`, `isStopping`, `reconnectTimeout`, `retryCount`, `currentQrText`, `startGeneration` (post-fix)
- Disk: `DATA_DIR/baileys-auth/` (`creds.json`, Signal keys)

### States
`Stopped`, `Starting` (`start()` awaiting `mkdir` / `useMultiFileAuthState` / `fetchLatestBaileysVersion`), `Connecting`, `ShowingQR`, `Open`, `BackoffWait`, `WipingAuth` (`401 loggedOut`).

### Invariants
1. **Single active socket:** At most one active `WASocket` emits handled lifecycle events (`this.socket === sock`).
2. **Shutdown finality:** Once `stop()` is called, no in-flight `start()`, `close` event, or reconnect timer may attach a socket or schedule another reconnect until an explicit `start()`.
3. **Liveness under transient failure:** While `!isStopping`, any disconnect or failed reconnect `start()` must transition to `BackoffWait` / `Connecting` — never wedged at `socket === null && reconnectTimeout === null && !isStopping`.
4. **Auth wipe boundary:** `authDir` is wiped if and only if `statusCode === DisconnectReason.loggedOut` (`401`).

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
    Connecting --> Open : "connection === open"
    Open --> BackoffWait : "connection === close (not 401)"
    Connecting --> BackoffWait : "connection === close (not 401)"
    ShowingQR --> BackoffWait : "connection === close (not 401)"
    Open --> WipingAuth : "connection === close (401 loggedOut)"
    Connecting --> WipingAuth : "connection === close (401 loggedOut)"
    WipingAuth --> Starting : "fs.rm(authDir) + scheduleReconnect(0)"
    BackoffWait --> Starting : "timer fires / backoff <= 0"
    Open --> Stopped : "stop()"
    Connecting --> Stopped : "stop()"
    ShowingQR --> Stopped : "stop()"
    BackoffWait --> Stopped : "stop()"
```

### Transition Table
| Current State | Event / Trigger | Guard | Next State | Side Effects |
|---|---|---|---|---|
| `Stopped` | `start()` | `isStopping = false` | `Starting` -> `Connecting` | Creates `authDir`, loads auth, creates & attaches `WASocket` |
| `Starting` | `stop()` | `isStopping` becomes `true` | `Stopped` | Cancels pending socket creation on next checkpoint |
| `Connecting` | `connection.update (qr)` | `this.socket === sock` | `ShowingQR` | Renders QR ASCII, updates `currentQrText` |
| `Connecting` / `ShowingQR` | `connection.update (open)` | `this.socket === sock` | `Open` | `retryCount = 0`, `currentQrText = null`, calls `onReady()` |
| `Open` / `Connecting` / `ShowingQR` | `connection.update (close)` | `!isStopping && this.socket === sock && statusCode !== 401` | `BackoffWait` | `retryCount++`, `scheduleReconnect(decision.backoffMs)` |
| `Open` / `Connecting` | `connection.update (close)` | `!isStopping && this.socket === sock && statusCode === 401` | `WipingAuth` -> `Starting` | Removes `authDir`, `retryCount = 0`, `scheduleReconnect(0)` |
| `BackoffWait` | Reconnect timer fires | `!isStopping` | `Starting` | Calls `start()`; on rejection schedules retry via `scheduleReconnect` |
| Any active state | `stop()` | — | `Stopped` | `isStopping = true`, clears `reconnectTimeout`, closes HTTP server & detaches `socket` |

---

## SM-2: Chat & Session Routing Lifecycle

### State Carrier
- SQLite (`DATA_DIR/registry.sqlite`): `sessions(id, chat_jid, status IN ('active', 'paused'), created_at, last_active_at)`
- `AgentSessionManager` RAM: `liveSessions`, `sessionQueues`, `fallbackActiveSessions`, `sessionChatJids`, `pendingCreations`, `sessionEpochs`
- Disk: `DATA_DIR/sessions/<uuid>/meta.json` (`chatJid`, `piSessionFile`)

### States
- **Per Session UUID:** `NonExistent`, `ActiveCold` (`active` in SQLite, not in `liveSessions`), `ActiveWarm` (`active` in SQLite, cached in `liveSessions` bound to `chatJid`), `Paused` (`paused` in SQLite, disposed from `liveSessions`).
- **Per Chat JID:** `Locked/Uninitialized` (0 `active` rows), `Unlocked/Active` (exactly 1 `active` row).

### Invariants
1. **One-Active-Per-Chat:** For any `chat_jid`, `COUNT(*) WHERE chat_jid = ? AND status = 'active'` is `0` or `1`.
2. **Chat-Binding Coherence:** If `liveSessions.get(S)` exists, its `send_file` JID, `chat_history` JID, system preamble, and `meta.json.chatJid` match `registry.findById(S).chatJid`.
3. **Paused Silence & Disposal:** Pausing `S` disposes `liveSessions.get(S)`, clears `fallbackActiveSessions`, clears `ChatHistoryBuffer` for its chat, and fences queued/in-flight turns so they cannot re-create `S` or emit outbound replies.
4. **Single Instantiation:** Concurrent `getOrCreateSession(S, ...)` callers share one in-flight creation promise.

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

## SM-4: Turn Execution, Model Fallback, Steering, & Progress Bubble

### State Carrier
- `AgentSessionManager` RAM: `sessionQueues`, `fallbackActiveSessions`, `lastTurnTimestampBySession`, `sessionEpochs`
- Per-turn locals in `_executeDeliverMessage`: `turnsCount`, `startTime`, `progressSteps`, `progressKey`, `turnFinished`, `progressFlushChain`, `heartbeat`

### States
- **Turn:** `Idle` -> `Queued` -> `ExecutingTurn` -> `Settling` -> `Idle`
- **Model:** `PrimaryActive` <-> `FallbackActive`
- **Progress Bubble:** `SilentDebounce` -> `CreatingBubble` -> `EditingInPlace` -> `CompletedBubble`

### Invariants
1. **FIFO Per Session:** At most one turn executes per `sessionId` at any time.
2. **Single Progress Bubble:** At most one `"⏳ Working..."` message is sent per turn; `finally` awaits any in-flight flush before editing to `"✅ Completed"`, and never strands `"⏳ Working..."` after turn completion.
3. **Synchronous Steer Guard:** `steerSession` calls `session.steer(text)` synchronously while `session.isStreaming` is `true` before any async `markAsRead` yield.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Queued : "deliverMessage()"
    Queued --> ExecutingTurn : "prior turn settles & epoch valid"
    Queued --> Idle : "epoch bumped (paused)"
    ExecutingTurn --> ExecutingTurn : "primary fails -> setModel(fallback) + retry"
    ExecutingTurn --> Settling : "prompt resolves/throws"
    Settling --> Idle : "await progressFlushChain -> edit ✅ -> presence paused"
```

---

## SM-5: 3-Tier Idle Compaction

- **Files:** [compaction-coordinator.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/compaction-coordinator.ts), [agent-session-manager.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts)
- **State Carrier:** `timers: Map<sessionId, Timeout>`, `sessionTokens: Map<sessionId, number>`
- **States:** `BelowThreshold` (`tokens < softLimitTokens`), `IdleCountdown` (`tokens >= softLimitTokens`, timer armed), `Compacting` (queued onto `sessionQueues`), `Disposed`.
- **Transitions:** `recordTurnTokens(id, n)` cancels any prior timer and arms a new `idleMinutes` timer iff `n >= softLimitTokens`. `deliverMessage` and `disposeSession` cancel the active timer. After `session.compact(instructions)`, `sessionTokens` should reflect post-compaction token usage.

---

## SM-6: Outbound Echo Suppression

- **Files:** [echo-tracker.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/echo-tracker.ts)
- **State Carrier:** `ids: Set<string>`, `timers: Map<string, NodeJS.Timeout>` (post-fix)
- **States:** `Untracked` -> `TrackedTTL` -> `Expired`.
- **Invariant:** Re-tracking an existing `id` resets its TTL timer rather than leaving an earlier timer to prematurely delete `id`; `clear()` cancels all pending timers.

---

## SM-7: Ambient Group Chatter Buffer

- **Files:** [chat-history-buffer.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/chat-history-buffer.ts), [index.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/index.ts)
- **State Carrier:** `buffers: Map<chatJid, AmbientChatMessage[]>` (max 15)
- **States:** `Empty` -> `Accumulating (1..15)` -> `Empty` (via `flushFormattedContext` on addressed `forward` or `clear` on `/deinit-session`).

---

## SM-8: Group Metadata Cache

- **Files:** [index.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/index.ts#L432-L445), [whatsapp-link.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/whatsapp-link.ts#L311-L325)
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
4. **Paused silence & catch-up:** Triggers or dead-man timeouts arriving while a session is `paused` enqueue into `pending_hook_events` and deliver with `(catch-up)` upon `catchUpSession()` after `/init-session` resume.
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

## Prioritized Confirmed Defects & Issue Tracker

### Issue 1 (P0): `SchedulerEngine` Drops Paused One-Shot Reminders, Allows Concurrent `tick()`, & Resurrects After `stop()`
- **Defect 1.1 — Silent permanent loss of paused one-shot schedules:**
  - *Evidence:* [scheduler-engine.ts:316-335](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/scheduler-engine.ts#L316-L335)
  - *Reachability:* A `once` schedule is created, then `/deinit-session` pauses the session. When `nextFireAt` arrives, `tick()` sets `isActive = false`, skips `onFire`, and unconditionally executed `db.markFired(sched.id, ..., null)`, setting `enabled = 0`. Subsequent `catchUpSession()` on resume read only `enabled = 1` rows and never fired the missed task.
  - *Status:* **Fixed** — paused `once` schedules keep `enabled = 1` in SQLite; verified in [scheduler-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/scheduler-state-machine.regression.test.ts).
- **Defect 1.2 — `tick()` re-entrancy & `catchUpSession()` duplicate firing:**
  - *Evidence:* [scheduler-engine.ts:284-360](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/scheduler-engine.ts#L284-L360), [230-282](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/scheduler-engine.ts#L230-L282)
  - *Reachability:* `tick()` cleared `this.timer = null` and `await`ed `this.onFire(...)` before calling `db.markFired`. Calls to `armTimer()` during `await onFire` launched concurrent `tick()` loops, while `catchUpSession()` saw `enabled = 1` in SQLite and fired the in-flight job twice.
  - *Status:* **Fixed** — serialized `tick()` via `isTicking`/`needsRetick`, added `inFlightKeys` deduplication across `tick()` and `catchUpSession()`, and committed `db.markFired` before `await onFire(...)`; verified in [scheduler-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/scheduler-state-machine.regression.test.ts).
- **Defect 1.3 — Post-`stop()` timer resurrection & missing `(catch-up)` tag on startup:**
  - *Evidence:* [scheduler-engine.ts:100-125, 320, 344-369](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/scheduler-engine.ts#L100-L125)
  - *Reachability:* Calling `stop()` while `tick()` awaited `onFire()` was undone when `tick()` resumed and pushed recurring jobs onto `heap` and called `armTimer()`. Overdue one-shot jobs loaded by `loadSessionSchedules()` fired via `tick()` without `(catch-up)` in the prompt.
  - *Status:* **Fixed** — gated `heap`/`armTimer()`/`tick()` on `isStopped` and tagged overdue `loadSessionSchedules()` one-shots with `catchUp: true`; verified in [scheduler-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/scheduler-state-machine.regression.test.ts).

### Issue 2 (P0): Session Lifecycle Split-Brain, Duplicate Active Sessions, Post-Pause Resurrection, & Double Creation
- **Defect 2.1 — Cross-chat migration split-brain & isolation breach:**
  - *Evidence:* [session-gatekeeper.ts:89-106](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/session-gatekeeper.ts#L89-L106), [agent-session-manager.ts:243-246, 296-308](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts#L243-L246)
  - *Reachability:* Resuming an already-warm session `S1` from `chatA` into `chatB` via `/init-session <secret> <S1>` updated `registry.sqlite` to `chatB`, while `getOrCreateSession` returned the cached `liveSessions.get(S1)` whose `send_file`, `chat_history`, system preamble, and `meta.json` remained bound to `chatA`.
  - *Status:* **Fixed** — `SessionGatekeeper` disposes active sessions when migrating chats, and `AgentSessionManager` tracks `sessionChatJids` and updates `meta.json.chatJid`; verified in [session-lifecycle-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/session-lifecycle-state-machine.regression.test.ts).
- **Defect 2.2 — Shadowed duplicate `active` sessions per `chat_jid`:**
  - *Evidence:* [session-gatekeeper.ts:60-106](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/session-gatekeeper.ts#L60-L106), [session-registry.ts:20-48, 81-94](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/session-registry.ts#L20-L48)
  - *Reachability:* Two concurrent `/init-session` commands interleaved across `await this.sessionExistsOnDisk(providedUuid)` and inserted/resumed two `status = 'active'` rows for one `chat_jid`. `/deinit-session` paused only `LIMIT 1`, leaving the shadowed session active.
  - *Status:* **Fixed** — serialized `SessionGatekeeper.handleMessage` per `chatJid`, wrapped `SessionRegistry.createSession`/`resumeSession` in transactions pausing prior active rows for `chat_jid`, and added partial unique index `idx_sessions_one_active_per_chat`; verified in [session-lifecycle-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/session-lifecycle-state-machine.regression.test.ts).
- **Defect 2.3 — Post-pause queued turn resurrection, stale `fallbackActiveSessions`, & stale ambient buffer:**
  - *Evidence:* [agent-session-manager.ts:398-415, 486, 555, 668, 718-729](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts#L718-L729), [index.ts:159-165](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/index.ts#L159-L165)
  - *Reachability:* A turn queued in `sessionQueues` before `/deinit-session` ran after `disposeSession()`, called `getOrCreateSession()`, and replied into a paused chat. Meanwhile `disposeSession()` left `sessionId` in `fallbackActiveSessions`, breaking fallback retry on immediate resume, `/session` displayed `this.model` instead of the active fallback model, `runCompaction` ignored pause epochs and didn't refresh `CompactionCoordinator` token counts, and `/deinit-session` left group chatter in `ChatHistoryBuffer`.
  - *Status:* **Fixed** — added `sessionEpochs` fencing across `deliverMessage`/`_executeDeliverMessage`/`getOrCreateSession`/`runCompaction`, cleared `fallbackActiveSessions`/`sessionChatJids` in `disposeSession`/`disposeAll`, refreshed `CompactionCoordinator` post-compaction, displayed active fallback model in `getSessionStatusSummary`, and cleared `chatHistoryBuffer` on pause in `src/index.ts`; verified in [session-lifecycle-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/session-lifecycle-state-machine.regression.test.ts).
- **Defect 2.4 — Concurrent `getOrCreateSession` double-instantiation:**
  - *Evidence:* [agent-session-manager.ts:237-386, 486, 655](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts#L237-L246)
  - *Reachability:* Calling `/session` (`getSessionStatusSummary`, unqueued) concurrently with `deliverMessage` on an `ActiveCold` session invoked `sessionFactory` twice for the same `.jsonl` file.
  - *Status:* **Fixed** — deduplicated concurrent initialization via `pendingCreations`; verified in [session-lifecycle-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/session-lifecycle-state-machine.regression.test.ts).

### Issue 3 (P1): `WhatsAppLink` Reconnect Deadlock, `stop()`/`start()` Race, & `EchoTracker` Timer Collision
- **Defect 3.1 — Permanent reconnect deadlock when `start()` fails during retry:**
  - *Evidence:* [whatsapp-link.ts:328-349](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/whatsapp-link.ts#L328-L349)
  - *Reachability:* When `scheduleReconnect` invoked `this.start().catch(...)`, a rejection in `useMultiFileAuthState` / `makeWASocket` was swallowed without scheduling another retry, leaving `socket === null && reconnectTimeout === null && !isStopping`.
  - *Status:* **Fixed** — `scheduleReconnect` catches `start()` rejections, increments `retryCount`, and schedules the next retry via `getDisconnectAction`; verified in [whatsapp-link-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/whatsapp-link-state-machine.regression.test.ts).
- **Defect 3.2 — `stop()` vs `start()` zombie socket & unfenced stale socket events:**
  - *Evidence:* [whatsapp-link.ts:177-264, 510-535](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/whatsapp-link.ts#L177-L203)
  - *Reachability:* `stop()` called while `start()` awaited `fetchLatestBaileysVersion` / `useMultiFileAuthState` let `start()` attach a live `WASocket` after `stop()` returned; `connection.update` also processed late `close` events from superseded sockets. In `EchoTracker` ([echo-tracker.ts:9-24](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/echo-tracker.ts#L9-L24)), re-tracking an ID did not cancel the earlier timer.
  - *Status:* **Fixed** — added `startGeneration` + `isStopping` checkpoints across `start()`, detached superseded sockets in `start()`/`attachSocketEvents()`/`stop()`, fenced `creds.update`/`connection.update`/`messages.upsert` on `this.socket === sock`, and tracked/cleared per-ID timers in `EchoTracker`; verified in [whatsapp-link-state-machine.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/whatsapp-link-state-machine.regression.test.ts).

### Issue 4 (P2): Progress Bubble Race & `/steer` TOCTOU Window
- **Defect 4.1 — Concurrent `flushProgress()` duplicate bubbles & `finally` race:**
  - *Evidence:* [agent-session-manager.ts:459-481, 521, 590-601](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts#L459-L481)
  - *Reachability:* `heartbeat` and `message_end` called `flushProgress()` concurrently while `waLink.sendMessage` was awaiting, producing duplicate `"⏳ Working..."` bubbles or stranding `"⏳ Working..."` after the final reply when `finally` saw `progressKey === undefined`.
  - *Status:* **Fixed** — serialized `flushProgress()` onto `progressFlushChain`, guarded late bubble creation with `turnFinished`, and awaited `progressFlushChain` + `finalizeProgressBubble()` before final reply dispatch and in `finally`; verified in [turn-progress-steer.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/turn-progress-steer.regression.test.ts).
- **Defect 4.2 — `/steer` TOCTOU race across `await markAsRead`:**
  - *Evidence:* [agent-session-manager.ts:643-650](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/src/agent-session-manager.ts#L643-L650)
  - *Reachability:* `steerSession` checked `session.isStreaming` and then awaited `waLink.markAsRead(messageKey)` before calling `session.steer(text)`. If the active turn finished during `markAsRead`, `steer()` ran on an idle session instead of falling back to `deliverMessage`.
  - *Status:* **Fixed** — `steerSession` invokes `session.steer(text)` synchronously while `isStreaming` is `true` before awaiting `markAsRead`; verified in [turn-progress-steer.regression.test.ts](file:///c:/Users/misapw/Documents/gits/personal_assistant/wapi/tests/regressions/turn-progress-steer.regression.test.ts).
