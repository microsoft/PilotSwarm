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
(* loop, _dehydrateUnlocked's store retries: a later step probes again);   *)
(* a session reset or delete (it discards the folder by the same rule);    *)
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
(* condition; two legacy writers there are last-writer-wins).              *)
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
    Mode,               \* "main", "pr499", "item3", "pass2", "fix"
    Fault,              \* "none", "fail-open-dehydrate", "fail-open-checkpoint",
                        \* "any-404-absent", "swallow-sweep-probe",
                        \* "no-cas-condition", "hydrate-uncommitted",
                        \* "torn-local-replace", "legacy-no-condition",
                        \* "reap-in-place"
    Hostile,            \* subset of HostileKinds
    MaxEnvFaults        \* 0..2: how many hostile transitions may fire

TearKinds == {"tear-swap", "tear-extract", "tear-delete", "tear-sweep"}
HostileKinds == {"reply-lost", "crash", "tear-discard", "stale-probe", "reap"} \cup TearKinds

ASSUME InitialHead \in {"none", "legacy", "versioned"}
ASSUME InitialLegacyLocal \in BOOLEAN
ASSUME MaxCommits \in 1..2
ASSUME AllowLockLoss \in BOOLEAN /\ AllowStorageFault \in BOOLEAN
ASSUME PermanentOutage \in BOOLEAN /\ LocalSurvivesExit \in BOOLEAN
ASSUME Mode \in {"main", "pr499", "item3", "pass2", "fix"}
ASSUME Fault \in {
    "none", "fail-open-dehydrate", "fail-open-checkpoint",
    "any-404-absent", "swallow-sweep-probe",
    "no-cas-condition", "hydrate-uncommitted", "torn-local-replace",
    "legacy-no-condition", "reap-in-place"
}
ASSUME Hostile \subseteq HostileKinds
ASSUME MaxEnvFaults \in 0..2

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

AfterPr499 == Mode \in {"pr499", "item3", "pass2", "fix"}
FailClosedDehydrate == AfterPr499 /\ Fault # "fail-open-dehydrate"
FailClosedCheckpoint == AfterPr499 /\ Fault # "fail-open-checkpoint"
Strict404 == AfterPr499 /\ Fault # "any-404-absent"
FailClosedSweep == Mode \in {"item3", "pass2", "fix"} /\ Fault # "swallow-sweep-probe"
CasEnabled == Fault # "no-cas-condition"
\* Second pass: the local folder is replaced or deleted through one rename (four sites).
AtomicLocal == Mode \in {"pass2", "fix"} /\ Fault # "torn-local-replace"
\* Third pass: the turn preamble's discard goes through the same rename (one helper for all sites).
AtomicDiscard == Mode = "fix" /\ Fault # "torn-local-replace"
\* Third pass, item 4: a legacy upload carries the condition of its probe.
CondLegacy == Mode = "fix" /\ Fault # "legacy-no-condition"
\* Third pass: the reaper takes a hydrate temp root by one rename before it deletes it.
ReapByRename == Mode = "fix" /\ Fault # "reap-in-place"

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
    gh                  \* ghost flags

store == <<storeHead, storeVer, storeEtag, storeContent, storeTurnKey, storeTorn>>
local == <<localDir, localContent, localMarker, localHash, localDirty, localTorn>>
commitCtx == <<wBaseVer, wTurnKey, wCondKind, wCondEtag, wNextVer>>
counters == <<lockLosses, turnStarts, legacyOps, sweepCount, envFaults>>
history == <<committedContents, saved, everVersioned, maxCommittedVer, maxCommittedContent, basis, landedKeys>>
hydr == <<hydRoot, hydContent, hydVer, hydTorn>>

vars == <<
    store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated, hydr,
    lockOwner, nextTurn, counters, history, gh
>>

