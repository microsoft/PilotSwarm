# Implementation Report: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Implemented and Reviewed · PR `#505` is merged; this branch includes main at `e72cfe00e` (release 0.8.25) · Issue: Fixes `#317`

## Summary

This change completes `#317` on top of PR `#499` (already merged into `waldemort/rule-relaxed-batch-2026-12`).
PR `#499` fixed items 1 and 2 in `packages/sdk/src/blob-store.ts`.
This stacked change finishes item 3 in `packages/sdk/src/session-manager.ts` and adds the standalone TLA+ model `SnapshotStore.tla` with 26 TLC cases.
A second pass widened the model to 63 cases and found a further defect; it left two findings and one code risk open.
A third pass closed all three in both session stores; the model has 88 cases. See "Third Pass: The Three Gaps".

## What Changed and Why

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/blob-store.ts` (PR `#499`, in base) | Added `isBlobNotFound(error)`; narrowed `headSnapshot` 404 check; rethrew probe errors in `dehydrate` and `checkpoint`. | Stops transient HEAD failures and non-`BlobNotFound` 404s from overwriting a versioned epoch-0 snapshot. |
| `packages/sdk/test/local/blob-store.test.js` (PR `#499`, in base) | Added four fail-closed regression tests and `getProperties` 404 `BlobNotFound` stubs on three existing fake blob clients. | Verifies items 1 and 2 under 503, timeout, non-`BlobNotFound` 404, and recovery without changing any assertion. |
| `packages/sdk/src/session-manager.ts` (this PR) | Checked `_legacyPublishBlocker` before probing; removed `.catch(() => null)` on `probeSnapshot` in `sweepIdleSessions`; skip clean unmarked sessions before teardown on probe error; increment the private counter `evictionProbeSkips`; emit warning trace. | Stops idle and drain sweeps from entering legacy dehydrate on probe failure while preserving dirty/cut reclaim and workspace release during outages. |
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

Open findings of the second pass come first. The third pass fixed both; see "Third Pass: The Three Gaps".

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

The third pass did the first three items of this list.

- F1b and F2 are not fixed (see the top of this section).
- The filesystem session store keeps its in-place local deletes, has no `// TLA+:` comments, and is not in the model.
- The reaper race of review finding 1 has no test and no model action.
- No test starts a real Copilot runtime on a partial folder; the harm of F1 after the warm start is inferred from the code.
- TLC ran on the 63 `SnapshotStore` cases only. The other 236 cases of the folder are unchanged; `check-packet.sh` covers their inputs.

## Third Pass: The Three Gaps

The third pass closes the three gaps that the second pass left open, in the blob store and the filesystem store.
It adds no flag, environment variable, config key, tool or event type.
All four items of issue `#317` are now done.

| Gap | Fixed | How | Layer |
|---|---|---|---|
| F1b: the preamble's discard of an untrusted folder can leave a partial folder | Yes | The discard calls the one shared function that every local-folder discard now calls. The folder leaves its name by one rename. | `session-store.ts` (shared by both stores, the sweep and the preamble) |
| F2 (item 4): a legacy upload after a stale probe replaces a versioned commit | Yes | The legacy upload carries the condition of its probe, from the function that a versioned commit uses. The filesystem store checks and writes under its CAS lock, and stops on a head that it cannot read. | The store's write (`blob-store.ts`, `session-store.ts`) |
| Reaper: the sweep reaps the temp root of a running hydrate, and the hydrate puts a damaged folder in place | Yes | The reaper takes the root by the same rename. The hydrate installs its temp root by one rename of the same folder entry. Exactly one of the two succeeds. | The reaper (`session-manager.ts`) and the install (`session-store.ts`) |

The design spec shows one repro of each gap as a step table, and the same repro with the fix.

