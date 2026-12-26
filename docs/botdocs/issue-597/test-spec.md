# Tests: issue 597

This issue is about tests only. There is no product fix, so the rule that a new test fails before the fix does not apply. Instead, the cause is forced on purpose. The old test then fails, and the new test passes. The results are below.

## Commands

Set `DATABASE_URL` to a disposable PostgreSQL 16 server with `max_connections` of 1,500 or more, and `PS_MODEL_PROVIDERS_PATH` to a model catalog. Run from the root of the repository.

| What | Command |
|---|---|
| Unit tests of the real-model step and of the helpers for live tests | `node --test packages/sdk/test/unit/real-model-step.test.mjs packages/sdk/test/unit/tool-results.test.mjs packages/sdk/test/unit/switch-target.test.mjs` |
| Tests of the two helpers | `cd packages/sdk && npx vitest run test/local/lock-waits.test.js test/local/scripted-suite.test.js` |
| All unit tests | `npm run test:unit --workspace=pilotswarm-sdk` |
| The tests that moved to the scripted model | `cd packages/sdk && npx vitest run test/local/fault-injection-live.test.js test/local/turn-control.test.js test/local/durability.test.js`, and the other "Scripted" files of `design-spec.md`, section (i) |
| The real-model step alone | `cd packages/sdk && npx vitest run --config vitest.suite.config.js --project real-model` |
| The browser cases | `cd packages/app && npx playwright test --config=web/playwright.config.mjs live-turn.spec.mjs chat-calls.spec.mjs` |
| The full suite | `./scripts/run-tests.sh` |

## How each cause is forced

| Cause | How it is forced | Expected: old test | Expected: new test |
|---|---|---|---|
| Refused model request | A local server refuses the first 6, 12 or 18 requests with status 429. Then it gives the answers that the test needs. No request goes to a real provider. | Fails. It passes with the same server when nothing is refused. | Passes |
| Another answer from the model | The same server leaves one tool name out of the list. | Fails | Passes |
| The model looks up its notes before it stays silent | The instruction tells the model to keep the list as a fact and to compare each notice with it. | Fails | With the new instruction, passes and calls no tool |
| Lock waits of other files, `sweeper-final-check` | Four connections build and drop schemas with `CREATE INDEX CONCURRENTLY` without a pause. | Fails in some runs | Passes in all runs |
| Lock waits of other files, the eight others | An index build waits for the transaction that the test holds. The statement that the test expects to wait comes later. | The probe says yes too early | The probe says yes only for the test's own statement |
| Too many requests at once | A local token budget stands in front of the provider and refuses what is above it. The eight live files of the issue run together. | Fails, or passes only after a retry | Passes, and nothing is refused |
| Retention after the end of a test | The clean-up step starts one second late. | Fails | Passes |
| Record of a confirmed steer | The worker stores the record two seconds late. | The three steer cases fail | Pass |
| Text rendered after the preview opens | The page handles the opened preview half a second late. | Fails | Passes |
| Chat mounted again after a resize | The page handles a resize 10 to 60 milliseconds late. | Fails in some runs | Passes in all runs |

### Results: refused model requests

Each row is one run of each kind. "Old" is the test on `main`, and "new" is the test on this branch. The old test passed in every row when the server refused nothing. The new tests ask their own scripted model, so the refusing server gets no request from them. That is the fix.

