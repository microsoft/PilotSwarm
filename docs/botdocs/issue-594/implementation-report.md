# Implementation report: a session that was told to end, ends (issue \#594)

Base `30def7c3e`. Code tested at `3f82f88f0`. Owner: @affandar.

## Open points

The first two came after review round 3. The pull request text gives the result of the round that covers them.

| Point | State |
|---|---|
| Finding of review round 3: a slow continue-as-new could move the 60-second limit | Fixed in `4987b1252`, with a test that failed first. |
| Messages that waited in the queue when the command was read | Changed in `3f82f88f0`. The fix had dropped them without a report, where `main` runs them. An earlier text of the specs said "as before", which was wrong. |
| A `delete` at 60 seconds now stops busy sub-agents | A result of the rule, for the owner to confirm. Before, the `delete` failed then and deleted nothing. |

## What changed

A session that has read done, cancel or delete always ends as asked: when its sub-agents have ended, or after 60 seconds.

| Part | Change |
|---|---|
| Messages | A prompt or an answer that arrives during the wait is dropped and reported, and so is one that waited in the queue. The portal shows "Not delivered". |
| Turns | None starts: no prompt, timer, schedule, follow-up or owed retry. |
| Deadline | The session ends completed, cancelled or deleted. Before, it was marked failed. |
| Poll | It runs after a model switch, during a regeneration, behind a stream of messages and after a slow continue-as-new. |
| Last sub-agent report | It ends the session at once. A later command of the same pass no longer makes it go on. |
| Interrupted sessions of 0.8.27 | The flag is cleared, the owed retry runs first, and the session goes on. |

## Deviations from the specs

None. The specs were corrected with the code in each review round.

## Tests

| Command | Result |
|---|---|
| `node --test test/unit/orchestration-ending-session.test.mjs` | 42 pass. On `30def7c3e`, 39 of the 42 fail. |
| The same with `SEEDS=4000` | Every session that took a command ended as asked. With a live sub-agent, every message with an id ran, was withdrawn, or was reported once. |
| Mutation checks: 21 single changes of the compiled fix | All 21 make a test fail. |
| `node --test ui/core/test/fifo-overflow.test.mjs` in `packages/app` | 12 pass, 1 of them new |
| `node --test test/unit/*.test.mjs` | 3,526 tests, 0 fail |
| The local files of the test spec, 33 files | 626 pass, 10 fail. The same 10 fail on `30def7c3e`. |
| `npm run lint` | Pass |
| TLC, all `OwnedRetry` cases | 60 of 60 as expected |
| `./scripts/run-tests.sh` | 5,203 tests in 506 files: 5,145 pass, 23 fail, 4 expected fail, 31 skipped. The unit, API, app and MCP parts have 0 fail. |

### The 23 failures of the full suite

| Tests | Files | Cause |
|---|---|---|
| 17 | `model-selection` (8), `portal-artifacts-binary` (3), `bound-agent-backfill` (2), `model-catalog-truth`, `orchestration-composition-rebuild`, `orchestration-workspace-compat`, `durability` (1 each) | The same tests fail on `30def7c3e`. |
| 5 | `fault-injection-live` (2), `cms-seq-nodemap`, `workflow-definition-delete-real-model`, `workflow-definition-test-real-model` (1 each) | They use a live model, and their result changes from run to run. Tests of these files also failed in full suites of earlier, unrelated changes. |
| 1 | `sub-agents/check-agents` | It uses a live model. The session still ran when the test read its status. |

No test in the last two rows sends done, cancel or delete. The pull request text gives their result in the second full run, on the final commit.

## Review rounds

| Round | Findings | Result |
|---|---|---|
| 1 | 6 | 5 fixed. One is the `delete` of a busy sub-agent, which stays as the rule says. |
| 2 | 2: messages taken after the deadline, by an intake retry and by the pre-dispatch sweep | Fixed |
| 3 | 1: a slow continue-as-new moved the deadline | Fixed |

## Compatibility

| Rule relaxed | What it touched | Approval |
|---|---|---|
| `existing-test-edit` | One test in `packages/sdk/test/local/child-update-batching.test.js`: its name, result, stored state and answer. The design spec, part (i), lists each line. | @affandar, 2026-12-24 |

```bash
git diff --name-status 30def7c3e -- '*test*'          # one M in packages/sdk/test/local, one M that only adds a test, two A
git tag --contains 30def7c3e                          # no output: no release holds orchestration 1.0.89
git diff --stat 30def7c3e -- 'packages/sdk/src/orchestration_1_0_*'   # no output: no frozen version changed
```

- At 60 seconds the command succeeds, where it returned an error before.
- `session.fifo_overflow` has one new reason, `session-ending`. There is no new event, field, setting, export or stored column.
- A development server with sessions on an earlier 1.0.89 must restart them.

## Gates

| Gate | Evidence |
|---|---|
| F1 Full local suite | See "Tests". It ran on `3f82f88f0`. Only this report came after it. A second run on the final commit is in the pull request text. |
| F2 Existing tests | One edited, with the owner's approval. None deleted. |
| F3 No workaround | The end uses the existing end of a session. No check was removed: a second owed retry still fails the session. |
| F4 Component model | `OwnedRetry.tla` has the shutdown, its deadline and the start states of 0.8.27. 25 new cases, 10 of them faults. The covered code has `TLA+:` comments. |
| F5 Independent review | Three rounds, and one more for the last two code commits. The pull request text gives its result. |
| F6 What this adds | Design spec, part (h) |
| F7 No email address | The change adds none. |

## Changelog entry

- **A session that was told to end always ends.** After done, cancel or delete, a session that waits for its sub-agents ends as asked within about 60 seconds. A message during that wait is not delivered, and the portal says so. Before, a message kept the session open, the command got no answer, and later errors could break the session. At 60 seconds the session was marked failed, and `delete` deleted nothing. (\#594)

## Follow-ups

| Follow-up | Detail |
|---|---|
| Stop a running turn | `done` during a long turn is read after that turn. |
| The portal's advice | "Send the message again when ready" does not fit a session that ends. |
| `failPendingShutdown` | No product code calls it. Remove it with its test. |
| A second command | `delete` during a pending `done` is answered "already in progress". |
| Messages that are not reported | With no live sub-agent the session ends at once and does not report its queue. A message right behind the last report is not reported either. |
| Pull request \#589 | It changes the same code. A trial merge resolves the conflicts and passes its tests. |
