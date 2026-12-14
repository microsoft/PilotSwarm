# Test Spec: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Implemented · PR `#505` is merged; this branch includes main at `e72cfe00e` (release 0.8.25) · Issue: Fixes `#317`

## Summary

This test plan covers all three items of `#317` and the `SnapshotStore.tla` formal model.
It runs targeted Vitest and SDK unit tests, TypeScript build and lint, and the privacy check.
It also runs packet checks and exhaustive TLC verification on all 26 `SnapshotStore` cases.
Every new regression test must fail before its product fix and pass after it.
The second pass (a hostile environment, 37 more cases, one more test file) has its own section below.
The third pass (three gaps closed in both stores, 89 cases, 21 tests in that file) has its own section after it.

## Environment Setup

Run all commands on the assigned builder pod inside `/workspace/tasks/pilotswarm-issue-317` with ambient `PG*` and `AZURE_*` variables unset:

```bash
source /workspace/env.sh
cd /workspace/tasks/pilotswarm-issue-317
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
```

## Regression Tests for Items 1 and 2 (PR `#499`, Already in Base)

All four tests live in `packages/sdk/test/local/blob-store.test.js`.

| # | Test Name | Setup | Expected Before Fix (Red) | Expected After Fix (Green) |
|---|---|---|---|---|
| 1 | `fails closed in dehydrate when the snapshot probe rejects` | Valid local session layout; `getProperties` rejects with `{ statusCode: 503, code: "ServerBusy" }`. | Fails: `dehydrate` resolves, uploads tar + meta, and deletes local dir. | Passes: rejects with 503 error, zero uploads, local dir and files remain intact. |
| 2 | `fails closed in checkpoint when the snapshot probe rejects` | Valid local session layout; `getProperties` rejects with `{ code: "ETIMEDOUT" }`. | Fails: `checkpoint` resolves and uploads tar + meta. | Passes: rejects with timeout error, zero uploads, local dir and files remain intact. |
| 3 | `treats a 404 without BlobNotFound as an unknown probe failure` | Valid local layout; `getProperties` rejects with bare `{ statusCode: 404 }`, `{ statusCode: 404, code: "ContainerNotFound" }`, `{ statusCode: 404, details: { errorCode: "ContainerNotFound" } }`, and `{ statusCode: 503, code: "BlobNotFound" }`; also checks `{ statusCode: 404, code: "BlobNotFound" }` and `{ statusCode: 404, code: "RestError", details: { errorCode: "BlobNotFound" } }`. | Fails: `probeSnapshot` returns `{ exists: false, version: 0 }` and `dehydrate`/`checkpoint` upload on bare 404. | Passes: unknown 404s and non-404 `BlobNotFound` reject with zero uploads and preserved dir; `BlobNotFound` 404s return `{ exists: false, version: 0 }`. |
| 4 | `preserves a versioned snapshot across a transient probe failure until recovery` | Valid local layout; `getProperties` rejects with HTTP 503 first, then resolves with `{ metadata: { psver: "2", psturnkey: "t2" }, etag: "\"e2\"" }`. | Fails: first `checkpoint`/`dehydrate` overwrites store and removes local dir. | Passes: 503 calls reject with zero uploads and dir intact; recovery `checkpoint` skips upload, and recovery `dehydrate` skips upload and removes dir. |

## New Regression Tests for Item 3 (This PR)

Five new tests are appended to `packages/sdk/test/local/turn-lifecycle.test.js`.

