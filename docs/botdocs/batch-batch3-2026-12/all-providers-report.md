# Batch 3 (2026-12): full all-providers test report

**Result: no test fails because of this batch.**
The run on the final code ended with exit code 1: 5 tests failed on local PostgreSQL, and 30 on live HorizonDB.
Three of the 35 fail on `origin/main` too. One fails because the pod's shared memory is full, on `origin/main` too.
One is a live-model test that passes alone. The 30 on HorizonDB are timeouts while the test cluster was blocked.
All 17 HorizonDB files pass alone on the same code, two times, after the block ended.

"All-providers" means that the test suite runs two times: first on a local PostgreSQL 16 database, then on the live HorizonDB test cluster.

| Item | Value |
| --- | --- |
| Pull request | `#526`, branch `waldemort/batch3-2026-12` |
| Code under test | Commit `45a8509bd7477d4f16a0db9f5e745e5dc1ed5dbd` |
| Base | `origin/main` at `e72cfe00e24789d31ffe01a3d436da98e38e20dc` |
| Run | Run 5, 2026-12-13 23:40:39 to 2026-12-14 02:09:44 UTC (15:40 to 18:09 PST) |
| Duration | 149 minutes: 57 on PostgreSQL, 92 on HorizonDB |
| Where | The dev workspace pod, Node 24.22.1 |
| Providers | Local PostgreSQL 16.15, and the live HorizonDB test cluster (PostgreSQL 17.11) |
| Commits after this run | Only this report, the batch README, the changelog and the pull request text. No code or test changed. |

Run 5 is the first full run without issue `#517`. Runs 1 to 4 ran with the change of `#517` on the branch.
The owner dropped that change on 2026-12-13: an interrupted wait always resumes, by design.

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
The command and the wrapper are those of run 4. No other full run was in progress.

## Counts

The SDK integration tests are the tests that use a database. They are the only suite that runs on both providers.

| Provider | Suite | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | SDK integration tests (497 files) | 5,117 | 5,085 | 5 | 27 |
| Live HorizonDB | SDK integration tests (223 files) | 2,380 | 2,336 | 30 | 14 |
| Both | Total | 7,497 | 7,421 | 35 | 41 |

Run 4 had 18 more tests on each provider. The removal of `#517` took 20 tests away, and the new by-design test added 2.
The pass count on each provider includes 5 tests that are written to fail (`it.fails`).
Four are in `turn-consistency-findings.test.js`: findings F1, F2, F3 and F11 of the turn consistency model, which are open on main.
One is in `retry-exhausted-child-parent.test.js`: the open point of ruling R5 (a) in the batch README.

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

Five failures are in the PostgreSQL phase, and 30 are in the HorizonDB phase. The batch edits none of the failing test files.

