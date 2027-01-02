--------------------------- MODULE TurnConsistency ---------------------------
(***************************************************************************)
(* Issue 507: one model of a session turn across the five copies of a      *)
(* session's state, under network failures and worker failures.            *)
(*                                                                         *)
(* The copies:                                                             *)
(*   wm     the warm session: the Copilot runtime's memory on one worker   *)
(*   d      the worker's disk: the session folder, its snapshot marker     *)
(*          (.ps-snapshot-version) and its turn sentinel                   *)
(*          (.ps-turn-inprogress)                                          *)
(*   head   the snapshot store: one head per session (a versioned commit,  *)
(*          an old-format "legacy" upload, or nothing)                     *)
(*   cms    the session row in the CMS database (state, active turn, turn  *)
(*          high mark, attempt id), one Stop control and the "snapshot not *)
(*          published" records (which attempts wrote one, and what the     *)
(*          latest ones say about their turn)                              *)
(*   oT..   the orchestration history, reduced to: which prompt is         *)
(*          current, the activity's turn index, which attempt holds the    *)
(*          activity lock, the retry count and the result recorded for     *)
(*          each finished prompt                                           *)
(*                                                                         *)
(* One session, two workers ("a", "b"), at most one attempt per worker     *)
(* (the worker's in-process session lock). An attempt is one execution of  *)
(* the runTurn activity. Each action below is one atomic step of the code: *)
(* one store call, one CMS transaction, or one run of local file steps     *)
(* that no other actor can see between (only a crash can, and the crash    *)
(* points that leave a different folder state are kept apart).             *)
(* CORRESPONDENCE-e5785173.md maps every action and guard to its code.     *)
(*                                                                         *)
(* Three numbers name an attempt's work, and the code keeps them apart:    *)
(*   t    the user's prompt (the "turn" of the promises)                   *)
(*   ix   the activity's turn index (the orchestration's iteration). It    *)
(*        grows after every result that the orchestration hears, a         *)
(*        returned error included; a thrown attempt and a redelivery keep  *)
(*        it. The CMS turn start, the writeback and the turn end use it,   *)
(*        and index 1 here is the code's turn index 0 (a first turn). (A   *)
(*        result that a Workflow gate refused does not grow it; gates are  *)
(*        not modelled.)                                                   *)
(*   g    the generation of the snapshot key <<t, g>>. A retry after a     *)
(*        thrown attempt or a redelivery sends the same key; a retry       *)
(*        after a returned error or a lost runtime sends a new one, and so *)
(*        does the lossy handoff after thrown lost runtimes.               *)
(*                                                                         *)
(* Content. A conversation is [n, j, b]: n[t] counts the completed runs of *)
(* turn t that it holds; j ("junk") says that it holds part of a run that  *)
(* no result accounts for: a cut, stopped, crashed or torn run, or a       *)
(* half-extracted folder; b ("base") says that it holds the conversation   *)
(* that was saved before the first modelled prompt (Head0 other than       *)
(* "none"). A run that returns an error adds nothing here (its record is   *)
(* saved by design and the retry runs on top of it). Replies are not told  *)
(* apart: two attempts of one turn add the same.                           *)
(*                                                                         *)
(* The hostile environment, each kind bounded by a budget constant:        *)
(*   BStore  a store call fails (probe, download, commit, the sweep's      *)
(*           probes, the delete of a reset, whose error the code drops).   *)
(*           With F317b off, a failed probe may answer "absent".           *)
(*   BLost   a write lands and its reply is lost (a commit; a legacy       *)
(*           upload, whose folder then stays)                              *)
(*   BStale  the preamble's probe answers with the head before the last    *)
(*           write (a store with weak read consistency)                    *)
(*   BCms    a CMS call fails after its retries; it was applied or not.    *)
(*           An activity's call throws the attempt (the writeback, the     *)
(*           record and the "failed" write are best effort; a failed read  *)
(*           of the preceding turn's record is no proof). The              *)
(*           orchestration's own write is not caught: the orchestration    *)
(*           fails (finding F12).                                          *)
(*   BLock   the activity lock is lost while its attempt goes on (a stale  *)
(*           attempt). The attempt learns it only at ObserveCut, which may *)
(*           come late or never.                                           *)
(*   BCrash  a worker process dies between two steps; with DiskLoss its    *)
(*           folder may be gone too (a pod drain)                          *)
(*   BRt     the Copilot runtime child dies, in a turn or between turns;   *)
(*           or a session's setup fails (OpenFail, LossyFail)              *)
(*   BRefuse the SDK refuses to resume the session from its folder         *)
(*           ("Session not found")                                         *)
(*   BSweep  the eviction sweep runs on a worker (the idle sweep, or the   *)
(*           drain's sweep; a Crash between its steps is the drain         *)
(*           deadline)                                                     *)
(*   BStop   the user sends a Stop                                         *)
(*   BErr    the model run returns an error                                *)
(*   BDel    the session is deleted                                        *)
(*   BRead   a client reads the session while its row says "error"; its    *)
(*           repair write lands at any later time                          *)
(*                                                                         *)
(* Code versions (mode flags). TRUE is the newer code; the comment says    *)
(* what FALSE is. Main at e5785173 (after PR 505) is: F317a, F317b, F376,  *)
(* F386, F329 and F175 TRUE; F317c and F466 FALSE.                         *)
(*   F317a   #317 item 1 (PR 505): a legacy upload stops when its probe    *)
(*           fails (FALSE: before it, the upload goes on)                  *)
(*   F317b   #317 item 2 (PR 505): only 404 BlobNotFound means absent      *)
(*           (FALSE: before it, a failed probe may read as absent)         *)
(*   F317c   #317 item 3, in progress: the sweep skips a session whose     *)
(*           probe failed (FALSE: main, the sweep goes on)                 *)
(*   F376    the legacy publish guard of #376/#382: a folder with a dirty  *)
(*           sentinel is never uploaded (FALSE: before it)                 *)
(*   F386    #386 (PR 505, migration 0109): the attempt id fences the turn *)
(*           start and the writeback, and a cancelled attempt sends no     *)
(*           turn start (FALSE: before it, migrations 0082/0083 only)      *)
(*   F329    #329: a turn that lost its runtime is not committed and a     *)
(*           dead warm handle is dropped (FALSE: before it)                *)
(*   F175    #175 (PR 505, migration 0107): a delete closes the turn       *)
(*           controls (FALSE: before it)                                   *)
(*   F466    #466, in progress: an exhausted retry keeps its error: a      *)
(*           client's read no longer rewrites the row (FALSE: main)        *)
(*   OldB    the workers that run a build without the 0109 client          *)
(*                                                                         *)
(* Fault removes one protection of the code, to show that a promise can    *)
(* fail (see Faults). Fix adds a proposed fix that the code does not have, *)
(* to show what a finding's cause is (see Fixes).                          *)
(*                                                                         *)
(* Assumed, not checked:                                                   *)
(*  - when a model run returns, the session folder holds what the          *)
(*    runtime's memory holds (RunOk writes both in one step);              *)
(*  - a run that fails with "Session not found" wrote nothing;             *)
(*  - the result of an attempt that lost its lock never reaches the        *)
(*    orchestration (as in TurnCut.tla);                                   *)
(*  - a failed orchestration is shown as failed from its own status, and   *)
(*    a client's read then repairs the row (that repair is not modelled:   *)
(*    the checks on the row at the end leave a failed orchestration out);  *)
(*  - a store or CMS request is applied before its sender dies or not at   *)
(*    all. A commit that the store applies after its sender's process died *)
(*    and after the turn was given to another attempt is not modelled (it  *)
(*    opens the window of finding F1 without a live stale attempt); nor is *)
(*    a CMS write that lands after its sender died (a late pre-turn update *)
(*    then leaves "running" after the turn ended);                         *)
(*  - the orchestration's own CMS write is one delivery. In the code it is *)
(*    an activity too: a lost lock of that activity, with a second, late   *)
(*    write, is not modelled;                                              *)
(*  - the orchestration's status that a client reads is derived here from  *)
(*    the orchestration's variables, not stored: in the wait between two   *)
(*    attempts of a prompt that failed before, both "error" and "running"  *)
(*    are allowed (the code publishes one of them).                        *)
(*                                                                         *)
(* Not modelled:                                                           *)
(*  - more than one session, more than two workers, more than MaxTurn      *)
(*    prompts; turn contents, prompts, results beyond their kind;          *)
(*  - timers, child sessions, message delivery, steers and carried steers, *)
(*    the control cursor; the Workflow visit fence and intake;             *)
(*  - transcript epochs (session regeneration): one epoch, the legacy key  *)
(*    family, where versioned commits and legacy uploads share one blob;   *)
(*  - sessions without the lifecycle protocol (no store, or no snapshot    *)
(*    coordinates) and the cut mark that protects them (TurnCut.tla);      *)
(*  - builds older than 0.8.22 that save a cancelled attempt               *)
(*    (TurnCut.tla, foreign_cancelled_winner);                             *)
(*  - the inline rerun of a run that failed with "Session not found", the  *)
(*    corrupted-transcript reset, and the legacy hydrateSession activity   *)
(*    (reachable only from a carried input of a retired orchestration      *)
(*    version);                                                            *)
(*  - an unreadable commit file after a restore (the code then returns     *)
(*    this attempt's own reply beside the winner's snapshot, or runs the   *)
(*    turn again);                                                         *)
(*  - the order of the graceful shutdown's steps, its deadline and its     *)
(*    drain cut (WorkerShutdown.tla, TurnCut.tla): here a drain is "take   *)
(*    no new work, sweep, exit", with the exit as a Crash, and nothing     *)
(*    stops a swept worker from taking the turn again;                     *)
(*  - the wait for the in-process session lock and its timeout: a new      *)
(*    attempt on a worker waits until that worker's older attempt ended.   *)
(*    In the code the waiter gives up after a time and writes the row's    *)
(*    state "error" with no fence;                                         *)
(*  - a runtime that hangs without exiting, an orphaned runtime that       *)
(*    writes after its worker died, and writes of the runtime to the       *)
(*    session folder between turns;                                        *)
(*  - the two legacy uploads of one dehydrate (checkpoint, then            *)
(*    dehydrate) and the store's own retry loops: one probe and one        *)
(*    upload stand for them (SnapshotStore.tla of issue 317 has the        *)
(*    detail);                                                             *)
(*  - the filesystem store. Its probe reads the meta file and then tests   *)
(*    the archive's path, with no lock, so between two processes it can    *)
(*    answer "absent" while a head exists. Only the blob store's           *)
(*    contract (one conditional write, strong reads) is modelled;          *)
(*  - the delete as two steps: the row's soft delete and the               *)
(*    orchestration's cancellation are one step here;                      *)
(*  - metrics, billing and event rows, except the "snapshot not            *)
(*    published" record; that record of a cancelled attempt;               *)
(*  - the row's error text, except where the failed writeback of a stale   *)
(*    attempt replaces a newer writer's text (Path_NoStaleErrorText);      *)
(*  - the session manager's own look at the store before a create (its     *)
(*    "exists" call) as a separate read whose failure reads as absence,    *)
(*    and a legacy restore that throws half way without a process death;   *)
(*  - a rebind of the session to another SDK or model between turns, which *)
(*    drops a live warm handle (the warm reuse here assumes one binding);  *)
(*  - what happens to a reply after the orchestration heard the activity's *)
(*    result: P7 is checked at that moment, not at the user's screen.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxTurn,    \* prompts of the session that are modelled (1 or 2)
    MaxTry,     \* failed attempts of one prompt after which the orchestration gives up (the code: 3)
    Head0,      \* the store before the first modelled prompt: "none" (a new session), "ver", "legacy"
    Warm0,      \* worker "a" starts with the session warm on its committed folder (Head0 = "ver")
    DiskLoss,   \* a crash may lose the worker's folder
    BStore, BLost, BStale, BCms, BLock, BCrash, BRt, BRefuse, BSweep, BStop, BErr, BDel, BRead,
    F317a, F317b, F317c, F376, F386, F329, F175, F466, F520, F467,
    OldB,
    Fault,
    Fix,        \* proposed fixes that are NOT in the code (see Fixes); {} is the code
    SbxKind     \* ToolsSandbox selection kind: "null" (Worker, direct) or "dedicated"

W == {"a", "b"}
Turns == 1..MaxTurn
Faults == {"none", "no-adopt", "no-cas", "no-store-fence", "commit-stopped", "no-sentinel",
           "no-wb-fence", "warm-no-compare", "no-drop-on-hydrate", "no-unpub-record",
           "sbx-unfenced-acquire-reply", "sbx-tool-after-delete", "sbx-unconfirmed-complete", "corr629_swallow_err",
           "corr629_restore_after_err"}

ASSUME MaxTurn \in 1..2 /\ MaxTry \in 1..3
ASSUME Head0 \in {"none", "ver", "legacy"} /\ Warm0 \in BOOLEAN /\ DiskLoss \in BOOLEAN
ASSUME Warm0 => Head0 = "ver"
ASSUME {BStore, BLost, BStale, BCms, BLock, BCrash, BRt, BRefuse, BSweep, BStop, BErr, BDel, BRead} \subseteq 0..3
ASSUME {F317a, F317b, F317c, F376, F386, F329, F175, F466, F520, F467} \subseteq BOOLEAN
(* Proposed fixes, one per finding, to show that the finding has exactly   *)
(* that cause. None is in the code.                                        *)
(*   "hydrate-key"  every restore (the preamble's, the store recovery's    *)
(*                  and getOrCreate's legacy hydrate) that finds this      *)
(*                  turn's own key in what it restored takes the           *)
(*                  already-committed path                                 *)
(*   "first-reset"  the reset of a first turn (and of the lossy replay)    *)
(*                  does not delete the stored snapshot                    *)
(*   "end-state"    the turn end also writes the session state, unless a   *)
(*                  newer turn started                                     *)
(*   "fence-start", "fence-end", "fence-run"                               *)
(*                  the turn start, the turn end and the pre-turn update   *)
(*                  are refused once a later attempt of the turn index     *)
(*                  named itself. This needs attempt ids that are ordered, *)
(*                  and a pre-turn update and a turn end that name their   *)
(*                  attempt as the turn start does                         *)
(*   "cond-upload"  the legacy upload is conditional on the head that its  *)
(*                  probe saw (nothing, or that old-format head); an       *)
(*                  upload whose probe failed has nothing to compare       *)
(*   "read-cond"    a client's repair of the row applies only to the row   *)
(*                  version that the client read                           *)
(*   "del-fence"    a deleted row takes no turn start                      *)
(*   "giveup-index" a prompt that gives up grows the turn index, so that   *)
(*                  the next prompt never reuses an index that a Stop was  *)
(*                  recorded for                                           *)
(*   "legacy-swap"  getOrCreate's legacy hydrate extracts beside the       *)
(*                  folder and swaps it in, as hydrateSnapshot does        *)
Fixes == {"hydrate-key", "first-reset", "end-state", "fence-start", "fence-end", "fence-run",
          "cond-upload", "read-cond", "del-fence", "giveup-index", "legacy-swap", "corr629"}
ASSUME OldB \subseteq W /\ Fault \in Faults /\ Fix \subseteq Fixes /\ SbxKind \in {"null", "dedicated"}

VARIABLES
    \* the orchestration history, reduced
    oT,     \* the current prompt (MaxTurn + 1: every prompt ended)
    oG,     \* the generation of the current prompt's snapshot key
    oIx,    \* the activity's turn index for the next dispatch (the orchestration's iteration, plus one)
    oTry,   \* failed attempts of the current prompt so far (state.retryCount)
    hold,   \* the id of the attempt that holds the activity lock, or 0
    nid,    \* the next attempt id
    oFresh, \* the current prompt was not dispatched yet
    oPend,  \* a CMS write the orchestration still owes: "none", "idle" (after a stopped turn), "error" (it gave up)
    rep,    \* the result recorded for each prompt: "none", "pub", "unpub", "stopped", "gaveup"
    del,    \* the session is deleted
    oDead,  \* the orchestration failed (one of its own CMS writes failed for good): nothing is dispatched any more
    \* the workers
    at,     \* the attempt on each worker
    d,      \* each worker's session folder
    wm,     \* each worker's warm session
    sw,     \* each worker's eviction sweep: "idle"; "lp", "lpx" (before the legacy upload's probe; "lpx": the sweep's
            \* own probe failed while a versioned head was stored); "up", "upx" (before the upload; "upx": both probes
            \* failed against a versioned head); with the proposed conditional upload, "upn" and "upl": the probe saw
            \* nothing, or an old-format head
    tch,    \* this worker process served the session (only then its sweep looks at the folder)
    \* the snapshot store
    head,   \* the head
    prev,   \* the head before the last write (read only by a stale probe)
    \* the CMS
    cms,    \* the session row
    stop,   \* one Stop control: its state, its turn index and the prompt that was current when it was sent
    unp,    \* the attempts (ids) that wrote a "snapshot not published" record
    rec,    \* the latest such record: its turn index, its key, and whether it says that its turn started a fresh
            \* conversation with nothing saved and ended stopped or with a lost runtime
    recp,   \* the latest such record of another key than rec's
    cr,     \* a client's read and repair of the row: its phase (the row is read; the repair is decided), the state
            \* it will write and the row version it read
    \* the environment and the history
    bud,    \* the failures still allowed
    gh,     \* ghost flags, read by no action
    sbx     \* ToolsSandbox binding, allocation, cleanup and provider state (migration 0115)

orchV == <<oT, oG, oIx, oTry, hold, nid, oFresh, oPend, rep, del, oDead>>
wrkV == <<at, d, wm, sw, tch>>
stoV == <<head, prev>>
cmsV == <<cms, stop, unp, rec, recp, cr>>
vars == <<oT, oG, oIx, oTry, hold, nid, oFresh, oPend, rep, del, oDead, at, d, wm, sw, tch, head, prev, cms, stop, unp, rec, recp, cr, bud, gh, sbx>>

-----------------------------------------------------------------------------
(* Content.                                                                *)
Empty == [n |-> [t \in Turns |-> 0], j |-> FALSE, b |-> FALSE]
Base == [Empty EXCEPT !.b = TRUE]
Ran(c, t) == [c EXCEPT !.n[t] = IF @ < 2 THEN @ + 1 ELSE 2]
Junk(c) == [c EXCEPT !.j = TRUE]
Contents == [n : [Turns -> 0..2], j : BOOLEAN, b : BOOLEAN]

NoKey == <<0, 0>>
NoHead == [k |-> "none", v |-> 0, key |-> NoKey, c |-> Empty, res |-> "none", w |-> 0]
(* A folder: it exists (the SDK's layout); its content; the marker, with   *)
(* its version and content; the turn sentinel, with its turn's key and     *)
(* whether that turn's conversation was created fresh with nothing saved.  *)
NoDir == [ex |-> FALSE, c |-> Empty, mk |-> FALSE, mv |-> 0, mc |-> Empty, sn |-> FALSE, sk |-> NoKey, sf |-> FALSE]
NoRec == [ix |-> 0, key |-> NoKey, q |-> FALSE]
NoWarm == [st |-> "none", c |-> Empty]
NoRead == [ph |-> "none", to |-> "none", rv |-> 0]
Idle == [pc |-> "idle", t |-> 0, g |-> 0, ix |-> 0, id |-> 0, base |-> 0, res |-> "none",
         cut |-> FALSE, hc |-> "u", pub |-> FALSE, fr |-> "no", ce |-> FALSE, cc |-> FALSE]
NoAcq == [ph |-> "idle", ep |-> 0]
InitSbx == [st |-> IF SbxKind = "dedicated" THEN "stopped" ELSE "none",
            mem |-> IF SbxKind = "dedicated" THEN "active" ELSE "none",
            alloc |-> 0, ep |-> 0, cl |-> "none", prov |-> "unseen",
            acq |-> [w \in W |-> NoAcq], rel |-> "idle"]

Has(k) == bud[k] > 0
Spend(k) == bud' = [bud EXCEPT ![k] = @ - 1]
Spend2(k1, k2) == bud' = [bud EXCEPT ![k1] = @ - 1, ![k2] = @ - 1]
Flag(f, cond) == IF cond THEN {f} ELSE {}

(* An attempt holds the activity lock.                                     *)
Holds(w) == at[w].pc # "idle" /\ at[w].id = hold
KeyOf(a) == <<a.t, a.g>>
(* The session's first turn: getOrCreate resets what exists (turn index 0  *)
(* in the code).                                                           *)
FirstTurn(a) == a.ix = 1
(* The worker runs the 0109 client against a database that has 0109.       *)
Fenced(w) == F386 /\ w \notin OldB
(* What the store holds, as a conversation.                                *)
HC(h) == IF h.k = "none" THEN Empty ELSE h.c
(* A write of the head keeps the head before it for a stale probe.         *)
SetHead(h) == /\ head' = h
              /\ prev' = IF BStale > 0 THEN head ELSE prev
(* The attempt that last wrote the head, the row's active-turn fields      *)
(* (wa) or the row's state (ws), kept only where an attempt can lose its   *)
(* lock (it is read only by the check of P5).                              *)
Wid(id) == IF BLock = 0 THEN 0 ELSE id
(* The store after attempt a deleted the head.                             *)
Gone(a) == [NoHead EXCEPT !.w = Wid(a.id)]
(* The row's version after a write, kept only where a client reads the row *)
(* (it is read only by the proposed conditional write of that client).     *)
Rv == IF BRead = 0 THEN 0 ELSE cms.rv + 1
(* A stale attempt is about to change what a newer attempt last wrote.     *)
StaleOver(w, lastWriter) == ~Holds(w) /\ lastWriter > at[w].id
(* The writer mark of a row field after attempt id wrote it: the writer    *)
(* that changed the value, else the newest attempt that wrote it again.    *)
Mark(old, id, changed) == IF changed \/ Wid(id) > old THEN Wid(id) ELSE old

Init ==
    /\ oT = 1 /\ oG = 0 /\ oIx = (IF Head0 = "none" THEN 1 ELSE 2) /\ oTry = 0 /\ hold = 0 /\ nid = 1
    /\ oFresh = TRUE /\ oPend = "none" /\ rep = [t \in Turns |-> "none"] /\ del = FALSE /\ oDead = FALSE
    /\ at = [w \in W |-> Idle]
    /\ d = [w \in W |-> IF Warm0 /\ w = "a"
                        THEN [NoDir EXCEPT !.ex = TRUE, !.c = Base, !.mk = TRUE, !.mv = 1, !.mc = Base]
                        ELSE NoDir]
    /\ wm = [w \in W |-> IF Warm0 /\ w = "a" THEN [st |-> "live", c |-> Base] ELSE NoWarm]
    /\ sw = [w \in W |-> "idle"]
    /\ tch = [w \in W |-> Warm0 /\ w = "a"]
    /\ head = CASE Head0 = "none" -> NoHead
                [] Head0 = "ver" -> [k |-> "ver", v |-> 1, key |-> NoKey, c |-> Base, res |-> "ok", w |-> 0]
                [] OTHER -> [k |-> "legacy", v |-> 0, key |-> NoKey, c |-> Base, res |-> "none", w |-> 0]
    /\ prev = NoHead
    /\ cms = [st |-> "idle", act |-> 0, hi |-> (IF Head0 = "none" THEN 0 ELSE 1), aid |-> 0, wa |-> 0, ws |-> 0, rv |-> 0]
    /\ stop = [s |-> "none", t |-> 0, p |-> 0]
    /\ unp = {}
    /\ rec = NoRec /\ recp = NoRec
    /\ cr = NoRead
    /\ bud = [store |-> BStore, lost |-> BLost, stale |-> BStale, cms |-> BCms, lock |-> BLock, crash |-> BCrash,
              rt |-> BRt, res |-> BRefuse, sweep |-> BSweep, stop |-> BStop, err |-> BErr, del |-> BDel,
              read |-> BRead]
    /\ gh = {}
    /\ sbx = InitSbx

-----------------------------------------------------------------------------
(* The orchestration's side of an attempt that ends.                       *)

(* The prompt ends for the orchestration with record r; the next prompt is *)
(* current. pend is the CMS write the orchestration then owes. inc: the    *)
(* orchestration heard a result, so its iteration grows.                   *)
TurnOver(r, pend, inc) ==
    /\ rep' = [rep EXCEPT ![oT] = r]
    /\ oT' = oT + 1 /\ oG' = 0 /\ oTry' = 0 /\ hold' = 0 /\ oPend' = pend
    /\ oIx' = IF inc THEN oIx + 1 ELSE oIx
    /\ oFresh' = TRUE
    /\ UNCHANGED <<nid, del, oDead>>

(* One more failed attempt: the same prompt is dispatched again, or the    *)
(* orchestration gives up. A returned error (returned = TRUE) grows the    *)
(* iteration and sends a new key; a thrown attempt keeps both.             *)
FailedAttempt(returned) ==
    IF oTry + 1 >= MaxTry
    THEN TurnOver("gaveup", "error", returned \/ "giveup-index" \in Fix)
    ELSE /\ oTry' = oTry + 1 /\ hold' = 0
         /\ oG' = IF returned THEN oG + 1 ELSE oG
         /\ oIx' = IF returned THEN oIx + 1 ELSE oIx
         /\ UNCHANGED <<oDead, oFresh, oT, nid, oPend, rep, del>>

(* The activity of attempt w throws. With the lock, the orchestration      *)
(* retries the prompt under the same key and index; without it nobody      *)
(* hears.                                                                  *)
Thrown(w) ==
    /\ at' = [at EXCEPT ![w] = Idle]
    /\ IF Holds(w) THEN FailedAttempt(FALSE) ELSE UNCHANGED orchV

-----------------------------------------------------------------------------
(* The attempt.                                                            *)

(* A worker takes the scheduled activity: a first delivery, a redelivery   *)
(* after a lost lock or a crash, or a retry. It waits for its own older    *)
(* attempt and its sweep (the in-process session lock).                    *)
Take(w) ==
    /\ oT <= MaxTurn /\ hold = 0 /\ oPend = "none" /\ ~del /\ ~oDead
    /\ at[w].pc = "idle" /\ sw[w] = "idle"
    /\ at' = [at EXCEPT ![w] = [Idle EXCEPT !.pc = "probe", !.t = oT, !.g = oG, !.ix = oIx, !.id = nid]]
    /\ hold' = nid /\ nid' = nid + 1
    /\ tch' = [tch EXCEPT ![w] = TRUE]
    /\ oFresh' = FALSE
    /\ UNCHANGED <<oT, oG, oIx, oTry, oPend, rep, del, oDead, d, wm, sw, stoV, cmsV, bud, gh>>

(* The preamble's decision on the probe's answer p.                        *)
Decide(w, p) ==
    LET a == at[w]
        dd == d[w]
        trusted == dd.ex /\ (~dd.sn \/ Fault = "no-sentinel")
        warmBase == IF dd.mk THEN dd.mv ELSE 0
        \* the marker names the probed version and content (the code also accepts equal versions when one side
        \* has no content hash; here a marker always has one)
        same == dd.mk /\ ((dd.mv = p.v /\ dd.mc = p.c) \/ Fault = "warm-no-compare")
        \* ghost: the turn will run on local files that are not exactly what the store really holds: another
        \* conversation (an absent head holds none), or another version of a versioned head
        \* (a marker with a saved version beside an absent head is not what the store holds either, also when the
        \* saved turn was an error that added nothing to the conversation)
        ahead == \/ dd.c # HC(head)
                 \/ (head.k = "ver" /\ ~(dd.mk /\ dd.mv = head.v))
                 \/ (head.k = "none" /\ dd.mk /\ dd.mv > 0)
        warm == /\ at' = [at EXCEPT ![w].pc = "open", ![w].base = warmBase]
                /\ gh' = gh \cup Flag("warmStale", ahead)
                /\ UNCHANGED <<d, wm>>
        \* nothing stored and no trusted folder. A marker with a saved version says that saved turns were lost
        \* ("mlossy"). Else a first turn starts fresh ("first"). On a later turn the folder's own sentinel may be
        \* proof that the session never saved a turn: the sentinel of another turn, whose conversation was created
        \* fresh. With that proof the code creates a fresh session and leaves the store alone ("design"). Else it
        \* reads the record that the preceding turn left (ProofRead).
        markerLossy == dd.mk /\ dd.mv > 0
        localProof == ~markerLossy /\ dd.ex /\ dd.sn /\ dd.sf /\ dd.sk # KeyOf(a)
        kind == IF markerLossy THEN "mlossy" ELSE IF FirstTurn(a) THEN "first" ELSE IF localProof THEN "design"
                ELSE "lossy"
        next == IF FirstTurn(a) \/ markerLossy \/ localProof THEN "open" ELSE "proof"
    IN CASE p.k = "ver" /\ p.key = KeyOf(a) /\ Fault # "no-adopt" ->
                \* the store bears this turn's key: already-committed recovery
                /\ at' = [at EXCEPT ![w].pc = "rec"]
                /\ UNCHANGED <<d, wm, gh>>
         [] p.k = "none" /\ trusted -> warm
         [] p.k = "none" /\ ~trusted ->
                \* nothing stored and no trusted folder: the folder is removed and the conversation starts fresh
                /\ at' = [at EXCEPT ![w].pc = next, ![w].base = 0, ![w].fr = kind]
                /\ d' = [d EXCEPT ![w] = NoDir]
                /\ wm' = [wm EXCEPT ![w] = NoWarm]
                /\ UNCHANGED gh
         [] p.k = "legacy" /\ trusted -> warm
         [] p.k = "ver" /\ ~(p.key = KeyOf(a) /\ Fault # "no-adopt") /\ trusted /\ same -> warm
         [] OTHER ->
                /\ at' = [at EXCEPT ![w].pc = "hyd"]
                /\ UNCHANGED <<d, wm, gh>>

(* The preamble's one probe: it fails (the activity throws), answers the   *)
(* head, answers "absent" for a failed probe (before F317b), or answers a  *)
(* stale head.                                                             *)
Probe(w) ==
    /\ at[w].pc = "probe"
    /\ \/ /\ Has("store") /\ Spend("store")
          /\ Thrown(w)
          /\ UNCHANGED <<d, wm, gh>>
       \/ /\ Decide(w, head)
          /\ UNCHANGED <<orchV, bud>>
       \/ /\ ~F317b /\ Has("store") /\ Spend("store") /\ head.k # "none"
          /\ Decide(w, NoHead)
          /\ UNCHANGED orchV
       \/ /\ Has("stale") /\ Spend("stale") /\ prev # head
          /\ Decide(w, prev)
          /\ UNCHANGED orchV
    /\ UNCHANGED <<sw, tch, stoV, cmsV>>

(* The record of the preceding turn (unsavedFreshPredecessorRecorded): the *)
(* latest "snapshot not published" record of another key than this turn's. *)
(* It is proof that nothing was ever saved when its turn was the turn just *)
(* before this one, started a fresh conversation with nothing saved, and   *)
(* ended stopped or with a lost runtime. With that proof the turn creates  *)
(* a fresh session and leaves the store alone. Without it, and when the    *)
(* read fails, the turn goes on to the lossy replay.                       *)
RecProof(a) == LET r == IF rec.key # KeyOf(a) THEN rec ELSE recp
               IN r.q /\ r.ix + 1 = a.ix
ProofRead(w) ==
    /\ at[w].pc = "proof"
    /\ \/ /\ at' = [at EXCEPT ![w].pc = "open", ![w].fr = IF RecProof(at[w]) THEN "design" ELSE "lossy"]
          /\ UNCHANGED bud
       \/ /\ RecProof(at[w]) /\ Has("cms") /\ Spend("cms")        \* the read fails: no proof
          /\ at' = [at EXCEPT ![w].pc = "open", ![w].fr = "lossy"]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cmsV, gh>>

(* The warm handle is dropped before the folder is replaced.               *)
Dropped(w) == IF Fault = "no-drop-on-hydrate" THEN wm ELSE [wm EXCEPT ![w] = NoWarm]

(* The folder that a restore leaves: the head's content, its marker and no *)
(* sentinel.                                                               *)
Restored == [NoDir EXCEPT !.ex = TRUE, !.c = head.c, !.mk = TRUE, !.mv = IF head.k = "ver" THEN head.v ELSE 0,
                          !.mc = head.c]
(* The same folder when the marker was not written.                        *)
Unmarked == [Restored EXCEPT !.mk = FALSE, !.mv = 0, !.mc = Empty]

(* The store wins: download the head, replace the folder, write the        *)
(* marker.                                                                 *)
Hyd(w) ==
    /\ at[w].pc = "hyd"
    /\ wm' = Dropped(w)
    /\ \/ /\ Has("store") /\ Spend("store")
          /\ Thrown(w)
          /\ UNCHANGED d
       \/ /\ head.k = "none"       \* the blob is gone: the download fails
          /\ Thrown(w)
          /\ UNCHANGED <<d, bud>>
       \/ /\ head.k # "none"
          /\ d' = [d EXCEPT ![w] = Restored]
          /\ at' = IF "hydrate-key" \in Fix /\ head.k = "ver" /\ head.key = KeyOf(at[w])
                   THEN [at EXCEPT ![w].pc = "tend", ![w].res = head.res, ![w].pub = TRUE,
                                   ![w].hc = "y", ![w].base = head.v]
                   ELSE [at EXCEPT ![w].pc = "open", ![w].base = IF head.k = "ver" THEN head.v ELSE 0]
          /\ UNCHANGED <<orchV, bud>>
    /\ UNCHANGED <<sw, tch, stoV, cmsV, gh>>

(* The worker process dies inside a restore. hydrateSnapshot replaces the  *)
(* folder by a rename and its caller writes the marker next: a death       *)
(* between the two leaves the head's content with no marker and no         *)
(* sentinel; a death between removing the old folder and the rename        *)
(* leaves no folder. getOrCreate's legacy hydrate (in Open) writes no      *)
(* marker at all and extracts into the folder in place: a death there      *)
(* leaves the whole content, or a part of it.                              *)
RestoreCrash(w) ==
    /\ head.k # "none"
    /\ Has("crash") /\ Spend("crash")
    /\ \/ /\ at[w].pc \in {"hyd", "rec", "adopt", "recov"}
          /\ \/ d' = [d EXCEPT ![w] = Unmarked]
             \/ d' = [d EXCEPT ![w] = NoDir]
       \/ /\ at[w].pc = "open" /\ ~FirstTurn(at[w]) /\ at[w].fr # "design" /\ ~d[w].ex
          /\ \/ d' = [d EXCEPT ![w] = Unmarked]
             \/ /\ "legacy-swap" \notin Fix
                /\ d' = [d EXCEPT ![w] = [Unmarked EXCEPT !.c = Junk(@)]]
             \/ /\ "legacy-swap" \in Fix
                /\ d' = [d EXCEPT ![w] = NoDir]
    /\ at' = [at EXCEPT ![w] = Idle]
    /\ hold' = IF Holds(w) THEN 0 ELSE hold
    /\ wm' = [wm EXCEPT ![w] = NoWarm]
    /\ tch' = [tch EXCEPT ![w] = FALSE]
    /\ sbx' = [sbx EXCEPT !.acq[w] = NoAcq]
    /\ UNCHANGED <<oDead, oFresh, oT, oG, oIx, oTry, nid, oPend, rep, del, sw, stoV, cmsV, gh>>

(* Already-committed recovery: restore the head and read the result saved  *)
(* with it. If the head is no longer this turn's commit, the turn runs     *)
(* again on what was restored.                                             *)
Rec(w) ==
    /\ at[w].pc = "rec"
    /\ wm' = Dropped(w)
    /\ \/ /\ Has("store") /\ Spend("store")
          /\ Thrown(w)
          /\ UNCHANGED d
       \/ /\ head.k = "none"
          /\ Thrown(w)
          /\ UNCHANGED <<d, bud>>
       \/ /\ head.k # "none"
          /\ d' = [d EXCEPT ![w] = Restored]
          /\ at' = IF head.k = "ver" /\ head.key = KeyOf(at[w])
                   THEN [at EXCEPT ![w].pc = "tend", ![w].res = head.res, ![w].pub = TRUE,
                                   ![w].hc = "y", ![w].base = head.v]
                   ELSE [at EXCEPT ![w].pc = "open", ![w].base = IF head.k = "ver" THEN head.v ELSE 0]
          /\ UNCHANGED <<orchV, bud>>
    /\ UNCHANGED <<sw, tch, stoV, cmsV, gh>>

(* A folder that the SDK created new: no marker, no sentinel.              *)
NewDir == [NoDir EXCEPT !.ex = TRUE]
(* The attempt's conversation was created fresh with nothing saved: the    *)
(* preamble found nothing stored and no marker with a saved version, and   *)
(* no lossy replay ran (the code's freshChain).                            *)
FreshChain(a) == a.fr \in {"first", "design", "lossy"}
(* The turn sentinel of attempt a on a folder.                             *)
Sent(dir, a, fresh) == [dir EXCEPT !.sn = TRUE, !.sk = KeyOf(a), !.sf = fresh]

(* getOrCreate, then the turn sentinel.                                    *)
(*  - A first turn resets anything that exists, the stored snapshot        *)
(*    included (an unconditional delete).                                  *)
(*  - A later turn with proof that nothing was ever saved creates a fresh  *)
(*    session and leaves the store alone.                                  *)
(*  - With a folder, the warm handle is reused, a dead one is dropped      *)
(*    (F329), and without a handle the session resumes from the folder.    *)
(*    The SDK may refuse the resume: the activity then tries the store     *)
(*    (Recov).                                                             *)
(*  - Without a folder (the preamble found nothing stored): if a snapshot  *)
(*    is stored by now, the legacy hydrate restores it, with no marker,    *)
(*    and the session resumes; if not, the session's state is missing and  *)
(*    the activity tries the store (Recov).                                *)
Open(w) ==
    /\ at[w].pc = "open"
    /\ LET a == at[w]
           dd == d[w]
           reuse == wm[w].st = "live" \/ (wm[w].st = "dead" /\ ~F329)
           deletes == head.k # "none" /\ "first-reset" \notin Fix
       IN IF FirstTurn(a)
          THEN /\ \/ /\ IF deletes THEN SetHead(Gone(a)) ELSE UNCHANGED stoV
                     /\ gh' = gh \cup Flag("staleOverNewerHead", deletes /\ StaleOver(w, head.w))
                     /\ UNCHANGED bud
                  \/ /\ deletes /\ Has("store") /\ Spend("store")   \* the delete fails; the reset drops the error
                     /\ UNCHANGED <<stoV, gh>>
               /\ d' = [d EXCEPT ![w] = Sent(NewDir, a, FreshChain(a))]
               /\ wm' = [wm EXCEPT ![w] = [st |-> "live", c |-> Empty]]
               /\ at' = [at EXCEPT ![w].pc = "cmsrun"]
          ELSE IF a.fr = "design"
          THEN /\ d' = [d EXCEPT ![w] = Sent(NewDir, a, TRUE)]
               /\ wm' = [wm EXCEPT ![w] = [st |-> "live", c |-> Empty]]
               /\ at' = [at EXCEPT ![w].pc = "cmsrun"]
               /\ UNCHANGED <<stoV, gh, bud>>
          ELSE IF dd.ex
          THEN \/ /\ d' = [d EXCEPT ![w] = Sent(dd, a, FreshChain(a))]
                  /\ wm' = IF reuse THEN wm ELSE [wm EXCEPT ![w] = [st |-> "live", c |-> dd.c]]
                  /\ at' = [at EXCEPT ![w].pc = "cmsrun"]
                  /\ gh' = gh \cup Flag("deadReuse", wm[w].st = "dead" /\ ~F329)
                              \cup Flag("tornReuse", wm[w].st = "dead" /\ ~F329 /\ HC(head).j)
                  /\ UNCHANGED <<stoV, bud>>
               \/ /\ ~reuse /\ Has("res") /\ Spend("res")   \* the SDK refuses the resume ("Session not found")
                  /\ wm' = [wm EXCEPT ![w] = NoWarm]
                  /\ at' = [at EXCEPT ![w].pc = "recov"]
                  /\ UNCHANGED <<d, stoV, gh>>
          ELSE IF head.k # "none"
          THEN \/ /\ IF "hydrate-key" \in Fix /\ head.k = "ver" /\ head.key = KeyOf(a)
                     THEN /\ d' = [d EXCEPT ![w] = Restored]
                          /\ at' = [at EXCEPT ![w].pc = "tend", ![w].res = head.res, ![w].pub = TRUE,
                                              ![w].hc = "y", ![w].base = head.v]
                          /\ UNCHANGED wm
                     ELSE /\ d' = [d EXCEPT ![w] = Sent([NewDir EXCEPT !.c = HC(head)], a, FreshChain(a))]
                          /\ wm' = [wm EXCEPT ![w] = [st |-> "live", c |-> HC(head)]]
                          /\ at' = [at EXCEPT ![w].pc = "cmsrun"]
                  /\ UNCHANGED <<stoV, gh, bud>>
               \/ /\ Has("res") /\ Spend("res")        \* restored, and the SDK refuses the resume
                  /\ ~("hydrate-key" \in Fix /\ head.k = "ver" /\ head.key = KeyOf(a))
                  /\ d' = [d EXCEPT ![w] = Unmarked]
                  /\ wm' = [wm EXCEPT ![w] = NoWarm]
                  /\ at' = [at EXCEPT ![w].pc = "recov"]
                  /\ UNCHANGED <<stoV, gh>>
          ELSE /\ at' = [at EXCEPT ![w].pc = "recov"]
               /\ UNCHANGED <<d, wm, stoV, gh, bud>>
    /\ UNCHANGED <<orchV, sw, tch, cmsV>>

(* getOrCreate fails after the session's folder exists and before the turn *)
(* sentinel is written (the runtime does not start, or a later step of the *)
(* session's setup throws): the activity throws and leaves the folder with *)
(* no sentinel. A first turn has done its reset by then and leaves a new,  *)
(* empty folder with no marker; the legacy hydrate leaves what it restored *)
(* with no marker.                                                         *)
OpenFail(w) ==
    /\ at[w].pc = "open"
    /\ Has("rt")
    /\ LET a == at[w]
           dd == d[w]
           deletes == FirstTurn(a) /\ head.k # "none" /\ "first-reset" \notin Fix
       IN /\ ~(~FirstTurn(a) /\ a.fr # "design" /\ ~dd.ex /\ head.k = "none")    \* that case has no folder: Recov
          /\ \/ /\ IF deletes THEN SetHead(Gone(a)) ELSE UNCHANGED stoV
                /\ gh' = gh \cup {"openFail"} \cup Flag("staleOverNewerHead", deletes /\ StaleOver(w, head.w))
                /\ Spend("rt")
             \/ /\ deletes /\ Has("store") /\ Spend2("rt", "store")   \* the delete fails; the reset drops the error
                /\ gh' = gh \cup {"openFail"}
                /\ UNCHANGED stoV
          /\ d' = IF FirstTurn(a) \/ a.fr = "design" THEN [d EXCEPT ![w] = NewDir]
                  ELSE IF dd.ex THEN d
                  ELSE [d EXCEPT ![w] = Unmarked]
    /\ wm' = [wm EXCEPT ![w] = NoWarm]
    /\ Thrown(w)
    /\ UNCHANGED <<sw, tch, cmsV>>

(* Store recovery, after getOrCreate failed with a missing session state   *)
(* or a refused resume: probe; if a snapshot is stored, restore it (with   *)
(* its marker) and resume again. With F520 (issue 520, shipped), only      *)
(* "nothing stored" enters the lossy replay; a failed recovery or a second *)
(* open that fails throws out of the attempt so the orchestration retries  *)
(* it. Before F520, all four went to the lossy replay.                     *)
(* Guard-throw ghost flags: guardThrew records any guarded throw;           *)
(* guardTry1..guardTry3 record guarded throws by the lock-holding attempt  *)
(* of prompt 1 on attempt 1, 2 and 3 (oTry 0, 1, 2), so W_NoGuardGiveUp    *)
(* requires three guarded failures of the same prompt.                     *)
GuardThrowFlags(w, guard) ==
    Flag("guardThrew", guard)
    \cup Flag("guardTry1", guard /\ Holds(w) /\ at[w].t = 1 /\ oTry = 0)
    \cup Flag("guardTry2", guard /\ Holds(w) /\ at[w].t = 1 /\ oTry = 1)
    \cup Flag("guardTry3", guard /\ Holds(w) /\ at[w].t = 1 /\ oTry = 2)

Recov(w) ==
    /\ at[w].pc = "recov"
    /\ LET guard == F520
       IN \/ /\ Has("store") /\ Spend("store")          \* the recovery's probe or download fails
             /\ IF guard THEN Thrown(w) ELSE at' = [at EXCEPT ![w].pc = "lossy"] /\ UNCHANGED orchV
             /\ gh' = gh \cup GuardThrowFlags(w, guard)
             /\ UNCHANGED <<d, wm>>
          \/ /\ head.k = "none"                           \* nothing is stored
             /\ at' = [at EXCEPT ![w].pc = "lossy"]
             /\ UNCHANGED <<orchV, d, wm, bud, gh>>
          \/ /\ head.k # "none"                           \* restored, and the resume works
             /\ IF "hydrate-key" \in Fix /\ head.k = "ver" /\ head.key = KeyOf(at[w])
                THEN /\ d' = [d EXCEPT ![w] = Restored]
                     /\ at' = [at EXCEPT ![w].pc = "tend", ![w].res = head.res, ![w].pub = TRUE,
                                         ![w].hc = "y", ![w].base = head.v]
                     /\ gh' = gh \cup {"recovAdopt"}
                     /\ UNCHANGED wm
                ELSE /\ d' = [d EXCEPT ![w] = Sent(Restored, at[w], FreshChain(at[w]))]
                     /\ wm' = [wm EXCEPT ![w] = [st |-> "live", c |-> head.c]]
                     /\ at' = [at EXCEPT ![w].pc = "cmsrun", ![w].base = IF head.k = "ver" THEN head.v ELSE 0]
                     /\ UNCHANGED gh
             /\ UNCHANGED <<orchV, bud>>
          \/ /\ head.k # "none" /\ Has("res") /\ Spend("res")   \* restored, and the resume is refused again
             /\ ~("hydrate-key" \in Fix /\ head.k = "ver" /\ head.key = KeyOf(at[w]))
             /\ d' = [d EXCEPT ![w] = Restored]
             /\ wm' = [wm EXCEPT ![w] = NoWarm]
             /\ IF guard THEN Thrown(w) ELSE at' = [at EXCEPT ![w].pc = "lossy"] /\ UNCHANGED orchV
             /\ gh' = gh \cup GuardThrowFlags(w, guard)
          \/ /\ head.k # "none" /\ Has("rt") /\ Spend("rt")     \* restored, and the session's setup fails
             /\ ~("hydrate-key" \in Fix /\ head.k = "ver" /\ head.key = KeyOf(at[w]))
             /\ d' = [d EXCEPT ![w] = Restored]
             /\ wm' = [wm EXCEPT ![w] = NoWarm]
             /\ IF guard THEN Thrown(w) ELSE at' = [at EXCEPT ![w].pc = "lossy"] /\ UNCHANGED orchV
             /\ gh' = gh \cup GuardThrowFlags(w, guard)
    /\ UNCHANGED <<sw, tch, stoV, cmsV>>

(* The lossy replay: the session is opened again as a first turn. That     *)
(* reset deletes the stored snapshot, if one is stored at that moment, and *)
(* the turn runs on an empty conversation.                                 *)
LossyReset(w) == head.k # "none" /\ "first-reset" \notin Fix
LossyFlags(w) == Flag("staleOverNewerHead", LossyReset(w) /\ StaleOver(w, head.w))
                 \cup Flag("staleLossyDelete", LossyReset(w) /\ StaleOver(w, head.w))
Lossy(w) ==
    /\ at[w].pc = "lossy"
    /\ \/ /\ IF LossyReset(w) THEN SetHead(Gone(at[w])) ELSE UNCHANGED stoV
          /\ gh' = gh \cup LossyFlags(w)
          /\ UNCHANGED bud
       \/ /\ LossyReset(w) /\ Has("store") /\ Spend("store")   \* the delete fails; the reset drops the error
          /\ UNCHANGED <<stoV, gh>>
    /\ d' = [d EXCEPT ![w] = Sent(NewDir, at[w], FALSE)]
    /\ wm' = [wm EXCEPT ![w] = [st |-> "live", c |-> Empty]]
    /\ at' = [at EXCEPT ![w].pc = "cmsrun", ![w].fr = "replayed"]
    /\ UNCHANGED <<orchV, sw, tch, cmsV>>

(* The lossy replay's own session creation fails, after its reset (whose   *)
(* delete may have failed too). It fails before the SDK created the        *)
(* session's folder, or after: then a new folder with no sentinel stays.   *)
LossyFail(w) ==
    /\ at[w].pc = "lossy"
    /\ Has("rt")
    /\ \/ /\ IF LossyReset(w) THEN SetHead(Gone(at[w])) ELSE UNCHANGED stoV
          /\ gh' = gh \cup LossyFlags(w)
          /\ Spend("rt")
       \/ /\ LossyReset(w) /\ Has("store") /\ Spend2("rt", "store")
          /\ UNCHANGED <<stoV, gh>>
    /\ \/ d' = [d EXCEPT ![w] = NoDir]
       \/ d' = [d EXCEPT ![w] = NewDir]
    /\ wm' = [wm EXCEPT ![w] = NoWarm]
    /\ at' = [at EXCEPT ![w].pc = "failw", ![w].fr = "replayed"]
    /\ UNCHANGED <<orchV, sw, tch, cmsV>>

(* failForMissingState: the activity records the session as failed (best   *)
(* effort, no fence; a terminal state closes the controls) and returns a   *)
(* fatal error. A cancelled attempt records nothing and returns            *)
(* "cancelled". No turn started, so no writeback and no turn end run. But  *)
(* when the session's folder exists, the activity's common end still       *)
(* commits that error result as a snapshot (Cas).                          *)
FailWrite(w) ==
    /\ at[w].pc = "failw"
    /\ LET a == at[w]
           chSt == cms.st # "failed"
           chAct == cms.act # 0
           newc == [cms EXCEPT !.st = "failed", !.act = 0, !.ws = Mark(@, a.id, chSt), !.wa = Mark(@, a.id, chAct),
                               !.rv = IF chSt \/ chAct THEN Rv ELSE @]
           news == IF stop.s = "open" THEN [stop EXCEPT !.s = "stopped"] ELSE stop
           stale == Flag("staleOverNewerRow", (chSt /\ StaleOver(w, cms.ws)) \/ (chAct /\ StaleOver(w, cms.wa)))
           after == [at EXCEPT ![w].pc = IF d[w].ex THEN "cas" ELSE "ret", ![w].res = "fatal", ![w].hc = "n"]
       IN IF a.cut
          THEN /\ at' = [at EXCEPT ![w].pc = "ret", ![w].res = "cancelled"]
               /\ UNCHANGED <<cms, stop, bud, gh>>
          ELSE \/ /\ cms' = newc /\ stop' = news
                  /\ gh' = gh \cup stale
                  /\ at' = after
                  /\ UNCHANGED bud
               \/ /\ Has("cms") /\ Spend("cms")           \* the write fails; it was applied or not
                  /\ \E applied \in BOOLEAN :
                        /\ cms' = IF applied THEN newc ELSE cms
                        /\ stop' = IF applied THEN news ELSE stop
                        /\ gh' = IF applied THEN gh \cup stale ELSE gh
                  /\ at' = after
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, unp, rec, recp, cr>>

(* The pre-turn update: state = running (best effort, never fenced).       *)
CmsRun(w) ==
    /\ at[w].pc = "cmsrun"
    /\ at' = [at EXCEPT ![w].pc = "tstart"]
    /\ LET a == at[w]
           \* proposed ("fence-run"): the update is refused for an older attempt, and it names its attempt and its
           \* turn index as a turn start does, so that the writes of older attempts are refused from here on
           refused == "fence-run" \in Fix /\ (a.ix < cms.hi \/ (a.ix = cms.hi /\ a.id < cms.aid))
           names == "fence-run" \in Fix /\ ~refused /\ Fenced(w) /\ (cms.hi # a.ix \/ cms.aid # a.id)
           chSt == ~refused /\ cms.st # "running"
           newc == IF refused
                   THEN cms
                   ELSE [cms EXCEPT !.st = "running", !.ws = Mark(@, a.id, chSt),
                                    !.hi = IF names THEN a.ix ELSE @, !.aid = IF names THEN a.id ELSE @,
                                    !.act = IF names /\ cms.hi # a.ix THEN 0 ELSE @,
                                    !.wa = IF names THEN Wid(a.id) ELSE @,
                                    !.rv = IF chSt \/ names THEN Rv ELSE @]
       IN \/ /\ cms' = newc
             /\ gh' = gh \cup Flag("staleOverNewerRow", chSt /\ StaleOver(w, cms.ws))
             /\ UNCHANGED bud
          \/ /\ Has("cms") /\ Spend("cms")
             /\ UNCHANGED <<cms, gh>>
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, stop, unp, rec, recp, cr>>

(* T3, cms_turn_start: refuses an older turn index; else it names this     *)
(* index as active (and, with 0109, this attempt). A Stop already there    *)
(* ends the turn without a model run and without a writeback. With the     *)
(* 0109 client a cancelled attempt sends nothing.                          *)
TStart(w) ==
    /\ at[w].pc = "tstart"
    /\ LET a == at[w]
           newAid == IF Fenced(w) THEN a.id ELSE 0
           changes == cms.act # a.ix \/ cms.hi # a.ix \/ cms.aid # newAid
           newc == [cms EXCEPT !.act = a.ix, !.hi = a.ix, !.aid = newAid, !.wa = Mark(@, a.id, changes),
                               !.rv = IF changes THEN Rv ELSE @]
           \* cms_turn_is_stopped: any "stopped" outcome recorded for this turn index, also one that the give-up of an
           \* earlier prompt recorded when every attempt of that prompt threw (the index did not grow)
           stopNow == stop.s \in {"open", "stopped"} /\ stop.t = a.ix
           \* ghost: the Stop was sent for another prompt
           stray == Flag("strayStop", stopNow /\ stop.p # a.t)
           \* proposed: a later attempt of this index already started, so this start is refused like an older turn's
           late == "fence-start" \in Fix /\ cms.hi = a.ix /\ a.id < cms.aid
           \* proposed ("del-fence"): a deleted row takes no turn start
           lands == a.ix >= cms.hi /\ ~late /\ ~("del-fence" \in Fix /\ del)
           stale == Flag("staleOverNewerRow", changes /\ StaleOver(w, cms.wa))
       IN IF Fenced(w) /\ a.cut
          THEN /\ at' = [at EXCEPT ![w].pc = "ret", ![w].res = "cancelled"]
               /\ UNCHANGED <<orchV, cms, bud, gh>>
          ELSE \/ /\ Has("cms") /\ Spend("cms")      \* the call fails after its retries; it was applied or not
                  /\ \E applied \in BOOLEAN :
                        /\ cms' = IF applied /\ lands THEN newc ELSE cms
                        /\ gh' = IF applied /\ lands THEN gh \cup stale ELSE gh
                  /\ Thrown(w)
               \/ /\ ~lands                           \* a newer turn already started: this one is stale
                  /\ Thrown(w)
                  /\ UNCHANGED <<cms, bud, gh>>
               \/ /\ lands
                  /\ cms' = newc
                  /\ gh' = gh \cup stale \cup stray
                  /\ at' = CASE stopNow /\ a.cut -> [at EXCEPT ![w].pc = "ret", ![w].res = "cancelled"]
                             \* no writeback; the commit step returns it unpublished and records that; the turn end runs
                             [] stopNow /\ ~a.cut -> [at EXCEPT ![w].pc = "unp", ![w].res = "stopped", ![w].hc = "y"]
                             [] OTHER -> [at EXCEPT ![w].pc = "run"]
                  /\ UNCHANGED <<orchV, bud>>
    /\ UNCHANGED <<d, wm, sw, tch, stoV, stop, unp, rec, recp, cr>>

(* Issue 467 (before fix: ~F467): while the turn is still running, the     *)
(* event callback wrote state = "waiting" (or "input_required") on         *)
(* session.wait_started / session.input_required_started. cms_update_session*)
(* clears active_turn_index whenever state # "running", so Stop and steer  *)
(* see no_turn while the model run stays open. With F467 the callback      *)
(* writes nothing and the row changes only at Wb.                          *)
RunMidWait(w) ==
    /\ ~F467
    /\ at[w].pc = "run" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ cms.st = "running" /\ cms.act = at[w].ix
    /\ cms' = [cms EXCEPT !.st = "waiting", !.act = 0, !.wa = Wid(at[w].id), !.ws = Wid(at[w].id), !.rv = Rv]
    /\ gh' = gh \cup {"midTurnRowCleared"}
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, stop, unp, rec, recp, cr, bud, at>>

(* The model run completes: the runtime wrote the turn to its memory and   *)
(* to the folder.                                                          *)
RunOk(w) ==
    /\ at[w].pc = "run" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ d' = [d EXCEPT ![w].c = Ran(@, at[w].t)]
    /\ wm' = [wm EXCEPT ![w].c = Ran(@, at[w].t)]
    /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "ok"]
    \* ghost: the attempt that holds the lock completes the run of the prompt and turn index for which a Stop was
    \* accepted, after an attempt without the lock closed that Stop
    /\ gh' = gh \cup Flag("ranPastStop", Holds(w) /\ "stopClosedByStale" \in gh /\ stop.s \in {"late", "stopped"}
                                          /\ stop.t = at[w].ix /\ stop.p = at[w].t)
    /\ UNCHANGED <<orchV, sw, tch, stoV, cmsV, bud>>

(* The model run returns an error (a provider failure).                    *)
RunErr(w) ==
    /\ at[w].pc = "run" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ Has("err") /\ Spend("err")
    /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "err"]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cmsV, gh>>

(* The turn sees its Stop and aborts the run.                              *)
RunStop(w) ==
    /\ at[w].pc = "run" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ stop.s = "open" /\ stop.t = at[w].ix
    /\ d' = [d EXCEPT ![w].c = Junk(@)]
    /\ wm' = [wm EXCEPT ![w].c = Junk(@)]
    /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "stopped"]
    /\ gh' = gh \cup Flag("strayStop", stop.p # at[w].t)
    /\ UNCHANGED <<orchV, sw, tch, stoV, cmsV, bud>>

(* Issue 629: inside the managed turn (before writeback), an oversized or  *)
(* output-limited plain reply enters an in-turn corrective follow-up.      *)
RunToCorr(w) ==
    /\ "corr629" \in Fix
    /\ at[w].pc = "run" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ at' = [at EXCEPT ![w].pc = "corr", ![w].cc = TRUE]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cmsV, bud, gh>>

(* New text ends the correction, also after an error event: the CLI's own  *)
(* retry worked.                                                           *)
CorrOk(w) ==
    /\ at[w].pc = "corr" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ d' = [d EXCEPT ![w].c = Ran(@, at[w].t)]
    /\ wm' = [wm EXCEPT ![w].c = Ran(@, at[w].t)]
    /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "ok", ![w].ce = FALSE]
    /\ UNCHANGED <<orchV, sw, tch, stoV, cmsV, bud, gh>>

CorrErr(w) ==
    /\ at[w].pc = "corr" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ Has("err") /\ Spend("err")
    /\ at' = [at EXCEPT ![w].pc = "wb", ![w].ce = TRUE, ![w].res = IF Fault = "corr629_swallow_err" THEN "ok" ELSE "err"]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cmsV, gh>>

(* The CLI accepted the message and reports the failure as an event; its   *)
(* idle follows as after a good run, so nothing is thrown (CorrErr).       *)
CorrErrEvent(w) ==
    /\ at[w].pc = "corr" /\ wm[w].st = "live" /\ ~at[w].cut /\ ~at[w].ce
    /\ Has("err") /\ Spend("err")
    /\ at' = [at EXCEPT ![w].ce = TRUE]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cmsV, gh>>

(* The correction ends without new text. The earlier answer stands only if *)
(* the correction did not fail.                                            *)
CorrNoText(w) ==
    /\ at[w].pc = "corr" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ LET bad == at[w].ce /\ Fault # "corr629_restore_after_err"
       IN /\ d' = [d EXCEPT ![w].c = IF bad THEN @ ELSE Ran(@, at[w].t)]
          /\ wm' = [wm EXCEPT ![w].c = IF bad THEN @ ELSE Ran(@, at[w].t)]
          /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = IF bad THEN "err" ELSE "ok"]
    /\ UNCHANGED <<orchV, sw, tch, stoV, cmsV, bud, gh>>

CorrStop(w) ==
    /\ at[w].pc = "corr" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ stop.s = "open" /\ stop.t = at[w].ix
    /\ d' = [d EXCEPT ![w].c = Junk(@)]
    /\ wm' = [wm EXCEPT ![w].c = Junk(@)]
    /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "stopped"]
    /\ gh' = gh \cup Flag("strayStop", stop.p # at[w].t)
    /\ UNCHANGED <<orchV, sw, tch, stoV, cmsV, bud>>

CorrCut(w) ==
    /\ at[w].pc = "corr" /\ at[w].cut
    /\ d' = [d EXCEPT ![w].c = Junk(@)]
    /\ wm' = [wm EXCEPT ![w].c = IF wm[w].st = "none" THEN @ ELSE Junk(@)]
    /\ at' = [at EXCEPT ![w].pc = "ret", ![w].res = "cancelled"]
    /\ UNCHANGED <<orchV, sw, tch, stoV, cmsV, bud, gh>>

CorrDead(w) ==
    /\ at[w].pc = "corr" /\ wm[w].st = "dead" /\ ~at[w].cut
    /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "loss"]
    /\ wm' = [wm EXCEPT ![w] = NoWarm]
    /\ UNCHANGED <<orchV, d, sw, tch, stoV, cmsV, bud, gh>>

(* The attempt knows that it is cancelled: it sends nothing, or its run is *)
(* aborted. It returns "cancelled" and saves nothing.                      *)
RunCut(w) ==
    /\ at[w].pc = "run" /\ at[w].cut
    /\ d' = [d EXCEPT ![w].c = Junk(@)]
    /\ wm' = [wm EXCEPT ![w].c = IF wm[w].st = "none" THEN @ ELSE Junk(@)]
    /\ at' = [at EXCEPT ![w].pc = "ret", ![w].res = "cancelled"]
    /\ UNCHANGED <<orchV, sw, tch, stoV, cmsV, bud, gh>>

(* The run's runtime is gone. With F329 the turn settles as a transport    *)
(* loss ("loss") and the warm handle is dropped. Before it the turn        *)
(* settled as an ordinary error and kept the dead handle ("errc": it is    *)
(* committed like an error, and its "connection is closed" message still   *)
(* selects the connection-closed retry).                                   *)
RunDead(w) ==
    /\ at[w].pc = "run" /\ wm[w].st = "dead" /\ ~at[w].cut
    /\ IF F329
       THEN \/ /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "loss"]
               /\ wm' = [wm EXCEPT ![w] = NoWarm]
               /\ UNCHANGED <<orchV, gh>>
            \* the body throws the transport loss instead of returning it: nothing is written back or recorded,
            \* and the connection-closed retry sends the same key and index again; it never gives up
            \* (past the limit the lossy handoff starts the count again and drops the kept key: a new key)
            \/ /\ at' = [at EXCEPT ![w] = Idle]
               /\ wm' = [wm EXCEPT ![w] = NoWarm]
               /\ IF Holds(w)
                  THEN /\ hold' = 0
                       /\ oTry' = IF oTry + 1 > MaxTry THEN 0 ELSE oTry + 1
                       /\ oG' = IF oTry + 1 > MaxTry THEN oG + 1 ELSE oG
                       /\ gh' = gh \cup (IF oTry + 1 > MaxTry THEN {"handoff", "handoffThrown"} ELSE {})
                       /\ UNCHANGED <<oDead, oFresh, oT, oIx, nid, oPend, rep, del>>
                  ELSE UNCHANGED <<orchV, gh>>
       ELSE /\ at' = [at EXCEPT ![w].pc = "wb", ![w].res = "errc"]
            /\ UNCHANGED <<wm, orchV, gh>>
    /\ UNCHANGED <<d, sw, tch, stoV, cmsV, bud>>

(* T-1: between the run and the writeback the attempt reads its            *)
(* cancellation once more. A cancelled attempt returns "cancelled" and     *)
(* saves nothing; the folder keeps its sentinel. (A cancellation that      *)
(* arrives after this read does not stop the writeback or the commit.)     *)
CutBeforeSave(w) ==
    /\ at[w].pc = "wb" /\ at[w].cut
    /\ at' = [at EXCEPT ![w].pc = "ret", ![w].res = "cancelled"]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cmsV, bud, gh>>

Failed(res) == res \in {"err", "loss", "errc", "fatal"}

(* T6, cms_complete_turn_writeback (best effort): unless a newer turn      *)
(* index started (and, with 0109, unless another attempt of this index     *)
(* started), it writes the state and clears the active turn. It answers    *)
(* whether the turn has open controls; a fenced 0109 write answers no.     *)
Wb(w) ==
    /\ at[w].pc = "wb"
    /\ LET a == at[w]
           pass == \/ Fault = "no-wb-fence"
                   \/ /\ cms.hi <= a.ix
                      /\ F386 => (cms.hi < a.ix \/ cms.aid = 0 \/ (w \notin OldB /\ cms.aid = a.id))
           openCtl == stop.s = "open" /\ stop.t = a.ix
           newSt == IF Failed(a.res) THEN "error" ELSE "idle"
           chSt == pass /\ cms.st # newSt
           chAct == pass /\ cms.act # 0
           newc == IF pass
                   THEN [cms EXCEPT !.st = newSt, !.act = 0, !.ws = Mark(@, a.id, chSt), !.wa = Mark(@, a.id, chAct),
                                    !.rv = IF chSt \/ chAct THEN Rv ELSE @]
                   ELSE cms
           \* a completed turn and a returned error are committed; a stopped turn and a lost runtime are not
           next == IF a.res \in {"ok", "err", "errc"} \/ (a.res = "stopped" /\ Fault = "commit-stopped")
                   THEN "cas" ELSE "unp"
           \* (a failed attempt's writeback also writes its own error text: over the "error" of a newer writer,
           \* such as the orchestration's give-up, the state stays and the text changes)
           errText == pass /\ newSt = "error" /\ cms.st = "error" /\ StaleOver(w, cms.ws)
           stale == Flag("staleOverNewerRow", (chSt /\ StaleOver(w, cms.ws)) \/ (chAct /\ StaleOver(w, cms.wa))
                                              \/ errText)
           \* ghost: the attempt id (not the turn high mark) refused this writeback
           fenced == Flag("fencedWb", F386 /\ cms.hi = a.ix /\ cms.aid # 0 /\ ~(w \notin OldB /\ cms.aid = a.id)
                                      /\ Fault # "no-wb-fence")
       IN \/ /\ cms' = newc
             /\ at' = [at EXCEPT ![w].pc = next,
                                 ![w].hc = IF F386 /\ ~pass THEN "n" ELSE IF openCtl THEN "y" ELSE "n"]
             /\ gh' = gh \cup stale \cup fenced \cup Flag("staleErrorText", errText)
             /\ UNCHANGED bud
          \/ /\ Has("cms") /\ Spend("cms")           \* the write fails; it was applied or not
             /\ \E applied \in BOOLEAN :
                   /\ cms' = IF applied THEN newc ELSE cms
                   /\ gh' = IF applied THEN gh \cup stale \cup Flag("staleErrorText", errText) ELSE gh
             /\ at' = [at EXCEPT ![w].pc = next, ![w].hc = "u"]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, stop, unp, rec, recp, cr>>

(* The turn end runs unless the writeback said that no control is open.    *)
AfterSave(hc) == IF hc = "n" THEN "ret" ELSE "tend"

(* c1 and c2: the commit file, then the conditional write of the head (one *)
(* HEAD and one write that is conditional on that HEAD's etag: one step).  *)
(* The store answers "already committed" (this key at base + 1), a         *)
(* conflict (the head moved off the base: the turn is left unpublished),   *)
(* or it writes base + 1. The write may land with its reply lost: the      *)
(* attempt tries again and finds its own commit.                           *)
Cas(w) ==
    /\ at[w].pc = "cas"
    /\ LET a == at[w]
           landed == head.k = "ver" /\ head.v = a.base + 1 /\ head.key = KeyOf(a)
           conflict == Fault # "no-cas"
                       /\ ((head.k = "ver" /\ head.v # a.base) \/ (head.k = "legacy" /\ a.base # 0))
           nv == IF head.k = "none" THEN a.base + 1 ELSE head.v + 1
           nh == [k |-> "ver", v |-> nv, key |-> KeyOf(a), c |-> d[w].c, res |-> a.res, w |-> Wid(a.id)]
           \* ghosts: an attempt without the lock writes the head; it replaces what a newer attempt wrote
           stale == Flag("staleCommit", ~Holds(w)) \cup Flag("staleOverNewerHead", StaleOver(w, head.w))
       IN \/ /\ Has("store") /\ Spend("store")       \* the commit fails after its retries
             /\ Thrown(w)
             /\ UNCHANGED <<stoV, gh>>
          \/ /\ landed
             /\ at' = [at EXCEPT ![w].pc = "adopt"]
             /\ UNCHANGED <<orchV, stoV, bud, gh>>
          \/ /\ ~landed /\ conflict
             /\ at' = [at EXCEPT ![w].pc = "unp", ![w].pub = FALSE]
             /\ UNCHANGED <<orchV, stoV, bud, gh>>
          \/ /\ ~landed /\ ~conflict
             /\ SetHead(nh)
             /\ at' = [at EXCEPT ![w].pc = "cl", ![w].pub = TRUE, ![w].base = nv]
             /\ gh' = gh \cup stale
             /\ UNCHANGED <<orchV, bud>>
          \/ /\ ~landed /\ ~conflict /\ Has("lost") /\ Spend("lost")
             /\ SetHead(nh)
             /\ gh' = gh \cup stale
             /\ UNCHANGED <<orchV, at>>
    /\ UNCHANGED <<d, wm, sw, tch, cmsV>>

(* The commit found this turn already committed: restore the winner's      *)
(* snapshot and take the result saved with it.                             *)
Adopt(w) ==
    /\ at[w].pc = "adopt"
    /\ wm' = Dropped(w)
    /\ \/ /\ Has("store") /\ Spend("store")
          /\ Thrown(w)
          /\ UNCHANGED d
       \/ /\ head.k = "none"
          /\ Thrown(w)
          /\ UNCHANGED <<d, bud>>
       \/ /\ head.k # "none"
          /\ d' = [d EXCEPT ![w] = Restored]
          /\ at' = IF head.k = "ver" /\ head.key = KeyOf(at[w])
                   THEN [at EXCEPT ![w].pc = "tend", ![w].res = head.res, ![w].pub = TRUE, ![w].hc = "y"]
                   ELSE [at EXCEPT ![w].pc = AfterSave(at[w].hc), ![w].pub = TRUE]
          /\ UNCHANGED <<orchV, bud>>
    /\ UNCHANGED <<sw, tch, stoV, cmsV, gh>>

(* c3 and c4: the marker, then the sentinel is cleared. (A death between   *)
(* the two leaves a new marker beside the sentinel; the sentinel alone     *)
(* decides that the folder is not trusted, so that state is not kept       *)
(* apart from a death before c3.)                                          *)
Cl(w) ==
    /\ at[w].pc = "cl"
    /\ d' = [d EXCEPT ![w].mk = TRUE, ![w].mv = at[w].base, ![w].mc = d[w].c, ![w].sn = FALSE,
                      ![w].sk = NoKey, ![w].sf = FALSE]
    /\ at' = [at EXCEPT ![w].pc = AfterSave(at[w].hc)]
    /\ UNCHANGED <<orchV, wm, sw, tch, stoV, cmsV, bud, gh>>

(* The snapshot was not published (a stopped turn, a lost runtime, a       *)
(* superseded commit): the record of it is best effort.                    *)
Unp(w) ==
    /\ at[w].pc = "unp"
    /\ LET a == at[w]
           r == [ix |-> a.ix, key |-> KeyOf(a),
                 q |-> a.res \in {"loss", "stopped"} /\ FreshChain(a) /\ a.base = 0]
       IN \/ /\ IF Fault = "no-unpub-record"
                THEN UNCHANGED <<unp, rec, recp>>
                ELSE /\ unp' = unp \cup {a.id}
                     /\ rec' = r
                     /\ recp' = IF rec.key # r.key THEN rec ELSE recp
             /\ UNCHANGED bud
          \/ /\ Has("cms") /\ Spend("cms")
             /\ UNCHANGED <<unp, rec, recp>>
    /\ at' = [at EXCEPT ![w].pc = AfterSave(at[w].hc)]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cms, stop, cr, gh>>

(* T8, cms_turn_end: every open control of the turn index gets its outcome *)
(* and the active turn is cleared if it is this index. Never fenced by the *)
(* attempt. A turn with a "stopped" outcome ends as stopped. A cancelled   *)
(* attempt throws before it; a failed call fails the activity.             *)
TEnd(w) ==
    /\ at[w].pc = "tend"
    /\ LET a == at[w]
           openCtl == stop.s = "open" /\ stop.t = a.ix
           stop2 == IF openCtl
                    THEN [stop EXCEPT !.s = IF a.res = "stopped" \/ Failed(a.res) THEN "stopped" ELSE "late"]
                    ELSE stop
           endSt == IF Failed(a.res) THEN "error" ELSE "idle"
           clears == cms.act = a.ix
           writesSt == "end-state" \in Fix /\ cms.hi = a.ix /\ cms.st # endSt
           \* proposed: the turn end names its attempt, so that the writes of earlier attempts of the index are
           \* refused after an attempt that sent no turn start (a recovery)
           names == "fence-end" \in Fix /\ cms.hi = a.ix /\ w \notin OldB /\ cms.aid # a.id
           changes == clears \/ writesSt \/ names
           cms2 == IF changes
                   THEN [cms EXCEPT !.act = IF clears THEN 0 ELSE @, !.st = IF writesSt THEN endSt ELSE @,
                                    !.aid = IF names THEN a.id ELSE @,
                                    !.wa = IF clears \/ names THEN Wid(a.id) ELSE @,
                                    !.ws = IF writesSt THEN Wid(a.id) ELSE @, !.rv = Rv]
                   ELSE cms
           res2 == IF stop2.s = "stopped" /\ stop2.t = a.ix THEN "stopped" ELSE a.res
           \* proposed: a later attempt of this index started, so this end is refused
           late == "fence-end" \in Fix /\ cms.hi = a.ix /\ a.id < cms.aid
           \* ghosts: a stale attempt clears what a newer one wrote; or it closes a Stop of a prompt that is still
           \* current, and the Stop then does not stop the run: the holder runs the model and will not see it, or
           \* the Stop is closed as "too late" and the retry runs the turn without it
           flags == Flag("staleOverNewerRow", (clears /\ StaleOver(w, cms.wa)) \/ (writesSt /\ StaleOver(w, cms.ws)))
                    \cup Flag("staleStopClose",
                              openCtl /\ ~Holds(w) /\ oT = a.t /\ ~del
                              /\ (stop2.s = "late"
                                  \/ \E h \in W : Holds(h) /\ at[h].ix = a.ix /\ at[h].pc \in {"run", "corr"}))
                    \cup Flag("stopClosedByStale", openCtl /\ ~Holds(w))
       IN IF a.cut \/ late
          THEN /\ Thrown(w)
               /\ UNCHANGED <<cms, stop, bud, gh>>
          ELSE \/ /\ Has("cms") /\ Spend("cms")
                  /\ \E applied \in BOOLEAN :
                        /\ cms' = IF applied THEN cms2 ELSE cms
                        /\ stop' = IF applied THEN stop2 ELSE stop
                        /\ gh' = IF applied THEN gh \cup flags ELSE gh
                  /\ Thrown(w)
               \/ /\ cms' = cms2 /\ stop' = stop2
                  /\ gh' = gh \cup flags
                  /\ at' = [at EXCEPT ![w].pc = "ret", ![w].res = res2]
                  /\ UNCHANGED <<orchV, bud>>
    /\ UNCHANGED <<d, wm, sw, tch, stoV, unp, rec, recp, cr>>

(* The activity returns. Only the attempt that holds the lock is heard.    *)
(* Every result that is heard grows the iteration.                         *)
Ack(w) ==
    /\ at[w].pc = "ret"
    /\ at' = [at EXCEPT ![w] = Idle]
    \* ghost: the orchestration hears a reply while the store does not hold its turn (the snapshot was not published, or it was
    \* replaced or deleted since), and this attempt left no record of it. (The orchestration itself cannot tell
    \* "pub" from "unpub": the activity's result carries a version either way.)
    /\ gh' = gh \cup Flag("unsavedNoRecord", Holds(w) /\ at[w].res = "ok" /\ at[w].id \notin unp
                                             /\ (~at[w].pub \/ HC(head).n[at[w].t] = 0))
                \cup Flag("handoff", Holds(w) /\ at[w].res \in {"loss", "errc"} /\ oTry + 1 > MaxTry)
    /\ IF ~Holds(w)
       THEN UNCHANGED orchV
       ELSE CASE at[w].res = "ok" -> TurnOver(IF at[w].pub THEN "pub" ELSE "unpub", "none", TRUE)
              [] at[w].res = "stopped" -> TurnOver("stopped", "idle", TRUE)
              [] at[w].res = "err" -> FailedAttempt(TRUE)
              [] at[w].res = "fatal" ->
                    \* the session's state is missing for good: the orchestration records "failed" and ends itself
                    /\ oPend' = "failed" /\ hold' = 0
                    /\ UNCHANGED <<oDead, oFresh, oT, oG, oIx, oTry, nid, rep, del>>
              [] at[w].res \in {"loss", "errc"} ->
                    \* the connection-closed retry: a new key. It counts as an attempt, but past the limit the
                    \* lossy handoff starts the count again: with a store this path never gives up.
                    /\ oG' = oG + 1 /\ oIx' = oIx + 1 /\ hold' = 0
                    /\ oTry' = IF oTry + 1 > MaxTry THEN 0 ELSE oTry + 1
                    /\ UNCHANGED <<oDead, oFresh, oT, nid, oPend, rep, del>>
              [] OTHER ->
                    /\ hold' = 0
                    /\ UNCHANGED <<oDead, oFresh, oT, oG, oIx, oTry, nid, oPend, rep, del>>
    /\ UNCHANGED <<d, wm, sw, tch, stoV, cmsV, bud>>

-----------------------------------------------------------------------------
(* The orchestration's own CMS writes and the clients.                     *)

(* updateCmsState: "idle" after a stopped turn; "error" with every control *)
(* closed after the retries ran out; "failed" (a terminal state, which     *)
(* closes the controls) after a fatal result, and then the orchestration   *)
(* ends itself on purpose. It is a critical write of an activity that the  *)
(* orchestration does not catch: when it fails after its retries (applied  *)
(* or not), the orchestration fails, and nothing is dispatched any more.   *)
OrchCms ==
    /\ oPend # "none" /\ ~oDead
    /\ LET \* the writer mark: newer than every attempt so far
           newc == [cms EXCEPT !.st = oPend, !.act = 0, !.wa = Wid(nid), !.ws = Wid(nid), !.rv = Rv]
           news == IF oPend \in {"error", "failed"} /\ stop.s = "open" THEN [stop EXCEPT !.s = "stopped"] ELSE stop
       IN \/ /\ cms' = newc /\ stop' = news
             /\ oDead' = (oPend = "failed")
             /\ gh' = gh \cup Flag("fatal", oPend = "failed")
             /\ UNCHANGED bud
          \/ /\ Has("cms") /\ Spend("cms")
             /\ \E applied \in BOOLEAN : cms' = (IF applied THEN newc ELSE cms) /\ stop' = (IF applied THEN news ELSE stop)
             /\ oDead' = TRUE
             /\ gh' = gh \cup {"orchWriteFailed"}
    /\ oPend' = "none"
    /\ UNCHANGED <<oFresh, oT, oG, oIx, oTry, hold, nid, rep, del, wrkV, stoV, unp, rec, recp, cr>>

(* cms_turn_control_add: a Stop is accepted only for the turn index the    *)
(* row names as active; else it is refused (no_turn). Its prompt is the    *)
(* latest prompt that was dispatched when it was sent.                     *)
StopAdd ==
    /\ Has("stop") /\ Spend("stop") /\ stop.s = "none" /\ ~del
    /\ stop' = IF cms.act # 0 /\ cms.hi = cms.act THEN [s |-> "open", t |-> cms.act, p |-> IF oFresh THEN oT - 1 ELSE oT] ELSE stop
    /\ gh' = gh \cup Flag("stopBlockedByMidWait",
                          cms.act = 0 /\ "midTurnRowCleared" \in gh
                          /\ \E w \in W : Holds(w) /\ at[w].pc = "run")
    /\ UNCHANGED <<orchV, wrkV, stoV, cms, unp, rec, recp, cr>>

(* The session is deleted: nothing runs it again. With 0107 the delete     *)
(* closes the open controls and clears the active turn. (One step for the  *)
(* row's soft delete and the orchestration's cancellation.)                *)
Delete ==
    /\ Has("del") /\ Spend("del") /\ ~del /\ oT <= MaxTurn
    /\ del' = TRUE /\ hold' = 0 /\ oPend' = "none"
    /\ cms' = IF F175 THEN [cms EXCEPT !.act = 0, !.wa = Wid(nid), !.rv = Rv] ELSE cms
    /\ stop' = IF F175 /\ stop.s = "open" THEN [stop EXCEPT !.s = "stopped"] ELSE stop
    /\ sbx' = IF SbxKind = "dedicated"
              THEN [sbx EXCEPT !.mem = "revoked",
                               !.st = IF sbx.alloc = 0 THEN "deleted" ELSE "deleting",
                               !.cl = IF sbx.alloc # 0 /\ sbx.cl = "none" THEN "pending" ELSE sbx.cl]
              ELSE sbx
    /\ UNCHANGED <<oDead, oFresh, oT, oG, oIx, oTry, nid, rep, wrkV, stoV, unp, rec, recp, cr, gh>>

(* A client reads the session (getSession). It reads the row first ...     *)
ClientReadRow ==
    /\ Has("read") /\ Spend("read") /\ cr.ph = "none" /\ ~del /\ ~oDead
    /\ cms.st \in {"error", "failed"}
    /\ cr' = [ph |-> "row", to |-> "none", rv |-> cms.rv]
    /\ UNCHANGED <<orchV, wrkV, stoV, cms, stop, unp, rec, recp, gh>>

(* ... then, at any later time, the orchestration's status. When the row   *)
(* it read said "error" beside an orchestration that is running, it        *)
(* decides to repair the row. On main it writes the status it saw, or      *)
(* "running" when that status is an error too. With issue 466's change the *)
(* parked orchestration reports "error" after its retries ran out, and a   *)
(* status of "error" writes nothing.                                       *)
ClientReadStatus ==
    /\ cr.ph = "row"
    /\ LET gaveUp == oT > 1 /\ rep[oT - 1] = "gaveup" /\ oFresh
           between == oT <= MaxTurn /\ ~oFresh /\ hold = 0
           \* the status that the orchestration publishes at this moment
           seen == IF del \/ oDead THEN {"none"}                     \* not a running orchestration: no repair
                   ELSE IF hold # 0 THEN {"running"}                 \* an attempt is dispatched
                   ELSE IF oPend = "error" THEN {"error"}            \* gave up; its own write is not there yet
                   ELSE IF oPend = "idle" THEN {"running"}           \* a stopped turn; its own write is not there yet
                   ELSE IF oPend = "failed" THEN {"none"}            \* a fatal result: shown as failed, no repair
                   ELSE IF between /\ oTry = 0 /\ oG = 0 THEN {"running"}   \* a redelivery after a lost lock or a crash
                   ELSE IF between THEN {"error", "running"}         \* the retry's wait, or the retry is scheduled
                   ELSE IF gaveUp THEN (IF F466 THEN {"error"} ELSE {"idle"})
                   ELSE {"idle"}                                     \* parked after a prompt that ended
           To(x) == CASE x = "running" -> "running"
                      [] x = "error" -> IF F466 THEN "none" ELSE "running"
                      [] x = "idle" -> "idle"
                      [] OTHER -> "none"
       IN \E x \in seen :
             /\ cr' = IF To(x) = "none" THEN NoRead ELSE [ph |-> "dec", to |-> To(x), rv |-> cr.rv]
             \* ghost: issue 466 as filed: both reads came after the give-up's own write, and the status says idle
             /\ gh' = gh \cup Flag("idleReadAfterGiveUp", x = "idle" /\ gaveUp /\ cms.st = "error" /\ cms.rv = cr.rv)
    /\ UNCHANGED <<orchV, wrkV, stoV, cms, stop, unp, rec, recp, bud>>

(* ... and its write lands later still, with no condition: the state, no   *)
(* error, and (as every state other than running) no active turn. Proposed *)
(* ("read-cond"): the write applies only to the row version that the       *)
(* client read.                                                            *)
ClientWrite ==
    /\ cr.ph = "dec"
    /\ cr' = NoRead
    /\ cms' = IF "read-cond" \in Fix /\ cms.rv # cr.rv
              THEN cms
              ELSE [cms EXCEPT !.st = cr.to, !.act = IF cr.to = "idle" THEN 0 ELSE @,
                               !.wa = IF cr.to = "idle" /\ cms.act # 0 THEN 0 ELSE @,
                               !.ws = IF cms.st # cr.to THEN 0 ELSE @, !.rv = Rv]
    \* ghost: issue 466 as filed: that write resets the give-up's error to idle on the row that the client read
    /\ gh' = gh \cup Flag("errorToIdleAsFiled", "idleReadAfterGiveUp" \in gh /\ cr.to = "idle" /\ cms.st = "error"
                                                 /\ cms.rv = cr.rv)
    /\ UNCHANGED <<orchV, wrkV, stoV, stop, unp, rec, recp, bud>>

-----------------------------------------------------------------------------
(* The environment.                                                        *)

(* The activity lock is lost (its renewal did not get through): the item   *)
(* is delivered again, and the attempt goes on without knowing.            *)
LockLoss(w) ==
    /\ Has("lock") /\ Spend("lock") /\ Holds(w)
    /\ hold' = 0
    /\ UNCHANGED <<oDead, oFresh, oT, oG, oIx, oTry, nid, oPend, rep, del, wrkV, stoV, cmsV, gh>>

(* An attempt without the lock reads its cancellation (lockCut).           *)
ObserveCut(w) ==
    /\ at[w].pc # "idle" /\ ~Holds(w) /\ ~at[w].cut
    /\ at' = [at EXCEPT ![w].cut = TRUE]
    /\ UNCHANGED <<orchV, d, wm, sw, tch, stoV, cmsV, bud, gh>>

(* The worker process dies: its attempt, its warm session and its sweep    *)
(* are gone, and its lock lapses. A run in flight leaves junk in the       *)
(* folder; with DiskLoss the folder may be gone.                           *)
Crash(w) ==
    /\ Has("crash") /\ Spend("crash")
    /\ at[w].pc # "idle" \/ wm[w].st # "none" \/ sw[w] # "idle" \/ tch[w]
    /\ at' = [at EXCEPT ![w] = Idle]
    /\ hold' = IF Holds(w) THEN 0 ELSE hold
    /\ wm' = [wm EXCEPT ![w] = NoWarm]
    /\ sw' = [sw EXCEPT ![w] = "idle"]
    /\ tch' = [tch EXCEPT ![w] = FALSE]
    /\ \/ d' = [d EXCEPT ![w].c = IF at[w].pc \in {"run", "corr"} /\ d[w].ex THEN Junk(@) ELSE @]
       \/ /\ DiskLoss
          /\ d' = [d EXCEPT ![w] = NoDir]
    /\ sbx' = [sbx EXCEPT !.acq[w] = NoAcq]
    /\ UNCHANGED <<oDead, oFresh, oT, oG, oIx, oTry, nid, oPend, rep, del, stoV, cmsV, gh>>

(* The Copilot runtime child dies. A run in flight may leave junk in the   *)
(* folder.                                                                 *)
RtDie(w) ==
    /\ Has("rt") /\ Spend("rt") /\ wm[w].st = "live"
    /\ wm' = [wm EXCEPT ![w].st = "dead"]
    /\ d' = [d EXCEPT ![w].c = IF at[w].pc \in {"run", "corr"} THEN Junk(@) ELSE @]
    /\ UNCHANGED <<orchV, at, sw, tch, stoV, cmsV, gh>>

(* The eviction sweep on a worker with no attempt (it takes the session    *)
(* lock). It drops the warm handle. A folder with a marker is deleted. For *)
(* one without, it probes: a versioned head means delete; a failed probe   *)
(* is skipped (F317c) or read as "not versioned"; then a dirty folder is   *)
(* deleted (F376), and a clean one goes to the legacy dehydrate.           *)
Sweep(w) ==
    /\ Has("sweep") /\ at[w].pc = "idle" /\ sw[w] = "idle" /\ tch[w]
    /\ d[w].ex \/ wm[w].st # "none"
    /\ wm' = [wm EXCEPT ![w] = NoWarm]
    /\ LET dd == d[w]
           gone == /\ d' = [d EXCEPT ![w] = NoDir]
                   /\ tch' = [tch EXCEPT ![w] = FALSE]
                   /\ UNCHANGED sw
           \* blind: the sweep's probe failed while a versioned head was stored
           legacy(blind) == IF dd.sn /\ F376
                            THEN gone
                            ELSE /\ sw' = [sw EXCEPT ![w] = IF blind THEN "lpx" ELSE "lp"]
                                 /\ UNCHANGED <<d, tch>>
       IN IF ~dd.ex \/ dd.mk
          THEN gone /\ Spend("sweep")
          ELSE \/ /\ head.k = "ver"
                  /\ gone /\ Spend("sweep")
               \/ /\ head.k # "ver"
                  /\ legacy(FALSE) /\ Spend("sweep")
               \/ /\ bud["store"] > 0             \* the probe fails with an error
                  /\ bud' = [bud EXCEPT !["store"] = @ - 1, !["sweep"] = @ - 1]
                  /\ IF F317c THEN UNCHANGED <<d, sw, tch>> ELSE legacy(head.k = "ver")
               \/ /\ ~F317b /\ bud["store"] > 0   \* the probe fails with a 404 that reads as "absent"
                  /\ bud' = [bud EXCEPT !["store"] = @ - 1, !["sweep"] = @ - 1]
                  /\ legacy(head.k = "ver")
    /\ UNCHANGED <<orchV, at, stoV, cmsV, gh>>

(* The legacy upload's own probe (checkpoint and dehydrate in the store):  *)
(* over a versioned head only the folder is released. A failed probe stops *)
(* the upload (F317a) or lets it go on; before F317b it may read as        *)
(* "absent".                                                               *)
SweepProbe(w) ==
    /\ sw[w] \in {"lp", "lpx"}
    /\ LET blind == IF sw[w] = "lpx" /\ head.k = "ver" THEN "upx" ELSE "up"
       IN \/ /\ head.k = "ver" /\ Fault # "no-store-fence"
             /\ d' = [d EXCEPT ![w] = NoDir]
             /\ sw' = [sw EXCEPT ![w] = "idle"]
             /\ tch' = [tch EXCEPT ![w] = FALSE]
             /\ UNCHANGED bud
          \/ /\ head.k # "ver" \/ Fault = "no-store-fence"
             /\ sw' = [sw EXCEPT ![w] = IF "cond-upload" \notin Fix \/ head.k = "ver" THEN "up"
                                       ELSE IF head.k = "none" THEN "upn" ELSE "upl"]
             /\ UNCHANGED <<d, tch, bud>>
          \/ /\ Has("store") /\ Spend("store")        \* the probe fails with an error
             /\ sw' = [sw EXCEPT ![w] = IF F317a THEN "idle" ELSE blind]
             /\ UNCHANGED <<d, tch>>
          \/ /\ ~F317b /\ Has("store") /\ Spend("store")   \* a 404 that reads as "absent"
             /\ sw' = [sw EXCEPT ![w] = blind]
             /\ UNCHANGED <<d, tch>>
    /\ UNCHANGED <<orchV, at, wm, stoV, cmsV, gh>>

(* The legacy upload: an unconditional write of the folder as an           *)
(* old-format head; then the folder is removed. The write may land with    *)
(* its reply lost: the folder then stays. With the proposed conditional    *)
(* upload, a head that changed since the probe refuses the write, and the  *)
(* folder stays.                                                           *)
SweepUpload(w) ==
    /\ sw[w] \in {"up", "upx", "upn", "upl"}
    /\ sw' = [sw EXCEPT ![w] = "idle"]
    /\ LET lands == sw[w] \in {"up", "upx"} \/ (sw[w] = "upn" /\ head.k = "none")
                    \/ (sw[w] = "upl" /\ head.k = "legacy")
           nh == [k |-> "legacy", v |-> 0, key |-> NoKey, c |-> d[w].c, res |-> "none", w |-> 0]
           \* ghost: issue 317 as filed: both probes failed against a versioned head, and the upload replaces it
           blind == Flag("blind317", sw[w] = "upx" /\ head.k = "ver")
       IN IF lands
          THEN \/ /\ SetHead(nh)
                  /\ d' = [d EXCEPT ![w] = NoDir]
                  /\ tch' = [tch EXCEPT ![w] = FALSE]
                  /\ gh' = gh \cup blind
                  /\ UNCHANGED bud
               \/ /\ Has("lost") /\ Spend("lost")
                  /\ SetHead(nh)
                  /\ gh' = gh \cup blind
                  /\ UNCHANGED <<d, tch>>
          ELSE UNCHANGED <<stoV, d, tch, bud, gh>>
    /\ UNCHANGED <<orchV, at, wm, cmsV>>

-----------------------------------------------------------------------------
(* ToolsSandbox dedicated-session lifecycle (Promise A, migration 0115).   *)

MaxSbxEp == 2

BeginSandboxAcquire(w) ==
    /\ SbxKind = "dedicated"
    /\ at[w].pc = "run" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ sbx.acq[w].ph = "idle" /\ sbx.ep < MaxSbxEp
    /\ ~del /\ sbx.mem = "active" /\ sbx.st \in {"stopped", "starting", "running"}
    /\ LET nep == sbx.ep + 1
           nst == IF sbx.st = "stopped" THEN "starting" ELSE sbx.st
           nsbx == [sbx EXCEPT !.alloc = 1, !.st = nst, !.ep = nep,
                               !.acq[w] = [ph |-> "req", ep |-> nep]]
       IN \/ /\ sbx' = nsbx
             /\ UNCHANGED <<orchV, wrkV, bud>>
          \/ /\ Has("cms") /\ Spend("cms")
             /\ \E applied \in BOOLEAN :
                   sbx' = IF applied THEN [nsbx EXCEPT !.acq[w] = NoAcq] ELSE sbx
             /\ Thrown(w)
             /\ UNCHANGED <<d, wm, sw, tch>>
    /\ UNCHANGED <<stoV, cmsV, gh>>

ProviderAcquire(w) ==
    /\ SbxKind = "dedicated"
    /\ sbx.acq[w].ph = "req"
    /\ IF sbx.prov = "closed"
       THEN sbx' = [sbx EXCEPT !.acq[w].ph = "err"]
       ELSE \/ /\ sbx.prov = "unseen"
               /\ sbx' = [sbx EXCEPT !.prov = "creating"]
            \/ /\ sbx.prov \in {"unseen", "creating", "live"}
               /\ sbx' = [sbx EXCEPT !.prov = "live", !.acq[w].ph = "ok"]
            \/ /\ sbx' = [sbx EXCEPT !.acq[w].ph = "err"]
    /\ UNCHANGED <<orchV, wrkV, stoV, cmsV, bud, gh>>

ProviderFinishCreating ==
    /\ SbxKind = "dedicated"
    /\ sbx.prov = "creating"
    /\ \/ sbx' = [sbx EXCEPT !.prov = "live"]
       \/ sbx' = [sbx EXCEPT !.prov = "unseen"]
    /\ UNCHANGED <<orchV, wrkV, stoV, cmsV, bud, gh>>

CompleteSandboxAcquire(w) ==
    /\ SbxKind = "dedicated"
    /\ sbx.acq[w].ph \in {"ok", "err"}
    /\ IF sbx.acq[w].ph = "err"
       THEN /\ sbx' = [sbx EXCEPT !.acq[w] = NoAcq]
            /\ UNCHANGED <<orchV, wrkV, bud, gh>>
       ELSE LET valid == ~del /\ sbx.mem = "active" /\ sbx.st \in {"starting", "running"}
                         /\ sbx.alloc = 1 /\ sbx.ep = sbx.acq[w].ep
                accept == valid \/ Fault = "sbx-unfenced-acquire-reply"
            IN \/ /\ sbx' = IF accept
                            THEN [sbx EXCEPT !.st = "running", !.acq[w].ph = "ready"]
                            ELSE [sbx EXCEPT !.acq[w] = NoAcq]
                  /\ gh' = gh \cup Flag("sbxLateReplyRejected", ~valid /\ Fault # "sbx-unfenced-acquire-reply")
                              \cup Flag("sbxLateReplyAccepted", ~valid /\ accept)
                  /\ UNCHANGED <<orchV, wrkV, bud>>
               \/ /\ Has("cms") /\ Spend("cms")
                  /\ sbx' = [sbx EXCEPT !.acq[w] = NoAcq]
                  /\ Thrown(w)
                  /\ UNCHANGED <<d, wm, sw, tch, gh>>
    /\ UNCHANGED <<stoV, cmsV>>

ManagedToolDispatch(w) ==
    /\ SbxKind = "dedicated"
    /\ at[w].pc = "run" /\ wm[w].st = "live" /\ ~at[w].cut
    /\ sbx.acq[w].ph = "ready"
    /\ ((~del /\ sbx.mem = "active" /\ sbx.st = "running" /\ sbx.ep = sbx.acq[w].ep)
        \/ Fault = "sbx-tool-after-delete")
    /\ sbx' = [sbx EXCEPT !.acq[w].ph = "done"]
    /\ gh' = gh \cup Flag("sbxToolRanAfterDelete", del)
    /\ UNCHANGED <<orchV, wrkV, stoV, cmsV, bud>>

DispatchSandboxCleanup ==
    /\ SbxKind = "dedicated"
    /\ sbx.cl = "pending" /\ sbx.rel = "idle"
    /\ sbx' = [sbx EXCEPT !.cl = "in_progress", !.rel = "req"]
    /\ UNCHANGED <<orchV, wrkV, stoV, cmsV, bud, gh>>

ProviderReleaseSandbox ==
    /\ SbxKind = "dedicated"
    /\ sbx.rel = "req"
    /\ IF Fault = "sbx-unconfirmed-complete" /\ sbx.prov \in {"unseen", "creating"}
       THEN /\ sbx' = [sbx EXCEPT !.rel = "confirmed"]
            /\ UNCHANGED gh
       ELSE IF sbx.prov = "creating"
       THEN /\ sbx' = [sbx EXCEPT !.rel = "unconfirmed"]
            /\ UNCHANGED gh
       ELSE \/ /\ sbx' = [sbx EXCEPT !.prov = "closed", !.rel = "confirmed"]
               /\ UNCHANGED gh
            \/ /\ "sbxReleaseRetried" \notin gh
               /\ sbx' = [sbx EXCEPT !.prov = "closed", !.rel = "unconfirmed"]
               /\ UNCHANGED gh
    /\ UNCHANGED <<orchV, wrkV, stoV, cmsV, bud>>

ConfirmSandboxCleanup ==
    /\ SbxKind = "dedicated"
    /\ sbx.rel \in {"confirmed", "unconfirmed"}
    /\ IF sbx.rel = "confirmed"
       THEN /\ sbx' = [sbx EXCEPT !.cl = "completed",
                        !.st = IF sbx.st = "deleting" THEN "deleted" ELSE sbx.st,
                        !.rel = "idle"]
            /\ UNCHANGED gh
       ELSE /\ sbx' = [sbx EXCEPT !.cl = "pending", !.rel = "idle"]
            /\ gh' = gh \cup {"sbxReleaseRetried"}
    /\ UNCHANGED <<orchV, wrkV, stoV, cmsV, bud>>

SbxCleanupStep ==
    \/ DispatchSandboxCleanup \/ ProviderReleaseSandbox \/ ConfirmSandboxCleanup
    \/ ProviderFinishCreating

-----------------------------------------------------------------------------
(* Nothing runs any more, and nothing will.                                *)
Quiescent ==
    /\ oT > MaxTurn \/ del \/ oDead
    /\ hold = 0 /\ oPend = "none" /\ cr.ph = "none"
    /\ \A w \in W : at[w].pc = "idle" /\ sw[w] = "idle"
    /\ sbx.cl \notin {"pending", "in_progress"} /\ sbx.rel = "idle" /\ sbx.prov # "creating"

Done == Quiescent /\ UNCHANGED vars

StepCore(w) ==
           \/ Take(w) \/ Probe(w) \/ ProofRead(w) \/ Hyd(w) \/ Rec(w) \/ Open(w) \/ OpenFail(w) \/ Recov(w)
           \/ Lossy(w) \/ LossyFail(w) \/ FailWrite(w)
           \/ CmsRun(w) \/ TStart(w)
           \/ RunMidWait(w) \/ RunOk(w) \/ RunErr(w) \/ RunStop(w) \/ RunCut(w) \/ RunDead(w)
           \/ CorrErrEvent(w) \/ CorrNoText(w)
           \/ RunToCorr(w) \/ CorrOk(w) \/ CorrErr(w) \/ CorrStop(w) \/ CorrCut(w) \/ CorrDead(w)
           \/ CutBeforeSave(w) \/ Wb(w) \/ Cas(w) \/ Adopt(w) \/ Cl(w) \/ Unp(w) \/ TEnd(w) \/ Ack(w)
           \/ SweepProbe(w) \/ SweepUpload(w)
Step(w) == \/ (StepCore(w) /\ UNCHANGED sbx)
           \/ BeginSandboxAcquire(w) \/ ProviderAcquire(w) \/ CompleteSandboxAcquire(w) \/ ManagedToolDispatch(w)
Env(w) == \/ ((LockLoss(w) \/ ObserveCut(w) \/ RtDie(w) \/ Sweep(w)) /\ UNCHANGED sbx)
          \/ Crash(w) \/ RestoreCrash(w)

Next == \/ \E w \in W : Step(w) \/ Env(w)
        \/ ((OrchCms \/ StopAdd \/ ClientReadRow \/ ClientReadStatus \/ ClientWrite) /\ UNCHANGED sbx)
        \/ Delete \/ SbxCleanupStep
        \/ Done

Spec == Init /\ [][Next]_vars
(* Fairness on the code's own steps; the environment is never forced.      *)
LiveSpec == Spec /\ \A w \in W : WF_vars(Step(w)) /\ WF_vars(OrchCms /\ UNCHANGED sbx)
                 /\ WF_vars(ClientReadStatus /\ UNCHANGED sbx) /\ WF_vars(ClientWrite /\ UNCHANGED sbx)
                 /\ WF_vars(SbxCleanupStep)

-----------------------------------------------------------------------------
MaxV == 9
MaxId == 12
MaxG == 6
MaxIx == 12
MaxRv == 60
Keys == (0..MaxTurn) \X (0..MaxG)
Heads == [k : {"none", "legacy", "ver"}, v : 0..MaxV, key : Keys, c : Contents,
          res : {"none", "ok", "err", "errc", "stopped", "fatal"}, w : 0..MaxId]
GhostFlags == {"warmStale", "deadReuse", "tornReuse", "staleOverNewerRow", "staleOverNewerHead", "staleStopClose",
               "staleCommit", "fencedWb", "unsavedNoRecord", "blind317", "openFail", "handoff", "handoffThrown",
               "strayStop", "orchWriteFailed", "fatal", "staleLossyDelete", "stopClosedByStale", "ranPastStop",
               "recovAdopt", "staleErrorText", "idleReadAfterGiveUp", "errorToIdleAsFiled", "guardThrew",
               "guardTry1", "guardTry2", "guardTry3", "midTurnRowCleared", "stopBlockedByMidWait",
               "sbxLateReplyRejected", "sbxLateReplyAccepted", "sbxToolRanAfterDelete", "sbxReleaseRetried"}
TypeOK ==
    /\ oT \in 1..(MaxTurn + 1) /\ oG \in 0..MaxG /\ oIx \in 1..MaxIx /\ oTry \in 0..MaxTry
    /\ hold \in 0..MaxId /\ nid \in 1..(MaxId + 1)
    /\ oFresh \in BOOLEAN /\ oDead \in BOOLEAN /\ oPend \in {"none", "idle", "error", "failed"}
    /\ rep \in [Turns -> {"none", "pub", "unpub", "stopped", "gaveup"}] /\ del \in BOOLEAN
    /\ \A w \in W :
        /\ at[w].pc \in {"idle", "probe", "proof", "hyd", "rec", "open", "recov", "lossy", "failw", "cmsrun",
                         "tstart", "run", "corr", "wb", "cas", "adopt", "cl", "unp", "tend", "ret"}
        /\ at[w].t \in 0..MaxTurn /\ at[w].g \in 0..MaxG /\ at[w].ix \in 0..MaxIx /\ at[w].id \in 0..MaxId
        /\ at[w].base \in 0..MaxV
        /\ at[w].res \in {"none", "ok", "err", "errc", "loss", "stopped", "cancelled", "fatal"}
        /\ at[w].cut \in BOOLEAN /\ at[w].hc \in {"y", "n", "u"} /\ at[w].pub \in BOOLEAN /\ at[w].ce \in BOOLEAN /\ at[w].cc \in BOOLEAN
        /\ at[w].fr \in {"no", "first", "design", "lossy", "mlossy", "replayed"}
        /\ d[w].ex \in BOOLEAN /\ d[w].c \in Contents /\ d[w].mk \in BOOLEAN /\ d[w].mv \in 0..MaxV
        /\ d[w].mc \in Contents /\ d[w].sn \in BOOLEAN /\ d[w].sk \in Keys /\ d[w].sf \in BOOLEAN
        /\ wm[w].st \in {"none", "live", "dead"} /\ wm[w].c \in Contents
        /\ sw[w] \in {"idle", "lp", "lpx", "up", "upx", "upn", "upl"} /\ tch[w] \in BOOLEAN
    /\ head \in Heads /\ prev \in Heads
    /\ cms.st \in {"idle", "running", "waiting", "error", "failed"} /\ cms.act \in 0..MaxIx /\ cms.hi \in 0..MaxIx
    /\ cms.aid \in 0..MaxId /\ cms.wa \in 0..(MaxId + 1) /\ cms.ws \in 0..(MaxId + 1) /\ cms.rv \in 0..MaxRv
    /\ stop.s \in {"none", "open", "stopped", "late"} /\ stop.t \in 0..MaxIx /\ stop.p \in 0..MaxTurn
    /\ unp \subseteq 1..MaxId
    /\ \A r \in {rec, recp} : r.ix \in 0..MaxIx /\ r.key \in Keys /\ r.q \in BOOLEAN
    /\ cr.ph \in {"none", "row", "dec"} /\ cr.to \in {"none", "idle", "running"} /\ cr.rv \in 0..MaxRv
    /\ DOMAIN bud = {"store", "lost", "stale", "cms", "lock", "crash", "rt", "res", "sweep", "stop", "err", "del",
                     "read"}
    /\ \A k \in DOMAIN bud : bud[k] \in 0..3
    /\ gh \subseteq GhostFlags
    /\ sbx.st \in {"none", "stopped", "starting", "running", "deleting", "deleted"}
    /\ sbx.mem \in {"none", "active", "revoked"}
    /\ sbx.alloc \in 0..1 /\ sbx.ep \in 0..MaxId
    /\ sbx.cl \in {"none", "pending", "in_progress", "completed"}
    /\ sbx.prov \in {"unseen", "creating", "live", "closed"}
    /\ \A w \in W : sbx.acq[w].ph \in {"idle", "req", "ok", "err", "ready", "done"} /\ sbx.acq[w].ep \in 0..MaxId
    /\ sbx.rel \in {"idle", "req", "confirmed", "unconfirmed"}

-----------------------------------------------------------------------------
(* The promises (promises.md).                                             *)

(* P1. A turn reported as saved stays in the stored conversation, and so   *)
(* does the conversation that was saved before the first modelled prompt   *)
(* ...                                                                     *)
Inv_SavedTurnKept ==
    /\ \A t \in Turns : rep[t] = "pub" => HC(head).n[t] >= 1
    /\ Head0 # "none" => HC(head).b
(* ... no turn is in it twice ...                                          *)
Inv_TurnOnce == \A t \in Turns : HC(head).n[t] <= 1
(* ... no run of a turn starts on a conversation that holds that turn ...  *)
Inv_TurnNotRunOnItself ==
    \A w \in W : at[w].pc = "run" /\ wm[w].st = "live" => wm[w].c.n[at[w].t] = 0
(* ... and a later turn runs on a conversation that holds every earlier    *)
(* turn that was reported as saved.                                        *)
Inv_RunSeesSavedTurns ==
    \A w \in W : at[w].pc = "run" /\ wm[w].st = "live" =>
        /\ \A t \in Turns : (t < at[w].t /\ rep[t] = "pub") => wm[w].c.n[t] >= 1
        /\ Head0 # "none" => wm[w].c.b

(* P2. No write replaces the head by a conversation that holds fewer       *)
(* completed turns (a delete is the reset of a first turn or of the lossy  *)
(* replay: whether it loses a turn that was reported as saved is P1) ...   *)
Prop_HeadKeepsTurns ==
    [][head'.k # "none" => /\ \A t \in Turns : HC(head').n[t] >= HC(head).n[t]
                           /\ HC(head).b => HC(head').b]_head
(* ... a commit over a versioned head has a higher version ...             *)
Prop_VersionGrows == [][head.k = "ver" /\ head'.k = "ver" => head'.v > head.v]_head
(* ... and an old-format upload never replaces a versioned head.           *)
Prop_NoLegacyOverVersioned == [][head.k = "ver" => head'.k # "legacy"]_head

(* P3. The store never holds junk ...                                      *)
Inv_StoreClean == ~HC(head).j
(* ... a model run starts only on junk-free content ...                    *)
Inv_RunStartsClean == \A w \in W : at[w].pc = "run" /\ wm[w].st = "live" => ~wm[w].c.j
(* ... and a warm handle whose runtime died is never used for a turn.      *)
Inv_NoDeadWarmReuse == "deadReuse" \notin gh

(* P4. While the attempt that holds the lock runs the model, the row names *)
(* its turn index as active ...                                            *)
Inv_CmsShowsRunningTurn == \A w \in W : Holds(w) /\ at[w].pc \in {"run", "corr"} => cms.act = at[w].ix
(* ... a Stop stops only the prompt that was current when it was sent ...  *)
Inv_StopHitsItsPrompt == "strayStop" \notin gh
(* ... and when nothing runs any more, the row shows no running turn.      *)
(* (A failed orchestration is left out: a client's read shows it as failed  *)
(* from the orchestration's own status and repairs the row. Finding F12.)  *)
Inv_CmsQuietAtEnd == Quiescent /\ ~del /\ ~oDead => (cms.act = 0 /\ cms.st # "running")

(* P5. A stale attempt never changes what a newer attempt (or, later, the  *)
(* orchestration) last wrote to the row ...                                *)
Inv_StaleLeavesNewerRow == "staleOverNewerRow" \notin gh
(* ... nor replaces or deletes a head that a newer attempt wrote ...       *)
Inv_StaleLeavesNewerHead == "staleOverNewerHead" \notin gh
(* ... a turn reported stopped has no completed run in the stored          *)
(* conversation (the record of an error is not counted) ...                *)
Inv_StoppedTurnNotSaved == \A t \in Turns : rep[t] = "stopped" => HC(head).n[t] = 0
(* ... and a stale attempt never closes a Stop of the current prompt as    *)
(* "too late", nor while the attempt that holds the turn runs the model.   *)
(* (Path_NoHolderRunsPastStop shows a holder that then completes its run.) *)
Inv_NoStaleStopClose == "staleStopClose" \notin gh

(* P6. At its probe, a turn takes the warm path only on exactly what the   *)
(* store holds: the same conversation and, for a versioned head, the same  *)
(* version. (The store can move after the probe; this check does not look  *)
(* at the run's start.) ...                                                *)
Inv_WarmOnlyOnHead == "warmStale" \notin gh
(* ... and the warm session's memory is what its folder holds.             *)
Inv_MemoryIsDir == \A w \in W : at[w].pc \in {"run", "corr"} /\ wm[w].st = "live" => wm[w].c = d[w].c

(* P7. A reply that the orchestration hears from its activity while the    *)
(* store does not hold its turn has a record written by its own attempt.   *)
(* (The check is at the activity's result, not later at the user's         *)
(* screen.)                                                                *)
Inv_UnsavedReplyRecorded == "unsavedNoRecord" \notin gh

(* P8. A deleted session leaves no open control ...                        *)
Inv_DeleteClosesControls == del => stop.s # "open"
(* ... and its row names no active turn when nothing runs any more.        *)
Inv_DeletedRowQuiet == Quiescent /\ del => cms.act = 0
(* ToolsSandbox Promise A: once deleted, the lifetime never accepts a late *)
(* acquire reply or runs a managed tool, null sessions enqueue no cleanup, *)
(* and dedicated cleanup completes only after permanent provider closure.  *)
Inv_DeletedLifetimeNeverRunsAgain ==
    /\ "sbxToolRanAfterDelete" \notin gh
    /\ "sbxLateReplyAccepted" \notin gh
    /\ (del /\ SbxKind = "dedicated") => (sbx.mem = "revoked" /\ sbx.st \in {"deleting", "deleted"})
Inv_DeletedDedicatedCleanupTracksAllocation ==
    /\ SbxKind = "null" => (sbx.alloc = 0 /\ sbx.cl = "none" /\ sbx.st = "none")
    /\ (del /\ SbxKind = "dedicated" /\ sbx.alloc # 0) => sbx.cl \in {"pending", "in_progress", "completed"}
    /\ sbx.cl = "completed" => (sbx.prov = "closed" /\ sbx.st = "deleted")

(* P9. A prompt that failed for good stays shown as failed until the next  *)
(* prompt is taken.                                                        *)
Inv_FailureStaysVisible ==
    \A t \in Turns : (rep[t] = "gaveup" /\ oT = t + 1 /\ oFresh /\ oPend = "none" /\ ~del /\ ~oDead)
                         => cms.st = "error"

(* Progress, with the environment's budgets spent: every prompt ends, or   *)
(* the session is failed on purpose (the lossy replay could not recreate   *)
(* it) ...                                                                 *)
Prop_TurnsEnd == <>(oT > MaxTurn \/ del \/ "fatal" \in gh)
(* ... and the orchestration never fails on its own CMS write (this is the *)
(* same loss of progress as a safety check, which also sees the last       *)
(* prompt).                                                                *)
Inv_OrchWriteLands == "orchWriteFailed" \notin gh

(* Known bugs as filed: each is expected to be violated on its old code.   *)
(* Issue 317: the sweep's probe and the upload's probe both fail against a *)
(* versioned head, and the legacy upload replaces it.                      *)
Inv_NoBlindOverwrite == "blind317" \notin gh
(* Issue 329: a torn turn was committed, and its dead handle is used for   *)
(* the retry.                                                              *)
Inv_NoTornThenReuse == "tornReuse" \notin gh

(* Path checks. Each is a promise check narrowed to one path, so that a    *)
(* counterexample takes the path that its finding names. Each is expected  *)
(* to be violated.                                                         *)
(* P5, the lossy replay of an attempt without the lock deletes a head that *)
(* a newer attempt wrote.                                                  *)
Path_NoStaleLossyDelete == "staleLossyDelete" \notin gh
(* P1, a turn is in the head twice, and the second copy was committed      *)
(* under a key that the lossy handoff made after thrown losses only: no    *)
(* result of the prompt was heard (the turn index is the first one) and no *)
(* setup failed.                                                           *)
Path_NoThrownHandoffDuplicate ==
    ~(/\ oT = 1 /\ oG > 0 /\ oIx = (IF Head0 = "none" THEN 1 ELSE 2) /\ "handoffThrown" \in gh
      /\ "openFail" \notin gh
      /\ head.k = "ver" /\ head.key = <<oT, oG>> /\ HC(head).n[oT] > 1)
(* P5, the attempt that holds the lock completes the run of a prompt after *)
(* an attempt without the lock closed the Stop that was accepted for it.   *)
Path_NoHolderRunsPastStop == "ranPastStop" \notin gh
(* P5, the failed writeback of an attempt without the lock replaces the    *)
(* error text of a newer writer (the orchestration's give-up) while the    *)
(* state stays "error".                                                    *)
Path_NoStaleErrorText == "staleErrorText" \notin gh
(* P9, issue 466 as filed: after the give-up a client reads the row        *)
(* ("error") and the parked orchestration's status ("idle"), and its write *)
(* resets the error to idle.                                               *)
Path_NoErrorResetToIdle == "errorToIdleAsFiled" \notin gh
(* P2, the lossy replay's failed creation commits its fatal error over a   *)
(* snapshot that its reset could not delete.                               *)
Prop_Path_NoFatalOverSnapshot ==
    [][~(head.k = "ver" /\ HC(head).b /\ head'.k = "ver" /\ head'.res = "fatal" /\ ~HC(head').b)]_head

(* Witnesses: each is expected to be violated (its scenario is reachable). *)
(* An attempt without the lock commits a snapshot.                         *)
W_NoStaleCommit == "staleCommit" \notin gh
(* A retry adopts the result that an earlier attempt of its turn saved.    *)
W_NoAdoption == \A w \in W : ~(at[w].pc = "tend" /\ at[w].pub /\ at[w].res = "ok" /\ wm[w].st = "none" /\ Holds(w))
(* Every turn ran warm on worker a; worker b never served the session.     *)
W_NoWarmTurn == ~(oT > MaxTurn /\ (\A t \in Turns : rep[t] = "pub") /\ wm["a"].st = "live" /\ ~d["b"].ex /\ ~tch["b"])
(* A legacy upload lands.                                                  *)
W_NoLegacyHead == ~(head.k = "legacy" /\ Head0 # "legacy")
(* The orchestration gives up on a prompt; a turn ends stopped; a reply is *)
(* delivered whose snapshot was not published.                             *)
W_NoGiveUp == \A t \in Turns : rep[t] # "gaveup"
W_NoStoppedTurn == \A t \in Turns : rep[t] # "stopped"
W_NoUnpublishedReply == \A t \in Turns : rep[t] # "unpub"
(* The 0109 fence refuses a writeback because of its attempt id.            *)
W_NoFencedWriteback == "fencedWb" \notin gh
(* A turn runs after a lossy replay; a later turn creates a fresh session  *)
(* by design.                                                              *)
W_NoLossyReplay == \A w \in W : ~(at[w].pc = "run" /\ at[w].fr = "replayed")
W_NoFreshByDesign == \A w \in W : ~(at[w].pc = "run" /\ at[w].fr = "design")
Inv_CorrNeverSwallowsErr == \A w \in W : at[w].ce => at[w].res # "ok"
W_NoCorr629 == ~(\E w \in W : at[w].cc /\ at[w].pc \in {"cl", "unp", "tend", "ret"} /\ at[w].res = "ok" /\ HC(head).n[at[w].t] > 0)
(* The session's setup fails between its folder and its sentinel; the      *)
(* lossy handoff starts the retry count again (after any failed attempts;  *)
(* after thrown lost runtimes only; at a returned loss with no failed      *)
(* setup); the lossy replay cannot recreate the session; the orchestration *)
(* fails on its own CMS write.                                             *)
W_NoOpenFail == "openFail" \notin gh
W_NoHandoff == "handoff" \notin gh
W_NoThrownHandoff == ~("handoffThrown" \in gh /\ "openFail" \notin gh)
W_NoReturnedHandoff == ~("handoff" \in gh /\ "handoffThrown" \notin gh /\ "openFail" \notin gh)
W_NoFatal == "fatal" \notin gh
W_NoOrchFailure == "orchWriteFailed" \notin gh
(* With the proposed key check, a store recovery finds this turn's own     *)
(* commit and returns its saved result without a second open.              *)
W_NoRecoveryAdoption == "recovAdopt" \notin gh
(* The lossy replay's failed creation leaves a folder, and the activity's  *)
(* common end commits the fatal error as a snapshot.                       *)
W_NoFatalCommit == ~(head.k = "ver" /\ head.res = "fatal")
W_NoGuardThrow == "guardThrew" \notin gh
W_NoGuardGiveUp == ~(rep[1] = "gaveup" /\ {"guardTry1", "guardTry2", "guardTry3"} \subseteq gh
                     /\ head.k = "ver" /\ head.v = 1 /\ head.c = Base)
W_NoSbxDeleteDuringAcquire ==
    ~("sbxLateReplyRejected" \in gh /\ "sbxReleaseRetried" \in gh
      /\ sbx.cl = "completed" /\ sbx.prov = "closed")
(* Issue 467 (old code ~F467): a Stop arrives while the turn is running,   *)
(* after the premature mid-turn wait write cleared cms.act, and is refused.*)
W_NoMidWaitStopBlocked == "stopBlockedByMidWait" \notin gh
=============================================================================
