# Implementation Report: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Implemented and Reviewed · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

This change completes `#317` on top of PR `#499` (already merged into `waldemort/rule-relaxed-batch-2026-12`).
PR `#499` fixed items 1 and 2 in `packages/sdk/src/blob-store.ts`.
This stacked change finishes item 3 in `packages/sdk/src/session-manager.ts` and adds the standalone TLA+ model `SnapshotStore.tla` with 26 TLC cases.

## What Changed and Why

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/blob-store.ts` (PR `#499`, in base) | Added `isBlobNotFound(error)`; narrowed `headSnapshot` 404 check; rethrew probe errors in `dehydrate` and `checkpoint`. | Stops transient HEAD failures and non-`BlobNotFound` 404s from overwriting a versioned epoch-0 snapshot. |
| `packages/sdk/test/local/blob-store.test.js` (PR `#499`, in base) | Added four fail-closed regression tests and `getProperties` 404 `BlobNotFound` stubs on three existing fake blob clients. | Verifies items 1 and 2 under 503, timeout, non-`BlobNotFound` 404, and recovery without changing any assertion. |
| `packages/sdk/src/session-manager.ts` (this PR) | Checked `_legacyPublishBlocker` before probing; removed `.catch(() => null)` on `probeSnapshot` in `sweepIdleSessions`; skip clean unmarked sessions before teardown on probe error; increment `evictionProbeSkips` (`evictionProbeSkipCount()`); emit warning trace. | Stops idle and drain sweeps from entering legacy dehydrate on probe failure while preserving dirty/cut reclaim and workspace release during outages. |
| `packages/sdk/test/local/turn-lifecycle.test.js` (this PR) | Appended five new regression tests for `sweepIdleSessions` probe failures, skip counting, tracing, versioned and legacy recovery, bare 404 end-to-end, and dirty-dir reclaim without probing. | Verifies item 3 with zero edits to existing tests. |
| `docs/formal/session-orchestration/SnapshotStore.tla` + packet files (this PR) | Added standalone `SnapshotStore.tla`, `tlc-templates.json` entry, 26 cases in `cases.json` and `cases.tsv`, `CORRESPONDENCE-c953b0eb-ss1.md`, `README.md` rows and assumption-discharge line, and refreshed `SHA256SUMS`. | Formally verifies the two-worker blob storage protocol and fault isolation across `main`, `pr499`, and `fix`. |
| `docs/botdocs/issue-317/*.md` (this PR) | Rewrote all four docs preserving PR `#499` facts and covering item 3, the formal model, and review rounds. | Documents the complete issue `#317` solution, compatibility, tests, and TLC receipts. |

## Deviations From Specs

- Added `comparison.ss-main-sweep-overwrite` (`Inv_NoSweepOverwrite`) alongside `comparison.ss-main-overwrite` to reproduce the two-worker sweep overwrite separately from the direct checkpoint path.
- After Review Round 1, moved `_legacyPublishBlocker` before probing in `sweepIdleSessions` with test 5 and matching `IdleSweepLocalDelete`. Encoded all six fault-isolation checks as `ss.iso-*` packet cases.

## Test Results

All commands ran in `/workspace/tasks/pilotswarm-issue-317` on builder pod `pse-devws8` with ambient `PG*` and `AZURE_*` variables unset.

### PR `#499` TDD Red and Verification (Items 1 and 2, Already in Base)

| Command | Result | Detail |
|---|---|---|
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js)` (before PR `#499` fix) | `6 passed, 4 failed` | All four PR `#499` regression tests failed for the expected pre-fix reasons (resolved and uploaded on 503/timeout; returned absent on bare 404). |
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js)` (after PR `#499` fix) | Passed | `10 passed, 0 failed` (`6` existing + `4` new tests). |

### Item 3 TDD Red (Before `session-manager.ts` Fixes)

