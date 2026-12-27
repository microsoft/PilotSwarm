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
| 3 | The test needs one exact behavior from a model, and the model may do something else. | `contracts`, `workflow-notice-empty-answer-real-model` (cause 2 too) |
| 4 | The test reads the state of the whole server. | `sweeper-final-check`, `cms-event-type-filter`, and eight files with the same query |
| 5 | The test does not wait for the event it needs, or relies on an order that nothing guarantees. | `workflow-definition-test`, `live-turn.spec.mjs`, `chat-calls.spec.mjs`, three steer cases of `turn-control` |
| 6 | The remote test database was blocked. | `workflow-approval-agent`, `workflow-carry` |

The repro shows cause 1. This is what happens in the others:

| Cause | What happens |
|---|---|
| 3 | The model must repeat the names of all its tools: 67 in this session with a GPT model. One recorded request, sent 20 times with the old prompt, gave the right list 9 times. The other 11 lists were empty. |
| 3 | The model is told to say nothing when a notice repeats. The test needs one repeat without text and without a tool call. The model may keep the list as a fact and look it up on each repeat before it stays silent. |
| 4 | `CREATE INDEX CONCURRENTLY` in any file waits for the transactions that use a snapshot at that moment, until they end. A test's transaction uses one while it runs a statement. `pg_blocking_pids` then names that transaction, and the test takes the index build for its own waiting statement. |
| 4 | The view `pg_indexes` covers the whole database. It opens another file's table while that file drops it. |
| 5 | The controller deletes old test runs after it reports the end of one. The test read the list between the two. |
| 5 | The browser opens a preview first, and the page renders its text after that. The test measured the empty box. |
| 5 | A resize mounts the chat again with its groups closed. The test opened the groups once, sometimes before that. |
| 5 | The worker stores its record of a confirmed steer apart from the other events, and does not wait for it. The test compared the stored order of the two, or read the record once. |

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
| 3 | The request waits. A smaller request that comes later waits behind it. |
| 4 | The provider also said that all 300,000 are free in 57 seconds. So about 5,000 come back in a second. After 4 seconds there is room, and the request goes to the provider, once. |
| 5 | The provider answers, and the test goes on. |
| 5b | If the provider refuses the request, the test fails: `MODEL REQUEST REFUSED ... exceeded token rate limit`. This also holds when a later request succeeds. |
| 5c | If there is no room in 150 seconds, the request is not sent. The test fails with that reason. |
| 5d | If the test reaches its own time limit while a request waits, its failure also says `MODEL REQUEST WAITED` and for how long. |
| 5e | If the test is over while a request waits, the recorder of the test waits for its answer too. At the end of a test, all open requests have three seconds, as before. Only the time in the line does not count. |

What changed for each cause:

| # | Change |
|---|---|
| 1 | The tests use the scripted model. They now check the exact answer too. |
| 2 | `vitest.suite.config.js` has two steps, and `test/real-model-files.json` lists the files of the second one. A small gateway makes requests wait in line for room, reports refusals, and refuses a file that is not in the list. Providers with a base URL and the native GitHub Copilot path both pass through it. |
| 3 | `contracts` compares the tool list in the request with the tool list of the session. It does so for a GPT model name and for another name, because the Copilot CLI gives them different tools. One new real-model case repeats the list, with a clearer prompt and a model that can do it. In the notice test, the person's instruction now also says to compare with the conversation and to call no tool. |
| 4 | The tests count only a wait for a row or table lock. PostgreSQL reports the wait of a `CREATE INDEX CONCURRENTLY` as another kind. `cms-event-type-filter` looks up its own table first. |
| 5 | The tests wait for the clean-up step, for the rendered text, and for the layout after a resize. The steer cases read the order from the request that the model got. |
| 6 | No change. See (f). |

### What still proves the real-model path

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

### What this adds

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

## (f) What the fix does not cover

