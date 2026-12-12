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
(*  - "fix": plus item 3 of #317 (session-manager.ts sweepIdleSessions     *)
(*    checks _legacyPublishBlocker before probing so dirty/cut unmarked    *)
(*    dirs reclaim locally without probing, and skips clean unmarked dirs  *)
(*    on probe failure without legacy dehydrate).                          *)
(*                                                                         *)
(* Discharges RuntimeLoss assumption that the store head is known on every *)
(* probe and TurnCommit assumption of the snapshot-store CAS contract.     *)
(*                                                                         *)
(* Not modelled: item 4 conditional legacy uploads (probe-to-upload race   *)
(* after a clean absent/legacy probe), epoch >= 1 blobs (versioned-only),  *)
(* multi-session interference, and wall-clock eviction timers.             *)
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
    Mode,               \* "main", "pr499", "fix"
    Fault               \* "none", "fail-open-dehydrate", "fail-open-checkpoint",
                        \* "any-404-absent", "swallow-sweep-probe",
                        \* "no-cas-condition", "hydrate-uncommitted"

ASSUME InitialHead \in {"none", "legacy", "versioned"}
ASSUME InitialLegacyLocal \in BOOLEAN
ASSUME MaxCommits \in 1..2
ASSUME AllowLockLoss \in BOOLEAN /\ AllowStorageFault \in BOOLEAN
ASSUME PermanentOutage \in BOOLEAN /\ LocalSurvivesExit \in BOOLEAN
ASSUME Mode \in {"main", "pr499", "fix"}
ASSUME Fault \in {
    "none", "fail-open-dehydrate", "fail-open-checkpoint",
    "any-404-absent", "swallow-sweep-probe",
    "no-cas-condition", "hydrate-uncommitted"
}

Workers == {"w1", "w2"}
InitVer == IF InitialHead = "versioned" THEN 1 ELSE 0
InitEtag == IF InitialHead = "none" THEN 0 ELSE 1
InitContent == IF InitialHead = "none" THEN 0 ELSE 1
MaxVer == InitVer + MaxCommits
MaxStarts == MaxCommits + 1
MaxContent == 1 + MaxStarts + 1
MaxLegacyOps == 1
MaxSweeps == 2
MaxEtag == InitEtag + MaxStarts + MaxLegacyOps + (2 * MaxSweeps) + 2

FailClosedDehydrate == Mode \in {"pr499", "fix"} /\ Fault # "fail-open-dehydrate"
FailClosedCheckpoint == Mode \in {"pr499", "fix"} /\ Fault # "fail-open-checkpoint"
Strict404 == Mode \in {"pr499", "fix"} /\ Fault # "any-404-absent"
FailClosedSweep == Mode = "fix" /\ Fault # "swallow-sweep-probe"
CasEnabled == Fault # "no-cas-condition"

VARIABLES
    storeHead,          \* "none", "legacy", "versioned"
    storeVer,           \* 0..MaxVer
    storeEtag,          \* 0..MaxEtag
    storeContent,       \* 0..MaxContent
    storeTurnKey,       \* 0..MaxCommits
    wPhase,             \* [Workers -> Phases]
    localDir,           \* [Workers -> BOOLEAN]
    localContent,       \* [Workers -> 0..MaxContent]
    localMarker,        \* [Workers -> 0..MaxVer] (0 = unmarked)
    localDirty,         \* [Workers -> BOOLEAN] (turn sentinel present)
    wBaseVer,           \* [Workers -> 0..MaxVer]
    wTurnKey,           \* [Workers -> 0..MaxCommits]
    wCondKind,          \* [Workers -> {"none", "ifNoneMatch", "ifMatch"}]
    wCondEtag,          \* [Workers -> 0..MaxEtag]
    wNextVer,           \* [Workers -> 0..MaxVer]
    wProbeRes,          \* [Workers -> {"none", "versioned", "legacy", "absent", "failed", "other404"}]
    wDraining,          \* [Workers -> BOOLEAN]
    lastHydrated,       \* [Workers -> 0..MaxContent]
    lockOwner,          \* Workers \cup {"none"}
    lockLosses,         \* 0..1
    nextTurn,           \* 1..(MaxCommits + 1)
    turnStarts,         \* 0..MaxStarts
    legacyOps,          \* 0..MaxLegacyOps
    sweepCount,         \* 0..MaxSweeps
    committedContents,  \* SUBSET (1..MaxContent)
    everVersioned,      \* BOOLEAN
    maxCommittedVer,    \* 0..MaxVer
    maxCommittedContent,\* 0..MaxContent
    gh                  \* ghost flags

vars == <<
    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
    wPhase, localDir, localContent, localMarker, localDirty,
    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
    turnStarts, legacyOps, sweepCount, committedContents, everVersioned,
    maxCommittedVer, maxCommittedContent, gh
>>

Phases == {
    "idle", "turn_running", "commit_probed",
    "sweep_probed", "sweep_ckpt", "sweep_deh",
    "draining", "exited"
}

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

