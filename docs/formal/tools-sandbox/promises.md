# ToolsSandbox User Promises

This document states the user promises for `ToolsSandbox` in plain words. Each promise maps to finite TLA+ invariants, deliberate failing controls, and reachable non-vacuity witnesses.

## Start folder

| Promise | Check | Fault case suffix |
|---|---|---|
| A Windows session is never saved with, shows, or runs in Linux folders. | `Inv_Start_WindowsNeverGetsLinuxFolders` | `worker-defaults`, `default-not-rechecked` |
| An owner without a mapping never gets a folder. | `Inv_Start_RefusedOwnerNeverGetsFolder` | `refusal-falls-back`, `list-skips-provider` |
| The saved sandbox and folder survive repeated creations, lost replies, default changes and a restore. | `Inv_Start_SavedChoiceIsKept` | `repeat-rewrites-folder` |
| The pane and the first command use the same folder. | `Inv_Start_FirstCommandMatchesList` | none |
| A cleared folder is not brought back. | `Inv_Start_ClearedFolderStaysCleared` | `list-restores-cleared` |
| With tool sandboxes off, a new session of mine never gets a sandbox. | `Inv_Start_FlagOffNeverGetsSandbox` | `flag-read-by-client-only`, `restore-skips-flag` |
| With tool sandboxes on, my default sandbox is never replaced by the Worker without a word. A sandbox that I ask for never is. | `Inv_Start_SandboxNeverBecomesWorker` | `unreadable-flag-is-off` |

"Off" and "on" mean the flag in the step that commits the creation. A repeated creation of a live session keeps its place, whatever the flag says. A deleted session that is created again without a choice counts as new. If it had a sandbox, it gets that sandbox again with the flag on, and it is refused with the flag off. If it ran on the Worker, it stays on the Worker.

Witness cases (`tsbx.start.wit.*`) reach a listing without compute, a repeated creation after the default changed, a flag that goes off between the client's check and the transaction, and a retryable refusal when the flag cannot be read.

## A newer image during a turn

| Promise | Check | Fault case suffix |
|---|---|---|
| A tool that changes files in the image that runs holds the checkout, whatever the turn believed. | `Inv_Drift_WriterHoldsCheckout` | `class`, `checked-once`, `revision-only` |
| A tool never gets input that was written for another definition. | `Inv_Drift_InputFitsImage` | `input` |
| A read-only native task never runs a tool that changes files in the image that runs. | `Inv_Drift_ReaderNeverWrites` | `reader` |
| A refused call does not freeze the session: a later call runs. | `Live_Drift_SessionGoesOn` | `frozen` |

## Workflow scripts in a sandbox

The case suffix belongs to `tsbx.script.fault.`.

| Promise | Check | Fault case suffix |
|---|---|---|
| A script runs only after the database allowed its attempt. | `Inv_Script_Allowed` | `start-before-commit` |
| Two scripts of one step never run at the same time. | `Inv_Script_OneAtATime` | `delayed-start`, `no-proof`, `broken-connection-is-proof` |
| A Worker without its leases never makes a running script old. | `Inv_Script_NoTheft` | `attempt-stolen` |
| When an attempt runs, no command of an older one can still change files. | `Inv_Script_AttemptAlone` | `one-look-only` |
| An old attempt starts no tool, and a script that lost its channel starts none in the pod. | `Inv_Script_OldStartsNoTool` | `tool-without-attempt`, `newer-epoch-of-one-worker` |
| An old attempt stores no result. | `Inv_Script_OldStoresNothing` | `result-without-attempt` |
| The end of one script never ends another script or its tool, and an old execution never ends the newer attempt. | `Inv_Script_SiblingUnharmed` | `cleanup-next-to-sibling`, `pass-next-to-sibling`, `old-execution-takes-channel`, `late-order`, `old-worker-ends-new-script`, `first-cleanup-takes-again` |
| After a script that ended by itself, also with a failure, nothing of its step runs in the pod. The same holds after a retry that came too late. | `Inv_Script_ResultLeavesNothing` | `success-without-proof`, `failure-without-proof`, `late-retry-ends-nothing` |
| The next step begins only when nothing of the last one lives in the pod. | `Inv_Script_NextAlone`, `Live_Script_NextBegins` | `next-step-beside-command` |
| What a script left running ends while a parallel script waits for a long call. | `Inv_Script_CommandsEndAlone` | `command-waits-for-sibling` |
| A command that was cut is told as cut, and never gets a guessed result. | `Inv_Script_UncertainStays` | `cut-command-is-over` |
| A script without a Worker ends, also before its start. | `Live_Script_OrphanEnds` | `reserved-for-ever` |
| After the run, nothing of it lives in the pod. | `Live_Script_RunLeavesNothing` | `call-without-script` |
| Each step ends, and two Workers never fight for ever. | `Live_Script_StepEnds` | `workers-fight` |
| With one more attempt than faults, a step does not fail. | `Inv_Script_FaultsAreSurvived` | `step-twice-on-one-worker` |

## Cleanup supervision

`ToolsSandboxCleanupDriver` checks run replacement. `ToolsSandboxCleanupPass` checks one eligible stop across overlapping visits.
Witnesses W1 and W2 contrast expiry with takeover. W3 to W6 reach replacement, admin hold, rollout and a mixed-fleet report.
W7 and W8 exercise controller recovery. W9 reaches lease transfer after a Worker leaves.
W10 and W11 cover paused dispatch and controller death. W12 reaches abort before claim.

