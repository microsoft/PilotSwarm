---- MODULE SessionEventWake ----
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxEvents,   \* Maximum number of committed session events (e.g., 5)
    PageSize     \* Max rows returned per getSessionEvents page (e.g., 2)

ASSUME MaxEvents \in Nat /\ MaxEvents >= 4
ASSUME PageSize \in Nat /\ PageSize >= 1

VARIABLES
    dbSeq,                   \* Highest committed seq in session_events for this session (0..MaxEvents)
    listenServerAlive,       \* TRUE when PG LISTEN is actually delivering pg_notify to the client socket
    clientBelievesConnected, \* TRUE when live-plane believes LISTEN is connected (5s vs 500ms fallback)
    notifyHints,             \* Set of in-flight pg_notify maxSeq hints (subset of 1..MaxEvents)
    lastSeenSeq,             \* PilotSwarmSession.lastSeenSeq (0..MaxEvents)
    tailBaseSeq,             \* Seq immediately preceding the initial tail snapshot (0..MaxEvents)
    polling,                 \* PilotSwarmSession.polling
    pollPhase,               \* "idle" | "queried" (snapshot read vs completion)
    inFlightSnapshotSeq,     \* DB dbSeq captured at PollReadSnapshot (0..MaxEvents)
    pollPending,             \* PilotSwarmSession.pollPending
    deliveredSeqs,           \* Exact sequence of event seqs delivered to handlers
    sawTailSnapshot,         \* Witness: initial p_after_seq<=0 poll read newest PageSize tail (> PageSize existed)
    sawSilentDropFallback,   \* Witness: half-open LISTEN drop recovered by 5,000ms fallback timer
    sawMidPollCommit,        \* Witness: commit raced an in-flight getSessionEvents query
    sawDropReconnect,        \* Witness: detected LISTEN drop + reconnect recovery
    sawPollPendingLoop       \* Witness: partial page looped immediately via pollPending

vars == <<
    dbSeq, listenServerAlive, clientBelievesConnected, notifyHints,
    lastSeenSeq, tailBaseSeq, polling, pollPhase, inFlightSnapshotSeq,
    pollPending, deliveredSeqs, sawTailSnapshot, sawSilentDropFallback,
    sawMidPollCommit, sawDropReconnect, sawPollPendingLoop
>>

Min(a, b) == IF a < b THEN a ELSE b

TypeOK ==
    /\ dbSeq \in 0..MaxEvents
    /\ listenServerAlive \in BOOLEAN
    /\ clientBelievesConnected \in BOOLEAN
    /\ listenServerAlive => clientBelievesConnected
    /\ notifyHints \subseteq (1..MaxEvents)
    /\ lastSeenSeq \in 0..MaxEvents
    /\ tailBaseSeq \in 0..MaxEvents
    /\ polling \in BOOLEAN
    /\ pollPhase \in {"idle", "queried"}
    /\ inFlightSnapshotSeq \in 0..MaxEvents
    /\ pollPending \in BOOLEAN
    /\ Len(deliveredSeqs) <= MaxEvents
    /\ \A i \in 1..Len(deliveredSeqs) : deliveredSeqs[i] \in 1..MaxEvents
    /\ sawTailSnapshot \in BOOLEAN
    /\ sawSilentDropFallback \in BOOLEAN
    /\ sawMidPollCommit \in BOOLEAN
    /\ sawDropReconnect \in BOOLEAN
    /\ sawPollPendingLoop \in BOOLEAN
    /\ (~polling) => (pollPhase = "idle" /\ inFlightSnapshotSeq = 0)

