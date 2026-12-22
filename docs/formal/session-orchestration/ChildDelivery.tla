--------------------------- MODULE ChildDelivery ---------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS Updates, Policy, ProtectRank, PreserveFirst, AttachToPrompt,
          RestoreQueuedDigest,
          NotRun   \* issue 584: "none"; "give-back": one turn is not run, because its Workflow visit is over, and gives back
                   \* the entry that its text held; "drop": the code before, which gives nothing back
ASSUME NotRun \in {"none", "give-back", "drop"}
FirstFinal == <<"final">>
FinalThenProgress == <<"final", "progress">>
VARIABLES next, wire, pending, payload, promptStage, sent, observed,
          suppressed, superseded, firstReported, forced, rankFloor,
          parked,   \* the pending entry was given back: it starts no turn, and the next turn takes it
          skipped   \* a turn was not run
vars == <<next, wire, pending, payload, promptStage, sent, observed,
          suppressed, superseded, firstReported, forced, rankFloor, parked, skipped>>
N == Len(Updates)
Ids == 1..N
Members(s) == {s[i] : i \in DOMAIN s}
Rank(i) == IF Updates[i] \in {"final", "terminal", "error"} THEN 2 ELSE 1
Allowed(i) ==
    Policy = "any" \/ Updates[i] \in {"terminal", "error"} \/
      (Policy = "material_change" /\ Updates[i] # "heartbeat")
Init ==
    /\ next = 1 /\ wire = <<>> /\ pending = 0 /\ payload = 0
    /\ promptStage = "none"
    /\ sent = {} /\ observed = {} /\ suppressed = {} /\ superseded = {}
    /\ firstReported = FALSE /\ forced = {} /\ rankFloor = 0
    /\ parked = FALSE /\ skipped = FALSE
\* One tracked child. "final" is ordinary completed prose, not terminal.
ChildCompletes ==
    /\ next <= N
    /\ LET first == Updates[next] = "final" /\ ~firstReported
           notify == Allowed(next) \/ first
       IN /\ wire' = IF notify THEN Append(wire,next) ELSE wire
          /\ sent' = IF notify THEN sent \cup {next} ELSE sent
          /\ suppressed' = IF notify THEN suppressed ELSE suppressed \cup {next}
          /\ forced' = IF first THEN forced \cup {next} ELSE forced
          /\ firstReported' = (firstReported \/ (notify /\ Updates[next] = "final"))
    /\ next' = next + 1
    /\ UNCHANGED <<pending, payload, promptStage, observed, superseded, rankFloor, parked, skipped>>
Receive ==
    /\ wire # <<>>
    /\ LET id == Head(wire)
           replace == pending = 0 \/ ~ProtectRank \/ Rank(id) >= Rank(pending)
       IN /\ pending' = IF replace THEN id ELSE pending
          /\ superseded' = superseded \cup
               (IF pending = 0 THEN {} ELSE IF replace THEN {pending} ELSE {id})
          /\ rankFloor' = IF pending = 0 THEN Rank(id)
                          ELSE IF Rank(id) > rankFloor THEN Rank(id) ELSE rankFloor
    /\ wire' = Tail(wire) /\ parked' = FALSE
    /\ UNCHANGED <<next, payload, promptStage, sent, observed,
          suppressed, firstReported, forced, skipped>>
\* The batch wait is abstracted as a fair dispatch when no wire item remains.
DispatchDigest ==
    /\ pending # 0 /\ wire = <<>> /\ ~AttachToPrompt /\ ~parked
    /\ LET wake == Allowed(pending) \/ (PreserveFirst /\ pending \in forced)
       IN /\ observed' = IF wake THEN observed \cup {pending} ELSE observed
          /\ suppressed' = IF wake THEN suppressed ELSE suppressed \cup {pending}
    /\ pending' = 0 /\ rankFloor' = 0
    /\ UNCHANGED <<next, wire, payload, promptStage, sent, superseded,
          firstReported, forced, parked, skipped>>
\* Issue 584: the digest's own turn is not run (turn.ts, "stopped" with notRun). The entry stays, parked.
SkipDigest ==
    /\ NotRun # "none" /\ ~skipped /\ skipped' = TRUE
    /\ pending # 0 /\ wire = <<>> /\ ~AttachToPrompt /\ ~parked
    /\ pending' = IF NotRun = "give-back" THEN pending ELSE 0
    /\ rankFloor' = IF NotRun = "give-back" THEN rankFloor ELSE 0
    /\ parked' = (NotRun = "give-back")
    /\ UNCHANGED <<next, wire, payload, promptStage, sent, observed, suppressed,
          superseded, firstReported, forced>>
\* The next turn that something else starts takes the parked entry (takeParkedChildDigest).
NextTurn ==
    /\ parked /\ observed' = observed \cup {pending}
    /\ pending' = 0 /\ rankFloor' = 0 /\ parked' = FALSE
    /\ UNCHANGED <<next, wire, payload, promptStage, sent, suppressed,
          superseded, firstReported, forced, skipped>>
\* Actual code folds a digest into prompt text and clears pendingChildDigest.
Attach ==
    /\ AttachToPrompt /\ pending # 0 /\ promptStage = "none" /\ ~parked
    /\ payload' = pending /\ pending' = 0 /\ rankFloor' = 0
    /\ promptStage' = "stash"
    /\ UNCHANGED <<next, wire, sent, observed, suppressed, superseded,
          firstReported, forced, parked, skipped>>
StorePrompt ==
    /\ promptStage = "stash" /\ promptStage' = "fifo"
    /\ UNCHANGED <<next, wire, pending, payload, sent, observed, suppressed,
          superseded, firstReported, forced, rankFloor, parked, skipped>>
CancelInSamePass ==
    /\ promptStage = "stash" /\ pending = 0
    /\ pending' = payload /\ rankFloor' = Rank(payload)
    /\ payload' = 0 /\ promptStage' = "closed"
    /\ UNCHANGED <<next, wire, sent, observed, suppressed, superseded,
          firstReported, forced, parked, skipped>>
CancelInLaterPass ==
    /\ promptStage = "fifo" /\ pending = 0
    /\ pending' = IF RestoreQueuedDigest THEN payload ELSE 0
    /\ rankFloor' = IF RestoreQueuedDigest THEN Rank(payload) ELSE 0
    /\ payload' = 0 /\ promptStage' = "closed"
    /\ UNCHANGED <<next, wire, sent, observed, suppressed, superseded,
          firstReported, forced, parked, skipped>>
\* Issue 584: the prompt's turn is not run. Its entry joins the pending one: a lifecycle entry is never replaced by a later
\* progress note (joinChildDigests). With none pending it is parked.
SkipPrompt ==
    /\ NotRun # "none" /\ ~skipped /\ skipped' = TRUE
    /\ promptStage = "fifo" /\ payload' = 0 /\ promptStage' = "closed"
    /\ LET keeps == pending = 0 \/ Rank(pending) < Rank(payload)
       IN IF NotRun = "drop" THEN UNCHANGED <<pending, rankFloor, superseded, parked>>
          ELSE /\ pending' = IF keeps THEN payload ELSE pending
               /\ superseded' = superseded \cup (IF pending = 0 THEN {} ELSE IF keeps THEN {pending} ELSE {payload})
               /\ rankFloor' = IF pending = 0 \/ Rank(payload) > rankFloor THEN Rank(payload) ELSE rankFloor
               /\ parked' = (pending = 0)
    /\ UNCHANGED <<next, wire, sent, observed, suppressed, firstReported, forced>>
ConsumePrompt ==
    /\ promptStage = "fifo"
    /\ observed' = observed \cup {payload}
    /\ payload' = 0 /\ promptStage' = "closed"
    /\ UNCHANGED <<next, wire, pending, sent, suppressed, superseded,
          firstReported, forced, rankFloor, parked, skipped>>
Next == ChildCompletes \/ Receive \/ DispatchDigest \/ Attach \/ StorePrompt
        \/ CancelInSamePass \/ CancelInLaterPass \/ ConsumePrompt
        \/ SkipDigest \/ SkipPrompt \/ NextTurn
TypeOK ==
    /\ next \in 1..(N+1) /\ wire \in Seq(Ids)
    /\ pending \in 0..N /\ payload \in 0..N
    /\ promptStage \in {"none", "stash", "fifo", "closed"}
    /\ sent \subseteq Ids /\ observed \subseteq Ids
    /\ suppressed \subseteq Ids /\ superseded \subseteq Ids
    /\ forced \subseteq Ids /\ firstReported \in BOOLEAN /\ rankFloor \in 0..2
    /\ parked \in BOOLEAN /\ skipped \in BOOLEAN /\ (parked => pending # 0)
LifecycleRankPreserved == pending = 0 \/ Rank(pending) >= rankFloor
DigestAccounted ==
    sent \subseteq Members(wire) \cup ({pending,payload} \ {0})
                    \cup observed \cup suppressed \cup superseded
Spec == Init /\ [][Next]_vars /\ WF_vars(ChildCompletes)
        /\ WF_vars(Receive) /\ WF_vars(DispatchDigest)
\* The session gets another turn (a prompt, a wait that ends).
TurnsSpec == Spec /\ WF_vars(NextTurn) /\ WF_vars(ConsumePrompt) /\ WF_vars(StorePrompt) /\ WF_vars(Attach)
SentReachesModel == \A i \in Ids : (i \in sent) ~> (i \in observed \cup superseded \cup suppressed)
W_NoParkedTurn == ~(skipped /\ observed # {} /\ ~parked /\ pending = 0 /\ payload = 0 /\ superseded = {} /\ next = N + 1)
FirstReportObserved == <>(1 \in observed)
=============================================================================
