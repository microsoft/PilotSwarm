# Portal Browser UX and Live-Data Performance Design

Status: **IMPLEMENTED** (2026-11-29).

The Portal still carries terminal-era rendering, eager single-chunk bundling, catalog waterfalls, and `500 ms` database polling. This design removes those bottlenecks across five layers while preserving all DOM contracts, scroll anchoring, and Playwright workflows. Every optimization pairs with a deterministic before-and-after benchmark and a deployed Waldemort VPN verification pass.

---

## 1. Problem Before vs After

| Bottleneck Area | Behavior Before (`3af323998`) | Target Behavior After |
|---|---|---|
| **Cold-load bundle & wire transfer** | Express sends uncompressed assets and JSON; Vite forces `ui-core` + `ui-react` into a `1,964.7 KB` chunk and preloads `msal`. | Node `zlib` serves Brotli and Gzip; `WorkflowTab`, `WorkspacePane`, `AdminConsole`, `msal`, and `marked` load on demand. |
| **Active-turn CPU & transcript layout** | A `120 ms` spinner hook re-renders `ChatTranscriptPane` `8.3x/sec`; sentinel lines wrap to character width and re-parse with regexes. | Leaf components own spinner ticks; `selectTranscriptBlocks` memoizes width-independent blocks per message with stable React keys. |
| **Event catch-up & workflow logs** | Catch-up loops fire `200+` synchronous store dispatches; `WorkflowLog` formats up to `10,000` events before slicing `200`. | `store.batch` and `mergeSessionEvents` coalesce bursts into one render; `workflowLogWindowedActivity` slices `200` events before formatting. |
| **Session catalog startup & `4 s` poll** | Startup drains every `200`-row catalog page before opening a session; each `4 s` tick polls `20-40` sidebar details. | Startup renders page 1 plus any deep-linked session first; hidden tabs pause polling; `0105` indexes and `updatedAfter` cut DB work. |
| **Live event latency & Portal DB pools** | `PilotSwarmSession` polls `session_events` every `500 ms`; Portal opens duplicate CMS and Facts pools (`12` PG / `38` HorizonDB slots). | `cms_record_events` emits a `pilotswarm_live` wake signal (`< 20 ms` push) with `12 ms` worker batching; `mgmt` and `client` share one pool set. |

### Goals and Non-Goals

- **Goals:** Cut cold-load transferred bytes, eliminate idle `8.3 Hz` transcript re-renders, achieve `< 20 ms` live event push, halve Portal DB pools, and pass all Playwright specs.
- **Non-Goals:** No new external npm packages, no visual redesign, no unmounting of sidebar rows needed by horizontal track panning, and no CSS `content-visibility` scroll drift.

---

## 2. Approaches Considered

| Decision Area | Option A | Option B | Chosen Path & Rationale |
|---|---|---|---|
| **HTTP compression** | Add third-party `compression` npm package. | Built-in `node:zlib` Brotli/Gzip middleware + static asset cache. | **Option B.** Zero lockfile churn, native Brotli support for static assets, and explicit skip rules for upgrades and binary downloads. |
| **Transcript rendering** | Replace `selectChatLines` across all callers and unit tests. | Keep `selectChatLines` intact; add `selectTranscriptBlocks` with per-message `WeakMap` cache. | **Option B.** Preserves `25+` existing unit tests and DOM scroll-anchor children while eliminating width re-wrapping and index keys in React. |
| **Large session list & transcript** | JS viewport virtualization or CSS `content-visibility: auto`. | Keep DOM rows intact; isolate store selectors, memoize blocks, and stop `4 s` N+1 detail polls. | **Option B.** Preserves horizontal `max-content` sidebar panning, drag-reorder targets, and `< 8 px` bottom scroll landing tested in Playwright. |
| **Live session event push** | Dedicated new `LISTEN` connection per `PilotSwarmClient`. | Emit `session.events` signal on `pilotswarm_live` and bridge into `PilotSwarmSession._wake`. | **Option B.** Reuses the Portal's existing `livePlane` `LISTEN` client (`0` extra DB connections) with a `5,000 ms` fallback poll. |

---

## 3. Core Architecture and Glossary

