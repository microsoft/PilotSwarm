# Portal UX and Live-Data Performance: Benchmarks and Verification Report

Status: **IMPLEMENTED** (2026-11-29 PST).

This report records the measured Before-vs-After benchmarks, cumulative multi-PR footprint reductions, and formal/database/browser verification gates for `docs/proposals/portal-ux-and-live-data-perf.md`. Cold eager wire transfer dropped `82.4%` (`2,945.2 KB -> 517.7 KB`), live WebSocket push latency dropped `208.2x` (`362.20 ms -> 1.74 ms`), and `1,500`-session deep-link startup improved `4.16x` (`1,130.79 ms -> 271.78 ms`).

---

## 1. Executive Before vs After Measurements

All measurements ran on an isolated Linux builder pod (Node `v24.22.1`, PostgreSQL `16`, headless Chromium) via `scripts/bench-portal-ux.mjs` comparing base `3af323998` against this branch.

| Benchmark Dimension | Before (`3af323998`) | After (`Implemented`) | Measured Improvement |
|---|---|---|---|
| **Cold eager HTML + JS + CSS wire transfer** | `2,945.2 KB` (`identity`) | **`517.7 KB`** (`br` + lazy split) | **`-82.4%` (`5.69x` smaller wire)** |
| **Raw eager JS parsed on cold load** | `2,528.2 KB` (`3` chunks) | **`1,793.7 KB`** (`2` chunks) | **`-734.5 KB` (`-29.1%` raw JS)** |
| **`200`-session catalog JSON wire transfer** | `80.8 KB` (`identity`) | **`2.08 KB`** (`br`) | **`-97.4%` (`38.9x` smaller wire)** |
| **Live `recordEvents` -> Browser WS push (`p50`)** | `362.20 ms` (`500 ms` poll) | **`1.74 ms`** (`pg_notify` wake) | **`208.2x` faster (`-99.5%`)** |
| **Live `recordEvents` -> Browser WS push (`p95` / `max`)** | `445.46 ms` / `449.38 ms` | **`2.41 ms` / `2.61 ms`** | **`184.8x` faster `p95`** |
| **Cold deep-link TTI (`1,500` PG16 sessions)** | `1,130.79 ms` (`10` boot reqs) | **`271.78 ms`** (`5` boot reqs) | **`-76.0%` (`4.16x` faster boot)** |
| **`1,500`-session server catalog refresh** | `49.87 ms` (`8`-page drain) | **`5.37 ms`** (`updatedAfter` delta) | **`-89.2%` (`9.29x` faster poll)** |
| **`200`-event catch-up store notifications** | `200` synchronous notifies | **`1` batched notify** | **`-99.5%` React notifications** |
| **`5,000`-event `WorkflowLog` window compute** | `44.07 ms` | **`2.07 ms`** | **`-95.3%` (`21.3x` faster)** |
| **Transcript width-change JS projection** | `0.86 ms` | **`0.00 ms`** (`< 0.01 ms`) | **`WeakMap` O(1) block reuse** |
| **Active-turn `3 s` idle main-thread JS CPU** | `68.46 ms` (`130` DOM muts) | **`24.62 ms`** (`0` scroll muts) | **`-64.0%` (`2.78x` less CPU)** |
| **Bottom scroll landing precision (`600` turns)** | `0 px` gap | **`0 px` gap** | **Zero scroll drift (`< 8 px` gate)** |
| **Portal DB connections (`pg_stat_activity`)** | `10` PG connections | **`7` PG connections** | **`-30.0%` (`-19` slots on HDB)** |

