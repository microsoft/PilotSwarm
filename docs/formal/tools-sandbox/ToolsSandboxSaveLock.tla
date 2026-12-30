------------------------ MODULE ToolsSandboxSaveLock ------------------------
(* The lock of a write that runs outside every pod: a file save of the portal
   or an artifact that a Worker writes into the folder. No sandbox can say how
   it ended, so its lock has an age: it is good for 45 seconds from the moment
   it was given or last asked for. A lock that is over never comes back.
   The write makes a temp file, asks for its own lock, and renames the temp
   file over the target. A child process does the file work of the portal, so
   it can still rename when the portal is gone.
   A delete or a new folder has no temp file: it changes the folder directly,
   after the same look. For it, "renames" means its whole change.
   A folder can have no lock, and an agent never asks for one ("no-lock"): only the comparison protects the file there.
   One such write, another writer that wants the same folder, and a session
   that can leave the sandbox while its save runs.
   The rename itself, with its replies and links, is ToolsSandboxWriterCommitWindows. *)
CONSTANTS
    Without,   (* the rules that are taken away in this case *)
    World      (* what can go wrong *)
AllRules == {
    "same-file",            (* a file that somebody changed since the request began stays *)
    "compare-last",         (* the write compares the file after the answer about its lock, right before the rename *)
    "note-first",           (* a save of a person tells the agent before the change: after it, the process can be gone *)
    "look-before-rename",   (* the rename needs the lock, asked for right before it *)
    "direct-looks-too",     (* a delete or a new folder needs the same look before it changes anything *)
    "look-renews",          (* that look makes the lock young again, in one step *)
    "over-stays-over",      (* the look does not find a lock that is over, also when nobody took it *)
    "late-answer-is-no",    (* an answer that came late does not count *)
    "young-lock-holds",     (* nobody takes a young lock *)
    "old-lock-is-free",     (* an old lock is no conflict *)
    "limit-outlasts-write", (* a lock gets old only when a file operation that began with it must be over *)
    "renewed-while-it-runs", (* the process renews the lock until its file operation has ended, also when that hangs *)
    "lock-until-write-ends" (* the time limit of the save answers the person and keeps the lock *)
    }
ASSUME Without \subseteq AllRules /\ World \subseteq {"crash", "freeze", "time-limit", "lost", "late-answer", "leave", "no-database", "no-lock"}
Rule(r) == r \notin Without
VARIABLES
    process,    (* "runs", "frozen" (it can go on later; a write that blocks its process for long is the same), "gone" *)
    young,      (* the lock is younger than a write can take *)
    inTime,     (* since the lock was given or asked for, less time has passed than the lock leaves to the write *)
    save,       (* the write: none, temp, asks, looked, saved, refused, over *)
    lock,       (* who has the folder: none, save, other *)
    answered,   (* the person has an answer *)
    direct,     (* the operation is a delete or a new folder, without a temp file *)
    slept,      (* the process stood still during its save *)
    stalled,    (* the process stood still between its look at the lock and the end of its change *)
    left,       (* the session has left the sandbox *)
    changed,    (* somebody else changed the file after the request began *)
    noted,      (* the agent hears of the change at its next turn *)
    lostNewer,  (* the operation replaced what that one wrote *)
    overwrote   (* the operation changed the folder after the other writer had got it, or after its session had left *)
vars == <<process, young, inTime, save, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
Init == process = "runs" /\ young = FALSE /\ inTime = FALSE /\ save = "none" /\ lock = "none" /\ answered = FALSE /\ slept = FALSE /\ stalled = FALSE /\ left = FALSE /\ overwrote = FALSE /\ direct = FALSE /\ changed = FALSE /\ lostNewer = FALSE /\ noted = FALSE
TypeOK == /\ process \in {"runs", "frozen", "gone"} /\ {young, inTime, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted} \subseteq BOOLEAN
          /\ save \in {"none", "temp", "asks", "looked", "saved", "refused", "over"} /\ lock \in {"none", "save", "other"}
Busy == save \in {"temp", "asks", "looked"}
(* It was killed at its time limit and still did not end, because the storage does not answer. *)
Hangs == Busy /\ answered

