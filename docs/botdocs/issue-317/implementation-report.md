# Implementation Report: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Ready for Review · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

This change completes `#317` on top of PR `#499` (already merged into `waldemort/rule-relaxed-batch-2026-12`).
PR `#499` fixed items 1 and 2 in `packages/sdk/src/blob-store.ts` (`dehydrate` and `checkpoint` fail closed on probe errors; `headSnapshot` checks `BlobNotFound` on HTTP 404).
This stacked change finishes item 3 in `packages/sdk/src/session-manager.ts` and adds the standalone TLA+ model `SnapshotStore.tla` with 20 TLC cases.

## What Changed and Why

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/blob-store.ts` (PR `#499`, in base) | Added `isBlobNotFound(error)`; narrowed `headSnapshot` 404 check; rethrew probe errors in `dehydrate` and `checkpoint`. | Stops transient HEAD failures and non-`BlobNotFound` 404s from overwriting a versioned epoch-0 snapshot. |
| `packages/sdk/test/local/blob-store.test.js` (PR `#499`, in base) | Added four fail-closed regression tests and `getProperties` 404 `BlobNotFound` stubs on three existing fake blob clients. | Verifies items 1 and 2 under 503, timeout, non-`BlobNotFound` 404, and recovery without changing any assertion. |
| `packages/sdk/src/session-manager.ts` (this PR) | Removed `.catch(() => null)` on `probeSnapshot` in `sweepIdleSessions`; skip before teardown on probe error; keep local folder and candidate entry; increment `evictionProbeSkips` (`evictionProbeSkipCount()`); emit warning trace. | Stops idle and drain sweeps from entering legacy dehydrate or tearing down warm handles when the store probe fails. |
| `packages/sdk/test/local/turn-lifecycle.test.js` (this PR) | Appended four new regression tests for `sweepIdleSessions` probe failures, skip counting, tracing, versioned/legacy recovery, and end-to-end `SessionBlobStore` bare 404. | Verifies item 3 with zero edits to existing tests. |
| `docs/formal/session-orchestration/SnapshotStore.tla` + packet files (this PR) | Added standalone `SnapshotStore.tla`, `tlc-templates.json` entry, 20 cases in `cases.json` and `cases.tsv`, `CORRESPONDENCE-6b1d720a-ss1.md`, `README.md` rows and assumption-discharge line, and refreshed `SHA256SUMS`. | Formally verifies the two-worker blob storage protocol across `main`, `pr499`, and `fix` without modifying existing `.tla` models. |
| `docs/botdocs/issue-317/*.md` (this PR) | Rewrote `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md` keeping PR `#499` facts and covering all three items plus the model. | Documents the complete issue `#317` solution, compatibility, tests, and TLC receipts. |

## Deviations From Specs

- Added a twentieth TLC case (`comparison.ss-main-sweep-overwrite` with `Inv_NoSweepOverwrite`) alongside `comparison.ss-main-overwrite`. It separately reproduces the two-worker idle-sweep stale overwrite from `#317`.
- No product code or test code deviated from `design-spec.md` or `impl-spec.md`.

## Test Results

All commands ran in `/workspace/tasks/pilotswarm-issue-317` on builder pod `pse-devws8` with ambient `PG*` and `AZURE_*` variables unset.

### PR `#499` Verification (Items 1 and 2, Already in Base)

| Command | Result | Detail |
|---|---|---|
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js)` | Passed | `10 passed, 0 failed` (`6` existing + `4` fail-closed tests; all `4` verified Red before PR `#499`). |

### Item 3 TDD Red (Before `session-manager.ts` Fix)

