# Batch 3 (2026-12): full all-providers test report

**Result: no test fails because of this batch.**
The run on the final code ended with exit code 1: 5 tests failed on local PostgreSQL, and 1 on live HorizonDB.
Three of the 6 fail on `origin/main` too. The other three are live-model tests, and each passes when it runs alone on the same code.

"All-providers" means that the test suite runs two times: first on a local PostgreSQL 16 database, then on the live HorizonDB test cluster.

| Item | Value |
| --- | --- |
| Pull request | `#526`, branch `waldemort/batch3-2026-12` |
| Code under test | Commit `dafe988f4a0cc545a35807114f8388f390fa4de2` |
| Base | `origin/main` at `e72cfe00e24789d31ffe01a3d436da98e38e20dc` |
| Run | Run 4, 2026-12-13, 19:34:40 to 21:13:54 UTC (11:34 to 13:13 PST) |
| Duration | 99 minutes: 57 on PostgreSQL, 40 on HorizonDB |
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
| Local PostgreSQL 16 | SDK integration tests (498 files) | 5,135 | 5,103 | 5 | 27 |
| Live HorizonDB | SDK integration tests (224 files) | 2,398 | 2,390 | 1 | 7 |
| Both | Total | 7,533 | 7,493 | 6 | 34 |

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

Five failures are in the PostgreSQL phase, and one is in the HorizonDB phase.

| # | Provider | Test file | Test | Cause | Caused by a pull request of the batch |
| --- | --- | --- | --- | --- | --- |
| 1 | PostgreSQL | `model-catalog-truth.test.js` | "adopts the catalog model and records session.model_mismatch when the runtime config disagrees" | Fails on main too | No |
| 2 | PostgreSQL | `model-selection.test.js` | "Different Models on Same Worker" | Fails on main too | No |
| 3 | PostgreSQL | `model-selection.test.js` | "Mid-Session Model Switch" | Fails on main too | No |
| 4 | PostgreSQL | `workflow-notice-empty-answer-real-model.test.js` | "a repeated workflow notice answered with nothing on a real model is one quiet completed turn" | The test environment (the live model's rate limit) | No |
| 5 | PostgreSQL | `tool-name-collisions.test.js` | "session with all worker tools attached does not trigger SDK collision validator" | The test environment (no model reply in 60 seconds) | No |
| 6 | HorizonDB | `contracts.test.js` | "LLM Sees Exact Always-On Toolset" | The test environment (a live model's answer) | No |

### Failures 1 to 3: the dev workspace has no `claude-sonnet-5`

The three tests need a model named `claude-sonnet-5`. The model catalog of this dev workspace does not have it.

| Evidence | Result |
| --- | --- |
| Error text in this run | `No usable provider serves model "claude-sonnet-5"` and `Expected non-null value but got undefined` |
| The same two files on a built, clean `origin/main` at `e72cfe00` | The same 3 tests fail with the same errors. 26 other tests pass. |
| The same two files in runs 1, 2 and 3 of this batch | The same 3 tests fail. |

The batch does not change the model catalog or the model selection code.

### Failures 4 to 6: live-model tests

Each of these tests sends prompts to a live model of the dev model pool. The batch edits none of the three test files.

| Failure | Evidence in this run | Re-run alone on the same commit |
| --- | --- | --- |
| 4 | The model service answered: "Your requests to gpt-5.6-terra ... have exceeded token rate limit." The turn failed after 5 retries. | 2 runs: the test passes in both. |
| 5 | `Test timed out in 60000ms.` The test waits for one model reply. | 2 runs: 2 of 2 tests pass in both. |
| 6 | The model listed its tools, and its list did not equal the worker's list. | 3 runs against HorizonDB: 16 of 16 tests pass in each. |

The same test as failure 6 failed in run 3 on HorizonDB and passed there alone. It passes on PostgreSQL in runs 3 and 4.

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
| 2 | `02f91ea5`, eight pull requests | 4 failures on PostgreSQL, 0 on HorizonDB, none from the batch | An independent audit read the code. Its findings were fixed. |
| 3 | `1dd04397`, with the audit fixes | 9 failures on PostgreSQL, 4 on HorizonDB, none from the batch | A second review read the fixes. Its findings were handled. |
| 4 | `dafe988f`, with both rounds of fixes | 5 failures on PostgreSQL, 1 on HorizonDB, none from the batch | This report. |

### Run 3 (head `1dd04397`): 13 failures, none from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,106 | 5,070 | 9 | 27 |
| Live HorizonDB | 2,369 | 2,358 | 4 | 7 |

The run took 106 minutes, from 17:40:53 to 19:26:38 UTC.
During this run the second dev workspace ran the tests of the second round and the model checker. Both workspaces use the same model pool.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | As failures 1 to 3 above. |
| `cms-seq-nodemap.test.js`, `session-regen.test.js`, `workflow-notice-empty-answer-real-model.test.js`, `sub-agents/child-metadata.test.js`, `sub-agents/custom-no-skill.test.js`, `sub-agents/keep-alive-after-task.test.js`, 1 test each | PostgreSQL | The test environment | The batch edits none of these files. Re-run alone on the same commit: 6 files, 9 tests, all pass. All six pass in run 4. |
| `cms-seq-nodemap.test.js` (1 test), `contracts.test.js` (2 tests), `sweeper-final-check.test.js` (1 test) | HorizonDB | The test environment | The batch edits none of these files. Re-run alone against HorizonDB on the same commit: 3 files, 38 tests, all pass. |

Runs 1 and 2 are in the batch README.

## Follow-ups

| # | Follow-up |
| --- | --- |
| 1 | Add `claude-sonnet-5` to the dev workspace's model catalog, or make the three model tests name a model that the catalog has. |
| 2 | `cms-event-type-filter.test.js` can fail when other tests drop schemas in parallel. A read of `pg_index` joined to `pg_class` by schema avoids the race. |
| 3 | The builder pod's shared memory is 64 MB and is 95% full with files of older tasks. |
| 4 | Give the dev workspace an Azure storage account for tests, then run `npm run test:local:snapshot-blob`. |
| 5 | The live-model tests share one model pool with every other run on the dev workspaces. A rate limit of that pool fails them. |

## Where the evidence is

| Evidence | Location on the dev workspace pod |
| --- | --- |
| Full log of run 4 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-4/all-providers.log` |
| Result files per provider | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-4/results/` |
| Re-runs for failures 4 to 6 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/triage-4/` |
| Full log and re-runs of run 3 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-3/` and `triage-3/` |
| Runs on `origin/main` for failures 1 to 3 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/triage-1/` |
| Full logs of runs 1 and 2 | `/workspace/tasks/pilotswarm-combine-batch3-2026-12-logs/run-1/` and `run-2/` |