| # | Test Name | Setup | Expected Before Fix (Red) | Expected After Fix (Green) |
|---|---|---|---|---|
| 1 | `skips eviction, keeps local dir, counts and traces when probeSnapshot rejects` | Clean unmarked dir; `probeSnapshot` rejects with HTTP 503; spies on `checkpoint`, `dehydrate`, and `console.warn`. | Fails: sweep swallows 503, calls legacy dehydrate, and the counter `evictionProbeSkips` does not exist. | Passes: returns `0`, zero `checkpoint`/`dehydrate` calls, local dir and candidate stay, skip count is `1`, warning trace emitted. |
| 2 | `reclaims stale unmarked cache without upload once probe recovers as versioned` | Clean unmarked dir; `probeSnapshot` fails on sweep 1, then returns `{ exists: true, version: 2 }` on sweep 2. | Fails: sweep 1 attempts legacy dehydrate instead of skipping. | Passes: sweep 1 returns `0` with skip count `1`; sweep 2 returns `1`, deletes local dir, zero uploads. |
| 3 | `dehydrates legacy-only dir once probe recovers as absent` | Clean unmarked dir; `probeSnapshot` fails on sweep 1, then returns `{ exists: false, version: 0 }` on sweep 2. | Fails: sweep 1 enters legacy dehydrate while probe is failing. | Passes: sweep 1 skips with count `1` and keeps dir; sweep 2 runs legacy dehydrate and returns `1`. |
| 4 | `fails closed end-to-end when SessionBlobStore returns a non-BlobNotFound 404` | Real `SessionBlobStore` with fake blob client rejecting `getProperties` with bare `{ statusCode: 404 }`. | Fails: sweep catches the 404 rejection and enters legacy dehydrate (3 `getProperties` calls). | Passes: returns `0`, 1 `getProperties` call, zero uploads, local dir kept, skip count `1`, warning trace emitted. |
| 5 | `reclaims a dirty unmarked dir without probing when probeSnapshot would reject` | Unmarked dir with `writeTurnSentinel`; `probeSnapshot` rejects with HTTP 503. | Fails: sweep probes first and skips instead of reclaiming the dirty dir. | Passes: returns `1`, `probeSnapshot` never called, zero uploads, local dir deleted, skip count `0`. |

## Existing Tests Covering Touched Code

| File | Coverage | Notes |
|---|---|---|
| `packages/sdk/test/local/blob-store.test.js` | Six existing `SessionBlobStore` tests plus four PR `#499` tests. Existing tests cover current layout dehydrate, missing layout, legacy `events.jsonl`, artifact `If-None-Match` and 409, and managed-identity SAS refusal. | Three fake blob clients received `getProperties` 404 `BlobNotFound` stubs in PR `#499`. Zero assertions changed. |
| `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` | Nineteen `SessionBlobStore` factory unit tests. | Unchanged. |
| `packages/sdk/test/local/turn-lifecycle.test.js` | Thirty-one existing preamble, commit, recovery, and dirty-dir eviction tests. | Unchanged assertions; five new tests appended. |
| `packages/sdk/test/unit/session-workspace-release.test.mjs` | Twenty-six existing workspace release and drain/live eviction sweep tests. | Verifies cut-session drain skip and workspace release order stay intact. |

## Formal Verification Cases (`SnapshotStore.tla`)

All 26 `SnapshotStore` cases in `docs/formal/session-orchestration/cases.tsv` run with SANY and exhaustive TLC (`tla2tools.jar` v1.7.4, Java 21, `-workers 2 -Xmx2g`).

| Case Group | Count | Purpose | Expected TLC Outcome |
|---|---:|---|---|
| `ss.safety-*`, `ss.outage-safe`, `ss.drain-survives-exit` | 5 | Mode `fix` safety holds across initial heads, permanent outage, and surviving-disk drain. | `PASS` (exit `0`, `distinct states > 0`). |
| `ss.iso-*` | 6 | Encoded fault-isolation holds proving each fault flag breaks no other guard invariant. | `PASS` (exit `0`, `distinct states > 0`). |
| `comparison.ss-main-*` | 2 | Mode `main` (before PR `#499`): direct checkpoint overwrite and two-worker sweep overwrite. | Expected `safety` violation (exit `12`). |
| `comparison.ss-pr499-*` | 2 | Mode `pr499` (items 1 and 2 only). | Store safety `PASS` (exit `0`); `Inv_SweepSkipsFailedProbe` `safety` violation (exit `12`). |
| `fault.ss-*` | 6 | Six deliberate faults on mode `fix` (`fail-open-dehydrate`, `fail-open-checkpoint`, `any-404-absent`, `swallow-sweep-probe`, `no-cas-condition`, `hydrate-uncommitted`). | Each breaks its own guard invariant (`safety` violation, exit `12`). |
| `wit.ss-*` | 5 | Three non-vacuity witnesses and two design-limit witnesses (permanent outage no-publish, drain legacy loss). | Expected `safety` violation (exit `12`). |

## Second Pass: Hostile Environment

The second pass adds one test file and 37 model cases, and it runs all 63 `SnapshotStore` cases again.
Each active test failed on the first pass's code (`368ceb329`) and passes with the fix.
Each skipped test fails when its skip is removed; it holds the repro of an open finding.
The third pass fixed both open findings and made the two skipped tests active.

### Regression Tests (`packages/sdk/test/local/snapshot-hostile-environment.test.js`)

