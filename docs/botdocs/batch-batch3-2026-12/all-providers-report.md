# Batch 3 (2026-12): full all-providers test report

**Result: no test fails because of this batch.**
The run on the final code ended with exit code 1: 4 tests failed on local PostgreSQL, and none on live HorizonDB.
Three of the 4 fail on `origin/main` too. The fourth is a timing race inside PostgreSQL, and it passes on a re-run.

"All-providers" means that the test suite runs two times: first on a local PostgreSQL 16 database, then on the live HorizonDB test cluster.

| Item | Value |
| --- | --- |
| Pull request | `#526`, branch `waldemort/batch3-2026-12` |
| Code under test | Commit `02f91ea536462b9138c7478efb3144a523613b73` |
| Base | `origin/main` at `e72cfe00e24789d31ffe01a3d436da98e38e20dc` |
| Run | Run 2, 2026-12-13, 13:30:49 to 15:08:29 UTC (05:30 to 07:08 PST) |
| Duration | 98 minutes: 59 on PostgreSQL, 39 on HorizonDB |
| Where | The dev workspace pod, Node 24.22.1 |
| Providers | Local PostgreSQL 16.15, and the live HorizonDB test cluster (PostgreSQL 17.11) |
| Commits after this run | Only this report, the batch README and the pull request text. No code or test changed. |

## Command

The run used the repository's own script, from the root of the worktree.

```bash
HORIZONDB_ENV_FILE=<HorizonDB settings file in /dev/shm> \
PS_TEST_SKIP_STALE_CLEANUP=1 \
PS_TEST_MAX_WORKERS=5 \
PILOTSWARM_TEST_RESULTS_DIR=<log folder>/results \
./scripts/run-tests.sh --all-providers
```

| Setting | Why |
| --- | --- |
| `HORIZONDB_ENV_FILE` | Names the file with the HorizonDB address. The file is in memory only, and the run deletes it at the end. |
| `PS_TEST_SKIP_STALE_CLEANUP=1` | The pod is shared. The run must not delete the test data of other tasks. |
| `PS_TEST_MAX_WORKERS=5` | Limits the parallel test processes on the shared pod. |
| `PILOTSWARM_TEST_RESULTS_DIR` | Keeps the result files of each provider. |

The run first unset every `PG*` and `AZURE_*` variable of the shell.
The wrapper script refuses to start when the worktree is not clean or is not at the commit above.

## Counts

The SDK integration tests are the tests that use a database. They are the only suite that runs on both providers.

| Provider | Suite | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | SDK integration tests (494 files) | 5,087 | 5,056 | 4 | 27 |
| Live HorizonDB | SDK integration tests (220 files) | 2,350 | 2,343 | 0 | 7 |
| Both | Total | 7,437 | 7,399 | 4 | 34 |

The pass count on each provider includes 4 tests that are written to fail (`it.fails`).
They are in `turn-consistency-findings.test.js` and show findings F1, F2, F3 and F11 of the turn consistency model, which are open on main.

The other suites of the script do not depend on the provider. Each ran one time and passed.

| Suite | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Build of the TypeScript packages and of the MCP server | not counted | Pass | 0 | 0 |
| Deploy script tests | 448 | 405 | 0 | 43 |
| MCP server unit tests | 3 | 3 | 0 | 0 |
| SDK unit and API tests | 3,447 | 3,446 | 0 | 1 |
| HorizonDB store unit tests | 42 | 42 | 0 | 0 |
| App tests: host | 28 | 28 | 0 | 0 |
| App tests: CLI | 19 | 19 | 0 | 0 |
| App tests: web | 352 | 352 | 0 | 0 |
| App tests: UI core | 2,153 | 2,153 | 0 | 0 |
| HorizonDB store integration tests (HorizonDB phase) | 149 | 149 | 0 | 0 |

## Failures

All 4 failures are in the PostgreSQL phase. The HorizonDB phase has none.

| # | Test file | Test | Cause | Caused by a pull request of the batch |
| --- | --- | --- | --- | --- |
| 1 | `model-catalog-truth.test.js` | "adopts the catalog model and records session.model_mismatch when the runtime config disagrees" | Fails on main too | No |
| 2 | `model-selection.test.js` | "Different Models on Same Worker" | Fails on main too | No |
| 3 | `model-selection.test.js` | "Mid-Session Model Switch" | Fails on main too | No |
| 4 | `cms-event-type-filter.test.js` | "creates the composite (session_id, event_type, seq) index" | The test environment (a timing race) | No |

### Failures 1 to 3: the dev workspace has no `claude-sonnet-5`

The three tests need a model named `claude-sonnet-5`. The model catalog of this dev workspace does not have it.

| Evidence | Result |
| --- | --- |
| Error text in this run | `No usable provider serves model "claude-sonnet-5"` and `Expected non-null value but got undefined` |
| The same two files on a built, clean `origin/main` at `e72cfe00` | The same 3 tests fail with the same errors. 26 other tests pass. |
| The same two files in run 1 of this batch | The same 3 tests fail. |

The batch does not change the model catalog or the model selection code.

### Failure 4: a catalog read meets a concurrent index drop

