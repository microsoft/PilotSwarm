# Issue 433 Design Specification: Workflow Memory-Loss Fence for Foreign Cancelled Winners

- **Status:** Proposed
- **Issue:** [microsoft/PilotSwarm#433](https://github.com/microsoft/PilotSwarm/issues/433)
- **Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
- **Pinned Base SHA:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

When a continued Workflow agent visit is decided and its turn ends with `foreign_cancelled_winner`, the memory-loss fence currently skips recording the loss. That skip leaves the next cycle unaware that the visit's conversation did not reach the snapshot store. This design updates the fence to treat `foreign_cancelled_winner` as an unpublished `session_lost` outcome while keeping real same-turnKey adoptions untouched.

## Glossary

| Term | Meaning |
|---|---|
| **Continued Workflow agent session** | One agent session reused across multiple visits of a Workflow agent state. |
| **Memory-loss fence** | The post-commit check in `runTurn` that calls `recordAgentCycleMemoryLost` when a decided visit's snapshot is not published. |
| **Turn commit outcome** | The `TurnCommitOutcome` object returned by `runTurnCommit` describing `published`, `alreadyCommitted`, `unpublishedReason`, and optional `storedResult`. |
| **`foreign_cancelled_winner`** | An `alreadyCommitted: true`, `published: false` outcome when an older worker build committed a cancelled attempt under the same `turnKey`. |
| **Same-turnKey adoption** | An `alreadyCommitted: true`, `published: true` outcome when a racing non-cancelled attempt committed first and this attempt adopts `storedResult`. |
| **Direct prompt** | A Workflow turn carrying a visit's own prompt (`lossVisit.inherited === false`). |
| **Inherited prompt** | A turn carrying a timer or sub-agent wake that inherits the session's active visit (`lossVisit.inherited === true`). |
| **`session_lost`** | The `WorkflowAgentMemoryLossReason` used when a worker or Copilot session loss prevents saving a decided visit's conversation. |

## Problem Before vs After

During a mixed-build rolling upgrade, an older worker build can lose its activity lock outside a drain. It then commits a cancelled attempt under the turn's `turnKey`. A newer worker build running the retry of that same turn detects the older cancelled commit and returns `foreign_cancelled_winner`. Because the new build returns its own non-cancelled result, the orchestration completes the turn with no further retry.

| Behavior | Before Fix (`origin/main`) | After Fix |
|---|---|---|
| `foreign_cancelled_winner` after this attempt decided visit | Fence skips because `committed.alreadyCommitted` is `true`. Zero loss recorded. | Fence records one `session_lost` event for the visit. |
| `foreign_cancelled_winner` after racing cancelled attempt decided visit | Fence skips because `alreadyCommitted` is `true` and `visitDecidedThisTurn` is `false`. | Fence checks store state (best-effort) and records one `session_lost` event. |
| Same-turnKey adoption of a real winner | Fence skips (`published: true`). Winner's result is adopted. | Unchanged. Zero loss recorded; winner's result is adopted. |
| Undecided visit hitting `foreign_cancelled_winner` | Fence skips. `snapshot_unpublished` still emitted. | Unchanged. Zero loss recorded; `snapshot_unpublished` still emitted. |
| Ordinary `cancelled` attempt on direct prompt | Fence skips so the retry records `session_lost` at admission. | Unchanged. |

## Current Behavior and Race Flow

The diagram below traces how a mixed-build lock loss causes `runTurnCommit` to return `foreign_cancelled_winner` and where the fence skips it today.

<svg viewBox="0 0 820 270" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Foreign cancelled winner race flow">
  <rect width="820" height="270" rx="8" fill="#0d1117" stroke="#30363d"/>
  <text x="20" y="28" fill="#e6edf3" font-family="monospace" font-size="14" font-weight="bold">Mixed-Build Lock Loss Leading to foreign_cancelled_winner</text>
  <rect x="20" y="48" width="235" height="84" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="32" y="70" fill="#ffa657" font-family="monospace" font-size="12" font-weight="bold">1. Older Build (Worker A)</text>
  <text x="32" y="90" fill="#e6edf3" font-family="monospace" font-size="11">Runs turnKey k2, loses lock.</text>
  <text x="32" y="108" fill="#e6edf3" font-family="monospace" font-size="11">Commits cancelled result at v2.</text>
  <text x="32" y="124" fill="#8b949e" font-family="monospace" font-size="10">Store now holds cancelled state.</text>
  <line x1="255" y1="90" x2="290" y2="90" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="290,85 300,90 290,95" fill="#79c0ff"/>
  <rect x="300" y="48" width="235" height="84" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="312" y="70" fill="#79c0ff" font-family="monospace" font-size="12" font-weight="bold">2. Newer Build (Worker B)</text>
  <text x="312" y="90" fill="#e6edf3" font-family="monospace" font-size="11">Runs retry of turnKey k2.</text>
  <text x="312" y="108" fill="#e6edf3" font-family="monospace" font-size="11">Visit decided; body completes.</text>
  <text x="312" y="124" fill="#8b949e" font-family="monospace" font-size="10">CAS sees k2 already committed.</text>
  <line x1="535" y1="90" x2="570" y2="90" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="570,85 580,90 570,95" fill="#79c0ff"/>
  <rect x="580" y="48" width="220" height="84" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="592" y="70" fill="#56d364" font-family="monospace" font-size="12" font-weight="bold">3. Commit &amp; Fence</text>
  <text x="592" y="90" fill="#e6edf3" font-family="monospace" font-size="11">alreadyCommitted = true</text>
  <text x="592" y="108" fill="#e6edf3" font-family="monospace" font-size="11">published = false</text>
  <text x="592" y="124" fill="#ffa657" font-family="monospace" font-size="10">reason: foreign_cancelled_winner</text>
  <rect x="20" y="156" width="380" height="94" rx="6" fill="#161b22" stroke="#f85149"/>
  <text x="32" y="178" fill="#f85149" font-family="monospace" font-size="12" font-weight="bold">Before Fix (Bug)</text>
  <text x="32" y="198" fill="#e6edf3" font-family="monospace" font-size="11">Fence requires !committed.alreadyCommitted.</text>
  <text x="32" y="216" fill="#e6edf3" font-family="monospace" font-size="11">Fence skips; recordAgentCycleMemoryLost</text>
  <text x="32" y="234" fill="#e6edf3" font-family="monospace" font-size="11">never runs. Next cycle assumes memory exists.</text>
  <rect x="420" y="156" width="380" height="94" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="432" y="178" fill="#56d364" font-family="monospace" font-size="12" font-weight="bold">After Fix</text>
  <text x="432" y="198" fill="#e6edf3" font-family="monospace" font-size="11">Fence accepts foreign_cancelled_winner.</text>
  <text x="432" y="216" fill="#e6edf3" font-family="monospace" font-size="11">Records session_lost once for the visit.</text>
  <text x="432" y="234" fill="#e6edf3" font-family="monospace" font-size="11">Next cycle prompt warns conversation was lost.</text>
</svg>

## Current Behavior File Anchors

| Component | File and Lines | Current Behavior |
|---|---|---|
| Foreign cancelled commit detection | `packages/sdk/src/session-lifecycle.ts:512-534` | Returns `alreadyCommitted: true`, `published: false`, `unpublishedReason: "foreign_cancelled_winner"`, and omits `storedResult`. |
| Real winner adoption | `packages/sdk/src/session-lifecycle.ts:535-545` | Returns `alreadyCommitted: true`, `published: true`, and sets `storedResult` when the commit file matches `turnKey`. |
| Unpublished event recording | `packages/sdk/src/session-proxy.ts:6148-6196` | Emits `session.snapshot_unpublished` whenever `!committed.published`, including `foreign_cancelled_winner`. |
| Memory-loss fence | `packages/sdk/src/session-proxy.ts:6205-6218` | Checks `!committed.published && !committed.alreadyCommitted`, skipping `foreign_cancelled_winner`. |
| Post-commit return path | `packages/sdk/src/session-proxy.ts:6229-6257` | Skips adoption (no `storedResult`), returns this attempt's result, and skips cursor and carried-steer credit. |
| Store loss recorder | `packages/sdk/src/workflow/store.ts:8020-8038` | Records `workflow.agent_cycle_memory_lost` at most once per visit when `node.state === "completed"` and `node.winner === "agent"`. |

## Chosen Design

Update the memory-loss fence in `packages/sdk/src/session-proxy.ts` with three focused rules:

1. **Allow `foreign_cancelled_winner` through the unpublished check.** Compute `foreignCancelledWinner = committed.unpublishedReason === "foreign_cancelled_winner"` and gate the fence on `!committed.published && (!committed.alreadyCommitted || foreignCancelledWinner)`.
2. **Do not suppress direct prompts on `foreign_cancelled_winner`.** Keep `cancelledAttempt` equal to `committed.unpublishedReason === "cancelled"`. A cancelled attempt retries, so direct prompts defer recording to the retry. A `foreign_cancelled_winner` turn returns its own completed result and never retries, so it must record immediately for both direct and inherited prompts.
3. **Catch racer-decided visits and map to `session_lost`.** If `foreignCancelledWinner` is true and this attempt did not locally set `visitDecidedThisTurn`, `notRunAgainRan`, or `notRunAtAdmission`, perform one best-effort `readNodeStateAfterWriters` read. If the visit state is `"completed"`, record `session_lost`. Map `foreignCancelledWinner` to `"session_lost"` alongside `cancelledAttempt` and `transport_loss`.

### Decision Matrix

| `published` | `alreadyCommitted` | `unpublishedReason` | Visit Decided | Fence Action | Recorded Reason |
|---|---|---|---|---|---|
| `true` | `false` | `undefined` | Yes or No | Skip | None |
| `true` | `true` | `undefined` | Yes or No | Skip (adopt winner) | None |
| `false` | `true` | `foreign_cancelled_winner` | Yes (this attempt, direct or inherited) | Record once | `session_lost` |
| `false` | `true` | `foreign_cancelled_winner` | Yes (racing attempt, store `"completed"`) | Record once | `session_lost` |
| `false` | `true` | `foreign_cancelled_winner` | No (store `"pending"`) | Skip | None |
| `false` | `false` | `cancelled` | Yes, direct prompt | Skip (retry records) | None |
| `false` | `false` | `cancelled` | Yes, inherited prompt | Record once | `session_lost` |
| `false` | `false` | `transport_loss` | Yes | Record once | `session_lost` |
| `false` | `false` | `stopped` | Yes (`!replyLimitHit`) | Record once | `stopped` |
| `false` | `false` | `superseded` | Yes (`!replyLimitHit`) | Record once | `not_committed` |

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Remove `!committed.alreadyCommitted` completely without naming `foreign_cancelled_winner` | Relies implicitly on every other `alreadyCommitted` branch setting `published: true`. Explicitly naming `foreign_cancelled_winner` documents and enforces the exact invariant. |
| Include `foreign_cancelled_winner` in `cancelledAttempt` | Breaks direct prompts because `!(cancelledAttempt && !lossVisit.inherited)` would skip recording, and no retry occurs after `foreign_cancelled_winner`. |
| Add a new `WorkflowAgentMemoryLossReason` value such as `"foreign_cancelled_winner"` | Changes the existing `WorkflowAgentMemoryLossReason` union surface without need. The issue specifies mapping to `"session_lost"`. |
| Rely only on `visitDecidedThisTurn` and skip the best-effort store check on `foreign_cancelled_winner` | Misses the mixed-build race where the older build's cancelled attempt called `complete_workflow_node` while this attempt did not. |

## Compatibility and Risks

| Dimension | Assessment |
|---|---|
| **Public API, SDK, Web, MCP, CLI, Events** | No changes. Uses the existing `WORKFLOW_AGENT_MEMORY_LOST_EVENT` and existing `"session_lost"` reason. |
| **Database and Migrations** | No SQL or stored-procedure changes. |
| **Orchestration Versioning** | No changes to orchestration replay or yielded activities. Change is inside the `runTurn` activity body. |
| **Existing Tests** | Zero existing test files or helpers modified. |
| **Transient Store Failure Risk** | Both `readNodeStateAfterWriters` (for the racer fallback) and `recordAgentCycleMemoryLost` run under `cmsRetryBestEffort`, so a transient DB error never fails a committed turn. |
| **Non-Agent Completion Risk** | If a visit timed out or was cancelled concurrently, `recordAgentCycleMemoryLost` checks `node.winner === "agent"` and returns `{ recorded: false }`. |

## Source References

| Claim | Repository | Location | Pinned SHA |
|---|---|---|---|
| `foreign_cancelled_winner` return shape | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:512-534` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Same-turnKey adoption return shape | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:535-545` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Memory-loss fence guard and reason map | `pilotswarm` | `packages/sdk/src/session-proxy.ts:6197-6218` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `WorkflowAgentMemoryLossReason` union | `pilotswarm` | `packages/sdk/src/workflow/store.ts:908` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| `recordAgentCycleMemoryLost` idempotency and winner guard | `pilotswarm` | `packages/sdk/src/workflow/store.ts:8020-8038` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Existing `foreign_cancelled_winner` test | `pilotswarm` | `packages/sdk/test/local/turn-control-run-turn.test.js:1012-1045` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Existing memory-loss fence tests | `pilotswarm` | `packages/sdk/test/local/workflow-simplified-turn-fence.test.js:319-360` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