| Case | Example | Why |
|---|---|---|
| A blocked HorizonDB test cluster | `workflow-approval-agent` and `workflow-carry` failed at 120 seconds, on HorizonDB only. A case takes 5 to 9 seconds there on a healthy cluster. | The issue excludes slow or blocked test servers. A longer limit would hide the block. |
| `workflow-sean-scenario` | One case waited 30 seconds for a scripted answer, once, in one full run. | The cause is not known, and the test is unchanged. It calls no real model. It did not fail in more than 430 runs of its cases, with up to 12 copies at a time. The report has the details. |
| The live GitHub Copilot service | The native path was tested with a local stand-in for the service: one refusal and then a success, and a file outside the list. | The test environment has no GitHub token. |
| A `typesafe` decision provider | Its address must be HTTPS and end in `/v1`, so the gateway cannot stand in for it. In the first step it gets an address that does not resolve and says why. In the second step its requests go out directly. | No test file calls one today. |
| Another user of the same provider account | Two full runs on two machines share one limit. | The gateway sees the other user in the provider's headers and waits. Two runs of the second step at the same time still had refused requests, because each has its own line. If the wait is not enough, the test fails, and the failure names the refusal or the wait. |
| A short limit of a test, while its request waits | `session-policy-behavior` gives the new title 40 seconds. `test-spec.md` lists all such limits. | A request waits at most 150 seconds, and some limits are shorter. In a measured run, the first request in the line waited 17.8 seconds at most. The limits stay as they are. |
| A model that does not do what it was asked | One sample of a real model can still fail. | That is what these tests are for. |
| Files that are not in the issue | `concurrent-sessions-repro` calls a real model without need. | The approval covers the files of the issue. The other files run in the bounded step, unchanged. |

**The scope of the gateway.** It is a test helper, so not every provider that one can think of matters. A fault in it must be fixed in one of three cases:

- It can happen with a provider in the test catalogs in use: Azure OpenAI, and the native GitHub Copilot path.
- It can hide a refusal or a stuck request of one of these providers.
- It changes a test that does not use the gateway.

A fault that needs a provider with other limits or other headers is a known limit. The report lists these limits.

**The tool list and the second model.** These limits remain:

| Case | Example | Why |
|---|---|---|
| A real model can still repeat its tools wrongly | `gpt-5.6-terra` left out two names in 5 of 40 answers, also with the new prompt. | The new case uses `gpt-5.6-sol`, or else `gpt-6.1-sol`. They were right in 30 of 30 and 60 of 60 answers. It fails by name when the catalog has neither. |
| The new case on GitHub Copilot's own service | It ran with a provider that has a base URL only. | The test environment has no GitHub token. |
| `PS_TEST_SECOND_MODEL` names another GPT model | The three tests pass, but no session goes from a GPT model to a Claude model. | Only a run with a Claude model as the second one shows that. The GitHub Tests workflow leaves the setting out and has `claude-sonnet-5`. |
| The separate script that compares models, `eval-model-failure-rates.mjs` | It runs this file for each model. The new case still uses `gpt-5.6-sol` or `gpt-6.1-sol`, so its result says nothing about the compared model. | The script is not part of a test run. |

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
| Run time | A full run takes longer: 43 minutes for the first step and 28 for the second. Before, it was about 55 minutes. The second step used 2 workers. No run measured another worker count, so its effect on the time is not known. |
| A new test that calls a model by accident | It fails with a message that names the list. |

## (i) Rules relaxed for this change

One rule is relaxed: `existing-test-edit`. The owner, @affandar, approved it twice:

- On 2026-12-23, for the flaky tests: "Figure out using past PRs on what tests are flaky and make non-hacky changes to resolve."
- On 2026-12-25, for the tool list of GPT models, the second model of three tests, and the new real-model case. He asked: "Can we configure the 3 model tests to run with different GPT models [...]? They can continue to run with sonnet 5 in the GH pipeline." When asked if all three changes go into this pull request, he answered: "Yes go ahead and write \#3".

A flaky test cannot be fixed without an edit of it.

The first approval names what may be edited. That is the files of the issue, the two files with `retry: 2`, and files that read server-wide state in the same way. It also names the two browser cases, and the helpers and configuration of the real-model step. The second one adds `model-catalog-truth`, `helpers/fixtures.js` and one unit test of the check before a run. Apart from those approvals, `scripts/eval-model-failure-rates.mjs` has one mechanical edit: one line of its report writes `TEST_SECOND_MODEL` in place of `TEST_CLAUDE_MODEL`, with no check changed. No other existing test changed.

"Scripted" means that the test now uses the scripted model. The worker, PostgreSQL, Duroxide and the Copilot CLI stay real. A check that is not named here is unchanged. The numbers in the last column are the causes in section (d).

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

`scripts/run-tests.sh` now passes the suite configuration to Vitest. Three existing helpers changed. `fixtures.js` reads `PS_TEST_SECOND_MODEL`. `model-selection.mjs` has one new function. `real-model-recorder.mjs` does not count the time in the line of the gateway in its three seconds. The last two belong to the real-model step. `scripts/test-model-summary.mjs` checks the new setting before a run, and `scripts/run-local-test-baseline.mjs` records it.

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
