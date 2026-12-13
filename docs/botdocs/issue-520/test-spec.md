# Test Spec: A Refused Resume Keeps the Stored Snapshot

Issue 520. Design: [design-spec.md](design-spec.md). Steps: [impl-spec.md](impl-spec.md).

## Summary

Nineteen new regression tests fail before the fix and pass after it. Three new control tests pass before and after. Two existing promise tests of PR 514 change from `it.fails` to `it`. The formal model is run in full.

The rebuild on PR 526 adds one regression test (D7) and one more edit of an existing test: one expected value in `workflow-intake-adoption.test.js`.

"Before the fix" is the base commit `43f1fe2d1`. The second review round added R6, R7, D1 to D6, W1 and S1 to S5.

## Environment Setup

Run everything on the builder pod `pse-devws2-builder-0`, in `/workspace/tasks/pilotswarm-issue-520`.

```bash
export PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
cd /workspace/tasks/pilotswarm-issue-520
npm ci
npm run build --workspace=packages/sdk
```

The new tests and the findings tests need no database and no model. They use the real `runTurn` activity, the real `SessionManager` reset and the real filesystem store. The blob store tests use a fake container that enforces `If-Match`.

## New Regression Tests

File `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js` (new).

Shared scenario: worker a saved turn 1 of a session as version 1. Then the `runTurn` activity runs turn index 1 with turn key `t2`. A fake session manager decides what each open does.

| Id | Test name | Scenario | Assertion | Before the fix |
|---|---|---|---|---|
| R1 | a resume refused twice fails the attempt and keeps the stored snapshot | Both opens throw `Session not found` | The activity rejects with "Could not resume session … from its stored snapshot. The stored snapshot was kept". The store holds version 1 with turn 1 once. No open has turn index 0. No `session.lossy_handoff` event. | Fails: the activity resolves after a lossy replay, and the store is empty |
| R2 | the retry of that turn runs on the saved conversation and saves the next version | After R1's failed attempt, the same turn key runs again and the open works | The result is `completed`. The store holds version 2 with turn 1 once and turn 2 once. | Fails: turn 1 is not in the store |
| R3a | a failed recovery probe fails the attempt and keeps the stored snapshot | The first open is refused. The recovery's probe throws `store unavailable`. | The activity rejects with `store unavailable`. The store holds version 1. No open has turn index 0. | Fails: the activity resolves, and the store is empty |
| R3b | a failed recovery download fails the attempt and keeps the stored snapshot | The first open is refused. The recovery's download throws `download failed`. | The same as R3a, with `download failed` | Fails the same way |
| R4 | a second open that reports a missing state does not fail the session | The first open is refused. The second throws an error with the missing-state marker. | The activity rejects. The message says that the snapshot was kept and does not hold the marker `SESSION_STATE_MISSING:`. The store holds version 1. | Fails: the activity resolves after a lossy replay |
| R6 | the attempt's error is retried by the orchestration whatever the stored version is, and keeps its cause | The store recovery reports version 401. Both opens are refused. | The thrown text passes `isAuthFailureError` and `isCopilotConnectionClosedError` as `false`. It holds no `401`. The error's `cause` is the second open's error. | Fails: the activity resolves after a lossy replay |
| R7 | a second open that fails with a package-tool binding error keeps its type: the turn is not retried | The first open is refused. The second throws `PackageToolBindingError`. | The activity returns a result of type `error` that is not retryable, as its outer catch does for that type. The store holds version 1. | Fails: the result is `completed`, after a lossy replay |
| R5 | a lossy replay keeps a snapshot that another attempt saved after its probe | Nothing is stored. The first open reports a missing state. The recovery finds nothing. Before the replay's open, worker b saves version 1. The replay's open runs the real reset. | The store holds version 1 with turn 1 once | Fails: the reset deletes version 1 |

First-turn tests in the same file. Shared scenario: an earlier use of the session id saved version 1 with key `old-1`. Then the `runTurn` activity runs turn index 0 with turn key `n1`.