| Command | Result | Detail |
|---|---|---|
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/turn-lifecycle.test.js -t "issue 317")` | `0 passed, 4 failed` | Tests 1-3 failed (`reclaimed` was `1` instead of `0`, entered legacy dehydrate); test 4 failed (`getProperties` called `3` times instead of `1`). |

### Item 3 TDD Green and Targeted Verification

| Command | Result | Detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc` and `tsc --noEmit` exited `0`. |
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js test/local/turn-lifecycle.test.js)` | Passed | `45 passed, 0 failed` (`10` in `blob-store.test.js` + `35` in `turn-lifecycle.test.js`). |
| `(cd packages/sdk && node --test test/unit/blob-store-mi-flag.test.mjs test/unit/session-workspace-release.test.mjs)` | Passed | `45 passed, 0 failed` (`19` in `blob-store-mi-flag.test.mjs` + `26` in `session-workspace-release.test.mjs`). |
| `./docs/formal/session-orchestration/check-packet.sh` | Passed | `OK: 256 cases; SHA256SUMS OK`. |
| `node scripts/check-repository-privacy.mjs` | Passed | Zero findings. |

## TLC Formal Verification Results (`SnapshotStore.tla`)

Java 21 (`Temurin 21.0.13.1`) and `tla2tools.jar` v1.7.4 (`TLC 2.19`, SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) were installed under `/workspace/toolchains`.

### Exact Commands Run

```bash
cd /workspace/tasks/pilotswarm-issue-317/docs/formal/session-orchestration
python3 ../tlc_cases.py gen .
/workspace/toolchains/jre21/bin/java -Xmx2g -cp /workspace/toolchains/tla-1.7.4/tla2tools.jar \
  tla2sany.SANY SnapshotStore.tla
# For each SnapshotStore case in cases.tsv:
/workspace/toolchains/jre21/bin/java -Xms256m -Xmx2g -XX:+UseParallelGC \
  -cp /workspace/toolchains/tla-1.7.4/tla2tools.jar tlc2.TLC -workers 2 \
  -config <case>.cfg -metadir /tmp/ss1-results/<case>/states SnapshotStore.tla
```

### Per-Case TLC Outcomes (20 of 20 As Expected)

| Case | Expected | Exit | Generated States | Distinct States | Result |
|---|---|---:|---:|---:|---|
| `ss.safety-none` | `PASS` | `0` | 479,709 | 90,913 | Passed (0 errors) |
| `ss.safety-legacy` | `PASS` | `0` | 1,379,700 | 313,451 | Passed (0 errors) |
| `ss.safety-versioned` | `PASS` | `0` | 172,937 | 30,711 | Passed (0 errors) |
| `ss.outage-safe` | `PASS` | `0` | 385 | 105 | Passed (0 errors; nothing published) |
| `ss.drain-survives-exit` | `PASS` | `0` | 470,076 | 111,953 | Passed (0 errors) |
| `comparison.ss-main-overwrite` | `safety` | `12` | 1,783 | 840 | Expected violation: `Inv_VersionedNeverReplaced` |
| `comparison.ss-main-sweep-overwrite` | `safety` | `12` | 41,468 | 16,165 | Expected violation: `Inv_NoSweepOverwrite` (8-state two-worker trace) |
| `comparison.ss-pr499-store-safe` | `PASS` | `0` | 1,701,415 | 380,890 | Passed (0 errors) |
| `comparison.ss-pr499-sweep-swallows` | `safety` | `12` | 179 | 96 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-fail-open-dehydrate` | `safety` | `12` | 18 | 10 | Expected violation: `Inv_NoDehydrateUploadAfterFail` |
| `fault.ss-fail-open-checkpoint` | `safety` | `12` | 12 | 8 | Expected violation: `Inv_NoCheckpointUploadAfterFail` |
| `fault.ss-any-404-absent` | `safety` | `12` | 8 | 6 | Expected violation: `Inv_NoOther404Absent` |
| `fault.ss-swallow-sweep-probe` | `safety` | `12` | 191 | 76 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-no-cas-condition` | `safety` | `12` | 902 | 391 | Expected violation: `Inv_CasProtectsVersionedHead` |
| `fault.ss-hydrate-uncommitted` | `safety` | `12` | 36 | 27 | Expected violation: `Inv_HydrateOnlyCommitted` |
| `wit.ss-stale-unmarked-skipped` | `safety` | `12` | 7,436 | 2,704 | Expected witness: `W_NoStaleUnmarkedSkipped` |
| `wit.ss-cas-rejected` | `safety` | `12` | 664 | 315 | Expected witness: `W_NoCasRejected` |
| `wit.ss-hydrated-committed` | `safety` | `12` | 48 | 32 | Expected witness: `W_NoHydratedCommitted` |
| `wit.ss-outage-no-publish` | `safety` | `12` | 2 | 2 | Expected design-limit witness: `W_NoOutageBlock` |
| `wit.ss-drain-legacy-lost` | `safety` | `12` | 730 | 322 | Expected design-limit witness: `W_NoDrainLegacyLoss` |

### Fault-Flag Isolation Cross-Check

Each fault flag was also run against all other guard invariants to verify it breaks only its own guard:

| Fault Flag | Other Guard Invariants Checked | Exit | Generated States | Distinct States |
|---|---|---:|---:|---:|
| `fail-open-dehydrate` | `Checkpoint`, `Other404`, `Sweep`, `Cas`, `Hydrate` | `0` | 965,657 | 246,941 |
| `fail-open-checkpoint` | `Dehydrate`, `Other404`, `Sweep`, `Cas`, `Hydrate` | `0` | 901,538 | 235,886 |
| `any-404-absent` | `Dehydrate`, `Checkpoint`, `Sweep`, `Cas`, `Hydrate` | `0` | 2,809,239 | 682,602 |
| `swallow-sweep-probe` | `Dehydrate`, `Checkpoint`, `Other404`, `Cas`, `Hydrate`, `Versioned`, `TurnLost` | `0` | 75,822 | 13,383 |
| `no-cas-condition` | `Dehydrate`, `Checkpoint`, `Other404`, `Sweep`, `Hydrate` | `0` | 9,479 | 2,189 |
| `hydrate-uncommitted` | `Dehydrate`, `Checkpoint`, `Other404`, `Sweep`, `Cas`, `Versioned`, `TurnLost` | `0` | 3,021 | 1,153 |

## Review Rounds

| Round | Verdict | Findings and Resolution |
|---|---|---|
| PR `#499` Round 1 (in base) | Approved (`0` blockers, `3` minor) | Verified `@azure/storage-blob` `details.errorCode` shape, caller paths, compatibility, and tests; applied doc notes on drain trade-off and `{ statusCode: 503, code: "BlobNotFound" }`. |
| Stacked PR Round 1 | Pending | Submitted for independent review. |

