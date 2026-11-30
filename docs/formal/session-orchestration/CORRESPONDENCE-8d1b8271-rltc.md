# RuntimeLoss (rl2) and TurnCut (tc2) correspondence to 8d1b8271

`8d1b8271f2e6e54683b26113ac9d7202ae48c255` (branch `fix/turn-cut-lost-lock`) is the TurnCut branch with #376 and
main `87cec2fb` (0.8.21) merged in. Every cited line was checked at this head. The models, case tables and labels are
rl2's and tc2's, unchanged; this file gives their code at this head.

## Merge interactions

The fixes meet each other and main in six places. None needs a model change.

1. **The commit's skips.** `runTurnCommit` (`session-lifecycle.ts` 403) skips a stopped turn (419-431), then a cancelled
   result (440-452, TurnCut's `SkipCutCommit`), then a transport loss (463-475, RuntimeLoss's `SkipCommitOnLoss`). Each
   skip publishes nothing and leaves the sentinel dirty, so the order only picks the reported reason.
2. **A loss and a cut in one attempt.** A transport loss alone sets no cut mark: neither the transport-loss block
   (`session-proxy.ts` 5754-5764) nor the body's lost-runtime throw (6041-6056) calls `markTurnCut`. A cancel latched
   during the loss marks the session (`latchCancelled` 4821-4825). The transport-loss block drops the warm handle
   through `invalidateWarmSession` (`session-manager.ts` 4430), which does not touch the mark; the body then returns
   `cancelled` (5898), and the commit skips it as a cut. Neither model has both events in one attempt.
3. **The publish blocker.** `_legacyPublishBlocker` (`session-manager.ts` 3913-3916) returns `"dirty_turn"` for a dirty
   sentinel (rl2) and otherwise `"turn_cut"` for a marked session (tc2). Main retired the dehydrate and checkpoint
   activities, so the blocker now guards only `_dehydrateUnlocked` and `checkpoint` (the sweep, the drain and the
   safety checkpoint).
4. **The sweep's cut skip.** The sweep skips a cut session only while its generation drains (`_drainKeepsCut`
   4573-4577, at 2257 and 2264). RuntimeLoss models no cut, so its `Sweep` is unchanged. The live reclaim of a cut
   session is TurnCut's `EvSweep`.
5. **A lost runtime during a drain.** `runBody` (`session-proxy.ts` 6033-6064) tests the drain cut (6037-6040) before
   the lost-runtime throw (6041-6056), so a body that fails while its worker drains is a drain cut, not a transport loss.
6. **Main's decided-visit recovery (issue I1).** A turn whose Workflow visit is decided is not replayed after a lost
   live session or a corrupted transcript; it ends as stopped (`visitDecidedNow`, `notRunAgain` 5672-5680). Both
   checks (5684, 5767) run only when `!lockCut()`, so a cancelled activity drops nothing and returns `cancelled`
   (SF-3). A transport loss is never replayable (5681-5682), so it keeps RuntimeLoss's path. Not modelled;
   `workflow-simplified-turn-fence.test.js` 226.

Main's other changes in these files (turn-event batching, the bounded drop of an unsettled run, the workflow visit
fences, the retired-orchestration sentinels) are outside the modelled steps.

## RuntimeLoss rows

Mode `"main"` stays bound to `ac86a39e` (`CORRESPONDENCE-f4ef5cd8-rl1.md`); its rows say "as in rl1".

