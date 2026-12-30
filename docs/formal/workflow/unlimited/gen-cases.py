"""Generate the directed Workflow retention packet. No TLC run here."""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
import tlc_cases

MODULE = "WorkflowUnlimitedRetention"
SAFE = ["Inv_UnlimitedNeverLimitExceeded", "Inv_ProtectedNeverPruned",
        "Inv_NoOrphanHelperAndFkClean", "Inv_ExecutionHistoryBounded",
        "Inv_PrunedRunRefusesStepRerun", "Inv_ReaderPageMonotonic",
        "Inv_ReplayCount", "Inv_FiniteUnchanged", "Inv_ValidGraph", "Inv_EndFreezesHistory",
        "Inv_OldExecutionsTrimmed"]
cases, texts = [], []


def add(name, note, violation=None, *, finite=False, witness=False, live=False, mode="live", fault=None):
    cid = f"retention.{name}"
    group = "witness" if witness else "fault" if violation else "design"
    fault = fault or (name if group == "fault" else "none")
    invs = ["TypeOK"] + ([violation] if violation else SAFE)
    expected = f"VIOLATION:{violation}" if violation else "PASS"
    spec = "LiveSpec" if live else "Spec"
    props = ["Prop_InfiniteProgressBoundedStore"] if live else []
    if live and violation:
        expected = f"LIVENESS:{violation}"
        invs = ["TypeOK"]
    cases.append(dict(id=cid, module=MODULE, config=f"{cid}.cfg", group=group,
                      spec=spec, invariants=invs, properties=props, expected=expected,
                      deadlock=True, note=note))
    lines = [f"\\* {cid} ({group}; expected {expected}): {note}",
             f"SPECIFICATION {spec}", "CONSTANTS",
             f"    Unlimited = {str(not finite).upper()}", f'    Fault = "{fault}"',
             f"    Witness = {str(witness).upper()}", f'    Mode = "{mode}"', "INVARIANTS"]
    lines += [f"    {inv}" for inv in invs]
    if props:
        lines += ["PROPERTIES", f"    {props[0]}"]
    texts.append("\n".join(lines + ["CHECK_DEADLOCK TRUE", ""]))


add("unlimited", "Cross two admission boundaries with racing reads, controls and pins.")
add("finite", "Bounded runs retain every visit and still enforce the cap.", finite=True)
add("test", "Dry-runs keep a finite execution budget and all visits.", mode="test")
add("unsupported", "The compiler rejects an unsupported state in an unlimited plan.", mode="unsupported")
add("allow-unsupported", "The compiler admits an unsupported plan.", "Inv_ValidGraph", mode="unsupported")
add("uncapped-test", "A virtual-clock test inherits an unlimited budget.", "Inv_FiniteUnchanged", mode="test")
add("pending", "Carry a completed but uncollected result across idle rollover.",
    "Wit_PendingAcrossRollover", witness=True)
add("drop-tip", "Drop an open cursor's predecessor during idle rollover.", "Inv_ProtectedNeverPruned")
add("crash", "After rollover lose both prune replies, retry, read a page and refuse step re-run.",
    "Wit_CrashBetweenPruneAndPlanReply", witness=True)
add("beyond", "Admit a visit beyond the finite cap.", "Wit_UnlimitedPassesFiniteCap", witness=True)
add("limited", "The bounded loop still hits its limit.", "Wit_FiniteLimit", finite=True, witness=True)
add("finite-limit", "Treat unlimited as a finite limit.", "Inv_UnlimitedNeverLimitExceeded")
add("stale-scan", "Ignore a late reference during commit.", "Inv_ProtectedNeverPruned")
add("new-batch", "Delete an unchecked helper's catalog row.", "Inv_NoOrphanHelperAndFkClean")
add("live-helper", "Delete the catalog row of a running helper.", "Inv_NoOrphanHelperAndFkClean")
add("keep-link", "Leave a dangling predecessor.", "Inv_NoOrphanHelperAndFkClean")
add("lost-count", "Lose the prune count on replay.", "Inv_ReplayCount")
add("prune-finite", "Apply retention to a finite run.", "Inv_FiniteUnchanged", finite=True)
add("skip-can", "Do not roll over a full execution.", "Inv_ExecutionHistoryBounded")
add("skip-trim", "Leave closed controller executions behind.", "Inv_OldExecutionsTrimmed")
add("copy-gap", "Allow copying a pruned source.", "Inv_PrunedRunRefusesStepRerun")
add("after-stop", "Let a late prune change an ended source.", "Inv_PrunedRunRefusesStepRerun")
add("end-freeze", "Change history after an end, even without a reader.", "Inv_EndFreezesHistory", fault="after-stop")
add("inclusive", "Repeat the cursor's visit on the next page.", "Inv_ReaderPageMonotonic")
add("steady", "A clean serial loop rolls over and returns to one pin and two recent visits.", live=True)
add("no-prune", "Rollover alone does not bound the catalog.", "Prop_InfiniteProgressBoundedStore", live=True)

