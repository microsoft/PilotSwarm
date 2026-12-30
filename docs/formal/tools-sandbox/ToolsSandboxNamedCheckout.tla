---------------------- MODULE ToolsSandboxNamedCheckout ----------------------
(* Refines ToolsSandboxLifecycle.WorkspaceRetainForSandbox and
   WorkspaceReleaseSandbox for the example repository service. Seven
   independent views use the same state variable and different initial
   predicates. A successful release permanently ends the logical hold,
   even when the service preserves the checkout. A mount lease is not a
   CMS writer lease. Receipt numbers stand for distinct opaque tokens.
   Not modelled: Git internals, transport, ordinary clones, durability of the
   catalog primitive, simultaneous service processes, or operator recovery. *)
EXTENDS Naturals
CONSTANT Fault
VARIABLE s

(* A queue waiter remembers an observation, not permission to act. *)
Init ==
    s = [phase |-> "preparing", queued |-> "none", result |-> "none",
         generation |-> 1, seen |-> 0, minted |-> "none", lease |-> 0,
         owner |-> 0, last |-> 0, mounted |-> FALSE, duplicate |-> "none"]

QueueReconcile ==
    /\ s.phase = "preparing" /\ s.queued = "none"
    /\ s' = [s EXCEPT !.queued = "waiting"]

FinishRetain ==
    /\ s.phase = "preparing"
    /\ s' = [s EXCEPT !.phase = "retained"]

ReconcileRelease ==
    /\ s.queued = "waiting"
    /\ LET allowed == s.phase = "preparing" \/
                      (Fault = "preflight" /\ s.phase = "retained" /\ ~s.mounted)
       IN s' = [s EXCEPT !.queued = "done",
                 !.phase = IF allowed THEN "closed" ELSE @,
                 !.result = IF allowed THEN s.phase ELSE "unchanged"]

(* A caller can present a stale generation (2) or wait past closure.
   minted captures the phase at hand-out, not the phase after release. *)
QueueDescribe ==
    /\ s.phase = "retained" /\ s.seen = 0
    /\ \E g \in 1..2 : s' = [s EXCEPT !.seen = g]

MintRefs ==
    /\ s.seen # 0 /\ s.minted = "none"
    /\ s.phase = "retained" \/ Fault = "stale-record"
    /\ s.seen = s.generation \/ Fault = "generation"
    /\ s' = [s EXCEPT !.minted = s.phase]

(* Tokens 1 and 2 may belong to the same worker. mounted is independent
   caller state: an unrelated detach must not lift the deletion fence. *)
Attach ==
    /\ s.phase = "retained" /\ s.last < 2
    /\ \E w \in 1..2 :
        s' = [s EXCEPT !.owner = w, !.lease = s.last + 1,
                       !.last = s.last + 1, !.mounted = TRUE]

Detach ==
    /\ s.lease # 0
    /\ \E worker \in 1..2, token \in 1..s.last :
        /\ worker = s.owner \/ Fault = "worker"
        /\ token = s.lease \/ Fault = "instance"
        /\ s' = [s EXCEPT !.lease = 0, !.owner = 0,
                          !.mounted = ~(worker = s.owner /\ token = s.lease)]

(* The first release carries the exact workspace reference. A second
   request can arrive before its predecessor has reported preservation. *)
QueueDuplicate ==
    /\ s.phase = "retained" /\ s.duplicate = "none"
    /\ s' = [s EXCEPT !.duplicate = "waiting"]

Release ==
    /\ s.phase = "retained"
    /\ s.lease = 0 \/ Fault = "active-mount"
    /\ \E outcome \in {"closed","preserved"} : s' = [s EXCEPT !.phase = outcome]

ReplayRelease ==
    /\ s.duplicate = "waiting" /\ s.phase \in {"closed","preserved"}
    /\ s' = [s EXCEPT !.duplicate = IF Fault = "replay" THEN "closed" ELSE s.phase]

Next == QueueReconcile \/ FinishRetain \/ ReconcileRelease \/ QueueDescribe
        \/ MintRefs \/ Attach \/ Detach \/ QueueDuplicate \/ Release \/ ReplayRelease
        \/ (s.phase \in {"closed","preserved"} /\ UNCHANGED s)
