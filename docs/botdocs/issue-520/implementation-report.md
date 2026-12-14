# Implementation Report: A Refused Resume Keeps the Stored Snapshot

Issue 520. Design: [design-spec.md](design-spec.md). Steps: [impl-spec.md](impl-spec.md). Tests: [test-spec.md](test-spec.md).

Status: **IMPLEMENTED** (2026-12-13 PST). Approved in the second review round. First built on PR 514, branch `waldemort/issue-507-turn-consistency-model`, commit `43f1fe2d1`. Rebuilt on 2026-12-13 on top of PR 526, branch `waldemort/batch3-2026-12`, commit `45a8509bd`: see "Rebuild on PR 526". Main is `e72cfe00e`.

## Summary

A refused resume no longer ends in a lossy replay over an intact stored snapshot. The attempt fails with the snapshot kept, and the orchestration retries the turn.

The open of a first turn deletes nothing in the store. A real first turn still removes the snapshot of an earlier use of its session id, by a delete with three conditions.

## Rebuild on PR 526

PR 526 is the batch pull request of seven other fixes. It holds PR 514, which this change was built on, and PR 508 (issue 317), which changes the same snapshot code. This change now follows PR 526 as its own pull request. The change of this pull request alone is the diff against `waldemort/batch3-2026-12`.

| Item | Value |
|---|---|
| First merge | `b6fcf5a93`: the published head `b5fce6996` and the batch head `1dd043977`. A merge, not a rebase. |
| Second merge | `351cdd98e`: the batch branch gained commits during the rebuild, up to `16d5b97d5`. They change issue 513's record of the opening prompt. |
| Third merge | `45c9c4078`: the batch head `45a8509bd`, where the code of PR 526 is final. It removes issue 517 from the batch (the rule that drops an interrupted wait): an owner decision of 2026-12-13. |
| Fourth merge | `7b79742a3`: the batch head `69160a225`, documents only. It changes no file under `packages/` and no model input. |
| Textual conflicts | None in any of the four merges. Git merged the shared source files, the changelog and the model folders by itself. |
| Earlier merge of the two lines | An earlier step merged the two lines once, on an older batch head. It made the same one code change. The other files of this change are equal to its result. |
| Code changed after the merge | One function: `removeFolderOfEarlierUse` in `session-lifecycle.ts`. |
| Existing test edited | One expected value in `workflow-intake-adoption.test.js`. Approved. |
| New test | D7 in `refused-resume-keeps-snapshot.test.js`. |
| `CHANGELOG.md` | Gains the entry of this change, in the "Unreleased" section that PR 526 writes. |

### Where Both Changes Act on the Same Step

A clean merge does not prove that two changes agree. Each place where both act on one step was read on the merged code.

| Step | What PR 526 does there | What this change does there | Result |
|---|---|---|---|
| A session folder is discarded | Issue 317: one rule, `discardLocalDir`. The folder leaves its name by one rename and is deleted there. | The first-turn discard removed the folder of the earlier use with a delete in place. | **Changed.** The removal uses `removeLocalSessionDir`. Test D7 fails on the merge commit and passes now. |
| The first-turn reset, `_resetSessionState` | Its folder delete uses the rename rule. | It takes the option to keep the stored snapshot. | Both hold in the merged function. No change. |
| An old-format upload beside the discard, blob store | The upload carries the condition of its probe: `If-Match` on the probed ETag, or `If-None-Match: *`. | The discard deletes with `If-Match` on the ETag of its own HEAD, when that HEAD has the version and key that the turn's start found. | An upload whose probe saw the head that the discard removed fails its condition. A versioned commit is never discarded as another snapshot. An old-format snapshot has no version or key, so the discard does not tell two old-format uploads apart: follow-up. No change. |
| The same, filesystem store | The upload and its check run under the CAS lock. The check reads the metadata file strictly and stops when it cannot. | The discard compares and deletes under the same lock. It reads the metadata file with the older, lenient read. | The two never interleave. Two gaps stay, on the filesystem store only. The upload can write after a discard. A metadata file that cannot be read can pass as an old-format snapshot. Follow-ups. No change. |
| The first turn of a session, `runTurn` activity | Issue 513: the opening prompt is recorded at turn start. A returned error or a gate's wait says whether a record step confirmed the record (`promptRecorded`). | The first-turn discard runs before the open. A failed discard or a failed guard throws. | The discard and the guard are before the open. The record is after it. A thrown attempt returns no result, keeps its turn index and leaves the bit as it was, so its retry records the prompt once. Both read the session's row, each for its own question. No change. |
| A session that deletes itself | Issue 193: the row is deleted and the orchestration is not cancelled. | The first-turn discard reads the row and skips a deleted session. | No change. |
| Callers of the reset and of the store deletes | None added. | The two first-turn opens keep the snapshot. The explicit reset still deletes it. | Same call sites as on the published head. |

## What Changed and Why

| Area | Change | Why |
|---|---|---|
| `runTurn` activity, after a refused resume | The lossy replay starts only when the store recovery answered "nothing stored". A failed recovery or a failed second open fails the attempt. | The replay runs on an empty conversation. It is safe only when nothing is stored. |
| Session manager, open at turn index 0 | The reset no longer deletes the stored snapshot. The explicit reset still does. | That delete had no condition. It removed a save that another attempt of the same turn had made. |
| `runTurn` activity, before the open of a first turn | The first-turn discard. It deletes the snapshot that the attempt's start found, under three conditions. | The old delete also removed the snapshot of an earlier use of a session id. Nothing else removes it. |
| Snapshot stores | New optional method `discardSnapshot`: delete only on a match of version and turn key, in one step. | The discard must never delete a save that landed after the attempt's start. |
| Error of a failed second open | The text holds no version number. The error keeps its cause. Three typed errors pass through unwrapped. | The orchestration reads the word `401` as a credential failure. The activity handles three error types by type. |
| Formal model | The two proposed fixes are mode flags of the code now. New constant, action and check for a reused session id. | The owner asked that the model follows the fixed code and that all cases run again. |

## Deviations From the Specs