| Command | Result | Detail |
|---|---|---|
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/turn-lifecycle.test.js -t "issue 317")` | `0 passed, 4 failed` | Tests 1-3 returned `1` and entered legacy dehydrate; test 4 called `getProperties` `3` times instead of `1`. |
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/turn-lifecycle.test.js -t "reclaims a dirty unmarked dir")` | `0 passed, 1 failed` | Failed before pre-probe blocker fix: returned `0` and called `probeSnapshot` instead of deleting locally. |

### Item 3 TDD Green and Targeted Verification

| Command | Result | Detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc` and `tsc --noEmit` exited `0`. |
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js test/local/turn-lifecycle.test.js)` | Passed | `46 passed, 0 failed` (`10` in `blob-store.test.js` + `36` in `turn-lifecycle.test.js`). |
| `(cd packages/sdk && node --test test/unit/blob-store-mi-flag.test.mjs test/unit/session-workspace-release.test.mjs)` | Passed | `45 passed, 0 failed` (`19` in `blob-store-mi-flag.test.mjs` + `26` in `session-workspace-release.test.mjs`). |
| `./docs/formal/session-orchestration/check-packet.sh` | Passed | `OK: 262 cases; SHA256SUMS OK`. |
| `node scripts/check-repository-privacy.mjs` | Passed | `3,344` indexed files; `0` findings. |

## TLC Formal Verification Results (`SnapshotStore.tla`)

Java 21 (`Temurin 21.0.13.1`) and `tla2tools.jar` v1.7.4 (`TLC 2.19`, SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) are installed under `/workspace/toolchains`.

### Exact Commands Run

```bash
cd /workspace/tasks/pilotswarm-issue-317/docs/formal/session-orchestration
python3 ../tlc_cases.py gen .
/workspace/toolchains/jre21/bin/java -Xmx2g -cp /workspace/toolchains/tla-1.7.4/tla2tools.jar \
  tla2sany.SANY SnapshotStore.tla
# For each SnapshotStore case in cases.tsv (26 cases):
/workspace/toolchains/jre21/bin/java -Xms256m -Xmx2g -XX:+UseParallelGC \
  -cp /workspace/toolchains/tla-1.7.4/tla2tools.jar tlc2.TLC -workers 2 \
  -config <case>.cfg -metadir /tmp/ss1-results-r2/<case>/states SnapshotStore.tla
```

### Per-Case TLC Outcomes (26 of 26 As Expected)

