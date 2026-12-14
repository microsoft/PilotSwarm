# Test Spec: Record and Show a Session's First Prompt

**Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc`. **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513). **Design:** [design-spec.md](design-spec.md).

Six new test files prove the fix. Each regression case fails on the base and passes with the fix. The existing test files that cover the touched code run unchanged. No existing test, fixture or snapshot is edited.

## Terms

| Term | Meaning |
|---|---|
| Regression case | A new case that fails on the base, for the stated reason |
| Guard case | A new case that passes on the base and with the fix. It pins behavior that must not change. |
| Harness | `makeRunTurnHarness`: the real `runTurn` activity with a fake model session and a fake catalog. It needs no database and no model. |
| Native fixture | `intakeNativeCase`: the session orchestration on the native duroxide runtime, the real worker activities and the real CMS. Only the model session and the session manager are doubles. |
| Scripted worker | `withScriptedModel`: a full worker with PostgreSQL, duroxide and the Copilot CLI. Only the model's answers are scripted. |
| Later attempt | A retry, or the fresh attempt after a lossy handoff. Orchestration 1.0.88 gives it the sender and the `bootstrap` flag. One that 1.0.87 or older built has no flag. |
| Before | The head before the orchestration kept the flag, `9f31fc9b`. There the worker read the transcript to place a later attempt. |

## Environment

All commands run on the dev pod, in the worktree `/workspace/tasks/pilotswarm-issue-513`. No test needs a model or a browser.

The harness, UI and dump tests need no database. The native-fixture and scripted-worker tests, and some existing cases, need PostgreSQL. A disposable PostgreSQL 16 serves them. It runs under `/workspace/pg/pilotswarm-issue-513` on port 55613, with trust authentication on the loopback address only.

```bash
source /workspace/env.sh
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
cd /workspace/tasks/pilotswarm-issue-513
export DATABASE_URL=postgresql://postgres@127.0.0.1:55613/postgres
```

## New tests: the worker records the opening prompt

File `packages/sdk/test/local/opening-prompt-record.test.js`. It drives the real `runTurn` activity through the harness. The first-attempt cases read the records passed to turn start. The later-attempt cases use a fake catalog that keeps events as the real one does. Its turn start writes a record without ids only for a turn above the highest started one.

The later-attempt inputs are the shapes that orchestration 1.0.88 sends. The native-fixture test below proves those shapes.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-record.test.js
```

The first table holds the cases of a first attempt. Each regression case fails on the base.

| Case | Kind | Input | Expected |
|---|---|---|---|
| A spawn's task is recorded | Regression | `bootstrap: true`, agent sender, `Review the schema for races.` | One `user.message` record with the content, the sender and `bootstrap: true` |
| Each start path's sender is recorded | Regression | The senders of the four start paths and the distiller seed | One marked record each, with that sender |
| The system note stays first | Regression | An opening prompt with a turn system note | `system.message`, then the marked `user.message` |
| The older activity name writes it too | Regression | The same input on `runTurnV3` | The harness catalog receives the marked record |
| Runtime bootstrap prompts stay out | Guard | `Continue on gpt-5.` with no sender; the internal wake-up text with a system sender; the carried-steers wake | No prompt record |
| A held session's wake-up records nothing | Guard | The internal wake-up text, `stashedPrompts` holding the kickoff, a system sender | No prompt record |
| A person's prompt has no marker | Guard | No `bootstrap`, a person's sender | One record without a `bootstrap` key |
| The truth table of `isSessionOpeningPrompt` | Regression | The table of step 1a of the implementation spec | As listed |

The second table holds the later attempts. "Before" is the result on `9f31fc9b`, with the same input.

