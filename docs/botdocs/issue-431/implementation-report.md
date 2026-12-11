# Implementation Report: Issue 431 Immediate Background Task Cancel on Cut

**Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`. **Branch:** `waldemort/issue-431-a-lost-lock-cut-leaves-the-session-s-bac`. **Issue:** [#431](https://github.com/microsoft/PilotSwarm/issues/431).

When a turn loses its activity lock or gets a terminal cancel, `runTurn` now aborts the model run. It also cancels background shells and agents at once. The worker awaits the bounded teardown before releasing the session lock and returning `{ type: "cancelled" }`. Drain cuts and post-commit cancellations keep their prior behavior.

## What Changed and Why

| File | Change | Reason |
| --- | --- | --- |
| `packages/sdk/src/managed-session.ts` | Exposed `endTurnShellsAfterLoss({ deadlineMs, rounds })` as `@internal` with scaled `cancelWaitMs` and a direct `runtimeLost` branch | Shares one bounded cancel plus 3 s pid-kill reserve teardown path across issues \#478 and \#431 |
| `packages/sdk/src/session-manager.ts` | Exported `WORKSPACE_RELEASE_DEADLINE_MS` (`20_000` ms) | Lets `session-proxy.ts` reuse the exact teardown deadline constant from issue \#331 |
| `packages/sdk/src/session-proxy.ts` | Tracked `activeSession`; updated `latchCancelled(alreadyAborted)` to abort and start `endTurnShellsAfterLoss` on non-drain cuts; awaited completion in `withRunTurnLock`'s `finally` | Stops orphaned background shells before the 35-minute sweep or forever without a store. Keeps drain and post-commit behavior intact |
| `packages/sdk/test/local/lost-lock-shell-cancel.test.js` | Added 8 regression and guard tests (`T1`–`T8`) using `makeRunTurnHarness`, real `ManagedSession`, and `fakeProcessHost` | Pins lost-lock cancel with and without a store, process-group kills, drain/post-commit guards, `mayStillSend` ordering, pid fallback, and lock-release ordering |

## Deviations From Specs

Round 1 initially implemented a standalone `cancelCutSessionTasks` loop in `session-proxy.ts` with a new `ManagedSession.killListedShells()` helper. During Round 1 review, we simplified this to reuse `@internal ManagedSession.endTurnShellsAfterLoss({ deadlineMs, rounds })` and added mid-run `abort()` before task cancel inside `latchCancelled(alreadyAborted = false)`. All three spec documents (`design-spec.md`, `impl-spec.md`, `test-spec.md`) were updated to match the final implementation.

## Tests Run

All commands ran on `pse-devws4-builder-0` with Node `24.22.1` and `PG*`/`AZURE_*` unset on the final merged head:

| Command | Result | Details |
| --- | --- | --- |
| `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` | PASS | All 3 workspaces built, `tsc --noEmit` passed, privacy check passed (exit 0) |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/lost-lock-shell-cancel.test.js` | PASS (8/8) | `T1`, `T2`, `T4`, `T5`, `T7` failed red-first on `f7e250c3`; `T8` failed red-first on `587a83a3`; all 8 pass on final head |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-run-turn.test.js` | PASS (64/64) | Covers `#382` lost-lock cuts, post-commit lock loss, and `runTurnV4` exits |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-inactivity-watchdog.test.js` | PASS (13/13) | Covers `#478` `endTurnShellsAfterLoss` and pid-kill reserve |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/stop-turn.test.js` | PASS (20/20) | Covers `cancelBackgroundTasks`, `cancelBackgroundTasksWithin`, and abort paths |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-lifecycle.test.js` | PASS (31/31) | Covers snapshot commit, `session.snapshot_unpublished`, and drain/cut markers |
| `node --test packages/sdk/test/unit/session-workspace-release.test.mjs` | PASS (26/26) | Covers `SessionManager` shell cancel, lost-runtime kill, and drain sweep |
| `node --test packages/sdk/test/unit/process-tree.test.mjs` | PASS (45/45) | Covers `killProcessTree`, `killShellProcessScopes`, and `killListedShellsEach` |

## Review Rounds

| Round | Verdict | Findings and Resolution |
| --- | --- | --- |
| 1 (`587a83a3`) | `changes_required` | **Blocker:** `latchCancelled()` reached via `lockCut()` / `mayStillSend()` mid-run cancelled shells before aborting the model run. **Fixed:** `latchCancelled(alreadyAborted = false)` now aborts `target` before cancelling tasks; `cancelPoll` passes `alreadyAborted = true`; added red-first test `T8`. **Minor 1:** Duplicated `endTurnShellsAfterLoss` logic and `killListedShells` wrapper. **Fixed:** Exposed `@internal ManagedSession.endTurnShellsAfterLoss({ deadlineMs, rounds })` and reused it. **Minor 2:** Spec mentioned `implementation-report.md` and superseded `CHANGELOG.md` lines 175–177. **Fixed:** Clarified in `design-spec.md`, `impl-spec.md`, and `test-spec.md`. |
| 2 (`3001c020`) | `approved` | **Minor (non-blocking):** `cancelCutSessionTasks` keeps a fallback branch for test fakes without `endTurnShellsAfterLoss`, and `endTurnShellsAfterLoss` does not emit an activity trace count. Recorded in Follow-ups below. |

## Compatibility

No existing test, fixture, snapshot, or test helper was edited or deleted. Public SDK exports, management methods, Web API routes, MCP tools, agent tools, and CLI flags did not change. Configuration keys, event types, stored state, SQL schemas, and orchestration versions also stayed unchanged.

Verification commands run against `origin/main`:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/sdk/test
```

Result of `git diff --name-status origin/main...HEAD -- packages/sdk/test`: only `A packages/sdk/test/local/lost-lock-shell-cancel.test.js` (purely additive).

## Changelog entry

### Lost-lock and terminal-cancel cuts end background shells immediately

When a turn loses its activity lock or gets a terminal cancel outside a worker drain, the worker aborts the model run. It cancels the session's background shells and agents at once. On POSIX hosts, the cancel also kills shell process groups and sessions. Teardown runs under a 20 s deadline with a 3 s pid-kill fallback reserve.

The activity waits for this cleanup before releasing the session lock and returning `cancelled`. Orphaned shells no longer mutate the workspace until the 35-minute idle eviction sweep, or indefinitely without a session store. Worker drain cuts keep today's behavior, leaving shell teardown to `SessionManager.shutdown()` after `CopilotClient.stop()`.

Note on the `#382` entry (`CHANGELOG.md` lines 155–157 and 175–178): the 35-minute idle wording and no-store sentence already landed in `1544a67e`. Non-drain cuts now cancel background tasks before the activity returns; the sweep still reclaims the workspace and local copy.

## Follow-ups

- Optional observability polish (Round 2 minor): return cancelled and killed counts from `ManagedSession.endTurnShellsAfterLoss()` so `session-proxy.ts` can log an activity trace line.
- Optional cleanup (Round 2 minor): remove the `cancelBackgroundTasksWithin` test-fake fallback in `cancelCutSessionTasks` once all fakes provide `endTurnShellsAfterLoss`.
