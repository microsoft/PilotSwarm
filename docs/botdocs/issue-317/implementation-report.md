# Implementation Report: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Implemented and Reviewed · PR `#505` is merged; this branch includes main at `e5785173a` · Issue: Fixes `#317`

## Summary

This change completes `#317` on top of PR `#499` (already merged into `waldemort/rule-relaxed-batch-2026-12`).
PR `#499` fixed items 1 and 2 in `packages/sdk/src/blob-store.ts`.
This stacked change finishes item 3 in `packages/sdk/src/session-manager.ts` and adds the standalone TLA+ model `SnapshotStore.tla` with 26 TLC cases.
A second pass widened the model to 63 cases and found a further defect; two findings stay open. See "Second Pass: Hostile Environment".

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

## Second Pass: Hostile Environment

Open findings come first, because this change does not fix them.

| Open finding | What can happen | Why it is open |
|---|---|---|
| F1b | The turn preamble's discard of an unsaved first turn's folder stops part-way. The next turn then starts on the remainder, or the sweep uploads it. | The delete is in `session-lifecycle.ts`. This pass may edit only `blob-store.ts` and `session-manager.ts`. |
| F2 (item 4) | A legacy upload after a stale probe replaces a versioned commit. | The owner asked this pass to model it and report it, not to fix it. |

The second pass states six promises to the user, widens the model's environment, and runs every case again.
It found one defect class (F1), fixed here at four code sites, and it confirmed item 4 with a trace.
The design spec holds the promises, the traces as step tables, and the design limits.

### What Each Transition Found

| Transition | What the model found | What was done |
|---|---|---|
| (a) An upload lands and its reply is lost | No promise breaks. | No code change. 4 pass cases and 3 witnesses. |
| (b) A crash after an upload landed, or after a local delete started | A crash before the marker, after the marker, or before the local delete breaks no promise. A crash inside a local delete leaves a partial folder (F1). | F1 fixed at four sites. 4 pass cases and 3 witnesses. |
| (c) A hydrate that dies part-way | Its delete of the old folder could leave a partial folder with no sentinel (F1). The preamble's own discard has the same shape (F1b). | F1 fixed. F1b open, with a skipped test and 3 model cases. |
| (d) A stale probe | A versioned commit between a legacy path's probe and its upload is replaced (F2). | Modelled and reported. Open, with a skipped test and 2 model cases. |

### Findings

| Id | Title | Verdict | Fixed here | Test |
|---|---|---|---|---|
| F1 | A local delete or in-place extract that stops part-way leaves a partial folder that looks clean. The next turn trusts it, or the sweep uploads it. | Real defect | Yes, at four sites | Tests 1 to 4 of `snapshot-hostile-environment.test.js` |
| F1b | The same at the preamble's discard of an untrusted folder, when the store is empty. | Real defect | No | Skipped test `OPEN F1b` |
| F2 | Item 4: a legacy upload after a stale probe replaces a versioned commit. | Real defect | No, by instruction | Skipped test `OPEN F2 (item 4)` |
| DL-A | The store wins over an unmarked local folder. | Design limit | Not applicable | Witness `wit.ss-store-wins-over-local` |
| DL-B | A commit replaces a legacy blob that appeared during its turn. | Design limit | Not applicable | Witness `wit.ss-legacy-upload-under-fresh-turn` |
| ME-1 | The warm rule of the model first compared the folder's content with the head. The code compares the marker's hash. | Model error | Corrected before the final run | `comparison.ss-item3-tear-swap` failed to fail; it fails now |

Severity of F1: a turn can silently run on, and save, a conversation that lost files.
The trigger is narrow: a recursive delete must stop after it removed the sentinel and before it removed `workspace.yaml`.
A killed process or a late writer can cause that stop.
F1 does not come from the fix of the first pass; the deletes are older.

