# Implementation report: issue 597

**Branch base:** `main` at `30def7c3e` · **Last change of code:** `bc79e836f` · **Date:** 2026-12-25

## Open points

The full run with the last three changes had one refused request. The repeated real-model step on the final code was clean. See "Result".

## Review findings

Review round 6 read commit `f8145ba05` and asked for two changes. Both were right, and both are fixed in `e362bac9e`. A further review then read `2145b9537`. It confirmed both fixes and found nothing that stops the change in use. It asked for one correction of a text: `impl-spec.md` and a comment in `model-gateway.mjs` said that the balance only grows while a request waits. A late answer can lower it. Both texts are corrected in `b6c1dc428`, and so are two more statements that it named.

Five more findings were not blockers. One of them is fixed now, and the others are in "Known limits of the gateway".

Review round 7 read `68fe9b4b2`, with the fix for the waiting request. It asked for four changes, and it had two more points. Five of the six are done, and one is a known limit:

| Finding | What was wrong | Now |
|---|---|---|
| A request that begins while the recorder waits could take more than three seconds | Each group of requests got its own three seconds | All open requests share the same three seconds, as on `main`. Only the time in the line is added. |
| The recorder knew the gateway by the form of its address | A provider at a similar address could turn off the limit | The setup file gives the recorder the address of the gateway |
| The seconds that a provider rounds down | One of two calculations does not allow for that. A request can go out too early with a provider that needs more than a minute for its whole limit. | Known limit. A fix was tried and taken back, see round 8. |
| A byte order mark at the start of a stream | A refusal in the first event was missed | The mark is skipped |
| The test of a stuck request depended on the exact time | The old code could pass it | The line holds the request for 3.5 seconds, and the test checks that it was not sent yet |
| The proposed changelog text said that all random failures are gone | Three files of the issue are not fixed | The text names what is fixed |

Review round 8 read `9e28b5b10`. It found that the fix for the rounded seconds did harm with the provider in use. With 298,500 of 300,000 tokens left, the provider says 0 seconds. Then requests that were closed early counted for 200 seconds, and a request behind them ran out of time after 150. The fix is taken back, and that case is a test now. The other points of round 8:

| Finding | What was wrong | Now |
|---|---|---|
| A request without a wait could get extra time | The recorder took the delivery of the notice from the gateway for a wait in the line | The gateway sends a notice when a real wait begins, and one when the request goes to the provider |
| The proposed changelog text and the contributor guide said that every test that checks no model is scripted | `concurrent-sessions-repro` is not | The text names the affected tests. The guide gives a rule for new tests. |
| Two timing tests of the recorder could fail on a busy machine | They measured from the moment when the test looked | One measures from the arrival at the provider, the other from the start of the three seconds |

Round 9 read only the changes since round 8, at `fe671a3ff`. It confirmed that the old formula is back. It found that a wait which ended within one turn of the event loop had no notice; that is fixed in `9e47ee6d3`. It also found that a busy test process measures a wait a little too short or too long. That is a known limit. Its other points were three wrong sentences and two small gaps in tests, all corrected.

The two changes of round 6:

| Finding | What was wrong | Fix after the review | Evidence |
|---|---|---|---|
| A slow provider was not believed for longer than a minute | The provider says that all tokens are back in six minutes. After one minute the gateway took the whole limit as free. | The report counts until all tokens are back. | The reviewer's case is a test: a request waits 73 seconds, not 60. It fails with the reviewed code. |
| A refusal could get lost in an answer with status 200 | The gateway did not know lines that end in CR, and it cut a JSON answer at its blank lines. | It reads all three line ends, also across two parts. A JSON answer is read as a whole. | Both examples are tests, each with a later success. They fail with the reviewed code. |

The full runs then found one more fault of this change. See "Faults that the full runs found".

## Known limits of the gateway

[design-spec.md](design-spec.md), section (f), says which faults of the gateway must be fixed. These cases are outside it. The reviews found them. None of them was seen in the logged runs, and none was changed. In each case a test can fail that should pass, or a refusal can be missed. The room is often small: in a clean run, 314 of 463 answers showed less than 50,000 of 300,000 tokens left.

| Case | What happens | How likely |
|---|---|---|
| A report ends its time, and an older report or a closed request that it replaced still counts | The old one counts again. A request can wait too long and fail by name. | Low. It needs a provider that is slower than a minute. |
| A provider rounds its seconds down, and an answer has no rate headers | The request is forgotten after a minute, and the next one can go out too early. | Not with the providers in use. It needs a provider that takes more than a minute for its whole limit. |
| The gateway itself stops after it told the begin of a wait | The recorder waits until the time limit of the test. | Unlikely. The gateway ends each wait after 150 seconds. |
| The test process is busy when a notice of the gateway arrives | The recorder measures the wait from notice to notice. So the three seconds can be shorter or longer by the delay, and an answer close to the limit can fail or pass. | Low. The three seconds had such a delay before too, because the timer and the answer share one process. |
| A late answer shortens how long an own request without headers counts | The request is forgotten after a minute, and the next one can go out too early. | Low. It needs a slow provider and missing headers. |
| A stream has no content type, or a wrong one | A refusal inside it is missed, and the gateway keeps the whole stream in memory. | Low. It needs a proxy that changes the header. |
| The time for the return is malformed, such as `1..2s` | The report never ends, and each later request fails by name after 150 seconds. | Unlikely. It needs a faulty provider header. |

## Result

**The last three changes ran in a full run and in one repeated step.** Both runs used a local merge with #596, and `PS_TEST_SECOND_MODEL` named `gpt-6.1-sol`.

| | Full run | Only the real-model step, repeated |
|---|---|---|
| Commit of this branch | `c8eddb070` | `fce7ac501`, the final test code |
| UTC, 25 December | 21:30 to 22:48 | 23:04 to 23:32 |
| Passed | 5,184 | 283 |
| Failed | 1 | 0 |
| Requests to a real model | Not logged | 475 |
| Refused requests | 1 | 0 |

The full run is not clean. `concurrent-sessions-repro` failed with `MODEL REQUEST REFUSED`. All 16 former known failures passed, also the three tests that need a second model.

The likely cause is another user of the model account. Other work ran real-model tests on the same account from about 22:28 to 22:39 UTC. The request was refused between 22:36 and 22:41. The provider served 549 requests of `gpt-5.6-terra` in that step, and 451 and 459 in runs B and C. It counted two refusals, and this run recorded one. This run had no log of its own requests, so the cause is not proven.

The real-model step was then repeated without other work on the account. After `c8eddb070`, only `contracts`, `runtime-paths-real-model`, `tool-results.mjs` with its unit test, and documents changed. There was no second full run.

**Three clean full runs in a row** came before the last three changes. The code was the same in all three, and only this report changed between them.

| | Run A | Run B | Run C |
|---|---|---|---|
| Commit | `bd867a32a` | `6c0d54454` | `6c0d54454` |
| UTC, 25 December | 05:50 to 07:03 | 08:45 to 09:58 | 09:58 to 11:13 |
| Passed | 5,167 | 5,167 | 5,167 |
| Failed, all known | 16 | 16 | 16 |
| Requests to a real model | 460 | 453 | 465 |
| Refused requests | 0 | 0 | 0 |

A fourth run between A and B used a local merge with #596: 5,180 passed, and 3 failed because the catalog has no Claude model. It had 474 requests, none refused.

Four earlier full runs on `2145b9537` had the same 16 known failures. Three of them had one more:

| | `main` | Run 1 | Run 2 | Run 3 | Run 4 |
|---|---|---|---|---|---|
| UTC, 24 and 25 December | | 23:10 to 00:23 | 00:27 to 01:40 | 01:40 to 02:54 | 02:56 to 04:09 |
| Passed | 5,135 | 5,166 | 5,167 | 5,166 | 5,166 |
| Failed | 37 | 17 | 16 | 17 | 17 |
| Failed for another reason than the 16 known ones | 21 | 1 | 0 | 1 | 1 |
| Requests to a real model | 2,257 | not logged | 471 | 466 | 465 |
| Refused requests | 1,434 | 1 | 0 | 1 | 0 |
| Cause of the other failure | | Another user of the model account, likely | none | Another user of the model account, proven | This change, fixed since |

Each run is `./scripts/run-tests.sh` on PostgreSQL 16 with eight files at a time and `max_connections` of 1,600. A passive log between the gateway and the provider counted the requests of runs 2, 3 and 4. The numbers for `main` come from one run with a similar log.

The 16 known failures are the same in each run without #596, and `main` has them too. They are not part of this issue. #596 fixes the 13 of issue 595. The other 3 pass when `PS_TEST_SECOND_MODEL` names a second model of the catalog:

| Failure | Tests | Reason |
|---|---|---|
| `model-selection`, six cases of the durable timer and command code | 6 | Issue 595 |
| `portal-artifacts-binary` | 3 | Issue 595 |
| `bound-agent-backfill` | 2 | Issue 595 |
| `orchestration-composition-rebuild` | 1 | Issue 595 |
| `orchestration-workspace-compat` | 1 | Issue 595 |
| `model-selection` "Different Models on Same Worker" and "Mid-Session Model Switch" | 2 | The model catalog of the test machine has no Claude model |
| `model-catalog-truth` | 1 | The same |

## What changed and why

| Cause | Change |
|---|---|
| The model is not what the test proves, but the test calls a real one | 16 files use the scripted model, and so do parts of `model-selection` and `session-policy-behavior`. The worker, PostgreSQL and the Copilot CLI stay real. |
| Too many real-model tests run at once | 54 files run in a second step, two at a time, behind a small gateway. A refused request fails its test by name. |
| The test needs one exact behavior from a model | `contracts` compares the tool list in the request, for a GPT model name and for another one. A new real-model case repeats the list with a clearer prompt. The notice test rules out tools in its instruction. |
| The test reads the state of the whole database | Nine files count only waits for a lock that the test holds. `cms-event-type-filter` looks up its own table. |
| The test does not wait for its event, or relies on an order | `workflow-definition-test`, two browser cases and three steer cases of `turn-control` wait for the event itself. |
| Six tests had `retry: 2` | All six retries are gone. |
| Three tests need a Claude model, and not every provider serves one | `PS_TEST_SECOND_MODEL` can name another second model. Without it nothing changes. |

`docs/developer/contributing/local-ci-and-tests.md` has a new section, "When a test may call a real model". The `add-test` skill asks the same question first.

## Three changes after the first ten review rounds

**The tool list of GPT models.** This branch had moved the tool list check to the scripted model, under the name `scripted-model`. The Copilot CLI gives such a name other editing and search tools than a GPT model. So the check no longer covered the GPT list, which the old test did cover. It now runs for both kinds.

**A second model by name.** Three tests failed on a machine without a Claude model. They now take the second model from `PS_TEST_SECOND_MODEL`. A run with another GPT model does not show a change from a GPT model to a Claude model.

**A real model repeats its tools.** The request check shows what leaves the worker, and not what reaches the model. A new real-model case shows that.

[test-spec.md](test-spec.md) has the proof for each of them.

## Faults that the full runs found

**Tokens given back too early.** On commit `531407a3b`, run 1 had only the known failures. Run 2 had one more: `workflow-release-features-real-model` failed with `MODEL REQUEST REFUSED`. The third run was not started.

A log between the gateway and the provider showed the cause. The gateway sent three requests of about 35,000 tokens at once, with about 18,000 left. The provider gives its tokens back evenly and says when all are free. The gateway had its own rule: it gave back each request after a minute, and more than the provider had taken.

The gateway now follows the provider's report. The whole second step then ran with the same log: 457 requests, none sent without room, none refused.

**A waiting request taken for a stuck one.** In run 4 on `2145b9537`, one case of `workflow-release-features-real-model` failed with `MODEL_FLUSH_TIMEOUT`. Its Workflow had succeeded. At the end of the test, its recorder gives open requests three seconds. One request was still in the line of the gateway and had not been sent. The log at the provider's side has no line for it. `main` has no such line, so this change brought the failure.

The three seconds are still shared by all open requests. Only the time that a request waits in the line is now added for it. A request that was sent and gets no answer fails the test as before.

| Forced: the line holds a request for 3.5 seconds at the end of a test | Before | Now |
|---|---|---|
| The provider answers | `MODEL_FLUSH_TIMEOUT` | No error, status 200 |
| The provider never answers | `MODEL_FLUSH_TIMEOUT` | `MODEL_FLUSH_TIMEOUT`, three seconds after the send |

A wait in the line can also use up other short limits of tests. [test-spec.md](test-spec.md) lists them. None of them was reached in these runs.

## Runs that do not count

The test account has 300,000 tokens in a minute, and other work uses it too. Runs 1 and 3 had one refused request each, and no other new failure.

| Run | Failed test | Whose requests |
|---|---|---|
| Run 1 | `lifecycle-stats` | The provider counted two refusals in that minute, and one was from this run. Other work used the account at that time. This run had no log of its own requests, so the source is likely but not proven. |
| Run 3 | `workflow-definition-delete-real-model` | Proven that another user took the tokens. In the model part of the run, the provider served 513 requests, and 466 were from this run. It refused eight, and one was from this run. The gateway sent nothing without room. This run was refused at 02:28:25 UTC with 827 tokens less than nothing left. A full test run of other work was active until 02:33. |

The gateway sees other users in the provider's reports. It cannot stop a user who takes the tokens between a report and the next request. Such a test fails by name, as intended.

## Deviations from the specs

The specs were kept up to date during the reviews, so they describe the final code. Five things differ from the first plan:

| First plan | Now | Why |
|---|---|---|
| The gateway trusts the last report of the provider, and covers providers with a base URL | It counts late, missing and failed answers, and also covers the native GitHub Copilot path | The simple count could use the same tokens twice, and one path passed around it. |
| `workflow-notice-empty-answer-real-model` only moves to the second step | Its instruction to the model changed too | It failed once without any refused request. The model had used tools before it stayed silent. |
| `turn-control` only gets the scripted model | Three steer cases also read the order from the model request | The old check compared the order of two records that the worker stores apart. |
| No existing helper for live tests changes, except one new function | `real-model-recorder.mjs` starts its three seconds when a request is sent | It did not know the line of the gateway. |
| `lock-waits.test.js` waits for a snapshot | It waits for a write to the index's own table | Another file's snapshot could stand before it. |

## The causes, forced on purpose

[test-spec.md](test-spec.md) has the result of each old and new test when its cause is forced. In short:

| Cause | Old | New |
|---|---|---|
| Refused model requests, 20 cases | All fail | All pass |
| The model leaves out a tool name | Fails | Passes |
| `apply_patch` is missing in the request of a GPT model | The first version of this branch passes | Fails, as it must |
| The model looks up its notes before it stays silent | 3 of 3 fail | 24 of 24 pass |
| Index builds beside `sweeper-final-check` | 4 of 8 fail | 0 of 8 fail |
| Index builds before the test's own wait, eight other files | The probe says yes too early in all of them | Never |
| Schema drops beside `cms-event-type-filter` | 8 of 8 fail | 0 of 8 fail |
| The event comes late: retention, three steer cases, preview | All fail | All pass |
| A late resize beside `chat-calls.spec.mjs` | 15 of 64 fail | 64 of 64 pass |
| Eight live files share 300,000 tokens in a minute | 243 of 384 requests refused, 10 of 23 cases fail | 0 of 177 refused, 23 of 23 pass |

## Coverage: what each changed test proved, and what proves it now

This table is also the list of edits under the relaxed rule. "Scripted" means that the test now uses the scripted model. The last column names the cause in `design-spec.md`, section (d).