| File and case | Refused | Old | New |
|---|---|---|---|
| `fault-injection-live`, F2 | 6 | Fails: no response in 240 s | Passes |
| `turn-control`, a Stop during a turn | 6 | Fails: `the turn was not retried: Expected 1 but got 2` | Passes |
| `turn-control`, a Stop with a pending steer | 6 | Fails with the same text | Passes |
| `durability`, timer states | 6 | Fails: `waiting` not reached in 30 s | Passes |
| `durability`, memory over three turns | 18 | Fails: time limit | Passes |
| `wait-interrupt` | 12 | Fails: `waiting` not reached, the status is `error` | Passes |
| `cms-seq-nodemap`, turn events | 18 | Fails: time limit | Passes |
| `wait-affinity`, both waits | 12, after the first turn | Fails: `waiting` not reached | Passes |
| `tool-name-collisions` | 12 | Fails: time limit | Passes |
| `reliability-crash`, the tool case | 18 | Fails: no response in 180 s | Passes |
| `chaos`, the delete case | 18 | Fails: time limit | Passes |
| `session-failures`, the lost session | 18 | Fails: time limit | Passes |
| `turn-control-orchestration-live`, the Stop case | 18 | Fails: time limit | Passes |
| `sub-agents/check-agents` | all | Fails with the text of the refusal. With 18 refused it passed. | Passes |
| `sub-agents/child-metadata` | 18 | Fails: no child | Passes |
| `sub-agents/custom-no-skill` | 18 | Fails: no child | Passes |
| `sub-agents/keep-alive-after-task` | 6 | Fails: no child | Passes |
| `model-selection`, same-provider switch | 18 | Fails: time limit | Passes |
| `model-selection`, default model | all | Fails: the test times out after 180 s | Passes |
| `session-policy-behavior`, title | all | Fails: no response in 180 s | Passes |

### Results: the tool list and the second model

These faults were made on purpose. "First version" is the scripted case of this branch before it ran with a GPT name.

| Fault | First version | Now |
|---|---|---|
| A PilotSwarm tool is missing | Fails | Fails |
| A Workflow tool is there while Workflows are off | Fails | Fails |
| `bash` is missing in the request | Fails | Fails |
| `apply_patch` is missing in the request of a GPT model | Passes: it did not check a GPT model | Fails |

With the name `gpt-5.6-terra`, the scripted endpoint gets the same 67 tools as the real model. With another name it gets 68.

| New real-model case | Result |
|---|---|
| In the real-model step, on `gpt-5.6-sol` and on `gpt-6.1-sol` | 20 of 20 pass on each, also with the final, stricter check |
| A proxy drops `store_fact` on the way to the provider | 6 of 6 fail and name `store_fact`, and 3 of 3 with the final check |

The prompt was chosen with one recorded request, sent again and again:

| Prompt and model | Right lists |
|---|---|
| Old prompt, `gpt-5.6-terra` | 9 of 20 |
| New prompt, `gpt-5.6-terra` | 35 of 40 |
| New prompt, `gpt-6.1-sol` | 60 of 60 |
| New prompt, `gpt-5.6-sol` | 30 of 30 |

| The three tests with a second model | Result |
|---|---|
| `PS_TEST_SECOND_MODEL=azure-openai:gpt-6.1-sol` | All pass |
| Without the setting, and no Claude model in the catalog | All fail, as before |
| The same model as the first one | All fail |
| A model that the catalog does not have | The check before the run stops and names the model |

### Results: the other causes

| Cause | Old | New |
|---|---|---|
| `contracts`: the model leaves out one of the tool names | Fails: the lists differ | Passes |
| `contracts` on the real `gpt-5.6-terra`, with an unbroken product | 4 of 10 runs fail: three empty lists, and one without three names | Asks no real model |
| `workflow-notice-empty-answer-real-model`: the model looks up its notes on each repeat | 3 of 3 runs fail: `NOT EXERCISED` | 24 of 24 runs pass, each at the first repeat and without a tool call |
| `sweeper-final-check` beside index builds | 4 of 8 runs fail, both T4 cases | 0 of 8 runs fail |
| `cms-event-type-filter` on a new database, beside schema drops that stay open for 300 ms | 8 of 8 runs fail: `could not open relation with OID` | 0 of 8 runs fail |
| `workflow-definition-test`: the clean-up starts one second late | Fails: `expected 6 to be less than or equal to 5` | Passes |
| `turn-control`, steer during a multi-tool turn: the record is late | Fails: `the run confirmed the steer` | Passes |
| `turn-control`, steer during a long tool call: the record is late | Fails: `confirmed after the tool ended` | Passes |
| `turn-control`, Stop after a steer: the record is late | Fails: `the model answered after the steer: not reached within 180000 ms` | Passes |
| `live-turn.spec.mjs`: the page handles the opened preview late | 3 of 3 runs fail | 3 of 3 pass |
| `chat-calls.spec.mjs`: the page handles a resize 10 to 60 ms late | 15 of 64 runs fail | 64 of 64 pass |

