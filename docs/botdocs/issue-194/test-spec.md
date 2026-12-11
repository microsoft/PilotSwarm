# Issue 194 Test Spec: Targeted Verification Plan

**Status:** Proposed  
**Repository:** `microsoft/PilotSwarm` (`main` at `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`)  
**Issue:** `#194` — After a canvas redraw, the session canvas replays the previous drawing's data while a share link starts empty.

This test specification defines the exact targeted test commands and regression cases for Issue 194. Every new regression test runs first against unmodified `origin/main` to confirm the expected failure, then passes after the fix. No existing test file is modified.

---

## New Regression Test Suite

File: `packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs`

| # | Test Case | Expected Result Before Fix (RED) | Expected Result After Fix (GREEN) |
|---|---|---|---|
| 1 | Fresh cold load ignores a tick recorded before the slot's latest redraw (`draw rev 1 seq 10 -> tick {rows:7} seq 11 -> draw rev 2 seq 12`). | **FAIL:** `view.dataPayload` is `{rows:7}` and `view.latestDataRev` is `1`. | **PASS:** `view.latestRev === 2`, `view.dataPayload === null`, `view.latestDataRev === 0`. |
| 2 | Fresh cold load replays a tick recorded after the redraw and ignores earlier ticks (`draw 1 seq 10 -> tick old seq 11 -> draw 2 seq 12 -> tick new seq 13`). | Passes or checks boundary (paired with stale-tick assertion on `dataEventSeq`). | **PASS:** `view.latestRev === 2`, `view.latestDataRev === 2`, `view.dataPayload` equals `{rows:9}`. |
| 3 | Multi-slot cold load resets only the redrawn slot. Slot 1 redraws at `seq 14`; slot 2 draws at `seq 12` and ticks at `seq 13`. | **FAIL:** Slot 1 still replays its `seq 11` tick `{rows:7}`. | **PASS:** Slot 1 has `dataPayload === null`; slot 2 keeps `{chart:"bar"}`. |
| 4 | Re-selection after switching away clears stale cached `dataPayload` when the slot redrew without a tick. Covers durable ticks, plane ticks, and prior `canvas/seed`. | **FAIL:** Cached `dataPayload` `{rows:7}` remains after `canvas/snapshotInvalidate` + `ensureCanvasSnapshot`. | **PASS:** `dataPayload === null`, `dataPatch === null`, and slot `name`/`note`/`sizeBytes` remain intact. |
| 5 | Live fallback redraw (`applyCanvasUpdate` without a `canvas/planeDocument` ping) clears stale durable `dataPayload` and rejects a late pre-redraw durable `session.canvas_data` event. | **FAIL:** `dataPayload` stays `{rows:7}` after `rev 2` update; late `seq 11` tick still applies. | **PASS:** `rev 2` clears `dataPayload` to `null`; late `seq 11` tick is ignored; post-redraw `seq 13` tick applies. |
| 6 | Live plane race guard: when `canvas/planeDocument` and a fresh transient plane tick (`planeSeq: 4`) arrive before the delayed durable `session.canvas_updated` (`rev: 2, seq: 12`), the fresh plane tick survives. | Guard test (must pass after fix without regression). | **PASS:** `dataPayload` stays `{fresh:true}` after delayed `applyCanvasUpdate` for `rev 2`. |
| 7 | Re-selection mid-fetch race guard. A live plane tick arrives while `ensureCanvasSnapshot` awaits transport calls and must not be erased on completion. | Guard test (must pass after fix without regression). | **PASS:** New live tick `{live:1}` survives snapshot completion. |

---

## Existing Targeted Tests Covering Touched Code

These existing test files exercise `controller.js` and `reducer.js` canvas flows and must pass without edits:

| Existing Test File | Coverage |
|---|---|
| `packages/app/ui/core/test/canvas-state.test.mjs` | Canvas flip guards, snapshot memoization, `canvas/snapshotInvalidate`, badges, preferences. |
| `packages/app/ui/core/test/canvas-actions.test.mjs` | Cold-load tick replay (`seq 5 -> seq 9`), interactive contracts, activity feed. |
| `packages/app/ui/core/test/canvas-plane-takeover.test.mjs` | `planeSeq` takeover, `canvas/planeDocument`, `canvas/planeReleased`, monotonic display rev. |
| `packages/app/ui/core/test/canvas-slots.test.mjs` | Ten-slot cold-load snapshot (including seq-less mock fixtures), slot bounds, selectors. |
| `packages/app/ui/core/test/workflow-session-ui.test.mjs` | Workflow child session canvas snapshots. |
| `packages/app/ui/core/test/moa-adversarial.test.mjs` | Multi-slot MoA canvas contracts and isolation. |

---

## Exact Verification Commands

Run every command inside `/workspace/tasks/pilotswarm-issue-194` on `pse-devws2-builder-0` with Node `24.22.1` on `PATH` and ambient `PG*` / `AZURE_*` variables unset.

### 1. RED Check (Before Product Fix)

```bash
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
node --test packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs
```

Expected: failure on Cases 1, 3, 4, and 5 for the exact reasons listed above.

### 2. Targeted Test Suite (After Product Fix)

```bash
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
node --test \
  packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs \
  packages/app/ui/core/test/canvas-state.test.mjs \
  packages/app/ui/core/test/canvas-actions.test.mjs \
  packages/app/ui/core/test/canvas-plane-takeover.test.mjs \
  packages/app/ui/core/test/canvas-slots.test.mjs \
  packages/app/ui/core/test/workflow-session-ui.test.mjs \
  packages/app/ui/core/test/moa-adversarial.test.mjs
```

### 3. Build and Privacy Checks

```bash
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
npm run build --workspace=pilotswarm
node scripts/check-repository-privacy.mjs
```

---

## Source References

| Item | Location | Commit |
|---|---|---|
| Existing UI core test script (`node --test ui/core/test/*.test.mjs`) | `packages/app/package.json:45` | `f7e250c36` |
| Existing cold-load tick test (`seq 5 -> seq 9`) | `packages/app/ui/core/test/canvas-actions.test.mjs:247-263` | `f7e250c36` |
| Existing seq-less cold-load slot test | `packages/app/ui/core/test/canvas-slots.test.mjs:109-129` | `f7e250c36` |
| Existing plane document boundary test | `packages/app/ui/core/test/canvas-plane-takeover.test.mjs:68-79` | `f7e250c36` |
