--------------------- MODULE ToolsSandboxCleanupDriver ---------------------
(* Two callers, one locked definition. The regular look of each Worker and
   the turns of the manager start and repair the run. Admission, dispatch, controller begin, probe, and recovery
   are separate. Replacement invalidates old probes.
   A Worker restart loses RAM. Only a new lifetime clears a hold.
   A visit can finish after cancellation; CleanupPass checks its DB writes.
   Not modelled: clock values, SQL syntax, provider details, engine history. *)
EXTENDS Naturals
CONSTANTS Fault, Witness
VARIABLE s
Live == {"admitted","running","paused"}
Init ==
    s = [manager |-> "boot", model |-> TRUE, wakes |-> "first", calls |-> <<0,0>>,
         run |-> "absent", active |-> 0, ctrl |-> "missing", probe |-> "none",
         hold |-> FALSE, event |-> FALSE, agent |-> FALSE, unsafe |-> FALSE,
         shipped |-> 1, version |-> 0, floor |-> 1, down |-> FALSE,
         notice |-> FALSE, stop |-> "none", pass |-> FALSE, trail |-> 0,
         lost |-> FALSE, stable |-> FALSE, paused |-> FALSE,
         retiring |-> FALSE, staleStart |-> FALSE]

Mark(w,i,cond) == IF Witness = w /\ s.trail = i /\ cond THEN i+1 ELSE s.trail

ManagerRestart ==
    /\ ~s.stable
    /\ s' = [s EXCEPT !.calls = <<0,0>>, !.probe = "none"]

NewLifetime ==
    /\ ~s.stable
    /\ s' = [s EXCEPT !.manager = "up", !.wakes = "first", !.run = "absent",
              !.calls = [i \in 1..2 |-> IF s.calls[i] = 0 THEN 0 ELSE 3],
              !.paused = FALSE, !.retiring = FALSE,
              !.active = 0, !.ctrl = "missing", !.probe = "none",
              !.event = FALSE, !.hold = FALSE,
              !.trail = IF Witness = 3 THEN Mark(3,1,TRUE) ELSE Mark(4,1,s.hold)]

ManagerFails ==
    /\ ~s.stable /\ s.manager = "up"
    /\ s' = [s EXCEPT !.manager = "failed", !.run = "absent", !.active = 0,
              !.paused = FALSE, !.retiring = FALSE]

ModelOutage == ~s.stable /\ s' = [s EXCEPT !.model = ~@]

(* What wakes the manager: its first message until one attempt of it works and
   sets the schedule, then the schedule. Both go on after a turn that failed,
   and after a turn that somebody stopped. *)
TurnFails == s.manager = "up" /\ ~s.model /\ s.wakes # "none" /\ UNCHANGED s
TurnStopped == ~s.stable /\ s.manager = "up" /\ s.model /\ s.wakes = "first"
    /\ s' = [s EXCEPT !.wakes = IF Fault \in {"stop-is-final","manager-only"} THEN "none" ELSE @]
FirstTurnWorks == s.manager = "up" /\ s.model /\ s.wakes = "first" /\ s' = [s EXCEPT !.wakes = "schedule"]

(* The regular look of a Worker, or a turn of the manager. The look needs no
   model and no turn. A lost read or reply can stutter or cause another call. *)