| Case | Input | Expected | Before |
|---|---|---|---|
| A retry records it when attempt 1 threw before turn start | Flag, sender, `retryCount: 1`, turn 0 | One marked record | Fails: no record |
| A retry after a throw that followed turn start | Attempt 1, then two retries at turn 0 | One marked record in all | Passes |
| A retry after a returned error | Attempt 1, then retries at turns 1 and 2 with `promptRecorded` | One marked record in all | Passes |
| The fresh attempt after returned errors | Attempt 1, three retries, a handoff event, then retry count 0 at turn 4 with `promptRecorded`; then a repeat at turn 5 | One marked record; the repeat adds one without the marker | Fails: two records |
| The fresh attempt after thrown attempts | Retry count 0 at turn 0, with and without a started turn | One marked record in both | Passes |
| Audit finding 1a: a repeat after another prompt's handoff | Attempt 1 completes; a handoff event with no later turn; the same text and sender, no flag, turn 1 | The marked record, then one without the marker | Fails: the repeat is skipped |
| Audit finding 1b: never twice, and no transcript read | The catalog's transcript read throws; attempt 1, a thrown retry, a returned retry, a handoff, the fresh attempt | One marked record; the read is never called | Fails: two records |
| The same text with no handoff is a new message | Attempt 1, then the text again at turns 1 and 2 | The marked record, then two without the marker | Passes |
| The worker's own lossy replay changes nothing | Attempt 1, a worker replay event, the text again | The marked record, then one without the marker | Passes |
| No turn control: first attempt only | `runTurnV3`: attempt 1, a retry, a fresh attempt | One record, from attempt 1 | Fails: the fresh attempt records a second one |

The third table is the known limit: a later attempt that 1.0.87 or older built has the sender and no flag.

| Case | Input | Expected | Before |
|---|---|---|---|
| Its retry after a recorded attempt | Attempt 1, then a retry with no flag at turn 1 | One marked record | Passes |
| Its retry after an attempt that failed before the record | A retry with no flag at turn 0 | No record, and no transcript read | Fails: the transcript rule records it |
| Its fresh attempt after a lossy handoff | Attempt 1, three retries with no flag, a handoff, then no flag and retry count 0 at turn 4 | The marked record and a second copy without the marker | Fails: the transcript rule skips it |

The last table holds the ordinary messages of an agent.

| Case | Input | Expected | Before |
|---|---|---|---|
| A later agent message | Attempt 1, then `Also check the indexes.` from `parent agent` | The marked record, then one without the marker | Passes |
| The same text from another sender stamp | Attempt 1, then the task text from `parent agent` | Two records; the second has no marker | Passes |
| An agent message's retry | Attempt 1, then a retry of an agent's message | One marked record in all | Passes |
| A plain first message of a session | An agent's plain message, turn 0, no message before it | One record with no marker | Fails: the marker |
| An agent repeats its first message | `Run the next cycle.` three times into a session with no message | Three records with no marker, and no transcript read | Fails: the first has the marker |
| Notices, prompts with ids and a person's prompt | A session message, a child update, a prompt with an id, a person's prompt, a prompt with no sender | One record each, no marker, no transcript read | Passes |
| The transcript helpers are gone | The exports of `session-proxy.ts` | `mayRerunOpeningPrompt` and `openingPromptRerunState` are undefined | Fails |

## New tests: the real orchestration sends the later attempts

File `packages/sdk/test/local/opening-prompt-native.test.js`. It queues a kickoff as its senders do and runs it on the native fixture. Each case reads two things. The first is the input the orchestration gave each attempt. The second is the session's `user.message` events in the CMS.

Every case runs on the frozen orchestration 1.0.83 and on the live version, 1.0.88. The lossy handoff uses a real snapshot store.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-native.test.js
```

| Case | Attempt inputs on 1.0.88 | Events on 1.0.88 | Events on 1.0.83 (the known limit) |
|---|---|---|---|
| The kickoff runs at once | Attempt 1: flag, sender, turn 0 | One marked `user.message` | The same |
| Attempt 1 throws before turn start | Retry: flag, `retryCount: 1`, turn 0, no `promptRecorded` | One marked `user.message` | None: the retry has no flag |
| Attempt 1 records, then the model run returns an error | Retry: flag, `retryCount: 1`, turn 1, `promptRecorded` | One marked `user.message` | The same |
| Four attempts return a lost connection | Retry counts 0, 1, 2, 3, then 0; every attempt has the flag; every attempt after the first has `promptRecorded` | One marked `user.message`; one `session.lossy_handoff` | The marked event and a second copy without the marker |
| A repeat after the fresh attempt | The lossy case, then the same text and sender again, with no flag | One more event without the marker | One more event without the marker |
| The same message twice | An agent's plain message into a session with no message; the turn completes; the same message again | Two events without the marker | The same |

On `9f31fc9b` the 1.0.88 cases fail on the attempt inputs: only attempt 1 has the flag, and no attempt has `promptRecorded`.

## New tests: the hold path and the turn's result

File `packages/sdk/test/local/opening-prompt-held.test.js`, 21 cases. It needs no database and no model.
The first two groups drive the real turn end, `handleTurnResult`, with a result as the worker returns one.
The last two groups run the real `runTurn` activity on a fake catalog, and give its result to the real turn end.
The fake catalog keeps turn start's rule and the session row's highest started turn.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-held.test.js
```

