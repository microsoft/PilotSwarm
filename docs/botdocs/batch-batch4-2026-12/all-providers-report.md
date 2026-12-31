# Batch 4 (`batch4-2026-12`): all-providers test report

| Item | Value |
| --- | --- |
| Tested head SHA | `e60873e4db74c55d0021f4b59eb31d4b9b6254eb` |
| Branch | `waldemort/batch4-2026-12` |
| Pull request | `#620` |
| Result | **GREEN** (0 failures across PostgreSQL 16 and live HorizonDB; 0 retries needed) |
| Runtime | Linux, Node `v24.22.1`, Copilot SDK `v1` (`@github/copilot-sdk@1.0.34`, protocol 3) |
| Model catalog | `azure-openai:gpt-5.6-terra` (default), `PS_TEST_SECOND_MODEL=azure-openai:gpt-6.1-sol` |
| Window (UTC) | `2026-12-27T08:38:59Z` to `2026-12-27T11:17:33Z` (`158.6` minutes) |
| GitHub Actions `PR checks` | Passed (`success` on `e60873e4d`, run `52081095647`) |

Every phase of the full all-providers suite passed on head `e60873e4d` with zero failures, zero model refusals, and zero database lock errors.
No file was retried and no test was modified.

## Exact commands

Both phases ran from the repository root with ambient `PG*` and `AZURE_*` variables unset.

```bash
# Phase 1: full local PostgreSQL 16 baseline (max_connections = 1600)
PS_TEST_MAX_WORKERS=8 ./scripts/run-tests.sh

# Phase 2: live HorizonDB PostgreSQL 17.12 additive overlay (isolated schemas, live embedder)
PS_TEST_MAX_WORKERS=2 PS_TEST_HORIZONDB_MAX_WORKERS=2 PS_TEST_SKIP_STALE_CLEANUP=1 \
  ./scripts/run-tests.sh --horizondb-additive
```

Before Phase 2, `pg_stat_activity` on the live HorizonDB cluster showed 24 total connections, 1 active connection, and 0 long `pg_durable` transactions.

## Counts per provider

| Provider phase | Suite | Files | Passed | Failed | Skipped | Duration |
| --- | --- | --- | --- | --- | --- | --- |
| PostgreSQL 16 | TypeScript and MCP builds | — | Pass | 0 | 0 | Included in Phase 1 |
| PostgreSQL 16 | `deploy-scripts` (`node --test`) | — | 405 | 0 | 43 | 9.4 s |
| PostgreSQL 16 | `mcp-server` unit (`node --test`) | — | 4 | 0 | 0 | 0.1 s |
| PostgreSQL 16 | SDK unit and API (`node --test`) | — | 3,686 | 0 | 1 | 47.7 s |
| PostgreSQL 16 | `horizon-store` unit (Vitest) | 7 | 42 | 0 | 0 | Included in Phase 1 |
| PostgreSQL 16 | `packages/app` (`host`, `cli`, `web`, `ui`, `mcp`) | — | 2,700 | 0 | 0 | 44.8 s |
| PostgreSQL 16 | SDK local integration (Vitest) | 513 | 5,221 | 0 | 31 | 4,260.9 s |
| **PostgreSQL 16 subtotal** | **All Phase 1 suites** | — | **12,058** | **0** | **75** | **73.2 min** |
| Live HorizonDB | `horizon-store` integration (Vitest, live embedder) | 18 | 149 | 0 | 0 | 57.6 s |
| Live HorizonDB | SDK storage integration (Vitest, additive) | 239 | 2,498 | 0 | 11 | 5,064.3 s |
| **Live HorizonDB subtotal** | **All Phase 2 suites** | **257** | **2,647** | **0** | **11** | **85.4 min** |
| **Combined total** | **Phase 1 + Phase 2** | — | **14,705** | **0** | **86** | **158.6 min** |

Notes on counts:
- SDK Vitest passed counts include 4 pre-existing expected-fail (`it.fails`) promise assertions on `main` (`retry-exhausted-child-parent.test.js` and `turn-consistency-findings.test.js`).
- `packages/app` breakdown on Phase 1: `host` 41, `cli` 19, `web` 402, `ui` 2,234, `mcp` 4 (all 0 failed, 0 skipped).
- All four files previously failing on `main` on HorizonDB (`bound-agent-backfill`, `portal-artifacts-binary`, `orchestration-composition-rebuild`, `webapi-e2e`) passed on live HorizonDB.
- Zero `MODEL REQUEST REFUSED` events and zero HorizonDB `AccessShareLock` or `proclock` errors occurred in either phase.

## Failures

None. Both providers reported 0 failed tests and 0 unhandled errors.