## Compatibility

- No public SDK export, method signature, `sweepIdleSessions` return type, event shape, blob name, metadata format, SQL migration, or orchestration version changed.
- `SessionManager.evictionProbeSkipCount()` is purely additive.
- `CHANGELOG.md` was not edited.
- Existing models `RuntimeLoss.tla`, `WorkerShutdown.tla`, `SnapshotWarmDrop.tla`, and `TurnCommit.tla` were not edited.
- No existing tests were edited or deleted in this stacked PR (four new regression tests were appended to `packages/sdk/test/local/turn-lifecycle.test.js`).

### Rules Relaxed for This Change

| Rule | Why Needed | Exact Files and Edits | Approval |
|---|---|---|---|
| `existing-test-edit` (PR `#499`, already in base `waldemort/rule-relaxed-batch-2026-12`) | Three existing tests in `packages/sdk/test/local/blob-store.test.js` used fake blob clients without `getProperties`, which previously passed only because `dehydrate` swallowed `TypeError`. | `packages/sdk/test/local/blob-store.test.js` lines 31-51, 85-96, and 115-133: added `getProperties()` throwing `{ statusCode: 404, code: "BlobNotFound" }`. Zero assertions changed. | Approved by Affan Dar on 2026-12-11 (PST) for items 1 and 2 of `#317`. |
| `existing-test-edit` (this stacked PR, item 3) | Authorized only if an existing test pinned the old `sweepIdleSessions` fail-open probe behavior. None did, so zero existing tests were edited in this PR. | None in this PR (new regression tests only). | Approved by Affan Dar on 2026-12-12 (PST) in the Blackfinger session that started this run. |

## Changelog entry

- **Blob store and idle sweep fail-closed snapshot probes (`#317`).** `SessionBlobStore.dehydrate()` and `SessionBlobStore.checkpoint()` rethrow probe failures and keep local files; `headSnapshot()` requires `BlobNotFound` on HTTP 404; `SessionManager.sweepIdleSessions()` skips unmarked sessions on probe failure, keeps local state, counts skips via `evictionProbeSkipCount()`, and traces a warning. Added the `SnapshotStore.tla` formal model with 20 TLC cases.

## Follow-ups

1. Optional `#317` item 4: make legacy `dehydrate` and `checkpoint` uploads conditional (`ifMatch` / `ifNoneMatch: "*"`) to close the probe-to-upload race after a clean absent/legacy probe.
2. Optionally narrow the `try` block in `SessionBlobStore.dehydrate` so a local `fs.rmSync(sessionDir)` failure logs as a local-release error rather than a probe failure.
