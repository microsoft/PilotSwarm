# Implementation Report: Background Commands Holding Turns Open (#467, #625)

**Branch:** `waldemort/issue-467-control-tool-turn-boundaries-wait-wait-o` · **Base:** `25f8b38983` · **Issues:** #467, #625

## Unresolved Findings (After 3 Review Rounds)

Three independent review rounds ran. Rounds 1 and 2 resolved 20 findings; Round 3 ended with 5 open findings for owner review before merge:

| # | Severity | File | Finding |
|---|---|---|---|
| 1 | Blocker | `session-proxy.ts` | If `settleNativeSubagents` throws after a hung guard abort, `takeUnsettledRun()` is skipped before releasing the lock. A later turn without a session store could reuse the handle. |
| 2 | Blocker | `managed-session.ts` | If a guard fires while a reminder send is in flight and `abort()` emits an idle before confirmation, `unwindAfterGuardLoss` does not mark the run unsettled. |
| 3 | Blocker | `managed-session.ts` | Pre-abort vs. first-list comparison runs after all cancel rounds finish; a later listing failure skips it and loses commands ended by `abort()`. |
| 4 | Blocker | `test-spec.md` | Base-failure verification ran all 23 fake-timer tests against `origin/main` (23/23 failed), but did not re-run the rewritten 9 scripted CLI cases against `origin/main`. |
| 5 | Minor | `turn-background-tasks.test.js` | In the stale-task teardown test, removing task A at 2.5s lets the 4s watchdog check fire before the 5s turn timeout. |

## What Changed and Why

Two product files changed (`+291 / -102`, 393 total changed lines, `+189` net) to fix #467 and #625 together.

