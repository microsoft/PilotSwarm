# Issue 520: Guard-Only Implementation Spec

**Status:** Bound to product commit `6951613a` on top of `main` (`498c7bf0`).

This change modifies only two product files in `packages/sdk/src`.
Every other product file equals `main` byte for byte.

## Product Changes

Only `session-proxy.ts` changes runtime behavior; `session-lifecycle.ts` updates one JSDoc comment.

| File | Hunk | Why the Guard Needs It |
|---|---|---|
| `packages/sdk/src/session-proxy.ts` | Add private constant `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` | Fixed text (`Could not recover session state. No fresh replay was attempted.`) with no ID, digits, cause text, or classifier tokens for bounded retry. |
| `packages/sdk/src/session-proxy.ts` | Replace swallowing `try / catch` in `if (lifecycle)` refused-resume recovery | Traces and throws `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` with `{ cause }` on probe/download errors or non-typed second-open errors; preserves the three typed second-open errors unchanged. |
| `packages/sdk/src/session-lifecycle.ts` | Update `attemptStoreRecovery` JSDoc comment | Replaces the stale comment that assumed every failure ended against an empty store. |

## Restored Files

Every file touched by earlier revisions of PR 525 for conditional delete and reset redesign equals `498c7bf0` byte for byte.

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

When `getOrCreate` throws a missing-state or lost-session error in `runTurn` and `lifecycle` is present, six outcomes exist.

| `attemptStoreRecovery` Outcome | Second `getOrCreate` Outcome | Activity Result |
|---|---|---|
| Throws (probe or download error) | Not called | Traces session ID and cause; throws `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` with `{ cause }`; generic bounded retry. |
| Returns `null` (`!probe.exists`) | Not called | Falls through to lossy replay (`turnIndex: 0`), unchanged from `main`. |
| Returns version `v` | Succeeds | Runs turn on restored snapshot with `lifecycleBaseVersion = v` and `lifecycleRehydrated = true`. |
| Returns version `v` | Throws `PackageToolBindingError` or `BoundAgentPackageUnavailableError` | Rethrows unchanged; outer catch returns `{ type: "error", retryable: false }`. |
| Returns version `v` | Throws `SessionLockAcquireTimeoutError` | Rethrows unchanged; outer catch records `session.error` (`session_lock_timeout`), updates CMS `error`, returns `{ type: "error" }`. |
| Returns version `v` | Throws any other error | Traces session ID, version, and cause; throws `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` with `{ cause }`; generic bounded retry. |

## Formal Model Alignment

`TurnConsistency.tla` promotes `lossy-guard` to shipped flag `F520` (`TRUE` by default) and keeps `first-reset` unshipped.
Because every non-typed guard failure throws one fixed constant message, `Recov(w)`'s single bounded `Thrown(w)` transition matches the code.
`Recov(w)` collapses probe, download, and second open into one step (no race coverage between them) and omits the three typed second-open errors.
All `118` `// TLA+:` comments in `packages/sdk/src` match `CORRESPONDENCE-6951613a.md` (`0` differences in default and `--lines` checks).

## Source References

| Item | Location | Commit |
|---|---|---|
| `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` | `packages/sdk/src/session-proxy.ts:1015-1024` | `6951613a` |
| Guarded `if (lifecycle)` block | `packages/sdk/src/session-proxy.ts:3270-3316` | `6951613a` |
| Outer catch typed error handling | `packages/sdk/src/session-proxy.ts:6548-6585` | `6951613a` |
| `attemptStoreRecovery` comment | `packages/sdk/src/session-lifecycle.ts:392-400` | `6951613a` |
| Correspondence map | `docs/formal/session-consistency/CORRESPONDENCE-6951613a.md` | `098751f2` |