The tests use an in-memory blob container with Put Blob conditions.
A helper makes the next recursive delete of one folder remove named files and then fail with `ENOTEMPTY`.

| # | Test Name | Setup | Before the Fix (Red) | After the Fix (Green) |
|---|---|---|---|---|
| 1 | `hydrateSnapshot: a failed replace of a dirty folder leaves nothing that the next turn trusts` | Turn `t1` saved as version 1. Turn `t2` is unsaved under its sentinel. The hydrate's delete removes the sentinel and `session.db`, then fails. | Fails: the next preamble starts warm, and `events.jsonl` holds `unsaved turn t2`. | Passes: the folder holds the saved turn `t1`, with no sentinel. |
| 2 | `sweepIdleSessions: a failed delete of a committed folder leaves nothing that the next turn trusts` | Turn `t1` saved. The sweep's delete removes `events.jsonl` and `session.db`, then fails. | Fails: the next preamble starts warm on a folder without `events.jsonl`. | Passes: the preamble hydrates version 1. |
| 3 | `dehydrate: a failed local delete after the upload leaves no partial folder under the session's name` | A legacy-only folder and an empty store. The delete after the upload removes three entries, then fails. | Fails: a partial folder stays under the session's name. | Passes: the blob exists and the folder is gone. |
| 4 | `hydrate (legacy): an extract that stops part-way leaves no partial folder under the session's name` | A legacy blob cut to half its bytes. | Fails: the extract leaves a partial folder. | Passes: `hydrate` rejects and no folder exists. |
| 5 | `OPEN F1b: the preamble's discard on an empty store stops part-way; the next turn must start fresh` (skipped) | An unsaved first turn under its sentinel, and an empty store. The preamble's delete removes the sentinel, then fails. | Fails when run: the next preamble returns `warm`. | Not fixed here. |
| 6 | `OPEN F2 (item 4): a versioned commit that lands between checkpoint's probe and its upload is kept` (skipped) | Another worker commits version 1 between `checkpoint`'s probe and its upload. | Fails when run: the head is a legacy blob at version 0. | Not fixed here. |

### Model Cases Added (Batch ss2)

| Case Group | Count | Purpose | Expected TLC Outcome |
|---|---:|---|---|
| `ss.hostile-reply-lost-*`, `ss.hostile-crash-*`, `ss.hostile-tear-*`, `ss.hostile-all-*` | 16 | Mode `fix` under each hostile transition, and under two at once, from four starting states. | `PASS`. |
| `ss.hostile-stale-probe-versioned` | 1 | A probe that saw a versioned head never uploads. | `PASS`. |
| `open.ss-stale-probe-*` | 2 | Finding F2 in mode `fix`, on the sweep's path and on any legacy path. | `safety` violation of `Inv_NoSweepOverwrite` or `Inv_VersionedNeverReplaced`. |
| `open.ss-tear-discard-*` | 3 | Finding F1b in mode `fix`: a warm start on the remainder, and its upload by the sweep. | `safety` violation of `Inv_TurnBaseSaved` or `Inv_StoreNeverTorn`. |
| `comparison.ss-item3-tear-*` | 4 | Finding F1 on the first pass's code, one case per code site. | `safety` violation of `Inv_TurnBaseSaved`. |
| `fault.ss-torn-local-replace`, `ss.iso-torn-local-replace` | 2 | The fix removed on purpose breaks its own promise and no other guard. | `safety` violation, and `PASS`. |
| `wit.ss-*` (hostile transitions) | 7 | Each hostile transition is reached in mode `fix`. | `safety` violation of a `W_...` predicate. |
| `wit.ss-store-wins-over-local`, `wit.ss-legacy-upload-under-fresh-turn` | 2 | The two design limits. | `safety` violation. |

The five holds of the first pass also check the new promises now.
`ss.drain-survives-exit` omits P1 and P3, because its starting state is the one of the two design limits.

### Commands of the Second Pass

