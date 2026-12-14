---------------------------- MODULE SnapshotStore ----------------------------
(***************************************************************************)
(* Issue #317 + #520: session snapshot storage across two workers and the  *)
(* hydrate / dehydrate / checkpoint / commit / sweep / first-turn discard  *)
(* protocol.                                                               *)
(*                                                                         *)
(* One session, two workers ("w1", "w2"). Store head is "none", "legacy"   *)
(* (version 0), or "versioned" (version >= 1 with ETag and turnKey).       *)
(*                                                                         *)
(* Modes:                                                                  *)
(*  - "main", "pr499", "item3", "pass2", "fix": issue #317 batches ss1-ss3 *)
(*    (unchanged).                                                         *)
(*  - "pr525": PR 525 as first published (bcca8481): conditional discard   *)
(*    on first turn; filesystem discard swallows unlink errors and unlinks *)
(*    archive before metadata.                                             *)
(*  - "d520": PR 525 after fix rounds (ss4 + ss5):                         *)
(*      (1) Filesystem discard throws on unlink errors other than ENOENT;  *)
(*      (2) Fix A (P1): for snapshots whose metadata names tarFile (all    *)
(*          versioned snapshots at epoch 0 and epoch >= 1), filesystem     *)
(*          discard removes any leftover epoch-0 fixed-name archive first, *)
(*          then meta.json (single atomic delete point), then the versioned*)
(*          archive. Fixed-name legacy snapshots (no tarFile) keep main's  *)
(*          pre-existing two-file metadata/archive window (not covered).   *)
(*      (3) Fix B (P2): non-conditional paths (custom-legacy, custom-      *)
(*          nodiscard, and built-in store with no-snapshot payload) skip   *)
(*          pre-open discard and run main's best-effort turn-0 reset       *)
(*          delete inside getOrCreate (FtOpen), after SDK client init.     *)
(*                                                                         *)
(* Batch ss6 actions and remaining combined steps:                         *)
(*  - FtTake, FtProbe, FtRestore (foreign HEAD -> own-key download always  *)
(*    hydrates via resolveFromStore; only own-key HEAD calls               *)
(*    recoverAlreadyCommitted), FtRemoveDir (can fail before rename),      *)
(*    FtReadRow (independent CMS read, deleted-row), FtDiscardHead/Delete/ *)
(*    InflightDeleteLand, FtDiscardFsProbe/FsLockReap/FtDiscardFsUnlink,   *)
(*    FtOpen (pre-reset failure, best-effort compat delete + no-op option, *)
(*    post-delete failure), FtOpenRecoverProbe/Hydrate/FtOpenRetry/        *)
(*    FtLossyOpen, FtWriteSentinel, FtTurnStart, FtStopTurn.               *)
(*  - Remaining combined steps (stated explicitly): FtRestore combines     *)
(*    download, temp-dir extract, atomic swap and marker write;            *)
(*    FsCommitRenameMeta combines temp-meta write, atomic meta rename and  *)
(*    best-effort superseded-tar GC; PutLegacyFs combines legacy tar and   *)
(*    meta rename; StartTurn keeps ss1-ss3 turn>1 preamble+open+sentinel.  *)
(*                                                                         *)
(* Not modelled:                                                           *)
(*  - fixed-name legacy (no tarFile) two-file codec/metadata window on     *)
(*    partial discard + interrupted legacy write (pre-existing on main);   *)
(*  - actual epoch directory enumeration and per-file epoch GC failures;   *)
(*  - multi-session interference; two processes sharing one local folder;  *)
(*  - wall-clock eviction timers; two legacy copies with different content *)
(*    (last writer wins); blob meta.json mirror and size cache;            *)
(*  - explicit corrupted-transcript reset, epoch-start reset, and session  *)
(*    delete (unconditional store deletes that predate this PR);           *)
(*  - an older build that saves only legacy snapshots on every turn;       *)
(*  - an attempt of the earlier use still running after a system-session   *)
(*    restart resets turnHigh;                                             *)
(*  - lost CAS lock inside FS commitSnapshot or writeLegacySnapshot (#527);*)
(*  - corrupt/unreadable metadata file in FS discardSnapshot (lenient read)*)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
    InitialHead,        \* "none", "legacy", "versioned"
    InitialLegacyLocal, \* TRUE: w1 starts with an unmarked clean legacy-only local folder
    MaxCommits,         \* maximum new versioned turns committed (1..2)
    AllowLockLoss,      \* TRUE: at most one lock loss so both workers hold local folders
    AllowStorageFault,  \* TRUE: probes/calls may return "failed" or "other404"
    PermanentOutage,    \* TRUE: every probe returns "failed" or "other404"
    LocalSurvivesExit,  \* TRUE: worker-local folder survives process exit after drain
    Mode,               \* "main", "pr499", "item3", "pass2", "fix", "pr525", "d520"
    Fault,              \* "none", or one deliberate fault switch
    Hostile,            \* subset of HostileKinds
    MaxEnvFaults,       \* 0..2: how many hostile transitions may fire
    Store,              \* "blob", "fs", "custom-legacy", "custom-nodiscard", "no-snapshot"
    Proposed            \* "none", "found-etag", "fs-legacy-bound", "first-base-0", "commit-no-head"

TearKinds == {"tear-swap", "tear-extract", "tear-delete", "tear-sweep"}
HostileKinds == {
    "reply-lost", "crash", "tear-discard", "stale-probe", "reap",
    "cas-loop", "fs-lock-lost", "unlink-fail", "key-change",
    "absence-aba", "own-key-rerun", "open-recover", "deleted-row",
    "missing-etag", "cms-fail", "leftover-legacy", "epoch-leftover",
    "stop-turn", "open-fail-early", "delete-noop"
} \cup TearKinds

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
    "discard-swallow-unlink", "discard-archive-first", "no-compat-discard"
}
ASSUME Hostile \subseteq HostileKinds
ASSUME MaxEnvFaults \in 0..2
ASSUME Store \in {"blob", "fs", "custom-legacy", "custom-nodiscard", "no-snapshot"}
ASSUME Proposed \in {"none", "found-etag", "fs-legacy-bound", "first-base-0", "commit-no-head"}
ASSUME Store = "fs" =>
    /\ Mode \in {"pr525", "d520"} /\ ~AllowStorageFault /\ ~PermanentOutage
    /\ Hostile \cap {"reply-lost", "cas-loop", "missing-etag"} = {}
ASSUME Store \in {"custom-legacy", "custom-nodiscard", "no-snapshot"} =>
    /\ Mode \in {"pr525", "d520"} /\ ~PermanentOutage
    /\ Hostile \cap {"fs-lock-lost", "unlink-fail", "leftover-legacy", "epoch-leftover"} = {}
ASSUME Store = "blob" => Hostile \cap {"fs-lock-lost", "unlink-fail", "leftover-legacy", "epoch-leftover"} = {}
ASSUME (Hostile \cap {"key-change", "absence-aba", "own-key-rerun", "open-recover", "deleted-row",
                      "missing-etag", "cms-fail", "leftover-legacy", "epoch-leftover", "stop-turn",
                      "open-fail-early", "delete-noop"} # {})
    => Mode \in {"pr525", "d520"}
ASSUME (Fault \in {"discard-no-compare", "discard-no-etag", "discard-no-row-check",
                   "discard-swallow-unlink", "discard-archive-first", "no-compat-discard"}
        \/ Proposed # "none")
    => Mode \in {"pr525", "d520"}

Workers == {"w1", "w2"}
InitVer == IF InitialHead = "versioned" THEN 1 ELSE 0
InitEtag == IF InitialHead = "none" THEN 0 ELSE 1
InitContent == IF InitialHead = "none" THEN 0 ELSE 1
MaxVer == IF Mode \in {"pr525", "d520"} THEN InitVer + MaxCommits + 1 ELSE InitVer + MaxCommits
MaxStarts == MaxCommits + 1
MaxContent == 1 + MaxStarts + 1
MaxLegacyOps == IF "absence-aba" \in Hostile THEN 2 ELSE 1
MaxSweeps == 2
MaxEtag == InitEtag + MaxStarts + MaxLegacyOps + (2 * MaxSweeps) + 2 + MaxEnvFaults

AfterPr499 == Mode \in {"pr499", "item3", "pass2", "fix", "pr525", "d520"}
FailClosedDehydrate == AfterPr499 /\ Fault # "fail-open-dehydrate"
FailClosedCheckpoint == AfterPr499 /\ Fault # "fail-open-checkpoint"
Strict404 == AfterPr499 /\ Fault # "any-404-absent"
FailClosedSweep == Mode \in {"item3", "pass2", "fix", "pr525", "d520"} /\ Fault # "swallow-sweep-probe"
CasEnabled == Fault # "no-cas-condition"
AtomicLocal == Mode \in {"pass2", "fix", "pr525", "d520"} /\ Fault # "torn-local-replace"
AtomicDiscard == Mode \in {"fix", "pr525", "d520"} /\ Fault # "torn-local-replace"
CondLegacy == Mode \in {"fix", "pr525", "d520"} /\ Fault # "legacy-no-condition"
ReapByRename == Mode \in {"fix", "pr525", "d520"} /\ Fault # "reap-in-place"
D520 == Mode \in {"pr525", "d520"}
UnlinkThrows == Mode = "d520" /\ Fault # "discard-swallow-unlink"
MetaBeforeArchive == Mode = "d520" /\ Fault # "discard-archive-first"
CompatDiscard == Mode = "d520" /\ Fault # "no-compat-discard"
Earlier == IF D520 THEN {1} ELSE {}
Fs == Store = "fs"
CustomLegacy == Store = "custom-legacy"
CustomNoDiscard == Store = "custom-nodiscard"
NoSnapshot == Store = "no-snapshot"
CompatReset == CustomLegacy \/ CustomNoDiscard \/ NoSnapshot
AltKey == MaxCommits + 1
TurnOf(k) == IF k = AltKey THEN 1 ELSE k

VARIABLES
    storeHead,
    storeVer,
    storeEtag,
    storeContent,
    storeTurnKey,
    storeTorn,
    wPhase,
    wProbeRes,
    wDraining,
    localDir,
    localContent,
    localMarker,
    localHash,
    localDirty,
    localTorn,
    wBaseVer,
    wTurnKey,
    wCondKind,
    wCondEtag,
    wNextVer,
    lastHydrated,
    hydRoot,
    hydContent,
    hydVer,
    hydTorn,
    hydPreDiscard,
    lockOwner,
    nextTurn,
    lockLosses,
    turnStarts,
    legacyOps,
    sweepCount,
    envFaults,
    committedContents,
    saved,
    everVersioned,
    maxCommittedVer,
    maxCommittedContent,
    basis,
    landedKeys,
    gh,
    wFoundKind,
    wFoundVer,
    wFoundKey,
    wFoundEtag,
    wNewC,
    turnHigh,
    firstKey,
    fsMeta,
    fsTars,
    fsLockHolder,
    fsEpochLeftover,
    wFsPlan,
    wFsTarSlot,
    inflightDel,
    crashedFtC,
    wProbeOwnKey

store == <<storeHead, storeVer, storeEtag, storeContent, storeTurnKey, storeTorn>>
local == <<localDir, localContent, localMarker, localHash, localDirty, localTorn>>
commitCtx == <<wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer>>
counters == <<lockLosses, turnStarts, legacyOps, sweepCount, envFaults>>
history == <<committedContents, saved, everVersioned, maxCommittedVer, maxCommittedContent, basis, landedKeys>>
hydr == <<hydRoot, hydContent, hydVer, hydTorn, hydPreDiscard>>
histNoBasis == <<committedContents, saved, everVersioned, maxCommittedVer, maxCommittedContent, landedKeys>>
found == <<wFoundKind, wFoundVer, wFoundKey, wFoundEtag, wNewC>>
fsVars == <<fsMeta, fsTars, fsLockHolder, fsEpochLeftover, wFsPlan, wFsTarSlot>>
d520 == <<found, turnHigh, firstKey, inflightDel, crashedFtC, wProbeOwnKey>>

vars == <<
    store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, hydr,
    lockOwner, nextTurn, counters, history, gh, d520, fsVars
>>

ProbedPhases == {"ckpt_probed", "deh_probed", "sweep_ckpt_probed", "sweep_deh_probed"}
DeletePhases == {"deh_delete", "sweep_deh_delete"}
HydPhases == {"hyd_swap", "hyd_extract"}
FtPhases == {
    "ft_taken", "ft_restore", "ft_rm_dir", "ft_row",
    "ft_discard", "ft_delete", "ft_delete_retry", "ft_fs_unlink",
    "ft_open", "ft_open_recover", "ft_open_recover_hyd", "ft_open_retry", "ft_lossy_open",
    "ft_sentinel", "ft_turn_start"
}
Phases == {
    "idle", "turn_running", "commit_probed", "commit_loop", "fs_commit_tar",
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

StoreBasis == IF storeHead = "none" \/ storeTorn THEN {} ELSE basis[storeContent]
WentBack(nb) == IF ~((StoreBasis \ Earlier) \subseteq nb) THEN {"storeWentBack"} ELSE {}
OldFlag(w) == IF w = "w1" THEN "probeOld-w1" ELSE "probeOld-w2"
ProbesNowOld == {OldFlag(v) : v \in {x \in Workers : wPhase[x] \in ProbedPhases \cup {"commit_probed"}}}
Release(w) == IF lockOwner = w THEN "none" ELSE lockOwner

Trusted(w) == localDir[w] /\ ~localDirty[w] /\ localTorn[w] # "noanchor"
Warm(w, rp) ==
    /\ Trusted(w)
    /\ \/ rp \in {"absent", "legacy"}
       \/ (rp = "versioned" /\ localMarker[w] = storeVer /\ localHash[w] = storeContent)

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

TearLocal(w) ==
    \E a \in {"anchor", "noanchor"}, keepSentinel \in BOOLEAN, keepMarker \in BOOLEAN :
        /\ localTorn' = [localTorn EXCEPT ![w] = a]
        /\ localDirty' = [localDirty EXCEPT ![w] = localDirty[w] /\ keepSentinel]
        /\ localMarker' = [localMarker EXCEPT ![w] = IF keepMarker THEN localMarker[w] ELSE 0]
        /\ localHash' = [localHash EXCEPT ![w] = IF keepMarker THEN localHash[w] ELSE 0]
        /\ UNCHANGED <<localDir, localContent>>

EmptyFsMeta == [present |-> FALSE, ver |-> 0, key |-> 0, hash |-> 0, tarVer |-> 0, etag |-> 0]
EmptyFsTar == [present |-> FALSE, content |-> 0, torn |-> FALSE]
EmptyInflight == [active |-> FALSE, etag |-> 0, foundEtag |-> 0, noEtag |-> FALSE, attemptC |-> 0]

FsSlotOf(m) == IF m.present /\ m.tarVer > 0 THEN m.tarVer ELSE 0
FsVisOf(m, tars) == tars[FsSlotOf(m)].present
FsIsVerOf(m, tars) == FsVisOf(m, tars) /\ m.present /\ m.ver >= 1
FsTornOf(m, tars) == FsIsVerOf(m, tars) /\ m.hash # tars[FsSlotOf(m)].content

SyncStoreFromFs(m, tars, fallbackEtag) ==
    LET slot == FsSlotOf(m)
        vis == tars[slot].present
        isV == vis /\ m.present /\ m.ver >= 1
    IN
    /\ storeHead' = IF ~vis THEN "none" ELSE IF isV THEN "versioned" ELSE "legacy"
    /\ storeVer' = IF isV THEN m.ver ELSE 0
    /\ storeContent' = IF vis THEN tars[slot].content ELSE 0
    /\ storeTurnKey' = IF isV THEN m.key ELSE 0
    /\ storeTorn' = IF vis THEN (tars[slot].torn \/ (isV /\ m.hash # tars[slot].content)) ELSE FALSE
    /\ storeEtag' = IF vis /\ m.present THEN m.etag ELSE fallbackEtag

PutLegacy(c, torn) ==
    /\ storeHead' = "legacy"
    /\ storeVer' = 0
    /\ storeEtag' = storeEtag + 1
    /\ storeContent' = c
    /\ storeTurnKey' = 0
    /\ storeTorn' = torn

PutLegacyFs(c, torn) ==
    LET ne == storeEtag + 1
        nm == [present |-> TRUE, ver |-> 0, key |-> 0, hash |-> 0, tarVer |-> 0, etag |-> ne]
        nt == [fsTars EXCEPT ![0] = [present |-> TRUE, content |-> c, torn |-> torn]]
    IN
    /\ fsMeta' = nm
    /\ fsTars' = nt
    /\ SyncStoreFromFs(nm, nt, ne)
    /\ UNCHANGED <<fsLockHolder, fsEpochLeftover, wFsPlan, wFsTarSlot>>

Bump(ll, ts, lo, sc, ef) ==
    /\ lockLosses' = lockLosses + ll
    /\ turnStarts' = turnStarts + ts
    /\ legacyOps' = legacyOps + lo
    /\ sweepCount' = sweepCount + sc
    /\ envFaults' = envFaults + ef

InitFsMeta ==
    IF ~Fs \/ InitialHead = "none" THEN EmptyFsMeta
    ELSE IF InitialHead = "versioned"
         THEN [present |-> TRUE, ver |-> 1, key |-> 0, hash |-> 1, tarVer |-> 1, etag |-> 1]
         ELSE [present |-> TRUE, ver |-> 0, key |-> 0, hash |-> 0, tarVer |-> 0, etag |-> 1]

InitFsTars ==
    [p \in 0..MaxVer |->
        IF ~Fs THEN EmptyFsTar
        ELSE IF p = 0 /\ (InitialHead = "legacy" \/ "leftover-legacy" \in Hostile)
             THEN [present |-> TRUE, content |-> 1, torn |-> FALSE]
        ELSE IF p = 1 /\ InitialHead = "versioned"
             THEN [present |-> TRUE, content |-> 1, torn |-> FALSE]
        ELSE EmptyFsTar]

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
    /\ localDir = [w \in Workers |-> ((w = "w1" /\ InitialLegacyLocal) \/ "absence-aba" \in Hostile)]
    /\ localContent = [w \in Workers |-> IF (w = "w1" /\ InitialLegacyLocal) \/ "absence-aba" \in Hostile THEN 1 ELSE 0]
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
    /\ hydPreDiscard = [w \in Workers |-> FALSE]
    /\ lockOwner = "none"
    /\ nextTurn = 1
    /\ lockLosses = 0
    /\ turnStarts = 0
    /\ legacyOps = 0
    /\ sweepCount = 0
    /\ envFaults = 0
    /\ committedContents =
        (IF InitialHead # "none" THEN {InitContent} ELSE {})
        \cup (IF InitialLegacyLocal \/ "absence-aba" \in Hostile THEN {1} ELSE {})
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
    /\ fsMeta = InitFsMeta
    /\ fsTars = InitFsTars
    /\ fsLockHolder = "none"
    /\ fsEpochLeftover = (Fs /\ "epoch-leftover" \in Hostile)
    /\ wFsPlan = [w \in Workers |-> <<>>]
    /\ wFsTarSlot = [w \in Workers |-> 0]
    /\ inflightDel = EmptyInflight
    /\ crashedFtC = 0
    /\ wProbeOwnKey = [w \in Workers |-> FALSE]

HydrateFlags ==
    (IF storeContent > 0 /\ storeContent \notin committedContents THEN {"hydratedUncommitted"}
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
                            \cup (IF localContent[w] > 0 /\ localContent[w] \notin committedContents THEN {"turnOnUnsaved"} ELSE {})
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
                     \cup (IF D520 /\ nextTurn > 1 /\ hydrate /\ storeEtag = InitEtag /\ storeContent \in Earlier
                           THEN {"reusedEarlierAfterFreshStart"} ELSE {})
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
    /\ ~Fs /\ ~CustomLegacy /\ ~NoSnapshot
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
                /\ gh' = (gh \ {OldFlag(w)}) \cup Reprobed(w) \cup Add404(p)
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
    /\ ~Fs /\ wPhase[w] = "commit_probed"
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
                 /\ gh' = (gh \ {OldFlag(w)}) \cup {"casRejected"}
                 /\ UNCHANGED counters
              \/ \* commitSnapshot's loop: probe the head again and decide again, in place
                 /\ HostileOn("cas-loop")
                 /\ wPhase' = [wPhase EXCEPT ![w] = "commit_loop"]
                 /\ gh' = (gh \ {OldFlag(w)}) \cup {"casRejected", "casLooped"}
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
                    \cup (IF "discardLanded" \in gh /\ basis[nc] \cap Earlier # {}
                          THEN {"earlierCameBack"} \cup (IF OldFlag(w) \in gh THEN {"earlierCameBackStale"} ELSE {})
                          ELSE {})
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
                 /\ gh' = (gh \ {OldFlag(w)}) \cup landFlags
                 /\ UNCHANGED counters
              \/ \* "lost", retried in place (commitTurnSnapshot's transient retry)
                 /\ HostileOn("reply-lost") /\ lockOwner = w
                 /\ wPhase' = [wPhase EXCEPT ![w] = "turn_running"]
                 /\ gh' = (gh \ {OldFlag(w)}) \cup landFlags \cup {"commitReplyLost"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED <<local, lockOwner, nextTurn>>
              \/ \* "lost", given up: the activity fails (or the process died before the marker)
                 /\ (HostileOn("reply-lost") \/ HostileOn("crash"))
                 /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                 /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
                 /\ gh' = (gh \ {OldFlag(w)}) \cup landFlags \cup {"commitReplyLost"}
                 /\ Bump(0, 0, 0, 0, 1)
                 /\ UNCHANGED <<local, nextTurn>>
              \/ \* "crash-after-marker"
                 /\ HostileOn("crash")
                 /\ SetLocal(w, nc, nv, nc, TRUE)
                 /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                 /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
                 /\ gh' = (gh \ {OldFlag(w)}) \cup landFlags \cup {"crashAfterMarker"}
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
    /\ ("stale-probe" \in Hostile \/ ~(Fs /\ fsLockHolder # "none"))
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
    /\ (Fs => fsLockHolder = "none")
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
              /\ UNCHANGED <<store, local, counters, history, fsVars>>
          ELSE IF ProbeThrows(p) THEN
              \* Fail open (main / fault): upload the legacy blob without a known head.
              /\ PutLegacy(localContent[w], torn)
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
              /\ gh' = g0 \cup {failFlag} \cup replaced \cup WentBack(upBasis)
              /\ UNCHANGED <<local, counters, history, fsVars>>
          ELSE IF ResolvedProbe(p) = "versioned" THEN
              \* Versioned head seen: no upload; a dehydrate releases the local files only.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
              /\ gh' = g0 \cup Add404(p)
              /\ UNCHANGED <<store, local, counters, history, fsVars>>
          ELSE IF ~isCkpt /\ localTorn[w] = "noanchor" THEN
              \* dehydrate's layout check (waitForSessionSnapshot) refuses a folder without workspace.yaml.
              \* On the sweep's path, _dehydrateUnlocked then deletes the folder when its checkpoint did
              \* not throw (the checkpoint fallback); the model lets either happen.
              /\ \/ wPhase' = [wPhase EXCEPT ![w] = afterDehFail]
                 \/ (isSweep /\ wPhase' = [wPhase EXCEPT ![w] = delPhase])
              /\ gh' = g0 \cup Add404(p)
              /\ UNCHANGED <<store, local, counters, history, fsVars>>
          ELSE IF CondLegacy /\ ~condOK THEN
              \* Item 4: the head changed after the probe; the upload's condition fails (409/412).
              \* Nothing is written and the folder stays. _dehydrateUnlocked logs a lost checkpoint
              \* and goes on to its dehydrate, which probes again; a lost dehydrate throws.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE afterDehFail]
              /\ gh' = g0 \cup Add404(p) \cup {"legacyCondLost"}
                   \cup (IF "discardLanded" \in gh THEN {"legacyLostAfterDiscard"} ELSE {})
                   \cup (IF ~isCkpt /\ "discardLanded" \in gh THEN {"dehydrateLostAfterDiscard"} ELSE {})
              /\ UNCHANGED <<store, local, counters, history, fsVars>>
          ELSE
              \* Absent or legacy probe (or other404 misread as absent): the legacy upload. Before
              \* the third pass it is unconditional; with it, the probe's condition holds here.
              /\ IF Fs THEN PutLegacyFs(localContent[w], torn) ELSE (/\ PutLegacy(localContent[w], torn) /\ UNCHANGED fsVars)
              /\ committedContents' = IF storeHead # "versioned" /\ localContent[w] > 0 /\ ~torn
                                      THEN committedContents \cup {localContent[w]}
                                      ELSE committedContents
              /\ saved' = IF torn \/ localContent[w] = 0 THEN saved ELSE saved \cup ({localContent[w]} \ Earlier)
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
    /\ hydPreDiscard' = [hydPreDiscard EXCEPT ![w] = D520 /\ "discardLanded" \notin gh /\ storeContent \in Earlier]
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
                   hydPreDiscard, lockOwner, nextTurn, counters, history, gh>>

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
                (IF hydContent[w] > 0 /\ hydContent[w] \notin committedContents THEN {"hydratedUncommitted"}
                 ELSE IF hydVer[w] > 0 THEN {"hydratedCommitted"} ELSE {})
                \cup (IF hydTorn[w] THEN {"hydratedTorn"} ELSE {})
       IN
       /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
       /\ hydRoot' = [hydRoot EXCEPT ![w] = "none"]
       /\ hydContent' = [hydContent EXCEPT ![w] = 0]
       /\ hydVer' = [hydVer EXCEPT ![w] = 0]
       /\ hydTorn' = [hydTorn EXCEPT ![w] = FALSE]
       /\ hydPreDiscard' = [hydPreDiscard EXCEPT ![w] = FALSE]
       /\ CASE hydRoot[w] = "live" ->
                /\ SetLocal(w, hydContent[w], m, h, FALSE)
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = hydContent[w]]
                /\ gh' = gh \cup returned \cup {"slowHydrateInstalled"} \cup DeleteFlags(w)
                     \cup (IF hydPreDiscard[w] /\ "discardLanded" \in gh THEN {"hydrateSpanAcrossDiscard"} ELSE {})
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
(* Physical two-step filesystem commit under scoped fsLockHolder           *)
(* (session-store.ts commitSnapshot lines 880-940). Unlocked readers and   *)
(* CMS run freely between FsCommitRenameTar and FsCommitRenameMeta.        *)

FsCommitRenameTar(w) ==
    /\ Fs /\ fsLockHolder = "none"
    /\ wPhase[w] = "turn_running" /\ lockOwner = w
    /\ IF storeHead = "versioned" /\ storeTurnKey = wTurnKey[w] /\ (storeVer = wBaseVer[w] + 1 \/ NoHead(w)) THEN
           /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
           /\ lockOwner' = Release(w)
           /\ SetLocal(w, storeContent, storeVer, storeContent, FALSE)
           /\ nextTurn' = IF TurnOf(wTurnKey[w]) = nextTurn THEN nextTurn + 1 ELSE nextTurn
           /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
           /\ gh' = gh \cup HydrateFlags
           /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, counters, history, fsVars>>
       ELSE IF storeHead # "none" /\ (storeVer # wBaseVer[w] \/ NoHead(w)) THEN
           /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
           /\ lockOwner' = Release(w)
           /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, nextTurn, counters, history, gh, fsVars>>
       ELSE
           LET nv == IF storeHead = "none" THEN wBaseVer[w] + 1 ELSE storeVer + 1
               nc == localContent[w]
               nt == [fsTars EXCEPT ![nv] = [present |-> TRUE, content |-> nc, torn |-> FALSE]]
           IN
           /\ fsLockHolder' = w
           /\ fsTars' = nt
           /\ SyncStoreFromFs(fsMeta, nt, storeEtag)
           /\ wPhase' = [wPhase EXCEPT ![w] = "fs_commit_tar"]
           /\ wNextVer' = [wNextVer EXCEPT ![w] = nv]
           /\ UNCHANGED <<fsMeta, fsEpochLeftover, wFsPlan, wFsTarSlot, wProbeRes, wDraining, local,
                          wBaseVer, wTurnKey, wCondKind, wCondEtag, lastHydrated, lockOwner, nextTurn, counters, history, gh>>

FsCommitRenameMeta(w) ==
    /\ Fs /\ wPhase[w] = "fs_commit_tar"
    /\ \/ /\ (HostileOn("crash") \/ HostileOn("unlink-fail"))
          /\ fsLockHolder' = IF fsLockHolder = w THEN "none" ELSE fsLockHolder
          /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
          /\ lockOwner' = Release(w)
          /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
          /\ Bump(0, 0, 0, 0, 1)
          /\ UNCHANGED <<store, fsMeta, fsTars, fsEpochLeftover, wFsPlan, wFsTarSlot, wProbeRes, wDraining,
                         local, wBaseVer, wTurnKey, wCondKind, wCondEtag, lastHydrated, nextTurn, history, gh>>
       \/ LET nv == wNextVer[w]
              nc == localContent[w]
              ne == storeEtag + 1
              prevSlot == FsSlotOf(fsMeta)
              nm == [present |-> TRUE, ver |-> nv, key |-> wTurnKey[w], hash |-> nc, tarVer |-> nv, etag |-> ne]
              nt == IF fsMeta.present /\ prevSlot # nv
                    THEN [fsTars EXCEPT ![prevSlot] = EmptyFsTar]
                    ELSE fsTars
              regressed == everVersioned /\ (nv < maxCommittedVer \/ (nv = maxCommittedVer /\ nc # maxCommittedContent))
              landFlags ==
                   (IF regressed THEN {"versionedRegressed"} ELSE {})
                   \cup WentBack(basis[nc])
                   \cup (IF wTurnKey[w] \in landedKeys THEN {"turnSavedTwice"} ELSE {})
                   \cup (IF "discardLanded" \in gh /\ basis[nc] \cap Earlier # {} THEN {"earlierCameBack"} ELSE {})
          IN
          /\ fsMeta' = nm
          /\ fsTars' = nt
          /\ fsLockHolder' = IF fsLockHolder = w THEN "none" ELSE fsLockHolder
          /\ SyncStoreFromFs(nm, nt, ne)
          /\ everVersioned' = TRUE
          /\ maxCommittedVer' = Max2(maxCommittedVer, nv)
          /\ maxCommittedContent' = IF nv > maxCommittedVer THEN nc ELSE maxCommittedContent
          /\ committedContents' = committedContents \cup {nc}
          /\ saved' = saved \cup {nc}
          /\ landedKeys' = landedKeys \cup {wTurnKey[w]}
          /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
          /\ UNCHANGED <<fsEpochLeftover, wFsPlan, wFsTarSlot, wProbeRes, wDraining, wBaseVer, wTurnKey,
                         wCondKind, wCondEtag, lastHydrated, basis>>
          /\ \/ /\ SetLocal(w, nc, nv, nc, FALSE)
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = Release(w)
                /\ nextTurn' = IF TurnOf(wTurnKey[w]) = nextTurn THEN nextTurn + 1 ELSE nextTurn
                /\ gh' = gh \cup landFlags
                /\ UNCHANGED counters
             \/ /\ HostileOn("crash")
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = Release(w)
                /\ gh' = gh \cup landFlags \cup {"crashAfterMarker"}
                /\ Bump(0, 0, 0, 0, 1)
                /\ UNCHANGED <<local, nextTurn>>

-----------------------------------------------------------------------------
(* Issue #520 (modes "pr525" and "d520"): split-step first-turn start,     *)
(* conditional discard (Blob / physical FS / compat stores), open,         *)
(* failed-open recovery, turn start, and stopped first turn.               *)

ClearFoundMeta(w) ==
    /\ wFoundKind' = [wFoundKind EXCEPT ![w] = "none"]
    /\ wFoundVer' = [wFoundVer EXCEPT ![w] = 0]
    /\ wFoundKey' = [wFoundKey EXCEPT ![w] = 0]
    /\ wFoundEtag' = [wFoundEtag EXCEPT ![w] = 0]
    /\ wProbeOwnKey' = [wProbeOwnKey EXCEPT ![w] = FALSE]

ClearFound(w) ==
    /\ ClearFoundMeta(w)
    /\ wNewC' = [wNewC EXCEPT ![w] = 0]

ClearFsWork(w) ==
    /\ wFsPlan' = [wFsPlan EXCEPT ![w] = <<>>]
    /\ wFsTarSlot' = [wFsTarSlot EXCEPT ![w] = 0]
    /\ fsLockHolder' = IF fsLockHolder = w THEN "none" ELSE fsLockHolder

FtEnd(w) ==
    /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
    /\ lockOwner' = Release(w)
    /\ ClearFound(w)
    /\ wBaseVer' = [wBaseVer EXCEPT ![w] = 0]
    /\ wTurnKey' = [wTurnKey EXCEPT ![w] = 0]
    /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
    /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
    /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
    /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]

FtTake(w) ==
    /\ D520 /\ wPhase[w] = "idle" /\ lockOwner = "none" /\ nextTurn = 1
    /\ turnStarts < MaxStarts
    /\ wPhase' = [wPhase EXCEPT ![w] = IF CustomLegacy \/ NoSnapshot THEN "ft_open" ELSE "ft_taken"]
    /\ lockOwner' = w
    /\ wTurnKey' = [wTurnKey EXCEPT ![w] = IF CustomLegacy \/ NoSnapshot THEN 0 ELSE firstKey]
    /\ wNewC' = [wNewC EXCEPT ![w] = 2 + turnStarts]
    /\ Bump(0, 1, 0, 0, 0)
    /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wCondKind, wCondEtag, wNextVer, lastHydrated,
                   nextTurn, history, gh, wFoundKind, wFoundVer, wFoundKey, wFoundEtag, wProbeOwnKey, turnHigh,
                   firstKey, inflightDel, crashedFtC, fsVars>>

FtProbe(w) ==
    /\ wPhase[w] = "ft_taken"
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ FtEnd(w)
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wDraining, local, lastHydrated,
                           nextTurn, counters, history, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
        ELSE
            LET rp == ResolvedProbe(p)
                ownProbe == rp = "versioned" /\ storeTurnKey = wTurnKey[w]
            IN
            IF rp = "absent" THEN
                /\ wBaseVer' = [wBaseVer EXCEPT ![w] = IF Trusted(w) THEN localMarker[w] ELSE 0]
                /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
                /\ gh' = gh \cup Add404(p)
                /\ UNCHANGED <<store, wProbeRes, wDraining, local, wTurnKey, wCondKind, wCondEtag, wNextVer,
                               lastHydrated, lockOwner, nextTurn, counters, history, found, wProbeOwnKey,
                               turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
            ELSE IF Warm(w, rp) /\ ~ownProbe THEN
                /\ wBaseVer' = [wBaseVer EXCEPT ![w] = IF rp = "versioned" THEN localMarker[w] ELSE 0]
                /\ IF CustomNoDiscard THEN
                       /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
                       /\ UNCHANGED <<wFoundKind, wFoundVer, wFoundKey, wFoundEtag>>
                   ELSE
                       /\ wFoundKind' = [wFoundKind EXCEPT ![w] = storeHead]
                       /\ wFoundVer' = [wFoundVer EXCEPT ![w] = storeVer]
                       /\ wFoundKey' = [wFoundKey EXCEPT ![w] = storeTurnKey]
                       /\ wFoundEtag' = [wFoundEtag EXCEPT ![w] = storeEtag]
                       /\ wPhase' = [wPhase EXCEPT ![w] = "ft_rm_dir"]
                /\ gh' = gh \cup Add404(p)
                /\ UNCHANGED <<store, wProbeRes, wDraining, local, wTurnKey, wCondKind, wCondEtag, wNextVer,
                               lastHydrated, lockOwner, nextTurn, counters, history, wNewC, wProbeOwnKey,
                               turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
            ELSE
                /\ wProbeOwnKey' = [wProbeOwnKey EXCEPT ![w] = ownProbe]
                /\ wPhase' = [wPhase EXCEPT ![w] = "ft_restore"]
                /\ gh' = gh \cup Add404(p)
                /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer,
                               lastHydrated, lockOwner, nextTurn, counters, history, found, turnHigh, firstKey,
                               inflightDel, crashedFtC, fsVars>>

FtRestore(w) ==
    /\ wPhase[w] = "ft_restore"
    /\ (Fs => fsLockHolder = "none")
    /\ \/ /\ (storeHead = "none" \/ AllowStorageFault \/ (Fs /\ FsTornOf(fsMeta, fsTars)))
          /\ FtEnd(w)
          /\ UNCHANGED <<store, wDraining, local, lastHydrated, gh,
                         nextTurn, counters, history, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ storeHead # "none" /\ ~(Fs /\ FsTornOf(fsMeta, fsTars))
          /\ LET isV == storeHead = "versioned"
                 ownKey == isV /\ storeTurnKey = wTurnKey[w]
             IN
             IF wProbeOwnKey[w] /\ ownKey THEN
                 /\ SetLocal(w, storeContent, storeVer, storeContent, FALSE)
                 /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                 /\ \/ /\ nextTurn' = IF TurnOf(wTurnKey[w]) = nextTurn THEN nextTurn + 1 ELSE nextTurn
                       /\ FtEnd(w)
                       /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w) \cup {"recoveredCommitted"}
                       /\ UNCHANGED <<store, wDraining, counters, history,
                                      turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
                    \/ /\ HostileOn("own-key-rerun")
                       /\ wBaseVer' = [wBaseVer EXCEPT ![w] = storeVer]
                       /\ wProbeOwnKey' = [wProbeOwnKey EXCEPT ![w] = FALSE]
                       /\ IF CustomNoDiscard THEN
                              /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
                              /\ UNCHANGED <<wFoundKind, wFoundVer, wFoundKey, wFoundEtag>>
                          ELSE
                              /\ wFoundKind' = [wFoundKind EXCEPT ![w] = storeHead]
                              /\ wFoundVer' = [wFoundVer EXCEPT ![w] = storeVer]
                              /\ wFoundKey' = [wFoundKey EXCEPT ![w] = storeTurnKey]
                              /\ wFoundEtag' = [wFoundEtag EXCEPT ![w] = storeEtag]
                              /\ wPhase' = [wPhase EXCEPT ![w] = "ft_rm_dir"]
                       /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w)
                       /\ Bump(0, 0, 0, 0, 1)
                       /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wCondKind, wCondEtag, wNextVer,
                                      lockOwner, nextTurn, history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
             ELSE
                 /\ SetLocal(w, storeContent, IF isV THEN storeVer ELSE 0, IF isV THEN storeContent ELSE 0, FALSE)
                 /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                 /\ wBaseVer' = [wBaseVer EXCEPT ![w] = IF isV THEN storeVer ELSE 0]
                 /\ wProbeOwnKey' = [wProbeOwnKey EXCEPT ![w] = FALSE]
                 /\ IF CustomNoDiscard THEN
                        /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
                        /\ UNCHANGED <<wFoundKind, wFoundVer, wFoundKey, wFoundEtag>>
                    ELSE
                        /\ wFoundKind' = [wFoundKind EXCEPT ![w] = storeHead]
                        /\ wFoundVer' = [wFoundVer EXCEPT ![w] = storeVer]
                        /\ wFoundKey' = [wFoundKey EXCEPT ![w] = storeTurnKey]
                        /\ wFoundEtag' = [wFoundEtag EXCEPT ![w] = storeEtag]
                        /\ wPhase' = [wPhase EXCEPT ![w] = "ft_rm_dir"]
                 /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w)
                      \cup (IF ~wProbeOwnKey[w] /\ ownKey THEN {"foreignHeadOwnKeyHydrate"} ELSE {})
                 /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wCondKind, wCondEtag, wNextVer,
                                lockOwner, nextTurn, counters, history, wNewC, turnHigh, firstKey,
                                inflightDel, crashedFtC, fsVars>>

FtRemoveDir(w) ==
    /\ wPhase[w] = "ft_rm_dir"
    /\ \/ /\ AllowStorageFault
          /\ FtEnd(w)
          /\ UNCHANGED <<store, wDraining, local, lastHydrated, nextTurn, counters, history, gh,
                         turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ ClearLocal(w)
          /\ wPhase' = [wPhase EXCEPT ![w] = "ft_row"]
          /\ gh' = gh \cup DeleteFlags(w)
          /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, counters,
                         history, found, wProbeOwnKey, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>

FtReadRow(w) ==
    /\ wPhase[w] = "ft_row"
    /\ \/ /\ (AllowStorageFault \/ HostileOn("cms-fail"))
          /\ FtEnd(w)
          /\ IF "cms-fail" \in Hostile /\ ~AllowStorageFault THEN Bump(0, 0, 0, 0, 1) ELSE UNCHANGED counters
          /\ UNCHANGED <<store, wDraining, local, lastHydrated, gh,
                         nextTurn, history, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ HostileOn("deleted-row") /\ Fault # "discard-no-row-check"
          /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
          /\ ClearFoundMeta(w)
          /\ Bump(0, 0, 0, 0, 1)
          /\ gh' = gh \cup {"discardSkippedDeletedRow"}
          /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                         history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ turnHigh > 0 /\ Fault # "discard-no-row-check"
          /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
          /\ ClearFoundMeta(w)
          /\ gh' = gh \cup {"discardSkippedLaterTurn"}
          /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                         counters, history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ ~(turnHigh > 0 /\ Fault # "discard-no-row-check")
          /\ IF wFoundKey[w] > 0 /\ wFoundKey[w] = wTurnKey[w] THEN
                 /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
                 /\ ClearFoundMeta(w)
             ELSE
                 /\ wPhase' = [wPhase EXCEPT ![w] = "ft_discard"]
                 /\ UNCHANGED <<wFoundKind, wFoundVer, wFoundKey, wFoundEtag, wProbeOwnKey>>
          /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                         counters, history, gh, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>

SameAsFound(w) ==
    /\ storeHead # "none"
    /\ \/ Fault = "discard-no-compare"
       \/ /\ storeVer = wFoundVer[w] /\ storeTurnKey = wFoundKey[w]
          /\ (Proposed = "found-etag" => storeEtag = wFoundEtag[w])

ProtectedContent ==
    storeContent \in saved
    \/ (storeHead = "versioned" /\ storeTurnKey > 0)
    \/ (storeHead # "none" /\ basis[storeContent] \cap saved # {})

DiscardFlagsFor(w, fEtag) ==
    {"discardLanded"} \cup ProbesNowOld
    \cup (IF ProtectedContent THEN {"discardedSavedTurn"} ELSE {})
    \cup (IF storeEtag # fEtag THEN {"discardedNotFound"} ELSE {})
    \cup (IF crashedFtC > 0 /\ wNewC[w] > crashedFtC THEN {"discardAfterCrash"} ELSE {})

RemoveStored ==
    /\ storeHead' = "none"
    /\ storeVer' = 0
    /\ storeContent' = 0
    /\ storeTurnKey' = 0
    /\ storeTorn' = FALSE
    /\ UNCHANGED storeEtag

FtDiscardHead(w) ==
    /\ wPhase[w] = "ft_discard" /\ Store = "blob"
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ FtEnd(w)
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wDraining, local, lastHydrated,
                           nextTurn, counters, history, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
        ELSE IF ~SameAsFound(w) THEN
            /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
            /\ ClearFoundMeta(w)
            /\ gh' = gh \cup {"discardRefused"} \cup (IF storeHead = "none" THEN {"discardFoundGone"} ELSE {})
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                           counters, history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
        ELSE
            /\ \/ /\ wPhase' = [wPhase EXCEPT ![w] = "ft_delete"]
                  /\ wCondKind' = [wCondKind EXCEPT ![w] = "ifMatch"]
                  /\ wCondEtag' = [wCondEtag EXCEPT ![w] = storeEtag]
                  /\ UNCHANGED <<counters, gh, wFoundKind, wFoundVer, wFoundKey, wFoundEtag, wProbeOwnKey>>
               \/ /\ HostileOn("missing-etag")
                  /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
                  /\ ClearFoundMeta(w)
                  /\ Bump(0, 0, 0, 0, 1)
                  /\ gh' = gh \cup {"discardRefused", "discardMissingEtag"}
                  /\ UNCHANGED <<wCondKind, wCondEtag>>
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                           lockOwner, nextTurn, history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>

FtDiscardDelete(w) ==
    /\ Store = "blob" /\ wPhase[w] \in {"ft_delete", "ft_delete_retry"}
    /\ \/ /\ AllowStorageFault
          /\ FtEnd(w)
          /\ gh' = gh \cup {"discardFailed"}
          /\ UNCHANGED <<store, wDraining, local, lastHydrated,
                         nextTurn, counters, history, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ wPhase[w] = "ft_delete" /\ ~inflightDel.active /\ HostileOn("crash")
          /\ inflightDel' = [active |-> TRUE, etag |-> wCondEtag[w], foundEtag |-> wFoundEtag[w],
                             noEtag |-> (Fault = "discard-no-etag"), attemptC |-> wNewC[w]]
          /\ crashedFtC' = IF crashedFtC = 0 THEN wNewC[w] ELSE crashedFtC
          /\ FtEnd(w)
          /\ Bump(0, 0, 0, 0, 1)
          /\ gh' = gh \cup {"crashInFirstTurn"}
          /\ UNCHANGED <<store, wDraining, local, lastHydrated,
                         nextTurn, history, turnHigh, firstKey, fsVars>>
       \/ LET condOK == storeHead # "none" /\ (Fault = "discard-no-etag" \/ storeEtag = wCondEtag[w])
              is412 == storeHead # "none" /\ storeEtag # wCondEtag[w]
              is404 == storeHead = "none"
          IN
          IF ~condOK THEN
              /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
              /\ ClearFoundMeta(w)
              /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
              /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
              /\ gh' = gh
                   \cup (IF is412 THEN {"discardCondRefused"} ELSE {})
                   \cup (IF wPhase[w] = "ft_delete_retry" /\ is404 THEN {"discardRetryGone"} ELSE {})
                   \cup (IF storeHead = "versioned" /\ storeTurnKey = wTurnKey[w] THEN {"discardLostToCommit"} ELSE {})
                   \cup (IF storeHead = "legacy" THEN {"discardLostToLegacy"} ELSE {})
              /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated,
                             lockOwner, nextTurn, counters, history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
          ELSE
              /\ RemoveStored
              /\ UNCHANGED <<wDraining, lastHydrated, nextTurn, history,
                             turnHigh, firstKey, inflightDel, fsVars>>
              /\ \/ /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
                    /\ ClearFoundMeta(w)
                    /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
                    /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
                    /\ gh' = gh \cup DiscardFlagsFor(w, wFoundEtag[w])
                    /\ UNCHANGED <<wProbeRes, local, wBaseVer, wTurnKey, wNextVer, lockOwner, counters, wNewC, crashedFtC>>
                 \/ /\ HostileOn("reply-lost")
                    /\ wPhase' = [wPhase EXCEPT ![w] = "ft_delete_retry"]
                    /\ gh' = gh \cup DiscardFlagsFor(w, wFoundEtag[w]) \cup {"discardReplyLost"}
                    /\ Bump(0, 0, 0, 0, 1)
                    /\ UNCHANGED <<wProbeRes, local, wBaseVer, wTurnKey, wNextVer, wCondKind, wCondEtag, lockOwner,
                                   found, wProbeOwnKey, crashedFtC>>
                 \/ /\ (HostileOn("reply-lost") \/ HostileOn("crash"))
                    /\ crashedFtC' = IF HostileOn("crash") /\ crashedFtC = 0 THEN wNewC[w] ELSE crashedFtC
                    /\ FtEnd(w)
                    /\ gh' = gh \cup DiscardFlagsFor(w, wFoundEtag[w]) \cup {"discardReplyLost"}
                         \cup (IF HostileOn("crash") THEN {"crashInFirstTurn"} ELSE {})
                    /\ Bump(0, 0, 0, 0, 1)
                    /\ UNCHANGED local

InflightDeleteLand ==
    /\ Store = "blob" /\ inflightDel.active
    /\ inflightDel' = EmptyInflight
    /\ LET condOK == storeHead # "none" /\ (inflightDel.noEtag \/ storeEtag = inflightDel.etag)
           newerRetryActive ==
                \E v \in Workers : wPhase[v] \in FtPhases \cup {"turn_running", "commit_probed"}
                    /\ (wNewC[v] > inflightDel.attemptC \/ (wPhase[v] \in {"turn_running", "commit_probed"} /\ localContent[v] > inflightDel.attemptC))
       IN
       IF ~condOK THEN
           /\ gh' = gh \cup (IF newerRetryActive THEN {"inflightDeleteAfterRetry"} ELSE {})
           /\ UNCHANGED store
       ELSE
           /\ RemoveStored
           /\ gh' = gh \cup {"discardLanded"} \cup ProbesNowOld
                \cup (IF newerRetryActive THEN {"inflightDeleteAfterRetry"} ELSE {})
                \cup (IF ProtectedContent THEN {"discardedSavedTurn"} ELSE {})
                \cup (IF storeEtag # inflightDel.foundEtag THEN {"discardedNotFound"} ELSE {})
    /\ UNCHANGED <<wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                   counters, history, found, wProbeOwnKey, turnHigh, firstKey, crashedFtC, fsVars>>

FtDiscardFsProbe(w) ==
    /\ Fs /\ wPhase[w] = "ft_discard" /\ fsLockHolder = "none"
    /\ IF ~SameAsFound(w) THEN
           /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
           /\ ClearFoundMeta(w)
           /\ gh' = gh \cup {"discardRefused"} \cup (IF storeHead = "none" THEN {"discardFoundGone"} ELSE {})
           /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                          counters, history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       ELSE
           LET slot == FsSlotOf(fsMeta)
               hasTarFile == fsMeta.present /\ fsMeta.tarVer > 0
               plan ==
                   IF ~hasTarFile THEN <<"legacyTar", "meta">>
                   ELSE IF ~MetaBeforeArchive THEN
                       IF "epoch-leftover" \in Hostile THEN <<"curTar", "meta", "epochLeftover">>
                       ELSE <<"curTar", "legacyTar", "meta">>
                   ELSE
                       IF "epoch-leftover" \in Hostile THEN <<"meta", "curTar", "epochLeftover">>
                       ELSE <<"legacyTar", "meta", "curTar">>
           IN
           /\ fsLockHolder' = w
           /\ wFsTarSlot' = [wFsTarSlot EXCEPT ![w] = slot]
           /\ wFsPlan' = [wFsPlan EXCEPT ![w] = plan]
           /\ wPhase' = [wPhase EXCEPT ![w] = "ft_fs_unlink"]
           /\ UNCHANGED <<store, fsMeta, fsTars, fsEpochLeftover, wProbeRes, wDraining, local, commitCtx,
                          lastHydrated, lockOwner, nextTurn, counters, history, gh, found, wProbeOwnKey,
                          turnHigh, firstKey, inflightDel, crashedFtC>>

FsLockReap(w) ==
    /\ Fs /\ wPhase[w] = "ft_fs_unlink" /\ fsLockHolder = w
    /\ HostileOn("fs-lock-lost")
    /\ fsLockHolder' = "none"
    /\ gh' = gh \cup {"fsLockLost"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, fsMeta, fsTars, fsEpochLeftover, wFsPlan, wFsTarSlot, wPhase, wProbeRes, wDraining,
                   local, commitCtx, lastHydrated, lockOwner, nextTurn, history, found, wProbeOwnKey,
                   turnHigh, firstKey, inflightDel, crashedFtC>>

FtDiscardFsUnlink(w) ==
    /\ Fs /\ wPhase[w] = "ft_fs_unlink"
    /\ IF wFsPlan[w] = <<>> THEN
           LET stillVisible ==
                   storeHead # "none" /\ storeVer = wFoundVer[w]
                   /\ storeTurnKey = wFoundKey[w] /\ storeEtag = wFoundEtag[w]
               replacementOrphan ==
                   ~fsMeta.present /\ \E p \in 1..MaxVer : p # wFsTarSlot[w] /\ fsTars[p].present
           IN
           /\ ClearFsWork(w)
           /\ ClearFoundMeta(w)
           /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open"]
           /\ gh' = gh
                \cup (IF stillVisible THEN {"discardReportedKept"} ELSE {})
                \cup (IF fsLockHolder # w /\ replacementOrphan THEN {"fsOrphanAfterReap"} ELSE {})
           /\ UNCHANGED <<store, fsMeta, fsTars, fsEpochLeftover, wProbeRes, wDraining, local, commitCtx,
                          lastHydrated, lockOwner, nextTurn, counters, history, wNewC, turnHigh, firstKey,
                          inflightDel, crashedFtC>>
       ELSE
           LET step == Head(wFsPlan[w])
               rest == Tail(wFsPlan[w])
               slot == wFsTarSlot[w]
               targetPresent ==
                   CASE step = "legacyTar" -> fsTars[0].present
                     [] step = "meta" -> fsMeta.present
                     [] step = "curTar" -> fsTars[slot].present
                     [] OTHER -> fsEpochLeftover
               nm == IF step = "meta" THEN EmptyFsMeta ELSE fsMeta
               nt == CASE step = "legacyTar" -> [fsTars EXCEPT ![0] = EmptyFsTar]
                       [] step = "curTar" -> [fsTars EXCEPT ![slot] = EmptyFsTar]
                       [] OTHER -> fsTars
               newVis == FsVisOf(nm, nt)
               becameAbsent == storeHead # "none" /\ ~newVis
           IN
           IF ~targetPresent THEN
               /\ wFsPlan' = [wFsPlan EXCEPT ![w] = rest]
               /\ UNCHANGED <<store, fsMeta, fsTars, fsLockHolder, fsEpochLeftover, wFsTarSlot,
                              wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner,
                              nextTurn, counters, history, gh, found, wProbeOwnKey, turnHigh, firstKey,
                              inflightDel, crashedFtC>>
           ELSE
               /\ \/ /\ fsMeta' = nm
                     /\ fsTars' = nt
                     /\ fsEpochLeftover' = IF step = "epochLeftover" THEN FALSE ELSE fsEpochLeftover
                     /\ SyncStoreFromFs(nm, nt, storeEtag)
                     /\ wFsPlan' = [wFsPlan EXCEPT ![w] = rest]
                     /\ gh' = gh \cup (IF becameAbsent THEN DiscardFlagsFor(w, wFoundEtag[w]) ELSE {})
                     /\ UNCHANGED <<fsLockHolder, wFsTarSlot, wPhase, wProbeRes, wDraining, local, commitCtx,
                                    lastHydrated, lockOwner, nextTurn, counters, history, found, wProbeOwnKey,
                                    turnHigh, firstKey, inflightDel, crashedFtC>>
                  \/ /\ step # "epochLeftover" /\ HostileOn("unlink-fail")
                     /\ Bump(0, 0, 0, 0, 1)
                     /\ IF UnlinkThrows THEN
                            /\ ClearFsWork(w)
                            /\ FtEnd(w)
                            /\ gh' = gh \cup {"discardUnlinkFailed"}
                                 \cup (IF storeHead = "none" THEN {"fsPartialDiscardSafe"} ELSE {})
                            /\ UNCHANGED <<store, fsMeta, fsTars, fsEpochLeftover, wDraining, local,
                                           lastHydrated, nextTurn, history, turnHigh, firstKey,
                                           inflightDel, crashedFtC>>
                        ELSE
                            /\ wFsPlan' = [wFsPlan EXCEPT ![w] = rest]
                            /\ UNCHANGED <<store, fsMeta, fsTars, fsLockHolder, fsEpochLeftover, wFsTarSlot,
                                           wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated,
                                           lockOwner, nextTurn, history, gh, found, wProbeOwnKey,
                                           turnHigh, firstKey, inflightDel, crashedFtC>>

FtOpen(w) ==
    /\ wPhase[w] = "ft_open"
    /\ LET c == wNewC[w]
           compatDeletes == CompatReset /\ CompatDiscard /\ storeHead # "none"
           noLifecycle == CustomLegacy \/ NoSnapshot
       IN
       /\ \/ /\ (AllowStorageFault \/ HostileOn("open-fail-early"))
             /\ IF "open-fail-early" \in Hostile /\ ~AllowStorageFault THEN Bump(0, 0, 0, 0, 1) ELSE UNCHANGED counters
             /\ FtEnd(w)
             /\ gh' = gh \cup (IF CompatReset /\ ProtectedContent THEN {"compatFailedOpenKeptWinner"} ELSE {})
             /\ UNCHANGED <<store, wDraining, local, lastHydrated, nextTurn, history,
                            turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
          \/ /\ \/ /\ IF compatDeletes THEN RemoveStored ELSE UNCHANGED store
                   /\ UNCHANGED counters
                \/ /\ compatDeletes /\ HostileOn("delete-noop")
                   /\ UNCHANGED store
                   /\ Bump(0, 0, 0, 0, 1)
             /\ IF noLifecycle THEN
                    /\ SetLocal(w, c, 0, 0, FALSE)
                    /\ basis' = [basis EXCEPT ![c] = {c}]
                    /\ wPhase' = [wPhase EXCEPT ![w] = "turn_running"]
                    /\ ClearFound(w)
                ELSE
                    /\ SetLocal(w, 0, 0, 0, FALSE)
                    /\ wPhase' = [wPhase EXCEPT ![w] = "ft_sentinel"]
                    /\ ClearFoundMeta(w)
                    /\ UNCHANGED <<basis, wNewC>>
             /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
             /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
             /\ gh' = gh \cup DeleteFlags(w) \cup (IF compatDeletes THEN {"compatDiscardRan"} ELSE {})
             /\ UNCHANGED <<wProbeRes, wDraining, wBaseVer, wTurnKey, wNextVer, lastHydrated, lockOwner,
                            nextTurn, histNoBasis, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
          \/ /\ compatDeletes /\ AllowStorageFault
             /\ RemoveStored
             /\ ClearLocal(w)
             /\ FtEnd(w)
             /\ gh' = gh \cup DeleteFlags(w) \cup {"compatDiscardRan"}
             /\ UNCHANGED <<wDraining, lastHydrated, nextTurn, counters, history,
                            turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
          \/ /\ ~noLifecycle /\ HostileOn("open-recover")
             /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open_recover"]
             /\ Bump(0, 0, 0, 0, 1)
             /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                            history, gh, found, wProbeOwnKey, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>

FtOpenRecoverProbe(w) ==
    /\ wPhase[w] = "ft_open_recover"
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ FtEnd(w)
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wDraining, local, lastHydrated, nextTurn, counters, history,
                           turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
        ELSE IF ResolvedProbe(p) = "absent" THEN
            /\ wPhase' = [wPhase EXCEPT ![w] = "ft_lossy_open"]
            /\ gh' = gh \cup Add404(p)
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                           counters, history, found, wProbeOwnKey, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
        ELSE
            /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open_recover_hyd"]
            /\ gh' = gh \cup Add404(p)
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, lockOwner, nextTurn,
                           counters, history, found, wProbeOwnKey, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>

FtOpenRecoverHydrate(w) ==
    /\ wPhase[w] = "ft_open_recover_hyd"
    /\ (Fs => fsLockHolder = "none")
    /\ \/ /\ (storeHead = "none" \/ AllowStorageFault \/ (Fs /\ FsTornOf(fsMeta, fsTars)))
          /\ FtEnd(w)
          /\ UNCHANGED <<store, wDraining, local, lastHydrated, nextTurn, counters, history, gh,
                         turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ storeHead # "none" /\ ~(Fs /\ FsTornOf(fsMeta, fsTars))
          /\ LET isV == storeHead = "versioned" IN
             /\ SetLocal(w, storeContent, IF isV THEN storeVer ELSE 0, IF isV THEN storeContent ELSE 0, FALSE)
             /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
             /\ wNextVer' = [wNextVer EXCEPT ![w] = IF isV THEN storeVer ELSE 0]
             /\ wPhase' = [wPhase EXCEPT ![w] = "ft_open_retry"]
             /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w)
             /\ UNCHANGED <<store, wProbeRes, wDraining, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                            lockOwner, nextTurn, counters, history, found, wProbeOwnKey, turnHigh,
                            firstKey, inflightDel, crashedFtC, fsVars>>

FtOpenRetry(w) ==
    /\ wPhase[w] = "ft_open_retry"
    /\ \/ /\ AllowStorageFault
          /\ FtEnd(w)
          /\ UNCHANGED <<store, wDraining, local, lastHydrated, nextTurn, counters, history, gh,
                         turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ SetLocal(w, 0, 0, 0, FALSE)
          /\ wBaseVer' = [wBaseVer EXCEPT ![w] = wNextVer[w]]
          /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
          /\ wPhase' = [wPhase EXCEPT ![w] = "ft_sentinel"]
          /\ ClearFoundMeta(w)
          /\ gh' = gh \cup DeleteFlags(w) \cup {"openRecoverAssignedBase"}
          /\ UNCHANGED <<store, wProbeRes, wDraining, wTurnKey, wCondKind, wCondEtag, lastHydrated,
                         lockOwner, nextTurn, counters, history, wNewC, turnHigh, firstKey,
                         inflightDel, crashedFtC, fsVars>>

FtLossyOpen(w) ==
    /\ wPhase[w] = "ft_lossy_open"
    /\ \/ /\ AllowStorageFault
          /\ FtEnd(w)
          /\ UNCHANGED <<store, wDraining, local, lastHydrated, nextTurn, counters, history, gh,
                         turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>
       \/ /\ SetLocal(w, 0, 0, 0, FALSE)
          /\ wPhase' = [wPhase EXCEPT ![w] = "ft_sentinel"]
          /\ ClearFoundMeta(w)
          /\ gh' = gh \cup DeleteFlags(w)
          /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn,
                         counters, history, wNewC, turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>

FtWriteSentinel(w) ==
    /\ wPhase[w] = "ft_sentinel"
    /\ LET c == wNewC[w] IN
       /\ SetLocal(w, c, 0, 0, TRUE)
       /\ basis' = [basis EXCEPT ![c] = {c}]
       /\ wNewC' = [wNewC EXCEPT ![w] = 0]
       /\ wPhase' = [wPhase EXCEPT ![w] = "ft_turn_start"]
       /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, lastHydrated, lockOwner, nextTurn, counters,
                      histNoBasis, gh, wFoundKind, wFoundVer, wFoundKey, wFoundEtag, wProbeOwnKey,
                      turnHigh, firstKey, inflightDel, crashedFtC, fsVars>>

FtTurnStart(w) ==
    /\ wPhase[w] = "ft_turn_start"
    /\ LET stale == turnHigh > 0 \/ lockOwner # w IN
       /\ wBaseVer' = [wBaseVer EXCEPT ![w] = IF stale THEN 0 ELSE IF Proposed = "first-base-0" THEN 0 ELSE wBaseVer[w]]
       /\ wTurnKey' = [wTurnKey EXCEPT ![w] = IF stale THEN 0 ELSE wTurnKey[w]]
       /\ wPhase' = [wPhase EXCEPT ![w] = IF stale THEN "idle" ELSE "turn_running"]
       /\ lockOwner' = IF stale THEN Release(w) ELSE lockOwner
       /\ UNCHANGED <<store, wProbeRes, wDraining, local, wCondKind, wCondEtag, wNextVer, lastHydrated,
                      nextTurn, counters, history, gh, found, wProbeOwnKey, turnHigh, firstKey,
                      inflightDel, crashedFtC, fsVars>>

FtStopTurn(w) ==
    /\ D520 /\ wPhase[w] = "turn_running" /\ lockOwner = w
    /\ (nextTurn = 1 /\ (CompatReset \/ "stop-turn" \in Hostile))
       \/ (nextTurn <= MaxCommits /\ (CustomLegacy \/ NoSnapshot))
    /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
    /\ lockOwner' = "none"
    /\ wBaseVer' = [wBaseVer EXCEPT ![w] = 0]
    /\ wTurnKey' = [wTurnKey EXCEPT ![w] = 0]
    /\ nextTurn' = nextTurn + 1
    /\ turnHigh' = Max2(turnHigh, IF nextTurn = 1 THEN 1 ELSE MaxCommits)
    /\ UNCHANGED <<store, wProbeRes, wDraining, local, wCondKind, wCondEtag, wNextVer, lastHydrated, counters,
                   history, gh, found, wProbeOwnKey, firstKey, inflightDel, crashedFtC, fsVars>>

FtKeyChange ==
    /\ D520 /\ nextTurn = 1 /\ firstKey = 1 /\ lockOwner = "none" /\ turnStarts >= 1
    /\ HostileOn("key-change")
    /\ firstKey' = AltKey
    /\ gh' = gh \cup {"keyChanged"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, hydr, lockOwner, nextTurn,
                   history, found, wProbeOwnKey, turnHigh, inflightDel, crashedFtC, fsVars>>

FtCrash(w) ==
    /\ wPhase[w] \in FtPhases /\ HostileOn("crash")
    /\ crashedFtC' = IF crashedFtC = 0 /\ wNewC[w] > 0 THEN wNewC[w] ELSE crashedFtC
    /\ ClearFsWork(w)
    /\ FtEnd(w)
    /\ gh' = gh \cup {"crashInFirstTurn"}
    /\ Bump(0, 0, 0, 0, 1)
    /\ UNCHANGED <<store, fsMeta, fsTars, fsEpochLeftover, wDraining, local,
                   lastHydrated, nextTurn, history, turnHigh, firstKey, inflightDel>>

Done ==
    /\ lockOwner = "none"
    /\ ~inflightDel.active
    /\ fsLockHolder = "none"
    /\ \A w \in Workers : wPhase[w] \in {"idle", "exited"}
    /\ UNCHANGED vars

InGap(w) ==
    /\ ~(Fs /\ fsLockHolder # "none")
    /\ \/ (wPhase[w] \in ProbedPhases /\ "stale-probe" \notin Hostile)
       \/ (wPhase[w] \in DeletePhases /\ Hostile \cap {"crash", "tear-delete", "stale-probe"} = {})

Next ==
    IF \E w \in Workers : InGap(w) THEN
        /\ \E w \in Workers : InGap(w) /\ (LegacyStep(w) \/ (LegacyDelete(w) /\ UNCHANGED fsVars))
        /\ UNCHANGED <<hydr, d520>>
    ELSE
        \/ /\ \E w \in Workers : StartTurn(w)
           /\ UNCHANGED <<hydr, found, firstKey, inflightDel, crashedFtC, wProbeOwnKey, fsVars>>
        \/ /\ \E w \in Workers :
                \/ FtTake(w)
                \/ FtProbe(w)
                \/ FtRestore(w)
                \/ FtRemoveDir(w)
                \/ FtReadRow(w)
                \/ FtDiscardHead(w)
                \/ FtDiscardDelete(w)
                \/ FtDiscardFsProbe(w)
                \/ FsLockReap(w)
                \/ FtDiscardFsUnlink(w)
                \/ FtOpen(w)
                \/ FtOpenRecoverProbe(w)
                \/ FtOpenRecoverHydrate(w)
                \/ FtOpenRetry(w)
                \/ FtLossyOpen(w)
                \/ FtWriteSentinel(w)
                \/ FtTurnStart(w)
                \/ FtStopTurn(w)
                \/ FtCrash(w)
           /\ UNCHANGED hydr
        \/ /\ InflightDeleteLand
           /\ UNCHANGED hydr
        \/ FtKeyChange
        \/ /\ \E w \in Workers : (FsCommitRenameTar(w) \/ FsCommitRenameMeta(w))
           /\ UNCHANGED <<hydr, d520>>
        \/ /\ \E w \in Workers : LegacyStep(w)
           /\ UNCHANGED <<hydr, d520>>
        \/ /\ \E w \in Workers :
                \/ Hydrate(w)
                \/ LockLoss(w)
                \/ CommitProbe(w)
                \/ CommitWrite(w)
                \/ \E kind \in {"ckpt", "deh", "sweep_ckpt", "sweep_deh"} : LegacyProbe(w, kind)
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
           /\ UNCHANGED <<hydr, d520, fsVars>>
        \/ /\ \E w \in Workers :
                \/ \E kind \in {"swap", "extract"} : HydrateBegin(w, kind)
                \/ ReapRoot(w)
                \/ HydrateInstall(w)
           /\ UNCHANGED <<d520, fsVars>>
        \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
FsMetaDomain == [
    present: BOOLEAN, ver: 0..MaxVer, key: 0..AltKey,
    hash: 0..MaxContent, tarVer: 0..MaxVer, etag: 0..MaxEtag
]
FsTarDomain == [present: BOOLEAN, content: 0..MaxContent, torn: BOOLEAN]
FsPlanSteps == {"legacyTar", "meta", "curTar", "epochLeftover"}

TypeOK ==
    /\ storeHead \in {"none", "legacy", "versioned"}
    /\ storeVer \in 0..MaxVer
    /\ storeEtag \in 0..MaxEtag
    /\ storeContent \in 0..MaxContent
    /\ storeTurnKey \in 0..AltKey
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
    /\ wTurnKey \in [Workers -> 0..AltKey]
    /\ wCondKind \in [Workers -> {"none", "ifNoneMatch", "ifMatch"}]
    /\ wCondEtag \in [Workers -> 0..MaxEtag]
    /\ wNextVer \in [Workers -> 0..MaxVer]
    /\ lastHydrated \in [Workers -> 0..MaxContent]
    /\ hydRoot \in [Workers -> {"none", "live", "taken", "damaged"}]
    /\ hydContent \in [Workers -> 0..MaxContent]
    /\ hydVer \in [Workers -> 0..MaxVer]
    /\ hydTorn \in [Workers -> BOOLEAN]
    /\ hydPreDiscard \in [Workers -> BOOLEAN]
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
    /\ landedKeys \subseteq 1..AltKey
    /\ wFoundKind \in [Workers -> {"none", "legacy", "versioned"}]
    /\ wFoundVer \in [Workers -> 0..MaxVer]
    /\ wFoundKey \in [Workers -> 0..AltKey]
    /\ wFoundEtag \in [Workers -> 0..MaxEtag]
    /\ wNewC \in [Workers -> 0..MaxContent]
    /\ turnHigh \in 0..MaxCommits
    /\ firstKey \in {1, AltKey}
    /\ fsMeta \in FsMetaDomain
    /\ fsTars \in [0..MaxVer -> FsTarDomain]
    /\ fsLockHolder \in Workers \cup {"none"}
    /\ fsEpochLeftover \in BOOLEAN
    /\ \A w \in Workers : Len(wFsPlan[w]) <= 3 /\ \A i \in 1..Len(wFsPlan[w]) : wFsPlan[w][i] \in FsPlanSteps
    /\ wFsTarSlot \in [Workers -> 0..MaxVer]
    /\ inflightDel \in [active: BOOLEAN, etag: 0..MaxEtag, foundEtag: 0..MaxEtag, noEtag: BOOLEAN, attemptC: 0..MaxContent]
    /\ crashedFtC \in 0..MaxContent
    /\ wProbeOwnKey \in [Workers -> BOOLEAN]

Inv_SavedTurnsKept ==
    \A c \in saved : storeHead # "none" /\ ~storeTorn /\ c \in basis[storeContent]

Inv_TurnBaseSaved ==
    /\ "turnOnTorn" \notin gh
    /\ "turnOnUnsaved" \notin gh
    /\ "hydratedTorn" \notin gh
    /\ "hydratedDamaged" \notin gh

Inv_StoreNeverGoesBack == "storeWentBack" \notin gh
Inv_OnlyCopyNotDeleted == "onlyCopyDeleted" \notin gh
Inv_NoCopyDeletedEver ==
    /\ "onlyCopyDeleted" \notin gh
    /\ "staleCopyDeleted" \notin gh
Inv_StoreNeverTorn == ~storeTorn
Inv_TurnSavedOnce == "turnSavedTwice" \notin gh

Inv_DiscardKeepsSavedTurns == "discardedSavedTurn" \notin gh
Inv_DiscardOnlyFound == "discardedNotFound" \notin gh
Inv_DiscardedStaysGone == "earlierCameBack" \notin gh
Inv_NoStaleWriteAfterDiscard == "earlierCameBackStale" \notin gh
Inv_DiscardReportIsTrue == "discardReportedKept" \notin gh

Inv_FsNoStaleMeta == ~(Fs /\ fsMeta.present /\ fsMeta.tarVer > 0 /\ ~fsTars[fsMeta.tarVer].present)
Inv_FsNoTornSnapshot == ~(Fs /\ FsTornOf(fsMeta, fsTars))
Inv_ReuseStartsFresh == "reusedEarlierAfterFreshStart" \notin gh

Inv_VersionedNeverReplaced ==
    /\ "versionedReplacedByLegacy" \notin gh
    /\ "versionedRegressed" \notin gh
    /\ everVersioned => (storeHead = "versioned" /\ storeVer = maxCommittedVer)

Inv_NoCommittedTurnLost ==
    maxCommittedVer > 0 =>
        /\ storeHead = "versioned"
        /\ storeVer = maxCommittedVer
        /\ storeContent = maxCommittedContent

Inv_HydrateOnlyCommitted ==
    /\ "hydratedUncommitted" \notin gh
    /\ \A w \in Workers : lastHydrated[w] = 0 \/ lastHydrated[w] \in committedContents

Inv_NoDehydrateUploadAfterFail == "dehydrateUploadAfterFail" \notin gh
Inv_NoCheckpointUploadAfterFail == "checkpointUploadAfterFail" \notin gh
Inv_NoOther404Absent == "other404TreatedAbsent" \notin gh
Inv_NoUploadAfterFailedProbe ==
    /\ Inv_NoDehydrateUploadAfterFail
    /\ Inv_NoCheckpointUploadAfterFail
    /\ Inv_NoOther404Absent

Inv_SweepSkipsFailedProbe == "sweepEnteredLegacyAfterFail" \notin gh
Inv_NoSweepOverwrite == "sweepOverwroteVersioned" \notin gh
Inv_CasProtectsVersionedHead == "casOverwrite" \notin gh
Inv_NothingPublishedInOutage ==
    storeHead = InitialHead /\ storeVer = InitVer /\ storeEtag = InitEtag
Inv_LegacySurvivesWhenDiskSurvives == "drainLegacyLost" \notin gh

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
W_NoDiscardLanded == "discardLanded" \notin gh
W_NoDiscardRefused == "discardRefused" \notin gh
W_NoDiscardFoundGone == "discardFoundGone" \notin gh
W_NoDiscardCondRefused == "discardCondRefused" \notin gh
W_NoDiscardLostToCommit == "discardLostToCommit" \notin gh
W_NoDiscardLostToLegacy == "discardLostToLegacy" \notin gh
W_NoDiscardSkippedLaterTurn == "discardSkippedLaterTurn" \notin gh
W_NoDiscardReplyLost == "discardReplyLost" \notin gh
W_NoDiscardRetryRefused == "discardRetryGone" \notin gh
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
W_NoTwinFirstAttempts == ~(\A w \in Workers : wPhase[w] \in FtPhases)
W_NoSweepBesideFirstTurn ==
    ~(\E w, v \in Workers : wPhase[w] \in FtPhases
        /\ wPhase[v] \in {"sweep_probed", "sweep_ckpt", "sweep_deh", "sweep_ckpt_probed", "sweep_deh_probed"})
W_NoEarlierCopyAfterDiscard ==
    ~("discardLanded" \in gh /\ \E w \in Workers : localDir[w] /\ ~localDirty[w] /\ localContent[w] \in Earlier)
W_NoInflightDeleteAfterRetry == "inflightDeleteAfterRetry" \notin gh
W_NoOpenRecoverBase == "openRecoverAssignedBase" \notin gh
W_NoFsPartialDiscardSafe == "fsPartialDiscardSafe" \notin gh
W_NoFsOrphanAfterReap == "fsOrphanAfterReap" \notin gh
W_NoCompatDiscardRan == "compatDiscardRan" \notin gh
W_NoHydrateSpanAcrossDiscard == "hydrateSpanAcrossDiscard" \notin gh
W_NoDiscardMissingEtag == "discardMissingEtag" \notin gh
W_NoDiscardSkippedDeletedRow == "discardSkippedDeletedRow" \notin gh
W_NoDehydrateLostAfterDiscard == "dehydrateLostAfterDiscard" \notin gh
W_NoCompatFailedOpenKeptWinner == "compatFailedOpenKeptWinner" \notin gh
W_NoForeignHeadOwnKeyHydrate == "foreignHeadOwnKeyHydrate" \notin gh
=============================================================================