| # | Provider | Test file | Tests | Cause | Caused by a pull request of the batch |
| --- | --- | --- | --- | --- | --- |
| 1 | PostgreSQL | `model-catalog-truth.test.js` | 1 | Fails on main too | No |
| 2 | PostgreSQL | `model-selection.test.js` | 2 | Fails on main too | No |
| 3 | PostgreSQL | `workflow-migration-0089.test.js` | 1 | The test environment (the pod's shared memory is full); fails on main too | No |
| 4 | PostgreSQL | `workflow-session-definitions-real-model.test.js` | 1 | The test environment (a live model's answer) | No |
| 5 | HorizonDB | 16 files, listed below | 30 | The test environment (the cluster was blocked) | No |

### Failures 1 and 2: the dev workspace has no `claude-sonnet-5`

The three tests need a model named `claude-sonnet-5`. The model catalog of this dev workspace does not have it.

| Evidence | Result |
| --- | --- |
| Error text in this run | `No usable provider serves model "claude-sonnet-5"` and `Expected non-null value but got undefined` |
| The same two files on a built, clean `origin/main` at `e72cfe00` | The same 3 tests fail with the same errors. 26 other tests pass. |
| The same two files in runs 1 to 4 of this batch | The same 3 tests fail. |

The batch does not change the model catalog or the model selection code.

### Failure 3: the pod's shared memory is full

The test starts a parallel query, and PostgreSQL needs shared memory for it.

| Evidence | Result |
| --- | --- |
| Error text in this run | `could not resize shared memory segment ... to 196736 bytes: No space left on device` |
| The pod's shared memory (`/dev/shm`, 64 MB) | 100% used. It holds 75 segments of the PostgreSQL instances of about 30 other tasks. |
| Re-run alone on the same commit, two times | The test fails both times with the same error. |
| The same file on `origin/main` at `e72cfe00`, at the same time | The test fails with the same error. |
| Runs 2, 3 and 4 of this batch | The test passes. Run 1 had the same failure. |

The instances of other tasks were not stopped. It is follow-up 3.

### Failure 4: a live-model test

The test asks a live model of the dev model pool to save, change and start a Workflow.
In this run the model changed the Workflow and did not start it.

| Evidence | Result |
| --- | --- |
| Assertion in this run | `expected +0 to be 1`: the count of started Workflows. |
| Re-run alone on the same commit, two times | The test passes both times. |

### Failure 5: the HorizonDB test cluster was blocked

The cluster runs its own `pg_durable` worker. During the HorizonDB phase that worker deleted old instances in long transactions.
An index build with `CREATE INDEX CONCURRENTLY` waits for every older transaction of the database.
Each test file creates its own schema and runs the migrations, and the migrations build indexes that way.
The tests then waited until their time limits.

| Time (UTC) | What the cluster showed (`pg_stat_activity`) |
| --- | --- |
| 01:38 | 5 index builds wait. Their blocker is `pg_durable:worker:duroxide`, `SELECT * FROM _duroxide.delete_instances_atomic(...)`, in a transaction that is 106 seconds old. |
| 01:49 | 7 index builds wait. The blocker is the same statement, in a transaction that is 12 minutes 47 seconds old. |
| 02:05 | No index build waits. |
| 02:21 | No index build waits. |

The worker's history table held about 34 million rows. The test suite does not use that table or that worker.

| Test file | Failed tests | Time of the file in this run |
| --- | --- | --- |
| `turn-control-cms.test.js` | 3 | 13 minutes |
| `provider-default-management.test.js` | 1 | 25 minutes |
| `workflow-migration-0088.test.js` | 2 | 24 minutes |
| `canvas-kv-agent-step-filter.test.js` | 3 | 23 minutes |
| `cms-turn-metrics.integration.test.js` | 3 | 24 minutes |
| `workflow-migration-0091.test.js` | 1 | 4 minutes |
| `workflow-receive-multi.test.js` | 1 | 1 minute |
| `workflow-agent-tool-admission.test.js` | 3 | 25 minutes |
| `motd-scheduling.test.js` | 1 | 15 minutes |
| `cms-seq-nodemap.test.js` | 4 | 2 minutes |
| `facts-access-control.test.js` | 2 | 20 minutes |
| `workflow-agent-required-tools-worker.test.js` | 1 | 15 minutes |
| `workspace-setups.test.js` | 2 | 24 minutes |
| `tool-composition-worker-spawn.test.js` | 1 | 10 minutes |
| `canvas-kv.test.js` | 1 | 9 minutes |
| `session-end-mark.test.js` | 1 | 3 minutes |

A 17th file, `turn-control-management.test.js`, timed out in its setup. Its 7 tests count as skipped.

| Evidence | Result |
| --- | --- |
| The 17 files alone against HorizonDB on the same commit, run 1 (02:21 UTC) | 17 files pass, 128 of 128 tests pass, in 91 seconds. |
| The same, run 2 | 17 files pass, 128 of 128 tests pass, in 90 seconds. |
| The same 17 files on local PostgreSQL in this run | All pass. |
| The HorizonDB phase of run 4 | 40 minutes. The phase of this run took 92 minutes. |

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

### HorizonDB phase: 14 skipped

| Test file | Skipped | Reason |
| --- | --- | --- |
| `session-memory-repro.test.js` | 2 | Opt-in memory measurement, as above. |
| `session-real-source-frozen-84.test.js` | 1 | Needs a built copy of an older release, as above. |
| `session-real-source-upgrade.test.js` | 2 | Needs built copies of older releases, as above. |
| `workflow-real-source-upgrade.test.js` | 2 | Needs built copies of an older and the current release, as above. |
| `turn-control-management.test.js` | 7 | Not a condition of the file: its setup timed out while the cluster was blocked (failure 5). The 7 tests pass alone. |

The blob store conformance test (`npm run test:local:snapshot-blob`) is the one skipped test that the owner asked about.
It did not run, because no Azure storage account for tests exists in the dev workspace. Nothing replaced it.


## History of the full runs

Runs 1 to 4 ran with the change of issue `#517`. Run 1 also held pull request `#519`.

| Run | Code | Result | What followed |
| --- | --- | --- | --- |
| 1 | `c2919e6f`, nine pull requests | Red: 7 failures on PostgreSQL, 2 on HorizonDB | Two failures on each provider came from pull request `#519`. Its merge was reverted. |
| 2 | `02f91ea5`, eight pull requests | 4 failures on PostgreSQL, 0 on HorizonDB, none from the batch | An independent audit read the code. Its findings were fixed. |
| 3 | `1dd04397`, with the audit fixes | 9 failures on PostgreSQL, 4 on HorizonDB, none from the batch | A second review read the fixes. Its findings were handled. |
| 4 | `dafe988f`, with both rounds of fixes | 5 failures on PostgreSQL, 1 on HorizonDB, none from the batch | The owner dropped the change of issue `#517`. Its merge was reverted. |
| 5 | `45a8509b`, seven pull requests, without `#517` | 5 failures on PostgreSQL, 30 on HorizonDB, none from the batch | This report. |

### Run 4 (head `dafe988f`, with `#517`): 6 failures, none from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,135 | 5,103 | 5 | 27 |
| Live HorizonDB | 2,398 | 2,390 | 1 | 7 |

The run took 99 minutes, from 19:34:40 to 21:13:54 UTC: 57 on PostgreSQL, 40 on HorizonDB.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | As failures 1 and 2 above. |
| `workflow-notice-empty-answer-real-model.test.js`, 1 test | PostgreSQL | The test environment | The live model answered with a rate-limit error. The test passes two times alone on the same commit, and in run 5. |
| `tool-name-collisions.test.js`, 1 test | PostgreSQL | The test environment | No model reply in 60 seconds. The file passes two times alone on the same commit, and in run 5. |
| `contracts.test.js`, 1 test | HorizonDB | The test environment | A live model listed its tools wrongly. The file passes three times alone against HorizonDB on the same commit, and in run 5. |

### Run 3 (head `1dd04397`, with `#517`): 13 failures, none from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,106 | 5,070 | 9 | 27 |
| Live HorizonDB | 2,369 | 2,358 | 4 | 7 |

The run took 106 minutes, from 17:40:53 to 19:26:38 UTC.
During this run the second dev workspace ran the tests of the second round and the model checker. Both workspaces use the same model pool.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | As failures 1 and 2 above. |
| `cms-seq-nodemap.test.js`, `session-regen.test.js`, `workflow-notice-empty-answer-real-model.test.js`, `sub-agents/child-metadata.test.js`, `sub-agents/custom-no-skill.test.js`, `sub-agents/keep-alive-after-task.test.js`, 1 test each | PostgreSQL | The test environment | The batch edits none of these files. Re-run alone on the same commit: 6 files, 9 tests, all pass. All six pass in run 4. |
| `cms-seq-nodemap.test.js` (1 test), `contracts.test.js` (2 tests), `sweeper-final-check.test.js` (1 test) | HorizonDB | The test environment | The batch edits none of these files. Re-run alone against HorizonDB on the same commit: 3 files, 38 tests, all pass. |

Runs 1 and 2 are in the batch README.

## Follow-ups

| # | Follow-up |
| --- | --- |
| 1 | Add `claude-sonnet-5` to the dev workspace's model catalog, or make the three model tests name a model that the catalog has. |
| 2 | `cms-event-type-filter.test.js` can fail when other tests drop schemas in parallel. A read of `pg_index` joined to `pg_class` by schema avoids the race. |
| 3 | The builder pod's shared memory is 64 MB and is 100% full with segments of the PostgreSQL instances of other tasks. `workflow-migration-0089.test.js` fails there, on main too. |
| 4 | Give the dev workspace an Azure storage account for tests, then run `npm run test:local:snapshot-blob`. |
| 5 | The live-model tests share one model pool with every other run on the dev workspaces. A rate limit of that pool fails them. |
| 6 | The HorizonDB test cluster's `pg_durable` worker deletes old instances in transactions of many minutes. Each one blocks every concurrent index build of the test suite. Its history table holds about 34 million rows. |

## Where the evidence is

| Evidence | Location on the dev workspace pod |
| --- | --- |
| Full log of run 5 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-5/all-providers.log` |
| Result files per provider, and the list of failures | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-5/results/` and `run-5/failures.txt` |
| Re-runs for failures 3 to 5, the run on `origin/main`, and the four cluster snapshots | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/triage-5/` |
| Checks, targeted tests and the model run after the removal of `#517` | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/drop-517/` |
| Full log and re-runs of run 4 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-4/` and `triage-4/` |
| Full log and re-runs of run 3 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-3/` and `triage-3/` |
| Runs on `origin/main` for failures 1 and 2 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/triage-1/` |
| Full logs of runs 1 and 2 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-1/` and `run-2/` |
