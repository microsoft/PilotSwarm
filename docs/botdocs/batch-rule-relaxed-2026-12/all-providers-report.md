# All-Providers Test Report (`rule-relaxed-2026-12`)

## After the merge of main at 7c962f50b

The branch now includes `origin/main` at `7c962f50b`, and the targeted tests pass on the merged head.
The three batch migrations now have the numbers `0107` to `0109`, because main took `0106`.
This agent did NOT run the full all-providers suite on this head. The owner runs the combined full test himself.

| Item | Value |
| --- | --- |
| Date | `2026-12-12`, 09:30 PST |
| Tested head | `485284f74b2c9cd2637031177c546d1388398074` |
| Base (`origin/main`) | `7c962f50bed51cef6cc3fb49b4c94bf5f25b966f` (PR `#455`, which follows PR `#477` at `bb54dcfc2`) |
| Environment | `pse-devws4`, Node `v24.22.1`, local PostgreSQL `16.15` |
| Targeted tests | `4,765` passed, `0` failed, `1` skipped |
| Live HorizonDB on this head | Not run |
| Full all-providers run on this head | Not run by this agent |

Commits after the tested head change only Markdown files.

### What the Merge Needed

Main moved twice. The branch received two merge commits and one renumbering commit. No commit was rewritten.

| Commit | What it does |
| --- | --- |
| `2c0950665` | Merges main at `bb54dcfc2` (PR `#477`, session orchestration `1.0.87`). |
| `ba3435246` | Renumbers the three batch migrations and renames their files with `git mv`. |
| `485284f74` | Merges main at `7c962f50b` (PR `#455`, Copilot SDK 2 flag, migration `0106`). |

| Conflict file | Merge | Resolution |
| --- | --- | --- |
| `CHANGELOG.md` | Both | Kept the batch entries first, then the entries from main, under `Unreleased`. |
| `packages/sdk/src/cms-migrations.ts` | PR `#455` | Registered main's `0106` first, then the batch's `0107`, `0108` and `0109`. |
| `packages/sdk/test/fixtures/composition-migrations.json` | PR `#455` | Regenerated the pin on the merged tree with the hash rule of the pin test. |

No other file conflicted. The build and the tests below found no hidden conflict with PR `#477` or PR `#455`.

### Migration Renumbering

PR `#455` registered CMS migration `0106` (`copilot_sdk_v2_flag`) on main. Each batch migration moved up by one. Main's `0106` is unchanged.

| Issue | Migration name | Old number | New number | New source file |
| --- | --- | --- | --- | --- |
| `#175` | `turn_control_soft_delete` | `0106` | `0107` | `turn-control-soft-delete-0107.ts` |
| `#343` | `decision_performance` | `0107` | `0108` | `decision-performance-0108.ts` |
| `#386` | `turn_control_attempt_fence` | `0108` | `0109` | `turn-control-attempt-fence-0109.ts` |

The renumbering covers these places:

| Place | Change |
| --- | --- |
| Migration sources and notes | Three `.ts` files and three `*_diff.md` files renamed, with the number in their text. |
| Registry | Imports and `CMS_MIGRATIONS` entries, in number order after `0106`. |
| Tests | `turn-control-cms`, `provider-inference-operations`, `workflow-decision-credential-reads`, and the renamed `turn-control-attempt-fence-0109` unit test. |
| Upgrade start points | The `#175` upgrade test now starts from `0106`. The `#343` test starts from `0107`. The `#386` test starts from `0108`. |
| Pin fixture | `composition-migrations.json` lists `103` files: the `97` on main plus the batch's `6`. |
| Documents | `CHANGELOG.md`, the four documents each of issues `#175`, `#343` and `#386`, the batch `README.md`, this report, and `docs/formal`. |

A search for each old pairing finds no line, apart from the renumbering tables that state the old numbers on purpose.

### Migration Order Proof on Local PostgreSQL 16.15

A script applied the merged registry to two new schemas and compared them. Both paths passed.

| Check | Result |
| --- | --- |
| Registry order | `108` entries from `0001` to `0109`, ascending, no duplicate. |
| Numbers not registered | `0092` only. Main has the same gap, so the batch did not cause it. |
| Fresh database | Applied all `108` entries in registry order. The last four are `0106`, `0107`, `0108`, `0109`. |
| Database already at main's `0106` | Applied exactly `0107`, `0108`, `0109`, in that order. |
| Second run on the upgraded database | Applied nothing and changed nothing in the catalog. |
| Fresh database against upgraded database | `0` catalog differences. |