Spec == Init /\ [][Next]_s
TypeOK ==
    /\ s.phase \in {"preparing","retained","closed","preserved"}
    /\ s.queued \in {"none","waiting","done"}
    /\ s.result \in {"none","preparing","retained","unchanged"}
    /\ s.minted \in {"none","retained","closed","preserved"}
    /\ s.duplicate \in {"none","waiting","closed","preserved"}
    /\ s.generation \in 1..2 /\ s.mounted \in BOOLEAN
    /\ {s.seen,s.lease,s.owner,s.last} \subseteq 0..2
PreparingOnly == s.result # "retained"
LiveRefsOnly == s.minted = "none" \/ (s.minted = "retained" /\ s.seen = s.generation)
MountProtected == s.mounted => (s.phase = "retained" /\ s.lease # 0)
SameReceipt == s.duplicate \in {"none","waiting",s.phase}
W_NoQueuedRefusal == ~(s.result = "unchanged" /\ s.phase = "retained")
W_NoSecondMount == ~(s.mounted /\ s.lease = 2 /\ s.minted = "retained")
W_NoPreservedReplay == ~(s.duplicate = "preserved")

(* A fresh occupied target never becomes a reservation. A failed clone
   stays preparing. Subsequent reconciliation may remove recorded staging,
   or a promoted folder of proven identity, but not an unknown occupant.
   The entry can change after a successful inspection.
   Publication is a proof input, not a count of branches ahead. *)
RemovalInit ==
    /\ s \in [origin : {"failed","staging","preparing","retained","preserved"},
              entry : {"ours","other"}, proof : {"published","local","unknown"},
              step : {"open"}, journal : {"none"}, held : {"none"},
              touched : {"none"}, restarted : {FALSE}, moved : {FALSE}]

Inspect ==
    /\ s.step = "open"
    /\ LET approved == s.entry = "ours" /\ s.origin # "failed" /\
                       (s.origin # "retained" \/ s.proof = "published" \/ Fault = "branch-count")
       IN s' = [s EXCEPT !.step =
                  IF approved THEN "verified"
                  ELSE IF s.origin = "retained" THEN "kept"
                  ELSE IF s.origin = "failed" /\ Fault = "clone-cleanup" THEN "verified"
                  ELSE "refused"]

ReplaceEntry ==
    /\ s.entry = "ours" /\ s.step \in {"verified","intent","held"}
    /\ s' = [s EXCEPT !.entry = "other"]

RecordIntent ==
    /\ s.step = "verified"
    /\ s' = [s EXCEPT !.step = "intent",
                !.journal = IF Fault \in {"late-journal","rename-first"} THEN "none" ELSE "pending"]

TakeCustody ==
    /\ s.step = "intent"
    /\ s' = [s EXCEPT !.held = s.entry, !.moved = TRUE, !.step = "renamed"]

CheckCustody ==
    /\ s.step = "renamed"
    /\ s' = [s EXCEPT !.step = IF s.held = "ours" \/ Fault = "late-check" THEN "held" ELSE "blocked",
               !.journal = IF Fault = "rename-first" THEN "pending" ELSE @]

RemoveContents ==
    /\ s.step = "held"
    /\ s' = [s EXCEPT !.step = "partial",
                !.touched = IF Fault = "by-name" THEN s.entry ELSE s.held]

FinishRemoval ==
    /\ s.step = "partial"
    /\ s' = [s EXCEPT !.step = "done", !.journal = "closed", !.moved = FALSE]

(* A restart loses the volatile handle. Only a recoverable intent permits
   finishing. Unknown identity requires intervention, not a success reply. *)
Restart ==
    /\ ~s.restarted /\ s.step \in {"intent","renamed","held","partial"}
    /\ s' = [s EXCEPT !.restarted = TRUE, !.held = "none",
                       !.step = IF s.journal = "pending" THEN "recovery"
                                ELSE IF s.moved THEN "orphan" ELSE "open"]

RetryAbsent ==
    /\ s.step = "orphan"
    /\ s' = [s EXCEPT !.step = "done"]

RemovalNext == Inspect \/ ReplaceEntry \/ RecordIntent \/ TakeCustody \/ CheckCustody
               \/ RemoveContents \/ FinishRemoval \/ Restart \/ RetryAbsent
               \/ (s.step \in {"done","kept","refused","blocked","recovery"} /\ UNCHANGED s)
