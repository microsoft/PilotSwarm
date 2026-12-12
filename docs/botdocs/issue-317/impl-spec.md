# Implementation Spec: Fail-Closed Snapshot Probe, Eviction Sweep, and Formal Model

Status: Proposed · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

Items 1 and 2 of `#317` already live in the base branch `waldemort/rule-relaxed-batch-2026-12` (`packages/sdk/src/blob-store.ts` and `packages/sdk/test/local/blob-store.test.js`).
This stacked change completes item 3 in `packages/sdk/src/session-manager.ts` and adds new regression tests. It also delivers the standalone TLA+ model `SnapshotStore.tla` with TLC verification.

## File Ownership

| File | Role | Planned Changes |
|---|---|---|
| `packages/sdk/src/blob-store.ts` | Product fix (items 1 and 2, already in base via PR `#499`) | Already contains `isBlobNotFound`, narrowed `headSnapshot`, and fail-closed `dehydrate` / `checkpoint`. No further edits planned. |
| `packages/sdk/src/session-manager.ts` | Product fix (item 3) | Add `evictionProbeSkips` counter and `evictionProbeSkipCount()` method; fail closed when `probeSnapshot` throws in `sweepIdleSessions` (no legacy dehydrate, keep local dir and candidate entry, count and trace the skip). |
| `packages/sdk/test/local/turn-lifecycle.test.js` | New regression tests (item 3) | Append new tests covering `sweepIdleSessions` probe failures (generic error and non-`BlobNotFound` 404), skip counting, warning tracing, candidate retention, and recovery on subsequent sweep. |
| `docs/formal/session-orchestration/SnapshotStore.tla` | New TLA+ model | Directed model of blob session storage across two workers. Covers `commitSnapshot` CAS, `hydrate`, `dehydrate`, `checkpoint`, sweeps, worker exit, and lock loss across modes `main`, `pr499`, and `fix`. |
| `docs/formal/session-orchestration/tlc-templates.json` | Packet template | Register `SnapshotStore` constant order and formatting template. |
| `docs/formal/session-orchestration/cases.json` | Packet case specs | Add all `SnapshotStore` safety, comparison, fault, and witness cases. |
| `docs/formal/session-orchestration/cases.tsv` | Packet run manifest | Append all `SnapshotStore` cases in run order. |
| `docs/formal/session-orchestration/CORRESPONDENCE-<sha>-ss1.md` | Model-to-code mapping | Map every `SnapshotStore.tla` action, guard, constant, and invariant to exact `file:line` at HEAD. |
| `docs/formal/session-orchestration/README.md` | Packet index | Add `SnapshotStore.tla` rows and one line stating which assumptions of `RuntimeLoss` and `TurnCommit` it discharges. |
| `docs/formal/session-orchestration/SHA256SUMS` | Packet integrity | Refresh checksums for all tracked packet files so `check-packet.sh` passes. |

`RuntimeLoss.tla`, `WorkerShutdown.tla`, `SnapshotWarmDrop.tla`, and `TurnCommit.tla` are not edited.

## Ordered Implementation Steps

### Step 1: Add Failing Regression Tests for Item 3 (TDD Red)

Edit `packages/sdk/test/local/turn-lifecycle.test.js` by appending a new `describe("issue 317: sweepIdleSessions fails closed on snapshot probe errors", ...)` block with four new tests:

1. Unmarked folder with HTTP 503 probe failure: `sweepIdleSessions` returns `0` with no `checkpoint` or `dehydrate`. Local folder and candidate entry stay, `evictionProbeSkipCount()` is `1`, and a warning trace fires.
2. Recovery as versioned head: the next sweep probes a versioned head and returns `1`. It deletes the stale unmarked folder with zero uploads and removes the candidate entry.
3. Recovery as legacy-only folder: sweep 1 fails the probe and skips with count `1`. Sweep 2 probes `{ exists: false, version: 0 }`, runs legacy dehydrate, and returns `1`.
4. End-to-end with `SessionBlobStore`: a bare HTTP 404 rejects `probeSnapshot`. `sweepIdleSessions` returns `0`, uploads nothing, keeps the local folder, counts `1` skip, and traces a warning.

Run `packages/sdk/test/local/turn-lifecycle.test.js` and confirm all four new tests fail before the fix.

