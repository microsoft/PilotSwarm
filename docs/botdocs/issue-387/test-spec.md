# Test Plan: Issue 387 Multi-Worker Lost Activity Lock Test

**Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c36`. Issue `#387` is a test-only coverage gap with no product fix. Because `#382` is already merged on `origin/main`, the red-first rule for product fixes does not apply.

## Execution Environment

Run from `/workspace/tasks/pilotswarm-issue-387` on `pse-devws4-builder-0` against disposable PostgreSQL 16 on `127.0.0.1:55387`:

```bash
export PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export DATABASE_URL="postgresql://postgres@127.0.0.1:55387/pilotswarm"
export GITHUB_TOKEN="scripted-test-unused"
npm run build
```

## New Test Case

| Id | File | Scenario | Key Assertions |
| --- | --- | --- | --- |
| L1 | `packages/sdk/test/local/turn-control-multi-worker.test.js` | Real lease expiry across two forked workers where attempt A observes cancellation and exits before attempt B finishes | Worker 1 logs `turn.control.cancel-observed` and `turn.control.activity-end` while worker 2 is held. Store stays at `v1`, worker 1 keeps a dirty sentinel, and CMS holds `session.snapshot_unpublished` (`workerNodeId: "kill-l1-a"`, `reason: "cancelled"`, `modelMemoryCommitted: false`, `baseVersion: 1`). After release, `session.wait()` returns worker 2's answer and store commits `v2` with worker 2's result in `.ps-turn-commit.json`. Turn 3 sees worker 2's answer without worker 1's partial marker. |

### Regression Sensitivity Against `#382`

Without `#382`'s cancelled-commit skip in `runTurnCommit()`, attempt A commits `{ type: "cancelled" }` at `v2` after `SIGCONT`. Because `#382`'s `foreign_cancelled_winner` check still lets B return its own answer, `session.wait()` still returns `answer-from-B`. The regression fails the pre-release `v1` check, the dirty sentinel check, `session.snapshot_unpublished`, `commitFile.result.type === "completed"`, and turn-3 history.

## Targeted Test Commands

| Suite | Purpose | Command |
| --- | --- | --- |
| Multi-worker stale-worker and lost-lock suite | Runs both existing stale-worker tests and the new `L1` lost-lock test | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-multi-worker.test.js` |
| Activity-level `#382` suite | Confirms existing `#382` activity tests remain green | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-run-turn.test.js` |
| Privacy and lint checks | Ensures no internal hostnames, secrets, or lint errors enter the repo | `npm run lint && node scripts/check-repository-privacy.mjs` |

## Out of Scope

| Area | Reason |
| --- | --- |
| Full local suite, `--all-providers`, HorizonDB, and browser suites | Excluded by the targeted-test scope for this issue |
| Existing `workspace-moves.test.js` edits | Issue `#387` reuses barrier patterns rather than modifying workspace-move assertions |
| `TurnCut` TLA+ model re-run | No product code or formal specification changes |

## Source References

| Item | Reference |
| --- | --- |
| Multi-worker test file | `packages/sdk/test/local/turn-control-multi-worker.test.js:1-149` at `f7e250c36` |
| Activity-level lost-lock tests | `packages/sdk/test/local/turn-control-run-turn.test.js:880-1179` at `f7e250c36` |
| Cancelled-commit skip under test | `packages/sdk/src/session-lifecycle.ts:433-453` at `f7e250c36` |