<svg viewBox="0 0 920 290" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Phase 3 Before vs After Speedup Chart">
  <rect width="920" height="290" rx="10" fill="#0d1117" stroke="#30363d" stroke-width="1.5"/>
  <text x="28" y="36" fill="#f0f6fc" font-family="sans-serif" font-size="15" font-weight="bold">Measured Reductions (Normalized vs Baseline = 100%)</text>

  <text x="28" y="76" fill="#e6edf3" font-family="sans-serif" font-size="12">Cold Wire Bytes</text>
  <rect x="210" y="62" width="520" height="16" rx="4" fill="#30363d"/>
  <rect x="210" y="62" width="91" height="16" rx="4" fill="#56d364"/>
  <text x="742" y="75" fill="#56d364" font-family="monospace" font-size="12">2,945 KB -&gt; 518 KB (-82.4%)</text>

  <text x="28" y="114" fill="#e6edf3" font-family="sans-serif" font-size="12">Catalog JSON Wire</text>
  <rect x="210" y="100" width="520" height="16" rx="4" fill="#30363d"/>
  <rect x="210" y="100" width="14" height="16" rx="4" fill="#56d364"/>
  <text x="742" y="113" fill="#56d364" font-family="monospace" font-size="12">80.8 KB -&gt; 2.1 KB (-97.4%)</text>

  <text x="28" y="152" fill="#e6edf3" font-family="sans-serif" font-size="12">Live WS Push (p50)</text>
  <rect x="210" y="138" width="520" height="16" rx="4" fill="#30363d"/>
  <rect x="210" y="138" width="6" height="16" rx="4" fill="#79c0ff"/>
  <text x="742" y="151" fill="#79c0ff" font-family="monospace" font-size="12">362.2 ms -&gt; 1.74 ms (208x)</text>

  <text x="28" y="190" fill="#e6edf3" font-family="sans-serif" font-size="12">1.5k Deep-Link Boot</text>
  <rect x="210" y="176" width="520" height="16" rx="4" fill="#30363d"/>
  <rect x="210" y="176" width="125" height="16" rx="4" fill="#79c0ff"/>
  <text x="742" y="189" fill="#79c0ff" font-family="monospace" font-size="12">1,131 ms -&gt; 272 ms (4.16x)</text>

  <text x="28" y="228" fill="#e6edf3" font-family="sans-serif" font-size="12">5k WorkflowLog Slice</text>
  <rect x="210" y="214" width="520" height="16" rx="4" fill="#30363d"/>
  <rect x="210" y="214" width="24" height="16" rx="4" fill="#ffa657"/>
  <text x="742" y="227" fill="#ffa657" font-family="monospace" font-size="12">44.1 ms -&gt; 2.07 ms (21.3x)</text>

  <text x="28" y="266" fill="#e6edf3" font-family="sans-serif" font-size="12">Idle Turn 3s JS CPU</text>
  <rect x="210" y="252" width="520" height="16" rx="4" fill="#30363d"/>
  <rect x="210" y="252" width="187" height="16" rx="4" fill="#ffa657"/>
  <text x="742" y="265" fill="#ffa657" font-family="monospace" font-size="12">68.5 ms -&gt; 24.6 ms (-64.0%)</text>
</svg>

---

## 2. Cumulative Campaign Footprint (`#424`, `#425` & This PR)

Across legacy orchestration retirement (`PR #424`), legacy shell extraction (`PR #425`), and this optimization pass, the repository is smaller on disk and `5.69x` lighter on cold boot.

| Artifact / Footprint Metric | `v0.8.20` (`bc55f4447`) | After `#424` + `#425` (`3af323998`) | After This PR |
|---|---|---|---|
| **Net source & test LOC delta vs `v0.8.20`** | Baseline | `-244,643` net LOC | **`-237,500+` net LOC** |
| **`pilotswarm-sdk.tgz` packed tarball** | `6.54 MB` (`38.0 MB` unpacked) | `3.92 MB` (`19.45 MB` unpacked) | **`~3.93 MB` (`-40%` vs `0.8.20`)** |
| **Lockfile packages removed** | Baseline | `-36` packages (`-19.7 MB`) | **`-36` packages (`0` new deps)** |
| **Portal cold-load eager JS (raw)** | `2,631.9 KB` | `2,528.2 KB` | **`1,793.7 KB` (`-31.8%` vs `0.8.20`)** |
| **Portal cold-load wire transfer (HTML+JS+CSS)** | `~3,048 KB` (`identity`) | `2,945.2 KB` (`identity`) | **`517.7 KB` Brotli (`-83.0%`)** |

---

## 3. Five Architectural Pillars Shipped

