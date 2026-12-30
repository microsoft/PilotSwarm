------------------------ MODULE ToolsSandboxLifecycle ------------------------
(***************************************************************************)
(* Provider-neutral TLA+ model of PilotSwarm ToolsSandbox lifetime,        *)
(* membership, workspace retention, allocation intent, loss handling, and  *)
(* durable cleanup transactions (migration 0115, cms.ts,                   *)
(* tools-sandbox-cleanup.ts, and WorkspaceProvider sandbox hooks).         *)
(*                                                                         *)
(* Every CMS commit is modelled as its own atomic step, separated from     *)
(* external provider and workspace calls. Workers can crash between any    *)
(* two steps, replies can be lost or delayed, sessions can be physically   *)
(* purged while cleanup is pending, and two members can race on join,      *)
(* detach, delete, and confirmed compute loss.                             *)
(*                                                                         *)
(* Not modelled here:                                                      *)
(*  - How a call ends and when its folder is free                          *)
(*    (ToolsSandboxCallEnd.tla),                                           *)
(*  - channels, call numbers and folder locks of several sessions          *)
(*    (ToolsSandboxMembers.tla).                                           *)
(*  - Host-private physical resource UID preconditioning and container     *)
(*    orchestration details (covered outside PilotSwarm in                 *)
(*    AksAllocationLifecycle.tla).                                         *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
    Scenario,       \* "dedicated", "shared" or "start-folder" (section 6b alone)
    MaxLifetimes,   \* Sequential lifetimes on sessionId "s1" ("dedicated": 2)
    MaxBoxes,       \* Sequential shared sandbox IDs for name "build-box" ("shared": 1..2)
    MaxMembers,     \* Same-owner member sessions per shared sandbox ("shared": 2)
    MaxAllocs,      \* Compute allocation IDs (2)
    AllowPurge,     \* Enable physical DELETE FROM sessions during pending cleanup
    AllowLoss,      \* Enable provider compute loss and transport outage reports
    AllowRetire,    \* Enable administrator retireToolsSandbox
    AllowStop,      \* Enable non-destructive running -> stopping -> stopped compute lifecycle
    EnableRepinAndControlRead, \* Enable ST-M2 profile revision repin & ST-M1 control-role read checks
    EnableStoppingWait, \* Enable Job 8 Part C bounded wait on `stopping` + no old-alloc run / no double mint
    EndedSession,   \* The Dedicated session ended: its command never ends by itself, and its pod must still go
    Fault,          \* "none" or one isolated fault / finding control
    TrackWitness    \* TRUE only in witness configurations; FALSE in safety checks

Lifetimes == 1..MaxLifetimes
Boxes == 1..MaxBoxes
Members == 1..MaxMembers
Allocs == 1..MaxAllocs
BoxMembers == Boxes \X Members
MaxOwnerId == IF MaxLifetimes > MaxBoxes THEN MaxLifetimes ELSE MaxBoxes
MaxEpoch == IF AllowStop THEN 3 ELSE 2

FaultModes == {
    "none",
    "skip-precall-intent",
    "unfenced-acquire-reply",
    "cleanup-by-session-id",
    "unseen-release-not-closed",
    "unserialized-join-delete",
    "member-leave-releases-shared-alloc",
    "delete-ignores-purged-detaching-cleanup",
    "delete-preparing-skips-workspace-release",
    "transport-outage-triggers-loss",
    "auto-replace-on-loss",
    "retire-deletes-workspace",
    "b1-retire-reopens-deleted",
    "retire-during-deleting",
    "m5-late-retain-after-release",
    "repeat-releases-folders",
    "repeat-releases-kept-files",
    "m5-abort-preparing-frees-name-early",
    "stop-allows-acquire-during-stopping",
    "stop-clears-alloc-before-release",
    "stop-ignores-busy-guard",
    "stop-uses-skewed-worker-clock",
    "stop-sandbox-keyed-closure-blocks-reacquire",
    "stop-find-join-during-stopping-refused",
    "stop-delete-during-stopping-double-or-revert",
    "stop-late-old-loss-stops-sandbox",
    "loss-starts-no-release",
    "stop-repin-running-allocation",
    "stop-repin-ignores-incompatible-offer",
    "stm2-null-snapshot-before-first-mint",
    "stop-control-read-wakes-or-resets-idle",
    "ended-keeps-busy-guard",
    "release-leaves-call-open",
    "pod-waits-for-members",
    "sw-runs-on-stopping-old-alloc",
    "sw-unserialized-wake-double-mints",
    "sw-b1-warm-or-stopped-race-fails-busy",
    "start-worker-defaults",
    "start-default-not-rechecked",
    "start-refusal-falls-back",
    "start-repeat-rewrites-folder",
    "start-list-skips-provider",
    "start-list-restores-cleared",
    "start-flag-read-by-client-only",
    "start-restore-skips-flag",
    "start-unreadable-flag-is-off"
}

ASSUME Scenario \in {"dedicated", "shared", "start-folder"}
ASSUME {MaxLifetimes, MaxBoxes, MaxMembers, MaxAllocs} \subseteq Nat /\ MaxAllocs >= 1
ASSUME {AllowPurge, AllowLoss, AllowRetire, AllowStop, EnableRepinAndControlRead, EnableStoppingWait, EndedSession, TrackWitness} \subseteq BOOLEAN
ASSUME EndedSession => Scenario = "dedicated" /\ AllowStop
ASSUME Fault \in FaultModes

VARIABLES
    \* ── Dedicated CMS state (Scenario = "dedicated", sessionId "s1") ──
    currSessionLife,    \* 0 or current sessions.lifetime_id on "s1"
    dedRowState,        \* [Lifetimes -> {"unused", "live", "deleted", "purged"}]
    dedCompState,       \* [Lifetimes -> {"none", "stopped", "starting", "running", "stopping", "deleting", "deleted"}]
    dedBindState,       \* [Lifetimes -> {"none", "active", "revoked", "cascaded"}]
    dedAlloc,           \* [Lifetimes -> 0..MaxAllocs]
    dedEpoch,           \* [Lifetimes -> 0..MaxEpoch]
    dedHasHandle,       \* [Lifetimes -> BOOLEAN]

    \* ── Shared CMS state (Scenario = "shared", owner "o1", name "build-box") ──
    namedBoxId,         \* 0 or active sandboxId holding ("o1", "build-box")
    boxState,           \* [Boxes -> {"unused", "preparing", "stopped", "starting", "running", "stopping", "deleting", "deleted"}]
    boxRetired,         \* [Boxes -> BOOLEAN]
    boxHasWsRef,        \* [Boxes -> BOOLEAN]
    boxAlloc,           \* [Boxes -> 0..MaxAllocs]
    memRowState,        \* [BoxMembers -> {"none", "live", "deleted", "purged"}]
    memBindState,       \* [BoxMembers -> {"none", "active", "detaching", "detached", "revoked", "cascaded"}]
    memAcqAttempted,    \* [BoxMembers -> BOOLEAN]
    memEpoch,           \* [BoxMembers -> 0..MaxEpoch]
    memHasHandle,       \* [BoxMembers -> BOOLEAN]

    \* ── Durable CMS cleanup rows (survive physical session purge) ──
    sessCleanup,        \* [BoxMembers -> {"none", "pending", "in_progress", "completed"}]
    resCleanup,         \* [Allocs -> {"none", "pending", "in_progress", "completed"}]
    wsCleanup,          \* [Boxes -> {"none", "pending", "in_progress", "completed"}]

    \* ── Non-destructive compute-stop state, per-call record & DB-vs-worker clock ──
    dbIdleExpired,          \* BOOLEAN: PostgreSQL now() - COALESCE(last_activity_at, updated_at) >= idleTimeoutSeconds
    workerClockSkewed,      \* BOOLEAN: hostile worker local clock claims idle while DB clock has NOT expired
    sbCall,                 \* [cls, st, job, alloc]: CMS managed_tool_calls row on active sandbox
    stoppedByIdleSweep,     \* BOOLEAN: active "stopping" transition came from SweepStoppableToolsSandboxes
    lostAllocs,             \* SUBSET Allocs: pods whose stop began with the report of the provider that they are lost
    sandboxKeyedClosed,     \* BOOLEAN: sandboxId tombstoned at host/workspace instead of allocationId
    relEnqueuedCount,       \* [Allocs -> 0..2]: count of resource cleanup rows enqueued per allocation
    stoppedAllocs,          \* SUBSET Allocs: allocations cleanly stopped via stopping -> stopped or lost -> stopped
    callRanAfterReacquire,  \* BOOLEAN: tool call ran and completed on fresh allocation after stop

    \* ── External Workspace & Compute Provider state + wire channels ──
    wsHeld,             \* [Boxes -> BOOLEAN]
    wsClosedBoxes,      \* SUBSET Boxes (permanent sandboxId closure in releaseSandbox)
    wsRetainWire,       \* [Boxes -> {"idle", "req", "ok", "fail"}]
    wsReleaseWire,      \* [Boxes -> {"idle", "req", "ok", "fail"}]
    nextAlloc,          \* 1..(MaxAllocs + 1)
    allocOwnerKind,     \* [Allocs -> {"none", "dedicated", "shared"}]
    allocOwnerId,       \* [Allocs -> 0..MaxOwnerId]
    provProfileRev,     \* 1..2: current profile revision advertised by provider
    provProfileOfferCompat, \* BOOLEAN: whether provider revision 2 has the same walls (mode, OS, isolation)
    sbProfileRev,       \* 1..2: tools_sandboxes.profile_revision pinned on active sandbox
    allocPinnedRev,     \* [Allocs -> 0..2]: profile_revision pinned when allocation a was minted
    allocMintedBy,      \* [Allocs -> {"none", "invoke", "control_read"}]: caller class that minted allocation a
    controlReadRecent,  \* BOOLEAN: recent managed_tool_calls row with role='control' AND execution_class='read'
    waitCall,           \* [st, oldAlloc, ranAlloc]: Job 8 Part C call arriving during / racing `stopping`
    provState,          \* [Allocs -> {"unseen", "creating", "live", "lost", "closed"}]
    provRevokedMembers, \* SUBSET BoxMembers
    acqWire,            \* [Allocs -> {"idle", "req", "working", "ok", "err_transient", "err_lost"}]
    acqCallerMember,    \* [Allocs -> 0..MaxMembers]
    acqCallerEpoch,     \* [Allocs -> 0..MaxEpoch]
    resRelWire,         \* [Allocs -> {"idle", "req_self", "req_curr", "confirmed", "unconfirmed"}]
    memRelWire,         \* [BoxMembers -> {"idle", "req", "confirmed", "unconfirmed"}]
    unpersistedAlloc,   \* [Lifetimes -> 0..MaxAllocs] (only in skip-precall-intent)
    joinPrechecked,     \* [BoxMembers -> BOOLEAN] (only in unserialized-join-delete)

    \* ── Bounded retry & witness flags ──
    lossTransientSeen,  \* BOOLEAN: bounds unbudgeted transient outage reports
    relRetrySeen,       \* SUBSET Allocs: bounds unbudgeted lost release replies
    witDeleteDuringPendingAcquire,
    witRestoredWhileOldCleanupPending,
    witJoinDeleteSerializedRefusal,
    witMemberLeftDuringAcquire,
    witLastMemberLeftAndPurgedBeforeAcquireReturned,
    witReleaseBeforeCreateClosedId,
    witTwoMembersReportedConfirmedLoss,
    witInterruptedPreparingCleanedUp,
    witRetiredPreservedWorkspace,
    witLossThenDeleteCompleted,
    witRetainRacedDeleteAndClosed,
    witStopRefusedByRunningBgJob,
    witStoppedReacquiredAndCallSucceeded,

    \* ── Start folder of a Dedicated session (Scenario = "start-folder") ──
    startEnv,           \* [def, defChanges, mapped, everMapped, flag, flagChanges]: default sandbox OS; the owner's
                        \* Windows folder mapping; the owner's "Tool sandboxes" flag
    startReq,           \* [pc, explicit, need, prep, prepares, flag]: one creation request; flag as it was at its start
    startRow,           \* [st, os, folder, first, cleared]: session row, sandbox OS ("worker": no sandbox) and folder
    startSeen           \* [listed, ran, authorized, compute, repeated, made]: what the owner was shown and where a command
                        \* ran; made: the flag in the step that chose the row's place, and if the place was asked for

dedVars == <<currSessionLife, dedRowState, dedCompState, dedBindState, dedAlloc, dedEpoch, dedHasHandle>>
shrVars == <<namedBoxId, boxState, boxRetired, boxHasWsRef, boxAlloc,
             memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle>>
clnVars == <<sessCleanup, resCleanup, wsCleanup>>
stopVars == <<dbIdleExpired, workerClockSkewed, sbCall, stoppedByIdleSweep,
              lostAllocs, sandboxKeyedClosed, relEnqueuedCount,
              stoppedAllocs, callRanAfterReacquire,
              witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded>>
wsVars  == <<wsHeld, wsClosedBoxes, wsRetainWire, wsReleaseWire>>
allocMetaVars == <<nextAlloc, allocOwnerKind, allocOwnerId,
                   provProfileRev, provProfileOfferCompat, sbProfileRev,
                   allocPinnedRev, allocMintedBy, controlReadRecent, waitCall>>
provVars == <<provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
              resRelWire, memRelWire, unpersistedAlloc, joinPrechecked>>
witVars == <<lossTransientSeen, relRetrySeen,
             witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
             witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
             witLastMemberLeftAndPurgedBeforeAcquireReturned,
             witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
             witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
             witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>

vars == <<dedVars, shrVars, clnVars, stopVars, wsVars, allocMetaVars, provVars, witVars>>
startVars == <<startEnv, startReq, startRow, startSeen>>
allVars == <<vars, startVars>>

Wit(flagVal) == IF TrackWitness THEN flagVal ELSE FALSE

NoCall == [cls |-> "none", st |-> "none", job |-> "none", alloc |-> 0]

\* What holds the idle stop: a call without a result, or a process that runs. A process that nobody can see does not,
\* because the end of the pod is the proof (ToolsSandboxCallEnd).
SbCallIsBusy(c) == c.st = "pending" \/ c.job = "running"
\* What holds the folder, and so the member: also a process that nobody can see.
SbCallMayWrite(c) == c.st = "pending" \/ c.job \in {"running", "unknown"}

SbCallOwnedBy(kind, ownerId) ==
    /\ sbCall.alloc # 0
    /\ allocOwnerKind[sbCall.alloc] = kind
    /\ allocOwnerId[sbCall.alloc] = ownerId

\* A lost pod is not a pod that is gone. The call that hears of the loss closes its own row, and its process stays unknown.
CallHearsLoss(c, lostAlloc) ==
    IF c.alloc = lostAlloc /\ c.st = "pending" THEN {c, [c EXCEPT !.st = "failed", !.job = "unknown"]} ELSE {c}

\* Only the confirmed release of a pod proves that its call is over.
ReleaseEndsCall(c, goneAlloc) ==
    IF c.alloc # goneAlloc \/ Fault = "release-leaves-call-open" THEN c
    ELSE [c EXCEPT !.st = IF @ = "pending" THEN "failed" ELSE @, !.job = "exited"]

BumpRelCount(cnt, a, doBump) ==
    IF doBump THEN [cnt EXCEPT ![a] = IF cnt[a] < 2 THEN cnt[a] + 1 ELSE 2] ELSE cnt

NoPrep == [os |-> "none", folder |-> "none"]
NoSaved == [os |-> "none", folder |-> "none"]
NotMade == [flag |-> "none", explicit |-> FALSE]

StartInit ==
    /\ \E d \in {"windows", "linux"}, m \in BOOLEAN, f \in BOOLEAN :
         startEnv = IF Scenario = "start-folder"
                    THEN [def |-> d, defChanges |-> 0, mapped |-> m, everMapped |-> m, flag |-> f, flagChanges |-> 0]
                    ELSE [def |-> "linux", defChanges |-> 0, mapped |-> FALSE, everMapped |-> FALSE,
                          flag |-> FALSE, flagChanges |-> 0]
    /\ startReq = [pc |-> "idle", explicit |-> FALSE, need |-> "none", prep |-> NoPrep, prepares |-> 0, flag |-> FALSE]
    /\ startRow = [st |-> "none", os |-> "none", folder |-> "none", first |-> NoSaved, cleared |-> FALSE]
    /\ startSeen = [listed |-> "none", ran |-> "none", authorized |-> TRUE, compute |-> FALSE, repeated |-> FALSE,
                    made |-> NotMade]

StartTypeOK ==
    /\ startEnv \in [def : {"windows", "linux"}, defChanges : 0..3, mapped : BOOLEAN, everMapped : BOOLEAN,
                     flag : BOOLEAN, flagChanges : 0..2]
    /\ startReq \in [pc : {"idle", "prepare", "commit", "refused", "busy", "off", "unreadable"}, explicit : BOOLEAN,
                     need : {"none", "windows", "linux"},
                     prep : [os : {"none", "windows", "linux"}, folder : {"none", "windows", "linux"}],
                     prepares : 0..2, flag : BOOLEAN]
    /\ startRow \in [st : {"none", "live", "deleted"}, os : {"none", "windows", "linux", "worker"},
                     folder : {"none", "windows", "linux"},
                     first : [os : {"none", "windows", "linux", "worker"}, folder : {"none", "windows", "linux"}],
                     cleared : BOOLEAN]
    /\ startSeen \in [listed : {"none", "windows", "linux"}, ran : {"none", "windows", "linux"},
                      authorized : BOOLEAN, compute : BOOLEAN, repeated : BOOLEAN,
                      made : [flag : {"none", "on", "off"}, explicit : BOOLEAN]]

TypeOK ==
    /\ StartTypeOK
    /\ currSessionLife \in 0..MaxLifetimes
    /\ dedRowState \in [Lifetimes -> {"unused", "live", "deleted", "purged"}]
    /\ dedCompState \in [Lifetimes -> {"none", "stopped", "starting", "running", "stopping", "deleting", "deleted"}]
    /\ dedBindState \in [Lifetimes -> {"none", "active", "revoked", "cascaded"}]
    /\ dedAlloc \in [Lifetimes -> 0..MaxAllocs]
    /\ dedEpoch \in [Lifetimes -> 0..MaxEpoch]
    /\ dedHasHandle \in [Lifetimes -> BOOLEAN]
    /\ namedBoxId \in 0..MaxBoxes
    /\ boxState \in [Boxes -> {"unused", "preparing", "stopped", "starting", "running", "stopping", "deleting", "deleted"}]
    /\ boxRetired \in [Boxes -> BOOLEAN]
    /\ boxHasWsRef \in [Boxes -> BOOLEAN]
    /\ boxAlloc \in [Boxes -> 0..MaxAllocs]
    /\ memRowState \in [BoxMembers -> {"none", "live", "deleted", "purged"}]
    /\ memBindState \in [BoxMembers -> {"none", "active", "detaching", "detached", "revoked", "cascaded"}]
    /\ memAcqAttempted \in [BoxMembers -> BOOLEAN]
    /\ memEpoch \in [BoxMembers -> 0..MaxEpoch]
    /\ memHasHandle \in [BoxMembers -> BOOLEAN]
    /\ sessCleanup \in [BoxMembers -> {"none", "pending", "in_progress", "completed"}]
    /\ resCleanup \in [Allocs -> {"none", "pending", "in_progress", "completed"}]
    /\ wsCleanup \in [Boxes -> {"none", "pending", "in_progress", "completed"}]
    /\ {dbIdleExpired, workerClockSkewed, stoppedByIdleSweep, sandboxKeyedClosed,
        callRanAfterReacquire,
        witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded} \subseteq BOOLEAN
    /\ sbCall.cls \in {"none", "read", "write"}
    /\ sbCall.st \in {"none", "pending", "completed", "failed"}
    /\ sbCall.job \in {"none", "running", "unknown", "exited"}
    /\ sbCall.alloc \in 0..MaxAllocs
    /\ lostAllocs \subseteq Allocs
    /\ relEnqueuedCount \in [Allocs -> 0..2]
    /\ stoppedAllocs \subseteq Allocs
    /\ wsHeld \in [Boxes -> BOOLEAN]
    /\ wsClosedBoxes \subseteq Boxes
    /\ wsRetainWire \in [Boxes -> {"idle", "req", "ok", "fail"}]
    /\ wsReleaseWire \in [Boxes -> {"idle", "req", "ok", "fail"}]
    /\ nextAlloc \in 1..(MaxAllocs + 1)
    /\ allocOwnerKind \in [Allocs -> {"none", "dedicated", "shared"}]
    /\ allocOwnerId \in [Allocs -> 0..MaxOwnerId]
    /\ provProfileRev \in 1..2
    /\ provProfileOfferCompat \in BOOLEAN
    /\ sbProfileRev \in 1..2
    /\ allocPinnedRev \in [Allocs -> 0..2]
    /\ allocMintedBy \in [Allocs -> {"none", "invoke", "control_read"}]
    /\ controlReadRecent \in BOOLEAN
    /\ waitCall.st \in {"none", "arrived_warm_old", "waiting_stopping", "ran_new", "ran_old", "failed_busy"}
    /\ waitCall.oldAlloc \in 0..MaxAllocs
    /\ waitCall.ranAlloc \in 0..MaxAllocs
    /\ provState \in [Allocs -> {"unseen", "creating", "live", "lost", "closed"}]
    /\ provRevokedMembers \subseteq BoxMembers
    /\ acqWire \in [Allocs -> {"idle", "req", "working", "ok", "err_transient", "err_lost"}]
    /\ acqCallerMember \in [Allocs -> 0..MaxMembers]
    /\ acqCallerEpoch \in [Allocs -> 0..MaxEpoch]
    /\ resRelWire \in [Allocs -> {"idle", "req_self", "req_curr", "confirmed", "unconfirmed"}]
    /\ memRelWire \in [BoxMembers -> {"idle", "req", "confirmed", "unconfirmed"}]
    /\ unpersistedAlloc \in [Lifetimes -> 0..MaxAllocs]
    /\ joinPrechecked \in [BoxMembers -> BOOLEAN]
    /\ lossTransientSeen \in BOOLEAN
    /\ relRetrySeen \subseteq Allocs
    /\ {witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
        witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
        witLastMemberLeftAndPurgedBeforeAcquireReturned,
        witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
        witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
        witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed} \subseteq BOOLEAN

Init ==
    /\ currSessionLife = 0
    /\ dedRowState = [l \in Lifetimes |-> "unused"]
    /\ dedCompState = [l \in Lifetimes |-> "none"]
    /\ dedBindState = [l \in Lifetimes |-> "none"]
    /\ dedAlloc = [l \in Lifetimes |-> 0]
    /\ dedEpoch = [l \in Lifetimes |-> 0]
    /\ dedHasHandle = [l \in Lifetimes |-> FALSE]
    /\ namedBoxId = 0
    /\ boxState = [b \in Boxes |-> "unused"]
    /\ boxRetired = [b \in Boxes |-> FALSE]
    /\ boxHasWsRef = [b \in Boxes |-> FALSE]
    /\ boxAlloc = [b \in Boxes |-> 0]
    /\ memRowState = [bm \in BoxMembers |-> "none"]
    /\ memBindState = [bm \in BoxMembers |-> "none"]
    /\ memAcqAttempted = [bm \in BoxMembers |-> FALSE]
    /\ memEpoch = [bm \in BoxMembers |-> 0]
    /\ memHasHandle = [bm \in BoxMembers |-> FALSE]
    /\ sessCleanup = [bm \in BoxMembers |-> "none"]
    /\ resCleanup = [a \in Allocs |-> "none"]
    /\ wsCleanup = [b \in Boxes |-> "none"]
    /\ dbIdleExpired = FALSE
    /\ workerClockSkewed = FALSE
    /\ sbCall = NoCall
    /\ stoppedByIdleSweep = FALSE
    /\ lostAllocs = {}
    /\ sandboxKeyedClosed = FALSE
    /\ relEnqueuedCount = [a \in Allocs |-> 0]
    /\ stoppedAllocs = {}
    /\ callRanAfterReacquire = FALSE
    /\ witStopRefusedByRunningBgJob = FALSE
    /\ witStoppedReacquiredAndCallSucceeded = FALSE
    /\ wsHeld = [b \in Boxes |-> FALSE]
    /\ wsClosedBoxes = {}
    /\ wsRetainWire = [b \in Boxes |-> "idle"]
    /\ wsReleaseWire = [b \in Boxes |-> "idle"]
    /\ nextAlloc = 1
    /\ allocOwnerKind = [a \in Allocs |-> "none"]
    /\ allocOwnerId = [a \in Allocs |-> 0]
    /\ provProfileRev = 1
    /\ provProfileOfferCompat = TRUE
    /\ sbProfileRev = 1
    /\ allocPinnedRev = [a \in Allocs |-> 0]
    /\ allocMintedBy = [a \in Allocs |-> "none"]
    /\ controlReadRecent = FALSE
    /\ waitCall = [st |-> "none", oldAlloc |-> 0, ranAlloc |-> 0]
    /\ provState = [a \in Allocs |-> "unseen"]
    /\ provRevokedMembers = {}
    /\ acqWire = [a \in Allocs |-> "idle"]
    /\ acqCallerMember = [a \in Allocs |-> 0]
    /\ acqCallerEpoch = [a \in Allocs |-> 0]
    /\ resRelWire = [a \in Allocs |-> "idle"]
    /\ memRelWire = [bm \in BoxMembers |-> "idle"]
    /\ unpersistedAlloc = [l \in Lifetimes |-> 0]
    /\ joinPrechecked = [bm \in BoxMembers |-> FALSE]
    /\ lossTransientSeen = FALSE
    /\ relRetrySeen = {}
    /\ witDeleteDuringPendingAcquire = FALSE
    /\ witRestoredWhileOldCleanupPending = FALSE
    /\ witJoinDeleteSerializedRefusal = FALSE
    /\ witMemberLeftDuringAcquire = FALSE
    /\ witLastMemberLeftAndPurgedBeforeAcquireReturned = FALSE
    /\ witReleaseBeforeCreateClosedId = FALSE
    /\ witTwoMembersReportedConfirmedLoss = FALSE
    /\ witInterruptedPreparingCleanedUp = FALSE
    /\ witRetiredPreservedWorkspace = FALSE
    /\ witLossThenDeleteCompleted = FALSE
    /\ witRetainRacedDeleteAndClosed = FALSE
    /\ StartInit

-----------------------------------------------------------------------------
(* 1. Dedicated session CMS transactions                                   *)

CreateDedicatedSession ==
    /\ Scenario = "dedicated"
    /\ currSessionLife = 0
    /\ \E l \in Lifetimes :
        /\ dedRowState[l] = "unused"
        /\ \A l2 \in Lifetimes : l2 < l => dedRowState[l2] # "unused"
        /\ currSessionLife' = l
        /\ dedRowState' = [dedRowState EXCEPT ![l] = "live"]
        /\ dedCompState' = [dedCompState EXCEPT ![l] = "stopped"]
        /\ dedBindState' = [dedBindState EXCEPT ![l] = "active"]
    /\ UNCHANGED <<dedAlloc, dedEpoch, dedHasHandle, shrVars, clnVars, stopVars, wsVars,
                   allocMetaVars, provVars, witVars>>

RestoreDedicatedSession ==
    /\ Scenario = "dedicated"
    /\ currSessionLife # 0
    /\ dedRowState[currSessionLife] \in {"deleted", "purged"}
    /\ \E l \in Lifetimes :
        /\ dedRowState[l] = "unused"
        /\ \A l2 \in Lifetimes : l2 < l => dedRowState[l2] # "unused"
        /\ currSessionLife' = l
        /\ dedRowState' = [dedRowState EXCEPT ![l] = "live"]
        /\ dedCompState' = [dedCompState EXCEPT ![l] = "stopped"]
        /\ dedBindState' = [dedBindState EXCEPT ![l] = "active"]
        /\ dbIdleExpired' = FALSE
        /\ workerClockSkewed' = FALSE
        /\ sbCall' = NoCall
        /\ stoppedByIdleSweep' = FALSE
        /\ UNCHANGED lostAllocs
        /\ witRestoredWhileOldCleanupPending' =
             (witRestoredWhileOldCleanupPending
              \/ Wit(\E a \in Allocs : resCleanup[a] \in {"pending", "in_progress"}))
    /\ UNCHANGED <<dedAlloc, dedEpoch, dedHasHandle, shrVars, clnVars,
                   sandboxKeyedClosed, relEnqueuedCount, stoppedAllocs, callRanAfterReacquire,
                   witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                   wsVars, allocMetaVars, provVars,
                   lossTransientSeen, relRetrySeen,
                   witDeleteDuringPendingAcquire, witJoinDeleteSerializedRefusal,
                   witMemberLeftDuringAcquire,
                   witLastMemberLeftAndPurgedBeforeAcquireReturned,
                   witReleaseBeforeCreateClosedId,
                   witTwoMembersReportedConfirmedLoss,
                   witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                   witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>

\* Fault control: call provider before persisting allocation_id in CMS.
StartAcquireWithoutIntent(l) ==
    /\ Scenario = "dedicated" /\ Fault = "skip-precall-intent"
    /\ dedRowState[l] = "live" /\ dedBindState[l] = "active"
    /\ dedAlloc[l] = 0 /\ unpersistedAlloc[l] = 0 /\ nextAlloc <= MaxAllocs
    /\ LET a == nextAlloc IN
        /\ nextAlloc' = a + 1
        /\ allocOwnerKind' = [allocOwnerKind EXCEPT ![a] = "dedicated"]
        /\ allocOwnerId' = [allocOwnerId EXCEPT ![a] = l]
        /\ allocPinnedRev' = [allocPinnedRev EXCEPT ![a] = sbProfileRev]
        /\ allocMintedBy' = [allocMintedBy EXCEPT ![a] = "invoke"]
        /\ unpersistedAlloc' = [unpersistedAlloc EXCEPT ![l] = a]
        /\ acqWire' = [acqWire EXCEPT ![a] = "req"]
        /\ acqCallerMember' = [acqCallerMember EXCEPT ![a] = 0]
        /\ acqCallerEpoch' = [acqCallerEpoch EXCEPT ![a] = 1]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars,
                   provProfileRev, provProfileOfferCompat, sbProfileRev, controlReadRecent, waitCall,
                   provState, provRevokedMembers, resRelWire, memRelWire,
                   joinPrechecked, witVars>>

-----------------------------------------------------------------------------
(* 2. Shared named-sandbox CMS & Workspace retention transactions          *)

ReserveSharedToolsSandbox ==
    /\ Scenario = "shared"
    /\ namedBoxId = 0
    /\ \E b \in Boxes :
        /\ boxState[b] = "unused"
        /\ \A b2 \in Boxes : b2 < b => boxState[b2] = "deleted"
        /\ namedBoxId' = b
        /\ boxState' = [boxState EXCEPT ![b] = "preparing"]
        /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "req"]
        /\ dbIdleExpired' = FALSE
        /\ workerClockSkewed' = FALSE
        /\ sbCall' = NoCall
        /\ stoppedByIdleSweep' = FALSE
        /\ UNCHANGED lostAllocs
    /\ UNCHANGED <<dedVars, boxRetired, boxHasWsRef, boxAlloc,
                   memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                   clnVars, sandboxKeyedClosed, relEnqueuedCount, stoppedAllocs,
                   callRanAfterReacquire,
                   witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                   wsHeld, wsClosedBoxes, wsReleaseWire, allocMetaVars, provVars, witVars>>