| Promise | Check | Fault case suffix |
|---|---|---|
| At most one cleanup run is active, including paused runs. | `AtMostOneActive` | `unlocked` |
| The manager cannot pause, resume, stop or cancel cleanup. | `NoAgentControl` | `agent-control` |
| A person's stop survives event pruning, process restarts and racing admission in that lifetime. | `AdminHold` | `event-hold`, `ignore-stop`, `stale-hold` |
| A pending ensure from a previous lifetime cannot start a run. | `CurrentLifetime` | `stale-lifetime` |
| A re-drive or repair never undoes a pause. | `PausePreserved` | `resume-redrive`, `repair-paused` |
| An older Worker cannot retire or restart a superseded version. | `NoDowngrade` | `hash-change`, `forget-floor`, `stale-floor` |
| The new version can replace a marked older run. | `UpgradeCompletes` | `hash-entry` |
| An unreadable probe cannot authorize recovery. | `VerifiedRepair` | `unreadable` |
| Ending a run never loses an outstanding stop. | `StopKept` | `cascade` |
| After takeover, an old pass cannot finish or reschedule the new claim. | `HolderOnlyCommits` | `shared-owner` |
| Each obligation completes at most once, despite repeated provider calls. | `UniqueCommit` | `duplicate` |
| A local pass claims only rows for providers on its Worker. | `LocalClaim` | `ignore-provider` |
| A providerless visit claims nothing and contributes to the report. | `MismatchReported`, `LocalClaim` | `silent-mismatch`, `ignore-provider` |
| An invalid, stale, paused or expired delivery cannot start native work. | `AuthorizedVisit` | `unmarked-run`, `unmarked-session`, `test-mode`, `old-lifetime`, `wrong-visit`, `not-pending`, `expired`, `paused`, `stopping`, `wrong-digest`, `version-ahead` |
| An aborted pass starts no new claim. | `AbortBeforeClaim` | `claim-after-abort` |
| Cleanup never reports success while the resource remains open. | `Confirmed` | `trust-timeout` |
| The manager gets its timer, also when its first turn failed or somebody stopped it. | `ManagerGetsItsTimer` | `stop-is-final` |
| Under the README assumptions, visits resume and a uniform fleet with shared allocation access drains eligible stops. | `RunRecovers`, `EventualCommit` | `no-manager`, `manager-only`, `no-redrive`, `no-recover` |

## Named checkout guarantees (Promise D)

These guarantees apply to the example repository service. The case prefix is `tsbx.named.`.

| Promise | Invariants | Examples of failing controls |
|---|---|---|
| A queued reconcile cannot remove a checkout that became retained. A repeated release reports preservation. | `PreparingOnly`, `SameReceipt` | `preflight`, `replay` |
| Only a live generation can issue references. A mounted checkout cannot be removed. | `LiveRefsOnly`, `MountProtected` | `generation`, `stale-record`, `active-mount` |
| Cleanup never removes an unknown folder or work without publication proof. Explicit owner discard is separate. | `OwnedEntryOnly`, `FailedCloneKept`, `UnpublishedKept` | `by-name`, `clone-cleanup`, `branch-count` |
| A crash cannot turn a missing source name into false confirmation. | `PartialTracked`, `NoOrphanedReceipt`, `MoveTracked`, `CorrectIdentity`, `UndoSafe` | `late-journal`, `rename-first`, `no-intent`, `trust-name` |
| An older turn or repeated callback cannot release a newer attachment. | `NewTurnKeepsLease`, `NewTurnKeepsHandle`, `ReplayKeepsSecond` | `latest-cache`, `worker-terminal`, `fifo` |
| Neither a Worker clock nor a delayed request can supersede a newer receipt. | `SecondStillHeld`, `ReplayDoesNotMint`, `NoRevival`, `NoReceiptRollback`, `NoGrantOnReplay` | `worker-turn`, `clock-skew`, `clock-tie`, `last32`, `day`, `restart` |

## Promise Summary

