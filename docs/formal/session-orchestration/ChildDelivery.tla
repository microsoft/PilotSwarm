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
          returned, \* the entry that a turn which was not run gave back; 0: none. It starts no turn, and the next turn takes it
          skipped   \* a turn was not run
vars == <<next, wire, pending, payload, promptStage, sent, observed,
          suppressed, superseded, firstReported, forced, rankFloor, returned, skipped>>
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
    /\ returned = 0 /\ skipped = FALSE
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
    /\ UNCHANGED <<pending, payload, promptStage, observed, superseded, rankFloor, returned, skipped>>
Receive ==
    /\ wire # <<>>
    /\ LET id == Head(wire)
           replace == pending = 0 \/ ~ProtectRank \/ Rank(id) >= Rank(pending)
       IN /\ pending' = IF replace THEN id ELSE pending
          /\ superseded' = superseded \cup
               (IF pending = 0 THEN {} ELSE IF replace THEN {pending} ELSE {id})
          /\ rankFloor' = IF pending = 0 THEN Rank(id)
                          ELSE IF Rank(id) > rankFloor THEN Rank(id) ELSE rankFloor
    /\ wire' = Tail(wire)
    /\ UNCHANGED <<next, payload, promptStage, sent, observed,
          suppressed, firstReported, forced, returned, skipped>>
\* The batch wait is abstracted as a fair dispatch when no wire item remains.
DispatchDigest ==
    /\ pending # 0 /\ wire = <<>> /\ ~AttachToPrompt
    /\ LET wake == Allowed(pending) \/ (PreserveFirst /\ pending \in forced)
       IN /\ observed' = IF wake THEN observed \cup ({pending, returned} \ {0}) ELSE observed
          /\ suppressed' = IF wake THEN suppressed ELSE suppressed \cup {pending}
          /\ returned' = IF wake THEN 0 ELSE returned
    /\ pending' = 0 /\ rankFloor' = 0
    /\ UNCHANGED <<next, wire, payload, promptStage, sent, superseded,
          firstReported, forced, skipped>>
\* Issue 584: the digest's own turn is not run (turn.ts, "stopped" with notRun). The entry goes to a slot of its own.
SkipDigest ==
    /\ NotRun # "none" /\ ~skipped /\ skipped' = TRUE
    /\ pending # 0 /\ wire = <<>> /\ ~AttachToPrompt
    /\ returned' = IF NotRun = "give-back" THEN pending ELSE 0
    /\ pending' = 0 /\ rankFloor' = 0
    /\ UNCHANGED <<next, wire, payload, promptStage, sent, observed, suppressed,
          superseded, firstReported, forced>>
\* The next turn that something else starts takes the given-back entry (takeReturnedChildDigest).
NextTurn ==
    /\ returned # 0 /\ observed' = observed \cup {returned} /\ returned' = 0
    /\ UNCHANGED <<next, wire, pending, payload, promptStage, sent, suppressed,
          superseded, firstReported, forced, rankFloor, skipped>>
\* Actual code folds a digest into prompt text and clears pendingChildDigest.
Attach ==
    /\ AttachToPrompt /\ pending # 0 /\ promptStage = "none"
    /\ payload' = pending /\ pending' = 0 /\ rankFloor' = 0
    /\ promptStage' = "stash"
    /\ UNCHANGED <<next, wire, sent, observed, suppressed, superseded,
          firstReported, forced, returned, skipped>>
StorePrompt ==
    /\ promptStage = "stash" /\ promptStage' = "fifo"
    /\ UNCHANGED <<next, wire, pending, payload, sent, observed, suppressed,
          superseded, firstReported, forced, rankFloor, returned, skipped>>
CancelInSamePass ==
    /\ promptStage = "stash" /\ pending = 0
    /\ pending' = payload /\ rankFloor' = Rank(payload)
    /\ payload' = 0 /\ promptStage' = "closed"
    /\ UNCHANGED <<next, wire, sent, observed, suppressed, superseded,
          firstReported, forced, returned, skipped>>
CancelInLaterPass ==
    /\ promptStage = "fifo" /\ pending = 0
    /\ pending' = IF RestoreQueuedDigest THEN payload ELSE 0
    /\ rankFloor' = IF RestoreQueuedDigest THEN Rank(payload) ELSE 0
    /\ payload' = 0 /\ promptStage' = "closed"
    /\ UNCHANGED <<next, wire, sent, observed, suppressed, superseded,
          firstReported, forced, returned, skipped>>
\* Issue 584: the prompt's turn is not run. Its entry goes to the slot of its own, apart from the pending one.
SkipPrompt ==
    /\ NotRun # "none" /\ ~skipped /\ skipped' = TRUE
    /\ promptStage = "fifo" /\ payload' = 0 /\ promptStage' = "closed"
    /\ returned' = IF NotRun = "drop" THEN 0 ELSE payload
    /\ UNCHANGED <<next, wire, pending, sent, observed, suppressed, superseded, firstReported, forced, rankFloor>>
ConsumePrompt ==
    /\ promptStage = "fifo"
    /\ observed' = observed \cup {payload}
    /\ payload' = 0 /\ promptStage' = "closed"
    /\ UNCHANGED <<next, wire, pending, sent, suppressed, superseded,
          firstReported, forced, rankFloor, returned, skipped>>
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
    /\ returned \in 0..N /\ skipped \in BOOLEAN
LifecycleRankPreserved == pending = 0 \/ Rank(pending) >= rankFloor
DigestAccounted ==
    sent \subseteq Members(wire) \cup ({pending,payload,returned} \ {0})
                    \cup observed \cup suppressed \cup superseded
Spec == Init /\ [][Next]_vars /\ WF_vars(ChildCompletes)
        /\ WF_vars(Receive) /\ WF_vars(DispatchDigest)
\* The session gets another turn (a prompt, a wait that ends).
TurnsSpec == Spec /\ WF_vars(NextTurn) /\ WF_vars(ConsumePrompt) /\ WF_vars(StorePrompt) /\ WF_vars(Attach)
SentReachesModel == \A i \in Ids : (i \in sent) ~> (i \in observed \cup superseded \cup suppressed)
W_NoReturnedTurn == ~(skipped /\ observed # {} /\ returned = 0 /\ pending = 0 /\ payload = 0 /\ superseded = {} /\ next = N + 1)
FirstReportObserved == <>(1 \in observed)
=============================================================================