"Before" is the result on `1dd04397`, the head before the review of the delta.

| Case | Input | Expected | Before |
|---|---|---|---|
| The budget gate holds a kickoff | A budget refusal; a bootstrap prompt with an agent sender | One record with `budgetQueued`, the sender and `bootstrap: true` | Passes |
| The workspace gate holds a kickoff | A workspace refusal; the same prompt | One record with `workspaceQueued`, the sender and `bootstrap: true` | Passes |
| A bootstrap prompt with no sender | A budget refusal; no sender | The label `agent kickoff`, no marker | Passes |
| A person's held prompt | A budget refusal; a person's sender, no flag | The person's sender, no marker | Passes |
| A kickoff whose record exists, held by either gate (2 cases) | A refusal with `promptRecorded: true` | No record; the prompt is in the stash | Fails: a second record |
| Only an opening prompt reads the bit | A budget refusal with the bit; a person's prompt | One record, as before | Passes |
| An error result with no record | An error result without the bit; a kickoff | The owed retry has no `promptRecorded` | Fails: the retry has it |
| An error result that says the record exists | An error result with the bit | The owed retry has `promptRecorded: true` | Passes |

| Case (the real activity) | Input | Expected | Before |
|---|---|---|---|
| An error before turn start: the admission read fails | The budget store's read throws | An error result without the bit; no turn start | Passes |
| An error before turn start: the session lock is not acquired | The lock throws its timeout error | An error result without the bit; no turn start | Passes |
| An error after turn start | The model run returns an error, two times | Both results have the bit; one marked record | Fails: no result has the bit |
| An error before turn start on a retry of a turn that started | Attempt 1 throws after turn start; the retry's lock times out; a second retry runs | The retry's result has the bit; one marked record | Fails: no result has the bit |
| A completed turn | A kickoff that runs | No bit in the result; one marked record | Passes |

| Case (the activity, then the turn end) | Attempts | Expected | Before |
|---|---|---|---|
| An error before turn start, then a retry (2 cases: the admission read, the session lock) | Attempt 1 returns the error; the retry runs at the next turn number | One marked record | Passes here; fails on the real orchestration, see the next section |
| The budget gate holds the first attempt | A refusal at turn 0 | One marked record with `budgetQueued` | Passes |
| The budget gate holds a retry; attempt 1 recorded and returned an error | Attempt 1; a refused retry with the bit | One marked record | Fails: two records |
| The budget gate holds a retry; attempt 1 recorded and threw | Attempt 1 throws after turn start; a refused retry at the same turn | One marked record | Fails: two records |
| The budget gate holds a retry; attempt 1 threw before turn start | A refused retry; no turn started | One marked record with `budgetQueued` | Passes |
| A refused attempt whose session-row read fails | The read throws | The attempt throws; no record | Fails: the attempt returns the refusal |

On `1dd04397`, 7 of the first 20 cases fail. The case in the second table's fourth row came later, with the trace that the model found.

## New tests: early errors and the workspace gate on the real orchestration