| Area | Change |
|---|---|
| Wait-tool guard (#467) | All six wait tools probe `rpc.tasks.list()` (5s bound) before storing. Active attached shells or running native tasks return `failureToolResult` naming id, description, run time, and next steps. Detached shells and idle native tasks do not block waits. Every wait rechecks the turn boundary and stop state synchronously after its final `await`. |
| Stale-wait drop (#467) | A new `assistant.turn_start` after `assistant.idle` drops stored wait actions from `pendingActions`. This restores tools and final completion even across an unsettled `session.idle`. |
| Deferred row state (#467) | Removed mid-turn `catalog.updateSession` writes on `session.wait_started` and `session.input_required_started` in `session-proxy.ts`. The row stays `running` (keeping `active_turn_index` intact for Stop and steer) until `completeTurnWriteback` runs at turn end. |
| Inactivity and reminder (#625) | Inactivity probes count only turn-holding tasks (keeping `WORKSPACE_BUSY` unchanged) and log id, description, and run time. After 15 minutes past `assistant.idle`, one `mode: "immediate"` reminder per task id is sent via `SteerTurnState`, with no auto-kill. |
| Bounded teardown (#625) | Guard unwinds bound `abort()` at 5s and mark failed, timed-out, or non-idle aborts unsettled so `session-proxy.ts` drops the warm handle. Teardown logs every ended command without copying raw command text. |
| Formal model | Added `F467` and `RunMidWait` to `TurnConsistency.tla`, updated correspondence and checksums, and ran 8 directed TLC cases (8/8 expected verdicts). |

## Deviations from the Specs

- Kept shell metadata inside a private bounded `knownShellLabels` map keyed by `listedShellTask(shell)` instead of adding fields to `ListedShell` in `process-tree.ts`.
- Kept exported `ManagedSession` method signatures unchanged by moving teardown logging hooks into private `*Internal` helpers and removing the temporary `backgroundTaskReminderMs` property.
- Replaced `probeLiveBackgroundWork` with a direct sync-throw-safe `probeTurnHoldingTasks` call.

## Review Rounds

| Round | Verdict | Actions taken |
|---|---|---|
| Round 1 | Changes required (11 findings) | Fixed all 11 findings. Added synchronous post-await boundary checks, `SteerTurnState` reminder confirmation, and guard/generation invalidation. Marked unsettled aborts, improved teardown evidence, restored exported `ManagedSession` signatures, strengthened real tests, updated `TurnConsistency.tla`, and completed the additions table. |
| Round 2 | Changes required (9 findings) | Fixed all 9 findings. Separated `pendingWaitStaleAfterIdle` across unsettled `session.idle`, settled on rejected reminders, and caught sync `rpc.tasks.list()` throws. Dropped stale `lastLiveTasks`, returned `failureToolResult` on post-probe refusals, verified 23/23 base failures, tested two-handle eviction, and trimmed product diff to 393 changed lines. |
| Round 3 | Changes required (5 findings) | Completed 3 review rounds. The 5 remaining findings are listed at the top of this report for owner review. |

## Compatibility

No existing test was edited or deleted, and no existing public SDK export, tool schema, event payload, SQL migration, or orchestration version changed.
Verified via `git diff --stat origin/main...HEAD` and `git diff origin/main...HEAD -- packages/sdk/test/` (only the two new files `turn-background-tasks.test.js` and `turn-background-tasks-real-cli.test.js` appear under `packages/sdk/test/`).

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 Full local suite | Pending F1 run | Combine mode: SDK unit, horizon-store unit, app, deploy-scripts, MCP, and SDK `--project local` on PG16. Complete suite runs once later on the combined PR. |
| F2 Existing tests | PASS | 0 existing test files edited or deleted (`git diff --stat origin/main...HEAD`). |
| F3 No workaround | PASS | No unasked flags, knobs, or relaxed rules; `input.relax` is `null`. |
| F4 Component model | PASS | `TurnConsistency.tla` updated (`F467`, `RunMidWait`, `// TLA+:` comment, `check-packet.sh` OK); 8/8 directed TLC cases verified. |
| F5 Independent review | Open findings (3 rounds) | 3 cross-family review rounds completed; 5 remaining findings documented at top. |
| F6 What this adds | PASS | Full inventory documented in `design-spec.md` and PR body. |
| F7 No personal email | PASS | `check-repository-privacy.mjs` passed with 0 findings; owner cited only as `@affandar`; all commits use GitHub noreply author. |

## Test Results

Targeted checks completed prior to F1 (full F1 combine results will be appended after execution on this committed head):

| Command | Result | Details |
|---|---|---|
| `cd packages/sdk && npm run build` | PASS | 0 TypeScript errors; product diff `+291 / -102` (393 changed). |
| `docs/formal/session-consistency` SANY + 8 directed TLC cases | PASS | 8/8 expected verdicts; `check-packet.sh` 197 cases SHA256SUMS OK. |
| `npx vitest run test/local/turn-background-tasks.test.js` (on `origin/main`) | Base RED proof | 23/23 failed on unmodified `origin/main`, 0 missing-export errors. |
| `npx vitest run test/local/turn-background-tasks.test.js` | PASS | 23/23 passed. |
| `npx vitest run test/local/turn-background-tasks-real-cli.test.js` | PASS | 9/9 passed (real Copilot CLI + scripted local model). |
| 6 existing related SDK local suites | PASS | 185/185 passed unmodified. |
| `node scripts/check-repository-privacy.mjs` | PASS | 3,637 indexed files; 0 findings. |

## Changelog entry

- **SDK (#467):** Refuse turn-ending wait tools with a failure result while attached running shells or running native tasks hold `session.idle` back. Drop stale stored waits when a new model step starts after `assistant.idle`. Keep the CMS session row `running` until turn end so Stop and steer reach held-open turns.
- **SDK (#625):** Narrow inactivity probes to turn-holding tasks and log live tasks at each check. Send one reminder per task 15 minutes after `assistant.idle` without auto-killing. Bound `abort()` at 5 seconds on guard loss with unsettled-session eviction, and log ended commands on teardown.

## Follow-ups

1. Show a portal status indicator when a turn is held open by an attached background command (owner brief C.6).
2. Remove `session.wait_started` and `session.input_required_started` from `TURN_CONTROL_ELIGIBILITY_END_EVENTS` in `packages/app/ui/core/src/controller.js` (requires updating existing test `packages/app/ui/core/test/turn-control-controller.test.mjs`).
3. Convert pre-call `blockedAfterTurnBoundary()` to return `resultType: "failure"` across all tools (requires updating existing test `packages/sdk/test/local/non-canvas-control-tool-refusals.test.js`).
4. Address the 5 open round-3 review findings listed at the top if requested before merge.

## Source References

| Item | File | Commit |
|---|---|---|
| Wait guards, stale-wait drop, reminder, bounded abort, teardown logging | `packages/sdk/src/managed-session.ts` | `62e8307f4a` |
| Deferred mid-turn CMS row update | `packages/sdk/src/session-proxy.ts` | `62e8307f4a` |
| Formal model update (`F467`, `RunMidWait`) | `docs/formal/session-consistency/TurnConsistency.tla` | `2519bf8966` |
| Fake-timer and real-CLI regression suites | `packages/sdk/test/local/turn-background-tasks*.test.js` | `62e8307f4a` |