| Id | Test name | Scenario | Assertion | Before the fix |
|---|---|---|---|---|
| D1 | a first turn that saves nothing leaves no earlier snapshot for the next turn to restore | The open runs the real reset and then fails, so the turn saves nothing | The store holds nothing when the open starts and nothing at the end | Fails: the snapshot is still stored when the open starts. On the first review round's head it is stored at the end too. |
| D2 | a first turn does not discard a snapshot that another attempt of the same turn saved after its preamble | Before this attempt's store call, worker b discards the earlier snapshot and saves this turn as version 1 | The store holds version 1 with this turn once and without the earlier turn | Fails: the open deletes version 1 |
| D3 | a stale first attempt does not discard the save of a later turn | The session's row has turn high mark 1 | The store holds version 1 with the earlier turn once | Fails: the open deletes version 1 |
| D4 | a first turn whose discard fails is not opened, and leaves no folder of the earlier use | The store's `discardSnapshot` throws `store unavailable` | The activity rejects with that error. No open ran. The session folder is gone before the store call. The store holds version 1. | Fails: the activity resolves |
| D5 | a first turn on a clean folder of the earlier use discards the old-format snapshot that its probe found | The folder has the marker of version 1. The store holds an old-format upload, which that marker does not name. The open fails after its reset. | The store holds nothing at the end | Passes: the old reset deletes it. The test pins this corner for the new discard, which must use the probe's answer and not the folder's marker. |
| D6 | a first turn that cannot read the session's row discards nothing, is not opened, and leaves no folder | The catalog's `getSession` throws `row read failed` | The activity rejects with that error. No open ran. The session folder is gone. The store holds version 1. | Fails: the activity resolves |
| D7 | a first turn whose delete of the earlier use's folder stops part-way leaves no partial folder under the session's name | The recursive delete of the restored folder removes one file and then fails with `ENOTEMPTY` | The attempt goes on. The session's name holds no folder when the store call runs. The store holds nothing at the end. | Fails on the merge commit `b6fcf5a93`: the delete runs under the session's name, and the activity rejects with `ENOTEMPTY`. Added with the rebuild on PR 526. |
| W1 | an open as a first turn of a warm session keeps the stored snapshot | The real manager holds a warm session. Worker b saves the turn as version 1. An open with turn index 0 follows. | The store holds version 1 with the turn once | Fails: the open deletes version 1 |

W1 is the test of the warm call site of the reset rule. A mutation check confirmed it: with the option removed at that site, only W1 fails.

Store tests in the same file.

| Id | Test name | Assertion | Before the fix |
|---|---|---|---|
| S1 | filesystem store: deletes only the snapshot that the caller names | A wrong version and a wrong key return `false` and keep the snapshot. The right pair returns `true` and removes it. | Fails: no such method |
| S2 | filesystem store: discards an old-format snapshot named as version 0 with no key | Returns `true`; the probe finds nothing | Fails: no such method |
| S3 | blob store: deletes the named snapshot with If-Match on the ETag of its own HEAD | The delete carries the HEAD's ETag; the blob and its `meta.json` are gone | Fails: no such method |
| S4 | blob store: a commit that lands between the HEAD and the delete is kept | The fake answers 412; the method returns `false`; the newer blob stays | Fails: no such method |
| S5 | blob store: an old-format snapshot is version 0 with no key; another failure of the delete throws | Returns `true` for the old format. A status 503 of the delete throws and keeps the blob. | Fails: no such method |

Control tests in the same file. They pass before and after the fix, and they pin what the fix must not change.

| Id | Test name | Assertion |
|---|---|---|
| K1 | nothing stored: the lossy replay still runs | The opens are turn index 1, then 0. One `session.lossy_handoff` event is recorded. |
| K2 | the explicit reset still deletes the stored snapshot | After `resetSessionState`, the probe finds nothing |

## Existing Tests Edited

File `packages/sdk/test/local/turn-consistency-findings.test.js`. Rule relaxed: `existing-test-edit`.

