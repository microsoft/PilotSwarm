# Implementation: issue 597

The change edits tests, test helpers, test configuration and two contributor documents. No product file changes. The steps are in the order in which they can be reviewed.

## Step 1: a scripted model for a whole file

New file: `packages/sdk/test/helpers/scripted-suite.mjs`. It uses `startScriptedModel` from `scripted-model.mjs`, which does not change.

| Export | What it does |
|---|---|
| `startScriptedCatalog(label, opts)` | Starts the server and writes a model catalog that names it. The catalog is the process's catalog until `close()`. |
| `useScriptedModel(import.meta.url, opts)` | The same for each test of a file. After each test it restores the first responder. The requests stay recorded until the file ends, so a test selects its own by prompt. |
| `scriptedModelOfFile(label, opts)` | The steps of `useScriptedModel` without the Vitest hooks, for the test of the helper. |
| `providerOfRequest(record)` | The provider whose credential a recorded request carried. |
| `answersFor({ "part of the prompt": [step, step] })` | A responder. The first entry whose text is in the prompt answers. |
| `withoutCliNotices(body)` | The request without what the Copilot CLI adds by itself: a notice that a background shell ended, and its own call to read that shell. `answersFor` uses it, so a notice after a steer does not hide the steer. |
| `SCRIPTED_MODEL_REF` | The model's name, `scripted:scripted-model`. |

A prompt or step without an entry gets HTTP status 400 with a message, so the turn fails. It never gets a default answer.

A worker process that a test forks inherits the catalog, because it is an environment variable.

## Step 2: tests that do not prove anything about a model

Each file calls `useScriptedModel` and gives its answers. The test bodies stay as they were, except for the checks that are now exact. `design-spec.md`, section (i), lists each test.

Tests of a `describe.concurrent` file share one scripted model. That is why its requests stay recorded. `sub-agents/check-agents` waits for the reply to the request that carries the result of `check_agents`, not for the next reply.

`model-selection` and `session-policy-behavior` mix both kinds. Only the scenarios that do not need the model call `startScriptedCatalog`. The model-switch scenarios get two scripted providers with different credentials, so a request shows which provider the worker used. Before, the cross-provider scenarios returned early when the catalog had one provider.

## Step 3: the tool list

`contracts.test.js`: the case "LLM Sees Exact Always-On Toolset" becomes "Model Request Carries Exact Always-On Toolset". It compares the tools of the recorded request with the session's tool metadata, on two turns.

The case runs twice, because the Copilot CLI picks its own editing and search tools by the name of the model:

| Model name | Tools of the CLI | Not declared |
|---|---|---|
| `gpt-5.6-terra` | `apply_patch`, `rg` | `create`, `edit`, `grep` |
| `scripted-model` | `create`, `edit`, `grep` | `apply_patch`, `rg` |

The scripted endpoint serves both names. `apply_patch` has the type `custom` in the request, and all other tools have the type `function`. The test reads both.

The list of tools that the tested sessions must declare gets seven more names, such as `set_session_model` and `use_package`. Before, such a tool could be missing in both the metadata and the request, and the test passed.

`runtime-paths-real-model.test.js`: the new case "repeats every tool that the session gave it" asks a real model for the list. The request check shows what leaves the worker. This case shows that the tools reach the model through its provider. `listedToolNames` in `helpers/tool-results.mjs` reads the answer. The whole answer must be one JSON array, also in a code fence. It accepts the prefix `functions.` and ignores the wrapper `parallel`.

`workflow-notice-empty-answer-real-model.test.js`: the instruction to the model gets one more sentence. It says: "Compare it with the list earlier in this conversation, and call no tool." The quiet answer must now be to a repeat. Before, a quiet answer to the first notice was enough. The other checks do not change. The receipt and the failure message also name the tools that the model called.

## Step 4: waits of the test's own

New file: `packages/sdk/test/helpers/lock-waits.mjs`, with one SQL condition:

```sql
wait_event_type = 'Lock' AND wait_event <> 'virtualxid' AND $1 = ANY(pg_blocking_pids(pid))
```

A statement that needs a row or a table of the test waits with the event `transactionid`, `tuple`, `relation` or `advisory`. `CREATE INDEX CONCURRENTLY` waits with the event `virtualxid`.

`sweeper-final-check` has the condition inline, because a unit test runs its probe function on its own. These files import it: `workflow-input-deadlock-retry`, `workflow-session-pair-lock-order`, `workflow-semver-reused`, `workflow-start-review`, `workflow-wait`, `workflow-owner-complete-race`, `workflow-rerun-start` and `workflow-join-robust`. `workflow-agent-memory-worker` already looks for its own schema in the query text.

`cms-event-type-filter.test.js` reads `pg_index` for `to_regclass` of its own table.

## Step 5: waits for the event

| File | Event |
|---|---|
| `turn-control.test.js`, three steer cases | The record of the confirmed steer. The order comes from the messages of the model request, because the worker stores that record without waiting for it. |
| `workflow-definition-test.test.js`, one retention case | The list of tests is at most as long as the kept number. The case after it already waits in this way. |
| `live-turn.spec.mjs` | The last line of the preview is on the page. |
| `chat-calls.spec.mjs` | Both calls are visible in the new layout, after the closed groups are opened again. |

## Step 6: the real-model step

