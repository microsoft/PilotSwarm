# Implementation Report: Issue #517 — Drop Resolved Interrupted Wait Timers

| Field | Value |
|---|---|
| Issue | microsoft/PilotSwarm#517 |
| Branch | `waldemort/issue-517-an-interrupted-wait-is-always-resumed-so` |
| Stacked Base | `waldemort/issue-515-spawn-agent-the-50-child-limit-counts-di` (`c9685df308`) |
| Main Commit | `origin/main` (`e72cfe00e2`, ancestor of base) |
| Orchestration | `1.0.88` modified in place (`1.0.82`–`1.0.87` frozen and untouched) |

## What Changed and Why

When a child sub-agent or child Workflow finished during a parent session's `wait`, the orchestration always resumed the remaining wait after the parent answered. That resumed timer fired a second turn that repeated the same answer and wasted tokens.

This change fixes orchestration `1.0.88` in place without adding any new tool, tool argument, or orchestration version.

| File | Summary of Change |
|---|---|
| `packages/sdk/src/types.ts` | Added optional `interruptKind?: "child" \| "user"` to `OrchestrationInput.interruptedWaitTimer`. |
| `packages/sdk/src/orchestration/queue.ts` | Classified runtime `[WORKFLOW_UPDATE ... type=ended]` notices as `interruptKind: "child"` in `drain` and `releaseTimerForQueuedWork`, omitted `interruptKind` for non-interactive queued work, updated child/workflow interrupt notes, and added `TLA+:` annotations. |
| `packages/sdk/src/orchestration/turn.ts` | Added `hasActiveChildrenOrWorkflows` and passed `childListing !== null` from `processPrompt` to `handleTurnResult`. Dropped `interruptKind === "child"` waits on `completed` turns when no active child, Workflow, or child action remains. Added `TLA+:` annotation. |
| `packages/sdk/test/local/interrupted-wait-drop.test.js` | Added 13 end-to-end orchestration generator regression tests covering drop and keep paths. |
| `docs/formal/session-orchestration/*` | Extended `TimerInterrupt.tla` with 10 new cases (1.0.88 fix, 1.0.87 repro, 5 deliberate faults, 3 witnesses), refreshed `cases.json`, `cases.tsv`, `tlc-templates.json`, `README.md`, `CORRESPONDENCE-latest-1088.md`, and `SHA256SUMS`. |

## Deviations from the Specs

1. Defaulted `childListingVerified` to `false` on `handleTurnResult` in `turn.ts` after Round 1 review. Direct callers such as replayed `TurnAction` items now never drop waits on unverified state.
2. Added two extra regression tests (cases 12 and 13) in `interrupted-wait-drop.test.js` covering queued `message_agent` preservation and mixed user-plus-ended FIFO queues.

## Tests Run

| Command | Result |
|---|---|
| `npm run build` | Passed (`pilotswarm-sdk`, `pilotswarm-horizon-store`, `pilotswarm` web and MCP) |
| `node scripts/check-repository-privacy.mjs` | Passed (`3402 indexed files; 0 finding(s)`) |
| `npx --workspace=pilotswarm-sdk vitest run test/local/interrupted-wait-drop.test.js test/local/turn-control-orchestration.test.js test/local/fifo-queue-drain.test.js test/local/child-cleanup.test.js test/local/child-update-batching.test.js test/local/orchestration-workspace-gate.test.js test/local/orchestration-budget-resume.test.js` | Passed: 7 test files, 361 tests passed, 0 failed (13/13 in `interrupted-wait-drop.test.js`; 3/11 initial bug cases verified RED before fix) |
| `node --test packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs packages/sdk/test/unit/orchestration-fifo-order.test.mjs` | Passed: 31 passed, 0 failed |
| `(cd docs/formal/session-orchestration && ./check-packet.sh)` | Passed: `OK: 260 cases; SHA256SUMS OK` |
| SANY + exhaustive TLC on all 15 `TimerInterrupt` and 2 `TimerHandoff` cases | Passed: 17/17 matched expected verdicts (`timer.wait-drop-resolved-child`: 8,266 states generated, 7,831 distinct states, 0 errors; 1.0.87 comparison reproduced issue #517; 5/5 faults tripped their target invariants; 3/3 witnesses reached target states) |

## Review Rounds

| Round | Verdict | Summary and Action Taken |
|---|---|---|
| Round 1 | Approved (`0` blockers, 1 important, 5 minor) | Fixed 5 of 6 non-blocking items before publish. Updated `design-spec.md` for queued-work drop, non-ended Workflow `interruptKind`, and empty-reply behavior. Defaulted `childListingVerified` to `false` in `turn.ts`, fixed Test 4 comment, and added Tests 12 and 13. Deferred `TimerInterrupt.tla` `Rule="prompt"` fix case to follow-ups. |

## Compatibility

Zero existing tests, fixtures, snapshots, or helpers were edited or deleted, and no existing SDK, Web, MCP, CLI, event, or tool surface changed.

Verification commands checked against stacked base `c9685df308` and `origin/main` (`e72cfe00e2`):

- `git diff --stat c9685df308...HEAD -- packages/sdk/test/` shows only one added file: `packages/sdk/test/local/interrupted-wait-drop.test.js`.
- `git diff --stat origin/main...HEAD` includes only the stacked PR #522 (`issue-515`) files plus this issue's files; zero existing test lines were edited for issue #517.

### Rules relaxed for this change

| Rule | Why needed | Exactly what was touched | Approval |
|---|---|---|---|
| `orchestration-version` | Changes `1.0.88` post-turn wait continuation and interrupt classification without opening `1.0.89`. | `packages/sdk/src/orchestration/queue.ts`, `packages/sdk/src/orchestration/turn.ts`, `packages/sdk/src/types.ts`; zero frozen versions touched. | Owner approval (Affan Dar, 2026-12-12 21:09 PST), stacked on `waldemort/issue-515-spawn-agent-the-50-child-limit-counts-di`. |
| `existing-test-edit` | Pre-approved if existing tests asserted unconditional resume of child-interrupted waits. | None: zero existing tests needed edits because user, Stop, `set_model`, and active-child waits still resume. | Owner approval (Affan Dar, 2026-12-12 21:09 PST). |

## Changelog entry

- **Orchestration (`1.0.88`):** Drop a child- or Workflow-interrupted `wait` timer after a final answer when no active child, Workflow, or child action remains (`#517`). This prevents duplicate post-completion turns.

## Follow-ups

1. Add a `Rule = "prompt"` drain-path fix case and a stale-listing note to `TimerInterrupt.tla` and `CORRESPONDENCE-latest-1088.md` in a future formal-verification pass.
2. Consider adding an explicit wait-interrupted note on the `releaseTimerForQueuedWork` prompt path if queued child/Workflow notices releasing an external wait prove confusing in practice.
