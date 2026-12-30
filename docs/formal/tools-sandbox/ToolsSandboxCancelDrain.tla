---------------------- MODULE ToolsSandboxCancelDrain ----------------------
(* Refines the mark of ToolsSandboxCallEnd (MarkedAll) and its answer "never"
   for one pending call that did not start. Nothing sends it again. The mark
   decides what the agent reads: cancelled, or failed. Provider cancellation does not persist the journal bit.
   Not modelled: hard process loss, other outcomes, or queue lease renewal. *)
EXTENDS Naturals
CONSTANT Mode
VARIABLE s
Init ==
    s = [worker |-> "running", write |-> "none", durable |-> FALSE,
         read |-> "none", decision |-> "none", waited |-> FALSE]

BeginDrain ==
    /\ s.worker = "running" /\ s' = [s EXCEPT !.worker = "draining"]

(* Register synchronously in onAbort, before returning to shutdown. *)
TrackCancelMark ==
    /\ s.worker \in {"running","draining"} /\ s.write = "none"
    /\ s' = [s EXCEPT !.write = "pending"]

CommitCancelMark ==
    /\ s.write = "pending" /\ s.worker # "closed"
    /\ s' = [s EXCEPT !.durable = TRUE, !.write = "committed"]

(* Session shutdown has finished producing abort callbacks. A bound
   cannot turn a failed or timed-out database write into a receipt. *)
AwaitCancelMarks ==
    /\ s.worker = "draining"
    /\ s' = [s EXCEPT !.worker = "waiting", !.waited = (s.write = "pending")]

WaitLimit ==
    /\ s.worker = "waiting" /\ s.write = "pending"
    /\ Mode \in {"timeout","failure"}
    /\ s' = [s EXCEPT !.write = Mode]

CloseCatalog ==
    /\ s.worker = "waiting"
    /\ s.write # "pending" \/ Mode = "untracked"
    /\ s' = [s EXCEPT !.worker = "closed",
              !.write = IF @ = "pending" THEN "lost" ELSE @]

(* Worker 2 sees only the row, as every later look at the call does. *)
Move ==
    /\ s.read = "none"
    /\ s.worker = "closed" \/ (Mode = "early-read" /\ s.write = "pending")
    /\ s' = [s EXCEPT !.read = IF s.durable THEN "marked" ELSE "unmarked"]

ReconcileNotStarted ==
    /\ s.worker = "closed" /\ s.read # "none" /\ s.decision = "none"
    /\ s' = [s EXCEPT !.decision = IF s.read = "marked" THEN "cancelled" ELSE "failed"]

Next == BeginDrain \/ TrackCancelMark \/ CommitCancelMark \/ AwaitCancelMarks
        \/ WaitLimit \/ CloseCatalog \/ Move \/ ReconcileNotStarted
        \/ (s.decision # "none" /\ UNCHANGED s)
Spec == Init /\ [][Next]_s
TypeOK ==
    /\ s.worker \in {"running","draining","waiting","closed"}
    /\ s.write \in {"none","pending","committed","lost","failure","timeout"}
    /\ s.read \in {"none","marked","unmarked"}
    /\ s.decision \in {"none","failed","cancelled"}
    /\ {s.durable,s.waited} \subseteq BOOLEAN
CancelIsTold == s.write # "none" => s.decision # "failed"
W_NoDrainedCancellation == ~(s.waited /\ s.durable /\ s.decision = "cancelled")
W_NoOrdinaryClose == ~(s.write = "none" /\ s.decision = "failed")
=============================================================================