File `packages/sdk/test/local/opening-prompt-gates.test.js`, 5 cases on orchestration 1.0.88.
It uses the same fixture as `opening-prompt-native.test.js`: the real orchestration, the native runtime, the real worker activities and the real CMS.
The fixture hides the provider budget store, so the budget gate is in the file above.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-gates.test.js
```

| Case | What happens | Expected | Before |
|---|---|---|---|
| An error before turn start | Attempt 1 cannot get the session lock and returns an error. The retry runs. | The retry has no `promptRecorded`. One marked `user.message`. | Fails: the retry has the bit, and no record exists |
| A record, a throw, then an error before turn start | Attempt 1 records the prompt, and its completion is lost. The retry cannot get the lock. A second retry runs. | The retry's result has the bit. One marked `user.message`. | Not run on `1dd04397`. The model found this trace on the first form of the fix. |
| The workspace gate holds a retry; attempt 1 threw before turn start | Attempt 1 throws before its handler runs. The folder is gone for the retry. A person's message then starts a turn. | One marked `user.message` with `workspaceQueued`. The model gets the held prompt. No second record. | Fails: no record |
| The workspace gate holds a retry; attempt 1 recorded and threw | Attempt 1's completion is lost. The folder is gone for the retry. | The refused attempt's result has the bit. One marked `user.message`. | Fails: the result has no bit |
| The workspace gate holds the fresh attempt after a lossy handoff | Four attempts lose the connection. The folder is gone for the fresh attempt. | Every attempt after the first has the bit. One marked `user.message`. | Fails: the first result has no bit. The model's comparison case shows the second record. |

## New tests: a full worker starts the sessions

File `packages/sdk/test/local/opening-prompt-worker.test.js`. It runs a scripted worker, so the senders, the queue, the orchestration, the activity and the CMS are the real ones.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-worker.test.js
```

| Case | Kind | Steps | Expected | Base |
|---|---|---|---|---|
| A spawned child's task | Regression | A root session calls `spawn_agent` with a task | The child's first message is one marked `user.message` with the task, sender kind `agent`, the root's session id, display ending in `· task`. It comes before the first answer. The dump prints `First prompt (… · task)`. | Fails: the child has no `user.message` |
| A person's prompt is unchanged | Guard, in the same case | The root's own prompt | Its `user.message` has no `bootstrap` key; the dump prints `User:` | Passes |
| An agent definition's kickoff | Regression | `session.send(kickoff, { bootstrap: true, sender })` with the system sender `dobby kickoff` | The first message is one `user.message` with exactly the content, the sender and `bootstrap: true` | Fails: no `user.message` |

## New tests: the UI draws the opening row

File `packages/app/ui/core/test/opening-prompt-row.test.mjs`. It builds history from events and reads the chat lines in portal mode and in terminal mode.

```bash
cd packages/app && node --test ui/core/test/opening-prompt-row.test.mjs
```

| Case | Kind | Input | Expected | Base result |
|---|---|---|---|---|
| The message carries the marker | Regression | A `user.message` event with `bootstrap: true` | The chat message has `bootstrap: true`; a plain event's message has no such key | Fails: no marker |
| An agent's opening prompt is its own row | Regression | Marker, agent sender `agent-manager · task`, then an answer | Portal line 1 is a `systemNotice` with no `callPreview`; no `chatCall` line exists | Fails: a `chatCall` line |
| The row names the sender and opens to the full text | Regression | The same history | The line text holds `agent-manager · task: first prompt`; the body holds the second line of the task | Fails |
| The terminal names the sender | Regression | The same history, terminal mode | The first row holds `agent-manager · task`, and no line holds `You` | Fails: labelled `You` |
| Live append agrees with bulk load | Regression | The same events appended one by one | The same lines as the bulk load | Fails: a `chatCall` line |
| A later agent message is still a call row | Regression | An agent `user.message` without the marker after the opening prompt | One `systemNotice` row for the opening prompt and one `chatCall` line for the later message | Fails: two `chatCall` lines |
| A system kickoff looks as before | Guard | System sender `dobby kickoff`, with the marker and as a held copy | `systemNotice` holding `dobby kickoff: opening instruction` | Passes |
| A person's marked message stays a message | Guard | Marker with a person's sender | An ordinary message row, no `systemNotice` | Passes |
| The predicates | Regression | `isOpeningPromptMessage` on six message shapes; `isAgentKickoffMessage` on the agent shape | As in the implementation spec; `isAgentKickoffMessage` stays false for an agent | Fails: the predicate does not exist |

## New tests: the session dump

File `packages/sdk/test/unit/session-dumper-opening-prompt.test.mjs`. It runs `SessionDumper` over a fake catalog. Unit tests import the built package, so build first.

```bash
npm run build --workspace=packages/sdk
cd packages/sdk && node --test test/unit/session-dumper-opening-prompt.test.mjs
```

