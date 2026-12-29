import { identityParentMissing, identityParentUnavailable } from "./identity-base.js";
import { isTransientCmsError } from "./cms-retry.js";
import { createPgIdentityToolCallStore, type IdentityToolCallStore } from "./identity-tool-audit.js";
import { createPgRunAsMeEligibilityStore, type RunAsMeEligibilityStore } from "./identity-eligibility-store.js";
import { normalizeCapabilityState, type CapabilityState } from "./capability-catalog.js";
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

import { randomUUID } from "crypto";
import { verifyCmsStore } from "./store-lifecycle.js";
import { CANVAS_LIVE_STATE_MAX_BYTES } from "./canvas-support.js";
import { mergeProfileReceipts, profileReceiptOmittedSessions } from "./profile-receipts.js";
import { ProviderStore } from "./provider-store.js";
import { FeatureStore } from "./feature-store.js";
import { MotdStore } from "./motd-store.js";
import { WebhookStore } from "./webhook-store.js";
import { redactWebhookCapabilities } from "./webhook-validation.js";
import { isSystemSessionSharingRefusal, systemSessionProtectedError, systemSessionSharingError, type SessionOwnerInfo, type SessionSummaryState, type TurnControlKind, type TurnControlAddResult, type TurnStartResult, type TurnLookInput, type TurnLookRow, type TurnEndKind, type TurnEndOptions, type TurnEndResult, type TurnControl, type TurnStartRecord } from "./types.js";
import type { MessageSender } from "./message-sender.js";
import { TurnControlUnavailableError } from "./turn-control-contract.js";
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

/** Transaction-local request for the identity name of one new root (read by the 0115 BEFORE INSERT trigger). */
const IDENTITY_NAME_GUC = "pilotswarm.identity_id";
/** Read by the 0115 BEFORE INSERT trigger: <session_id> chr(31) <stored picker context JSON>; transaction-local. */
const IDENTITY_BIND_CONTEXT_GUC = "pilotswarm.identity_bind_context";
/** Read by the 0115 BEFORE INSERT trigger: <session_id> chr(31) <provider pin>, for exactly that root. */
const IDENTITY_BINDING_GUC = "pilotswarm.identity_binding";
import { workflowEventActorView } from "./workflow/actor-view.js";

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
    /** The parent's persisted provider pin (CMS 0115); the live parent, its run and the child must carry the same one. */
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
    /** Identity sessions (migration 0115): 'user' = bound to its owner's identity, never shared. */
    identityMode?: SessionIdentityMode;
    /** The identity a user-mode session is bound to (null for managed sessions). */
    identity?: { provider: string; subject: string } | null;
    /** The stored identity name (migration 0115): an exact registered id when it was stored. */
    identityId?: string | null;
    /** The tree's provider pin (migration 0115), when the row was read with it; resolved together with identityId. */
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
    /** Identity sessions (migration 0115). Absent on stores that predate it (= managed). */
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
        /**
         * Row 13: this create is a Workflow agent step under `parentSessionId` (a Workflow). An existing live row with this id
         * is used only when it is that Workflow's child with the Workflow's identity name, provider binding and owner pair (and
         * tree root, in an owner-bound tree); anything else refuses with IDENTITY_STEP_MISMATCH before any write.
         */
        workflowStep?: boolean;
        /**
         * Identity sessions (migration 0115): "user" creates a ROOT bound to `owner`'s identity (only when
         * the sealed identity registry lists an owner-bound identity). Children never pass it: they inherit their parent's identity.
         */
        identityMode?: SessionIdentityMode;
        /** The registered identity a new ROOT binds to (migration 0115), already bind-checked; children inherit. */
        identityId?: string | null;
        /** The verified provider pin of `identityId` (migration 0115). A ROOT needs both; storage never defaults (BC14). */
        identityPin?: string | null;
        /** The create boundary's admission of an owner-bound root (admitIdentityRoot); required with an explicit registry. */
        identityAdmission?: unknown;
        /** An explicit trusted bootstrap of an owner-bound root by a platform-owned writer; never from a request. */
        trustedBootstrap?: boolean;
        /**
         * Requirement 16 (migration 0115): a ROOT's identity picker context, the one its create boundary verified. Stored
         * once and never changed; a child stores none (it reads its root's).
         */
        identityBindContext?: { surface: string; personSignedIn: boolean } | null;
    }): Promise<void>;
    /** Requirement 16 (migration 0115): the stored picker context of the session's tree root; null when it has none. */
    getTreeBindContext?(sessionId: string): Promise<{ surface: IdentityBindContext["surface"]; personSignedIn: boolean } | null>;
    /**
     * Whether this store holds session identities (migration 0115). PgSessionCatalog always answers true: the identity
     * migrations run on every deployment. Another store may answer false; then every session is managed.
     */
    identitySchemaAvailable?(): boolean;
    /** Identity of a live session (migration 0115); null when missing or deleted. Optional for other stores. */
    getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null>;
    /**
     * Identities of the given live sessions (missing/deleted ids are absent from the map). includeDeleted also
     * answers for soft-deleted sessions, so a deleted owner-bound session's facts stay private.
     */
    getSessionIdentities?(sessionIds: string[], opts?: { includeDeleted?: boolean }): Promise<Map<string, SessionIdentity>>;
    /** Identity sessions (migration 0116): the token approval/handoff/cache store. Optional for other stores. */
    identityTokenStore?(): IdentityTokenStore;
    /** The audit of every tool call made as the user (migration 0116). */
    identityToolCallStore?(): IdentityToolCallStore;
    /** The published owner-bound eligibility of named agents (migration 0117). Optional for other stores. */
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
    turnStart(sessionId: string, turn: number, records?: TurnStartRecord[], workerNodeId?: string, attemptId?: string): Promise<TurnStartResult>;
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
export class PgSessionCatalog implements SessionCatalog {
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

