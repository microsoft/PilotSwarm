---------------------- MODULE ToolsSandboxCleanupPass ----------------------
(* One arbitrary eligible stop, two overlapping pass invocations. A pass
   slot names a unique owner until all its local callbacks have gone away.
   The resource id is fixed. Release is idempotent, NOT exactly once.
   Each native visit runs locally on exactly one provider Worker. Two
   slots model a retry on the same Worker (Overlap), or successive visits
   on different Workers. A providerless visit reports zero claims.
   Progress requires uniform registration and shared allocation visibility.
   CanServe is the provider, or the root of the folder for the release
   of folders. Mixed fleets have safety checks only. An invalid entry label denotes
   one missing prerequisite; all others hold for that delivery.
   Not modelled: batch order, provider selection, elapsed seconds, writer
   locks and workspace ordering. See Lifecycle and SaveLock. *)
EXTENDS Naturals

CONSTANTS Fault, Witness, Mixed, Overlap
Passes == 1..2
Workers == 1..2
Worker(p) == IF Overlap THEN 2 ELSE p
Providers(w) == IF Mixed /\ w = 1 THEN {} ELSE {"target"}
CanServe(p) == "target" \in Providers(Worker(p))
Rejected == {"unmarked-run","unmarked-session","test-mode","old-lifetime",
             "wrong-visit","not-pending","expired","paused","stopping","wrong-digest","version-ahead"}
VARIABLES ended, row, owner, expired, local, closed, stale, trail,
          commits, rearmed, wrongWorker, up, reported
control == <<commits, rearmed, wrongWorker, up, reported>>
vars == <<control, ended, row, owner, expired, local, closed, stale, trail>>

Init ==
    /\ commits = 0 /\ rearmed = FALSE /\ wrongWorker = FALSE
    /\ ended = FALSE /\ row = "none" /\ owner = 0 /\ expired = FALSE
    /\ local = [p \in Passes |-> "idle"] /\ closed = FALSE /\ stale = FALSE
    /\ trail = FALSE /\ up = {} /\ reported = FALSE

EndSession ==
    /\ ~ended /\ ended' = TRUE /\ row' = "due"
    /\ UNCHANGED <<control, owner, expired, local, closed, stale, trail>>

WorkerStart(w) ==
    /\ w \notin up /\ up' = up \cup {w}
    /\ UNCHANGED <<commits, rearmed, wrongWorker, reported, ended, row, owner, expired, local, closed, stale, trail>>

WorkerLeaves(w) ==
    /\ w \in up /\ up' = up \ {w}
    /\ UNCHANGED <<commits, rearmed, wrongWorker, reported, ended, row, owner, expired, local, closed, stale, trail>>

(* Invalid attempts normally have no queue effect. Each missing guard
   admits the corresponding invalid delivery in one negative control. *)
NativeEntry(p, input) ==
    /\ local[p] = "idle" /\ Worker(p) \in up
    /\ local' = [local EXCEPT ![p] =
        IF input \in Rejected /\ Fault # input THEN "refused"
        ELSE IF input = "valid" THEN "ready" ELSE "unauthorized"]
    /\ UNCHANGED <<control, ended, row, owner, expired, closed, stale, trail>>

Dispatch(p) == NativeEntry(p,"valid")
RetryEffect == Overlap /\ local[1] # "idle" /\ Dispatch(2)
Visit == \E p \in Passes : (~Overlap \/ p = 1) /\ Dispatch(p)

NoProvider(p) ==
    /\ local[p] = "ready" /\ ~CanServe(p) /\ Worker(p) \in up
    /\ local' = [local EXCEPT ![p] = "skipped"]
    /\ reported' = (Fault # "silent-mismatch")
    /\ UNCHANGED <<commits, rearmed, wrongWorker, up, ended, row, owner, expired, closed, stale, trail>>

Abort(p) ==
    /\ local[p] = "ready"
    /\ local' = [local EXCEPT ![p] = "aborted"]
    /\ UNCHANGED <<control, ended, row, owner, expired, closed, stale, trail>>

Claim(p) ==
    /\ Worker(p) \in up
    /\ local[p] = "ready" \/ (local[p] = "aborted" /\ Fault = "claim-after-abort")
    /\ CanServe(p) \/ Fault = "ignore-provider"
    /\ row = "due" \/ (row = "claimed" /\ expired)
    /\ owner' = p /\ row' = "claimed" /\ expired' = FALSE
    /\ local' = [local EXCEPT ![p] = IF @ = "aborted" THEN "late-claim" ELSE "calling"]
    /\ wrongWorker' = (wrongWorker \/ ~CanServe(p))
    /\ trail' = (trail \/ (Witness = 9 /\ p = 2 /\ owner = 1 /\ 1 \notin up /\ local[1] = "idle"))
    /\ UNCHANGED <<commits, rearmed, ended, closed, stale, up, reported>>

(* A late workspace retain creates a fresh obligation on the same row. *)
Rearm ==
    /\ Witness # 2 /\ ended /\ ~rearmed /\ rearmed' = TRUE
    /\ row' = "due" /\ owner' = 0 /\ expired' = FALSE
    /\ closed' = FALSE /\ commits' = 0
    /\ UNCHANGED <<ended, local, stale, trail, wrongWorker, up, reported>>

Expire ==
    /\ row = "claimed" /\ ~expired /\ expired' = TRUE
    /\ UNCHANGED <<control, ended, row, owner, local, closed, stale, trail>>

Renew(p) ==
    /\ Worker(p) \in up
    /\ local[p] \in {"calling","ok","retry"} /\ row = "claimed"
    /\ owner = p /\ expired /\ expired' = FALSE
    /\ UNCHANGED <<control, ended, row, owner, local, closed, stale, trail>>