| Case | Expected | Exit | Generated States | Distinct States | Result |
|---|---|---:|---:|---:|---|
| `ss.safety-none` | `PASS` | `0` | 126,455 | 21,587 | Passed (0 errors) |
| `ss.safety-legacy` | `PASS` | `0` | 1,210,071 | 255,829 | Passed (0 errors) |
| `ss.safety-versioned` | `PASS` | `0` | 172,937 | 30,711 | Passed (0 errors) |
| `ss.outage-safe` | `PASS` | `0` | 385 | 105 | Passed (0 errors; nothing published) |
| `ss.drain-survives-exit` | `PASS` | `0` | 457,841 | 101,755 | Passed (0 errors) |
| `comparison.ss-main-overwrite` | `safety` | `12` | 1,482 | 698 | Expected violation: `Inv_VersionedNeverReplaced` |
| `comparison.ss-main-sweep-overwrite` | `safety` | `12` | 44,631 | 16,138 | Expected violation: `Inv_NoSweepOverwrite` (8-state two-worker trace) |
| `comparison.ss-pr499-store-safe` | `PASS` | `0` | 1,737,931 | 380,890 | Passed (0 errors) |
| `comparison.ss-pr499-sweep-swallows` | `safety` | `12` | 208 | 104 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-fail-open-dehydrate` | `safety` | `12` | 18 | 10 | Expected violation: `Inv_NoDehydrateUploadAfterFail` |
| `fault.ss-fail-open-checkpoint` | `safety` | `12` | 12 | 8 | Expected violation: `Inv_NoCheckpointUploadAfterFail` |
| `fault.ss-any-404-absent` | `safety` | `12` | 8 | 6 | Expected violation: `Inv_NoOther404Absent` |
| `fault.ss-swallow-sweep-probe` | `safety` | `12` | 238 | 88 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-no-cas-condition` | `safety` | `12` | 898 | 364 | Expected violation: `Inv_CasProtectsVersionedHead` |
| `fault.ss-hydrate-uncommitted` | `safety` | `12` | 36 | 27 | Expected violation: `Inv_HydrateOnlyCommitted` |
| `ss.iso-fail-open-dehydrate` | `PASS` | `0` | 945,622 | 233,006 | Passed (breaks no other guard) |
| `ss.iso-fail-open-checkpoint` | `PASS` | `0` | 898,810 | 227,111 | Passed (breaks no other guard) |
| `ss.iso-any-404-absent` | `PASS` | `0` | 3,195,831 | 754,984 | Passed (breaks no other guard) |
| `ss.iso-swallow-sweep-probe` | `PASS` | `0` | 76,506 | 13,383 | Passed (breaks no other guard/store safety) |
| `ss.iso-no-cas-condition` | `PASS` | `0` | 7,613 | 1,709 | Passed (breaks no other guard) |
| `ss.iso-hydrate-uncommitted` | `PASS` | `0` | 2,093 | 737 | Passed (breaks no other guard/store safety) |
| `wit.ss-stale-unmarked-skipped` | `safety` | `12` | 6,691 | 2,302 | Expected witness: `W_NoStaleUnmarkedSkipped` |
| `wit.ss-cas-rejected` | `safety` | `12` | 713 | 303 | Expected witness: `W_NoCasRejected` |
| `wit.ss-hydrated-committed` | `safety` | `12` | 45 | 31 | Expected witness: `W_NoHydratedCommitted` |
| `wit.ss-outage-no-publish` | `safety` | `12` | 2 | 2 | Expected design-limit witness: `W_NoOutageBlock` |
| `wit.ss-drain-legacy-lost` | `safety` | `12` | 686 | 292 | Expected design-limit witness: `W_NoDrainLegacyLoss` |

## Review Rounds

| Round | Verdict | Findings and Resolution |
|---|---|---|
| PR `#499` Round 1 (in base) | Approved (`0` blockers, `3` minor) | 1. **Drain sweep retry trade-off (`design-spec.md`):** Noted that `gracefulShutdown` (`sweepIdleSessions(1)`) does not retry.<br>2. **Missing fourth negative case (`test-spec.md`, `impl-spec.md`):** Added `{ statusCode: 503, code: "BlobNotFound" }`.<br>3. **`fs.rmSync` inside `dehydrate` probe `try` block (`blob-store.ts`):** Recorded as follow-up. |
| Stacked PR Round 1 | Changes required (`3` blockers, `2` important, `3` minor) | Fixed all 8 findings: (1) re-bound all `session-manager.ts` lines to HEAD `c953b0eb` in `CORRESPONDENCE-c953b0eb-ss1.md` and `README.md`; (2) mapped all `cases.json` entries to existing packet `mode`/`meaning` taxonomy and fixed README counts; (3) restored all PR `#499` facts across the four docs; (4) aligned `design-spec.md` trace table and `comparison.ss-main-overwrite` note with actual TLC counterexamples; (5) checked `_legacyPublishBlocker` before probing in `sweepIdleSessions` with test 5 and model update; (6) encoded 6 `ss.iso-*` fault-isolation hold cases in `cases.json`/`cases.tsv`; (7) labeled `CommitWrite` 409/412 idle return as `Model simplification` in `CORRESPONDENCE`; (8) widened `drainLegacyLost` in `WorkerExit` to include stale legacy blobs. |
| Stacked PR Round 2 | Approved (`0` blockers, `2` minor) | Verified all 8 Round 1 fixes, HEAD line citations, packet taxonomy, 26/26 TLC cases, and compatibility. Applied both minor wording notes in `design-spec.md` before publish (multi-worker TLC trace note and `clean unmarked folders` in the outage row). |