RemovalSpec == RemovalInit /\ [][RemovalNext]_s
RemovalTypeOK ==
    /\ s.origin \in {"failed","staging","preparing","retained","preserved"}
    /\ s.entry \in {"ours","other"} /\ s.proof \in {"published","local","unknown"}
    /\ s.step \in {"open","verified","intent","renamed","held","partial","done",
                   "kept","refused","blocked","recovery","orphan"}
    /\ s.journal \in {"none","pending","closed"} /\ {s.restarted,s.moved} \subseteq BOOLEAN
    /\ {s.held,s.touched} \subseteq {"none","ours","other"}
OwnedEntryOnly == s.touched # "other"
FailedCloneKept == s.origin = "failed" => s.touched = "none"
UnpublishedKept == s.origin = "retained" /\ s.proof # "published" => s.touched = "none"
PartialTracked == s.restarted /\ s.touched # "none" => s.journal # "none"
NoOrphanedReceipt == s.step = "done" => ~s.moved
W_NoStagingCleanup == ~(s.step = "done" /\ s.origin = "staging")
W_NoCustodyRecovery == ~(s.step = "recovery" /\ s.moved /\ s.touched = "none")
W_NoRecovery == ~(s.step = "recovery" /\ s.touched = "ours")
W_NoDiscard == ~(s.step = "done" /\ s.origin = "preserved")
W_NoCleanRelease == ~(s.step = "done" /\ s.origin = "retained")
W_NoKeep == ~(s.step = "kept" /\ s.proof = "unknown" /\ s.entry = "ours")

(* A credentialed request does not, by itself, identify a lease instance.
   Same session, worker and folder. A delayed provider call from turn 1
   follows the second attach; this is distinct from a delayed HTTP DELETE
   which already carries its own frozen token. *)
LeaseInit == s = [turn |-> 0, cached |-> 0, active |-> 0, pending |-> 0,
                  sent |-> FALSE, terminal |-> FALSE, skipped |-> FALSE]
AttachTurn ==
    /\ s.turn < 2 /\ ~s.terminal
    /\ s' = [s EXCEPT !.turn = @ + 1, !.cached = s.turn + 1, !.active = s.turn + 1]
SendOldRelease ==
    /\ s.turn > 0 /\ ~s.sent /\ ~s.terminal
    /\ LET skip == s.cached > 1 /\ Fault # "latest-cache"
       IN s' = [s EXCEPT !.sent = TRUE, !.skipped = skip,
                 !.cached = IF skip THEN @ ELSE 0,
                 !.pending = IF skip THEN 0 ELSE s.cached]
ApplyDelete ==
    /\ s.pending > 0
    /\ s' = [s EXCEPT !.active = IF s.pending = s.active THEN 0 ELSE @, !.pending = 0]
(* Only the host attests that a session has ended. No new attachment for
   that session follows. End-of-session signalling is an external premise. *)
EndSession ==
    /\ s.turn > 0 /\ ~s.terminal
    /\ s' = [s EXCEPT !.terminal = TRUE]
TerminalRelease ==
    /\ s.active # 0
    /\ s.terminal \/ Fault = "worker-terminal"
    /\ s' = [s EXCEPT !.active = 0]
LeaseNext == AttachTurn \/ SendOldRelease \/ ApplyDelete \/ EndSession \/ TerminalRelease
             \/ (s.terminal /\ s.active = 0 /\ UNCHANGED s)
LeaseSpec == LeaseInit /\ [][LeaseNext]_s
LeaseTypeOK == {s.turn,s.cached,s.active,s.pending} \subseteq 0..2 /\ {s.sent,s.terminal,s.skipped} \subseteq BOOLEAN
NewTurnKeepsLease == s.turn = 2 /\ ~s.terminal => s.active = 2
NewTurnKeepsHandle == s.turn = 2 /\ ~s.terminal => s.cached = 2
W_NoLateDelete == ~(s.turn = 2 /\ s.pending = 1 /\ s.active = 2)
W_NoTerminal == ~(s.terminal /\ s.turn = 2 /\ s.active = 0)
W_NoSkippedRelease == ~(s.skipped /\ s.turn = 2 /\ s.active = 2 /\ s.cached = 2 /\ s.pending = 0 /\ ~s.terminal)