| Spec at the first visit | What was built | Reason |
|---|---|---|
| Two rules: the guard and the reset | Three rules: the guard, the reset and the first-turn discard | Review round 1 found that the reset rule alone let a reused session id resume the earlier conversation. |
| The error text names the stored version | The error text holds no number | Review round 1: at version 401 the orchestration did not retry. |
| Three product files with comment changes only | The two stores and the snapshot contract get the conditional delete | The first-turn discard needs it. |
| The discard reads the folder's marker (first design of round 2) | The attempt's start records what it found on the lifecycle context | A clean folder with an older marker beside an old-format snapshot would not be discarded. |
| The discard has two conditions (first design of round 2) | A third condition reads the session's row | TLC found that a stale first attempt deleted a later turn's save. |

## Tests Run

### On the Rebuilt Head

The full local suite ran on the builder pod `pse-devws2-builder-0`, in `/workspace/tasks/pilotswarm-issue-520-rebuild`, on commit `e31166b5c`. That commit is this change on the batch head `1dd043977`, and it holds every change of this pull request under `packages/`. The batch branch then gained commits. The section "After the Second Merge" has the tests that ran again on the final code.

The first build of this change ran selected test files and missed the failing test of `workflow-intake-adoption.test.js`. This run is the repository's full local suite.

| Item | Value |
|---|---|
| Command | `PS_TEST_SKIP_STALE_CLEANUP=1 PS_TEST_MAX_WORKERS=3 PILOTSWARM_TEST_RESULTS_DIR=<folder> ./scripts/run-tests.sh --all-providers`, after `npm run build`, `npm run lint` and `node scripts/check-repository-privacy.mjs` |
| Providers | Local PostgreSQL 16.15 only. No HorizonDB settings file exists, so the script ends after the PostgreSQL phase. |
| When | 2026-12-13, 10:08 to 12:13 PST, 125 minutes |
| Node | 24.22.1. Every `PG*` and `AZURE_*` variable was unset first. |

| Suite | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| Build, lint and privacy check | not counted | Pass | 0 | 0 |
| Deploy script tests | 448 | 405 | 0 | 43 |
| MCP server unit tests | 3 | 3 | 0 | 0 |
| SDK unit and API tests | 3,447 | 3,446 | 0 | 1 |
| HorizonDB store unit tests | 42 | 42 | 0 | 0 |
| App tests: host, CLI, web, UI core | 2,552 | 2,552 | 0 | 0 |
| SDK integration tests on PostgreSQL (497 files) | 5,130 | 5,090 | 13 | 27 |

The 5,090 passes include 2 tests that are written to fail (`it.fails`, findings F1 and F3). `workflow-intake-adoption.test.js` passes with the approved edit: 8 of 8.

No failure comes from this change. All 13 failed tests call a live model. Three need a model that the pod's catalog does not have. The other ten waited for a model answer that came late or got HTTP 429 from the model endpoint.

Each failure was run again, on the same pod.

| Run | When (PST) | What ran |
|---|---|---|
| R1 | 12:17 to 12:38 | The eight files of failures 4 to 13, alone, on this head |
| R2 | 12:38 to 13:03 | `wait-affinity`, `workflow-release-features-real-model` and `turn-control`, on this head and on the batch head `1dd043977` at the same time |
| R3 | 13:05 to 13:14 | `turn-control`, on both heads at the same time |
| R4 | 13:19 | Test 12 alone, on this head |

In R2 and R3 both heads used the same model endpoint in the same minutes.

| # | File and test | Error in the full run | Cause | Evidence |
|---|---|---|---|---|
| 1 | `model-catalog-truth.test.js`, "adopts the catalog model and records session.model_mismatch when the runtime config disagrees" | `target model resolves to an exact provider:model reference: Expected non-null value but got undefined` | Test environment | The pod's catalog has no `claude-sonnet-5`. The batch report lists the same failure on main. |
| 2 | `model-selection.test.js`, "Different Models on Same Worker" | `configured Claude model for claude-sonnet-5: Expected non-null value but got undefined` | Test environment | The same |
| 3 | `model-selection.test.js`, "Mid-Session Model Switch" | The same | Test environment | The same |
| 4 | `durability.test.js`, "Durable Timer CMS States" | `did not reach state [waiting] within 30000ms. Current state: running` | Test environment | R1: 6 of 6 pass |
| 5 | `session-policy-behavior.test.js`, "Orch Does Not Block Sub-Agent Spawns" | `Timeout waiting for response (180000ms)` | Test environment | R1: 21 of 21 pass |
| 6 | `session-regen.test.js`, "regenerates in place" | `session.epoch_committed must be emitted by the new execution`; the test logged no outcome after 120 s | Test environment | R1: passes |
| 7 | `turn-control.test.js`, "a steer during a multi-tool turn is delivered before the next model call" | `Timeout waiting for response (180000ms)` | Test environment | R1, R2 and R3: passes |
| 8 | `wait-affinity.test.js`, "long wait rotates affinity by default" | `Test timed out in 180000ms` | Test environment | R1 and R2: passes |
| 9 | `wait-affinity.test.js`, "long wait preserves affinity when requested" | `Timed out waiting for session … to reach status waiting` | Test environment; fails on the batch branch too | R2: passes on this head, and fails on the batch head with the same error |
| 10 | `wait-interrupt.test.js`, "interrupt during wait emits a user-visible reply before resuming wait" | `Timed out waiting for initial waiting status` | Test environment | R1: passes |
| 11 | `workflow-release-features-real-model.test.js`, "Sean: a named agent receives and calls a granted required tool" | `expected [ 'MODEL_HTTP_429' ] to deeply equal []` | Test environment; fails on the batch branch too | R2: passes on this head, and fails on the batch head with the same HTTP 429 |
| 12 | The same file, "Sean: without a grant the tool is absent, and requiring it refuses Start" | The same | Test environment | R4: passes on this head, with 15 model requests and no 429. In the full run, in R1 and in R2 it got one HTTP 429 each time. In R2 the batch head got the same 429 in test 11. |
| 13 | `sub-agents/check-agents.test.js`, "Check Agents Returns Status" | `Timeout waiting for response (180000ms)` | Test environment | R1: passes |

Tests 11 and 12 fail when the model endpoint answers one request of the case with HTTP 429. The test's own recorder shows it: 1 answer of 23 to 31 was a 429, on this head and on the batch head alike.

`turn-control.test.js` has 15 tests, and each of them waits for a live model. It failed one other test in R1 and two other tests in R2 on this head, each on a wait for the model. Each of those tests passes in the other runs. In R3 all 15 pass on this head and on the batch head.