Max2(a, b) == IF a >= b THEN a ELSE b

Init ==
    /\ storeHead = InitialHead
    /\ storeVer = InitVer
    /\ storeEtag = InitEtag
    /\ storeContent = InitContent
    /\ storeTurnKey = 0
    /\ wPhase = [w \in Workers |-> "idle"]
    /\ localDir = [w \in Workers |-> (w = "w1" /\ InitialLegacyLocal)]
    /\ localContent = [w \in Workers |-> IF w = "w1" /\ InitialLegacyLocal THEN 1 ELSE 0]
    /\ localMarker = [w \in Workers |-> 0]
    /\ localDirty = [w \in Workers |-> FALSE]
    /\ wBaseVer = [w \in Workers |-> 0]
    /\ wTurnKey = [w \in Workers |-> 0]
    /\ wCondKind = [w \in Workers |-> "none"]
    /\ wCondEtag = [w \in Workers |-> 0]
    /\ wNextVer = [w \in Workers |-> 0]
    /\ wProbeRes = [w \in Workers |-> "none"]
    /\ wDraining = [w \in Workers |-> FALSE]
    /\ lastHydrated = [w \in Workers |-> 0]
    /\ lockOwner = "none"
    /\ lockLosses = 0
    /\ nextTurn = 1
    /\ turnStarts = 0
    /\ legacyOps = 0
    /\ sweepCount = 0
    /\ committedContents =
        (IF InitialHead # "none" THEN {InitContent} ELSE {})
        \cup (IF InitialLegacyLocal THEN {1} ELSE {})
    /\ everVersioned = (InitialHead = "versioned")
    /\ maxCommittedVer = InitVer
    /\ maxCommittedContent = IF InitialHead = "versioned" THEN InitContent ELSE 0
    /\ gh = {}

(* Legacy or versioned hydrate on an idle worker (blob-store.ts hydrate /  *)
(* hydrateSnapshot, session-lifecycle.ts resolveFromStore).                *)
Hydrate(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w
    /\ \/ /\ Fault # "hydrate-uncommitted"
          /\ ~PermanentOutage /\ storeHead # "none"
          /\ (~localDir[w] \/ localContent[w] # storeContent \/ (storeHead = "versioned" /\ localMarker[w] # storeVer))
          /\ localDir' = [localDir EXCEPT ![w] = TRUE]
          /\ localContent' = [localContent EXCEPT ![w] = storeContent]
          /\ localMarker' = [localMarker EXCEPT ![w] = IF storeHead = "versioned" THEN storeVer ELSE 0]
          /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
          /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
          /\ gh' = gh \cup (IF storeContent \notin committedContents THEN {"hydratedUncommitted"}
                            ELSE IF storeHead = "versioned" THEN {"hydratedCommitted"} ELSE {})
       \/ /\ Fault = "hydrate-uncommitted"
          /\ localDir[w] /\ localDirty[w] /\ localContent[w] \notin committedContents
          /\ lastHydrated' = [lastHydrated EXCEPT ![w] = localContent[w]]
          /\ gh' = gh \cup {"hydratedUncommitted"}
          /\ UNCHANGED <<localDir, localContent, localMarker, localDirty>>
    /\ UNCHANGED <<
        storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
        wPhase, wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer,
        wProbeRes, wDraining, lockOwner, lockLosses, nextTurn, turnStarts,
        legacyOps, sweepCount, committedContents, everVersioned,
        maxCommittedVer, maxCommittedContent
       >>

(* Start a turn on worker w under the orchestration lock.                  *)
(* Preamble probes storeHead; if probe fails, the turn cannot start.       *)
(* On success, writes uncommitted local content with dirty turn sentinel.  *)
StartTurn(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner = "none"
    /\ nextTurn <= MaxCommits /\ turnStarts < MaxStarts
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ gh' = gh \cup (IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {})
            /\ UNCHANGED <<
                storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                wPhase, localDir, localContent, localMarker, localDirty,
                wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                turnStarts, legacyOps, sweepCount, committedContents,
                everVersioned, maxCommittedVer, maxCommittedContent
               >>
        ELSE
            LET rp == ResolvedProbe(p)
                baseV == IF rp = "versioned" THEN storeVer ELSE 0
                newC == 2 + turnStarts
            IN
            /\ lockOwner' = w
            /\ wPhase' = [wPhase EXCEPT ![w] = "turn_running"]
            /\ wBaseVer' = [wBaseVer EXCEPT ![w] = baseV]
            /\ wTurnKey' = [wTurnKey EXCEPT ![w] = nextTurn]
            /\ localDir' = [localDir EXCEPT ![w] = TRUE]
            /\ localContent' = [localContent EXCEPT ![w] = newC]
            /\ localMarker' = [localMarker EXCEPT ![w] = baseV]
            /\ localDirty' = [localDirty EXCEPT ![w] = TRUE]
            /\ turnStarts' = turnStarts + 1
            /\ gh' = gh \cup (IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {})
            /\ UNCHANGED <<
                storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                wCondKind, wCondEtag, wNextVer, wProbeRes, wDraining,
                lastHydrated, lockLosses, nextTurn, legacyOps, sweepCount,
                committedContents, everVersioned, maxCommittedVer,
                maxCommittedContent
               >>

(* Bounded lock loss while w is running or between CommitProbe and         *)
(* CommitWrite: releases the orchestration lock so the other worker can    *)
(* run while w still holds its local folder (or its prepared commit).      *)
LockLoss(w) ==
    /\ AllowLockLoss /\ lockLosses < 1 /\ lockOwner = w
    /\ wPhase[w] \in {"turn_running", "commit_probed"}
    /\ lockOwner' = "none"
    /\ lockLosses' = lockLosses + 1
    /\ IF wPhase[w] = "turn_running" THEN
           \* Attempt aborted before commit; local dir stays on disk.
           /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
           /\ UNCHANGED <<wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer>>
       ELSE
           \* In commit_probed, the prepared conditional PUT may still race CommitWrite.
           UNCHANGED <<wPhase, wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer>>
    /\ UNCHANGED <<
        storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
        localDir, localContent, localMarker, localDirty, wProbeRes,
        wDraining, lastHydrated, nextTurn, turnStarts, legacyOps,
        sweepCount, committedContents, everVersioned, maxCommittedVer,
        maxCommittedContent, gh
       >>

(* commitSnapshot step 1: HEAD probe + version/idempotency check           *)
(* (blob-store.ts commitSnapshot L670-L693).                               *)
CommitProbe(w) ==
    /\ wPhase[w] = "turn_running" /\ lockOwner = w
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            \* Transient probe failure: abort commit, keep local dir, release lock.
            /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
            /\ lockOwner' = "none"
            /\ gh' = gh \cup (IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {})
            /\ UNCHANGED <<
                storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                localDir, localContent, localMarker, localDirty,
                wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                wDraining, lastHydrated, lockLosses, nextTurn, turnStarts,
                legacyOps, sweepCount, committedContents, everVersioned,
                maxCommittedVer, maxCommittedContent
               >>
        ELSE
            LET rp == ResolvedProbe(p)
                add404 == IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {}
            IN
            IF rp = "versioned" /\ storeVer = wBaseVer[w] + 1 /\ storeTurnKey = wTurnKey[w] THEN
                \* Idempotent retry: already committed under this turnKey.
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = "none"
                /\ localMarker' = [localMarker EXCEPT ![w] = storeVer]
                /\ localContent' = [localContent EXCEPT ![w] = storeContent]
                /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
                /\ nextTurn' = IF wTurnKey[w] = nextTurn THEN nextTurn + 1 ELSE nextTurn
                /\ gh' = gh \cup add404
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    localDir, wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer,
                    wProbeRes, wDraining, lastHydrated, lockLosses, turnStarts,
                    legacyOps, sweepCount, committedContents, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>
            ELSE IF rp # "absent" /\ storeVer # wBaseVer[w] THEN
                \* SnapshotConflictError: store head moved away from baseVersion.
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = "none"
                /\ gh' = gh \cup add404
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockLosses, nextTurn, turnStarts,
                    legacyOps, sweepCount, committedContents, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>
            ELSE
                \* Prepare conditional PUT: ifNoneMatch "*" when absent, else ifMatch ETag.
                /\ wPhase' = [wPhase EXCEPT ![w] = "commit_probed"]
                /\ wCondKind' = [wCondKind EXCEPT ![w] = IF rp = "absent" THEN "ifNoneMatch" ELSE "ifMatch"]
                /\ wCondEtag' = [wCondEtag EXCEPT ![w] = IF rp = "absent" THEN 0 ELSE storeEtag]
                /\ wNextVer' = [wNextVer EXCEPT ![w] = IF rp = "absent" THEN wBaseVer[w] + 1 ELSE storeVer + 1]
                /\ gh' = gh \cup add404
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wProbeRes, wDraining, lastHydrated,
                    lockOwner, lockLosses, nextTurn, turnStarts, legacyOps,
                    sweepCount, committedContents, everVersioned, maxCommittedVer,
                    maxCommittedContent
                   >>

(* commitSnapshot step 2: conditional Put Blob (blob-store.ts L696-L758).  *)
(* Simplification: on 409/412 rejection, returns to idle instead of        *)
(* looping in-place up to COMMIT_MAX_ATTEMPTS; store state is untouched.   *)
CommitWrite(w) ==
    /\ wPhase[w] = "commit_probed"
    /\ LET condOK ==
            \/ (wCondKind[w] = "ifNoneMatch" /\ storeHead = "none")
            \/ (wCondKind[w] = "ifMatch" /\ storeHead # "none" /\ storeEtag = wCondEtag[w])
       IN
       IF ~condOK /\ CasEnabled THEN
           \* 409/412 precondition failed: reject write, store untouched.
           /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
           /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
           /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
           /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
           /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
           /\ gh' = gh \cup {"casRejected"}
           /\ UNCHANGED <<
               storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
               localDir, localContent, localMarker, localDirty,
               wBaseVer, wTurnKey, wProbeRes, wDraining, lastHydrated,
               lockLosses, nextTurn, turnStarts, legacyOps, sweepCount,
               committedContents, everVersioned, maxCommittedVer,
               maxCommittedContent
              >>
       ELSE
           LET nv == wNextVer[w]
               nc == localContent[w]
               regressed == everVersioned /\ (nv < maxCommittedVer \/ (nv = maxCommittedVer /\ nc # maxCommittedContent))
               casFault == ~condOK /\ ~CasEnabled
           IN
           /\ storeHead' = "versioned"
           /\ storeVer' = nv
           /\ storeEtag' = storeEtag + 1
           /\ storeContent' = nc
           /\ storeTurnKey' = wTurnKey[w]
           /\ everVersioned' = TRUE
           /\ maxCommittedVer' = Max2(maxCommittedVer, nv)
           /\ maxCommittedContent' = IF nv > maxCommittedVer THEN nc ELSE maxCommittedContent
           /\ committedContents' = committedContents \cup {nc}
           /\ localMarker' = [localMarker EXCEPT ![w] = nv]
           /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
           /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
           /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
           /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
           /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
           /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
           /\ nextTurn' = IF wTurnKey[w] = nextTurn THEN nextTurn + 1 ELSE nextTurn
           /\ gh' = gh
                \cup (IF regressed THEN {"versionedRegressed"} ELSE {})
                \cup (IF casFault THEN {"casOverwrite"} ELSE {})
           /\ UNCHANGED <<
               localDir, localContent, wBaseVer, wTurnKey, wProbeRes,
               wDraining, lastHydrated, lockLosses, turnStarts, legacyOps,
               sweepCount
              >>

(* Direct legacy Checkpoint on an idle worker with a clean local folder    *)
(* (session-manager.ts checkpoint + blob-store.ts checkpoint L387-L454).   *)
Checkpoint(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w] /\ ~localDirty[w]
    /\ legacyOps < MaxLegacyOps
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            IF FailClosedCheckpoint THEN
                \* Fail closed: keep local dir, no upload.
                /\ legacyOps' = legacyOps + 1
                /\ gh' = gh \cup (IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {})
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    wPhase, localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, sweepCount, committedContents, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>
            ELSE
                \* Fail open (main / fault): upload legacy blob unconditionally.
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ legacyOps' = legacyOps + 1
                /\ gh' = gh \cup {"checkpointUploadAfterFail"}
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy"} ELSE {})
                /\ UNCHANGED <<
                    wPhase, localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, sweepCount, committedContents, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>
        ELSE
            LET rp == ResolvedProbe(p)
                add404 == IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {}
            IN
            IF rp = "versioned" THEN
                \* Versioned head exists: checkpoint skips upload.
                /\ legacyOps' = legacyOps + 1
                /\ gh' = gh \cup add404
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    wPhase, localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, sweepCount, committedContents, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>
            ELSE
                \* Store absent or legacy (or other404 misread as absent): legacy upload.
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ legacyOps' = legacyOps + 1
                /\ committedContents' = IF storeHead # "versioned" /\ localContent[w] > 0
                                        THEN committedContents \cup {localContent[w]}
                                        ELSE committedContents
                /\ gh' = gh \cup add404
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy"} ELSE {})
                /\ UNCHANGED <<
                    wPhase, localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, sweepCount, everVersioned, maxCommittedVer,
                    maxCommittedContent
                   >>

(* Direct legacy Dehydrate on an idle worker with a clean local folder     *)
(* (session-manager.ts dehydrate + blob-store.ts dehydrate L237-L331).     *)
Dehydrate(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w] /\ ~localDirty[w]
    /\ legacyOps < MaxLegacyOps
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            IF FailClosedDehydrate THEN
                \* Fail closed: keep local dir, no upload.
                /\ legacyOps' = legacyOps + 1
                /\ gh' = gh \cup (IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {})
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    wPhase, localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, sweepCount, committedContents, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>
            ELSE
                \* Fail open (main / fault): upload legacy blob and delete local dir.
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ localDir' = [localDir EXCEPT ![w] = FALSE]
                /\ localContent' = [localContent EXCEPT ![w] = 0]
                /\ localMarker' = [localMarker EXCEPT ![w] = 0]
                /\ legacyOps' = legacyOps + 1
                /\ gh' = gh \cup {"dehydrateUploadAfterFail"}
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy"} ELSE {})
                /\ UNCHANGED <<
                    wPhase, localDirty, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                    wNextVer, wProbeRes, wDraining, lastHydrated, lockOwner,
                    lockLosses, nextTurn, turnStarts, sweepCount,
                    committedContents, everVersioned, maxCommittedVer,
                    maxCommittedContent
                   >>
        ELSE
            LET rp == ResolvedProbe(p)
                add404 == IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {}
            IN
            IF rp = "versioned" THEN
                \* Versioned head exists: release local files only, no upload.
                /\ localDir' = [localDir EXCEPT ![w] = FALSE]
                /\ localContent' = [localContent EXCEPT ![w] = 0]
                /\ localMarker' = [localMarker EXCEPT ![w] = 0]
                /\ legacyOps' = legacyOps + 1
                /\ gh' = gh \cup add404
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    wPhase, localDirty, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                    wNextVer, wProbeRes, wDraining, lastHydrated, lockOwner,
                    lockLosses, nextTurn, turnStarts, sweepCount,
                    committedContents, everVersioned, maxCommittedVer,
                    maxCommittedContent
                   >>
            ELSE
                \* Absent or legacy (or other404 misread as absent): upload + delete local.
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ localDir' = [localDir EXCEPT ![w] = FALSE]
                /\ localContent' = [localContent EXCEPT ![w] = 0]
                /\ localMarker' = [localMarker EXCEPT ![w] = 0]
                /\ legacyOps' = legacyOps + 1
                /\ committedContents' = IF storeHead # "versioned" /\ localContent[w] > 0
                                        THEN committedContents \cup {localContent[w]}
                                        ELSE committedContents
                /\ gh' = gh \cup add404
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy"} ELSE {})
                /\ UNCHANGED <<
                    wPhase, localDirty, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                    wNextVer, wProbeRes, wDraining, lastHydrated, lockOwner,
                    lockLosses, nextTurn, turnStarts, sweepCount, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>

(* Idle sweep on a marked folder, or (in fix mode) on an unmarked folder   *)
(* blocked by _legacyPublishBlocker (dirty/cut): pure local delete without *)
(* probing the store (session-manager.ts sweepIdleSessions).               *)
IdleSweepLocalDelete(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w]
    /\ (localMarker[w] > 0 \/ (FailClosedSweep /\ localMarker[w] = 0 /\ localDirty[w]))
    /\ localDir' = [localDir EXCEPT ![w] = FALSE]
    /\ localContent' = [localContent EXCEPT ![w] = 0]
    /\ localMarker' = [localMarker EXCEPT ![w] = 0]
    /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
    /\ UNCHANGED <<
        storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
        wPhase, wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer,
        wProbeRes, wDraining, lastHydrated, lockOwner, lockLosses,
        nextTurn, turnStarts, legacyOps, sweepCount, committedContents,
        everVersioned, maxCommittedVer, maxCommittedContent, gh
       >>

(* Idle sweep on an unmarked folder that requires probing: calls           *)
(* probeSnapshot (session-manager.ts sweepIdleSessions). In fix mode,      *)
(* dirty/cut unmarked dirs take IdleSweepLocalDelete without probing.      *)
IdleSweepProbe(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w /\ localDir[w] /\ localMarker[w] = 0
    /\ (~FailClosedSweep \/ ~localDirty[w])
    /\ sweepCount < MaxSweeps
    /\ \E p \in ProbeOutcomes(storeHead) :
        /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_probed"]
        /\ wProbeRes' = [wProbeRes EXCEPT ![w] = p]
        /\ wDraining' = [wDraining EXCEPT ![w] = FALSE]
        /\ sweepCount' = sweepCount + 1
    /\ UNCHANGED <<
        storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
        localDir, localContent, localMarker, localDirty,
        wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, lastHydrated,
        lockOwner, lockLosses, nextTurn, turnStarts, legacyOps,
        committedContents, everVersioned, maxCommittedVer,
        maxCommittedContent, gh
       >>

(* Drain sweep start (worker.ts gracefulShutdown -> sweepIdleSessions(1)): *)
(* marked dir (or blocked dirty dir in fix mode) deletes locally; clean    *)
(* unmarked dir probes; empty goes directly to draining.                   *)
DrainStart(w) ==
    /\ wPhase[w] = "idle" /\ lockOwner # w
    /\ IF localDir[w] /\ (localMarker[w] > 0 \/ (FailClosedSweep /\ localMarker[w] = 0 /\ localDirty[w])) THEN
           /\ localDir' = [localDir EXCEPT ![w] = FALSE]
           /\ localContent' = [localContent EXCEPT ![w] = 0]
           /\ localMarker' = [localMarker EXCEPT ![w] = 0]
           /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
           /\ wPhase' = [wPhase EXCEPT ![w] = "draining"]
           /\ wDraining' = [wDraining EXCEPT ![w] = TRUE]
           /\ UNCHANGED <<wProbeRes, sweepCount>>
       ELSE IF localDir[w] /\ localMarker[w] = 0 THEN
           /\ sweepCount < MaxSweeps
           /\ \E p \in ProbeOutcomes(storeHead) :
               /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_probed"]
               /\ wProbeRes' = [wProbeRes EXCEPT ![w] = p]
               /\ wDraining' = [wDraining EXCEPT ![w] = TRUE]
               /\ sweepCount' = sweepCount + 1
               /\ UNCHANGED <<localDir, localContent, localMarker, localDirty>>
       ELSE
           /\ wPhase' = [wPhase EXCEPT ![w] = "draining"]
           /\ wDraining' = [wDraining EXCEPT ![w] = TRUE]
           /\ UNCHANGED <<localDir, localContent, localMarker, localDirty, wProbeRes, sweepCount>>
    /\ UNCHANGED <<
        storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
        wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, lastHydrated,
        lockOwner, lockLosses, nextTurn, turnStarts, legacyOps,
        committedContents, everVersioned, maxCommittedVer,
        maxCommittedContent, gh
       >>

(* Sweep decision after probeSnapshot returns (both idle and drain sweep). *)
SweepDecide(w) ==
    /\ wPhase[w] = "sweep_probed"
    /\ LET p == wProbeRes[w]
           nextIdle == IF wDraining[w] THEN "draining" ELSE "idle"
       IN
       IF ProbeThrows(p) THEN
           IF FailClosedSweep THEN
               \* Item 3 fix: skip session, keep local folder, count + trace skip.
               /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
               /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
               /\ gh' = gh \cup {"sweepSkippedOnFail"}
                    \cup (IF storeHead = "versioned" THEN {"staleUnmarkedSkipped"} ELSE {})
                    \cup (IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {})
               /\ UNCHANGED <<
                   storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                   localDir, localContent, localMarker, localDirty,
                   wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer,
                   wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                   turnStarts, legacyOps, sweepCount, committedContents,
                   everVersioned, maxCommittedVer, maxCommittedContent
                  >>
           ELSE
               \* Pre-item-3 (main / pr499 / fault): .catch(() => null).
               \* Dirty dir still deleted by _legacyPublishBlocker; clean unmarked enters _dehydrateUnlocked.
               IF localDirty[w] THEN
                   /\ localDir' = [localDir EXCEPT ![w] = FALSE]
                   /\ localContent' = [localContent EXCEPT ![w] = 0]
                   /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
                   /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
                   /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
                   /\ gh' = gh \cup {"sweepEnteredLegacyAfterFail"}
                   /\ UNCHANGED <<
                       storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                       localMarker, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                       wNextVer, wDraining, lastHydrated, lockOwner, lockLosses,
                       nextTurn, turnStarts, legacyOps, sweepCount,
                       committedContents, everVersioned, maxCommittedVer,
                       maxCommittedContent
                      >>
               ELSE
                   /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_ckpt"]
                   /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
                   /\ gh' = gh \cup {"sweepEnteredLegacyAfterFail"}
                   /\ UNCHANGED <<
                       storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                       localDir, localContent, localMarker, localDirty,
                       wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer,
                       wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                       turnStarts, legacyOps, sweepCount, committedContents,
                       everVersioned, maxCommittedVer, maxCommittedContent
                      >>
       ELSE
           LET rp == ResolvedProbe(p)
               add404 == IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {}
           IN
           IF rp = "versioned" THEN
               \* Store already versioned: delete stale unmarked cache, no upload.
               /\ localDir' = [localDir EXCEPT ![w] = FALSE]
               /\ localContent' = [localContent EXCEPT ![w] = 0]
               /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
               /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
               /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
               /\ gh' = gh \cup add404
               /\ UNCHANGED <<
                   storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                   localMarker, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                   wNextVer, wDraining, lastHydrated, lockOwner, lockLosses,
                   nextTurn, turnStarts, legacyOps, sweepCount, committedContents,
                   everVersioned, maxCommittedVer, maxCommittedContent
                  >>
           ELSE IF localDirty[w] THEN
               \* Dirty uncommitted turn dir: delete locally, never publish.
               /\ localDir' = [localDir EXCEPT ![w] = FALSE]
               /\ localContent' = [localContent EXCEPT ![w] = 0]
               /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
               /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
               /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
               /\ gh' = gh \cup add404
               /\ UNCHANGED <<
                   storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                   localMarker, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                   wNextVer, wDraining, lastHydrated, lockOwner, lockLosses,
                   nextTurn, turnStarts, legacyOps, sweepCount, committedContents,
                   everVersioned, maxCommittedVer, maxCommittedContent
                  >>
           ELSE
               \* Clean unmarked legacy dir: enter _dehydrateUnlocked("eviction").
               /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_ckpt"]
               /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
               /\ gh' = gh \cup add404
               /\ UNCHANGED <<
                   storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                   localDir, localContent, localMarker, localDirty,
                   wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer,
                   wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                   turnStarts, legacyOps, sweepCount, committedContents,
                   everVersioned, maxCommittedVer, maxCommittedContent
                  >>

(* _dehydrateUnlocked step 1: pre-dehydrate store.checkpoint(sessionId)    *)
(* (session-manager.ts L4559-L4576). Errors are logged and swallowed.      *)
SweepLegacyCheckpoint(w) ==
    /\ wPhase[w] = "sweep_ckpt"
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            IF FailClosedCheckpoint THEN
                \* Checkpoint threw; _dehydrateUnlocked logs warning and proceeds to dehydrate.
                /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_deh"]
                /\ gh' = gh \cup (IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {})
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, legacyOps, sweepCount, committedContents,
                    everVersioned, maxCommittedVer, maxCommittedContent
                   >>
            ELSE
                \* Fail open: checkpoint overwrites store with legacy blob!
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_deh"]
                /\ gh' = gh \cup {"checkpointUploadAfterFail"}
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy", "sweepOverwroteVersioned"} ELSE {})
                /\ UNCHANGED <<
                    localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, legacyOps, sweepCount, committedContents,
                    everVersioned, maxCommittedVer, maxCommittedContent
                   >>
        ELSE
            LET rp == ResolvedProbe(p)
                add404 == IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {}
            IN
            IF rp = "versioned" THEN
                /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_deh"]
                /\ gh' = gh \cup add404
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, legacyOps, sweepCount, committedContents,
                    everVersioned, maxCommittedVer, maxCommittedContent
                   >>
            ELSE
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ wPhase' = [wPhase EXCEPT ![w] = "sweep_deh"]
                /\ committedContents' = IF storeHead # "versioned" /\ localContent[w] > 0
                                        THEN committedContents \cup {localContent[w]}
                                        ELSE committedContents
                /\ gh' = gh \cup add404
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy", "sweepOverwroteVersioned"} ELSE {})
                /\ UNCHANGED <<
                    localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, legacyOps, sweepCount, everVersioned,
                    maxCommittedVer, maxCommittedContent
                   >>

(* _dehydrateUnlocked step 2: store.dehydrate(sessionId)                   *)
(* (session-manager.ts L4684-L4761 + blob-store.ts L237-L331).             *)
SweepLegacyDehydrate(w) ==
    /\ wPhase[w] = "sweep_deh"
    /\ LET nextIdle == IF wDraining[w] THEN "draining" ELSE "idle"
       IN
       \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            IF FailClosedDehydrate THEN
                \* Fail closed: dehydrate throws, sweepIdleSessions catches & keeps local dir.
                /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
                /\ gh' = gh \cup (IF PermanentOutage THEN {"outageBlockedPublish"} ELSE {})
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    localDir, localContent, localMarker, localDirty,
                    wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
                    wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
                    turnStarts, legacyOps, sweepCount, committedContents,
                    everVersioned, maxCommittedVer, maxCommittedContent
                   >>
            ELSE
                \* Fail open: dehydrate uploads legacy blob and deletes local dir.
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ localDir' = [localDir EXCEPT ![w] = FALSE]
                /\ localContent' = [localContent EXCEPT ![w] = 0]
                /\ localMarker' = [localMarker EXCEPT ![w] = 0]
                /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
                /\ gh' = gh \cup {"dehydrateUploadAfterFail"}
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy", "sweepOverwroteVersioned"} ELSE {})
                /\ UNCHANGED <<
                    localDirty, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                    wNextVer, wProbeRes, wDraining, lastHydrated, lockOwner,
                    lockLosses, nextTurn, turnStarts, legacyOps, sweepCount,
                    committedContents, everVersioned, maxCommittedVer,
                    maxCommittedContent
                   >>
        ELSE
            LET rp == ResolvedProbe(p)
                add404 == IF p = "other404" /\ ~Strict404 THEN {"other404TreatedAbsent"} ELSE {}
            IN
            IF rp = "versioned" THEN
                \* Versioned head exists: delete local dir, no upload.
                /\ localDir' = [localDir EXCEPT ![w] = FALSE]
                /\ localContent' = [localContent EXCEPT ![w] = 0]
                /\ localMarker' = [localMarker EXCEPT ![w] = 0]
                /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
                /\ gh' = gh \cup add404
                /\ UNCHANGED <<
                    storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
                    localDirty, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                    wNextVer, wProbeRes, wDraining, lastHydrated, lockOwner,
                    lockLosses, nextTurn, turnStarts, legacyOps, sweepCount,
                    committedContents, everVersioned, maxCommittedVer,
                    maxCommittedContent
                   >>
            ELSE
                \* Absent or legacy: upload legacy blob + delete local dir.
                /\ storeHead' = "legacy"
                /\ storeVer' = 0
                /\ storeEtag' = storeEtag + 1
                /\ storeContent' = localContent[w]
                /\ storeTurnKey' = 0
                /\ localDir' = [localDir EXCEPT ![w] = FALSE]
                /\ localContent' = [localContent EXCEPT ![w] = 0]
                /\ localMarker' = [localMarker EXCEPT ![w] = 0]
                /\ wPhase' = [wPhase EXCEPT ![w] = nextIdle]
                /\ committedContents' = IF storeHead # "versioned" /\ localContent[w] > 0
                                        THEN committedContents \cup {localContent[w]}
                                        ELSE committedContents
                /\ gh' = gh \cup add404
                     \cup (IF storeHead = "versioned" THEN {"versionedReplacedByLegacy", "sweepOverwroteVersioned"} ELSE {})
                /\ UNCHANGED <<
                    localDirty, wBaseVer, wTurnKey, wCondKind, wCondEtag,
                    wNextVer, wProbeRes, wDraining, lastHydrated, lockOwner,
                    lockLosses, nextTurn, turnStarts, legacyOps, sweepCount,
                    everVersioned, maxCommittedVer, maxCommittedContent
                   >>

(* Worker process exits after drain sweep (worker.ts gracefulShutdown).    *)
(* A clean legacy-only local folder whose content is absent from the store *)
(* (or differs from an older legacy blob) is lost when disk does not       *)
(* survive exit.                                                           *)
WorkerExit(w) ==
    /\ wPhase[w] = "draining"
    /\ wPhase' = [wPhase EXCEPT ![w] = "exited"]
    /\ IF LocalSurvivesExit THEN
           /\ UNCHANGED <<localDir, localContent, localMarker, localDirty, gh>>
       ELSE
           LET lostLegacy ==
                /\ localDir[w] /\ localMarker[w] = 0 /\ ~localDirty[w]
                /\ (storeHead = "none" \/ (storeHead = "legacy" /\ localContent[w] # storeContent))
           IN
           /\ localDir' = [localDir EXCEPT ![w] = FALSE]
           /\ localContent' = [localContent EXCEPT ![w] = 0]
           /\ localMarker' = [localMarker EXCEPT ![w] = 0]
           /\ localDirty' = [localDirty EXCEPT ![w] = FALSE]
           /\ gh' = gh \cup (IF lostLegacy THEN {"drainLegacyLost"} ELSE {})
    /\ UNCHANGED <<
        storeHead, storeVer, storeEtag, storeContent, storeTurnKey,
        wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer, wProbeRes,
        wDraining, lastHydrated, lockOwner, lockLosses, nextTurn,
        turnStarts, legacyOps, sweepCount, committedContents, everVersioned,
        maxCommittedVer, maxCommittedContent
       >>

(* Clean terminal stuttering: only enabled when no worker is stuck mid-op. *)
Done ==
    /\ lockOwner = "none"
    /\ \A w \in Workers : wPhase[w] \in {"idle", "exited"}
    /\ UNCHANGED vars

Next ==
    \/ \E w \in Workers :
        \/ Hydrate(w)
        \/ StartTurn(w)
        \/ LockLoss(w)
        \/ CommitProbe(w)
        \/ CommitWrite(w)
        \/ Checkpoint(w)
        \/ Dehydrate(w)
        \/ IdleSweepLocalDelete(w)
        \/ IdleSweepProbe(w)
        \/ DrainStart(w)
        \/ SweepDecide(w)
        \/ SweepLegacyCheckpoint(w)
        \/ SweepLegacyDehydrate(w)
        \/ WorkerExit(w)
    \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
    /\ storeHead \in {"none", "legacy", "versioned"}
    /\ storeVer \in 0..MaxVer
    /\ storeEtag \in 0..MaxEtag
    /\ storeContent \in 0..MaxContent
    /\ storeTurnKey \in 0..MaxCommits
    /\ wPhase \in [Workers -> Phases]
    /\ localDir \in [Workers -> BOOLEAN]
    /\ localContent \in [Workers -> 0..MaxContent]
    /\ localMarker \in [Workers -> 0..MaxVer]
    /\ localDirty \in [Workers -> BOOLEAN]
    /\ wBaseVer \in [Workers -> 0..MaxVer]
    /\ wTurnKey \in [Workers -> 0..MaxCommits]
    /\ wCondKind \in [Workers -> {"none", "ifNoneMatch", "ifMatch"}]
    /\ wCondEtag \in [Workers -> 0..MaxEtag]
    /\ wNextVer \in [Workers -> 0..MaxVer]
    /\ wProbeRes \in [Workers -> {"none", "versioned", "legacy", "absent", "failed", "other404"}]
    /\ wDraining \in [Workers -> BOOLEAN]
    /\ lastHydrated \in [Workers -> 0..MaxContent]
    /\ lockOwner \in Workers \cup {"none"}
    /\ lockLosses \in 0..1
    /\ nextTurn \in 1..(MaxCommits + 1)
    /\ turnStarts \in 0..MaxStarts
    /\ legacyOps \in 0..MaxLegacyOps
    /\ sweepCount \in 0..MaxSweeps
    /\ committedContents \subseteq 1..MaxContent
    /\ everVersioned \in BOOLEAN
    /\ maxCommittedVer \in 0..MaxVer
    /\ maxCommittedContent \in 0..MaxContent

(* Core safety invariants                                                  *)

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
=============================================================================
