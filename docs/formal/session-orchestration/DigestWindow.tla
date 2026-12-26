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
(* the entry that its text held to a slot of its own (ret,                 *)
(* state.returnedChildDigest). It opens no window and starts no turn, and  *)
(* a new update does not join it. Every turn that starts takes it          *)
(* (takeReturnedChildDigest): the queued prompt that runs next, the        *)
(* digest's own turn, or a turn that something else starts (OtherTurn).    *)
(* Two children in the two slots: WfTurnVisit.tla.                         *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS U, B, T, MaxPrompts, MaxSkip,
          Fault   \* "none"; "fresh-window": a give-back restarts the window; "returned-opens-window": a given-back entry is due like
                  \* any other; "queued-leaves-returned": a queued prompt that runs does not take it

ASSUME U \in 1..3 /\ B \in 1..3 /\ T \in 1..8 /\ MaxPrompts \in 1..3 /\ MaxSkip \in 0..3
ASSUME Fault \in {"none", "fresh-window", "returned-opens-window", "queued-leaves-returned"}

VARIABLES now, arr, nextU, pd, start, fifo, prompts, delivered, gh,
          ret, skips, again     \* again: a given-back entry started a turn, with nothing new
vars == <<now, arr, nextU, pd, start, fifo, prompts, delivered, gh, ret, skips, again>>

Init == now = 0 /\ arr = [u \in 1..U |-> 0] /\ nextU = 1 /\ pd = 0 /\ start = 0 /\ fifo = <<>>
        /\ prompts = 0 /\ delivered = <<>> /\ gh = {} /\ ret = 0 /\ skips = 0 /\ again = FALSE

Waits == pd # 0 \/ (ret # 0 /\ Fault = "returned-opens-window")
Due == Waits /\ (now >= start + B \/ now = T)   \* at the horizon T the timer fires too

Tick == now < T /\ ~Due /\ now' = now + 1 /\ UNCHANGED <<arr, nextU, pd, start, fifo, prompts, delivered, gh, ret, skips, again>>

Update ==
    /\ nextU <= U
    /\ arr' = [arr EXCEPT ![nextU] = now]
    /\ start' = IF pd = 0 THEN now ELSE start
    /\ pd' = nextU /\ nextU' = nextU + 1
    /\ UNCHANGED <<now, fifo, prompts, delivered, gh, ret, skips, again>>

(* The drain queues a prompt; it takes the pending digest into its text.   *)
Prompt ==
    /\ prompts < MaxPrompts /\ Len(fifo) < 2
    /\ fifo' = Append(fifo, [e |-> pd, s |-> start])
    /\ pd' = 0 /\ prompts' = prompts + 1
    /\ UNCHANGED <<now, arr, nextU, start, delivered, gh, ret, skips, again>>

(* A turn takes the given-back entry with the one its text holds; both are *)
(* of the one child, so the text tells it only when it is newer.           *)
MaxOf(a, b) == IF a > b THEN a ELSE b
Told(e) == IF ret > e THEN (IF e = 0 THEN <<ret>> ELSE <<e, ret>>) ELSE IF e = 0 THEN <<>> ELSE <<e>>

(* A queued prompt runs.                                                   *)
Dispatch ==
    /\ fifo # <<>> /\ fifo' = Tail(fifo)
    /\ LET leaves == Fault = "queued-leaves-returned" IN
       /\ delivered' = delivered \o (IF leaves THEN (IF Head(fifo).e = 0 THEN <<>> ELSE <<Head(fifo).e>>) ELSE Told(Head(fifo).e))
       /\ ret' = (IF leaves THEN ret ELSE 0)
       /\ gh' = gh \cup (IF ret = 0 THEN {} ELSE IF leaves THEN {"returnedLeft"} ELSE {"returnedTaken"})
    /\ UNCHANGED <<now, arr, nextU, pd, start, prompts, skips, again>>

(* A turn that something else starts (a wait that ended, an answer).       *)
OtherTurn == ret # 0 /\ fifo = <<>> /\ delivered' = delivered \o Told(0) /\ ret' = 0
             /\ UNCHANGED <<now, arr, nextU, pd, start, fifo, prompts, gh, skips, again>>

(* The queued prompt's turn is not run: its visit is over. What it took    *)
(* and what its text held go back to the slot.                             *)
SkipPrompt ==
    /\ fifo # <<>> /\ skips < MaxSkip /\ skips' = skips + 1 /\ fifo' = Tail(fifo)
    /\ ret' = MaxOf(ret, Head(fifo).e)
    /\ UNCHANGED <<now, arr, nextU, pd, start, prompts, delivered, gh, again>>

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
                              ELSE IF pd = 0 THEN it.s ELSE (IF it.s < start THEN it.s ELSE start)
                  /\ gh' = gh \cup {"gaveBack"} \cup (IF it.s + B <= now THEN {"dueAtOnce"} ELSE {})
    /\ UNCHANGED <<now, arr, nextU, prompts, delivered, ret, skips, again>>

(* The digest's own turn, at its window's end, and only once the FIFO is  *)
(* drained (decide priority 4, queue.ts 1794-1800: after FIFO work).       *)
DigestTurn == Due /\ fifo = <<>> /\ delivered' = delivered \o Told(pd) /\ pd' = 0 /\ ret' = 0
              /\ gh' = gh \cup (IF "gaveBack" \in gh THEN {"windowTurn"} ELSE {})
              /\ again' = (again \/ pd = 0)
              /\ UNCHANGED <<now, arr, nextU, start, fifo, prompts, skips>>
(* The digest's own turn is not run either: the entry goes to the slot.    *)
SkipDigestTurn == Due /\ fifo = <<>> /\ skips < MaxSkip /\ skips' = skips + 1 /\ ret' = MaxOf(ret, pd) /\ pd' = 0
                  /\ again' = (again \/ pd = 0)
                  /\ UNCHANGED <<now, arr, nextU, start, fifo, prompts, delivered, gh>>

Done == nextU > U /\ pd = 0 /\ fifo = <<>> /\ UNCHANGED vars
Next == Tick \/ Update \/ Prompt \/ Dispatch \/ OtherTurn \/ SkipPrompt \/ Cancel \/ DigestTurn \/ SkipDigestTurn \/ Done
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Tick) /\ WF_vars(DigestTurn) /\ WF_vars(Dispatch)

-----------------------------------------------------------------------------
TypeOK == /\ ret \in 0..U /\ skips \in 0..MaxSkip /\ again \in BOOLEAN
          /\ now \in 0..T /\ pd \in 0..U /\ start \in 0..T /\ Len(fifo) <= 2 /\ Len(delivered) <= U + MaxPrompts
(* Each entry reaches the model at most once, and never after a newer one. *)
Inv_OnceInOrder == \A i, j \in DOMAIN delivered : i < j => delivered[i] < delivered[j]
(* A give-back never extends the window: the pending digest's start is no  *)
(* later than its entry's arrival, so it is due no later than arrival + B  *)
(* (at once if that passed).                                               *)
Inv_WindowNotExtended == pd # 0 => start <= arr[pd]
Prop_PendingDelivered == (pd # 0) ~> (pd = 0)

(* Issue 584. An entry that was given back starts no turn of its own, or a *)
(* session between two visits would start turns that are not run, one      *)
(* after another ...                                                       *)
Inv_ReturnedStartsNoTurn == ~again
(* ... every entry that reached the session is delivered, waits, or was    *)
(* replaced by a newer one ...                                             *)
Held == {pd, ret} \cup {fifo[i].e : i \in DOMAIN fifo} \cup {delivered[i] : i \in DOMAIN delivered}
Inv_NewestNotLost == nextU > 1 => \E e \in Held : e >= nextU - 1
(* ... and the turn that runs next brings the given-back one: none is left *)
(* behind a turn that ran.                                                 *)
Inv_RunningTurnTakesReturned == "returnedLeft" \notin gh
W_NoReturnedTaken == "returnedTaken" \notin gh

W_NoWindowTurn == "windowTurn" \notin gh
W_NoDueAtOnce == "dueAtOnce" \notin gh
=============================================================================
