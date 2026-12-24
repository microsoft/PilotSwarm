# Design: tests that fail only when the change under test is wrong (issue 597)

**Status:** Implemented on this branch · **Base:** `origin/main` at `30def7c3e` · **Date:** 2026-12-24

## (a) Summary

Most full test runs fail some tests that the change did not touch, so each author must prove again that the failures are not theirs. Most of them call a real model that they do not test, and eight files at once ask for more than the provider allows. The fix gives those tests a scripted model, runs the others in a bounded step, and corrects tests that misread shared state or timing.

## (b) Background

The SDK integration suite has about 500 test files. `scripts/run-tests.sh` runs eight files at a time on one PostgreSQL server. Many files start a real worker, which starts the real Copilot CLI, which sends requests to a model provider.

| Name | Meaning |
|---|---|
| Token limit | What a provider accepts from one account in a minute. The test account has 300,000 tokens. A request often has 10,000 to 60,000. |
| Refused request | The provider answers "exceeded token rate limit". The CLI tries five more times in about 26 seconds. Then the turn fails, and the session runs it again. |
| Committed version | A worker saves a session after each turn, also after a failed one. The save has a number: 1, 2, 3. |
| Scripted model | A local HTTP server that gives the answers a test wrote. The worker, the database and the CLI stay real. The repository had it already. |
| Real-model step | New. The second part of the suite: only the files that must call a real model, two at a time. |

## (c) Repro

A crash test checks how a second worker continues after the first one died. It counts committed versions. The model is not what it tests.

| Step | What happens | Committed version |
|---|---|---|
| 1 | Eight test files run. Together they ask for more than 300,000 tokens in this minute. | none |
| 2 | The crash test sends "What is 2+2?" to worker A. The provider refuses the request six times. | none |
| 3 | The turn ends with an error. Worker A saves the session, as it does after each turn. | 1 |
| 4 | After 15 seconds the session runs the turn again. The model answers "4". Worker A saves again. | 2 |
| 5 | The test expects version 1 after the first turn. | **2: the test fails** |

The author sees `Expected 1 but got 2` in a crash test. The change under test did nothing wrong, and the crash recovery works.

## (d) Why it happens

**Eight files share one token limit, and most of them do not need the model.** One run of `origin/main` was measured. A small proxy logged the requests of each file.

| Measure | Value |
|---|---|
| Test files that called the real model | 66 of 506 |
| Requests | 2,257 |
| Requests that the provider refused | 1,434 (64%) |
| Minutes with a refused request | 37 of the 40 minutes with requests |
| Failed tests | 37. Of these, 16 belong to issue 595 or need a Claude model. |

Six causes explain every file in the issue but one. That file is `workflow-sean-scenario`, in section (f).

| # | Cause | Files of the issue |
|---|---|---|
| 1 | The model is not what the test proves, but the test calls a real one. | `fault-injection-live`, `wait-interrupt`, `turn-control`, `durability`, `cms-seq-nodemap`, `wait-affinity`, `tool-name-collisions`, `reliability-crash`, `chaos`, `session-failures`, `turn-control-orchestration-live`, four `sub-agents` files, parts of `model-selection` and `session-policy-behavior` |
| 2 | The test proves something about a model, but too many of them run at once. | The `*-real-model` files, `session-regen`, `token-manager-new-sessions`, `wait-content-leak` |
| 3 | The test wants one exact answer from a model. | `contracts` |
| 4 | The test reads the state of the whole server. | `sweeper-final-check`, `cms-event-type-filter`, and eight files with the same query |
| 5 | The test does not wait for the event it needs. | `workflow-definition-test`, `live-turn.spec.mjs`, `chat-calls.spec.mjs` |
| 6 | The remote test database was blocked. | `workflow-approval-agent`, `workflow-carry` |

The repro shows cause 1. This is what happens in the others:

| Cause | What happens |
|---|---|
| 3 | The model must repeat 78 tool names. Each run sent the same 78 tools, and the model's list differed. |
| 4 | `CREATE INDEX CONCURRENTLY` in any file waits for every open transaction on the server. `pg_blocking_pids` then names the transaction that the Sweeper test holds open. The test takes that for its own wait. |
| 4 | The view `pg_indexes` covers the whole database. It opens another file's table while that file drops it. |
| 5 | The controller deletes old test runs after it reports the end of one. The test read the list between the two. |
| 5 | The browser opens a preview first, and the page renders its text after that. The test measured the empty box. |
| 5 | A resize mounts the chat again with its groups closed. The test opened the groups once, sometimes before that. |

## (e) The fix

**A test asks a real model only when the model is what it proves. Those tests run two files at a time, and a refused request is a failure with that name.**

The same scenario with the fix:

| Step | What happens | Committed version |
|---|---|---|
| 1 | Eight test files run. **None of them calls the real model.** | none |
| 2 | The crash test sends "What is 2+2?" to worker A. **The scripted model answers "4".** | none |
| 3 | Worker A saves the session. | 1 |
| 4 | The test expects version 1 after the first turn. | 1: right |

The second path is a test that does need the model:

| Step | What happens |
|---|---|
| 1 | All other files are done. Two files of the real-model step run. |
| 2 | A request of 30,000 tokens arrives. The provider's last answer said that 12,000 are left in this minute. |
| 3 | The request waits until the minute is over. Then it goes to the provider, once. |
| 4 | The provider answers, and the test goes on. |
| 4b | If the provider refuses the request, the test fails: `MODEL REQUEST REFUSED ... exceeded token rate limit`. |

What changed for each cause:

