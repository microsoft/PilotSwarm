# RuntimeLoss (rl2) and TurnCut (tc3) correspondence to e4cc41b7

`e4cc41b7eae3788406b38d2376e06593214b7933` (branch `fix/turn-cut-lost-lock`) is the TurnCut branch with main (#410)
merged in and the fixes from its second review. Every cited line was checked at this head. The commits after it change
only the models and these notes.

Since `d0da8fa1` (the previous binding) only `session-proxy.ts` and `session-manager.ts` changed in `packages/sdk/src`:

- Every exit of a cut attempt now reads the cancellation then (`lockCut`), not the cancel poll's last sample. A cancel
  that lands before an exit marks the session, and the exit saves nothing (review TH-3, TH-4, TH-7). TurnCut's fault
  `"unsampled-exit"` is the code before this fix.
- `latchCancelled` and `lockCut` moved to activity scope, so the fatal exits and the body's catch can use them.
- The witness of an unsaved preceding turn ignores a cancelled attempt's record and this turn's own earlier attempts
  (TH-2). Not modelled.
- A cancelled attempt of a decided Workflow visit records the lost conversation only for an inherited prompt (TH-5).
  Not modelled.
- `session-manager.ts` gained comments only (the sweep's linearization point, TH-10).

## Merge interactions

The fixes meet each other and main in eight places. None needs a model change.

1. **The commit's skips.** `runTurnCommit` (`session-lifecycle.ts` 403) skips a stopped turn (419-431), then a cancelled
   result (440-452, TurnCut's `SkipCutCommit`), then a transport loss (463-475, RuntimeLoss's `SkipCommitOnLoss`). Each
   skip publishes nothing and leaves the sentinel dirty, so the order only picks the reported reason.
2. **A loss and a cut in one attempt.** A transport loss alone sets no cut mark: neither the transport-loss block
   (`session-proxy.ts` 5779-5789) nor the body's lost-runtime throw (6073-6088) calls `markTurnCut`. A cancel read
   during the loss marks the session (`latchCancelled` 2198-2202). The transport-loss block drops the warm handle through
   `invalidateWarmSession` (`session-manager.ts` 4772), which does not touch the mark; the body then returns `cancelled`
   (`session-proxy.ts` 5926), and the commit skips it as a cut. Neither model has both events in one attempt.
3. **The publish blocker.** `_legacyPublishBlocker` (`session-manager.ts` 4239-4242) returns `"dirty_turn"` for a dirty
   sentinel (rl2) and otherwise `"turn_cut"` for a marked session (tc2). It guards `_dehydrateUnlocked` and
   `checkpoint` (the sweep, the drain and the safety checkpoint).
4. **The sweep's cut skip.** The sweep skips a cut session only while its generation drains (`_drainKeepsCut`
   4914-4918, at 2514 and 2524). RuntimeLoss models no cut, so its `Sweep` is unchanged. The live reclaim of a cut
   session is TurnCut's `EvSweep`. Main sweeps up to eight sessions at once (`sweepOne` 2509, the queue 2588-2591), each
   under its own session lock, so each session's steps are unchanged.
5. **A lost runtime during a drain.** `runBody` (`session-proxy.ts` 6061-6096) reads the cancellation (6068), then tests
   the drain cut (6069-6072) before the lost-runtime throw (6073-6088), so a body that fails while its worker drains is a
   drain cut, not a transport loss.
6. **Main's decided-visit recovery (issue I1).** A turn whose Workflow visit is decided is not replayed after a lost
   live session or a corrupted transcript; it ends as stopped (`visitDecidedNow` 5694, `notRunAgain` 5695-5705). Both
   checks (5709, 5792) run only when `!lockCut()`, and `notRunAgain` returns `cancelled` for a cancelled activity (5698,
   TH-3), so a cancelled activity drops nothing. A transport loss is never replayable (5706-5707), so it keeps
   RuntimeLoss's path. The lost-conversation record (6197-6213) is the one exception for a cancelled attempt: for an
   inherited prompt, whose retry cannot record it, the cancelled attempt records it as `session_lost` (6207-6212, TH-5;
   the user accepted a false notice over a missing one). Not modelled; `workflow-simplified-turn-fence.test.js` 240,
   256, 336 and 349.
7. **Main's idle runtime stop (#331).** A pooled client stops after its idle period only when no warm session and no
   lease uses it (`_clientInUse` 2116-2122, checked at 2194). It leaves the pool first (2203-2209), and `_stopClient`
   (2222-2223) marks it stopping, so its runtime's exit is not a loss (`copilot-runtime-monitor.ts` `markStopping`
   199-201). A start that took it just before it left the pool takes a fresh one (`session-manager.ts` 3120-3122). So an
   idle stop never changes the runtime of a client that a session or an attempt uses: neither model's `Die` nor `Start`
   changes. A cut session kept by a drain is warm, so its client is never idle. Not modelled;
   `copilot-runtime-idle-stop.test.mjs` 192, 216 and 246.
