#!/usr/bin/env python3
"""The case table of TurnConsistency: writes cases.json, cases.tsv and tlc-templates.json (never the .cfg files).

Edit the tables below and run this script; then regenerate SHA256SUMS. Each case names what it is for:
  group "promise"   the code (main at the bound head) under one failure budget: every promise listed must hold (PASS)
  group "fix"       a proposed fix that is NOT in the code, run beside a finding: the finding's promise must hold (PASS)
  group "finding"   the code breaks a promise: the violation is the finding (README section 5)
  group "known-bug" an earlier code version (a mode flag off) breaks a promise: the known bug is reproduced
  group "fixed"     a finding that the code has fixed since (issue 520: F2 and F11): its configuration, on the code,
                    keeps the promise (PASS); its "old.520-" twin, with the fix's mode flags off, shows the violation
  group "fault"     one protection removed on purpose: its own promise is violated, the others hold
  group "merged"    issue 520's checks with the switches of the code that PR 526 merges turned on (section 12)
  group "merged-twin" a merged case with one of those switches off: the named violation shows that the switch acts
  group "witness"   a scenario must be reachable: the W_ predicate is violated
  group "liveness"  progress under fairness
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import tlc_cases  # noqa: E402

ORDER = ["MaxTurn", "MaxTry", "Head0", "Reuse0", "Warm0", "DiskLoss",
         "BStore", "BLost", "BStale", "BCms", "BLock", "BCrash", "BRt", "BRefuse", "BSweep", "BStop", "BErr", "BDel",
         "BRead",
         "F317a", "F317b", "F317c", "F376", "F386", "F329", "F175", "F466", "F520a", "F520b", "OldB", "Fault", "Fix"]
# The bound code: main with PR 505 (317 items 1 and 2, 386, 175) and issue 520's change (the lossy replay's guard and
# the first-turn reset that keeps the stored snapshot); 317 item 3 and 466 are not in it.
MAIN = dict(MaxTurn=2, MaxTry=2, Head0="ver", Reuse0=False, Warm0=False, DiskLoss=False,
            BStore=0, BLost=0, BStale=0, BCms=0, BLock=0, BCrash=0, BRt=0, BRefuse=0, BSweep=0, BStop=0, BErr=0, BDel=0,
            BRead=0,
            F317a=True, F317b=True, F317c=False, F376=True, F386=True, F329=True, F175=True, F466=False,
            F520a=True, F520b=True,
            OldB=[], Fault="none", Fix=[])
# The code before issue 520: every failed store recovery goes on to the lossy replay, and an open as a first turn
# deletes the stored snapshot.
OLD520 = dict(F520a=False, F520b=False)

P1 = ["Inv_SavedTurnKept", "Inv_TurnOnce", "Inv_TurnNotRunOnItself", "Inv_RunSeesSavedTurns"]
P2 = ["Prop_HeadKeepsTurns", "Prop_VersionGrows", "Prop_NoLegacyOverVersioned"]
P3 = ["Inv_StoreClean", "Inv_RunStartsClean", "Inv_NoDeadWarmReuse"]
P4 = ["Inv_CmsShowsRunningTurn", "Inv_CmsQuietAtEnd", "Inv_StopHitsItsPrompt"]
P5 = ["Inv_StaleLeavesNewerRow", "Inv_StaleLeavesNewerHead", "Inv_StoppedTurnNotSaved", "Inv_NoStaleStopClose"]
P6 = ["Inv_WarmOnlyOnHead", "Inv_MemoryIsDir"]
P7 = ["Inv_UnsavedReplyRecorded"]
P8 = ["Inv_DeleteClosesControls", "Inv_DeletedRowQuiet"]
P9 = ["Inv_FailureStaysVisible"]
PROG = ["Inv_OrchWriteLands"]     # the safety form of "every prompt ends" (finding F12)
ALL = ["TypeOK"] + P1 + P2 + P3 + P4 + P5 + P6 + P7 + P8 + P9 + PROG
FENCES = ["fence-start", "fence-end", "fence-run"]
ALLFIX = ["hydrate-key", "end-state"] + FENCES
# The check of a reused session id (Reuse0). It is not one of the nine promises and not in ALL: the cases that start
# with a reused id add it.
FRESH = "Inv_NewSessionStartsFresh"
# Findings that are known to break each check (for the notes). They are examples: the counterexample in a case's
# log is the evidence for that configuration, and it may take another path.
WHY = {
    "Inv_SavedTurnKept": "F5", "Inv_TurnOnce": "F1, F7", "Inv_TurnNotRunOnItself": "F1, F7",
    "Inv_RunSeesSavedTurns": "F6", "Prop_HeadKeepsTurns": "F5, F16", "Prop_NoLegacyOverVersioned": "F5",
    "Inv_StoreClean": "F15", "Inv_RunStartsClean": "F15",
    "Inv_CmsShowsRunningTurn": "F4, F10b", "Inv_CmsQuietAtEnd": "F3, F4d", "Inv_StopHitsItsPrompt": "F14",
    "Inv_StaleLeavesNewerRow": "F4", "Inv_StaleLeavesNewerHead": "F1, F7",
    "Inv_StoppedTurnNotSaved": "F8", "Inv_NoStaleStopClose": "F4b, F8",
    "Inv_WarmOnlyOnHead": "F6", "Inv_UnsavedReplyRecorded": "F5, F9",
    "Inv_DeletedRowQuiet": "F13", "Inv_FailureStaysVisible": "F4d, F10", "Inv_OrchWriteLands": "F12",
}


def without(*groups):
    drop = {x for g in groups for x in g}
    return [x for x in ALL if x not in drop]


def short(check):
    return check.replace("Inv_", "").replace("Prop_", "").lower()


CASES = []


def case(cid, group, expected, checks, note, spec="Spec", deadlock=True, **over):
    unknown = set(over) - set(MAIN)
    assert not unknown, unknown
    CASES.append(dict(id=cid, group=group, expected=expected, checks=checks, note=note, spec=spec, deadlock=deadlock,
                      over=over))


def promise(cid, note, leftout=(), **over):
    """Main under a failure budget: every check passes except those in leftout. Each left-out check gets its own case
    in the SAME configuration that expects the violation, so "left out" always means "witnessed broken here"."""
    leftout = list(leftout)
    extra = ""
    if leftout:
        extra = " Left out, each with its own case that shows the violation here: " + ", ".join(
            f"{x} (for example {WHY[x]})" for x in leftout) + "."
    case(cid, "promise", "PASS", without(leftout), note + extra, **over)
    for x in leftout:
        case(f"{cid}.breaks.{short(x)}", "left-out", "safety", [x],
             f"The configuration of {cid}: {x} is violated (for example by {WHY[x]}).", **over)


# ── 1. The promises on main, one failure budget at a time, then together ─────────────────────────────────────────
# The left-out lists come from runs of each check alone in each configuration (and, for the three long ones, from
# runs that drop one violated check at a time until the rest passes).
STALE = ["Inv_TurnOnce", "Inv_TurnNotRunOnItself", "Inv_StaleLeavesNewerRow", "Inv_StaleLeavesNewerHead",
         "Inv_CmsShowsRunningTurn", "Inv_CmsQuietAtEnd"]
TC_ALL = ["Inv_DeletedRowQuiet", "Inv_StopHitsItsPrompt"]
TC_ALL_NEW = ["Inv_DeletedRowQuiet", "Inv_StopHitsItsPrompt", "Prop_HeadKeepsTurns"]
TC_STALE_MIXED = STALE + ["Inv_FailureStaysVisible"]
promise("tc.calm-new", "No failure; a new session, two turns.", Head0="none")
promise("tc.calm-warm", "No failure; a saved session that is warm on worker a.", Warm0=True)
promise("tc.store", "Store calls fail twice and one write loses its reply.", Warm0=True, BStore=2, BLost=1)
promise("tc.store-new",
        "The same on a new session. A first prompt that gives up with no result heard leaves the turn index at the "
        "first turn, so the next prompt starts a fresh conversation again and discards what the first prompt saved "
        "(finding F16).",
        Head0="none", BStore=2, BLost=1)
promise("tc.crash", "Two worker crashes; a crash may lose the folder.", Warm0=True, BCrash=2, DiskLoss=True)
promise("tc.crash-new", "Two crashes and a failed store call on a new session.",
        Head0="none", BCrash=2, DiskLoss=True, BStore=1)
promise("tc.runtime", "The Copilot runtime dies twice, in a turn or between turns, or a setup fails; one crash.",
        Warm0=True, BRt=2, BCrash=1)
promise("tc.runtime-handoff",
        "The runtime dies three times in one prompt: the connection-closed retry passes its limit and starts its "
        "count again (the lossy handoff, after returned or thrown losses); it never gives up.",
        MaxTurn=1, Warm0=True, BRt=3)
promise("tc.refuse",
        "The SDK refuses one resume: the store recovery restores the snapshot and the turn runs. One crash beside it. "
        "(A second refusal, a failed recovery or a failed setup after the refusal fails the attempt: "
        "tc.refuse-twice.)",
        Warm0=True, BRefuse=1, BCrash=1)
promise("tc.sweep", "Two eviction sweeps, a crash and two failed store calls, on a saved session.",
        Warm0=True, BSweep=2, BCrash=1, BStore=2)
promise("tc.stop", "A Stop and a model error.", Warm0=True, BStop=1, BErr=1)
promise("tc.stop-new",
        "A Stop, a model error and a runtime death or failed setup on a new session: a later turn finds nothing "
        "stored and starts fresh, by design or through the lossy replay.",
        Head0="none", BStop=1, BErr=1, BRt=1)
promise("tc.error", "Model errors until the orchestration gives up.", BErr=2)
promise("tc.delete", "A delete and a Stop.", ["Inv_DeletedRowQuiet"], BDel=1, BStop=1)
promise("tc.legacy", "An old-format head, a crash and a failed store call; no sweep.",
        Head0="legacy", BCrash=1, BStore=1)
promise("tc.sweep-probe",
        "Issue 317 item 3 on main: the sweep reads a failed probe as not versioned, and the store's own fence then "
        "stops the upload. A crash, three failed store calls and a sweep.",
        BCrash=1, BStore=3, BSweep=1)
case("tc.sweep-probe-next", "promise", "PASS", ALL,
     "The same with the pending item 3 on (the sweep skips the session). This case is not unmodified main.",
     BCrash=1, BStore=3, BSweep=1, F317c=True)
promise("tc.all",
        "Eight failure kinds at once on a saved session: store failure, lost reply, crash with folder loss, runtime "
        "death or failed setup, sweep, Stop, model error, delete. Long.",
        TC_ALL,
        Warm0=True, DiskLoss=True, BStore=1, BLost=1, BCrash=1, BRt=1, BSweep=1, BStop=1, BErr=1, BDel=1)
promise("tc.all-new",
        "Seven failure kinds at once on a new session: the same without the sweep (a sweep on a new session is "
        "finding F5). A first turn of a session that is deleted meanwhile discards nothing, so its save replaces "
        "what a given-up first prompt saved (finding F16, seen by P2 here).",
        TC_ALL_NEW,
        Head0="none", DiskLoss=True, BStore=1, BLost=1, BCrash=1, BRt=1, BStop=1, BErr=1, BDel=1)
promise("tc.cms-safe", "Two failed CMS calls beside a Stop, a model error and a delete.",
        ["Inv_CmsQuietAtEnd", "Inv_StopHitsItsPrompt", "Inv_DeletedRowQuiet", "Inv_OrchWriteLands"],
        Warm0=True, BCms=2, BStop=1, BErr=1, BDel=1)
promise("tc.stale-probe-safe", "A stale probe answer and a failed store call.",
        ["Inv_RunSeesSavedTurns", "Inv_WarmOnlyOnHead"],
        Warm0=True, BStale=1, BStore=1)
promise("tc.stale-attempt-safe", "Two lost locks on a saved session: what survives an attempt that goes on.",
        STALE,
        BLock=2)
promise("tc.stale-attempt-new-safe", "One lost lock and a crash on a new session.",
        STALE,
        Head0="none", BLock=1, BCrash=1)
promise("tc.stale-attempt-mixed",
        "One lost lock beside a crash with folder loss, a failed store call, a runtime death and a sweep (a saved "
        "session that is warm on worker a). Long.",
        TC_STALE_MIXED,
        Warm0=True, DiskLoss=True, BLock=1, BCrash=1, BStore=1, BRt=1, BSweep=1)

# ── 2. Progress ──────────────────────────────────────────────────────────────────────────────────────────────────
case("tc.live", "liveness", "PASS", ["Prop_TurnsEnd"],
     "Fairness on the code's steps only: every prompt ends, or the session is failed on purpose, whatever the "
     "environment does within its budget (a failed store call, a crash, a runtime death or failed setup, a refused "
     "resume).",
     spec="LiveSpec", deadlock=False, Warm0=True, BStore=1, BCrash=1, BRt=1, BRefuse=1)
case("tc.live-lock", "liveness", "PASS", ["Prop_TurnsEnd"],
     "The same with a lost lock, a Stop and a model error.",
     spec="LiveSpec", deadlock=False, BLock=1, BStop=1, BErr=1)
case("find.f12-orch-write-fails", "finding", "liveness", ["Prop_TurnsEnd"],
     "F12 on main: one failed CMS call. The orchestration's own write of the session state fails after its "
     "retries; nothing catches it, the orchestration fails, and the next prompt never runs.",
     spec="LiveSpec", deadlock=False, BCms=1, BErr=2)


def finding(cid, checks, note, **over):
    case(cid, "finding", "safety", checks, note, **over)


def fix(cid, checks, note, **over):
    case(cid, "fix", "PASS", checks, note, **over)


def fixed(cid, checks, note, old_id, old_checks, old_note, old_over=None, **over):
    """A finding that the code has fixed (issue 520): its configuration keeps the promise on the code, and its twin,
    with the fix's mode flags off (old_over, default both), still shows the violation."""
    case(cid, "fixed", "PASS", checks, note, **over)
    twin = dict(over)
    twin.update(old_over if old_over is not None else OLD520)
    case(old_id, "known-bug", "safety", old_checks, old_note, **twin)