| Promise | User guarantee | Primary invariants | Failing controls | Reachable witnesses |
|---|---|---|---|---|
| A | A deleted session lifetime never runs again, rejects late acquire replies, and retries release until permanent host confirmation. | `TurnConsistency:Inv_DeletedLifetimeNeverRunsAgain`, `TurnConsistency:Inv_DeletedDedicatedCleanupTracksAllocation`, `ToolsSandboxLifecycle:Inv_DeletedLifetimeNeverRunsOrAcquires`, `ToolsSandboxLifecycle:Inv_ConfirmedCleanupMeansPermanentClosure` | `fault.sbx-tool-after-delete`, `fault.sbx-unfenced-acquire-reply`, `fault.sbx-unconfirmed-complete`, `tsbx.fault.skip-precall-intent`, `tsbx.fault.unfenced-acquire-reply`, `tsbx.fault.unseen-release-not-closed` | `wit.sbx-delete-during-acquire`, `tsbx.wit.dedicated-delete-and-restore`, `tsbx.wit.release-before-create-closed` |
| B | A restored session ID gets a new lifetime and allocation, keeps old cleanup pinned to the old allocation, and preserves managed placement. | `SessionResurrection:Inv_RestoreRotatesLifetimeAndIsolatesAllocation`, `SessionResurrection:Inv_EveryLiveSessionHasLifetimeBinding`, `SessionResurrection:Inv_RestoreNeverDowngradesManagedKind`, `ToolsSandboxLifecycle:Inv_RestoredSessionIsolatedFromOldLifetime`, `ToolsSandboxLifecycle:Inv_DeletedSandboxNeverJoined` | `fault.rs4-reuse-lifetime`, `fault.rs4-cleanup-by-session`, `fault.rs4-rotate-on-live-noop`, `find.rs4-b2-old-writer-unbound`, `find.rs4-m2-restore-downgrades-null`, `tsbx.fault.cleanup-by-session-id`, `tsbx.fault.unserialized-join-delete` | `wit.rs4-restored-new-alloc-old-cleanup`, `tsbx.wit.dedicated-delete-and-restore` |
| C | Shared-sandbox sibling members and dual role channels never receive another member's or role's result or cancellation. | `WorkflowToolInvocation:SiblingIsolation`, `WorkflowToolInvocation:NoCrossMemberResult`, `ToolsSandboxMembers:Inv_NobodyElseEndsOrReadsACall` | `inv.shared-callid-collision`, `tsbx.members.fault.full-name` | `inv.wit-shared-same-callid`, `tsbx.members.wit.same-number`, `tsbx.members.wit.move-leaves-portal-call` |
| D | Cleanup never removes a replacement, commands never run twice, locks track active lifetimes, and retention holds never leak. | `ToolsSandboxLifecycle:Inv_ActiveAllocationProtectedFromStaleCleanup`, `ToolsSandboxLifecycle:Inv_SharedDeleteWaitsForAllDetachments`, `ToolsSandboxLifecycle:Inv_ConfirmedLossSingleReleaseNoReplacement`, `ToolsSandboxLifecycle:Inv_WorkspaceHoldConsistentWithLifecycle`, `ToolsSandboxLifecycle:Inv_DeletingAlwaysHasActiveCleanup`, `ToolsSandboxLifecycle:Inv_NameNeverFreedWhileRetentionUnresolved`, `ToolsSandboxCallEnd:Inv_RunsAtMostOnce`, `ToolsSandboxMembers:Inv_OneWriterPerFolder`, `ToolsSandboxMembers:Inv_OnlyMembersWrite` | `tsbx.fault.member-leave-releases-box`, `tsbx.find.delete-ignores-purged-detach`, `tsbx.find.delete-preparing-leaks-ws`, `tsbx.find.b1-retire-reopens-deleted`, `tsbx.find.retire-during-deleting`, `tsbx.find.m5-late-retain-leaks-hold`, `tsbx.find.m5-abort-preparing-frees-name`, `tsbx.fault.transport-outage-triggers-loss`, `tsbx.fault.auto-replace-on-loss`, `tsbx.fault.retire-deletes-workspace`, `tsbx.end.fault.sent-once`, `tsbx.members.fault.one-writer`, `tsbx.members.fault.only-members` | `tsbx.wit.shared-detach-and-purge`, `tsbx.wit.b1-loss-then-delete-completes`, `tsbx.wit.m5-preparing-race-and-retire`, `tsbx.end.wit.new-turn-beside-old-command` |

`ToolsSandboxCallEnd` has the promises about commands, see below. A call that a Worker without the session lock starts after the list was read is not covered.

## Race Table Coverage

| Row | Race scenario | Protocol rule enforced by the models |
|---|---|---|
| 1 | Delete during pending acquire | `BeginToolsSandboxAcquire` records `allocation_id` before external calls. `SoftDeleteSession` revokes the binding and enqueues cleanup. Late acquire replies reject. |
| 2 | Restore with a new allocation | `cms_create_session` rotates `lifetime_id` only on soft-deleted rows. Old cleanup stays pinned to old allocations. Null sessions enqueue no cleanup. |
| 3 | Join racing named-sandbox deletion | `JoinToolsSandbox` and `DeleteToolsSandbox` serialize on `tools_sandboxes` `FOR UPDATE`. Deleting and deleted sandboxes reject joins. Name reuse mints a new ID. |
| 4 | Shared member leaving during acquisition | Departing member cleanup revokes only `(sandbox_id, lifetime_id)` at the provider. Sibling members keep the shared allocation running. |
| 5 | Last member leaving before acquire returns | Non-retired `DeleteToolsSandbox` waits for active or detaching bindings and uncompleted `session` cleanup rows, even after physical session purge. |
| 6 | Release before creation | Cleanup records permanent closure for unseen `allocation_id` values before confirming completion. Delayed `acquire` calls for that ID fail closed. |
| 7 | Two members reporting confirmed loss | A retryable `PROVIDER_UNAVAILABLE` never starts a stop. A confirmed `ALLOCATION_LOST` starts the stop once, enqueues one release, and says nothing about the calls. Only the confirmed release ends them. |

## Review Race Extensions

| Area | Rule enforced by the models |
|---|---|
| Loss then delete or retire | A lost sandbox stops by itself. A delete or retire during the stop ends in `deleted` after the same single release. |
| Terminal retirement guard | `RetireToolsSandbox` treats both `deleting` and `deleted` as terminal states so owner deletion never regresses or loses workspace cleanup. |
| Unbound old writers and restore | A deferred constraint trigger refuses any session insert or restore without a binding. Restore preserves prior managed placement by default. |
| Writer leases vs detach and revoke | `reserveCheckoutWriterLeases` locks session, sandbox, and binding rows in order. Deleting a lease-holding session routes through `detaching` session cleanup. |
| Workspace retention races | Deleting, aborting, or retiring a `preparing` sandbox reconciles workspace retention first. Released `sandbox_id` values stay permanently closed against late retain. |

