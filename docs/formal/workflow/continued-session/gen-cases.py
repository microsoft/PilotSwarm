#!/usr/bin/env python3
"""Cases of WfContinuedSession, WfBranchContinuedSession and WfTurnVisit (the continued agent session): writes cases.tsv, cases.json and tlc-templates.json.
Usage: gen-cases.py <bound commit>. The .cfg files are generated from these by run-tlc.sh (../../tlc_cases.py)."""
import json, os, sys
import sys as _sys, os as _os
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", ".."))
import tlc_cases   # docs/formal/tlc_cases.py: the settings (.cfg) are generated from the tables, not committed
H = sys.argv[1] if len(sys.argv) > 1 else "a1772a01"
def b(x): return "TRUE" if x else "FALSE"
def q(x): return f'"{x}"'
def cc(v=3, person="none", stop=True, cancel=True, stopfail=False, failagentsession=0, recover=False,
       recheck=False, stopspawn=False, peragentsession=False, stopend=False, fault="none", seesending=True, endmark=False,
       split=False, checkall=False, fence="none", backstop=False, crash=False, marksplit=False, markfail="none",
       withdraw=False, outbox=False, carry=False, carrydelete="none",
       turnguard=False, markcreating=False, carrynotfound=False, turnfail=False, failreport="none", tofair=True, tfrecover=False,
       splitturn=False, nostopondone=False, sessionendstop=False, allowstall=False, replylimit=False,
       asyncabort=False, acklost=False, reconcile=False, allowloss=False, noteloss=False,
       childwf=False, childwfcancel="none"):
    return dict(V=v, Person=q(person), AllowStop=b(stop), AllowCancel=b(cancel), AllowStopFail=b(stopfail), FailAgentSession=failagentsession,
                RecoverFair=b(recover), SpawnRecheck=b(recheck), RecheckSeesEnding=b(seesending), EndMark=b(endmark), StopBeforeSpawn=b(stopspawn), PerAgentSessionEnd=b(peragentsession),
                StopAtRunEnd=b(stopend), Fault=q(fault), SplitSpawn=b(split), CheckAll=b(checkall), Fence=q(fence),
                Backstop=b(backstop), AllowSpawnCrash=b(crash), MarkSplit=b(marksplit), MarkFail=q(markfail),
                Withdraw=b(withdraw), Outbox=b(outbox), Carry=b(carry), CarryDelete=q(carrydelete),
                TurnGuard=b(turnguard), MarkCreating=b(markcreating), CarryNotFound=b(carrynotfound),
                AllowTurnFail=b(turnfail), FailReport=q(failreport), TimeoutFair=b(tofair), AllowRecover=b(tfrecover),
                SplitTurn=b(splitturn), NoStopOnDone=b(nostopondone), SessionEndStop=b(sessionendstop), AllowStall=b(allowstall),
                ReplyLimit=b(replylimit), AsyncAbort=b(asyncabort), AckLost=b(acklost), Reconcile=b(reconcile), AllowLoss=b(allowloss),
                NoteLoss=b(noteloss), AllowChildWf=b(childwf), ChildWfCancel=q(childwfcancel))
M = "WfContinuedSession"
CORE = ["TypeOK", "Inv_OneLive", "Inv_ResultOwnVisit", "Inv_ReplaceOnlyEnded", "Inv_NoTurnForDecided", "Inv_EndOnce"]
ALL = CORE + ["Inv_PromptNotDropped", "Inv_NoLoudFail", "Inv_NoPromptBehindStaleTurn", "Inv_StopAtRunEnd"]
NOEND = [i for i in ALL if i != "Inv_StopAtRunEnd"]
LIVE = ["Prop_VisitsDecided", "Prop_AllEnded", "Prop_OwedSent"]
FIX = dict(recheck=True, stopspawn=True, peragentsession=True, stopend=True)
IMPL = dict(FIX, seesending=False)   # the fixes as written at a9f60db7 (feeb321e, 6ab43450, 1066e995, d227a0e6)
I = "a9f60db7"
G1B = os.environ.get("G1B_HEAD", "G1B")   # the developer's commit for the G1 residual
IMPL2 = dict(IMPL, endmark=True)
# DRR-1, DRR-2: the code at the G1-residual head with the spawn and a person's end in their separate steps
IMPL3 = dict(IMPL2, split=True, backstop=True, marksplit=True)
D = G1B
DRR1_FIX = "proposed"
DRR2_FIX = "proposed"
DRR1 = os.environ.get("DRR1_HEAD", "DRR1")   # the DRR-1 commit (create fence, every attempt checked, check after the send)
DRR2 = os.environ.get("DRR2_HEAD", "DRR2")   # the DRR-2 commit (the Workflow carries a mark's end)
DRR1B = os.environ.get("DRR1B_HEAD", "DRR1B")   # DRR-1b, the deletion carried (and condition 3, a test)
IMPLD1 = dict(IMPL3, checkall=True, fence="after")
IMPLD2 = dict(IMPLD1, carry=True)
IMPLD3 = dict(IMPLD2, carrydelete="visible")
DRR1C = os.environ.get("DRR1C_HEAD", "DRR1C")   # DRR-1c: the deletion's delete enqueued whatever the status says
IMPLD4 = dict(IMPLD2, carrydelete="queued")
DR2H = os.environ.get("DR2_HEAD", "9b2ca643")      # the code DR2 reviewed (DRR-1c at 9b2ca643)
DR2F = os.environ.get("DR2FIX_HEAD", "DR2FIX")     # the developer's DR2-001 and DR2-003 fixes
IMPLD5 = dict(IMPLD2, carrydelete="queued-race")
IMPLD6 = dict(IMPLD5, turnguard=True, carrynotfound=True)
FIXD1 = dict(IMPL3, checkall=True, fence="both")
FIXD2 = dict(FIXD1, outbox=True)
FIXC = dict(FIXD1, carry=True)   # the coordinator's choice for DRR-2: the Workflow carries a mark's end
SAFE = ALL + ["Inv_NoRevive"]
NOONE = [i for i in SAFE if i != "Inv_OneLive"]
DR2 = ["TypeOK", "Inv_OneLive", "Inv_NoAbandonedLive", "Inv_NoFailOnLive"]
I1B = os.environ.get("I1_BASE", "b79be29d")   # i1: the code before the fix (main when the issue was built)
I1R1 = os.environ.get("I1_R1_HEAD", "4753e1cd")   # i1 before the review R1 fixes (no Stop on done only)
I1INV = ["Inv_NoStopOnActiveDone", "Inv_StopOwnVisit", "Inv_TurnsInOrder", "Inv_EndStopsTurn"]
I1R = dict(IMPL2, splitturn=True, nostopondone=True)                         # the code at I1R1
I1F = dict(I1R, sessionendstop=True, replylimit=True)                          # with the review R1-1 and R1-2 fixes
I1R2 = os.environ.get("I1_R2_HEAD", "0dae9760")   # i1 at review R2 (the R1 fixes)
I1E = dict(I1F, asyncabort=True, acklost=True, allowloss=True)                # review R2's environment: the abort lands later,
                                                                              # an acknowledgement is lost, a session is lost