8. **Main's shell cleanup (#331).** Every teardown cancels the session's background shells: the dead-warm drop (3888),
   the sweep's destroy (`_cancelAndDisconnect` 2536, defined at 4171) and the invalidation (4787). `shutdown()` (4921)
   lists each warm session's shells, a kept cut session's too, and kills them after its client stops. None of these
   writes session files or store state, so no modelled variable changes. Not modelled;
   `copilot-runtime-idle-stop.test.mjs` 549 and 617.

## RuntimeLoss rows

Mode `"main"` stays bound to `ac86a39e` (`CORRESPONDENCE-f4ef5cd8-rl1.md`); its rows say "as in rl1".

| Model | Code at `e4cc41b7` | Label |
|---|---|---|
| `Head`, `head` | `session-store.ts` `probeSnapshot` 720; `session-manager.ts` `readSnapshotMarker` in the sweep 2529 | Code behavior |
| `Start`: the preamble hydrates (and drops the warm handle) when `sentinel = "dirty"` or `local = "none"` | `session-lifecycle.ts` `runTurnPreamble` 275-374: `localTrusted` 298; an empty store with a dirty or unusable dir starts fresh (319-340); otherwise `resolveFromStore` 234-262 drops the warm session at 239, then hydrates (called at 349 and 373) | Code behavior |
| `Start`: `sentinel' = "dirty"` | `session-proxy.ts` 3209 `writeTurnSentinel` | Code behavior |
| `Start`, `w = "live"` | `session-manager.ts` `_getOrCreateUnlocked` 2735, the warm branch from 3891 | Code behavior |
| `Start`, `w = "dead"`, `DropDeadWarm` | `session-manager.ts` 3879-3890 (the session's shells are cancelled at 3888, interaction 8); `usableWarmSession` 4091-4094 | Code behavior |
| `Start`, `w = "dead"`, **main** | as in rl1 | Code behavior |
| `Start`, `OTHER`, `pooled /\ rt = "dead"` | as in rl1 | Code behavior |
| `Start`, `OTHER`, otherwise: a fresh client and runtime | `session-manager.ts` `ensureClient` 1879 (the lost check 1900) and `ensureClientForKey` 2312 (2314); a retiring client is passed over (3120-3122, interaction 7); `_startClient` 1971-2008 refuses a lost client (1977-1979), claims (1980-1984), and reports a start that failed on an exited runtime as a loss (1992-2000) | Code behavior |
| `Die`: `rt' = "dead"`, `EvictDeadClient` | `copilot-runtime-monitor.ts` 234-253 (`decideDeferred` 221-228); `session-manager.ts` `_onRuntimeLost` 2025-2040, `_evictClient` 2011-2015 | Code behavior |
| `Die`: `warm' = "dead"` | `managed-session.ts` `runtimeLost` 1906, `bindRuntimeWatch` 1901; `session-manager.ts` `_bindRuntimeWatch` 2059, called at 4044 and 4337 | Code behavior |
| `Die` during a turn: `local'` is `local` or `Torn(local)` | as in rl2 | Model simplification |
| `Die` between turns (`AllowIdleLoss`) | as in rl2 | Code behavior |
| `Finish` | as in rl2 | Model simplification |
| `SettleOnExit` (`ExitWatch`) | `managed-session.ts` the exit race 4733-4741; the catch 5110-5126 (and 5171); the outer guard 1782-1805 | Code behavior |
| `SettleByWatchdog` | `managed-session.ts` the inactivity watchdog 4705-4708 (`DEFAULT_TURN_INACTIVITY_TIMEOUT_MS` 795) | Code behavior |
| no `SettleByWatchdog` with `ExitWatch` | as in rl2 | Model simplification (timing assumption) |
| `Postamble`, `res = "ok"` | `session-lifecycle.ts` `runTurnCommit` 403, `commitTurnSnapshot` called at 476 | Code behavior |
| `Postamble`, `res = "loss"`, `DropDeadWarm` | `session-proxy.ts` 5779-5789 (`TRANSPORT_LOSS_DESTROY_DEADLINE_MS` 920); `runBody` 6073-6088 | Code behavior |
| `Postamble`, `res = "loss"`, `SkipCommitOnLoss` | `session-lifecycle.ts` 463-475 (`"transport_loss"`, the typed flag only); `session-proxy.ts` 6148-6196 `session.snapshot_unpublished` (the message 6185-6186) | Code behavior |
| `Postamble`, `res = "loss"`, **main** | as in rl1 | Code behavior |
| `att' = "retry"` after a loss | `orchestration/utils.ts` 298; `orchestration/turn.ts` 128-213 | Code behavior |
| `Move` | `orchestration/turn.ts` `releaseAffinity` | Code behavior |
| `Sweep`: only when no attempt holds the session lock | `session-manager.ts` `sweepIdleSessions` 2493, each session in `sweepOne` 2509: a held lock is skipped (2510), a cut session only while draining (2514, interaction 4); the rest runs under `_withSessionLock(sessionId, "eviction")` 2517 | Code behavior |
| `Sweep`: `warm' = "none"`, `local' = "none"` | 2531-2538 (the workspace release, or the shell cancel and destroy at 2536); every branch below removes the dir (no dir: 2539-2545) | Code behavior |
| `Sweep`, `head = "versioned"` | 2546-2549 (the committed marker) and 2550-2561 (the versioned probe) | Code behavior |
| `Sweep`, `PublishGuard /\ sentinel = "dirty"` | 2562-2568, `_legacyPublishBlocker` 4239-4242 returns `"dirty_turn"` (interaction 3) | Code behavior |
| `Sweep`, otherwise | 2569-2573 `_dehydrateUnlocked(sessionId, "eviction")`; `session-store.ts` `dehydrate` 896, fence 898-907 | Code behavior |
| `LegacyPublish`, `dehydrate` = TRUE, guarded and dirty | `session-manager.ts` `_dehydrateUnlocked` 4244, the guard 4258-4280 (`invalidateWarmSession` 4267, `{ unpublished }` 4279) | Code behavior |
| `LegacyPublish`, `dehydrate` = FALSE, guarded and dirty | `session-manager.ts` `checkpoint` 4813, the guard 4818-4824 | Code behavior |
| `LegacyPublish`, otherwise, `head = "versioned"` | `session-store.ts` 898-907 and 964-971; `blob-store.ts` 252 and 400 | Code behavior |
| `LegacyPublish`, otherwise, no versioned head | `session-manager.ts` the pre-dehydrate checkpoint 4282-4299; `checkpoint` 4825 | Code behavior |
| `Sweep` and `LegacyPublish` are not in `Fairness`; one `LegacyPublish` action; `MaxTries` | as in rl2 | Model simplification |
| `Inv_NoDirtyPublish`, `Inv_StoreNeverTorn`, `Inv_NoDeadWarmReuse`, `Inv_NoDeadClientUse`, `Inv_PromptSettle`, `Inv_LossLeavesSentinelDirty`, `Prop_TurnCommits` | as in rl2 | Rule to evaluate |

## TurnCut rows

Mode `"fix"` is this head. Modes `"head"`, `"main"` and `"old"` keep their tc2 bindings (`f9b958c1`, `ac86a39e`,
v0.6.0 to 0.8.15). Fault `"unsampled-exit"` is this branch at `e028109f`, before its second review.

| Model | Code at `e4cc41b7` | Label |
|---|---|---|
| `A1Cancel` | `worker.ts` 1494 `runtime.shutdown(drainBudgetMs)` (the spawn-host client stops before it, 1363-1367) | Code behavior; not fair |
| `term => lc /\ ~drain` | the `destroySession` activity, `session-proxy.ts` 6600 | Model simplification |
| `A1Latch`: `localA' = "cut"` | as in tc2 | Model simplification |
| `A1Latch`, `MarkCut` | `session-proxy.ts` `latchCancelled` 2198-2202 (the mark at 2201, `session-manager.ts` `markTurnCut` 4892-4894); its callers `lockCut` 2206-2213 and the cancel poll 4852-4854; the sends and recoveries that read `lockCut` 5614, 5626, 5632, 5709, 5711, 5792, 5799 | Code behavior |
| `A1Latch` before every return (no `A1Unsampled` in the fix) | each exit calls `lockCut` first: the admission exits 5293, 5295, 5345 and 5347 (TH-4); `notRunAgain` 5698 (TH-3); `failForMissingState` 2164, 2171 and 2180, and the transcript's fatal error 5855 (TH-7); the tail 5926 (TH-7); the body's catch 6068 (TH-7) | Code behavior |
| `A1Unsampled` (Fault `"unsampled-exit"`) | the same exits at `e028109f` read the poll's latched flag; a fatal error went to `runTurnCommit` (`session-lifecycle.ts` 403-480), which saves an error result that is not a transport loss | Code behavior (before the fix) |
| `A1Unsampled`: `localA' = "cut"`; no drain | an admission exit has written nothing, so the model takes the worst case; a drain is read fresh at every exit (`drainCut` 2023-2026) | Model simplification |
| `A1Latch`, `MarkCut`, a drain | `session-proxy.ts` `throwIfDrainCut` 2027-2032; `runBody` 6069-6072 | Code behavior |
| `A1Latch`, `MarkCut`, **main** and **old** | as in tc2 | Code behavior |
| a cancel latched after the commit published marks nothing and clears a mark | `session-proxy.ts` 6140-6146 (`turnSaved` 6144, the clear 6145, SF-1) | Not modelled; `turn-control-run-turn.test.js` 1047 |
| a cancel read after the tail (5926) | the result is left to the commit, which T-1 allows | Not modelled |
| a cancelled activity starts no run and sends nothing | `session-proxy.ts` 5626-5629 (before the send), 5632 `mayStillSend` (`managed-session.ts` 1746-1752 steers, 4779 the corrective prompt, 4886 the initial send), 5711 and 5799 (SF-3, SF-4) | Not modelled; `turn-control-run-turn.test.js` 986, `turn-control-live.test.js` 635-668 |
| `Locked` | `session-proxy.ts` 2466 `withRunTurnLock` (`session-manager.ts` 2470) | Code behavior |
| `A1Return`, `SkipCutCommit`, a lost lock or a terminal cancel | `session-proxy.ts` 5926 the tail returns `{ type: "cancelled" }`; 6139 `runTurnCommit`; `session-lifecycle.ts` 440-452 (`isCancelledResult` 158); `session-proxy.ts` 6148-6196, the `cancelled` message 6179-6184 | Code behavior |
| `A1Return`, `SkipCutCommit`, a drain | `session-proxy.ts` 6138 `throwIfDrainCut("before the snapshot commit")` | Code behavior |
| `A1Return`, **main** and **old** | as in tc2 | Code behavior |
| `A1Return`, `storeVer # 0` | `session-lifecycle.ts` `commitTurnSnapshot` 481- | Code behavior |
| `SdBegin` | `worker.ts` 1448 `beginDrain` (`session-manager.ts` 4871-4873); `isDraining` 4879-4881 | Code behavior |
| `SdRelease` | `worker.ts` 1516; `session-manager.ts` `releaseIdleWorkspaces` 4713, the filter 4721 (`_drainKeepsCut` 4914-4918) | Code behavior |
| `SdSweep` | `worker.ts` 1536; `session-manager.ts` 2514 and 2524; the release or destroy 2531-2538; the dir 2539-2581 | Code behavior |
| `SweepSkips`, **head** and **main** | as in tc2 | Code behavior |
| `EvSweep` | `worker.ts` 1323 (the clock, 1320); `_drainKeepsCut` is false on a live worker | Code behavior |
| `EvSweep` and `SdSweep` are one step each | the re-check under the session lock, before any teardown await, is the sweep's linearization point (`session-manager.ts` 2518-2524, TH-10) | Code behavior; `session-workspace-release.test.mjs` 223 |
| `Blocked` | `session-manager.ts` `_legacyPublishBlocker` 4239-4242 (`readTurnSentinel`, `snapshot-protocol.ts` 217; `isTurnCut` 4905-4907) | Code behavior |
| `ReclaimA` | `session-manager.ts` 2546-2549 (marker), 2550-2561 (versioned), 2562-2568 (`_legacyPublishBlocker`), 2569-2573 `_dehydrateUnlocked`; `clearTurnCut` 2542 (no dir) and 2580 | Code behavior |
| `ReclaimA`'s publish rule outside the sweep | `session-manager.ts` `_dehydrateUnlocked` 4258-4280; `checkpoint` 4818-4824 | Not modelled apart from the sweep; `session-workspace-release.test.mjs` 260-261 and 275-276 |
| `markerA = ~first` | `snapshot-protocol.ts` `writeTurnSentinel` 226 | Code behavior |
| `sentA = "dirty"` with `lc` | as in tc2 | Code behavior |
| `Destroy` | `session-proxy.ts` 6600-6625; `session-manager.ts` `destroySession` 4726-4744, `clearTurnCut` 4742 | Code behavior |
| `Destroy`, **head** | as in tc2 | Code behavior |
| `A2Fail` | `session-proxy.ts` 2526 `runTurnPreamble` throws before 2527 `clearTurnCut` | Code behavior |
| `A2Fail`, `ProbeClears`, **head** | as in tc2 | Code behavior |
| `A2Start` on A | `session-proxy.ts` 2527 (lifecycle) and 2504 (without it) | Code behavior |
| `A2Start`: resolve from the store | `session-lifecycle.ts` `runTurnPreamble` 275- (the sentinel 277); `resolveFromStore` 234, called at 349 and 373 | Code behavior |
| `A2Start`, `storeKey = "cancelled"`, `RecoverNoAdopt` | `session-lifecycle.ts` `recoverAlreadyCommitted` 199-231 (206-216) | Code behavior |
| `A2Start` and `A2Commit`, `storeKey = "error"`: adopted by every release | `session-lifecycle.ts` `recoverAlreadyCommitted` 199-231; `commitTurnSnapshot` 481- | Code behavior |
| `A2Start`, `storeKey = "cancelled"`, **main** and **old** | as in tc2 (`orchestration/turn.ts` 1609-1611) | Code behavior |
| `A2Commit`, `lc`, `storeVer = base2` | `session-lifecycle.ts` `commitTurnSnapshot` 481-, the CAS 493 | Code behavior |
| `A2Commit`, `~lc` | as in tc2 | Model simplification |
| `A2Commit`, `storeVer # base2`, `CommitNoAdopt` | `session-lifecycle.ts` 512-533 `foreign_cancelled_winner` (SF-2); `session-proxy.ts` 6140-6146 (counted as saved), 6187-6190 (the message), 6253-6257 (`noCarriedCredit`; `finishTurnControl` 2362) | Code behavior |
| `A2Commit`, **head**, **main** and **old** | as in tc2 | Code behavior |
| one retry; no worker restart | as in tc2 (`worker.ts` 774, `session-manager.ts` `startGeneration` 4859-4863) | Model simplification |
| the witness of an unsaved preceding turn skips cancelled records and this turn's earlier attempts | `session-proxy.ts` `unsavedFreshPredecessorRecorded` 1040, the filter 1058-1065 (TH-2) | Not modelled; `turn-control-run-turn.test.js` 711 and 723 |
| `Inv_NoCancelledCommit` (now also no saved `"error"`), `Inv_TurnNotDropped`, `Inv_NoAbortedHandOff`, `Inv_ShutdownKeepsCut`, `Inv_DrainKeepsCut`, `Inv_NoCutPublish`, `Prop_TurnRuns`, `Prop_LiveRelease`, `Prop_EndReclaims` | as in tc2 | Rule to evaluate |

#364's shutdown cut (`session-proxy.ts` 5658-5663) is not modelled, as in tc2.

## Bounds and what is not covered

The bounds are rl2's and tc2's. tc3 adds three comparison cases on the same bounds. Not modelled: everything listed in
both files; an attempt that both loses its runtime and is cut (interaction 2); main's decided-visit recovery and the
TH-5 record (interaction 6); the idle stop and the shell cleanup (interactions 7 and 8); the TH-2 witness filter; a
cancel read after the tail. A pooled client shared by sessions of both kinds is covered by test only.

## Test evidence at `e4cc41b7`

- `packages/sdk/test/local/turn-lifecycle.test.js`: issue 329, not committed (556); review S1 (592); review M1 (610;
  `dehydrate` and `checkpoint` refuse a dirty dir, 691); issue 329, the retry hydrates (711); SF-2
  `foreign_cancelled_winner` (508).
- `packages/sdk/test/local/turn-control-run-turn.test.js`: the cut attempt commits nothing and its retry runs (905);
  SF-3 (986); SF-2 (1012); SF-1 (1047); MF-2 (1075); TH-7, a cancel the poll had not sampled at the tail, at a fatal
  exit and in the body's catch (1113, 1145, 1168); TH-2 (711, 723).
- `packages/sdk/test/local/turn-control-live.test.js` 635-668 (SF-3).
- `packages/sdk/test/local/workflow-simplified-turn-fence.test.js`: a cancelled turn whose visit was decided while it
  ran drops nothing and returns `cancelled` (240, interaction 6); TH-3 (256); TH-4 (277, 295); TH-5 (336, 349).
- `packages/sdk/test/unit/session-workspace-release.test.mjs`: `checkpoint` and `dehydrate` refuse a dirty turn
  (260-261) and a cut turn (275-276); a draining worker neither releases nor sweeps a cut session (182); TH-10 (223);
  MF-1 (206); a session that ends clears its mark (270).
- `packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs`: the idle stop, leases and a key move (192, 216, 246;
  interaction 7).
- `packages/sdk/test/local/runtime-loss.test.js`: the real runtime killed mid-turn.

Each TH fix was reverted on its own and its test failed, then passed with the fix restored.