The test reads the PostgreSQL view `pg_indexes` to find one index of its own schema.
PostgreSQL builds that view for every index of the database before it filters by schema.
Other test files run in parallel and drop their schemas. When an index goes away during the read, PostgreSQL ends the query with an error.

| Evidence | Result |
| --- | --- |
| Error text in this run | `could not open relation with OID 5777906` |
| The test file | Identical to `origin/main`. The batch does not edit it. |
| The batch's change to the session catalog code | Six comment lines. No statement changed. |
| Re-run of the file on the batch head, three times | 6 of 6 tests pass, three times. |
| The same file in run 1, on both providers, and in run 2 on HorizonDB | Pass. |
| A repro with plain SQL and no repository code | One connection reads `pg_indexes` in a loop. A second one creates and drops schemas with indexes. 69 of 840 reads fail with the same error. |

The repro ran in a scratch database on this task's own PostgreSQL instance. The database is dropped.

## Skipped tests

A skipped test is one that the test file itself turns off when a condition is not met. The batch adds none of these conditions.

### PostgreSQL phase: 27 skipped

| Test file | Skipped | Reason |
| --- | --- | --- |
| `composition-tiers.integration.test.js` | 6 | Needs a HorizonDB address. The tests run in the HorizonDB phase, and pass there. |
| `enhanced-composition.integration.test.js` | 4 | Needs a HorizonDB address. The tests run in the HorizonDB phase, and pass there. |
| `facts-provider-selection.test.js` | 3 | Needs a HorizonDB address. The tests run in the HorizonDB phase, and pass there. |
| `copilot-chat-completions-live.test.js` | 2 | Opt-in: runs only with `PILOTSWARM_LIVE_MODEL_TESTS=1`, against the live Copilot service. |
| `native-durable-filesystem.test.js` | 2 | Opt-in: runs only with `PILOTSWARM_LIVE_MODEL_TESTS=1`. |
| `dehydrate-no-fallback.test.js` | 1 | Opt-in: runs only with `PS_ENABLE_LIVE_DEHYDRATE_TESTS=1`. |
| `repo-workspaces.test.js` | 1 | The test skips when the process runs as root. The pod runs as root. |
| `session-memory-repro.test.js` | 2 | Opt-in memory measurement: runs only with `PS_SESSION_LEAK_REPRO=1`. |
| `session-real-source-frozen-84.test.js` | 1 | Needs a built copy of an older release, named by `PS_REPLAY_84_ROOT`. |
| `session-real-source-upgrade.test.js` | 2 | Needs built copies of older releases, named by `PS_UPGRADE_83_ROOT` and two more variables. |
| `workflow-real-source-upgrade.test.js` | 2 | Needs built copies of an older and the current release. |
| `snapshot-protocol-blob.test.js` | 1 | Needs a real Azure storage account. The dev workspace has none. |

### HorizonDB phase: 7 skipped

| Test file | Skipped | Reason |
| --- | --- | --- |
| `session-memory-repro.test.js` | 2 | Opt-in memory measurement, as above. |
| `session-real-source-frozen-84.test.js` | 1 | Needs a built copy of an older release, as above. |
| `session-real-source-upgrade.test.js` | 2 | Needs built copies of older releases, as above. |
| `workflow-real-source-upgrade.test.js` | 2 | Needs built copies of an older and the current release, as above. |

The blob store conformance test (`npm run test:local:snapshot-blob`) is the one skipped test that the owner asked about.
It did not run, because no Azure storage account for tests exists in the dev workspace. Nothing replaced it.

## History of the full runs

| Run | Code | Result | What followed |
| --- | --- | --- | --- |
| 1 | `c2919e6f`, nine pull requests | Red: 7 failures on PostgreSQL, 2 on HorizonDB | Two failures on each provider came from pull request `#519`. Its merge was reverted. |
| 2 | `02f91ea5`, eight pull requests | 4 failures on PostgreSQL, 0 on HorizonDB, none from the batch | This report. |

Run 1 also had two failures from the test environment. Neither came back in run 2.

| Run 1 failure | Cause | In run 2 |
| --- | --- | --- |
| `workflow-migration-0089.test.js`, 1 test | The pod's shared memory (64 MB) was full | Pass. This task's PostgreSQL now keeps its parallel-query memory outside that area. |
| `workflow-release-features-real-model.test.js`, 1 test | A live model did not call a tool in that run | Pass. |

## Follow-ups

| # | Follow-up |
| --- | --- |
| 1 | Add `claude-sonnet-5` to the dev workspace's model catalog, or make the three model tests name a model that the catalog has. |
| 2 | `cms-event-type-filter.test.js` can fail when other tests drop schemas in parallel. A read of `pg_index` joined to `pg_class` by schema avoids the race. |
| 3 | The builder pod's shared memory is 64 MB and is 95% full with files of older tasks. |
| 4 | Give the dev workspace an Azure storage account for tests, then run `npm run test:local:snapshot-blob`. |

## Where the evidence is

| Evidence | Location on the dev workspace pod |
| --- | --- |
| Full log of run 2 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-2/all-providers.log` |
| Result files per provider | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-2/results/` |
| Re-runs and the SQL repro for failure 4 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/triage-2/` |
| Runs on `origin/main` for failures 1 to 3 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/triage-1/` |
| Full log of run 1 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-1/all-providers.log` |
