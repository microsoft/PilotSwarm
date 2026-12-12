# Test Spec — Issue 386: Attempt-Scoped Fence on CMS Turn-Control Writeback

**Repository:** `microsoft/PilotSwarm`
**Stacked base:** `waldemort/issue-343-decision-performance-inference-ledger-in` (`65664e9e5`, migration `0107`)

---

## Summary

Targeted verification covers migration `0108` unit tests, the full SDK unit suite, local PostgreSQL 16 CMS and `runTurn` suites, migration-pin checks, and TLA+/TLC model checking. Per owner direction, the `--all-providers` HorizonDB matrix runs later on the combined branch.

---

## Environment Setup (Builder Pod `pse-devws4`)

Run every test command inside `/workspace/tasks/pilotswarm-issue-386` with Node `24.22.1`, ambient stamp credentials unset, and a disposable local PostgreSQL 16 instance under `/workspace/pg/pilotswarm-issue-386`:

```bash
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE \
      AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export DATABASE_URL="postgres://postgres@127.0.0.1:55386/pilotswarm_test"
export GITHUB_TOKEN="placeholder-no-model-calls"
```

---

## New Regression Tests (Must Fail Before Fix)

Each new test below must fail on the unmodified stacked base (`65664e9e5`) before migration `0108` and `attemptId` wiring are added, and pass after the fix.

| Test File | Case | Expected RED Failure | Expected GREEN Outcome |
|---|---|---|---|
| `packages/sdk/test/unit/turn-control-attempt-fence-0108.test.mjs` | Migration `0108` registration after `0107`, quote-bearing schema escaping, and 5-arg/24-arg `PgSessionCatalog` parameter passing. | `m0108` is `undefined`; `turnStart` sends 4 args and `completeTurnWriteback` sends 23 args. | `0108` registered after `0107`; schema escaped; 4/5-arg and 23/24-arg dispatch verified. |
| `packages/sdk/test/local/turn-control-cms.test.js` (appended block) | Same-turn-index race: attempt `A` starts turn `5`, attempt `B` starts turn `5`, `A`'s late writeback arrives while `B` has an open Steer. | `A`'s writeback clears `active_turn_index` to `null`, sets `state = 'idle'`, returns `true`, and subsequent Steer/Stop return `{ refused: "no_turn" }`. | `A`'s writeback returns `false`, skips `sessions` update, records metrics; `B` stays active (`active_turn_index = 5`), accepts Steer and Stop, and `B`'s own writeback clears `active_turn_index` and returns `true`. |
| `packages/sdk/test/local/turn-control-cms.test.js` (appended block) | Late `turnStart(5, 'attempt-A')` after `turnStart(5, 'attempt-B')` ownership test; 23-arg/24-arg NULL compatibility and old 23-arg fence; 0107-to-0108 upgrade and lifetime resets. | `active_turn_attempt` column does not exist; old 23-arg writeback clears `active_turn_index`. | Latest `turnStart` ownership verified; both 23-arg and 24-arg update when `active_turn_attempt IS NULL`; 23-arg fenced when non-null; upgrade and lifetime resets pass. |
| `packages/sdk/test/local/turn-control-attempt-fence.test.js` | Full `runTurnV4` race on PG16: hold attempt `A` at `turn.control.before-writeback`, start attempt `B` at turn `2`, then release `A`. Send Steer and Stop to `B`. | `A`'s writeback clears `active_turn_index` to `null`, returns `hasControls = true`, and Steer/Stop on `B` return `{ refused: "no_turn" }`. | `B` keeps `active_turn_index = 2` and `state = 'running'`, accepts Steer and Stop, `A` does not close `B`'s controls, and `B` settles controls cleanly. |
| `packages/sdk/test/local/turn-control-attempt-fence.test.js` | `runTurnV4` `attemptId` propagation, retry distinctness, `turnStart` retry stability, `runTurnV3` omission, and `lockCut()` stopping `turnStart` retries. | `attemptId` is `undefined`; cancelled attempt re-sends `turnStart` after transient error. | Distinct UUID per `runTurnV4` attempt; omitted on `runTurnV3`; cancelled attempt stops `turnStart` retry loop and returns `cancelled`. |

---

## Existing Tests Covering Touched Code

