# Implementation Spec: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Proposed · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

Items 1 and 2 of `#317` already live in base branch `waldemort/rule-relaxed-batch-2026-12` via PR `#499`.
This stacked change completes item 3 in `packages/sdk/src/session-manager.ts` and adds five regression tests.
It also delivers the standalone TLA+ model `SnapshotStore.tla` with 26 TLC cases.

## File Ownership

| File | Role | Planned Changes |
|---|---|---|
| `packages/sdk/src/blob-store.ts` | Product fix (items 1 and 2, landed in base via PR `#499`) | Added `isBlobNotFound(error)`; narrowed `headSnapshot` 404 check; rethrew probe errors in `dehydrate` and `checkpoint`. No further edits here. |
| `packages/sdk/test/local/blob-store.test.js` | Tests and relaxed stubs (landed in base via PR `#499`) | Added `getProperties` 404 `BlobNotFound` stubs to three existing fake clients; appended four fail-closed regression tests. |
| `packages/sdk/src/session-manager.ts` | Product fix (item 3, this PR) | Add `evictionProbeSkips` and `evictionProbeSkipCount()`; check `_legacyPublishBlocker` before probing; fail closed on `probeSnapshot` errors in `sweepIdleSessions`. |
| `packages/sdk/test/local/turn-lifecycle.test.js` | New regression tests (item 3, this PR) | Append five tests covering probe rejection, skip counting, tracing, versioned and legacy recovery, bare 404 end-to-end, and dirty-dir reclaim without probing. |
| `docs/formal/session-orchestration/SnapshotStore.tla` | New TLA+ model (this PR) | Directed model of blob session storage across two workers covering `commitSnapshot` CAS, `hydrate`, `dehydrate`, `checkpoint`, sweeps, worker exit, and lock loss. |
| `docs/formal/session-orchestration/tlc-templates.json` | Packet template (this PR) | Register `SnapshotStore` constant order and formatting template. |
| `docs/formal/session-orchestration/cases.json` and `cases.tsv` | Packet cases (this PR) | Add 26 `SnapshotStore` cases (5 holds, 6 fault-isolation holds, 4 comparisons, 6 deliberate faults, 3 witnesses, 2 design-limit witnesses). |
| `docs/formal/session-orchestration/CORRESPONDENCE-c953b0eb-ss1.md` | Model-to-code mapping (this PR) | Map every `SnapshotStore.tla` action, guard, constant, and invariant to exact `file:line` at HEAD. |
| `docs/formal/session-orchestration/README.md` and `SHA256SUMS` | Packet index and integrity (this PR) | Add `SnapshotStore.tla` rows, assumption-discharge line for `RuntimeLoss` and `TurnCommit`, and refreshed checksums. |

`RuntimeLoss.tla`, `WorkerShutdown.tla`, `SnapshotWarmDrop.tla`, and `TurnCommit.tla` are not edited.

## Part 1: Items 1 and 2 (Landed in Base via PR `#499`)

These steps already exist in `waldemort/rule-relaxed-batch-2026-12`:

1. Added `isBlobNotFound(error)` in `packages/sdk/src/blob-store.ts` beside `isArtifactCreateConflict`:

```ts
function isBlobNotFound(error: any): boolean {
    const errorCode = String(error?.details?.errorCode || error?.code || "");
    return error?.statusCode === 404 && errorCode === "BlobNotFound";
}
```

2. Narrowed `SessionBlobStore.headSnapshot` from `error?.statusCode === 404` to `isBlobNotFound(error)`.
3. Updated `SessionBlobStore.dehydrate` and `SessionBlobStore.checkpoint` catch blocks to log `"aborting legacy upload and keeping local files"` and rethrow `probeErr`.
4. Added `getProperties()` stubs returning 404 `BlobNotFound` to three fake clients in `packages/sdk/test/local/blob-store.test.js` under the PR `#499` `existing-test-edit` relaxation, and appended four fail-closed regression tests.

## Part 2: Ordered Steps for Item 3 and Formal Model (This PR)

### Step 1: Add Failing Regression Tests for Item 3 (TDD Red)

Append a `describe("issue 317: sweepIdleSessions fails closed on snapshot probe errors", ...)` block to `packages/sdk/test/local/turn-lifecycle.test.js`:

1. Unmarked folder with HTTP 503 probe failure: `sweepIdleSessions` returns `0` with no `checkpoint` or `dehydrate`. Local folder and candidate entry stay, `evictionProbeSkipCount()` is `1`, and a warning trace fires.
2. Recovery as versioned head: sweep 2 probes a versioned head and returns `1`. It deletes the stale unmarked folder with zero uploads and removes the candidate entry.
3. Recovery as legacy-only folder: sweep 1 fails the probe and skips with count `1`. Sweep 2 probes `{ exists: false, version: 0 }`, runs legacy dehydrate, and returns `1`.
4. End-to-end with `SessionBlobStore`: a bare HTTP 404 rejects `probeSnapshot`. `sweepIdleSessions` returns `0`, uploads nothing, keeps the local folder, counts `1` skip, and traces a warning.
5. Dirty unmarked folder during outage: `writeTurnSentinel` marks the folder dirty and `probeSnapshot` rejects with 503. `sweepIdleSessions` deletes the folder locally, returns `1`, skips probing, and keeps skip count `0`.

### Step 2: Implement Fail-Closed Probe Handling in `SessionManager`

Edit `packages/sdk/src/session-manager.ts`:

1. Import `type SnapshotProbe` from `./snapshot-protocol.js`.
2. Add `private evictionProbeSkips = 0;` and public `evictionProbeSkipCount(): number`.
3. In `sweepIdleSessions`, compute `publishBlocker` before probing so blocked dirty/cut unmarked folders still delete locally without probing.
4. For clean unmarked folders on a versioned-capable store, probe inside `try`/`catch`; on error increment `evictionProbeSkips`, trace a warning, and `return`.
5. Re-check `this._drainKeepsCut(sessionId)` after the probe and reuse `probedHead` below.

```ts
const publishBlocker = dirExists && !committedMarker ? this._legacyPublishBlocker(sessionId) : null;
let probedHead: SnapshotProbe | null = null;
if (dirExists && !committedMarker && !publishBlocker && this.sessionStore && supportsVersionedSnapshots(this.sessionStore)) {
    try {
        probedHead = await this.sessionStore.probeSnapshot(sessionId);
    } catch (probeErr: unknown) {
        this.evictionProbeSkips += 1;
        emitSessionManagerTrace(sessionId, `eviction skipped: snapshot probe failed (${normalizeError(probeErr).message}); keeping local cache`, { level: "warn" });
        return;
    }
    if (this._drainKeepsCut(sessionId)) return;
}
```

### Step 3: Build, Typecheck, and Verify Item 3 Tests (TDD Green)

1. Run `npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk`.
2. Run all targeted Vitest and `node --test` suites in `test-spec.md`.
3. Confirm zero existing tests fail or require edits.

### Step 4: Author `SnapshotStore.tla` and Formal Packet Files

1. Write `docs/formal/session-orchestration/SnapshotStore.tla` for two workers with `none`, `legacy`, and `versioned` heads and `known`, `absent`, `failed`, and `other404` probes. Model `commitSnapshot` CAS, `hydrate`, `dehydrate`, `checkpoint`, sweeps, drain exit, and lock loss.
2. Register `SnapshotStore` in `tlc-templates.json` and add 26 cases to `cases.json` and `cases.tsv`. Match the packet `mode`/`meaning` taxonomy and include six `ss.iso-*` isolation holds.
3. Run `tlc_cases.py gen`, SANY, and exhaustive TLC (`tla2tools.jar` v1.7.4, Java 21) on every `SnapshotStore` case.
4. Write `CORRESPONDENCE-c953b0eb-ss1.md` with exact HEAD line numbers, update `README.md` (including the `RuntimeLoss`/`TurnCommit` assumption-discharge line), refresh `SHA256SUMS`, and verify `./docs/formal/session-orchestration/check-packet.sh`.

### Step 5: Final Verification

1. Run `node scripts/check-repository-privacy.mjs`.
2. Verify `RuntimeLoss.tla`, `WorkerShutdown.tla`, `SnapshotWarmDrop.tla`, `TurnCommit.tla`, and `CHANGELOG.md` are untouched.

## Source References

| Target | Location | Commit |
|---|---|---|
| `SessionManager.sweepIdleSessions` | `packages/sdk/src/session-manager.ts:2689-2795` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `SessionManager.evictionProbeSkipCount` | `packages/sdk/src/session-manager.ts:5176-5178` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `SessionManager` legacy publish paths | `packages/sdk/src/session-manager.ts:4495-4764`, `packages/sdk/src/session-manager.ts:5130-5144` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `SessionBlobStore` fail-closed methods (PR `#499`) | `packages/sdk/src/blob-store.ts:237-454`, `packages/sdk/src/blob-store.ts:626-766`, `packages/sdk/src/blob-store.ts:1250-1253` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Formal packet runner and checker | `docs/formal/session-orchestration/run-tlc.sh`, `docs/formal/session-orchestration/check-packet.sh` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Existing `turn-lifecycle.test.js` eviction tests | `packages/sdk/test/local/turn-lifecycle.test.js:610-709` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