### What Changed in the Second Pass

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/blob-store.ts` | `removeLocalSessionDir` and `swapInSessionDir`: a delete or a replace of the session folder starts with one rename. `dehydrate`, `hydrateSnapshot` and the legacy `hydrate` use them. The legacy `hydrate` extracts into a temp root. 22 `// TLA+:` comments. | Fixes F1 at three sites. The comments tie the code to the model. |
| `packages/sdk/src/session-manager.ts` | `_removeLocalSessionDir` for the sweep's four local deletes and the checkpoint fallback. The sweep reaps `.ps-evict-` folders that a delete moved away and did not finish. 16 `// TLA+:` comments. | Fixes F1 at the sweep. |
| `packages/sdk/test/local/snapshot-hostile-environment.test.js` | New file: four regressions and two skipped tests for the open findings. | Each active test failed at `368ceb329`. No existing test was edited. |
| `docs/formal/session-orchestration/SnapshotStore.tla` | Six promise invariants, content lineage, the marker hash, partial folders, the hostile transitions, mode `item3`. | The wider model. |
| Packet files | 37 cases, `CORRESPONDENCE-07da727c-ss2.md`, README sections, `SHA256SUMS`. | Binding and results. |

The fix changes no public export, no stored format, no blob name, no migration and no orchestration version.
One behavior differs on purpose: a folder that could not be fully deleted now stays under a `.ps-evict-` or `.ps-hydrate-` name until the next sweep.

### Red and Green

| Command | Result | Detail |
|---|---|---|
| `vitest run test/local/snapshot-hostile-environment.test.js` at `368ceb329` with the new test file | `0 passed, 4 failed, 2 skipped` | Test 1: `events.jsonl` held `unsaved turn t2`. Test 2: `events.jsonl` was missing. Tests 3 and 4: the partial folder existed. |
| The same file with the two skips removed | The two open tests failed | F1b: the preamble returned `warm`, not `fresh`. F2: the head's version was `0`, not `1`. |
| `vitest run test/local/snapshot-hostile-environment.test.js test/local/blob-store.test.js test/local/turn-lifecycle.test.js` at `07da727c3` | Passed | `50 passed, 2 skipped` in 3 files: 4 new, 10 in `blob-store.test.js`, 36 in `turn-lifecycle.test.js`. |
| `npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk` | Passed | Both exited `0`. |
| `node --test test/unit/blob-store-mi-flag.test.mjs test/unit/session-workspace-release.test.mjs` | Passed | `45 passed, 0 failed`. |
| `./docs/formal/session-orchestration/check-packet.sh` | Passed | `OK: 299 cases; SHA256SUMS OK`. |
| `node scripts/check-repository-privacy.mjs` | Passed | `3,370` indexed files; `0` findings. |

### TLC Results of the Second Pass (All 63 `SnapshotStore` Cases)

The run used a copy of the folder cut to the 63 `SnapshotStore` cases, at code head `07da727c3`.
Every run was exhaustive: `30` cases ended with `Model checking completed. No error has been found.`, and `33` stopped at their expected violation.
No case was a simulation, a depth-bounded run, or a timeout. Result: 63 of 63 as expected, 0 PARTIAL, 0 VOID.

```bash
P=/workspace/runs/ss2/final/packet && mkdir -p $P && cp docs/formal/session-orchestration/* docs/formal/tlc_cases.py $P/
cd $P && rm -f *.cfg && awk -F'\t' '$3=="SnapshotStore"' cases.tsv > cases.cut && mv cases.cut cases.tsv
sha256sum $(awk '{print $2}' SHA256SUMS) > SHA256SUMS
TLA_TOOLS=/workspace/toolchains/tla-1.7.4 TLC_CASE_SECONDS=900 ./run-tlc.sh /workspace/runs/ss2/final/out
# run-tlc.sh runs SANY, then for each case:
# java -Xms256m -Xmx2g -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC -workers 2 -config <case>.cfg -metadir <out>/<case>/states SnapshotStore.tla
```

The state counts of the 26 first-pass cases differ from the first pass's table above.
The model now has more history variables and one more step between a legacy probe and its upload.
With `-workers 2`, the counts of a case that stops at a violation can differ between runs; its verdict does not.