### Step 2: Implement Fail-Closed Probe Handling in `SessionManager`

Edit `packages/sdk/src/session-manager.ts`:

1. Import `type SnapshotProbe` alongside `supportsVersionedSnapshots` from `./snapshot-protocol.js`.
2. Add a private counter `private evictionProbeSkips = 0;` and a public read-only accessor `evictionProbeSkipCount(): number`.
3. In `sweepIdleSessions`, inside `_withSessionLock(sessionId, "eviction", ...)`:
   - After reading `dirExists` and `committedMarker`, if `dirExists && !committedMarker && this.sessionStore && supportsVersionedSnapshots(this.sessionStore)`:
     - Call `await this.sessionStore.probeSnapshot(sessionId)` inside a `try` / `catch`.
     - On error: increment `this.evictionProbeSkips`, call `emitSessionManagerTrace(sessionId, \`eviction skipped: snapshot probe failed (${normalizeError(probeErr).message}); keeping local cache\`, { level: "warn" })`, and `return`.
     - After a successful probe, re-check `if (this._drainKeepsCut(sessionId)) return;` before workspace release or warm-handle disconnect.
   - Reuse the probed result in the unmarked-dir branch instead of calling `probeSnapshot(...).catch(() => null)`.

```ts
if (dirExists && !committedMarker && this.sessionStore && supportsVersionedSnapshots(this.sessionStore)) {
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
2. Run all targeted Vitest and `node --test` files listed in `test-spec.md`.
3. Confirm zero existing tests fail or need edits.

### Step 4: Author `SnapshotStore.tla` and Formal Packet Files

1. Create `docs/formal/session-orchestration/SnapshotStore.tla` with:
   - Two workers (`w1`, `w2`), one session, store head (`none`, `legacy`, `versioned` + version + ETag), and probe outcomes (`known`, `absent`, `failed`, `other404`).
   - Actions for `commitSnapshot` (`ifMatch`/`ifNoneMatch`), `hydrate`, `dehydrate`, `checkpoint`, idle sweep, drain sweep + worker exit (`LocalSurvivesExit`), and bounded lock loss.
   - Modes `main`, `pr499`, `fix`, plus isolated fault flags (`fail-open-dehydrate`, `fail-open-checkpoint`, `any-404-absent`, `swallow-sweep-probe`, `no-cas-condition`, `hydrate-uncommitted`).
   - Safety invariants and witnesses (including the `#317` overwrite in `main`, permanent outage design limit, and drain legacy-only loss design limit).
2. Add the template entry in `tlc-templates.json` and all cases in `cases.json` and `cases.tsv`.
3. Run `tlc_cases.py gen`, SANY syntax checking, and exhaustive TLC (`tla2tools.jar` v1.7.4) on every `SnapshotStore` case.
4. Confirm every case hits its exact expected result (`PASS` or expected `safety` violation) with zero timeouts and non-vacuous state counts.
5. Author `CORRESPONDENCE-<sha>-ss1.md`, update `README.md` (including the one line on `RuntimeLoss` and `TurnCommit` assumptions discharged), regenerate `SHA256SUMS`, and verify `./docs/formal/session-orchestration/check-packet.sh`.

### Step 5: Final Verification

1. Run `node scripts/check-repository-privacy.mjs`.
2. Verify `git diff` does not modify `RuntimeLoss.tla`, `WorkerShutdown.tla`, `SnapshotWarmDrop.tla`, `TurnCommit.tla`, or `CHANGELOG.md`.

## Source References

| Target | Location | Commit |
|---|---|---|
| `SessionManager.sweepIdleSessions` | `packages/sdk/src/session-manager.ts:2687-2780` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| `SessionManager.shutdownCount` (existing counter pattern) | `packages/sdk/src/session-manager.ts:5152-5154` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| `emitSessionManagerTrace` | `packages/sdk/src/session-manager.ts:216-231` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| `SessionBlobStore` fail-closed methods (PR `#499`) | `packages/sdk/src/blob-store.ts:237-454`, `packages/sdk/src/blob-store.ts:626-766` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Formal packet runner and checker | `docs/formal/session-orchestration/run-tlc.sh`, `docs/formal/session-orchestration/check-packet.sh` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Existing `turn-lifecycle.test.js` eviction tests | `packages/sdk/test/local/turn-lifecycle.test.js:610-709` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
