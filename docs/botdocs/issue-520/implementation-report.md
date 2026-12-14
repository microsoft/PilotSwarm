# Issue 520: Guard-Only Implementation Report

**Status:** Complete on branch `waldemort/issue-520-a-refused-resume-ends-in-a-lossy-replay` (product commit `6951613a`, model commit `098751f2`).

PR 525 ships only the refused-resume lossy-replay guard on the versioned snapshot protocol.
Every non-typed guard failure throws one fixed constant message (`STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE`), keeping the original error in `cause` and worker trace.

## Round History

Earlier commits (up to `8ff341b1`) combined the guard with a non-deleting first-turn reset and conditional `discardSnapshot`; after three reviews those moved to a follow-up issue.
Guard-only head `c5c9a625` received one review finding classifier leaks through session IDs and cause text, model scope gaps, and doc omissions.
This round fixes all six findings by throwing one fixed constant message, adding classifier/typed-error/control tests, tightening the model and correspondence, and narrowing all claims.

## Final Diff Against `main` (`498c7bf0`)

| Area | Files Changed | Summary |
|---|---|---|
| Product code (`packages/sdk/src/`) | 2 | `session-proxy.ts` (constant guard message + guarded recovery), `session-lifecycle.ts` (comment only). |
| Tests (`packages/sdk/test/`) | 2 | `refused-resume-keeps-snapshot.test.js` (14 guard + 4 controls); `turn-consistency-findings.test.js` (only F11 flipped to `it`). |
| Formal models (`docs/formal/`) | 12 | `session-orchestration/` identical to `main`; `session-consistency/` bound to `6951613a` (`193` cases, `22` directed re-run). |
| Documents and changelog | 5 | `docs/botdocs/issue-520/*.md` (4 files), `CHANGELOG.md` (`#520` entry only). |

## Directed TLC Reach Argument (`TurnConsistency.tla`)

Only `Recov(w)` reads `F520` or writes `GuardThrowFlags` (`guardThrew`, `guardTry1..3`).
Only `W_NoGuardGiveUp` reads `guardTry1..3`, and `GuardThrowFlags(w, guard)` is a subset of `GhostFlags` (`TypeOK` preserved).

| Category | Count | Basis |
|---|---|---|
| Directed cases run at `6951613a` | 22 | Every new or edited case (`wit.520-guard-gives-up`, `wit.520-stale-lossy-delete`, `find.f11-stale-lossy-delete`) plus all `BRefuse > 0` cases and `fix.f11-guard-and-reset`. All `22/22` matched. |
| Unchanged directed cases verified at `b48d49b6` | 17 | `Head0 = "none"` / `Fix`-edited cases whose `.cfg` and enabled invariants did not change between `b48d49b6` and `098751f2` (none reads `guardTry1..3`). All `17/17` matched at `b48d49b6`. |
| Unchanged syntactically unreachable cases | 154 | Identical `.cfg` to `main` (`498c7bf0`) aside from unreached `F520 = TRUE`: 130 with `Head0 != "none"` and `BRefuse = 0`; 9 with `Head0 = "none"`, `MaxTurn = 1`, `BRefuse = 0`; 15 with `Head0 = "none"`, `BRefuse = 0`, `BStore = 0`, and (`BRt = 0` or `BLock = BSweep = 0`). |

## Verification Summary

Build, lint, privacy, wording, style, annotation, packet, and SDK tests are verified on the final head on `pse-devws8`. Exact counts are recorded in `result/issue-520-guard-fix1`.
The parent session runs the scaled-out all-providers suite and independent review after push.

## Source References

| Item | Location | Commit |
|---|---|---|
| Product code | `packages/sdk/src/session-proxy.ts`, `packages/sdk/src/session-lifecycle.ts` | `6951613a` |
| Regression tests | `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js`, `packages/sdk/test/local/turn-consistency-findings.test.js` | `6951613a` |
| Formal model packet | `docs/formal/session-consistency/` | `098751f2` |
| Restored store model | `docs/formal/session-orchestration/` | `498c7bf0` |
