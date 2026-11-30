# RuntimeLoss (rl2) and TurnCut (tc2) correspondence to d0da8fa1

`d0da8fa1b47a6cb9542498cb49e62d9d297312dc` (branch `fix/turn-cut-lost-lock`) is the TurnCut branch with main `c74175cc`
(#377, the idle runtime stop of #331) merged in. Every cited line was checked at this head. The models, case tables and
labels are rl2's and tc2's, unchanged; this file gives their code at this head.

## Merge interactions

The fixes meet each other and main in eight places. None needs a model change.

1. **The commit's skips.** `runTurnCommit` (`session-lifecycle.ts` 403) skips a stopped turn (419-431), then a cancelled
   result (440-452, TurnCut's `SkipCutCommit`), then a transport loss (463-475, RuntimeLoss's `SkipCommitOnLoss`). Each
   skip publishes nothing and leaves the sentinel dirty, so the order only picks the reported reason.
2. **A loss and a cut in one attempt.** A transport loss alone sets no cut mark: neither the transport-loss block
   (`session-proxy.ts` 5756-5766) nor the body's lost-runtime throw (6043-6058) calls `markTurnCut`. A cancel latched
   during the loss marks the session (`latchCancelled` 4823-4827). The transport-loss block drops the warm handle
   through `invalidateWarmSession` (`session-manager.ts` 4769), which does not touch the mark; the body then returns
   `cancelled` (5900), and the commit skips it as a cut. Neither model has both events in one attempt.
3. **The publish blocker.** `_legacyPublishBlocker` (`session-manager.ts` 4236-4239) returns `"dirty_turn"` for a dirty
   sentinel (rl2) and otherwise `"turn_cut"` for a marked session (tc2). It guards `_dehydrateUnlocked` and
   `checkpoint` (the sweep, the drain and the safety checkpoint).
4. **The sweep's cut skip.** The sweep skips a cut session only while its generation drains (`_drainKeepsCut`
   4909-4913, at 2514 and 2521). RuntimeLoss models no cut, so its `Sweep` is unchanged. The live reclaim of a cut
   session is TurnCut's `EvSweep`. Main now sweeps up to eight sessions at once (`sweepOne` 2509, the queue 2585-2588),
   each under its own session lock, so each session's steps are unchanged.
5. **A lost runtime during a drain.** `runBody` (`session-proxy.ts` 6035-6066) tests the drain cut (6039-6042) before
   the lost-runtime throw (6043-6058), so a body that fails while its worker drains is a drain cut, not a transport loss.
6. **Main's decided-visit recovery (issue I1).** A turn whose Workflow visit is decided is not replayed after a lost
   live session or a corrupted transcript; it ends as stopped (`visitDecidedNow`, `notRunAgain` 5674-5682). Both
   checks (5686, 5769) run only when `!lockCut()`, so a cancelled activity drops nothing and returns `cancelled`
   (SF-3). A transport loss is never replayable (5683-5684), so it keeps RuntimeLoss's path. Not modelled;
   `workflow-simplified-turn-fence.test.js` 226.
7. **Main's idle runtime stop (#331).** A pooled client stops after its idle period only when no warm session and no
   lease uses it (`_clientInUse` 2116-2122, checked at 2194). It leaves the pool first (2203-2209), and `_stopClient`
   (2222-2223) marks it stopping, so its runtime's exit is not a loss (`copilot-runtime-monitor.ts` `markStopping`
   199-201). A start that took it just before it left the pool takes a fresh one (`session-manager.ts` 3117-3119). So an
   idle stop never changes the runtime of a client that a session or an attempt uses: neither model's `Die` nor `Start`
   changes. A cut session kept by a drain is warm, so its client is never idle. Not modelled;
   `copilot-runtime-idle-stop.test.mjs` 192, 216 and 246.