(* The private and public names are controlled by one service per root.
   A crash between an intent, placeholder creation, rename and phase update
   loses open descriptors. Recovery checks the recorded inode at both names.
   A receipt here means adoption on install or verified custody on removal.
   "blocked" means operator recovery, never permission to adopt or delete. *)
MoveInit ==
    s \in [op : {"install","remove"}, step : {"start"}, intent : {FALSE},
           src : {"ours"}, dest : {"absent"}, cut : {"none"}, receipt : {FALSE}]
WriteAhead ==
    /\ s.step = "start"
    /\ s' = [s EXCEPT !.intent = Fault # "no-intent", !.step = "intent"]
Placeholder ==
    /\ s.step = "intent"
    /\ s' = [s EXCEPT !.step = "placeholder", !.dest = "empty"]
Rename ==
    /\ s.step = "placeholder"
    /\ s' = [s EXCEPT !.step = "renamed", !.src = "absent", !.dest = "ours"]
LoseIdentity ==
    /\ s.step = "renamed" /\ s.dest = "ours"
    /\ s' = [s EXCEPT !.dest = "other"]
CrashMove ==
    /\ s.step \in {"intent","placeholder","renamed"}
    /\ s' = [s EXCEPT !.cut = s.step, !.step = "restart"]
Locate ==
    /\ s.step \in {"restart","renamed"}
    /\ s' = [s EXCEPT !.step =
        CASE s.step = "restart" /\ ~s.intent -> "lost"
          [] s.dest = "ours" \/ (Fault = "trust-name" /\ s.dest = "other") -> "verified"
          [] s.src = "ours" -> "undo"
          [] OTHER -> "blocked"]
CompleteMove ==
    /\ s.step \in {"verified","undo"}
    /\ s' = [s EXCEPT !.step = "complete", !.receipt = s.step = "verified",
               !.intent = FALSE, !.dest = IF s.step = "undo" THEN "absent" ELSE @]
MoveNext == WriteAhead \/ Placeholder \/ Rename \/ LoseIdentity \/ CrashMove \/ Locate
            \/ CompleteMove \/ (s.step \in {"complete","blocked","lost"} /\ UNCHANGED s)
MoveSpec == MoveInit /\ [][MoveNext]_s
MoveTypeOK ==
    /\ s.op \in {"install","remove"}
    /\ s.step \in {"start","intent","placeholder","renamed","restart","verified","undo","lost","blocked","complete"}
    /\ s.src \in {"ours","absent"} /\ s.dest \in {"ours","absent","empty","other"}
    /\ s.cut \in {"none","intent","placeholder","renamed"} /\ {s.receipt,s.intent} \subseteq BOOLEAN
MoveTracked == s.cut = "renamed" => s.step # "lost"
CorrectIdentity == s.receipt => s.dest = "ours"
UndoSafe == s.step = "complete" /\ ~s.receipt => s.src = "ours" /\ s.dest = "absent"
W_NoInstallRecovery == ~(s.cut = "renamed" /\ s.receipt /\ s.op = "install")
W_NoRemovalRecovery == ~(s.cut = "renamed" /\ s.receipt /\ s.op = "remove")
W_NoPlaceholderUndo == ~(s.cut = "placeholder" /\ s.step = "complete" /\ ~s.receipt)
W_NoRefusal == ~(s.cut = "renamed" /\ s.step = "blocked")

(* Two independent acquisitions for one session, checkout, folder and turn.
   The service accepts increasing proposed epochs, not time of creation
   at the sender. Epoch 1 may be delivered again after admission 2.
   A stale proposal is refused. A higher proposal is a new request.
   A second live same-turn grant assumes the prior receipt was presented.
   Epoch 3 is reserved for the erroneous third grant on a duplicate POST.
   The worker clocks are input data; none is assumed to advance globally. *)
ReceiptInit ==
    s \in [worker2 : {1,2}, clock : {"ordered","skew","equal"},
           issued : {0}, active : {0}, seen : {{}}, cache : {0},
           replay : {"none"}, request : {0}, deletes : {0},
           retired : {FALSE}, lost : {FALSE}]

(* Epoch and receipt are recorded together at admission. The first
   response need not have arrived when the second Worker takes over. *)