### What Changed in the Third Pass

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/session-store.ts` | New shared functions `discardLocalDir`, `removeLocalSessionDir`, `swapInSessionDir`, `removeHydrateTempRoot` and `legacyWriteLostError`. A hydrate extracts only its session's folder from the archive into its temp root, and `swapInSessionDir` renames the temp root into place. The filesystem store uses these in `dehydrate`, `hydrate` and `hydrateSnapshot`. `writeLegacySnapshot` makes the legacy check and write under the CAS lock. `hasVersionedSnapshot` reads the head file once and fails closed on a head file that it cannot read. 15 `// TLA+:` comments. | One rule for every discard (gap 1, and finding F1 in the filesystem store). Gap 2 in the filesystem store. Gap 3: the install and the reap are renames of one entry. |
| `packages/sdk/src/blob-store.ts` | The two private copies of the rename functions are removed; the shared ones are used. `probeConditions` gives the write condition for a probed head; `commitSnapshot` and the new `uploadLegacyTar` both call it. A lost legacy upload (HTTP 412 `ConditionNotMet` or 409 `BlobAlreadyExists`) throws and keeps the local files. 22 `// TLA+:` comments. | Gap 2. One rule for the condition of a write. |
| `packages/sdk/src/session-lifecycle.ts` | The preamble's discard calls `removeLocalSessionDir`. 1 `// TLA+:` comment. | Gap 1. |
| `packages/sdk/src/session-manager.ts` | The private `_removeLocalSessionDir` is removed; the sweep, the checkpoint fallback, `_resetSessionState` and `_resetSessionStateForEpoch` call the shared function. The reaper calls `discardLocalDir`. 16 `// TLA+:` comments. | One rule (gap 1). Gap 3. |
| `packages/sdk/test/local/snapshot-hostile-environment.test.js` | The two skipped tests are active. Each store test runs on both stores. New tests for the reaper, for `dehydrate` under gap 2, and for four review findings. 24 tests. | Red before, green after. This file was added by this PR; no test of main was edited. |
| `docs/formal/session-orchestration/SnapshotStore.tla` | Mode `pass2`; `AtomicDiscard`, `CondLegacy`, `ReapByRename`; the probe's condition in `LegacyProbe` and `LegacyStep`; hostile kind `reap` with the steps `HydrateBegin`, `ReapRoot` and `HydrateInstall`; two deliberate faults; three witnesses. | Gate 1: the model covers the changed code. |
| Packet files | 31 cases of batch ss3, `CORRESPONDENCE-c7a887ef-ss3.md`, README sections, `SHA256SUMS`. | Binding and results. |
| `CHANGELOG.md` | An entry under "Unreleased". | The PR had no entry of its own. |

Behavior that differs on purpose:

| Before | After |
|---|---|
| A legacy `checkpoint` or `dehydrate` replaced a snapshot that changed after its probe. | It throws "stopped: the stored snapshot changed after it was probed" and keeps the local files. |
| A filesystem legacy `checkpoint` or `dehydrate` wrote when it could not read the store's head file. | It throws the read error and writes nothing. |
| The reaper deleted an old temp root in place, also when a hydrate still used it. | The reaper moves the root away first. A hydrate that still used it throws "temp root ... was removed while the hydrate ran". |
| The filesystem store's legacy `hydrate` extracted into the session folder. | It extracts into a temp root and renames the temp root into place. |
| A hydrated session folder had the mode that the archive recorded. | It has the mode of a new temp folder (`0700`). The SDK creates session folders with that mode. |
| A legacy `hydrate` of an archive without this session's folder reported success and put no session folder in place. | Every hydrate of such an archive throws and puts nothing in place. |

### What the Caller Does After a Lost Legacy Write

| Caller | What it does |
|---|---|
| The pre-dehydrate checkpoint of a dehydrate | It logs the error. The dehydrate goes on; its store step probes again. |
| The store step of a dehydrate | It throws after its one attempt. The eviction sweep logs "eviction sweep skipped" and keeps the folder. |
| The next sweep | It probes again. A versioned head: it deletes the stale local copy and uploads nothing. A legacy head: it uploads with that head's ETag. |

### Red and Green of the Third Pass

All commands ran in `/workspace/tasks/pr508-pass3` on builder pod `pse-devws6`, with ambient `PG*` and `AZURE_*` variables unset.