READS = ["SameOutputs", "SameRoutes", "SameDeadlines", "SameReceipts", "SameRateLimit",
         "SameAdmissions", "SameCoordinates", "ReceiptBeforeFloor", "ExactFloor",
         "SameTimeline", "NoMissingRead", "RareOutputReclaimed", "BoundedRows", "ExpiredReclaimed"]


def read_case(name, note, kind="script", fault="none", violation=None):
    cid = f"history.{name}"
    group = "fault" if fault != "none" else "witness" if violation else "design"
    invs = ["TypeOK"] + ([violation] if violation else READS)
    if kind == "clock" and not violation:
        invs.append("LivePredecessor")
    expected = f"VIOLATION:{violation}" if violation else "PASS"
    cases.append(dict(id=cid, module="WorkflowRetentionReads", config=f"{cid}.cfg", group=group,
                      spec="Spec", invariants=invs, properties=[], expected=expected,
                      deadlock=True, note=note))
    lines = [f"\\* {cid} ({group}; expected {expected}): {note}", "SPECIFICATION Spec",
             "CONSTANTS", f'    Kind = "{kind}"', f'    Fault = "{fault}"', "INVARIANTS"]
    texts.append("\n".join(lines + [f"    {inv}" for inv in invs] + ["CHECK_DEADLOCK TRUE", ""]))


read_case("serial", "Compare pruned and complete serial histories.")
read_case("clock", "Admission order protects the failed predecessor despite a backward clock.", "clock")
read_case("wall-clock", "Timestamp order evicts the failed predecessor.", "clock", "wall-clock", "LivePredecessor")
read_case("rollback", "A failed visit survives pruning after a backward clock step.",
          "clock", violation="Wit_ClockRollback")
read_case("receive", "Compare deadline, replay receipt and sender limit across cutoffs.", "receive")
read_case("replayed", "A duplicate after pruning receives its original receipt.", "receive", violation="Wit_Retry")
read_case("late-retry", "A sender that never heard of its delivery sends again after a day, and receives the original receipt.", "receive",
          violation="Wit_LateRetry")
read_case("rare", "A superseded rare output is eventually removed.", violation="Wit_Rare")
read_case("unlink", "A redelivery finds its original predecessor after unlink.", violation="Wit_UnlinkedReplay")
read_case("below", "A pinned visit below the floor still returns its receipt.", "receive", violation="Wit_RetainedBelowFloor")
for kind in ("script", "wait", "decision", "send", "receive"):
    read_case(f"delete-{kind}", f"An old {kind} visit leaves the window.", kind, violation="Wit_Delete")
for name, fault, inv, kind, note in [
    ("island", "island", "RareOutputReclaimed", "script", "A missing successor pins an obsolete output forever."),
    ("all", "keep-all", "BoundedRows", "script", "Retaining all history exceeds the storage bound."),
    ("output", "drop-output", "SameOutputs", "script", "A rare output disappears before its replacement."),
    ("route", "drop-output", "SameRoutes", "script", "Dropping a rare output changes the next route."),
    ("deadline", "drop-anchor", "SameDeadlines", "receive", "Dropping the first receive resets its total deadline."),
    ("dedupe", "drop-receipt", "SameReceipts", "receive", "A consumed input can be accepted twice."),
    ("undecided", "forget-undecided", "SameReceipts", "receive", "A message of an undecided send expires, and the send is accepted twice."),
    ("expired", "only-with-visit", "ExpiredReclaimed", "receive", "Expired messages go only together with an old visit."),
    ("rate", "drop-receipt", "SameRateLimit", "receive", "A recently consumed input no longer counts against the sender."),
    ("kv", "current-only", "NoMissingRead", "script", "An older retained input loses its KV revision."),
    ("zombie", "row-only", "SameAdmissions", "script", "A missing admission receipt permits duplicate entry."),
    ("split-floor", "split-floor", "SameAdmissions", "script", "A retry arrives between deletion and a separate floor update."),
    ("regress", "replace-floor", "ExactFloor", "receive", "Releasing an older pin regresses the floor."),
    ("unlinked", "forget-predecessor", "SameCoordinates", "script", "The retry sees a different predecessor after unlink."),
    ("floor-first", "floor-first", "ReceiptBeforeFloor", "receive", "A floor lookup hides a retained receipt."),
    ("timeline", "event-count", "SameTimeline", "script", "Event-count pruning erases a retained visit's timeline."),
]:
    read_case(name, note, kind, fault, inv)

tlc_cases.dump_json(HERE / "tlc-templates.json", tlc_cases.attach(cases, texts), 2)
tlc_cases.dump_json(HERE / "cases.json", cases, 1)
(HERE / "cases.tsv").write_text("".join(f"{c['id']}\t{c['config']}\t{c['module']}\n" for c in cases))