8. **Main's shell cleanup (#331).** Every teardown now cancels the session's background shells, not only a workspace
   session's: the dead-warm drop (3885), the sweep's destroy (`_cancelAndDisconnect` 2533, defined at 4168) and the
   invalidation (4769). `shutdown()` (4916) lists each warm session's shells, a kept cut session's too, and kills them
   after its client stops. None of these writes session files or store state, so no modelled variable changes.

Main's other changes in these files (the one-shot title summary's deadline, the background-shell helpers, the idle-stop
setting) are outside the modelled steps.

## RuntimeLoss rows

Mode `"main"` stays bound to `ac86a39e` (`CORRESPONDENCE-f4ef5cd8-rl1.md`); its rows say "as in rl1".

| Model | Code at `d0da8fa1` | Label |
|---|---|---|
| `Head`, `head` | `session-store.ts` `probeSnapshot` 720; `session-manager.ts` `readSnapshotMarker` in the sweep 2526 | Code behavior |
| `Start`: the preamble hydrates (and drops the warm handle) when `sentinel = "dirty"` or `local = "none"` | `session-lifecycle.ts` `runTurnPreamble` 275-374: `localTrusted` 298; an empty store with a dirty or unusable dir starts fresh (319-340); otherwise `resolveFromStore` 234-262 drops the warm session at 239, then hydrates (called at 349 and 373) | Code behavior |
| `Start`: `sentinel' = "dirty"` | `session-proxy.ts` 3174 `writeTurnSentinel` | Code behavior |
| `Start`, `w = "live"` | `session-manager.ts` `_getOrCreateUnlocked` 2732, the warm branch from 3888 | Code behavior |
| `Start`, `w = "dead"`, `DropDeadWarm` | `session-manager.ts` 3876-3887 (the session's shells are cancelled at 3885, interaction 8); `usableWarmSession` 4088-4091 | Code behavior |
| `Start`, `w = "dead"`, **main** | as in rl1 | Code behavior |
| `Start`, `OTHER`, `pooled /\ rt = "dead"` | as in rl1 | Code behavior |
| `Start`, `OTHER`, otherwise: a fresh client and runtime | `session-manager.ts` `ensureClient` 1879 (the lost check 1900) and `ensureClientForKey` 2312 (2314); a retiring client is passed over (3117-3119, interaction 7); `_startClient` 1971-2008 refuses a lost client (1977-1979), claims (1980-1984), and reports a start that failed on an exited runtime as a loss (1992-2000) | Code behavior |
| `Die`: `rt' = "dead"`, `EvictDeadClient` | `copilot-runtime-monitor.ts` 234-253 (`decideDeferred` 221-228); `session-manager.ts` `_onRuntimeLost` 2025-2040, `_evictClient` 2011-2015 | Code behavior |
| `Die`: `warm' = "dead"` | `managed-session.ts` `runtimeLost` 1906, `bindRuntimeWatch` 1901; `session-manager.ts` `_bindRuntimeWatch` 2059, called at 4041 and 4334 | Code behavior |
| `Die` during a turn: `local'` is `local` or `Torn(local)` | as in rl2 | Model simplification |
| `Die` between turns (`AllowIdleLoss`) | as in rl2 | Code behavior |
| `Finish` | as in rl2 | Model simplification |
| `SettleOnExit` (`ExitWatch`) | `managed-session.ts` the exit race 4733-4741; the catch 5110-5126 (and 5171); the outer guard 1782-1805 | Code behavior |
| `SettleByWatchdog` | `managed-session.ts` the inactivity watchdog 4705-4708 (`DEFAULT_TURN_INACTIVITY_TIMEOUT_MS` 795) | Code behavior |
| no `SettleByWatchdog` with `ExitWatch` | as in rl2 | Model simplification (timing assumption) |
| `Postamble`, `res = "ok"` | `session-lifecycle.ts` `runTurnCommit` 403, `commitTurnSnapshot` called at 476 | Code behavior |
| `Postamble`, `res = "loss"`, `DropDeadWarm` | `session-proxy.ts` 5756-5766 (`TRANSPORT_LOSS_DESTROY_DEADLINE_MS` 920); `runBody` 6043-6058 | Code behavior |
| `Postamble`, `res = "loss"`, `SkipCommitOnLoss` | `session-lifecycle.ts` 463-475 (`"transport_loss"`, the typed flag only); `session-proxy.ts` 6117-6165 `session.snapshot_unpublished` (the message 6156-6157) | Code behavior |
| `Postamble`, `res = "loss"`, **main** | as in rl1 | Code behavior |
| `att' = "retry"` after a loss | `orchestration/utils.ts` 298; `orchestration/turn.ts` 128-213 | Code behavior |
| `Move` | `orchestration/turn.ts` `releaseAffinity` | Code behavior |
| `Sweep`: only when no attempt holds the session lock | `session-manager.ts` `sweepIdleSessions` 2493, each session in `sweepOne` 2509: a held lock is skipped (2510), a cut session only while draining (2514, interaction 4); the rest runs under `_withSessionLock(sessionId, "eviction")` 2517 | Code behavior |
| `Sweep`: `warm' = "none"`, `local' = "none"` | 2528-2535 (the workspace release, or the shell cancel and destroy at 2533); every branch below removes the dir (no dir: 2536-2542) | Code behavior |
| `Sweep`, `head = "versioned"` | 2543-2546 (the committed marker) and 2547-2558 (the versioned probe) | Code behavior |
| `Sweep`, `PublishGuard /\ sentinel = "dirty"` | 2559-2565, `_legacyPublishBlocker` 4236-4239 returns `"dirty_turn"` (interaction 3) | Code behavior |
| `Sweep`, otherwise | 2566-2570 `_dehydrateUnlocked(sessionId, "eviction")`; `session-store.ts` `dehydrate` 896, fence 898-907 | Code behavior |
| `LegacyPublish`, `dehydrate` = TRUE, guarded and dirty | `session-manager.ts` `_dehydrateUnlocked` 4241, the guard 4255-4277 (`invalidateWarmSession` 4264, `{ unpublished }` 4276) | Code behavior |
| `LegacyPublish`, `dehydrate` = FALSE, guarded and dirty | `session-manager.ts` `checkpoint` 4810, the guard 4815-4821 | Code behavior |
| `LegacyPublish`, otherwise, `head = "versioned"` | `session-store.ts` 898-907 and 964-971; `blob-store.ts` 252 and 400 | Code behavior |
| `LegacyPublish`, otherwise, no versioned head | `session-manager.ts` the pre-dehydrate checkpoint 4279-4296; `checkpoint` 4822 | Code behavior |
| `Sweep` and `LegacyPublish` are not in `Fairness`; one `LegacyPublish` action; `MaxTries` | as in rl2 | Model simplification |
| `Inv_NoDirtyPublish`, `Inv_StoreNeverTorn`, `Inv_NoDeadWarmReuse`, `Inv_NoDeadClientUse`, `Inv_PromptSettle`, `Inv_LossLeavesSentinelDirty`, `Prop_TurnCommits` | as in rl2 | Rule to evaluate |

## TurnCut rows

Mode `"fix"` is this head. Modes `"head"`, `"main"` and `"old"` keep their tc2 bindings (`f9b958c1`, `ac86a39e`,
v0.6.0 to 0.8.15).

| Model | Code at `d0da8fa1` | Label |
|---|---|---|
| `A1Cancel` | `worker.ts` 1494 `runtime.shutdown(drainBudgetMs)` (the spawn-host client stops before it, 1363-1367) | Code behavior; not fair |
| `term => lc /\ ~drain` | the `destroySession` activity, `session-proxy.ts` 6564 | Model simplification |
| `A1Latch`: `localA' = "cut"` | as in tc2 | Model simplification |
| `A1Latch`, `MarkCut` | `session-proxy.ts` `latchCancelled` 4823-4827 (the mark at 4826, `session-manager.ts` `markTurnCut` 4888-4890); its callers `lockCut` 4831-4838 and the cancel poll 4839-4841; the sends and recoveries that read `lockCut` 5594, 5606, 5612, 5686, 5688, 5769, 5776 | Code behavior |
| `A1Latch`, `MarkCut`, a drain | `session-proxy.ts` `throwIfDrainCut` 2023-2028; `runBody` 6039-6042 | Code behavior |
| `A1Latch`, `MarkCut`, **main** and **old** | as in tc2 | Code behavior |
| a cancel latched after the commit published marks nothing and clears a mark | `session-proxy.ts` 6110-6116 (`turnSaved` 6114, the clear 6115, SF-1) | Not modelled; `turn-control-run-turn.test.js` 1004 |
| a cancelled activity starts no run and sends nothing | `session-proxy.ts` 5606-5609 (before the send), 5612 `mayStillSend` (`managed-session.ts` 1746-1752 steers, 4779 the corrective prompt, 4886 the initial send), 5688 and 5776 (SF-3, SF-4) | Not modelled; `turn-control-run-turn.test.js` 943, `turn-control-live.test.js` 635-668 |
| `Locked` | `session-proxy.ts` 2431 `withRunTurnLock` (`session-manager.ts` 2470) | Code behavior |
| `A1Return`, `SkipCutCommit`, a lost lock or a terminal cancel | `session-proxy.ts` 5900 the body returns `{ type: "cancelled" }`; 6109 `runTurnCommit`; `session-lifecycle.ts` 440-452 (`isCancelledResult` 158); `session-proxy.ts` 6117-6165, the `cancelled` message 6150-6155 | Code behavior |
| `A1Return`, `SkipCutCommit`, a drain | `session-proxy.ts` 6108 `throwIfDrainCut("before the snapshot commit")` | Code behavior |
| `A1Return`, **main** and **old** | as in tc2 | Code behavior |
| `A1Return`, `storeVer # 0` | `session-lifecycle.ts` `commitTurnSnapshot` 481- | Code behavior |
| `SdBegin` | `worker.ts` 1448 `beginDrain` (`session-manager.ts` 4868-4870); `isDraining` 4876-4878 | Code behavior |
| `SdRelease` | `worker.ts` 1516; `session-manager.ts` `releaseIdleWorkspaces` 4710, the filter 4718 (`_drainKeepsCut` 4909-4913) | Code behavior |
| `SdSweep` | `worker.ts` 1536; `session-manager.ts` 2514 and 2521; the release or destroy 2528-2535; the dir 2536-2578 | Code behavior |
| `SweepSkips`, **head** and **main** | as in tc2 | Code behavior |
| `EvSweep` | `worker.ts` 1323 (the clock, 1320); `_drainKeepsCut` is false on a live worker | Code behavior |
| `Blocked` | `session-manager.ts` `_legacyPublishBlocker` 4236-4239 (`readTurnSentinel`, `snapshot-protocol.ts` 217; `isTurnCut` 4901-4903) | Code behavior |
| `ReclaimA` | `session-manager.ts` 2543-2546 (marker), 2547-2558 (versioned), 2559-2565 (`_legacyPublishBlocker`), 2566-2570 `_dehydrateUnlocked`; `clearTurnCut` 2539 (no dir) and 2577 | Code behavior |
| `ReclaimA`'s publish rule outside the sweep | `session-manager.ts` `_dehydrateUnlocked` 4255-4277; `checkpoint` 4815-4821 | Not modelled apart from the sweep; `session-workspace-release.test.mjs` 227-228 and 242-243 |
| `markerA = ~first` | `snapshot-protocol.ts` `writeTurnSentinel` 226 | Code behavior |
| `sentA = "dirty"` with `lc` | as in tc2 | Code behavior |
| `Destroy` | `session-proxy.ts` 6564-6589; `session-manager.ts` `destroySession` 4723-4741, `clearTurnCut` 4739 | Code behavior |
| `Destroy`, **head** | as in tc2 | Code behavior |
| `A2Fail` | `session-proxy.ts` 2491 `runTurnPreamble` throws before 2492 `clearTurnCut` | Code behavior |
| `A2Fail`, `ProbeClears`, **head** | as in tc2 | Code behavior |
| `A2Start` on A | `session-proxy.ts` 2492 (lifecycle) and 2469 (without it) | Code behavior |
| `A2Start`: resolve from the store | `session-lifecycle.ts` `runTurnPreamble` 275- (the sentinel 277); `resolveFromStore` 234, called at 349 and 373 | Code behavior |
| `A2Start`, `storeKey = "cancelled"`, `RecoverNoAdopt` | `session-lifecycle.ts` `recoverAlreadyCommitted` 199-231 (206-216) | Code behavior |
| `A2Start`, `storeKey = "cancelled"`, **main** and **old** | as in tc2 (`orchestration/turn.ts` 1609-1611) | Code behavior |
| `A2Commit`, `lc`, `storeVer = base2` | `session-lifecycle.ts` `commitTurnSnapshot` 481-, the CAS 493 | Code behavior |
| `A2Commit`, `~lc` | as in tc2 | Model simplification |
| `A2Commit`, `storeVer # base2`, `CommitNoAdopt` | `session-lifecycle.ts` 512-533 `foreign_cancelled_winner` (SF-2); `session-proxy.ts` 6110-6116 (counted as saved), 6158-6161 (the message), 6217-6221 (`noCarriedCredit`; `finishTurnControl` 2327) | Code behavior |
| `A2Commit`, **head**, **main** and **old** | as in tc2 | Code behavior |
| one retry; no worker restart | as in tc2 (`worker.ts` 774, `session-manager.ts` `startGeneration` 4856-4860) | Model simplification |
| `Inv_NoCancelledCommit`, `Inv_TurnNotDropped`, `Inv_NoAbortedHandOff`, `Inv_ShutdownKeepsCut`, `Inv_DrainKeepsCut`, `Inv_NoCutPublish`, `Prop_TurnRuns`, `Prop_LiveRelease`, `Prop_EndReclaims` | as in tc2 | Rule to evaluate |

#364's shutdown cut (`session-proxy.ts` 5638-5643) is not modelled, as in tc2.

## Bounds and what is not covered

The bounds and case tables are rl2's and tc2's, unchanged. Not modelled: everything listed in both files; an attempt
that both loses its runtime and is cut (interaction 2); main's decided-visit recovery (interaction 6); the idle stop
and the shell cleanup (interactions 7 and 8). A pooled client shared by sessions of both kinds is covered by test only.

## Test evidence at `d0da8fa1`

- `packages/sdk/test/local/turn-lifecycle.test.js`: issue 329, not committed (556); review S1 (592); review M1 (610;
  `dehydrate` and `checkpoint` refuse a dirty dir, 691); issue 329, the retry hydrates (711); SF-2 `foreign_cancelled_winner` (508).
- `packages/sdk/test/local/turn-control-run-turn.test.js`: the cut attempt commits nothing and its retry runs (862);
  SF-3 (943); SF-2 (969); SF-1 (1004); MF-2 (1032).
- `packages/sdk/test/local/turn-control-live.test.js` 635-668 (SF-3).
- `packages/sdk/test/local/workflow-simplified-turn-fence.test.js` 226: a cancelled turn whose visit was decided while
  it ran drops nothing and returns `cancelled` (interaction 6).
- `packages/sdk/test/unit/session-workspace-release.test.mjs`: `checkpoint` and `dehydrate` refuse a dirty turn
  (227-228) and a cut turn (242-243); a draining worker neither releases nor sweeps a cut session (182); MF-1, MF-2, SF-1.
- `packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs`: the idle stop, leases and a key move (192, 216, 246;
  interaction 7).
- `packages/sdk/test/local/runtime-loss.test.js`: the real runtime killed mid-turn.