(* Includes abort and budget timeout. A stale call eventually returns or
   the pass abandons it; the queue does not require a Worker to crash. *)
Crash(p) ==
    /\ local[p] # "idle" /\ local' = [local EXCEPT ![p] = "idle"]
    /\ UNCHANGED <<control, ended, row, owner, expired, closed, stale, trail>>

(* Timeout before release, success and a lost reply, or confirmation. *)
Release(p, result) ==
    /\ Worker(p) \in up
    /\ local[p] = "calling"
    /\ closed' = (closed \/ result # "timeout")
    /\ local' = [local EXCEPT ![p] = IF result = "ok" THEN "ok" ELSE "retry"]
    /\ UNCHANGED <<control, ended, row, owner, expired, stale, trail>>

(* Expiry opens the row to reclaim. Only a transfer fences a late reply.
   Lost commit replies have the same durable result; a retry finds the row
   no longer owned. DB failure before commit is a stutter or Crash. *)
Settle(p) ==
    /\ Worker(p) \in up
    /\ local[p] \in {"ok","retry"}
    /\ local' = [local EXCEPT ![p] = "idle"]
    /\ IF row = "claimed" /\ (owner = p \/ Fault = "shared-owner")
          THEN /\ row' = IF local[p] = "ok" \/ Fault = "trust-timeout"
                         THEN "done" ELSE "backoff"
               /\ owner' = 0 /\ expired' = FALSE
               /\ stale' = (stale \/ owner # p)
          ELSE UNCHANGED <<row, owner, expired, stale>>
    /\ commits' = IF row' = "done" /\ (row # "done" \/ (Fault = "duplicate" /\ local[p] = "ok"))
                  THEN commits + 1 ELSE commits
    /\ trail' = (trail \/ CASE Witness = 1 -> expired /\ owner = p /\ row' = "done"
                            [] Witness = 2 -> row = "claimed" /\ owner # p /\ local[p] = "ok"
                            [] OTHER -> FALSE)
    /\ UNCHANGED <<rearmed, wrongWorker, ended, closed, up, reported>>

RetryDue ==
    /\ row = "backoff" /\ row' = "due"
    /\ UNCHANGED <<control, ended, owner, expired, local, closed, stale, trail>>

(* A pass calls the sweep of the provider beside its queue. The minute
   between two sweeps counts for each provider, so a Worker without this
   one takes nothing from it. It can close a leftover pod. It cannot acknowledge the queue
   row or substitute for the release. *)
ProviderSweep ==
    /\ ended /\ ~closed /\ closed' = TRUE
    /\ \E w \in up : Providers(w) # {}
    /\ UNCHANGED <<control, ended, row, owner, expired, local, stale, trail>>

Next ==
    \/ EndSession \/ Expire \/ RetryDue \/ ProviderSweep \/ Rearm \/ Visit \/ RetryEffect
    \/ \E w \in Workers : WorkerStart(w) \/ WorkerLeaves(w)
    \/ \E p \in Passes :
          \/ Claim(p) \/ NoProvider(p) \/ Abort(p)
          \/ \E input \in Rejected : NativeEntry(p,input)
          \/ Renew(p) \/ Crash(p) \/ Settle(p)
          \/ \E r \in {"ok","lost","timeout"} : Release(p,r)

Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ up \subseteq Workers /\ reported \in BOOLEAN
    /\ commits \in 0..2 /\ {rearmed, wrongWorker, trail} \subseteq BOOLEAN
    /\ {ended,expired,closed,stale} \subseteq BOOLEAN
    /\ row \in {"none","due","claimed","backoff","done"}
    /\ owner \in 0..2 /\ local \in [Passes -> {"idle","ready","calling","ok","retry",
                                             "aborted","skipped","refused","unauthorized","late-claim"}]
HolderOnlyCommits == ~stale
UniqueCommit == commits <= 1
LocalClaim == ~wrongWorker
MismatchReported == \A p \in Passes : local[p] = "skipped" => reported
AuthorizedVisit == \A p \in Passes : local[p] # "unauthorized"
AbortBeforeClaim == \A p \in Passes : local[p] # "late-claim"
Confirmed == row = "done" => closed
W1 == ~trail
W2 == ~trail
W6 == ~(reported /\ row = "due" /\ local[1] = "skipped" /\ ~CanServe(1))
W9 == ~(trail /\ row = "done" /\ 1 \notin up)
W12 == ~(row = "due" /\ local[1] = "aborted")

(* Recurring opportunities eventually get service. In particular there
   must be compatible workers and an attempt that can finish before another
   crash or reclaim. No fairness on the sweep. *)
(* Fairness attaches to the work, not a particular replica. The current
   holder can retry forever only if a confirmation is never delivered. *)
Fair ==
    /\ WF_vars(Expire) /\ WF_vars(RetryDue)
    /\ SF_vars(Visit)
    /\ SF_vars(\E p \in Passes : Claim(p))
    /\ SF_vars(\E p \in Passes : owner = p /\ Release(p,"ok"))
    /\ SF_vars(\E p \in Passes : owner = p /\ local[p] = "ok" /\ Settle(p))
    /\ SF_vars(\E p \in Passes : owner = p /\ local[p] = "retry" /\ Settle(p))
    /\ \A p \in Passes : WF_vars((local[p] \in {"aborted","refused"} \/ Worker(p) \notin up \/
        (owner # p /\ local[p] \in {"calling","ok","retry"})) /\ Crash(p))
LiveSpec == Spec /\ ~Mixed /\ Fair /\ (\E p \in Passes : <>[](Worker(p) \in up))
EventualCommit == ended ~> (row = "done")
=============================================================================
