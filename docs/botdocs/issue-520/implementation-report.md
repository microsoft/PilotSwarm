# Issue 520: Guard-Only Implementation Report

**Status:** Complete on branch `waldemort/issue-520-a-refused-resume-ends-in-a-lossy-replay` (product commit `b48d49b6`, model commit `8814645a`).

PR 525 now ships only the refused-resume lossy-replay guard on the versioned snapshot protocol.
All conditional delete and first-turn reset changes from earlier rounds are removed and restored to `main` (`498c7bf0`).

## Round History

Earlier commits on PR 525 (up to `8ff341b1`) also changed the first-turn reset and added conditional `discardSnapshot` to both session stores. Those rounds also added `SnapshotStore.tla` batches `ss4` through `ss6`.
Three independent review rounds raised zero defects in the guard and five remaining blockers in the conditional delete and reset change.
On 2026-12-14, the owner shrank PR 525 to the guard only and moved the conditional delete and reset work to a future issue. `SnapshotStore` returned to `main`, and `TurnConsistency` ran a directed TLC check.

## Final Diff Against `main` (`498c7bf0`)

| Area | Files Changed | Summary |
|---|---|---|
| Product code (`packages/sdk/src/`) | 2 | `session-proxy.ts` (guard + message helper), `session-lifecycle.ts` (comment only). |
| Tests (`packages/sdk/test/`) | 2 | New `refused-resume-keeps-snapshot.test.js` (7 guard + 3 controls); `turn-consistency-findings.test.js` (only F11 flipped from `it.fails` to `it`). |
| Formal models (`docs/formal/`) | 12 | `session-orchestration/` byte-for-byte identical to `main`; `session-consistency/` updated for `F520` (`192` cases, `39` directed run). |
| Documents and changelog | 5 | `docs/botdocs/issue-520/*.md` (4 files), `CHANGELOG.md` (`#520` entry only). |

## Directed TLC Reach Argument (`TurnConsistency.tla`)

Only action `Recov(w)` evaluates the new flag `F520` or sets the new ghost flag `"guardThrew"`.
Only action `Open(w)` can set `at[w].pc = "recov"`, via a refused resume (`BRefuse > 0`) or a later turn seeing an empty store (`~FirstTurn(a) /\ head.k = "none"`).
Inside `Recov(w)`, `F520` is read only when `BStore > 0`, `BRefuse > 0`, or (`BRt > 0` while `head.k # "none"`).

| Category | Count | Basis |
|---|---|---|
| Directed cases run on `b48d49b6` | 39 | Every new case (9), edited case (15), and `BRefuse > 0` case. Also every `Head0 = "none"` case with `MaxTurn >= 2` that can reach a guarded `Recov` branch. All `39/39` matched. |
| Not run: `Head0 != "none"` and `BRefuse = 0` | 130 | At `Init`, `oIx = 2`, so `FirstTurn(a)` is always false, `head.k` never becomes `"none"`, and `Has("res")` is always false; `Recov` is unreachable. |
| Not run: `Head0 = "none"`, `MaxTurn = 1`, `BRefuse = 0` | 9 | `oIx` stays `1`, so `FirstTurn(a)` is always true; `Open` never enters `Recov`. |
| Not run: `Head0 = "none"`, `BRefuse = 0`, `BStore = 0`, and (`BRt = 0` or `BLock = BSweep = 0`) | 14 | Even if `Recov` runs with `head.k = "none"`, none of the three `F520`-guarded branches can fire. |

Every one of the `153` unrun cases has an identical generated `.cfg` to `main` (`498c7bf0`) aside from the unreached constant `F520 = TRUE`.

## Verification Summary

Build, lint, privacy, wording, annotation, packet, and targeted SDK test results are verified on the final head on `pse-devws8`. Exact counts are recorded in `result/issue-520-guard-only`.
The parent session runs the scaled-out all-providers suite and final cross-family review after push.

## Source References

| Item | Location | Commit |
|---|---|---|
| Product code | `packages/sdk/src/session-proxy.ts`, `packages/sdk/src/session-lifecycle.ts` | `b48d49b6` |
| Regression tests | `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js`, `packages/sdk/test/local/turn-consistency-findings.test.js` | `b48d49b6` |
| Formal model packet | `docs/formal/session-consistency/` | `8814645a` |
| Restored store model | `docs/formal/session-orchestration/` | `498c7bf0` |