CanEnsure == s.manager = "up" /\ (Fault # "manager-only" \/ (s.model /\ s.wakes # "none"))
AfterTurn == IF s.model /\ s.wakes = "first" THEN "schedule" ELSE s.wakes
Ensure(i,v) ==
    /\ CanEnsure /\ s.calls[i] = 0 /\ v <= s.shipped
    /\ s.run \notin Live
    /\ (Fault # "stale-hold" \/ ~s.hold) /\ (Fault # "stale-floor" \/ v >= s.floor)
    /\ s' = [s EXCEPT !.calls[i] = v, !.notice = FALSE, !.wakes = AfterTurn]

(* Control row -> manager session -> marked run, one transaction. A ticket
   tagged 3 belongs to an old lifetime. The partial unique index also
   excludes a second active insert if the caller's read was stale. *)
UniqueActive == s.active = 0 \/ Fault = "unlocked"
(* GenerationSpec expands the receipt part of this same transaction.
   One lifetime, two callers. In the old rule, key 1 means "first";
   key j+1 names predecessor j. After rollback, run 1 sorts above run 2. *)
GenerationKey ==
    IF Fault = "created-at" /\ s.rollback /\ s.generation = 2
    THEN 2 ELSE s.generation + 1

AdmitGeneration(i) ==
    /\ s.calls[i] # 0
    /\ LET key == s.calls[i]
           cleared == [s EXCEPT !.calls[i] = 0]
       IN s' = IF key \in s.receipts
               THEN cleared
               ELSE IF UniqueActive /\ key = s.generation+1
                    THEN [cleared EXCEPT !.generation = @+1, !.active = 1,
                            !.receipts = @ \cup {key}]
                    ELSE cleared

AdmitMarked(i) ==
    /\ s.calls[i] # 0
    /\ LET stale == s.calls[i] = 3
           v == IF stale THEN s.shipped ELSE s.calls[i]
           held == IF Fault = "event-hold" THEN s.event ELSE s.hold
           admit == s.manager = "up" /\ UniqueActive
                    /\ (~stale \/ Fault = "stale-lifetime")
                    /\ (~held \/ Fault \in {"ignore-stop","stale-hold"})
                    /\ (v >= s.floor \/ (Fault = "forget-floor" /\ v >= s.version)
                        \/ (Fault = "stale-floor" /\ s.run = "retired"))
           next == [s EXCEPT !.calls[i] = 0]
       IN s' = IF admit THEN
           [next EXCEPT !.run = "admitted", !.active = @+1, !.ctrl = "missing",
             !.probe = "none", !.version = v, !.floor = IF v > @ THEN v ELSE @,
             !.down = (@ \/ v < s.floor), !.staleStart = (@ \/ stale),
             !.trail = IF Witness = 5 THEN Mark(5,1,v = 2)
                       ELSE Mark(Witness,2,Witness \in {3,4})]
          ELSE next

Start(i) == IF "generation" \in DOMAIN s THEN AdmitGeneration(i) ELSE AdmitMarked(i)

(* Two runs end. With fair ensures and dispatch, a third must start,
   even if the clock stepped back between the first two admissions. *)
GenerationInit ==
    s = [generation |-> 0, active |-> 0, dispatched |-> FALSE,
         calls |-> <<0,0>>, receipts |-> {}, rollback |-> FALSE]
ReadKey(i) ==
    /\ s.active = 0 /\ s.calls[i] = 0
    /\ s' = [s EXCEPT !.calls[i] = GenerationKey]
ClockBack ==
    /\ s.generation = 1 /\ ~s.rollback
    /\ s' = [s EXCEPT !.rollback = TRUE]
SendDispatch ==
    /\ s.active = 1 /\ ~s.dispatched /\ s' = [s EXCEPT !.dispatched = TRUE]
EndGeneration ==
    /\ s.dispatched /\ s.generation < 3
    /\ s' = [s EXCEPT !.active = 0, !.dispatched = FALSE]
GenerationNext ==
    \/ ClockBack \/ SendDispatch \/ EndGeneration
    \/ \E i \in 1..2 : ReadKey(i) \/ Start(i)
    \/ s.generation = 3 /\ s.dispatched /\ UNCHANGED s
GenerationSpec ==
    /\ GenerationInit /\ [][GenerationNext]_s
    /\ WF_s(ReadKey(1)) /\ WF_s(Start(1)) /\ WF_s(SendDispatch) /\ WF_s(EndGeneration)
GenerationTypeOK ==
    /\ s.generation \in 0..3 /\ s.active \in 0..1 /\ s.calls \in [1..2 -> 0..3]
    /\ {s.dispatched,s.rollback} \subseteq BOOLEAN /\ s.receipts = 1..s.generation
FreshSuccessor == (s.generation = 2 /\ s.active = 0) ~> (s.generation = 3 /\ s.dispatched)
W16 == ~(s.rollback /\ s.generation = 3 /\ s.dispatched)

Probe(result) ==
    /\ CanEnsure /\ s.run \in Live
    /\ result \in {s.ctrl,"unreadable"}
    /\ s' = [s EXCEPT !.probe = result, !.wakes = AfterTurn]

(* Fresh dispatch or re-drive the same admitted id on verified NotFound.
   A lost reply leaves the controller live. A stale probe cannot replace it. *)
Dispatch ==
    /\ s.run \in {"admitted","paused"} /\ s.ctrl = "missing"
    /\ (s.probe = "missing" /\ Fault # "no-redrive")
       \/ (s.run = "admitted" /\ s.probe = "none" /\ ~s.stable)
    /\ s' = [s EXCEPT !.ctrl = "live", !.probe = "none",
              !.run = IF Fault = "resume-redrive" /\ s.run = "paused" THEN "running" ELSE @,
              !.trail = IF Witness = 10 THEN Mark(10,0,s.run = "paused")
                        ELSE Mark(7,0,s.stable /\ s.probe = "missing")]

Begin ==
    /\ s.run = "admitted" /\ s.ctrl = "live"
    /\ s' = [s EXCEPT !.run = "running"]

ControllerDies ==
    /\ ~s.stable /\ s.run \in Live /\ s.ctrl = "live"
    /\ s' = [s EXCEPT !.ctrl = "dead"]

Recover ==
    /\ Fault # "no-recover"
    /\ s.run \in {"admitted","running"} \/ (Fault = "repair-paused" /\ s.run = "paused")
    /\ (s.probe = "dead" /\ s.ctrl = "dead") \/ (s.probe = "unreadable" /\ Fault = "unreadable")
    /\ s' = [s EXCEPT !.run = "failed", !.active = 0, !.probe = "none", !.retiring = FALSE,
              !.unsafe = (@ \/ s.ctrl # "dead"), !.trail = Mark(8,0,s.stable)]

Control(by, op) ==
    /\ ~s.stable /\ s.run \in Live /\ (by = "admin" \/ Fault = "agent-control")
    /\ op \in IF s.run = "paused" THEN {"running","stopped","cancelled"}
                                   ELSE {"paused","stopped","cancelled"}
    /\ LET held == op \notin Live
       IN s' = [s EXCEPT !.agent = (@ \/ by # "admin"), !.hold = held, !.event = held,
                !.paused = (op = "paused"), !.retiring = IF held THEN FALSE ELSE @,
                !.run = IF op = "running" /\ s.ctrl = "missing" THEN "admitted" ELSE op,
                !.active = IF held THEN 0 ELSE @,
                !.trail = Mark(4,0,held /\ s.stop = "due" /\ ~s.pass),
                !.lost = (@ \/ (held /\ Fault = "cascade" /\ s.stop = "due")),
                !.stop = IF held /\ Fault = "cascade" THEN "none" ELSE @]

PurgeEvents == s.event /\ s' = [s EXCEPT !.event = FALSE]

RunFails ==
    /\ ~s.stable /\ s.run = "running" /\ s.ctrl = "live"
    /\ \E delivered \in BOOLEAN :
         s' = [s EXCEPT !.run = "failed", !.active = 0, !.notice = delivered, !.retiring = FALSE,
               !.trail = Mark(3,0,s.stop = "due" /\ ~s.pass)]

UpdatePackage == s.shipped = 1 /\ s' = [s EXCEPT !.shipped = 2]

(* Entry recognizes a marked run even when its pinned YAML differs from
   the new package. Persist the minimum version BEFORE returning retire. *)
RaiseFloor(v) ==
    /\ s.run = "running" /\ s.ctrl = "live" /\ ~s.pass /\ ~s.retiring
    /\ v <= s.shipped /\ (Fault # "hash-entry" \/ v = s.version)
    /\ v > s.version \/ (Fault = "hash-change" /\ v # s.version)
    /\ s' = [s EXCEPT !.retiring = TRUE, !.floor = IF v > @ THEN v ELSE @,
              !.down = (@ \/ v < s.version)]
Retire ==
    /\ s.run = "running" /\ s.ctrl = "live" /\ s.retiring
    /\ s' = [s EXCEPT !.run = "retired", !.active = 0, !.retiring = FALSE,
              !.trail = Mark(5,0,s.version = 1 /\ s.floor = 2 /\ s.stop = "due")]

EndSession == s.stop = "none" /\ s' = [s EXCEPT !.stop = "due"]

Visit ==
    /\ s.run = "running" /\ s.ctrl = "live" /\ ~s.pass
    /\ ~s.retiring /\ s.version = s.shipped
    /\ s' = [s EXCEPT !.pass = TRUE]

PassEnds ==
    /\ s.pass
    /\ \E done \in BOOLEAN :
       LET commit == done /\ s.stop = "due"
       IN s' = [s EXCEPT !.pass = FALSE, !.stop = IF commit THEN "done" ELSE @,
                 !.trail = IF Witness = 5 THEN Mark(5,2,commit /\ s.version = 2 /\ s.run = "running")
                           ELSE Mark(Witness,3,commit /\ Witness \in {3,4} /\ s.run = "running")]

(* Live cases eventually get a stable service interval. An admitted row may already be stranded then: only the verified
   recovery path can help. *)
Stabilize ==
    /\ s.manager = "up" /\ ~s.hold /\ s.run # "paused"
    /\ s' = [s EXCEPT !.stable = TRUE]

Next ==
    \/ ManagerRestart \/ NewLifetime \/ ManagerFails \/ ModelOutage \/ TurnFails \/ TurnStopped \/ FirstTurnWorks \/ RunFails
    \/ UpdatePackage \/ Dispatch \/ Begin \/ ControllerDies \/ Recover \/ PurgeEvents
    \/ Probe(s.ctrl) \/ (~s.stable /\ Probe("unreadable"))
    \/ Retire \/ \E v \in 1..2 : RaiseFloor(v)
    \/ \E i \in 1..2 : Start(i) \/ \E v \in 1..2 : Ensure(i,v)
    \/ \E by \in {"admin","manager"}, op \in Live \cup {"stopped","cancelled"} : Control(by,op)
    \/ EndSession \/ Visit \/ PassEnds \/ Stabilize

Spec == Init /\ [][Next]_s
TypeOK ==
    /\ s.manager \in {"boot","up","failed"} /\ s.wakes \in {"first","schedule","none"} /\ s.calls \in [1..2 -> 0..3]
    /\ s.run \in Live \cup {"absent","stopped","cancelled","failed","retired"}
    /\ s.ctrl \in {"missing","live","dead"} /\ s.probe \in {"none","missing","live","dead","unreadable"}
    /\ s.active \in 0..2 /\ s.trail \in 0..4 /\ s.stop \in {"none","due","done"}
    /\ {s.model,s.hold,s.event,s.agent,s.unsafe,s.down,s.notice,s.pass,s.stable,s.lost} \subseteq BOOLEAN
    /\ {s.paused,s.retiring,s.staleStart} \subseteq BOOLEAN
    /\ s.shipped \in 1..2 /\ s.version \in 0..2 /\ s.floor \in 1..2
AtMostOneActive == s.active <= 1
NoAgentControl == ~s.agent
AdminHold == s.hold => s.active = 0
PausePreserved == s.paused => s.run = "paused"
CurrentLifetime == ~s.staleStart
NoDowngrade == ~s.down
VerifiedRepair == ~s.unsafe
StopKept == ~s.lost
W3 == s.trail # 4
W4 == s.trail # 4
W5 == s.trail # 3
W7 == ~(s.trail = 1 /\ s.run = "running")
W8 == ~(s.trail = 1 /\ s.run = "running" /\ s.ctrl = "live")
W10 == ~(s.trail = 1 /\ s.run = "paused" /\ s.ctrl = "live")
W11 == ~(s.run = "paused" /\ s.ctrl = "dead" /\ s.probe = "dead")

LiveSpec ==
    /\ Spec /\ <>s.stable
    /\ WF_s(Start(1)) /\ (Fault # "no-manager" => SF_s(Ensure(1,s.shipped)))
    /\ WF_s(Probe(s.ctrl)) /\ WF_s(Dispatch) /\ WF_s(Begin) /\ WF_s(Recover)
    /\ WF_s(Visit) /\ WF_s(PassEnds) /\ WF_s(RaiseFloor(s.shipped)) /\ WF_s(Retire) /\ WF_s(FirstTurnWorks)
RunRecovers == <>[](s.run = "running" /\ s.ctrl = "live") /\ []<>s.pass
ManagerGetsItsTimer == (s.stable /\ s.model) ~> s.wakes = "schedule"
UpgradeCompletes == (s.shipped = 2 /\ s.stable) ~> (s.version = 2 /\ s.run = "running")

(* Directed refinement: independent reads can straddle a replacement.
   The initial marked run has a pending visit. The replacement may belong
   to the same manager or its successor. A delayed write takes the control
   row, manager, run and visit locks in that order, as applicable. *)
FenceInit ==
    s = [life |-> 1, attested |-> 1, id |-> 1, visit |-> 1, status |-> "running",
         caller |-> 0, target |-> 0, delayed |-> FALSE, result |-> "none",
         writer |-> 0, count |-> 0, floor |-> 1]
ReadManager ==
    /\ s.caller = 0 /\ s.life = 1
    /\ s' = [s EXCEPT !.caller = s.life]
ReadMarkedRun ==
    /\ s.caller # 0 /\ s.target = 0
    /\ s' = [s EXCEPT !.target = s.id]
ArchiveManager ==
    /\ s.life = 1
    /\ s' = [s EXCEPT !.life = 2, !.status = "ended"]
ReplaceRun ==
    /\ s.status = "ended" /\ s.id = 1
    /\ \E state \in {"missing","dead","running"} :
        s' = [s EXCEPT !.id = 2, !.attested = s.life, !.status = state]

(* Read the caller's lifetime again under the lock, not just in preflight.
   A missing dispatch and a dead controller are distinct repair paths. *)
ManagerWrite(op) ==
    /\ s.target = s.id /\ s.caller # 0
    /\ LET current == s.caller = s.life /\ (op = "attach" \/ s.caller = s.attested)
           allowed == current \/ Fault = op
       IN s' = [s EXCEPT !.writer = IF allowed THEN s.caller ELSE 0,
                 !.result = IF allowed THEN "accepted" ELSE "refused"]
AttachDefinition == s.status = "ended" /\ ManagerWrite("attach")
RepairRun == s.status = "dead" /\ ManagerWrite("repair")
RedriveRun == s.status = "missing" /\ ManagerWrite("redrive")

(* Entry captured (life 1, run 1, visit 1). Work can outlive its visit.
   Node IDs in production also identify the run. A stop request is active
   until its controller settles it. This is not a cleanup lease fence. *)
ReadPass ==
    /\ s.id = 1 /\ s.life = 1 /\ s.visit = 1 /\ s.status = "running"
    /\ s' = [s EXCEPT !.delayed = TRUE]
CurrentVisit == s.life = 1 /\ s.attested = 1 /\ s.id = 1 /\ s.visit = 1 /\ s.status = "running"
PassWrite(op) ==
    /\ s.delayed
    /\ LET allowed == CASE Fault = "summary-run" /\ op = "summary" ->
                                s.life = 1 /\ s.visit = 1 /\ s.status = "running"
                       [] Fault = "summary-visit" /\ op = "summary" ->
                                s.life = 1 /\ s.id = 1 /\ s.status = "running"
                       [] Fault = "floor-pause" /\ op = "floor" -> CurrentVisit \/ s.status = "paused"
                       [] Fault = "floor-stop" /\ op = "floor" -> CurrentVisit \/ s.status = "stopping"
                       [] Fault = "floor-life" /\ op = "floor" -> CurrentVisit \/ (s.life = 2 /\ s.status = "running")
                       [] OTHER -> CurrentVisit
       IN s' = [s EXCEPT !.result = IF allowed THEN "accepted" ELSE "refused",
                 !.count = IF allowed /\ op = "summary" THEN @+1 ELSE @,
                 !.floor = IF allowed /\ op = "floor" THEN 2 ELSE @]