\* External retainForSandbox: may also complete on the wire AFTER delete/abort/retire
\* started! Permanent closure by sandboxId (wsClosedBoxes) bars late hold creation.
WorkspaceRetainForSandbox(b) ==
    /\ Scenario = "shared"
    /\ (wsRetainWire[b] = "req" \/ (boxState[b] = "preparing" /\ wsRetainWire[b] = "idle"))
    /\ IF b \in wsClosedBoxes /\ Fault # "m5-late-retain-after-release" THEN
           /\ UNCHANGED wsHeld
           /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "fail"]
       ELSE
           \/ /\ wsHeld' = [wsHeld EXCEPT ![b] = TRUE]
              /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "ok"]
           \/ /\ wsHeld' = [wsHeld EXCEPT ![b] = TRUE]
              /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "idle"]   \* retained, reply lost / crash!
           \/ /\ ~wsHeld[b]
              /\ wsHeld' = wsHeld
              /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "fail"]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsClosedBoxes, wsReleaseWire,
                   allocMetaVars, provVars, witVars>>

\* Review M5: if retention completes after box moved out of preparing (e.g. deleting),
\* refuse and ensure workspace cleanup reconciles/releases any late hold.
CompleteSharedToolsSandboxRetention(b) ==
    /\ Scenario = "shared"
    /\ wsRetainWire[b] \in {"ok", "fail"}
    /\ IF wsRetainWire[b] = "fail" THEN
           /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "idle"]
           /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsHeld, wsClosedBoxes,
                          wsReleaseWire, allocMetaVars, provVars, witVars>>
       ELSE IF boxState[b] = "preparing" THEN
           /\ boxState' = [boxState EXCEPT ![b] = "stopped"]
           /\ boxHasWsRef' = [boxHasWsRef EXCEPT ![b] = TRUE]
           /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "idle"]
           /\ UNCHANGED <<dedVars, namedBoxId, boxRetired, boxAlloc,
                          memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                          clnVars, stopVars, wsHeld, wsClosedBoxes, wsReleaseWire,
                          allocMetaVars, provVars, witVars>>
       ELSE
           \* Row is no longer preparing (delete/retire/abort raced in-flight retain!):
           /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "idle"]
           /\ IF Fault = "m5-late-retain-after-release" THEN
                  UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsHeld, wsClosedBoxes,
                              wsReleaseWire, allocMetaVars, provVars, witVars>>
              ELSE
                  /\ IF ~boxRetired[b] /\ wsCleanup[b] # "in_progress" THEN
                         /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
                         /\ wsCleanup' = [wsCleanup EXCEPT ![b] = "pending"]
                     ELSE
                         UNCHANGED <<boxState, wsCleanup>>
                  /\ witRetainRacedDeleteAndClosed' =
                       (witRetainRacedDeleteAndClosed \/ Wit(TRUE))
                  /\ UNCHANGED <<dedVars, namedBoxId, boxRetired, boxHasWsRef, boxAlloc,
                                 memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                                 sessCleanup, resCleanup, stopVars, wsHeld, wsClosedBoxes, wsReleaseWire,
                                 allocMetaVars, provVars,
                                 lossTransientSeen, relRetrySeen,
                                 witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                                 witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                                 witLastMemberLeftAndPurgedBeforeAcquireReturned,
                                 witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
                                 witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                                 witLossThenDeleteCompleted>>

\* Review M5: aborting preparing when retention is proven failed (~wsHeld & fail)
\* deletes immediately; aborting while retention is unresolved ("req" or lost reply)
\* must enter "deleting" + workspace cleanup and keep the name reserved until closed!
AbortSharedToolsSandboxPreparation(b) ==
    /\ Scenario = "shared"
    /\ boxState[b] = "preparing"
    /\ IF wsRetainWire[b] = "fail" /\ ~wsHeld[b] THEN
           /\ namedBoxId' = IF namedBoxId = b THEN 0 ELSE namedBoxId
           /\ boxState' = [boxState EXCEPT ![b] = "deleted"]
           /\ wsRetainWire' = [wsRetainWire EXCEPT ![b] = "idle"]
           /\ UNCHANGED wsCleanup
       ELSE IF Fault = "m5-abort-preparing-frees-name-early" THEN
           /\ namedBoxId' = IF namedBoxId = b THEN 0 ELSE namedBoxId
           /\ boxState' = [boxState EXCEPT ![b] = "deleted"]
           /\ UNCHANGED <<wsRetainWire, wsCleanup>>
       ELSE
           /\ UNCHANGED <<namedBoxId, wsRetainWire>>
           /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
           /\ wsCleanup' = [wsCleanup EXCEPT ![b] =
                IF wsCleanup[b] = "none" THEN "pending" ELSE wsCleanup[b]]
    /\ UNCHANGED <<dedVars, boxRetired, boxHasWsRef, boxAlloc,
                   memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                   sessCleanup, resCleanup, stopVars, wsHeld, wsClosedBoxes, wsReleaseWire,
                   allocMetaVars, provVars, witVars>>

JoinToolsSandbox(b, m) ==
    /\ Scenario = "shared" /\ Fault # "unserialized-join-delete"
    /\ \/ boxState[b] \in {"stopped", "starting", "running"}
       \/ (AllowStop /\ boxState[b] = "stopping")
    /\ memRowState[<<b, m>>] = "none"
    /\ memRowState' = [memRowState EXCEPT ![<<b, m>>] = "live"]
    /\ memBindState' = [memBindState EXCEPT ![<<b, m>>] =
         IF boxState[b] = "stopping" /\ Fault = "stop-find-join-during-stopping-refused"
         THEN "revoked"
         ELSE "active"]
    /\ UNCHANGED <<dedVars, namedBoxId, boxState, boxRetired, boxHasWsRef, boxAlloc,
                   memAcqAttempted, memEpoch, memHasHandle,
                   clnVars, stopVars, wsVars, allocMetaVars, provVars, witVars>>

JoinPrecheck(b, m) ==
    /\ Scenario = "shared" /\ Fault = "unserialized-join-delete"
    /\ boxState[b] \in {"stopped", "starting", "running"}
    /\ memRowState[<<b, m>>] = "none" /\ ~joinPrechecked[<<b, m>>]
    /\ joinPrechecked' = [joinPrechecked EXCEPT ![<<b, m>>] = TRUE]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars, allocMetaVars,
                   provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                   resRelWire, memRelWire, unpersistedAlloc, witVars>>

JoinCommitUnserialized(b, m) ==
    /\ Scenario = "shared" /\ Fault = "unserialized-join-delete"
    /\ joinPrechecked[<<b, m>>] /\ memRowState[<<b, m>>] = "none"
    /\ memRowState' = [memRowState EXCEPT ![<<b, m>>] = "live"]
    /\ memBindState' = [memBindState EXCEPT ![<<b, m>>] = "active"]
    /\ joinPrechecked' = [joinPrechecked EXCEPT ![<<b, m>>] = FALSE]
    /\ UNCHANGED <<dedVars, namedBoxId, boxState, boxRetired, boxHasWsRef, boxAlloc,
                   memAcqAttempted, memEpoch, memHasHandle,
                   clnVars, stopVars, wsVars, allocMetaVars,
                   provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                   resRelWire, memRelWire, unpersistedAlloc, witVars>>

-----------------------------------------------------------------------------
(* 3. Acquire, completeAcquire, and allocation-loss transactions           *)

\* Retryable SANDBOX_BUSY refusal while compute_state = 'stopping' (cms.ts:6589):
AcquireDuringStoppingRefused ==
    /\ AllowStop /\ Fault # "stop-allows-acquire-during-stopping"
    /\ \/ (Scenario = "dedicated" /\ \E l \in Lifetimes :
             dedRowState[l] = "live" /\ dedBindState[l] = "active" /\ dedCompState[l] = "stopping")
       \/ (Scenario = "shared" /\ \E b \in Boxes, m \in Members :
             boxState[b] = "stopping" /\ memBindState[<<b, m>>] = "active")
    /\ UNCHANGED vars
RefuseToolsSandboxAcquireWhileStopping == AcquireDuringStoppingRefused

BeginToolsSandboxAcquire ==
    \/ /\ Scenario = "dedicated" /\ Fault # "skip-precall-intent"
       /\ \E l \in Lifetimes :
           /\ dedRowState[l] = "live" /\ dedBindState[l] = "active"
           /\ dedCompState[l] \in
                (IF Fault = "stop-allows-acquire-during-stopping"
                 THEN {"stopped", "starting", "running", "stopping"}
                 ELSE {"stopped", "starting", "running"})
           /\ dedEpoch[l] < MaxEpoch
           /\ LET mintNew == (dedAlloc[l] = 0 \/ dedCompState[l] = "stopping") IN
              /\ (mintNew => nextAlloc <= MaxAllocs)
              /\ IF Fault = "stop-sandbox-keyed-closure-blocks-reacquire"
                    /\ stoppedAllocs # {} /\ mintNew THEN
                     /\ sandboxKeyedClosed' = TRUE
                     /\ UNCHANGED <<dedVars, shrVars, clnVars,
                                    dbIdleExpired, workerClockSkewed, sbCall, stoppedByIdleSweep,
                                    lostAllocs, relEnqueuedCount, stoppedAllocs,
                                    callRanAfterReacquire,
                                    witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                                    wsVars, allocMetaVars, provVars, witVars>>
                 ELSE
                     LET a == IF mintNew THEN nextAlloc ELSE dedAlloc[l]
                         nep == dedEpoch[l] + 1
                         hasSnap == IF Fault = "stm2-null-snapshot-before-first-mint"
                                    THEN (stoppedAllocs # {})
                                    ELSE TRUE
                         repinAllowed ==
                             (~EnableRepinAndControlRead
                              \/ provProfileRev = sbProfileRev
                              \/ ~hasSnap
                              \/ provProfileOfferCompat
                              \/ Fault = "stop-repin-ignores-incompatible-offer")
                         nextRev ==
                             IF ~EnableRepinAndControlRead THEN sbProfileRev
                             ELSE IF mintNew THEN provProfileRev
                             ELSE IF Fault = "stop-repin-running-allocation" THEN provProfileRev
                             ELSE sbProfileRev
                     IN /\ (mintNew => repinAllowed)
                        /\ acqWire[a] = "idle"
                        /\ nextAlloc' = IF mintNew THEN a + 1 ELSE nextAlloc
                        /\ allocOwnerKind' = IF mintNew THEN [allocOwnerKind EXCEPT ![a] = "dedicated"] ELSE allocOwnerKind
                        /\ allocOwnerId' = IF mintNew THEN [allocOwnerId EXCEPT ![a] = l] ELSE allocOwnerId
                        /\ sbProfileRev' = nextRev
                        /\ allocPinnedRev' = IF mintNew THEN [allocPinnedRev EXCEPT ![a] = nextRev] ELSE allocPinnedRev
                        /\ allocMintedBy' = IF mintNew THEN [allocMintedBy EXCEPT ![a] = "invoke"] ELSE allocMintedBy
                        /\ dedAlloc' = [dedAlloc EXCEPT ![l] = a]
                        /\ dedCompState' = [dedCompState EXCEPT ![l] =
                             IF dedCompState[l] \in {"stopped", "stopping"} THEN "starting" ELSE dedCompState[l]]
                        /\ dedEpoch' = [dedEpoch EXCEPT ![l] = nep]
                        /\ acqWire' = [acqWire EXCEPT ![a] = "req"]
                        /\ acqCallerMember' = [acqCallerMember EXCEPT ![a] = 0]
                        /\ acqCallerEpoch' = [acqCallerEpoch EXCEPT ![a] = nep]
                        /\ dbIdleExpired' = FALSE
                        /\ workerClockSkewed' = FALSE
                        /\ stoppedByIdleSweep' = FALSE
                        /\ UNCHANGED lostAllocs
                        /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedHasHandle,
                                       shrVars, clnVars, sbCall, sandboxKeyedClosed, relEnqueuedCount,
                                       stoppedAllocs, callRanAfterReacquire,
                                       witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                                       wsVars, provProfileRev, provProfileOfferCompat, controlReadRecent, waitCall,
                                       provState, provRevokedMembers,
                                       resRelWire, memRelWire, unpersistedAlloc, joinPrechecked, witVars>>
    \/ /\ Scenario = "shared"
       /\ \E b \in Boxes, m \in Members :
           /\ boxState[b] \in
                (IF Fault = "stop-allows-acquire-during-stopping"
                 THEN {"stopped", "starting", "running", "stopping"}
                 ELSE {"stopped", "starting", "running"})
           /\ memBindState[<<b, m>>] = "active"
           /\ memEpoch[<<b, m>>] < MaxEpoch
           /\ LET mintNew == (boxAlloc[b] = 0 \/ boxState[b] = "stopping") IN
              /\ (mintNew => nextAlloc <= MaxAllocs)
              /\ IF Fault = "stop-sandbox-keyed-closure-blocks-reacquire"
                    /\ stoppedAllocs # {} /\ mintNew THEN
                     /\ sandboxKeyedClosed' = TRUE
                     /\ UNCHANGED <<dedVars, shrVars, clnVars,
                                    dbIdleExpired, workerClockSkewed, sbCall, stoppedByIdleSweep,
                                    lostAllocs, relEnqueuedCount, stoppedAllocs,
                                    callRanAfterReacquire,
                                    witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                                    wsVars, allocMetaVars, provVars, witVars>>
                 ELSE
                     LET a == IF mintNew THEN nextAlloc ELSE boxAlloc[b]
                         nep == memEpoch[<<b, m>>] + 1
                         hasSnap == IF Fault = "stm2-null-snapshot-before-first-mint"
                                    THEN (stoppedAllocs # {})
                                    ELSE TRUE
                         repinAllowed ==
                             (~EnableRepinAndControlRead
                              \/ provProfileRev = sbProfileRev
                              \/ ~hasSnap
                              \/ provProfileOfferCompat
                              \/ Fault = "stop-repin-ignores-incompatible-offer")
                         nextRev ==
                             IF ~EnableRepinAndControlRead THEN sbProfileRev
                             ELSE IF mintNew THEN provProfileRev
                             ELSE IF Fault = "stop-repin-running-allocation" THEN provProfileRev
                             ELSE sbProfileRev
                     IN /\ (mintNew => repinAllowed)
                        /\ acqWire[a] = "idle"
                        /\ nextAlloc' = IF mintNew THEN a + 1 ELSE nextAlloc
                        /\ allocOwnerKind' = IF mintNew THEN [allocOwnerKind EXCEPT ![a] = "shared"] ELSE allocOwnerKind
                        /\ allocOwnerId' = IF mintNew THEN [allocOwnerId EXCEPT ![a] = b] ELSE allocOwnerId
                        /\ sbProfileRev' = nextRev
                        /\ allocPinnedRev' = IF mintNew THEN [allocPinnedRev EXCEPT ![a] = nextRev] ELSE allocPinnedRev
                        /\ allocMintedBy' = IF mintNew THEN [allocMintedBy EXCEPT ![a] = "invoke"] ELSE allocMintedBy
                        /\ boxAlloc' = [boxAlloc EXCEPT ![b] = a]
                        /\ boxState' = [boxState EXCEPT ![b] =
                             IF boxState[b] \in {"stopped", "stopping"} THEN "starting" ELSE boxState[b]]
                        /\ memAcqAttempted' = [memAcqAttempted EXCEPT ![<<b, m>>] = TRUE]
                        /\ memEpoch' = [memEpoch EXCEPT ![<<b, m>>] = nep]
                        /\ acqWire' = [acqWire EXCEPT ![a] = "req"]
                        /\ acqCallerMember' = [acqCallerMember EXCEPT ![a] = m]
                        /\ acqCallerEpoch' = [acqCallerEpoch EXCEPT ![a] = nep]
                        /\ dbIdleExpired' = FALSE
                        /\ workerClockSkewed' = FALSE
                        /\ stoppedByIdleSweep' = FALSE
                        /\ UNCHANGED lostAllocs
                        /\ UNCHANGED <<dedVars, namedBoxId, boxRetired, boxHasWsRef,
                                       memRowState, memBindState, memHasHandle,
                                       clnVars, sbCall, sandboxKeyedClosed, relEnqueuedCount,
                                       stoppedAllocs, callRanAfterReacquire,
                                       witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                                       wsVars, provProfileRev, provProfileOfferCompat, controlReadRecent, waitCall,
                                       provState, provRevokedMembers,
                                       resRelWire, memRelWire, unpersistedAlloc, joinPrechecked, witVars>>

