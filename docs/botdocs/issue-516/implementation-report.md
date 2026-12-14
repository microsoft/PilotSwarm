# Implementation Report — Issue 516: Forward Paging From Sequence 0 in Session Events

**Status:** Implemented
**Repository:** `microsoft/PilotSwarm`
**Branch:** `waldemort/issue-516-getsessionevents-after-seq-0-returns-the`
**Base SHA (`origin/main`):** `e72cfe00e24789d31ffe01a3d436da98e38e20dc`
**Stacked on:** PR `#526`, branch `waldemort/batch3-2026-12`, merged in at `69160a225ab4d888be529713b75a84b440a5bff1`
**Issue:** [microsoft/PilotSwarm#516](https://github.com/microsoft/PilotSwarm/issues/516)

---

## What Changed and Why

PostgreSQL function `cms_get_session_events` previously checked `p_after_seq IS NOT NULL AND p_after_seq > 0`. Passing `0` fell through to the `ELSE` branch and returned the newest page instead of the oldest page. Callers trying to forward-page from sequence `0` silently missed older events.

| Area | Change |
|---|---|
| CMS migration `0110` | Added `packages/sdk/src/migrations/session-events-after-seq-zero-0110.ts` and `0110_diff.md`, registered in `packages/sdk/src/cms-migrations.ts`. Replaced both 3-arg and 4-arg overloads of `cms_get_session_events` with `p_after_seq >= 0`, keeping signatures and `RETURNS SETOF session_events` unchanged. |
| Client and UI callers | Updated `WebPilotSwarmSession._catchUp`, `PilotSwarmSession._poll`, and `PilotSwarmUiController.syncSessionEvents` to omit `afterSeq` (`undefined`) when `lastSeenSeq` or `lastSeq` is `0`, preserving latest-page initial catch-up. |
| Docs and descriptions | Updated MCP `get_session_events` description and `after_seq` schema, SDK JSDoc on `SessionCatalogProvider` and `PilotSwarmManagementClient`, Web API `protocol.js` + regenerated `generated-op-methods.ts`, `docs/api/reference.md`, `docs/api/building-a-custom-ux.md`, and `docs/formal/SessionEventWake.tla` comment. |
| Tests and pin fixture | Added PG16 integration (`cms-events-after-seq-zero.test.js`), SDK unit (`session-events-after-seq-zero-0110.test.mjs`), UI (`sync-events-cursor.test.mjs`), and MCP (`get-session-events-cursor.unit.mjs`) tests. Appended a `0110` shape test to `cms-migrations-shape.test.mjs` and updated `composition-migrations.json`. |

---

## Deviations From Specs

- Updated `docs/api/reference.md` and `docs/api/building-a-custom-ux.md` after Review Round 1. Both Web API guides now match `protocol.js` and omit `afterSeq` on initial connect.
- Registered `packages/app/mcp/test/unit/get-session-events-cursor.unit.mjs` in `packages/app/package.json` (`test:mcp`) so CI executes the new MCP unit test automatically.
- Removed the duplicate migration-shape test from `session-events-after-seq-zero-0110.test.mjs` after Review Round 1, leaving `cms-migrations-shape.test.mjs` as the single migration-shape owner.

---

## Test Results

All tests ran on `pse-devws4-builder-0` with Node `24.22.1`, ambient `PG*` and `AZURE_*` variables unset, and disposable PostgreSQL `16.15` on `127.0.0.1:5510`. New regression tests were written first and verified to fail before the fix (TDD RED).

| Command | Result | Details |
|---|---|---|
| `npm run build` | Passed | Built `pilotswarm-sdk`, `pilotswarm-horizon-store`, and `pilotswarm` cleanly. |
| `npm run lint` | Passed | `tsc --noEmit` returned `0` errors. |
| `node scripts/check-repository-privacy.mjs` | Passed | `3376` indexed files; `0` findings. |
| `node --test packages/sdk/test/unit/session-events-after-seq-zero-0110.test.mjs packages/sdk/test/unit/cms-migrations-shape.test.mjs packages/sdk/test/unit/web-client-op-coverage.test.mjs packages/sdk/test/unit/regen-opening.test.mjs` | Passed | `17/17` passed (`0` failed). |
| `node --test packages/sdk/api/test/protocol.test.mjs packages/app/ui/core/test/sync-events-cursor.test.mjs packages/app/ui/core/test/store-batch-and-blocks.test.mjs packages/app/ui/core/test/outbox-reconcile.test.mjs packages/app/ui/core/test/workflow-simplified-final-review.test.mjs packages/app/ui/core/test/fifo-overflow.test.mjs packages/app/ui/core/test/turn-control-history.test.mjs packages/app/web/test/api-router.test.mjs packages/app/mcp/test/unit/get-session-events-cursor.unit.mjs` | Passed | `93/93` passed (`0` failed). |
| `npm run test:mcp --workspace=pilotswarm` | Passed | All MCP unit suites passed, including `dispatch.unit.mjs` (`61/61`) and `get-session-events-cursor.unit.mjs` (`1/1`). |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/cms-events-after-seq-zero.test.js test/local/cms-event-type-filter.test.js test/local/cms-read-bounds.integration.test.js test/local/session-event-wake.test.js test/local/tool-composition-historical.test.js test/local/pg-migrator.test.js` | Passed | `6/6` files, `23/23` tests passed on local PG `16.15`. |

---

## Rebuild on the Batch Branch

On 2026-12-13 this branch moved onto the batch branch `waldemort/batch3-2026-12` of PR `#526`.
The change of this pull request alone is now the diff against that branch.
Merge this pull request after PR `#526`.

| Step | What was done | Result |
|---|---|---|
| 1 | Merged the batch branch at `1dd043977` into this branch at `79eefa18a`. Merge commit: `4e52af568`. | No conflict. The merge removed all 25 files of this change. |
| 2 | Reverted the batch's revert commit `10c4e0790` on this branch. Commit: `4aa00623d`. | All 25 files came back with no conflict. |
| 3 | Compared the diff against the batch branch with the diff of `79eefa18a` against `origin/main`. | Both diffs have the same patch id and the same changed lines. |
| 4 | Changed one expected value in `client-session-subscription.test.js`. Commit: `b8a1ff4b5`. | Both cases of that test pass on both providers. |
| 5 | Merged the batch branch again at `dafe988f4`, after it gained six commits. Merge commit: `34a1d4bac`. | No conflict. The diff against the batch branch holds only this change: 26 files. |
| 6 | Merged the batch branch again at `dde0f176a`, which adds documents only. Merge commit: `fdb5cd017`. | No file under `packages/` differs from `34a1d4bac`. The diff against the batch branch is still the 26 files. |
| 7 | Merged the batch branch at `45a8509bd`, the final code of PR `#526`. Merge commit: `a2f813c60`. | No conflict. The merge changes no file of this change. The diff against the batch branch is the same 26 files. |
| 8 | Merged the batch branch at `69160a225`, which adds documents only. No test ran again. | No file under `packages/` differs from `a2f813c60`. The diff against the batch branch is the same 26 files. |

**Why step 1 removed the change.** The batch branch holds the old merge of this pull request (`0e378be9a`) and the revert of that merge.
Git reads the change as merged and then taken out, so a plain merge keeps it out.

**Issue 517.** Issue 517 is not part of PR `#526` any more. The owner decided that on 2026-12-13 at 14:22 PST, by design.
The batch branch reverted that change, and its code is final at `45a8509bd`. Step 7 merged that commit.
Full run 2 ran before step 7, on a base that still held issue 517.

**Migration number.** The newest migration on `origin/main` and on the batch branch is `0109`. Migration `0110` is still the next number.

### Event readers checked after the merge

The batch changes `client.ts`, `session-dumper.ts` and the chat selectors of the portal. It adds no event read that sends a position.
The rule for every reader: position `0` gives the first page, and no position gives the newest page.

| Reader | Position it sends | Page it gets |
|---|---|---|
| `PilotSwarmSession._poll` (SDK client) | None while its last seen sequence is `0`. After that, the last seen sequence. | The newest page, then forward pages. |
| `WebPilotSwarmSession._catchUp` (Web client) | None while its last seen sequence is `0`. After that, the last seen sequence. | The newest page, then forward pages. |
| `PilotSwarmUiController.syncSessionEvents` (portal) | None while the loaded history has no sequence. After that, its last sequence. | The newest page, then forward pages. |
| `PilotSwarmUiController.catchUpSessionHistory` (portal) | The last loaded sequence. Its caller runs it only for a sequence above `0`. | A forward page. |
| Portal first load and "load more" | None. | The newest page. The first-prompt row of issue 513 is drawn from these loaded events. |
| `getMessages` of both clients, the session dump, the title summary, the graph-search reads, the MCP resources and the MCP debug tool | None. | The newest page. |
| `PilotSwarmManagementClient._waitForStopOutcome` | The sequence of the Stop control, which is above `0`. | A forward page. |
| Both management clients, the HTTP and Node transports, the Web API operation and the MCP tool `get_session_events` | The caller's value, unchanged. | Position `0`: the first page. No position: the newest page. |
| `regen-worker.ts`, opening messages | `0`. | The first page, as that code intended. |
| `scripts/smoke-durable-filesystem.mjs` and `scripts/smoke-native-filesystem.mjs` | `0`, with limit `1000`. | The first page. |

### Checks after the last merge, on commit `a2f813c60`

These checks ran on 2026-12-13 from 18:07 to 18:20 PST, on the dev workspace pod with Node `24.22.1`.
Every `PG*` and `AZURE_*` variable was unset first. The HorizonDB part used the documented settings file.

| Check | Result |
|---|---|
| `npm ci`, `npm run build` and `npm run lint` | Pass. |
| `node scripts/check-repository-privacy.mjs` | Pass: `3449` indexed files, `0` findings. |
| SDK unit tests | `3386` tests: `3385` pass, `0` fail, `1` skipped. |
| SDK API tests | `64` of `64` pass. |
| App tests | Host `28`, CLI `19`, web `352`, UI core `2154`, MCP server `4`: all pass. |
| 17 affected database files on local PostgreSQL `16.15` | `167` of `167` tests pass. |
| The same 17 files on live HorizonDB | `167` of `167` tests pass, on the first try. No index build stalled. |

The batch deleted `child-retry-backoff-parent.test.js` with issue 517. The list holds the batch's new `interrupted-wait-always-resumes.test.js` in its place.
No full run followed step 7. The merge of step 7 changes 8 files under `packages/`, and none is a file of this change.
`client.ts` and the `SessionEventWake` model files are identical to the commit of the TLC run.

### Earlier checks, on commit `34a1d4bac`

All checks ran on the dev workspace pod with Node `24.22.1`, on commit `34a1d4bac`.
Every `PG*` and `AZURE_*` variable was unset first.
The HorizonDB part used the documented settings file and one random schema per test file.

| Check | Result |
|---|---|
| `npm run build` and `npm run lint` | Pass. |
| `node scripts/check-repository-privacy.mjs` | Pass: `3454` indexed files, `0` findings. |
| SDK unit tests | `3386` tests: `3385` pass, `0` fail, `1` skipped. |
| SDK API tests | `64` of `64` pass. |
| App tests | Host `28`, CLI `19`, web `352`, UI core `2154`, MCP server `4`: all pass. |
| 17 affected database files on local PostgreSQL `16.15` | `172` of `172` tests pass. |
| The same 17 files on live HorizonDB | `172` of `172` tests pass. |
| TLC on `docs/formal/SessionEventWake.tla`, safety configuration | No error: `35,012` distinct states, `190,360` generated, depth `20`. |
| TLC on the same model, witness configuration | The expected trace of 11 states. |

The 17 files are the paging and migration tests, the edited test, and the tests that the batch's six new commits add or change.
The model covers `PilotSwarmSession._wake` and `_poll`. Its behavior did not change: a subscriber with no seen event still reads the newest page.
TLC ran on commit `b8a1ff4b5`. The model files and `client.ts` are identical on `34a1d4bac`.

### Full all-providers run 2, on the merged head

Run 2 used the same command and settings as run 1 (next section).
It is the run on the code that this pull request publishes.

| Item | Value |
|---|---|
| Code under test | Commit `fdb5cd0177c9fd88c2a3b67cb0b7615b84881c7f`. Its code and tests are identical to `34a1d4bac`. |
| Base inside that commit | The batch branch at `dde0f176a`. That base still held the change of issue 517. |
| Run | 2026-12-13, 13:38 to 15:31 PST, 112 minutes |
| Providers | Local PostgreSQL `16.15`, then the live HorizonDB test cluster (PostgreSQL `17.11`) |
| Other test runs | None on the two other dev workspaces at the start, and none at a check at 15:19 PST |
| Exit code | `1`: 13 failed tests (see the next section) |

| Provider | Suite | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|---|
| Local PostgreSQL 16 | SDK integration tests (499 files) | 5,137 | 5,107 | 3 | 27 |
| Live HorizonDB | SDK integration tests (225 files) | 2,400 | 2,383 | 10 | 7 |
| Live HorizonDB | HorizonDB store integration tests | 149 | 149 | 0 | 0 |

The pass count on PostgreSQL includes the 5 tests that are written to fail.
The skipped tests are the same files and reasons as in the batch's report.

The suites that do not depend on the provider ran one time, and each passed.

| Suite | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| Deploy script tests | 448 | 405 | 0 | 43 |
| SDK unit and API tests | 3,450 | 3,449 | 0 | 1 |
| HorizonDB store unit tests | 42 | 42 | 0 | 0 |
| App tests: host | 28 | 28 | 0 | 0 |
| App tests: CLI | 19 | 19 | 0 | 0 |
| App tests: web | 352 | 352 | 0 | 0 |
| App tests: UI core | 2,154 | 2,154 | 0 | 0 |
| MCP server unit tests | 4 | 4 | 0 | 0 |

Migration `0110` and the paging tests pass on both providers.

| Test file | PostgreSQL 16 | HorizonDB |
|---|---|---|
| `cms-events-after-seq-zero.test.js` (includes the upgrade from `0109`) | 2 of 2 | 2 of 2 |
| `pg-migrator.test.js` and `pg-migrator-session.test.js` | 4 of 4 | 4 of 4 |
| `tool-composition-historical.test.js` (the migration pin) | 2 of 2 | 2 of 2 |
| `client-session-subscription.test.js` (the edited test) | 2 of 2 | 2 of 2 |
| `session-event-wake.test.js` | 8 of 8 | 8 of 8 |
| `contracts.test.js` (includes the tool-list test that failed in run 1) | 16 of 16 | 16 of 16 |

No test that calls a live model failed in run 2. The log holds no rate-limit refusal of the model pool.

### Failures of run 2

No failure of run 2 comes from this change, as far as the evidence shows. The proof is not equally strong for all 13.

| Tests | Provider | Cause | Evidence |
|---|---|---|---|
| `model-catalog-truth.test.js` (1) and `model-selection.test.js` (2) | PostgreSQL | Not from any change. The model catalog of the dev workspace has no `claude-sonnet-5`. | The error names the missing model, as in run 1. |
| 10 tests in 4 files | HorizonDB | The test environment. The 4 files stalled for 14 to 18 minutes at the start of the phase. Index builds of the tests wait on transactions of the cluster's own `pg_durable` worker. | Each file passed alone on the same commit, two times: 144 of 144 tests. This task observed the wait itself, for up to 35 seconds. The transaction of more than 12 minutes was observed by another run, not by this task. |

The 4 files and their failed tests:

| File | Failed | What failed |
|---|---|---|
| `workflow-sean-scenario.test.js` | 3 of 8 | 2 test timeouts (180 s). 1 follow-on error: the name `fixture-scripted` was already taken. |
| `session-resurrection-guard.test.js` | 2 of 35 | 2 test timeouts (120 s). |
| `sweeper-final-check.test.js` | 2 of 18 | Case T4 (prune) saw the index build of another test file wait on a lock. 1 setup timeout (360 s). |
| `workspace-extras.test.js` | 3 of 11 | 2 test timeouts (180 s). 1 follow-on error: the name `fixture-scripted` was already taken. |

What is known about the stall:

| Observation | Value |
|---|---|
| Start of the 4 files | All four started with the HorizonDB phase, at about 14:41 PST. |
| Duration of the 4 files | 848, 1,066, 968 and 956 seconds. Alone, each file takes 88 to 162 seconds. |
| Setup and cleanup steps of the test files | 5 of them hit their limit of 360 seconds in these 4 files. Those steps create and drop the test schemas. |
| Other files | Files that started after about 14:58 PST ran at normal speed. 217 of the 225 files passed. |
| HorizonDB at 15:20 PST | 97 sessions, no lock waiter and no client transaction older than 60 seconds. |
| This change in the 4 files | None of the 4 test files reads session events with a position. |

One helper of `session-resurrection-guard.test.js` reads events from position `0` with limit `1000`. Its sessions hold far fewer events, so the page is the same before and after this change.

The four files then ran together, to try to reproduce the stall.
The four files ran together 4 times on HorizonDB after the run, 2 times on this head and 2 times on the batch head `dde0f176a`.

| Commit | Run | Result |
|---|---|---|
| This head, `fdb5cd017` | 1 | 71 of 72. Case T4 (cleanup) failed: it saw an index build of `session-resurrection-guard` wait on a lock. |
| Batch head, `dde0f176a` | 1 | 72 of 72 |
| This head, `fdb5cd017` | 2 | 72 of 72 |
| Batch head, `dde0f176a` | 2 | 72 of 72. Three of the 4 files ran about 100 seconds longer than in the other runs. |

The one failure in these runs shows the wait of an index build behind another transaction. It lasted seconds, not minutes.

**The cause of the stall.** The HorizonDB test cluster runs its own `pg_durable` worker in the database that the tests use.
`CREATE INDEX CONCURRENTLY` waits until every transaction that is older than the index build has ended.
The setup of each test file builds indexes this way. While the worker holds one transaction open, every setup step waits.

The coordinator of this work reported the long transaction from the full run 5 of PR `#526`:
the worker holds one transaction for more than 12 minutes while it deletes old instances.
That run has failures of the same kind in files that it does not edit.

This task checked the cluster with read-only queries on `pg_stat_activity`, `pg_locks` and `pg_class`.
It took 50 samples, one every 30 seconds, on 2026-12-13 from 18:07 to 18:31 PST.

| Observation of this task | Value |
|---|---|
| Size of the worker's history table, `_duroxide.history` | About 33,950,000 rows and 215 GB |
| Index builds of test files that wait on a transaction of the worker | 8 index builds, at 2 of the 50 sample times |
| Application name of the transaction they wait on | `pg_durable:worker:duroxide` |
| Statement of that transaction | `SELECT * FROM _duroxide.get_system_metrics()`, which counts the worker's tables |
| Longest wait of an index build in the samples | 35 seconds |
| Longest transaction of the worker in the samples | 69 seconds |
| A transaction of the worker of more than 12 minutes | Not seen in these 24 minutes |
| The delete of old instances | Not seen in these 24 minutes |

What this task confirms: index builds of the tests wait on the worker's transactions, and the worker's tables are large.
What it does not confirm by its own observation: that the worker held a transaction for 14 to 18 minutes during run 2.
The check at 15:20 PST found no long transaction, but the stall had ended at about 14:58 PST.

| Evidence | Location on the dev workspace pod |
|---|---|
| Full log and result files of run 2 | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/run-2/` |
| The 4 files alone, two times each | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/triage-5/` |
| The 4 files together, on both commits | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/triage-6/` |
| Read-only samples of the cluster, 18:07 to 18:31 PST | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/triage-7/` |
| Checks after the last merge | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/targeted-3/` |
| HorizonDB activity at 15:20 PST | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/triage-4/` |

### Full all-providers run 1 (history)

Run 1 tested the head after the first merge of the batch branch. Run 2 replaces it as the evidence for the published code.
The run used the command and settings of the batch's report, `docs/botdocs/batch-batch3-2026-12/all-providers-report.md`.

```bash
HORIZONDB_ENV_FILE=<HorizonDB settings file in /dev/shm> \
PS_TEST_SKIP_STALE_CLEANUP=1 \
PS_TEST_MAX_WORKERS=5 \
PILOTSWARM_TEST_RESULTS_DIR=<log folder>/results \
./scripts/run-tests.sh --all-providers
```

| Item | Value |
|---|---|
| Code under test | Commit `b8a1ff4b5be714cb86ee0f378d0c9fe611808a36`, the head after the first merge |
| Run | 2026-12-13, 09:59 to 11:58 PST, 119 minutes |
| Providers | Local PostgreSQL `16.15`, then the live HorizonDB test cluster (PostgreSQL `17.11`) |
| HorizonDB data | Database `postgres`, one random schema per test file, stale cleanup off |
| Exit code | `1`: 18 failed tests (see the section on the failures of run 1) |

| Provider | Suite | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|---|
| Local PostgreSQL 16 | SDK integration tests (497 files) | 5,108 | 5,065 | 16 | 27 |
| Live HorizonDB | SDK integration tests (223 files) | 2,371 | 2,362 | 2 | 7 |
| Live HorizonDB | HorizonDB store integration tests | 149 | 149 | 0 | 0 |

The pass count on PostgreSQL includes the 4 tests that are written to fail, as in the batch's report.
The skipped tests are the same files and reasons as in the batch's report.

The suites that do not depend on the provider ran one time, and each passed.

| Suite | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| Deploy script tests | 448 | 405 | 0 | 43 |
| SDK unit and API tests | 3,450 | 3,449 | 0 | 1 |
| HorizonDB store unit tests | 42 | 42 | 0 | 0 |
| App tests: host | 28 | 28 | 0 | 0 |
| App tests: CLI | 19 | 19 | 0 | 0 |
| App tests: web | 352 | 352 | 0 | 0 |
| App tests: UI core | 2,154 | 2,154 | 0 | 0 |
| MCP server unit tests | 4 | 4 | 0 | 0 |

The batch branch gained six commits while run 1 was in progress. Run 2 covers them.

Migration `0110` and the paging tests pass on both providers.

| Test file | PostgreSQL 16 | HorizonDB |
|---|---|---|
| `cms-events-after-seq-zero.test.js` (new; includes the upgrade from `0109`) | 2 of 2 | 2 of 2 |
| `pg-migrator.test.js` and `pg-migrator-session.test.js` | 4 of 4 | 4 of 4 |
| `tool-composition-historical.test.js` (the migration pin) | 2 of 2 | 2 of 2 |
| `client-session-subscription.test.js` (the edited test) | 2 of 2 | 2 of 2 |
| `session-event-wake.test.js` | 8 of 8 | 8 of 8 |

### Failures of run 1

Of the 18 failures, 3 have a known cause and 14 pass on a re-run of the same commit.
The last one is a live-model answer. A probe shows that this change does not alter what the model is shown.
A second full run of the batch branch used the same model pool during this run.

| Tests | Provider | Cause | Evidence |
|---|---|---|---|
| `model-catalog-truth.test.js` (1) and `model-selection.test.js` (2) | PostgreSQL | Not from any change. The model catalog of the dev workspace has no `claude-sonnet-5`. | The error names the missing model. The catalog file on the pod lists two other models. The batch's report shows the same 3 failures on `origin/main`. |
| 13 tests in 10 files that call a live model | PostgreSQL | Not reproducible on the same commit. A token rate limit of the model pool is shown for 4 of the 13. For the other 9 it is likely, and not traced per test. | A re-run of the 10 files on the same commit passed: 53 of 53 tests. The failure text or the file's log names the rate limit for 4 tests. The PostgreSQL phase logged 64 rate-limit lines. |
| `sweeper-final-check.test.js`, case T4 (cleanup) | HorizonDB | The test environment. The test saw an index build of another test file wait on a lock in the shared database. | A re-run on the same commit passed: 18 of 18. The batch branch's run failed the sister case T4 (prune) in the same window. |
| `contracts.test.js`, "LLM Sees Exact Always-On Toolset" | HorizonDB | The answer of a live model. It must repeat all 78 tool names. It left names out or returned an empty list. | The model is shown the same input with and without this change (next table). The test fails on both commits: 3 of 5 runs here, 2 of 4 on the batch head. The run counts are too small to compare the two rates. |

The 4 tests with a logged rate limit are in `workflow-default-worker-agent-real-model` (1), `workflow-notice-empty-answer-real-model` (1) and `workflow-release-features-real-model` (2).
One more session, in `cms-seq-nodemap`, recorded a failed model call of an unknown kind.

The 10 files of the second row, with their failed tests in brackets:
`cms-seq-nodemap` (1), `durability` (1), `fault-injection-live` (1), `turn-control` (2), `wait-affinity` (1),
`workflow-default-worker-agent-real-model` (1), `workflow-definition-delete-real-model` (2),
`workflow-notice-empty-answer-real-model` (1), `workflow-release-features-real-model` (2) and
`workflow-session-definitions-real-model` (1).

**The tool-list test.** A probe ran the test's session on HorizonDB at the batch head `1dd043977` and at this branch's tested head `b8a1ff4b5`.
It recorded what the model is shown.

| Compared | Batch head | This branch | Same |
|---|---|---|---|
| Number of tools | 78 | 78 | Yes |
| Tool names in their raw order | 78 names | 78 names | Yes |
| Hash of every tool entry (name, description, parameters) | `e48aa2d4...` | `e48aa2d4...` | Yes |
| Prompt layers event | 1 event | 1 event | Yes |
| Prompt sections events | `536670c7...` | `536670c7...` | Yes |
| Model resolution event | 1 event | 1 event | Yes |

| Commit | Runs on HorizonDB | Failed | What the model returned in the failed runs |
|---|---|---|---|
| This branch, `b8a1ff4b5` | 5 | 3 | 2 names left out; 2 left out and 1 added; an empty list |
| Batch head, `1dd043977` | 4 | 2 | 1 name left out; an empty list |

The source diff between the two commits holds only this change's 12 source files. None builds the tool list or the prompt.
Limit of this evidence: nine runs do not show that the two failure rates are equal.

The batch branch's own full run in the same window, on commit `1dd043977` without this change, shows the same pattern.
It failed 6 live-model tests on PostgreSQL and 4 tests on HorizonDB, next to the 3 known tests.

| Evidence | Location on the dev workspace pod |
|---|---|
| Full log and result files of the run | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/run-1/` |
| Re-runs on the same commit | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/triage-1/` |
| Runs of the tool-list test on this branch and on the batch head | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/triage-2/` |
| Dumps of the model-facing input on both commits | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/triage-3/` |
| TLC output | `/workspace/tasks/pilotswarm-issue-516-rebuild-logs/tlc/` |

---

### Incident: a push moved the published branch back (2026-12-13, 18:24 PST)

One push of this task moved the branch of this pull request back by three commits. No commit was lost.
The coordinator repaired the branch within about 7 minutes.

| Time (PST) | What happened |
|---|---|
| 18:23 | A bundle fetch moved the branch in the session clone from `e3acea0d6` to `3165a0ac6`. |
| 18:24 | This task called `push_branch` about 20 seconds later. The answer was `forced`: it pushed `34f0e8c7b` over `e3acea0d6`. |
| 18:24 | This task read the branch back from GitHub: `34f0e8c7b`. It stopped and reported. It made no further write. |
| By 18:31 | The coordinator pushed `3165a0ac6` as a fast-forward from `34f0e8c7b`. |

| Item | Value |
|---|---|
| Commits that left the published branch for that time | `e3acea0d6`, `fdb5cd017` and the batch commit `dde0f176a` that it merges |
| Where those commits stayed | The worktree on the dev workspace, the session clone and a pinned bundle |
| Code or tests affected | None. The three commits hold documents only. |
| Pull request text during that time | It described `e3acea0d6`, so it was ahead of the branch. |

**Cause.** The fetch wrote the new branch value to a loose ref file in the clone.
The file `.git/packed-refs` of the clone still held the old value, `34f0e8c7b`.
The push service did not see the new loose file yet, so it pushed the packed value.
The branch rule allows a forced push, so GitHub accepted it.

**Error of this task.** The earlier pushes waited 25 seconds after the fetch. This push did not wait.

**Rule from now on, before every push.**

| Step | Action |
|---|---|
| 1 | In the session clone, run `git pack-refs --all`. Check that the branch value and its line in `.git/packed-refs` agree, and that no loose file is left for the branch. |
| 2 | Wait 45 seconds. |
| 3 | Call `push_branch`. If it answers that the branch is not found, wait 45 seconds and call it again. |
| 4 | Accept the answer only if it says fast-forward and names the head commit. Then read the branch back from GitHub. |

---

## Review Rounds

### Round 1 — Approved (`0` blockers, `4` important, `5` minor)

| Finding | Severity | Action taken |
|---|---|---|
| `docs/api/reference.md` still showed old `getSessionEvents` summary | Important | Fixed: updated table row to match `protocol.js`. |
| `docs/api/building-a-custom-ux.md` sent `afterSeq: 0` when `lastSeq = 0` | Important | Fixed: omitted `afterSeq` when `lastSeq === 0` and added explanatory comment. |
| `design-spec.md` and `0110_diff.md` upgrade note understated automatic apply and older SDK impact | Important | Fixed: documented automatic apply in `PgSessionCatalogProvider.initialize()`, upgrade order, and SDK upgrade requirement in both files; refreshed `composition-migrations.json`. |
| Migration `0110` not yet verified on live HorizonDB | Important | Deferred to Follow-ups (workflow dev-pod rules prohibit HorizonDB runs in this step). |
| Duplicate migration-shape assertions in `session-events-after-seq-zero-0110.test.mjs` | Minor | Fixed: removed duplicate test; `cms-migrations-shape.test.mjs` owns migration-shape checks. |
| Upgrade test used `ps_mig0110_*` instead of `ps_test_` prefix | Minor | Fixed: switched to `ps_test_mig0110_*` and `ps_test_q"0110_*`. |
| Fixed `setTimeout(20)` waits in client cursor unit tests | Minor | Fixed: replaced with bounded `waitFor(...)` polling helper. |
| MCP unit test name overstated mock paging proof | Minor | Fixed: renamed test to state it verifies docs and cursor forwarding. |
| `packages/app/package.json` `test:mcp` line edited to register new unit test | Minor | Noted; no existing test edited or weakened. |

---

## Compatibility

No existing public surface was removed or renamed. The owner relaxed three rules for this issue only. One existing test assertion changed its expected value, in the third row.

### Rules Relaxed for This Change

| Rule | Why required | Exactly what it touched | Approval |
|---|---|---|---|
| `sql-migration` | The bug lives in PostgreSQL function `cms_get_session_events` (`p_after_seq > 0`). Fixing it at the right layer without hacks requires replacing both overloads in a new CMS migration. | Added CMS migration `0110` (`session_events_after_seq_zero`) in `packages/sdk/src/migrations/session-events-after-seq-zero-0110.ts`, registered in `packages/sdk/src/cms-migrations.ts`, with diff note `packages/sdk/src/migrations/0110_diff.md`. Replaces 3-arg `cms_get_session_events(TEXT, BIGINT, INT)` and 4-arg `cms_get_session_events(TEXT, BIGINT, INT, TEXT[])` with `p_after_seq >= 0`. | Owner approval (Affan Dar, 2026-12-12 21:09 PST) for issue 516 only. |
| `existing-test-edit` | `packages/sdk/test/local/tool-composition-historical.test.js` pins the exact file list and SHA-1 blob hashes of `src/cms-migrations.ts` and `src/migrations/*` in `composition-migrations.json`. Adding migration `0110` requires updating that pin file. | Updated `packages/sdk/test/fixtures/composition-migrations.json`: updated blob hash for `src/cms-migrations.ts` (`4b2d5c05...` -> `581a9207...`) and added entries for `src/migrations/0110_diff.md` (`1f63ed2b...`) and `src/migrations/session-events-after-seq-zero-0110.ts` (`00df5142...`). Appended one additive test to `packages/sdk/test/unit/cms-migrations-shape.test.mjs` with zero existing lines modified. | Owner approval (Affan Dar, 2026-12-12 21:09 PST) for issue 516 only. |
| `existing-test-edit` | `packages/sdk/test/local/client-session-subscription.test.js` pinned the position of a subscriber's first poll as `0`. Position `0` now means the first page. A subscriber that has seen no event sends no position and gets the newest page. | Both cases of "shares one poll and cursor for ... subscribers, including reconnect" share line 28. Old expected value: `[0]`. New expected value: `[undefined]`. A two-line comment gives the reason. Nothing else in that file changed. | Owner approval (Affan Dar, 2026-12-13 08:14 PST) for issue 516 only. |

### Audit Commands Verified

```bash
git diff --stat origin/waldemort/batch3-2026-12..HEAD
git diff origin/waldemort/batch3-2026-12..HEAD -- packages/sdk/test packages/app/ui/core/test packages/app/mcp/test
```

Two existing test files had a line changed. `packages/sdk/test/fixtures/composition-migrations.json` has a new blob hash for `src/cms-migrations.ts` and two added entries. `packages/sdk/test/local/client-session-subscription.test.js` has the one expected value of the third row. All other test changes add lines: one test appended to `cms-migrations-shape.test.mjs` and four new test files.

---

## Changelog entry

- **CMS / Session Events (`#516`, migration `0110`):** Passing `after_seq: 0` (`afterSeq: 0`) now returns the first event page (oldest first). Omitting `after_seq` (`NULL` / `undefined`) still returns the latest page. Updated `WebPilotSwarmSession`, `PilotSwarmSession`, and `PilotSwarmUiController` to omit `afterSeq` when `lastSeenSeq === 0`. Upgrade note: `PgSessionCatalogProvider.initialize()` applies migration `0110` automatically at startup; upgrade portals alongside or before workers, and upgrade external `pilotswarm-sdk` consumers.

---

## Follow-ups

| # | Follow-up |
|---|---|
| 1 | Release order: upgrade the portal with the workers or before them. After migration `0110`, a client of `0.8.25` that sends position `0` gets the first page. |
| 2 | The `pg_durable` worker of the HorizonDB test cluster holds long transactions over a history table of about 34 million rows. Clean that table, or give the tests a database without that worker. |
| 3 | Two full test runs at the same time share one model pool and one HorizonDB cluster. Run them one after the other, or give each run its own model deployment. |
| 4 | The tool-list test asks a live model to repeat 78 tool names with no error. It failed in 5 of 9 runs on HorizonDB. It needs a tolerance, or a recorded model answer. |
| 5 | `sweeper-final-check.test.js` case T4 reads lock waits of the whole database. It must filter the read to its own schema. |