ReserveLock == process = "runs" /\ save = "none" /\ lock = "none" /\ ~left /\ save' = "temp" /\ lock' = "save" /\ young' = TRUE /\ inTime' = TRUE /\ direct' \in BOOLEAN
    /\ UNCHANGED <<process, answered, slept, stalled, left, overwrote, changed, lostNewer, noted>>
(* The connection ends before the answer. The database has the lock, and the person has an error. *)
AnswerLost ==
    /\ "lost" \in World /\ process = "runs" /\ save = "none" /\ lock = "none" /\ ~left
    /\ save' = "over" /\ answered' = TRUE /\ lock' = "save" /\ young' = TRUE /\ UNCHANGED <<process, inTime, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
Looks == Rule("look-before-rename") /\ (direct => Rule("direct-looks-too"))
Found == lock = "save" /\ (young \/ ~Rule("over-stays-over"))
(* A delete or a new folder replaces no content: it has nothing to compare. *)
Newer == changed /\ ~direct /\ Rule("same-file")
(* What the database does. *)
LookAtLock ==
    /\ process = "runs" /\ save = "temp"
    /\ save' = IF Newer /\ ~Rule("compare-last") THEN "refused" ELSE IF ~Looks THEN "looked" ELSE IF Found THEN "asks" ELSE "refused"
    /\ noted' = (noted \/ (Rule("note-first") /\ save' # "refused"))
    /\ young' = (young \/ (Looks /\ Found /\ Rule("look-renews")))
    /\ inTime' = (inTime \/ (Looks /\ Found /\ Rule("look-renews")))
    /\ UNCHANGED <<process, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer>>
(* The answer waits in the connection or in the process. Without "look-renews", `inTime` says nothing about the answer. *)
AnswerIsLate == "late-answer" \in World /\ save = "asks" /\ inTime /\ inTime' = FALSE /\ UNCHANGED <<process, young, save, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
GetsAnswer ==
    /\ process = "runs" /\ save = "asks"
    /\ save' = IF inTime \/ ~Rule("late-answer-is-no") \/ ~Rule("look-renews") THEN "looked" ELSE "refused"
    /\ UNCHANGED <<process, young, inTime, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