ProviderAcquire(a) ==
    /\ acqWire[a] = "req"
    /\ IF provState[a] \in {"closed", "lost"} THEN
           acqWire' = [acqWire EXCEPT ![a] = "err_lost"] /\ UNCHANGED provState
       ELSE IF allocOwnerKind[a] = "shared"
               /\ <<allocOwnerId[a], acqCallerMember[a]>> \in provRevokedMembers THEN
           acqWire' = [acqWire EXCEPT ![a] = "err_transient"] /\ UNCHANGED provState
       ELSE IF provState[a] = "live" THEN
           /\ UNCHANGED provState
           /\ \E r \in {"ok", "err_transient", "idle"} :
                acqWire' = [acqWire EXCEPT ![a] = r]
       ELSE
           /\ provState' = [provState EXCEPT ![a] = "creating"]
           /\ acqWire' = [acqWire EXCEPT ![a] = "working"]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars, allocMetaVars,
                   provRevokedMembers, acqCallerMember, acqCallerEpoch,
                   resRelWire, memRelWire, unpersistedAlloc, joinPrechecked, witVars>>

ProviderFinishCreate(a) ==
    /\ provState[a] = "creating"
    /\ \/ /\ provState' = [provState EXCEPT ![a] = "live"]
          /\ acqWire' = [acqWire EXCEPT ![a] =
                IF acqWire[a] = "working"
                   /\ ~(allocOwnerKind[a] = "shared"
                        /\ <<allocOwnerId[a], acqCallerMember[a]>> \in provRevokedMembers)
                THEN "ok"
                ELSE "idle"]
       \/ /\ provState' = [provState EXCEPT ![a] = "live"]
          /\ acqWire' = [acqWire EXCEPT ![a] = "idle"]   \* created, reply lost!
       \/ /\ provState' = [provState EXCEPT ![a] = "unseen"]
          /\ acqWire' = [acqWire EXCEPT ![a] = IF acqWire[a] = "working" THEN "err_transient" ELSE "idle"]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars, allocMetaVars,
                   provRevokedMembers, acqCallerMember, acqCallerEpoch,
                   resRelWire, memRelWire, unpersistedAlloc, joinPrechecked, witVars>>

ProviderLoseLiveCompute(a) ==
    /\ AllowLoss /\ provState[a] = "live"
    /\ provState' = [provState EXCEPT ![a] = "lost"]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars, allocMetaVars,
                   provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                   resRelWire, memRelWire, unpersistedAlloc, joinPrechecked, witVars>>

CompleteToolsSandboxAcquire(a) ==
    /\ acqWire[a] \in {"ok", "err_transient", "err_lost"}
    /\ acqWire' = [acqWire EXCEPT ![a] = "idle"]
    /\ UNCHANGED stopVars
    /\ IF acqWire[a] # "ok" THEN
           UNCHANGED <<dedVars, shrVars, clnVars, wsVars, allocMetaVars,
                       provState, provRevokedMembers, acqCallerMember, acqCallerEpoch,
                       resRelWire, memRelWire, unpersistedAlloc, joinPrechecked, witVars>>
       ELSE IF allocOwnerKind[a] = "dedicated" THEN
           LET l == allocOwnerId[a] IN
           /\ UNCHANGED <<shrVars, clnVars, wsVars, allocMetaVars,
                          provState, provRevokedMembers, acqCallerMember, acqCallerEpoch,
                          resRelWire, memRelWire, joinPrechecked,
                          lossTransientSeen, relRetrySeen,
                          witRestoredWhileOldCleanupPending, witJoinDeleteSerializedRefusal,
                          witMemberLeftDuringAcquire,
                          witLastMemberLeftAndPurgedBeforeAcquireReturned,
                          witReleaseBeforeCreateClosedId,
                          witTwoMembersReportedConfirmedLoss,
                          witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                          witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
           /\ IF Fault = "unfenced-acquire-reply" THEN
                  /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedEpoch,
                                 unpersistedAlloc, witDeleteDuringPendingAcquire>>
                  /\ IF currSessionLife # 0 THEN
                         /\ dedAlloc' = [dedAlloc EXCEPT ![currSessionLife] = a]
                         /\ dedCompState' = [dedCompState EXCEPT ![currSessionLife] = "running"]
                         /\ dedHasHandle' = [dedHasHandle EXCEPT ![currSessionLife] = TRUE]
                     ELSE
                         UNCHANGED <<dedAlloc, dedCompState, dedHasHandle>>
              ELSE IF Fault = "skip-precall-intent" THEN
                  /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedEpoch,
                                 witDeleteDuringPendingAcquire>>
                  /\ IF dedRowState[l] = "live" /\ dedBindState[l] = "active" /\ unpersistedAlloc[l] = a THEN
                         /\ dedAlloc' = [dedAlloc EXCEPT ![l] = a]
                         /\ dedCompState' = [dedCompState EXCEPT ![l] = "running"]
                         /\ dedHasHandle' = [dedHasHandle EXCEPT ![l] = TRUE]
                         /\ unpersistedAlloc' = [unpersistedAlloc EXCEPT ![l] = 0]
                     ELSE
                         UNCHANGED <<dedAlloc, dedCompState, dedHasHandle, unpersistedAlloc>>
              ELSE
                  /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedAlloc, dedEpoch,
                                 unpersistedAlloc>>
                  /\ IF dedRowState[l] = "live" /\ dedBindState[l] = "active"
                        /\ dedCompState[l] \in {"starting", "running"}
                        /\ dedAlloc[l] = a /\ dedEpoch[l] = acqCallerEpoch[a]
                     THEN /\ dedCompState' = [dedCompState EXCEPT ![l] = "running"]
                          /\ dedHasHandle' = [dedHasHandle EXCEPT ![l] = TRUE]
                          /\ UNCHANGED witDeleteDuringPendingAcquire
                     ELSE /\ UNCHANGED <<dedCompState, dedHasHandle>>
                          /\ witDeleteDuringPendingAcquire' =
                               (witDeleteDuringPendingAcquire \/ Wit(dedRowState[l] \in {"deleted", "purged"}))
       ELSE
           LET b == allocOwnerId[a]
               m == acqCallerMember[a]
               bm == <<b, m>>
           IN
           /\ UNCHANGED <<dedVars, clnVars, wsVars, allocMetaVars,
                          provState, provRevokedMembers, acqCallerMember, acqCallerEpoch,
                          resRelWire, memRelWire, unpersistedAlloc, joinPrechecked,
                          lossTransientSeen, relRetrySeen,
                          witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                          witJoinDeleteSerializedRefusal,
                          witLastMemberLeftAndPurgedBeforeAcquireReturned,
                          witReleaseBeforeCreateClosedId,
                          witTwoMembersReportedConfirmedLoss,
                          witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                          witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
           /\ IF Fault = "unfenced-acquire-reply" THEN
                  /\ boxState' = [boxState EXCEPT ![b] = "running"]
                  /\ memHasHandle' = [memHasHandle EXCEPT ![bm] = TRUE]
                  /\ UNCHANGED <<namedBoxId, boxRetired, boxHasWsRef, boxAlloc,
                                 memRowState, memBindState, memAcqAttempted, memEpoch,
                                 witMemberLeftDuringAcquire>>
              ELSE IF memBindState[bm] = "active" /\ boxState[b] \in {"starting", "running"}
                      /\ boxAlloc[b] = a /\ memEpoch[bm] = acqCallerEpoch[a]
              THEN /\ boxState' = [boxState EXCEPT ![b] = "running"]
                   /\ memHasHandle' = [memHasHandle EXCEPT ![bm] = TRUE]
                   /\ UNCHANGED <<namedBoxId, boxRetired, boxHasWsRef, boxAlloc,
                                  memRowState, memBindState, memAcqAttempted, memEpoch,
                                  witMemberLeftDuringAcquire>>
              ELSE /\ UNCHANGED <<namedBoxId, boxState, boxRetired, boxHasWsRef, boxAlloc,
                                  memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle>>
                   /\ witMemberLeftDuringAcquire' =
                        (witMemberLeftDuringAcquire \/ Wit(memBindState[bm] # "active"))

\* Race 7: member reports either transient PROVIDER_UNAVAILABLE or confirmed ALLOCATION_LOST.
ReportToolsSandboxAllocationLost(errKind) ==
    /\ AllowLoss
    /\ errKind \in {"PROVIDER_UNAVAILABLE", "ALLOCATION_LOST"}
    /\ (errKind = "PROVIDER_UNAVAILABLE" => ~lossTransientSeen)
    /\ \/ /\ Scenario = "dedicated"
          /\ \E l \in Lifetimes :
              /\ dedBindState[l] = "active" /\ dedAlloc[l] # 0
              /\ LET a == dedAlloc[l] IN
                 /\ (errKind = "ALLOCATION_LOST" => provState[a] = "lost")
                 /\ IF errKind = "PROVIDER_UNAVAILABLE" /\ Fault # "transport-outage-triggers-loss"
                    THEN /\ lossTransientSeen' = TRUE
                         /\ UNCHANGED <<dedVars, clnVars, sbCall, lostAllocs, relEnqueuedCount, allocMetaVars>>
                    ELSE /\ lossTransientSeen' = (lossTransientSeen \/ errKind = "PROVIDER_UNAVAILABLE")
                         /\ dedHasHandle' = [dedHasHandle EXCEPT ![l] = FALSE]
                         /\ sbCall' \in CallHearsLoss(sbCall, a)
                         /\ lostAllocs' = lostAllocs \cup {a}
                         /\ relEnqueuedCount' = BumpRelCount(relEnqueuedCount, a, resCleanup[a] = "none")
                         /\ IF Fault = "auto-replace-on-loss" /\ nextAlloc <= MaxAllocs THEN
                                /\ nextAlloc' = nextAlloc + 1
                                /\ allocOwnerKind' = [allocOwnerKind EXCEPT ![nextAlloc] = "dedicated"]
                                /\ allocOwnerId' = [allocOwnerId EXCEPT ![nextAlloc] = l]
                                /\ allocPinnedRev' = [allocPinnedRev EXCEPT ![nextAlloc] = sbProfileRev]
                                /\ allocMintedBy' = [allocMintedBy EXCEPT ![nextAlloc] = "invoke"]
                                /\ dedAlloc' = [dedAlloc EXCEPT ![l] = nextAlloc]
                                /\ dedCompState' = [dedCompState EXCEPT ![l] = "starting"]
                                /\ resCleanup' = [resCleanup EXCEPT ![a] =
                                    IF resCleanup[a] = "none" THEN "pending" ELSE resCleanup[a]]
                                /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedEpoch,
                                               sessCleanup, wsCleanup,
                                               provProfileRev, provProfileOfferCompat, sbProfileRev, controlReadRecent, waitCall>>
                            ELSE
                                /\ dedCompState' = [dedCompState EXCEPT ![l] =
                                    IF dedCompState[l] \in {"stopping", "deleting", "deleted"}
                                       /\ Fault # "stop-late-old-loss-stops-sandbox"
                                    THEN dedCompState[l]
                                    ELSE "stopping"]
                                /\ resCleanup' = [resCleanup EXCEPT ![a] =
                                    IF resCleanup[a] = "none" /\ Fault # "loss-starts-no-release" THEN "pending" ELSE resCleanup[a]]
                                /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedAlloc, dedEpoch,
                                               sessCleanup, wsCleanup, allocMetaVars>>
          /\ UNCHANGED <<shrVars, dbIdleExpired, workerClockSkewed, stoppedByIdleSweep,
                         sandboxKeyedClosed, stoppedAllocs, callRanAfterReacquire,
                         witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                         wsVars, provVars, relRetrySeen,
                         witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                         witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                         witLastMemberLeftAndPurgedBeforeAcquireReturned,
                         witReleaseBeforeCreateClosedId,
                         witTwoMembersReportedConfirmedLoss,
                         witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                         witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
       \/ /\ Scenario = "shared"
          /\ \E b \in Boxes, m \in Members :
              /\ memBindState[<<b, m>>] = "active" /\ boxAlloc[b] # 0
              /\ LET a == boxAlloc[b]
                     alreadyLost == (a \in lostAllocs)
                 IN
                 /\ (errKind = "ALLOCATION_LOST" => provState[a] = "lost")
                 /\ IF errKind = "PROVIDER_UNAVAILABLE" /\ Fault # "transport-outage-triggers-loss"
                    THEN /\ lossTransientSeen' = TRUE
                         /\ UNCHANGED <<shrVars, clnVars, sbCall, lostAllocs, relEnqueuedCount, allocMetaVars, witTwoMembersReportedConfirmedLoss>>
                    ELSE /\ lossTransientSeen' = (lossTransientSeen \/ errKind = "PROVIDER_UNAVAILABLE")
                         /\ memHasHandle' = [bm \in BoxMembers |->
                                IF bm[1] = b THEN FALSE ELSE memHasHandle[bm]]
                         /\ sbCall' \in CallHearsLoss(sbCall, a)
                         /\ lostAllocs' = lostAllocs \cup {a}
                         /\ relEnqueuedCount' = BumpRelCount(relEnqueuedCount, a, resCleanup[a] = "none")
                         /\ witTwoMembersReportedConfirmedLoss' =
                                (witTwoMembersReportedConfirmedLoss
                                 \/ Wit(errKind = "ALLOCATION_LOST" /\ alreadyLost))
                         /\ IF Fault = "auto-replace-on-loss" /\ nextAlloc <= MaxAllocs THEN
                                /\ nextAlloc' = nextAlloc + 1
                                /\ allocOwnerKind' = [allocOwnerKind EXCEPT ![nextAlloc] = "shared"]
                                /\ allocOwnerId' = [allocOwnerId EXCEPT ![nextAlloc] = b]
                                /\ allocPinnedRev' = [allocPinnedRev EXCEPT ![nextAlloc] = sbProfileRev]
                                /\ allocMintedBy' = [allocMintedBy EXCEPT ![nextAlloc] = "invoke"]
                                /\ boxAlloc' = [boxAlloc EXCEPT ![b] = nextAlloc]
                                /\ boxState' = [boxState EXCEPT ![b] = "starting"]
                                /\ resCleanup' = [resCleanup EXCEPT ![a] =
                                    IF resCleanup[a] = "none" THEN "pending" ELSE resCleanup[a]]
                                /\ UNCHANGED <<namedBoxId, boxRetired, boxHasWsRef,
                                               memRowState, memBindState, memAcqAttempted, memEpoch,
                                               sessCleanup, wsCleanup,
                                               provProfileRev, provProfileOfferCompat, sbProfileRev, controlReadRecent, waitCall>>
                            ELSE
                                /\ boxState' = [boxState EXCEPT ![b] =
                                    IF boxState[b] \in {"stopping", "deleting", "deleted"}
                                       /\ Fault # "stop-late-old-loss-stops-sandbox"
                                    THEN boxState[b]
                                    ELSE "stopping"]
                                /\ resCleanup' = [resCleanup EXCEPT ![a] =
                                    IF resCleanup[a] = "none" /\ Fault # "loss-starts-no-release" THEN "pending" ELSE resCleanup[a]]
                                /\ UNCHANGED <<namedBoxId, boxRetired, boxHasWsRef, boxAlloc,
                                               memRowState, memBindState, memAcqAttempted, memEpoch,
                                               sessCleanup, wsCleanup, allocMetaVars>>
          /\ UNCHANGED <<dedVars, dbIdleExpired, workerClockSkewed, stoppedByIdleSweep,
                         sandboxKeyedClosed, stoppedAllocs, callRanAfterReacquire,
                         witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                         wsVars, provVars, relRetrySeen,
                         witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                         witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                         witLastMemberLeftAndPurgedBeforeAcquireReturned,
                         witReleaseBeforeCreateClosedId,
                         witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                         witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>

-----------------------------------------------------------------------------
(* 4. Soft-delete, physical purge, detach, deleteToolsSandbox, retire      *)