| # | Change |
|---|---|
| 1 | The tests use the scripted model. They now check the exact answer too. |
| 2 | `vitest.suite.config.js` has two steps, and `test/real-model-files.json` lists the files of the second one. A small gateway makes a request wait for room, reports refusals, and refuses a file that is not in the list. |
| 3 | The test compares the tool list in the request with the tool list of the session. |
| 4 | The tests count only a wait for a row or table lock. A `CREATE INDEX CONCURRENTLY` waits for a transaction to end, which PostgreSQL reports as another kind of wait. `cms-event-type-filter` looks up its own table first. |
| 5 | The tests wait for the clean-up step, for the rendered text, and for the layout after a resize. |
| 6 | No change. See (f). |

### What still proves the real-model path

| Path that moved to the scripted model | Real-model test that stays |
|---|---|
| A question and an answer, memory, a tool call | `smoke-basic`, `smoke-api`, `cms-state` |
| A session that continues on another worker | `multi-worker`, `reliability-multi-crash` |
| Sub-agents | `spawn-custom`, `multiple-agents`, `parent-child-roundtrip`, `allow-duplicate-named-agents` in `sub-agents/` |
| A wait and its resume | `wait-content-leak` |
| A Stop during a turn | `stop-turn-live` |
| Which model served a turn | `model-selection`: "Model Recorded in CMS After Turn" and "Mid-Session Model Switch" |
| The model finds an always-on tool, an interrupted timer, a question to the user, a steer | New: `runtime-paths-real-model`, four cases |

### What this adds

| Kind | Addition |
|---|---|
| Product code, exports, events, stored columns, settings, flags | None |
| Test helpers | `scripted-suite.mjs`, `lock-waits.mjs`, `model-gateway.mjs`, `model-access.global.mjs`, `model-access.setup.mjs` |
| Test configuration | `packages/sdk/vitest.suite.config.js`, `packages/sdk/test/real-model-files.json` |
| Tests | `runtime-paths-real-model.test.js` (4 cases), `real-model-step.test.mjs` (unit) |

## (f) What the fix does not cover

| Case | Example | Why |
|---|---|---|
| A blocked HorizonDB test cluster | `workflow-approval-agent` and `workflow-carry` failed at 120 seconds, on HorizonDB only. A case takes 5 to 9 seconds there on a healthy cluster. | The issue excludes slow or blocked test servers. A longer limit would hide the block. |
| `workflow-sean-scenario` | One case waited 30 seconds for a scripted answer, once, in one full run. | The cause is not known, and the test is unchanged. It calls no real model. It did not fail in more than 430 runs of its cases, with up to 12 copies at a time. The report has the details. |
| A native GitHub Copilot provider | It has no base URL, so its requests do not pass the gateway. | Its files still run two at a time. A refusal shows as the CLI's own error. |
| Another user of the same provider account | Two full runs on two machines share one limit. | The gateway sees the other user in the provider's headers and waits. If that is not enough, the test fails with the name of the refusal. |
| A model that does not do what it was asked | One sample of a real model can still fail. | That is what these tests are for. |
| Files that are not in the issue | `concurrent-sessions-repro` calls a real model without need. | The approval covers the files of the issue. The other files run in the bounded step, unchanged. |

## (g) Rejected alternatives

| Alternative | Why not |
|---|---|
| Retry a failed test, or run a failed file again | It hides a real failure that comes and goes. The owner excluded it. |
| Fewer workers for the whole suite | Every run becomes slower, and the crash tests still depend on a provider. |
| Recorded model answers for all files | It needs a larger harness and rules for old recordings. The report says what is left for it. |
| Raise the time limits | The crash test fails without any time limit. |
| Two calls of Vitest in `run-tests.sh` | The release check reads one result file for each database. One call with two projects keeps that file. |

## (h) Compatibility and risks

| Item | Effect |
|---|---|
| Product | No file under `packages/*/src` changed. |
| `npx vitest run <file>` | Works as before, with `vitest.config.js`. |
| `run-tests.sh` | Same options and same result file. The real-model files run last. |
| Run time | A full run takes longer: 43 minutes for the first step and 30 for the second in one run. Before, it was about 55 minutes. The second step used 2 workers. No run measured another worker count, so its effect on the time is not known. |
| A new test that calls a model by accident | It fails with a message that names the list. |

## (i) Rules relaxed for this change

One rule is relaxed: `existing-test-edit`. The owner, @affandar, approved it on 2026-12-23. The approval says: "Figure out using past PRs on what tests are flaky and make non-hacky changes to resolve."

A flaky test cannot be fixed without an edit of it.

The table "Each edited test" in [test-spec.md](test-spec.md) lists every edited file with the old check, the new check and the reason.

## Source references

All lines are on `main` at `30def7c3e`.

| Claim | Source |
|---|---|
| A failed turn is saved, and then runs again | `packages/sdk/src/session-lifecycle.ts:421-500`, `packages/sdk/src/orchestration/turn.ts:404-422` |
| The crash test counts versions | `packages/sdk/test/local/fault-injection-live.test.js:97-119` |
| The model repeats the tool list | `packages/sdk/test/local/contracts.test.js:730-803` |
| The Sweeper test asks who waits for its transaction | `packages/sdk/test/local/sweeper-final-check.test.js:103-117` |
| The index test reads `pg_indexes` | `packages/sdk/test/local/cms-event-type-filter.test.js:181-186` |
| Old test runs are deleted after the end of a run | `packages/sdk/src/workflow/runtime.ts:2985` |
| The retention test reads the list once | `packages/sdk/test/local/workflow-definition-test.test.js:537-539` |
| The preview test measures at once | `packages/app/web/test/e2e/live-turn.spec.mjs:160-163` |
| The call test opens the groups once | `packages/app/web/test/e2e/chat-calls.spec.mjs:97-101` |