| Test | Old | New | Before the fix |
|---|---|---|---|
| F2, "promise P1: the turn that was reported as saved is still in the store" | `it.fails(…)` | `it(…)`, same assertion `expect(seen.storedVersion).toBe(1)` | As `it`: fails, stored version 0 |
| F11, "promise P1: the saved turn 1 is still in the store after turn 2" | `it.fails(…)` | `it(…)`, same assertion `expect(seen.turn1RunsInStore).toBe(1)` | As `it`: fails, 0 runs in the store |

The two "reaches the scenario" tests of F2 and F11 are not edited and must still pass. The F1 and F3 tests stay as they are.

File `packages/sdk/test/local/workflow-intake-adoption.test.js`. Rule relaxed: `existing-test-edit` (Affan Dar, 2026-12-13 08:14 PST).

| Test | Old | New | Reason |
|---|---|---|---|
| "lossy-fresh control", the last check of `h.snapshots.modelRuns()` | `toEqual([1, 2])` | `toEqual([2])`, with a two-line comment | The check reads the model runs in the local session folder. The fresh attempt is a first turn. The turn activity now removes the folder that the lost attempts left. The fixture's session-manager double has an empty `resetSessionState`, so the folder stayed before. The real session manager removes it at a first turn, before and after this change. |

The case runs two times, on orchestration 1.0.83 and on 1.0.88. Both use the same line. The fixture `test/helpers/workflow-intake-native-fixture.js` is not edited.

## Existing Test Files Covering Touched Code

| File | What it covers | Needs |
|---|---|---|
| `test/local/turn-control-run-turn.test.js` | The lossy replay when nothing is stored; the fresh start by design | Nothing |
| `test/local/session-proxy-events.test.js` | The lossy replay without a store; the corrupted-transcript reset | Nothing |
| `test/local/runtime-metrics-wiring.test.js` | The lossy replay's metric | Nothing |
| `test/local/turn-lifecycle.test.js` | The preamble, the restore and the commit | Nothing |
| `test/local/orchestration-composition-rebuild.test.js` | No reset and no store delete on later turns (spies on `_resetSessionState`); the exact result of the attempt's start | Nothing |
| `test/local/snapshot-protocol-fs.test.js` | The filesystem store against the snapshot contract | Nothing |
| `test/local/workflow-parent-context.test.js` | A turn index 0 reset of a warm session | PostgreSQL 16 for its last test |
| `test/unit/copilot-runtime-idle-stop.test.mjs` | The reset's teardown order | Nothing |
| `test/unit/teardown-deadlines-and-idle-residuals.test.mjs` | The public reset and the epoch reset | Nothing |
| `test/unit/session-agent-binding-lifecycle.test.mjs` | Opens with a stored snapshot | Nothing |
| `test/local/multi-worker.test.js`, tests "Turn 0 Resets Stale Stored Session" and "Turn 1+ Uses Lossy Replay Without Stored Session" | A first turn over an old stored snapshot; the lossy replay on a real worker | PostgreSQL 16 and a model provider |
| `test/local/session-failures.test.js`, test "recovers missing resumable-state sessions via lossy replay" | The lossy replay on a real worker | PostgreSQL 16 and a model provider |

If the pod has no usable model provider, report the last two rows as not run, with the exact message.

The shared conformance helper `test/helpers/snapshot-conformance.js` has one added case for `discardSnapshot` (added lines only, after the second review). It runs for the filesystem store in `snapshot-protocol-fs.test.js`.

Not run: `test/local/snapshot-protocol-blob.test.js`, which runs the same case against Azure Blob Storage. It needs a storage account, and the pod has none. On the pod the blob store's new method is covered by S3 to S5 only.

## Exact Test Commands