SoftDeleteSession ==
    \/ /\ Scenario = "dedicated"
       /\ \E l \in Lifetimes :
           /\ dedRowState[l] = "live"
           /\ LET a == dedAlloc[l]
                  alreadyReleased == (a # 0 /\ resCleanup[a] = "completed")
                  needsResCleanup == (a # 0 /\ ~alreadyReleased)
                  dupRel == (needsResCleanup /\ resCleanup[a] # "none" /\ Fault = "stop-delete-during-stopping-double-or-revert")
              IN
              \/ \* Rolled-back delete transaction leaves session active and enqueues no cleanup.
                 UNCHANGED <<dedVars, clnVars, stoppedByIdleSweep, relEnqueuedCount, witVars>>
              \/ /\ dedRowState' = [dedRowState EXCEPT ![l] = "deleted"]
                 /\ dedBindState' = [dedBindState EXCEPT ![l] = "revoked"]
                 /\ dedHasHandle' = [dedHasHandle EXCEPT ![l] = FALSE]
                 /\ IF needsResCleanup THEN
                        /\ dedCompState' = [dedCompState EXCEPT ![l] = "deleting"]
                        /\ resCleanup' = [resCleanup EXCEPT ![a] =
                            IF resCleanup[a] = "none" THEN "pending" ELSE resCleanup[a]]
                        /\ relEnqueuedCount' = BumpRelCount(relEnqueuedCount, a, resCleanup[a] = "none" \/ dupRel)
                        /\ UNCHANGED <<sessCleanup, wsCleanup, witVars>>
                    ELSE
                        /\ dedCompState' = [dedCompState EXCEPT ![l] = "deleted"]
                        /\ UNCHANGED <<clnVars, relEnqueuedCount>>
                        /\ witLossThenDeleteCompleted' =
                             (witLossThenDeleteCompleted \/ Wit(lostAllocs \cap stoppedAllocs # {}))
                        /\ UNCHANGED <<lossTransientSeen, relRetrySeen,
                                       witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                                       witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                                       witLastMemberLeftAndPurgedBeforeAcquireReturned,
                                       witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
                                       witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                                       witRetainRacedDeleteAndClosed>>
                 /\ stoppedByIdleSweep' = FALSE
                 /\ UNCHANGED <<currSessionLife, dedAlloc, dedEpoch>>
       /\ UNCHANGED <<shrVars, dbIdleExpired, workerClockSkewed, sbCall,
                      lostAllocs, sandboxKeyedClosed, stoppedAllocs, callRanAfterReacquire,
                      witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                      wsVars, allocMetaVars, provVars>>
    \/ /\ Scenario = "shared" /\ ~EnableStoppingWait
       /\ \E b \in Boxes, m \in Members :
           LET bm == <<b, m>> IN
           /\ memRowState[bm] = "live" /\ memBindState[bm] = "active"
           /\ memRowState' = [memRowState EXCEPT ![bm] = "deleted"]
           /\ memHasHandle' = [memHasHandle EXCEPT ![bm] = FALSE]
           /\ IF memAcqAttempted[bm] /\ boxAlloc[b] # 0 THEN
                  /\ memBindState' = [memBindState EXCEPT ![bm] = "detaching"]
                  /\ sessCleanup' = [sessCleanup EXCEPT ![bm] =
                        IF sessCleanup[bm] = "none" THEN "pending" ELSE sessCleanup[bm]]
              ELSE
                  /\ memBindState' = [memBindState EXCEPT ![bm] = "revoked"]
                  /\ UNCHANGED sessCleanup
           /\ IF Fault = "member-leave-releases-shared-alloc" /\ boxAlloc[b] # 0 THEN
                  resCleanup' = [resCleanup EXCEPT ![boxAlloc[b]] =
                      IF resCleanup[boxAlloc[b]] = "none" THEN "pending" ELSE resCleanup[boxAlloc[b]]]
              ELSE
                  UNCHANGED resCleanup
           /\ UNCHANGED <<dedVars, namedBoxId, boxState, boxRetired, boxHasWsRef, boxAlloc,
                          memAcqAttempted, memEpoch, wsCleanup, stopVars, wsVars, allocMetaVars, provVars, witVars>>

\* Physical DELETE FROM sessions: cascades session_sandbox_bindings while
\* preserving tools_sandbox_cleanup rows (tests formal-finding-1!).
PurgeDeletedSession ==
    /\ AllowPurge
    /\ \/ /\ Scenario = "dedicated"
          /\ \E l \in Lifetimes :
              /\ dedRowState[l] = "deleted"
              /\ dedRowState' = [dedRowState EXCEPT ![l] = "purged"]
              /\ dedBindState' = [dedBindState EXCEPT ![l] = "cascaded"]
          /\ UNCHANGED <<currSessionLife, dedCompState, dedAlloc, dedEpoch, dedHasHandle,
                         shrVars, clnVars, stopVars, wsVars, allocMetaVars, provVars, witVars>>
       \/ /\ Scenario = "shared"
          /\ \E bm \in BoxMembers :
              /\ memRowState[bm] = "deleted"
              /\ memRowState' = [memRowState EXCEPT ![bm] = "purged"]
              /\ memBindState' = [memBindState EXCEPT ![bm] = "cascaded"]
          /\ UNCHANGED <<dedVars, namedBoxId, boxState, boxRetired, boxHasWsRef, boxAlloc,
                         memAcqAttempted, memEpoch, memHasHandle,
                         clnVars, stopVars, wsVars, allocMetaVars, provVars, witVars>>

DetachToolsSandboxSession(b, m) ==
    /\ Scenario = "shared"
    /\ LET bm == <<b, m>> IN
       /\ memBindState[bm] = "active"
       /\ ~(SbCallOwnedBy("shared", b) /\ SbCallMayWrite(sbCall))
       /\ memHasHandle' = [memHasHandle EXCEPT ![bm] = FALSE]
       /\ IF memAcqAttempted[bm] /\ boxAlloc[b] # 0 THEN
              /\ memBindState' = [memBindState EXCEPT ![bm] = "detaching"]
              /\ sessCleanup' = [sessCleanup EXCEPT ![bm] =
                    IF sessCleanup[bm] = "none" THEN "pending" ELSE sessCleanup[bm]]
          ELSE
              /\ memBindState' = [memBindState EXCEPT ![bm] = "detached"]
              /\ UNCHANGED sessCleanup
       /\ IF Fault = "member-leave-releases-shared-alloc" /\ boxAlloc[b] # 0 THEN
              resCleanup' = [resCleanup EXCEPT ![boxAlloc[b]] =
                  IF resCleanup[boxAlloc[b]] = "none" THEN "pending" ELSE resCleanup[boxAlloc[b]]]
          ELSE
              UNCHANGED resCleanup
    /\ UNCHANGED <<dedVars, namedBoxId, boxState, boxRetired, boxHasWsRef, boxAlloc,
                   memRowState, memAcqAttempted, memEpoch, wsCleanup, stopVars, wsVars,
                   allocMetaVars, provVars, witVars>>

DeleteToolsSandbox(b) ==
    /\ Scenario = "shared"
    /\ boxState[b] \in {"preparing", "stopped", "starting", "running", "stopping"}
    /\ LET hasBindBusy == \E m \in Members : memBindState[<<b, m>>] \in {"active", "detaching"}
           hasSessCleanupBusy == \E m \in Members : sessCleanup[<<b, m>>] \in {"pending", "in_progress"}
           mustRefuse ==
               IF Fault = "delete-ignores-purged-detaching-cleanup"
               THEN hasBindBusy
               ELSE (hasBindBusy \/ hasSessCleanupBusy)
       IN
       IF mustRefuse THEN
           /\ witJoinDeleteSerializedRefusal' =
                (witJoinDeleteSerializedRefusal \/ Wit(hasBindBusy))
           /\ witLastMemberLeftAndPurgedBeforeAcquireReturned' =
                (witLastMemberLeftAndPurgedBeforeAcquireReturned
                 \/ Wit(~hasBindBusy /\ hasSessCleanupBusy))
           /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars, allocMetaVars, provVars,
                          lossTransientSeen, relRetrySeen,
                          witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                          witMemberLeftDuringAcquire, witReleaseBeforeCreateClosedId,
                          witTwoMembersReportedConfirmedLoss,
                          witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                          witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
       ELSE
           LET a == boxAlloc[b]
               alreadyReleased == (a # 0 /\ resCleanup[a] = "completed")
               needsResCleanup == (a # 0 /\ ~alreadyReleased)
               dupRel == (needsResCleanup /\ resCleanup[a] # "none" /\ Fault = "stop-delete-during-stopping-double-or-revert")
               needsWsCleanup ==
                   /\ wsCleanup[b] # "completed"
                   /\ IF Fault = "delete-preparing-skips-workspace-release"
                      THEN boxHasWsRef[b]
                      ELSE (boxHasWsRef[b] \/ boxState[b] = "preparing" \/ wsRetainWire[b] = "req")
           IN
           /\ IF needsResCleanup THEN
                  /\ UNCHANGED namedBoxId
                  /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
                  /\ resCleanup' = [resCleanup EXCEPT ![a] =
                        IF resCleanup[a] = "none" THEN "pending" ELSE resCleanup[a]]
                  /\ relEnqueuedCount' = BumpRelCount(relEnqueuedCount, a, resCleanup[a] = "none" \/ dupRel)
                  /\ UNCHANGED <<wsCleanup, witLossThenDeleteCompleted>>
              ELSE IF needsWsCleanup THEN
                  /\ UNCHANGED <<namedBoxId, relEnqueuedCount>>
                  /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
                  /\ wsCleanup' = [wsCleanup EXCEPT ![b] =
                        IF wsCleanup[b] = "none" THEN "pending" ELSE wsCleanup[b]]
                  /\ UNCHANGED resCleanup
                  /\ witLossThenDeleteCompleted' =
                       (witLossThenDeleteCompleted \/ Wit(lostAllocs \cap stoppedAllocs # {}))
              ELSE
                  /\ namedBoxId' = IF namedBoxId = b THEN 0 ELSE namedBoxId
                  /\ boxState' = [boxState EXCEPT ![b] = "deleted"]
                  /\ UNCHANGED <<resCleanup, wsCleanup, relEnqueuedCount>>
                  /\ witLossThenDeleteCompleted' =
                       (witLossThenDeleteCompleted \/ Wit(lostAllocs \cap stoppedAllocs # {}))
           /\ witRetainRacedDeleteAndClosed' =
                (witRetainRacedDeleteAndClosed \/ Wit(wsRetainWire[b] = "req"))
           /\ stoppedByIdleSweep' = FALSE
           /\ UNCHANGED <<dedVars, boxRetired, boxHasWsRef, boxAlloc,
                          memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                          sessCleanup, dbIdleExpired, workerClockSkewed, sbCall,
                          lostAllocs, sandboxKeyedClosed,
                          stoppedAllocs, callRanAfterReacquire,
                          witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                          wsVars, allocMetaVars, provVars,
                          lossTransientSeen, relRetrySeen,
                          witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                          witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                          witLastMemberLeftAndPurgedBeforeAcquireReturned,
                          witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
                          witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace>>

RetireToolsSandbox(b) ==
    /\ Scenario = "shared" /\ AllowRetire
    /\ \/ boxState[b] \in {"preparing", "stopped", "starting", "running", "stopping"}
       \/ (Fault = "b1-retire-reopens-deleted" /\ boxState[b] = "deleted" /\ boxAlloc[b] # 0)
       \/ (Fault = "retire-during-deleting" /\ boxState[b] = "deleting")
    /\ IF boxState[b] = "deleted" THEN
           /\ boxRetired' = [boxRetired EXCEPT ![b] = TRUE]
           /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
           /\ UNCHANGED <<dedVars, namedBoxId, boxHasWsRef, boxAlloc,
                          memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                          clnVars, stopVars, wsVars, allocMetaVars, provVars, witVars>>
       ELSE IF boxState[b] = "preparing" THEN
           /\ boxRetired' = [boxRetired EXCEPT ![b] = TRUE]
           /\ IF Fault = "m5-abort-preparing-frees-name-early" THEN
                  /\ namedBoxId' = IF namedBoxId = b THEN 0 ELSE namedBoxId
                  /\ boxState' = [boxState EXCEPT ![b] = "deleted"]
                  /\ UNCHANGED wsCleanup
              ELSE
                  /\ UNCHANGED namedBoxId
                  /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
                  /\ wsCleanup' = [wsCleanup EXCEPT ![b] =
                        IF wsCleanup[b] = "none" THEN "pending" ELSE wsCleanup[b]]
           /\ UNCHANGED <<dedVars, boxHasWsRef, boxAlloc,
                          memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                          sessCleanup, resCleanup, stopVars, wsVars, allocMetaVars, provVars, witVars>>
       ELSE
           /\ boxRetired' = [boxRetired EXCEPT ![b] = TRUE]
           /\ memHasHandle' = [bm \in BoxMembers |-> IF bm[1] = b THEN FALSE ELSE memHasHandle[bm]]
           /\ memBindState' = [bm \in BoxMembers |->
                 IF bm[1] = b /\ memBindState[bm] = "active"
                 THEN IF memAcqAttempted[bm] /\ boxAlloc[b] # 0 THEN "detaching" ELSE "revoked"
                 ELSE memBindState[bm]]
           /\ sessCleanup' = [bm \in BoxMembers |->
                 IF bm[1] = b /\ memBindState[bm] = "active" /\ memAcqAttempted[bm]
                    /\ boxAlloc[b] # 0 /\ sessCleanup[bm] = "none"
                 THEN "pending"
                 ELSE sessCleanup[bm]]
           /\ LET a == boxAlloc[b]
                  alreadyReleased == (a # 0 /\ resCleanup[a] = "completed")
                  needsResCleanup == (a # 0 /\ ~alreadyReleased)
                  dupRel == (needsResCleanup /\ resCleanup[a] # "none" /\ Fault = "stop-delete-during-stopping-double-or-revert")
                  anySessPending == \E m \in Members :
                      (memBindState[<<b, m>>] = "active" /\ memAcqAttempted[<<b, m>>] /\ boxAlloc[b] # 0)
                      \/ sessCleanup[<<b, m>>] \in {"pending", "in_progress"}
                  faultWs == (Fault = "retire-deletes-workspace" /\ boxHasWsRef[b])
              IN
              /\ relEnqueuedCount' =
                   IF needsResCleanup
                   THEN BumpRelCount(relEnqueuedCount, a, resCleanup[a] = "none" \/ dupRel)
                   ELSE relEnqueuedCount
              /\ IF needsResCleanup THEN
                     /\ UNCHANGED namedBoxId
                     /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
                     /\ resCleanup' = [resCleanup EXCEPT ![a] =
                           IF resCleanup[a] = "none" THEN "pending" ELSE resCleanup[a]]
                     /\ UNCHANGED wsCleanup
                 ELSE IF faultWs THEN
                     /\ UNCHANGED namedBoxId
                     /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
                     /\ wsCleanup' = [wsCleanup EXCEPT ![b] = "pending"]
                     /\ UNCHANGED resCleanup
                 ELSE IF anySessPending THEN
                     /\ UNCHANGED namedBoxId
                     /\ boxState' = [boxState EXCEPT ![b] = "deleting"]
                     /\ UNCHANGED <<resCleanup, wsCleanup>>
                 ELSE
                     /\ namedBoxId' = IF namedBoxId = b THEN 0 ELSE namedBoxId
                     /\ boxState' = [boxState EXCEPT ![b] = "deleted"]
                     /\ UNCHANGED <<resCleanup, wsCleanup>>
           /\ stoppedByIdleSweep' = FALSE
           /\ UNCHANGED <<dedVars, boxHasWsRef, boxAlloc, memRowState, memAcqAttempted, memEpoch,
                          dbIdleExpired, workerClockSkewed, sbCall,
                          lostAllocs, sandboxKeyedClosed,
                          stoppedAllocs, callRanAfterReacquire,
                          witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                          wsVars, allocMetaVars, provVars, witVars>>

-----------------------------------------------------------------------------
(* 5. Cleanup processor & external release execution                       *)

ClaimToolsSandboxCleanupBatch ==
    /\ UNCHANGED stopVars
    /\ \/ /\ Scenario = "shared"
          /\ \E bm \in BoxMembers :
              /\ sessCleanup[bm] = "pending" /\ memRelWire[bm] = "idle"
              /\ sessCleanup' = [sessCleanup EXCEPT ![bm] = "in_progress"]
              /\ memRelWire' = [memRelWire EXCEPT ![bm] = "req"]
          /\ UNCHANGED <<dedVars, shrVars, resCleanup, wsCleanup, wsVars, allocMetaVars,
                         provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                         resRelWire, unpersistedAlloc, joinPrechecked, witVars>>
       \/ /\ \E a \in Allocs :
              /\ resCleanup[a] = "pending" /\ resRelWire[a] = "idle"
              \* A pod does not wait for members that leave: its end is also theirs, and the only one when a member hangs.
              /\ (Fault = "pod-waits-for-members" /\ allocOwnerKind[a] = "shared" =>
                   \A m \in Members : sessCleanup[<<allocOwnerId[a], m>>] \notin {"pending", "in_progress"})
              /\ resCleanup' = [resCleanup EXCEPT ![a] = "in_progress"]
              /\ resRelWire' = [resRelWire EXCEPT ![a] =
                   IF Fault = "cleanup-by-session-id"
                      /\ allocOwnerKind[a] = "dedicated"
                      /\ currSessionLife # 0 /\ dedAlloc[currSessionLife] # 0
                   THEN "req_curr"
                   ELSE "req_self"]
          /\ UNCHANGED <<dedVars, shrVars, sessCleanup, wsCleanup, wsVars, allocMetaVars,
                         provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                         memRelWire, unpersistedAlloc, joinPrechecked, witVars>>
       \/ /\ Scenario = "shared"
          /\ \E b \in Boxes :
              /\ wsCleanup[b] = "pending" /\ wsReleaseWire[b] = "idle"
              /\ (boxAlloc[b] # 0 => resCleanup[boxAlloc[b]] = "completed")
              /\ wsCleanup' = [wsCleanup EXCEPT ![b] = "in_progress"]
              /\ wsReleaseWire' = [wsReleaseWire EXCEPT ![b] = "req"]
          /\ UNCHANGED <<dedVars, shrVars, sessCleanup, resCleanup, wsHeld, wsClosedBoxes,
                         wsRetainWire, allocMetaVars, provVars, witVars>>

ProviderExecRelease ==
    /\ UNCHANGED stopVars
    /\ (\/ /\ Scenario = "shared"
           /\ \E bm \in BoxMembers :
               /\ memRelWire[bm] = "req"
               /\ LET a == boxAlloc[bm[1]] IN
                  IF a # 0 /\ provState[a] = "creating" THEN
                      /\ memRelWire' = [memRelWire EXCEPT ![bm] = "unconfirmed"]
                      /\ UNCHANGED provRevokedMembers
                  ELSE
                      /\ provRevokedMembers' = provRevokedMembers \cup {bm}
                      /\ memRelWire' = [memRelWire EXCEPT ![bm] = "confirmed"]
           /\ UNCHANGED <<dedVars, shrVars, clnVars, wsVars, allocMetaVars,
                          provState, acqWire, acqCallerMember, acqCallerEpoch,
                          resRelWire, unpersistedAlloc, joinPrechecked, witVars>>
        \/ /\ \E a \in Allocs :
               /\ resRelWire[a] \in {"req_self", "req_curr"}
               /\ LET target ==
                        IF resRelWire[a] = "req_curr"
                           /\ currSessionLife # 0 /\ dedAlloc[currSessionLife] # 0
                        THEN dedAlloc[currSessionLife]
                        ELSE a
                      wasUnseen == (provState[target] = "unseen")
                  IN
                  IF Fault = "unseen-release-not-closed" THEN
                      /\ provState' = IF provState[target] \in {"live", "lost"}
                                      THEN [provState EXCEPT ![target] = "closed"]
                                      ELSE provState
                      /\ resRelWire' = [resRelWire EXCEPT ![a] = "confirmed"]
                      /\ UNCHANGED witVars
                  ELSE IF provState[target] = "creating" THEN
                      /\ UNCHANGED provState
                      /\ resRelWire' = [resRelWire EXCEPT ![a] = "unconfirmed"]
                      /\ UNCHANGED witVars
                  ELSE
                      \/ /\ provState' = [provState EXCEPT ![target] = "closed"]
                         /\ resRelWire' = [resRelWire EXCEPT ![a] = "confirmed"]
                         /\ witReleaseBeforeCreateClosedId' =
                              (witReleaseBeforeCreateClosedId \/ Wit(wasUnseen))
                         /\ UNCHANGED <<lossTransientSeen, relRetrySeen,
                                        witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                                        witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                                        witLastMemberLeftAndPurgedBeforeAcquireReturned,
                                        witTwoMembersReportedConfirmedLoss,
                                        witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                                        witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
                      \/ /\ a \notin relRetrySeen
                         /\ provState' = [provState EXCEPT ![target] = "closed"]
                         /\ resRelWire' = [resRelWire EXCEPT ![a] = "unconfirmed"]
                         /\ relRetrySeen' = relRetrySeen \cup {a}
                         /\ UNCHANGED <<lossTransientSeen,
                                        witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                                        witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                                        witLastMemberLeftAndPurgedBeforeAcquireReturned,
                                        witReleaseBeforeCreateClosedId,
                                        witTwoMembersReportedConfirmedLoss,
                                        witInterruptedPreparingCleanedUp, witRetiredPreservedWorkspace,
                                        witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
           /\ UNCHANGED <<dedVars, shrVars, clnVars, wsVars, allocMetaVars,
                          provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                          memRelWire, unpersistedAlloc, joinPrechecked>>)

WorkspaceReleaseSandbox(b) ==
    /\ Scenario = "shared"
    /\ wsReleaseWire[b] = "req"
    /\ wsClosedBoxes' =
         IF Fault = "m5-late-retain-after-release" /\ ~wsHeld[b]
         THEN wsClosedBoxes
         ELSE wsClosedBoxes \cup {b}
    /\ wsHeld' = [wsHeld EXCEPT ![b] = FALSE]
    /\ wsReleaseWire' = [wsReleaseWire EXCEPT ![b] = "ok"]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsRetainWire, allocMetaVars, provVars, witVars>>

CompleteToolsSandboxCleanupItem ==
    \/ /\ Scenario = "shared"
       /\ \E bm \in BoxMembers :
           /\ sessCleanup[bm] = "in_progress" /\ memRelWire[bm] = "confirmed"
           /\ sessCleanup' = [sessCleanup EXCEPT ![bm] = "completed"]
           /\ memRelWire' = [memRelWire EXCEPT ![bm] = "idle"]
           /\ memBindState' = [memBindState EXCEPT ![bm] =
                IF memBindState[bm] = "detaching"
                THEN (IF memRowState[bm] = "live" THEN "detached" ELSE "revoked")
                ELSE memBindState[bm]]
           /\ LET b == bm[1]
                  otherSessPending == \E m2 \in Members :
                      <<b, m2>> # bm /\ sessCleanup[<<b, m2>>] \in {"pending", "in_progress"}
                  resPending == (boxAlloc[b] # 0 /\ resCleanup[boxAlloc[b]] # "completed")
                  finishesRetire == (boxState[b] = "deleting" /\ boxRetired[b]
                                     /\ ~resPending /\ ~otherSessPending
                                     /\ wsCleanup[b] \notin {"pending", "in_progress"})
              IN
              /\ boxState' = [boxState EXCEPT ![b] = IF finishesRetire THEN "deleted" ELSE boxState[b]]
              /\ namedBoxId' = IF finishesRetire /\ namedBoxId = b THEN 0 ELSE namedBoxId
              /\ witRetiredPreservedWorkspace' =
                   (witRetiredPreservedWorkspace \/ Wit(finishesRetire /\ wsHeld[b]))
       /\ UNCHANGED <<dedVars, boxRetired, boxHasWsRef, boxAlloc,
                      memRowState, memAcqAttempted, memEpoch, memHasHandle,
                      resCleanup, wsCleanup, stopVars, wsVars, allocMetaVars,
                      provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                      resRelWire, unpersistedAlloc, joinPrechecked,
                      lossTransientSeen, relRetrySeen,
                      witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                      witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                      witLastMemberLeftAndPurgedBeforeAcquireReturned,
                      witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
                      witInterruptedPreparingCleanedUp,
                      witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
    \/ /\ \E a \in Allocs :
           /\ resCleanup[a] = "in_progress" /\ resRelWire[a] = "confirmed"
           /\ resCleanup' = [resCleanup EXCEPT ![a] = "completed"]
           /\ resRelWire' = [resRelWire EXCEPT ![a] = "idle"]
           /\ IF allocOwnerKind[a] = "dedicated" THEN
                  LET l == allocOwnerId[a]
                      completesStop == (dedCompState[l] = "stopping" /\ dedAlloc[l] = a)
                      faultRevert == (Fault = "stop-delete-during-stopping-double-or-revert"
                                      /\ dedCompState[l] = "deleting" /\ dedAlloc[l] = a)
                  IN
                  /\ IF completesStop \/ faultRevert THEN
                         /\ dedCompState' = [dedCompState EXCEPT ![l] = "stopped"]
                         /\ dedAlloc' = [dedAlloc EXCEPT ![l] = 0]
                         /\ stoppedAllocs' = stoppedAllocs \cup {a}
                         /\ stoppedByIdleSweep' = FALSE
                     ELSE
                         /\ dedCompState' = [dedCompState EXCEPT ![l] =
                               IF dedCompState[l] = "deleting" /\ dedAlloc[l] = a
                               THEN "deleted"
                               ELSE dedCompState[l]]
                         /\ UNCHANGED <<dedAlloc, stoppedAllocs, stoppedByIdleSweep>>
                  /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState,
                                 dedEpoch, dedHasHandle, shrVars, sessCleanup, wsCleanup,
                                 witRetiredPreservedWorkspace>>
              ELSE
                  LET b == allocOwnerId[a]
                      completesStop == (boxState[b] = "stopping" /\ boxAlloc[b] = a)
                      faultRevert == (Fault = "stop-delete-during-stopping-double-or-revert"
                                      /\ boxState[b] = "deleting" /\ boxAlloc[b] = a)
                      needsWs == ((~boxRetired[b] /\ boxHasWsRef[b])
                                  \/ (Fault = "retire-deletes-workspace" /\ boxHasWsRef[b]))
                      sessStillPending == \E m \in Members :
                          sessCleanup[<<b, m>>] \in {"pending", "in_progress"}
                      finishesBox == (boxState[b] = "deleting" /\ boxAlloc[b] = a /\ ~needsWs /\ ~sessStillPending)
                  IN
                  /\ UNCHANGED dedVars
                  /\ IF completesStop \/ faultRevert THEN
                         /\ boxState' = [boxState EXCEPT ![b] = "stopped"]
                         /\ boxAlloc' = [boxAlloc EXCEPT ![b] = 0]
                         /\ stoppedAllocs' = stoppedAllocs \cup {a}
                         /\ stoppedByIdleSweep' = FALSE
                         /\ UNCHANGED <<namedBoxId, wsCleanup, witRetiredPreservedWorkspace>>
                     ELSE IF boxState[b] = "deleting" /\ boxAlloc[b] = a /\ needsWs THEN
                         /\ UNCHANGED <<boxState, namedBoxId, boxAlloc, stoppedAllocs, stoppedByIdleSweep>>
                         /\ wsCleanup' = [wsCleanup EXCEPT ![b] =
                                IF wsCleanup[b] = "none" THEN "pending" ELSE wsCleanup[b]]
                         /\ UNCHANGED witRetiredPreservedWorkspace
                     ELSE
                         /\ boxState' = [boxState EXCEPT ![b] = IF finishesBox THEN "deleted" ELSE boxState[b]]
                         /\ namedBoxId' = IF finishesBox /\ namedBoxId = b THEN 0 ELSE namedBoxId
                         /\ UNCHANGED <<boxAlloc, wsCleanup, stoppedAllocs, stoppedByIdleSweep>>
                         /\ witRetiredPreservedWorkspace' =
                              (witRetiredPreservedWorkspace \/ Wit(finishesBox /\ boxRetired[b] /\ wsHeld[b]))
                  /\ UNCHANGED <<boxRetired, boxHasWsRef,
                                 memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                                 sessCleanup>>
           /\ sbCall' = ReleaseEndsCall(sbCall, a)
       /\ UNCHANGED <<dbIdleExpired, workerClockSkewed,
                      lostAllocs, sandboxKeyedClosed, relEnqueuedCount,
                      callRanAfterReacquire, witStopRefusedByRunningBgJob,
                      witStoppedReacquiredAndCallSucceeded,
                      wsVars, allocMetaVars, provState, provRevokedMembers,
                      acqWire, acqCallerMember, acqCallerEpoch, memRelWire,
                      unpersistedAlloc, joinPrechecked,
                      lossTransientSeen, relRetrySeen,
                      witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                      witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                      witLastMemberLeftAndPurgedBeforeAcquireReturned,
                      witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
                      witInterruptedPreparingCleanedUp,
                      witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>
    \/ /\ Scenario = "shared"
       /\ \E b \in Boxes :
           /\ wsCleanup[b] = "in_progress" /\ wsReleaseWire[b] = "ok"
           /\ wsCleanup' = [wsCleanup EXCEPT ![b] = "completed"]
           /\ wsReleaseWire' = [wsReleaseWire EXCEPT ![b] = "idle"]
           /\ LET finishesWs == (boxState[b] = "deleting") IN
              /\ boxState' = [boxState EXCEPT ![b] = IF finishesWs THEN "deleted" ELSE boxState[b]]
              /\ namedBoxId' = IF finishesWs /\ namedBoxId = b THEN 0 ELSE namedBoxId
           /\ witInterruptedPreparingCleanedUp' =
                (witInterruptedPreparingCleanedUp \/ Wit(~boxHasWsRef[b]))
       /\ UNCHANGED <<dedVars, boxRetired, boxHasWsRef, boxAlloc,
                      memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle,
                      sessCleanup, resCleanup, stopVars, wsHeld, wsClosedBoxes, wsRetainWire,
                      allocMetaVars, provVars,
                      lossTransientSeen, relRetrySeen,
                      witDeleteDuringPendingAcquire, witRestoredWhileOldCleanupPending,
                      witJoinDeleteSerializedRefusal, witMemberLeftDuringAcquire,
                      witLastMemberLeftAndPurgedBeforeAcquireReturned,
                      witReleaseBeforeCreateClosedId, witTwoMembersReportedConfirmedLoss,
                      witRetiredPreservedWorkspace,
                      witLossThenDeleteCompleted, witRetainRacedDeleteAndClosed>>

FailToolsSandboxCleanupItem ==
    /\ UNCHANGED stopVars
    /\ (\/ /\ Scenario = "shared"
           /\ \E bm \in BoxMembers :
               /\ sessCleanup[bm] = "in_progress" /\ memRelWire[bm] = "unconfirmed"
               /\ sessCleanup' = [sessCleanup EXCEPT ![bm] = "pending"]
               /\ memRelWire' = [memRelWire EXCEPT ![bm] = "idle"]
           /\ UNCHANGED <<dedVars, shrVars, resCleanup, wsCleanup, wsVars, allocMetaVars,
                          provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                          resRelWire, unpersistedAlloc, joinPrechecked, witVars>>
        \/ /\ \E a \in Allocs :
               /\ resCleanup[a] = "in_progress" /\ resRelWire[a] = "unconfirmed"
               /\ resCleanup' = [resCleanup EXCEPT ![a] = "pending"]
               /\ resRelWire' = [resRelWire EXCEPT ![a] = "idle"]
           /\ UNCHANGED <<dedVars, shrVars, sessCleanup, wsCleanup, wsVars, allocMetaVars,
                          provState, provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                          memRelWire, unpersistedAlloc, joinPrechecked, witVars>>)

-----------------------------------------------------------------------------
(* 6. Worker crash & clean quiescence                                      *)

WorkerHasTransient ==
    \/ \E l \in Lifetimes : unpersistedAlloc[l] # 0
    \/ \E bm \in BoxMembers : joinPrechecked[bm]
    \/ \E a \in Allocs : acqWire[a] \in {"ok", "err_transient", "err_lost"}
    \/ \E a \in Allocs : resRelWire[a] \in {"confirmed", "unconfirmed"}
    \/ \E bm \in BoxMembers : memRelWire[bm] \in {"confirmed", "unconfirmed"}
    \/ \E b \in Boxes : wsRetainWire[b] \in {"ok", "fail"}
    \/ \E b \in Boxes : wsReleaseWire[b] = "ok"

\* Worker crash wipes unpersisted worker memory and unconsumed replies;
\* claimed in_progress cleanups whose reply vanished expire back to pending.
WorkerCrash ==
    /\ WorkerHasTransient
    /\ unpersistedAlloc' = [l \in Lifetimes |-> 0]
    /\ joinPrechecked' = [bm \in BoxMembers |-> FALSE]
    /\ acqWire' = [a \in Allocs |->
          IF acqWire[a] \in {"ok", "err_transient", "err_lost"} THEN "idle" ELSE acqWire[a]]
    /\ resCleanup' = [a \in Allocs |->
          IF resCleanup[a] = "in_progress" /\ resRelWire[a] \in {"confirmed", "unconfirmed"}
          THEN "pending" ELSE resCleanup[a]]
    /\ resRelWire' = [a \in Allocs |->
          IF resRelWire[a] \in {"confirmed", "unconfirmed"} THEN "idle" ELSE resRelWire[a]]
    /\ sessCleanup' = [bm \in BoxMembers |->
          IF sessCleanup[bm] = "in_progress" /\ memRelWire[bm] \in {"confirmed", "unconfirmed"}
          THEN "pending" ELSE sessCleanup[bm]]
    /\ memRelWire' = [bm \in BoxMembers |->
          IF memRelWire[bm] \in {"confirmed", "unconfirmed"} THEN "idle" ELSE memRelWire[bm]]
    /\ wsCleanup' = [b \in Boxes |->
          IF wsCleanup[b] = "in_progress" /\ wsReleaseWire[b] = "ok"
          THEN "pending" ELSE wsCleanup[b]]
    /\ wsReleaseWire' = [b \in Boxes |->
          IF wsReleaseWire[b] = "ok" THEN "idle" ELSE wsReleaseWire[b]]
    /\ wsRetainWire' = [b \in Boxes |->
          IF wsRetainWire[b] \in {"ok", "fail"} THEN "idle" ELSE wsRetainWire[b]]
    /\ UNCHANGED <<dedVars, shrVars, stopVars, wsHeld, wsClosedBoxes, allocMetaVars,
                   provState, provRevokedMembers, acqCallerMember, acqCallerEpoch, witVars>>

