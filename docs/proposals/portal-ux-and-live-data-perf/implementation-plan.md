# Portal Browser UX and Live-Data Implementation Plan

Status: **IMPLEMENTED** (2026-11-29 PST).

This document records the six-task Subagent-Driven Development plan executed for `docs/proposals/portal-ux-and-live-data-perf.md`. Every task shipped with RED-to-GREEN unit and E2E tests, a `35,012`-state TLA+ proof, dual-provider database checks, and Before-vs-After benchmarks.

---

## 1. Risk Matrix and Guarded Invariants

Each optimization layer pairs with an automated regression suite that guards existing DOM, scroll, and provider invariants.

| Risk / Edge Case | Guarded In | Verification Test |
|---|---|---|
| `index.html` must still expose `BUILD_FILE` for `useBuildFreshness()` after `manualChunks` changes | Task `2` | `packages/app/web/test/build-freshness.test.mjs` |
| Direct children of `.ps-scroll-panel` and `data-scroll-key` attributes must remain intact for scroll anchoring | Task `3` | `packages/app/web/test/e2e/chat-scroll-transitions.spec.mjs` & `transcript-perf.spec.mjs` |
| Horizontal `max-content` sidebar track width and `.nth(75)` locators must stay intact | Task `3` | `packages/app/web/test/e2e/session-list-full-names.spec.mjs` & `session-list-perf.spec.mjs` |
| Concurrent DB commit during in-flight `_poll()` or `LISTEN` drop must never drop or duplicate an event | Task `4` & `6` | `docs/formal/SessionEventWake.tla` + `packages/sdk/test/local/session-event-wake.test.js` |
| Incremental `updatedAfter` catalog sync must prune soft-deleted rows and reconcile revoked shares | Task `5` | `packages/app/ui/core/test/catalog-delta-sync.test.mjs` |
| Shared PG pool `stop()` must drain `client` before `mgmt` closes pools; retired failed send must return `409` | Task `4` | `packages/app/host/test/node-sdk-transport-pools.test.mjs` |

---

## 2. Step-by-Step Tasks (All Completed)

All six tasks completed cleanly on Node `^24.22.1` with CMS migration `0105` and zero added npm dependencies.

| Task | Status | Deliverable | Primary Verification |
|---|---|---|---|
| `1` | **Implemented** | Benchmark harness + BEFORE receipt (`3af323998`) | `scripts/bench-portal-ux.mjs` baseline JSON |
| `2` | **Implemented** | `node:zlib` compression + Vite lazy chunks | `npm run build:web && npm run test:web` |
| `3` | **Implemented** | `store.batch`, spinner leaves, block memo, log window | `npm run test:ui` + targeted Playwright |
| `4` | **Implemented** | Migration `0105`, `pg_notify` wake, shared pools, TLA+ | TLC `0` errors + `test:unit` + `test:host` |
| `5` | **Implemented** | Page-1 boot, visibility pause, `updatedAfter` delta | `test:ui` + `test:web` + `test:mcp` |
| `6` | **Implemented** | `--all-providers`, full Playwright, `4`-round review, live UX | PG16 + HorizonDB + `97`-spec Playwright + `4`-agent UX swarm |

### Task 1: Deterministic Benchmark Harness & BEFORE Baseline

- **Deliverable:** `scripts/bench-portal-ux.mjs` measures cold wire bytes, deep-link boot (`1,500` sessions), idle CPU, `WorkflowLog` slice `ms`, `recordEvents -> WebSocket` latency, and DB pools.
- **Outcome:** Captured unmodified baseline on `3af323998` before editing product code, then re-ran identical parameters on the final branch (`benchmarks-and-report.md`).

### Task 2: HTTP Compression (`node:zlib`) & Vite Lazy-Chunk Diet (Pillar 1)

- **Deliverable:** Built-in `node:zlib` Brotli/Gzip middleware with two-way stream backpressure and bounded static cache (`packages/app/web/compression.js`), plus SSR-safe browser `React.lazy` surface splitting (`lazy-surfaces.browser.js`, `LazySurfaceErrorBoundary`).
- **Outcome:** Eager cold-load wire transfer dropped from `2,945.2 KB` (`identity`) to `517.7 KB` (`br`, `-82.4%`) while all `73` Node static-markup suites stayed synchronous.

### Task 3: Store Batching, Leaf Spinners, Memoized Transcript Blocks & Log Windowing (Pillars 2 & 3)