AdmitReceipt ==
    /\ s.issued < 2
    /\ s.issued = 0 \/ s.active = 0 \/ (s.worker2 = 1 /\ 1 \in s.seen)
    /\ s' = [s EXCEPT !.issued = @ + 1, !.active = s.issued + 1]

LoseReply ==
    /\ s.issued >= 1 /\ 1 \notin s.seen /\ ~s.lost /\ s.replay = "none"
    /\ s' = [s EXCEPT !.lost = TRUE]

FirstExpires ==
    /\ s.issued = 1 /\ s.active = 1
    /\ s' = [s EXCEPT !.active = 0]

ClockWins ==
    /\ s.worker2 = 2
    /\ (Fault = "clock-skew" /\ s.clock = "skew")
       \/ (Fault = "clock-tie" /\ s.clock = "equal")

ReplayAcquire ==
    /\ s.issued >= 1 /\ s.replay = "none"
    /\ LET remint == Fault = "reissue" /\ s.issued = 1
           replace == s.issued = 2 /\ ~s.retired /\ ClockWins
           resurrect == s.retired /\ Fault = "forget"
       IN s' = [s EXCEPT
           !.replay = IF s.issued = 1 THEN "current"
                      ELSE IF s.retired THEN "ended" ELSE "stale",
           !.active = IF remint THEN 3 ELSE IF replace \/ resurrect THEN 1 ELSE @]

DeliverReceipt ==
    /\ \E n \in 1..s.issued :
        /\ n \notin s.seen
        /\ n # 1 \/ ~s.lost
        /\ s' = [s EXCEPT !.seen = @ \cup {n},
                     !.cache = IF n > @ \/ Fault = "late-reply" THEN n ELSE @]

(* The old provider looked up the current lease by Worker and turn. That
   can send a perfectly valid DELETE for the wrong attachment. *)
SendFirstDetach ==
    /\ 1 \in s.seen /\ s.request = 0
    /\ s' = [s EXCEPT !.request =
          IF Fault = "worker-turn" /\ s.worker2 = 1 THEN s.cache ELSE 1]

ApplyFirstDetach ==
    /\ s.request # 0 /\ s.deletes < 2
    /\ s' = [s EXCEPT !.deletes = @ + 1,
                !.active = IF @ = s.request \/ (Fault = "stale-delete" /\ s.deletes = 1)
                           THEN 0 ELSE @]

ReleaseSuccessor ==
    /\ 2 \in s.seen /\ s.active = 2
    /\ s' = [s EXCEPT !.active = 0, !.retired = TRUE]

ReceiptNext == AdmitReceipt \/ LoseReply \/ FirstExpires \/ ReplayAcquire \/ DeliverReceipt
               \/ SendFirstDetach \/ ApplyFirstDetach \/ ReleaseSuccessor
               \/ (s.retired /\ UNCHANGED s)
ReceiptSpec == ReceiptInit /\ [][ReceiptNext]_s
ReceiptTypeOK ==
    /\ s.worker2 \in 1..2 /\ s.clock \in {"ordered","skew","equal"}
    /\ {s.issued,s.cache,s.request,s.deletes} \subseteq 0..2
    /\ s.active \in 0..3 /\ s.seen \subseteq 1..2
    /\ s.replay \in {"none","current","stale","ended"}
    /\ {s.retired,s.lost} \subseteq BOOLEAN
SecondStillHeld == s.issued = 2 /\ ~s.retired => s.active = 2
ReplayDoesNotMint == s.active # 3
NoRevival == s.retired => s.active = 0
NoReceiptRollback == 2 \in s.seen => s.cache = 2
W_NoSameTurnDetach == ~(s.worker2 = 1 /\ s.seen = {1,2} /\ s.active = 2 /\ s.deletes = 2)
W_NoSkew == ~(s.worker2 = 2 /\ s.clock = "skew" /\ s.replay = "stale" /\ s.active = 2)
W_NoTie == ~(s.worker2 = 2 /\ s.clock = "equal" /\ s.replay = "stale" /\ s.active = 2)
W_NoReplay == ~(s.lost /\ s.replay = "current" /\ s.active = 1 /\ 1 \notin s.seen)
W_NoEndedReplay == ~(s.retired /\ s.replay = "ended" /\ s.active = 0)