finding("find.f12-last-prompt", ["Inv_OrchWriteLands"],
        "F12 on main, as a safety check that also sees the last prompt: the orchestration fails on its own write.",
        MaxTurn=1, BCms=1, BErr=2)

# ── 3. Findings on main, each with the proposed fix that closes it ───────────────────────────────────────────────
# A "finding" case with no Fix runs unmodified main. One whose note says "(comparison)" turns other proposed fixes
# on, so that the counterexample can only take the path that the case names.
finding("find.f1-turn-twice", ["Inv_TurnOnce"],
        "F1 on main: one lost lock. The stale attempt commits between the retry's probe and its download; the retry "
        "restores that commit, does not see its own key in it, and runs the turn again on top.",
        MaxTurn=1, BLock=1)
fix("fix.f1-hydrate-key", P1, "F1 with the restore checking its own key: the turn is in once.",
    MaxTurn=1, BLock=1, Fix=["hydrate-key"])
fixed("find.f2-first-turn-reset", ["Inv_SavedTurnKept", "Prop_HeadKeepsTurns"],
      "F2, fixed by issue 520: a new session, one lost lock. The first turn's stale attempt opens the session as a "
      "first turn after the retry committed; its reset keeps the stored snapshot, and its own commit adopts the "
      "retry's.",
      "old.520-f2-first-turn-reset", ["Inv_SavedTurnKept"],
      "F2 before issue 520: the first turn's stale attempt resets what exists and deletes the snapshot that the "
      "retry committed.",
      Head0="none", MaxTurn=1, BLock=1)