Not run: `npm run test:local:snapshot-blob`. It needs an Azure storage account, and the pod has none. It stays under "Before merge" in the pull request.

### After the Later Merges

The second merge brought issue 513's changes of `session-proxy.ts`, `orchestration/turn.ts` and `types.ts`, and new tests. This change touches `session-proxy.ts` in other places. The third merge removed issue 517: it changes `orchestration/queue.ts`, `turn.ts`, `agents.ts` and `types.ts`, and no file that this change edits.

The same commands ran on the same pod after each of the two merges. The table has both results.
The file count is the same by chance. The third merge removed one child test of the batch with issue 517, and `interrupted-wait-always-resumes.test.js` came in.

| Command | On `351cdd98e` (second merge) | On `45c9c4078` (third merge, the final code) |
|---|---|---|
| `npm ci`, `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Passed; 0 privacy findings | Passed; 0 privacy findings |
| SDK unit and API tests (`node --test`) | 3,447 tests: 3,446 pass, 0 fail, 1 skipped | 3,447 tests: 3,446 pass, 0 fail, 1 skipped |
| The affected local test files. They are this change's own tests, the snapshot and turn tests, and every `opening-prompt-*` and `workflow-intake-*` file. They include the child tests that the batch added. The final code adds `interrupted-wait-always-resumes.test.js`. | 27 files, 454 tests: 451 pass, 0 fail, 3 written to fail (`it.fails`) | 27 files, 449 tests: 446 pass, 0 fail, 3 written to fail (`it.fails`) |
| `multi-worker.test.js`, the two first-turn and lossy-replay tests, live worker | 2 pass | 2 pass |
| `session-failures.test.js`, the lossy-replay test, live worker | 1 pass | 1 pass |

After the fourth merge (`7b79742a3`, documents only) the same commands ran once more: the same results as on `45c9c4078` in each row.

The full local suite ran once, on `e31166b5c`. That base still held issue 517. It did not run again after the later merges. It takes two hours, and the task asks for the affected tests after a new batch commit.

### Formal Models on the Rebuilt Head

TLC 2.19, `-workers 2 -Xmx2g`, a limit of 2,400 seconds for each case. A case counts only when it ends as its case list expects.

| Model folder | Cases | As expected | Pass | Expected violations | Timeouts | Longest case |
|---|---|---|---|---|---|---|
| `docs/formal/session-consistency` (`TurnConsistency`), run after the first merge; no later merge changed its inputs | 217 | 217 | 69 | 148 | 0 | 1,099 seconds |
| `docs/formal/session-orchestration` (23 models, `SnapshotStore` and `OpeningPrompt` among them), on the final code `45c9c4078` | 364 | 364 | 143 | 221 | 0 | 912 seconds |
| The same folder on the second merge `351cdd98e`, which still held issue 517 | 379 | 379 | 144 | 235 | 0 | 705 seconds |

| Check | Result |
|---|---|
| The 211 `TurnConsistency` cases of the first build | Each ends as in the run on `b5fce6996`: the same exit code, the same violated check, and the same state count for each pass |
| The 6 new `TurnConsistency` cases | Section 12 of the model's README. Two of them are twins that show which switch of PR 526 acts. |
| `session-consistency/check-annotations.py`, on the final code | 119 rows with a comment, 119 comments in the code, 0 differences |
| The `--lines` form of that check | Not applicable on the merged code: the code map's line numbers are those of `9c9f6f01`. The map says so. |
| `session-orchestration` comments against the batch head `45a8509bd` | 65 comments (`SnapshotStore` 54, `OpeningPrompt` 8, `OwnedRetry` 3). The same actions above the same code lines. |
| `check-packet.sh` in both folders | Passes: the case lists generate, and `SHA256SUMS` matches |

This change edits no model input of `session-orchestration`: its README has one new paragraph, and `SHA256SUMS` is written again. The fourth merge added one more README row there. The model files, the case tables and the scripts have the checksums of the run.

### On the First Build

All commands ran on the builder pod `pse-devws2-builder-0`, in `/workspace/tasks/pilotswarm-issue-520`, on the head `b5fce6996` that was published first. `git merge origin/main` reported that the branch was up to date: main is the parent of the base commit.

| Command | Result |
|---|---|
| `npm run lint --workspace=packages/sdk` and `npm run build --workspace=packages/sdk` | Passed |
| `vitest run test/local/refused-resume-keeps-snapshot.test.js test/local/turn-consistency-findings.test.js` | 28 passed, 0 failed, 2 expected failures (the promise tests of F1 and F3) |
| `vitest run` on `turn-control-run-turn`, `session-proxy-events`, `runtime-metrics-wiring`, `turn-lifecycle`, `orchestration-composition-rebuild`, `snapshot-protocol-fs` | 166 passed, 0 failed |
| `node --test` on the three unit files of the test spec | Passed, exit code 0 |
| `vitest run test/local/workflow-parent-context.test.js`, with the local PostgreSQL 16 | 6 passed, 0 failed |
| `vitest run test/local/multi-worker.test.js -t "Turn 0 Resets Stale Stored Session\|Turn 1\+ Uses Lossy Replay Without Stored Session"`, live worker | 2 passed, 0 failed, 4 skipped by the filter |
| `vitest run test/local/session-failures.test.js -t "recovers missing resumable-state sessions via lossy replay"`, live worker | 1 passed, 0 failed, 3 skipped by the filter |
| `vitest run test/local/snapshot-protocol-blob.test.js` | Not run: 1 skipped. The pod has no Azure storage account. |
| `node scripts/check-repository-privacy.mjs` | 0 findings |
| `./check-packet.sh`, `./run-tlc.sh`, `python3 check-annotations.py --lines` | 211 cases, 211 as expected, 0 timeouts. 119 comments, 0 differences. |
| Spec style linter on the four documents | 0 findings |

| RED evidence for the new test file (22 tests) | Failed | Passed |
|---|---|---|
| Sources of the base `43f1fe2d1` | 19 | 3 controls |
| Sources of the round-1 head `b4f016db0` | 14 | 8 |
| Published head | 0 | 22 |

The 211 model cases split into 65 that pass and 146 that end in their expected violation. Every `find.f2-*` and `find.f11-*` case passes. Each `old.520-*` twin still shows its violation on the old code.

## Review Rounds

| Round | Verdict | Finding | What was done |
|---|---|---|---|
| 1 | Changes required | Blocker: a reused session id can resume the previous session's conversation | Fixed: the first-turn discard, a trace in the design spec, tests D1 to D6 and model cases for a reused id |
| 1 | | Important: at stored version 401 the new error reads as a credential failure | Fixed: no version in the text; test R6 passes the text through both classifiers |
| 1 | | Important: the warm call site of the reset rule has no test | Fixed: test W1, confirmed by a mutation check |
| 1 | | Minor: the summary says more than the change does | Fixed |
| 1 | | Minor: the wrapped error drops its cause and type | Fixed: the cause is kept; three typed errors pass through; test R7 |
| 2 | Approved | Important: the blob store's conditional delete has not run against Azure Blob Storage | A discard case was added to the shared conformance helper, with added lines only. It passes on the filesystem store. The Azure run is a follow-up: the pod has no storage account. |
| 2 | | Minor: on the discard path the open's reset is skipped, and the spec says otherwise | The two sentences of the design spec are corrected, and a risk row names it |
| 2 | | Minor: the row is read even when the found snapshot is this turn's own save | Not changed after the approval. Follow-up. |
| 2 | | Minor: a cancelled attempt still runs the discard | Not changed. The reviewer marked it as not required. Follow-up. |

The change after the approval is small. It adds one test case to a helper and corrects sentences in two documents. No product code changed after the reviewed head.

### Review of the Rebuild

A reviewer from another model family (GPT-6.2 Sol) read the rebuilt head `e31166b5c` and the draft documents. It did not run tests. Its verdict was "changes required", with eight findings. None is a fault of the merge. Three were wrong statements in the drafts, and they are corrected. The others exist without the rebuild, and they are follow-ups.

| # | Finding | Where it comes from | What was done |
|---|---|---|---|
| 1 | The discard names an old-format snapshot as version 0 with no key. A second old-format upload looks the same, so the discard can delete it. | The design of this change, as approved in round 2 | Follow-up. On a first turn every old-format snapshot is a copy of an earlier use, or a folder that saved no turn. The delete before this change had no condition at all. |
| 2 | The filesystem store's discard reads the metadata file leniently, and it ignores a failed unlink. | This change; the strict read is new in PR 526 | Follow-up. It needs a metadata file that cannot be read. The blob store, which production uses, has no such read. The draft sentence that said otherwise is corrected. |
| 3 | A stale first attempt can still delete a save that a new key made at the same turn index. | Finding F18, known since round 2 | Follow-up, as before. The changelog sentence now says "under the same turn key". |
| 4 | A returned error before the turn start marks the opening prompt as recorded. | PR 526, issue 513 | Outside this change. Reported to the coordinator for PR 526. |
| 5 | The epoch reset and the corrupted-transcript reset still delete without a condition. | Main | Follow-ups. The second one was already listed. |
| 6 | A leftover folder of an earlier use is trusted. | Finding F17, known | Follow-up, as before. |
| 7 | The draft's three model cases did not reach the conditional upload or the swapping restore. | The draft | Correct. The cases were replaced: each names the switch that acts, and two have a twin that shows it. The limits are stated in the model's README. |
| 8 | The draft diff had no generated case tables and checksums. | The review input only | The branch has them, and `check-packet.sh` passes. |

The reviewer confirmed two points by reading the code. The new test D7 fails with a delete in place. The new expected value `[2]` hides no lost turn.

## Storage Model Pass

The owner asked on 2026-12-13 that the store's own model covers the new delete. The model is `SnapshotStore.tla` in `docs/formal/session-orchestration`. This pass added the delete to it and ran every case of that folder.

### What the Model Found

| # | Finding | Store | Result |
|---|---|---|---|
| 1 | The discard dropped unlink errors and reported a delete. | Filesystem | **Fixed.** It throws, except for a missing file. Test added. |
| 2 | A first turn keeps the version of the snapshot it deleted as its save base. Its save can replace another attempt's save of the same turn. | Both | Open. It is on main too. A test marked `it.fails` shows it. Follow-up. |
| 3 | After a key change, a stale attempt under the first key deletes the turn that was saved under the new key. | Both | Open. It is finding F18, now shown at the store. |
| 4 | The discard does not tell two old-format snapshots apart. | Both | Design limit. In the model no saved turn is lost. Follow-up. |
| 5 | An old-format write that looked at the store before the discard lands after it. | Filesystem | Follow-up. Related to issue 527. |
| 6 | A leftover folder of the earlier use is uploaded after the discard. | Both | Follow-up. It is finding F17, a second way. |
| 7 | A discard that loses the store's lock removes another attempt's save. | Filesystem | Issue 527. |

Finding 2 was fixed first, with a save base of 0 for a first turn. That fix was withdrawn. An existing test of main, in `workflow-intake-adoption.test.js`, expects version 2 after a first turn that deleted version 1. No existing test may change. The model checks that fix and a second one as proposed fixes.

### What Changed

| File | Change |
|---|---|
| `packages/sdk/src/session-store.ts` | The filesystem discard throws on an unlink error other than a missing file. An epoch chain gets the same rule. |
| Six files under `packages/sdk/src` | `TLA+:` comments for `SnapshotStore.tla`. The comments for `TurnConsistency.tla` are unchanged. |
| `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js` | A test of the fix. A test of finding 2: one part reaches the trace, one part is marked `it.fails`. |
| `docs/formal/session-orchestration` | The model, 73 cases, a correspondence file, `check-annotations.py`, the README section. |
| `CHANGELOG.md` | Two sentences in the entry of this change. |

### Tests and Model Runs of This Pass

| Check | Result |
|---|---|
| Test of the fix, before the fix | Fails: the discard returns true while the snapshot is stored |
| Test of finding 2 | The store ends at version 2 with the other attempt's turn gone. The `it.fails` part fails as expected. |
| Main `498c7bf0` (PR 519, migration 0110) merged into the branch: merge commit `cc940d3f` | No conflict. The two changes share no file. |
| `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` on the merged code | Passed; 0 privacy findings |
| 15 local test files on the merged code | 229 tests: 225 pass, 0 fail, 3 written to fail (`it.fails`), 1 skipped. The list is below the table. |
| SDK unit tests (`npm run test:unit`) on the merged code | 3,386 tests: 3,385 pass, 0 fail, 1 skipped |
| `session-orchestration`: `./check-packet.sh` | `OK: 437 cases; SHA256SUMS OK` |
| `session-orchestration`: `./run-tlc.sh`, every case | 437 of 437 as expected, 0 PARTIAL, 0 VOID: 177 PASS, 250 expected safety violations, 10 expected liveness violations |
| `session-orchestration/check-annotations.py` | `67 comments in the code, every name defined: yes; CORRESPONDENCE-0d7b8b2b-ss4.md: 13 rows with a comment, 13 comments that name a new definition, 0 differences` |
| `session-consistency/check-annotations.py` | `119 rows with a comment, 119 comments in the code, 0 differences` |
| Independent review | GPT-6.2 Sol, read only: "changes required", 8 points. Each is applied or answered in the README section. No second round. |

The 15 test files are this change's tests, the snapshot protocol tests of both stores, the hostile-environment and lineage tests, and the turn tests. The list also has `workflow-intake-adoption.test.js`, `blob-store.test.js`, `session-store-layout.test.js` and the two local tests that the merge brought. The skipped test is the blob conformance file: the pod has no Azure storage account.

The merge of main came while the model run was in progress. It changes no input of the `session-orchestration` folder: the hashes of the inputs are the same before and after it. Two of its files are near a model. `docs/formal/SessionEventWake.tla` is a model outside both folders. `packages/sdk/src/client.ts` carries one comment of the `OwnedRetry` model; the merge changes another function of that file. The 35 `OwnedRetry` cases ran again on the merged code. Each ends as in the full run, and each passing case has the same state count.

The `session-consistency` folder did not run again. None of its inputs changed.


## Fix Round 2 (Batch ss5)

An independent review of head `58d103f5` returned `changes_required` with 5 blockers and 3 important findings. Every finding was fixed in code, tests, model, and documents.

### Pre-Existing Risks on Main vs New Mechanisms in PR 525

| Risk or mechanism | On main (`498c7bf0`)? | What PR 525 changes |
|---|---|---|
| Stale first-turn save base overwriting a competing same-key `v1` at `v2` | Yes | Unchanged. Tracked in its own PR; `it.fails` test and Blob-only comparison cases kept. |
| Key change at turn index 0 (F18) | Yes (unconditional reset deleted at any time) | Narrowed to matching `foundSnapshot` before `turnHigh > 0`, though delete now runs before open. Still open; needs admission/incarnation fencing. |
| Legacy `v0` alias (two old-format snapshots share version 0 and empty key) | Yes (unconditional reset deleted any replacement) | Narrowed to old-format snapshots; still lacks ETag/incarnation identity. |
| Filesystem stale legacy write after discard (`writeLegacySnapshot` checks only versioned absence) | Yes (exists after main's unconditional reset too) | Unchanged; fixing lock reaping alone will not close it. |
| Re-uploading an earlier-use local folder after discard (F17) | Yes (trusting old local folder and republishing it after reset) | Unchanged; follow-up incarnation fence for built-in stores. |
| Filesystem CAS lock reaping (issue 527) | Yes (lock reap and overwrite exist on main) | **New caller:** captured-path `discardSnapshot` under a reaped CAS lock is new because main's reset did not take that lock. Modelled accurately in batch ss5 (including orphaned newer-version archive). |
| Partial filesystem discard leaving stale metadata over a reused archive name (P1) | No (PR 525's strict unlink loop stopped before `meta.json`) | **Fixed in Fix A:** versioned discard unlinks leftover epoch-0 legacy archive, then `meta.json`, then versioned archive. |
| Reused session id keeping earlier snapshot on stores without `discardSnapshot` or payloads without `snapshot` (P2) | No (main's turn-0 reset deleted it) | **Fixed in Fix Round 3:** removed round-2 pre-open deletes; non-conditional paths run main's turn-0 reset inside `getOrCreate`. |

### Scope of the Replay Promise

The lossy-replay guard covers the pre-open refused-resume recovery path (`attemptStoreRecovery` in `session-proxy.ts`). It does not change two pre-existing paths:

- Live corrupted-transcript recovery (`session-proxy.ts`) still calls `resetSessionState` and replays fresh.
- Epoch-start reset (`_resetSessionStateForEpoch` in `session-manager.ts`) still deletes its epoch chain unconditionally.
- The retried open after `attemptStoreRecovery` still omits `transcriptEpoch` (pre-existing). Usually it resumes the folder that `attemptStoreRecovery` restored; if it re-hydrates, it can consult epoch 0. The epoch-unlink tests do not prove that retry path.

### Per-Finding Disposition (Final Review + SS4-1 through SS4-8)

| # | Finding | Status | Where or why |
|---|---|---|---|
| 1 | P1: Partial filesystem discard can expose a torn snapshot on retry (`session-store.ts`, SS4-7) | Fixed | `packages/sdk/src/session-store.ts` (`discardSnapshot` unlinks epoch-0 fixed archive, then `meta.json`, then versioned archive). Five new RED-then-GREEN tests in `refused-resume-keeps-snapshot.test.js`. They cover epoch-0 leftover legacy, epoch 0/1 meta unlink failure, and archive unlink failure with name reuse and interrupted save. |
| 2 | P2: Stores without conditional discard and payloads without `snapshot` keep old state (`session-proxy.ts`) | Fixed | `session-manager.ts` (`keepStoredSnapshot = supportsVersionedSnapshots(this.sessionStore)`), `session-lifecycle.ts` (guarded `delete()` fallback when `discardSnapshot` is absent), `session-proxy.ts` (turn-0 probe and discard when payload omits `snapshot`). Four new tests in `refused-resume-keeps-snapshot.test.js`; `design-spec.md` row corrected. |
| 3 | Model fused steps, missing failed-open recovery, and global FS exclusion (`SnapshotStore.tla:1238`, SS4-3, SS4-4) | Fixed | Reworked `SnapshotStore.tla` into atomic actions (`FtProbe`/`FtRestore`, `FtRemoveDir`/`FtReadRow`, `FtDiscard*`/`FtOpen`/`FtTurnStart`, `FtOpenRecover`, `InflightDeleteLand`), independent CMS/deleted-row/missing-etag/own-key-rerun outcomes, and scoped `fsLockHolder`. Updated `CORRESPONDENCE-75b59a9e-ss5.md` and `TLA+:` comments. |
| 4 | Filesystem model did not track physical files, unlink order, or reap residue (`SnapshotStore.tla:1413`, SS4-6) | Fixed | Added `fsMeta`, `fsTars[0..MaxVer]`, `fsEpochLeftover`, ordered per-file `FtDiscardFsUnlink`, `FsLockReap`, two-step `FsCommitRenameTar`/`FsCommitRenameMeta`, `Inv_FsNoStaleMeta`, `Inv_FsNoTornSnapshot`, `fault.ss-discard-archive-first-*`, and `wit.ss-d520-fs-orphan-after-reap`. |
| 5 | Blob absence ABA, versioned lineage, D1 ancestry, and independent D4 check (`README.md:700`, SS4-1, SS4-5) | Fixed | Added 2-worker Blob absence ABA findings (`find.ss-d520-absence-aba-blob`, `-crash-blob`), versioned lineage check, `ProtectedContent` ancestry check, reader-visible D4 check, and explicit bounds tables. |
| 6 | Stale-base comparison scope and witness strength (`README.md:780`, SS4-8) | Fixed | Scoped stale-base comparison descriptions in `README.md` and `design-spec.md` (Blob-only, versioned head, omitted invariants, `first-base-0` keyless v0 risk). Bound `W_NoDiscardAfterCrash` to `crashedFtKey`, split 404/412 retry and cond witnesses, and added slow-hydrate span and directed-dehydrate witnesses. |
| 7 | Separate pre-existing main risks from new discard mechanisms (`implementation-report.md:326`) | Fixed | Added the separation table above; stopped claiming captured-path reaped-lock discard is safe or unchanged from main. |
| 8 | Scope the replay promise to the refused-open path (`session-proxy.ts`) | Fixed | Scoped the guard and limitations in `design-spec.md` and the section above. |
| SS4-2 | Key change at turn index 0 | Fixed | Handled in ss4 (`find.ss-d520-key-change-blob`, `-fs`); kept in ss5. |

### Verification of Fix Round 2

| Check | Result |
|---|---|
| New tests on `58d103f5` before Fix A and Fix B | 6 of 6 failed for the expected reasons (stale metadata over reused `v1` archive; old snapshot kept on custom legacy store, custom versioned store without `discardSnapshot`, and no-snapshot payload). |
| `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Passed; 0 privacy findings. |
| Repository wording scan (`packages/app/web/test`) | 3 of 3 pass. |
| `npm run test:api --workspace=pilotswarm-sdk` | 64 of 64 pass. |
| `npm run test:unit --workspace=pilotswarm-sdk` | 3,386 tests: 3,385 pass, 0 fail, 1 skipped. |
| 15 targeted local test files on disposable PG16 (`refused-resume-keeps-snapshot.test.js`: 34 pass + 1 `it.fails`) | 240 tests: 236 pass, 0 fail, 3 expected fail (`it.fails`), 1 skipped (`snapshot-protocol-blob.test.js`, no Azure storage). |
| `docs/formal/session-orchestration`: `./check-packet.sh` | `OK: 463 cases; SHA256SUMS OK` (437 before, 463 after; +26 ss5 cases). |
| `docs/formal/session-orchestration`: `./run-tlc.sh` (all 463 cases) | 463 of 463 as expected (184 PASS, 269 expected safety, 10 expected liveness), 0 PARTIAL, 0 VOID; total 6,082 s; largest overall `ss.hostile-everything-legacy` (37,732,727 distinct states); largest ss4/ss5 `ss.d520-hostile-crash-legacy` (34,779,757 distinct states). |
| `docs/formal/session-orchestration/check-annotations.py` | `71 comments in the code, every name defined: yes; CORRESPONDENCE-75b59a9e-ss5.md: 17 rows with a comment, 17 comments that name a new definition, 0 differences`. |
| `docs/formal/session-consistency/check-annotations.py` | `119 rows with a comment, 119 comments in the code, 0 differences`. |
| Existing-on-main test lines changed in Fix Round 2 | None (the only 3 lines changed vs main remain the 3 owner-approved lines from earlier rounds). |
| New public flags, settings, exports, events, or stored fields | None. |


