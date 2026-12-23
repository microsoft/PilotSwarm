# Implementation report: issue #584

Status: **open findings**. Three review rounds ended with `changes_required`. The full suite ran. Three known defects stay in the code, and they are listed first.

Base: `main` at `d96843fa80eed1fd8514f2aeb0f3b6e33b5fb580`. `main` did not move while this was built, so no merge was needed.

## Unresolved findings

The last review read `df961e6cf` and left five findings. All five are real. The product code is the code that the review read. No review follows this step, so no unreviewed product change was added.

| # | Severity | Finding | State |
|---|---|---|---|
| 1 | Blocker | `orchestration/agents.ts`, `keepAgentWaitResults`: a child's last note says "still compiling". A poll then finds the child failed, with no new text. The wait's follow-up says "failed". If that turn is not run, the next cycle is told "running". | **Open** |
| 2 | Blocker | `workflow-turn-visit-store.test.js`: the overlap test could pass on a lock wait of another test. | Fixed after the review. The test asks PostgreSQL which statement waits for the start's own backend. It fails when `FOR UPDATE` is removed. |
| 3 | Blocker | `design-spec.md`: the stored field `workflowPromptLoss.retryAtMs` was not in "What this adds". | Fixed after the review. |
| 4 | Important | `orchestration/queue.ts`: with no timer armed, a pending intake write due in 15 minutes delays a loss report due in 60 seconds. It needs durable intake, which stock workers leave off. | **Open** |
| 5 | Important | `orchestration/lifecycle.ts`: an agent-wait answer that is given back is cut to 600 characters. The follow-up itself holds up to 2,000. | **Open** |

Proposed fix for each open finding:

| # | Fix | Test |
|---|---|---|
| 1 | Take the status and the update type from the settled child in every case. Drop the old note's next wake. | The poll case with no new text, and with the same text |
| 4 | Compare the report's deadline with the intake's also when no timer is armed. | A virtual-clock case with a carried intake retry |
| 5 | Keep the wait's own length limit with the given-back result. | A 1,000-character answer whose last line is the verdict |

Findings 1 and 5 need an agent wait whose follow-up is not run because its cycle is over. The next cycle still starts and gets its task, so neither brings back the stall of the issue.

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

None. The three documents were updated in each round and describe the final code, with the open defects in section (f) of the design.

## Tests

All runs use Node 24.22.1 and a disposable PostgreSQL 16, except the HorizonDB row, with every `PG*` and `AZURE_*` variable unset.

| Command | Result |
|---|---|
| `npm run build`, then `node --test test/unit/*.test.mjs` in `packages/sdk` | 3,476 passed, 0 failed |
| `./scripts/run-tests.sh` (the full local suite), on `f3ed16b89` | 5,246 passed, 26 failed, 4 expected failures, 31 skipped, in 508 files. Each failure is explained below. |
| Each of the 13 failed files alone, on `f3ed16b89` and on `main` | The next section |
| `workflow-turn-visit-store.test.js`, also with `FOR UPDATE` removed from the report's read | 10 passed. With the lock removed: 1 failed, 9 passed, as it must. |
| On HorizonDB: `workflow-turn-visit-store`, `workflow-branch-session-continue-store`, `workflow-simplified-session-continue`, `turn-control-cms`, `pg-migrator` | 82 passed, 0 failed. This applies migration 0113, its backfill and the older worker's call. |
| The third round's new tests on the second round's source | 16 failed, 133 passed. The failures are the defects of review 2. |
| `tsc --noEmit -p packages/sdk` | No error |
| `node scripts/check-repository-privacy.mjs` | 0 findings |

`f3ed16b89` is the last commit with code or tests. Only this report comes after it.

**Correction.** The unit tests load `dist`. In rounds 1 and 2 that build was older than the change, so their unit results did not test it. The unit suite now runs after a build.

### Failures of the full suite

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
| `fault-injection-live.test.js` | 2: a timeout of 240 s, and 4 commits where 2 are expected | 6 passed | 6 passed |
| `contracts.test.js` | 1: the model's list of its tools differs | 16 passed | 1 failed, the same test |
| `wait-interrupt.test.js` | 1: timeout | 1 passed | 1 passed |
| `workflow-default-worker-agent-real-model.test.js` | 1: the model started no Workflow | 8 passed | 8 passed |
| `workflow-definition-delete-real-model.test.js` | 1: the model did not create the definition | 3 passed | 3 passed |
| `workflow-named-branches-real-model.test.js` | 1: the model provider's token rate limit | 1 passed | 1 passed |

### Models

| Module | Cases as expected |
|---|---|
| `WfTurnVisit` | 31 of 31 |
| `OwnedRetry`, `OpeningPrompt` | 41 of 41, 30 of 30 |
| `DigestWindow`, `ChildDelivery` | 9 of 9, 12 of 12 |
| `DeliveryIdentity`, `CarriedGiveBack` | 8 of 8, 39 of 39 |
| `TurnConsistency`, the visit cases | 7 of 7 |

The models do not cover open findings 1, 4 and 5.

## Gates

| Gate | Evidence |
|---|---|
| 1. Full local suite | PostgreSQL 16: 5,246 passed and 26 failed, plus 3,476 unit tests passed. 16 failures are on `main` too, and 10 pass alone on this head. On HorizonDB, the migration tests: 82 passed. |
| 2. Existing tests | Three setup lines and one comment, with the owner's approval. No expected value and no assertion changed. |
| 3. No workaround | The visit is a stored fact. The search of message records is removed, not repaired. |
| 4. The component's own model | `WfTurnVisit` 31 of 31 cases as expected. The seven models that already covered the code are updated. |
| 5. Independent review | **Not met.** Three rounds, the last with `changes_required`. Findings 1, 4 and 5 are open. The fixes of findings 2 and 3 were not reviewed. |
| 6. What the change adds | The design, section (e), "What this adds" |
| 7. No email address of a person | Searched in the whole diff: none |

## Review rounds

| Round | Reviewed commit | Verdict | Findings | What was done |
|---|---|---|---|---|
| 1 | `a9cdd3649` | `changes_required` | 15 | All fixed: reports behind a queued prompt, the schedule, the resume package, repeated wakes, duplicates, a full queue, migration tests, models |
| 2 | `159be09af` | `changes_required` | 8 | All fixed: the report's own timer, the check in the decision's transaction, released workers, two sub-agents, an older note, a regeneration, two models, the inventory |
| 3 | `df961e6cf` | `changes_required` | 5 | The test and the document are fixed. Three findings are open, see the top. |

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

- Decide on open findings 1, 4 and 5.
- Check the migration number again. Another open branch also uses 0113.

## Changelog entry

- **Fixed:** a Workflow agent step with `session: continue` no longer stalls until its deadline. The session's current cycle is stored when a turn starts (migration 0113). A turn that a budget or workspace gate refuses starts again unchanged. A cycle whose prompt the session cannot take fails with `execution_failed` (#584).

## Follow-ups

- Fix open findings 1, 4 and 5.
- A resume note quotes the session's first task as the "original user request", also in a later cycle. This is older than the change.
- A rehydration notice with no room on its prompt is still dropped. This is older than the change.