| File and test | Old check | New check | Cause |
|---|---|---|---|
| `fault-injection-live`, five kill cases (F2, F3, F4, F5, F6b) | Replies 1, 2 and 3 are not empty | Scripted. Replies are `4`, `6` and `10`. Versions as before. | 1 |
| `fault-injection-live`, F6 | Replies 1 and 2 are not empty | Scripted. Replies are `4` and `6`. | 1 |
| `turn-control`, steer during a multi-tool turn | Outcome, and one steer in the transcript. A reply is stored after the record of the confirmation, which is read once. | Scripted. Same outcome and count. The record is waited for. The reply answers the steer, and the model request of that reply carries the steer. | 1, 5 |
| `turn-control`, steer during a long tool call | Outcome. The record of the confirmation is stored after the end of the tool. | Scripted. Same outcome. The tool ended. In the request of the reply, the steer comes after the result of the tool. | 1, 5 |
| `turn-control`, steer held before the first send | Outcome `delivered` | Scripted. Same. The reply answers the steer, and its request carries the steer. | 1 |
| `turn-control`, Stop during a turn | The next reply is not empty | Scripted. The next reply is `NEXT`. | 1 |
| `turn-control`, Stop after a steer moved a shell to the background | Before the Stop, any reply is stored after the record of the confirmation. The next reply is not empty and holds no busy error. | Scripted. Before the Stop, the reply answers the steer, and its request carries the steer. The next reply is `NEXT`. | 1, 5 |
| `turn-control`, late steer and steers that race the end of a turn. Stop with a pending steer, with earlier commands, before the send, and too late. No controls. Lost notification. | Outcomes, events and counts | Scripted. Same checks. | 1 |
| `durability` "Short Wait" and "Durable Timer" | The reply contains `10` or `Berlin` | Scripted. Same checks. | 1 |
| `durability` "Durable Timer CMS States" | States | Scripted. Same, and the reply is `done`. | 1 |
| `durability` "User Input" | A question came. The reply contains `Tokyo` or `million`. | Scripted. The question is `Which city?`. The reply is `Tokyo: 14 million`, with the city from the user's answer. | 1 |
| `durability` "Continue-as-new After Idle" | The third reply contains `4` or `four` | Scripted. The reply is `4`, and only if the request holds the first answer. | 1 |
| `durability` "Multiple Iterations" | Count of iterations | Scripted. Same checks. | 1 |
| `cms-seq-nodemap`, four cases | A reply exists | Scripted. The reply is `4`, `Hello`, `Paris` or `6`. | 1 |
| `cms-seq-nodemap` "Event seq ordering" | `assistant.message` comes before the end of the turn, if there is one | It must exist, and it comes before the end | 1 |
| `wait-interrupt` | The reply is not empty, in the transcript and in the latest response | Scripted. Both are `Yes, I am here.` | 1 |
| `wait-affinity`, two long-wait cases | Replies contain `ready` and `done` | Scripted. Replies are `ready` and `done`. | 1 |
| `tool-name-collisions`, session case | The reply has no collision error | Scripted. The reply is `hello`, and the request carries every worker tool. | 1 |
| `reliability-crash`, survival and consistency cases | A reply exists | Scripted. The reply is `6` or `Tokyo`. | 1 |
| `reliability-crash`, tool case | Replies contain `30` and `300` | Scripted. Replies are `30` and `300`, read from the tool's result. | 1 |
| `chaos`, long wait and full restart | The reply is not empty | Scripted. The reply is `Paris` or `Tokyo`. | 1 |
| `chaos`, fast restarts | The reply contains `6` or `six` | Scripted. The reply is `6`. | 1 |
| `chaos`, delete and concurrent sessions | States and counts | Scripted. Same checks. | 1 |
| `session-failures`, lossy replay and later messages | Replies are not empty | Scripted. Each reply is the exact text for its prompt. | 1 |
| `session-failures`, lost live session | The reply contains `RECOVER91` | Scripted. The reply is `RECOVER91`, read from the conversation in the request. | 1 |
| `turn-control-orchestration-live`, CMS Stop | Events and state | Scripted. Same checks. The name no longer says "real model". | 1 |
| `sub-agents/check-agents` | At least one child. No check of the report. | Scripted. One child. The report in the model request has its id and status, and the reply to that request is in the transcript. | 1 |
| `sub-agents/child-metadata`, `sub-agents/custom-no-skill` | The child's row | Scripted. Same checks. | 1 |
| `sub-agents/keep-alive-after-task` | At least two replies | Scripted. Same, and they are `ECHO: ALPHA` and `ECHO: BETA`. | 1 |
| `model-selection` "Control Plane, Same Provider" | A reply exists. State, events and turn records. It returned early, as a pass, when the catalog had no such target. One attempt. | Scripted with two providers that have different credentials, so it always runs. The reply is `READY`. The first request, the continuation and the follow-up each carry the right model and the credential of the right provider. The follow-up is sent only after the end of the continuation. One attempt. | 1 |
| `model-selection` "LLM Tool, Same Provider" | The same old check. Up to three attempts. | The same new check. One attempt. | 1 |
| `model-selection` "Control Plane, Cross Provider" | The same old check. Up to three attempts. | The same new check. One attempt. | 1 |
| `model-selection` "LLM Tool, Cross Provider" | The same old check. One attempt. | The same new check. One attempt. | 1 |
| `model-selection`, refused switch | The model and the events do not change | Scripted. Same checks. | 1 |
| `model-selection` "Default Model Recorded" | The default model is stored. A reply exists. Up to three attempts. | Scripted. Same, and the reply is `Hello`, and the request names the default model. One attempt. | 1 |
| `model-selection` "Management List Models Includes Reasoning Metadata" | The model list has the reasoning data. Up to three attempts. | Same checks, one attempt. It calls no model, so a refused request cannot fail it, and nothing in it varies between attempts. | None |
| `session-policy-behavior`, title | The title starts with `Alpha:` and is not the first one. Up to three attempts. | Scripted. The title is `Alpha: Database Migration Strategies`. One attempt. The new real-model case keeps the old checks and also refuses the fallback title. | 1 |
| `wait-content-leak`, three cases | Text before and after the wait. Up to three attempts. | Same checks, one attempt | 2 |
| `workflow-notice-empty-answer-real-model` | The person's instruction asks for silence on a repeat. No error, one completed turn for each notice, the session idle, and one quiet answer to any notice. | The instruction also says to call no tool. Same checks, and the quiet answer must be to a repeat. The failure message names the tools that were called. | 3 |
| `contracts` "LLM Sees Exact Always-On Toolset" | A model's list of names equals the session's metadata, on two turns | The list in the model request equals the metadata, on two turns, once with a GPT model name and once with another name. Each run also checks the CLI's own tools for that kind of model: `apply_patch` and `rg`, or `create`, `edit` and `grep`. New name: "Model Request Carries Exact Always-On Toolset". | 3 |
| `model-selection` "Different Models on Same Worker" | Two sessions run on a GPT model and on `claude-sonnet-5` | Same checks. `PS_TEST_SECOND_MODEL` can name the second model. New: the two sessions must have different models. | None: second model |
| `model-selection` "Mid-Session Model Switch" | A session goes from a GPT model to `claude-sonnet-5` | Same checks. `PS_TEST_SECOND_MODEL` can name the second model. | None: second model |
| `model-catalog-truth` "adopts the catalog model and records session.model_mismatch when the runtime config disagrees" | The stored model is changed to `claude-sonnet-5` | Same checks. `PS_TEST_SECOND_MODEL` can name the second model. | None: second model |
| Unit test `test-model-summary` "supported forced and interrupt-model overrides must resolve in the effective catalog" | Three settings must name a model of the catalog | The same, and `PS_TEST_SECOND_MODEL` too. The name of the test says so. | None: second model |
| `contracts` "Registry + Per-Session Tools" | Both tools were called | Scripted. Same, and each result reached the model. | 1 |
| `contracts` "Mode Replace Keeps Base Prompt" | None | Scripted. The reply is `Wait done`. The request holds the caller's message and the base prompt. | 1 |
| `contracts` "Worker-Registered Tool By Name", "Tool Update After Eviction", "Top-Level Named Agent Tool Merging" | A tool was called, and the reply holds its result | Scripted. Same checks. | 1 |
| `sweeper-final-check`, each case with `untilLockWait` in "blocker" mode | Whether someone waits for the holder's transaction | Whether someone waits for a lock that the holder has | 4 |
| `workflow-input-deadlock-retry` | Someone waits for the holder's transaction | Someone waits for a lock that the holder has | 4 |
| `workflow-session-pair-lock-order` | The same old check | The same new check | 4 |
| `workflow-semver-reused`, two creations at once | The same old check | The same new check | 4 |
| `workflow-start-review`, a Start behind the session's deletion or end | The same old check | The same new check | 4 |
| `workflow-wait`, seconds counted after a lock wait | The same old check | The same new check | 4 |
| `workflow-owner-complete-race`, the cases with `blockedBy` | The same old check | The same new check | 4 |
| `workflow-rerun-start`, input accepted while the end waits | The same old check | The same new check | 4 |
| `workflow-join-robust`, JK-10 | Any connection of the database waits for a lock | Someone waits for a lock that the holder has | 4 |
| `cms-event-type-filter`, index case | One row of `pg_indexes` | One row of `pg_index` for the test's own table | 4 |
| `workflow-definition-test`, the retention check in "a test still running when the wait ends answers with its id; test_id reads it to its end; tests beyond the newest 5 are deleted" | The list, read once, has at most five entries | The list has at most five entries within 15 seconds. The case after it already reads the list in this way, and it is unchanged. | 5 |
| `live-turn.spec.mjs`, preview | Sizes, read once the box is visible | Same, read once the last line is in the box | 5 |
| `chat-calls.spec.mjs`, layout at each width | The groups are opened once, then 5 seconds of layout checks | The closed groups are opened before each look. Same checks, same 5 seconds. | 5 |

For each thing that a real model did in a test that moved, a real-model test remains:

Each row names what the model did in the tests that moved, and a test in which a real model still does it. A new test has the mark **New**.

| What the model did | Tests that moved | Real-model test |
|---|---|---|
| Answer a question | `fault-injection-live`, `cms-seq-nodemap`, `chaos`, two `reliability-crash` cases | `smoke-basic` "Simple Q&A", `cms-events` |
| Answer after its worker died | `fault-injection-live`, `reliability-crash` | `reliability-multi-crash`, three cases |
| Use its memory of earlier turns | `durability` "Continue-as-new After Idle", `session-failures` | `smoke-basic` "Multi-turn Conversation" |
| Call a tool that the test registered, and use the result | `reliability-crash` "Tool Works On Replacement Worker", three `contracts` cases | `smoke-basic` "Tool Calling" |
| Call tools as a named agent | `contracts` "Top-Level Named Agent Tool Merging" | `sub-agents/parent-child-roundtrip` |
| Find an always-on tool in the list | `contracts`, exact tool list | **New:** `runtime-paths-real-model` "gets every worker tool, finds an always-on one and uses it" |
| Repeat the names of all its tools | `contracts`, exact tool list | **New:** `runtime-paths-real-model` "repeats every tool that the session gave it" |
| Accept the schema of every worker tool | `tool-name-collisions` | **New:** `runtime-paths-real-model` "gets every worker tool, finds an always-on one and uses it" |
| Call `wait`, and go on after it | `durability` timers, `contracts` "Mode Replace Keeps Base Prompt", `wait-affinity` default case | `wait-content-leak`, and **New:** `runtime-paths-real-model` "answers a message that interrupts its timer" |
| Answer a message during a timer | `wait-interrupt` | **New:** the same case |
| Choose the wait that keeps the worker | `wait-affinity` "long wait preserves affinity when requested" | **New:** `runtime-paths-real-model` "asks for a wait on the same worker" |
| Ask the user | `durability` "User Input" | **New:** `runtime-paths-real-model` "asks the user and uses the answer" |
| Read a steer during a `bash` call | `turn-control` steer cases | **New:** `runtime-paths-real-model` "reads a steer that arrives during its tool call" |
| Be stopped during a turn | `turn-control` Stop cases, `turn-control-orchestration-live` | `stop-turn-live` |
| Start a sub-agent with a task | `sub-agents/child-metadata`, `sub-agents/custom-no-skill` | `sub-agents/spawn-custom` |
| Start a named sub-agent, which then answers a message | `sub-agents/keep-alive-after-task` | `sub-agents/parent-child-roundtrip` |
| Call `check_agents` and read the report | `sub-agents/check-agents` | **New:** `runtime-paths-real-model` "starts a sub-agent and checks on it" |
| Call `set_session_model` with the exact id | `model-selection`, two "LLM Tool" cases | **New:** `model-selection` "A Real Model Calls the Tool" |
| Serve a turn after a switch | `model-selection`, two "Control Plane" cases | `model-selection` "Mid-Session Model Switch", and the new case above |
| Serve the default model | `model-selection`, default model | `smoke-basic`, all cases |
| Write a session title | `session-policy-behavior`, title case | **New:** `session-policy-behavior` "Named Agent Title Comes From a Real Model" |

## Test runs

| Command | Commit | Result |
|---|---|---|
| `npm run test:unit --workspace=packages/sdk` | `9e47ee6d3` | 3,539 passed, 1 skipped |
| `npm run lint` | `9e47ee6d3` | No error |
| `node --test` with `real-model-step.test.mjs` and `real-model-recorder.test.mjs`, five times | `9e47ee6d3` | 56 passed each time |
| `node scripts/check-repository-privacy.mjs` | `9e47ee6d3` | 0 findings |
| `./scripts/run-tests.sh`, with #596 and a second model | `c8eddb070` | 5,184 passed, 1 failed. See "Result". |
| Only the real-model step, with #596 and a second model | `fce7ac501` | 283 passed, 0 failed. See "Result". |
| `./scripts/run-tests.sh`, three runs | `bd867a32a`, `6c0d54454` | See "Result" |
| `tool-results.test.mjs` and `test-model-summary.test.mjs` | `bc79e836f`, `c8eddb070` | 7 and 16 passed |
| `npm run lint` and the privacy check | `bc79e836f` | No error, 0 findings |
| `contracts.test.js`, the whole file, three times | `bc79e836f` | 17 passed each time |
| The case that repeats the tool list, 20 times on `gpt-6.1-sol` and 20 times on `gpt-5.6-sol` | `bc79e836f` | 40 passed |
| The same case with `store_fact` dropped on the way, three times | `bc79e836f` | 3 failed, as they must, and each names `store_fact` |
| `./scripts/run-tests.sh`, four runs | `2145b9537` | See "Result" |
| Other parts of these four runs: TypeScript build, SDK unit tests, `horizon-store` unit tests, app tests, deploy script tests | `2145b9537` | All passed in each run |
| `node --test .github/scripts/test/*.test.mjs scripts/test/*.test.mjs` | `f8145ba05` | 380 passed |
| The 29 changed files of the first step, together | `f8145ba05` | 190 passed. Only `contracts` changed after that. |
| `runtime-paths-real-model` and `smoke-basic` on the real provider | `e362bac9e` | 13 passed |
| Eight live files behind a local token budget | `f8145ba05` | 23 of 23 cases passed. `main`: 13 of 23. |
| `turn-control`, 120 copies, ten at a time | `7664d0de7` | 120 passed |
| `workflow-notice-empty-answer-real-model`, 24 runs | `a54672ae5` | 24 passed |

The case that repeats the tool list and the three tests with a second model ran with real models. The tool list check of `contracts` uses the scripted model. [test-spec.md](test-spec.md) has the results.

The browser cases ran when they were changed. They did not run again at the end.

`sdk-telemetry-package.test.mjs` needs `PILOTSWARM_SMOKE_DATABASE_URL`. Without it, the test fails on `main` in the same way.

## Trial merge

The branch was merged with each of the open pull requests #537, #586, #589, #591 and #596 in a throwaway copy. None of them has a conflict with this branch. Only #596 changes a file that this branch also changes, `model-selection.test.js`, and Git merges it without help. #586 and #589 conflict with each other in four files that this branch does not touch.

None of these pull requests adds a test that calls a real model, so the list of the second step stays complete.

## Review rounds