    /** Identity sessions: the token store on this catalog's pool and schema (migration 0116). */
    identityTokenStore(): IdentityTokenStore {
        this._identityTokenStore ??= createPgIdentityTokenStore({
            pool: this.pool, schema: this.sql.schema,
            requireRowSecurity: String(process.env[IDENTITY_TOKEN_LIVE_ENV] ?? "").trim() === "1",
        });
        return this._identityTokenStore;
    }

    private _identityToolCallStore: IdentityToolCallStore | null = null;

    /** The audit of every tool call made as the user (migration 0116). */
    identityToolCallStore(): IdentityToolCallStore {
        this._identityToolCallStore ??= createPgIdentityToolCallStore({ pool: this.pool, schema: this.sql.schema });
        return this._identityToolCallStore;
    }

    private _runAsMeEligibilityStore: RunAsMeEligibilityStore | null = null;

    /** The published owner-bound eligibility of named agents (migration 0117). */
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
        // Migration 0116: owner-bound token rows are served only to connections that carry this release's epoch. The pool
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
     * Migrations 0115 and 0118: record each stored identity name's sharing policy from this process's sealed registry, so the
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
     * Always true: every deployment has the migration-0115 session identity columns. Kept for the SessionCatalog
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

    async createWorkflowSession(sessionId: string, opts: {
        parentSessionId: string | null;
        owner: SessionOwnerInfo | null;
        creationConfig: Record<string, unknown>;
        afterClaim?: (client: import("pg").PoolClient) => Promise<void>;
        service?: { kind: string; of: string | null } | null;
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
            // The root's name and pin from its boundary, read by the 0115 trigger for exactly this id. A child
            // inherits; a child that names a pair is compared with its parent's in the trigger.
            if (rootName) await client.query("SELECT set_config($1, $2, true)", [IDENTITY_NAME_GUC, `${rootName}\x1f${sessionId}`]);
            if (rootKey) await client.query("SELECT set_config($1, $2, true)", [IDENTITY_BINDING_GUC, `${sessionId}\x1f${rootKey}`]);
            const { rows } = await client.query(
                `SELECT "${this.sql.schema}".cms_create_workflow_session($1, $2, $3::jsonb) AS created`,
                [sessionId, opts.parentSessionId, JSON.stringify(opts.creationConfig)],
            );
            if (rootName) await client.query("SELECT set_config($1, '', true)", [IDENTITY_NAME_GUC]);
            if (rootKey) await client.query("SELECT set_config($1, '', true)", [IDENTITY_BINDING_GUC]);
            if (rows[0]?.created !== true) {
                await client.query("ROLLBACK");
                return { created: false };
            }
            // A throw here is caught below: the claim is rolled back.
            if (opts.afterClaim) await opts.afterClaim(client);
            // Stage 2.2: an agent's test bench is a service session from its first commit, so no list ever shows it.
            if (opts.service?.kind) {
                await client.query(`UPDATE "${this.sql.schema}".sessions SET service_kind = $2, service_of = $3 WHERE session_id = $1`,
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
        /** Row 13: a Workflow agent step; see the interface. */
        workflowStep?: boolean;
        /** Identity sessions (migration 0115); see the interface. */
        identityMode?: SessionIdentityMode;
        /** The registered identity a new root binds to (migration 0115); resolved and bind-checked by the caller. */
        identityId?: string | null;
        /**
         * The verified provider pin of `identityId` (migration 0115), from the create boundary (rootIdentityBinding). A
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
        /** Requirement 16 (migration 0115); see the interface. */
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
            await client.query("BEGIN");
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
            if (opts?.parentSessionId) await this.lockLiveParent(client, opts.parentSessionId, Boolean(opts.childBudget && !opts.isSystem));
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
                // Read by the 0115 BEFORE INSERT trigger; transaction-local and cleared right after the create proc.
                await client.query("SELECT set_config($1, $2, true)",
                    [IDENTITY_REQUEST_GUC, identityRequestValue(identityOwner.provider, identityOwner.subject, sessionId)]);
            }
            if (writeName) {
                // Read by the 0115 BEFORE INSERT trigger for exactly this session id; transaction-local, cleared below.
                await client.query("SELECT set_config($1, $2, true)", [IDENTITY_NAME_GUC, `${writeName}\x1f${sessionId}`]);
            }
            if (bindContext) {
                // Read by the 0115 BEFORE INSERT trigger for exactly this root; transaction-local, cleared below.
                await client.query("SELECT set_config($1, $2, true)", [IDENTITY_BIND_CONTEXT_GUC, `${sessionId}\x1f${JSON.stringify(bindContext)}`]);
            }
            // Requirement 2: a root is pinned to the provider binding of its identity as the sealed registry has it now.
            // Read by the 0115 BEFORE INSERT trigger for exactly this root; transaction-local, cleared below. A child
            // inherits its parent's key in the trigger.
            const bindingKey = identityPin;
            if (bindingKey) await client.query("SELECT set_config($1, $2, true)", [IDENTITY_BINDING_GUC, `${sessionId}\x1f${bindingKey}`]);
            if (useVisibilityCreate) {
                await client.query(
                    `SELECT ${this.sql.fn.createSession}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                    [...baseArgs, opts?.splashMobile ?? null, identityOwner ? "private" : (opts?.visibility ?? null)],
                );
            } else if (useSplashMobileCreate) {
                await client.query(
                    `SELECT ${this.sql.fn.createSession}($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
                    [...baseArgs, opts?.splashMobile ?? null],
                );
            } else {
                await client.query(
                    `SELECT ${this.sql.fn.createSession}($1, $2, $3, $4, $5, $6, $7, $8)`,
                    baseArgs,
                );
            }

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

            if (supportsCreationConfig) {
                // The create procedure locks even a conflicting row. Keep a workflow's
                // first grant/input immutable across concurrent creates and retries.
                // The caller learns the row is not its own by reading it back
                // (PilotSwarmClient.createSession refuses a workflow session's id).
                const { rows } = await client.query(
                    `SELECT creation_config FROM "${this.sql.schema}".sessions WHERE session_id = $1 FOR UPDATE`,
                    [sessionId],
                );
                if (rows[0]?.creation_config?.workflow) {
                    await client.query("ROLLBACK");
                    return;
                }
            }

            // Creation config rides the same transaction as a raw UPDATE, like
            // the service columns below — the create proc's signature stays
            // untouched, and a pre-0072 database simply skips the write (the
            // in-memory map still covers the same-process path there).
            if (useCreationConfig) {
                await client.query(
                    `UPDATE "${this.sql.schema}".sessions SET creation_config = $2::jsonb WHERE session_id = $1`,
                    [sessionId, JSON.stringify(opts!.creationConfig)],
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

        await this.pool.query(
            `SELECT ${this.sql.fn.updateSession}($1, $2)`,
            [sessionId, JSON.stringify(jsonUpdates)],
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
    async turnStart(sessionId: string, turn: number, records: TurnStartRecord[] = [], workerNodeId?: string, attemptId?: string): Promise<TurnStartResult> {
        const hasAttempt = attemptId !== undefined;
        const { rows } = await this.turnControlQuery(
            "turnStart",
            hasAttempt
                ? `SELECT ${this.sql.fn.turnStart}($1, $2, $3::jsonb, $4::text, $5::text) AS r`
                : `SELECT ${this.sql.fn.turnStart}($1, $2, $3::jsonb, $4::text) AS r`,
            hasAttempt
                ? [sessionId, turn, JSON.stringify(records), workerNodeId ?? null, attemptId]
                : [sessionId, turn, JSON.stringify(records), workerNodeId ?? null],
        );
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
        const values = [sessionId, turn, cursor, kind, carried];
        const end = `SELECT ${this.sql.fn.turnEnd}($1, $2, $3, $4, $5::bigint[]) AS r`;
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
    async softDeleteSession(sessionId: string): Promise<void> {
        try {
            await this.pool.query(
                `SELECT ${this.sql.fn.softDeleteSession}($1)`,
                [sessionId],
            );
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
        // Service columns join the raw table (same reasoning as getSession —
        // never widen a shared proc's RETURNS TABLE).
        const { rows } = await this.pool.query(
            `SELECT g.*, s.session_kind, s.service_kind, s.service_of, s.workflow_ref, s.context_tier, s.model_resolution_source,
                    1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.listSessions}($1, $2) g
               JOIN "${this.sql.schema}".sessions s ON s.session_id = g.session_id`,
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
        const { rows } = await this.pool.query(
            `SELECT g.*, s.session_kind, s.service_kind, s.service_of, s.workflow_ref, s.context_tier, s.model_resolution_source,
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
               FROM ${this.sql.fn.listSessionsPage}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) g
               JOIN "${this.sql.schema}".sessions s ON s.session_id = g.session_id
               LEFT JOIN "${this.sql.schema}".sessions r ON r.session_id = COALESCE(s.root_session_id, s.session_id)`,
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
        const { rows } = await this.pool.query(
            `SELECT g.*, s.session_kind, s.service_kind, s.service_of, s.workflow_ref, s.context_tier, s.model_resolution_source,
                    1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.listSessionsVisible}($1, $2, $3, $4, $5) g
               JOIN "${this.sql.schema}".sessions s ON s.session_id = g.session_id`,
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
        // Join later-added session columns from the raw sessions table in the
        // same round-trip rather than widening the shared cms_get_session
        // proc's RETURNS TABLE — a proc-shape change breaks re-application of
        // the earlier migration that CREATE-OR-REPLACEs it with the old shape.
        const { rows } = await this.pool.query(
                `SELECT g.*, s.transcript_epoch, s.last_regenerated_at, s.session_kind, s.service_kind, s.service_of,
                    s.workflow_ref, s.context_tier, s.model_resolution_source, s.turn_high,
                    1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.getSession}($1, $2, $3) g
               JOIN "${this.sql.schema}".sessions s ON s.session_id = g.session_id`,
            [sessionId, placement?.provider ?? null, placement?.subject ?? null],
        );
        return rows.length > 0 ? rowToSessionRow(rows[0]) : null;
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
     * (sharingRefusalFor); the migration 0118 triggers are the backstop.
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
        try {
            await this.refuseIdentitySharing(sessionId, access);
            await this.pool.query(
                `SELECT ${this.sql.fn.grantSessionShare}($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                    sessionId,
                    grantee.provider,
                    grantee.subject,
                    grantee.email ?? null,
                    grantee.displayName ?? null,
                    access,
                    grantedBy?.provider ?? null,
                    grantedBy?.subject ?? null,
                ],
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
        // Identity columns join the raw session row (children carry their root's identity) rather than
        // widening the shared access proc's RETURNS TABLE.
        const { rows } = await this.pool.query(
            `SELECT a.*, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
               FROM ${this.sql.fn.getSessionAccess}($1, $2, $3) a
               LEFT JOIN "${this.sql.schema}".sessions s ON s.session_id = $1`,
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
        // (management-client listSessionsPage): set transaction-locally for the listing function (migration 0115).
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
        // Members apply each stored identity name's current registered visibility, as the group's count and scoped pages
        // do (migration 0115): set transaction-locally for the listing function.
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            await client.query(`SELECT set_config('pilotswarm.identity_visibility', $1, true)`, [JSON.stringify(identityListingVisibility())]);
            const { rows } = await client.query(
                `SELECT g.*, s.session_kind, 1 AS _row_marker, s.identity_binding, s.identity_provider, s.identity_subject, s.identity
                   FROM ${this.sql.fn.listGroupSessions}($1, $2, $3) g
                   JOIN "${this.sql.schema}".sessions s ON s.session_id = g.session_id`,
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
        const { rows } = await this.pool.query(
            hasAttempt
                ? `SELECT ${this.sql.fn.completeTurnWriteback}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24::text) AS has_controls`
                : `SELECT ${this.sql.fn.completeTurnWriteback}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23) AS has_controls`,
            params,
        );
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
 * Validate an identity-session create request (migration 0115) and return the identity it binds.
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
    const session: SessionRow = {
        sessionId: row.session_id,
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
