# Implementation Report: Background Commands Holding Turns Open (#467, #625)

**Branch:** `waldemort/issue-467-control-tool-turn-boundaries-wait-wait-o` · **Base:** `25f8b38983` · **Issues:** #467, #625

## What Changed and Why

Two product files changed (`+295 / -101`, 396 total changed lines, `+194` net) to fix #467 and #625 together.

| Area | Change |
|---|---|
| Wait-tool guard (#467) | All six wait tools probe `rpc.tasks.list()` (5s bound) before storing. Active attached shells or running native tasks return `failureToolResult` naming id, description, run time, and next steps. Detached shells and idle native tasks do not block waits. Every wait rechecks the turn boundary and stop state synchronously after its final `await`. |
| Stale-wait drop (#467) | A new `assistant.turn_start` after `assistant.idle` drops stored wait actions from `pendingActions`. This restores tools and final completion even across an unsettled `session.idle`. |
| Deferred row state (#467) | Removed mid-turn `catalog.updateSession` writes on `session.wait_started` and `session.input_required_started` in `session-proxy.ts`. The row stays `running` (keeping `active_turn_index` intact for Stop and steer) until `completeTurnWriteback` runs at turn end. |
| Inactivity and reminder (#625) | Inactivity probes count only turn-holding tasks (keeping `WORKSPACE_BUSY` unchanged) and log id, description, and run time. After 15 minutes past `assistant.idle`, one `mode: "immediate"` reminder per task id is sent via `SteerTurnState`, with no auto-kill. |
| Bounded teardown (#625) | Guard unwinds bound `abort()` at 5s and mark failed, timed-out, reminder-pending, or non-idle aborts unsettled so `session-proxy.ts` drops the warm handle even on exceptional exits. Teardown logs ended commands from `onFirstList`, cancels, and PID kills without copying raw command text. |
| Formal model | Added `F467` and `RunMidWait` to `TurnConsistency.tla`, updated correspondence and checksums, and ran 8 directed TLC cases (8/8 expected verdicts). |

## Deviations from the Specs

- Kept shell metadata inside a private bounded `knownShellLabels` map keyed by `listedShellTask(shell)` instead of adding fields to `ListedShell` in `process-tree.ts`.
- Kept exported `ManagedSession` method signatures unchanged (including `.call(plainObj)` compatibility verified by `process-tree.test.mjs`) by using private `cancelTaskHooks` and `endTurnShellsAfterLossInternal`.
- Replaced `probeLiveBackgroundWork` with a direct sync-throw-safe `probeTurnHoldingTasks` call.

## Review Rounds

| Round | Verdict | Actions taken |
|---|---|---|
| Round 1 | Changes required (11 findings) | Fixed all 11 findings. Added synchronous post-await boundary checks, `SteerTurnState` reminder confirmation, and guard/generation invalidation. Marked unsettled aborts, improved teardown evidence, restored exported `ManagedSession` signatures, strengthened real tests, updated `TurnConsistency.tla`, and completed the additions table. |
| Round 2 | Changes required (9 findings) | Fixed all 9 findings. Separated `pendingWaitStaleAfterIdle` across unsettled `session.idle`, settled on rejected reminders, and caught sync `rpc.tasks.list()` throws. Dropped stale `lastLiveTasks`, returned `failureToolResult` on post-probe refusals, verified 23/23 base failures, tested two-handle eviction, and trimmed product diff to 393 changed lines. |
| Round 3 | Changes required (5 findings) + F1 unit catch | Fixed all 5 findings and the `process-tree.test.mjs` `.call(plainObj)` unit catch. Consumed `takeUnsettledRun()` on throwing `runTurn` exits and marked in-flight reminders unsettled on guard unwind. Recorded abort-ended tasks inside `onFirstList`, proved 9/9 real-CLI base failures, and tightened stale-task test timing. |

## Compatibility

No existing test was edited or deleted, and no existing public SDK export, tool schema, event payload, SQL migration, or orchestration version changed.
Verified via `git diff --stat origin/main...HEAD` and `git diff origin/main...HEAD -- packages/sdk/test/` (only the two new files `turn-background-tasks.test.js` and `turn-background-tasks-real-cli.test.js` appear under `packages/sdk/test/`).

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 Full local suite | Step 1 PASS; Step 2 runs on final approved head | SDK+API unit (3,686 pass, 0 fail), horizon-store unit (42 pass), app (2,640 pass), deploy-scripts (405 pass), MCP (0 fail). Combine mode: full `--project local` runs at finalize; complete suite runs once later on the combined PR. |
| F2 Existing tests | PASS | 0 existing test files edited or deleted (`git diff --stat origin/main...HEAD`). |
| F3 No workaround | PASS | No unasked flags, knobs, or relaxed rules; `input.relax` is `null`. |
| F4 Component model | PASS | `TurnConsistency.tla` updated (`F467`, `RunMidWait`, `// TLA+:` comment, `check-packet.sh` OK); 8/8 directed TLC cases verified. |
| F5 Independent review | Pending Round 4 review | All findings from Rounds 1–3 and the F1 unit catch fixed; sealed for Round 4 review. |
| F6 What this adds | PASS | Full inventory documented in `design-spec.md` and PR body. |
| F7 No personal email | PASS | `check-repository-privacy.mjs` passed with 0 findings; owner cited only as `@affandar`; all commits use GitHub noreply author. |

## Test Results

### Base-Failure Proof on Unmodified `origin/main`

| Suite | Base Result | Individual Failure Causes |
|---|---|---|
| `turn-background-tasks.test.js` | 23/23 failed (0 missing exports) | Wait tools acknowledged instead of refused; stale wait kept; mid-turn row flipped to `waiting`; detached/idle spared watchdog; no live/ended logs; no reminder; hung `abort()` timed out. |
| `turn-background-tasks-real-cli.test.js` | 9/9 failed (all behavioral) | Async (1), `initial_wait` (2), detached-coexist (4), and native-idle-coexist (5) failed `success === false` (wait accepted); steer-bg (3) parked in 60s `waiting` instead of returning to `idle`; Stop (6) saw `state === "waiting"` instead of `"running"`; stale-wait drop (7) returned `"wait"` instead of `"completed"`; forgotten-cmd (8) and long-cmd (9) saw 0 reminders. |

### Verification on Current Head

| Command | Result | Details |
|---|---|---|
| `npm run build` (SDK + horizon-store + app web + app MCP) | PASS | 0 errors; product diff `+295 / -101` (396 total changed, `+194` net). |
| `docs/formal/session-consistency` SANY + 8 directed TLC cases | PASS | 8/8 expected verdicts; `check-packet.sh` 197 cases SHA256SUMS OK. |
| `npx vitest run test/local/turn-background-tasks.test.js` | PASS | 26/26 passed (includes R3-1, R3-2, R3-3, and R3-5 regressions). |
| `npx vitest run test/local/turn-background-tasks-real-cli.test.js` | PASS | 9/9 passed (real Copilot CLI + scripted local model). |
| `node --env-file-if-exists=.env --test packages/sdk/test/unit/*.test.mjs packages/sdk/api/test/*.test.mjs` | PASS | 3,686 passed, 0 failed, 1 skipped (includes `process-tree.test.mjs`). |
| `npm test --prefix packages/horizon-store` | PASS | 42 passed, 0 failed. |
| `npm test --prefix packages/app` | PASS | 2,640 passed, 0 failed, 19 skipped (tui, web, ui, mcp). |
| `npm run test:deploy-scripts` | PASS | 405 passed, 0 failed, 43 skipped. |
| `npm run test:mcp-server` | PASS | 0 failed. |
| `node scripts/check-repository-privacy.mjs` | PASS | 3,637 indexed files; 0 findings. |

## Changelog entry

- **SDK (#467):** Refuse turn-ending wait tools with a failure result while attached running shells or running native tasks hold `session.idle` back. Drop stale stored waits when a new model step starts after `assistant.idle`. Keep the CMS session row `running` until turn end so Stop and steer reach held-open turns.
- **SDK (#625):** Narrow inactivity probes to turn-holding tasks and log live tasks at each check. Send one reminder per task 15 minutes after `assistant.idle` without auto-killing. Bound `abort()` at 5 seconds on guard loss with unsettled-session eviction, and log ended commands on teardown.

## Follow-ups

1. Show a portal status indicator when a turn is held open by an attached background command (owner brief C.6).
2. Remove `session.wait_started` and `session.input_required_started` from `TURN_CONTROL_ELIGIBILITY_END_EVENTS` in `packages/app/ui/core/src/controller.js` (requires updating existing test `packages/app/ui/core/test/turn-control-controller.test.mjs`).
3. Convert pre-call `blockedAfterTurnBoundary()` to return `resultType: "failure"` across all tools (requires updating existing test `packages/sdk/test/local/non-canvas-control-tool-refusals.test.js`).

## Source References

| Item | File | Commit |
|---|---|---|
| Wait guards, stale-wait drop, reminder, bounded abort, teardown logging | `packages/sdk/src/managed-session.ts` | HEAD |
| Deferred mid-turn CMS row update and throwing unsettled-run eviction | `packages/sdk/src/session-proxy.ts` | HEAD |
| Formal model update (`F467`, `RunMidWait`) | `docs/formal/session-consistency/TurnConsistency.tla` | `2519bf8966` |
| Fake-timer and real-CLI regression suites | `packages/sdk/test/local/turn-background-tasks*.test.js` | HEAD |
