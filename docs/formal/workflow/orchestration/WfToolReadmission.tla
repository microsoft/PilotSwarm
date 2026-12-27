----------------------- MODULE WfToolReadmission -----------------------
(* Two visits already hold the old shared executor. A refusal can race
   another refusal, a successful sibling, a manual pause or a stop.
   Probe and Readmit are separate, as are enqueue and acknowledgment.
   A failed call stutters; a lost pause reply replays the same visit CAS.
   Not modelled: schema parsing, human intent, native cleanup internals,
   branch timers (WfPaused), or a second generation of tool changes. *)
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Visits == {1, 2}
Workers == {1, 2}
Offered == {"lookup","added"}
Parent == {"lookup"}
VARIABLE s
Paused == s.phase \in {"tool","owner"}
Changed == {v \in Visits : s.pc[v] = "changed"}
Holders == {v \in Visits : s.pc[v] \in {"live","cut"}}
Pending == {v \in Visits : s.pc[v] \in {"live","closed","owed"}}
NoProbe == 3
Init ==
    \E old \in BOOLEAN :
      s = [phase |-> "running", old |-> old, budget |-> 2, frozen |-> 0,
           pc |-> [v \in Visits |-> "live"], pause |-> 0, cache |-> "old",
           owner |-> TRUE, parent |-> TRUE, proposal |-> 0,
           seen |-> [w \in Workers |-> NoProbe], audit |-> {}, grant |-> {},
           ids |-> {}, ack |-> FALSE, delayed |-> FALSE, completed |-> {}, refusals |-> {}]