fixed("find.f2-reply-without-record", ["Inv_UnsavedReplyRecorded"],
      "F2, fixed by issue 520, seen as P7: the retry's reply is delivered and the store still holds its turn.",
      "old.520-f2-reply-without-record", ["Inv_UnsavedReplyRecorded"],
      "F2 before issue 520, seen as P7: the retry's reply is delivered while the store holds nothing, and no record "
      "says so.",
      Head0="none", MaxTurn=1, BLock=1)
finding("find.f3-state-stuck-running", ["Inv_CmsQuietAtEnd"],
        "F3 on main: no stale attempt. The best-effort writeback fails; the turn end clears the active turn but "
        "nothing writes the state, so the row says running after the turn ended.",
        MaxTurn=1, BCms=1)
fix("fix.f3-end-state", P4, "F3 with a turn end that also writes the state.",
    MaxTurn=1, BCms=2, Fix=["end-state"])
finding("find.f4-row-wrong-main", ["Inv_CmsShowsRunningTurn"],
        "F4 on main: one lost lock; a write of the stale attempt takes the active turn from the retry while it runs "
        "the model.",
        MaxTurn=1, BLock=1)
finding("find.p5-stale-changes-newer-row", ["Inv_StaleLeavesNewerRow"],
        "P5 on main: one lost lock; the stale attempt changes what the newer attempt last wrote to the row.",
        MaxTurn=1, BLock=1)
finding("find.p5-stale-replaces-newer-head", ["Inv_StaleLeavesNewerHead"],
        "P5 on main: one lost lock; the stale attempt's commit replaces the head that the newer attempt wrote.",
        MaxTurn=1, BLock=1)
finding("find.f4a-late-turn-start", ["Inv_CmsShowsRunningTurn"],
        "F4a, PR 503 uncovered case 1 (comparison): a turn start of the attempt that lost its lock lands after the "
        "retry's. It names the stale attempt, whose writeback then clears the retry's running turn.",
        MaxTurn=1, BLock=1, Fix=["hydrate-key", "fence-end", "fence-run"])
finding("find.f4b-late-turn-end", ["Inv_CmsShowsRunningTurn"],
        "F4b, PR 503 uncovered case 2 (comparison): a turn end of the attempt that lost its lock clears the retry's "
        "running turn (its writeback failed, so it runs the turn end).",
        MaxTurn=1, BLock=1, BCms=1, Fix=["hydrate-key", "fence-start", "fence-run"])
finding("find.f4b-late-stop-close", ["Inv_NoStaleStopClose"],
        "F4b (comparison): a late turn end of the attempt that lost its lock closes a Stop of the prompt that is "
        "still current. The stale attempt's writeback failed, so it runs the turn end. The trace ends at the close.",
        MaxTurn=1, BLock=1, BStop=1, BCms=1, Fix=["hydrate-key", "fence-start", "fence-run"])
finding("find.f4c-old-worker-retry", ["Inv_CmsShowsRunningTurn"],
        "F4c, PR 503 uncovered case 3 (comparison, every proposed fence on): the retry runs on a worker without the "
        "0109 client, so its turn start stores no attempt id. A stale attempt on a new worker then passes every "
        "fence: its writeback at once, or after its own turn start or pre-turn update named it. The proposed fences "
        "do not cover a rolling upgrade.",
        MaxTurn=1, BLock=1, OldB=["b"], Fix=["hydrate-key"] + FENCES)
finding("find.f4d-late-running-update", ["Inv_CmsQuietAtEnd"],
        "F4d (comparison): the pre-turn update (state = running) of an attempt that lost its lock lands after the "
        "turn ended.",
        MaxTurn=1, BLock=1, Fix=["hydrate-key", "fence-start", "fence-end"])
fix("fix.f4-fences", ALL,
    "F1, F3 and F4 closed together on a saved session: with ordered attempt ids that fence the turn start, the turn "
    "end and the pre-turn update (each names its attempt), a turn end that writes the state and the key check, two "
    "lost locks break no check. Both workers run the 0109 client.",
    BLock=2, Fix=["hydrate-key", "end-state"] + FENCES)
fix("fix.f4-fences-stop-cms", without(["Inv_StoppedTurnNotSaved", "Inv_NoStaleStopClose", "Inv_OrchWriteLands"]),
    "The same fixes with one lost lock, a failed CMS call and a Stop. Left out: Inv_StoppedTurnNotSaved and "
    "Inv_NoStaleStopClose (finding F8: no fence in the row can know that an attempt is stale before a newer one "
    "names itself) and Inv_OrchWriteLands (finding F12).",
    MaxTurn=1, BLock=1, BCms=1, BStop=1, Fix=["hydrate-key", "end-state"] + FENCES)
fix("fix.all-new-session", without(["Inv_StoppedTurnNotSaved", "Inv_NoStaleStopClose"]),
    "Seven proposed fixes on a new session of two turns with a lost lock and a Stop: the legacy hydrate of a later "
    "turn checks the key too. Left out: Inv_StoppedTurnNotSaved and Inv_NoStaleStopClose (finding F8).",
    Head0="none", BLock=1, BStop=1, Fix=ALLFIX)
finding("find.f5-legacy-upload-race", ["Prop_NoLegacyOverVersioned"],
        "F5 on main, the residual of issue 317: an old-format head; a restore dies before its marker; the worker "
        "takes the turn again and its probe fails; its sweep starts a legacy upload, whose probe answers; a turn "
        "commits version 1, and the unconditional upload replaces it.",
        Head0="legacy", MaxTurn=1, BCrash=1, BStore=1, BSweep=1)
finding("find.f5-legacy-upload-rollback", ["Inv_SavedTurnKept"],
        "F5 on main, what the user loses: the turn that was reported as saved is not in the store. No lost lock.",
        Head0="legacy", MaxTurn=1, BCrash=1, BStore=1, BSweep=1)
fix("fix.f5-cond-upload", P1 + P2,
    "F5 with a legacy upload that is conditional on the head its probe saw.",
    Head0="legacy", MaxTurn=1, BCrash=1, BStore=1, BSweep=1, Fix=["cond-upload"])
finding("find.f5-new-session", ["Inv_SavedTurnKept"],
        "F5 on main, on a new session with no old-format head, no lost lock and no crash: the session's setup fails "
        "once after its folder exists (a clean folder with no marker); the retry runs elsewhere; the first worker's "
        "sweep probes an empty store and uploads; the retry's commit lands between that probe and the upload.",
        Head0="none", MaxTurn=1, BRt=1, BSweep=1)