| Pillar | Primary Change | Key Invariant Preserved |
|---|---|---|
| **1. Wire & Lazy Diet** | `node:zlib` Brotli/Gzip + SSR-safe browser `React.lazy` split | `73` Node static-markup suites stay synchronous; `BUILD_FILE` intact |
| **2. Blocks & Spinners** | `WeakMap` transcript blocks + `LiveActivityStickyStrip` + `store.batch` | Direct `.ps-scroll-panel` children & `0 px` bottom scroll anchor |
| **3. Log Windowing** | `workflowLogWindowedActivity` slices `200` rows before formatting | Live/test run filtering & rerun step-fold parity |
| **4. Delta Catalog** | Page-1 seed + `updatedAfter` (`15 s` overlap) + visibility pause | `assignInitialSessionOrder` & `deletedAt` tombstone eviction |
| **5. Live Push & Pools** | Migration `0105` triggers + `SessionEventWake` + shared PG pools | Per-session `seq` commit order (`0` deadlocks) + `35,012`-state TLC proof |

### 3.1 HTTP Compression & Browser Lazy Splitting

- **HTTP Compression (`packages/app/web/compression.js`):** Negotiates `br` (quality `5` static cache, quality `4` async worker threads) and `gzip` (level `6`). Bridges two-way stream backpressure (`24 MiB` slow-reader verified), weakens `ETag`s, honors `flushHeaders()`, and skips upgrades and binary media.
- **Lazy Surfaces (`vite.config.ts`, `lazy-surfaces.browser.js`):** Lazy-loads `WorkflowTab` + `dagre`, `WorkspacePane`, `FeatureFlagsPanel`, `MotdAdminPanel`, `MotdSplash` + `marked`/`dompurify`, `MoaWorkspace`/`MobileZen`, and Entra `@azure/msal-browser` behind `LazySurfaceErrorBoundary`.

### 3.2 Memoized Transcript Blocks, Spinner Leaves & `store.batch`

- **Leaf Spinners (`web-app.js`):** Isolates `120 ms` spinner ticks inside `<LiveActivityStickyStrip key={sessionId}>` and `360 ms` dots inside `<AnimatedTitleRight>`, eliminating `8.3 Hz` full-transcript re-renders.
- **Transcript Blocks (`transcript-blocks.js`):** Emits `{ kind: "codeFence" }` in sentinel mode and caches structured blocks per `ChatItem` in a `WeakMap` with stable React keys.
- **Store Batching (`store.js`, `controller.js`):** Coalesces event catch-up and multi-dispatch catalog updates into a single subscriber notification.

### 3.3 `O(limit)` Workflow Log Windowing & Delta Catalog Sync

- **Workflow Log (`workflow-view.js`):** Slices the latest `200` filtered executions before running `Intl` date formatting (`44.07 ms -> 2.07 ms`).
- **Delta Catalog (`controller.js`, `reducer.js`):** Boots from page `1` plus any deep-linked session (`271.8 ms`) and drains pages `2..N` in `_catalogBackfillPromise`. Syncs `updatedAfter` deltas (`15 s` overlap, raw-page `catalogHighWaterMs`) for `5` ticks with full reconciliation on tick `6`.

### 3.4 CMS Migration `0105`, `SessionEventWake`, `TurnEventBatcher` & Shared Pools

- **CMS Migration `0105` (`catalog-and-event-wake-0105.ts`):** Adds UTC-ms index `idx_${schema}_sessions_updated_utc_ms_id`, 11-arg `cms_list_sessions_page`, and per-session `pg_advisory_xact_lock` `seq` serialization. Also enforces `sessions FOR UPDATE` lock order in epoch/regen procs and emits statement-level `session.events` triggers on `pilotswarm_live`.
- **Live Push & Shared Pools (`client.ts`, `session-proxy.ts`, `node-sdk-transport.js`):** `PilotSwarmSession._wake` drains multi-page bursts with `pollPending` re-looping and `5,000 ms` fallback polling; `TurnEventBatcher` coalesces `runTurn` writes in one `12 ms` / `32`-event pump; `NodeSdkTransport` shares `mgmt` PG pools with `client._startOnShared(...)` and returns `409` `ORCHESTRATION_VERSION_RETIRED` on failed retired sends.

---

## 4. Verification Gates & Cross-Family Review Summary