| Model | Code at `8d1b8271` | Label |
|---|---|---|
| `Head`, `head` | `session-store.ts` `probeSnapshot` 720; `session-manager.ts` `readSnapshotMarker` in the sweep 2269 | Code behavior |
| `Start`: the preamble hydrates (and drops the warm handle) when `sentinel = "dirty"` or `local = "none"` | `session-lifecycle.ts` `runTurnPreamble` 275-374: `localTrusted` 298; an empty store with a dirty or unusable dir starts fresh (319-340); otherwise `resolveFromStore` 234-262 drops the warm session at 239, then hydrates (called at 349 and 373) | Code behavior |
| `Start`: `sentinel' = "dirty"` | `session-proxy.ts` 3172 `writeTurnSentinel` | Code behavior |
| `Start`, `w = "live"` | `session-manager.ts` `_getOrCreateUnlocked` 2470, the warm branch from 3621 | Code behavior |
| `Start`, `w = "dead"`, `DropDeadWarm` | `session-manager.ts` 3609-3620 (the workspace shells are cancelled at 3618); `usableWarmSession` 3817-3820 | Code behavior |
| `Start`, `w = "dead"`, **main** | as in rl1 | Code behavior |
| `Start`, `OTHER`, `pooled /\ rt = "dead"` | as in rl1 | Code behavior |
| `Start`, `OTHER`, otherwise: a fresh client and runtime | `session-manager.ts` `ensureClient` 1802 (the lost check 1823) and `ensureClientForKey` 2065 (2067); `_startClient` 1891-1926 refuses a lost client (1897-1899), claims (1900-1904), and reports a start that failed on an exited runtime as a loss (1910-1918) | Code behavior |
| `Die`: `rt' = "dead"`, `EvictDeadClient` | `copilot-runtime-monitor.ts` 234-253 (`decideDeferred` 221-228); `session-manager.ts` `_onRuntimeLost` 1943-1956, `_evictClient` 1929-1933 | Code behavior |
| `Die`: `warm' = "dead"` | `managed-session.ts` `runtimeLost` 1901, `bindRuntimeWatch` 1896; `session-manager.ts` `_bindRuntimeWatch` 1975, called at 3770 and 4006 | Code behavior |
| `Die` during a turn: `local'` is `local` or `Torn(local)` | as in rl2 | Model simplification |
| `Die` between turns (`AllowIdleLoss`) | as in rl2 | Code behavior |
| `Finish` | as in rl2 | Model simplification |
| `SettleOnExit` (`ExitWatch`) | `managed-session.ts` the exit race 4728-4736; the catch 5105-5121 (and 5166); the outer guard 1777-1800 | Code behavior |
| `SettleByWatchdog` | `managed-session.ts` the inactivity watchdog 4700-4703 (`DEFAULT_TURN_INACTIVITY_TIMEOUT_MS` 792) | Code behavior |
| no `SettleByWatchdog` with `ExitWatch` | as in rl2 | Model simplification (timing assumption) |
| `Postamble`, `res = "ok"` | `session-lifecycle.ts` `runTurnCommit` 403, `commitTurnSnapshot` called at 476 | Code behavior |
| `Postamble`, `res = "loss"`, `DropDeadWarm` | `session-proxy.ts` 5754-5764 (`TRANSPORT_LOSS_DESTROY_DEADLINE_MS` 917); `runBody` 6041-6056 | Code behavior |
| `Postamble`, `res = "loss"`, `SkipCommitOnLoss` | `session-lifecycle.ts` 463-475 (`"transport_loss"`, the typed flag only); `session-proxy.ts` 6115-6163 `session.snapshot_unpublished` (the message 6154-6155) | Code behavior |
| `Postamble`, `res = "loss"`, **main** | as in rl1 | Code behavior |
| `att' = "retry"` after a loss | `orchestration/utils.ts` 298; `orchestration/turn.ts` 128-213 | Code behavior |
| `Move` | `orchestration/turn.ts` `releaseAffinity` | Code behavior |
| `Sweep`: only when no attempt holds the session lock | `session-manager.ts` `sweepIdleSessions` 2238: a held lock is skipped (2253), a cut session only while draining (2257, interaction 4); the rest runs under `_withSessionLock(sessionId, "eviction")` 2260 | Code behavior |
| `Sweep`: `warm' = "none"`, `local' = "none"` | 2271-2278 (the workspace release or the destroy); every branch below removes the dir (no dir: 2279-2285) | Code behavior |
| `Sweep`, `head = "versioned"` | 2286-2289 (the committed marker) and 2290-2301 (the versioned probe) | Code behavior |
| `Sweep`, `PublishGuard /\ sentinel = "dirty"` | 2302-2308, `_legacyPublishBlocker` 3913-3916 returns `"dirty_turn"` (interaction 3) | Code behavior |
| `Sweep`, otherwise | 2309-2313 `_dehydrateUnlocked(sessionId, "eviction")`; `session-store.ts` `dehydrate` 896, fence 898-907 | Code behavior |
| `LegacyPublish`, `dehydrate` = TRUE, guarded and dirty | `session-manager.ts` `_dehydrateUnlocked` 3918, the guard 3932-3954 (`invalidateWarmSession` 3941, `{ unpublished }` 3953) | Code behavior |
| `LegacyPublish`, `dehydrate` = FALSE, guarded and dirty | `session-manager.ts` `checkpoint` 4474, the guard 4479-4485 | Code behavior |
| `LegacyPublish`, otherwise, `head = "versioned"` | `session-store.ts` 898-907 and 964-971; `blob-store.ts` 252 and 400 | Code behavior |
| `LegacyPublish`, otherwise, no versioned head | `session-manager.ts` the pre-dehydrate checkpoint 3956-3973; `checkpoint` 4486 | Code behavior |
| `Sweep` and `LegacyPublish` are not in `Fairness`; one `LegacyPublish` action; `MaxTries` | as in rl2 | Model simplification |
| `Inv_NoDirtyPublish`, `Inv_StoreNeverTorn`, `Inv_NoDeadWarmReuse`, `Inv_NoDeadClientUse`, `Inv_PromptSettle`, `Inv_LossLeavesSentinelDirty`, `Prop_TurnCommits` | as in rl2 | Rule to evaluate |

