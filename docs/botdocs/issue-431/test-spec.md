# Test Plan: Issue 431 Immediate Background Task Cancel on Cut

**Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c3`. All new tests live in a new file `packages/sdk/test/local/lost-lock-shell-cancel.test.js`. No existing test file is edited or deleted.

## Environment Setup and Primary Command

Run from `/workspace/tasks/pilotswarm-issue-431` on `pse-devws4-builder-0` with Node `24.22.1` first on `PATH` and `PG*`/`AZURE_*` unset:

```bash
export PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
npm run build --workspace=pilotswarm-sdk
npm exec --workspace=pilotswarm-sdk -- vitest run test/local/lost-lock-shell-cancel.test.js
```

## New Regression Tests

Each test wires `makeRunTurnHarness` (`runTurnV4`) with a real `ManagedSession` and a fake `CopilotSession` exposing `rpc.tasks`. Shell tests also inject `fakeProcessHost` with a shell in its own process group and a child daemon.

| Id | Scenario | Key assertions | Expected before fix |
| --- | --- | --- | --- |
| T1 | Lock lost mid-turn with a session store while a background shell runs (and when `tasks.cancel` answers `{ cancelled: false }` after `abort()`) | Shell cancelled and its process group killed before `runTurnV4` returns; `runTurnV4` returns `{ type: "cancelled" }`; snapshot store stays at v1; `session.snapshot_unpublished` recorded; `markTurnCut` called | **Fails** on `f7e250c3` (shell stays alive; `tasks.cancel` not called) |
| T2 | Lock lost mid-turn without a session store while a background shell runs | Shell cancelled and its process group killed before `runTurnV4` returns; `runTurnV4` returns `{ type: "cancelled" }` | **Fails** on `f7e250c3` (shell stays alive; `tasks.cancel` not called) |
| T3 | Drain cut (`isDraining() === true`) mid-turn while a background shell runs | Turn rejects with shutdown cut error; `markTurnCut` called; `tasks.cancel` not called; shell and group stay alive for shutdown | Guards the fix (base skips cancel on drain) |
| T4 | Lock lost right after `runTurn()` returns, before `cancelPoll` fires (`lockCut()` path) | Shell cancelled and process group killed before `runTurnV4` returns `{ type: "cancelled" }`; snapshot not published | **Fails** on `f7e250c3` (`lockCut` never cancels tasks) |
| T5 | Hung `rpc.tasks.list()` on a lost-lock cut falls back to pid kill within the 3 s reserve | Under fake timers, `runTurnV4` settles within 20 s as `{ type: "cancelled" }`; `fakeProcessHost` kills the listed shell pid/group; `listedShells()` pruned; zero dangling timers | **Fails** on `f7e250c3` (shell never killed) |
| T6 | Lock lost after snapshot commit (`turnSaved === true`) during `finishTurnControl` | `tasks.cancel` not called; shell stays alive; `markTurnCut` not called; turn returns `{ type: "completed", snapshotVersion: 1 }` | Guards the fix (base does not cancel) |
| T7 | Slow `tasks.cancel` completes before `withRunTurnLock` releases and before `runTurnV4` returns | `withRunTurnLock` callback stays open until deferred `tasks.cancel` resolves; both cancel completion and lock release order verified | **Fails** on `f7e250c3` (`tasks.cancel` never runs) |
| T8 | Cut latched mid-run through `mayStillSend` / `lockCut` while the model run is still live (review r1) | `abort` runs strictly before the first `tasks.list` and `tasks.cancel`; shell and process group dead before `runTurnV4` returns `{ type: "cancelled" }`; snapshot not published | **Fails** on round-1 head `587a83a3` (`tasks.list` ran before `abort`) |

## Existing Tests Covering the Touched Code

| File | Why it covers this change | Run command |
| --- | --- | --- |
| `packages/sdk/test/local/turn-control-run-turn.test.js` | Covers `#382` lost-lock cuts, post-commit lock loss, `markTurnCut`, and `runTurnV4` exits | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-run-turn.test.js` |
| `packages/sdk/test/local/turn-inactivity-watchdog.test.js` | Covers `#478` `endTurnShellsAfterLoss`, `TURN_LOSS_KILL_RESERVE_MS`, and shell teardown | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-inactivity-watchdog.test.js` |
| `packages/sdk/test/local/stop-turn.test.js` | Covers `cancelBackgroundTasks`, `cancelBackgroundTasksWithin`, and abort paths | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/stop-turn.test.js` |
| `packages/sdk/test/local/turn-lifecycle.test.js` | Covers snapshot commit, `session.snapshot_unpublished`, and drain/cut markers | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-lifecycle.test.js` |
| `packages/sdk/test/unit/session-workspace-release.test.mjs` | Covers `SessionManager` shell cancel, lost-runtime kill, and drain sweep | `node --test packages/sdk/test/unit/session-workspace-release.test.mjs` |
| `packages/sdk/test/unit/process-tree.test.mjs` | Covers `killProcessTree`, `killShellProcessScopes`, and `killListedShellsEach` | `node --test packages/sdk/test/unit/process-tree.test.mjs` |
| Build, lint, and privacy check | Verifies TypeScript types, ESLint, and public-repo privacy | `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` |

## Out of Scope

| Area | Reason |
| --- | --- |
| Full test suite, all-providers matrix, and browser E2E | No SQL, migration, orchestration, web, or UI changes; targeted suites cover all touched code |
| Multi-worker live Copilot CLI reproduction | Deterministic `ManagedSession` + `fakeProcessHost` tests exercise the exact cancel and process-group kill paths |
