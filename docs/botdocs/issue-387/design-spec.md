# Design: Multi-Worker Lost Activity Lock Test with Real Lease Expiry

**Status:** Proposed for implementation. **Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`v0.8.24` + `#480`). **Issue:** [#387](https://github.com/microsoft/PilotSwarm/issues/387).

PR `#382` prevents a turn whose Duroxide activity lock expires from committing its cancelled attempt and dropping the user's prompt. Existing tests cover that fix only at the activity layer with a mocked cancellation flag and in the `TurnCut` TLA+ model. This change adds a real two-worker, real-lease-expiry test to `packages/sdk/test/local/turn-control-multi-worker.test.js` without modifying product code or existing tests.

## Problem: Before vs After

| Scenario | Before (`f7e250c36`) | After |
| --- | --- | --- |
| Stale worker frozen, worker 2 finishes before worker 1 resumes | Covered by the first two stale-worker tests in `turn-control-multi-worker.test.js` | Unchanged; existing tests stay untouched |
| Activity lock lost with mocked `isCancelled()` and real snapshot store | Covered by `turn-control-run-turn.test.js` | Unchanged |
| Real two-worker lease expiry where attempt A observes cancellation and exits before attempt B finishes | Not tested end-to-end with real forked workers and real Duroxide lease expiry | Covered by a new appended test in `turn-control-multi-worker.test.js` |

## Glossary

| Term | Meaning |
| --- | --- |
| Attempt A | The first `runTurn` activity execution on worker 1 that starts turn 2 and freezes under `SIGSTOP` |
| Attempt B | The second `runTurn` activity execution for the same `turnKey`, delivered by Duroxide to worker 2 after lease expiry |
| Lease expiry | Real expiration of Duroxide's activity and session locks in PostgreSQL while worker 1 stops renewing locks |
| Cancel poll | The 2 s timer in `session-proxy.ts` that calls `activityCtx.isCancelled()`, logs `turn.control.cancel-observed`, marks the session cut, and aborts the turn |
| Shared snapshot store | One `FilesystemSessionStore` directory shared across separate per-worker `session-state` directories in `kill-harness.js` |
| Hold barrier | A `deferred()` promise in the in-process scripted model that pauses attempt B before it returns its answer |

## Current Behavior Anchors

| Fact | Anchor (base commit `f7e250c36`) |
| --- | --- |
| Existing stale-worker tests let worker B finish before resuming worker A | `packages/sdk/test/local/turn-control-multi-worker.test.js:56-148` |
| Activity-level lost-lock tests use a fake `cancelled` callback, not real lease expiry | `packages/sdk/test/local/turn-control-run-turn.test.js:880-1020` |
| Workspace-move tests drive `stop()` and `gracefulShutdown()`, not live lease expiry | `packages/sdk/test/local/workspace-moves.test.js:140-310` |
| Cancel poll checks `activityCtx.isCancelled()`, logs `turn.control.cancel-observed`, and aborts | `packages/sdk/src/session-proxy.ts:4852-4860` |
| `lockCut()` returns `{ type: "cancelled" }` before CMS writeback | `packages/sdk/src/session-proxy.ts:2206-2214,5925-5928` |
| `runTurnCommit()` skips committing a cancelled result and leaves the sentinel dirty | `packages/sdk/src/session-lifecycle.ts:433-453` |
| Unpublished cancelled attempt records `session.snapshot_unpublished` with `reason: "cancelled"` | `packages/sdk/src/session-proxy.ts:6155-6195` |
| Activity `finally` emits `turn.control.activity-end` when turn control is active | `packages/sdk/src/session-proxy.ts:6314-6316` |
| Forked workers run built `dist/index.js` with `PILOTSWARM_WORKER_LOCK_TIMEOUT_MS=2000` | `packages/sdk/test/helpers/kill-harness.js:35,51-71`, `packages/sdk/test/helpers/worker-process.js:9` |

## Chosen Design

Append a new `describe` block to `packages/sdk/test/local/turn-control-multi-worker.test.js`. The new test reuses `forkedDeployment()`, `deferred()`, `until()`, `killStoreDir()`, and `FilesystemSessionStore` from the existing harness.

```svg
<svg viewBox="0 0 760 270" xmlns="http://www.w3.org/2000/svg" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">
  <rect width="760" height="270" rx="8" fill="#0d1117" stroke="#30363d"/>
  <text x="20" y="26" fill="#e6edf3" font-weight="bold">Lost Activity Lock Race (Real Workers + Real Lease Expiry)</text>
  <rect x="20" y="44" width="210" height="36" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="32" y="66" fill="#79c0ff">1. Turn 1 on W1 -&gt; v1 saved</text>
  <rect x="255" y="44" width="235" height="36" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="267" y="66" fill="#ffa657">2. Turn 2 (A) step 0 bash, SIGSTOP</text>
  <rect x="515" y="44" width="225" height="36" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="527" y="66" fill="#56d364">3. Lease expires -&gt; W2 gets B</text>

  <rect x="20" y="108" width="210" height="44" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="32" y="127" fill="#56d364">4. Hold B at bRelease</text>
  <text x="32" y="143" fill="#8b949e">B cannot finish or commit</text>

  <rect x="255" y="108" width="235" height="44" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="267" y="127" fill="#ffa657">5. SIGCONT W1 while B held</text>
  <text x="267" y="143" fill="#8b949e">cancel-observed + activity-end</text>

  <rect x="515" y="108" width="225" height="44" rx="6" fill="#161b22" stroke="#f85149"/>
  <text x="527" y="127" fill="#f85149">6. Assert while B held</text>
  <text x="527" y="143" fill="#8b949e">store=v1, unpublished=cancelled</text>

  <rect x="20" y="182" width="340" height="58" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="32" y="203" fill="#56d364">7. Release bRelease -&gt; B finishes</text>
  <text x="32" y="220" fill="#e6edf3">session.wait() == answer-from-B</text>
  <text x="32" y="234" fill="#8b949e">store=v2, .ps-turn-commit.json == B</text>

  <rect x="385" y="182" width="355" height="58" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="397" y="203" fill="#79c0ff">8. Turn 3 proves durable history</text>
  <text x="397" y="220" fill="#e6edf3">history contains answer-from-B</text>
  <text x="397" y="234" fill="#8b949e">no a-partial-marker, no answer-from-A</text>
</svg>
```

The test runs a three-turn sequence against one session with two forked workers and one shared filesystem snapshot store:

1. Worker 1 (`a`) completes turn 1 and commits snapshot version `1`.
2. Worker 1 starts turn 2 (attempt A) and runs a step-0 `bash` tool call (`echo a-partial-marker`). That call mutates worker 1's local session directory, and attempt A then blocks on step 1.
3. The test freezes worker 1 with `SIGSTOP`, stopping its Duroxide lock renewals so the real activity and session locks expire.
4. Worker 2 (`b`) starts, receives attempt B of turn 2 after lease expiry, enters step 0 in the scripted model, and blocks on `bRelease`.
5. While worker 2 remains blocked on `bRelease`, the test resumes worker 1 with `SIGCONT`.
6. The test asserts that worker 1 logs `turn.control.cancel-observed` and `turn.control.activity-end` before worker 2 is released.
7. While worker 2 stays blocked, the test asserts the store remains at version `1` and worker 1 keeps a dirty sentinel. It also asserts CMS holds `session.snapshot_unpublished` with `reason: "cancelled"` and `modelMemoryCommitted: false` from worker 1.
8. The test resolves `bRelease` and asserts `session.wait()` returns worker 2's answer with store version `2`. It also asserts `.ps-turn-commit.json` holds worker 2's completed result, and turn 3 sees worker 2's answer without worker 1's partial marker.

### Why Turn 1 Baseline and Step-0 Mutation Matter

Running turn 1 first places a real committed snapshot (`v1`) in the shared store. Worker 2 has a cold local disk, so attempt B must hydrate `v1` from the shared store before running turn 2. Attempt A runs one fast `bash` tool call at step 0 so worker 1's local `events.jsonl` holds real A-only partial work. That proves attempt A's local writes never reach the shared store or turn 3's history.

## Rejected Alternatives

| Alternative | Why rejected |
| --- | --- |
| Add a new standalone test file in `packages/sdk/test/local/` | New local files default into HorizonDB runs unless added to `scripts/provider-test-coverage.json`; appending to `turn-control-multi-worker.test.js` keeps all stale-worker lease-expiry tests together with zero config edits |
| Use in-process workers from `workspace-moves.test.js` | `SIGSTOP` on a forked worker freezes Duroxide's Rust renewal thread without freezing the test harness or worker 2; in-process workers share one OS process and cannot be individually frozen |
| Edit `kill-harness.js` or `turn-control-harness.mjs` to shorten session lock timeouts | Compatibility rules forbid changing existing test helpers; the existing 420 s test timeout already accommodates the ~35 s real session lock expiry |
| Skip the `bRelease` hold and let B race A freely | If B finishes before A resumes, the test repeats the existing stale-worker ordering and never tests the `#382` race where A exits cancelled first |

## Compatibility and Risks

| Concern | Assessment |
| --- | --- |
| Existing tests and helpers | Zero existing tests, assertions, fixtures, or helpers are edited or deleted; only new imports and an appended `describe` block are added |
| Product code and public surfaces | No product code, SDK export, API, schema, migration, or orchestration version changes |
| Abort completion while A's HTTP call is pending | If Copilot CLI aborts the in-flight HTTP request cleanly on `session.abort()`, attempt A reaches `turn.control.activity-end` without resolving `aNever`; verified live on `pse-devws4` during execution |
| Test runtime | Adds ~45 s for one real Duroxide session-lock expiry cycle, matching the existing tests in `turn-control-multi-worker.test.js` |
| Cleanup on failure | `cleanups` always resolves `aNever` and `bRelease`, resumes worker 1 if stopped, removes the temporary snapshot inspection directory, and stops both workers |

## Source References

| Claim | Reference |
| --- | --- |
| Existing multi-worker stale-worker tests | `packages/sdk/test/local/turn-control-multi-worker.test.js:1-149` at `f7e250c36` |
| Forked deployment and `SIGSTOP`/`SIGCONT` harness | `packages/sdk/test/helpers/turn-control-harness.mjs:83-178` at `f7e250c36` |
| Kill worker process and shared snapshot store | `packages/sdk/test/helpers/kill-harness.js:46-139`, `packages/sdk/test/helpers/worker-process.js:1-69` at `f7e250c36` |
| Activity cancellation poll, `lockCut()`, and `snapshot_unpublished` | `packages/sdk/src/session-proxy.ts:2190-2215,4852-4860,5925-5928,6140-6195,6314-6316` at `f7e250c36` |
| Cancelled-attempt commit skip | `packages/sdk/src/session-lifecycle.ts:433-453` at `f7e250c36` |
| Snapshot hydration and turn-commit file reader | `packages/sdk/src/session-store.ts:720-760,820-865`, `packages/sdk/src/snapshot-protocol.ts:248-256` at `f7e250c36` |
| Provider test coverage inventory | `scripts/provider-test-coverage.json:1-150` at `f7e250c36` |