The eight other files with a server-wide lock query, with the index build first and the test's own statement late. "Too early" counts how often the probe said yes while only the index build waited.

| File | Old: too early | Old: the test | New: too early | New: the test |
|---|---|---|---|---|
| `workflow-input-deadlock-retry` | 1 of 1 | Fails: `deadlock detected` | 0 of 1 | Passes |
| `workflow-rerun-start` | 1 of 1 | Fails: `no backend blocked` in 20 s | 0 of 2 | Passes |
| `workflow-session-pair-lock-order` | 1 of 1 | Passes | 0 of 1 | Passes |
| `workflow-semver-reused` | 5 of 5 | Passes | 0 of 9 | Passes |
| `workflow-start-review` | 2 of 2 | Passes | 0 of 2 | Passes |
| `workflow-wait` | 1 of 1 | Passes | 0 of 1 | Passes |
| `workflow-owner-complete-race` | 2 of 2 | Passes | 0 of 2 | Passes |
| `workflow-join-robust`, JK-10 | 5 of 6 | Not comparable | 0 of 1 | Not comparable |

A test that passes after a probe that was too early did not check the order that it names. The delays pushed JK-10 past its own time limit of two seconds, so only its probe counts here. With shorter delays, both versions of JK-10 pass.

An index build waits only for a transaction that uses a snapshot when the build looks. For most of these tests that is a short moment. This explains why two runs beside index builds, without the forced order, showed no failure.

The `cms-event-type-filter` failure depends on the query plan. On a new database, PostgreSQL applied the schema name last, so the old query built the index definitions of every schema. On a database with more tables, it applied the schema name first. There the old test passed 25 of 25 runs beside index builds and quick drops, and 8 of 8 beside the slow drops.

**A flaw in this change, found by its own regression run.** One run of the edited files failed in the `turn-control` case with a steer during a long tool call. With ten copies of that case at a time, 6 of 50 failed. After a steer, the CLI moves the running shell to the background. When the shell ends at once, the CLI adds its own notice after the steer. The script then answered the notice. It now looks for the last prompt of a person.

Then 4 of 60 copies failed in the check of the stored order, which is the same as on `main`. That check is the first new row of `turn-control` in cause 5. With both fixes, 120 copies of the whole file passed, ten at a time.

### Results: the real-model step

**Contention.** The eight live files of the issue ran together, behind a local budget of 300,000 tokens in a minute. They come back evenly, and the headers say when all are free, as with the test account. The local budget counts a little more than the account does, so the account itself refused nothing. "Old" is `main` with eight files at a time. "New" is this branch with its real-model step.

| File | Old: refused requests | Old: failed cases | New: refused requests | New: failed cases |
|---|---|---|---|---|
| `workflow-release-features-real-model` | 64 of 97 | 4 of 5 | 0 | 0 of 5 |
| `workflow-definition-delete-real-model` | 48 of 71 | 1 of 3 | 0 | 0 of 3 |
| `workflow-notice-empty-answer-real-model` | 20 of 25 | 1 of 1 | 0 | 0 of 1 |
| `workflow-default-worker-agent-real-model` | 29 of 76 | 2 of 8 | 0 | 0 of 8 |
| `workflow-session-definitions-real-model` | 15 of 19 | 1 of 1 | 0 | 0 of 1 |
| `session-regen` | 20 of 30 | 0 of 1 | 0 | 0 of 1 |
| `token-manager-new-sessions` | 35 of 44 | 1 of 1 | 0 | 0 of 1 |
| `wait-content-leak` | 12 of 22 | 0 of 3, with up to three attempts | 0 | 0 of 3, with one attempt |
| All | 243 of 384 | 10 of 23 | 0 of 177 | 0 of 23 |

The old run took 19 minutes, and the new one 20.

**A failed case without a refusal.** In an earlier run, `workflow-notice-empty-answer-real-model` failed, and none of the 182 requests was refused. Each of the three repeats took two model requests and gave no text, which is what a tool call does. That run did not record the names of the tools. So the old instruction ran 12 more times. The model kept the list as a fact in three of these runs, and looked it up on a repeat in one. The new instruction rules this out, and the test then passed 24 of 24 times.

