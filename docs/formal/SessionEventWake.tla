---- MODULE SessionEventWake ----
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxEvents,   \* Maximum number of committed session events (e.g., 4)
    PageSize     \* Max rows returned per getSessionEvents page (e.g., 2)

ASSUME MaxEvents \in Nat /\ MaxEvents >= 3
ASSUME PageSize \in Nat /\ PageSize >= 1

VARIABLES
    dbSeq,                \* Highest committed seq in session_events (0..MaxEvents)
    listenConnected,      \* TRUE when live-plane LISTEN socket is connected
    notifyHints,          \* Set of in-flight pg_notify maxSeq hints (subset of 1..MaxEvents)
    lastSeenSeq,          \* PilotSwarmSession.lastSeenSeq (0..MaxEvents)
    polling,              \* PilotSwarmSession.polling
    pollPhase,            \* "idle" | "queried" (snapshot read vs completion)
    inFlightSnapshotSeq,  \* DB dbSeq captured at PollReadSnapshot (0..MaxEvents)
    pollPending,          \* PilotSwarmSession.pollPending
    deliveredSeqs,        \* Exact sequence of event seqs delivered to handlers
    sawMidPollCommit,     \* Non-vacuity witness flag: commit raced in-flight query
    sawDropReconnect,     \* Non-vacuity witness flag: listener drop + reconnect recovery
    sawPollPendingLoop    \* Non-vacuity witness flag: partial page looped via pollPending

vars == <<
    dbSeq, listenConnected, notifyHints, lastSeenSeq,
    polling, pollPhase, inFlightSnapshotSeq, pollPending,
    deliveredSeqs, sawMidPollCommit, sawDropReconnect, sawPollPendingLoop
>>

Min(a, b) == IF a < b THEN a ELSE b

TypeOK ==
    /\ dbSeq \in 0..MaxEvents
    /\ listenConnected \in BOOLEAN
    /\ notifyHints \subseteq (1..MaxEvents)
    /\ lastSeenSeq \in 0..MaxEvents
    /\ polling \in BOOLEAN
    /\ pollPhase \in {"idle", "queried"}
    /\ inFlightSnapshotSeq \in 0..MaxEvents
    /\ pollPending \in BOOLEAN
    /\ Len(deliveredSeqs) <= MaxEvents
    /\ \A i \in 1..Len(deliveredSeqs) : deliveredSeqs[i] \in 1..MaxEvents
    /\ sawMidPollCommit \in BOOLEAN
    /\ sawDropReconnect \in BOOLEAN
    /\ sawPollPendingLoop \in BOOLEAN
    /\ (~polling) => (pollPhase = "idle" /\ inFlightSnapshotSeq = 0)

Init ==
    /\ dbSeq = 0
    /\ listenConnected = TRUE
    /\ notifyHints = {}
    /\ lastSeenSeq = 0
    /\ polling = FALSE
    /\ pollPhase = "idle"
    /\ inFlightSnapshotSeq = 0
    /\ pollPending = FALSE
    /\ deliveredSeqs = <<>>
    /\ sawMidPollCommit = FALSE
    /\ sawDropReconnect = FALSE
    /\ sawPollPendingLoop = FALSE

\* Worker commits a batch of 1 or 2 events into session_events.
\* Statement-level AFTER INSERT trigger emits one pg_notify(maxSeq) if LISTEN is up.
CommitEvents(k) ==
    /\ k \in {1, 2}
    /\ dbSeq + k <= MaxEvents
    /\ dbSeq' = dbSeq + k
    /\ notifyHints' = IF listenConnected THEN notifyHints \cup {dbSeq + k} ELSE notifyHints
    /\ sawMidPollCommit' = (sawMidPollCommit \/ (polling /\ pollPhase = "queried"))
    /\ UNCHANGED <<listenConnected, lastSeenSeq, polling, pollPhase, inFlightSnapshotSeq, pollPending, deliveredSeqs, sawDropReconnect, sawPollPendingLoop>>

\* Live-plane LISTEN socket drops; queued notifications are lost.
DropListener ==
    /\ listenConnected = TRUE
    /\ listenConnected' = FALSE
    /\ notifyHints' = {}
    /\ UNCHANGED <<dbSeq, lastSeenSeq, polling, pollPhase, inFlightSnapshotSeq, pollPending, deliveredSeqs, sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* Live-plane LISTEN socket reconnects and triggers _wake(null) on all active handles.
ReconnectListener ==
    /\ listenConnected = FALSE
    /\ listenConnected' = TRUE
    /\ sawDropReconnect' = (sawDropReconnect \/ (dbSeq > lastSeenSeq))
    /\ IF polling
       THEN /\ pollPending' = TRUE
            /\ UNCHANGED <<polling, pollPhase, inFlightSnapshotSeq>>
       ELSE /\ polling' = TRUE
            /\ pollPhase' = "idle"
            /\ pollPending' = FALSE
            /\ inFlightSnapshotSeq' = 0
    /\ UNCHANGED <<dbSeq, notifyHints, lastSeenSeq, deliveredSeqs, sawMidPollCommit, sawPollPendingLoop>>

