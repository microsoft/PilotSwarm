# Implementation Report: Background Commands Holding Turns Open (#467, #625)

**Branch:** `waldemort/issue-467-control-tool-turn-boundaries-wait-wait-o` · **Base:** `f46e801aaf` (merged from `origin/main`) · **Issues:** #467, #625

## Owner Revision

Per owner direction after Round 4, all three Round 4 items are now resolved in code, tests, and specs (no open Round 4 findings remain):

| # | Severity | File | Resolution |
|---|---|---|---|
| 1 | Blocker (verification) | `implementation-report.md` | Ran all 27 fake-timer cases (including R3-1, R3-2, R3-3, and R4-2) against unmodified `origin/main` product files; 27/27 failed behaviorally. |
| 2 | Minor | `managed-session.ts` | Consumed `this.cancelTaskHooks` synchronously at entry of `cancelBackgroundTasks` before the first `await`, and added regression test R4-2 (fails on `origin/main` and on `2c761e7c9b`; passes with fix). |
| 3 | Minor | `impl-spec.md` | Updated `impl-spec.md` to describe synchronous `cancelTaskHooks` consumption and exact line totals (296 additions, 101 deletions, 195 net). |

## What Changed and Why

Two product files changed (`+296 / -101`, 397 total changed lines, `+195` net) to fix #467 and #625 together.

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
- Kept exported `ManagedSession` method signatures unchanged (including `.call(plainObj)` compatibility verified by `process-tree.test.mjs`) using private `cancelTaskHooks`. Only `endTurnShellsAfterLoss` got an optional second argument, for the log.
- Replaced `probeLiveBackgroundWork` with a direct sync-throw-safe `probeTurnHoldingTasks` call.

## Review Rounds

| Round | Verdict | Actions taken |
|---|---|---|
| Round 1 | Changes required (11 findings) | Fixed all 11 findings. Added synchronous post-await boundary checks, `SteerTurnState` reminder confirmation, and guard/generation invalidation. Marked unsettled aborts, improved teardown evidence, restored exported `ManagedSession` signatures, strengthened real tests, updated `TurnConsistency.tla`, and completed the additions table. |
| Round 2 | Changes required (9 findings) | Fixed all 9 findings. Separated `pendingWaitStaleAfterIdle` across unsettled `session.idle`, settled on rejected reminders, and caught sync `rpc.tasks.list()` throws. Dropped stale `lastLiveTasks`, returned `failureToolResult` on post-probe refusals, verified 23/23 base failures, tested two-handle eviction, and trimmed product diff to 393 changed lines. |
| Round 3 | Changes required (5 findings) + F1 unit catch | Fixed all 5 findings and the `process-tree.test.mjs` `.call(plainObj)` unit catch. Consumed `takeUnsettledRun()` on throwing `runTurn` exits and marked in-flight reminders unsettled on guard unwind. Recorded abort-ended tasks inside `onFirstList`, proved 9/9 real-CLI base failures, and tightened stale-task test timing. |
| Round 4 | Zero product blockers (1 verification blocker, 2 minor) | Closed all three items under Owner Revision: proved 27/27 fake-timer base failures, consumed `cancelTaskHooks` before the first `await` (test R4-2), and aligned `impl-spec.md`. |
| Round 5 | Approved (0 blockers, 1 minor doc note) | Approved for final verification; replacing pre-revision counts with final F1 run results on this head. |

## Compatibility

No existing test was edited or deleted, and no existing public SDK export, tool schema, event payload, SQL migration, or orchestration version changed.
Verified via `git diff --stat origin/main...HEAD` and `git diff origin/main...HEAD -- packages/sdk/test/` (only `turn-background-tasks.test.js` and `turn-background-tasks-real-cli.test.js` appear under `packages/sdk/test/`).

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 Full local suite | PASS (combine mode, 0 failures on first run) | All 7 combine steps passed on `c246c35788` (11,878 ran, 11,811 passed, 0 failed, 67 skipped). Complete suite runs once later on the combined PR. |
| F2 Existing tests | PASS | 0 existing test files edited or deleted (`git diff --stat origin/main...HEAD`). |
| F3 No workaround | PASS | No unasked flags, knobs, or relaxed rules; `input.relax` is `null`. |
| F4 Component model | PASS | `TurnConsistency.tla` updated (`F467`, `RunMidWait`, `// TLA+:` comment, `check-packet.sh` OK); 8/8 directed TLC cases verified. |
| F5 Independent review | PASS (Round 5 approved) | Cross-family review approved head `5e90302632` with 0 blockers. |
| F6 What this adds | PASS | Full inventory documented in `design-spec.md` and PR body. |
| F7 No personal email | PASS | `check-repository-privacy.mjs` passed with 0 findings; owner cited only as `@affandar`; all commits use GitHub noreply author. |