| Term | Definition |
|---|---|
| **Asset Compression Cache** | Bounded in-memory map storing Brotli and Gzip buffers for immutable `dist/` files served by `packages/app/web/server.js`. |
| **Transcript Block** | Structured, width-independent UI record (`user`, `assistant`, `calls`, `native`, `code`, `table`, `control`, `card`, `notice`) keyed by stable message identity. |
| **Store Batch** | Re-entrant `store.batch(fn)` transaction that runs multiple reducer actions synchronously and notifies subscribers once when the outer batch exits. |
| **Catalog Delta Sync** | Incremental `listSessionsPage` poll using `updatedAfter` plus `includeDeleted: true`, paired with periodic full reconciliation every `6` ticks. |
| **Session Event Wake** | Compact `pilotswarm_live` `pg_notify` signal carrying `{ sessionId, maxSeq }` that triggers immediate `getSessionEvents(afterSeq)` drain. |

<svg viewBox="0 0 920 340" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Phase 3 Portal UX and Live-Data Architecture">
  <rect width="920" height="340" rx="10" fill="#0d1117" stroke="#30363d" stroke-width="1.5"/>
  <rect x="24" y="24" width="260" height="292" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="40" y="52" fill="#79c0ff" font-family="monospace" font-size="14" font-weight="bold">Browser Portal (React 19)</text>
  <rect x="40" y="68" width="228" height="48" rx="6" fill="#0d1117" stroke="#30363d"/>
  <text x="52" y="88" fill="#e6edf3" font-family="sans-serif" font-size="12">Core Shell + Lazy Chunks</text>
  <text x="52" y="106" fill="#8b949e" font-family="sans-serif" font-size="11">WorkflowTab · Workspace · Admin · MSAL</text>
  <rect x="40" y="128" width="228" height="62" rx="6" fill="#0d1117" stroke="#56d364"/>
  <text x="52" y="148" fill="#56d364" font-family="sans-serif" font-size="12" font-weight="bold">Memoized Transcript Blocks</text>
  <text x="52" y="166" fill="#e6edf3" font-family="sans-serif" font-size="11">WeakMap per ChatItem · Leaf Spinner</text>
  <text x="52" y="182" fill="#8b949e" font-family="sans-serif" font-size="11">Direct .ps-scroll-panel children</text>
  <rect x="40" y="202" width="228" height="46" rx="6" fill="#0d1117" stroke="#30363d"/>
  <text x="52" y="222" fill="#e6edf3" font-family="sans-serif" font-size="12">Store Batch + Delta Controller</text>
  <text x="52" y="238" fill="#8b949e" font-family="sans-serif" font-size="11">Page-1 Boot · Visibility Pause</text>
  <rect x="40" y="260" width="228" height="42" rx="6" fill="#0d1117" stroke="#30363d"/>
  <text x="52" y="280" fill="#ffa657" font-family="sans-serif" font-size="12">Windowed Workflow Log</text>
  <text x="52" y="295" fill="#8b949e" font-family="sans-serif" font-size="11">Slice 200 visits before formatting</text>

  <rect x="334" y="24" width="252" height="292" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="350" y="52" fill="#79c0ff" font-family="monospace" font-size="14" font-weight="bold">Portal Web Server (Node 24)</text>
  <rect x="350" y="68" width="220" height="54" rx="6" fill="#0d1117" stroke="#56d364"/>
  <text x="362" y="88" fill="#56d364" font-family="sans-serif" font-size="12" font-weight="bold">zlib Brotli + Gzip Layer</text>
  <text x="362" y="106" fill="#8b949e" font-family="sans-serif" font-size="11">/assets/* cached · /api/v1/* streamed</text>
  <rect x="350" y="136" width="220" height="72" rx="6" fill="#0d1117" stroke="#ffa657"/>
  <text x="362" y="156" fill="#ffa657" font-family="sans-serif" font-size="12" font-weight="bold">livePlane + Event Wake Bridge</text>
  <text x="362" y="174" fill="#e6edf3" font-family="sans-serif" font-size="11">1 LISTEN conn (pilotswarm_live)</text>
  <text x="362" y="192" fill="#8b949e" font-family="sans-serif" font-size="11">5s fallback poll + reconnect drain</text>
  <rect x="350" y="222" width="220" height="78" rx="6" fill="#0d1117" stroke="#30363d"/>
  <text x="362" y="242" fill="#e6edf3" font-family="sans-serif" font-size="12">Shared NodeSdkTransport</text>
  <text x="362" y="260" fill="#8b949e" font-family="sans-serif" font-size="11">mgmt owns 1 CMS + 1 Facts pool</text>
  <text x="362" y="278" fill="#8b949e" font-family="sans-serif" font-size="11">client._startOnShared + retired 409</text>

  <rect x="636" y="24" width="260" height="292" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="652" y="52" fill="#79c0ff" font-family="monospace" font-size="14" font-weight="bold">Worker + PostgreSQL / HDB</text>
  <rect x="652" y="68" width="228" height="64" rx="6" fill="#0d1117" stroke="#30363d"/>
  <text x="664" y="88" fill="#e6edf3" font-family="sans-serif" font-size="12">Session Worker Batcher</text>
  <text x="664" y="106" fill="#8b949e" font-family="sans-serif" font-size="11">12ms / 32-event runTurn coalesce</text>
  <text x="664" y="122" fill="#8b949e" font-family="sans-serif" font-size="11">Flush barrier before turn_completed</text>
  <rect x="652" y="148" width="228" height="152" rx="6" fill="#0d1117" stroke="#56d364"/>
  <text x="664" y="168" fill="#56d364" font-family="sans-serif" font-size="12" font-weight="bold">CMS Migration 0105</text>
  <text x="664" y="188" fill="#e6edf3" font-family="sans-serif" font-size="11">1. cms_record_events -&gt; pg_notify</text>
  <text x="664" y="206" fill="#8b949e" font-family="sans-serif" font-size="11">   topic: "session.events", maxSeq</text>
  <text x="664" y="228" fill="#e6edf3" font-family="sans-serif" font-size="11">2. cms_list_sessions_page</text>
  <text x="664" y="246" fill="#8b949e" font-family="sans-serif" font-size="11">   p_updated_after + keyset index</text>
  <text x="664" y="268" fill="#8b949e" font-family="sans-serif" font-size="11">   (updated_at_ms DESC, session_id)</text>

  <line x1="284" y1="95" x2="350" y2="95" stroke="#56d364" stroke-width="2"/>
  <line x1="284" y1="172" x2="350" y2="172" stroke="#ffa657" stroke-width="2"/>
  <line x1="570" y1="172" x2="652" y2="172" stroke="#ffa657" stroke-width="2"/>
  <line x1="570" y1="255" x2="652" y2="255" stroke="#79c0ff" stroke-width="2"/>
</svg>

---

## 4. Exact Contracts and State Tables

### 4.1 Pillar 1: HTTP Compression and Vite Code-Splitting Contracts

1. **HTTP compression middleware (`packages/app/web/compression.js` wired into `server.js`):**
   - Negotiates `br` (Brotli quality `4` for dynamic bodies, quality `5` cached for static files) then `gzip` (level `6`) from `Accept-Encoding`.
   - Compresses responses with compressible `Content-Type` (`text/*`, `application/javascript`, `application/json`, `image/svg+xml`, `application/manifest+json`) when payload size is `>= 1024` bytes.
   - Always sets `Vary: Accept-Encoding` on compressible endpoints even when below threshold or uncompressed.
   - Skips compression on `req.headers.upgrade`, `HEAD` bodies, status `204`/`206`/`304`, `no-transform`, pre-encoded bodies, `text/event-stream`, and binary media; converts strong `ETag` to weak `W/` when encoding.
2. **Vite chunk and lazy-boundary rules (`packages/app/web/vite.config.ts`):**
   - Replace the static `manualChunks` object with a function grouping `react` and `react-dom`. Leave dynamic `import()` chunks free to split without `index.html` preload bloat.
   - Keep `BUILD_FILE` inside `packages/app/web/src/App.jsx` so `useBuildFreshness()` and `build-freshness.test.mjs` match `index-*.js` in `index.html`.
   - Use a Vite browser alias (`lazy-surfaces.browser.js` vs Node `lazy-surfaces.js`) so Vite splits lazy chunks while `73` Node `renderToStaticMarkup` tests stay synchronous:
     - `use-portal-auth.js`: load `./providers/entra.js` (`@azure/msal-browser`) only when `authConfig.provider === "entra" && authConfig.enabled`.
     - `ui/core/src/workflow-graph-ids.js`: extract pure graph key/ID helpers out of `workflow-graph-layout.js` so `ui/core/src/index.js` does not eagerly import `@dagrejs/dagre`; lazy-load `WorkflowTab` in browser builds.
     - `ui/react/src/workspace-events.js`: extract tiny workspace event/download helpers out of `workspace-pane.js`; lazy-load `WorkspacePane` in browser builds when the Files tab opens.
     - `ui/react/src/admin-console-panel.js`: lazy-load `AdminConsolePanel`, `FeatureFlagsPanel`, and `MotdAdminPanel` in browser builds when `state.adminVisible` is true.
     - `ui/react/src/motd.js`: lazy-load `MotdSplash` (with `workspace-markdown.js` statically inside that chunk) only when `view.message` is present, avoiding `<pre>`-to-`<div>` handle swaps.

### 4.2 Pillar 2 & 3: Transcript Blocks, Spinner Leaves, Store Batching, and Log Windowing

```js
// packages/app/ui/core/src/store.js
export function createStore(reducer, initialState) {
  // Supports nested store.batch(() => { dispatch(a); dispatch(b); }) -> 1 listener notification
}

// packages/app/ui/core/src/selectors.js (selectChatLines stays 100% unchanged for existing callers)
export function selectTranscriptBlocks(state, options = {}) // -> Array<TranscriptBlock>

// packages/app/ui/core/src/workflow-view.js
export function workflowLogWindowedActivity(events, { runId = null, runs = null, current = null, limit = WORKFLOW_LOG_LIMIT } = {})
// -> { rows: Array<WorkflowActivityRow>, found: boolean, around: boolean }
```

- **Transcript DOM & Scroll-Anchor Invariants:**
  - `StructuredChatBlocks` renders direct child elements inside `.ps-scroll-panel` with zero extra wrapper `<div>`, preserving `captureScrollAnchor(node)` binary search over `node.children`.
  - Every block carries a deterministic React `key` derived from `message.id`, `callKey`, `taskGroup`, or `controlSeq` rather than array index `line:${index}`.
  - `parseMarkdownLines` in `tableMode: "sentinel"` emits `{ kind: "codeFence", language, content }` directly without `maxWidth` box-wrapping, making cached message blocks independent of pane resize width.
  - `LiveActivityStickyStrip` owns `useSpinnerFrame(120)` inside `.ps-panel-bottom-sticky`, and `SessionHeaderStatus` uses `shallowEqualObject` over `{ activeSessionStatus, activeSessionId, activeActivity, activeOutbox }`.

### 4.3 Pillar 4 & 5: CMS Migration `0105`, Delta Catalog, Live Event Wake, and Shared Pools

```sql
-- Migration 0105: session_catalog_perf_and_event_notify (in .sql for shape tests)
CREATE INDEX IF NOT EXISTS idx_${schema}_sessions_updated_utc_ms_id
    ON ${s}.sessions (date_trunc('milliseconds', updated_at AT TIME ZONE 'UTC') DESC, session_id DESC);

DROP FUNCTION IF EXISTS ${s}.cms_list_sessions_page(INT, TIMESTAMPTZ, TEXT, BOOL, TEXT, TEXT, BOOL, TEXT, TEXT, TEXT);
-- Recreated 11-arg cms_list_sessions_page adds p_updated_after TIMESTAMPTZ DEFAULT NULL
-- and orders/filters on date_trunc('milliseconds', sess.updated_at AT TIME ZONE 'UTC')

-- Statement-level AFTER INSERT trigger on ${s}.session_events covers ALL writers
-- (cms_record_events, cms_turn_start, cms_complete_turn_writeback, turn-control, workflow):
PERFORM pg_notify(
    'pilotswarm_live',
    json_build_object(
        'schema', '${schema}',
        'sessionId', r.session_id,
        'topic', 'session.events',
        'kind', 'signal',
        'data', json_build_object('maxSeq', r.max_seq)
    )::text
);
```

| Subscriber State (`PilotSwarmSession`) | Incoming Trigger | Atomic Action & Next State |
|---|---|---|
| `polling = false`, `lastSeenSeq = S` | `wake(maxSeq)` with `maxSeq <= S` | Ignore duplicate/already-seen hint; stay `polling = false`. |
| `polling = false`, `lastSeenSeq = S` | `wake(maxSeq)` with `maxSeq > S` or `maxSeq = null` | Start `_poll()`; drain `getSessionEvents(sessionId, lastSeenSeq, 200)` pages until `< 200` rows. |
| `polling = true` (query in flight) | `wake(maxSeq)` arrives mid-query | Set `pollPending = true`; before clearing `polling`, loop and re-query `afterSeq = lastSeenSeq` so zero wakes drop. |
| `liveWakeConnected = true` | Periodic safety timer | Poll every `5,000 ms` (`FALLBACK_POLL_INTERVAL_MS`); revert immediately to `500 ms` if `LISTEN` disconnects. |
| `livePlane` reconnects (`epoch > 1`) | Socket re-established after drop | Invoke `wake(null)` on all subscribed session handles to replay any events committed while disconnected. |
| `lastSeenSeq = 0` (initial tail) | First non-empty poll (`> 200` rows) | Deliver the latest `200`-event tail snapshot; older rows remain available via history pagination. |
| `getSessionEvents` throws | Transient DB read error | Log and retain `lastSeenSeq`; the next wake or fallback timer retries the same cursor cleanly. |

- **Shared Portal PG Pools & Retired-Version Send Guard (`NodeSdkTransport`):**
  - `PilotSwarmManagementClient` stores `_provider` on `start()` and exposes `_sharedClientStorage()`.
  - `NodeSdkTransport.start()` awaits `this.mgmt.start()` first, then calls `await this.client._startOnShared(this.mgmt._sharedClientStorage())`.
  - `NodeSdkTransport.stop()` awaits `this.client.stop()` before `this.mgmt.stop()` so borrowed pools never close while an active wait drains.
  - `NodeSdkTransport.sendMessage()` checks `isRetiredSessionOrchestrationVersion(session.orchestrationVersion)` before `buildTerminalSendError`, returning HTTP `409` with `code: "ORCHESTRATION_VERSION_RETIRED"` on failed retired sessions.

---

## 5. Worked Examples and Race Traces

### Normal Flow: Sub-20 ms Streaming Event Delivery

1. Worker `runTurn` receives three rapid events (`assistant.turn_start`, `tool.execution_start`, `tool.execution_complete`) within `8 ms`.
2. `TurnEventBatcher` coalesces all three into one `catalog.recordEvents(sessionId, [e1, e2, e3], workerId)` call at `12 ms`.
3. `cms_record_events` inserts rows `seq = 41..43` and executes `pg_notify('pilotswarm_live', '{"schema":"pilotswarm","sessionId":"s1","topic":"session.events","kind":"signal","data":{"maxSeq":43}}')`.
4. Portal `livePlane` receives the `138`-byte notification in `< 5 ms` and calls `runtime.notifySessionEventWake("s1", 43)`.
5. `PilotSwarmSession` sees `43 > lastSeenSeq (40)`, runs `getSessionEvents("s1", 40, 200)`, advances `lastSeenSeq = 43`, and streams frames over WebSocket.
6. Browser `ApiClient` queues the burst inside a microtask `store.batch`, updating `ChatTranscriptPane` in one React commit.

### Race Flow: Concurrent Insert During In-Flight Poll + Listener Reconnect

1. `PilotSwarmSession` (`lastSeenSeq = 100`) starts `_poll()` after receiving `wake(101)`.
2. Before `getSessionEvents("s1", 100, 200)` reads snapshot `seq = 101`, Worker commits `seq = 102` and `wake(102)` arrives while `this.polling === true`.
3. `_wake(102)` sets `this.pollPending = true` instead of returning early.
4. First query finishes and advances `lastSeenSeq = 101`; the `while (this.pollPending)` loop clears `pollPending` and runs `getSessionEvents("s1", 101, 200)`, delivering `seq = 102`.
5. If `livePlane`'s Postgres socket drops and reconnects `2 s` later, `onReconnect` triggers `_wake(null)` across all active handles, catching up any missed rows without duplicates.

---

## 6. Applicable Verification Gates and Benchmark Suite

| Gate / Check | Scope in This Change | Required Passing Receipt |
|---|---|---|
| **Before / After Benchmark Suite** | Cold bundle/wire bytes, `1,500`-session cold boot, `5 s` active-turn render count, `600`-turn resize/append ms, live event p50/p95 ms, DB pool count. | Automated `scripts/bench-portal-ux.mjs` JSON + Markdown comparison receipt on `pse-devws2` (`3af323998` vs Phase 3 `HEAD`). |
| **Gate 1 — TLA+ / TLC (`bf-quality-gates`)** | `SessionEventWake` cursor + `pollPending` + `LISTEN` drop/reconnect + fallback poll protocol (`docs/formal/SessionEventWake.tla`). | Exhaustive TLC `0` errors (`NoLostEvent`, `StrictOrder`, `NoDuplicateDelivery`) + non-vacuity witness trace + Opus 5.5 model-to-code review. |
| **Gate 2 — Database & Migration `0105`** | `cms-migrations.ts` `0105`, `cms_list_sessions_page`, `cms_record_events`, shared pools. | `unset PG* AZURE_*` + `npm run test:unit` + `./scripts/run-tests.sh --all-providers` `0` failures on disposable PG16 and live HorizonDB (`wdmchk-pse-hdb1`). |
| **Gate 5 — Full Portal & Playwright E2E** | `packages/app` (`web`, `host`, `ui/core`, `ui/react`, `mcp`) + CHK VPN test cluster. | `npm test` + full `npm run test:e2e` (`playwright test`) `0` failures + live deployment exposed on Waldemort CHK VPN with `daraffan@microsoft.com` granted write/editor access. |

### Open Decisions (Resolved Defaults)

| ID | Question | Chosen Default |
|---|---|---|
| `OD-1` | Should worker `recordEvents` batching delay `session.turn_completed` or error events? | **No.** Lifecycle/terminal events call `await batcher.flush()` immediately before writing so turn boundaries have zero added delay. |
| `OD-2` | How do incremental `updatedAfter` polls catch share revocations that do not bump `sessions.updated_at`? | Run `updatedAfter` delta sync for `5` ticks, then run full reconciliation on tick `6` (`~24 s`). Active sessions keep `5 s` WS authz checks. |

---

## 7. Source References

| Subsystem | Repository Path | Line Anchors (`3af323998`) |
|---|---|---|
| Implementation plan, Before/After benchmarks & UX verification | `docs/proposals/portal-ux-and-live-data-perf/` | `implementation-plan.md`, `benchmarks-and-report.md`, `live-browser-ux-verification.md` |
| Express static, SPA & WS attach | `packages/app/web/server.js` | `33-49`, `113-118`, `304-394` |
| Vite chunk config & license notices | `packages/app/web/vite.config.ts`, `packages/app/web/third-party-notices.js` | `19-67`, `15-102` |
| Build freshness test | `packages/app/web/test/build-freshness.test.mjs` | `1-74` |
| Entra MSAL provider loader | `packages/app/web/src/auth/use-portal-auth.js`, `packages/app/web/src/auth/providers/entra.js` | `1-25`, `126-195` |
| Portal React shell, transcript & spinners | `packages/app/ui/react/src/web-app.js` | `1-30`, `1381-1616`, `4302-5012`, `8143-8601`, `10347-10358`, `16492-18995` |
| MOTD markdown import | `packages/app/ui/react/src/motd.js` | `1-115` |
| Store, controller catalog & catch-up | `packages/app/ui/core/src/store.js`, `packages/app/ui/core/src/controller.js` | `1-31`, `242-292`, `2906-3228`, `7854-8158` |
| Chat selectors, markdown & workflow log | `packages/app/ui/core/src/selectors.js`, `packages/app/ui/core/src/formatting.js`, `packages/app/ui/core/src/workflow-view.js` | `3097-3727`, `999-1069`, `2481-2538` |
| Live plane & WS session subscribe | `packages/app/web/api/live-plane.js`, `packages/app/web/api/ws.js`, `packages/app/web/runtime.js` | `1-198`, `193-211`, `834-846` |
| Host transport PG pools & send guard | `packages/app/host/src/node-sdk-transport.js` | `523-594`, `1557-1577`, `2668-2672` |
| SDK session event poller, worker & CMS | `packages/sdk/src/client.ts`, `packages/sdk/src/management-client.ts`, `packages/sdk/src/session-proxy.ts`, `packages/sdk/src/cms-migrations.ts` | `854-880`, `1661-1879`, `1089-1170`, `4575-4745`, `450-596`, `3297-3331` |