## Fix Round 3 (Batch ss6)

Review round 2 on head `6e757678` returned `changes_required` with 4 blockers and 3 important findings. Fix round 3 simplified Fix B by removing code, narrowed Fix A to `tarFile`-named snapshots, and aligned `SnapshotStore.tla` and all documents with the code.

### Product Code Removed and Simplified

- **Removed** `SessionStateStore.delete` fallback and its trace/return-true branch from `discardSnapshotOfEarlierUse` (`session-lifecycle.ts`, 15 lines removed). Without `discardSnapshot`, it returns `false` and logs nothing.
- **Removed** the turn-0 pre-open probe-and-discard block for payloads without snapshot coordinates (`session-proxy.ts`, 21 lines removed).
- **Added** `conditionalDiscardActive = Boolean(lifecycle && typeof lifecycle.store.discardSnapshot === "function")` in `session-proxy.ts`, threaded through `SessionManager.getOrCreate`'s existing internal options object (`keepStoredSnapshot`).
- **Scope statement:** the issue 520 guard and conditional discard apply only when the store is versioned with `discardSnapshot` and the payload carries snapshot coordinates. Every other path runs main's exact turn-0 reset inside `getOrCreate`, after SDK client initialization, with main's best-effort delete and known races.

### Disposition of Round 2 Findings and Round 1 "Partly" Rows

