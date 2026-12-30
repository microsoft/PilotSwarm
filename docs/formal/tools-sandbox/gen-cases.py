#!/usr/bin/env python3
"""Generate cases.tsv, cases.json and tlc-templates.json for docs/formal/tools-sandbox."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import tlc_cases  # noqa: E402

LIFE_ORDER = [
    "Scenario", "MaxLifetimes", "MaxBoxes", "MaxMembers", "MaxAllocs",
    "AllowPurge", "AllowLoss", "AllowRetire", "AllowStop",
    "EnableRepinAndControlRead", "EnableStoppingWait", "EndedSession", "Fault", "TrackWitness",
]
LIFE_BASE_DED = dict(
    Scenario="dedicated", MaxLifetimes=2, MaxBoxes=1, MaxMembers=1, MaxAllocs=2,
    AllowPurge=True, AllowLoss=True, AllowRetire=False, AllowStop=False,
    EnableRepinAndControlRead=False, EnableStoppingWait=False, EndedSession=False, Fault="none", TrackWitness=False,
)
LIFE_BASE_SHR = dict(
    Scenario="shared", MaxLifetimes=1, MaxBoxes=2, MaxMembers=2, MaxAllocs=2,
    AllowPurge=True, AllowLoss=False, AllowRetire=False, AllowStop=False,
    EnableRepinAndControlRead=False, EnableStoppingWait=False, EndedSession=False, Fault="none", TrackWitness=False,
)
LIFE_INVS = [
    "TypeOK",
    "Inv_DeletedLifetimeNeverRunsOrAcquires",
    "Inv_NoUntrackedAllocation",
    "Inv_ConfirmedCleanupMeansPermanentClosure",
    "Inv_RestoredSessionIsolatedFromOldLifetime",
    "Inv_ActiveAllocationProtectedFromOldCleanup" if False else "Inv_ActiveAllocationProtectedFromStaleCleanup",
    "Inv_SharedDeleteWaitsForAllDetachments",
    "Inv_DeletedSandboxNeverJoined",
    "Inv_ConfirmedLossSingleReleaseNoReplacement",
    "Inv_WorkspaceHoldConsistentWithLifecycle",
    "Inv_DeletingAlwaysHasActiveCleanup",
    "Inv_NameNeverFreedWhileRetentionUnresolved",
]
LIFE_STOP_INVS = LIFE_INVS + [
    "Inv_Stop_P1_NeverTwoLiveAllocations",
    "Inv_Stop_P2_IdleStopNeverEndsWork",
    "Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun",
    "Inv_Stop_P4_DeleteOrRetireDuringStoppingSingleReleaseToDeleted",
    "Inv_Stop_P5_OldAllocationSignalsNeverAffectNewAllocation",
    "Inv_Stop_RepinOnlyOnNewCompatibleAllocation",
    "Inv_Stop_ControlReadNeitherWakesNorResetsIdle",
    "Inv_StopWait_NoCallRunsOnOldOrDoubleMints",
    "Inv_StopWait_ArrivingCallNeverFailsStoppingRace",
]


def tla(v):
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, (list, tuple)):
        return "{" + ", ".join(tla(x) for x in v) + "}"
    return json.dumps(v)


CASES = []


def add_life(cid, group, expected, invs, note, base, spec="Spec", props=None, deadlock=True, **over):
    consts = dict(base)
    consts.update(over)
    CASES.append((cid, "ToolsSandboxLifecycle", group, spec, expected, invs, list(props or []), deadlock, note, LIFE_ORDER, consts))


# ── A. ToolsSandboxLifecycle safety passes ───────────────────────────────────
add_life(
    "tsbx.life.dedicated-safe", "promise", "PASS", LIFE_INVS,
    "Dedicated sessions (2 lifetimes, 2 allocations, physical purge, compute loss -> delete, crashes, lost replies): "
    "Promises A, B, and D plus Review B1 hold across Races 1, 2, 6, and 7.",
    LIFE_BASE_DED, deadlock=True,
)
add_life(
    "tsbx.life.shared-members-safe", "promise", "PASS", LIFE_INVS,
    "Shared named sandbox (1 box, 2 members, 1 allocation, physical purge during detach, retain racing delete, crashes): "
    "Promises A, B, and D plus Finding 1 and Review M5 hold across Races 3, 4, 5, and 6.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=1, MaxMembers=2, MaxAllocs=1,
)
add_life(
    "tsbx.life.shared-name-reuse-safe", "promise", "PASS", LIFE_INVS,
    "Shared named sandboxes (2 boxes reusing 'build-box', 1 member per box, 2 allocations, purge, retain racing delete, retire): "
    "Name reservation until deleted, Finding 2, and Review M5 hold.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=2, MaxMembers=1, MaxAllocs=2, AllowRetire=True,
)
add_life(
    "tsbx.life.shared-loss-retire-safe", "promise", "PASS", LIFE_INVS,
    "Shared named sandbox (1 box, 2 members, confirmed loss -> delete/retire + transient outage): "
    "Race 7, Review B1, and retirement workspace preservation hold.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=1, AllowPurge=False, AllowLoss=True, AllowRetire=True,
)

# ── B. ToolsSandboxLifecycle deliberate fault & finding controls ─────────────
LIFE_FAULTS = [
    ("tsbx.fault.skip-precall-intent", LIFE_BASE_DED,
     dict(MaxLifetimes=1, MaxAllocs=1, AllowPurge=False, AllowLoss=False, Fault="skip-precall-intent"),
     "Inv_NoUntrackedAllocation",
     "Fault (Promise A/D): calling provider.acquire before persisting allocation_id leaves an untracked live allocation on delete."),
    ("tsbx.fault.unfenced-acquire-reply", LIFE_BASE_DED,
     dict(MaxLifetimes=1, MaxAllocs=1, AllowPurge=False, AllowLoss=False, Fault="unfenced-acquire-reply"),
     "Inv_DeletedLifetimeNeverRunsOrAcquires",
     "Fault (Promise A, Race 1): accepting a late acquire reply after delete reactivates a deleted lifetime."),
    ("tsbx.fault.cleanup-by-session-id", LIFE_BASE_DED,
     dict(AllowPurge=False, AllowLoss=False, Fault="cleanup-by-session-id"),
     "Inv_ActiveAllocationProtectedFromStaleCleanup",
     "Fault (Promise B/D, Race 2): releasing by session_id instead of pinned allocation_id closes the restored lifetime's allocation."),
    ("tsbx.fault.unseen-release-not-closed", LIFE_BASE_DED,
     dict(MaxLifetimes=1, MaxAllocs=1, AllowPurge=False, AllowLoss=False, Fault="unseen-release-not-closed"),
     "Inv_ConfirmedCleanupMeansPermanentClosure",
     "Fault (Promise A/D, Race 6): confirming release of an unseen allocation without permanently closing its ID lets a delayed create go live."),
    ("tsbx.fault.unserialized-join-delete", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, Fault="unserialized-join-delete"),
     "Inv_DeletedSandboxNeverJoined",
     "Fault (Promise D, Race 3): unlocked join precheck + insert attaches an active member to a deleting/deleted sandbox."),
    ("tsbx.fault.member-leave-releases-box", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=2, MaxAllocs=1, AllowPurge=False, Fault="member-leave-releases-shared-alloc"),
     "Inv_ActiveAllocationProtectedFromStaleCleanup",
     "Fault (Promise B/D, Race 4): detaching or deleting one shared member enqueues resource cleanup on the shared allocation."),
    ("tsbx.find.delete-ignores-purged-detach", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=True, Fault="delete-ignores-purged-detaching-cleanup"),
     "Inv_SharedDeleteWaitsForAllDetachments",
     "Finding 1 control (Race 5 + session purge): checking only session_sandbox_bindings lets deleteToolsSandbox proceed after physical session purge while session cleanup is still pending."),
    ("tsbx.find.delete-preparing-leaks-ws", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, Fault="delete-preparing-skips-workspace-release"),
     "Inv_WorkspaceHoldConsistentWithLifecycle",
     "Finding 2 control: deleting an interrupted preparing sandbox without workspace reconciliation leaks the retained checkout hold."),
    ("tsbx.find.b1-retire-reopens-deleted", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, AllowRetire=True, Fault="b1-retire-reopens-deleted"),
     "Inv_DeletingAlwaysHasActiveCleanup",
     "Review B1 control: retireToolsSandbox without a deleted-state guard regresses an already deleted sandbox back to deleting with zero pending cleanup rows."),
    ("tsbx.find.retire-during-deleting", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, AllowRetire=True, Fault="retire-during-deleting"),
     "Inv_WorkspaceHoldConsistentWithLifecycle",
     "Finding 5 control: retireToolsSandbox without a deleting-state guard marks an owner-deleting sandbox deleted+retired while workspace cleanup is still pending."),
    ("tsbx.find.m5-late-retain-leaks-hold", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, Fault="m5-late-retain-after-release"),
     "Inv_WorkspaceHoldConsistentWithLifecycle",
     "Review M5 control: delete runs while retainForSandbox is in flight; releaseSandbox confirms without permanent closure and late retain leaks the named hold."),
    ("tsbx.fault.repeat-releases-folders", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, Fault="repeat-releases-folders"),
     "Inv_WorkspaceHoldConsistentWithLifecycle",
     "Fault: the second answer to one create request releases the folders that the sandbox uses."),
    ("tsbx.fault.repeat-releases-kept-files", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, AllowRetire=True, Fault="repeat-releases-kept-files"),
     "Inv_WorkspaceHoldConsistentWithLifecycle",
     "Fault: the second answer comes after a Retire and releases the files that the administrator was told to stay."),
    ("tsbx.find.m5-abort-preparing-frees-name", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, Fault="m5-abort-preparing-frees-name-early"),
     "Inv_NameNeverFreedWhileRetentionUnresolved",
     "Review M5 control: aborting or retiring a preparing sandbox frees the display name while retainForSandbox is still unresolved in flight."),
    ("tsbx.fault.transport-outage-triggers-loss", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=2, MaxAllocs=1, AllowPurge=False, AllowLoss=True, Fault="transport-outage-triggers-loss"),
     "Inv_ConfirmedLossSingleReleaseNoReplacement",
     "Fault (Promise D, Race 7): treating retryable PROVIDER_UNAVAILABLE as confirmed ALLOCATION_LOST stops a living pod."),
    ("tsbx.fault.auto-replace-on-loss", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=2, MaxAllocs=2, AllowPurge=False, AllowLoss=True, Fault="auto-replace-on-loss"),
     "Inv_ConfirmedLossSingleReleaseNoReplacement",
     "Fault (Promise D, Race 7): auto-minting replacement allocation a8 on confirmed loss of a7 violates single-allocation no-replacement."),
    ("tsbx.fault.retire-deletes-workspace", LIFE_BASE_SHR,
     dict(MaxBoxes=1, MaxMembers=1, MaxAllocs=1, AllowPurge=False, AllowRetire=True, Fault="retire-deletes-workspace"),
     "Inv_WorkspaceHoldConsistentWithLifecycle",
     "Fault (Promise D): admin retireToolsSandbox enqueuing workspace release destroys retained files instead of preserving them."),
]
for cid, base, over, inv, note in LIFE_FAULTS:
    grp = "finding" if cid.startswith("tsbx.find.") else "fault"
    add_life(cid, grp, f"VIOLATION:{inv}", ["TypeOK", inv], note, base, deadlock=False, **over)

# ── C. ToolsSandboxLifecycle non-vacuity witnesses ───────────────────────────
add_life(
    "tsbx.wit.dedicated-delete-and-restore", "witness", "VIOLATION:W_NoDedicatedDeleteAndRestoreReached",
    ["TypeOK", "W_NoDedicatedDeleteAndRestoreReached"],
    "Witness (Races 1 & 2): dedicated delete during pending acquire rejects late reply, purges row, completes cleanup, and restores lifetime 2 to running.",
    LIFE_BASE_DED, deadlock=False, AllowLoss=False, TrackWitness=True,
)
add_life(
    "tsbx.wit.release-before-create-closed", "witness", "VIOLATION:W_NoReleaseBeforeCreateClosedReached",
    ["TypeOK", "W_NoReleaseBeforeCreateClosedReached"],
    "Witness (Race 6): delete arrives before provider sees acquire(a1), permanently closing allocation 1.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=1, AllowPurge=False, AllowLoss=False, TrackWitness=True,
)
add_life(
    "tsbx.wit.shared-detach-and-purge", "witness", "VIOLATION:W_NoSharedDetachAndPurgeReached",
    ["TypeOK", "W_NoSharedDetachAndPurgeReached"],
    "Witness (Races 3, 4, 5 + Finding 1): join/delete refusal, member leave during acquire, and purged detaching member blocking delete until session cleanup finishes.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=1, MaxMembers=2, MaxAllocs=1, TrackWitness=True,
)
add_life(
    "tsbx.wit.b1-loss-then-delete-completes", "witness", "VIOLATION:W_NoLossThenDeleteCompletesReached",
    ["TypeOK", "W_NoLossThenDeleteCompletesReached"],
    "Witness (Race 7 + Review B1): transient PROVIDER_UNAVAILABLE ignored, two members report confirmed ALLOCATION_LOST, the sandbox stops, and follow-on delete releases workspace hold to deleted.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=1, MaxMembers=2, MaxAllocs=2, AllowPurge=False, AllowLoss=True, TrackWitness=True,
)
add_life(
    "tsbx.wit.m5-preparing-race-and-retire", "witness", "VIOLATION:W_NoPreparingRaceAndRetireReached",
    ["TypeOK", "W_NoPreparingRaceAndRetireReached"],
    "Witness (Finding 2 + Review M5 + retire): box 1 has in-flight retain racing delete (permanently closed with zero hold leak), then name is reused on box 2 which is retired by admin preserving its workspace hold.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=2, MaxMembers=1, MaxAllocs=2, AllowPurge=False, AllowRetire=True, TrackWitness=True,
)

# ── J. Compute-Stop ("stop compute, keep the sandbox") ─────
add_life(
    "tsbx.stop.dedicated-safe", "promise", "PASS", LIFE_STOP_INVS + ["Inv_Stop_GoneLeavesNoOpenCall"],
    "Dedicated compute-stop (manual stop, 2-worker idle sweep, a lost pod whose sandbox stops, delete during stopping, re-acquire and a late report about the old pod): Promises 1-5 hold.",
    LIFE_BASE_DED, deadlock=True, MaxLifetimes=1, MaxAllocs=2, AllowPurge=True, AllowLoss=True, AllowStop=True,
)
add_life(
    "tsbx.stop.dedicated-resurrect-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Dedicated compute-stop across session deletion and resurrection (2 lifetimes, 2 allocations, purge/loss/stop racing restore): Promises 1-5 + Promise B hold.",
    LIFE_BASE_DED, deadlock=True, MaxLifetimes=2, MaxAllocs=2, AllowPurge=True, AllowLoss=False, AllowStop=True,
)
add_life(
    "tsbx.stop.shared-two-members-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Shared compute-stop with 2 members (manual stop, 2-worker idle sweep, member detach/rejoin during stopping/stopped, retire/delete during stopping, re-acquire): Promises 1-5 hold. Without the late removal of rows (AllowPurge); the case with it is shared-two-members-purge-safe.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=1, MaxMembers=2, MaxAllocs=2, AllowPurge=False, AllowLoss=False, AllowRetire=True, AllowStop=True,
)
add_life(
    "tsbx.stop.shared-two-members-purge-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Shared compute-stop with 2 members (manual stop, 2-worker idle sweep, member detach/rejoin during stopping/stopped, retire/delete during stopping, re-acquire): Promises 1-5 hold. About 50 minutes: run it once before a release.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=1, MaxMembers=2, MaxAllocs=2, AllowPurge=True, AllowLoss=False, AllowRetire=True, AllowStop=True,
)
add_life(
    "tsbx.stop.shared-loss-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Shared compute-stop, loss and re-acquire (1 box, 1 member, 2 allocations, purge/retire/delete during stopping, ALLOCATION_LOST -> stopping -> stopped -> re-acquire, a late report about the old pod is ignored): Promises 1-5 hold.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=1, MaxMembers=1, MaxAllocs=2, AllowPurge=True, AllowLoss=True, AllowRetire=True, AllowStop=True,
)
add_life(
    "tsbx.stop.liveness.lost-pod-leaves-stopped-sandbox", "promise", "PASS", LIFE_STOP_INVS,
    "A lost pod does not wait for a person: its sandbox stops by itself and keeps the session.",
    LIFE_BASE_DED, spec="LiveSpec", props=["Prop_Stop_LostPodLeavesStoppedSandbox"],
    deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=True, AllowStop=True,
)

# Failing controls & code-bug findings (Promises 1-5 + STOP-BUG-2):
add_life(
    "tsbx.stop.fault.acquire-during-stopping", "fault",
    "VIOLATION:Inv_Stop_P1_NeverTwoLiveAllocations",
    ["TypeOK", "Inv_Stop_P1_NeverTwoLiveAllocations"],
    "Promise 1 control: admitting a fresh acquire while compute_state = 'stopping' produces two live provider allocations for one sandbox.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowStop=True, Fault="stop-allows-acquire-during-stopping",
)
add_life(
    "tsbx.stop.fault.clears-alloc-before-release", "fault",
    "VIOLATION:Inv_Stop_P1_NeverTwoLiveAllocations",
    ["TypeOK", "Inv_Stop_P1_NeverTwoLiveAllocations"],
    "Promise 1 control: clearing allocation_id to stopped before provider release confirms allows a second live allocation.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowStop=True, Fault="stop-clears-alloc-before-release",
)
add_life(
    "tsbx.stop.fault.ignores-busy-job-or-lease", "fault",
    "VIOLATION:Inv_Stop_P2_IdleStopNeverEndsWork",
    ["TypeOK", "Inv_Stop_P2_IdleStopNeverEndsWork"],
    "Promise 2 control: stopping compute while a call or a process of it runs.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowStop=True, Fault="stop-ignores-busy-guard",
)
add_life(
    "tsbx.stop.fault.uses-skewed-worker-clock", "fault",
    "VIOLATION:Inv_Stop_P2_IdleStopNeverEndsWork",
    ["TypeOK", "Inv_Stop_P2_IdleStopNeverEndsWork"],
    "Promise 2 / hostile clock control: idle sweep evaluates worker wall clock instead of PostgreSQL now().",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowStop=True, Fault="stop-uses-skewed-worker-clock",
)
add_life(
    "tsbx.stop.fault.loss-starts-no-release", "fault",
    "LIVENESS:Prop_Stop_LostPodLeavesStoppedSandbox",
    ["TypeOK"],
    "Fault: the report of a loss stops the sandbox but orders no release, so it stops for ever.",
    LIFE_BASE_DED, spec="LiveSpec", props=["Prop_Stop_LostPodLeavesStoppedSandbox"],
    deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=True, AllowStop=True,
    Fault="loss-starts-no-release",
)
add_life(
    "tsbx.stop.find.bug2-join-during-stopping-refused", "finding",
    "VIOLATION:Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun",
    ["TypeOK", "Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun"],
    "STOP-BUG-2 finding (f0724afd5, fixed bd1635473): joinSharedSandboxInTx rejected compute_state = 'stopping' with non-retryable SANDBOX_DETACHED during join/child-spawn/restore.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=1, MaxMembers=2, MaxAllocs=2, AllowStop=True, Fault="stop-find-join-during-stopping-refused",
)
add_life(
    "tsbx.stop.fault.sandbox-keyed-closure-blocks-reacquire", "fault",
    "VIOLATION:Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun",
    ["TypeOK", "Inv_Stop_P3_StoppedSandboxCanAlwaysReacquireAndRun"],
    "Promise 3 control: release tombstones by sandboxId instead of allocationId, refusing re-acquisition of a stopped sandbox.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowStop=True, Fault="stop-sandbox-keyed-closure-blocks-reacquire",
)
add_life(
    "tsbx.stop.fault.delete-during-stopping-double-or-revert", "fault",
    "VIOLATION:Inv_Stop_P4_DeleteOrRetireDuringStoppingSingleReleaseToDeleted",
    ["TypeOK", "Inv_Stop_P4_DeleteOrRetireDuringStoppingSingleReleaseToDeleted"],
    "Promise 4 control: delete or retire during stopping enqueues a duplicate release or reverts deleting back to stopped when release confirms.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=1, MaxMembers=1, MaxAllocs=2, AllowRetire=True, AllowStop=True,
    Fault="stop-delete-during-stopping-double-or-revert",
)
add_life(
    "tsbx.stop.fault.late-old-loss-stops-sandbox", "fault",
    "VIOLATION:Inv_Stop_P5_OldAllocationSignalsNeverAffectNewAllocation",
    ["TypeOK", "Inv_Stop_P5_OldAllocationSignalsNeverAffectNewAllocation"],
    "Promise 5 control: a late ALLOCATION_LOST report for old allocation 1 stops the sandbox that has a new pod.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowLoss=True, AllowStop=True,
    Fault="stop-late-old-loss-stops-sandbox",
)

# Non-vacuity witnesses:
add_life(
    "tsbx.stop.wit.refused-by-running-bg-job", "witness",
    "VIOLATION:W_NoStopRefusedByRunningBgJob",
    ["TypeOK", "W_NoStopRefusedByRunningBgJob"],
    "Witness 1: running background job / live writer lease refuses compute-stop and keeps allocation 1 running and live.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowStop=True, TrackWitness=True,
)
add_life(
    "tsbx.stop.wit.stopped-reacquired-and-call-ok", "witness",
    "VIOLATION:W_NoStoppedReacquiredAndCallSucceeded",
    ["TypeOK", "W_NoStoppedReacquiredAndCallSucceeded"],
    "Witness 2 (Shared): sandbox stops compute cleanly (allocation 1 closed and cleared while workspace hold stays), re-acquires allocation 2, and succeeds on a post-reacquire call.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=1, MaxMembers=1, MaxAllocs=2, AllowStop=True, TrackWitness=True,
)

# ── L2. An ended session leaves nothing: its command ends, and its Dedicated pod stops ──
ENDED_LIFE = dict(MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=True, AllowStop=True, EndedSession=True)
add_life("tsbx.stop.ended-session-safe", "promise", "PASS", LIFE_STOP_INVS + ["Inv_Stop_GoneLeavesNoOpenCall"],
         "Ended Dedicated session: its pod stops although a call is open, and no person has to confirm anything.", LIFE_BASE_DED, **ENDED_LIFE)
add_life("tsbx.stop.liveness.ended-session-pod-goes", "liveness", "PASS", ["TypeOK"],
         "Ended Dedicated session with a command that never ends: its pod goes.", LIFE_BASE_DED, spec="LiveSpec", props=["Prop_Stop_EndedSessionPodGoes"], deadlock=False, **ENDED_LIFE)
add_life("tsbx.stop.fault.ended-keeps-busy-guard", "fault", "LIVENESS:Prop_Stop_EndedSessionPodGoes", ["TypeOK"],
         "Fault: an open call holds the pod of an ended session, so it stays for good.", LIFE_BASE_DED, spec="LiveSpec", props=["Prop_Stop_EndedSessionPodGoes"], deadlock=False,
         **dict(ENDED_LIFE, Fault="ended-keeps-busy-guard"))
add_life("tsbx.stop.fault.release-leaves-call-open", "fault", "VIOLATION:Inv_Stop_GoneLeavesNoOpenCall", ["TypeOK", "Inv_Stop_GoneLeavesNoOpenCall"],
         "Fault: the confirmed release forgets an open call, so it holds its folder for ever.", LIFE_BASE_DED, deadlock=False, **dict(ENDED_LIFE, Fault="release-leaves-call-open"))

# ── L2b. The end of a sandbox (ToolsSandboxOver, on top of ToolsSandboxLifecycle) ──
OVER_INVS = ["OverTypeOK", "Inv_EntryOnlyForTheEnd", "Inv_NoPodAfterTheEnd", "Inv_DiskStaysUntilTheEnd", "Inv_NoTurnIsLost", "Inv_NoTurnLosesItsPod", "Inv_DoneMeansDeleted"]
OVER_DED = dict(LIFE_BASE_DED, MaxLifetimes=1, AllowStop=True, OverFault="none")
OVER_SHR = dict(LIFE_BASE_SHR, MaxBoxes=1, MaxMembers=1, AllowPurge=False, AllowRetire=True, AllowStop=True, OverFault="none")


def add_over(cid, group, expected, note, base, invs=OVER_INVS, spec="OverSpec", props=("Prop_OneEntryForGood",), deadlock=False, **over):
    CASES.append((cid, "ToolsSandboxOver", group, spec, expected, list(invs), list(props), deadlock, note, LIFE_ORDER + ["OverFault"], dict(base, **over)))


add_over("tsbx.over.dedicated-safe", "promise", "PASS",
         "Dedicated: the provider hears of the end once the session can run no turn or is deleted, after its last pod is gone, and never at a stop.", OVER_DED, deadlock=True)
add_over("tsbx.over.dedicated-restored-safe", "promise", "PASS",
         "Dedicated: a session that comes back after its delete has a sandbox of its own, and the end of the old one does not touch it.", OVER_DED, MaxLifetimes=2, AllowPurge=False, AllowLoss=False)
add_over("tsbx.over.shared-safe", "promise", "PASS",
         "Shared: the end comes with the delete or the retire, and never with a member that leaves or a stop.", OVER_SHR, deadlock=True)
add_over("tsbx.over.liveness.end-comes", "liveness", "PASS",
         "Each entry gets done, however often a call fails, and a session that ended with a stopped sandbox gets one.", OVER_DED,
         invs=["OverTypeOK"], spec="OverLiveSpec", props=("Prop_TheEndComes",), AllowPurge=False, EndedSession=True)
for fault, base, expected, note in [
    ("entry-at-stop", OVER_DED, "VIOLATION:Inv_EntryOnlyForTheEnd", "a stop counts as the end, and the disk of a sleeping session goes."),
    ("entry-at-delete-request", OVER_SHR, "VIOLATION:Inv_NoPodAfterTheEnd", "the entry comes with the request to delete, while a pod still has the disk."),
    ("entry-after-folders", OVER_SHR, "VIOLATION:Inv_EntryOnlyForTheEnd", "the entry waits for the folders, and the disk stays when they cannot be released."),
    ("over-while-program-works", OVER_DED, "VIOLATION:Inv_NoTurnIsLost", "only the row of the session is asked, and the next turn finds its sandbox given back."),
    ("word-stops-the-pod", OVER_DED, "VIOLATION:Inv_NoTurnLosesItsPod", "a schedule wakes a completed session, the word running gets lost, and the pass takes the pod of the turn."),
    ("start-after-over", OVER_DED, "VIOLATION:Inv_NoPodAfterTheEnd", "a start does not look if the sandbox is over, and gets a half deleted disk."),
    ("second-entry-at-delete", OVER_DED, "VIOLATION:Prop_OneEntryForGood", "the delete of an ended session opens its entry again."),
    ("failed-call-is-done", OVER_DED, "VIOLATION:Inv_DoneMeansDeleted", "an error of the provider counts as done, and the disk stays for good."),
]:
    name = expected.split(":")[1]
    add_over(f"tsbx.over.fault.{fault}", "fault", expected, "Fault: " + note, base, invs=["OverTypeOK"] + ([name] if name.startswith("Inv_") else []),
             props=[] if name.startswith("Inv_") else [name], OverFault=fault)
add_over("tsbx.over.fault.hidden-end-stays", "fault", "LIVENESS:Prop_TheEndComes",
         "Fault: a program ends and the row says nothing, for example after an abort. The disk stays for good.", OVER_DED,
         invs=["OverTypeOK"], spec="OverLiveSpec", props=("Prop_TheEndComes",), AllowPurge=False, EndedSession=True, OverFault="hidden-end-stays")
add_over("tsbx.over.witness.end-then-delete", "witness", "VIOLATION:Wit_EndThenDelete",
         "Witness: a session with two starts ends, its provider hears it, and then the session is deleted.", OVER_DED, invs=["Wit_EndThenDelete"], props=())

STOP_SHR = dict(MaxBoxes=1, MaxMembers=2, MaxAllocs=1, AllowPurge=False, AllowLoss=False, AllowStop=True)
add_life("tsbx.stop.shared-person-stop-safe", "promise", "PASS", LIFE_STOP_INVS + ["Inv_Stop_GoneLeavesNoOpenCall"],
         "Shared sandbox: a person stops it while a call runs and a member leaves. The pod goes once, and its calls end with it.", LIFE_BASE_SHR, **STOP_SHR)
STOP_SHR_LIVE = dict(STOP_SHR, MaxMembers=1, MaxAllocs=1, spec="LiveSpec", props=["Prop_Stop_PodGoesWithoutItsMembers"], deadlock=False)
add_life("tsbx.stop.liveness.pod-goes-without-members", "liveness", "PASS", ["TypeOK"],
         "Shared sandbox with a member whose release never ends: the pod goes, after a stop and after the deletion of the sandbox.", LIFE_BASE_SHR, **STOP_SHR_LIVE)
add_life("tsbx.stop.fault.pod-waits-for-members", "fault", "LIVENESS:Prop_Stop_PodGoesWithoutItsMembers", ["TypeOK"],
         "Fault: the pod waits for the release of a member that hangs, so it stays for good.", LIFE_BASE_SHR, **dict(STOP_SHR_LIVE, Fault="pod-waits-for-members"))

# ── M. JOB 6: ST-M2 profile revision repin & ST-M1 control-role non-activity ─
add_life(
    "tsbx.stop.repin-and-control-read-ded-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Dedicated ST-M2 + ST-M1: new allocation repins to current profile revision iff capability offer is unchanged against stored snapshot, running allocation never repins, and control-role reads never wake stopped compute.",
    LIFE_BASE_DED, deadlock=True, MaxLifetimes=1, MaxAllocs=2, AllowPurge=True, AllowLoss=True,
    AllowStop=True, EnableRepinAndControlRead=True,
)
add_life(
    "tsbx.stop.repin-and-control-read-shr-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Shared ST-M2 + ST-M1: shared named sandbox repins to compatible profile revision on new allocation after stop/loss, refuses incompatible offer, never repins running compute, and ignores control-role reads on stopped compute.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=1, MaxMembers=1, MaxAllocs=2, AllowPurge=False, AllowLoss=True,
    AllowRetire=True, AllowStop=True, EnableRepinAndControlRead=True,
)
add_life(
    "tsbx.stop.liveness.control-read-poll-never-prevents-idle-stop", "promise", "PASS", LIFE_STOP_INVS,
    "ST-M1 / st-m5 temporal liveness: repeated control-role read polls (strong fairness) never refresh last_activity_at or prevent idle compute stop.",
    LIFE_BASE_DED, spec="LiveSpec", props=["Prop_Stop_ControlReadPollNeverPreventsIdleStop"],
    deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableRepinAndControlRead=True,
)
add_life(
    "tsbx.stop.fault.repin-running-allocation", "fault",
    "VIOLATION:Inv_Stop_RepinOnlyOnNewCompatibleAllocation",
    ["TypeOK", "Inv_Stop_RepinOnlyOnNewCompatibleAllocation"],
    "ST-M2 control: repinning tools_sandboxes.profile_revision while an allocation is already running.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableRepinAndControlRead=True, Fault="stop-repin-running-allocation",
)
add_life(
    "tsbx.stop.fault.repin-ignores-incompatible-offer", "fault",
    "VIOLATION:Inv_Stop_RepinOnlyOnNewCompatibleAllocation",
    ["TypeOK", "Inv_Stop_RepinOnlyOnNewCompatibleAllocation"],
    "ST-M2 control: repinning a stopped sandbox to a newer profile revision whose offered tools/mode/isolation changed.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableRepinAndControlRead=True, Fault="stop-repin-ignores-incompatible-offer",
)
add_life(
    "tsbx.stop.find.stm2-null-snapshot-before-first-mint", "finding",
    "VIOLATION:Inv_Stop_RepinOnlyOnNewCompatibleAllocation",
    ["TypeOK", "Inv_Stop_RepinOnlyOnNewCompatibleAllocation"],
    "ST-M2 RED finding at 1e94ed804/f27715c93 (cms.ts:2577,2626,3182,6211 & tools-sandbox-journal.ts:1850): omitting profile_snapshot on sandbox INSERT leaves pinnedSnapshot=null before first allocation, allowing an incompatible rev-2 rollout to repin without refusal.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableRepinAndControlRead=True, Fault="stm2-null-snapshot-before-first-mint",
)
add_life(
    "tsbx.stop.fault.control-read-wakes-stopped", "fault",
    "VIOLATION:Inv_Stop_ControlReadNeitherWakesNorResetsIdle",
    ["TypeOK", "Inv_Stop_ControlReadNeitherWakesNorResetsIdle"],
    "ST-M1 control: control-role read poll minting/starting compute on a stopped sandbox.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableRepinAndControlRead=True, Fault="stop-control-read-wakes-or-resets-idle",
)
add_life(
    "tsbx.stop.fault.control-read-resets-idle-liveness", "fault",
    "LIVENESS:Prop_Stop_ControlReadPollNeverPreventsIdleStop",
    ["TypeOK"],
    "ST-M1 / st-m5 liveness control: control-role read polls refreshing last_activity_at keep an idle sandbox running forever.",
    LIFE_BASE_DED, spec="LiveSpec", props=["Prop_Stop_ControlReadPollNeverPreventsIdleStop"],
    deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableRepinAndControlRead=True, Fault="stop-control-read-wakes-or-resets-idle",
)
add_life(
    "tsbx.stop.wit.repin-and-control-read-ok", "witness",
    "VIOLATION:W_NoRepinAndControlReadReached",
    ["TypeOK", "W_NoRepinAndControlReadReached"],
    "Witness (ST-M2 + ST-M1): allocation 1 runs on rev 1 -> stops despite control-role polls -> provider publishes compatible rev 2 -> re-acquire repins to rev 2 on allocation 2 -> call succeeds.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableRepinAndControlRead=True, TrackWitness=True,
)

# ── O. Job 8 Part C: Bounded `stopping` wait, no old-alloc run, no double mint ──
add_life(
    "tsbx.stop.stopping-wait-ded-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Dedicated stopping wait: call arriving during or racing stopping waits for release, mints single replacement allocation, never runs on old allocation, and never fails stopping race.",
    LIFE_BASE_DED, deadlock=True, MaxLifetimes=1, MaxAllocs=2, AllowPurge=True, AllowLoss=True,
    AllowStop=True, EnableStoppingWait=True,
)
add_life(
    "tsbx.stop.stopping-wait-shr-safe", "promise", "PASS", LIFE_STOP_INVS,
    "Shared 2-member stopping wait: concurrent members arriving during or racing stopping serialize on tools_sandboxes FOR UPDATE, mint one allocation, and never run on the old allocation.",
    LIFE_BASE_SHR, deadlock=True, MaxBoxes=1, MaxMembers=2, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowRetire=False, AllowStop=True, EnableStoppingWait=True,
)
add_life(
    "tsbx.stop.liveness.stopping-wait-mints-and-runs", "promise", "PASS", LIFE_STOP_INVS,
    "Dedicated stopping-wait liveness: call arriving during or racing stopping waits boundedly, mints fresh allocation 2 after release confirms, and runs on allocation 2.",
    LIFE_BASE_DED, spec="LiveSpec", props=["Prop_StopWait_WaitingCallMintsAndRunsOnNewAllocation"],
    deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableStoppingWait=True,
)
add_life(
    "tsbx.stop.liveness.stopping-wait-shared-mints-and-runs", "promise", "PASS", LIFE_STOP_INVS,
    "Shared stopping-wait liveness: member arriving during or racing stopping on a shared workspace-backed sandbox waits for release, mints replacement allocation 2, and executes on allocation 2.",
    LIFE_BASE_SHR, spec="LiveSpec", props=["Prop_StopWait_WaitingCallMintsAndRunsOnNewAllocation"],
    deadlock=False, MaxBoxes=1, MaxMembers=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableStoppingWait=True,
)
add_life(
    "tsbx.stop.fault.sw-runs-on-stopping-old-alloc", "fault",
    "VIOLATION:Inv_StopWait_NoCallRunsOnOldOrDoubleMints",
    ["TypeOK", "Inv_StopWait_NoCallRunsOnOldOrDoubleMints"],
    "Stopping-wait safety control: omitting STOP-BUG-3 fence on recordPendingAndReserve lets a warm handle execute on the stopping/stopped old allocation.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableStoppingWait=True, Fault="sw-runs-on-stopping-old-alloc",
)
add_life(
    "tsbx.stop.fault.sw-unserialized-wake-double-mints", "fault",
    "VIOLATION:Inv_Stop_P1_NeverTwoLiveAllocations",
    ["TypeOK", "Inv_Stop_P1_NeverTwoLiveAllocations", "Inv_StopWait_NoCallRunsOnOldOrDoubleMints"],
    "Stopping-wait safety control: concurrent callers waking after stopping->stopped without SELECT ... FOR UPDATE double-mint two live/creating allocations.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=1, MaxMembers=2, MaxAllocs=3, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableStoppingWait=True, Fault="sw-unserialized-wake-double-mints",
)
add_life(
    "tsbx.stop.find.sw-b1-warm-or-stopped-race-fails-busy", "finding",
    "VIOLATION:Inv_StopWait_ArrivingCallNeverFailsStoppingRace",
    ["TypeOK", "Inv_StopWait_ArrivingCallNeverFailsStoppingRace"],
    "Job 8 Part C SW-B1a/b RED finding at 6653e393d/98ed9fd3c (tools-sandbox-journal.ts:1986-1994, 2721-2746, 2847-2977): stop+cleanup finishing during attemptAcquire (reason:'stopped') or stop committing between _acquireChannel and recordPendingAndReserve fails immediately instead of entering the stopping wait.",
    LIFE_BASE_DED, deadlock=False, MaxLifetimes=1, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableStoppingWait=True, Fault="sw-b1-warm-or-stopped-race-fails-busy",
)
add_life(
    "tsbx.stop.wit.stopping-wait-minted-new-and-ran", "witness",
    "VIOLATION:W_NoStoppingWaitMintedNewAllocAndRan",
    ["TypeOK", "W_NoStoppingWaitMintedNewAllocAndRan"],
    "Stopping-wait witness (Shared 2-member): call arrives during stopping on allocation 1 -> waits for release -> mints single allocation 2 -> executes on allocation 2.",
    LIFE_BASE_SHR, deadlock=False, MaxBoxes=1, MaxMembers=2, MaxAllocs=2, AllowPurge=False, AllowLoss=False,
    AllowStop=True, EnableStoppingWait=True, TrackWitness=True,
)


def cleanup(kind, name, note, fault="none", violation=None, prop=None, witness=0, mixed=False, overlap=False):
    group = "witness" if witness else "fault" if fault != "none" else "promise"
    expected = "PASS"
    consts = dict(Fault=fault, Witness=witness)
    if kind == "Pass":
        consts["Mixed"] = mixed
        consts["Overlap"] = overlap
        invs = ["HolderOnlyCommits", "UniqueCommit", "LocalClaim", "MismatchReported", "Confirmed",
                "AuthorizedVisit", "AbortBeforeClaim"]
    else:
        invs = ["AtMostOneActive", "NoAgentControl", "AdminHold", "NoDowngrade", "StopKept", "VerifiedRepair",
                "PausePreserved", "CurrentLifetime"]
    if witness:
        violation = f"W{witness}"
    if violation:
        expected = f"VIOLATION:{violation}"
        invs = [violation]
    elif prop and fault != "none":
        expected = f"LIVENESS:{prop}"
    CASES.append((f"tsbx.cleanup.{kind.lower()}.{name}", f"ToolsSandboxCleanup{kind}", group,
                  "LiveSpec" if prop else "Spec", expected, ["TypeOK"] + invs,
                  [prop] if prop else [], True, note, list(consts), consts))


cleanup("Pass", "uniform", "A local visit on any uniform Worker can release every allocation.", prop="EventualCommit")
cleanup("Pass", "mixed", "A providerless visit is counted and claims nothing. No progress guarantee.", mixed=True)
cleanup("Pass", "overlap", "Two attempts run on the same Worker.", overlap=True,
        prop="EventualCommit")
cleanup("Driver", "safe", "Racing ensures, holds, failures and package changes.")
cleanup("Driver", "recover", "A healthy manager recovers despite lost notices.", prop="RunRecovers")
cleanup("Driver", "upgrade", "A marked older run retires and the current version starts.", prop="UpgradeCompletes")
cleanup("Driver", "hash-entry", "Recognizing the old run by the new YAML hash blocks retirement.",
        fault="hash-entry", prop="UpgradeCompletes")
cleanup("Driver", "no-manager", "Recovery cannot depend on the end notice alone.",
        fault="no-manager", prop="RunRecovers")
cleanup("Driver", "manager-only", "No Worker looks at the run by itself. Somebody stops the first turn of the manager, so nothing starts the run.",
        fault="manager-only", prop="RunRecovers")
cleanup("Driver", "manager-timer", "Somebody stops the first turn of the manager, or it fails. In the end the manager has its timer.",
        prop="ManagerGetsItsTimer")
cleanup("Driver", "stop-is-final", "A Stop of the first turn ends the first message, so the manager has no timer for good.",
        fault="stop-is-final", prop="ManagerGetsItsTimer")
cleanup("Driver", "no-redrive", "An undelivered admission can wait forever.",
        fault="no-redrive", prop="RunRecovers")
cleanup("Driver", "no-recover", "A dead controller blocks every successor.",
        fault="no-recover", prop="RunRecovers")
for n, note in enumerate([
    "An expired owner commits before takeover.", "A stale reply loses after takeover.",
    "A run fails, the manager restarts and another run finishes the stop.",
    "An admin hold lasts until restart, then a visit finishes the stop.",
    "Version two raises the floor, retires version one, starts and drains.", "A providerless visit reports zero claims.",
    "A missing controller needs another dispatch.", "Recovery closes a catalog-active dead controller.",
    "Worker 1 leaves, its activity exits and Worker 2 reclaims and completes.",
    "A pre-begin re-drive preserves pause.", "A dead controller remains paused after a terminal probe.",
    "An abort before claim leaves a due stop available.",
], 1):
    cleanup("Pass" if n in (1, 2, 6, 9, 12) else "Driver", f"w{n}", note, witness=n, mixed=n == 6)
for fault in ("unmarked-run", "unmarked-session", "test-mode", "old-lifetime", "wrong-visit",
              "not-pending", "expired", "paused", "stopping", "wrong-digest", "version-ahead"):
    cleanup("Pass", fault, f"Native entry admits a refused delivery: {fault}.", fault, "AuthorizedVisit")
for kind, fault, inv, note in [
    ("Driver", "unlocked", "AtMostOneActive", "Two callers bypass the active-run uniqueness guard."),
    ("Driver", "stale-hold", "AdminHold", "A stop commits between the preflight and admission."),
    ("Driver", "stale-floor", "NoDowngrade", "A floor raise commits between the preflight and admission."),
    ("Driver", "stale-lifetime", "CurrentLifetime", "A manager lifetime changes during ensure."),
    ("Driver", "repair-paused", "PausePreserved", "Recovery replaces a paused run with a dead controller."),
    ("Driver", "resume-redrive", "PausePreserved", "A re-drive resumes a pause before begin."),
    ("Driver", "agent-control", "NoAgentControl", "The manager can change a run."),
    ("Driver", "ignore-stop", "AdminHold", "Ensure undoes a person's stop."),
    ("Driver", "event-hold", "AdminHold", "Event pruning forgets a person's stop."),
    ("Driver", "unreadable", "VerifiedRepair", "A failed probe ends a healthy run."),
    ("Driver", "hash-change", "NoDowngrade", "An older Worker retires a newer run."),
    ("Driver", "forget-floor", "NoDowngrade", "An older Worker restarts a retired version."),
    ("Driver", "cascade", "StopKept", "An admin command drops the stop."),
    ("Pass", "shared-owner", "HolderOnlyCommits", "Two passes reuse the same worker ID."),
    ("Pass", "duplicate", "UniqueCommit", "An old confirmation repeats the catalog commit."),
    ("Pass", "ignore-provider", "LocalClaim", "A local pass claims a target it cannot serve."),
    ("Pass", "silent-mismatch", "MismatchReported", "The pass omits the providerless count."),
    ("Pass", "claim-after-abort", "AbortBeforeClaim", "A pass starts a claim after its budget expired."),
    ("Pass", "trust-timeout", "Confirmed", "A timeout completes an open resource."),
]:
    cleanup(kind, fault, note, fault, inv, mixed=fault in ("ignore-provider", "silent-mismatch"),
            overlap=fault == "shared-owner")


def fence(name, note, fault="none", check=None):
    group = "witness" if name.startswith("w") else "fault" if check else "promise"
    expected = f"VIOLATION:{check}" if check else "PASS"
    invs = [check] if check else ["OnlyCurrentManagerWrites", "OnlyCurrentSummary", "OnlyCurrentFloor"]
    CASES.append((f"tsbx.cleanup.fence.{name}", "ToolsSandboxCleanupDriver", group,
                  "FenceSpec", expected, ["FenceTypeOK"] + invs, [], True, note,
                  ["Fault", "Witness"], dict(Fault=fault, Witness=0)))


fence("safe", "Recheck manager, run and pending visit under lock at each write.")
for op in ("attach", "repair", "redrive"):
    fence(op, f"An old ensure can {op} for a replacement lifetime.", op, "OnlyCurrentManagerWrites")
for op in ("summary-run", "summary-visit", "floor-pause", "floor-stop", "floor-life"):
    fence(op, f"Missing commit fence: {op}.", op, "OnlyCurrentSummary" if op.startswith("summary") else "OnlyCurrentFloor")
fence("w13", "Refuse an old manager's repair of its successor's dead run.", check="W13")
fence("w14", "Reject a late pass write after run replacement.", check="W14")
fence("w15", "A current write succeeds.", check="W15")

for name, group, fault, expected, note in [
    ("safe", "promise", "none", "PASS", "Two ensures race for the next locked generation."),
    ("clock", "fault", "created-at", "LIVENESS:FreshSuccessor", "Wall-clock order replays the ended successor forever."),
    ("w16", "witness", "none", "VIOLATION:W16", "A third run dispatches after the clock moves backward."),
]:
    CASES.append((f"tsbx.cleanup.generation.{name}", "ToolsSandboxCleanupDriver", group,
                  "GenerationSpec", expected, ["GenerationTypeOK"] + (["W16"] if name == "w16" else []),
                  [] if name == "w16" else ["FreshSuccessor"], True, note,
                  ["Fault", "Witness"], dict(Fault=fault, Witness=0)))


for mode, check, note in [
    ("fixed", None, "Stop waits for the pending cancel write before closing the catalog."),
    ("untracked", "CancelIsTold", "Closing the catalog loses an outstanding cancel mark."),
    ("timeout", "CancelIsTold", "A bounded wait cannot guarantee persistence after its deadline."),
    ("failure", "CancelIsTold", "A rejected cancel write does not persist intent."),
    ("early-read", "CancelIsTold", "An overlapping Worker reads the pending row before the mark commits."),
    ("drained", "W_NoDrainedCancellation", "The pending mark commits during drain, and the agent reads that the call was cancelled."),
    ("ordinary", "W_NoOrdinaryClose", "A call that nobody cancelled and that did not start is closed as failed."),
]:
    group = "promise" if not check else "witness" if check.startswith("W_") else "fault"
    CASES.append((f"tsbx.cancel-drain.{mode}", "ToolsSandboxCancelDrain", group, "Spec",
                  f"VIOLATION:{check}" if check else "PASS", ["TypeOK", check or "CancelIsTold"],
                  [], True, note, ["Mode"], dict(Mode="fixed" if group == "witness" else mode)))


for spec, safety, cases in [
    ("HoldSpec", ["ReplayKeepsSecond"], [
        ("by-identity", None, "Ambiguous callbacks keep the current receipt."),
        ("fifo", "ReplayKeepsSecond", "Two callbacks for the first acquisition consume two same-turn holds."),
        ("twice", "W_NoDuplicateCallback", "A replay does not consume the second acquisition."),
        ("terminal-hold", "W_NoFinalCallback", "After two callbacks a terminal notification ends the current lease."),
    ]),
    ("WindowSpec", ["NoGrantOnReplay"], [
        ("retirement", None, "An accepted epoch cannot be admitted again."),
        ("last32", "NoGrantOnReplay", "Grant 33 evicts the first attach ID."),
        ("day", "NoGrantOnReplay", "A delayed replay after the mark expires is admitted."),
        ("restart", "NoGrantOnReplay", "A restart forgets the highest accepted epoch."),
        ("long", "W_NoLongReplay", "The first POST is refused after 40 same-turn releases, a day and a restart."),
    ]),
    ("ReceiptSpec", ["SecondStillHeld", "ReplayDoesNotMint", "NoRevival", "NoReceiptRollback"], [
        ("receipt", None, "A later same-turn acquisition survives replay, clock skew and stale release."),
        ("worker-turn", "SecondStillHeld", "Worker and turn select the second attachment for the first release."),
        ("clock-skew", "SecondStillHeld", "A fast first worker's old request displaces the later grant."),
        ("clock-tie", "SecondStillHeld", "Equal worker timestamps permit an old POST to replace the newer lease."),
        ("stale-delete", "SecondStillHeld", "A repeated DELETE ignores the exact receipt."),
        ("reissue", "ReplayDoesNotMint", "A repeated POST rotates the active receipt."),
        ("forget", "NoRevival", "A replay after release revives an ended acquisition."),
        ("late-reply", "NoReceiptRollback", "A delayed response overwrites a newer local receipt."),
        ("double", "W_NoSameTurnDetach", "The same worker takes the same turn twice; two old releases leave the second live."),
        ("skew", "W_NoSkew", "Server order survives skewed worker clocks."),
        ("equal", "W_NoTie", "Server order survives equal timestamps."),
        ("lost-reply", "W_NoReplay", "A lost answer and refused replay keep the original lease."),
        ("retired", "W_NoEndedReplay", "A replay after the successor ends restores nothing."),
    ]),
    ("MoveSpec", ["MoveTracked", "CorrectIdentity", "UndoSafe"], [
        ("write-ahead", None, "A restart after a rename finds the intent; only a proven move can complete."),
        ("no-intent", "MoveTracked", "An unlogged rename cannot be recovered after restart."),
        ("trust-name", "CorrectIdentity", "The destination no longer identifies the recorded folder."),
        ("installed", "W_NoInstallRecovery", "A restart after install finds the recorded checkout."),
        ("removed", "W_NoRemovalRecovery", "A restart after removal rename can finish."),
        ("undo", "W_NoPlaceholderUndo", "A placeholder alone can be undone."),
        ("refuse", "W_NoRefusal", "An unknown folder requires intervention, not a receipt."),
    ]),
    ("LeaseSpec", ["NewTurnKeepsLease", "NewTurnKeepsHandle"], [
        ("by-turn", None, "An older turn cannot release a newer attachment."),
        ("latest-cache", "NewTurnKeepsLease", "An old turn picks up the second turn's lease from the provider cache."),
        ("worker-terminal", "NewTurnKeepsLease", "A worker incorrectly ends a live session's lease without a lease ID."),
        ("ended", "W_NoTerminal", "The trusted host can end a terminal session's lease."),
        ("skipped", "W_NoSkippedRelease", "A delayed older release keeps the second turn's token and cache entry."),
        ("late", "W_NoLateDelete", "The first token can arrive for deletion after the second attach."),
    ]),
    ("Spec", ["PreparingOnly", "LiveRefsOnly", "MountProtected", "SameReceipt"], [
        ("safe", None, "Queued requests act on the current reservation, generation and lease."),
        ("preflight", "PreparingOnly", "A queued reconcile acts on a newly retained checkout without a reference."),
        ("stale-record", "LiveRefsOnly", "A delayed describe issues references after closure."),
        ("generation", "LiveRefsOnly", "A reference from a different generation is accepted."),
        ("worker", "MountProtected", "The wrong worker releases an active mount."),
        ("instance", "MountProtected", "An old detach releases a newer mount on the same worker."),
        ("active-mount", "MountProtected", "A release ends a hold while the checkout is mounted."),
        ("replay", "SameReceipt", "A queued release loses the first release's preservation receipt."),
        ("queued", "W_NoQueuedRefusal", "Retain wins while reconcile waits and the new hold survives."),
        ("remount", "W_NoSecondMount", "A live generation can issue references and a second lease."),
        ("preserved", "W_NoPreservedReplay", "A second release reports preserved work."),
    ]),
    ("RemovalSpec", ["OwnedEntryOnly", "FailedCloneKept", "UnpublishedKept", "PartialTracked", "NoOrphanedReceipt"], [
        ("removal", None, "Only verified work can be removed, with recovery information after interruption."),
        ("clone-cleanup", "FailedCloneKept", "A failed clone triggers physical removal."),
        ("branch-count", "UnpublishedKept", "A clean branch count is accepted without proof of publication."),
        ("late-check", "OwnedEntryOnly", "An entry changes between inspection and custody."),
        ("by-name", "OwnedEntryOnly", "Removal follows a replacement after taking custody."),
        ("late-journal", "PartialTracked", "A crash interrupts removal before a durable record exists."),
        ("rename-first", "NoOrphanedReceipt", "A crash after rename but before persist lets a retry report closure while the folder remains."),
        ("staging", "W_NoStagingCleanup", "A reconcile can remove verified private staging."),
        ("tracked", "W_NoCustodyRecovery", "A crash after rename leaves a recovery record before contents are removed."),
        ("recovery", "W_NoRecovery", "Partial removal survives a restart as recovery work."),
        ("discard", "W_NoDiscard", "Explicit discard can remove a verified preserved entry."),
        ("published", "W_NoCleanRelease", "A clean and published checkout can be removed."),
        ("unknown", "W_NoKeep", "A retained checkout with uncertain publication is preserved."),
    ]),
]:
    for name, check, note in cases:
        group = "promise" if not check else "witness" if check.startswith("W_") else "fault"
        type_ok = spec.removesuffix("Spec") + "TypeOK"
        CASES.append((f"tsbx.named.{name}", "ToolsSandboxNamedCheckout", group, spec,
                      f"VIOLATION:{check}" if check else "PASS", [type_ok] + ([check] if check else safety),
                      [], True, note, ["Fault"], dict(Fault=name if group == "fault" else "none")))


# ── Windows commit path of writeManagedFileAtomicNoFollow (ToolsSandboxWriterCommitWindows) ──
# Rounds 2-4 (reviews gpt-tla-model-to-code-1 and -2-writer). Cases run on CodeVersion "proposed" (r4: 866759d5a,
# no case rollback by name) unless their name starts with r3. (2f5961a3e), r2. (1ad2a8b0d), final. (2e16ee000),
# fixed. (1a41b51aa), prefix. (f0e8d9cf0) or followup. (the M18 link-count follow-up on r3, not released).
WCW_ORDER = ["Mode", "CodeVersion", "LinkSupported", "LinkReplayEexist", "AllowFenceResidual",
             "AllowUnlinkResidual", "StaleReads", "AllowTmpReplace", "LargeFileIds", "MaxForeign", "Fault"]
WCW_BASE = dict(Mode="windows", CodeVersion="proposed", LinkSupported=True, LinkReplayEexist=True,
                AllowFenceResidual=True, AllowUnlinkResidual=True, StaleReads=True, AllowTmpReplace=False,
                LargeFileIds=True, MaxForeign=2, Fault="none")
WCW_INVS = [
    "TypeOK",
    "Inv_W1_ReportedWriteWasWritten",
    "Inv_W2_RefusedWriteLeavesNoContent",
    "Inv_W3_NoClobberOfConcurrentCreate",
    "Inv_W4_NoCommitAfterLeaseLossBeyondStall",
    "Inv_W5_NeverRemovesForeignFile",
    "Inv_W6_TempLeftOnlyAfterCrashOrFailure",
    "Inv_L1_LinuxCallsAsCc094c7",
]
# Versions that still roll back by name keep the windowed W5x.
OLD_INVS = [("Inv_W5x_RollbackRemovesForeignOnlyInWindow" if i == "Inv_W5_NeverRemovesForeignFile" else i) for i in WCW_INVS]


def wcw(name, group, expected, invs, note, **over):
    consts = dict(WCW_BASE)
    consts.update(over)
    CASES.append((f"tsbx.wcw.{name}", "ToolsSandboxWriterCommitWindows", group, "Spec", expected,
                  invs, [], True, note, WCW_ORDER, consts))


def wcw_but(*drop):
    return [i for i in WCW_INVS if i not in drop]


HOSTILE = ("another writer (two actions: create, replace, symlink, mkdir, delete, rename aside and back, case "
           "variant), file ids at 2^53, lease loss to "
           "uncertain or to another holder, late lease-list replies, stale lstat views, crashes, failed calls, "
           "lost and replayed replies")

# Release guarantees: the proposed fix.
wcw("proposed.windows-safe", "promise", "PASS", WCW_INVS,
    f"Proposed fix, Windows: every promise holds against {HOSTILE}.")
wcw("proposed.windows-safe-wide", "promise", "PASS", WCW_INVS,
    "As proposed.windows-safe with four actions of another writer.", MaxForeign=4)
wcw("proposed.link-unsupported", "promise", "PASS", WCW_INVS,
    "Proposed fix on a share without hard links (EOPNOTSUPP/ENOTSUP/ENOSYS, or EEXIST when occupied): every promise holds.",
    LinkSupported=False)
wcw("proposed.linux-safe", "promise", "PASS", wcw_but("Inv_W3_NoClobberOfConcurrentCreate"),
    "Proposed fix, Linux: W1, W2, W4, W5, W6 hold and the save makes only the calls of cc094c7 (no fstat).",
    Mode="linux")
wcw("proposed.linux-rename-clobbers", "fault", "VIOLATION:Inv_W3_NoClobberOfConcurrentCreate",
    ["TypeOK", "Inv_W3_NoClobberOfConcurrentCreate"],
    "Old-code control: rename replaces a file created after the first check found none (the reason for link on Windows).",
    Mode="linux")
wcw("proposed.check.precommit-lstat-redundant", "promise", "PASS", WCW_INVS,
    "Without the Windows pre-commit symlink lstat every promise still holds: link answers EEXIST and rename replaces "
    "the symlink entry without following it.", Fault="no-precommit-lstat")
wcw("proposed.find.existing-file-last-writer-wins", "finding", "VIOLATION:Inv_W3s_NoClobberEvenOfExistingFile",
    ["TypeOK", "Inv_W3s_NoClobberEvenOfExistingFile"],
    "Scope: when the first check found a file, rename replaces whatever entry has the name at commit, "
    "including a file another writer put there after the check (last writer wins).")
wcw("proposed.exc.tmp-name-replaced", "finding", "VIOLATION:Inv_W1_ReportedWriteWasWritten",
    ["TypeOK", "Inv_W1_ReportedWriteWasWritten"],
    "Documented exception (M03): another process replaces this save's temp name before the commit; the commit "
    "installs that process's file and the save reports it written.", AllowTmpReplace=True)
wcw("proposed.exc.tmp-name-replaced.others", "finding", "PASS", wcw_but("Inv_W1_ReportedWriteWasWritten"),
    "Exception isolation: with the temp name replaced every other promise holds.", AllowTmpReplace=True)
for fault, inv, note in [
    ("eexist-reports-committed", "Inv_W1_ReportedWriteWasWritten", "EEXIST is reported as a written file."),
    ("rollback-skips-unlink", "Inv_W2_RefusedWriteLeavesNoContent",
     "The post-commit case rollback reports a refusal without removing the file."),
    ("rename-on-eexist", "Inv_W3_NoClobberOfConcurrentCreate",
     "The commit renames over an entry that link would refuse with EEXIST."),
    ("no-fence", "Inv_W4_NoCommitAfterLeaseLossBeyondStall", "The commit skips the lease fence."),
    ("fence-any-active", "Inv_W4_NoCommitAfterLeaseLossBeyondStall",
     "The fence accepts any active row, without matching holderId, callId and attempt."),
    ("rollback-by-name", "Inv_W5x_RollbackRemovesForeignOnlyInWindow",
     "The rollback unlinks by name without the (dev, ino) identity check."),
    ("eexist-keeps-tmp", "Inv_W6_TempLeftOnlyAfterCrashOrFailure", "EEXIST returns without unlinking the temp file."),
    ("alias-eexist", "Inv_W1_ReportedWriteWasWritten",
     "The EEXIST identity check compares ids that alias (JavaScript numbers at 2^53): a foreign file looks like ours."),
    ("alias-rollback", "Inv_W5x_RollbackRemovesForeignOnlyInWindow",
     "At r3 (r4 has no rollback): the rollback identity check compares ids that alias; a foreign replacement looks "
     "like ours and is removed."),
]:
    ver = dict(CodeVersion="r3") if fault == "alias-rollback" else {}
    base = OLD_INVS if ver else WCW_INVS
    inv = "Inv_W5_NeverRemovesForeignFile" if fault == "rollback-by-name" else inv
    wcw(f"fault.{fault}", "fault", f"VIOLATION:{inv}", ["TypeOK", inv], note, Fault=fault, **ver)
    wcw(f"fault.{fault}.others", "fault", "PASS", [i for i in base if i != inv],
        f"Control isolation: {note} Every other promise still holds.", Fault=fault, **ver)

# Findings on the reviewed fold-in code 2e16ee000 (CodeVersion final).
for name, inv, note, over in [
    ("m02-rollback-unlink-reply-lost", "Inv_W1_ReportedWriteWasWritten",
     "M02: a case variant appears after link; the rollback unlink removes this save's file and the reply is lost "
     "(error or ENOENT on replay); the catch leaves removedOwn false and the save reports writeCommitted: true.",
     dict(StaleReads=False)),
    ("m03-stale-negative-after-replay", "Inv_W2_RefusedWriteLeavesNoContent",
     "M03: link succeeds with its reply lost and replays as EEXIST; lstat returns the cached absence (or a cached "
     "foreign entry); the save is refused (writeCommitted: false) while its own file is in place.",
     dict(StaleReads=True)),
    ("m03-stale-positive-rollback", "Inv_W5x_RollbackRemovesForeignOnlyInWindow",
     "M03: after link another writer replaces the file and adds a case variant; the rollback lstat returns the "
     "cached identity of this save's file and the unlink removes the other writer's file, outside the "
     "check-to-unlink window.", dict(StaleReads=True)),
    ("m03-fence-window", "Inv_W4_NoCommitAfterLeaseLossBeyondStall",
     "M03: on Windows the pre-commit lstat runs after the lease read; a lease lost before that lstat still "
     "commits, a wider window than ToolsSandboxSaveLock accepts.", dict(StaleReads=False)),
    ("m04-linux-fstat", "Inv_L1_LinuxCallsAsCc094c7",
     "M04: on Linux fstatSync(tmpFd) runs after fsync; cc094c7 did not make that call, and its failure skips "
     "the rename and leaves the temp file.", dict(Mode="linux")),
]:
    wcw(f"final.find.{name}", "finding", f"VIOLATION:{inv}", ["TypeOK", inv], note,
        CodeVersion="final", LargeFileIds=False, **over)
for name, inv, note in [
    ("m03-stale-negative-after-replay", "Inv_W2_RefusedWriteLeavesNoContent",
     "Control: without stale reads W2 holds at 2e16ee000 (staleness is the cause)."),
    ("m03-stale-positive-rollback", "Inv_W5x_RollbackRemovesForeignOnlyInWindow",
     "Control: without stale reads W5 holds at 2e16ee000 (staleness is the cause)."),
]:
    wcw(f"final.find.{name}.control", "finding", "PASS", ["TypeOK", inv], note, CodeVersion="final", StaleReads=False,
        LargeFileIds=False)
wcw("final.find.others", "finding", "PASS",
    ["TypeOK", "Inv_W2_RefusedWriteLeavesNoContent", "Inv_W3_NoClobberOfConcurrentCreate",
     "Inv_W5x_RollbackRemovesForeignOnlyInWindow", "Inv_W6_TempLeftOnlyAfterCrashOrFailure",
     "Inv_L1_LinuxCallsAsCc094c7"],
    "Finding isolation at 2e16ee000, Windows, fresh reads: W2, W3, W5, W6 and L1 hold; only W1 (M02) and W4 (M03) fail.",
    CodeVersion="final", StaleReads=False, LargeFileIds=False)
wcw("final.find.linux-others", "finding", "PASS", wcw_but("Inv_W3_NoClobberOfConcurrentCreate", "Inv_L1_LinuxCallsAsCc094c7"),
    "Finding isolation at 2e16ee000, Linux: W1, W2, W4, W5, W6 hold; only L1 (M04) fails.",
    CodeVersion="final", Mode="linux", LargeFileIds=False)

# Earlier findings, kept as controls (fresh reads; W1 and W4 fail at every version before the proposed fix).
HIST = ["TypeOK", "Inv_W2_RefusedWriteLeavesNoContent", "Inv_W3_NoClobberOfConcurrentCreate",
        "Inv_W5x_RollbackRemovesForeignOnlyInWindow", "Inv_W6_TempLeftOnlyAfterCrashOrFailure"]
for name, version, inv, note, over in [
    ("prefix.link-unsupported-fallback-clobbers", "pre-fix", "Inv_W3_NoClobberOfConcurrentCreate",
     "f0e8d9cf0 (formal-finding-6): a share that answers EOPNOTSUPP/ENOTSUP/ENOSYS to link() falls back to rename, "
     "which replaces a file created after the first check.", dict(LinkSupported=False, LinkReplayEexist=False)),
    ("prefix.link-replay-eexist-refuses-own-file", "pre-fix", "Inv_W2_RefusedWriteLeavesNoContent",
     "f0e8d9cf0 (formal-finding-7): a link whose reply is lost and that surfaces as EEXIST is reported as refused "
     "(writeCommitted false) while this save's file is under the destination name.", dict(LinkReplayEexist=True)),
    ("fixed.find.eexist-lstat-error-refuses-own-file", "fixed", "Inv_W2_RefusedWriteLeavesNoContent",
     "1a41b51aa (formal-finding-8): link succeeds, its replayed reply is EEXIST, lstat(dest) fails with an error "
     "other than ENOENT, the catch treats the file as foreign, and the save is refused while its own file is in place.",
     {}),
]:
    wcw(name, "finding", f"VIOLATION:{inv}", ["TypeOK", inv], note, CodeVersion=version, StaleReads=False,
        LargeFileIds=False, **over)
    wcw(f"{name}.others", "finding", "PASS", [i for i in HIST if i != inv],
        f"Finding isolation (fresh reads; W1 and W4 are M02 and M03 at this version too): {note}",
        CodeVersion=version, StaleReads=False, LargeFileIds=False, **over)

# Round 3 (M17, M18).
for name, inv, note in [
    ("m17-alias-eexist", "Inv_W1_ReportedWriteWasWritten",
     "M17 at 1ad2a8b0d: a real EEXIST on another writer's file whose id differs from ours only above 2^53; the "
     "number comparison takes it as our own link and the save reports it written."),
    ("m17-alias-rollback", "Inv_W5x_RollbackRemovesForeignOnlyInWindow",
     "M17 at 1ad2a8b0d: another writer replaces our file before the rollback's open; ids alias; the rollback "
     "removes the replacement."),
]:
    wcw(f"r2.find.{name}", "finding", f"VIOLATION:{inv}", ["TypeOK", inv], note, CodeVersion="r2", StaleReads=False)
wcw("r2.find.m17.control", "finding", "PASS", OLD_INVS,
    "Control: 1ad2a8b0d with file ids below 2^53 keeps every promise (number ids are the cause).",
    CodeVersion="r2", LargeFileIds=False)
wcw("proposed.find.m18-refused-then-restored", "finding", "VIOLATION:Inv_W2a_RefusedWriteLeavesNoContentEver",
    ["TypeOK", "Inv_W2a_RefusedWriteLeavesNoContentEver"],
    "M18, documented residual of the release contract: our link replays as EEXIST, another writer renames it "
    "aside, both identity reads find nothing, and the save returns a refusal; after the return the writer "
    "renames our file back, so it is under the name after the refusal. W2 (narrowed to the final fresh check) holds.")
wcw("r3.find.m18-rollback-refused-then-restored", "finding", "VIOLATION:Inv_W2a_RollbackRefusalLeavesNoContentEver",
    ["TypeOK", "Inv_W2a_RollbackRefusalLeavesNoContentEver"],
    "M18, rollback variant (three actions of another writer): after the rollback's open, the writer renames our "
    "file aside and creates its own; the rollback's unlink removes that file (inside W5's window); the save "
    "returns a refusal; after the return the writer renames our file back. W2 (its unlink freed the name) holds; W2a fails. The "
    "link-count follow-up does not cover this path. r4 has no rollback, so the path is gone.", MaxForeign=3,
    CodeVersion="r3")
wcw("r3.find.replaced-after-rollback-open", "finding", "VIOLATION:Inv_W5_NeverRemovesForeignFile",
    ["TypeOK", "Inv_W5_NeverRemovesForeignFile"],
    "Silent data loss at 2f5961a3e (GPT final pass): a new file's post-create case check fails; the rollback's "
    "fresh open reaches our file; another writer atomically replaces the name with its only copy; fstat still sees "
    "our inode; the unlink by name deletes the other writer's file; the save returns writeCommitted false.",
    CodeVersion="r3")
wcw("proposed.check.replaced-after-open", "promise", "PASS", WCW_INVS,
    "r4 with three actions of another writer (case variant, replacement after any read, rename aside and back): "
    "no file of another writer is ever removed.", MaxForeign=3)
wcw("followup.windows-safe", "promise", "PASS", OLD_INVS + ["Inv_W2a_RefusedWriteLeavesNoContentEver"],
    "M18 follow-up (not released), two actions of "
    "another writer: with the temp link-count check every promise holds, including W2a.", CodeVersion="followup")

# Non-vacuity witnesses (proposed fix unless noted).
for name, canary, note, over in [
    ("concurrent-create-refused", "W_ConcurrentCreateRefused",
     "Another writer's file is under the name when link runs; link answers a real EEXIST; the save is refused, "
     "the temp file removed, and that file is still there at return.", {}),
    ("crash-between-link-and-unlink", "W_CrashBetweenLinkAndUnlink",
     "The writer crashes after link and before unlink; the file and the temp file both remain.", {}),
    ("stalled-commit-after-lease-loss", "W_StalledCommitAfterLeaseLoss",
     "The lease is lost after the final lease read; link commits (the accepted residual).", {}),
    ("rollback-removed-own-file", "W_RollbackRemovedOwnFile",
     "A case variant appears after link; the rollback removes this save's own file and refuses.", dict(CodeVersion="r3")),
    ("unlink-residual-reached", "W_UnlinkResidualReached",
     "Another writer replaces the file between the rollback identity check and the unlink.", dict(CodeVersion="r3")),
    ("own-link-recovered-after-eexist", "W_OwnLinkRecoveredAfterEexist",
     "A link succeeds, its replayed reply is EEXIST, the fresh identity check finds this save's file and reports it written.", {}),
    ("unsupported-link-refused-concurrent-create", "W_UnsupportedLinkRefusedConcurrentCreate",
     "No hard links: another writer's file is under the name when link runs; link answers EOPNOTSUPP; the save is "
     "refused and that file is still there at return.", dict(LinkSupported=False)),
    ("rollback-reply-lost-unknown", "W_RollbackReplyLostUnknown",
     "M02 fix (r3): the rollback unlink removes this save's file and loses the reply; the save returns an unknown outcome.",
     dict(CodeVersion="r3")),
    ("stale-read-then-written", "W_StaleReadThenWritten",
     "A read returns a stale view and the save still completes as written.", {}),
    ("other-holder-refused", "W_OtherHolderRefused",
     "The lease row goes to another holder before the fence read; the fence refuses WORKSPACE_BUSY.", {}),
    ("replaced-after-rollback-open", "W_ReplacedAfterRollbackOpen",
     "M03: another writer replaces the name after the rollback's open; the descriptor names our file; the unlink "
     "removes the replacement (r3; inside W5x's window; silent data loss, removed in r4).", dict(CodeVersion="r3")),
    ("case-ambiguous-kept", "W_CaseAmbiguousKept",
     "r4: a case variant appears after link; the new file is kept and reported written, case-ambiguous.", {}),
    ("unsupported-held", "W_UnsupportedHeld",
     "M19: an unsupported link is a definite non-commit (writeCommitted false) that the person reads as an unknown outcome.",
     dict(LinkSupported=False)),
    ("followup.parked-link-unknown", "W_ParkedLinkUnknown",
     "M18 follow-up: our replayed link is parked by another writer when the link-count read answers; the count "
     "shows the second name; the outcome is unknown.",
     dict(CodeVersion="followup")),
]:
    wcw(f"wit.{name}", "witness", f"VIOLATION:{canary}", ["TypeOK", canary], note, **over)

# ── R. Provider-Owned Catalog Discovery (ToolsSandboxCatalogDiscovery) ───────
CAT_ORDER = ["Scenario", "Fault", "TrackWitness"]
CAT_INVS = [
    "TypeOK",
    "Inv_CD1_AuthoritativeNarrowingNoWorkerFallback",
    "Inv_CD2_UnfamiliarAndWriteToolsRequireWriterLease",
    "Inv_CD3_ApprovedControlRoutingIsolated",
    "Inv_CD4_ProfilePinAndLegacyCeilingPreserved",
    "Inv_CD5_ModelFamilySwitchAndCatalogFenced",
    "Inv_CD6_RecoveryAndReleaseIndependentOfDiscovery",
    "Inv_CD7_LateReplyAndCrashSafe",
    "Inv_CD8_StoppedMintKeepsWalls",
    "Inv_CD9_ProviderAllocationFollowsMintCommit",
    "Inv_CD10_WindowsNativeChildShellDenied",
    "Inv_CD11_NewRevisionNeverRefusedForItsTools",
]


def add_cat(cid, group, expected, invs, note, scenario, fault="none", witness=False, deadlock=True):
    consts = dict(Scenario=scenario, Fault=fault, TrackWitness=witness)
    CASES.append((
        f"tsbx.cat.{cid}", "ToolsSandboxCatalogDiscovery", group, "Spec",
        expected, invs, [], deadlock, note, CAT_ORDER, consts,
    ))


# Exhaustive safety proof cases (CHECK_DEADLOCK TRUE):
add_cat(
    "standard-switch-safe", "promise", "PASS", CAT_INVS,
    "Authoritative provider narrowing, unfamiliar image tool forced to managed_write under writer lease, "
    "model-family switch (standard <-> codex) keeping builtInFamiliesDigest fixed while rotating catalogDigest, "
    "grant narrowing, approved control routing, running-alloc pin across retirement, and discovery-independent cancel/release.",
    "standard-switch", deadlock=True,
)
add_cat(
    "empty-and-minimal-safe", "promise", "PASS", CAT_INVS,
    "Explicit empty builtInTools=[], absent getExecutorCapabilities / builtInTools=undefined, single-family provider, "
    "and fail-closed rejection of mixed-family, out-of-ceiling, system-tool collision, and malformed descriptors without Worker fallback.",
    "empty-and-minimal", deadlock=True,
)
add_cat(
    "legacy-migration-safe", "promise", "PASS", CAT_INVS,
    "Old Linux and Windows snapshots (legacy PowerShell-only builtInToolsDigest vs builtInFamiliesDigest) and legacy "
    "running allocations without families never gain tools on the same revision and refuse other definitions. A new revision "
    "brings its own tools and definitions.",
    "legacy-migration", deadlock=True,
)
add_cat(
    "hostile-wire-safe", "promise", "PASS", CAT_INVS,
    "Asynchronous capability probes with timeouts, lost replies, profile revision races, worker crashes, and late stale "
    "replies from prior turns never poison active routing or dispatch mismatched catalogs.",
    "hostile-wire", deadlock=True,
)
add_cat(
    "stopped-mint-safe", "promise", "PASS", CAT_INVS,
    "Two stopped mints: another revision needs the same walls only, and one revision keeps its exact-case ceiling and definitions. "
    "The snapshot commits before provider allocation, including after a lost commit reply.",
    "stopped-mint",
)
add_cat(
    "windows-child-safe", "promise", "PASS", CAT_INVS,
    "Windows native children cannot use parent-admitted Bash or PowerShell tools at either guard.",
    "windows-child",
)

# Isolated fault controls (one broken assumption per target invariant):
for cid, scenario, fault, inv, note in [
    ("fault.worker-fallback-on-empty", "empty-and-minimal", "worker-fallback-on-empty",
     "Inv_CD1_AuthoritativeNarrowingNoWorkerFallback",
     "CD1 control: falling back to Worker CLI built-in schemas when provider returns builtInTools=[] or omits them."),
    ("fault.worker-fallback-on-error", "empty-and-minimal", "worker-fallback-on-error",
     "Inv_CD1_AuthoritativeNarrowingNoWorkerFallback",
     "CD1 control: falling back to local Worker execution when discovery errors, times out, or returns malformed descriptors."),
    ("fault.ignore-session-grants", "standard-switch", "ignore-session-grants",
     "Inv_CD1_AuthoritativeNarrowingNoWorkerFallback",
     "CD1 control: admitting a provider-offered tool excluded by session grants."),
    ("fault.unfamiliar-read-skips-lease", "standard-switch", "unfamiliar-read-skips-lease",
     "Inv_CD2_UnfamiliarAndWriteToolsRequireWriterLease",
     "CD2 control: trusting provider executionClass='read' on unfamiliar ext_new and dispatching without checkout_writer_leases."),
    ("fault.provider-write-override-ignored", "standard-switch", "provider-write-override-ignored",
     "Inv_CD2_UnfamiliarAndWriteToolsRequireWriterLease",
     "CD2 control: ignoring provider executionClass='write' on read_known (view) and dispatching without writer lease."),
    ("fault.subagent-admits-unfamiliar", "standard-switch", "subagent-admits-unfamiliar",
     "Inv_CD2_UnfamiliarAndWriteToolsRequireWriterLease",
     "CD2 control: admitting unfamiliar image tool ext_new into native subagents instead of intersecting NATIVE_SUBAGENT_TOOLS."),
    ("fault.allow-system-tool-collision", "empty-and-minimal", "allow-system-tool-collision",
     "Inv_CD3_ApprovedControlRoutingIsolated",
     "CD3 control: admitting a provider builtInTools descriptor colliding with system control name ctrl_sys instead of failing closed."),
    ("fault.empty-offer-drops-control", "empty-and-minimal", "empty-offer-drops-control",
     "Inv_CD3_ApprovedControlRoutingIsolated",
     "CD3 control: dropping approved static system_worker platform control routing when builtInTools=[] or absent."),
    ("fault.repin-running-allocation", "standard-switch", "repin-running-allocation",
     "Inv_CD4_ProfilePinAndLegacyCeilingPreserved",
     "CD4 control: reading a newer profile revision instead of the running allocation's immutable pinned snapshot."),
    ("fault.legacy-snapshot-widens-tools", "legacy-migration", "legacy-snapshot-widens-tools",
     "Inv_CD4_ProfilePinAndLegacyCeilingPreserved",
     "CD4 control: letting a legacy snapshot without builtInFamiliesDigest gain ext_new beyond its recorded pinnedTools ceiling."),
    ("fault.legacy-alloc-substitutes-profile", "legacy-migration", "legacy-alloc-substitutes-profile",
     "Inv_CD4_ProfilePinAndLegacyCeilingPreserved",
     "CD4 control: substituting a current catalog from a different physical image for a legacy running allocation lacking families."),
    ("fault.compare-legacy-ps-to-families-digest", "legacy-migration", "compare-legacy-ps-to-families-digest",
     "Inv_CD4_ProfilePinAndLegacyCeilingPreserved",
     "CD4 control: bypassing legacy Windows PowerShell subset digest verification by conflating it with builtInFamiliesDigest."),
    ("fault.switch-catalog-while-call-live", "standard-switch", "switch-catalog-while-call-live",
     "Inv_CD5_ModelFamilySwitchAndCatalogFenced",
     "CD5 control: switching the pod channel catalog from standard to codex while an old sandbox call is still live."),
    ("fault.mix-families-in-catalog", "empty-and-minimal", "mix-families-in-catalog",
     "Inv_CD5_ModelFamilySwitchAndCatalogFenced",
     "CD5 control: admitting a provider offer that mixes standard (std_write) and codex (cdx_write) family markers."),
    ("fault.reconcile-requires-discovery", "standard-switch", "reconcile-requires-discovery",
     "Inv_CD6_RecoveryAndReleaseIndependentOfDiscovery",
     "CD6 control: coupling reconcile lookup/cancel or allocation release to getExecutorCapabilities discovery."),
    ("fault.discovery-starts-compute", "standard-switch", "discovery-starts-compute",
     "Inv_CD6_RecoveryAndReleaseIndependentOfDiscovery",
     "CD6 control: starting sandbox compute eagerly during getExecutorCapabilities discovery before invoke."),
    ("fault.accept-late-stale-reply", "hostile-wire", "accept-late-stale-reply",
     "Inv_CD7_LateReplyAndCrashSafe",
     "CD7 control: accepting a late stale capability reply from turn 1 after turn 2 moved on."),
    ("fault.regrow-upgraded-ceiling", "stopped-mint", "regrow-upgraded-ceiling",
     "Inv_CD8_StoppedMintKeepsWalls",
     "CD8 control: replacing an already upgraded pin's tool ceiling on a later mint."),
    ("fault.ignore-other-walls", "stopped-mint", "ignore-other-walls",
     "Inv_CD8_StoppedMintKeepsWalls",
     "CD8 control: a new revision with another mode, operating system or isolation starts an existing sandbox."),
    ("fault.check-walls-of-new-revision-only", "stopped-mint", "check-walls-of-new-revision-only",
     "Inv_CD8_StoppedMintKeepsWalls",
     "CD8 control: the operator changes a wall and not the revision, and the sandbox starts."),
    ("fault.accept-missing-digest", "stopped-mint", "accept-missing-digest",
     "Inv_CD8_StoppedMintKeepsWalls",
     "CD8 control: a new revision offers tools without a digest of them."),
    ("fault.refuse-tool-change", "stopped-mint", "refuse-tool-change",
     "Inv_CD11_NewRevisionNeverRefusedForItsTools",
     "CD11 control: the old rule. A new revision with other tools ends the session."),
    ("fault.skip-windows-proof", "stopped-mint", "skip-windows-proof",
     "Inv_CD8_StoppedMintKeepsWalls",
     "CD8 control: accepting other definitions of the same revision for a legacy Windows pin."),
    ("fault.drop-prior-format-digest", "stopped-mint", "drop-prior-format-digest",
     "Inv_CD8_StoppedMintKeepsWalls",
     "CD8 control: dropping the supplied prior-format digest from a new Windows pin."),
    ("fault.mint-invalid-as-empty", "stopped-mint", "mint-invalid-as-empty",
     "Inv_CD8_StoppedMintKeepsWalls",
     "CD8 control: committing an empty snapshot when capability evidence is invalid or the profile is unavailable."),
    ("fault.allocate-before-mint-commit", "stopped-mint", "allocate-before-mint-commit",
     "Inv_CD9_ProviderAllocationFollowsMintCommit",
     "CD9 control: allowing provider allocation before the durable snapshot commit."),
    ("fault.admit-windows-child-shell", "windows-child", "admit-windows-child-shell",
     "Inv_CD10_WindowsNativeChildShellDenied",
     "CD10 control: letting a parent-admitted shell pass the Windows native child filter."),
    ("fault.allow-windows-child-shell-hook", "windows-child", "allow-windows-child-shell-hook",
     "Inv_CD10_WindowsNativeChildShellDenied",
     "CD10 control: letting a Windows child shell call pass the pre-tool hook."),
]:
    add_cat(cid, "fault", f"VIOLATION:{inv}", ["TypeOK", inv], note, scenario, fault=fault, deadlock=False)

# Non-vacuity witnesses (each negated canary MUST be violated with a concrete trace):
for cid, scenario, canary, note in [
    ("wit.unfamiliar-write-and-control", "standard-switch", "W_NoUnfamiliarWriteAndControlVerified",
     "Witness: unfamiliar ext_new (provider-marked read) executes under writer lease, read_known runs without lease, "
     "approved ctrl_sys runs on Worker, and native subagents exclude ext_new."),
    ("wit.family-switch-busy-cancel-outage", "standard-switch", "W_NoFamilySwitchBusyCancelAndDiscoveryOutage",
     "Witness: live standard call triggers SANDBOX_BUSY on codex switch -> discovery outage -> reconcile cancels live call "
     "without discovery -> codex catalog accepted with unchanged builtInFamiliesDigest -> release succeeds during outage."),
    ("wit.grant-narrowing-keeps-profile-pin", "standard-switch", "W_NoGrantNarrowingKeepsProfilePin",
     "Witness: narrowing session grants on turn 2 changes the selected invocation catalog while keeping builtInFamiliesDigest fixed."),
    ("wit.empty-offer-keeps-control", "empty-and-minimal", "W_NoEmptyOfferKeepsControl",
     "Witness: explicit builtInTools=[] admits zero built-ins while preserving approved static ctrl_sys Worker routing."),
    ("wit.single-family-admitted", "empty-and-minimal", "W_NoSingleFamilyAdmitted",
     "Witness: single-family provider ignores codex selector and cleanly admits its single valid family."),
    ("wit.legacy-win-repin-safe", "stopped-mint", "W_NoLegacyWinRepinnedSafely",
     "Witness: a legacy Windows pin takes a new revision and keeps the supplied prior-format digest."),
    ("wit.new-revision-both-ways", "stopped-mint", "W_NoNewRevisionBothWays",
     "Witness: a second revision adds a tool, and a third one takes tools away."),
    ("wit.refused-changes", "stopped-mint", "W_NoRefusedChanges",
     "Witness: other walls and the same revision with other definitions are refused on separate attempts."),
    ("wit.turn-crossed-revision", "legacy-migration", "W_NoTurnCrossedRevision",
     "Witness: a session opens a stopped sandbox with a new revision, and a tool that only this revision has runs there."),
    ("wit.late-reply-rejected-and-crash-recovered", "hostile-wire", "W_NoLateReplyRejectedAndCrashRecovered",
     "Witness: worker crashes during turn 1 probe, restarts on turn 2, and safely discards the late stale turn-1 reply."),
    ("wit.repeat-after-exact-case-narrowing", "stopped-mint", "W_NoRepeatAfterExactCaseNarrowing",
     "Witness: a case variant cannot preserve a removed tool. A later mint still cannot restore it."),
    ("wit.legacy-linux-family-adoption", "stopped-mint", "W_NoLegacyLinuxFamilyAdoption",
     "Witness: a cross-revision legacy Linux repin commits a family digest with the exact same tool set."),
    ("wit.windows-proof-refusals", "stopped-mint", "W_NoWindowsProofRefusals",
     "Witness: a legacy Windows pin refuses absent and mismatched proof of the same revision on separate attempts."),
    ("wit.undigested-windows-repin", "stopped-mint", "W_NoUndigestedWindowsRepin",
     "Witness: a legacy Windows pin without a digest takes a new revision, and its family digest is recorded."),
    ("wit.mint-input-refusals", "stopped-mint", "W_NoMintInputRefusals",
     "Witness: invalid evidence and an unavailable profile leave the pin unchanged on separate attempts."),
    ("wit.verified-empty-after-lost-commit-reply", "stopped-mint", "W_NoVerifiedEmptyAfterLostCommitReply",
     "Witness: a verified empty snapshot persists when the commit succeeds but its reply is lost."),
    ("wit.pin-retained-after-provider-failure", "stopped-mint", "W_NoPinRetainedAfterProviderFailure",
     "Witness: provider failure does not restore a narrowed pin after the authority commit."),
    ("wit.windows-bash-denied", "windows-child", "W_NoWindowsBashDenied",
     "Witness: the Windows native child filter and pre-tool hook both refuse a parent-admitted Bash tool."),
    ("wit.windows-powershell-denied", "windows-child", "W_NoWindowsPowerShellDenied",
     "Witness: the Windows native child filter and pre-tool hook both refuse a parent-admitted PowerShell tool."),
]:
    add_cat(cid, "witness", f"VIOLATION:{canary}", ["TypeOK", canary], note, scenario, witness=True, deadlock=False)


# ── Start folder of a Dedicated session (ToolsSandboxLifecycle, section 6b) ──
START_INVS = [
    "TypeOK",
    "Inv_Start_WindowsNeverGetsLinuxFolders",
    "Inv_Start_RefusedOwnerNeverGetsFolder",
    "Inv_Start_SavedChoiceIsKept",
    "Inv_Start_FirstCommandMatchesList",
    "Inv_Start_ClearedFolderStaysCleared",
    "Inv_Start_FlagOffNeverGetsSandbox",
    "Inv_Start_SandboxNeverBecomesWorker",
]
START_BASE = dict(LIFE_BASE_DED, Scenario="start-folder", MaxLifetimes=1, MaxAllocs=1, AllowPurge=False, AllowLoss=False)
add_life("tsbx.start.safe", "promise", "PASS", START_INVS,
         "Start folder: explicit and default Windows sandboxes, a changed default, a revoked mapping, an unavailable check, "
         "a \"Tool sandboxes\" flag that changes or cannot be read, crashes, lost replies, repeated creations, a clear, "
         "a delete and a restore.",
         START_BASE, deadlock=True)
for suffix, inv, note in [
    ("worker-defaults", "Inv_Start_WindowsNeverGetsLinuxFolders",
     "Old behavior: a Windows session asks for the Worker's default folders."),
    ("default-not-rechecked", "Inv_Start_WindowsNeverGetsLinuxFolders",
     "Fault: the transaction takes the new default sandbox with the folder prepared for the old one."),
    ("refusal-falls-back", "Inv_Start_RefusedOwnerNeverGetsFolder",
     "Fault: an owner without a mapping gets another folder instead of a refusal."),
    ("repeat-rewrites-folder", "Inv_Start_SavedChoiceIsKept",
     "Fault: a repeated creation after a lost reply replaces the saved folder."),
    ("list-skips-provider", "Inv_Start_RefusedOwnerNeverGetsFolder",
     "Fault: the pane shows the saved folder without the provider's check, after the mapping was revoked."),
    ("list-restores-cleared", "Inv_Start_ClearedFolderStaysCleared",
     "Fault: the pane brings back the saved folder after the owner cleared it."),
    ("flag-read-by-client-only", "Inv_Start_FlagOffNeverGetsSandbox",
     "Fault: only the client reads the \"Tool sandboxes\" flag, before the transaction, and the flag goes off in between."),
    ("unreadable-flag-is-off", "Inv_Start_SandboxNeverBecomesWorker",
     "Fault: a failed read of the flag counts as off, so the default sandbox becomes the Worker without a word."),
    ("restore-skips-flag", "Inv_Start_FlagOffNeverGetsSandbox",
     "Fault: a deleted session created again without a choice gets its old sandbox while the flag is off."),
]:
    add_life(f"tsbx.start.fault.{suffix}", "fault", f"VIOLATION:{inv}", ["TypeOK", inv], note,
             START_BASE, deadlock=False, Fault=f"start-{suffix}")
for suffix, canary, note in [
    ("listed-without-compute", "W_NoStartFolderListedWithoutCompute",
     "Witness: a Windows session shows its folder before any command and without compute."),
    ("second-preparation-saved", "W_NoSecondPreparationSaved",
     "Witness: the default changes while its folder is prepared, and the second preparation is saved."),
    ("changed-default-then-repeat", "W_NoChangedDefaultThenRepeatedCreate",
     "Witness: a repeated creation keeps the Windows folder although the default is Linux by then."),
    ("flag-change-decided-by-commit", "W_NoFlagChangeDecidedByCommit",
     "Witness: the flag goes off after the client's check, and the transaction refuses the explicit sandbox."),
    ("unreadable-flag-refused", "W_NoUnreadableFlagRefused",
     "Witness: the transaction cannot read the flag, and the creation is refused as retryable without a session."),
]:
    add_life(f"tsbx.start.wit.{suffix}", "witness", f"VIOLATION:{canary}", ["TypeOK", canary], note,
             START_BASE, deadlock=False)


# ── Definitions of an image that change in a turn (ToolsSandboxDefinitionDrift) ──
DRIFT_INVS = ["TypeOK", "Inv_Drift_WriterHoldsCheckout", "Inv_Drift_InputFitsImage", "Inv_Drift_ReaderNeverWrites", "Inv_Drift_ListFitsImage"]
DRIFT_CHECKS = ["CheckClass", "CheckInput", "CheckReader", "CheckAgain", "ReopenFresh", "SendRunning", "CompareDigest"]
# Each fault case takes out exactly one check.
for name, group, without, spec, check, note in [
    ("safe", "promise", None, "FairSpec", None,
     "A sandbox that starts with a newer image: a writer holds the checkout, old input never runs, a read-only caller never writes, and the session goes on."),
    ("fault.class", "fault", "CheckClass", "Spec", "Inv_Drift_WriterHoldsCheckout",
     "Fault: the call keeps the read class of the image that the turn opened with."),
    ("fault.input", "fault", "CheckInput", "Spec", "Inv_Drift_InputFitsImage",
     "Fault: input for the old definition runs in the new image."),
    ("fault.reader", "fault", "CheckReader", "Spec", "Inv_Drift_ReaderNeverWrites",
     "Fault: the call of a read-only native task runs as a writer."),
    ("fault.checked-once", "fault", "CheckAgain", "Spec", "Inv_Drift_WriterHoldsCheckout",
     "Fault: the definitions are not read again after the sandbox started a second time in one call."),
    ("fault.frozen", "fault", "ReopenFresh", "FairSpec", "Live_Drift_SessionGoesOn",
     "Fault: turns end, but every later turn opens with the first definitions again, so every later call is refused."),
    ("fault.old-list", "fault", "SendRunning", "Spec", "Inv_Drift_ListFitsImage",
     "Fault: the provider gets the tool list that the turn opened with, and another tool that is gone stops every call."),
    ("fault.revision-only", "fault", "CompareDigest", "Spec", "Inv_Drift_WriterHoldsCheckout",
     "Fault: the turn and the sandbox have the same revision, and nobody sees that a reader became a writer."),
    ("wit.raised-class", "witness", None, "Spec", "W_NoRaisedClass", "Witness: a call that the turn calls a read runs as a writer."),
    ("wit.reader-refused", "witness", None, "Spec", "W_NoReaderRefused", "Witness: the call of a read-only native task is refused, because the tool writes now."),
    ("wit.refusal-then-run", "witness", None, "Spec", "W_NoRefusalThenRun", "Witness: a later call runs after a refused one."),
]:
    temporal = check in ("Live_Drift_SessionGoesOn", "W_NoRefusalThenRun", "W_NoReaderRefused")
    CASES.append((f"tsbx.drift.{name}", "ToolsSandboxDefinitionDrift", group, spec, f"VIOLATION:{check}" if check else "PASS",
                  DRIFT_INVS if check is None else ["TypeOK"] + ([] if temporal else [check]),
                  ["Live_Drift_SessionGoesOn"] if check is None else [check] if temporal else [],
                  False, note, DRIFT_CHECKS + ["Images"], dict({c: c != without for c in DRIFT_CHECKS}, Images=3)))

# ── Workflow scripts in a sandbox (ToolsSandboxScript) ──
SCRIPT_CHECKS = ["CommandsApart", "TakeCurrent", "OrderFenced", "LookAgain", "NextAlone", "AllowFirst", "StartNeedsPlace", "ProofFirst", "BreakIsNoProof", "ExpectAttempt", "AttemptAtDoor", "AttemptAtResult",
                 "QueueCleanup", "PassQueues", "SilenceAlways", "CleanAtEnd", "NeverTakeBack", "OneLocal", "OwnEndOnly",
                 "TakeOnce", "EpochExact", "ProofAtResult", "LateEndsFirst", "FailureEndsToo", "CutIsUnsure"]
SCRIPT_INVS = ["TypeOK", "Inv_Script_Allowed", "Inv_Script_OneAtATime", "Inv_Script_OldStartsNoTool", "Inv_Script_OldStoresNothing",
               "Inv_Script_SiblingUnharmed", "Inv_Script_NoTheft", "Inv_Script_ResultLeavesNothing", "Inv_Script_UncertainStays",
               "Inv_Script_AttemptAlone", "Inv_Script_NextAlone", "Inv_Script_CommandsEndAlone"]
SCRIPT_LIVE = ["Live_Script_OrphanEnds", "Live_Script_RunLeavesNothing", "Live_Script_StepEnds", "Live_Script_NextBegins"]
# Each fault case takes out exactly one check. (steps, executions, attempts, faults)
for name, group, without, check, size, note in [
    ("two-steps-safe", "promise", None, SCRIPT_INVS, (2, 3, 2, 1), "Two scripts of one Workflow, and one fault of the engine, a Worker, the connection or the pod."),
    ("one-step-safe", "promise", None, SCRIPT_INVS + ["Inv_Script_FaultsAreSurvived"], (1, 4, 3, 2), "One script and two faults: with three attempts, the step does not fail."),
    ("one-step-ends", "promise", None, SCRIPT_LIVE, (1, 4, 2, 2), "One script and two faults: the step ends, and nothing of the run stays in the pod."),
    ("fault.start-before-commit", "fault", "AllowFirst", "Inv_Script_Allowed", (2, 2, 2, 0), "Fault: the script is sent before the database allowed the attempt."),
    ("fault.delayed-start", "fault", "StartNeedsPlace", "Inv_Script_OneAtATime", (2, 3, 2, 1), "Fault: a start of an old attempt arrives late, and the pod starts it."),
    ("fault.no-proof", "fault", "ProofFirst", "Inv_Script_OneAtATime", (2, 3, 2, 1), "Fault: the next Worker does not wait until the old script is gone."),
    ("fault.broken-connection-is-proof", "fault", "BreakIsNoProof", "Inv_Script_OneAtATime", (1, 1, 2, 1), "Fault: a broken connection counts as the end of the script."),
    ("fault.attempt-stolen", "fault", "ExpectAttempt", "Inv_Script_NoTheft", (1, 2, 2, 2), "Fault: a Worker without its leases gets one more attempt, and the running script becomes old."),
    ("fault.tool-without-attempt", "fault", "AttemptAtDoor", "Inv_Script_OldStartsNoTool", (2, 3, 2, 1), "Fault: a waiting tool call of an old or cancelled step starts."),
    ("fault.result-without-attempt", "fault", "AttemptAtResult", "Inv_Script_OldStoresNothing", (1, 2, 2, 2), "Fault: a Worker without its leases stores the result of an old attempt."),
    ("fault.cleanup-next-to-sibling", "fault", "QueueCleanup", "Inv_Script_SiblingUnharmed", (2, 3, 2, 1), "Fault: the end of an open call of the tool server runs next to a call of another script, and ends the server of both."),
    ("fault.pass-next-to-sibling", "fault", "PassQueues", "Inv_Script_SiblingUnharmed", (2, 3, 2, 2), "Fault: the pass of the clean-up ends an ordered call of the tool server while a parallel script has a call there, and ends the server of both."),
    ("fault.command-waits-for-sibling", "fault", "CommandsApart", "Inv_Script_CommandsEndAlone", (2, 2, 2, 0), "Fault: the end of a command waits until the long call of a parallel script is over."),
    ("fault.old-execution-takes-channel", "fault", "TakeCurrent", "Inv_Script_SiblingUnharmed", (1, 3, 3, 2), "Fault: an execution that saw an older attempt takes the channel from the newer one."),
    ("fault.late-order", "fault", "OrderFenced", "Inv_Script_SiblingUnharmed", (1, 2, 2, 2), "Fault: an execution that comes too late orders the end of the calls of the newer attempt, and the clean-up ends its script."),
    ("fault.one-look-only", "fault", "LookAgain", "Inv_Script_AttemptAlone", (1, 2, 2, 2), "Fault: a lost Worker writes a call after the only look of the next execution, and both attempts work in the folder."),
    ("fault.next-step-beside-command", "fault", "NextAlone", "Inv_Script_NextAlone", (1, 1, 2, 1), "Fault: the next step begins while a command of a step that was stopped still runs."),
    ("fault.reserved-for-ever", "fault", "SilenceAlways", "Live_Script_OrphanEnds", (1, 1, 2, 1), "Fault: the limit without a question counts only after the start, and a place stays taken."),
    ("fault.call-without-script", "fault", "CleanAtEnd", "Live_Script_RunLeavesNothing", (1, 2, 2, 1), "Fault: the run is cancelled while its Worker is dead, and nobody cleans up."),
    ("fault.workers-fight", "fault", "NeverTakeBack", "Live_Script_StepEnds", (2, 3, 2, 1), "Fault: the session lease is lost while the Worker lives, and both Workers take the channel again and again."),
    ("fault.step-twice-on-one-worker", "fault", "OneLocal", "Inv_Script_FaultsAreSurvived", (1, 2, 3, 1), "Fault: the engine gives the step to the same Worker again. Both executions end each other's script until no attempt is left."),
    ("fault.old-worker-ends-new-script", "fault", "OwnEndOnly", "Inv_Script_SiblingUnharmed", (2, 3, 2, 2), "Fault: a Worker that lost the channel takes it again to end its own script, and ends the script of the new Worker."),
    ("fault.first-cleanup-takes-again", "fault", "TakeOnce", "Inv_Script_SiblingUnharmed", (2, 2, 2, 2), "Fault: the first clean-up of a step takes the channel again after another Worker took it, and ends the script of that Worker."),
    ("fault.newer-epoch-of-one-worker", "fault", "EpochExact", "Inv_Script_OldStartsNoTool", (2, 4, 2, 2), "Fault: a Worker gets the channel back with a newer epoch, and a call of its old script uses it."),
    ("fault.success-without-proof", "fault", "ProofAtResult", "Inv_Script_ResultLeavesNothing", (1, 1, 2, 0), "Fault: a script succeeds while a command that it left can still change files."),
    ("fault.failure-without-proof", "fault", "FailureEndsToo", "Inv_Script_ResultLeavesNothing", (1, 1, 2, 0), "Fault: a script fails without memory, and the next step runs next to a command that it left."),
    ("fault.late-retry-ends-nothing", "fault", "LateEndsFirst", "Inv_Script_ResultLeavesNothing", (1, 2, 2, 2), "Fault: the connection breaks, the retry comes after the time of the step, and the step has its result while the command of the first attempt runs."),
    ("fault.cut-command-is-over", "fault", "CutIsUnsure", "Inv_Script_UncertainStays", (1, 2, 2, 1), "Fault: the pod starts again during a command, and its row is closed as ended although nobody knows what it did."),
    ("wit.late-retry", "witness", None, "W_NoLateRetry", (1, 2, 2, 2), "Witness: a retry comes after the time of the step and gives the result."),
    ("wit.unsure-call", "witness", None, "W_NoUnsureCall", (1, 2, 2, 1), "Witness: a command was cut, and is told as cut."),
    ("wit.second-attempt", "witness", None, "W_NoSecondAttempt", (2, 3, 2, 1), "Witness: a second attempt gives the result."),
    ("wit.late-start", "witness", None, "W_NoLateStart", (2, 3, 2, 1), "Witness: a start is still on its way when its place is gone."),
    ("wit.two-workers", "witness", None, "W_NoTwoWorkers", (2, 3, 2, 1), "Witness: two Workers work on scripts of one Workflow at the same time."),
    ("wit.cleaned-call", "witness", None, "W_NoCleanedCall", (2, 3, 2, 1), "Witness: the end of the run cleans up a call of a dead Worker."),
]:
    checks = check if isinstance(check, list) else [check]
    live = [c for c in checks if c.startswith("Live_")]
    CASES.append((f"tsbx.script.{name}", "ToolsSandboxScript", group, "FairSpec" if live else "Spec", "PASS" if group == "promise" else f"VIOLATION:{check}",
                  [c for c in checks if c not in live] or ["TypeOK"], live, False, note, SCRIPT_CHECKS + ["Steps", "Execs", "MaxAttempts", "Faults"],
                  dict({c: c != without for c in SCRIPT_CHECKS}, **dict(zip(["Steps", "Execs", "MaxAttempts", "Faults"], size)))))


# ── The folders of a session change while its pod runs (ToolsSandboxFolderChange) ──
MOVE_INVS = ["TypeOK", "Inv_RunsInItsFolders", "Inv_OnePod", "Inv_JobSurvives", "Inv_JobIsReachable", "Inv_WayBack"]
MOVE_PROPS = ["Prop_CurrentPodStays", "Prop_CommandIsAnswered", "Prop_NewFoldersReached"]
MOVE_CHECKS = ["CheckTool", "CheckBusy", "PortalWaits", "CheckAgain", "WaitRelease", "StopStarting", "AllowReturn", "OptionalGoesOn", "StopOnce", "UsePodList"]
MOVE_SIZES = ["Changes", "Pods", "Faults", "Flaps"]
# Each fault case takes out exactly one check.
for name, group, without, check, note in [
    ("safe", "promise", None, None,
     "The folders change up to three times: a command runs only in its own folders, one pod exists, no command is ended, and the new folders are reached."),
    ("fault.tool", "fault", "CheckTool", "Inv_JobIsReachable",
     "Fault: the folders change while a background command runs, so the agent cannot reach it any more."),
    ("fault.busy", "fault", "CheckBusy", "Inv_RunsInItsFolders",
     "Fault: the stop ends a command that still runs."),
    ("fault.portal", "fault", "PortalWaits", "Prop_CurrentPodStays",
     "Fault: a late command of the portal with the old folders stops the pod that has the new ones."),
    ("fault.again", "fault", "CheckAgain", "Prop_CurrentPodStays",
     "Fault: two commands see the difference, and the second one stops the pod that the first one started."),
    ("fault.two-pods", "fault", "WaitRelease", "Inv_OnePod",
     "Fault: the next pod starts before the old one is gone."),
    ("fault.starting", "fault", "StopStarting", "Prop_NewFoldersReached",
     "Fault: a Worker is lost during a start, and the pod with the old folders stays for good."),
    ("fault.no-return", "fault", "AllowReturn", "Inv_WayBack",
     "Fault: a background command started after the check never ends, and the folders cannot change back to it."),
    ("wit.move-and-back", "witness", None, "W_NoMoveAndBack", "Witness: the folders change and change back, and a command runs in the third pod."),
    ("wit.failed-start", "witness", None, "W_NoFailedStart", "Witness: a new pod does not start, and a later command runs in the new folders."),
]:
    temporal = check is not None and check.startswith(("Prop_", "W_"))
    CASES.append((f"tsbx.move.{name}", "ToolsSandboxFolderChange", group, "LiveSpec" if check in (None, "Prop_NewFoldersReached") else "Spec",
                  f"VIOLATION:{check}" if check else "PASS",
                  MOVE_INVS if check is None else ["TypeOK"] + ([] if temporal else [check]),
                  MOVE_PROPS if check is None else [check] if temporal else [],
                  False, note, MOVE_CHECKS + ["RestartForBack"] + MOVE_SIZES,
                  dict({c: c != without for c in MOVE_CHECKS}, RestartForBack=True, Changes=3, Pods=8, Faults=2, Flaps=0)))
MOVE_OPTIONAL = ["Inv_UsesPodList", "Inv_OptionalRefusesNothing"]
for name, group, without, check, restart, changes, note in [
    ("optional.dedicated", "promise", None, None, True, 1,
     "An optional folder goes away or comes back twice, and the folders change once: no command is refused for it, each command works with the list of its pod, and the folder is in the pod in the end."),
    ("optional.shared", "promise", None, None, False, 0,
     "The same for a Shared sandbox: its running pod is never stopped for an optional folder."),
    ("fault.optional-refuses", "fault", "OptionalGoesOn", "Inv_OptionalRefusesNothing", True, 0,
     "Fault: an optional folder is back while a command runs, and the next command is refused."),
    ("fault.ping-pong", "fault", "StopOnce", "Prop_CommandIsAnswered", True, 0,
     "Fault: two commands saw the optional folder here and away, and each one stops the start of the other again and again."),
    ("fault.own-list", "fault", "UsePodList", "Inv_UsesPodList", False, 0,
     "Fault: a command takes the folders of now. It reports a folder that its pod does not have, or takes no lock for one that it has."),
    ("wit.optional-back", "witness", None, "W_NoBackInNextPod", True, 0, "Witness: the optional folder is away at one start and in the next pod."),
]:
    props = (["Prop_CurrentPodStays", "Prop_CommandIsAnswered", "Prop_NewFoldersReached"] + (["Prop_OptionalComesBack"] if restart else ["Prop_SharedPodStays"])
             if check is None else [check] if check.startswith(("Prop_", "W_")) else [])
    CASES.append((f"tsbx.move.{name}", "ToolsSandboxFolderChange", group, "FairSpec" if check in (None, "Prop_CommandIsAnswered") else "Spec",
                  f"VIOLATION:{check}" if check else "PASS",
                  MOVE_INVS + MOVE_OPTIONAL if check is None else ["TypeOK"] + ([] if props else [check]), props,
                  False, note, MOVE_CHECKS + ["RestartForBack"] + MOVE_SIZES,
                  dict({c: c != without for c in MOVE_CHECKS}, RestartForBack=restart, Changes=changes, Pods=6, Faults=1, Flaps=2)))


# ── How a command ends (ToolsSandboxCallEnd), the lock of a save (ToolsSandboxSaveLock), one sandbox for
#    several sessions (ToolsSandboxMembers). Each fault case takes out exactly one rule. ──
def add_rule_cases(prefix, module, sizes, cases):
    for name, group, without, world, checks, size, note in cases:
        live = [c for c in checks if c.startswith(("Live_", "Prop_"))]
        CASES.append((f"tsbx.{prefix}.{name}", module, group, "FairSpec" if any(c.startswith("Live_") for c in live) else "Spec",
                      "PASS" if group == "promise" else ("LIVENESS:" if checks[0].startswith("Live_") else "VIOLATION:") + checks[0],
                      ["TypeOK"] + [c for c in checks if c not in live], live, False, note,
                      ["Without", "World"] + list(sizes), dict(sizes, Without=without, World=world, **size)))


END_INVS = ["Inv_ResultIsKept", "Inv_FolderFreeOnlyWithProof", "Inv_NeverTwoWriters", "Inv_RunsAtMostOnce", "Inv_NeverStartedNeverRuns",
            "Inv_PortalGetsTheEnd", "Inv_OnePod", "Inv_PodsNeverWriteTogether", "Inv_ModelKnowsItsCalls", "Inv_ModelKnowsHeldWork", "Inv_ModelKnowsFailedTurn", "Inv_ModelKnowsWhatStillRuns", "Inv_NoFalseEnd",
            "Inv_OnlyAnOrderEnds", "Inv_WaitsInVainOnce"]
END_LIVE = ["Live_MessageReachesModel", "Live_FolderGetsFree", "Live_StopArrives", "Live_EndedCommandFreesFolder", "Live_NoCommandWithoutTurn",
            "Live_StoppedCommandHasAnEnd"]
END_WORLD = ["outage", "crash", "restart", "pod-dies", "stuck", "background", "late-worker", "stop", "stop-sandbox", "false-loss", "report", "mark-lost", "drain", "early-end", "late-close", "old-worker"]
END_WIDE = dict(MaxCalls=2, MaxTurns=2, MaxPods=2, Attempts=3)
add_rule_cases("end", "ToolsSandboxCallEnd", dict(MaxCalls=1, MaxTurns=1, MaxPods=1, Attempts=1, Faults=1), [
    ("safe", "promise", [], END_WORLD, END_INVS, dict(END_WIDE, Attempts=2),
     "Two commands, two turns, two pods, and everything that can go wrong, one fault. The folder is free only with proof, no command "
     "runs twice, and each end is told once."),
    ("live", "promise", [], ["outage", "crash", "restart", "pod-dies", "stuck", "stop", "false-loss", "report"], END_LIVE, dict(MaxTurns=2, Attempts=2),
     "No click is needed: each message reaches the model, each folder gets free, and a Stop arrives after an outage."),
    ("live-kept", "promise", [], ["outage", "crash", "pod-dies", "background", "stop", "kept", "mark-lost", "drain", "early-end", "late-close", "old-worker"], ["Inv_OnlyAnOrderEnds"] + END_LIVE, END_WIDE,
     "The same when another session of a Shared sandbox keeps the pod in use, so that no idle stop helps."),
    ("live-ended", "promise", [], ["outage", "crash", "background", "kept", "session-ends"], ["Live_EndedSessionLeavesNothing", "Live_FolderGetsFree"],
     dict(MaxCalls=2, Attempts=2),
     "A session ends, and another session keeps the Shared sandbox in use. Everything that the ended session left ends too."),
    ("safe-late", "promise", [], ["outage", "crash", "background", "kept", "late-order", "old-worker"], END_INVS, dict(MaxCalls=2, MaxTurns=2, Attempts=2),
     "A call is recorded right after its run was over: its turn ended, or it was cut. The same safety promises hold."),
    ("live-restart", "promise", [], ["outage", "crash", "pod-dies", "stop", "stop-sandbox", "false-loss", "kept", "mark-lost", "drain"], ["Inv_OnlyAnOrderEnds", "Inv_NoFalseEnd"] + END_LIVE, dict(END_WIDE, MaxCalls=1),
     "The stop of the pod starts while a command is open, by Restart sandbox or by the report of a loss. The row stays open until the "
     "confirmed release, or the call closes it first. Each message still reaches the model, and each folder gets free."),
    ("live-refused", "promise", [], ["crash", "drain", "background", "kept", "stop", "refused"], END_INVS + END_LIVE, dict(MaxCalls=2, MaxTurns=2, Attempts=2),
     "A turn starts again, and its folder is refused for good. No command stays without an end, and the agent knows what it ran."),
    ("fault.refusal-ends-turn", "fault", ["refusal-ends-turn"], ["crash", "refused"], ["Live_NoCommandWithoutTurn"], dict(Attempts=2),
     "Fault: the retry of a turn is refused its folder for good, and nobody orders the end of the command of the first attempt. The folder stays locked."),
    ("safe-held", "promise", [], ["crash", "background", "stop", "kept", "gate", "regenerate"], END_INVS + ["Prop_ServersOfOthersStay"], dict(MaxCalls=2, MaxTurns=2, Attempts=2, Faults=2),
     "A gate holds the message of a turn that already ran a command. The turn fails for good, or the conversation starts anew, and a new turn "
     "brings the message again. The agent knows what already ran, and a Stop leaves the server of the old turn alone."),
    ("live-held", "promise", [], ["crash", "drain", "background", "stop", "kept", "refused", "gate", "regenerate"], END_LIVE, dict(MaxTurns=2, Attempts=2),
     "The same with one command. It gets its end, its folder gets free, and each message reaches the model."),
    ("safe-late-end", "promise", [], ["crash", "drain", "background", "kept", "late-end", "old-worker"], END_INVS + ["Prop_ServersOfOthersStay"], dict(MaxCalls=2, MaxTurns=2, Attempts=2, Faults=2),
     "A Worker lost its turn, and its write that ends the turn comes while another Worker runs the turn again or runs the next one. "
     "The commands of that Worker go on."),
    ("fault.late-end-spares-newer", "fault", ["late-end-spares-newer"], ["crash", "late-end"], ["Inv_OnlyAnOrderEnds"], dict(Attempts=2, Faults=2),
     "Fault: the late write of the old Worker takes every command that waits, also the one of the Worker that has the turn now."),
    ("safe-empty", "promise", [], ["crash", "background", "stop", "gate", "regenerate", "refused", "empty"], END_INVS, dict(MaxTurns=3, Attempts=2, Faults=2),
     "The Cleanup pass removes the arguments and the results of finished commands. Three turns, one of them fails or is held: the agent still knows what already ran."),
    ("safe-empty-pods", "promise", [], ["crash", "restart", "pod-dies", "background", "stop", "stop-sandbox", "drain", "empty"], END_INVS, dict(MaxCalls=2, MaxTurns=2, MaxPods=2, Attempts=2),
     "The same with two commands, and with a pod or its tool program that starts again. It can need more than the 300 seconds of the runner."),
    ("fault.empty-told", "fault", ["empty-told"], ["crash", "empty"], ["Inv_ModelKnowsItsCalls"], dict(MaxTurns=2, Attempts=2),
     "Fault: the result of a finished command goes while its turn has to run again. The agent does not learn what it already ran."),
    ("fault.empty-told-held", "fault", ["empty-told"], ["crash", "gate", "empty"], ["Inv_ModelKnowsHeldWork"], dict(MaxTurns=2, Attempts=2),
     "Fault: the result goes while its message is held. The turn that brings the message again does not know what already ran for it."),
    ("wit.empties", "witness", [], ["empty"], ["Wit_Empties"], {}, "Witness: a row loses its content."),
    ("fault.name-ends-with-turn", "fault", ["name-ends-with-turn"], ["crash", "background", "stop", "gate"], ["Prop_ServersOfOthersStay"], dict(MaxTurns=2, Attempts=2, Faults=2),
     "Fault: the next turn takes the name of the one that failed for good, and its Stop also ends the server of that turn."),
    ("fault.earlier-names-listed", "fault", ["earlier-names-listed"], ["crash", "gate"], ["Inv_ModelKnowsHeldWork"], dict(MaxTurns=2, Attempts=2, Faults=2),
     "Fault: a message comes again after its turn failed for good, and the agent does not learn what already ran for it."),
    ("fault.failed-turn-told", "fault", ["failed-turn-told"], ["crash"], ["Inv_ModelKnowsFailedTurn"], dict(MaxTurns=2),
     "Fault: a turn fails for good while its command runs, and the command ends before the next message. The agent does not learn it, and can order it again."),
    ("safe-three-turns", "promise", [], ["crash", "background", "stop", "refused", "gate", "late-end"], END_INVS, dict(MaxTurns=3, Faults=2),
     "Three turns: one fails for good, the next one is stopped or its folder is refused, and the third one knows what the first one ran."),
    ("fault.stop-keeps-names", "fault", ["stop-keeps-names"], ["crash", "stop"], ["Inv_ModelKnowsFailedTurn"], dict(MaxTurns=3),
     "Fault: a turn fails for good, and a Stop ends the next one, which knew what it ran. That conversation is not saved, and the turn after it knows nothing."),
    ("wit.names-outlive-a-stop", "witness", [], ["crash", "stop"], ["Wit_NamesOutliveAStop"], dict(MaxTurns=3),
     "Witness: the turn after a stopped one reads the result of a command of the turn that failed for good."),
    ("fault.end-takes-all", "fault", ["end-takes-all"], ["crash", "kept", "gate", "regenerate"], ["Live_NoCommandWithoutTurn"], dict(MaxTurns=2, Attempts=2),
     "Fault: the end of a turn looks only at its own commands. The one that a held turn left stays open for ever, and keeps its pod."),
    ("fault.held-keeps-name", "fault", ["held-keeps-name"], ["crash", "gate"], ["Inv_ModelKnowsItsCalls"], dict(Attempts=2),
     "Fault: the turn waits for its folder and goes on under a new name. The agent does not learn what the first attempt ran."),
    ("live-kept-one", "promise", [], ["outage", "crash", "pod-dies", "background", "stop", "kept", "mark-lost", "drain", "early-end", "late-close", "old-worker"], ["Inv_OnlyAnOrderEnds"] + END_LIVE, dict(END_WIDE, MaxCalls=1),
     "The same as live-kept with one command. It ends much earlier."),
    ("live-late", "promise", [], ["crash", "background", "kept", "late-order", "old-worker"], END_LIVE, dict(MaxCalls=2, MaxTurns=2, Attempts=3),
     "The same call closes its own row without being sent, so the folder gets free although no message comes."),
    ("fault.ended-session-orders", "fault", ["ended-session-orders"], ["background", "kept", "session-ends"], ["Live_EndedSessionLeavesNothing"], dict(Faults=0),
     "Fault: a server of an ended session goes on in a Shared sandbox."),
    ("fault.turn-is-its-start", "fault", ["turn-is-its-start"], ["outage", "crash", "kept", "session-ends"], ["Live_NoCommandWithoutTurn"], {},
     "Fault: a late message writes running into the row of an ended session, and the pass leaves its open command alone for good."),
    ("fault.late-result", "fault", ["late-result"], ["outage", "stop"], ["Inv_ResultIsKept"], {},
     "Fault: a Stop cannot reach the pod and closes the row. The command had its result, and nobody writes it down when the pod is back."),
    ("fault.ask-on", "fault", ["ask-on"], ["outage", "kept"], ["Live_FolderGetsFree"], dict(Attempts=2),
     "Fault: the first silence closes the row for ever, and nobody asks when the pod is back."),
    ("fault.mark-first", "fault", ["mark-first"], ["stuck"], ["Inv_WaitsInVainOnce"], dict(Attempts=3, Faults=0),
     "Fault: the time limit sends the order to end and does not write it down. The next attempt waits for the same command again."),
    ("fault.mark-again", "fault", ["mark-again"], ["outage", "stop", "kept"], ["Live_StopArrives"], dict(Attempts=2),
     "Fault: a Stop is written down, but nobody sends it when the pod is back."),
    ("fault.own-only", "fault", ["own-only"], ["stuck", "crash"], ["Live_MessageReachesModel"], dict(MaxTurns=2),
     "Fault: a new message waits for a command of an earlier turn that hangs."),
    ("fault.list-of-calls", "fault", ["list-of-calls"], ["crash"], ["Inv_ModelKnowsItsCalls"], dict(Attempts=2),
     "Fault: the turn starts again, and its model does not hear what the turn already ran."),
    ("fault.marked-no-wait", "fault", ["marked-no-wait"], ["stuck"], ["Inv_WaitsInVainOnce"], dict(Attempts=3, Faults=0),
     "Fault: each attempt of the turn waits for the same command that cannot be ended."),
    ("fault.over-turn-ends", "fault", ["over-turn-ends"], ["crash"], ["Live_NoCommandWithoutTurn"], {},
     "Fault: the Worker is lost, the turn is given up, and nobody orders the end of its command."),
    ("fault.order-lost", "fault", ["over-turn-ends"], ["stop", "mark-lost"], ["Live_NoCommandWithoutTurn"], dict(Faults=0),
     "Fault: the database does not answer during a Stop, the order is lost, and nobody asks about the command any more."),
    ("fault.early-end", "fault", ["over-turn-ends"], ["early-end"], ["Live_NoCommandWithoutTurn"], dict(Faults=0),
     "Fault: a turn ends while a command of its sub-agent runs, and nobody orders the end of that command."),
    ("fault.newest-attempt-orders", "fault", ["newest-attempt-orders"], ["old-worker"], ["Live_NoCommandWithoutTurn"], {},
     "Fault: a Worker that lost the turn records a command after the next attempt has ended the turn. Nobody asks about it any more."),
    ("fault.late-call-unsent", "fault", ["late-call-unsent"], ["late-order"], ["Live_NoCommandWithoutTurn"], dict(Faults=0),
     "Fault: a call of a sub-agent is recorded right after the write that ended its turn, and it is sent. Nobody asks about it, and the folder stays locked."),
    ("fault.old-attempt-beside-new", "fault", ["newest-attempt-orders"], ["old-worker"], ["Inv_ModelKnowsItsCalls"], {},
     "Fault: a Worker that lost the turn records a command while the next attempt runs, and the agent does not know of it."),
    ("fault.cut-is-no-order", "fault", ["cut-is-no-order"], ["drain"], ["Inv_OnlyAnOrderEnds"], {},
     "Fault: an orderly stop of a Worker ends the command of a turn that runs again. Nobody ordered that."),
    ("fault.ender-closes", "fault", ["ender-closes"], ["stuck", "stop", "kept"], ["Live_StoppedCommandHasAnEnd"], dict(Faults=0),
     "Fault: a person stops a command that hangs, and the portal shows it as working for as long as its process lives."),
    ("fault.own-close-unordered", "fault", ["own-close-unordered"], ["stop", "late-close"], ["Inv_PortalGetsTheEnd"], dict(Faults=0),
     "Fault: a call closes its own row after the Stop of its turn. Nobody tells the end, because the Worker does not listen any more."),
    ("fault.idle-stops-ordered", "fault", ["idle-stops-ordered"], ["stuck", "stop"], ["Live_EndedCommandFreesFolder"], dict(Faults=0),
     "Fault: a command that hangs keeps its pod for ever, also after a Stop."),
    ("fault.idle-stops-unknown", "fault", ["idle-stops-unknown"], ["restart"], ["Live_FolderGetsFree"], {},
     "Fault: a command from before a restart of the program keeps its pod for ever."),
    ("fault.tree-holds", "fault", ["tree-holds"], ["background"], ["Inv_NeverTwoWriters"], dict(Faults=0),
     "Fault: the lock ends with the result, while a process of the command still writes."),
    ("fault.restart-no-proof", "fault", ["restart-no-proof"], ["restart"], ["Inv_NeverTwoWriters"], {},
     "Fault: a new start of the program counts as the end of the old processes."),
    ("fault.loss-is-no-proof", "fault", ["loss-is-no-proof"], ["false-loss"], ["Inv_NeverTwoWriters"], dict(Faults=0),
     "Fault: a report that the pod is lost frees the folder, but the pod lives."),
    ("fault.release-is-proof", "fault", ["release-is-proof"], ["stop-sandbox"], ["Inv_NeverTwoWriters"], dict(Faults=0),
     "Fault: the order to stop the pod frees the folder before the pod is gone."),
    ("fault.next-pod-after", "fault", ["next-pod-after"], ["stop-sandbox"], ["Inv_OnePod"], dict(MaxPods=2, Faults=0),
     "Fault: the next pod starts while the old one still lives."),
    ("fault.next-pod-after-loss", "fault", ["next-pod-after"], ["false-loss"], ["Inv_PodsNeverWriteTogether"], dict(MaxCalls=2, MaxPods=2, Faults=0),
     "Fault: a pod is called lost, the next one starts at once, and both write."),
    ("fault.note-of-open", "fault", ["note-of-open"], ["stuck", "stop"], ["Inv_ModelKnowsWhatStillRuns"], dict(MaxTurns=2, Faults=0),
     "Fault: a new turn works beside an old command, and its agent does not know it."),
    ("fault.words-follow-tree", "fault", ["words-follow-tree"], ["restart"], ["Inv_NoFalseEnd"], {},
     "Fault: the agent reads that a command was cut, while a process of it still writes."),
    ("fault.closed-id", "fault", ["closed-id"], ["outage", "crash"], ["Inv_NeverStartedNeverRuns"], dict(Attempts=2),
     "Fault: the pod answers that a call never started, and the late request still runs it."),
    ("fault.sent-once", "fault", ["sent-once"], ["stop", "outage"], ["Inv_NeverStartedNeverRuns"], dict(MaxTurns=2, Attempts=2),
     "Fault: the next turn sends a call again that never started. The person sees an old command run."),
    ("fault.store-tells", "fault", ["store-tells"], ["crash"], ["Inv_PortalGetsTheEnd"], dict(Attempts=2),
     "Fault: the Worker tells the end after it closed the row, and is lost in between."),
    ("fault.one-end", "fault", ["one-end"], ["stuck", "report"], ["Inv_PortalGetsTheEnd"], dict(Faults=0),
     "Fault: a step reported, its command hangs, and the call answers with an error of its own. The row stays open and gets another end later."),
    ("fault.first-close-tells", "fault", ["first-close-tells"], ["background"], ["Inv_PortalGetsTheEnd"], dict(Faults=0),
     "Fault: who comes after the first close tells another end."),
    ("limit.restart-kept", "finding", [], ["restart", "kept"], ["Live_FolderGetsFree"], {},
     "Accepted limit: another session keeps the pod in use, so a command from before a restart of the program keeps its folder until Restart sandbox."),
    ("limit.stuck-kept", "finding", [], ["stuck", "stop", "kept"], ["Live_EndedCommandFreesFolder"], dict(Faults=0),
     "Accepted limit: another session keeps the pod in use, so a command that hangs keeps its folder until Restart sandbox."),
    ("limit.server-keeps", "finding", [], ["restart", "background"], ["Live_FolderGetsFree"], dict(MaxCalls=2),
     "Accepted limit: a server that the agent left running keeps the pod in use, with the same effect."),
    ("limit.last-attempt-lives", "finding", [], ["crash", "old-worker", "last-worker"], ["Live_NoCommandWithoutTurn"], dict(Faults=2),
     "Accepted limit: a turn was given up, and the Worker of its last attempt lives on and records a command. The next message or Restart sandbox helps."),
    ("limit.own-end-untold", "finding", [], ["crash"], ["Not_EachEndReachesPortal"], dict(Attempts=2),
     "Accepted limit: a call closes its own row, and its Worker dies before it tells the end. The portal shows a command without an end."),
    ("limit.last-word-is-open", "finding", [], ["stuck", "pod-dies"], ["Not_EachCutIsRead"], dict(Attempts=2),
     "Accepted limit, without a Stop: the agent reads that a command may still run. It ends later, and the agent gets no message."),
    ("wit.stopped-command-lives-on", "witness", [], ["stuck", "stop"], ["Wit_StoppedCommandLivesOn"], dict(MaxTurns=2, Faults=0),
     "Witness: a stopped command has its end in the portal while its process lives, and the next turn reads that it may still run."),
    ("wit.result-after-outage", "witness", [], END_WORLD, ["Wit_ResultAfterOutage"], dict(MaxTurns=2, MaxPods=2, Attempts=3, Faults=2),
     "Witness: a turn that starts again gets the real result of its command."),
    ("wit.cut-then-next-pod", "witness", [], END_WORLD, ["Wit_CutThenNextPod"], dict(MaxTurns=2, MaxPods=2, Attempts=3, Faults=2),
     "Witness: a command was cut with its pod, and the model goes on in the next pod."),
    ("wit.new-turn-beside-old-command", "witness", [], END_WORLD, ["Wit_NewTurnBesideOldCommand"], dict(MaxTurns=2, MaxPods=2, Attempts=3, Faults=2),
     "Witness: a new message reaches the model while an older command still runs."),
])

SAVE_WORLD = ["crash", "freeze", "time-limit", "lost", "late-answer", "leave"]
SAVE_INVS = ["Inv_OldSaveOverwritesNothing", "Inv_NewerFileStays", "Inv_AgentHearsOfChange", "Inv_LivingSaveKeepsLock"]
add_rule_cases("save", "ToolsSandboxSaveLock", {}, [
    ("safe", "promise", [], SAVE_WORLD, SAVE_INVS + ["Live_FolderGetsFree"], {},
     "A process that crashes or stands still, a file operation that hangs, and a database that misses an answer. An old save overwrites "
     "nothing, except when its process stands still between its look at the lock and the end of its change. No folder waits for a person."),
    ("fault.same-file", "fault", ["same-file"], [], ["Inv_NewerFileStays"], {},
     "Fault: a person saves a newer file while an artifact is downloaded. The write gets its lock after that, and replaces the newer file."),
    ("no-lock", "promise", [], SAVE_WORLD + ["no-lock"], SAVE_INVS + ["Live_FolderGetsFree"], {},
     "A command of an agent changes the file at any time, and asks for no lock. A save that waited for the database finds the newer file and writes nothing."),
    ("fault.compare-last", "fault", ["compare-last"], ["no-lock"], ["Inv_NewerFileStays"], {},
     "Fault: the save compares the file, and then waits for the answer of the database. An agent changes the file meanwhile, and the save replaces it."),
    ("fault.note-first", "fault", ["note-first"], ["crash"], ["Inv_AgentHearsOfChange"], {},
     "Fault: the change is recorded only after it. The process dies between the two, and the agent works on with the old file."),
    ("fault.look-before-rename", "fault", ["look-before-rename"], SAVE_WORLD, ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: a process that stood still renames without a look, and replaces the work of the next writer."),
    ("fault.direct-looks-too", "fault", ["direct-looks-too"], ["freeze"], ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: a process stands still between its reservation and the start of a delete. The delete does not look, and removes the file of the next writer."),
    ("fault.look-renews", "fault", ["look-renews"], ["freeze"], ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: a process that stood still finds its old lock, and another writer takes it right after that."),
    ("leave", "promise", [], ["freeze", "leave"], SAVE_INVS + ["Live_FolderGetsFree"], {},
     "A session leaves its sandbox while a slow save of it runs. The leave waits for a young lock. Behind it, nothing is written."),
    ("fault.over-stays-over", "fault", ["over-stays-over"], ["freeze", "leave"], ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: nobody took the old lock, the session leaves, and the look of the slow save makes the lock young again. The file appears after the leave."),
    ("fault.late-answer-is-no", "fault", ["late-answer-is-no"], ["late-answer"], ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: the answer to the look arrives when the lock is over again. The save renames its file over the work of the next writer."),
    ("fault.limit-outlasts-write", "fault", ["limit-outlasts-write"], ["crash"], ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: the lock ends earlier than a file operation, so the child of a process that is gone renames under the next writer."),
    ("fault.renewed-while-it-runs", "fault", ["renewed-while-it-runs"], ["time-limit"], ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: the storage hangs, and the killed file operation does not end. Its lock gets old, and it renames under the next writer."),
    ("fault.young-lock-holds", "fault", ["young-lock-holds"], [], ["Inv_LivingSaveKeepsLock"], {},
     "Fault: another writer takes the lock of a save that still runs."),
    ("fault.old-lock-is-free", "fault", ["old-lock-is-free"], ["lost"], ["Live_FolderGetsFree"], {},
     "Fault: the database missed the release, or the answer to the reservation was lost. The lock stays for ever."),
    ("fault.lock-until-write-ends", "fault", ["lock-until-write-ends"], ["time-limit"], ["Inv_OldSaveOverwritesNothing"], {},
     "Fault: the time limit frees the lock while the save still writes."),
    ("limit.stalled-rename", "finding", [], ["freeze"], ["Wit_StalledRename"], {},
     "Accepted limit: the process stands still between its look at the lock and the rename, and goes on when another writer has the folder."),
    ("limit.stalled-delete", "finding", [], ["freeze"], ["Wit_StalledDelete"], {},
     "Accepted limit: the process stands still in the middle of a delete, and goes on when another writer has the folder."),
    ("limit.no-storage-no-database", "finding", [], ["time-limit", "no-database"], ["Inv_OldSaveOverwritesNothing"], {},
     "Accepted limit: the storage holds the rename back, and the database is away for longer than the time of the lock. The rename arrives under the next writer."),
    ("wit.late-save-refused", "witness", [], SAVE_WORLD, ["Wit_LateSaveRefused"], {},
     "Witness: a save that wakes up late finds another writer and writes nothing."),
    ("wit.slow-save-refused-after-leave", "witness", [], ["freeze", "leave"], ["Wit_SlowSaveRefusedAfterLeave"], {},
     "Witness: a session left, and its slow save finds a lock that is over, although nobody took it."),
    ("wit.saved-after-answer", "witness", [], SAVE_WORLD, ["Wit_SavedAfterAnswer"], {},
     "Witness: a save ends well after its person got the answer of the time limit, and its lock is still its own."),
])

MEMBER_INVS = ["Inv_NobodyElseEndsOrReadsACall", "Inv_OldWorkerDoesNothing", "Inv_OneWriterPerFolder", "Inv_OnlyMembersWrite", "Inv_RunsWithAcceptedTools"]
MEMBER_WORLD = ["move", "new-tools", "leave"]
add_rule_cases("members", "ToolsSandboxMembers", dict(SecondCall=False, MaxEpoch=2), [
    ("safe", "promise", [], MEMBER_WORLD, MEMBER_INVS, dict(SecondCall=True),
     "Two sessions and a portal use the same call number, a session moves to a Worker with a newer image, and a session leaves."),
    ("live", "promise", [], ["move", "new-tools"], ["Live_NewToolsArrive"], {},
     "A newer image never waits for ever behind an old command: its Worker can always end the old command."),
    ("fault.full-name", "fault", ["full-name"], [], ["Inv_NobodyElseEndsOrReadsACall"], {},
     "Fault: calls are found by their number alone, so one session ends or reads the call of another."),
    ("fault.epoch", "fault", ["epoch"], ["move"], ["Inv_OldWorkerDoesNothing"], {},
     "Fault: the Worker that lost the session still starts or ends a call."),
    ("fault.one-writer", "fault", ["one-writer"], [], ["Inv_OneWriterPerFolder"], {},
     "Fault: a write starts without a look at the lock of its folder."),
    ("fault.only-members", "fault", ["only-members"], ["leave"], ["Inv_OnlyMembersWrite"], {},
     "Fault: a session that left the sandbox still starts a write."),
    ("fault.tools-accepted", "fault", ["tools-accepted"], ["move", "new-tools"], ["Inv_RunsWithAcceptedTools"], {},
     "Fault: a call runs with tool definitions that the pod does not have."),
    ("fault.ask-with-old-tools", "fault", ["ask-with-old-tools"], ["move", "new-tools"], ["Live_NewToolsArrive"], {},
     "Fault: to end the old command, the pod must first accept the new definitions, and it waits for the old command."),
    ("fault.ask-changes-nothing", "fault", ["ask-changes-nothing"], ["move", "new-tools"], ["Inv_RunsWithAcceptedTools"], {},
     "Fault: a question about an old command changes the definitions under it."),
    ("portals", "promise", [], ["portals"], ["Inv_NobodyElseEndsOrReadsACall", "Inv_OldWorkerDoesNothing", "Inv_OneWriterPerFolder", "Live_PortalGetsItsTurn"], {},
     "Two portals get requests of one session. The second one waits until the command of the first one has its end, or its time limit is over."),
    ("fault.portal-waits", "fault", ["portal-waits"], ["portals"], ["Inv_NobodyElseEndsOrReadsACall"], {},
     "Fault: the second portal takes the channel while the first one waits for its checkout, and the first person never gets the answer."),
    ("fault.wait-ends", "fault", ["wait-ends"], ["portals"], ["Live_PortalGetsItsTurn"], {},
     "Fault: a portal is gone, and its command still runs. The second portal waits for ever."),
    ("wit.portal-takes-over", "witness", [], ["portals"], ["Wit_PortalTakesOver"], {},
     "Witness: the time limit is over, the command still runs, and the second portal has the channel."),
    ("wit.same-number", "witness", [], MEMBER_WORLD, ["Wit_SameNumberInTwoSessions"], {},
     "Witness: two sessions run a call with the same number at the same time."),
    ("wit.move-leaves-portal-call", "witness", [], MEMBER_WORLD, ["Wit_MoveLeavesPortalCall"], {},
     "Witness: the session moved to another Worker, and the command of its portal still runs."),
    ("wit.new-tools-after-old-call", "witness", [], MEMBER_WORLD, ["Wit_NewToolsAfterOldCall"], {},
     "Witness: the old command ends, the pod accepts the new definitions, and the next command uses them."),
])

# ── The pod changes while a Worker looks at the commands of its session (ToolsSandboxPodChange). ──
POD_CHANGE_INVS = ["Inv_RefusedOnlyForAnotherWorker", "Inv_AnotherWorkerIsNotMissed", "Inv_NewPodIsNotAsked", "Inv_EndedIsOver"]
for name, group, without, invs, pods, note in [
    ("safe", "promise", [], POD_CHANGE_INVS, 3,
     "The pod stops, another session starts the next one, and another Worker takes the channel, between any two steps of a turn start."),
    ("fault.replaced-has-ended", "fault", ["replaced-has-ended"], POD_CHANGE_INVS[:1], 2,
     "Fault: the turn start takes a replaced pod for another Worker, and the turn is refused although nobody else has the channel."),
    ("fault.looks-at-owner", "fault", ["looks-at-owner"], POD_CHANGE_INVS[1:2], 2,
     "Fault: another Worker has the channel to the new pod, and the turn start takes it for a replaced pod only."),
    ("fault.pod-first", "fault", ["pod-first"], POD_CHANGE_INVS[1:2], 2,
     "Fault: the owner is read before the pod. Another Worker starts the next pod between the two reads, and nobody sees it."),
    ("fault.asks-own-pod", "fault", ["asks-own-pod"], POD_CHANGE_INVS[2:3], 2,
     "Fault: the new pod is asked about a command of the old one."),
    ("fault.release-first", "fault", ["release-first"], POD_CHANGE_INVS[3:], 2,
     "Fault: the next pod starts before the release of the last one is confirmed. Its commands count as ended, and still run."),
    ("wit.before-channel", "witness", [], ["Wit_PodChangesBeforeChannel"], 2,
     "Witness: the pod is replaced after the list and before the channel, and the turn begins."),
    ("wit.between-questions", "witness", [], ["Wit_PodChangesBetweenQuestions"], 2,
     "Witness: the question about one command is over, and the next pod is there before the answer about the other one."),
    ("wit.other-worker-in-new-pod", "witness", [], ["Wit_AnotherWorkerInNewPod"], 2,
     "Witness: another Worker has the channel to the new pod, and the turn is refused."),
]:
    CASES.append((f"tsbx.podchange.{name}", "ToolsSandboxPodChange", group, "Spec", "PASS" if group == "promise" else f"VIOLATION:{invs[0]}",
                  ["TypeOK"] + invs, [], False, note, ["Without", "MaxPods"], dict(Without=without, MaxPods=pods)))

# ── A start that does not end well (ToolsSandboxStart). ──
START_INVS = ["Inv_NothingForgotten", "Inv_OnePod", "Inv_WorksInThePodOfNow", "Inv_NoNoteAfterAFailedStart", "Inv_OnlyTheRefusedOneFails",
              "Prop_NoFreshStartIsStopped", "Prop_SecondTryKeepsThePod"]
START_WORLD = ["refuse", "no-room", "crash", "idle", "join", "tools"]
add_rule_cases("start", "ToolsSandboxStart", dict(MaxPods=3), [
    ("two-sessions-safe", "promise", [], START_WORLD, START_INVS, {},
     "Two sessions of a Shared sandbox start the same pod. One is refused for good, waits for room, or dies. The provider knows no "
     "allocation that the database forgot, and the other session gets a pod."),
    ("two-portals-safe", "promise", [], START_WORLD + ["same-channel"], START_INVS, {},
     "The same with two portals of one session: the newer one takes the start over."),
    ("live", "promise", [], ["refuse", "crash", "idle", "join", "tools"], ["Live_ProviderForgets"], {},
     "The provider gets a release for each allocation in the end, also when the process of its start died. Attempts that ask again and "
     "again without an end are not in it: each of them is a sign of life of the start."),
    ("fault.release-refused", "fault", ["release-refused"], ["refuse"], ["Inv_NothingForgotten"], {},
     "Fault: the database forgets an allocation whose start was refused for good, and the provider keeps its record for ever."),
    ("fault.late-changes-nothing", "fault", ["late-changes-nothing"], ["same-channel"], ["Inv_NothingForgotten"], {},
     "Fault: an attempt that lost the start makes the database forget the pod of the newer one."),
    ("fault.old-start-stops", "fault", ["old-start-stops"], ["crash", "idle"], ["Live_ProviderForgets"], {},
     "Fault: the process dies before it reports its pod. Nothing ends the start, and the pod runs for ever."),
    ("fault.note-needs-run", "fault", ["note-needs-run"], ["refuse"], ["Inv_NoNoteAfterAFailedStart"], {},
     "Fault: after a start that failed, the model reads that its sandbox was stopped."),
    ("fault.wait-for-release", "fault", ["wait-for-release"], ["refuse"], ["Inv_OnlyTheRefusedOneFails"], {},
     "Fault: a session that shares the start gets an error, because the other one was refused."),
    ("fault.other-pod-waits", "fault", ["other-pod-waits"], ["refuse"], ["Inv_OnlyTheRefusedOneFails"], {},
     "Fault: the answer for a pod that was given up comes when the next pod is there, and the session reads that it is no member."),
    ("fault.join-is-no-question", "fault", ["join-is-no-question"], ["crash", "idle", "join"], ["Live_ProviderForgets"], {},
     "Fault: sessions that only join the sandbox keep the pod of a dead process for ever."),
    ("fault.look-under-lock", "fault", ["look-under-lock"], ["crash"], ["Prop_NoFreshStartIsStopped"], {},
     "Fault: somebody asks for an old start again after the pass read it, and the pass stops it."),
    ("fault.second-try-keeps-pod", "fault", ["second-try-keeps-pod"], ["tools"], ["Prop_SecondTryKeepsThePod"], {},
     "Fault: the tools of a start are refused once, and the start gives its own pod up before it reads them again."),
    ("wit.waiter-gets-next-pod", "witness", [], ["refuse"], ["Wit_WaiterGetsNextPod"], {},
     "Witness: one session is refused, and the other one works in the next pod."),
    ("wit.late-attempt-beside-new-one", "witness", [], ["same-channel"], ["Wit_LateAttemptBesideNewOne"], {},
     "Witness: an old attempt hears that it is late, while the newer one has its pod."),
])


def main():
    rows, meta, texts = [], [], []
    for cid, mod, group, spec, expected, invs, props, deadlock, note, order, consts in CASES:
        cfg_name = f"{cid}.cfg"
        lines = [
            f"\\* {cid} ({group}; expected {expected}): {note}",
            f"SPECIFICATION {spec}",
            "CONSTANTS",
        ]
        lines += [f"    {k} = {tla(consts[k])}" for k in order]
        if invs:
            lines += ["INVARIANTS"] + [f"    {i}" for i in invs]
        if props:
            lines += ["PROPERTIES"] + [f"    {p}" for p in props]
        lines.append("CHECK_DEADLOCK " + ("TRUE" if deadlock else "FALSE"))
        texts.append("\n".join(lines) + "\n")
        rows.append(f"{cid}\t{cfg_name}\t{mod}")
        meta.append({
            "id": cid,
            "module": mod,
            "config": cfg_name,
            "group": group,
            "spec": spec,
            "invariants": invs,
            "properties": props,
            "expected": expected,
            "deadlock": deadlock,
            "note": note,
        })
    templates = tlc_cases.attach(meta, texts)
    tlc_cases.dump_json(os.path.join(HERE, "tlc-templates.json"), templates, 2)
    tlc_cases.dump_json(os.path.join(HERE, "cases.json"), meta, 2)
    with open(os.path.join(HERE, "cases.tsv"), "w") as f:
        f.write("\n".join(rows) + "\n")
    print(f"{len(rows)} cases generated")


if __name__ == "__main__":
    main()