**Refusals or another answer?** Some old reports say that the model answered differently, or that no Workflow started. In the old run above, a case of `workflow-default-worker-agent-real-model` failed because no Workflow had started. Requests of that file were refused in the same run. Without refusals, all of its cases passed. One run cannot exclude that a model sometimes answers differently.

**Earlier versions of the gateway.** Two versions before the final one still had a refused request. The second case came in a full run: one request of `workflow-release-features-real-model` was refused. A log between the gateway and the provider then showed the reason. The provider gives its tokens back evenly, about 5,000 in a second. The gateway gave them back per request, a minute later, and more than the provider had taken. The table compares both versions in the whole second step, with the same log.

| | Version before | Final version |
|---|---|---|
| Requests to the model | 375 | 457 |
| Sent when the provider had less room than the request's size | 42 | 0 |
| Lowest balance that the provider reported | -10,863 tokens | 5,803 tokens |
| Refused requests | 1 | 0 |

The log of the version before stops after 24 minutes of its run. In all 156 reports of the first ten minutes, the seconds until all tokens are free fit an even return.

**A tighter budget.** The first version ran with a budget of 200,000 tokens. Nothing was refused, but two cases reached their own time limit of 240 seconds while requests waited. The run was stopped after that. The gateway now sends sooner, and such a failure names the wait. The rule stays: when the provider gives much less than the tests need, they fail.

**Refusals and the list.**

| Check | Result |
|---|---|
| A listed file, and the provider refuses each request | The test fails: `MODEL REQUEST REFUSED (18 while this test ran). 429: forced: exceeded token rate limit` |
| The same file, not in the list | The test fails: `MODEL REQUEST REFUSED (3 while this test ran)`. The message names the list and the scripted model. |
| Native GitHub Copilot path, listed file. The first request is refused, and the second one succeeds. | The test fails: `MODEL REQUEST REFUSED (1 while this test ran)`. Its own checks passed. |
| Native GitHub Copilot path, file not in the list | The test fails with the name of the list. No model request reached the provider. |
| A test reaches its time limit while its request waits for room | Its failure has a second line: `MODEL REQUEST WAITED: while this test ran, one of its requests waited 12 seconds`. A test that waited and passed stays a pass. |

A local server stood in for GitHub Copilot in the two rows of the native path.

**The first eight new real-model cases.** Each one ran three times and passed three times: six in `runtime-paths-real-model`, one in `model-selection` and one in `session-policy-behavior`. The case for the same worker failed at first, because the check read the wrong field of the event. The check is corrected.

The checks of five cases then became stricter, and each passed three times again. The fact check needs the result of the read. The sub-agent check needs the report. The switch check needs the model name in the API usage after the switch. The interrupt check needs a reply that the model itself wrote during the timer. The same-worker check needs the timer that the runtime started, its end, and the answer after that. The switch case also passed with two providers that have one model each.

**A request that still waits when its test ends.** A full run on `2145b9537` had one failure that `main` does not have. `workflow-release-features-real-model` "a live model builds approval and only the owner can answer through the person path" failed with `MODEL_FLUSH_TIMEOUT`. Its Workflow had succeeded.

The recorder of that test gives open requests three seconds at the end. One request had no status, and the log at the provider's side had no line for it. So it still waited in the line of the gateway, and the recorder took it for a stuck call. The line is new in this change, so the failure was too.

| Forced | Recorder before | Recorder now |
|---|---|---|
| The line holds a request for 3.5 seconds while the recorder waits. Then the provider answers. | `MODEL_FLUSH_TIMEOUT` before the request was sent | The answer arrives, and there is no error |
| The same, but the provider never answers | `MODEL_FLUSH_TIMEOUT` before the request was sent | No error in the line. `MODEL_FLUSH_TIMEOUT` three seconds after the request was sent |
| A second request begins while the recorder waits, and gets no answer. The first one ends after 2.3 seconds. | `MODEL_FLUSH_TIMEOUT` after three seconds | The same, with the gateway and without it |

The three seconds did not change. All open requests share them, also one that begins later. Only the time in the line during these seconds is added, for the request that waited. The existing unit test of a stuck request passes without an edit.

