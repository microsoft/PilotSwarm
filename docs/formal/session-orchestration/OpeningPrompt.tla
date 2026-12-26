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
 *   - returns an error before its turn start (a provider admission read
 *     that fails, a session lock that is not acquired),
 *   - returns an error after its turn start,
 *   - is refused by a gate before its turn start (the workspace gate or the
 *     provider budget gate): the orchestration holds the prompt, or
 *   - completes.
 * A thrown attempt keeps the turn index. A returned error raises it. A
 * gate's refusal keeps it. After a failed attempt the orchestration retries
 * (up to MaxRetry), makes a lossy handoff (a fresh attempt with retry count
 * 0), or gives up.
 *
 * Two steps write the record of O. Turn start (cms_turn_start) is one
 * transaction: it writes a prompt record that has no client message id only
 * when the attempt's turn index is above the highest started one, and it
 * raises that index. The hold path (turn.ts stashBudgetRefusedPrompt) writes
 * the record of a refused prompt and puts the prompt in the stash. A later
 * turn gives the stash to the model, and no step records it again.
 *
 * After O ended, its sender may send the same text again. That is a new
 * message R, with no bootstrap flag, and it must be recorded.
 *
 * Mode "fix" is orchestration 1.0.88 with the worker of the same commit:
 * every attempt keeps the bootstrap flag (`mark`). One bit, promptRecorded
 * (`told`), says that a record step confirmed the record. The turn
 * activity's result sets it: an error after a turn start that took the
 * record. An attempt that ends before its turn start (an error, or a
 * gate's refusal) asks the session row whether this turn index already
 * started: an attempt that threw after its turn start gave the
 * orchestration no result. So an error before turn start sets the bit only
 * when the row says so, and the hold path writes the record only when
 * neither the bit nor the row says that the record exists. The worker reads
 * no transcript.
 * Mode "returned" is the batch head at 1dd04397, before the review of the
 * delta: every returned error sets the bit, the workspace hold takes any
 * retry for recorded, and the budget hold always writes.
 * Mode "transcript" is the batch head before the fix (9f31fc9b): only the
 * first attempt has the flag, and the worker reads the transcript to place
 * an attempt that has none (openingPromptRerunState).
 * Mode "first_only" is the worker of the fix with a later attempt that
 * orchestration 1.0.87 or older built (no flag, no promptRecorded): the
 * known limit for a session that started before the upgrade.
 *
 * Issue 584 (1.0.89 in place): in the session of a Workflow agent state a
 * gate's refusal does not end O's attempts (Keep). The hold path writes no
 * record. The whole turn is owed, with its flag and its bit, and it starts
 * again as itself when the gate's wait ends (turn.ts keepRefusedTurn). Its
 * turn start records it. MaxKeep bounds the refusals.
 *
 * Fault (Mode "fix" only): "keep_forgets_bit", the kept turn loses the bit;
 * "keep_records", the hold path writes the record and the kept turn records
 * too; "no_recorded", the orchestration never sends
 * promptRecorded; "retry_never_records", the worker gives the opening
 * prompt's record to turn start on a first attempt only; "bit_on_return",
 * every returned error sets the bit; "ignores_row", an attempt that ends
 * before its turn start does not read the session row; "hold_ignores_bit",
 * the hold path reads only the session row.
 *
 * Not modelled: an opening prompt with client message ids (turn start then
 * records by id), the activity name without turn control, more than one
 * lossy handoff, the answers of the session, and the turn that gives a held
 * prompt to the model (it records nothing). The hold path's write is one
 * activity that runs once: a write whose reply is lost and that runs again
 * is not modelled (it is the same for every held prompt, on main too). An
 * earlier attempt that still runs on a worker that lost its lock, and
 * starts its turn after a later attempt was refused, is not modelled.
 *)
CONSTANTS Mode, Fault, MaxRetry, ReadCanFail, ForeignHandoff, EarlyError, Gates, Keep, MaxKeep

ASSUME Mode \in {"fix", "returned", "first_only", "transcript"}
ASSUME Fault \in {"none", "no_recorded", "retry_never_records", "bit_on_return",
                  "ignores_row", "hold_ignores_bit", "keep_forgets_bit", "keep_records"}