\* Subscriber receives an in-flight pg_notify wake hint (may arrive out-of-order or stale).
ReceiveWakeHint(h) ==
    /\ h \in notifyHints
    /\ notifyHints' = notifyHints \ {h}
    /\ IF h <= lastSeenSeq
       THEN UNCHANGED <<polling, pollPhase, inFlightSnapshotSeq, pollPending>>
       ELSE IF polling
            THEN /\ pollPending' = TRUE
                 /\ UNCHANGED <<polling, pollPhase, inFlightSnapshotSeq>>
            ELSE /\ polling' = TRUE
                 /\ pollPhase' = "idle"
                 /\ pollPending' = FALSE
                 /\ inFlightSnapshotSeq' = 0
    /\ UNCHANGED <<dbSeq, listenConnected, lastSeenSeq, deliveredSeqs, sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* Adaptive safety fallback timer (5000ms connected / 500ms disconnected) calls _wake(null).
FallbackTimerTick ==
    /\ IF polling
       THEN /\ ~pollPending
            /\ pollPending' = TRUE
            /\ UNCHANGED <<polling, pollPhase, inFlightSnapshotSeq>>
       ELSE /\ polling' = TRUE
            /\ pollPhase' = "idle"
            /\ pollPending' = FALSE
            /\ inFlightSnapshotSeq' = 0
    /\ UNCHANGED <<dbSeq, listenConnected, notifyHints, lastSeenSeq, deliveredSeqs, sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* _poll() clears pollPending BEFORE executing getSessionEvents(afterSeq=lastSeenSeq, limit=PageSize),
\* capturing the committed DB snapshot dbSeq at query read time.
PollReadSnapshot ==
    /\ polling = TRUE
    /\ pollPhase = "idle"
    /\ pollPhase' = "queried"
    /\ inFlightSnapshotSeq' = dbSeq
    /\ pollPending' = FALSE
    /\ UNCHANGED <<dbSeq, listenConnected, notifyHints, lastSeenSeq, polling, deliveredSeqs, sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* getSessionEvents returns up to PageSize events strictly after lastSeenSeq.
\* Delivers them in strict seq order, advances lastSeenSeq, and loops immediately if
\* the page was full (more rows may remain) OR pollPending was raised mid-query.
PollCompletePage ==
    /\ polling = TRUE
    /\ pollPhase = "queried"
    /\ LET avail == IF inFlightSnapshotSeq > lastSeenSeq THEN inFlightSnapshotSeq - lastSeenSeq ELSE 0
           batch == Min(avail, PageSize)
           newSeqs == [i \in 1..batch |-> lastSeenSeq + i]
           needMore == (batch = PageSize) \/ pollPending
       IN /\ deliveredSeqs' = deliveredSeqs \o newSeqs
          /\ lastSeenSeq' = lastSeenSeq + batch
          /\ sawPollPendingLoop' = (sawPollPendingLoop \/ (batch < PageSize /\ pollPending))
          /\ IF needMore
             THEN /\ polling' = TRUE
                  /\ pollPhase' = "idle"
                  /\ pollPending' = FALSE
                  /\ inFlightSnapshotSeq' = 0
             ELSE /\ polling' = FALSE
                  /\ pollPhase' = "idle"
                  /\ pollPending' = FALSE
                  /\ inFlightSnapshotSeq' = 0
    /\ UNCHANGED <<dbSeq, listenConnected, notifyHints, sawMidPollCommit, sawDropReconnect>>

Next ==
    \/ \E k \in {1, 2} : CommitEvents(k)
    \/ DropListener
    \/ ReconnectListener
    \/ \E h \in notifyHints : ReceiveWakeHint(h)
    \/ FallbackTimerTick
    \/ PollReadSnapshot
    \/ PollCompletePage

\* Fairness for temporal liveness: the subscriber's poll loop and fallback timer make progress,
\* and any in-flight notification is eventually delivered (or dropped on disconnect).
Fairness ==
    /\ WF_vars(PollReadSnapshot)
    /\ WF_vars(PollCompletePage)
    /\ WF_vars(FallbackTimerTick)

Spec == Init /\ [][Next]_vars /\ Fairness

\* Safety Invariant 1: Exact, strictly monotonic, gap-free, duplicate-free delivery.
StrictMonotonicUniqueDelivery ==
    /\ lastSeenSeq <= dbSeq
    /\ Len(deliveredSeqs) = lastSeenSeq
    /\ \A i \in 1..Len(deliveredSeqs) : deliveredSeqs[i] = i

\* Safety Invariant 2: When connected with no in-flight notifications or active/pending poll,
\* zero committed events can ever be stranded undelivered.
NoStrandedEventWhenQuiescent ==
    (~polling /\ ~pollPending /\ notifyHints = {} /\ listenConnected) => (lastSeenSeq = dbSeq)

\* Temporal Liveness: Every committed event is eventually delivered even if LISTEN stays down
\* (via FallbackTimerTick) or drops/reconnects mid-flight.
EventualDelivery ==
    \A s \in 1..MaxEvents : (dbSeq >= s) ~> (lastSeenSeq >= s)

\* Non-vacuity witness (expected to FAIL in SessionEventWake_witness.cfg):
\* Proves TLC reaches a state where ALL events were delivered after a mid-poll concurrent
\* commit, a partial-page pollPending re-loop, AND a listener drop/reconnect recovery occurred.
Canary_MidPollAndReconnectExercised ==
    ~(sawMidPollCommit /\ sawDropReconnect /\ sawPollPendingLoop /\ dbSeq = MaxEvents /\ lastSeenSeq = MaxEvents)

====
