--------------------------- MODULE OpeningPrompt ---------------------------
EXTENDS Naturals
(*
 * Issue 513, audit finding 1 of the batch 3 pull request (2026-12-13): a
 * session's opening prompt is recorded once.
 *
 * The opening prompt O is the bootstrap prompt that somebody sent to a new
 * session. It runs as attempts. One attempt
 *   - throws before its turn start (nothing is written),
 *   - throws after its turn start,
 *   - returns an error (after its turn start), or
 *   - completes.
 * A thrown attempt keeps the turn index. A returned error raises it. After
 * a failed attempt the orchestration retries (up to MaxRetry), makes a lossy
 * handoff (a fresh attempt with retry count 0), or gives up.
 *
 * Turn start (cms_turn_start) is one transaction: it writes a prompt record
 * that has no client message id only when the attempt's turn index is above
 * the highest started one, and it raises that index.
 *
 * After O ended, its sender may send the same text again. That is a new
 * message R, with no bootstrap flag, and it must be recorded.
 *
 * Mode "fix" is orchestration 1.0.88 with the worker of the same commit:
 * every attempt keeps the bootstrap flag (`mark`), every attempt after a
 * returned error carries promptRecorded (`told`), and the worker reads no
 * transcript.
 * Mode "transcript" is the batch head before the fix (9f31fc9b): only the
 * first attempt has the flag, and the worker reads the transcript to place
 * an attempt that has none (openingPromptRerunState).
 * Mode "first_only" is the worker of the fix with a later attempt that
 * orchestration 1.0.87 or older built (no flag, no promptRecorded): the
 * known limit for a session that started before the upgrade.
 *
 * Fault (Mode "fix" only): "no_recorded", the orchestration never sends
 * promptRecorded; "retry_never_records", the worker gives the opening
 * prompt's record to turn start on a first attempt only.
 *
 * Not modelled: an opening prompt with client message ids (turn start then
 * records by id), the activity name without turn control, a gate that holds
 * the prompt (the hold path writes its own record), more than one lossy
 * handoff, and the answers of the session.
 *)
CONSTANTS Mode, Fault, MaxRetry, ReadCanFail, ForeignHandoff

ASSUME Mode \in {"fix", "first_only", "transcript"}
ASSUME Fault \in {"none", "no_recorded", "retry_never_records"}
ASSUME MaxRetry \in Nat /\ ReadCanFail \in BOOLEAN /\ ForeignHandoff \in BOOLEAN

VARIABLES phase,        \* "attempt": O has an attempt to run; "done": O ended; "end": R ran
          idx,          \* the turn index of the next attempt
          high,         \* the highest started turn index (sessions.turn_high); 0 is "none"
          retry,        \* the retry count of the next attempt
          mark,         \* the next attempt carries the bootstrap flag
          told,         \* the next attempt carries promptRecorded
          handoffs,     \* lossy handoffs of O so far
          handoffOpen,  \* the newest lossy handoff event has no turn start after it
          recO,         \* records of O in the transcript
          markedO,      \* the first record of O has the marker
          lastMarked,   \* the newest record of O has the marker
          startedO,     \* an attempt of O started its turn
          retryWrote,   \* witness: a retry wrote the record
          recR,         \* records of R
          foreign       \* another prompt's lossy handoff happened after O ended
vars == <<phase, idx, high, retry, mark, told, handoffs, handoffOpen, recO, markedO, lastMarked,
          startedO, retryWrote, recR, foreign>>

Init ==
    /\ phase = "attempt" /\ idx = 1 /\ high = 0 /\ retry = 0
    /\ mark = TRUE /\ told = FALSE /\ handoffs = 0 /\ handoffOpen = FALSE
    /\ recO = 0 /\ markedO = FALSE /\ lastMarked = FALSE /\ startedO = FALSE
    /\ retryWrote = FALSE /\ recR = 0 /\ foreign = FALSE

\* The transcript holds no message (Mode "transcript": openingPromptRerunState "empty").
Empty == recO = 0 /\ recR = 0

\* The worker: is the attempt's prompt the session's opening prompt? m: its bootstrap flag;
\* fail: the transcript read failed (Mode "transcript").
Opening(m, fail) ==
    IF Mode = "transcript" THEN m \/ (~fail /\ Empty) ELSE m

\* The worker: does the attempt give its prompt record to turn start? r: its retry count;
\* t: promptRecorded.
Push(m, r, t, fail) ==
    CASE Mode = "transcript" ->
           IF m \/ fail THEN r = 0
           ELSE IF Empty THEN TRUE                                    \* "empty": on a retry too
           ELSE IF r = 0 /\ recO > 0 /\ lastMarked /\ handoffOpen THEN FALSE   \* "recorded"
           ELSE r = 0                                                 \* "other"
      [] Fault = "retry_never_records" -> IF m THEN r = 0 /\ ~t ELSE r = 0
      [] OTHER -> IF m THEN ~t ELSE r = 0

