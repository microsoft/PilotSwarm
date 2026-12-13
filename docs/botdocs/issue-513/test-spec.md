# Test Spec: Record and Show a Session's First Prompt

**Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc`. **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513). **Design:** [design-spec.md](design-spec.md).

Five new test files prove the fix. Each regression case fails on the base and passes with the fix. The existing test files that cover the touched code run unchanged. No existing test, fixture or snapshot is edited.

## Terms

| Term | Meaning |
|---|---|
| Regression case | A new case that fails on the base, for the stated reason |
| Guard case | A new case that passes on the base and with the fix. It pins behavior that must not change. |
| Harness | `makeRunTurnHarness`: the real `runTurn` activity with a fake model session and a fake catalog. It needs no database and no model. |
| Native fixture | `intakeNativeCase`: the session orchestration on the native duroxide runtime, the real worker activities and the real CMS. Only the model session and the session manager are doubles. |
| Scripted worker | `withScriptedModel`: a full worker with PostgreSQL, duroxide and the Copilot CLI. Only the model's answers are scripted. |
| Later attempt | A retry, or the fresh attempt after a lossy handoff. It carries the sender and no `bootstrap` flag. |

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

The later-attempt inputs are the shapes the real orchestration sends. The native-fixture test below proves those shapes.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-record.test.js
```

"Round 1" is the head of the first review, `f6cb6f266`. "Round 2" is the head of the second review, `d7a3110c4`.

| Case | Kind | Input | Expected | Base | Round 1 |
|---|---|---|---|---|---|
| A spawn's task is recorded | Regression | `bootstrap: true`, agent sender, `Review the schema for races.` | One `user.message` record with the content, the sender and `bootstrap: true` | Fails | Passes |
| Each start path's sender is recorded | Regression | The senders of the four start paths and the distiller seed | One marked record each, with that sender | Fails | Passes |
| The system note stays first | Regression | An opening prompt with a turn system note | `system.message`, then the marked `user.message` | Fails | Passes |
| The older activity name writes it too | Regression | The same input on `runTurnV3` | The harness catalog receives the marked record | Fails | Passes |
| A retry records it when attempt 1 failed before turn start | Regression | Sender, `retryCount: 1`, turn 0, no flag; empty transcript | One marked record | Fails | Fails |
| A retry records nothing when attempt 1 recorded it | Regression | Attempt 1, then retries at turns 1 and 2 | One marked record in all | Fails | Passes |
| The fresh attempt records nothing when an attempt recorded it | Regression | Attempt 1, three retries, the orchestration's lossy handoff event, then retry count 0 at turn 4 | One marked record in all | Fails | Fails: two records |
| The fresh attempt records it when no attempt reached turn start | Regression | Retry count 0, turn 0, no flag; empty transcript | One marked record | Fails | Fails: no marker |
| A retry records nothing in a session with answers and no prompt | Guard | A retry; the transcript holds one answer | No record | Passes | Passes |
| A failed read keeps the earlier rule | Guard | The read throws; a retry, then a first attempt | Retry: no record. First attempt: one record without the marker. | Passes | Passes |
| A flagged first attempt reads nothing | Regression | Attempt 1 on the counting catalog | One marked record; no transcript read | Fails | Passes |
| A later agent message is recorded as before | Regression | Attempt 1, then `Also check the indexes.` from `parent agent` | The marked record, then one record without the marker | Fails | Passes |
| The same text from another sender stamp is recorded | Regression | Attempt 1, then the task text from `parent agent` | Two records; the second has no marker | Fails | Passes |
| An agent message's retry records nothing | Regression | Attempt 1, then a retry of an agent's message | One marked record in all | Fails | Passes |
| The first message of an empty session gets the marker | Regression | An agent's plain message, turn 0, empty transcript | One marked record | Fails | Fails |
| Notices, prompts with ids and a person's prompt cause no read | Guard | A session message, a child update, a prompt with an id, a person's prompt, a prompt with no sender | One record each, no marker, no transcript read | Passes | Passes |
| Runtime bootstrap prompts stay out | Guard | `Continue on gpt-5.` with no sender; the internal wake-up text with a system sender; the carried-steers wake | No prompt record | Passes | Passes |
| A held session's wake-up records nothing | Guard | The internal wake-up text, `stashedPrompts` holding the kickoff, a system sender | No prompt record | Passes | Passes |
| A person's prompt has no marker | Guard | No `bootstrap`, a person's sender | One record without a `bootstrap` key | Passes | Passes |
| The helpers' truth tables | Regression | The tables of steps 1a, 1b and 1c of the implementation spec | As listed | Fails | Fails for 1b and 1c |