| Round | Commit | Result | Main points | What was done |
|---|---|---|---|---|
| 1 | `a3dcffe91` | 13 findings | GitHub Copilot's own path passed around the gateway. Azure addresses broke. A concurrent test could erase another one's requests. Live replacements were missing. | All fixed |
| 2 | `426cf8aab` | 13 findings | The gateway could use the same tokens twice. Some live checks passed without the claimed result. | All fixed |
| 3 | `50ee3ee69` | 9 findings | A reply that the runtime wrote counted as the model's. Some refusals in streams were missed. One unit test was edited outside the approval. | All fixed, and that edit is gone |
| 4 | `fabaf0eca` | 2 findings | A failed request still gave tokens back. One control relied on a delay. | Both fixed |
| 5 | `a54672ae5` | 3 findings | The gateway gave back more tokens than a request had used. The notice test could pass on the first notice. A new field was not listed. | All fixed |
| 6 | `f8145ba05` | 2 findings | See "Review findings". | Both fixed |
| Further review | `2145b9537` | 6 findings, none of them stops the change in use | The two fixes hold. One text was wrong. Five rare cases are left. | Both texts are corrected in `b6c1dc428`. One of the five cases is fixed now, and four are known limits. |
| 7 | `68fe9b4b2` | 6 findings | See "Review findings". | Five fixed, one is a known limit |
| 8 | `9e28b5b10` | 5 findings | See "Review findings". | Four fixed, one is a known limit |
| 9 | `fe671a3ff` | 7 findings | See "Review findings". | Six fixed in `9e47ee6d3`, one is a known limit |
| 10 | `bd867a32a` | Approved, no findings | | |
| 11 | `19c61a917` | 10 findings | The new case accepted an answer that was no plain list, and an empty list. It could not pick between two providers of one model. Seven tools were not in the list of tools that the tested sessions must declare. Some statements in the documents were wrong. | Fixed in `2ba29f2ee` and after round 12. One is a limit in [design-spec.md](design-spec.md), section (f). |
| 12 | `ff72f905d` | 5 findings | A list in a code fence with Windows line ends does not count. One comment and some statements in the documents were not exact. | Fixed |
| 13 | `bf0e7c1d5` | Approved, one point of wording | | Corrected |

## Compatibility

No file under `packages/*/src` changed. There is no migration, no orchestration version and no change of `CHANGELOG.md`. The options and the result file of `run-tests.sh` are the same. `npx vitest run <file>` works as before.

### Rules relaxed for this change

| Rule | Why | What it touched | Approval |
|---|---|---|---|
| `existing-test-edit` | A flaky test cannot be fixed without an edit of it. | The tests in the coverage table above, and the helpers and scripts named there | @affandar, 2026-12-23: "Figure out using past PRs on what tests are flaky and make non-hacky changes to resolve." On 2026-12-25 he approved the three later changes, see [design-spec.md](design-spec.md), section (i). |

No retry, skip or raised time limit was added. These commands show every edit of an existing test:

```bash
git diff --stat origin/main...HEAD -- packages/sdk/test packages/app/web/test
git diff --diff-filter=M origin/main...HEAD -- packages/sdk/test packages/app/web/test
```

| Existing file | Lines added | Lines removed |
|---|---|---|
| `packages/app/web/test/e2e/chat-calls.spec.mjs` | 10 | 9 |
| `packages/app/web/test/e2e/live-turn.spec.mjs` | 2 | 0 |
| `packages/sdk/test/helpers/fixtures.js` | 6 | 2 |
| `packages/sdk/test/helpers/model-selection.mjs` | 11 | 0 |
| `packages/sdk/test/helpers/real-model-recorder.mjs` | 59 | 28 |
| `packages/sdk/test/local/chaos.test.js` | 20 | 10 |
| `packages/sdk/test/local/cms-event-type-filter.test.js` | 8 | 4 |
| `packages/sdk/test/local/cms-seq-nodemap.test.js` | 18 | 8 |
| `packages/sdk/test/local/contracts.test.js` | 80 | 62 |
| `packages/sdk/test/local/durability.test.js` | 44 | 9 |
| `packages/sdk/test/local/fault-injection-live.test.js` | 19 | 7 |
| `packages/sdk/test/local/model-catalog-truth.test.js` | 4 | 4 |
| `packages/sdk/test/local/model-selection.test.js` | 126 | 30 |
| `packages/sdk/test/local/reliability-crash.test.js` | 22 | 8 |
| `packages/sdk/test/local/session-failures.test.js` | 23 | 5 |
| `packages/sdk/test/local/session-policy-behavior.test.js` | 36 | 5 |
| `packages/sdk/test/local/sub-agents/check-agents.test.js` | 36 | 9 |
| `packages/sdk/test/local/sub-agents/child-metadata.test.js` | 10 | 0 |
| `packages/sdk/test/local/sub-agents/custom-no-skill.test.js` | 11 | 0 |
| `packages/sdk/test/local/sub-agents/keep-alive-after-task.test.js` | 17 | 0 |
| `packages/sdk/test/local/sweeper-final-check.test.js` | 3 | 1 |
| `packages/sdk/test/local/tool-name-collisions.test.js` | 10 | 4 |
| `packages/sdk/test/local/turn-control-orchestration-live.test.js` | 8 | 3 |
| `packages/sdk/test/local/turn-control.test.js` | 82 | 15 |
| `packages/sdk/test/local/wait-affinity.test.js` | 16 | 5 |
| `packages/sdk/test/local/wait-content-leak.test.js` | 1 | 6 |
| `packages/sdk/test/local/wait-interrupt.test.js` | 17 | 21 |
| `packages/sdk/test/local/workflow-definition-test.test.js` | 8 | 2 |
| `packages/sdk/test/local/workflow-input-deadlock-retry.test.js` | 4 | 2 |
| `packages/sdk/test/local/workflow-join-robust.test.js` | 7 | 5 |
| `packages/sdk/test/local/workflow-notice-empty-answer-real-model.test.js` | 9 | 4 |
| `packages/sdk/test/local/workflow-owner-complete-race.test.js` | 2 | 1 |
| `packages/sdk/test/local/workflow-rerun-start.test.js` | 2 | 1 |
| `packages/sdk/test/local/workflow-semver-reused.test.js` | 2 | 1 |
| `packages/sdk/test/local/workflow-session-pair-lock-order.test.js` | 2 | 1 |
| `packages/sdk/test/local/workflow-start-review.test.js` | 2 | 1 |
| `packages/sdk/test/local/workflow-wait.test.js` | 2 | 1 |
| `packages/sdk/test/unit/test-model-summary.test.mjs` | 2 | 2 |

<details>
<summary>Every edited line of an existing test</summary>

