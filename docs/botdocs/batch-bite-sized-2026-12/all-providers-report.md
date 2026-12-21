# All-Providers Test Report (`bite-sized-2026-12`)

**Repository:** `microsoft/PilotSwarm`  
**Pull Request:** `#496` (`waldemort/bite-sized-batch-2026-12`)  
**Tested Head SHA:** `0a212c31d6d551b4ba6e249ea3d36589ceea4798`  
**Base SHA (`origin/main`):** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`  
**Environment:** `pse-devws4` (`Node v24.22.1`, local PostgreSQL `16.15`, live HorizonDB `17.11` test cluster)  
**Verdict:** Green (zero batch-caused failures across `6,964` SDK tests and all non-SDK suites)

The full all-providers run completed in `80.1` minutes (`10:31:15 UTC` to `11:51:22 UTC`, `2026-12-11`). All non-SDK phases passed. Seven SDK tests failed across both providers; three are proven pre-existing on `origin/main` with this environment catalog, and four passed on targeted re-runs.

## Commands Executed

```bash
# Full all-providers run (run-1)
HORIZONDB_ENV_FILE=/dev/shm/pilotswarm-combine-bite-sized-2026-12-run1.env.horizondb \
  PS_TEST_SKIP_STALE_CLEANUP=1 \
  PS_TEST_MAX_WORKERS=5 \
  PILOTSWARM_TEST_RESULTS_DIR=/workspace/tasks/pilotswarm-combine-bite-sized-2026-12-logs/run-1/results \
  ./scripts/run-tests.sh --all-providers

# Infrastructure re-run on combined head (base PG16)
npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-release-features-real-model.test.js

# Infrastructure re-run on combined head (live HorizonDB test cluster)
HORIZONDB_ENV_FILE=/dev/shm/pilotswarm-combine-bite-sized-2026-12-rerun.env.horizondb \
  PS_TEST_SKIP_STALE_CLEANUP=1 PS_TEST_MAX_WORKERS=3 \
  ./scripts/run-tests.sh --with-horizondb contracts workflow-approval-agent workflow-carry

# Pre-existing check on clean origin/main (f7e250c36) with the same .env
npm exec --workspace=pilotswarm-sdk -- vitest run \
  test/local/model-catalog-truth.test.js test/local/model-selection.test.js