finding("find.f5-new-session-legacy-over-versioned", ["Prop_NoLegacyOverVersioned"],
        "The same trace, seen as P2: the old-format upload replaces a versioned head.",
        Head0="none", MaxTurn=1, BRt=1, BSweep=1)
fix("fix.f5-new-session-cond-upload", ALL,
    "The same with the conditional upload: every check holds.",
    Head0="none", MaxTurn=1, BRt=1, BSweep=1, Fix=["cond-upload"])
finding("find.f6-stale-probe", ["Inv_WarmOnlyOnHead"],
        "F6: the preamble's probe answers with an older head; the turn runs warm on an older snapshot.",
        Warm0=True, BStale=1)
finding("find.f6-misses-saved-turn", ["Inv_RunSeesSavedTurns"],
        "F6, what the model run sees: turn 2 runs on a conversation without turn 1, which was reported as saved.",
        Warm0=True, BStale=1)
finding("find.f7-stale-commit-new-key", ["Inv_TurnOnce"],
        "F7 (comparison): a lost lock and a lost runtime. The retry gets a new key; the stale attempt's commit under "
        "the old key lands first, and the retry runs the turn again on top of it. The key check of F1 does not help.",
        MaxTurn=1, BLock=1, BRt=1, Fix=["hydrate-key"])
finding("find.f7-thrown-handoff", ["Path_NoThrownHandoffDuplicate"],
        "F7 (comparison), the same through thrown losses only: three attempts throw a lost runtime (no returned "
        "loss, no failed setup); the lossy handoff drops the kept key; the stale attempt's commit under the old key "
        "lands, and the retry under the new key runs the turn again. The limit here is two attempts; the code's is "
        "three, so it takes four thrown losses.",
        MaxTurn=1, BLock=1, BRt=3, Fix=["hydrate-key"])
finding("find.f8-stopped-turn-saved", ["Inv_StoppedTurnNotSaved"],
        "F8 (comparison): a lost lock and a Stop. The retry is stopped and reported stopped; the stale attempt "
        "commits the completed turn.",
        MaxTurn=1, BLock=1, BStop=1, Fix=["hydrate-key"])
finding("find.f8-stale-stop-close", ["Inv_NoStaleStopClose"],
        "F8 (comparison, every proposed fence on): the stale attempt finished the turn before any retry named "
        "itself; its turn end closes the Stop of the current prompt as too late. The trace ends at the close.",
        MaxTurn=1, BLock=1, BStop=1, Fix=["hydrate-key", "end-state"] + FENCES)
finding("find.f8-holder-runs-past-stop", ["Path_NoHolderRunsPastStop"],
        "F8 (comparison, every proposed fence on), to its end: the retry restores the old snapshot before the stale "
        "attempt commits; the stale turn end closes the Stop; the retry, which holds the lock, then starts and "
        "completes its run without the Stop.",
        MaxTurn=1, BLock=1, BStop=1, Fix=["hydrate-key", "end-state"] + FENCES)
finding("find.f8-holder-runs-past-stop-main", ["Path_NoHolderRunsPastStop"],
        "The same on main: the attempt that holds the lock completes the run of a prompt whose Stop a stale "
        "attempt closed.",
        MaxTurn=1, BLock=1, BStop=1)
finding("find.f4e-stale-after-giveup", ["Inv_FailureStaysVisible"],
        "F4e (comparison, every proposed fence on): the retries throw before they name themselves and the "
        "orchestration gives up; its write names no attempt, so the pre-turn update of the attempt that lost its "
        "lock passes every fence and replaces the error with running.",
        MaxTurn=1, BLock=1, BStore=2, Fix=["hydrate-key", "end-state"] + FENCES)
finding("find.f4f-stale-failed-write", ["Inv_StaleLeavesNewerRow"],
        "F4f (comparison, every proposed fence on): one of the two attempts is refused twice, and its lossy replay "
        "cannot recreate the session; its write of failed has no fence and names no attempt. Either the stale "
        "attempt writes failed over the state that the retry wrote, or the retry writes failed and the stale "
        "attempt's pre-turn update then replaces it with running.",
        Head0="none", BStop=1, BCms=1, BLock=1, BRt=1, Fix=["hydrate-key", "end-state"] + FENCES)
finding("find.f4e-stale-error-text", ["Path_NoStaleErrorText"],
        "F4e (comparison, every proposed fence on): the stale attempt's failed writeback lands after the give-up. "
        "The state stays error; the error text of the give-up is replaced by the stale attempt's.",
        MaxTurn=1, BLock=1, BStore=2, BErr=1, Fix=["hydrate-key", "end-state"] + FENCES)
finding("find.f9-unsaved-reply-no-record", ["Inv_UnsavedReplyRecorded"],
        "F9 (comparison): a superseded turn's reply is delivered and the best-effort record of the unpublished "
        "snapshot fails (a lost lock and a lost runtime supersede the turn, as in F7).",
        MaxTurn=1, BLock=1, BRt=1, BCms=1, Fix=["hydrate-key"])
finding("find.f10-as-filed", ["Path_NoErrorResetToIdle"],
        "F10, issue 466 as filed, on main: the retries run out and the orchestration parks; a client then reads the "
        "row (error) and the status (idle), and its write resets the error to idle.",
        MaxTurn=1, BErr=2, BRead=1)
fix("fix.f10-as-filed-with-466", ["Path_NoErrorResetToIdle"],
    "The same configuration with issue 466's pending change (it is not a proposed fix of this model): the parked "
    "orchestration reports error and the client writes nothing, so the filed order is closed. F10c is still "
    "there, so the P9 check is not in this case.",
    MaxTurn=1, BErr=2, BRead=1, F466=True)
finding("find.f10-failure-hidden", ["Inv_FailureStaysVisible"],
        "F10 on main, seen as P9: a client reads the row while it says error, before the give-up. It reads the "
        "status after the give-up: error, and on main it then writes running; or, after the park, idle, and it "
        "writes idle. Either write lands after the give-up's own write and hides the failure.",
        MaxTurn=1, BErr=2, BRead=1)
finding("find.f10b-read-clears-running-turn", ["Inv_CmsShowsRunningTurn"],
        "F10b on main: a client reads the row while it says error; the retry then succeeds; the client reads the "
        "status (idle), and its write of idle lands after the next prompt started and clears its active turn. No "
        "lost lock and no failed call.",
        BErr=2, BRead=1)
finding("find.f10b-after-466", ["Inv_CmsShowsRunningTurn"],
        "F10b with issue 466's change: the client reads the row while it says error, reads the status after a retry "
        "succeeded (idle), and its write of idle lands after the next prompt started.",
        BErr=2, BRead=1, F466=True)
finding("find.f10c-read-race-after-466", ["Inv_FailureStaysVisible"],
        "F10c, with issue 466's change: a client reads the row while it says error, and the status while an "
        "attempt is still dispatched (running); its write of running lands after the orchestration gave up and "
        "hides the failure.",
        MaxTurn=1, BErr=2, BRead=1, F466=True)
fix("fix.f10-read-cond", ALL,
    "Issue 466's change and a repair write that applies only to the row version the client read: every check "
    "holds.",
    BErr=2, BRead=1, F466=True, Fix=["read-cond"])
fixed("find.f11-lossy-replay-delete", ["Inv_SavedTurnKept"],
      "F11, fixed by issue 520: no lost lock and no failed store call. The SDK refuses to resume the session; the "
      "activity restores the snapshot and the resume is refused again; the attempt fails with the stored snapshot "
      "kept, and the orchestration retries it or gives up.",
      "old.520-f11-lossy-replay-delete", ["Inv_SavedTurnKept"],
      "F11 before issue 520: after the second refusal the lossy replay resets the session and deletes the stored "
      "snapshot.",
      MaxTurn=1, BRefuse=2)
