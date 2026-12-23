# Test spec: issue #584

Read `design-spec.md` first. Every new test fails on `main` for the reason in its row, except the rows marked "same on main". Those pin behavior that must not change.

## Commands

Run them in `packages/sdk`, with a disposable PostgreSQL 16 in `DATABASE_URL`, and with every `PG*` and `AZURE_*` variable unset.

```bash
VITEST="node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run"
# New and changed tests
$VITEST test/local/workflow-turn-visit-store.test.js test/local/workflow-refused-turn-session.test.js \
        test/local/workflow-continued-wait-worker.test.js test/local/orchestration-workspace-gate.test.js
# The existing tests of the touched code
$VITEST test/local/workflow-branch-session-continue-store.test.js test/local/workflow-simplified-session-continue.test.js \
        test/local/workflow-simplified-turn-fence.test.js test/local/workflow-intake-turn.test.js test/local/orchestration-budget-resume.test.js \
        test/local/opening-prompt-gates.test.js test/local/opening-prompt-held.test.js test/local/session-regen-orchestration.test.js \
        test/local/turn-control-cms.test.js test/local/tool-composition-historical.test.js test/local/provider-budgets.test.js \
        test/local/orchestration-schedule-fingerprint.test.js
# The unit tests load dist/, so build first
npm run build
node --test test/unit/*.test.mjs
# The models (TLA_TOOLS holds tla2tools.jar 1.7.4)
docs/formal/workflow/continued-session/run-tlc.sh   # cases tv.*
docs/formal/session-orchestration/run-tlc.sh        # cases of OwnedRetry, OpeningPrompt, DigestWindow, ChildDelivery, DeliveryIdentity, CarriedGiveBack
docs/formal/session-consistency/run-tlc.sh          # cases visit.*, fault.visit-*, wit.visit-*
```

## New tests

| File (`test/local`) | What is real | What it checks |
|---|---|---|
| `workflow-turn-visit-store.test.js` | The catalog, the Workflow store and the SQL functions | The stored visit, the older worker's call, the backfill |
| `workflow-refused-turn-session.test.js` | The latest session orchestration, the worker's activities (gates, turn start, admission), the catalog and the store | Each case below, at both gates where a gate takes part |
| `orchestration-workspace-gate.test.js` (new cases at the end) | The latest session orchestration | The order of turns, the exact input of each attempt, continue-as-new |
| `workflow-continued-wait-worker.test.js` | A full worker: PostgreSQL, Duroxide, the Copilot CLI, the budget gate and its wake; the model is scripted | A later cycle with a durable sub-agent and a `wait`, and the same with a refused prompt |

## Cases

`S` is `workflow-turn-visit-store`, `R` is `workflow-refused-turn-session`, `O` is `orchestration-workspace-gate`, `W` is `workflow-continued-wait-worker`.

| # | Case | Tests | On `main` |
|---|---|---|---|
| 1 | A turn merges an ended visit's id and the pending visit's, in either order. The next turn without an id works for the pending visit. | S, R | Tied to the ended visit |
| 2 | A turn whose text starts with a finished wait also carries a visit's prompt. The visit is stored. | S, R | No visit |
| 3 | An ended visit's prompt arrives after the next visit started. It is not run, and the next visit's turns go on. | S, R | Tied to the ended visit |
| 4 | A late prompt arrives while another is held. The held task and id survive. A second copy starts no turn. | R, O | The held prompt is lost |
| 5 | A visit ends while its prompt is held. The next visit gets its own task. The held report reaches the model once. | R, O | The report runs alone, or is lost |
| 6 | A report in the middle of a merged prompt is kept in its place, at both gates. | R, O | The prompt is lost |
| 7 | A gate refuses, the next try fails before the model, and the third succeeds. The model gets the task and the report once. | R, O | The task is lost |
| 8 | The hold writes nothing, so nothing depends on such a write. | R, O | The hold is a message record |
| 9 | Recovery from a lost live session, a corrupt transcript and a lossy hand-off starts from the held task. | R | From the wake text |
| 10 | A held prompt still gets the correction that an earlier cycle's conversation was lost. | R | The prompt is lost |
| 11 | Text that equals a wake sentence is delivered byte for byte. | R, O | The prompt is lost |
| 12 | An ordinary session with a caller's version 8 UUID keeps the stash and its record. | R, O | Same on main |
| 13 | An opening prompt that was recorded is not recorded again. | R, O | Same on main (R) |
| 14 | A real worker: a later cycle, a durable sub-agent, a `wait` that is armed, the sub-agent's result, and the cycle completes. | W | The cycle's turns are dropped |

Cases added after the first review. They fail on the first version of this change, with three exceptions. Case 16 and case 20 at the workspace gate also passed there. Case 25 passes there: it pins the rule of turn start.