The third review found that a repeated first message was not recorded. These cases were added for it. Each fails on the round 2 head.

| Case | Input | Expected | Round 2 |
|---|---|---|---|
| A repeat after the fresh attempt ran is recorded | The lossy case above, then the same text and sender at turn 5 | The marked record, then one record without the marker | Fails: one record |
| Without a lossy handoff the same text is a new message | Attempt 1, then the same text and sender at turns 1 and 2, retry count 0 | The marked record, then two records without the marker | Fails: one record |
| An older handoff and the worker's own replay are no proof | A handoff event before the record; a worker replay event after it | The repeat is recorded in both | Fails: one record |
| An agent repeats its first message | `Run the next cycle.` three times from `agent mgr-1` into an empty session | Three records; only the first has the marker | Fails: one record |
| A first prompt recorded as a system message | A Workflow step's task as `system.message` with a sender and an id; then an agent's plain message | One record without the marker. A runtime note alone leaves the transcript empty. | Fails: the marker |
| The transcript state table | The table of step 1c, with the reads each row makes | As listed | Fails |

## New tests: the real orchestration sends the later attempts

File `packages/sdk/test/local/opening-prompt-native.test.js`. It queues a kickoff as its senders do and runs it on the native fixture. Each case reads two things. The first is the input the orchestration gave each attempt. The second is the session's `user.message` events in the CMS.

Every case runs on the frozen orchestration 1.0.83 and on the live version. The lossy handoff uses a real snapshot store.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-native.test.js
```

| Case | Attempt inputs proven | Expected events | Base | Round 1 |
|---|---|---|---|---|
| The kickoff runs at once | Attempt 1: flag, sender, turn 0 | One marked `user.message` | Fails: none | Passes |
| Attempt 1 throws before turn start | Retry: no flag, `retryCount: 1`, turn 0, the sender, no ids | One marked `user.message` | Fails: none | Fails: none |
| Attempt 1 records, then the model run returns an error | Retry: no flag, `retryCount: 1`, turn 1 | One marked `user.message` | Fails: none | Passes |
| Four attempts return a lost connection | Retry counts 0, 1, 2, 3, then 0; only attempt 1 has the flag; the fresh attempt has the highest turn index | One marked `user.message`; one `session.lossy_handoff` with the orchestration's `nextStep` | Fails: one record, no marker | Fails: two records |

Two checks were added for the third review. Both fail on the round 2 head, on both versions.

| Case | Steps | Expected events | Round 2 |
|---|---|---|---|
| The same message twice | An agent's plain message into an empty session; the turn completes; the same message again | Two `user.message` events; only the first has the marker | Fails: one event |
| A repeat after the lossy handoff's fresh attempt | The lossy case, then the same text and sender again | The marked event, then one without the marker | Fails: one event |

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
| The nine further `test/local` files | Sessions that an agent or a Workflow starts, on a scripted worker or the native fixture; titles; retries and a lossy handoff of a person's prompt | Every agent-started session now gets one more event, and some turns make one more read |
| The seven `test/unit` files | Source pins on `session-proxy.ts`, the turn input wire shape, regeneration, the distiller and title readers | They read text or events near the changed code |
| `npm run test:ui` | Every `ui/core` test, including `agent-kickoff-attribution` and `chat-activity` | They pin kickoff rows, call rows and strict message shapes |
| `npm run lint` | `tsc --noEmit` on the SDK | The new helpers and the changed block type-check |
| `check-repository-privacy.mjs` | Tracked files | New files hold no private names |

The counts of both runs are in the implementation report.

## Not run

| Suite | Reason |
|---|---|
| `test/local/sub-agents/*.test.js`, `session-regen.test.js`, `transcript-selection.test.js` | They call a live model through GitHub Copilot. The dev pod has no GitHub token. The scripted-worker and native-fixture files above cover the same paths without a model. The pull request's CI runs these suites. |
| The full local suite, `--all-providers`, HorizonDB | Excluded by the task's rules. No storage or migration change. |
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
