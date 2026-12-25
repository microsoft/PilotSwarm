# Implementation report: a session that was told to end, ends (issue \#594)

Base `30def7c3e`. Owner: @affandar.

## Open points

The pull request text gives the result of the last review and of the full suite on the final commit. Both come after this report.

| Point | State |
|---|---|
| Known limit: messages from before the command | A message that is queued before done, cancel or delete never runs, and nothing reports it. When no sub-agent is live, main does the same. When a sub-agent is live, main runs the message about 5 seconds later. |
| A `delete` at 60 seconds now stops busy sub-agents | A result of the rule, for the owner to confirm. Before, the `delete` failed then and deleted nothing. |

## What changed

A session that has read done, cancel or delete always ends as asked: when its sub-agents have ended, or after 60 seconds.

| Part | Change |
|---|---|
| Messages | A prompt or an answer that arrives during the wait is dropped and reported. The portal shows "Not delivered". |
| Turns | None starts: no prompt, timer, schedule, follow-up or owed retry. |
| Deadline | The session ends completed, cancelled or deleted. Before, it was marked failed. |
| Poll | It runs after a model switch, during a regeneration, behind a stream of messages and after a slow continue-as-new. |
| Last sub-agent report | It ends the session at once. A later command of the same pass no longer makes it go on. |
| Interrupted sessions of 0.8.27 | The flag is cleared, the owed retry runs first, and the session goes on. |

## Deviations from the specs

None. The specs were corrected with the code in each review round. A report for the messages from before the command was built and reviewed in round 4. It is taken out again, because it grew too large for this change.

## Tests

| Command | Result |
|---|---|
| `node --test test/unit/orchestration-ending-session.test.mjs` | 39 pass. On `30def7c3e`, 36 of the 39 fail. |
| The same with `SEEDS=4000` | 4,000 random sessions with commands: 3,262 took a command and all ended as asked, 738 took none and went on. Every message that came after a command was reported once, unless it was withdrawn. |
| Mutation checks: 17 single changes of the compiled fix | All 17 make a test fail. |
| `node --test ui/core/test/fifo-overflow.test.mjs` in `packages/app` | 12 pass, 1 of them new |
| `node --test test/unit/*.test.mjs` | 3,523 tests, 0 fail |
| The local files of the test spec, 30 of 33 files | 596 pass, 2 fail. The same 2 fail on `30def7c3e`. The other 3 files use a live model and run in the full suite. |
| `npm run lint` | Pass |
| TLC, all `OwnedRetry` cases | 59 of 59 as expected |
| `./scripts/run-tests.sh` on `e8df38737`, an earlier version of this change | 5,203 tests in 506 files: 5,132 pass, 36 fail, 4 expected fail, 31 skipped. The unit, API, app and MCP parts have 0 fail. |

### The 36 failures of that run

| Tests | Files | Cause |
|---|---|---|
| 16 | `model-selection` (8), `portal-artifacts-binary` (3), `bound-agent-backfill` (2), `model-catalog-truth`, `orchestration-composition-rebuild`, `orchestration-workspace-compat` (1 each) | They fail with the same message on `30def7c3e`. |
| 20 | 15 files that use a live model, such as `fault-injection-live` (4), `cms-seq-nodemap` (2) and `workflow-release-features-real-model` (2) | The test model was overloaded and answered slowly. Each file passes alone on the same commit. |

## Review rounds

| Round | Findings | Result |
|---|---|---|
| 1 | 6 | 5 fixed. One is the `delete` of a busy sub-agent, which stays as the rule says. |
| 2 | 2: messages taken after the deadline, by an intake retry and by the pre-dispatch sweep | Fixed |
| 3 | 1: a slow continue-as-new moved the deadline | Fixed |
| 4 | 4: one write for each withdrawn prompt held the first poll back; the reason `shutdown-queue` and the queue scans were missing in "What this adds"; the queue model did not have the drop | All four were about the report for messages from before the command. That part is removed, and the limit is listed under "Open points". |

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
| F1 Full local suite | It ran on an earlier version: see "Tests". The run on the final commit is in the pull request text. |
| F2 Existing tests | One edited, with the owner's approval. None deleted. |
| F3 No workaround | The end uses the existing end of a session. No check was removed: a second owed retry still fails the session. |
| F4 Component model | `OwnedRetry.tla` has the shutdown, its deadline and the start states of 0.8.27. 24 new cases, 9 of them faults. The covered code has `TLA+:` comments. |
| F5 Independent review | Four rounds, and one more for the version without that report. The pull request text gives its result. |
| F6 What this adds | Design spec, part (h) |
| F7 No email address | The change adds none. |

## Changelog entry

- **A session that was told to end always ends.** After done, cancel or delete, a session that waits for its sub-agents ends as asked within about 60 seconds. A message that arrives during that wait is not delivered, and the portal says so. A message that still waited in the queue when the command came does not run. Before, a message kept the session open, the command got no answer, and later errors could break the session. At 60 seconds the session was marked failed, and `delete` deleted nothing. (\#594)

## Follow-ups

| Follow-up | Detail |
|---|---|
| Stop a running turn | `done` during a long turn is read after that turn. |
| The portal's advice | "Send the message again when ready" does not fit a session that ends. |
| `failPendingShutdown` | No product code calls it. Remove it with its test. |
| A second command | `delete` during a pending `done` is answered "already in progress". |
| Report the messages from before the command | A finished version exists, with tests and a model. A message right behind the last sub-agent report is not reported either. |
| Pull request \#589 | It changes the same code. A trial merge resolves the conflicts and passes its tests. |
