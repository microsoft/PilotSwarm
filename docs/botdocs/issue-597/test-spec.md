# Tests: issue 597

This issue is about tests only. There is no product fix, so the rule that a new test fails before the fix does not apply. Instead, the cause is forced on purpose. The old test then fails, and the new test passes. The results are in [implementation-report.md](implementation-report.md).

## Commands

Set `DATABASE_URL` to a disposable PostgreSQL 16 server with `max_connections` of 1,500 or more, and `PS_MODEL_PROVIDERS_PATH` to a model catalog. Run from the root of the repository.

| What | Command |
|---|---|
| Unit tests of the real-model step | `node --test packages/sdk/test/unit/real-model-step.test.mjs` |
| All unit tests | `npm run test:unit --workspace=pilotswarm-sdk` |
| The tests that moved to the scripted model | `cd packages/sdk && npx vitest run test/local/fault-injection-live.test.js test/local/turn-control.test.js test/local/durability.test.js`, and the other files of the first table below |
| The real-model step alone | `cd packages/sdk && npx vitest run --config vitest.suite.config.js --project real-model` |
| The browser cases | `cd packages/app && npx playwright test --config=web/playwright.config.mjs live-turn.spec.mjs chat-calls.spec.mjs` |
| The full suite | `./scripts/run-tests.sh` |

## How each cause is forced

| Cause | How it is forced | Expected: old test | Expected: new test |
|---|---|---|---|
| Refused model request | A local server refuses the first 6, 12 or 18 requests with status 429. Then it gives the answers that the test needs. No request goes to a real provider. | Fails. It passes with the same server when nothing is refused. | Passes |
| Another answer from the model | The same server leaves one tool name out of the list. | Fails | Passes |
| Lock waits of other files | Four connections build and drop schemas with `CREATE INDEX CONCURRENTLY` without a pause. | `sweeper-final-check` fails in some runs | Passes in all runs |
| Retention after the end of a test | The clean-up step starts one second late. | Fails | Passes |
| Text rendered after the preview opens | The page handles the opened preview half a second late. | Fails | Passes |
| Chat mounted again after a resize | The page handles a resize 10 to 60 milliseconds late. | Fails in some runs | Passes in all runs |

## Each edited test

"Scripted" means that the test now uses the scripted model. The worker, PostgreSQL, Duroxide and the Copilot CLI are the same as before. Every check that is not in the table is unchanged.