### Targeted Tests on the Merged Head

Every suite ran on head `485284f74` against local PostgreSQL `16.15`.

| Suite | Passed | Failed | Skipped | Status |
| --- | ---: | ---: | ---: | --- |
| `npm ci` and `npm run build` | — | 0 | 0 | PASS |
| Repository privacy check (`3,367` files) | — | 0 | 0 | PASS |
| SDK unit suite (`test:unit`) | 3,338 | 0 | 1 | PASS |
| SDK API suite (`test:api`) | 64 | 0 | 0 | PASS |
| Deploy-script tests of issue `#188` (`5` files) | 18 | 0 | 0 | PASS |
| App UI and web tests of issues `#234`, `#342`, `#390` (`5` files) | 50 | 0 | 0 | PASS |
| SDK local Vitest (`37` files) | 1,295 | 0 | 0 | PASS |
| Migration order proof | — | 0 | 0 | PASS |

The one skipped unit test needs a user other than `root`. It was skipped in yesterday's run for the same reason.

### Migration and Orchestration Tests in Detail

| Area | Test file | Result |
| --- | --- | --- |
| Migration shape | `cms-migrations-shape.test.mjs` (in the SDK unit suite) | PASS, includes main's `0106` shape test |
| Pin inventory | `tool-composition-historical.test.js` | `2` passed |
| Main's `0106` | `copilot-runtime-migration.test.js` | `12` passed |
| `#175`, `0107` and `#386`, `0109` | `turn-control-cms.test.js` | `36` passed |
| `#343`, `0108` | `provider-inference-operations.test.js` | `22` passed |
| `#386`, `0109` | `turn-control-attempt-fence.test.js` | `4` passed |
| `#386`, `0109` | `turn-control-attempt-fence-0109.test.mjs` (in the SDK unit suite) | PASS |
| `#343`, `0108` | `workflow-decision-credential-reads.test.mjs` (in the SDK unit suite) | PASS |
| `#234` | `non-canvas-control-tool-refusals.test.js`, `inline-control-tools.test.js`, `session-title-tools.test.js` | `40`, `179` and `77` passed |
| `#342` | `workflow-decision-model-admission.test.js` | `61` passed |
| Orchestration version and registry | `14` `orchestration-*.test.mjs` unit files (in the SDK unit suite) | PASS, `1.0.87` is the live version |
| Orchestration compatibility | `orchestration-older-versions-compat`, `orchestration-retired-versions`, `orchestration-workspace-compat`, `legacy-orchestration-graft` | `5` passed |
| PR `#477` child updates | `child-cleanup`, `child-lifecycle-parent-view`, `child-notifications`, `child-update-batching`, `parent-child-handoff`, `fifo-queue-drain` | `425` passed |

### Commands

```bash
# In the worktree, with PG* and AZURE_* unset and .env loaded (local PostgreSQL 16.15)
npm ci && npm run build
node scripts/check-repository-privacy.mjs
npm run test:unit --workspace=pilotswarm-sdk
npm run test:api --workspace=pilotswarm-sdk
# 5 deploy-script test files: dockerfile-init, dockerfile-lockfile, node-version, test-discovery, worker-otel-contracts
node --test deploy/scripts/test/dockerfile-init.test.mjs deploy/scripts/test/worker-otel-contracts.test.mjs
# 5 app test files: chat-activity, workflow-definition-controls, canvas-plane-takeover, canvas-redraw-data-reset, canvas-plane-relay
node --test packages/app/ui/core/test/chat-activity.test.mjs packages/app/web/test/canvas-plane-relay.test.mjs
# Fresh database and upgrade-from-0106 proof
node migration-order-proof.mjs
# 37 files under test/local: the 8 issues, the migrations and the orchestration
cd packages/sdk && PS_TEST_SKIP_STALE_CLEANUP=1 npx vitest run --maxWorkers=4 test/local/turn-control-cms.test.js test/local/copilot-runtime-migration.test.js
```

The two `node --test` lines and the `vitest` line show the first and last file of each list.

### Not Done

| Item | Why |
| --- | --- |
| Full `./scripts/run-tests.sh --all-providers` on this head | The owner runs the combined full test himself. |
| Live HorizonDB run of the renumbered migrations | It is part of the full run. The local PostgreSQL results above do not prove HorizonDB. |
| Docker image build for `#188` | Unchanged from yesterday: the dev workspace has no container builder. |

## Result for the Old Base 03c00d0d3 and the Old Migration Numbers