| # | Case | Tests |
|---|---|---|
| 15 | The next visit's prompt is queued before the ended visit's held turn gives its report back. No message follows. The next visit's turn brings the report. | R, O |
| 16 | The queued prompt holds a newer report of the same sub-agent. Only the newer one is told. | O |
| 17 | A report behind a prompt near the queue's size limit is given back, on both sides of the limit. | O |
| 18 | An agent wait's result is refused, and its visit ends. The next visit gets the result. | O |
| 19 | A late prompt of an ended visit leaves the open visit's `cron` and `cron_at` schedule. The schedule ends with its own visit. | R |
| 20 | A held task that never ran is in no later turn's configuration, and not in the session's task context. | R, O |
| 21 | Two provider wakes, and a message and then a wake, in one pass. The wakes start no turn. | O |
| 22 | A regenerated conversation whose first turn is not run. The next turn brings the resume package, once, with and without a session store. | O |
| 23 | The queue is full. The visit whose prompt is lost fails, also when the first report fails. The held visit is not touched. | R, S |
| 24 | A second copy of a held or a queued prompt after 21 other ids. It starts no turn. | O |
| 25 | Stale, overlapping and repeated turn starts. Only a start that is not stale moves the stored visit, and only forward. | S |

Cases added after the second review. They fail on the second version of this change, except case 32, which adds coverage.

| # | Case | Tests |
|---|---|---|
| 26 | A second sub-agent reports before, or right after, the held turn gives its report back. The next visit's prompt is queued already. Its first turn brings the first report. | O |
| 27 | A poll finds a sub-agent's result while an older note of it waits. The turn is refused, then not run. The next visit gets the result and the settled status, not the note. | R |
| 28 | A gate refuses, the next try fails, and the conversation is regenerated before the retry. The first turn that runs brings the resume package, also when the retry's visit is over. | O |
| 29 | The report of a lost prompt fails twice while the gate stays shut, and in an idle session. Its own timer makes it again. No message comes, no turn starts, and the gate's wait goes on. | R |
| 30 | A delayed report decides after the prompt was delivered again and its turn started, or while that start's transaction is open. The visit does not fail. | S |
| 31 | The report of a lost prompt has a tag that a released worker does not declare. The report of a failed turn keeps its own. | R |
| 32 | A queued prompt with no room for its report's data crosses a continue-as-new, and is then not run or cancelled. The report is told once, and no data stays behind. | O |

Cases added after the third review. They fail on the third version of this change, with two exceptions. The second value of case 35 pins the other order, and case 34 pins the preview.

| # | Case | Tests |
|---|---|---|
| 33 | A poll finds a sub-agent failed, cancelled or idle while its last note says "running". It brings no text, or the text of the note. The turn is refused, then not run. The next visit gets the settled status and update type, once, and no next wake. | R |
| 34 | An agent wait's answer is longer than 600 characters. Two turns that hold it are not run. The third visit gets one entry for the sub-agent: its status, its summary and the first 600 characters. | R |
| 35 | No timer is armed. A report of a lost prompt is due in 60 s, and an intake write in 900 s or in 30 s. The session waits for the earlier one. The intake's write keeps its own time. | R |

Cases added after the fourth and fifth reviews. Case 36 fails on the fifth version of this change. Case 37 fails on the fourth version, and one of its four values on the fifth.

| # | Case | Tests |
|---|---|---|
| 36 | An agent wait's result is given back. Then the sub-agent's own message brings the same answer, or a failure with a shorter answer that starts with the same text. The next visit's first turn runs, and gets one entry for the sub-agent: the message's status, summary and preview. | R |
| 37 | A failed report of a lost prompt comes due while 300 messages wait. They are sub-agents' updates behind a shut gate, or messages that each start a turn. The report comes due after 30 messages, in the first pass of `drain`, or after 60, behind it. In each of the four cases the session takes at most 50 more messages before the report is made. | R |

`O` has more cases:

- what ends a gate's wait: the provider's wake, "retry now", a workspace change, a model switch and a context regeneration;
- what a refused turn keeps: the agent's own interrupted wait, images and the required tool;
- an update that was given back: it starts no turn.

## Backfill and older workers

| Case | Test |
|---|---|
| The migration runs on a database with a live continued session, a live one without records, and an ordinary session. The first gets its newest visit, the others stay `NULL`. A second run keeps a stored value, also when the records name a later visit by then. | S |
| An older worker's five-argument call with a known id and a new one. The record is not written, and the visit is stored all the same. | S |
| An older worker's four-argument call still resolves. | `turn-control-cms.test.js` (existing) |

## Existing tests that changed

Setup only, as `design-spec.md` section (i) lists. The fixture `composition-migrations.json` pins every migration file, so it gets the two new files and the new hash of `cms-migrations.ts`.