The recorder knows the gateway by the address that the setup file gives it. A provider without the gateway never gets the header, also when its address has the same form.

**Other limits that a wait can use up.** A request waits 150 seconds at most. These limits are shorter, and a model must answer within them:

| Limit | Where | If a wait uses it up |
|---|---|---|
| 40 seconds | `session-policy-behavior`, both title cases: the new title | The test fails |
| 60 seconds | The product's request for a title | The product uses its fallback title. The real-model title case then fails. |
| 60 seconds | `allow-duplicate-named-agents`: the first reply of each child | The test fails |
| 90 seconds | `session-regen`: the product's request for the summary | The product then writes the summary without a model. The test may fail. |
| 120 seconds | One turn in `live-plane`, `session-regen`, `turn-control-management` and `wait-content-leak`. The first tool call in `stop-turn-live`. | The test fails |
| 60 seconds | Three Workflow files: the end of the child session. `workflow-default-worker-agent-real-model`: a started Workflow. | No failure. The test reads the row again, or only reports it. |

All other limits for a turn are 180 seconds or longer. The remaining short limits start after the model's answer, or need no model.

These limits did not change. In that full run, the first request in the line waited 17.8 seconds at most, and 95 of 100 waited 8 seconds or less. If one of these tests fails and its request waited 10 seconds or more, the failure says so.

**The first full run on this branch**, before the review: 51 files of the second step in 30 minutes, with no refused request. The other 456 files took 43 minutes. It had 19 failures. Of these, 16 belong to issue 595 or need a Claude model.

The other three were in `worker-provider-lifecycle`, and this change caused them. The setup file used `fetch`, which left a timer in the test process, and that test counts timers. The setup file now uses a plain HTTP request, and the test passes in the suite's configuration. The three full runs of the acceptance came later, on `bd867a32a` and `6c0d54454`. The report lists the commit for each of these three runs.

### Results: the scripted tests check what they claim

| Forced fault | Check without the fix | Check now |
|---|---|---|
| After a switch to another provider, the worker keeps the credential of the first one | Both "Cross Provider" cases pass | Both fail: `Expected "scripted-other:scripted-model" but got "scripted:scripted-model"` |
| One test ends between the request of another one and its check | The request is gone | `scripted-suite.test.js` passes |
| Two answers arrive in the other order, with 100,000 tokens left | A request of 150,000 goes out | It waits until the minute is over |
| An answer has no rate headers, with 10,000 tokens left | A request of 40,000 goes out | It waits until the minute is over |
| Three requests of 40,000 tokens are a minute old, and the provider reports 6,939 left | A request of 60,953 goes out at once | It goes out 10.9 seconds after the report |
| The provider needs six minutes to give all tokens back, with 50,000 left | A request of 100,000 goes out after 60 seconds, with 91,551 back | It goes out after 73 seconds. A request of 200,000 is not sent, and its wait ends at 150 seconds. |
| A stream ends its lines in CR, or a JSON answer has blank lines, and the next request succeeds | The refusal is not in the report | It is in the report. In a stream, that is so while the stream is still open. |
| An answer with status 200 begins with a byte order mark and has the refusal in its first event | The refusal is not in the report | It is in the report. The client gets the same bytes. |
| Requests on their way are not taken off the balance | The simulated providers refuse a request in schedules 2 and 17 | No refusal in 500 schedules for each provider |
| The model is quiet on the first notice, and not on a repeat | The notice test passes | It fails |
| A stream with status 200 has the rate-limit error of another provider, and the next request succeeds | Four of nine forms leave the report empty | All of them are in the report |
| `PILOTSWARM_COPILOT_INTEGRATION_ID` has another value, and Copilot refuses a request that must work | The refusal is not in the report | It is in the report |
| The model gives no reply to the message that interrupts its timer, and the runtime writes one | The live timer case passes | It fails |
| The model asks for a timer, and the runtime never starts it | The live same-worker case can pass | It fails |
| Copilot has a token only in the model catalog | The live switch case finds no second model | It finds the Copilot model |
| Other transactions hold 30 older snapshots | `lock-waits.test.js` reaches its limit of 60 seconds | It passes, 3 of 3 |
| The turn that starts a child ends between the client's look at the last reply and its next send | `check-agents` fails: it reads `Started.` | `check-agents` passes |

