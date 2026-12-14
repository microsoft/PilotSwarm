# Issue 520: Guard-Only Implementation Spec

**Status:** Bound to product commit `b48d49b6` on top of `main` (`498c7bf0`).

This change modifies only two product files in `packages/sdk/src`.
Every other product file equals `main` byte for byte.

## Product Changes

Only `session-proxy.ts` changes runtime behavior; `session-lifecycle.ts` updates one JSDoc comment to match the guard contract.

| File | Hunk | Why the Guard Needs It |
|---|---|---|
| `packages/sdk/src/session-proxy.ts` | Add private `buildStoredSnapshotResumeFailureMessage` | Builds a retryable error message that strips `SESSION_STATE_MISSING_PREFIX` and omits the version number so `401` cannot trip auth classification. |
| `packages/sdk/src/session-proxy.ts` | Replace swallowing `try / catch` in `if (lifecycle)` refused-resume recovery | Rethrows probe or download failures; retries `getOrCreate` when `recoveredVersion != null`; preserves typed non-retryable or lock-timeout errors and wraps other second-open errors with `{ cause }`. |
| `packages/sdk/src/session-lifecycle.ts` | Update `attemptStoreRecovery` JSDoc comment | Replaces the inaccurate comment that assumed every failure ended against an empty store. |

## Restored Files

Every file touched by earlier revisions of PR 525 for the conditional delete and reset redesign is restored byte for byte to `498c7bf0`.

| Restored Path | Status Against `498c7bf0` |
|---|---|
| `packages/sdk/src/blob-store.ts` | Identical |
| `packages/sdk/src/session-store.ts` | Identical |
| `packages/sdk/src/snapshot-protocol.ts` | Identical |
| `packages/sdk/src/session-manager.ts` | Identical |
| `packages/sdk/test/helpers/snapshot-conformance.js` | Identical |
| `packages/sdk/test/local/workflow-intake-adoption.test.js` | Identical |
| `docs/formal/session-orchestration/` (entire folder) | Identical (`364` cases, `SHA256SUMS OK`) |

## Execution Paths After the Guard

When `getOrCreate` throws a missing-state or lost-session error in `runTurn` and `lifecycle` is present, four outcomes exist.

| `attemptStoreRecovery` Outcome | Second `getOrCreate` Outcome | Activity Result |
|---|---|---|
| Throws (probe or download error) | Not called | Rethrows store error; snapshot stays intact; orchestration retries. |
| Returns `null` (probe answered `!exists`) | Not called | Falls through to lossy replay (`turnIndex: 0`), unchanged from `main`. |
| Returns version `v` (snapshot restored) | Succeeds | Runs turn on restored snapshot with `lifecycleBaseVersion = v` and `lifecycleRehydrated = true`. |
| Returns version `v` (snapshot restored) | Throws typed binding or lock error | Rethrows unchanged so outer catch returns the exact typed activity result. |
| Returns version `v` (snapshot restored) | Throws any other error | Throws `Error(buildStoredSnapshotResumeFailureMessage(...), { cause })`; snapshot stays intact; orchestration retries. |

## Formal Model Alignment

`TurnConsistency.tla` promotes the proposed `lossy-guard` switch to shipped mode flag `F520` (`TRUE` by default).
Proposed switch `first-reset` stays unshipped in `Fixes`.
All `// TLA+:` comments in `packages/sdk/src` map 1-to-1 to `CORRESPONDENCE-b48d49b6.md` (`118` rows, `118` comments, `0` differences in both default and `--lines` checks).

## Source References

| Item | Location | Commit |
|---|---|---|
| `buildStoredSnapshotResumeFailureMessage` | `packages/sdk/src/session-proxy.ts:1015-1025` | `b48d49b6` |
| Guarded `if (lifecycle)` block | `packages/sdk/src/session-proxy.ts:3270-3314` | `b48d49b6` |
| `attemptStoreRecovery` comment | `packages/sdk/src/session-lifecycle.ts:392-400` | `b48d49b6` |
| Correspondence map | `docs/formal/session-consistency/CORRESPONDENCE-b48d49b6.md` | `8814645a` |