I1F2 = dict(I1E, reconcile=True)                                               # with the review R2 fixes
I1M = os.environ.get("I1_MERGE_HEAD", "58e4d056")   # the Phase 1 merge head before the design review's a-fixes (D-1, D-2)
I1AF = os.environ.get("I1_AFIX_HEAD", "AFIX")      # the a-fixes commit
I1F3 = dict(I1F2, noteloss=True)                                               # with review D-2: a lost visit is recorded and told
I1MINV = I1INV + ["Inv_NoFalseMemoryClaim", "Inv_LostNotCommitted"]
CASES = [
 # the code as written, where no gap is triggered
 ("cc.safety", "reviewed", "confirmed", "Spec", cc(stopend=True), ALL, [], "PASS", True,
  f"{H}: three visits, stop and cancel, no person action, no failure (the run-end Stop of G5 assumed): one agent session goes on at a time, results bind to their own visit, ends are sent once."),
 ("cc.live", "reviewed", "confirmed", "LiveSpec", cc(), CORE, LIVE, "PASS", True,
  f"{H}: every visit is decided; after the run ends every agent session is ended; an owed end is sent."),
 ("cc.stop", "reviewed", "confirmed", "LiveSpec", cc(cancel=False), NOEND, LIVE, "PASS", True,
  f"{H}: a graceful stop: started visits finish, idle agent sessions are ended, then the run ends."),
 ("cc.cancel", "reviewed", "confirmed", "LiveSpec", cc(stop=False), CORE, LIVE, "PASS", True,
  f"{H}: a cancel decides pending visits; an agent session being created is owed and ended later."),
 ("cc.person-rest", "reviewed", "confirmed", "Spec", cc(person="any"), CORE, [], "PASS", True,
  f"{H}: a person ends or deletes the agent session: one goes on at a time, a replacement only after it ended, results bind to their own visit."),
 ("cc.person-live", "reviewed", "confirmed", "LiveSpec", cc(person="any"), CORE, LIVE, "PASS", True,
  f"{H}: with a person's end or delete, every visit is still decided and every agent session ended."),
 ("cc.late-reply-binding", "reviewed", "confirmed", "Spec", cc(stopfail=True), CORE, [], "PASS", True,
  f"{H}: a visit's turn runs on after its visit was decided (time limit, Stop not sent): its result is refused, never taken by the next visit."),
 # G1
 ("finding.g1-silent", "reviewed", "finding", "Spec", cc(person="delete"), ["Inv_PromptNotDropped"], [], "safety", False,
  f"G1 at {H}: the visit's agent session is chosen at admission and frozen; deleted before the spawn, it is brought back as a row that says running and the prompt is dropped; the visit waits out its time limit."),
 ("finding.g1-loud", "reviewed", "finding", "Spec", cc(person="end"), ["Inv_NoLoudFail"], [], "safety", False,
  f"G1 at {H}: ended before the spawn, the agent session refuses the prompt; the spawn retries about 31 minutes, then the visit fails unavailable."),
 ("fix.g1-recheck", "proposal", "proposed-fix", "Spec", cc(person="any", recheck=True, stopend=True), ALL, [], "PASS", True,
  "G1 fix: the spawn checks the frozen agent session before it sends; an ended or deleted one fails the visit at once."),
 # G2
 ("finding.g2-stale-turn", "reviewed", "finding", "Spec", cc(stopfail=True), ["Inv_NoPromptBehindStaleTurn"], [], "safety", False,
  f"G2 at {H}: a visit's cycle Stop fails past its retries; nothing sends it again during the run; the next visit's prompt waits behind the old turn."),
 ("fix.g2-stop-before-spawn", "proposal", "proposed-fix", "LiveSpec", cc(stopfail=True, stopspawn=True, stopend=True), ALL, LIVE, "PASS", True,
  "G2 fix: the next visit's spawn first sends the earlier visit's Stop again."),
 # G3
 ("finding.g3-other-chat", "reviewed", "finding", "LiveSpec", cc(person="end", failagentsession=1), CORE, ["Prop_OthersEnded"], "liveness", False,
  f"G3 at {H}: the first agent session's end fails past every retry; the loop stops there, so the replacement session is never ended."),
 ("limit.g3-failed-chat", "reviewed", "design-limit", "LiveSpec", cc(failagentsession=1, peragentsession=True), CORE, ["Prop_AllEnded"], "liveness", False,
  "The agent session whose end fails past every retry stays open until a person runs recover (recover is on request)."),
 ("fix.g3-per-chat", "proposal", "proposed-fix", "LiveSpec", cc(person="end", failagentsession=1, peragentsession=True, recover=True), CORE, ["Prop_OthersEnded", "Prop_AllEnded"], "PASS", True,
  "G3 fix: each agent session's end is tried on its own; the others are ended; a recover ends the failed one."),
 # G5
 ("finding.g5-no-stop-at-end", "reviewed", "finding", "Spec", cc(stop=False), ["Inv_StopAtRunEnd"], [], "safety", False,
  f"G5 at {H}: a run cancelled during a visit's turn sends no Stop; the end command waits for the turn's natural end."),
 ("fix.g5-stop-at-end", "proposal", "proposed-fix", "Spec", cc(stop=False, stopend=True), ALL, [], "PASS", True,
  "G5 fix: the visit's end at the run's end also stops its running turn."),
 # all fixes together
 ("fix.all", "proposal", "proposed-fix", "LiveSpec", cc(person="any", stopfail=True, failagentsession=0, **FIX), ALL, LIVE, "PASS", True,
  "Every proposed fix together, with a person's action and failing Stops."),
 # implementation: the fixes as written, bound to a9f60db7
 ("impl.cc-safety", "impl", "confirmed", "Spec", cc(person="delete", stopfail=True, **IMPL), ALL, [], "PASS", True,
  f"{I}: every fix, a person's delete, failing Stops: one agent session at a time, results bound, no prompt dropped, no 31-minute wait, no prompt behind a stale turn, the run's end stops a running turn."),
 ("impl.cc-live", "impl", "confirmed", "LiveSpec", cc(person="any", stopfail=True, **IMPL), CORE, LIVE, "PASS", True,
  f"{I}: with a person's end or delete and failing Stops, every visit is decided and every agent session ended."),
 ("impl.cc-g1", "impl", "confirmed", "Spec", cc(person="any", **IMPL), ["TypeOK", "Inv_NoLoudFail", "Inv_ReplaceOnlyEnded", "Inv_OneLive"], [], "PASS", True,
  f"G1 at {I} (feeb321e): an agent session ended or deleted after admission fails the visit at once; the next visit gets a replacement."),
 ("impl.cc-g1-deleted", "impl", "confirmed", "Spec", cc(person="delete", **IMPL), ["TypeOK", "Inv_PromptNotDropped"], [], "PASS", True,
  f"G1 at {I}: a deleted agent session gets no prompt and is not brought back."),
 ("limit.cc-g1-end-during-turn", "impl", "design-limit", "Spec", cc(person="end", **IMPL), ["Inv_PromptNotDropped"], [], "safety", False,
  f"Prediction at {I}: a person ends the agent session while a turn runs; the status stays Running until that turn ends, so the next visit's prompt is sent and then dropped when the end lands; the visit waits out its time limit."),
 # implementation of the G1 residual fix: a person's end is recorded before its command
 ("impl.cc-g1b-end-during-turn", "impl", "confirmed", "Spec", cc(person="end", **IMPL2), ["TypeOK", "Inv_PromptNotDropped", "Inv_OneLive", "Inv_ReplaceOnlyEnded"], [], "PASS", True,
  f"{G1B}: a person ends the agent session while a turn runs; the end is recorded before its command, so the next visit gets a replacement (or fails at once) and no prompt is dropped."),
 ("impl.cc-g1b-safety", "impl", "confirmed", "Spec", cc(person="any", stopfail=True, **IMPL2), ALL, [], "PASS", True,
  f"{G1B}: every fix, a person's end or delete, failing Stops: all safety properties."),
 ("impl.cc-g1b-live", "impl", "confirmed", "LiveSpec", cc(person="any", stopfail=True, **IMPL2), CORE, LIVE, "PASS", True,
  f"{G1B}: every visit decided, every agent session ended, owed ends sent."),
 ("impl.cc-g2", "impl", "confirmed", "LiveSpec", cc(stopfail=True, **IMPL), ALL, LIVE, "PASS", True,
  f"G2 at {I} (6ab43450): an earlier visit's Stop that failed is sent again before the next prompt, and at the run's end."),
 ("impl.cc-g3", "impl", "confirmed", "LiveSpec", cc(person="end", failagentsession=1, recover=True, **IMPL), CORE, ["Prop_OthersEnded", "Prop_AllEnded"], "PASS", True,
  f"G3 at {I} (d227a0e6): each agent session's end is tried on its own; the others are ended; a recover ends the failed one."),
 ("impl.cc-g5", "impl", "confirmed", "Spec", cc(stop=False, **IMPL), ALL, [], "PASS", True,
  f"G5 at {I} (1066e995): a run cancelled during a visit's turn stops that turn."),
 ("wit.cc-recheck-fails-visit", "impl", "witness", "Spec", cc(person="any", **IMPL), ["W_NoRecheckFail"], [], "safety", True,
  f"{I}: the spawn's check fails a visit whose agent session ended after admission."),
 # DRR-1: the spawn's check is a read, not a fence
 ("limit.cc-drr1-delete-after-check", "impl", "design-limit", "Spec", cc(v=2, person="delete", **IMPL3), ["TypeOK", "Inv_NoRevive"], [], "safety", False,
  f"DRR-1 at {D}: a person deletes the agent session after the spawn's check and before the child create; the create's upsert brings the deleted row back."),
 ("limit.cc-drr1-retry-revives", "impl", "design-limit", "Spec", cc(v=1, person="delete", crash=True, **IMPL3), ["TypeOK", "Inv_NoRevive"], [], "safety", False,
  f"DRR-1 at {D}: a first visit's attempt creates its agent session and fails before it is recorded; a person deletes the session; the retry is not checked and its create brings the row back."),
 ("limit.cc-drr1-end-after-check", "impl", "design-limit", "Spec", cc(v=2, person="end", stopfail=True, crash=True, **IMPL3), ["TypeOK", "Inv_PromptNotDropped", "Inv_NoLoudFail"], [], "safety", False,
  f"DRR-1 at {D}: a person ends the agent session after the spawn's check; the prompt is sent to an ended session (refused, the spawn retries) or queued behind the end (dropped)."),
 ("fix.cc-drr1-create-norevive", "proposal", "proposed-fix", "Spec", cc(v=2, person="delete", crash=True, stopfail=True, **dict(IMPL3, checkall=True, fence="create")), ["TypeOK", "Inv_NoRevive", "Inv_PromptNotDropped"], [], "PASS", True,
  f"DRR-1 fix ({DRR1_FIX}), the create part: a create refuses a deleted row without reviving it; every attempt is checked."),
 ("limit.cc-drr1-create-then-end", "proposal", "design-limit", "Spec", cc(v=2, person="end", stopfail=True, crash=True, **dict(IMPL3, checkall=True, fence="create")), ["TypeOK", "Inv_PromptNotDropped", "Inv_NoLoudFail"], [], "safety", False,
  f"DRR-1 fix ({DRR1_FIX}) with the create fenced but not the send: an end between the create and the send still meets the prompt."),
 ("fix.cc-drr1-fence", "proposal", "proposed-fix", "Spec", cc(v=2, person="any", stopfail=True, crash=True, **FIXD1), SAFE, [], "PASS", True,
  f"DRR-1 fix ({DRR1_FIX}): the create refuses a tombstone and the send is fenced with its check; every attempt checked: no revival, no prompt dropped, no 31-minute wait."),
 ("fix.cc-drr1-live", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="any", stopfail=True, crash=True, **FIXD1), CORE + ["Inv_NoRevive"], LIVE, "PASS", True,
  f"DRR-1 fix ({DRR1_FIX}): every visit decided, every agent session ended, owed ends sent."),
 # DRR-2: the end mark commits before its command
 ("cc.drr2-no-fail", "proposal", "confirmed", "Spec", cc(v=2, person="end", **FIXD1), DR2 + NOONE, [], "PASS", True,
  f"DRR-2 at {D} (with the DRR-1 fence): the mark before the command alone leaves no agent session abandoned and fails no visit on a live one."),
 ("limit.cc-drr2-throw", "impl", "design-limit", "Spec", cc(v=2, person="end", markfail="throw", **FIXD1), DR2, [], "safety", False,
  f"DRR-2 at {D}: the end's command fails after its mark; the mark stays; the next visit replaces a live agent session (abandoned) or fails at once on it."),
 ("limit.cc-drr2-throw-withdraw", "proposal", "design-limit", "Spec", cc(v=2, person="end", markfail="throw", withdraw=True, **FIXD1), DR2, [], "safety", False,
  "DRR-2 with a withdrawal on a thrown command: between the mark and its withdrawal a visit can still replace the live agent session or fail on it."),
 ("limit.cc-drr2-crash", "impl", "design-limit", "Spec", cc(v=2, person="end", markfail="crash", withdraw=True, **FIXD1), DR2, [], "safety", False,
  f"DRR-2 at {D}: the process stops after the mark; no command, no withdrawal: the agent session stays live and is abandoned for the rest of the run."),
 ("cc.drr2-crash-prompt", "impl", "confirmed", "Spec", cc(v=3, person="end", markfail="crash", stopfail=True, **FIXD1), NOONE, [], "PASS", True,
  f"DRR-2 at {D} (with the DRR-1 fence): the crash window drops no prompt, makes no visit wait out the spawn retries, and revives nothing."),
 ("cc.drr2-crash-live", "impl", "confirmed", "LiveSpec", cc(v=3, person="end", markfail="crash", stopfail=True, **FIXD1), [i for i in CORE if i != "Inv_OneLive"], LIVE, "PASS", True,
  f"DRR-2 at {D} (with the DRR-1 fence): after a crash window every visit is decided and the abandoned agent session is ended by the run's end."),
 ("fix.cc-drr2-outbox", "proposal", "proposed-fix", "Spec", cc(v=2, person="end", markfail="crash", stopfail=True, **FIXD2), DR2 + NOONE, [], "PASS", True,
  f"DRR-2 fix ({DRR2_FIX}), a durable outbox: the end command is sent after a crash; no agent session is abandoned and no visit fails on a live one."),
 ("fix.cc-drr2-outbox-throw", "proposal", "proposed-fix", "Spec", cc(v=2, person="end", markfail="throw", **FIXD2), DR2 + NOONE, [], "PASS", True,
  f"DRR-2 fix ({DRR2_FIX}), a durable outbox: the end command is sent after its enqueue failed."),
 ("fix.cc-drr2-outbox-live", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="any", markfail="crash", stopfail=True, **FIXD2), CORE, LIVE, "PASS", True,
  f"DRR-2 fix ({DRR2_FIX}): every visit decided, every agent session ended, owed ends sent."),
 ("fix.cc-drr2-carry-throw", "proposal", "proposed-fix", "Spec", cc(v=3, person="end", markfail="throw", stopfail=True, **FIXC), DR2 + NOONE, [], "PASS", True,
  f"DRR-2 fix ({DRR2_FIX}), the Workflow carries the end: the person's command failed; a visit that acts on the mark first queues its end, so no agent session is abandoned and no visit fails on a live one."),
 ("fix.cc-drr2-carry-crash", "proposal", "proposed-fix", "Spec", cc(v=3, person="end", markfail="crash", stopfail=True, **FIXC), DR2 + NOONE, [], "PASS", True,
  f"DRR-2 fix ({DRR2_FIX}), the Workflow carries the end after a crash between the mark and the command."),
 ("fix.cc-drr2-carry-live", "proposal", "proposed-fix", "LiveSpec", cc(v=3, person="any", markfail="crash", stopfail=True, **FIXC), CORE, LIVE, "PASS", True,
  f"DRR-2 fix ({DRR2_FIX}), the Workflow carries the end: every visit decided, every agent session ended, owed ends sent."),
 ("wit.cc-drr2-carried", "proposal", "witness", "Spec", cc(v=2, person="end", markfail="crash", **FIXC), ["W_NoCarry"], [], "safety", True,
  "A Workflow step carries a person's end whose command was lost."),
 # implementation of DRR-1 and DRR-2
 ("impl.cc-drr1-fence", "impl", "confirmed", "Spec", cc(v=2, person="any", stopfail=True, crash=True, **IMPLD1), SAFE, [], "PASS", True,
  f"DRR-1 at {DRR1}: the create refuses a deleted row (locked), every attempt is checked, and the check after the send decides the visit: no revival, no prompt dropped, no 31-minute wait."),
 ("impl.cc-drr1-live", "impl", "confirmed", "LiveSpec", cc(v=2, person="any", stopfail=True, crash=True, **IMPLD1), CORE + ["Inv_NoRevive"], LIVE, "PASS", True,
  f"DRR-1 at {DRR1}: every visit decided, every agent session ended, owed ends sent."),
 ("limit.cc-drr1-orphan-run", "impl", "design-limit", "Spec", cc(v=1, person="delete", **IMPLD2), ["TypeOK", "Inv_NoOrphanRun"], [], "safety", False,
  f"At {DRR2}: a person deletes a just-created agent session (row, no orchestration yet) between the create and the send; the send starts its orchestration, and the check after the send decides the visit but leaves that orchestration running."),
 ("fix.cc-drr1-carry-delete", "proposal", "proposed-fix", "Spec", cc(v=2, person="delete", crash=True, stopfail=True, carrydelete="owed", **IMPLD2), ["TypeOK", "Inv_NoOrphanRun", "Inv_NoRevive", "Inv_PromptNotDropped", "Inv_NoLoudFail"], [], "PASS", True,
  "Proposed (DRR-1b with the owed look): when the check after the send finds the session deleted, it ends an orchestration the send started, also when that start does not read as existing yet (the attempt retries until it does)."),
 ("impl.cc-drr2-carry-throw", "impl", "confirmed", "Spec", cc(v=3, person="end", markfail="throw", stopfail=True, **IMPLD2), DR2 + NOONE, [], "PASS", True,
  f"DRR-2 at {DRR2}: the person's command failed after its mark; the Workflow carries the end when it acts on the mark."),
 ("impl.cc-drr2-carry-crash", "impl", "confirmed", "Spec", cc(v=3, person="end", markfail="crash", stopfail=True, **IMPLD2), DR2 + NOONE, [], "PASS", True,
  f"DRR-2 at {DRR2}: the asker's process stopped after the mark; the Workflow carries the end."),
 ("impl.cc-drr2-carry-live", "impl", "confirmed", "LiveSpec", cc(v=3, person="any", markfail="crash", stopfail=True, **IMPLD2), CORE, LIVE, "PASS", True,
  f"DRR-2 at {DRR2}: every visit decided, every agent session ended, owed ends sent."),
 ("impl.cc-drr-safety", "impl", "confirmed", "Spec", cc(v=2, person="any", markfail="crash", stopfail=True, crash=True, **IMPLD2), DR2 + NOONE, [], "PASS", True,
  f"{DRR2}: DRR-1 and DRR-2 together, a person's end or delete, a lost command, a crashed spawn attempt, failing Stops: all safety properties."),
 # liveness at reduced size (the full-size cases above did not finish within 600 s in cc5d)
 ("fix.cc-drr1-live-n", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="delete", crash=True, **FIXD1), CORE + ["Inv_NoRevive"], LIVE, "PASS", True,
  "fix.cc-drr1-live reduced: a person's delete, a crashed spawn attempt, no failing Stops."),
 ("cc.drr2-crash-live-n", "impl", "confirmed", "LiveSpec", cc(v=2, person="end", markfail="crash", **FIXD1), [i for i in CORE if i != "Inv_OneLive"], LIVE, "PASS", True,
  "cc.drr2-crash-live reduced: two visits, no failing Stops."),
 ("fix.cc-drr2-carry-live-n", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="end", markfail="crash", **FIXC), CORE, LIVE, "PASS", True,
  "fix.cc-drr2-carry-live reduced: two visits, a person's end, no failing Stops."),
 ("impl.cc-drr1-live-n", "impl", "confirmed", "LiveSpec", cc(v=2, person="delete", crash=True, **IMPLD1), CORE + ["Inv_NoRevive"], LIVE, "PASS", True,
  f"impl.cc-drr1-live reduced ({DRR1}): a person's delete, a crashed spawn attempt, no failing Stops."),
 ("impl.cc-drr2-carry-live-n", "impl", "confirmed", "LiveSpec", cc(v=2, person="end", markfail="crash", **IMPLD2), CORE, LIVE, "PASS", True,
  f"impl.cc-drr2-carry-live reduced ({DRR2}): two visits, a person's end, no failing Stops."),
 # DRR-1b: the deletion carried by the check after the send
 ("limit.cc-drr1b-start-not-visible", "impl", "design-limit", "Spec", cc(v=1, person="delete", **IMPLD3), ["TypeOK", "Inv_NoOrphanRun"], [], "safety", False,
  f"At {DRR1B}: the check after the send finds the just-created session deleted; the start the send queued does not read as existing yet (NotFound), so the deletion is not carried and the orchestration runs on."),
 ("impl.cc-drr1b-orphan-ended", "impl", "confirmed", "LiveSpec", cc(v=2, person="delete", crash=True, **IMPLD3), CORE + ["Inv_NoRevive"], ["Prop_OrphanEnded"] + LIVE, "PASS", True,
  f"{DRR1B}: such an orchestration is ended at the latest by the run's end (endContinuedSessionLocked reads its status)."),
 ("impl.cc-drr1b-safety", "impl", "confirmed", "Spec", cc(v=2, person="any", markfail="crash", stopfail=True, crash=True, **IMPLD3), DR2 + NOONE, [], "PASS", True,
  f"{DRR1B}: DRR-1, DRR-1b and DRR-2 together: all safety properties but the orphan."),
 ("impl.cc-drr1b-live-n", "impl", "confirmed", "LiveSpec", cc(v=2, person="end", markfail="crash", **IMPLD3), CORE, LIVE, "PASS", True,
  f"{DRR1B}: every visit decided, every agent session ended, owed ends sent (two visits, a person's end)."),
 # DRR-1c: the delete enqueued behind the queued start
 ("impl.cc-drr1c-no-orphan", "impl", "confirmed", "Spec", cc(v=2, person="delete", crash=True, stopfail=True, **IMPLD4), ["TypeOK", "Inv_NoOrphanRun", "Inv_NoRevive", "Inv_PromptNotDropped", "Inv_NoLoudFail"], [], "PASS", True,
  f"{DRR1C}: the check after the send enqueues the deletion's delete even when the start does not read as existing yet; it is delivered with the start, before any turn."),
 ("impl.cc-drr1c-safety", "impl", "confirmed", "Spec", cc(v=2, person="any", markfail="crash", stopfail=True, crash=True, **IMPLD4), DR2 + NOONE + ["Inv_NoOrphanRun"], [], "PASS", True,
  f"{DRR1C}: DRR-1, DRR-1c and DRR-2 together: all safety properties."),
 ("impl.cc-drr1c-live-n", "impl", "confirmed", "LiveSpec", cc(v=2, person="delete", crash=True, **IMPLD4), CORE + ["Inv_NoRevive", "Inv_NoOrphanRun"], LIVE, "PASS", True,
  f"{DRR1C}: every visit decided, every agent session ended, owed ends sent (two visits, a person's delete)."),
 ("limit.cc-drr1c-clock-skew", "impl", "design-limit", "Spec", cc(v=1, person="delete", **dict(IMPLD4, carrydelete="queued-skew")), ["TypeOK", "Inv_NoOrphanRun"], [], "safety", False,
  f"{DRR1C}: when the event becomes visible before the start (hosts' clocks apart), it is fetched alone and dropped; the orchestration runs on."),
 ("impl.cc-drr1c-skew-ended", "impl", "confirmed", "LiveSpec", cc(v=2, person="delete", crash=True, **dict(IMPLD4, carrydelete="queued-skew")), CORE, ["Prop_OrphanEnded"] + LIVE, "PASS", True,
  f"{DRR1C}: even then the run's end ends it."),
 # DR2-001: the carried delete is queued behind the start and the prompt
 ("limit.cc-dr2-001-turn-before-delete", "impl", "design-limit", "Spec", cc(v=1, person="delete", **IMPLD5), ["TypeOK", "Inv_NoTurnOnDeleted"], [], "safety", False,
  f"DR2-001 at {DR2H}: a person deletes a just-created agent session before its send; the send queues the start and the prompt, the check after it queues the delete; a worker fetches the start and the prompt first and runs a model turn on the deleted session."),
 ("fix.cc-dr2-001-turn-guard", "impl", "confirmed", "Spec", cc(v=2, person="delete", crash=True, stopfail=True, **IMPLD6), ["TypeOK", "Inv_NoTurnOnDeleted", "Inv_NoRevive", "Inv_PromptNotDropped", "Inv_NoLoudFail"], [], "PASS", True,
  f"DR2-001 fix ({DR2F}): a turn's admission reads the row's deletion first; a deleted session runs no model turn and ends."),
 ("fix.cc-dr2-001-guard-skew", "impl", "confirmed", "Spec", cc(v=2, person="delete", crash=True, **dict(IMPLD6, carrydelete="queued-skew")), ["TypeOK", "Inv_NoTurnOnDeleted"], [], "PASS", True,
  f"DR2-001 fix ({DR2F}): the guard also covers a delete fetched alone and dropped (hosts' clocks apart)."),
 ("fix.cc-dr2-001-live-n", "impl", "confirmed", "LiveSpec", cc(v=2, person="delete", crash=True, **IMPLD6), CORE + ["Inv_NoRevive", "Inv_NoTurnOnDeleted"], ["Prop_OrphanEnded"] + LIVE, "PASS", True,
  f"DR2-001 fix ({DR2F}): every orchestration on a deleted session ends; every visit decided; every agent session ended."),
 # DR2-003: carryMarkedEnd skips NotFound
 ("limit.cc-dr2-003-mark-notfound", "impl", "design-limit", "Spec", cc(v=2, person="end", markfail="crash", markcreating=True, **IMPLD5), DR2, [], "safety", False,
  f"DR2-003 at {DR2H}: a parent's end is marked on an agent session whose start does not read as existing yet and its command is lost; the Workflow acts on the mark but carries nothing (NotFound), so the session goes on beside its replacement or a visit fails on it."),
 ("fix.cc-dr2-003-carry-notfound", "impl", "confirmed", "Spec", cc(v=2, person="end", markfail="crash", markcreating=True, **IMPLD6), DR2 + ["Inv_NoTurnOnDeleted"], [], "PASS", True,
  f"DR2-003 fix ({DR2F}): the marked end is queued to a session that reads NotFound too."),
 ("fix.cc-dr2-safety", "impl", "confirmed", "Spec", cc(v=2, person="any", markfail="crash", markcreating=True, stopfail=True, crash=True, **IMPLD6), DR2 + NOONE + ["Inv_NoTurnOnDeleted"], [], "PASS", True,
  f"{DR2F}: every DRR and DR2 fix together: all safety properties."),
 ("impl.cc-final-live", "impl", "confirmed", "LiveSpec", cc(v=2, person="any", markfail="crash", markcreating=True, crash=True, **IMPLD6), CORE + ["Inv_NoRevive", "Inv_NoTurnOnDeleted"], ["Prop_OrphanEnded"] + LIVE, "PASS", True,
  f"{DR2F}: every DRR and DR2 fix, a person's or a parent's end or delete, a lost command, a crashed spawn attempt: every visit decided, every agent session ended, owed ends sent, no orchestration left on a deleted session."),
 # tf1 (2026-11-10): a turn that fails terminally (its retries spent). The code before the fix sends no report, and
 # the visit waits for its time limit; the fix reports the failure and the store decides the turn's own visit
 # execution_failed while it is pending. TimeoutFair = FALSE: liveness must not rest on the time limit. Base: the
 # G1-G5 fixes and the end mark (IMPL2); the spawn as one step.
 ("tf.cc-turn-fails-waits", "reviewed", "finding", "LiveSpec", cc(v=2, turnfail=True, tofair=False, **IMPL2), CORE, ["Prop_FailedVisitDecided"], "liveness", True,
  "tf1 finding (the code before the fix): a visit whose turn failed terminally is never reported; without its time limit it stays pending."),
 ("tf.cc-turn-fails", "proposal", "proposed-fix", "LiveSpec", cc(v=2, turnfail=True, failreport="fix", tofair=False, **IMPL2), CORE, ["Prop_FailedVisitDecided"], "PASS", True,
  "tf1 fix: the failure report decides the turn's own visit execution_failed, without its time limit."),
 ("tf.cc-turn-fails-safety", "proposal", "proposed-fix", "Spec", cc(person="any", stopfail=True, turnfail=True, failreport="fix", **IMPL2), ALL, [], "PASS", True,
  "tf1 fix: every safety property with failing turns, a person's end or delete and failing Stops (a report decides only its own pending visit)."),
 ("tf.cc-turn-fails-live", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="any", stopfail=True, turnfail=True, failreport="fix", **IMPL2), CORE, LIVE + ["Prop_FailedVisitDecided"], "PASS", True,
  "tf1 fix: every visit decided, every agent session ended, owed ends sent, with failing turns."),
 ("tf.cc-stale-turn-fails", "proposal", "proposed-fix", "Spec", cc(stopfail=True, turnfail=True, failreport="fix", **IMPL2), ["TypeOK", "Inv_ResultOwnVisit", "Inv_NoPromptBehindStaleTurn"], [], "PASS", True,
  "tf1 fix: a decided visit's turn whose Stop failed (G2) fails terminally; its report changes nothing, and the next visit is not decided by it."),
 ("fault.cc-report-binds-newest", "deliberate", "deliberate", "Spec", cc(stopfail=True, turnfail=True, failreport="binds-newest", **IMPL2), ["Inv_ResultOwnVisit"], [], "safety", False,
  "A failure report that decides the session's newest pending visit: a stale turn's failure decides the next visit."),
 ("wit.cc-turn-fail-decided", "proposal", "witness", "Spec", cc(v=2, turnfail=True, failreport="fix", **IMPL2), ["W_NoFailDecided"], [], "safety", True,
  "tf1 fix: a failure report decides a visit execution_failed."),
 ("tf.cc-turn-fails-recovers", "proposal", "proposed-fix", "LiveSpec", cc(v=2, turnfail=True, failreport="fix", tfrecover=True, **IMPL2), CORE, LIVE + ["Prop_FailedVisitDecided"], "PASS", True,
  "tf1 fix with a later successful turn that drops an owed report (d3230de4): the visit is still decided, by the report, the agent's result or its time limit."),
 ("limit.cc-turn-fails-recovered-no-timeout", "proposal", "design-limit", "LiveSpec", cc(v=2, turnfail=True, failreport="fix", tfrecover=True, tofair=False, **IMPL2), CORE, ["Prop_FailedVisitDecided"], "liveness", True,
  "Design limit: after a dropped report, a visit the agent does not complete is left to its time limit (here not forced)."),
 ("wit.cc-dropped-then-result", "proposal", "witness", "Spec", cc(v=2, turnfail=True, failreport="fix", tfrecover=True, **IMPL2), ["W_NoDroppedThenResult"], [], "safety", True,
  "After a dropped report, the agent completes the visit in the successful turn."),
 ("wit.cc-dropped-then-timeout", "proposal", "witness", "Spec", cc(v=2, turnfail=True, failreport="fix", tfrecover=True, **IMPL2), ["W_NoDroppedThenTimeout"], [], "safety", True,
  "After a dropped report, the visit's time limit decides it."),
 ("wit.cc-reuse-after-fail", "proposal", "witness", "Spec", cc(v=2, turnfail=True, failreport="fix", **IMPL2), ["W_NoReuseAfterFail"], [], "safety", True,
  "tf1 fix: the next visit reuses the agent session whose turn failed (coordinator decision: no replacement)."),
 # i1 (2026-11-27, issue I1): the agent's result (complete_workflow_node) and its turn's end are two steps (SplitTurn): the
 # turn goes on to write its reply. The code before the fix sends that turn a Stop at the visit's end, and a stopped turn
 # commits nothing; the fix sends no Stop for a visit its agent completed while the run is active (NoStopOnDone). The next
 # visit's prompt waits behind the turn. Base: the G1-G5 fixes and the end mark (IMPL2), the spawn as one step, as tf1.
 # Review R1 of i1: the session's end stops the turn still running (SessionEndStop, R1-1) and a reported reply has a limit
 # (ReplyLimit, R1-2); AllowStall lets a reported turn never finish by itself.
 ("i1.cc-done-turn-stopped", "reviewed", "finding", "Spec", cc(v=2, splitturn=True, **IMPL2), ["TypeOK", "Inv_NoStopOnActiveDone"], [], "safety", False,
  f"i1 finding at {I1B}: the visit's end stops the turn that reported its result while it writes its reply; the stopped turn commits nothing, so the next visit does not remember it."),
 ("i1.cc-end-behind-turn", "reviewed", "finding", "Spec", cc(v=2, **I1R), ["TypeOK", "Inv_EndStopsTurn"], [], "safety", False,
  f"Review R1-1 at {I1R1}: a completed visit's end sends no Stop; when the run then ends, the session's end command waits behind that turn's reply."),
 ("i1.cc-stalled-reply", "reviewed", "finding", "LiveSpec", cc(v=2, allowstall=True, tofair=False, **dict(I1R, sessionendstop=True)), CORE, ["Prop_PromptTaken"], "liveness", True,
  f"Review R1-2 at {I1R1} (with R1-1): a reply that never ends after the report keeps the next visit's prompt queued while the run goes on (time limits not forced)."),
 ("i1.fix-safety", "proposal", "proposed-fix", "Spec", cc(person="any", stopfail=True, **I1F), ALL + I1INV, [], "PASS", True,
  "i1 fix: no Workflow Stop ends a completed visit's turn while the run is active; a Stop ends only a turn of its own visit; a session's turns run in visit order; the session's end stops a turn still running; every earlier property holds (three visits, a person's end or delete, failing Stops)."),
 ("i1.fix-live", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="any", stopfail=True, **I1F), CORE + I1INV, LIVE + ["Prop_PromptTaken"], "PASS", True,
  "i1 fix: every visit decided, every agent session ended, owed ends sent, every queued prompt taken, with a completed visit's turn left to finish its reply."),
 ("i1.fix-stalled-reply", "proposal", "proposed-fix", "LiveSpec", cc(v=2, allowstall=True, tofair=False, **I1F), CORE + I1INV, ["Prop_PromptTaken"], "PASS", True,
  "Review R1-2 fix: a reply that never ends by itself is ended by the reply limit, and the queued prompt is taken (time limits not forced)."),
 ("i1.fix-turn-fails", "proposal", "proposed-fix", "Spec", cc(stopfail=True, turnfail=True, failreport="fix", **I1F), ALL + I1INV, [], "PASS", True,
  "i1 fix with tf1: turns that fail terminally, before or after their report; every safety property."),
 ("i1.fix-turn-fails-live", "proposal", "proposed-fix", "LiveSpec", cc(v=2, turnfail=True, failreport="fix", **I1F), CORE + I1INV, LIVE + ["Prop_FailedVisitDecided"], "PASS", True,
  "i1 fix with tf1: every visit decided (a failed turn's visit by its report), every agent session ended."),
 ("i1.fault-stop-unfenced", "deliberate", "deliberate", "Spec", cc(v=2, fault="stop-unfenced", **I1F), ["Inv_StopOwnVisit"], [], "safety", False,
  "Without the turn-to-visit fence, the Stop of the next visit (its time limit) ends the completed visit's turn, which is still writing its reply."),
 ("i1.wit-done-committed", "proposal", "witness", "Spec", cc(v=2, **I1F), ["W_NoDoneCommitted"], [], "safety", True,
  "i1 fix: a completed visit's turn ends by itself and commits its memory."),
 ("i1.wit-ran-after-done", "proposal", "witness", "Spec", cc(v=2, **I1F), ["W_NoRanAfterDone"], [], "safety", True,
  "i1 fix: the next visit's prompt is sent while the completed visit's turn still runs, waits, and then runs its own turn."),
 ("i1.wit-ran-with-memory", "proposal", "witness", "Spec", cc(v=2, **I1F), ["W_NoRanWithMemory"], [], "safety", True,
  "i1 fix: that queued prompt's turn starts after the completed visit's turn committed its memory."),
 ("i1.wit-stop-fenced", "proposal", "witness", "Spec", cc(v=2, **I1F), ["W_NoStopFenced"], [], "safety", True,
  "i1 fix: the next visit's time limit sends its Stop while the completed visit's turn runs; the fence keeps that turn."),
 ("i1.wit-run-end-stops-done", "proposal", "witness", "Spec", cc(v=2, **I1F), ["W_NoDoneStoppedAtEnd"], [], "safety", True,
  "i1 fix: the run's end still stops a completed visit's turn (the visit's own end after the run stopped, or the session's end)."),
 ("i1.wit-end-stops-turn", "proposal", "witness", "Spec", cc(v=2, **I1F), ["W_NoEndStoppedTurn"], [], "safety", True,
  "Review R1-1 fix: the session's end finds a completed visit's turn still running and stops it before its command."),
 ("i1.wit-reply-expired", "proposal", "witness", "Spec", cc(v=2, allowstall=True, **I1F), ["W_NoReplyExpired"], [], "safety", True,
  "Review R1-2 fix: a reply still running is ended by the reply limit."),
 ("i1.wit-cancel-stops", "proposal", "witness", "Spec", cc(v=2, **I1F), ["W_NoCycleStop"], [], "safety", True,
  "i1 fix: a visit ended by its time limit or a cancel still stops its own running turn."),
 # Review R2 of i1: the reply limit's abort lands in a later step (AsyncAbort, R2-2); a result's write may commit while the
 # worker sees a failure (AckLost, R2-3; the fix reads the visit: Reconcile); a decided turn may lose its live session
 # (AllowLoss, R2-1). Faults: "abort-unfenced" (the abort ends whichever turn runs), "replay-decided" (the turn runs again).
 ("i1.cc-abort-unfenced", "reviewed", "finding", "Spec", cc(v=2, fault="abort-unfenced", **I1E), ["TypeOK", "Inv_StopOwnVisit"], [], "safety", False,
  f"Review R2-2 at {I1R2}: the reply limit fires for the completed visit's turn; that turn ends by itself and the next visit's turn starts on the same session before the abort lands, which then ends the next visit's turn."),
 ("i1.cc-ack-lost", "reviewed", "finding", "LiveSpec", cc(v=2, allowstall=True, tofair=False, **I1E), CORE, ["Prop_PromptTaken"], "liveness", True,
  f"Review R2-3 at {I1R2}: the result's write commits but the worker sees a failure; no reply limit is armed, so a reply that never ends keeps the next visit's prompt queued (time limits not forced)."),
 ("i1.fault-replay-decided", "deliberate", "deliberate", "Spec", cc(v=2, fault="replay-decided", **I1E), ["TypeOK", "Inv_NoTurnForDecided"], [], "safety", False,
  f"A recovery that does not read the visit runs a decided visit's prompt again, with its tools open. Review R2-1 found one at {I1R2}: the check after the live-session recovery's own run, when that run reported and its transcript was then refused."),
 ("i1.fault-reconcile-unlocked", "deliberate", "deliberate", "LiveSpec", cc(v=2, allowstall=True, tofair=False, fault="reconcile-unlocked", **I1F2), CORE, ["Prop_PromptTaken"], "liveness", True,
  "Review R3-1: a read-back that is not ordered after the write (a plain read while the COMMIT is in flight) sees the visit pending; no reply limit is armed, and a reply that never ends keeps the next visit's prompt queued."),
 ("i1.fix-r2-safety", "proposal", "proposed-fix", "Spec", cc(person="any", stopfail=True, **I1F2), ALL + I1INV, [], "PASS", True,
  "Review R2 fixes: every safety property of i1.fix-safety, with the abort landing later, lost acknowledgements and lost sessions (three visits, a person's end or delete, failing Stops)."),
 ("i1.fix-r2-live", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="any", stopfail=True, **I1F2), CORE + I1INV, LIVE + ["Prop_PromptTaken"], "PASS", True,
  "Review R2 fixes: every visit decided, every agent session ended, owed ends sent, every queued prompt taken."),
 ("i1.fix-r2-stalled-reply", "proposal", "proposed-fix", "LiveSpec", cc(v=2, allowstall=True, tofair=False, **I1F2), CORE + I1INV, ["Prop_PromptTaken"], "PASS", True,
  "Review R2 fixes: a reply that never ends by itself, also after a lost acknowledgement, is ended by the reply limit, and the queued prompt is taken (time limits not forced)."),
 ("i1.wit-abort-fenced", "proposal", "witness", "Spec", cc(v=2, **I1F2), ["W_NoAbortFenced"], [], "safety", True,
  "Review R2-2 fix: the reply limit's abort lands while the next visit's turn runs, and leaves that turn."),
 ("i1.wit-ack-reconciled", "proposal", "witness", "Spec", cc(v=2, allowstall=True, **I1F2), ["W_NoAckReconciled"], [], "safety", True,
  "Review R2-3 fix: a result whose acknowledgement was lost is read back as decided, and the turn's reply limit is armed."),
 ("i1.wit-lost-not-run", "proposal", "witness", "Spec", cc(v=2, **I1F2), ["W_NoLostNotRun"], [], "safety", True,
  "Review R2-1 fix: a decided visit's turn that lost its session ends without running again."),
 # Design review D-2 of i1 (owner decision a-fixes): a completed visit whose turn ends without a commit (the reply limit, a lost
 # session, a Stop while the run is stopping) records it, and the next cycle's prompt says that cycle is not available
 # (NoteLoss). D-1 (the turn's background tasks cancelled at the report) changes no modeled step: a reply that does not end by
 # itself is already a choice (AllowStall).
 ("i1.cc-false-memory-claim", "reviewed", "finding", "Spec", cc(v=2, **I1F2), ["TypeOK", "Inv_NoFalseMemoryClaim"], [], "safety", False,
  f"Design review D-2 at {I1M}: the reply limit or a lost session ends a completed visit's turn without a commit, and the next cycle's prompt still says the earlier cycles are above."),
 ("i1.fix-memory-safety", "proposal", "proposed-fix", "Spec", cc(person="any", stopfail=True, **I1F3), ALL + I1MINV, [], "PASS", True,
  f"D-2 fix ({I1AF}): every safety property of i1.fix-r2-safety, and no later cycle's prompt says a lost earlier cycle is above (three visits, a person's end or delete, failing Stops)."),
 ("i1.fix-memory-live", "proposal", "proposed-fix", "LiveSpec", cc(v=2, person="any", stopfail=True, **I1F3), CORE + I1MINV, LIVE + ["Prop_PromptTaken"], "PASS", True,
  f"D-2 fix ({I1AF}): every visit decided, every agent session ended, owed ends sent, every queued prompt taken."),
 ("i1.fix-memory-turn-fails", "proposal", "proposed-fix", "Spec", cc(v=2, stopfail=True, turnfail=True, failreport="fix", **I1F3), ALL + I1MINV, [], "PASS", True,
  f"D-2 fix ({I1AF}) with tf1: turns that fail for good, before or after their report; every safety property (a failed visit is outside the claim, see the limit)."),
 ("i1.wit-loss-told", "proposal", "witness", "Spec", cc(v=2, **I1F3), ["W_NoLossTold"], [], "safety", True,
  "D-2 fix: a completed visit's turn ends without a commit, the visit records it, and the next cycle's turn starts told that cycle is not available."),
 ("limit.i1-turn-fails-untold", "proposal", "design-limit", "Spec", cc(v=2, turnfail=True, failreport="fix", **I1F3), ["W_NoUntoldFailed"], [], "safety", True,
  "D-2 limit: a completed visit's turn that fails for good after its report (its activity's retries spent) records nothing, so the next cycle's prompt still says the earlier cycles are above."),
 # faults
 ("fault.bind-newest", "deliberate", "deliberate", "Spec", cc(stopfail=True, fault="bind-newest"), ["Inv_ResultOwnVisit"], [], "safety", False,
  "A result bound to the newest pending visit instead of its own: an old turn decides the next visit."),
 ("fault.replace-without-check", "deliberate", "deliberate", "Spec", cc(fault="replace-without-check"), ["Inv_OneLive"], [], "safety", False,
  "A replacement agent session while the previous one goes on: two at once."),
 ("fault.no-owed-mark", "deliberate", "deliberate", "LiveSpec", cc(stop=False, fault="no-owed-mark"), CORE, ["Prop_AllEnded"], "liveness", False,
  "An agent session not visible yet at the run's end is marked ended instead of owed: it starts later and is never ended."),
 ("fault.end-without-lock", "deliberate", "deliberate", "Spec", cc(cancel=False, fault="end-without-lock"), ["Inv_EndOnce"], [], "safety", False,
  "Two lookers end the same agent session without the end lock: two end commands."),
 ("fault.run-decided", "deliberate", "deliberate", "Spec", cc(stopfail=True, fault="run-decided"), ["Inv_NoTurnForDecided"], [], "safety", False,
  "A turn starts for a visit already decided (no visit check at turn start)."),
 # witnesses
 ("wit.replacement", "reviewed", "witness", "Spec", cc(person="end"), ["W_NoReplacement"], [], "safety", True, "A replacement agent session after a person ended the previous one."),
 ("wit.owed-end", "reviewed", "witness", "Spec", cc(stop=False), ["W_NoOwedEnd"], [], "safety", True, "An agent session not visible yet at the run's end is owed."),
 ("wit.cycle-stop", "reviewed", "witness", "Spec", cc(), ["W_NoCycleStop"], [], "safety", True, "A cycle Stop ends a decided visit's running turn."),
 ("wit.skip-decided", "reviewed", "witness", "Spec", cc(), ["W_NoSkip"], [], "safety", True, "A queued prompt of a decided visit is skipped at turn start."),
 # Issue #570 (Option A): aborted session: continue visit cancels active direct child Workflows before markAgentEndSent
 ("c570.fix-safety", "proposal", "proposed-fix", "Spec",
  cc(v=2, **I1F, stopfail=True, childwf=True, childwfcancel="fix"),
  ALL + I1INV + ["Inv_NoLeakedChildWfOnAbort"], [], "PASS", False,
  "Issue #570 safety: aborted continued visit cancels active direct child Workflows before markAgentEndSent; G2 and I1 invariants hold."),
 ("c570.fix-live", "proposal", "proposed-fix", "LiveSpec",
  cc(v=2, **I1F, stopfail=True, childwf=True, childwfcancel="fail-once"),
  ALL + I1INV + ["Inv_NoLeakedChildWfOnAbort"], LIVE, "PASS", False,
  "Issue #570 liveness: transient child-Workflow cancel failure leaves end owed; G2 retry and run-end clear all owed ends and child Workflows."),
 ("c570.fault-no-cancel", "deliberate", "deliberate", "Spec",
  cc(v=2, **I1F, stopfail=False, childwf=True, childwfcancel="none"),
  ["TypeOK", "Inv_NoLeakedChildWfOnAbort"], [], "safety", False,
  "Issue #570 pre-fix / fault: EndVisit without cancelDirectChildWorkflows leaves a live child Workflow after aborted visit settles."),
 ("c570.fault-after-mark", "deliberate", "deliberate", "Spec",
  cc(v=2, **I1F, stopfail=True, childwf=True, childwfcancel="after-mark"),
  ["TypeOK", "Inv_NoLeakedChildWfOnAbort"], [], "safety", False,
  "Issue #570 deliberate fault: marking end_sent_at before child-Workflow cancel fails silently and leaks the child Workflow."),
 ("c570.wit-abort-cancels", "proposal", "witness", "Spec",
  cc(v=2, **I1F, stopfail=False, childwf=True, childwfcancel="fix"),
  ["W_NoChildWfCancelledOnAbort"], [], "safety", False,
  "Issue #570 non-vacuity witness: aborted visit reaches cancelDirectChildWorkflows on a live child Workflow."),
 ("c570.wit-cancel-fail-retry", "proposal", "witness", "Spec",
  cc(v=2, **I1F, stopfail=True, childwf=True, childwfcancel="fail-once"),
  ["W_NoChildWfCancelRetried"], [], "safety", False,
  "Issue #570 non-vacuity witness: transient child-Workflow cancel failure leaves end owed and G2/run-end retry cancels it."),
]
MB = "WfBranchContinuedSession"
def i8c(branches=("A", "B"), forks=1, visits=2, cut=True, stopfail=False, personend=False, stop=True, cancel=True, failbranch="none", nodeordonly=False, childwf=False, childwfcancel="fix"):
    br = "{" + ", ".join(q(x) for x in branches) + "}"
    return dict(Branches=br, MaxForks=forks, MaxBranchVisits=visits, AllowCut=b(cut), AllowStopFail=b(stopfail),
                AllowPersonEnd=b(personend), AllowGracefulStop=b(stop), AllowRunCancel=b(cancel),
                FailEndBranch=q(failbranch), OrderByNodeOrdinalOnly=b(nodeordonly), AllowChildWf=b(childwf), ChildWfCancel=q(childwfcancel))