## How a command ends (`ToolsSandboxCallEnd`)

The case suffix belongs to `tsbx.end.fault.`. No promise needs a person.

| Promise | Check | Fault case suffix |
|---|---|---|
| A new message reaches the model. It does not wait for a command of an earlier turn. | `Live_MessageReachesModel` | `own-only` |
| One command costs its own turn one attempt at the most. | `Inv_WaitsInVainOnce` | `mark-first`, `marked-no-wait` |
| A command is ended only when somebody ordered it. An orderly stop of a Worker is no order. | `Inv_OnlyAnOrderEnds` | `cut-is-no-order`, `late-end-spares-newer` |
| A folder is free only when nothing of the old command can write any more. | `Inv_FolderFreeOnlyWithProof`, `Inv_NeverTwoWriters` | `tree-holds`, `restart-no-proof`, `loss-is-no-proof`, `release-is-proof` |
| When nothing of a command can write any more, its folder gets free. | `Live_FolderGetsFree` | `ask-on`, `idle-stops-unknown` |
| A Stop reaches the command, also when the sandbox gives no answer for a time. | `Live_StopArrives` | `mark-again` |
| A command whose end was ordered frees its folder, at the latest with its pod. | `Live_EndedCommandFreesFolder` | `idle-stops-ordered` |
| An ended session leaves nothing that writes, although others keep the Shared sandbox in use. | `Live_EndedSessionLeavesNothing` | `ended-session-orders` |
| No command stays open when no turn waits for it. | `Live_NoCommandWithoutTurn` | `over-turn-ends`, `order-lost`, `early-end`, `newest-attempt-orders`, `late-call-unsent`, `refusal-ends-turn`, `end-takes-all` |
| A command runs once at the most. What was told as "never started" never runs. | `Inv_RunsAtMostOnce`, `Inv_NeverStartedNeverRuns` | `closed-id`, `sent-once` |
| A turn that starts again tells its model what it already ran. | `Inv_ModelKnowsItsCalls` | `list-of-calls`, `old-attempt-beside-new`, `held-keeps-name` |
| A held message that comes again after its turn failed for good, or in a new conversation, comes with the list of what already ran for it. | `Inv_ModelKnowsHeldWork` | `earlier-names-listed` |
| The turn after one that failed for good gets the list of what that turn already ran, also when a command ended while nobody listened. The later turns get it too, until a turn that had it ends well. | `Inv_ModelKnowsFailedTurn` | `failed-turn-told`, `stop-keeps-names` |
| The removal of old results takes nothing from the agent that it still has to learn. | `Inv_ModelKnowsItsCalls`, `Inv_ModelKnowsHeldWork` | `empty-told`, `empty-told-held` |
| The end of a turn leaves the server of another turn alone. | `Prop_ServersOfOthersStay` | `name-ends-with-turn` |
| No turn starts work beside an older command without telling the agent. | `Inv_ModelKnowsWhatStillRuns` | `note-of-open` |
| No turn tells the agent that a command has ended, or did not run, while it can still write. | `Inv_NoFalseEnd` | `words-follow-tree` |
| The portal shows an end for a stopped command, also when its process lives on, and when the one who gave the order died. | `Live_StoppedCommandHasAnEnd` | `ender-closes` |
| The portal gets the end of each command, and never two different ends. One exception is below. | `Inv_PortalGetsTheEnd` | `store-tells`, `one-end`, `own-close-unordered`, `first-close-tells` |
| A sandbox never has two pods, and two pods never write at the same time. | `Inv_OnePod`, `Inv_PodsNeverWriteTogether` | `next-pod-after`, `next-pod-after-loss` |

Accepted limits (`tsbx.end.limit.*`): sometimes the pod stays in use. Another session of a Shared sandbox uses it, or the agent left a server running.
Then a command that hangs, or that is older than the last start of the program in the pod, keeps its folder. **Restart sandbox** frees it.

The agent does not read each end (`tsbx.end.limit.last-word-is-open`): its last word about a command can be "it may still run". It also reads that no message comes when the command ends.

The portal can miss one end (`tsbx.end.limit.own-end-untold`): a command returns its result to its turn, and the Worker dies in the milliseconds before it saves the event.

A command can stay open while its session rests (`tsbx.end.limit.last-attempt-lives`). There are two ways:

- The process dies between the record of a call and its close.
- A turn was given up, and the Worker of its last attempt lives on.

The next message or Restart sandbox helps.
The model assumes that a living process closes an unsent call before the time limit of the turn.

That the model does not order a listed command again is an assumption, not a promise of the runtime.

## The end of a sandbox (`ToolsSandboxOver`)

The case suffix belongs to `tsbx.over.fault.`.

| Promise | Check | Fault case suffix |
|---|---|---|
| The provider hears that a sandbox is released once it is deleted, or its session can run no turn any more. The model calls this "over". A stop, an idle stop or a restart never says so. | `Inv_EntryOnlyForTheEnd`, `Inv_DiskStaysUntilTheEnd` | `entry-at-stop` |
| It does not wait for the folders or the members, which can need time. | `Inv_EntryOnlyForTheEnd` | `entry-after-folders` |
| It hears it only after the last pod is confirmed gone, and no pod comes after it. | `Inv_NoPodAfterTheEnd` | `entry-at-delete-request`, `start-after-over` |
| No turn that can come finds its sandbox given back. | `Inv_NoTurnIsLost` | `over-while-program-works` |
| The end of a session and its delete later on are one end. | `Prop_OneEntryForGood` | `second-entry-at-delete` |
| The end counts as done only when the provider said so, and it comes in the end. | `Inv_DoneMeansDeleted`, `Prop_TheEndComes` | `failed-call-is-done` |

