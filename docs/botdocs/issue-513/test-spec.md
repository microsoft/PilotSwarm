# Test Spec: Record and Show a Session's First Prompt

**Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc`. **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513). **Design:** [design-spec.md](design-spec.md).

Three new test files prove the fix. Each regression case fails on the base and passes with the fix. The existing test files that cover the touched code run unchanged. No existing test, fixture or snapshot is edited.

## Terms

| Term | Meaning |
|---|---|
| Regression case | A new case that fails on the base, for the stated reason |
| Guard case | A new case that passes on the base and with the fix. It pins behavior that must not change. |
| Harness | `makeRunTurnHarness`: the real `runTurn` activity with a fake model session and a fake catalog. It needs no database and no model. |

## Environment

All commands run on the dev pod, in the worktree `/workspace/tasks/pilotswarm-issue-513`. No test needs a model or a browser.

The new tests need no database. Three existing cases start a real worker and need PostgreSQL. They are in `empty-system-turn.test.js` and `workflow-agent-initial-tool.test.js`. A disposable PostgreSQL 16 serves them. It runs under `/workspace/pg/pilotswarm-issue-513` on port 55613, with trust authentication on the loopback address only.

```bash
source /workspace/env.sh
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
cd /workspace/tasks/pilotswarm-issue-513
export DATABASE_URL=postgresql://postgres@127.0.0.1:55613/postgres
```

## New tests: the worker records the opening prompt

File `packages/sdk/test/local/opening-prompt-record.test.js`. It drives the real `runTurn` activity through the harness and reads the records passed to turn start.

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/opening-prompt-record.test.js
```

| Case | Kind | Input | Expected | Base result |
|---|---|---|---|---|
| A spawn's task is recorded | Regression | `bootstrap: true`, agent sender, `Review the schema for races.` | One `user.message` record with the content, the sender and `bootstrap: true` | Fails: no record |
| Each start path's sender is recorded | Regression | The senders of the four start paths and the distiller seed | One marked record each, with that sender | Fails: no record |
| The system note stays first | Regression | An opening prompt with a turn system note | `system.message`, then the marked `user.message` | Fails: only the note |
| The older activity name writes it too | Regression | The same input on `runTurnV3` | The harness catalog receives the marked record | Fails: no record |
| A retry adds the record when none exists | Regression | `retryCount: 1`, the catalog returns no prompt records | One marked record | Fails: no record |
| A retry adds nothing when a marked record exists | Guard | `retryCount: 1`, the catalog returns a marked record | No record | Passes |
| A retry adds nothing when a held copy exists | Guard | `retryCount: 1`, the catalog returns a `budgetQueued` record with equal content | No record | Passes |
| A retry adds nothing when the read fails | Guard | `retryCount: 1`, the read throws | No record; the turn still runs | Passes |
| A first attempt reads nothing | Regression | First attempt, a catalog whose read is counted | One record; the read is never called | Fails: no record |
| Runtime bootstrap prompts stay out | Guard | `Continue on gpt-5.` with no sender; the internal wake-up text with a system sender; the carried-steers wake | No prompt record | Passes |
| A held session's wake-up records nothing | Guard | The internal wake-up text, `stashedPrompts` holding the kickoff, a system sender | No prompt record | Passes |
| A person's prompt has no marker | Guard | No `bootstrap`, a person's sender | One record without a `bootstrap` key | Passes |
| The helper's truth table | Regression | The four rows of the helper table in the implementation spec | As listed | Fails: the helper does not exist |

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

| Run | `test/local`, five files | `test/unit`, six files | `npm run test:ui` |
|---|---|---|---|
| Base `e72cfe00e` | 132 passed | 41 passed | 2,142 passed |
| Fix | 132 passed, plus the 15 new cases | 41 passed, plus the 3 new cases | 2,142 passed, plus the 9 new cases |

```bash
cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run \
  test/local/turn-control-run-turn.test.js test/local/workflow-intake-turn.test.js \
  test/local/workflow-intake-quiet.test.js test/local/empty-system-turn.test.js \
  test/local/workflow-agent-initial-tool.test.js
cd packages/sdk && node --test test/unit/fu9-sender-stamps.test.mjs test/unit/session-title.test.mjs \
  test/unit/turn-control-contract.test.mjs test/unit/regen-opening.test.mjs \
  test/unit/distiller-tools-gate.test.mjs test/unit/summarize-deleted-session.test.mjs
npm run test:ui --workspace=pilotswarm
npm run lint --workspace=packages/sdk
node scripts/check-repository-privacy.mjs
```

| Command | Covers | Why it matters here |
|---|---|---|
| The five `test/local` files | The `runTurn` record step with a fake catalog | They pin the exact records of ordinary, system-only, carried and Workflow turns |
| The six `test/unit` files | Source pins on `session-proxy.ts`, the turn input wire shape, regeneration and title readers | They read text or events near the changed code |
| `npm run test:ui` | Every `ui/core` test, including `agent-kickoff-attribution` and `chat-activity` | They pin kickoff rows, call rows and strict message shapes |
| `npm run lint` | `tsc --noEmit` on the SDK | The new helper and the changed block type-check |
| `check-repository-privacy.mjs` | Tracked files | New files hold no private names |

## Not run, by the task's rules

| Suite | Reason |
|---|---|
| The full local suite, `--all-providers`, HorizonDB | No storage or migration change |
| Browser end-to-end tests and a deployed test portal | Excluded for this batch; the row is covered at the line-model level |
| Live model tests | No prompt, skill or adapter change |

## Source References

| Claim | File and lines |
|---|---|
| The harness and its fake catalog | `packages/sdk/test/helpers/run-turn-activity-harness.mjs:18-88` |
| How existing cases read turn start's records | `packages/sdk/test/local/turn-control-run-turn.test.js:422-455` |
| How existing UI cases read chat lines | `packages/app/ui/core/test/chat-activity.test.mjs:5-12` |
| The UI unit command | `packages/app/package.json:65` |
| The SDK unit tests import the built package | `packages/sdk/test/unit/summarize-deleted-session.test.mjs:12` |