ProbedPhases == {"ckpt_probed", "deh_probed", "sweep_ckpt_probed", "sweep_deh_probed"}
DeletePhases == {"deh_delete", "sweep_deh_delete"}
HydPhases == {"hyd_swap", "hyd_extract"}
Phases == {
    "idle", "turn_running", "commit_probed",
    "sweep_probed", "sweep_ckpt", "sweep_deh",
    "draining", "exited"
} \cup ProbedPhases \cup DeletePhases \cup HydPhases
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
WentBack(nb) == IF ~(StoreBasis \subseteq nb) THEN {"storeWentBack"} ELSE {}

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
       /\ ~(basis[localContent[w]] \subseteq StoreBasis)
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
    /\ saved = IF InitialHead # "none" THEN {InitContent} ELSE {}
    /\ everVersioned = (InitialHead = "versioned")
    /\ maxCommittedVer = InitVer
    /\ maxCommittedContent = IF InitialHead = "versioned" THEN InitContent ELSE 0
    /\ basis = [c \in 0..MaxContent |-> IF c = 1 THEN {1} ELSE {}]
    /\ landedKeys = {}
    /\ gh = {}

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
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            /\ turnStarts < MaxStarts
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, local, commitCtx, lastHydrated,
                           lockOwner, nextTurn, counters, history>>
        ELSE
            LET rp == ResolvedProbe(p) IN
            IF rp = "versioned" /\ storeTurnKey = nextTurn THEN
                \* recoverAlreadyCommitted: an earlier attempt of this turn committed.
                /\ SetLocal(w, storeContent, storeVer, storeContent, FALSE)
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                /\ nextTurn' = nextTurn + 1
                /\ gh' = gh \cup HydrateFlags \cup DeleteFlags(w) \cup {"recoveredCommitted"}
                /\ UNCHANGED <<store, wPhase, wProbeRes, wDraining, commitCtx, lockOwner, counters, history>>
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
    /\ wPhase[w] \in {"turn_running", "commit_probed"}
    /\ lockOwner' = "none"
    /\ Bump(1, 0, 0, 0, 0)
    /\ wPhase' = IF wPhase[w] = "turn_running"
                 THEN [wPhase EXCEPT ![w] = "idle"]   \* attempt aborted before commit; local dir stays
                 ELSE wPhase                           \* the prepared conditional PUT may still race
    /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, nextTurn, history, gh>>

(* commitSnapshot step 1: HEAD probe + version/idempotency check.          *)
CommitProbe(w) ==
    /\ wPhase[w] = "turn_running" /\ lockOwner = w
    /\ \E p \in ProbeOutcomes(storeHead) :
        IF ProbeThrows(p) THEN
            \* Transient probe failure: abort commit, keep local dir, release lock.
            /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
            /\ lockOwner' = "none"
            /\ gh' = gh \cup OutageFlag
            /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, nextTurn, counters, history>>
        ELSE
            LET rp == ResolvedProbe(p) IN
            IF rp = "versioned" /\ storeVer = wBaseVer[w] + 1 /\ storeTurnKey = wTurnKey[w] THEN
                \* Idempotent retry: already committed under this turnKey; restore, never replay.
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = "none"
                /\ SetLocal(w, storeContent, storeVer, storeContent, FALSE)
                /\ nextTurn' = IF wTurnKey[w] = nextTurn THEN nextTurn + 1 ELSE nextTurn
                /\ lastHydrated' = [lastHydrated EXCEPT ![w] = storeContent]
                /\ gh' = gh \cup Add404(p) \cup HydrateFlags
                /\ UNCHANGED <<store, wProbeRes, wDraining, commitCtx, counters, history>>
            ELSE IF rp # "absent" /\ storeVer # wBaseVer[w] THEN
                \* SnapshotConflictError: store head moved away from baseVersion.
                /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
                /\ lockOwner' = "none"
                /\ gh' = gh \cup Add404(p)
                /\ UNCHANGED <<store, wProbeRes, wDraining, local, commitCtx, lastHydrated, nextTurn, counters, history>>
            ELSE
                \* Prepare conditional PUT: ifNoneMatch "*" when absent, else ifMatch ETag.
                /\ wPhase' = [wPhase EXCEPT ![w] = "commit_probed"]
                /\ wCondKind' = [wCondKind EXCEPT ![w] = IF rp = "absent" THEN "ifNoneMatch" ELSE "ifMatch"]
                /\ wCondEtag' = [wCondEtag EXCEPT ![w] = IF rp = "absent" THEN 0 ELSE storeEtag]
                /\ wNextVer' = [wNextVer EXCEPT ![w] = IF rp = "absent" THEN wBaseVer[w] + 1 ELSE storeVer + 1]
                /\ gh' = gh \cup Add404(p)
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
           /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
           /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
           /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
           /\ wNextVer' = [wNextVer EXCEPT ![w] = 0]
           /\ lockOwner' = IF lockOwner = w THEN "none" ELSE lockOwner
           /\ gh' = gh \cup {"casRejected"}
           /\ UNCHANGED <<store, wProbeRes, wDraining, local, wBaseVer, wTurnKey, lastHydrated,
                          nextTurn, counters, history>>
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
                 /\ nextTurn' = IF wTurnKey[w] = nextTurn THEN nextTurn + 1 ELSE nextTurn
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
    /\ UNCHANGED <<store, wDraining, local, wBaseVer, wTurnKey, wNextVer, lastHydrated, lockOwner, nextTurn, history, gh>>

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
           condOK ==
                \/ (wCondKind[w] = "ifNoneMatch" /\ storeHead = "none")
                \/ (wCondKind[w] = "ifMatch" /\ storeHead # "none" /\ storeEtag = wCondEtag[w])
       IN
       /\ wProbeRes' = [wProbeRes EXCEPT ![w] = "none"]
       /\ wCondKind' = [wCondKind EXCEPT ![w] = "none"]
       /\ wCondEtag' = [wCondEtag EXCEPT ![w] = 0]
       /\ IF ProbeThrows(p) /\ failClosed THEN
              \* Fail closed: keep local dir, no upload.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE afterDehFail]
              /\ gh' = gh \cup OutageFlag
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE IF ProbeThrows(p) THEN
              \* Fail open (main / fault): upload the legacy blob without a known head.
              /\ PutLegacy(localContent[w], torn)
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
              /\ gh' = gh \cup {failFlag} \cup replaced \cup WentBack(upBasis)
              /\ UNCHANGED <<local, counters, history>>
          ELSE IF ResolvedProbe(p) = "versioned" THEN
              \* Versioned head seen: no upload; a dehydrate releases the local files only.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
              /\ gh' = gh \cup Add404(p)
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE IF ~isCkpt /\ localTorn[w] = "noanchor" THEN
              \* dehydrate's layout check (waitForSessionSnapshot) refuses a folder without workspace.yaml.
              \* On the sweep's path, _dehydrateUnlocked then deletes the folder when its checkpoint did
              \* not throw (the checkpoint fallback); the model lets either happen.
              /\ \/ wPhase' = [wPhase EXCEPT ![w] = afterDehFail]
                 \/ (isSweep /\ wPhase' = [wPhase EXCEPT ![w] = delPhase])
              /\ gh' = gh \cup Add404(p)
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE IF CondLegacy /\ ~condOK THEN
              \* Item 4: the head changed after the probe; the upload's condition fails (409/412).
              \* Nothing is written and the folder stays. _dehydrateUnlocked logs a lost checkpoint
              \* and goes on to its dehydrate, which probes again; a lost dehydrate throws.
              /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE afterDehFail]
              /\ gh' = gh \cup Add404(p) \cup {"legacyCondLost"}
              /\ UNCHANGED <<store, local, counters, history>>
          ELSE
              \* Absent or legacy probe (or other404 misread as absent): the legacy upload. Before
              \* the third pass it is unconditional; with it, the probe's condition holds here.
              /\ PutLegacy(localContent[w], torn)
              /\ committedContents' = IF storeHead # "versioned" /\ localContent[w] > 0 /\ ~torn
                                      THEN committedContents \cup {localContent[w]}
                                      ELSE committedContents
              /\ saved' = IF torn THEN saved ELSE saved \cup {localContent[w]}
              /\ UNCHANGED <<everVersioned, maxCommittedVer, maxCommittedContent, basis, landedKeys, local>>
              /\ \/ \* the reply arrives
                    /\ wPhase' = [wPhase EXCEPT ![w] = IF isCkpt THEN afterCkpt ELSE delPhase]
                    /\ gh' = gh \cup Add404(p) \cup replaced \cup WentBack(upBasis)
                    /\ UNCHANGED counters
                 \/ \* the upload landed and its reply is lost: dehydrate throws and keeps the folder
                    /\ ~isCkpt /\ HostileOn("reply-lost")
                    /\ wPhase' = [wPhase EXCEPT ![w] = afterDehFail]
                    /\ gh' = gh \cup Add404(p) \cup replaced \cup WentBack(upBasis) \cup {"legacyReplyLost"}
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