```bash
# 1. The new test file with the two existing suites of the touched code
(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run \
  test/local/snapshot-hostile-environment.test.js test/local/blob-store.test.js test/local/turn-lifecycle.test.js)

# 2. Formal packet integrity check (299 cases)
./docs/formal/session-orchestration/check-packet.sh

# 3. SANY and exhaustive TLC on all 63 SnapshotStore cases, from a copy of the folder cut to those cases
P=/workspace/runs/ss2/final/packet && mkdir -p $P && cp docs/formal/session-orchestration/* docs/formal/tlc_cases.py $P/
(cd $P && rm -f *.cfg && awk -F'\t' '$3=="SnapshotStore"' cases.tsv > cases.cut && mv cases.cut cases.tsv && \
  sha256sum $(awk '{print $2}' SHA256SUMS) > SHA256SUMS && \
  TLA_TOOLS=/workspace/toolchains/tla-1.7.4 TLC_CASE_SECONDS=900 ./run-tlc.sh /workspace/runs/ss2/final/out)
```

## Third Pass: The Three Gaps

The third pass closes finding F1b, finding F2 (item 4) and the reaper race, in the blob store and the filesystem store.
The test file now has 24 tests, and the model has 89 `SnapshotStore` cases.
Twenty of the 24 tests failed on the second pass's code merged with main (`a02714afe`); all 24 pass with the fix.
Seven tests were added after the two review rounds.
Five of them failed on the first form (`80f71585a`), and three failed after round 1 (`b60de7303`).

### Regression Tests of the Third Pass

Each store test runs twice: on `SessionBlobStore` with an in-memory container, and on `FilesystemSessionStore`.
The in-memory container now checks Put Blob conditions on `uploadFile` too.

| # | Test Name | Stores | Setup | Before the Fix (Red) | After the Fix (Green) |
|---|---|---|---|---|---|
| 1 | `hydrateSnapshot: a failed replace of a dirty folder leaves nothing that the next turn trusts` | Both | As test 1 of the second pass. | Blob: passed. Filesystem: failed, `events.jsonl` held `unsaved turn t2`. | Passes on both. |
| 2 | `dehydrate: a failed local delete after the upload leaves no partial folder under the session's name` | Both | As test 3 of the second pass. | Blob: passed. Filesystem: failed, the partial folder existed. | Passes on both. |
| 3 | `hydrate (legacy): an extract that stops part-way leaves no partial folder under the session's name` | Both | A legacy archive cut to half its bytes. | Blob: passed. Filesystem: failed, the partial folder existed. | Passes on both. |
| 4 | `preamble: a discard on an empty store that stops part-way leaves nothing; the next turn starts fresh` | Both | Gap 1. An unsaved first turn under its sentinel, and an empty store. The preamble's delete removes the sentinel and `session.db`, then fails. | Failed on both: a partial folder stayed under the session's name. | Passes: no folder stays, and the next preamble returns `fresh`. |
| 5 | `sweepIdleSessions: a failed delete of a committed folder leaves nothing that the next turn trusts` | Blob | As test 2 of the second pass. | Passed. | Passes. |
| 6 | `checkpoint: a versioned commit that lands between the probe and the write is kept` | Both | Gap 2. This worker's legacy path probes and starts to archive. A second worker, with its own local folder and the same store, commits version 1. Then the legacy path writes. | Failed on both: the head was a legacy snapshot at version 0. | Passes: the head is version 1 with turn key `t1`; the call rejects with "changed after it was probed"; the local files stay; a second call writes nothing. |
| 7 | `dehydrate: a versioned commit that lands between the probe and the write is kept` | Both | Gap 2, on `dehydrate`. | Failed on both, as test 6. | Passes, as test 6. |
| 8 | `hydrateSnapshot: a reaped temp root is not put in place; the next turn runs on the saved turn` | Both | Gap 3. The retry's hydrate is held at the end of its extract. The temp root is aged by two hours. The sweep's reaper deletes `events.jsonl` and `session.db` from it, then fails. | Failed on both: the next preamble started warm on a folder without `session.db`. | Passes: the hydrate rejects with "temp root ... was removed while the hydrate ran"; the next preamble hydrates version 1 whole. |
| 9 | `hydrate (legacy): a reaped temp root is not put in place` | Both | Gap 3, on the legacy `hydrate`. | Blob: failed, a damaged folder was in place and the call reported success. Filesystem: failed in its setup, because that code extracted in place and had no temp root. | Passes: the call rejects and no folder exists. |
| 10 | `hydrateSnapshot: a temp root that another process reaps during the installing rename is not put in place` | Both | Gap 3, review finding R1. At the hydrate's rename onto the session's name, the test moves the temp root away and removes two files. A reaper in another process can do that. It then completes the rename in the folder that the rename had found first. | Failed on both at `80f71585a`: the folder without `session.db` was put in place. | Passes: the rename finds no entry, the hydrate rejects, and the next preamble hydrates version 1 whole. |
| 11 | `checkpoint: an unreadable head is unknown; the versioned commit is kept` and the same for `dehydrate` | Filesystem | Review finding R3. Version 1 is stored. Reading the store's head file fails with `EACCES`. | Failed at `80f71585a`: the legacy write replaced version 1. | Passes: the call rejects with `EACCES`, version 1 stays, the local files stay. |
| 12 | `checkpoint: a read of the head that fails after the check has read it does not make the head absent` and the same for `dehydrate` | Filesystem | Review finding S1. The legacy path probes an empty store and archives. A second worker commits version 1. From then on, the first read of the head file succeeds and each later read fails with `EIO`. | Failed at `b60de7303`: the legacy write replaced version 1. | Passes: the check reads the file once, the call rejects, version 1 stays, and the local files stay. |
| 13 | `hydrateSnapshot and hydrate (legacy): the archive is refused and no folder is put in place` | Blob | Review finding S3. The stored archive holds the folder of another session. | Failed at `b60de7303`: that folder's files were installed under this session's name. | Passes: both hydrates reject, and no folder exists under the session's name. |

