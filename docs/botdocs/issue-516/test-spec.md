# Test Spec — Issue 516: Forward Paging From Sequence 0 in Session Events

**Status:** Proposed
**Repository:** `microsoft/PilotSwarm`
**Upstream main:** `e72cfe00e`
**Issue:** [microsoft/PilotSwarm#516](https://github.com/microsoft/PilotSwarm/issues/516)

---

## Summary

This test plan covers new regression tests (written first and verified to fail before the fix) and targeted existing suites. Covered areas are CMS migrations, event paging, client wake loops, Web API op coverage, UI controller sync, and MCP dispatch. All PostgreSQL tests run against a disposable local PostgreSQL 16 instance with ambient `PG*` and `AZURE_*` variables unset.

---

## Environment Setup (Builder Pod)

```bash
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export PS_TEST_DATABASE_URL="postgresql://postgres@127.0.0.1:5510/pilotswarm"
```

---

## New Regression Tests (Must Fail Before Fix)

| Test file | What it verifies | Expected pre-fix failure |
|---|---|---|
| `packages/sdk/test/local/cms-events-after-seq-zero.test.js` | (1) `0109 -> 0110` upgrade, idempotent re-run, and quote-bearing schema; (2) 3-arg and 4-arg `afterSeq = 0` returns first page (`1..40`) while `undefined` and `-1` return latest (`61..100`); (3) forward paging from `0` reads all `100` events (`limit: 40`) through catalog and `PilotSwarmManagementClient` with no gaps. | Migration `0110` missing; `afterSeq: 0` returns events `61..100` instead of `1..40`; forward-paging loop gets only `40` events instead of `100`. |
| `packages/sdk/test/unit/session-events-after-seq-zero-0110.test.mjs` | (1) Migration `0110` registration after `0109`, schema quote escaping, and 3-arg + 4-arg `p_after_seq >= 0`; (2) `WebPilotSwarmSession._catchUp` omits `afterSeq` when `lastSeenSeq === 0` and sends `afterSeq` when `lastSeenSeq > 0`; (3) `PilotSwarmSession._poll` passes `undefined` when `lastSeenSeq === 0` and passes `lastSeenSeq` when `lastSeenSeq > 0`. | Migration `0110` missing; `_catchUp` sends `afterSeq: 0`; `_poll` sends `0`. |
| `packages/app/ui/core/test/sync-events-cursor.test.mjs` | `PilotSwarmUiController.syncSessionEvents` calls `transport.getSessionEvents(id, undefined, 200)` when `existing.lastSeq === 0`, and passes `existing.lastSeq` when positive. | `syncSessionEvents` passes `0` instead of `undefined`. |
| `packages/app/mcp/test/unit/get-session-events-cursor.unit.mjs` | MCP `get_session_events` documents `0` (first page) versus omitted (latest page). It forwards `after_seq: 0` as `0` and omitted as `undefined`, and drains `100` events in pages of `40` forward only. | Tool schema description omits `0` vs omitted distinction. |

---

## Targeted Test Commands

### 1. Build and Privacy Check

```bash
npm run build
node scripts/check-repository-privacy.mjs
```

### 2. SDK Unit Tests (New + Touched)

```bash
node --test \
  packages/sdk/test/unit/session-events-after-seq-zero-0110.test.mjs \
  packages/sdk/test/unit/cms-migrations-shape.test.mjs \
  packages/sdk/test/unit/web-client-op-coverage.test.mjs \
  packages/sdk/test/unit/regen-opening.test.mjs
```

### 3. SDK Local PostgreSQL 16 Tests (New + Touched)

```bash
npm exec --workspace=pilotswarm-sdk -- vitest run \
  test/local/cms-events-after-seq-zero.test.js \
  test/local/cms-event-type-filter.test.js \
  test/local/cms-read-bounds.integration.test.js \
  test/local/session-event-wake.test.js \
  test/local/tool-composition-historical.test.js \
  test/local/pg-migrator.test.js
```

### 4. API, UI Core, Web Router, and MCP Unit Tests (New + Touched)

```bash
node --test \
  packages/sdk/api/test/protocol.test.mjs \
  packages/app/ui/core/test/sync-events-cursor.test.mjs \
  packages/app/ui/core/test/store-batch-and-blocks.test.mjs \
  packages/app/ui/core/test/outbox-reconcile.test.mjs \
  packages/app/ui/core/test/workflow-simplified-final-review.test.mjs \
  packages/app/ui/core/test/fifo-overflow.test.mjs \
  packages/app/ui/core/test/turn-control-history.test.mjs \
  packages/app/web/test/api-router.test.mjs \
  packages/app/mcp/test/unit/dispatch.unit.mjs \
  packages/app/mcp/test/unit/get-session-events-cursor.unit.mjs
```

---

## Source References

| Test suite | Coverage | Pinned SHA |
|---|---|---|
| `packages/sdk/test/unit/cms-migrations-shape.test.mjs` | CMS migration registry ordering and shape invariants | `e72cfe00e` |
| `packages/sdk/test/local/tool-composition-historical.test.js` | Migration file inventory and blob SHA-1 fixture check | `e72cfe00e` |
| `packages/sdk/test/local/cms-event-type-filter.test.js` | 4-arg `cms_get_session_events` filtering and pre-0025 fallback | `e72cfe00e` |
| `packages/sdk/test/local/cms-read-bounds.integration.test.js` | 3-arg `cms_get_session_events` SQL row clamp | `e72cfe00e` |
| `packages/sdk/test/local/session-event-wake.test.js` | `PilotSwarmSession` live wake and `_poll()` event delivery | `e72cfe00e` |
| `packages/sdk/test/unit/web-client-op-coverage.test.mjs` | Sync between `protocol.js` and `generated-op-methods.ts` | `e72cfe00e` |
| `packages/app/mcp/test/unit/dispatch.unit.mjs` | MCP `get_session_events` dispatch and mutual-exclusion rules | `e72cfe00e` |