The four rows about a live case were forced in unit tests of its check, with the events or the catalog of that situation.

The model-switch cases now wait for the end of the automatic continuation before they send the next prompt. With the continuation 8 seconds late, the earlier version passed too, because the call before it already waited. So this wait is a clearer check, not the fix of a seen failure.

## Each edited test

[design-spec.md](design-spec.md), section (i), lists each edited test with its old check, its new check and its cause. Section (e) names the real-model test that remains for each thing the model did.

## New tests

| Test | What it proves |
|---|---|
| `runtime-paths-real-model.test.js` | The provider accepts every worker tool. Each tool of the session reaches the model. A real model finds an always-on tool, answers during a timer, and asks for a wait that keeps its worker. It asks the user, reads a steer, and checks on a sub-agent. That the session keeps its place is proven by `wait-affinity`, which compares its affinity key before and after the wait. |
| `model-selection` "A Real Model Calls the Tool" | A real model calls `set_session_model` with the exact id, and the next turn runs on that model. |
| `session-policy-behavior` "Named Agent Title Comes From a Real Model" | A real model writes the title. The fallback title does not count. |
| `lock-waits.test.js` | An index build that waits for the test's transaction does not count. The statement that needs the row does. |
| `scripted-suite.test.js` | A test keeps its requests when another test of the file ends. The script answers a steer also when the CLI adds a notice about a shell after it. |
| `tool-results.test.mjs` | A fact counts as read back only when a later read returned the stored value. A child counts as checked only when a report has its id and status. The right word in the reply is not enough. A request for a timer is not a timer that ran. A reply that the runtime wrote is not the model's. A quiet first notice is not a quiet repeat. An answer counts as a list of tools only when it is one. |
| `switch-target.test.mjs` | A live switch works with two providers that have one model each. A GitHub Copilot model counts when its catalog entry or the worker has a token. |
| `real-model-step.test.mjs`, the list | Every listed file exists. The two steps cover all files once. Each `*-real-model` file and each opt-in live file is in the list. |
| `real-model-step.test.mjs`, refusals | A refusal counts once, also when a later request succeeds, when the answer breaks off, and inside a stream. The error forms of OpenAI, Azure and Anthropic count. A quoted refusal does not count. The expected answer to a request without the integration id does not count, and the same text on any other request does. |
| `real-model-step.test.mjs`, the recorder | A request that waits in the line when its test ends gets its answer, without an error. A request that was sent and gets no answer is an error after three seconds. A request that begins later has only the rest of the three seconds, with the gateway and without it. The gateway tells the begin and the end of a wait, and nothing when there is room. No provider gets the header. |
| `real-model-step.test.mjs`, addresses | Azure addresses with and without a deployment reach the same path as before. A catalog with a decision provider still loads. A catalog that cannot be read stops the run. |
| `real-model-step.test.mjs`, the line | The clock is controlled. A request waits for room. Small requests do not overtake a large one. A wait that is too long ends by name. Tokens come back as the provider reported it, in the header forms of OpenAI, Azure and Anthropic. Answers in another order, answers without headers and closed requests do not bring tokens back. When the provider gives no time for the return, the line goes on when the report is a minute old. |
| `real-model-step.test.mjs`, three simulated providers | One gives its tokens back evenly in a minute, one in two minutes, and one counts a request for a minute. Each runs 500 schedules of ten minutes with random sizes and times, missing headers, closed requests and failed requests. The queue never sends more than the provider has left. With the two providers that need one minute, no request waits too long. |

## Three more files to watch

Three files that the issue does not list have failed before with eight workers. This change does not edit them, because they are outside the approved list. Each full run for the acceptance reports whether each file passed.

| File in `packages/sdk/test/local` | Earlier symptom | Step of the suite |
|---|---|---|
| `inspect-tools.test.js` | The deadline for a child session passed | Real-model step |
| `smoke-api.test.js` | Time limit | Real-model step |
| `workflow-loop-limits.test.js` | A wrong number of ticks | First step |

If one of them fails, the report gives the cause, the evidence and the proposed lines. That run does not count as clean. A second run is not an explanation.