| Item | Status | Where or why |
|---|---|---|
| R2 #1 (`session-proxy.ts`, R1 Final 2) | Fixed | Removed pre-open fallback delete and no-snapshot probe/discard; non-conditional paths run main's reset inside `getOrCreate`. Added failed-open winner tests failing on `6e757678`. |
| R2 #2 (`session-lifecycle.ts`, R1 SS4-5) | Fixed | Removed `delete()` fallback that logged and returned `true` without confirmation; modelled best-effort `"delete-noop"` inside `FtOpen`. |
| R2 #3 (`SnapshotStore.tla`, R1 Final 3, SS4-3, SS4-4) | Fixed | Added `Store = "no-snapshot"`; fixed `FtRestore` to branch on `wProbeOwnKey` (foreign HEAD -> own-key download hydrates, exposing `find.ss-d520-foreign-head-own-key-blob`); added `FtRemoveDir` failure; split `FtOpenRecoverProbe`/`FtOpenRecoverHydrate`/`FtOpenRetry`/`FtLossyOpen` and `FtWriteSentinel`/`FtTurnStart`; allowed `FtOpen` failure before/after reset delete; listed remaining combined steps in `README.md`. |
| R2 #4 (`SnapshotStore.tla`, R1 Final 1, Final 4, SS4-6, SS4-7) | Fixed / Narrowed | Narrowed Fix A guarantee to `tarFile`-named (versioned) snapshots under intact lock (`design-spec.md`, `README.md`, `SnapshotStore.tla` "Not modelled"); added observation test for pre-existing fixed-name legacy two-file window; enabled D4 check after lock reap; bound `W_NoFsOrphanAfterReap` to replacement's different-version archive; carried reaped-lock cleanup under issue 527. |
| R2 #5 (`refused-resume-keeps-snapshot.test.js`) | Fixed | Labelled the conditional-discard racing-winner test as a control (passes on `58d103f5` and `6e757678`). Added failed-open winner tests and turn-2 fresh-preamble checks. |
| R2 #6 (`SnapshotStore.tla`, R1 Final 5, Final 6, SS4-1, SS4-8) | Fixed / Narrowed | Fed `commit_probed` into `ProbesNowOld` (`earlierCameBackStale`); synced ss4 and ss5/ss6 README tables so Blob stale-write is bounded; bound `W_NoDiscardAfterCrash` to `wNewC[w] > crashedFtC` and `W_NoInflightDeleteAfterRetry` to `attemptC`. |
| R2 #7 (`session-proxy.ts`) | Narrowed | Kept stale save base (own PR), issue 527 reaped-lock cleanup, F17/F18, legacy identity, and legacy-write fencing separate from compatibility parity. |