## Skipped tests and reasons

### Phase 1: PostgreSQL 16 (`75` skipped)

| Suite or file | Count | Reason |
| --- | --- | --- |
| `deploy-scripts` (`deploy/scripts/test/*.test.mjs`) | 43 | `kubectl` is not installed in the test container, so manifest-rendering assertions skip cleanly. |
| SDK unit (`blocks deletes and fetches in the mirror while clones still commit`) | 1 | Test container runs as `root`, which ignores POSIX file permissions. |
| `packages/sdk/test/local/composition-tiers.integration.test.js` (Tiers 2, 3, 4) | 6 | Gated on `HORIZON_DATABASE_URL`; exercised and passed in Phase 2 on live HorizonDB. |
| `packages/sdk/test/local/enhanced-composition.integration.test.js` (E3) | 4 | Gated on `HORIZON_DATABASE_URL`; exercised and passed in Phase 2 on live HorizonDB. |
| `packages/sdk/test/local/facts-provider-selection.test.js` (P3) | 3 | Gated on `HORIZON_DATABASE_URL`; exercised and passed in Phase 2 on live HorizonDB. |
| `packages/sdk/test/local/dehydrate-no-fallback.test.js` (Level 1c) | 1 | Opt-in test gated on `PS_ENABLE_LIVE_DEHYDRATE_TESTS=1`. |
| `packages/sdk/test/local/repo-workspaces.test.js` (G7) | 1 | Skips when `process.getuid() === 0` because `root` bypasses mirror permissions. |
| `packages/sdk/test/local/session-memory-repro.test.js` | 2 | Opt-in memory repro gated on `PS_SESSION_LEAK_REPRO=1`. |
| `packages/sdk/test/local/session-real-source-frozen-84.test.js` | 1 | Cross-release replay gated on `PS_REPLAY_84_ROOT` and `PS_REPLAY_RELEASE_C_ROOT`. |
| `packages/sdk/test/local/session-real-source-upgrade.test.js` | 2 | Cross-release upgrade gated on `PS_UPGRADE_*_ROOT` source checkouts. |
| `packages/sdk/test/local/workflow-real-source-upgrade.test.js` | 2 | Cross-release upgrade gated on `PS_UPGRADE_OLD_ROOT` and `PS_UPGRADE_CURRENT_ROOT`. |
| `packages/sdk/test/local/snapshot-protocol-blob.test.js` | 1 | Requires `.env.remote` `AZURE_STORAGE_CONNECTION_STRING` for Azure Blob conformance. |
| `packages/sdk/test/local/copilot-chat-completions-live.test.js` | 2 | Opt-in live Copilot API eval gated on `PILOTSWARM_LIVE_MODEL_TESTS=1` and `GITHUB_TOKEN`. |
| `packages/sdk/test/local/copilot-integration-id-live.test.js` | 4 | Opt-in live Copilot integration eval gated on `PILOTSWARM_LIVE_MODEL_TESTS=1` and `GITHUB_TOKEN`. |
| `packages/sdk/test/local/native-durable-filesystem.test.js` | 2 | Opt-in live model prompt eval gated on `PILOTSWARM_LIVE_MODEL_TESTS=1` and `GITHUB_TOKEN`. |

### Phase 2: Live HorizonDB (`11` skipped)

All 13 HorizonDB-gated tests skipped in Phase 1 ran and passed in Phase 2 (`composition-tiers`, `enhanced-composition`, `facts-provider-selection`).
All 18 `horizon-store` integration files (`149` tests) ran and passed with 0 skips.

| File | Count | Reason |
| --- | --- | --- |
| `packages/sdk/test/local/session-memory-repro.test.js` | 2 | Opt-in memory repro gated on `PS_SESSION_LEAK_REPRO=1`. |
| `packages/sdk/test/local/session-real-source-frozen-84.test.js` | 1 | Cross-release replay gated on `PS_REPLAY_84_ROOT` and `PS_REPLAY_RELEASE_C_ROOT`. |
| `packages/sdk/test/local/session-real-source-upgrade.test.js` | 2 | Cross-release upgrade gated on `PS_UPGRADE_*_ROOT` source checkouts. |
| `packages/sdk/test/local/workflow-real-source-upgrade.test.js` | 2 | Cross-release upgrade gated on `PS_UPGRADE_OLD_ROOT` and `PS_UPGRADE_CURRENT_ROOT`. |
| `packages/sdk/test/local/copilot-integration-id-live.test.js` | 4 | Opt-in live Copilot integration eval gated on `PILOTSWARM_LIVE_MODEL_TESTS=1` and `GITHUB_TOKEN`. |