-----------------------------------------------------------------------------
(* 6b. Non-destructive compute stop ("stop compute, keep the sandbox")     *)

\* Hostile / workload environment events when AllowStop = TRUE:
\*  - background job or writer lease starts/exits;
\*  - worker clock skews forward while PostgreSQL clock has NOT reached idle limit;
\*  - DB clock reaches idleTimeoutSeconds;
\*  - tool call succeeds on re-acquired allocation a2;
\*  - late ALLOCATION_LOST arrives for an already-stopped old allocation a1.
StopEnvironmentStep ==
    /\ AllowStop
    /\ \/ \* Start a managed tool call on live allocation 1 while compute is running:
          /\ ~(EnableStoppingWait /\ Scenario = "shared")
          /\ sbCall = NoCall
          /\ \/ (Scenario = "dedicated" /\ \E l \in Lifetimes :
                   dedCompState[l] = "running" /\ dedAlloc[l] = 1 /\ provState[1] = "live")
             \/ (Scenario = "shared" /\ \E b \in Boxes :
                   boxState[b] = "running" /\ boxAlloc[b] = 1 /\ provState[1] = "live")
          /\ \E c \in
               (IF AllowLoss
                THEN { [cls |-> "read",  st |-> "pending",   job |-> "running", alloc |-> 1],
                       [cls |-> "write", st |-> "pending",   job |-> "running", alloc |-> 1],
                       [cls |-> "write", st |-> "completed", job |-> "running", alloc |-> 1],
                       [cls |-> "write", st |-> "completed", job |-> "unknown", alloc |-> 1] }
                ELSE { [cls |-> "write", st |-> "completed", job |-> "running", alloc |-> 1] }) :
               sbCall' = c
          /\ dbIdleExpired' = FALSE
          /\ UNCHANGED lostAllocs
          /\ UNCHANGED <<dedVars, shrVars, clnVars, workerClockSkewed, stoppedByIdleSweep,
                         sandboxKeyedClosed, relEnqueuedCount, stoppedAllocs, callRanAfterReacquire,
                         witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                         wsVars, allocMetaVars, provVars, witVars>>
       \/ \* Settle a running call ONLY while its allocation is still live & running at the provider
          \* (OB-m1: resets dbIdleExpired = FALSE when job tree ends; environment CANNOT clear a
          \*  call whose allocation is lost, stopping, stopped, or closed!):
          /\ SbCallIsBusy(sbCall)
          /\ sbCall.st \in {"pending", "completed"}
          /\ sbCall.alloc # 0 /\ provState[sbCall.alloc] = "live"
          /\ \/ (allocOwnerKind[sbCall.alloc] = "dedicated"
                 /\ dedCompState[allocOwnerId[sbCall.alloc]] = "running"
                 /\ dedAlloc[allocOwnerId[sbCall.alloc]] = sbCall.alloc)
             \/ (allocOwnerKind[sbCall.alloc] = "shared"
                 /\ boxState[allocOwnerId[sbCall.alloc]] = "running"
                 /\ boxAlloc[allocOwnerId[sbCall.alloc]] = sbCall.alloc)
          /\ sbCall' = NoCall
          /\ dbIdleExpired' = FALSE
          /\ UNCHANGED <<dedVars, shrVars, clnVars, workerClockSkewed,
                         stoppedByIdleSweep, lostAllocs, sandboxKeyedClosed,
                         relEnqueuedCount, stoppedAllocs, callRanAfterReacquire,
                         witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                         wsVars, allocMetaVars, provVars, witVars>>
       \/ /\ Fault = "stop-uses-skewed-worker-clock" /\ ~workerClockSkewed /\ ~dbIdleExpired
          /\ workerClockSkewed' = TRUE
          /\ UNCHANGED <<dedVars, shrVars, clnVars, dbIdleExpired, sbCall,
                         stoppedByIdleSweep, lostAllocs, sandboxKeyedClosed,
                         relEnqueuedCount, stoppedAllocs, callRanAfterReacquire,
                         witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                         wsVars, allocMetaVars, provVars, witVars>>
       \/ /\ ~dbIdleExpired \* The clock does not look at commands. Only the guard of the stop does.
          /\ dbIdleExpired' = TRUE
          /\ UNCHANGED <<dedVars, shrVars, clnVars, workerClockSkewed, sbCall,
                         stoppedByIdleSweep, lostAllocs, sandboxKeyedClosed,
                         relEnqueuedCount, stoppedAllocs, callRanAfterReacquire,
                         witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                         wsVars, allocMetaVars, provVars, witVars>>
       \/ /\ TrackWitness /\ ~callRanAfterReacquire /\ stoppedAllocs # {}
          /\ \/ (Scenario = "dedicated" /\ \E l \in Lifetimes :
                   dedCompState[l] = "running" /\ dedAlloc[l] >= 2 /\ provState[dedAlloc[l]] = "live")
             \/ (Scenario = "shared" /\ \E b \in Boxes :
                   boxState[b] = "running" /\ boxAlloc[b] >= 2 /\ provState[boxAlloc[b]] = "live")
          /\ callRanAfterReacquire' = TRUE
          /\ witStoppedReacquiredAndCallSucceeded' = Wit(TRUE)
          /\ UNCHANGED <<dedVars, shrVars, clnVars, dbIdleExpired, workerClockSkewed,
                         sbCall, stoppedByIdleSweep, lostAllocs, sandboxKeyedClosed,
                         relEnqueuedCount, stoppedAllocs,
                         witStopRefusedByRunningBgJob, wsVars, allocMetaVars, provVars, witVars>>

SettleSandboxCallOnLiveAllocation ==
    /\ AllowStop
    /\ SbCallIsBusy(sbCall)
    /\ sbCall.st \in {"pending", "completed"}
    /\ sbCall.alloc # 0 /\ provState[sbCall.alloc] = "live"
    /\ \/ (allocOwnerKind[sbCall.alloc] = "dedicated"
           /\ dedCompState[allocOwnerId[sbCall.alloc]] = "running"
           /\ dedAlloc[allocOwnerId[sbCall.alloc]] = sbCall.alloc)
       \/ (allocOwnerKind[sbCall.alloc] = "shared"
           /\ boxState[allocOwnerId[sbCall.alloc]] = "running"
           /\ boxAlloc[allocOwnerId[sbCall.alloc]] = sbCall.alloc)
    /\ sbCall' = NoCall
    /\ dbIdleExpired' = FALSE
    /\ UNCHANGED <<dedVars, shrVars, clnVars, workerClockSkewed,
                   stoppedByIdleSweep, lostAllocs, sandboxKeyedClosed,
                   relEnqueuedCount, stoppedAllocs, callRanAfterReacquire,
                   witStopRefusedByRunningBgJob, witStoppedReacquiredAndCallSucceeded,
                   wsVars, allocMetaVars, provVars, witVars>>

\* Shared CMS transition for all stops (`cms.ts` RequestToolsSandboxComputeStop and SweepStoppableToolsSandboxes):
\* A person, and the sweep after the end of a Dedicated session, end whatever runs: no call holds them.
StopHasNoGuard(trigger) == trigger \in {"manual", "ended_sweep"} /\ Fault # "ended-keeps-busy-guard"

RequestToolsSandboxStop(trigger) ==
    /\ AllowStop
    /\ trigger \in {"manual", "idle_sweep_w1", "idle_sweep_w2", "ended_sweep"}
    /\ (trigger = "ended_sweep" => EndedSession)
    /\ \/ /\ Scenario = "dedicated"
          /\ \E l \in Lifetimes :
              /\ dedRowState[l] = "live" /\ dedBindState[l] = "active"
              /\ dedCompState[l] = "running" /\ dedAlloc[l] # 0
              /\ LET a == dedAlloc[l]
                     isSweep == trigger \in {"idle_sweep_w1", "idle_sweep_w2"}
                     ctrlBlocksSweep == (Fault = "stop-control-read-wakes-or-resets-idle" /\ controlReadRecent)
                     idleOk == (~isSweep
                                \/ (dbIdleExpired /\ ~ctrlBlocksSweep)
                                \/ (Fault = "stop-uses-skewed-worker-clock" /\ workerClockSkewed))
                     hasPendingCln == (resCleanup[a] # "none")
                     callBusy == (SbCallOwnedBy("dedicated", l) /\ SbCallIsBusy(sbCall))
                     guardBlocked ==
                         \/ (EnableStoppingWait /\ waitCall.st = "waiting_stopping" /\ a > waitCall.oldAlloc)
                         \/ (Fault # "stop-ignores-busy-guard"
                             /\ ((callBusy /\ ~StopHasNoGuard(trigger)) \/ hasPendingCln))
                 IN
                 /\ idleOk
                 /\ IF guardBlocked THEN
                        /\ UNCHANGED lostAllocs
                        /\ witStopRefusedByRunningBgJob' =
                             (witStopRefusedByRunningBgJob \/ Wit(callBusy))
                        /\ UNCHANGED <<dedVars, shrVars, clnVars, dbIdleExpired, workerClockSkewed,
                                       sbCall, stoppedByIdleSweep, sandboxKeyedClosed, relEnqueuedCount,
                                       stoppedAllocs, callRanAfterReacquire,
                                       witStoppedReacquiredAndCallSucceeded,
                                       wsVars, allocMetaVars, provVars, witVars>>
                    ELSE
                        /\ dedEpoch[l] < MaxEpoch
                        /\ dedHasHandle' = [dedHasHandle EXCEPT ![l] = FALSE]
                        /\ dedEpoch' = [dedEpoch EXCEPT ![l] = dedEpoch[l] + 1]
                        /\ IF Fault = "stop-clears-alloc-before-release" THEN
                               /\ dedCompState' = [dedCompState EXCEPT ![l] = "stopped"]
                               /\ dedAlloc' = [dedAlloc EXCEPT ![l] = 0]
                               /\ stoppedByIdleSweep' = FALSE
                           ELSE
                               /\ dedCompState' = [dedCompState EXCEPT ![l] = "stopping"]
                               /\ stoppedByIdleSweep' = isSweep
                               /\ UNCHANGED dedAlloc
                        /\ resCleanup' = [resCleanup EXCEPT ![a] =
                             IF resCleanup[a] = "none" THEN "pending" ELSE resCleanup[a]]
                        /\ relEnqueuedCount' = BumpRelCount(relEnqueuedCount, a, resCleanup[a] = "none")
                        /\ UNCHANGED lostAllocs
                        /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState,
                                       shrVars, sessCleanup, wsCleanup,
                                       dbIdleExpired, workerClockSkewed, sbCall,
                                       sandboxKeyedClosed, stoppedAllocs,
                                       callRanAfterReacquire, witStopRefusedByRunningBgJob,
                                       witStoppedReacquiredAndCallSucceeded,
                                       wsVars, allocMetaVars, provVars, witVars>>
       \/ /\ Scenario = "shared"
          /\ \E b \in Boxes :
              /\ boxState[b] = "running" /\ boxAlloc[b] # 0
              /\ LET a == boxAlloc[b]
                     isSweep == trigger \in {"idle_sweep_w1", "idle_sweep_w2"}
                     ctrlBlocksSweep == (Fault = "stop-control-read-wakes-or-resets-idle" /\ controlReadRecent)
                     idleOk == (~isSweep
                                \/ (dbIdleExpired /\ ~ctrlBlocksSweep)
                                \/ (Fault = "stop-uses-skewed-worker-clock" /\ workerClockSkewed))
                     \* A member that leaves holds no stop back: the end of the pod proves its release too.
                     hasOtherCln == resCleanup[a] # "none" \/ wsCleanup[b] \in {"pending", "in_progress"}
                     callBusy == (SbCallOwnedBy("shared", b) /\ SbCallIsBusy(sbCall))
                     guardBlocked ==
                         \/ (EnableStoppingWait /\ waitCall.st = "waiting_stopping" /\ a > waitCall.oldAlloc)
                         \/ (Fault # "stop-ignores-busy-guard" /\ (IF StopHasNoGuard(trigger) THEN resCleanup[a] # "none" ELSE callBusy \/ hasOtherCln))
                 IN
                 /\ idleOk
                 /\ IF guardBlocked THEN
                        /\ UNCHANGED lostAllocs
                        /\ witStopRefusedByRunningBgJob' =
                             (witStopRefusedByRunningBgJob \/ Wit(callBusy))
                        /\ UNCHANGED <<dedVars, shrVars, clnVars, dbIdleExpired, workerClockSkewed,
                                       sbCall, stoppedByIdleSweep, sandboxKeyedClosed, relEnqueuedCount,
                                       stoppedAllocs, callRanAfterReacquire,
                                       witStoppedReacquiredAndCallSucceeded,
                                       wsVars, allocMetaVars, provVars, witVars>>
                    ELSE
                        /\ (\A m \in Members : memBindState[<<b, m>>] = "active" => memEpoch[<<b, m>>] < MaxEpoch)
                        /\ memHasHandle' = [bm \in BoxMembers |->
                             IF bm[1] = b THEN FALSE ELSE memHasHandle[bm]]
                        /\ memEpoch' = [bm \in BoxMembers |->
                             IF bm[1] = b /\ memBindState[bm] = "active"
                             THEN memEpoch[bm] + 1
                             ELSE memEpoch[bm]]
                        /\ IF Fault = "stop-clears-alloc-before-release" THEN
                               /\ boxState' = [boxState EXCEPT ![b] = "stopped"]
                               /\ boxAlloc' = [boxAlloc EXCEPT ![b] = 0]
                               /\ stoppedByIdleSweep' = FALSE
                           ELSE
                               /\ boxState' = [boxState EXCEPT ![b] = "stopping"]
                               /\ stoppedByIdleSweep' = isSweep
                               /\ UNCHANGED boxAlloc
                        /\ resCleanup' = [resCleanup EXCEPT ![a] =
                             IF resCleanup[a] = "none" THEN "pending" ELSE resCleanup[a]]
                        /\ relEnqueuedCount' = BumpRelCount(relEnqueuedCount, a, resCleanup[a] = "none")
                        /\ UNCHANGED lostAllocs
                        /\ UNCHANGED <<dedVars, namedBoxId, boxRetired, boxHasWsRef,
                                       memRowState, memBindState, memAcqAttempted,
                                       sessCleanup, wsCleanup,
                                       dbIdleExpired, workerClockSkewed, sbCall,
                                       sandboxKeyedClosed, stoppedAllocs,
                                       callRanAfterReacquire, witStopRefusedByRunningBgJob,
                                       witStoppedReacquiredAndCallSucceeded,
                                       wsVars, allocMetaVars, provVars, witVars>>

