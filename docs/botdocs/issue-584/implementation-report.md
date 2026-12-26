# Implementation report: issue #584

Status: **published with two known limits**. The last review (round 6, of `11319acb2`) ended with `changes_required`. No review approved the change. The two findings of that review are not fixed here, and are listed as follow-ups. Neither brings back the stall. The owner decides.

## Known limits, not fixed here

| # | Limit | Example | Since when |
|---|---|---|---|
| 1 | A sub-agent's notification that arrives just after the next cycle's prompt is not joined with the given-back result. (`orchestration/lifecycle.ts`, line 601) | Cycle 5 ends, and a sub-agent's result "tests pass" is given back. Cycle 6's prompt arrives, then the sub-agent's own message. If it brings the same result, the agent reads it in two turns. If it says "failed", the first turn still reads "tests pass", and the next turn reads the failure. | New with this change. On `main` the result of a turn that is not run is lost. |
| 2 | An agent wait for one sub-agent discards the buffered report of another. (`orchestration/agents.ts`, line 769) | The agent waits for sub-agent X only. Y reports, and then X finishes. The next turn tells X's result. Y's report is cleared, and no turn tells it. | Older than this change. `maybeResolveAgentWaitCompletion` on `main` clears every buffered update, and `buildWaitForAgentsFollowup` tells only the waited-for sub-agents. A test on unmodified `main`, with no gate, lost Y's report too. |

Both were reproduced on `11319acb2`. The second was also reproduced on `main`.

Base: `main` at `d96843fa80eed1fd8514f2aeb0f3b6e33b5fb580`.

## What changed and why

| Part | Change | Reason |
|---|---|---|
| Stored visit | Migration 0113. `cms_turn_start` takes the prompt ids and writes `sessions.workflow_turn_visit` in its own transaction, forward only. | A turn without a visit id reads a fact. Nothing infers it from message records. |
| Kept turn | A gate that refuses a turn of an agent step's session leaves the whole turn in the slot of the failed turn's retry. | The cycle's task is not lost, and starts again as itself. |
| What outlives a turn that is not run | The sub-agents' reports go to a slot of their own and to the next turn. The newer cycle keeps its schedule. The resume package goes with every turn until one has run. | A dropped turn no longer takes them with it. |
| Lost prompts | A visit whose prompt the session's queue cannot take fails with `execution_failed`. The report has its own retry timer. | The step does not wait silently for its deadline. |
| Models | `WfTurnVisit.tla` is new. `TurnConsistency`, `OwnedRetry`, `OpeningPrompt`, `DigestWindow`, `ChildDelivery`, `DeliveryIdentity` and `CarriedGiveBack` follow the code. | Gate 4 |

Item 4 of the issue (fail loudly) is done for a lost prompt. The general check is left out. Section (f) of the design says why.

## Deviations from the specs

None. The three documents were updated in each round and describe the final code.

## What was removed after the fifth review

Two versions gave an agent wait's answer back in full. To know a second copy of the same answer, they compared texts. Review 5 showed that this is a guess: an old verdict could be joined to a new result, and one report could be told twice.

| Removed | Now |
|---|---|
| `joinReturnedDigest`, the argument `maxResultChars`, the `text` argument of `takeReturnedChildDigest`, and their tests | `lifecycle.ts` and `turn.ts` are again as in `72b69e941`. |

The guarantee is narrower. A given-back result is told once, like any buffered update: its status, its summary and its first 600 characters. The sub-agent keeps the full answer. Nothing replaces the removed code. The full answer is a follow-up.

## Tests

All runs use Node 24.22.1 and a disposable PostgreSQL 16, except the HorizonDB row, with every `PG*` and `AZURE_*` variable unset.

