# Test Spec: Issue #517 — Drop Resolved Interrupted Wait Timers

| Field | Value |
|---|---|
| New Regression Suite | `packages/sdk/test/local/interrupted-wait-drop.test.js` |
| TDD Requirement | Every new bug-repro test must fail before the fix (RED) and pass after (GREEN). |
| Environment | `pse-devws4` builder pod, Node 24.22.1, `PG*` and `AZURE_*` unset |

## New Regression Tests

File: `packages/sdk/test/local/interrupted-wait-drop.test.js` (drives the real `1.0.88` orchestration generator via scripted session and manager proxies).

| # | Case | Expected Before Fix (RED) | Expected After Fix (GREEN) |
|---|---|---|---|
| 1 | Workflow `ended` notice interrupts 45s wait; Workflow is `completed` | Wait resumes, fires `session.wait_completed`, runs 2nd turn | Wait dropped; zero `session.wait_completed`; single answer turn |
| 2 | Two Workflows (A `completed`, B `running`); A's `ended` notice interrupts wait | Resumes wait | Resumes wait (B still active) |
| 3 | Child sub-agent `CHILD_UPDATE` digest interrupts wait; all children `idle` | Wait resumes and runs extra turn | Wait dropped; single answer turn |
| 4 | Two child sub-agents (A `idle`, B `running`); A's digest interrupts wait | Resumes wait | Resumes wait (B still running) |
| 5 | Queued Workflow `ended` notice in FIFO releases wait (`releaseTimerForQueuedWork`) | Wait resumes when settled | Wait dropped when settled; resumed when another Workflow runs |
| 6 | Live child listing throws an error during post-turn refresh | Resumes wait | Fail safe: wait resumes (`childListingVerified === false`) |
| 7 | Turn interrupted by child update is stopped (`result.type === "stopped"`) | Resumes wait | Wait stays preserved on Stop |
| 8 | Turn interrupted by child update queues `spawn_agent` or `message_agent` | Resumes wait | Wait stays preserved for queued child action |
| 9 | Human user prompt interrupts wait when no children exist | Resumes wait | Wait still resumes (`interruptKind === "user"`) |
| 10 | Non-ended Workflow message (`type=message`) interrupts wait | Resumes wait | Wait still resumes |
| 11 | Forged prompt with `[WORKFLOW_UPDATE ... type=ended]` from user sender | Resumes wait | Wait still resumes (sender check prevents forgery) |

## Existing Test Suites Covering Touched Code

| Suite | Why Included |
|---|---|
| `packages/sdk/test/local/turn-control-orchestration.test.js` | Covers Stop preserving interrupted waits and carried-steer wait interrupts. |
| `packages/sdk/test/local/fifo-queue-drain.test.js` | Covers `releaseTimerForQueuedWork`, `settleQueuedWorkAfterDecide`, and FIFO drain order. |
| `packages/sdk/test/local/child-cleanup.test.js` | Covers `handleTurnResult` next-wake reporting and child digest formatting. |
| `packages/sdk/test/local/child-update-batching.test.js` | Covers `CHILD_UPDATE` buffering, digest dispatch, and wait interaction. |
| `packages/sdk/test/local/orchestration-workspace-gate.test.js` | Covers user prompt wait-interrupt note and workspace gate retry. |
| `packages/sdk/test/local/orchestration-budget-resume.test.js` | Covers budget gate waits and `synthesizeWaitInterruptReplyIfNeeded`. |
| `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs` | Verifies frozen `1.0.87` is untouched. |
| `packages/sdk/test/unit/orchestration-registry-modules.test.mjs` | Verifies orchestration registry and version constants. |
| `packages/sdk/test/unit/orchestration-fifo-order.test.mjs` | Verifies FIFO dispatch order and timer handling. |

## Exact Commands

```bash
export PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE AZURE_AUTHORITY_HOST
cd /workspace/tasks/pilotswarm-issue-517

# 1. Build and privacy check
npm run build
node scripts/check-repository-privacy.mjs

# 2. Targeted Vitest suites (new regression + touched orchestration local tests)
npx --workspace=pilotswarm-sdk vitest run \
  test/local/interrupted-wait-drop.test.js \
  test/local/turn-control-orchestration.test.js \
  test/local/fifo-queue-drain.test.js \
  test/local/child-cleanup.test.js \
  test/local/child-update-batching.test.js \
  test/local/orchestration-workspace-gate.test.js \
  test/local/orchestration-budget-resume.test.js

# 3. Targeted SDK unit tests (freeze guard, registry, FIFO order)
node --test \
  packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs \
  packages/sdk/test/unit/orchestration-registry-modules.test.mjs \
  packages/sdk/test/unit/orchestration-fifo-order.test.mjs

# 4. Formal verification packet check and exhaustive TLC run (TimerInterrupt and TimerHandoff)
(cd docs/formal/session-orchestration && ./check-packet.sh)
TLA_TOOLS=/workspace/tasks/workflow-v2-formal-b5124b24-tools \
  JAVA=/workspace/tasks/workflow-v2-formal-b5124b24-tools/jdk/bin/java \
  bash -c 'cd docs/formal/session-orchestration && ...' # runs SANY + TLC on all TimerInterrupt and TimerHandoff cases
```
