# Test Spec: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Proposed · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

This test plan covers all three items of `#317` and the new `SnapshotStore.tla` formal model.
It runs targeted Vitest and SDK unit tests, TypeScript build and lint, and the privacy check. It also runs packet checks and exhaustive TLC verification on every `SnapshotStore` case.
Every new regression test for item 3 must fail before the `session-manager.ts` fix and pass after it.

## Environment Setup

Run all commands on the assigned builder pod inside `/workspace/tasks/pilotswarm-issue-317` with ambient `PG*` and `AZURE_*` variables unset:

```bash
source /workspace/env.sh
cd /workspace/tasks/pilotswarm-issue-317
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
```

## New Regression Tests (Item 3)

Four new tests are appended to `packages/sdk/test/local/turn-lifecycle.test.js`.

| # | Test Name | Setup | Expected Before Fix (Red) | Expected After Fix (Green) |
|---|---|---|---|---|
| 1 | `skips eviction, keeps local dir, counts and traces when probeSnapshot rejects` | Unmarked local session dir; store `probeSnapshot` rejects with HTTP 503; spies on `checkpoint` and `dehydrate` and `console.warn`. | Fails: sweep swallows 503, calls legacy dehydrate, and `evictionProbeSkipCount` does not exist. | Passes: returns `0`, zero `checkpoint`/`dehydrate` calls, local dir and `sessionLastTouchedAt` preserved, `evictionProbeSkipCount() === 1`, warning trace emitted. |
| 2 | `reclaims stale unmarked cache without upload once probe recovers as versioned` | Unmarked local dir; `probeSnapshot` fails on sweep 1, then returns `{ exists: true, version: 2 }` on sweep 2. | Fails: sweep 1 attempts legacy dehydrate instead of skipping. | Passes: sweep 1 returns `0` with skip count `1`; sweep 2 returns `1`, deletes local dir, zero uploads. |
| 3 | `dehydrates legacy-only dir once probe recovers as absent` | Clean unmarked local dir; `probeSnapshot` fails on sweep 1, then returns `{ exists: false, version: 0 }` on sweep 2. | Fails: sweep 1 enters legacy dehydrate while probe is failing. | Passes: sweep 1 skips with count `1` and keeps dir; sweep 2 runs legacy dehydrate and returns `1`. |
| 4 | `fails closed end-to-end when SessionBlobStore returns a non-BlobNotFound 404` | Real `SessionBlobStore` with fake blob client rejecting `getProperties` with bare `{ statusCode: 404 }`. | Fails: sweep catches the 404 rejection and enters legacy dehydrate. | Passes: sweep returns `0`, zero blob uploads, local dir preserved, skip count `1`, warning trace emitted. |

## Existing Tests Covering Touched Code

| File | Coverage | Notes |
|---|---|---|
| `packages/sdk/test/local/blob-store.test.js` | Six existing `SessionBlobStore` tests plus four fail-closed regression tests from PR `#499`. | Verifies items 1 and 2 (`dehydrate`, `checkpoint`, `headSnapshot` `BlobNotFound`). Already in base branch. |
| `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` | Nineteen `SessionBlobStore` factory unit tests. | Unchanged. |
| `packages/sdk/test/local/turn-lifecycle.test.js` | Existing preamble, commit, recovery, and dirty-dir eviction tests. | Unchanged assertions; four new tests appended. |
| `packages/sdk/test/unit/session-workspace-release.test.mjs` | Existing workspace release and drain/live eviction sweep tests. | Verifies cut-session drain skip and workspace release order stay intact. |

## Formal Verification Cases (`SnapshotStore.tla`)

Every case in `docs/formal/session-orchestration/cases.tsv` for module `SnapshotStore` runs with SANY and exhaustive TLC (`tla2tools.jar` v1.7.4, Java 21, `-workers 2 -Xmx2g`).

| Case Group | Purpose | Expected TLC Outcome |
|---|---|---|
| `ss.safety-*` and `ss.outage-safe` | Mode `fix` across initial heads (`none`, `legacy`, `versioned`), drain exit, and permanent outage. | `PASS` (exit `0`, zero violations, `distinct states > 0`). |
| `comparison.ss-main-*` | Mode `main` (before PR `#499`). | Expected `safety` violation (exit `12`): reproduces the `#317` versioned-head overwrite. |
| `comparison.ss-pr499-*` | Mode `pr499` (items 1 and 2 only). | Store safety invariants `PASS`; `Inv_SweepSkipsFailedProbe` fails with `safety` violation (exit `12`). |
| `fault.ss-*` | Six isolated fault flags on mode `fix` (`fail-open-dehydrate`, `fail-open-checkpoint`, `any-404-absent`, `swallow-sweep-probe`, `no-cas-condition`, `hydrate-uncommitted`). | Each fault breaks its own target invariant (`safety` violation, exit `12`). |
| `wit.ss-*` | Non-vacuity and design-limit witnesses (stale unmarked skip, CAS rejection, committed hydrate, permanent outage no-publish, drain legacy-only loss). | Expected `safety` violation (exit `12`), proving each scenario is reachable. |

## Exact Commands

```bash
# 1. Build and typecheck pilotswarm-sdk
npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk

# 2. Targeted local Vitest suites
(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js test/local/turn-lifecycle.test.js)

# 3. Targeted SDK unit suites
(cd packages/sdk && node --test test/unit/blob-store-mi-flag.test.mjs test/unit/session-workspace-release.test.mjs)

# 4. Formal packet integrity check
./docs/formal/session-orchestration/check-packet.sh

# 5. Formal SANY + TLC verification of all SnapshotStore cases (tla2tools.jar v1.7.4)
JAVA=/workspace/toolchains/jre21/bin/java TLA_TOOLS=/workspace/toolchains/tla-1.7.4 \
  python3 docs/formal/tlc_cases.py gen docs/formal/session-orchestration
# Followed by SANY on SnapshotStore.tla and TLC on every SnapshotStore case in cases.tsv

# 6. Repository privacy check
node scripts/check-repository-privacy.mjs
```

## Explicitly Excluded Suites

- Full repository suites, `--all-providers`, integration suites, and browser E2E suites are excluded under the targeted-testing rule.
- Live Azure Blob conformance (`snapshot-protocol-blob.test.js`) requires `.env.remote` storage credentials and is excluded.
- Running TLC on the other 236 unchanged cases of `docs/formal/session-orchestration/` is not required when their `.tla` files are untouched; `check-packet.sh` verifies all packet hashes and generated `.cfg` files.

## Source References

| Item | Location | Commit |
|---|---|---|
| Local blob store test file | `packages/sdk/test/local/blob-store.test.js` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Local turn lifecycle and eviction test file | `packages/sdk/test/local/turn-lifecycle.test.js` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Unit blob store factory test file | `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Unit workspace release and sweep test file | `packages/sdk/test/unit/session-workspace-release.test.mjs` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Formal packet checker | `docs/formal/session-orchestration/check-packet.sh` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Privacy check script | `scripts/check-repository-privacy.mjs` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