## TurnCut rows

Mode `"fix"` is this head. Modes `"head"`, `"main"` and `"old"` keep their tc2 bindings (`f9b958c1`, `ac86a39e`,
v0.6.0 to 0.8.15).

| Model | Code at `8d1b8271` | Label |
|---|---|---|
| `A1Cancel` | `worker.ts` 1466 `runtime.shutdown(drainBudgetMs)` (the spawn-host client stops before it, 1335-1339) | Code behavior; not fair |
| `term => lc /\ ~drain` | the `destroySession` activity, `session-proxy.ts` 6562 | Model simplification |
| `A1Latch`: `localA' = "cut"` | as in tc2 | Model simplification |
| `A1Latch`, `MarkCut` | `session-proxy.ts` `latchCancelled` 4821-4825 (the mark at 4824, `session-manager.ts` `markTurnCut` 4552-4554); its callers `lockCut` 4829-4836 and the cancel poll 4837-4839; the sends and recoveries that read `lockCut` 5592, 5604, 5610, 5684, 5686, 5767, 5774 | Code behavior |
| `A1Latch`, `MarkCut`, a drain | `session-proxy.ts` `throwIfDrainCut` 2020-2025; `runBody` 6037-6040 | Code behavior |
| `A1Latch`, `MarkCut`, **main** and **old** | as in tc2 | Code behavior |
| a cancel latched after the commit published marks nothing and clears a mark | `session-proxy.ts` 6108-6114 (`turnSaved` 6112, the clear 6113, SF-1) | Not modelled; `turn-control-run-turn.test.js` 1004 |
| a cancelled activity starts no run and sends nothing | `session-proxy.ts` 5604-5607 (before the send), 5610 `mayStillSend` (`managed-session.ts` 1741-1747 steers, 4774 the corrective prompt, 4881 the initial send), 5686 and 5774 (SF-3, SF-4) | Not modelled; `turn-control-run-turn.test.js` 943, `turn-control-live.test.js` 635-668 |
| `Locked` | `session-proxy.ts` 2429 `withRunTurnLock` (`session-manager.ts` 2215) | Code behavior |
| `A1Return`, `SkipCutCommit`, a lost lock or a terminal cancel | `session-proxy.ts` 5898 the body returns `{ type: "cancelled" }`; 6107 `runTurnCommit`; `session-lifecycle.ts` 440-452 (`isCancelledResult` 158); `session-proxy.ts` 6115-6163, the `cancelled` message 6148-6153 | Code behavior |
| `A1Return`, `SkipCutCommit`, a drain | `session-proxy.ts` 6106 `throwIfDrainCut("before the snapshot commit")` | Code behavior |
| `A1Return`, **main** and **old** | as in tc2 | Code behavior |
| `A1Return`, `storeVer # 0` | `session-lifecycle.ts` `commitTurnSnapshot` 481- | Code behavior |
| `SdBegin` | `worker.ts` 1420 `beginDrain` (`session-manager.ts` 4532-4534); `isDraining` 4540-4542 | Code behavior |
| `SdRelease` | `worker.ts` 1488; `session-manager.ts` `releaseIdleWorkspaces` 4375, the filter 4383 (`_drainKeepsCut` 4573-4577) | Code behavior |
| `SdSweep` | `worker.ts` 1508; `session-manager.ts` 2257 and 2264; the release or destroy 2271-2278; the dir 2279-2321 | Code behavior |
| `SweepSkips`, **head** and **main** | as in tc2 | Code behavior |
| `EvSweep` | `worker.ts` 1295 (the clock, 1292); `_drainKeepsCut` is false on a live worker | Code behavior |
| `Blocked` | `session-manager.ts` `_legacyPublishBlocker` 3913-3916 (`readTurnSentinel`, `snapshot-protocol.ts` 217; `isTurnCut` 4565-4567) | Code behavior |
| `ReclaimA` | `session-manager.ts` 2286-2289 (marker), 2290-2301 (versioned), 2302-2308 (`_legacyPublishBlocker`), 2309-2313 `_dehydrateUnlocked`; `clearTurnCut` 2282 (no dir) and 2320 | Code behavior |
| `ReclaimA`'s publish rule outside the sweep | `session-manager.ts` `_dehydrateUnlocked` 3932-3954; `checkpoint` 4479-4485 | Not modelled apart from the sweep; `session-workspace-release.test.mjs` 227-228 and 242-243 |
| `markerA = ~first` | `snapshot-protocol.ts` `writeTurnSentinel` 226 | Code behavior |
| `sentA = "dirty"` with `lc` | as in tc2 | Code behavior |
| `Destroy` | `session-proxy.ts` 6562-6587; `session-manager.ts` `destroySession` 4388-4403, `clearTurnCut` 4401 | Code behavior |
| `Destroy`, **head** | as in tc2 | Code behavior |
| `A2Fail` | `session-proxy.ts` 2489 `runTurnPreamble` throws before 2490 `clearTurnCut` | Code behavior |
| `A2Fail`, `ProbeClears`, **head** | as in tc2 | Code behavior |
| `A2Start` on A | `session-proxy.ts` 2490 (lifecycle) and 2467 (without it) | Code behavior |
| `A2Start`: resolve from the store | `session-lifecycle.ts` `runTurnPreamble` 275- (the sentinel 277); `resolveFromStore` 234, called at 349 and 373 | Code behavior |
| `A2Start`, `storeKey = "cancelled"`, `RecoverNoAdopt` | `session-lifecycle.ts` `recoverAlreadyCommitted` 199-231 (206-216) | Code behavior |
| `A2Start`, `storeKey = "cancelled"`, **main** and **old** | as in tc2 (`orchestration/turn.ts` 1609-1611) | Code behavior |
| `A2Commit`, `lc`, `storeVer = base2` | `session-lifecycle.ts` `commitTurnSnapshot` 481-, the CAS 493 | Code behavior |
| `A2Commit`, `~lc` | as in tc2 | Model simplification |
| `A2Commit`, `storeVer # base2`, `CommitNoAdopt` | `session-lifecycle.ts` 512-533 `foreign_cancelled_winner` (SF-2); `session-proxy.ts` 6108-6114 (counted as saved), 6156-6159 (the message), 6215-6219 (`noCarriedCredit`; `finishTurnControl` 2324) | Code behavior |
| `A2Commit`, **head**, **main** and **old** | as in tc2 | Code behavior |
| one retry; no worker restart | as in tc2 (`worker.ts` 746, `session-manager.ts` `startGeneration` 4520-4524) | Model simplification |
| `Inv_NoCancelledCommit`, `Inv_TurnNotDropped`, `Inv_NoAbortedHandOff`, `Inv_ShutdownKeepsCut`, `Inv_DrainKeepsCut`, `Inv_NoCutPublish`, `Prop_TurnRuns`, `Prop_LiveRelease`, `Prop_EndReclaims` | as in tc2 | Rule to evaluate |

