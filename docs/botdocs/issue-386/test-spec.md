# Test Spec — Issue 386: Attempt-Scoped Fence on CMS Turn-Control Writeback

**Repository:** `microsoft/PilotSwarm`
**Stacked base:** `waldemort/issue-343-decision-performance-inference-ledger-in` (`65664e9e5`, migration `0107`)

---

## Summary

Targeted verification covers migration `0108` unit tests, local PostgreSQL 16 CMS tests, activity-level `runTurn` tests, migration-pin checks, and TLA+/TLC model checking. Per owner direction, the `--all-providers` HorizonDB matrix runs later on the combined branch.

---

## Environment Setup (Builder Pod `pse-devws4`)

Run every test command inside `/workspace/tasks/pilotswarm-issue-386` with Node `24.22.1`, ambient stamp credentials unset, and a disposable local PostgreSQL 16 instance under `/workspace/pg/pilotswarm-issue-386`:

```bash
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE \
      AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export DATABASE_URL="postgres://postgres@127.0.0.1:<PORT>/pilotswarm_test"
export GITHUB_TOKEN="placeholder-no-model-calls"
```

---

## New Regression Tests (Must Fail Before Fix)

Each new test below must fail on the unmodified stacked base (`65664e9e5`) before migration `0108` and `attemptId` wiring are added, and pass after the fix.

| Test File | Case | Expected RED Failure | Expected GREEN Outcome |
|---|---|---|---|
| `packages/sdk/test/unit/turn-control-attempt-fence-0108.test.mjs` | Migration `0108` registration after `0107`, quote-bearing schema escaping, and 5-arg/24-arg `PgSessionCatalog` parameter passing. | `m0108` is `undefined`; `turnStart` sends 4 args and `completeTurnWriteback` sends 23 args. | `0108` registered after `0107`; schema escaped; 4/5-arg and 23/24-arg dispatch verified. |
| `packages/sdk/test/local/turn-control-cms.test.js` (appended block) | Same-turn-index race: attempt `A` starts turn `5`, attempt `B` starts turn `5`, `A`'s late writeback arrives while `B` has an open Steer. | `A`'s writeback clears `active_turn_index` to `null`, sets `state = 'idle'`, returns `true`, and subsequent Steer/Stop return `{ refused: "no_turn" }`. | `A`'s writeback returns `false`, skips `sessions` update, records metrics; `B` stays active (`active_turn_index = 5`), accepts Steer and Stop, and `B`'s own writeback clears `active_turn_index` and returns `true`. |
| `packages/sdk/test/local/turn-control-cms.test.js` (appended block) | Stale attempt writeback arriving after winning attempt `B` already finished turn `5`; old 23-arg writeback blocked while `B` owns turn `5`; 0107-to-0108 upgrade, idempotent re-run, and lifetime reset of `active_turn_attempt`. | Stale writeback overwrites `state`/`last_error`; `active_turn_attempt` column does not exist. | Stale writeback skipped; 23-arg legacy path works when `active_turn_attempt IS NULL` and is fenced when non-null; upgrade and lifetime resets pass. |
| `packages/sdk/test/local/turn-control-run-turn.test.js` (appended block) | `runTurnV4` passes matching `attemptId` to `turnStart` and `completeTurnWriteback` and uses a new ID on retry. `turnStart` retries keep the ID; `runTurnV3` omits it. | `turnStart` receives 4 args (`attemptId` is `undefined`); `completeTurnWriteback` input lacks `attemptId`. | Distinct UUID per `runTurnV4` attempt; identical UUID between `turnStart` and `completeTurnWriteback`; omitted on `runTurnV3`. |
| `packages/sdk/test/local/turn-control-attempt-fence.test.js` | Full `runTurnV4` race on PG16: hold attempt `A` at `turn.control.before-writeback`, start attempt `B` at turn `2`, then release `A`. Send Steer and Stop to `B`. | `A`'s writeback clears `active_turn_index` to `null` and Steer/Stop on `B` return `{ refused: "no_turn" }`. | `B` keeps `active_turn_index = 2` and `state = 'running'`, accepts Steer and Stop, `A` does not close `B`'s controls, and `B` completes cleanly. |

---

## Existing Tests Covering Touched Code

| Test File | What It Covers |
|---|---|
| `packages/sdk/test/unit/cms-migrations-shape.test.mjs` | Strictly ordered unique CMS migration versions and `cms_list_sessions` shape invariants. |
| `packages/sdk/test/unit/turn-control-contract.test.mjs` | `PgSessionCatalog` turn-control error mapping and `completeTurnWriteback` boolean return contract. |
| `packages/sdk/test/local/turn-control-cms.test.js` | Full CMS turn-control SQL matrix, including the existing 23-argument direct SQL calls and migration `0106` soft-delete tests. |
| `packages/sdk/test/local/turn-control-convert-cms.test.js` | Migration `0083` prompt recording in `cms_turn_start` and 2-argument rejection (`42883`). |
| `packages/sdk/test/local/turn-control-run-turn.test.js` | Activity-level `runTurnV4` / `runTurnV3` lifecycle and exact `turnEnd` argument contracts. |
| `packages/sdk/test/local/workflow-simplified-turn-fence.test.js` | Continued-workflow `runTurnV5` visit-fence and exact `turnEnd` argument contracts. |
| `packages/sdk/test/local/tool-composition-historical.test.js` | Migration inventory pin file (`composition-migrations.json`) verification. |
| `packages/sdk/test/local/cms-turn-metrics.integration.test.js` | `completeTurnWriteback` metrics and `session.turn_completed` event integration. |

---

## Exact Commands

### Build, Lint, and Privacy Gate

```bash
npm run build
npm run lint
node scripts/check-repository-privacy.mjs
```

### Targeted Unit Tests

```bash
node --test \
  packages/sdk/test/unit/turn-control-attempt-fence-0108.test.mjs \
  packages/sdk/test/unit/cms-migrations-shape.test.mjs \
  packages/sdk/test/unit/turn-control-contract.test.mjs
```

### Targeted Local PG16 Tests

```bash
npm exec --workspace=pilotswarm-sdk -- vitest run --config vitest.config.js \
  test/local/turn-control-attempt-fence.test.js \
  test/local/turn-control-cms.test.js \
  test/local/turn-control-convert-cms.test.js \
  test/local/turn-control-run-turn.test.js \
  test/local/workflow-simplified-turn-fence.test.js \
  test/local/tool-composition-historical.test.js \
  test/local/cms-turn-metrics.integration.test.js
```

### Exhaustive TLA+ / TLC Verification

```bash
TLA_TOOLS=/workspace/tasks/workflow-v2-formal-b5124b24-tools
JAVA="$TLA_TOOLS/jdk/bin/java"
JAR="$TLA_TOOLS/tla2tools.jar"

# 1. Exhaustive safety check (must pass with 0 errors and distinct states > 0)
"$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
  -config docs/formal/TurnControlAttemptFence.cfg docs/formal/TurnControlAttemptFence.tla

# 2. Non-vacuity witness (must exit non-zero with a concrete counterexample trace)
"$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
  -config docs/formal/TurnControlAttemptFence_witness.cfg docs/formal/TurnControlAttemptFence.tla

# 3. Fault proof with FenceEnabled = FALSE (must exit non-zero tripping the safety invariant)
"$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
  -config docs/formal/TurnControlAttemptFence_fault.cfg docs/formal/TurnControlAttemptFence.tla
```

---

## Deferred Verification Note

The multi-provider `--all-providers` run (including live HorizonDB) is deferred to the combined batch branch after individual PRs are merged, per owner approval for this issue.