This section is the full all-providers run of `2026-12-12` UTC on the old base `03c00d0d3`. It is not a result for the current head.
At that time the three migrations had the numbers `0106`, `0107` and `0108`. The text below shows the new numbers `0107`, `0108` and `0109`.

**Repository:** `microsoft/PilotSwarm`  
**Pull Request:** `#505` (`waldemort/rule-relaxed-batch-2026-12`)  
**Tested Head SHA:** `adbf66248baf94090cfa9a77af43231e30f82dfe`  
**Base SHA (`origin/main`):** `03c00d0d3175857afd5893ffc895bffaac5d4a19`  
**Environment:** `pse-devws4` (`Node v24.22.1`, local PostgreSQL `16.15`, live HorizonDB `17.11` test cluster)  
**Verdict:** Green (`0` batch-caused failures across `7,092` SDK tests, `149` HorizonDB integration tests, and all non-SDK suites)

The full all-providers run completed in `95.5` minutes (`02:40:20 UTC` to `04:15:51 UTC`, `2026-12-12`).
All three stacked Catalog Management Store (CMS) migrations (`0107`, `0108`, `0109`) passed on both local PostgreSQL `16.15` and live HorizonDB `17.11`.
Five SDK tests failed during the full run; three are proven pre-existing on `origin/main` with this model catalog, and two passed on an isolated HorizonDB re-run.

### Commands Executed

```bash
# Full all-providers run (run-1)
HORIZONDB_ENV_FILE=/dev/shm/pilotswarm-combine-rule-relaxed-2026-12-run1.env.horizondb \
  PS_TEST_SKIP_STALE_CLEANUP=1 \
  PS_TEST_MAX_WORKERS=5 \
  PILOTSWARM_TEST_RESULTS_DIR=/workspace/tasks/pilotswarm-combine-rule-relaxed-2026-12-logs/run-1/results \
  ./scripts/run-tests.sh --all-providers

# Infrastructure re-run on combined head (live HorizonDB 17.11 test cluster)
HORIZONDB_ENV_FILE=/dev/shm/rr2612-triage-hdb.env \
  PS_TEST_SKIP_STALE_CLEANUP=1 \
  SKIP_HORIZON_STORE_TESTS=1 \
  ./scripts/run-tests.sh --with-horizondb sweeper-final-check

# Pre-existing check on clean origin/main (03c00d0d3) with the same .env
PS_TEST_SKIP_STALE_CLEANUP=1 \
  ./scripts/run-tests.sh model-catalog-truth model-selection
```

### Results by Provider and Phase

Total duration: `95.5` minutes (`58.4` minutes for `base`, `37.1` minutes for `horizondb`).

| Provider / Phase | Suite | Passed | Failed | Skipped | Total | Status |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `base` (local PostgreSQL `16.15`) | TypeScript build & MCP build | — | 0 | 0 | — | PASS |
| `base` (local PostgreSQL `16.15`) | Deploy-scripts tests | 404 | 0 | 43 | 447 | PASS |
| `base` (local PostgreSQL `16.15`) | MCP server unit tests (`10` scripts) | 3 | 0 | 0 | 3 | PASS |
| `base` (local PostgreSQL `16.15`) | SDK unit tests (`test:unit` + `test:api`) | 3,377 | 0 | 1 | 3,378 | PASS |
| `base` (local PostgreSQL `16.15`) | `horizon-store` unit tests (`7` files) | 42 | 0 | 0 | 42 | PASS |
| `base` (local PostgreSQL `16.15`) | `packages/app` tests (`host`, `cli`, `web`, `ui`, `mcp`) | 2,541 | 0 | 0 | 2,541 | PASS |
| `base` (local PostgreSQL `16.15`) | SDK local Vitest (`481` files) | 4,879 | 3 | 27 | 4,909 | 0 batch failures |
| `horizondb` (live HorizonDB `17.11`) | `horizon-store` integration (`18` files, `37` suites) | 149 | 0 | 0 | 149 | PASS |
| `horizondb` (live HorizonDB `17.11`) | SDK additive Vitest (`207` files) | 2,174 | 2 | 7 | 2,183 | 0 batch failures |

### Live HorizonDB Verification of Stacked CMS Migrations (`0107`–`0109`)

Owner relaxations required all three stacked CMS migrations to pass on live HorizonDB `17.11`.
Every migration suite and the `#343` `EXPLAIN` index-name assertions passed on live HorizonDB in `run-1`.