I8_SAFE = ["TypeOK", "Inv_BranchIsolation", "Inv_CutPendingStopsVisit", "Inv_NoStopOnActiveDone",
           "Inv_NoPromptBehindStaleTurn", "Inv_MonotonicCycleOrder", "Inv_StoppingKeepsActiveVisit", "Inv_ReplacementDistinct"]
I8_CASES = [
 # Two concurrent named branches: isolation, branch cuts vs I1 post-report replies, completion-vs-cut CAS race, graceful stop with mixed states
 ("i8.fix-two-branch-safety", "proposal", "proposed-fix", "Spec",
  i8c(branches=("A", "B"), forks=1, visits=2, cut=True, stopfail=True, personend=False, stop=True, cancel=True),
  I8_SAFE, [], "PASS", True,
  "I8: two concurrent named branches (2 visits each), cuts, stop failures, graceful stop and cancel: isolation, I1 no-stop-on-done, cut stops pending, G2 drain, Q5 mixed-branch stop."),
 ("i8.fix-two-branch-live", "proposal", "proposed-fix", "LiveSpec",
  i8c(branches=("A", "B"), forks=1, visits=1, cut=True, stopfail=True, personend=False, stop=True, cancel=True),
  I8_SAFE, ["Prop_AllEnded"], "PASS", True,
  "I8 liveness: two concurrent named branches with cuts and failing cycle Stops (owed Stop then run end with no re-entry): every session ends and turns idle."),
 ("i8.fix-fail-branch-isolation", "proposal", "proposed-fix", "LiveSpec",
  i8c(branches=("A", "B"), forks=1, visits=1, cut=True, stopfail=False, personend=False, stop=True, cancel=True, failbranch="A"),
  I8_SAFE, ["Prop_OtherBranchEnded"], "PASS", True,
  "I8 branch isolation: failing run-end on branch A does not block ending branch B's continued session."),
 # Outer-loop parallel re-entry (2 forks x 2 visits): composite (p.ordinal, n.ordinal) ordering, cross-fork replacement, graceful stop across forks
 ("i8.fix-outer-loop-safety", "proposal", "proposed-fix", "Spec",
  i8c(branches=("A",), forks=2, visits=2, cut=True, stopfail=True, personend=True, stop=True, cancel=True),
  I8_SAFE, [], "PASS", True,
  "I8 outer-loop re-entry: 2 forks x 2 visits with cuts, stop failures, person-ended cross-fork replacement, and graceful stop: composite rank keeps monotonic cycles, distinct replacements, and Q5."),
 ("i8.fix-outer-loop-live", "proposal", "proposed-fix", "LiveSpec",
  i8c(branches=("A",), forks=2, visits=2, cut=True, stopfail=True, personend=True, stop=True, cancel=True),
  I8_SAFE, ["Prop_AllEnded"], "PASS", True,
  "I8 outer-loop liveness: 2 forks x 2 visits with owed cut Stops and cross-fork replacements: every session ends and no Stop remains owed."),
 ("i8.fix-two-branch-outer-safety", "proposal", "proposed-fix", "Spec",
  i8c(branches=("A", "B"), forks=2, visits=1, cut=True, stopfail=False, personend=True, stop=True, cancel=False),
  I8_SAFE, [], "PASS", True,
  "I8 two-branch outer-loop safety: 2 concurrent named branches x 2 forks with cuts, cross-fork replacements, and mixed-branch graceful stop (Q5)."),
 # Deliberate faults: bare n.ordinal ordering (OrderByNodeOrdinalOnly = TRUE) breaks both monotonic cycles and Q5 graceful stop!
 ("i8.fault-node-ordinal-only", "deliberate", "deliberate", "Spec",
  i8c(branches=("A",), forks=2, visits=2, cut=False, stopfail=False, personend=False, stop=False, cancel=False, nodeordonly=True),
  ["TypeOK", "Inv_MonotonicCycleOrder"], [], "safety", False,
  "I8 deliberate fault (OrderByNodeOrdinalOnly): bare n.ordinal ranks fork-2 visit 1 behind fork-1 visit 2, corrupting cycle numbering."),
 ("i8.fault-node-ordinal-q5", "deliberate", "deliberate", "Spec",
  i8c(branches=("A",), forks=2, visits=2, cut=False, stopfail=False, personend=False, stop=True, cancel=False, nodeordonly=True),
  ["TypeOK", "Inv_StoppingKeepsActiveVisit"], [], "safety", False,
  "I8 deliberate fault (OrderByNodeOrdinalOnly): bare n.ordinal makes endContinuedSessionLocked read fork-1 visit 2 (completed) as newest while fork-2 visit 1 is pending, ending a live session during graceful stop (Q5)."),
 # Non-vacuity witnesses
 ("i8.wit-branch-loop-recall", "proposal", "witness", "Spec",
  i8c(branches=("A",), forks=1, visits=2, cut=False, stopfail=False, personend=False, stop=False, cancel=False),
  ["W_BranchLoopCommitRecall"], [], "safety", True,
  "I8 witness: intra-branch loop commits visit 1 memory without Stop and visit 2 runs seeing visit 1 committed."),
 ("i8.wit-cut-pending-stops", "proposal", "witness", "Spec",
  i8c(branches=("A",), forks=1, visits=1, cut=True, stopfail=False, personend=False, stop=False, cancel=False),
  ["W_CutPendingStopsVisit"], [], "safety", True,
  "I8 witness: pending visit cut by failFast/join/timeout receives a cycle Stop."),
 ("i8.wit-cut-after-done-keeps-reply", "proposal", "witness", "Spec",
  i8c(branches=("A",), forks=1, visits=1, cut=True, stopfail=False, personend=False, stop=False, cancel=False),
  ["W_CutAfterDoneKeepsReply"], [], "safety", True,
  "I8 witness: branch cut after visit already reported (agent) lets the post-report reply finish and commit memory without Stop."),
 ("i8.wit-outer-fork-reentry", "proposal", "witness", "Spec",
  i8c(branches=("A",), forks=2, visits=2, cut=False, stopfail=False, personend=False, stop=False, cancel=False),
  ["W_OuterForkReentry"], [], "safety", True,
  "I8 witness: outer loop re-enters parallel fork 2 after 2 visits in fork 1; fork 2 visit 1 runs as cycle 3 recalling fork 1 memory."),
 ("i8.wit-cross-fork-replacement", "proposal", "witness", "Spec",
  i8c(branches=("A",), forks=2, visits=1, cut=False, stopfail=False, personend=True, stop=False, cancel=False),
  ["W_CrossForkReplacement"], [], "safety", True,
  "I8 witness: session ended on its own in fork 1 gets a distinct replacement session in fork 2."),
 ("i8.wit-stopping-mixed-branches", "proposal", "witness", "Spec",
  i8c(branches=("A", "B"), forks=1, visits=1, cut=False, stopfail=False, personend=False, stop=True, cancel=False),
  ["W_StoppingMixedBranches"], [], "safety", True,
  "I8 witness: during graceful stop, idle branch A's session ends immediately while branch B's pending visit keeps running."),
 ("i8.wit-owed-cut-then-run-end", "proposal", "witness", "Spec",
  i8c(branches=("A",), forks=1, visits=1, cut=True, stopfail=True, personend=False, stop=False, cancel=False),
  ["W_OwedCutThenRunEnd"], [], "safety", True,
  "I8 witness: a cut's cycle Stop fails (owed), the run ends with no re-entry, and run-end session close stops and ends the session."),
 ("i8.c570-fix-safety", "proposal", "proposed-fix", "Spec",
  i8c(branches=("A",), forks=2, visits=1, cut=True, stopfail=True, personend=False, stop=True, cancel=True, childwf=True, childwfcancel="fix"),
  I8_SAFE + ["Inv_NoLeakedChildWfOnCut"], [], "PASS", True,
  "Issue #570 branch safety: cut/cancelled continued branch visit cancels active direct child Workflows before marking end sent."),
 ("i8.c570-fix-live", "proposal", "proposed-fix", "LiveSpec",
  i8c(branches=("A",), forks=2, visits=1, cut=True, stopfail=True, personend=False, stop=False, cancel=True, childwf=True, childwfcancel="fix"),
  I8_SAFE + ["Inv_NoLeakedChildWfOnCut"], ["Prop_AllEnded"], "PASS", True,
  "Issue #570 branch liveness: transient failure leaves end owed and all branch sessions and child Workflows settle cleanly."),
 ("i8.c570-fault-no-cancel", "deliberate", "deliberate", "Spec",
  i8c(branches=("A",), forks=1, visits=1, cut=True, stopfail=False, personend=False, stop=False, cancel=False, childwf=True, childwfcancel="none"),
  ["TypeOK", "Inv_NoLeakedChildWfOnCut"], [], "safety", True,
  "Issue #570 branch fault: omitting cancelDirectChildWorkflows on a cut branch leaves its child Workflow live."),
 ("i8.c570-wit-cut-cancels", "proposal", "witness", "Spec",
  i8c(branches=("A",), forks=1, visits=1, cut=True, stopfail=False, personend=False, stop=False, cancel=False, childwf=True, childwfcancel="fix"),
  ["W_ChildWfCancelledOnCut"], [], "safety", True,
  "Issue #570 branch non-vacuity witness: cut branch visit reaches cancelDirectChildWorkflows on a live child Workflow."),
]
# Issue #584: the visit of a turn, and the turn that a gate refuses (WfTurnVisit)
MV = "WfTurnVisit"
def tv(v=2, r=1, w=0, f=0, refuse=0, again=0, workers="new", split=True, hold="keep", fault="none", cap=4, sched=False, regen=0):
    return dict(MaxVisit=v, MaxReport=r, MaxWait=w, MaxFail=f, MaxRefuse=refuse, MaxAgain=again, QueueCap=cap, Schedules=b(sched), MaxRegen=regen, Workers=q(workers), Split=b(split),
                Hold=q(hold), Fault=q(fault))
