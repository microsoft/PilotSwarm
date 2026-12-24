# Implementation: issue 597

The change edits tests, test helpers, test configuration and two contributor documents. No product file changes. The steps are in the order in which they can be reviewed.

## Step 1: a scripted model for a whole file

New file: `packages/sdk/test/helpers/scripted-suite.mjs`. It uses `startScriptedModel` from `scripted-model.mjs`, which does not change.

| Export | What it does |
|---|---|
| `startScriptedCatalog(label, opts)` | Starts the server and writes a model catalog that names it. The catalog is the process's catalog until `close()`. |
| `useScriptedModel(import.meta.url, opts)` | The same for each test of a file. After each test it restores the first responder and forgets the requests. |
| `answersFor({ "part of the prompt": [step, step] })` | A responder. The first entry whose text is in the prompt answers. |
| `SCRIPTED_MODEL_REF` | The model's name, `scripted:scripted-model`. |

A prompt or step without an entry gets HTTP status 400 with a message, so the turn fails. It never gets a default answer.

A worker process that a test forks inherits the catalog, because it is an environment variable.

## Step 2: tests that do not prove anything about a model

Each file calls `useScriptedModel` and gives its answers. The test bodies stay as they were, except for the checks that are now exact. `design-spec.md`, section (i), lists each test.

The requests of a file stay recorded until the file ends, because tests of a `describe.concurrent` file share one scripted model. A test selects its requests by prompt. `sub-agents/check-agents` waits for the reply to the request that carries the result of `check_agents`, not for the next reply.

`model-selection` and `session-policy-behavior` mix both kinds. Only the scenarios that do not need the model call `startScriptedCatalog`. The model-switch scenarios get two scripted providers with different credentials, so a request shows which provider the worker used. Before, the cross-provider scenarios returned early when the catalog had one provider.

## Step 3: the tool list

`contracts.test.js`: the case "LLM Sees Exact Always-On Toolset" becomes "Model Request Carries Exact Always-On Toolset". It compares the tools of the recorded request with the session's tool metadata, on two turns.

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
| `workflow-definition-test.test.js` | The list of tests is at most as long as the kept number. Two cases share the function `testsAfterRetention`. |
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
| `scripts/run-tests.sh` | Passes `--config vitest.suite.config.js` for the SDK phase. |

What the gateway does with a request:

| Project | State | Action |
|---|---|---|
| `local` | any | Answers a model request with status 400 and the name of the list. The test fails. |
| `real-model` | The budget has room, or is not known yet | Sends the request once. |
| `real-model` | The budget has no room, or another request waits | Waits in line, first come, first served. While the first one waits, no later one goes. It goes a minute after the last answer at the latest. |
| `real-model` | The test fails, and one of its requests waited 10 seconds or more | Adds `MODEL REQUEST WAITED` and the number of seconds to the failure. A test that passes is not changed. |
| `real-model` | No room in 150 seconds | Does not send the request. Answers with status 400 and records that reason for the file. |
| `real-model` | The provider answers 401, 403, 429, 503 or 529, or a stream has a rate-limit error | Records a refusal for the file when the status or the event arrives. Passes the answer on. |
| both | A request that uses no model, for example a model list | Passes it on. |
| both | GitHub Copilot answers that it does not offer the model to this client | Passes the answer on. It is no refusal: a live test asks for it. |

The budget is the number that the provider's last answer reported as left, less the size of the requests on their way. The tokens of an own request are free again a minute after it was sent. The whole limit is free a minute after the last answer. Each model has its own budget.

Sizes are estimates. In 525 measured requests, a token had 4.6 to 5.8 bytes. The gateway counts four bytes for a token that it needs, and six for one that comes free.

## Step 7: the six retries

| Test | Cause | Now |
|---|---|---|
| `model-selection`: "LLM Tool, Same Provider" | Refused requests | Scripted model, no retry |
| `model-selection`: "Control Plane, Cross Provider" | Refused requests | Scripted model with two providers, no retry |
| `model-selection`: "Default Model Recorded" | Refused requests | Scripted model, no retry |
| `model-selection`: "Management List Models Includes Reasoning Metadata" | None: it calls no model | No retry |
| `session-policy-behavior`: "Named Agent Title Preserved After Summarization" | Refused requests | Scripted model, no retry |
| `wait-content-leak`: three scenarios with one setting | Refused requests | Real model, in the real-model step, no retry |

## Step 8: documents

`docs/developer/contributing/local-ci-and-tests.md` has a new section, "When a test may call a real model". The `add-test` skill asks the same question first, and its example uses the scripted model.