| Quality Gate | Scope Executed | Result |
|---|---|---|
| **Gate 1 — Formal TLA+ / TLC** | `docs/formal/SessionEventWake.{tla,cfg}` + `_witness.cfg` (initial tail, per-session serialized commit, mid-poll race, half-open `LISTEN` drop + fallback) | **PASS** — `35,012` distinct states (`190,360` generated, depth `20`), `0` errors + `11`-step witness trace (`exit 12`, all `5` flags) |
| **Gate 2 — PG16 & Live HorizonDB** | Disposable PostgreSQL `16` + live Azure HorizonDB (`westus3` Private Endpoint) + `horizon-store` | **PASS** — PG16 `64/64` (`896` commits/s), Live HorizonDB `63/63` (`588` commits/s), `horizon-store` `42/42` |
| **Gate 5 — Unit, Web, Host, CLI, MCP** | `sdk` unit, `ui`, `web` (`http-compression`, `bundle-lazy-split`, zero-trace gate), `host`, `cli`, `mcp`, `deploy-scripts`, privacy | **PASS** — `sdk` `3,140/0`, `ui` `2,102+/0`, `web` `321/0`, `host` `28/28`, `cli` `16/16`, `mcp` `10/10`, `deploy-scripts` `402/0`, privacy `0` findings |
| **Full Playwright E2E Pass** | All `97` spec files (`~1,178` browser tests) + side-by-side A/B against unmodified base `3af323998` + `55/55` post-polish re-run | **PASS** — `0` regressions across all `97` specs; `F6: 1,500-session search/select` now passes (failed on base) |
| **Live AKS Browser UX Swarm** | `4` independent Chromium testers (`2` Gemini 4 Neon + `2` GPT-5.6 Terra) across `130+` screenshots on a live AKS deployment | **PASS** — `0` `pageerror` exceptions, `0` HTTP `5xx` errors, `100%` Brotli asset delivery (`live-browser-ux-verification.md`) |
| **Cross-Family Adversarial Review** | `4` rounds by Claude Opus 5.5 across TLA+ model-to-code, backend, merged branch, and delta fixes | **PASS** — All Critical and Important findings resolved & verified RED-to-GREEN (`0` remaining) |

---

## 5. Source References

| Area | Repository File | Purpose |
|---|---|---|
| Proposal & Formal Model | `docs/proposals/portal-ux-and-live-data-perf.md`, `docs/formal/SessionEventWake.tla`, `docs/formal/SessionEventWake.cfg`, `docs/formal/SessionEventWake_witness.cfg` | Architecture spec + `35,012`-state TLC model & witness config |
| Benchmark Suite | `scripts/bench-portal-ux.mjs` | Reproducible bundle, wire, PG16, WS push & Playwright Chromium benchmark runner |
| HTTP Compression & Packaging | `packages/app/web/compression.js`, `packages/app/web/server.js`, `deploy/Dockerfile.portal`, `packages/app/package.json` | Zero-dep `node:zlib` Brotli/Gzip + backpressure + static cache |
| Lazy Browser Chunks | `packages/app/web/vite.config.ts`, `packages/app/ui/react/src/lazy-surfaces.js`, `packages/app/ui/react/src/lazy-surfaces.browser.js`, `packages/app/web/src/auth/use-portal-auth.js` | SSR-safe lazy `WorkflowTab`, `WorkspacePane`, `AdminConsole`, `MotdSplash`, `MoA`, and Entra `MSAL` |
| Transcript, Spinners & Log | `packages/app/ui/core/src/transcript-blocks.js`, `packages/app/ui/core/src/store.js`, `packages/app/ui/core/src/formatting.js`, `packages/app/ui/core/src/selectors.js`, `packages/app/ui/core/src/workflow-view.js`, `packages/app/ui/react/src/web-app.js`, `packages/app/ui/react/src/workflow-tab.js` | `WeakMap` blocks, `store.batch`, leaf spinners, `O(limit)` `workflowLogWindowedActivity` |
| Delta Catalog & Live Push | `packages/app/ui/core/src/controller.js`, `packages/app/ui/core/src/reducer.js`, `packages/sdk/src/migrations/catalog-and-event-wake-0105.ts`, `packages/sdk/src/client.ts`, `packages/sdk/src/session-proxy.ts`, `packages/sdk/src/management-client.ts`, `packages/app/host/src/node-sdk-transport.js`, `packages/app/web/api/live-plane.js` | Page-1 boot, `updatedAfter` delta, `0105` triggers/index, `SessionEventWake`, `TurnEventBatcher`, shared PG pools, `409` retired send guard |