(* The successful result and the refusal both follow release of this
   visit's share. A failed setup can leave a cached record without a holder. *)
Close(v) ==
    /\ s.pc[v] = "live"
    /\ \E c \in (IF Holders = {v} THEN {"empty","old"} ELSE {"old"}) :
         s' = [s EXCEPT !.pc[v] = "closed", !.cache = c]
(* A branch cut settles the row before the worker has released its lease. *)
Cut(v) ==
    /\ s.pc[v] = "live" /\ Paused
    /\ s' = [s EXCEPT !.pc[v] = "cut"]
Drain(v) ==
    /\ s.pc[v] = "cut"
    /\ s' = [s EXCEPT !.pc[v] = "done", !.cache = IF Holders = {v} THEN "empty" ELSE @]
Check(v) ==
    /\ s.pc[v] = "live"
    /\ s' = IF s.grant = {} THEN s ELSE [s EXCEPT !.pc[v] = "collision"]
Finish(v) ==
    /\ s.pc[v] = "closed" \/ (Fault = "cas" /\ v \in Changed)
    /\ s' = [s EXCEPT !.pc[v] = "success"]
LoseWrite(v) ==
    /\ s.pc[v] = "closed"
    /\ s' = [s EXCEPT !.pc[v] = "owed"]
(* The effect may acknowledge a stored result even if the first write lost
   its reply. Without the commit check it can exit while the visit is pending. *)
CompleteEffect(v) ==
    /\ s.pc[v] \in {"owed","changed"} /\ v \notin s.completed
    /\ v \notin Pending \/ Fault = "discard"
    /\ s' = [s EXCEPT !.completed = @ \cup {v}]
Refuse(v) ==
    /\ s.pc[v] \in {"closed","owed"} /\ s.budget > 0
    /\ s' = IF Paused THEN [s EXCEPT !.pc[v] = "changed", !.refusals = @ \cup {v}]
            ELSE [s EXCEPT !.pc[v] = "changed", !.refusals = @ \cup {v}, !.pause = v, !.phase = "tool", !.frozen = s.budget]
Manual ==
    /\ s.phase = "running" /\ s.pause = 0
    /\ s' = [s EXCEPT !.phase = "manual"]
Resume ==
    /\ s.phase = "manual" \/ (Paused /\ Fault = "audit")
    /\ s' = [s EXCEPT !.phase = "running"]
Clock ==
    /\ (~Paused \/ Fault = "clock") /\ s.budget > 0
    /\ s' = [s EXCEPT !.budget = @ - 1]

(* Repeated delivery inserts the same identity in the receiver's set.
   A notification still owed after readmission uses the historical text. *)
Enqueue(id) ==
    /\ s.pause # 0 /\ ~s.ack /\ (Paused \/ Changed # {})
    /\ id = s.pause \/ Fault = "duplicate"
    /\ s' = [s EXCEPT !.ids = @ \cup {id}, !.delayed = @ \/ s.audit # {}]
Record ==
    /\ ~s.ack /\ (s.ids # {} \/ (Fault = "drop" /\ Paused))
    /\ s' = [s EXCEPT !.ack = TRUE]
Escalate ==
    /\ s.phase = "tool" /\ s.proposal = 0
    /\ s' = [s EXCEPT !.phase = "owner"]
Approve ==
    /\ Paused /\ s.owner /\ s.proposal < 2 /\ Pending = {}
    /\ s' = [s EXCEPT !.proposal = @ + 1]
Probe(w) ==
    /\ Paused /\ s.owner /\ s.parent
    /\ s' = [s EXCEPT !.seen[w] = s.proposal]
Crash(w) ==
    /\ s.seen[w] # NoProbe
    /\ s' = [s EXCEPT !.seen[w] = NoProbe]
OwnerChanged ==
    /\ Paused /\ s.owner
    /\ s' = [s EXCEPT !.owner = FALSE]
ParentChanged ==
    /\ Paused /\ s.parent
    /\ s' = [s EXCEPT !.parent = FALSE]
Readmit(w, tools) ==
    /\ Paused /\ s.seen[w] # NoProbe
    /\ s.owner \/ Fault = "stale"
    /\ s.parent \/ Fault = "parent"
    /\ tools \subseteq Parent \/ Fault = "widen"
    /\ s.phase # "owner" \/ s.proposal > 0 \/ Fault = "consent"
    /\ s.seen[w] = s.proposal \/ Fault = "proposal"
    /\ Pending = {} \/ Fault = "drain"
    /\ s' = [s EXCEPT !.phase = "running", !.grant = tools,
             !.audit = @ \cup {[id |-> s.pause, request |-> s.seen[w],
                                escalated |-> s.phase = "owner", legacy |-> s.old,
                                both |-> \A i \in Workers : s.seen[i] # NoProbe]},
             !.seen = [i \in Workers |-> NoProbe]]

(* Collection is a snapshot. An old controller sees paused, and a new
   controller sees a retry, never a result for its ordinary route selector. *)
Handoff ==
    /\ s.old /\ Changed # {} /\ s.phase = "running"
    /\ s' = [s EXCEPT !.old = FALSE]
Route(v) ==
    /\ s.pc[v] \in {"success","changed"} /\ s.phase = "running"
    /\ Changed = {} \/ (s.old /\ Fault = "old")
    /\ s' = [s EXCEPT !.pc[v] = IF @ = "success" THEN "done" ELSE "failure"]
Retry ==
    /\ Changed # {} /\ ~s.old /\ s.phase = "running" /\ s.budget > 0
    /\ s' = [s EXCEPT !.pc = [v \in Visits |-> IF v \in Changed THEN "ready" ELSE s.pc[v]]]
Enter(v, credit) ==
    /\ s.pc[v] = "ready" /\ s.budget > 0
    /\ credit = 1 \/ Fault = "limit"
    \* New ordinal 2, maxVisits 1, exactly one earlier interruption.
    /\ s' = [s EXCEPT !.pc[v] = IF 2 - credit > 1 THEN "exhausted" ELSE "entered"]
Open(v, useCache) ==
    /\ s.pc[v] = "entered"
    /\ Holders = {} \/ Fault = "cut"
    /\ ~useCache \/ Holders # {} \/ Fault = "cache"
    /\ s' = IF Holders # {} \/ (useCache /\ s.cache = "old")
            THEN [s EXCEPT !.pc[v] = "collision"]
            ELSE [s EXCEPT !.pc[v] = "retried", !.cache = "new"]
End == s' = [s EXCEPT !.phase = "ended"]
Next ==
    \/ End
    \/ /\ s.phase # "ended"
       /\ \/ Manual \/ Resume \/ Clock \/ Record \/ Escalate \/ Approve
          \/ OwnerChanged \/ ParentChanged \/ Handoff \/ Retry
          \/ \E w \in Workers : Probe(w) \/ Crash(w) \/ Enqueue(w)
                                \/ \E tools \in {Parent, Offered} : Readmit(w, tools)
          \/ \E v \in Visits : Close(v) \/ Finish(v) \/ LoseWrite(v) \/ CompleteEffect(v) \/ Refuse(v)
                               \/ Cut(v) \/ Drain(v) \/ Check(v) \/ Route(v)
                               \/ (\E n \in 0..1 : Enter(v,n)) \/ (\E b \in BOOLEAN : Open(v,b))
Spec == Init /\ [][Next]_s

TypeOK ==
    /\ s.phase \in {"running","manual","tool","owner","ended"}
    /\ s.pc \in [Visits -> {"live","closed","owed","changed","success","cut","ready","entered",
                             "retried","done","failure","exhausted","collision"}]
    /\ s.cache \in {"empty","old","new"} /\ s.budget \in 0..2 /\ s.frozen \in 0..2
    /\ {s.owner,s.parent,s.old,s.ack,s.delayed} \subseteq BOOLEAN
    /\ s.pause \in 0..2 /\ s.proposal \in 0..2 /\ s.seen \in [Workers -> 0..NoProbe]
    /\ s.grant \subseteq Offered /\ s.ids \subseteq Visits
    /\ s.completed \subseteq Visits /\ s.refusals \subseteq Visits
    /\ s.audit \subseteq [id:Visits, request:0..2, escalated:BOOLEAN, legacy:BOOLEAN, both:BOOLEAN]
NoFailureRoute == \A v \in Visits : s.pc[v] # "failure"
NoLostRefusal == s.completed \cap Pending = {}
SingleWinner == \A v \in s.refusals : s.pc[v] \notin {"success","done"}
OneNotice == Cardinality(s.ids) <= 1
NoticeOwed == s.ack => s.ids # {}
BudgetPreserved == Paused => s.budget = s.frozen
OwnerRequired == \A a \in s.audit : a.escalated => s.proposal > 0
RejectStale == s.audit # {} => s.owner
ParentCurrent == s.audit # {} => s.parent
WithinParent == s.grant \subseteq Parent
LatestProposal == \A a \in s.audit : a.request = s.proposal
RetryRecorded == (s.phase = "running" /\ s.pause # 0) =>
                   (Cardinality(s.audit) = 1 /\ \A a \in s.audit : a.id = s.pause)
RetryFits == \A v \in Visits : s.pc[v] # "exhausted"
ShareSafe == \A v \in Visits : s.pc[v] # "collision"
Witness == ~(\E a \in s.audit : a.both /\ a.escalated /\ a.legacy /\ s.ack
                 /\ s.pc[1] = "retried" /\ s.pc[2] = "success")
BothWitness == ~(s.delayed /\ s.ack /\ \A v \in Visits : s.pc[v] = "retried")
=============================================================================