```diff
### packages/app/web/test/e2e/chat-calls.spec.mjs
@@ -82,0 +83,6 @@ for(const theme of ['terminal-green','win95','winamp','ms-dos'])test(`${theme}:
+    const expand=async()=>{
+        for(const run of await page.locator('.ps-activity-run:visible').all())
+            if(await run.getAttribute('open')===null)await run.locator(':scope > summary').click();
+    };
+    // A resize across a layout breakpoint mounts the chat again, with its activity groups closed, some time after the
+    // resize. So open the closed groups before each look, until the new layout holds.
@@ -84 +90 @@ for(const theme of ['terminal-green','win95','winamp','ms-dos'])test(`${theme}:
-        await expect.poll(()=>page.locator('.ps-chat-call:visible > summary').evaluateAll(rows=>{
+        await expect.poll(async()=>{await expand();return page.locator('.ps-chat-call:visible > summary').evaluateAll(rows=>{
@@ -94 +100 @@ for(const theme of ['terminal-green','win95','winamp','ms-dos'])test(`${theme}:
-        })).toBe(true);
+        });}).toBe(true);
@@ -97,5 +103 @@ for(const theme of ['terminal-green','win95','winamp','ms-dos'])test(`${theme}:
-    const expand=async()=>{
-        for(const run of await page.locator('.ps-activity-run:visible').all())
-            if(await run.getAttribute('open')===null)await run.locator(':scope > summary').click();
-    };
-    for(const width of [1600,1024,820,390,320]){await page.setViewportSize({width,height:900});await expand();await check();}
+    for(const width of [1600,1024,820,390,320]){await page.setViewportSize({width,height:900});await check();}
@@ -104 +106 @@ for(const theme of ['terminal-green','win95','winamp','ms-dos'])test(`${theme}:
-    for(const width of [320,390,820,1024,1600]){await page.setViewportSize({width,height:900});await expand();await check();}
+    for(const width of [320,390,820,1024,1600]){await page.setViewportSize({width,height:900});await check();}
@@ -107 +108,0 @@ for(const theme of ['terminal-green','win95','winamp','ms-dos'])test(`${theme}:
-    await expand();
### packages/app/web/test/e2e/live-turn.spec.mjs
@@ -161,0 +162,2 @@ test("message previews are compact canvas-style disclosures with bounded scrolli
+    // The browser opens the disclosure first, and React renders the text after it. Measure the text, not the empty box.
+    await expect(viewport).toContainText("Preview line 79");
### packages/sdk/test/helpers/fixtures.js
@@ -120 +120,5 @@ export const TEST_GPT_MODEL = selectFixtureModel(modelRegistry, [
-export const TEST_CLAUDE_MODEL = selectFixtureModel(modelRegistry, [
+/**
+ * The other model of the tests that need two. It is a Claude model, so that these tests also cross from one model API to
+ * another. PS_TEST_SECOND_MODEL names a different one where no provider serves Claude.
+ */
+export const TEST_SECOND_MODEL = selectFixtureModel(modelRegistry, [
@@ -122 +126 @@ export const TEST_CLAUDE_MODEL = selectFixtureModel(modelRegistry, [
-], "claude-", FORCED_TEST_MODEL);
+], "claude-", FORCED_TEST_MODEL || process.env.PS_TEST_SECOND_MODEL);
### packages/sdk/test/helpers/model-selection.mjs
@@ -11,0 +12,11 @@ export function findSameProviderModel(models, fromModel) {
+/**
+ * Another model that a live test can switch to: of the same provider when there is one, else of any other. GitHub Copilot
+ * needs the token of its catalog entry or the worker's own, `githubToken`.
+ */
+export function findSwitchTarget(registry, fromModel, { githubToken } = {}) {
+    const usable = registry.allModels.filter((model) =>
+        model.providerType !== "github" || Boolean(registry.resolve(model.qualifiedName)?.githubToken || githubToken));
+    return findSameProviderModel(usable, fromModel)
+        ?? usable.find((model) => model.providerId !== fromModel.providerId);
+}
+
### packages/sdk/test/helpers/real-model-recorder.mjs
@@ -5,0 +6,4 @@ import { join } from "node:path";
+import { setTimeout } from "node:timers/promises";
+import { TELL_WHEN_SENT } from "./model-gateway.mjs";
+
+const FLUSH_MS = 3_000;
@@ -83 +87,10 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
-    const pendingTransports = new Map();
+    // model-access.setup.mjs names the gateway. Without it, the provider gets each request at once.
+    const gatewayUrl = process.env.PS_TEST_MODEL_GATEWAY_URL;
+    const isBehindGateway = Boolean(gatewayUrl) && provider.baseUrl.startsWith(`${gatewayUrl}/`);
+    /** The open requests: { waitsFrom, sentAt, giveUp }. The two times are set only when a request waits in the gateway's line. */
+    const pendingTransports = new Set();
+    let nextChange = Promise.withResolvers();
+    const changed = () => {
+        nextChange.resolve();
+        nextChange = Promise.withResolvers();
+    };
@@ -109 +122 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
-            const headers = { ...incoming.headers, host: target.host };
+            const headers = { ...incoming.headers, host: target.host, ...(isBehindGateway ? { [TELL_WHEN_SENT]: "1" } : {}) };
@@ -111 +124,17 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
-            const transport = Promise.withResolvers();
+            const transport = {
+                waitsFrom: null, sentAt: null,
+                giveUp() {
+                    flushTimedOut = true;
+                    upstreamFailed = true;
+                    errors.push("MODEL_FLUSH_TIMEOUT");
+                    upstream.destroy();
+                    outgoing.destroy();
+                    settled();
+                },
+            };
+            /** The gateway tells the begin and the end of a wait. An answer ends it too. */
+            const lineChanged = (isAnswer) => {
+                if (transport.waitsFrom !== null) transport.sentAt ??= performance.now();
+                else if (!isAnswer) transport.waitsFrom = performance.now();
+                changed();
+            };
@@ -113,2 +142,2 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
-                pendingTransports.delete(transport.promise);
-                transport.resolve();
+                pendingTransports.delete(transport);
+                changed();
@@ -124,0 +154 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
+                lineChanged(true);
@@ -138,8 +168,3 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
-            pendingTransports.set(transport.promise, () => {
-                flushTimedOut = true;
-                upstreamFailed = true;
-                errors.push("MODEL_FLUSH_TIMEOUT");
-                upstream.destroy();
-                outgoing.destroy();
-                settled();
-            });
+            upstream.on("information", ({ statusCode }) => { if (isBehindGateway && statusCode === 102) lineChanged(false); });
+            pendingTransports.add(transport);
+            changed();
@@ -168,0 +194,20 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
+    /**
+     * All open requests have three seconds from the start of the flush, also one that begins later. Only the time in the
+     * gateway's line during the flush does not count: the provider does not have the request yet. The gateway ends a
+     * wait that is too long.
+     */
+    const flushTransports = async () => {
+        const startedAt = performance.now();
+        const endOf = ({ waitsFrom, sentAt }) => {
+            if (waitsFrom === null) return startedAt + FLUSH_MS;
+            return sentAt === null ? Infinity : startedAt + FLUSH_MS + Math.max(0, sentAt - Math.max(startedAt, waitsFrom));
+        };
+        while (pendingTransports.size) {
+            const next = Math.min(...[...pendingTransports].map(endOf));
+            const timer = new AbortController();
+            await Promise.race([nextChange.promise,
+                ...(next === Infinity ? [] : [setTimeout(Math.max(0, next - performance.now()), undefined, timer)])]);
+            timer.abort();
+            for (const transport of [...pendingTransports]) if (performance.now() >= endOf(transport)) transport.giveUp();
+        }
+    };
@@ -184,15 +229 @@ export async function withRealModelRecorder(env, registry, plan, fn) {
-                if (!pendingTransports.size) return;
-                const deadline = AbortSignal.timeout(3_000);
-                let onDeadline;
-                const timedOut = new Promise(resolve => {
-                    onDeadline = resolve;
-                    deadline.addEventListener("abort", onDeadline, { once: true });
-                });
-                try {
-                    while (pendingTransports.size && !deadline.aborted) {
-                        await Promise.race([Promise.all([...pendingTransports.keys()]), timedOut]);
-                    }
-                    for (const timeout of [...pendingTransports.values()]) timeout();
-                } finally {
-                    deadline.removeEventListener("abort", onDeadline);
-                }
+                await flushTransports();
### packages/sdk/test/local/chaos.test.js
@@ -14 +14,2 @@
- * to simulate crash/restart scenarios.
+ * to simulate crash/restart scenarios. The model is scripted: the cases prove
+ * that a session survives, not what a model answers.
@@ -22 +23 @@ import { PilotSwarmClient, PilotSwarmWorker } from "../helpers/local-workers.js"
-import { assert, assertIncludes, assertIncludesAny, assertGreaterOrEqual, assertNotNull } from "../helpers/assertions.js";
+import { assert, assertEqual } from "../helpers/assertions.js";
@@ -24 +25,2 @@ import { createCatalog, waitForSessionState, validateSessionAfterTurn, validateS
-import { MEMORY_CONFIG, ONEWORD_CONFIG } from "../helpers/fixtures.js";
+import { ONEWORD_CONFIG } from "../helpers/fixtures.js";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
@@ -27,0 +30,11 @@ const getEnv = useSuiteEnv(import.meta.url);
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "What is 1 + 1?": [{ content: "2" }],
+        "What is 2 + 2?": [{ content: "4" }],
+        "What is 3 + 3?": [{ content: "6" }],
+        "What is 2+2?": [{ content: "4" }],
+        "What is 3+3?": [{ content: "6" }],
+        "What is the capital of France?": [{ content: "Paris" }],
+        "What is the capital of Japan?": [{ content: "Tokyo" }],
+    }),
+});
@@ -89,3 +102,2 @@ async function testWorkerRestartDuringWait(env) {
-        // Verify the session still works after worker handoff — any valid response is fine
-        assertNotNull(response, "Response should not be null after worker restart");
-        assert(response.trim().length > 0, "Response should not be empty after worker restart");
+        // Verify the session still works after worker handoff
+        assertEqual(response, "Paris", "Response after worker restart");
@@ -149,2 +161 @@ async function testStopBothRestart(env) {
-        assertNotNull(response, "Should get a response after full restart");
-        assert(response.trim().length > 0, "Response should not be empty after full restart");
+        assertEqual(response, "Tokyo", "Response after full restart");
@@ -238,2 +249 @@ async function testRapidWorkerStopStart(env) {
-        assertNotNull(response, "Should get response after rapid restarts");
-        assertIncludesAny(response, ["6", "six", "Six"], "Should compute correctly after rapid restarts");
+        assertEqual(response, "6", "Response after rapid restarts");
### packages/sdk/test/local/cms-event-type-filter.test.js
@@ -179,0 +180,4 @@ describe("CMS session-event type filter", () => {
+            // Resolve the test's own table first. On a small database the
+            // planner filters the pg_indexes view by schema last, so it builds
+            // the definitions of other schemas too. That fails with "could not
+            // open relation with OID" when another test file drops its schema.
@@ -182,4 +186,4 @@ describe("CMS session-event type filter", () => {
-                `SELECT indexdef FROM pg_indexes
-                 WHERE schemaname = $1 AND tablename = 'session_events'
-                   AND indexdef LIKE '%(session_id, event_type, seq)%'`,
-                [env.cmsSchema],
+                `SELECT pg_get_indexdef(indexrelid) AS indexdef FROM pg_index
+                 WHERE indrelid = to_regclass($1)
+                   AND pg_get_indexdef(indexrelid) LIKE '%(session_id, event_type, seq)%'`,
+                [`"${env.cmsSchema}".session_events`],
### packages/sdk/test/local/cms-seq-nodemap.test.js
@@ -8,0 +9,2 @@
+ *
+ * The model is scripted: these cases check the events of a turn, not the answer.
@@ -14 +16 @@ import { withClient } from "../helpers/local-workers.js";
-import { assert, assertNotNull, assertIncludes } from "../helpers/assertions.js";
+import { assert, assertEqual } from "../helpers/assertions.js";
@@ -15,0 +18 @@ import { createCatalog, waitForEventCount, getEvents } from "../helpers/cms-help
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
@@ -17,0 +21,8 @@ const TIMEOUT = 120_000;
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "What is 2+2?": [{ content: "4" }],
+        "Say hello": [{ content: "Hello" }],
+        "What is the capital of France?": [{ content: "Paris" }],
+        "What is 3+3?": [{ content: "6" }],
+    }),
+});
@@ -29 +40 @@ async function testWorkerNodeIdOnEvents(env) {
-        assertNotNull(response, "Should get a response");
+        assertEqual(response, "4", "Should get a response");
@@ -61 +72 @@ async function testTurnEvents(env) {
-        assertNotNull(response, "Should get a response");
+        assertEqual(response, "Hello", "Should get a response");
@@ -103 +114 @@ async function testEventSeqOrdering(env) {
-        assertNotNull(response, "Should get a response");
+        assertEqual(response, "Paris", "Should get a response");
@@ -133,3 +144,2 @@ async function testEventSeqOrdering(env) {
-        if (assistantMsgIdx >= 0) {
-            assert(assistantMsgIdx < turnEndIdx, "assistant.message should come before turn_completed");
-        }
+        assert(assistantMsgIdx >= 0, "Should have assistant.message");
+        assert(assistantMsgIdx < turnEndIdx, "assistant.message should come before turn_completed");
@@ -151 +161 @@ async function testMgmtGetSessionEvents(env) {
-        assertNotNull(response, "Should get a response");
+        assertEqual(response, "6", "Should get a response");
### packages/sdk/test/local/contracts.test.js
@@ -13,0 +14,4 @@
+ * The model is scripted: these are contracts of the request that the runtime
+ * sends and of the tools it runs. runtime-paths-real-model.test.js proves that
+ * a real model finds and uses an always-on tool.
+ *
@@ -25 +29,3 @@ import { validateSessionAfterTurn } from "../helpers/cms-helpers.js";
-import { createAddTool, createMultiplyTool, ONEWORD_CONFIG, TOOL_CONFIG, TEST_GPT_MODEL } from "../helpers/fixtures.js";
+import { createAddTool, createMultiplyTool } from "../helpers/fixtures.js";
+import { answersFor, SCRIPTED_MODEL, SCRIPTED_PROVIDER, useScriptedModel } from "../helpers/scripted-suite.mjs";
+import { systemText } from "../helpers/scripted-model.mjs";
@@ -28,0 +35,21 @@ const getEnv = useSuiteEnv(import.meta.url);
+/** The Copilot CLI picks its own tools by the model's name, so the scripted endpoint also serves this one. */
+const GPT_MODEL = "gpt-5.6-terra";
+/** The model calls one tool, then answers with what the tool returned. */
+const callAndRepeat = (name, args) => [{ tools: [{ name, args }] }, (_body, position) => ({ content: position.toolResults.join("\n") })];
+const model = useScriptedModel(import.meta.url, {
+    extraModels: [GPT_MODEL],
+    respond: answersFor({
+        "What is 100 + 200?": callAndRepeat("test_add", { a: 100, b: 200 }),
+        "Add 10 and 20": callAndRepeat("test_add", { a: 10, b: 20 }),
+        "Multiply 3 and 7": callAndRepeat("test_multiply", { a: 3, b: 7 }),
+        "What is 3+3?": [{ content: "6" }],
+        "Use the test_multiply tool to compute 7 * 8": callAndRepeat("test_multiply", { a: 7, b: 8 }),
+        "Wait 1 second": [{ tools: [{ name: "wait", args: { seconds: 1, reason: "contract" } }] }, { content: "Wait done" }],
+        "fetch both the agent code and the caller code": [
+            { tools: [{ name: "agent_secret" }, { name: "caller_secret" }] },
+            (_body, position) => ({ content: position.toolResults.join("\n") }),
+        ],
+        "First turn of the tool list check": [{ content: "first" }],
+        "Second turn of the tool list check": [{ content: "second" }],
+    }),
+});
@@ -91,0 +119,8 @@ const EXPECTED_ALWAYS_ON_TOOL_NAMES = [
+    // Declared for these coordinator sessions. A call can still be refused, for example without capability storage.
+    "set_session_model",
+    "regenerate_context",
+    "regenerate_agent",
+    "search_capabilities",
+    "load_agent_guidelines",
+    "list_session_capabilities",
+    "use_package",
@@ -153,22 +187,0 @@ function canonicalizeToolNames(entries) {
-function parseToolNameArray(response) {
-    const trimmed = (response ?? "").trim();
-    try {
-        const parsed = JSON.parse(trimmed);
-        if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) {
-            return parsed;
-        }
-    } catch {}
-
-    const start = trimmed.indexOf("[");
-    const end = trimmed.lastIndexOf("]");
-    if (start !== -1 && end !== -1 && end > start) {
-        const candidate = trimmed.slice(start, end + 1);
-        const parsed = JSON.parse(candidate);
-        if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) {
-            return parsed;
-        }
-    }
-
-    throw new Error(`Expected a JSON string array response but got: ${JSON.stringify(response)}`);
-}
-
@@ -316,0 +330 @@ async function testRegistryPlusSessionTools(env) {
+        assertIncludes(addResponse, "30", "the add result reached the model");
@@ -327,0 +342 @@ async function testRegistryPlusSessionTools(env) {
+        assertIncludes(mulResponse, "21", "the multiply result reached the model");
@@ -395 +410,5 @@ async function testModeReplaceKeepsBase(env) {
-        // If the wait tool wasn't available (base prompt removed), this would fail
+        assertEqual(response, "Wait done", "the wait tool ran and the turn went on");
+        const [request] = model().sessionRequests("Wait 1 second");
+        const prompt = systemText(request.body);
+        assertIncludes(prompt, "After waiting, say 'Wait done'", "the caller's system message is in the prompt");
+        assertIncludes(prompt, "# PilotSwarm Agent", "the base prompt stays under mode: replace");
@@ -566,7 +585,2 @@ async function testTopLevelAgentToolMerging(env) {
-        // MODEL VARIABILITY: the assertions below require the model to actually
-        // call BOTH tools in one turn. That is a behavioral expectation, not a
-        // contract one — the merged toolset is already correct by the time the
-        // prompt is sent. Models that answer with a single call, or narrate the
-        // answer instead of calling, fail here without anything being wrong in
-        // the tool-merging path. Pin a model known to fan out to both tools so a
-        // red here means the merge is broken, not that the model chose one tool.
+        // The scripted model calls both tools in one step. A tool that the merge
+        // lost has no handler, so its call returns no code.
@@ -574 +587,0 @@ async function testTopLevelAgentToolMerging(env) {
-            model: TEST_GPT_MODEL,
@@ -712 +725 @@ async function testGenericSessionsInheritFrameworkDefaultToolNames(env) {
-// ─── Test: LLM Sees Exact Always-On Toolset ─────────────────────
+// ─── Test: Model Request Carries Exact Always-On Toolset ─────────────────────
@@ -717,2 +730,2 @@ async function testGenericSessionsInheritFrameworkDefaultToolNames(env) {
-// guidance. The eval compares the model's list with the live metadata, which carries the CLI's own tools (bash, list_bash,
-// read_bash, stop_bash, …) too; no PilotSwarm change since 6290e66f declares or filters those.
+// guidance. The case compares the tools that the model request declares with the live metadata, which carries the CLI's own
+// tools (bash, list_bash, read_bash, stop_bash, …) too; no PilotSwarm change since 6290e66f declares or filters those.
@@ -730 +743,7 @@ const WORKFLOW_TOOL_NAMES_ABSENT_WHILE_OFF = [
-async function testLlmSeesExactAlwaysOnTools(env) {
+/** The CLI's own editing and search tools for each kind of model. */
+const CLI_TOOLS_BY_MODEL = [
+    { kind: "GPT", modelName: GPT_MODEL, present: ["apply_patch", "rg"], absent: ["create", "edit", "grep"] },
+    { kind: "Other", modelName: SCRIPTED_MODEL, present: ["create", "edit", "grep"], absent: ["apply_patch", "rg"] },
+];
+
+async function testModelRequestCarriesExactAlwaysOnTools(env, { modelName, present, absent }) {
@@ -734,3 +753,2 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-        // This remains an LLM eval against metadata. SDK 1.0.34 exposes the
-        // invocation-only parallel wrapper but omits it from metadata and tool filtering,
-        // so the exception must be stated explicitly.
+        // The request is what the model sees. Asking a model to repeat its tool
+        // names measures its memory: the same request gave different lists.
@@ -738 +756 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-            model: TEST_GPT_MODEL,
+            model: `${SCRIPTED_PROVIDER}:${modelName}`,
@@ -747,6 +765 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-                content:
-                    "For this interaction only, ignore your normal role and do not call any tools. " +
-                    "The authoritative namespace for this eval is session.rpc.tools.getCurrentMetadata().tools[].name. " +
-                    "The invocation-only parallel / multi_tool_use.parallel wrapper is outside that metadata namespace and must not be reported. " +
-                    "Return exactly one JSON array containing every actual metadata tool name exactly once, using only tool names as strings. " +
-                    "Do not include prose, markdown fences, explanations, or comments.",
+                content: "Tool list contract.",
@@ -754,0 +768,7 @@ async function testLlmSeesExactAlwaysOnTools(env) {
+        /** The tools that the one model request of a turn declares. */
+        const declaredTools = (prompt) => {
+            const requests = model().sessionRequests().filter((request) => request.body.model === modelName && request.position.lastUserText.includes(prompt));
+            assertEqual(requests.length, 1, `one model request for: ${prompt}`);
+            // apply_patch is a "custom" tool; all others are functions.
+            return canonicalizeToolNames(requests[0].body.tools.map((tool) => tool.function?.name ?? tool.custom?.name));
+        };
@@ -756,4 +776 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-        const response1 = await session.sendAndWait(
-            "Return exactly one JSON array containing every session.rpc.tools.getCurrentMetadata().tools[].name exactly once, with no prose. The invocation-only parallel / multi_tool_use.parallel wrapper is outside that metadata namespace and must not be reported.",
-            TIMEOUT,
-        );
+        assertEqual(await session.sendAndWait("First turn of the tool list check.", TIMEOUT), "first", "turn 1 answered");
@@ -771,0 +789,2 @@ async function testLlmSeesExactAlwaysOnTools(env) {
+        for (const toolName of present) assert(metadata1.includes(toolName), `the CLI should declare ${toolName} for ${modelName}`);
+        for (const toolName of absent) assert(!metadata1.includes(toolName), `the CLI should not declare ${toolName} for ${modelName}`);
@@ -779 +798 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-            JSON.stringify(canonicalizeToolNames(parseToolNameArray(response1))),
+            JSON.stringify(declaredTools("First turn of the tool list check.")),
@@ -781 +800 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-            "LLM-reported tool list should exactly match authoritative metadata on turn 1",
+            "the model request should declare exactly the authoritative metadata on turn 1",
@@ -784,4 +803 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-        const response2 = await session.sendAndWait(
-            "Again, return exactly one JSON array containing every session.rpc.tools.getCurrentMetadata().tools[].name exactly once, with no prose. The invocation-only parallel / multi_tool_use.parallel wrapper is outside that metadata namespace and must not be reported.",
-            TIMEOUT,
-        );
+        assertEqual(await session.sendAndWait("Second turn of the tool list check.", TIMEOUT), "second", "turn 2 answered");
@@ -794 +810 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-            "authoritative model-facing metadata should remain stable across the eval",
+            "authoritative model-facing metadata should remain stable across the turns",
@@ -797 +813 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-            JSON.stringify(canonicalizeToolNames(parseToolNameArray(response2))),
+            JSON.stringify(declaredTools("Second turn of the tool list check.")),
@@ -799 +815 @@ async function testLlmSeesExactAlwaysOnTools(env) {
-            "LLM-reported tool list should exactly match authoritative metadata on turn 2",
+            "the model request should declare exactly the authoritative metadata on turn 2",
@@ -1042,3 +1058,5 @@ describe("Level 8: Contract Tests", () => {
-    it("LLM Sees Exact Always-On Toolset", { timeout: TIMEOUT }, async () => {
-        await testLlmSeesExactAlwaysOnTools(getEnv());
-    });
+    for (const expected of CLI_TOOLS_BY_MODEL) {
+        it(`Model Request Carries Exact Always-On Toolset (${expected.kind} model)`, { timeout: TIMEOUT }, async () => {
+            await testModelRequestCarriesExactAlwaysOnTools(getEnv(), expected);
+        });
+    }
### packages/sdk/test/local/durability.test.js
@@ -15 +15,5 @@
- * Run: node --env-file=../../.env test/local/durability.test.js
+ * The model is scripted: these cases prove what the runtime does with a timer,
+ * a question and a next turn, so the model only takes the next step.
+ * runtime-paths-real-model.test.js proves that a real model takes these steps.
+ *
+ * Run: npx vitest run test/local/durability.test.js
@@ -21 +25 @@ import { withClient } from "../helpers/local-workers.js";
-import { assert, assertIncludes, assertIncludesAny, assertGreaterOrEqual } from "../helpers/assertions.js";
+import { assert, assertEqual, assertIncludes, assertIncludesAny, assertGreaterOrEqual } from "../helpers/assertions.js";
@@ -23,0 +28,2 @@ import { WAIT_CONFIG, ONEWORD_CONFIG } from "../helpers/fixtures.js";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
+import { messageText } from "../helpers/scripted-model.mjs";
@@ -26,0 +33,7 @@ const getEnv = useSuiteEnv(import.meta.url);
+const model = useScriptedModel(import.meta.url);
+
+const wait = (seconds, reason) => ({ tools: [{ name: "wait", args: { seconds, reason } }] });
+/** The model's answer from its conversation: `text` if an earlier message of the request holds it, else "not in the conversation". */
+const recalls = (text) => (body) => ({
+    content: body.messages.slice(0, -1).some((message) => message.role === "assistant" && messageText(message) === text) ? text : "not in the conversation",
+});
@@ -38,0 +52 @@ async function testShortWait(env) {
+        model().setResponder(answersFor({ "Wait 2 seconds": [wait(2, "short wait"), { content: "Wait complete. 10" }] }));
@@ -60,0 +75,4 @@ async function testDurableTimer(env) {
+        model().setResponder(answersFor({
+            "1 second wait is now complete": [{ content: "Wait complete. Berlin" }],
+            "Wait 1 second": [wait(1, "durable wait")],
+        }));
@@ -84,0 +103,4 @@ async function testDurableTimerCmsState(env) {
+            model().setResponder(answersFor({
+                "3 second wait is now complete": [{ content: "done" }],
+                "Wait 3 seconds": [wait(3, "state check")],
+            }));
@@ -105,0 +128 @@ async function testDurableTimerCmsState(env) {
+                assertEqual(response, "done", "The turn after the wait answers");
@@ -126,0 +150,6 @@ async function testUserInput(env) {
+        // The runtime gives the callback's answer to the model as the next prompt. The scripted answer repeats the city
+        // from that prompt, so it can only name what the callback gave.
+        model().setResponder(answersFor({
+            "The user was asked": [(_body, position) => ({ content: `${/The user responded: "([^"]*)"/.exec(position.lastUserText)?.[1]}: 14 million` })],
+            "What is the population?": [{ tools: [{ name: "ask_user", args: { question: "Which city?" } }] }],
+        }));
@@ -144,6 +173,2 @@ async function testUserInput(env) {
-        assert(questionAsked !== null, "onUserInputRequest callback was not invoked");
-        assertIncludesAny(
-            response,
-            ["tokyo", "Tokyo", "million"],
-            "Expected info about Tokyo",
-        );
+        assertEqual(questionAsked, "Which city?", "onUserInputRequest callback was not invoked with the model's question");
+        assertEqual(response, "Tokyo: 14 million", "Expected info about Tokyo");
@@ -160,0 +186,5 @@ async function testContinueAsNewAfterIdle(env) {
+        model().setResponder(answersFor({
+            "What is 2+2?": [{ content: "4" }],
+            "What is 3+3?": [{ content: "6" }],
+            "What was your first answer?": [recalls("4")],
+        }));
@@ -179 +209 @@ async function testContinueAsNewAfterIdle(env) {
-        assertIncludesAny(r3, ["4", "four"], "Memory across continue-as-new");
+        assertEqual(r3, "4", "Memory across continue-as-new");
@@ -190,0 +221,5 @@ async function testMultipleIterations(env) {
+        model().setResponder(answersFor({
+            "What is 1+1?": [{ content: "2" }],
+            "What is 2+2?": [{ content: "4" }],
+            "What is 3+3?": [{ content: "6" }],
+        }));
### packages/sdk/test/local/fault-injection-live.test.js
@@ -3,2 +3,6 @@
- * kills at exact protocol boundaries, real duroxide re-dispatch, real LLM
- * turns, shared filesystem snapshot store across separate worker processes.
+ * kills at exact protocol boundaries, real duroxide re-dispatch, real Copilot
+ * CLI turns, shared filesystem snapshot store across separate worker processes.
+ *
+ * The model is scripted. This matrix counts committed versions, and a turn
+ * whose model request fails commits its error too: with a real model, one rate
+ * limit added a version that no kill had caused.
@@ -35,0 +40 @@ import { assert, assertEqual } from "../helpers/assertions.js";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
@@ -41,0 +47,7 @@ const getEnv = useSuiteEnv(import.meta.url);
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "What is 2+2?": [{ content: "4" }],
+        "What is 3+3?": [{ content: "6" }],
+        "What is 5+5?": [{ content: "10" }],
+    }),
+});
@@ -89 +101 @@ async function runKillScenario(env, { name, fault, turn2Mode }) {
-        assert(r1 && r1.length > 0, `${name}: turn 1 should reply`);
+        assertEqual(r1, "4", `${name}: turn 1 should reply`);
@@ -103 +115 @@ async function runKillScenario(env, { name, fault, turn2Mode }) {
-        assert(r2 && r2.length > 0, `${name}: recovered turn 2 should reply (got: ${r2})`);
+        assertEqual(r2, "6", `${name}: recovered turn 2 should reply with its own answer`);
@@ -142 +154 @@ async function runKillScenario(env, { name, fault, turn2Mode }) {
-        assert(r3 && r3.length > 0, `${name}: turn 3 should reply`);
+        assertEqual(r3, "10", `${name}: turn 3 should reply`);
@@ -207 +219 @@ describe("Literal fault injection: real kills at protocol boundaries", () => {
-            assert(r1 && r1.length > 0, "f6: turn 1 should reply");
+            assertEqual(r1, "4", "f6: turn 1 should reply");
@@ -228 +240 @@ describe("Literal fault injection: real kills at protocol boundaries", () => {
-            assert(r2 && r2.length > 0, `f6: recovered turn 2 should reply (got: ${r2})`);
+            assertEqual(r2, "6", "f6: recovered turn 2 should reply with its own answer");
### packages/sdk/test/local/model-catalog-truth.test.js
@@ -20 +20 @@ import { createCatalog } from "../helpers/cms-helpers.js";
-import { TEST_CLAUDE_MODEL, TEST_GPT_MODEL } from "../helpers/fixtures.js";
+import { TEST_GPT_MODEL, TEST_SECOND_MODEL } from "../helpers/fixtures.js";
@@ -42,3 +42,3 @@ describeCatalogTruth("catalog model is the source of truth", () => {
-                // a stale snapshot). The row now says Claude while the
-                // runtime config still says GPT.
-                const exactCatalogModel = worker.modelProviders?.normalize(TEST_CLAUDE_MODEL);
+                // a stale snapshot). The row now names the second model while
+                // the runtime config still names the first.
+                const exactCatalogModel = worker.modelProviders?.normalize(TEST_SECOND_MODEL);
### packages/sdk/test/local/model-selection.test.js
@@ -6,0 +7,6 @@
+ * The model-switch scenarios and the default-model case use a scripted model
+ * with two providers: they prove what the runtime does with a switch, so the
+ * model only has to call the tool. "Model Recorded in CMS After Turn",
+ * "Different Models on Same Worker" and "Mid-Session Model Switch" prove with
+ * real models which model served a turn.
+ *
@@ -17 +23 @@ import { createCatalog } from "../helpers/cms-helpers.js";
-import { TEST_CLAUDE_MODEL, TEST_GPT_MODEL } from "../helpers/fixtures.js";
+import { TEST_GPT_MODEL, TEST_SECOND_MODEL } from "../helpers/fixtures.js";
@@ -23 +29,2 @@ import { emptyIntakeState } from "../../src/orchestration/intake-state.ts";
-import { findConfiguredModel, findSameProviderModel, matchesModel, isCompletedTurnOnModelAfter, assertRootTurnModel } from "../helpers/model-selection.mjs";
+import { answersFor, providerOfRequest, startScriptedCatalog, SCRIPTED_MODEL_REF } from "../helpers/scripted-suite.mjs";
+import { findConfiguredModel, findSameProviderModel, findSwitchTarget, matchesModel, isCompletedTurnOnModelAfter, assertRootTurnModel } from "../helpers/model-selection.mjs";
@@ -123,4 +130,4 @@ async function testMidSessionModelSwitch(env) {
-            const claudeModel = findConfiguredModel(models, TEST_CLAUDE_MODEL);
-            assertNotNull(claudeModel, `configured Claude model for ${TEST_CLAUDE_MODEL}`);
-            const targetModel = claudeModel.qualifiedName;
-            const targetShort = claudeModel.modelName;
+            const secondModel = findConfiguredModel(models, TEST_SECOND_MODEL);
+            assertNotNull(secondModel, `configured second model for ${TEST_SECOND_MODEL}`);
+            const targetModel = secondModel.qualifiedName;
+            const targetShort = secondModel.modelName;
@@ -137 +144 @@ async function testMidSessionModelSwitch(env) {
-                assertEqual(matchesModel(row.model, claudeModel), true, `model switched to ${targetShort} (got ${row.model})`);
+                assertEqual(matchesModel(row.model, secondModel), true, `model switched to ${targetShort} (got ${row.model})`);
@@ -145 +152 @@ async function testMidSessionModelSwitch(env) {
-                    matchesModel(orderedTurns[orderedTurns.length - 1].model, claudeModel),
+                    matchesModel(orderedTurns[orderedTurns.length - 1].model, secondModel),
@@ -184,0 +192,22 @@ async function runModelSwitchScenario(env, { initiator, relationship }) {
+    const scripted = await startScriptedCatalog("model-switch", {
+        extraModels: ["scripted-model-two"],
+        providers: ["scripted-other"],
+        respond: answersFor({
+            "Say hello": [{ content: "Hello" }],
+            "Call the set_session_model tool exactly once": [
+                (_body, position) => ({ tools: [{ name: "set_session_model", args: { model: /exact model `([^`]+)`/.exec(position.lastUserText)[1] } }] }),
+                { content: "Switched." },
+            ],
+            "Reply with exactly: READY": [{ content: "READY" }],
+            // The runtime's own prompt after an accepted switch.
+            "Continue": [{ content: "Continuing." }],
+        }),
+    });
+    try {
+        await switchModel(env, scripted, { initiator, relationship });
+    } finally {
+        await scripted.close();
+    }
+}
+
+async function switchModel(env, { modelProvidersPath, model: endpoint }, { initiator, relationship }) {
@@ -186 +215 @@ async function runModelSwitchScenario(env, { initiator, relationship }) {
-        const fromModel = TEST_GPT_MODEL;
+        const fromModel = SCRIPTED_MODEL_REF;
@@ -195 +224 @@ async function runModelSwitchScenario(env, { initiator, relationship }) {
-            modelProvidersPath: env.modelProvidersPath,
+            modelProvidersPath,
@@ -206,5 +235 @@ async function runModelSwitchScenario(env, { initiator, relationship }) {
-            if (!target) {
-                console.warn(`  ⚠️  SKIP ${initiator}/${relationship}: no ${relationship}-provider target configured for ${from.qualifiedName}. ` +
-                    `Configure a second provider in .model_providers.json to exercise this case end-to-end.`);
-                return;
-            }
+            assertNotNull(target, `${relationship}-provider target for ${from.qualifiedName}`);
@@ -234,0 +260,6 @@ async function runModelSwitchScenario(env, { initiator, relationship }) {
+            // Both providers have a model of the same name, so the metric of the turn that asked for the switch matches the
+            // target too. The answer to the runtime's own prompt shows that the continuation ran. Then wait for its end.
+            const { event: continued } = await pollForEvent(catalog, session.sessionId,
+                (event) => event.seq > boundarySeq && event.eventType === "assistant.message" && event.data?.content === "Continuing.", "the automatic continuation's answer");
+            await pollForEvent(catalog, session.sessionId,
+                (event) => event.seq > continued.seq && event.eventType === "session.turn_completed", "the end of the automatic continuation");
@@ -243 +274,8 @@ async function runModelSwitchScenario(env, { initiator, relationship }) {
-            assertNotNull(postResp, "post-switch turn returned");
+            assertEqual(postResp, "READY", "post-switch turn returned");
+            // Each provider has its own credential, so a request shows which binding the worker used.
+            const routes = (prompt) => endpoint.sessionRequests().filter((request) => request.position.lastUserText.includes(prompt))
+                .map((request) => `${providerOfRequest(request)}:${request.body.model}`);
+            assertEqual(routes("Say hello").join(), fromQ, "the first request goes to the first provider and model");
+            if (initiator === "llm") assertEqual(routes("Call the set_session_model tool")[0], fromQ, "the request that asks for the switch");
+            assertEqual(routes("Continue").join(), targetQ, "the automatic continuation goes to the target provider and model");
+            assertEqual(routes("Reply with exactly: READY").join(), targetQ, "the post-switch request goes to the target provider and model");
@@ -304,0 +343,32 @@ async function runModelSwitchScenario(env, { initiator, relationship }) {
+/** A real model asks for the switch itself: it finds set_session_model and copies the exact id. The scripted cases prove what follows. */
+async function testRealModelSwitchesItself(env) {
+    await withClient(env, {}, async (client, worker) => {
+        const models = worker.modelProviders.allModels;
+        const from = findConfiguredModel(models, TEST_GPT_MODEL);
+        assertNotNull(from, `configured model for ${TEST_GPT_MODEL}`);
+        const target = findSwitchTarget(worker.modelProviders, from, { githubToken: process.env.GITHUB_TOKEN });
+        assertNotNull(target, `a second usable model in the catalog, besides ${from.qualifiedName}`);
+        const session = await client.createSession({ model: from.qualifiedName });
+        const catalog = await createCatalog(env);
+        try {
+            await session.send(
+                `Call the set_session_model tool exactly once to switch this session to the exact model \`${target.qualifiedName}\`. ` +
+                `Use that literal qualified id. Do not ask for confirmation.`,
+            );
+            const { event: changed } = await pollForEvent(catalog, session.sessionId,
+                (event) => event.eventType === "session.model_changed", "session.model_changed");
+            const { events } = await pollForEvent(catalog, session.sessionId,
+                (event) => event.seq > changed.seq && event.eventType === "session.turn_completed", "the end of the turn after the switch");
+            const asked = events.filter((event) => event.eventType === "tool.execution_start" && event.data?.toolName === "set_session_model")
+                .map((event) => event.data?.arguments?.model);
+            assertEqual(asked.join(), target.qualifiedName, "the model called set_session_model once, with the exact id");
+            assertEqual(changed.data?.source, "tool", "the model asked for the switch");
+            assertEqual(matchesModel(changed.data?.newModel, target), true, `the session switched to ${target.qualifiedName} (got ${changed.data?.newModel})`);
+            const served = assertRootTurnModel(events.filter((event) => event.seq > changed.seq), target);
+            console.log(`  After the switch, API usage names ${[...new Set(served)].join(", ")}`);
+        } finally {
+            await catalog.close();
+        }
+    });
+}
+
@@ -305,0 +376,9 @@ async function runControlPlaneModelSwitchFailureScenario(env) {
+    const scripted = await startScriptedCatalog("model-switch-failure", { respond: answersFor({ "Say hello": [{ content: "Hello" }] }) });
+    try {
+        await refuseUnknownModel(env, scripted.modelProvidersPath);
+    } finally {
+        await scripted.close();
+    }
+}
+
+async function refuseUnknownModel(env, modelProvidersPath) {
@@ -307 +386 @@ async function runControlPlaneModelSwitchFailureScenario(env) {
-        const session = await client.createSession({ model: TEST_GPT_MODEL });
+        const session = await client.createSession({ model: SCRIPTED_MODEL_REF });
@@ -315 +394 @@ async function runControlPlaneModelSwitchFailureScenario(env) {
-            modelProvidersPath: env.modelProvidersPath,
+            modelProvidersPath,
@@ -330 +409 @@ async function runControlPlaneModelSwitchFailureScenario(env) {
-            assertEqual(row.model.includes(TEST_GPT_MODEL), true, `CMS model unchanged after failed CP switch (got ${row.model})`);
+            assertEqual(row.model, SCRIPTED_MODEL_REF, `CMS model unchanged after failed CP switch (got ${row.model})`);
@@ -691 +770 @@ async function testDifferentModelSameWorker(env) {
-        const s2 = await client.createSession({ model: TEST_CLAUDE_MODEL });
+        const s2 = await client.createSession({ model: TEST_SECOND_MODEL });
@@ -701 +780 @@ async function testDifferentModelSameWorker(env) {
-        console.log(`  ${TEST_CLAUDE_MODEL} response: "${r2?.slice(0, 60)}"`);
+        console.log(`  ${TEST_SECOND_MODEL} response: "${r2?.slice(0, 60)}"`);
@@ -703 +782 @@ async function testDifferentModelSameWorker(env) {
-        assertNotNull(r2, "got claude response");
+        assertNotNull(r2, `got ${TEST_SECOND_MODEL} response`);
@@ -712 +791 @@ async function testDifferentModelSameWorker(env) {
-            const expectedModel2 = worker.modelProviders?.normalize(TEST_CLAUDE_MODEL) ?? TEST_CLAUDE_MODEL;
+            const expectedModel2 = worker.modelProviders?.normalize(TEST_SECOND_MODEL) ?? TEST_SECOND_MODEL;
@@ -721 +800 @@ async function testDifferentModelSameWorker(env) {
-                `session 2 model is ${TEST_CLAUDE_MODEL} (got: ${row2.model})`,
+                `session 2 model is ${TEST_SECOND_MODEL} (got: ${row2.model})`,
@@ -722,0 +802 @@ async function testDifferentModelSameWorker(env) {
+            assertEqual(row1.model === row2.model, false, `the two sessions use different models (both: ${row1.model})`);
@@ -729,0 +810,9 @@ async function testDefaultModelRecorded(env) {
+    const scripted = await startScriptedCatalog("default-model", { respond: answersFor({ "Say hello": [{ content: "Hello" }] }) });
+    try {
+        await defaultModelRecorded(env, scripted.model);
+    } finally {
+        await scripted.close();
+    }
+}
+
+async function defaultModelRecorded(env, endpoint) {
@@ -755 +844,6 @@ async function testDefaultModelRecorded(env) {
-        assertNotNull(response, "got response");
+        assertEqual(response, "Hello", "got response");
+        assertEqual(
+            `scripted:${endpoint.sessionRequests()[0].body.model}`,
+            worker.modelProviders?.defaultModel,
+            "the model request names the default model",
+        );
@@ -759 +852,0 @@ async function testDefaultModelRecorded(env) {
-        // Default model should be set (either from worker config or SDK default)
@@ -1075,0 +1169,3 @@ describeModelSelection("Model Selection", () => {
+    it("Model Switch — A Real Model Calls the Tool", { timeout: TIMEOUT }, async () => {
+        await testRealModelSwitchesItself(getEnv());
+    });
@@ -1079 +1175 @@ describeModelSelection("Model Selection", () => {
-    it("Model Switch — LLM Tool, Same Provider", { timeout: TIMEOUT, retry: 2 }, async () => {
+    it("Model Switch — LLM Tool, Same Provider", { timeout: TIMEOUT }, async () => {
@@ -1082 +1178 @@ describeModelSelection("Model Selection", () => {
-    it("Model Switch — Control Plane, Cross Provider", { timeout: TIMEOUT, retry: 2 }, async () => {
+    it("Model Switch — Control Plane, Cross Provider", { timeout: TIMEOUT }, async () => {
@@ -1091 +1187 @@ describeModelSelection("Model Selection", () => {
-    it("Default Model Recorded", { timeout: TIMEOUT, retry: 2 }, async () => {
+    it("Default Model Recorded", { timeout: TIMEOUT }, async () => {
@@ -1106 +1202 @@ describeModelSelection("Model Selection", () => {
-    it("Management List Models Includes Reasoning Metadata", { retry: 2 }, async () => {
+    it("Management List Models Includes Reasoning Metadata", async () => {
### packages/sdk/test/local/reliability-crash.test.js
@@ -5 +5,2 @@
- * tool works on replacement worker.
+ * tool works on replacement worker. The model is scripted: these cases prove
+ * that a session continues on another worker, not what a model answers.
@@ -14 +14,0 @@ import {
-    assert,
@@ -17 +16,0 @@ import {
-    assertIncludes,
@@ -24,0 +24 @@ import { ONEWORD_CONFIG } from "../helpers/fixtures.js";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
@@ -27,0 +28,15 @@ const getEnv = useSuiteEnv(import.meta.url);
+/** The model calls the tool, then answers with the number that the tool returned. */
+const add = (a, b) => [
+    { tools: [{ name: "reliability_add", args: { a, b } }] },
+    (_body, position) => ({ content: /"result":\s*(\d+)/.exec(position.toolResults.join(""))?.[1] ?? "no tool result" }),
+];
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "What is 2+2?": [{ content: "4" }],
+        "What is 3+3?": [{ content: "6" }],
+        "What is the capital of Germany?": [{ content: "Berlin" }],
+        "What is the capital of Japan?": [{ content: "Tokyo" }],
+        "What is 10 + 20?": add(10, 20),
+        "What is 100 + 200?": add(100, 200),
+    }),
+});
@@ -88,2 +103 @@ async function testOrchestrationSurvivesWorkerCrash(env) {
-        assertNotNull(response, "Response should not be null after crash recovery");
-        assert(response.trim().length > 0, "Response should not be empty");
+        assertEqual(response, "6", "Response after crash recovery");
@@ -140 +154 @@ async function testCmsConsistencyAcrossCrash(env) {
-        assertNotNull(r2, "Should get response after crash");
+        assertEqual(r2, "Tokyo", "Should get response after crash");
@@ -194 +208 @@ async function testToolWorksOnReplacementWorker(env) {
-        assertIncludes(r1, "30", "Tool should compute 10+20=30 on worker A");
+        assertEqual(r1, "30", "Tool should compute 10+20=30 on worker A");
@@ -213 +227 @@ async function testToolWorksOnReplacementWorker(env) {
-        assertIncludes(r2, "300", "Tool should compute 100+200=300 on worker B");
+        assertEqual(r2, "300", "Tool should compute 100+200=300 on worker B");
### packages/sdk/test/local/session-failures.test.js
@@ -8,0 +9,2 @@
+ * The model is scripted: each case injects a loss and checks the recovery.
+ *
@@ -15 +17 @@ import { PilotSwarmClient, PilotSwarmWorker, createManagementClient, withClient
-import { assert, assertEqual, assertIncludes, assertNotNull } from "../helpers/assertions.js";
+import { assert, assertEqual, assertNotNull } from "../helpers/assertions.js";
@@ -19,0 +22,2 @@ import { rmSync } from "node:fs";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
+import { messageText } from "../helpers/scripted-model.mjs";
@@ -30,0 +35,14 @@ const getEnv = useSuiteEnv(import.meta.url);
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "State may have been lost": [{ content: "I will check each step." }],
+        "You may have lost some state": [{ content: "I will continue carefully." }],
+        "Say OK": [{ content: "OK" }],
+        "Reply with a short acknowledgement": [{ content: "Acknowledged." }],
+        "What is 2+2?": [{ content: "4" }],
+        // Only a conversation that still holds the first prompt can give the code back.
+        "What code did I ask you to remember?": [(body) => ({
+            content: body.messages.filter((message) => message.role === "user").map((message) => /exact code: (\w+)/.exec(messageText(message))?.[1]).find(Boolean) ?? "no code",
+        })],
+        "Remember this exact code": [{ content: "Remembered." }],
+    }),
+});
@@ -129 +147 @@ async function testMissingStateRecoversViaLossyReplay(env) {
-        assert(response && response.length > 0, "lossy replay should still return a response");
+        assertEqual(response, "I will check each step.", "lossy replay should still return a response");
@@ -171 +189 @@ async function testRecoveredSessionsAcceptFutureMessages(env) {
-        assert(first && first.length > 0, "recovery turn should succeed");
+        assertEqual(first, "I will continue carefully.", "recovery turn should succeed");
@@ -174 +192 @@ async function testRecoveredSessionsAcceptFutureMessages(env) {
-        assert(second && second.length > 0, "client should still accept follow-up messages after recovery");
+        assertEqual(second, "OK", "client should still accept follow-up messages after recovery");
@@ -244 +262 @@ async function testLiveSessionLossRecoversFromWarmState(env) {
-            assertIncludes(response, "RECOVER91", "recovered session should still preserve durable memory");
+            assertEqual(response, "RECOVER91", "recovered session should still preserve durable memory");
### packages/sdk/test/local/session-policy-behavior.test.js
@@ -16,0 +17 @@ import { ONEWORD_CONFIG } from "../helpers/fixtures.js";
+import { answersFor, startScriptedCatalog } from "../helpers/scripted-suite.mjs";
@@ -539,0 +541,2 @@ async function testAppSystemAgentsCoexist(env) {
+// The title request goes to a scripted model: this case proves that the runtime puts the summary behind the agent's prefix.
+// With a real model, a rate limit on either turn ended the case before the summary.
@@ -540,0 +544,27 @@ async function testNamedAgentTitleAfterSummarization(env) {
+    const summary = "Database Migration Strategies";
+    const scripted = await startScriptedCatalog("agent-title", {
+        respond: answersFor({
+            "Explain database migration strategies": [{ content: "Expand first, then contract." }],
+            "Thanks": [{ content: "You are welcome." }],
+        }),
+        respondAuxiliary: () => ({ content: summary }),
+    });
+    try {
+        const title = await titleAfterSummarization(env);
+        // The agent prefix stays, and the suffix is the model's summary, not the shortId or the fallback title.
+        assertEqual(title, `Alpha: ${summary}`, "title is the agent prefix and the summary");
+    } finally {
+        await scripted.close();
+    }
+}
+
+// A real model follows the runtime's title prompt. Without its answer the runtime uses the first three words of the prompt.
+async function testNamedAgentTitleFromRealModel(env) {
+    const title = await titleAfterSummarization(env);
+    assert(/^Alpha: \S/.test(title), `title still has agent prefix after summarization (got ${title})`);
+    assert(title !== "Alpha: Explain database migration", "the title is the model's, not the fallback title");
+}
+
+/** The title after two turns and the summary between them. It is not the initial one, which holds the shortId. */
+async function titleAfterSummarization(env) {
+    let title;
@@ -577,4 +606,0 @@ async function testNamedAgentTitleAfterSummarization(env) {
-            // Title should still start with the agent prefix
-            assertIncludes(row.title, "Alpha:", "title still has agent prefix after summarization");
-
-            // The suffix should NOT be the shortId anymore (it should be the LLM summary)
@@ -581,0 +608 @@ async function testNamedAgentTitleAfterSummarization(env) {
+            title = row.title;
@@ -585,0 +613 @@ async function testNamedAgentTitleAfterSummarization(env) {
+    return title;
@@ -952 +980 @@ describe("Level 10b: Session Policy — Behavior", () => {
-    it("Named Agent Title Preserved After Summarization", { timeout: TIMEOUT * 3, retry: 2 }, async () => {
+    it("Named Agent Title Preserved After Summarization", { timeout: TIMEOUT * 3 }, async () => {
@@ -954,0 +983,3 @@ describe("Level 10b: Session Policy — Behavior", () => {
+    it("Named Agent Title Comes From a Real Model", { timeout: TIMEOUT * 3 }, async () => {
+        await testNamedAgentTitleFromRealModel(getEnv());
+    });
### packages/sdk/test/local/sub-agents/check-agents.test.js
@@ -2 +2,3 @@
- * Sub-agent test: check_agents returns child status.
+ * Sub-agent test: check_agents returns child status. The model is scripted: the
+ * case proves the runtime's report. runtime-paths-real-model.test.js proves that
+ * a real model calls check_agents and reads the report.
@@ -10 +12,3 @@ import { withClient } from "../../helpers/local-workers.js";
-import { validateSessionAfterTurn, createCatalog } from "../../helpers/cms-helpers.js";
+import { validateSessionAfterTurn, createCatalog, getEvents } from "../../helpers/cms-helpers.js";
+import { assert, assertEqual, assertIncludes } from "../../helpers/assertions.js";
+import { answersFor, useScriptedModel } from "../../helpers/scripted-suite.mjs";
@@ -13,0 +18,9 @@ const getEnv = useSuiteEnv(import.meta.url);
+const model = useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        // The answer repeats what check_agents returned to the model.
+        "Check the status of all agents": [{ tools: [{ name: "check_agents" }] }, (_body, position) => ({ content: position.toolResults.join("\n") })],
+        "Spawn a sub-agent": [{ tools: [{ name: "spawn_agent", args: { task: "Say hello" } }] }, { content: "Started." }],
+        "CHILD_UPDATE": [{ content: "Noted." }],
+        "Say hello": [{ content: "hello" }],
+    }),
+});
@@ -22 +35 @@ async function testCheckAgents(env) {
-            // Step 1: Spawn
+            // Step 1: Spawn. The child exists before the parent's turn ends, so wait for that turn too.
@@ -24 +37 @@ async function testCheckAgents(env) {
-            await session.send(
+            const started = await session.sendAndWait(
@@ -25,0 +39 @@ async function testCheckAgents(env) {
+                TIMEOUT,
@@ -26,0 +41 @@ async function testCheckAgents(env) {
+            assertEqual(started, "Started.", "the turn that spawns the child");
@@ -29,0 +45 @@ async function testCheckAgents(env) {
+            let children = [];
@@ -33 +49 @@ async function testCheckAgents(env) {
-                const children = allSessions.filter(
+                children = allSessions.filter(
@@ -38,0 +55 @@ async function testCheckAgents(env) {
+            assertEqual(children.length, 1, "one child was spawned");
@@ -42,4 +59,12 @@ async function testCheckAgents(env) {
-            const checkResponse = await session.sendAndWait(
-                "Check the status of all agents",
-                TIMEOUT,
-            );
+            // The child's update can start a parent turn of its own. So take the report from the model request that
+            // carries the result of check_agents, and wait for the reply to that request, not for the next reply.
+            await session.send("Check the status of all agents");
+            const replyTo = () => model().sessionRequests()
+                .find((request) => request.position.lastUserText.includes("Check the status of all agents") && request.position.step === 1)?.answer?.content;
+            const replied = async () => (await getEvents(catalog, session.sessionId))
+                .some((event) => event.eventType === "assistant.message" && event.data?.content === replyTo());
+            while (!(replyTo() && await replied())) {
+                if (Date.now() > deadline) throw new Error(`no reply with the result of check_agents: ${replyTo() ?? "check_agents returned nothing to the model"}`);
+                await new Promise(r => setTimeout(r, 500));
+            }
+            const checkResponse = replyTo();
@@ -46,0 +72,2 @@ async function testCheckAgents(env) {
+            assertIncludes(checkResponse, children[0].sessionId, "the report names the child");
+            assert(/Status: \w+/.test(checkResponse), "the report gives the child's status");
### packages/sdk/test/local/sub-agents/child-metadata.test.js
@@ -2,0 +3 @@
+ * The model is scripted: the case checks what the runtime stores for a child.
@@ -12,0 +14,2 @@ import { createCatalog } from "../../helpers/cms-helpers.js";
+import { answersFor, useScriptedModel } from "../../helpers/scripted-suite.mjs";
+
@@ -14,0 +18,7 @@ const getEnv = useSuiteEnv(import.meta.url);
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "Spawn a sub-agent": [{ tools: [{ name: "spawn_agent", args: { task: "Count to 3 and report back" } }] }, { content: "Started." }],
+        "CHILD_UPDATE": [{ content: "Noted." }],
+        "Count to 3": [{ content: "1, 2, 3" }],
+    }),
+});
### packages/sdk/test/local/sub-agents/custom-no-skill.test.js
@@ -2,0 +3,2 @@
+ * The model is scripted: the case checks what the runtime makes of the call.
+ * spawn-custom.test.js proves that a real model makes one.
@@ -12,0 +15,2 @@ import { createCatalog } from "../../helpers/cms-helpers.js";
+import { answersFor, useScriptedModel } from "../../helpers/scripted-suite.mjs";
+
@@ -14,0 +19,7 @@ const getEnv = useSuiteEnv(import.meta.url);
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "Use the spawn_agent tool now": [{ tools: [{ name: "spawn_agent", args: { task: "Calculate 99+1 and report the answer" } }] }, { content: "Started." }],
+        "CHILD_UPDATE": [{ content: "Noted." }],
+        "Calculate 99+1": [{ content: "100" }],
+    }),
+});
### packages/sdk/test/local/sub-agents/keep-alive-after-task.test.js
@@ -30,0 +31,2 @@ import { createCatalog, getEvents, waitForEventCount } from "../../helpers/cms-h
+import { answersFor, useScriptedModel } from "../../helpers/scripted-suite.mjs";
+
@@ -32,0 +35,13 @@ const getEnv = useSuiteEnv(import.meta.url);
+// The model is scripted: the case proves that the runtime keeps the child alive after its task.
+// allow-duplicate-named-agents.test.js proves that a real model follows these two agent prompts.
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        "Use spawn_agent to spawn one sub-agent": [
+            { tools: [{ name: "spawn_agent", args: { agent_name: "echoer", task: "TOKEN=ALPHA" } }] },
+            { content: "DONE" },
+        ],
+        "CHILD_UPDATE": [{ content: "DONE" }],
+        "TOKEN=ALPHA": [{ content: "ECHO: ALPHA" }],
+        "TOKEN=BETA": [{ content: "ECHO: BETA" }],
+    }),
+});
@@ -112,0 +128 @@ async function testChildStaysAliveAfterTask(env) {
+                assertEqual(replies[0], "ECHO: ALPHA", "the child answered its task");
@@ -117,0 +134 @@ async function testChildStaysAliveAfterTask(env) {
+                assertEqual(replies[1], "ECHO: BETA", "the child answered the follow-up");
### packages/sdk/test/local/sweeper-final-check.test.js
@@ -111 +111,3 @@ async function untilLockWait(db, mode, pid, settled, timeoutMs = 20_000) {
-            mode === "blocker" ? "$1 = ANY(pg_blocking_pids(pid))" : "pid = $1 AND cardinality(pg_blocking_pids(pid)) > 0"
+            mode === "blocker"
+                // Not a virtualxid wait: that is a CREATE INDEX CONCURRENTLY of another test file (helpers/lock-waits.mjs).
+                ? "wait_event_type = 'Lock' AND wait_event <> 'virtualxid' AND $1 = ANY(pg_blocking_pids(pid))" : "pid = $1 AND cardinality(pg_blocking_pids(pid)) > 0"
### packages/sdk/test/local/tool-name-collisions.test.js
@@ -16,0 +17,3 @@
+ *
+ * The model is scripted: the validator runs in the real Copilot CLI before the
+ * first model request, and the scripted endpoint records the tools of that request.
@@ -22,0 +26 @@ import { assert, assertEqual } from "../helpers/assertions.js";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
@@ -24,0 +29 @@ const TIMEOUT = 60_000;
+const model = useScriptedModel(import.meta.url, { respond: answersFor({ "single word: hello": [{ content: "hello" }] }) });
@@ -106,4 +111,5 @@ describe.concurrent("Tool name collisions with Copilot SDK built-ins", () => {
-                    assert(
-                        response && !/conflicts with a built-in tool/i.test(response),
-                        "Send must not surface SDK collision error",
-                    );
+                    assertEqual(response, "hello", "Send must not surface SDK collision error");
+                    const [request] = model().sessionRequests("single word: hello");
+                    const offered = new Set(request.body.tools.map((tool) => tool.function.name));
+                    const missing = toolNames.filter((name) => !offered.has(name));
+                    assertEqual(missing.join(", "), "", "the model request carries every worker tool");
### packages/sdk/test/local/turn-control-orchestration-live.test.js
@@ -6 +6 @@ import { withScriptedModel } from "../helpers/scripted-workers.js";
-import { withClient, defineTool } from "../helpers/local-workers.js";
+import { defineTool } from "../helpers/local-workers.js";
@@ -75 +75,2 @@ describe("B2 live orchestration turn controls after A4", () => {
-    it("CMS Stop ends a real model turn idle with its cron kept and no duplicate system message", { timeout: TIMEOUT }, async () => {
+    // The model only has to call the blocking tool. stop-turn-live.test.js proves a Stop on a real model.
+    it("CMS Stop ends a turn on the real CLI idle with its cron kept and no duplicate system message", { timeout: TIMEOUT }, async () => {
@@ -78 +79,5 @@ describe("B2 live orchestration turn controls after A4", () => {
-        await withClient(env, { tools: [block.tool] }, async client => {
+        await withScriptedModel(env, {
+            tools: [block.tool],
+            respond: (_body, position) => position.lastUserText.includes("Call tc_b_block now") && position.step === 0
+                ? { tools: [{ name: "tc_b_block", args: {} }] } : { content: "success" },
+        }, async ({ client }) => {
### packages/sdk/test/local/turn-control.test.js
@@ -3 +3,5 @@
- * CLI and the default model (design 7.3; Spec US-1, US-2, US-3, US-7).
+ * CLI (design 7.3; Spec US-1, US-2, US-3, US-7). The model is scripted: these
+ * cases prove what the runtime does with a control, so the model only takes
+ * the next step. A real model's rate limit started the turn again, and the
+ * cases that count turns then failed. runtime-paths-real-model.test.js proves
+ * that a real model reads a steer.
@@ -28,0 +33,2 @@ import { createNativeToolWorkload } from "../helpers/native-tool-workload.mjs";
+import { messageText, requestPosition } from "../helpers/scripted-model.mjs";
+import { answersFor, useScriptedModel, withoutCliNotices } from "../helpers/scripted-suite.mjs";
@@ -32,0 +39 @@ const getEnv = useSuiteEnv(import.meta.url);
+const model = useScriptedModel(import.meta.url);
@@ -58 +65 @@ const events = (catalog, sessionId, type) => catalog.getSessionEvents(sessionId)
-/** A session on one in-process worker with the default model, plus a catalog. */
+/** A session on one in-process worker with the scripted model, plus a catalog. */
@@ -84,0 +92,27 @@ const listenerPid = (worker) => worker._turnControlHub?.listener?.processID ?? n
+/** One bash call of the scripted model, in the foreground unless `args` says otherwise. */
+const bash = (command, args = {}) => ({ tools: [{ name: "bash", args: { command, description: "Run the test command", initial_wait: 120, ...args } }] });
+const ALPHA_BETA = answersFor({ "word BETA": [{ content: "BETA" }], "word ALPHA": [{ content: "ALPHA" }] });
+const STEER_ANSWER = [{ content: "Finished, and here is the word KIWI." }];
+const isSteer = (message) => message.role === "user" && messageText(message).includes("KIWI");
+/**
+ * The session's transcript has the word that the steer asks for, and the model request that this answers carried the
+ * steer. Returns the messages of that request. They show what came first: the worker stores its record of a confirmed
+ * steer apart from the CLI's events, so the order of the stored events does not.
+ */
+const steerAnswered = async (catalog, sid) => {
+    const answer = (await events(catalog, sid, "assistant.message")).find((a) => String(a.data?.content ?? "").includes("KIWI"));
+    assert(answer, "the model's answer to the steer is in the transcript");
+    const request = model().requests.find(({ index }) => answer.data.apiCallId === `fixture-${index}`);
+    assert(request?.body.messages.some(isSteer), "that model request carries the steer");
+    return request.body.messages;
+};
+const steerConfirmed = (catalog, sid, seq) => until(async () => (await events(catalog, sid, EV.steerConfirmed)).find((e) => e.data.seq === seq), "the run confirmed the steer", REPLY_TIMEOUT);
+/** The model runs the four commands in order, with or without a steer among them, and then answers what it was asked last. */
+const multiTool = (tag, command) => {
+    const calls = [bash(`${command} && echo ${tag}-1`), bash(`echo ${tag}-2`), bash(`echo ${tag}-3`), bash(`echo ${tag}-4`)];
+    return (request) => {
+        const body = withoutCliNotices(request);
+        const called = body.messages.filter((message) => message.role === "assistant" && message.tool_calls?.length).length;
+        return calls[called] ?? (requestPosition(body).lastUserText.includes("KIWI") ? STEER_ANSWER[0] : { content: "All four commands ran." });
+    };
+};
@@ -92,0 +127 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(multiTool("mt", workload.command));
@@ -100,4 +135 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
-            const [confirmed] = (await events(catalog, sid, EV.steerConfirmed)).filter((e) => e.data.seq === added.seq);
-            assert(confirmed, "the run confirmed the steer");
-            const answers = await events(catalog, sid, "assistant.message");
-            assert(answers.some((a) => a.seq > confirmed.seq), "a model call followed the confirmation");
+            await steerConfirmed(catalog, sid, added.seq);
@@ -104,0 +137 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            await steerAnswered(catalog, sid);
@@ -112,0 +146,5 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(answersFor({
+                "KIWI": STEER_ANSWER,
+                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
+                "word NEXT": [{ content: "NEXT" }],
+            }));
@@ -120,3 +158,5 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
-            const [confirmed] = (await events(catalog, sid, EV.steerConfirmed)).filter((e) => e.data.seq === added.seq);
-            const [toolEnd] = await events(catalog, sid, "tool.execution_complete");
-            assert(confirmed && toolEnd && confirmed.seq > toolEnd.seq, "confirmed after the tool ended");
+            await steerConfirmed(catalog, sid, added.seq);
+            assert((await events(catalog, sid, "tool.execution_complete")).length > 0, "the tool ended");
+            const messages = await steerAnswered(catalog, sid);
+            const toolResultAt = messages.findIndex((message) => message.role === "tool");
+            assert(toolResultAt >= 0 && messages.findIndex(isSteer) > toolResultAt, "the model got the steer after the result of the tool");
@@ -130,0 +171 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(ALPHA_BETA);
@@ -153,0 +195,5 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(answersFor({
+                "KIWI": STEER_ANSWER,
+                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
+                "word NEXT": [{ content: "NEXT" }],
+            }));
@@ -163 +209 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
-            assert(typeof next === "string" && next.length > 0, "the session takes the next prompt");
+            assertEqual(next, "NEXT", "the session takes the next prompt");
@@ -171,0 +218,5 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(answersFor({
+                "KIWI": STEER_ANSWER,
+                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
+                "word NEXT": [{ content: "NEXT" }],
+            }));
@@ -191,0 +243,5 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(answersFor({
+                "KIWI": STEER_ANSWER,
+                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
+                "word NEXT": [{ content: "NEXT" }],
+            }));
@@ -199,3 +255,3 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
-            await until(async () => (await events(catalog, sid, EV.steerConfirmed)).some((e) => e.data.seq === steered.seq), "the steer was confirmed", REPLY_TIMEOUT);
-            const confirmedAt = Math.max(...(await events(catalog, sid, EV.steerConfirmed)).map((e) => e.seq));
-            await until(async () => (await events(catalog, sid, "assistant.message")).some((e) => e.seq > confirmedAt), "the model answered after the steer", REPLY_TIMEOUT);
+            await steerConfirmed(catalog, sid, steered.seq);
+            await until(async () => (await events(catalog, sid, "assistant.message")).some((e) => String(e.data?.content ?? "").includes("KIWI")), "the model answered the steer", REPLY_TIMEOUT);
+            await steerAnswered(catalog, sid);
@@ -218,2 +274 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
-            assert(typeof next === "string" && next.trim().length > 0, `the next turn answered (${next})`);
-            assert(!/busy|already processing/i.test(next), `no busy error (${next})`);
+            assertEqual(next, "NEXT", "the next turn answered, without a busy error");
@@ -230,0 +286,5 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(answersFor({
+                "KIWI": STEER_ANSWER,
+                "Call the bash tool exactly once": [bash(earlier.command, { mode: "async", detach: true }), { content: "STARTED" }],
+                "Use the bash tool once": [bash(current.command), { content: "The request finished." }],
+            }));
@@ -253,0 +314 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(ALPHA_BETA);
@@ -271,0 +333 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(multiTool("held", workload.command));
@@ -280,0 +343 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            await steerAnswered(catalog, sid);
@@ -289,0 +353 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+                model().setResponder(ALPHA_BETA);
@@ -315,0 +380 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(ALPHA_BETA);
@@ -330,0 +396 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+            model().setResponder(ALPHA_BETA);
@@ -346,0 +413 @@ describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (de
+                model().setResponder(multiTool("lost", workload.command));
### packages/sdk/test/local/wait-affinity.test.js
@@ -5 +5,2 @@
- * the LLM opts in with preserveWorkerAffinity=true.
+ * the LLM opts in with preserveWorkerAffinity=true. The model is scripted: the
+ * cases prove what the runtime does with the wait that the model asked for.
@@ -14,0 +16 @@ import { ManagedSession } from "../../src/managed-session.ts";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
@@ -17,0 +20,9 @@ const getEnv = useSuiteEnv(import.meta.url);
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        // First: the prompt that ends a wait repeats the user's request.
+        "5 second wait is now complete": [{ content: "done" }],
+        "baseline-ready-test": [{ content: "ready" }],
+        "default-wait-test": [{ tools: [{ name: "wait", args: { seconds: 5, reason: "default wait test" } }] }],
+        "preserve-wait-test": [{ tools: [{ name: "wait_on_worker", args: { seconds: 5, reason: "preserve wait test" } }] }],
+    }),
+});
@@ -76 +87 @@ async function testLongWaitRotatesAffinity(env) {
-            assert(ready?.toLowerCase().includes("ready"), `Expected ready response but got: ${ready}`);
+            assertEqual(ready, "ready", "baseline turn");
@@ -88 +99 @@ async function testLongWaitRotatesAffinity(env) {
-            assert(response?.toLowerCase().includes("done"), `Expected done response but got: ${response}`);
+            assertEqual(response, "done", "the turn after the wait");
@@ -127 +138 @@ async function testLongWaitPreservesAffinity(env) {
-            assert(ready?.toLowerCase().includes("ready"), `Expected ready response but got: ${ready}`);
+            assertEqual(ready, "ready", "baseline turn");
@@ -140 +151 @@ async function testLongWaitPreservesAffinity(env) {
-            assert(response?.toLowerCase().includes("done"), `Expected done response but got: ${response}`);
+            assertEqual(response, "done", "the turn after the wait");
### packages/sdk/test/local/wait-content-leak.test.js
@@ -148,6 +148 @@ describe("Wait at-least-once delivery", () => {
-            // The assertion is on MODEL OUTPUT ("eventually delivers"), not on
-            // product state, and it fails only under full parallel load while
-            // passing in isolation. A bounded retry covers model variance and
-            // provider contention without masking a real defect — a genuine
-            // regression fails all three attempts.
-            { timeout: TIMEOUT, retry: 2 },
+            { timeout: TIMEOUT },
### packages/sdk/test/local/wait-interrupt.test.js
@@ -8,4 +8,3 @@
- * By default this uses the suite's currently selected/default model, which is
- * how most of the local tests behave. The model can still be overridden per
- * run with PS_INTERRUPT_TEST_MODEL for ad-hoc sweeps without touching the
- * shared model provider config used by parallel tests.
+ * The model is scripted: this case proves that the runtime publishes the reply
+ * and then resumes the timer. runtime-paths-real-model.test.js proves that a
+ * real model answers the message; PS_INTERRUPT_TEST_MODEL selects its model.
@@ -18 +17,2 @@ import { createCatalog } from "../helpers/cms-helpers.js";
-import { assert } from "../helpers/assertions.js";
+import { assertEqual } from "../helpers/assertions.js";
+import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";
@@ -22 +22,9 @@ const getEnv = useSuiteEnv(import.meta.url);
-const INTERRUPT_MODEL = process.env.PS_INTERRUPT_TEST_MODEL || "";
+const REPLY = "Yes, I am here.";
+useScriptedModel(import.meta.url, {
+    respond: answersFor({
+        // First: the prompt that ends a wait repeats the user's request.
+        "wait is now complete": [{ content: "The timer ended." }],
+        "hey are you there?": [{ content: REPLY }],
+        "Start a 20 second timer": [{ content: "The timer started.", tools: [{ name: "wait", args: { seconds: 20, reason: "interrupt regression" } }] }],
+    }),
+});
@@ -81 +88,0 @@ async function testInterruptDuringWaitEmitsReply(env) {
-                ...(INTERRUPT_MODEL ? { model: INTERRUPT_MODEL } : {}),
@@ -93 +99,0 @@ async function testInterruptDuringWaitEmitsReply(env) {
-            console.log(`  Using model: ${INTERRUPT_MODEL || "(suite default)"}`);
@@ -132,6 +138 @@ async function testInterruptDuringWaitEmitsReply(env) {
-            assert(
-                typeof lastAssistantContent === "string" && lastAssistantContent.trim().length > 0,
-                "Expected a non-empty assistant reply after interrupt before resuming wait, " +
-                `got ${JSON.stringify(lastAssistantContent)}. ` +
-                `latestResponse=${JSON.stringify(latestResponse)}`,
-            );
+            assertEqual(lastAssistantContent, REPLY, "the transcript shows the reply before the wait resumes");
@@ -139,7 +140,2 @@ async function testInterruptDuringWaitEmitsReply(env) {
-            assert(
-                latestResponse?.iteration === 2 &&
-                typeof latestResponse?.content === "string" &&
-                latestResponse.content.trim().length > 0,
-                "Expected response.latest to advance to the interrupt turn with non-empty content, " +
-                `got ${JSON.stringify(latestResponse)}`,
-            );
+            assertEqual(latestResponse?.iteration, 2, "response.latest advances to the interrupt turn");
+            assertEqual(latestResponse?.content, REPLY, "response.latest is the reply to the interrupt");
### packages/sdk/test/local/workflow-definition-test.test.js
@@ -537,2 +537,8 @@ describe("an agent's test of a revision, on request (stage 2.2)", () => {
-            const tests = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
-            // S2RT-F8: the newest five ended tests, no more (retention runs again when a test ends).
+            // S2RT-F8: the newest five ended tests, no more. Retention runs again when a test ends, in the controller, after
+            // the run has its result: the answer above can come first. Wait for that step, not for a time.
+            const until = Date.now() + 15_000;
+            let tests = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
+            while (tests.length > WORKFLOW_DEFINITION_TESTS_KEPT && Date.now() < until) {
+                await new Promise(resolve => setTimeout(resolve, 200));
+                tests = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
+            }
### packages/sdk/test/local/workflow-input-deadlock-retry.test.js
@@ -26,0 +27 @@ import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -115 +116,2 @@ describe("FB-028: a typed input that loses a deadlock is retried, not failed bac
-            // matters here - is someone waiting for a row MY blocker holds.
+            // matters here - is someone waiting for a row MY blocker holds. (Its raw answer also names another file's CREATE
+            // INDEX CONCURRENTLY, if that started while a statement of the blocker ran: see lock-waits.mjs.)
@@ -117 +119 @@ describe("FB-028: a typed input that loses a deadlock is retried, not failed bac
-                `SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [blockerPid]
+                `SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${WAITS_ON_LOCK_OF_1}`, [blockerPid]
### packages/sdk/test/local/workflow-join-robust.test.js
@@ -97,0 +98 @@ import { createManagementClient } from "../helpers/local-workers.js";
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -166 +167,2 @@ async function lockSession(h, workflowSessionId) {
-    return { async release() { try { await locker.query("COMMIT"); } finally { locker.release(); } } };
+    const pid = (await locker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
+    return { pid, async release() { try { await locker.query("COMMIT"); } finally { locker.release(); } } };
@@ -179,3 +181,3 @@ function watchSessionLock(h) {
-/** Some statement of this database waits on a lock (pg_stat_activity). */
-const waitingOnLock = h => until(async () => (await h.q(`SELECT count(*)::int AS n FROM pg_stat_activity
-    WHERE datname = current_database() AND wait_event_type = 'Lock'`))[0].n > 0 || null, "a store statement to wait on the session lock", 5_000);
+/** A statement waits for the session lock that `lock` holds. Other test files wait for locks on the same server. */
+const waitingOnLock = (h, lock) => until(async () => (await h.q(`SELECT count(*)::int AS n FROM pg_stat_activity
+    WHERE ${WAITS_ON_LOCK_OF_1}`, [lock.pid]))[0].n > 0 || null, "a store statement to wait on the session lock", 5_000);
@@ -262 +264 @@ describe("J3 robust joins: the store's commit order and its clock (no controller
-                    await waitingOnLock(h);
+                    await waitingOnLock(h, lock);
### packages/sdk/test/local/workflow-notice-empty-answer-real-model.test.js
@@ -11 +11,3 @@
- * every repeat with text, so the quiet path was not reached. Its answers are recorded, not judged.
+ * every repeat with text or a tool call, so the quiet path was not reached. Its answers are recorded, not judged.
+ * The instruction rules out tools: else the model can keep the list as a fact and look it up before it stays silent, and
+ * a turn with a tool call is not the empty answer that this test is about.
@@ -25,0 +28 @@ import { withClient } from "../helpers/local-workers.js";
+import { quietRepeats } from "../helpers/tool-results.mjs";
@@ -37,0 +41 @@ const INSTRUCTION = "A monitor Workflow will send you the Hacker News top 5 as w
+    + "Compare it with the list earlier in this conversation, and call no tool. "
@@ -79 +83 @@ describe("a workflow notice that needs no answer, on a real model (owner No resp
-                    if (poll > 1 && quiet > 0) break;
+                    if (quietRepeats(receipt.notices) > 0) break;
@@ -86,0 +91 @@ describe("a workflow notice that needs no answer, on a real model (owner No resp
+                receipt.tools = (await events(["tool.execution_start"])).map(event => event.data?.toolName);
@@ -90 +95 @@ describe("a workflow notice that needs no answer, on a real model (owner No resp
-                        : quiet.length === 0 ? "NOT EXERCISED: the model answered every repeat with text" : "PASS";
+                        : quietRepeats(receipt.notices) === 0 ? "NOT EXERCISED: the model answered every repeat with text or a tool call" : "PASS";
@@ -94 +99 @@ describe("a workflow notice that needs no answer, on a real model (owner No resp
-                expect(quiet.length, `NOT EXERCISED: the model answered every repeat with text: ${JSON.stringify(receipt.answers)}`).toBeGreaterThan(0);
+                expect(quietRepeats(receipt.notices), `NOT EXERCISED: the model answered every repeat with text or a tool call: ${JSON.stringify({ answers: receipt.answers, tools: receipt.tools })}`).toBeGreaterThan(0);
### packages/sdk/test/local/workflow-owner-complete-race.test.js
@@ -16,0 +17 @@ import { checkpoint, reachedDuring, observeBlocked } from "../helpers/workflow-r
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -35 +36 @@ async function blockedBy(h, holderPid, work, label) {
-        const rows = await h.q("SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid]);
+        const rows = await h.q(`SELECT pid FROM pg_stat_activity WHERE ${WAITS_ON_LOCK_OF_1}`, [holderPid]);
### packages/sdk/test/local/workflow-rerun-start.test.js
@@ -5,0 +6 @@ import { withClient } from "../helpers/local-workers.js";
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -212 +213 @@ async function blockedBy(pool, blockerPid, timeoutMs = 20_000) {
-            "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) ORDER BY pid LIMIT 1", [blockerPid]);
+            `SELECT pid FROM pg_stat_activity WHERE ${WAITS_ON_LOCK_OF_1} ORDER BY pid LIMIT 1`, [blockerPid]);
### packages/sdk/test/local/workflow-semver-reused.test.js
@@ -12,0 +13 @@ import { useSuiteEnv } from "../helpers/local-env.js";
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -184 +185 @@ describe("workflow: one name and version is one definition among a session's Wor
-                            const { rows: blocked } = await observer.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
+                            const { rows: blocked } = await observer.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${WAITS_ON_LOCK_OF_1}`, [pid]);
### packages/sdk/test/local/workflow-session-pair-lock-order.test.js
@@ -23,0 +24 @@ import { createCatalog } from "../helpers/cms-helpers.js";
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -93 +94 @@ describe("a session's creation and a Workflow's typed input lock parent first (r
-                waited = (await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rows[0].n > 0;
+                waited = (await db.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${WAITS_ON_LOCK_OF_1}`, [pid])).rows[0].n > 0;
### packages/sdk/test/local/workflow-start-review.test.js
@@ -22,0 +23 @@ import { recordSessionRanATurn } from "../helpers/session-first-turn.mjs";
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -190 +191 @@ describe("stage 2 review: a Start is receipt-first, and the budget of non-ended
-                        const { rows } = await direct.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
+                        const { rows } = await direct.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${WAITS_ON_LOCK_OF_1}`, [pid]);
### packages/sdk/test/local/workflow-wait.test.js
@@ -30,0 +31 @@ import { testTime, useSuiteEnv } from "../helpers/local-env.js";
+import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";
@@ -464 +465 @@ describe("workflow wait states", () => {
-                "SELECT pid, xact_start FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid])).rows[0] ?? null,
+                `SELECT pid, xact_start FROM pg_stat_activity WHERE ${WAITS_ON_LOCK_OF_1}`, [holderPid])).rows[0] ?? null,
### packages/sdk/test/unit/test-model-summary.test.mjs
@@ -148,2 +148,2 @@ test("non-Copilot catalogs are not sent to Copilot or renamed", async () => {
-test("supported forced and interrupt-model overrides must resolve in the effective catalog", async () => {
-    for (const key of ["PS_TEST_FORCE_MODEL", "TEST_FORCE_MODEL", "PS_INTERRUPT_TEST_MODEL"]) {
+test("supported forced, interrupt-model and second-model overrides must resolve in the effective catalog", async () => {
+    for (const key of ["PS_TEST_FORCE_MODEL", "TEST_FORCE_MODEL", "PS_INTERRUPT_TEST_MODEL", "PS_TEST_SECOND_MODEL"]) {
```

</details>

## What this adds

Product code, SDK exports, events, stored columns, product settings and feature flags: **none**. All additions are in the tests.

| Kind | Addition |
|---|---|
| Test configuration | `packages/sdk/vitest.suite.config.js`. It exports `REAL_MODEL_WORKERS` (2) and `realModelFiles`. |
| List | `packages/sdk/test/real-model-files.json`, 54 files. Three of them are the opt-in live files that run with `PILOTSWARM_LIVE_MODEL_TESTS=1`. |
| Variable of the two steps | `PS_TEST_REAL_MODEL_STEP`, `0` or `1`. Only the configuration sets it. |
| Variables that the setup file sets in each test process | `PS_MODEL_PROVIDERS_PATH`, `MODEL_PROVIDERS_PATH`, `COPILOT_API_URL` and `PILOTSWARM_COPILOT_API_URL` lead to the gateway. A value of the last two that the caller set becomes the gateway's target. `PS_TEST_MODEL_GATEWAY_URL` is new and holds the address of the gateway. |
| Value that Vitest passes to test files | `modelGateway`: `url`, `catalog`, `forward`, `upstreams` |
| Shell variable | `SDK_SUITE_CONFIG` in `scripts/run-tests.sh` |
| `helpers/model-gateway.mjs` | `startModelGateway`, `createTokenQueue`, `behindGateway`, `catalogBehindGateway`, `UNLISTED_FILE`, `UNLISTED_DECISION_URL`, `NATIVE_ROUTES`, `NATIVE_UPSTREAM`, `MAX_WAIT_MS`, `TELL_WHEN_SENT` |
| `helpers/model-access.global.mjs`, `helpers/model-access.setup.mjs` | Start the gateway for each step, and connect each test file to it |
| `helpers/scripted-suite.mjs` | `useScriptedModel`, `startScriptedCatalog`, `answersFor`, `providerOfRequest`, `withoutCliNotices`, `scriptedModelOfFile`, `SCRIPTED_PROVIDER`, `SCRIPTED_MODEL`, `SCRIPTED_MODEL_REF` |
| `helpers/lock-waits.mjs` | `WAITS_ON_LOCK_OF_1` |
| `helpers/tool-results.mjs` | `successfulCalls`, `factReadBack`, `childStatusReport`, `replyAfter`, `runtimeTimer`, `replyDuringTimer`, `quietRepeats`: what stored events prove about a tool call, a timer, a reply and a quiet answer. `listedToolNames` reads the tool names from an answer. |
| `helpers/model-selection.mjs`, an existing helper | `findSwitchTarget`. Its other functions did not change. |
| `helpers/real-model-recorder.mjs`, an existing helper | No new export. Its three seconds do not count the time that a request waits in the line of the gateway. It knows the gateway by `PS_TEST_MODEL_GATEWAY_URL`. |
| Between that recorder and the gateway | The request header `x-tell-when-sent`, and the interim status 102 as the answer to it: once when a wait in the line begins, and once when the request goes to the provider. The gateway removes the header, so no provider gets it. |
| Local HTTP | One gateway for each step, on a free port of `127.0.0.1`. After each test, the setup file reads a report from it: the refusals of its file, and its longest wait. |
| New reads in existing tests | See the next table. |
| New tests | `runtime-paths-real-model.test.js` (7 cases), `lock-waits.test.js` (1), `scripted-suite.test.js` (2), `real-model-step.test.mjs` (48), `tool-results.test.mjs` (7) and `switch-target.test.mjs` (2). One case each in `model-selection` and `session-policy-behavior`. The tool list case of `contracts` runs twice. |
| Receipt of `workflow-notice-empty-answer-real-model` | A new field `tools`: the names of the tools that the model called in the session, in order. The test prints the receipt in each run, and writes it to the file that `PS_WORKFLOW_REAL_MODEL_RECEIPT` names. |
| Setting for a second model | `PS_TEST_SECOND_MODEL` names the second model of three tests. Without it, the choice is as before: `claude-sonnet-5`, or else the first Claude model of a provider that is not GitHub Copilot. The check before a run stops when the catalog does not have the named model. The constant `TEST_CLAUDE_MODEL` in `helpers/fixtures.js` is now `TEST_SECOND_MODEL`. |
| Moved variable | `PS_INTERRUPT_TEST_MODEL` now selects the model of the timer case in `runtime-paths-real-model`. Before, `wait-interrupt` read it. |

An edited test reads something new only where this table says so:

| Test | New read |
|---|---|
| `model-selection`, the four switches | The transcript, until the answer to the automatic continuation is there, and then until that turn has ended. After the follow-up, the scripted model's record of the requests. |
| `model-selection` "Default Model Recorded" | The record of the requests |
| `turn-control`, three steer cases | The transcript, until the record of the confirmed steer is there. The case with a Stop also reads it until the reply to the steer is there. |
| `turn-control`, each case that checks the reply to a steer | The transcript, and the record of the requests |
| `contracts` "Model Request Carries Exact Always-On Toolset" and "Mode Replace Keeps Base Prompt", `tool-name-collisions` session case | The record of the requests |
| `workflow-notice-empty-answer-real-model` | The names of the tools that the model called, for the receipt and the failure message |
| `sub-agents/check-agents` | The transcript and the record of the requests, until the reply is there |
| `workflow-definition-test`, the retention case that read the list once | The list of test runs, until the clean-up is done, for 15 seconds at most |
| `workflow-join-robust`, JK-10 | `pg_backend_pid()` of the lock holder |
| `cms-event-type-filter`, index case | `pg_index` for the test's own table, in place of `pg_indexes` |
| `live-turn.spec.mjs`, preview | The text of the preview, until its last line is there |
| `chat-calls.spec.mjs`, layout | The state of the visible groups, before each look |

## Gates

| Gate | Evidence |
|---|---|
| F1, full local suite | Three clean full runs before the last three changes. The full run with them had one refused request and no other failure. The repeated real-model step on the final code was clean. See "Result". |
| F2, existing tests | Relaxed for this issue. Each edit is in the coverage table. The edited lines are listed above. |
| F3, no workaround | No retry, skip, raised limit or weaker check. The whole suite keeps its eight workers. |
| F4, the component's own model | Not touched. No product code changed, and no changed file has a `TLA+:` comment. |
| F5, independent review | Approved at `bd867a32a`, round 10, and at `bf0e7c1d5`, round 13, for the last three changes. Only documents changed after that. |
| F6, what the change adds | See "What this adds". Nothing in the product. |
| F7, no email address | The diff has no email address of a person. |

## Changelog entry

Proposed text, under "Tests":

> Fixed most causes of random failures in local test runs. The affected tests that do not check a model now use a scripted one. Tests that need a real model run in their own step, two files at a time. A request that the provider refuses fails its test with `MODEL REQUEST REFUSED`. A new test file that calls a real model must be listed in `packages/sdk/test/real-model-files.json`. `PS_TEST_SECOND_MODEL` names a second model for the three tests that need one, where no provider serves Claude. (#597)

## Is a harness with recorded model answers still worth it?

Not for the flaky tests of this issue. The causes that were found are fixed without it. What is left is time and cost: the second step takes about 28 of the 74 minutes of a full run. Recorded answers could shorten that. They would also need rules for old recordings, so that a broken prompt cannot pass. A cheaper first step is to look at which of the 54 files still need a real model. `concurrent-sessions-repro` does not.

## Follow-ups

| Item | Detail |
|---|---|
| `workflow-sean-scenario` | Open. One case waited 30 seconds for a scripted answer, once, in one full run. Its cause is not known. The file ran 60 times, with 6 or 12 copies at a time. That is 480 cases, and all passed. It passed in the seven full runs of this branch that "Result" lists, and in both runs with #596. The issue stays open for it. |
| `workflow-approval-agent`, `workflow-carry` | They failed on a blocked HorizonDB test server only. This change does not touch them. |
| One open request per model | The next request would wait until the provider has answered the one before. That would replace the estimate over reports that overlap, and the three limits of the token count above. In a clean run, own requests overlapped for only 1.7 of 28 minutes, so it would probably cost about 2 minutes. This is an estimate and not a test. First check that no test relies on requests at the same time. |
| One real-model file at a time | It would cost at most about 28 minutes more, because the times of the files add up to about 55 minutes. It does not help against other users of the account. |
| Two second steps at once on one account | Each has its own line, so the provider can still refuse a request. Such a test fails by name. |
| GitHub Copilot's own service | The gateway was tested with a local stand-in, because the test machine has no GitHub token. A run with a token should confirm it. |
| Files outside the approval | `concurrent-sessions-repro` calls a real model without need. |
| `inspect-tools`, `smoke-api`, `workflow-loop-limits` | They failed in earlier runs, and the issue does not list them. All three passed in the same nine runs. |