| Command | Result |
|---|---|
| `npm run build`, then `node --test test/unit/*.test.mjs` in `packages/sdk`, on `11319acb2` | 3,476 passed, 0 failed, 3,477 in total, on a fresh build |
| `./scripts/run-tests.sh` (the full local suite), on `f3ed16b89` | 5,246 passed, 26 failed, 4 expected failures, 31 skipped, in 508 files. Each failure is explained below. |
| Each of the 13 failed files alone, on `f3ed16b89` and on `main` | The next section |
| `workflow-turn-visit-store.test.js`, also with `FOR UPDATE` removed from the report's read | 10 passed. With the lock removed: 1 failed, 9 passed, as it must. |
| On HorizonDB, on `f3ed16b89`: `workflow-turn-visit-store`, `workflow-branch-session-continue-store`, `workflow-simplified-session-continue`, `turn-control-cms`, `pg-migrator` | 82 passed, 0 failed. This applies migration 0113, its backfill and the older worker's call. |
| The third round's new tests on the second round's source | 16 failed, 133 passed. The failures are the defects of review 2. |
| The fourth round's new tests on the third round's source | 6 failed, 1 passed. The failures are findings 1, 4 and 5 of review 3. The test that passed pins the other order of the two deadlines. |
| `./scripts/run-tests.sh` (the full local suite), on `0105cc207` | 5,256 passed, 28 failed, 4 expected failures, 31 skipped, in 508 files. 16 failures are those of `main` below. The 12 others are in seven files, see "Seven more files". |
| The sixth version's new tests on the fifth version's source | 4 failed. Three show two entries for one sub-agent, or a longer text than the preview. The fourth took 69 messages after the deadline, and 50 is the limit. |
| 232 files of `test/local` for orchestration, workflow, turn, provider, child, signal, CMS and migration code, on `11319acb2` | 2,500 passed, 2 failed, 3 expected failures, 2 skipped. The two failures are the same on `main`: `orchestration-composition-rebuild` and `orchestration-workspace-compat`. |
| `workflow-turn-visit-store.test.js` after the last correction of the overlap test, while index builds run | 10 passed, in each of 3 runs. With `FOR UPDATE` removed: 1 failed, 9 passed, as it must. |
| `fault-injection-live.test.js` under load, 12 runs on `2f6e81574` and 12 on `main` | 8 of 12 runs failed on each. See "Why `fault-injection-live` fails under load". |
| `tsc --noEmit -p packages/sdk` | No error |
| `node scripts/check-repository-privacy.mjs` | 0 findings |

The full suite did not run on the final commit. It is deferred to the run on the combined head. The HorizonDB migration tests did not run on the final commit either, because another run held the shared test cluster. The migration and the store code have not changed since `f3ed16b89`. Only documents changed after `11319acb2`.

**The overlap test.** It lists the statements that wait for the start's transaction. `CREATE INDEX CONCURRENTLY` in another suite waits for every open transaction, so it was in the list too. The test now reads only the statements of its own schema. The product code was right.

**Correction.** The unit tests load `dist`. In rounds 1 and 2 that build was older than the change, so their unit results did not test it. The unit suite now runs after a build.

### Failures of the full suite on `f3ed16b89`

16 failures are the same on unmodified `main`, each file alone:

| File (`packages/sdk/test/local`) | This branch | `main` |
|---|---|---|
| `model-selection.test.js` | 8 failed | The same 8 |
| `portal-artifacts-binary.test.js` | 3 failed | The same 3 |
| `bound-agent-backfill.test.js` | 2 failed | The same 2 |
| `model-catalog-truth.test.js` | 1 failed | The same |
| `orchestration-composition-rebuild.test.js` | 1 failed | The same |
| `orchestration-workspace-compat.test.js` | 1 failed | The same |

10 failures come from the test environment. Each file passes alone on the same head:

| File (`packages/sdk/test/local`) | Failed in the full run | Alone, this branch | Alone, `main` |
|---|---|---|---|
| `turn-control-orchestration-live.test.js` | 3: timeouts of 90 and 180 s | 8 passed | 8 passed |
| `fault-injection-live.test.js` | 2: a timeout of 240 s, and 4 commits where 2 are expected. The model provider's limit causes both, see below. | 6 passed | 6 passed |
| `contracts.test.js` | 1: the model's list of its tools differs | 16 passed | 1 failed, the same test |
| `wait-interrupt.test.js` | 1: timeout | 1 passed | 1 passed |
| `workflow-default-worker-agent-real-model.test.js` | 1: the model started no Workflow | 8 passed | 8 passed |
| `workflow-definition-delete-real-model.test.js` | 1: the model did not create the definition | 3 passed | 3 passed |
| `workflow-named-branches-real-model.test.js` | 1: the model provider's token rate limit | 1 passed | 1 passed |

### Seven more files

The full suite on `0105cc207` also failed 12 tests in these files. Each file then ran alone, on this version and on `main`:

| File (`packages/sdk/test/local`) | Failed in the full run | Alone, this version | Alone, `main` |
|---|---|---|---|
| `fault-injection-live.test.js` | 4 | 6 passed | 6 passed |
| `workflow-release-features-real-model.test.js` | 3 | 5 passed | 5 passed |
| `session-failures.test.js` | 1 | 4 passed | 4 passed |
| `sub-agents/check-agents.test.js` | 1 | 1 passed | 1 passed |
| `sweeper-final-check.test.js` | 1 | 18 passed | 18 passed |
| `turn-control.test.js` | 1 | 15 passed | 15 passed |
| `workflow-definition-delete-real-model.test.js` | 1 | 3 passed | 3 passed |

### Why `fault-injection-live` fails under load

This change does not cause it. The file uses a real model. A turn whose model request fails ends with an error, and the worker commits its snapshot like that of any turn. The session then tries the turn again after 15, 30 and 60 s, and the next try commits once more. The file counts commits, so each failed try adds one. Two failed tries give 4 commits where 2 are expected. Enough of them pass the test's limit of 240 s.

Four runs on this branch and four on `main` started at the same time, in three rounds. Each run had a database of its own, and its turn errors were copied from it.

| | This branch (`2f6e81574`) | `main` (`d96843fa8`) |
|---|---|---|
| Runs with at least one failed model request that ended a turn | 8, all failed | 8, all failed |
| Runs without one | 4, all passed | 4, all passed |
| Turns that ended with such an error | 12 | 14 |
| Causes | 7 rate limits, 5 connection timeouts | 8 rate limits, 6 connection timeouts |

One run on `main` shows the case of the full suite: two failed tries of one turn, and version 5 where 3 is expected.

An earlier batch on `72b69e941` did not record the errors of every run. There 10 of 11 runs failed on this branch and 5 of 11 on `main`. In both batches together that is 18 of 23 and 13 of 23. The second batch shows why a run fails, and the cause is the same on both sides.

### Models

| Module | Cases as expected |
|---|---|
| `WfTurnVisit` | 31 of 31 |
| `OwnedRetry`, `OpeningPrompt` | 41 of 41, 30 of 30 |
| `DigestWindow`, `ChildDelivery` | 9 of 9, 12 of 12 |
| `DeliveryIdentity`, `CarriedGiveBack` | 8 of 8, 39 of 39 |
| `TurnConsistency`, the visit cases | 7 of 7 |

The fourth, fifth and sixth versions changed no model. The modules treat a report as a token, and the length of a wait is not in them. `CORRESPONDENCE-issue584.md` says so, and names the tests that cover these points.

## Gates

| Gate | Evidence |
|---|---|
| 1. Full local suite | **Deferred to the combined run.** Last results: `f3ed16b89`, 5,246 passed and 26 failed, each explained. `0105cc207`, 5,256 passed and 28 failed. Of those 28, 16 are known on `main` and were not run again. The 12 others are in seven files, and each file passes alone on the final code and on `main`. |
| 2. Existing tests | Three setup lines and one comment, with the owner's approval. No expected value and no assertion changed. |
| 3. No workaround | The visit is a stored fact. The search of message records is removed, not repaired. |
| 4. The component's own model | `WfTurnVisit` 31 of 31 cases as expected. The seven models that already covered the code are updated. |
| 5. Independent review | **No approval.** The last review ended with `changes_required`. Its two findings are classed as follow-ups, see "Known limits, not fixed here". |
| 6. What the change adds | The design, section (e), "What this adds" |
| 7. No email address of a person | Searched in the whole diff: none |

## Review rounds

| Round | Reviewed commit | Verdict | Findings | What was done |
|---|---|---|---|---|
| 1 | `a9cdd3649` | `changes_required` | 15 | All fixed: reports behind a queued prompt, the schedule, the resume package, repeated wakes, duplicates, a full queue, migration tests, models |
| 2 | `159be09af` | `changes_required` | 8 | All fixed: the report's own timer, the check in the decision's transaction, released workers, two sub-agents, an older note, a regeneration, two models, the inventory |
| 3 | `df961e6cf` | `changes_required` | 5 | All fixed. In `f3ed16b89`: the exact lock in the overlap test, the missing field in the inventory. In `2f6e81574`: the settled status of an agent wait, the earlier of two deadlines, the full text of an answer (removed again after round 5). |
| 4 | `5323d221d` | `changes_required` | 2 | All fixed in `f312b4a0f`: a due report does not wait for a quiet queue, and a late copy of an answer keeps it whole. The second part was removed after round 5. |
| 5 | `0105cc207` | `changes_required` | 3 | Two are closed by removal: the comparison of answers is gone. The third is fixed: a due report is also made before the sweep that precedes a prompt's turn. |
| 6 | `11319acb2` | `changes_required` | 2 | Not fixed. Both are follow-ups, see "Known limits, not fixed here". |