## Test Results

### Base-Failure Proof on Unmodified `origin/main`

| Suite | Base Result | Individual Failure Causes |
|---|---|---|
| `turn-background-tasks.test.js` | 27/27 failed (0 missing exports) | Wait tools acknowledged (1–8); boundary races accepted (9); no probe-timeout log or sync-throw guard (10); stale wait kept (11); row flipped to `waiting` (12); detached/idle spared watchdog (13); no reminders (14–18); hung/rejected `abort()` issues (19–22); no ended-command logs (23); R3-1 hung `abort()` timed out (24); R3-2 no eviction (25); R3-3 no ended log (26); R4-2 no pre-abort probe on base, and borrowed hook logged `keep-A` on `2c761e7c9b` (27). |
| `turn-background-tasks-real-cli.test.js` | 9/9 failed (all behavioral) | Async (1), `initial_wait` (2), detached-coexist (4), and native-idle-coexist (5) failed `success === false` (wait accepted); steer-bg (3) parked in 60s `waiting` instead of returning to `idle`; Stop (6) saw `state === "waiting"` instead of `"running"`; stale-wait drop (7) returned `"wait"` instead of `"completed"`; forgotten-cmd (8) and long-cmd (9) saw 0 reminders. |

### Final F1 Combine Run (Approved Head `c246c35788`)

An earlier finalize run on `bad08efd53` had 1 failure across 11,878 tests.
A 200 ms polling loop in `turn-background-tasks-real-cli.test.js` raced the `wait_on_worker` call under full-suite CPU load.
Installing the probe hook inside `respond()` at step 2 fixed the test race with zero product code changes.

With `PS_TEST_SECOND_MODEL=azure-openai:gpt-6.1-sol`, `PS_MODEL_PROVIDERS_PATH`, and `PS_TEST_DATABASE_URL` exported upfront, every combine step passed on the first run on `c246c35788`.
The complete suite (including `real-model`, HorizonDB all-providers, and browser E2E) runs once later on the combined PR.

| Step | Command | Result | Counts |
|---|---|---|---|
| 1 | `npm run build` | PASS | SDK, horizon-store, app web, and MCP built |
| 2 | `node --env-file-if-exists=.env --test packages/sdk/test/unit/*.test.mjs packages/sdk/api/test/*.test.mjs` | PASS | 3,686 pass, 0 fail, 1 skipped |
| 3 | `npm test --prefix packages/horizon-store` | PASS | 42 pass, 0 fail (7 files) |
| 4 | `npm test --prefix packages/app` | PASS | 2,700 pass, 0 fail |
| 5 | `npm run test:deploy-scripts` | PASS | 405 pass, 0 fail, 43 skipped |
| 6 | `npm run test:mcp-server` | PASS | 4 pass, 0 fail |
| 7 | `npx vitest run --config vitest.suite.config.js --project local` (PG16) | PASS | 454 passed, 0 failed, 7 skipped (4,970 pass + 4 expected fail, 23 skipped) |
| Total | Clean first-pass F1 combine total | PASS | 11,878 ran, 11,811 passed, 0 failed, 67 skipped |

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
| Wait guards, stale-wait drop, reminder, bounded abort, teardown logging | `packages/sdk/src/managed-session.ts` | `77c8159012` |
| Deferred mid-turn CMS row update and throwing unsettled-run eviction | `packages/sdk/src/session-proxy.ts` | `77c8159012` |
| Formal model update (`F467`, `RunMidWait`) | `docs/formal/session-consistency/TurnConsistency.tla` | `2519bf8966` |
| Fake-timer and real-CLI regression suites | `packages/sdk/test/local/turn-background-tasks*.test.js` | `77c8159012` |
