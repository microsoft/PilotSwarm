-------------------- MODULE ToolsSandboxCatalogDiscovery --------------------
(***************************************************************************)
(* Directed provider-neutral TLA+ refinement of PilotSwarm ToolsSandbox    *)
(* provider-owned built-in tool discovery, profile snapshot pinning vs     *)
(* per-turn grant-restricted invocation catalogs, execution-class & lease  *)
(* admission, approved control routing, legacy snapshot compatibility, and *)
(* discovery-independent recovery/release.                                 *)
(*                                                                         *)
(* Discharges unmodeled assumptions of:                                    *)
(*  - ToolsSandboxMembers.tla: proves how      callClass ("read"/"write"), *)
(*    per-turn invocation catalog (recCallerCat), approved control routing,*)
(*    and discovery-independent lookup/cancel (intent="reconcile") are     *)
(*    derived without Worker fallback or writer-lease bypass.              *)
(*  - ToolsSandboxLifecycle.tla: refines provProfileOfferCompat and        *)
(*    profile_snapshot repin checks across new builtInFamiliesDigest,      *)
(*    legacy Windows builtInToolsDigest (PowerShell subset only), legacy   *)
(*    tool-ceiling caps, running-allocation pinning across retirement, and *)
(*    legacy running allocations without stored families.                  *)
(*                                                                         *)
(* Atomic boundaries modeled (one action = one protocol / code step):      *)
(*  1. Provider validation / profile publication & retirement              *)
(*  2. Worker CLI names-only inventory probe (family selector only)        *)
(*  3. Asynchronous getExecutorCapabilities probe, reply, timeout, loss,   *)
(*     crash, and late/stale reply arrival                                 *)
(*  4. Pinned snapshot compatibility & legacy ceiling verification         *)
(*     Stopped mint: verify evidence, commit a pin, then acquire compute.   *)
(*  5. Managed routing table & native-subagent grant intersection          *)
(*  6. Defense-in-depth onPreToolUse refusal check                         *)
(*  7. Lazy acquire(intent="invoke") & per-turn catalog negotiation        *)
(*  8. Sandbox dispatch (read vs writer-leased write) & approved control   *)
(*  9. Discovery-independent reconcile lookup/cancel & allocation release  *)
(*                                                                         *)
(* Not modelled here:                                                      *)
(*  - Folder locks and how a call ends (ToolsSandboxMembers.tla,           *)
(*    ToolsSandboxCallEnd.tla, ToolsSandboxSaveLock.tla).                  *)
(*  - Session soft-delete / resurrection / cleanup-queue orchestration     *)
(*    (ToolsSandboxLifecycle.tla, ToolsSandboxCleanupDriver.tla).          *)
(*  - Exact RFC 8785 byte canonicalization and 16 KiB size arithmetic      *)
(*    (abstracted to malformed/valid descriptor & symbolic digest tokens). *)
(*  - Exact host-private AKS pod implementation details                    *)
(*    (abstracted to provider-neutral allocation pin & profile store).     *)
(*  - Full stopped-mint lifecycle and profile-cache retry details.          *)
(*    The directed slice checks the authority commit and provider boundary. *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
    Scenario,       \* one directed scenario from Scenarios
    Fault,          \* "none" or one isolated fault control
    TrackWitness    \* TRUE in witness configurations; FALSE in safety checks

AllTools == {"read_known", "std_write", "cdx_write", "ext_new", "ctrl_sys", "pkg_tool",
             "view", "View"}
NativeTools == {"read_known", "std_write", "cdx_write", "ext_new"}
VerifiedReadOnlyTools == {"read_known"}
NativeSubagentTools == {"read_known", "std_write", "cdx_write"} \* ext_new is absent by design
SystemControlTools == {"ctrl_sys"}

Scenarios == {"standard-switch", "empty-and-minimal", "legacy-migration", "hostile-wire",
              "stopped-mint", "windows-child"}

FaultModes == {
    "none",
    "worker-fallback-on-empty",
    "worker-fallback-on-error",
    "ignore-session-grants",
    "unfamiliar-read-skips-lease",
    "provider-write-override-ignored",
    "subagent-admits-unfamiliar",
    "allow-system-tool-collision",
    "empty-offer-drops-control",
    "repin-running-allocation",
    "legacy-snapshot-widens-tools",
    "legacy-alloc-substitutes-profile",
    "compare-legacy-ps-to-families-digest",
    "switch-catalog-while-call-live",
    "mix-families-in-catalog",
    "reconcile-requires-discovery",
    "discovery-starts-compute",
    "accept-late-stale-reply",
    "regrow-upgraded-ceiling",
    "ignore-other-walls",
    "check-walls-of-new-revision-only",
    "accept-missing-digest",
    "refuse-tool-change",
    "skip-windows-proof",
    "drop-prior-format-digest",
    "mint-invalid-as-empty",
    "allocate-before-mint-commit",
    "admit-windows-child-shell",
    "allow-windows-child-shell-hook"
}

OfferModes == {
    "normal", "empty_array", "absent_hook", "absent_field", "single_family",
    "mixed_family_bad", "out_of_ceiling_bad", "sys_collision_bad", "malformed_bad"
}

SnapKinds == {"new", "legacy_linux", "legacy_windows", "legacy_alloc_no_families", "unrecorded"}
FamDigests == {"none", "fam1", "fam2_widen", "fam2_schema"}
LegacyPsDigests == {"none", "ps_v1", "ps_v2"}
Routes == {"none", "system_worker", "managed_read", "managed_write", "refuse"}

WitnessNames == {
    "unfamiliar_ran_with_lease",
    "read_ran_without_lease",
    "control_ran_on_worker",
    "subagent_excluded_unfamiliar",
    "family_switched_same_pin",
    "grant_narrowed_same_pin",
    "busy_switch_hit",
    "reconciled_during_discovery_outage",
    "released_during_discovery_outage",
    "empty_offer_kept_control",
    "single_family_admitted",
    "legacy_win_repinned_safely",
    "new_revision_widened",
    "new_revision_narrowed",
    "other_walls_refused",
    "same_revision_change_refused",
    "turn_crossed_revision",
    "late_reply_rejected",
    "crash_recovered",
    "mint_committed_before_provider",
    "mint_retained_after_provider_failure",
    "same_revision_case_narrowed",
    "repeat_no_regrowth",
    "legacy_linux_adopted_family",
    "windows_missing_proof_refused",
    "windows_wrong_proof_refused",
    "windows_undigested_repinned",
    "invalid_mint_refused",
    "unavailable_mint_refused",
    "verified_empty_committed",
    "windows_bash_denied",
    "windows_ps_denied"
}

ASSUME Scenario \in Scenarios
ASSUME Fault \in FaultModes
ASSUME TrackWitness \in BOOLEAN

WitSet(tag) == IF TrackWitness THEN {tag} ELSE {}

NoReply == [present |-> FALSE]

VARIABLES
    \* ── 1. Provider validated profile store & discovery availability ──
    provRev,                \* 1..2
    provOs,                 \* {"linux", "windows"}
    provFamDigest,          \* FamDigests \ {"none"}
    provLegacyPsDigest,     \* LegacyPsDigests
    provCapsTools,          \* SUBSET AllTools
    provStdOffer,           \* SUBSET AllTools
    provCdxOffer,           \* SUBSET AllTools
    provReadKnownClass,     \* {"read", "write"}
    provExtNewClass,        \* {"read", "write"}
    provMode,               \* OfferModes
    provRetiredRev1,        \* BOOLEAN
    provDiscDown,           \* BOOLEAN

    \* ── 2. CMS durable sandbox row & pinned profile snapshot ──
    sbState,                \* {"stopped", "running", "released"}
    sbAllocId,              \* 0..2
    pinnedRev,              \* 1..3
    snapKind,               \* SnapKinds
    pinnedOs,               \* {"linux", "windows"}
    pinnedFamDigest,        \* FamDigests
    pinnedLegacyPsDigest,   \* LegacyPsDigests
    pinnedTools,            \* SUBSET AllTools
    mint,                   \* bounded stopped-mint and Windows child observations

    \* ── 3. Provider allocation pin & pod runtime state ──
    allocPinPresent,        \* BOOLEAN
    allocHasFamilies,       \* BOOLEAN
    allocSameImage,         \* BOOLEAN
    allocPinRev,            \* 0..2
    allocPinOs,             \* {"linux", "windows"}
    allocPinFamDigest,      \* FamDigests
    allocPinLegacyPsDigest, \* LegacyPsDigests
    allocPinCapsTools,      \* SUBSET AllTools
    allocPinStdOffer,       \* SUBSET AllTools
    allocPinCdxOffer,       \* SUBSET AllTools
    podCatAccepted,         \* BOOLEAN
    podCatTools,            \* SUBSET AllTools
    podCatFam,              \* {"none", "standard", "codex"}
    podCallLive,            \* BOOLEAN
    podCallTool,            \* {"none"} \cup AllTools
    podCallHeldLease,       \* BOOLEAN

    \* ── 4. Active Worker turn state & async capabilities wire ──
    turnId,                 \* 1..2
    turnPhase,              \* {"idle", "family_selected", "probing", "caps_received",
                            \*  "verified", "routed", "failed_closed"}
    turnModelFam,           \* {"standard", "codex"}
    turnGrants,             \* SUBSET AllTools
    turnSelectedFam,        \* {"none", "standard", "codex"}
    turnReqId,              \* 0..2
    wireReqs,               \* SUBSET (1..2)
    wireReqFam,             \* [1..2 -> {"none", "standard", "codex"}]
    wireReqAlloc,           \* [1..2 -> 0..2]
    wireReplies,            \* [1..2 -> reply record or NoReply]
    turnCapsRev,            \* 0..2
    turnCapsOs,             \* {"linux", "windows"}
    turnCapsFamDigest,      \* FamDigests
    turnCapsLegacyPsDigest, \* LegacyPsDigests
    turnCapsTools,          \* SUBSET AllTools
    turnCapsOffer,          \* SUBSET AllTools
    turnCapsMode,           \* OfferModes
    turnCapsReadClass,      \* {"read", "write"}
    turnCapsExtClass,       \* {"read", "write"}
    turnCapsFromAlloc,      \* BOOLEAN
    turnCapsAllocHasFams,   \* BOOLEAN
    turnRoute,              \* [AllTools -> Routes]
    turnAdmittedTools,      \* SUBSET AllTools
    turnSubagentExplore,    \* SUBSET AllTools
    turnSubagentTask,       \* SUBSET AllTools
    turnBusyHit,            \* BOOLEAN
    turnPreToolChecked,     \* BOOLEAN

    \* ── 5. Safety-bug flags & witness flags ──
    bugWorkerFallback,
    bugLeaseOrSubagentViolation,
    bugControlRoutingViolation,
    bugProfileOrLegacyViolation,
    bugCatalogSwitchViolation,
    bugDiscoveryCouplingViolation,
    bugLateReplyOrCrashViolation,
    witFlags

provVars == <<provRev, provOs, provFamDigest, provLegacyPsDigest, provCapsTools,
              provStdOffer, provCdxOffer, provReadKnownClass, provExtNewClass,
              provMode, provRetiredRev1, provDiscDown>>
cmsVars == <<sbState, sbAllocId, pinnedRev, snapKind, pinnedOs,
             pinnedFamDigest, pinnedLegacyPsDigest, pinnedTools>>
allocVars == <<allocPinPresent, allocHasFamilies, allocSameImage, allocPinRev,
               allocPinOs, allocPinFamDigest, allocPinLegacyPsDigest,
               allocPinCapsTools, allocPinStdOffer, allocPinCdxOffer,
               podCatAccepted, podCatTools, podCatFam, podCallLive,
               podCallTool, podCallHeldLease>>
turnVars == <<turnId, turnPhase, turnModelFam, turnGrants, turnSelectedFam,
              turnReqId, wireReqs, wireReqFam, wireReqAlloc, wireReplies,
              turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
              turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
              turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
              turnRoute, turnAdmittedTools,
              turnSubagentExplore, turnSubagentTask, turnBusyHit, turnPreToolChecked>>
bugVars == <<bugWorkerFallback, bugLeaseOrSubagentViolation, bugControlRoutingViolation,
             bugProfileOrLegacyViolation, bugCatalogSwitchViolation,
             bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation>>
vars == <<provVars, cmsVars, allocVars, turnVars, bugVars, witFlags, mint>>

EmptyRoute == [t \in AllTools |-> "none"]

Pin == [kind |-> snapKind, rev |-> pinnedRev, tools |-> pinnedTools,
        family |-> pinnedFamDigest, legacyPs |-> pinnedLegacyPsDigest]
MintTools == {"read_known", "view"}
\* "cross-" offers are the next revision, the others the same one. "-other-walls" stands for another
\* mode, operating system or declared isolation.
OtherWalls == {"same-other-walls", "cross-other-walls"}
MintOffers == {"none", "narrow", "restore", "same-new-definitions", "same-no-proof", "same-wrong-proof", "same-other-walls",
               "cross-equal", "cross-narrow", "cross-widen", "cross-new-definitions", "cross-no-family",
               "cross-other-walls", "bad-family", "bad-legacy", "unavailable", "empty", "minimal"}
CrossOffers == {"cross-equal", "cross-narrow", "cross-widen", "cross-new-definitions",
                "cross-no-family", "cross-other-walls"}
MintStages == {"off", "idle", "read", "verified", "refused", "cas-failed", "committed",
               "commit-reply-lost", "provider-failed", "allocated", "allocation-reply-lost",
               "child-filtered", "child-checked"}
BashFamily == {"bash", "read_bash", "stop_bash", "list_bash"}
PowerShellFamily == {"powershell", "read_powershell", "stop_powershell", "list_powershell",
                     "write_powershell"}
WindowsChildShells == BashFamily \cup PowerShellFamily

-----------------------------------------------------------------------------
(* Type invariant                                                          *)

ReplyRecordOK(r) ==
    \/ r = NoReply
    \/ /\ r.present = TRUE
       /\ r.rev \in 1..2
       /\ r.os \in {"linux", "windows"}
       /\ r.famDigest \in FamDigests
       /\ r.legacyPsDigest \in LegacyPsDigests
       /\ r.capsTools \subseteq AllTools
       /\ r.offer \subseteq AllTools
       /\ r.mode \in OfferModes
       /\ r.readClass \in {"read", "write"}
       /\ r.extClass \in {"read", "write"}
       /\ r.fromAlloc \in BOOLEAN
       /\ r.allocHasFams \in BOOLEAN

TypeOK ==
    /\ provRev \in 1..2
    /\ provOs \in {"linux", "windows"}
    /\ provFamDigest \in FamDigests \ {"none"}
    /\ provLegacyPsDigest \in LegacyPsDigests
    /\ provCapsTools \subseteq AllTools
    /\ provStdOffer \subseteq AllTools
    /\ provCdxOffer \subseteq AllTools
    /\ provReadKnownClass \in {"read", "write"}
    /\ provExtNewClass \in {"read", "write"}
    /\ provMode \in OfferModes
    /\ {provRetiredRev1, provDiscDown} \subseteq BOOLEAN
    /\ sbState \in {"stopped", "running", "released"}
    /\ sbAllocId \in 0..2
    /\ pinnedRev \in 1..3
    /\ snapKind \in SnapKinds
    /\ pinnedOs \in {"linux", "windows"}
    /\ pinnedFamDigest \in FamDigests
    /\ pinnedLegacyPsDigest \in LegacyPsDigests
    /\ pinnedTools \subseteq AllTools
    /\ mint.stage \in MintStages
    /\ mint.attempt \in 1..2
    /\ mint.offer \in MintOffers
    /\ mint.before \in [kind: SnapKinds, rev: 1..3, tools: SUBSET AllTools,
                        family: FamDigests, legacyPs: LegacyPsDigests]
    /\ mint.childTool \in WindowsChildShells \cup {"none"}
    /\ {mint.committed, mint.childAdmitted, mint.hookAllowed} \subseteq BOOLEAN
    /\ {allocPinPresent, allocHasFamilies, allocSameImage, podCatAccepted,
        podCallLive, podCallHeldLease} \subseteq BOOLEAN
    /\ allocPinRev \in 0..3
    /\ allocPinOs \in {"linux", "windows"}
    /\ allocPinFamDigest \in FamDigests
    /\ allocPinLegacyPsDigest \in LegacyPsDigests
    /\ allocPinCapsTools \subseteq AllTools
    /\ allocPinStdOffer \subseteq AllTools
    /\ allocPinCdxOffer \subseteq AllTools
    /\ podCatTools \subseteq AllTools
    /\ podCatFam \in {"none", "standard", "codex"}
    /\ podCallTool \in {"none"} \cup AllTools
    /\ turnId \in 1..2
    /\ turnPhase \in {"idle", "family_selected", "probing", "caps_received",
                      "verified", "routed", "failed_closed"}
    /\ turnModelFam \in {"standard", "codex"}
    /\ turnGrants \subseteq AllTools
    /\ turnSelectedFam \in {"none", "standard", "codex"}
    /\ turnReqId \in 0..2
    /\ wireReqs \subseteq (1..2)
    /\ wireReqFam \in [1..2 -> {"none", "standard", "codex"}]
    /\ wireReqAlloc \in [1..2 -> 0..2]
    /\ \A i \in 1..2 : ReplyRecordOK(wireReplies[i])
    /\ turnCapsRev \in 0..2
    /\ turnCapsOs \in {"linux", "windows"}
    /\ turnCapsFamDigest \in FamDigests
    /\ turnCapsLegacyPsDigest \in LegacyPsDigests
    /\ turnCapsTools \subseteq AllTools
    /\ turnCapsOffer \subseteq AllTools
    /\ turnCapsMode \in OfferModes
    /\ turnCapsReadClass \in {"read", "write"}
    /\ turnCapsExtClass \in {"read", "write"}
    /\ {turnCapsFromAlloc, turnCapsAllocHasFams,
        turnBusyHit, turnPreToolChecked} \subseteq BOOLEAN
    /\ turnRoute \in [AllTools -> Routes]
    /\ turnAdmittedTools \subseteq AllTools
    /\ turnSubagentExplore \subseteq AllTools
    /\ turnSubagentTask \subseteq AllTools
    /\ {bugWorkerFallback, bugLeaseOrSubagentViolation, bugControlRoutingViolation,
        bugProfileOrLegacyViolation, bugCatalogSwitchViolation,
        bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation} \subseteq BOOLEAN
    /\ witFlags \subseteq WitnessNames

-----------------------------------------------------------------------------
(* Initial states per Scenario                                             *)

InitCommon ==
    /\ provRev = 1
    /\ provRetiredRev1 = FALSE
    /\ provDiscDown = FALSE
    /\ pinnedRev = 1
    /\ podCatAccepted = FALSE
    /\ podCatTools = {}
    /\ podCatFam = "none"
    /\ podCallLive = FALSE
    /\ podCallTool = "none"
    /\ podCallHeldLease = FALSE
    /\ turnId = 1
    /\ turnPhase = "idle"
    /\ turnModelFam = "standard"
    /\ turnSelectedFam = "none"
    /\ turnReqId = 0
    /\ wireReqs = {}
    /\ wireReqFam = [i \in 1..2 |-> "none"]
    /\ wireReqAlloc = [i \in 1..2 |-> 0]
    /\ wireReplies = [i \in 1..2 |-> NoReply]
    /\ turnCapsRev = 0
    /\ turnCapsOs = "linux"
    /\ turnCapsFamDigest = "none"
    /\ turnCapsLegacyPsDigest = "none"
    /\ turnCapsTools = {}
    /\ turnCapsOffer = {}
    /\ turnCapsMode = "normal"
    /\ turnCapsReadClass = "read"
    /\ turnCapsExtClass = "read"
    /\ turnCapsFromAlloc = FALSE
    /\ turnCapsAllocHasFams = TRUE
    /\ turnRoute = EmptyRoute
    /\ turnAdmittedTools = {}
    /\ turnSubagentExplore = {}
    /\ turnSubagentTask = {}
    /\ turnBusyHit = FALSE
    /\ turnPreToolChecked = FALSE
    /\ bugWorkerFallback = FALSE
    /\ bugLeaseOrSubagentViolation = FALSE
    /\ bugControlRoutingViolation = FALSE
    /\ bugProfileOrLegacyViolation = FALSE
    /\ bugCatalogSwitchViolation = FALSE
    /\ bugDiscoveryCouplingViolation = FALSE
    /\ bugLateReplyOrCrashViolation = FALSE
    /\ witFlags = {}

InitStandardSwitch ==
    /\ InitCommon
    /\ provOs = "linux"
    /\ provFamDigest = "fam1"
    /\ provLegacyPsDigest = "none"
    /\ provCapsTools = NativeTools
    /\ provStdOffer = {"read_known", "std_write", "ext_new"}
    /\ provCdxOffer = {"read_known", "cdx_write", "ext_new"}
    /\ provReadKnownClass \in (IF Fault = "provider-write-override-ignored" THEN {"write"} ELSE {"read", "write"})
    /\ provExtNewClass = "read"  \* Provider claims read; SDK must still force managed_write!
    /\ provMode = "normal"
    /\ sbState = "stopped"
    /\ sbAllocId = 0
    /\ snapKind = "new"
    /\ pinnedOs = "linux"
    /\ pinnedFamDigest = "fam1"
    /\ pinnedLegacyPsDigest = "none"
    /\ pinnedTools = NativeTools
    /\ allocPinPresent = FALSE
    /\ allocHasFamilies = TRUE
    /\ allocSameImage = TRUE
    /\ allocPinRev = 0
    /\ allocPinOs = "linux"
    /\ allocPinFamDigest = "none"
    /\ allocPinLegacyPsDigest = "none"
    /\ allocPinCapsTools = {}
    /\ allocPinStdOffer = {}
    /\ allocPinCdxOffer = {}
    /\ turnGrants = AllTools

InitEmptyAndMinimal ==
    /\ InitCommon
    /\ provOs = "linux"
    /\ provFamDigest = "fam1"
    /\ provLegacyPsDigest = "none"
    /\ provReadKnownClass = "read"
    /\ provExtNewClass = "write"
    /\ provMode \in (
         IF Fault = "worker-fallback-on-empty" \/ Fault = "empty-offer-drops-control"
         THEN {"empty_array", "absent_hook", "absent_field"}
         ELSE IF Fault = "allow-system-tool-collision"
         THEN {"sys_collision_bad"}
         ELSE IF Fault = "mix-families-in-catalog"
         THEN {"mixed_family_bad"}
         ELSE IF Fault = "worker-fallback-on-error"
         THEN {"malformed_bad", "out_of_ceiling_bad", "mixed_family_bad"}
         ELSE {"empty_array", "absent_hook", "absent_field", "single_family",
               "mixed_family_bad", "out_of_ceiling_bad", "sys_collision_bad", "malformed_bad"}
       )
    /\ provCapsTools = IF provMode \in {"empty_array", "absent_hook", "absent_field"}
                       THEN {}
                       ELSE IF provMode = "out_of_ceiling_bad"
                       THEN {"read_known"}
                       ELSE IF provMode = "mixed_family_bad"
                       THEN {"read_known", "std_write", "cdx_write"}
                       ELSE IF provMode = "sys_collision_bad"
                       THEN {"read_known", "ctrl_sys"}
                       ELSE {"read_known", "std_write"}
    /\ provStdOffer = IF provMode \in {"empty_array", "absent_hook", "absent_field"}
                      THEN {}
                      ELSE IF provMode = "mixed_family_bad"
                      THEN {"read_known", "std_write", "cdx_write"}
                      ELSE IF provMode = "sys_collision_bad"
                      THEN {"read_known", "ctrl_sys"}
                      ELSE {"read_known", "std_write"}
    /\ provCdxOffer = IF provMode = "single_family"
                      THEN {"read_known", "std_write"}
                      ELSE provStdOffer
    /\ sbState = "stopped"
    /\ sbAllocId = 0
    /\ snapKind = "new"
    /\ pinnedOs = "linux"
    /\ pinnedFamDigest = "fam1"
    /\ pinnedLegacyPsDigest = "none"
    /\ pinnedTools = provCapsTools
    /\ allocPinPresent = FALSE
    /\ allocHasFamilies = TRUE
    /\ allocSameImage = TRUE
    /\ allocPinRev = 0
    /\ allocPinOs = "linux"
    /\ allocPinFamDigest = "none"
    /\ allocPinLegacyPsDigest = "none"
    /\ allocPinCapsTools = {}
    /\ allocPinStdOffer = {}
    /\ allocPinCdxOffer = {}
    /\ turnGrants = AllTools

InitLegacyMigration ==
    /\ InitCommon
    /\ snapKind \in (
         IF Fault = "legacy-alloc-substitutes-profile" THEN {"legacy_alloc_no_families"}
         ELSE IF Fault = "compare-legacy-ps-to-families-digest" THEN {"legacy_windows"}
         ELSE {"legacy_linux", "legacy_windows", "legacy_alloc_no_families"}
       )
    /\ provOs = IF snapKind = "legacy_windows" THEN "windows" ELSE "linux"
    /\ pinnedOs = provOs
    /\ provFamDigest = "fam1"
    /\ provLegacyPsDigest = IF snapKind = "legacy_windows" THEN "ps_v1" ELSE "none"
    /\ pinnedFamDigest = "none"   \* Pre-rollout snapshot lacks builtInFamiliesDigest!
    /\ pinnedLegacyPsDigest = IF snapKind = "legacy_windows" THEN "ps_v1" ELSE "none"
    /\ pinnedTools = {"read_known", "std_write"}  \* Old recorded ceiling lacks ext_new!
    /\ provCapsTools = {"read_known", "std_write"}
    /\ provStdOffer = {"read_known", "std_write"}
    /\ provCdxOffer = {"read_known", "cdx_write"}
    /\ provReadKnownClass = "read"
    /\ provExtNewClass = "write"
    /\ provMode = "normal"
    /\ sbState = IF snapKind = "legacy_alloc_no_families" THEN "running" ELSE "stopped"
    /\ sbAllocId = IF snapKind = "legacy_alloc_no_families" THEN 1 ELSE 0
    /\ allocPinPresent = (snapKind = "legacy_alloc_no_families")
    /\ allocHasFamilies = (snapKind # "legacy_alloc_no_families")
    /\ allocSameImage \in (IF snapKind = "legacy_alloc_no_families" THEN {TRUE, FALSE} ELSE {TRUE})
    /\ allocPinRev = IF snapKind = "legacy_alloc_no_families" THEN 1 ELSE 0
    /\ allocPinOs = pinnedOs
    /\ allocPinFamDigest = "none"
    /\ allocPinLegacyPsDigest = pinnedLegacyPsDigest
    /\ allocPinCapsTools = IF snapKind = "legacy_alloc_no_families" THEN pinnedTools ELSE {}
    /\ allocPinStdOffer = {}
    /\ allocPinCdxOffer = {}
    /\ turnGrants = AllTools

InitHostileWire ==
    /\ InitCommon
    /\ provOs = "linux"
    /\ provFamDigest = "fam1"
    /\ provLegacyPsDigest = "none"
    /\ provCapsTools = NativeTools
    /\ provStdOffer = {"read_known", "std_write", "ext_new"}
    /\ provCdxOffer = {"read_known", "cdx_write", "ext_new"}
    /\ provReadKnownClass = "read"
    /\ provExtNewClass = "read"
    /\ provMode = "normal"
    /\ sbState = "stopped"
    /\ sbAllocId = 0
    /\ snapKind = "new"
    /\ pinnedOs = "linux"
    /\ pinnedFamDigest = "fam1"
    /\ pinnedLegacyPsDigest = "none"
    /\ pinnedTools = NativeTools
    /\ allocPinPresent = FALSE
    /\ allocHasFamilies = TRUE
    /\ allocSameImage = TRUE
    /\ allocPinRev = 0
    /\ allocPinOs = "linux"
    /\ allocPinFamDigest = "none"
    /\ allocPinLegacyPsDigest = "none"
    /\ allocPinCapsTools = {}
    /\ allocPinStdOffer = {}
    /\ allocPinCdxOffer = {}
    /\ turnGrants = AllTools

DiscoveryInit ==
    \/ (Scenario = "standard-switch"   /\ InitStandardSwitch)
    \/ (Scenario = "empty-and-minimal" /\ InitEmptyAndMinimal)
    \/ (Scenario = "legacy-migration"  /\ InitLegacyMigration)
    \/ (Scenario = "hostile-wire"      /\ InitHostileWire)

InitStoppedMint ==
    /\ InitCommon
    /\ provOs \in {"linux", "windows"}
    /\ provFamDigest = "fam1"
    /\ provLegacyPsDigest = "none"
    /\ provCapsTools = MintTools
    /\ provStdOffer = {}
    /\ provCdxOffer = {}
    /\ provReadKnownClass = "read"
    /\ provExtNewClass = "write"
    /\ provMode = "normal"
    /\ sbState = "stopped"
    /\ sbAllocId = 0
    /\ snapKind \in (IF provOs = "windows" THEN {"legacy_windows", "unrecorded"}
                     ELSE {"legacy_linux", "unrecorded"})
    /\ pinnedOs = provOs
    /\ pinnedFamDigest = "none"
    /\ pinnedLegacyPsDigest \in (IF snapKind = "legacy_windows" THEN {"none", "ps_v1"} ELSE {"none"})
    /\ pinnedTools = IF snapKind = "unrecorded" THEN {} ELSE MintTools
    /\ allocPinPresent = FALSE
    /\ allocHasFamilies = FALSE
    /\ allocSameImage = TRUE
    /\ allocPinRev = 0
    /\ allocPinOs = provOs
    /\ allocPinFamDigest = "none"
    /\ allocPinLegacyPsDigest = "none"
    /\ allocPinCapsTools = {}
    /\ allocPinStdOffer = {}
    /\ allocPinCdxOffer = {}
    /\ turnGrants = AllTools

Init ==
    /\ IF Scenario \in {"stopped-mint", "windows-child"}
       THEN InitStoppedMint /\ (Scenario = "windows-child" => provOs = "windows")
       ELSE DiscoveryInit
    /\ mint = [stage |-> IF Scenario \in {"stopped-mint", "windows-child"} THEN "idle" ELSE "off",
               attempt |-> 1, offer |-> "none", before |-> Pin, childTool |-> "none",
               committed |-> FALSE, childAdmitted |-> FALSE, hookAllowed |-> FALSE]

-----------------------------------------------------------------------------
(* 1. Provider-side validation / profile revision publication & outage     *)

\* Host provider publishes a new validated profile revision (rev 1 -> rev 2):
\* either compatible (same definitions/digest), widened (adds ext_new), or
\* changed schema / legacy PS subset digest. Optionally retires rev 1.
\* "_same_rev" is the operator's mistake: other tools or definitions under the same revision.
ProviderPublishProfileRevision(kind, retireOld) ==
    /\ Scenario \in {"standard-switch", "legacy-migration", "hostile-wire"}
    /\ provRev = 1
    /\ retireOld \in BOOLEAN
    /\ kind \in (
         IF Scenario = "legacy-migration"
         THEN {"compat", "widen_ext", "change_ps_or_schema", "widen_same_rev", "change_same_rev"}
         ELSE {"compat", "widen_schema_change"}
       )
    /\ (kind \in {"widen_same_rev", "change_same_rev"} => ~retireOld)
    /\ provRev' = IF kind \in {"widen_same_rev", "change_same_rev"} THEN 1 ELSE 2
    /\ provRetiredRev1' = retireOld
    /\ IF kind = "compat" THEN
           /\ UNCHANGED <<provOs, provFamDigest, provLegacyPsDigest, provCapsTools,
                          provStdOffer, provCdxOffer, provReadKnownClass, provExtNewClass,
                          provMode, provDiscDown>>
       ELSE IF kind \in {"widen_ext", "widen_same_rev"} THEN
           \* Rev 2 adds ext_new beyond legacy pinnedTools ceiling!
           /\ provFamDigest' = "fam2_widen"
           /\ provCapsTools' = provCapsTools \cup {"ext_new"}
           /\ provStdOffer' = provStdOffer \cup {"ext_new"}
           /\ provCdxOffer' = provCdxOffer \cup {"ext_new"}
           /\ UNCHANGED <<provOs, provLegacyPsDigest, provReadKnownClass,
                          provExtNewClass, provMode, provDiscDown>>
       ELSE
           \* Rev 2 changes schema / Windows PowerShell subset digest
           /\ provFamDigest' = "fam2_schema"
           /\ provLegacyPsDigest' = IF provOs = "windows" THEN "ps_v2" ELSE provLegacyPsDigest
           /\ UNCHANGED <<provOs, provCapsTools, provStdOffer, provCdxOffer,
                          provReadKnownClass, provExtNewClass, provMode, provDiscDown>>
    /\ UNCHANGED <<cmsVars, allocVars, turnVars, bugVars, witFlags>>

\* Host provider discovery endpoint experiences an outage (or recovers).
\* Must NEVER block reconcile lookup/cancel or allocation release!
ToggleProviderDiscoveryOutage ==
    /\ Scenario \in {"standard-switch", "hostile-wire"}
    /\ sbState # "released"
    /\ provDiscDown' = ~provDiscDown
    /\ UNCHANGED <<provRev, provOs, provFamDigest, provLegacyPsDigest, provCapsTools,
                   provStdOffer, provCdxOffer, provReadKnownClass, provExtNewClass,
                   provMode, provRetiredRev1, cmsVars, allocVars, turnVars, bugVars, witFlags>>

-----------------------------------------------------------------------------
(* 2. Worker CLI names-only family selection (session-manager.ts)          *)

\* TLA+ action: SelectWorkerToolFamily
\* Worker queries client.rpc.tools.list({ model }) for NAMES ONLY (never schemas!).
\*  - "standard" or "both_families" -> selects "standard" (never unions provider defs)
\*  - "codex" -> selects "codex"
\*  - "unreadable" -> fails closed (never infers from model suffix, never falls back)
SelectWorkerToolFamily(cliResult) ==
    /\ turnPhase = "idle"
    /\ sbState # "released"
    /\ cliResult \in (
         IF Scenario = "empty-and-minimal" THEN {"standard", "codex"}
         ELSE {"standard", "codex", "both_families", "unreadable"}
       )
    /\ (cliResult = "codex" => turnModelFam = "codex" \/ Scenario = "empty-and-minimal")
    /\ (cliResult \in {"standard", "both_families"} => turnModelFam = "standard")
    /\ IF cliResult = "unreadable" THEN
           IF Fault = "worker-fallback-on-error" THEN
               \* Fault: falls back to Worker CLI execution on unreadable inventory!
               /\ turnPhase' = "failed_closed"
               /\ bugWorkerFallback' = TRUE
               /\ UNCHANGED <<turnSelectedFam, turnAdmittedTools, turnRoute>>
           ELSE
               /\ turnPhase' = "failed_closed"
               /\ turnSelectedFam' = "none"
               /\ turnAdmittedTools' = {}
               /\ turnRoute' = EmptyRoute
               /\ UNCHANGED bugWorkerFallback
       ELSE
           /\ turnPhase' = "family_selected"
           /\ turnSelectedFam' = IF cliResult = "codex" THEN "codex" ELSE "standard"
           /\ UNCHANGED <<turnAdmittedTools, turnRoute, bugWorkerFallback>>
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnModelFam, turnGrants, turnReqId, wireReqs, wireReqFam,
                   wireReqAlloc, wireReplies, turnCapsRev, turnCapsOs, turnCapsFamDigest,
                   turnCapsLegacyPsDigest, turnCapsTools, turnCapsOffer, turnCapsMode,
                   turnCapsReadClass, turnCapsExtClass, turnCapsFromAlloc,
                   turnCapsAllocHasFams, turnSubagentExplore,
                   turnSubagentTask, turnBusyHit, turnPreToolChecked,
                   bugLeaseOrSubagentViolation, bugControlRoutingViolation,
                   bugProfileOrLegacyViolation, bugCatalogSwitchViolation,
                   bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation, witFlags>>

-----------------------------------------------------------------------------
(* 3. Asynchronous getExecutorCapabilities probe, reply, loss & late reply *)

\* TLA+ action: SendCapabilitiesProbe
\* Worker calls provider.getExecutorCapabilities({ ..., allocationId, toolFamily })
\* with 10s timeout. MUST start ZERO compute!
SendCapabilitiesProbe ==
    /\ turnPhase = "family_selected"
    /\ sbState # "released"
    /\ turnReqId < turnId
    /\ LET req == turnId IN
       /\ turnPhase' = "probing"
       /\ turnReqId' = req
       /\ wireReqs' = wireReqs \cup {req}
       /\ wireReqFam' = [wireReqFam EXCEPT ![req] = turnSelectedFam]
       /\ wireReqAlloc' = [wireReqAlloc EXCEPT ![req] = sbAllocId]
       /\ IF Fault = "discovery-starts-compute" /\ sbState = "stopped" THEN
              /\ sbState' = "running"
              /\ sbAllocId' = 1
              /\ bugDiscoveryCouplingViolation' = TRUE
          ELSE
              /\ UNCHANGED <<sbState, sbAllocId, bugDiscoveryCouplingViolation>>
    /\ UNCHANGED <<provVars, pinnedRev, snapKind, pinnedOs, pinnedFamDigest,
                   pinnedLegacyPsDigest, pinnedTools, allocVars,
                   turnId, turnModelFam, turnGrants, turnSelectedFam, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnRoute, turnAdmittedTools,
                   turnSubagentExplore, turnSubagentTask, turnBusyHit, turnPreToolChecked,
                   bugWorkerFallback, bugLeaseOrSubagentViolation,
                   bugControlRoutingViolation, bugProfileOrLegacyViolation,
                   bugCatalogSwitchViolation, bugLateReplyOrCrashViolation, witFlags>>

\* Provider computes response for an in-flight request req (zero compute started!).
\*  - If reqAlloc > 0 (running allocation reconnect): reads immutable allocPin (even if
\*    rev 1 was retired!), unless Fault = "repin-running-allocation" reads newer provRev.
\*  - If legacy allocation without families (allocHasFamilies = FALSE): may supply
\*    current validated catalog narrowed to recorded ceiling ONLY when allocSameImage.
\*  - If reqAlloc = 0 (first open or stopped): reads current validated profile.
ProviderAnswerCapabilities(req) ==
    /\ req \in wireReqs
    /\ wireReplies[req] = NoReply
    /\ ~provDiscDown
    /\ (wireReqAlloc[req] > 0 /\ allocPinPresent /\ ~allocHasFamilies
        => allocSameImage \/ Fault = "legacy-alloc-substitutes-profile")
    /\ LET fam == wireReqFam[req]
           reqAlloc == wireReqAlloc[req]
           useAllocPin == (reqAlloc > 0 /\ allocPinPresent /\ Fault # "repin-running-allocation")
           effRev == IF useAllocPin THEN allocPinRev ELSE provRev
           effOs == IF useAllocPin THEN allocPinOs ELSE provOs
           effFamDigest == IF useAllocPin /\ allocHasFamilies THEN allocPinFamDigest ELSE provFamDigest
           effLegacyPs == IF useAllocPin THEN allocPinLegacyPsDigest ELSE provLegacyPsDigest
           effCapsTools ==
               IF useAllocPin /\ allocHasFamilies THEN allocPinCapsTools
               ELSE IF useAllocPin /\ ~allocHasFamilies THEN
                   \* Legacy running allocation without families: provider narrows to recorded ceiling
                   \* iff same physical image; fault substitutes un-narrowed current profile!
                   IF Fault = "legacy-alloc-substitutes-profile" THEN provCapsTools
                   ELSE provCapsTools \cap allocPinCapsTools
               ELSE provCapsTools
           rawOffer ==
               IF useAllocPin /\ allocHasFamilies THEN
                   IF fam = "codex" THEN allocPinCdxOffer ELSE allocPinStdOffer
               ELSE IF useAllocPin /\ ~allocHasFamilies THEN
                   LET base == IF fam = "codex" THEN provCdxOffer ELSE provStdOffer IN
                   IF Fault = "legacy-alloc-substitutes-profile" THEN base
                   ELSE base \cap allocPinCapsTools
               ELSE
                   IF fam = "codex" THEN provCdxOffer ELSE provStdOffer
           reply == [
               present |-> TRUE,
               rev |-> effRev,
               os |-> effOs,
               famDigest |-> effFamDigest,
               legacyPsDigest |-> effLegacyPs,
               capsTools |-> effCapsTools,
               offer |-> rawOffer,
               mode |-> provMode,
               readClass |-> provReadKnownClass,
               extClass |-> provExtNewClass,
               fromAlloc |-> (reqAlloc > 0),
               allocHasFams |-> IF reqAlloc > 0 THEN allocHasFamilies ELSE TRUE
           ]
       IN
       /\ wireReplies' = [wireReplies EXCEPT ![req] = reply]
       /\ IF (Fault = "repin-running-allocation" /\ reqAlloc > 0 /\ allocPinPresent /\ provRev # allocPinRev)
             \/ (reqAlloc > 0 /\ allocPinPresent /\ ~allocHasFamilies /\ ~allocSameImage) THEN
              bugProfileOrLegacyViolation' = TRUE
          ELSE
              UNCHANGED bugProfileOrLegacyViolation
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnPhase, turnModelFam, turnGrants, turnSelectedFam,
                   turnReqId, wireReqs, wireReqFam, wireReqAlloc,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnRoute, turnAdmittedTools,
                   turnSubagentExplore, turnSubagentTask, turnBusyHit, turnPreToolChecked,
                   bugWorkerFallback, bugLeaseOrSubagentViolation,
                   bugControlRoutingViolation, bugCatalogSwitchViolation,
                   bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation, witFlags>>

\* Discovery timeout (>10s), provider error, or dropped reply -> fails closed
\* (PROVIDER_UNAVAILABLE). NEVER falls back to Worker schemas!
DropOrTimeoutCapabilitiesReply(req) ==
    /\ req \in wireReqs
    /\ turnPhase = "probing"
    /\ req = turnReqId
    /\ (provDiscDown \/ Scenario = "hostile-wire" \/ Fault = "worker-fallback-on-error")
    /\ wireReqs' = wireReqs \ {req}
    /\ turnPhase' = "failed_closed"
    /\ turnAdmittedTools' = {}
    /\ turnRoute' = EmptyRoute
    /\ IF Fault = "worker-fallback-on-error" THEN
           bugWorkerFallback' = TRUE
       ELSE
           UNCHANGED bugWorkerFallback
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnModelFam, turnGrants, turnSelectedFam, turnReqId,
                   wireReqFam, wireReqAlloc, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnSubagentExplore, turnSubagentTask,
                   turnBusyHit, turnPreToolChecked,
                   bugLeaseOrSubagentViolation, bugControlRoutingViolation,
                   bugProfileOrLegacyViolation, bugCatalogSwitchViolation,
                   bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation, witFlags>>

\* Normal delivery of the active turn's capability reply.
DeliverCapabilitiesReply(req) ==
    /\ req \in wireReqs
    /\ wireReplies[req] # NoReply
    /\ turnPhase = "probing"
    /\ req = turnReqId
    /\ LET r == wireReplies[req] IN
       /\ wireReqs' = wireReqs \ {req}
       /\ wireReplies' = [wireReplies EXCEPT ![req] = NoReply]
       /\ turnPhase' = "caps_received"
       /\ turnCapsRev' = r.rev
       /\ turnCapsOs' = r.os
       /\ turnCapsFamDigest' = r.famDigest
       /\ turnCapsLegacyPsDigest' = r.legacyPsDigest
       /\ turnCapsTools' = r.capsTools
       /\ turnCapsOffer' = r.offer
       /\ turnCapsMode' = r.mode
       /\ turnCapsReadClass' = r.readClass
       /\ turnCapsExtClass' = r.extClass
       /\ turnCapsFromAlloc' = r.fromAlloc
       /\ turnCapsAllocHasFams' = r.allocHasFams
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnModelFam, turnGrants, turnSelectedFam, turnReqId,
                   wireReqFam, wireReqAlloc, turnRoute, turnAdmittedTools,
                   turnSubagentExplore, turnSubagentTask, turnBusyHit, turnPreToolChecked,
                   bugVars, witFlags>>

\* Late/stale reply from an earlier turn's probe arrives after turnId moved on
\* (e.g. after model-family switch or worker crash/restart).
DeliverLateStaleCapabilitiesReply(req) ==
    /\ Scenario = "hostile-wire"
    /\ req \in wireReqs
    /\ wireReplies[req] # NoReply
    /\ req < turnId
    /\ wireReqs' = wireReqs \ {req}
    /\ wireReplies' = [wireReplies EXCEPT ![req] = NoReply]
    /\ IF Fault = "accept-late-stale-reply" THEN
           \* Fault: stale turn-1 reply overwrites active turn-2 state!
           LET r == wireReplies[req] IN
           /\ turnReqId' = req
           /\ turnPhase' = "caps_received"
           /\ turnCapsRev' = r.rev
           /\ turnCapsOs' = r.os
           /\ turnCapsFamDigest' = r.famDigest
           /\ turnCapsLegacyPsDigest' = r.legacyPsDigest
           /\ turnCapsTools' = r.capsTools
           /\ turnCapsOffer' = r.offer
           /\ turnCapsMode' = r.mode
           /\ turnCapsReadClass' = r.readClass
           /\ turnCapsExtClass' = r.extClass
           /\ turnCapsFromAlloc' = r.fromAlloc
           /\ turnCapsAllocHasFams' = r.allocHasFams
           /\ bugLateReplyOrCrashViolation' = TRUE
           /\ UNCHANGED witFlags
       ELSE
           \* Guarded: AbortSignal / turn-local scope discards late reply cleanly.
           /\ witFlags' = witFlags \cup WitSet("late_reply_rejected")
           /\ UNCHANGED <<turnReqId, turnPhase, turnCapsRev, turnCapsOs, turnCapsFamDigest,
                          turnCapsLegacyPsDigest, turnCapsTools, turnCapsOffer, turnCapsMode,
                          turnCapsReadClass, turnCapsExtClass, turnCapsFromAlloc,
                          turnCapsAllocHasFams, bugLateReplyOrCrashViolation>>
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnModelFam, turnGrants, turnSelectedFam,
                   wireReqFam, wireReqAlloc, turnRoute, turnAdmittedTools,
                   turnSubagentExplore, turnSubagentTask, turnBusyHit, turnPreToolChecked,
                   bugWorkerFallback, bugLeaseOrSubagentViolation,
                   bugControlRoutingViolation, bugProfileOrLegacyViolation,
                   bugCatalogSwitchViolation, bugDiscoveryCouplingViolation>>

-----------------------------------------------------------------------------
(* 4. Pinned snapshot compatibility & legacy ceiling check                 *)
(*    (tools-sandbox.ts: verifyToolsSandboxProfileRepin,                   *)
(*     tools-sandbox-journal.ts: _resolveCurrentProfileRevision)           *)

\* TLA+ action: VerifyPinnedSnapshotCompatibility
VerifyPinnedSnapshotCompatibility ==
    /\ turnPhase = "caps_received"
    /\ LET osMatch == (turnCapsOs = pinnedOs)
           \* Running allocation must NEVER repin to a different revision!
           revOk == (~turnCapsFromAlloc \/ turnCapsRev = pinnedRev)
           \* Physical executor identity is a provider assumption, not an SDK check.
           \* A stopped sandbox starts with the revision that is opened here. The old tool list and
           \* definitions are no limit then: only the walls must be the same (osMatch stands for all).
           newRevision == (~turnCapsFromAlloc /\ turnCapsRev # pinnedRev)
           \* On the same revision, old snapshots (legacy_linux / legacy_windows /
           \* legacy_alloc_no_families) NEVER gain tools beyond recorded pinnedTools ceiling!
           ceilingOk ==
               (snapKind = "new"
                \/ newRevision
                \/ (turnCapsTools \subseteq pinnedTools /\ turnCapsOffer \subseteq pinnedTools)
                \/ Fault = "legacy-snapshot-widens-tools")
           \* Digest check:
           \*  - New snapshot: compare pinnedFamDigest vs turnCapsFamDigest
           \*    (model-independent combined-family identity; never from selected turn!).
           \*  - Legacy Windows snapshot: compare legacy PS subset digest ONLY
           \*    (never compare legacy PS digest to combined builtInFamiliesDigest!).
           \*  - Legacy Linux snapshot: no prior digest; relies on OS + tools ceiling.
           digestOk ==
               IF newRevision THEN TRUE
               ELSE IF snapKind = "new" THEN
                   (turnCapsFamDigest = pinnedFamDigest)
               ELSE IF snapKind = "legacy_windows" THEN
                   IF Fault = "compare-legacy-ps-to-families-digest" THEN
                       \* Fault: wrongly compares legacy PS digest to combined families digest,
                       \* or skips PS digest check completely!
                       TRUE
                   ELSE
                       (turnCapsLegacyPsDigest = pinnedLegacyPsDigest)
               ELSE
                   TRUE
           compatible == (osMatch /\ revOk /\ ceilingOk /\ digestOk)
           \* Detect whether a fault let incompatible or widened evidence pass:
           widenedByFault ==
               (snapKind # "new" /\ ~newRevision /\ ~(turnCapsTools \subseteq pinnedTools /\ turnCapsOffer \subseteq pinnedTools))
           wrongLegacyDigestByFault ==
               (snapKind = "legacy_windows" /\ ~newRevision /\ turnCapsLegacyPsDigest # pinnedLegacyPsDigest)
           runningRepinByFault ==
               (turnCapsFromAlloc /\ turnCapsRev # pinnedRev)
       IN
       IF compatible THEN
           /\ turnPhase' = "verified"
           /\ bugProfileOrLegacyViolation' =
                (bugProfileOrLegacyViolation
                 \/ widenedByFault \/ wrongLegacyDigestByFault \/ runningRepinByFault)
           /\ witFlags' = IF newRevision /\ turnCapsFamDigest # pinnedFamDigest
                          THEN witFlags \cup WitSet("turn_crossed_revision") ELSE witFlags
           /\ UNCHANGED <<turnAdmittedTools, turnRoute>>
       ELSE
           \* Incompatible profile or unprovable legacy migration -> PROFILE_UNAVAILABLE!
           /\ turnPhase' = "failed_closed"
           /\ turnAdmittedTools' = {}
           /\ turnRoute' = EmptyRoute
           /\ UNCHANGED witFlags
           /\ UNCHANGED bugProfileOrLegacyViolation
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnModelFam, turnGrants, turnSelectedFam, turnReqId,
                   wireReqs, wireReqFam, wireReqAlloc, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnSubagentExplore, turnSubagentTask,
                   turnBusyHit, turnPreToolChecked,
                   bugWorkerFallback, bugLeaseOrSubagentViolation,
                   bugControlRoutingViolation, bugCatalogSwitchViolation,
                   bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation>>

-----------------------------------------------------------------------------
(* 5. Managed routing table & native-subagent grant intersection           *)
(*    (tools-sandbox-routing.ts: buildToolsSandboxRoutingTable,            *)
(*     resolveNativeTaskSandboxAccess / filterManagedCustomAgents)         *)

\* TLA+ action: BuildManagedRoutingTable
BuildManagedRoutingTable ==
    /\ turnPhase = "verified"
    /\ LET isMalformed == (turnCapsMode = "malformed_bad")
           isSysCollision == (turnCapsMode = "sys_collision_bad" \/ ("ctrl_sys" \in turnCapsOffer))
           isOutOfCeiling == (turnCapsMode = "out_of_ceiling_bad" \/ ~(turnCapsOffer \subseteq turnCapsTools))
           isMixedFamily == (turnCapsMode = "mixed_family_bad" \/ ({"std_write", "cdx_write"} \subseteq turnCapsOffer))
           isEmptyOrAbsent == (turnCapsMode \in {"empty_array", "absent_hook", "absent_field"})
           \* Fail-closed structural rejection (unless bypassed by a deliberate fault):
           structuralReject ==
               \/ isMalformed
               \/ isOutOfCeiling
               \/ (isSysCollision /\ Fault # "allow-system-tool-collision")
               \/ (isMixedFamily /\ Fault # "mix-families-in-catalog")
       IN
       IF structuralReject THEN
           IF Fault = "worker-fallback-on-error" THEN
               /\ turnPhase' = "failed_closed"
               /\ bugWorkerFallback' = TRUE
               /\ UNCHANGED <<turnRoute, turnAdmittedTools, turnSubagentExplore,
                              turnSubagentTask, turnPreToolChecked,
                              bugControlRoutingViolation, bugCatalogSwitchViolation, witFlags>>
           ELSE
               /\ turnPhase' = "failed_closed"
               /\ turnRoute' = EmptyRoute
               /\ turnAdmittedTools' = {}
               /\ turnSubagentExplore' = {}
               /\ turnSubagentTask' = {}
               /\ turnPreToolChecked' = FALSE
               /\ UNCHANGED <<bugWorkerFallback, bugControlRoutingViolation,
                              bugCatalogSwitchViolation, witFlags>>
       ELSE
           LET \* Authoritative provider offer: empty/absent => {} (NEVER Worker fallback!).
               effOffer ==
                   IF isEmptyOrAbsent THEN
                       IF Fault = "worker-fallback-on-empty"
                       THEN {"read_known", "std_write"}
                       ELSE {}
                   ELSE turnCapsOffer
               \* Grants narrow only (never widen beyond effOffer \cap turnCapsTools):
               admittedNative ==
                   IF Fault = "ignore-session-grants"
                   THEN (effOffer \cap NativeTools)
                   ELSE (effOffer \cap NativeTools \cap turnGrants)
               \* Route per tool:
               \*  - ctrl_sys: approved static system_worker (unless fault drops it on [] or collision admitted)
               \*  - pkg_tool: unclassified -> refuse (NEVER Worker fallback)
               \*  - native in admittedNative:
               \*      only VerifiedReadOnlyTools AND provider did NOT mark "write" -> managed_read;
               \*      everything else (including unfamiliar ext_new even if marked "read") -> managed_write!
               routeFn == [t \in AllTools |->
                   IF t \in SystemControlTools THEN
                       IF Fault = "empty-offer-drops-control" /\ isEmptyOrAbsent
                       THEN "refuse"
                       ELSE "system_worker"
                   ELSE IF t = "pkg_tool" THEN
                       "refuse"
                   ELSE IF t \in admittedNative THEN
                       IF t \in VerifiedReadOnlyTools THEN
                           IF turnCapsReadClass = "write" /\ Fault # "provider-write-override-ignored"
                           THEN "managed_write"
                           ELSE "managed_read"
                       ELSE IF t = "ext_new" /\ turnCapsExtClass = "read" /\ Fault = "unfamiliar-read-skips-lease" THEN
                           "managed_read"
                       ELSE
                           "managed_write"
                   ELSE
                       "refuse"
               ]
           IN
           /\ turnPhase' = "routed"
           /\ turnRoute' = routeFn
           /\ turnAdmittedTools' = admittedNative
           /\ turnSubagentExplore' = {}
           /\ turnSubagentTask' = {}
           /\ turnPreToolChecked' = FALSE
           /\ bugWorkerFallback' =
                (bugWorkerFallback
                 \/ (isEmptyOrAbsent /\ admittedNative # {})
                 \/ ~(admittedNative \subseteq turnGrants))
           /\ bugControlRoutingViolation' =
                (bugControlRoutingViolation
                 \/ isSysCollision
                 \/ (routeFn["ctrl_sys"] # "system_worker"))
           /\ bugCatalogSwitchViolation' =
                (bugCatalogSwitchViolation \/ isMixedFamily)
           /\ witFlags' =
                witFlags
                \cup (IF turnCapsMode = "empty_array" /\ admittedNative = {} /\ routeFn["ctrl_sys"] = "system_worker"
                      THEN WitSet("empty_offer_kept_control") ELSE {})
                \cup (IF turnCapsMode = "single_family" /\ turnSelectedFam = "codex" /\ admittedNative # {}
                      THEN WitSet("single_family_admitted") ELSE {})
                \cup (IF Scenario = "standard-switch" /\ turnId = 2 /\ turnGrants # AllTools
                         /\ pinnedFamDigest = "fam1" /\ admittedNative # NativeTools
                      THEN WitSet("grant_narrowed_same_pin") ELSE {})
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnModelFam, turnGrants, turnSelectedFam, turnReqId,
                   wireReqs, wireReqFam, wireReqAlloc, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnBusyHit,
                   bugLeaseOrSubagentViolation, bugProfileOrLegacyViolation,
                   bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation>>

\* TLA+ action: FilterManagedNativeSubagents
\* Intersects fixed NATIVE_SUBAGENT_TOOLS with parentRoutingTable:
\*  - ext_new stays OFF for all native subagents;
\*  - swarm-explore (read-only) refuses managed_write tools.
FilterManagedNativeSubagents ==
    /\ turnPhase = "routed"
    /\ turnSubagentTask = {}
    /\ turnAdmittedTools # {}
    /\ LET taskAllowed ==
               IF Fault = "subagent-admits-unfamiliar"
               THEN turnAdmittedTools
               ELSE turnAdmittedTools \cap NativeSubagentTools
           exploreAllowed ==
               {t \in taskAllowed : turnRoute[t] = "managed_read"}
       IN
       /\ turnSubagentTask' = taskAllowed
       /\ turnSubagentExplore' = exploreAllowed
       /\ bugLeaseOrSubagentViolation' =
            (bugLeaseOrSubagentViolation \/ ("ext_new" \in taskAllowed))
       /\ witFlags' =
            IF "ext_new" \in turnAdmittedTools /\ "ext_new" \notin taskAllowed
            THEN witFlags \cup WitSet("subagent_excluded_unfamiliar")
            ELSE witFlags
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnPhase, turnModelFam, turnGrants, turnSelectedFam,
                   turnReqId, wireReqs, wireReqFam, wireReqAlloc, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnRoute, turnAdmittedTools, turnBusyHit,
                   turnPreToolChecked,
                   bugWorkerFallback, bugControlRoutingViolation,
                   bugProfileOrLegacyViolation, bugCatalogSwitchViolation,
                   bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation>>

\* TLA+ action: EnforcePreToolUseDeny
\* Defense-in-depth hook denies any refused tool (including unadmitted Worker CLI
\* tools, spoofed control objects, and unclassified pkg_tool) before Worker execution.
EnforcePreToolUseDeny(t) ==
    /\ turnPhase = "routed"
    /\ ~turnPreToolChecked
    /\ t \in AllTools
    /\ turnRoute[t] = "refuse"
    /\ turnPreToolChecked' = TRUE
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnId, turnPhase, turnModelFam, turnGrants, turnSelectedFam,
                   turnReqId, wireReqs, wireReqFam, wireReqAlloc, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnRoute, turnAdmittedTools,
                   turnSubagentExplore, turnSubagentTask, turnBusyHit,
                   bugVars, witFlags>>

-----------------------------------------------------------------------------
(* 6. Lazy acquire(intent="invoke") & per-turn catalog negotiation         *)
(*    (tools-sandbox-journal.ts: _acquireChannel,                          *)
(*     tools-sandbox.ts: validateToolsSandboxAcquired)                     *)

\* TLA+ action: AcquireInvokeAndNegotiateCatalog
AcquireInvokeAndNegotiateCatalog ==
    /\ turnPhase = "routed"
    /\ sbState # "released"
    /\ turnAdmittedTools # {}
    /\ IF sbState = "stopped" THEN
           \* Lazy compute start! The provider retired the revision that the turn opened with:
           \* the sandbox starts with the current one, and the turn takes its tool list
           \* (tools-sandbox-journal.ts: catalogOfRunning). ToolsSandboxDefinitionDrift checks each
           \* call of such a turn.
           IF provRev # turnCapsRev /\ provRetiredRev1 THEN
               /\ turnPhase' = "caps_received"
               /\ turnCapsRev' = provRev
               /\ turnCapsOs' = provOs
               /\ turnCapsFamDigest' = provFamDigest
               /\ turnCapsLegacyPsDigest' = provLegacyPsDigest
               /\ turnCapsTools' = provCapsTools
               /\ turnCapsOffer' = IF turnSelectedFam = "codex" THEN provCdxOffer ELSE provStdOffer
               /\ turnAdmittedTools' = {}
               /\ turnRoute' = EmptyRoute
               /\ UNCHANGED <<cmsVars, allocVars, turnBusyHit, bugCatalogSwitchViolation, witFlags>>
           ELSE
               \* Mint allocation & pin immutable allocation snapshot on provider!
               /\ sbState' = "running"
               /\ sbAllocId' = IF sbAllocId < 2 THEN sbAllocId + 1 ELSE 2
               /\ allocPinPresent' = TRUE
               /\ allocHasFamilies' = TRUE
               /\ allocSameImage' = TRUE
               /\ allocPinRev' = turnCapsRev
               /\ allocPinOs' = turnCapsOs
               /\ allocPinFamDigest' = turnCapsFamDigest
               /\ allocPinLegacyPsDigest' = turnCapsLegacyPsDigest
               /\ allocPinCapsTools' = turnCapsTools
               /\ allocPinStdOffer' = IF turnCapsRev = provRev THEN provStdOffer ELSE turnCapsOffer
               /\ allocPinCdxOffer' = IF turnCapsRev = provRev THEN provCdxOffer ELSE turnCapsOffer
               /\ podCatAccepted' = TRUE
               /\ podCatTools' = turnAdmittedTools
               /\ podCatFam' = turnSelectedFam
               /\ turnBusyHit' = FALSE
               /\ IF turnCapsRev # pinnedRev THEN
                      /\ pinnedRev' = turnCapsRev
                      /\ snapKind' = "new"
                      /\ pinnedFamDigest' = turnCapsFamDigest
                      /\ pinnedLegacyPsDigest' = turnCapsLegacyPsDigest
                      /\ pinnedTools' = turnCapsTools
                  ELSE UNCHANGED <<pinnedRev, snapKind, pinnedFamDigest, pinnedLegacyPsDigest, pinnedTools>>
               /\ UNCHANGED <<pinnedOs, podCallLive, podCallTool, podCallHeldLease,
                              turnPhase, turnAdmittedTools, turnRoute, turnCapsRev, turnCapsOs,
                              turnCapsFamDigest, turnCapsLegacyPsDigest, turnCapsTools, turnCapsOffer,
                              bugCatalogSwitchViolation, witFlags>>
       ELSE
           \* Allocation already running: check whether per-turn invocation catalog changed!
           /\ UNCHANGED <<turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                          turnCapsTools, turnCapsOffer>>
           /\ IF podCatAccepted /\ (podCatTools # turnAdmittedTools \/ podCatFam # turnSelectedFam) THEN
                  IF podCallLive THEN
                      IF Fault = "switch-catalog-while-call-live" THEN
                          \* Fault: switches pod catalog while an old call is still live!
                          /\ podCatTools' = turnAdmittedTools
                          /\ podCatFam' = turnSelectedFam
                          /\ bugCatalogSwitchViolation' = TRUE
                          /\ UNCHANGED <<cmsVars, allocPinPresent, allocHasFamilies, allocSameImage,
                                         allocPinRev, allocPinOs, allocPinFamDigest,
                                         allocPinLegacyPsDigest, allocPinCapsTools,
                                         allocPinStdOffer, allocPinCdxOffer, podCatAccepted,
                                         podCallLive, podCallTool, podCallHeldLease,
                                         turnPhase, turnAdmittedTools, turnRoute, turnBusyHit, witFlags>>
                      ELSE
                          \* Retryable SANDBOX_BUSY: pod keeps old catalog until live call finishes/cancels!
                          /\ turnBusyHit' = TRUE
                          /\ witFlags' = witFlags \cup WitSet("busy_switch_hit")
                          /\ UNCHANGED <<cmsVars, allocVars, turnPhase, turnAdmittedTools,
                                         turnRoute, bugCatalogSwitchViolation>>
                  ELSE
                      \* Pod is idle -> accept new per-turn invocation catalog while keeping
                      \* pinned profile identity (pinnedFamDigest) unchanged!
                      /\ podCatAccepted' = TRUE
                      /\ podCatTools' = turnAdmittedTools
                      /\ podCatFam' = turnSelectedFam
                      /\ turnBusyHit' = FALSE
                      /\ witFlags' =
                           IF podCatFam # "none" /\ podCatFam # turnSelectedFam
                              /\ snapKind = "new" /\ pinnedFamDigest = "fam1"
                           THEN witFlags \cup WitSet("family_switched_same_pin")
                           ELSE witFlags
                      /\ UNCHANGED <<cmsVars, allocPinPresent, allocHasFamilies, allocSameImage,
                                     allocPinRev, allocPinOs, allocPinFamDigest,
                                     allocPinLegacyPsDigest, allocPinCapsTools,
                                     allocPinStdOffer, allocPinCdxOffer,
                                     podCallLive, podCallTool, podCallHeldLease,
                                     turnPhase, turnAdmittedTools, turnRoute,
                                     bugCatalogSwitchViolation>>
              ELSE
                  \* Pod not yet catalog-pinned (e.g. legacy running alloc) or same catalog:
                  /\ podCatAccepted' = TRUE
                  /\ podCatTools' = turnAdmittedTools
                  /\ podCatFam' = turnSelectedFam
                  /\ turnBusyHit' = FALSE
                  /\ UNCHANGED <<cmsVars, allocPinPresent, allocHasFamilies, allocSameImage,
                                 allocPinRev, allocPinOs, allocPinFamDigest,
                                 allocPinLegacyPsDigest, allocPinCapsTools,
                                 allocPinStdOffer, allocPinCdxOffer,
                                 podCallLive, podCallTool, podCallHeldLease,
                                 turnPhase, turnAdmittedTools, turnRoute,
                                 bugCatalogSwitchViolation, witFlags>>
    /\ UNCHANGED <<provVars,
                   turnId, turnModelFam, turnGrants, turnSelectedFam, turnReqId,
                   wireReqs, wireReqFam, wireReqAlloc, wireReplies,
                   turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   turnSubagentExplore, turnSubagentTask,
                   turnPreToolChecked,
                   bugWorkerFallback, bugLeaseOrSubagentViolation,
                   bugControlRoutingViolation, bugProfileOrLegacyViolation,
                   bugDiscoveryCouplingViolation, bugLateReplyOrCrashViolation>>

-----------------------------------------------------------------------------
(* 7. Tool call dispatch & completion (tools-sandbox-journal.ts: invoke)   *)

\* TLA+ action: DispatchAdmittedCall
\* Dispatches an admitted tool:
\*  - system_worker: approved static platform control runs on Worker (no sandbox needed!)
\*  - managed_read: runs on sandbox without checkout_writer_leases
\*  - managed_write: runs on sandbox strictly holding checkout_writer_leases
DispatchAdmittedCall(t) ==
    /\ turnPhase = "routed"
    /\ t \in AllTools
    /\ turnRoute[t] \in {"system_worker", "managed_read", "managed_write"}
    /\ IF turnRoute[t] = "system_worker" THEN
           /\ witFlags' = witFlags \cup WitSet("control_ran_on_worker")
           /\ UNCHANGED <<allocVars, bugLeaseOrSubagentViolation, bugCatalogSwitchViolation>>
       ELSE
           /\ sbState = "running" /\ allocPinPresent /\ podCatAccepted
           /\ ~podCallLive
           /\ podCatTools = turnAdmittedTools
           /\ podCatFam = turnSelectedFam
           /\ t \in podCatTools
           /\ LET heldLease == (turnRoute[t] = "managed_write")
                  mustHoldLease ==
                      (t \notin VerifiedReadOnlyTools \/ turnCapsReadClass = "write")
              IN
              /\ podCallLive' = TRUE
              /\ podCallTool' = t
              /\ podCallHeldLease' = heldLease
              /\ bugLeaseOrSubagentViolation' =
                   (bugLeaseOrSubagentViolation \/ (mustHoldLease /\ ~heldLease))
              /\ witFlags' =
                   witFlags
                   \cup (IF t = "ext_new" /\ heldLease THEN WitSet("unfamiliar_ran_with_lease") ELSE {})
                   \cup (IF t = "read_known" /\ ~heldLease THEN WitSet("read_ran_without_lease") ELSE {})
              /\ UNCHANGED <<allocPinPresent, allocHasFamilies, allocSameImage, allocPinRev,
                             allocPinOs, allocPinFamDigest, allocPinLegacyPsDigest,
                             allocPinCapsTools, allocPinStdOffer, allocPinCdxOffer,
                             podCatAccepted, podCatTools, podCatFam, bugCatalogSwitchViolation>>
    /\ UNCHANGED <<provVars, cmsVars, turnVars,
                   bugWorkerFallback, bugControlRoutingViolation,
                   bugProfileOrLegacyViolation, bugDiscoveryCouplingViolation,
                   bugLateReplyOrCrashViolation>>

\* Active sandbox call completes naturally (releasing writer lease).
CompleteActiveSandboxCall ==
    /\ podCallLive
    /\ podCallLive' = FALSE
    /\ podCallTool' = "none"
    /\ podCallHeldLease' = FALSE
    /\ UNCHANGED <<provVars, cmsVars,
                   allocPinPresent, allocHasFamilies, allocSameImage, allocPinRev,
                   allocPinOs, allocPinFamDigest, allocPinLegacyPsDigest,
                   allocPinCapsTools, allocPinStdOffer, allocPinCdxOffer,
                   podCatAccepted, podCatTools, podCatFam, turnVars, bugVars, witFlags>>

-----------------------------------------------------------------------------
(* 8. Discovery-independent recovery (lookup/cancel) & release             *)
(*    (tools-sandbox-journal.ts: reconcileOutstandingCalls/cancelCall,     *)
(*     tools-sandbox-control.ts: acquireControlHandleForLookup,            *)
(*     tools-sandbox-cleanup.ts: _executeRelease)                          *)

\* TLA+ action: ReconcileLookupOrCancelWithoutDiscovery
\* Lookup or cancel on a running allocation uses intent="reconcile":
\*  - NEVER calls getExecutorCapabilities (works even when provDiscDown = TRUE!)
\*  - NEVER starts compute
\*  - NEVER mutates podCatTools / podCatFam
ReconcileLookupOrCancelWithoutDiscovery(doCancel) ==
    /\ doCancel \in BOOLEAN
    /\ sbState = "running" /\ allocPinPresent
    /\ podCallLive
    /\ IF Fault = "reconcile-requires-discovery" THEN
           \* Fault: calling discovery during reconcile fails under outage or mutates pod catalog!
           /\ IF provDiscDown THEN
                  /\ bugDiscoveryCouplingViolation' = TRUE
                  /\ UNCHANGED <<podCallLive, podCallTool, podCallHeldLease, witFlags>>
              ELSE
                  /\ bugDiscoveryCouplingViolation' = TRUE
                  /\ podCallLive' = IF doCancel THEN FALSE ELSE podCallLive
                  /\ podCallTool' = IF doCancel THEN "none" ELSE podCallTool
                  /\ podCallHeldLease' = IF doCancel THEN FALSE ELSE podCallHeldLease
                  /\ UNCHANGED witFlags
       ELSE
           /\ podCallLive' = IF doCancel THEN FALSE ELSE podCallLive
           /\ podCallTool' = IF doCancel THEN "none" ELSE podCallTool
           /\ podCallHeldLease' = IF doCancel THEN FALSE ELSE podCallHeldLease
           /\ witFlags' =
                IF provDiscDown /\ doCancel
                THEN witFlags \cup WitSet("reconciled_during_discovery_outage")
                ELSE witFlags
           /\ UNCHANGED bugDiscoveryCouplingViolation
    /\ UNCHANGED <<provVars, cmsVars,
                   allocPinPresent, allocHasFamilies, allocSameImage, allocPinRev,
                   allocPinOs, allocPinFamDigest, allocPinLegacyPsDigest,
                   allocPinCapsTools, allocPinStdOffer, allocPinCdxOffer,
                   podCatAccepted, podCatTools, podCatFam, turnVars,
                   bugWorkerFallback, bugLeaseOrSubagentViolation,
                   bugControlRoutingViolation, bugProfileOrLegacyViolation,
                   bugCatalogSwitchViolation, bugLateReplyOrCrashViolation>>

\* TLA+ action: ReleaseAllocationWithoutDiscovery
\* Allocation release / cleanup / compute stop NEVER calls getExecutorCapabilities!
ReleaseAllocationWithoutDiscovery ==
    /\ sbState = "running" /\ allocPinPresent
    /\ ~podCallLive
    /\ IF Fault = "reconcile-requires-discovery" /\ provDiscDown THEN
           /\ bugDiscoveryCouplingViolation' = TRUE
           /\ UNCHANGED <<sbState, sbAllocId, allocPinPresent, podCatAccepted,
                          podCatTools, podCatFam, witFlags>>
       ELSE
           /\ sbState' = "released"
           /\ sbAllocId' = 0
           /\ allocPinPresent' = FALSE
           /\ podCatAccepted' = FALSE
           /\ podCatTools' = {}
           /\ podCatFam' = "none"
           /\ witFlags' =
                IF provDiscDown
                THEN witFlags \cup WitSet("released_during_discovery_outage")
                ELSE witFlags
           /\ UNCHANGED bugDiscoveryCouplingViolation
    /\ UNCHANGED <<provVars, pinnedRev, snapKind, pinnedOs, pinnedFamDigest,
                   pinnedLegacyPsDigest, pinnedTools,
                   allocHasFamilies, allocSameImage, allocPinRev, allocPinOs,
                   allocPinFamDigest, allocPinLegacyPsDigest, allocPinCapsTools,
                   allocPinStdOffer, allocPinCdxOffer, podCallLive, podCallTool,
                   podCallHeldLease, turnVars,
                   bugWorkerFallback, bugLeaseOrSubagentViolation,
                   bugControlRoutingViolation, bugProfileOrLegacyViolation,
                   bugCatalogSwitchViolation, bugLateReplyOrCrashViolation>>

-----------------------------------------------------------------------------
(* 9. Next-turn model-family switch / grant narrowing & worker crash       *)

\* Advance from turn 1 to turn 2: switch model family (standard -> codex) or
\* narrow session grants (e.g. drop ext_new), proving builtInFamiliesDigest
\* stays fixed while catalogDigest changes.
SwitchTurnModelOrGrants(nextFam, narrowGrants) ==
    /\ Scenario \in {"standard-switch", "hostile-wire"}
    /\ turnId = 1
    /\ sbState # "released"
    /\ (   turnPhase \in {"routed", "failed_closed"}
        \/ (Scenario = "hostile-wire" /\ turnPhase = "probing"))
    /\ nextFam \in {"standard", "codex"}
    /\ narrowGrants \in BOOLEAN
    /\ (nextFam # turnModelFam \/ narrowGrants)
    /\ turnId' = 2
    /\ turnPhase' = "idle"
    /\ turnModelFam' = nextFam
    /\ turnGrants' = IF narrowGrants THEN AllTools \ {"ext_new"} ELSE AllTools
    /\ turnSelectedFam' = "none"
    /\ turnRoute' = EmptyRoute
    /\ turnAdmittedTools' = {}
    /\ turnSubagentExplore' = {}
    /\ turnSubagentTask' = {}
    /\ turnBusyHit' = FALSE
    /\ turnPreToolChecked' = FALSE
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnReqId, wireReqs, wireReqFam, wireReqAlloc, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   bugVars, witFlags>>

\* Worker crashes between discovery/routing and invoke; loses local routing table
\* and restarts on turn 2 cleanly without poisoning durable state.
WorkerCrashAndRestart ==
    /\ Scenario = "hostile-wire"
    /\ turnId = 1
    /\ turnPhase \in {"probing", "caps_received", "verified", "routed"}
    /\ sbState # "released"
    /\ turnId' = 2
    /\ turnPhase' = "idle"
    /\ turnSelectedFam' = "none"
    /\ turnRoute' = EmptyRoute
    /\ turnAdmittedTools' = {}
    /\ turnSubagentExplore' = {}
    /\ turnSubagentTask' = {}
    /\ turnBusyHit' = FALSE
    /\ turnPreToolChecked' = FALSE
    /\ witFlags' = witFlags \cup WitSet("crash_recovered")
    /\ UNCHANGED <<provVars, cmsVars, allocVars,
                   turnModelFam, turnGrants, turnReqId, wireReqs, wireReqFam,
                   wireReqAlloc, wireReplies,
                   turnCapsRev, turnCapsOs, turnCapsFamDigest, turnCapsLegacyPsDigest,
                   turnCapsTools, turnCapsOffer, turnCapsMode, turnCapsReadClass,
                   turnCapsExtClass, turnCapsFromAlloc, turnCapsAllocHasFams,
                   bugVars>>

-----------------------------------------------------------------------------
(* Terminal stutter & Next-state relation                                  *)

TerminalStutter ==
    /\ (   sbState = "released"
        \/ (turnPhase = "failed_closed" /\ ~podCallLive /\ sbState = "stopped")
        \/ (turnPhase = "routed" /\ turnAdmittedTools = {} /\ sbState = "stopped")
        \/ (Scenario = "legacy-migration" /\ turnPhase = "failed_closed" /\ ~podCallLive))
    /\ UNCHANGED vars

DiscoveryNext ==
    \/ \E k \in {"compat", "widen_ext", "change_ps_or_schema", "widen_same_rev", "change_same_rev",
                "widen_schema_change"},
          ret \in BOOLEAN : ProviderPublishProfileRevision(k, ret)
    \/ ToggleProviderDiscoveryOutage
    \/ \E c \in {"standard", "codex", "both_families", "unreadable"} : SelectWorkerToolFamily(c)
    \/ SendCapabilitiesProbe
    \/ \E r \in 1..2 : ProviderAnswerCapabilities(r)
    \/ \E r \in 1..2 : DropOrTimeoutCapabilitiesReply(r)
    \/ \E r \in 1..2 : DeliverCapabilitiesReply(r)
    \/ \E r \in 1..2 : DeliverLateStaleCapabilitiesReply(r)
    \/ VerifyPinnedSnapshotCompatibility
    \/ BuildManagedRoutingTable
    \/ FilterManagedNativeSubagents
    \/ \E t \in AllTools : EnforcePreToolUseDeny(t)
    \/ AcquireInvokeAndNegotiateCatalog
    \/ \E t \in AllTools : DispatchAdmittedCall(t)
    \/ CompleteActiveSandboxCall
    \/ \E c \in BOOLEAN : ReconcileLookupOrCancelWithoutDiscovery(c)
    \/ ReleaseAllocationWithoutDiscovery
    \/ \E f \in {"standard", "codex"}, ng \in BOOLEAN : SwitchTurnModelOrGrants(f, ng)
    \/ WorkerCrashAndRestart
    \/ TerminalStutter

-----------------------------------------------------------------------------
(* Directed stopped-mint slice. The CMS row changes before provider I/O.   *)

MintCandidate ==
    LET offer == mint.offer
        cross == offer \in CrossOffers
        tools == CASE offer = "narrow" -> {"read_known", "View"}
                   [] offer = "restore" -> MintTools \cup {"View"}
                   [] offer = "cross-widen" -> MintTools \cup {"View"}
                   [] offer = "cross-narrow" -> {"read_known"}
                   [] offer \in {"empty", "minimal", "unavailable", "bad-family", "bad-legacy"} -> {}
                   [] OTHER -> MintTools
    IN [rev |-> IF cross THEN mint.before.rev + 1 ELSE mint.before.rev,
        tools |-> tools,
        family |-> CASE offer = "bad-family" -> "invalid"
                     [] offer \in {"cross-no-family", "minimal"} -> "none"
                     [] offer \in {"same-new-definitions", "cross-new-definitions"} -> "fam2_schema"
                     [] OTHER -> "fam1",
        legacyPs |-> CASE offer = "bad-legacy" -> "invalid"
                       [] pinnedOs # "windows" \/ offer \in {"same-no-proof", "minimal"} -> "none"
                       [] offer \in {"same-wrong-proof", "same-new-definitions", "cross-new-definitions"} -> "ps_v2"
                       [] OTHER -> "ps_v1"]

MintCrossesRevision == MintCandidate.rev # mint.before.rev

MintEvidenceValid ==
    /\ mint.offer # "unavailable"
    /\ MintCandidate.family \in FamDigests
    /\ MintCandidate.legacyPs \in LegacyPsDigests

\* One revision always has the same definitions.
MintIdentityMatches ==
    IF mint.before.family # "none" THEN MintCandidate.family = mint.before.family
    ELSE mint.before.legacyPs = "none" \/ MintCandidate.legacyPs = mint.before.legacyPs

\* Each start needs the same walls. Another revision also needs a digest of the tools that it offers, or a later change
\* under this revision could not be seen.
MintAllowed ==
    /\ MintEvidenceValid
    /\ mint.offer \notin OtherWalls
    /\ IF MintCrossesRevision THEN MintCandidate.family # "none" \/ MintCandidate.tools = {} ELSE MintIdentityMatches

ReadStoppedMintCandidate(offer) ==
    /\ mint.stage = "idle"
    /\ offer \in MintOffers \ {"none"}
    /\ (offer \in {"empty", "minimal", "bad-family", "bad-legacy", "unavailable"}
        \/ mint.before.kind # "unrecorded")
    /\ (offer \notin {"same-no-proof", "same-wrong-proof"} \/ pinnedOs = "windows")
    /\ mint' = [mint EXCEPT !.stage = "read", !.offer = offer]
    /\ UNCHANGED <<provVars, cmsVars, allocVars, turnVars, bugVars, witFlags>>

VerifyStoppedMintCandidate ==
    /\ mint.stage = "read"
    /\ LET accepted ==
           \/ MintAllowed /\ ~(Fault = "refuse-tool-change" /\ MintCandidate.tools # mint.before.tools
                              /\ MintCrossesRevision)
           \/ Fault = "mint-invalid-as-empty" /\ ~MintEvidenceValid
           \/ Fault = "skip-windows-proof" /\ MintEvidenceValid /\ ~MintCrossesRevision
              /\ mint.before.kind = "legacy_windows"
           \/ Fault = "ignore-other-walls" /\ mint.offer = "cross-other-walls"
           \/ Fault = "check-walls-of-new-revision-only" /\ mint.offer = "same-other-walls"
           \/ Fault = "accept-missing-digest" /\ mint.offer = "cross-no-family"
       IN
       /\ mint' = [mint EXCEPT !.stage = IF accepted THEN "verified" ELSE "refused"]
       /\ witFlags' = witFlags
            \cup (IF ~accepted /\ mint.offer \in OtherWalls
                  THEN WitSet("other_walls_refused") ELSE {})
            \cup (IF ~accepted /\ mint.offer = "same-new-definitions"
                  THEN WitSet("same_revision_change_refused") ELSE {})
            \cup (IF ~accepted /\ mint.offer = "same-no-proof" /\ mint.before.kind = "legacy_windows"
                  THEN WitSet("windows_missing_proof_refused") ELSE {})
            \cup (IF ~accepted /\ mint.offer = "same-wrong-proof" /\ mint.before.kind = "legacy_windows"
                  THEN WitSet("windows_wrong_proof_refused") ELSE {})
            \cup (IF ~accepted /\ mint.offer \in {"bad-family", "bad-legacy"}
                  THEN WitSet("invalid_mint_refused") ELSE {})
            \cup (IF ~accepted /\ mint.offer = "unavailable"
                  THEN WitSet("unavailable_mint_refused") ELSE {})
    /\ UNCHANGED <<provVars, cmsVars, allocVars, turnVars, bugVars>>

CommitStoppedMintSnapshot(outcome) ==
    /\ mint.stage = "verified"
    /\ sbState = "stopped" /\ sbAllocId = 0
    /\ pinnedRev = mint.before.rev
    /\ IF outcome = "rejected" THEN
           /\ mint' = [mint EXCEPT !.stage = "cas-failed"]
           /\ UNCHANGED <<cmsVars, witFlags>>
       ELSE
           /\ mint' = [mint EXCEPT !.stage = IF outcome = "lost" THEN "commit-reply-lost" ELSE "committed",
                                   !.committed = TRUE]
           /\ sbAllocId' = mint.attempt
           /\ pinnedRev' = MintCandidate.rev
           /\ pinnedFamDigest' = IF MintEvidenceValid THEN MintCandidate.family ELSE "none"
           /\ pinnedLegacyPsDigest' = IF MintEvidenceValid /\ Fault # "drop-prior-format-digest"
                                       THEN MintCandidate.legacyPs ELSE "none"
           /\ snapKind' = IF pinnedFamDigest' # "none" THEN "new"
                          ELSE IF pinnedOs = "windows" THEN "legacy_windows" ELSE "legacy_linux"
           /\ pinnedTools' =
                IF ~MintEvidenceValid THEN {}
                ELSE IF MintCrossesRevision \/ snapKind = "unrecorded"
                        \/ (Fault = "regrow-upgraded-ceiling" /\ snapKind = "new"
                            /\ mint.offer = "restore" /\ pinnedTools = {"read_known"})
                     THEN MintCandidate.tools
                     ELSE pinnedTools \cap MintCandidate.tools
           /\ witFlags' = witFlags
                \cup WitSet("mint_committed_before_provider")
                \cup (IF mint.offer = "narrow" /\ pinnedTools = MintTools
                         /\ pinnedTools' = {"read_known"} /\ snapKind' = "new"
                      THEN WitSet("same_revision_case_narrowed") ELSE {})
                \cup (IF mint.offer = "restore" /\ mint.attempt = 2 /\ snapKind = "new"
                         /\ "same_revision_case_narrowed" \in witFlags /\ pinnedTools' = {"read_known"}
                      THEN WitSet("repeat_no_regrowth") ELSE {})
                \cup (IF mint.offer = "cross-equal" /\ snapKind = "legacy_linux"
                         /\ pinnedFamDigest' = "fam1"
                      THEN WitSet("legacy_linux_adopted_family") ELSE {})
                \cup (IF mint.offer = "cross-equal" /\ snapKind = "legacy_windows"
                         /\ pinnedFamDigest' = "fam1" /\ pinnedLegacyPsDigest' = "ps_v1"
                      THEN WitSet("legacy_win_repinned_safely") ELSE {})
                \cup (IF mint.offer = "cross-equal" /\ snapKind = "legacy_windows"
                         /\ pinnedLegacyPsDigest = "none" /\ pinnedFamDigest' = "fam1"
                      THEN WitSet("windows_undigested_repinned") ELSE {})
                \cup (IF mint.offer = "cross-widen" /\ pinnedTools' = MintTools \cup {"View"}
                      THEN WitSet("new_revision_widened") ELSE {})
                \cup (IF mint.offer = "cross-narrow" /\ snapKind = "new" /\ pinnedTools' = {"read_known"}
                      THEN WitSet("new_revision_narrowed") ELSE {})
                \cup (IF mint.offer = "empty" /\ snapKind = "unrecorded" /\ pinnedTools' = {}
                      THEN WitSet("verified_empty_committed") ELSE {})
           /\ UNCHANGED <<sbState, pinnedOs>>
    /\ UNCHANGED <<provVars, allocVars, turnVars, bugVars>>

ReadBackStoppedMintCommit ==
    /\ mint.stage = "commit-reply-lost"
    /\ mint' = [mint EXCEPT !.stage = "committed"]
    /\ UNCHANGED <<provVars, cmsVars, allocVars, turnVars, bugVars, witFlags>>

ProviderAllocateAfterMint(outcome) ==
    /\ (mint.stage = "committed" \/ (mint.stage = "verified" /\ Fault = "allocate-before-mint-commit"))
    /\ IF outcome = "failed" THEN
           /\ mint' = [mint EXCEPT !.stage = "provider-failed"]
           /\ witFlags' = witFlags \cup WitSet("mint_retained_after_provider_failure")
           /\ UNCHANGED <<sbState, sbAllocId, allocVars>>
       ELSE
           /\ mint' = [mint EXCEPT !.stage = IF outcome = "lost" THEN "allocation-reply-lost" ELSE "allocated"]
           /\ sbState' = "running"
           /\ allocPinPresent' = TRUE
           /\ allocHasFamilies' = (pinnedFamDigest # "none")
           /\ allocPinRev' = pinnedRev
           /\ allocPinOs' = pinnedOs
           /\ allocPinFamDigest' = pinnedFamDigest
           /\ allocPinLegacyPsDigest' = pinnedLegacyPsDigest
           /\ allocPinCapsTools' = MintCandidate.tools
           /\ UNCHANGED <<sbAllocId, allocSameImage, allocPinStdOffer, allocPinCdxOffer,
                          podCatAccepted, podCatTools, podCatFam, podCallLive, podCallTool,
                          podCallHeldLease, witFlags>>
    /\ UNCHANGED <<provVars, pinnedRev, snapKind, pinnedOs, pinnedFamDigest,
                   pinnedLegacyPsDigest, pinnedTools, turnVars, bugVars>>

MintSettled ==
    mint.stage \in {"refused", "cas-failed", "provider-failed", "allocated", "allocation-reply-lost"}

BeginNextStoppedMint ==
    /\ MintSettled /\ mint.attempt = 1
    /\ mint' = [mint EXCEPT !.stage = "idle", !.attempt = 2, !.offer = "none", !.before = Pin,
                            !.committed = FALSE]
    /\ sbState' = "stopped"
    /\ sbAllocId' = 0
    /\ allocPinPresent' = FALSE
    /\ UNCHANGED <<provVars, pinnedRev, snapKind, pinnedOs, pinnedFamDigest,
                   pinnedLegacyPsDigest, pinnedTools, allocHasFamilies, allocSameImage,
                   allocPinRev, allocPinOs, allocPinFamDigest, allocPinLegacyPsDigest,
                   allocPinCapsTools, allocPinStdOffer, allocPinCdxOffer,
                   podCatAccepted, podCatTools, podCatFam, podCallLive, podCallTool,
                   podCallHeldLease, turnVars, bugVars, witFlags>>

StoppedMintNext ==
    \/ \E offer \in MintOffers : ReadStoppedMintCandidate(offer)
    \/ VerifyStoppedMintCandidate
    \/ \E outcome \in {"ok", "lost", "rejected"} : CommitStoppedMintSnapshot(outcome)
    \/ ReadBackStoppedMintCommit
    \/ \E outcome \in {"ok", "lost", "failed"} : ProviderAllocateAfterMint(outcome)
    \/ BeginNextStoppedMint
    \/ (MintSettled /\ UNCHANGED vars)

\* Parent-admitted shell requested by a Windows managed native child.
FilterWindowsChildShell(t) ==
    /\ mint.stage = "idle"
    /\ mint' = [mint EXCEPT !.stage = "child-filtered", !.childTool = t,
                            !.childAdmitted = Fault = "admit-windows-child-shell"]
    /\ UNCHANGED <<provVars, cmsVars, allocVars, turnVars, bugVars, witFlags>>

\* Exercise the pre-tool hook independently, even if the filter excluded the tool.
EnforceWindowsChildShellDeny ==
    /\ mint.stage = "child-filtered"
    /\ mint' = [mint EXCEPT !.stage = "child-checked",
                            !.hookAllowed = Fault = "allow-windows-child-shell-hook"]
    /\ witFlags' =
         IF ~mint.childAdmitted /\ ~mint'.hookAllowed
         THEN witFlags \cup WitSet(IF mint.childTool \in BashFamily
                                  THEN "windows_bash_denied" ELSE "windows_ps_denied")
         ELSE witFlags
    /\ UNCHANGED <<provVars, cmsVars, allocVars, turnVars, bugVars>>

WindowsChildNext ==
    \/ \E t \in WindowsChildShells : FilterWindowsChildShell(t)
    \/ EnforceWindowsChildShellDeny
    \/ (mint.stage = "child-checked" /\ UNCHANGED vars)

Next ==
    CASE Scenario = "stopped-mint" -> StoppedMintNext
      [] Scenario = "windows-child" -> WindowsChildNext
      [] OTHER -> DiscoveryNext /\ UNCHANGED mint

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* User-Promise Safety Invariants                                        *)

\* CD1: Authoritative provider narrowing (including [] and absent), never Worker fallback.
Inv_CD1_AuthoritativeNarrowingNoWorkerFallback ==
    /\ ~bugWorkerFallback
    /\ (turnPhase = "routed" =>
           /\ turnAdmittedTools \subseteq (turnCapsOffer \cap turnCapsTools \cap turnGrants)
           /\ turnAdmittedTools \cap {"ctrl_sys", "pkg_tool"} = {}
           /\ turnRoute["pkg_tool"] = "refuse"
           /\ (turnCapsMode \in {"empty_array", "absent_hook", "absent_field"} =>
                   /\ turnAdmittedTools = {}
                   /\ \A t \in NativeTools : turnRoute[t] = "refuse"))
    /\ (turnPhase = "failed_closed" => turnAdmittedTools = {})

\* CD2: Unfamiliar executable under writer lease & strict read-only exemption.
Inv_CD2_UnfamiliarAndWriteToolsRequireWriterLease ==
    /\ ~bugLeaseOrSubagentViolation
    /\ (turnPhase = "routed" =>
           /\ turnRoute["ext_new"] # "managed_read"
           /\ turnRoute["std_write"] # "managed_read"
           /\ turnRoute["cdx_write"] # "managed_read"
           /\ (turnCapsReadClass = "write" => turnRoute["read_known"] # "managed_read")
           /\ "ext_new" \notin turnSubagentExplore
           /\ "ext_new" \notin turnSubagentTask
           /\ \A t \in turnSubagentExplore : turnRoute[t] = "managed_read")
    /\ (podCallLive /\ podCallTool \in {"std_write", "cdx_write", "ext_new"} => podCallHeldLease)
    /\ (podCallLive /\ podCallTool = "read_known" /\ provReadKnownClass = "write" => podCallHeldLease)

\* CD3: Approved static control routing preserved even on [] and isolated from collisions.
Inv_CD3_ApprovedControlRoutingIsolated ==
    /\ ~bugControlRoutingViolation
    /\ (turnPhase = "routed" =>
           /\ turnRoute["ctrl_sys"] = "system_worker"
           /\ "ctrl_sys" \notin turnAdmittedTools
           /\ turnCapsMode # "sys_collision_bad")

\* CD4: Pinned profile identity vs per-turn catalog; running-alloc pin; on one revision, old snapshots cannot gain tools.
Inv_CD4_ProfilePinAndLegacyCeilingPreserved ==
    /\ ~bugProfileOrLegacyViolation
    /\ (allocPinPresent => pinnedRev = allocPinRev)
    /\ (snapKind # "new" =>
           /\ (turnCapsRev = pinnedRev => turnAdmittedTools \subseteq pinnedTools)
           /\ podCatTools \subseteq pinnedTools)
    /\ (turnPhase = "routed" =>
           /\ turnCapsOs = pinnedOs
           /\ (turnCapsRev # pinnedRev => sbState = "stopped")
           /\ (snapKind = "new" /\ turnCapsRev = pinnedRev => turnCapsFamDigest = pinnedFamDigest)
           /\ (snapKind = "legacy_windows" /\ turnCapsRev = pinnedRev
                  => turnCapsLegacyPsDigest = pinnedLegacyPsDigest))

\* CD5: Model-family switch & catalog fencing (no mixed families, no switch during live call).
Inv_CD5_ModelFamilySwitchAndCatalogFenced ==
    /\ ~bugCatalogSwitchViolation
    /\ (turnPhase = "routed" => ~({"std_write", "cdx_write"} \subseteq turnAdmittedTools))
    /\ (podCatAccepted => ~({"std_write", "cdx_write"} \subseteq podCatTools))
    /\ (podCallLive => (podCatAccepted /\ podCallTool \in podCatTools))

\* CD6: Discovery never starts compute; reconcile lookup/cancel & release independent of discovery.
Inv_CD6_RecoveryAndReleaseIndependentOfDiscovery ==
    /\ ~bugDiscoveryCouplingViolation
    /\ (sbState = "stopped" => (~allocPinPresent /\ ~podCatAccepted /\ ~podCallLive))

\* CD7: Late stale capability replies and worker crashes never poison active turn state.
Inv_CD7_LateReplyAndCrashSafe ==
    /\ ~bugLateReplyOrCrashViolation
    /\ (turnPhase \in {"caps_received", "verified", "routed"} => turnReqId = turnId)

\* CD8: A stopped mint never writes an unverified snapshot. No start brings other walls,
\* and one revision never brings other definitions or more tools.
Inv_CD8_StoppedMintKeepsWalls ==
    Scenario = "stopped-mint" =>
      IF ~mint.committed THEN Pin = mint.before
      ELSE
        /\ MintAllowed
        /\ pinnedRev = MintCandidate.rev
        /\ pinnedFamDigest = MintCandidate.family
        /\ pinnedLegacyPsDigest = MintCandidate.legacyPs
        /\ pinnedTools =
               IF MintCrossesRevision \/ mint.before.kind = "unrecorded"
               THEN MintCandidate.tools
               ELSE mint.before.tools \cap MintCandidate.tools

\* CD11: Other tools, texts, programs or abilities of a new revision never end a session.
Inv_CD11_NewRevisionNeverRefusedForItsTools ==
    Scenario = "stopped-mint" => (mint.stage = "refused" => ~MintAllowed)

\* The provider sees the committed pin, even if an earlier reply was lost.
Inv_CD9_ProviderAllocationFollowsMintCommit ==
    Scenario = "stopped-mint" =>
      /\ (mint.stage \in {"provider-failed", "allocated", "allocation-reply-lost"} => mint.committed)
      /\ (mint.committed => sbAllocId = mint.attempt)
      /\ (mint.stage \in {"committed", "commit-reply-lost"} => ~allocPinPresent)
      /\ (allocPinPresent =>
             /\ mint.stage \in {"allocated", "allocation-reply-lost"}
             /\ allocPinRev = pinnedRev
             /\ allocPinFamDigest = pinnedFamDigest
             /\ allocPinLegacyPsDigest = pinnedLegacyPsDigest)

Inv_CD10_WindowsNativeChildShellDenied ==
    Scenario = "windows-child" => ~mint.childAdmitted /\ ~mint.hookAllowed

-----------------------------------------------------------------------------
(* Non-Vacuity Witness Canaries (TLC MUST find counterexample traces)      *)

W_NoUnfamiliarWriteAndControlVerified ==
    ~({"unfamiliar_ran_with_lease", "read_ran_without_lease",
       "control_ran_on_worker", "subagent_excluded_unfamiliar"} \subseteq witFlags)

W_NoFamilySwitchBusyCancelAndDiscoveryOutage ==
    ~({"busy_switch_hit", "reconciled_during_discovery_outage",
       "family_switched_same_pin", "released_during_discovery_outage"} \subseteq witFlags)

W_NoGrantNarrowingKeepsProfilePin ==
    ~("grant_narrowed_same_pin" \in witFlags)

W_NoEmptyOfferKeepsControl ==
    ~("empty_offer_kept_control" \in witFlags)

W_NoSingleFamilyAdmitted ==
    ~("single_family_admitted" \in witFlags)

W_NoLegacyWinRepinnedSafely ==
    ~("legacy_win_repinned_safely" \in witFlags)

W_NoNewRevisionBothWays ==
    ~({"new_revision_widened", "new_revision_narrowed"} \subseteq witFlags /\ pinnedRev = 3)

W_NoRefusedChanges ==
    ~({"other_walls_refused", "same_revision_change_refused"} \subseteq witFlags)

W_NoTurnCrossedRevision ==
    ~("turn_crossed_revision" \in witFlags /\ podCallLive /\ podCallTool = "ext_new" /\ pinnedRev = 2)

W_NoRepeatAfterExactCaseNarrowing ==
    ~({"same_revision_case_narrowed", "repeat_no_regrowth"} \subseteq witFlags)

W_NoLegacyLinuxFamilyAdoption ==
    ~("legacy_linux_adopted_family" \in witFlags)

W_NoWindowsProofRefusals ==
    ~({"windows_missing_proof_refused", "windows_wrong_proof_refused"} \subseteq witFlags)

W_NoUndigestedWindowsRepin ==
    ~("windows_undigested_repinned" \in witFlags)

W_NoMintInputRefusals ==
    ~({"invalid_mint_refused", "unavailable_mint_refused"} \subseteq witFlags)

W_NoVerifiedEmptyAfterLostCommitReply ==
    ~(mint.stage = "commit-reply-lost"
      /\ {"mint_committed_before_provider", "verified_empty_committed"} \subseteq witFlags)

W_NoPinRetainedAfterProviderFailure ==
    ~({"same_revision_case_narrowed", "mint_retained_after_provider_failure"} \subseteq witFlags)

W_NoWindowsBashDenied ==
    ~("windows_bash_denied" \in witFlags)

W_NoWindowsPowerShellDenied ==
    ~("windows_ps_denied" \in witFlags)

W_NoLateReplyRejectedAndCrashRecovered ==
    ~({"late_reply_rejected", "crash_recovered"} \subseteq witFlags)

=============================================================================