(* The comparison and the rename are two calls of one process with nothing between them. The model takes them as one step. *)
Rename ==
    /\ process \in {"runs", "gone"} /\ save = "looked"
    /\ IF Newer /\ Rule("compare-last") THEN save' = "refused" /\ UNCHANGED <<overwrote, lostNewer>>
       ELSE save' = "saved" /\ overwrote' = (lock # "save" \/ left) /\ lostNewer' = (changed /\ ~direct)
    /\ UNCHANGED <<process, young, inTime, lock, answered, slept, stalled, left, direct, changed, noted>>
(* Assumption: the child of a portal that is gone does not outlive the lock. In a container it ends with the portal. The time limit
   of the child is in the portal, so nothing in the code makes sure of this. *)
ChildEnds == process = "gone" /\ save = "looked" /\ save' = "refused" /\ UNCHANGED <<process, young, inTime, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
(* The database can miss the release. Nobody tries it again. *)
EndSave ==
    /\ process = "runs" /\ save \in {"saved", "refused"} /\ save' = "over" /\ answered' = TRUE /\ noted' = (noted \/ save = "saved")
    /\ \/ lock' = (IF lock = "save" THEN "none" ELSE lock)
       \/ "lost" \in World /\ UNCHANGED lock
    /\ UNCHANGED <<process, young, inTime, slept, stalled, left, overwrote, direct, changed, lostNewer>>
(* "It may still be written. Check the file before you save again." *)
TimeLimit ==
    /\ "time-limit" \in World /\ process = "runs" /\ Busy /\ ~answered /\ answered' = TRUE
    /\ lock' = IF Rule("lock-until-write-ends") \/ lock # "save" THEN lock ELSE "none"
    /\ UNCHANGED <<process, young, inTime, save, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
(* A stop is the same: the child of the process can still write. *)
Crash == "crash" \in World /\ process # "gone" /\ process' = "gone" /\ UNCHANGED <<young, inTime, save, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
Freeze ==
    /\ "freeze" \in World /\ process = "runs" /\ process' = "frozen" /\ stalled' = (stalled \/ save = "looked") /\ slept' = (slept \/ Busy)
    /\ inTime' = (inTime /\ ~Busy) /\ UNCHANGED <<young, save, lock, answered, left, overwrote, direct, changed, lostNewer, noted>>
Thaw == process = "frozen" /\ process' = "runs" /\ UNCHANGED <<young, inTime, save, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
(* A database that answers late can miss the renewals too. That it is away as long as a file operation hangs is the accepted limit
   ("no-database"). *)
Renews == process = "runs" /\ Busy /\ "no-database" \notin World /\ (Hangs \/ "late-answer" \notin World)
LockAges ==
    /\ lock = "save" /\ young /\ young' = FALSE
    /\ Rule("limit-outlasts-write") => ~(inTime /\ ((process = "runs" /\ Busy /\ ~Hangs) \/ (process = "gone" /\ save = "looked")))
    /\ Rule("renewed-while-it-runs") => ~Renews
    /\ UNCHANGED <<process, inTime, save, lock, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
OtherTakes ==
    /\ \/ lock = "none"
       \/ lock = "save" /\ ~young /\ Rule("old-lock-is-free")
       \/ lock = "save" /\ ~Rule("young-lock-holds")
    /\ lock' = "other" /\ changed' = (changed \/ save = "none") /\ UNCHANGED <<process, young, inTime, save, answered, slept, stalled, left, overwrote, direct, lostNewer, noted>>
(* A command of an agent, at any time. *)
ChangesWithoutLock == "no-lock" \in World /\ ~changed /\ (save = "none" \/ Busy) /\ changed' = TRUE /\ UNCHANGED <<process, young, inTime, save, lock, answered, slept, stalled, left, overwrote, direct, lostNewer, noted>>
OtherEnds == lock = "other" /\ lock' = "none" /\ UNCHANGED <<process, young, inTime, save, answered, slept, stalled, left, overwrote, direct, changed, lostNewer, noted>>
(* A detach, or the clean-up after a delete, which releases the folders and the storage behind it. It waits for a young lock, and does
   not care for an old one. *)
Leave == "leave" \in World /\ ~left /\ ~(lock = "save" /\ young) /\ left' = TRUE /\ UNCHANGED <<process, young, inTime, save, lock, answered, slept, stalled, overwrote, direct, changed, lostNewer, noted>>

Next == \/ ReserveLock \/ AnswerLost \/ LookAtLock \/ AnswerIsLate \/ GetsAnswer \/ Rename \/ ChildEnds \/ EndSave \/ TimeLimit \/ Crash \/ Freeze \/ Thaw \/ LockAges \/ OtherTakes \/ ChangesWithoutLock \/ OtherEnds \/ Leave
Spec == Init /\ [][Next]_vars
(* A process can stand still again and again, and still gets on. *)
FairSpec == Spec /\ SF_vars(LookAtLock) /\ SF_vars(GetsAnswer) /\ SF_vars(Rename) /\ WF_vars(ChildEnds) /\ SF_vars(EndSave) /\ WF_vars(LockAges)

(* An old save never replaces the work of the next writer, and a session that left changes nothing. One exception stays: the process
   stands still between its look and the end of its change. *)
Inv_OldSaveOverwritesNothing == overwrote => stalled
(* A download can take long, and it has no lock. A save that a person began and ended meanwhile is newer than the request, and so is
   what a command of an agent wrote before the rename. *)
Inv_NewerFileStays == ~lostNewer
(* After the change, only a process that still runs can record it. *)
Inv_AgentHearsOfChange == save = "saved" /\ process = "gone" => noted
Inv_LivingSaveKeepsLock == process = "runs" /\ Busy /\ ~slept /\ inTime => lock = "save"
(* A folder never waits for a person because of a save. *)
CanTake == lock # "save" \/ (~young /\ Rule("old-lock-is-free"))
Live_FolderGetsFree == []<>CanTake
Wit_LateSaveRefused == ~(save = "refused" /\ lock = "other")
Wit_SlowSaveRefusedAfterLeave == ~(save = "refused" /\ left /\ lock = "save")
Wit_SavedAfterAnswer == ~(answered /\ save = "saved" /\ lock = "save")
Wit_StalledRename == ~(overwrote /\ ~direct)
Wit_StalledDelete == ~(overwrote /\ direct)
=============================================================================