| File | Role |
|---|---|
| `packages/sdk/test/real-model-files.json` | The files that call a real model. |
| `packages/sdk/vitest.suite.config.js` | Two Vitest projects. `local` runs all other files with the usual number of workers. `real-model` runs after it, with at most two workers. |
| `packages/sdk/test/helpers/model-gateway.mjs` | An HTTP server between the test files and the providers. It keeps the path and the query of each provider's address, because the registry reads them. |
| `packages/sdk/test/helpers/model-access.global.mjs` | Starts one gateway for each project. A model catalog that cannot be read stops the run. |
| `packages/sdk/test/helpers/model-access.setup.mjs` | Puts the gateway in the file's model catalog, and in `COPILOT_API_URL` for the native GitHub Copilot path. After each test it asks for a report and fails the test if a request was refused. |
| `packages/sdk/test/helpers/real-model-recorder.mjs`, an existing helper | Two test files record their model requests with it. At the end of a test it gives open requests three seconds. All of them share the same three seconds, also one that begins later. Only the time that a request waits in the line of the gateway is added for that request. The recorder knows the gateway by `PS_TEST_MODEL_GATEWAY_URL`, which the setup file sets. |
| `scripts/run-tests.sh` | Passes `--config vitest.suite.config.js` for the SDK phase. |

What the gateway does with a request:

| Project | State | Action |
|---|---|---|
| `local` | any | Answers a model request with status 400 and the name of the list. The test fails. |
| `real-model` | The budget has room, or is not known yet | Sends the request once. |
| `real-model` | The budget has no room, or another request waits | Waits in line, first come, first served. No later request overtakes the first one. While it waits, a late answer to an earlier request can move the estimate of the room up or down. |
| `real-model` | The test fails, and one of its requests waited 10 seconds or more | Adds `MODEL REQUEST WAITED` and the number of seconds to the failure. A test that passes is not changed. |
| `real-model` | No room in 150 seconds | Does not send the request. Answers with status 400 and records that reason for the file. |
| `real-model` | The provider answers 401, 403, 429, 503 or 529 | Records a refusal for the file when the status arrives. Passes the answer on. |
| `real-model` | The answer has status 200, and an event in it has an error object. The error names a rate, a quota, missing capacity or a refused credential. | The same, when the event arrives. The gateway parses each event, and its lines can end in LF, CR LF or CR. A byte order mark at the start is skipped. An answer that is no event stream is parsed as a whole. Text of the model that quotes an error is a string there, so it does not count. |
| both | A request that uses no model, for example a model list | Passes it on. |
| both | The request has the header `x-tell-when-sent`. Only the recorder sends it. | Answers with the interim status 102 when the request has to wait in the line, and again when it goes to the provider. A request that does not wait gets none. Removes the header. |
| `real-model` | GitHub Copilot answers 403 that it does not offer the model to this client | A refusal, with one exception. Two opt-in live files send one request without the integration id, to see this answer. Only that request is no refusal. Each file has its own path and its own usual id, and `PILOTSWARM_COPILOT_INTEGRATION_ID` changes the id of `copilot-integration-id-live` only. |

Each model has its own budget. It starts from what the provider reported as left:

| Case | Rule |
|---|---|
| Answers of requests that overlapped arrive in any order | Any of them can be the one that the provider counted last, so the lowest report counts. While the report of a request that was sent after an answer counts, it replaces the report of that answer. |
| An own request has no answer yet, or its answer has no rate headers | Its tokens stay off the budget while no report that counts surely contains it, for a minute after its answer. The time is longer when the last report says that a whole limit needs longer. |
| Time passes after a report | The provider also reports in how many seconds all tokens are free. The gateway adds the missing tokens evenly over that time, and never faster than the limit in a minute. |
| The report has no number of seconds | Nothing comes back until the report is a minute old. |
| The report is a minute old, or older when the provider needs longer to give all tokens back | The whole limit is free, less the own requests that still count. |

Sizes are estimates. In 525 measured requests, a token had 4.6 to 5.8 bytes. The gateway counts four bytes for a token. The test provider takes less than that off its balance, because it counts repeated text only in part.

## Step 7: the six retries

| Test | Cause | Now |
|---|---|---|
| `model-selection`: "LLM Tool, Same Provider" | Refused requests | Scripted model, no retry |
| `model-selection`: "Control Plane, Cross Provider" | Refused requests | Scripted model with two providers, no retry |
| `model-selection`: "Default Model Recorded" | Refused requests | Scripted model, no retry |
| `model-selection`: "Management List Models Includes Reasoning Metadata" | None: it calls no model | No retry |
| `session-policy-behavior`: "Named Agent Title Preserved After Summarization" | Refused requests | Scripted model, no retry |
| `wait-content-leak`: three scenarios with one setting | Refused requests | Real model, in the real-model step, no retry |

## Step 8: the second model of three tests

`helpers/fixtures.js`: `TEST_CLAUDE_MODEL` becomes `TEST_SECOND_MODEL`. It takes `PS_TEST_SECOND_MODEL`, or else chooses as before: `claude-sonnet-5`, or else the first Claude model of a provider that is not GitHub Copilot. `PS_TEST_FORCE_MODEL` still wins over both.

`scripts/test-model-summary.mjs` stops a run when the catalog does not have the named model. `scripts/run-local-test-baseline.mjs` records the setting with the others.

## Step 9: documents

`docs/developer/contributing/local-ci-and-tests.md` has a new section, "When a test may call a real model". The `add-test` skill asks the same question first, and its example uses the scripted model. The guide also names `PS_TEST_SECOND_MODEL` and what a run with it does not show.