TV_SAFE = ["TypeOK", "Inv_LiveCycleTurnRuns", "Inv_TaskNotLost", "Inv_NoTurnBeforeTask", "Inv_NoExpiredTask", "Inv_ReportOnce", "Inv_NoSpin",
           "Inv_RunningTurnTakesReports", "Inv_LiveScheduleKept", "Inv_OneCopyWaits", "Inv_PackageDelivered", "Inv_LossReportSparesStarted"]
TV_CASES = [
 ("tv.fix-safety", "proposal", "proposed-fix", "Spec", tv(v=3, r=2, w=1, f=1, refuse=1), TV_SAFE, ["Prop_StoredForward"], "PASS", False,
  "Three cycles, two reports, a finished wait, a failed attempt and a refusal, in every order: every promise holds."),
 ("tv.fix-again", "proposal", "proposed-fix", "Spec", tv(w=1, f=1, refuse=1, again=1), TV_SAFE, ["Prop_StoredForward"], "PASS", False,
  "A prompt is delivered twice, also after the next cycle's."),
 ("tv.fix-live", "proposal", "proposed-fix", "LiveSpec", tv(w=1, f=1, refuse=1), TV_SAFE, ["Prop_StoredForward", "Prop_TaskReachesModel"], "PASS", False,
  "A cycle's task reaches the model, or the cycle is over."),
 ("tv.old-report-behind-prompt", "comparison", "finding", "Spec", tv(w=1, workers="old"), ["TypeOK", "Inv_LiveCycleTurnRuns"], [], "safety", False,
  "Before #584: a report behind a cycle's prompt leaves no prompt record, so the cycle's later turns are tied to the previous cycle."),
 ("tv.old-known-id", "comparison", "finding", "Spec", tv(v=3, w=1, again=1, workers="old", split=False), ["TypeOK", "Inv_LiveCycleTurnRuns"], [], "safety", False,
  "Before #584: a turn that merges a known id with a new cycle's leaves no prompt record."),
 ("tv.old-gate-task", "comparison", "finding", "Spec", tv(refuse=1, hold="drop"), ["TypeOK", "Inv_TaskNotLost"], [], "safety", False,
  "Before #584: a gate that refuses a cycle's prompt loses the cycle's task."),
 ("tv.old-gate-report", "comparison", "finding", "Spec", tv(refuse=1, hold="drop"), ["TypeOK", "Inv_ReportOnce"], [], "safety", False,
  "Before #584: a gate that refuses a turn loses the report in its text."),
 ("tv.limit-older-worker", "proposal", "design-limit", "Spec", tv(w=1, workers="mixed"), ["TypeOK", "Inv_LiveCycleTurnRuns"], [], "safety", False,
  "Known limit during a roll-out: an older worker still searches the prompt records."),
 ("tv.fault-store-last", "deliberate", "deliberate", "Spec", tv(v=3, w=1, fault="store-last"), TV_SAFE, [], "safety", False,
  "Turn start stores the visit that came last instead of the newest: a late prompt moves it back (Inv_LiveCycleTurnRuns)."),
 ("tv.fault-store-after", "deliberate", "deliberate", "Spec", tv(w=1, fault="store-after"), TV_SAFE, [], "safety", False,
  "The visit is stored by a write of its own after turn start, which can be lost (Inv_LiveCycleTurnRuns)."),
 ("tv.fault-join", "deliberate", "deliberate", "Spec", tv(refuse=1, fault="join"), TV_SAFE, [], "safety", False,
  "A refused turn is joined with what arrives, as the stash of other sessions does (Inv_NoExpiredTask)."),
 ("tv.fault-drop-reports", "deliberate", "deliberate", "Spec", tv(fault="drop-reports"), TV_SAFE, [], "safety", False,
  "A turn that is not run does not give its reports back (Inv_ReportOnce)."),
 ("tv.fault-restart-reports", "deliberate", "deliberate", "Spec", tv(fault="restart-reports"), TV_SAFE, [], "safety", False,
  "Reports that were given back start a turn of their own (Inv_NoSpin)."),
 ("tv.wit-hard-paths", "proposal", "witness", "Spec", tv(v=3, r=2, w=1, f=1, refuse=1), ["W_HardPaths"], [], "safety", False,
  "Witness: a refused prompt and a refused retry, an arrival behind a refused turn, a late prompt, a held cycle that is over, a report given back, a turn between two cycles and a later cycle's turn without an id, in one behaviour."),
 ("tv.fix-schedule", "proposal", "proposed-fix", "Spec", tv(v=3, w=1, refuse=1, sched=True), TV_SAFE, ["Prop_StoredForward"], "PASS", False,
  "A cycle's turn sets a schedule. A late prompt of an earlier cycle leaves it; the end of its own cycle removes it."),
 ("tv.fix-full-queue", "proposal", "proposed-fix", "LiveSpec", tv(f=1, refuse=1, again=1, cap=1), TV_SAFE, ["Prop_StoredForward", "Prop_TaskReachesModel"], "PASS", False,
  "The session's queue holds one prompt. A cycle whose prompt it cannot take fails; a second copy of a prompt that waits or has run fails nothing. A report can fail, be slow or be made twice, and the prompt can be delivered again meanwhile."),
 ("tv.fix-two-reports", "proposal", "proposed-fix", "Spec", tv(v=3, r=2, refuse=2), TV_SAFE, ["Prop_StoredForward"], "PASS", False,
  "Two sub-agents report before and after a turn gives a report back. The next turn that runs brings the given-back one."),
 ("tv.fix-regeneration", "proposal", "proposed-fix", "Spec", tv(w=1, f=1, refuse=1, regen=1), TV_SAFE, ["Prop_StoredForward"], "PASS", False,
  "The conversation is regenerated while a turn is owed. The first turn that runs brings the resume package."),
 ("tv.fault-queued-leaves-returned", "deliberate", "deliberate", "Spec", tv(refuse=1, fault="queued-leaves-returned"), TV_SAFE, [], "safety", False,
  "A prompt that was queued before a turn gave its reports back runs without them (Inv_RunningTurnTakesReports)."),
 ("tv.fault-late-ends-schedule", "deliberate", "deliberate", "Spec", tv(sched=True, fault="late-ends-schedule"), TV_SAFE, [], "safety", False,
  "A late prompt of an ended cycle removes the live cycle's schedule (Inv_LiveScheduleKept)."),
 ("tv.fault-silent-loss", "deliberate", "deliberate", "Spec", tv(refuse=1, cap=0, fault="silent-loss"), TV_SAFE, [], "safety", False,
  "A prompt that the full queue cannot take is only traced (Inv_TaskNotLost)."),
 ("tv.fault-copy-of-waiting", "deliberate", "deliberate", "Spec", tv(refuse=1, again=1, fault="copy-of-waiting"), TV_SAFE, [], "safety", False,
  "A second copy of a prompt that still waits is queued (Inv_OneCopyWaits)."),
 ("tv.fault-package-in-turn", "deliberate", "deliberate", "Spec", tv(refuse=1, regen=1, fault="package-in-turn"), TV_SAFE, [], "safety", False,
  "The resume package is part of the owed turn, which is not run (Inv_PackageDelivered)."),
 ("tv.fault-package-refused-only", "deliberate", "deliberate", "Spec", tv(f=1, refuse=1, regen=1, fault="package-refused-only"), TV_SAFE, [], "safety", False,
  "Only a refused turn that is owed goes with the package. A failed one's retry runs before it (Inv_PackageDelivered)."),
 ("tv.fault-update-joins-returned", "deliberate", "deliberate", "Spec", tv(r=2, refuse=1, fault="update-joins-returned"), TV_SAFE, [], "safety", False,
  "A new report takes the given-back ones into the live digest. A prompt that is queued already runs without them (Inv_RunningTurnTakesReports)."),
 ("tv.fault-report-without-timer", "deliberate", "deliberate", "LiveSpec", tv(f=1, cap=0, fault="report-without-timer"), ["TypeOK"], ["Prop_TaskReachesModel"], "liveness", False,
  "A failed report of a lost prompt waits for the next turn, and none comes (Prop_TaskReachesModel)."),
 ("tv.fault-report-reads-first", "deliberate", "deliberate", "Spec", tv(again=1, refuse=1, cap=1, fault="report-reads-first"), TV_SAFE, [], "safety", False,
  "The report looks for a started turn before its decision, not with it (Inv_LossReportSparesStarted)."),
 ("tv.wit-slow-report", "proposal", "witness", "Spec", tv(again=1, refuse=1, cap=1), ["W_SlowReport"], [], "safety", False,
  "Witness: a report decides after the lost prompt was delivered again and its turn started. It fails nothing."),
 ("tv.limit-older-worker-after", "proposal", "design-limit", "Spec", tv(w=1, workers="mixed"), ["W_NewWorkerDrops"], [], "safety", False,
  "Known limit: an older worker started the cycle and stored no visit. A new worker drops the cycle's later turn, also when the roll-out is over."),
 ("tv.wit-hard-paths-2", "proposal", "witness", "Spec", tv(v=3, r=2, refuse=1, again=1, sched=True), ["W_HardPaths2"], [], "safety", False,
  "Witness: a queued prompt takes reports given back after it was queued, another report comes between, a copy of a waiting prompt is known, and a late prompt leaves a schedule, in one behaviour."),
 ("tv.wit-hard-paths-3", "proposal", "witness", "Spec", tv(refuse=1, cap=1, regen=1, v=3), ["W_HardPaths3"], [], "safety", False,
  "Witness: a full queue, and a resume package that outlives a held turn whose cycle is over, in one behaviour."),
]
def cfg(cid, spec, consts, invs, props, dl, note, exp):
    l = [f"\\* {cid} (expected {exp}): {note}", f"SPECIFICATION {spec}", "CONSTANTS"] + [f"    {k} = {v}" for k, v in consts.items()]
    if invs: l += ["INVARIANTS"] + [f"    {i}" for i in invs]
    if props: l += ["PROPERTIES"] + [f"    {p}" for p in props]
    l.append(f"CHECK_DEADLOCK {'TRUE' if dl else 'FALSE'}")
    return "\n".join(l) + "\n"
tsv, out, texts = [], [], []
for mod, group in ((M, CASES), (MB, I8_CASES), (MV, TV_CASES)):
    for cid, mode, meaning, spec, consts, invs, props, exp, dl, note in group:
        texts.append(cfg(cid, spec, consts, invs, props, dl, note, exp))
        tsv.append(f"{cid}\t{cid}.cfg\t{mod}")
        out.append(dict(id=cid, module=mod, config=f"{cid}.cfg", mode=mode, meaning=meaning, spec=spec, expected=exp,
                        invariants=invs, properties=props, deadlock=dl, note=note))
templates = tlc_cases.attach(out, texts)
open("cases.tsv", "w").write("\n".join(tsv) + "\n"); json.dump(out, open("cases.json", "w"), indent=1)
tlc_cases.dump_json("tlc-templates.json", templates, 2); print(len(tsv), "cases")