(* Without an SDK receipt, ambiguous nonterminal callbacks retain
   protection. Terminal notification attests that the session has ended.
   The fifo fault counts callbacks, not successful acquisitions. *)
HoldInit == s = [calls |-> 0, attempts |-> 0, token |-> 0,
                 wire |-> 0, ended |-> FALSE, released |-> FALSE]
AddHold ==
    /\ s.calls < 2 /\ ~s.ended
    /\ s' = [s EXCEPT !.calls = @ + 1, !.token = s.calls + 1]
ReleaseFirstHold ==
    /\ s.calls > 0 /\ s.attempts < 2 /\ ~s.ended
    /\ LET send == IF Fault = "fifo" THEN s.attempts + 1 = s.calls
                   ELSE ~s.released /\ s.calls = 1
       IN s' = [s EXCEPT !.attempts = @ + 1, !.released = TRUE,
                           !.wire = IF send THEN s.token ELSE @]
EndLease ==
    /\ s.wire # 0 /\ s.wire = s.token
    /\ s' = [s EXCEPT !.token = 0, !.wire = 0]
FinalCallback ==
    /\ s.calls = 2 /\ ~s.ended
    /\ s' = [s EXCEPT !.ended = TRUE, !.wire = s.token]
HoldNext == AddHold \/ ReleaseFirstHold \/ EndLease \/ FinalCallback
            \/ ((s.ended \/ s.attempts = 2) /\ UNCHANGED s)
HoldSpec == HoldInit /\ [][HoldNext]_s
HoldTypeOK == /\ {s.calls,s.attempts,s.token,s.wire} \subseteq 0..2
              /\ {s.ended,s.released} \subseteq BOOLEAN
ReplayKeepsSecond == s.calls = 2 /\ ~s.ended => s.token = 2
W_NoDuplicateCallback == ~(s.attempts = 2 /\ s.calls = 2 /\ ~s.ended /\ s.token = 2)
W_NoFinalCallback == ~(s.attempts = 2 /\ s.ended /\ s.token = 0)

(* The persisted maximum lasts for this generation. The last32 fault
   remembers only 32 IDs. All 40 requests have the same turn. Each is released before the next,
   so no active lease exists to block a late replay of the first request. *)
WindowInit == s = [grants |-> 0, active |-> 0, high |-> 0,
                   retried |-> FALSE, elapsed |-> FALSE, restarted |-> FALSE]
NewGrant ==
    /\ s.grants < 40 /\ s.active = 0 /\ ~s.elapsed /\ ~s.retried
    /\ s' = [s EXCEPT !.grants = @ + 1, !.active = s.grants + 1,
              !.high = s.grants + 1]
DropGrant ==
    /\ s.active > 0 /\ ~s.retried
    /\ s' = [s EXCEPT !.active = 0]
ExpireMark ==
    /\ s.grants > 0 /\ s.active = 0 /\ ~s.elapsed
    /\ s' = [s EXCEPT !.elapsed = TRUE,
              !.high = IF Fault = "day" THEN 0 ELSE @]
RestartService ==
    /\ ~s.restarted /\ s.active = 0 /\ s.grants > 0 /\ ~s.retried
    /\ s' = [s EXCEPT !.restarted = TRUE, !.high = IF Fault = "restart" THEN 0 ELSE @]
RetryFirst ==
    /\ s.grants > 0 /\ s.active = 0 /\ ~s.retried
    /\ s' = [s EXCEPT !.retried = TRUE,
              !.active = IF 1 > s.high \/ (Fault = "last32" /\ s.grants > 32) THEN 1 ELSE 0]
WindowNext == NewGrant \/ DropGrant \/ ExpireMark \/ RestartService \/ RetryFirst
              \/ (s.retried /\ UNCHANGED s)
WindowSpec == WindowInit /\ [][WindowNext]_s
WindowTypeOK == /\ {s.active,s.grants,s.high} \subseteq 0..40
                /\ {s.elapsed,s.retried,s.restarted} \subseteq BOOLEAN
NoGrantOnReplay == s.retried => s.active = 0
W_NoLongReplay == ~(s.grants = 40 /\ s.elapsed /\ s.restarted /\ s.retried /\ s.active = 0)
=============================================================================