| Case | Expected | Exit | Generated States | Distinct States | Result |
|---|---|---:|---:|---:|---|
| `ss.safety-none` | `PASS` | `0` | 140,199 | 45,149 | Passed (0 errors) |
| `ss.safety-legacy` | `PASS` | `0` | 1,018,086 | 410,580 | Passed (0 errors) |
| `ss.safety-versioned` | `PASS` | `0` | 115,494 | 38,410 | Passed (0 errors) |
| `ss.outage-safe` | `PASS` | `0` | 433 | 153 | Passed (0 errors) |
| `ss.drain-survives-exit` | `PASS` | `0` | 732,783 | 298,132 | Passed (0 errors) |
| `comparison.ss-main-overwrite` | `safety` | `12` | 3,171 | 1,746 | Expected violation: `Inv_VersionedNeverReplaced` |
| `comparison.ss-main-sweep-overwrite` | `safety` | `12` | 65,360 | 32,796 | Expected violation: `Inv_NoSweepOverwrite` |
| `comparison.ss-pr499-store-safe` | `PASS` | `0` | 1,484,562 | 615,141 | Passed (0 errors) |
| `comparison.ss-pr499-sweep-swallows` | `safety` | `12` | 140 | 75 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-fail-open-dehydrate` | `safety` | `12` | 62 | 39 | Expected violation: `Inv_NoDehydrateUploadAfterFail` |
| `fault.ss-fail-open-checkpoint` | `safety` | `12` | 55 | 37 | Expected violation: `Inv_NoCheckpointUploadAfterFail` |
| `fault.ss-any-404-absent` | `safety` | `12` | 8 | 5 | Expected violation: `Inv_NoOther404Absent` |
| `fault.ss-swallow-sweep-probe` | `safety` | `12` | 138 | 71 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-no-cas-condition` | `safety` | `12` | 570 | 312 | Expected violation: `Inv_CasProtectsVersionedHead` |
| `fault.ss-hydrate-uncommitted` | `safety` | `12` | 42 | 33 | Expected violation: `Inv_HydrateOnlyCommitted` |
| `ss.iso-fail-open-dehydrate` | `PASS` | `0` | 816,569 | 326,131 | Passed (0 errors) |
| `ss.iso-fail-open-checkpoint` | `PASS` | `0` | 820,239 | 318,789 | Passed (0 errors) |
| `ss.iso-any-404-absent` | `PASS` | `0` | 8,175,908 | 3,325,884 | Passed (0 errors) |
| `ss.iso-swallow-sweep-probe` | `PASS` | `0` | 57,565 | 19,810 | Passed (0 errors) |
| `ss.iso-no-cas-condition` | `PASS` | `0` | 10,757 | 3,471 | Passed (0 errors) |
| `ss.iso-hydrate-uncommitted` | `PASS` | `0` | 2,473 | 1,051 | Passed (0 errors) |
| `wit.ss-stale-unmarked-skipped` | `safety` | `12` | 3,896 | 1,853 | Expected violation: `W_NoStaleUnmarkedSkipped` |
| `wit.ss-cas-rejected` | `safety` | `12` | 547 | 299 | Expected violation: `W_NoCasRejected` |
| `wit.ss-hydrated-committed` | `safety` | `12` | 45 | 32 | Expected violation: `W_NoHydratedCommitted` |
| `wit.ss-outage-no-publish` | `safety` | `12` | 2 | 2 | Expected violation: `W_NoOutageBlock` |
| `wit.ss-drain-legacy-lost` | `safety` | `12` | 510 | 269 | Expected violation: `W_NoDrainLegacyLoss` |
| `ss.hostile-reply-lost-none` | `PASS` | `0` | 435,861 | 131,647 | Passed (0 errors) |
| `ss.hostile-reply-lost-legacy` | `PASS` | `0` | 2,959,906 | 1,092,195 | Passed (0 errors) |
| `ss.hostile-reply-lost-versioned` | `PASS` | `0` | 283,900 | 88,212 | Passed (0 errors) |
| `ss.hostile-reply-lost-local-only` | `PASS` | `0` | 2,108,962 | 777,666 | Passed (0 errors) |
| `ss.hostile-crash-none` | `PASS` | `0` | 1,932,058 | 581,368 | Passed (0 errors) |
| `ss.hostile-crash-legacy` | `PASS` | `0` | 7,014,603 | 2,509,906 | Passed (0 errors) |
| `ss.hostile-crash-versioned` | `PASS` | `0` | 826,596 | 244,613 | Passed (0 errors) |
| `ss.hostile-crash-local-only` | `PASS` | `0` | 4,316,253 | 1,534,467 | Passed (0 errors) |
| `ss.hostile-tear-none` | `PASS` | `0` | 148,047 | 45,149 | Passed (0 errors) |
| `ss.hostile-tear-legacy` | `PASS` | `0` | 1,140,322 | 437,932 | Passed (0 errors) |
| `ss.hostile-tear-versioned` | `PASS` | `0` | 122,049 | 38,410 | Passed (0 errors) |
| `ss.hostile-tear-local-only` | `PASS` | `0` | 799,730 | 307,480 | Passed (0 errors) |
| `ss.hostile-all-none` | `PASS` | `0` | 12,145,801 | 3,531,908 | Passed (0 errors) |
| `ss.hostile-all-legacy` | `PASS` | `0` | 30,070,239 | 10,144,787 | Passed (0 errors) |
| `ss.hostile-all-versioned` | `PASS` | `0` | 3,252,697 | 928,320 | Passed (0 errors) |
| `ss.hostile-all-local-only` | `PASS` | `0` | 17,858,980 | 5,950,501 | Passed (0 errors) |
| `ss.hostile-stale-probe-versioned` | `PASS` | `0` | 161,379 | 38,410 | Passed (0 errors) |
| `open.ss-stale-probe-legacy` | `safety` | `12` | 28,310 | 10,743 | Expected violation: `Inv_NoSweepOverwrite` |
| `open.ss-stale-probe-local-only` | `safety` | `12` | 1,760 | 759 | Expected violation: `Inv_VersionedNeverReplaced` |
| `open.ss-tear-discard-none` | `safety` | `12` | 205 | 99 | Expected violation: `Inv_TurnBaseSaved` |
| `open.ss-tear-discard-published` | `safety` | `12` | 473 | 232 | Expected violation: `Inv_StoreNeverTorn` |
| `open.ss-tear-discard-local-only` | `safety` | `12` | 240 | 130 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-item3-tear-swap` | `safety` | `12` | 2,636 | 1,238 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-item3-tear-extract` | `safety` | `12` | 117 | 79 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-item3-tear-delete` | `safety` | `12` | 726 | 366 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-item3-tear-sweep` | `safety` | `12` | 143 | 73 | Expected violation: `Inv_TurnBaseSaved` |
| `fault.ss-torn-local-replace` | `safety` | `12` | 146 | 91 | Expected violation: `Inv_TurnBaseSaved` |
| `ss.iso-torn-local-replace` | `PASS` | `0` | 33,265,333 | 12,583,896 | Passed (0 errors) |
| `wit.ss-commit-reply-lost` | `safety` | `12` | 78 | 41 | Expected violation: `W_NoCommitReplyLost` |
| `wit.ss-recovered-by-turn-key` | `safety` | `12` | 244 | 115 | Expected violation: `W_NoRecoveredCommitted` |
| `wit.ss-legacy-reply-lost` | `safety` | `12` | 73 | 49 | Expected violation: `W_NoLegacyReplyLost` |
| `wit.ss-crash-after-marker` | `safety` | `12` | 82 | 42 | Expected violation: `W_NoCrashAfterMarker` |
| `wit.ss-crash-before-local-delete` | `safety` | `12` | 278 | 157 | Expected violation: `W_NoCrashBeforeLocalDelete` |
| `wit.ss-crash-before-marker` | `safety` | `12` | 30 | 21 | Expected violation: `W_NoCrashBeforeMarker` |
| `wit.ss-torn-left` | `safety` | `12` | 35 | 23 | Expected violation: `W_NoTornLeft` |
| `wit.ss-store-wins-over-local` | `safety` | `12` | 1,436 | 694 | Expected violation: `Inv_NoCopyDeletedEver` |
| `wit.ss-legacy-upload-under-fresh-turn` | `safety` | `12` | 2,142 | 1,047 | Expected violation: `Inv_SavedTurnsKept` |