| File | What it proves | Old check | New check | Reason |
|---|---|---|---|---|
| `fault-injection-live` | A worker dies at a named point, and the next one continues without a second save | Each reply is not empty. Versions are exactly 1, 2, 3. | Scripted. Replies are `4`, `6`, `10`. Versions as before. | 1 |
| `turn-control` | Stop and Steer during a turn of the real CLI | Reply to the next prompt is not empty. Outcomes and counts of events. | Scripted. The reply is `NEXT`. Outcomes and counts as before. Three steer cases also check that a model request carries the steer and that the answer to it is in the transcript. | 1 |
| `durability` | Timers, a question to the user, memory over three turns | Replies contain `10`, `Berlin`, `Tokyo` or `million`, `4` or `four` | Scripted. The replies are exact. The city comes from the user's answer, and the remembered number comes from the conversation in the request. | 1 |
| `cms-seq-nodemap` | Events of a turn, their order and their worker | A reply exists. `assistant.message` comes before the end of the turn, if there is one. | Scripted. The reply is exact. `assistant.message` must exist. | 1 |
| `wait-interrupt` | A message during a timer gets its reply before the timer goes on | The reply is not empty | Scripted. The reply is exact, in the transcript and in the latest response. | 1 |
| `wait-affinity` | A long wait keeps or changes the worker | Replies contain `ready` and `done` | Scripted. The replies are exact. | 1 |
| `tool-name-collisions` | The CLI accepts all worker tools | The reply has no collision error | Scripted. The reply is exact, and the request carries every worker tool. | 1 |
| `reliability-crash` | A session continues on another worker | Replies are not empty, or contain `30` and `300` | Scripted. The replies are exact. The numbers come from the tool's result. | 1 |
| `chaos` | A session survives worker restarts and a delete | Replies are not empty, or contain `6` | Scripted. The replies are exact. | 1 |
| `session-failures` | A session recovers after a loss of its state | Replies are not empty, or contain the code | Scripted. The replies are exact. The code comes from the conversation in the request. | 1 |
| `turn-control-orchestration-live`, one case | A Stop ends a turn and keeps the schedule | Events and state | Scripted. Same checks. The name no longer says "real model". | 1 |
| `sub-agents/check-agents` | `check_agents` reports a child | No check of the report | Scripted. One child exists. The report has its id and its status. | 1 |
| `sub-agents/child-metadata` | What the catalog stores for a child | Row and descendants | Scripted. Same checks. | 1 |
| `sub-agents/custom-no-skill` | A child without an agent name | Row without an agent id | Scripted. Same checks. | 1 |
| `sub-agents/keep-alive-after-task` | A child stays alive after its task | At least two replies | Scripted. Same check, and the two replies are exact. | 1 |
| `model-selection`, six cases | A model switch, a refused switch, the default model | Replies exist. State, events and turn records. The cross-provider cases returned early with one provider. | Scripted with two providers. The reply is exact, and the request names the target model. The cross-provider cases always run. No retry. | 1 |
| `model-selection`, "Management List Models" | The model list has the reasoning data | Same | Same. No retry. | 1 |
| `session-policy-behavior`, title case | The title keeps the agent's prefix | The title starts with `Alpha:` and is not the first one | Scripted. The title is `Alpha: Database Migration Strategies`. No retry. | 1 |
| `wait-content-leak` | A real model gives the content after a wait | Same, up to three attempts | Same, one attempt | 2 |
| `contracts`, tool list | The model gets exactly the always-on tools | A model's list of names equals the session's metadata, on two turns | The list in the model request equals the session's metadata, on two turns. New name: "Model Request Carries Exact Always-On Toolset". | 3 |
| `contracts`, other model cases | Tools by name, per session, after an eviction, for a named agent; the base prompt | A tool was called, and the reply contains its result. "Mode Replace Keeps Base Prompt" had no check. | Scripted. Same checks, and both results of the second case. The base-prompt case checks the prompt in the request. | 1 |
| `sweeper-final-check` | The Sweeper refuses at once and never waits | Nobody waits for the holder's transaction | Nobody waits for a lock that the holder has | 4 |
| `workflow-input-deadlock-retry`, `workflow-session-pair-lock-order`, `workflow-semver-reused`, `workflow-start-review`, `workflow-wait`, `workflow-owner-complete-race`, `workflow-rerun-start` | The order of two transactions | Someone waits for the holder's transaction | Someone waits for a lock that the holder has | 4 |
| `workflow-join-robust`, JK-10 | A contender waits over the deadline | Any connection of the database waits for a lock | Someone waits for a lock that the holder has | 4 |
| `cms-event-type-filter` | The index exists | One row of `pg_indexes` | One row of `pg_index` for the test's own table | 4 |
| `workflow-definition-test` | Only the newest five test runs stay | The list, read once, has at most five | The list has at most five within 15 seconds, as in the case after it | 5 |
| `live-turn.spec.mjs` | A preview is compact and scrolls | Sizes, read once the box is visible | Same, read once the last line is in the box | 5 |
| `chat-calls.spec.mjs` | Two calls stay on one line at each width | The groups are opened once, then the layout is checked for 5 seconds | The closed groups are opened before each look. Same layout check, same 5 seconds. | 5 |

The numbers in the last column are the causes in [design-spec.md](design-spec.md), section (d).

## New tests

| Test | What it proves |
|---|---|
| `runtime-paths-real-model.test.js` | A real model finds an always-on tool, answers during a timer, asks the user, and reads a steer. |
| `real-model-step.test.mjs` | Every listed file exists. The two steps cover all files once. The gateway refuses an unlisted file, reports a refusal once, never sends a request twice, and makes a request wait for room. |

## Three more files to watch

Three files that the issue does not list have failed before with eight workers. This change does not edit them, because they are outside the approved list. Each of the three full runs reports whether each file passed.

| File in `packages/sdk/test/local` | Earlier symptom | Step of the suite |
|---|---|---|
| `inspect-tools.test.js` | The deadline for a child session passed | Real-model step |
| `smoke-api.test.js` | Time limit | Real-model step |
| `workflow-loop-limits.test.js` | A wrong number of ticks | First step |

If one of them fails, the report gives the cause, the evidence and the proposed lines. That run does not count as clean. A second run is not an explanation.