| Case | Kind | Input | Expected | Base result |
|---|---|---|---|---|
| The dump labels the first prompt | Regression | A marked `user.message` with sender display `agent-manager · task` | A line with `First prompt` and `(agent-manager · task)`, then the quoted text; no `User:` line for it | Fails: labelled `User:` |
| A marked message with no display | Regression | Marker, sender without display | A line with `First prompt:` | Fails |
| An ordinary message is unchanged | Guard | A plain `user.message` | The `User:` line, as today | Passes |

## Existing tests that cover the touched code

These files run unchanged. The first run is on the base, the second on the fix. Both must pass with the same counts.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run \
  test/local/turn-control-run-turn.test.js test/local/workflow-intake-turn.test.js \
  test/local/workflow-intake-quiet.test.js test/local/empty-system-turn.test.js \
  test/local/workflow-agent-initial-tool.test.js
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run \
  test/local/tool-composition-worker-spawn.test.js test/local/turn-control-parent.test.js \
  test/local/workflow-full-engine-sessions.test.js test/local/workflow-agent-e2e.test.js \
  test/local/workflow-agent-node-e2e.test.js test/local/session-title-tools.test.js \
  test/local/system-agent-bootstrap.test.js test/local/workflow-intake-adoption.test.js \
  test/local/workflow-notice-empty-answer.test.js
cd packages/sdk && node --test test/unit/fu9-sender-stamps.test.mjs test/unit/session-title.test.mjs \
  test/unit/turn-control-contract.test.mjs test/unit/regen-opening.test.mjs \
  test/unit/distiller-tools-gate.test.mjs test/unit/distiller-fence.test.mjs \
  test/unit/summarize-deleted-session.test.mjs
npm run test:ui --workspace=pilotswarm
npm run lint --workspace=packages/sdk
node scripts/check-repository-privacy.mjs
```

| Command | Covers | Why it matters here |
|---|---|---|
| The first five `test/local` files | The `runTurn` record step with a fake catalog | They pin the exact records of ordinary, system-only, carried and Workflow turns |
| The nine further `test/local` files | Sessions that an agent or a Workflow starts, on a scripted worker or the native fixture; titles; retries and a lossy handoff of a person's prompt | Every agent-started session now gets one more event, and a retry in 1.0.88 keeps its prompt's flag |
| The seven `test/unit` files | Source pins on `session-proxy.ts`, the turn input wire shape, regeneration, the distiller and title readers | They read text or events near the changed code |
| `npm run test:ui` | Every `ui/core` test, including `agent-kickoff-attribution` and `chat-activity` | They pin kickoff rows, call rows and strict message shapes |
| `npm run lint` | `tsc --noEmit` on the SDK | The new helpers and the changed block type-check |
| `check-repository-privacy.mjs` | Tracked files | New files hold no private names |

The counts of both runs are in the implementation report.

## Not run

| Suite | Reason |
|---|---|
| `test/local/sub-agents/*.test.js`, `session-regen.test.js`, `transcript-selection.test.js` | They call a live model through GitHub Copilot. The dev pod has no GitHub token. The scripted-worker and native-fixture files above cover the same paths without a model. The pull request's CI runs these suites. |
| The full local suite, `--all-providers`, HorizonDB | Not run for the issue alone. The batch 3 pull request ran them on the combined head; see its batch document. |
| Browser end-to-end tests and a deployed test portal | Excluded by the task's rules; the row is covered at the line-model level. |
| Live model tests | No prompt, skill or adapter change |

## Source References

| Claim | File and lines |
|---|---|
| The harness and its fake catalog | `packages/sdk/test/helpers/run-turn-activity-harness.mjs:18-88` |
| How existing cases read turn start's records | `packages/sdk/test/local/turn-control-run-turn.test.js:422-455` |
| How existing UI cases read chat lines | `packages/app/ui/core/test/chat-activity.test.mjs:5-12` |
| The native fixture and what in it is real | `packages/sdk/test/helpers/workflow-intake-native-fixture.js:92-102`, `packages/sdk/test/helpers/workflow-intake-native-fixture.js:246-262` |
| The scripted worker | `packages/sdk/test/helpers/scripted-workers.js:84-135` |
| An existing lossy-handoff case on the native fixture | `packages/sdk/test/local/workflow-intake-adoption.test.js:265-300` |
| The UI unit command | `packages/app/package.json:65` |
| The SDK unit tests import the built package | `packages/sdk/test/unit/summarize-deleted-session.test.mjs:12` |