### Model-to-Code Review of the Second Pass

A reviewer from another model family (GPT-6.2 Sol) compared the model, the correspondence file and the code diff.
Its verdict was "changes required", with 11 findings. This table gives what was done with each.

| # | Reviewer's finding | Disposition |
|---|---|---|
| 1 | The sweep reaps hydrate temp roots older than one hour, so a hydrate that still extracts after one hour can swap in a damaged folder. | Not fixed. The reaper is older than this pass; the legacy `hydrate` now uses a temp root too. Recorded as not modelled. |
| 2 | If the saved result cannot be read after a restore, the turn runs again and is saved twice. | The code chooses this on purpose. Recorded as not modelled; promise P6 does not hold on that path. |
| 3 | A commit replaces a different legacy blob that another worker uploaded during the turn. | The same as design limit DL-B; the witness starts from an empty store. Recorded. |
| 4 | With the first version of the fix, a failed legacy download kept stale local files. | Fixed: the legacy `hydrate` removes the stale folder first, as before, now through one rename. |
| 5 | The tests injected the failure only at the old delete path. | Fixed: the helper also fails the delete of the moved folder, and each test asserts that the failure fired. |
| 6 to 9 | Steps that the model joins or leaves out. Examples: retry loops, gates of the sweep, a version 0 marker after a legacy hydrate, the checkpoint fallback delete. | The fallback delete, the legacy hydrate on any head, and the restore of an own commit are now in the model. The others are recorded as simplifications. |
| 10 | Promise P5 cannot fail on the versioned path. | Correct and intended: such a turn breaks P2 at its start. A comment in the model says so. |
| 11 | Wording of some `// TLA+:` comments. | Kept: each comment names the actions of the correspondence row for that line. |