How the tests reach each race without timing:

| Race | How the test forces it |
|---|---|
| Gap 2, both stores | The legacy path's archive file is held open after its bytes are written. The second worker's real `commitSnapshot` runs against the same store. Then the archive is released. |
| Gap 3, the reap before the install | The archive's bytes are delivered and the end of the stream is held back, so the extract has written every file and still runs. The real sweep then reaps. |
| Gap 3, the reap during the installing rename | Two processes cannot be paused inside one system call. The test does the reaper's rename and delete by hand at the hydrate's rename, then completes that rename as the kernel does. |

A mutation control ran on the final code: the reaper was put back to a delete in place.
The four reaped-root tests (tests 8 and 9, both stores) then fail.
Test 10 still passes, because it does the reaper's steps by hand; it guards the install, not the reaper.

### Model Cases of the Third Pass (Batch ss3)

| Case Group | Count | Purpose | Expected TLC Outcome |
|---|---:|---|---|
| `ss.hostile-stale-probe-legacy`, `-local-only`, `-none` | 3 | Gap 2 in mode `fix`. The first two were `open.ss-stale-probe-*` and failed on purpose in the second pass. | `PASS`. |
| `ss.hostile-tear-discard-none`, `-local-only` | 2 | Gap 1 in mode `fix`. They were `open.ss-tear-discard-*`; `-published` is merged into `-none`, which checks every promise. | `PASS`. |
| `ss.hostile-reap-*` | 4 | Gap 3 in mode `fix`, from four starting states: a hydrate in three steps, with the reaper between them. | `PASS`. |
| `ss.hostile-pass3-*` | 4 | The three transitions of the third pass together. | `PASS`. |
| `ss.hostile-everything-*` | 2 | Every hostile kind turned on, two hostile transitions. | `PASS`. |
| `ss.hostile-all-*` (changed) | 4 | Now also turn on the preamble's discard tear and the reaper. | `PASS`. |
| `comparison.ss-pass2-stale-probe-*` | 2 | Gap 2 on the second pass's code (mode `pass2`). | `safety` violation of `Inv_NoSweepOverwrite` or `Inv_VersionedNeverReplaced`. |
| `comparison.ss-pass2-tear-discard-*` | 3 | Gap 1 on the second pass's code. | `safety` violation of `Inv_TurnBaseSaved` or `Inv_StoreNeverTorn`. |
| `comparison.ss-pass2-reap-swap`, `-reap-extract` | 2 | Gap 3 on the second pass's code. | `safety` violation of `Inv_TurnBaseSaved`. |
| `fault.ss-legacy-no-condition`, `fault.ss-reap-in-place`, `fault.ss-torn-discard` | 3 | Each guard of the third pass removed on purpose. | `safety` violation of the guard's own promise. |
| `ss.iso-legacy-no-condition`, `ss.iso-reap-in-place`, `ss.iso-torn-discard` | 3 | The same fault breaks no other guard invariant. | `PASS`. |
| `wit.ss-legacy-condition-lost`, `wit.ss-reaped-hydrate-failed`, `wit.ss-slow-hydrate-installed` | 3 | The new guards are reached in mode `fix`, and a slow hydrate that is not reaped installs. | `safety` violation of a `W_...` predicate. |
| `wit.ss-torn-left` (changed) | 1 | Now on mode `pass2`: mode `fix` leaves no partial folder to witness. | `safety` violation. |