(* Clean terminal stuttering: only enabled when no worker is stuck mid-op. *)
Done ==
    /\ lockOwner = "none"
    /\ \A w \in Workers : wPhase[w] \in {"idle", "exited"}
    /\ UNCHANGED vars

\* Without "stale-probe", nothing runs between a legacy path's probe and the step that
\* acts on it. Without "crash" and "tear-delete", nothing runs between a dehydrate's upload and
\* its local delete. This keeps the first pass's steps.
InGap(w) ==
    \/ (wPhase[w] \in ProbedPhases /\ "stale-probe" \notin Hostile)
    \/ (wPhase[w] \in DeletePhases /\ Hostile \cap {"crash", "tear-delete", "stale-probe"} = {})

Next ==
    IF \E w \in Workers : InGap(w) THEN
        /\ \E w \in Workers : InGap(w) /\ (LegacyStep(w) \/ LegacyDelete(w))
        /\ UNCHANGED hydr
    ELSE
        \/ /\ \E w \in Workers :
                \/ Hydrate(w)
                \/ StartTurn(w)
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
           /\ UNCHANGED hydr
        \/ \E w \in Workers :
            \/ \E kind \in {"swap", "extract"} : HydrateBegin(w, kind)
            \/ ReapRoot(w)
            \/ HydrateInstall(w)
        \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
    /\ storeHead \in {"none", "legacy", "versioned"}
    /\ storeVer \in 0..MaxVer
    /\ storeEtag \in 0..MaxEtag
    /\ storeContent \in 0..MaxContent
    /\ storeTurnKey \in 0..MaxCommits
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
    /\ wTurnKey \in [Workers -> 0..MaxCommits]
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
    /\ landedKeys \subseteq 1..MaxCommits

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
=============================================================================