### Truthful Test Matrix (on `58d103f5`, `6e757678`, and `b8ca718d`)

| Test case in `refused-resume-keeps-snapshot.test.js` | `58d103f5` | `6e757678` | `b8ca718d` |
|---|---|---|---|
| P1: epoch 0 leftover fixed-name archive unlink fail | Fail | Pass | Pass |
| P1: epoch 0 and epoch 1 meta.json unlink fail + name reuse | Fail | Pass | Pass |
| P1: epoch 0 and epoch 1 archive unlink fail after meta removal | Fail | Pass | Pass |
| Fix A limit: fixed-name legacy two-file window (observation) | Pass | Pass | Pass |
| P2: custom legacy store stopped first turn + turn 2 cold check | Fail | Pass | Pass |
| P2: custom versioned store without `discardSnapshot` stopped first turn + turn 2 | Fail | Pass | Pass |
| P2: custom versioned store without `discardSnapshot` replacement + failed open | Pass | **Fail** | Pass |
| P2: no-snapshot payload stopped first turn + turn 2 | Fail | Pass | Pass |
| P2: no-snapshot payload saved winner + failed open | Pass | **Fail** | Pass |
| Control: conditional-discard store keeps racing winner (fresh & `turnHigh=1`) | Pass | Pass | Pass |

