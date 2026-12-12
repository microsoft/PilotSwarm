# Test Spec: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Proposed · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

This test plan covers all three items of `#317` and the `SnapshotStore.tla` formal model.
It runs targeted Vitest and SDK unit tests, TypeScript build and lint, and the privacy check.
It also runs packet checks and exhaustive TLC verification on all 26 `SnapshotStore` cases.
Every new regression test must fail before its product fix and pass after it.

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
| 1 | `skips eviction, keeps local dir, counts and traces when probeSnapshot rejects` | Clean unmarked dir; `probeSnapshot` rejects with HTTP 503; spies on `checkpoint`, `dehydrate`, and `console.warn`. | Fails: sweep swallows 503, calls legacy dehydrate, and `evictionProbeSkipCount` does not exist. | Passes: returns `0`, zero `checkpoint`/`dehydrate` calls, local dir and candidate stay, skip count is `1`, warning trace emitted. |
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