\* Subscriber starts with pre-existing DB events in 0..3 (covers empty DB, small DB, and > PageSize tail).
\* PilotSwarmSession._startPolling() immediately calls _wake(null), so polling starts TRUE.
Init ==
    /\ dbSeq \in 0..3
    /\ listenServerAlive = TRUE
    /\ clientBelievesConnected = TRUE
    /\ notifyHints = {}
    /\ lastSeenSeq = 0
    /\ tailBaseSeq = 0
    /\ polling = TRUE
    /\ pollPhase = "idle"
    /\ inFlightSnapshotSeq = 0
    /\ pollPending = FALSE
    /\ deliveredSeqs = <<>>
    /\ sawTailSnapshot = FALSE
    /\ sawSilentDropFallback = FALSE
    /\ sawMidPollCommit = FALSE
    /\ sawDropReconnect = FALSE
    /\ sawPollPendingLoop = FALSE

\* Worker commits a batch of 1 or 2 events into session_events.
\* Migration 0105's BEFORE INSERT trigger takes pg_advisory_xact_lock(schema, session_id)
\* before calling nextval(), serializing seq allocation and commit visibility per session_id
\* so no lower seq for this session can commit behind a higher seq.
\* Statement-level AFTER INSERT trigger emits one pg_notify(maxSeq) if LISTEN is alive.
CommitEvents(k) ==
    /\ k \in {1, 2}
    /\ dbSeq + k <= MaxEvents
    /\ dbSeq' = dbSeq + k
    /\ notifyHints' = IF listenServerAlive THEN notifyHints \cup {dbSeq + k} ELSE notifyHints
    /\ sawMidPollCommit' = (sawMidPollCommit \/ (polling /\ pollPhase = "queried"))
    /\ UNCHANGED <<listenServerAlive, clientBelievesConnected, lastSeenSeq, tailBaseSeq,
                   polling, pollPhase, inFlightSnapshotSeq, pollPending, deliveredSeqs,
                   sawTailSnapshot, sawSilentDropFallback, sawDropReconnect, sawPollPendingLoop>>

\* Half-open TCP drop: server-side LISTEN stops delivering notifications, while client
\* still believes the socket is connected until the 30s/60s SELECT 1 probe fires.
DropListenerSilent ==
    /\ listenServerAlive = TRUE
    /\ clientBelievesConnected = TRUE
    /\ listenServerAlive' = FALSE
    /\ notifyHints' = {}
    /\ UNCHANGED <<dbSeq, clientBelievesConnected, lastSeenSeq, tailBaseSeq, polling,
                   pollPhase, inFlightSnapshotSeq, pollPending, deliveredSeqs,
                   sawTailSnapshot, sawSilentDropFallback, sawMidPollCommit,
                   sawDropReconnect, sawPollPendingLoop>>

\* Live-plane 30s/60s SELECT 1 probe detects a half-open dead socket and drops it.
ProbeDetectDrop ==
    /\ listenServerAlive = FALSE
    /\ clientBelievesConnected = TRUE
    /\ clientBelievesConnected' = FALSE
    /\ UNCHANGED <<dbSeq, listenServerAlive, notifyHints, lastSeenSeq, tailBaseSeq, polling,
                   pollPhase, inFlightSnapshotSeq, pollPending, deliveredSeqs,
                   sawTailSnapshot, sawSilentDropFallback, sawMidPollCommit,
                   sawDropReconnect, sawPollPendingLoop>>

\* Immediate TCP FIN/RST drop detected right away by the client.
DropListenerImmediate ==
    /\ listenServerAlive = TRUE
    /\ clientBelievesConnected = TRUE
    /\ listenServerAlive' = FALSE
    /\ clientBelievesConnected' = FALSE
    /\ notifyHints' = {}
    /\ UNCHANGED <<dbSeq, lastSeenSeq, tailBaseSeq, polling, pollPhase, inFlightSnapshotSeq,
                   pollPending, deliveredSeqs, sawTailSnapshot, sawSilentDropFallback,
                   sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* Live-plane LISTEN socket reconnects and triggers _wake(null) on all active handles.