```

## Results by Provider and Phase

Total duration: `80.1` minutes (`41.3` minutes for `base`, `38.8` minutes for `horizondb`).

| Provider / Phase | Suite | Passed | Failed | Skipped | Total | Status |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `base` (PostgreSQL `16.15`) | TypeScript build & MCP build | — | 0 | 0 | — | PASS |
| `base` (PostgreSQL `16.15`) | Deploy-scripts tests | 402 | 0 | 43 | 445 | PASS |
| `base` (PostgreSQL `16.15`) | MCP server unit tests | — | 0 | 0 | — | PASS |
| `base` (PostgreSQL `16.15`) | SDK unit tests | 3,301 | 0 | 1 | 3,302 | PASS |
| `base` (PostgreSQL `16.15`) | `horizon-store` unit tests | 42 | 0 | 0 | 42 | PASS |
| `base` (PostgreSQL `16.15`) | `packages/app` tests | 2,519 | 0 | 22 | 2,541 | PASS |
| `base` (PostgreSQL `16.15`) | SDK local Vitest (`479` files) | 4,811 | 4 | 27 | 4,842 | 0 batch failures |
| `horizondb` (live HorizonDB `17.11`) | `horizon-store` integration (`37` suites) | 149 | 0 | 0 | 149 | PASS |
| `horizondb` (live HorizonDB `17.11`) | SDK additive Vitest (`205` files) | 2,112 | 3 | 7 | 2,122 | 0 batch failures |

## Failure Triage

Every failure from run 1 was reproduced or re-run to establish its root cause. None was caused by any PR in this batch.

| Test | Provider | Cause | PR | Evidence |
| --- | --- | --- | --- | --- |
| `model-catalog-truth.test.js` :: `adopts the catalog model and records session.model_mismatch when the runtime config disagrees` | `base` | `pre_existing_on_main` | None | Failed identically on clean `origin/main` (`f7e250c36`): `target model resolves to an exact provider:model reference: Expected non-null value but got undefined`. The builder catalog `model_providers.dev2.json` configures only `azure-openai` (`gpt-5.6-terra`, `gpt-6.1-sol`) and omits `claude-sonnet-5`. |
| `model-selection.test.js` :: `Different Models on Same Worker` | `base` | `pre_existing_on_main` | None | Failed identically on clean `origin/main` (`f7e250c36`): `ModelUnresolvedError: No usable provider serves model "claude-sonnet-5".` |
| `model-selection.test.js` :: `Mid-Session Model Switch` | `base` | `pre_existing_on_main` | None | Failed identically on clean `origin/main` (`f7e250c36`): `configured Claude model for claude-sonnet-5: Expected non-null value but got undefined`. |
| `workflow-release-features-real-model.test.js` :: `a live model builds approval and only the owner can answer through the person path` | `base` | `infrastructure` | None | Live-model variance caused `one started Workflow: expected null to be truthy`. Passed `5/5` on targeted re-run on `0a212c31d` (`131.7 s`). |
| `contracts.test.js` :: `LLM Sees Exact Always-On Toolset` | `horizondb` | `infrastructure` | None | Live LLM returned `"[]"` on turn 1 under parallel load (passed in `base`). Passed `16/16` on targeted HorizonDB re-run on `0a212c31d` (`155.4 s`). |
| `workflow-approval-agent.test.js` :: `every read judges the deadline and the branch by PostgreSQL's clock, as the answer does; a Workflow's read says it cannot answer` | `horizondb` | `infrastructure` | None | Hit `120 s` timeout under 5-worker parallel HorizonDB load (passed in `base`). Passed `10/10` on targeted HorizonDB re-run on `0a212c31d` (`86.8 s`). |
| `workflow-carry.test.js` :: `input mapping failure runs no effect and preserves only a successfully selected carry` | `horizondb` | `infrastructure` | None | Hit `120 s` timeout under 5-worker parallel HorizonDB load (passed in `base`). Passed `25/25` on targeted HorizonDB re-run on `0a212c31d` (`135.0 s`). |

## Skipped Tests

### `base` Provider (`27` Skipped Tests)

| File | Count | Reason |
| --- | ---: | --- |
| `composition-tiers.integration.test.js` | 6 | Guarded by `!HAS_HDB` / `!HAS_EMBED` in stock PostgreSQL phase; executed and passed in `horizondb` phase (`8/8`). |
| `enhanced-composition.integration.test.js` | 4 | Guarded by `!HAS_HDB` in stock PostgreSQL phase; executed and passed in `horizondb` phase (`4/4`). |
| `facts-provider-selection.test.js` | 3 | Guarded by `!HAS_HDB` in stock PostgreSQL phase; executed and passed in `horizondb` phase (`11/11`). |
| `copilot-chat-completions-live.test.js` | 2 | Opt-in live GitHub Copilot Chat Completions test (`!LIVE` unset). |
| `dehydrate-no-fallback.test.js` | 1 | Opt-in live dehydrate happy-path test (`!RUN_LIVE_DEHYDRATE_HAPPY_PATH`). |
| `native-durable-filesystem.test.js` | 2 | Opt-in live Terra model test (`PILOTSWARM_LIVE_MODEL_TESTS !== "1"`). |
| `repo-workspaces.test.js` | 1 | Guarded by `process.getuid() === 0`; builder container runs as `root`, so chmod-0555 read-only enforcement does not apply. |
| `session-memory-repro.test.js` | 2 | Opt-in memory profiling repro (`!RUN`). |
| `session-real-source-frozen-84.test.js` | 1 | Opt-in cross-version upgrade harness (`!OLD && !CURRENT`). |
| `session-real-source-upgrade.test.js` | 2 | Opt-in cross-version upgrade harness (`!OLD_83 && !PRODUCTION && !CURRENT`). |
| `snapshot-protocol-blob.test.js` | 1 | `.env.remote` `AZURE_STORAGE_CONNECTION_STRING` is unavailable in this workspace. |
| `workflow-real-source-upgrade.test.js` | 2 | Opt-in cross-version upgrade harness (`!roots.old && !roots.current`). |

### `horizondb` Provider (`7` Skipped Tests)

| File | Count | Reason |
| --- | ---: | --- |
| `session-memory-repro.test.js` | 2 | Opt-in memory profiling repro (`!RUN`). |
| `session-real-source-frozen-84.test.js` | 1 | Opt-in cross-version upgrade harness (`!OLD && !CURRENT`). |
| `session-real-source-upgrade.test.js` | 2 | Opt-in cross-version upgrade harness (`!OLD_83 && !PRODUCTION && !CURRENT`). |
| `workflow-real-source-upgrade.test.js` | 2 | Opt-in cross-version upgrade harness (`!roots.old && !roots.current`). |

## Preserved Logs

| Artifact | Path on `pse-devws4` |
| --- | --- |
| Full `--all-providers` log | `/workspace/tasks/pilotswarm-combine-bite-sized-2026-12-logs/run-1/all-providers.log` |
| Structured JSON reports | `/workspace/tasks/pilotswarm-combine-bite-sized-2026-12-logs/run-1/results/` |
| `origin/main` model failure proof | `/workspace/tasks/pilotswarm-combine-bite-sized-2026-12-logs/run-1/triage/origin-main-model-tests.log` |
| `base` re-run proof | `/workspace/tasks/pilotswarm-combine-bite-sized-2026-12-logs/run-1/triage/rerun-base-workflow-release-features.log` |
| `horizondb` re-run proof | `/workspace/tasks/pilotswarm-combine-bite-sized-2026-12-logs/run-1/triage/rerun-horizondb-3-suites.log` |