ASSUME Keep \in BOOLEAN /\ MaxKeep \in Nat /\ (Keep => Mode = "fix")
ASSUME MaxRetry \in Nat /\ ReadCanFail \in BOOLEAN /\ ForeignHandoff \in BOOLEAN
ASSUME EarlyError \in BOOLEAN /\ Gates \subseteq {"workspace", "budget"}
\* The gates and the early returned error are the environment of the two newest modes.
ASSUME (Gates # {} \/ EarlyError) => Mode \in {"fix", "returned"}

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
          succeeded,    \* an attempt of O completed
          held,         \* a gate refused an attempt of O, and the orchestration holds O
          early,        \* an attempt of O returned an error before its turn start
          retryWrote,   \* witness: a retry wrote the record at its turn start
          earlyWrote,   \* witness: an attempt after an early returned error wrote the record
          earlyRow,     \* witness: an early returned error learned from the session row that the record exists
          freshSkip,    \* witness: the fresh attempt after a lossy handoff started its turn and wrote nothing
          holdWrote,    \* witness: the hold path wrote the record for a later attempt
          holdSkip,     \* witness: the hold path wrote nothing, because the bit said the record exists
          holdSkipRow,  \* witness: the hold path wrote nothing, because the session row said so
          kept,         \* refusals after which O was kept, to start again as itself
          keptRecords,  \* witness: a kept turn's own start wrote the record
          keptSkips,    \* witness: a kept turn started and wrote nothing, because its bit said the record exists
          recR,         \* records of R
          foreign       \* another prompt's lossy handoff happened after O ended
vars == <<phase, idx, high, retry, mark, told, handoffs, handoffOpen, recO, markedO, lastMarked,
          startedO, succeeded, held, early, retryWrote, earlyWrote, earlyRow, freshSkip, holdWrote,
          holdSkip, holdSkipRow, kept, keptRecords, keptSkips, recR, foreign>>

Init ==
    /\ phase = "attempt" /\ idx = 1 /\ high = 0 /\ retry = 0
    /\ mark = TRUE /\ told = FALSE /\ handoffs = 0 /\ handoffOpen = FALSE
    /\ recO = 0 /\ markedO = FALSE /\ lastMarked = FALSE /\ startedO = FALSE
    /\ succeeded = FALSE /\ held = FALSE /\ early = FALSE
    /\ retryWrote = FALSE /\ earlyWrote = FALSE /\ earlyRow = FALSE /\ freshSkip = FALSE
    /\ holdWrote = FALSE /\ holdSkip = FALSE /\ holdSkipRow = FALSE
    /\ recR = 0 /\ foreign = FALSE /\ kept = 0 /\ keptRecords = FALSE /\ keptSkips = FALSE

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

Outcomes == {"throw_before", "throw_after", "error", "ok"}
            \cup (IF EarlyError THEN {"error_before"} ELSE {})

\* The session row says that this turn index already started (sessions.turn_high).
RowKnows == Fault # "ignores_row" /\ high >= idx

\* The bit after an attempt that did not complete. out: how the attempt ended; confirmed: its
\* turn start took the record of O (or the bit already said that the record exists).
ToldAfter(out, confirmed) ==
    CASE Mode = "fix" /\ Fault = "no_recorded" -> FALSE
      [] Mode = "fix" /\ Fault = "bit_on_return" -> told \/ out \in {"error", "error_before"}
      \* the result of an error says what a record step confirmed; a throw gives no result
      [] Mode = "fix" -> told \/ (out = "error" /\ confirmed) \/ (out = "error_before" /\ RowKnows)
      \* 1dd04397: an attempt that returned is taken for one that ran its turn start
      [] Mode = "returned" -> told \/ out \in {"error", "error_before"}
      [] OTHER -> FALSE

\* One attempt of O that a gate does not refuse, with what the orchestration does after it
\* (turn.ts handleTurnResult, handleGenericRetry, handleConnectionClosedRetry; session-proxy.ts
\* runTurn, the prompt record step and withOpeningRecord; cms_turn_start).
Attempt ==
    /\ phase = "attempt"
    /\ \E out \in Outcomes, fail \in Reads :
         LET starts == out \in {"throw_after", "error", "ok"}
             offered == Push(mark, retry, told, fail)
             wrote == starts /\ offered /\ idx > high
             opening == Opening(mark, fail)
             confirmed == told \/ (starts /\ offered)
         IN /\ recO' = IF wrote THEN recO + 1 ELSE recO
            /\ markedO' = IF wrote /\ recO = 0 THEN opening ELSE markedO
            /\ lastMarked' = IF wrote THEN opening ELSE lastMarked
            /\ retryWrote' = (retryWrote \/ (wrote /\ retry > 0))
            /\ earlyWrote' = (earlyWrote \/ (wrote /\ early))
            /\ earlyRow' = (earlyRow \/ (Mode = "fix" /\ out = "error_before" /\ ~told /\ RowKnows))
            /\ freshSkip' = (freshSkip \/ (starts /\ ~wrote /\ told /\ handoffs = 1 /\ retry = 0))
            /\ early' = (early \/ out = "error_before")
            /\ keptRecords' = (keptRecords \/ (wrote /\ kept > 0))
            /\ keptSkips' = (keptSkips \/ (starts /\ ~wrote /\ told /\ kept > 0))
            /\ high' = IF starts /\ idx > high THEN idx ELSE high
            /\ startedO' = (startedO \/ starts)
            /\ succeeded' = (succeeded \/ out = "ok")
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
                      /\ idx' = IF out \in {"error", "error_before"} THEN idx + 1 ELSE idx
                      /\ retry' = IF next = "retry" THEN retry + 1 ELSE 0
                      \* Retry, LossyHandoff: 1.0.88 keeps the flag; earlier code drops it
                      /\ mark' = IF Mode \in {"fix", "returned"} THEN mark ELSE FALSE
                      /\ told' = ToldAfter(out, confirmed)
                      /\ handoffs' = IF next = "handoff" THEN handoffs + 1 ELSE handoffs
                      /\ handoffOpen' = IF next = "handoff" THEN TRUE
                                        ELSE IF starts THEN FALSE ELSE handoffOpen
    /\ UNCHANGED <<held, holdWrote, holdSkip, holdSkipRow, kept, recR, foreign>>

\* The hold path: does it take the record of O for written? g: the gate that refused.
HoldKnows(g) ==
    CASE Mode = "returned" -> g = "workspace" /\ retry > 0
      [] Fault = "hold_ignores_bit" -> high >= idx
      \* the refused attempt's result: the bit, or this turn index already started
      [] OTHER -> told \/ RowKnows

\* A gate refuses an attempt of O before its turn start, and the orchestration holds O
\* (session-proxy.ts withOpeningRecord for a gate's wait; turn.ts holdForWorkspace, the budget
\* refusal in handleTurnResult, heldPromptRecorded and stashBudgetRefusedPrompt).
Hold ==
    /\ phase = "attempt" /\ ~Keep
    /\ \E g \in Gates :
         LET writes == ~HoldKnows(g)
         IN /\ recO' = IF writes THEN recO + 1 ELSE recO
            /\ markedO' = IF writes /\ recO = 0 THEN mark ELSE markedO
            /\ lastMarked' = IF writes THEN mark ELSE lastMarked
            /\ holdWrote' = (holdWrote \/ (writes /\ (retry > 0 \/ handoffs > 0)))
            /\ holdSkip' = (holdSkip \/ (~writes /\ told))
            /\ holdSkipRow' = (holdSkipRow \/ (~writes /\ ~told))
    /\ phase' = "done" /\ held' = TRUE
    /\ UNCHANGED <<idx, high, retry, mark, told, handoffs, handoffOpen, startedO, succeeded, early,
                   retryWrote, earlyWrote, earlyRow, freshSkip, kept, keptRecords, keptSkips, recR, foreign>>

\* Issue 584: the gate refuses, and the turn is kept to start again as itself. The refusal's result can carry the bit from
\* the session row, as an early error's does.
KeepRefused ==
    /\ phase = "attempt" /\ Keep /\ Gates # {} /\ kept < MaxKeep /\ kept' = kept + 1
    /\ told' = IF Fault = "keep_forgets_bit" THEN FALSE ELSE told \/ RowKnows
    /\ recO' = IF Fault = "keep_records" /\ ~HoldKnows("workspace") THEN recO + 1 ELSE recO
    /\ markedO' = IF recO' > recO /\ recO = 0 THEN mark ELSE markedO
    /\ lastMarked' = IF recO' > recO THEN mark ELSE lastMarked
    /\ UNCHANGED <<phase, idx, high, retry, mark, handoffs, handoffOpen, startedO, succeeded, held, early, retryWrote,
                   earlyWrote, earlyRow, freshSkip, holdWrote, holdSkip, holdSkipRow, keptRecords, keptSkips, recR, foreign>>

\* Another prompt's attempts lose the connection after O ended, and no turn starts after the
\* handoff event (audit finding 1, first case).
ForeignHandoffStep ==
    /\ phase = "done" /\ ForeignHandoff /\ ~foreign
    /\ foreign' = TRUE /\ handoffOpen' = TRUE
    /\ UNCHANGED <<phase, idx, high, retry, mark, told, handoffs, recO, markedO, lastMarked,
                   startedO, succeeded, held, early, retryWrote, earlyWrote, earlyRow, freshSkip,
                   holdWrote, holdSkip, holdSkipRow, kept, keptRecords, keptSkips, recR>>

\* The sender of O sends the same text again: a first attempt with no flag, at a new turn index.
Repeat ==
    /\ phase = "done"
    /\ \E fail \in Reads :
         /\ recR' = IF Push(FALSE, 0, FALSE, fail) THEN 1 ELSE 0
    /\ phase' = "end" /\ high' = high + 1 /\ handoffOpen' = FALSE
    /\ UNCHANGED <<idx, retry, mark, told, handoffs, recO, markedO, lastMarked, startedO, succeeded,
                   held, early, retryWrote, earlyWrote, earlyRow, freshSkip, holdWrote, holdSkip,
                   holdSkipRow, kept, keptRecords, keptSkips, foreign>>

Next == Attempt \/ Hold \/ KeepRefused \/ ForeignHandoffStep \/ Repeat

TypeOK ==
    /\ phase \in {"attempt", "done", "end"}
    /\ idx \in 1..(2 * MaxRetry + 3) /\ high \in 0..(2 * MaxRetry + 4)
    /\ retry \in 0..MaxRetry /\ handoffs \in 0..1
    /\ recO \in 0..(2 * MaxRetry + 4) /\ recR \in 0..1
    /\ {mark, told, handoffOpen, markedO, lastMarked, startedO, succeeded, held, early, retryWrote,
        earlyWrote, earlyRow, freshSkip, holdWrote, holdSkip, holdSkipRow, keptRecords, keptSkips, foreign} \subseteq BOOLEAN
    /\ kept \in 0..MaxKeep

\* Promises to the reader of a session's transcript.
\* The opening prompt is never in the transcript twice.
AtMostOnce == recO <= 1
\* Once the session ran a turn for its opening prompt, the transcript holds the prompt.
RecordedWhenStarted == startedO => recO >= 1
\* Once an attempt of the opening prompt completed, or a gate held the prompt for a later turn,
\* the transcript holds the prompt exactly once.
Delivered == (succeeded \/ held) => recO = 1
\* Issue 584: a turn that a gate refused and that then completed is recorded once, by a turn start.
KeptRecordedOnce == (kept > 0 /\ succeeded) => recO = 1
\* The opening prompt's record has the marker.
OpeningMarked == recO >= 1 => markedO
\* A later message with the opening prompt's text, from its sender, is recorded.
RepeatRecorded == phase = "end" => recR = 1

\* Non-vacuity witnesses (negated reachability canaries).
Wit_RetryRecords == ~retryWrote
Wit_FreshAttemptSkips == ~(freshSkip /\ recO = 1)
Wit_RepeatAfterForeignHandoff == ~(phase = "end" /\ foreign /\ recO = 1 /\ recR = 1)
Wit_EarlyErrorRetryRecords == ~(earlyWrote /\ succeeded /\ recO = 1)
Wit_EarlyErrorKnowsByRow == ~(earlyRow /\ succeeded /\ recO = 1)
Wit_HoldRecordsLaterAttempt == ~(holdWrote /\ recO = 1)
Wit_HoldSkipsByBit == ~(holdSkip /\ recO = 1)
Wit_KeptRecords == ~(keptRecords /\ succeeded /\ recO = 1 /\ kept = MaxKeep)
Wit_KeptSkips == ~(keptSkips /\ succeeded /\ recO = 1)
Wit_HoldSkipsByRow == ~(holdSkipRow /\ recO = 1)

Spec == Init /\ [][Next]_vars
=============================================================================