## A start that does not end well (`ToolsSandboxStart`)

The case suffix belongs to `tsbx.start.fault.`. A provider can know each allocation whose start was asked for, so only the normal stop with its release gives one up.

| Promise | Check | Fault case suffix |
|---|---|---|
| The provider never keeps an allocation that the database forgot. | `Inv_NothingForgotten` | `release-refused`, `late-changes-nothing` |
| Each allocation gets its release in the end, also when the process of its start died. | `Live_ProviderForgets` | `old-start-stops` |
| A session that only shared the start gets no error because of the other one. It waits, and works in the next pod. | `Inv_OnlyTheRefusedOneFails` | `wait-for-release`, `other-pod-waits` |
| Only a question for the start keeps it. A session that joins or leaves does not. | `Live_ProviderForgets` | `join-is-no-question` |
| The pass never ends a start that somebody asked for within the hour, also when the question comes between its read and its lock. | `Prop_NoFreshStartIsStopped` | `look-under-lock` |
| When the tools of a start are read once more, its pod stays. | `Prop_SecondTryKeepsThePod` | `second-try-keeps-pod` |
| The model gets no note about a stop when no pod ran. | `Inv_NoNoteAfterAFailedStart` | `note-needs-run` |
| At most one pod of a sandbox runs, and who has its answer works in the pod of now. | `Inv_OnePod`, `Inv_WorksInThePodOfNow` | none |

A start that somebody asks for again and again has no end by itself. Each of these questions is a sign of life.

## The lock of a save (`ToolsSandboxSaveLock`)

The case suffix belongs to `tsbx.save.fault.`. The save runs in the portal or on a Worker, where no sandbox can say how it ended. So its lock has an age.

| Promise | Check | Fault case suffix |
|---|---|---|
| An old save never replaces the work of the next writer, and writes nothing after its session has left the sandbox. | `Inv_OldSaveOverwritesNothing` | `look-before-rename`, `direct-looks-too`, `look-renews`, `over-stays-over`, `late-answer-is-no`, `limit-outlasts-write`, `renewed-while-it-runs`, `lock-until-write-ends` |
| A write never replaces a file that somebody changed after its request began, also in a folder without a lock. | `Inv_NewerFileStays` | `same-file`, `compare-last` |
| The agent hears of each change of a person at its next turn, also when nobody reported the end of the save. | `Inv_AgentHearsOfChange` | `note-first` |
| Nobody takes the lock of a save that still runs. | `Inv_LivingSaveKeepsLock` | `young-lock-holds` |
| A folder never waits for a person because of a save, also when the database missed its release or an answer was lost. | `Live_FolderGetsFree` | `old-lock-is-free` |

Accepted limits: the machine stands still between the look at the lock and the rename (`tsbx.save.limit.stalled-rename`), or in the middle of a delete (`tsbx.save.limit.stalled-delete`). It goes on later, when another writer has the folder. The model assumes that the child of a portal that is gone does not outlive the lock. The code does not make sure of this. In a container it ends with the portal.

## Several sessions in one sandbox (`ToolsSandboxMembers`)

The case suffix belongs to `tsbx.members.fault.`.