### Not Done in the Second Pass

- F1b and F2 are not fixed (see the top of this section).
- The filesystem session store keeps its in-place local deletes, has no `// TLA+:` comments, and is not in the model.
- The reaper race of review finding 1 has no test and no model action.
- No test starts a real Copilot runtime on a partial folder; the harm of F1 after the warm start is inferred from the code.
- TLC ran on the 63 `SnapshotStore` cases only. The other 236 cases of the folder are unchanged; `check-packet.sh` covers their inputs.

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

- **Blob store and idle sweep fail-closed snapshot probes (`#317`).** `SessionBlobStore.dehydrate()` and `checkpoint()` rethrow probe failures and keep local files. `headSnapshot()` requires `BlobNotFound` on HTTP 404. `SessionManager.sweepIdleSessions()` skips clean unmarked sessions on probe failure, counts skips via `evictionProbeSkipCount()`, and traces a warning. Blocked dirty or cut folders still reclaim locally without probing. Added `SnapshotStore.tla` with 26 TLC cases. The second pass starts every local delete or replace of a session folder with one rename. A delete that stops part-way then leaves no partial folder under the session's name. The model has 63 cases.

## Follow-ups

0. Second pass: fix F1b (the preamble's discard in `session-lifecycle.ts`) with the same rename-first delete, and make the same change in the filesystem session store.

1. Optional `#317` item 4: make legacy `dehydrate` and `checkpoint` uploads conditional (`ifMatch` / `ifNoneMatch: "*"`) to close the probe-to-upload race after a clean absent/legacy probe.
2. Optionally narrow the `try` block in `SessionBlobStore.dehydrate` so a local `fs.rmSync(sessionDir)` failure logs as a local-release error rather than a probe failure.