## Compatibility

- No public SDK export, method signature, `sweepIdleSessions` return type, event shape, blob name, metadata format, SQL migration, or orchestration version changed.
- `SessionManager.evictionProbeSkipCount()` is purely additive.
- `CHANGELOG.md` was not edited.
- Existing models `RuntimeLoss.tla`, `WorkerShutdown.tla`, `SnapshotWarmDrop.tla`, and `TurnCommit.tla` were not edited.
- No existing tests were edited or deleted in this stacked PR (five new regression tests were appended to `packages/sdk/test/local/turn-lifecycle.test.js`).

### Rules Relaxed for This Change

| Rule | Why Needed | Exact Files and Edits | Approval |
|---|---|---|---|
| `existing-test-edit` (PR `#499`, already in base `waldemort/rule-relaxed-batch-2026-12`) | Three existing tests in `packages/sdk/test/local/blob-store.test.js` used fake blob clients without `getProperties`, which previously passed only because `dehydrate` swallowed `TypeError`. | `packages/sdk/test/local/blob-store.test.js` lines 31-51, 85-96, and 115-133: added `getProperties()` throwing `{ statusCode: 404, code: "BlobNotFound" }`. Zero assertions changed. | Approved by Affan Dar on 2026-12-11 (PST) for items 1 and 2 of `#317`. |
| `existing-test-edit` (this stacked PR, item 3) | Authorized only if an existing test pinned the old `sweepIdleSessions` fail-open probe behavior. None did, so zero existing tests were edited in this PR. | None in this PR (new regression tests only). | Approved by Affan Dar on 2026-12-12 (PST) in the Blackfinger session that started this run. |

### Stacked PR Verification Commands (`origin/waldemort/rule-relaxed-batch-2026-12...HEAD`)

```bash
git diff --stat origin/waldemort/rule-relaxed-batch-2026-12...HEAD
git diff origin/waldemort/rule-relaxed-batch-2026-12...HEAD -- packages/sdk/test/
```

Zero lines were deleted or modified in any existing test in this stacked PR (`packages/sdk/test/local/turn-lifecycle.test.js` has only appended lines for the 5 new regression tests).

### PR `#499` Verification Commands and Exact Edited Test Lines (In Base)

```bash
git diff --stat origin/main...80526dcd3 -- packages/sdk/test/local/blob-store.test.js
git diff origin/main...80526dcd3 -- packages/sdk/test/local/blob-store.test.js
```

Exact additions inside existing tests in `packages/sdk/test/local/blob-store.test.js` (0 lines deleted; 18 lines added across three fake clients, 6 identical lines each at hunks `@@ -32,4 +32,10 @@`, `@@ -86,4 +92,10 @@`, and `@@ -116,4 +128,10 @@`):

```js
                    async getProperties() {
                        throw Object.assign(new Error("BlobNotFound"), {
                            statusCode: 404,
                            code: "BlobNotFound",
                        });
                    },
```

## Changelog entry

- **Blob store and idle sweep fail-closed snapshot probes (`#317`).** `SessionBlobStore.dehydrate()` and `checkpoint()` rethrow probe failures and keep local files. `headSnapshot()` requires `BlobNotFound` on HTTP 404. `SessionManager.sweepIdleSessions()` skips clean unmarked sessions on probe failure, counts skips via `evictionProbeSkipCount()`, and traces a warning. Blocked dirty or cut folders still reclaim locally without probing. Added `SnapshotStore.tla` with 26 TLC cases.

## Follow-ups

1. Optional `#317` item 4: make legacy `dehydrate` and `checkpoint` uploads conditional (`ifMatch` / `ifNoneMatch: "*"`) to close the probe-to-upload race after a clean absent/legacy probe.
2. Optionally narrow the `try` block in `SessionBlobStore.dehydrate` so a local `fs.rmSync(sessionDir)` failure logs as a local-release error rather than a probe failure.