**The promises about the lock of a folder, on this whole page, are for a host that asks for [one writer per clone](../../sandboxes/architecture.md#a-host-can-ask-for-one-writer-per-clone).** This is off by default, and then several sessions can write in one clone at the same time.

| Promise | Check | Fault case suffix |
|---|---|---|
| Nobody else ends a call or gets its result, also when two calls have the same number. | `Inv_NobodyElseEndsOrReadsACall` | `full-name` |
| A Worker that lost the session does nothing in the pod any more. | `Inv_OldWorkerDoesNothing` | `epoch` |
| Two sessions, or a session and its portal, never write into one folder at the same time. | `Inv_OneWriterPerFolder` | `one-writer` |
| A session that left the sandbox writes nothing. | `Inv_OnlyMembersWrite` | `only-members` |
| A call runs only with the tool definitions that the pod accepted. | `Inv_RunsWithAcceptedTools` | `tools-accepted`, `ask-changes-nothing` |
| A newer image does not wait for ever behind an old command. | `Live_NewToolsArrive` | `ask-with-old-tools` |
| A second portal does not take the answer to a command from the first one. | `Inv_NobodyElseEndsOrReadsACall` | `portal-waits` |
| A second portal does not wait for ever, also when the first one is gone and its command still runs. | `Live_PortalGetsItsTurn` | `wait-ends` |

## A pod that changes at the start of a turn (`ToolsSandboxPodChange`)

The case suffix belongs to `tsbx.podchange.fault.`.

| Promise | Check | Fault case suffix |
|---|---|---|
| A turn is refused because of another Worker only if another Worker took the channel after this one had it. | `Inv_RefusedOnlyForAnotherWorker` | `replaced-has-ended` |
| A Worker that hears that its channel is old does not take another Worker for a replaced pod. | `Inv_AnotherWorkerIsNotMissed` | `looks-at-owner`, `pod-first` |
| A pod is never asked about a command of an older pod. | `Inv_NewPodIsNotAsked` | `asks-own-pod` |
| A command counts as ended only when nothing of it runs: its own pod said so, or the release of that pod is confirmed. | `Inv_EndedIsOver` | `release-first` |

## Windows Commit Path Promises (`ToolsSandboxWriterCommitWindows`)

| Promise | User guarantee | Primary invariants | Failing controls | Reachable witnesses |
|---|---|---|---|---|
| W1 | A save reported as written was written; the writer never removes a file that it reports as written (exception: another process writes to the save's temp name). | `ToolsSandboxWriterCommitWindows:Inv_W1_ReportedWriteWasWritten` | `tsbx.wcw.fault.eexist-reports-committed`, `tsbx.wcw.final.find.m02-rollback-unlink-reply-lost`, `tsbx.wcw.proposed.exc.tmp-name-replaced`, `tsbx.wcw.fault.alias-eexist`, `tsbx.wcw.r2.find.m17-alias-eexist` | `tsbx.wcw.wit.rollback-removed-own-file`, `tsbx.wcw.wit.rollback-reply-lost-unknown` |
| W2 | A refused save left none of its content under the destination name at the final check behind the refusal (EEXIST: its last fresh read; rollback: its unlink; otherwise at and after return). | `ToolsSandboxWriterCommitWindows:Inv_W2_RefusedWriteLeavesNoContent` | `tsbx.wcw.fault.rollback-skips-unlink`, `tsbx.wcw.prefix.link-replay-eexist-refuses-own-file`, `tsbx.wcw.fixed.find.eexist-lstat-error-refuses-own-file`, `tsbx.wcw.final.find.m03-stale-negative-after-replay` | `tsbx.wcw.wit.concurrent-create-refused`, `tsbx.wcw.wit.rollback-removed-own-file`, `tsbx.wcw.wit.own-link-recovered-after-eexist` |
| W2a | Not promised at the release (M18 residual): none of a refused save's content is ever under the destination name after the refusal. | `ToolsSandboxWriterCommitWindows:Inv_W2a_RefusedWriteLeavesNoContentEver` | `tsbx.wcw.proposed.find.m18-refused-then-restored`, `tsbx.wcw.r3.find.m18-rollback-refused-then-restored` | `tsbx.wcw.followup.windows-safe` (pass, EEXIST path) |
| W3 | A save that found no file never replaces a file that another writer created after the check. | `ToolsSandboxWriterCommitWindows:Inv_W3_NoClobberOfConcurrentCreate` | `tsbx.wcw.proposed.linux-rename-clobbers`, `tsbx.wcw.fault.rename-on-eexist`, `tsbx.wcw.prefix.link-unsupported-fallback-clobbers` | `tsbx.wcw.wit.concurrent-create-refused`, `tsbx.wcw.wit.unsupported-link-refused-concurrent-create` |
| W4 | No commit after the lease is lost, except when the loss falls after the final lease read and only the commit call follows it. | `ToolsSandboxWriterCommitWindows:Inv_W4_NoCommitAfterLeaseLossBeyondStall` | `tsbx.wcw.fault.no-fence`, `tsbx.wcw.fault.fence-any-active`, `tsbx.wcw.final.find.m03-fence-window` | `tsbx.wcw.wit.stalled-commit-after-lease-loss`, `tsbx.wcw.wit.other-holder-refused` |
| W5 | The writer never removes another writer's file (r4 has no rollback unlink; `r3` and earlier keep the windowed W5x). | `ToolsSandboxWriterCommitWindows:Inv_W5_NeverRemovesForeignFile`, `Inv_W5x_RollbackRemovesForeignOnlyInWindow` (old versions) | `tsbx.wcw.fault.rollback-by-name`, `tsbx.wcw.r3.find.replaced-after-rollback-open`, `tsbx.wcw.fault.alias-rollback` (r3), `tsbx.wcw.final.find.m03-stale-positive-rollback`, `tsbx.wcw.r2.find.m17-alias-rollback` | `tsbx.wcw.proposed.check.replaced-after-open` (pass), `tsbx.wcw.wit.case-ambiguous-kept` |
| W6 | A returned save leaves no temp file unless a temp-file call or an unlink of the temp file failed; only a crash leaves one otherwise. | `ToolsSandboxWriterCommitWindows:Inv_W6_TempLeftOnlyAfterCrashOrFailure` | `tsbx.wcw.fault.eexist-keeps-tmp` | `tsbx.wcw.wit.crash-between-link-and-unlink` |
| L1 | On Linux a save makes only the calls of `cc094c7`, so it has no failure mode that `cc094c7` lacked. | `ToolsSandboxWriterCommitWindows:Inv_L1_LinuxCallsAsCc094c7` | `tsbx.wcw.final.find.m04-linux-fstat` | `tsbx.wcw.proposed.linux-safe` (pass) |

## Compute-Stop Promises

| Promise | User guarantee | Primary invariants and properties | Failing controls | Reachable witnesses |
|---|---|---|---|---|
| STOP-1 | A sandbox never has two live allocations (no second pod during `stopping` or before old release confirms). | `ToolsSandboxLifecycle:Inv_Stop_P1_NeverTwoLiveAllocations` | `tsbx.stop.fault.acquire-during-stopping`, `tsbx.stop.fault.clears-alloc-before-release` | `tsbx.stop.wit.stopped-reacquired-and-call-ok` |
| STOP-2 | The idle stop never ends a call or a process that runs; idle age uses the DB clock only. A process that nobody can see does not hold it, because the end of the pod is the proof. A stop that a person asks for, and the end of a Dedicated session, end whatever runs, and only the confirmed release settles the calls. The pod does not wait for a member that leaves. | `ToolsSandboxLifecycle:Inv_Stop_P2_IdleStopNeverEndsWork`, `ToolsSandboxLifecycle:Inv_Stop_GoneLeavesNoOpenCall`, `ToolsSandboxLifecycle:Prop_Stop_PodGoesWithoutItsMembers`, `ToolsSandboxLifecycle:Prop_Stop_EndedSessionPodGoes` | `tsbx.stop.fault.ignores-busy-job-or-lease`, `tsbx.stop.fault.uses-skewed-worker-clock`, `tsbx.stop.fault.release-leaves-call-open`, `tsbx.stop.fault.pod-waits-for-members`, `tsbx.stop.fault.ended-keeps-busy-guard` | `tsbx.stop.wit.refused-by-running-bg-job` |
| STOP-3 | A stopped sandbox preserves bindings and workspace, can always re-acquire a fresh allocation, and runs the next call. | `ToolsSandboxLifecycle:Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun` | `tsbx.stop.find.bug2-join-during-stopping-refused`, `tsbx.stop.fault.sandbox-keyed-closure-blocks-reacquire` | `tsbx.stop.wit.stopped-reacquired-and-call-ok` |
| STOP-4 | Delete or retire during `stopping` ends in `deleted` with at most one release of the old allocation. | `ToolsSandboxLifecycle:Inv_Stop_P4_DeleteOrRetireDuringStoppingSingleReleaseToDeleted` | `tsbx.stop.fault.delete-during-stopping-double-or-revert` | `tsbx.stop.wit.stopped-reacquired-and-call-ok` |
| STOP-5 | Late reports about an old allocation never stop the new one. | `ToolsSandboxLifecycle:Inv_Stop_P5_OldAllocationSignalsNeverAffectNewAllocation` | `tsbx.stop.fault.late-old-loss-stops-sandbox` | `tsbx.stop.wit.stopped-reacquired-and-call-ok` |
| STOP-6 | A lost pod does not wait for a person: its sandbox stops by itself, keeps the session, and the next command gets a new pod. | `ToolsSandboxLifecycle:Prop_Stop_LostPodLeavesStoppedSandbox`, `ToolsSandboxLifecycle:Inv_ConfirmedLossSingleReleaseNoReplacement` | `tsbx.stop.fault.loss-starts-no-release`, `tsbx.fault.auto-replace-on-loss` | `tsbx.wit.b1-loss-then-delete-completes` |
| STOP-9 | A new allocation for an existing sandbox repins to the profile's current revision only when its walls (mode, operating system, declared isolation) match the stored snapshot; running compute never repins (`ST-M2`). | `ToolsSandboxLifecycle:Inv_Stop_RepinOnlyOnNewCompatibleAllocation` | `tsbx.stop.fault.repin-running-allocation`, `tsbx.stop.fault.repin-ignores-incompatible-offer`, `tsbx.stop.find.stm2-null-snapshot-before-first-mint` | `tsbx.stop.wit.repin-and-control-read-ok` |
| STOP-10 | Control-role reads (pane git status polls and `reconcile` acquires) neither start stopped compute nor reset idle activity (`ST-M1`, `st-m5`). | `ToolsSandboxLifecycle:Inv_Stop_ControlReadNeitherWakesNorResetsIdle`, `ToolsSandboxLifecycle:Prop_Stop_ControlReadPollNeverPreventsIdleStop` | `tsbx.stop.fault.control-read-wakes-stopped`, `tsbx.stop.fault.control-read-resets-idle-liveness` | `tsbx.stop.wit.repin-and-control-read-ok` |
| STOP-11 | A call arriving during or racing `stopping` waits boundedly for release, mints one replacement allocation, never runs on the old allocation, and never double-mints (`SW-B1a/b`). | `ToolsSandboxLifecycle:Inv_StopWait_NoCallRunsOnOldOrDoubleMints`, `ToolsSandboxLifecycle:Inv_StopWait_ArrivingCallNeverFailsStoppingRace`, `ToolsSandboxLifecycle:Prop_StopWait_WaitingCallMintsAndRunsOnNewAllocation` | `tsbx.stop.fault.sw-runs-on-stopping-old-alloc`, `tsbx.stop.fault.sw-unserialized-wake-double-mints`, `tsbx.stop.find.sw-b1-warm-or-stopped-race-fails-busy` | `tsbx.stop.wit.stopping-wait-minted-new-and-ran` |

## Provider-Owned Catalog Discovery Promises (`ToolsSandboxCatalogDiscovery`)

| Promise | User guarantee | Primary invariants | Failing controls | Reachable witnesses |
|---|---|---|---|---|
| CD1 | A managed sandbox executes only tools offered by the provider within `caps.tools` and admitted by session grants; empty (`[]`) or absent offers admit zero built-ins; refused, missing, malformed, or timed-out tools never fall back to the Worker. | `ToolsSandboxCatalogDiscovery:Inv_CD1_AuthoritativeNarrowingNoWorkerFallback` | `tsbx.cat.fault.worker-fallback-on-empty`, `tsbx.cat.fault.worker-fallback-on-error`, `tsbx.cat.fault.ignore-session-grants` | `tsbx.cat.wit.empty-offer-keeps-control`, `tsbx.cat.wit.grant-narrowing-keeps-profile-pin` |
| CD2 | Only an SDK-verified read-only tool not marked `"write"` by the provider skips `checkout_writer_leases`; unfamiliar image tools (even if marked `"read"`) run under writer leases and stay off for native subagents. | `ToolsSandboxCatalogDiscovery:Inv_CD2_UnfamiliarAndWriteToolsRequireWriterLease` | `tsbx.cat.fault.unfamiliar-read-skips-lease`, `tsbx.cat.fault.provider-write-override-ignored`, `tsbx.cat.fault.subagent-admits-unfamiliar` | `tsbx.cat.wit.unfamiliar-write-and-control` |
| CD3 | Verified static platform control tools stay routed to `system_worker` even under an empty built-in offer; any provider descriptor colliding with a system control name fails closed. | `ToolsSandboxCatalogDiscovery:Inv_CD3_ApprovedControlRoutingIsolated` | `tsbx.cat.fault.allow-system-tool-collision`, `tsbx.cat.fault.empty-offer-drops-control` | `tsbx.cat.wit.empty-offer-keeps-control`, `tsbx.cat.wit.unfamiliar-write-and-control` |
| CD4 | Running allocations read their immutable pin across profile retirement; on one revision, old snapshots never gain tools beyond their recorded ceiling and never compare legacy PowerShell-only `builtInToolsDigest` against combined `builtInFamiliesDigest`; other definitions of the same revision refuse explicitly. | `ToolsSandboxCatalogDiscovery:Inv_CD4_ProfilePinAndLegacyCeilingPreserved` | `tsbx.cat.fault.repin-running-allocation`, `tsbx.cat.fault.legacy-snapshot-widens-tools`, `tsbx.cat.fault.legacy-alloc-substitutes-profile`, `tsbx.cat.fault.compare-legacy-ps-to-families-digest` | `tsbx.cat.wit.legacy-win-repin-safe`, `tsbx.cat.wit.turn-crossed-revision` |
| CD5 | Model-family switches keep pinned `builtInFamiliesDigest` fixed while computing a fresh invocation catalog; mixed-family offers fail closed; active calls block catalog switches (`SANDBOX_BUSY`) until resolved. | `ToolsSandboxCatalogDiscovery:Inv_CD5_ModelFamilySwitchAndCatalogFenced` | `tsbx.cat.fault.switch-catalog-while-call-live`, `tsbx.cat.fault.mix-families-in-catalog` | `tsbx.cat.wit.family-switch-busy-cancel-outage`, `tsbx.cat.wit.single-family-admitted` |
| CD6 | Provider discovery never starts compute; `reconcile` lookup or cancel and allocation release work without calling discovery and never mutate the pod catalog. | `ToolsSandboxCatalogDiscovery:Inv_CD6_RecoveryAndReleaseIndependentOfDiscovery` | `tsbx.cat.fault.reconcile-requires-discovery`, `tsbx.cat.fault.discovery-starts-compute` | `tsbx.cat.wit.family-switch-busy-cancel-outage` |
| CD7 | Late stale capability replies from earlier turns and worker crashes between discovery and invoke never poison active routing or dispatch mismatched catalogs. | `ToolsSandboxCatalogDiscovery:Inv_CD7_LateReplyAndCrashSafe` | `tsbx.cat.fault.accept-late-stale-reply` | `tsbx.cat.wit.late-reply-rejected-and-crash-recovered` |
| CD8 | A stopped sandbox never starts with other walls, and an unverified snapshot is never stored. One revision never brings other definitions or more tools. A Windows pin keeps the supplied prior-format digest. | `ToolsSandboxCatalogDiscovery:Inv_CD8_StoppedMintKeepsWalls` | `tsbx.cat.fault.regrow-upgraded-ceiling`, `tsbx.cat.fault.ignore-other-walls`, `tsbx.cat.fault.check-walls-of-new-revision-only`, `tsbx.cat.fault.accept-missing-digest`, `tsbx.cat.fault.skip-windows-proof`, `tsbx.cat.fault.drop-prior-format-digest`, `tsbx.cat.fault.mint-invalid-as-empty` | `tsbx.cat.wit.repeat-after-exact-case-narrowing`, `tsbx.cat.wit.legacy-linux-family-adoption`, `tsbx.cat.wit.windows-proof-refusals`, `tsbx.cat.wit.mint-input-refusals` |
| CD9 | The authority commits the snapshot before provider allocation. Provider failure does not undo that commit. | `ToolsSandboxCatalogDiscovery:Inv_CD9_ProviderAllocationFollowsMintCommit` | `tsbx.cat.fault.allocate-before-mint-commit` | `tsbx.cat.wit.verified-empty-after-lost-commit-reply`, `tsbx.cat.wit.pin-retained-after-provider-failure` |
| Child shell | A Windows native child cannot inherit or invoke Bash or PowerShell tools that the parent can use. | `ToolsSandboxCatalogDiscovery:Inv_CD10_WindowsNativeChildShellDenied` | `tsbx.cat.fault.admit-windows-child-shell`, `tsbx.cat.fault.allow-windows-child-shell-hook` | `tsbx.cat.wit.windows-bash-denied`, `tsbx.cat.wit.windows-powershell-denied` |
| CD11 | A new revision with other tools, texts, programs or abilities never ends a session. | `ToolsSandboxCatalogDiscovery:Inv_CD11_NewRevisionNeverRefusedForItsTools` | `tsbx.cat.fault.refuse-tool-change` | `tsbx.cat.wit.new-revision-both-ways`, `tsbx.cat.wit.turn-crossed-revision`, `tsbx.cat.wit.undigested-windows-repin` |



