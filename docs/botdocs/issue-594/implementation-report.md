# Implementation report: a session that was told to end, ends (issue \#594)

Base `30def7c3e`. Owner: @affandar.

## Open points

The pull request text gives the result of the last review and of the full suite on the final commit. Both come after this report.

| Point | State |
|---|---|
| The four findings of review round 4 | Fixed. See "Review rounds". |
| Messages that waited in the queue when the command was read | They are reported now. The fix had dropped them without a report, where `main` runs them. An earlier text of the specs said "as before", which was wrong. |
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
| `node --test test/unit/orchestration-ending-session.test.mjs` | 45 pass. On `30def7c3e`, 42 of the 45 fail. |
| The same with `SEEDS=4000` | Every session that took a command ended as asked. With a live sub-agent, every message with an id ran, was withdrawn, or was reported once. |
| Mutation checks: 26 single changes of the compiled fix | 25 make a test fail. The other one also removes queued timer items. That changes nothing that a person sees, because they end with the session. The model covers it. |
| `node --test ui/core/test/fifo-overflow.test.mjs` in `packages/app` | 12 pass, 1 of them new |
| `node --test test/unit/*.test.mjs` | 3,529 tests, 0 fail |
| The local files of the test spec, 33 files | 626 pass, 10 fail. The same 10 fail on `30def7c3e`. |
| `npm run lint` | Pass |
| TLC, all `OwnedRetry` and `TurnLoop` cases | 60 of 60 and 12 of 12 as expected |
| `./scripts/run-tests.sh` on `e8df38737`, before the changes of round 4 | 5,203 tests in 506 files: 5,132 pass, 36 fail, 4 expected fail, 31 skipped. The unit, API, app and MCP parts have 0 fail. |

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
| 4 | 4: one write for each withdrawn prompt held the first poll back; the reason `shutdown-queue` and the queue scans were missing in "What this adds"; the queue model did not have the drop | Fixed: one scan and one record, both listed, and `TurnLoop.tla` with 7 cases. A test with twelve withdrawn prompts failed first (84 seconds). |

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
- `session.fifo_overflow` has one new reason, `session-ending`, and `pending_messages.cancelled` has one, `shutdown-queue`. There is no new event, field, setting, export or stored column.
- A development server with sessions on an earlier 1.0.89 must restart them.

## Gates

| Gate | Evidence |
|---|---|
| F1 Full local suite | It ran before the changes of round 4: see "Tests". The run on the final commit is in the pull request text. |
| F2 Existing tests | One edited, with the owner's approval. None deleted. |
| F3 No workaround | The end uses the existing end of a session. No check was removed: a second owed retry still fails the session. |
| F4 Component model | `OwnedRetry.tla` has the shutdown, its deadline and the start states of 0.8.27. `TurnLoop.tla` has the drop of the queue. 32 new cases, 14 of them faults. The covered code has `TLA+:` comments. |
| F5 Independent review | Four rounds, and one more for the changes of round 4. The pull request text gives its result. |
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