fixed("find.f11-recovery-fails", ["Inv_SavedTurnKept"],
      "F11, fixed by issue 520, the second way in: one refused resume, and the store recovery fails on one store "
      "call. The attempt fails; no lossy replay runs.",
      "old.520-f11-recovery-fails", ["Inv_SavedTurnKept"],
      "F11 before issue 520, the second way in: the failed store recovery goes on to the lossy replay.",
      MaxTurn=1, BRefuse=1, BStore=1)
fixed("find.f11-setup-fails", ["Inv_SavedTurnKept"],
      "F11, fixed by issue 520, the third way in: one refused resume; the recovery restores the snapshot; the "
      "second open fails for another reason (the session's setup). The attempt fails; no lossy replay runs.",
      "old.520-f11-setup-fails", ["Inv_SavedTurnKept"],
      "F11 before issue 520, the third way in: the failed second open goes on to the lossy replay.",
      MaxTurn=1, BRefuse=1, BRt=1)
fixed("find.f11-next-turn-blind", ["Inv_RunSeesSavedTurns"],
      "F11, fixed by issue 520, what the model run sees: every run that starts after two refused resumes starts on "
      "the conversation that was saved before it.",
      "old.520-f11-next-turn-blind", ["Inv_RunSeesSavedTurns"],
      "F11 before issue 520: the replayed turn runs on an empty conversation, without the conversation that was "
      "saved before it.",
      BRefuse=2)
fixed("find.f11-failed-delete-moves-back", ["Prop_HeadKeepsTurns"],
      "F11, fixed by issue 520, with a failed store call beside two refusals: no reset deletes, no lossy replay "
      "runs over the stored snapshot, and the head keeps its turns.",
      "old.520-f11-failed-delete-moves-back", ["Prop_HeadKeepsTurns"],
      "F11 before issue 520, when the reset's delete fails and the code drops the error: the old snapshot stays, "
      "the turn runs on an empty conversation, and its commit replaces the snapshot with a higher version that "
      "holds less.",
      MaxTurn=1, BRefuse=2, BStore=1)
promise("tc.refuse-twice",
        "Issue 520's guard under its three ways in at once: two refused resumes, a failed store call and a failed "
        "setup. An attempt whose store recovery or second open fails throws with the stored snapshot kept; the "
        "orchestration retries it or gives up.",
        BRefuse=2, BStore=1, BRt=1)
REUSE = dict(Reuse0=True)
TC_REUSE = dict(BStop=1, BRt=1, BStore=1, **REUSE)
case("tc.reuse", "promise", "PASS", without(["Inv_StopHitsItsPrompt"]) + [FRESH],
     "A reused session id (a restarted system session keeps its id): the store holds what the earlier use saved, "
     "and the session starts again at its first turn. The first turn discards that snapshot before its open, also "
     "when it then saves nothing (a Stop, a lost runtime or a failed setup); a failed discard fails the attempt. "
     "24 of the 25 checks and the reused-id check (Inv_NewSessionStartsFresh). Left out, with its own case that "
     "shows the violation here: Inv_StopHitsItsPrompt (for example F14).",
     **TC_REUSE)
case("tc.reuse.breaks.stophitsitsprompt", "left-out", "safety", ["Inv_StopHitsItsPrompt"],
     "The configuration of tc.reuse: Inv_StopHitsItsPrompt is violated (for example by F14).", **TC_REUSE)
case("tc.reuse-legacy", "promise", "PASS", ALL + [FRESH],
     "The same with an old-format snapshot of the earlier use, a Stop and a failed store call. All 25 checks and "
     "the reused-id check.",
     Head0="legacy", BStop=1, BStore=1, **REUSE)
fixed("find.f2-reused-id-stale-first-attempt",
      ["Inv_SavedTurnKept", "Inv_UnsavedReplyRecorded", "Prop_HeadKeepsTurns", "Inv_StoreClean", FRESH],
      "F2 on a reused session id, fixed by issue 520: one lost lock in the first prompt. The stale attempt's discard "
      "is conditional on the snapshot that its own preamble found, so it never deletes what the retry saved; the "
      "earlier use's snapshot is discarded, and no run sees it.",
      "old.520-f2-reused-id-stale-first-attempt", ["Inv_SavedTurnKept"],
      "F2 on a reused session id before issue 520: the stale first attempt's reset deletes the snapshot that the "
      "retry saved.",
      MaxTurn=1, BLock=1, **REUSE)
fixed("find.f11-stale-lossy-delete", ["Inv_SavedTurnKept", "Prop_HeadKeepsTurns", "Path_NoStaleLossyDelete"],
      "F11 beside a lost lock, fixed by issue 520 (the key check of F1 is on, as in the comparison case): the second "
      "prompt of a session that never saved a turn loses its lock. It has no proof that nothing was saved (one "
      "failed CMS call), so it goes to the store recovery, which finds nothing stored; the retry saves the turn; "
      "the stale attempt's lossy replay then opens the session as a first turn and keeps that snapshot.",
      "old.520-guard-only-stale-lossy-delete", ["Path_NoStaleLossyDelete"],
      "Issue 520's guard alone (F520a on, F520b off) is not enough beside a lost lock: the stale attempt's lossy "
      "replay, which started after its recovery found nothing stored, deletes the snapshot that the retry saved.",
      old_over=dict(F520b=False),
      Head0="none", BStop=1, BLock=1, BCms=1, Fix=["hydrate-key"])
case("old.520-reset-only-next-turn-blind", "known-bug", "safety", ["Inv_RunSeesSavedTurns"],
     "Issue 520's reset rule alone (F520b on, F520a off) is not enough: after two refused resumes the lossy replay "
     "still runs the turn on an empty conversation, beside the stored snapshot that it no longer deletes.",
     BRefuse=2, F520a=False)
case("old.520-reset-only-moves-back", "known-bug", "safety", ["Prop_HeadKeepsTurns"],
     "The same, seen as P2: the replayed turn's commit replaces the stored snapshot with a higher version that holds "
     "less.",
     MaxTurn=1, BRefuse=2, F520a=False)
fixed("find.f11-fatal-commit-moves-back", ["Prop_Path_NoFatalOverSnapshot"],
      "F11, fixed by issue 520, when a setup fails too: no lossy replay starts while a snapshot is stored, so no "
      "fatal error is committed over one.",
      "old.520-f11-fatal-commit-moves-back", ["Prop_Path_NoFatalOverSnapshot"],
      "F11 before issue 520, when the replay's own session creation fails too: two refused resumes; the reset's "
      "delete fails (the error is dropped); the creation fails after the SDK made the folder; the activity's common "
      "end commits the fatal error as version 2 over the intact version 1.",
      MaxTurn=1, BRefuse=2, BStore=1, BRt=1)
fix("fix.f1-hydrate-key-refuse", P1,
    "The key check beside a refused resume and a lost lock: a store recovery that restores this turn's own commit "
    "returns its saved result without a second open (wit.recovery-adopts shows that path).",
    MaxTurn=1, BLock=1, BRefuse=1, Fix=["hydrate-key"])
