import { identityParentMissing, identityParentUnavailable } from "./identity-base.js";
import { isTransientCmsError } from "./cms-retry.js";
import { createPgIdentityToolCallStore, type IdentityToolCallStore } from "./identity-tool-audit.js";
import { createPgRunAsMeEligibilityStore, type RunAsMeEligibilityStore } from "./identity-eligibility-store.js";
import { normalizeCapabilityState, type CapabilityState } from "./capability-catalog.js";
import type { ExtensionStorage } from "./extension-storage.js";
import { createPgExtensionStorage, EXTENSION_STORAGE_POOL } from "./extension-storage-pg.js";
import { MANAGED_HOME_SUBFOLDER_MESSAGE, validateManagedWorkspaceExtraNames } from "./workspace-check.js";
import { childBudgetCountSql, childBudgetWords } from "./child-budget.js";
/**
 * Session Catalog (CMS) — provider-based session metadata store.
 *
 * The client writes to CMS before making duroxide calls (write-first).
 * CMS is the source of truth for session lifecycle.
 * Duroxide state is eventually consistent with CMS.
 *
 * @module
 */

import { createHash, randomBytes, randomUUID } from "crypto";
import { withCmsMigrationLock } from "./cms-migrator.js";
import { verifyCmsStore } from "./store-lifecycle.js";
import { CANVAS_LIVE_STATE_MAX_BYTES } from "./canvas-support.js";
import { mergeProfileReceipts, profileReceiptOmittedSessions } from "./profile-receipts.js";
import { ProviderStore } from "./provider-store.js";
import { FeatureStore } from "./feature-store.js";
import { TOOLS_SANDBOX_FEATURE, isAlwaysOn } from "./feature-flags.js";
import { MotdStore } from "./motd-store.js";
import { WebhookStore } from "./webhook-store.js";
import { redactWebhookCapabilities } from "./webhook-validation.js";
import { endEventOfCall, otherPortalWaits, wordsWithoutResult } from "./tools-sandbox-call-end.js";
import type { ManagedToolCallRecord, WorkflowStepOfCall } from "./tools-sandbox-journal.js";
import type { CapturedEvent } from "./types.js";
import { SANDBOX_FILE_CALL_LIMITS } from "./workspace-files.js";
import { isSystemSessionSharingRefusal, systemSessionProtectedError, systemSessionSharingError, type SessionOwnerInfo, type SessionSummaryState, type TurnControlKind, type TurnControlAddResult, type TurnStartResult, type TurnLookInput, type TurnLookRow, type TurnEndKind, type TurnEndOptions, type TurnEndResult, type TurnControl, type TurnStartRecord, type WorkspaceDefaultsRecord } from "./types.js";
import type { MessageSender } from "./message-sender.js";
import { TurnControlUnavailableError } from "./turn-control-contract.js";
import { COPILOT_NATIVE_TOOL_NAMES, WORKFLOW_SCRIPT_CALL_NAME } from "./reserved-tool-names.js";
import type { TurnControlListenClient } from "./turn-control.js";
import { WorkflowStore, insertStopNotForTurn, workflowVisitOfStopRequestId } from "./workflow/store.js";
import { canonicalJson } from "./workflow/json.js";
import { createPgIdentityTokenStore, IDENTITY_TOKEN_RELEASE_EPOCH, IDENTITY_TOKEN_RELEASE_SETTING, type IdentityTokenStore } from "./identity-token-store.js";
import { IDENTITY_TOKEN_LIVE_ENV } from "./identity-token-crypto.js";
import {
    DEFAULT_IDENTITY_MODE,
    IDENTITY_REQUEST_GUC,
    IDENTITY_SESSION_DENIED,
    IDENTITY_SESSIONS_DISABLED,
    IdentitySessionError,
    applyIdentitySharing,
    identitySharingFor,
    sharingRefusalFor,
    identityRequestValue,
    storedIdentityMode,
    identitySessionsDisabledReason,
    isIdentitySessionRefusal,
    rethrowIdentityError,
    resolveSessionIdentityId,
    compatIdentityMode,
    sessionIdentityFromRow,
    type SessionIdentity,
    type SessionIdentityMode,
} from "./identity-sessions.js";
import {
    IDENTITY_BINDING_IMMUTABLE,
    IDENTITY_BINDING_REQUIRED,
    IDENTITY_ID_PATTERN,
    IDENTITY_SELECTOR_INVALID,
    identityBindError,
    IDENTITY_BINDING_KEY_PATTERN,
    identityRegistry,
    isAdmittedIdentityRoot,
    type IdentityBindContext,
} from "./identity-registry.js";
import { storedPickerContext } from "./logical-identity-catalog.js";

/** The registered identity of a persisted name and pin (one registry lookup), or null when it does not resolve. */
function registeredByPin(name: unknown, binding: unknown) {
    const bound = identityRegistry().bindingOf(name, binding);
    return bound ? identityRegistry().get(bound.id) ?? null : null;
}

/** Transaction-local request for the identity name of one new root (read by the 0127 BEFORE INSERT trigger). */
const IDENTITY_NAME_GUC = "pilotswarm.identity_id";
/** Read by the 0127 BEFORE INSERT trigger: <session_id> chr(31) <stored picker context JSON>; transaction-local. */
const IDENTITY_BIND_CONTEXT_GUC = "pilotswarm.identity_bind_context";
/** Read by the 0127 BEFORE INSERT trigger: <session_id> chr(31) <provider pin>, for exactly that root. */
const IDENTITY_BINDING_GUC = "pilotswarm.identity_binding";
import { workflowEventActorView } from "./workflow/actor-view.js";
import {
    NULL_TOOLS_SANDBOX_PROVIDER_ID,
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    TOOLS_SANDBOX_SERVICE_ERROR_CODES,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    canonicalizeJsonRfc8785,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    isValidToolsSandboxIdentifier,
    isValidToolsSandboxOwnerId,
    isValidToolsSandboxOwnerSubject,
    requireStoredToolsSandboxSelection,
    applyToolsSandboxFlag,
    refuseGoneToolsSandboxDefault,
    resolveToolsSandboxSelection,
    validateToolsSandboxSelection,
    type     ToolsSandboxAcquireIntent,
    type ToolsSandboxBinding,
    type ToolsSandboxComputeState,
    type ToolsSandboxDirectory,
    type ToolsSandboxMember,
    type ToolsSandboxMemberRole,
    type ToolsSandboxMode,
    type ToolsSandboxProfileSnapshot,
    type ToolsSandboxSelection,
    type ToolsSandboxWorkspace,
    describeBackgroundCommand,
    descriptionOfCommand,
    OLD_SANDBOX_FOLDERS_MESSAGE,
    TOOLS_SANDBOX_SESSION_OVER_MESSAGE,
} from "./tools-sandbox.js";
import { TOOLS_SANDBOX_CLEANUP_REF } from "./workflow/system-workflows.js";
import { onlyOptionalFoldersDiffer } from "./tools-sandbox-workspace.js";
import { compareSemver, isValidSemver } from "./agent-package-format.js";
import type {
    ToolsSandboxCleanupFailureInfo,
    ToolsSandboxCleanupItem,
    ToolsSandboxCleanupPayload,
    ToolsSandboxCleanupScope,
    ToolsSandboxCleanupStatus,
    ToolsSandboxCleanupStore,
    ToolsSandboxCleanupSummary,
    ToolsSandboxToAskFor,
} from "./tools-sandbox-cleanup.js";

// ─── Types ───────────────────────────────────────────────────────

/** Review DRR-1: the code of a create with refuseDeleted that found the row deleted (it stays deleted). */
export const SESSION_DELETED = "SESSION_DELETED" as const;
/** Review DR-02: a child is never created under a deleted parent. */
export const PARENT_DELETED = "PARENT_DELETED" as const;
/** A spawned child's parent is not the binding its run recorded (identity, mode, user, tree or owner). */
export const SPAWN_IDENTITY_MISMATCH = "IDENTITY_STEP_MISMATCH" as const;

/**
 * What a spawn state expects of its parent Workflow session, read from the parent's stored run and identity before the
 * claim: the stored run, the identity name, mode and user, the tree root and the owner. The claim compares it with the
 * live parent row and the stored run under the parent's lock, before the child row is inserted.
 */
export interface WorkflowSpawnBinding {
    runId: string;
    identity: string | null;
    identityMode: string | null;
    identityProvider: string | null;
    identitySubject: string | null;
    /** The parent's persisted provider pin (CMS 0127); the live parent, its run and the child must carry the same one. */
    identityBinding: string | null;
    rootSessionId: string;
    owner: { provider: string; subject: string } | null;
}

/** A persisted session event (non-ephemeral). */
export interface SessionEvent {
    seq: number;
    sessionId: string;
    eventType: string;
    data: unknown;
    createdAt: Date;
    workerNodeId?: string;
}

/** One row from cms_get_top_event_emitters. */
export interface TopEventEmitterRow {
    workerNodeId: string;
    eventType: string;
    eventCount: number;
    sessionCount: number;
    firstSeenAt: Date | null;
    lastSeenAt: Date | null;
}

export interface InsertTurnMetricInput {
    sessionId: string;
    agentId: string | null;
    model: string | null;
    reasoningEffort: string | null;
    turnIndex: number;
    startedAt: Date;
    endedAt: Date;
    durationMs: number;
    tokensInput: number;
    tokensOutput: number;
    tokensCacheRead: number;
    tokensCacheWrite: number;
    toolCalls: number;
    toolErrors: number;
    resultType: string | null;
    errorMessage: string | null;
    workerNodeId: string | null;
}

export interface CompleteTurnWritebackInput extends InsertTurnMetricInput {
    toolNames?: string[];
    state: string;
    lastActiveAt: Date;
    lastError: string | null;
    waitReason: string | null;
    currentIteration: number;
    /** Optional per-attempt identifier (migration 0109) fencing late writebacks at the same turn index. */
    attemptId?: string | null;
    /** The name of the turn in the sandbox of its session: this write also orders the end of its commands. */
    sandboxTurnId?: string;
}

export interface TurnMetricRow {
    id: number;
    sessionId: string;
    agentId: string | null;
    model: string | null;
    reasoningEffort: string | null;
    turnIndex: number;
    startedAt: Date;
    endedAt: Date;
    durationMs: number;
    tokensInput: number;
    tokensOutput: number;
    tokensCacheRead: number;
    tokensCacheWrite: number;
    toolCalls: number;
    toolErrors: number;
    resultType: string | null;
    errorMessage: string | null;
    workerNodeId: string | null;
    createdAt: Date;
}

export interface TokensByModelRow {
    /** Combined model:effort label (or provider/model when no effort). */
    model: string;
    turnCount: number;
    totalTokensInput: number;
    totalTokensOutput: number;
    totalTokensCacheRead: number;
    totalTokensCacheWrite: number;
}

export interface HourlyTokenBucketRow {
    hourBucket: Date;
    turnCount: number;
    totalTokensInput: number;
    totalTokensOutput: number;
    totalTokensCacheRead: number;
    totalTokensCacheWrite: number;
}

/** A row in the sessions table. */
export interface SessionRow {
    sessionId: string;
    /** Durable lifetime identity minted on insert and rotated only on restoration (migration 0115). */
    lifetimeId?: string | null;
    /** Immutable sandbox binding kind for the active lifetime (joined from session_sandbox_bindings with zero extra queries). */
    toolsSandboxKind?: ToolsSandboxSelection["kind"] | null;
    sessionKind: import("./types.js").SessionKind;
    orchestrationId: string | null;
    title: string | null;
    titleLocked: boolean;
    state: string;
    /** Session regeneration: which SDK-transcript incarnation is live. 0 = original. */
    transcriptEpoch: number;
    /** Epoch-ms of the last completed flip; null before any regeneration. */
    lastRegeneratedAt: number | null;
    model: string | null;
    reasoningEffort: string | null;
    contextTier: string | null;
    modelResolutionSource: string | null;
    createdAt: Date;
    updatedAt: Date;
    lastActiveAt: Date | null;
    deletedAt: Date | null;
    currentIteration: number;
    lastError: string | null;
    /** Live wait reason (e.g. "waiting for build"). Synced from runTurn activity. */
    waitReason: string | null;
    /**
     * In-flight turn index while a turn is running, else null. Written by the
     * runTurn activity's pre-turn writeback; cleared by the post-turn
     * writeback and by any state transition away from "running". Used by
     * stopSessionTurn() to address the turn-scoped stop queue.
     */
    activeTurnIndex: number | null;
    /**
     * Session turn control: the highest turn started on the turn-control path
     * in this orchestration lifetime (-1 for none). A running turn accepts
     * Stop and Steer through the CMS when it equals `activeTurnIndex`.
     * Absent before migration 0082.
     */
    turnHigh?: number | null;
    /** If this session is a sub-agent, the parent session's ID. */
    parentSessionId: string | null;
    /** Whether this is a system session (e.g. Sweeper Agent). */
    isSystem: boolean;
    /**
     * Service sessions (tree-scoped system sessions): machinery that serves
     * ONE session tree, e.g. "regen-distiller". Read-only to users, distinct
     * icon, parented under the served tree's root. null = ordinary session.
     */
    serviceKind: string | null;
    /** The session this service session serves (regen: the regenerating session). */
    serviceOf: string | null;
    /**
     * Workflow Simplified stage 2.3 (P2): the `<package>/<name>` of the package Workflow Definition this session was made for
     * from the new-session picker (a coordinating session), shown with the Workflow badge; null otherwise.
     */
    workflowRef?: string | null;
    /** Immutable system workflow marker (`sessions.system_ref`, migration 0119), joined by `getSession` with zero extra queries. */
    systemRef?: string | null;
    /** Agent definition ID (e.g. "sweeper"). Links session to its agent config. */
    agentId: string | null;
    /** Splash banner (terminal markup) from the agent definition. */
    splash: string | null;
    /** Narrow-viewport splash variant, used when the main splash art is wider than the pane. */
    splashMobile: string | null;
    /**
     * The placement viewer's private group for this ROOT session, when the
     * read supplied a placement viewer. NULL on child rows and whenever no
     * placement viewer was passed. Surfaced to DTOs as `viewerGroupId`.
     */
    groupId: string | null;
    /** Short live summary for discovery/session lists. */
    shortSummary: string | null;
    /** Structured live summary state, application domain payload included. */
    summaryState: SessionSummaryState | null;
    /** Last time summaryState/shortSummary was updated. */
    summaryUpdatedAt: Date | null;
    /** Authenticated user associated with this session, if any. */
    owner: SessionOwnerInfo | null;
    /**
     * Sharing level of this row. Meaningful on ROOT sessions only — access
     * for a child always resolves through its root's visibility/shares.
     */
    visibility: SessionVisibility;
    /** Denormalized session-tree root (self for top-level sessions). */
    rootSessionId: string | null;
    /** Joined ToolsSandbox binding + sandbox summary from migration 0115 (zero N+1). */
    toolsSandbox?: {
        selection: ToolsSandboxSelection;
        kind: "null" | "dedicated" | "shared";
        sandboxId: string | null;
        sandboxName: string | null;
        profileId: string | null;
        profileRevision: string | null;
        computeState: ToolsSandboxComputeState | null;
        membershipState: ToolsSandboxMembershipState;
    } | null;
    /** Identity sessions (migration 0127): 'user' = bound to its owner's identity, never shared. */
    identityMode?: SessionIdentityMode;
    /** The identity a user-mode session is bound to (null for managed sessions). */
    identity?: { provider: string; subject: string } | null;
    /** The stored identity name (migration 0127): an exact registered id when it was stored. */
    identityId?: string | null;
    /** The tree's provider pin (migration 0127), when the row was read with it; resolved together with identityId. */
    identityBinding?: string | null;
    /** Paged listing only: whether the row agrees with its canonical root (a root row with the same identity binding). */
    identityRootAgrees?: boolean;
}

/** Sharing level of a session tree, set on the root row. */
export type SessionVisibility = "private" | "shared_read" | "shared_write";

/** A targeted per-user grant on a session tree. */
export interface SessionShareInfo {
    provider: string;
    subject: string;
    email: string | null;
    displayName: string | null;
    access: "read" | "write";
    grantedAt: Date;
    grantedByDisplay: string | null;
}

/**
 * One round-trip access snapshot for the enforcement predicate: the root's
 * system flag, visibility, owner, and the viewer's targeted share. Facts
 * only — combining them with the caller's role is the caller's concern.
 */
export interface SessionAccessSnapshot {
    rootSessionId: string;
    isSystem: boolean;
    visibility: SessionVisibility;
    owner: SessionOwnerInfo | null;
    viewerIsOwner: boolean;
    viewerShareAccess: "read" | "write" | null;
    /** Lifetime ID of the target session when joined in getSessionAccess (0 extra queries). */
    lifetimeId?: string | null;
    /** Stored ToolsSandbox binding kind when joined in getSessionAccess (0 extra queries). */
    toolsSandboxKind?: ToolsSandboxSelection["kind"] | null;
    /** Stored ToolsSandbox membership state when joined in getSessionAccess (0 extra queries). */
    toolsSandboxMembershipState?: ToolsSandboxMembershipState | null;
    /** Identity sessions (migration 0127). Absent on stores that predate it (= managed). */
    identityMode?: SessionIdentityMode;
    /** The identity a user-mode session is bound to (null for managed sessions). */
    identityOwner?: { provider: string; subject: string } | null;
    /** True when the viewer is the identity owner of a user-mode session. */
    viewerIsIdentityOwner?: boolean;
    /**
     * The tree's registered identity sharing policy. "private": its grants and shared visibility are not applied
     * (visibility reads "private", viewerShareAccess null) and nobody may share it. "read": write grants and shared-write
     * visibility read as read. Absent: the name is not registered.
     */
    sharing?: import("./identity-base.js").IdentitySharingLevel;
    /**
     * The typed decision of the same policy and the identity it belongs to (sessionSharingFor). Present only when the
     * identity resolves; disclosed only to a viewer the access rules already let see the session.
     */
    sharingDecision?: import("./identity-base.js").SessionSharing;
    identityId?: string;
    identityLabel?: string;
}

/** Trusted actor metadata for a catalog-level sharing refusal audit. */
export interface SessionShareAuditActor {
    provider?: string | null;
    subject?: string | null;
    display?: string | null;
    displayName?: string | null;
}

/** A directory entry for share autocomplete. */
export interface KnownUserInfo {
    provider: string;
    subject: string;
    email: string | null;
    displayName: string | null;
}

/** One authz audit record (denial, break-glass read, share change). */
export interface AuthzAuditEntry {
    auditId: number;
    occurredAt: Date;
    actorProvider: string | null;
    actorSubject: string | null;
    actorDisplay: string | null;
    action: string;
    sessionId: string | null;
    target: string | null;
    decision: string;
    reason: string | null;
    details: Record<string, unknown>;
}

/** Fields that can be updated on a session row. */
export interface SessionRowUpdates {
    orchestrationId?: string | null;
    title?: string | null;
    titleLocked?: boolean;
    state?: string;
    model?: string | null;
    reasoningEffort?: string | null;
    contextTier?: string | null;
    modelResolutionSource?: string | null;
    lastActiveAt?: Date;
    currentIteration?: number;
    lastError?: string | null;
    waitReason?: string | null;
    isSystem?: boolean;
    agentId?: string | null;
    splash?: string | null;
    splashMobile?: string | null;
    /**
     * Session turn control (orchestration give-up paths): close every open
     * control (Stop → stopped, Steer → not_delivered) and every unclosed
     * carried steer (gave_up). Needs migration 0082.
     */
    closeControls?: boolean;
    /** With `closeControls`: the turn that is given up. This write orders the end of its commands and of older ones, never of a newer turn's. Without it, of none. */
    endedTurn?: { name: string; number: string };
}

/** Identity used to scope group placements (a user's private organization). */
export interface PlacementViewer {
    provider: string;
    subject: string;
    /** Treat every live session as readable (the runtime passes admin OR NOT enforce). */
    isAdmin?: boolean;
}

/** Per-root outcome of a placement request. */
export interface SessionPlacementResult {
    rootSessionId: string;
    placed: boolean;
    /** 'not_found' (unknown or unreadable — same shape) or 'system'. Null on success. */
    reason: string | null;
}

export interface SessionGroupRow {
    groupId: string;
    title: string;
    description: string | null;
    owner: SessionOwnerInfo | null;
    metadata: Record<string, unknown>;
    memberCount: number;
    runningCount: number;
    waitingCount: number;
    completedCount: number;
    failedCount: number;
    cancelledCount: number;
    latestActivityAt: Date | null;
    latestSummaryUpdatedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface ChildOutcomeRow {
    childSessionId: string;
    outcomeType: "agent" | "workflow" | null;
    parentSessionId: string;
    contractJson: Record<string, unknown> | null;
    resultJson: Record<string, unknown> | null;
    verdict: string | null;
    summary: string | null;
    completedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

// ─── Session Metric Summary Types ────────────────────────────────

/** Per-session metric summary — one row per session, updated in place. */
export interface SessionMetricSummary {
    sessionId: string;
    agentId: string | null;
    model: string | null;
    reasoningEffort: string | null;
    parentSessionId: string | null;
    /** Compressed (stored) snapshot size in bytes. */
    snapshotSizeBytes: number;
    /** Uncompressed snapshot size in bytes; ratio = raw / snapshot. */
    rawSizeBytes: number;
    dehydrationCount: number;
    hydrationCount: number;
    lossyHandoffCount: number;
    lastDehydratedAt: number | null;
    lastHydratedAt: number | null;
    lastCheckpointAt: number | null;
    tokensInput: number;
    tokensOutput: number;
    tokensCacheRead: number;
    tokensCacheWrite: number;
    /** Cached-prompt hit ratio (0..1), null when tokensInput is 0. Derived. */
    cacheHitRatio: number | null;
    /** Session regeneration: completed flips (rollbacks included). */
    regenCount: number;
    /** Stats of the last completed regeneration (kind, stage timings, sizes). */
    lastRegenStats: Record<string, unknown> | null;
    deletedAt: number | null;
    createdAt: number;
    updatedAt: number;
}

/** Fields for atomic upsert — increments are additive, absolutes are set. */
export interface SessionMetricSummaryUpsert {
    snapshotSizeBytes?: number;
    rawSizeBytes?: number;
    dehydrationCountIncrement?: number;
    hydrationCountIncrement?: number;
    lossyHandoffCountIncrement?: number;
    lastDehydratedAt?: boolean;
    lastHydratedAt?: boolean;
    lastCheckpointAt?: boolean;
    tokensInputIncrement?: number;
    tokensOutputIncrement?: number;
    tokensCacheReadIncrement?: number;
    tokensCacheWriteIncrement?: number;
}

/** Per-session event-log aggregate (footprint events axis). */
export interface SessionEventStats {
    eventCount: number;
    dataBytes: number;
    maxSeq: number;
}

/** Per-session compaction counters derived from persisted SDK events. */
export interface SessionCompactionStats {
    starts: number;
    completes: number;
    failed: number;
    tokensRemoved: number;
    /** Epoch-ms of the newest start/complete — feeds the stuck-compaction timeout. */
    lastStartAtMs: number | null;
    lastCompleteAtMs: number | null;
}

/** Fleet-wide aggregate stats. */
export interface FleetStats {
    windowStart: number | null;
    earliestSessionCreatedAt: number | null;
    byAgent: Array<{
        agentId: string | null;
        model: string | null;
        sessionCount: number;
        turnCount: number;
        totalSnapshotSizeBytes: number;
        totalDehydrationCount: number;
        totalHydrationCount: number;
        totalLossyHandoffCount: number;
        totalTokensInput: number;
        totalTokensOutput: number;
        totalTokensCacheRead: number;
        totalTokensCacheWrite: number;
        /** Derived: cache_read / input. Null when input is 0. */
        cacheHitRatio: number | null;
    }>;
    totals: {
        sessionCount: number;
        totalSnapshotSizeBytes: number;
        totalRawSizeBytes: number;
        totalTokensInput: number;
        totalTokensOutput: number;
        totalTokensCacheRead: number;
        totalTokensCacheWrite: number;
        cacheHitRatio: number | null;
    };
}

export type UserStatsOwnerKind = "user" | "system" | "unowned";

export interface UserStatsModelBucket {
    model: string | null;
    sessionIds: string[];
    sessionCount: number;
    turnCount: number;
    totalSnapshotSizeBytes: number;
    totalOrchestrationHistorySizeBytes: number;
    totalDehydrationCount: number;
    totalHydrationCount: number;
    totalLossyHandoffCount: number;
    totalTokensInput: number;
    totalTokensOutput: number;
    totalTokensCacheRead: number;
    totalTokensCacheWrite: number;
    cacheHitRatio: number | null;
}

export interface UserStatsBucket {
    ownerKind: UserStatsOwnerKind;
    owner: SessionOwnerInfo | null;
    sessionIds: string[];
    sessionCount: number;
    totalSnapshotSizeBytes: number;
    totalOrchestrationHistorySizeBytes: number;
    totalTokensInput: number;
    totalTokensOutput: number;
    totalTokensCacheRead: number;
    totalTokensCacheWrite: number;
    cacheHitRatio: number | null;
    byModel: UserStatsModelBucket[];
}

export interface UserStats {
    windowStart: number | null;
    earliestSessionCreatedAt: number | null;
    users: UserStatsBucket[];
    totals: {
        sessionCount: number;
        totalSnapshotSizeBytes: number;
        totalOrchestrationHistorySizeBytes: number;
        totalTokensInput: number;
        totalTokensOutput: number;
        totalTokensCacheRead: number;
        totalTokensCacheWrite: number;
        cacheHitRatio: number | null;
    };
}

/**
 * Public user profile shape exposed through the management surface and
 * consumed by the Admin Console UI.
 *
 * `profileSettings` is an opaque application-owned JSON document (the
 * Admin Console + future client-state migrations decide its schema).
 *
 * `githubCopilotKeySet` is a presence flag; the raw key text is only
 * available through the worker-side resolver in `SessionCatalog`
 * to prevent accidental leakage through this management-facing type.
 */
export interface UserProfile {
    userId: number;
    provider: string;
    subject: string;
    email: string | null;
    displayName: string | null;
    profileSettings: Record<string, unknown>;
    githubCopilotKeySet: boolean;
    createdAt: Date | null;
    updatedAt: Date | null;
}

export interface UserPrincipal {
    provider: string;
    subject: string;
    email?: string | null;
    displayName?: string | null;
}

/**
 * The authorization role last OBSERVED for a principal, and when it was last
 * confirmed.
 *
 * `role` is a point-in-time observation, not a fact: the authority is the
 * identity provider, and this is the most recent thing it told the portal.
 * `seenAt` is therefore load-bearing — a reader that grants privilege on this
 * value must decide how stale an observation it will still believe.
 *
 * `null` role means "no privilege", and covers three distinct situations that
 * callers must not try to distinguish: never seen, seen with no role, and
 * seen with a role outside the known vocabulary.
 */
export type UserRoleValue = "admin" | "user" | "anonymous";

export interface UserRoleInfo {
    role: UserRoleValue | null;
    seenAt: Date | null;
}

/** Narrow unknown role text to the stored vocabulary. Anything else is no privilege. */
export function normalizeUserRole(value: unknown): UserRoleValue | null {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    return text === "admin" || text === "user" || text === "anonymous" ? text : null;
}

/**
 * The first-class "system" user. Platform-managed sessions carry
 * `owner: null` in the catalog; for credential resolution they act as this
 * principal, so an admin-stored GitHub Copilot key on the system user (Admin
 * Console → "Store as System key") is picked up by ownerless system sessions
 * through the exact same per-user key path as everyone else. The user row is
 * created lazily on first key set (`cms_set_user_github_copilot_key`
 * upserts via `cms_register_user`).
 */
export const SYSTEM_USER_PRINCIPAL: UserPrincipal = {
    provider: "system",
    subject: "system",
    email: null,
    displayName: "System",
};

/**
 * Resolve the owner a spawned sub-agent should inherit, by walking up the
 * session lineage from `startSessionId` (normally the spawning parent):
 *
 * - The nearest ancestor with an owner wins — a user-owned parent's children
 *   stay attributed to that user.
 * - A SYSTEM ancestor (ownerless by design) maps to the concrete SYSTEM user
 *   principal. The child is then a normal, deletable session whose owner is
 *   the System user — so it resolves the admin-stored System GitHub Copilot
 *   key through the ordinary per-owner credential path, WITHOUT being marked
 *   `is_system` itself (which would make it undeletable/unmanageable).
 * - A lineage that ends at a real root (a row with no parent id) with no
 *   owner and no system ancestor, or an exhausted depth, yields null: the
 *   child is created ownerless, as before.
 * - A row that names a parent is never a root: a read that throws refuses
 *   (IDENTITY_PARENT_UNAVAILABLE, retryable when transient) and a row that is
 *   not there refuses (PARENT_DELETED). There is never a default.
 *
 * Pure lineage logic — callers supply the row lookup so worker activities and
 * unit tests share one implementation.
 */
export async function resolveEffectiveSpawnOwner(
    getSession: (sessionId: string) => Promise<{
        owner?: SessionOwnerInfo | null;
        isSystem?: boolean;
        parentSessionId?: string | null;
    } | null | undefined>,
    startSessionId: string | null | undefined,
    maxDepth = 8,
): Promise<UserPrincipal | null> {
    let cursor: string | null | undefined = startSessionId;
    let child: string | null = null;
    for (let depth = 0; depth < maxDepth && cursor; depth++) {
        let row: Awaited<ReturnType<typeof getSession>>;
        try {
            row = await getSession(cursor);
        } catch (error) {
            if (error instanceof IdentitySessionError) throw error;
            throw identityParentUnavailable(child, cursor, isTransientCmsError(error));
        }
        // Every id on the walk is a parent of the session before it: one that is not there is never a root.
        if (!row) throw identityParentMissing(child, cursor);
        const owner = row.owner;
        if (owner?.provider && owner?.subject) {
            return {
                provider: owner.provider,
                subject: owner.subject,
                email: owner.email ?? null,
                displayName: owner.displayName ?? null,
            };
        }
        if (row.isSystem) return { ...SYSTEM_USER_PRINCIPAL };
        child = cursor;
        cursor = row.parentSessionId ?? null;
    }
    return null;
}

/** Aggregate of a session and all its descendants. */
export interface SessionTreeStats {
    rootSessionId: string;
    self: SessionMetricSummary;
    tree: {
        sessionCount: number;
        totalTokensInput: number;
        totalTokensOutput: number;
        totalTokensCacheRead: number;
        totalTokensCacheWrite: number;
        /** Derived: cache_read / input across the tree. Null when input is 0. */
        cacheHitRatio: number | null;
        totalDehydrationCount: number;
        totalHydrationCount: number;
        totalLossyHandoffCount: number;
        totalSnapshotSizeBytes: number;
        totalRawSizeBytes: number;
    };
    /** Per-model breakdown across the tree, sorted by total input tokens. */
    byModel: Array<{
        model: string;
        sessionCount: number;
        turnCount: number;
        totalTokensInput: number;
        totalTokensOutput: number;
        totalTokensCacheRead: number;
        totalTokensCacheWrite: number;
        totalSnapshotSizeBytes: number;
        /** Derived per model. Null when input is 0. */
        cacheHitRatio: number | null;
    }>;
}

/**
 * Compute prompt-cache hit ratio with the inclusive token convention.
 * Returns a value in [0, 1] or null when tokensInput is 0 / negative / missing.
 * Defined once so per-session, tree, and fleet surfaces report identical values.
 */
export function computeCacheHitRatio(
    tokensInput: number | null | undefined,
    tokensCacheRead: number | null | undefined,
): number | null {
    const input = Number(tokensInput);
    const read = Number(tokensCacheRead);
    if (!Number.isFinite(input) || input <= 0) return null;
    if (!Number.isFinite(read) || read <= 0) return 0;
    const ratio = read / input;
    return Math.max(0, Math.min(1, ratio));
}

/** Discriminator: 'static' = SDK skill.invoked, 'learned' = read_facts on skills/. */
export type SkillKind = "static" | "learned";

/** One row of skill-usage aggregation for a single session. */
export interface SkillUsageRow {
    kind: SkillKind;
    /** Static: skill name. Learned: requested key or keyPattern (e.g. "skills/foo/%"). */
    name: string;
    pluginName: string | null;     // static skills only
    pluginVersion: string | null;  // static skills only
    invocations: number;
    firstUsedAt: Date;
    lastUsedAt: Date;
}

/** Skill usage rolled up across the spawn tree rooted at a session. */
export interface SessionTreeSkillUsage {
    rootSessionId: string;
    perSession: Array<{
        sessionId: string;
        agentId: string | null;
        skills: SkillUsageRow[];
    }>;
    rolledUp: SkillUsageRow[];
    totalInvocations: number;
}

/** One row of skill-usage aggregation across the fleet, by agent. */
export interface FleetSkillUsageRow extends SkillUsageRow {
    agentId: string | null;
    sessionCount: number;
}

/** Fleet-wide skill usage. */
export interface FleetSkillUsage {
    windowStart: number | null;
    rows: FleetSkillUsageRow[];
}

export type RetrievalSurface = "facts" | "skills" | "graph";
export type RetrievalOperation =
    | "facts_search"
    | "facts_similar"
    | "search_skills"
    | "graph_search_nodes"
    | "graph_search_edges"
    | "graph_neighbourhood";

export interface RetrievalUsageRow {
    surface: RetrievalSurface;
    operation: RetrievalOperation;
    namespace: string | null;
    calls: number;
    totalResults: number;
    avgResults: number;
    totalDurationMs: number | null;
    avgDurationMs: number | null;
    firstUsedAt: Date;
    lastUsedAt: Date;
}

export interface SessionTreeRetrievalUsage {
    rootSessionId: string;
    perSession: Array<{
        sessionId: string;
        agentId: string | null;
        rows: RetrievalUsageRow[];
    }>;
    rolledUp: RetrievalUsageRow[];
    totalCalls: number;
}

export interface FleetRetrievalUsageRow extends RetrievalUsageRow {
    agentId: string | null;
    sessionCount: number;
}

export interface FleetRetrievalUsage {
    windowStart: number | null;
    rows: FleetRetrievalUsageRow[];
}

export type GraphNodeUsageKind = "searched" | "loaded";

export interface GraphNodeUsageRow {
    nodeKey: string;
    namespace: string | null;
    operation: RetrievalOperation;
    kind: GraphNodeUsageKind;
    count: number;
    firstSeenAt: Date;
    lastSeenAt: Date;
}

export interface FleetGraphNodeUsageRow extends GraphNodeUsageRow {
    agentId: string | null;
    sessionCount: number;
}

export interface FleetGraphNodeUsage {
    windowStart: number | null;
    rows: FleetGraphNodeUsageRow[];
}

export interface GraphEdgeSearchUsageRow {
    predicateKey: string | null;
    fromKey: string | null;
    toKey: string | null;
    namespace: string | null;
    calls: number;
    totalResults: number;
    firstSearchedAt: Date;
    lastSearchedAt: Date;
}

// ─── Provider Interface ──────────────────────────────────────────

/**
 * SessionCatalog — abstraction over the CMS backing store.
 *
 * Initial implementation: PostgreSQL.
 * Future: CosmosDB, etc.
 */
// ─── Agent packages (migration 0038) ─────────────────────────────

export type AgentPackageScope = "shared" | "user";

/**
 * WHICH copy of a package name an operation means.
 *
 * Package identity is `(scope, owner, name)` (migration 0043), so a bare name
 * is ambiguous the moment a user takes a personal copy of a shared package.
 *
 * `null` / omitted is not "any" — it is **resolve**: the actor's own copy if
 * they have one, otherwise the shared copy. That is the same rule agent
 * binding uses, so "show me X", "edit X" and "run X" always mean the same
 * package.
 *
 * A selector says which copy is MEANT. It never says which copy may be SEEN —
 * visibility is re-applied against the resolved row, so naming someone else's
 * owner triple cannot be used to read their private package.
 */
export interface AgentPackageSelector {
    scope?: AgentPackageScope | null;
    owner?: AgentPrincipal | null;
}

/** Flatten a selector into the three positional proc arguments. */
function selectorArgs(selector?: AgentPackageSelector | null): [string | null, string | null, string | null] {
    return [
        selector?.scope ?? null,
        selector?.owner?.provider ?? null,
        selector?.owner?.subject ?? null,
    ];
}

/** Principal pair — the same identity primitive session procs use. */
export interface AgentPrincipal {
    provider: string;
    subject: string;
    /** Populated on READ via the users join (migration 0041); optional on write. */
    email?: string | null;
    /** Populated on READ via the users join (migration 0041); optional on write. */
    displayName?: string | null;
}

export interface AgentSourceRow {
    sourceId: string;
    kind: "github" | "ado" | "url" | "upload";
    scope: AgentPackageScope;
    repoUrl: string | null;
    ref: string | null;
    path: string | null;
    url: string | null;
    authTokenSet: boolean;
    autoSync: boolean;
    lastSyncAt: Date | null;
    lastSyncStatus: string | null;
    lastSyncError: string | null;
    lastCommitSha: string | null;
    owner: AgentPrincipal | null;
    createdBy: string | null;
    createdAt: Date;
}

export interface AgentPackageVersionRow {
    versionId: string;
    semver: string;
    sha256: string;
    sizeBytes: number;
    artifactFilename: string;
    commitSha: string | null;
    manifest: Record<string, unknown>;
    createdAt: Date;
    createdBy: string | null;
}

export interface AgentPackageSummary {
    packageId: string;
    sourceId: string | null;
    name: string;
    scope: AgentPackageScope;
    owner: AgentPrincipal | null;
    enabled: boolean;
    createdBy: string | null;
    createdAt: Date;
    /**
     * This SHARED package is currently overridden for the viewer by their own
     * enabled copy of the same name. The distinction between "you have two
     * packages" and "you have one package with a fallback" is worth showing.
     */
    shadowed: boolean;
    /**
     * The viewer may change this package's contents and rollout: admin,
     * owner, or a granted editor. Scope changes, delete and the editor list
     * stay with the owner/admin — see `owner` for that.
     */
    canEdit: boolean;
    /** Active version join; null only for a package with no versions (shouldn't happen). */
    active: AgentPackageVersionRow | null;
    /**
     * People who worked on the package: its granted editors and the recorded
     * publisher of each version. The portal's package Find searches these
     * without another request. Any viewer of a package can already see the
     * same names on its detail (editors, version history).
     */
    contributors?: AgentPackageContributor[];
}

export interface AgentPackageContributor {
    role: "editor" | "publisher";
    displayName: string | null;
    email: string | null;
}

export interface AgentPackageEditorInfo {
    provider: string;
    subject: string;
    email: string | null;
    displayName: string | null;
    grantedAt: Date;
    grantedByDisplay: string | null;
}

export interface AgentPackageDetail extends Omit<AgentPackageSummary, "active"> {
    activeVersionId: string | null;
    /** Full version history, newest first. */
    versions: AgentPackageVersionRow[];
    /** Granted editors. Always empty for a user-scope copy. */
    editors: AgentPackageEditorInfo[];
}

export interface AgentPackageInstallEntry {
    /**
     * Stable per-row identity. With per-user namespaces two packages can share
     * a `name`, so the installer keys its cache directories off this rather
     * than off the name — otherwise Alice's `triager` and Bob's `triager`
     * would fight over the same directory.
     */
    packageId: string;
    name: string;
    scope: AgentPackageScope;
    owner: AgentPrincipal | null;
    semver: string;
    sha256: string;
    sizeBytes: number;
    artifactFilename: string;
    manifest: Record<string, unknown>;
}

export interface AgentWorkerStateRow {
    workerNodeId: string;
    epoch: number;
    installed: Record<string, unknown>;
    updatedAt: Date;
}

export interface PublishAgentPackageInput {
    name: string;
    scope: AgentPackageScope;
    owner: AgentPrincipal | null;
    sourceId: string | null;
    semver: string;
    sha256: string;
    sizeBytes: number;
    artifactFilename: string;
    commitSha: string | null;
    manifest: Record<string, unknown>;
    createdBy: string | null;
    isAdmin: boolean;
}

export interface PublishAgentPackageResult {
    status: "published" | "noop";
    packageId: string;
    versionId: string;
}

// ─── Worker registry (migration 0040) ────────────────────────────

export type WorkerPhase = "starting" | "ready" | "draining";

export interface WorkerRow {
    workerNodeId: string;
    pool: string;
    phase: WorkerPhase;
    owner: AgentPrincipal | null;
    registeredAt: Date;
    updatedAt: Date;
    info: Record<string, unknown>;
    health: Record<string, unknown>;
    state: Record<string, unknown>;
}

export interface WorkerHeartbeatInput {
    workerNodeId: string;
    pool?: string | null;
    phase?: WorkerPhase;
    owner?: AgentPrincipal | null;
    info?: Record<string, unknown>;
    health?: Record<string, unknown>;
    state?: Record<string, unknown>;
}

/** Effective (merged) directive returned to a worker by the heartbeat. */
export interface EffectiveDirective {
    domain: string;
    /** SUM of contributing rows' epochs — changes on any contributing bump. */
    epoch: number;
    actuation: "worker" | "external";
    desired: Record<string, unknown>;
}

export interface FleetDirectiveRow {
    domain: string;
    pool: string;
    workerNodeId: string;
    epoch: number;
    actuation: "worker" | "external";
    desired: Record<string, unknown>;
    updatedAt: Date;
    updatedBy: string | null;
}

// ─── System Workflow control row, cleanup health & worker fleet (migration 0119) ──

/** Key inside workers.info.capabilities listing each Worker's non-null ToolsSandbox provider ids. */
export const WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY = "toolsSandboxProviders" as const;

const LIVE_WORKER_DEFAULT_WINDOW_MS = 90_000;

/** Time limit of a write that settles a checkout lock. Whoever waits for its write must not wait for a blocked one. */
const LEASE_WRITE_LIMIT_MS = 5_000;

/** The last sweep of each sandbox provider, in the table of the extensions. A provider's own entries have another name: `tools-sandbox:<id>`. */
const SANDBOX_SWEEPS = "pilotswarm:sandbox-sweeps";

const DEADLOCK_RETRY_DELAYS_MS = [50, 200, 1_000];
/** Two transactions waited for each other, and PostgreSQL ended this one (40P01). Nothing of it was saved, so it runs again. */
async function againAfterDeadlock<T>(run: () => Promise<T>, saved: () => boolean = () => false): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await run();
        } catch (error: any) {
            if (error?.code !== "40P01" || saved() || attempt >= DEADLOCK_RETRY_DELAYS_MS.length) throw error;
            await new Promise((resolve) => setTimeout(resolve, DEADLOCK_RETRY_DELAYS_MS[attempt]));
        }
    }
}

/** A sandbox has one row for the release of its folders. The release of other folders can have used it before. */
const QUEUE_WORKSPACE_RELEASE_AGAIN = `status = 'pending', workspace_ref = EXCLUDED.workspace_ref, release_payload = EXCLUDED.release_payload,
                            next_attempt_at = now(), lease_owner = NULL, lease_expires_at = NULL, completed_at = NULL, updated_at = now()`;

/** jsonb refuses these, and the output of a tool can have them. */
const NOT_FOR_JSONB = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** A script runs at most one hour. After this time, its call and its tool calls were left behind. */
const SCRIPT_LEFTOVER_AFTER = "interval '70 minutes'";
/** Who runs a script ends its calls within seconds after the order, or waits as `sharesServer` says. After this time, that Worker is gone. */
const SCRIPT_ORDER_UNHEARD_AFTER = "interval '1 minute'";
/** A request of the portal waits at most 85 seconds for its call (tools-sandbox-control.ts). After this time, nobody waits for it. */
const CONTROL_LEFTOVER_AFTER = "interval '3 minutes'";
/** So long the clean-up asks a sandbox that gives no answer about a command whose end was ordered. */
const ORDERED_LONG_AGO = "interval '10 minutes'";
/** The longest file operation from its lock, or from its last look at it, to its end: the wait for its turn, its run, and the time to end it. */
const LONGEST_FILE_WRITE_MS = SANDBOX_FILE_CALL_LIMITS.queueWaitMs + SANDBOX_FILE_CALL_LIMITS.timeoutMs + 5_000;
/**
 * `lease`: a row of checkout_writer_leases. A lock has a call row, or it belongs to a write outside every pod (a save of the portal, an
 * artifact of a Worker). Such a lock is good for this time from the moment it was given or last asked for. One that is over never
 * comes back: who needs longer starts again.
 */
const outsideWriterLives = (lease: string, s: string): string => `(NOT EXISTS (SELECT 1 FROM ${s}.managed_tool_calls m WHERE m.sandbox_id = ${lease}.sandbox_id AND m.lifetime_id = ${lease}.lifetime_id AND m.role = ${lease}.role AND m.call_id = ${lease}.call_id)
    AND ${lease}.updated_at >= clock_timestamp() - make_interval(secs => ${LONGEST_FILE_WRITE_MS / 1000}))`;

/** `lease`: a lock of a write outside every pod whose time is over. Nobody writes under it, so it stops nobody. */
const outsideWriterIsGone = (lease: string, s: string): string => `(NOT ${outsideWriterLives(lease, s)}
    AND NOT EXISTS (SELECT 1 FROM ${s}.managed_tool_calls m WHERE m.sandbox_id = ${lease}.sandbox_id AND m.lifetime_id = ${lease}.lifetime_id AND m.role = ${lease}.role AND m.call_id = ${lease}.call_id))`;

/** Closed without a proof of its end (`closedWithoutProof` of the journal): its result can still come, once. */
const closedWithoutProof = (call: string): string => `(${call}.status IN ('failed', 'cancelled') AND ${call}.job_tree_state <> 'exited' AND ${call}.outcome->>'end' = 'noResult')`;

/**
 * `call`: a row of managed_tool_calls. It keeps its checkouts locked while something of it can still write, however it ended.
 * Only a write does. The same rule as `isLiveMemberWriteCall` of the journal.
 */
const keepsLock = (call: string): string => `(${call}.execution_class = 'write' AND (${call}.status = 'pending' OR ${call}.job_tree_state <> 'exited'))`;
/**
 * Something of the call runs in its pod and somebody wants it, so the idle stop leaves the pod alone. Also a read that has no
 * result yet. Not a call whose end was ordered, and not an `unknown` tree: the end of the pod is the proof that both wait for.
 */
const stillRuns = (call: string): string => `(${call}.cancel_requested_at IS NULL
    AND (${call}.status = 'pending' OR (${call}.execution_class = 'write' AND ${call}.job_tree_state = 'running')))`;

/**
 * Nobody waits for the result of this pending call: its end was ordered, and no turn of its session runs. Without a mark the state
 * of the session proves nothing, because "running" is written as best effort. With one, "running" without a turn proves nothing
 * either: a late message writes it into the row of an ended session too. A Workflow has no turns: while it runs, the Worker of the
 * script ends the call. The portal (`control`) waits only as long as its request, also when its process died without a mark.
 */
const nobodyWaits = (call: string, s: string, now: string): string => `(CASE WHEN ${call}.role = 'control'
    THEN ${call}.cancel_requested_at IS NOT NULL OR ${call}.created_at <= ${now} - ${CONTROL_LEFTOVER_AFTER}
    ELSE ${call}.cancel_requested_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM ${s}.sessions t WHERE t.session_id = ${call}.session_id AND (t.state IN ('idle', 'waiting', 'input_required', 'error')
                OR (t.active_turn_index IS NULL AND NOT (t.session_kind = 'workflow' AND t.state = 'running')))) END)`;

/**
 * The end of a turn is an order, a cut is not. The write that ends a turn for good orders the end of the open commands of the session
 * in the same statement, so none is left that nobody waits for. After a Stop also of those that its turn left in the background.
 * `over`, `stopped` and `waiting` are conditions; the other values are parameters. `waiting`: which of the calls that still wait.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Crash, LateEnd
const orderEndOfCommands = (s: string, { from = "", session = "$1", over = "TRUE", stopped = "FALSE", turnId = "NULL", waiting = "TRUE" }): string =>
    `UPDATE ${s}.managed_tool_calls c SET cancel_requested_at = now(), updated_at = now() ${from}
      WHERE c.session_id = ${session} AND c.role = 'agent' AND c.turn_id IS NOT NULL AND c.cancel_requested_at IS NULL
        AND ((c.status = 'pending' AND (${over}) AND ${waiting}) OR (c.status <> 'pending' AND c.job_tree_state <> 'exited' AND c.turn_id = ${turnId} AND (${stopped})))`;

/**
 * This write can come late, when a newer turn already has commands of its own. So it takes those of its turn, and of turns with a lower
 * number (`epoch.turn`, the start of a call id). After an attempt that threw, the next turn has the same number and another name.
 */
const notOfNewerTurn = (name: string, number: string): string => `(c.turn_id = ${name} OR CASE WHEN c.call_id LIKE 't:%'
    THEN string_to_array(split_part(c.call_id, ':', 2), '.')::int[] < string_to_array(${number}::text, '.')::int[] ELSE TRUE END)`;

/**
 * `alias`: a row of sessions that is no Workflow. The start of a turn is written for sure, and "running" only if the database takes it
 * at once. So an ended session that works again, for example by its schedule, can still say "completed" while its turn runs.
 */
const saysEnded = (alias: string): string => `(${alias}.state IN ('completed', 'cancelled', 'failed') AND ${alias}.active_turn_index IS NULL)`;

/** A run of the Workflow `sess`. */
const hasRun = (s: string, which: string): string => `EXISTS (SELECT 1 FROM ${s}.workflow_runs run WHERE run.workflow_session_id = sess.session_id AND ${which})`;
const ACTIVE_RUN = "run.status IN ('admitted', 'running', 'paused')";

/**
 * Fixed allowlist of sanitized error codes for ToolsSandbox cleanup health
 * reads, pass summaries, and system-workflow notices. Any code outside this
 * list maps to `"OTHER"` so raw ids or actor names never leave the queue.
 */
export const TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES = Object.freeze([
    ...TOOLS_SANDBOX_SERVICE_ERROR_CODES,
    "WAITING_FOR_COMPUTE_CLEANUP",
    "RELEASE_TIMEOUT",
    "OPERATION_TIMEOUT",
    "LIST_PROFILES_TIMEOUT",
    "ABORTED",
    "CLEANUP_FAILED",
    "SYSTEM_WORKFLOW_LOCKED",
    "SANDBOX_MANAGER_ONLY",
    "SESSION_NOT_LIVE",
    "STALE_MANAGER_LIFETIME",
    "VERSION_AHEAD",
    "DIGEST_MISMATCH",
    "CONTROLLER_LOST",
    "OTHER",
] as const);

export type ToolsSandboxCleanupSanitizedErrorCode =
    (typeof TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES)[number];

const TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
);

export function sanitizeToolsSandboxCleanupErrorCode(code: unknown): ToolsSandboxCleanupSanitizedErrorCode {
    if (typeof code === "string" && TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODE_SET.has(code)) {
        return code as ToolsSandboxCleanupSanitizedErrorCode;
    }
    return "OTHER";
}

export type SystemWorkflowHoldKind = "stop" | "cancel";

export interface SystemWorkflowHold {
    kind: SystemWorkflowHoldKind;
    runId: string;
    lifetimeId: string;
    at: Date;
}

export interface ToolsSandboxCleanupPassSummary {
    at: string;
    observed: number;
    stopped: number;
    claimed: number;
    completed: number;
    failed: number;
    waiting: number;
    deferred: number;
    workerHasProvider: boolean;
    openOver5m: number;
    oldestOpenSeconds: number | null;
}

export interface SystemWorkflowControlRow {
    ref: string;
    minVersion: string;
    minVersionSha256: string;
    hold: SystemWorkflowHold | null;
    lastPass: ToolsSandboxCleanupPassSummary | null;
    passCount: number;
    providerlessPassCount: number;
    runGeneration: number;
    /** When the providers last looked for lost compute, and how many of them failed. */
    lastSweep: { at: Date; failed: number } | null;
}

export interface SystemWorkflowControlSeed {
    minVersion: string;
    minVersionSha256: string;
}

export interface SystemWorkflowPassFence {
    runId: string;
    workflowSessionId: string;
    nodeExecutionId: string;
    nodeId: string;
    managerSessionId: string;
    managerLifetimeId: string;
}

export type SystemWorkflowFenceFailureReason =
    | "control_missing"
    | "stale_manager_lifetime"
    | "run_not_current"
    | "run_paused"
    | "run_stopping"
    | "run_ended"
    | "visit_not_pending";

export type SystemWorkflowFloorOutcome =
    | "raised"
    | "unchanged"
    | "below_floor"
    | "digest_mismatch"
    | "fenced";

export type RaiseSystemWorkflowFloorResult =
    | {
        row: SystemWorkflowControlRow;
        outcome: "raised" | "unchanged" | "below_floor" | "digest_mismatch";
        raised: boolean;
        previousVersion: string | null;
    }
    | {
        row: SystemWorkflowControlRow | null;
        outcome: "fenced";
        raised: false;
        previousVersion: string | null;
        fenceReason: SystemWorkflowFenceFailureReason;
    };

export interface WriteSystemWorkflowLastPassFencedResult {
    row: SystemWorkflowControlRow | null;
    applied: boolean;
    fenceReason?: SystemWorkflowFenceFailureReason;
}

export interface ToolsSandboxCleanupErrorCodeCount {
    code: ToolsSandboxCleanupSanitizedErrorCode;
    count: number;
}

export interface ToolsSandboxCleanupHealth {
    pending: number;
    inProgress: number;
    failing: number;
    oldestOpenSeconds: number | null;
    openOver5m: number;
    topErrorCodes: ToolsSandboxCleanupErrorCodeCount[];
}

export interface ToolsSandboxWorkerFleetStatus {
    liveWorkerCount: number;
    workersWithProvidersCount: number;
    providerlessWorkerCount: number;
    distinctProviderSetCount: number;
    fleetNonUniform: boolean;
}

export type PgQueryRunner = Pick<import("pg").Pool, "query"> | Pick<import("pg").PoolClient, "query">;

// ─── ToolsSandbox lifetime, bindings, leases & cleanup (migration 0115) ──────

export const TOOLS_SANDBOX_DEPLOYMENT_DEFAULT_OWNER_ID = "__deployment__" as const;

export type ToolsSandboxMembershipState = "active" | "detaching" | "detached" | "revoked";
export type ToolsSandboxRevocationReason = "deleted" | "detached" | "retired";
export type ToolsSandboxCheckoutLeaseState = "active" | "job_running";
export type ToolsSandboxCheckoutReleaseProof =
    | "call_exited"
    | "job_tree_exited"
    | "member_detached"
    | "resource_released"
    | "portal_write_finished";

/** The folder choice in a session's creation config. */
export function savedFolders(creation: Record<string, unknown> | null | undefined): Record<string, unknown> {
    return Object.fromEntries(["workspace", "workspaceDefaults"].flatMap((key) =>
        (creation && Object.hasOwn(creation, key) ? [[key, creation[key]]] : [])));
}

function generateToolsSandboxReservationKey(): string {
    return `resv-${randomBytes(24).toString("hex")}`;
}

/**
 * Non-throwing owner-id key for the default lookup on create paths.
 * Returns null when the owner is absent, is the shared system principal or cannot hold a
 * managed sandbox. No default applies then: the session stays on the Worker.
 */
export function tryCanonicalToolsSandboxOwnerId(owner: Pick<SessionOwnerInfo, "provider" | "subject"> | null | undefined): string | null {
    if (!owner || typeof owner.provider !== "string" || typeof owner.subject !== "string" || !owner.provider || !owner.subject) return null;
    const provider = owner.provider;
    const subject = owner.subject;
    if (!isValidToolsSandboxIdentifier(provider) || provider.includes(":")) return null;
    if (!isValidToolsSandboxOwnerSubject(subject)) return null;
    if (provider === SYSTEM_USER_PRINCIPAL.provider && subject === SYSTEM_USER_PRINCIPAL.subject) return null;
    return `${provider}:${subject}`;
}

/** Canonical stable owner key derived from authenticated (provider, subject). Validates raw subject and refuses ':' in provider. */
export function canonicalToolsSandboxOwnerId(owner: Pick<SessionOwnerInfo, "provider" | "subject"> | null | undefined): string {
    if (!owner?.provider || !owner?.subject) return "system";
    const provider = owner.provider;
    const subject = owner.subject;
    if (!isValidToolsSandboxIdentifier(provider) || provider.includes(":")) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Owner provider is invalid or contains ':'.",
        });
    }
    if (!isValidToolsSandboxOwnerSubject(subject)) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Owner subject is not a valid ToolsSandbox owner subject.",
        });
    }
    return `${provider}:${subject}`;
}

export interface ResolvedToolsSandboxProfileRef {
    providerId: string;
    profileId: string;
    profileRevision: string;
    profileSnapshot?: ToolsSandboxProfileSnapshot | null;
}

/** A Dedicated default sandbox, prepared outside the creation transaction. */
export interface PreparedToolsSandboxDefault {
    profile: ResolvedToolsSandboxProfileRef;
    /** A Windows session's folders, saved in its creation config. */
    workspaceDefaults?: WorkspaceDefaultsRecord | null;
}

/** createSession rolled back: the default in effect is this Dedicated profile, and the caller did not prepare it. */
export class ToolsSandboxDefaultNotPrepared extends Error {
    constructor(readonly profileId: string) {
        super(`The default ToolsSandbox profile "${profileId}" was not prepared.`);
    }
}

/** A call that a stop of the sandbox ends, or whose command it ends. */
export interface ToolsSandboxEndedCall {
    readonly callId: string;
    readonly sessionId: string;
    readonly toolName: string;
    /** What the agent wrote about the command. */
    readonly description?: string;
}

/** Somebody besides the owner can write in session $1. Visibility and shares stand at the root of its tree. */
const otherWriterExists = (s: string): string => `EXISTS (
    SELECT 1 FROM ${s}.sessions r
     WHERE r.session_id = ${s}.cms_resolve_root_session($1)
       AND (r.visibility = 'shared_write'
            OR EXISTS (SELECT 1 FROM ${s}.session_shares w WHERE w.session_id = r.session_id AND w.access = 'write')))`;

function toEndedCall(call: any): ToolsSandboxEndedCall {
    const description = descriptionOfCommand(call);
    return { callId: call.callId, sessionId: call.sessionId, toolName: call.toolName, ...(description === undefined ? {} : { description }) };
}

export interface ToolsSandboxRow {
    sandboxId: string;
    ownerId: string;
    ownerProvider: string | null;
    ownerSubject: string | null;
    ownerDisplayName?: string | null;
    lifetime: ToolsSandboxMode;
    name: string | null;
    providerId: string;
    profileId: string;
    profileRevision: string;
    profileSnapshot?: ToolsSandboxProfileSnapshot | null;
    workspaceRef: string | null;
    workspaceRevision: string | null;
    workspaceSpec: Record<string, unknown> | null;
    /** The folders that the pod of now has, as its start wrote them down. Null without a pod. */
    podWorkspace?: ToolsSandboxWorkspace | null;
    /** Random opaque reservation key minted in the reservation tx; never log or expose in receipts. */
    reservationKey: string | null;
    computeState: ToolsSandboxComputeState;
    allocationId: string | null;
    version: number;
    lastActivityAt?: Date | null;
    lastStoppedAt?: Date | null;
    filesPreserved?: boolean;
    /** Its session is over, so the sandbox never starts again. */
    overAt?: Date | null;
    retiredAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
    boundSessionCount?: number;
    pendingCleanupCount?: number;
}

export interface SessionSandboxBindingRow {
    sessionId: string;
    lifetimeId: string;
    kind: ToolsSandboxSelection["kind"];
    sandboxId: string | null;
    effectiveGrants: Record<string, unknown>;
    workingDirectory: ToolsSandboxDirectory | null;
    membershipState: ToolsSandboxMembershipState;
    agentOwnerId: string | null;
    agentLeaseEpoch: number;
    agentStartId: string | null;
    controlOwnerId: string | null;
    controlLeaseEpoch: number;
    controlStartId: string | null;
    acquireAttempted: boolean;
    stoppedNoticePending?: boolean;
    /** Folded from tools_sandboxes join so cached-handle liveness checks cost zero extra queries. */
    sandboxComputeState?: ToolsSandboxComputeState | null;
    sandboxAllocationId?: string | null;
    revocationReason: ToolsSandboxRevocationReason | null;
    revokedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface CheckoutWriterLeaseRow {
    checkoutRef: string;
    sandboxId: string | null;
    sessionId: string;
    lifetimeId: string;
    role: ToolsSandboxMemberRole;
    holderId: string;
    callId: string;
    allocationId: string | null;
    startId: string | null;
    leaseEpoch: number;
    leaseState: ToolsSandboxCheckoutLeaseState;
    acquiredAt: Date;
    updatedAt: Date;
}

export interface ToolsSandboxBackfillCheck {
    ok: boolean;
    missingLifetimeIds: number;
    missingBindings: number;
    missingMarker?: boolean;
}

export interface ReserveSharedToolsSandboxInput {
    owner: SessionOwnerInfo;
    requestKey: string;
    inputHash: string;
    name: string;
    providerId: string;
    profileId: string;
    profileRevision: string;
    profileSnapshot?: ToolsSandboxProfileSnapshot | null;
    workspaceSpec?: Record<string, unknown> | null;
}

export interface ReserveSharedToolsSandboxResult {
    replayed: boolean;
    sandbox: ToolsSandboxRow;
    receipt: Record<string, unknown>;
}

export interface BeginToolsSandboxAcquireResult {
    kind: "null" | "managed";
    binding: ToolsSandboxBinding | null;
    member: ToolsSandboxMember;
    sandbox: ToolsSandboxRow | null;
    /** Set when minting a new allocation repinned the sandbox from an older profile revision. */
    repinnedFromRevision?: string;
}

export interface ReportToolsSandboxAllocationLostResult {
    transitioned: boolean;
    cleanupEnqueued: boolean;
    sandbox: ToolsSandboxRow;
}

export interface CmsCheckoutWriterLeaseStoreAdapter {
    reserve(req: {
        checkoutRefs: readonly string[];
        holder: {
            sandboxId: string | null;
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            holderId?: string;
            callId: string;
            allocationId?: string | null;
            startId?: string | null;
            leaseEpoch?: number | null;
        };
        allowSameMemberReuse?: boolean;
    }): Promise<{ ok: true; leases: CheckoutWriterLeaseRow[] } | { ok: false; code: "WORKSPACE_BUSY"; message?: string; conflicts: CheckoutWriterLeaseRow[] }>;
    transition(req: {
        checkoutRefs?: readonly string[];
        holder: {
            sandboxId: string | null;
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            holderId?: string | null;
            callId: string;
            allocationId?: string | null;
            startId?: string | null;
            leaseEpoch?: number | null;
        };
        leaseState: ToolsSandboxCheckoutLeaseState;
    }): Promise<{ updated: number }>;
    release(req: {
        checkoutRefs?: readonly string[];
        holder: {
            sandboxId: string | null;
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            holderId?: string | null;
            callId: string;
            allocationId?: string | null;
            startId?: string | null;
            leaseEpoch?: number | null;
        };
        proof: ToolsSandboxCheckoutReleaseProof;
    }): Promise<{ released: number }>;
    list(checkoutRefs?: readonly string[]): Promise<readonly CheckoutWriterLeaseRow[]>;
}

export interface SessionCatalog {
    getSessionCapabilities?(sessionId: string): Promise<CapabilityState>;
    saveSessionCapabilities?(sessionId: string, expectedRevision: number, state: CapabilityState): Promise<boolean>;
    /**
     * Provider budgets (migrations 0049-0051). Optional, like every other
     * late feature here, so a duck-typed test double need not implement it.
     * See provider-store.ts.
     */
    readonly providers?: ProviderStore;
    readonly features?: FeatureStore;
    readonly motds?: MotdStore;
    readonly webhooks?: WebhookStore;

    /** Per-slot canvas cache (migration 0045); optional so test doubles need not implement it. */
    upsertSessionCanvas?(sessionId: string, slot: number, name: string | null, latestRev: number, sizeBytes: number | null): Promise<void>;
    getSessionCanvases?(sessionId: string): Promise<Array<{ slot: number; name: string; latestRev: number; sizeBytes: number | null; updatedAt: string }>>;
    listSessionCanvasesFor?(sessionIds: string[]): Promise<Map<string, Array<{ slot: number; name: string; latestRev: number; sizeBytes: number | null }>>>;
    /** OF-S2-5: which of these sessions own a live Workflow Definition (migration 0088); optional like the canvas read. */
    listWorkflowDefinitionOwnersFor?(sessionIds: string[]): Promise<Set<string>>;

    /**
     * The canvas data plane (migration 0047): one UNLOGGED last-value row per
     * (session, slot), written on every tick and draw, NOTIFY on write. All
     * optional — absent on catalogs that predate the plane, and the bridge
     * degrades to the durable-event path when the probe says so.
     */
    canvasLiveAvailable?(): Promise<boolean>;
    /** Atomic next-rev mint on the 0045 cache row; seedRev floors legacy sessions. Multi-writer safe. */
    mintCanvasRev?(sessionId: string, slot: number, seedRev: number): Promise<number>;
    /**
     * A data tick. Exactly one of input.data (replace wholesale) or
     * input.patch (RFC 7386 merge into the LOCKED current row — concurrent
     * patches compose). Refused, nothing written, when the resulting payload
     * would exceed maxBytes. Returns the DB's seq and the MERGED payload —
     * the dual-write legacy event carries that merged state so old readers
     * stay whole.
     */
    upsertCanvasLiveTick?(sessionId: string, slot: number, input: { data?: Record<string, unknown>; patch?: Record<string, unknown> }, updatedBy: string, maxBytes?: number): Promise<{ seq: number; sizeBytes: number; payload: Record<string, unknown> } | { refused: true; currentSizeBytes: number | null }>;
    /** A document pointer after a draw. RESETS payload to {} — the new page starts from its own initial state. */
    upsertCanvasLiveDoc?(sessionId: string, slot: number, doc: { rev: number; sha: string }, updatedBy: string): Promise<{ seq: number } | null>;
    getCanvasLive?(sessionId: string): Promise<Array<{ slot: number; seq: number; docRev: number; docSha: string; payload: Record<string, unknown>; updatedBy: string; updatedAt: string }>>;

    /** Generic ephemeral last-value plane (migration 0073). */
    liveAvailable?(): Promise<boolean>;
    publishLive?(
        sessionId: string,
        topic: string,
        input: { patch: Record<string, unknown> } | { snapshot: Record<string, unknown> } | { signal: true },
        updatedBy: string,
        maxBytes?: number,
    ): Promise<{ seq: number; sizeBytes: number; payload: Record<string, unknown> } | { signal: true } | { refused: true; currentSizeBytes: number | null } | null>;
    getLive?(sessionId: string, topics?: string[]): Promise<Array<{ topic: string; seq: number; payload: Record<string, unknown>; updatedBy: string; updatedAt: string }>>;

    /**
     * Canvas share links (migration 0048): one live view token per
     * (session, slot), stored as a HASH. The raw token never touches the
     * database. All optional; absent on older catalogs.
     */
    getCanvasShareLinkInfo?(sessionId: string, slot: number): Promise<{ exists: boolean; createdAt?: string; createdBy?: string }>;
    /** Create-or-rotate: the previous token (if any) stops validating the moment this row lands. */
    setCanvasShareLink?(sessionId: string, slot: number, tokenHash: string, createdBy: string): Promise<void>;
    removeCanvasShareLink?(sessionId: string, slot: number): Promise<boolean>;
    /** The token door: hash lookup → which canvas this token views, or null. */
    resolveCanvasShareToken?(tokenHash: string): Promise<{ sessionId: string; slot: number } | null>;

    /**
     * The canvas KV store (migration 0064): per-key shared state for canvas
     * apps, plus the per-canvas write policy. All optional; absent on older
     * catalogs, and the doors answer "unavailable" when so. The rules live in
     * canvas-kv.ts — these are the raw rows.
     */
    getCanvasKvSettings?(sessionId: string, slot: number): Promise<{ kvAccess: "owner" | "readers" | "link"; kvManifest: unknown; latestRev: number } | null>;
    setCanvasKvAccess?(sessionId: string, slot: number, access: "owner" | "readers" | "link"): Promise<void>;
    setCanvasKvManifest?(sessionId: string, slot: number, manifest: unknown | null): Promise<void>;
    canvasKvGet?(sessionId: string, slot: number, key: string): Promise<{ key: string; value: any; rev: number; updatedAt: string } | null>;
    canvasKvList?(sessionId: string, slot: number, prefix: string | null, limit: number, afterKey: string | null): Promise<Array<{ key: string; value: any; rev: number; updatedAt: string }>>;
    canvasKvWrite?(sessionId: string, slot: number, key: string, value: unknown | null, ifMatch: number | null, limits: { maxKeys: number; maxBytes: number; maxValueBytes: number }): Promise<{ status: string; rev: number; sizeBytes: number | null }>;
    canvasKvStats?(sessionId: string, slot: number): Promise<{ keys: number; bytes: number }>;

    /** Create schema and tables if they don't exist. */
    initialize(): Promise<void>;

    // ── Worker registry (migration 0040) ─────────────────────

    /**
     * The one round-trip: upsert this worker's row (info/owner insert-only;
     * pool/phase/health/state every beat), prune hour-silent rows, and
     * return the effective directive set (fleet/pool/worker shallow-merge,
     * epoch = SUM of contributing rows).
     */
    workerHeartbeat(input: WorkerHeartbeatInput): Promise<EffectiveDirective[]>;
    listWorkers(): Promise<WorkerRow[]>;
    /** Read live Workers' ToolsSandbox provider sets from workers.info.capabilities (counts + fleetNonUniform only). */
    readToolsSandboxWorkerFleetStatus?(opts?: {
        liveWindowMs?: number;
        pool?: string;
        now?: Date;
    }): Promise<ToolsSandboxWorkerFleetStatus>;
    /**
     * Upsert-and-bump a directive row. pool/workerNodeId default '*';
     * worker-scoped rows must use pool '*' (canonical form); desired null
     * keeps the existing payload (doorbell bump). Returns the row's epoch.
     */
    fleetDirectiveBump(domain: string, opts?: {
        pool?: string | null;
        workerNodeId?: string | null;
        desired?: Record<string, unknown> | null;
        actuation?: "worker" | "external";
        updatedBy?: string | null;
    }): Promise<number>;
    getFleetDirectives(): Promise<FleetDirectiveRow[]>;

    // ── Agent packages (migration 0038) ──────────────────────

    /** Current registry epoch — workers poll this single-row read. */
    agentRegistryEpoch(): Promise<number>;
    registerAgentSource(source: {
        sourceId: string;
        kind: "github" | "ado" | "url" | "upload";
        scope: AgentPackageScope;
        repoUrl?: string | null;
        ref?: string | null;
        path?: string | null;
        url?: string | null;
        authToken?: string | null;
        autoSync?: boolean;
        owner: AgentPrincipal | null;
        createdBy?: string | null;
    }): Promise<void>;
    listAgentSources(viewer: AgentPrincipal | null, isAdmin: boolean): Promise<AgentSourceRow[]>;
    getAgentSource(sourceId: string): Promise<AgentSourceRow | null>;
    /** Internal-only raw token read for sync fetchers. Never expose via management APIs. */
    getAgentSourceToken(sourceId: string): Promise<string | null>;
    updateAgentSourceSync(sourceId: string, status: string, error: string | null, commitSha: string | null): Promise<void>;
    deleteAgentSource(sourceId: string, actor: AgentPrincipal | null, isAdmin: boolean): Promise<void>;

    /** Atomic publish — see cms_publish_agent_package. Throws AGENT_PACKAGE_* errors. */
    publishAgentPackage(input: PublishAgentPackageInput): Promise<PublishAgentPackageResult>;
    listAgentPackages(viewer: AgentPrincipal | null, isAdmin: boolean): Promise<AgentPackageSummary[]>;
    /**
     * One package. `selector` picks WHICH copy of the name (own / shared /
     * a named owner's); omitted means resolve own-then-shared, the same rule
     * agent binding follows. See {@link AgentPackageSelector}.
     */
    getAgentPackage(name: string, viewer: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<AgentPackageDetail | null>;
    /** Worker-facing install manifest: every enabled package's active version. */
    getAgentPackagesInstallManifest(): Promise<AgentPackageInstallEntry[]>;
    /**
     * Which copy of a package name this viewer gets, as a package id.
     * `requireEnabled` defaults to true: a disabled personal copy falls
     * through to shared, which is the recovery path.
     */
    resolveAgentPackageId(
        name: string,
        viewer: AgentPrincipal | null,
        selector?: AgentPackageSelector | null,
        opts?: { requireEnabled?: boolean },
    ): Promise<string | null>;
    setAgentPackageScope(name: string, scope: AgentPackageScope, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<void>;
    setAgentPackageEnabled(name: string, enabled: boolean, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<void>;
    pinAgentPackageVersion(name: string, semver: string, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<void>;
    /** Returns artifact filenames of deleted versions for post-commit artifact cleanup. */
    deleteAgentPackage(name: string, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<string[]>;
    /**
     * Editors: write access on a SHARED package for named users (publish,
     * republish into it, pin, enable/disable — never scope, delete, or the
     * editor list). Grant/revoke are owner-or-admin. Demoting the package to
     * user scope deletes every grant.
     */
    isAgentPackageEditor(packageId: string, principal: AgentPrincipal | null): Promise<boolean>;
    grantAgentPackageEditor(name: string, grantee: AgentPrincipal, actor: AgentPrincipal | null, isAdmin: boolean): Promise<void>;
    revokeAgentPackageEditor(name: string, grantee: AgentPrincipal, actor: AgentPrincipal | null, isAdmin: boolean): Promise<void>;
    /** Editors of the shared copy of `name`. Visible to anyone who can see the package. */
    listAgentPackageEditors(name: string): Promise<AgentPackageEditorInfo[]>;
    /** How many published versions reference this content-addressed blob (>0 ⇒ never delete it). */
    countAgentPackageArtifactRefs(artifactFilename: string): Promise<number>;

    upsertAgentWorkerState(workerNodeId: string, epoch: number, installed: Record<string, unknown>): Promise<void>;
    listAgentWorkerState(): Promise<AgentWorkerStateRow[]>;

    // ── Writes (called from client, before duroxide calls) ───

    /**
     * Insert a new session. No-op if the session already exists; a workflow
     * session's row (creation config, kind, owner) is never changed.
     */
    createSession(sessionId: string, opts?: {
        sessionKind?: import("./types.js").SessionKind;
        model?: string;
        reasoningEffort?: string;
        contextTier?: string | null;
        modelResolutionSource?: string;
        parentSessionId?: string;
        isSystem?: boolean;
        agentId?: string;
        splash?: string;
        splashMobile?: string;
        groupId?: string | null;
        owner?: SessionOwnerInfo | null;
        /** Sharing level for a new ROOT session; children resolve through their root. */
        visibility?: SessionVisibility | null;
        /** Service sessions (tree-scoped machinery, migration 0037). */
        serviceKind?: string | null;
        serviceOf?: string | null;
        /** Durable creation config (migration 0072); see getSessionCreationConfig. */
        creationConfig?: Record<string, unknown> | null;
        /** S2RT-F3: a sub-agent counted toward its parent's budget of running children, checked in this creation's transaction. */
        childBudget?: { max: number } | null;
        /**
         * Review DRR-1 (a Workflow agent state's session): a deleted row with this id is refused (code SESSION_DELETED) and
         * left deleted, never brought back. Without it a create revives a deleted row, as before.
         */
        refuseDeleted?: boolean;
        /** ToolsSandbox placement persisted atomically with the session (migration 0115). */
        toolsSandbox?: ToolsSandboxSelection;
        /** Resolved pinned profile required when toolsSandbox.kind === "dedicated". */
        resolvedToolsSandboxProfile?: ResolvedToolsSandboxProfileRef | null;
        /** Optional effective grants persisted on session_sandbox_bindings. */
        toolsSandboxEffectiveGrants?: Record<string, unknown> | null;
        /** Optional initial member working directory inside authorized folders. */
        toolsSandboxWorkingDirectory?: ToolsSandboxDirectory | null;
        /** Optional requested workspace spec validated against retained shared sandbox (WORKSPACE_MISMATCH). */
        toolsSandboxWorkspaceSpec?: Record<string, unknown> | null;
        /** Resolve user/deployment defaults fresh inside the create SQL statement (no extra round trip). */
        resolveToolsSandboxDefault?: boolean;
        /** Inherit parent binding inside lockLiveParent (no extra round trip). */
        inheritParentToolsSandbox?: boolean;
        /** Refuse managed parent binding inside lockLiveParent (used by cold system child spawns). */
        toolsSandboxRefuseManagedParent?: boolean;
        /** Refuse a dedicated or shared binding: its folders can never be used in a sandbox (the message says why). */
        toolsSandboxFolderRefusal?: Pick<import("./tools-sandbox.js").WorkspaceSandboxRefusal, "code" | "message">;
        /** Refuse a dedicated or shared binding: the workspace names a sub-folder of the owner's home. */
        toolsSandboxRefuseHomeSubFolder?: boolean;
        /** Refuse a dedicated or shared binding as retryable: the owner's home could not be read (the message says why). */
        toolsSandboxHomeFolderUnverified?: string;
        /** The `dedicated` default the caller expects; another one rolls back with ToolsSandboxDefaultNotPrepared. */
        preparedToolsSandboxDefault?: PreparedToolsSandboxDefault;
        /**
         * Row 13: this create is a Workflow agent step under `parentSessionId` (a Workflow). An existing live row with this id
         * is used only when it is that Workflow's child with the Workflow's identity name, provider binding and owner pair (and
         * tree root, in an owner-bound tree); anything else refuses with IDENTITY_STEP_MISMATCH before any write.
         */
        workflowStep?: boolean;
        /**
         * Identity sessions (migration 0127): "user" creates a ROOT bound to `owner`'s identity (only when
         * the sealed identity registry lists an owner-bound identity). Children never pass it: they inherit their parent's identity.
         */
        identityMode?: SessionIdentityMode;
        /** The registered identity a new ROOT binds to (migration 0127), already bind-checked; children inherit. */
        identityId?: string | null;
        /** The verified provider pin of `identityId` (migration 0127). A ROOT needs both; storage never defaults (BC14). */
        identityPin?: string | null;
        /** The create boundary's admission of an owner-bound root (admitIdentityRoot); required with an explicit registry. */
        identityAdmission?: unknown;
        /** An explicit trusted bootstrap of an owner-bound root by a platform-owned writer; never from a request. */
        trustedBootstrap?: boolean;
        /**
         * Requirement 16 (migration 0127): a ROOT's identity picker context, the one its create boundary verified. Stored
         * once and never changed; a child stores none (it reads its root's).
         */
        identityBindContext?: { surface: string; personSignedIn: boolean } | null;
    }): Promise<void>;
    /** True when createSession resolves defaults, restore bindings, and parent inheritance in-tx. */
    readonly handlesToolsSandboxCreateInTx?: boolean;
    /** True when setSessionVisibility/grantSessionShare enforce shared-sandbox write refusals in SQL. */
    readonly handlesToolsSandboxShareInSql?: boolean;
    /** Requirement 16 (migration 0127): the stored picker context of the session's tree root; null when it has none. */
    getTreeBindContext?(sessionId: string): Promise<{ surface: IdentityBindContext["surface"]; personSignedIn: boolean } | null>;
    /**
     * Whether this store holds session identities (migration 0127). PgSessionCatalog always answers true: the identity
     * migrations run on every deployment. Another store may answer false; then every session is managed.
     */
    identitySchemaAvailable?(): boolean;
    /** Identity of a live session (migration 0127); null when missing or deleted. Optional for other stores. */
    getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null>;
    /**
     * Identities of the given live sessions (missing/deleted ids are absent from the map). includeDeleted also
     * answers for soft-deleted sessions, so a deleted owner-bound session's facts stay private.
     */
    getSessionIdentities?(sessionIds: string[], opts?: { includeDeleted?: boolean }): Promise<Map<string, SessionIdentity>>;
    /** Identity sessions (migration 0128): the token approval/handoff/cache store. Optional for other stores. */
    identityTokenStore?(): IdentityTokenStore;
    /** The audit of every tool call made as the user (migration 0128). */
    identityToolCallStore?(): IdentityToolCallStore;
    /** The published owner-bound eligibility of named agents (migration 0129). Optional for other stores. */
    runAsMeEligibilityStore?(): RunAsMeEligibilityStore;
    /** S2RT-F3: the parent's running children as the shared budget counts them (child-budget.ts). */
    countBudgetChildren?(parentSessionId: string, excluding?: string): Promise<number>;

    /**
     * The session's durable creation config (migration 0072), or null.
     * Optional: stores that predate it simply leave the start path on the
     * in-memory map plus the worker-side bound-agent backfill.
     */
    getSessionCreationConfig?(sessionId: string): Promise<Record<string, unknown> | null>;
    /** Recover display labels without rewriting the replay-compared Workflow binding. */
    saveWorkflowToolLabels?(sessionId: string, binding: import("./workflow/tool-policy.js").WorkflowToolBinding,
        labels: import("./workflow/package-pins.js").WorkflowToolLabels): Promise<import("./workflow/package-pins.js").WorkflowToolLabels>;

    /** Workflow persistence on the same database and schema (migration 0088). Optional for other stores. */
    workflowStore?(): import("./workflow/store.js").WorkflowStore;

    /**
     * Create a workflow session row only if no row with this id exists
     * (live, deleted, or being created concurrently). On `created: false`
     * nothing was changed. Kind, lineage, creation config and owner are
     * written in the same transaction as the claim (migration 0088).
     */
    createWorkflowSession?(sessionId: string, opts: {
        parentSessionId: string | null;
        owner: SessionOwnerInfo | null;
        creationConfig: Record<string, unknown>;
        /**
         * Run inside the claim's transaction once the row is claimed, before it commits (SEMVER_REUSED: the version
         * check under its lock). A throw rolls the claim back, so a refused request binds no row and no key.
         */
        afterClaim?: (client: import("pg").PoolClient) => Promise<void>;
        /** Stage 2.2: the session is a service of another (service_kind, service_of), written in the claim's transaction. */
        service?: { kind: string; of: string | null } | null;
        /**
         * A spawned child's expected parent binding: compared with the live parent and the parent's stored run under the
         * parent's lock, before anything is inserted (WorkflowSpawnBinding).
         */
        expectedParent?: WorkflowSpawnBinding | null;
        /** BC14: a parentless Workflow root's exact name and verified pin from its create boundary; a child passes none. */
        identity?: { identityId: string; identityPin: string } | null;
    }): Promise<{ created: boolean }>;

    /** Stamp a session as a service session post-create (migration 0037). */
    markSessionService(sessionId: string, serviceKind: string, serviceOf: string | null): Promise<void>;

    /** Update one or more fields on an existing session. */
    updateSession(sessionId: string, updates: SessionRowUpdates): Promise<void>;
    /** Write a summary only to a live, non-system, unlocked row. False means no change; errors propagate. */
    updateSessionTitleIfUnlocked(sessionId: string, title: string): Promise<boolean>;
    /** Whether a session row exists, a deleted one included. Absent: an older catalog, whose callers assume it does. */
    hasSessionRow?(sessionId: string): Promise<boolean>;
    /** Make a system session whose parent row never existed a root. A live or deleted parent, or another session, is left alone. */
    detachSystemSessionFromAbsentParent?(sessionId: string): Promise<void>;
    /** Publish the in-flight turn index (stop-turn targeting). */
    setActiveTurnIndex(sessionId: string, turnIndex: number): Promise<void>;

    // ── Session turn control (migration 0082) ───────────────────
    /** Client: add a Steer or a Stop to the running turn, or get a refusal. */
    /**
     * `steeringAllowed` (default true): the resolved Steer feature flag. A
     * retried request id gets its first answer before the flag is checked;
     * a new Steer is refused with `steering_disabled` when it is false. A
     * Stop ignores it.
     */
    /**
     * `replacesClientMessageId` (migration 0083): the queued message a Steer
     * replaces. Refused `already_received` once that message is recorded; a
     * new request for the same message repeats the first answer while its
     * steer is open or delivered.
     */
    turnControlAdd(sessionId: string, kind: TurnControlKind, text: string, requestId: string, actor: MessageSender | null, steeringAllowed?: boolean, replacesClientMessageId?: string): Promise<TurnControlAddResult>;
    /**
     * Worker T3: mark the turn running and return its open controls. Replaces
     * setActiveTurnIndex on the turn-control path. Records the turn's prompt
     * and system message (`records`) in the same transaction (migration 0083).
     */
    turnStart(sessionId: string, turn: number, records?: TurnStartRecord[], workerNodeId?: string, attemptId?: string, toolsSandboxCapable?: boolean): Promise<TurnStartResult>;
    /** Worker: one batched look for the worker's running turns. */
    turnLook(turns: TurnLookInput[]): Promise<TurnLookRow[]>;
    /**
     * Worker T8: give every open control one outcome from the saved cursor,
     * and close the carried steers folded into this turn (`carried`) as ran
     * or stopped unless `kind` is error. An error leaves them open for retry.
     * Redelivery passes the same carried seqs; closing is idempotent.
     */
    turnEnd(sessionId: string, turn: number, cursor: number, kind: TurnEndKind, carried: number[], options?: TurnEndOptions): Promise<TurnEndResult>;
    /** Queued messages replaced by the turn's delivered converted steers (the latest started turn when omitted). */
    turnReplaced(sessionId: string, turn?: number): Promise<string[]>;
    /**
     * A dedicated LISTEN connection for the worker's turn-control hub, reached
     * the way this catalog reaches its database. Optional: without it the hub
     * runs on its periodic look only.
     */
    createTurnControlListener?(): Promise<TurnControlListenClient>;

    /** Soft-delete a session (set deleted_at). */
    softDeleteSession(sessionId: string): Promise<void>;

    /** Privileged archive/reset for deterministic system-session restart. */
    archiveSystemSessionForRestart(sessionId: string, state: "completed" | "cancelled" | "failed", lastError?: string | null): Promise<void>;

    // ── Reads (called from client) ───────────────────────────

    /** List all non-deleted sessions, newest first. */
    listSessions(placement?: { provider: string; subject: string } | null): Promise<SessionRow[]>;

    /** List all non-deleted direct child sessions of one parent, newest first. */
    listChildSessions?(parentSessionId: string): Promise<SessionRow[]>;

    /** List one bounded page of sessions, newest first. */
    listSessionsPage(opts?: {
        limit?: number;
        cursorUpdatedAt?: Date | null;
        cursorSessionId?: string | null;
        includeDeleted?: boolean;
        systemFilter?: "all" | "only" | "exclude";
        updatedAfter?: Date | null;
        /** When set, restrict rows to what this principal can read (viewer-scoped listing). */
        viewer?: { provider: string; subject: string; systemVisible?: boolean } | null;
        /** When set, root rows carry this principal's private group placement as groupId. */
        placement?: { provider: string; subject: string } | null;
    }): Promise<SessionRow[]>;

    /** List sessions visible to a principal (non-paged viewer-scoped listing). */
    listSessionsVisible(
        viewer: { provider: string; subject: string; systemVisible?: boolean },
        placement?: { provider: string; subject: string } | null,
    ): Promise<SessionRow[]>;

    /** Member directory (for share autocomplete); excludes synthetic principals. */
    listKnownUsers(opts?: { limit?: number }): Promise<KnownUserInfo[]>;

    /** Get a single session by ID (null if not found or deleted). */
    getSession(sessionId: string, placement?: { provider: string; subject: string } | null): Promise<SessionRow | null>;

    // ── Visibility / sharing / audit (security model) ─────────

    /** Set the sharing level on the ROOT of the given session's tree. */
    setSessionVisibility(sessionId: string, visibility: SessionVisibility, auditActor?: SessionShareAuditActor | null): Promise<void>;

    /** Grant (or update) a targeted share on the session's tree root. */
    grantSessionShare(
        sessionId: string,
        grantee: SessionOwnerInfo,
        access: "read" | "write",
        grantedBy?: SessionOwnerInfo | null,
        auditActor?: SessionShareAuditActor | null,
    ): Promise<void>;

    /** Revoke a targeted share on the session's tree root. */
    revokeSessionShare(sessionId: string, grantee: { provider: string; subject: string }): Promise<void>;

    /** List targeted shares on the session's tree root. */
    listSessionShares(sessionId: string): Promise<SessionShareInfo[]>;

    /** Access snapshot for the enforcement predicate (null = missing/deleted session). */
    getSessionAccess(sessionId: string, viewer: { provider: string; subject: string }): Promise<SessionAccessSnapshot | null>;
    filterVisibleSessionIds(sessionIds: string[], viewer: { provider: string; subject: string }, systemVisible: boolean): Promise<string[]>;
    /** Whether somebody besides the owner can write in this session, by its visibility or by a share. */
    hasOtherWriter(sessionId: string): Promise<boolean>;

    /** Append one authz audit record. */
    recordAuthzAudit(entry: {
        actor?: { provider?: string | null; subject?: string | null; display?: string | null } | null;
        action: string;
        sessionId?: string | null;
        target?: string | null;
        decision: string;
        reason?: string | null;
        details?: Record<string, unknown> | null;
    }): Promise<void>;

    /** Read authz audit records, newest first (optionally scoped to one session). */
    listAuthzAudit(opts?: { limit?: number; sessionId?: string | null }): Promise<AuthzAuditEntry[]>;

    /** Get all descendant session IDs (children, grandchildren, etc.) of a given session. */
    getDescendantSessionIds(sessionId: string): Promise<string[]>;

    /** Get the most recently active session ID. */
    getLastSessionId(): Promise<string | null>;

    /** Persist a structured live session summary. */
    updateSessionSummary(sessionId: string, summaryState: SessionSummaryState, shortSummary?: string | null): Promise<void>;

    /** Create a visual session group. */
    createSessionGroup(input: { groupId: string; title: string; description?: string | null; owner?: SessionOwnerInfo | null; metadata?: Record<string, unknown> }): Promise<void>;

    /** Update title/description/owner/metadata for a session group. */
    updateSessionGroup(groupId: string, patch: { title?: string; description?: string | null; owner?: SessionOwnerInfo | null; metadataPatch?: Record<string, unknown> }): Promise<void>;

    /**
     * List session groups with aggregate member status. With a viewer, only
     * that viewer's OWN groups with placement-scoped counts; without one,
     * the unscoped legacy listing (audit path, counts frozen at 0034).
     */
    listSessionGroups(viewer?: PlacementViewer | null): Promise<SessionGroupRow[]>;

    /** List non-deleted sessions whose root the placement viewer placed in the group. */
    listGroupSessions(groupId: string, placement?: { provider: string; subject: string } | null): Promise<SessionRow[]>;

    /** Delete a session group (placements cascade; sessions untouched). Returns false when missing. */
    deleteSessionGroup(groupId: string): Promise<boolean>;

    /**
     * Upsert (or delete, when groupId is null) the viewer's private placement
     * for each distinct resolved live root. The target group must be owned by
     * the viewer (throws otherwise). Never touches shared session data.
     */
    placeSessionsInGroup(viewer: PlacementViewer, sessionIds: string[], groupId: string | null): Promise<SessionPlacementResult[]>;

    /** Upsert current child contract/result outcome state. */
    upsertChildOutcome(input: {
        childSessionId: string;
        parentSessionId: string;
        contractJson?: Record<string, unknown> | null;
        resultJson?: Record<string, unknown> | null;
        verdict?: string | null;
        summary?: string | null;
        completedAt?: Date | null;
    }): Promise<void>;

    /** Get a child outcome record by child session id. */
    getChildOutcome(childSessionId: string): Promise<ChildOutcomeRow | null>;

    /** List child outcome records for a parent session. */
    listChildOutcomes(parentSessionId: string): Promise<ChildOutcomeRow[]>;

    // ── Events (written from worker, read from client) ───────

    /** Record a batch of events for a session. */
    recordEvents(sessionId: string, events: { eventType: string; data: unknown }[], workerNodeId?: string): Promise<void>;

    /**
     * Get a provider-capped page of events for a session, ordered ascending by seq.
     * Omit afterSeq (or pass undefined) for the latest page; pass 0 for the first page
     * (oldest events first) or a positive sequence number for the next forward page.
     * Use forward paging from 0 or getSessionEventsBefore() backward paging to drain complete history.
     */
    getSessionEvents(sessionId: string, afterSeq?: number, limit?: number, eventTypes?: string[]): Promise<SessionEvent[]>;

    /**
     * Get a provider-capped older page before a sequence number, ordered ascending by seq.
     * Call repeatedly with the oldest returned seq to drain complete history.
     */
    getSessionEventsBefore(sessionId: string, beforeSeq: number, limit?: number, eventTypes?: string[]): Promise<SessionEvent[]>;

    /** Get the highest-volume event emitters since a point in time. */
    getTopEventEmitters(since: Date, limit?: number): Promise<TopEventEmitterRow[]>;

    /** Insert one per-turn metrics row. */
    insertTurnMetric(input: InsertTurnMetricInput): Promise<void>;

    /**
     * Complete one turn's CMS writeback atomically. Resolves true when the
     * turn has open controls after the write (migration 0082), else false.
     */
    completeTurnWriteback(input: CompleteTurnWritebackInput): Promise<boolean>;

    /** Get bounded per-session turn metrics, newest-first. */
    getSessionTurnMetrics(sessionId: string, opts?: { since?: Date; limit?: number }): Promise<TurnMetricRow[]>;

    /** Get per-session token totals grouped by model:effort, with per-bucket turn count. */
    getSessionTokensByModel(sessionId: string): Promise<TokensByModelRow[]>;

    /** Aggregate hourly token buckets from session turn metrics. */
    getHourlyTokenBuckets(since: Date, opts?: { agentId?: string; model?: string }): Promise<HourlyTokenBucketRow[]>;

    /** Delete turn metrics older than a cutoff and return deleted row count. */
    pruneTurnMetrics(olderThan: Date): Promise<number>;

    // ── Session Metric Summaries ──────────────────────────────

    /** Get the metric summary for a single session. */
    getSessionMetricSummary(sessionId: string): Promise<SessionMetricSummary | null>;

    /** Per-session event count/bytes/max-seq aggregate (footprint). Always session-scoped. */
    getSessionEventStats(sessionId: string, afterSeq?: number): Promise<SessionEventStats>;

    /** Per-session compaction counters from persisted SDK events (footprint). */
    getSessionCompactionStats(sessionId: string, afterSeq?: number): Promise<SessionCompactionStats>;

    /**
     * Session regeneration boundary transaction: session.epoch_committed
     * event + sessions.transcript_epoch + regen_count, atomically and
     * idempotently (attempt-keyed). Returns the boundary event's seq.
     */
    recordEpochCommitted(sessionId: string, payload: Record<string, unknown>): Promise<number>;

    /** Proven rebirth: session.regenerated event + last_regen_stats (attempt-idempotent). */
    recordRegenerated(sessionId: string, payload: Record<string, unknown>): Promise<number>;

    /** Get a session's own stats plus rolled-up totals of all descendants. */
    getSessionTreeStats(sessionId: string): Promise<SessionTreeStats | null>;

    /** Get fleet-wide aggregate stats, optionally filtered. */
    getFleetStats(opts?: { includeDeleted?: boolean; since?: Date }): Promise<FleetStats>;

    /** Get user/session-owner aggregate stats, optionally filtered. */
    getUserStats(opts?: { includeDeleted?: boolean; since?: Date }): Promise<UserStats>;

    // ── User Profiles (settings + per-user GitHub Copilot key) ──

    /**
     * Read the public user profile (settings + key-set flag). Returns
     * `null` when the principal has not been registered yet.
     *
     * Never returns the raw key text; callers wanting the key must use
     * `getUserGitHubCopilotKey` so leakage stays auditable.
     */
    getUserProfile(principal: UserPrincipal): Promise<UserProfile | null>;

    /**
     * Internal: fetch the raw GitHub Copilot key for a user. Used by the
     * worker's per-user token resolver. Returns `null` when no override
     * is set or the user is unknown.
     */
    getUserGitHubCopilotKey(principal: UserPrincipal): Promise<string | null>;

    /**
     * Replace the user's `profile_settings` JSON document. Creates the
     * user row lazily if needed so settings can be saved before the
     * principal owns any sessions.
     * Saved multi-dashboard MoA settings are retained when a legacy client
     * omits them or submits an older schema; clear them with a v3 layout.
     */
    setUserProfileSettings(principal: UserPrincipal, settings: Record<string, unknown>): Promise<UserProfile>;

    /**
     * Set or clear the per-user GitHub Copilot key. Pass `null` to
     * remove the override (which reverts the user to the worker's
     * env-supplied default).
     */
    setUserGitHubCopilotKey(principal: UserPrincipal, key: string | null): Promise<UserProfile>;

    /**
     * Read the last-observed authorization role for a principal.
     *
     * Returns `{ role: null }` for an unknown principal, which callers must
     * treat exactly like a stored `null` — no privilege.
     */
    getUserRole(principal: UserPrincipal): Promise<UserRoleInfo>;

    /**
     * Record the authorization role observed for a principal, replacing any
     * previous value and refreshing `seenAt`.
     *
     * Called by the portal on authenticated requests. It is NOT reachable
     * through the Web API: a caller able to write its own role would hold a
     * privilege-escalation primitive.
     */
    setUserRole(principal: UserPrincipal, role: string | null): Promise<UserRoleValue | null>;

    /** Get skill usage (skill.invoked event aggregation) for a single session. */
    getSessionSkillUsage(sessionId: string, opts?: { since?: Date }): Promise<SkillUsageRow[]>;

    /** Get skill usage rolled across the spawn tree rooted at the given session. */
    getSessionTreeSkillUsage(sessionId: string, opts?: { since?: Date }): Promise<SessionTreeSkillUsage>;

    /** Get fleet-wide skill usage broken down by agent. Tuner / management surface. */
    getFleetSkillUsage(opts?: { since?: Date; includeDeleted?: boolean }): Promise<FleetSkillUsage>;

    /** Get per-session retrieval usage counts from durable retrieval events. */
    getSessionRetrievalUsage(sessionId: string, opts?: { since?: Date }): Promise<RetrievalUsageRow[]>;

    /** Get retrieval usage rolled up across the spawn tree rooted at the given session. */
    getSessionTreeRetrievalUsage(sessionId: string, opts?: { since?: Date }): Promise<SessionTreeRetrievalUsage>;

    /** Get fleet-wide retrieval usage broken down by agent. */
    getFleetRetrievalUsage(opts?: { since?: Date; includeDeleted?: boolean }): Promise<FleetRetrievalUsage>;

    /** Get exact graph node-key search/load usage for one session. */
    getSessionGraphNodeUsage(sessionId: string, opts?: { since?: Date; limit?: number; nodeKeyLike?: string; kind?: GraphNodeUsageKind }): Promise<GraphNodeUsageRow[]>;

    /** Get exact graph node-key search/load usage across the fleet. */
    getFleetGraphNodeUsage(opts?: { since?: Date; includeDeleted?: boolean; limit?: number; nodeKeyLike?: string; kind?: GraphNodeUsageKind }): Promise<FleetGraphNodeUsage>;

    /** Get requested graph edge-search shapes for one session. */
    getSessionGraphEdgeSearchUsage(sessionId: string, opts?: { since?: Date; limit?: number }): Promise<GraphEdgeSearchUsageRow[]>;

    /** Upsert a session metric summary with atomic increments. */
    upsertSessionMetricSummary(sessionId: string, updates: SessionMetricSummaryUpsert): Promise<void>;

    /** Hard-delete summary rows for sessions deleted before the cutoff. Returns count removed. */
    pruneDeletedSummaries(olderThan: Date): Promise<number>;

    // ── ToolsSandbox lifetime, bindings, leases & cleanup (migration 0115) ───
    hasSessionRow(sessionId: string): Promise<boolean>;
    getSessionBasicForDelete(sessionId: string): Promise<{ sessionId: string; state: string; isSystem: boolean; deletedAt: Date | null; orchestrationId: string | null } | null>;
    verifyToolsSandboxBackfill?(opts?: { fullScan?: boolean }): Promise<ToolsSandboxBackfillCheck>;
    getToolsSandbox(sandboxId: string): Promise<ToolsSandboxRow | null>;
    listToolsSandboxes?(ownerId: string): Promise<ToolsSandboxRow[]>;
    getSessionSandboxBinding(sessionId: string, lifetimeId?: string): Promise<SessionSandboxBindingRow | null>;
    requireSessionSandboxBinding(sessionId: string, lifetimeId?: string): Promise<SessionSandboxBindingRow>;
    getToolsSandboxCreationReceipt(ownerId: string, requestKey: string): Promise<{ inputHash: string; sandbox: ToolsSandboxRow } | null>;
    reserveSharedToolsSandbox?(input: ReserveSharedToolsSandboxInput): Promise<ReserveSharedToolsSandboxResult>;
    completeSharedToolsSandboxRetention?(input: {
        sandboxId: string;
        workspaceRef: string;
        workspaceRevision?: string | null;
        workspaceSummary?: Record<string, unknown> | null;
        keptBy?: string;
        /** The extra folders that the folder provider keeps for the sandbox, with its defaults. `away`: an optional one that was not there. */
        keptExtras?: Record<string, { root: string; folder?: string; away?: true }>;
    }): Promise<ToolsSandboxRow>;
    abortSharedToolsSandboxPreparation?(sandboxId: string): Promise<ToolsSandboxRow | null>;
    joinToolsSandbox?(input: {
        sandboxId: string;
        sessionId: string;
        lifetimeId: string;
        ownerId: string;
        effectiveGrants?: Record<string, unknown> | null;
        workingDirectory?: ToolsSandboxDirectory | null;
    }): Promise<{ sandbox: ToolsSandboxRow; binding: SessionSandboxBindingRow }>;
    beginToolsSandboxAcquire?(input: {
        folders?: { revision: string };
        workflowStep?: WorkflowStepOfCall;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        ownerId: string;
    }): Promise<BeginToolsSandboxAcquireResult>;
    completeToolsSandboxAcquire?(input: {
        sandboxId: string;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        leaseEpoch: number;
        allocationId: string;
        startId: string;
        workspaceRevision: string | null;
    }): Promise<{ sandbox: ToolsSandboxRow; binding: SessionSandboxBindingRow }>;
    reportToolsSandboxAllocationLost?(input: {
        sandboxId: string;
        allocationId: string;
        error?: unknown;
        errorCode?: string;
        reporter?: {
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            leaseEpoch: number;
        };
    }): Promise<ReportToolsSandboxAllocationLostResult>;
    /** Member-reported loss entry point requiring active reporter identity and current epoch. */
    reportToolsSandboxAllocationLostByMember?(input: {
        sandboxId: string;
        allocationId: string;
        error?: unknown;
        errorCode?: string;
        reporter: {
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            leaseEpoch: number;
        };
    }): Promise<ReportToolsSandboxAllocationLostResult>;
    detachToolsSandboxSession?(input: {
        sandboxId: string;
        sessionId: string;
        lifetimeId?: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{ sandbox: ToolsSandboxRow; binding: SessionSandboxBindingRow }>;
    deleteToolsSandbox?(input: {
        sandboxId: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{ sandbox: ToolsSandboxRow }>;
    retireToolsSandbox?(input: {
        sandboxId: string;
        expectedVersion: number;
        reason?: string | null;
    }): Promise<{
        sandbox: ToolsSandboxRow;
        revokedCount: number;
        detachingCount: number;
        affectedSessions?: Array<{ sessionId: string; lifetimeId: string; membershipState: ToolsSandboxMembershipState }>;
    }>;
    setToolsSandboxDefault?(input: {
        scope: "deployment" | "user";
        ownerId?: string | null;
        selection: ToolsSandboxSelection;
        updatedBy?: string | null;
    }): Promise<ToolsSandboxSelection>;
    getToolsSandboxDefault?(scope: "deployment" | "user", ownerId?: string | null): Promise<ToolsSandboxSelection | null>;
    resolveEffectiveToolsSandboxSelection(input: {
        explicit?: unknown;
        ownerId?: string | null;
    }): Promise<ToolsSandboxSelection>;
    /** The "Tool sandboxes" flag for this owner (the cluster setting without one). null: the flag has no definition. */
    isToolsSandboxEnabled?(owner: Pick<SessionOwnerInfo, "provider" | "subject"> | null): Promise<boolean | null>;
    reserveCheckoutWriterLeases?(input: {
        checkoutRefs: readonly string[];
        sandboxId: string | null;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        holderId: string;
        callId: string;
        allocationId?: string | null;
        startId?: string | null;
        leaseEpoch?: number | null;
        allowSameMemberReuse?: boolean;
    }, txClient?: import("pg").PoolClient): Promise<CheckoutWriterLeaseRow[]>;
    transitionCheckoutWriterLeaseState?(input: {
        checkoutRefs?: readonly string[];
        sandboxId: string | null;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        holderId?: string | null;
        callId: string;
        allocationId?: string | null;
        startId?: string | null;
        leaseEpoch?: number | null;
        leaseState: ToolsSandboxCheckoutLeaseState;
    }, txClient?: import("pg").PoolClient): Promise<number>;
    releaseCheckoutWriterLeasesForCall?(input: {
        checkoutRefs?: readonly string[];
        sandboxId: string | null;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        callId: string;
        holderId?: string | null;
        allocationId?: string | null;
        startId?: string | null;
        leaseEpoch?: number | null;
        proof?: ToolsSandboxCheckoutReleaseProof;
        allowedStates?: readonly ToolsSandboxCheckoutLeaseState[];
    }, txClient?: import("pg").PoolClient): Promise<number>;
    withTransaction?<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T>;
    releaseCheckoutWriterLeasesForMember?(sandboxId: string, lifetimeId: string, checkoutRefs?: readonly string[]): Promise<number>;
    releaseCheckoutWriterLeasesForAllocation?(sandboxId: string, allocationId: string, checkoutRefs?: readonly string[]): Promise<number>;
    listCheckoutWriterLeases?(filter?: {
        checkoutRefs?: readonly string[];
        sandboxId?: string;
        lifetimeId?: string;
    }): Promise<CheckoutWriterLeaseRow[]>;
    asCheckoutWriterLeaseStore?(): CmsCheckoutWriterLeaseStoreAdapter;
    listToolsSandboxBackgroundCommands?(sessionId: string): Promise<string[]>;
    isToolsSandboxBusy?(sandboxId: string): Promise<boolean>;
    claimToolsSandboxCleanupBatch?(opts: {
        sandboxId?: string;
        workerId: string;
        limit: number;
        leaseDurationMs: number;
        providerIds?: readonly string[];
        hasWorkspaceRelease?: boolean;
        now?: Date;
    }): Promise<ToolsSandboxCleanupItem[]>;
    renewToolsSandboxCleanupLease?(
        cleanupId: number,
        workerId: string,
        leaseDurationMs: number,
        now?: Date,
    ): Promise<boolean>;
    hasPendingToolsSandboxCleanupForSandbox?(
        sandboxId: string,
        scopes: readonly ToolsSandboxCleanupScope[],
    ): Promise<boolean>;
    completeToolsSandboxCleanupItem?(cleanupId: number, workerId: string, now?: Date): Promise<boolean>;
    failToolsSandboxCleanupItem?(cleanupId: number, workerId: string, failure: ToolsSandboxCleanupFailureInfo): Promise<boolean>;
    listToolsSandboxCleanupItems?(filter?: { sandboxId?: string; status?: ToolsSandboxCleanupStatus; minAttempts?: number }): Promise<ToolsSandboxCleanupItem[]>;
    getToolsSandboxCleanupSummary?(failingThreshold?: number): Promise<ToolsSandboxCleanupSummary>;
    /** Read sanitized cleanup queue health (counts, oldest open age, open over 5m, top sanitized error codes; no ids). */
    readToolsSandboxCleanupHealth?(opts?: {
        failingThreshold?: number;
        openOverSeconds?: number;
        topErrorCodesLimit?: number;
        now?: Date;
    }): Promise<ToolsSandboxCleanupHealth>;
    /** System Workflow control row API (migration 0119). Lock order: control row -> manager session -> marked run. */
    readSystemWorkflowControl?(ref: string, txClient?: import("pg").PoolClient): Promise<SystemWorkflowControlRow | null>;
    createSystemWorkflowControl?(
        input: { ref: string; minVersion: string; minVersionSha256: string },
        txClient?: import("pg").PoolClient,
    ): Promise<{ row: SystemWorkflowControlRow; created: boolean }>;
    lockSystemWorkflowControl?(
        client: import("pg").PoolClient,
        ref: string,
        seed?: SystemWorkflowControlSeed,
    ): Promise<SystemWorkflowControlRow | null>;
    withSystemWorkflowControlLock?<T>(
        ref: string,
        seed: SystemWorkflowControlSeed | undefined,
        fn: (client: import("pg").PoolClient, row: SystemWorkflowControlRow | null) => Promise<T>,
    ): Promise<T>;
    raiseSystemWorkflowFloor?(
        input: { ref: string; version: string; sha256: string; fence?: SystemWorkflowPassFence },
        txClient?: import("pg").PoolClient,
    ): Promise<RaiseSystemWorkflowFloorResult>;
    writeSystemWorkflowHold?(
        input: {
            ref: string;
            kind: SystemWorkflowHoldKind;
            runId: string;
            lifetimeId: string;
            at?: Date;
            seed?: SystemWorkflowControlSeed;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow>;
    writeSystemWorkflowLastPass?(
        input: {
            ref: string;
            summary: ToolsSandboxCleanupPassSummary;
            incrementPassCount?: boolean;
            incrementProviderlessCount?: boolean;
            fence?: SystemWorkflowPassFence;
            seed?: SystemWorkflowControlSeed;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow>;
    writeSystemWorkflowLastPassFenced?(
        input: {
            ref: string;
            summary: ToolsSandboxCleanupPassSummary;
            incrementPassCount?: boolean;
            incrementProviderlessCount?: boolean;
            fence: SystemWorkflowPassFence;
            seed?: SystemWorkflowControlSeed;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<WriteSystemWorkflowLastPassFencedResult>;
    bumpSystemWorkflowPassCounters?(
        input: {
            ref: string;
            passDelta?: number;
            providerlessDelta?: number;
            fence?: SystemWorkflowPassFence;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow>;
    resetSystemWorkflowPassCounters?(
        input: { ref: string; clearStaleHoldForLifetimeId?: string; incrementRunGeneration?: boolean },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow>;

    /** Cleanup / close connections. */
    close(): Promise<void>;
}

// ─── PostgreSQL Implementation ───────────────────────────────────

const DEFAULT_SCHEMA = "copilot_sessions";

/**
 * Build qualified function/table names for a given schema.
 * Allows multiple deployments to coexist on the same database.
 */
function sqlForSchema(schema: string) {
    const s = `"${schema}"`;
    return {
        schema,
        fn: {
            liveAvailable:             `${s}.cms_live_available`,
            publishLive:               `${s}.cms_publish_live`,
            getLive:                   `${s}.cms_get_live`,
            createSession:              `${s}.cms_create_session`,
            setSessionOwner:            `${s}.cms_set_session_owner`,
            inheritSessionOwner:        `${s}.cms_inherit_session_owner`,
            setSessionVisibility:       `${s}.cms_set_session_visibility`,
            grantSessionShare:          `${s}.cms_grant_session_share`,
            revokeSessionShare:         `${s}.cms_revoke_session_share`,
            listSessionShares:          `${s}.cms_list_session_shares`,
            getSessionAccess:           `${s}.cms_get_session_access`,
            filterVisibleSessionIds:    `${s}.cms_filter_visible_session_ids`,
            recordAuthzAudit:           `${s}.cms_record_authz_audit`,
            listAuthzAudit:             `${s}.cms_list_authz_audit`,
            listSessionsVisible:        `${s}.cms_list_sessions_visible`,
            listUsers:                  `${s}.cms_list_users`,
            updateSession:              `${s}.cms_update_session`,
            updateSessionTitleIfUnlocked: `${s}.cms_update_session_title_if_unlocked`,
            softDeleteSession:          `${s}.cms_soft_delete_session`,
            archiveSystemSessionForRestart: `${s}.cms_archive_system_session_for_restart`,
            listSessions:               `${s}.cms_list_sessions`,
            listSessionsPage:           `${s}.cms_list_sessions_page`,
            getSession:                 `${s}.cms_get_session`,
            getDescendantSessionIds:    `${s}.cms_get_descendant_session_ids`,
            getLastSessionId:           `${s}.cms_get_last_session_id`,
            updateSessionSummary:       `${s}.cms_update_session_summary`,
            assignSessionGroup:         `${s}.cms_assign_session_group`,
            placeSessionsInGroup:       `${s}.cms_place_sessions_in_group`,
            createSessionGroup:         `${s}.cms_create_session_group`,
            updateSessionGroup:         `${s}.cms_update_session_group`,
            listSessionGroups:          `${s}.cms_list_session_groups`,
            listGroupSessions:          `${s}.cms_list_group_sessions`,
            deleteSessionGroup:         `${s}.cms_delete_session_group`,
            upsertChildOutcome:         `${s}.cms_upsert_child_outcome`,
            getChildOutcome:            `${s}.cms_get_child_outcome`,
            listChildOutcomes:          `${s}.cms_list_child_outcomes`,
            recordEvents:               `${s}.cms_record_events`,
            getSessionEvents:           `${s}.cms_get_session_events`,
            getSessionEventsBefore:     `${s}.cms_get_session_events_before`,
            getTopEventEmitters:        `${s}.cms_get_top_event_emitters`,
            insertTurnMetric:           `${s}.cms_insert_turn_metric`,
            completeTurnWriteback:      `${s}.cms_complete_turn_writeback`,
            setActiveTurnIndex:         `${s}.cms_set_active_turn_index`,
            turnControlAdd:             `${s}.cms_turn_control_add`,
            turnStart:                  `${s}.cms_turn_start`,
            turnStartV2:                `${s}.cms_turn_start_v2`,
            turnLook:                   `${s}.cms_turn_look`,
            turnEnd:                    `${s}.cms_turn_end`,
            turnReplaced:               `${s}.cms_turn_replaced`,
            getSessionTurnMetrics:      `${s}.cms_get_session_turn_metrics`,
            getSessionTokensByModel:    `${s}.cms_get_session_tokens_by_model`,
            getHourlyTokenBuckets:      `${s}.cms_get_hourly_token_buckets`,
            pruneTurnMetrics:           `${s}.cms_prune_turn_metrics`,
            getSessionMetricSummary:    `${s}.cms_get_session_metric_summary`,
            getSessionEventStats:       `${s}.cms_get_session_event_stats`,
            getSessionCompactionStats:  `${s}.cms_get_session_compaction_stats`,
            recordEpochCommitted:       `${s}.cms_record_epoch_committed`,
            recordRegenerated:          `${s}.cms_record_regenerated`,
            getSessionTreeStats:        `${s}.cms_get_session_tree_stats`,
            getSessionTreeStatsByModel: `${s}.cms_get_session_tree_stats_by_model`,
            getFleetStatsByAgent:       `${s}.cms_get_fleet_stats_by_agent`,
            getFleetStatsTotals:        `${s}.cms_get_fleet_stats_totals`,
            getUserStatsByModel:        `${s}.cms_get_user_stats_by_model`,
            getUserProfile:             `${s}.cms_get_user_profile`,
            getUserGitHubCopilotKey:    `${s}.cms_get_user_github_copilot_key`,
            setUserProfileSettings:     `${s}.cms_set_user_profile_settings`,
            setUserGitHubCopilotKey:    `${s}.cms_set_user_github_copilot_key`,
            getUserRole:                `${s}.cms_get_user_role`,
            setUserRole:                `${s}.cms_set_user_role`,
            upsertSessionMetricSummary: `${s}.cms_upsert_session_metric_summary`,
            pruneDeletedSummaries:      `${s}.cms_prune_deleted_summaries`,
            getSessionSkillUsage:       `${s}.cms_get_session_skill_usage`,
            getSessionTreeSkillUsage:   `${s}.cms_get_session_tree_skill_usage`,
            getFleetSkillUsage:         `${s}.cms_get_fleet_skill_usage`,
            getSessionRetrievalUsage:   `${s}.cms_get_session_retrieval_usage`,
            getSessionTreeRetrievalUsage: `${s}.cms_get_session_tree_retrieval_usage`,
            getFleetRetrievalUsage:     `${s}.cms_get_fleet_retrieval_usage`,
            getSessionGraphNodeUsage:   `${s}.cms_get_session_graph_node_usage`,
            getFleetGraphNodeUsage:     `${s}.cms_get_fleet_graph_node_usage`,
            getSessionGraphEdgeSearchUsage: `${s}.cms_get_session_graph_edge_search_usage`,
            agentRegistryEpoch:         `${s}.cms_agent_registry_epoch`,
            registerAgentSource:        `${s}.cms_register_agent_source`,
            listAgentSources:           `${s}.cms_list_agent_sources`,
            getAgentSource:             `${s}.cms_get_agent_source`,
            getAgentSourceToken:        `${s}.cms_get_agent_source_token`,
            updateAgentSourceSync:      `${s}.cms_update_agent_source_sync`,
            deleteAgentSource:          `${s}.cms_delete_agent_source`,
            publishAgentPackage:        `${s}.cms_publish_agent_package`,
            listAgentPackages:          `${s}.cms_list_agent_packages`,
            getAgentPackage:            `${s}.cms_get_agent_package`,
            resolveAgentPackageId:      `${s}.cms_resolve_agent_package_id`,
            getAgentPackagesInstallManifest: `${s}.cms_get_agent_packages_install_manifest`,
            setAgentPackageScope:       `${s}.cms_set_agent_package_scope`,
            setAgentPackageEnabled:     `${s}.cms_set_agent_package_enabled`,
            pinAgentPackageVersion:     `${s}.cms_pin_agent_package_version`,
            deleteAgentPackage:         `${s}.cms_delete_agent_package`,
            isAgentPackageEditor:       `${s}.cms_agent_package_is_editor`,
            grantAgentPackageEditor:    `${s}.cms_grant_agent_package_editor`,
            revokeAgentPackageEditor:   `${s}.cms_revoke_agent_package_editor`,
            listAgentPackageEditors:    `${s}.cms_list_agent_package_editors`,
            upsertAgentWorkerState:     `${s}.cms_upsert_agent_worker_state`,
            listAgentWorkerState:       `${s}.cms_list_agent_worker_state`,
            workerHeartbeat:            `${s}.cms_worker_heartbeat`,
            listWorkers:                `${s}.cms_list_workers`,
            fleetDirectiveBump:         `${s}.cms_fleet_directive_bump`,
            getFleetDirectives:         `${s}.cms_get_fleet_directives`,
        },
    };
}

/**
 * PgSessionCatalog — PostgreSQL implementation of SessionCatalog.
 *
 * Uses the `pg` package (node-postgres) directly.
 * Must be created via the async `PgSessionCatalog.create()` factory.
 */
export class PgSessionCatalog implements SessionCatalog, ToolsSandboxCleanupStore {
    readonly handlesToolsSandboxCreateInTx = true;
    readonly handlesToolsSandboxShareInSql = true;
    private pool: any;
    private initialized = false;
    private sql: ReturnType<typeof sqlForSchema>;
    private _providers: ProviderStore;
    readonly features: FeatureStore;
    readonly motds: MotdStore;
    readonly webhooks: WebhookStore;
    /** Connection settings of the pool, without pool-only fields: reused for the turn-control LISTEN client. */
    private listenConfig: Record<string, unknown> | null = null;
    /**
     * True when this catalog's pool authenticates with managed
     * identity (Entra). Identity mode refuses to run on such a platform.
     */
    readonly platformUsesManagedIdentity: boolean;
    /** A refusal recorded from the worker's resolved storage settings (recordIdentityPlatformRefusal). */
    identityPlatformRefusalReason: string | null = null;

    private constructor(pool: any, schema: string, platformUsesManagedIdentity = false) {
        this.platformUsesManagedIdentity = platformUsesManagedIdentity;
        this.pool = pool;
        this.sql = sqlForSchema(schema);
        this._providers = new ProviderStore(pool, schema);
        this.features = new FeatureStore(pool, schema);
        this.motds = new MotdStore(pool, schema);
        this.webhooks = new WebhookStore(pool, schema);
    }

    /**
     * Provider budgets — see provider-store.ts. Kept behind one accessor
     * rather than spread across this class: the whole feature talks to the
     * `cms_provider_*` procs and nothing else, so it reads better as its own
     * surface than as thirty more methods here.
     */
    get providers(): ProviderStore {
        return this._providers;
    }

    private _identityTokenStore: IdentityTokenStore | null = null;

    /** Identity sessions: the token store on this catalog's pool and schema (migration 0128). */
    identityTokenStore(): IdentityTokenStore {
        this._identityTokenStore ??= createPgIdentityTokenStore({
            pool: this.pool, schema: this.sql.schema,
            requireRowSecurity: String(process.env[IDENTITY_TOKEN_LIVE_ENV] ?? "").trim() === "1",
        });
        return this._identityTokenStore;
    }

    private _identityToolCallStore: IdentityToolCallStore | null = null;

    /** The audit of every tool call made as the user (migration 0128). */
    identityToolCallStore(): IdentityToolCallStore {
        this._identityToolCallStore ??= createPgIdentityToolCallStore({ pool: this.pool, schema: this.sql.schema });
        return this._identityToolCallStore;
    }

    private _runAsMeEligibilityStore: RunAsMeEligibilityStore | null = null;

    /** The published owner-bound eligibility of named agents (migration 0129). */
    runAsMeEligibilityStore(): RunAsMeEligibilityStore {
        this._runAsMeEligibilityStore ??= createPgRunAsMeEligibilityStore({ pool: this.pool, schema: this.sql.schema });
        return this._runAsMeEligibilityStore;
    }

    static readonly DEFAULT_POOL_MAX = 3;

    /** Factory: create and connect a PgSessionCatalog. */
    static async create(
        connectionString: string,
        schema?: string,
        opts: { useManagedIdentity?: boolean; aadUser?: string } = {},
    ): Promise<PgSessionCatalog> {
        const { default: pg } = await import("pg");
        const { buildPgPoolConfig } = await import("./pg-pool-factory.js");

        const configuredPoolMax = Number.parseInt(process.env.PILOTSWARM_CMS_PG_POOL_MAX ?? "", 10);
        const poolMax = Number.isFinite(configuredPoolMax) && configuredPoolMax > 0
            ? configuredPoolMax
            : PgSessionCatalog.DEFAULT_POOL_MAX;

        const poolConfig = buildPgPoolConfig({
            connectionString,
            useManagedIdentity: opts.useManagedIdentity,
            aadUser: opts.aadUser,
            max: poolMax,
        });

        // Bound actual connection establishment/queueing as well as feature
        // query deadlines. Abandoning pool.connect() alone leaves a pending
        // physical connection that can prevent pool.end() during shutdown.
        poolConfig.connectionTimeoutMillis = 10_000;
        // Migration 0128: owner-bound token rows are served only to connections that carry this release's epoch. The pool
        // sets it before it hands a new connection out; a connection on which it fails is closed, never used.
        (poolConfig as Record<string, unknown>).onConnect = (client: { query(sql: string): Promise<unknown> }) =>
            client.query(`SELECT set_config('${IDENTITY_TOKEN_RELEASE_SETTING}', '${IDENTITY_TOKEN_RELEASE_EPOCH}', false)`);
        const pool = new pg.Pool(poolConfig);

        // Handle idle client errors (e.g. EADDRNOTAVAIL when the network
        // drops). Without this, pg Pool emits an unhandled 'error' event
        // which crashes the Node.js process.
        pool.on('error', (err: Error) => {
            console.error('[cms] pool idle client error (non-fatal):', err.message);
        });

        const catalog = new PgSessionCatalog(pool, schema ?? DEFAULT_SCHEMA, opts.useManagedIdentity === true);
        const { max: _max, idleTimeoutMillis: _idle, onConnect: _onConnect, ...listenConfig } = poolConfig as Record<string, unknown>;
        catalog.listenConfig = listenConfig;
        return catalog;
    }

    /**
     * Session turn control: one dedicated LISTEN connection to the same
     * database, with the same connection settings (TLS, credentials) as this
     * catalog's pool. The worker's hub gets its connection here, so the
     * catalog provider owns how the database is reached.
     */
    async createTurnControlListener(): Promise<TurnControlListenClient> {
        if (!this.listenConfig) throw new TurnControlUnavailableError("createTurnControlListener");
        const { default: pg } = await import("pg");
        return new pg.Client({
            application_name: "pilotswarm-turn-control",
            ...this.listenConfig,
            keepAlive: true,
        }) as unknown as TurnControlListenClient;
    }



    async initialize(): Promise<void> {
        if (this.initialized) return;
        // Runtime never creates or migrates a store (store-lifecycle.ts): the floor, the transition record and the exact
        // history of this build are checked read-only; anything else is refused with a fixed STORE_* message. A new store
        // comes from initializeNewStore, an existing one changes through the explicit migration (migrateStore).
        await verifyCmsStore(this.pool, this.sql.schema);
        await this.recordIdentitySharing();
        this.initialized = true;
    }

    /**
     * Migrations 0127 and 0130: record each stored identity name's sharing policy from this process's sealed registry, so the
     * database share, canvas-link and visibility guards follow it. Replaces the whole set. A named identity stored on a
     * session that this registry does not know is recorded "private" (fail closed).
     *
     * Nothing is revoked: a "private" tree's stored grants, shared visibility and public canvas links stay, give no
     * non-owner a read while it stays private (the access snapshot, the visible-id filter, the listings and the link read
     * check the current policy), and apply again if the identity is allowed later. Owner and same-tree access are unchanged.
     */
    async recordIdentitySharing(): Promise<void> {
        const names: string[] = [];
        const values: string[] = [];
        // Registered names only: a legacy sentinel gets no row, so the guards keep the owner-bound rule for it (fail closed).
        const registry = identityRegistry();
        for (const name of registry.ids()) {
            const entry = registry.get(name)!;
            names.push(name);
            values.push(entry.sharing);
        }
        const S = `"${this.sql.schema}"`;
        const table = `${S}.identity_sharing`;
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            // One recorder at a time per schema: processes starting together never interleave their writes.
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`pilotswarm:identity-sharing:${this.sql.schema}`]);
            // Stored named identities this registry does not know: private.
            const { rows: unknown } = await client.query(
                `SELECT DISTINCT identity FROM ${S}.sessions WHERE NOT (identity = ANY($1::text[]))`,
                [[...identityRegistry().ids()]],
            );
            for (const row of unknown) {
                names.push(String(row.identity));
                values.push("private");
            }
            await client.query(`DELETE FROM ${table} WHERE NOT (identity = ANY($1::text[]))`, [names]);
            await client.query(
                `INSERT INTO ${table} (identity, sharing)
                 SELECT * FROM unnest($1::text[], $2::text[])
                 ON CONFLICT (identity) DO UPDATE SET sharing = EXCLUDED.sharing, updated_at = now()
                 WHERE ${table}.sharing IS DISTINCT FROM EXCLUDED.sharing`,
                [names, values],
            );
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    /**
     * Always true: every deployment has the migration-0127 session identity columns. Kept for the SessionCatalog
     * interface, where another store may still answer false (then every session is managed).
     */
    identitySchemaAvailable(): boolean {
        return true;
    }

    private _workflowStore: WorkflowStore | null = null;

    workflowStore(): WorkflowStore {
        this._workflowStore ??= new WorkflowStore(this.pool, this.sql.schema, { noticeLockPool: () => this.workflowNoticeLockPool() });
        return this._workflowStore;
    }

    /** Made at the first use. It outlives close(), because an extension can keep its storage: idle connections end by themselves. */
    private extensionStoragePool: Promise<any> | null = null;

    /** @internal The private storage of one extension. Give it to nobody but that extension. */
    openExtensionStorage(extension: string): ExtensionStorage {
        return createPgExtensionStorage(() => {
            this.extensionStoragePool ??= (async () => {
                const { default: pg } = await import("pg");
                const pool = new pg.Pool({ ...this.listenConfig, ...EXTENSION_STORAGE_POOL });
                pool.on("error", (err: Error) => {
                    console.error("[cms] extension storage pool idle client error (non-fatal):", err.message);
                });
                return pool;
            })();
            return this.extensionStoragePool;
        }, this.sql.schema, extension);
    }

    /** @internal Only for a process that opened a storage and ends (openToolsSandboxProviderStorage). */
    async closeExtensionStorage(): Promise<void> {
        const pool = await this.extensionStoragePool;
        this.extensionStoragePool = null;
        await pool?.end();
    }

    /** The workflow run notice lock's own small pool (E3-R2), made at its first use with this pool's connection settings. */
    private noticeLockPool: Promise<any> | null = null;
    /** Set by close (E3b verification, B-L2): no lock pool is made, and no lock connection is borrowed, after it. */
    private closing = false;

    private workflowNoticeLockPool(): Promise<any> {
        if (this.closing) return Promise.reject(new Error("The session catalog is closed."));
        const settings = this.listenConfig;
        if (!settings) return Promise.resolve(this.pool);
        this.noticeLockPool ??= (async () => {
            const { default: pg } = await import("pg");
            // A close that began while pg was loading: no pool is made.
            if (this.closing) throw new Error("The session catalog is closed.");
            const configured = Number.parseInt(process.env.PILOTSWARM_WORKER_CONCURRENCY ?? "", 10);
            const concurrency = Number.isFinite(configured) && configured > 0 ? configured : 2;
            const pool = new pg.Pool({
                application_name: "pilotswarm-workflow-notice-lock",
                ...settings,
                max: concurrency + 1,
                idleTimeoutMillis: 5_000,
                connectionTimeoutMillis: 10_000,
            });
            pool.on("error", (err: Error) => {
                console.error("[cms] workflow notice lock pool idle client error (non-fatal):", err.message);
            });
            return pool;
        })();
        return this.noticeLockPool;
    }

    /**
     * S2RT-F3: the session's running children as the shared budget counts them (child-budget.ts), outside any transaction: a
     * quick answer before a creation, which checks again under its lock. `excluding`: a child not to count.
     */
    async countBudgetChildren(parentSessionId: string, excluding = ""): Promise<number> {
        const { rows } = await this.pool.query(childBudgetCountSql(`"${this.sql.schema}"`), [parentSessionId, excluding]);
        return Number(rows[0]?.n ?? 0);
    }

    /**
     * S2RT-F3: in a creation's transaction, lock the parent's row exclusively, then refuse the creation when the parent's
     * budget is full (an existing row is a retry: its slot is already its own). Throws an Error with code CHILD_LIMIT.
     */
    async requireChildBudgetLocked(client: import("pg").PoolClient, parentSessionId: string, childSessionId: string, max: number): Promise<void> {
        await client.query(`SELECT 1 FROM "${this.sql.schema}".sessions WHERE session_id = $1 FOR NO KEY UPDATE`, [parentSessionId]);
        const existing = await client.query(`SELECT 1 FROM "${this.sql.schema}".sessions WHERE session_id = $1`, [childSessionId]);
        if (existing.rows[0]) return;
        const { rows } = await client.query(childBudgetCountSql(`"${this.sql.schema}"`), [parentSessionId, childSessionId]);
        const count = Number(rows[0]?.n ?? 0);
        if (count >= max) {
            throw Object.assign(new Error(childBudgetWords(count, max)), { code: "CHILD_LIMIT", details: { running: count, max } });
        }
    }

    /**
     * Review DR-02: lock a child's parent row before the child is created, and refuse (PARENT_DELETED) when it is deleted,
     * read after the lock wait, or has no row at all. `exclusive`: FOR NO KEY UPDATE (the lock a later step of the same
     * transaction takes on it), else FOR SHARE.
     */
    private async lockLiveParent(client: import("pg").PoolClient, parentSessionId: string, exclusive: boolean): Promise<void> {
        const { rows } = await client.query(
            `SELECT deleted_at FROM "${this.sql.schema}".sessions WHERE session_id = $1 FOR ${exclusive ? "NO KEY UPDATE" : "SHARE"}`, [parentSessionId]);
        if (rows[0] && rows[0].deleted_at !== null) {
            throw Object.assign(new Error(`The parent session ${parentSessionId.slice(0, 8)} was deleted; no session is created under it.`),
                { code: PARENT_DELETED, status: 409 });
        }
        // A parent that does not exist creates nothing: the child would otherwise become a root that no bind check admitted.
        if (!rows[0]) {
            throw Object.assign(new Error(`The parent session ${parentSessionId.slice(0, 8)} does not exist; no session is created under it.`),
                { code: PARENT_DELETED, status: 409 });
        }
    }

    /**
     * Under the parent's lock (lockLiveParent), before the child is inserted: the live parent row, the parent's stored run
     * and the spawn's expected binding must agree on the identity name, mode and user, the tree root and the owner.
     * Anything else (a missing run, a run of another session, a changed or missing owner of an owner-bound tree) throws
     * IDENTITY_STEP_MISMATCH and the claim is rolled back: no child row, and so no run and no queued work.
     */
    private async requireSpawnBindingLocked(client: import("pg").PoolClient, parentSessionId: string, expected: WorkflowSpawnBinding): Promise<void> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await client.query(
            `SELECT p.identity, p.identity_binding, p.identity_provider, p.identity_subject, COALESCE(p.root_session_id, p.session_id) AS root,
                    u.provider AS owner_provider, u.subject AS owner_subject,
                    r.workflow_session_id AS run_session, r.identity AS run_identity, r.identity_binding AS run_binding,
                    r.identity_provider AS run_provider, r.identity_subject AS run_subject
               FROM ${s}.sessions p
               LEFT JOIN ${s}.session_owners so ON so.session_id = p.session_id
               LEFT JOIN ${s}.users u ON u.user_id = so.user_id
               LEFT JOIN ${s}.workflow_runs r ON r.run_id = $2
              WHERE p.session_id = $1`, [parentSessionId, expected.runId]);
        const live = rows[0];
        const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
        const liveOwner = live?.owner_provider && live?.owner_subject ? { provider: live.owner_provider, subject: live.owner_subject } : null;
        // One lookup by the persisted name and pin: an unresolved parent is refused, never treated as reachable.
        const bound = live ? registeredByPin(live.identity, live.identity_binding) : null;
        const ownerBound = bound?.ownerBound === true;
        const mismatch = !live || !bound
            || live.run_session !== parentSessionId
            || !same(live.run_identity, live.identity) || !same(live.run_provider, live.identity_provider) || !same(live.run_subject, live.identity_subject)
            || !same(live.run_binding, live.identity_binding) || !same(live.identity_binding, expected.identityBinding)
            || !same(live.identity, expected.identity) || !same(compatIdentityMode(live.identity, live.identity_binding), expected.identityMode)
            || !same(live.identity_provider, expected.identityProvider) || !same(live.identity_subject, expected.identitySubject)
            || live.root !== expected.rootSessionId
            || (ownerBound && (!liveOwner || !expected.owner))
            || (liveOwner !== null && (!expected.owner || liveOwner.provider !== expected.owner.provider || liveOwner.subject !== expected.owner.subject));
        if (mismatch) {
            throw Object.assign(new Error(`The parent Workflow ${parentSessionId.slice(0, 8)} is not the identity, tree and owner its run `
                + "recorded; no child Workflow is created under it."), { code: SPAWN_IDENTITY_MISMATCH, status: 409 });
        }
    }

    /**
     * Row 13 (R13-G1): under the parent's lock (taken first) and then the row's own FOR UPDATE, before any write: an existing live row with a Workflow
     * agent step's id must be that Workflow's child, with its identity name, provider binding and owner pair, and its tree
     * root when the tree is owner-bound. Otherwise IDENTITY_STEP_MISMATCH and the transaction is rolled back: another
     * session's row, creation config and events are never touched, and nothing is sent to it. No row: the insert inherits.
     */
    private async requireWorkflowStepRowLocked(client: import("pg").PoolClient, sessionId: string, parentSessionId: string): Promise<void> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await client.query(
            `SELECT c.parent_session_id, c.deleted_at, c.identity, c.identity_binding, c.identity_provider, c.identity_subject,
                    COALESCE(c.root_session_id, c.session_id) AS root,
                    p.identity AS p_identity, p.identity_binding AS p_binding, p.identity_provider AS p_provider,
                    p.identity_subject AS p_subject, COALESCE(p.root_session_id, p.session_id) AS p_root
               FROM ${s}.sessions c JOIN ${s}.sessions p ON p.session_id = $2
              WHERE c.session_id = $1
                FOR UPDATE OF c`, [sessionId, parentSessionId]);
        const row = rows[0];
        if (!row || row.deleted_at) return;
        const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
        if (row.parent_session_id === parentSessionId && same(row.identity, row.p_identity) && same(row.identity_binding, row.p_binding)
            && same(row.identity_provider, row.p_provider) && same(row.identity_subject, row.p_subject)
            && (row.p_provider === null || row.root === row.p_root)) {
            return;
        }
        throw new IdentitySessionError(
            `Spawn under refused: session ${sessionId} is not an agent step of Workflow ${parentSessionId} in its identity tree.`,
            SPAWN_IDENTITY_MISMATCH, 403);
    }

    private async requireSpawnedRowLocked(client: import("pg").PoolClient, sessionId: string, parentSessionId: string,
        expected: WorkflowSpawnBinding): Promise<void> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await client.query(
            `SELECT c.parent_session_id, c.identity, c.identity_binding, c.identity_provider, c.identity_subject,
                    COALESCE(c.root_session_id, c.session_id) AS root, u.provider AS owner_provider, u.subject AS owner_subject
               FROM ${s}.sessions c
               LEFT JOIN ${s}.session_owners so ON so.session_id = c.session_id
               LEFT JOIN ${s}.users u ON u.user_id = so.user_id
              WHERE c.session_id = $1`, [sessionId]);
        const row = rows[0];
        const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
        const bound = row ? registeredByPin(row.identity, row.identity_binding) : null;
        const ownerBound = bound?.ownerBound === true;
        const mismatch = !row || !bound
            || row.parent_session_id !== parentSessionId
            || !same(row.identity_binding, expected.identityBinding)
            || !same(row.identity, expected.identity) || !same(compatIdentityMode(row.identity, row.identity_binding), expected.identityMode)
            || !same(row.identity_provider, expected.identityProvider) || !same(row.identity_subject, expected.identitySubject)
            || (ownerBound && (row.root !== expected.rootSessionId || !expected.owner
                || row.owner_provider !== expected.owner.provider || row.owner_subject !== expected.owner.subject));
        if (mismatch) {
            throw Object.assign(new Error(`Session ${sessionId.slice(0, 8)} was not stored as a child of ${parentSessionId.slice(0, 8)} in its `
                + "identity tree; it is not created."), { code: SPAWN_IDENTITY_MISMATCH, status: 409 });
        }
    }

    /** Same parent lock as lockLiveParent plus joined ToolsSandbox binding in the same single SQL statement. */
    private async lockLiveParentWithSandboxBinding(
        client: import("pg").PoolClient,
        parentSessionId: string,
        exclusive: boolean,
    ): Promise<{
        existed: boolean;
        kind: "null" | "dedicated" | "shared" | null;
        sandboxId: string | null;
        providerId: string | null;
        profileId: string | null;
        profileRevision: string | null;
        profileSnapshot: ToolsSandboxProfileSnapshot | null;
    }> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await client.query(
            `SELECT s.deleted_at,
                    b.kind AS parent_kind,
                    b.sandbox_id AS parent_sandbox_id,
                    sb.provider_id AS parent_provider_id,
                    sb.profile_id AS parent_profile_id,
                    sb.profile_revision AS parent_profile_revision,
                    sb.profile_snapshot AS parent_profile_snapshot
               FROM ${s}.sessions s
               LEFT JOIN ${s}.session_sandbox_bindings b
                 ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
               LEFT JOIN ${s}.tools_sandboxes sb
                 ON sb.sandbox_id = b.sandbox_id
              WHERE s.session_id = $1
              FOR ${exclusive ? "NO KEY UPDATE" : "SHARE"} OF s`,
            [parentSessionId],
        );
        if (rows[0] && rows[0].deleted_at !== null) {
            throw Object.assign(new Error(`The parent session ${parentSessionId.slice(0, 8)} was deleted; no session is created under it.`),
                { code: PARENT_DELETED, status: 409 });
        }
        const row = rows[0];
        if (!row) {
            return {
                existed: false,
                kind: null,
                sandboxId: null,
                providerId: null,
                profileId: null,
                profileRevision: null,
                profileSnapshot: null,
            };
        }
        const kind = row.parent_kind === "null" || row.parent_kind === "dedicated" || row.parent_kind === "shared"
            ? row.parent_kind
            : null;
        return {
            existed: true,
            kind,
            sandboxId: row.parent_sandbox_id ?? null,
            providerId: row.parent_provider_id ?? null,
            profileId: row.parent_profile_id ?? null,
            profileRevision: row.parent_profile_revision ?? null,
            profileSnapshot: row.parent_profile_snapshot ?? null,
        };
    }

    async createWorkflowSession(sessionId: string, opts: {
        parentSessionId: string | null;
        owner: SessionOwnerInfo | null;
        creationConfig: Record<string, unknown>;
        afterClaim?: (client: import("pg").PoolClient) => Promise<void>;
        service?: { kind: string; of: string | null } | null;
        toolsSandbox?: ToolsSandboxSelection;
        resolvedToolsSandboxProfile?: ResolvedToolsSandboxProfileRef | null;
        expectedParent?: WorkflowSpawnBinding | null;
        /** A parentless Workflow root's exact name and verified pin from its create boundary; a child passes none. */
        identity?: { identityId: string; identityPin: string } | null;
    }): Promise<{ created: boolean }> {
        // A spawn without its parent is never a root: no bind check admitted one.
        if (opts.expectedParent && !opts.parentSessionId) {
            throw Object.assign(new Error("A spawned Workflow names no parent; no session is created."), { code: SPAWN_IDENTITY_MISMATCH, status: 409 });
        }
        const rootName = typeof opts.identity?.identityId === "string" && IDENTITY_ID_PATTERN.test(opts.identity.identityId) ? opts.identity.identityId : null;
        const rootKey = typeof opts.identity?.identityPin === "string" && opts.identity.identityPin ? opts.identity.identityPin : null;
        if (opts.identity != null && !rootName) throw identityBindError(IDENTITY_SELECTOR_INVALID);
        // BC14: no default at storage; a root without a binding that binds in the sealed registry is refused before BEGIN.
        requireStoredBinding(opts.parentSessionId ? null : sessionId, rootName, rootKey, opts.identity?.identityPin);
        const client = await this.pool.connect();
        let released = false;
        try {
            // Review SDK3-F2: the version check after the claim (afterClaim) takes its lock, then reads what an earlier
            // holder committed: that needs a new snapshot per statement, whatever the connection's default isolation.
            await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
            // Review DR-02: the parent first, as createSession does (FOR NO KEY UPDATE when afterClaim may take that lock).
            if (opts.parentSessionId) await this.lockLiveParent(client, opts.parentSessionId, Boolean(opts.afterClaim) || Boolean(opts.expectedParent));
            if (opts.expectedParent && opts.parentSessionId) await this.requireSpawnBindingLocked(client, opts.parentSessionId, opts.expectedParent);
            // The root's name and pin from its boundary, read by the 0127 trigger for exactly this id. A child
            // inherits; a child that names a pair is compared with its parent's in the trigger.
            if (rootName) await client.query("SELECT set_config($1, $2, true)", [IDENTITY_NAME_GUC, `${rootName}\x1f${sessionId}`]);
            if (rootKey) await client.query("SELECT set_config($1, $2, true)", [IDENTITY_BINDING_GUC, `${sessionId}\x1f${rootKey}`]);
            const s = `"${this.sql.schema}"`;
            // Fold parent sandbox binding read into the claim CTE so Workflow children
            // under a Worker parent execute ZERO extra SQL queries against main while failing
            // closed in SQL on missing parent row or missing binding. The join refuses a detached parent.
            const { rows } = await client.query(
                `WITH claim AS (
                     SELECT ${s}.cms_create_workflow_session($1, $2, $3::jsonb) AS created
                 )
                 SELECT c.created,
                        CASE
                            WHEN NOT c.created OR $2::text IS NULL THEN NULL
                            WHEN ps.session_id IS NULL OR pb.kind IS NULL THEN 'SANDBOX_BINDING_MISSING'
                            ELSE NULL
                        END AS parent_binding_error,
                        pb.kind AS parent_kind,
                        pb.sandbox_id AS parent_sandbox_id,
                        psb.provider_id AS parent_provider_id,
                        psb.profile_id AS parent_profile_id,
                        psb.profile_revision AS parent_profile_revision,
                        psb.profile_snapshot AS parent_profile_snapshot
                   FROM claim c
                   LEFT JOIN ${s}.sessions ps ON c.created AND $2::text IS NOT NULL AND ps.session_id = $2
                   LEFT JOIN ${s}.session_sandbox_bindings pb
                     ON pb.session_id = ps.session_id AND pb.lifetime_id = ps.lifetime_id
                   LEFT JOIN ${s}.tools_sandboxes psb
                     ON psb.sandbox_id = pb.sandbox_id`,
                [sessionId, opts.parentSessionId, JSON.stringify(opts.creationConfig)],
            );
            if (rootName) await client.query("SELECT set_config($1, '', true)", [IDENTITY_NAME_GUC]);
            if (rootKey) await client.query("SELECT set_config($1, '', true)", [IDENTITY_BINDING_GUC]);
            const claimRow = rows[0];
            if (claimRow?.created !== true) {
                await client.query("ROLLBACK");
                return { created: false };
            }
            if (opts.toolsSandbox === undefined && claimRow.parent_binding_error === "SANDBOX_BINDING_MISSING") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Parent session "${opts.parentSessionId}" is missing its durable sandbox binding.`,
                });
            }
            // A throw here is caught below: the claim is rolled back.
            if (opts.afterClaim) await opts.afterClaim(client);
            // Stage 2.2: an agent's test bench is a service session from its first commit, so no list ever shows it.
            if (opts.service?.kind) {
                await client.query(`UPDATE ${s}.sessions SET service_kind = $2, service_of = $3 WHERE session_id = $1`,
                    [sessionId, opts.service.kind, opts.service.of ?? null]);
            }
            if (opts.owner?.provider && opts.owner?.subject) {
                await client.query(
                    `SELECT ${this.sql.fn.setSessionOwner}($1, $2, $3, $4, $5)`,
                    [sessionId, opts.owner.provider, opts.owner.subject, opts.owner.email ?? null, opts.owner.displayName ?? null],
                );
            } else if (opts.parentSessionId) {
                await client.query(`SELECT ${this.sql.fn.inheritSessionOwner}($1, $2)`, [sessionId, opts.parentSessionId]);
            }
            // The post-create check, before the claim commits: the row as stored is a child of the locked parent with the
            // binding its run recorded. Otherwise the whole claim is rolled back (the catch below): nothing of it stays.
            if (opts.expectedParent && opts.parentSessionId) await this.requireSpawnedRowLocked(client, sessionId, opts.parentSessionId, opts.expectedParent);
            const needsChildLifetime =
                (opts.toolsSandbox !== undefined && validateToolsSandboxSelection(opts.toolsSandbox).kind !== "null")
                || (opts.toolsSandbox === undefined && Boolean(opts.parentSessionId)
                    && (claimRow.parent_kind === "dedicated" || claimRow.parent_kind === "shared"));
            // For managed Workflow sessions (dedicated/shared), reject reserved provider
            // dependency extra folder names inside the claim transaction so Start refuses cleanly
            // with WORKSPACE_PATH_INVALID (pure function; 0 extra queries for Worker Workflows).
            const namedWorkspace = (opts.creationConfig as any)?.workflowWorkspace?.workspace
                ?? (opts.creationConfig as any)?.workspace
                ?? null;
            if (needsChildLifetime) {
                if (namedWorkspace && typeof namedWorkspace === "object") {
                    const managedExtra = validateManagedWorkspaceExtraNames(namedWorkspace);
                    if (!managedExtra.ok) {
                        throw Object.assign(new Error(`${managedExtra.code}: ${managedExtra.message}`), {
                            code: managedExtra.code,
                            status: 400,
                            expose: true,
                        });
                    }
                }
            }
            let childLifetimeId: string | null = null;
            if (needsChildLifetime) {
                const { rows: [ltRow] } = await client.query(
                    `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`,
                    [sessionId],
                );
                childLifetimeId = ltRow?.lifetime_id ?? null;
            }
            if (opts.toolsSandbox !== undefined) {
                const wfSelection = validateToolsSandboxSelection(opts.toolsSandbox);
                if (wfSelection.kind === "null"
                    && opts.parentSessionId
                    && (claimRow.parent_kind === "dedicated" || claimRow.parent_kind === "shared")) {
                    // Never commit a Worker ('null') Workflow child under a managed parent.
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: `Workflow child session "${sessionId}" cannot override toolsSandbox to Worker (null) under managed parent "${opts.parentSessionId}".`,
                    });
                }
                if (wfSelection.kind !== "null") {
                    if (!childLifetimeId) {
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: `Workflow session "${sessionId}" has no lifetime_id.`,
                        });
                    }
                    if (!isValidToolsSandboxIdentifier(sessionId)) {
                        throw new ToolsSandboxError({
                            code: "INVALID_INPUT",
                            retryable: false,
                            message: `Managed Workflow sessionId "${sessionId}" does not satisfy the ToolsSandbox identifier rule.`,
                        });
                    }
                    // Replace the default 'null' row inserted by cms_create_workflow_session atomically before COMMIT.
                    await client.query(
                        `DELETE FROM ${s}.session_sandbox_bindings
                          WHERE session_id = $1 AND lifetime_id = $2 AND kind = 'null'`,
                        [sessionId, childLifetimeId],
                    );
                    if (wfSelection.kind === "dedicated") {
                        const rp = opts.resolvedToolsSandboxProfile;
                        if (!rp || !isValidToolsSandboxIdentifier(rp.providerId)
                            || !isValidToolsSandboxIdentifier(rp.profileId)
                            || !isValidToolsSandboxIdentifier(rp.profileRevision)) {
                            throw new ToolsSandboxProviderError({
                                code: "PROFILE_UNAVAILABLE",
                                retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.PROFILE_UNAVAILABLE,
                                message: `Resolved ToolsSandbox profile is required for dedicated workflow profile "${wfSelection.profileId}".`,
                            });
                        }
                        const ownerRow = await this.resolveSessionOwnerInTx(client, sessionId, opts.owner ?? null);
                        const ownerId = canonicalToolsSandboxOwnerId(ownerRow);
                        const sandboxId = `sbx-${randomUUID()}`;
                        const reservationKey = generateToolsSandboxReservationKey();
                        await client.query(
                            `INSERT INTO ${s}.tools_sandboxes
                                (sandbox_id, owner_id, owner_provider, owner_subject, lifetime, name,
                                 provider_id, profile_id, profile_revision, profile_snapshot, reservation_key, compute_state, version)
                             VALUES ($1, $2, $3, $4, 'dedicated', NULL, $5, $6, $7, $8::jsonb, $9, 'stopped', 1)`,
                            [
                                sandboxId, ownerId, ownerRow?.provider ?? null, ownerRow?.subject ?? null,
                                rp.providerId, rp.profileId, rp.profileRevision,
                                rp.profileSnapshot ? JSON.stringify(rp.profileSnapshot) : null,
                                reservationKey,
                            ],
                        );
                        await client.query(
                            `INSERT INTO ${s}.session_sandbox_bindings
                                (session_id, lifetime_id, kind, sandbox_id, effective_grants, working_directory, membership_state)
                             VALUES ($1, $2, 'dedicated', $3, '{}'::jsonb, NULL, 'active')`,
                            [sessionId, childLifetimeId, sandboxId],
                        );
                    } else {
                        const ownerRow = await this.resolveSessionOwnerInTx(client, sessionId, opts.owner ?? null);
                        const ownerId = canonicalToolsSandboxOwnerId(ownerRow);
                        await this.joinSharedSandboxInTx(client, {
                            sandboxId: wfSelection.sandboxId,
                            sessionId,
                            lifetimeId: childLifetimeId,
                            ownerId,
                            effectiveGrants: null,
                            workingDirectory: null,
                            workspaceSpec: namedWorkspace,
                        });
                    }
                }
            } else if (opts.parentSessionId && claimRow.parent_kind === "dedicated") {
                if (!childLifetimeId || !claimRow.parent_provider_id || !claimRow.parent_profile_id || !claimRow.parent_profile_revision) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Parent session "${opts.parentSessionId}" dedicated sandbox record is missing.`,
                    });
                }
                if (!isValidToolsSandboxIdentifier(sessionId)) {
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: `Managed Workflow sessionId "${sessionId}" does not satisfy the ToolsSandbox identifier rule.`,
                    });
                }
                const ownerRow = await this.resolveSessionOwnerInTx(client, sessionId, opts.owner ?? null);
                const ownerId = canonicalToolsSandboxOwnerId(ownerRow);
                const newSandboxId = `sbx-${randomUUID()}`;
                const reservationKey = generateToolsSandboxReservationKey();
                await client.query(
                    `DELETE FROM ${s}.session_sandbox_bindings WHERE session_id = $1 AND lifetime_id = $2`,
                    [sessionId, childLifetimeId],
                );
                await client.query(
                    `INSERT INTO ${s}.tools_sandboxes
                        (sandbox_id, owner_id, owner_provider, owner_subject, lifetime, name,
                         provider_id, profile_id, profile_revision, profile_snapshot, reservation_key, compute_state, version)
                     VALUES ($1, $2, $3, $4, 'dedicated', NULL, $5, $6, $7, $8::jsonb, $9, 'stopped', 1)`,
                    [
                        newSandboxId,
                        ownerId,
                        ownerRow?.provider ?? null,
                        ownerRow?.subject ?? null,
                        claimRow.parent_provider_id,
                        claimRow.parent_profile_id,
                        claimRow.parent_profile_revision,
                        claimRow.parent_profile_snapshot ? JSON.stringify(claimRow.parent_profile_snapshot) : null,
                        reservationKey,
                    ],
                );
                await client.query(
                    `INSERT INTO ${s}.session_sandbox_bindings
                        (session_id, lifetime_id, kind, sandbox_id, effective_grants, working_directory, membership_state)
                     VALUES ($1, $2, 'dedicated', $3, '{}'::jsonb, NULL, 'active')`,
                    [sessionId, childLifetimeId, newSandboxId],
                );
            } else if (opts.parentSessionId && claimRow.parent_kind === "shared") {
                if (!childLifetimeId || !claimRow.parent_sandbox_id) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Parent session "${opts.parentSessionId}" shared sandbox binding is missing sandbox_id.`,
                    });
                }
                if (!isValidToolsSandboxIdentifier(sessionId)) {
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: `Managed Workflow sessionId "${sessionId}" does not satisfy the ToolsSandbox identifier rule.`,
                    });
                }
                const ownerRow = await this.resolveSessionOwnerInTx(client, sessionId, opts.owner ?? null);
                const ownerId = canonicalToolsSandboxOwnerId(ownerRow);
                await client.query(
                    `DELETE FROM ${s}.session_sandbox_bindings WHERE session_id = $1 AND lifetime_id = $2`,
                    [sessionId, childLifetimeId],
                );
                await this.joinSharedSandboxInTx(client, {
                    sandboxId: claimRow.parent_sandbox_id,
                    sessionId,
                    lifetimeId: childLifetimeId,
                    ownerId,
                    workspaceSpec: namedWorkspace,
                });
            }
            await client.query("COMMIT");
            return { created: true };
        } catch (err) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                released = true;
                client.release(rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)));
            }
            if (isIdentitySessionRefusal(err)) rethrowIdentityError(err);
            throw err;
        } finally {
            if (!released) client.release();
        }
    }

    // ── Writes ───────────────────────────────────────────────

    // TLA+: docs/formal/workflow/resurrection/SessionResurrection.tla T1LockX, T1Commit, T3Commit, T5CreateX
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CreateDedicatedSession
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla RestoreDedicatedSession
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CommitStartSession
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla NewLifetime
    async createSession(sessionId: string, opts?: {
        sessionKind?: import("./types.js").SessionKind;
        model?: string;
        reasoningEffort?: string;
        contextTier?: string | null;
        modelResolutionSource?: string;
        parentSessionId?: string;
        isSystem?: boolean;
        agentId?: string;
        splash?: string;
        splashMobile?: string;
        groupId?: string | null;
        owner?: SessionOwnerInfo | null;
        visibility?: SessionVisibility | null;
        /** Service sessions (tree-scoped machinery, e.g. the regen distiller). */
        serviceKind?: string | null;
        serviceOf?: string | null;
        /**
         * The session's full serializable creation config (migration 0072).
         * Durable so the orchestration start — which can run on a DIFFERENT
         * process than the create — rebuilds the exact config instead of an
         * empty one. Read back only via getSessionCreationConfig, never
         * through the shared getSession row (viewers must not see it).
         */
        creationConfig?: Record<string, unknown> | null;
        /**
         * Stage 2 review S2RT-F3: a sub-agent that counts toward its parent's budget of running children (spawn_agent). The
         * parent's row is locked exclusively and the budget counted (child-budget.ts) in this creation's transaction; a
         * full budget refuses the creation (code CHILD_LIMIT) and makes nothing. A row that already exists (a retry) is not
         * counted again.
         */
        childBudget?: { max: number } | null;
        /** Review DRR-1: refuse a deleted row (SESSION_DELETED) instead of reviving it; see the interface. */
        refuseDeleted?: boolean;
        /** ToolsSandbox placement persisted atomically with the session (migration 0115). */
        toolsSandbox?: ToolsSandboxSelection;
        /** Resolved pinned profile required when toolsSandbox.kind === "dedicated". */
        resolvedToolsSandboxProfile?: ResolvedToolsSandboxProfileRef | null;
        /** Optional effective grants persisted on session_sandbox_bindings. */
        toolsSandboxEffectiveGrants?: Record<string, unknown> | null;
        /** Optional initial member working directory inside authorized folders. */
        toolsSandboxWorkingDirectory?: ToolsSandboxDirectory | null;
        /** Optional requested workspace spec validated against retained shared sandbox (WORKSPACE_MISMATCH). */
        toolsSandboxWorkspaceSpec?: Record<string, unknown> | null;
        /** Resolve user/deployment defaults fresh inside the create SQL statement (no extra round trip). */
        resolveToolsSandboxDefault?: boolean;
        /** Inherit parent binding inside lockLiveParent (no extra round trip). */
        inheritParentToolsSandbox?: boolean;
        /** Refuse managed parent binding inside lockLiveParent (used by cold system child spawns). */
        toolsSandboxRefuseManagedParent?: boolean;
        /** Refuse a dedicated or shared binding: its folders can never be used in a sandbox (the message says why). */
        toolsSandboxFolderRefusal?: Pick<import("./tools-sandbox.js").WorkspaceSandboxRefusal, "code" | "message">;
        /** Refuse a dedicated or shared binding: the workspace names a sub-folder of the owner's home. */
        toolsSandboxRefuseHomeSubFolder?: boolean;
        /** Refuse a dedicated or shared binding as retryable: the owner's home could not be read (the message says why). */
        toolsSandboxHomeFolderUnverified?: string;
        /** The `dedicated` default the caller expects; another one rolls back with ToolsSandboxDefaultNotPrepared. */
        preparedToolsSandboxDefault?: PreparedToolsSandboxDefault;
        /** Row 13: a Workflow agent step; see the interface. */
        workflowStep?: boolean;
        /** Identity sessions (migration 0127); see the interface. */
        identityMode?: SessionIdentityMode;
        /** The registered identity a new root binds to (migration 0127); resolved and bind-checked by the caller. */
        identityId?: string | null;
        /**
         * The verified provider pin of `identityId` (migration 0127), from the create boundary (rootIdentityBinding). A
         * root needs both, and they must bind in the sealed registry; storage never defaults either. A child passes
         * neither (it inherits); a child that passes a pair must match its parent's (the triggers refuse otherwise).
         */
        identityPin?: string | null;
        /** The create boundary's proof that it bind-checked `identityId` for this root (admitIdentityRoot). */
        identityAdmission?: unknown;
        /**
         * An explicit trusted bootstrap: a platform-owned writer that creates an owner-bound root without the create
         * boundary (never set from a request). Only for an owner-bound parentless create.
         */
        trustedBootstrap?: boolean;
        /** Requirement 16 (migration 0127); see the interface. */
        identityBindContext?: { surface: string; personSignedIn: boolean } | null;
    }): Promise<void> {
        const identityOwner = opts?.identityMode === "user" ? assertIdentityRootRequest(sessionId, opts, this) : null;
        const identityName = typeof opts?.identityId === "string" && IDENTITY_ID_PATTERN.test(opts.identityId) ? opts.identityId : null;
        if (opts?.identityId != null && !identityName) throw identityBindError(IDENTITY_SELECTOR_INVALID);
        assertAdmittedRoot(sessionId, opts ?? {}, identityName);
        // BC14 (Architect/Security ruling): storage never defaults. A root carries its exact registered name and the matching
        // built-in pin from its create boundary, or it is refused here, before any write or enqueue (a lost or wrong named
        // selection included). Children inherit their root's in the triggers.
        const identityPin = typeof opts?.identityPin === "string" && opts.identityPin ? opts.identityPin : null;
        requireStoredBinding(opts?.parentSessionId ? null : sessionId, identityName, identityPin, opts?.identityPin);
        const writeName = identityName;
        const bindContext = !opts?.parentSessionId && opts?.identityBindContext ? storedPickerContext(opts.identityBindContext) : null;
        if (!opts?.parentSessionId && opts?.identityBindContext && !bindContext) throw identityBindError(IDENTITY_SELECTOR_INVALID);
        const explicitSelection: ToolsSandboxSelection | undefined = opts?.toolsSandbox !== undefined
            ? validateToolsSandboxSelection(opts.toolsSandbox)
            : undefined;
        if (explicitSelection?.kind === "dedicated") {
            const rp = opts?.resolvedToolsSandboxProfile;
            if (!rp || !isValidToolsSandboxIdentifier(rp.providerId)
                || !isValidToolsSandboxIdentifier(rp.profileId)
                || !isValidToolsSandboxIdentifier(rp.profileRevision)
                || rp.profileId !== explicitSelection.profileId) {
                throw new ToolsSandboxProviderError({
                    code: "PROFILE_UNAVAILABLE",
                    retryable: false,
                    message: `Resolved ToolsSandbox profile is required for dedicated profile "${explicitSelection.profileId}".`,
                });
            }
        }
        // A sandbox never runs as the owner; the trigger of migration 0131 is the backstop.
        if (identityOwner && explicitSelection && explicitSelection.kind !== "null") throw ownerBoundSandboxRefusal();
        const explicitGroupId = typeof opts?.groupId === "string" && opts.groupId.trim()
            ? opts.groupId.trim()
            : null;
        // A 42883 mid-transaction aborts it, so probe the newer overloads'
        // existence up front (once) instead of catch-and-retry inside BEGIN.
        const useVisibilityCreate = await this.supportsVisibilityCreate();
        // This too, before the transaction has its connection: creations that start together would each hold one and wait
        // for another, until the pool's connection timeout.
        const supportsCreationConfig = await this.supportsCreationConfig();
        const useCreationConfig = Boolean(opts?.creationConfig) && supportsCreationConfig;
        const useSplashMobileCreate = !useVisibilityCreate && Boolean(opts?.splashMobile) && await this.supportsSplashMobileCreate();
        const providerModel = opts?.model ?? null;
        const validateProviderModel = Boolean(providerModel && opts?.modelResolutionSource)
            && await this.supportsProviderSessionModelValidation();
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
            if (opts?.refuseDeleted) {
                // Review DR2-002: creates of the same id with refuseDeleted take turns (a transaction-scoped advisory lock on
                // the id), so one that found no row cannot run its upsert after another created the row and a person
                // deleted it: it reads the tombstone after the other commits. A row lock alone locks nothing when the row
                // is absent. Other creates are unchanged.
                await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`pilotswarm:create-session:${sessionId}`]);
            }
            // Review DR-02: the parent first (before the child's own row: the parent-first order of every session lock), then
            // its deletion is read after any wait: a delete that committed first refuses the child (PARENT_DELETED), and the
            // Sweeper's delete, which locks the parent too, cannot miss a child created while it runs. FOR NO KEY UPDATE when
            // the child budget will take that lock (no upgrade from SHARE), FOR SHARE otherwise.
            const parentLockInfo = opts?.parentSessionId
                ? await this.lockLiveParentWithSandboxBinding(client, opts.parentSessionId, Boolean(opts.childBudget && !opts.isSystem))
                : null;
            if (opts?.parentSessionId && opts.owner?.provider && opts.owner?.subject) {
                // A child of an identity session inherits that identity (trigger); a different owner is refused.
                const { rows } = await client.query(
                    `SELECT identity, identity_binding, identity_provider, identity_subject FROM "${this.sql.schema}".sessions WHERE session_id = $1`,
                    [opts.parentSessionId]);
                const parent = rows[0];
                // Owner-bound by the registry's entry for the persisted name and pin; an unresolved parent is private.
                if (parent && (registeredByPin(parent.identity, parent.identity_binding)?.ownerBound ?? true)
                    && (parent.identity_provider !== String(opts.owner.provider).trim()
                        || parent.identity_subject !== String(opts.owner.subject).trim())) {
                    throw new IdentitySessionError(
                        `Create refused: session ${opts.parentSessionId} is an identity session; only its owner can create children under it.`);
                }
            }
            // Row 13 lock order: the id's advisory lock (refuseDeleted, which every agent step sets), the parent
            // (lockLiveParent above), then this step row FOR UPDATE, before any write in this transaction (the create
            // procedure, creation config, model columns), so a refusal writes nothing and nothing is sent or recorded. A
            // missing row is not locked here; the check runs again on the stored row right after the create procedure.
            if (opts?.workflowStep && opts.parentSessionId) await this.requireWorkflowStepRowLocked(client, sessionId, opts.parentSessionId);
            if (opts?.refuseDeleted) {
                // Review DRR-1: the row is locked first, so a deletion either committed before (refused here) or waits for
                // this creation and applies after it; a deleted row is never revived by cms_create_session's upsert.
                const { rows } = await client.query(
                    `SELECT deleted_at FROM "${this.sql.schema}".sessions WHERE session_id = $1 FOR UPDATE`, [sessionId]);
                if (rows[0]?.deleted_at) {
                    await client.query("ROLLBACK");
                    throw Object.assign(new Error(`Session ${sessionId} was deleted; it is not created again.`),
                        { code: SESSION_DELETED, status: 409 });
                }
            }
            if (opts?.childBudget && opts.parentSessionId && !opts.isSystem) {
                await this.requireChildBudgetLocked(client, opts.parentSessionId, sessionId, opts.childBudget.max);
            }
            if (validateProviderModel) {
                await client.query(
                    `SELECT "${this.sql.schema}".cms_provider_assert_session_model($1,$2,$3,$4)`,
                    [providerModel, opts?.owner?.provider ?? null, opts?.owner?.subject ?? null, opts?.isSystem ?? false],
                );
            }
            const baseArgs = [sessionId, opts?.model ?? null, opts?.reasoningEffort ?? null, opts?.parentSessionId ?? null, opts?.isSystem ?? false, opts?.agentId ?? null, opts?.splash ?? null, null];
            if (identityOwner) {
                // Read by the 0127 BEFORE INSERT trigger; transaction-local and cleared right after the create proc.
                await client.query("SELECT set_config($1, $2, true)",
                    [IDENTITY_REQUEST_GUC, identityRequestValue(identityOwner.provider, identityOwner.subject, sessionId)]);
            }
            if (writeName) {
                // Read by the 0127 BEFORE INSERT trigger for exactly this session id; transaction-local, cleared below.
                await client.query("SELECT set_config($1, $2, true)", [IDENTITY_NAME_GUC, `${writeName}\x1f${sessionId}`]);
            }
            if (bindContext) {
                // Read by the 0127 BEFORE INSERT trigger for exactly this root; transaction-local, cleared below.
                await client.query("SELECT set_config($1, $2, true)", [IDENTITY_BIND_CONTEXT_GUC, `${sessionId}\x1f${JSON.stringify(bindContext)}`]);
            }
            // Requirement 2: a root is pinned to the provider binding of its identity as the sealed registry has it now.
            // Read by the 0127 BEFORE INSERT trigger for exactly this root; transaction-local, cleared below. A child
            // inherits its parent's key in the trigger.
            const bindingKey = identityPin;
            if (bindingKey) await client.query("SELECT set_config($1, $2, true)", [IDENTITY_BINDING_GUC, `${sessionId}\x1f${bindingKey}`]);
            const fnArgs = useVisibilityCreate
                ? [...baseArgs, opts?.splashMobile ?? null, identityOwner ? "private" : (opts?.visibility ?? null)]
                : useSplashMobileCreate
                    ? [...baseArgs, opts?.splashMobile ?? null]
                    : baseArgs;
            const fnPlaceholders = fnArgs.map((_, i) => `$${i + 1}`).join(", ");
            const defaultFlagIdx = fnArgs.length + 1;
            const defaultOwnerIdx = fnArgs.length + 2;
            const defaultDeployOwnerIdx = fnArgs.length + 3;
            const defaultOwnerId = tryCanonicalToolsSandboxOwnerId(opts?.owner);
            const shouldResolveDefault = Boolean(
                defaultOwnerId
                && opts?.resolveToolsSandboxDefault
                && explicitSelection === undefined
                && !opts?.parentSessionId
                && !opts?.isSystem
                && !identityOwner,
            );
            // A sandbox for a new session needs its owner's "Tool sandboxes" flag. A child takes its parent's sandbox.
            const choosesSandbox = explicitSelection !== undefined && explicitSelection.kind !== "null" && !opts?.parentSessionId;
            // So does a deleted session that is created again and would get the sandbox of its earlier life.
            const needsSandboxFlag = choosesSandbox || (explicitSelection === undefined && !opts?.parentSessionId);
            const sandboxFlagIdx = fnArgs.length + 4;
            const s = `"${this.sql.schema}"`;
            // Fold prior-row/binding capture (for restore, fail closed) AND fresh
            // deployment/user default lookup into the cms_create_session statement itself so
            // Worker root/explicit/child creates add ZERO extra SQL statements or round trips.
            const { rows: [createMeta] } = await client.query(
                `WITH prior_sess AS MATERIALIZED (
                     SELECT s.session_id AS existed, s.lifetime_id, s.deleted_at,
                            b.kind AS prior_kind, b.sandbox_id AS prior_sandbox_id,
                            sb.provider_id AS prior_provider_id,
                            sb.profile_id AS prior_profile_id,
                            sb.profile_revision AS prior_profile_revision,
                            sb.profile_snapshot AS prior_profile_snapshot
                       FROM ${s}.sessions s
                       LEFT JOIN ${s}.session_sandbox_bindings b
                         ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
                       LEFT JOIN ${s}.tools_sandboxes sb
                         ON sb.sandbox_id = b.sandbox_id
                      WHERE s.session_id = $1
                      FOR UPDATE OF s
                 ),
                 default_sel AS MATERIALIZED (
                     SELECT selection
                       FROM ${s}.tools_sandbox_defaults
                      WHERE $${defaultFlagIdx}::boolean
                        AND (($${defaultOwnerIdx}::text IS NOT NULL AND scope = 'user' AND owner_id = $${defaultOwnerIdx})
                             OR (scope = 'deployment' AND owner_id = $${defaultDeployOwnerIdx}))
                      ORDER BY CASE WHEN scope = 'user' THEN 0 ELSE 1 END
                      LIMIT 1
                 )
                 SELECT CASE WHEN $${sandboxFlagIdx}::boolean
                             THEN ${s}.cms_feature_enabled('${TOOLS_SANDBOX_FEATURE}', $${sandboxFlagIdx + 1}, $${sandboxFlagIdx + 2})
                        END AS tools_sandbox_enabled,
                        p.existed IS NOT NULL AS prior_existed,
                        p.lifetime_id AS prior_lifetime_id,
                        p.deleted_at AS prior_deleted_at,
                        p.prior_kind,
                        p.prior_sandbox_id,
                        p.prior_provider_id,
                        p.prior_profile_id,
                        p.prior_profile_revision,
                        p.prior_profile_snapshot,
                        d.selection AS default_selection,
                        ${this.sql.fn.createSession}(${fnPlaceholders}) AS created
                   FROM (SELECT 1) _one
                   LEFT JOIN prior_sess p ON TRUE
                   LEFT JOIN default_sel d ON TRUE`,
                [...fnArgs, shouldResolveDefault, defaultOwnerId, TOOLS_SANDBOX_DEPLOYMENT_DEFAULT_OWNER_ID,
                    needsSandboxFlag, opts?.owner?.provider ?? null, opts?.owner?.subject ?? null],
            );

            // Row 13: a row that did not exist at the check above (a concurrent create committed it while this insert waited on
            // its unique key) is left as it was by the create procedure's conflict path (it updates only a deleted row). Read
            // the stored row again, now locked FOR UPDATE, before the creation-config and model-column writes below.
            if (opts?.workflowStep && opts.parentSessionId) await this.requireWorkflowStepRowLocked(client, sessionId, opts.parentSessionId);
            if (bindContext) await client.query("SELECT set_config($1, '', true)", [IDENTITY_BIND_CONTEXT_GUC]);
            if (bindingKey) await client.query("SELECT set_config($1, '', true)", [IDENTITY_BINDING_GUC]);
            if (writeName) {
                await client.query("SELECT set_config($1, '', true)", [IDENTITY_NAME_GUC]);
                // An existing row with this id keeps its identity: a retry of the same binding is accepted, any other refused.
                const { rows } = await client.query(
                    `SELECT identity FROM "${this.sql.schema}".sessions WHERE session_id = $1 FOR UPDATE`, [sessionId]);
                if (rows[0] && rows[0].identity !== writeName) throw identityBindError(IDENTITY_BINDING_IMMUTABLE);
            }
            if (identityOwner) {
                await client.query("SELECT set_config($1, '', true)", [IDENTITY_REQUEST_GUC]);
                // An existing row with this id (live or revived) keeps its identity: only the same owner's identity
                // session is accepted (an idempotent retry); a managed row is never converted.
                const { rows } = await client.query(
                    `SELECT identity, identity_binding, identity_provider, identity_subject FROM "${this.sql.schema}".sessions
                      WHERE session_id = $1 FOR UPDATE`,
                    [sessionId]);
                const row = rows[0];
                if (!row || registeredByPin(row.identity, row.identity_binding)?.ownerBound !== true
                    || row.identity_provider !== identityOwner.provider || row.identity_subject !== identityOwner.subject) {
                    throw new IdentitySessionError(
                        `Create refused: session ${sessionId} already exists and is not this owner's identity session.`);
                }
            }

            let lifetimeId: string | undefined;
            let currentBindingKind: string | null = null;
            let creationConfig = opts?.creationConfig ?? null;
            if (supportsCreationConfig) {
                // The create procedure locks even a conflicting row. Keep a workflow's
                // first grant/input immutable across concurrent creates and retries.
                // The caller learns the row is not its own by reading it back
                // (PilotSwarmClient.createSession refuses a workflow session's id).
                // Also capture lifetime_id and current binding kind in this same statement.
                const { rows } = await client.query(
                    `SELECT sess.creation_config, sess.lifetime_id, b.kind AS current_binding_kind,
                            sb.profile_snapshot->>'sandboxOs' AS current_sandbox_os
                       FROM ${s}.sessions sess
                       LEFT JOIN ${s}.session_sandbox_bindings b
                         ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id
                       LEFT JOIN ${s}.tools_sandboxes sb
                         ON sb.sandbox_id = b.sandbox_id AND b.kind = 'dedicated'
                      WHERE sess.session_id = $1
                      FOR UPDATE OF sess`,
                    [sessionId],
                );
                if (rows[0]?.creation_config?.workflow) {
                    await client.query("ROLLBACK");
                    return;
                }
                lifetimeId = rows[0]?.lifetime_id ?? undefined;
                currentBindingKind = rows[0]?.current_binding_kind ?? null;
                // A repeated creation and a restore keep the folders that a Windows session was created with.
                // A session of another kind takes no folder from a repeated request for Windows.
                const saved = savedFolders(rows[0]?.creation_config);
                const keepsFolders = rows[0]?.current_sandbox_os === "windows"
                    || (currentBindingKind !== null && opts?.resolvedToolsSandboxProfile?.profileSnapshot?.sandboxOs === "windows");
                const restoresWindows = currentBindingKind === null && explicitSelection === undefined && !opts?.parentSessionId
                    && createMeta?.prior_kind === "dedicated" && createMeta.prior_profile_snapshot?.sandboxOs === "windows";
                if (creationConfig && (keepsFolders || restoresWindows)) {
                    const { workspace, workspaceDefaults: _defaults, ...requested } = creationConfig;
                    creationConfig = { ...requested, ...saved,
                        ...(restoresWindows && workspace ? { workspace, workspaceDefaults: saved.workspaceDefaults ?? null } : {}) };
                }
            }

            // Creation config rides the same transaction as a raw UPDATE, like
            // the service columns below — the create proc's signature stays
            // untouched, and a pre-0072 database simply skips the write (the
            // in-memory map still covers the same-process path there).
            if (useCreationConfig) {
                await client.query(
                    `UPDATE "${this.sql.schema}".sessions SET creation_config = $2::jsonb WHERE session_id = $1`,
                    [sessionId, JSON.stringify(creationConfig)],
                );
            }

            // Service columns ride the same transaction as a raw UPDATE — the
            // create proc's signature stays untouched (see migration 0037).
            if (opts?.serviceKind) {
                await client.query(
                    `UPDATE "${this.sql.schema}".sessions SET service_kind = $2, service_of = $3 WHERE session_id = $1`,
                    [sessionId, opts.serviceKind, opts.serviceOf ?? null],
                );
            }

            if (opts?.sessionKind === "workflow") {
                await client.query(
                    `UPDATE "${this.sql.schema}".sessions SET session_kind = 'workflow' WHERE session_id = $1`,
                    [sessionId],
                );
            }

            if (Object.prototype.hasOwnProperty.call(opts ?? {}, "contextTier") || opts?.modelResolutionSource) {
                await client.query(
                    `UPDATE "${this.sql.schema}".sessions
                        SET context_tier = $2, model_resolution_source = $3
                      WHERE session_id = $1`,
                    [sessionId, opts?.contextTier ?? null, opts?.modelResolutionSource ?? null],
                );
            }

            if (!opts?.isSystem) {
                if (opts?.owner?.provider && opts?.owner?.subject) {
                    await client.query(
                        `SELECT ${this.sql.fn.setSessionOwner}($1, $2, $3, $4, $5)`,
                        [
                            sessionId,
                            opts.owner.provider,
                            opts.owner.subject,
                            opts.owner.email ?? null,
                            opts.owner.displayName ?? null,
                        ],
                    );
                } else if (opts?.parentSessionId) {
                    await client.query(
                        `SELECT ${this.sql.fn.inheritSessionOwner}($1, $2)`,
                        [sessionId, opts.parentSessionId],
                    );
                }

                // Initial placement for the CREATOR: private per-user state, so
                // it needs a principal — without an owner there is no creator to
                // place for, and the runtime places post-create instead.
                if (explicitGroupId && opts?.owner?.provider && opts?.owner?.subject) {
                    await client.query(
                        `SELECT * FROM ${this.sql.fn.placeSessionsInGroup}($1, $2, $3, $4, $5)`,
                        [opts.owner.provider, opts.owner.subject, false, [sessionId], explicitGroupId],
                    );
                }
            }

            {
                if (!lifetimeId) {
                    const { rows: [sessLt] } = await client.query(
                        `SELECT sess.lifetime_id, b.kind AS current_binding_kind
                           FROM ${s}.sessions sess
                           LEFT JOIN ${s}.session_sandbox_bindings b
                             ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id
                          WHERE sess.session_id = $1`,
                        [sessionId],
                    );
                    lifetimeId = sessLt?.lifetime_id;
                    currentBindingKind = sessLt?.current_binding_kind ?? null;
                }
                if (!lifetimeId) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Session "${sessionId}" has no durable lifetime_id.`,
                    });
                }
                const priorExisted = Boolean(createMeta?.prior_existed);
                const priorLifetimeId: string | null = createMeta?.prior_lifetime_id ?? null;
                const priorDeletedAt = createMeta?.prior_deleted_at ?? null;
                const priorKind: string | null = createMeta?.prior_kind ?? null;

                if (currentBindingKind === null) {
                    if (priorExisted && priorDeletedAt === null && priorLifetimeId === lifetimeId) {
                        // Fail closed: an existing live session row is missing its durable binding.
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: `Existing session "${sessionId}" is missing its durable sandbox binding.`,
                        });
                    }
                    const isRestore = Boolean(
                        priorExisted
                        && priorDeletedAt !== null
                        && priorLifetimeId
                        && priorLifetimeId !== lifetimeId,
                    );
                    let effectiveSelection: ToolsSandboxSelection;
                    let byDefault = false;
                    let effectiveProfile: ResolvedToolsSandboxProfileRef | null = opts?.resolvedToolsSandboxProfile ?? null;
                    // The folders of a Windows session whose sandbox is chosen here, not by the caller.
                    let chosenFolders: Record<string, unknown> | null = null;

                    // The flag as this transaction reads it decides, not an earlier check of the client.
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CommitStartSession, RefuseUnreadableStartFlag
                    const sandboxEnabled: boolean | null = isAlwaysOn(TOOLS_SANDBOX_FEATURE)
                        || (createMeta?.tools_sandbox_enabled ?? null);

                    if (explicitSelection !== undefined) {
                        effectiveSelection = choosesSandbox
                            ? applyToolsSandboxFlag(explicitSelection, sandboxEnabled, true)
                            : explicitSelection;
                    } else if (opts?.inheritParentToolsSandbox && opts?.parentSessionId) {
                        if (!parentLockInfo?.existed || !parentLockInfo.kind) {
                            throw new ToolsSandboxError({
                                code: "SANDBOX_BINDING_MISSING",
                                retryable: false,
                                message: `Parent session "${opts.parentSessionId}" ToolsSandbox binding is missing.`,
                            });
                        }
                        if (parentLockInfo.kind === "null") {
                            effectiveSelection = { kind: "null" };
                        } else if (opts?.isSystem || opts?.toolsSandboxRefuseManagedParent) {
                            throw new ToolsSandboxError({
                                code: "FORBIDDEN",
                                retryable: false,
                                message: "System sessions cannot bind to a managed ToolsSandbox.",
                            });
                        } else if (parentLockInfo.kind === "dedicated") {
                            if (!parentLockInfo.providerId || !parentLockInfo.profileId || !parentLockInfo.profileRevision) {
                                throw new ToolsSandboxError({
                                    code: "SANDBOX_BINDING_MISSING",
                                    retryable: false,
                                    message: "Parent session sandbox binding is missing its sandbox record.",
                                });
                            }
                            effectiveSelection = { kind: "dedicated", profileId: parentLockInfo.profileId };
                            effectiveProfile = effectiveProfile ?? {
                                providerId: parentLockInfo.providerId,
                                profileId: parentLockInfo.profileId,
                                profileRevision: parentLockInfo.profileRevision,
                                ...(parentLockInfo.profileSnapshot ? { profileSnapshot: parentLockInfo.profileSnapshot } : {}),
                            };
                            if (effectiveProfile.profileSnapshot?.sandboxOs === "windows" && creationConfig?.workspaceDefaults === undefined) {
                                const { rows: [parent] } = await client.query(
                                    `SELECT creation_config FROM ${s}.sessions WHERE session_id = $1`, [opts.parentSessionId]);
                                const saved = savedFolders(parent?.creation_config);
                                chosenFolders = creationConfig?.workspace ? { workspaceDefaults: saved.workspaceDefaults ?? null } : saved;
                            }
                        } else {
                            if (!parentLockInfo.sandboxId) {
                                throw new ToolsSandboxError({
                                    code: "SANDBOX_BINDING_MISSING",
                                    retryable: false,
                                    message: "Parent session sandbox binding is missing its sandbox record.",
                                });
                            }
                            effectiveSelection = { kind: "shared", sandboxId: parentLockInfo.sandboxId };
                        }
                    } else if (isRestore) {
                        // Restoring a deleted session preserves its prior binding (including Worker 'null',
                        // so a later default change never moves a restored Worker session into a sandbox) and fails
                        // closed if the prior binding is missing or corrupt.
                        if (!priorKind) {
                            throw new ToolsSandboxError({
                                code: "SANDBOX_BINDING_MISSING",
                                retryable: false,
                                message: `Cannot restore session "${sessionId}": prior lifetime binding is missing.`,
                            });
                        }
                        if (priorKind === "null") {
                            effectiveSelection = { kind: "null" };
                        } else if (priorKind === "dedicated") {
                            if (!createMeta?.prior_provider_id || !createMeta?.prior_profile_id || !createMeta?.prior_profile_revision) {
                                throw new ToolsSandboxError({
                                    code: "SANDBOX_BINDING_MISSING",
                                    retryable: false,
                                    message: `Cannot restore dedicated session "${sessionId}": prior pinned profile is missing.`,
                                });
                            }
                            effectiveSelection = { kind: "dedicated", profileId: createMeta.prior_profile_id };
                            effectiveProfile = effectiveProfile ?? {
                                providerId: createMeta.prior_provider_id,
                                profileId: createMeta.prior_profile_id,
                                profileRevision: createMeta.prior_profile_revision,
                                ...(createMeta.prior_profile_snapshot ? { profileSnapshot: createMeta.prior_profile_snapshot } : {}),
                            };
                        } else if (priorKind === "shared" && createMeta?.prior_sandbox_id) {
                            effectiveSelection = { kind: "shared", sandboxId: createMeta.prior_sandbox_id };
                        } else {
                            throw new ToolsSandboxError({
                                code: "SANDBOX_BINDING_MISSING",
                                retryable: false,
                                message: `Cannot restore session "${sessionId}": prior binding is corrupt.`,
                            });
                        }
                        // Created again after a deletion is a new session: with the flag off it is refused, and it never
                        // moves to the Worker without a word.
                        if (!opts?.parentSessionId) applyToolsSandboxFlag(effectiveSelection, sandboxEnabled, true);
                    } else if (shouldResolveDefault && createMeta?.default_selection != null) {
                        byDefault = true;
                        effectiveSelection = applyToolsSandboxFlag(
                            validateToolsSandboxSelection(createMeta.default_selection), sandboxEnabled, false);
                        if (effectiveSelection.kind === "dedicated" && !effectiveProfile) {
                            const prepared = opts?.preparedToolsSandboxDefault;
                            if (prepared?.profile.profileId !== effectiveSelection.profileId) {
                                throw new ToolsSandboxDefaultNotPrepared(effectiveSelection.profileId);
                            }
                            effectiveProfile = prepared.profile;
                            if (prepared.workspaceDefaults !== undefined) chosenFolders = { workspaceDefaults: prepared.workspaceDefaults };
                        }
                    } else {
                        effectiveSelection = { kind: "null" };
                    }

                    if (chosenFolders) {
                        await client.query(
                            `UPDATE ${s}.sessions SET creation_config = COALESCE(creation_config, '{}'::jsonb) || $2::jsonb WHERE session_id = $1`,
                            [sessionId, JSON.stringify(chosenFolders)],
                        );
                    }

                    if (effectiveSelection.kind !== "null" && opts?.toolsSandboxFolderRefusal) {
                        throw new ToolsSandboxError({ ...opts.toolsSandboxFolderRefusal, retryable: false });
                    }
                    // Managed sessions require a portable ToolsSandbox identifier for sessionId
                    // so every downstream acquire/call/release envelope satisfies the identifier rule.
                    if (effectiveSelection.kind !== "null" && !isValidToolsSandboxIdentifier(sessionId)) {
                        throw new ToolsSandboxError({
                            code: "INVALID_INPUT",
                            retryable: false,
                            message: `Managed sessionId "${sessionId}" does not satisfy the ToolsSandbox identifier rule.`,
                        });
                    }
                    const hasGrants = opts?.toolsSandboxEffectiveGrants != null
                        && typeof opts.toolsSandboxEffectiveGrants === "object"
                        && Object.keys(opts.toolsSandboxEffectiveGrants).length > 0;
                    const hasWorkingDir = opts?.toolsSandboxWorkingDirectory != null;
                    const isRestoreOfManaged = isRestore && priorKind !== "null";
                    const isChildOfManaged = Boolean(
                        opts?.parentSessionId && parentLockInfo?.kind && parentLockInfo.kind !== "null",
                    );
                    if (effectiveSelection.kind === "null" && isChildOfManaged) {
                        // Never bypass the require-binding trigger by inserting an explicit Worker ('null')
                        // binding under a managed parent. Explicit selection override answers INVALID_INPUT
                        // (02-provider.md:743); resolved default answers SANDBOX_BINDING_MISSING.
                        throw new ToolsSandboxError({
                            code: opts?.toolsSandbox !== undefined ? "INVALID_INPUT" : "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: `Child session "${sessionId}" cannot take a Worker (null) binding under managed parent "${opts?.parentSessionId}".`,
                        });
                    }
                    if (effectiveSelection.kind === "null"
                        && !hasGrants
                        && !hasWorkingDir
                        && !isRestoreOfManaged) {
                        // Skip explicit 'null' binding INSERT; the deferred constraint
                        // trigger `trg_tools_sandbox_require_binding` inserts the Worker binding
                        // at COMMIT. Safe with it: only reached for root sessions (non-managed
                        // restores) and children of Worker parents.
                    } else if (effectiveSelection.kind === "null") {
                        const effectiveGrantsJson = JSON.stringify(opts?.toolsSandboxEffectiveGrants ?? {});
                        const workingDirJson = opts?.toolsSandboxWorkingDirectory
                            ? JSON.stringify(opts.toolsSandboxWorkingDirectory)
                            : null;
                        await client.query(
                            `INSERT INTO "${this.sql.schema}".session_sandbox_bindings
                                (session_id, lifetime_id, kind, sandbox_id, effective_grants, working_directory, membership_state)
                             VALUES ($1, $2, 'null', NULL, $3::jsonb, $4::jsonb, 'active')`,
                            [sessionId, lifetimeId, effectiveGrantsJson, workingDirJson],
                        );
                    } else if (effectiveSelection.kind === "dedicated") {
                        if (opts?.toolsSandboxWorkspaceSpec) {
                            const managedExtra = validateManagedWorkspaceExtraNames(opts.toolsSandboxWorkspaceSpec as any);
                            if (!managedExtra.ok) {
                                throw Object.assign(new Error(`${managedExtra.code}: ${managedExtra.message}`), {
                                    code: managedExtra.code,
                                    status: 400,
                                });
                            }
                        }
                        if (opts?.toolsSandboxRefuseHomeSubFolder) {
                            throw Object.assign(new Error(`WORKSPACE_FORBIDDEN: ${MANAGED_HOME_SUBFOLDER_MESSAGE}`), {
                                code: "WORKSPACE_FORBIDDEN",
                                status: 403,
                            });
                        }
                        if (opts?.toolsSandboxHomeFolderUnverified) {
                            throw new ToolsSandboxError({ code: "WORKSPACE_UNAVAILABLE", retryable: true, message: opts.toolsSandboxHomeFolderUnverified });
                        }
                        const effectiveGrantsJson = JSON.stringify(opts?.toolsSandboxEffectiveGrants ?? {});
                        const workingDirJson = opts?.toolsSandboxWorkingDirectory
                            ? JSON.stringify(opts.toolsSandboxWorkingDirectory)
                            : null;
                        const rp = effectiveProfile;
                        if (!rp || !isValidToolsSandboxIdentifier(rp.providerId)
                            || !isValidToolsSandboxIdentifier(rp.profileId)
                            || !isValidToolsSandboxIdentifier(rp.profileRevision)) {
                            throw new ToolsSandboxProviderError({
                                code: "PROFILE_UNAVAILABLE",
                                retryable: false,
                                message: `Resolved ToolsSandbox profile is required for dedicated profile "${effectiveSelection.profileId}".`,
                            });
                        }
                        const ownerRow = await this.resolveSessionOwnerInTx(client, sessionId, opts?.owner ?? null);
                        const ownerId = canonicalToolsSandboxOwnerId(ownerRow);
                        const sandboxId = `sbx-${randomUUID()}`;
                        const reservationKey = generateToolsSandboxReservationKey();
                        await client.query(
                            `INSERT INTO "${this.sql.schema}".tools_sandboxes
                                (sandbox_id, owner_id, owner_provider, owner_subject, lifetime, name,
                                 provider_id, profile_id, profile_revision, profile_snapshot, reservation_key, compute_state, version)
                             VALUES ($1, $2, $3, $4, 'dedicated', NULL, $5, $6, $7, $8::jsonb, $9, 'stopped', 1)`,
                            [
                                sandboxId,
                                ownerId,
                                ownerRow?.provider ?? null,
                                ownerRow?.subject ?? null,
                                rp.providerId,
                                rp.profileId,
                                rp.profileRevision,
                                rp.profileSnapshot ? JSON.stringify(rp.profileSnapshot) : null,
                                reservationKey,
                            ],
                        );
                        await client.query(
                            `INSERT INTO "${this.sql.schema}".session_sandbox_bindings
                                (session_id, lifetime_id, kind, sandbox_id, effective_grants, working_directory, membership_state)
                             VALUES ($1, $2, 'dedicated', $3, $4::jsonb, $5::jsonb, 'active')`,
                            [sessionId, lifetimeId, sandboxId, effectiveGrantsJson, workingDirJson],
                        );
                    } else {
                        // Shared sandbox join: lock tools_sandboxes FOR UPDATE (serializes with deleteToolsSandbox).
                        if (opts?.toolsSandboxWorkspaceSpec) {
                            const managedExtra = validateManagedWorkspaceExtraNames(opts.toolsSandboxWorkspaceSpec as any);
                            if (!managedExtra.ok) {
                                throw Object.assign(new Error(`${managedExtra.code}: ${managedExtra.message}`), {
                                    code: managedExtra.code,
                                    status: 400,
                                });
                            }
                        }
                        if (opts?.toolsSandboxRefuseHomeSubFolder) {
                            throw Object.assign(new Error(`WORKSPACE_FORBIDDEN: ${MANAGED_HOME_SUBFOLDER_MESSAGE}`), {
                                code: "WORKSPACE_FORBIDDEN",
                                status: 403,
                            });
                        }
                        if (opts?.toolsSandboxHomeFolderUnverified) {
                            throw new ToolsSandboxError({ code: "WORKSPACE_UNAVAILABLE", retryable: true, message: opts.toolsSandboxHomeFolderUnverified });
                        }
                        if (opts?.isSystem) {
                            throw new ToolsSandboxError({
                                code: "FORBIDDEN",
                                retryable: false,
                                message: "System sessions cannot join a user's shared sandbox.",
                            });
                        }
                        const ownerRow = await this.resolveSessionOwnerInTx(client, sessionId, opts?.owner ?? null);
                        const ownerId = canonicalToolsSandboxOwnerId(ownerRow);
                        const join = this.joinSharedSandboxInTx(client, {
                            sandboxId: effectiveSelection.sandboxId,
                            sessionId,
                            lifetimeId,
                            ownerId,
                            effectiveGrants: opts?.toolsSandboxEffectiveGrants ?? null,
                            workingDirectory: opts?.toolsSandboxWorkingDirectory ?? null,
                            workspaceSpec: opts?.toolsSandboxWorkspaceSpec ?? null,
                        });
                        await (byDefault ? join.catch(refuseGoneToolsSandboxDefault) : join);
                    }
                }
            }

            await client.query("COMMIT");
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            if (isIdentitySessionRefusal(err)) rethrowIdentityError(err);
            throw err;
        } finally {
            client.release();
        }
    }

    /**
     * Stamp a session as a service session (tree-scoped machinery, migration
     * 0037) after creation — for callers that go through client.createSession
     * and cannot thread opts into the create transaction.
     */
    async markSessionService(sessionId: string, serviceKind: string, serviceOf: string | null): Promise<void> {
        await this.pool.query(
            `UPDATE "${this.sql.schema}".sessions SET service_kind = $2, service_of = $3 WHERE session_id = $1`,
            [sessionId, serviceKind, serviceOf],
        );
    }

    private _splashMobileCreateSupported: boolean | null = null;

    /** Whether the DB has migration 0026's 9-arg cms_create_session overload. Cached per catalog instance. */
    private async supportsSplashMobileCreate(): Promise<boolean> {
        if (this._splashMobileCreateSupported !== null) return this._splashMobileCreateSupported;
        const { rows } = await this.pool.query(
            `SELECT to_regprocedure($1) IS NOT NULL AS supported`,
            [`${this.sql.fn.createSession}(text,text,text,text,boolean,text,text,text,text)`],
        );
        this._splashMobileCreateSupported = Boolean(rows[0]?.supported);
        return this._splashMobileCreateSupported;
    }

    private _visibilityCreateSupported: boolean | null = null;
    private _providerSessionModelValidationSupported: boolean | null = null;

    private async supportsProviderSessionModelValidation(): Promise<boolean> {
        if (this._providerSessionModelValidationSupported !== null) {
            return this._providerSessionModelValidationSupported;
        }
        const { rows } = await this.pool.query(
            `SELECT to_regprocedure($1) IS NOT NULL AS supported`,
            [`"${this.sql.schema}".cms_provider_assert_session_model(text,text,text,boolean)`],
        );
        this._providerSessionModelValidationSupported = Boolean(rows[0]?.supported);
        return this._providerSessionModelValidationSupported;
    }

    /** Whether the DB has migration 0029's 10-arg cms_create_session overload. Cached per catalog instance. */
    private _creationConfigColumnSupported: boolean | null = null;

    /** Whether the DB has migration 0072's creation_config column. Cached per catalog instance. */
    private async supportsCreationConfig(): Promise<boolean> {
        if (this._creationConfigColumnSupported !== null) return this._creationConfigColumnSupported;
        const { rows } = await this.pool.query(
            `SELECT EXISTS (
                SELECT 1 FROM information_schema.columns
                 WHERE table_schema = $1 AND table_name = 'sessions' AND column_name = 'creation_config'
             ) AS supported`,
            [this.sql.schema],
        );
        this._creationConfigColumnSupported = Boolean(rows[0]?.supported);
        return this._creationConfigColumnSupported;
    }

    private async supportsVisibilityCreate(): Promise<boolean> {
        if (this._visibilityCreateSupported !== null) return this._visibilityCreateSupported;
        const { rows } = await this.pool.query(
            `SELECT to_regprocedure($1) IS NOT NULL AS supported`,
            [`${this.sql.fn.createSession}(text,text,text,text,boolean,text,text,text,text,text)`],
        );
        this._visibilityCreateSupported = Boolean(rows[0]?.supported);
        return this._visibilityCreateSupported;
    }

    // TLA+: docs/formal/session-consistency/TurnConsistency.tla CmsRun, OrchCms, ClientWrite
    async updateSession(sessionId: string, updates: SessionRowUpdates): Promise<void> {
        const jsonUpdates: Record<string, unknown> = {};
        if (updates.orchestrationId !== undefined) jsonUpdates.orchestrationId = updates.orchestrationId;
        if (updates.title !== undefined) jsonUpdates.title = updates.title;
        if (updates.titleLocked !== undefined) jsonUpdates.titleLocked = updates.titleLocked;
        if (updates.state !== undefined) jsonUpdates.state = updates.state;
        if (updates.model !== undefined) jsonUpdates.model = updates.model;
        if (updates.reasoningEffort !== undefined) jsonUpdates.reasoningEffort = updates.reasoningEffort;
        if (updates.contextTier !== undefined) jsonUpdates.contextTier = updates.contextTier;
        if (updates.modelResolutionSource !== undefined) jsonUpdates.modelResolutionSource = updates.modelResolutionSource;
        if (updates.lastActiveAt !== undefined) jsonUpdates.lastActiveAt = updates.lastActiveAt ? updates.lastActiveAt.toISOString() : null;
        if (updates.currentIteration !== undefined) jsonUpdates.currentIteration = updates.currentIteration;
        if (updates.lastError !== undefined) jsonUpdates.lastError = updates.lastError;
        if (updates.waitReason !== undefined) jsonUpdates.waitReason = updates.waitReason;
        if (updates.isSystem !== undefined) jsonUpdates.isSystem = updates.isSystem;
        if (updates.agentId !== undefined) jsonUpdates.agentId = updates.agentId;
        if (updates.splash !== undefined) jsonUpdates.splash = updates.splash;
        if (updates.splashMobile !== undefined) jsonUpdates.splashMobile = updates.splashMobile;
        if (updates.closeControls === true) jsonUpdates.closeControls = true;

        if (Object.keys(jsonUpdates).length === 0) return;

        // The turn is given up for good, so nobody waits for its commands in a sandbox: the Cleanup pass ends them. Without the name of the
        // turn, nobody can say which commands these are, and a late write must not end those of a newer turn.
        const turn = updates.closeControls === true ? updates.endedTurn : undefined;
        const endCalls = turn ? `WITH ordered AS (${orderEndOfCommands(`"${this.sql.schema}"`, { waiting: notOfNewerTurn("$3", "$4") })}) ` : "";
        await this.pool.query(
            `${endCalls}SELECT ${this.sql.fn.updateSession}($1, $2)`,
            [sessionId, JSON.stringify(jsonUpdates), ...(turn ? [turn.name, turn.number] : [])],
        );
    }

    async hasSessionRow(sessionId: string): Promise<boolean> {
        const { rows } = await this.pool.query(`SELECT 1 FROM "${this.sql.schema}".sessions WHERE session_id = $1`, [sessionId]);
        return rows.length > 0;
    }

    async detachSystemSessionFromAbsentParent(sessionId: string): Promise<void> {
        await this.pool.query(
            `UPDATE "${this.sql.schema}".sessions c SET parent_session_id = NULL, root_session_id = NULL
              WHERE c.session_id = $1 AND c.is_system AND c.deleted_at IS NULL
                AND c.parent_session_id IS NOT NULL AND c.identity_provider IS NULL
                AND NOT EXISTS (SELECT 1 FROM "${this.sql.schema}".sessions p WHERE p.session_id = c.parent_session_id)`,
            [sessionId]);
    }

    async updateSessionTitleIfUnlocked(sessionId: string, title: string): Promise<boolean> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.updateSessionTitleIfUnlocked}($1, $2) AS updated`,
            [sessionId, title],
        );
        return rows[0].updated;
    }

    async setActiveTurnIndex(sessionId: string, turnIndex: number): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.setActiveTurnIndex}($1, $2)`,
            [sessionId, turnIndex],
        );
    }

    // ── Session turn control (migration 0082) ───────────────────

    /** Adds a control atomically, or returns its refusal or existing request-id receipt. */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla StopAdd
    async turnControlAdd(sessionId: string, kind: TurnControlKind, text: string, requestId: string, actor: MessageSender | null, steeringAllowed = true, replacesClientMessageId?: string): Promise<TurnControlAddResult> {
        const { rows } = await this.turnControlQuery(
            "turnControlAdd",
            `SELECT ${this.sql.fn.turnControlAdd}($1, $2, $3, $4, $5::jsonb, $6::boolean, $7::text) AS r`,
            [sessionId, kind, text, requestId, actor ? JSON.stringify(actor) : null, steeringAllowed, replacesClientMessageId ?? null],
        );
        const r = rows[0]?.r ?? {};
        if (r.refused) return { refused: r.refused };
        return { seq: Number(r.seq), turn: Number(r.turn), ...(r.repeat ? { repeat: true as const } : {}) };
    }

    /**
     * Marks a turn active and returns its controls, stopped disposition, or
     * stale-start refusal. `records` (the turn's prompt and system message)
     * are written in the same transaction: a record with client message ids
     * whenever no prompt record holds one of them, one without ids on the
     * turn's first start only.
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla TStart
    async turnStart(sessionId: string, turn: number, records: TurnStartRecord[] = [], workerNodeId?: string, attemptId?: string, toolsSandboxCapable?: boolean): Promise<TurnStartResult> {
        const hasAttempt = attemptId !== undefined;
        const fn = toolsSandboxCapable === true ? this.sql.fn.turnStartV2 : this.sql.fn.turnStart;
        const sql = (toolsSandboxCapable === true || hasAttempt)
            ? `SELECT ${fn}($1, $2, $3::jsonb, $4::text, $5::text) AS r`
            : `SELECT ${fn}($1, $2, $3::jsonb, $4::text) AS r`;
        const values = (toolsSandboxCapable === true || hasAttempt)
            ? [sessionId, turn, JSON.stringify(records), workerNodeId ?? null, attemptId ?? null]
            : [sessionId, turn, JSON.stringify(records), workerNodeId ?? null];
        const { rows } = await this.turnControlQuery("turnStart", sql, values);
        const r = rows[0]?.r ?? {};
        if (r.stale) return { stale: true };
        return { stopped: r.stopped === true, controls: toTurnControls(r.controls) };
    }

    /** Reads open controls after each turn's cursor in one query; an empty batch performs no query. */
    async turnLook(turns: TurnLookInput[]): Promise<TurnLookRow[]> {
        if (turns.length === 0) return [];
        const { rows } = await this.turnControlQuery(
            "turnLook",
            `SELECT * FROM ${this.sql.fn.turnLook}($1::jsonb)`,
            [JSON.stringify(turns.map((t) => ({ session: t.sessionId, turn: t.turn, after: t.after })))],
        );
        return rows.map((row: any) => ({ sessionId: row.session_id, turn: Number(row.turn), controls: toTurnControls(row.controls) }));
    }

    /**
     * Closes controls after the save and records carried-steer disposition idempotently. With a visit fence (a continued
     * workflow session's turn; review RT-D2), one transaction: the session row's lock first (the lock cms_turn_end and
     * cms_turn_control_add take, in the same order), then each open Stop of the turn that names another visit gets its
     * too_late outcome (the classifier and insert live admission uses), then cms_turn_end. A Stop added after the live
     * reader retired is classified under the same lock as the result is decided, so another visit's Stop never makes this
     * turn stopped.
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla TEnd
    async turnEnd(sessionId: string, turn: number, cursor: number, kind: TurnEndKind, carried: number[], options: TurnEndOptions = {}): Promise<TurnEndResult> {
        const values: unknown[] = [sessionId, turn, cursor, kind, carried];
        let end = `SELECT ${this.sql.fn.turnEnd}($1, $2, $3, $4, $5::bigint[]) AS r`;
        if (options.sandboxTurnId !== undefined) {
            const { sandboxTurnId, sandboxTurnNumber = null, attemptId = null } = options;
            values.push(sandboxTurnId, attemptId, sandboxTurnNumber);
            const s = `"${this.sql.schema}"`;
            const stopped = "COALESCE((ended.r->>'stopped')::boolean, FALSE)";
            end = `WITH ended AS MATERIALIZED (${end}), ordered AS (${orderEndOfCommands(s, { from: `FROM ended, ${s}.sessions t`, turnId: "$6::text",
                // An attempt that started its turn ends nothing once another attempt or a later turn has started.
                session: "$1 AND t.session_id = $1 AND t.turn_high <= $2 AND ($7::text IS NULL OR t.turn_high < $2 OR t.active_turn_attempt IS NULL OR t.active_turn_attempt = $7)",
                waiting: `($7::text IS NOT NULL OR $8::text IS NULL OR ${notOfNewerTurn("$6::text", "$8")})`,
                over: kind === "error" ? stopped : "TRUE", stopped })}) SELECT r FROM ended`;
        }
        const rows = options.visitFence
            ? await this.turnEndFenced(sessionId, turn, options.visitFence.visit, end, values)
            : (await this.turnControlQuery("turnEnd", end, values)).rows;
        const r = rows[0]?.r ?? {};
        return {
            stopped: r.stopped === true,
            late: Array.isArray(r.late) ? r.late.map((l: any) => ({ seq: Number(l.seq), text: String(l.text ?? "") })) : [],
            replaced: toStringList(r.replaced),
        };
    }

    /** turnEnd with a visit fence: the classification and the end in one transaction under the session row's lock. */
    private async turnEndFenced(sessionId: string, turn: number, visit: string | null, end: string, values: unknown[]): Promise<any[]> {
        const s = `"${this.sql.schema}"`;
        const client = await this.pool.connect();
        let released = false;
        try {
            await client.query("BEGIN");
            await client.query(`SELECT 1 FROM ${s}.sessions WHERE session_id = $1 FOR UPDATE`, [sessionId]);
            const { rows: stops } = await client.query(
                `SELECT c.seq, e.data->>'requestId' AS request_id
                   FROM ${s}.cms_turn_open_controls($1, $2) c
                   JOIN ${s}.session_events e ON e.session_id = $1 AND e.seq = c.seq
                  WHERE c.kind = 'stop'
                  ORDER BY c.seq`, [sessionId, turn]);
            for (const stop of stops) {
                const target = workflowVisitOfStopRequestId(stop.request_id ?? null);
                if (target === null || target === visit) continue;
                await insertStopNotForTurn(client, `${s}.session_events`, sessionId, Number(stop.seq), turn);
            }
            const { rows } = await client.query(end, values);
            await client.query("COMMIT");
            return rows;
        } catch (err) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                released = true;
                client.release(rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)));
            }
            if (isUndefinedFunctionError(err)) throw new TurnControlUnavailableError("turnEnd");
            throw err;
        } finally {
            if (!released) client.release();
        }
    }

    /** Queued messages replaced by the turn's delivered converted steers (the latest started turn when omitted). */
    async turnReplaced(sessionId: string, turn?: number): Promise<string[]> {
        const { rows } = await this.turnControlQuery(
            "turnReplaced",
            `SELECT ${this.sql.fn.turnReplaced}($1, $2::int) AS r`,
            [sessionId, turn ?? null],
        );
        return toStringList(rows[0]?.r);
    }

    /** Runs a turn-control procedure; a catalog without migration 0082 reports TurnControlUnavailableError. */
    private async turnControlQuery(operation: string, text: string, values: unknown[]): Promise<{ rows: any[] }> {
        try {
            return await this.pool.query(text, values);
        } catch (err: any) {
            // A schema before migration 0082 has no turn-control procedures.
            if (isUndefinedFunctionError(err)) throw new TurnControlUnavailableError(operation);
            throw err;
        }
    }

    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Delete
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla SoftDeleteSession
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Leave
    async softDeleteSession(sessionId: string): Promise<void> {
        try {
            await againAfterDeadlock(() => this.pool.query(`SELECT ${this.sql.fn.softDeleteSession}($1)`, [sessionId]));
        } catch (err: any) {
            if (err?.message?.includes("Cannot delete system session")) {
                throw systemSessionProtectedError("delete");
            }
            throw err;
        }
    }

    async archiveSystemSessionForRestart(
        sessionId: string,
        state: "completed" | "cancelled" | "failed",
        lastError?: string | null,
    ): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.archiveSystemSessionForRestart}($1, $2, $3)`,
            [sessionId, state, lastError ?? null],
        );
    }

    // ── Reads ────────────────────────────────────────────────

    async listSessions(placement?: { provider: string; subject: string } | null): Promise<SessionRow[]> {
        // Service + ToolsSandbox columns join in one query (no N+1 reads; WITH ORDINALITY preserves the exact order).
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT g.*, s.session_kind, s.service_kind, s.service_of, s.workflow_ref, s.context_tier, s.model_resolution_source, s.lifetime_id,
                    b.kind AS tsbx_kind, b.sandbox_id AS tsbx_sandbox_id, b.membership_state AS tsbx_membership_state,
                    sb.name AS tsbx_sandbox_name, sb.profile_id AS tsbx_profile_id,
                    sb.profile_revision AS tsbx_profile_revision, sb.compute_state AS tsbx_compute_state, sb.over_at AS tsbx_over_at,
                    1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.listSessions}($1, $2) WITH ORDINALITY AS g
               JOIN ${s}.sessions s ON s.session_id = g.session_id
               LEFT JOIN ${s}.session_sandbox_bindings b
                 ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
               LEFT JOIN ${s}.tools_sandboxes sb
                 ON sb.sandbox_id = b.sandbox_id
              ORDER BY g.ordinality ASC`,
            [placement?.provider ?? null, placement?.subject ?? null],
        );
        return rows.map(rowToSessionRow);
    }

    async listChildSessions(parentSessionId: string): Promise<SessionRow[]> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT
                sess.session_id,
                sess.orchestration_id,
                sess.title,
                sess.title_locked,
                sess.state,
                sess.model,
                sess.reasoning_effort,
                NULL::text AS group_id,
                sess.short_summary,
                sess.summary_state,
                sess.summary_updated_at,
                sess.created_at,
                sess.updated_at,
                sess.last_active_at,
                sess.deleted_at,
                sess.current_iteration,
                sess.last_error,
                sess.parent_session_id,
                sess.wait_reason,
                sess.is_system,
                sess.agent_id,
                sess.splash,
                u.provider AS owner_provider,
                u.subject AS owner_subject,
                u.email AS owner_email,
                u.display_name AS owner_display_name,
                sess.splash_mobile,
                sess.visibility,
                sess.root_session_id,
                sess.transcript_epoch,
                sess.last_regenerated_at,
                sess.active_turn_index,
                sess.turn_high,
                sess.session_kind,
                sess.service_kind,
                sess.service_of,
                sess.workflow_ref,
                sess.context_tier,
                sess.model_resolution_source
               FROM ${s}.sessions sess
               LEFT JOIN ${s}.session_owners so ON so.session_id = sess.session_id
               LEFT JOIN ${s}.users u ON u.user_id = so.user_id
              WHERE sess.parent_session_id = $1 AND sess.deleted_at IS NULL
              ORDER BY sess.updated_at DESC, sess.session_id DESC`,
            [parentSessionId],
        );
        return rows.map(rowToSessionRow);
    }

    async listSessionsPage(opts?: {
        limit?: number;
        cursorUpdatedAt?: Date | null;
        cursorSessionId?: string | null;
        includeDeleted?: boolean;
        systemFilter?: "all" | "only" | "exclude";
        updatedAfter?: Date | null;
        viewer?: { provider: string; subject: string; systemVisible?: boolean } | null;
        placement?: { provider: string; subject: string } | null;
    }): Promise<SessionRow[]> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT g.*, s.session_kind, s.service_kind, s.service_of, s.workflow_ref, s.context_tier, s.model_resolution_source, s.lifetime_id,
                    b.kind AS tsbx_kind, b.sandbox_id AS tsbx_sandbox_id, b.membership_state AS tsbx_membership_state,
                    sb.name AS tsbx_sandbox_name, sb.profile_id AS tsbx_profile_id,
                    sb.profile_revision AS tsbx_profile_revision, sb.compute_state AS tsbx_compute_state, sb.over_at AS tsbx_over_at,
                    1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity,
                    -- The row agrees with its canonical root: a live (or, with deleted rows, any) root row under the same
                    -- identity name and binding. A row of an orphaned or malformed tree is never shown to a viewer.
                    (r.session_id IS NOT NULL AND r.parent_session_id IS NULL
                        AND COALESCE(r.root_session_id, r.session_id) = r.session_id
                        AND ($4::bool OR r.deleted_at IS NULL)
                        AND r.identity IS NOT DISTINCT FROM s.identity
                        AND r.identity_binding IS NOT DISTINCT FROM s.identity_binding
                        AND r.identity_provider IS NOT DISTINCT FROM s.identity_provider
                        AND r.identity_subject IS NOT DISTINCT FROM s.identity_subject) AS _identity_root_agrees
               FROM ${this.sql.fn.listSessionsPage}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) WITH ORDINALITY AS g
               JOIN ${s}.sessions s ON s.session_id = g.session_id
               LEFT JOIN ${s}.sessions r ON r.session_id = COALESCE(s.root_session_id, s.session_id)
               LEFT JOIN ${s}.session_sandbox_bindings b
                 ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
               LEFT JOIN ${s}.tools_sandboxes sb
                 ON sb.sandbox_id = b.sandbox_id
              ORDER BY g.ordinality ASC`,
            [
                opts?.limit ?? null,
                opts?.cursorUpdatedAt ?? null,
                opts?.cursorSessionId ?? null,
                opts?.includeDeleted ?? false,
                opts?.viewer?.provider ?? null,
                opts?.viewer?.subject ?? null,
                opts?.viewer?.systemVisible ?? true,
                opts?.placement?.provider ?? null,
                opts?.placement?.subject ?? null,
                opts?.systemFilter ?? "all",
                opts?.updatedAfter ?? null,
            ],
        );
        return rows.map(rowToSessionRow);
    }

    async listSessionsVisible(
        viewer: { provider: string; subject: string; systemVisible?: boolean },
        placement?: { provider: string; subject: string } | null,
    ): Promise<SessionRow[]> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT g.*, s.session_kind, s.service_kind, s.service_of, s.workflow_ref, s.context_tier, s.model_resolution_source, s.lifetime_id,
                    b.kind AS tsbx_kind, b.sandbox_id AS tsbx_sandbox_id, b.membership_state AS tsbx_membership_state,
                    sb.name AS tsbx_sandbox_name, sb.profile_id AS tsbx_profile_id,
                    sb.profile_revision AS tsbx_profile_revision, sb.compute_state AS tsbx_compute_state, sb.over_at AS tsbx_over_at,
                    1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.listSessionsVisible}($1, $2, $3, $4, $5) WITH ORDINALITY AS g
               JOIN ${s}.sessions s ON s.session_id = g.session_id
               LEFT JOIN ${s}.session_sandbox_bindings b
                 ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
               LEFT JOIN ${s}.tools_sandboxes sb
                 ON sb.sandbox_id = b.sandbox_id
              ORDER BY g.ordinality ASC`,
            [viewer.provider, viewer.subject, viewer.systemVisible ?? true, placement?.provider ?? null, placement?.subject ?? null],
        );
        return rows.map(rowToSessionRow);
    }

    async listKnownUsers(opts?: { limit?: number }): Promise<KnownUserInfo[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listUsers}($1)`,
            [opts?.limit ?? null],
        );
        return rows.map((row: any) => ({
            provider: row.provider,
            subject: row.subject,
            email: row.email ?? null,
            displayName: row.display_name ?? null,
        }));
    }

    async getSession(sessionId: string, placement?: { provider: string; subject: string } | null): Promise<SessionRow | null> {
        // Join later-added session + ToolsSandbox columns in the same round-trip.
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT g.*, s.transcript_epoch, s.last_regenerated_at, s.session_kind, s.service_kind, s.service_of,
                    s.workflow_ref, s.system_ref, s.context_tier, s.model_resolution_source, s.turn_high, s.lifetime_id,
                    b.kind AS tsbx_kind, b.sandbox_id AS tsbx_sandbox_id, b.membership_state AS tsbx_membership_state,
                    sb.name AS tsbx_sandbox_name, sb.profile_id AS tsbx_profile_id,
                    sb.profile_revision AS tsbx_profile_revision, sb.compute_state AS tsbx_compute_state, sb.over_at AS tsbx_over_at,
                    1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.getSession}($1, $2, $3) g
               JOIN ${s}.sessions s ON s.session_id = g.session_id
               LEFT JOIN ${s}.session_sandbox_bindings b
                 ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
               LEFT JOIN ${s}.tools_sandboxes sb
                 ON sb.sandbox_id = b.sandbox_id`,
            [sessionId, placement?.provider ?? null, placement?.subject ?? null],
        );
        return rows.length > 0 ? rowToSessionRow(rows[0]) : null;
    }

    /** Check whether a session row exists (active or soft-deleted), so that a restore keeps its binding. */
    async hasSessionRow(sessionId: string): Promise<boolean> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT 1 FROM ${s}.sessions WHERE session_id = $1 LIMIT 1`,
            [sessionId],
        );
        return rows.length > 0;
    }

    /** Minimal session read for deleteSession cleanup even when a broken session lacks its sandbox binding. */
    async getSessionBasicForDelete(sessionId: string): Promise<{
        sessionId: string;
        state: string;
        isSystem: boolean;
        deletedAt: Date | null;
        orchestrationId: string | null;
    } | null> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT session_id, state, is_system, deleted_at, orchestration_id
               FROM ${s}.sessions
              WHERE session_id = $1 AND deleted_at IS NULL`,
            [sessionId],
        );
        if (rows.length === 0) return null;
        const r = rows[0];
        return {
            sessionId: r.session_id,
            state: r.state,
            isSystem: Boolean(r.is_system),
            deletedAt: r.deleted_at ? new Date(r.deleted_at) : null,
            orchestrationId: r.orchestration_id ?? null,
        };
    }

    async getTreeBindContext(sessionId: string): Promise<{ surface: IdentityBindContext["surface"]; personSignedIn: boolean } | null> {
        const { rows } = await this.pool.query(
            `SELECT r.identity_bind_context
               FROM "${this.sql.schema}".sessions c
               JOIN "${this.sql.schema}".sessions r ON r.session_id = COALESCE(c.root_session_id, c.session_id)
              WHERE c.session_id = $1 AND c.deleted_at IS NULL AND r.parent_session_id IS NULL`,
            [sessionId],
        );
        return rows.length > 0 ? storedPickerContext(rows[0].identity_bind_context) : null;
    }

    async getSessionIdentity(sessionId: string): Promise<SessionIdentity | null> {
        const { rows } = await this.pool.query(
            `SELECT session_id, identity_provider, identity_subject, root_session_id, incarnation, identity, identity_binding
               FROM "${this.sql.schema}".sessions WHERE session_id = $1 AND deleted_at IS NULL`,
            [sessionId],
        );
        return rows.length > 0 ? rowToSessionIdentity(rows[0]) : null;
    }

    async getSessionIdentities(sessionIds: string[], opts?: { includeDeleted?: boolean }): Promise<Map<string, SessionIdentity>> {
        const ids = [...new Set((sessionIds ?? []).filter((id) => typeof id === "string" && id))];
        const out = new Map<string, SessionIdentity>();
        if (ids.length === 0) return out;
        const live = opts?.includeDeleted === true ? "" : " AND deleted_at IS NULL";
        const { rows } = await this.pool.query(
            `SELECT session_id, identity_provider, identity_subject, root_session_id, incarnation, identity, identity_binding
               FROM "${this.sql.schema}".sessions WHERE session_id = ANY($1::text[])${live}`,
            [ids],
        );
        for (const row of rows) {
            const identity = rowToSessionIdentity(row);
            if (identity) out.set(String(row.session_id), identity);
        }
        return out;
    }

    /**
     * Refuse sharing/visibility/public links on a private identity's tree with the typed refusal of its current policy
     * (sharingRefusalFor); the migration 0130 triggers are the backstop.
     */
    private async refuseIdentitySharing(sessionId: string, want: "read" | "write" | "link"): Promise<void> {
        const refusal = sharingRefusalFor(await this.getSessionIdentity(sessionId), want);
        if (refusal) throw refusal;
    }

    /** A trigger RAISE of the sharing backstop, re-decided from the current policy: the same typed refusal, never a guess. */
    private async rethrowSharingRefusal(sessionId: string, error: unknown, want: "read" | "write" | "link"): Promise<never> {
        if (!(error instanceof IdentitySessionError)) {
            const refusal = sharingRefusalFor(await this.getSessionIdentity(sessionId).catch(() => null), want);
            if (refusal) throw refusal;
        }
        rethrowIdentityError(error);
    }

    /**
     * The session's durable creation config (migration 0072), or null.
     *
     * Deliberately its own narrow query: the shared getSession row is handed
     * to any viewer with read access by the web getSession op, and a stored
     * systemMessage is the owner's business. Called only on the
     * orchestration-start path when the in-memory config map misses, so it
     * adds nothing to the per-turn hot path. Fails soft on a pre-0072
     * database (probe short-circuits before querying the column).
     */
    async getSessionCapabilities(sessionId: string): Promise<CapabilityState> {
        const { rows } = await this.pool.query(`SELECT state FROM "${this.sql.schema}".session_capabilities WHERE session_id = $1`, [sessionId]);
        return normalizeCapabilityState(rows[0]?.state ?? { revision: 0, selections: [] });
    }
    async saveSessionCapabilities(sessionId: string, expectedRevision: number, state: CapabilityState): Promise<boolean> {
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("Invalid expected capability revision");
        const normalized = normalizeCapabilityState(state);
        if (normalized.revision !== expectedRevision + 1) throw new Error("Capability state must advance exactly one revision");
        const { rowCount } = await this.pool.query(`
            INSERT INTO "${this.sql.schema}".session_capabilities(session_id, revision, state)
            SELECT $1, $3, $4::jsonb WHERE $2::bigint = 0
            ON CONFLICT(session_id) DO UPDATE SET revision = $3, state = $4::jsonb
            WHERE session_capabilities.revision = $2`, [sessionId, expectedRevision, normalized.revision, JSON.stringify(normalized)]);
        if (rowCount) return true;
        if (expectedRevision === 0) return false;
        const result = await this.pool.query(`UPDATE "${this.sql.schema}".session_capabilities SET revision=$3, state=$4::jsonb
            WHERE session_id=$1 AND revision=$2`, [sessionId, expectedRevision, normalized.revision, JSON.stringify(normalized)]);
        return result.rowCount === 1;
    }

    async getSessionCreationConfig(sessionId: string): Promise<Record<string, unknown> | null> {
        if (!await this.supportsCreationConfig()) return null;
        const { rows } = await this.pool.query(
            `SELECT creation_config FROM "${this.sql.schema}".sessions WHERE session_id = $1`,
            [sessionId],
        );
        const value = rows[0]?.creation_config;
        return value && typeof value === "object" ? value : null;
    }

    async saveWorkflowToolLabels(sessionId: string, binding: import("./workflow/tool-policy.js").WorkflowToolBinding,
        labels: import("./workflow/package-pins.js").WorkflowToolLabels): Promise<import("./workflow/package-pins.js").WorkflowToolLabels> {
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            const { rows } = await client.query(
                `SELECT creation_config FROM "${this.sql.schema}".sessions WHERE session_id=$1 FOR UPDATE`, [sessionId]);
            const creation = rows[0]?.creation_config;
            if (!creation || canonicalJson(creation.workflowReadmissionBinding ?? creation.workflowToolBinding) !== canonicalJson(JSON.parse(JSON.stringify(binding)))) {
                throw new Error("Workflow tool binding changed during label recovery.");
            }
            const previous = creation.workflowToolLabels as import("./workflow/package-pins.js").WorkflowToolLabels | undefined;
            const recovered = {
                packagePins: { ...labels.packagePins, ...previous?.packagePins },
                toolSources: { ...labels.toolSources, ...previous?.toolSources },
            };
            await client.query(`UPDATE "${this.sql.schema}".sessions
                SET creation_config=jsonb_set(creation_config, '{workflowToolLabels}', $2::jsonb) WHERE session_id=$1`,
            [sessionId, JSON.stringify(recovered)]);
            await client.query("COMMIT");
            return recovered;
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    }

    private async auditSystemSharingRefusal(
        action: string,
        sessionId: string,
        actor?: SessionShareAuditActor | null,
        target?: string | null,
    ): Promise<void> {
        await this.recordAuthzAudit({
            actor: actor ? {
                provider: actor.provider ?? null,
                subject: actor.subject ?? null,
                display: actor.display ?? actor.displayName ?? null,
            } : null,
            action,
            sessionId,
            target: target ?? null,
            decision: "deny",
            reason: "system_session_sharing_policy",
            details: { source: "catalog" },
        }).catch(() => {});
    }

    async setSessionVisibility(
        sessionId: string,
        visibility: SessionVisibility,
        auditActor?: SessionShareAuditActor | null,
    ): Promise<void> {
        try {
            // Narrowing to private stays open on every tree: an owner can always withdraw a retained shared visibility
            // (Developer default pending Architect, Q4).
            if (visibility !== "private") await this.refuseIdentitySharing(sessionId, visibility === "shared_write" ? "write" : "read");
            if (visibility === "shared_write") {
                const s = `"${this.sql.schema}"`;
                // Enforce shared-sandbox write refusal inside the single visibility statement
                // (0 extra round trips on Worker/Dedicated sessions).
                const { rows } = await this.pool.query(
                    `WITH sb AS (
                         SELECT sess.session_id IS NOT NULL AS session_exists, b.kind AS sandbox_kind
                           FROM ${s}.sessions sess
                           LEFT JOIN ${s}.session_sandbox_bindings b
                             ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id
                          WHERE sess.session_id = $1
                     )
                     SELECT sb.session_exists,
                            sb.sandbox_kind,
                            CASE
                                WHEN sb.sandbox_kind = 'shared'
                                  OR (sb.session_exists AND sb.sandbox_kind IS NULL) THEN false
                                ELSE (SELECT true FROM (SELECT ${this.sql.fn.setSessionVisibility}($1, $2)) _v)
                            END AS applied
                       FROM (SELECT 1) _one
                       LEFT JOIN sb ON TRUE`,
                    [sessionId, visibility],
                );
                const row = rows[0];
                if (row?.sandbox_kind === "shared") {
                    throw new ToolsSandboxError({
                        code: "FORBIDDEN",
                        retryable: false,
                        message: "Additional chat writers are not permitted on sessions bound to a named shared sandbox.",
                    });
                }
                if (row?.session_exists && !row?.sandbox_kind) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Session "${sessionId}" is missing its durable ToolsSandbox binding.`,
                    });
                }
                return;
            }
            await this.pool.query(
                `SELECT ${this.sql.fn.setSessionVisibility}($1, $2)`,
                [sessionId, visibility],
            );
        } catch (error) {
            if (isSystemSessionSharingRefusal(error)) {
                await this.auditSystemSharingRefusal("setSessionVisibility", sessionId, auditActor);
                throw systemSessionSharingError();
            }
            if (isIdentitySessionRefusal(error)) await this.rethrowSharingRefusal(sessionId, error, visibility === "shared_write" ? "write" : "read");
            throw error;
        }
    }

    async grantSessionShare(
        sessionId: string,
        grantee: SessionOwnerInfo,
        access: "read" | "write",
        grantedBy?: SessionOwnerInfo | null,
        auditActor?: SessionShareAuditActor | null,
    ): Promise<void> {
        const params = [
            sessionId,
            grantee.provider,
            grantee.subject,
            grantee.email ?? null,
            grantee.displayName ?? null,
            access,
            grantedBy?.provider ?? null,
            grantedBy?.subject ?? null,
        ];
        try {
            await this.refuseIdentitySharing(sessionId, access);
            if (access === "write") {
                const s = `"${this.sql.schema}"`;
                // Enforce shared-sandbox write-share refusal inside the single grant statement
                // (0 extra round trips on Worker/Dedicated sessions).
                const { rows } = await this.pool.query(
                    `WITH sb AS (
                         SELECT sess.session_id IS NOT NULL AS session_exists, b.kind AS sandbox_kind
                           FROM ${s}.sessions sess
                           LEFT JOIN ${s}.session_sandbox_bindings b
                             ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id
                          WHERE sess.session_id = $1
                     )
                     SELECT sb.session_exists,
                            sb.sandbox_kind,
                            CASE
                                WHEN sb.sandbox_kind = 'shared'
                                  OR (sb.session_exists AND sb.sandbox_kind IS NULL) THEN false
                                ELSE (SELECT true FROM (SELECT ${this.sql.fn.grantSessionShare}($1, $2, $3, $4, $5, $6, $7, $8)) _v)
                            END AS applied
                       FROM (SELECT 1) _one
                       LEFT JOIN sb ON TRUE`,
                    params,
                );
                const row = rows[0];
                if (row?.sandbox_kind === "shared") {
                    throw new ToolsSandboxError({
                        code: "FORBIDDEN",
                        retryable: false,
                        message: "Additional chat writers are not permitted on sessions bound to a named shared sandbox.",
                    });
                }
                if (row?.session_exists && !row?.sandbox_kind) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Session "${sessionId}" is missing its durable ToolsSandbox binding.`,
                    });
                }
                return;
            }
            await this.pool.query(
                `SELECT ${this.sql.fn.grantSessionShare}($1, $2, $3, $4, $5, $6, $7, $8)`,
                params,
            );
        } catch (error) {
            if (isSystemSessionSharingRefusal(error)) {
                await this.auditSystemSharingRefusal(
                    "grantSessionShare",
                    sessionId,
                    auditActor,
                    `${grantee.provider}/${grantee.subject}`,
                );
                throw systemSessionSharingError();
            }
            if (isIdentitySessionRefusal(error)) await this.rethrowSharingRefusal(sessionId, error, access);
            throw error;
        }
    }

    async revokeSessionShare(sessionId: string, grantee: { provider: string; subject: string }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.revokeSessionShare}($1, $2, $3)`,
            [sessionId, grantee.provider, grantee.subject],
        );
    }

    async listSessionShares(sessionId: string): Promise<SessionShareInfo[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listSessionShares}($1)`,
            [sessionId],
        );
        return rows.map((row: any) => ({
            provider: row.provider,
            subject: row.subject,
            email: row.email ?? null,
            displayName: row.display_name ?? null,
            access: row.access,
            grantedAt: new Date(row.granted_at),
            grantedByDisplay: row.granted_by_display ?? null,
        }));
    }

    async hasOtherWriter(sessionId: string): Promise<boolean> {
        const { rows } = await this.pool.query(`SELECT ${otherWriterExists(`"${this.sql.schema}"`)} AS other_writer`, [sessionId]);
        return rows[0].other_writer;
    }

    async filterVisibleSessionIds(sessionIds: string[], viewer: { provider: string; subject: string }, systemVisible: boolean): Promise<string[]> {
        if (!sessionIds.length) return [];
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.filterVisibleSessionIds}($1, $2, $3, $4)`,
            [sessionIds, viewer.provider, viewer.subject, systemVisible],
        );
        const visible = rows.map((row: { session_id: string }) => row.session_id);
        if (!visible.length) return visible;
        // A private identity's tree is visible only to its owner: its grants and shared visibility do not apply.
        const { rows: identities } = await this.pool.query(
            `SELECT x.session_id, x.identity, x.identity_binding,
                    EXISTS (SELECT 1 FROM "${this.sql.schema}".session_owners so
                              JOIN "${this.sql.schema}".users u ON u.user_id = so.user_id
                             WHERE so.session_id = COALESCE(x.root_session_id, x.session_id)
                               AND u.provider = BTRIM($2) AND u.subject = BTRIM($3)) AS viewer_is_owner
               FROM "${this.sql.schema}".sessions x WHERE x.session_id = ANY($1::text[])`,
            [visible, viewer.provider ?? "", viewer.subject ?? ""],
        );
        const hidden = new Set(identities
            .filter((r: any) => !r.viewer_is_owner && identitySharingFor(r.identity ?? null, null, r.identity_binding ?? null) === "private")
            .map((r: any) => String(r.session_id)));
        return visible.filter((id: string) => !hidden.has(id));
    }

    async getSessionAccess(
        sessionId: string,
        viewer: { provider: string; subject: string },
    ): Promise<SessionAccessSnapshot | null> {
        const s = `"${this.sql.schema}"`;
        // Identity columns join the raw session row (children carry their root's identity) rather than
        // widening the shared access proc's RETURNS TABLE.
        const { rows } = await this.pool.query(
            `SELECT a.*, s.lifetime_id AS tsbx_lifetime_id,
                    b.kind AS tsbx_kind, b.membership_state AS tsbx_membership_state, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.getSessionAccess}($1, $2, $3) a
               LEFT JOIN ${s}.sessions s ON s.session_id = $1
               LEFT JOIN ${s}.session_sandbox_bindings b
                 ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id`,
            [sessionId, viewer.provider ?? "", viewer.subject ?? ""],
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        const owner = row.owner_provider && row.owner_subject
            ? {
                provider: row.owner_provider,
                subject: row.owner_subject,
                email: row.owner_email ?? null,
                displayName: row.owner_display_name ?? null,
            }
            : null;
        // The compatibility projection from the bound identity (name and pin): owner-bound or unresolved is "user"
        // (private, fail closed); the stored mode decides nothing. Removed with the wire field (commit 5b).
        const identityMode: SessionIdentityMode = compatIdentityMode(row.identity ?? null, row.identity_binding ?? null);
        // An unresolved row is private: with no identity principal of its own, its session owner is the one who reaches it.
        const unresolved = registeredByPin(row.identity ?? null, row.identity_binding ?? null) === null;
        const identityOwner = identityMode !== "user" ? null
            : row.identity_provider && row.identity_subject
                ? { provider: String(row.identity_provider), subject: String(row.identity_subject) }
                : unresolved && owner ? { provider: String(owner.provider), subject: String(owner.subject) } : null;
        const access: SessionAccessSnapshot = {
            rootSessionId: row.root_session_id,
            isSystem: row.is_system ?? false,
            visibility: row.visibility ?? "private",
            owner,
            viewerIsOwner: row.viewer_is_owner ?? false,
            viewerShareAccess: row.viewer_share_access ?? null,
            ...(row.tsbx_lifetime_id !== undefined ? { lifetimeId: row.tsbx_lifetime_id ?? null } : {}),
            ...(row.tsbx_kind !== undefined ? { toolsSandboxKind: (row.tsbx_kind as ToolsSandboxSelection["kind"] | null) ?? null } : {}),
            ...(row.tsbx_membership_state !== undefined ? { toolsSandboxMembershipState: (row.tsbx_membership_state as ToolsSandboxMembershipState | null) ?? null } : {}),
        };
        access.identityMode = identityMode;
        access.identityOwner = identityOwner;
        access.viewerIsIdentityOwner = identityOwner !== null
            && identityOwner.provider === String(viewer.provider ?? "").trim()
            && identityOwner.subject === String(viewer.subject ?? "").trim();
        // Each registered identity's own sharing policy decides whether grants and shared visibility apply.
        return applyIdentitySharing(access, row.identity ?? null, null, row.identity_binding ?? null);
    }

    async recordAuthzAudit(entry: {
        actor?: { provider?: string | null; subject?: string | null; display?: string | null } | null;
        action: string;
        sessionId?: string | null;
        target?: string | null;
        decision: string;
        reason?: string | null;
        details?: Record<string, unknown> | null;
    }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.recordAuthzAudit}($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
                entry.actor?.provider ?? null,
                entry.actor?.subject ?? null,
                entry.actor?.display ?? null,
                entry.action,
                entry.sessionId ?? null,
                entry.target ?? null,
                entry.decision,
                entry.reason ?? null,
                JSON.stringify(entry.details ?? {}),
            ],
        );
    }

    async listAuthzAudit(opts?: { limit?: number; sessionId?: string | null }): Promise<AuthzAuditEntry[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listAuthzAudit}($1, $2)`,
            [opts?.limit ?? null, opts?.sessionId ?? null],
        );
        return rows.map((row: any) => ({
            auditId: Number(row.audit_id),
            occurredAt: new Date(row.occurred_at),
            actorProvider: row.actor_provider ?? null,
            actorSubject: row.actor_subject ?? null,
            actorDisplay: row.actor_display ?? null,
            action: row.action,
            sessionId: row.session_id ?? null,
            target: row.target ?? null,
            decision: row.decision,
            reason: row.reason ?? null,
            details: row.details ?? {},
        }));
    }

    async getDescendantSessionIds(sessionId: string): Promise<string[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getDescendantSessionIds}($1)`,
            [sessionId],
        );
        return rows.map((r: any) => r.session_id);
    }

    async getLastSessionId(): Promise<string | null> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.getLastSessionId}() AS session_id`,
        );
        return rows.length > 0 ? rows[0].session_id : null;
    }

    async updateSessionSummary(sessionId: string, summaryState: SessionSummaryState, shortSummary?: string | null): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.updateSessionSummary}($1, $2, $3)`,
            [sessionId, JSON.stringify(summaryState), shortSummary ?? null],
        );
    }

    async createSessionGroup(input: { groupId: string; title: string; description?: string | null; owner?: SessionOwnerInfo | null; metadata?: Record<string, unknown> }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.createSessionGroup}($1, $2, $3, $4, $5)`,
            [
                input.groupId,
                input.title,
                input.description ?? null,
                input.owner ? JSON.stringify(input.owner) : null,
                JSON.stringify(input.metadata ?? {}),
            ],
        );
    }

    async updateSessionGroup(groupId: string, patch: { title?: string; description?: string | null; owner?: SessionOwnerInfo | null; metadataPatch?: Record<string, unknown> }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.updateSessionGroup}($1, $2)`,
            [groupId, JSON.stringify(patch)],
        );
    }

    async listSessionGroups(viewer?: PlacementViewer | null): Promise<SessionGroupRow[]> {
        // Group counts apply each stored identity name's current registered visibility, as scoped pages do
        // (management-client listSessionsPage): set transaction-locally for the listing function (migration 0127).
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            await client.query(`SELECT set_config('pilotswarm.identity_visibility', $1, true)`, [JSON.stringify(identityListingVisibility())]);
            const { rows } = viewer
                ? await client.query(`SELECT * FROM ${this.sql.fn.listSessionGroups}($1, $2, $3)`,
                    [viewer.provider, viewer.subject, viewer.isAdmin ?? false])
                : await client.query(`SELECT * FROM ${this.sql.fn.listSessionGroups}()`);
            await client.query("COMMIT");
            return rows.map(rowToSessionGroupRow);
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    async listGroupSessions(groupId: string, placement?: { provider: string; subject: string } | null): Promise<SessionRow[]> {
        const s = `"${this.sql.schema}"`;
        // Members apply each stored identity name's current registered visibility, as the group's count and scoped pages
        // do (migration 0127): set transaction-locally for the listing function.
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            await client.query(`SELECT set_config('pilotswarm.identity_visibility', $1, true)`, [JSON.stringify(identityListingVisibility())]);
            const { rows } = await client.query(
                `SELECT g.*, s.session_kind, s.lifetime_id,
                        b.kind AS tsbx_kind, b.sandbox_id AS tsbx_sandbox_id, b.membership_state AS tsbx_membership_state,
                        sb.name AS tsbx_sandbox_name, sb.profile_id AS tsbx_profile_id,
                        sb.profile_revision AS tsbx_profile_revision, sb.compute_state AS tsbx_compute_state, sb.over_at AS tsbx_over_at,
                        1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
                   FROM ${this.sql.fn.listGroupSessions}($1, $2, $3) WITH ORDINALITY AS g
                   JOIN ${s}.sessions s ON s.session_id = g.session_id
                   LEFT JOIN ${s}.session_sandbox_bindings b
                     ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
                   LEFT JOIN ${s}.tools_sandboxes sb
                     ON sb.sandbox_id = b.sandbox_id
                  ORDER BY g.ordinality ASC`,
                [groupId, placement?.provider ?? null, placement?.subject ?? null],
            );
            await client.query("COMMIT");
            return rows.map(rowToSessionRow);
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    async deleteSessionGroup(groupId: string): Promise<boolean> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.deleteSessionGroup}($1) AS deleted`,
            [groupId],
        );
        return rows[0]?.deleted === true;
    }

    async placeSessionsInGroup(
        viewer: PlacementViewer,
        sessionIds: string[],
        groupId: string | null,
    ): Promise<SessionPlacementResult[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.placeSessionsInGroup}($1, $2, $3, $4, $5)`,
            [viewer.provider, viewer.subject, viewer.isAdmin ?? false, sessionIds, groupId],
        );
        return rows.map((row: any) => ({
            rootSessionId: row.root_session_id,
            placed: row.placed === true,
            reason: row.reason ?? null,
        }));
    }

    async upsertChildOutcome(input: {
        childSessionId: string;
        parentSessionId: string;
        contractJson?: Record<string, unknown> | null;
        resultJson?: Record<string, unknown> | null;
        verdict?: string | null;
        summary?: string | null;
        completedAt?: Date | null;
    }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.upsertChildOutcome}($1, $2, $3, $4, $5, $6, $7)`,
            [
                input.childSessionId,
                input.parentSessionId,
                input.contractJson ? JSON.stringify(input.contractJson) : null,
                input.resultJson ? JSON.stringify(input.resultJson) : null,
                input.verdict ?? null,
                input.summary ?? null,
                input.completedAt ?? null,
            ],
        );
    }

    async getChildOutcome(childSessionId: string): Promise<ChildOutcomeRow | null> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getChildOutcome}($1)`,
            [childSessionId],
        );
        return rows.length > 0 ? rowToChildOutcomeRow(rows[0]) : null;
    }

    async listChildOutcomes(parentSessionId: string): Promise<ChildOutcomeRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listChildOutcomes}($1)`,
            [parentSessionId],
        );
        return rows.map(rowToChildOutcomeRow);
    }

    // ── Events ───────────────────────────────────────────────

    async recordEvents(sessionId: string, events: { eventType: string; data: unknown }[], workerNodeId?: string): Promise<void> {
        if (events.length === 0) return;

        await this.pool.query(
            `SELECT ${this.sql.fn.recordEvents}($1, $2, $3)`,
            [sessionId, redactWebhookCapabilities(JSON.stringify(events)), workerNodeId ?? null],
        );
    }

    /**
     * Per-slot canvas cache — see migration 0045. The event log stays the
     * durable source; this is what makes per-slot revs O(1) and lets the
     * sessions list say "has canvases" without replaying events. A missed
     * write self-heals on the next draw (the bridge falls back to an event
     * scan when the row is absent), so callers treat failures as non-fatal.
     */
    async upsertSessionCanvas(sessionId: string, slot: number, name: string | null, latestRev: number, sizeBytes: number | null): Promise<void> {
        await this.pool.query(
            `INSERT INTO "${this.sql.schema}".session_canvases (session_id, slot, name, latest_rev, size_bytes, updated_at)
             VALUES ($1, $2, COALESCE($3, ''), $4, $5, now())
             ON CONFLICT (session_id, slot) DO UPDATE SET
                 latest_rev = GREATEST("${this.sql.schema}".session_canvases.latest_rev, EXCLUDED.latest_rev),
                 name = CASE WHEN $3 IS NULL THEN "${this.sql.schema}".session_canvases.name ELSE EXCLUDED.name END,
                 size_bytes = EXCLUDED.size_bytes,
                 updated_at = now()`,
            [sessionId, slot, name, latestRev, sizeBytes],
        );
    }

    /**
     * Drawn canvases for MANY sessions in one query — the sessions-list
     * attachment. Only rows with a real rev; empty ids short-circuit.
     */
    async listSessionCanvasesFor(sessionIds: string[]): Promise<Map<string, Array<{ slot: number; name: string; latestRev: number; sizeBytes: number | null }>>> {
        const ids = (sessionIds || []).map((x) => String(x || "").trim()).filter(Boolean);
        const out = new Map<string, Array<{ slot: number; name: string; latestRev: number; sizeBytes: number | null }>>();
        if (ids.length === 0) return out;
        const { rows } = await this.pool.query(
            `SELECT session_id, slot, name, latest_rev, size_bytes
             FROM "${this.sql.schema}".session_canvases
             WHERE session_id = ANY($1) AND latest_rev > 0
             ORDER BY session_id, slot`,
            [ids],
        );
        for (const r of rows) {
            const list = out.get(r.session_id) || [];
            list.push({
                slot: Number(r.slot),
                name: String(r.name || ""),
                latestRev: Number(r.latest_rev) || 0,
                sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
            });
            out.set(r.session_id, list);
        }
        return out;
    }

    /**
     * OF-S2-5: which of MANY sessions own a live Workflow Definition, in one query on the owner index (migration 0088) —
     * the sessions-list flag. A deleted definition does not count; empty ids short-circuit. A database without migration 0088
     * throws here (undefined table), and the list leaves the flag out.
     */
    async listWorkflowDefinitionOwnersFor(sessionIds: string[]): Promise<Set<string>> {
        const ids = [...new Set((sessionIds || []).map((x) => String(x || "").trim()).filter(Boolean))];
        if (ids.length === 0) return new Set();
        const { rows } = await this.pool.query(
            `SELECT DISTINCT owner_session_id
             FROM "${this.sql.schema}".session_workflow_definitions
             WHERE owner_session_id = ANY($1) AND deleted_at IS NULL`,
            [ids],
        );
        return new Set(rows.map((r: any) => String(r.owner_session_id)));
    }

    /** All drawn canvases for one session, ordered by slot. */
    async getSessionCanvases(sessionId: string): Promise<Array<{ slot: number; name: string; latestRev: number; sizeBytes: number | null; updatedAt: string }>> {
        const { rows } = await this.pool.query(
            `SELECT slot, name, latest_rev, size_bytes, updated_at
             FROM "${this.sql.schema}".session_canvases
             WHERE session_id = $1
             ORDER BY slot`,
            [sessionId],
        );
        return rows.map((r: any) => ({
            slot: Number(r.slot),
            name: String(r.name || ""),
            latestRev: Number(r.latest_rev) || 0,
            sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
            updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        }));
    }

    /**
     * Atomically mint the next canvas revision for (session, slot) — the
     * multi-writer-safe replacement for read-latest-then-plus-one, which
     * only the single-writer promise chain kept safe. seedRev is the
     * caller's best knowledge from the event scan: it floors the counter so
     * a session whose 0045 row was never written (legacy, missed upsert)
     * cannot mint rev 1 over a live rev-12 canvas.
     */
    async mintCanvasRev(sessionId: string, slot: number, seedRev: number): Promise<number> {
        const s = `"${this.sql.schema}"`;
        const seed = Math.max(0, Math.floor(Number(seedRev) || 0));
        const { rows } = await this.pool.query(
            `INSERT INTO ${s}.session_canvases (session_id, slot, name, latest_rev, size_bytes, updated_at)
             VALUES ($1, $2, '', $3 + 1, NULL, now())
             ON CONFLICT (session_id, slot) DO UPDATE SET
                 latest_rev = GREATEST(${s}.session_canvases.latest_rev, $3::int) + 1,
                 updated_at = now()
             RETURNING latest_rev`,
            [sessionId, slot, seed],
        );
        return Number(rows[0].latest_rev);
    }

    // ── The canvas data plane (migration 0047) ─────────────────────────
    private canvasLiveProbe: boolean | null = null;

    async canvasLiveAvailable(): Promise<boolean> {
        if (this.canvasLiveProbe !== null) return this.canvasLiveProbe;
        try {
            const { rows } = await this.pool.query(
                `SELECT to_regclass($1) AS t`,
                [`"${this.sql.schema}".canvas_live`],
            );
            // Cache only a DEFINITIVE answer. A transient query error must
            // not disable the plane for the process lifetime — return false
            // for THIS call and let the next one re-probe.
            this.canvasLiveProbe = Boolean(rows?.[0]?.t);
            return this.canvasLiveProbe;
        } catch {
            return false;
        }
    }

    async upsertCanvasLiveTick(
        sessionId: string,
        slot: number,
        input: { data?: Record<string, unknown>; patch?: Record<string, unknown> },
        updatedBy: string,
        maxBytes = CANVAS_LIVE_STATE_MAX_BYTES,
    ): Promise<{ seq: number; sizeBytes: number; payload: Record<string, unknown> } | { refused: true; currentSizeBytes: number | null }> {
        const s = `"${this.sql.schema}"`;
        const isPatch = input.patch !== undefined;
        const body = JSON.stringify(isPatch ? input.patch : input.data);
        // One statement: candidate size gates BOTH paths, the merge runs
        // against the LOCKED row inside DO UPDATE (concurrent patches
        // serialize on the row lock and compose), and the NOTIFY fires only
        // when a row was actually written. The channel is global; the payload
        // carries the schema so multi-schema deployments (and test suites)
        // never cross-talk.
        const { rows } = await this.pool.query(
            `WITH up AS (
                INSERT INTO ${s}.canvas_live (session_id, slot, seq, doc_rev, doc_sha, payload, updated_by, updated_at)
                SELECT $1, $2, 1, 0, '',
                       CASE WHEN $4::boolean THEN ${s}.jsonb_merge_patch('{}'::jsonb, $3::jsonb) ELSE $3::jsonb END,
                       $5, now()
                WHERE octet_length((CASE WHEN $4::boolean THEN ${s}.jsonb_merge_patch('{}'::jsonb, $3::jsonb) ELSE $3::jsonb END)::text) <= $6
                ON CONFLICT (session_id, slot) DO UPDATE SET
                    seq = ${s}.canvas_live.seq + 1,
                    payload = CASE WHEN $4::boolean THEN ${s}.jsonb_merge_patch(${s}.canvas_live.payload, $3::jsonb) ELSE $3::jsonb END,
                    updated_by = $5,
                    updated_at = now()
                WHERE octet_length((CASE WHEN $4::boolean THEN ${s}.jsonb_merge_patch(${s}.canvas_live.payload, $3::jsonb) ELSE $3::jsonb END)::text) <= $6
                RETURNING seq, payload
            )
            SELECT up.seq, up.payload, octet_length(up.payload::text) AS size_bytes,
                   pg_notify('pilotswarm_canvas_live',
                       -- The patch rides the ping when the FINAL message fits
                       -- (pg_notify hard-errors at 8000 bytes, and that error
                       -- would roll back the row write in this statement).
                       -- Gate on the built envelope itself — jsonb re-renders
                       -- with extra whitespace and the envelope adds ~150
                       -- bytes, so measuring the raw patch text under-counts.
                       -- Too big (or a PUT): pointer only — the relay's
                       -- subscribers snapshot from the row instead.
                       (SELECT CASE WHEN m.with_patch IS NOT NULL AND octet_length(m.with_patch) <= 7900
                               THEN m.with_patch ELSE m.pointer END
                        FROM (SELECT
                            CASE WHEN $4::boolean THEN json_build_object(
                                'schema', $7::text, 'sessionId', $1::text, 'slot', $2::int, 'seq', up.seq,
                                'kind', 'data', 'patch', $3::jsonb)::text END AS with_patch,
                            json_build_object(
                                'schema', $7::text, 'sessionId', $1::text, 'slot', $2::int, 'seq', up.seq,
                                'kind', 'data')::text AS pointer) m))
            FROM up`,
            [sessionId, slot, body, isPatch, updatedBy, maxBytes, this.sql.schema],
        );
        if (rows.length > 0) {
            return {
                seq: Number(rows[0].seq),
                sizeBytes: Number(rows[0].size_bytes),
                payload: rows[0].payload ?? {},
            };
        }
        // Refused by the size gate. Report the CURRENT row's size so the
        // error can say what the merged result was up against (null when the
        // very first write was itself oversized — no row exists yet).
        const { rows: current } = await this.pool.query(
            `SELECT octet_length(payload::text) AS size_bytes FROM ${s}.canvas_live WHERE session_id = $1 AND slot = $2`,
            [sessionId, slot],
        );
        return { refused: true, currentSizeBytes: current.length > 0 ? Number(current[0].size_bytes) : null };
    }

    async upsertCanvasLiveDoc(sessionId: string, slot: number, doc: { rev: number; sha: string }, updatedBy: string): Promise<{ seq: number } | null> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `WITH up AS (
                INSERT INTO ${s}.canvas_live (session_id, slot, seq, doc_rev, doc_sha, payload, updated_by, updated_at)
                VALUES ($1, $2, 1, $3, $4, '{}'::jsonb, $5, now())
                ON CONFLICT (session_id, slot) DO UPDATE SET
                    seq = ${s}.canvas_live.seq + 1,
                    doc_rev = EXCLUDED.doc_rev,
                    doc_sha = EXCLUDED.doc_sha,
                    payload = '{}'::jsonb,
                    updated_by = EXCLUDED.updated_by,
                    updated_at = now()
                RETURNING seq
            )
            SELECT up.seq, pg_notify('pilotswarm_canvas_live', json_build_object(
                       'schema', $6::text, 'sessionId', $1::text, 'slot', $2::int, 'seq', up.seq, 'kind', 'doc')::text)
            FROM up`,
            [sessionId, slot, doc.rev, doc.sha, updatedBy, this.sql.schema],
        );
        return rows.length > 0 ? { seq: Number(rows[0].seq) } : null;
    }

    async getCanvasLive(sessionId: string): Promise<Array<{ slot: number; seq: number; docRev: number; docSha: string; payload: Record<string, unknown>; updatedBy: string; updatedAt: string }>> {
        const { rows } = await this.pool.query(
            `SELECT slot, seq, doc_rev, doc_sha, payload, updated_by, updated_at
             FROM "${this.sql.schema}".canvas_live
             WHERE session_id = $1
             ORDER BY slot`,
            [sessionId],
        );
        return rows.map((r: any) => ({
            slot: Number(r.slot),
            seq: Number(r.seq),
            docRev: Number(r.doc_rev) || 0,
            docSha: String(r.doc_sha || ""),
            payload: r.payload ?? {},
            updatedBy: String(r.updated_by || ""),
            updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        }));
    }

    // ── Generic live plane (migration 0073) ────────────────────────────
    private liveProbe: { available: boolean; checkedAt: number } | null = null;

    async liveAvailable(): Promise<boolean> {
        if (this.liveProbe && Date.now() - this.liveProbe.checkedAt < 5_000) return this.liveProbe.available;
        try {
            const { rows } = await this.pool.query(
                `SELECT ${this.sql.fn.liveAvailable}() AS t`,
            );
            const available = Boolean(rows?.[0]?.t);
            this.liveProbe = { available, checkedAt: Date.now() };
            return available;
        } catch {
            // A transient database error is not a permanent feature probe.
            return false;
        }
    }

    async publishLive(
        sessionId: string,
        topic: string,
        input: { patch: Record<string, unknown> } | { snapshot: Record<string, unknown> } | { signal: true },
        updatedBy: string,
        maxBytes = 262_144,
    ): Promise<{ seq: number; sizeBytes: number; payload: Record<string, unknown> } | { signal: true } | { refused: true; currentSizeBytes: number | null } | null> {
        const normalizedTopic = String(topic || "").trim();
        if (!/^[a-z][a-z0-9_.:-]{0,63}$/.test(normalizedTopic)) {
            throw new Error(`Invalid live topic: ${topic}`);
        }
        if (!input || typeof input !== "object") throw new Error("publishLive requires an input object");
        const modes = Number("patch" in input) + Number("snapshot" in input) + Number("signal" in input);
        if (modes !== 1) throw new Error("publishLive requires exactly one of patch, snapshot, or signal");
        if ("signal" in input && input.signal !== true) throw new Error("publishLive signal must be true");
        if (!(await this.liveAvailable())) return null;

        const kind = "signal" in input ? "signal" : "patch" in input ? "patch" : "snapshot";
        const data = "patch" in input ? input.patch : "snapshot" in input ? input.snapshot : {};
        if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw new Error("publishLive patch/snapshot data must be an object");
        }
        const safeMaxBytes = Math.max(1, Math.min(262_144, Math.floor(Number(maxBytes) || 262_144)));
        try {
            const { rows } = await this.pool.query({
                text: `SELECT ${this.sql.fn.publishLive}($1, $2, $3::jsonb, $4, $5, $6) AS result`,
                values: [sessionId, normalizedTopic, JSON.stringify(data), kind, updatedBy || "", safeMaxBytes],
                query_timeout: 5_000,
            });
            return rows[0]?.result ?? null;
        } catch (error) {
            if (!["42P01", "42883"].includes((error as any)?.code)) throw error;
            this.liveProbe = { available: false, checkedAt: Date.now() };
            return null;
        }
    }
    async getLive(sessionId: string, topics?: string[]): Promise<Array<{ topic: string; seq: number; payload: Record<string, unknown>; updatedBy: string; updatedAt: string }>> {
        if (topics !== undefined && !Array.isArray(topics)) throw new Error("Live topics must be an array");
        const normalizedTopics = topics?.map((topic) => String(topic || "").trim()) ?? null;
        if (normalizedTopics?.some((topic) => !/^[a-z][a-z0-9_.:-]{0,63}$/.test(topic))) {
            throw new Error("Invalid live topic");
        }
        if (!(await this.liveAvailable())) return [];
        let rows: any[];
        try {
            ({ rows } = await this.pool.query(
                `SELECT * FROM ${this.sql.fn.getLive}($1, $2::text[])`,
                [sessionId, normalizedTopics],
            ));
        } catch (error) {
            if ((error as any)?.code !== "42P01") throw error;
            this.liveProbe = { available: false, checkedAt: Date.now() };
            return [];
        }
        return rows.map((row: any) => ({
            topic: String(row.topic),
            seq: Number(row.seq),
            payload: row.payload ?? {},
            updatedBy: String(row.updated_by || ""),
            updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
        }));
    }

    // ── The canvas KV store (migration 0064) ───────────────────────────
    async getCanvasKvSettings(sessionId: string, slot: number): Promise<{ kvAccess: "owner" | "readers" | "link"; kvManifest: unknown; latestRev: number } | null> {
        const { rows } = await this.pool.query(
            `SELECT * FROM "${this.sql.schema}".cms_get_canvas_kv_settings($1, $2)`,
            [sessionId, slot],
        );
        if (rows.length === 0) return null;
        const access = rows[0].kv_access;
        return {
            kvAccess: access === "readers" ? "readers" : access === "link" ? "link" : "owner",
            kvManifest: rows[0].kv_manifest ?? null,
            latestRev: Number(rows[0].latest_rev) || 0,
        };
    }

    async setCanvasKvAccess(sessionId: string, slot: number, access: "owner" | "readers" | "link"): Promise<void> {
        await this.pool.query(
            `SELECT "${this.sql.schema}".cms_set_canvas_kv_access($1, $2, $3)`,
            [sessionId, slot, access],
        );
    }

    async setCanvasKvManifest(sessionId: string, slot: number, manifest: unknown | null): Promise<void> {
        await this.pool.query(
            `SELECT "${this.sql.schema}".cms_set_canvas_kv_manifest($1, $2, $3)`,
            [sessionId, slot, manifest == null ? null : JSON.stringify(manifest)],
        );
    }

    async canvasKvGet(sessionId: string, slot: number, key: string): Promise<{ key: string; value: any; rev: number; updatedAt: string } | null> {
        const { rows } = await this.pool.query(
            `SELECT * FROM "${this.sql.schema}".cms_canvas_kv_get($1, $2, $3)`,
            [sessionId, slot, key],
        );
        return rows.length > 0 ? rowToCanvasKv(rows[0]) : null;
    }

    async canvasKvList(sessionId: string, slot: number, prefix: string | null, limit: number, afterKey: string | null): Promise<Array<{ key: string; value: any; rev: number; updatedAt: string }>> {
        const { rows } = await this.pool.query(
            `SELECT * FROM "${this.sql.schema}".cms_canvas_kv_list($1, $2, $3, $4, $5)`,
            [sessionId, slot, prefix, limit, afterKey],
        );
        return rows.map(rowToCanvasKv);
    }

    async canvasKvWrite(
        sessionId: string,
        slot: number,
        key: string,
        value: unknown | null,
        ifMatch: number | null,
        limits: { maxKeys: number; maxBytes: number; maxValueBytes: number },
    ): Promise<{ status: string; rev: number; sizeBytes: number | null }> {
        const { rows } = await this.pool.query(
            `SELECT * FROM "${this.sql.schema}".cms_canvas_kv_write($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [sessionId, slot, key, value == null ? null : JSON.stringify(value), ifMatch, limits.maxKeys, limits.maxBytes, limits.maxValueBytes, this.sql.schema],
        );
        const row = rows[0] ?? {};
        return { status: String(row.status ?? "error"), rev: Number(row.rev) || 0, sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes) };
    }

    async canvasKvStats(sessionId: string, slot: number): Promise<{ keys: number; bytes: number }> {
        const { rows } = await this.pool.query(
            `SELECT * FROM "${this.sql.schema}".cms_canvas_kv_stats($1, $2)`,
            [sessionId, slot],
        );
        return { keys: Number(rows[0]?.keys) || 0, bytes: Number(rows[0]?.bytes) || 0 };
    }

    // ── Canvas share links (migration 0048) ────────────────────────────
    async getCanvasShareLinkInfo(sessionId: string, slot: number): Promise<{ exists: boolean; createdAt?: string; createdBy?: string }> {
        const { rows } = await this.pool.query(
            `SELECT created_at, created_by FROM "${this.sql.schema}".canvas_share_links WHERE session_id = $1 AND slot = $2`,
            [sessionId, slot],
        );
        if (rows.length === 0) return { exists: false };
        return {
            exists: true,
            createdAt: rows[0].created_at instanceof Date ? rows[0].created_at.toISOString() : String(rows[0].created_at),
            createdBy: String(rows[0].created_by || ""),
        };
    }

    async setCanvasShareLink(sessionId: string, slot: number, tokenHash: string, createdBy: string): Promise<void> {
        await this.refuseIdentitySharing(sessionId, "link");
        try {
            await this.pool.query(
                `INSERT INTO "${this.sql.schema}".canvas_share_links (session_id, slot, token_hash, created_at, created_by)
                 VALUES ($1, $2, $3, now(), $4)
                 ON CONFLICT (session_id, slot) DO UPDATE SET
                     token_hash = EXCLUDED.token_hash,
                     created_at = now(),
                     created_by = EXCLUDED.created_by`,
                [sessionId, slot, tokenHash, createdBy],
            );
        } catch (error) {
            if (isIdentitySessionRefusal(error)) await this.rethrowSharingRefusal(sessionId, error, "link");
            throw error;
        }
    }

    async removeCanvasShareLink(sessionId: string, slot: number): Promise<boolean> {
        const { rowCount } = await this.pool.query(
            `DELETE FROM "${this.sql.schema}".canvas_share_links WHERE session_id = $1 AND slot = $2`,
            [sessionId, slot],
        );
        return (rowCount ?? 0) > 0;
    }

    async resolveCanvasShareToken(tokenHash: string): Promise<{ sessionId: string; slot: number } | null> {
        const hash = String(tokenHash || "").trim();
        if (!hash) return null;
        // The tree identity's CURRENT policy decides at read time: this process's sealed registry, and the recorded
        // settings the database guards follow. A private or unresolved named identity's link is dead.
        const { rows } = await this.pool.query(
            `SELECT l.session_id, l.slot, COALESCE(r.identity, s.identity) AS identity,
                    COALESCE(r.identity_binding, s.identity_binding) AS identity_binding
               FROM "${this.sql.schema}".canvas_share_links l
               JOIN "${this.sql.schema}".sessions s ON s.session_id = l.session_id
               LEFT JOIN "${this.sql.schema}".sessions r ON r.session_id = s.root_session_id
              WHERE l.token_hash = $1 AND s.identity_provider IS NULL AND s.deleted_at IS NULL
                AND NOT "${this.sql.schema}".cms_is_identity_session(l.session_id)`,
            [hash],
        );
        if (rows.length === 0) return null;
        if (identitySharingFor(rows[0].identity ?? null, null, rows[0].identity_binding ?? null) === "private") return null;
        return { sessionId: String(rows[0].session_id), slot: Number(rows[0].slot) };
    }

    async getSessionEvents(sessionId: string, afterSeq?: number, limit?: number, eventTypes?: string[]): Promise<SessionEvent[]> {
        const effectiveLimit = limit ?? 1000;
        const types = normalizeEventTypes(eventTypes);
        if (types) {
            try {
                const { rows } = await this.pool.query(
                    `SELECT * FROM ${this.sql.fn.getSessionEvents}($1, $2, $3, $4)`,
                    [sessionId, afterSeq ?? null, effectiveLimit, types],
                );
                return rows.map(rowToSessionEvent);
            } catch (err) {
                if (!isUndefinedFunctionError(err)) throw err;
                // DB predates migration 0025 — fall through to the unfiltered proc.
            }
        }
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionEvents}($1, $2, $3)`,
            [sessionId, afterSeq ?? null, effectiveLimit],
        );
        return rows.map(rowToSessionEvent);
    }

    async getSessionEventsBefore(sessionId: string, beforeSeq: number, limit?: number, eventTypes?: string[]): Promise<SessionEvent[]> {
        const effectiveLimit = limit ?? 1000;
        const types = normalizeEventTypes(eventTypes);
        if (types) {
            try {
                const { rows } = await this.pool.query(
                    `SELECT * FROM ${this.sql.fn.getSessionEventsBefore}($1, $2, $3, $4)`,
                    [sessionId, beforeSeq, effectiveLimit, types],
                );
                return rows.map(rowToSessionEvent);
            } catch (err) {
                if (!isUndefinedFunctionError(err)) throw err;
                // DB predates migration 0025 — fall through to the unfiltered proc.
            }
        }
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionEventsBefore}($1, $2, $3)`,
            [sessionId, beforeSeq, effectiveLimit],
        );
        return rows.map(rowToSessionEvent);
    }

    /**
     * Single-statement read of workspace events together with the session's
     * current ToolsSandbox binding metadata so `getSessionWorkspace` on a Worker
     * session executes ZERO extra SQL statements on every surface (direct SDK,
     * NodeSdkTransport, MCP, and PortalRuntime, cold or warm).
     */
    async getSessionWorkspaceEventsWithSandboxHint(
        sessionId: string,
        beforeSeq: number,
        limit: number,
        eventTypes: string[],
    ): Promise<{
        events: SessionEvent[];
        sandboxHint: {
            sessionExists: boolean;
            lifetimeId: string | null;
            kind: ToolsSandboxSelection["kind"] | null;
            sandboxId: string | null;
            membershipState: ToolsSandboxMembershipState | null;
            workingDirectory: ToolsSandboxDirectory | null;
            ownerProvider: string | null;
            ownerSubject: string | null;
            ownerEmail: string | null;
            ownerDisplayName: string | null;
        };
    }> {
        const effectiveLimit = limit ?? 200;
        const types = normalizeEventTypes(eventTypes);
        const s = `"${this.sql.schema}"`;
        const { rows: [row] } = await this.pool.query(
            `WITH ev AS (
                SELECT seq, session_id, event_type, data, created_at, worker_node_id
                  FROM ${this.sql.fn.getSessionEventsBefore}($1, $2, $3, $4)
             ), sb AS (
                SELECT
                    s.lifetime_id,
                    u.provider AS owner_provider,
                    u.subject AS owner_subject,
                    u.email AS owner_email,
                    u.display_name AS owner_display_name,
                    b.kind,
                    b.sandbox_id,
                    b.membership_state,
                    b.working_directory
                  FROM ${s}.sessions s
                  LEFT JOIN ${s}.session_owners so ON so.session_id = s.session_id
                  LEFT JOIN ${s}.users u ON u.user_id = so.user_id
                  LEFT JOIN ${s}.session_sandbox_bindings b
                    ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
                 WHERE s.session_id = $1
                 LIMIT 1
             )
             SELECT
                (SELECT COALESCE(jsonb_agg(to_jsonb(ev)), '[]'::jsonb) FROM ev) AS events_json,
                (SELECT to_jsonb(sb) FROM sb) AS sandbox_json`,
            [sessionId, beforeSeq, effectiveLimit, types],
        );
        const rawEvents = Array.isArray(row?.events_json) ? row.events_json : [];
        const events = rawEvents.map(rowToSessionEvent);
        const sb = row?.sandbox_json && typeof row.sandbox_json === "object" ? row.sandbox_json : null;
        return {
            events,
            sandboxHint: {
                sessionExists: sb !== null,
                lifetimeId: typeof sb?.lifetime_id === "string" ? sb.lifetime_id : null,
                kind: (sb?.kind ?? null) as ToolsSandboxSelection["kind"] | null,
                sandboxId: typeof sb?.sandbox_id === "string" ? sb.sandbox_id : null,
                membershipState: (sb?.membership_state ?? null) as ToolsSandboxMembershipState | null,
                workingDirectory: (sb?.working_directory ?? null) as ToolsSandboxDirectory | null,
                ownerProvider: typeof sb?.owner_provider === "string" ? sb.owner_provider : null,
                ownerSubject: typeof sb?.owner_subject === "string" ? sb.owner_subject : null,
                ownerEmail: typeof sb?.owner_email === "string" ? sb.owner_email : null,
                ownerDisplayName: typeof sb?.owner_display_name === "string" ? sb.owner_display_name : null,
            },
        };
    }

    async getTopEventEmitters(since: Date, limit?: number): Promise<TopEventEmitterRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getTopEventEmitters}($1, $2)`,
            [since, limit ?? null],
        );
        return rows.map(rowToTopEventEmitterRow);
    }

    async insertTurnMetric(input: InsertTurnMetricInput): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.insertTurnMetric}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
            [
                input.sessionId,
                input.agentId,
                input.model,
                input.reasoningEffort,
                input.turnIndex,
                input.startedAt,
                input.endedAt,
                input.durationMs,
                input.tokensInput,
                input.tokensOutput,
                input.tokensCacheRead,
                input.tokensCacheWrite,
                input.toolCalls,
                input.toolErrors,
                input.resultType,
                input.errorMessage,
                input.workerNodeId,
            ],
        );
    }

    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Wb
    async completeTurnWriteback(input: CompleteTurnWritebackInput): Promise<boolean> {
        const hasAttempt = input.attemptId !== undefined;
        const params: unknown[] = [
            input.sessionId,
            input.agentId,
            input.model,
            input.reasoningEffort,
            input.turnIndex,
            input.startedAt,
            input.endedAt,
            input.durationMs,
            input.tokensInput,
            input.tokensOutput,
            input.tokensCacheRead,
            input.tokensCacheWrite,
            input.toolCalls,
            input.toolErrors,
            input.toolNames ?? [],
            input.resultType,
            input.errorMessage,
            input.workerNodeId,
            input.state,
            input.lastActiveAt,
            input.lastError,
            input.waitReason,
            input.currentIteration,
        ];
        if (hasAttempt) params.push(input.attemptId ?? null);
        const end = hasAttempt
                ? `SELECT ${this.sql.fn.completeTurnWriteback}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24::text) AS has_controls`
                : `SELECT ${this.sql.fn.completeTurnWriteback}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23) AS has_controls`;
        // A turn that failed runs again and wants its results, until it is given up (closeControls).
        const over = input.sandboxTurnId !== undefined && input.resultType !== "error" && input.resultType !== "cancelled";
        const s = `"${this.sql.schema}"`;
        // The fence is that of the procedure: an old attempt ends nothing of the new one.
        const { rows } = await this.pool.query(over ? `WITH ended AS MATERIALIZED (${end}), ordered AS (${orderEndOfCommands(s, {
            from: `FROM ended, ${s}.sessions t`, turnId: `$${params.length + 1}::text`, stopped: input.resultType === "stopped" ? "TRUE" : "FALSE",
            session: `$1 AND t.session_id = $1 AND t.turn_high <= $5 AND (t.turn_high < $5 OR t.active_turn_attempt IS NULL OR t.active_turn_attempt = ${hasAttempt ? "NULLIF(BTRIM($24::text), '')" : "NULL"})`,
        })}) SELECT has_controls FROM ended` : end, over ? [...params, input.sandboxTurnId] : params);
        // VOID before migration 0082: null, so false.
        return rows[0]?.has_controls === true;
    }

    async getSessionTurnMetrics(sessionId: string, opts?: { since?: Date; limit?: number }): Promise<TurnMetricRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionTurnMetrics}($1, $2, $3)`,
            [sessionId, opts?.since ?? null, opts?.limit ?? null],
        );
        return rows.map(rowToTurnMetricRow);
    }

    async getSessionTokensByModel(sessionId: string): Promise<TokensByModelRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionTokensByModel}($1)`,
            [sessionId],
        );
        return rows.map((r: any): TokensByModelRow => ({
            model: r.model ?? "(unknown)",
            turnCount: Number(r.turn_count) || 0,
            totalTokensInput: Number(r.total_tokens_input) || 0,
            totalTokensOutput: Number(r.total_tokens_output) || 0,
            totalTokensCacheRead: Number(r.total_tokens_cache_read) || 0,
            totalTokensCacheWrite: Number(r.total_tokens_cache_write) || 0,
        }));
    }

    async getHourlyTokenBuckets(since: Date, opts?: { agentId?: string; model?: string }): Promise<HourlyTokenBucketRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getHourlyTokenBuckets}($1, $2, $3)`,
            [since, opts?.agentId ?? null, opts?.model ?? null],
        );
        return rows.map(rowToHourlyTokenBucketRow);
    }

    async pruneTurnMetrics(olderThan: Date): Promise<number> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.pruneTurnMetrics}($1) AS deleted_count`,
            [olderThan],
        );
        return Number(rows[0]?.deleted_count) || 0;
    }

    // ── Session Metric Summaries ─────────────────────────────

    async getSessionMetricSummary(sessionId: string): Promise<SessionMetricSummary | null> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionMetricSummary}($1)`,
            [sessionId],
        );
        return rows.length > 0 ? rowToSessionMetricSummary(rows[0]) : null;
    }

    async getSessionEventStats(sessionId: string, afterSeq?: number): Promise<SessionEventStats> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionEventStats}($1, $2)`,
            [sessionId, afterSeq ?? null],
        );
        const row = rows[0] ?? {};
        return {
            eventCount: Number(row.event_count ?? 0),
            dataBytes: Number(row.data_bytes ?? 0),
            maxSeq: Number(row.max_seq ?? 0),
        };
    }

    async getSessionCompactionStats(sessionId: string, afterSeq?: number): Promise<SessionCompactionStats> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionCompactionStats}($1, $2)`,
            [sessionId, afterSeq ?? null],
        );
        const row = rows[0] ?? {};
        const toMs = (v: unknown): number | null => {
            if (v instanceof Date) return v.getTime();
            if (typeof v === "string") { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
            return null;
        };
        return {
            starts: Number(row.starts ?? 0),
            completes: Number(row.completes ?? 0),
            failed: Number(row.failed ?? 0),
            tokensRemoved: Number(row.tokens_removed ?? 0),
            lastStartAtMs: toMs(row.last_start_at),
            lastCompleteAtMs: toMs(row.last_complete_at),
        };
    }

    async recordEpochCommitted(sessionId: string, payload: Record<string, unknown>): Promise<number> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.recordEpochCommitted}($1, $2) AS seq`,
            [sessionId, JSON.stringify(payload)],
        );
        return Number(rows[0]?.seq ?? 0);
    }

    async recordRegenerated(sessionId: string, payload: Record<string, unknown>): Promise<number> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.recordRegenerated}($1, $2) AS seq`,
            [sessionId, JSON.stringify(payload)],
        );
        return Number(rows[0]?.seq ?? 0);
    }

    async getSessionTreeStats(sessionId: string): Promise<SessionTreeStats | null> {
        const self = await this.getSessionMetricSummary(sessionId);
        if (!self) return null;

        const [{ rows }, { rows: modelRows }] = await Promise.all([
            this.pool.query(
                `SELECT * FROM ${this.sql.fn.getSessionTreeStats}($1)`,
                [sessionId],
            ),
            this.pool.query(
                `SELECT * FROM ${this.sql.fn.getSessionTreeStatsByModel}($1)`,
                [sessionId],
            ),
        ]);

        const r = rows[0];
        const treeTokensInput = Number(r.total_tokens_input) || 0;
        const treeTokensCacheRead = Number(r.total_tokens_cache_read) || 0;
        const byModel = modelRows.map((mr: any) => {
            const input = Number(mr.total_tokens_input) || 0;
            const cacheRead = Number(mr.total_tokens_cache_read) || 0;
            return {
                model: String(mr.model || "(unknown)"),
                sessionCount: Number(mr.session_count) || 0,
                turnCount: Number(mr.turn_count) || 0,
                totalTokensInput: input,
                totalTokensOutput: Number(mr.total_tokens_output) || 0,
                totalTokensCacheRead: cacheRead,
                totalTokensCacheWrite: Number(mr.total_tokens_cache_write) || 0,
                totalSnapshotSizeBytes: Number(mr.total_snapshot_size_bytes) || 0,
                cacheHitRatio: computeCacheHitRatio(input, cacheRead),
            };
        });
        return {
            rootSessionId: sessionId,
            self,
            tree: {
                sessionCount: Number(r.session_count) || 0,
                totalTokensInput: treeTokensInput,
                totalTokensOutput: Number(r.total_tokens_output) || 0,
                totalTokensCacheRead: treeTokensCacheRead,
                totalTokensCacheWrite: Number(r.total_tokens_cache_write) || 0,
                cacheHitRatio: computeCacheHitRatio(treeTokensInput, treeTokensCacheRead),
                totalDehydrationCount: Number(r.total_dehydration_count) || 0,
                totalHydrationCount: Number(r.total_hydration_count) || 0,
                totalLossyHandoffCount: Number(r.total_lossy_handoff_count) || 0,
                totalSnapshotSizeBytes: Number(r.total_snapshot_size_bytes) || 0,
                totalRawSizeBytes: Number(r.total_raw_size_bytes) || 0,
            },
            byModel,
        };
    }

    async getFleetStats(opts?: { includeDeleted?: boolean; since?: Date }): Promise<FleetStats> {
        const includeDeleted = opts?.includeDeleted ?? false;
        const since = opts?.since ?? null;

        // Per-group breakdown
        const { rows: groups } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getFleetStatsByAgent}($1, $2)`,
            [includeDeleted, since],
        );

        // Totals + earliest date
        const { rows: totalsRows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getFleetStatsTotals}($1, $2)`,
            [includeDeleted, since],
        );

        const t = totalsRows[0];
        const totalsTokensInput = Number(t.total_tokens_input) || 0;
        const totalsTokensCacheRead = Number(t.total_tokens_cache_read) || 0;
        return {
            windowStart: opts?.since ? opts.since.getTime() : null,
            earliestSessionCreatedAt: t.earliest_session_created_at
                ? new Date(t.earliest_session_created_at).getTime()
                : null,
            byAgent: groups.map((g: any) => {
                const tokensInput = Number(g.total_tokens_input) || 0;
                const tokensCacheRead = Number(g.total_tokens_cache_read) || 0;
                return {
                    agentId: g.agent_id ?? null,
                    model: g.model ?? null,
                    sessionCount: Number(g.session_count) || 0,
                    turnCount: Number(g.turn_count) || 0,
                    totalSnapshotSizeBytes: Number(g.total_snapshot_size_bytes) || 0,
                    totalDehydrationCount: Number(g.total_dehydration_count) || 0,
                    totalHydrationCount: Number(g.total_hydration_count) || 0,
                    totalLossyHandoffCount: Number(g.total_lossy_handoff_count) || 0,
                    totalTokensInput: tokensInput,
                    totalTokensOutput: Number(g.total_tokens_output) || 0,
                    totalTokensCacheRead: tokensCacheRead,
                    totalTokensCacheWrite: Number(g.total_tokens_cache_write) || 0,
                    cacheHitRatio: computeCacheHitRatio(tokensInput, tokensCacheRead),
                };
            }),
            totals: {
                sessionCount: Number(t.session_count) || 0,
                totalSnapshotSizeBytes: Number(t.total_snapshot_size_bytes) || 0,
                totalRawSizeBytes: Number(t.total_raw_size_bytes) || 0,
                totalTokensInput: totalsTokensInput,
                totalTokensOutput: Number(t.total_tokens_output) || 0,
                totalTokensCacheRead: totalsTokensCacheRead,
                totalTokensCacheWrite: Number(t.total_tokens_cache_write) || 0,
                cacheHitRatio: computeCacheHitRatio(totalsTokensInput, totalsTokensCacheRead),
            },
        };
    }

    async getUserStats(opts?: { includeDeleted?: boolean; since?: Date }): Promise<UserStats> {
        const includeDeleted = opts?.includeDeleted ?? false;
        const since = opts?.since ?? null;
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getUserStatsByModel}($1, $2)`,
            [includeDeleted, since],
        );

        const byOwner = new Map<string, UserStatsBucket>();
        let earliestSessionCreatedAt: number | null = null;
        const totals = {
            sessionCount: 0,
            totalSnapshotSizeBytes: 0,
            totalOrchestrationHistorySizeBytes: 0,
            totalTokensInput: 0,
            totalTokensOutput: 0,
            totalTokensCacheRead: 0,
            totalTokensCacheWrite: 0,
            cacheHitRatio: null as number | null,
        };

        for (const row of rows) {
            const ownerKind = normalizeOwnerKind(row.owner_kind);
            const owner = ownerKind === "user" && row.owner_provider && row.owner_subject
                ? {
                    provider: row.owner_provider,
                    subject: row.owner_subject,
                    email: row.owner_email ?? null,
                    displayName: row.owner_display_name ?? null,
                }
                : null;
            const ownerKey = userStatsOwnerKey(ownerKind, owner);
            const sessionIds = Array.isArray(row.session_ids)
                ? row.session_ids.map((id: unknown) => String(id || "")).filter(Boolean)
                : [];
            const tokensInput = Number(row.total_tokens_input) || 0;
            const tokensCacheRead = Number(row.total_tokens_cache_read) || 0;
            const modelBucket: UserStatsModelBucket = {
                model: row.model ?? null,
                sessionIds,
                sessionCount: Number(row.session_count) || 0,
                turnCount: Number(row.turn_count) || 0,
                totalSnapshotSizeBytes: Number(row.total_snapshot_size_bytes) || 0,
                totalOrchestrationHistorySizeBytes: 0,
                totalDehydrationCount: Number(row.total_dehydration_count) || 0,
                totalHydrationCount: Number(row.total_hydration_count) || 0,
                totalLossyHandoffCount: Number(row.total_lossy_handoff_count) || 0,
                totalTokensInput: tokensInput,
                totalTokensOutput: Number(row.total_tokens_output) || 0,
                totalTokensCacheRead: tokensCacheRead,
                totalTokensCacheWrite: Number(row.total_tokens_cache_write) || 0,
                cacheHitRatio: computeCacheHitRatio(tokensInput, tokensCacheRead),
            };

            let bucket = byOwner.get(ownerKey);
            if (!bucket) {
                bucket = {
                    ownerKind,
                    owner,
                    sessionIds: [],
                    sessionCount: 0,
                    totalSnapshotSizeBytes: 0,
                    totalOrchestrationHistorySizeBytes: 0,
                    totalTokensInput: 0,
                    totalTokensOutput: 0,
                    totalTokensCacheRead: 0,
                    totalTokensCacheWrite: 0,
                    cacheHitRatio: null,
                    byModel: [],
                };
                byOwner.set(ownerKey, bucket);
            }

            bucket.byModel.push(modelBucket);
            bucket.sessionIds.push(...sessionIds);
            bucket.sessionCount += modelBucket.sessionCount;
            bucket.totalSnapshotSizeBytes += modelBucket.totalSnapshotSizeBytes;
            bucket.totalTokensInput += modelBucket.totalTokensInput;
            bucket.totalTokensOutput += modelBucket.totalTokensOutput;
            bucket.totalTokensCacheRead += modelBucket.totalTokensCacheRead;
            bucket.totalTokensCacheWrite += modelBucket.totalTokensCacheWrite;

            totals.sessionCount += modelBucket.sessionCount;
            totals.totalSnapshotSizeBytes += modelBucket.totalSnapshotSizeBytes;
            totals.totalTokensInput += modelBucket.totalTokensInput;
            totals.totalTokensOutput += modelBucket.totalTokensOutput;
            totals.totalTokensCacheRead += modelBucket.totalTokensCacheRead;
            totals.totalTokensCacheWrite += modelBucket.totalTokensCacheWrite;

            if (row.earliest_session_created_at) {
                const ts = new Date(row.earliest_session_created_at).getTime();
                if (Number.isFinite(ts) && (earliestSessionCreatedAt == null || ts < earliestSessionCreatedAt)) {
                    earliestSessionCreatedAt = ts;
                }
            }
        }

        const users = Array.from(byOwner.values()).map((bucket) => ({
            ...bucket,
            sessionIds: [...new Set(bucket.sessionIds)],
            cacheHitRatio: computeCacheHitRatio(bucket.totalTokensInput, bucket.totalTokensCacheRead),
            byModel: bucket.byModel.sort((a, b) =>
                (b.totalTokensInput - a.totalTokensInput)
                || String(a.model || "").localeCompare(String(b.model || "")),
            ),
        })).sort((a, b) =>
            (b.totalTokensInput - a.totalTokensInput)
            || (b.totalSnapshotSizeBytes - a.totalSnapshotSizeBytes)
            || userStatsOwnerLabel(a).localeCompare(userStatsOwnerLabel(b)),
        );

        return {
            windowStart: opts?.since ? opts.since.getTime() : null,
            earliestSessionCreatedAt,
            users,
            totals: {
                ...totals,
                cacheHitRatio: computeCacheHitRatio(totals.totalTokensInput, totals.totalTokensCacheRead),
            },
        };
    }

    async upsertSessionMetricSummary(sessionId: string, updates: SessionMetricSummaryUpsert): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.upsertSessionMetricSummary}($1, $2)`,
            [sessionId, JSON.stringify(updates)],
        );
    }

    async getUserProfile(principal: UserPrincipal): Promise<UserProfile | null> {
        const provider = principal?.provider?.trim();
        const subject = principal?.subject?.trim();
        if (!provider || !subject) return null;
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getUserProfile}($1, $2)`,
            [provider, subject],
        );
        if (rows.length === 0) return null;
        return rowToUserProfile(rows[0]);
    }

    async getUserGitHubCopilotKey(principal: UserPrincipal): Promise<string | null> {
        const provider = principal?.provider?.trim();
        const subject = principal?.subject?.trim();
        if (!provider || !subject) return null;
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.getUserGitHubCopilotKey}($1, $2) AS key`,
            [provider, subject],
        );
        const raw = rows[0]?.key;
        if (raw == null) return null;
        const text = String(raw);
        return text.length === 0 ? null : text;
    }

    async setUserProfileSettings(principal: UserPrincipal, settings: Record<string, unknown>): Promise<UserProfile> {
        const provider = principal?.provider?.trim();
        const subject = principal?.subject?.trim();
        if (!provider || !subject) {
            throw new Error("setUserProfileSettings: provider and subject are required");
        }
        const safeSettings = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
        // FU-20 (review UI2-F2): the stored document's "seen" receipts are merged into the written one by MAX, under a lock on
        // the person's row, so a second device's older whole-profile save cannot undo what this person has already seen.
        const s = `"${this.sql.schema}"`;
        const client = await this.pool.connect();
        let released = false;
        try {
            // READ COMMITTED whatever the connection's default: after waiting for the lock, the read sees the other save.
            await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
            const { rows } = await client.query(
                `SELECT profile_settings FROM ${s}.users WHERE provider = $1 AND subject = $2 FOR UPDATE`, [provider, subject]);
            const stored = rows[0]?.profile_settings ?? null;
            const omitted = profileReceiptOmittedSessions(stored, safeSettings);
            const live = new Set<string>();
            if (omitted.length) {
                const found = await client.query(
                    `SELECT session_id FROM ${s}.sessions WHERE session_id = ANY($1::text[]) AND deleted_at IS NULL`, [omitted]);
                for (const row of found.rows) live.add(String(row.session_id));
            }
            const merged = mergeProfileReceipts(stored, safeSettings, id => live.has(id));
            await client.query(
                `SELECT ${this.sql.fn.setUserProfileSettings}($1, $2, $3, $4, $5::jsonb)`,
                [
                    provider,
                    subject,
                    principal.email ?? null,
                    principal.displayName ?? null,
                    JSON.stringify(merged),
                ],
            );
            await client.query("COMMIT");
        } catch (err) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                released = true;
                client.release(rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)));
            }
            throw err;
        } finally {
            if (!released) client.release();
        }
        const profile = await this.getUserProfile(principal);
        if (!profile) {
            throw new Error("setUserProfileSettings: failed to read back the user profile after write");
        }
        return profile;
    }

    async setUserGitHubCopilotKey(principal: UserPrincipal, key: string | null): Promise<UserProfile> {
        const provider = principal?.provider?.trim();
        const subject = principal?.subject?.trim();
        if (!provider || !subject) {
            throw new Error("setUserGitHubCopilotKey: provider and subject are required");
        }
        const normalized = typeof key === "string" && key.trim().length > 0 ? key.trim() : null;
        await this.pool.query(
            `SELECT ${this.sql.fn.setUserGitHubCopilotKey}($1, $2, $3, $4, $5)`,
            [
                provider,
                subject,
                principal.email ?? null,
                principal.displayName ?? null,
                normalized,
            ],
        );
        const profile = await this.getUserProfile(principal);
        if (!profile) {
            throw new Error("setUserGitHubCopilotKey: failed to read back the user profile after write");
        }
        return profile;
    }

    async getUserRole(principal: UserPrincipal): Promise<UserRoleInfo> {
        const provider = principal?.provider?.trim();
        const subject = principal?.subject?.trim();
        if (!provider || !subject) return { role: null, seenAt: null };
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getUserRole}($1, $2)`,
            [provider, subject],
        );
        // No row and a NULL role are the same answer. Collapsing them here
        // keeps every caller from having to remember that they are.
        if (rows.length === 0) return { role: null, seenAt: null };
        const seenAtRaw = rows[0]?.role_seen_at;
        return {
            role: normalizeUserRole(rows[0]?.role),
            seenAt: seenAtRaw ? new Date(seenAtRaw) : null,
        };
    }

    async setUserRole(principal: UserPrincipal, role: string | null): Promise<UserRoleValue | null> {
        const provider = principal?.provider?.trim();
        const subject = principal?.subject?.trim();
        if (!provider || !subject) {
            throw new Error("setUserRole: provider and subject are required");
        }
        // Normalize on the way in as well as in SQL. The proc is authoritative
        // (it is what protects the column from any other caller), but doing it
        // here too means the value returned to the portal is the value stored,
        // without a read-back.
        const normalized = normalizeUserRole(role);
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.setUserRole}($1, $2, $3, $4, $5) AS role`,
            [
                provider,
                subject,
                principal.email ?? null,
                principal.displayName ?? null,
                normalized,
            ],
        );
        return normalizeUserRole(rows[0]?.role);
    }

    async pruneDeletedSummaries(olderThan: Date): Promise<number> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.pruneDeletedSummaries}($1) AS deleted_count`,
            [olderThan],
        );
        return Number(rows[0]?.deleted_count) || 0;
    }

    async getSessionSkillUsage(sessionId: string, opts?: { since?: Date }): Promise<SkillUsageRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionSkillUsage}($1, $2)`,
            [sessionId, opts?.since ?? null],
        );
        return rows.map(rowToSkillUsageRow);
    }

    async getSessionTreeSkillUsage(sessionId: string, opts?: { since?: Date }): Promise<SessionTreeSkillUsage> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionTreeSkillUsage}($1, $2)`,
            [sessionId, opts?.since ?? null],
        );

        const perSessionMap = new Map<string, { agentId: string | null; skills: SkillUsageRow[] }>();
        const rolledUpMap = new Map<string, SkillUsageRow>();
        let totalInvocations = 0;

        for (const r of rows) {
            const sid = String(r.session_id);
            const item = rowToSkillUsageRow(r);
            const bucket = perSessionMap.get(sid)
                ?? ({ agentId: (r.agent_id ?? null) as string | null, skills: [] as SkillUsageRow[] });
            bucket.skills.push(item);
            perSessionMap.set(sid, bucket);

            const key = `${item.kind}\u0001${item.name}\u0001${item.pluginName ?? ""}\u0001${item.pluginVersion ?? ""}`;
            const existing = rolledUpMap.get(key);
            if (existing) {
                existing.invocations += item.invocations;
                if (item.firstUsedAt < existing.firstUsedAt) existing.firstUsedAt = item.firstUsedAt;
                if (item.lastUsedAt > existing.lastUsedAt) existing.lastUsedAt = item.lastUsedAt;
            } else {
                rolledUpMap.set(key, { ...item });
            }
            totalInvocations += item.invocations;
        }

        const rolledUp = Array.from(rolledUpMap.values()).sort((a, b) =>
            b.invocations - a.invocations || b.lastUsedAt.getTime() - a.lastUsedAt.getTime(),
        );

        const perSession = Array.from(perSessionMap.entries()).map(([sid, bucket]) => ({
            sessionId: sid,
            agentId: bucket.agentId,
            skills: bucket.skills,
        }));

        return {
            rootSessionId: sessionId,
            perSession,
            rolledUp,
            totalInvocations,
        };
    }

    async getFleetSkillUsage(opts?: { since?: Date; includeDeleted?: boolean }): Promise<FleetSkillUsage> {
        const since = opts?.since ?? null;
        const includeDeleted = opts?.includeDeleted ?? false;
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getFleetSkillUsage}($1, $2)`,
            [since, includeDeleted],
        );
        return {
            windowStart: opts?.since ? opts.since.getTime() : null,
            rows: rows.map((r: any): FleetSkillUsageRow => ({
                ...rowToSkillUsageRow(r),
                agentId: r.agent_id ?? null,
                sessionCount: Number(r.session_count) || 0,
            })),
        };
    }

    async getSessionRetrievalUsage(sessionId: string, opts?: { since?: Date }): Promise<RetrievalUsageRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionRetrievalUsage}($1, $2)`,
            [sessionId, opts?.since ?? null],
        );
        return rows.map(rowToRetrievalUsageRow);
    }

    async getSessionTreeRetrievalUsage(sessionId: string, opts?: { since?: Date }): Promise<SessionTreeRetrievalUsage> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionTreeRetrievalUsage}($1, $2)`,
            [sessionId, opts?.since ?? null],
        );

        const perSessionMap = new Map<string, { agentId: string | null; rows: RetrievalUsageRow[] }>();
        const rolledUpMap = new Map<string, RetrievalUsageRow>();
        let totalCalls = 0;

        for (const r of rows) {
            const sid = String(r.session_id);
            const item = rowToRetrievalUsageRow(r);
            const bucket = perSessionMap.get(sid)
                ?? ({ agentId: (r.agent_id ?? null) as string | null, rows: [] as RetrievalUsageRow[] });
            bucket.rows.push(item);
            perSessionMap.set(sid, bucket);

            const key = `${item.surface}\u0001${item.operation}\u0001${item.namespace ?? ""}`;
            const existing = rolledUpMap.get(key);
            if (existing) {
                const nextCalls = existing.calls + item.calls;
                existing.totalResults += item.totalResults;
                existing.totalDurationMs = sumNullable(existing.totalDurationMs, item.totalDurationMs);
                existing.calls = nextCalls;
                existing.avgResults = nextCalls > 0 ? existing.totalResults / nextCalls : 0;
                existing.avgDurationMs = existing.totalDurationMs != null && nextCalls > 0 ? existing.totalDurationMs / nextCalls : null;
                if (item.firstUsedAt < existing.firstUsedAt) existing.firstUsedAt = item.firstUsedAt;
                if (item.lastUsedAt > existing.lastUsedAt) existing.lastUsedAt = item.lastUsedAt;
            } else {
                rolledUpMap.set(key, { ...item });
            }
            totalCalls += item.calls;
        }

        const rolledUp = Array.from(rolledUpMap.values()).sort((a, b) =>
            b.calls - a.calls || b.lastUsedAt.getTime() - a.lastUsedAt.getTime(),
        );
        const perSession = Array.from(perSessionMap.entries()).map(([sid, bucket]) => ({
            sessionId: sid,
            agentId: bucket.agentId,
            rows: bucket.rows,
        }));

        return { rootSessionId: sessionId, perSession, rolledUp, totalCalls };
    }

    async getFleetRetrievalUsage(opts?: { since?: Date; includeDeleted?: boolean }): Promise<FleetRetrievalUsage> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getFleetRetrievalUsage}($1, $2)`,
            [opts?.since ?? null, opts?.includeDeleted ?? false],
        );
        return {
            windowStart: opts?.since ? opts.since.getTime() : null,
            rows: rows.map((r: any): FleetRetrievalUsageRow => ({
                ...rowToRetrievalUsageRow(r),
                agentId: r.agent_id ?? null,
                sessionCount: Number(r.session_count) || 0,
            })),
        };
    }

    async getSessionGraphNodeUsage(sessionId: string, opts?: { since?: Date; limit?: number; nodeKeyLike?: string; kind?: GraphNodeUsageKind }): Promise<GraphNodeUsageRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionGraphNodeUsage}($1, $2, $3, $4, $5)`,
            [sessionId, opts?.since ?? null, opts?.limit ?? null, opts?.nodeKeyLike ?? null, opts?.kind ?? null],
        );
        return rows.map(rowToGraphNodeUsageRow);
    }

    async getFleetGraphNodeUsage(opts?: { since?: Date; includeDeleted?: boolean; limit?: number; nodeKeyLike?: string; kind?: GraphNodeUsageKind }): Promise<FleetGraphNodeUsage> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getFleetGraphNodeUsage}($1, $2, $3, $4, $5)`,
            [opts?.since ?? null, opts?.includeDeleted ?? false, opts?.limit ?? null, opts?.nodeKeyLike ?? null, opts?.kind ?? null],
        );
        return {
            windowStart: opts?.since ? opts.since.getTime() : null,
            rows: rows.map((r: any): FleetGraphNodeUsageRow => ({
                ...rowToGraphNodeUsageRow(r),
                agentId: r.agent_id ?? null,
                sessionCount: Number(r.session_count) || 0,
            })),
        };
    }

    async getSessionGraphEdgeSearchUsage(sessionId: string, opts?: { since?: Date; limit?: number }): Promise<GraphEdgeSearchUsageRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionGraphEdgeSearchUsage}($1, $2, $3)`,
            [sessionId, opts?.since ?? null, opts?.limit ?? null],
        );
        return rows.map(rowToGraphEdgeSearchUsageRow);
    }

    // ── Agent packages (migration 0038) ──────────────────────

    async workerHeartbeat(input: WorkerHeartbeatInput): Promise<EffectiveDirective[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.workerHeartbeat}($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
                input.workerNodeId,
                input.pool ?? null,
                input.phase ?? "ready",
                input.owner?.provider ?? null,
                input.owner?.subject ?? null,
                JSON.stringify(input.info ?? {}),
                JSON.stringify(input.health ?? {}),
                JSON.stringify(input.state ?? {}),
            ],
        );
        return rows.map((row: any) => ({
            domain: row.domain,
            epoch: Number(row.epoch) || 0,
            actuation: row.actuation === "external" ? "external" as const : "worker" as const,
            desired: row.desired ?? {},
        }));
    }

    async listWorkers(): Promise<WorkerRow[]> {
        const { rows } = await this.pool.query(`SELECT * FROM ${this.sql.fn.listWorkers}()`);
        return rows.map((row: any) => ({
            workerNodeId: row.worker_node_id,
            pool: row.pool,
            phase: (["starting", "ready", "draining"].includes(row.phase) ? row.phase : "ready") as WorkerPhase,
            owner: rowToAgentPrincipal(row),
            registeredAt: new Date(row.registered_at),
            updatedAt: new Date(row.updated_at),
            info: row.info ?? {},
            health: row.health ?? {},
            state: row.state ?? {},
        }));
    }

    async readToolsSandboxWorkerFleetStatus(opts?: {
        liveWindowMs?: number;
        pool?: string;
        now?: Date;
    }): Promise<ToolsSandboxWorkerFleetStatus> {
        const { rows } = await this.pool.query(
            `SELECT w.worker_node_id, w.pool, w.phase, w.owner_provider, w.owner_subject,
                    w.registered_at, w.updated_at, w.info, w.health, w.state,
                    COALESCE($1::timestamptz, now()) AS ref_ts
               FROM ${this.sql.fn.listWorkers}() w`,
            [opts?.now ?? null],
        );
        const refNow = rows.length > 0 && rows[0].ref_ts ? new Date(rows[0].ref_ts) : (opts?.now ?? new Date());
        const workers: WorkerRow[] = rows.map((row: any) => ({
            workerNodeId: row.worker_node_id,
            pool: row.pool,
            phase: (["starting", "ready", "draining"].includes(row.phase) ? row.phase : "ready") as WorkerPhase,
            owner: rowToAgentPrincipal(row),
            registeredAt: new Date(row.registered_at),
            updatedAt: new Date(row.updated_at),
            info: row.info ?? {},
            health: row.health ?? {},
            state: row.state ?? {},
        }));
        return summarizeToolsSandboxWorkerFleet(workers, {
            ...(opts?.liveWindowMs !== undefined ? { liveWindowMs: opts.liveWindowMs } : {}),
            ...(opts?.pool !== undefined ? { pool: opts.pool } : {}),
            now: refNow,
        });
    }

    async fleetDirectiveBump(domain: string, opts: {
        pool?: string | null;
        workerNodeId?: string | null;
        desired?: Record<string, unknown> | null;
        actuation?: "worker" | "external";
        updatedBy?: string | null;
    } = {}): Promise<number> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.fleetDirectiveBump}($1, $2, $3, $4, $5, $6) AS epoch`,
            [
                domain,
                opts.pool ?? null,
                opts.workerNodeId ?? null,
                opts.desired == null ? null : JSON.stringify(opts.desired),
                opts.actuation ?? null,
                opts.updatedBy ?? null,
            ],
        );
        return Number(rows[0]?.epoch) || 0;
    }

    async getFleetDirectives(): Promise<FleetDirectiveRow[]> {
        const { rows } = await this.pool.query(`SELECT * FROM ${this.sql.fn.getFleetDirectives}()`);
        return rows.map((row: any) => ({
            domain: row.domain,
            pool: row.pool,
            workerNodeId: row.worker_node_id,
            epoch: Number(row.epoch) || 0,
            actuation: row.actuation === "external" ? "external" as const : "worker" as const,
            desired: row.desired ?? {},
            updatedAt: new Date(row.updated_at),
            updatedBy: row.updated_by ?? null,
        }));
    }

    async agentRegistryEpoch(): Promise<number> {
        const { rows } = await this.pool.query(`SELECT ${this.sql.fn.agentRegistryEpoch}() AS epoch`);
        return Number(rows[0]?.epoch ?? 0);
    }

    async registerAgentSource(source: {
        sourceId: string;
        kind: "github" | "ado" | "url" | "upload";
        scope: AgentPackageScope;
        repoUrl?: string | null;
        ref?: string | null;
        path?: string | null;
        url?: string | null;
        authToken?: string | null;
        autoSync?: boolean;
        owner: AgentPrincipal | null;
        createdBy?: string | null;
    }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.registerAgentSource}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
                source.sourceId, source.kind, source.scope, source.repoUrl ?? null, source.ref ?? null,
                source.path ?? null, source.url ?? null, source.authToken ?? null,
                source.autoSync ?? false, source.owner?.provider ?? null,
                source.owner?.subject ?? null, source.createdBy ?? null,
            ],
        );
    }

    async listAgentSources(viewer: AgentPrincipal | null, isAdmin: boolean): Promise<AgentSourceRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listAgentSources}($1, $2, $3)`,
            [viewer?.provider ?? null, viewer?.subject ?? null, isAdmin],
        );
        return rows.map(rowToAgentSourceRow);
    }

    async getAgentSource(sourceId: string): Promise<AgentSourceRow | null> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getAgentSource}($1)`,
            [sourceId],
        );
        return rows.length > 0 ? rowToAgentSourceRow(rows[0]) : null;
    }

    async getAgentSourceToken(sourceId: string): Promise<string | null> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.getAgentSourceToken}($1) AS token`,
            [sourceId],
        );
        return rows[0]?.token ?? null;
    }

    async updateAgentSourceSync(sourceId: string, status: string, error: string | null, commitSha: string | null): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.updateAgentSourceSync}($1, $2, $3, $4)`,
            [sourceId, status, error, commitSha],
        );
    }

    async deleteAgentSource(sourceId: string, actor: AgentPrincipal | null, isAdmin: boolean): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.deleteAgentSource}($1, $2, $3, $4)`,
            [sourceId, actor?.provider ?? null, actor?.subject ?? null, isAdmin],
        );
    }

    async publishAgentPackage(input: PublishAgentPackageInput): Promise<PublishAgentPackageResult> {
        const packageId = randomUUID();
        const versionId = randomUUID();
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.publishAgentPackage}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
            [
                packageId, versionId, input.name, input.scope,
                input.owner?.provider ?? null, input.owner?.subject ?? null,
                input.sourceId, input.semver, input.sha256, input.sizeBytes,
                input.artifactFilename, input.commitSha,
                JSON.stringify(input.manifest ?? {}), input.createdBy, input.isAdmin,
            ],
        );
        const row = rows[0] ?? {};
        return {
            status: row.status === "noop" ? "noop" : "published",
            packageId: String(row.package_id ?? packageId),
            versionId: String(row.version_id ?? versionId),
        };
    }

    async listAgentPackages(viewer: AgentPrincipal | null, isAdmin: boolean): Promise<AgentPackageSummary[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listAgentPackages}($1, $2, $3)`,
            [viewer?.provider ?? null, viewer?.subject ?? null, isAdmin],
        );
        const packages: AgentPackageSummary[] = rows.map(rowToAgentPackageSummary);
        const contributors = await this.listAgentPackageContributors(packages.map((p) => p.packageId));
        for (const pkg of packages) pkg.contributors = contributors.get(pkg.packageId) ?? [];
        return packages;
    }

    /**
     * Editors and version publishers for packages the caller already listed
     * for this viewer. One query for the whole list, so the portal's Find
     * never fetches per keystroke. A failure here leaves the list usable.
     */
    private async listAgentPackageContributors(packageIds: string[]): Promise<Map<string, AgentPackageContributor[]>> {
        const byPackage = new Map<string, AgentPackageContributor[]>();
        if (packageIds.length === 0) return byPackage;
        const s = `"${this.sql.schema}"`;
        try {
            const { rows } = await this.pool.query(
                `SELECT e.package_id, 'editor' AS role, u.display_name, u.email, min(e.granted_at) AS seen_at
                   FROM ${s}.agent_package_editors e
                   JOIN ${s}.users u ON u.user_id = e.user_id
                  WHERE e.package_id = ANY($1::text[])
                  GROUP BY e.package_id, u.display_name, u.email
                 UNION ALL
                 SELECT v.package_id, 'publisher' AS role, v.created_by AS display_name, NULL AS email, min(v.created_at) AS seen_at
                   FROM ${s}.agent_package_versions v
                  WHERE v.package_id = ANY($1::text[]) AND btrim(coalesce(v.created_by, '')) <> ''
                  GROUP BY v.package_id, v.created_by
                  ORDER BY seen_at`,
                [packageIds],
            );
            for (const row of rows) {
                const list = byPackage.get(row.package_id) ?? [];
                list.push({
                    role: row.role === "editor" ? "editor" : "publisher",
                    displayName: row.display_name ?? null,
                    email: row.email ?? null,
                });
                byPackage.set(row.package_id, list);
            }
        } catch {
            byPackage.clear();
        }
        return byPackage;
    }

    async getAgentPackage(name: string, viewer: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<AgentPackageDetail | null> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getAgentPackage}($1, $2, $3, $4, $5, $6, $7)`,
            [name, viewer?.provider ?? null, viewer?.subject ?? null, isAdmin, ...selectorArgs(selector)],
        );
        if (rows.length === 0) return null;
        const first = rows[0];
        const versions = rows
            .filter((r: any) => r.version_id != null)
            .map(rowToAgentPackageVersion);
        const scope: AgentPackageScope = first.scope === "user" ? "user" : "shared";
        // Editors exist only on the shared copy; the list function pins it.
        const editors = scope === "shared" ? await this.listAgentPackageEditors(name) : [];
        return {
            packageId: first.package_id,
            sourceId: first.source_id ?? null,
            name: first.name,
            scope,
            owner: rowToAgentPrincipal(first),
            enabled: Boolean(first.enabled),
            createdBy: first.created_by ?? null,
            createdAt: new Date(first.created_at),
            // The single-package read is already selector-resolved, so it IS
            // the copy the viewer gets — nothing is shadowing it from here.
            shadowed: false,
            canEdit: Boolean(first.can_edit),
            activeVersionId: first.active_version_id ?? null,
            versions,
            editors,
        };
    }

    /**
     * Which package a name means for this viewer, as a package id.
     *
     * Exposed because the WORKER needs the same answer the API gives: agent
     * binding, package reads and package writes must never disagree about
     * which copy of a name they are talking about.
     */
    async resolveAgentPackageId(
        name: string,
        viewer: AgentPrincipal | null,
        selector?: AgentPackageSelector | null,
        opts?: { requireEnabled?: boolean },
    ): Promise<string | null> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.resolveAgentPackageId}($1, $2, $3, $4, $5, $6, $7) AS package_id`,
            [
                name,
                viewer?.provider ?? null,
                viewer?.subject ?? null,
                ...selectorArgs(selector),
                opts?.requireEnabled !== false,
            ],
        );
        const id = rows[0]?.package_id;
        return id == null ? null : String(id);
    }

    async getAgentPackagesInstallManifest(): Promise<AgentPackageInstallEntry[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getAgentPackagesInstallManifest}()`,
        );
        return rows.map((row: any) => ({
            packageId: row.package_id,
            name: row.name,
            scope: row.scope === "user" ? "user" as const : "shared" as const,
            owner: rowToAgentPrincipal(row),
            semver: row.semver,
            sha256: row.sha256,
            sizeBytes: Number(row.size_bytes) || 0,
            artifactFilename: row.artifact_filename,
            manifest: row.manifest ?? {},
        }));
    }

    async setAgentPackageScope(name: string, scope: AgentPackageScope, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.setAgentPackageScope}($1, $2, $3, $4, $5, $6, $7, $8)`,
            [name, scope, actor?.provider ?? null, actor?.subject ?? null, isAdmin, ...selectorArgs(selector)],
        );
    }

    async setAgentPackageEnabled(name: string, enabled: boolean, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.setAgentPackageEnabled}($1, $2, $3, $4, $5, $6, $7, $8)`,
            [name, enabled, actor?.provider ?? null, actor?.subject ?? null, isAdmin, ...selectorArgs(selector)],
        );
    }

    async pinAgentPackageVersion(name: string, semver: string, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.pinAgentPackageVersion}($1, $2, $3, $4, $5, $6, $7, $8)`,
            [name, semver, actor?.provider ?? null, actor?.subject ?? null, isAdmin, ...selectorArgs(selector)],
        );
    }

    async deleteAgentPackage(name: string, actor: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null): Promise<string[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.deleteAgentPackage}($1, $2, $3, $4, $5, $6, $7)`,
            [name, actor?.provider ?? null, actor?.subject ?? null, isAdmin, ...selectorArgs(selector)],
        );
        return rows.map((r: any) => String(r.artifact_filename)).filter(Boolean);
    }

    async isAgentPackageEditor(packageId: string, principal: AgentPrincipal | null): Promise<boolean> {
        if (!principal?.provider || !principal?.subject) return false;
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.isAgentPackageEditor}($1, $2, $3) AS is_editor`,
            [packageId, principal.provider, principal.subject],
        );
        return Boolean(rows[0]?.is_editor);
    }

    async grantAgentPackageEditor(name: string, grantee: AgentPrincipal, actor: AgentPrincipal | null, isAdmin: boolean): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.grantAgentPackageEditor}($1, $2, $3, $4, $5, $6)`,
            [name, grantee.provider, grantee.subject, actor?.provider ?? null, actor?.subject ?? null, isAdmin],
        );
    }

    async revokeAgentPackageEditor(name: string, grantee: AgentPrincipal, actor: AgentPrincipal | null, isAdmin: boolean): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.revokeAgentPackageEditor}($1, $2, $3, $4, $5, $6)`,
            [name, grantee.provider, grantee.subject, actor?.provider ?? null, actor?.subject ?? null, isAdmin],
        );
    }

    async listAgentPackageEditors(name: string): Promise<AgentPackageEditorInfo[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listAgentPackageEditors}($1)`,
            [name],
        );
        return rows.map(rowToAgentPackageEditor);
    }

    /**
     * How many published version rows reference this artifact blob filename.
     * Blob files are content-addressed (name@semver.sha), so identical bytes
     * published under the same name+semver in two scopes share ONE file. A
     * cleanup path must never delete a blob this reports > 0 for.
     */
    async countAgentPackageArtifactRefs(artifactFilename: string): Promise<number> {
        const { rows } = await this.pool.query(
            `SELECT count(*)::int AS n FROM "${this.sql.schema}".agent_package_versions WHERE artifact_filename = $1`,
            [artifactFilename],
        );
        return Number(rows?.[0]?.n ?? 0);
    }

    async upsertAgentWorkerState(workerNodeId: string, epoch: number, installed: Record<string, unknown>): Promise<void> {
        await this.pool.query(
            `SELECT ${this.sql.fn.upsertAgentWorkerState}($1, $2, $3)`,
            [workerNodeId, epoch, JSON.stringify(installed ?? {})],
        );
    }

    async listAgentWorkerState(): Promise<AgentWorkerStateRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.listAgentWorkerState}()`,
        );
        return rows.map((row: any) => ({
            workerNodeId: row.worker_node_id,
            epoch: Number(row.epoch) || 0,
            installed: row.installed ?? {},
            updatedAt: new Date(row.updated_at),
        }));
    }

    // ── ToolsSandbox lifetime, bindings, leases & cleanup (migration 0115) ───

    private async resolveSessionOwnerInTx(
        client: import("pg").PoolClient,
        sessionId: string,
        explicitOwner: SessionOwnerInfo | null,
    ): Promise<SessionOwnerInfo | null> {
        if (explicitOwner?.provider && explicitOwner?.subject) {
            return explicitOwner;
        }
        const { rows } = await client.query(
            `SELECT u.provider, u.subject, u.email, u.display_name
               FROM "${this.sql.schema}".session_owners so
               JOIN "${this.sql.schema}".users u ON u.user_id = so.user_id
              WHERE so.session_id = $1`,
            [sessionId],
        );
        if (rows.length === 0) return null;
        return {
            provider: rows[0].provider,
            subject: rows[0].subject,
            email: rows[0].email ?? null,
            displayName: rows[0].display_name ?? null,
        };
    }

    private async joinSharedSandboxInTx(
        client: import("pg").PoolClient,
        input: {
            sandboxId: string;
            sessionId: string;
            lifetimeId: string;
            ownerId: string;
            effectiveGrants?: Record<string, unknown> | null;
            workingDirectory?: ToolsSandboxDirectory | null;
            workspaceSpec?: Record<string, unknown> | null;
        },
    ): Promise<{ sandbox: ToolsSandboxRow; binding: SessionSandboxBindingRow }> {
        const s = `"${this.sql.schema}"`;
        // Lock tools_sandboxes FOR UPDATE so joins strictly serialize with deleteToolsSandbox / retireToolsSandbox.
        const { rows: sbRows } = await client.query(
            `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
            [input.sandboxId],
        );
        // Identical code, message, and typed details.reason for missing, non-shared, and non-owner rows (zero existence oracle).
        if (sbRows.length === 0 || sbRows[0].lifetime !== "shared" || sbRows[0].owner_id !== input.ownerId) {
            throw new ToolsSandboxError({
                code: "FORBIDDEN",
                retryable: false,
                message: "Sandbox not found or not accessible.",
                details: { reason: "shared_sandbox_unavailable" },
            });
        }
        const sb = sbRows[0];
        if (sb.compute_state === "preparing") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BUSY",
                retryable: true,
                message: `Sandbox "${input.sandboxId}" is still preparing its workspace.`,
            });
        }
        // Allow joining/restoring a Shared member during 'stopping' (binding has
        // acquire_attempted = FALSE and starts no pod; next tool call gets retryable SANDBOX_BUSY).
        if (sb.compute_state !== "stopped"
            && sb.compute_state !== "starting"
            && sb.compute_state !== "running"
            && sb.compute_state !== "stopping") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Sandbox "${input.sandboxId}" is ${sb.compute_state} and cannot accept joins.`,
            });
        }
        // Validate explicitly requested workspace against the named sandbox's retained checkout under lock.
        if (input.workspaceSpec && typeof input.workspaceSpec === "object") {
            const retainedRaw = sb.workspace_spec && typeof sb.workspace_spec === "object"
                ? (sb.workspace_spec._workspaceSpec !== undefined ? sb.workspace_spec._workspaceSpec : sb.workspace_spec)
                : null;
            const reqRoot = typeof input.workspaceSpec.root === "string" ? input.workspaceSpec.root : "";
            const reqFolder = typeof input.workspaceSpec.folder === "string" ? input.workspaceSpec.folder : "";
            const retRoot = retainedRaw && typeof retainedRaw.root === "string" ? retainedRaw.root : "";
            const retFolder = retainedRaw && typeof retainedRaw.folder === "string" ? retainedRaw.folder : "";
            const reqExtra = Object.entries((input.workspaceSpec.extra ?? {}) as Record<string, import("./types.js").SessionWorkspaceExtra>);
            // What the sandbox really keeps, not what its creation asked for. A provider that does not say it keeps what was asked for.
            const keptExtras = sb.workspace_spec?._keptExtras ?? retainedRaw?.extra;
            const hasExtras = reqExtra.every(([name, asked]) => {
                const kept = keptExtras?.[name];
                return kept && kept.root === asked.root && (kept.folder ?? "") === (asked.folder ?? "") && (!kept.away || asked.required === false);
            });
            if (!retainedRaw || reqRoot !== retRoot || reqFolder !== retFolder || !hasExtras) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_MISMATCH",
                    retryable: false,
                    message: "Requested workspace does not match the named sandbox's retained checkout.",
                });
            }
        }

        // Every way into the sandbox comes through here, and a detach waits for the lock above. So this is the one place
        // that decides who joins: nobody else can write in the session, and a child has a parent that is in the sandbox now.
        const { rows: [may] } = await client.query(
            `SELECT ${otherWriterExists(s)} AS other_writer,
                    c.parent_session_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM ${s}.sessions p
                          JOIN ${s}.session_sandbox_bindings b ON b.session_id = p.session_id AND b.lifetime_id = p.lifetime_id
                         WHERE p.session_id = c.parent_session_id AND b.sandbox_id = $2 AND b.membership_state = 'active') AS parent_left
               FROM ${s}.sessions c WHERE c.session_id = $1`,
            [input.sessionId, input.sandboxId],
        );
        if (may.other_writer) {
            throw new ToolsSandboxError({
                code: "FORBIDDEN",
                retryable: false,
                message: "Additional chat writers are not permitted on sessions bound to a named shared sandbox.",
            });
        }
        if (may.parent_left) {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: "Cannot spawn a child from a detached session.",
            });
        }

        const { rows: [bindingRow] } = await client.query(
            `INSERT INTO ${s}.session_sandbox_bindings
                (session_id, lifetime_id, kind, sandbox_id, effective_grants, working_directory, membership_state)
             VALUES ($1, $2, 'shared', $3, $4::jsonb, $5::jsonb, 'active')
             RETURNING *`,
            [
                input.sessionId,
                input.lifetimeId,
                input.sandboxId,
                JSON.stringify(input.effectiveGrants ?? {}),
                input.workingDirectory ? JSON.stringify(input.workingDirectory) : null,
            ],
        );
        const { rows: [updatedSb] } = await client.query(
            `UPDATE ${s}.tools_sandboxes
                SET version = version + 1, updated_at = now()
              WHERE sandbox_id = $1
             RETURNING *`,
            [input.sandboxId],
        );
        return {
            sandbox: rowToToolsSandboxRow(updatedSb),
            binding: rowToSessionSandboxBindingRow(bindingRow),
        };
    }

    async verifyToolsSandboxBackfill(opts?: { fullScan?: boolean }): Promise<ToolsSandboxBackfillCheck> {
        const s = `"${this.sql.schema}"`;
        const readMarker = async (queryable: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<boolean> => {
            try {
                const { rows } = await queryable.query(
                    `SELECT 1 FROM ${s}.tools_sandbox_migration_markers WHERE marker_key = '0115_backfill_complete' LIMIT 1`,
                );
                return rows.length > 0;
            } catch (err: any) {
                if (err?.code === "42P01") return false;
                throw err;
            }
        };
        const runCountScan = async (queryable: { query: (sql: string, params?: any[]) => Promise<any> }) => {
            const { rows: [counts] } = await queryable.query(
                `SELECT
                    COUNT(*) FILTER (WHERE sess.lifetime_id IS NULL)::int AS missing_lifetime_ids,
                    COUNT(*) FILTER (WHERE b.session_id IS NULL)::int AS missing_bindings
                   FROM ${s}.sessions sess
                   LEFT JOIN ${s}.session_sandbox_bindings b
                     ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id`,
            );
            return {
                missingLifetimeIds: Number(counts?.missing_lifetime_ids ?? 0),
                missingBindings: Number(counts?.missing_bindings ?? 0),
            };
        };

        const hasMarker = await readMarker(this.pool);
        const forceFullScan = opts?.fullScan === true;

        // Fast path: already-migrated schema with marker present -> O(1) lookup, ZERO scan!
        if (!forceFullScan && hasMarker) {
            return { ok: true, missingLifetimeIds: 0, missingBindings: 0 };
        }

        // Marker missing on an already-migrated schema (e.g. upgraded from an earlier
        // draft of 0115 where the marker table/row did not exist yet). If 0115 is recorded as
        // applied in schema_migrations, acquire the migration advisory lock, run the full check
        // ONCE, write the marker if bindings are complete, or refuse without writing if not.
        if (!forceFullScan && !hasMarker) {
            let applied0115 = false;
            try {
                const { rows } = await this.pool.query(
                    `SELECT 1 FROM ${s}.schema_migrations WHERE version = '0115' LIMIT 1`,
                );
                applied0115 = rows.length > 0;
            } catch (err: any) {
                if (err?.code !== "42P01") throw err;
            }
            if (!applied0115) {
                return { ok: false, missingLifetimeIds: 0, missingBindings: 0, missingMarker: true };
            }
            return withCmsMigrationLock(this.pool, this.sql.schema, async (client) => {
                // Re-check inside lock so concurrent pods do not duplicate the one-time scan.
                if (await readMarker(client)) {
                    return { ok: true, missingLifetimeIds: 0, missingBindings: 0 };
                }
                const { missingLifetimeIds, missingBindings } = await runCountScan(client);
                if (missingLifetimeIds > 0 || missingBindings > 0) {
                    return { ok: false, missingLifetimeIds, missingBindings, missingMarker: true };
                }
                await client.query(`
                    CREATE TABLE IF NOT EXISTS ${s}.tools_sandbox_migration_markers (
                        marker_key   TEXT        PRIMARY KEY,
                        completed_at TIMESTAMPTZ NOT NULL DEFAULT now()
                    )
                `);
                await client.query(
                    `INSERT INTO ${s}.tools_sandbox_migration_markers (marker_key)
                     VALUES ('0115_backfill_complete')
                     ON CONFLICT (marker_key) DO NOTHING`,
                );
                return { ok: true, missingLifetimeIds: 0, missingBindings: 0 };
            });
        }

        // Full scan requested explicitly or in the process that just applied 0115.
        const { missingLifetimeIds, missingBindings } = await runCountScan(this.pool);
        const ok = hasMarker && missingLifetimeIds === 0 && missingBindings === 0;
        return {
            ok,
            missingLifetimeIds,
            missingBindings,
            ...(!hasMarker ? { missingMarker: true } : {}),
        };
    }

    async getToolsSandbox(sandboxId: string): Promise<ToolsSandboxRow | null> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT sb.*, u.display_name AS owner_display_name
               FROM ${s}.tools_sandboxes sb
               LEFT JOIN ${s}.users u
                 ON u.provider = sb.owner_provider AND u.subject = sb.owner_subject
              WHERE sb.sandbox_id = $1`,
            [sandboxId],
        );
        return rows.length > 0 ? rowToToolsSandboxRow(rows[0]) : null;
    }

    async listToolsSandboxes(ownerId: string): Promise<ToolsSandboxRow[]> {
        // Single SQL query aggregating member and pending-cleanup counts (zero N+1).
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT sb.*,
                    u.display_name AS owner_display_name,
                    COALESCE((
                        SELECT COUNT(*)::int
                          FROM ${s}.session_sandbox_bindings b
                         WHERE b.sandbox_id = sb.sandbox_id
                           AND b.membership_state IN ('active', 'detaching')
                    ), 0) AS bound_session_count,
                    COALESCE((
                        SELECT COUNT(*)::int
                          FROM ${s}.tools_sandbox_cleanup c
                         WHERE c.sandbox_id = sb.sandbox_id
                           AND c.status <> 'completed'
                    ), 0) AS pending_cleanup_count
               FROM ${s}.tools_sandboxes sb
               LEFT JOIN ${s}.users u
                 ON u.provider = sb.owner_provider AND u.subject = sb.owner_subject
              WHERE sb.owner_id = $1 AND sb.lifetime = 'shared'
              ORDER BY sb.created_at DESC, sb.sandbox_id DESC`,
            [ownerId],
        );
        return rows.map(rowToToolsSandboxRow);
    }

    async listToolsSandboxMembers(sandboxId: string): Promise<Array<SessionSandboxBindingRow & { activeCallCount: number; hasWriterLease: boolean }>> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT b.*,
                    COALESCE((
                        SELECT COUNT(*)::int
                          FROM ${s}.managed_tool_calls c
                         WHERE c.sandbox_id = b.sandbox_id
                           AND c.lifetime_id = b.lifetime_id
                           AND b.membership_state IN ('active', 'detaching')
                           AND ${stillRuns("c")}
                    ), 0) AS active_call_count,
                    EXISTS(
                        SELECT 1
                          FROM ${s}.checkout_writer_leases l
                         WHERE l.sandbox_id = b.sandbox_id
                           AND l.lifetime_id = b.lifetime_id AND NOT ${outsideWriterIsGone("l", s)}
                    ) AS has_writer_lease
               FROM ${s}.session_sandbox_bindings b
              WHERE b.sandbox_id = $1
              ORDER BY b.created_at ASC, b.session_id ASC`,
            [sandboxId],
        );
        return rows.map((row: any) => ({
            ...rowToSessionSandboxBindingRow(row),
            activeCallCount: Number(row.active_call_count ?? 0),
            hasWriterLease: Boolean(row.has_writer_lease),
        }));
    }

    async listToolsSandboxPendingCleanup(sandboxId: string): Promise<Array<{
        scope: ToolsSandboxCleanupScope;
        sandboxId: string;
        sessionId: string | null;
        lifetimeId: string | null;
        allocationId: string | null;
        status: "pending" | "in_progress" | "completed";
    }>> {
        const { rows } = await this.pool.query(
            `SELECT scope, sandbox_id, session_id, lifetime_id, allocation_id, status
               FROM "${this.sql.schema}".tools_sandbox_cleanup
              WHERE sandbox_id = $1 AND status <> 'completed'
              ORDER BY cleanup_id ASC`,
            [sandboxId],
        );
        return rows.map((row: any) => ({
            scope: row.scope as ToolsSandboxCleanupScope,
            sandboxId: String(row.sandbox_id),
            sessionId: row.session_id ? String(row.session_id) : null,
            lifetimeId: row.lifetime_id ? String(row.lifetime_id) : null,
            allocationId: row.allocation_id ? String(row.allocation_id) : null,
            status: row.status as "pending" | "in_progress" | "completed",
        }));
    }

    async clearUserToolsSandboxDefault(ownerId: string): Promise<void> {
        if (!ownerId || ownerId === TOOLS_SANDBOX_DEPLOYMENT_DEFAULT_OWNER_ID) return;
        await this.pool.query(
            `DELETE FROM "${this.sql.schema}".tools_sandbox_defaults
              WHERE scope = 'user' AND owner_id = $1`,
            [ownerId],
        );
    }

    async getSessionSandboxBinding(sessionId: string, lifetimeId?: string): Promise<SessionSandboxBindingRow | null> {
        const s = `"${this.sql.schema}"`;
        if (lifetimeId !== undefined) {
            const { rows } = await this.pool.query(
                `SELECT b.*,
                        sb.compute_state AS sandbox_compute_state,
                        sb.allocation_id AS sandbox_allocation_id
                   FROM ${s}.session_sandbox_bindings b
                   LEFT JOIN ${s}.tools_sandboxes sb ON sb.sandbox_id = b.sandbox_id
                  WHERE b.session_id = $1 AND b.lifetime_id = $2`,
                [sessionId, lifetimeId],
            );
            return rows.length > 0 ? rowToSessionSandboxBindingRow(rows[0]) : null;
        }
        const { rows } = await this.pool.query(
            `SELECT b.*,
                    sb.compute_state AS sandbox_compute_state,
                    sb.allocation_id AS sandbox_allocation_id
               FROM ${s}.sessions sess
               JOIN ${s}.session_sandbox_bindings b
                 ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id
               LEFT JOIN ${s}.tools_sandboxes sb ON sb.sandbox_id = b.sandbox_id
              WHERE sess.session_id = $1`,
            [sessionId],
        );
        return rows.length > 0 ? rowToSessionSandboxBindingRow(rows[0]) : null;
    }

    /**
     * Fail-closed stored binding read. Rejects missing or corrupt bindings with
     * SANDBOX_BINDING_MISSING; never falls back to Worker.
     */
    async requireSessionSandboxBinding(sessionId: string, lifetimeId?: string): Promise<SessionSandboxBindingRow> {
        const binding = await this.getSessionSandboxBinding(sessionId, lifetimeId);
        if (!binding) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${sessionId}" is missing its durable sandbox binding.`,
            });
        }
        if (binding.kind === "null") {
            if (binding.sandboxId !== null) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${sessionId}" has a corrupt null binding with a sandboxId.`,
                });
            }
            requireStoredToolsSandboxSelection({ kind: "null" });
            return binding;
        }
        if (!binding.sandboxId) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${sessionId}" has a managed binding without a sandboxId.`,
            });
        }
        const sandbox = await this.getToolsSandbox(binding.sandboxId);
        if (!sandbox) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${sessionId}" points to missing sandbox "${binding.sandboxId}".`,
            });
        }
        requireStoredToolsSandboxSelection(
            binding.kind === "dedicated"
                ? { kind: "dedicated", profileId: sandbox.profileId }
                : { kind: "shared", sandboxId: binding.sandboxId },
        );
        return binding;
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ReserveSharedToolsSandbox
    async reserveSharedToolsSandbox(input: ReserveSharedToolsSandboxInput): Promise<ReserveSharedToolsSandboxResult> {
        const s = `"${this.sql.schema}"`;
        if (!isValidToolsSandboxIdentifier(input.requestKey) || !isValidToolsSandboxIdentifier(input.name)
            || !isValidToolsSandboxIdentifier(input.inputHash) || !isValidToolsSandboxIdentifier(input.providerId)
            || !isValidToolsSandboxIdentifier(input.profileId) || !isValidToolsSandboxIdentifier(input.profileRevision)) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Shared sandbox reservation requires valid requestKey, name, inputHash, and profile identifiers.",
            });
        }
        if (!input.owner?.provider || !input.owner?.subject) {
            throw new ToolsSandboxError({
                code: "FORBIDDEN",
                retryable: false,
                message: "Authenticated owner is required to create a shared sandbox.",
            });
        }
        const ownerId = canonicalToolsSandboxOwnerId(input.owner);
        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Serialize concurrent creations sharing the same (owner_id, request_key)
            // even before the receipt row exists, preventing NAME_IN_USE or raw 23505 races.
            await client.query(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
                [`pilotswarm:tsbx-create:${this.sql.schema}:${ownerId}:${input.requestKey}`],
            );
            const { rows: existingReceipts } = await client.query(
                `SELECT r.input_hash, r.sandbox_id, r.receipt
                   FROM ${s}.tools_sandbox_creation_receipts r
                  WHERE r.owner_id = $1 AND r.request_key = $2
                  FOR UPDATE`,
                [ownerId, input.requestKey],
            );
            if (existingReceipts.length > 0) {
                const rec = existingReceipts[0];
                if (rec.input_hash !== input.inputHash) {
                    throw new ToolsSandboxError({
                        code: "IDEMPOTENCY_CONFLICT",
                        retryable: false,
                        message: `Idempotency key "${input.requestKey}" was already used with different inputs.`,
                    });
                }
                const { rows: [sbRow] } = await client.query(
                    `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1`,
                    [rec.sandbox_id],
                );
                await commitEarly();
                return {
                    replayed: true,
                    sandbox: rowToToolsSandboxRow(sbRow),
                    receipt: (rec.receipt ?? {}) as Record<string, unknown>,
                };
            }

            const sandboxId = `box-${randomUUID()}`;
            const reservationKey = generateToolsSandboxReservationKey();
            let sbRow: any;
            try {
                const inserted = await client.query(
                    `INSERT INTO ${s}.tools_sandboxes
                        (sandbox_id, owner_id, owner_provider, owner_subject, lifetime, name,
                         provider_id, profile_id, profile_revision, profile_snapshot, workspace_spec, reservation_key, compute_state, version)
                     VALUES ($1, $2, $3, $4, 'shared', $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, 'preparing', 1)
                     RETURNING *`,
                    [
                        sandboxId,
                        ownerId,
                        input.owner.provider,
                        input.owner.subject,
                        input.name,
                        input.providerId,
                        input.profileId,
                        input.profileRevision,
                        input.profileSnapshot ? JSON.stringify(input.profileSnapshot) : null,
                        input.workspaceSpec ? JSON.stringify(input.workspaceSpec) : null,
                        reservationKey,
                    ],
                );
                sbRow = inserted.rows[0];
            } catch (err: any) {
                if (err?.code === "23505" && String(err?.constraint ?? "").includes("owner_active_name")) {
                    throw new ToolsSandboxError({
                        code: "NAME_IN_USE",
                        retryable: false,
                        message: `Sandbox name "${input.name}" is already in use.`,
                    });
                }
                throw err;
            }

            const receipt = {
                sandboxId,
                name: input.name,
                providerId: input.providerId,
                profileId: input.profileId,
                profileRevision: input.profileRevision,
            };
            await client.query(
                `INSERT INTO ${s}.tools_sandbox_creation_receipts
                    (owner_id, request_key, input_hash, sandbox_id, receipt)
                 VALUES ($1, $2, $3, $4, $5::jsonb)`,
                [ownerId, input.requestKey, input.inputHash, sandboxId, JSON.stringify(receipt)],
            );
            await commitEarly();
            return {
                replayed: false,
                sandbox: rowToToolsSandboxRow(sbRow),
                receipt,
            };
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CompleteSharedToolsSandboxRetention
    async completeSharedToolsSandboxRetention(input: {
        sandboxId: string;
        workspaceRef: string;
        workspaceRevision?: string | null;
        workspaceSummary?: Record<string, unknown> | null;
        /** The root whose service keeps the folders. */
        keptBy?: string;
        keptExtras?: Record<string, { root: string; folder?: string; away?: true }>;
    }): Promise<ToolsSandboxRow> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            const { rows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            if (rows.length === 0) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" not found.`,
                });
            }
            const cur = rows[0];
            // Two requests with one key both ask for the folders, and get the same ones. The second answer changes nothing.
            if (cur.workspace_ref === input.workspaceRef && !["preparing", "deleting", "deleted"].includes(cur.compute_state)) {
                await commitEarly();
                return rowToToolsSandboxRow(cur);
            }
            // The administrator who retired it was told that the files in the folders stay.
            if (cur.retired_at !== null && cur.workspace_ref !== null) {
                await commitEarly();
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" was retired. Files in its folders stay; files that were only in the sandbox are deleted.`,
                });
            }
            if (cur.compute_state !== "preparing") {
                // Folders that this sandbox does not use, or does not use any more, are released, so that the late hold cannot leak.
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Rearm
                const payload = JSON.stringify({
                    sandboxId: cur.sandbox_id,
                    ownerId: cur.owner_id,
                    owner: cur.owner_provider && cur.owner_subject
                        ? { provider: cur.owner_provider, subject: cur.owner_subject }
                        : undefined,
                    lifetime: cur.lifetime as ToolsSandboxMode,
                    workspaceRef: input.workspaceRef,
                    keptBy: input.keptBy,
                });
                await client.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, workspace_ref, release_payload)
                     VALUES ('workspace', $1, $2, $3::jsonb)
                     ON CONFLICT (sandbox_id) WHERE scope = 'workspace' DO UPDATE SET ${QUEUE_WORKSPACE_RELEASE_AGAIN}`,
                    [cur.sandbox_id, input.workspaceRef, payload],
                );
                await commitEarly();
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" is no longer preparing; scheduled workspace cleanup for late retention.`,
                });
            }
            // Persist workspaceSummary alongside workspace_spec so getToolsSandbox
            // serves live workspace details across replicas without an extra migration.
            const nextWorkspaceSpec = input.workspaceSummary !== undefined || input.keptBy || input.keptExtras
                ? {
                    _workspaceSpec: cur.workspace_spec && typeof cur.workspace_spec === "object" && "_workspaceSpec" in cur.workspace_spec
                        ? cur.workspace_spec._workspaceSpec
                        : (cur.workspace_spec ?? null),
                    ...(input.workspaceSummary !== undefined ? { _workspaceSummary: input.workspaceSummary } : {}),
                    ...(input.keptBy ? { _keptBy: input.keptBy } : {}),
                    ...(input.keptExtras ? { _keptExtras: input.keptExtras } : {}),
                }
                : cur.workspace_spec;
            const { rows: [updated] } = await client.query(
                `UPDATE ${s}.tools_sandboxes
                    SET workspace_ref = $2,
                        workspace_revision = $3,
                        workspace_spec = $4::jsonb,
                        compute_state = 'stopped',
                        version = version + 1,
                        updated_at = now()
                  WHERE sandbox_id = $1
                 RETURNING *`,
                [input.sandboxId, input.workspaceRef, input.workspaceRevision ?? null, nextWorkspaceSpec ? JSON.stringify(nextWorkspaceSpec) : null],
            );
            await commitEarly();
            return rowToToolsSandboxRow(updated);
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla AbortSharedToolsSandboxPreparation
    async abortSharedToolsSandboxPreparation(sandboxId: string): Promise<ToolsSandboxRow | null> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            const { rows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [sandboxId],
            );
            if (rows.length === 0) {
                await commitEarly();
                return null;
            }
            const cur = rows[0];
            if (cur.compute_state !== "preparing") {
                await commitEarly();
                return rowToToolsSandboxRow(cur);
            }
            // Aborting 'preparing' transitions to 'deleting' + workspace reconcile cleanup
            // so the name stays reserved until retention outcome is confirmed released.
            const { rows: [updated] } = await client.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = 'deleting',
                        version = version + 1,
                        updated_at = now()
                  WHERE sandbox_id = $1
                 RETURNING *`,
                [sandboxId],
            );
            await client.query(
                `INSERT INTO ${s}.tools_sandbox_cleanup
                    (scope, sandbox_id, workspace_ref, release_payload)
                 VALUES ('workspace', $1, $2, $3::jsonb)
                 ON CONFLICT (sandbox_id) WHERE scope = 'workspace' DO NOTHING`,
                [
                    cur.sandbox_id,
                    cur.workspace_ref,
                    JSON.stringify({
                        sandboxId: cur.sandbox_id,
                        ownerId: cur.owner_id,
                        owner: cur.owner_provider && cur.owner_subject
                            ? { provider: cur.owner_provider, subject: cur.owner_subject }
                            : undefined,
                        lifetime: cur.lifetime as ToolsSandboxMode,
                        workspaceRef: cur.workspace_ref ?? undefined,
                        reconcileInterruptedPreparing: cur.workspace_ref === null,
                        reservationKey: cur.workspace_ref === null ? (cur.reservation_key ?? undefined) : undefined,
                    }),
                ],
            );
            await commitEarly();
            return rowToToolsSandboxRow(updated);
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla JoinToolsSandbox
    async joinToolsSandbox(input: {
        sandboxId: string;
        sessionId: string;
        lifetimeId: string;
        ownerId: string;
        effectiveGrants?: Record<string, unknown> | null;
        workingDirectory?: ToolsSandboxDirectory | null;
    }): Promise<{ sandbox: ToolsSandboxRow; binding: SessionSandboxBindingRow }> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Global lock order: sessions -> tools_sandboxes -> session_sandbox_bindings.
            const { rows: sessRows } = await client.query(
                `SELECT lifetime_id, deleted_at, is_system FROM ${s}.sessions WHERE session_id = $1 FOR SHARE`,
                [input.sessionId],
            );
            if (sessRows.length === 0 || sessRows[0].deleted_at !== null || sessRows[0].lifetime_id !== input.lifetimeId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" is not active for lifetime "${input.lifetimeId}".`,
                });
            }
            if (sessRows[0].is_system) {
                throw new ToolsSandboxError({
                    code: "FORBIDDEN",
                    retryable: false,
                    message: "System sessions cannot join a user's shared sandbox.",
                });
            }
            // Verify actual session owner from CMS instead of trusting caller-supplied ownerId.
            const actualOwner = await this.resolveSessionOwnerInTx(client, input.sessionId, null);
            const actualOwnerId = canonicalToolsSandboxOwnerId(actualOwner);
            if (!actualOwner || actualOwnerId !== input.ownerId) {
                throw new ToolsSandboxError({
                    code: "FORBIDDEN",
                    retryable: false,
                    message: `Caller owner does not match authenticated owner of session "${input.sessionId}".`,
                });
            }

            // Lock tools_sandboxes before checking/updating session_sandbox_bindings (global lock order).
            const { rows: sbProbe } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            if (sbProbe.length === 0 || sbProbe[0].lifetime !== "shared" || sbProbe[0].owner_id !== actualOwnerId) {
                throw new ToolsSandboxError({
                    code: "FORBIDDEN",
                    retryable: false,
                    message: `Shared sandbox "${input.sandboxId}" is not accessible.`,
                });
            }

            const { rows: existingBind } = await client.query(
                `SELECT * FROM ${s}.session_sandbox_bindings
                  WHERE session_id = $1 AND lifetime_id = $2 FOR UPDATE`,
                [input.sessionId, input.lifetimeId],
            );
            if (existingBind.length > 0) {
                const cur = existingBind[0];
                if (cur.kind === "shared" && cur.sandbox_id === input.sandboxId && cur.membership_state === "active") {
                    await commitEarly();
                    return {
                        sandbox: rowToToolsSandboxRow(sbProbe[0]),
                        binding: rowToSessionSandboxBindingRow(cur),
                    };
                }
                throw new ToolsSandboxError({
                    code: cur.membership_state === "active" ? "INVALID_INPUT" : "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" lifetime "${input.lifetimeId}" already holds an immutable sandbox binding.`,
                });
            }

            const res = await this.joinSharedSandboxInTx(client, {
                ...input,
                ownerId: actualOwnerId,
            });
            await commitEarly();
            return res;
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla BeginToolsSandboxAcquire
    async beginToolsSandboxAcquire(input: {
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        ownerId: string;
        forceEpochAdvance?: boolean;
        intent?: ToolsSandboxAcquireIntent;
        /** Expected pinned profile_revision read before evaluating repin compatibility; fenced inside mint tx. */
        expectedProfileRevision?: string | null;
        /** Current revision advertised by the provider for this sandbox's profileId, applied ONLY when minting a new allocation. */
        repinProfileRevision?: string | null;
        /** Pinned profile capabilities snapshot stored/updated alongside the minted allocation. */
        repinProfileSnapshot?: ToolsSandboxProfileSnapshot | null;
        /** Exact-holder read-only reconcile fence — require (ownerId, expectedLeaseEpoch) without taking over or bumping epoch. */
        expectedLeaseEpoch?: number;
        /** The folders that the command needs. A Dedicated pod with other ones is stopped first. */
        folders?: { revision: string; workspace?: ToolsSandboxWorkspace | null; stoppedBefore?: boolean };
        /** An execution of a Workflow step that lost its attempt takes the channel from nobody. */
        workflowStep?: WorkflowStepOfCall;
        /** This program was asked a moment ago, and goes on, whatever the row of the session says. */
        programGoesOn?: string;
    }): Promise<BeginToolsSandboxAcquireResult> {
        const s = `"${this.sql.schema}"`;
        if (input.role !== "agent" && input.role !== "control") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Invalid ToolsSandbox member role "${String(input.role)}".`,
            });
        }
        const begun = await this._withGuardedTransaction<BeginToolsSandboxAcquireResult>(async (client, commitEarly) => {
            // Read session & sandbox_id first so locks always follow global order:
            // sessions (share) -> tools_sandboxes (update) -> session_sandbox_bindings (update).
            const { rows: sessRows } = await client.query(
                `SELECT sess.lifetime_id, sess.deleted_at
                   FROM ${s}.sessions sess WHERE sess.session_id = $1 FOR SHARE OF sess`,
                [input.sessionId],
            );
            if (sessRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${input.sessionId}" not found.`,
                });
            }
            if (sessRows[0].deleted_at !== null || sessRows[0].lifetime_id !== input.lifetimeId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session lifetime "${input.lifetimeId}" is no longer active.`,
                });
            }
            const { rows: probeRows } = await client.query(
                `SELECT kind, sandbox_id FROM ${s}.session_sandbox_bindings
                  WHERE session_id = $1 AND lifetime_id = $2`,
                [input.sessionId, input.lifetimeId],
            );
            if (probeRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${input.sessionId}" is missing its durable sandbox binding.`,
                });
            }
            if (probeRows[0].kind === "null") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Worker (null) sessions execute directly and never acquire a managed sandbox.",
                });
            }
            const sandboxId: string = probeRows[0].sandbox_id;
            const { rows: sbRows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [sandboxId],
            );
            if (sbRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Sandbox "${sandboxId}" is missing.`,
                });
            }
            if (input.workflowStep) await this._requireOpenWorkflowStep(client, input.workflowStep);
            const { rows: bindRows } = await client.query(
                `SELECT * FROM ${s}.session_sandbox_bindings
                  WHERE session_id = $1 AND lifetime_id = $2 FOR UPDATE`,
                [input.sessionId, input.lifetimeId],
            );
            if (bindRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Binding for "${input.sessionId}" disappeared.`,
                });
            }
            const sb = sbRows[0];
            const bind = bindRows[0];
            if (bind.membership_state !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session membership is ${bind.membership_state}.`,
                });
            }
            // Permanent session-scope release closure: once a session release is recorded
            // for (sandbox_id, lifetime_id), no subsequent acquire may reopen that lifetime.
            const { rows: sessionReleaseRows } = await client.query(
                `SELECT 1 FROM ${s}.tools_sandbox_cleanup
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND scope = 'session'
                  LIMIT 1`,
                [sandboxId, input.lifetimeId],
            );
            if (sessionReleaseRows.length > 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session lifetime "${input.lifetimeId}" was closed by session release.`,
                });
            }
            if (sb.compute_state === "deleting" || sb.compute_state === "deleted" || sb.over_at !== null) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxOver.tla StartRefused
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: sb.over_at !== null && sb.compute_state === "stopped"
                        ? TOOLS_SANDBOX_SESSION_OVER_MESSAGE
                        : `Sandbox "${sandboxId}" is ${sb.compute_state}.`,
                });
            }
            if (sb.compute_state === "preparing") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    message: `Sandbox "${sandboxId}" is still preparing.`,
                });
            }
            if (sb.compute_state === "stopping") {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla AcquireDuringStoppingRefused
                throw new ToolsSandboxError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    message: `Sandbox "${sandboxId}" compute is currently stopping; retry shortly.`,
                    details: { reason: "stopping" },
                });
            }

            // The clean-up ends only a sandbox that ran once, so one that never ran has no `over_at`. The pod of a start can be missing.
            if (input.role === "control" && input.intent !== "reconcile" && sb.lifetime === "dedicated" && (!sb.allocation_id || sb.compute_state === "starting")) {
                const { from, said, program } = this._sandboxesWithTheirPrograms(s);
                const { rows: [ended] } = await client.query(`SELECT ${program} AS program_id FROM ${from} WHERE sb.sandbox_id = $1 AND ${said}`, [sandboxId]);
                // The row is only a reason to ask: the authority store asks for the program, and comes again if it goes on.
                if (ended && (ended.program_id === null || ended.program_id !== input.programGoesOn)) {
                    throw new ToolsSandboxError({ code: "SANDBOX_DETACHED", retryable: false, message: TOOLS_SANDBOX_SESSION_OVER_MESSAGE,
                        ...(ended.program_id === null ? {} : { details: { programToAsk: ended.program_id } }) });
                }
            }

            if (input.folders && input.intent !== "reconcile") {
                const refusal = await this._stopForNewFolders(client, sb, input.sessionId, input.role, input.folders);
                if (refusal) {
                    await commitEarly();
                    throw refusal;
                }
            }

            let updatedSb = sb;
            let allocationId: string | null = sb.allocation_id ?? null;
            let repinnedFromRevision: string | undefined;
            if (!allocationId) {
                // Reconcile acquire MUST NEVER create compute or mint an allocation_id.
                if (input.intent === "reconcile") {
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: `Sandbox "${sandboxId}" has no active allocation to reconcile.`,
                        details: { noAllocation: true },
                    });
                }
                allocationId = `alloc-${randomUUID()}`;
                // When minting a NEW allocation for an existing sandbox (restart after
                // stop or after a loss), fence on expectedProfileRevision if supplied and
                // take the provider's current revision of profile_id under the sandbox lock.
                const prevRevision = String(sb.profile_revision);
                if (typeof input.expectedProfileRevision === "string"
                    && input.expectedProfileRevision.length > 0
                    && prevRevision !== input.expectedProfileRevision) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BUSY",
                        retryable: true,
                        message: `Sandbox "${sandboxId}" profile revision changed concurrently from "${input.expectedProfileRevision}" to "${prevRevision}"; retry acquire.`,
                        details: { reason: "profile_revision_changed" },
                    });
                }
                const candidateRev = typeof input.repinProfileRevision === "string" && input.repinProfileRevision.trim().length > 0
                    ? input.repinProfileRevision.trim()
                    : prevRevision;
                if (candidateRev !== prevRevision) {
                    repinnedFromRevision = prevRevision;
                }
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla CommitStoppedMintSnapshot
                const snapshotJson = input.repinProfileSnapshot ? JSON.stringify(input.repinProfileSnapshot) : null;
                const { rows: [nextSb] } = await client.query(
                    `UPDATE ${s}.tools_sandboxes
                        SET allocation_id = $2,
                            compute_state = 'starting',
                            profile_revision = $3,
                            profile_snapshot = COALESCE($4::jsonb, profile_snapshot),
                            workspace_revision = CASE WHEN lifetime = 'dedicated' THEN $6 ELSE COALESCE($6, workspace_revision) END,
                            workspace_spec = COALESCE($7::jsonb, workspace_spec),
                            version = version + 1,
                            last_activity_at = now(),
                            updated_at = now()
                      WHERE sandbox_id = $1
                        AND profile_revision = $5
                     RETURNING *`,
                    [sandboxId, allocationId, candidateRev, snapshotJson, prevRevision, input.folders?.revision ?? null,
                        input.folders?.workspace ? JSON.stringify(specWithPodWorkspace(sb.workspace_spec, allocationId, input.folders.workspace)) : null],
                );
                if (!nextSb) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BUSY",
                        retryable: true,
                        message: `Sandbox "${sandboxId}" profile revision changed concurrently; retry acquire.`,
                        details: { reason: "profile_revision_changed" },
                    });
                }
                updatedSb = nextSb;
            } else if (sb.compute_state === "starting" && input.intent !== "reconcile") {
                // Asked for again. sweepStoppableToolsSandboxes counts its hour from here.
                await client.query(`UPDATE ${s}.tools_sandboxes SET last_activity_at = now() WHERE sandbox_id = $1`, [sandboxId]);
            }

            const currentOwner = input.role === "agent" ? bind.agent_owner_id : bind.control_owner_id;
            const currentEpoch = input.role === "agent"
                ? Number(bind.agent_lease_epoch ?? 0)
                : Number(bind.control_lease_epoch ?? 0);
            // Exact-holder zero-takeover reconcile fence. Accepts THIS worker at
            // `epoch >= expected` without takeover or epoch advance; refuses with STALE_EPOCH
            // only when another worker owns the channel (or epoch < expected).
            if (input.expectedLeaseEpoch !== undefined) {
                if (currentOwner !== input.ownerId || currentEpoch < input.expectedLeaseEpoch) {
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: `Channel (${input.role}) holder (${currentOwner ?? "none"}, epoch ${currentEpoch}) no longer matches (${input.ownerId}, epoch >= ${input.expectedLeaseEpoch}); leaving recovery to active owner.`,
                    });
                }
            }
            if (input.expectedLeaseEpoch !== undefined && input.forceEpochAdvance !== true) {
                await commitEarly();
                return {
                    kind: "managed",
                    sandbox: rowToToolsSandboxRow(updatedSb),
                    binding: {
                        sandboxId: updatedSb.sandbox_id,
                        allocationId,
                        providerId: updatedSb.provider_id,
                        profileId: updatedSb.profile_id,
                        profileRevision: updatedSb.profile_revision,
                        ownerId: updatedSb.owner_id,
                        lifetime: updatedSb.lifetime as ToolsSandboxMode,
                    },
                    member: {
                        sessionId: input.sessionId,
                        lifetimeId: input.lifetimeId,
                        role: input.role,
                        leaseEpoch: currentEpoch,
                    },
                };
            }
            // The start of a call locks the same rows, so no command can start between this question and the new owner.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla MoveChannel
            if (input.role === "control" && currentOwner && currentOwner !== input.ownerId) {
                const { rows: open } = await client.query(
                    `SELECT arguments_canonical AS "argumentsCanonical", (extract(epoch FROM clock_timestamp() - created_at) * 1000)::float8 AS "ageMs"
                       FROM ${s}.managed_tool_calls WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = 'control' AND status = 'pending'`,
                    [sandboxId, input.lifetimeId],
                );
                const message = otherPortalWaits(open);
                if (message) throw new ToolsSandboxError({ code: "WORKSPACE_BUSY", retryable: true, message });
            }
            // Same owner reconnecting keeps its active epoch so concurrent calls are not invalidated.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla TakeChannel
            const sameOwnerReconnect = currentEpoch > 0 && currentOwner === input.ownerId && input.forceEpochAdvance !== true;
            const nextEpoch = sameOwnerReconnect ? currentEpoch : currentEpoch + 1;

            if (input.role === "agent") {
                await client.query(
                    `UPDATE ${s}.session_sandbox_bindings
                        SET agent_owner_id = $3,
                            agent_lease_epoch = $4,
                            acquire_attempted = TRUE,
                            updated_at = now()
                      WHERE session_id = $1 AND lifetime_id = $2`,
                    [input.sessionId, input.lifetimeId, input.ownerId, nextEpoch],
                );
            } else {
                await client.query(
                    `UPDATE ${s}.session_sandbox_bindings
                        SET control_owner_id = $3,
                            control_lease_epoch = $4,
                            acquire_attempted = TRUE,
                            updated_at = now()
                      WHERE session_id = $1 AND lifetime_id = $2`,
                    [input.sessionId, input.lifetimeId, input.ownerId, nextEpoch],
                );
            }

            await commitEarly();
            return {
                kind: "managed",
                sandbox: rowToToolsSandboxRow(updatedSb),
                binding: {
                    sandboxId: updatedSb.sandbox_id,
                    allocationId,
                    providerId: updatedSb.provider_id,
                    profileId: updatedSb.profile_id,
                    profileRevision: updatedSb.profile_revision,
                    ownerId: updatedSb.owner_id,
                    lifetime: updatedSb.lifetime as ToolsSandboxMode,
                },
                member: {
                    sessionId: input.sessionId,
                    lifetimeId: input.lifetimeId,
                    role: input.role,
                    leaseEpoch: nextEpoch,
                },
                ...(repinnedFromRevision ? { repinnedFromRevision } : {}),
            };
        });
        // After the transaction gave its connection back: the event needs one too, and a Worker has only a few.
        if (begun.repinnedFromRevision && begun.binding) {
            const { sandboxId, allocationId, profileId, profileRevision: newRevision } = begun.binding;
            const previousRevision = begun.repinnedFromRevision;
            console.info(`[ToolsSandbox] sandbox=${sandboxId} profile=${profileId} repinned revision ${previousRevision} -> ${newRevision} for allocation=${allocationId}`);
            // Without the ID of the sandbox and of its owner.
            await this.recordEvents(input.sessionId, [{ eventType: "tools_sandbox.profile_repinned", data: { profileId, previousRevision, newRevision, allocationId } }]).catch(() => {});
        }
        return begun;
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CompleteToolsSandboxAcquire
    async completeToolsSandboxAcquire(input: {
        sandboxId: string;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        leaseEpoch: number;
        allocationId: string;
        startId: string;
        workspaceRevision: string | null;
        /** Only intent === 'invoke' (never 'reconcile') counts as idle-timeout activity. */
        intent?: ToolsSandboxAcquireIntent;
    }): Promise<{ sandbox: ToolsSandboxRow; binding: SessionSandboxBindingRow }> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Global lock order: tools_sandboxes -> session_sandbox_bindings.
            const { rows: sbRows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            if (sbRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" no longer exists.`,
                });
            }
            const { rows: bindRows } = await client.query(
                `SELECT * FROM ${s}.session_sandbox_bindings
                  WHERE session_id = $1 AND lifetime_id = $2 FOR UPDATE`,
                [input.sessionId, input.lifetimeId],
            );
            if (bindRows.length === 0 || bindRows[0].sandbox_id !== input.sandboxId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session lifetime "${input.lifetimeId}" is not bound to sandbox "${input.sandboxId}".`,
                });
            }

            const sb = sbRows[0];
            const bind = bindRows[0];

            if (bind.membership_state !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Rejecting late acquire: membership is ${bind.membership_state}.`,
                });
            }
            const { rows: sessionReleaseRows } = await client.query(
                `SELECT 1 FROM ${s}.tools_sandbox_cleanup
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND scope = 'session'
                  LIMIT 1`,
                [input.sandboxId, input.lifetimeId],
            );
            if (sessionReleaseRows.length > 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Rejecting late acquire: lifetime "${input.lifetimeId}" was closed by session release.`,
                });
            }
            if (!["starting", "running", "stopping", "stopped"].includes(sb.compute_state)) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Rejecting late acquire: sandbox compute_state is ${sb.compute_state}.`,
                });
            }
            // The pod of this acquire was given up, and there can be a next one. The session is still a member, so it starts again.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxStart.tla Complete
            if (sb.compute_state === "stopping" || sb.compute_state === "stopped" || sb.allocation_id !== input.allocationId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    message: `Rejecting late acquire: the pod that it started was given up, and the sandbox is ${sb.compute_state}; retry shortly.`,
                    details: { reason: sb.compute_state === "stopping" ? "stopping" : "stopped" },
                });
            }
            const currentEpoch = input.role === "agent"
                ? Number(bind.agent_lease_epoch ?? 0)
                : Number(bind.control_lease_epoch ?? 0);
            if (currentEpoch !== input.leaseEpoch) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: false,
                    message: `Acquire epoch ${input.leaseEpoch} was superseded by ${currentEpoch} on ${input.role} channel.`,
                });
            }

            // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ControlRoleReadPoll
            // Touch last_activity_at ONLY for intent='invoke' when starting compute
            // or for agent-role acquires; reconcile acquires and control-role acquires on already-
            // running compute (e.g. portal git status polls) never refresh idle activity.
            const acquireIntent: ToolsSandboxAcquireIntent = input.intent ?? "invoke";
            // The start wrote down which folders the pod has, and nobody replaces that. Only an older row without it takes the answer of an invoke.
            const shouldTouchActivity = acquireIntent === "invoke"
                && (sb.compute_state === "starting" || input.role !== "control");
            const { rows: [updatedSb] } = await client.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = 'running',
                        workspace_revision = CASE WHEN $4::boolean THEN COALESCE(workspace_revision, $2) ELSE workspace_revision END,
                        last_activity_at = CASE WHEN $3::boolean THEN now() ELSE last_activity_at END,
                        updated_at = now()
                  WHERE sandbox_id = $1
                 RETURNING *`,
                [input.sandboxId, input.workspaceRevision, shouldTouchActivity, acquireIntent === "invoke"],
            );

            const { rows: [updatedBind] } = input.role === "agent"
                ? await client.query(
                    `UPDATE ${s}.session_sandbox_bindings
                        SET agent_start_id = $3, updated_at = now()
                      WHERE session_id = $1 AND lifetime_id = $2
                     RETURNING *`,
                    [input.sessionId, input.lifetimeId, input.startId],
                )
                : await client.query(
                    `UPDATE ${s}.session_sandbox_bindings
                        SET control_start_id = $3, updated_at = now()
                      WHERE session_id = $1 AND lifetime_id = $2
                     RETURNING *`,
                    [input.sessionId, input.lifetimeId, input.startId],
                );

            await commitEarly();
            return {
                sandbox: rowToToolsSandboxRow(updatedSb),
                binding: rowToSessionSandboxBindingRow(updatedBind),
            };
        });
    }

    /**
     * Record confirmed ALLOCATION_LOST under the sandbox row lock.
     * Transport outages (e.g. PROVIDER_UNAVAILABLE) never trigger loss.
     * Idempotent: multiple members reporting loss of a7 record at most one
     * resource release, never mint a replacement allocation, and never replay.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ReportToolsSandboxAllocationLost
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla FindsLoss
    // Lost is not gone: the report only starts the stop, and says nothing about the calls. The confirmed release ends them.
    async reportToolsSandboxAllocationLost(input: {
        sandboxId: string;
        allocationId: string;
        error?: unknown;
        errorCode?: string;
        /** The provider refused the start for good. Changes nothing unless the sandbox still starts. */
        startFailed?: boolean;
        reporter?: {
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            leaseEpoch: number;
        };
    }): Promise<ReportToolsSandboxAllocationLostResult> {
        const s = `"${this.sql.schema}"`;
        const isConfirmedLoss = input.startFailed === true
            || input.errorCode === "ALLOCATION_LOST"
            || (isToolsSandboxProviderError(input.error) && input.error.code === "ALLOCATION_LOST");
        if (!isConfirmedLoss) {
            const existing = await this.getToolsSandbox(input.sandboxId);
            if (!existing) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" not found.`,
                });
            }
            return { transitioned: false, cleanupEnqueued: false, sandbox: existing };
        }

        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Strict global lock order:
            // tools_sandboxes -> session_sandbox_bindings -> managed_tool_calls -> checkout_writer_leases -> tools_sandbox_cleanup.
            const { rows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            if (rows.length === 0) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" not found.`,
                });
            }
            const sb = rows[0];
            if (sb.allocation_id !== input.allocationId) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla IgnoreLateAllocationLost
                // If this allocation already has a resource release row (e.g. compute was stopped),
                // ignore the late ALLOCATION_LOST cleanly instead of marking lost or failing.
                const { rows: priorCleanup } = await client.query(
                    `SELECT 1 FROM ${s}.tools_sandbox_cleanup
                      WHERE sandbox_id = $1 AND allocation_id = $2 AND scope = 'resource'
                      LIMIT 1`,
                    [input.sandboxId, input.allocationId],
                );
                if (priorCleanup.length > 0) {
                    await commitEarly();
                    return {
                        transitioned: false,
                        cleanupEnqueued: false,
                        sandbox: rowToToolsSandboxRow(sb),
                    };
                }
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Allocation "${input.allocationId}" does not match sandbox "${input.sandboxId}".`,
                });
            }

            // Lock all member bindings for this sandbox in deterministic order BEFORE managed_tool_calls.
            const { rows: sandboxBindings } = await client.query(
                `SELECT * FROM ${s}.session_sandbox_bindings
                  WHERE sandbox_id = $1
                  ORDER BY session_id, lifetime_id
                  FOR UPDATE`,
                [input.sandboxId],
            );

            if (input.reporter) {
                const repBind = sandboxBindings.find(
                    (b: any) => b.session_id === input.reporter!.sessionId && b.lifetime_id === input.reporter!.lifetimeId,
                );
                if (!repBind || repBind.membership_state !== "active") {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_DETACHED",
                        retryable: false,
                        message: `Reporter lifetime "${input.reporter.lifetimeId}" is not an active member of sandbox "${input.sandboxId}".`,
                    });
                }
                const repEpoch = input.reporter.role === "agent"
                    ? Number(repBind.agent_lease_epoch ?? 0)
                    : Number(repBind.control_lease_epoch ?? 0);
                if (repEpoch !== input.reporter.leaseEpoch) {
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: `Reporter epoch ${input.reporter.leaseEpoch} does not match current ${input.reporter.role} epoch ${repEpoch}.`,
                    });
                }
            }

            // TLA+: docs/formal/tools-sandbox/ToolsSandboxStart.tla Refused
            if ((input.startFailed && sb.compute_state !== "starting")
                || sb.compute_state === "stopping"
                || sb.compute_state === "deleting"
                || sb.compute_state === "deleted") {
                await commitEarly();
                return {
                    transitioned: false,
                    cleanupEnqueued: false,
                    sandbox: rowToToolsSandboxRow(sb),
                };
            }

            const cleanupEnqueued = await this._beginComputeStop(client, sb);
            const { rows: [updatedSb] } = await client.query(`SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1`, [input.sandboxId]);

            await commitEarly();
            return {
                transitioned: true,
                cleanupEnqueued,
                sandbox: rowToToolsSandboxRow(updatedSb),
            };
        });
    }

    /** Member-reported allocation loss entry point that requires a verified active reporter and epoch. */
    async reportToolsSandboxAllocationLostByMember(input: {
        sandboxId: string;
        allocationId: string;
        error?: unknown;
        errorCode?: string;
        reporter: {
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            leaseEpoch: number;
        };
    }): Promise<ReportToolsSandboxAllocationLostResult> {
        if (!input.reporter || !input.reporter.sessionId || !input.reporter.lifetimeId
            || (input.reporter.role !== "agent" && input.reporter.role !== "control")
            || !Number.isSafeInteger(input.reporter.leaseEpoch) || input.reporter.leaseEpoch < 1) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "reportToolsSandboxAllocationLostByMember requires a valid active member reporter and leaseEpoch.",
            });
        }
        return this.reportToolsSandboxAllocationLost(input);
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla DetachToolsSandboxSession
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Leave
    async detachToolsSandboxSession(input: {
        sandboxId: string;
        sessionId: string;
        lifetimeId?: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{ sandbox: ToolsSandboxRow; binding: SessionSandboxBindingRow }> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Resolve target lifetimeId from sessions when omitted (never ORDER BY created_at DESC across old lifetimes).
            let targetLifetimeId = input.lifetimeId;
            if (!targetLifetimeId) {
                const { rows: sessRows } = await client.query(
                    `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1 FOR SHARE`,
                    [input.sessionId],
                );
                if (sessRows.length === 0) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_DETACHED",
                        retryable: false,
                        message: `Session "${input.sessionId}" not found.`,
                    });
                }
                targetLifetimeId = sessRows[0].lifetime_id;
            }
            const { rows: sbRows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            if (sbRows.length === 0 || sbRows[0].owner_id !== input.ownerId || sbRows[0].lifetime !== "shared") {
                throw new ToolsSandboxError({
                    code: "FORBIDDEN",
                    retryable: false,
                    message: `Shared sandbox "${input.sandboxId}" is not accessible.`,
                });
            }
            const sb = sbRows[0];
            if (Number(sb.version) !== input.expectedVersion) {
                throw new ToolsSandboxError({
                    code: "VERSION_CONFLICT",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" version mismatch: expected ${input.expectedVersion}, actual ${sb.version}.`,
                });
            }

            const { rows: bindRows } = await client.query(
                `SELECT * FROM ${s}.session_sandbox_bindings
                  WHERE sandbox_id = $1 AND session_id = $2 AND lifetime_id = $3
                  FOR UPDATE`,
                [input.sandboxId, input.sessionId, targetLifetimeId],
            );
            if (bindRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" is not bound to sandbox "${input.sandboxId}".`,
                });
            }
            const bind = bindRows[0];
            // Refuse non-active bindings (including 'detaching' from delete) without overwriting revocation_reason!
            if (bind.membership_state !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" is no longer an active member of sandbox "${input.sandboxId}".`,
                });
            }

            // Refuse detachment while the member holds writer leases or something of it still runs.
            const { rows: [busyCalls] } = await client.query(
                `SELECT COUNT(*)::int AS cnt
                   FROM ${s}.managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2
                    AND ${stillRuns("managed_tool_calls")}`,
                [input.sandboxId, bind.lifetime_id],
            );
            const { rows: [busyLeases] } = await client.query(
                `SELECT COUNT(*)::int AS cnt
                   FROM ${s}.checkout_writer_leases l
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND NOT ${outsideWriterIsGone("l", s)}`,
                [input.sandboxId, bind.lifetime_id],
            );
            if (Number(busyCalls?.cnt ?? 0) > 0 || Number(busyLeases?.cnt ?? 0) > 0) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_BUSY",
                    retryable: true,
                    message: `Session "${input.sessionId}" still has a command or a save on sandbox "${input.sandboxId}".`,
                });
            }

            const needsSessionCleanup = (bind.acquire_attempted
                || Number(bind.agent_lease_epoch ?? 0) > 0
                || Number(bind.control_lease_epoch ?? 0) > 0) && sb.allocation_id !== null;

            const nextState: ToolsSandboxMembershipState = needsSessionCleanup ? "detaching" : "detached";
            const { rows: [updatedBind] } = await client.query(
                `UPDATE ${s}.session_sandbox_bindings
                    SET membership_state = $3,
                        revocation_reason = 'detached',
                        revoked_at = COALESCE(revoked_at, now()),
                        updated_at = now()
                  WHERE session_id = $1 AND lifetime_id = $2
                 RETURNING *`,
                [bind.session_id, bind.lifetime_id, nextState],
            );

            if (needsSessionCleanup) {
                const bindingPayload: ToolsSandboxBinding = {
                    sandboxId: sb.sandbox_id,
                    allocationId: sb.allocation_id,
                    providerId: sb.provider_id,
                    profileId: sb.profile_id,
                    profileRevision: sb.profile_revision,
                    ownerId: sb.owner_id,
                    lifetime: sb.lifetime as ToolsSandboxMode,
                };
                await client.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, session_id, lifetime_id, allocation_id, provider_id, release_payload)
                     VALUES ('session', $1, $2, $3, $4, $5, $6::jsonb)
                     ON CONFLICT (sandbox_id, lifetime_id) WHERE scope = 'session' DO NOTHING`,
                    [
                        sb.sandbox_id,
                        bind.session_id,
                        bind.lifetime_id,
                        sb.allocation_id,
                        sb.provider_id,
                        JSON.stringify({
                            binding: bindingPayload,
                            member: { sessionId: bind.session_id, lifetimeId: bind.lifetime_id },
                        }),
                    ],
                );
            }

            const { rows: [updatedSb] } = await client.query(
                `UPDATE ${s}.tools_sandboxes
                    SET version = version + 1, updated_at = now()
                  WHERE sandbox_id = $1
                 RETURNING *`,
                [input.sandboxId],
            );

            await commitEarly();
            return {
                sandbox: rowToToolsSandboxRow(updatedSb),
                binding: rowToSessionSandboxBindingRow(updatedBind),
            };
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla DeleteToolsSandbox
    async deleteToolsSandbox(input: {
        sandboxId: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{ sandbox: ToolsSandboxRow }> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Lock tools_sandboxes FOR UPDATE: strictly serializes with joinToolsSandbox / createSession(shared).
            const { rows: sbRows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            if (sbRows.length === 0 || sbRows[0].owner_id !== input.ownerId || sbRows[0].lifetime !== "shared") {
                throw new ToolsSandboxError({
                    code: "FORBIDDEN",
                    retryable: false,
                    message: `Shared sandbox "${input.sandboxId}" is not accessible.`,
                });
            }
            const sb = sbRows[0];

            // Delete on an already deleted sandbox is a clean no-op.
            if (sb.compute_state === "deleted") {
                await commitEarly();
                return { sandbox: rowToToolsSandboxRow(sb) };
            }

            // Refuse SANDBOX_IN_USE if any member binding is active/detaching OR if any
            // session-scope cleanup row for this sandbox is still uncompleted (covers a
            // member that was physically purged while its session release was still retrying).
            // Distinguish live members (retryable: false) from deleted sessions that are only
            // waiting for their asynchronous session cleanup to finish (retryable: true).
            const { rows: [inUseRow] } = await client.query(
                `SELECT
                    COUNT(*)::int AS bound_count,
                    COUNT(*) FILTER (WHERE is_live)::int AS live_count
                 FROM (
                    SELECT
                        m.session_id,
                        m.lifetime_id,
                        BOOL_OR(m.is_live) AS is_live
                    FROM (
                        SELECT
                            b.session_id,
                            b.lifetime_id,
                            (
                                b.membership_state = 'active'
                                OR (
                                    b.membership_state = 'detaching'
                                    AND b.revocation_reason IS DISTINCT FROM 'deleted'
                                    AND sess.session_id IS NOT NULL
                                    AND sess.deleted_at IS NULL
                                )
                            ) AS is_live
                          FROM ${s}.session_sandbox_bindings b
                          LEFT JOIN ${s}.sessions sess ON sess.session_id = b.session_id
                         WHERE b.sandbox_id = $1
                           AND b.membership_state IN ('active', 'detaching')
                        UNION ALL
                        SELECT
                            c.session_id,
                            c.lifetime_id,
                            (
                                sess.session_id IS NOT NULL
                                AND sess.deleted_at IS NULL
                                AND COALESCE(b.revocation_reason, '') <> 'deleted'
                                AND b.membership_state = 'active'
                            ) AS is_live
                          FROM ${s}.tools_sandbox_cleanup c
                          LEFT JOIN ${s}.sessions sess ON sess.session_id = c.session_id
                          LEFT JOIN ${s}.session_sandbox_bindings b
                            ON b.session_id = c.session_id AND b.lifetime_id = c.lifetime_id
                         WHERE c.sandbox_id = $1
                           AND c.scope = 'session'
                           AND c.status <> 'completed'
                    ) m
                    GROUP BY m.session_id, m.lifetime_id
                 ) deduped`,
                [input.sandboxId],
            );
            const boundCount = Number(inUseRow?.bound_count ?? 0);
            const liveCount = Number(inUseRow?.live_count ?? 0);
            if (boundCount > 0) {
                if (liveCount === 0) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_IN_USE",
                        retryable: true,
                        retryAfterMs: 2_000,
                        message: `Sandbox "${input.sandboxId}" still has ${boundCount} ended session lifetime(s) waiting for session cleanup to finish; retry shortly.`,
                        details: { boundCount, pendingDeletedCleanupCount: boundCount },
                    });
                }
                throw new ToolsSandboxError({
                    code: "SANDBOX_IN_USE",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" still has ${boundCount} active or detaching session(s).`,
                    details: { boundCount, liveCount },
                });
            }

            if (Number(sb.version) !== input.expectedVersion) {
                throw new ToolsSandboxError({
                    code: "VERSION_CONFLICT",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" version mismatch: expected ${input.expectedVersion}, actual ${sb.version}.`,
                });
            }

            if (sb.compute_state === "deleting") {
                await commitEarly();
                return { sandbox: rowToToolsSandboxRow(sb) };
            }

            const hasAllocation = sb.allocation_id !== null;
            const needsWorkspaceReconcile = sb.workspace_ref !== null || sb.compute_state === "preparing";

            let resourceAlreadyCompleted = false;
            if (hasAllocation) {
                const bindingPayload: ToolsSandboxBinding = {
                    sandboxId: sb.sandbox_id,
                    allocationId: sb.allocation_id,
                    providerId: sb.provider_id,
                    profileId: sb.profile_id,
                    profileRevision: sb.profile_revision,
                    ownerId: sb.owner_id,
                    lifetime: sb.lifetime as ToolsSandboxMode,
                };
                const inserted = await client.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, allocation_id, provider_id, release_payload)
                     VALUES ('resource', $1, $2, $3, $4::jsonb)
                     ON CONFLICT (sandbox_id, allocation_id) WHERE scope = 'resource' DO NOTHING
                     RETURNING cleanup_id`,
                    [sb.sandbox_id, sb.allocation_id, sb.provider_id, JSON.stringify({ binding: bindingPayload })],
                );
                if (inserted.rows.length === 0) {
                    const { rows: [existingRes] } = await client.query(
                        `SELECT status FROM ${s}.tools_sandbox_cleanup
                          WHERE sandbox_id = $1 AND allocation_id = $2 AND scope = 'resource'
                          FOR UPDATE`,
                        [sb.sandbox_id, sb.allocation_id],
                    );
                    resourceAlreadyCompleted = existingRes?.status === "completed";
                }
            }

            // If the resource release for this allocation ALREADY completed (e.g. after
            // confirmed ALLOCATION_LOST), advance directly to workspace cleanup or 'deleted'!
            const waitingForResource = hasAllocation && !resourceAlreadyCompleted;
            const enqueueWorkspaceNow = !waitingForResource && needsWorkspaceReconcile;
            const nextState: ToolsSandboxComputeState = (waitingForResource || enqueueWorkspaceNow) ? "deleting" : "deleted";

            const { rows: [updatedSb] } = await client.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = $2,
                        deleted_at = CASE WHEN $2 = 'deleted' THEN COALESCE(deleted_at, now()) ELSE deleted_at END,
                        version = version + 1,
                        updated_at = now()
                  WHERE sandbox_id = $1
                 RETURNING *`,
                [input.sandboxId, nextState],
            );

            if (enqueueWorkspaceNow) {
                await client.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, workspace_ref, release_payload)
                     VALUES ('workspace', $1, $2, $3::jsonb)
                     ON CONFLICT (sandbox_id) WHERE scope = 'workspace' DO UPDATE SET ${QUEUE_WORKSPACE_RELEASE_AGAIN}
                        WHERE tools_sandbox_cleanup.workspace_ref IS DISTINCT FROM EXCLUDED.workspace_ref`,
                    [
                        sb.sandbox_id,
                        sb.workspace_ref,
                        JSON.stringify({
                            sandboxId: sb.sandbox_id,
                            ownerId: sb.owner_id,
                            owner: sb.owner_provider && sb.owner_subject
                                ? { provider: sb.owner_provider, subject: sb.owner_subject }
                                : undefined,
                            lifetime: sb.lifetime as ToolsSandboxMode,
                            workspaceRef: sb.workspace_ref ?? undefined,
                            reconcileInterruptedPreparing: sb.compute_state === "preparing" && sb.workspace_ref === null,
                            reservationKey: (sb.compute_state === "preparing" && sb.workspace_ref === null)
                                ? (sb.reservation_key ?? undefined)
                                : undefined,
                        }),
                    ],
                );
            }

            await commitEarly();
            return { sandbox: rowToToolsSandboxRow(updatedSb) };
        });
    }

    /**
     * Admin retirement: revokes active memberships, schedules member session
     * cleanups first and compute release if allocated, and preserves files
     * (never enqueues workspace cleanup). No-op on an already deleted sandbox.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla RetireToolsSandbox
    async retireToolsSandbox(input: {
        sandboxId: string;
        expectedVersion: number;
        reason?: string | null;
    }): Promise<{
        sandbox: ToolsSandboxRow;
        revokedCount: number;
        detachingCount: number;
        affectedSessions: Array<{ sessionId: string; lifetimeId: string; membershipState: ToolsSandboxMembershipState }>;
    }> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            const { rows: sbRows } = await client.query(
                `SELECT sb.*, u.display_name AS owner_display_name
                   FROM ${s}.tools_sandboxes sb
                   LEFT JOIN ${s}.users u
                     ON u.provider = sb.owner_provider AND u.subject = sb.owner_subject
                  WHERE sb.sandbox_id = $1
                  FOR UPDATE OF sb`,
                [input.sandboxId],
            );
            if (sbRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" not found.`,
                });
            }
            const sb = sbRows[0];
            // Only named shared sandboxes may be retired (dedicated sandboxes end with their session).
            if (sb.lifetime !== "shared") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Only named shared sandboxes can be retired; delete the owning session for dedicated sandboxes.",
                });
            }
            // State guard: retiring an already deleted sandbox is a strict no-op.
            if (sb.compute_state === "deleted") {
                await commitEarly();
                return { sandbox: rowToToolsSandboxRow(sb), revokedCount: 0, detachingCount: 0, affectedSessions: [] };
            }
            // State guard: never flip an in-progress owner delete
            // or aborted preparation ('deleting', retired_at IS NULL) into 'deleted' with
            // retired_at stamped while queued workspace cleanup deletes the checkout.
            if (sb.compute_state === "deleting") {
                if (sb.retired_at !== null) {
                    await commitEarly();
                    return { sandbox: rowToToolsSandboxRow(sb), revokedCount: 0, detachingCount: 0, affectedSessions: [] };
                }
                throw new ToolsSandboxError({
                    code: "SANDBOX_DELETED",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" is already being deleted and cannot be retired.`,
                });
            }
            if (Number(sb.version) !== input.expectedVersion) {
                throw new ToolsSandboxError({
                    code: "VERSION_CONFLICT",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" version mismatch: expected ${input.expectedVersion}, actual ${sb.version}.`,
                });
            }

            const { rows: activeBindings } = await client.query(
                `SELECT * FROM ${s}.session_sandbox_bindings
                  WHERE sandbox_id = $1 AND membership_state IN ('active', 'detaching')
                  ORDER BY session_id, lifetime_id
                  FOR UPDATE`,
                [input.sandboxId],
            );

            let revokedCount = 0;
            let detachingCount = 0;
            const affectedSessions: Array<{ sessionId: string; lifetimeId: string; membershipState: ToolsSandboxMembershipState }> = [];

            const bindingPayload: ToolsSandboxBinding | null = sb.allocation_id
                ? {
                    sandboxId: sb.sandbox_id,
                    allocationId: sb.allocation_id,
                    providerId: sb.provider_id,
                    profileId: sb.profile_id,
                    profileRevision: sb.profile_revision,
                    ownerId: sb.owner_id,
                    lifetime: sb.lifetime as ToolsSandboxMode,
                }
                : null;

            for (const bind of activeBindings) {
                const { rows: [leaseCheck] } = await client.query(
                    `SELECT EXISTS (
                        SELECT 1 FROM ${s}.checkout_writer_leases l
                         WHERE sandbox_id = $1 AND lifetime_id = $2 AND NOT ${outsideWriterIsGone("l", s)}
                     ) AS has_leases`,
                    [sb.sandbox_id, bind.lifetime_id],
                );
                const hasLeases = Boolean(leaseCheck?.has_leases);
                const needsSessionCleanup = (bindingPayload !== null && (
                    bind.acquire_attempted
                    || Number(bind.agent_lease_epoch ?? 0) > 0
                    || Number(bind.control_lease_epoch ?? 0) > 0
                )) || hasLeases;
                if (bind.membership_state === "detaching") {
                    affectedSessions.push({ sessionId: bind.session_id, lifetimeId: bind.lifetime_id, membershipState: "detaching" });
                    continue;
                }
                if (needsSessionCleanup) {
                    detachingCount += 1;
                    affectedSessions.push({ sessionId: bind.session_id, lifetimeId: bind.lifetime_id, membershipState: "detaching" });
                    await client.query(
                        `UPDATE ${s}.session_sandbox_bindings
                            SET membership_state = 'detaching',
                                revocation_reason = 'retired',
                                revoked_at = COALESCE(revoked_at, now()),
                                updated_at = now()
                          WHERE session_id = $1 AND lifetime_id = $2`,
                        [bind.session_id, bind.lifetime_id],
                    );
                    await client.query(
                        `INSERT INTO ${s}.tools_sandbox_cleanup
                            (scope, sandbox_id, session_id, lifetime_id, allocation_id, provider_id, release_payload)
                         VALUES ('session', $1, $2, $3, $4, $5, $6::jsonb)
                         ON CONFLICT (sandbox_id, lifetime_id) WHERE scope = 'session' DO NOTHING`,
                        [
                            sb.sandbox_id,
                            bind.session_id,
                            bind.lifetime_id,
                            sb.allocation_id,
                            sb.provider_id,
                            JSON.stringify({
                                ...(bindingPayload ? { binding: bindingPayload } : {}),
                                member: { sessionId: bind.session_id, lifetimeId: bind.lifetime_id },
                            }),
                        ],
                    );
                } else {
                    revokedCount += 1;
                    affectedSessions.push({ sessionId: bind.session_id, lifetimeId: bind.lifetime_id, membershipState: "revoked" });
                    await client.query(
                        `UPDATE ${s}.session_sandbox_bindings
                            SET membership_state = 'revoked',
                                revocation_reason = 'retired',
                                revoked_at = COALESCE(revoked_at, now()),
                                updated_at = now()
                          WHERE session_id = $1 AND lifetime_id = $2`,
                        [bind.session_id, bind.lifetime_id],
                    );
                }
            }

            const hasAllocation = bindingPayload !== null;
            let resourceAlreadyCompleted = false;
            if (hasAllocation) {
                const inserted = await client.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, allocation_id, provider_id, release_payload)
                     VALUES ('resource', $1, $2, $3, $4::jsonb)
                     ON CONFLICT (sandbox_id, allocation_id) WHERE scope = 'resource' DO NOTHING
                     RETURNING cleanup_id`,
                    [sb.sandbox_id, sb.allocation_id, sb.provider_id, JSON.stringify({ binding: bindingPayload })],
                );
                if (inserted.rows.length === 0) {
                    const { rows: [existingRes] } = await client.query(
                        `SELECT status FROM ${s}.tools_sandbox_cleanup
                          WHERE sandbox_id = $1 AND allocation_id = $2 AND scope = 'resource'
                          FOR UPDATE`,
                        [sb.sandbox_id, sb.allocation_id],
                    );
                    resourceAlreadyCompleted = existingRes?.status === "completed";
                }
            }

            const { rows: [pendingSess] } = await client.query(
                `SELECT COUNT(*)::int AS cnt FROM ${s}.tools_sandbox_cleanup
                  WHERE sandbox_id = $1 AND scope = 'session' AND status <> 'completed'`,
                [sb.sandbox_id],
            );
            const hasPendingSession = Number(pendingSess?.cnt ?? 0) > 0;
            const waitingForResource = hasAllocation && !resourceAlreadyCompleted;
            // Retiring a 'preparing' sandbox must resolve retention via workspace reconcile
            // before freeing the name / marking deleted.
            const needsPreparingReconcile = sb.compute_state === "preparing";
            const nextState: ToolsSandboxComputeState = (waitingForResource || hasPendingSession || needsPreparingReconcile)
                ? "deleting"
                : "deleted";

            const { rows: [updatedSb] } = await client.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = $2,
                        retired_at = COALESCE(retired_at, now()),
                        deleted_at = CASE WHEN $2 = 'deleted' THEN COALESCE(deleted_at, now()) ELSE deleted_at END,
                        version = version + 1,
                        updated_at = now()
                  WHERE sandbox_id = $1
                 RETURNING *`,
                [input.sandboxId, nextState],
            );

            if (needsPreparingReconcile) {
                await client.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, workspace_ref, release_payload)
                     VALUES ('workspace', $1, $2, $3::jsonb)
                     ON CONFLICT (sandbox_id) WHERE scope = 'workspace' DO NOTHING`,
                    [
                        sb.sandbox_id,
                        sb.workspace_ref,
                        JSON.stringify({
                            sandboxId: sb.sandbox_id,
                            ownerId: sb.owner_id,
                            owner: sb.owner_provider && sb.owner_subject
                                ? { provider: sb.owner_provider, subject: sb.owner_subject }
                                : undefined,
                            lifetime: sb.lifetime as ToolsSandboxMode,
                            workspaceRef: sb.workspace_ref ?? undefined,
                            reconcileInterruptedPreparing: sb.workspace_ref === null,
                            reservationKey: sb.workspace_ref === null ? (sb.reservation_key ?? undefined) : undefined,
                        }),
                    ],
                );
            }

            await commitEarly();
            return {
                sandbox: rowToToolsSandboxRow({ ...updatedSb, owner_display_name: sb.owner_display_name ?? null }),
                revokedCount,
                detachingCount,
                affectedSessions,
            };
        });
    }

    /**
     * Evaluate all 5 non-destructive compute-stop guards inside an already-open
     * transaction where `tools_sandboxes` is locked `FOR UPDATE`.
     * Locks `session_sandbox_bindings` in deterministic order before inspecting
     * `managed_tool_calls`, `checkout_writer_leases`, and `tools_sandbox_cleanup`
     * to uphold the global lock order.
     *
     * Returns `null` when every guard is clear, or a structured refusal descriptor.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla RefuseIdleStopWhileACallRuns
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla IdleStop, StopSandbox
    private async _evaluateToolsSandboxStopGuards(
        client: import("pg").PoolClient,
        sandboxId: string,
    ): Promise<{ code: "WORKSPACE_BUSY" | "SANDBOX_BUSY"; retryable: boolean; reason: string; message: string } | null> {
        const s = `"${this.sql.schema}"`;
        await client.query(
            `SELECT 1
               FROM ${s}.session_sandbox_bindings
              WHERE sandbox_id = $1
              ORDER BY session_id, lifetime_id
              FOR UPDATE`,
            [sandboxId],
        );
        // This is for the stops that nobody asked for: the idle stop, and the stop for new folders. A person's stop, and the
        // end of a Dedicated session, end whatever runs, so they do not ask here.
        // A member that leaves, or that was deleted, holds no stop back, and its calls do not either: the pod that ends is the proof
        // that its cleanup waits for.
        const { rows: [callGuard] } = await client.query(
            `SELECT 1
               FROM ${s}.managed_tool_calls c
               JOIN ${s}.session_sandbox_bindings b
                 ON b.sandbox_id = c.sandbox_id
                AND b.lifetime_id = c.lifetime_id
              WHERE c.sandbox_id = $1
                AND (c.status = 'pending' OR c.job_tree_state <> 'exited')
                AND b.membership_state = 'active'
                AND ${stillRuns("c")}
              LIMIT 1`,
            [sandboxId],
        );
        if (callGuard) {
            return {
                code: "WORKSPACE_BUSY",
                retryable: true,
                reason: "active_calls_or_jobs",
                message: `Sandbox "${sandboxId}" has active tool calls or running background jobs; compute cannot stop while jobs are running.`,
            };
        }
        const { rows: [leaseGuard] } = await client.query(
            // A command in the pod is asked about above. Only a writer outside the pod is left, and the stop would not end it.
            `SELECT 1 FROM ${s}.checkout_writer_leases l WHERE l.sandbox_id = $1 AND ${outsideWriterLives("l", s)} LIMIT 1`,
            [sandboxId],
        );
        if (leaseGuard) {
            return {
                code: "WORKSPACE_BUSY",
                retryable: true,
                reason: "writer_lease_held",
                message: `Sandbox "${sandboxId}" has an active checkout writer reservation; retry after the write finishes.`,
            };
        }
        const { rows: pendingCleanup } = await client.query(
            `SELECT 1 FROM ${s}.tools_sandbox_cleanup
              WHERE sandbox_id = $1 AND scope <> 'session' AND status <> 'completed'
              LIMIT 1`,
            [sandboxId],
        );
        if (pendingCleanup.length > 0) {
            return {
                code: "SANDBOX_BUSY",
                retryable: true,
                reason: "cleanup_pending",
                message: `Sandbox "${sandboxId}" has pending cleanup work; retry shortly.`,
            };
        }
        return null;
    }

    /**
     * Request a non-destructive compute stop (`running -> stopping -> stopped`)
     * for a Dedicated or Shared sandbox while keeping the sandbox row, active
     * member bindings, workspace retention, and owning session intact.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla RequestToolsSandboxComputeStop
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla StopSandbox
    async requestToolsSandboxComputeStop(input: {
        sandboxId: string;
        expectedVersion: number;
        ownerId?: string | null;
        isAdmin?: boolean;
    }): Promise<{ sandbox: ToolsSandboxRow; stopped: boolean; cleanupEnqueued: boolean; endedCalls: readonly ToolsSandboxEndedCall[] }> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            const { rows: sbRows } = await client.query(
                `SELECT sb.*, u.display_name AS owner_display_name
                   FROM ${s}.tools_sandboxes sb
                   LEFT JOIN ${s}.users u
                     ON u.provider = sb.owner_provider AND u.subject = sb.owner_subject
                  WHERE sb.sandbox_id = $1
                  FOR UPDATE OF sb`,
                [input.sandboxId],
            );
            if (sbRows.length === 0) {
                throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
            }
            const sb = sbRows[0];
            // Strict owner check — when !isAdmin, missing or mismatched ownerId is always NOT_FOUND.
            if (!input.isAdmin && (!input.ownerId || sb.owner_id !== input.ownerId)) {
                throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
            }
            if (Number(sb.version) !== input.expectedVersion) {
                throw new ToolsSandboxError({
                    code: "VERSION_CONFLICT",
                    retryable: false,
                    message: `Expected sandbox version ${input.expectedVersion}, current version is ${sb.version}.`,
                });
            }
            if (sb.compute_state === "deleting" || sb.compute_state === "deleted") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DELETED",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" is ${sb.compute_state}.`,
                });
            }
            if (sb.compute_state === "preparing") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    message: `Sandbox "${input.sandboxId}" is still preparing.`,
                    details: { reason: "preparing" },
                });
            }
            if (sb.compute_state === "stopped" || sb.allocation_id === null) {
                await commitEarly();
                return {
                    sandbox: rowToToolsSandboxRow(sb),
                    stopped: true,
                    cleanupEnqueued: false,
                    endedCalls: [],
                };
            }
            if (sb.compute_state === "stopping") {
                await commitEarly();
                return {
                    sandbox: rowToToolsSandboxRow(sb),
                    stopped: false,
                    cleanupEnqueued: false,
                    endedCalls: [],
                };
            }

            // No guard: the person ends all that runs in the pod, also a command that hangs. A writer outside the pod is not
            // touched, and its lock stays. No call is marked here, because only the confirmed release proves an end
            // (completeToolsSandboxCleanup).
            const ended = await this._callsThatAStopEnds(client, input.sandboxId);
            const cleanupEnqueued = await this._beginComputeStop(client, sb);
            const { rows: [updatedSb] } = await client.query(`SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1`, [input.sandboxId]);
            await commitEarly();
            return {
                sandbox: rowToToolsSandboxRow({ ...updatedSb, owner_display_name: sb.owner_display_name ?? null }),
                stopped: false,
                cleanupEnqueued,
                endedCalls: ended.map(toEndedCall),
            };
        });
    }

    /** The calls that a stop of this sandbox would end now: a person sees them before he stops it. */
    async listToolsSandboxOpenCalls(sandboxId: string): Promise<ToolsSandboxEndedCall[]> {
        return (await this._callsThatAStopEnds(this.pool, sandboxId)).map(toEndedCall);
    }

    /** The calls that can still have a process in the pod that runs now, also those of members that leave. */
    private async _callsThatAStopEnds(db: { query: import("pg").PoolClient["query"] }, sandboxId: string): Promise<any[]> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await db.query(
            `SELECT c.*
               FROM ${s}.managed_tool_calls c
               JOIN ${s}.tools_sandboxes sb ON sb.sandbox_id = c.sandbox_id AND sb.allocation_id = c.original_allocation_id
              WHERE c.sandbox_id = $1 AND c.job_tree_state <> 'exited'
              ORDER BY c.created_at ASC, c.call_id ASC`,
            [sandboxId],
        );
        return rows.map(rowToManagedToolCallRecord);
    }

    /** The writes that start a stop of a pod. The caller holds the sandbox's lock and has checked the guards. True: the release is new. */
    private async _beginComputeStop(client: import("pg").PoolClient, sb: any): Promise<boolean> {
        const s = `"${this.sql.schema}"`;
        await client.query(
            `UPDATE ${s}.tools_sandboxes
                SET compute_state = 'stopping',
                    version = version + 1,
                    updated_at = now()
              WHERE sandbox_id = $1`,
            [sb.sandbox_id],
        );
        await client.query(
            `UPDATE ${s}.session_sandbox_bindings
                SET agent_lease_epoch = agent_lease_epoch + 1,
                    agent_owner_id = NULL,
                    agent_start_id = NULL,
                    control_lease_epoch = control_lease_epoch + 1,
                    control_owner_id = NULL,
                    control_start_id = NULL,
                    -- What ran in it is gone. A start that never ended well had nothing.
                    stopped_notice_pending = stopped_notice_pending OR $2,
                    updated_at = now()
              WHERE sandbox_id = $1 AND membership_state = 'active'`,
            [sb.sandbox_id, sb.compute_state === "running"],
        );
        const bindingPayload: ToolsSandboxBinding = {
            sandboxId: sb.sandbox_id,
            allocationId: sb.allocation_id,
            providerId: sb.provider_id,
            profileId: sb.profile_id,
            profileRevision: sb.profile_revision,
            ownerId: sb.owner_id,
            lifetime: sb.lifetime as ToolsSandboxMode,
        };
        const inserted = await client.query(
            `INSERT INTO ${s}.tools_sandbox_cleanup
                (scope, sandbox_id, allocation_id, provider_id, release_payload)
             VALUES ('resource', $1, $2, $3, $4::jsonb)
             ON CONFLICT (sandbox_id, allocation_id) WHERE scope = 'resource' DO NOTHING
             RETURNING cleanup_id`,
            [sb.sandbox_id, sb.allocation_id, sb.provider_id, JSON.stringify({ binding: bindingPayload })],
        );
        return inserted.rows.length > 0;
    }

    /**
     * A pod keeps its mounts. When the folders of a Dedicated session changed, the first command of the agent with the new
     * ones stops the pod, also one whose start did not end, and the caller waits for the stop and starts the next pod. The
     * portal never stops a pod. The caller holds the sandbox's lock. Returns why the command cannot connect now, or null.
     *
     * A pod goes on when only optional folders came or went, and nothing is refused for them. Two cases stop it, if nothing runs
     * in it: a Dedicated pod gets a folder that is back, and a pod that still starts must not wait for a folder that is away.
     * One command does that at most once: two commands can have seen the folder here and away, and would stop each other's start.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxFolderChange.tla Compare, Stop, Start
    private async _stopForNewFolders(
        client: import("pg").PoolClient,
        sb: any,
        sessionId: string,
        role: ToolsSandboxMemberRole,
        folders: { revision: string; stoppedBefore?: boolean },
    ): Promise<ToolsSandboxError | null> {
        if (sb.compute_state !== "running" && sb.compute_state !== "starting") return null;
        if (sb.workspace_revision === null || sb.workspace_revision === folders.revision) return null;
        const optional = onlyOptionalFoldersDiffer(sb.workspace_revision, folders.revision);
        if (optional
            ? role === "control" || folders.stoppedBefore || !((sb.lifetime === "dedicated" && optional.back) || (sb.compute_state === "starting" && optional.gone))
            : sb.lifetime !== "dedicated") return null;
        if (role === "control") {
            return new ToolsSandboxError({
                code: "SANDBOX_BUSY",
                retryable: true,
                message: OLD_SANDBOX_FOLDERS_MESSAGE,
                details: { reason: "folders_changed" },
            });
        }
        const blocked = await this._evaluateToolsSandboxStopGuards(client, sb.sandbox_id);
        if (blocked && optional) return null;
        if (blocked) {
            // stop_bash needs the pod's own folders, but tools_sandbox_cancel_call does not.
            const running = blocked.code === "WORKSPACE_BUSY" ? await this._listBackgroundCommands(client, sessionId) : [];
            return new ToolsSandboxError({
                code: blocked.code,
                retryable: blocked.retryable,
                message: blocked.code === "WORKSPACE_BUSY"
                    ? "The folders of this session changed, so its sandbox must restart, but a command still runs in it. Wait until it ends, or change the folders back."
                        + (running.length > 0 ? ` To end it, call tools_sandbox_cancel_call with its callId: ${running.map((c) => `${describeBackgroundCommand(c)}, callId "${c.callId}"`).join("; ")}.` : "")
                    : blocked.message,
                details: { reason: blocked.reason },
            });
        }
        await this._beginComputeStop(client, sb);
        return new ToolsSandboxError({
            code: "SANDBOX_BUSY",
            retryable: true,
            message: `Sandbox "${sb.sandbox_id}" compute is currently stopping, because the folders of this session changed; retry shortly.`,
            details: { reason: "stopping", stoppedForFolders: sb.sandbox_id },
        });
    }

    /**
     * Sweep managed sandboxes owned by locally registered providers that
     * qualify for compute stop under either:
     *   - Trigger (a): a start that did not end within an hour after somebody last asked for it, for every profile. Its
     *     process can be dead, and its pod can run. The time is in the row of the sandbox: PostgreSQL compares it again
     *     when it locks a row that changed, so a start that was asked for again a moment ago goes on;
     *   - Trigger (b): Profile `idleTimeoutSeconds` elapsed against the DB clock since the last activity, which is the
     *     later of `last_activity_at` and the end of the last call. A running turn holds this back for one hour from there.
     * The pod of a session that ended stops in `endToolsSandbox`.
     *
     * Uses `FOR UPDATE OF sb SKIP LOCKED` so concurrent workers sweeping at once
     * stop each eligible sandbox at most once without blocking each other.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla SweepStoppableToolsSandboxes
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxStart.tla ReadsOldStart, OldStart
    async sweepStoppableToolsSandboxes(opts: {
        providerIds: readonly string[];
        profileIdleTimeouts?: ReadonlyArray<{
            providerId: string;
            profileId: string;
            idleTimeoutSeconds: number;
        }>;
        limit?: number;
        now?: Date;
    }): Promise<{ stoppedSandboxIds: string[] }> {
        const providerIds = [...opts.providerIds].filter((id) => typeof id === "string" && id.length > 0 && id !== "null");
        if (providerIds.length === 0) return { stoppedSandboxIds: [] };
        const timeouts = (opts.profileIdleTimeouts ?? [])
            .filter((t) =>
                typeof t.providerId === "string"
                && typeof t.profileId === "string"
                && typeof t.idleTimeoutSeconds === "number"
                && Number.isInteger(t.idleTimeoutSeconds)
                && t.idleTimeoutSeconds > 0,
            )
            .map((t) => ({
                provider_id: t.providerId,
                profile_id: t.profileId,
                idle_timeout_seconds: t.idleTimeoutSeconds,
            }));
        const limit = Math.max(1, Math.min(100, Math.round(opts.limit ?? 32)));
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Heal stuck 'stopping' sandboxes in their OWN query with their OWN
            // limit so stuck 'stopping' rows can NEVER starve idle/terminal 'running' stops.
            // Still touches tools_sandbox_cleanup ONLY when a 'stopping' row is actually found,
            // so idle ticks cost zero cleanup-table queries.
            const { rows: stoppingCandidates } = await client.query(
                `SELECT sb.sandbox_id, sb.allocation_id
                   FROM ${s}.tools_sandboxes sb
                  WHERE sb.provider_id = ANY($1::text[])
                    AND sb.compute_state = 'stopping'
                  ORDER BY COALESCE(sb.last_activity_at, sb.updated_at) ASC, sb.sandbox_id ASC
                  LIMIT $2
                  FOR UPDATE OF sb SKIP LOCKED`,
                [providerIds, limit],
            );
            for (const sb of stoppingCandidates) {
                let cleanupCompleted = sb.allocation_id === null;
                if (!cleanupCompleted) {
                    const { rows: [cRow] } = await client.query(
                        `SELECT status FROM ${s}.tools_sandbox_cleanup
                          WHERE sandbox_id = $1 AND allocation_id = $2 AND scope = 'resource'`,
                        [sb.sandbox_id, sb.allocation_id],
                    );
                    cleanupCompleted = cRow?.status === "completed";
                }
                if (!cleanupCompleted) continue;
                if (sb.allocation_id) {
                    await client.query(
                        `DELETE FROM ${s}.checkout_writer_leases
                          WHERE sandbox_id = $1 AND allocation_id = $2`,
                        [sb.sandbox_id, sb.allocation_id],
                    );
                }
                await client.query(
                    `UPDATE ${s}.tools_sandboxes
                        SET compute_state = 'stopped',
                            allocation_id = NULL,
                            last_stopped_at = COALESCE(last_stopped_at, now()),
                            version = version + 1,
                            updated_at = now()
                      WHERE sandbox_id = $1`,
                    [sb.sandbox_id],
                );
            }

            // Base idleness on the LATER of sandbox last_activity_at and the
            // latest managed_tool_calls.updated_at for that sandbox, AND pre-filter blocked sandboxes
            // with NOT EXISTS guard predicates so blocked sandboxes can never starve LIMIT $3 (and never
            // take FOR UPDATE row locks on busy sandboxes). The authoritative TypeScript re-check in
            // _evaluateToolsSandboxStopGuards still runs under the row lock for every selected candidate.
            // The redundant conjunct `(c.status = 'pending' OR c.job_tree_state <> 'exited')`
            // guarantees PostgreSQL matches partial index `idx_managed_tool_calls_sandbox_active`.
            const { rows: candidates } = await client.query(
                `WITH ref_time AS (
                    SELECT COALESCE($4::timestamptz, now()) AS ts
                 )
                 SELECT sb.*
                   FROM ${s}.tools_sandboxes sb
                  CROSS JOIN ref_time rt
                  -- The one time of the last activity, for the idle time and for the hour of a turn. A read writes its end only into its own row.
                  CROSS JOIN LATERAL (
                    SELECT GREATEST(
                               COALESCE(sb.last_activity_at, sb.updated_at),
                               (SELECT MAX(m.updated_at)
                                  FROM ${s}.managed_tool_calls m
                                 WHERE m.sandbox_id = sb.sandbox_id
                                   AND NOT (m.role = 'control' AND m.execution_class = 'read'))
                           ) AS ts
                  ) active
                  WHERE sb.provider_id = ANY($1::text[])
                    AND sb.compute_state IN ('starting', 'running')
                    AND sb.allocation_id IS NOT NULL
                    AND NOT EXISTS (
                        SELECT 1
                          FROM ${s}.managed_tool_calls c
                          JOIN ${s}.session_sandbox_bindings b
                            ON b.sandbox_id = c.sandbox_id
                           AND b.lifetime_id = c.lifetime_id
                         WHERE c.sandbox_id = sb.sandbox_id
                           AND (c.status = 'pending' OR c.job_tree_state <> 'exited')
                           AND b.membership_state = 'active'
                           AND ${stillRuns("c")}
                    )
                    AND NOT EXISTS (
                        SELECT 1
                          FROM ${s}.checkout_writer_leases l
                         WHERE l.sandbox_id = sb.sandbox_id AND ${outsideWriterLives("l", s)}
                    )
                    AND NOT EXISTS (
                        SELECT 1
                          FROM ${s}.tools_sandbox_cleanup cu
                         WHERE cu.sandbox_id = sb.sandbox_id
                           AND cu.scope <> 'session'
                           AND cu.status IN ('pending', 'in_progress')
                    )
                    -- A model can think for longer than the idle time between two commands of its turn. A turn whose Worker died for
                    -- good keeps its mark, so a turn holds the stop back for one hour at most.
                    AND (active.ts <= rt.ts - interval '1 hour' OR NOT EXISTS (
                        SELECT 1
                          FROM ${s}.session_sandbox_bindings b
                          JOIN ${s}.sessions t ON t.session_id = b.session_id AND t.lifetime_id = b.lifetime_id
                         WHERE b.sandbox_id = sb.sandbox_id AND b.membership_state = 'active'
                           AND t.active_turn_index IS NOT NULL AND t.deleted_at IS NULL
                    ))
                    AND (sb.compute_state = 'running' OR sb.last_activity_at <= rt.ts - interval '1 hour')
                    AND (sb.compute_state = 'starting' OR EXISTS (
                            SELECT 1
                              FROM jsonb_to_recordset($2::jsonb)
                                AS t(provider_id TEXT, profile_id TEXT, idle_timeout_seconds INTEGER)
                             WHERE t.provider_id = sb.provider_id
                               AND t.profile_id = sb.profile_id
                               AND t.idle_timeout_seconds >= 60
                               AND active.ts + (t.idle_timeout_seconds * interval '1 second') <= rt.ts
                    ))
                  ORDER BY COALESCE(sb.last_activity_at, sb.updated_at) ASC, sb.sandbox_id ASC
                  LIMIT $3
                  FOR UPDATE OF sb SKIP LOCKED`,
                [providerIds, JSON.stringify(timeouts), limit, opts.now ?? null],
            );

            const stoppedSandboxIds: string[] = [];
            for (const sb of candidates) {
                if (await this._evaluateToolsSandboxStopGuards(client, sb.sandbox_id)) continue;

                await this._beginComputeStop(client, sb);
                stoppedSandboxIds.push(sb.sandbox_id);
            }

            await commitEarly();
            return { stoppedSandboxIds };
        });
    }

    /**
     * Each sandbox with the session whose program decides about its end: its own one, the controller of a live run, or, for a Workflow that
     * never ran live, the session that made it: a draft can still be started, and a session for tests can be tested again. A test that is
     * active keeps the sandbox. A Workflow whose one live run has ended has nobody: no run can come any more.
     * This is the one rule for all who want to know if a session is over.
     *
     * `said`: the row says that the session ended. `says`: this, or it says "running" for long, although a turn began before (`turn_high`) and none runs.
     * That is a reason to ask first, and never a proof. Without a turn, the first message can still wait for a Worker.
     */
    private _sandboxesWithTheirPrograms(s: string): { from: string; said: string; says: string; program: string } {
        const says = (alias: string) => `(${saysEnded(alias)} OR (${alias}.state = 'running' AND ${alias}.turn_high >= 0 AND ${alias}.updated_at < now() - interval '10 minutes'))`;
        const program = "CASE who.asked WHEN 'own' THEN sess.orchestration_id WHEN 'maker' THEN maker.orchestration_id WHEN 'controller' THEN 'session-' || sess.session_id END";
        return {
            from: `${s}.tools_sandboxes sb
               JOIN ${s}.session_sandbox_bindings b ON b.sandbox_id = sb.sandbox_id AND b.membership_state = 'active'
               JOIN ${s}.sessions sess ON sess.session_id = b.session_id AND sess.lifetime_id = b.lifetime_id AND sess.deleted_at IS NULL
              CROSS JOIN LATERAL (SELECT CASE
                    WHEN sess.session_kind IS DISTINCT FROM 'workflow' THEN 'own'
                    WHEN ${hasRun(s, `run.mode = 'test' AND ${ACTIVE_RUN}`)} THEN NULL
                    WHEN ${hasRun(s, `run.mode = 'live' AND ${ACTIVE_RUN}`)} THEN 'controller'
                    WHEN ${hasRun(s, "run.mode = 'live'")} THEN 'nobody'
                    ELSE 'maker' END AS asked) who
               LEFT JOIN ${s}.sessions maker ON who.asked = 'maker' AND maker.session_id = sess.parent_session_id`,
            said: `CASE who.asked WHEN 'own' THEN ${saysEnded("sess")} WHEN 'maker' THEN ${saysEnded("maker")} ELSE who.asked = 'nobody' OR (who.asked = 'controller' AND sess.state = 'failed') END`,
            says: `CASE who.asked WHEN 'own' THEN ${says("sess")} WHEN 'maker' THEN ${says("maker")} ELSE who.asked = 'nobody' OR (who.asked = 'controller' AND sess.state = 'failed') END`,
            program,
        };
    }

    /** A pod runs or starts, or it ran and its provider can keep something for the next one. */
    private readonly _canEnd = `sb.lifetime = 'dedicated' AND sb.over_at IS NULL
        AND ((sb.compute_state IN ('starting', 'running') AND sb.allocation_id IS NOT NULL) OR (sb.compute_state = 'stopped' AND sb.allocation_id IS NULL AND sb.last_stopped_at IS NOT NULL))`;

    /**
     * `after: null`: those whose row says the end, in no order, so that a session whose program goes on does not keep the others from
     * their turn. Else all others behind `after`, one part in each pass, so that each one comes to its turn. A program can end without a
     * word in the row. A member of a Shared sandbox counts while its row misses the end, or a command of it has no order to end.
     */
    async listToolsSandboxesToAskFor(opts: { providerIds: readonly string[]; limit: number; after: string | null }): Promise<ToolsSandboxToAskFor[]> {
        const s = `"${this.sql.schema}"`;
        const { from, said, says, program } = this._sandboxesWithTheirPrograms(s);
        const which = `((${this._canEnd}) OR (sb.lifetime = 'shared' AND sb.compute_state = 'running'
            AND (NOT ${said} OR EXISTS (SELECT 1 FROM ${s}.managed_tool_calls c WHERE c.session_id = b.session_id AND ${this._unorderedCommand}))))`;
        const { rows } = await this.pool.query(
            `SELECT b.session_id AS after, b.lifetime_id AS member_lifetime_id, sb.sandbox_id, sb.lifetime, COALESCE(maker.session_id, sess.session_id) AS session_id,
                    COALESCE(maker.lifetime_id, sess.lifetime_id) AS lifetime_id, ${program} AS program_id, ${said} AS said
               FROM ${from}
              WHERE sb.provider_id = ANY($1::text[]) AND ${opts.after === null
                ? `${which} AND ${says} AND $3::text IS NULL ORDER BY random()`
                : `${which} AND NOT ${says} AND ${program} IS NOT NULL AND b.session_id > $3::text ORDER BY b.session_id`} LIMIT $2`,
            [[...opts.providerIds], opts.limit, opts.after],
        );
        return rows.map((row: any) => ({ after: String(row.after), memberLifetimeId: String(row.member_lifetime_id), sandboxId: String(row.sandbox_id), dedicated: row.lifetime === "dedicated",
            sessionId: String(row.session_id), lifetimeId: String(row.lifetime_id), programId: row.program_id, mayHaveEnded: opts.after === null, saysEnded: row.said === true }));
    }

    private readonly _unorderedCommand = `c.sandbox_id = sb.sandbox_id AND c.lifetime_id = b.lifetime_id AND c.role = 'agent'
        AND c.cancel_requested_at IS NULL AND (c.status = 'pending' OR c.job_tree_state <> 'exited')`;

    /** Still true when it is written down: this program decides and has ended, or it is missing and the row says the end. */
    private _hasEnded(program: string, says: string, programId: string): string {
        return `(${program} = ${programId}::text OR (${programId}::text IS NULL AND who.asked IS NOT NULL AND ${says}))`;
    }

    /** Orders the end of the commands of a session that has ended. The next look at the commands ends them. */
    async endCommandsOfSession({ sessionId, lifetimeId }: { sessionId: string; lifetimeId: string }, programId: string | null, now?: Date): Promise<void> {
        const s = `"${this.sql.schema}"`;
        const { from, says, program } = this._sandboxesWithTheirPrograms(s);
        await this.pool.query(
            `UPDATE ${s}.managed_tool_calls c SET cancel_requested_at = COALESCE($3::timestamptz, now()), updated_at = now() FROM ${from}
              WHERE c.session_id = $1 AND b.session_id = $1 AND b.lifetime_id = $4 AND ${this._unorderedCommand} AND ${this._hasEnded(program, says, "$2")}`,
            [sessionId, programId, now ?? null, lifetimeId]);
    }

    /** The end of a program that its session does not say, for example after an abort, or when the last write failed. */
    async recordEndOfProgram({ sessionId, lifetimeId }: { sessionId: string; lifetimeId: string }, end: "completed" | "failed"): Promise<void> {
        const s = `"${this.sql.schema}"`;
        // A session that was deleted and came back since the question has another lifetime.
        const { rows: [row] } = await this.pool.query(
            `WITH sess AS MATERIALIZED (SELECT * FROM ${s}.sessions WHERE session_id = $1 AND lifetime_id = $3 AND deleted_at IS NULL FOR UPDATE)
             SELECT sess.session_kind, CASE WHEN sess.session_kind IS DISTINCT FROM 'workflow' AND NOT ${saysEnded("sess")} THEN ${this.sql.fn.updateSession}(sess.session_id, $2)::text END FROM sess`,
            [sessionId, JSON.stringify({ state: end, waitReason: null }), lifetimeId],
        );
        if (row?.session_kind === "workflow") await this.workflowStore().recordControllerFailed({ workflowSessionId: sessionId, message: null });
    }

    /**
     * `programId`: this program ended, and that cannot change any more. Null: it is missing, so the row must still say the end. A pod
     * that still runs or starts stops first, and a later pass ends the sandbox. The pod waits for its open commands, whose end is ordered
     * then, so that no result is lost. It waits 10 minutes at most, because a pod may never answer.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxOver.tla EndSandbox, PassTakesPod
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla SweepEndedDedicatedSession
    async endToolsSandbox(sandboxId: string, programId: string | null, now?: Date): Promise<"stopping" | "over" | null> {
        const s = `"${this.sql.schema}"`;
        const { from, says, program } = this._sandboxesWithTheirPrograms(s);
        return await this.withTransaction(async (client) => {
            const { rows: [sb] } = await client.query(
                `SELECT sb.* FROM ${from} WHERE sb.sandbox_id = $1 AND ${this._canEnd} AND ${this._hasEnded(program, says, "$2")} FOR UPDATE OF sb`,
                [sandboxId, programId],
            );
            if (!sb) return null;
            if (sb.compute_state !== "stopped") {
                const { rowCount: open } = await client.query(
                    `SELECT 1 FROM ${s}.managed_tool_calls c
                      WHERE c.sandbox_id = $1 AND c.original_allocation_id = $2 AND (c.status = 'pending' OR c.job_tree_state <> 'exited')
                        AND (c.role = 'agent' OR c.execution_class = 'write')
                        AND COALESCE(c.cancel_requested_at, c.created_at) > COALESCE($3::timestamptz, now()) - ${ORDERED_LONG_AGO} LIMIT 1`,
                    [sandboxId, sb.allocation_id, now ?? null]);
                if (open) return null;
                await this._beginComputeStop(client, sb);
                return "stopping";
            }
            await client.query(`UPDATE ${s}.tools_sandboxes SET over_at = now(), version = version + 1, updated_at = now() WHERE sandbox_id = $1`, [sandboxId]);
            return "over";
        });
    }

    /**
     * The providers of this list whose last sweep began more than a minute ago, by the clock of the database, each with the mark of
     * this claim. Each provider has a minute of its own, because Workers can have different providers. The row of the Cleanup run is
     * locked first, so the claims and the results come one after the other.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla ProviderSweep
    async claimToolsSandboxSweep(providerIds: readonly string[]): Promise<Array<{ providerId: string; claim: string }>> {
        const s = `"${this.sql.schema}"`;
        return await this.withTransaction(async (client) => {
            const { rowCount } = await client.query(`SELECT 1 FROM ${s}.system_workflow_control WHERE ref = $1 FOR UPDATE`, [TOOLS_SANDBOX_CLEANUP_REF]);
            if (!rowCount) return [];
            const { rows } = await client.query(
                `INSERT INTO ${s}.extension_storage AS e (extension, key, value, version, expires_at, updated_at)
                 SELECT $1, id, '{"failed":false}', nextval('${s}.extension_storage_version'), now() + interval '1 hour', now() FROM unnest($2::text[]) id
                 ON CONFLICT (extension, key) DO UPDATE SET value = CASE WHEN e.expires_at > now() THEN e.value ELSE EXCLUDED.value END, version = EXCLUDED.version, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at
                  WHERE e.updated_at < now() - interval '60 seconds'
                 RETURNING key, version::text`,
                [SANDBOX_SWEEPS, [...new Set(providerIds)]],
            );
            if (rows.length > 0) await client.query(`UPDATE ${s}.system_workflow_control SET last_sweep_at = now() WHERE ref = $1`, [TOOLS_SANDBOX_CLEANUP_REF]);
            return rows.map((row: any) => ({ providerId: row.key, claim: row.version }));
        });
    }

    /**
     * How the sweep of this claim ended. It changes nothing if the provider has a newer one. A provider that nobody swept for an hour,
     * for example because it was removed, does not count any more (systemWorkflowControlColumns).
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla ProviderSweep
    async recordToolsSandboxSweep(result: { providerId: string; claim: string; failed: boolean }): Promise<void> {
        await this.pool.query(
            `UPDATE "${this.sql.schema}".extension_storage SET value = json_build_object('failed', $4::boolean) WHERE extension = $1 AND key = $2 AND version = $3::bigint`,
            [SANDBOX_SWEEPS, result.providerId, result.claim, result.failed],
        );
    }

    /**
     * The saved conversation says that the sandbox was restarted with this pod, so nobody has to tell it again. False: there was no
     * note, or the pod is stopped or gone since, and its end is news. The lock of the sandbox comes first.
     */
    async consumeToolsSandboxStoppedNotice(sessionId: string, lifetimeId: string, allocationId: string): Promise<boolean> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `WITH pod AS (
                SELECT sb.sandbox_id FROM ${s}.tools_sandboxes sb
                 WHERE sb.sandbox_id = (SELECT sandbox_id FROM ${s}.session_sandbox_bindings WHERE session_id = $1 AND lifetime_id = $2)
                   AND sb.allocation_id = $3 AND sb.compute_state = 'running'
                   FOR SHARE
             )
             UPDATE ${s}.session_sandbox_bindings
                SET stopped_notice_pending = FALSE,
                    updated_at = now()
              WHERE session_id = $1
                AND lifetime_id = $2
                AND stopped_notice_pending = TRUE
                AND EXISTS (SELECT 1 FROM pod)
             RETURNING session_id`,
            [sessionId, lifetimeId, allocationId],
        );
        return rows.length > 0;
    }

    /** Look up an existing creation receipt before profile resolution so finished replays survive profile withdrawal. */
    async getToolsSandboxCreationReceipt(
        ownerId: string,
        requestKey: string,
    ): Promise<{ inputHash: string; sandbox: ToolsSandboxRow } | null> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT r.input_hash, sb.*
               FROM ${s}.tools_sandbox_creation_receipts r
               JOIN ${s}.tools_sandboxes sb ON sb.sandbox_id = r.sandbox_id
              WHERE r.owner_id = $1 AND r.request_key = $2`,
            [ownerId, requestKey],
        );
        if (rows.length === 0) return null;
        return {
            inputHash: String(rows[0].input_hash),
            sandbox: rowToToolsSandboxRow(rows[0]),
        };
    }

    async setToolsSandboxDefault(input: {
        scope: "deployment" | "user";
        ownerId?: string | null;
        selection: ToolsSandboxSelection;
        updatedBy?: string | null;
    }): Promise<ToolsSandboxSelection> {
        const s = `"${this.sql.schema}"`;
        const validated = validateToolsSandboxSelection(input.selection);
        if (input.scope === "deployment") {
            if (validated.kind === "shared") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Deployment default toolsSandbox cannot target a user's shared sandbox.",
                });
            }
            await this.pool.query(
                `INSERT INTO ${s}.tools_sandbox_defaults (scope, owner_id, selection, updated_by, updated_at)
                 VALUES ('deployment', $1, $2::jsonb, $3, now())
                 ON CONFLICT (scope, owner_id) DO UPDATE
                    SET selection = EXCLUDED.selection,
                        updated_by = EXCLUDED.updated_by,
                        updated_at = now()`,
                [TOOLS_SANDBOX_DEPLOYMENT_DEFAULT_OWNER_ID, JSON.stringify(validated), input.updatedBy ?? null],
            );
            return validated;
        }
        if (!input.ownerId || !isValidToolsSandboxOwnerId(input.ownerId)
            || input.ownerId === TOOLS_SANDBOX_DEPLOYMENT_DEFAULT_OWNER_ID) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "A valid ownerId is required for a user toolsSandbox default.",
            });
        }
        await this.pool.query(
            `INSERT INTO ${s}.tools_sandbox_defaults (scope, owner_id, selection, updated_by, updated_at)
             VALUES ('user', $1, $2::jsonb, $3, now())
             ON CONFLICT (scope, owner_id) DO UPDATE
                SET selection = EXCLUDED.selection,
                    updated_by = EXCLUDED.updated_by,
                    updated_at = now()`,
            [input.ownerId, JSON.stringify(validated), input.updatedBy ?? null],
        );
        return validated;
    }

    async getToolsSandboxDefault(
        scope: "deployment" | "user",
        ownerId?: string | null,
    ): Promise<ToolsSandboxSelection | null> {
        const key = scope === "deployment" ? TOOLS_SANDBOX_DEPLOYMENT_DEFAULT_OWNER_ID : ownerId;
        if (!key) return null;
        const { rows } = await this.pool.query(
            `SELECT selection FROM "${this.sql.schema}".tools_sandbox_defaults
              WHERE scope = $1 AND owner_id = $2`,
            [scope, key],
        );
        if (rows.length === 0) return null;
        return validateToolsSandboxSelection(rows[0].selection);
    }

    async resolveEffectiveToolsSandboxSelection(input: {
        explicit?: unknown;
        ownerId?: string | null;
    }): Promise<ToolsSandboxSelection> {
        const [userDefault, deploymentDefault] = input.ownerId
            ? await Promise.all([this.getToolsSandboxDefault("user", input.ownerId), this.getToolsSandboxDefault("deployment")])
            : [null, null];
        const selection = resolveToolsSandboxSelection({
            explicit: input.explicit,
            userDefault: userDefault ?? undefined,
            deploymentDefault: deploymentDefault ?? undefined,
        });
        if (selection.kind === "null") return selection;
        // An owner ID is "provider:subject", and a provider holds no colon.
        const colon = input.ownerId?.indexOf(":") ?? -1;
        const owner = colon > 0 ? { provider: input.ownerId!.slice(0, colon), subject: input.ownerId!.slice(colon + 1) } : null;
        return applyToolsSandboxFlag(selection, await this.isToolsSandboxEnabled(owner), input.explicit !== undefined);
    }

    async isToolsSandboxEnabled(owner: Pick<SessionOwnerInfo, "provider" | "subject"> | null): Promise<boolean | null> {
        if (isAlwaysOn(TOOLS_SANDBOX_FEATURE)) return true;
        const { rows } = await this.pool.query(
            `SELECT "${this.sql.schema}".cms_feature_enabled($1, $2, $3) AS enabled`,
            [TOOLS_SANDBOX_FEATURE, owner?.provider ?? null, owner?.subject ?? null],
        );
        return rows[0]?.enabled ?? null;
    }

    // ── Checkout writer lease reservation primitives ────

    /**
     * Single checked-out transaction helper used by EVERY
     * ToolsSandbox transaction site in cms.ts (all 16 explicit transaction methods
     * plus `withTransaction`).
     *   - Attaches a live `'error'` listener right after `pool.connect()` and removes
     *     it in `finally` before release so unexpected connection drops (HA failover,
     *     `pg_terminate_backend`) never emit an unhandled `'error'` and end the worker.
     *   - Supports `commitEarly()` for commit-then-throw / post-commit audit paths
     *     without double-committing or rolling back an already-committed transaction.
     *   - Discards the client via `client.release(destroyErr)` whenever the client
     *     emitted `'error'`, `COMMIT` failed, or `ROLLBACK` failed.
     *   - Runs `fn` again after a deadlock (againAfterDeadlock). So `fn` changes the database only.
     */
    private async _withGuardedTransaction<T>(
        fn: (client: import("pg").PoolClient, commitEarly: () => Promise<void>) => Promise<T>,
        limitMs?: number,
    ): Promise<T> {
        const end = { committed: false };
        return againAfterDeadlock(() => this._guardedAttempt(fn, limitMs, end), () => end.committed);
    }

    private async _guardedAttempt<T>(
        fn: (client: import("pg").PoolClient, commitEarly: () => Promise<void>) => Promise<T>,
        limitMs: number | undefined,
        end: { committed: boolean },
    ): Promise<T> {
        const client = await this.pool.connect();
        let released = false;
        const release = (err?: Error): void => {
            if (released) return;
            released = true;
            client.release(err);
        };
        // The server ends a statement that waits too long. When the server itself no longer answers, closing the
        // connection ends it.
        const limit = limitMs === undefined ? undefined
            : setTimeout(() => release(new Error("The database did not answer in time.")), 2 * limitMs);
        let clientError: Error | null = null;
        const onClientError = (err: unknown) => {
            if (!clientError) {
                clientError = err instanceof Error ? err : new Error(String(err));
            }
        };
        client.on("error", onClientError);
        let destroyErr: Error | null = null;
        const commitEarly = async (): Promise<void> => {
            if (end.committed) return;
            await client.query("COMMIT");
            end.committed = true;
        };
        try {
            await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${limitMs === undefined ? "" : `; SET LOCAL statement_timeout = ${limitMs}`}`);
            const result = await fn(client, commitEarly);
            await commitEarly();
            if (clientError) destroyErr = clientError;
            return result;
        } catch (err) {
            if (!end.committed) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackErr) {
                    destroyErr = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
                }
            }
            if (!destroyErr && clientError) {
                destroyErr = clientError;
            }
            throw err;
        } finally {
            clearTimeout(limit);
            client.removeListener("error", onClientError);
            release(destroyErr ?? undefined);
        }
    }

    /** Run a multi-step CMS unit of work inside one READ COMMITTED transaction. */
    async withTransaction<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
        return this._withGuardedTransaction((client) => fn(client));
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Order
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla ReserveLock, OtherTakes
    async reserveCheckoutWriterLeases(input: {
        checkoutRefs: readonly string[];
        sandboxId: string | null;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        holderId: string;
        callId: string;
        allocationId?: string | null;
        startId?: string | null;
        leaseEpoch?: number | null;
        /** When true for role='agent', admit another call of the SAME member (sandboxId, sessionId, lifetimeId, role='agent') (never same-callId duplicate holderId). */
        allowSameMemberReuse?: boolean;
    }, txClient?: import("pg").PoolClient): Promise<CheckoutWriterLeaseRow[]> {
        const s = `"${this.sql.schema}"`;
        if (!Array.isArray(input.checkoutRefs) || input.checkoutRefs.length === 0) {
            return [];
        }
        const uniqueSorted = [...new Set(input.checkoutRefs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const ref of uniqueSorted) {
            if (!isValidToolsSandboxIdentifier(ref)) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Invalid checkoutRef "${String(ref)}".`,
                });
            }
        }
        const leaseEpoch = input.leaseEpoch ?? 1;
        const runInClient = async (client: import("pg").PoolClient): Promise<CheckoutWriterLeaseRow[]> => {
            // Enforce active membership under the declared global lock order:
            // sessions (FOR SHARE) -> tools_sandboxes (FOR UPDATE) -> session_sandbox_bindings (FOR UPDATE) -> checkout_writer_leases (lexical).
            const { rows: sessRows } = await client.query(
                `SELECT lifetime_id, deleted_at FROM ${s}.sessions WHERE session_id = $1 FOR SHARE`,
                [input.sessionId],
            );
            if (sessRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${input.sessionId}" not found.`,
                });
            }
            if (sessRows[0].deleted_at !== null || sessRows[0].lifetime_id !== input.lifetimeId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session lifetime "${input.lifetimeId}" is no longer active.`,
                });
            }

            let callerOwnerId: string | null = null;
            if (input.sandboxId !== null) {
                const { rows: sbRows } = await client.query(
                    `SELECT compute_state, owner_id FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                    [input.sandboxId],
                );
                if (sbRows.length === 0) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Sandbox "${input.sandboxId}" is missing.`,
                    });
                }
                callerOwnerId = sbRows[0].owner_id ? String(sbRows[0].owner_id) : null;
                const st = sbRows[0].compute_state;
                if (st === "deleting" || st === "deleted") {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_DETACHED",
                        retryable: false,
                        message: `Sandbox "${input.sandboxId}" is no longer active.`,
                    });
                }
                if (st === "preparing") {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BUSY",
                        retryable: true,
                        message: `Sandbox "${input.sandboxId}" is still preparing.`,
                    });
                }
                // A control-role file save (portal/canvas write, read_artifact toFile)
                // needs no pod and does not acquire compute, so it works while the sandbox stops, and after that.
                if (input.role !== "control") {
                    if (st === "stopping") {
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BUSY",
                            retryable: true,
                            message: `Sandbox "${input.sandboxId}" compute is currently stopping; retry shortly.`,
                            details: { reason: "stopping" },
                        });
                    }
                }
            }

            const { rows: bindRows } = await client.query(
                `SELECT kind, sandbox_id, membership_state, agent_lease_epoch, control_lease_epoch
                   FROM ${s}.session_sandbox_bindings
                  WHERE session_id = $1 AND lifetime_id = $2
                  FOR UPDATE`,
                [input.sessionId, input.lifetimeId],
            );
            if (bindRows.length === 0 || bindRows[0].sandbox_id !== input.sandboxId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${input.sessionId}" has no matching sandbox binding.`,
                });
            }
            const bind = bindRows[0];
            // Worker (null) sessions execute directly and must never hold managed checkout writer leases.
            if (bind.kind === "null") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Worker (null) sessions cannot reserve managed checkout writer leases.",
                });
            }
            if (bind.membership_state !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" membership is no longer active.`,
                });
            }
            const currentEpoch = input.role === "agent"
                ? Number(bind.agent_lease_epoch ?? 0)
                : Number(bind.control_lease_epoch ?? 0);
            // Only unjournaled local control writers (role === "control":
            // read_artifact toFile, portal/canvas file writes) may omit leaseEpoch because
            // they do not own a provider channel epoch (their lock ends by its age).
            // Every agent caller (role !== "control") MUST supply a finite numeric leaseEpoch and
            // remains strictly epoch-fenced against agent_lease_epoch.
            const hasExplicitEpoch = typeof input.leaseEpoch === "number" && Number.isFinite(input.leaseEpoch);
            if (!hasExplicitEpoch && input.role !== "control") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Checkout writer reservation for role "${input.role}" requires a finite numeric leaseEpoch.`,
                });
            }
            if (hasExplicitEpoch && currentEpoch > 0 && input.leaseEpoch !== currentEpoch) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: false,
                    message: `Lease epoch ${input.leaseEpoch} was superseded by ${currentEpoch} on ${input.role} channel.`,
                });
            }
            const storedLeaseEpoch = hasExplicitEpoch ? Number(input.leaseEpoch) : Math.max(1, currentEpoch);

            const acquired: CheckoutWriterLeaseRow[] = [];
            for (const ref of uniqueSorted) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla OtherTakes
                await client.query(`DELETE FROM ${s}.checkout_writer_leases l WHERE l.checkout_ref = $1 AND ${outsideWriterIsGone("l", s)}`, [ref]);
                // No separate model action: the single-checkout model always inserts 'active'.
                // For journaled role='agent' inserts, derive initial lease_state directly inside
                // the INSERT statement so a live refs-[] running job immediately produces 'job_running'
                // with zero extra database round trips.
                const inserted = await client.query(
                    `INSERT INTO ${s}.checkout_writer_leases
                        (checkout_ref, sandbox_id, session_id, lifetime_id, role, holder_id,
                         call_id, allocation_id, start_id, lease_epoch, updated_at, lease_state)
                     VALUES (
                         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp(),
                         CASE
                             WHEN $11::boolean AND EXISTS (
                                 SELECT 1 FROM ${s}.managed_tool_calls m
                                  WHERE m.sandbox_id = $2
                                    AND m.lifetime_id = $4
                                    AND m.role = 'agent'
                                    AND m.execution_class = 'write'
                                    AND m.status <> 'pending'
                                    AND m.job_tree_state <> 'exited'
                                    AND (
                                        m.pinned_context->'checkoutRefs' IS NULL
                                        OR jsonb_typeof(m.pinned_context->'checkoutRefs') <> 'array'
                                        OR jsonb_array_length(m.pinned_context->'checkoutRefs') = 0
                                        OR (m.pinned_context->'checkoutRefs') ? $1
                                    )
                             ) THEN 'job_running'
                             ELSE 'active'
                         END
                     )
                     ON CONFLICT (checkout_ref) DO NOTHING
                     RETURNING *`,
                    [
                        ref,
                        input.sandboxId,
                        input.sessionId,
                        input.lifetimeId,
                        input.role,
                        input.holderId,
                        input.callId,
                        input.allocationId ?? null,
                        input.startId ?? null,
                        storedLeaseEpoch,
                        Boolean(input.allowSameMemberReuse === true && input.role === "agent" && input.sandboxId !== null),
                    ],
                );
                if (inserted.rows.length === 1) {
                    acquired.push(rowToCheckoutWriterLeaseRow(inserted.rows[0]));
                    continue;
                }
                const { rows: [existing] } = await client.query(
                    `SELECT * FROM ${s}.checkout_writer_leases WHERE checkout_ref = $1 FOR UPDATE`,
                    [ref],
                );
                // Compare FULL holder identity (including holder_id, allocation_id, start_id, lease_epoch).
                const sameHolder = existing
                    && existing.sandbox_id === input.sandboxId
                    && existing.session_id === input.sessionId
                    && existing.lifetime_id === input.lifetimeId
                    && existing.role === input.role
                    && existing.holder_id === input.holderId
                    && existing.call_id === input.callId
                    && (existing.allocation_id ?? null) === (input.allocationId ?? null)
                    && (existing.start_id ?? null) === (input.startId ?? null)
                    && (!hasExplicitEpoch || Number(existing.lease_epoch) === storedLeaseEpoch);
                if (sameHolder) {
                    acquired.push(rowToCheckoutWriterLeaseRow(existing));
                    continue;
                }
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Holds
                // Checkout writer reservation belongs to the member
                // (sandbox_id, session_id, lifetime_id, role='agent') for journaled calls only
                // (never role='control' portal/canvas/artifact writes, never unjournaled art:* rows,
                // never same-callId duplicate holderId).
                const sameMemberAgentReuse = input.allowSameMemberReuse === true
                    && input.role === "agent"
                    && existing
                    && existing.sandbox_id === input.sandboxId
                    && existing.session_id === input.sessionId
                    && existing.lifetime_id === input.lifetimeId
                    && existing.role === "agent"
                    && !String(existing.call_id ?? "").startsWith("art:")
                    && existing.call_id !== input.callId;
                if (sameMemberAgentReuse) {
                    acquired.push(rowToCheckoutWriterLeaseRow(existing));
                    continue;
                }

                // State-specific refusal text with NO session/call/tool IDs in
                // the human message (avoids leaking into transcripts / read-share views and avoids
                // naming caller's own session id after resurrection). Put holder IDs ONLY in
                // `details`, and ONLY when the caller is the same owner!
                const leaseState = String(existing?.lease_state ?? "active");
                const message = leaseState === "job_running"
                    ? `WORKSPACE_BUSY: Checkout "${ref}" is reserved by a background job.`
                    : existing?.allocation_id === null
                        ? "WORKSPACE_BUSY: An earlier save in this folder still runs. Try again when it has ended."
                        : `WORKSPACE_BUSY: Checkout "${ref}" is reserved by an active write.`;

                let sameOwner = false;
                if (existing && callerOwnerId && existing.sandbox_id) {
                    if (existing.sandbox_id === input.sandboxId) {
                        sameOwner = true;
                    } else {
                        const { rows: [holderSb] } = await client.query(
                            `SELECT owner_id FROM ${s}.tools_sandboxes WHERE sandbox_id = $1`,
                            [existing.sandbox_id],
                        ).catch(() => ({ rows: [] as any[] }));
                        sameOwner = Boolean(holderSb?.owner_id && String(holderSb.owner_id) === callerOwnerId);
                    }
                }
                const details: Record<string, unknown> = {
                    checkoutRef: ref,
                    leaseState,
                };
                if (existing && sameOwner) {
                    const isPriorLifetime = existing.session_id === input.sessionId
                        && existing.lifetime_id !== input.lifetimeId;
                    if (isPriorLifetime) {
                        details.priorLifetime = true;
                    } else {
                        details.holdingSessionId = existing.session_id;
                    }
                    details.holdingRole = existing.role;
                    details.holdingLeaseState = leaseState;
                    // Look up the actual currently live call of the holding member (since row.call_id is informational only).
                    if (existing.sandbox_id) {
                        const { rows: [liveMeta] } = await client.query(
                            `SELECT call_id, tool_name FROM ${s}.managed_tool_calls
                              WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3
                                AND ${keepsLock("managed_tool_calls")}
                              ORDER BY (status = 'pending'), created_at ASC
                              LIMIT 1`,
                            [existing.sandbox_id, existing.lifetime_id, existing.role],
                        ).catch(() => ({ rows: [] as any[] }));
                        details.holdingCallId = liveMeta?.call_id ? String(liveMeta.call_id) : existing.call_id;
                        if (liveMeta?.tool_name) details.holdingToolName = String(liveMeta.tool_name);
                    } else {
                        details.holdingCallId = existing.call_id;
                    }
                }
                throw Object.assign(
                    new ToolsSandboxError({
                        code: "WORKSPACE_BUSY",
                        retryable: true,
                        message,
                        details,
                    }),
                    { conflicts: existing ? [rowToCheckoutWriterLeaseRow(existing)] : [] },
                );
            }
            // Skip redundant touch when invoked inside recordManagedToolCallAndReserveWriters
            // (whose INSERT CTE already touches last_activity_at), and throttle standalone touches to
            // avoid rewriting tools_sandboxes on every rapid reservation.
            if (!txClient && input.sandboxId !== null && acquired.length > 0) {
                await client.query(
                    `UPDATE ${s}.tools_sandboxes
                        SET last_activity_at = now()
                      WHERE sandbox_id = $1
                        AND (last_activity_at IS NULL OR last_activity_at < now() - interval '5 seconds')`,
                    [input.sandboxId],
                );
            }
            return acquired;
        };

        if (txClient) return runInClient(txClient);
        return this.withTransaction(runInClient);
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla LookAtLock
    async transitionCheckoutWriterLeaseState(input: {
        checkoutRefs?: readonly string[];
        sandboxId: string | null;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        holderId?: string | null;
        callId: string;
        allocationId?: string | null;
        startId?: string | null;
        leaseEpoch?: number | null;
        leaseState: ToolsSandboxCheckoutLeaseState;
    }, txClient?: import("pg").PoolClient): Promise<number> {
        if (input.checkoutRefs && input.checkoutRefs.length === 0) return 0;
        const s = `"${this.sql.schema}"`;
        const refs = input.checkoutRefs && input.checkoutRefs.length > 0 ? [...input.checkoutRefs] : null;
        const runner = txClient ?? this.pool;
        const { rowCount } = await runner.query(
            // In the order of completeToolsSandboxCleanupItem, so a move between two folders and a member that leaves never wait for each other.
            `WITH ordered AS (
                SELECT checkout_ref
                  FROM ${s}.checkout_writer_leases l
                  WHERE sandbox_id IS NOT DISTINCT FROM $1
                    AND session_id = $2
                    AND lifetime_id = $3
                    AND role = $4
                    AND call_id = $5
                    AND ($7::text[] IS NULL OR checkout_ref = ANY($7::text[]))
                    AND ($8::text IS NULL OR holder_id = $8)
                    AND ($9::text IS NULL OR allocation_id = $9)
                    AND ($10::text IS NULL OR start_id = $10)
                    AND ($11::bigint IS NULL OR lease_epoch = $11)
                    AND NOT ${outsideWriterIsGone("l", s)}
                 ORDER BY checkout_ref COLLATE "C" ASC
                 FOR UPDATE
             )
             UPDATE ${s}.checkout_writer_leases l
                SET lease_state = $6,
                    updated_at = clock_timestamp()
               FROM ordered o
              WHERE l.checkout_ref = o.checkout_ref`,
            [
                input.sandboxId,
                input.sessionId,
                input.lifetimeId,
                input.role,
                input.callId,
                input.leaseState,
                refs,
                input.holderId ?? null,
                input.allocationId ?? null,
                input.startId ?? null,
                input.leaseEpoch ?? null,
            ],
        );
        return Number(rowCount ?? 0);
    }

    /**
     * 4:
     * ONE canonical member-aware checkout lease settle function, ALWAYS run inside
     * the caller's transaction under the strict global lock order:
     *   [sessions FOR SHARE ->] tools_sandboxes FOR UPDATE -> session_sandbox_bindings FOR UPDATE -> managed_tool_calls -> checkout_writer_leases.
     *
     * Rules:
     * - The row belongs to the MEMBER (sandbox_id, session_id, lifetime_id, role).
     *   `call_id` on the row is informational only; NO re-anchoring, NO call_id matching.
     * - ONE liveness predicate: `keepsLock`.
     * - When `checkoutRefs` is null/empty (e.g. call pinned to refs `[]`, ack, or turn-start sweep),
     *   settle ALL journaled rows held by `(sandbox_id, session_id, lifetime_id, role)`.
     * - Unjournaled local rows (portal saves `save:*`, worker artifact writes `art:*`) are NEVER
     *   touched by journaled member settlement.
     * - A held row that no live write call covers is deleted. Else its state is `job_running` when the result of one of them is
     *   there already, or `active`.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Holds
    private async _settleMemberCheckoutWriterLeasesTx(
        client: import("pg").PoolClient,
        input: {
            sandboxId: string;
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            checkoutRefs?: readonly string[] | null;
        },
    ): Promise<{ released: number; updated: number }> {
        const s = `"${this.sql.schema}"`;
        const normalizedRefs = Array.isArray(input.checkoutRefs)
            ? [...new Set(input.checkoutRefs.filter((r) => typeof r === "string" && r.length > 0))]
                .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
            : [];
        const filterRefs = normalizedRefs.length > 0 ? normalizedRefs : null;

        // Folded single-statement member-aware settle CTE (runs under caller's
        // tools_sandboxes -> session_sandbox_bindings locks; +0 statements per extra checkout,
        // -2 round trips vs separate SELECT+SELECT+DML; ONE canonical liveness predicate matching
        // JS isLiveMemberWriteCall; never touches unjournaled control/art:* rows).
        const { rows: [counts] } = await client.query(
            `WITH live AS (
                SELECT status, pinned_context
                  FROM ${s}.managed_tool_calls
                 WHERE sandbox_id = $1
                   AND lifetime_id = $2
                   AND role = $3
                   AND ${keepsLock("managed_tool_calls")}
            ),
            targets AS (
                SELECT l.checkout_ref, l.lease_state
                  FROM ${s}.checkout_writer_leases l
                 WHERE l.sandbox_id = $1
                   AND l.session_id = $4
                   AND l.lifetime_id = $2
                   AND l.role = $3
                   AND l.call_id NOT LIKE 'art:%'
                   AND ($5::text[] IS NULL OR l.checkout_ref = ANY($5::text[]))
                   AND (
                       l.role = 'agent'
                       OR EXISTS (
                           SELECT 1 FROM ${s}.managed_tool_calls m
                            WHERE m.sandbox_id = l.sandbox_id
                              AND m.lifetime_id = l.lifetime_id
                              AND m.role = l.role
                              AND m.call_id = l.call_id
                       )
                   )
            ),
            classified AS (
                SELECT
                    t.checkout_ref,
                    t.lease_state AS cur_state,
                    EXISTS (
                        SELECT 1 FROM live c
                         WHERE c.pinned_context->'checkoutRefs' IS NULL
                            OR jsonb_typeof(c.pinned_context->'checkoutRefs') <> 'array'
                            OR jsonb_array_length(c.pinned_context->'checkoutRefs') = 0
                            OR (c.pinned_context->'checkoutRefs') ? t.checkout_ref
                    ) AS has_live,
                    EXISTS (
                        SELECT 1 FROM live c
                         WHERE c.status <> 'pending'
                           AND (
                               c.pinned_context->'checkoutRefs' IS NULL
                               OR jsonb_typeof(c.pinned_context->'checkoutRefs') <> 'array'
                               OR jsonb_array_length(c.pinned_context->'checkoutRefs') = 0
                               OR (c.pinned_context->'checkoutRefs') ? t.checkout_ref
                           )
                    ) AS any_job_running
                  FROM targets t
            ),
            deleted AS (
                DELETE FROM ${s}.checkout_writer_leases l
                 USING classified c
                 WHERE l.checkout_ref = c.checkout_ref
                   AND l.sandbox_id = $1
                   AND l.session_id = $4
                   AND l.lifetime_id = $2
                   AND l.role = $3
                   AND NOT c.has_live
                RETURNING l.checkout_ref
            ),
            updated AS (
                UPDATE ${s}.checkout_writer_leases l
                   SET lease_state = CASE WHEN c.any_job_running THEN 'job_running' ELSE 'active' END,
                       updated_at = now()
                  FROM classified c
                 WHERE l.checkout_ref = c.checkout_ref
                   AND l.sandbox_id = $1
                   AND l.session_id = $4
                   AND l.lifetime_id = $2
                   AND l.role = $3
                   AND c.has_live
                   AND (CASE WHEN c.any_job_running THEN 'job_running' ELSE 'active' END) <> c.cur_state
                RETURNING l.checkout_ref
            )
            SELECT
                (SELECT COUNT(*)::int FROM deleted) AS released,
                (SELECT COUNT(*)::int FROM updated) AS updated`,
            [input.sandboxId, input.lifetimeId, input.role, input.sessionId, filterRefs],
        );
        return {
            released: Number(counts?.released ?? 0),
            updated: Number(counts?.updated ?? 0),
        };
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Holds
    async settleMemberCheckoutWriterLeases(input: {
        checkoutRefs?: readonly string[] | null;
        sandboxId: string;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
    }): Promise<{ released: number; updated: number }> {
        const s = `"${this.sql.schema}"`;
        return this.withTransaction(async (client) => {
            await client.query(
                `SELECT sandbox_id FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            await client.query(
                `SELECT session_id FROM ${s}.session_sandbox_bindings
                  WHERE session_id = $1 AND lifetime_id = $2 FOR UPDATE`,
                [input.sessionId, input.lifetimeId],
            );
            return this._settleMemberCheckoutWriterLeasesTx(client, input);
        });
    }

    async releaseCheckoutWriterLeasesForCall(input: {
        checkoutRefs?: readonly string[];
        sandboxId: string | null;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        callId: string;
        holderId?: string | null;
        allocationId?: string | null;
        startId?: string | null;
        leaseEpoch?: number | null;
        proof?: ToolsSandboxCheckoutReleaseProof;
        allowedStates?: readonly ToolsSandboxCheckoutLeaseState[];
    }, txClient?: import("pg").PoolClient): Promise<number> {
        if (input.checkoutRefs && input.checkoutRefs.length === 0) return 0;
        let effectiveAllowedStates = input.allowedStates;
        if (input.proof !== undefined && effectiveAllowedStates === undefined) {
            if (input.proof === "call_exited" || input.proof === "portal_write_finished") {
                effectiveAllowedStates = ["active"];
            } else if (input.proof === "job_tree_exited") {
                effectiveAllowedStates = ["active", "job_running"];
            }
        }
        const s = `"${this.sql.schema}"`;
        const states = effectiveAllowedStates && effectiveAllowedStates.length > 0 ? [...effectiveAllowedStates] : null;
        const refs = input.checkoutRefs && input.checkoutRefs.length > 0 ? [...input.checkoutRefs] : null;
        const settle = (client: import("pg").PoolClient) => client.query(
            // Lock matching checkout_writer_leases rows in strict lexical
            // checkout_ref COLLATE "C" ASC order before DELETE (eliminating any 40P01 deadlock
            // against multi-row allocation-loss updates), and touch tools_sandboxes ONLY when
            // running inside a caller tx that already holds tools_sandboxes FOR UPDATE.
            txClient
                ? `WITH ordered AS (
                    SELECT checkout_ref
                      FROM ${s}.checkout_writer_leases
                     WHERE sandbox_id IS NOT DISTINCT FROM $1
                       AND session_id = $2
                       AND lifetime_id = $3
                       AND role = $4
                       AND call_id = $5
                       AND ($6::text IS NULL OR allocation_id = $6)
                       AND ($7::text IS NULL OR start_id = $7)
                       AND ($8::text IS NULL OR holder_id = $8)
                       AND ($9::bigint IS NULL OR lease_epoch = $9)
                       AND ($10::text[] IS NULL OR lease_state = ANY($10::text[]))
                       AND ($11::text[] IS NULL OR checkout_ref = ANY($11::text[]))
                     ORDER BY checkout_ref COLLATE "C" ASC
                     FOR UPDATE
                 ), deleted AS (
                    DELETE FROM ${s}.checkout_writer_leases l
                     USING ordered o
                     WHERE l.checkout_ref = o.checkout_ref
                    RETURNING 1
                 ), touch AS (
                    UPDATE ${s}.tools_sandboxes
                       SET last_activity_at = now()
                     WHERE $1::text IS NOT NULL
                       AND sandbox_id = $1
                       AND (last_activity_at IS NULL OR last_activity_at < now() - interval '5 seconds')
                       AND EXISTS (SELECT 1 FROM deleted)
                 )
                 SELECT COUNT(*)::int AS cnt FROM deleted`
                : `WITH ordered AS (
                    SELECT checkout_ref
                      FROM ${s}.checkout_writer_leases
                     WHERE sandbox_id IS NOT DISTINCT FROM $1
                       AND session_id = $2
                       AND lifetime_id = $3
                       AND role = $4
                       AND call_id = $5
                       AND ($6::text IS NULL OR allocation_id = $6)
                       AND ($7::text IS NULL OR start_id = $7)
                       AND ($8::text IS NULL OR holder_id = $8)
                       AND ($9::bigint IS NULL OR lease_epoch = $9)
                       AND ($10::text[] IS NULL OR lease_state = ANY($10::text[]))
                       AND ($11::text[] IS NULL OR checkout_ref = ANY($11::text[]))
                     ORDER BY checkout_ref COLLATE "C" ASC
                     FOR UPDATE
                 ), deleted AS (
                    DELETE FROM ${s}.checkout_writer_leases l
                     USING ordered o
                     WHERE l.checkout_ref = o.checkout_ref
                    RETURNING 1
                 )
                 SELECT COUNT(*)::int AS cnt FROM deleted`,
            [
                input.sandboxId,
                input.sessionId,
                input.lifetimeId,
                input.role,
                input.callId,
                input.allocationId ?? null,
                input.startId ?? null,
                input.holderId ?? null,
                input.leaseEpoch ?? null,
                states,
                refs,
            ],
        );
        const { rows: [cntRow] } = txClient ? await settle(txClient) : await this._withGuardedTransaction(settle, LEASE_WRITE_LIMIT_MS);
        return Number(cntRow?.cnt ?? 0);
    }

    async releaseCheckoutWriterLeasesForMember(
        sandboxId: string,
        lifetimeId: string,
        checkoutRefs?: readonly string[],
    ): Promise<number> {
        if (checkoutRefs && checkoutRefs.length === 0) return 0;
        const refs = checkoutRefs && checkoutRefs.length > 0 ? [...checkoutRefs] : null;
        const { rowCount } = await this.pool.query(
            `DELETE FROM "${this.sql.schema}".checkout_writer_leases
              WHERE sandbox_id = $1 AND lifetime_id = $2
                AND ($3::text[] IS NULL OR checkout_ref = ANY($3::text[]))`,
            [sandboxId, lifetimeId, refs],
        );
        return Number(rowCount ?? 0);
    }

    async releaseCheckoutWriterLeasesForAllocation(
        sandboxId: string,
        allocationId: string,
        checkoutRefs?: readonly string[],
    ): Promise<number> {
        if (checkoutRefs && checkoutRefs.length === 0) return 0;
        const refs = checkoutRefs && checkoutRefs.length > 0 ? [...checkoutRefs] : null;
        const { rowCount } = await this.pool.query(
            `DELETE FROM "${this.sql.schema}".checkout_writer_leases
              WHERE sandbox_id = $1 AND allocation_id = $2
                AND ($3::text[] IS NULL OR checkout_ref = ANY($3::text[]))`,
            [sandboxId, allocationId, refs],
        );
        return Number(rowCount ?? 0);
    }

    async listCheckoutWriterLeases(filter?: {
        checkoutRefs?: readonly string[];
        sandboxId?: string;
        lifetimeId?: string;
    }): Promise<CheckoutWriterLeaseRow[]> {
        const s = `"${this.sql.schema}"`;
        const refs = filter?.checkoutRefs && filter.checkoutRefs.length > 0 ? [...filter.checkoutRefs] : null;
        const { rows } = await this.pool.query(
            `SELECT * FROM ${s}.checkout_writer_leases
              WHERE ($1::text[] IS NULL OR checkout_ref = ANY($1::text[]))
                AND ($2::text IS NULL OR sandbox_id = $2)
                AND ($3::text IS NULL OR lifetime_id = $3)
              ORDER BY checkout_ref COLLATE "C" ASC`,
            [refs, filter?.sandboxId ?? null, filter?.lifetimeId ?? null],
        );
        return rows.map(rowToCheckoutWriterLeaseRow);
    }

    // ── Managed tool call journal operations (migration 0115) ────

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Order
    async recordManagedToolCall(input: {
        sandboxId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        callId: string;
        sessionId: string;
        turnId: string | null;
        sourceCallId: string;
        toolName: string;
        executionClass: "read" | "write";
        inputHash: string;
        argumentsCanonical?: string | null;
        pinnedContext: Record<string, unknown>;
        pinnedContextDigest?: string;
        allocationId: string;
        startId: string;
        leaseEpoch: number;
    }): Promise<{ kind: "created" | "existing"; record: Record<string, any> }> {
        const s = `"${this.sql.schema}"`;
        const expectedDigest = input.pinnedContextDigest ?? canonicalPinnedContextDigestCms(input.pinnedContext);
        const argsCanonical = input.argumentsCanonical ?? "{}";
        const pinnedJson = JSON.stringify(input.pinnedContext ?? {});
        return this.withTransaction(async (client) => {
            const inserted = await client.query(
                `INSERT INTO ${s}.managed_tool_calls (
                    sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                    tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                    pinned_context_digest,
                    original_allocation_id, original_start_id, original_lease_epoch,
                    status, job_tree_state
                 )
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,'pending','running')
                 ON CONFLICT (sandbox_id, lifetime_id, role, call_id) DO NOTHING
                 RETURNING *`,
                [
                    input.sandboxId, input.lifetimeId, input.role, input.callId,
                    input.sessionId, input.turnId, input.sourceCallId, input.toolName,
                    input.executionClass, argsCanonical, input.inputHash, pinnedJson,
                    expectedDigest, input.allocationId, input.startId, input.leaseEpoch,
                ],
            );
            if (inserted.rows.length > 0) {
                return { kind: "created", record: rowToManagedToolCallRecord(inserted.rows[0]) };
            }
            const existing = await client.query(
                `SELECT * FROM ${s}.managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3 AND call_id = $4
                  FOR UPDATE`,
                [input.sandboxId, input.lifetimeId, input.role, input.callId],
            );
            const rec = rowToManagedToolCallRecord(existing.rows[0]);
            if (rec.inputHash !== input.inputHash || rec.pinnedContextDigest !== expectedDigest) {
                throw new ToolsSandboxProviderError({
                    code: "CALL_CONFLICT",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.CALL_CONFLICT,
                    message: `Call "${input.callId}" already recorded with a different inputHash or pinned execution context.`,
                });
            }
            return { kind: "existing", record: rec };
        });
    }

    /**
     * The step has no result yet, and no newer attempt of it was admitted. Its row stays locked until this transaction ends, so
     * a call is written either before the decision, and then who looks after it sees the call, or never. The caller has the lock of
     * the sandbox before: a deletion of the Workflow locks the sandbox first too, and then ends the step.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla Admit
    private async _requireOpenWorkflowStep(client: import("pg").PoolClient, step: WorkflowStepOfCall): Promise<void> {
        const { rows: [row] } = await client.query(
            `SELECT state = 'pending' AS open, effect_attempts AS attempt FROM "${this.sql.schema}".workflow_node_executions
              WHERE node_execution_id = $1 FOR SHARE`, [step.nodeExecutionId]);
        if (row?.open === true && (step.attempt === undefined || Number(row.attempt) === step.attempt)) return;
        throw new ToolsSandboxProviderError({
            code: "STALE_EPOCH",
            retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
            message: row?.open === true ? "Another attempt of this step has started, so this one starts nothing in the sandbox."
                : "This Workflow step is over, so it starts nothing more in the sandbox.",
        });
    }

    /**
     * Single atomic CMS transaction that verifies active membership,
     * enforces (sandbox_id, lifetime_id, role, call_id) uniqueness
     * using stored pinned_context_digest, reserves lexically sorted checkout_writer_leases
     * via the in-transaction reserveCheckoutWriterLeases(..., txClient), and persists
     * arguments_canonical + pinned_context_digest.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Order
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Start
    async recordManagedToolCallAndReserveWriters(input: {
        sandboxId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        callId: string;
        sessionId: string;
        turnId: string | null;
        sourceCallId: string;
        toolName: string;
        executionClass: "read" | "write";
        inputHash: string;
        argumentsCanonical: string;
        pinnedContext: Record<string, unknown>;
        pinnedContextDigest: string;
        allocationId: string;
        startId: string;
        leaseEpoch: number;
        checkoutRefs: readonly string[];
        holderId?: string;
        turnAttempt?: string;
        workflowStep?: WorkflowStepOfCall;
    }): Promise<{ kind: "created" | "existing"; record: Record<string, any> }> {
        const s = `"${this.sql.schema}"`;
        const holderId = input.holderId ?? `${input.role}:${input.sessionId}`;
        return this.withTransaction(async (client) => {
            // Strict global lock order to prevent 40P01 deadlocks against detach/retire/delete/loss/cleanup:
            // sessions (FOR SHARE) -> tools_sandboxes (FOR UPDATE) -> the step of the call (FOR SHARE) -> session_sandbox_bindings (FOR UPDATE) -> managed_tool_calls -> checkout_writer_leases.
            const { rows: sessRows } = await client.query(
                `SELECT lifetime_id, deleted_at, active_turn_attempt FROM ${s}.sessions WHERE session_id = $1 FOR SHARE`,
                [input.sessionId],
            );
            if (sessRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${input.sessionId}" not found.`,
                });
            }
            if (sessRows[0].deleted_at !== null || sessRows[0].lifetime_id !== input.lifetimeId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" lifetime "${input.lifetimeId}" is no longer active.`,
                });
            }
            // Another attempt of this turn, or a later turn, has started since. That stays written after its end, so an old one starts nothing.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla OldWorkerOrders
            if (input.turnAttempt !== undefined && sessRows[0].active_turn_attempt !== null && sessRows[0].active_turn_attempt !== input.turnAttempt) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
                    message: "Another attempt runs this turn now, so this one starts no command.",
                });
            }
            const { rows: sbRows } = await client.query(
                `SELECT compute_state, allocation_id FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            if (sbRows.length === 0) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" is missing.`,
                });
            }
            if (input.workflowStep) await this._requireOpenWorkflowStep(client, input.workflowStep);
            if (sbRows[0].compute_state === "deleting" || sbRows[0].compute_state === "deleted") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" is no longer active.`,
                });
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Order, NextPod
            // Refuse both stopping AND stopped (SANDBOX_BUSY retryable) and mismatched allocationId (STALE_EPOCH).
            if (sbRows[0].compute_state === "stopping" || sbRows[0].compute_state === "stopped") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BUSY",
                    retryable: true,
                    message: `Sandbox "${input.sandboxId}" compute is ${sbRows[0].compute_state}; re-acquire before dispatching.`,
                    details: { reason: sbRows[0].compute_state },
                });
            }
            if (sbRows[0].allocation_id !== input.allocationId) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
                    message: `Call allocation "${input.allocationId}" does not match current sandbox allocation.`,
                });
            }
            const { rows: [bind] } = await client.query(
                `SELECT membership_state, agent_lease_epoch, control_lease_epoch
                   FROM ${s}.session_sandbox_bindings
                  WHERE session_id = $1 AND lifetime_id = $2
                  FOR UPDATE`,
                [input.sessionId, input.lifetimeId],
            );
            if (!bind) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Sandbox binding missing for (${input.sessionId}, ${input.lifetimeId}).`,
                });
            }
            if (bind.membership_state !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" membership is ${bind.membership_state}.`,
                });
            }
            const activeEpoch = input.role === "agent"
                ? Number(bind.agent_lease_epoch ?? 0)
                : Number(bind.control_lease_epoch ?? 0);
            if (activeEpoch !== input.leaseEpoch) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
                    message: `Channel (${input.role}) leaseEpoch ${input.leaseEpoch} superseded by ${activeEpoch}.`,
                });
            }

            const existingRes = await client.query(
                `SELECT * FROM ${s}.managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3 AND call_id = $4
                  FOR UPDATE`,
                [input.sandboxId, input.lifetimeId, input.role, input.callId],
            );
            if (existingRes.rows.length > 0) {
                const rec = rowToManagedToolCallRecord(existingRes.rows[0]);
                if (rec.inputHash !== input.inputHash || rec.pinnedContextDigest !== input.pinnedContextDigest) {
                    throw new ToolsSandboxProviderError({
                        code: "CALL_CONFLICT",
                        retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.CALL_CONFLICT,
                        message: `Call "${input.callId}" already recorded with a different inputHash or pinned execution context.`,
                    });
                }
                return { kind: "existing", record: rec };
            }

            // Reserve all writable checkouts in lexical order INSIDE this same transaction via the same helper.
            if (input.executionClass === "write" && input.checkoutRefs.length > 0) {
                await this.reserveCheckoutWriterLeases({
                    checkoutRefs: input.checkoutRefs,
                    sandboxId: input.sandboxId,
                    sessionId: input.sessionId,
                    lifetimeId: input.lifetimeId,
                    role: input.role,
                    holderId,
                    callId: input.callId,
                    allocationId: input.allocationId,
                    startId: input.startId,
                    leaseEpoch: input.leaseEpoch,
                    allowSameMemberReuse: input.role === "agent",
                }, client);
            }

            // Fold throttled last_activity_at touch into the INSERT CTE (sandbox row is
            // already locked FOR UPDATE) — zero extra SQL statements and skips HOT-blocking updates within 5s.
            const { rows: [inserted] } = await client.query(
                `WITH inserted AS (
                    INSERT INTO ${s}.managed_tool_calls (
                        sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                        tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                        pinned_context_digest,
                        original_allocation_id, original_start_id, original_lease_epoch,
                        status, job_tree_state
                     )
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,'pending','running')
                     RETURNING *
                 ), touch AS (
                    UPDATE ${s}.tools_sandboxes
                       SET last_activity_at = now()
                     WHERE sandbox_id = $1
                       AND NOT ($3::text = 'control' AND $9::text = 'read')
                       AND (last_activity_at IS NULL OR last_activity_at < now() - interval '5 seconds')
                 )
                 SELECT * FROM inserted`,
                [
                    input.sandboxId, input.lifetimeId, input.role, input.callId,
                    input.sessionId, input.turnId, input.sourceCallId, input.toolName,
                    input.executionClass, input.argumentsCanonical, input.inputHash,
                    JSON.stringify(input.pinnedContext ?? {}), input.pinnedContextDigest,
                    input.allocationId, input.startId, input.leaseEpoch,
                ],
            );
            return { kind: "created", record: rowToManagedToolCallRecord(inserted) };
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Close
    // READ calls hold no checkout reservation and issue 1 single UPDATE statement
    // (no transaction, no sandbox lock, no added cost). WRITE calls settle member checkout
    // leases atomically in the SAME transaction under strict global lock order.
    async completeManagedToolCall(input: {
        sandboxId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        callId: string;
        status: "completed" | "failed" | "cancelled";
        jobTreeState: "running" | "exited" | "unknown";
        outcome: unknown;
        exitCode?: number | null;
        outputHandle?: string | null;
        executionClass?: "read" | "write";
        /**
         * The call itself closes its row in its running turn, so the SDK tells the portal its end. Else this does. Accepted: a Worker
         * that dies between the two leaves the portal without the end. A second event for each command would store its output twice.
         * Refused (null) once the end of the call was ordered: then the one who ordered it closes the row, and this tells the end.
         */
        toldByCaller?: boolean;
        noActivity?: boolean;
    }): Promise<Record<string, any> | null> {
        const s = `"${this.sql.schema}"`;
        const params = [
            input.sandboxId, input.lifetimeId, input.role, input.callId,
            input.status, input.jobTreeState,
            input.outcome === undefined ? null : JSON.stringify(encodePgJsonbSafe(input.outcome)),
            input.exitCode ?? null, input.outputHandle ?? null, input.toldByCaller === true,
        ];
        // Fast 1-statement path for READ calls (guarded by execution_class = 'read' in SQL
        // so a write call can NEVER accidentally bypass transactional lease settlement!). Does NOT touch
        // tools_sandboxes outside a transaction (avoids reverse lock order managed_tool_calls -> tools_sandboxes;
        // last_activity_at was already touched under tools_sandboxes FOR UPDATE at call recording).
        if (input.executionClass === "read" && (input.toldByCaller || input.role === "control")) {
            const { rows } = await this.pool.query(
                `UPDATE ${s}.managed_tool_calls
                    SET status = $5,
                        job_tree_state = $6,
                        outcome = $7::jsonb,
                        exit_code = COALESCE($8, exit_code),
                        output_handle = COALESCE($9, output_handle),
                        updated_at = now()
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3 AND call_id = $4
                    AND status = 'pending' AND execution_class = 'read' AND NOT ($10::boolean AND cancel_requested_at IS NOT NULL)
                 RETURNING *`,
                params,
            );
            if (rows.length === 0) return null;
            return rowToManagedToolCallRecord(rows[0]);
        }

        return this.withTransaction(async (client) => {
            await client.query(
                `SELECT sandbox_id FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [input.sandboxId],
            );
            const { rows: bindRows } = await client.query(
                `SELECT session_id FROM ${s}.session_sandbox_bindings
                  WHERE sandbox_id = $1 AND lifetime_id = $2 FOR UPDATE`,
                [input.sandboxId, input.lifetimeId],
            );
            // Fence on status = 'pending', so a late answer cannot overwrite a settled call. Only a result can, and only "it may still run".
            // Touch last_activity_at inside the same CTE (sandbox row is already locked FOR UPDATE; throttled 5s).
            const { rows } = await client.query(
                `WITH updated AS (
                    UPDATE ${s}.managed_tool_calls
                        SET status = $5,
                            job_tree_state = $6,
                            outcome = $7::jsonb,
                            exit_code = COALESCE($8, exit_code),
                            output_handle = COALESCE($9, output_handle),
                            updated_at = CASE WHEN $11::boolean THEN updated_at ELSE now() END
                      WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3 AND call_id = $4
                        AND (status = 'pending' OR ($5 = 'completed' AND ${closedWithoutProof("managed_tool_calls")})) AND NOT ($10::boolean AND cancel_requested_at IS NOT NULL)
                     RETURNING *
                 ), touch AS (
                    UPDATE ${s}.tools_sandboxes
                       SET last_activity_at = now()
                     WHERE sandbox_id = $1 AND NOT $11::boolean
                       AND (last_activity_at IS NULL OR last_activity_at < now() - interval '5 seconds')
                       AND EXISTS (
                           SELECT 1 FROM updated u
                            WHERE NOT (u.role = 'control' AND u.execution_class = 'read')
                       )
                 )
                 SELECT * FROM updated`,
                [...params, input.noActivity === true],
            );
            if (rows.length === 0) return null;
            const rec = rowToManagedToolCallRecord(rows[0]);
            if (rec.executionClass === "write") {
                const sessionId = String(rec.sessionId || bindRows[0]?.session_id || "");
                const refs = Array.isArray(rec.pinnedContext?.checkoutRefs) && rec.pinnedContext.checkoutRefs.length > 0
                    ? rec.pinnedContext.checkoutRefs
                    : null; // Empty refs settle all member rows.
                if (sessionId) {
                    await this._settleMemberCheckoutWriterLeasesTx(client, {
                        sandboxId: input.sandboxId,
                        sessionId,
                        lifetimeId: input.lifetimeId,
                        role: input.role,
                        checkoutRefs: refs,
                    });
                }
            }
            if (!input.toldByCaller) await this._tellEndsOfCalls(client, [rec]);
            return rec;
        });
    }

    /**
     * Whoever closes the row of a call writes its end for the portal in the same transaction, with the words of the row. So the
     * portal always gets an end, and never two different ones. The locks of the sandbox come first, then the sessions in order.
     */
    private async _tellEndsOfCalls(client: import("pg").PoolClient, calls: readonly Record<string, any>[]): Promise<void> {
        const events = new Map<string, CapturedEvent[]>();
        for (const call of calls) {
            const event = endEventOfCall(call as ManagedToolCallRecord);
            if (event) events.set(call.sessionId, [...events.get(call.sessionId) ?? [], event]);
        }
        for (const [sessionId, ended] of [...events].sort(([a], [b]) => (a < b ? -1 : 1))) {
            await client.query(
                `SELECT ${this.sql.fn.recordEvents}(session_id, $2, NULL) FROM "${this.sql.schema}".sessions WHERE session_id = $1`,
                [sessionId, redactWebhookCapabilities(JSON.stringify(ended, (_key, value) => (typeof value === "string" ? value.replace(NOT_FOR_JSONB, "�") : value)))],
            );
        }
    }

    /**
     * The confirmed release of a pod, or of a member in it, is the proof that each of its calls is over. An open one closes, and a
     * command that a call left in the background ended too. `updated_at` stays, so this never delays an idle stop.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Confirm
    private async _endCallsOfReleased(client: import("pg").PoolClient, where: string, params: readonly unknown[]): Promise<void> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await client.query(
            `WITH ended AS (
                SELECT sandbox_id, lifetime_id, role, call_id, status = 'pending' AS was_open
                  FROM ${s}.managed_tool_calls
                 WHERE (status = 'pending' OR job_tree_state <> 'exited') AND ${where}
                   FOR UPDATE
             )
             UPDATE ${s}.managed_tool_calls c
                SET status = CASE WHEN NOT ended.was_open THEN c.status WHEN c.cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE 'failed' END,
                    job_tree_state = 'exited',
                    outcome = CASE WHEN ended.was_open
                        THEN jsonb_build_object('end', 'noResult', 'error', CASE WHEN c.execution_class = 'write' THEN $${params.length + 1}::text ELSE $${params.length + 2}::text END)
                        ELSE c.outcome END
               FROM ended
              WHERE c.sandbox_id = ended.sandbox_id AND c.lifetime_id = ended.lifetime_id AND c.role = ended.role AND c.call_id = ended.call_id
             RETURNING c.*, ended.was_open`,
            [...params, wordsWithoutResult({ executionClass: "write" }, "exited"), wordsWithoutResult({ executionClass: "read" }, "exited")],
        );
        await this._tellEndsOfCalls(client, rows.filter((row: any) => row.was_open).map(rowToManagedToolCallRecord));
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Waits
    // Also a tree that is 'unknown': a later look can prove its end.
    async listRunningManagedJobCalls(filter: {
        sandboxId: string;
        lifetimeId: string;
        role?: ToolsSandboxMemberRole;
    }): Promise<Record<string, any>[]> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT * FROM ${s}.managed_tool_calls
              WHERE sandbox_id = $1 AND lifetime_id = $2
                AND ($3::text IS NULL OR role = $3)
                AND status <> 'pending' AND job_tree_state <> 'exited'
              ORDER BY created_at ASC`,
            [filter.sandboxId, filter.lifetimeId, filter.role ?? null],
        );
        return rows.map(rowToManagedToolCallRecord);
    }

    /** The commands that still run in the background of this session's own sandbox. A change of its folders would end them. */
    async listToolsSandboxBackgroundCommands(sessionId: string): Promise<string[]> {
        return (await this._listBackgroundCommands(this.pool, sessionId)).map(describeBackgroundCommand);
    }

    /** Whether something holds the pod now, so that it cannot restart for a folder that is back. The same question as before that restart. */
    async isToolsSandboxBusy(sandboxId: string): Promise<boolean> {
        return (await this.withTransaction((client) => this._evaluateToolsSandboxStopGuards(client, sandboxId))) !== null;
    }

    private async _listBackgroundCommands(db: { query: import("pg").PoolClient["query"] }, sessionId: string): Promise<any[]> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await db.query(
            `SELECT c.* FROM ${s}.session_sandbox_bindings b
               JOIN ${s}.tools_sandboxes t ON t.sandbox_id = b.sandbox_id AND t.lifetime = 'dedicated' AND t.compute_state = 'running'
               JOIN ${s}.managed_tool_calls c ON c.sandbox_id = b.sandbox_id AND c.lifetime_id = b.lifetime_id
              WHERE b.session_id = $1 AND b.membership_state = 'active'
                AND c.status <> 'pending' AND c.execution_class = 'write' AND c.job_tree_state = 'running'
              ORDER BY c.created_at`,
            [sessionId],
        );
        return rows.map(rowToManagedToolCallRecord);
    }

    async hasManagedToolCallOutputHandle(filter: {
        sandboxId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        outputHandle: string;
    }): Promise<boolean> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT 1 FROM ${s}.managed_tool_calls
              WHERE sandbox_id = $1 AND lifetime_id = $2
                AND role = $3 AND output_handle = $4
              LIMIT 1`,
            [filter.sandboxId, filter.lifetimeId, filter.role, filter.outputHandle],
        );
        return rows.length > 0;
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Holds
    // NEVER overwrite `job_tree_state = 'exited'`; when transitioning to 'exited',
    // settle member leases in the SAME transaction. Non-exited updates keep stored exited state and need no settle tx.
    async updateManagedToolCallJobTreeState(
        key: { sandboxId: string; lifetimeId: string; role: ToolsSandboxMemberRole; callId: string },
        jobTreeState: "running" | "exited" | "unknown",
        opts?: {
            readonly expectedObserverFence?: {
                readonly allocationId: string;
                readonly startId: string;
            };
            readonly observedAt?: Date;
        },
    ): Promise<Record<string, any> | null> {
        const s = `"${this.sql.schema}"`;
        if (jobTreeState !== "exited") {
            // Never touch tools_sandboxes outside a transaction (avoids reverse lock order
            // managed_tool_calls -> tools_sandboxes).
            const { rows } = await this.pool.query(
                `UPDATE ${s}.managed_tool_calls
                    SET job_tree_state = CASE WHEN job_tree_state = 'exited' THEN 'exited' ELSE $5 END,
                        updated_at = now()
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3 AND call_id = $4
                 RETURNING *`,
                [key.sandboxId, key.lifetimeId, key.role, key.callId, jobTreeState],
            );
            return rows.length > 0 ? rowToManagedToolCallRecord(rows[0]) : null;
        }
        return this.withTransaction(async (client) => {
            await client.query(
                `SELECT sandbox_id FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [key.sandboxId],
            );
            const { rows: bindRows } = await client.query(
                `SELECT session_id FROM ${s}.session_sandbox_bindings
                  WHERE sandbox_id = $1 AND lifetime_id = $2 FOR UPDATE`,
                [key.sandboxId, key.lifetimeId],
            );
            const fence = opts?.expectedObserverFence;
            const obsTs = opts?.observedAt ?? null;
            const params: unknown[] = [key.sandboxId, key.lifetimeId, key.role, key.callId, obsTs];
            let fenceClause = "";
            if (fence) {
                params.push(fence.allocationId, fence.startId);
                fenceClause = `
                   AND job_tree_state <> 'exited'
                   AND original_allocation_id = $6
                   AND original_start_id = $7`;
            }
            // The end of a background job counts as activity; set
            // last_activity_at (and updated_at) to the observation time in the same transaction
            // so the idle timer starts when the job tree ends, not when the call originally returned.
            const querySql = `WITH eff AS (
                    SELECT COALESCE($5::timestamptz, now()) AS ts
                 ), updated AS (
                    UPDATE ${s}.managed_tool_calls
                        SET job_tree_state = 'exited',
                            updated_at = (SELECT ts FROM eff)
                      WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3 AND call_id = $4${fenceClause}
                     RETURNING *
                 ), touch AS (
                    UPDATE ${s}.tools_sandboxes
                       SET last_activity_at = GREATEST(COALESCE(last_activity_at, (SELECT ts FROM eff)), (SELECT ts FROM eff))
                     WHERE sandbox_id = $1
                       AND EXISTS (SELECT 1 FROM updated)
                 )
                 SELECT * FROM updated`;
            const { rows } = await client.query(querySql, params);
            if (rows.length === 0) return null;
            const rec = rowToManagedToolCallRecord(rows[0]);
            if (rec.executionClass === "write") {
                const sessionId = String(rec.sessionId || bindRows[0]?.session_id || "");
                const refs = Array.isArray(rec.pinnedContext?.checkoutRefs) && rec.pinnedContext.checkoutRefs.length > 0
                    ? rec.pinnedContext.checkoutRefs
                    : null; // Empty refs settle all member rows.
                if (sessionId) {
                    await this._settleMemberCheckoutWriterLeasesTx(client, {
                        sandboxId: key.sandboxId,
                        sessionId,
                        lifetimeId: key.lifetimeId,
                        role: key.role,
                        checkoutRefs: refs,
                    });
                }
            }
            return rec;
        });
    }

    /**
     * Claims a bounded cross-worker batch of calls on running allocations, rate-limited by `job_observed_at` with `SKIP LOCKED`:
     * completed writes whose background command can still run, and every call that is to end. Those are the calls of an ended
     * session, the calls with a cancel mark that nobody waits for, and old calls of Workflow scripts. The claim sets their mark.
     * Executes ZERO SQL statements when `providerIds` is empty (Worker-only stamps).
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla PassAsks
    async claimObservableRunningManagedJobCalls(opts: {
        providerIds: readonly string[];
        observeIntervalSeconds?: number;
        limit?: number;
        now?: Date;
    }): Promise<Array<{
        sandboxId: string;
        providerId: string;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        callId: string;
        turnId: string | null;
        sourceCallId: string;
        toolName: string;
        inputHash: string;
        effectiveAllocationId: string;
        effectiveStartId: string;
        effectiveLeaseEpoch: number;
        cancelRequested: boolean;
        orderedLongAgo: boolean;
        outcome: { end: string | null };
        status: "pending" | "completed" | "failed" | "cancelled";
        jobTreeState: "running" | "exited" | "unknown";
        executionClass: "read" | "write";
    }>> {
        const providerIds = [...opts.providerIds].filter((id) => typeof id === "string" && id.length > 0 && id !== "null");
        if (providerIds.length === 0) return [];
        const intervalSec = Math.max(0.05, Number.isFinite(opts.observeIntervalSeconds) ? Number(opts.observeIntervalSeconds) : 10);
        const limit = Math.max(1, Math.min(64, Math.round(opts.limit ?? 16)));
        // The orders have the time of the database, so their age does too.
        const now = "COALESCE($2::timestamptz, now())";
        const s = `"${this.sql.schema}"`;
        /** A command that somebody waits for runs in this sandbox. The call of a script itself is none. */
        const otherRuns = `EXISTS (SELECT 1 FROM ${s}.managed_tool_calls p WHERE p.sandbox_id = c.sandbox_id AND p.lifetime_id = c.lifetime_id AND p.role = c.role
                                AND p.status = 'pending' AND p.cancel_requested_at IS NULL AND p.tool_name <> '${WORKFLOW_SCRIPT_CALL_NAME}')`;
        // To end an open call of a tool server can end the server, and with it the call of a parallel script. So this pass waits for
        // the other calls too, as the Worker does (session-manager.ts endWorkflowSandboxCalls). A built-in tool has its own process.
        const sharesServer = "(c.call_id LIKE 'wf:%' AND c.tool_name <> ALL($5::text[]))";
        const { rows } = await this.pool.query(
            `WITH due AS (
                SELECT c.sandbox_id, c.lifetime_id, c.role, c.call_id, sb.provider_id, wants.its_end
                  FROM ${s}.managed_tool_calls c
                  JOIN ${s}.tools_sandboxes sb
                    ON sb.sandbox_id = c.sandbox_id
                  JOIN ${s}.session_sandbox_bindings b
                    ON b.session_id = c.session_id
                   AND b.lifetime_id = c.lifetime_id
                 CROSS JOIN LATERAL (SELECT (c.status = 'pending' OR c.job_tree_state <> 'exited') AND (
                       (c.status <> 'pending' AND c.cancel_requested_at IS NOT NULL)
                       OR (c.status = 'pending' AND NOT (${sharesServer} AND ${otherRuns}) AND (${nobodyWaits("c", s, now)}
                           OR ((c.tool_name = '${WORKFLOW_SCRIPT_CALL_NAME}' OR c.call_id LIKE 'wf:%') AND c.cancel_requested_at <= ${now} - ${SCRIPT_ORDER_UNHEARD_AFTER})))
                       OR ((c.tool_name = '${WORKFLOW_SCRIPT_CALL_NAME}' OR c.call_id LIKE 'wf:%') AND c.created_at <= ${now} - ${SCRIPT_LEFTOVER_AFTER})
                       ) AS its_end) wants
                 WHERE (wants.its_end
                       OR (c.status <> 'pending' AND c.job_tree_state <> 'exited' AND c.execution_class = 'write' AND NOT ${otherRuns})
                   )
                   AND sb.compute_state = 'running'
                   AND sb.allocation_id IS NOT NULL
                   AND sb.allocation_id = c.original_allocation_id
                   AND sb.provider_id = ANY($1::text[])
                   AND b.membership_state = 'active'
                   AND (CASE WHEN c.role = 'agent' THEN b.agent_lease_epoch ELSE b.control_lease_epoch END) > 0
                   AND (CASE WHEN c.role = 'agent' THEN b.agent_lease_epoch ELSE b.control_lease_epoch END)
                       >= c.original_lease_epoch
                   AND (
                       c.job_observed_at IS NULL
                       OR c.job_observed_at <= ${now} - make_interval(secs => $3::double precision)
                   )
                 ORDER BY COALESCE(c.job_observed_at, c.updated_at) ASC
                 LIMIT $4
                   FOR UPDATE OF c SKIP LOCKED
             )
             UPDATE ${s}.managed_tool_calls c
                SET job_observed_at = ${now},
                    cancel_requested_at = CASE WHEN due.its_end THEN COALESCE(c.cancel_requested_at, ${now}) ELSE c.cancel_requested_at END
               FROM due
              WHERE c.sandbox_id = due.sandbox_id
                AND c.lifetime_id = due.lifetime_id
                AND c.role = due.role
                AND c.call_id = due.call_id
             RETURNING c.sandbox_id, due.provider_id, c.session_id, c.lifetime_id, c.role,
                       c.call_id, c.turn_id, c.source_call_id, c.tool_name, c.input_hash, c.status, c.execution_class,
                       c.original_allocation_id AS effective_allocation_id,
                       c.original_start_id AS effective_start_id,
                       c.original_lease_epoch AS effective_lease_epoch, c.job_tree_state,
                       c.outcome->>'end' AS outcome_end, due.its_end AS cancel_requested, c.cancel_requested_at <= ${now} - ${ORDERED_LONG_AGO} AS ordered_long_ago`,
            [providerIds, opts.now?.toISOString() ?? null, intervalSec, limit, [...COPILOT_NATIVE_TOOL_NAMES, "powershell", "grep"]],
        );
        return rows.map((r: any) => ({
            sandboxId: String(r.sandbox_id),
            providerId: String(r.provider_id),
            sessionId: String(r.session_id),
            lifetimeId: String(r.lifetime_id),
            role: r.role as ToolsSandboxMemberRole,
            callId: String(r.call_id),
            turnId: r.turn_id ?? null,
            sourceCallId: String(r.source_call_id),
            toolName: String(r.tool_name),
            inputHash: String(r.input_hash),
            effectiveAllocationId: String(r.effective_allocation_id),
            effectiveStartId: String(r.effective_start_id),
            effectiveLeaseEpoch: Number(r.effective_lease_epoch),
            cancelRequested: r.cancel_requested === true,
            orderedLongAgo: r.ordered_long_ago === true,
            outcome: { end: r.outcome_end },
            status: r.status,
            jobTreeState: r.job_tree_state,
            executionClass: r.execution_class === "read" ? "read" as const : "write" as const,
        }));
    }

    /**
     * Pure read-only lookup of a holder member's binding and CURRENT channel lease epoch
     * for background job observation. Writes NOTHING (no epoch advance, no owner takeover,
     * no `acquire_attempted`, never mints an allocation) so a holder mid-turn on another
     * worker is never fenced.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla PassAsks
    async readToolsSandboxObserveHandleTarget(input: {
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        expectedAllocationId: string;
        minLeaseEpoch: number;
    }): Promise<{
        binding: ToolsSandboxBinding;
        member: {
            sessionId: string;
            lifetimeId: string;
            role: ToolsSandboxMemberRole;
            leaseEpoch: number;
        };
        currentOwnerId: string | null;
    } | null> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT sb.sandbox_id, sb.allocation_id, sb.provider_id, sb.profile_id,
                    sb.profile_revision, sb.owner_id, sb.lifetime, sb.compute_state,
                    b.membership_state, b.agent_lease_epoch, b.control_lease_epoch,
                    b.agent_owner_id, b.control_owner_id
               FROM ${s}.session_sandbox_bindings b
               JOIN ${s}.tools_sandboxes sb
                 ON sb.sandbox_id = b.sandbox_id
              WHERE b.session_id = $1
                AND b.lifetime_id = $2
              LIMIT 1`,
            [input.sessionId, input.lifetimeId],
        );
        if (rows.length === 0) return null;
        const r = rows[0];
        if (r.membership_state !== "active") return null;
        if (r.compute_state !== "running") return null;
        if (!r.allocation_id || String(r.allocation_id) !== input.expectedAllocationId) return null;
        const currentEpoch = input.role === "agent"
            ? Number(r.agent_lease_epoch ?? 0)
            : Number(r.control_lease_epoch ?? 0);
        if (!Number.isSafeInteger(currentEpoch) || currentEpoch < 1 || currentEpoch < input.minLeaseEpoch) {
            return null;
        }
        const currentOwnerId = input.role === "agent"
            ? (r.agent_owner_id ?? null)
            : (r.control_owner_id ?? null);
        return {
            binding: {
                sandboxId: String(r.sandbox_id),
                allocationId: String(r.allocation_id),
                providerId: String(r.provider_id),
                profileId: String(r.profile_id),
                profileRevision: String(r.profile_revision),
                ownerId: String(r.owner_id),
                lifetime: r.lifetime as ToolsSandboxMode,
            },
            member: {
                sessionId: input.sessionId,
                lifetimeId: input.lifetimeId,
                role: input.role,
                leaseEpoch: currentEpoch,
            },
            currentOwnerId,
        };
    }

    /**
     * Writes down that the end of this call was asked for. The mark stays, also when the call gets its result: until its last
     * process has ended, everybody who asks about it asks for its end first.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCancelDrain.tla CommitCancelMark
    async markManagedToolCallCancelRequested(
        key: { sandboxId: string; lifetimeId: string; role: ToolsSandboxMemberRole; callId: string },
        step?: WorkflowStepOfCall,
    ): Promise<void> {
        const s = `"${this.sql.schema}"`;
        // A call waits for its mark, so a row that somebody holds must not hold the call. The limit is for the statement; when
        // all connections are in use, up to 10 seconds more pass before it starts.
        await this._withGuardedTransaction(async (client) => {
            if (step) await this._requireOpenWorkflowStep(client, step);
            await client.query(
            `UPDATE ${s}.managed_tool_calls
                SET cancel_requested_at = now(),
                    updated_at = now()
              WHERE sandbox_id = $1
                AND lifetime_id = $2
                AND role = $3
                AND call_id = $4
                AND cancel_requested_at IS NULL
                AND (status = 'pending' OR job_tree_state <> 'exited')`,
            [key.sandboxId, key.lifetimeId, key.role, key.callId]);
        }, LEASE_WRITE_LIMIT_MS);
    }

    async getManagedToolCall(key: {
        sandboxId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        callId: string;
    }): Promise<Record<string, any> | null> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT * FROM ${s}.managed_tool_calls
              WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = $3 AND call_id = $4`,
            [key.sandboxId, key.lifetimeId, key.role, key.callId],
        );
        return rows.length > 0 ? rowToManagedToolCallRecord(rows[0]) : null;
    }

    async listOutstandingManagedToolCalls(filter: {
        sandboxId: string;
        lifetimeId: string;
        role?: ToolsSandboxMemberRole;
    }): Promise<Record<string, any>[]> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT * FROM ${s}.managed_tool_calls
              WHERE sandbox_id = $1 AND lifetime_id = $2
                AND ($3::text IS NULL OR role = $3)
                AND status = 'pending'
              ORDER BY created_at ASC`,
            [filter.sandboxId, filter.lifetimeId, filter.role ?? null],
        );
        return rows.map(rowToManagedToolCallRecord);
    }

    /** The newest calls that the attempts of these turns recorded, the oldest first. Calls of Workflow scripts have no turn. A `limit` of null: all. */
    async listManagedToolCallsOfTurns({ sandboxId, lifetimeId, turnIds, limit, toolName = null }: {
        sandboxId: string; lifetimeId: string; turnIds: readonly string[]; limit: number | null; toolName?: string | null;
    }): Promise<{ calls: Record<string, any>[]; total: number; restarted: boolean }> {
        const { rows } = await this.pool.query(
            `SELECT *, count(*) OVER () AS total,
                    EXISTS (SELECT 1 FROM "${this.sql.schema}".session_sandbox_bindings b
                             WHERE b.sandbox_id = $1 AND b.lifetime_id = $2 AND b.stopped_notice_pending) AS restarted
               FROM "${this.sql.schema}".managed_tool_calls
              WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = 'agent' AND turn_id = ANY($3::text[]) AND ($5::text IS NULL OR tool_name = $5)
              ORDER BY created_at DESC, call_id DESC LIMIT $4`, [sandboxId, lifetimeId, turnIds, limit, toolName]);
        return { calls: rows.reverse().map(rowToManagedToolCallRecord), total: Number(rows[0]?.total ?? 0), restarted: rows[0]?.restarted === true };
    }

    async hasActiveToolsSandboxMember(sandboxId: string): Promise<boolean> {
        const s = `"${this.sql.schema}"`;
        const { rows } = await this.pool.query(
            `SELECT 1 FROM ${s}.session_sandbox_bindings
              WHERE sandbox_id = $1 AND membership_state = 'active'
              LIMIT 1`,
            [sandboxId],
        );
        return rows.length > 0;
    }

    /** Thin adapter matching the CheckoutWriterLeaseStore seam. */
    asCheckoutWriterLeaseStore(): CmsCheckoutWriterLeaseStoreAdapter {
        const ALLOWED_PROOFS = new Set<ToolsSandboxCheckoutReleaseProof>([
            "call_exited",
            "job_tree_exited",
            "member_detached",
            "resource_released",
            "portal_write_finished",
        ]);
        return {
            reserve: async (req) => {
                try {
                    const leases = await this.reserveCheckoutWriterLeases({
                        checkoutRefs: req.checkoutRefs,
                        sandboxId: req.holder.sandboxId,
                        sessionId: req.holder.sessionId,
                        lifetimeId: req.holder.lifetimeId,
                        role: req.holder.role,
                        holderId: req.holder.holderId ?? `${req.holder.role}:${req.holder.sessionId}`,
                        callId: req.holder.callId,
                        allocationId: req.holder.allocationId ?? null,
                        startId: req.holder.startId ?? null,
                        leaseEpoch: req.holder.leaseEpoch ?? null,
                        allowSameMemberReuse: (req as any).allowSameMemberReuse === true,
                    });
                    return { ok: true, leases };
                } catch (err: any) {
                    if (isToolsSandboxError(err) && err.code === "WORKSPACE_BUSY") {
                        const conflicts = (err as { conflicts?: CheckoutWriterLeaseRow[] }).conflicts;
                        return {
                            ok: false,
                            code: "WORKSPACE_BUSY",
                            message: err.message,
                            conflicts: Array.isArray(conflicts) ? conflicts : [],
                        };
                    }
                    throw err;
                }
            },
            transition: async (req) => {
                const updated = await this.transitionCheckoutWriterLeaseState({
                    checkoutRefs: req.checkoutRefs,
                    sandboxId: req.holder.sandboxId,
                    sessionId: req.holder.sessionId,
                    lifetimeId: req.holder.lifetimeId,
                    role: req.holder.role,
                    holderId: req.holder.holderId ?? null,
                    callId: req.holder.callId,
                    allocationId: req.holder.allocationId ?? null,
                    startId: req.holder.startId ?? null,
                    leaseEpoch: req.holder.leaseEpoch ?? null,
                    leaseState: req.leaseState,
                });
                return { updated };
            },
            release: async (req) => {
                if (!ALLOWED_PROOFS.has(req.proof)) {
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: `Unsupported checkout writer lease release proof "${String(req.proof)}".`,
                    });
                }
                if (req.proof === "member_detached") {
                    if (!req.holder.sandboxId) return { released: 0 };
                    const bind = await this.getSessionSandboxBinding(req.holder.sessionId, req.holder.lifetimeId);
                    if (bind && bind.membershipState === "active") {
                        return { released: 0 };
                    }
                    const released = await this.releaseCheckoutWriterLeasesForMember(
                        req.holder.sandboxId,
                        req.holder.lifetimeId,
                        req.checkoutRefs,
                    );
                    return { released };
                }
                if (req.proof === "resource_released") {
                    if (!req.holder.sandboxId || !req.holder.allocationId) return { released: 0 };
                    const { rows } = await this.pool.query(
                        `SELECT status FROM "${this.sql.schema}".tools_sandbox_cleanup
                          WHERE sandbox_id = $1 AND allocation_id = $2 AND scope = 'resource'`,
                        [req.holder.sandboxId, req.holder.allocationId],
                    );
                    if (rows[0]?.status !== "completed") return { released: 0 };
                    const released = await this.releaseCheckoutWriterLeasesForAllocation(
                        req.holder.sandboxId,
                        req.holder.allocationId,
                        req.checkoutRefs,
                    );
                    return { released };
                }
                // Proof-to-state enforcement:
                // - call_exited / portal_write_finished: 'active' only
                // - job_tree_exited: 'active' | 'job_running'
                const allowedStates: ToolsSandboxCheckoutLeaseState[] | undefined =
                    (req.proof === "call_exited" || req.proof === "portal_write_finished")
                        ? ["active"]
                        : req.proof === "job_tree_exited"
                            ? ["active", "job_running"]
                            : undefined;
                const released = await this.releaseCheckoutWriterLeasesForCall({
                    checkoutRefs: req.checkoutRefs,
                    sandboxId: req.holder.sandboxId,
                    sessionId: req.holder.sessionId,
                    lifetimeId: req.holder.lifetimeId,
                    role: req.holder.role,
                    callId: req.holder.callId,
                    holderId: req.holder.holderId ?? null,
                    allocationId: req.holder.allocationId ?? null,
                    startId: req.holder.startId ?? null,
                    leaseEpoch: req.holder.leaseEpoch ?? null,
                    proof: req.proof,
                    allowedStates,
                });
                return { released };
            },
            list: async (checkoutRefs) => this.listCheckoutWriterLeases(
                checkoutRefs && checkoutRefs.length > 0 ? { checkoutRefs } : undefined,
            ),
        };
    }

    // ── Cleanup queue operations (ToolsSandboxCleanupStore) ──────────────────

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ClaimToolsSandboxCleanupBatch
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Claim
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Expire
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla RetryDue
    async claimToolsSandboxCleanupBatch(opts: {
        workerId: string;
        limit: number;
        leaseDurationMs: number;
        providerIds?: readonly string[];
        hasWorkspaceRelease?: boolean;
        /** The roots that this Worker has. It releases only folders of these. */
        workspaceRoots?: readonly string[];
        /** Only rows of this sandbox. */
        sandboxId?: string;
        now?: Date;
    }): Promise<ToolsSandboxCleanupItem[]> {
        if (typeof opts.workerId !== "string" || opts.workerId.trim().length === 0) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "claimToolsSandboxCleanupBatch workerId must be a non-empty string.",
            });
        }
        const ownerToken = opts.workerId.trim();
        const s = `"${this.sql.schema}"`;
        const limit = Math.max(1, Math.min(opts.limit, 100));
        const leaseMs = Math.max(50, Math.round(opts.leaseDurationMs));
        const providerFilter = opts.providerIds !== undefined ? [...opts.providerIds] : null;
        const allowWorkspace = opts.hasWorkspaceRelease !== false;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            // Use PostgreSQL clock NOW() by default (or explicit test clock when injected).
            // Claim only rows whose provider is locally registered (or unallocated session lease cleanups),
            // and claim workspace rows only when releaseSandbox and the root of the folder are locally available.
            const { rows } = await client.query(
                `WITH ref_time AS (
                    SELECT COALESCE($1::timestamptz, now()) AS ts
                ), due AS (
                    SELECT c.cleanup_id
                      FROM ${s}.tools_sandbox_cleanup c, ref_time rt
                     WHERE (
                         c.status = 'pending'
                         OR (c.status = 'in_progress' AND (c.lease_expires_at IS NULL OR c.lease_expires_at <= rt.ts))
                     )
                       AND c.next_attempt_at <= rt.ts
                       AND ($7::text IS NULL OR c.sandbox_id = $7)
                       AND (
                         (c.scope = 'workspace' AND $5::boolean AND NOT EXISTS (
                            SELECT 1 FROM ${s}.tools_sandboxes b
                             WHERE b.sandbox_id = c.sandbox_id
                               AND COALESCE(c.release_payload->>'keptBy', b.workspace_spec->>'_keptBy', b.workspace_spec->'_workspaceSpec'->>'root', b.workspace_spec->>'root') <> ALL($8::text[])))
                         OR (c.scope = 'session' AND c.allocation_id IS NULL)
                         OR (c.scope IN ('session', 'resource') AND ($6::text[] IS NULL OR c.provider_id = ANY($6::text[])))
                         -- Only a pass of the Cleanup run, never the direct release of one sandbox.
                         -- It gives the held folders of a Dedicated sandbox back, so it needs the roots of all of them.
                         OR (c.scope = 'sandbox' AND $7::text IS NULL AND ($6::text[] IS NULL OR c.provider_id = ANY($6::text[])) AND NOT EXISTS (
                            SELECT 1 FROM ${s}.tools_sandboxes b, jsonb_array_elements(COALESCE(b.workspace_spec->'_held', '[]')) held
                             WHERE b.sandbox_id = c.sandbox_id AND b.lifetime = 'dedicated' AND (NOT $5::boolean OR held->>'root' <> ALL($8::text[]))))
                       )
                     -- By time only: members whose release hangs come again and again, and must not keep a pod from its turn.
                     -- For one sandbox, somebody waits for its pod.
                     ORDER BY ($7::text IS NOT NULL AND c.scope = 'resource') DESC, c.next_attempt_at ASC, c.cleanup_id ASC
                     LIMIT $2
                     FOR UPDATE OF c SKIP LOCKED
                )
                UPDATE ${s}.tools_sandbox_cleanup c
                   SET status = 'in_progress',
                       attempts = c.attempts + 1,
                       lease_owner = $3,
                       lease_expires_at = rt.ts + ($4 * interval '1 millisecond'),
                       updated_at = rt.ts
                  FROM due, ref_time rt
                 WHERE c.cleanup_id = due.cleanup_id
                RETURNING c.*, EXISTS (
                    SELECT 1 FROM ${s}.tools_sandbox_cleanup pod
                     WHERE pod.sandbox_id = c.sandbox_id AND pod.scope = 'resource' AND pod.allocation_id = c.allocation_id AND pod.status = 'completed'
                ) AS pod_gone, COALESCE(c.release_payload->>'keptBy', (SELECT b.workspace_spec->>'_keptBy' FROM ${s}.tools_sandboxes b WHERE b.sandbox_id = c.sandbox_id)) AS kept_by`,
                [opts.now ?? null, limit, ownerToken, leaseMs, allowWorkspace, providerFilter, opts.sandboxId ?? null, opts.workspaceRoots ?? null],
            );
            await commitEarly();
            return rows.map(rowToToolsSandboxCleanupItem);
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Renew
    async renewToolsSandboxCleanupLease(
        cleanupId: number,
        workerId: string,
        leaseDurationMs: number,
        now?: Date,
    ): Promise<boolean> {
        const leaseMs = Math.max(50, Math.round(leaseDurationMs));
        const { rowCount } = await this.pool.query(
            `UPDATE "${this.sql.schema}".tools_sandbox_cleanup
                SET lease_expires_at = COALESCE($4::timestamptz, now()) + ($3 * interval '1 millisecond'),
                    updated_at = COALESCE($4::timestamptz, now())
              WHERE cleanup_id = $1
                AND status = 'in_progress'
                AND lease_owner = $2`,
            [cleanupId, workerId, leaseMs, now ?? null],
        );
        return Number(rowCount ?? 0) === 1;
    }

    async hasPendingToolsSandboxCleanupForSandbox(
        sandboxId: string,
        scopes: readonly ToolsSandboxCleanupScope[],
    ): Promise<boolean> {
        const { rows } = await this.pool.query(
            `SELECT 1 FROM "${this.sql.schema}".tools_sandbox_cleanup
              WHERE sandbox_id = $1
                AND scope = ANY($2::text[])
                AND status <> 'completed'
              LIMIT 1`,
            [sandboxId, [...scopes]],
        );
        return rows.length > 0;
    }

    /** True while the portal or a Worker still writes a file for this member. A member that left begins no new one. */
    async toolsSandboxMemberStillSaves(sandboxId: string, lifetimeId: string | null): Promise<boolean> {
        return Boolean(await this._livingOutsideWriter(this.pool, sandboxId, lifetimeId));
    }

    private async _livingOutsideWriter(client: Pick<import("pg").PoolClient, "query">, sandboxId: string, lifetimeId: string | null): Promise<string | undefined> {
        const s = `"${this.sql.schema}"`;
        const { rows: [writer] } = await client.query(
            `SELECT l.call_id FROM ${s}.checkout_writer_leases l WHERE l.sandbox_id = $1 AND ($2::text IS NULL OR l.lifetime_id = $2) AND ${outsideWriterLives("l", s)} LIMIT 1`,
            [sandboxId, lifetimeId],
        );
        return writer?.call_id;
    }

    /**
     * The end of a member in its pod says nothing about a save of it that the portal or a Worker still writes. Its locks are held
     * first, so the look at their age sees a renewal that was not committed yet, and no other one comes before they are deleted.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla Leave
    private async _refuseWhileOutsideWriterLives(client: import("pg").PoolClient, sandboxId: string, lifetimeId: string | null): Promise<void> {
        await client.query(
            `SELECT 1 FROM "${this.sql.schema}".checkout_writer_leases WHERE sandbox_id = $1 AND ($2::text IS NULL OR lifetime_id = $2) ORDER BY checkout_ref COLLATE "C" FOR UPDATE`,
            [sandboxId, lifetimeId],
        );
        const callId = await this._livingOutsideWriter(client, sandboxId, lifetimeId);
        if (callId) {
            throw new ToolsSandboxError({ code: "WORKSPACE_BUSY", retryable: true,
                message: `The save "${callId}" of the member that leaves is still being written outside the sandbox.` });
        }
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CompleteToolsSandboxCleanupItem
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Left
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Settle
    async completeToolsSandboxCleanupItem(
        cleanupId: number,
        workerId: string,
        now?: Date,
        opts?: { readonly filesPreserved?: boolean },
    ): Promise<boolean> {
        const s = `"${this.sql.schema}"`;
        return this._withGuardedTransaction(async (client, commitEarly) => {
            const { rows: [tsRow] } = await client.query(
                `SELECT COALESCE($1::timestamptz, now()) AS ts`,
                [now ?? null],
            );
            const effNow: Date = new Date(tsRow.ts);
            const { rows: probe } = await client.query(
                `SELECT sandbox_id FROM ${s}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [cleanupId],
            );
            if (probe.length === 0) {
                await commitEarly();
                return false;
            }
            // Lock order here: tools_sandboxes -> tools_sandbox_cleanup -> session_sandbox_bindings -> managed_tool_calls -> checkout_writer_leases.
            // Others take the queue row last. That is safe, because nobody waits for a sandbox while he holds a queue row.
            const { rows: sbRows } = await client.query(
                `SELECT * FROM ${s}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [probe[0].sandbox_id],
            );
            const { rows: cRows } = await client.query(
                `SELECT * FROM ${s}.tools_sandbox_cleanup WHERE cleanup_id = $1 FOR UPDATE`,
                [cleanupId],
            );
            if (cRows.length === 0 || cRows[0].status === "completed") {
                await commitEarly();
                return false;
            }
            const item = cRows[0];
            // Require status === 'in_progress' AND exact lease_owner === workerId.
            // If late retention re-armed this row to 'pending' (lease_owner = NULL) while release
            // was in flight, completion MUST return false so the re-armed hold is not leaked!
            if (item.status !== "in_progress" || item.lease_owner !== workerId) {
                await commitEarly();
                return false;
            }
            const sb = sbRows[0] ?? null;

            if (item.scope === "session") {
                await client.query(
                    `UPDATE ${s}.session_sandbox_bindings
                        SET membership_state = CASE
                                WHEN revocation_reason = 'detached' THEN 'detached'
                                ELSE 'revoked'
                            END,
                            updated_at = $3
                      WHERE session_id = $1 AND lifetime_id = $2
                        AND membership_state = 'detaching'`,
                    [item.session_id, item.lifetime_id, effNow],
                );
                await this._endCallsOfReleased(client, "sandbox_id = $1 AND lifetime_id = $2", [item.sandbox_id, item.lifetime_id]);
                await this._refuseWhileOutsideWriterLives(client, item.sandbox_id, item.lifetime_id);
                await client.query(
                    `DELETE FROM ${s}.checkout_writer_leases
                      WHERE sandbox_id = $1 AND lifetime_id = $2`,
                    [item.sandbox_id, item.lifetime_id],
                );
                // If an unallocated dedicated sandbox went through session cleanup solely
                // to release checkout writer leases, finalize sandbox deletion now.
                if (sb && sb.lifetime === "dedicated" && sb.allocation_id === null && sb.compute_state === "deleting") {
                    await client.query(
                        `UPDATE ${s}.tools_sandboxes
                            SET compute_state = 'deleted',
                                deleted_at = COALESCE(deleted_at, $2),
                                version = version + 1,
                                updated_at = $2
                          WHERE sandbox_id = $1`,
                        [sb.sandbox_id, effNow],
                    );
                }
                // If a retired shared sandbox had its resource release already completed
                // and this was its last pending session cleanup, mark it deleted now.
                if (sb && sb.lifetime === "shared" && sb.retired_at !== null && sb.compute_state === "deleting") {
                    const { rows: [remaining] } = await client.query(
                        `SELECT COUNT(*)::int AS cnt FROM ${s}.tools_sandbox_cleanup
                          WHERE sandbox_id = $1 AND cleanup_id <> $2
                            AND scope IN ('session', 'resource') AND status <> 'completed'`,
                        [sb.sandbox_id, cleanupId],
                    );
                    if (Number(remaining?.cnt ?? 0) === 0) {
                        await client.query(
                            `UPDATE ${s}.tools_sandboxes
                                SET compute_state = 'deleted',
                                    deleted_at = COALESCE(deleted_at, $2),
                                    version = version + 1,
                                    updated_at = $2
                              WHERE sandbox_id = $1`,
                            [sb.sandbox_id, effNow],
                        );
                    }
                }
            } else if (item.scope === "resource") {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Confirm
                const isDeleting = Boolean(sb && (sb.compute_state === "deleting" || sb.compute_state === "deleted"));
                await this._endCallsOfReleased(client, "sandbox_id = $1 AND ($3::boolean OR original_allocation_id = $2)",
                    [item.sandbox_id, item.allocation_id, isDeleting && sb?.lifetime === "dedicated"]);
                if (isDeleting && sb?.lifetime === "dedicated") {
                    // The sandbox is over with its pod, so this is the end of its member too.
                    await this._refuseWhileOutsideWriterLives(client, item.sandbox_id, null);
                    await client.query(`DELETE FROM ${s}.checkout_writer_leases WHERE sandbox_id = $1`, [item.sandbox_id]);
                } else if (sb && sb.lifetime === "dedicated" && sb.compute_state !== "stopping") {
                    await client.query(
                        `DELETE FROM ${s}.checkout_writer_leases l
                          WHERE sandbox_id = $1 AND NOT ${outsideWriterLives("l", s)}
                            AND (allocation_id = $2 OR ($3::text IS NOT NULL AND lifetime_id = $3))`,
                        [item.sandbox_id, item.allocation_id, item.lifetime_id ?? null],
                    );
                } else {
                    await client.query(
                        `DELETE FROM ${s}.checkout_writer_leases l
                          WHERE sandbox_id = $1 AND allocation_id = $2 AND NOT ${outsideWriterLives("l", s)}`,
                        [item.sandbox_id, item.allocation_id],
                    );
                }
                // The pod is gone, and so are its members that leave: their turn comes now, and nobody has to confirm them.
                await client.query(
                    `UPDATE ${s}.tools_sandbox_cleanup SET next_attempt_at = LEAST(next_attempt_at, $3)
                      WHERE sandbox_id = $1 AND scope = 'session' AND allocation_id = $2 AND status = 'pending'`,
                    [item.sandbox_id, item.allocation_id, effNow],
                );
                if (sb && sb.compute_state === "stopping" && sb.allocation_id === item.allocation_id) {
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CompleteToolsSandboxComputeStop
                    await client.query(
                        `UPDATE ${s}.tools_sandboxes
                            SET compute_state = 'stopped',
                                allocation_id = NULL,
                                last_stopped_at = $2,
                                version = version + 1,
                                updated_at = $2
                          WHERE sandbox_id = $1`,
                        [sb.sandbox_id, effNow],
                    );
                } else if (sb && sb.lifetime === "dedicated") {
                    await client.query(
                        `UPDATE ${s}.session_sandbox_bindings
                            SET membership_state = 'revoked',
                                updated_at = $2
                          WHERE sandbox_id = $1 AND membership_state = 'detaching'`,
                        [sb.sandbox_id, effNow],
                    );
                    if (sb.compute_state === "deleting") {
                        await client.query(
                            `UPDATE ${s}.tools_sandboxes
                                SET compute_state = 'deleted',
                                    deleted_at = COALESCE(deleted_at, $2),
                                    version = version + 1,
                                    updated_at = $2
                              WHERE sandbox_id = $1`,
                            [sb.sandbox_id, effNow],
                        );
                    }
                } else if (sb && sb.lifetime === "shared" && sb.compute_state === "deleting") {
                    // Preserve files on admin retirement (retired_at IS NOT NULL).
                    if (sb.retired_at === null && sb.workspace_ref !== null) {
                        await client.query(
                            `INSERT INTO ${s}.tools_sandbox_cleanup
                                (scope, sandbox_id, workspace_ref, release_payload)
                             VALUES ('workspace', $1, $2, $3::jsonb)
                             ON CONFLICT (sandbox_id) WHERE scope = 'workspace' DO UPDATE SET ${QUEUE_WORKSPACE_RELEASE_AGAIN}
                                WHERE tools_sandbox_cleanup.workspace_ref IS DISTINCT FROM EXCLUDED.workspace_ref`,
                            [
                                sb.sandbox_id,
                                sb.workspace_ref,
                                JSON.stringify({
                                    sandboxId: sb.sandbox_id,
                                    ownerId: sb.owner_id,
                                    owner: sb.owner_provider && sb.owner_subject
                                        ? { provider: sb.owner_provider, subject: sb.owner_subject }
                                        : undefined,
                                    lifetime: sb.lifetime as ToolsSandboxMode,
                                    workspaceRef: sb.workspace_ref,
                                }),
                            ],
                        );
                    } else {
                        const { rows: [remainingSess] } = await client.query(
                            `SELECT COUNT(*)::int AS cnt FROM ${s}.tools_sandbox_cleanup
                              WHERE sandbox_id = $1 AND cleanup_id <> $2
                                AND scope = 'session' AND status <> 'completed'`,
                            [sb.sandbox_id, cleanupId],
                        );
                        if (Number(remainingSess?.cnt ?? 0) === 0) {
                            await client.query(
                                `UPDATE ${s}.tools_sandboxes
                                    SET compute_state = 'deleted',
                                        deleted_at = COALESCE(deleted_at, $2),
                                        version = version + 1,
                                        updated_at = $2
                                  WHERE sandbox_id = $1`,
                                [sb.sandbox_id, effNow],
                            );
                        }
                    }
                }
            } else if (item.scope === "workspace") {
                const filesPreserved = opts?.filesPreserved === true;
                // Record files_preserved only on the deleting -> deleted transition.
                if (sb && sb.compute_state === "deleting") {
                    await client.query(
                        `UPDATE ${s}.tools_sandboxes
                            SET compute_state = 'deleted',
                                deleted_at = COALESCE(deleted_at, $2),
                                files_preserved = files_preserved OR $3::boolean,
                                version = version + 1,
                                updated_at = $2
                          WHERE sandbox_id = $1`,
                        [sb.sandbox_id, effNow, filesPreserved],
                    );
                }
            }

            const markCleanupPreserved = item.scope === "workspace" && opts?.filesPreserved === true;
            await client.query(
                `UPDATE ${s}.tools_sandbox_cleanup
                    SET status = 'completed',
                        completed_at = $2,
                        lease_owner = NULL,
                        lease_expires_at = NULL,
                        last_error_code = NULL,
                        last_error_message = NULL,
                        release_payload = CASE
                            WHEN $3::boolean THEN COALESCE(release_payload, '{}'::jsonb) || '{"filesPreserved":true}'::jsonb
                            ELSE release_payload
                        END,
                        updated_at = $2
                  WHERE cleanup_id = $1`,
                [cleanupId, effNow, markCleanupPreserved],
            );

            await commitEarly();
            return true;
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla FailToolsSandboxCleanupItem
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Settle
    async failToolsSandboxCleanupItem(
        cleanupId: number,
        workerId: string,
        failure: ToolsSandboxCleanupFailureInfo,
    ): Promise<boolean> {
        const delayMs = Math.max(1, Math.round(failure.retryDelayMs ?? 250));
        const isDeferral = Boolean(failure.isDeferral);
        const { rowCount } = await this.pool.query(
            `UPDATE "${this.sql.schema}".tools_sandbox_cleanup
                SET status = 'pending',
                    attempts = CASE WHEN $7::boolean THEN GREATEST(0, attempts - 1) ELSE attempts END,
                    next_attempt_at = COALESCE($3::timestamptz, now() + ($4 * interval '1 millisecond')),
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    last_error_code = $5,
                    last_error_message = $6,
                    updated_at = now()
              WHERE cleanup_id = $1
                AND status = 'in_progress'
                AND lease_owner = $2`,
            [cleanupId, workerId, failure.nextAttemptAt ?? null, delayMs, failure.errorCode, failure.errorMessage, isDeferral],
        );
        return Number(rowCount ?? 0) === 1;
    }

    async listToolsSandboxCleanupItems(filter?: {
        sandboxId?: string;
        status?: ToolsSandboxCleanupStatus;
        minAttempts?: number;
    }): Promise<ToolsSandboxCleanupItem[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM "${this.sql.schema}".tools_sandbox_cleanup
              WHERE ($1::text IS NULL OR sandbox_id = $1)
                AND ($2::text IS NULL OR status = $2)
                AND ($3::int IS NULL OR attempts >= $3)
              ORDER BY cleanup_id ASC`,
            [filter?.sandboxId ?? null, filter?.status ?? null, filter?.minAttempts ?? null],
        );
        return rows.map(rowToToolsSandboxCleanupItem);
    }

    async getToolsSandboxCleanupSummary(failingThreshold = 10): Promise<ToolsSandboxCleanupSummary> {
        const { rows: [r] } = await this.pool.query(
            `SELECT
                COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
                COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                COUNT(*) FILTER (WHERE status <> 'completed' AND attempts >= $1)::int AS failing
               FROM "${this.sql.schema}".tools_sandbox_cleanup`,
            [failingThreshold],
        );
        return {
            pending: Number(r?.pending ?? 0),
            inProgress: Number(r?.in_progress ?? 0),
            completed: Number(r?.completed ?? 0),
            failing: Number(r?.failing ?? 0),
        };
    }

    // ── System Workflow control row & sanitized cleanup health (migration 0119) ──

    async readSystemWorkflowControl(
        ref: string,
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow | null> {
        return readSystemWorkflowControl(txClient ?? this.pool, this.sql.schema, ref);
    }

    async createSystemWorkflowControl(
        input: { ref: string; minVersion: string; minVersionSha256: string },
        txClient?: import("pg").PoolClient,
    ): Promise<{ row: SystemWorkflowControlRow; created: boolean }> {
        return createSystemWorkflowControl(txClient ?? this.pool, this.sql.schema, input);
    }

    async lockSystemWorkflowControl(
        client: import("pg").PoolClient,
        ref: string,
        seed?: SystemWorkflowControlSeed,
    ): Promise<SystemWorkflowControlRow | null> {
        return lockSystemWorkflowControl(client, this.sql.schema, ref, seed);
    }

    async withSystemWorkflowControlLock<T>(
        ref: string,
        seed: SystemWorkflowControlSeed | undefined,
        fn: (client: import("pg").PoolClient, row: SystemWorkflowControlRow | null) => Promise<T>,
    ): Promise<T> {
        return this._withGuardedTransaction(async (client) => {
            const row = await lockSystemWorkflowControl(client, this.sql.schema, ref, seed);
            return fn(client, row);
        });
    }

    async raiseSystemWorkflowFloor(
        input: { ref: string; version: string; sha256: string; fence?: SystemWorkflowPassFence },
        txClient?: import("pg").PoolClient,
    ): Promise<RaiseSystemWorkflowFloorResult> {
        if (txClient) {
            return raiseSystemWorkflowFloorInTx(txClient, this.sql.schema, input);
        }
        return this._withGuardedTransaction((client) =>
            raiseSystemWorkflowFloorInTx(client, this.sql.schema, input),
        );
    }

    async writeSystemWorkflowHold(
        input: {
            ref: string;
            kind: SystemWorkflowHoldKind;
            runId: string;
            lifetimeId: string;
            at?: Date;
            seed?: SystemWorkflowControlSeed;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow> {
        if (txClient) {
            return writeSystemWorkflowHoldInTx(txClient, this.sql.schema, input);
        }
        return this._withGuardedTransaction((client) =>
            writeSystemWorkflowHoldInTx(client, this.sql.schema, input),
        );
    }

    async writeSystemWorkflowLastPass(
        input: {
            ref: string;
            summary: ToolsSandboxCleanupPassSummary;
            incrementPassCount?: boolean;
            incrementProviderlessCount?: boolean;
            fence?: SystemWorkflowPassFence;
            seed?: SystemWorkflowControlSeed;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow> {
        if (input.fence) {
            const res = txClient
                ? await writeSystemWorkflowLastPassFencedInTx(txClient, this.sql.schema, {
                    ...input,
                    fence: input.fence,
                })
                : await this._withGuardedTransaction((client) =>
                    writeSystemWorkflowLastPassFencedInTx(client, this.sql.schema, {
                        ...input,
                        fence: input.fence!,
                    }),
                );
            if (!res.row) {
                throw new Error(`SYSTEM_WORKFLOW_CONTROL_NOT_FOUND: control row "${input.ref}" does not exist`);
            }
            return res.row;
        }
        return writeSystemWorkflowLastPass(txClient ?? this.pool, this.sql.schema, input);
    }

    async writeSystemWorkflowLastPassFenced(
        input: {
            ref: string;
            summary: ToolsSandboxCleanupPassSummary;
            incrementPassCount?: boolean;
            incrementProviderlessCount?: boolean;
            fence: SystemWorkflowPassFence;
            seed?: SystemWorkflowControlSeed;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<WriteSystemWorkflowLastPassFencedResult> {
        if (txClient) {
            return writeSystemWorkflowLastPassFencedInTx(txClient, this.sql.schema, input);
        }
        return this._withGuardedTransaction((client) =>
            writeSystemWorkflowLastPassFencedInTx(client, this.sql.schema, input),
        );
    }

    async bumpSystemWorkflowPassCounters(
        input: {
            ref: string;
            passDelta?: number;
            providerlessDelta?: number;
            fence?: SystemWorkflowPassFence;
        },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow> {
        if (input.fence) {
            const res = txClient
                ? await bumpSystemWorkflowPassCountersFencedInTx(txClient, this.sql.schema, {
                    ...input,
                    fence: input.fence,
                })
                : await this._withGuardedTransaction((client) =>
                    bumpSystemWorkflowPassCountersFencedInTx(client, this.sql.schema, {
                        ...input,
                        fence: input.fence!,
                    }),
                );
            if (!res.row) {
                throw new Error(`SYSTEM_WORKFLOW_CONTROL_NOT_FOUND: control row "${input.ref}" does not exist`);
            }
            return res.row;
        }
        return bumpSystemWorkflowPassCounters(txClient ?? this.pool, this.sql.schema, input);
    }

    async resetSystemWorkflowPassCounters(
        input: { ref: string; clearStaleHoldForLifetimeId?: string; incrementRunGeneration?: boolean },
        txClient?: import("pg").PoolClient,
    ): Promise<SystemWorkflowControlRow> {
        if (txClient) {
            return resetSystemWorkflowPassCountersInTx(txClient, this.sql.schema, input);
        }
        return this._withGuardedTransaction((client) =>
            resetSystemWorkflowPassCountersInTx(client, this.sql.schema, input),
        );
    }

    async readToolsSandboxCleanupHealth(opts?: {
        failingThreshold?: number;
        openOverSeconds?: number;
        topErrorCodesLimit?: number;
        now?: Date;
    }): Promise<ToolsSandboxCleanupHealth> {
        return readToolsSandboxCleanupHealth(this.pool, this.sql.schema, opts);
    }

    async close(): Promise<void> {
        // The flag first, then the snapshot: a lock pool still being made sees the flag and makes none.
        this.closing = true;
        const pendingLockPool = this.noticeLockPool;
        this.noticeLockPool = null;
        if (pendingLockPool) {
            const lockPool = await pendingLockPool.catch(() => null);
            if (lockPool && lockPool !== this.pool) await lockPool.end();
        }
        if (this.pool) {
            await this.pool.end();
            this.pool = null;
        }
    }
}

// ─── Helpers ─────────────────────────────────────────────────────

/** A JSON array of strings from a procedure answer. */
function toStringList(raw: unknown): string[] {
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

/** Map the JSON controls of the turn-control procedures. */
function toTurnControls(raw: unknown): TurnControl[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((c: any) => ({
        seq: Number(c.seq),
        kind: c.kind === "stop" ? "stop" : "steer",
        text: String(c.text ?? ""),
        createdAt: typeof c.createdAt === "string" ? c.createdAt : new Date(c.createdAt).toISOString(),
    }));
}

/** Map a PG row (snake_case) to SessionRow (camelCase). */
/**
 * Validate an identity-session create request (migration 0127) and return the identity it binds.
 * Identity sessions are authenticated, non-system ROOTS created only while the feature gate is on.
 */
/**
 * A parentless create of an owner-bound root needs the create boundary's admission for exactly this session and
 * identity, or an explicit trusted bootstrap: the catalog never makes an owner-bound root that no bind check admitted.
 * The implicit deployment ({ default } only) has no owner-bound identity; a parentless ambient root binds to no
 * credential and needs none.
 */
function assertAdmittedRoot(sessionId: string,
    opts: { parentSessionId?: string; identityMode?: SessionIdentityMode; identityAdmission?: unknown; trustedBootstrap?: boolean },
    identityName: string | null): void {
    if (opts.parentSessionId) return;
    const registry = identityRegistry();
    if (registry.implicit) return;
    const ownerBound = opts.identityMode === "user" || (identityName !== null && registry.get(identityName)?.ownerBound === true);
    if (!ownerBound || opts.trustedBootstrap === true) return;
    if (!isAdmittedIdentityRoot(opts.identityAdmission, sessionId, identityName)) {
        throw new IdentitySessionError(
            `Create refused: session ${sessionId} would be an owner-bound root that no create boundary admitted; it was not created.`,
            IDENTITY_SESSION_DENIED, 403);
    }
}

function assertIdentityRootRequest(
    sessionId: string,
    opts: { parentSessionId?: string; isSystem?: boolean; owner?: SessionOwnerInfo | null },
    catalog?: unknown,
): { provider: string; subject: string } {
    // Also refused when the platform uses managed identity (Entra) database auth,
    // by env or by this catalog's own settings.
    const disabled = identitySessionsDisabledReason(process.env, { catalog });
    if (disabled) {
        throw new IdentitySessionError(
            `Create refused: ${disabled}; session ${sessionId} was not created.`,
            IDENTITY_SESSIONS_DISABLED, 403);
    }
    if (opts.parentSessionId) {
        throw new IdentitySessionError(
            `Create refused: an identity session must be a root session; children inherit their parent's identity.`,
            IDENTITY_SESSION_DENIED, 400);
    }
    if (opts.isSystem) {
        throw new IdentitySessionError("Create refused: a system session cannot be an identity session.", IDENTITY_SESSION_DENIED, 400);
    }
    const provider = String(opts.owner?.provider ?? "").trim();
    const subject = String(opts.owner?.subject ?? "").trim();
    if (!provider || !subject || /\x1f/.test(provider + subject)) {
        throw new IdentitySessionError("Create refused: an identity session requires an authenticated owner.", IDENTITY_SESSION_DENIED, 400);
    }
    return { provider, subject };
}

/**
 * Each registered identity name by its current registered visibility: open (neither private nor owner-bound) or
 * private. A stored name that is not registered is in neither list.
 */
function identityListingVisibility(): { open: string[]; private: string[] } {
    const registry = identityRegistry();
    const open: string[] = [];
    const privateNames: string[] = [];
    // Registered names only: a legacy sentinel is in neither list (hidden, fail closed).
    for (const name of registry.ids()) {
        const entry = registry.get(name);
        if (!entry) continue;
        (!entry.ownerBound && entry.sharing !== "private" ? open : privateNames).push(name);
    }
    return { open, private: privateNames };
}

/**
 * BC14: a root (rootSessionId set) is stored only with its exact registered name and the matching built-in pin, as one
 * bindingOf lookup in the sealed registry accepts them. A missing, unregistered, custom, legacy or mismatched pair is
 * refused (IDENTITY_BINDING_REQUIRED, 409) before any connection, write or enqueue. A child (null) passes a pair only to
 * have the triggers compare it; a malformed pin is refused for both.
 */
function requireStoredBinding(rootSessionId: string | null, name: string | null, pin: string | null, rawPin: unknown): void {
    if (rawPin !== undefined && rawPin !== null && (typeof rawPin !== "string" || !IDENTITY_BINDING_KEY_PATTERN.test(rawPin))) {
        throw identityBindError(IDENTITY_BINDING_REQUIRED);
    }
    if (rootSessionId === null) return;
    if (!name || !pin || !identityRegistry().bindingOf(name, pin)) throw identityBindError(IDENTITY_BINDING_REQUIRED);
}

function rowToSessionIdentity(row: any): SessionIdentity | null {
    return sessionIdentityFromRow(row);
}

function rowToSessionRow(row: any): SessionRow {
    const owner = row.owner_provider && row.owner_subject
        ? {
            provider: row.owner_provider,
            subject: row.owner_subject,
            email: row.owner_email ?? null,
            displayName: row.owner_display_name ?? null,
        }
        : null;
    // Fail closed whenever a session read joins session_sandbox_bindings
    // and finds a missing binding or a managed binding with a missing sandbox row.
    let toolsSandbox: SessionRow["toolsSandbox"] | undefined;
    if (Object.prototype.hasOwnProperty.call(row, "tsbx_kind")) {
        if (!row.tsbx_kind) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${row.session_id}" is missing its durable sandbox binding.`,
            });
        }
        if (row.tsbx_kind === "null") {
            toolsSandbox = {
                selection: { kind: "null" as const },
                kind: "null",
                sandboxId: null,
                sandboxName: null,
                profileId: null,
                profileRevision: null,
                computeState: null,
                membershipState: (row.tsbx_membership_state ?? "active") as ToolsSandboxMembershipState,
            };
        } else if (row.tsbx_kind === "dedicated") {
            if (!row.tsbx_sandbox_id || !row.tsbx_profile_id || !row.tsbx_profile_revision) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${row.session_id}" dedicated sandbox binding is missing its sandbox record.`,
                });
            }
            toolsSandbox = {
                selection: { kind: "dedicated" as const, profileId: String(row.tsbx_profile_id) },
                kind: "dedicated",
                sandboxId: String(row.tsbx_sandbox_id),
                sandboxName: row.tsbx_sandbox_name ?? null,
                profileId: String(row.tsbx_profile_id),
                profileRevision: String(row.tsbx_profile_revision),
                computeState: (row.tsbx_compute_state ?? null) as ToolsSandboxComputeState | null,
                ...(row.tsbx_over_at ? { isOver: true as const } : {}),
                membershipState: (row.tsbx_membership_state ?? "active") as ToolsSandboxMembershipState,
            };
        } else if (row.tsbx_kind === "shared") {
            if (!row.tsbx_sandbox_id || !row.tsbx_profile_id) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${row.session_id}" shared sandbox binding is missing its sandbox record.`,
                });
            }
            toolsSandbox = {
                selection: { kind: "shared" as const, sandboxId: String(row.tsbx_sandbox_id) },
                kind: "shared",
                sandboxId: String(row.tsbx_sandbox_id),
                sandboxName: row.tsbx_sandbox_name ?? null,
                profileId: String(row.tsbx_profile_id),
                profileRevision: row.tsbx_profile_revision ?? null,
                computeState: (row.tsbx_compute_state ?? null) as ToolsSandboxComputeState | null,
                membershipState: (row.tsbx_membership_state ?? "active") as ToolsSandboxMembershipState,
            };
        } else {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${row.session_id}" has unrecognized sandbox binding kind "${String(row.tsbx_kind)}".`,
            });
        }
    }
    const session: SessionRow = {
        sessionId: row.session_id,
        lifetimeId: row.lifetime_id ?? null,
        toolsSandboxKind: ((row.tsbx_kind ?? row.tools_sandbox_kind) as ToolsSandboxSelection["kind"] | null | undefined) ?? null,
        sessionKind: row.session_kind === "workflow" ? "workflow" : "agent",
        orchestrationId: row.orchestration_id ?? null,
        title: row.title ?? null,
        titleLocked: row.title_locked ?? false,
        state: row.state,
        transcriptEpoch: Number(row.transcript_epoch ?? 0),
        lastRegeneratedAt: row.last_regenerated_at
            ? new Date(row.last_regenerated_at).getTime()
            : null,
        model: row.model ?? null,
        reasoningEffort: row.reasoning_effort ?? null,
        contextTier: row.context_tier ?? null,
        modelResolutionSource: row.model_resolution_source ?? null,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
        lastActiveAt: row.last_active_at ? new Date(row.last_active_at) : null,
        deletedAt: row.deleted_at ? new Date(row.deleted_at) : null,
        currentIteration: row.current_iteration ?? 0,
        lastError: row.last_error ?? null,
        waitReason: row.wait_reason ?? null,
        activeTurnIndex: row.active_turn_index ?? null,
        turnHigh: row.turn_high ?? null,
        parentSessionId: row.parent_session_id ?? null,
        isSystem: row.is_system ?? false,
        serviceKind: row.service_kind ?? null,
        serviceOf: row.service_of ?? null,
        workflowRef: row.workflow_ref ?? null,
        ...(Object.prototype.hasOwnProperty.call(row, "system_ref") ? { systemRef: row.system_ref ?? null } : {}),
        agentId: row.agent_id ?? null,
        splash: row.splash ?? null,
        splashMobile: row.splash_mobile ?? null,
        groupId: row.group_id ?? null,
        shortSummary: row.short_summary ?? null,
        summaryState: row.summary_state ?? null,
        summaryUpdatedAt: row.summary_updated_at ? new Date(row.summary_updated_at) : null,
        owner,
        visibility: row.visibility ?? "private",
        rootSessionId: row.root_session_id ?? row.session_id ?? null,
        ...(toolsSandbox ? { toolsSandbox } : {}),
    };
    if (Object.hasOwn(row, "identity_binding")) {
        // From the bound identity (name and pin), never the stored mode: owner-bound or unresolved is "user" (fail closed).
        session.identityMode = compatIdentityMode(row.identity ?? null, row.identity_binding ?? null);
        if (Object.hasOwn(row, "identity_binding")) session.identityBinding = typeof row.identity_binding === "string" ? row.identity_binding : null;
        session.identity = session.identityMode === "user" && row.identity_provider && row.identity_subject
            ? { provider: row.identity_provider, subject: row.identity_subject }
            : null;
    }
    if (Object.hasOwn(row, "identity")) session.identityId = typeof row.identity === "string" && row.identity ? row.identity : null;
    if (Object.hasOwn(row, "_identity_root_agrees")) session.identityRootAgrees = row._identity_root_agrees === true;
    return session;
}

function rowToSessionGroupRow(row: any): SessionGroupRow {
    const owner = row.owner_provider && row.owner_subject
        ? {
            provider: row.owner_provider,
            subject: row.owner_subject,
            email: row.owner_email ?? null,
            displayName: row.owner_display_name ?? null,
        }
        : row.owner ?? null;
    return {
        groupId: row.group_id,
        title: row.title,
        description: row.description ?? null,
        owner,
        metadata: row.metadata ?? {},
        memberCount: Number(row.member_count) || 0,
        runningCount: Number(row.running_count) || 0,
        waitingCount: Number(row.waiting_count) || 0,
        completedCount: Number(row.completed_count) || 0,
        failedCount: Number(row.failed_count) || 0,
        cancelledCount: Number(row.cancelled_count) || 0,
        latestActivityAt: row.latest_activity_at ? new Date(row.latest_activity_at) : null,
        latestSummaryUpdatedAt: row.latest_summary_updated_at ? new Date(row.latest_summary_updated_at) : null,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
    };
}

function rowToChildOutcomeRow(row: any): ChildOutcomeRow {
    return {
        childSessionId: row.child_session_id,
        outcomeType: row.outcome_type === "workflow" ? "workflow" : row.outcome_type === "agent" ? "agent" : null,
        parentSessionId: row.parent_session_id,
        contractJson: row.contract_json ?? null,
        resultJson: row.result_json ?? null,
        verdict: row.verdict ?? null,
        summary: row.summary ?? null,
        completedAt: row.completed_at ? new Date(row.completed_at) : null,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
    };
}

/** Map a PG row to SessionEvent. */
/** Non-empty array of non-empty type strings, or null (no filter). */
function normalizeEventTypes(eventTypes: string[] | undefined): string[] | null {
    if (!Array.isArray(eventTypes)) return null;
    const types = eventTypes.filter((t) => typeof t === "string" && t.length > 0);
    return types.length > 0 ? types : null;
}

/** Postgres 42883: called a proc overload the DB doesn't have (pre-0025). */
function isUndefinedFunctionError(err: unknown): boolean {
    return (err as { code?: string } | null)?.code === "42883";
}

function rowToSessionEvent(row: any): SessionEvent {
    return {
        seq: Number(row.seq),
        sessionId: row.session_id,
        eventType: row.event_type,
        data: workflowEventActorView(row.event_type, row.data),
        createdAt: new Date(row.created_at),
        workerNodeId: row.worker_node_id ?? undefined,
    };
}

/** Map a PG row to TopEventEmitterRow. */
function rowToTopEventEmitterRow(row: any): TopEventEmitterRow {
    return {
        workerNodeId: String(row.worker_node_id),
        eventType: String(row.event_type),
        eventCount: Number(row.event_count) || 0,
        sessionCount: Number(row.session_count) || 0,
        firstSeenAt: row.first_seen_at ? new Date(row.first_seen_at) : null,
        lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at) : null,
    };
}

function rowToTurnMetricRow(row: any): TurnMetricRow {
    return {
        id: Number(row.id),
        sessionId: row.session_id,
        agentId: row.agent_id ?? null,
        model: row.model ?? null,
        reasoningEffort: row.reasoning_effort ?? null,
        turnIndex: Number(row.turn_index) || 0,
        startedAt: new Date(row.started_at),
        endedAt: new Date(row.ended_at),
        durationMs: Number(row.duration_ms) || 0,
        tokensInput: Number(row.tokens_input) || 0,
        tokensOutput: Number(row.tokens_output) || 0,
        tokensCacheRead: Number(row.tokens_cache_read) || 0,
        tokensCacheWrite: Number(row.tokens_cache_write) || 0,
        toolCalls: Number(row.tool_calls) || 0,
        toolErrors: Number(row.tool_errors) || 0,
        resultType: row.result_type ?? null,
        errorMessage: row.error_message ?? null,
        workerNodeId: row.worker_node_id ?? null,
        createdAt: new Date(row.created_at),
    };
}

function rowToHourlyTokenBucketRow(row: any): HourlyTokenBucketRow {
    return {
        hourBucket: new Date(row.hour_bucket),
        turnCount: Number(row.turn_count) || 0,
        totalTokensInput: Number(row.total_tokens_input) || 0,
        totalTokensOutput: Number(row.total_tokens_output) || 0,
        totalTokensCacheRead: Number(row.total_tokens_cache_read) || 0,
        totalTokensCacheWrite: Number(row.total_tokens_cache_write) || 0,
    };
}

function normalizeOwnerKind(value: unknown): UserStatsOwnerKind {
    return value === "system" || value === "unowned" ? value : "user";
}

function userStatsOwnerKey(ownerKind: UserStatsOwnerKind, owner: SessionOwnerInfo | null): string {
    if (ownerKind !== "user") return ownerKind;
    return `${owner?.provider || ""}\u0001${owner?.subject || ""}`;
}

function userStatsOwnerLabel(bucket: { ownerKind: UserStatsOwnerKind; owner: SessionOwnerInfo | null }): string {
    if (bucket.ownerKind === "system") return "system";
    if (bucket.ownerKind === "unowned") return "unowned";
    return String(bucket.owner?.displayName || bucket.owner?.email || bucket.owner?.subject || "user");
}

/** Map a PG row to SessionMetricSummary. */
function rowToSessionMetricSummary(row: any): SessionMetricSummary {
    const tokensInput = Number(row.tokens_input) || 0;
    const tokensCacheRead = Number(row.tokens_cache_read) || 0;
    return {
        sessionId: row.session_id,
        agentId: row.agent_id ?? null,
        model: row.model ?? null,
        reasoningEffort: row.reasoning_effort ?? null,
        parentSessionId: row.parent_session_id ?? null,
        snapshotSizeBytes: Number(row.snapshot_size_bytes) || 0,
        rawSizeBytes: Number(row.raw_size_bytes) || 0,
        dehydrationCount: Number(row.dehydration_count) || 0,
        hydrationCount: Number(row.hydration_count) || 0,
        lossyHandoffCount: Number(row.lossy_handoff_count) || 0,
        lastDehydratedAt: row.last_dehydrated_at ? new Date(row.last_dehydrated_at).getTime() : null,
        lastHydratedAt: row.last_hydrated_at ? new Date(row.last_hydrated_at).getTime() : null,
        lastCheckpointAt: row.last_checkpoint_at ? new Date(row.last_checkpoint_at).getTime() : null,
        tokensInput,
        tokensOutput: Number(row.tokens_output) || 0,
        tokensCacheRead,
        tokensCacheWrite: Number(row.tokens_cache_write) || 0,
        cacheHitRatio: computeCacheHitRatio(tokensInput, tokensCacheRead),
        regenCount: Number(row.regen_count ?? 0),
        lastRegenStats: row.last_regen_stats ?? null,
        deletedAt: row.deleted_at ? new Date(row.deleted_at).getTime() : null,
        createdAt: new Date(row.created_at).getTime(),
        updatedAt: new Date(row.updated_at).getTime(),
    };
}

/** Map a PG row to SkillUsageRow. Used for per-session, tree, and fleet rows. */
function rowToSkillUsageRow(row: any): SkillUsageRow {
    const kind: SkillKind = row.kind === "learned" ? "learned" : "static";
    return {
        kind,
        name: String(row.name ?? ""),
        pluginName: row.plugin_name ?? null,
        pluginVersion: row.plugin_version ?? null,
        invocations: Number(row.invocations) || 0,
        firstUsedAt: new Date(row.first_used_at ?? row.last_used_at),
        lastUsedAt: new Date(row.last_used_at),
    };
}

function normalizeRetrievalSurface(raw: any): RetrievalSurface {
    return raw === "skills" || raw === "graph" ? raw : "facts";
}

function normalizeRetrievalOperation(raw: any): RetrievalOperation {
    switch (raw) {
        case "facts_similar": return "facts_similar";
        case "search_skills": return "search_skills";
        case "graph_search_nodes": return "graph_search_nodes";
        case "graph_search_edges": return "graph_search_edges";
        case "graph_neighbourhood": return "graph_neighbourhood";
        default: return "facts_search";
    }
}

function rowToRetrievalUsageRow(row: any): RetrievalUsageRow {
    return {
        surface: normalizeRetrievalSurface(row.surface),
        operation: normalizeRetrievalOperation(row.operation),
        namespace: row.namespace ?? null,
        calls: Number(row.calls) || 0,
        totalResults: Number(row.total_results) || 0,
        avgResults: Number(row.avg_results) || 0,
        totalDurationMs: row.total_duration_ms == null ? null : Number(row.total_duration_ms),
        avgDurationMs: row.avg_duration_ms == null ? null : Number(row.avg_duration_ms),
        firstUsedAt: new Date(row.first_used_at ?? row.last_used_at),
        lastUsedAt: new Date(row.last_used_at ?? row.first_used_at),
    };
}

function rowToGraphNodeUsageRow(row: any): GraphNodeUsageRow {
    return {
        nodeKey: String(row.node_key ?? ""),
        namespace: row.namespace ?? null,
        operation: normalizeRetrievalOperation(row.operation),
        kind: row.kind === "loaded" ? "loaded" : "searched",
        count: Number(row.count) || 0,
        firstSeenAt: new Date(row.first_seen_at ?? row.last_seen_at),
        lastSeenAt: new Date(row.last_seen_at ?? row.first_seen_at),
    };
}

function rowToGraphEdgeSearchUsageRow(row: any): GraphEdgeSearchUsageRow {
    return {
        predicateKey: row.predicate_key ?? null,
        fromKey: row.from_key ?? null,
        toKey: row.to_key ?? null,
        namespace: row.namespace ?? null,
        calls: Number(row.calls) || 0,
        totalResults: Number(row.total_results) || 0,
        firstSearchedAt: new Date(row.first_searched_at ?? row.last_searched_at),
        lastSearchedAt: new Date(row.last_searched_at ?? row.first_searched_at),
    };
}

function sumNullable(a: number | null, b: number | null): number | null {
    if (a == null && b == null) return null;
    return (a ?? 0) + (b ?? 0);
}

function rowToUserProfile(row: any): UserProfile {
    let parsedSettings: Record<string, unknown> = {};
    const rawSettings = row?.profile_settings;
    if (rawSettings && typeof rawSettings === "object" && !Array.isArray(rawSettings)) {
        parsedSettings = rawSettings as Record<string, unknown>;
    } else if (typeof rawSettings === "string" && rawSettings.length > 0) {
        try {
            const parsed = JSON.parse(rawSettings);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                parsedSettings = parsed as Record<string, unknown>;
            }
        } catch {
            parsedSettings = {};
        }
    }
    return {
        userId: Number(row.user_id) || 0,
        provider: String(row.provider ?? ""),
        subject: String(row.subject ?? ""),
        email: row.email ?? null,
        displayName: row.display_name ?? null,
        profileSettings: parsedSettings,
        githubCopilotKeySet: Boolean(row.github_copilot_key_set),
        createdAt: row.created_at ? new Date(row.created_at) : null,
        updatedAt: row.updated_at ? new Date(row.updated_at) : null,
    };
}

// ─── Agent-package row mappers (migration 0038) ──────────────────

function rowToAgentPrincipal(row: any): AgentPrincipal | null {
    // email/display_name come from the users JOIN added in migration 0041 —
    // the same join the session view has always used. Without them the UI had
    // only an opaque directory id and fell back to the created_by alias, so
    // one person read as "AD" on their sessions and "DA" on their packages.
    return row.owner_provider && row.owner_subject
        ? {
            provider: row.owner_provider,
            subject: row.owner_subject,
            email: row.owner_email ?? null,
            displayName: row.owner_display_name ?? null,
        }
        : null;
}

function rowToAgentSourceRow(row: any): AgentSourceRow {
    return {
        sourceId: row.source_id,
        kind: row.kind,
        scope: row.scope === "shared" ? "shared" : "user",
        repoUrl: row.repo_url ?? null,
        ref: row.ref ?? null,
        path: row.path ?? null,
        url: row.url ?? null,
        authTokenSet: Boolean(row.auth_token_set),
        autoSync: Boolean(row.auto_sync),
        lastSyncAt: row.last_sync_at ? new Date(row.last_sync_at) : null,
        lastSyncStatus: row.last_sync_status ?? null,
        lastSyncError: row.last_sync_error ?? null,
        lastCommitSha: row.last_commit_sha ?? null,
        owner: rowToAgentPrincipal(row),
        createdBy: row.created_by ?? null,
        createdAt: new Date(row.created_at),
    };
}

function rowToAgentPackageVersion(row: any): AgentPackageVersionRow {
    return {
        versionId: row.version_id,
        semver: row.semver,
        sha256: row.sha256,
        sizeBytes: Number(row.size_bytes) || 0,
        artifactFilename: row.artifact_filename,
        commitSha: row.commit_sha ?? null,
        manifest: row.manifest ?? {},
        createdAt: new Date(row.version_created_at ?? row.created_at),
        createdBy: row.version_created_by ?? row.created_by ?? null,
    };
}

function rowToCanvasKv(row: any): { key: string; value: any; rev: number; updatedAt: string } {
    return {
        key: String(row.key),
        value: row.value ?? null,
        rev: Number(row.rev) || 0,
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ""),
    };
}

function rowToAgentPackageEditor(row: any): AgentPackageEditorInfo {
    return {
        provider: row.provider,
        subject: row.subject,
        email: row.email ?? null,
        displayName: row.display_name ?? null,
        grantedAt: new Date(row.granted_at),
        grantedByDisplay: row.granted_by_display ?? null,
    };
}

function rowToAgentPackageSummary(row: any): AgentPackageSummary {
    return {
        packageId: row.package_id,
        sourceId: row.source_id ?? null,
        name: row.name,
        scope: row.scope === "user" ? "user" : "shared",
        owner: rowToAgentPrincipal(row),
        enabled: Boolean(row.enabled),
        createdBy: row.created_by ?? null,
        createdAt: new Date(row.created_at),
        shadowed: Boolean(row.shadowed),
        canEdit: Boolean(row.can_edit),
        active: row.semver
            ? {
                versionId: row.active_version_id,
                semver: row.semver,
                sha256: row.sha256,
                sizeBytes: Number(row.size_bytes) || 0,
                artifactFilename: row.artifact_filename,
                commitSha: row.commit_sha ?? null,
                manifest: row.manifest ?? {},
                createdAt: new Date(row.version_created_at ?? row.created_at),
                createdBy: row.version_created_by ?? null,
            }
            : null,
    };
}

/** @deprecated Use `SessionCatalog` instead. */
export type SessionCatalogProvider = SessionCatalog;

/** @deprecated Use `PgSessionCatalog` instead. */
export const PgSessionCatalogProvider = PgSessionCatalog;

/**
 * The JSON of a sandbox's row: what was asked for at its creation, the summary for lists, the folders of its pod, and the
 * references of all folders that somebody holds for one of its pods, to give them back at its end.
 */
function specWithPodWorkspace(spec: any, allocationId: string, workspace: ToolsSandboxWorkspace): Record<string, unknown> {
    const wrapped = spec && typeof spec === "object" && "_workspaceSpec" in spec ? spec : { _workspaceSpec: spec ?? null };
    const { heldBy = [], ...pod } = workspace;
    const held = new Map([...(wrapped._held ?? []), ...heldBy].map((one) => [`${one.root} ${one.workspaceRef}`, one]));
    return { ...wrapped, _pod: { allocationId, workspace: pod }, _held: [...held.values()] };
}

function rowToToolsSandboxRow(row: any): ToolsSandboxRow {
    return {
        sandboxId: row.sandbox_id,
        ownerId: row.owner_id,
        ownerProvider: row.owner_provider ?? null,
        ownerSubject: row.owner_subject ?? null,
        ...(row.owner_display_name !== undefined ? { ownerDisplayName: row.owner_display_name ?? null } : {}),
        lifetime: row.lifetime as ToolsSandboxMode,
        name: row.name ?? null,
        providerId: row.provider_id,
        profileId: row.profile_id,
        profileRevision: row.profile_revision,
        profileSnapshot: row.profile_snapshot ?? null,
        workspaceRef: row.workspace_ref ?? null,
        workspaceRevision: row.workspace_revision ?? null,
        workspaceSpec: row.workspace_spec ?? null,
        podWorkspace: ["starting", "running"].includes(row.compute_state) && row.allocation_id && row.workspace_spec?._pod?.allocationId === row.allocation_id ? row.workspace_spec._pod.workspace : null,
        reservationKey: row.reservation_key ?? null,
        computeState: row.compute_state as ToolsSandboxComputeState,
        allocationId: row.allocation_id ?? null,
        version: Number(row.version ?? 1),
        lastActivityAt: row.last_activity_at ? new Date(row.last_activity_at) : null,
        lastStoppedAt: row.last_stopped_at ? new Date(row.last_stopped_at) : null,
        filesPreserved: Boolean(row.files_preserved),
        overAt: row.over_at ? new Date(row.over_at) : null,
        retiredAt: row.retired_at ? new Date(row.retired_at) : null,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
        deletedAt: row.deleted_at ? new Date(row.deleted_at) : null,
        ...(row.bound_session_count !== undefined ? { boundSessionCount: Number(row.bound_session_count) } : {}),
        ...(row.pending_cleanup_count !== undefined ? { pendingCleanupCount: Number(row.pending_cleanup_count) } : {}),
    };
}

function rowToSessionSandboxBindingRow(row: any): SessionSandboxBindingRow {
    return {
        sessionId: row.session_id,
        lifetimeId: row.lifetime_id,
        kind: row.kind as ToolsSandboxSelection["kind"],
        sandboxId: row.sandbox_id ?? null,
        effectiveGrants: (row.effective_grants ?? {}) as Record<string, unknown>,
        workingDirectory: (row.working_directory ?? null) as ToolsSandboxDirectory | null,
        membershipState: row.membership_state as ToolsSandboxMembershipState,
        agentOwnerId: row.agent_owner_id ?? null,
        agentLeaseEpoch: Number(row.agent_lease_epoch ?? 0),
        agentStartId: row.agent_start_id ?? null,
        controlOwnerId: row.control_owner_id ?? null,
        controlLeaseEpoch: Number(row.control_lease_epoch ?? 0),
        controlStartId: row.control_start_id ?? null,
        acquireAttempted: Boolean(row.acquire_attempted),
        stoppedNoticePending: Boolean(row.stopped_notice_pending),
        ...(row.sandbox_compute_state !== undefined
            ? { sandboxComputeState: (row.sandbox_compute_state ?? null) as ToolsSandboxComputeState | null }
            : {}),
        ...(row.sandbox_allocation_id !== undefined
            ? { sandboxAllocationId: row.sandbox_allocation_id ?? null }
            : {}),
        revocationReason: (row.revocation_reason ?? null) as ToolsSandboxRevocationReason | null,
        revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
    };
}

function rowToCheckoutWriterLeaseRow(row: any): CheckoutWriterLeaseRow {
    return {
        checkoutRef: row.checkout_ref,
        sandboxId: row.sandbox_id ?? null,
        sessionId: row.session_id,
        lifetimeId: row.lifetime_id,
        role: row.role as ToolsSandboxMemberRole,
        holderId: row.holder_id,
        callId: row.call_id,
        allocationId: row.allocation_id ?? null,
        startId: row.start_id ?? null,
        leaseEpoch: Number(row.lease_epoch ?? 1),
        leaseState: row.lease_state as ToolsSandboxCheckoutLeaseState,
        acquiredAt: new Date(row.acquired_at),
        updatedAt: new Date(row.updated_at),
    };
}

function canonicalPinnedContextDigestCms(ctx: Record<string, unknown> | null | undefined): string {
    const rec = ctx && typeof ctx === "object" ? ctx : {};
    const checkoutRefs = Array.isArray(rec.checkoutRefs)
        ? [...rec.checkoutRefs].filter((r): r is string => typeof r === "string").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        : [];
    const canonical = canonicalizeJsonRfc8785({
        catalogDigest: rec.catalogDigest ?? null,
        effectiveGrantsHash: rec.effectiveGrantsHash ?? null,
        workingDirectory: rec.workingDirectory ?? null,
        workspaceRevision: rec.workspaceRevision ?? null,
        checkoutRefs,
    });
    return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * PostgreSQL JSONB rejects `\u0000` (SQLSTATE 22P05), which real tools like
 * `git status --porcelain=v1 -z` emit routinely. Encode ONLY strings containing
 * NUL bytes losslessly so every other JSONB value stays untouched.
 */
function encodePgJsonbSafe(value: unknown): unknown {
    if (typeof value === "string") {
        if (value.includes("\u0000")) {
            return { __psPgNulB64: Buffer.from(value, "utf8").toString("base64") };
        }
        return value;
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(encodePgJsonbSafe);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = encodePgJsonbSafe(v);
    }
    return out;
}

function decodePgJsonbSafe(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(decodePgJsonbSafe);
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && keys[0] === "__psPgNulB64" && typeof obj.__psPgNulB64 === "string") {
        return Buffer.from(obj.__psPgNulB64, "base64").toString("utf8");
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
        out[k] = decodePgJsonbSafe(v);
    }
    return out;
}

function rowToManagedToolCallRecord(row: any): Record<string, any> {
    const pinnedContext = row.pinned_context && typeof row.pinned_context === "object" ? row.pinned_context : {};
    return {
        sandboxId: row.sandbox_id,
        lifetimeId: row.lifetime_id,
        role: row.role as ToolsSandboxMemberRole,
        callId: row.call_id,
        sessionId: row.session_id,
        turnId: row.turn_id ?? null,
        sourceCallId: row.source_call_id,
        toolName: row.tool_name,
        executionClass: row.execution_class,
        inputHash: row.input_hash,
        argumentsCanonical: typeof row.arguments_canonical === "string" ? row.arguments_canonical : null,
        pinnedContext,
        pinnedContextDigest: typeof row.pinned_context_digest === "string"
            ? row.pinned_context_digest
            : canonicalPinnedContextDigestCms(pinnedContext),
        originalAllocationId: row.original_allocation_id,
        originalStartId: row.original_start_id,
        originalLeaseEpoch: Number(row.original_lease_epoch ?? 1),
        status: row.status,
        jobTreeState: row.job_tree_state,
        cancelRequested: row.cancel_requested_at != null,
        outcome: row.outcome == null ? null : decodePgJsonbSafe(row.outcome),
        exitCode: row.exit_code != null ? Number(row.exit_code) : null,
        outputHandle: row.output_handle ?? null,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
    };
}

function rowToToolsSandboxCleanupItem(row: any): ToolsSandboxCleanupItem {
    return {
        cleanupId: Number(row.cleanup_id),
        scope: row.scope as ToolsSandboxCleanupScope,
        sandboxId: row.sandbox_id,
        sessionId: row.session_id ?? null,
        lifetimeId: row.lifetime_id ?? null,
        allocationId: row.allocation_id ?? null,
        providerId: row.provider_id ?? null,
        workspaceRef: row.workspace_ref ?? null,
        releasePayload: (row.release_payload ?? {}) as ToolsSandboxCleanupPayload,
        status: row.status as ToolsSandboxCleanupStatus,
        attempts: Number(row.attempts ?? 0),
        nextAttemptAt: new Date(row.next_attempt_at),
        leaseOwner: row.lease_owner ?? null,
        leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at) : null,
        lastErrorCode: row.last_error_code ?? null,
        lastErrorMessage: row.last_error_message ?? null,
        ...(row.pod_gone === true ? { podGone: true } : {}),
        ...(row.kept_by ? { keptBy: row.kept_by } : {}),
    };
}

// ─── System Workflow control row, cleanup health & worker fleet helpers ──────

function quoteSchemaIdent(schema: string): string {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function requireNonEmptyTrimmed(value: string, label: string): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`${label} must be a non-empty string`);
    }
    return value.trim();
}

function requireValidSemverString(value: string, label: string): string {
    const trimmed = requireNonEmptyTrimmed(value, label);
    if (!isValidSemver(trimmed)) {
        throw new Error(`${label} must be a valid semver string (got "${trimmed}")`);
    }
    return trimmed;
}

function toNonNegativeInt(value: unknown, label: string): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(n)) {
        throw new Error(`${label} must be a non-negative safe integer`);
    }
    return n;
}

function sanitizePassSummary(summary: ToolsSandboxCleanupPassSummary): ToolsSandboxCleanupPassSummary {
    if (!summary || typeof summary !== "object") {
        throw new Error("summary must be an object");
    }
    const at = requireNonEmptyTrimmed(summary.at, "summary.at");
    if (Number.isNaN(Date.parse(at))) {
        throw new Error(`summary.at must be a valid ISO timestamp (got "${at}")`);
    }
    const oldestOpenSeconds =
        summary.oldestOpenSeconds === null || summary.oldestOpenSeconds === undefined
            ? null
            : toNonNegativeInt(summary.oldestOpenSeconds, "summary.oldestOpenSeconds");
    return {
        at,
        observed: toNonNegativeInt(summary.observed, "summary.observed"),
        stopped: toNonNegativeInt(summary.stopped, "summary.stopped"),
        claimed: toNonNegativeInt(summary.claimed, "summary.claimed"),
        completed: toNonNegativeInt(summary.completed, "summary.completed"),
        failed: toNonNegativeInt(summary.failed, "summary.failed"),
        waiting: summary.waiting === undefined ? 0 : toNonNegativeInt(summary.waiting, "summary.waiting"),
        deferred: toNonNegativeInt(summary.deferred, "summary.deferred"),
        workerHasProvider: Boolean(summary.workerHasProvider),
        openOver5m: toNonNegativeInt(summary.openOver5m, "summary.openOver5m"),
        oldestOpenSeconds,
    };
}

/** What `rowToSystemWorkflowControlRow` reads, so that each statement returns all of it. */
const systemWorkflowControlColumns = (s: string): string => `ref, min_version, min_version_sha256, hold_kind, hold_run_id, hold_lifetime_id, hold_at,
    last_pass, pass_count, providerless_pass_count, run_generation, last_sweep_at,
    (SELECT count(*) FROM ${s}.extension_storage e WHERE e.extension = '${SANDBOX_SWEEPS}' AND e.expires_at > now() AND e.value->>'failed' = 'true') AS last_sweep_failed`;

function rowToSystemWorkflowControlRow(row: any): SystemWorkflowControlRow {
    const hold: SystemWorkflowHold | null =
        row.hold_kind === "stop" || row.hold_kind === "cancel"
            ? {
                kind: row.hold_kind,
                runId: String(row.hold_run_id),
                lifetimeId: String(row.hold_lifetime_id),
                at: new Date(row.hold_at),
            }
            : null;
    let lastPass: ToolsSandboxCleanupPassSummary | null = null;
    if (row.last_pass && typeof row.last_pass === "object") {
        lastPass = sanitizePassSummary(row.last_pass as ToolsSandboxCleanupPassSummary);
    }
    return {
        ref: String(row.ref),
        minVersion: String(row.min_version),
        minVersionSha256: String(row.min_version_sha256),
        hold,
        lastPass,
        passCount: Number(row.pass_count ?? 0),
        providerlessPassCount: Number(row.providerless_pass_count ?? 0),
        runGeneration: Number(row.run_generation ?? 0),
        lastSweep: row.last_sweep_at ? { at: new Date(row.last_sweep_at), failed: Number(row.last_sweep_failed ?? 0) } : null,
    };
}

/** True when the control row holds a stop/cancel hold belonging to the given manager lifetime. */
export function isSystemWorkflowHeldForLifetime(
    row: SystemWorkflowControlRow | null,
    lifetimeId: string,
): boolean {
    return Boolean(row?.hold && typeof lifetimeId === "string" && row.hold.lifetimeId === lifetimeId);
}

/** Read a system_workflow_control row without locking. Returns null when absent. */
export async function readSystemWorkflowControl(
    runner: PgQueryRunner,
    schema: string,
    ref: string,
): Promise<SystemWorkflowControlRow | null> {
    const cleanRef = requireNonEmptyTrimmed(ref, "ref");
    const s = quoteSchemaIdent(schema);
    const { rows } = await runner.query(
        `SELECT ${systemWorkflowControlColumns(s)}
           FROM ${s}.system_workflow_control
          WHERE ref = $1`,
        [cleanRef],
    );
    return rows.length > 0 ? rowToSystemWorkflowControlRow(rows[0]) : null;
}

/** Idempotently create a system_workflow_control row if absent. */
export async function createSystemWorkflowControl(
    runner: PgQueryRunner,
    schema: string,
    input: { ref: string; minVersion: string; minVersionSha256: string },
): Promise<{ row: SystemWorkflowControlRow; created: boolean }> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    const minVersion = requireValidSemverString(input.minVersion, "minVersion");
    const minVersionSha256 = requireNonEmptyTrimmed(input.minVersionSha256, "minVersionSha256");
    const s = quoteSchemaIdent(schema);
    const inserted = await runner.query(
        `INSERT INTO ${s}.system_workflow_control (ref, min_version, min_version_sha256)
         VALUES ($1, $2, $3)
         ON CONFLICT (ref) DO NOTHING
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, minVersion, minVersionSha256],
    );
    if (inserted.rows.length > 0) {
        return { row: rowToSystemWorkflowControlRow(inserted.rows[0]), created: true };
    }
    const existing = await readSystemWorkflowControl(runner, schema, cleanRef);
    if (!existing) {
        throw new Error(`system_workflow_control row "${cleanRef}" disappeared after ON CONFLICT DO NOTHING`);
    }
    return { row: existing, created: false };
}

/**
 * Lock a system_workflow_control row `FOR UPDATE` inside an already-open caller
 * transaction (`BEGIN`). Call this BEFORE acquiring any `sessions` or
 * `workflow_runs` row lock to preserve the global lock order:
 *   control row -> manager session row -> marked run.
 *
 * When `seed` is provided and the row does not exist yet, atomically creates
 * the row (`ON CONFLICT DO NOTHING`) and returns it locked `FOR UPDATE`,
 * serializing concurrent cold-start callers without unique-violation errors.
 * When `seed` is omitted and the row is absent, returns `null`.
 */
export async function lockSystemWorkflowControl(
    client: import("pg").PoolClient,
    schema: string,
    ref: string,
    seed?: SystemWorkflowControlSeed,
): Promise<SystemWorkflowControlRow | null> {
    const cleanRef = requireNonEmptyTrimmed(ref, "ref");
    const s = quoteSchemaIdent(schema);
    const selectForUpdate = async (): Promise<SystemWorkflowControlRow | null> => {
        const { rows } = await client.query(
            `SELECT ${systemWorkflowControlColumns(s)}
               FROM ${s}.system_workflow_control
              WHERE ref = $1
              FOR UPDATE`,
            [cleanRef],
        );
        return rows.length > 0 ? rowToSystemWorkflowControlRow(rows[0]) : null;
    };

    const existing = await selectForUpdate();
    if (existing) return existing;
    if (!seed) return null;

    const minVersion = requireValidSemverString(seed.minVersion, "seed.minVersion");
    const minVersionSha256 = requireNonEmptyTrimmed(seed.minVersionSha256, "seed.minVersionSha256");
    const inserted = await client.query(
        `INSERT INTO ${s}.system_workflow_control (ref, min_version, min_version_sha256)
         VALUES ($1, $2, $3)
         ON CONFLICT (ref) DO NOTHING
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, minVersion, minVersionSha256],
    );
    if (inserted.rows.length > 0) {
        return rowToSystemWorkflowControlRow(inserted.rows[0]);
    }
    // Concurrent transaction inserted and committed while we waited on ON CONFLICT:
    // now re-select FOR UPDATE to acquire the lock on the committed row.
    const lockedAfterRace = await selectForUpdate();
    if (!lockedAfterRace) {
        throw new Error(`system_workflow_control row "${cleanRef}" not found after concurrent insert`);
    }
    return lockedAfterRace;
}

/**
 * Verify that an in-flight Cleanup pass visit is still the active running visit of the
 * current marked run and manager lifetime, AFTER the caller has already locked
 * `system_workflow_control FOR UPDATE`.
 *
 * Acquires shared row locks strictly in the global lock order:
 * `system_workflow_control (FOR UPDATE)` -> `sessions (manager, FOR SHARE)`
 * -> `sessions (workflow, FOR SHARE)` -> `workflow_runs (FOR SHARE)`
 * -> `workflow_node_executions (FOR SHARE)`.
 */
async function verifySystemWorkflowPassFenceInTx(
    client: import("pg").PoolClient,
    schema: string,
    cleanRef: string,
    control: SystemWorkflowControlRow | null,
    fence: SystemWorkflowPassFence,
): Promise<{ ok: true } | { ok: false; reason: SystemWorkflowFenceFailureReason }> {
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla CurrentVisit
    const runId = requireNonEmptyTrimmed(fence.runId, "fence.runId");
    const workflowSessionId = requireNonEmptyTrimmed(fence.workflowSessionId, "fence.workflowSessionId");
    const nodeExecutionId = requireNonEmptyTrimmed(fence.nodeExecutionId, "fence.nodeExecutionId");
    const nodeId = requireNonEmptyTrimmed(fence.nodeId, "fence.nodeId");
    const managerSessionId = requireNonEmptyTrimmed(fence.managerSessionId, "fence.managerSessionId");
    const managerLifetimeId = requireNonEmptyTrimmed(fence.managerLifetimeId, "fence.managerLifetimeId");
    const s = quoteSchemaIdent(schema);

    // Lock #2: manager session row FOR SHARE.
    const { rows: mgrRows } = await client.query(
        `SELECT state, deleted_at, lifetime_id
           FROM ${s}.sessions
          WHERE session_id = $1
          FOR SHARE`,
        [managerSessionId],
    );
    const mgr = mgrRows[0];
    if (
        !mgr
        || mgr.deleted_at !== null
        || ["completed", "cancelled", "failed"].includes(String(mgr.state))
        || mgr.lifetime_id !== managerLifetimeId
    ) {
        return { ok: false, reason: "stale_manager_lifetime" };
    }

    // Lock #3: workflow session row FOR SHARE.
    const { rows: wfRows } = await client.query(
        `SELECT parent_session_id, session_kind, system_ref, deleted_at
           FROM ${s}.sessions
          WHERE session_id = $1
          FOR SHARE`,
        [workflowSessionId],
    );
    const wf = wfRows[0];
    if (
        !wf
        || wf.deleted_at !== null
        || wf.session_kind !== "workflow"
        || wf.system_ref !== cleanRef
        || wf.parent_session_id !== managerSessionId
    ) {
        return { ok: false, reason: "run_not_current" };
    }

    // Lock #4: exact marked run row FOR SHARE (unique index guarantees singleton active live marked run).
    const { rows: runRows } = await client.query(
        `SELECT workflow_session_id, mode, status, stop_requested_at,
                system_ref, system_manager_lifetime_id
           FROM ${s}.workflow_runs
          WHERE run_id = $1
          FOR SHARE`,
        [runId],
    );
    const run = runRows[0];
    if (
        !run
        || run.workflow_session_id !== workflowSessionId
        || run.mode !== "live"
        || run.system_ref !== cleanRef
    ) {
        return { ok: false, reason: "run_not_current" };
    }
    if (run.system_manager_lifetime_id !== managerLifetimeId) {
        return { ok: false, reason: "stale_manager_lifetime" };
    }
    if (run.status === "paused") {
        return { ok: false, reason: "run_paused" };
    }
    if (run.status !== "running") {
        return { ok: false, reason: "run_ended" };
    }
    if (run.stop_requested_at !== null) {
        return { ok: false, reason: "run_stopping" };
    }
    if (control && isSystemWorkflowHeldForLifetime(control, managerLifetimeId)) {
        return {
            ok: false,
            reason: control.hold?.kind === "stop" ? "run_stopping" : "run_ended",
        };
    }

    // Lock #5: exact pending visit row FOR SHARE.
    const { rows: nodeRows } = await client.query(
        `SELECT run_id, node_id, node_type, state
           FROM ${s}.workflow_node_executions
          WHERE node_execution_id = $1
          FOR SHARE`,
        [nodeExecutionId],
    );
    const node = nodeRows[0];
    if (
        !node
        || node.run_id !== runId
        || node.node_id !== nodeId
        || node.node_type !== "script"
        || node.state !== "pending"
    ) {
        return { ok: false, reason: "visit_not_pending" };
    }

    return { ok: true };
}

/**
 * Raise (never lower) the version floor on `system_workflow_control` inside an
 * already-open caller transaction. Acquires `FOR UPDATE` on the control row
 * first (creating it if absent). When `input.fence` is supplied, rechecks
 * manager lifetime, active running run (neither paused nor stopping nor ended),
 * and pending visit under lock before raising; if fenced out, returns
 * `outcome: "fenced"` without modifying or creating the control row.
 *
 * - Higher semver: updates `(min_version, min_version_sha256)` -> `outcome: "raised"`.
 * - Equal semver + matching sha256: no-op -> `outcome: "unchanged"`.
 * - Equal semver + different sha256: refuses update -> `outcome: "digest_mismatch"`.
 * - Lower semver: refuses update (floor only rises) -> `outcome: "below_floor"`.
 * - Fenced out: no-op -> `outcome: "fenced"` with `fenceReason`.
 */
export async function raiseSystemWorkflowFloorInTx(
    client: import("pg").PoolClient,
    schema: string,
    input: { ref: string; version: string; sha256: string; fence?: SystemWorkflowPassFence },
): Promise<RaiseSystemWorkflowFloorResult> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    const version = requireValidSemverString(input.version, "version");
    const sha256 = requireNonEmptyTrimmed(input.sha256, "sha256");
    const s = quoteSchemaIdent(schema);

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla RaiseFloor
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla WriteFloor
    const { rows: existingRows } = await client.query(
        `SELECT ${systemWorkflowControlColumns(s)}
           FROM ${s}.system_workflow_control
          WHERE ref = $1
          FOR UPDATE`,
        [cleanRef],
    );

    let current: SystemWorkflowControlRow;
    if (existingRows.length === 0) {
        if (input.fence) {
            // Preserve control-row-first lock order while ensuring a failed fence never leaves a seeded row behind.
            await client.query("SAVEPOINT syswf_floor_seed");
            const inserted = await client.query(
                `INSERT INTO ${s}.system_workflow_control (ref, min_version, min_version_sha256)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (ref) DO NOTHING
                 RETURNING ${systemWorkflowControlColumns(s)}`,
                [cleanRef, version, sha256],
            );
            if (inserted.rows.length > 0) {
                const seeded = rowToSystemWorkflowControlRow(inserted.rows[0]);
                const check = await verifySystemWorkflowPassFenceInTx(client, schema, cleanRef, seeded, input.fence);
                if (!check.ok) {
                    await client.query("ROLLBACK TO SAVEPOINT syswf_floor_seed");
                    await client.query("RELEASE SAVEPOINT syswf_floor_seed");
                    return {
                        row: null,
                        outcome: "fenced",
                        raised: false,
                        previousVersion: null,
                        fenceReason: check.reason,
                    };
                }
                await client.query("RELEASE SAVEPOINT syswf_floor_seed");
                return {
                    row: seeded,
                    outcome: "raised",
                    raised: true,
                    previousVersion: null,
                };
            }
            await client.query("RELEASE SAVEPOINT syswf_floor_seed");
            const locked = await lockSystemWorkflowControl(client, schema, cleanRef);
            if (!locked) {
                throw new Error(`system_workflow_control row "${cleanRef}" not found after concurrent insert`);
            }
            current = locked;
        } else {
            const inserted = await client.query(
                `INSERT INTO ${s}.system_workflow_control (ref, min_version, min_version_sha256)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (ref) DO NOTHING
                 RETURNING ${systemWorkflowControlColumns(s)}`,
                [cleanRef, version, sha256],
            );
            if (inserted.rows.length > 0) {
                return {
                    row: rowToSystemWorkflowControlRow(inserted.rows[0]),
                    outcome: "raised",
                    raised: true,
                    previousVersion: null,
                };
            }
            const locked = await lockSystemWorkflowControl(client, schema, cleanRef);
            if (!locked) {
                throw new Error(`system_workflow_control row "${cleanRef}" not found after concurrent insert`);
            }
            current = locked;
        }
    } else {
        current = rowToSystemWorkflowControlRow(existingRows[0]);
    }

    if (input.fence) {
        const check = await verifySystemWorkflowPassFenceInTx(client, schema, cleanRef, current, input.fence);
        if (!check.ok) {
            return {
                row: current,
                outcome: "fenced",
                raised: false,
                previousVersion: current.minVersion,
                fenceReason: check.reason,
            };
        }
    }

    const cmp = compareSemver(version, current.minVersion);
    if (cmp < 0) {
        return { row: current, outcome: "below_floor", raised: false, previousVersion: current.minVersion };
    }
    if (cmp === 0) {
        if (current.minVersionSha256 !== sha256) {
            return { row: current, outcome: "digest_mismatch", raised: false, previousVersion: current.minVersion };
        }
        return { row: current, outcome: "unchanged", raised: false, previousVersion: current.minVersion };
    }

    const { rows: updatedRows } = await client.query(
        `UPDATE ${s}.system_workflow_control
            SET min_version = $2,
                min_version_sha256 = $3
          WHERE ref = $1
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, version, sha256],
    );
    return {
        row: rowToSystemWorkflowControlRow(updatedRows[0]),
        outcome: "raised",
        raised: true,
        previousVersion: current.minVersion,
    };
}

/**
 * Write an admin hold (`stop` or `cancel`) onto `system_workflow_control`
 * inside an already-open caller transaction. Takes the control-row `FOR UPDATE`
 * lock first (before any session or run lock in the caller). Stores no actor name.
 */
export async function writeSystemWorkflowHoldInTx(
    client: import("pg").PoolClient,
    schema: string,
    input: {
        ref: string;
        kind: SystemWorkflowHoldKind;
        runId: string;
        lifetimeId: string;
        at?: Date;
        seed?: SystemWorkflowControlSeed;
    },
): Promise<SystemWorkflowControlRow> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    if (input.kind !== "stop" && input.kind !== "cancel") {
        throw new Error(`hold kind must be "stop" or "cancel" (got "${String(input.kind)}")`);
    }
    const runId = requireNonEmptyTrimmed(input.runId, "runId");
    const lifetimeId = requireNonEmptyTrimmed(input.lifetimeId, "lifetimeId");
    const locked = await lockSystemWorkflowControl(client, schema, cleanRef, input.seed);
    if (!locked) {
        throw new Error(`SYSTEM_WORKFLOW_CONTROL_NOT_FOUND: control row "${cleanRef}" does not exist`);
    }
    const s = quoteSchemaIdent(schema);
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla PurgeEvents
    const { rows } = await client.query(
        `UPDATE ${s}.system_workflow_control
            SET hold_kind = $2,
                hold_run_id = $3,
                hold_lifetime_id = $4,
                hold_at = COALESCE($5::timestamptz, now())
          WHERE ref = $1
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, input.kind, runId, lifetimeId, input.at ?? null],
    );
    return rowToSystemWorkflowControlRow(rows[0]);
}

/**
 * Write the sanitized latest pass summary and atomically bump pass counters
 * inside a transaction, fenced by exact current run id, visit id, and manager
 * lifetime under the control-row `FOR UPDATE` lock (lock order: control row first).
 * If the fence no longer matches, performs a no-op (counts nothing) and leaves
 * `system_workflow_control` unchanged.
 */
export async function writeSystemWorkflowLastPassFencedInTx(
    client: import("pg").PoolClient,
    schema: string,
    input: {
        ref: string;
        summary: ToolsSandboxCleanupPassSummary;
        incrementPassCount?: boolean;
        incrementProviderlessCount?: boolean;
        fence: SystemWorkflowPassFence;
        seed?: SystemWorkflowControlSeed;
    },
): Promise<WriteSystemWorkflowLastPassFencedResult> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    const sanitized = sanitizePassSummary(input.summary);
    const passDelta = input.incrementPassCount === false ? 0 : 1;
    const providerlessDelta =
        input.incrementProviderlessCount !== undefined
            ? (input.incrementProviderlessCount ? 1 : 0)
            : (sanitized.workerHasProvider ? 0 : 1);
    const s = quoteSchemaIdent(schema);

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla WriteSummary
    const { rows: existingRows } = await client.query(
        `SELECT ${systemWorkflowControlColumns(s)}
           FROM ${s}.system_workflow_control
          WHERE ref = $1
          FOR UPDATE`,
        [cleanRef],
    );

    let current: SystemWorkflowControlRow | null =
        existingRows.length > 0 ? rowToSystemWorkflowControlRow(existingRows[0]) : null;
    let seededInSavepoint = false;

    if (!current) {
        if (!input.seed) {
            return { row: null, applied: false, fenceReason: "control_missing" };
        }
        const minVersion = requireValidSemverString(input.seed.minVersion, "seed.minVersion");
        const minVersionSha256 = requireNonEmptyTrimmed(input.seed.minVersionSha256, "seed.minVersionSha256");
        await client.query("SAVEPOINT syswf_last_pass_seed");
        const inserted = await client.query(
            `INSERT INTO ${s}.system_workflow_control (ref, min_version, min_version_sha256)
             VALUES ($1, $2, $3)
             ON CONFLICT (ref) DO NOTHING
             RETURNING ${systemWorkflowControlColumns(s)}`,
            [cleanRef, minVersion, minVersionSha256],
        );
        if (inserted.rows.length > 0) {
            current = rowToSystemWorkflowControlRow(inserted.rows[0]);
            seededInSavepoint = true;
        } else {
            await client.query("RELEASE SAVEPOINT syswf_last_pass_seed");
            current = await lockSystemWorkflowControl(client, schema, cleanRef);
            if (!current) {
                throw new Error(`system_workflow_control row "${cleanRef}" not found after concurrent insert`);
            }
        }
    }

    const check = await verifySystemWorkflowPassFenceInTx(client, schema, cleanRef, current, input.fence);
    if (!check.ok) {
        if (seededInSavepoint) {
            await client.query("ROLLBACK TO SAVEPOINT syswf_last_pass_seed");
            await client.query("RELEASE SAVEPOINT syswf_last_pass_seed");
            return { row: null, applied: false, fenceReason: check.reason };
        }
        return { row: current, applied: false, fenceReason: check.reason };
    }

    const { rows } = await client.query(
        `UPDATE ${s}.system_workflow_control
            SET last_pass = $2::jsonb,
                pass_count = pass_count + $3::bigint,
                providerless_pass_count = providerless_pass_count + $4::bigint
          WHERE ref = $1
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, JSON.stringify(sanitized), passDelta, providerlessDelta],
    );
    if (seededInSavepoint) {
        await client.query("RELEASE SAVEPOINT syswf_last_pass_seed");
    }
    return { row: rowToSystemWorkflowControlRow(rows[0]), applied: true };
}

/**
 * Write the sanitized latest pass summary and atomically bump pass counters.
 * Strips any fields outside `ToolsSandboxCleanupPassSummary` before persisting.
 */
export async function writeSystemWorkflowLastPass(
    runner: PgQueryRunner,
    schema: string,
    input: {
        ref: string;
        summary: ToolsSandboxCleanupPassSummary;
        incrementPassCount?: boolean;
        incrementProviderlessCount?: boolean;
    },
): Promise<SystemWorkflowControlRow> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    const sanitized = sanitizePassSummary(input.summary);
    const passDelta = input.incrementPassCount === false ? 0 : 1;
    const providerlessDelta =
        input.incrementProviderlessCount !== undefined
            ? (input.incrementProviderlessCount ? 1 : 0)
            : (sanitized.workerHasProvider ? 0 : 1);
    const s = quoteSchemaIdent(schema);
    const { rows } = await runner.query(
        `UPDATE ${s}.system_workflow_control
            SET last_pass = $2::jsonb,
                pass_count = pass_count + $3::bigint,
                providerless_pass_count = providerless_pass_count + $4::bigint
          WHERE ref = $1
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, JSON.stringify(sanitized), passDelta, providerlessDelta],
    );
    if (rows.length === 0) {
        throw new Error(`SYSTEM_WORKFLOW_CONTROL_NOT_FOUND: control row "${cleanRef}" does not exist`);
    }
    return rowToSystemWorkflowControlRow(rows[0]);
}

/**
 * Atomically bump `pass_count` and/or `providerless_pass_count` inside a
 * transaction, fenced by exact current run id, visit id, and manager lifetime
 * under the control-row `FOR UPDATE` lock. No-op when the fence no longer matches.
 */
export async function bumpSystemWorkflowPassCountersFencedInTx(
    client: import("pg").PoolClient,
    schema: string,
    input: {
        ref: string;
        passDelta?: number;
        providerlessDelta?: number;
        fence: SystemWorkflowPassFence;
    },
): Promise<WriteSystemWorkflowLastPassFencedResult> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    const passDelta = toNonNegativeInt(input.passDelta ?? 0, "passDelta");
    const providerlessDelta = toNonNegativeInt(input.providerlessDelta ?? 0, "providerlessDelta");
    const s = quoteSchemaIdent(schema);

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla WriteSummary
    const current = await lockSystemWorkflowControl(client, schema, cleanRef);
    if (!current) {
        return { row: null, applied: false, fenceReason: "control_missing" };
    }
    const check = await verifySystemWorkflowPassFenceInTx(client, schema, cleanRef, current, input.fence);
    if (!check.ok) {
        return { row: current, applied: false, fenceReason: check.reason };
    }
    const { rows } = await client.query(
        `UPDATE ${s}.system_workflow_control
            SET pass_count = pass_count + $2::bigint,
                providerless_pass_count = providerless_pass_count + $3::bigint
          WHERE ref = $1
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, passDelta, providerlessDelta],
    );
    return { row: rowToSystemWorkflowControlRow(rows[0]), applied: true };
}

/** Atomically bump `pass_count` and/or `providerless_pass_count` by non-negative integers. */
export async function bumpSystemWorkflowPassCounters(
    runner: PgQueryRunner,
    schema: string,
    input: { ref: string; passDelta?: number; providerlessDelta?: number },
): Promise<SystemWorkflowControlRow> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    const passDelta = toNonNegativeInt(input.passDelta ?? 0, "passDelta");
    const providerlessDelta = toNonNegativeInt(input.providerlessDelta ?? 0, "providerlessDelta");
    const s = quoteSchemaIdent(schema);
    const { rows } = await runner.query(
        `UPDATE ${s}.system_workflow_control
            SET pass_count = pass_count + $2::bigint,
                providerless_pass_count = providerless_pass_count + $3::bigint
          WHERE ref = $1
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, passDelta, providerlessDelta],
    );
    if (rows.length === 0) {
        throw new Error(`SYSTEM_WORKFLOW_CONTROL_NOT_FOUND: control row "${cleanRef}" does not exist`);
    }
    return rowToSystemWorkflowControlRow(rows[0]);
}

/**
 * Reset per-run pass counters (`pass_count`, `providerless_pass_count`) to 0 inside
 * an open transaction when a new Cleanup run is admitted. When `clearStaleHoldForLifetimeId`
 * is provided, clears any hold from a DIFFERENT (older) manager lifetime while keeping
 * any hold belonging to the current lifetime intact. When `incrementRunGeneration` is true,
 * atomically increments the monotonic `run_generation` counter under the control-row FOR UPDATE lock.
 */
export async function resetSystemWorkflowPassCountersInTx(
    client: import("pg").PoolClient,
    schema: string,
    input: { ref: string; clearStaleHoldForLifetimeId?: string; incrementRunGeneration?: boolean },
): Promise<SystemWorkflowControlRow> {
    const cleanRef = requireNonEmptyTrimmed(input.ref, "ref");
    const clearForLifetime =
        input.clearStaleHoldForLifetimeId !== undefined
            ? requireNonEmptyTrimmed(input.clearStaleHoldForLifetimeId, "clearStaleHoldForLifetimeId")
            : null;
    const generationDelta = input.incrementRunGeneration ? 1 : 0;
    const locked = await lockSystemWorkflowControl(client, schema, cleanRef);
    if (!locked) {
        throw new Error(`SYSTEM_WORKFLOW_CONTROL_NOT_FOUND: control row "${cleanRef}" does not exist`);
    }
    const s = quoteSchemaIdent(schema);
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla NewLifetime
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla GenerationKey, Start
    const { rows } = await client.query(
        `UPDATE ${s}.system_workflow_control
            SET pass_count = 0,
                providerless_pass_count = 0,
                run_generation = run_generation + $3::bigint,
                hold_kind = CASE WHEN $2::text IS NOT NULL AND hold_lifetime_id IS DISTINCT FROM $2 THEN NULL ELSE hold_kind END,
                hold_run_id = CASE WHEN $2::text IS NOT NULL AND hold_lifetime_id IS DISTINCT FROM $2 THEN NULL ELSE hold_run_id END,
                hold_lifetime_id = CASE WHEN $2::text IS NOT NULL AND hold_lifetime_id IS DISTINCT FROM $2 THEN NULL ELSE hold_lifetime_id END,
                hold_at = CASE WHEN $2::text IS NOT NULL AND hold_lifetime_id IS DISTINCT FROM $2 THEN NULL ELSE hold_at END
          WHERE ref = $1
         RETURNING ${systemWorkflowControlColumns(s)}`,
        [cleanRef, clearForLifetime, generationDelta],
    );
    return rowToSystemWorkflowControlRow(rows[0]);
}

/**
 * Read sanitized ToolsSandbox cleanup queue health from one consistent snapshot:
 * counts (`pending`, `inProgress`, `failing`), `oldestOpenSeconds`, `openOver5m`,
 * and top sanitized `last_error_code` counts (unknown codes aggregated into `"OTHER"`).
 * Carries no sandbox, session, cleanup, allocation, or user ids and no actor names.
 */
export async function readToolsSandboxCleanupHealth(
    runner: PgQueryRunner,
    schema: string,
    opts?: {
        failingThreshold?: number;
        openOverSeconds?: number;
        topErrorCodesLimit?: number;
        now?: Date;
    },
): Promise<ToolsSandboxCleanupHealth> {
    const failingThreshold = Math.max(1, Math.trunc(opts?.failingThreshold ?? 10));
    const openOverSeconds = Math.max(1, Math.trunc(opts?.openOverSeconds ?? 300));
    const topLimit = Math.max(0, Math.min(5, Math.trunc(opts?.topErrorCodesLimit ?? 5)));
    const s = quoteSchemaIdent(schema);
    const { rows: [r] } = await runner.query(
        `WITH ref_time AS (
            SELECT COALESCE($1::timestamptz, now()) AS ts
        ), open_rows AS (
            SELECT c.status, c.attempts, c.created_at, c.last_error_code
              FROM ${s}.tools_sandbox_cleanup c
             WHERE c.status <> 'completed'
        ), agg AS (
            SELECT
                COUNT(*) FILTER (WHERE o.status = 'pending')::int AS pending,
                COUNT(*) FILTER (WHERE o.status = 'in_progress')::int AS in_progress,
                COUNT(*) FILTER (WHERE o.attempts >= $2)::int AS failing,
                CASE
                    WHEN MIN(o.created_at) IS NULL THEN NULL
                    ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (rt.ts - MIN(o.created_at)))))::int
                END AS oldest_open_seconds,
                COUNT(*) FILTER (WHERE (rt.ts - o.created_at) > ($3 * interval '1 second'))::int AS open_over_5m
              FROM ref_time rt
              LEFT JOIN open_rows o ON TRUE
             GROUP BY rt.ts
        ), codes AS (
            SELECT
                CASE WHEN o.last_error_code = ANY($4::text[]) THEN o.last_error_code ELSE 'OTHER' END AS code,
                COUNT(*)::int AS count
              FROM open_rows o
             WHERE o.last_error_code IS NOT NULL
               AND length(btrim(o.last_error_code)) > 0
             GROUP BY 1
             ORDER BY count DESC, code ASC
             LIMIT $5
        )
        SELECT
            agg.pending,
            agg.in_progress,
            agg.failing,
            agg.oldest_open_seconds,
            agg.open_over_5m,
            COALESCE(
                (SELECT jsonb_agg(jsonb_build_object('code', codes.code, 'count', codes.count) ORDER BY codes.count DESC, codes.code ASC) FROM codes),
                '[]'::jsonb
            ) AS top_error_codes
          FROM agg`,
        [
            opts?.now ?? null,
            failingThreshold,
            openOverSeconds,
            [...TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES],
            topLimit,
        ],
    );
    const rawCodes = Array.isArray(r?.top_error_codes) ? r.top_error_codes : [];
    return {
        pending: Number(r?.pending ?? 0),
        inProgress: Number(r?.in_progress ?? 0),
        failing: Number(r?.failing ?? 0),
        oldestOpenSeconds: r?.oldest_open_seconds === null || r?.oldest_open_seconds === undefined
            ? null
            : Number(r.oldest_open_seconds),
        openOver5m: Number(r?.open_over_5m ?? 0),
        topErrorCodes: rawCodes.map((entry: any) => ({
            code: sanitizeToolsSandboxCleanupErrorCode(entry?.code),
            count: Number(entry?.count ?? 0),
        })),
    };
}

/** Extract normalized, sorted, deduplicated non-null ToolsSandbox provider ids from a worker capability record. */
export function extractWorkerToolsSandboxProviderIds(worker: Pick<WorkerRow, "info">): string[] {
    const info = worker?.info;
    const caps = info && typeof info === "object" ? (info as Record<string, unknown>).capabilities : undefined;
    const raw = caps && typeof caps === "object"
        ? (caps as Record<string, unknown>)[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]
        : undefined;
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    for (const entry of raw) {
        if (typeof entry !== "string") continue;
        const trimmed = entry.trim();
        if (!trimmed || trimmed === NULL_TOOLS_SANDBOX_PROVIDER_ID) continue;
        seen.add(trimmed);
    }
    return [...seen].sort();
}

/**
 * Compare normalized ToolsSandbox provider sets across live Workers from the
 * `workers` registry. Returns counts and `fleetNonUniform` only (no worker ids,
 * no provider ids, no actor names).
 */
export function summarizeToolsSandboxWorkerFleet(
    workers: readonly WorkerRow[],
    opts?: { liveWindowMs?: number; pool?: string; now?: Date },
): ToolsSandboxWorkerFleetStatus {
    const baseWindowMs = Math.max(1_000, Math.trunc(opts?.liveWindowMs ?? LIVE_WORKER_DEFAULT_WINDOW_MS));
    const nowMs = (opts?.now ?? new Date()).getTime();
    let liveWorkerCount = 0;
    let workersWithProvidersCount = 0;
    let providerlessWorkerCount = 0;
    const distinctSets = new Set<string>();

    for (const worker of workers) {
        if (opts?.pool !== undefined && worker.pool !== opts.pool) continue;
        const systemAgents = (worker.state?.["system-agents"] ?? undefined) as { heartbeatMs?: unknown } | undefined;
        const heartbeatMs =
            typeof systemAgents?.heartbeatMs === "number"
            && Number.isFinite(systemAgents.heartbeatMs)
            && systemAgents.heartbeatMs > 0
                ? systemAgents.heartbeatMs
                : 0;
        const liveWindowMs = Math.max(baseWindowMs, 3 * heartbeatMs);
        const updatedAtMs = new Date(worker.updatedAt).getTime();
        if (!Number.isFinite(updatedAtMs) || updatedAtMs < nowMs - liveWindowMs) continue;

        liveWorkerCount += 1;
        const providerIds = extractWorkerToolsSandboxProviderIds(worker);
        if (providerIds.length > 0) {
            workersWithProvidersCount += 1;
        } else {
            providerlessWorkerCount += 1;
        }
        distinctSets.add(JSON.stringify(providerIds));
    }

    return {
        liveWorkerCount,
        workersWithProvidersCount,
        providerlessWorkerCount,
        distinctProviderSetCount: distinctSets.size,
        fleetNonUniform: distinctSets.size > 1,
    };
}