- **Deliverable:** Re-entrant `store.batch(fn)`, leaf-isolated `<LiveActivityStickyStrip>` and `<AnimatedTitleRight>` spinners, width-independent `WeakMap`-cached `selectTranscriptBlocks`, and `O(limit)` `workflowLogWindowedActivity`.
- **Outcome:** `200`-event catch-up notifications dropped `200 -> 1`, `5,000`-event `WorkflowLog` compute dropped `44.07 ms -> 2.07 ms` (`21.3x`), and `3 s` idle turn CPU fell `64.0%` with `0 px` scroll drift.

### Task 4: CMS Migration `0105`, Sub-20 ms Event Wake, Turn Batching & Shared Pools (Pillar 5)

- **Deliverable:** Migration `0105` (UTC-ms index, 11-arg `cms_list_sessions_page`, `pg_advisory_xact_lock` `seq` ordering, `pilotswarm_live` trigger), `SessionEventWake.tla`, `TurnEventBatcher`, shared PG pools, and `409` retired send guard.
- **Outcome:** TLC verified `35,012` distinct states (`0` errors + witness exit `12`), live push `p50` dropped `362.20 ms -> 1.74 ms` (`208.2x`), and Portal DB connections dropped `10 -> 7`.

### Task 5: Page-1 Fast Startup, Visibility Pause & Incremental `updatedAfter` Catalog Sync (Pillar 4)

- **Deliverable:** Fast page-1 + deep-link boot seed with `_catalogBackfillPromise`, raw-page `catalogHighWaterMs` `updatedAfter` (`15 s` overlap) delta sync, hidden-tab timer pause, and idle detail elision.
- **Outcome:** `1,500`-session cold deep-link TTI dropped `1,130.79 ms -> 271.78 ms` (`4.16x`), and `1,500`-session catalog poll time dropped `49.87 ms -> 5.37 ms` (`9.29x`).

### Task 6: Dual-Provider Qualification, Full Playwright E2E, Adversarial Review & Live UX Swarm

- **Deliverable:** Full PG16 + HorizonDB qualification, `97`-spec Playwright A/B verification, `4` adversarial review rounds, and a `4`-agent live Chromium UX swarm (`live-browser-ux-verification.md`).
- **Outcome:** Zero regressions across all `97` Playwright specs (`F6: 1,500-session` fixed vs base). All `130+` live Chromium UX screenshots passed with `0` `pageerror` exceptions.

---

## 3. Source References

| Package / Layer | Repository Paths |
|---|---|
| Formal Spec & Benchmark Suite | `docs/formal/SessionEventWake.tla`, `docs/formal/SessionEventWake.cfg`, `docs/formal/SessionEventWake_witness.cfg`, `scripts/bench-portal-ux.mjs` |
| SDK & CMS (`0105`) | `packages/sdk/src/migrations/catalog-and-event-wake-0105.ts`, `packages/sdk/src/cms-migrations.ts`, `packages/sdk/src/cms.ts`, `packages/sdk/src/client.ts`, `packages/sdk/src/management-client.ts`, `packages/sdk/src/session-proxy.ts`, `packages/sdk/api/src/protocol.js`, `packages/sdk/api/src/http-api-transport.js`, `packages/sdk/src/web/web-management-client.ts`, `packages/sdk/src/web/generated-op-methods.ts` |
| Host & Web Server | `packages/app/host/src/node-sdk-transport.js`, `packages/app/web/compression.js`, `packages/app/web/server.js`, `packages/app/web/runtime.js`, `packages/app/web/vite.config.ts`, `packages/app/web/api/live-plane.js`, `packages/app/web/src/App.jsx`, `packages/app/web/src/auth/use-portal-auth.js`, `deploy/Dockerfile.portal`, `packages/app/package.json` |
| UI Core & UI React | `packages/app/ui/core/src/store.js`, `packages/app/ui/core/src/formatting.js`, `packages/app/ui/core/src/selectors.js`, `packages/app/ui/core/src/transcript-blocks.js`, `packages/app/ui/core/src/controller.js`, `packages/app/ui/core/src/reducer.js`, `packages/app/ui/core/src/workflow-view.js`, `packages/app/ui/core/src/workflow-graph-ids.js`, `packages/app/ui/core/src/workflow-graph-layout.js`, `packages/app/ui/core/src/workflow-transitions.js`, `packages/app/ui/react/src/lazy-surfaces.js`, `packages/app/ui/react/src/lazy-surfaces.browser.js`, `packages/app/ui/react/src/web-app.js`, `packages/app/ui/react/src/workflow-tab.js`, `packages/app/ui/react/src/workspace-events.js`, `packages/app/ui/react/src/workspace-pane.js`, `packages/app/ui/react/src/motd.js`, `packages/app/ui/react/src/motd-overlay.js` |