### Commands of the Third Pass

```bash
# 1. Build, lint, privacy
npm run build && npm run lint && node scripts/check-repository-privacy.mjs

# 2. SDK unit and API suites
npm run test:unit --workspace=pilotswarm-sdk && npm run test:api --workspace=pilotswarm-sdk

# 3. The hostile-environment file with the suites of the touched code
(cd packages/sdk && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run \
  test/local/snapshot-hostile-environment.test.js test/local/blob-store.test.js test/local/turn-lifecycle.test.js \
  test/local/snapshot-protocol-blob.test.js test/local/snapshot-protocol-fs.test.js test/local/session-store-layout.test.js \
  test/local/runtime-metrics-wiring.test.js test/local/turn-control-run-turn.test.js test/local/lost-lock-shell-cancel.test.js \
  test/local/copilot-runtime-idle-stop.test.js test/local/workflow-memory-loss-foreign-cancelled.test.js \
  test/local/workflow-simplified-turn-fence.test.js test/local/artifacts-binary.test.js)

# 4. Formal packet integrity check (325 cases)
./docs/formal/session-orchestration/check-packet.sh

# 5. SANY and TLC on all 89 SnapshotStore cases, from a copy of the folder cut to those cases
P=/workspace/runs/pr508-pass3/ror/packet/session-orchestration && mkdir -p $P
cp docs/formal/session-orchestration/* $P/ && cp docs/formal/tlc_cases.py $P/../
(cd $P && rm -f *.cfg && awk -F'\t' '$3=="SnapshotStore"' cases.tsv > cases.cut && mv cases.cut cases.tsv && \
  sha256sum $(awk '{print $2}' SHA256SUMS) > SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS && \
  TLA_TOOLS=/workspace/toolchains/tla JAVA=/workspace/toolchains/tla/jdk21/bin/java TLC_CASE_SECONDS=2400 \
  ./run-tlc.sh /workspace/runs/pr508-pass3/ror/out)
```

The run of record split the 89 cases over three such copies that ran side by side.

## Exact Commands

```bash
# 1. Build and typecheck pilotswarm-sdk
npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk

# 2. Targeted local Vitest suites
(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js test/local/turn-lifecycle.test.js)

# 3. Targeted SDK unit suites
(cd packages/sdk && node --test test/unit/blob-store-mi-flag.test.mjs test/unit/session-workspace-release.test.mjs)

# 4. Formal packet integrity check (262 cases)
./docs/formal/session-orchestration/check-packet.sh

# 5. Formal SANY + TLC verification of all 26 SnapshotStore cases (tla2tools.jar v1.7.4)
(cd docs/formal/session-orchestration && python3 ../tlc_cases.py gen . && \
  /workspace/toolchains/jre21/bin/java -Xmx2g -cp /workspace/toolchains/tla-1.7.4/tla2tools.jar tla2sany.SANY SnapshotStore.tla)

# 6. Repository privacy check
node scripts/check-repository-privacy.mjs
```

## Explicitly Excluded Suites

- Full repository suites, `--all-providers`, integration suites, and browser E2E suites are excluded under the targeted-testing rule.
- Live Azure Blob conformance (`snapshot-protocol-blob.test.js`) requires `.env.remote` storage credentials and is excluded.
- Running TLC on the other 236 unchanged cases of `docs/formal/session-orchestration/` is not required when their `.tla` files are untouched; `check-packet.sh` verifies all 262 packet hashes and generated `.cfg` files.

## Source References

| Item | Location | Commit |
|---|---|---|
| Local blob store test file | `packages/sdk/test/local/blob-store.test.js` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Local turn lifecycle and eviction test file | `packages/sdk/test/local/turn-lifecycle.test.js` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Unit blob store factory test file | `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Unit workspace release and sweep test file | `packages/sdk/test/unit/session-workspace-release.test.mjs` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Formal packet checker | `docs/formal/session-orchestration/check-packet.sh` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Privacy check script | `scripts/check-repository-privacy.mjs` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Second-pass regression tests | `packages/sdk/test/local/snapshot-hostile-environment.test.js` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
| Second-pass model binding | `docs/formal/session-orchestration/CORRESPONDENCE-07da727c-ss2.md` | `07da727c3287c3bf15081e71349c9a38c4f35eb8` |
