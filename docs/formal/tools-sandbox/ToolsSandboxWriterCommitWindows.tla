------------------- MODULE ToolsSandboxWriterCommitWindows -------------------
(***************************************************************************)
(* Directed refinement of the local commit step of                         *)
(* ToolsSandboxSaveLock (LookAtLock, Rename) for the file-system and lease *)
(* steps of writeManagedFileAtomicNoFollow in                              *)
(* packages/sdk/src/artifact-tools.ts and its beforeCommit fence           *)
(* (assertArtifactLeaseStillHeld).                                         *)
(* Mode "windows" is the checkCase path (windowsCaseCheck = TRUE); Mode    *)
(* "linux" is the rename path that must make the same calls as cc094c7.    *)
(* CodeVersion:                                                            *)
(*  "pre-fix"  f0e8d9cf0: EOPNOTSUPP/ENOTSUP/ENOSYS fall back to rename;   *)
(*             EEXIST always refuses.                                      *)
(*  "fixed"    1a41b51aa: those codes refuse; EEXIST compares the          *)
(*             destination's (dev, ino) with the temp file; any lstat      *)
(*             error counts as "not ours".                                 *)
(*  "final"    2e16ee000: as fixed, but an lstat error other than ENOENT   *)
(*             is rethrown (unknown outcome). This is the reviewed code.   *)
(*  "r2"       fold-in 1ad2a8b0d (round 2, M02-M04): a rollback unlink     *)
(*             that errors or finds no entry returns an unknown outcome;   *)
(*             the rollback identity check, and the confirmation of a      *)
(*             negative EEXIST identity check, use a fresh read (open      *)
(*             O_RDONLY|O_NOFOLLOW|O_NONBLOCK + fstat + close) instead of  *)
(*             lstat; the Windows pre-commit lstat runs before the lease   *)
(*             fence, so nothing but the commit call follows the final     *)
(*             lease read; Linux skips fstat(tmpFd).                       *)
(*  "r3"       2f5961a3e: as r2, identities read with { bigint: true }.    *)
(*  "proposed" r4 866759d5a: as r3, but a failed post-create case check    *)
(*             keeps the new file and reports it written (case-ambiguous); *)
(*             there is no rollback. RbOpen/RbStat/RbClose and             *)
(*             RollbackUnlink stay in the model for r3 and older and for   *)
(*             the rollback faults; they are unreachable at proposed.      *)
(*  "followup" r3 + temp link-count check after EEXIST (not released).     *)
(*                                                                         *)
(* One writer saves one file. Each action is one system call, one          *)
(* database transaction, or one local decision on a reply. A hostile       *)
(* environment acts between any two of them:                               *)
(*  - another writer creates, replaces, deletes or symlinks the            *)
(*    destination name, puts a directory there, or adds or removes a       *)
(*    case-variant entry; with AllowTmpReplace it also replaces the temp   *)
(*    name (documented exception, see W1);                                 *)
(*  - the lease row is gone or over, or another writer took it (same       *)
(*    checkout, other holderId/callId); after the final look this needs a  *)
(*    stall (AllowFenceResidual);                                          *)
(*  - every call can fail; open, link, rename and unlink can succeed with  *)
(*    the reply lost; the reply to the look can arrive late (the row can   *)
(*    change before the writer acts on it; after 10 s the writer refuses); *)
(*  - with StaleReads an lstat can return the client's cached view of the  *)
(*    destination (CIFS/NFS attribute and negative-dentry caches) instead  *)
(*    of the entry that is there now;                                      *)
(*  - the writer can crash between any two steps.                          *)
(*                                                                         *)
(* dest is the entry with the exact destination name: "none", a foreign    *)
(* file present at the first check ("pre"), a foreign file created or      *)
(* replaced after the first check ("post"), a foreign symlink ("sym"), a   *)
(* directory ("dir"), or this save's file ("ours"). seen is the client's   *)
(* cached view of that name. variant is a second entry that differs from   *)
(* the destination name only by case.                                      *)
(*                                                                         *)
(* Outcomes as the caller sees them: "ok" and "ambiguous_committed"        *)
(* (writeCommitted true) release the lease as committed; "refused"         *)
(* (PATH_OUTSIDE_WORKDIR, writeCommitted false or absent) releases it;     *)
(* "busy" (WORKSPACE_BUSY) finalizes it as fence-rejected; "failed" is an  *)
(* unknown outcome (ARTIFACT_READ_FAILED or a thrown I/O error): the write *)
(* has ended, so the lease goes, and the person reads that it is unknown.  *)
(*                                                                         *)
(* Promises (written before reading the fix):                              *)
(*  W1 A save reported as written was written; the writer never removes a  *)
(*     file it reports as written. Exception: another process writes to    *)
(*     this save's temp name (AllowTmpReplace).                            *)
(*  W2 A refused save leaves none of its content under the destination.    *)
(*  W3 A save that found no file never replaces a file that another writer *)
(*     created after the check.                                            *)
(*  W4 No commit after the writer lease is lost, except when the loss      *)
(*     falls after the final lease read and nothing but the commit call    *)
(*     follows it (ToolsSandboxSaveLock, "stalled").                       *)
(*  W5 A rollback never removes another writer's file, except in the       *)
(*     accepted window between the identity check and the unlink.          *)
(*  W6 A returned save leaves no temp file unless a temp-file call (open,  *)
(*     write, fsync, fstat, close) or an unlink of the temp file failed;   *)
(*     only a crash leaves one otherwise (at most one per save).           *)
(*  L1 On Linux a save makes only the calls that cc094c7 made, so it has   *)
(*     no failure mode that cc094c7 lacked.                                *)
(*                                                                         *)
(* Not modelled: the parent directory walk, directory creation and its     *)
(* rollback (afterMkdir), file contents beyond "ours or not", more than    *)
(* one save by this writer, the lease protocol itself                      *)
(* (ToolsSandboxSaveLock) and the caller's finalization of the lease       *)
(* (outcome mapping above only), staleness of the case-check readdir, case *)
(* folding beyond one variant entry, inode reuse (a foreign file never     *)
(* takes this save's (dev, ino)), and the freshness of open + fstat, which *)
(* is an environment assumption (the Worker's NFSv4.1 mount without nocto  *)
(* revalidates on open; st_ino is the server fileid). Whether a            *)
(* case-insensitive server answers EEXIST for a variant is left open.      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Mode,                \* "windows" (checkCase) or "linux"
    CodeVersion,         \* "pre-fix", "fixed", "final", "r2", "r3", "proposed" (r4) or "followup"
    LinkSupported,       \* FALSE: the share answers EOPNOTSUPP/ENOTSUP/ENOSYS to link()
    LinkReplayEexist,    \* TRUE: a link whose reply is lost can surface as EEXIST (replay)
    AllowFenceResidual,  \* TRUE: the lease may be lost after the final lease read
    AllowUnlinkResidual, \* TRUE: another writer may act between rollback check and unlink
    StaleReads,          \* TRUE: an lstat may return the client's cached view
    AllowTmpReplace,     \* TRUE: another process may replace this save's temp name
    LargeFileIds,        \* TRUE: server file ids reach 2^53, where JavaScript numbers alias
    MaxForeign,          \* bound on actions of the other writer
    Fault                \* "none" or one deliberately broken step

Faults == {"none", "eexist-reports-committed", "rollback-skips-unlink",
           "rename-on-eexist", "no-fence", "rollback-by-name",
           "eexist-keeps-tmp", "no-precommit-lstat", "fence-any-active",
           "alias-eexist", "alias-rollback"}

ASSUME Mode \in {"windows", "linux"}
ASSUME CodeVersion \in {"pre-fix", "fixed", "final", "r2", "r3", "proposed", "followup"}
ASSUME {LinkSupported, LinkReplayEexist, AllowFenceResidual, AllowUnlinkResidual,
        StaleReads, AllowTmpReplace, LargeFileIds} \subseteq BOOLEAN
ASSUME MaxForeign \in Nat
ASSUME Fault \in Faults

Win == Mode = "windows"
\* Round-2 behaviour (fresh reads, lstat before the fence, rollback unknown, no Linux fstat):
\* r2 = fold-in 1ad2a8b0d; r3 = 2f5961a3e; proposed = r4 866759d5a.
Proposed == CodeVersion \in {"r2", "r3", "proposed", "followup"}
\* followup only (not in the release): after a negative EEXIST check, the temp
\* inode's link count (M18).
LinkCount == CodeVersion = "followup"
\* Number identities alias (r2 and earlier): a foreign file can compare equal to this
\* save's file. r3, proposed (r4) and followup compare exact bigint pairs (M17).
NumberIds == CodeVersion \notin {"r3", "proposed", "followup"} /\ LargeFileIds
\* proposed (r4): a failed post-create case check keeps the new file and reports it written
\* (case-ambiguous); no rollback unlink by name.
NoRollback == CodeVersion = "proposed"
AliasE(v) == (NumberIds \/ Fault = "alias-eexist") /\ v \in {"pre", "post"}
AliasR(v) == (NumberIds \/ Fault = "alias-rollback") /\ v \in {"pre", "post"}
\* proposed: the rollback identity check reads fresh (open + fstat); older code uses lstat.
FreshIdentity == Proposed
\* fstat(tmpFd) after fsync: Windows always; Linux only before the proposed fix (M04).
StatTmp == Win \/ ~Proposed
\* proposed: the Windows pre-commit lstat runs before the fence (M03).
LstatBeforeFence == Win /\ Proposed
FenceStartPc == IF LstatBeforeFence THEN "prefence" ELSE "case2"

Pcs == {"start", "case1", "checked", "t_write", "t_sync", "t_stat", "t_close",
        "tmp", "sym1", "case2", "prefence", "fence_reply",
        "fenced", "sym2", "linked", "committed", "rb_check", "rb_unlink",
        "unlink_then", "eexist_lstat", "eexist_fresh", "eexist_fstat", "eexist_fclose",
        "tl_open", "tl_stat", "tl_close", "rb_stat", "rb_close",
        "eexist_unlink", "done", "crashed"}
Dests == {"none", "pre", "post", "sym", "dir", "ours"}
Leases == {"active", "gone", "other"}
\* "refused_held": definite non-commit that the person reads as an unknown outcome (an unsupported
\* link returns ARTIFACT_READ_FAILED with writeCommitted false).
Outs == {"none", "ok", "ambiguous_committed", "refused", "refused_held", "busy", "failed"}
\* The caller's lease action for each outcome (artifact-tools.ts, the managed save tool).
CallerLease(o) == CASE o \in {"ok", "ambiguous_committed"} -> "release-committed"
                    [] o \in {"refused", "refused_held", "failed"} -> "release"   \* the write has ended
                    [] o = "busy" -> "fence-rejected"
                    [] OTHER -> "none"
LinkOuts == {"none", "ok", "eexist", "fails", "okReplyLost", "unsupported"}
\* Lease lost after the final lease read: the accepted residual (W4).
ResidualPcs == {"fence_reply", "sym2"}
\* Any lease loss after the final lease read needs a stall of the writer.
PostReadPcs == {"fence_reply", "fenced", "sym2"}

VARIABLES
    pc, dest, variant, tmp, tmpForeign, seen,
    existed, checked, out, pendingOut, rowSeen,
    lease, foreign,
    everCommitted,    \* this save's content reached the destination name
    selfRemoved,      \* the rollback removed this save's own file
    clobberedPost,    \* this save replaced a file created after its first check
    commitAfterLoss,  \* this save committed while its lease was lost
    fenceStall,       \* the lease was lost after the final lease read, before the commit call only
    removedForeign,   \* the rollback removed another writer's entry
    unlinkStall,      \* another writer acted between rollback check and unlink
    unlinkFailed,     \* an unlink of the temp file failed
    tmpCallFailed,    \* open, write, fsync, fstat or close of the temp file failed
    eexistSeen,       \* link answered EEXIST
    linkDone,         \* link created the destination name
    linkOut,          \* actual outcome of the link call
    occAtLink,        \* the entry under the destination name when link ran
    foreignAtLink,    \* foreign actions before link ran
    linuxExtraCall,   \* Linux made a call that cc094c7 did not make
    staleRead,        \* some read returned a stale view
    parked,           \* an entry another writer renamed aside: "none", "ours" or "post"
    opened,           \* the entry a fresh read's open() reached (its descriptor's file)
    refusalSaw,       \* the destination entry at the final check behind an EEXIST refusal
    countSawParked    \* followup: the link-count read answered while our link was parked aside

fsV == <<dest, variant, tmp, tmpForeign, seen>>
wV == <<pc, existed, checked, out, pendingOut, rowSeen>>
envV == <<lease, foreign>>
histV == <<everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
           removedForeign, unlinkStall, unlinkFailed, tmpCallFailed, eexistSeen, linkDone>>
witV == <<linkOut, occAtLink, foreignAtLink, linuxExtraCall, staleRead>>
vars == <<fsV, wV, envV, histV, witV, parked, opened, refusalSaw, countSawParked>>

Init ==
    /\ pc = "start"
    /\ dest \in {"none", "pre", "sym", "dir"}
    /\ variant = FALSE /\ tmp = FALSE /\ tmpForeign = FALSE /\ seen = "unknown"
    /\ existed = FALSE /\ checked = FALSE /\ out = "none" /\ pendingOut = "none"
    /\ rowSeen = "none"
    /\ lease = "active" /\ foreign = 0
    /\ everCommitted = FALSE /\ selfRemoved = FALSE /\ clobberedPost = FALSE
    /\ commitAfterLoss = FALSE /\ fenceStall = FALSE /\ removedForeign = FALSE
    /\ unlinkStall = FALSE /\ unlinkFailed = FALSE /\ tmpCallFailed = FALSE
    /\ eexistSeen = FALSE /\ linkDone = FALSE
    /\ linkOut = "none" /\ occAtLink = "none" /\ foreignAtLink = 0
    /\ linuxExtraCall = FALSE /\ staleRead = FALSE
    /\ parked = "none" /\ opened = "none" /\ refusalSaw = "none" /\ countSawParked = FALSE

Return(o) == pc' = "done" /\ out' = o
\* A refusal or error after the temp file exists: unlink the temp file, then return.
ThenUnlink(o) == pc' = "unlink_then" /\ pendingOut' = o

\* An lstat of the destination: the entry there now or, with StaleReads, the
\* client's cached view of it.
LstatSees(v) == v = dest \/ (StaleReads /\ seen \notin {"unknown", dest} /\ v = seen)
\* Rollback identity read: proposed opens the name (fresh); older code uses lstat.
IdSees(v) == IF FreshIdentity THEN v = dest ELSE LstatSees(v)
ReadStamp(v) == seen' = v /\ staleRead' = (staleRead \/ v # dest)
NoRead == UNCHANGED <<seen, staleRead>>

KeepHist == UNCHANGED histV
KeepLink == UNCHANGED <<linkOut, occAtLink, foreignAtLink, linuxExtraCall>>

-----------------------------------------------------------------------------
(* Writer steps, in code order                                             *)

\* verifyWindowsSandboxDirFdCase(dirFd, finalSeg) before any temp file: one readdir.
FirstCaseCheck ==
    /\ Win /\ pc = "start"
    /\ \E readFails \in BOOLEAN :
         IF variant \/ readFails
         THEN Return("refused") /\ UNCHANGED existed
         ELSE pc' = "case1" /\ existed' = (dest # "none") /\ UNCHANGED out
    /\ UNCHANGED <<fsV, checked, pendingOut, rowSeen, envV>> /\ KeepHist
    /\ UNCHANGED witV

\* lstatSync(destPath): refuses a symlink, fails on a directory or a read error
\* other than ENOENT, sets existedAtStart when an entry exists. This read ends
\* the first check: entries created later are "post".
FirstLstat ==
    /\ pc = (IF Win THEN "case1" ELSE "start")
    /\ checked' = TRUE
    /\ \/ Return("failed") /\ UNCHANGED existed /\ NoRead
       \/ \E v \in Dests :
            /\ LstatSees(v) /\ ReadStamp(v)
            /\ CASE v = "sym" -> Return("refused") /\ UNCHANGED existed
                 [] v = "dir" -> Return("failed") /\ UNCHANGED existed
                 [] OTHER -> pc' = "checked" /\ existed' = (existed \/ v # "none") /\ UNCHANGED out
    /\ UNCHANGED <<dest, variant, tmp, tmpForeign, pendingOut, rowSeen, envV>> /\ KeepHist
    /\ KeepLink

\* openSync(tmpPath, O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW). A failure returns
\* ARTIFACT_READ_FAILED; a create whose reply is lost leaves the temp file.
TmpOpen ==
    /\ pc = "checked"
    /\ \E r \in {"ok", "fails", "okReplyLost"} :
         CASE r = "ok" -> pc' = "t_write" /\ tmp' = TRUE /\ UNCHANGED <<out, tmpCallFailed>>
           [] r = "fails" -> Return("failed") /\ UNCHANGED <<tmp, tmpCallFailed>>
           [] r = "okReplyLost" -> Return("failed") /\ tmp' = TRUE /\ tmpCallFailed' = TRUE
    /\ UNCHANGED <<dest, variant, tmpForeign, seen, existed, checked, pendingOut, rowSeen, envV,
                   everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
                   removedForeign, unlinkStall, unlinkFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* writeFileSync, fsyncSync, fstatSync on tmpFd. A failure goes to the finally
\* (closeSync) and then throws to the caller; the temp file stays.
TmpCall(from, next, isStat) ==
    /\ pc = from
    /\ linuxExtraCall' = (linuxExtraCall \/ (isStat /\ ~Win))
    /\ \E ok \in BOOLEAN :
         IF ok THEN pc' = next /\ UNCHANGED <<pendingOut, tmpCallFailed>>
         ELSE pc' = "t_close" /\ pendingOut' = "failed" /\ tmpCallFailed' = TRUE
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV,
                   everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
                   removedForeign, unlinkStall, unlinkFailed, eexistSeen, linkDone,
                   linkOut, occAtLink, foreignAtLink, staleRead>>

TmpWrite == TmpCall("t_write", "t_sync", FALSE)
TmpSync == TmpCall("t_sync", IF StatTmp THEN "t_stat" ELSE "t_close", FALSE)
TmpStat == StatTmp /\ TmpCall("t_stat", "t_close", TRUE)

\* finally { closeSync(tmpFd) }: a close error (for example a deferred write
\* error on SMB) also throws to the caller.
TmpClose ==
    /\ pc = "t_close"
    /\ \E ok \in BOOLEAN :
         IF ok /\ pendingOut = "none"
         THEN pc' = "tmp" /\ UNCHANGED <<out, tmpCallFailed>>
         ELSE Return("failed") /\ tmpCallFailed' = (tmpCallFailed \/ ~ok)
    /\ UNCHANGED <<fsV, existed, checked, pendingOut, rowSeen, envV,
                   everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
                   removedForeign, unlinkStall, unlinkFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* Existing re-check: lstatSync(destPath) refuses a symlink (both modes).
SymlinkCheckBeforeFence ==
    /\ pc = "tmp"
    /\ \/ ThenUnlink("failed") /\ NoRead
       \/ \E v \in Dests :
            /\ LstatSees(v) /\ ReadStamp(v)
            /\ IF v = "sym" THEN ThenUnlink("refused")
               ELSE pc' = (IF Win THEN "sym1" ELSE "case2") /\ UNCHANGED pendingOut
    /\ UNCHANGED <<dest, variant, tmp, tmpForeign, existed, checked, out, rowSeen, envV>>
    /\ KeepHist /\ KeepLink

\* Windows: preRenameCase = verifyWindowsSandboxDirFdCase(dirFd, finalSeg).
CaseCheckBeforeFence ==
    /\ Win /\ pc = "sym1"
    /\ \E readFails \in BOOLEAN :
         IF variant \/ readFails THEN ThenUnlink("refused")
         ELSE pc' = "case2" /\ UNCHANGED pendingOut
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV>> /\ KeepHist
    /\ UNCHANGED witV

\* Windows: pre-commit lstatSync(destPath) refuses a symlink. final: after the
\* fence; proposed: before it.
SymlinkCheckBeforeCommit ==
    /\ Win /\ pc = (IF Proposed THEN "case2" ELSE "fenced")
    /\ \/ ThenUnlink("failed") /\ NoRead
       \/ \E v \in Dests :
            /\ LstatSees(v) /\ ReadStamp(v)
            /\ IF v = "sym" /\ Fault # "no-precommit-lstat" THEN ThenUnlink("refused")
               ELSE pc' = (IF Proposed THEN "prefence" ELSE "sym2") /\ UNCHANGED pendingOut
    /\ UNCHANGED <<dest, variant, tmp, tmpForeign, existed, checked, out, rowSeen, envV>>
    /\ KeepHist /\ KeepLink

\* beforeCommit = assertArtifactLeaseStillHeld, two steps.
\* 1. writerLeases.transition(active): one database statement finds our row and
\*    makes it young. An error or a lost reply refuses WORKSPACE_BUSY.
FenceLook ==
    /\ pc = FenceStartPc
    /\ \/ pc' = "fence_reply" /\ rowSeen' = lease /\ UNCHANGED pendingOut
       \/ Fault # "no-fence" /\ ThenUnlink("busy") /\ UNCHANGED rowSeen
    /\ UNCHANGED <<fsV, existed, checked, out, envV>> /\ KeepHist
    /\ UNCHANGED witV

\* 2. On the (possibly late) reply: our row must be active with our role,
\*    holderId, callId and attempt; otherwise WORKSPACE_BUSY.
FenceDecide ==
    /\ pc = "fence_reply"
    /\ IF \/ rowSeen = "active"
          \/ Fault = "no-fence"
          \/ (Fault = "fence-any-active" /\ rowSeen = "other")
       THEN pc' = (IF Win /\ ~Proposed THEN "fenced" ELSE "sym2") /\ UNCHANGED pendingOut
       ELSE ThenUnlink("busy")
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV>> /\ KeepHist
    /\ UNCHANGED witV

UseLink == Win /\ ~existed
\* What the commit puts under the name: this save's file, or another writer's
\* file when the temp name was replaced (AllowTmpReplace).
NewDest == IF tmpForeign THEN "post" ELSE "ours"

CommitStamp ==
    /\ everCommitted' = (everCommitted \/ ~tmpForeign)
    /\ commitAfterLoss' = (commitAfterLoss \/ lease # "active")
    /\ clobberedPost' = (clobberedPost \/ dest = "post")

\* renameSync(tmp, dest): one atomic replace of whatever entry has the name
\* (fails on a directory). Used when Mode = "linux", when the first check
\* found an entry, and as the pre-fix fallback of link. Fault
\* "rename-on-eexist" uses it where link would answer EEXIST.
CommitRename ==
    /\ pc = "sym2"
    /\ \/ ~UseLink
       \/ (~LinkSupported /\ CodeVersion = "pre-fix")
       \/ (Fault = "rename-on-eexist" /\ dest # "none")
    /\ \E r \in {"ok", "fails", "okReplyLost"} :
         /\ (dest = "dir" => r = "fails")
         /\ CASE r = "ok" ->
                   /\ dest' = NewDest /\ tmp' = FALSE /\ seen' = NewDest /\ CommitStamp
                   /\ IF Win THEN pc' = "committed" /\ UNCHANGED out ELSE Return("ok")
                   /\ UNCHANGED pendingOut
              [] r = "fails" ->
                   /\ ThenUnlink("failed") /\ UNCHANGED out
                   /\ UNCHANGED <<dest, tmp, seen, everCommitted, commitAfterLoss, clobberedPost>>
              [] r = "okReplyLost" ->
                   /\ dest' = NewDest /\ tmp' = FALSE /\ CommitStamp
                   /\ ThenUnlink("failed") /\ UNCHANGED <<out, seen>>
    /\ UNCHANGED <<variant, tmpForeign, existed, checked, rowSeen, envV, selfRemoved, fenceStall,
                   removedForeign, unlinkStall, unlinkFailed, tmpCallFailed, eexistSeen, linkDone>>
    /\ UNCHANGED <<linkOut, occAtLink, foreignAtLink, linuxExtraCall, staleRead>>

\* pre-fix: EEXIST refuses at once. fixed/final/proposed: identity check.
OnEexist ==
    /\ eexistSeen' = TRUE
    /\ IF CodeVersion # "pre-fix"
       THEN pc' = "eexist_lstat" /\ UNCHANGED <<out, pendingOut>>
       ELSE IF Fault = "eexist-keeps-tmp" THEN Return("refused") /\ UNCHANGED pendingOut
       ELSE ThenUnlink(IF Fault = "eexist-reports-committed" THEN "ok" ELSE "refused") /\ UNCHANGED out

\* Windows, first check found no entry: linkSync(tmp, dest), one atomic
\* create-if-absent. A case-insensitive server may also answer EEXIST for a
\* case-variant entry (ci). A reply lost after success surfaces as an error
\* or, on a replayed request, as EEXIST (LinkReplayEexist). A share without
\* hard links answers EOPNOTSUPP/ENOTSUP/ENOSYS (or EEXIST when occupied):
\* fixed and later refuse after unlinking the temp file.
CommitLink ==
    /\ pc = "sym2" /\ UseLink /\ (LinkSupported \/ CodeVersion # "pre-fix")
    /\ ~(Fault = "rename-on-eexist" /\ dest # "none")
    /\ occAtLink' = dest /\ foreignAtLink' = foreign
    /\ \E r \in LinkOuts \ {"none"}, ci \in BOOLEAN :
         LET occupied == dest # "none" \/ (variant /\ ci) IN
         /\ linkOut' = r
         /\ CASE r = "unsupported" ->
                   /\ ~LinkSupported
                   /\ ThenUnlink("refused_held") /\ UNCHANGED out
                   /\ UNCHANGED <<dest, seen, linkDone, everCommitted, commitAfterLoss, clobberedPost, eexistSeen>>
              [] r = "eexist" ->
                   /\ occupied /\ OnEexist
                   /\ UNCHANGED <<dest, seen, linkDone, everCommitted, commitAfterLoss, clobberedPost>>
              [] r = "ok" ->
                   /\ LinkSupported /\ ~occupied
                   /\ dest' = NewDest /\ seen' = NewDest /\ linkDone' = TRUE /\ CommitStamp
                   /\ pc' = "linked" /\ UNCHANGED <<out, pendingOut, eexistSeen>>
              [] r = "okReplyLost" ->
                   /\ LinkSupported /\ ~occupied
                   /\ dest' = NewDest /\ linkDone' = TRUE /\ CommitStamp /\ UNCHANGED seen
                   /\ \/ ThenUnlink("failed") /\ UNCHANGED <<out, eexistSeen>>
                      \/ LinkReplayEexist /\ OnEexist
              [] r = "fails" ->
                   /\ ThenUnlink("failed") /\ UNCHANGED out
                   /\ UNCHANGED <<dest, seen, linkDone, everCommitted, commitAfterLoss, clobberedPost, eexistSeen>>
    /\ UNCHANGED <<variant, tmp, tmpForeign, existed, checked, rowSeen, envV, selfRemoved, fenceStall,
                   removedForeign, unlinkStall, unlinkFailed, tmpCallFailed>>
    /\ UNCHANGED <<linuxExtraCall, staleRead>>
    /\ refusalSaw' = dest'
    /\ UNCHANGED <<parked, opened>>

\* After EEXIST: lstatSync(destPath) and compare (dev, ino) with tmpStat.
\* Equal: this save's own link is in place. An absent name (ENOENT) or another
\* identity is "not ours". Another read error: fixed swallows it as "not
\* ours"; final and later rethrow it (the outer catch unlinks the temp name
\* and returns ARTIFACT_READ_FAILED). r2 and later confirm "not ours" with a
\* fresh read (EexistFresh*); followup then checks the temp inode's link count
\* (TmpLinkCount*). With number identities (r2 and earlier, LargeFileIds) a
\* foreign file can compare equal (AliasE). pendingOut records the decision.
EexistIdentityCheck ==
    /\ pc = "eexist_lstat"
    /\ \/ /\ pendingOut' = IF Fault = "eexist-reports-committed" THEN "ok"
                           ELSE IF CodeVersion = "fixed" THEN "refused" ELSE "failed"
          /\ pc' = "eexist_unlink" /\ NoRead
       \/ \E v \in Dests :
            /\ LstatSees(v) /\ ReadStamp(v)
            /\ IF v = "ours" \/ AliasE(v) \/ Fault = "eexist-reports-committed"
               THEN pendingOut' = "ok" /\ pc' = "eexist_unlink"
               ELSE IF Proposed THEN pc' = "eexist_fresh" /\ UNCHANGED pendingOut
               ELSE pendingOut' = "refused" /\ pc' = "eexist_unlink"
    /\ UNCHANGED <<dest, variant, tmp, tmpForeign, existed, checked, out, rowSeen, envV>>
    /\ KeepHist /\ KeepLink
    /\ refusalSaw' = dest /\ UNCHANGED <<parked, opened>>

\* After a negative decision: the temp link count (proposed) or the temp unlink.
AfterNegative == IF LinkCount THEN "tl_open" ELSE "eexist_unlink"

\* freshEntryIdentity(destPath), three calls. open(O_RDONLY|O_NOFOLLOW|O_NONBLOCK): ENOENT
\* or ELOOP is "not ours"; another error is rethrown (unknown). The descriptor keeps the
\* entry that was there at open (opened).
EexistFreshOpen ==
    /\ pc = "eexist_fresh"
    /\ \/ pendingOut' = "failed" /\ pc' = "eexist_unlink" /\ UNCHANGED opened
       \/ dest \in {"none", "sym"} /\ pendingOut' = "refused" /\ pc' = AfterNegative /\ UNCHANGED opened
       \/ dest \notin {"none", "sym"} /\ opened' = dest /\ pc' = "eexist_fstat" /\ UNCHANGED pendingOut
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV, parked>> /\ KeepHist /\ UNCHANGED witV
    /\ refusalSaw' = dest

\* fstat(fd): the identity of the opened file, whatever has the name now. A failure is
\* rethrown after the finally closes the descriptor.
EexistFreshStat ==
    /\ pc = "eexist_fstat"
    /\ \/ pendingOut' = "failed"
       \/ pendingOut' = IF opened = "ours" \/ AliasE(opened) THEN "ok" ELSE "refused"
    /\ pc' = "eexist_fclose"
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV>> /\ KeepHist /\ UNCHANGED witV

\* closeQuiet(fd): errors are ignored.
EexistFreshClose ==
    /\ pc = "eexist_fclose"
    /\ pc' = IF pendingOut = "refused" THEN AfterNegative ELSE "eexist_unlink"
    /\ UNCHANGED <<fsV, existed, checked, out, pendingOut, rowSeen, envV>> /\ KeepHist /\ UNCHANGED witV

\* followup (M18): freshEntryIdentity(tmpPath). Refuse only when the temp inode is exactly
\* this save's and has no other name (nlink 1); otherwise unknown. A link of this save's
\* inode exists while the destination or a parked name holds it.
TmpLinkCountOpen ==
    /\ pc = "tl_open"
    /\ \/ pendingOut' = "failed" /\ pc' = "eexist_unlink"
       \/ tmp /\ pc' = "tl_stat" /\ UNCHANGED pendingOut
       \/ ~tmp /\ pendingOut' = "failed" /\ pc' = "eexist_unlink"
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV>> /\ KeepHist /\ UNCHANGED witV

TmpLinkCountStat ==
    /\ pc = "tl_stat"
    /\ \/ pendingOut' = "failed" /\ countSawParked' = FALSE
       \/ /\ pendingOut' = IF tmpForeign \/ dest = "ours" \/ parked = "ours" THEN "failed" ELSE "refused"
          /\ countSawParked' = (parked = "ours" /\ dest # "ours" /\ ~tmpForeign)
    /\ pc' = "tl_close"
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV>> /\ KeepHist /\ UNCHANGED witV

TmpLinkCountClose ==
    /\ pc = "tl_close"
    /\ pc' = "eexist_unlink"
    /\ UNCHANGED <<fsV, existed, checked, out, pendingOut, rowSeen, envV>> /\ KeepHist /\ UNCHANGED witV

\* try { unlinkSync(tmpPath) } catch {}; own link continues to the
\* post-commit case check, otherwise return the decision.
EexistUnlinkTmp ==
    /\ pc = "eexist_unlink"
    /\ \E ok \in BOOLEAN :
         IF Fault = "eexist-keeps-tmp" THEN UNCHANGED <<tmp, unlinkFailed>>
         ELSE IF tmp /\ ok THEN tmp' = FALSE /\ UNCHANGED unlinkFailed
         ELSE IF tmp THEN unlinkFailed' = TRUE /\ UNCHANGED tmp
         ELSE UNCHANGED <<tmp, unlinkFailed>>
    /\ IF pendingOut = "ok" THEN pc' = "committed" /\ UNCHANGED out
       ELSE Return(pendingOut)
    /\ UNCHANGED <<dest, variant, tmpForeign, seen, existed, checked, pendingOut, rowSeen, envV,
                   everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
                   removedForeign, unlinkStall, tmpCallFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* After a successful link: unlink(tmp); a failure is ignored by the code.
UnlinkTmp ==
    /\ pc = "linked"
    /\ pc' = "committed"
    /\ \E ok \in BOOLEAN :
         IF ok THEN tmp' = FALSE /\ UNCHANGED unlinkFailed
         ELSE unlinkFailed' = TRUE /\ UNCHANGED tmp
    /\ UNCHANGED <<dest, variant, tmpForeign, seen, existed, checked, out, pendingOut, rowSeen, envV,
                   everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
                   removedForeign, unlinkStall, tmpCallFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* Windows: postCreateCase = verifyWindowsSandboxDirFdCase after the commit.
PostCommitCaseCheck ==
    /\ Win /\ pc = "committed"
    /\ \E readFails \in BOOLEAN :
         IF ~(variant \/ readFails) THEN Return("ok")
         ELSE IF existed THEN Return("ambiguous_committed")
         ELSE IF NoRollback /\ Fault \notin {"rollback-by-name", "rollback-skips-unlink"}
         THEN Return("ambiguous_committed")
         ELSE pc' = (IF Fault = "rollback-by-name" THEN "rb_unlink" ELSE "rb_check")
              /\ UNCHANGED out
    /\ UNCHANGED <<fsV, existed, checked, pendingOut, rowSeen, envV>> /\ KeepHist
    /\ UNCHANGED witV

\* Rollback: read the destination's (dev, ino) and compare with tmpStat.
\* A read error or another identity reports writeCommitted true. pre-fix, fixed,
\* final: one lstat (may be stale). r2, proposed: freshEntryIdentity, three calls
\* (RbOpen here, then RbStat, RbClose); the W5 window starts at the open.
RollbackIdentityCheck ==
    /\ pc = "rb_check" /\ ~Proposed
    /\ \/ Return("ambiguous_committed") /\ NoRead
       \/ \E v \in Dests :
            /\ IdSees(v) /\ ReadStamp(v)
            /\ IF v = "ours" \/ AliasR(v) THEN pc' = "rb_unlink" /\ UNCHANGED out
               ELSE Return("ambiguous_committed")
    /\ UNCHANGED <<dest, variant, tmp, tmpForeign, existed, checked, pendingOut, rowSeen, envV>>
    /\ KeepHist /\ KeepLink

RbOpen ==
    /\ pc = "rb_check" /\ Proposed
    /\ \/ Return("ambiguous_committed") /\ UNCHANGED <<opened, pendingOut>>
       \/ dest \in {"none", "sym"} /\ Return("ambiguous_committed") /\ UNCHANGED <<opened, pendingOut>>
       \/ dest \notin {"none", "sym"} /\ opened' = dest /\ pc' = "rb_stat"
          /\ pendingOut' = "none" /\ UNCHANGED out
    /\ UNCHANGED <<fsV, existed, checked, rowSeen, envV, parked, refusalSaw>> /\ KeepHist /\ UNCHANGED witV

RbStat ==
    /\ pc = "rb_stat"
    /\ \/ pendingOut' = "ambiguous_committed"
       \/ pendingOut' = IF opened = "ours" \/ AliasR(opened) THEN "ok" ELSE "ambiguous_committed"
    /\ pc' = "rb_close"
    /\ UNCHANGED <<fsV, existed, checked, out, rowSeen, envV>> /\ KeepHist /\ UNCHANGED witV

RbClose ==
    /\ pc = "rb_close"
    /\ IF pendingOut = "ok" THEN pc' = "rb_unlink" /\ UNCHANGED out ELSE Return("ambiguous_committed")
    /\ UNCHANGED <<fsV, existed, checked, pendingOut, rowSeen, envV>> /\ KeepHist /\ UNCHANGED witV

\* An unlink error or ENOENT in the rollback: final reports writeCommitted
\* true; proposed returns an unknown outcome (the unlink may have applied).
RollbackUnknown == IF Proposed THEN "failed" ELSE "ambiguous_committed"

\* Rollback: unlinkSync(destPath) by name. Outcomes: removed and answered,
\* not removed (error), removed with the reply lost (error, or ENOENT on a
\* replay). A directory cannot be unlinked.
RollbackUnlink ==
    /\ pc = "rb_unlink"
    /\ \E r \in {"ok", "fails", "okReplyLost"} :
         /\ (dest = "dir" => r = "fails")
         /\ IF Fault = "rollback-skips-unlink"
            THEN Return("refused") /\ UNCHANGED <<dest, seen, selfRemoved, removedForeign>>
            ELSE IF dest = "none" \/ r = "fails"
            THEN Return(RollbackUnknown) /\ UNCHANGED <<dest, seen, selfRemoved, removedForeign>>
            ELSE /\ dest' = "none"
                 /\ selfRemoved' = (selfRemoved \/ dest = "ours")
                 /\ removedForeign' = (removedForeign \/ dest # "ours")
                 /\ IF r = "ok" THEN Return("refused") /\ seen' = "none"
                    ELSE Return(RollbackUnknown) /\ UNCHANGED seen
    /\ UNCHANGED <<variant, tmp, tmpForeign, existed, checked, pendingOut, rowSeen, envV,
                   everCommitted, clobberedPost, commitAfterLoss, fenceStall,
                   unlinkStall, unlinkFailed, tmpCallFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* try { unlinkSync(tmpPath) } catch {} then return (refusals, EEXIST, catch block).
UnlinkTmpThenReturn ==
    /\ pc = "unlink_then"
    /\ \E ok \in BOOLEAN :
         IF tmp /\ ok THEN tmp' = FALSE /\ UNCHANGED unlinkFailed
         ELSE IF tmp THEN unlinkFailed' = TRUE /\ UNCHANGED tmp
         ELSE UNCHANGED <<tmp, unlinkFailed>>
    /\ Return(pendingOut)
    /\ UNCHANGED <<dest, variant, tmpForeign, seen, existed, checked, pendingOut, rowSeen, envV,
                   everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
                   removedForeign, unlinkStall, tmpCallFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* The writer process dies between two steps; temp file and destination stay.
Crash ==
    /\ pc \notin {"start", "done", "crashed"}
    /\ pc' = "crashed"
    /\ UNCHANGED <<fsV, existed, checked, out, pendingOut, rowSeen, envV>> /\ KeepHist
    /\ UNCHANGED witV

-----------------------------------------------------------------------------
(* Environment                                                             *)

\* The lease row is gone, or another holder has it.
\* After the final lease read this needs a stall of the writer.
LoseLease ==
    /\ lease = "active"
    /\ pc \in PostReadPcs => AllowFenceResidual
    /\ \E l \in {"gone", "other"} : lease' = l
    /\ fenceStall' = (fenceStall \/ pc \in ResidualPcs)
    /\ UNCHANGED <<fsV, wV, foreign, everCommitted, selfRemoved, clobberedPost,
                   commitAfterLoss, removedForeign, unlinkStall, unlinkFailed,
                   tmpCallFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* The accepted rollback window: from the identity read that the unlink relies on to the unlink.
RbWindow == IF Proposed THEN {"rb_stat", "rb_close", "rb_unlink"} ELSE {"rb_unlink"}
CanAct == foreign < MaxForeign /\ (pc \in RbWindow => AllowUnlinkResidual)
Label == IF checked THEN "post" ELSE "pre"

ForeignStep(newDest, newVariant) ==
    /\ CanAct
    /\ dest' = newDest /\ variant' = newVariant
    /\ foreign' = foreign + 1
    /\ unlinkStall' = (unlinkStall \/ pc \in RbWindow)
    /\ UNCHANGED <<tmp, tmpForeign, seen, wV, lease, everCommitted, selfRemoved, clobberedPost,
                   commitAfterLoss, fenceStall, removedForeign, unlinkFailed,
                   tmpCallFailed, eexistSeen, linkDone>>
    /\ UNCHANGED witV

\* Create, replace, symlink, mkdir or delete the destination name.
ForeignSetDest == \E nd \in {Label, "sym", "dir", "none"} : nd # dest /\ ForeignStep(nd, variant)
ForeignToggleCaseVariant == ForeignStep(dest, ~variant)

\* M18: another writer renames the destination file aside, and later back.
ForeignPark ==
    /\ parked = "none" /\ dest \in {"ours", "pre", "post"}
    /\ parked' = IF dest = "ours" THEN "ours" ELSE "post"
    /\ ForeignStep("none", variant)
ForeignRestore ==
    /\ parked # "none" /\ dest = "none"
    /\ parked' = "none"
    /\ ForeignStep(parked, variant)

\* Documented exception: another process replaces this save's temp name.
ForeignReplaceTmp ==
    /\ AllowTmpReplace /\ tmp /\ ~tmpForeign /\ CanAct
    /\ tmpForeign' = TRUE /\ foreign' = foreign + 1
    /\ UNCHANGED <<dest, variant, tmp, seen, wV, lease>> /\ KeepHist
    /\ UNCHANGED witV

Finished == pc \in {"done", "crashed"} /\ UNCHANGED vars

Next ==
    \/ /\ \/ FirstCaseCheck \/ FirstLstat
          \/ TmpOpen \/ TmpWrite \/ TmpSync \/ TmpStat \/ TmpClose
          \/ SymlinkCheckBeforeFence \/ CaseCheckBeforeFence \/ SymlinkCheckBeforeCommit
          \/ FenceLook \/ FenceDecide
          \/ CommitRename \/ UnlinkTmp
          \/ EexistFreshStat \/ EexistFreshClose
          \/ TmpLinkCountOpen \/ TmpLinkCountClose \/ EexistUnlinkTmp
          \/ PostCommitCaseCheck \/ RollbackIdentityCheck \/ RbStat \/ RbClose \/ RollbackUnlink
          \/ UnlinkTmpThenReturn \/ Crash
          \/ LoseLease
          \/ ForeignSetDest \/ ForeignToggleCaseVariant \/ ForeignReplaceTmp
          \/ Finished
       /\ UNCHANGED <<parked, opened, refusalSaw, countSawParked>>
    \/ TmpLinkCountStat /\ UNCHANGED <<parked, opened, refusalSaw>>
    \/ (CommitLink \/ EexistIdentityCheck \/ EexistFreshOpen \/ RbOpen) /\ UNCHANGED countSawParked
    \/ (ForeignPark \/ ForeignRestore) /\ UNCHANGED <<opened, refusalSaw, countSawParked>>

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Invariants                                                              *)

TypeOK ==
    /\ pc \in Pcs /\ dest \in Dests /\ variant \in BOOLEAN /\ tmp \in BOOLEAN
    /\ tmpForeign \in BOOLEAN /\ seen \in Dests \cup {"unknown"}
    /\ existed \in BOOLEAN /\ checked \in BOOLEAN /\ lease \in Leases
    /\ rowSeen \in Leases \cup {"none"}
    /\ out \in Outs /\ pendingOut \in Outs /\ foreign \in 0..MaxForeign
    /\ {everCommitted, selfRemoved, clobberedPost, commitAfterLoss, fenceStall,
        removedForeign, unlinkStall, unlinkFailed, tmpCallFailed, eexistSeen,
        linkDone, linuxExtraCall, staleRead} \subseteq BOOLEAN
    /\ linkOut \in LinkOuts /\ occAtLink \in Dests /\ foreignAtLink \in 0..MaxForeign
    /\ parked \in {"none", "ours", "post"} /\ opened \in Dests /\ refusalSaw \in Dests
    /\ countSawParked \in BOOLEAN

Inv_W1_ReportedWriteWasWritten ==
    /\ out \in {"ok", "ambiguous_committed"} => everCommitted
    /\ selfRemoved => out \notin {"ok", "ambiguous_committed"}

\* W2 (contract after M18): a refused save left none of its content under the destination
\* name at the final check behind the refusal: for an EEXIST refusal, its last fresh read;
\* for a rollback refusal, its unlink; otherwise at and after return.
Inv_W2_RefusedWriteLeavesNoContent ==
    out \in {"refused", "refused_held", "busy"} =>
        \/ dest # "ours"
        \* an EEXIST refusal: its last fresh read did not find this save's file
        \/ eexistSeen /\ out = "refused" /\ refusalSaw # "ours"
        \* a rollback refusal: its unlink removed the entry under the name
        \/ out = "refused" /\ (selfRemoved \/ removedForeign)

\* W2a (the former, stronger W2; documented residual at proposed): none of its content is
\* ever under the destination name after the refusal.
Inv_W2a_RefusedWriteLeavesNoContentEver ==
    out \in {"refused", "refused_held", "busy"} => dest # "ours"

\* W2a restricted to a rollback refusal (its unlink removed an entry), so the r3 rollback case
\* cannot be satisfied by the shorter EEXIST-replay trace.
Inv_W2a_RollbackRefusalLeavesNoContentEver ==
    (out = "refused" /\ (selfRemoved \/ removedForeign)) => dest # "ours"

Inv_W3_NoClobberOfConcurrentCreate ==
    clobberedPost => existed

\* Scope check, not a promise: on an existing file the save replaces whatever
\* is there at commit (last writer wins).
Inv_W3s_NoClobberEvenOfExistingFile ==
    ~clobberedPost

Inv_W4_NoCommitAfterLeaseLossBeyondStall ==
    commitAfterLoss => fenceStall

\* W5 (r4): the writer never removes another writer's file.
Inv_W5_NeverRemovesForeignFile ==
    ~removedForeign

\* W5x (r3 and earlier, which roll back by name): only when the other writer acts inside the
\* rollback window, from the identity read's open (lstat before r2) to the unlink.
Inv_W5x_RollbackRemovesForeignOnlyInWindow ==
    removedForeign => unlinkStall

Inv_W6_TempLeftOnlyAfterCrashOrFailure ==
    (tmp /\ pc = "done") => (unlinkFailed \/ tmpCallFailed)

Inv_L1_LinuxCallsAsCc094c7 ==
    ~linuxExtraCall

(* Non-vacuity canaries: each must be violated in its witness case.        *)
\* Another writer's file was under the name when link ran; link answered a
\* real EEXIST; the save refused; that same file is still there at return.
W_ConcurrentCreateRefused ==
    ~(pc = "done" /\ out = "refused" /\ linkOut = "eexist" /\ occAtLink = "post"
      /\ ~linkDone /\ dest = "post" /\ foreign = foreignAtLink /\ ~tmp /\ ~existed)
W_CrashBetweenLinkAndUnlink ==
    ~(pc = "crashed" /\ linkDone /\ dest = "ours" /\ tmp)
W_StalledCommitAfterLeaseLoss ==
    ~(commitAfterLoss /\ fenceStall /\ linkDone)
W_RollbackRemovedOwnFile ==
    ~(pc = "done" /\ out = "refused" /\ selfRemoved)
W_UnlinkResidualReached ==
    ~removedForeign
W_OwnLinkRecoveredAfterEexist ==
    ~(pc = "done" /\ out = "ok" /\ eexistSeen /\ linkDone /\ dest = "ours" /\ ~tmp)
\* A share without hard links: another writer's file was under the name when
\* link ran; link answered EOPNOTSUPP; the save refused; that file is still
\* there at return.
W_UnsupportedLinkRefusedConcurrentCreate ==
    ~(pc = "done" /\ out = "refused_held" /\ ~LinkSupported /\ linkOut = "unsupported"
      /\ occAtLink = "post" /\ ~linkDone /\ dest = "post" /\ foreign = foreignAtLink
      /\ ~existed /\ ~tmp)
\* M02 fix: the rollback unlink removed this save's file and lost the reply;
\* the outcome is unknown.
W_RollbackReplyLostUnknown ==
    ~(pc = "done" /\ out = "failed" /\ selfRemoved)
\* A read returned a stale view, and the save still completed as written.
W_StaleReadThenWritten ==
    ~(pc = "done" /\ out = "ok" /\ staleRead /\ dest = "ours")
\* The lease row went to another holder before the fence read; the fence refused.
W_OtherHolderRefused ==
    ~(pc = "done" /\ out = "busy" /\ rowSeen = "other")
\* r4: a case-ambiguous new file is kept and reported written.
W_CaseAmbiguousKept ==
    ~(pc = "done" /\ out = "ambiguous_committed" /\ ~existed /\ dest = "ours" /\ variant /\ linkDone)
\* M18 fix: our link was parked by another writer after a replayed EEXIST; the save returns
\* an unknown outcome instead of a refusal.
\* M19: an unsupported link is a definite non-commit that the caller holds.
W_UnsupportedHeld == ~(pc = "done" /\ out = "refused_held")
\* The count read itself answered while our link was parked aside (not an earlier read error).
W_ParkedLinkUnknown ==
    ~(pc = "done" /\ out = "failed" /\ eexistSeen /\ countSawParked /\ linkDone)
\* M03: another writer replaced the name after the rollback's open; the descriptor still
\* names this save's file; the unlink then removes the replacement (the accepted window).
W_ReplacedAfterRollbackOpen ==
    ~(removedForeign /\ opened = "ours")
=============================================================================