```bash
# 1. RED run, before the fix (new tests + the two flipped promise tests): expect the new regression tests and the two promise tests to fail.
npm exec --workspace=packages/sdk -- vitest run test/local/refused-resume-keeps-snapshot.test.js test/local/turn-consistency-findings.test.js

# 2. GREEN run, after the fix: the same command, 0 failures.

# 3. Typecheck and build.
npm run lint --workspace=packages/sdk
npm run build --workspace=packages/sdk

# 4. Existing files that cover the touched code (no database, no model).
npm exec --workspace=packages/sdk -- vitest run test/local/turn-control-run-turn.test.js test/local/session-proxy-events.test.js \
  test/local/runtime-metrics-wiring.test.js test/local/turn-lifecycle.test.js \
  test/local/orchestration-composition-rebuild.test.js test/local/snapshot-protocol-fs.test.js
(cd packages/sdk && node --test test/unit/copilot-runtime-idle-stop.test.mjs \
  test/unit/teardown-deadlines-and-idle-residuals.test.mjs test/unit/session-agent-binding-lifecycle.test.mjs)

# 5. Tests on a real worker: a disposable PostgreSQL 16 under /workspace/pg/pilotswarm-issue-520 (port 5520), and for
#    the last two commands a model provider (the pod's Foundry provider file).
export PS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5520/pilotswarm
npm exec --workspace=packages/sdk -- vitest run test/local/workflow-parent-context.test.js
export PS_MODEL_PROVIDERS_PATH=/workspace/private-config/.pilotswarm-foundry-providers-v1.json
npm exec --workspace=packages/sdk -- vitest run test/local/multi-worker.test.js -t "Turn 0 Resets Stale Stored Session|Turn 1\\+ Uses Lossy Replay Without Stored Session"
npm exec --workspace=packages/sdk -- vitest run test/local/session-failures.test.js -t "recovers missing resumable-state sessions via lossy replay"

# 6. Repository privacy check.
node scripts/check-repository-privacy.mjs
```

## Formal Model Commands

```bash
cd docs/formal/session-consistency
python3 gen-cases.py                      # after the edit of the case table
sha256sum TurnConsistency.tla cases.json cases.tsv tlc-templates.json run-tlc.sh check-packet.sh gen-cases.py \
  check-annotations.py promises.md README.md CORRESPONDENCE-*.md TurnConsistency.plain.md REVIEW.md > SHA256SUMS
./check-packet.sh
export TLA_TOOLS=/workspace/toolchains/tla JAVA=/workspace/toolchains/tla/jdk/bin/java
TLC_CASE_SECONDS=2400 ./run-tlc.sh /workspace/tasks/pilotswarm-issue-520.tlc/full
python3 check-annotations.py
```

Pass rule for the model: every case of `cases.json` ends as its `expected` field says. Exit code 0 is a pass, 12 a safety violation, 13 a liveness violation. Exit code 124 is a timeout and never a pass.

| Model requirement | Evidence |
|---|---|
| Every `find.f2-*` and `find.f11-*` case holds on the fixed code | Those cases have `expected` PASS and exit code 0 |
| A comparison case still fails on the code before the fix | Each has an `old.520-*` twin with `F520a` and `F520b` off, exit code 12 |
| The states are reachable | The witness cases for the lossy replay and the fatal failure still end in their violation |
| The first-turn discard is checked on a reused session id | `tc.reuse`, `tc.reuse-legacy` and `tc.reuse-stale` pass with `Inv_NewSessionStartsFresh` |
| That check can fail | `fault.no-first-discard` ends in a violation of `Inv_NewSessionStartsFresh` |
| All cases match | A table of case, expected, exit code and distinct states in `README.md` |

## Source References

| Claim | File and line at `43f1fe2d1` |
|---|---|
| The activity harness and its options | `packages/sdk/test/helpers/run-turn-activity-harness.mjs:18-86` |
| The two workers and the stored-events helper that the new file copies | `packages/sdk/test/local/turn-consistency-findings.test.js:42-70`, `:300-308` |
| The F2 and F11 promise tests | `packages/sdk/test/local/turn-consistency-findings.test.js:199-201`, `:322-324` |
| The model's runner and its exit codes | `docs/formal/session-consistency/run-tlc.sh:1-12` |