| Command | Result | Detail |
|---|---|---|
| `vitest run test/local/snapshot-hostile-environment.test.js` at `a02714afe` (the second pass's code merged with main) with the final test file | `20 failed, 4 passed` | Gap 1: a partial folder stayed (both stores). Gap 2: the head's version was `0`, not `1` (both stores, `checkpoint` and `dehydrate`). Gap 3: the next preamble started warm on a folder without `session.db`; the blob store's legacy `hydrate` reported success on a damaged folder. F1 on the filesystem store: 3 failed. The unreadable head: 4 failed. The archive of another session: 1 failed. One failure is a setup failure: the filesystem legacy `hydrate` had no temp root there. |
| The same file at `80f71585a` (the third pass before its review) | `5 failed, 19 passed` | The reap during the installing rename (both stores): a folder without `session.db` was put in place. The unreadable head (`checkpoint`, `dehydrate`): the legacy write replaced version 1. The archive of another session was installed. |
| The same file at `b60de7303` (after review round 1) | `3 failed, 21 passed` | The second read of the head inside the lock (`checkpoint`, `dehydrate`): the legacy write replaced version 1. The archive of another session was installed. |
| The same file at `c7a887ef1` | `24 passed` | All gaps, both stores. |
| Mutation control at `c7a887ef1`: the reaper put back to a delete in place, the six reaper tests run | `4 failed, 2 passed` | The four reaped-root tests fail. The two tests of the reap during the installing rename pass: they do the reaper's steps by hand. The mutation was reverted. |
| `npm run build && npm run lint` | Passed | Both exited `0`. |
| `node scripts/check-repository-privacy.mjs` | Passed | `3,372` indexed files, `0` findings. |
| `npm run test:unit --workspace=pilotswarm-sdk` | Passed | `3,339` tests: `3,338` passed, `1` skipped, `0` failed. |
| `npm run test:api --workspace=pilotswarm-sdk` | Passed | `64` passed, `0` failed. |
| The 13 local Vitest files of the test spec (command 3 of its third-pass section) | Passed | `221 passed, 1 skipped` in 13 files. The skipped test is the live Azure Blob conformance suite, which needs a storage account. |
| The blob conformance suite and four gap 2 tests on the real `@azure/storage-blob` client, against the Azurite 3.38.0 emulator | Passed | `15 passed`. A stale probe of an empty store sent `If-None-Match: *` and got HTTP 409. A stale probe of a legacy blob sent `If-Match` and got HTTP 412. Both kept version 1. Not run against live Azure Storage. |
| `./docs/formal/session-orchestration/check-packet.sh` | Passed | `OK: 325 cases; SHA256SUMS OK`. |
| `check-spec-style.mjs` on `design-spec.md`, `test-spec.md` and `implementation-report.md` | Passed | `0` findings. |

### TLC Results of the Third Pass (All 89 `SnapshotStore` Cases)

The run used three copies of the folder that ran side by side. Together they hold the 89 `SnapshotStore` cases, with the model and the case table of this commit.
`48` cases ended with `Model checking completed. No error has been found.`; those runs are exhaustive.
`41` cases stopped at their expected violation, as a case that must fail does.
No case was a simulation, a depth-bounded run, or a timeout. Result: 89 of 89 as expected, 0 PARTIAL, 0 VOID.
The tool was TLC 2.19 (`tla2tools.jar` v1.7.4, Java 21, `-workers 2 -Xmx2g`), with a 2,400 s limit per case.
The longest case ran 807 s (`ss.hostile-everything-legacy`, 37,732,727 distinct states). The 89 cases ran 2,468 s in total.

| What the instruction asked | Result |
|---|---|
| The cases that failed on purpose because of the gaps now pass on the fixed code's model | `ss.hostile-stale-probe-legacy`, `ss.hostile-stale-probe-local-only`, `ss.hostile-tear-discard-none` (it also takes the place of `-published`) and `ss.hostile-tear-discard-local-only` pass in mode `fix`. |
| A comparison case still fails on the old behavior | The seven `comparison.ss-pass2-*` cases fail in mode `pass2`: five are the old open cases, two are the reaper. |
| The reaper step is in the model | `ReapRoot`, between `HydrateBegin` and `HydrateInstall` (hostile kind `reap`). |
| Each new guard breaks its own promise when it is removed | `fault.ss-legacy-no-condition`, `fault.ss-reap-in-place` and `fault.ss-torn-discard` fail; their `ss.iso-*` cases pass. |

| Case | Expected | Exit | Generated States | Distinct States | Result |
|---|---|---:|---:|---:|---|
| `ss.safety-none` | `PASS` | `0` | 140,199 | 45,149 | Passed (0 errors) |
| `ss.safety-legacy` | `PASS` | `0` | 1,018,086 | 410,580 | Passed (0 errors) |
| `ss.safety-versioned` | `PASS` | `0` | 115,494 | 38,410 | Passed (0 errors) |
| `ss.outage-safe` | `PASS` | `0` | 433 | 153 | Passed (0 errors) |
| `ss.drain-survives-exit` | `PASS` | `0` | 732,783 | 298,132 | Passed (0 errors) |
| `comparison.ss-main-overwrite` | `safety` | `12` | 2,186 | 1,204 | Expected violation: `Inv_VersionedNeverReplaced` |
| `comparison.ss-main-sweep-overwrite` | `safety` | `12` | 58,314 | 29,548 | Expected violation: `Inv_NoSweepOverwrite` |
| `comparison.ss-pr499-store-safe` | `PASS` | `0` | 1,484,562 | 615,141 | Passed (0 errors) |
| `comparison.ss-pr499-sweep-swallows` | `safety` | `12` | 106 | 58 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-fail-open-dehydrate` | `safety` | `12` | 133 | 72 | Expected violation: `Inv_NoDehydrateUploadAfterFail` |
| `fault.ss-fail-open-checkpoint` | `safety` | `12` | 55 | 37 | Expected violation: `Inv_NoCheckpointUploadAfterFail` |
| `fault.ss-any-404-absent` | `safety` | `12` | 8 | 5 | Expected violation: `Inv_NoOther404Absent` |
| `fault.ss-swallow-sweep-probe` | `safety` | `12` | 138 | 71 | Expected violation: `Inv_SweepSkipsFailedProbe` |
| `fault.ss-no-cas-condition` | `safety` | `12` | 602 | 320 | Expected violation: `Inv_CasProtectsVersionedHead` |
| `fault.ss-hydrate-uncommitted` | `safety` | `12` | 36 | 28 | Expected violation: `Inv_HydrateOnlyCommitted` |
| `ss.iso-fail-open-dehydrate` | `PASS` | `0` | 816,569 | 326,131 | Passed (0 errors) |
| `ss.iso-fail-open-checkpoint` | `PASS` | `0` | 820,239 | 318,789 | Passed (0 errors) |
| `ss.iso-any-404-absent` | `PASS` | `0` | 768,335 | 250,221 | Passed (0 errors) |
| `ss.iso-swallow-sweep-probe` | `PASS` | `0` | 57,565 | 19,810 | Passed (0 errors) |
| `ss.iso-no-cas-condition` | `PASS` | `0` | 10,757 | 3,471 | Passed (0 errors) |
| `ss.iso-hydrate-uncommitted` | `PASS` | `0` | 2,473 | 1,051 | Passed (0 errors) |
| `wit.ss-stale-unmarked-skipped` | `safety` | `12` | 4,006 | 1,923 | Expected violation: `W_NoStaleUnmarkedSkipped` |
| `wit.ss-cas-rejected` | `safety` | `12` | 491 | 274 | Expected violation: `W_NoCasRejected` |
| `wit.ss-hydrated-committed` | `safety` | `12` | 45 | 32 | Expected violation: `W_NoHydratedCommitted` |
| `wit.ss-outage-no-publish` | `safety` | `12` | 2 | 2 | Expected violation: `W_NoOutageBlock` |
| `wit.ss-drain-legacy-lost` | `safety` | `12` | 457 | 246 | Expected violation: `W_NoDrainLegacyLoss` |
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
| `ss.hostile-all-none` | `PASS` | `0` | 29,857,848 | 8,852,987 | Passed (0 errors) |
| `ss.hostile-all-legacy` | `PASS` | `0` | 67,071,150 | 22,796,760 | Passed (0 errors) |
| `ss.hostile-all-versioned` | `PASS` | `0` | 9,045,084 | 2,662,505 | Passed (0 errors) |
| `ss.hostile-all-local-only` | `PASS` | `0` | 42,706,106 | 14,443,194 | Passed (0 errors) |
| `ss.hostile-stale-probe-versioned` | `PASS` | `0` | 161,379 | 38,410 | Passed (0 errors) |
| `ss.hostile-stale-probe-legacy` | `PASS` | `0` | 2,481,760 | 730,996 | Passed (0 errors) |
| `ss.hostile-stale-probe-local-only` | `PASS` | `0` | 1,562,947 | 464,868 | Passed (0 errors) |
| `ss.hostile-tear-discard-none` | `PASS` | `0` | 140,199 | 45,149 | Passed (0 errors) |
| `ss.hostile-tear-discard-local-only` | `PASS` | `0` | 706,848 | 285,313 | Passed (0 errors) |
| `comparison.ss-item3-tear-swap` | `safety` | `12` | 2,827 | 1,327 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-item3-tear-extract` | `safety` | `12` | 164 | 99 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-item3-tear-delete` | `safety` | `12` | 879 | 434 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-item3-tear-sweep` | `safety` | `12` | 179 | 89 | Expected violation: `Inv_TurnBaseSaved` |
| `fault.ss-torn-local-replace` | `safety` | `12` | 165 | 99 | Expected violation: `Inv_TurnBaseSaved` |
| `ss.iso-torn-local-replace` | `PASS` | `0` | 33,265,333 | 12,583,896 | Passed (0 errors) |
| `wit.ss-commit-reply-lost` | `safety` | `12` | 86 | 44 | Expected violation: `W_NoCommitReplyLost` |
| `wit.ss-recovered-by-turn-key` | `safety` | `12` | 201 | 99 | Expected violation: `W_NoRecoveredCommitted` |
| `wit.ss-legacy-reply-lost` | `safety` | `12` | 61 | 43 | Expected violation: `W_NoLegacyReplyLost` |
| `wit.ss-crash-after-marker` | `safety` | `12` | 59 | 32 | Expected violation: `W_NoCrashAfterMarker` |
| `wit.ss-crash-before-local-delete` | `safety` | `12` | 338 | 184 | Expected violation: `W_NoCrashBeforeLocalDelete` |
| `wit.ss-crash-before-marker` | `safety` | `12` | 30 | 21 | Expected violation: `W_NoCrashBeforeMarker` |
| `wit.ss-torn-left` | `safety` | `12` | 45 | 27 | Expected violation: `W_NoTornLeft` |
| `wit.ss-store-wins-over-local` | `safety` | `12` | 1,241 | 605 | Expected violation: `Inv_NoCopyDeletedEver` |
| `wit.ss-legacy-upload-under-fresh-turn` | `safety` | `12` | 2,380 | 1,171 | Expected violation: `Inv_SavedTurnsKept` |
| `ss.hostile-stale-probe-none` | `PASS` | `0` | 195,135 | 45,149 | Passed (0 errors) |
| `ss.hostile-reap-none` | `PASS` | `0` | 1,476,603 | 491,385 | Passed (0 errors) |
| `ss.hostile-reap-legacy` | `PASS` | `0` | 4,443,870 | 1,722,326 | Passed (0 errors) |
| `ss.hostile-reap-versioned` | `PASS` | `0` | 699,887 | 232,744 | Passed (0 errors) |
| `ss.hostile-reap-local-only` | `PASS` | `0` | 3,068,091 | 1,186,485 | Passed (0 errors) |
| `ss.hostile-pass3-none` | `PASS` | `0` | 2,043,911 | 491,385 | Passed (0 errors) |
| `ss.hostile-pass3-legacy` | `PASS` | `0` | 10,250,946 | 2,933,106 | Passed (0 errors) |
| `ss.hostile-pass3-versioned` | `PASS` | `0` | 959,202 | 232,744 | Passed (0 errors) |
| `ss.hostile-pass3-local-only` | `PASS` | `0` | 6,448,454 | 1,857,066 | Passed (0 errors) |
| `ss.hostile-everything-legacy` | `PASS` | `0` | 141,910,804 | 37,732,727 | Passed (0 errors) |
| `ss.hostile-everything-versioned` | `PASS` | `0` | 11,582,190 | 2,662,505 | Passed (0 errors) |
| `comparison.ss-pass2-stale-probe-legacy` | `safety` | `12` | 26,907 | 10,366 | Expected violation: `Inv_NoSweepOverwrite` |
| `comparison.ss-pass2-stale-probe-local-only` | `safety` | `12` | 1,705 | 738 | Expected violation: `Inv_VersionedNeverReplaced` |
| `comparison.ss-pass2-tear-discard-none` | `safety` | `12` | 217 | 116 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-pass2-tear-discard-published` | `safety` | `12` | 468 | 229 | Expected violation: `Inv_StoreNeverTorn` |
| `comparison.ss-pass2-tear-discard-local-only` | `safety` | `12` | 390 | 215 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-pass2-reap-swap` | `safety` | `12` | 1,757 | 856 | Expected violation: `Inv_TurnBaseSaved` |
| `comparison.ss-pass2-reap-extract` | `safety` | `12` | 654 | 330 | Expected violation: `Inv_TurnBaseSaved` |
| `fault.ss-legacy-no-condition` | `safety` | `12` | 4,543 | 1,819 | Expected violation: `Inv_VersionedNeverReplaced` |
| `ss.iso-legacy-no-condition` | `PASS` | `0` | 3,720,543 | 1,224,616 | Passed (0 errors) |
| `fault.ss-reap-in-place` | `safety` | `12` | 930 | 525 | Expected violation: `Inv_TurnBaseSaved` |
| `ss.iso-reap-in-place` | `PASS` | `0` | 17,299,490 | 6,924,761 | Passed (0 errors) |
| `fault.ss-torn-discard` | `safety` | `12` | 162 | 77 | Expected violation: `Inv_TurnBaseSaved` |
| `ss.iso-torn-discard` | `PASS` | `0` | 15,707,599 | 5,905,241 | Passed (0 errors) |
| `wit.ss-legacy-condition-lost` | `safety` | `12` | 4,620 | 1,823 | Expected violation: `W_NoLegacyCondLost` |
| `wit.ss-reaped-hydrate-failed` | `safety` | `12` | 790 | 407 | Expected violation: `W_NoReapedHydrateFailed` |
| `wit.ss-slow-hydrate-installed` | `safety` | `12` | 150 | 85 | Expected violation: `W_NoSlowHydrateInstalled` |

### Review of the Third Pass

A reviewer from another model family (GPT-6.2 Sol, high reasoning) got the sealed diff of the whole PR against main.
It also got the files at the head, the test receipts and every TLC log. It did not get the author's reasoning.

Round 1 reviewed head `80f71585a`. Its verdict was "changes required", with 11 findings.

| # | Reviewer's finding (its grade) | Disposition |
|---|---|---|
| R1 | Critical. The reaper renamed the temp root and the install renamed a folder inside it. A reaper in another process could still lose to an install whose rename was in flight. | Fixed. The temp root is the session folder itself, and the install is one rename of the entry that the reaper takes. Test 10 of the test spec failed before the fix. |
| R2 | Critical. The filesystem store's CAS lock is taken over after 60 seconds. A holder that stalls longer can write after another worker's commit. | Not fixed. The lock is older than this PR, and the store's versioned commit has the same limit. The legacy write is as safe as that commit. Recorded as not modelled; proposed as a follow-up. |
| R3 | Critical. The filesystem store's legacy write treated a head file that it could not read as "no snapshot". | Fixed. Only a missing file means "no snapshot". Test 11 of the test spec failed before the fix. |
| R4 | Critical. Two processes that share one local session folder have no ownership rule. A marker can be written by path onto another process's folder. | Not fixed. It is older than this PR and is not one of the three gaps. Each worker normally has its own folder. Recorded as not modelled; proposed as a follow-up. |
| R5 | Critical. A filesystem legacy write is two renames, so a crash between them leaves a new archive under old metadata. A reset does not stop a write or a hydrate that is in flight. | Not fixed. Both are older than this PR. The wording that called the write "one step" is corrected. Recorded; proposed as a follow-up. |
| R6 | Important. The lost-write error said "wrote nothing" for every HTTP 409 or 412. | Fixed in part. The error now says "stopped: the stored snapshot changed after it was probed", and the log carries the service's error code. The status codes are those that `commitSnapshot` uses. |
| R7 | Important. The discard's rename had no retry, so the filesystem hydrate lost its retry on Windows. | Fixed. `discardLocalDir` uses the bounded rename retry. The swallowed error in the checkpoint fallback and the leftover temp metadata file are older and unchanged. |
| R8 | Critical. The model made the reap and the install one step with a fixed outcome. It also has no filesystem steps and no legacy copies that differ. | Fixed for the reaper: a slow hydrate is `HydrateBegin`, other steps, `HydrateInstall`, with `ReapRoot` between. Promise P2 now fails on a hydrate that reports success on a damaged folder. The other points are recorded as not modelled. |
| R9 | Important. One red control failed in its setup. No test ran the reap during the install. The filesystem item 4 test copied files in. | Fixed. The item 4 tests run a real commit of a second worker against the same store. Test 10 runs the reap during the installing rename. The setup failure is stated in the red table. The extract gate is released in `finally`. |
| R10 | Minor. A count said 299 cases; "every run was exhaustive" was wrong for the runs that stop at a violation. | Fixed in the documents. |
| R11 | Critical. Two legacy operations of one session on one host share one temp archive path. | Not fixed. It is older than this PR and needs two workers on one host that archive the same session at once. Proposed as a follow-up. |

Round 2 reviewed `b60de7303` and its fixes as a delta. Its verdict was "changes required", with 6 findings.
It found no interleaving that defeats the one-entry rename of finding R1.

| # | Reviewer's finding (its grade) | Disposition |
|---|---|---|
| S1 | Critical. The filesystem check inside the lock read the head file twice. A second read that failed made version 1 look absent. | Fixed. The check reads the file once and classifies that read. Test 12 of the test spec failed before the fix. One part is unchanged: a head file that names a version while its archive is missing still reads as absent. The store's probe has done so since before this PR. |
| S2 | Critical. The filesystem lock is taken over after 60 seconds, also from a live holder. A legacy write that stalls after its check can then replace version 1. | Open. The lock is older than this PR, and the store's versioned commit has the same limit. Closing it needs another lock or a fenced write, which changes that commit too. See open decision OD-1. |
| S3 | Critical. The extract dropped the archive's top-level name, so an archive of another session was installed. An empty session folder was refused. The folder's mode changed. | Fixed. The extract takes only this session's folder from the archive. An archive without it fails, and an empty folder is installed. Test 13 failed before the fix. The mode stays `0700`, which is the mode of a session folder that the SDK creates. |
| S4 | Important. The model gave a taken root one outcome and set a hydrate's flags at its start. It let the other worker run without a lock loss. | Fixed in the model: both outcomes, and flags at the return. The lock point is recorded as a simplification that checks more interleavings. All 89 cases ran again. |
| S5 | Important. Every HTTP 409 or 412 counted as a lost condition. | Fixed. Only the service codes `BlobAlreadyExists` (409) and `ConditionNotMet` (412) count, by the function that the artifact store already uses. Any other error goes to the caller. |
| S6 | Important. No test failed the read inside the lock or took the lock over. The reap during the rename is an emulation. | Fixed in part. Tests 12 and 13 are new, and the mutation control above ran. No takeover test exists, because S2 is open. The in-flight rename stays an emulation. |

The fixes after round 2 were not reviewed again, because the task allowed two rounds.

| ID | Open decision | Option A (recommended) | Option B |
|---|---|---|---|
| OD-1 | The filesystem store's lock can be taken from a live holder after 60 seconds (finding S2). | Accept this limit in this PR and file a follow-up. The blob store has no such lock: its condition is checked by the storage service. | Replace the lock in this PR with one that a live holder cannot lose, or fence the write. This also changes the store's versioned commit. |

### Not Modelled After the Third Pass

| Not modelled | Why |
|---|---|
| Liveness of a hydrate that needs more than the reap age | The model has no clock. Such a hydrate fails each time; it never puts a damaged folder in place. |
| Two legacy copies with different content | Last writer wins in both stores. Neither copy is versioned. |
| Two processes that share one local session folder and run the same session at once | Each worker has its own folder in the model. Only the reaper reaches into another process's temp root. |
| The filesystem store's own steps, its lock's 60 second takeover, a crash between its two renames | It calls the same local-folder functions. Its lock and its two-rename write are older than this change. The takeover is open review finding S2. |
| A filesystem head file that names a version while its archive is missing | The store's probe calls that head absent, as before this change. A legacy write then goes on. |
| The orchestration lock during a slow hydrate | The model lets the other worker run turns meanwhile without a counted lock loss. It checks more interleavings than the code allows. |
| A session reset or delete during a write or a hydrate | It discards the folder by the same function; the model has no reset step. |
| A reaper of an older build that shares the folder | It still deletes in place. |
| Epoch chains above 0, more than one session, eviction timers, the in-place retry loops | As in the second pass. |
| Whether the Copilot runtime resumes a partial folder | The model assumes that it does. No test starts a real runtime on one. |

## Review Rounds

| Round | Verdict | Findings and Resolution |
|---|---|---|
| PR `#499` Round 1 (in base) | Approved (`0` blockers, `3` minor) | 1. **Drain sweep retry trade-off (`design-spec.md`):** Noted that `gracefulShutdown` (`sweepIdleSessions(1)`) does not retry.<br>2. **Missing fourth negative case (`test-spec.md`, `impl-spec.md`):** Added `{ statusCode: 503, code: "BlobNotFound" }`.<br>3. **`fs.rmSync` inside `dehydrate` probe `try` block (`blob-store.ts`):** Recorded as follow-up. |
| Stacked PR Round 1 | Changes required (`3` blockers, `2` important, `3` minor) | Fixed all 8 findings: (1) re-bound all `session-manager.ts` lines to HEAD `c953b0eb` in `CORRESPONDENCE-c953b0eb-ss1.md` and `README.md`; (2) mapped all `cases.json` entries to existing packet `mode`/`meaning` taxonomy and fixed README counts; (3) restored all PR `#499` facts across the four docs; (4) aligned `design-spec.md` trace table and `comparison.ss-main-overwrite` note with actual TLC counterexamples; (5) checked `_legacyPublishBlocker` before probing in `sweepIdleSessions` with test 5 and model update; (6) encoded 6 `ss.iso-*` fault-isolation hold cases in `cases.json`/`cases.tsv`; (7) labeled `CommitWrite` 409/412 idle return as `Model simplification` in `CORRESPONDENCE`; (8) widened `drainLegacyLost` in `WorkerExit` to include stale legacy blobs. |
| Stacked PR Round 2 | Approved (`0` blockers, `2` minor) | Verified all 8 Round 1 fixes, HEAD line citations, packet taxonomy, 26/26 TLC cases, and compatibility. Applied both minor wording notes in `design-spec.md` before publish (multi-worker TLC trace note and `clean unmarked folders` in the outage row). |

## Compatibility

- No public SDK export, method signature, `sweepIdleSessions` return type, event shape, blob name, metadata format, SQL migration, or orchestration version changed.
- `SessionManager` gains no public member. The skip counter `evictionProbeSkips` is private, and only tests read it.
- `CHANGELOG.md` has an entry under "Unreleased" since the third pass.
- Third pass: a legacy `checkpoint` or `dehydrate` can throw the lost-write error; a hydrate can throw the removed-root error. Both keep the local state safe.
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

`CHANGELOG.md` holds the entry under "Unreleased": "Session snapshots: no legacy write over a versioned snapshot, no partial local folder".
It lists the sweep's fail-closed probe, the conditional legacy write, the one rename before every discard, and the reaper.

## Follow-ups

These are proposals. None is filed as an issue.

1. Give two processes that share one local session folder one ownership rule, and stage the marker with the hydrated files (review finding R4).
2. Make the filesystem store's CAS lock safe against a stalled holder, and its legacy write one metadata rename (review findings R2, S2 and R5). This is open decision OD-1.
3. Give each legacy blob operation its own temp archive path (review finding R11).
4. Decide what a session reset does to a legacy write or a hydrate that is in flight (review finding R5).
5. Optionally test a real Copilot runtime on a partial folder, to confirm the harm that the model assumes.