\* Exact action aliases matching `// TLA+:` comments in cms.ts / tools-sandbox-cleanup.ts:
RequestToolsSandboxComputeStop == RequestToolsSandboxStop("manual")
\* The end of a Dedicated session stops its pod like a person's stop: nothing in it holds it.
SweepEndedDedicatedSession == RequestToolsSandboxStop("ended_sweep")
SweepStoppableToolsSandboxes ==
    RequestToolsSandboxStop("idle_sweep_w1") \/ RequestToolsSandboxStop("idle_sweep_w2") \/ SweepEndedDedicatedSession
RefuseIdleStopWhileACallRuns ==
    SbCallIsBusy(sbCall)
    \/ (\E a \in Allocs : resCleanup[a] \in {"pending", "in_progress"})
CompleteToolsSandboxComputeStop == CompleteToolsSandboxCleanupItem
CompleteStoppingToolsSandboxCleanup == CompleteToolsSandboxCleanupItem
UpgradeStoppingToolsSandboxToDeleting ==
    SoftDeleteSession \/ (\E b \in Boxes : DeleteToolsSandbox(b) \/ RetireToolsSandbox(b))

\* Promise 5 (`cms.ts:6860` IgnoreLateAllocationLost): late ALLOCATION_LOST for an
\* already-stopped old allocation a1 after re-acquire of a2 is ignored cleanly!
IgnoreLateAllocationLost ==
    /\ AllowStop /\ AllowLoss
    /\ \E a \in stoppedAllocs :
        /\ IF allocOwnerKind[a] = "dedicated" THEN
               LET l == allocOwnerId[a] IN
               /\ dedRowState[l] = "live" /\ dedAlloc[l] # a
               /\ IF Fault = "stop-late-old-loss-stops-sandbox" THEN
                      /\ dedCompState' = [dedCompState EXCEPT ![l] = "stopping"]
                      /\ dedHasHandle' = [dedHasHandle EXCEPT ![l] = FALSE]
                  ELSE
                      UNCHANGED <<dedCompState, dedHasHandle>>
               /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedAlloc, dedEpoch, shrVars>>
           ELSE
               LET b == allocOwnerId[a] IN
               /\ boxState[b] \notin {"deleting", "deleted"} /\ boxAlloc[b] # a
               /\ IF Fault = "stop-late-old-loss-stops-sandbox" THEN
                      /\ boxState' = [boxState EXCEPT ![b] = "stopping"]
                      /\ memHasHandle' = [bm \in BoxMembers |->
                           IF bm[1] = b THEN FALSE ELSE memHasHandle[bm]]
                  ELSE
                      UNCHANGED <<boxState, memHasHandle>>
               /\ UNCHANGED <<dedVars, namedBoxId, boxRetired, boxHasWsRef, boxAlloc,
                              memRowState, memBindState, memAcqAttempted, memEpoch>>
    /\ UNCHANGED <<clnVars, stopVars, wsVars, allocMetaVars, provVars, witVars>>
IgnoreStaleAllocationLossReport == IgnoreLateAllocationLost

\* ST-M2 (`tools-sandbox-journal.ts:_resolveCurrentProfileRevision`): provider rolls
\* profile_id from revision 1 to revision 2, either preserving offered tools/mode/isolation
\* (`compat = TRUE`) or changing what the profile offers (`compat = FALSE`).
ProviderPublishProfileRevision ==
    /\ EnableRepinAndControlRead
    /\ provProfileRev = 1
    /\ \E compat \in BOOLEAN :
         /\ provProfileRev' = 2
         /\ provProfileOfferCompat' = compat
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars,
                   nextAlloc, allocOwnerKind, allocOwnerId, sbProfileRev,
                   allocPinnedRev, allocMintedBy, controlReadRecent, waitCall, provVars, witVars>>