ReconnectListener ==
    /\ listenServerAlive = FALSE
    /\ clientBelievesConnected = FALSE
    /\ listenServerAlive' = TRUE
    /\ clientBelievesConnected' = TRUE
    /\ sawDropReconnect' = (sawDropReconnect \/ (dbSeq > lastSeenSeq))
    /\ IF polling
       THEN /\ pollPending' = TRUE
            /\ UNCHANGED <<polling, pollPhase, inFlightSnapshotSeq>>
       ELSE /\ polling' = TRUE
            /\ pollPhase' = "idle"
            /\ pollPending' = FALSE
            /\ inFlightSnapshotSeq' = 0
    /\ UNCHANGED <<dbSeq, notifyHints, lastSeenSeq, tailBaseSeq, deliveredSeqs,
                   sawTailSnapshot, sawSilentDropFallback, sawMidPollCommit, sawPollPendingLoop>>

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
    /\ UNCHANGED <<dbSeq, listenServerAlive, clientBelievesConnected, lastSeenSeq,
                   tailBaseSeq, deliveredSeqs, sawTailSnapshot, sawSilentDropFallback,
                   sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* Adaptive safety fallback timer (5000ms when clientBelievesConnected, 500ms when disconnected)
\* calls _wake(null). Recovers events even during an undetected half-open LISTEN drop.
FallbackTimerTick ==
    /\ sawSilentDropFallback' =
         (sawSilentDropFallback \/ (~listenServerAlive /\ clientBelievesConnected /\ dbSeq > lastSeenSeq))
    /\ IF polling
       THEN /\ ~pollPending
            /\ pollPending' = TRUE
            /\ UNCHANGED <<polling, pollPhase, inFlightSnapshotSeq>>
       ELSE /\ polling' = TRUE
            /\ pollPhase' = "idle"
            /\ pollPending' = FALSE
            /\ inFlightSnapshotSeq' = 0
    /\ UNCHANGED <<dbSeq, listenServerAlive, clientBelievesConnected, notifyHints,
                   lastSeenSeq, tailBaseSeq, deliveredSeqs, sawTailSnapshot,
                   sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* _poll() clears pollPending BEFORE executing getSessionEvents(afterSeq=lastSeenSeq, limit=PageSize),
\* capturing the committed DB snapshot dbSeq at query read time.
PollReadSnapshot ==
    /\ polling = TRUE
    /\ pollPhase = "idle"
    /\ pollPhase' = "queried"
    /\ inFlightSnapshotSeq' = dbSeq
    /\ pollPending' = FALSE
    /\ UNCHANGED <<dbSeq, listenServerAlive, clientBelievesConnected, notifyHints,
                   lastSeenSeq, tailBaseSeq, polling, deliveredSeqs, sawTailSnapshot,
                   sawSilentDropFallback, sawMidPollCommit, sawDropReconnect, sawPollPendingLoop>>

\* getSessionEvents matches cms_get_session_events:
\* - When lastSeenSeq = 0 (afterSeq omitted -> p_after_seq IS NULL): returns the newest PageSize rows in ASC order (tail snapshot).
\* - When lastSeenSeq > 0 (p_after_seq > 0): returns up to PageSize rows with seq > lastSeenSeq in ASC order.
\* Loops immediately if the page was full (batch = PageSize) OR pollPending was raised mid-query.
PollCompletePage ==
    /\ polling = TRUE
    /\ pollPhase = "queried"
    /\ LET isInitialTail == (lastSeenSeq = 0)
           startSeq ==
               IF isInitialTail
               THEN IF inFlightSnapshotSeq = 0
                    THEN 1
                    ELSE IF inFlightSnapshotSeq > PageSize
                         THEN inFlightSnapshotSeq - PageSize + 1
                         ELSE 1
               ELSE lastSeenSeq + 1
           endSeq ==
               IF isInitialTail
               THEN inFlightSnapshotSeq
               ELSE Min(inFlightSnapshotSeq, lastSeenSeq + PageSize)
           batch == IF endSeq >= startSeq THEN endSeq - startSeq + 1 ELSE 0
           newSeqs == [i \in 1..batch |-> startSeq + i - 1]
           nextLastSeen == IF batch > 0 THEN endSeq ELSE lastSeenSeq
           nextTailBase == IF isInitialTail /\ batch > 0 THEN startSeq - 1 ELSE tailBaseSeq
           needMore == (batch = PageSize) \/ pollPending
       IN /\ deliveredSeqs' = deliveredSeqs \o newSeqs
          /\ lastSeenSeq' = nextLastSeen
          /\ tailBaseSeq' = nextTailBase
          /\ sawTailSnapshot' = (sawTailSnapshot \/ (isInitialTail /\ inFlightSnapshotSeq > PageSize))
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
    /\ UNCHANGED <<dbSeq, listenServerAlive, clientBelievesConnected, notifyHints,
                   sawSilentDropFallback, sawMidPollCommit, sawDropReconnect>>