| Batch Issue | Migration / Surface | Live HorizonDB Suite | Result |
| --- | --- | --- | --- |
| `#175` | CMS migration `0107` (soft-delete turn-control close) | `packages/sdk/test/local/turn-control-cms.test.js` | `36` passed, `0` failed |
| `#175` | Session resurrection guard compatibility | `packages/sdk/test/local/session-resurrection-guard.test.js` | `35` passed, `0` failed |
| `#234` | Non-canvas control tool structured failures | `packages/sdk/test/local/non-canvas-control-tool-refusals.test.js` | `40` passed, `0` failed |
| `#342` | Decision publish keeps valid draft intact | `packages/sdk/test/local/workflow-decision-model-admission.test.js` | `61` passed, `0` failed |
| `#343` | CMS migration `0108` (indexes, `EXPLAIN` checks, shared credentials) | `packages/sdk/test/local/provider-inference-operations.test.js` | `22` passed, `0` failed |
| `#343` | Decision default and usage summary queries | `provider-decision-default.test.js`, `provider-budgets.test.js` | `153` passed, `0` failed |
| `#386` | CMS migration `0109` (attempt-scoped writeback fence) | `packages/sdk/test/local/turn-control-attempt-fence.test.js` | `4` passed, `0` failed |
| `#175`/`#343`/`#386` | Migration pin inventory (`composition-migrations.json`) | `packages/sdk/test/local/tool-composition-historical.test.js` | `2` passed, `0` failed |

### Failure Triage

Every failure from `run-1` was reproduced on clean `origin/main` or re-run in isolation.
Zero failures were caused by any pull request in this batch.

| Test | Provider | Cause | PR | Evidence |
| --- | --- | --- | --- | --- |
| `model-catalog-truth.test.js` :: `adopts the catalog model and records session.model_mismatch when the runtime config disagrees` | `base` | `pre_existing_on_main` | None | Failed identically on clean `origin/main` (`03c00d0d3`) with the same `.env`: `target model resolves to an exact provider:model reference: Expected non-null value but got undefined`. The builder catalog `model_providers.dev2.json` configures only `azure-openai` (`gpt-5.6-terra`, `gpt-6.1-sol`). |
| `model-selection.test.js` :: `Different Models on Same Worker` | `base` | `pre_existing_on_main` | None | Failed identically on clean `origin/main` (`03c00d0d3`): `ModelUnresolvedError: No usable provider serves model "claude-sonnet-5".` |
| `model-selection.test.js` :: `Mid-Session Model Switch` | `base` | `pre_existing_on_main` | None | Failed identically on clean `origin/main` (`03c00d0d3`): `configured Claude model for claude-sonnet-5: Expected non-null value but got undefined`. |
| `sweeper-final-check.test.js` :: `T4 (cleanup): an admission that holds its child's lock first makes ancestor cleanup refuse without waiting; the run stays admitted` | `horizondb` | `infrastructure` | None | Parallel schema migration ran `CREATE INDEX CONCURRENTLY` (`provider_inference_operations_owner_settled`), waiting on `virtualxid` against every open transaction. `untilLockWait` reads `pg_stat_activity` cluster-wide. Isolated live HorizonDB re-run passed `18/18` (`93.5 s`). |
| `sweeper-final-check.test.js` :: `T4 (prune): an admission that holds its child's lock first makes ancestor cleanup refuse without waiting; the run stays admitted` | `horizondb` | `infrastructure` | None | Parallel schema migration ran pre-existing `CREATE INDEX CONCURRENTLY` (`idx_..._sessions_root`, migration `0029`), waiting on `virtualxid`. Isolated live HorizonDB re-run passed `18/18` (`93.5 s`). |

### Skipped Tests

Every skipped test across all phases is listed below with its exact gate reason.

#### `base` — SDK Local Vitest (`27` skipped)