\* ST-M1 / st-m5 (`cms.ts:6899, 8208, 10048, 10372`): control-role read polls
\* (the pane's git status poll / reconcile acquire) NEITHER start stopped compute
\* NOR count as activity in `MAX(m.updated_at)` (`AND NOT (m.role = 'control' AND m.execution_class = 'read')`)!
ControlRoleReadPoll ==
    /\ AllowStop /\ EnableRepinAndControlRead
    /\ \/ \* Stopped sandbox: control-role read poll never mints or starts compute:
          /\ \/ (Scenario = "dedicated" /\ currSessionLife # 0
                 /\ dedRowState[currSessionLife] = "live"
                 /\ dedCompState[currSessionLife] = "stopped"
                 /\ dedAlloc[currSessionLife] = 0)
             \/ (Scenario = "shared" /\ boxState[1] = "stopped" /\ boxAlloc[1] = 0)
          /\ IF Fault = "stop-control-read-wakes-or-resets-idle" /\ nextAlloc <= MaxAllocs THEN
                 LET a == nextAlloc IN
                 /\ nextAlloc' = a + 1
                 /\ allocPinnedRev' = [allocPinnedRev EXCEPT ![a] = sbProfileRev]
                 /\ allocMintedBy' = [allocMintedBy EXCEPT ![a] = "control_read"]
                 /\ IF Scenario = "dedicated" THEN
                        /\ allocOwnerKind' = [allocOwnerKind EXCEPT ![a] = "dedicated"]
                        /\ allocOwnerId' = [allocOwnerId EXCEPT ![a] = currSessionLife]
                        /\ dedAlloc' = [dedAlloc EXCEPT ![currSessionLife] = a]
                        /\ dedCompState' = [dedCompState EXCEPT ![currSessionLife] = "starting"]
                        /\ UNCHANGED <<currSessionLife, dedRowState, dedBindState, dedEpoch, dedHasHandle, shrVars>>
                    ELSE
                        /\ allocOwnerKind' = [allocOwnerKind EXCEPT ![a] = "shared"]
                        /\ allocOwnerId' = [allocOwnerId EXCEPT ![a] = 1]
                        /\ boxAlloc' = [boxAlloc EXCEPT ![1] = a]
                        /\ boxState' = [boxState EXCEPT ![1] = "starting"]
                        /\ UNCHANGED <<dedVars, namedBoxId, boxRetired, boxHasWsRef,
                                       memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle>>
                 /\ acqWire' = [acqWire EXCEPT ![a] = "req"]
                 /\ UNCHANGED <<clnVars, stopVars, wsVars, provProfileRev, provProfileOfferCompat,
                                sbProfileRev, controlReadRecent, waitCall, provState, provRevokedMembers,
                                acqCallerMember, acqCallerEpoch, resRelWire, memRelWire,
                                unpersistedAlloc, joinPrechecked, witVars>>
             ELSE
                 UNCHANGED vars
       \/ \* Running sandbox: records a control-role read call; sweep SQL excludes it from MAX(updated_at):
          /\ ~controlReadRecent
          /\ \/ (Scenario = "dedicated" /\ \E l \in Lifetimes : dedCompState[l] = "running")
             \/ (Scenario = "shared" /\ \E b \in Boxes : boxState[b] = "running")
          /\ controlReadRecent' = TRUE
          /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars,
                         nextAlloc, allocOwnerKind, allocOwnerId,
                         provProfileRev, provProfileOfferCompat, sbProfileRev,
                         allocPinnedRev, allocMintedBy, waitCall, provVars, witVars>>

\* ── Job 8 Part C: Bounded `stopping` wait (`tools-sandbox-journal.ts:2693-2747`) & `SW-B1a/b` race ──

\* A call arrives while `compute_state = 'stopping'` on `a1 = 1` (`nextAlloc = 2 <= MaxAllocs`)
\* and enters the bounded stopping wait (`waiting_stopping`):
ArriveCallDuringStopping ==
    /\ AllowStop /\ EnableStoppingWait
    /\ waitCall.st = "none" /\ nextAlloc = 2 /\ MaxAllocs >= 2
    /\ \/ /\ Scenario = "dedicated"
          /\ dedRowState[1] = "live" /\ dedBindState[1] = "active"
          /\ dedCompState[1] = "stopping" /\ dedAlloc[1] = 1
          /\ waitCall' = [st |-> "waiting_stopping", oldAlloc |-> 1, ranAlloc |-> 0]
       \/ /\ Scenario = "shared"
          /\ boxState[1] = "stopping" /\ boxAlloc[1] = 1
          /\ (\E m \in Members : memBindState[<<1, m>>] = "active")
          /\ waitCall' = [st |-> "waiting_stopping", oldAlloc |-> 1, ranAlloc |-> 0]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars,
                   nextAlloc, allocOwnerKind, allocOwnerId,
                   provProfileRev, provProfileOfferCompat, sbProfileRev,
                   allocPinnedRev, allocMintedBy, controlReadRecent, provVars, witVars>>

\* SW-B1a/b race: A call enters `attemptAcquire` or `_acquireChannel` on `a1 = 1` while
\* `compute_state = 'running'` (before `recordPendingAndReserve` increments `active_call_count`),
\* right as an incoming stop is about to commit:
ArriveCallBeforeStopCommits ==
    /\ AllowStop /\ EnableStoppingWait
    /\ waitCall.st = "none" /\ nextAlloc = 2 /\ MaxAllocs >= 2
    /\ ~SbCallIsBusy(sbCall)
    /\ \/ /\ Scenario = "dedicated"
          /\ dedRowState[1] = "live" /\ dedBindState[1] = "active"
          /\ dedCompState[1] = "running" /\ dedAlloc[1] = 1
          /\ waitCall' = [st |-> "arrived_warm_old", oldAlloc |-> 1, ranAlloc |-> 0]
       \/ /\ Scenario = "shared"
          /\ boxState[1] = "running" /\ boxAlloc[1] = 1
          /\ (\E m \in Members : memBindState[<<1, m>>] = "active")
          /\ waitCall' = [st |-> "arrived_warm_old", oldAlloc |-> 1, ranAlloc |-> 0]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars,
                   nextAlloc, allocOwnerKind, allocOwnerId,
                   provProfileRev, provProfileOfferCompat, sbProfileRev,
                   allocPinnedRev, allocMintedBy, controlReadRecent, provVars, witVars>>

\* Once the concurrent stop commits (`stopping` or `stopped` or reminted `a2 != oldAlloc`),
\* the in-flight call hits `completeToolsSandboxAcquire` (`SW-B1a`) or `recordPendingAndReserve` (`SW-B1b`):
ResolveWarmCallAfterStopRace ==
    /\ AllowStop /\ EnableStoppingWait
    /\ waitCall.st = "arrived_warm_old"
    /\ \/ (Scenario = "dedicated"
           /\ (dedCompState[1] \in {"stopping", "stopped"} \/ dedAlloc[1] # waitCall.oldAlloc))
       \/ (Scenario = "shared"
           /\ (boxState[1] \in {"stopping", "stopped"} \/ boxAlloc[1] # waitCall.oldAlloc))
    /\ IF Fault = "sw-runs-on-stopping-old-alloc" THEN
           \* Broken control (no STOP-BUG-3 fence): runs on the stopping/stopped old allocation!
           waitCall' = [waitCall EXCEPT !.st = "ran_old", !.ranAlloc = waitCall.oldAlloc]
       ELSE IF Fault = "sw-b1-warm-or-stopped-race-fails-busy" THEN
           \* Real-code SW-B1a/b race at 6653e393d / 98ed9fd3c:
           \*  - SW-B1a: `completeToolsSandboxAcquire` throws `SANDBOX_BUSY` `reason: "stopped"`,
           \*            which `isStoppingSandboxBusyError` misses (`tools-sandbox-journal.ts:1990`)!
           \*  - SW-B1b: `recordPendingAndReserve` throws `SANDBOX_BUSY` (`stopping`/`stopped`) or
           \*            `STALE_EPOCH` (`allocation_id !== a1`) with no catch/drain/re-acquire loop!
           waitCall' = [waitCall EXCEPT !.st = "failed_busy"]
       ELSE
           \* Fixed: drains cached handle and enters the bounded stopping wait / re-acquire!
           waitCall' = [waitCall EXCEPT !.st = "waiting_stopping"]
    /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars,
                   nextAlloc, allocOwnerKind, allocOwnerId,
                   provProfileRev, provProfileOfferCompat, sbProfileRev,
                   allocPinnedRev, allocMintedBy, controlReadRecent, provVars, witVars>>

\* Control `sw-unserialized-wake-double-mints`: if concurrent callers waking from `stopping -> stopped`
\* did NOT serialize under `SELECT ... FOR UPDATE` on `tools_sandboxes`, a second waker mints a
\* duplicate allocation `a3` while `a2` is already `"starting"`/`"creating"`!
UnserializedStoppingWakeDoubleMint ==
    /\ AllowStop /\ EnableStoppingWait /\ Fault = "sw-unserialized-wake-double-mints"
    /\ waitCall.st = "waiting_stopping" /\ nextAlloc <= MaxAllocs
    /\ \/ /\ Scenario = "dedicated"
          /\ dedRowState[1] = "live" /\ dedCompState[1] = "starting"
          /\ dedAlloc[1] > waitCall.oldAlloc /\ provState[dedAlloc[1]] \in {"creating", "live"}
          /\ LET a == nextAlloc IN
             /\ nextAlloc' = a + 1
             /\ allocOwnerKind' = [allocOwnerKind EXCEPT ![a] = "dedicated"]
             /\ allocOwnerId' = [allocOwnerId EXCEPT ![a] = 1]
             /\ allocPinnedRev' = [allocPinnedRev EXCEPT ![a] = sbProfileRev]
             /\ allocMintedBy' = [allocMintedBy EXCEPT ![a] = "invoke"]
             /\ dedAlloc' = [dedAlloc EXCEPT ![1] = a]
             /\ provState' = [provState EXCEPT ![a] = "creating"]
             /\ UNCHANGED <<currSessionLife, dedRowState, dedCompState, dedBindState, dedEpoch, dedHasHandle, shrVars>>
       \/ /\ Scenario = "shared"
          /\ boxState[1] = "starting"
          /\ boxAlloc[1] > waitCall.oldAlloc /\ provState[boxAlloc[1]] \in {"creating", "live"}
          /\ LET a == nextAlloc IN
             /\ nextAlloc' = a + 1
             /\ allocOwnerKind' = [allocOwnerKind EXCEPT ![a] = "shared"]
             /\ allocOwnerId' = [allocOwnerId EXCEPT ![a] = 1]
             /\ allocPinnedRev' = [allocPinnedRev EXCEPT ![a] = sbProfileRev]
             /\ allocMintedBy' = [allocMintedBy EXCEPT ![a] = "invoke"]
             /\ boxAlloc' = [boxAlloc EXCEPT ![1] = a]
             /\ provState' = [provState EXCEPT ![a] = "creating"]
             /\ UNCHANGED <<dedVars, namedBoxId, boxState, boxRetired, boxHasWsRef,
                            memRowState, memBindState, memAcqAttempted, memEpoch, memHasHandle>>
    /\ UNCHANGED <<clnVars, stopVars, wsVars, provProfileRev, provProfileOfferCompat,
                   sbProfileRev, controlReadRecent, waitCall,
                   provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                   resRelWire, memRelWire, unpersistedAlloc, joinPrechecked, witVars>>

\* Once the new allocation `a2 > oldAlloc` reaches `"running"` with an active handle,
\* the waiting call dispatches and completes on `a2`:
CompleteWaitingCallOnNewAllocation ==
    /\ AllowStop /\ EnableStoppingWait
    /\ waitCall.st = "waiting_stopping"
    /\ \/ /\ Scenario = "dedicated"
          /\ dedRowState[1] = "live" /\ dedCompState[1] = "running" /\ dedHasHandle[1]
          /\ dedAlloc[1] > waitCall.oldAlloc /\ provState[dedAlloc[1]] = "live"
          /\ waitCall' = [waitCall EXCEPT !.st = "ran_new", !.ranAlloc = dedAlloc[1]]
          /\ callRanAfterReacquire' = TRUE
          /\ witStoppedReacquiredAndCallSucceeded' =
               (witStoppedReacquiredAndCallSucceeded \/ Wit(waitCall.oldAlloc \in stoppedAllocs))
       \/ /\ Scenario = "shared"
          /\ boxState[1] = "running" /\ boxAlloc[1] > waitCall.oldAlloc /\ provState[boxAlloc[1]] = "live"
          /\ (\E m \in Members : memBindState[<<1, m>>] = "active" /\ memHasHandle[<<1, m>>])
          /\ waitCall' = [waitCall EXCEPT !.st = "ran_new", !.ranAlloc = boxAlloc[1]]
          /\ callRanAfterReacquire' = TRUE
          /\ witStoppedReacquiredAndCallSucceeded' =
               (witStoppedReacquiredAndCallSucceeded \/ Wit(waitCall.oldAlloc \in stoppedAllocs))
    /\ UNCHANGED <<dedVars, shrVars, clnVars,
                   dbIdleExpired, workerClockSkewed, sbCall, stoppedByIdleSweep,
                   lostAllocs, sandboxKeyedClosed, relEnqueuedCount,
                   stoppedAllocs, witStopRefusedByRunningBgJob,
                   wsVars, nextAlloc, allocOwnerKind, allocOwnerId,
                   provProfileRev, provProfileOfferCompat, sbProfileRev,
                   allocPinnedRev, allocMintedBy, controlReadRecent, provVars, witVars>>

StoppingWaitStep ==
    \/ ArriveCallDuringStopping
    \/ ArriveCallBeforeStopCommits
    \/ ResolveWarmCallAfterStopRace
    \/ UnserializedStoppingWakeDoubleMint
    \/ CompleteWaitingCallOnNewAllocation

HasPendingWork ==
    \/ \E bm \in BoxMembers : sessCleanup[bm] \in {"pending", "in_progress"}
    \/ \E a \in Allocs : resCleanup[a] \in {"pending", "in_progress"}
    \/ \E b \in Boxes : wsCleanup[b] \in {"pending", "in_progress"}
    \/ \E a \in Allocs : provState[a] = "creating"
    \/ \E a \in Allocs : acqWire[a] # "idle"
    \/ \E a \in Allocs : resRelWire[a] # "idle"
    \/ \E bm \in BoxMembers : memRelWire[bm] # "idle"
    \/ \E b \in Boxes : wsRetainWire[b] # "idle"
    \/ \E b \in Boxes : wsReleaseWire[b] # "idle"

IdleWhenClean ==
    /\ ~HasPendingWork
    /\ UNCHANGED vars

\* Two requests with one key both ask for the folders and get the same ones. The second answer comes when the first is
\* saved. It changes nothing, also after a Retire, which keeps the files. So it is no step here. The faults take it for a
\* hold that nobody uses.
RepeatedAnswerReleasesFolders(b) ==
    /\ boxHasWsRef[b] /\ wsHeld[b] /\ wsCleanup[b] = "none"
    /\ \/ Fault = "repeat-releases-folders" /\ boxState[b] \notin {"preparing", "deleting", "deleted"}
       \/ Fault = "repeat-releases-kept-files" /\ boxState[b] = "deleted" /\ boxRetired[b]
    /\ wsCleanup' = [wsCleanup EXCEPT ![b] = "pending"]
    /\ UNCHANGED <<dedVars, shrVars, sessCleanup, resCleanup, stopVars, wsVars, allocMetaVars, provVars, witVars>>

LifecycleNext ==
    \/ CreateDedicatedSession
    \/ RestoreDedicatedSession
    \/ \E l \in Lifetimes : StartAcquireWithoutIntent(l)
    \/ ReserveSharedToolsSandbox
    \/ \E b \in Boxes : WorkspaceRetainForSandbox(b)
    \/ \E b \in Boxes : CompleteSharedToolsSandboxRetention(b)
    \/ \E b \in Boxes : RepeatedAnswerReleasesFolders(b)
    \/ \E b \in Boxes : AbortSharedToolsSandboxPreparation(b)
    \/ \E b \in Boxes, m \in Members : JoinToolsSandbox(b, m)
    \/ \E b \in Boxes, m \in Members : JoinPrecheck(b, m)
    \/ \E b \in Boxes, m \in Members : JoinCommitUnserialized(b, m)
    \/ BeginToolsSandboxAcquire
    \/ \E a \in Allocs : ProviderAcquire(a)
    \/ \E a \in Allocs : ProviderFinishCreate(a)
    \/ \E a \in Allocs : ProviderLoseLiveCompute(a)
    \/ \E a \in Allocs : CompleteToolsSandboxAcquire(a)
    \/ \E k \in {"PROVIDER_UNAVAILABLE", "ALLOCATION_LOST"} : ReportToolsSandboxAllocationLost(k)
    \/ SoftDeleteSession
    \/ PurgeDeletedSession
    \/ \E b \in Boxes, m \in Members : DetachToolsSandboxSession(b, m)
    \/ \E b \in Boxes : DeleteToolsSandbox(b)
    \/ \E b \in Boxes : RetireToolsSandbox(b)
    \/ ClaimToolsSandboxCleanupBatch
    \/ ProviderExecRelease
    \/ \E b \in Boxes : WorkspaceReleaseSandbox(b)
    \/ CompleteToolsSandboxCleanupItem
    \/ FailToolsSandboxCleanupItem
    \/ AcquireDuringStoppingRefused
    \/ StopEnvironmentStep
    \/ RequestToolsSandboxComputeStop
    \/ SweepStoppableToolsSandboxes
    \/ IgnoreLateAllocationLost
    \/ ProviderPublishProfileRevision
    \/ ControlRoleReadPoll
    \/ StoppingWaitStep
    \/ WorkerCrash
    \/ IdleWhenClean

-----------------------------------------------------------------------------
(* 6b. The start folder of a new Dedicated session                         *)
(*                                                                         *)
(* One owner creates one session, with an explicit Windows sandbox or with *)
(* the default. The provider call that chooses the folder and the CMS      *)
(* transaction that saves it are separate steps. Between them the default  *)
(* can change, the mapping can be revoked and the creator can crash. The   *)
(* reply to a commit can be lost; the caller then creates the same id      *)
(* again. Folder "windows" is the owner's mapped folder; "linux" stands    *)
(* for the Worker's home and extra folders.                                *)
(* The owner's "Tool sandboxes" flag can change at any moment, also        *)
(* between the client's check and the transaction. The transaction decides *)
(* by the flag that it reads. "worker" is a session without a sandbox.     *)
(* Not modelled here: named Shared sandboxes (they retain a folder set in  *)
(* section 2), children (they copy the parent's saved folder), a folder    *)
(* that the user names, folder changes other than a clear (the turn after  *)
(* a clear starts in the default folder again), the folders and commands   *)
(* of a Worker session, and the pane's short cache and last verified view, *)
(* which can outlive a revocation for reads.                               *)

StartScenario == Scenario = "start-folder" /\ UNCHANGED vars

\* A request begins. An explicit profile is prepared first. A default is read by the transaction.
\* The client refuses a new explicit sandbox at once while the flag is off (pc "off": FEATURE_DISABLED), so no provider
\* is asked. It lets a session id that has a row pass, live or deleted: the transaction decides.
RequestStartSession(explicit) ==
    /\ StartScenario
    /\ startReq.pc \in {"idle", "refused", "busy", "off", "unreadable"}
    /\ startRow.st # "live" \/ ~startSeen.repeated
    /\ startReq' = [pc |-> IF ~explicit THEN "commit"
                           ELSE IF ~startEnv.flag /\ startRow.st = "none" THEN "off" ELSE "prepare",
                    explicit |-> explicit, need |-> IF explicit THEN "windows" ELSE "none",
                    prep |-> NoPrep, prepares |-> 0, flag |-> startEnv.flag]
    /\ startSeen' = [startSeen EXCEPT !.repeated = startRow.st = "live"]
    /\ UNCHANGED <<startEnv, startRow>>

\* defaultFolders(target): the exact mapped folder for Windows, the ordinary defaults for Linux.
PrepareStartFolder ==
    /\ StartScenario /\ startReq.pc = "prepare"
    /\ startReq.need = "linux" \/ startEnv.mapped \/ Fault \in {"start-worker-defaults", "start-refusal-falls-back"}
    /\ LET folder == IF startReq.need = "linux" \/ Fault = "start-worker-defaults" \/ ~startEnv.mapped
                     THEN "linux" ELSE "windows"
       IN startReq' = [startReq EXCEPT !.pc = "commit", !.prep = [os |-> startReq.need, folder |-> folder],
                                       !.prepares = IF startReq.explicit THEN 0 ELSE @ + 1]
    /\ UNCHANGED <<startEnv, startRow, startSeen>>

\* No mapping: WORKSPACE_FORBIDDEN. An unavailable check: retryable WORKSPACE_UNAVAILABLE. Nothing was written.
RefuseStartFolder ==
    /\ StartScenario /\ startReq.pc = "prepare"
    /\ startReq' = [startReq EXCEPT !.pc = "refused"]
    /\ UNCHANGED <<startEnv, startRow, startSeen>>

\* createSession, one transaction. `lost` is a committed transaction whose reply never arrives; the caller asks again.
\* The transaction reads the flag. Off: a default does not apply, and an explicit sandbox is refused. A deleted session
\* created again without a choice is new, but takes the place of its earlier life: refused too if that is a sandbox.
\* `readable`: the read of the flag gave an answer.
StartRestored == startRow.st = "deleted" /\ ~startReq.explicit
StartKept == startRow.st = "live" \/ (StartRestored /\ startRow.os = "worker")
CommitStartSession(lost, readable) ==
    /\ StartScenario /\ startReq.pc = "commit"
    /\ readable \/ Fault = "start-unreadable-flag-is-off"
    /\ LET asked == IF startReq.explicit THEN "windows" ELSE startEnv.def
           kept == StartKept
           off == IF Fault = "start-flag-read-by-client-only" THEN ~startReq.flag ELSE ~startEnv.flag \/ ~readable
           made == [flag |-> IF startEnv.flag THEN "on" ELSE "off", explicit |-> startReq.explicit]
           prepared == \/ startReq.prep.os = asked
                       \/ Fault = "start-default-not-rechecked" /\ startReq.prep.os # "none"
           save(os, folder) ==
               startRow' = [st |-> "live", os |-> os, folder |-> folder,
                            first |-> IF startRow.first = NoSaved \/ (startRow.st = "deleted" /\ startReq.explicit)
                                      THEN [os |-> os, folder |-> folder] ELSE startRow.first,
                            cleared |-> startRow.st = "live" /\ startRow.cleared]
       IN IF kept THEN
              \* A repeated creation, or a Worker session created again: the saved place stays.
              /\ save(startRow.os, IF Fault = "start-repeat-rewrites-folder" THEN "linux" ELSE startRow.folder)
              /\ startReq' = [startReq EXCEPT !.pc = "idle"]
              /\ startSeen' = [startSeen EXCEPT !.repeated = @ /\ ~lost]
          ELSE IF off /\ (startReq.explicit \/ (StartRestored /\ Fault # "start-restore-skips-flag")) THEN
              \* FEATURE_DISABLED: roll back.
              /\ startReq' = [startReq EXCEPT !.pc = "off"]
              /\ UNCHANGED <<startRow, startSeen>>
          ELSE IF StartRestored THEN
              \* The sandbox and the folder of its earlier life.
              /\ save(startRow.os, startRow.folder)
              /\ startReq' = [startReq EXCEPT !.pc = "idle"]
              /\ startSeen' = [startSeen EXCEPT !.repeated = @ /\ ~lost, !.made = made]
          ELSE IF off THEN
              \* The Worker. No provider is asked for a folder.
              /\ save("worker", "none")
              /\ startReq' = [startReq EXCEPT !.pc = "idle"]
              /\ startSeen' = [startSeen EXCEPT !.repeated = @ /\ ~lost, !.made = made]
          ELSE IF ~prepared THEN
              \* ToolsSandboxDefaultNotPrepared: roll back, prepare outside the transaction, at most twice.
              /\ startReq' = [startReq EXCEPT !.pc = IF startReq.prepares < 2 THEN "prepare" ELSE "busy", !.need = asked]
              /\ UNCHANGED <<startRow, startSeen>>
          ELSE
              /\ save(asked, startReq.prep.folder)
              /\ startReq' = [startReq EXCEPT !.pc = "idle"]
              /\ startSeen' = [startSeen EXCEPT !.repeated = @ /\ ~lost, !.made = made]
    /\ UNCHANGED startEnv

\* The transaction cannot read the flag, and the session would get a sandbox: refused as retryable. Nothing was written.
RefuseUnreadableStartFlag ==
    /\ StartScenario /\ startReq.pc = "commit" /\ ~StartKept /\ Fault # "start-unreadable-flag-is-off"
    /\ startReq' = [startReq EXCEPT !.pc = "unreadable"]
    /\ UNCHANGED <<startEnv, startRow, startSeen>>

CrashStartCreator ==
    /\ StartScenario /\ startReq.pc \in {"prepare", "commit"}
    /\ startReq' = [startReq EXCEPT !.pc = "idle"]
    /\ UNCHANGED <<startEnv, startRow, startSeen>>

ChangeDefaultSandbox ==
    /\ StartScenario /\ startEnv.defChanges < 3
    /\ startEnv' = [startEnv EXCEPT !.def = IF @ = "windows" THEN "linux" ELSE "windows", !.defChanges = @ + 1]
    /\ UNCHANGED <<startReq, startRow, startSeen>>

\* The owner or an administrator turns "Tool sandboxes" on or off.
ChangeToolSandboxFlag ==
    /\ StartScenario /\ startEnv.flagChanges < 2
    /\ startEnv' = [startEnv EXCEPT !.flag = ~@, !.flagChanges = @ + 1]
    /\ UNCHANGED <<startReq, startRow, startSeen>>

RevokeStartMapping ==
    /\ StartScenario /\ startEnv.mapped
    /\ startEnv' = [startEnv EXCEPT !.mapped = FALSE]
    /\ UNCHANGED <<startReq, startRow, startSeen>>

\* The provider's describe: the owner's mapping now, for a Windows folder.
StartFolderVerified == startRow.folder # "windows" \/ startEnv.mapped

\* The pane, before or after a turn. It starts no compute. A refused or unavailable check shows no folder.
ListStartFolder ==
    /\ StartScenario /\ startRow.st = "live"
    /\ \E available \in BOOLEAN :
        LET shown == /\ startRow.os = "windows"
                     /\ ~startRow.cleared \/ Fault = "start-list-restores-cleared"
                     /\ (available /\ StartFolderVerified) \/ Fault = "start-list-skips-provider"
        IN startSeen' = [startSeen EXCEPT !.listed = IF shown THEN startRow.folder ELSE "none",
                                          !.authorized = @ /\ (shown => StartFolderVerified)]
    /\ UNCHANGED <<startEnv, startReq, startRow>>

\* The first managed command: the turn attaches and verifies the same saved folder, then compute starts.
RunFirstStartCommand ==
    /\ StartScenario /\ startRow.st = "live" /\ startRow.os # "worker" /\ ~startRow.cleared /\ startSeen.ran = "none"
    /\ StartFolderVerified
    /\ startSeen' = [startSeen EXCEPT !.ran = startRow.folder, !.compute = TRUE]
    /\ UNCHANGED <<startEnv, startReq, startRow>>

ClearStartFolder ==
    /\ StartScenario /\ startRow.st = "live" /\ startRow.os # "worker" /\ ~startRow.cleared
    /\ startRow' = [startRow EXCEPT !.cleared = TRUE]
    /\ startSeen' = [startSeen EXCEPT !.listed = "none"]
    /\ UNCHANGED <<startEnv, startReq>>

DeleteStartSession ==
    /\ StartScenario /\ startRow.st = "live" /\ startReq.pc = "idle"
    /\ startRow' = [startRow EXCEPT !.st = "deleted"]
    /\ startSeen' = [startSeen EXCEPT !.listed = "none", !.ran = "none", !.compute = FALSE, !.repeated = FALSE]
    /\ UNCHANGED <<startEnv, startReq>>

StartFolderNext ==
    \/ \E explicit \in BOOLEAN : RequestStartSession(explicit)
    \/ PrepareStartFolder
    \/ RefuseStartFolder
    \/ \E lost, readable \in BOOLEAN : CommitStartSession(lost, readable)
    \/ RefuseUnreadableStartFlag
    \/ CrashStartCreator
    \/ ChangeDefaultSandbox
    \/ ChangeToolSandboxFlag
    \/ RevokeStartMapping
    \/ ListStartFolder
    \/ RunFirstStartCommand
    \/ ClearStartFolder
    \/ DeleteStartSession

Next ==
    \/ LifecycleNext /\ UNCHANGED startVars
    \/ StartFolderNext

Spec == Init /\ [][Next]_allVars

\* Fairness for the stop after a loss, control-read-idle, & stopping-wait liveness (NO fairness on SoftDeleteSession or DeleteToolsSandbox;
\* SF_vars on CompleteToolsSandboxCleanupItem rules out infinite crash-before-commit livelock):
StopFairness ==
    /\ WF_vars(ClaimToolsSandboxCleanupBatch)
    /\ SF_vars(ClaimToolsSandboxCleanupBatch /\ resCleanup' # resCleanup) \* A member that hangs is claimed again and again.
    /\ SF_vars(\E a \in Allocs :
         /\ resRelWire[a] = "req_self"
         /\ provState[a] # "creating"
         /\ provState' = [provState EXCEPT ![a] = "closed"]
         /\ resRelWire' = [resRelWire EXCEPT ![a] = "confirmed"]
         /\ UNCHANGED <<dedVars, shrVars, clnVars, stopVars, wsVars, allocMetaVars,
                        provRevokedMembers, acqWire, acqCallerMember, acqCallerEpoch,
                        memRelWire, unpersistedAlloc, joinPrechecked, witVars>>)
    /\ WF_vars(\E a \in Allocs : ProviderFinishCreate(a))
    /\ SF_vars(CompleteToolsSandboxCleanupItem)
    /\ WF_vars(FailToolsSandboxCleanupItem)
    /\ WF_vars(~EndedSession /\ SettleSandboxCallOnLiveAllocation)
    /\ WF_vars(SweepEndedDedicatedSession)
    /\ (IF EnableRepinAndControlRead
        THEN SF_vars(ControlRoleReadPoll) /\ WF_vars(SweepStoppableToolsSandboxes)
        ELSE TRUE)
    /\ (IF EnableStoppingWait
        THEN /\ SF_vars(Scenario = "shared" /\ \E bm \in BoxMembers :
                  memRelWire[bm] = "req"
                  /\ (boxAlloc[bm[1]] = 0 \/ provState[boxAlloc[bm[1]]] # "creating")
                  /\ ProviderExecRelease
                  /\ memRelWire'[bm] = "confirmed")
             /\ SF_vars(waitCall.st = "arrived_warm_old"
                        /\ RequestToolsSandboxComputeStop
                        /\ (\/ (Scenario = "dedicated" /\ dedCompState'[1] = "stopping")
                            \/ (Scenario = "shared" /\ boxState'[1] = "stopping")))
             /\ WF_vars(ResolveWarmCallAfterStopRace)
             /\ SF_vars(waitCall.st = "waiting_stopping" /\ BeginToolsSandboxAcquire)
             /\ WF_vars(\E a \in Allocs : ProviderAcquire(a))
             /\ SF_vars(\E a \in Allocs :
                  acqWire[a] = "req" /\ provState[a] = "live"
                  /\ ProviderAcquire(a) /\ acqWire'[a] = "ok")
             /\ SF_vars(\E a \in Allocs :
                  provState[a] = "creating" /\ ProviderFinishCreate(a) /\ acqWire'[a] = "ok")
             /\ SF_vars(\E a \in Allocs : acqWire[a] = "ok" /\ CompleteToolsSandboxAcquire(a))
             /\ WF_vars(\E a \in Allocs : acqWire[a] \in {"err_transient", "err_lost"} /\ CompleteToolsSandboxAcquire(a))
             /\ WF_vars(CompleteWaitingCallOnNewAllocation)
        ELSE TRUE)

LiveSpec == Spec /\ StopFairness

-----------------------------------------------------------------------------
(* 7. User-promise invariants (Promises A, B, D)                           *)

\* Promise A: A deleted or detached lifetime never holds an active handle or
\* running compute admission.
Inv_DeletedLifetimeNeverRunsOrAcquires ==
    /\ \A l \in Lifetimes :
        dedRowState[l] \in {"deleted", "purged"} =>
            /\ dedBindState[l] \in {"revoked", "cascaded"}
            /\ dedCompState[l] \in {"deleting", "deleted"}
            /\ ~dedHasHandle[l]
    /\ \A bm \in BoxMembers :
        memBindState[bm] \in {"detaching", "detached", "revoked", "cascaded"} =>
            ~memHasHandle[bm]

\* Promise A & D: Every live/creating compute allocation of a deleted dedicated
\* lifetime or deleting/deleted shared sandbox has a durable cleanup row.
Inv_NoUntrackedAllocation ==
    \A a \in Allocs :
        (provState[a] \in {"creating", "live"}
         /\ \/ (allocOwnerKind[a] = "dedicated"
                /\ dedRowState[allocOwnerId[a]] \in {"deleted", "purged"})
            \/ (allocOwnerKind[a] = "shared"
                /\ boxState[allocOwnerId[a]] \in {"deleting", "deleted"}))
        => resCleanup[a] \in {"pending", "in_progress", "completed"}

\* Promise A & D: Confirmed resource cleanup means permanent closure at the
\* provider (no delayed create can resurrect it), and confirmed session cleanup
\* permanently revokes that member at the provider.
Inv_ConfirmedCleanupMeansPermanentClosure ==
    /\ \A a \in Allocs :
        resCleanup[a] = "completed" => provState[a] = "closed"
    /\ \A l \in Lifetimes :
        (dedCompState[l] = "deleted" /\ dedAlloc[l] # 0) =>
            provState[dedAlloc[l]] = "closed"
    /\ \A b \in Boxes :
        (boxState[b] = "deleted" /\ boxAlloc[b] # 0) =>
            provState[boxAlloc[b]] = "closed"
    /\ \A bm \in BoxMembers :
        sessCleanup[bm] = "completed" =>
            (bm \in provRevokedMembers /\ ~memHasHandle[bm])

\* Promise B: Restoring a session ID uses a fresh lifetime and distinct
\* allocation; old cleanup rows name only old allocations.
Inv_RestoredSessionIsolatedFromOldLifetime ==
    /\ \A l1, l2 \in Lifetimes :
        (l1 # l2 /\ dedAlloc[l1] # 0 /\ dedAlloc[l2] # 0) =>
            dedAlloc[l1] # dedAlloc[l2]
    /\ \A l \in Lifetimes :
        (dedRowState[l] = "live" /\ dedAlloc[l] # 0
         /\ dedCompState[l] \in {"starting", "running"}) =>
            resCleanup[dedAlloc[l]] = "none"

\* Promise B & D: Neither stale dedicated cleanup nor a departing shared member
\* ever closes an active lifetime's or active shared box's compute allocation.
Inv_ActiveAllocationProtectedFromStaleCleanup ==
    /\ \A l \in Lifetimes :
        (dedRowState[l] = "live" /\ dedAlloc[l] # 0
         /\ dedCompState[l] \in {"starting", "running"}) =>
            provState[dedAlloc[l]] # "closed"
    /\ \A b \in Boxes :
        (boxState[b] \in {"starting", "running"} /\ boxAlloc[b] # 0) =>
            provState[boxAlloc[b]] # "closed"

\* Promise A & D (Race 5 + formal-finding-1): Non-retired shared sandbox deletion
\* waits until every active/detaching member AND every pending/in_progress session
\* cleanup has completed (even after physical session purge cascades bindings).
Inv_SharedDeleteWaitsForAllDetachments ==
    \A b \in Boxes, m \in Members :
        (boxState[b] \in {"deleting", "deleted"} /\ ~boxRetired[b]) =>
            /\ memBindState[<<b, m>>] \notin {"active", "detaching"}
            /\ sessCleanup[<<b, m>>] \notin {"pending", "in_progress"}

\* Promise B & D (Race 3): Preparing, deleting, and deleted sandboxes admit no
\* active members, even after the display name "build-box" is reused.
Inv_DeletedSandboxNeverJoined ==
    \A b \in Boxes, m \in Members :
        /\ boxState[b] = "preparing" => memBindState[<<b, m>>] = "none"
        /\ boxState[b] \in {"deleting", "deleted"} => memBindState[<<b, m>>] # "active"

\* Promise D (Race 7): a transient PROVIDER_UNAVAILABLE never starts a stop. A confirmed ALLOCATION_LOST starts one release,
\* and the next pod comes after it.
Inv_ConfirmedLossSingleReleaseNoReplacement ==
    /\ \A a \in lostAllocs :
        /\ provState[a] \in {"lost", "closed"}
        /\ resCleanup[a] \in {"pending", "in_progress", "completed"}
    /\ \A a1, a2 \in Allocs :
        (a1 < a2 /\ allocOwnerKind[a1] # "none" /\ allocOwnerKind[a1] = allocOwnerKind[a2]
         /\ allocOwnerId[a1] = allocOwnerId[a2]) =>
            a1 \in stoppedAllocs

\* Promise D (Workspace retention, formal-finding-2 & review M5): Non-retired
\* deleted boxes never leak a retained workspace hold (even when retain races
\* delete or crashes in preparing), admin retirement preserves a committed hold,
\* and workspace release never starts before compute resource removal confirms.
Inv_WorkspaceHoldConsistentWithLifecycle ==
    \A b \in Boxes :
        /\ (boxState[b] = "deleted" /\ ~boxRetired[b]) => ~wsHeld[b]
        /\ (boxState[b] \notin {"preparing", "deleting", "deleted"} /\ boxHasWsRef[b]) => wsHeld[b]
        /\ (boxState[b] = "deleted" /\ boxRetired[b] /\ boxHasWsRef[b]) => wsHeld[b]
        /\ (wsCleanup[b] # "none" /\ boxAlloc[b] # 0) => resCleanup[boxAlloc[b]] = "completed"

\* Review B1 / Formal Finding 4: No sandbox ever sits in "deleting" with zero
\* pending or in_progress cleanup rows (nor does retire reopen "deleted").
Inv_DeletingAlwaysHasActiveCleanup ==
    /\ \A l \in Lifetimes :
        dedCompState[l] = "deleting" =>
            (dedAlloc[l] # 0 /\ resCleanup[dedAlloc[l]] \in {"pending", "in_progress"})
    /\ \A b \in Boxes :
        boxState[b] = "deleting" =>
            \/ (boxAlloc[b] # 0 /\ resCleanup[boxAlloc[b]] \in {"pending", "in_progress"})
            \/ wsCleanup[b] \in {"pending", "in_progress"}
            \/ (\E m \in Members : sessCleanup[<<b, m>>] \in {"pending", "in_progress"})

\* Review M5: The owner-scoped display name is never freed (nor reused by a
\* newer sandbox) while workspace retention is unresolved and unclosed.
Inv_NameNeverFreedWhileRetentionUnresolved ==
    \A b \in Boxes :
        (wsRetainWire[b] = "req" /\ b \notin wsClosedBoxes) =>
            /\ boxState[b] # "deleted"
            /\ namedBoxId = b

\* Compute-Stop Promise 1: A sandbox never has two live or creating allocations
\* at the provider (no second pod during stopping or before release confirms).
Inv_Stop_P1_NeverTwoLiveAllocations ==
    \A a1, a2 \in Allocs :
        (a1 # a2 /\ allocOwnerKind[a1] # "none"
         /\ allocOwnerKind[a1] = allocOwnerKind[a2]
         /\ allocOwnerId[a1] = allocOwnerId[a2]) =>
            ~(provState[a1] \in {"creating", "live"}
              /\ provState[a2] \in {"creating", "live"})

\* Compute-Stop Promise 2 (PURE STATE): A stop that nobody asked for never ends a call or a process that runs, and idle age uses the DB clock only.
Inv_Stop_P2_IdleStopNeverEndsWork ==
    /\ \A l \in Lifetimes :
        (AllowStop /\ dedRowState[l] = "live"
         /\ dedCompState[l] \in {"stopping", "stopped"}) =>
            ((dedCompState[l] = "stopping" /\ stoppedByIdleSweep)
                => (dbIdleExpired /\ ~(SbCallOwnedBy("dedicated", l) /\ SbCallIsBusy(sbCall))))
    /\ \A b \in Boxes :
        (AllowStop /\ ~boxRetired[b]
         /\ boxState[b] \in {"stopping", "stopped"}) =>
            ((boxState[b] = "stopping" /\ stoppedByIdleSweep)
                => (dbIdleExpired /\ ~(SbCallOwnedBy("shared", b) /\ SbCallIsBusy(sbCall))))

\* A pod that is gone leaves no call open. While it only stops, its calls stay as they are, because it can still write.
Inv_Stop_GoneLeavesNoOpenCall ==
    sbCall.alloc \in stoppedAllocs => ~(sbCall.st = "pending" \/ (sbCall.st # "none" /\ sbCall.job # "exited"))

\* A pod whose release began goes, also when a member that leaves hangs, and also when the sandbox is deleted.
Prop_Stop_PodGoesWithoutItsMembers ==
    \A a \in Allocs : resCleanup[a] = "pending" ~> resCleanup[a] = "completed"

\* The pod of an ended session goes, also when its command never ends.
Prop_Stop_EndedSessionPodGoes ==
    \A l \in Lifetimes :
        []((EndedSession /\ dedRowState[l] = "live" /\ dedCompState[l] = "running" /\ dedEpoch[l] < MaxEpoch
            /\ resCleanup[dedAlloc[l]] = "none")
           => <> (dedCompState[l] # "running" \/ dedRowState[l] # "live" \/ dedEpoch[l] = MaxEpoch))

\* Compute-Stop Promise 3 (PURE STATE): A stopped sandbox preserves bindings and
\* workspace, can always re-acquire a fresh allocation, and neither sandbox-keyed
\* closure, join-during-stopping, nor a call of the old pod blocks re-acquire.
Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun ==
    /\ ~sandboxKeyedClosed
    /\ \A l \in Lifetimes :
        /\ (AllowStop /\ dedCompState[l] = "stopped") =>
            (dedAlloc[l] = 0 /\ dedRowState[l] = "live" /\ dedBindState[l] = "active")
    /\ \A b \in Boxes :
        /\ (AllowStop /\ boxState[b] = "stopped" /\ boxHasWsRef[b]) =>
            (boxAlloc[b] = 0 /\ wsHeld[b])
        /\ \A m \in Members :
            (AllowStop /\ boxState[b] = "stopping" /\ ~boxRetired[b]
             /\ memRowState[<<b, m>>] = "live") =>
                memBindState[<<b, m>>] # "revoked"

\* Compute-Stop Promise 4 (PURE STATE): Delete or retire during stopping never
\* reverts to stopped, ends in deleted, and enqueues at most one release per alloc.
Inv_Stop_P4_DeleteOrRetireDuringStoppingSingleReleaseToDeleted ==
    /\ \A a \in Allocs : relEnqueuedCount[a] <= 1
    /\ \A l \in Lifetimes :
        /\ (dedRowState[l] \in {"deleted", "purged"}) =>
            dedCompState[l] \in {"deleting", "deleted"}
        /\ (AllowStop /\ dedCompState[l] = "stopping") =>
            (dedAlloc[l] # 0 /\ resCleanup[dedAlloc[l]] \in {"pending", "in_progress"})
    /\ \A b \in Boxes :
        /\ boxRetired[b] => boxState[b] \in {"deleting", "deleted"}
        /\ (AllowStop /\ boxState[b] = "stopping") =>
            (boxAlloc[b] # 0 /\ resCleanup[boxAlloc[b]] \in {"pending", "in_progress"})

\* Compute-Stop Promise 5 (PURE STATE): a late report about an old pod never stops the new one, and the old pod is
\* confirmed gone before the next one comes.
Inv_Stop_P5_OldAllocationSignalsNeverAffectNewAllocation ==
    /\ \A a \in stoppedAllocs :
        (resCleanup[a] = "completed" /\ provState[a] = "closed")
    /\ \A l \in Lifetimes : dedCompState[l] = "stopping" => dedAlloc[l] # 0 /\ resCleanup[dedAlloc[l]] # "none"
    /\ \A b \in Boxes : boxState[b] = "stopping" => boxAlloc[b] # 0 /\ resCleanup[boxAlloc[b]] # "none"

\* Compute-Stop ST-M2 (PURE STATE): A new allocation for an existing sandbox takes
\* the profile's current revision ONLY when what the profile offers is unchanged
\* against the stored snapshot; a running allocation is NEVER repinned.
Inv_Stop_RepinOnlyOnNewCompatibleAllocation ==
    EnableRepinAndControlRead =>
        /\ (sbProfileRev = 2 => (provProfileRev = 2 /\ provProfileOfferCompat))
        /\ \A l \in Lifetimes :
             (dedCompState[l] = "running" /\ dedAlloc[l] # 0) =>
                 sbProfileRev = allocPinnedRev[dedAlloc[l]]
        /\ \A b \in Boxes :
             (boxState[b] = "running" /\ boxAlloc[b] # 0) =>
                 sbProfileRev = allocPinnedRev[boxAlloc[b]]

\* Compute-Stop ST-M1 / st-m5 (PURE STATE): Control-role reads never start stopped compute.
Inv_Stop_ControlReadNeitherWakesNorResetsIdle ==
    \A a \in Allocs : allocMintedBy[a] # "control_read"

\* Compute-Stop ST-M1 / st-m5 (TEMPORAL LIVENESS): Repeated control-role read polls
\* on a running idle sandbox never reset last_activity_at or prevent idle compute stop!
Prop_Stop_ControlReadPollNeverPreventsIdleStop ==
    \A l \in Lifetimes :
        []((EnableRepinAndControlRead /\ dedRowState[l] = "live"
            /\ dedCompState[l] = "running" /\ dbIdleExpired /\ ~SbCallIsBusy(sbCall)
            /\ dedEpoch[l] < MaxEpoch /\ resCleanup[dedAlloc[l]] = "none")
           => <> (dedCompState[l] \in {"stopping", "stopped", "deleting", "deleted"}
                  \/ ~dbIdleExpired \/ SbCallIsBusy(sbCall) \/ dedRowState[l] # "live"
                  \/ dedEpoch[l] = MaxEpoch))

\* Job 8 Part C Stopping-Wait Safety (`Inv_StopWait_NoCallRunsOnOldOrDoubleMints`):
\*  (1) A call arriving during or racing `stopping` NEVER executes on the old stopping/stopped allocation;
\*  (2) When it executes, it runs ONLY on a newly minted allocation `ranAlloc > oldAlloc` after `oldAlloc` is closed;
\*  (3) Concurrent wake-ups after `stopping -> stopped` NEVER double-mint two non-stopped allocations!
Inv_StopWait_NoCallRunsOnOldOrDoubleMints ==
    EnableStoppingWait =>
        /\ waitCall.st # "ran_old"
        /\ (waitCall.st = "ran_new" =>
              /\ waitCall.ranAlloc > waitCall.oldAlloc
              /\ waitCall.oldAlloc \in stoppedAllocs
              /\ provState[waitCall.oldAlloc] = "closed")
        /\ \A a1, a2 \in Allocs :
              (a1 < a2 /\ allocOwnerKind[a1] # "none"
               /\ allocOwnerKind[a1] = allocOwnerKind[a2]
               /\ allocOwnerId[a1] = allocOwnerId[a2])
              => (a1 \in stoppedAllocs /\ resCleanup[a1] = "completed")

\* Job 8 Part C Stopping-Wait Race Safety (`SW-B1a` & `SW-B1b`):
\* A call whose `attemptAcquire` or `_acquireChannel` raced an incoming `stop` NEVER fails
\* immediately with `SANDBOX_BUSY` (`reason: "stopped"` / `"stopping"`) or stale `STALE_EPOCH`!
Inv_StopWait_ArrivingCallNeverFailsStoppingRace ==
    EnableStoppingWait => (waitCall.st # "failed_busy")

\* Job 8 Part C Stopping-Wait Liveness:
\* Every call arriving during or racing `stopping` waits for `stopped`, mints ONE fresh
\* allocation, and runs on the new allocation (unless the session/sandbox is deleted or epoch-capped)!
StopWaitTerminalOrCapped ==
    \/ (Scenario = "dedicated"
        /\ (dedRowState[1] # "live" \/ dedEpoch[1] = MaxEpoch))
    \/ (Scenario = "shared"
        /\ (boxState[1] \in {"deleting", "deleted"}
            \/ ~(\E m \in Members : memBindState[<<1, m>>] = "active")
            \/ (\E m \in Members : memBindState[<<1, m>>] = "active" /\ memEpoch[<<1, m>>] = MaxEpoch)))

Prop_StopWait_WaitingCallMintsAndRunsOnNewAllocation ==
    []((EnableStoppingWait /\ waitCall.st \in {"arrived_warm_old", "waiting_stopping"})
       => <> (waitCall.st = "ran_new" \/ StopWaitTerminalOrCapped))

\* A lost pod does not wait for a person: its sandbox stops by itself and keeps the session, and the next command gets a new pod.
Prop_Stop_LostPodLeavesStoppedSandbox ==
    \A a \in Allocs : a \in lostAllocs ~> resCleanup[a] = "completed"

-----------------------------------------------------------------------------
(* 8. Non-vacuity witnesses (each must be VIOLATED when checked)           *)

\* Race 1 + Race 2 witness on dedicated sessions (delete during pending acquire + restore):
W_NoDedicatedDeleteAndRestoreReached ==
    ~(Scenario = "dedicated" /\ MaxLifetimes >= 2
      /\ witDeleteDuringPendingAcquire
      /\ witRestoredWhileOldCleanupPending
      /\ dedRowState[1] = "purged"
      /\ resCleanup[1] = "completed" /\ provState[1] = "closed"
      /\ currSessionLife = 2 /\ dedRowState[2] = "live"
      /\ dedCompState[2] = "running" /\ dedHasHandle[2]
      /\ dedAlloc[2] = 2 /\ provState[2] = "live")

\* Race 6 witness: release arrives before creation, permanently closing allocation 1:
W_NoReleaseBeforeCreateClosedReached ==
    ~(Scenario = "dedicated"
      /\ witReleaseBeforeCreateClosedId
      /\ resCleanup[1] = "completed" /\ provState[1] = "closed")

\* Race 3 + Race 4 + Race 5 + Finding 1 witness on shared members:
W_NoSharedDetachAndPurgeReached ==
    ~(Scenario = "shared" /\ MaxMembers >= 2
      /\ witJoinDeleteSerializedRefusal
      /\ witMemberLeftDuringAcquire
      /\ witLastMemberLeftAndPurgedBeforeAcquireReturned
      /\ boxState[1] = "deleted" /\ ~wsHeld[1]
      /\ resCleanup[1] = "completed" /\ provState[1] = "closed")

\* Race 7 + Review B1 witness: two members report confirmed loss, resource
\* cleanup completes and the box is stopped, and follow-on delete releases the
\* workspace hold and reaches "deleted" without wedging in "deleting":
W_NoLossThenDeleteCompletesReached ==
    ~(Scenario = "shared" /\ MaxMembers >= 2
      /\ lossTransientSeen
      /\ witTwoMembersReportedConfirmedLoss
      /\ witLossThenDeleteCompleted
      /\ boxState[1] = "deleted" /\ ~wsHeld[1] /\ namedBoxId = 0
      /\ resCleanup[1] = "completed" /\ wsCleanup[1] = "completed"
      /\ provState[1] = "closed" /\ nextAlloc = 2)

\* Finding 2 + Review M5 + Admin retirement witness: box 1 has retain racing
\* delete (permanently closed without leaking hold), then name is reused on
\* box 2 which is retired by admin preserving its workspace hold:
W_NoPreparingRaceAndRetireReached ==
    ~(Scenario = "shared" /\ MaxBoxes >= 2
      /\ witRetainRacedDeleteAndClosed
      /\ witInterruptedPreparingCleanedUp
      /\ witRetiredPreservedWorkspace
      /\ boxState[1] = "deleted" /\ ~boxRetired[1] /\ ~wsHeld[1]
      /\ boxState[2] = "deleted" /\ boxRetired[2] /\ wsHeld[2]
      /\ boxAlloc[2] # 0 /\ provState[boxAlloc[2]] = "closed")

\* Compute-Stop Witness 1: stop refused while a background job or writer lease
\* is live, keeping the allocation running and live at the provider:
W_NoStopRefusedByRunningBgJob ==
    ~(AllowStop
      /\ witStopRefusedByRunningBgJob
      /\ (\/ (Scenario = "dedicated" /\ currSessionLife = 1
              /\ dedCompState[1] = "running" /\ dedAlloc[1] = 1
              /\ provState[1] = "live")
          \/ (Scenario = "shared" /\ boxState[1] = "running"
              /\ boxAlloc[1] = 1 /\ provState[1] = "live")))

\* Compute-Stop Witness 2: running compute stops cleanly (allocation 1 closed
\* and cleared), re-acquires fresh allocation 2, and succeeds on a post-reacquire call:
W_NoStoppedReacquiredAndCallSucceeded ==
    ~(AllowStop /\ MaxAllocs >= 2
      /\ witStoppedReacquiredAndCallSucceeded
      /\ 1 \in stoppedAllocs /\ provState[1] = "closed" /\ resCleanup[1] = "completed"
      /\ callRanAfterReacquire
      /\ (\/ (Scenario = "dedicated" /\ currSessionLife = 1
              /\ dedCompState[1] = "running" /\ dedAlloc[1] = 2 /\ provState[2] = "live")
          \/ (Scenario = "shared" /\ boxState[1] = "running" /\ wsHeld[1]
              /\ boxAlloc[1] = 2 /\ provState[2] = "live")))
\* Compute-Stop Witness 3 (ST-M2 + ST-M1): allocation 1 runs on profile rev 1,
\* stops cleanly, provider publishes compatible rev 2, re-acquire repins sandbox
\* to rev 2 on allocation 2, and post-reacquire call succeeds:
W_NoRepinAndControlReadReached ==
    ~(AllowStop /\ EnableRepinAndControlRead /\ MaxAllocs >= 2
      /\ 1 \in stoppedAllocs /\ allocPinnedRev[1] = 1
      /\ provProfileRev = 2 /\ provProfileOfferCompat
      /\ sbProfileRev = 2 /\ allocPinnedRev[2] = 2
      /\ callRanAfterReacquire
      /\ (\/ (Scenario = "dedicated" /\ currSessionLife = 1
              /\ dedCompState[1] = "running" /\ dedAlloc[1] = 2 /\ provState[2] = "live")
          \/ (Scenario = "shared" /\ boxState[1] = "running"
              /\ boxAlloc[1] = 2 /\ provState[2] = "live")))

\* Job 8 Part C Stopping-Wait Witness: call arrives during `stopping` on allocation 1,
\* waits for allocation 1 release, mints single replacement allocation 2 (`nextAlloc = 3`),
\* and executes on allocation 2:
W_NoStoppingWaitMintedNewAllocAndRan ==
    ~(AllowStop /\ EnableStoppingWait /\ MaxAllocs >= 2
      /\ waitCall.st = "ran_new" /\ waitCall.oldAlloc = 1 /\ waitCall.ranAlloc = 2
      /\ 1 \in stoppedAllocs /\ provState[1] = "closed" /\ resCleanup[1] = "completed"
      /\ nextAlloc = 3
      /\ (\/ (Scenario = "dedicated" /\ currSessionLife = 1
              /\ dedCompState[1] = "running" /\ dedAlloc[1] = 2 /\ provState[2] = "live")
          \/ (Scenario = "shared" /\ boxState[1] = "running"
              /\ boxAlloc[1] = 2 /\ provState[2] = "live")))

-----------------------------------------------------------------------------
(* 9. Start-folder promises, control and witnesses                         *)

\* A Windows session is never saved with, shows, or runs in Linux folders.
Inv_Start_WindowsNeverGetsLinuxFolders ==
    startRow.os = "windows" => /\ startRow.folder = "windows"
                               /\ startSeen.listed # "linux" /\ startSeen.ran # "linux"

\* An owner without a mapping gets no Windows session and no folder in one. A listing needs the mapping at that moment.
Inv_Start_RefusedOwnerNeverGetsFolder ==
    /\ startSeen.authorized
    /\ ~startEnv.everMapped => startRow.os # "windows" /\ startSeen.listed # "windows" /\ startSeen.ran # "windows"

\* The first saved sandbox and folder survive repeated creations, lost replies, default changes and a restore.
Inv_Start_SavedChoiceIsKept ==
    startRow.st # "none" => [os |-> startRow.os, folder |-> startRow.folder] = startRow.first

\* The pane and the first command name the same folder.
Inv_Start_FirstCommandMatchesList ==
    (startSeen.listed # "none" /\ startSeen.ran # "none") => startSeen.listed = startSeen.ran

Inv_Start_ClearedFolderStaysCleared ==
    startRow.cleared => startSeen.listed = "none"

\* With tool sandboxes off, a new session of mine never gets a sandbox. "off" is the flag in the step that made it.
Inv_Start_FlagOffNeverGetsSandbox ==
    startSeen.made.flag = "off" => startRow.os = "worker"

\* With tool sandboxes on, my default sandbox is never replaced by the Worker without a word. A sandbox that I ask for
\* never is, whatever the flag says: that request is refused instead.
Inv_Start_SandboxNeverBecomesWorker ==
    startRow.os = "worker" => startSeen.made = [flag |-> "off", explicit |-> FALSE]

W_NoStartFolderListedWithoutCompute ==
    ~(startRow.os = "windows" /\ startSeen.listed = "windows" /\ ~startSeen.compute /\ startSeen.ran = "none")

\* The default changed after the first preparation, and the second one was saved.
W_NoSecondPreparationSaved ==
    ~(startReq.prepares = 2 /\ startReq.pc = "idle" /\ startRow.st = "live" /\ startRow.os = "windows"
      /\ startEnv.defChanges > 0)

\* The caller asks again after a commit; the Windows folder stays although the default is Linux by then.
W_NoChangedDefaultThenRepeatedCreate ==
    ~(startEnv.defChanges > 0 /\ startReq.prepares = 0 /\ startSeen.repeated /\ startReq.pc = "idle"
      /\ startRow.st = "live" /\ startRow.os = "windows" /\ startEnv.def = "linux" /\ ~startReq.explicit)

\* The flag was on at the client's check and went off before the transaction, which refused the explicit sandbox.
W_NoFlagChangeDecidedByCommit ==
    ~(startReq.pc = "off" /\ startReq.explicit /\ startReq.flag /\ startReq.prep.os = "windows" /\ startRow.st = "none")

\* The flag is on, the transaction could not read it, and the request without a choice was refused. No session was made,
\* and the owner can ask again.
W_NoUnreadableFlagRefused ==
    ~(startReq.pc = "unreadable" /\ startEnv.flag /\ ~startReq.explicit /\ startRow.st = "none")
=============================================================================