finding("find.f13-deleted-row-active-turn", ["Inv_DeletedRowQuiet"],
        "F13 on main: the delete cancels an attempt that is under way; its turn start lands after the delete and "
        "names an active turn on the deleted row; the cancelled attempt sends no turn end.",
        MaxTurn=1, BDel=1)
fix("fix.f13-del-fence", ALL, "F13 with a turn start that a deleted row refuses.",
    BDel=1, BStop=1, Fix=["del-fence"])
finding("find.f14-stray-stop", ["Inv_StopHitsItsPrompt"],
        "F14 on main: a Stop is accepted for a prompt whose attempts all throw. The give-up records the Stop "
        "as stopped. The turn index did not grow, so the next prompt's turn start finds that outcome and ends the "
        "prompt as stopped, though nobody stopped it.",
        BStore=2, BStop=1)
fix("fix.f14-giveup-index", ALL, "F14 with a give-up that grows the turn index.",
    BStore=2, BStop=1, Fix=["giveup-index"])
fix("fix.f14-giveup-index-new", ALL,
    "The same on a new session: every check holds. The next prompt is then no first turn: it goes through the "
    "lossy replay, with its notice, though nothing was lost (wit.giveup-index-lossy-replay).",
    Head0="none", BStore=2, BStop=1, Fix=["giveup-index"])
finding("find.f16-reopen-drops-unheard-turn", ["Prop_Path_NoUnheardTurnDropped"],
        "F16 on main: a new session. The first prompt's commit lands with its reply lost, the next store call fails, "
        "and the orchestration gives up with no result heard. The turn index stays at the first turn, so the next "
        "prompt starts a fresh conversation, and its first-turn discard deletes what the first prompt saved.",
        Head0="none", BStore=2, BLost=1)
finding("find.f16-before-520-reset-deleted", ["Prop_Path_NoUnheardTurnDropped"],
        "F16 (comparison: the code before issue 520): the same configuration. The second prompt's first-turn reset "
        "deletes what the first prompt saved. The loss is the same on both codes; a delete is left to P1, and P1 "
        "counts only turns that were reported as saved.",
        Head0="none", BStore=2, BLost=1, **OLD520)
finding("find.f16-deleted-session-moves-back", ["Prop_HeadKeepsTurns"],
        "F16 on a session that is deleted while the second prompt's attempt runs: a first turn of a deleted session "
        "discards nothing, so its commit replaces what the first prompt saved with a version that holds less.",
        Head0="none", BStore=2, BLost=1, BDel=1)
fix("fix.f16-giveup-index", ["Prop_Path_NoUnheardTurnDropped"] + P2,
    "F16 with a give-up that grows the turn index: the next prompt is no first turn, restores what the first "
    "prompt saved and goes on from it.",
    Head0="none", BStore=2, BLost=1, Fix=["giveup-index"])
F17 = dict(Reuse0=True, BCrash=1, BStop=1)
finding("find.f17-leftover-folder-of-earlier-use", [FRESH],
        "F17 on main: a reused session id. The worker dies inside the first attempt's restore of the earlier use's "
        "snapshot, between the folder's rename and the marker. The retry runs on the other worker: it discards the "
        "snapshot, starts fresh, and is stopped, so nothing is saved. The next turn on the first worker finds "
        "nothing stored and a folder with no sentinel, trusts it, and runs on the earlier use's conversation.",
        **F17)
finding("find.f17-before-520", [FRESH],
        "F17 (comparison: the code before issue 520): the same configuration and the same end; there the retry's "
        "first-turn reset deletes the snapshot.",
        **F17, **OLD520)
F18 = dict(Head0="none", MaxTurn=1, BLock=1, BRt=3)
finding("find.f18-stale-first-attempt-after-handoff", ["Inv_SavedTurnKept"],
        "F18 on main: an attempt of a new session's first prompt loses its lock before its probe. The prompt's "
        "attempts throw three times (a failed setup or a lost runtime), so the lossy handoff sends a new key at the "
        "same turn index; that attempt saves the turn, and its result is heard. The stale attempt goes on: its "
        "preamble finds that snapshot under another key, the row shows no later turn, and its first-turn discard "
        "deletes the saved turn.",
        **F18)
finding("find.f18-before-520", ["Inv_SavedTurnKept"],
        "F18 (comparison: the code before issue 520): the same configuration; there the stale attempt's first-turn "
        "reset deletes the saved turn, with no condition.",
        **F18, **OLD520)
F15 = dict(Head0="none", BStop=1, BRt=1, BSweep=1, BCrash=1, BCms=1)
finding("find.f15-partial-legacy-restore", ["Inv_RunStartsClean"],
        "F15 on main: a later turn on a worker with no folder has no proof that nothing was saved (one failed CMS "
        "call: the first turn's record is not written, or its read fails); an old-format head appears (a sweep's "
        "upload); the in-place legacy restore dies half way; the folder has no sentinel, so the next attempt "
        "trusts it beside the old-format head and runs on it. Without the failed CMS call this configuration "
        "breaks no check.",
        **F15)
finding("find.f15-junk-stored", ["Inv_StoreClean"], "F15 on main: that turn's commit stores the partial folder.", **F15)
fix("fix.f15-legacy-swap", P3, "F15 with a legacy restore that swaps the folder in, as hydrateSnapshot does.",
    Fix=["legacy-swap"], **F15)

# ── 4. Known bugs on earlier code ────────────────────────────────────────────────────────────────────────────────
OLD317 = dict(F317a=False, F317b=False)
case("old.317-overwrite", "known-bug", "safety", ["Prop_NoLegacyOverVersioned"],
     "Issue 317 before PR 505, on the path that main still has: a restore dies before its marker (a clean folder "
     "with no marker), a later attempt's probe fails, the sweep's probe fails, the upload's probe fails, and the "
     "legacy upload replaces the versioned head.",
     MaxTurn=1, BCrash=1, BStore=3, BSweep=1, **OLD317)
case("old.317-rollback", "known-bug", "safety", ["Inv_SavedTurnKept"],
     "Issue 317, what the user loses: a turn reported as saved is gone after the overwrite.",
     MaxTurn=1, BCrash=1, BStore=3, BSweep=1, **OLD317)
case("old.317-as-filed", "known-bug", "safety", ["Inv_NoBlindOverwrite"],
     "Issue 317 as filed (before the publish guard of #376): a first turn's commit fails on one worker and leaves a "
     "dirty folder with no marker; the retry commits on the other worker; then the first worker's sweep probe and "
     "its upload probe both fail against that versioned head, and the upload replaces it. The configuration supplies the first steps; "
     "the check detects the last three.",
     Head0="none", MaxTurn=1, BStore=3, BSweep=1, F376=False, **OLD317)
case("old.317-as-filed-with-505", "fix", "PASS", ["Inv_NoBlindOverwrite"],
     "The same configuration with PR 505's two items on: the upload stops at its failed probe, so the filed order "
     "never ends in an overwrite. The race of finding F5 (a commit between the upload's probe and its write) is "
     "still there, so the P2 checks are not in this case.",
     Head0="none", MaxTurn=1, BStore=3, BSweep=1, F376=False)
case("old.317-404-absent", "known-bug", "safety", ["Inv_WarmOnlyOnHead"],
     "Issue 317 item 2 before PR 505: a failed probe that reads as absent makes the preamble trust a local folder "
     "that is behind the store.",
     Warm0=True, BStore=1, F317b=False)
case("old.386-late-writeback", "known-bug", "safety", ["Inv_CmsShowsRunningTurn"],
     "Issue 386 before migration 0109: the writeback of the attempt that lost its lock clears the retry's running "
     "turn. No CMS failure and no Stop, so the stale attempt runs no turn end: the writeback is the only way.",
     MaxTurn=1, BLock=1, F386=False)
