---------------------------- MODULE SnapshotStore ----------------------------
(***************************************************************************)
(* Issue #317: blob session storage across two workers and the             *)
(* hydrate / dehydrate / checkpoint / commit / sweep protocol.             *)
(*                                                                         *)
(* One session, two workers ("w1", "w2"), one shared epoch-0 blob          *)
(* (<sessionId>.tar.gz). Store head is "none", "legacy" (version 0), or    *)
(* "versioned" (version >= 1 with ETag and turnKey).                       *)
(*                                                                         *)
(* Probe outcomes for headSnapshot / probeSnapshot:                        *)
(*  - "versioned" / "legacy" (known head)                                  *)
(*  - "absent" (HTTP 404 with Azure error code BlobNotFound)               *)
(*  - "failed" (transient error: 503, timeout, reset)                      *)
(*  - "other404" (HTTP 404 without BlobNotFound, e.g. gateway/container)   *)
(*                                                                         *)
(* Modes:                                                                  *)
(*  - "main": before PR #499 (dehydrate/checkpoint catch probe errors and  *)
(*    upload anyway; any 404 means absent; sweepIdleSessions swallows      *)
(*    probeSnapshot failures with .catch(() => null)).                     *)
(*  - "pr499": items 1 and 2 of #317 (blob-store.ts dehydrate/checkpoint   *)
(*    rethrow probe failures; headSnapshot requires BlobNotFound on 404).  *)
(*  - "item3": plus item 3 of #317 (session-manager.ts sweepIdleSessions   *)
(*    checks _legacyPublishBlocker before probing so dirty/cut unmarked    *)
(*    dirs reclaim locally without probing, and skips clean unmarked dirs  *)
(*    on probe failure without legacy dehydrate). The code of the first    *)
(*    pass.                                                                *)
(*  - "pass2": plus the second pass: the replace or delete of the local    *)
(*    session folder at four sites in blob-store.ts and session-manager.ts *)
(*    first moves the folder away with one rename, so a delete that stops  *)
(*    part-way never leaves a partial folder under the session's name.     *)
(*  - "fix": plus the third pass. (1) One rule for every local folder that *)
(*    is discarded (session-store.ts discardLocalDir): the turn preamble's *)
(*    discard uses it too. (2) Item 4 of #317: the legacy upload of        *)
(*    checkpoint and dehydrate carries the condition of the probe that     *)
(*    allowed it (If-Match on the probed ETag, or If-None-Match "*").      *)
(*    (3) The sweep's reaper takes an old hydrate temp root by one rename  *)
(*    before it deletes it, and a hydrate installs its temp root by one    *)
(*    rename of the same directory entry, so exactly one of the two wins.  *)
(*  - "pr525": plus issue #520 as PR 525 published it (bcca8481): a first  *)
(*    turn (turn index 0) starts a new conversation, so the snapshot that  *)
(*    its start found under the session's id belongs to an earlier use of  *)
(*    the id. The turn removes exactly that snapshot with the store's      *)
(*    conditional delete (discardSnapshot).                                *)
(*  - "d520": plus the fix that this model's first run on "pr525" gave:    *)
(*    the filesystem store's discard throws when it cannot unlink a stored *)
(*    file. Before, it dropped the error and reported a delete.            *)
(*    In these two modes the first modelled turn is a first turn:          *)
(*    InitialHead and InitialLegacyLocal are what an earlier use of the    *)
(*    session id left (content 1), and they are not this session's saved   *)
(*    turns. Store names whose steps the store operations are:             *)
(*      "blob": SessionBlobStore. The discard is a HEAD, a compare with    *)
(*        what the turn's start found (version and turn key) and a DELETE  *)
(*        with If-Match on the ETag of that HEAD.                          *)
(*      "fs": FilesystemSessionStore. The compare and the delete are one   *)
(*        step under its CAS lock. So are a commit's check and write. Its  *)
(*        legacy write checks, under the lock, only that no versioned      *)
(*        snapshot is stored.                                              *)
(*    The steps of a first turn's start are FtTake (the attempt takes the  *)
(*    prompt), FtProbe (the preamble: what is stored, and the restore),    *)
(*    FtRow (the folder of the earlier use is removed; the session's row   *)
(*    says whether a later turn has started), FtDiscardHead and            *)
(*    FtDiscardDelete (blob) or FtDiscardFs (filesystem), and then the     *)
(*    open, which always starts an empty conversation.                     *)
(*                                                                         *)
(* Second pass (hostile environment). Hostile names the transitions that   *)
(* a case turns on; MaxEnvFaults bounds how many times they fire:          *)
(*  - "reply-lost": an upload lands in the store and its reply is lost     *)
(*    (CommitWrite outcome "lost"; LegacyStep outcome "lost").             *)
(*  - "crash": the worker process dies between two steps (CommitWrite      *)
(*    outcome "crash-after-marker"; LegacyDeleteCrash; SwapCrashUnmarked;  *)
(*    SwapCrashAbsent).                                                    *)
(*  - "tear-swap", "tear-extract", "tear-delete", "tear-sweep": a          *)
(*    recursive delete or an in-place extract of the local folder stops    *)
(*    part-way, at one code site each (SwapTear: hydrateSnapshot;          *)
(*    ExtractTear: the legacy hydrate; LegacyDeleteTear: dehydrate;        *)
(*    SweepDeleteTear: sweepIdleSessions). Modes "pass2" and "fix" close   *)
(*    these four.                                                          *)
(*  - "tear-discard": the same for the turn preamble's discard of an       *)
(*    untrusted folder when the store is empty (DiscardTear,               *)
(*    session-lifecycle.ts). Mode "fix" closes it.                         *)
(*  - "stale-probe": other steps may run between a legacy path's probe     *)
(*    and the upload that the probe guarded (item 4 of #317). Without it   *)
(*    the probe and its upload are one step, as in the first pass. In mode *)
(*    "fix" the upload's condition fails when the head changed in between. *)
(*  - "reap": a hydrate outlives the sweep's reap age (one hour). The      *)
(*    hydrate is then three steps: HydrateBegin (download and extract into *)
(*    a temp root), any steps of the other worker, and HydrateInstall. The *)
(*    sweep's reaper may take the temp root in between (ReapRoot). Before  *)
(*    mode "fix" the reaper deletes inside the root in place, its delete   *)
(*    can stop part-way, and the hydrate puts the damaged folder in place. *)
(*    In mode "fix" the reap and the install are renames of one entry: if  *)
(*    the reap was first, the install fails and puts nothing in place.     *)
(*  - "cas-loop" (issue #520): a commit whose condition failed (409 or     *)
(*    412) probes the head again in place and decides again                *)
(*    (commitSnapshot's loop), also when its attempt lost the lock since.  *)
(*    Without it a rejected commit ends, as in the first pass.             *)
(*  - "fs-lock-lost" (filesystem store): the store's CAS lock is taken     *)
(*    away from a holder that stalls for 60 seconds (issue #527). The      *)
(*    discard's compare and its unlinks are then two steps, and the        *)
(*    unlinks have no condition.                                           *)
(*  - "unlink-fail" (filesystem store): an unlink of the discard fails.    *)
(*    The discard throws and the attempt fails. Mode "pr525" (and Fault    *)
(*    "discard-swallow-unlink") dropped the error and reported a delete.   *)
(*  - "key-change": the orchestration sends the first prompt again under a *)
(*    new turn key while an attempt under the first key is still alive     *)
(*    (FtKeyChange). The discard's own-key check tells attempts of one key *)
(*    apart, not two keys of one turn.                                     *)
(* With "reply-lost" and "crash" a first turn's discard also has these     *)
(* outcomes: the DELETE lands and its reply is lost (the storage client    *)
(* sends it again with the same condition, or the attempt fails), and the  *)
(* process dies between any two steps of the first turn's start (FtCrash). *)
(*                                                                         *)
(* A local folder is trusted by the turn preamble when it has no turn      *)
(* sentinel and has the layout anchor (workspace.yaml). A partial folder   *)
(* (localTorn) keeps or loses its sentinel, its marker and its anchor      *)
(* independently.                                                          *)
(*                                                                         *)
(* Discharges RuntimeLoss assumption that the store head is known on every *)
(* probe and TurnCommit assumption of the snapshot-store CAS contract.     *)
(*                                                                         *)
(* Not modelled: epoch >= 1 blobs (versioned-only); multi-session          *)
(* interference; two processes that share one local session folder (each   *)
(* worker has its own folder; only the reaper reaches into another         *)
(* process's temp root); wall-clock eviction timers (the reap age is a     *)
(* step that may fire, not a clock); two legacy copies with different      *)
(* content (last writer wins); the in-place retry loops (commitSnapshot's CAS  *)
(* loop without the hostile kind "cas-loop", _dehydrateUnlocked's store    *)
(* retries: a later step probes again);                                    *)
(* the explicit session reset, the epoch reset and the session delete      *)
(* (they discard the folder by the same rule; their store delete has no    *)
(* condition);                                                             *)
(* turns of builds before the lifecycle protocol (a legacy blob            *)
(* changes only by a legacy upload of a local folder); a partial folder    *)
(* left by the restore of a turn's own commit (CommitProbe idempotent      *)
(* branch) or by the sweep's delete of a stale unmarked folder (its        *)
(* remainder is never trusted while the head is versioned); a local folder *)
(* lost with the disk at a crash (as WorkerExit without LocalSurvivesExit);*)
(* the sweep's candidate list after a restart (the model lets the sweep    *)
(* run at once; in the code a turn's run-turn lock must touch the session  *)
(* first, and a failed preamble probe after that touch gives this state);  *)
(* the FilesystemSessionStore's own steps (same contract, same local-      *)
(* folder rule; no network outcomes; its legacy write and the check that   *)
(* allows it are one step under its CAS lock, where the blob store uses a  *)
(* condition; two legacy writers there are last-writer-wins) in the modes   *)
(* before "d520".                                                          *)
(* Fused steps in modes "pr525" and "d520", as in StartTurn: FtProbe is    *)
(* the probe, the decision and the restore; FtRow is the folder removal    *)
(* and the row read (nothing reads that worker's folder in between); each  *)
(* outcome of the discard goes straight on to FtEnter, which is the open,  *)
(* the sentinel and the row's turn start (the open reads nothing in the    *)
(* store, and a later turn can start in between only after this attempt    *)
(* lost its lock, which FtEnter treats the same way). A filesystem commit  *)
(* is one step: its check and its write are inside the CAS lock, and its   *)
(* commit point is one rename, so a reader without the lock sees the store *)
(* before or after it.                                                     *)
(*                                                                         *)
(* Not modelled in modes "pr525" and "d520":                               *)
(*  - the gap between the preamble's probe and its download                *)
(*    (TurnConsistency finding F1), and a restore of this turn's own save  *)
(*    that degrades to a rerun (a cancelled result of an older build, an   *)
(*    unreadable commit file): the discard refuses a snapshot under the    *)
(*    turn's own key before any store call, and the rerun's save follows   *)
(*    that snapshot;                                                       *)
(*  - the orchestration's side of a key change (TurnConsistency findings   *)
(*    F16 and F18; here it is the hostile kind "key-change");              *)
(*  - a turn that counts and saves nothing (a stopped turn), and with it   *)
(*    a later turn that trusts a leftover folder (finding F17);            *)
(*  - a deleted session row (the discard is skipped, as for a later turn); *)
(*    a worker without the session catalog (Fault "discard-no-row-check"); *)
(*    an attempt of an orchestration version without turn control (no      *)
(*    stale check at its turn start); an attempt of the earlier use that   *)
(*    still runs after the session id is used again;                       *)
(*  - a store without the optional discardSnapshot (nothing is discarded); *)
(*    a HEAD answer without an ETag (the discard deletes nothing);         *)
(*  - the blob store's meta.json mirror and size cache (informational);    *)
(*  - three or more holders of a clean folder of the earlier use: with     *)
(*    them an upload whose probe found nothing stored can be older than a  *)
(*    discard and still meet its condition (the store was empty, held a    *)
(*    second upload, and is empty again). Two workers cannot reach it; it  *)
(*    is one more way of Inv_DiscardedStaysGone's finding;                 *)
(*  - a session of an older build that saves only old-format snapshots     *)
(*    (here every old-format snapshot is a copy of the earlier use);       *)
(*  - filesystem store: an epoch >= 1 chain (the discard unlinks the same  *)
(*    two files there), a metadata file that cannot be read (the           *)
(*    discard's lenient read), a CAS lock that cannot be taken within its  *)
(*    10 seconds (the discard throws: as FtCrash before the delete), a     *)
(*    lost CAS lock in the commit and in the legacy write (issue #527; the *)
(*    model has it for the discard only), and the return value of a        *)
(*    discard after a lost lock (it is true also when nothing was there).  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    InitialHead,        \* "none", "legacy", "versioned"
    InitialLegacyLocal, \* TRUE: w1 starts with an unmarked clean legacy-only local folder
    MaxCommits,         \* maximum new versioned turns committed (1..2)
    AllowLockLoss,      \* TRUE: at most one lock loss so both workers hold local folders
    AllowStorageFault,  \* TRUE: probes may return "failed" or "other404"
    PermanentOutage,    \* TRUE: every probe returns "failed" or "other404"
    LocalSurvivesExit,  \* TRUE: worker-local folder survives process exit after drain
    Mode,               \* "main", "pr499", "item3", "pass2", "fix", "pr525", "d520"
    Fault,              \* "none", "fail-open-dehydrate", "fail-open-checkpoint",
                        \* "any-404-absent", "swallow-sweep-probe",
                        \* "no-cas-condition", "hydrate-uncommitted",
                        \* "torn-local-replace", "legacy-no-condition",
                        \* "reap-in-place", "discard-no-compare",
                        \* "discard-no-etag", "discard-no-row-check",
                        \* "discard-swallow-unlink"
    Hostile,            \* subset of HostileKinds
    MaxEnvFaults,       \* 0..2: how many hostile transitions may fire
    Store,              \* "blob", "fs": whose steps the store operations are
    Proposed            \* "none", or one proposed fix that is not in the code:
                        \* "found-etag", "fs-legacy-bound", "first-base-0",
                        \* "commit-no-head"

TearKinds == {"tear-swap", "tear-extract", "tear-delete", "tear-sweep"}
HostileKinds == {"reply-lost", "crash", "tear-discard", "stale-probe", "reap",
                 "cas-loop", "fs-lock-lost", "unlink-fail", "key-change"} \cup TearKinds

ASSUME InitialHead \in {"none", "legacy", "versioned"}
ASSUME InitialLegacyLocal \in BOOLEAN
ASSUME MaxCommits \in 1..2
ASSUME AllowLockLoss \in BOOLEAN /\ AllowStorageFault \in BOOLEAN
ASSUME PermanentOutage \in BOOLEAN /\ LocalSurvivesExit \in BOOLEAN
ASSUME Mode \in {"main", "pr499", "item3", "pass2", "fix", "pr525", "d520"}
ASSUME Fault \in {
    "none", "fail-open-dehydrate", "fail-open-checkpoint",
    "any-404-absent", "swallow-sweep-probe",
    "no-cas-condition", "hydrate-uncommitted", "torn-local-replace",
    "legacy-no-condition", "reap-in-place",
    "discard-no-compare", "discard-no-etag", "discard-no-row-check",
    "discard-swallow-unlink"
}
ASSUME Hostile \subseteq HostileKinds
ASSUME MaxEnvFaults \in 0..2
ASSUME Store \in {"blob", "fs"}
ASSUME Proposed \in {"none", "found-etag", "fs-legacy-bound", "first-base-0", "commit-no-head"}
\* The filesystem store has no network outcomes, and its steps are modelled for issue #520 only.
ASSUME Store = "fs" =>
    /\ Mode \in {"pr525", "d520"} /\ ~AllowStorageFault /\ ~PermanentOutage
    /\ Hostile \cap {"reply-lost", "cas-loop"} = {}
ASSUME Store = "blob" => Hostile \cap {"fs-lock-lost", "unlink-fail"} = {}
ASSUME "key-change" \in Hostile => Mode \in {"pr525", "d520"}
ASSUME (Fault \in {"discard-no-compare", "discard-no-etag", "discard-no-row-check", "discard-swallow-unlink"}
        \/ Proposed # "none")
    => Mode \in {"pr525", "d520"}

Workers == {"w1", "w2"}
InitVer == IF InitialHead = "versioned" THEN 1 ELSE 0
InitEtag == IF InitialHead = "none" THEN 0 ELSE 1
InitContent == IF InitialHead = "none" THEN 0 ELSE 1
MaxVer == InitVer + MaxCommits
MaxStarts == MaxCommits + 1
MaxContent == 1 + MaxStarts + 1
MaxLegacyOps == 1
MaxSweeps == 2
MaxEtag == InitEtag + MaxStarts + MaxLegacyOps + (2 * MaxSweeps) + 2 + MaxEnvFaults

AfterPr499 == Mode \in {"pr499", "item3", "pass2", "fix", "pr525", "d520"}
FailClosedDehydrate == AfterPr499 /\ Fault # "fail-open-dehydrate"
FailClosedCheckpoint == AfterPr499 /\ Fault # "fail-open-checkpoint"
Strict404 == AfterPr499 /\ Fault # "any-404-absent"
FailClosedSweep == Mode \in {"item3", "pass2", "fix", "pr525", "d520"} /\ Fault # "swallow-sweep-probe"
CasEnabled == Fault # "no-cas-condition"
\* Second pass: the local folder is replaced or deleted through one rename (four sites).
AtomicLocal == Mode \in {"pass2", "fix", "pr525", "d520"} /\ Fault # "torn-local-replace"
\* Third pass: the turn preamble's discard goes through the same rename (one helper for all sites).
AtomicDiscard == Mode \in {"fix", "pr525", "d520"} /\ Fault # "torn-local-replace"
\* Third pass, item 4: a legacy upload carries the condition of its probe.
CondLegacy == Mode \in {"fix", "pr525", "d520"} /\ Fault # "legacy-no-condition"
\* Third pass: the reaper takes a hydrate temp root by one rename before it deletes it.
ReapByRename == Mode \in {"fix", "pr525", "d520"} /\ Fault # "reap-in-place"
\* Issue #520: the first modelled turn is a first turn, and it discards the snapshot of an earlier use.
D520 == Mode \in {"pr525", "d520"}
\* This pass's fix: the filesystem store's discard throws when an unlink fails.
UnlinkThrows == Mode = "d520" /\ Fault # "discard-swallow-unlink"
\* The content that an earlier use of the session id left. It is not a saved turn of this session.
Earlier == IF D520 THEN {1} ELSE {}
Fs == Store = "fs"
\* The first turn's second key (hostile "key-change"), and the turn that a key belongs to.
AltKey == MaxCommits + 1
TurnOf(k) == IF k = AltKey THEN 1 ELSE k

VARIABLES
    \* store
    storeHead,          \* "none", "legacy", "versioned"
    storeVer,           \* 0..MaxVer
    storeEtag,          \* 0..MaxEtag
    storeContent,       \* 0..MaxContent
    storeTurnKey,       \* 0..MaxCommits
    storeTorn,          \* BOOLEAN: the blob was built from a partial folder
    \* worker
    wPhase,             \* [Workers -> Phases]
    wProbeRes,          \* [Workers -> ProbeResults] (the probe a later step acts on)
    wDraining,          \* [Workers -> BOOLEAN]
    \* worker-local session folder
    localDir,           \* [Workers -> BOOLEAN]
    localContent,       \* [Workers -> 0..MaxContent]
    localMarker,        \* [Workers -> 0..MaxVer] (0 = no marker)
    localHash,          \* [Workers -> 0..MaxContent] (the content hash that the marker records; 0 = none)
    localDirty,         \* [Workers -> BOOLEAN] (turn sentinel present)
    localTorn,          \* [Workers -> {"no", "anchor", "noanchor"}] (partial folder, with or without workspace.yaml)
    \* a turn's commit context
    wBaseVer,           \* [Workers -> 0..MaxVer]
    wTurnKey,           \* [Workers -> 0..MaxCommits]
    wCondKind,          \* [Workers -> {"none", "ifNoneMatch", "ifMatch"}] (also the condition of a legacy path's probe)
    wCondEtag,          \* [Workers -> 0..MaxEtag]
    wNextVer,           \* [Workers -> 0..MaxVer]
    lastHydrated,       \* [Workers -> 0..MaxContent]
    \* a slow hydrate's temp root (hostile "reap")
    hydRoot,            \* [Workers -> {"none", "live", "taken", "damaged"}]
    hydContent,         \* [Workers -> 0..MaxContent] (the head's content that was downloaded)
    hydVer,             \* [Workers -> 0..MaxVer] (the head's version that was downloaded; 0 = legacy)
    hydTorn,            \* [Workers -> BOOLEAN] (the downloaded blob was built from a partial folder)
    \* orchestration and bounds
    lockOwner,          \* Workers \cup {"none"}
    nextTurn,           \* 1..(MaxCommits + 1)
    lockLosses,         \* 0..1
    turnStarts,         \* 0..MaxStarts
    legacyOps,          \* 0..MaxLegacyOps
    sweepCount,         \* 0..MaxSweeps
    envFaults,          \* 0..MaxEnvFaults
    \* history (read by no guard)
    committedContents,  \* SUBSET (1..MaxContent): content a hydrate may return
    saved,              \* SUBSET (1..MaxContent): content the store held as a full copy
    everVersioned,      \* BOOLEAN
    maxCommittedVer,    \* 0..MaxVer
    maxCommittedContent,\* 0..MaxContent
    basis,              \* [0..MaxContent -> SUBSET (1..MaxContent)]: the saved content a content builds on, and itself
    landedKeys,         \* SUBSET (1..MaxCommits): turn keys with a commit in the store
    gh,                 \* ghost flags
    \* issue #520: a first turn's attempt (modes "pr525" and "d520")
    wFoundKind,         \* [Workers -> {"none", "legacy", "versioned"}] (the stored snapshot that the attempt's start found)
    wFoundVer,          \* [Workers -> 0..MaxVer] (its version; 0 = legacy)
    wFoundKey,          \* [Workers -> 0..MaxCommits] (its turn key; 0 = none, or a key of the earlier use)
    wFoundEtag,         \* [Workers -> 0..MaxEtag] (its ETag. The code does not keep it: read by a check and by Proposed "found-etag")
    wNewC,              \* [Workers -> 0..MaxContent] (the content id of the conversation that the attempt creates)
    turnHigh,           \* 0..MaxCommits (the session row's turn high mark: the highest turn index that started)
    firstKey            \* 1 or AltKey (the turn key that the orchestration sends with the first prompt)

store == <<storeHead, storeVer, storeEtag, storeContent, storeTurnKey, storeTorn>>
local == <<localDir, localContent, localMarker, localHash, localDirty, localTorn>>
commitCtx == <<wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer>>
counters == <<lockLosses, turnStarts, legacyOps, sweepCount, envFaults>>
history == <<committedContents, saved, everVersioned, maxCommittedVer, maxCommittedContent, basis, landedKeys>>
hydr == <<hydRoot, hydContent, hydVer, hydTorn>>
histNoBasis == <<committedContents, saved, everVersioned, maxCommittedVer, maxCommittedContent, landedKeys>>
found == <<wFoundKind, wFoundVer, wFoundKey, wFoundEtag, wNewC>>
d520 == <<found, turnHigh, firstKey>>

vars == <<
    store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, hydr,
    lockOwner, nextTurn, counters, history, gh, d520
>>

ProbedPhases == {"ckpt_probed", "deh_probed", "sweep_ckpt_probed", "sweep_deh_probed"}
DeletePhases == {"deh_delete", "sweep_deh_delete"}
HydPhases == {"hyd_swap", "hyd_extract"}
\* A first turn's attempt before its body (issue #520).
FtPhases == {"ft_taken", "ft_found", "ft_discard", "ft_delete", "ft_delete_retry"}
Phases == {
    "idle", "turn_running", "commit_probed", "commit_loop",
    "sweep_probed", "sweep_ckpt", "sweep_deh",
    "draining", "exited"
} \cup ProbedPhases \cup DeletePhases \cup HydPhases \cup FtPhases
ProbeResults == {"none", "versioned", "legacy", "absent", "failed", "other404"}

KnownProbe(h) ==
    CASE h = "none" -> "absent"
      [] h = "legacy" -> "legacy"
      [] OTHER -> "versioned"

ProbeOutcomes(h) ==
    IF PermanentOutage THEN {"failed", "other404"}
    ELSE IF AllowStorageFault THEN {KnownProbe(h), "failed", "other404"}
    ELSE {KnownProbe(h)}

ProbeThrows(p) == p = "failed" \/ (p = "other404" /\ Strict404)
ResolvedProbe(p) == IF p = "other404" /\ ~Strict404 THEN "absent" ELSE p
Add404(p) == IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {}
OutageFlag == IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {}

Max2(a, b) == IF a >= b THEN a ELSE b

HostileOn(k) == k \in Hostile /\ envFaults < MaxEnvFaults

\* The saved content that the store's blob holds.
StoreBasis == IF storeHead = "none" \/ storeTorn THEN {} ELSE basis[storeContent]
\* A write that puts content with basis nb over the blob drops saved content.
\* The content of an earlier use (issue #520) is not saved content of this session.
WentBack(nb) == IF ~((StoreBasis \ Earlier) \subseteq nb) THEN {"storeWentBack"} ELSE {}
\* Issue #520: w's legacy probe is older than a first turn's discard that landed since (a flag in gh).
OldFlag(w) == IF w = "w1" THEN "probeOld-w1" ELSE "probeOld-w2"
ProbesNowOld == {OldFlag(v) : v \in {x \in Workers : wPhase[x] \in ProbedPhases}}
\* The orchestration lock after a step of w that ends its attempt.
Release(w) == IF lockOwner = w THEN "none" ELSE lockOwner

\* session-lifecycle.ts runTurnPreamble: localTrusted (no sentinel, layout anchor present).
Trusted(w) == localDir[w] /\ ~localDirty[w] /\ localTorn[w] # "noanchor"
\* The warm fast path for resolved probe rp. For a versioned head the marker must name the
\* head's version and content hash. The hash is the marker's record, not a hash of the files.
Warm(w, rp) ==
    /\ Trusted(w)
    /\ \/ rp \in {"absent", "legacy"}
       \/ (rp = "versioned" /\ localMarker[w] = storeVer /\ localHash[w] = storeContent)

\* A delete or replace of w's folder drops a clean, whole copy that the store does not hold.
DeleteFlags(w) ==
    IF localDir[w] /\ ~localDirty[w] /\ localTorn[w] = "no"
       /\ ~((basis[localContent[w]] \ Earlier) \subseteq StoreBasis)
    THEN (IF storeHead = "versioned" THEN {"staleCopyDeleted"} ELSE {"onlyCopyDeleted"})
    ELSE {}

SetLocal(w, c, m, h, d) ==
    /\ localDir' = [localDir EXCEPT ![w] = TRUE]
    /\ localContent' = [localContent EXCEPT ![w] = c]
    /\ localMarker' = [localMarker EXCEPT ![w] = m]
    /\ localHash' = [localHash EXCEPT ![w] = h]
    /\ localDirty' = [localDirty EXCEPT ![w] = d]
    /\ localTorn' = [localTorn EXCEPT ![w] = "no"]

ClearLocal(w) ==
    /\ localDir' = [localDir EXCEPT ![w] = FALSE]
    /\ localContent' = [localContent EXCEPT ![w] = 0]
    /\ localMarker' = [localMarker EXCEPT ![w] = 0]
    /\ localHash' = [localHash EXCEPT ![w] = 0]
    /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
    /\ localTorn' = [localTorn EXCEPT ![w] = "no"]

\* A recursive delete of w's folder stopped part-way: the sentinel, the marker and the
\* layout anchor each survive or not.
TearLocal(w) ==
    \E a \in {"anchor", "noanchor"}, keepSentinel \in BOOLEAN, keepMarker \in BOOLEAN :
        /\ localTorn' = [localTorn EXCEPT ![w] = a]
        /\ localDirty' = [localDirty EXCEPT ![w] = localDirty[w] /\ keepSentinel]
        /\ localMarker' = [localMarker EXCEPT ![w] = IF keepMarker THEN localMarker[w] ELSE 0]
        /\ localHash' = [localHash EXCEPT ![w] = IF keepMarker THEN localHash[w] ELSE 0]
        /\ UNCHANGED <<localDir, localContent>>

PutLegacy(c, torn) ==
    /\ storeHead' = "legacy"
    /\ storeVer' = 0
    /\ storeEtag' = storeEtag + 1
    /\ storeContent' = c
    /\ storeTurnKey' = 0
    /\ storeTorn' = torn

Bump(ll, ts, lo, sc, ef) ==
    /\ lockLosses' = lockLosses + ll
    /\ turnStarts' = turnStarts + ts
    /\ legacyOps' = legacyOps + lo
    /\ sweepCount' = sweepCount + sc
    /\ envFaults' = envFaults + ef

Init ==
    /\ storeHead = InitialHead
    /\ storeVer = InitVer
    /\ storeEtag = InitEtag
    /\ storeContent = InitContent
    /\ storeTurnKey = 0
    /\ storeTorn = FALSE
    /\ wPhase = [w \in Workers |-> "idle"]
    /\ wProbeRes = [w \in Workers |-> "none"]
    /\ wDraining = [w \in Workers |-> FALSE]
    /\ localDir = [w \in Workers |-> (w = "w1" /\ InitialLegacyLocal)]
    /\ localContent = [w \in Workers |-> IF w = "w1" /\ InitialLegacyLocal THEN 1 ELSE 0]
    /\ localMarker = [w \in Workers |-> 0]
    /\ localHash = [w \in Workers |-> 0]
    /\ localDirty = [w \in Workers |-> FALSE]
    /\ localTorn = [w \in Workers |-> "no"]
    /\ wBaseVer = [w \in Workers |-> 0]
    /\ wTurnKey = [w \in Workers |-> 0]
    /\ wCondKind = [w \in Workers |-> "none"]
    /\ wCondEtag = [w \in Workers |-> 0]
    /\ wNextVer = [w \in Workers |-> 0]
    /\ lastHydrated = [w \in Workers |-> 0]
    /\ hydRoot = [w \in Workers |-> "none"]
    /\ hydContent = [w \in Workers |-> 0]
    /\ hydVer = [w \in Workers |-> 0]
    /\ hydTorn = [w \in Workers |-> FALSE]
    /\ lockOwner = "none"
    /\ nextTurn = 1
    /\ lockLosses = 0
    /\ turnStarts = 0
    /\ legacyOps = 0
    /\ sweepCount = 0
    /\ envFaults = 0
    /\ committedContents =
        (IF InitialHead # "none" THEN {InitContent} ELSE {})
        \cup (IF InitialLegacyLocal THEN {1} ELSE {})
    \* Issue #520: the initial head is the snapshot of an earlier use, not a saved turn of this session.
    /\ saved = IF InitialHead # "none" /\ ~D520 THEN {InitContent} ELSE {}
    /\ everVersioned = (InitialHead = "versioned" /\ ~D520)
    /\ maxCommittedVer = IF D520 THEN 0 ELSE InitVer
    /\ maxCommittedContent = IF InitialHead = "versioned" /\ ~D520 THEN InitContent ELSE 0
    /\ basis = [c \in 0..MaxContent |-> IF c = 1 THEN {1} ELSE {}]
    /\ landedKeys = {}
    /\ gh = {}
    /\ wFoundKind = [w \in Workers |-> "none"]
    /\ wFoundVer = [w \in Workers |-> 0]
    /\ wFoundKey = [w \in Workers |-> 0]
    /\ wFoundEtag = [w \in Workers |-> 0]
    /\ wNewC = [w \in Workers |-> 0]
    /\ turnHigh = 0
    /\ firstKey = 1

HydrateFlags ==
    (IF storeContent \notin committedContents THEN {"hydratedUncommitted"}
     ELSE IF storeHead = "versioned" THEN {"hydratedCommitted"} ELSE {})
    \cup (IF storeTorn THEN {"hydratedTorn"} ELSE {})

(* A hydrate outside a turn on an idle worker: the legacy hydrateSession   *)
(* activity (blob-store.ts hydrate), or a preamble that only reconciles    *)
(* (hydrateSnapshot, session-lifecycle.ts resolveFromStore).               *)
Hydrate(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w
    /\ \/ /\ Fault # "hydrate-uncommitted"
          /\ ~PermanentOutage /\ storeHead # "none"
          /\ \/ ~localDir[w] \/ localContent[w] # storeContent \/ localTorn[w] # "no"
             \/ (storeHead = "versioned" /\ localMarker[w] # storeVer)
          /\ SetLocal(w, storeContent, IF storeHead = "versioned" THEN storeVer ELSE 0,
                      IF storeHead = "versioned" THEN storeContent ELSE 0, FALSE)
          /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
          /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w)
       \/ /\ Fault = "hydrate-uncommitted"
          /\ localDir[w] /\ localDirty[w] /\ localContent[w] \notin committedContents
          /\ lastHydrated' = [lastHydrated EXCEPT ![w] = localContent[w]]
          /\ gh' = gh \cup {"hydratedUncommitted"}
          /\ UNCHANGED local
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lockOwner, nextTurn, counters, history>>

(* Start a turn on worker w under the orchestration lock                   *)
(* (session-lifecycle.ts runTurnPreamble, then the turn sentinel).         *)
(* The preamble probes the head. A failed probe fails the activity. The    *)
(* store bearing this turn's key restores that commit and runs no body.    *)
(* Otherwise the turn starts warm on a trusted local folder, on the        *)
(* hydrated head, or fresh, and writes the dirty turn sentinel.            *)
StartTurn(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner = "none"
    /\ nextTurn <= MaxCommits
    \* Issue #520: the first turn starts through FtTake and the steps after it.
    /\ ~(D520 /\ nextTurn = 1)
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ turnStarts < MaxStarts
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated,
                           lockOwner, nextTurn, counters, history, turnHigh, firstKey>>
        ELSE
            LET rp == ResolvedProbe(p) IN
            IF rp = "versioned" /\ storeTurnKey = nextTurn THEN
                \* recoverAlreadyCommitted: an earlier attempt of this turn committed.
                /\ SetLocal(w, storeContent, storeVer, storeContent, FALSE)
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                /\ nextTurn' = nextTurn + 1
                /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w) \cup {"recoveredCommitted"}
                /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lockOwner, counters, history, turnHigh, firstKey>>
            ELSE
                LET warm == Warm(w, rp)
                    hydrate == ~warm /\ rp # "absent"
                    baseV == IF warm THEN localMarker[w]
                             ELSE IF rp = "versioned" THEN storeVer ELSE 0
                    \* The marker stays as it is on a warm start; a hydrate writes it; a fresh start has none.
                    baseH == IF warm THEN localHash[w]
                             ELSE IF rp = "versioned" THEN storeContent ELSE 0
                    newC == 2 + turnStarts
                    baseBasis ==
                        IF warm THEN (IF localTorn[w] = "no" THEN basis[localContent[w]] ELSE {})
                        ELSE IF hydrate THEN StoreBasis
                        ELSE {}
                    warmFlags ==
                        IF warm THEN
                            (IF localTorn[w] # "no" THEN {"turnOnTorn"} ELSE {})
                            \cup (IF localContent[w] \notin committedContents THEN {"turnOnUnsaved"} ELSE {})
                        ELSE {}
                IN
                /\ turnStarts < MaxStarts
                /\ lockOwner' = w
                /\ wPhase' = [wPhase EXCEPT ![w] = "turn_running"]
                /\ wBaseVer' = [wBaseVer EXCEPT ![w] = baseV]
                /\ wTurnKey' = [wTurnKey EXCEPT ![w] = nextTurn]
                /\ SetLocal(w, newC, baseV, baseH, TRUE)
                /\ lastHydrated' = IF hydrate THEN [lastHydrated EXCEPT ![w] = storeContent] ELSE lastHydrated
                /\ basis' = [basis EXCEPT ![newC] = baseBasis \cup {newC}]
                /\ Bump(0, 1, 0, 0, 0)
                \* The turn's start writes the session row's turn high mark (session-proxy.ts, cms turnStart)
                \* after the preamble and before the body: a later turn has started before it saves.
                /\ turnHigh' = IF D520 THEN Max2(turnHigh, nextTurn - 1) ELSE turnHigh
                /\ gh' = gh \cup Add404(p) \cup warmFlags
                     \cup (IF hydrate THEN HydrateFlags ELSE {})
                     \cup (IF ~warm THEN DeleteFlags(w) ELSE {})
                /\ UNCHANGED <<store, wProbeRes, wDraining, wCondKind, wCondEtag, wNextVer, nextTurn,
                               committedContents, saved, everVersioned, maxCommittedVer,
                               maxCommittedContent, landedKeys>>

(* Bounded lock loss while w is running or between CommitProbe and         *)
(* CommitWrite: releases the orchestration lock so the other worker can    *)
(* run while w still holds its local folder (or its prepared commit).      *)
LockLoss(w) ==
    /\ AllowLockLoss /\ lockLosses < 1 /\ lockOwner = w
    \* Issue #520: also before the body of a first turn, and in the commit's loop. That attempt goes on.
    /\ wPhase[w] \in {"turn_running", "commit_probed", "commit_loop"} \cup FtPhases
    /\ lockOwner' = "none"
    /\ Bump(1, 0, 0, 0, 0)
    /\ wPhase' = IF wPhase[w] = "turn_running"
                 THEN [wPhase EXCEPT ![w] = "idle"]   \* attempt aborted before commit; local dir stays
                 ELSE wPhase                           \* the prepared conditional PUT may still race
    /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, nextTurn, history, gh>>

(* commitSnapshot step 1: HEAD probe + version/idempotency check.          *)
\* Proposed "commit-no-head": a first turn's commit says that it expects no stored snapshot. A stored snapshot
\* under its own turn key is adopted, any other one is a conflict, and nothing stored commits at base + 1.
NoHead(w) == Proposed = "commit-no-head" /\ D520 /\ TurnOf(wTurnKey[w]) = 1
Reprobed(w) == IF wPhase[w] = "commit_loop" THEN {"casReprobed"} ELSE {}

CommitProbe(w) ==
    \* "commit_loop": the loop of commitSnapshot probes again after a failed condition (hostile "cas-loop").
    /\ \/ (wPhase[w] = "turn_running" /\ lockOwner = w)
       \/ wPhase[w] = "commit_loop"
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            \* Transient probe failure: abort commit, keep local dir, release lock.
            /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
            /\ lockOwner' = Release(w)
            /\ gh' = gh \cup Reprobed(w) \cup OutageFlag
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, nextTurn, counters, history>>
        ELSE
            LET rp == ResolvedProbe(p) IN
            IF rp = "versioned" /\ storeTurnKey = wTurnKey[w] /\ (storeVer = wBaseVer[w] + 1 \/ NoHead(w)) THEN
                \* Idempotent retry: already committed under this turnKey; restore, never replay.
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = Release(w)
                /\ SetLocal(w, storeContent, storeVer, storeContent, FALSE)
                /\ nextTurn' = IF TurnOf(wTurnKey[w]) = nextTurn THEN nextTurn + 1 ELSE nextTurn
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                /\ gh' = gh \cup Reprobed(w) \cup Add404(p) \cup HydrateFlags
                /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, counters, history>>
            ELSE IF rp # "absent" /\ (storeVer # wBaseVer[w] \/ NoHead(w)) THEN
                \* SnapshotConflictError: store head moved away from baseVersion.
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = Release(w)
                /\ gh' = gh \cup Reprobed(w) \cup Add404(p)
                /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, nextTurn, counters, history>>
            ELSE
                \* Prepare conditional PUT: ifNoneMatch "*" when absent, else ifMatch ETag.
                /\ wPhase' = [wPhase EXCEPT ![w] = "commit_probed"]
                /\ wCondKind' = [wCondKind EXCEPT ![w] = IF rp = "absent" THEN "ifNoneMatch" ELSE "ifMatch"]
                /\ wCondEtag' = [wCondEtag EXCEPT ![w] = IF rp = "absent" THEN 0 ELSE storeEtag]
                /\ wNextVer' = [wNextVer EXCEPT ![w] = IF rp = "absent" THEN wBaseVer[w] + 1 ELSE storeVer + 1]
                /\ gh' = gh \cup Reprobed(w) \cup Add404(p)
                /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, lastHydrated,
                               lockOwner, nextTurn, counters, history>>

(* commitSnapshot step 2: conditional Put Blob, then the marker and the    *)
(* sentinel (session-lifecycle.ts commitTurnSnapshot).                     *)
(* Simplification: on 409/412 rejection, returns to idle instead of        *)
(* looping in-place up to COMMIT_MAX_ATTEMPTS; store state is untouched.   *)
(* Outcomes of a write that lands: "ack"; "lost" (the reply is lost: the   *)
(* caller sees a failure and either retries in place, or gives up, which   *)
(* is also a crash before the marker); "crash-after-marker" (the marker    *)
(* is written, the sentinel is not cleared).                               *)
CommitWrite(w) ==
    /\ wPhase[w] = "commit_probed"
    /\ LET condOK ==
            \/ (wCondKind[w] = "ifNoneMatch" /\ storeHead = "none")
            \/ (wCondKind[w] = "ifMatch" /\ storeHead # "none" /\ storeEtag = wCondEtag[w])
       IN
       IF ~condOK /\ CasEnabled THEN
           \* 409/412 precondition failed: reject write, store untouched.
           /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
           /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
           /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
           /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, lastHydrated,
                          nextTurn, history>>
           /\ \/ /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                 /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
                 /\ gh' = gh \cup {"casRejected"}
                 /\ UNCHANGED counters
              \/ \* commitSnapshot's loop: probe the head again and decide again, in place
                 /\ HostileOn("cas-loop")
                 /\ wPhase' = [wPhase EXCEPT ![w] = "commit_loop"]
                 /\ gh' = gh \cup {"casRejected", "casLooped"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED lockOwner
       ELSE
           LET nv == wNextVer[w]
               nc == localContent[w]
               regressed == everVersioned /\ (nv < maxCommittedVer \/ (nv = maxCommittedVer /\ nc # maxCommittedContent))
               casFault == ~condOK /\ ~CasEnabled
               landFlags ==
                    (IF regressed THEN {"versionedRegressed"} ELSE {})
                    \cup (IF casFault THEN {"casOverwrite"} ELSE {})
                    \cup WentBack(basis[nc])
                    \cup (IF wTurnKey[w] \in landedKeys THEN {"turnSavedTwice"} ELSE {})
           IN
           /\ storeHead' = "versioned"
           /\ storeVer' = nv
           /\ storeEtag' = storeEtag + 1
           /\ storeContent' = nc
           /\ storeTurnKey' = wTurnKey[w]
           /\ storeTorn' = FALSE
           /\ everVersioned' = TRUE
           /\ maxCommittedVer' = Max2(maxCommittedVer, nv)
           /\ maxCommittedContent' = IF nv > maxCommittedVer THEN nc ELSE maxCommittedContent
           /\ committedContents' = committedContents \cup {nc}
           /\ saved' = saved \cup {nc}
           /\ landedKeys' = landedKeys \cup {wTurnKey[w]}
           /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
           /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
           /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
           /\ UNCHANGED <<wProbeRes, wDraining, wBaseVer, wTurnKey, lastHydrated, basis>>
           /\ \/ \* "ack"
                 /\ SetLocal(w, nc, nv, nc, FALSE)
                 /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                 /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
                 /\ nextTurn' = IF TurnOf(wTurnKey[w]) = nextTurn THEN nextTurn + 1 ELSE nextTurn
                 /\ gh' = gh \cup landFlags
                 /\ UNCHANGED counters
              \/ \* "lost", retried in place (commitTurnSnapshot's transient retry)
                 /\ HostileOn("reply-lost") /\ lockOwner = w
                 /\ wPhase' = [wPhase EXCEPT ![w] = "turn_running"]
                 /\ gh' = gh \cup landFlags \cup {"commitReplyLost"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED <<local, lockOwner, nextTurn>>
              \/ \* "lost", given up: the activity fails (or the process died before the marker)
                 /\ (HostileOn("reply-lost") \/ HostileOn("crash"))
                 /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                 /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
                 /\ gh' = gh \cup landFlags \cup {"commitReplyLost"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED <<local, nextTurn>>
              \/ \* "crash-after-marker"
                 /\ HostileOn("crash")
                 /\ SetLocal(w, nc, nv, nc, TRUE)
                 /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                 /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
                 /\ gh' = gh \cup landFlags \cup {"crashAfterMarker"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED nextTurn

(* A legacy path's probe of the head (blob-store.ts checkpoint and         *)
(* dehydrate call headSnapshot first). kind names the path: a direct       *)
(* checkpoint or dehydrate of an idle worker with a clean local folder     *)
(* (session-manager.ts checkpoint, dehydrate), or the two steps of         *)
(* _dehydrateUnlocked that the sweep entered. The probe also fixes the     *)
(* condition that the upload will carry (blob-store.ts probeConditions):   *)
(* If-None-Match "*" for an absent head, If-Match on the ETag for a legacy *)
(* head. A versioned or failed probe uploads nothing.                      *)
LegacyProbe(w, kind) ==
    /\ CASE kind = "ckpt" -> wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w] /\ ~localDirty[w] /\ legacyOps < MaxLegacyOps
         [] kind = "deh" -> wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w] /\ ~localDirty[w] /\ legacyOps < MaxLegacyOps
         [] kind = "sweep_ckpt" -> wPhase[w] = "sweep_ckpt"
         [] kind = "sweep_deh" -> wPhase[w] = "sweep_deh"
    /\ \E p \in ProbeOutcomes(storeHead) :
        /\ wProbeRes' = [wProbeRes EXCEPT ![w] = p]
        /\ wPhase' = [wPhase EXCEPT ![w] =
                CASE kind = "ckpt" -> "ckpt_probed"
                  [] kind = "deh" -> "deh_probed"
                  [] kind = "sweep_ckpt" -> "sweep_ckpt_probed"
                  [] kind = "sweep_deh" -> "sweep_deh_probed"]
        /\ wCondKind' = [wCondKind EXCEPT ![w] =
                IF ProbeThrows(p) \/ ResolvedProbe(p) = "versioned" THEN "none"
                ELSE IF ResolvedProbe(p) = "absent" THEN "ifNoneMatch" ELSE "ifMatch"]
        /\ wCondEtag' = [wCondEtag EXCEPT ![w] =
                IF ~ProbeThrows(p) /\ ResolvedProbe(p) = "legacy" THEN storeEtag ELSE 0]
    /\ IF kind \in {"ckpt", "deh"} THEN Bump(0, 0, 1, 0, 0) ELSE UNCHANGED counters
    /\ gh' = gh \ {OldFlag(w)}
    /\ UNCHANGED <<store, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated, lockOwner, nextTurn, history>>

(* The step after a legacy path's probe: act on the probe result that the  *)
(* worker holds (not on the head as it is now). A checkpoint uploads and   *)
(* keeps the folder. A dehydrate uploads, then deletes the folder in       *)
(* LegacyDelete. A failed probe uploads nothing when the path fails        *)
(* closed. A versioned probe uploads nothing; a dehydrate still deletes.   *)
(* Third pass (item 4): the upload carries the probe's condition. When the *)
(* head changed after the probe, the condition fails (409 or 412): nothing *)
(* is written, the folder stays, the path reports the lost write.          *)
LegacyStep(w) ==
    /\ wPhase[w] \in ProbedPhases
    /\ LET ph == wPhase[w]
           p == wProbeRes[w]
           isCkpt == ph \in {"ckpt_probed", "sweep_ckpt_probed"}
           isSweep == ph \in {"sweep_ckpt_probed", "sweep_deh_probed"}
           nextIdle == IF wDraining[w] THEN "draining" ELSE "idle"
           failClosed == IF isCkpt THEN FailClosedCheckpoint ELSE FailClosedDehydrate
           \* _dehydrateUnlocked logs a checkpoint error and goes on to the dehydrate.
           afterCkpt == IF isSweep THEN "sweep_deh" ELSE "idle"
           afterDehFail == IF isSweep THEN nextIdle ELSE "idle"
           delPhase == IF isSweep THEN "sweep_deh_delete" ELSE "deh_delete"
           torn == localTorn[w] # "no"
           upBasis == IF torn THEN {} ELSE basis[localContent[w]]
           replaced == IF storeHead = "versioned"
                       THEN {"versionedReplacedByLegacy"} \cup (IF isSweep THEN {"sweepOverwroteVersioned"} ELSE {})
                       ELSE {}
           failFlag == IF isCkpt THEN "checkpointUploadAfterFail" ELSE "dehydrateUploadAfterFail"
           \* The head is still the one that the probe saw (the blob store's condition).
           probeHolds ==
                \/ (wCondKind[w] = "ifNoneMatch" /\ storeHead = "none")
                \/ (wCondKind[w] = "ifMatch" /\ storeHead # "none" /\ storeEtag = wCondEtag[w])
           \* The filesystem store's write checks, under its CAS lock, only that no versioned snapshot is stored
           \* (session-store.ts writeLegacySnapshot).
           condOK == IF Fs /\ Proposed # "fs-legacy-bound" THEN storeHead # "versioned" ELSE probeHolds
           \* Issue #520: the upload puts the conversation of the earlier use back after a first turn's discard.
           \* "Stale": the probe that allowed the upload is older than the discard.
           cameBack ==
                (IF "discardLanded" \in gh /\ basis[localContent[w]] \cap Earlier # {}
                 THEN {"earlierCameBack"} \cup (IF OldFlag(w) \in gh THEN {"earlierCameBackStale"} ELSE {})
                 ELSE {})
                \cup (IF isSweep /\ "discardLanded" \in gh THEN {"sweepUploadAfterDiscard"} ELSE {})
           g0 == gh \ {OldFlag(w)}
       IN
       /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
       /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
       /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
       /\ IF ProbeThrows(p) /\ failClosed THEN
              \* Fail closed: keep local dir, no upload.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE afterDehFail]
              /\ gh' = g0 \cup OutageFlag
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE IF ProbeThrows(p) THEN
              \* Fail open (main / fault): upload the legacy blob without a known head.
              /\ PutLegacy(localContent[w], torn)
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
              /\ gh' = g0 \cup {failFlag} \cup replaced \cup WentBack(upBasis)
              /\ UNCHANGED <<local, counters, history>>
          ELSE IF ResolvedProbe(p) = "versioned" THEN
              \* Versioned head seen: no upload; a dehydrate releases the local files only.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
              /\ gh' = g0 \cup Add404(p)
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE IF ~isCkpt /\ localTorn[w] = "noanchor" THEN
              \* dehydrate's layout check (waitForSessionSnapshot) refuses a folder without workspace.yaml.
              \* On the sweep's path, _dehydrateUnlocked then deletes the folder when its checkpoint did
              \* not throw (the checkpoint fallback); the model lets either happen.
              /\ \/ wPhase' = [wPhase EXCEPT ![w] = afterDehFail]
                 \/ (isSweep /\ wPhase' = [wPhase EXCEPT ![w] = delPhase])
              /\ gh' = g0 \cup Add404(p)
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE IF CondLegacy /\ ~condOK THEN
              \* Item 4: the head changed after the probe; the upload's condition fails (409/412).
              \* Nothing is written and the folder stays. _dehydrateUnlocked logs a lost checkpoint
              \* and goes on to its dehydrate, which probes again; a lost dehydrate throws.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE afterDehFail]
              /\ gh' = g0 \cup Add404(p) \cup {"legacyCondLost"}
                   \cup (IF "discardLanded" \in gh THEN {"legacyLostAfterDiscard"} ELSE {})
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE
              \* Absent or legacy probe (or other404 misread as absent): the legacy upload. Before
              \* the third pass it is unconditional; with it, the probe's condition holds here.
              /\ PutLegacy(localContent[w], torn)
              /\ committedContents' = IF storeHead # "versioned" /\ localContent[w] > 0 /\ ~torn
                                      THEN committedContents \cup {localContent[w]}
                                      ELSE committedContents
              /\ saved' = IF torn THEN saved ELSE saved \cup ({localContent[w]} \ Earlier)
              /\ UNCHANGED <<everVersioned, maxCommittedVer, maxCommittedContent, basis, landedKeys, local>>
              /\ \/ \* the reply arrives
                    /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
                    /\ gh' = g0 \cup Add404(p) \cup replaced \cup WentBack(upBasis) \cup cameBack
                    /\ UNCHANGED counters
                 \/ \* the upload landed and its reply is lost: dehydrate throws and keeps the folder
                    /\ ~isCkpt /\ HostileOn("reply-lost")
                    /\ wPhase' = [wPhase EXCEPT ![w] = afterDehFail]
                    /\ gh' = g0 \cup Add404(p) \cup replaced \cup WentBack(upBasis) \cup cameBack \cup {"legacyReplyLost"}
                    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<wDraining, wBaseVer, wTurnKey, wNextVer, lastHydrated, lockOwner, nextTurn>>

(* dehydrate's last step: delete the local folder (blob-store.ts           *)
(* dehydrate, after the upload or after a versioned probe).                *)
LegacyDelete(w) ==
    /\ wPhase[w] \in DeletePhases
    /\ ClearLocal(w)
    /\ wPhase' = [wPhase EXCEPT ![w] =
            IF wPhase[w] = "sweep_deh_delete" /\ wDraining[w] THEN "draining" ELSE "idle"]
    /\ gh' = gh \cup DeleteFlags(w)
    /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, counters, history>>

(* The process dies after dehydrate's upload and before its local delete:  *)
(* the folder stays, the worker restarts.                                  *)
LegacyDeleteCrash(w) ==
    /\ wPhase[w] \in DeletePhases /\ HostileOn("crash")
    /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
    /\ wDraining' = [wDraining EXCEPT ![w] = FALSE]
    /\ gh' = gh \cup {"crashBeforeLocalDelete"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wProbeRes, local, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* dehydrate's local delete stops part-way (a crash, or an error such as   *)
(* ENOTEMPTY): a partial folder stays under the session's name.            *)
LegacyDeleteTear(w) ==
    /\ wPhase[w] \in DeletePhases /\ HostileOn("tear-delete") /\ ~AtomicLocal
    /\ TearLocal(w)
    /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
    /\ wDraining' = [wDraining EXCEPT ![w] = FALSE]
    /\ gh' = gh \cup {"tornLeft"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wProbeRes, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* Idle sweep on a marked folder, or (after item 3) on an unmarked folder  *)
(* blocked by _legacyPublishBlocker (dirty/cut): pure local delete without *)
(* probing the store (session-manager.ts sweepIdleSessions).               *)
SweepDeletes(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w]
    /\ (localMarker[w] > 0 \/ (FailClosedSweep /\ localMarker[w] = 0 /\ localDirty[w]))

IdleSweepLocalDelete(w) ==
    /\ SweepDeletes(w)
    /\ ClearLocal(w)
    /\ gh' = gh \cup DeleteFlags(w)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, counters, history>>

(* The sweep's local delete stops part-way.                                *)
SweepDeleteTear(w) ==
    /\ SweepDeletes(w) /\ HostileOn("tear-sweep") /\ ~AtomicLocal
    /\ TearLocal(w)
    /\ gh' = gh \cup {"tornLeft"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* Idle sweep on an unmarked folder that requires probing: calls           *)
(* probeSnapshot (session-manager.ts sweepIdleSessions). After item 3,     *)
(* dirty/cut unmarked dirs take IdleSweepLocalDelete without probing.      *)
IdleSweepProbe(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w] /\ localMarker[w] = 0
    /\ (~FailClosedSweep \/ ~localDirty[w])
    /\ sweepCount < MaxSweeps
    /\ \E p \in ProbeOutcomes(storeHead) :
        /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_probed"]
        /\ wProbeRes' = [wProbeRes EXCEPT ![w] = p]
        /\ wDraining' = [wDraining EXCEPT ![w] = FALSE]
    /\ Bump(0, 0, 0, 1, 0)
    /\ UNCHANGED <<store, local, commitCtx, lastHydrated, lockOwner, nextTurn, history, gh>>

(* Drain sweep start (worker.ts gracefulShutdown -> sweepIdleSessions(1)): *)
(* marked dir (or blocked dirty dir after item 3) deletes locally; clean   *)
(* unmarked dir probes; empty goes directly to draining.                   *)
DrainStart(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w
    /\ IF localDir[w] /\ (localMarker[w] > 0 \/ (FailClosedSweep /\ localMarker[w] = 0 /\ localDirty[w])) THEN
           /\ ClearLocal(w)
           /\ wPhase' = [wPhase EXCEPT ![w] = "draining"]
           /\ wDraining' = [wDraining EXCEPT ![w] = TRUE]
           /\ gh' = gh \cup DeleteFlags(w)
           /\ UNCHANGED <<wProbeRes, counters>>
       ELSE IF localDir[w] /\ localMarker[w] = 0 THEN
           /\ sweepCount < MaxSweeps
           /\ \E p \in ProbeOutcomes(storeHead) :
               /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_probed"]
               /\ wProbeRes' = [wProbeRes EXCEPT ![w] = p]
               /\ wDraining' = [wDraining EXCEPT ![w] = TRUE]
           /\ Bump(0, 0, 0, 1, 0)
           /\ UNCHANGED <<local, gh>>
       ELSE
           /\ wPhase' = [wPhase EXCEPT ![w] = "draining"]
           /\ wDraining' = [wDraining EXCEPT ![w] = TRUE]
           /\ UNCHANGED <<local, wProbeRes, counters, gh>>
    /\ UNCHANGED <<store, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* Sweep decision after probeSnapshot returns (both idle and drain sweep). *)
SweepDecide(w) ==
    /\ wPhase[w] = "sweep_probed"
    /\ LET p == wProbeRes[w]
           nextIdle == IF wDraining[w] THEN "draining" ELSE "idle"
       IN
       /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
       /\ IF ProbeThrows(p) /\ FailClosedSweep THEN
              \* Item 3 fix: skip session, keep local folder, count + trace skip.
              /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
              /\ gh' = gh \cup {"sweepSkippedOnFail"}
                   \cup (IF storeHead = "versioned" THEN {"staleUnmarkedSkipped"} ELSE {})
                   \cup OutageFlag
              /\ UNCHANGED local
          ELSE IF ProbeThrows(p) THEN
              \* Before item 3 (main / pr499 / fault): .catch(() => null).
              \* A dirty dir is deleted by _legacyPublishBlocker; a clean unmarked one enters _dehydrateUnlocked.
              /\ gh' = gh \cup {"sweepEnteredLegacyAfterFail"}
              /\ IF localDirty[w]
                 THEN ClearLocal(w) /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
                 ELSE UNCHANGED local /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_ckpt"]
          ELSE IF ResolvedProbe(p) = "versioned" \/ localDirty[w] THEN
              \* Store already versioned: delete the stale unmarked cache, no upload.
              \* Dirty uncommitted turn dir: delete locally, never publish.
              /\ ClearLocal(w)
              /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
              /\ gh' = gh \cup Add404(p) \cup DeleteFlags(w)
          ELSE
              \* Clean unmarked legacy dir: enter _dehydrateUnlocked("eviction").
              /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_ckpt"]
              /\ gh' = gh \cup Add404(p)
              /\ UNCHANGED local
    /\ UNCHANGED <<store, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, counters, history>>

(* Worker process exits after drain sweep (worker.ts gracefulShutdown).    *)
(* A clean legacy-only local folder whose content is absent from the store *)
(* (or differs from an older legacy blob) is lost when disk does not       *)
(* survive exit.                                                           *)
WorkerExit(w) ==
    /\ wPhase[w] = "draining"
    /\ wPhase' = [wPhase EXCEPT ![w] = "exited"]
    /\ IF LocalSurvivesExit THEN
           /\ UNCHANGED <<local, gh>>
       ELSE
           LET lostLegacy ==
                /\ localDir[w] /\ localMarker[w] = 0 /\ ~localDirty[w] /\ localTorn[w] = "no"
                /\ (storeHead = "none" \/ (storeHead = "legacy" /\ localContent[w] # storeContent))
           IN
           /\ ClearLocal(w)
           /\ gh' = gh \cup (IF lostLegacy THEN {"drainLegacyLost"} ELSE {})
    /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, counters, history>>

(* A turn preamble's hydrate (blob-store.ts hydrateSnapshot) replaces an   *)
(* untrusted or outdated local folder with the store's head. Its delete of *)
(* the old folder stops part-way (a crash, or an error such as ENOTEMPTY): *)
(* a partial old folder stays; the activity fails.                         *)
SwapTear(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner = "none" /\ nextTurn <= MaxCommits
    /\ localDir[w] /\ storeHead # "none" /\ ~PermanentOutage
    /\ (~Warm(w, KnownProbe(storeHead)) \/ (storeHead = "versioned" /\ storeTurnKey = nextTurn))
    /\ HostileOn("tear-swap") /\ ~AtomicLocal
    /\ TearLocal(w)
    /\ gh' = gh \cup {"tornLeft"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* The same hydrate dies after the new folder is in place and before the   *)
(* marker is written: a whole, unmarked, clean copy of the head stays.     *)
SwapCrashUnmarked(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner = "none" /\ nextTurn <= MaxCommits
    /\ storeHead # "none" /\ ~PermanentOutage
    /\ (~Warm(w, KnownProbe(storeHead)) \/ (storeHead = "versioned" /\ storeTurnKey = nextTurn))
    /\ HostileOn("crash")
    /\ SetLocal(w, storeContent, 0, 0, FALSE)
    /\ gh' = gh \cup {"crashBeforeMarker"} \cup DeleteFlags(w)
         \cup (IF storeTorn THEN {"hydratedTorn"} ELSE {})
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* The same hydrate dies after the old folder is moved away or deleted and *)
(* before the new one is in place: no folder stays.                        *)
SwapCrashAbsent(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner = "none" /\ nextTurn <= MaxCommits
    /\ localDir[w] /\ storeHead # "none" /\ ~PermanentOutage
    /\ (~Warm(w, KnownProbe(storeHead)) \/ (storeHead = "versioned" /\ storeTurnKey = nextTurn))
    /\ HostileOn("crash")
    /\ ClearLocal(w)
    /\ gh' = gh \cup {"crashBeforeSwapIn"} \cup DeleteFlags(w)
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* The legacy hydrate (blob-store.ts hydrate) extracts the blob into the   *)
(* session folder in place, whatever the head is. It stops part-way: a     *)
(* partial copy of the head stays, with no sentinel and no marker.         *)
ExtractTear(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w
    /\ storeHead # "none" /\ ~PermanentOutage
    /\ HostileOn("tear-extract") /\ ~AtomicLocal
    /\ localDir' = [localDir EXCEPT ![w] = TRUE]
    /\ localContent' = [localContent EXCEPT ![w] = storeContent]
    /\ localMarker' = [localMarker EXCEPT ![w] = 0]
    /\ localHash' = [localHash EXCEPT ![w] = 0]
    /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
    /\ \E a \in {"anchor", "noanchor"} : localTorn' = [localTorn EXCEPT ![w] = a]
    /\ gh' = gh \cup {"tornLeft"} \cup DeleteFlags(w)
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* The turn preamble finds the store empty and an untrusted local folder,  *)
(* and discards the folder (session-lifecycle.ts runTurnPreamble). The     *)
(* delete stops part-way. The second pass did not close it; the third pass *)
(* does (the discard uses the same rename as the four other sites).        *)
DiscardTear(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner = "none" /\ nextTurn <= MaxCommits
    /\ localDir[w] /\ ~Trusted(w) /\ storeHead = "none" /\ ~PermanentOutage
    /\ HostileOn("tear-discard") /\ ~AtomicDiscard
    /\ TearLocal(w)
    /\ gh' = gh \cup {"tornLeft"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* A hydrate that outlives the sweep's reap age (hostile "reap"). It is not *)
(* one step: it downloads the head and extracts it into a temp root next   *)
(* to the session folder (HydrateBegin), and it installs the root later    *)
(* (HydrateInstall). Other steps run in between, and the sweep's reaper    *)
(* may take the root (ReapRoot).                                           *)
(* kind "swap": a turn preamble's hydrate (hydrateSnapshot). kind          *)
(* "extract": the legacy hydrate (blob-store.ts hydrate), which removes    *)
(* the stale local folder first; it extracts into a temp root since the    *)
(* second pass.                                                            *)
(* The model does not hold the orchestration lock for a slow preamble's    *)
(* hydrate: the other worker may run turns meanwhile, without a counted    *)
(* lock loss. This allows more interleavings than the code does.           *)
HydrateBegin(w, kind) ==
    /\ wPhase[w] = "idle" /\ HostileOn("reap")
    /\ storeHead # "none" /\ ~PermanentOutage
    /\ IF kind = "swap" THEN
           /\ lockOwner = "none" /\ nextTurn <= MaxCommits
           /\ (~Warm(w, KnownProbe(storeHead)) \/ (storeHead = "versioned" /\ storeTurnKey = nextTurn))
           /\ wPhase' = [wPhase EXCEPT ![w] = "hyd_swap"]
           /\ UNCHANGED <<local, gh>>
       ELSE
           /\ lockOwner # w /\ Mode \in {"pass2", "fix"}
           /\ wPhase' = [wPhase EXCEPT ![w] = "hyd_extract"]
           /\ ClearLocal(w)
           /\ gh' = gh \cup DeleteFlags(w)
    /\ hydRoot' = [hydRoot EXCEPT ![w] = "live"]
    /\ hydContent' = [hydContent EXCEPT ![w] = storeContent]
    /\ hydVer' = [hydVer EXCEPT ![w] = IF storeHead = "versioned" THEN storeVer ELSE 0]
    /\ hydTorn' = [hydTorn EXCEPT ![w] = storeTorn]
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, history>>

(* The sweep's reaper (session-manager.ts sweepIdleSessions, in this       *)
(* process or in another one that shares the folder) takes a temp root     *)
(* that is older than the reap age while its hydrate still runs. With the  *)
(* third pass it moves the root away with one rename (discardLocalDir):    *)
(* the root's name is gone. Before, it deleted inside the root in place:   *)
(* the delete stops part-way while the extract writes (the root stays,     *)
(* damaged), or it removes the root.                                       *)
ReapRoot(w) ==
    /\ wPhase[w] \in HydPhases /\ hydRoot[w] = "live"
    /\ IF ReapByRename
       THEN hydRoot' = [hydRoot EXCEPT ![w] = "taken"]
       ELSE \E r \in {"damaged", "taken"} : hydRoot' = [hydRoot EXCEPT ![w] = r]
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, hydContent, hydVer, hydTorn,
                   lockOwner, nextTurn, counters, history, gh>>

(* The hydrate installs its temp root (session-store.ts swapInSessionDir). *)
(* With the third pass the old folder leaves the session's name, then the  *)
(* root is renamed into place: one rename of the entry that the reaper     *)
(* takes. A root that the reaper took is not there: the install fails.     *)
(* The old folder stays when the hydrate sees the missing root before it   *)
(* moves the old folder away, and no folder stays when the reaper took the *)
(* root after that. Before the third pass the hydrate moved a folder out   *)
(* of the root: a damaged root gave a damaged session folder that the      *)
(* hydrate reported as good. A preamble's hydrate then writes the marker   *)
(* and clears the sentinel; the legacy hydrate writes neither. The flags   *)
(* of a hydrate (HydrateFlags) are set only when the hydrate returns, from *)
(* what it downloaded.                                                     *)
HydrateInstall(w) ==
    /\ wPhase[w] \in HydPhases
    /\ LET swap == wPhase[w] = "hyd_swap"
           m == IF swap THEN hydVer[w] ELSE 0
           h == IF swap /\ hydVer[w] > 0 THEN hydContent[w] ELSE 0
           returned ==
                (IF hydContent[w] \notin committedContents THEN {"hydratedUncommitted"}
                 ELSE IF hydVer[w] > 0 THEN {"hydratedCommitted"} ELSE {})
                \cup (IF hydTorn[w] THEN {"hydratedTorn"} ELSE {})
       IN
       /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
       /\ hydRoot' = [hydRoot EXCEPT ![w] = "none"]
       /\ hydContent' = [hydContent EXCEPT ![w] = 0]
       /\ hydVer' = [hydVer EXCEPT ![w] = 0]
       /\ hydTorn' = [hydTorn EXCEPT ![w] = FALSE]
       /\ CASE hydRoot[w] = "live" ->
                /\ SetLocal(w, hydContent[w], m, h, FALSE)
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = hydContent[w]]
                /\ gh' = gh \cup returned \cup {"slowHydrateInstalled"} \cup DeleteFlags(w)
            [] hydRoot[w] = "damaged" ->
                /\ localDir' = [localDir EXCEPT ![w] = TRUE]
                /\ localContent' = [localContent EXCEPT ![w] = hydContent[w]]
                /\ localMarker' = [localMarker EXCEPT ![w] = m]
                /\ localHash' = [localHash EXCEPT ![w] = h]
                /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
                /\ \E a \in {"anchor", "noanchor"} : localTorn' = [localTorn EXCEPT ![w] = a]
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = hydContent[w]]
                /\ gh' = gh \cup returned \cup {"hydratedDamaged"} \cup DeleteFlags(w)
            [] OTHER ->
                \* The root is gone: the hydrate fails.
                /\ \/ /\ UNCHANGED local
                      /\ gh' = gh \cup {"reapedHydrateFailed"}
                   \/ /\ ReapByRename /\ localDir[w]
                      /\ ClearLocal(w)
                      /\ gh' = gh \cup {"reapedHydrateFailed"} \cup DeleteFlags(w)
                /\ UNCHANGED lastHydrated
    /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lockOwner, nextTurn, counters, history>>

-----------------------------------------------------------------------------
(* Issue #520 (modes "pr525" and "d520"): the start of a first turn, and   *)
(* the discard of the stored snapshot that an earlier use of the session   *)
(* id left.                                                                *)

ClearFound(w) ==
    /\ wFoundKind' = [wFoundKind EXCEPT ![w] = "none"]
    /\ wFoundVer' = [wFoundVer EXCEPT ![w] = 0]
    /\ wFoundKey' = [wFoundKey EXCEPT ![w] = 0]
    /\ wFoundEtag' = [wFoundEtag EXCEPT ![w] = 0]
    /\ wNewC' = [wNewC EXCEPT ![w] = 0]

(* The attempt ends before its body: a store or row call threw, or the     *)
(* process died. The orchestration retries the turn under the same key.    *)
FtEnd(w) ==
    /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
    /\ lockOwner' = Release(w)
    /\ ClearFound(w)
    /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
    /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]

(* The open of a first turn and its start (session-manager.ts getOrCreate  *)
(* for turn index 0, then the turn sentinel and the row's turn start in    *)
(* session-proxy.ts). The open discards the local state and creates an     *)
(* empty conversation: a first turn builds on nothing, whatever its start  *)
(* found. Its commit base stays the version that the preamble returned     *)
(* (base): the version of the snapshot that the turn discarded, or of a    *)
(* leftover folder's marker. Proposed "first-base-0" sets it to 0.         *)
(* The row's turn start refuses an attempt when a later turn has   *)
(* started; an attempt without the lock is cut before its commit (as       *)
(* LockLoss does to a running turn). Both leave the new folder with its    *)
(* sentinel.                                                               *)
FtEnter(w, base) ==
    LET c == wNewC[w]
        stale == turnHigh > 0 \/ lockOwner # w
    IN
    /\ SetLocal(w, c, 0, 0, TRUE)
    /\ basis' = [basis EXCEPT ![c] = {c}]
    /\ wBaseVer' = [wBaseVer EXCEPT ![w] = IF Proposed = "first-base-0" THEN 0 ELSE base]
    /\ wPhase' = [wPhase EXCEPT ![w] = IF stale THEN "idle" ELSE "turn_running"]
    /\ ClearFound(w)
    /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
    /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
    /\ lockOwner' = IF stale THEN Release(w) ELSE lockOwner

(* An attempt takes the first prompt under the orchestration lock. A lock  *)
(* loss can fall before its first store call: that attempt starts late.    *)
FtTake(w) ==
    /\ D520 /\ wPhase[w] = "idle" /\ lockOwner = "none" /\ nextTurn = 1
    /\ turnStarts < MaxStarts
    /\ wPhase' = [wPhase EXCEPT ![w] = "ft_taken"]
    /\ lockOwner' = w
    /\ wTurnKey' = [wTurnKey EXCEPT ![w] = firstKey]
    /\ wNewC' = [wNewC EXCEPT ![w] = 2 + turnStarts]
    /\ Bump(0, 1, 0, 0, 0)
    /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wCondKind, wCondEtag, wNextVer, lastHydrated,
                   nextTurn, history, gh, wFoundKind, wFoundVer, wFoundKey, wFoundEtag, turnHigh, firstKey>>

(* The preamble of a first turn (session-lifecycle.ts runTurnPreamble).    *)
(* It records what it found stored (ctx.foundSnapshot): nothing, or the    *)
(* version and the turn key that its probe or its restore reported. As in  *)
(* StartTurn, the probe, the decision and the restore are one step.        *)
FtProbe(w) ==
    /\ wPhase[w] = "ft_taken"
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ FtEnd(w)
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                           nextTurn, counters, history, turnHigh, firstKey>>
        ELSE
            LET rp == ResolvedProbe(p) IN
            IF rp = "versioned" /\ storeTurnKey = wTurnKey[w] THEN
                \* recoverAlreadyCommitted: another attempt of this turn saved it. Restore; no body, no discard.
                /\ SetLocal(w, storeContent, storeVer, storeContent, FALSE)
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                /\ nextTurn' = IF TurnOf(wTurnKey[w]) = nextTurn THEN nextTurn + 1 ELSE nextTurn
                /\ FtEnd(w)
                /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w) \cup {"recoveredCommitted"}
                /\ UNCHANGED <<store, wProbeRes, wDraining, wBaseVer, wTurnKey, wNextVer, counters, history, turnHigh, firstKey>>
            ELSE IF rp = "absent" THEN
                \* Nothing is stored: nothing to discard. The open still discards any local folder.
                /\ FtEnter(w, IF Trusted(w) THEN localMarker[w] ELSE 0)
                /\ gh' = gh \cup Add404(p) \cup DeleteFlags(w)
                /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wNextVer, lastHydrated, nextTurn, counters,
                               histNoBasis, turnHigh, firstKey>>
            ELSE
                \* A legacy snapshot, or a versioned one under another key: warm on a trusted folder, or restored.
                LET warm == Warm(w, rp)
                    isV == rp = "versioned"
                IN
                /\ IF warm THEN
                       /\ gh' = gh \cup Add404(p)
                       /\ UNCHANGED <<local, lastHydrated>>
                   ELSE
                       /\ SetLocal(w, storeContent, IF isV THEN storeVer ELSE 0, IF isV THEN storeContent ELSE 0, FALSE)
                       /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                       /\ gh' = gh \cup Add404(p) \cup HydrateFlags \cup DeleteFlags(w)
                /\ wBaseVer' = [wBaseVer EXCEPT ![w] = IF warm THEN localMarker[w] ELSE IF isV THEN storeVer ELSE 0]
                /\ wFoundKind' = [wFoundKind EXCEPT ![w] = storeHead]
                /\ wFoundVer' = [wFoundVer EXCEPT ![w] = storeVer]
                /\ wFoundKey' = [wFoundKey EXCEPT ![w] = storeTurnKey]
                /\ wFoundEtag' = [wFoundEtag EXCEPT ![w] = storeEtag]
                /\ wPhase' = [wPhase EXCEPT ![w] = "ft_found"]
                /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wCondKind, wCondEtag, wNextVer, lockOwner,
                               nextTurn, counters, history, wNewC, turnHigh, firstKey>>

(* The attempt found a stored snapshot (session-proxy.ts, before the       *)
(* open). It removes the local folder (removeFolderOfEarlierUse: one       *)
(* rename, then the delete) and reads the session's row. When a later turn *)
(* has started (turn high mark above 0), nothing is discarded. A row read  *)
(* that fails fails the attempt.                                           *)
FtRow(w) ==
    /\ wPhase[w] = "ft_found"
    /\ \/ \* the row read fails (the session catalog is not the snapshot store)
          /\ (AllowStorageFault \/ Fs)
          /\ ClearLocal(w)
          /\ FtEnd(w)
          /\ gh' = gh \cup DeleteFlags(w)
          /\ UNCHANGED <<store, wProbeRes, wDraining, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                         nextTurn, counters, history, turnHigh, firstKey>>
       \/ \* a later turn has started: no discard; the open and the turn start follow
          /\ turnHigh > 0 /\ Fault # "discard-no-row-check"
          /\ FtEnter(w, wBaseVer[w])
          /\ gh' = gh \cup DeleteFlags(w) \cup {"discardSkippedLaterTurn"}
          /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wNextVer, lastHydrated, nextTurn, counters,
                         histNoBasis, turnHigh, firstKey>>
       \/ \* no later turn has started: go on to discardSnapshotOfEarlierUse
          /\ ~(turnHigh > 0 /\ Fault # "discard-no-row-check")
          /\ ClearLocal(w)
          /\ wPhase' = [wPhase EXCEPT ![w] = "ft_discard"]
          /\ gh' = gh \cup DeleteFlags(w)
          /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, counters,
                         history, found, turnHigh, firstKey>>

(* snapshot-protocol.ts isSameStoredSnapshot: the stored snapshot has the  *)
(* version and the turn key that the attempt's start found. A legacy       *)
(* snapshot is version 0 with no key: every legacy snapshot is the same.   *)
SameAsFound(w) ==
    /\ storeHead # "none"
    /\ \/ Fault = "discard-no-compare"
       \/ /\ storeVer = wFoundVer[w] /\ storeTurnKey = wFoundKey[w]
          /\ (Proposed = "found-etag" => storeEtag = wFoundEtag[w])

(* What a discard that lands removes.                                      *)
DiscardFlags(w) ==
    {"discardLanded"} \cup ProbesNowOld
    \cup (IF storeContent \in saved \/ (storeHead = "versioned" /\ storeTurnKey > 0)
          THEN {"discardedSavedTurn"} ELSE {})
    \cup (IF storeEtag # wFoundEtag[w] THEN {"discardedNotFound"} ELSE {})
    \cup (IF "crashInFirstTurn" \in gh THEN {"discardAfterCrash"} ELSE {})

RemoveStored ==
    /\ storeHead' = "none"
    /\ storeVer' = 0
    /\ storeContent' = 0
    /\ storeTurnKey' = 0
    /\ storeTorn' = FALSE
    /\ UNCHANGED storeEtag

(* Blob store, discardSnapshot step 1: its own HEAD and the compare with   *)
(* what the attempt found (blob-store.ts discardSnapshot). A failed HEAD   *)
(* throws: the attempt fails. A head that is not the found snapshot (or no *)
(* head) deletes nothing. Else the DELETE will carry If-Match on the ETag  *)
(* of this HEAD.                                                           *)
FtDiscardHead(w) ==
    /\ wPhase[w] = "ft_discard" /\ ~Fs
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ FtEnd(w)
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                           nextTurn, counters, history, turnHigh, firstKey>>
        ELSE IF ~SameAsFound(w) THEN
            /\ FtEnter(w, wBaseVer[w])
            /\ gh' = gh \cup {"discardRefused"} \cup (IF storeHead = "none" THEN {"discardFoundGone"} ELSE {})
            /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wNextVer, lastHydrated, nextTurn, counters,
                           histNoBasis, turnHigh, firstKey>>
        ELSE
            /\ wPhase' = [wPhase EXCEPT ![w] = "ft_delete"]
            /\ wCondKind' = [wCondKind EXCEPT ![w] = "ifMatch"]
            /\ wCondEtag' = [wCondEtag EXCEPT ![w] = storeEtag]
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                           lockOwner, nextTurn, counters, history, gh, found, turnHigh, firstKey>>

(* discardSnapshot step 2: the DELETE.                                     *)
(* Blob store: with If-Match on the ETag of the HEAD. A head that changed  *)
(* (412) or is gone (404 BlobNotFound) deletes nothing and returns false.  *)
(* Any other error throws: the attempt fails.                              *)
(* A DELETE that lands returns true ("ack"); or its reply is lost and the  *)
(* storage client sends it again with the same condition                   *)
(* ("ft_delete_retry"); or the caller never learns it (the reply is lost   *)
(* for good and the attempt throws, or the process dies).                  *)
(* Filesystem store: only after a lost CAS lock ("fs-lock-lost"): the      *)
(* unlinks run with no condition and remove whatever is stored.            *)
FtDiscardDelete(w) ==
    /\ wPhase[w] \in {"ft_delete", "ft_delete_retry"}
    /\ \/ \* the DELETE fails with another error (503, a timeout) and did not land: the discard throws
          /\ ~Fs /\ AllowStorageFault
          /\ FtEnd(w)
          /\ gh' = gh \cup {"discardFailed"}
          /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                         nextTurn, counters, history, turnHigh, firstKey>>
       \/ LET condOK == storeHead # "none" /\ (Fs \/ Fault = "discard-no-etag" \/ storeEtag = wCondEtag[w]) IN
          IF ~condOK THEN
              /\ FtEnter(w, wBaseVer[w])
              /\ gh' = gh \cup (IF Fs THEN {} ELSE {"discardCondRefused"})
                   \cup (IF wPhase[w] = "ft_delete_retry" THEN {"discardRetryRefused"} ELSE {})
                   \cup (IF ~Fs /\ storeHead = "versioned" /\ storeTurnKey = wTurnKey[w] THEN {"discardLostToCommit"} ELSE {})
                   \cup (IF ~Fs /\ storeHead = "legacy" THEN {"discardLostToLegacy"} ELSE {})
              /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wNextVer, lastHydrated, nextTurn, counters,
                             histNoBasis, turnHigh, firstKey>>
          ELSE
              /\ RemoveStored
              /\ UNCHANGED <<wProbeRes, wDraining, wTurnKey, wNextVer, lastHydrated, nextTurn, histNoBasis, turnHigh, firstKey>>
              /\ \/ \* "ack"
                    /\ FtEnter(w, wBaseVer[w])
                    /\ gh' = gh \cup DiscardFlags(w)
                    /\ UNCHANGED counters
                 \/ \* the DELETE landed, its reply is lost, the storage client sends it again
                    /\ ~Fs /\ HostileOn("reply-lost")
                    /\ wPhase' = [wPhase EXCEPT ![w] = "ft_delete_retry"]
                    /\ gh' = gh \cup DiscardFlags(w) \cup {"discardReplyLost"}
                    /\ Bump(0, 0, 0, 0, 1)
                    /\ UNCHANGED <<local, basis, wBaseVer, wCondKind, wCondEtag, lockOwner, found>>
                 \/ \* the DELETE landed and the caller never learns it
                    /\ ((~Fs /\ HostileOn("reply-lost")) \/ HostileOn("crash"))
                    /\ FtEnd(w)
                    /\ gh' = gh \cup DiscardFlags(w) \cup {"discardReplyLost"}
                    /\ Bump(0, 0, 0, 0, 1)
                    /\ UNCHANGED <<local, basis, wBaseVer>>

(* Filesystem store, discardSnapshot (session-store.ts): the compare and   *)
(* the unlinks are one step under the CAS lock. With "fs-lock-lost" the    *)
(* lock is taken from a holder that stalls after its compare               *)
(* (FtDiscardDelete does the unlinks later). With "unlink-fail" an unlink  *)
(* fails with an error other than "no such file": the call throws.         *)
FtDiscardFs(w) ==
    /\ wPhase[w] = "ft_discard" /\ Fs
    /\ IF ~SameAsFound(w) THEN
           /\ FtEnter(w, wBaseVer[w])
           /\ gh' = gh \cup {"discardRefused"} \cup (IF storeHead = "none" THEN {"discardFoundGone"} ELSE {})
           /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wNextVer, lastHydrated, nextTurn, counters,
                          histNoBasis, turnHigh, firstKey>>
       ELSE
           /\ UNCHANGED <<wProbeRes, wDraining, wTurnKey, wNextVer, lastHydrated, nextTurn, histNoBasis, turnHigh, firstKey>>
           /\ \/ \* the delete, under the lock
                 /\ RemoveStored
                 /\ FtEnter(w, wBaseVer[w])
                 /\ gh' = gh \cup DiscardFlags(w)
                 /\ UNCHANGED counters
              \/ \* the process dies after the delete
                 /\ HostileOn("crash")
                 /\ RemoveStored
                 /\ FtEnd(w)
                 /\ gh' = gh \cup DiscardFlags(w) \cup {"crashInFirstTurn"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED <<local, basis, wBaseVer>>
              \/ \* the holder stalls after the compare and loses the CAS lock
                 /\ HostileOn("fs-lock-lost")
                 /\ wPhase' = [wPhase EXCEPT ![w] = "ft_delete"]
                 /\ gh' = gh \cup {"fsLockLost"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED <<store, local, basis, wBaseVer, wCondKind, wCondEtag, lockOwner, found>>
              \/ \* an unlink fails with an error other than "no such file". kept: the archive and the meta file
                 \* stay, the snapshot is still stored. Else: a later unlink failed, no readable snapshot stays.
                 \* The discard throws (the attempt fails); in mode "pr525" it dropped the error and returned true.
                 /\ HostileOn("unlink-fail")
                 /\ \E kept \in BOOLEAN :
                      /\ IF kept THEN UNCHANGED store ELSE RemoveStored
                      /\ IF UnlinkThrows THEN
                             /\ FtEnd(w)
                             /\ gh' = gh \cup (IF kept THEN {} ELSE DiscardFlags(w)) \cup {"discardUnlinkFailed"}
                             /\ UNCHANGED <<local, basis, wBaseVer>>
                         ELSE
                             /\ FtEnter(w, wBaseVer[w])
                             /\ gh' = gh \cup (IF kept THEN {"discardReportedKept"} ELSE DiscardFlags(w))
                 /\ Bump(0, 0, 0, 0, 1)

(* The orchestration sends the first prompt again under a new turn key     *)
(* (hostile "key-change"): the attempts under the first key threw three    *)
(* times, or a handoff gave the prompt a key of its own. An attempt under  *)
(* the first key can still be alive without its lock. TurnConsistency      *)
(* (docs/formal/session-consistency) owns the orchestration's side: its    *)
(* findings F16 and F18.                                                   *)
FtKeyChange ==
    /\ D520 /\ nextTurn = 1 /\ firstKey = 1 /\ lockOwner = "none" /\ turnStarts >= 1
    /\ HostileOn("key-change")
    /\ firstKey' = AltKey
    /\ gh' = gh \cup {"keyChanged"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, hydr, lockOwner, nextTurn,
                   history, found, turnHigh>>

(* The process dies between two steps of a first turn's start. The local   *)
(* folder stays as that step left it. A crash after a DELETE that landed   *)
(* is an outcome of FtDiscardDelete and FtDiscardFs.                       *)
FtCrash(w) ==
    /\ wPhase[w] \in FtPhases /\ HostileOn("crash")
    /\ FtEnd(w)
    /\ gh' = gh \cup {"crashInFirstTurn"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                   nextTurn, history, turnHigh, firstKey>>

(* Clean terminal stuttering: only enabled when no worker is stuck mid-op. *)
Done ==
    /\ lockOwner = "none"
    /\ \A w \in Workers : wPhase[w] \in {"idle", "exited"}
    /\ UNCHANGED vars

\* Without "stale-probe", nothing runs between a legacy path's probe and the step that
\* acts on it. Without "crash" and "tear-delete", nothing runs between a dehydrate's upload and
\* its local delete. This keeps the first pass's steps.
\* The filesystem store's commit checks and writes under its CAS lock: nothing runs between them.
InGap(w) ==
    \/ (wPhase[w] \in ProbedPhases /\ "stale-probe" \notin Hostile)
    \/ (wPhase[w] \in DeletePhases /\ Hostile \cap {"crash", "tear-delete", "stale-probe"} = {})
    \/ (Fs /\ wPhase[w] = "commit_probed")

Next ==
    IF \E w \in Workers : InGap(w) THEN
        /\ \E w \in Workers : InGap(w) /\ (LegacyStep(w) \/ LegacyDelete(w) \/ CommitWrite(w))
        /\ UNCHANGED <<hydr, d520>>
    ELSE
        \/ /\ \E w \in Workers : StartTurn(w)
           /\ UNCHANGED <<hydr, found, firstKey>>
        \/ /\ \E w \in Workers :
                \/ FtTake(w)
                \/ FtProbe(w)
                \/ FtRow(w)
                \/ FtDiscardHead(w)
                \/ FtDiscardDelete(w)
                \/ FtDiscardFs(w)
                \/ FtCrash(w)
           /\ UNCHANGED hydr
        \/ FtKeyChange
        \/ /\ \E w \in Workers :
                \/ Hydrate(w)
                \/ LockLoss(w)
                \/ CommitProbe(w)
                \/ CommitWrite(w)
                \/ \E kind \in {"ckpt", "deh", "sweep_ckpt", "sweep_deh"} : LegacyProbe(w, kind)
                \/ LegacyStep(w)
                \/ LegacyDelete(w)
                \/ LegacyDeleteCrash(w)
                \/ LegacyDeleteTear(w)
                \/ IdleSweepLocalDelete(w)
                \/ SweepDeleteTear(w)
                \/ IdleSweepProbe(w)
                \/ DrainStart(w)
                \/ SweepDecide(w)
                \/ WorkerExit(w)
                \/ SwapTear(w)
                \/ SwapCrashUnmarked(w)
                \/ SwapCrashAbsent(w)
                \/ ExtractTear(w)
                \/ DiscardTear(w)
           /\ UNCHANGED <<hydr, d520>>
        \/ /\ \E w \in Workers :
                \/ \E kind \in {"swap", "extract"} : HydrateBegin(w, kind)
                \/ ReapRoot(w)
                \/ HydrateInstall(w)
           /\ UNCHANGED d520
        \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
    /\ storeHead \in {"none", "legacy", "versioned"}
    /\ storeVer \in 0..MaxVer
    /\ storeEtag \in 0..MaxEtag
    /\ storeContent \in 0..MaxContent
    /\ storeTurnKey \in 0..(MaxCommits + 1)
    /\ storeTorn \in BOOLEAN
    /\ wPhase \in [Workers -> Phases]
    /\ wProbeRes \in [Workers -> ProbeResults]
    /\ wDraining \in [Workers -> BOOLEAN]
    /\ localDir \in [Workers -> BOOLEAN]
    /\ localContent \in [Workers -> 0..MaxContent]
    /\ localMarker \in [Workers -> 0..MaxVer]
    /\ localHash \in [Workers -> 0..MaxContent]
    /\ localDirty \in [Workers -> BOOLEAN]
    /\ localTorn \in [Workers -> {"no", "anchor", "noanchor"}]
    /\ wBaseVer \in [Workers -> 0..MaxVer]
    /\ wTurnKey \in [Workers -> 0..(MaxCommits + 1)]
    /\ wCondKind \in [Workers -> {"none", "ifNoneMatch", "ifMatch"}]
    /\ wCondEtag \in [Workers -> 0..MaxEtag]
    /\ wNextVer \in [Workers -> 0..MaxVer]
    /\ lastHydrated \in [Workers -> 0..MaxContent]
    /\ hydRoot \in [Workers -> {"none", "live", "taken", "damaged"}]
    /\ hydContent \in [Workers -> 0..MaxContent]
    /\ hydVer \in [Workers -> 0..MaxVer]
    /\ hydTorn \in [Workers -> BOOLEAN]
    /\ lockOwner \in Workers \cup {"none"}
    /\ nextTurn \in 1..(MaxCommits + 1)
    /\ lockLosses \in 0..1
    /\ turnStarts \in 0..MaxStarts
    /\ legacyOps \in 0..MaxLegacyOps
    /\ sweepCount \in 0..MaxSweeps
    /\ envFaults \in 0..MaxEnvFaults
    /\ committedContents \subseteq 1..MaxContent
    /\ saved \subseteq 1..MaxContent
    /\ everVersioned \in BOOLEAN
    /\ maxCommittedVer \in 0..MaxVer
    /\ maxCommittedContent \in 0..MaxContent
    /\ basis \in [0..MaxContent -> SUBSET (1..MaxContent)]
    /\ landedKeys \subseteq 1..(MaxCommits + 1)
    /\ wFoundKind \in [Workers -> {"none", "legacy", "versioned"}]
    /\ wFoundVer \in [Workers -> 0..MaxVer]
    /\ wFoundKey \in [Workers -> 0..(MaxCommits + 1)]
    /\ wFoundEtag \in [Workers -> 0..MaxEtag]
    /\ wNewC \in [Workers -> 0..MaxContent]
    /\ turnHigh \in 0..MaxCommits
    /\ firstKey \in {1, AltKey}

(* Promises to the user (second pass). Each is stated on the store and the *)
(* local folders, not on a guard of the fix.                               *)

(* P1. Saved content is never lost: every content that the store held as a *)
(*     full copy is still part of what the store holds.                    *)
Inv_SavedTurnsKept ==
    \A c \in saved : storeHead # "none" /\ ~storeTorn /\ c \in basis[storeContent]

(* P2. A turn starts only from saved content (or from nothing): never from *)
(*     a partial folder, never from a turn that was not saved; a hydrate   *)
(*     never returns a blob built from a partial folder; and a hydrate     *)
(*     that reports success leaves a whole copy of what it downloaded.     *)
Inv_TurnBaseSaved ==
    /\ "turnOnTorn" \notin gh
    /\ "turnOnUnsaved" \notin gh
    /\ "hydratedTorn" \notin gh
    /\ "hydratedDamaged" \notin gh

(* P3. No write replaces the store's content with content that does not    *)
(*     build on it.                                                        *)
Inv_StoreNeverGoesBack == "storeWentBack" \notin gh

(* P4. A clean, whole local folder is never deleted while the store holds  *)
(*     neither its content nor a versioned chain.                          *)
Inv_OnlyCopyNotDeleted == "onlyCopyDeleted" \notin gh
(*     The stronger form (also when a versioned chain exists) is a design  *)
(*     limit: the store wins over an unmarked local folder.                *)
Inv_NoCopyDeletedEver ==
    /\ "onlyCopyDeleted" \notin gh
    /\ "staleCopyDeleted" \notin gh

(* P5. The store never holds a blob built from a partial folder. This      *)
(*     checks the legacy uploads. A versioned commit of a turn that        *)
(*     started on a partial folder, or on a hydrate of such a blob, breaks *)
(*     P2 at the turn's start, earlier in the same trace.                  *)
Inv_StoreNeverTorn == ~storeTorn

(* P6. A turn is saved at most once.                                       *)
Inv_TurnSavedOnce == "turnSavedTwice" \notin gh

(* Promises of the first turn's discard (issue #520, modes "pr525" and     *)
(* "d520").                                                                *)

(* D1. A discard never removes a snapshot that a turn of this session      *)
(*     saved: not a save of the same turn by another attempt, not a save   *)
(*     of a later turn.                                                    *)
Inv_DiscardKeepsSavedTurns == "discardedSavedTurn" \notin gh

(* D2. A discard removes only the snapshot that its turn's start found:    *)
(*     the very one (the same ETag), not another with the same version and *)
(*     key.                                                                *)
Inv_DiscardOnlyFound == "discardedNotFound" \notin gh

(* D3. Once a first turn's discard removed the earlier use's snapshot, the *)
(*     store never holds that conversation again. A later turn restores    *)
(*     what the store holds, so the session would continue the earlier     *)
(*     use's conversation.                                                 *)
Inv_DiscardedStaysGone == "earlierCameBack" \notin gh
(*     The part of D3 that the store's write conditions own: no write that *)
(*     was allowed by a read from before the discard brings it back.       *)
Inv_NoStaleWriteAfterDiscard == "earlierCameBackStale" \notin gh

(* D4. A discard that reports a delete has removed the snapshot.           *)
Inv_DiscardReportIsTrue == "discardReportedKept" \notin gh

(* Core safety invariants (first pass)                                     *)

(* 1. A versioned head is never replaced by a legacy upload or older state.*)
Inv_VersionedNeverReplaced ==
    /\ "versionedReplacedByLegacy" \notin gh
    /\ "versionedRegressed" \notin gh
    /\ everVersioned => (storeHead = "versioned" /\ storeVer = maxCommittedVer)

(* 2. A committed turn is never lost from the store.                       *)
Inv_NoCommittedTurnLost ==
    maxCommittedVer > 0 =>
        /\ storeHead = "versioned"
        /\ storeVer = maxCommittedVer
        /\ storeContent = maxCommittedContent

(* 3. Hydrate returns only committed content.                              *)
Inv_HydrateOnlyCommitted ==
    /\ "hydratedUncommitted" \notin gh
    /\ \A w \in Workers : lastHydrated[w] = 0 \/ lastHydrated[w] \in committedContents

(* 4. No upload follows a failed probe (per-guard + combined).             *)
Inv_NoDehydrateUploadAfterFail == "dehydrateUploadAfterFail" \notin gh
Inv_NoCheckpointUploadAfterFail == "checkpointUploadAfterFail" \notin gh
Inv_NoOther404Absent == "other404TreatedAbsent" \notin gh
Inv_NoUploadAfterFailedProbe ==
    /\ Inv_NoDehydrateUploadAfterFail
    /\ Inv_NoCheckpointUploadAfterFail
    /\ Inv_NoOther404Absent

(* 5. Item 3: sweepIdleSessions skips (never enters legacy dehydrate)      *)
(*    when probeSnapshot fails.                                            *)
Inv_SweepSkipsFailedProbe == "sweepEnteredLegacyAfterFail" \notin gh
Inv_NoSweepOverwrite == "sweepOverwroteVersioned" \notin gh

(* 6. Conditional CAS prevents a stale CommitWrite from overwriting.       *)
Inv_CasProtectsVersionedHead == "casOverwrite" \notin gh

(* Design-limit safety check: nothing publishes during permanent outage.   *)
Inv_NothingPublishedInOutage ==
    storeHead = InitialHead /\ storeVer = InitVer /\ storeEtag = InitEtag

(* Control check: when local disk survives exit, drain loses no legacy dir.*)
Inv_LegacySurvivesWhenDiskSurvives == "drainLegacyLost" \notin gh

(* Non-vacuity and design-limit witnesses (each expected to be violated).  *)
W_NoStaleUnmarkedSkipped == "staleUnmarkedSkipped" \notin gh
W_NoCasRejected == "casRejected" \notin gh
W_NoHydratedCommitted == "hydratedCommitted" \notin gh
W_NoOutageBlock == "outageBlockedPublish" \notin gh
W_NoDrainLegacyLoss == "drainLegacyLost" \notin gh
W_NoCommitReplyLost == "commitReplyLost" \notin gh
W_NoRecoveredCommitted == "recoveredCommitted" \notin gh
W_NoLegacyReplyLost == "legacyReplyLost" \notin gh
W_NoCrashAfterMarker == "crashAfterMarker" \notin gh
W_NoCrashBeforeLocalDelete == "crashBeforeLocalDelete" \notin gh
W_NoCrashBeforeMarker == "crashBeforeMarker" \notin gh
W_NoTornLeft == "tornLeft" \notin gh
W_NoStaleCopyDeleted == "staleCopyDeleted" \notin gh
W_NoLegacyCondLost == "legacyCondLost" \notin gh
W_NoReapedHydrateFailed == "reapedHydrateFailed" \notin gh
W_NoSlowHydrateInstalled == "slowHydrateInstalled" \notin gh
(* Issue #520: the discard happens, its conditions refuse it, each race is reached. *)
W_NoDiscardLanded == "discardLanded" \notin gh
W_NoDiscardRefused == "discardRefused" \notin gh
W_NoDiscardFoundGone == "discardFoundGone" \notin gh
W_NoDiscardCondRefused == "discardCondRefused" \notin gh
W_NoDiscardLostToCommit == "discardLostToCommit" \notin gh
W_NoDiscardLostToLegacy == "discardLostToLegacy" \notin gh
W_NoDiscardSkippedLaterTurn == "discardSkippedLaterTurn" \notin gh
W_NoDiscardReplyLost == "discardReplyLost" \notin gh
W_NoDiscardRetryRefused == "discardRetryRefused" \notin gh
W_NoDiscardFailed == "discardFailed" \notin gh
W_NoCrashInFirstTurn == "crashInFirstTurn" \notin gh
W_NoDiscardAfterCrash == "discardAfterCrash" \notin gh
W_NoLegacyLostAfterDiscard == "legacyLostAfterDiscard" \notin gh
W_NoCasLooped == "casLooped" \notin gh
W_NoCasReprobed == "casReprobed" \notin gh
W_NoSweepUploadAfterDiscard == "sweepUploadAfterDiscard" \notin gh
W_NoKeyChanged == "keyChanged" \notin gh
W_NoFsLockLost == "fsLockLost" \notin gh
W_NoDiscardUnlinkFailed == "discardUnlinkFailed" \notin gh
\* Two attempts of the first turn are before their bodies at once (a second worker's first turn).
W_NoTwinFirstAttempts == ~(\A w \in Workers : wPhase[w] \in FtPhases)
\* The idle sweep works on one worker's folder while the other worker's first turn is before its body.
W_NoSweepBesideFirstTurn ==
    ~(\E w, v \in Workers : wPhase[w] \in FtPhases
        /\ wPhase[v] \in {"sweep_probed", "sweep_ckpt", "sweep_deh", "sweep_ckpt_probed", "sweep_deh_probed"})
\* A worker holds a clean copy of the earlier use's conversation after the discard (a hydrate beside the discard).
W_NoEarlierCopyAfterDiscard ==
    ~("discardLanded" \in gh /\ \E w \in Workers : localDir[w] /\ ~localDirty[w] /\ localContent[w] \in Earlier)
=============================================================================
