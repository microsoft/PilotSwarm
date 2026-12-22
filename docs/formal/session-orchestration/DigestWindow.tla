------------------------------ MODULE DigestWindow ------------------------------
(***************************************************************************)
(* The child-update batch window and the give-back (orchestration/ at      *)
(* 5d8eaa46, latest 1.0.83). A child update opens the pending digest with  *)
(* startedAtMs (bufferChildUpdate); the digest's own turn is due at        *)
(* startedAtMs + childUpdateBatchMs (nextTimerCandidate, queue.ts 577-596; *)
(* the drain race sets ready at the deadline, 943-975); a prompt the drain *)
(* queues takes the pending digest into its text earlier (1309-1315), and *)
(* a turn-running timer takes it too (turn.ts). A given-back digest is     *)
(* merged with startedAtMs = min of both (restorePendingChildDigest,       *)
(* lifecycle.ts), skipping an entry a later queued prompt carries newer.   *)
(* One child; entries 1..U arrive in order (a newer one supersedes); time *)
(* is in ticks, the window B ticks. Tick cannot pass a due digest (its     *)
(* timer fires on time; a queued prompt runs first, at once).              *)
(*                                                                         *)
(* Issue 584 (1.0.89 in place): a turn of a Workflow agent session whose   *)
(* visit is over is not run (Skip, at most MaxSkip of them). It gives back *)
(* the entry that its text held, and that entry is parked: it opens no     *)
(* window and starts no turn (childDigestWindowOpen, nextTimerCandidate).  *)
(* A new update takes it out of the parking (bufferChildUpdate), and every *)
(* turn that starts takes it (takeParkedChildDigest): the queued prompt    *)
(* that runs next, or a turn that something else starts (OtherTurn).       *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS U, B, T, MaxPrompts, MaxSkip,
          Fault   \* "none"; "fresh-window": a give-back restarts the window; "park-opens-window": a parked entry is due like
                  \* any other; "queued-leaves-parked": only a prompt that arrives takes a parked entry, a queued one does not

ASSUME U \in 1..3 /\ B \in 1..3 /\ T \in 1..8 /\ MaxPrompts \in 1..3 /\ MaxSkip \in 0..3
ASSUME Fault \in {"none", "fresh-window", "park-opens-window", "queued-leaves-parked"}

VARIABLES now, arr, nextU, pd, start, fifo, prompts, delivered, gh,
          parked, skips, again     \* again: a parked entry started a turn, with nothing new
vars == <<now, arr, nextU, pd, start, fifo, prompts, delivered, gh, parked, skips, again>>

Init == now = 0 /\ arr = [u \in 1..U |-> 0] /\ nextU = 1 /\ pd = 0 /\ start = 0 /\ fifo = <<>>
        /\ prompts = 0 /\ delivered = <<>> /\ gh = {} /\ parked = FALSE /\ skips = 0 /\ again = FALSE

Waits == pd # 0 /\ (~parked \/ Fault = "park-opens-window")
Due == Waits /\ (now >= start + B \/ now = T)   \* at the horizon T the timer fires too

Tick == now < T /\ ~Due /\ now' = now + 1 /\ UNCHANGED <<arr, nextU, pd, start, fifo, prompts, delivered, gh, parked, skips, again>>

Update ==
    /\ nextU <= U
    /\ arr' = [arr EXCEPT ![nextU] = now]
    /\ start' = IF pd = 0 \/ parked THEN now ELSE start
    /\ pd' = nextU /\ nextU' = nextU + 1 /\ parked' = FALSE
    /\ UNCHANGED <<now, fifo, prompts, delivered, gh, skips, again>>

(* The drain queues a prompt; it takes the pending digest into its text,   *)
(* but not a parked one, which waits for a turn.                           *)
Prompt ==
    /\ prompts < MaxPrompts /\ Len(fifo) < 2
    /\ fifo' = Append(fifo, [e |-> IF parked THEN 0 ELSE pd, s |-> start])
    /\ pd' = (IF parked THEN pd ELSE 0) /\ prompts' = prompts + 1
    /\ UNCHANGED <<now, arr, nextU, start, delivered, gh, parked, skips, again>>

Deliver(e) == delivered' = IF e = 0 THEN delivered ELSE Append(delivered, e)

(* A turn takes the parked entry with the one its text holds; when both    *)
(* are of the one child, the text tells only what is newer than its own.   *)
Takes == parked /\ Fault # "queued-leaves-parked"
Told(e) == IF Takes /\ pd > e THEN (IF e = 0 THEN <<pd>> ELSE <<e, pd>>) ELSE IF e = 0 THEN <<>> ELSE <<e>>

(* A queued prompt runs.                                                   *)
Dispatch ==
    /\ fifo # <<>> /\ delivered' = delivered \o Told(Head(fifo).e) /\ fifo' = Tail(fifo)
    /\ pd' = (IF Takes THEN 0 ELSE pd) /\ parked' = (parked /\ ~Takes)
    /\ gh' = gh \cup (IF Takes THEN {"parkedTaken"} ELSE IF parked THEN {"parkedLeft"} ELSE {})
    /\ UNCHANGED <<now, arr, nextU, start, prompts, skips, again>>

(* A turn that something else starts (a wait that ended, an answer).       *)
OtherTurn == parked /\ fifo = <<>> /\ delivered' = Append(delivered, pd) /\ pd' = 0 /\ parked' = FALSE
             /\ UNCHANGED <<now, arr, nextU, start, fifo, prompts, gh, skips, again>>

(* The queued prompt's turn is not run: its visit is over. A live digest   *)
(* takes the entry back into its window; else the entry is parked.         *)
SkipPrompt ==
    /\ fifo # <<>> /\ skips < MaxSkip /\ skips' = skips + 1 /\ fifo' = Tail(fifo)
    /\ LET e == Head(fifo).e IN
       /\ pd' = (IF e > pd THEN e ELSE pd) /\ parked' = (parked \/ (pd = 0 /\ e # 0))
       /\ gh' = gh \cup (IF e # 0 /\ pd = 0 THEN {"parked"} ELSE {})
    /\ UNCHANGED <<now, arr, nextU, start, prompts, delivered, again>>

(* A cancel drops the head prompt; its digest is given back unless a later *)
(* queued prompt carries a newer entry; the window keeps the older start.  *)
Cancel ==
    /\ fifo # <<>>
    /\ LET it == Head(fifo)
           later == \E i \in 2..Len(fifo) : fifo[i].e > it.e
           give == it.e # 0 /\ ~later
       IN /\ fifo' = Tail(fifo)
          /\ IF ~give THEN UNCHANGED <<pd, start, gh>>
             ELSE /\ pd' = IF pd = 0 \/ it.e > pd THEN it.e ELSE pd
                  /\ start' = IF Fault = "fresh-window" THEN now
                              ELSE IF pd = 0 \/ parked THEN it.s ELSE (IF it.s < start THEN it.s ELSE start)
                  /\ gh' = gh \cup {"gaveBack"} \cup (IF it.s + B <= now THEN {"dueAtOnce"} ELSE {})
          /\ parked' = (parked /\ ~give)
    /\ UNCHANGED <<now, arr, nextU, prompts, delivered, skips, again>>

(* The digest's own turn, at its window's end, and only once the FIFO is  *)
(* drained (decide priority 4, queue.ts 1794-1800: after FIFO work).       *)
DigestTurn == Due /\ fifo = <<>> /\ Deliver(pd) /\ pd' = 0
              /\ gh' = gh \cup (IF "gaveBack" \in gh THEN {"windowTurn"} ELSE {})
              /\ parked' = FALSE /\ again' = (again \/ parked)
              /\ UNCHANGED <<now, arr, nextU, start, fifo, prompts, skips>>
(* The digest's own turn is not run either: the entry stays, parked.       *)
SkipDigestTurn == Due /\ fifo = <<>> /\ skips < MaxSkip /\ skips' = skips + 1 /\ parked' = TRUE
                  /\ again' = (again \/ parked) /\ gh' = gh \cup {"parked"}
                  /\ UNCHANGED <<now, arr, nextU, pd, start, fifo, prompts, delivered>>

Done == nextU > U /\ (pd = 0 \/ parked) /\ fifo = <<>> /\ UNCHANGED vars
Next == Tick \/ Update \/ Prompt \/ Dispatch \/ OtherTurn \/ SkipPrompt \/ Cancel \/ DigestTurn \/ SkipDigestTurn \/ Done
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Tick) /\ WF_vars(DigestTurn) /\ WF_vars(Dispatch)

-----------------------------------------------------------------------------
TypeOK == /\ parked \in BOOLEAN /\ skips \in 0..MaxSkip /\ again \in BOOLEAN /\ (parked => pd # 0)
          /\ now \in 0..T /\ pd \in 0..U /\ start \in 0..T /\ Len(fifo) <= 2 /\ Len(delivered) <= U + MaxPrompts
(* Each entry reaches the model at most once, and never after a newer one. *)
Inv_OnceInOrder == \A i, j \in DOMAIN delivered : i < j => delivered[i] < delivered[j]
(* A give-back never extends the window: the pending digest's start is no  *)
(* later than its entry's arrival, so it is due no later than arrival + B  *)
(* (at once if that passed).                                               *)
Inv_WindowNotExtended == pd # 0 /\ ~parked => start <= arr[pd]
Prop_PendingDelivered == (pd # 0) ~> (pd = 0)

(* Issue 584. An entry that was given back starts no turn of its own, or a *)
(* session between two visits would start turns that are not run, one      *)
(* after another ...                                                       *)
Inv_ParkedStartsNoTurn == ~again
(* ... every entry that reached the session is delivered, waits, or was    *)
(* replaced by a newer one ...                                             *)
Held == {pd} \cup {fifo[i].e : i \in DOMAIN fifo} \cup {delivered[i] : i \in DOMAIN delivered}
Inv_NewestNotLost == nextU > 1 => \E e \in Held : e >= nextU - 1
(* ... and the turn that runs next brings the parked one: none is left     *)
(* behind a turn that ran.                                                 *)
Inv_RunningTurnTakesParked == "parkedLeft" \notin gh
W_NoParkedTaken == "parkedTaken" \notin gh

W_NoWindowTurn == "windowTurn" \notin gh
W_NoDueAtOnce == "dueAtOnce" \notin gh
=============================================================================