case("old.329-torn-commit", "known-bug", "safety", ["Inv_StoreClean"],
     "Issue 329 before its fix: a turn whose runtime died is committed with what the dying runtime left.",
     MaxTurn=1, Warm0=True, BRt=1, F329=False)
case("old.329-dead-reuse", "known-bug", "safety", ["Inv_NoDeadWarmReuse"],
     "Issue 329 before its fix: a warm handle whose runtime died is used for a turn.",
     MaxTurn=1, Warm0=True, BRt=1, F329=False)
case("old.329-as-filed", "known-bug", "safety", ["Inv_NoTornThenReuse"],
     "Issue 329 as filed: the runtime dies in the run; the torn turn is committed and its sentinel cleared; the "
     "connection-closed retry comes back to the same worker and uses the dead handle. With one runtime death and "
     "no lost lock the check can fail only on that order; it detects the reuse beside a torn head.",
     MaxTurn=1, Warm0=True, BRt=1, F329=False)
case("old.175-open-controls", "known-bug", "safety", ["Inv_DeleteClosesControls"],
     "Issue 175 before migration 0107: a delete leaves the Stop open.",
     MaxTurn=1, BDel=1, BStop=1, F175=False)

# ── 5. Deliberate faults ─────────────────────────────────────────────────────────────────────────────────────────
# Each fault removes one protection. "own" is the check of the promise it protects. "also" lists every other check
# that is violated in the same configuration: each was run alone, and each has its own case here. The "-others" case
# runs every remaining check and passes.
FAULTS = [
    ("no-adopt", "P1", "Inv_TurnOnce", ["Inv_TurnNotRunOnItself"], dict(MaxTurn=1, BCrash=1),
     "A retry ignores that the store bears its turn's key: after a crash behind the commit it runs the turn again."),
    ("no-cas", "P2", "Prop_HeadKeepsTurns", ["Inv_SavedTurnKept", "Inv_RunSeesSavedTurns", "Inv_WarmOnlyOnHead"],
     dict(Warm0=True, BStale=1),
     "The commit is not version-checked: a turn that ran on an older snapshot overwrites a newer one. The stale "
     "probe is the way in."),
    ("no-store-fence", "P2", "Prop_NoLegacyOverVersioned",
     ["Inv_SavedTurnKept", "Inv_UnsavedReplyRecorded", "Prop_HeadKeepsTurns"],
     dict(MaxTurn=1, BCrash=1, BStore=2, BSweep=1),
     "The legacy upload ignores a versioned head."),
    ("commit-stopped", "P3", "Inv_StoreClean", [], dict(MaxTurn=1, BStop=1),
     "A stopped turn is committed: the store holds a part of a turn that no result accounts for."),
    ("no-sentinel", "P3", "Inv_RunStartsClean", ["Inv_StoreClean", "Inv_WarmOnlyOnHead"], dict(Warm0=True, BStop=1),
     "The turn sentinel is ignored: the next turn runs on the folder of a stopped turn."),
    ("no-wb-fence", "P4", "Inv_CmsShowsRunningTurn", ["Inv_StaleLeavesNewerRow"], dict(BLock=1, Fix=ALLFIX),
     "The writeback has no fence at all, neither the turn high mark nor the attempt id: a stale attempt clears "
     "the running turn of the retry. The proposed fixes are on, so that this is the only hole. With the attempt id "
     "on, the high mark alone is not needed between workers that run the 0109 client, so it is not removed alone."),
    ("warm-no-compare", "P6", "Inv_WarmOnlyOnHead", ["Inv_RunSeesSavedTurns"], dict(Warm0=True),
     "The preamble trusts a clean folder without comparing its marker with the store."),
    ("no-drop-on-hydrate", "P6", "Inv_MemoryIsDir", ["Inv_RunSeesSavedTurns"], dict(Warm0=True),
     "The warm handle survives a restore: the next run starts on memory that is not the folder."),
    ("no-unpub-record", "P7", "Inv_UnsavedReplyRecorded", ["Inv_RunSeesSavedTurns", "Inv_WarmOnlyOnHead"],
     dict(Warm0=True, BStale=1),
     "No record of an unpublished snapshot. The stale probe is the way in."),
    ("no-first-discard", "the reused-id check", FRESH, ["Prop_HeadKeepsTurns"], dict(Reuse0=True, BStop=1),
     "A first turn keeps the snapshot that its preamble found (the first design of issue 520's reset rule: no reset "
     "deletes, and nothing discards). On a reused session id the first turn is stopped and saves nothing; the next "
     "turn restores the earlier use's snapshot and runs on its conversation."),
]
for fault, promise_name, own, also, budget, note in FAULTS:
    case(f"fault.{fault}", "fault", "safety", [own], f"Deliberate fault, breaks {promise_name}. {note}",
         Fault=fault, **budget)
    for x in also:
        case(f"fault.{fault}.breaks.{short(x)}", "fault", "safety", [x],
             f"The same fault in the same configuration also violates {x}.", Fault=fault, **budget)
    case(f"fault.{fault}-others", "fault", "PASS", without([own], also) + ([FRESH] if own != FRESH and budget.get("Reuse0") else []),
         "The same fault: every check passes except " + ", ".join([own] + also) + ", which have their own cases.",
         Fault=fault, **budget)

# ── 6. Witnesses: the scenarios are reachable ────────────────────────────────────────────────────────────────────
def witness(cid, check, note, **over):
    case(cid, "witness", "safety", [check], note, **over)


witness("wit.stale-commit", "W_NoStaleCommit", "An attempt without the lock writes the head.", MaxTurn=1, BLock=1)
witness("wit.adoption", "W_NoAdoption", "A retry adopts the result that an earlier attempt of the turn saved.",
        MaxTurn=1, BCrash=1)
witness("wit.warm-turn", "W_NoWarmTurn", "Two turns run warm on one worker without a restore.", Warm0=True)
witness("wit.legacy-head", "W_NoLegacyHead", "A legacy upload lands (before PR 505).",
        MaxTurn=1, BCrash=1, BStore=3, BSweep=1, **OLD317)
witness("wit.give-up", "W_NoGiveUp", "The orchestration gives up on a prompt.", MaxTurn=1, BErr=2)
witness("wit.stopped", "W_NoStoppedTurn", "A turn ends stopped.", MaxTurn=1, BStop=1)
witness("wit.unpublished-reply", "W_NoUnpublishedReply", "A reply is delivered whose snapshot was superseded.",
        MaxTurn=1, BLock=1, BRt=1)
witness("wit.fenced-writeback", "W_NoFencedWriteback",
        "Migration 0109 refuses a writeback because of its attempt id (the attempt lost its lock and the retry "
        "started).",
        MaxTurn=1, BLock=1)
witness("wit.lossy-replay", "W_NoLossyReplay",
        "A turn runs after a lossy replay: the second prompt of a session that never saved a turn, with no proof of "
        "that (one failed CMS call), finds nothing stored.",
        Head0="none", BStop=1, BCms=1)
witness("wit.open-fail", "W_NoOpenFail",
        "The session's setup fails after its folder exists and before the turn sentinel.",
        Head0="none", MaxTurn=1, BRt=1)
witness("wit.handoff", "W_NoHandoff",
        "The connection-closed retry passes its limit and starts its count again (the lossy handoff). A failed "
        "setup counts as a failed attempt too.",
        MaxTurn=1, Warm0=True, BRt=3)