## Compatibility

No export, route, tool, argument, flag, setting or event type is removed or changed. In existing tests, only setup lines changed, under the owner's approval. No expected value and no assertion changed, and no test was deleted or skipped. `CHANGELOG.md` is not edited.

Checked with:

```bash
git diff --stat origin/main...HEAD
git diff --numstat origin/main...HEAD -- packages/sdk/test   # removed lines: 1 pin, 2 + 2 setup or comment lines
git diff origin/main...HEAD -- packages/sdk/test/fixtures packages/sdk/test/local/workflow-branch-session-continue-store.test.js \
    packages/sdk/test/local/workflow-simplified-session-continue.test.js
git tag --contains 770919024   # no tag: orchestration 1.0.89 is in no release
```

### Rules relaxed for this change

The owner, @affandar, approved both on 2026-12-22. Migration: "Don't do workarounds. Migrations are ok if that's what it takes." Test setup: "yea go ahead", for setup-only edits.

| Rule | Why the fix needs it | What it touched |
|---|---|---|
| No SQL migration | The visit must be stored in the transaction that starts the turn. | One new migration, `0113_workflow_turn_visit`: column `sessions.workflow_turn_visit`, function `cms_workflow_newest_visit`, function `cms_turn_start` (six arguments; the five-argument form calls it), one backfill. Its registration, `0113_diff.md`, and the pins in `test/fixtures/composition-migrations.json`. |
| No edit of an existing test | Two tests wrote a prompt record without starting a turn, and expected a later turn to find it. A record no longer decides that. Only their setup changed. | See the second table. No expected value and no assertion changed. |

| File (`packages/sdk/test/local`) | Old | New |
|---|---|---|
| `workflow-branch-session-continue-store.test.js`, line 157 | `catalog.recordEvents(childSessionId, [f1v2])` | `catalog.turnStart(childSessionId, 0, [f1v2])` |
| `workflow-branch-session-continue-store.test.js`, line 158 | `catalog.recordEvents(childSessionId, [f2v1])` | `catalog.turnStart(childSessionId, 1, [f2v1])` |
| `workflow-simplified-session-continue.test.js`, line 269 | `catalog.recordEvents(agentSession, [cycle 2])` | `catalog.turnStart(agentSession, 0, [cycle 2])` |
| `workflow-simplified-session-continue.test.js`, line 262 (comment) | "inherits the session's newest recorded visit prompt" | "works for the visit that turn start stored" |

The pins in `test/fixtures/composition-migrations.json`: the blob id of `cms-migrations.ts` changes from `43aa5bd3` to `7b1e34de`, and two rows are added for the files of migration 0113.

## Before merge

- Run the full local suite on the combined head.
- Run the migration tests on HorizonDB again. The last run was on `f3ed16b89`: 82 passed. Another run held the shared test cluster at publish.
- Migration 0113 is also used by PR \#586. The one that lands later must be renumbered.
- During a roll-out, a cycle that an older worker starts can still have the old behavior. It ends with that cycle.

## Changelog entry

- **Fixed:** a Workflow agent step with `session: continue` no longer stalls until its deadline. The session's current cycle is stored when a turn starts (migration 0113). A turn that a budget or workspace gate refuses starts again unchanged. A cycle whose prompt the session cannot take fails with `execution_failed` (#584).

## Follow-ups

| # | Follow-up |
|---|---|
| 1 | Join a sub-agent's notification that is already buffered with the given-back result, for both orders of arrival. This is the first known limit. |
| 2 | Keep the buffered reports of other sub-agents when an agent wait for one of them ends. This is the second known limit, and is older than the change. |
| 3 | A given-back result shows the first 600 characters. To give back the full answer, a result needs an identity of its own, so that a second copy is known without comparing texts. |
| 4 | A prompt can arrive while an intake write waits for its retry and no timer is armed. Its turn then starts only when that write is due, up to 15 minutes later. This is older than the change, and needs durable intake, which stock workers leave off. |
| 5 | `fault-injection-live.test.js` counts store versions, and a turn that a rate limit fails also commits one. It needs a scripted model to be independent of the provider's limit. |
| 6 | A resume note quotes the session's first task as the "original user request", also in a later cycle. This is older than the change. |
| 7 | A rehydration notice with no room on its prompt is still dropped. This is older than the change. |