#364's shutdown cut (`session-proxy.ts` 5636-5641) is not modelled, as in tc2.

## Bounds and what is not covered

The bounds and case tables are rl2's and tc2's, unchanged. Not modelled: everything listed in both files; an attempt
that both loses its runtime and is cut (interaction 2); main's decided-visit recovery (interaction 6). A pooled client
shared by sessions of both kinds is covered by test only.

## Test evidence at `8d1b8271`

- `packages/sdk/test/local/turn-lifecycle.test.js`: issue 329, not committed (556); review S1 (592); review M1 (610;
  `dehydrate` and `checkpoint` refuse a dirty dir, 691); issue 329, the retry hydrates (711); SF-2 `foreign_cancelled_winner` (508).
- `packages/sdk/test/local/turn-control-run-turn.test.js`: the cut attempt commits nothing and its retry runs (862);
  SF-3 (943); SF-2 (969); SF-1 (1004); MF-2 (1032).
- `packages/sdk/test/local/turn-control-live.test.js` 635-668 (SF-3).
- `packages/sdk/test/local/workflow-simplified-turn-fence.test.js` 226: a cancelled turn whose visit was decided while
  it ran drops nothing and returns `cancelled` (interaction 6).
- `packages/sdk/test/unit/session-workspace-release.test.mjs`: `checkpoint` and `dehydrate` refuse a dirty turn
  (227-228) and a cut turn (242-243); MF-1, MF-2, SF-1.
- `packages/sdk/test/local/runtime-loss.test.js`: the real runtime killed mid-turn.