WriteSummary == PassWrite("summary")
WriteFloor == PassWrite("floor")

FenceRace ==
    \/ s.caller = 0 /\ ~s.delayed /\ (ReadManager \/ ReadPass)
    \/ s.caller # 0 /\ (ReadMarkedRun \/ AttachDefinition \/ RepairRun \/ RedriveRun)
    \/ s.delayed /\ (WriteSummary \/ WriteFloor)
    \/ (s.caller # 0 \/ s.delayed) /\ (ArchiveManager \/ ReplaceRun)
    \/ s.delayed /\ s.status = "running" /\ s' = [s EXCEPT !.visit = 2]
    \/ (s.caller # 0 \/ s.delayed) /\ s.status = "running" /\ s' = [s EXCEPT !.status = "ended"]
    \/ s.delayed /\ s.status = "running" /\ \E op \in {"paused","stopping"} : s' = [s EXCEPT !.status = op]
    \/ s.target # 0 /\ (s.target # s.id \/ s.status = "running") /\ s' = [s EXCEPT !.result = "refused"]
FenceNext ==
    IF s.result = "none" THEN FenceRace ELSE UNCHANGED s
FenceSpec == FenceInit /\ [][FenceNext]_s
FenceTypeOK ==
    /\ {s.life,s.attested,s.id,s.visit} \subseteq 1..2 /\ {s.caller,s.target} \subseteq 0..2
    /\ s.status \in {"running","paused","stopping","ended","missing","dead"}
    /\ s.delayed \in BOOLEAN
    /\ s.result \in {"none","accepted","refused"} /\ s.writer \in 0..2 /\ s.count \in 0..1 /\ s.floor \in 1..2
OnlyCurrentManagerWrites == s.writer = 0 \/ s.writer = s.life
OnlyCurrentSummary == s.count = 0 \/ (s.id = 1 /\ s.visit = 1 /\ s.life = 1 /\ s.status = "running")
OnlyCurrentFloor == s.floor = 1 \/ (s.life = 1 /\ s.id = 1 /\ s.visit = 1 /\ s.status = "running")
W13 == ~(s.result = "refused" /\ s.life = 2 /\ s.target = 2 /\ s.status = "dead" /\ ~s.delayed)
W14 == ~(s.result = "refused" /\ s.delayed /\ s.id = 2 /\ s.caller = 0)
W15 == s.result # "accepted"
=============================================================================
