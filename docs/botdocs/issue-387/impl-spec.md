# Implementation Plan: Issue 387 Multi-Worker Lost Activity Lock Test

**Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c36`. **Branch:** `waldemort/issue-387-test-a-lost-activity-lock-with-two-real`. This is a test-only change. All code edits live in one file: `packages/sdk/test/local/turn-control-multi-worker.test.js`. No product code, helper, orchestration, schema, or coverage config changes.

## Step Order

| Step | File | Change |
| --- | --- | --- |
| 1 | `docs/botdocs/issue-387/*.md` | Commit `design-spec.md`, `impl-spec.md`, and `test-spec.md` after zero-finding style lint |
| 2 | `packages/sdk/test/local/turn-control-multi-worker.test.js` | Add static imports for `node:fs`, `node:os`, `node:path`, `readTurnCommitFile`, and `readTurnSentinel` |
| 3 | `packages/sdk/test/local/turn-control-multi-worker.test.js` | Append a new `describe.skipIf(!TURN_CONTROL_ORCHESTRATION)` block with the real lease-expiry lost-lock test |
| 4 | — | Build the workspace and run the targeted tests against disposable PostgreSQL 16 on `pse-devws4` |
| 5 | — | Verify privacy check, diff cleanliness, and commit on the issue branch |

## Step 2 — Additional Imports

Add four additive import lines below the existing imports at the top of `packages/sdk/test/local/turn-control-multi-worker.test.js`:

```js
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readTurnCommitFile, readTurnSentinel } from "../../src/snapshot-protocol.ts";
```

No existing import line is edited or removed.

## Step 3 — Appended Multi-Worker Lost-Lock Test

Append one `describe.skipIf(!TURN_CONTROL_ORCHESTRATION)` block after the closing `});` of the existing suite in `packages/sdk/test/local/turn-control-multi-worker.test.js`.

### Helper Inside the Appended Block

Add one local helper `readCommittedTurn(env, sessionId)` that hydrates the shared snapshot store into a fresh temporary directory registered on `cleanups` and returns `{ version, commitFile }`:

```js
async function readCommittedTurn(env, sessionId) {
    const inspectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lost-lock-inspect-"));
    cleanups.push(async () => { fs.rmSync(inspectDir, { recursive: true, force: true }); });
    const store = new FilesystemSessionStore(killStoreDir(env), inspectDir);
    const hydrated = await store.hydrateSnapshot(sessionId);
    return {
        version: hydrated.version,
        commitFile: readTurnCommitFile(path.join(inspectDir, sessionId)),
    };
}
```

### Barriers and Scripted Model Flow

| Phase | Trigger | Responder Action |
| --- | --- | --- |
| Turn 1 baseline | `lastUserText` contains `L1-T1` | Return `{ content: "answer:L1-T1" }` |
| Turn 2 attempt A, step 0 | `lastUserText` contains `L1-T2`, `step === 0`, first call | Return a `bash` tool call running `echo a-partial-marker` |
| Turn 2 attempt A, step 1 | `lastUserText` contains `L1-T2`, `step === 1` | Resolve `aHeld`, await `aNever.promise`, then return `{ content: "answer-from-A:L1-T2" }` |
| Turn 2 attempt B, step 0 | `lastUserText` contains `L1-T2`, `step === 0`, second call | Set `bEntered = true`, resolve `bStarted`, await `bRelease.promise`, then return `{ content: "answer-from-B:L1-T2" }` |
| Turn 3 history check | `lastUserText` contains `L1-T3` | Return `{ content: "answer:L1-T3" }` |

### Ordered Test Assertions

1. Fork worker 1 (`a`) with `faultInject: "turn.control.cancel-observed:log,turn.control.activity-end:log"`.
2. Run turn 1 via `session.sendAndWait(...)` and assert `store.probeSnapshot(sessionId)?.version === 1`.
3. Send turn 2, wait for `aHeld.promise`, record worker 1's current `activity-end` log count, and freeze worker 1 with `d.pause(a)`.
4. Fork worker 2 (`b`) with `faultInject: "turn.control.activity-end:log"` and wait until `bEntered` becomes `true` (proving real lease expiry delivered attempt B to worker 2).
5. Resume worker 1 with `d.resume(a)` while worker 2 remains blocked on `bRelease.promise`.
6. Wait for worker 1 to log `[fault-injection] hit point=turn.control.cancel-observed` and a new `hit point=turn.control.activity-end` line.
7. Before resolving `bRelease`, assert:
   - `bFinished` is still `false` (worker 2 did not finish before worker 1 observed cancellation and exited).
   - `store.probeSnapshot(sessionId)?.version === 1` (attempt A committed nothing).
   - `readTurnSentinel(path.join(a.stateDir, sessionId)) !== null` (attempt A left its local turn sentinel dirty).
   - CMS events include `session.snapshot_unpublished` with `workerNodeId: "kill-l1-a"`, `reason: "cancelled"`, `modelMemoryCommitted: false`, and `baseVersion: 1`.
   - CMS has no `assistant.message` containing `"answer-from-A:L1-T2"` or `"answer-from-B:L1-T2"`.
8. Resolve `bRelease.resolve()`, wait for `session.wait(REPLY_TIMEOUT)`, and assert the answer equals `"answer-from-B:L1-T2"`.
9. Assert `store.probeSnapshot(sessionId)?.version === 2`, `turn2Step0Calls === 2`, and `readCommittedTurn()` shows `version === 2`, `commitFile.result.type === "completed"`, and `commitFile.result.content === "answer-from-B:L1-T2"`.
10. Send turn 3 via `session.sendAndWait(...)`, assert the committed version is `3`, and assert turn 3's model request contains `"answer-from-B:L1-T2"` and excludes both `"a-partial-marker"` and `"answer-from-A:L1-T2"`.

## Step 4 — Verification Commands

Run on the `pse-devws4` worktree with Node `24.22.1` first on `PATH`, `PG*` and `AZURE_*` unset, and disposable PostgreSQL 16 on `127.0.0.1:55387`. Exact commands are listed in `test-spec.md`.

## Source References

| Item | Reference |
| --- | --- |
| Target test file | `packages/sdk/test/local/turn-control-multi-worker.test.js:1-149` at `f7e250c36` |
| Turn-commit file helper | `packages/sdk/src/snapshot-protocol.ts:248-256` at `f7e250c36` |
| Snapshot store probe and hydrate | `packages/sdk/src/session-store.ts:720-760,820-865` at `f7e250c36` |
| Fault injection log format | `packages/sdk/src/fault-injection.ts:43-50` at `f7e250c36` |