witness("wit.handoff-returned", "W_NoReturnedHandoff",
        "The handoff at a returned loss, with no failed setup. The earlier losses of the prompt can be thrown.",
        MaxTurn=1, Warm0=True, BRt=3)
witness("wit.handoff-thrown", "W_NoThrownHandoff",
        "The same after three thrown losses and no failed setup: the handoff drops the kept key, and the retry "
        "sends a new one.",
        MaxTurn=1, Warm0=True, BRt=3)
witness("wit.fatal", "W_NoFatal",
        "The lossy replay cannot recreate the session: the session is failed on purpose. The replay starts where "
        "nothing is stored: the second prompt of a session that never saved a turn.",
        Head0="none", BStop=1, BCms=1, BRt=1)
witness("wit.orch-failure", "W_NoOrchFailure", "The orchestration fails on its own CMS write.",
        MaxTurn=1, BCms=1, BErr=2)
witness("wit.fatal-commit", "W_NoFatalCommit",
        "The lossy replay's failed creation leaves a folder, and the fatal error is committed as a snapshot.",
        Head0="none", BStop=1, BCms=1, BRt=1)
witness("wit.recovery-adopts", "W_NoRecoveryAdoption",
        "With the proposed key check, a store recovery finds this turn's own commit and returns its result.",
        MaxTurn=1, BLock=1, BRefuse=1, Fix=["hydrate-key"])
witness("wit.giveup-index-lossy-replay", "W_NoLossyReplay",
        "With the proposed give-up that grows the turn index, the next prompt of a new session runs after a lossy "
        "replay.",
        Head0="none", BStore=2, Fix=["giveup-index"])
witness("wit.520-first-turn-discards", "W_NoFirstDiscard",
        "Issue 520: on a reused session id the first turn discards the snapshot of the earlier use.",
        MaxTurn=1, Reuse0=True)
witness("wit.520-guard-throws", "W_NoGuardThrow",
        "Issue 520: two refused resumes of a saved session; the guard fails the attempt.",
        MaxTurn=1, BRefuse=2)
witness("wit.520-guard-gives-up", "W_NoGuardGiveUp",
        "Issue 520: the guard fails every attempt of a prompt (three refused resumes and a failed store call); the "
        "orchestration gives up, and the store still holds the whole saved conversation.",
        MaxTurn=1, BRefuse=3, BStore=1)
witness("wit.520-reset-keeps", "W_NoResetKeeps",
        "Issue 520: a first turn's stale attempt opens the session after the retry committed, and its reset keeps "
        "that snapshot.",
        Head0="none", MaxTurn=1, BLock=1)
witness("wit.520-lossy-keeps", "W_NoLossyKeeps",
        "Issue 520: a stale attempt's lossy replay, started after its recovery found nothing stored, finds the "
        "retry's snapshot at its open and keeps it.",
        Head0="none", BStop=1, BLock=1, BCms=1, Fix=["hydrate-key"])
witness("wit.fresh-by-design", "W_NoFreshByDesign",
        "A later turn of a session that never saved a turn creates a fresh session and leaves the store alone.",
        Head0="none", BStop=1)

# ── 5. Issue 520's checks on the code that PR 526 (batch 3) merges ───────────────────────────────────────────────
# PR 526 merges issue 466 and the rest of issue 317. In this model those are two mode flags and two proposed fixes.
# The cases above keep them off: they describe 9c9f6f01. These cases run issue 520's checks with all four on. A case
# that names a switch has a twin with only that switch off, which expects the named violation: the switch acts there.
ON526 = dict(F317c=True, F466=True, Fix=["cond-upload", "legacy-swap"])


def merged(cid, checks, note, needs=None, **over):
    case(cid, "merged", "PASS", checks, note + " With the four switches of PR 526 on.", **over, **ON526)
    if needs:
        switch, check, why = needs
        twin = dict(over, **ON526)
        if switch in twin["Fix"]:
            twin["Fix"] = [x for x in twin["Fix"] if x != switch]
        else:
            twin[switch] = False
        case(f"{cid}.without-{switch.lower()}", "merged-twin", "safety", [check],
             f"The configuration of {cid} with {switch} off: {check} is violated ({why}).", **twin)


merged("on526.guard-gives-up-read", ALL,
       "The guard fails every attempt of a prompt (refused resumes and a failed store call) and the orchestration "
       "gives up, beside a client's read: the stored snapshot is kept and the final error stays visible.",
       needs=("F466", "Inv_FailureStaysVisible", "the read hides the final error, finding F10"),
       MaxTurn=1, BRefuse=3, BStore=1, BRead=1)
merged("on526.reuse-sweep", ALL + [FRESH],
       "A reused session id with a saved snapshot of the earlier use, a Stop, an eviction sweep and a failed store "
       "call: the first turn's conditional discard beside a sweep that skips a session whose probe failed (F317c).",
       BStop=1, BSweep=1, BStore=1, **REUSE)
merged("on526.reuse-upload", ALL + [FRESH],
       "A reused session id, a failed setup that leaves a clean folder with no marker, and an eviction sweep that "
       "uploads it in the old format: the first turn's conditional discard beside the conditional old-format upload. "
       "An upload whose probe saw another head than the store holds writes nothing.",
       needs=("cond-upload", "Prop_HeadKeepsTurns", "the old-format upload replaces a saved turn, finding F5"),
       BRt=1, BSweep=1, **REUSE)
merged("on526.reuse-upload-legacy", ALL + [FRESH],
       "The same with an old-format snapshot of the earlier use.",
       Head0="legacy", BRt=1, BSweep=1, **REUSE)


def tla(value):
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, list):
        return "{" + ", ".join(json.dumps(x) for x in value) + "}"
    return json.dumps(value)


def main():
    records, texts = [], []
    for c in CASES:
        consts = dict(MAIN)
        consts.update(c["over"])
        invariants = [x for x in c["checks"] if not x.startswith("Prop_")]
        properties = [x for x in c["checks"] if x.startswith("Prop_")]
        lines = [f"\\* {c['id']}: expected {c['expected']}; {c['group']}", f"SPECIFICATION {c['spec']}", "CONSTANTS"]
        lines += [f"    {name} = {tla(consts[name])}" for name in ORDER]
        if invariants:
            lines += ["INVARIANTS"] + [f"    {x}" for x in invariants]
        if properties:
            lines += ["PROPERTIES"] + [f"    {x}" for x in properties]
        lines.append("CHECK_DEADLOCK " + ("TRUE" if c["deadlock"] else "FALSE"))
        texts.append("\n".join(lines) + "\n")
        records.append({"id": c["id"], "module": "TurnConsistency", "config": c["id"] + ".cfg", "group": c["group"],
                        "expected": c["expected"], "note": c["note"],
                        "budget": {k: v for k, v in c["over"].items()}})
    templates = tlc_cases.attach(records, texts)
    ids = [r["id"] for r in records]
    assert len(set(ids)) == len(ids), "a case id twice"
    tlc_cases.dump_json(os.path.join(HERE, "cases.json"), records, 1)
    tlc_cases.dump_json(os.path.join(HERE, "tlc-templates.json"), templates, 2)
    with open(os.path.join(HERE, "cases.tsv"), "w") as f:
        f.write("".join(f"{r['id']}\t{r['config']}\t{r['module']}\n" for r in records))
    print(f"{len(records)} cases")


if __name__ == "__main__":
    main()