### Verification of Fix Round 3

| Check | Result |
|---|---|
| `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Passed; 3,457 files, 0 privacy findings. |
| Repository wording scan (`packages/app/web/test`) | 3 of 3 pass. |
| `npm run test:api --workspace=pilotswarm-sdk` | 64 of 64 pass. |
| `npm run test:unit --workspace=pilotswarm-sdk` | 3,386 tests: 3,385 pass, 0 fail, 1 skipped. |
| 15 targeted local test files on disposable PG16 (`refused-resume-keeps-snapshot.test.js`: 37 pass + 1 `it.fails`) | 243 tests: 239 pass, 0 fail, 3 expected fail (`it.fails`), 1 skipped. |
| `docs/formal/session-orchestration`: `./check-packet.sh` | `OK: 468 cases; SHA256SUMS OK` (437 before fix rounds, 463 after round 2, 468 after round 3). |
| `docs/formal/session-orchestration`: `./run-tlc.sh` (all 468 cases) | 468 of 468 as expected (184 PASS, 274 expected safety, 10 expected liveness), 0 PARTIAL, 0 VOID; total 6,472 s; largest `ss.d520-hostile-crash-legacy` (38,428,252 distinct states). |
| `docs/formal/session-orchestration/check-annotations.py` | `74 comments in the code, every name defined: yes; CORRESPONDENCE-b8ca718d-ss6.md: 20 rows with a comment, 20 comments that name a new definition, 0 differences`. |
| `docs/formal/session-consistency/check-annotations.py` | `119 rows with a comment, 119 comments in the code, 0 differences`. |
| Existing-on-main test lines changed | None new (only the 3 owner-approved lines from earlier rounds remain). |
| New public flags, settings, exports, events, or stored fields | None. |

## Compatibility

No existing surface changed: no SDK export, route, tool, flag, setting, event type, stored field, migration or orchestration code. The additions are an optional store method, an optional field on the lifecycle context and two helper functions.

### Rules Relaxed for This Change

| Rule | Why the fix needs it | What it touched | Approval |
|---|---|---|---|
| `existing-test-edit` | PR 514 wrote the promise tests of F2 and F11 with `it.fails`. They fail once the promise holds. | File `packages/sdk/test/local/turn-consistency-findings.test.js`, two tests. Each changes from `it.fails(` to `it(`. The assertions do not change. The file's header comment gains two lines. | Affan Dar, 2026-12-12 21:50 PST, for issue 520 only |
| `existing-test-edit` | The test's session-manager double does no first-turn reset, so the folder of the lost attempts stayed. The fix moves the removal of that folder into the turn activity, which the test runs for real. | File `packages/sdk/test/local/workflow-intake-adoption.test.js`, case "lossy-fresh control". One expected value changes. Old: `[1, 2]`. New: `[2]`. A two-line comment says why. The fixture is not edited. | Affan Dar, 2026-12-13 08:14 PST, for issue 520 only |

Every edited line of an existing test:

```diff
+ * Issue 520 fixed findings F2 and F11 (a first-turn open keeps the stored snapshot; no lossy replay over a stored
+ * snapshot). Their promise tests are ordinary `it` tests now; F1 and F3 are still written with `it.fails`.
-    it.fails("promise P1: the turn that was reported as saved is still in the store", () => {
+    it("promise P1: the turn that was reported as saved is still in the store", () => {
         expect(seen.storedVersion).toBe(1);
-    it.fails("promise P1: the saved turn 1 is still in the store after turn 2", () => {
+    it("promise P1: the saved turn 1 is still in the store after turn 2", () => {
         expect(seen.turn1RunsInStore).toBe(1);
```

```diff
             expect(await h.snapshots.probe()).toMatchObject({ version: 2, turnKey: keyOf(fresh) });
-            expect(h.snapshots.modelRuns().map(run => run.modelRun)).toEqual([1, 2]);
+            // Issue 520: the fresh attempt is a first turn, and the turn activity now removes the folder that the lost
+            // attempts left (the real session manager's first-turn open did that; this fixture's double does not).
+            expect(h.snapshots.modelRuns().map(run => run.modelRun)).toEqual([2]);
```

Why production behavior is the same. The check reads the model runs in the local session folder. The fresh attempt after the lossy handoff runs with turn index 0. On main the real session manager removes the folder at such an open (`getOrCreate`, turn index 0, `_resetSessionState`). The fixture replaces the session manager, and its double never removed the folder. With this change the turn activity removes it before the open, and the test runs that activity for real.

| Check | Command | Result |
|---|---|---|
| Test files that differ from the batch branch | `git diff --stat origin/waldemort/batch3-2026-12..HEAD -- packages/sdk/test` | Four files: the new test file, the two edited files above, and the conformance helper with added lines only |
| Lines of the edited existing tests | `git diff origin/waldemort/batch3-2026-12..HEAD -- packages/sdk/test/local/turn-consistency-findings.test.js packages/sdk/test/local/workflow-intake-adoption.test.js` | The changed lines above: six in the first file, one changed and two added in the second |
| The same against main | `git diff --stat origin/main...HEAD -- packages/sdk/test` | It also lists the tests of PR 526, because this change follows it |

No other existing test, fixture, snapshot or helper behavior is edited or deleted.

## Changelog Entry

`CHANGELOG.md` has the entry now, in the "Unreleased" section that PR 526 writes: "A refused resume keeps the session's stored snapshot". The first build did not edit the file and kept the text here.

## Follow-ups

| Follow-up | Why |
|---|---|
| A first turn's save base after its discard | The base stays the version of the deleted snapshot. The save can replace another attempt's save of the same turn. It is on main too. The model cases are `find.ss-d520-stale-base-blob` and `-loop-blob`. Two proposed fixes pass in the model: `comparison.ss-d520-first-base-0` and `comparison.ss-d520-commit-no-head`. The owner chooses. |
| Give the discard an identity for old-format snapshots | An old-format snapshot has no version or key. In the storage model no saved turn is lost this way. Its case `comparison.ss-d520-found-etag` checks the ETag fix for the blob store. |
| Filesystem store: a strict head read in the discard | The discard uses the lenient metadata read. PR 526 added a strict read for the legacy write only. |
| Filesystem store: a legacy write after a discard | Its check is "no versioned snapshot is stored". The model case is `find.ss-d520-stale-legacy-write-fs`. Issue 527, the store's lock, is the related issue. |
| Filesystem store: a discard that loses the store's lock | The model case is `find.ss-d520-lock-lost-fs`. Issue 527 owns it. |
| The epoch reset deletes its epoch's chain with no condition | `_resetSessionStateForEpoch`. It is on main. |
| Bind the default cases of the turn consistency model to the merged code | They describe `9c9f6f01`: issue 520 on main, without issue 466 and the rest of issue 317. That needs four switches on in every case, new left-out lists and new line numbers in the code map. PR 526 has the same gap for its own cases. |
| Finding F17, a second way | A crashed restore leaves the folder of the earlier use. The idle cleanup uploads it after the first turn's discard. The trace was seen while the merged cases were chosen. It does not depend on PR 526. The storage model has it as `find.ss-d520-earlier-comes-back-blob` and `-fs`. |
| Run `npm run test:local:snapshot-blob` where an Azure storage account exists | The blob store's conditional delete is the production path. It ran only against a fake container that enforces `If-Match`. |
| Check the found snapshot's key before the row read of the first-turn discard | A failed row read fails an attempt that had nothing to discard. The model has no such step. |
| Skip the first-turn discard in an attempt that knows it lost its lock | It narrows finding F18. |
| Finding F16: a first prompt that saved and then gave up unheard | The next prompt drops that save. The model's proposed fix `giveup-index` closes it. |
| Finding F17: a clean folder that a crashed restore left is trusted on a reused session id | The trust decision with nothing stored cannot tell that folder from this session's own. |
| Finding F18: a stale first attempt after a key change at the same turn index | Its discard deletes the saved turn. Before this change its reset deleted it at any moment. The storage model has it as `find.ss-d520-key-change-blob` and `-fs`. |
| A stored snapshot that the SDK refuses on every worker | Every prompt ends in state `error` after 3 attempts, with the snapshot kept. No path starts the session fresh by itself. |
| The explicit reset of the corrupted-transcript recovery | It still deletes the stored snapshot with no condition. |
| An attempt of the earlier use that goes on after a system-session restart | The restart resets the row's turn high mark, so that attempt's discard cannot see that it is stale. |

## Source References

| Claim | Where |
|---|---|
| The guard and the first-turn discard | `packages/sdk/src/session-proxy.ts`, the `runTurn` activity |
| The reset rule | `packages/sdk/src/session-manager.ts`, `_resetSessionState` and `getOrCreate` |
| The discard helpers and the recorded finding | `packages/sdk/src/session-lifecycle.ts` |
| The conditional delete | `packages/sdk/src/snapshot-protocol.ts`, `packages/sdk/src/blob-store.ts`, `packages/sdk/src/session-store.ts` |
| The new tests | `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js`, `packages/sdk/test/helpers/snapshot-conformance.js` |
| The model, its cases and its code map | `docs/formal/session-consistency/`, `CORRESPONDENCE-9c9f6f01.md` |
