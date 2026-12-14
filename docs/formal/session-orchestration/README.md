# Durable session orchestration: TLA+ models

These models check parts of the durable-session orchestration of PilotSwarm:
the turn loop and its queue, the commit of a turn across retries, the timers
(wait, cron and cron_at) and their hand-off, interruption and starvation, the
delivery of child updates, and the identity of delivered prompts. A TLC pass is
a bounded check, not a proof. A FAIL is a model counterexample.

## Status: 1.0.88 is the latest version; 1.0.87 is frozen

1.0.87 is frozen in `orchestration_1_0_87/`; 1.0.88 is the live
`orchestration/`. `CORRESPONDENCE-latest-1088.md` records the `ex1` changes to
`OwnedRetry.tla` for retry exhaustion (issues #466 and part of #402):
preserving `state.blockedError`, `latestResponse`, durable `session.error`,
parent failure notification, and `client.ts` stale-row recovery. All 35
`OwnedRetry` cases (21 existing + 14 new `ex1` cases) were checked with TLC
2.19 on 2026-12-12 and matched their expected verdicts. The covered 1.0.88
code carries `TLA+:` comments, listed in that file. After they were added, all
250 cases of the folder were re-run on 2026-12-12: 250 of 250 as expected (92
PASS, 148 expected safety and 10 expected liveness violations).

## Earlier status: 1.0.87 is the latest version; 1.0.86 is frozen

1.0.86 is frozen in `orchestration_1_0_86/`; 1.0.87 is the live
`orchestration/`. No model in this folder changed for 1.0.87 and no TLC run
covers it; this packet makes no claim about 1.0.87.

## Earlier status: 1.0.86 is the latest version; 1.0.85 is frozen

1.0.85 is frozen in `orchestration_1_0_85/` as release 0.8.12 shipped it; 1.0.86
is the live `orchestration/`. `CORRESPONDENCE-latest-1086.md` records why: a
spawn's child workspace selection and a Workflow sub-agent's system message
changed what the orchestration passes to its spawn activities. The 1.0.85 to
1.0.86 hand-off is the same continue-as-new shape; no model changes.
The sections below describe the earlier lines.

## Earlier status: 1.0.85 is the latest version (Release C); 1.0.84 is frozen

1.0.84 is frozen in `orchestration_1_0_84/`; 1.0.85 is the live `orchestration/`.
`CORRESPONDENCE-latest-1085.md` records titles (FB-036/FB-040) and the FB-076
revert to main's delete behavior. The 1.0.84 to 1.0.85 hand-off is the
continue-as-new shape of the latest-1.0.83 batch below; no earlier model changes.
The sections below describe the earlier lines.

## Earlier status: 1.0.83 is the latest version (this line); 1.0.82 is frozen

In this line orchestration 1.0.83 becomes the latest version on every worker: its code moved from
`orchestration_1_0_83/` to `orchestration/`, and 1.0.82 is frozen in `orchestration_1_0_82/` (the same code as
`orchestration/` before, except the version literal). Live 1.0.82 sessions move to 1.0.83 at their next
continue-as-new. Models and batches below name the paths of the commit they were bound to; the latest-1.0.83 batch
(section 4) maps every earlier 1.0.83 binding to the new paths by byte identity.


| Item | Value |
|---|---|
| Code the models are bound to | `198ad79a32084cd06d23b00083fa136a05709b3f` (PilotSwarm 0.8.6, durable-session orchestration 1.0.82) |
| Same code at | main `7f81d217` and `e76a6133`: `packages/sdk/src/orchestration/` (the registered latest, 1.0.82) is byte-identical |
| Last full TLC run | 2026-10-27 |
| Result | 38 cases: 21 PASS, 17 FAIL, 0 VOID, 0 not run |
| Batch so2 (2026-11-08, `e76a6133`) | 16 cases of `RehydrationNotice` and `SnapshotWarmDrop`: 16 of 16 as expected, one code finding (`rn.late-cancel`) |
| Batch so3 (2026-11-08, `e76a6133`) | 35 cases of `OwnedRetry`, `IntakeDrain`, `WorkerShutdown` and the late-cancel fix: 36 of 36 as expected in the run (with `rn.late-cancel` again), two design limits, no new code finding |
| Batch ws2 (2026-11-08, `bb162ed8`) | `WorkerShutdown` with steps started after the deadline and overlapping (final review): 11 of 11 as expected; the overlap breaks no invariant |
| Re-run on v0.8.10 (2026-11-08, `8aaf5435`, `packages/sdk/src` identical to `bb162ed8`) | so2 16 of 16, so3 36 of 36, so5b 48 of 48 as expected (and fork-join fj3 91 of 91) |
| Latest-1.0.83 batch (2026-11-08, `5d8eaa46` to `4ffbf909`) | 50 cases of `VersionHandoff`, `RollingDeploy`, `DigestWindow`, `MergeRule`, `ForcedRefresh` and `IntakeDrain` with 1.0.83 as the latest version: every case as expected across seven runs (TLC 2.19, two workers, an isolated machine); no new code finding open |
| Batches so4b, so5, so5b (2026-11-08) | The late-cancel give-back fixes in 1.0.83 (`CarriedGiveBack`): so4b found three gaps, so5 and so5b check their fixes; so5b, 48 cases at `bb162ed8` (`packages/sdk/src` identical at `8aaf5435` on v0.8.10): 48 of 48 as expected |
| Batch rl1 (2026-11-23 at `936bd2a2`; re-run 2026-11-24 at `261ea6c7`, then at `f4ef5cd8` on main `1f6af957`) | 15 cases of `RuntimeLoss` (issue #329: the Copilot runtime child dies during a turn or between turns): 15 of 15 as expected (3 PASS, 12 expected violations); the fix holds, and the four defects of main (`45a01a81`; the same paths at `ac86a39e`) are reproduced; no orchestration change |
| Batch rl2 (2026-11-24, `dd1029c6`; re-run at `0b338528` on main `1f6af957`) | 8 more cases of `RuntimeLoss` for review M1 of #376 (the store's head before the turn, the eviction sweep and the legacy publish guard): 23 of 23 as expected with rl1; the sweep that published a lost first turn's dirty dir is reproduced on the code before the guard and holds with it |
| Batch tc2 (2026-11-24, `63024c6c`) | `TurnCut` (a turn cut by a drain, a lost activity lock or a terminal cancel), with the review of #382; it replaced tc1 (`f9b958c1`): 26 of 26 as expected (5 PASS, 21 expected violations) |
| Batch tc3 and both fixes (2026-11-30, `e4cc41b7`: #382 with main #410 and its second review) | 3 more `TurnCut` cases: an exit that reads the cancel poll's last sample, the code before the review (`e028109f`), releases, adopts or publishes a cut turn; every case of the folder: 236 of 236 as expected (89 PASS, 147 expected violations), 0 PARTIAL, 0 VOID |
| Batch ex1 (2026-12-12, 1.0.88, #466 / #402) | 14 new `OwnedRetry` cases (35 total `OwnedRetry` cases run with TLC 2.19): 35 of 35 as expected (3 new PASS, 1 comparison on 1.0.87, 8 faults, 2 witnesses), 0 PARTIAL, 0 VOID |
| Batch ss1 (2026-12-12, `c953b0eb`: issue #317 stacked on PR #505 `80526dcd`) | 26 cases of `SnapshotStore` (blob session storage across two workers, fail-closed probes in `blob-store.ts` and `sweepIdleSessions`, CAS commit, drain exit, and encoded fault-isolation checks): 26 of 26 as expected (12 PASS, 14 expected safety violations), 0 PARTIAL, 0 VOID |
| Batch ss2 (2026-12-12, `07da727c`: issue #317, second pass, on main `e5785173`) | `SnapshotStore` widened with a hostile environment (an upload that lands while its reply is lost, a crash between steps, a local delete or extract that stops part-way, a stale probe) and six promise invariants; 37 more cases. Every `SnapshotStore` case: 63 of 63 as expected (30 PASS, 33 expected safety violations), 0 PARTIAL, 0 VOID. Findings: a partial local folder that the next turn trusts or the sweep uploads (fixed at four sites in `blob-store.ts` and `session-manager.ts`; open at the preamble's discard in `session-lifecycle.ts`), and item 4 of #317 (a legacy upload after a stale probe, open) |
| Batch ss3 (2026-12-12, `c7a887ef`: issue #317, third pass, on main `e72cfe00`) | `SnapshotStore` with the three gaps of batch ss2 closed in the code and in Mode `fix`: one discard rule for every local folder (finding F1b), a condition on the legacy upload (finding F2, item 4 of #317), and a reaper and an install that are renames of one directory entry (new hostile kind `reap`: a slow hydrate is the steps `HydrateBegin`, `ReapRoot`, `HydrateInstall`). Mode `pass2` is the second pass's code. 26 more cases (27 added, 1 merged). Every `SnapshotStore` case: 89 of 89 as expected (48 PASS, 41 expected safety violations), 0 PARTIAL, 0 VOID. The five cases that failed on purpose in ss2 pass in Mode `fix`; the same cases in Mode `pass2` still fail |
| Batch 3 combination (2026-12-13, `4298b88b`: the merge of the 1.0.88 pull requests `#510`, `#511`, `#522` and `#524` with pull request `#508`) | Every case of the folder, after the case lists of the two lines were merged (260 cases and the 89 `SnapshotStore` cases): 349 of 349 as expected (141 PASS, 198 expected safety and 10 expected liveness violations), 0 PARTIAL, 0 VOID. TLC 2.19, two workers, 2,400 s per case, the longest case 600 s. The run included 10 `TimerInterrupt` cases of pull request `#524`, which the batch no longer holds |
| Batch 3 audit fixes (2026-12-13, `ea435651`: finding 1 of the audit of the batch 3 pull request) | The new `OpeningPrompt` models the attempts of a session's opening prompt (issue #513): 12 cases. The transcript rule of the batch head before the fix breaks `RepeatRecorded` on two traces and `AtMostOnce` on one. The known limit for a later attempt that 1.0.87 or older built is two expected violations. Every case of the folder ran again: 363 of 363 as expected, 0 PARTIAL, 0 VOID. They are 143 PASS, 210 expected safety violations and 10 expected liveness violations. TLC 2.19, two workers, 2,400 s per case, the longest case 614 s. The run included 12 `TimerInterrupt` cases that the batch no longer holds |
| Batch 3 delta review (2026-12-13, `3bb8fae3`: rulings R1 to R3 of the review of the audit-fix delta) | `OpeningPrompt` (issue #513) gets the paths that the review named. An attempt can return an error before its turn start. A gate (workspace or budget) can refuse a first or a later attempt, and the hold path then writes the record or leaves it. The new promise `Delivered` says: exactly one record once an attempt completed or a gate held the prompt. Mode `returned` is the head `1dd04397`: it breaks `Delivered` and `AtMostOnce` in four comparison cases. TLC found one more trace on the first form of the fix: a record, a throw, then an error before turn start. The fix covers it. 13 more cases, 25 in the model. Every case of the folder ran again: 379 of 379 as expected, 0 PARTIAL, 0 VOID. They are 144 PASS, 225 expected safety violations and 10 expected liveness violations. TLC 2.19, two workers, 2,400 s per case, the longest case 598 s. The run included 15 `TimerInterrupt` cases that the batch no longer holds |
| Batch ss4 (2026-12-13, `0d7b8b2b`: issue #520, pull request `#525`, on main `6f89252e`) | `SnapshotStore` gets the store's new conditional delete (`discardSnapshot`) and the first turn that uses it. It covers the blob store and the filesystem store (`Store`). Mode `pr525` is the pull request as published; Mode `d520` is this head. 73 more cases. The model found one code defect, which is fixed: the filesystem discard reported a delete that it did not make. It keeps six findings as `find.*` cases. A stale save base of a first turn and a key change can lose a saved turn; both exist on main. Every case of the folder ran again: 437 of 437 as expected, 0 PARTIAL, 0 VOID. They are 177 PASS, 250 expected safety violations and 10 expected liveness violations. TLC 2.19, two workers, 2,400 s per case, the longest case 862 s |
| Batch 3 without issue #517 (2026-12-13, `45a8509b`: the owner dropped the change for issue #517) | An interrupted wait always resumes, by design. `TimerInterrupt` is the model of main again, with its 5 cases. The 15 cases of the dropped rule are removed. Every case of the folder ran again: 364 of 364 as expected, 0 PARTIAL, 0 VOID. They are 143 PASS, 211 expected safety violations and 10 expected liveness violations. TLC 2.19, two workers, 2,400 s per case, the longest case 599 s |

1.0.83 (`src/orchestration/`, the durable Workflow intake) is the latest
version: new sessions start at it, and every continue-as-new targets it. 1.0.82
is frozen in `orchestration_1_0_82/` and stays registered for the sessions still
on it. The modules that describe 1.0.82's queue and turn are bound to the line
numbers of `198ad79a`; 1.0.83 keeps that behaviour. The intake ships switched
off: no worker sets the workflowIntake capability. The intake protocol itself is modelled in
`../workflow/paired/recipient/`. The 1.0.83 run-loop changes around it (the
owned retry, the intake write as a drain deadline, the carried arrival flag,
the refused continue-as-new at the history cap, the continue-as-new target and
the turn routing) are modelled here by `OwnedRetry` and `IntakeDrain`, and the
worker's graceful shutdown under one deadline (every worker) by
`WorkerShutdown`, all bound to `e76a6133` (`CORRESPONDENCE-e76a6133-so3.md`). The late-cancel give-back added to
1.0.83 afterwards (the rehydration notice and the carried child digest of a queued prompt dropped by a cancel) is
modelled by `CarriedGiveBack`, bound to `bb162ed8` (`CORRESPONDENCE-bb162ed8-so5b.md`). The hydration-adjacent changes of this line
(a given-up hydration records an intake attempt in 1.0.83; the warm session is
dropped before the snapshot commit after an unsettled aborted run) are modelled
by `RehydrationNotice` and `SnapshotWarmDrop`, bound to `e76a6133`
(`CORRESPONDENCE-e76a6133.md`).

## 1. What the models cover

| Module | Models | Cases |
|---|---|---|
| `TurnLoop.tla` | The turn loop: a FIFO of mixed inputs (user, session, agent, answer, kickoff), batching and arrival order, the bootstrap boundary, cancellation tombstones, the queue capacity, timer accounting; finite-input progress | 5 (3 + 2 deliberate faults) |
| `TurnCommit.tla` | One turn across a crash and a retry: the snapshot key, a model call at most once, adoption of a saved result | 3 (1 hold, 1 fault, 1 limit) |
| `TimerGeneration.tla` | A due timer that waits behind a prompt, when the prompt's turn replaces or cancels the schedule: the old fire and the new schedule | 7 (including 2 comparisons) |
| `TimerHandoff.tla` | Release of an active timer for queued work and its restore when no turn runs (wait, cron, cron_at, budget and workspace gates) | 2 (1 hold, 1 fault) |
| `TimerInterrupt.tla` | A prompt that interrupts a wait or a cron or cron_at timer: the remaining time, `Math.round` to seconds, the release rule, a handling delay | 5 (including 3 comparisons) |
| `OpeningPrompt.tla` | Issue #513: the attempts of a session's opening prompt. An attempt can throw or return an error, before or after turn start. A gate can refuse it, and it can end in a lossy handoff. The model has two record steps: turn start's rule for a record without ids, and the hold path. It also has the bit `promptRecorded`, the session row's highest started turn, and a later repeat of the same text. Modes: `fix` (1.0.88), `returned` (the head `1dd04397`), `transcript` (the batch head before the first fix) and `first_only` (a later attempt that 1.0.87 or older built) | 25 (including 11 comparisons, 5 faults, 8 witnesses) |
| `TimerStarvation.tla` | People run before timers: progress with finite input, with gaps and with a continuous backlog | 4 (including 1 comparison) |
| `ChildDelivery.tla` | The pending digest of child updates: first report, rank of final and terminal updates, a cancelled carrier, the digest owner | 7 (including 1 fault and 2 comparisons) |
| `DeliveryIdentity.tla` | Client message ids and the 20-id recent window: duplicates, recency refresh, eviction, a session retry | 5 |
| `RehydrationNotice.tla` | The rehydration notice of a lossy hand-off: taken by a `shouldRehydrate` timer or an interrupting prompt, given back when its prompt is not queued in the same drain pass, carried across continue-as-new; a compact timer item keeps `shouldRehydrate`; in 1.0.83 a given-up hydration records an intake attempt and sends nothing | 11 (including 2 cases for the late-cancel fix) |
| `SnapshotWarmDrop.tla` | One turn's snapshot step: after a model run aborted following an unsettled turn-control failure, the warm session is dropped before the snapshot commit; a failed drop fails the attempt, which saves nothing and is retried | 7 |
| `OwnedRetry.tla` | 1.0.83–1.0.88: owned retry dispatch and thrown-key isolation, Workflow terminal failure reporting (`tf1`), and 1.0.88 retry exhaustion persistence (`ex1`: `blockedError`, durable `session.error`, parent failure notice, client status read, and later-success recovery) | 35 (including 14 faults, 2 comparisons, and 6 witnesses) |
| `IntakeDrain.tla` | 1.0.83: no continue-as-new while an intake write is due; one intake call per wake; the arrival flag is carried; a refused continue-as-new at the history cap fails the execution; no continue-as-new to an older version; 1.0.83 turns only on workers with the intake routing | 15 (including 5 faults, 1 comparison; 3 with 1.0.83 as the latest version) |
| `CarriedGiveBack.tla` | 1.0.83: a queued prompt that took the child digest and the rehydration notice carries them as markers; a cancel that drops it at dispatch, or in the same drain pass, gives them back: child entries merged by observation time and rank, nothing a later queued prompt carries, the notice only once; a `set_model` in the pre-dispatch sweep keeps the prompt queued | 33 (including 5 faults, 10 references to earlier code, 3 design limits) |
| `VersionHandoff.tla` | A live 1.0.82 session continues as new into 1.0.83: the KV FIFO prompt (no give-back markers), the pending prompt (plain, a returned error's retry, a thrown turn's retry with its key, a lossy hand-off with its notice), unread queue messages (prompts and a `set_model`; duroxide carries at most 100), the child digest, the notice and the cron schedule; an in-flight 1.0.82 history replays on its recorded version | 19 (including 6 faults, 3 design limits) |
| `RollingDeploy.tla` | A deploy that makes 1.0.83 the latest: duroxide has no version routing, so an old worker abandons a 1.0.83 item with backoff and fails it past 10 attempts; a stop-upgrade-start (recreate) deploy never reaches that | 2 |
| `DigestWindow.tla` | The child-update batch window with the late give-back: a given-back digest is delivered once, never after a newer entry, and no later than its entry's arrival plus the window; the digest's own turn runs only after queued prompts | 5 (including 1 fault) |
| `MergeRule.tla` | decide's prompt batching with the rule that a person's words never share a turn with an agent's or the runtime's prompt, decided by the sender (every runtime enqueue stamps one; a client cannot set one); a prompt with no sender that starts with a runtime header (a runtime prompt queued on 1.0.82, or a person's words quoting one) is of unknown author and merges with nothing | 15 (including 5 references to earlier code, 1 design limit) |
| `ForcedRefresh.tla` | A turn that ends with a forced continue-as-new (turning Workflows on in a session, `use_package`, loading or unloading an agent, a failed model switch) keeps everything the session holds, an intake write that is due included | 6 (including 3 faults) |
| `WorkerShutdown.tla` | Every worker: graceful shutdown under one deadline (drain, workspace release, release sweep, close). As written, each step is started even after the deadline, with a zero budget, and only its wait is abandoned, so later steps can overlap a still-running one and the close can cut a legacy upload; the sweep deletes only marked (committed) sessions' local copies and dehydrates unmarked legacy ones | 11 (including 2 faults, 1 comparison and 4 witnesses) |
| `RuntimeLoss.tla` | Issue #329: the Copilot runtime child behind a pooled client dies during a turn or between turns. The turn settles at the child's exit, not at the inactivity watchdog; the lost turn's local dir is not committed and its turn sentinel stays dirty, so the retry hydrates the last commit; the dead warm session and the dead client are dropped, so the retry starts a fresh runtime, on this worker or on another one; the turn commits when there are fewer deaths than attempts. Batch rl2 adds the store's head before the turn (none, legacy or versioned), the eviction sweep and the legacy publish paths (dehydrate and checkpoint) with the guard that refuses to publish a dir whose turn sentinel is dirty | 23 (including 4 faults, 7 comparisons and 5 witnesses) |
| `TurnCut.tla` | A runTurn attempt cut by a drain, a lost activity lock or a terminal cancel, and its retry under the same turnKey on any worker. The cut attempt is never saved; the retry never adopts a saved cancelled result (from an earlier release either) and runs from the last commit; a graceful shutdown keeps a cut session's workspace and dir; no legacy dehydrate, checkpoint or sweep publishes the cut files; a live worker reclaims a cut session whose retry ran elsewhere; a session that ends clears its mark. Modes: v0.6.0-0.8.15, 0.8.16/0.8.17, the branch before its review, and upgrades from either release | 26 (including 11 faults, 6 comparisons, 5 witnesses) |
| `SnapshotStore.tla` | Issue #317: one session across two workers against the shared epoch-0 blob (`none`, `legacy`, or `versioned` with version and ETag). Models `commitSnapshot` (`ifMatch` / `ifNoneMatch`), the turn preamble's choice of a warm, hydrated or fresh start, `hydrate`, `dehydrate`, `checkpoint`, idle sweep, drain sweep plus worker exit, and bounded lock loss under `known`, `absent` (404 `BlobNotFound`), and `failed` (error or non-`BlobNotFound` 404) probes across modes `main`, `pr499`, `item3` (the first pass), `pass2` (the second pass) and `fix` (the third pass). Batch ss2 adds a hostile environment (`Hostile`, `MaxEnvFaults`): an upload that lands while its reply is lost, a crash between two steps, a local delete or in-place extract that stops part-way (five code sites), and steps between a legacy path's probe and its upload; a local folder can be partial, with or without its sentinel, its marker and `workspace.yaml`; and six promises (`Inv_SavedTurnsKept`, `Inv_TurnBaseSaved`, `Inv_StoreNeverGoesBack`, `Inv_OnlyCopyNotDeleted`, `Inv_StoreNeverTorn`, `Inv_TurnSavedOnce`) Batch ss3 adds the hostile kind `reap` (a hydrate in three steps, `HydrateBegin`, `ReapRoot` and `HydrateInstall`: the sweep's reaper may take the temp root of a hydrate that still runs), the condition of a legacy upload (`CondLegacy`), and Mode `pass2`; in Mode `fix` the preamble's discard, a stale legacy probe and the reaper break no promise. Batch ss4 adds issue #520. The first turn on a reused session id is `FtTake`, `FtProbe`, `FtRow` and `FtEnter`. The store's conditional delete is `FtDiscardHead` and `FtDiscardDelete` for the blob store, and `FtDiscardFs` for the filesystem store (`Store`). The new modes are `pr525` and `d520`. The new hostile kinds are `cas-loop`, `key-change`, `fs-lock-lost` and `unlink-fail`. Five promises cover the discard: `Inv_DiscardKeepsSavedTurns`, `Inv_DiscardOnlyFound`, `Inv_DiscardedStaysGone`, `Inv_NoStaleWriteAfterDiscard` and `Inv_DiscardReportIsTrue` | 162 (63 holds, 14 fault-isolation holds, 20 comparisons, 14 deliberate faults, 37 witnesses, 4 design-limit witnesses, 10 findings) |

`SnapshotStore.tla` discharges `RuntimeLoss`'s assumption that the store head is known on every probe and `TurnCommit`'s assumption of the snapshot-store CAS and idempotency contract.

## 2. The code these models are bound to

At `198ad79a`, `packages/sdk/src/orchestration.ts` is a thin entry point; the
implementation is in `packages/sdk/src/orchestration/` and is selected by
`packages/sdk/src/orchestration-registry.ts`. Line numbers refer to
`198ad79a` (`git show 198ad79a:<path>`), not to the current head.

| Module | Code (`packages/sdk/src/orchestration/`) |
|---|---|
| `TurnLoop` | `queue.ts`: FIFO (`appendToFifo` 169, `popNextDispatchFifoItem` 234), `drain` 653-1156, `sweepMessagesBeforePromptDispatch` 1157-1297, `decide` 1387-1552; `turn.ts` `processPrompt` 357-769 |
| `TurnCommit` | `turn.ts`: `handleGenericRetry` 304-356 (`retryCount`, `thrownTurnKey`), the turn key and the snapshot 504-570 |
| `TimerGeneration` | `queue.ts` `nextTimerCandidate` 433-474, `releaseTimerForQueuedWork` 529-580; `turn.ts` `processTimer` 1648; `lifecycle.ts` timer state (`activeTimer` 713, 1146-1167) |
| `TimerHandoff` | `queue.ts` `releaseTimerForQueuedWork` 529-580 and `settleQueuedWorkAfterDecide` 618-652 (the restore of `interruptedWaitTimer` at 641) |
| `TimerInterrupt` | `queue.ts` 975-1060 (a prompt interrupts a wait, cron or cron_at timer; `interruptedWaitTimer`, `Math.round`); `lifecycle.ts` 1146-1167 |
| `OpeningPrompt` | `turn.ts` `retryContinueOverrides`, the turn input of `processPrompt`, the retry context of a returned error in `handleTurnResult`, the lossy handoff in `handleConnectionClosedRetry`, and the hold path (`heldPromptRecorded`, `holdForWorkspace`, the budget hold, the record in `stashBudgetRefusedPrompt`); `state.ts` `OwnedRetry.promptRecorded`; `session-proxy.ts` `recordsPrompt` in the prompt record step of `runTurn`, and `withOpeningRecord`; migration 0109, `cms_turn_start` |
| `TimerStarvation` | `queue.ts` `shouldRunQueuedWorkNow` 503-528 and `decide` 1387-1552 (people before timers) |
| `ChildDelivery` | `lifecycle.ts` 442-470 (the pending child digest); `agents.ts` 349-352 (the digest becomes ready); `queue.ts` `processPendingChildDigest` 1553 and `hasReadyPendingChildDigest` 475 |
| `DeliveryIdentity` | `state.ts` `RECENT_CLIENT_MESSAGE_ID_LIMIT = 20` 440, `touchRecentClientMessageIds` 485; `queue.ts` `duplicateClientMessageIds` 398-432 and the duplicate check in `drain` 933-945 |

Bound to `e76a6133` (`CORRESPONDENCE-e76a6133.md`):

| Module | Code |
|---|---|
| `RehydrationNotice` | 1.0.82 `orchestration/queue.ts`: `compactTimerItem` 97-112, `giveBackCarriedWork` 377-396, the carried record 1126-1135, the dispatch-time drops `decide-merge` 1365 and `decide-fifo` 1443; `orchestration/lifecycle.ts` `wrapWithResumeContext`, `dropCancelledPrompt` 413-421, the carry across continue-as-new; 1.0.83 `orchestration_1_0_83/turn.ts` 512 (a given-up hydration records an intake attempt) and 194-196 (the lossy hand-off) |
| `SnapshotWarmDrop` | `session-proxy.ts` 5244-5261 (the drop) and 5604-5611 (`runTurnCommit`); `managed-session.ts` 990-993, 1697-1741 (`takeUnsettledRun`); `session-manager.ts` 3633-3649 (`invalidateWarmSession`) |

Bound to `e76a6133` (`CORRESPONDENCE-e76a6133-so3.md`, which maps each module to the inventory rows H05, I05, I08, N01,
N02, N04-N07 and N10):

| Module | Code |
|---|---|
| `OwnedRetry` | `orchestration_1_0_83/state.ts` 255-410 (`ownedRetry`), 759-761; `queue.ts` 620-629, 749-760 (`releaseTimerForOwnedRetry`), 1495-1517 (`decide`); `turn.ts` 159, 194, 364, 549-553; `lifecycle.ts` 733-740 |
| `IntakeDrain` | `orchestration_1_0_83/queue.ts` 482-520, 797-812; `runtime.ts` 253-278, 303; `lifecycle.ts` 724-776; `intake-state.ts` 534-545; `intake-wiring.ts` 326, 584; `state.ts` 804; `orchestration-version.ts` 15, 33; `activity-routing.ts` 10-22, 93-128; `session-proxy.ts` 5778 |
| `WorkerShutdown` | `worker.ts` 1307-1404 (`gracefulShutdown`; `bounded` 1317-1338 starts every step and races it against the time left; workspace release 1374, release sweep 1394, stop 1403). Updated to `bb162ed8` in batch ws2 (`CORRESPONDENCE-bb162ed8-ws2.md`). At `3766b346` the same steps are at 1263-1360 (`bounded` 1273-1293, release sweep 1349-1358, stop 1359). The worker never asks the Copilot CLI to close a session (the close of DRR-3 `4d564f47`, DRR-3b `3432b239`, DR2-006 and D3-002 is reverted to main's behaviour by `d002b3ad`), so the release sweep is `sweepIdleSessions(1)` again, as at `bb162ed8`: it deletes the local copy of a committed session and uploads, then deletes, an unmarked legacy one (it now also forgets the session's in-memory turn state, which is not modelled). So the model's sweep and its `closeCut` limit (a legacy upload cut by the worker's `stop()`) are unchanged |

Bound to `bb162ed8` (`CORRESPONDENCE-bb162ed8-so5b.md`):

| Module | Code (`orchestration_1_0_83/`) |
|---|---|
| `CarriedGiveBack` | `queue.ts`: `markCarriedWork` 456 (called at 1346), `giveBackCarriedWork` 413 (same pass), `observedChronology` 485, `giveBackDroppedPromptWork` 506 (decide-merge 1589-1590, decide-fifo 1703-1705), `peekNextDispatchFifoItem` 259 and the sweep before the pop (1685-1690); `lifecycle.ts` `restorePendingChildDigest` 486-512 |

Bound to `f4ef5cd8` (`CORRESPONDENCE-f4ef5cd8-rl1.md`, on main `1f6af957`, 0.8.18; mode `"main"` is bound to main `ac86a39e`,
0.8.17, and `1f6af957` changes none of the code it models):

| Module | Code (`packages/sdk/src/`) |
|---|---|
| `RuntimeLoss` | `copilot-runtime-monitor.ts` (the spawn claim and the per-child exit watch 185-201); `session-manager.ts` `ensureClient` 1779-1781, `_startClient` 1847-1869, `_evictClient` 1872, `_onRuntimeLost` 1886, the warm-session drop 3503-3515; `managed-session.ts` the turn's race with the exit 4592-4605 and its catch 4917-4932; `session-proxy.ts` the transport-loss drop 5139-5152 and `snapshot_unpublished` 5462-5474; `session-lifecycle.ts` `runTurnPreamble` 248-365 and `runTurnCommit` 376 (the transport-loss skip 415-427); `orchestration/turn.ts` `handleConnectionClosedRetry` 128-213 (unchanged); `@github/copilot-sdk` 1.0.34 |

Bound to `0b338528` (`CORRESPONDENCE-0b338528-rl2.md`, which re-binds every rl1 row; mode `"main"` stays bound to
`ac86a39e`). The later commits `bc339020` (the control-bridge fence, review S5), `a62fc500` (a test), `d74443b0`
(these notes), `fc898539` (a merge of main), `a108c67d` (the canvas fence recheck) and `056eb496` (a merge of main
bringing in #405, whose model-step continuation races the same runtime-exit guard; it moves the cited
`managed-session.ts` lines, as the correspondence file records) change no modelled path:

| Module | Code (`packages/sdk/src/`) |
|---|---|
| `RuntimeLoss` (rl2) | `session-manager.ts` `sweepIdleSessions` 2209 (a locked or cut session is skipped 2224-2225; the committed marker 2252-2255 and the versioned probe 2262-2267 delete a cache; the guard deletes a dirty dir 2268-2273; otherwise the legacy dehydrate 2274-2277), `_legacyPublishBlocker` 3866, `_dehydrateUnlocked` 3870 (the guard 3889-3904), `checkpoint` 4418 (the guard 4425-4429); `session-proxy.ts` `snapshot_unpublished { reason: "dirty_turn" }` 6015-6038; `session-store.ts` the versioned fences of `dehydrate` 898-907 and `checkpoint` 964-971; the rl1 paths at their `0b338528` lines |

Bound to `e4cc41b7` (`CORRESPONDENCE-e4cc41b7-rltc.md`): the #382 branch with main #410 and the fixes of its second
review, so `RuntimeLoss` and `TurnCut` are checked in one head. The file also records the eight places where the fixes
meet each other and main.
`RuntimeLoss`'s mode `"main"` stays bound to `ac86a39e`. `TurnCut`'s other modes keep their tc2 bindings
(`CORRESPONDENCE-63024c6c-tc2.md`): `"main"` is `ac86a39e` (0.8.17; 0.8.18 changes no modelled code), and `"head"`, the
branch before its review, is `f9b958c1` (`CORRESPONDENCE-f9b958c1-tc1.md`).

| Module | Code at `e4cc41b7` (`packages/sdk/src/`) |
|---|---|
| `RuntimeLoss` | `session-manager.ts` `ensureClient` 1879, `_startClient` 1971-2008, `_evictClient` 2011, `_onRuntimeLost` 2025, `ensureClientForKey` 2312, `sweepIdleSessions` 2493 (`sweepOne` 2509; the cut skip only while draining 2514 and 2524; the committed marker 2546-2549 and the versioned probe 2550-2561 delete a cache; the guard deletes a dirty dir 2562-2568; otherwise the legacy dehydrate 2569-2573), the warm-session drop 3879-3890, `_legacyPublishBlocker` 4239-4242, `_dehydrateUnlocked` 4244 (the guard 4258-4280), `checkpoint` 4813 (the guard 4818-4824); `managed-session.ts` the exit race 4733-4741 and its catch 5110-5126; `session-proxy.ts` the transport-loss drop 5779-5789, `runBody` 6061-6096, `snapshot_unpublished` 6148-6196; `session-lifecycle.ts` `runTurnPreamble` 275-374 and `runTurnCommit` 403 (the transport-loss skip 463-475) |
| `TurnCut` | `session-lifecycle.ts` `runTurnCommit` 440-452 (the cancelled skip), `recoverAlreadyCommitted` 199-231 and `commitTurnSnapshot` 481-533 (`foreign_cancelled_winner` 512-533); `session-proxy.ts` `latchCancelled` 2198-2202 and `lockCut` 2206-2213 (read at every exit), `clearTurnCut` 2504 and 2527 (after the preamble), the drain cut 2023-2032 and 6069-6072, `turnSaved` 6140-6146; `session-manager.ts` `markTurnCut`/`clearTurnCut`/`isTurnCut`/`_drainKeepsCut` 4892-4918, `_legacyPublishBlocker` 4239-4242, the sweep's drain skip 2514 and 2524 and its clears 2542 and 2580, `releaseIdleWorkspaces` 4713, `destroySession` 4726 (its clear 4742); `worker.ts` 1323, 1448, 1516 and 1536 |

Bound to `c7a887ef` (`CORRESPONDENCE-c7a887ef-ss3.md`, on main `e72cfe00`; mode `"main"` is bound to `03c00d0d`, mode
`"pr499"` to `80526dcd`, mode `"item3"` to `368ceb32`, the first pass, whose own binding is `CORRESPONDENCE-c953b0eb-ss1.md`,
and mode `"pass2"` to `07da727c`, the second pass, whose own binding is `CORRESPONDENCE-07da727c-ss2.md`):

| Module | Code at `c7a887ef` (`packages/sdk/src/`) |
|---|---|
| `SnapshotStore` | `session-store.ts` `discardLocalDir` 60-83 (rename 69, delete 76), `removeLocalSessionDir` 87-89, `swapInSessionDir` 105-119 (old folder discarded 112, the root renamed into place 114), `legacyWriteLostError` 144-149, `extractSessionArchive` 578-601, and the `FilesystemSessionStore` steps `hydrateSnapshot` 942-1000, `hasVersionedSnapshot` 1011-1024, `dehydrate` 1027-1072, `writeLegacySnapshot` 1083-1096, `hydrate` 1099-1126, `checkpoint` 1129-1156; `blob-store.ts` `dehydrate` 242-341 (probe 256, fail-closed catch 266-273, layout check 282-293, upload 310, local delete 263 and 326), `hydrate` 350-400 (stale folder removed 366, temp root and swap 378-385), `checkpoint` 407-476 (probe 420, fail-closed catch 428-435, upload 454), `probeConditions` 485-487, `uploadLegacyTar` 496-518 (conditional `uploadFile` 505, lost write 507-516), `snapshotBlobName` 665-667, `headSnapshot` 691-700 (`isBlobNotFound` 1316-1319), `probeSnapshot` 703-706, `commitSnapshot` 709-834 (probe 738, conditions 759, upload 763-773, 409/412 retry 812-828), `hydrateSnapshot` 837-879 (swap 857); `session-manager.ts` `sweepIdleSessions` 2909-3058 (marker and `_legacyPublishBlocker` 2946-2947, fail-closed probe skip 2948-2967, local deletes 2988, 3002 and 3006, legacy dehydrate 3011, reaper 3035-3056 with `discardLocalDir` 3052), `dehydrate` 4791-4801, `_legacyPublishBlocker` 4813-4816, `_dehydrateUnlocked` 4819-5087 (pre-dehydrate checkpoint 4861, store dehydrate 5014), `hydrate` 5094-5104, `checkpoint` 5455-5469; `session-lifecycle.ts` `hasUsableSessionLayout` 173-175, `recoverAlreadyCommitted` 200-233, `resolveFromStore` 235-263, `runTurnPreamble` 276-378 (trust 299, probe 304, discard 343, warm rule 368-372) and `commitTurnSnapshot` 485-605 (marker 551-556, sentinel 558, transient retry 568-601); `snapshot-protocol.ts` marker and sentinel 196-240; `worker.ts` idle sweep 1366 and drain sweep 1579 |

## 3. Case taxonomy and expected results

`cases.tsv` lists all 437 cases with their module; `cases.json` gives each case
its `mode`, expected result, `meaning`, constants, invariants and properties.
`expected` is `PASS`, or `safety` or `liveness` when a violation is expected.

| Mode | Cases | Meaning |
|---|---|---|
| `reviewed`, meaning `confirmed` | 13 | The code as written holds the property (expected PASS). |
| `reviewed`, meaning `candidate-defect` | 7 | A counterexample to the code as written: a likely bug (7 cases for six likely bugs). |
| `reviewed`, meaning `design-limit` | 5 | A counterexample that shows a limit of the design (for example the bounded 20-id window, timers behind a continuous backlog, a model call that can repeat after a crash). |
| `deliberate` | 5 | A planned break of one protection, expected to fail (`fault.*`). |
| `comparison`, meaning `proposed-fix` | 8 | A proposed fix, model-checked only (expected PASS). |

Case ids are `<group>.<name>` with the groups `loop`, `turn`, `timer`,
`progress`, `delivery`, `child`, `fault` and `comparison`.

The 16 cases of `RehydrationNotice` and `SnapshotWarmDrop` (batch so2) use the same modes: `reviewed` holds and
witnesses, `comparison` cases for earlier code (1.0.82 without the intake record; main before the warm-session drop)
and a proposed fix, and `deliberate` faults that must fail (a send while hydrating; a commit before the drop; a
failed drop ignored). `rn.late-cancel` is a reviewed case expected to fail (a candidate defect, below).

The 35 cases of batch so3 add two modes: `design-limit` cases for 1.0.83 and the worker shutdown
(`id.e76a6133-refused`, `ws.legacy-cut`), and `impl` cases (`impl.rn-late-give-back-83`, `-live`) that model the
proposed late-cancel fix in 1.0.83 and are to be bound to the fix's commit once it is written. Comparisons model
1.0.82 (`comparison.or-1-0-82`, `comparison.id-1-0-82-swallow`) and the shutdown before its deadline
(`comparison.ws-no-deadline`). `cases.json` gives each so3 case the inventory rows it covers.

The 34 `CarriedGiveBack` cases and the two `impl.rn-late-give-back-83` cases come from batch so5b. `impl` cases are
bound to `bb162ed8`; `ref.*` cases model earlier code (`67fe212c`, `3eebc211`) and must fail; `cg.old-code*` model the
code before any give-back; design limits are the markers dropped for size and the accepted older-notice case.

The 15 `RuntimeLoss` cases (batch rl1) are `rl.*` holds (PASS), `comparison.rl-main-*` cases that model main
`ac86a39e` (meaning `code-main`) and must fail on the rule each names, `fault.rl-*` cases that remove one protection of
the fix, and `wit.rl-*` witnesses that show a recovery is reachable.

The 8 `RuntimeLoss` cases of batch rl2 use the same modes. `comparison.rl-pr-*` cases model the #376 code before
review M1's guard (`deb02556`, before the rebase `ce74d928`; meaning `code-before-fix`) and must fail; the `rl.*` holds and the `wit.rl-*`
witnesses run with the store's head set to none (a first turn), legacy or versioned, and the sweep and the legacy
publish paths turned on.

The 26 `TurnCut` cases are batch tc2's, which replaced tc1's 15. `tc.*` are the fix (`impl`, PASS), alone and as
worker B of an upgrade from 0.8.16/0.8.17 (`upgrade-main`) or v0.6.0-0.8.15 (`upgrade-old`). `comparison.tc-main*`
model 0.8.17: a lost lock drops the turn, and a shutdown keeps a drain-cut session but not one cut by a lost lock
before it. `comparison.tc-head*` model the branch before its review (`f9b958c1`): a legacy sweep publishes the cut
files once the retry's failed probe cleared the mark, a live worker never releases a cut session whose retry ran
elsewhere, and a destroyed session keeps its mark and dir. The eleven `fault.tc-*` each remove one protection and must
fail. The five `wit.tc-*` witnesses reach: the cut body returning before the shutdown's release; the upgrade residual
(after 0.8.17 saved the cancelled attempt, the retry on the fix runs the turn on top of it, or leaves it in the store);
an ordinary lost-lock cut; a shutdown after a lost-lock cut; and the live reclaim of a cut session. tc1's
`wit.tc-lingering-mark` is retired (`cases-retired.json`): the live sweep now reclaims that copy.

Batch tc3 adds three `comparison.tc-unsampled-*` cases (meaning `code-before-fix`) for the branch before its second
review (`e028109f`, Fault `"unsampled-exit"`, action `A1Unsampled`): an exit read the cancel poll's last sample, so a
lost lock or a terminal cancel it had not yet seen left the session unmarked. Each must fail: the shutdown releases
the cut files (`Inv_ShutdownKeepsCut`), a fatal exit's saved error is adopted (`Inv_TurnNotDropped`), or a live sweep
publishes the cut files (`Inv_NoAbortedHandOff`). The fix reads the cancellation at every exit, so `tc.safety` and
`tc.live` cover it.

The 26 `SnapshotStore` cases (batch ss1) follow the packet taxonomy: five `ss.*` holds (`impl`/`confirmed`, PASS,
covering empty, legacy, and versioned initial heads, permanent storage outage, and drain with surviving local disk),
six `ss.iso-*` fault-isolation holds (`impl`/`confirmed`, PASS, proving each fault breaks no other guard invariant),
four `comparison.ss-*` cases (two `code-main` reproducing direct and two-worker sweep overwrites; two `code-before-fix`
for PR #499 holding store safety while still swallowing sweep probe failures), six `fault.ss-*` deliberate faults
(`deliberate`/`deliberate`, safety), three `wit.ss-*` non-vacuity witnesses (`impl`/`witness`, safety), and two
`wit.ss-*` design-limit witnesses (`impl`/`design-limit`, safety).

Batch ss2 adds 37 `SnapshotStore` cases. Seventeen `ss.hostile-*` holds (`impl`/`confirmed`, PASS): Mode `fix` under a
lost reply, a crash, the four closed tear sites, and two hostile transitions at once, each from an empty store, a
legacy head, a versioned head with a stale unmarked folder, and an empty store with a local-only legacy folder; and a
stale probe on a versioned head. Five `open.ss-*` cases (`impl`/`candidate-defect`, safety) reproduce the two open
findings in Mode `fix`: a legacy upload after a stale probe, and the preamble's discard that stops part-way. Four
`comparison.ss-item3-tear-*` cases (`comparison`/`code-before-fix`, safety) reproduce the fixed finding on the first
pass's code, one per code site. `fault.ss-torn-local-replace` (`deliberate`, safety) with its isolation hold
`ss.iso-torn-local-replace` (PASS) removes the fix. Seven `wit.ss-*` witnesses (`impl`/`witness`, safety) reach each
hostile transition in Mode `fix`, and two more `wit.ss-*` design-limit witnesses (`impl`/`design-limit`, safety) show
that the store wins over an unmarked local folder and that a commit replaces a legacy blob that appeared during its
turn. The five ss1 holds also check the six promises now (`ss.drain-survives-exit` without `Inv_SavedTurnsKept` and
`Inv_StoreNeverGoesBack`, which are the two design limits of its starting state).

Batch ss3 has 31 `SnapshotStore` cases (27 added; 4 of the five `open.ss-*` cases of ss2 renamed, and the fifth,
`open.ss-tear-discard-published`, merged into `ss.hostile-tear-discard-none`). Fifteen `ss.hostile-*` holds
(`impl`/`confirmed`, PASS) in Mode `fix`: `ss.hostile-stale-probe-legacy`, `-local-only` and `-none` (a legacy upload after a
stale probe), `ss.hostile-tear-discard-none` and `-local-only` (the preamble's discard), four `ss.hostile-reap-*` (the
reaper), four `ss.hostile-pass3-*` (the three together) and two `ss.hostile-everything-*` (every hostile kind, two
hostile transitions). Seven `comparison.ss-pass2-*` cases (`comparison`/`code-before-fix`, safety) reproduce each gap
on the second pass's code. Three deliberate faults (`fault.ss-legacy-no-condition`, `fault.ss-reap-in-place`,
`fault.ss-torn-discard`; safety), each with its `ss.iso-*` isolation hold (PASS), remove one guard of the third pass
each. Three `wit.ss-*` witnesses (safety) reach a legacy upload that loses its condition, a reaped hydrate that
fails, and a slow hydrate that installs. Two ss2 groups changed: the four `ss.hostile-all-*` holds also turn on `tear-discard` and `reap`, and
`wit.ss-torn-left` runs on Mode `pass2`, because Mode `fix` leaves no partial folder to witness.

Batch ss4 has 73 `SnapshotStore` cases for issue #520. 24 `ss.d520-*` holds (`impl`/`confirmed`, PASS) are
the code of this pull request in Mode `d520`: 15 on the blob store and 9 on the filesystem store
(`ss.d520-fs-*`), from each thing that an earlier use of the session id can leave, and under each hostile kind. Two
`ss.hostile-cas-loop-*` holds run the commit's loop on Mode `fix`. `comparison.ss-pr525-unlink-swallowed-fs`
(`comparison`/`code-before-fix`, safety) reproduces the fixed defect on the pull request as published. 10
`find.ss-d520-*` cases (`impl`, safety) are six findings on the code as it is: 8 `candidate-defect` and
2 `design-limit`. 4 `comparison.ss-d520-*` cases (`comparison`/`proposed-fix`, PASS) check a proposed
fix each. 4 `fault.ss-*` deliberate faults (safety), each with its `ss.iso-*` isolation hold (PASS), remove
one guard of the discard each. 24 `wit.ss-d520-*` witnesses (safety) reach the discard, each refusal of its
conditions and each race. Every earlier `SnapshotStore` case gained the two new constants with the values of the code
it describes (`Store = "blob"`, `Proposed = "none"`); its state count did not change.

## 4. Results

Last full run: 2026-10-27 (about 43 s in all), TLC 2.19 (`-workers 1`, `-seed 1`,
Java 21, a limit of 120 s per case, heap 1.5 GiB), 8 modules and 38 cases. SANY
accepted all modules.

| Outcome | Cases |
|---|---|
| PASS | 21 (13 confirmed holds, 8 proposed fixes) |
| FAIL (a violation was found) | 17 |
| PARTIAL (timeout) | 0 |
| VOID | 0 |

Of the 17 FAIL cases, 12 describe the code of that commit: 7 point at likely
bugs (six bugs) and 5 show design limits. The other 5 are deliberate faults.
All 38 results matched their predictions. The runs explored 29,346 states in
all (10,820 distinct). The 7 likely-bug cases were reproduced in a code harness
at `198ad79a` (the real orchestration code with a fake durable context; one
case on a local worker with a scripted model; one case needs a 200 ms handling
delay in the harness); no test ran in a deployed cluster. Four design-limit
cases were confirmed by tests; `turn.model-call-once` was not run in code. The
proposed fixes were only model-checked.

A PASS holds only inside each model's small limits (a few inputs, one session,
one timer).

### Batch so2 (2026-11-08, bound to `e76a6133`)

16 cases, TLC 2.19, two workers, on an isolated machine: 16 of 16 as expected (7 PASS, 9 expected violations), no
PARTIAL, no VOID. The existing 38 cases were not run again: their code is unchanged.

One code finding: `rn.late-cancel` violates `Inv_NoticeAccounted` in 5 steps. After a lossy hand-off, a user prompt
interrupts a `shouldRehydrate` wait and takes the rehydration notice into its text; it is queued; it is cancelled at
its dispatch (`decide-merge` or `decide-fifo`). The give-back runs only within the drain pass that stashed the prompt,
so the notice is lost and the model is never told about the hand-off. This is the code of 1.0.82, which every session
runs (`orchestration/queue.ts` 1365, 1443), and of 1.0.83 (`orchestration_1_0_83/queue.ts` 1459, 1561). The proposed
fix, giving the notice back at those drops too, passes (`comparison.rn-late-give-back`). The defect is not yet
reproduced in code.

### Batch so3 (2026-11-08, bound to `e76a6133`)

36 cases (the 35 added here and `rn.late-cancel` again), TLC 2.19, two workers, on an isolated machine: 36 of 36 as
expected (13 PASS, 23 expected violations), no PARTIAL, no VOID. All four modules parsed. No new code finding.

- `OwnedRetry`, `IntakeDrain` and `WorkerShutdown` hold in their PASS cases (safety and liveness); each deliberate
  fault fails on its named invariant; the six witnesses are reached.
- `comparison.or-1-0-82` (the thrown key stays for the next turn) and `comparison.id-1-0-82-swallow` (a refused
  continue-as-new is swallowed and the history grows past the cap) show what 1.0.83 changes.
- `comparison.ws-no-deadline` fails `Prop_WorkerExits`: without the deadline a hung step blocks the exit.
- Design limit `id.e76a6133-refused`: the latest version is 1.0.82 at `e76a6133`, so a 1.0.83 session's first
  continue-as-new is refused by `assertIntakeContinueAsNewTarget` and fails the execution. Accepted as a known
  limit: 1.0.83 is unreleased and exists only behind the test gate; failing loudly is safer than a silent
  downgrade; unit tests cover the refusal (`orchestration-intake-1-0-83.test.mjs` 310-311, 475-476). Before 1.0.83
  becomes the default, make it the latest version and run `id.e76a6133-refused` again (then expected PASS).
- Design limit `ws.legacy-cut`: when the deadline cuts the dehydrate of an unmarked legacy session and the
  worker-local folder does not survive the exit, that session's local state is lost. Committed (marked) sessions
  stay recoverable in every case (`ws.committed`, `ws.live`). Accepted as a known limit: the default deadline is
  75 s (60 s drain, `PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS`, plus 15 s grace, `PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS`),
  below the worker pod's `terminationGracePeriodSeconds` of 90 s (`deploy/k8s/worker-deployment.yaml` 24); without
  the deadline Kubernetes killed a hung shutdown at 90 s and the same session could be lost. Keep the default
  deadline below the pod's grace period.
- `impl.rn-late-give-back-83` and `-live` pass: the proposed late-cancel fix in 1.0.83 (give the notice back at the
  dispatch cancels) keeps the notice and still delivers it. They model the fix, not written code; batch so5b binds
  them to `bb162ed8`.

### Batches so4b, so5 and so5b (2026-11-08, the late-cancel give-back in 1.0.83)

so4b (25 cases at `67fe212c`, the first give-back): 23 of 25 as expected; the 2 mismatches and 4 predictions were
code findings, all fixed in 1.0.83 in place:

- Two cancels lost a child's newest update: the second give-back counted the restored, older pending entry as newer
  (`restorePendingChildDigest` was called with no chronology). Fixed by ordering by `observedAtMs`.
- After one cancel, an older child entry or an older rehydration notice could reach the model after a newer one that a
  later queued prompt carried. Fixed by not giving back what a later queued prompt carries (for a child entry, only
  when the later one ranks at least as high, so a finish is never dropped for a later progress note).
- A `set_model` command in the pre-dispatch sweep continued as new while `decide` held the popped prompt, so the prompt
  and what it carried were lost. Main's 1.0.82 has the same shape (`orchestration/queue.ts` 1431, 1438; `lifecycle.ts`
  820) and keeps it as a known issue until the next live version. Fixed in 1.0.83 by sweeping before the pop.

so5 (33 cases at `3eebc211`): 32 of 33 as expected; the mismatch was the same-pass give-back restoring an older notice,
which blocked the newer one. Fixed in `b8aa360f` (the same-pass give-back leaves to a later stash prompt what it
carries).

ws2 (11 cases at `bb162ed8`, final review): `bounded` starts every step even past the deadline and abandons
only its wait, so after a late drain the workspace release, the release sweep and the close can run at the same
time, and the close can cut a legacy upload (its local copy stays). `WorkerShutdown` now models that; 11 of 11 as
expected: committed sessions stay recoverable, only marked copies are deleted, the worker exits; the legacy loss at
exit stays the accepted limit (`ws.legacy-cut`). A unit test records the same order of starts.

so5b (48 cases at `bb162ed8`, with the controller idle-wake model in `../workflow/idle-wake/`): 48 of 48 as
expected. Known limits, accepted: a marker dropped because the item would be too large cannot be given back; and when
an older queued prompt carries a rehydration notice, the pass's newer notice is kept back (the older notice is already
in that prompt's text, so the model is told once and nothing is lost).

### Latest-1.0.83 batch (2026-11-08)

Bound to `5d8eaa46` (handoff, rolling deploy, digest window, intake), `4ffbf909` (merge rule) and `91def26a`
(forced refresh); `CORRESPONDENCE-latest-1083.md` maps each model to code and gives the byte-identity of
every earlier binding at `91def26a`.

Runs, each case once, all as expected, no PARTIAL, no VOID:

| Run | Head | Cases | What it showed |
|---|---|---|---|
| design | none (before the code) | 26 | The hand-off and deploy models behave as designed. |
| interim | `5d8eaa46` | 29, and 202 earlier cases re-run | The hand-off keeps everything; the version checks above hold; with 1.0.83 latest its continue-as-new targets itself (the earlier limit that a 1.0.83 session failed at its first continue-as-new is closed); a stop-upgrade-start deploy passes and a rolling flip can fail a session. Two digest-window cases failed on a model error (the digest's own turn may not run before queued prompts); corrected and re-run. |
| digest window | `0b031b03` (comment-only change) | 5 | A given-back digest is delivered once, in order, within its window. |
| merge rule | `c9b23671` | 7 | The merge rule held only for prompts that carry a sender; two code findings: several agent and runtime prompts carried none, and a client event could set one. |
| merge rule, fixed | `2422c33e` | 8 | With every runtime prompt stamped and client senders dropped, a person's words never share a turn with another prompt. |
| final | `91def26a` | 17 | The forced continue-as-new keeps everything, an intake write that is due included; a prompt queued on 1.0.82 without a sender is told apart by its runtime header. |
| merge barrier | `4ffbf909` | 15 | With the barrier, a person's words never share a turn with another's prompt, also when they quote a runtime header or when runtime prompts queued on 1.0.82 are drained; at `91def26a` such quoted text merged with an agent's prompt (`ref.mr-91def26a-quoted-header`). |

Code findings from this batch, all fixed in 1.0.83: the registry entry for 1.0.82 had to point at the frozen code and
stamp its own version (checked before binding); agent and runtime prompts with no sender; a client-set sender; a
person's text with no sender that quotes a runtime header was taken for runtime traffic and could merge with an agent's
prompt (now of unknown author, a merge barrier).

Known limits, accepted:

- A rolling deploy that flips the latest version worker by worker can fail a session: an old worker that fetches a
  1.0.83 item backs off and, past 10 attempts (about 5 minutes), fails it. Deploy by stopping every worker, upgrading,
  then starting them (`rd.one-phase`, `rd.recreate`).
- A prompt queued on 1.0.82 and cancelled at its dispatch on 1.0.83 has no give-back markers, so what it took is not
  given back, as on 1.0.82 (`vh.legacy-late-cancel`).
- Duroxide carries at most 100 unread queue messages across a continue-as-new (`vh.carry-cap`).
- 1.0.82's `set_model` in the pre-dispatch sweep can still drop the prompt it popped, until that session moves to
  1.0.83 (`vh.82-sweep-set-model`).
- A parent agent's plain message queued on 1.0.82 without a sender still counts as a person's
  (`mr.legacy-parent-plain`).
- A forced continue-as-new can happen while an intake write is due; the carried intake state keeps the write, which
  the next execution makes (`wit.fr-forced-while-due`, `fr.live`). The rule that no continue-as-new happens while a
  write is due holds for the idle continue-as-new only.
- A given-back digest that holds only a newer entry waits out that entry's batch window (`dw.*`).

### tf1 (2026-11-10): a terminal turn failure reported to the Workflow (bound to 069eca30)

Runs (2026-11-10, TLC 2.19, two workers, 600 s per case): the design run, 63 of 63 as expected (the three findings of the code before the fix violate their liveness property; every fix case passes), and the run with the drop on success, 72 of 72 as expected.

The code binding of this fix (all three models) is `../workflow/orchestration/CORRESPONDENCE-tf1-069eca30.md`.

1.0.83 is changed in place (it is deployed nowhere). `OwnedRetry` gains `AllowExhaust` (the retry fails with its
retries spent: the turn is terminal and the session goes idle with an error) and `Report` (`"none"`: the code before
the fix; `"fix"`: a turn that carries a Workflow visit owes the store a failure report, a durable activity, carried
across continue-as-new); the actions `RetryExhausted` and `ReportSend`; the rules `Inv_NoReportBeforeTerminal`,
`Inv_ReportNotLost`, `Inv_ReportOnce` and `Prop_TerminalReported`; the faults `report-early` and
`drop-report-at-can`. `AllowLaterSuccess` (`LaterSuccess`): a later turn that succeeds while the report is owed drops
it, as `d3230de4` does; `or.terminal-report-later-success` checks `Prop_TerminalSettled` (sent or dropped) and a
witness shows the drop. Cases (batch tf1): `or.terminal-no-report` (the code before the fix: violated),
`or.terminal-report`, `or.terminal-report-safety-wait`, `-agent` (PASS), the two faults and a witness. `TurnLoop` is
unchanged: the report is an activity before the session idles, and it changes no queue order.

### Reverts at `3766b346` (2026-11-11): no Copilot CLI close, no fenced first start

`d002b3ad` removes the Copilot CLI session close and `ca1a86f8` the fenced first start; both return to main's
behaviour. No model, case or expected verdict changes, and no TLC run is needed: no model contains the CLI close
(`WorkerShutdown` is bound to `bb162ed8`, before it; see its row in section 2), and no model took the fenced start
(`../workflow/continued-session/CORRESPONDENCE-069eca30.md`).

Known limit, as on main (not modelled: no model contains the Sweeper): a first message starts the session's
orchestration, then updates its row (`state` running, `orchestration_id`), then enqueues. A Sweeper that read the
orchestration as NotFound and makes its final check anywhere from the first message's initial read of the live row and
lineage to its row update (before or after the start) finds the same row version and no `orchestration_id`, so it
soft-deletes the session; the update defeats the cleanup only if it lands before that final locked check. The row update that follows leaves `deleted_at`
set (`cms_update_session` does not write it). A 1.0.83 turn on a worker with the Workflow store reads the row's
deletion first and runs no model and no tool (review DR2-001, `session-proxy.ts` 2517-2535), so that first message is
dropped; a frozen version's turn, or a worker without the Workflow store, has no such guard. For a Workflow agent session the same guard is checked by
`fix.cc-dr2-001-*` and `impl.cc-final-live` in `../workflow/continued-session/`.

### Batch rl1 (2026-11-23, bound to `f4ef5cd8`): a Copilot runtime that dies (issue #329)

First run on 2026-11-23 at `936bd2a2` (main `45a01a81`). Re-run on 2026-11-24 after the rebase onto main `ac86a39e`
(0.8.17), with the code bound to `261ea6c7`: the same 15 results and the same state counts. #367 moved the bound
lines and did not change the modelled paths. Re-run again on 2026-11-24 after the rebase onto main `1f6af957` (#392,
0.8.18), with the code bound to `f4ef5cd8` (`261ea6c7` rebased): the same 15 results and the same PASS state counts.
`1f6af957` changes no modelled code: it gives a session without native tasks an empty `customAgents` list (session
configuration), which moves the later `session-manager.ts` lines by 4, and edits doc comments in `types.ts`
(`CORRESPONDENCE-f4ef5cd8-rl1.md`).

15 cases of `RuntimeLoss`, TLC 2.19 (tla2tools v1.7.4), Java 21, `-workers 2 -Xmx2g`, 300 s per case: 15 of 15 as
expected, no PARTIAL, no VOID. SANY accepted the module.

| Case | Result |
|---|---|
| `rl.safety`, `rl.live`, `rl.live-one-worker` | PASS (107, 107 and 63 distinct states) |
| `comparison.rl-main-torn`, `-dead-warm`, `-watchdog`, `-sentinel` | safety violation, as expected: main commits the torn dir, reuses the dead warm session, settles at the watchdog and clears the sentinel |
| `comparison.rl-main-live` | liveness violation, as expected: on one worker, main's retries reuse the dead warm session and the turn never commits |
| `fault.rl-commit-on-loss`, `-reuse-warm`, `-keep-dead-client`, `-no-exit-watch` | safety violation, as expected: each protection of the fix is needed |
| `wit.rl-turn-loss-recovered`, `-moved-recovery`, `-idle-loss-recovered` | witness reached, as expected |

Bounds: at most 4 attempts and 3 deaths, a death between turns allowed, at most one move to another worker; one
session and one turn after a committed one. Fairness: weak fairness on `Start`, `Finish`, `SettleOnExit`,
`SettleByWatchdog` and `Postamble`; deaths and moves are free.

Not covered: the orchestration's retry count and its lossy hand-off (`OwnedRetry`; the fix does not change them), a
runtime that hangs without exiting (it still settles at the 300 s watchdog), the bounded wait for the dead session's
destroy, a first turn with an empty store (batch rl2 covers it), a session that returns to the worker it left, and other sessions on the
same client (in main a single session's retry reaches its dead warm session before the pool, so the pool rule is
checked by `fault.rl-keep-dead-client`).

Not changed by the model, and reported with the fix: on one worker the lossy hand-off at `turn.ts` 165-213 resets
`retryCount` to 0, so a runtime that dies on every attempt is retried without end (each round a lossy hand-off). With
the fix a death no longer repeats by itself, because each retry starts a fresh runtime.

### Batch rl2 (2026-11-24, bound to `0b338528`): the legacy publish guard (review M1 of #376)

Batch rl1 left out a first turn with an empty store. There the eviction sweep found no committed marker and no
versioned snapshot, so it took the legacy path and archived the lost turn's dirty local dir over the store, after
the dehydrate activity had reported the turn unpublished (review M1). The legacy archive excludes the turn sentinel,
so the next hydration found a clean dir and resumed the torn turn. The fix, `_legacyPublishBlocker`, refuses every
legacy publish (the sweep, the dehydrate activity, the drain's dehydrate and the safety checkpoint) while the
session's turn sentinel is dirty; the sweep deletes such a dir and the store keeps its last commit
(`CORRESPONDENCE-0b338528-rl2.md`).

8 new cases of `RuntimeLoss`, run with the 15 of rl1 under the same settings (TLC 2.19, tla2tools v1.7.4, Java 21,
`-workers 2 -Xmx2g`, 300 s per case): 23 of 23 as expected, no PARTIAL, no VOID. SANY accepted the module. The rl1
cases keep their results and state counts. First run at `dd1029c6` on main `ac86a39e`; re-run on 2026-11-24 after the
rebase onto main `1f6af957`, bound to `0b338528` (`dd1029c6` rebased): the same 23 results, each violation on the same
invariant, and the PASS cases keep their state counts (an exhaustive search). A violation's or a witness's count is
where the two-worker search stopped, so it varies by a few states from run to run (9 of the 19 differ from the first
run; `comparison.rl-pr-sweep-publishes`, for example, gave 52, and five more runs gave 50 to 51, where one worker
gives 38 every time). The branch's later commits change no modelled path: `bc339020` adds the control-bridge fence
checks (review S5; an inline control-tool effect, not modelled), `a62fc500` adds a test, `fc898539` merges main,
`a108c67d` rechecks the fence before each canvas write (the same unmodelled effect) and `056eb496` merges main (#405;
its continuation races the same runtime-exit guard).

| Case | Result |
|---|---|
| `rl.first-turn-safety`, `rl.legacy-head-safety`, `rl.versioned-head-sweep-safety` | PASS (754, 446 and 248 distinct states) |
| `rl.first-turn-live` | PASS (754 distinct states; `Prop_TurnCommits`) |
| `comparison.rl-pr-sweep-publishes` | safety violation, as expected: before the guard the sweep publishes a lost first turn's dir over an empty store (`Inv_StoreNeverTorn`, 50 to 53 distinct states with two workers, 38 with one) |
| `comparison.rl-pr-publish-dirty` | safety violation, as expected: before the guard a dehydrate or checkpoint publishes a dirty dir over a legacy head (`Inv_StoreNeverTorn`, 43 distinct states) |
| `wit.rl-first-turn-swept`, `wit.rl-refused-publish-recovered` | witness reached, as expected: a swept dirty first turn and a refused publish both still lead to a commit |

Bounds: as rl1 (at most 4 attempts and 3 deaths, a death between turns, at most one move; no move in
`wit.rl-first-turn-swept`), with the sweep and the legacy publish allowed at any moment the session lock is free.

Not covered: the sweep's idle clock, a sweep with no session store, the drain's turn cut (a cut session is not
swept), the blob store's own steps (it keeps the same versioned fences as the filesystem store), and the rest of rl1's
list apart from the first turn. Other sessions on the killed runtime's client and a capture after the parent's
runtime died are covered by `runtime-loss.test.js` and `orchestration-composition-rebuild.test.js`, not by the
model.

### Batch tc2 (2026-11-24): a turn whose activity lock was lost

0.8.16 (#367) stopped saving a turn cut by the worker's drain. A turn whose lock was lost outside a drain was still
saved as `cancelled`, and its retry adopted that result, so the orchestration ended the turn without running it. The
fix never saves a cancelled attempt, never adopts a stored cancelled result, and marks the session cut until its retry
starts on this worker. The review of #382 added: a publish guard (`_legacyPublishBlocker`: a dirty turn sentinel or
the cut mark) on the legacy dehydrate, the checkpoint and the sweep (MF-1, MF-2); a sweep that skips a cut session
only while the worker drains, so a live worker reclaims it; a shutdown that begins after a lost-lock cut keeps the
session (SF-6); the mark cleared on destroy (SF-1) and only after the retry's preamble resolved the session; and
`foreign_cancelled_winner` when an older build's cancelled commit beats the retry (SF-2). `A1Cancel` and `SdBegin` are
not fair (review C-5), so `Prop_TurnRuns` asks only that a cut that happened leads to the retry running the turn.

Run (TLC 2.19, `-workers 2 -Xmx2g`, 300 s per case, every case under 10 s): 26 of 26 as expected. 5 PASS (`tc.safety`
and `tc.live`, 632 distinct states each, `tc.live` with `Prop_TurnRuns`, `Prop_LiveRelease` and `Prop_EndReclaims`
under the stated fairness; `tc.upgrade-main` 862; `tc.upgrade-old` 1,006; `comparison.tc-main-release` 842). 17
expected safety violations (`comparison.tc-main` `Inv_TurnNotDropped`; `comparison.tc-main-late-shutdown`
`Inv_ShutdownKeepsCut`; `comparison.tc-head` `Inv_NoCutPublish`; nine faults on their rules; the five witnesses on
their `W_*` predicates). 4 expected liveness violations (`comparison.tc-head-live` and `fault.tc-sweep-skip-undrained`
`Prop_LiveRelease`; `comparison.tc-head-end` and `fault.tc-no-destroy-clear` `Prop_EndReclaims`). 0 unexpected,
0 PARTIAL, 0 VOID. Every counterexample was read and fails for its intended reason.

Bounds: one session, one turn, one cut attempt and one retry; `Init` chooses a first or later turn, with or without
the lifecycle protocol, cut by a drain, a lost lock or a terminal cancel; full state space. Not covered: an attempt
that completes before its cancel lands, and the body's sends after a cancel (both unit-tested); a second retry and
the retry count; a retry on A beside B's, or a shutdown during it; a retry on A, or a terminal cancel, without the
lifecycle protocol; a worker restart or an in-process stop and start; the dehydrate and checkpoint activities apart
from the sweep, whose publish rule they share.

### Both fixes together (bound to `e4cc41b7`, 2026-11-30)

`e4cc41b7` holds `RuntimeLoss` (#376) and `TurnCut` with main #410 and the fixes of #382's second review.
`CORRESPONDENCE-e4cc41b7-rltc.md` binds every rl2 and TurnCut row to this head and records the eight places where the
fixes meet each other and main. In each, a RuntimeLoss scenario reduces to rl2's binding and a TurnCut scenario to
tc2's. The review found exits that read the cancel poll's last sample instead of the cancellation itself; batch tc3
models that code (above) and the fix (every exit reads it), which needs no new rule.

Run of the whole folder (TLC 2.19, tla2tools v1.7.4, Java 21, `-workers 2 -Xmx2g`, 300 s per case, the longest case
6 s, about 6 minutes in all): SANY accepted all 21 modules; 236 of 236 as expected. 89 PASS, 137 expected safety and 10
expected liveness violations, each on the rule its case names; 0 unexpected, 0 PARTIAL, 0 VOID. The PASS state counts
are unchanged (for example `rl.first-turn-safety` 754, `tc.safety` 632, `tc.upgrade-old` 1,006).

Not covered, beyond rl2's and tc2's lists: an attempt that both loses its Copilot runtime and is cut (no model has
both events; the code skips its commit as cut, after dropping the dead warm handle); the idle stop and shell
cancellation (no model has a client pool or tool shells); the witness filter of an unsaved preceding turn (TH-2) and
the lost-conversation record of a cancelled Workflow attempt (TH-5), which tests cover. A release cut from main
before #382 lands is not a mode of `TurnCut`.

### `SnapshotStore` (batch ss1, bound to `c953b0eb`, 2026-12-12)

Issue #317: fail-closed snapshot probing across `SessionBlobStore` (`dehydrate`, `checkpoint`, `headSnapshot`
`BlobNotFound`) and `SessionManager.sweepIdleSessions` (checking `_legacyPublishBlocker` before probing so dirty/cut
unmarked dirs reclaim locally without probing), plus versioned `commitSnapshot` conditional writes (`ifMatch` /
`ifNoneMatch`), `hydrate`, drain sweep with worker exit, and bounded lock loss across two workers.

Run (TLC 2.19, tla2tools v1.7.4, Java 21, `-workers 2 -Xmx2g`, 180 s per case, every case under 9 s): SANY accepted
`SnapshotStore.tla`; 26 of 26 as expected. 12 PASS (`ss.safety-none` 21,587 distinct states; `ss.safety-legacy`
255,829; `ss.safety-versioned` 30,711; `ss.outage-safe` 105; `ss.drain-survives-exit` 101,755;
`comparison.ss-pr499-store-safe` 380,890; and all six `ss.iso-*` fault-isolation cases up to 754,984 distinct states)
and 14 expected safety violations (`comparison.ss-main-overwrite` `Inv_VersionedNeverReplaced`;
`comparison.ss-main-sweep-overwrite` `Inv_NoSweepOverwrite`; `comparison.ss-pr499-sweep-swallows`
`Inv_SweepSkipsFailedProbe`; six `fault.ss-*` deliberate faults each breaking its own guard invariant; three `wit.ss-*`
non-vacuity witnesses; and two `wit.ss-*` design-limit witnesses). 0 unexpected, 0 PARTIAL, 0 VOID.

Bounds: one session, two workers, `MaxCommits` 1 (2 from empty store), `MaxStarts = MaxCommits + 1`, `MaxLegacyOps = 1`,
`MaxSweeps = 2`, at most one bounded lock loss. Not covered: optional item 4 conditional legacy uploads, epoch `>= 1`
chains (versioned-only), multi-session interference, and wall-clock eviction timers.

### `SnapshotStore` (batch ss2, bound to `07da727c`, 2026-12-12): the hostile environment

Issue #317, second pass. The ss1 model was built from the issue's repro. Batch ss2 states six promises to the user as
invariants (a saved turn is never lost; a turn starts only from saved content; no write replaces the store's content
with content that does not build on it; the only copy is not deleted; the store never holds a copy of a partial folder;
a turn is saved at most once) and adds the transitions that the repro did not need. `CORRESPONDENCE-07da727c-ss2.md`
maps each action to the code.

Run (TLC 2.19, tla2tools v1.7.4, Java 21, `-workers 2 -Xmx2g`, 900 s per case, the longest case 112 s): SANY accepted
`SnapshotStore.tla`; 63 of 63 as expected, the 26 ss1 cases included. 30 PASS (`ss.safety-none` 45,149 distinct states;
`ss.safety-legacy` 410,580; `ss.safety-versioned` 38,410; `ss.outage-safe` 153; `ss.drain-survives-exit` 298,132;
`comparison.ss-pr499-store-safe` 615,141; the seven `ss.iso-*` cases up to 12,583,896; the seventeen `ss.hostile-*`
cases up to 10,144,787 in `ss.hostile-all-legacy`) and 33 expected safety violations. 0 unexpected, 0 PARTIAL, 0 VOID.
The ss1 counts changed because the model has more history variables and one more step between a legacy probe and its upload.

| Transition | Result |
|---|---|
| An upload lands and its reply is lost (the versioned commit, the legacy dehydrate) | No promise breaks: `ss.hostile-reply-lost-*` PASS. The retry, or the next attempt, finds its own turn key in the store (`wit.ss-recovered-by-turn-key`) |
| A crash after the commit landed (before or after the marker), after a dehydrate's upload, or inside a hydrate's replace | No promise breaks: `ss.hostile-crash-*` PASS |
| A local delete or in-place extract that stops part-way | Finding F1. On the first pass's code each of four sites fails `Inv_TurnBaseSaved` (`comparison.ss-item3-tear-swap`, `-tear-extract`, `-tear-delete`, `-tear-sweep`): the partial folder has no sentinel and still has `workspace.yaml`, so the next turn starts warm on it. With the rename-first delete, `ss.hostile-tear-*` and `ss.hostile-all-*` PASS. The fifth site, the preamble's discard in `session-lifecycle.ts`, is open (F1b): `open.ss-tear-discard-none`, `-local-only` (`Inv_TurnBaseSaved`) and `-published` (`Inv_StoreNeverTorn`) |
| Steps between a legacy path's probe and its upload | Finding F2, item 4 of #317, open: `open.ss-stale-probe-legacy` fails `Inv_NoSweepOverwrite` on the sweep's path, and `-local-only` fails `Inv_VersionedNeverReplaced`. A probe that saw a versioned head never uploads (`ss.hostile-stale-probe-versioned` PASS) |

Design limits found without a hostile transition: `wit.ss-store-wins-over-local` and
`wit.ss-legacy-upload-under-fresh-turn`. A model error of this pass, corrected before this run: the warm rule first
compared the folder's content with the head; the code compares the marker's hash, so `comparison.ss-item3-tear-swap`
passed where it had to fail. `localHash` corrected it.

Bounds: as ss1, and `MaxEnvFaults` 1 per hostile case (2 in `ss.hostile-all-*`). Not covered: a fix for item 4;
`FilesystemSessionStore`; epoch `>= 1` chains; more than one session; eviction timers; whether the Copilot runtime
resumes a partial folder (the model assumes that it does).

### `SnapshotStore` (batch ss3, bound to `c7a887ef`, 2026-12-12): the three gaps

Issue #317, third pass. Batch ss2 left two findings open (F1b: the preamble's discard; F2: item 4, a legacy upload after
a stale probe) and one code risk that its model-to-code review found (the sweep's reaper against a hydrate that still
runs). The third pass fixes all three in the code and in Mode `fix`; Mode `pass2` keeps the second pass's code, so each
gap is still reproduced. No promise changed; `Inv_TurnBaseSaved` also says now that a hydrate that reports success leaves
a whole copy. `CORRESPONDENCE-c7a887ef-ss3.md` maps each action to the code.

A slow hydrate is three steps in the model: `HydrateBegin` (download and extract into a temp root), any steps of the
other worker, and `HydrateInstall`. `ReapRoot` may take the root in between. The first form of this batch made the reap
and the install one step with a fixed outcome; the review of the third pass (round 1, on `80f71585`) found that this hid
a race in the code, where the reaper and the install renamed two different directory entries. The code now renames one
entry in both, and the model has the steps. Round 2 of that review changed two details: a root that was taken has both
outcomes of the code (the old folder stays, or no folder stays), and the flags of a hydrate are set when it returns.

Run (TLC 2.19, tla2tools v1.7.4, Java 21, `-workers 2 -Xmx2g`, 2,400 s per case, the longest case 807 s): SANY accepted
`SnapshotStore.tla`; 89 of 89 as expected, the 58 cases of ss1 and ss2 included. 48 PASS (`ss.safety-none` 45,149 distinct states; `ss.safety-legacy` 410,580; `ss.safety-versioned` 38,410; the ten
`ss.iso-*` cases up to 12,583,896; the 32 `ss.hostile-*` cases up to 37,732,727 in `ss.hostile-everything-legacy`, with
`ss.hostile-all-legacy` at 22,796,760, `ss.hostile-stale-probe-legacy` at 730,996, `ss.hostile-reap-legacy` at 1,722,326
and `ss.hostile-tear-discard-none` at 45,149) and 41 expected
safety violations. 0 unexpected, 0 PARTIAL, 0 VOID. The 48 passing runs are exhaustive; a run that is expected to fail
stops at its counterexample.

| Gap | Result |
|---|---|
| F1b: the preamble's discard of an untrusted folder stops part-way | Mode `pass2`: `comparison.ss-pass2-tear-discard-none` and `-local-only` fail `Inv_TurnBaseSaved`, `-published` fails `Inv_StoreNeverTorn`. Mode `fix`: the discard moves the folder away with one rename (`AtomicDiscard`), `DiscardTear` cannot fire, and `ss.hostile-tear-discard-*` PASS. `fault.ss-torn-discard` removes the guard and fails `Inv_TurnBaseSaved` |
| F2 (item 4): steps between a legacy path's probe and its upload | Mode `pass2`: `comparison.ss-pass2-stale-probe-legacy` fails `Inv_NoSweepOverwrite`, `-local-only` fails `Inv_VersionedNeverReplaced`. Mode `fix`: the upload carries the probe's condition (`CondLegacy`); a head that changed makes it fail and nothing is written (`wit.ss-legacy-condition-lost`); `ss.hostile-stale-probe-*` PASS. `fault.ss-legacy-no-condition` removes the condition and fails `Inv_VersionedNeverReplaced` |
| The reaper takes the temp root of a hydrate that still runs (hostile `reap`) | Mode `pass2`: the reaper deletes inside the root in place and the hydrate installs a partial folder and reports success; `comparison.ss-pass2-reap-swap` and `-reap-extract` fail `Inv_TurnBaseSaved`. Mode `fix`: the reap and the install are renames of one entry (`ReapByRename`); a root that was taken makes the install fail (`wit.ss-reaped-hydrate-failed`), and a root that was not taken installs whole (`wit.ss-slow-hydrate-installed`); `ss.hostile-reap-*` PASS. `fault.ss-reap-in-place` removes the guard and fails `Inv_TurnBaseSaved` |
| All together | `ss.hostile-pass3-*` (the three kinds of this pass), `ss.hostile-all-*` (every kind but `stale-probe`, two hostile transitions) and `ss.hostile-everything-*` (every kind, two hostile transitions) PASS |

Bounds: as ss2; `MaxEnvFaults` 0 for the `stale-probe` cases, 1 per other hostile case, 2 in `ss.hostile-all-*` and
`ss.hostile-everything-*`. Not covered: liveness of a hydrate that needs more than the reap age (it fails and is
retried); two legacy copies with different content (last writer wins); two processes that share one local session
folder and run the same session at once; the `FilesystemSessionStore`'s own steps (it uses the same local-folder
functions, its legacy write runs under its CAS lock, and the limits of that lock are not modelled); a session reset;
epoch `>= 1` chains; more than one session; eviction timers; whether the Copilot runtime resumes a partial folder (the
model assumes that it does).

### `SnapshotStore` (batch ss4, bound to `0d7b8b2b`, 2026-12-13): the conditional delete of issue #520

**Result.** With one turn key per turn, the new delete removes no turn that this session saved, in both stores.
The model found one code defect in the pull request as published, and it is fixed: the filesystem store's delete
reported a delete that it did not make. The model also has six findings that stay open as `find.*` cases. Two of
them can lose a saved turn on the blob store; both exist on main and are known or follow-ups.

| What the model shows | Blob store (production) | Filesystem store |
|---|---|---|
| The delete removes no saved turn of this session | Holds with one turn key per turn. Fails after a key change (finding F18 of `TurnConsistency`) | The same; it also fails when the store's lock is lost (issue #527) |
| A first turn's save does not replace another attempt's save of the same turn | **Fails** (`find.ss-d520-stale-base-*`; on main too) | The same commit rule; a test shows it |
| A write that looked at the store before the delete cannot land after it | Holds: the upload's condition fails | **Fails**: the old-format write lands (`find.ss-d520-stale-legacy-write-fs`) |
| The delete tells one old-format snapshot from another | No. No saved turn is lost this way in the model | No. The same |
| A delete that is reported was made | Holds | Holds since the fix |

#### Background

A session id can be used again: a restarted system session keeps its id, and a client can reuse one. The stored
snapshot of the earlier use is then still in the store. The first turn (turn index 0) of the new use starts an empty
conversation. Pull request `#525` makes that first turn delete the old snapshot with a new store operation,
`discardSnapshot`. Before, the first turn's open deleted whatever was stored, with no condition.

| Name | Meaning |
|---|---|
| Found snapshot | What the first turn's start saw in the store: nothing, an old-format snapshot, or a version with its turn key |
| Old-format (legacy) snapshot | A snapshot without a version and a turn key. The legacy checkpoint and dehydrate paths write it |
| Turn high mark | A number in the session's row: the highest turn index that has started |
| Save base | The stored version that a turn's save builds on. The store accepts the save when its head is at that version |
| Earlier use | The conversation that the session id had before. In modes `pr525` and `d520` the initial store head and the initial local folder belong to it |

#### The modelled steps

One first turn is these steps. Other steps of either worker can run between any two of them.

| Step | Model action | What it does |
|---|---|---|
| 1 | `FtTake` | An attempt takes the first prompt under the orchestration's lock |
| 2 | `FtProbe` | The preamble reads the store and records the found snapshot. It restores it into the local folder. A save under the turn's own key is restored and returned: no body, no delete |
| 3 | `FtRow` | The attempt removes the local folder and reads the session's row. A turn high mark above 0 means a later turn has started: no delete |
| 4a | `FtDiscardHead` | Blob store: the delete's own HEAD. It compares version and turn key with the found snapshot (`SameAsFound`) |
| 4b | `FtDiscardDelete` | Blob store: the DELETE, with `If-Match` on the ETag of that HEAD |
| 4 | `FtDiscardFs` | Filesystem store: the compare and the unlinks as one step under the store's lock |
| 5 | `FtEnter` | The open creates an empty conversation. The turn start writes the turn high mark. The save base stays what step 2 returned |

The filesystem store is new in this model (`Store = "fs"`): its commit and its discard each check and write in one
step, and its old-format write checks only that no versioned snapshot is stored. Mode `pr525` is the pull request as
published (`bcca8481`); Mode `d520` is this head.

#### The promises

Each invariant states one promise to the user. The earlier promises of this model (saved turns kept, the store never
goes back, a turn saved once, and the others of batches ss1 and ss2) are checked in the same cases.

| Invariant | Promise | Blob | Filesystem |
|---|---|---|---|
| `Inv_DiscardKeepsSavedTurns` | A discard never removes a snapshot that a turn of this session saved. That covers another attempt's save of the same turn and a later turn's save | PASS; fails after a key change (`find`) | PASS; fails after a key change and under `fs-lock-lost` (`find`) |
| `Inv_DiscardOnlyFound` | A discard removes only the snapshot that its turn's start found, not a newer copy with the same version and key | Fails for old-format snapshots (`find`) | Fails for old-format snapshots (`find`) |
| `Inv_NoStaleWriteAfterDiscard` | No write whose probe is older than the discard brings the earlier use's conversation back | PASS | Fails (`find`) |
| `Inv_DiscardedStaysGone` | After a first turn's discard, the store never holds the earlier use's conversation again | Fails (`find`) | Fails (`find`) |
| `Inv_DiscardReportIsTrue` | A discard that reports a delete has removed the snapshot | PASS | PASS since the fix |
| `Inv_SavedTurnsKept`, `Inv_TurnSavedOnce` (batch ss2) | A saved turn stays saved, and a turn is saved once | Fail on a reused id whose earlier use stored a version (`find`) | PASS in the model |

#### The defect that the model found, and its fix

**The filesystem store's discard reported a delete that it did not make.** It dropped every unlink error and returned
true. The fix (`session-store.ts`, `UnlinkThrows`) unlinks the archive that the head names, then the head file. Any
error other than "no such file" throws: the attempt fails and is retried, as with the blob store. An epoch chain gets
the same rule. `comparison.ss-pr525-unlink-swallowed-fs` reproduces the defect (`Inv_DiscardReportIsTrue`);
`ss.d520-fs-hostile-unlink-fail-*` pass with the fix.

#### Findings that stay open

| Case | Store | What happens | Violated | Status |
|---|---|---|---|---|
| `find.ss-d520-stale-base-blob`, `-loop-blob` | Blob in the model; the same rule in both stores | A first turn keeps the version of the snapshot it deleted as its save base. Its save replaces another attempt's save of the same turn. Example below | `Inv_SavedTurnsKept`, `Inv_TurnSavedOnce` | On main too. Follow-up; two proposed fixes are checked |
| `find.ss-d520-key-change-blob`, `-fs` | Both | The first prompt is sent again under a new turn key and saved. A stale attempt under the first key finds that save under "another key" and deletes it | `Inv_DiscardKeepsSavedTurns` | Finding F18 of `TurnConsistency`, shown at the store. Known follow-up |
| `find.ss-d520-legacy-alias-blob`, `-fs` | Both | Review point 1. Between the turn's start and its delete, another worker uploads an old-format snapshot again. The delete removes that newer upload: both have no version and no key | `Inv_DiscardOnlyFound` | Design limit. Follow-up |
| `find.ss-d520-stale-legacy-write-fs` | Filesystem | Review point 2. A checkpoint looks at the store, the first turn deletes the old snapshot, and the checkpoint's write lands after it. The earlier use's conversation is stored again | `Inv_NoStaleWriteAfterDiscard` | Follow-up; related to issue #527 |
| `find.ss-d520-earlier-comes-back-blob`, `-fs` | Both | A worker still holds a clean folder of the earlier use. After the delete its checkpoint or the idle sweep finds nothing stored and uploads that folder | `Inv_DiscardedStaysGone` | Follow-up (finding F17 of `TurnConsistency`, a second way) |
| `find.ss-d520-lock-lost-fs` | Filesystem | The discard stalls after its compare. The store's lock is taken from it after 60 seconds. Another attempt saves the turn. The discard's unlinks remove that save | `Inv_DiscardKeepsSavedTurns` | Issue #527 |

**The stale save base.** Example, with an earlier use that stored version 1:

| Step | What happens | Store |
|---|---|---|
| 1 | Attempt A of the first prompt finds version 1 of the earlier use and deletes it. A keeps "version 1" as the base of its save | Nothing |
| 2 | A loses its lock. Attempt B takes the prompt, finds nothing stored, runs it and saves version 1. The user gets B's reply | Version 1: B's turn |
| 3 | A saves. The store holds version 1, which equals A's base. A's save passes as the next version | **Version 2: A's turn. B's saved turn is gone** |

The trace needs an earlier use that stored exactly version 1, a lost lock, and A's save after B's. It is on main too:
there the first turn's delete had no condition, and the base was the same. The pull request does not fix it. A test
shows it with `it.fails` in `refused-resume-keeps-snapshot.test.js`. Two proposed fixes pass every promise in the
model:

| Proposed fix | Case | What it does | Cost |
|---|---|---|---|
| Base 0 | `comparison.ss-d520-first-base-0` | A first turn's save base is 0. A finds B's save under its own key and adopts it | A first turn on a reused id then saves version 1, not the earlier version plus 1. An existing test of main expects the latter |
| A commit that expects no stored snapshot | `comparison.ss-d520-commit-no-head` | The first turn's commit says so. A stored snapshot under its key is adopted, any other is a conflict | A new field of the commit's input, in both stores. The version numbers stay |

**Old-format snapshots (review point 1).** The model answers the question whether this can lose saved turns: in the
model it cannot. `Inv_DiscardKeepsSavedTurns` passes in every `ss.d520-*` hold that starts from an old-format
snapshot. Those are the configurations where `find.ss-d520-legacy-alias-*` fails `Inv_DiscardOnlyFound`. Under a first
turn, an old-format snapshot in the model is always a copy of the earlier use's conversation: this session has saved
no turn yet, and a save of this turn is versioned. So the delete removes a second copy of what it was meant to remove.
The model does not cover a session of an older build that saves only old-format snapshots.
`comparison.ss-d520-found-etag` shows the proposed fix (the turn's start keeps the ETag, and the delete compares it):
`Inv_DiscardOnlyFound` passes. That fix would keep the newer upload, and the next turn would restore the earlier
use's conversation from it.

**Why the earlier use can come back.** The delete removes the store's copy. It does not remove a clean folder that
another worker holds. When the first turn then saves its turn, that save replaces what came back, or stops at it.
When the first turn saves nothing (a stopped turn), the next turn restores the earlier use's conversation. The blob
store refuses an upload whose probe saw the snapshot that the delete removed
(`wit.ss-d520-legacy-lost-after-discard`). It cannot refuse an upload whose probe is newer than the delete.
`comparison.ss-d520-fs-legacy-bound` shows that a filesystem write bound to its first check closes review point 2.

#### The hostile environment, and where each race is reached

| Race or failure beside the discard | Witness case |
|---|---|
| The discard happens (blob, filesystem) | `wit.ss-d520-discard-landed`, `-discard-landed-fs` |
| The compare refuses it: the store holds another snapshot | `wit.ss-d520-compare-refused`, `-compare-refused-fs` |
| A second worker's first turn deleted the snapshot first | `wit.ss-d520-found-gone`, `wit.ss-d520-twin-first-attempts` |
| The DELETE is refused (gone or changed); a versioned commit landed between HEAD and DELETE | `wit.ss-d520-etag-refused`, `wit.ss-d520-lost-to-commit` |
| An old-format upload landed between HEAD and DELETE | `wit.ss-d520-lost-to-legacy` |
| A later turn has started | `wit.ss-d520-skipped-later-turn` |
| The DELETE fails; its reply is lost; the repeated DELETE finds nothing | `wit.ss-d520-delete-failed`, `wit.ss-d520-reply-lost`, `wit.ss-d520-retry-refused` |
| A crash between the steps; the retry makes the discard | `wit.ss-d520-crash-in-first-turn`, `wit.ss-d520-discard-after-crash` |
| An upload from before the discard loses its condition | `wit.ss-d520-legacy-lost-after-discard` |
| A hydrate beside the discard | `wit.ss-d520-hydrate-beside-discard` |
| The idle sweep probes beside the first turn, and uploads after the discard | `wit.ss-d520-sweep-beside-first-turn`, `wit.ss-d520-sweep-upload-after-discard` |
| A commit's write loses its condition; its loop probes again | `wit.ss-d520-cas-looped`, `wit.ss-d520-cas-reprobed` |
| The first prompt is sent again under a new key | `wit.ss-d520-key-changed` |
| The filesystem lock is lost; an unlink fails | `wit.ss-d520-fs-lock-lost`, `wit.ss-d520-unlink-failed` |

Four deliberate faults remove one guard each, and each breaks its own promise: `fault.ss-discard-no-compare`,
`fault.ss-discard-no-etag` and `fault.ss-discard-no-row-check` break `Inv_DiscardKeepsSavedTurns`;
`fault.ss-discard-swallow-unlink` breaks `Inv_DiscardReportIsTrue`. Their `ss.iso-*` holds pass with the invariants
that the fault does not reach.

#### The independent review

A model of another family (GPT-6.2 Sol, read only) checked the model against the code step by step.

| Reviewer's point | What was done |
|---|---|
| The stale-write promise checked the upload's condition, not the order of probe and discard | Accepted. The promise now flags every old-format probe that is older than a discard (`OldFlag`). An upload after a create and a second discard needs three holders of the folder: listed under "Not modelled" |
| A stale first attempt can delete a save under a new key at the same turn index | Accepted. New hostile kind `key-change` and the `find.ss-d520-key-change-*` cases |
| A restore under the turn's own key can end as a restored start, not as "already saved" | Not a step of the discard: the discard refuses its own key before any store call. Listed under "Not modelled" |
| Fused steps hide interleavings | The fused steps are listed in the module's header, each with the reason that it changes no verdict. The row read can now fail in both stores |
| The old-format alias claim was too wide; the report check could not fail in Mode `d520` | The claim is narrowed to the model's bounds. An unlink failure now has both outcomes: the snapshot stays, or it is gone |
| After a lost lock the code unlinks the paths that it captured, one by one | The model removes what is stored at that moment. The correspondence file states the difference |
| The unlink fix covered only epoch 0 | Accepted. The code applies the rule to an epoch chain too, with a test |
| Three witnesses stopped short | Two stronger witnesses added (`wit.ss-d520-cas-reprobed`, `wit.ss-d520-sweep-upload-after-discard`) |
| The base-0 fix | The reviewer agreed with its withdrawal and prefers the commit that expects no stored snapshot |

The reviewer's verdict was "changes required". It reviewed the first version of this batch. The points above were applied or answered, and every case ran again after that. No second review round was run.

#### The run

TLC 2.19, two workers, 2,400 s per case, on the builder pod, 2026-12-13. `./check-packet.sh` prints
`OK: 437 cases; SHA256SUMS OK`. Every case of the folder ran: 437 of 437 as expected, 0 PARTIAL,
0 VOID (177 PASS, 250 expected safety violations, 10 expected liveness violations; the longest case
862 s). The 162 `SnapshotStore` cases are 82 PASS and 80 expected safety
violations; the largest is `ss.hostile-everything-legacy` with 37,732,727 distinct states. The largest new case is
`ss.d520-hostile-crash-legacy` with 21,866,104 distinct states. The 89 earlier
`SnapshotStore` cases have the state counts of batch ss3 (`ss.safety-none` 45,149; `ss.safety-legacy`
410,580; `ss.safety-versioned` 38,410). `python3 check-annotations.py` prints: `67 comments in the code, every name defined: yes; CORRESPONDENCE-0d7b8b2b-ss4.md: 13 rows with a comment, 13 comments that name a new definition, 0 differences`.

Main `498c7bf0` (pull request `#519`) was merged into the branch while the run was in progress (merge commit
`cc940d3f`). The merge changes no input of this folder: the hashes of the model inputs are the same before and after
it. One file of the merge carries a comment of this folder, `packages/sdk/src/client.ts` (`OwnedRetry.tla`
`StatusRead`); the merge changes another function there. The 35 `OwnedRetry` cases ran again on the merged code. Each ends as in the full run, and each passing case has the same state count.

Bounds: two workers, one session, one first turn and at most one later turn (`MaxCommits` 1 or 2), one lock loss,
`MaxEnvFaults` 0 to 2. Fused steps and what is not modelled are listed in the module's header. The main limits: the
gap between the preamble's probe and its download (finding F1 of `TurnConsistency`); a turn that counts and saves
nothing; a store without the optional `discardSnapshot`; three holders of a folder of the earlier use; an attempt of
the earlier use that still runs; a session of an older build that saves only old-format snapshots; an epoch `>= 1`
chain of the filesystem store; a lost lock in the filesystem store's commit and old-format write (issue #527); the
explicit reset, the epoch reset and the session delete, whose store delete has no condition.


### `SnapshotStore` (batch ss5, bound to `75b59a9e`, 2026-12-14): split steps, physical filesystem discard, and store compatibility

**Result.** Following the final review of batch ss4, batch ss5 fixes two product defects and reworks the storage model to split fused calls, track physical filesystem files, and test custom stores without conditional discard.

- **Fix A (P1, `session-store.ts`).** For every snapshot whose metadata names an archive (`tarFile`, all versioned snapshots at epoch 0 and epoch >= 1), `FilesystemSessionStore.discardSnapshot` unlinks any leftover epoch-0 fixed-name archive first, then `meta.json` (the single delete point), then the versioned archive. No partial unlink failure leaves metadata pointing at a missing or reused archive name. Fixed-name legacy snapshots (no `tarFile`) unlink the fixed-name archive first, then `meta.json`.
- **Fix B (P2, `session-manager.ts`, `session-lifecycle.ts`, `session-proxy.ts`).** Custom `SessionStateStore` instances without versioned methods keep main's turn-0 delete. Custom versioned stores omitting optional `discardSnapshot` fall back to `delete()` under the `foundSnapshot`, own-key and turn-high-mark guards. Payloads without snapshot coordinates on versioned stores probe and discard earlier snapshots on turn 0. No new flag, export, setting, event or stored field is added.

#### Split-step model and physical filesystem state

One TLA+ action now matches one real atomic step:

| Step | Actions | Atomic boundary modelled |
|---|---|---|
| Entry & preamble | `FtTake`, `FtProbe`, `FtRestore` | `probeSnapshot` is separate from `hydrateSnapshot`/install and own-key adoption (`"own-key-rerun"` models degraded hydrated reruns, SS4-3). |
| Local cleanup & catalog | `FtRemoveDir`, `FtReadRow` | Folder removal is separate from CMS `catalog.getSession`; CMS failure (`"cms-fail"`) and deleted/missing rows (`"deleted-row"`) are independent of the snapshot store. |
| Blob discard | `FtDiscardHead`, `FtDiscardDelete`, `InflightDeleteLand` | Separate HEAD (including `"missing-etag"` refusal) and `If-Match` DELETE (412 vs 404, transient throw, lost reply + client retry, or crash with wire-delayed delivery landing after a retry starts). |
| Physical filesystem | `FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`, `FsCommitRenameTar`, `FsCommitRenameMeta` | Tracks physical `fsMeta`, `fsTars[0..MaxVer]`, `fsEpochLeftover`, and scoped `fsLockHolder` (unlocked readers and CMS run freely). Enforces ordered per-file unlinks (`MetaBeforeArchive`), ENOENT continuation, non-ENOENT throw under intact lock or after reaping, orphan archives after reaping, and independent reader-visible checks (`Inv_DiscardReportIsTrue`, `Inv_FsNoStaleMeta`, `Inv_FsNoTornSnapshot`). |
| Compatibility stores | `FtDiscardFallback`, `FtOpen` (`CompatDiscard`) | Models `Store = "custom-legacy"` and `Store = "custom-nodiscard"`, plus stopped first turns (`FtStopTurn`) checked by `Inv_ReuseStartsFresh`. |
| Open, recovery, turn start | `FtOpen`, `FtOpenRecover`, `FtTurnStart` | `getOrCreate(0)` is separate from failed-open `attemptStoreRecovery` base assignment (`"open-recover"`) and from dirty sentinel / `lockCut()` / CMS `turnStart`. |

#### Bounds on promises and open findings

Where a promise holds only inside stated bounds, the table below states both the bound and the finding case that breaks it outside that bound:

| Promise | Blob store | Filesystem store | Custom stores (`custom-legacy`, `custom-nodiscard`) |
|---|---|---|---|
| `Inv_DiscardKeepsSavedTurns` | Holds for one turn key per turn without degraded own-key rerun (`find.ss-d520-key-change-blob`). Protected ancestry checked (`ProtectedContent`). | Holds for one turn key per turn while CAS lock holds (`find.ss-d520-key-change-fs`, `find.ss-d520-lock-lost-fs`). | Holds on brand-new session for `custom-nodiscard` (`ss.d520-custom-nodiscard-fresh`). |
| `Inv_NoStaleWriteAfterDiscard` | Holds when no two workers execute absence ABA; **fails** with two workers under absence ABA (`find.ss-d520-absence-aba-blob`, `find.ss-d520-absence-aba-crash-blob`). | **Fails**: locked legacy write checks only absence of a versioned head (`find.ss-d520-stale-legacy-write-fs`). | Not checked (unconditional `delete()`). |
| `Inv_SavedTurnsKept`, `Inv_TurnSavedOnce` | **Fails** on retained stale base (`find.ss-d520-stale-base-*`), degraded own-key rerun (`find.ss-d520-own-key-rerun-blob`), and failed-open recovery base assignment (`find.ss-d520-open-recover-overwrite-blob`); all exist on main. | Same commit rule as Blob; stale-base test is `it.fails`. | Holds on brand-new session (`ss.d520-custom-nodiscard-fresh`). |
| `Inv_FsNoStaleMeta`, `Inv_FsNoTornSnapshot` | Not applicable (single blob). | **Holds** across epoch-0 leftover legacy archive, epoch leftovers, late unlink failures and interrupted saves (`ss.d520-fs-*`). Removing Fix A breaks both (`fault.ss-discard-archive-first-*`). | Not applicable. |
| `Inv_ReuseStartsFresh` | Holds for conditional discard. | Holds for conditional discard. | **Holds** (`ss.d520-custom-legacy`, `ss.d520-custom-nodiscard`). Removing Fix B breaks it (`fault.ss-compat-*`). |
| `Inv_DiscardReportIsTrue` | Holds. | Holds (checked independently against reader-visible state). | Holds. |

#### Stale-base comparison cases and witnesses

The two stale-base comparison cases (`comparison.ss-d520-first-base-0` and `comparison.ss-d520-commit-no-head`) are **Blob-only**, start from a **versioned** initial head, and omit `Inv_DiscardOnlyFound` and `Inv_DiscardedStaysGone`. They do not pass every promise in the model: in particular, `first-base-0` can overwrite a foreign keyless legacy `v0` head instead of stopping at every other head. Both remain comparison-only; the stale save base is pre-existing on main and gets its own PR.

Witnesses were strengthened and ten new ss5 witnesses were added: `W_NoDiscardAfterCrash` now binds the discard to the crashed attempt's turn key (`crashedFtKey`); `W_NoDiscardRetryRefused` checks 404 absence (`discardRetryGone`) separately from 412 replacement; `W_NoDiscardCondRefused` fires only on 412 ETag mismatch; `wit.ss-d520-hydrate-span-across-discard` proves a slow hydrate whose download started before the discard and installed after it; `wit.ss-d520-dehydrate-lost-after-discard` proves a directed dehydrate PUT losing its condition after a discard; and `wit.ss-d520-inflight-delete-after-retry`, `wit.ss-d520-open-recover-base`, `wit.ss-d520-fs-partial-discard-safe`, `wit.ss-d520-fs-orphan-after-reap`, `wit.ss-d520-compat-legacy`, `wit.ss-d520-compat-nodiscard`, `wit.ss-d520-missing-etag`, and `wit.ss-d520-deleted-row` prove each new boundary.

#### Disposition of final-review findings and SS4-1 through SS4-8

| Finding | Status | Where or why |
|---|---|---|
| Final #1 / P1 (`session-store.ts:1224`, SS4-7) | Fixed | `FilesystemSessionStore.discardSnapshot` unlinks epoch-0 fixed-name archive, then `meta.json`, then versioned archive (`packages/sdk/src/session-store.ts`). Epoch-0 and epoch-1 late-unlink + name-reuse + interrupted-save tests added in `refused-resume-keeps-snapshot.test.js`. Modelled with `MetaBeforeArchive` and `fault.ss-discard-archive-first-*`. |
| Final #2 / P2 (`session-proxy.ts:3257`) | Fixed | `SessionManager` keeps stored snapshot on turn-0 reset only for versioned stores; `discardSnapshotOfEarlierUse` falls back to `delete()` when optional `discardSnapshot` is absent; `session-proxy.ts` probes/discards on turn 0 when payload omits `snapshot`. Custom-store and no-snapshot tests added; `design-spec.md` updated; modelled with `CompatDiscard` and `fault.ss-compat-*`. |
| Final #3 (`SnapshotStore.tla:1238`, SS4-3, SS4-4) | Fixed | Split `FtProbe`/`FtRestore`, `FtRemoveDir`/`FtReadRow`, `FtDiscard*`/`FtOpen`, `FtOpen`/`FtTurnStart`, added `FtOpenRecover`, `InflightDeleteLand`, `"cms-fail"`, `"deleted-row"`, `"missing-etag"`, `"own-key-rerun"`, and scoped `fsLockHolder` (removed global `InGap` FS exclusion). Updated `CORRESPONDENCE-75b59a9e-ss5.md` and `TLA+:` comments. |
| Final #4 (`SnapshotStore.tla:1413`, SS4-6) | Fixed | Added physical `fsMeta`, `fsTars[0..MaxVer]`, `fsEpochLeftover`, ordered `wFsPlan` unlinks (`FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`), two-step FS commit (`FsCommitRenameTar`, `FsCommitRenameMeta`), ENOENT continuation, non-ENOENT throws before/after reap, orphan archive witness (`wit.ss-d520-fs-orphan-after-reap`), and independent reader-visible D4 check. |
| Final #5 (`README.md:700`, SS4-1, SS4-5) | Fixed | Added 2-worker Blob absence ABA findings (`find.ss-d520-absence-aba-blob`, `find.ss-d520-absence-aba-crash-blob`), versioned lineage check in `CommitWrite`/`FsCommitRenameMeta`, `ProtectedContent` ancestry check in D1, independent reader-visible D4 check, and explicit bounds tables in README and `design-spec.md`. |
| Final #6 (`README.md:780`, SS4-8) | Fixed | Documented stale-base comparison bounds (Blob-only, versioned head, omitted invariants, `first-base-0` keyless v0 overwrite). Strengthened crash, retry-refused, cond-refused, hydrate-span and dehydrate-lost witnesses. |
| Final #7 (`implementation-report.md:326`) | Fixed | Separated pre-existing main risks (F18, legacy alias, FS stale legacy write, F17, lock reaping) from mechanisms introduced by PR 525 (captured-path discard under reaped CAS lock, discard before open) in `implementation-report.md`. |
| Final #8 (`session-proxy.ts:6091`) | Fixed | Scoped the replay promise to the refused-open recovery path in `design-spec.md` and `implementation-report.md`; separated pre-existing live corrupted-transcript recovery, epoch-start reset, and the omitted `transcriptEpoch` on the retried open. |
| SS4-2 (Key change at turn 0) | Fixed | Already handled in ss4 (`find.ss-d520-key-change-blob`, `-fs`); kept in ss5. |

#### The ss5 run

TLC 2.19 (`tla2tools.jar` v1.7.4), Java 21, `-workers 2 -Xmx2g`, `TLC_CASE_SECONDS=2400`, on `pse-devws8`, 2026-12-14.
`./check-packet.sh` prints `OK: 463 cases; SHA256SUMS OK`.
All 463 cases ran (26 new ss5 cases added to the 437 existing cases): **463 of 463 as expected**, 0 PARTIAL, 0 VOID (184 PASS, 269 expected safety violations, 10 expected liveness violations; total elapsed sum 6,082 s, longest `ss.hostile-everything-legacy` 876 s).
The 188 `SnapshotStore` cases are 89 PASS and 99 expected safety violations.
Largest overall case: `ss.hostile-everything-legacy` (37,732,727 distinct states). Largest ss4/ss5 case: `ss.d520-hostile-crash-legacy` (34,779,757 distinct states).
Every earlier ss1–ss3 PASS state count is unchanged (`ss.safety-none` 45,149; `ss.safety-legacy` 410,580; `ss.safety-versioned` 38,410).
`python3 check-annotations.py` prints: `SnapshotStore.tla: 71 comments in the code, every name defined: yes; CORRESPONDENCE-75b59a9e-ss5.md: 17 rows with a comment, 17 comments that name a new definition, 0 differences`.
`python3 ../session-consistency/check-annotations.py` prints: `CORRESPONDENCE-9c9f6f01.md: 119 rows with a comment, 119 comments in the code, 0 differences`.

## 5. How to run

Java 17 or later is required.

```sh
TLA_TOOLS=<dir with tla2tools.jar> ./check-packet.sh
TLA_TOOLS=<dir with tla2tools.jar> ./run-tlc.sh [out]
```

`run-tlc.sh` pins `tla2tools.jar` v1.7.4 by SHA-256, runs SANY on every module
named in `cases.tsv`, then TLC on every case (`-workers 2 -Xmx2g`, a limit of
`TLC_CASE_SECONDS` per case, default 300 s). Read `<out>/executions.tsv` and
each case's `tlc.log`. Exit code 0 means no violation in the bounded search,
12 a safety violation, 13 a liveness violation, 124 a timeout (PARTIAL, never
PASS); other codes are setup or model errors. The 38 settings files of the
2026-10-27 run state `CHECK_DEADLOCK FALSE`, so a finished run is a final
state. The so2 and so3 cases that expect PASS or a witness state
`CHECK_DEADLOCK TRUE`: their modules have an explicit final stutter, so a
deadlock there is a model error. The recorded run above used one worker; the
runner uses two, which can change the state counts of cases that stop at a
violation but not the verdicts. `SHA256SUMS` pins every file named above. The settings files are generated from `cases.json` and
`tlc-templates.json` (`../tlc_cases.py`) and are not committed.

## 6. Code annotations

A comment `// TLA+: docs/formal/session-orchestration/<Model>.tla <Action>[, <Action>]` in the code marks a function, a
guard or a statement that a model action or definition stands for. The comments equal the model's correspondence file.
`SnapshotStore.tla` has them in `packages/sdk/src/blob-store.ts`, `packages/sdk/src/session-manager.ts`,
`packages/sdk/src/session-store.ts`, `packages/sdk/src/session-lifecycle.ts`, `packages/sdk/src/session-proxy.ts` and
`packages/sdk/src/snapshot-protocol.ts`.

`python3 check-annotations.py` checks the comments of `SnapshotStore.tla`: every name in a comment is a definition of
the model, and the comments of the steps that batch ss4 added equal the rows of `CORRESPONDENCE-0d7b8b2b-ss4.md`.

The rule: a `// TLA+:` comment near a line that you edit means that the model must be updated and every one of its
cases run again, before the change ships. Update the correspondence file to the new head, and keep the comment true:
change the action names when the code's step changes, and remove the comment only with the code it marks.