Reads == IF Mode = "transcript" /\ ReadCanFail THEN BOOLEAN ELSE {FALSE}

\* One attempt of O, with what the orchestration does after it (turn.ts handleGenericRetry,
\* handleConnectionClosedRetry; session-proxy.ts runTurn, the prompt record step; cms_turn_start).
Attempt ==
    /\ phase = "attempt"
    /\ \E out \in {"throw_before", "throw_after", "error", "ok"}, fail \in Reads :
         LET starts == out # "throw_before"
             wrote == starts /\ Push(mark, retry, told, fail) /\ idx > high
             opening == Opening(mark, fail)
         IN /\ recO' = IF wrote THEN recO + 1 ELSE recO
            /\ markedO' = IF wrote /\ recO = 0 THEN opening ELSE markedO
            /\ lastMarked' = IF wrote THEN opening ELSE lastMarked
            /\ retryWrote' = (retryWrote \/ (wrote /\ retry > 0))
            /\ high' = IF starts /\ idx > high THEN idx ELSE high
            /\ startedO' = (startedO \/ starts)
            /\ IF out = "ok"
               THEN /\ phase' = "done"
                    /\ handoffOpen' = FALSE
                    /\ UNCHANGED <<idx, retry, mark, told, handoffs>>
               ELSE \E next \in {"retry", "handoff", "giveup"} :
                      /\ next = "retry" => retry < MaxRetry
                      /\ next = "handoff" => (retry = MaxRetry /\ handoffs = 0)
                      /\ next = "giveup" => retry = MaxRetry
                      /\ phase' = IF next = "giveup" THEN "done" ELSE "attempt"
                      \* a returned error raises the turn index; a thrown attempt keeps it
                      /\ idx' = IF out = "error" THEN idx + 1 ELSE idx
                      /\ retry' = IF next = "retry" THEN retry + 1 ELSE 0
                      \* Retry, LossyHandoff: 1.0.88 keeps the flag; earlier code drops it
                      /\ mark' = IF Mode = "fix" THEN mark ELSE FALSE
                      \* ReturnsError: the attempt that returned ran its turn start
                      /\ told' = IF Mode = "fix" /\ Fault # "no_recorded" THEN (told \/ out = "error") ELSE FALSE
                      /\ handoffs' = IF next = "handoff" THEN handoffs + 1 ELSE handoffs
                      /\ handoffOpen' = IF next = "handoff" THEN TRUE
                                        ELSE IF starts THEN FALSE ELSE handoffOpen
    /\ UNCHANGED <<recR, foreign>>

\* Another prompt's attempts lose the connection after O ended, and no turn starts after the
\* handoff event (audit finding 1, first case).
ForeignHandoffStep ==
    /\ phase = "done" /\ ForeignHandoff /\ ~foreign
    /\ foreign' = TRUE /\ handoffOpen' = TRUE
    /\ UNCHANGED <<phase, idx, high, retry, mark, told, handoffs, recO, markedO, lastMarked,
                   startedO, retryWrote, recR>>

\* The sender of O sends the same text again: a first attempt with no flag, at a new turn index.
Repeat ==
    /\ phase = "done"
    /\ \E fail \in Reads :
         /\ recR' = IF Push(FALSE, 0, FALSE, fail) THEN 1 ELSE 0
    /\ phase' = "end" /\ high' = high + 1 /\ handoffOpen' = FALSE
    /\ UNCHANGED <<idx, retry, mark, told, handoffs, recO, markedO, lastMarked, startedO,
                   retryWrote, foreign>>

Next == Attempt \/ ForeignHandoffStep \/ Repeat

TypeOK ==
    /\ phase \in {"attempt", "done", "end"}
    /\ idx \in 1..(2 * MaxRetry + 3) /\ high \in 0..(2 * MaxRetry + 4)
    /\ retry \in 0..MaxRetry /\ handoffs \in 0..1
    /\ recO \in 0..(2 * MaxRetry + 3) /\ recR \in 0..1
    /\ {mark, told, handoffOpen, markedO, lastMarked, startedO, retryWrote, foreign} \subseteq BOOLEAN

\* Promises to the reader of a session's transcript.
\* The opening prompt is never in the transcript twice.
AtMostOnce == recO <= 1
\* Once the session ran a turn for its opening prompt, the transcript holds the prompt.
RecordedWhenStarted == startedO => recO >= 1
\* The opening prompt's record has the marker.
OpeningMarked == recO >= 1 => markedO
\* A later message with the opening prompt's text, from its sender, is recorded.
RepeatRecorded == phase = "end" => recR = 1

\* Non-vacuity witnesses (negated reachability canaries).
Wit_RetryRecords == ~retryWrote
Wit_FreshAttemptSkips == ~(phase = "done" /\ handoffs = 1 /\ told /\ recO = 1)
Wit_RepeatAfterForeignHandoff == ~(phase = "end" /\ foreign /\ recO = 1 /\ recR = 1)

Spec == Init /\ [][Next]_vars
=============================================================================