| Test File | Count | Reason Skipped |
| --- | ---: | --- |
| `packages/sdk/test/local/composition-tiers.integration.test.js` | 6 | Requires `HORIZON_DATABASE_URL` (`HAS_HDB` is false in stock PG16 `base` phase; all 6 ran and passed in `horizondb`). |
| `packages/sdk/test/local/enhanced-composition.integration.test.js` | 4 | Requires `HORIZON_DATABASE_URL` (`HAS_HDB` is false in stock PG16 `base` phase; all 4 ran and passed in `horizondb`). |
| `packages/sdk/test/local/facts-provider-selection.test.js` | 3 | Requires `HORIZON_DATABASE_URL` (`HAS_HDB` is false in stock PG16 `base` phase; all 3 ran and passed in `horizondb`). |
| `packages/sdk/test/local/copilot-chat-completions-live.test.js` | 2 | Opt-in live Copilot Chat Completions test (requires live Copilot endpoint flag/token). |
| `packages/sdk/test/local/dehydrate-no-fallback.test.js` | 1 | Opt-in live dehydrate happy path (`PS_ENABLE_LIVE_DEHYDRATE_TESTS !== "1"`). |
| `packages/sdk/test/local/native-durable-filesystem.test.js` | 2 | Opt-in live-model behavioral test (`PILOTSWARM_LIVE_MODEL_TESTS !== "1"`). |
| `packages/sdk/test/local/repo-workspaces.test.js` | 1 | Mirror read-only filesystem check (`G7`) skips when `process.getuid() === 0` (builder pod runs as `root`). |
| `packages/sdk/test/local/session-memory-repro.test.js` | 2 | Opt-in memory leak repro (`PS_SESSION_LEAK_REPRO !== "1"`). |
| `packages/sdk/test/local/session-real-source-frozen-84.test.js` | 1 | Opt-in real-source frozen `1.0.84` replay (`PS_REPLAY_84_ROOT` / `PS_REPLAY_RELEASE_C_ROOT` unset). |
| `packages/sdk/test/local/session-real-source-upgrade.test.js` | 2 | Opt-in real-source upgrade parity (`PS_UPGRADE_83_ROOT` / `PS_UPGRADE_PRODUCTION_ROOT` / `PS_UPGRADE_CURRENT_ROOT` unset). |
| `packages/sdk/test/local/snapshot-protocol-blob.test.js` | 1 | Azure Blob live conformance requires `.env.remote` `AZURE_STORAGE_CONNECTION_STRING` (not present on builder pod). |
| `packages/sdk/test/local/workflow-real-source-upgrade.test.js` | 2 | Opt-in real-source Workflow upgrade (`PS_UPGRADE_OLD_ROOT` / `PS_UPGRADE_CURRENT_ROOT` unset). |

#### `horizondb` — SDK Additive Vitest (`7` skipped)

| Test File | Count | Reason Skipped |
| --- | ---: | --- |
| `packages/sdk/test/local/session-memory-repro.test.js` | 2 | Opt-in memory leak repro (`PS_SESSION_LEAK_REPRO !== "1"`). |
| `packages/sdk/test/local/session-real-source-frozen-84.test.js` | 1 | Opt-in real-source frozen `1.0.84` replay (`PS_REPLAY_*_ROOT` unset). |
| `packages/sdk/test/local/session-real-source-upgrade.test.js` | 2 | Opt-in real-source session upgrade (`PS_UPGRADE_*_ROOT` unset). |
| `packages/sdk/test/local/workflow-real-source-upgrade.test.js` | 2 | Opt-in real-source Workflow upgrade (`PS_UPGRADE_*_ROOT` unset). |

#### Non-SDK Suites (`44` skipped)

| Suite | Count | Reason Skipped |
| --- | ---: | --- |
| Deploy-scripts tests (`portal-api-cors`, `worker-egress-policy`, `workspaces`) | 43 | `kubectl` is not installed on the builder pod, so rendered-manifest tests skip cleanly. |
| SDK unit tests (`blocks deletes and fetches in the mirror while clones still commit`) | 1 | Skips when running as `root` because `root` bypasses POSIX file permission denials. |

### Follow-Ups

1. **Docker image build for `#188`:** Build `deploy/Dockerfile.worker` and `deploy/Dockerfile.portal` on a Docker host and run the PID-1, zombie-reaping, and `SIGTERM` checks from `docs/botdocs/issue-188/test-spec.md`.
2. **Cluster-wide `untilLockWait` filter in `sweeper-final-check.test.js`:** Filter `pg_stat_activity` by schema or exclude `CREATE INDEX CONCURRENTLY` `virtualxid` waits so parallel test runs do not trigger false lock-wait failures.
3. **Remaining scope for `#317` and `#390`:** Both issues stay open (`Part of #317` for eviction-sweep probe handling with TLA+; `Part of #390` if the canvas cap later rises beyond `64 KB`).
4. **Non-blocking Round 1 audit notes:** Update the two remaining `32 KB` mentions in `docs/proposals/canvas-app-pr-workbench.md` (lines 17 and 26). Consider a lazy admission closure in `management-client.ts`, track the `#386` late-`cms_turn_start` residual, and add a `#175` resurrection-test variant.