| Test File | What It Covers |
|---|---|
| `npm run test:unit --workspace=pilotswarm-sdk` | Full SDK unit suite including `cms-migrations-shape.test.mjs`, `turn-control-contract.test.mjs`, and `turn-control-attempt-fence-0108.test.mjs`. |
| `packages/sdk/test/local/turn-control-cms.test.js` | Full CMS turn-control SQL matrix, including existing 23-arg direct SQL calls and migration `0106` soft-delete tests. |
| `packages/sdk/test/local/turn-control-convert-cms.test.js` | Migration `0083` prompt recording in `cms_turn_start` and 2-argument rejection (`42883`). |
| `packages/sdk/test/local/turn-control-run-turn.test.js` | Activity-level `runTurnV4` / `runTurnV3` lifecycle and exact `turnEnd` argument contracts. |
| `packages/sdk/test/local/workflow-simplified-turn-fence.test.js` | Continued-workflow `runTurnV5` visit-fence and exact `turnEnd` argument contracts. |
| `packages/sdk/test/local/tool-composition-historical.test.js` | Migration inventory pin file (`composition-migrations.json`) verification. |
| `packages/sdk/test/local/cms-turn-metrics.integration.test.js` | `completeTurnWriteback` metrics and `session.turn_completed` event integration. |
| `packages/sdk/test/local/lost-lock-shell-cancel.test.js` | Lost-lock shell cancellation with mocked `turnStart` and `completeTurnWriteback`. |
| `packages/sdk/test/local/workflow-intake-turn.test.js` & `workflow-intake-quiet.test.js` | Workflow intake `runTurnV5` paths with mocked `turnStart` and `completeTurnWriteback`. |
| `packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js` & `orchestration-composition-rebuild.test.js` | Foreign cancelled commit and orchestration rebuild tests mocking `turnStart` and `completeTurnWriteback`. |
| `packages/sdk/test/local/turn-control-orchestration-live.test.js` | Scripted-model and PG16 orchestration turn-control tests (7 tests, including the 2-arg `turnStart` wrapper; Test 1 requires a live LLM provider token). |

---

## Exact Commands

### Build, Lint, and Privacy Gate

```bash
npm run build
npm run lint
node scripts/check-repository-privacy.mjs
```

### SDK Unit Suite

```bash
npm run test:unit --workspace=pilotswarm-sdk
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
  test/local/cms-turn-metrics.integration.test.js \
  test/local/lost-lock-shell-cancel.test.js \
  test/local/workflow-intake-turn.test.js \
  test/local/workflow-intake-quiet.test.js \
  test/local/workflow-memory-loss-foreign-cancelled.test.js \
  test/local/orchestration-composition-rebuild.test.js

# Scripted-model & PG16 tests in turn-control-orchestration-live (excludes Test 1 which requires a live LLM key)
npm exec --workspace=pilotswarm-sdk -- vitest run --config vitest.config.js \
  test/local/turn-control-orchestration-live.test.js \
  -t "late steer|carried|give-up"
```

### Exhaustive TLA+ / TLC Verification

```bash
TLA_TOOLS=/workspace/tasks/workflow-v2-formal-b5124b24-tools
JAVA="$TLA_TOOLS/jdk/bin/java"
JAR="$TLA_TOOLS/tla2tools.jar"

# 1. Exhaustive safety check (FenceEnabled=TRUE, AllowLateStart=FALSE; must PASS)
"$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
  -config docs/formal/TurnControlAttemptFence.cfg docs/formal/TurnControlAttemptFence.tla

# 2. Non-vacuity witness (must exit non-zero with a concrete race-and-recovery trace)
"$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
  -config docs/formal/TurnControlAttemptFence_witness.cfg docs/formal/TurnControlAttemptFence.tla

# 3. Migration 0082 fault proof (FenceEnabled=FALSE; must exit non-zero)
"$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
  -config docs/formal/TurnControlAttemptFence_fault.cfg docs/formal/TurnControlAttemptFence.tla

# 4. Documented residual late-start fault proof (AllowLateStart=TRUE; must exit non-zero)
"$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
  -config docs/formal/TurnControlAttemptFence_late_start_fault.cfg docs/formal/TurnControlAttemptFence.tla
```

---

## Deferred Verification Note

The multi-provider `--all-providers` run (including live HorizonDB) is deferred to the combined batch branch after individual PRs are merged, per owner approval for this issue.