Next ==
    \/ \E k \in {1, 2} : CommitEvents(k)
    \/ DropListenerSilent
    \/ ProbeDetectDrop
    \/ DropListenerImmediate
    \/ ReconnectListener
    \/ \E h \in notifyHints : ReceiveWakeHint(h)
    \/ FallbackTimerTick
    \/ PollReadSnapshot
    \/ PollCompletePage

\* Fairness for temporal liveness: the subscriber's poll loop and fallback timer make progress
\* even if LISTEN stays silently half-open forever (ProbeDetectDrop is NOT assumed fair!).
Fairness ==
    /\ WF_vars(PollReadSnapshot)
    /\ WF_vars(PollCompletePage)
    /\ WF_vars(FallbackTimerTick)

Spec == Init /\ [][Next]_vars /\ Fairness

\* Safety Invariant 1: Exact, strictly monotonic, gap-free, duplicate-free contiguous suffix
\* starting from the initial tail snapshot (tailBaseSeq + 1 .. lastSeenSeq).
StrictMonotonicContiguousAfterTail ==
    /\ lastSeenSeq <= dbSeq
    /\ tailBaseSeq <= lastSeenSeq
    /\ (lastSeenSeq = 0) => (deliveredSeqs = <<>> /\ tailBaseSeq = 0)
    /\ (lastSeenSeq > 0) =>
         /\ Len(deliveredSeqs) = lastSeenSeq - tailBaseSeq
         /\ \A i \in 1..Len(deliveredSeqs) : deliveredSeqs[i] = tailBaseSeq + i

\* Safety Invariant 2: When LISTEN is truly alive (not silently half-open) and quiescent
\* with no in-flight hints or active/pending poll, zero committed events can be stranded.
NoStrandedEventWhenTrulyConnectedAndQuiescent ==
    (~polling /\ ~pollPending /\ notifyHints = {} /\ listenServerAlive /\ clientBelievesConnected)
    => (lastSeenSeq = dbSeq)

\* Temporal Liveness: Every committed event is eventually covered by lastSeenSeq even under
\* undetected half-open LISTEN loss (recovered by the 5,000ms FallbackTimerTick alone).
EventualFullTailDelivery ==
    \A s \in 1..MaxEvents : (dbSeq >= s) ~> (lastSeenSeq >= s)

\* Non-vacuity witness (expected to FAIL in SessionEventWake_witness.cfg):
\* Proves TLC reaches a state where ALL events were delivered after exercising:
\* initial tail snapshot (> PageSize), silent half-open LISTEN drop + fallback recovery,
\* mid-poll concurrent commit, detected drop + reconnect, and partial-page pollPending loop.
Canary_AllEdgePathsExercised ==
    ~(sawTailSnapshot /\ sawSilentDropFallback /\ sawMidPollCommit /\ sawDropReconnect /\ sawPollPendingLoop /\ dbSeq = MaxEvents /\ lastSeenSeq = MaxEvents)

====
