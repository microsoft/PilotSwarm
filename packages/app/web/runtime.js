import { NodeSdkTransport } from "pilotswarm/host";
import { identityToolCallView } from "pilotswarm-sdk";
import { sessionToolsSandboxForViewer, systemSessionSharingError, workflowApprovalAnswers, workflowReaderView, IdentitySessionError, IDENTITY_TRANSPORT_INCOMPATIBLE, IDENTITY_FACTS_DISABLED, IDENTITY_TOOL_NOT_SUPPORTED, identitySessionsEnabled, assertNoUserSessionSettings, RESTRICTIVE_IDENTITY_FEATURES, registeredIdentityFeatures, ownerBoundIdentitiesFeatures, ownerBoundIdentityIds, canvasScriptIdentityIds, runAsMeEligibilityFromSnapshot, identityAgentLimit, runAsMeCopyKey, WORKFLOWS_NOT_AS_YOU } from "pilotswarm-sdk";
import { isRestrictedClient, personSignedIn } from "./auth/client-restriction.js";
import { discoveryContext, identityRegistry, sealIdentityRegistry, legacyIdentityPins, DEFAULT_IDENTITY_MODE, identitySharingFor, sharingRefusalFor, SharingDisabledError, identityBindError, identityCreateRefusal, IDENTITY_BIND_CHECK_UNAVAILABLE } from "pilotswarm-sdk";
import { readCreateInput } from "./identity-create-input.js";
import { assertNoIdentityRebind } from "./identity-rebind-guard.js";
import { resolveAuthProviderId } from "./auth/config.js";
import { sealIdentityToken, keyProviderFromEnv, identityTokenConfigFromEnv, isAuthenticIdentityTokenKeyProvider, identityTokenHandoffBinding, resolveIdentityTokenResources, getIdentityTokenResource, credentialTargetOf, identityTokenTargetBinding, encodeDelegatedCredential, IDENTITY_TOKEN_NOT_IDENTITY_TREE, IDENTITY_TOKEN_REQUEST_NOT_FOUND, IDENTITY_TOKEN_HANDOFF_MAX_TTL_MS, sanitizeIdentityTokenRequestedScope } from "pilotswarm-sdk";
import { createPortalDelegatedCredentialProviders, assertPortalCredentialSettings } from "./identity-credential-providers.js";
import { identityTokenRouteError, IDENTITY_TOKEN_ROUTE_METHODS } from "./identity-token-route-errors.js";
import { identityTokenDiagnostics } from "./identity-providers/entra-portal.js";
import { adminCanAccessResource, adminCapabilities, ADMIN_SCOPE_POLICY_VERSION, getOperation, isOwnerOnlyArtifact, normalizeCanvasSlot, CANVAS_SLOT_ERROR } from "pilotswarm-sdk/api";
import { projectFleetAccounting, projectUserAccounting, projectAgentWorkerState, projectWorker } from "pilotswarm-sdk/api";
import {
    loadAuthzConfig,
    normalizeVisibility,
    getMethodAccess,
    evaluateSessionAccess,
    relationFor,
    forbiddenError,
    notFoundError,
} from "./authz.js";

/** Denial reasons the owner's tab may report; anything else is logged as unspecified. */
const IDENTITY_TOKEN_DENY_REASONS = new Set(["deny_button", "signin_failed"]);

/**
 * Agent-package copy selector off the wire ({scope, ownerProvider,
 * ownerSubject}) — which same-named copy an op targets. `scopeless` drops the
 * scope field for ops where `scope` means something else (setAgentPackageScope's
 * TARGET). Authorization stays in the registry procs, which re-check the
 * RESOLVED row against the actor.
 */
function packageSelectorParams(params, opts = {}) {
    const scope = params?.scope === "shared" || params?.scope === "user" ? params.scope : null;
    const provider = typeof params?.ownerProvider === "string" && params.ownerProvider.trim() ? params.ownerProvider.trim() : null;
    const subject = typeof params?.ownerSubject === "string" && params.ownerSubject.trim() ? params.ownerSubject.trim() : null;
    const selector = {
        ...(!opts.scopeless && scope ? { scope } : {}),
        ...(provider && subject ? { ownerProvider: provider, ownerSubject: subject } : {}),
    };
    return Object.keys(selector).length > 0 ? selector : null;
}

// Owner-bound canvases: canvas KV follows PILOTSWARM_USER_SESSION_CANVAS_KV; canvas files are always off.
/**
 * An identity-by-identity answer for a creatable row, or nothing when one answer is right for every non-default identity
 * (only one is registered and it is owner-bound) or no viewer is known. It names only the identities this viewer may
 * discover, by the rule of listBindableIdentities; `discovery` is that rule's { principal, ctx }. `limit` answers for an
 * identity that is not owner-bound: why it cannot use the row, or null. Such an identity is named only then.
 */
function perIdentityAnswers(discovery, answer, limit = () => null) {
    const registry = identityRegistry();
    const owners = ownerBoundIdentityIds();
    if (!discovery || registry.ids().length < 2) return {};
    const limited = registry.ids().filter((id) => !owners.includes(id)).map((id) => [id, limit(id)]).filter(([, answered]) => answered);
    if (limited.length === 0 && registry.ids().length === 2 && owners.length === 1 && registry.defaultIdentity().id !== owners[0]) return {};
    let visible;
    try { visible = new Set(registry.listBindable(discovery.principal, discovery.ctx).identities.map((row) => row.id)); } catch { return {}; }
    return { identities: Object.fromEntries([...owners.map((id) => [id, answer(id)]), ...limited].filter(([id]) => visible.has(id))) };
}

/** Rows while owner-bound sessions are off: where there are other identities to choose from, only the owner-bound ones are off. */
function rowsWithOwnerBoundOff(rows, discovery) {
    const off = { eligible: false, reason: "This identity is unavailable on this deployment" };
    const answers = perIdentityAnswers(discovery, () => off);
    if (!answers.identities) return rows;
    const combined = ownerBoundIdentityIds().length ? off : { eligible: true, reason: null };
    return rows.map((row) => (row && typeof row === "object" ? { ...row, runAsMe: { ...combined, ...answers } } : row));
}

const IDENTITY_CANVAS_KV_METHODS = new Set(["readCanvasKv", "writeCanvasKv"]);
const IDENTITY_CANVAS_PORTAL_UNSUPPORTED = new Set([...IDENTITY_CANVAS_KV_METHODS, "canvasWorkspace"]);

/**
 * START-ID: a create's input with its one selection applied: the normalized identityId (or none, for omission) in place
 * of every selector key. readCreateInput has refused anything else first, by raw presence.
 */
function withSelection(params, selection) {
    const { identity: _identity, identityId: _identityId, ...rest } = params ?? {};
    return selection.identityId !== undefined ? { ...rest, identityId: selection.identityId } : rest;
}

/** A named create answers only with the root bound to exactly the requested name; anything else is the fixed 503. */
function assertNamedEcho(created, selection, named) {
    if (named && created?.identityId !== selection.identityId) throw identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE);
    return created;
}

function normalizeParams(params) {
    return params && typeof params === "object" ? params : {};
}

/**
 * Phase 3 I7 (OQ2, owner decision 27 Nov): a re-run plan as a caller who can read the session but not start its Workflows
 * reads it: the revision's fit only ({ target, source, fits }), never its problems or changed reused steps, the supply
 * contract, a supply preview, the carried messages or a grant, and allowed: false. Each field is chosen here (review H2), so
 * nothing derived from them is kept either: in supply mode the first step (runs.first, the supplied outcome's route) is null and
 * agent_memory (which steps that route reaches) is left out of the warnings, as is changed_reused_step everywhere.
 */
function rerunPlanForReader(read) {
    const plan = read?.rerunPlan;
    if (!plan || typeof plan !== "object" || Array.isArray(plan)) return read;
    const supply = plan.mode === "supply";
    const hidden = new Set(supply ? ["changed_reused_step", "agent_memory"] : ["changed_reused_step"]);
    return { ...read, rerunPlan: {
        of: plan.of ?? null,
        from: plan.from ?? null,
        mode: plan.mode ?? null,
        modesAvailable: Array.isArray(plan.modesAvailable) ? plan.modesAvailable : [],
        revision: { target: plan.revision?.target ?? null, source: plan.revision?.source ?? null, fits: plan.revision?.fits ?? null },
        reused: plan.reused ?? null,
        runs: { first: supply ? null : plan.runs?.first ?? null },
        dropped: Array.isArray(plan.dropped) ? plan.dropped : [],
        warnings: Array.isArray(plan.warnings) ? plan.warnings.filter((warning) => !hidden.has(warning?.code)) : [],
        allowed: false,
        blockedReason: "Only the owner or an admin can start a Workflow.",
    } };
}

function clampInteger(value, defaultValue, min, max) {
    if (value == null) return defaultValue;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return defaultValue;
    return Math.max(min, Math.min(Math.trunc(numeric), max));
}

function normalizeSessionPageOptions(params) {
    const limit = clampInteger(params.limit, 50, 1, 200);
    const includeDeleted = params.includeDeleted === true;
    const systemFilter = params.systemFilter == null ? "all" : String(params.systemFilter);
    if (!new Set(["all", "only", "exclude"]).has(systemFilter)) {
        throw new Error("listSessionsPage systemFilter must be one of: all, only, exclude");
    }
    if (params.cursor != null && typeof params.cursor !== "object") {
        throw new Error("listSessionsPage cursor must be an object when provided");
    }
    const rawCursor = params.cursor ?? null;
    let cursor = null;

    if (rawCursor) {
        const updatedAt = Number(rawCursor.updatedAt);
        const sessionId = String(rawCursor.sessionId || "").trim();
        if (!Number.isFinite(updatedAt)) {
            throw new Error("listSessionsPage cursor.updatedAt must be a finite number");
        }
        if (!sessionId) {
            throw new Error("listSessionsPage cursor.sessionId must be a non-empty string");
        }
        cursor = { updatedAt, sessionId };
    }

    let updatedAfter = null;
    if (params.updatedAfter != null) {
        const numericUpdatedAfter = Number(params.updatedAfter);
        if (!Number.isFinite(numericUpdatedAfter)) {
            throw new Error("listSessionsPage updatedAfter must be a finite number");
        }
        updatedAfter = numericUpdatedAfter;
    }

    return {
        limit,
        cursor,
        includeDeleted,
        systemFilter,
        ...(updatedAfter != null ? { updatedAfter } : {}),
    };
}

function normalizeTopEventEmitterOptions(params) {
    if (params.since == null) {
        throw new Error("getTopEventEmitters since is required");
    }
    const since = new Date(params.since);
    if (Number.isNaN(since.getTime())) {
        throw new Error("getTopEventEmitters since must be a valid date");
    }
    return {
        since,
        limit: clampInteger(params.limit, 20, 1, 100),
    };
}

/** This transport cannot enforce identity isolation, so session calls are refused. */
function identityTransportIncompatibleError() {
    return new IdentitySessionError(
        "Refused: this portal's transport cannot enforce identity-session isolation.", IDENTITY_TRANSPORT_INCOMPATIBLE, 503);
}

function normalizeSessionOwner(authContext) {
    const principal = authContext?.principal;
    return normalizeOwnerPrincipal(principal);
}

function normalizeOwnerPrincipal(principal) {
    const provider = String(principal?.provider || "").trim();
    const subject = String(principal?.subject || "").trim();
    if (!provider || !subject) return null;
    return {
        provider,
        subject,
        email: String(principal?.email || "").trim() || null,
        displayName: String(principal?.displayName || "").trim() || null,
    };
}

/**
 * An event of an owner-bound session as a person it is shared with sees it: a sign-in request is its owner's, so its data
 * stays with the owner. The event keeps its place and number, so paging and live order do not change.
 */
function eventForViewer(event, snapshot) {
    if (snapshot?.identityMode !== "user" || snapshot.viewerIsIdentityOwner === true) return event;
    return String(event?.eventType ?? "").startsWith("identity.") ? { ...event, data: {} } : event;
}

function eventsForViewer(events, snapshot) {
    return Array.isArray(events) ? events.map((event) => eventForViewer(event, snapshot)) : events;
}

/** Identity sessions: whether the principal is the identity owner. */
function identityOwnedBy(identity, owner) {
    const provider = String(identity?.provider || "").trim();
    const subject = String(identity?.subject || "").trim();
    if (!provider || !subject || !owner) return false;
    return provider === owner.provider && subject === owner.subject;
}

/** The session a fact belongs to: its sessionId, else the id in a `session:<id>:...` scope key. */
function factSessionId(fact) {
    const direct = typeof fact?.sessionId === "string" && fact.sessionId ? fact.sessionId
        : typeof fact?.session_id === "string" && fact.session_id ? fact.session_id : null;
    if (direct) return direct;
    const scopeKey = typeof fact?.scopeKey === "string" ? fact.scopeKey
        : typeof fact?.scope_key === "string" ? fact.scope_key : "";
    return scopeKey.startsWith("session:") ? scopeKey.split(":")[1] || null : null;
}

// Placement identity: group placements are keyed off the same principal as
// owner stamping. No-auth deployments fall back to a shared anonymous user
// (lazily registered by the placement proc) so grouping keeps working there.
function placementPrincipal(authContext) {
    const principal = normalizeSessionOwner(authContext);
    if (principal) return { provider: principal.provider, subject: principal.subject };
    return { provider: "anonymous", subject: "anonymous" };
}

function requireUserPrincipal(authContext, methodName) {
    const principal = normalizeSessionOwner(authContext);
    if (!principal) {
        const err = new Error(`Portal RPC '${methodName}' requires an authenticated principal.`);
        err.code = "PORTAL_AUTH_REQUIRED";
        throw err;
    }
    return principal;
}

// New operations with no pre-model behavior to preserve: their session gate is
// enforced even during the ownership dark-launch, as session:share's is.
// readWorkflow is content-bearing (a run's outputs, KV, executions and
// message previews, and the definition's revisions), so every one of its
// selectors is gated whatever the switch says (adversarial review SF-1).
const ENFORCED_NEW_METHODS = new Set(["updateWorkflow", "sendWorkflowInput", "readWorkflow", "listSessionWorkflowDefinitions", "readSessionWorkflowDefinition",
    "readSessionWorkflowCard",
    "saveSessionWorkflowDefinition", "startSessionWorkflowDefinition", "deleteSessionWorkflowDefinition",
    // Stage 2.3: a person's Make a copy and newer package version.
    "copySessionWorkflowDefinition", "updateSessionWorkflowPackage",
    // M5-02: the identity owner's view of the calls made as them.
    "listIdentityToolCalls",
    // Durable signals & capability webhook endpoints: always enforce session ownership/write access
    // and fleet-wide metrics admin gate regardless of ownership dark-launch mode.
    "raiseSignal", "getSessionSignalState", "createSignalEndpoint", "listSignalEndpoints", "getWebhookMetrics"]);

// The artifact operations on one session's file. When the file is owner-only (a Workflow agent's base instructions,
// isOwnerOnlyArtifact; review SF-3), each of them needs session:manage on that session, enforced whatever the ownership
// switch says: a share reads the Workflow, not the composed prompt behind its agents, and cannot write such a file.
const OWNER_ONLY_ARTIFACT_METHODS = new Set(["getArtifactMetadata", "downloadArtifact", "readArtifactBase64", "uploadArtifact",
    "deleteArtifact", "setArtifactPinned"]);

// Break-glass audit coverage: every non-read session op, plus the reads that
// expose content (transcript, artifacts, history). Status polling and list
// metadata are excluded to keep the audit stream signal-dense.
const BREAK_GLASS_AUDITED = {
    any: true,
    getSessionEvents: true,
    getSessionEventsBefore: true,
    downloadArtifact: true,
    readArtifactBase64: true,
    getExecutionHistory: true,
    getLatestResponse: true,
    listSessionShares: true,
    // A workflow's view carries its run's outputs, KV and message previews.
    readWorkflow: true,
    // Stage 2.1: a definition's YAML.
    readSessionWorkflowDefinition: true,
};

// How often an unchanged role is re-confirmed in the users table.
//
// This is a heartbeat, not a cache of the decision: the request's own
// authorization always comes from the token it just presented. What it bounds
// is how stale `role_seen_at` can be for an ACTIVE portal user, which is in
// turn what the worker's staleness ceiling is measured against — so it must
// stay comfortably below that ceiling. A role that CHANGED bypasses this
// entirely and writes at once.
const SIGNIN_ROLE_REFRESH_MS = 5 * 60 * 1000;


function coerceShareSlot(raw) {
    // POST body params arrive as { slot } objects or bare numbers depending
    // on the caller; accept both, validate downstream.
    if (raw && typeof raw === "object" && raw.slot !== undefined) return Number(raw.slot);
    return Number(raw);
}

function principalLabel(authContext) {
    const p = authContext?.principal;
    return p?.email || p?.displayName || p?.subject || "";
}

// A ProviderStore refusal arrives as a ProviderError carrying one of these
// codes. Stamping `status` is how authz.js already hands the API router a
// decision (see forbiddenError/notFoundError); without it a policy refusal
// would fall through to the 500 branch and lose its message.
const PROVIDER_ERROR_STATUS = {
    PROVIDER_NOT_FOUND: 404,
    PROVIDER_FORBIDDEN: 403,
    PROVIDER_CONFLICT: 409,
    PROVIDER_INVALID: 400,
    // "…is selected by a default or system-agent override; clear that
    // routing first" — a refusal whose message is the whole value. Without
    // a status it falls to the 500 branch, which scrubs the message.
    PROVIDER_IN_USE: 409,
};

/** `?names=a,b` off the wire, or an array from the legacy /api/rpc caller. */
function providerNames(raw) {
    const list = Array.isArray(raw) ? raw : String(raw ?? "").split(",");
    return list.map((name) => String(name || "").trim()).filter(Boolean);
}

/**
 * The PortalRuntime options the portal server builds (server.js): its storage options and mode, exactly. Every deployment
 * runs the full Workflow engine and takes a person's workflow commands. Pure.
 */
export function portalRuntimeOptions(storageOptions, mode, extra = {}) {
    const { hostExtensions, toolsSandboxProviders, adminContributions, workspaceProvider, workflowCommands, identityCredentialProviders } = extra || {};
    return {
        ...storageOptions,
        mode,
        ...(hostExtensions !== undefined ? { hostExtensions } : {}),
        ...(toolsSandboxProviders !== undefined ? { toolsSandboxProviders } : {}),
        ...(adminContributions !== undefined ? { adminContributions } : {}),
        ...(workspaceProvider !== undefined ? { workspaceProvider } : {}),
        ...(workflowCommands !== undefined ? { workflowCommands } : {}),
        ...(identityCredentialProviders ? { identityCredentialProviders } : {}),
    };
}

// The tool call and its bound scope only. Titles are read live by the page; prompt text and raw paths are never served.
const PENDING_REQUEST_CONTEXT_FIELDS = Object.freeze([
    "toolName", "provider", "target", "maskedCall", "baseUrl",
]);

function credentialBrowserOf(resources, providers, resourceKey) {
    const resource = resources?.[resourceKey];
    if (!resource) return null;
    return resource.credentialBrowser
        ?? (providers?.has?.(resource.provider) ? providers.get(resource.provider)?.browser ?? null : null);
}

/** One item of the owner's approval queue: display fields only, never token material. */
function pendingIdentityTokenRequest(row, resources, providers, iso) {
    const sessionId = String(row.sessionId);
    const item = {
        requestId: String(row.requestId),
        sessionId,
        sessionShortId: sessionId.slice(0, 8),
        rootSessionId: String(row.rootSessionId),
        resource: String(row.resource),
        scope: null,
        action: String(row.action ?? ""),
        agent: String(row.agent ?? ""),
        kind: row.kind === "renewal" ? "renewal" : "approval",
        expiresAtUtc: iso(row.expiresAt),
        expiresAt: row.expiresAt,
    };
    const context = row.context && typeof row.context === "object" ? row.context : {};
    for (const field of PENDING_REQUEST_CONTEXT_FIELDS) {
        const value = context[field];
        if (typeof value !== "string" || !value.trim()) continue;
        // A request URL is served only as a base URL (no query, fragment or userinfo).
        if (field === "baseUrl" && (value.length > 512 || /[?#@\s]/.test(value))) continue;
        item[field] = value.slice(0, 512);
    }
    // The scope the broker bound to this request is the one the sign-in acquires and the only one submit accepts.
    // A row with no valid bound scope (written before binding, or malformed), or bound to a scope that is no longer
    // configured, is listed as expired with no scope: no prompt can be shown for it, and the owner can still deny it.
    const bound = identityTokenBoundScope(context.requestedScope, resources?.[row.resource]?.scope);
    if (!bound) {
        item.expired = true;
        return item;
    }
    if (!identityTokenTargetMatches(context.targetBinding, resources?.[row.resource])) {
        item.expired = true;
        return item;
    }
    item.targetBinding = context.targetBinding;
    item.scope = bound;
    // The credential provider that owns the target: the page asks that provider's sign-in for the value.
    item.credentialProvider = resources[row.resource].provider;
    const credentialRequest = resources[row.resource].request;
    const provider = credentialBrowserOf(resources, providers, row.resource);
    if (provider?.passRequest !== false && credentialRequest && Object.keys(credentialRequest).length > 0) {
        item.credentialRequest = credentialRequest;
    }
    if (provider?.displayName) {
        item.credentialBrowser = {
            displayName: String(provider.displayName),
            ...(provider.revokeUrl ? { revokeUrl: String(provider.revokeUrl) } : {}),
        };
    }
    return item;
}

/** The request's bound scope when it is a valid, canonical scope string equal to the configured one; otherwise "". */
function identityTokenBoundScope(requestedScope, configuredScope) {
    if (typeof requestedScope !== "string" || !requestedScope) return "";
    if (sanitizeIdentityTokenRequestedScope(requestedScope) !== requestedScope) return "";
    return typeof configuredScope === "string" && requestedScope === configuredScope ? requestedScope : "";
}

function identityTokenTargetMatches(binding, resource) {
    return typeof binding === "string" && binding === resourceTargetBinding(resource);
}

function resourceTargetBinding(resource) {
    return resource ? identityTokenTargetBinding(resource) : "";
}

/**
 * Share-class calls that cannot widen access: narrowing visibility to private, revoking a grant, removing a public link,
 * and reading the shares or link state to clean them up. A no-sharing identity does not refuse them, so an owner can
 * always withdraw what a tree still stores (Developer default pending Architect, Q4).
 */
const SHARE_CLEANUP_METHODS = new Set(["revokeSessionShare", "listSessionShares", "removeCanvasShareLink", "getCanvasShareLink"]);
function shareCallNarrows(method, params) {
    if (SHARE_CLEANUP_METHODS.has(method)) return true;
    return method === "setSessionVisibility" && String(params?.visibility ?? "").trim().toLowerCase() === "private";
}

export class PortalRuntime {
    constructor({
        store,
        mode,
        useManagedIdentity,
        cmsFactsDatabaseUrl,
        aadDbUser,
        cmsSchema,
        duroxideSchema,
        factsSchema,
        modelProvidersPath,
        workflowCommands,
        hostExtensions,
        toolsSandboxProviders,
        adminContributions,
        workspaceProvider,
        identityCredentialProviders,
    } = {}) {
        this.identityCredentialProviders = identityCredentialProviders ?? null;
        // What a session may use is declared per identity (policy.features); the retired PILOTSWARM_USER_SESSION_* settings
        // stop the portal here, by name.
        assertNoUserSessionSettings(process.env);
        // The identity registry is sealed here, before the transport, plugins or any request: a later registration throws.
        sealIdentityRegistry();
        // workflowCommands (Workflow): a person's workflow commands; unset, the management client's default (taken). Only a
        // test passes null.
        this.transport = new NodeSdkTransport({
            store,
            mode,
            useManagedIdentity,
            cmsFactsDatabaseUrl,
            aadDbUser,
            ...(cmsSchema ? { cmsSchema } : {}),
            ...(duroxideSchema ? { duroxideSchema } : {}),
            ...(factsSchema ? { factsSchema } : {}),
            ...(modelProvidersPath ? { modelProvidersPath } : {}),
            ...(workflowCommands !== undefined ? { workflowCommands } : {}),
            ...(hostExtensions !== undefined ? { hostExtensions } : {}),
            ...(toolsSandboxProviders !== undefined ? { toolsSandboxProviders } : {}),
            ...(adminContributions !== undefined ? { adminContributions } : {}),
            ...(workspaceProvider !== undefined ? { workspaceProvider } : {}),
        });
        this.mode = mode;
        this.started = false;
        this.startPromise = null;
        this._liveEventWakeConnected = false;
        this.authz = loadAuthzConfig();
        // Throttle repeated break-glass audit rows for the same actor+session
        // (the portal polls events continuously while a session is open).
        this._breakGlassSeen = new Map(); // key -> expiry epoch ms
        // Last role written per principal, so the sign-in write does not fire
        // on every poll. See noteSignInRole.
        this._signInRoleSeen = new Map(); // key -> { role, at }
    }

    // ── Sign-in role persistence ────────────────────────────────────────

    /**
     * Record the role this request authenticated with, so the WORKER can see
     * it later.
     *
     * The portal knows the role because it just validated a token; a worker
     * holds a session OWNER and no token, and runs turns where no request
     * exists at all (cron firings, sub-agent turns, crash recovery, replay).
     * The users table is the only place the two can meet.
     *
     * Fire-and-forget and best-effort: this is an observation, never part of
     * the request's own authorization decision, so a write failure must not
     * fail the request. The worker fails closed on a missing or stale role.
     *
     * Throttled per principal: an open portal polls continuously, and a DB
     * write per poll would be pure noise. A CHANGED role always writes
     * immediately — a demotion must not wait out the refresh interval.
     */
    noteSignInRole(authContext) {
        if (typeof this.transport.recordUserRole !== "function") return;
        const principal = normalizeSessionOwner(authContext);
        if (!principal) return;
        const role = authContext?.authorization?.role ?? null;

        const key = `${principal.provider}\u0001${principal.subject}`;
        const now = Date.now();
        const last = this._signInRoleSeen.get(key);
        if (last && last.role === role && now - last.at < SIGNIN_ROLE_REFRESH_MS) return;
        if (this._signInRoleSeen.size > 5000) this._signInRoleSeen.clear();
        this._signInRoleSeen.set(key, { role, at: now });

        this.start()
            .then(() => this.transport.recordUserRole(principal, role))
            .catch(() => {
                // Let the next request retry rather than caching a failure as
                // if it had been written.
                const current = this._signInRoleSeen.get(key);
                if (current && current.at === now) this._signInRoleSeen.delete(key);
            });
    }

    // ── Authorization (security model) ──────────────────────────────────

    /** Write one audit event. Never rejects; resolves to "recorded", "failed" or "unavailable". */
    _recordAudit(entry) {
        if (typeof this.transport.recordAuthzAudit !== "function") return Promise.resolve("unavailable");
        return Promise.resolve()
            .then(() => this.transport.recordAuthzAudit(entry))
            .then(() => "recorded", () => "failed");
    }

    /** An admin has no special access to another person's owner-bound session, shared or not: `snapshot` says whether it is one. */
    _resourceAdmin(isAdmin, snapshot = null) {
        if (snapshot?.identityMode === "user") return false;
        return adminCanAccessResource(isAdmin, this.authz.adminScope, snapshot?.isSystem);
    }

    getAuthorizationPolicy() {
        return { adminScope: this.authz.adminScope ?? "unrestricted", policyVersion: ADMIN_SCOPE_POLICY_VERSION,
            ownershipEnforced: this.authz.enforce, defaultVisibility: this.authz.defaultVisibility,
            systemVisibility: this.authz.systemVisibility };
    }

    _auditActor(authContext) {
        const principal = authContext?.principal;
        return {
            provider: principal?.provider ?? null,
            subject: principal?.subject ?? null,
            display: principal?.displayName ?? principal?.email ?? null,
        };
    }

    _shouldRecordBreakGlass(actorKey, sessionId) {
        const key = `${actorKey}\u0001${sessionId}`;
        const now = Date.now();
        const expiry = this._breakGlassSeen.get(key);
        if (expiry && expiry > now) return false;
        if (this._breakGlassSeen.size > 5000) this._breakGlassSeen.clear();
        this._breakGlassSeen.set(key, now + 15 * 60 * 1000);
        return true;
    }

    /**
     * Gate one dispatched method. Returns { snapshot } (the access snapshot
     * for session-scoped ops, so handlers can reuse it — e.g. sender
     * relation) or throws 403/404. With enforcement off, would-be denials
     * are audited and allowed through (dark launch).
     */
    async _authorizeCall(method, safeParams, authContext, { owner, isAdmin }) {
        const spec = getMethodAccess(method);
        const access = spec?.access || "authed";

        if (access === "authed" || access === "session:create" || access === "facts:read" || access === "group:list" || access === "session:list") {
            // List/read scoping happens in the case handlers (viewer-scoped
            // catalog paths); creation stamps owner+visibility there too.
            return { snapshot: null };
        }

        if (access === "fleet:read" || access === "fleet:admin") {
            if (access === "fleet:read" && isAdmin && !this._resourceAdmin(isAdmin)
                && !["getFleetStats", "getUserStats", "getSharedFactsStats", "getFactsTombstoneStats"].includes(method)) {
                throw forbiddenError("Detailed fleet diagnostics may contain private content. Use an authorized session's diagnostics instead.");
            }
            if (!isAdmin) {
                const reason = access === "fleet:admin"
                    ? "This operation requires the admin role."
                    : "Fleet-wide observability requires the admin role.";
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: method,
                    decision: this.authz.enforce ? "deny" : "would_deny",
                    reason,
                });
                if (this.authz.enforce || access === "fleet:admin" || ENFORCED_NEW_METHODS.has(method)) {
                    // fleet:admin and newly added sensitive fleet reads are hard-enforced
                    // regardless of the ownership dark-launch flag.
                    throw forbiddenError(reason);
                }
            }
            return { snapshot: null };
        }

        if (access === "facts:write") {
            await this._authorizeFactsWrite(method, safeParams, authContext, { owner, isAdmin });
            return { snapshot: null };
        }

        // The canvas KV store: reading and writing both floor on session READ.
        // Whether a read-only viewer may WRITE is the canvas policy's call,
        // decided per request inside the SDK chokepoint (canvas-kv.ts) —
        // never by handing them session:write.
        if (access === "canvas:read" || access === "canvas:write") {
            return this._gateSession(method, "session:read", safeParams.sessionId, authContext, { owner, isAdmin });
        }

        if (access === "group:manage") {
            await this._authorizeGroupManage(method, safeParams, authContext, { owner, isAdmin });
            return { snapshot: null };
        }

        if (access === "authz:audit") {
            const sessionId = safeParams.sessionId ? String(safeParams.sessionId) : null;
            const snapshot = sessionId ? await this._getAccessSnapshot(sessionId, owner) : null;
            if (snapshot?.identityMode === "user") {
                // Its identity owner alone reads it. For anyone else, admins included, it is not found, as everywhere.
                if (snapshot.viewerIsIdentityOwner !== true) throw notFoundError();
                return { snapshot };
            }
            if (this._resourceAdmin(isAdmin)) return { snapshot: null };
            if (!sessionId) throw forbiddenError("Fleet-wide audit requires the admin role. Pass sessionId to read audit for a session you own.");
            // Owner-only, and hard-enforced (session:share) so a missing/deleted
            // session id can't open the audit trail during dark-launch.
            return this._gateSession(method, "session:share", sessionId, authContext, { owner, isAdmin });
        }

        if (OWNER_ONLY_ARTIFACT_METHODS.has(method) && isOwnerOnlyArtifact(safeParams.filename)) {
            return this._gateSession(method, "session:manage", safeParams.sessionId, authContext, { owner, isAdmin, enforce: true });
        }

        if (access === "session:copy") {
            // An owner-only file is copied out of, or into, a session only by its owner (SF-3); the copy keeps the
            // source's name when it names none.
            const fromOwnerOnly = isOwnerOnlyArtifact(safeParams.fromFilename);
            const toOwnerOnly = isOwnerOnlyArtifact(safeParams.toFilename || safeParams.fromFilename);
            const [from, to] = await Promise.all([
                this._gateSession(method, fromOwnerOnly ? "session:manage" : "session:read", safeParams.fromSessionId, authContext,
                    { owner, isAdmin, enforce: fromOwnerOnly }),
                this._gateSession(method, toOwnerOnly ? "session:manage" : "session:write", safeParams.toSessionId, authContext,
                    { owner, isAdmin, enforce: toOwnerOnly }),
            ]);
            return { snapshot: to.snapshot ?? from.snapshot };
        }

        if (method === "getChildOutcome" || method === "readWorkflow") {
            const childSessionId = method === "getChildOutcome" ? safeParams.childSessionId : safeParams.sessionId;
            if (!await this._getAccessSnapshot(childSessionId, owner) && typeof this.transport.getChildOutcome === "function") {
                const outcome = await this.transport.getChildOutcome(String(childSessionId));
                if (outcome?.parentSessionId) {
                    return this._gateSession(method, "session:read", outcome.parentSessionId, authContext, { owner, isAdmin });
                }
            }
            if (method === "getChildOutcome") {
                return this._gateSession(method, "session:read", childSessionId, authContext, { owner, isAdmin });
            }
        }

        if (access.startsWith("session:")) {
            const sessionId = safeParams[spec.sessionParam];
            const narrowing = access === "session:share" && shareCallNarrows(method, safeParams);
            return this._gateSession(method, access, sessionId, authContext, { owner, isAdmin, narrowing });
        }

        return { snapshot: null };
    }

    /** Whether the deployment's transport can resolve access snapshots at all. */
    _accessSnapshotSupported() {
        return typeof this.transport.getSessionAccess === "function";
    }

    /**
     * Identity sessions: whether the transport can
     * enforce identity isolation — an access snapshot API and an identity
     * lookup. A transport without both is refused for every session-targeted
     * call, whatever the create flag says: identity rows may already exist.
     */
    _identityTransportCompatible() {
        const transport = this.transport;
        return typeof transport?.getSessionAccess === "function"
            && (typeof transport?.getSessionIdentities === "function" || typeof transport?.mgmt?.getSessionIdentities === "function");
    }

    _assertIdentityTransportCompatible() {
        if (!this._identityTransportCompatible()) throw identityTransportIncompatibleError();
    }

    async _getAccessSnapshot(sessionId, owner) {
        if (!sessionId) return null;
        this._assertIdentityTransportCompatible();
        const snapshot = await this.transport.getSessionAccess(String(sessionId), {
            provider: owner?.provider ?? "",
            subject: owner?.subject ?? "",
        });
        // A snapshot that does not say whether the row is an identity row cannot gate one: an unknown, missing or
        // unreadable mode (the retired managed included) refuses the request, never allows it.
        if (snapshot) {
            let mode;
            try { mode = snapshot.identityMode; } catch { throw identityTransportIncompatibleError(); }
            if (mode !== "user" && mode !== DEFAULT_IDENTITY_MODE) throw identityTransportIncompatibleError();
        }
        return snapshot;
    }

    async _gateSession(method, accessClass, sessionId, authContext, { owner, isAdmin, enforce = false, narrowing = false }) {
        try {
            return await this._gateSessionDecision(method, accessClass, sessionId, authContext, { owner, isAdmin, enforce, narrowing });
        } catch (error) {
            throw await this._typedSharingRefusal(sessionId, error);
        }
    }

    /**
     * A share refused by the identity of a session the caller may see, as the typed refusal of that identity's current
     * policy (sharingRefusalFor: the same decision the catalog makes), or IDENTITY_UNAVAILABLE when the identity cannot be
     * established. Any other error is returned unchanged. A snapshot without the decision is decided from the identity.
     */
    async _typedSharingRefusal(sessionId, error) {
        if (!error?.identityShareRefusal) return error;
        let identity = null;
        try {
            const lookup = this.transport.getSessionIdentity ?? this.transport.mgmt?.getSessionIdentity?.bind(this.transport.mgmt);
            identity = typeof lookup === "function" ? await lookup.call(this.transport, String(sessionId)) : null;
        } catch {
            identity = null;
        }
        return sharingRefusalFor(identity) ?? error;
    }

    async _gateSessionDecision(method, accessClass, sessionId, authContext, { owner, isAdmin, enforce = false, narrowing = false }) {
        // session:share is a brand-new capability with no pre-model behavior
        // to preserve, so it is enforced even during the ownership dark-launch
        // — otherwise a user could pre-plant a durable grant that survives the
        // flip to enforce (adversarial review HIGH-2).
        // session:files (the Workspace pane) is new as well: the session's
        // owner only, whatever the ownership switch says.
        // updateWorkflow (a person's workflow command) is new too: owner or admin, whatever the switch says;
        // so is readWorkflow (a workflow's view): session:read, whatever the switch says (SF-1); and so is any operation on an
        // owner-only artifact (`enforce`; review SF-3).
        const effectiveEnforce = enforce || this.authz.enforce || accessClass === "session:share" || accessClass === "session:files"
            || ENFORCED_NEW_METHODS.has(method);
        const hasSessionId = sessionId != null && String(sessionId).trim() !== "";

        // HIGH-1: a supplied-but-unresolvable id (missing OR soft-deleted —
        // cms_get_session_access returns no row for either) must not open the
        // gate. Only genuinely id-less ops get the permissive null path. Skip
        // when the transport can't resolve snapshots at all (legacy/no-auth).
        if (hasSessionId && this._accessSnapshotSupported()) {
            const snapshot = await this._getAccessSnapshot(sessionId, owner);
            if (!snapshot) {
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: method,
                    sessionId: String(sessionId),
                    decision: effectiveEnforce ? "deny" : "would_deny",
                    reason: "session not found or deleted",
                });
                if (!effectiveEnforce && !(await this._deletedForOthers(sessionId, owner))) return { snapshot: null };
                throw notFoundError();
            }
            return this._decideSessionAccess(method, accessClass, snapshot, sessionId, authContext, { isAdmin, effectiveEnforce, narrowing });
        }

        const snapshot = await this._getAccessSnapshot(sessionId, owner);
        return this._decideSessionAccess(method, accessClass, snapshot, sessionId, authContext, { isAdmin, effectiveEnforce, narrowing });
    }

    /** Whether a session without a snapshot is a deleted owner-bound session of someone else: its kept history stays its owner's. */
    async _deletedForOthers(sessionId, owner) {
        const id = String(sessionId);
        const identity = (await this._sessionIdentities([id], { includeDeleted: true })).get(id);
        return identity?.mode === "user" && !identityOwnedBy(identity, owner);
    }

    /**
     * Workflow: whether the signed-in caller may send a person's
     * workflow commands to the session a read was for, as updateWorkflow's own
     * gate decides it (session:manage: owner or admin, enforced whatever the
     * ownership switch says), on that read's access snapshot. Nothing is
     * audited and nothing is granted: the command is gated again when sent.
     */
    _workflowCommandViewer(snapshot, isAdmin) {
        const decision = evaluateSessionAccess("session:manage", snapshot, {
            isAdmin,
            adminScope: this.authz.adminScope,
            systemReadable: this.authz.systemVisibility === "read",
        });
        if (decision.allowed) return { allowed: true, reason: null };
        return { allowed: false, reason: decision.notFound ? "Only this workflow's owner or an admin can command it." : decision.reason };
    }

    /**
     * Whether the caller of a session read may also read that session's owner-only artifacts (session:manage on the
     * read's access snapshot; SF-3). A deployment that resolves no snapshots (no ownership model) shows them, as it
     * shows everything. Audits nothing and grants nothing: each read of such a file is gated again.
     */
    _ownerOnlyArtifactsReadable(snapshot, isAdmin) {
        if (!snapshot) return !this._accessSnapshotSupported();
        return evaluateSessionAccess("session:manage", snapshot, {
            isAdmin,
            adminScope: this.authz.adminScope,
            systemReadable: this.authz.systemVisibility === "read",
        }).allowed;
    }

    /**
     * Identity sessions: refuse (404) when sessionId names an identity
     * session the caller is not the identity owner of. For paths that skip
     * the normal gate (admins, creation parents). A lookup failure throws
     * (fail closed). Returns the snapshot.
     */
    async _assertIdentityReachable(sessionId, owner) {
        if (sessionId == null || String(sessionId).trim() === "") return null;
        const snapshot = await this._getAccessSnapshot(String(sessionId).trim(), owner);
        if (snapshot?.identityMode === "user" && snapshot.viewerIsIdentityOwner !== true) throw notFoundError();
        return snapshot;
    }

    /**
     * Identity sessions: Map<sessionId, identity> for the given ids, or
     * null when the transport cannot report identities (legacy: no identity
     * column to filter on). A lookup that throws propagates (fail closed).
     */
    /**
     * What a session's bound identity declares it may use (policy.features), from the transport; the most restrictive policy
     * when the transport cannot tell, the identity does not resolve, or the read fails.
     */
    async _sessionIdentityFeatures(sessionId) {
        if (typeof this.transport.getSessionIdentityFeatures !== "function") return RESTRICTIVE_IDENTITY_FEATURES;
        try {
            return (await this.transport.getSessionIdentityFeatures(String(sessionId).trim())) ?? RESTRICTIVE_IDENTITY_FEATURES;
        } catch {
            return RESTRICTIVE_IDENTITY_FEATURES;
        }
    }

    async _refuseIdentityFacts(sessionId, owner) {
        // The fact store follows the identity's declared facts in identity sessions. Reachability first (another principal,
        // admins included, gets NOT_FOUND), then, while facts are off, the owner gets IDENTITY_FACTS_DISABLED. No other
        // transport call.
        if (sessionId == null || String(sessionId).trim() === "") return;
        const snapshot = await this._assertIdentityReachable(sessionId, owner);
        if (snapshot?.identityMode === "user" && (await this._sessionIdentityFeatures(sessionId)).facts !== "on") {
            throw new IdentitySessionError(
                `${IDENTITY_FACTS_DISABLED}: the fact store is off in identity sessions.`, IDENTITY_FACTS_DISABLED, 403);
        }
    }

    /**
     * Identity sessions: the token settings (tests override runtime.identityTokens with keyResolver/now and
     * a test key provider, which is still refused unless it is authentic): the portal sign-in provider, the
     * delegated credential providers, the resources (each names its provider) and the key provider. A provider's
     * own settings are read by that provider; each target's request comes from the resource settings.
     */
    _identityTokenSettings() {
        if (!this.identityTokens) {
            const env = process.env;
            const providers = createPortalDelegatedCredentialProviders(process.env, this.identityCredentialProviders);
            this.identityTokens = {
                authProviderId: resolveAuthProviderId({ env }),
                providers,
                resources: resolveIdentityTokenResources(env, { providers }),
                keyProvider: keyProviderFromEnv(env, { providers }),
            };
        }
        if (!this.identityTokens.providers) this.identityTokens.providers = createPortalDelegatedCredentialProviders(process.env, this.identityCredentialProviders);
        return this.identityTokens;
    }

    /**
     * Every token-route failure leaves as a fresh error with a code from a
     * fixed allowlist and that code's fixed message. No upstream message, reason, field or cause is forwarded;
     * anything outside the allowlist is INTERNAL_ERROR.
     */
    _identityTokenFailure(error) {
        return identityTokenRouteError(error);
    }

    async _identityTokenCall(method, params, owner, authContext = null) {
        const verified = { sessionId: null, requestId: null };
        let result;
        try {
            result = await this._identityTokenCallInner(method, params, owner, authContext, verified);
        } catch (error) {
            const clean = this._identityTokenFailure(error);
            if (method === "submitIdentityToken" || method === "denyIdentityToken") {
                const diagnostics = method === "submitIdentityToken" ? await this._identityTokenDiagnostics(params) : undefined;
                await this._identityTokenHandoffFailed(method, verified, clean, error, authContext, diagnostics);
            }
            throw clean;
        }
        if (method === "submitIdentityToken") {
            try {
                console.info(JSON.stringify({ event: "identity_token_handoff_ok", method,
                    requestId: verified.requestId ?? null, sessionId: verified.sessionId ?? null }));
            } catch { /* logging never fails the request */ }
        }
        return result;
    }

    /** Log-only token diagnostics (identityTokenDiagnostics); null when they cannot be read. Never throws. */
    async _identityTokenDiagnostics(params) {
        try {
            const fetchJwks = this.identityTokens?.diagnosticsFetchJwks;
            return await identityTokenDiagnostics(params?.token, {
                env: this.identityTokens?.env ?? process.env,
                ...(fetchJwks ? { fetchJwks } : {}),
            });
        } catch {
            return null;
        }
    }

    /**
     * A failed answer to a token request: one structured warn line and one audit row, so an Allow or Deny that
     * did not land is visible. Only ids the server verified are written (the session once it is the caller's
     * identity session, the request once it is that tree's pending request); an id the caller sent but the
     * server did not verify is left out. Besides those: the method, the allowlisted code and the fixed
     * validation reason, and (for a submit) the log-only diagnostics of identityTokenDiagnostics. Never the token,
     * its signature, other claims or an upstream message; the audit row carries no diagnostics.
     */
    async _identityTokenHandoffFailed(method, verified, clean, error, authContext, diagnostics) {
        const requestId = verified?.requestId ?? null;
        const sessionId = verified?.sessionId ?? null;
        const fixedReasons = new Set([
            "not-a-jwt", "signature", "tenant", "audience", "owner", "expired", "client", "app-only", "profile",
        ]);
        const reason = clean.code === "IDENTITY_TOKEN_INVALID"
            && typeof error?.reason === "string" && fixedReasons.has(error.reason) ? error.reason : null;
        try {
            console.warn(JSON.stringify({ event: "identity_token_handoff_failed", method, code: clean.code, reason, requestId, sessionId,
                ...(diagnostics ? { token: diagnostics } : {}) }));
        } catch { /* logging never fails the request */ }
        await this._recordAudit({
            actor: this._auditActor(authContext),
            action: "identity_token_handoff_failed",
            sessionId,
            decision: "deny",
            reason: clean.code,
            details: { method, requestId, reason },
        });
    }

    /**
     * Identity sessions: the owner's tab answers a token approval request (submit/deny) or drops a cached
     * token (revoke). Order: the identity flag, then reachability (anyone but the identity owner, admins
     * included, gets NOT_FOUND), then a managed session gets NOT_IDENTITY_TREE, then the request must be this
     * tree's pending, unexpired request for this owner AND this action (else REQUEST_NOT_FOUND), then the token
     * is validated against the pinned profile and the signed-in principal, sealed with the request id, action,
     * expiry and generation in its AAD, and stored only if the request is still pending at that generation.
     */
    /**
     * Where the portal seals, the complete token configuration must hold (live switch, key provider, tenant and
     * client, token resources, key pins, the portal's vault identity), and every provider's settings must agree
     * with the portal's sign-in. Checked on every submit, before the request lookup, any vault call or a handoff
     * write, also when the key provider was built earlier with good settings.
     */
    _assertIdentityTokenPortalConfig() {
        const env = this.identityTokens?.env ?? process.env;
        const providers = this.identityTokens?.providers ?? createPortalDelegatedCredentialProviders(process.env, this.identityCredentialProviders);
        const config = identityTokenConfigFromEnv(env, { providers });
        assertPortalCredentialSettings(config, env, providers);
        return config;
    }

    /**
     * After the revoke marker: one awaited audit event, then the background sweep. The answer says whether the
     * audit write succeeded ("recorded" / "failed" / "unavailable"); it carries no audit id, since an id is not
     * proof that a record was stored. The revoke stands either way. Scope only — no token material.
     */
    async _identityTokenRevoked(authContext, owner, { scope, sessionId, resource }, result) {
        if (result?.marked !== true) {
            // The store did not record a marker: nothing was revoked. Say so, audit the refusal, and sweep nothing.
            await this._recordAudit({
                actor: this._auditActor(authContext),
                action: "identity_token_revoked",
                sessionId,
                target: resource,
                decision: "deny",
                reason: "not_marked",
                details: { scope, resource },
            });
            throw new IdentitySessionError("The revoke was not recorded.", "IDENTITY_TOKEN_REVOKE_NOT_MARKED", 409);
        }
        const outcome = await this._recordAudit({
            actor: this._auditActor(authContext),
            action: "identity_token_revoked",
            sessionId,
            target: resource,
            decision: "allow",
            reason: null,
            details: { scope, resource },
        });
        const audit = ["recorded", "failed"].includes(outcome) ? outcome : "unavailable";
        this._sweepRevokedIdentityTokens(owner);
        return { revoked: true, state: "revoking", sessionId, resource, audit };
    }

    /** The idempotent background sweep after a revoke; a failure is retried by the next status read or revoke. */
    _sweepRevokedIdentityTokens(owner) {
        if (typeof this.transport.sweepRevokedIdentityTokens !== "function") return;
        setImmediate(() => {
            Promise.resolve()
                .then(() => this.transport.sweepRevokedIdentityTokens({ owner }))
                .catch(() => {});
        });
    }

    /** Best effort: only the identity owner's own message clears the flag; managed and other-owner sessions never touch it. */
    async _clearIdentityWaitingOnWake(sessionId, snapshotIn, owner) {
        try {
            if (!owner || !identitySessionsEnabled(process.env)) return;
            if (typeof this.transport.clearIdentityTokenWaiting !== "function") return;
            const snapshot = snapshotIn ?? await this._getAccessSnapshot(sessionId, owner);
            if (snapshot?.identityMode !== "user" || snapshot.viewerIsIdentityOwner !== true) return;
            await this.transport.clearIdentityTokenWaiting({ sessionId, owner: { provider: owner.provider, subject: owner.subject } });
        } catch { /* the wake still sends; a later turn or revoke clears the flag */ }
    }

    /**
     * Identity sessions, owner-wide calls: the caller's pending approval requests, the caller's connected
     * sessions, revoke them all, or the progress of the last revoke. The owner is
     * always the signed-in principal, never a parameter, so nobody (admins included) can list or revoke another
     * person's tokens through these routes.
     */
    async _identityTokenOwnerCall(method, owner, authContext) {
        try {
            if (!identitySessionsEnabled(process.env)) {
                throw new IdentitySessionError("disabled", "IDENTITY_SESSIONS_DISABLED", 403);
            }
            if (!owner) throw notFoundError();
            const ownerRef = { provider: owner.provider, subject: owner.subject };
            if (method === "revokeAllIdentityTokens") {
                const result = await this.transport.revokeIdentityTokens({ owner: ownerRef, rootSessionId: null });
                return this._identityTokenRevoked(authContext, ownerRef, { scope: "all", sessionId: null, resource: null }, result);
            }
            if (method === "getIdentityTokenRevokeStatus") {
                // Reading the status also finishes a sweep that a restart or an error interrupted.
                if (typeof this.transport.sweepRevokedIdentityTokens === "function") {
                    try { await this.transport.sweepRevokedIdentityTokens({ owner: ownerRef }); } catch { /* reported as still revoking */ }
                }
                const status = await this.transport.getOwnerIdentityTokenRevokeStatus({ owner: ownerRef });
                const state = ["none", "revoking", "revoked"].includes(status?.state) ? status.state : "none";
                return { state };
            }
            let settings = {};
            try { settings = this._identityTokenSettings() ?? {}; } catch { settings = {}; }
            const resources = settings.resources ?? {};
            const now = typeof settings.now === "function" ? settings.now() : Date.now();
            const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
            if (method === "listIdentityTokenRequests") {
                const pending = await this.transport.listOwnerIdentityTokenRequests({ owner: ownerRef });
                const seen = new Set();
                const requests = [];
                for (const row of pending ?? []) {
                    const requestId = String(row?.requestId ?? "");
                    if (!requestId || seen.has(requestId)) continue;
                    seen.add(requestId);
                    requests.push(pendingIdentityTokenRequest(row, resources, settings.providers, iso));
                }
                // Sessions whose sign-in request expired unanswered: ids, resource and time only.
                const waiting = [];
                if (typeof this.transport.listOwnerIdentityTokenWaiting === "function") {
                    const flagged = await this.transport.listOwnerIdentityTokenWaiting({ owner: ownerRef });
                    const seenSessions = new Set();
                    for (const row of flagged ?? []) {
                        const sessionId = String(row?.sessionId ?? "");
                        if (!sessionId || seenSessions.has(sessionId)) continue;
                        seenSessions.add(sessionId);
                        const since = Number(row.since);
                        waiting.push({
                            sessionId,
                            sessionShortId: sessionId.slice(0, 8),
                            rootSessionId: String(row.rootSessionId ?? sessionId),
                            resource: String(row.resource ?? ""),
                            sinceUtc: iso(since),
                            since: Number.isFinite(since) ? since : null,
                        });
                    }
                }
                return { requests, waiting };
            }
            const rows = await this.transport.listOwnerIdentityTokens({ owner: ownerRef });
            return {
                rows: (rows ?? []).map((row) => {
                    const browser = credentialBrowserOf(resources, settings.providers, row.resource);
                    return ({
                    resource: String(row.resource),
                    sessionId: String(row.rootSessionId),
                    sessionShortId: String(row.rootSessionId).slice(0, 8),
                    sessionTitle: row.title ?? null,
                    resourceDisplayName: resources?.[row.resource]?.displayName ?? null,
                    ...(browser ? {
                        credentialBrowser: {
                            displayName: browser.displayName,
                            ...(browser.revokeUrl ? { revokeUrl: browser.revokeUrl } : {}),
                        },
                    } : {}),
                    lastApprovedAtUtc: iso(row.lastApprovedAt),
                    accessTokenExpiresAtUtc: iso(row.expiresAt),
                    accessTokenRemainingSeconds: Number.isFinite(row.expiresAt) ? Math.max(0, Math.floor((row.expiresAt - now) / 1000)) : null,
                    lastServedAtUtc: iso(row.lastServedAt),
                    consentExpiresAtUtc: null,
                    consentRemainingSeconds: null,
                    revocationScope: "session-tree",
                    });
                }),
            };
        } catch (error) {
            throw this._identityTokenFailure(error);
        }
    }

    /**
     * Identity sessions: the calls made as the owner in one session's tree, as identityToolCallView shows them. The
     * same checks as a token call: the identity flag, then reachability (anyone but the identity owner, admins
     * included, gets NOT_FOUND), then a managed session gets NOT_IDENTITY_TREE. The owner is the signed-in principal
     * and the tree is the session's own root; no parameter names either.
     */
    async _identityToolCallsCall(params, owner) {
        try {
            if (!identitySessionsEnabled(process.env)) {
                throw new IdentitySessionError("disabled", "IDENTITY_SESSIONS_DISABLED", 403);
            }
            const sessionId = String(params?.sessionId ?? "").trim();
            if (!sessionId || !owner) throw notFoundError();
            const snapshot = await this._assertIdentityReachable(sessionId, owner);
            if (!snapshot) throw notFoundError();
            if (snapshot.identityMode !== "user") {
                throw new IdentitySessionError("not identity", IDENTITY_TOKEN_NOT_IDENTITY_TREE, 400);
            }
            if (!identityOwnedBy(snapshot.identityOwner, owner)) throw notFoundError();
            const ownerRef = { provider: owner.provider, subject: owner.subject };
            const rootSessionId = String(snapshot.rootSessionId || sessionId);
            const rows = await this.transport.listOwnerIdentityToolCalls({ owner: ownerRef, rootSessionId });
            return { calls: (Array.isArray(rows) ? rows : []).map(identityToolCallView) };
        } catch (error) {
            throw this._identityTokenFailure(error);
        }
    }

    async _identityTokenCallInner(method, params, owner, authContext, verified = {}) {
        if (!identitySessionsEnabled(process.env)) {
            throw new IdentitySessionError("disabled", "IDENTITY_SESSIONS_DISABLED", 403);
        }
        const sessionId = String(params.sessionId ?? "").trim();
        if (!sessionId || !owner) throw notFoundError();
        const snapshot = await this._assertIdentityReachable(sessionId, owner);
        if (!snapshot) throw notFoundError();
        if (snapshot.identityMode !== "user") {
            throw new IdentitySessionError("not identity", IDENTITY_TOKEN_NOT_IDENTITY_TREE, 400);
        }
        const identityOwner = snapshot.identityOwner;
        if (!identityOwnedBy(identityOwner, owner)) throw notFoundError();
        verified.sessionId = sessionId;
        const tree = String(snapshot.rootSessionId || sessionId);
        const ownerRef = { provider: identityOwner.provider, subject: identityOwner.subject };

        if (method === "revokeIdentityToken") {
            // The marker is per tree: it stops every resource of the tree at once, cached or pending. A named
            // resource is checked and becomes the audit target.
            const resource = String(params.resource ?? "").trim() || null;
            if (resource) getIdentityTokenResource(this._identityTokenSettings().resources, resource);
            const result = await this.transport.revokeIdentityTokens({ owner: ownerRef, rootSessionId: tree });
            return this._identityTokenRevoked(authContext, ownerRef, { scope: "session-tree", sessionId: tree, resource }, result);
        }

        if (method === "submitIdentityToken") {
            this._assertIdentityTokenPortalConfig();
        }

        const notFound = () => new IdentitySessionError("not found", IDENTITY_TOKEN_REQUEST_NOT_FOUND, 404);
        const now = Date.now();
        const requestId = String(params.requestId ?? "").trim();
        const action = typeof params.action === "string" ? params.action : "";
        const request = requestId ? await this.transport.getIdentityTokenRequest(requestId) : null;
        if (!request || request.status !== "pending" || String(request.rootSessionId) !== tree
            || !identityOwnedBy(request.owner, ownerRef)
            || !action || action !== String(request.action ?? "")
            || !Number.isFinite(request.expiresAt) || request.expiresAt <= now) {
            throw notFound();
        }
        verified.requestId = requestId;

        const store = async (input) => {
            try {
                // A sign-in can wait hours for its owner; the handoff never outlives the request or the token.
                const nowMs = Date.now();
                const tokenLeft = Number.isFinite(input.tokenExpiresAt) ? input.tokenExpiresAt - nowMs : Infinity;
                await this.transport.writeIdentityTokenHandoff({ ...input, requestId, generation: request.generation,
                    ttlMs: Math.min(IDENTITY_TOKEN_HANDOFF_MAX_TTL_MS, Math.max(1, Math.min(request.expiresAt - nowMs, tokenLeft))) });
            } catch (error) {
                if (error?.code === IDENTITY_TOKEN_REQUEST_NOT_FOUND) throw notFound();
                throw new IdentitySessionError("store", "IDENTITY_TOKEN_STORE_UNAVAILABLE", 503);
            }
        };

        if (method === "denyIdentityToken") {
            await store({ status: "denied", envelope: null, tokenExpiresAt: null });
            // Why the owner's tab denied: one fixed reason from the allowlist. No caller text is logged.
            try {
                const reason = IDENTITY_TOKEN_DENY_REASONS.has(params.reason) ? params.reason : "unspecified";
                console.info(JSON.stringify({ event: "identity_token_denied", reason, requestId, sessionId: verified.sessionId ?? null }));
            } catch { /* logging never fails the request */ }
            return { ok: true, status: "denied" };
        }

        const settings = this._identityTokenSettings();
        const resource = getIdentityTokenResource(settings.resources, String(request.resource));
        // The token is checked against the scope set bound to the request. A request with no valid bound scope, or one
        // bound to a scope that is no longer configured, does not match a prompt the owner saw; refuse it (deny stays
        // available above) rather than check a different set.
        if (!identityTokenBoundScope(request.requestedScope, resource.scope)
            || !identityTokenTargetMatches(request.targetBinding, resource)) {
            throw notFound();
        }
        const provider = settings.providers.get(resource.provider);
        if (!provider.portal?.acceptHandoff) {
            throw new IdentitySessionError(
                "Delegated credentials are not configured for this provider.",
                "IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED",
                503,
            );
        }
        const { expiresAt, credential } = await provider.portal.acceptHandoff(
            credentialTargetOf(resource), params.token, ownerRef, {
                resource, principal: authContext?.principal ?? null,
                keyResolver: settings.keyResolver, now: settings.now, env: settings.env,
            });
        if (!settings.keyProvider) {
            throw new IdentitySessionError("missing", "IDENTITY_TOKEN_KEY_PROVIDER_MISSING", 503);
        }
        if (!isAuthenticIdentityTokenKeyProvider(settings.keyProvider)) {
            throw new IdentitySessionError("refused", "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED", 500);
        }
        const encoded = encodeDelegatedCredential(resource.provider, credential);
        const envelope = await sealIdentityToken(settings.keyProvider,
            identityTokenHandoffBinding({ ...request, rootSessionId: tree, owner: ownerRef }, expiresAt),
            encoded.payload, encoded.metadata);
        await store({ status: "approved", envelope, tokenExpiresAt: expiresAt });
        return { ok: true, status: "approved", expiresAt };
    }

    /**
     * Audit entries as `owner` may see them: an entry about another owner's private-identity session keeps who acted,
     * what and when, but not the session or the details. An identity event whose session is gone is one of those.
     */
    async _withoutPrivateAuditSessions(entries, owner) {
        if (!Array.isArray(entries) || !entries.some((entry) => entry?.sessionId)) return entries;
        const identities = await this._sessionIdentities(entries.map((entry) => entry?.sessionId));
        return entries.map((entry) => {
            if (!entry?.sessionId) return entry;
            const identity = identities.get(String(entry.sessionId));
            const visible = identity ? identity.mode !== "user" || identityOwnedBy(identity, owner) : !String(entry.action).startsWith("identity_");
            return visible ? entry : { ...entry, sessionId: null, target: null, details: {} };
        });
    }

    async _sessionIdentities(ids, opts) {
        const unique = [...new Set((ids || []).filter((id) => typeof id === "string" && id).map(String))];
        const transport = this.transport;
        const lookup = typeof transport?.getSessionIdentities === "function"
            ? (list) => transport.getSessionIdentities(list, opts)
            : typeof transport?.mgmt?.getSessionIdentities === "function"
                ? (list) => transport.mgmt.getSessionIdentities(list, opts)
                : null;
        if (!lookup) throw identityTransportIncompatibleError();
        if (unique.length === 0) return new Map();
        const result = await lookup(unique);
        return result instanceof Map ? result : new Map(Object.entries(result || {}));
    }

    /**
     * Identity sessions: which of these session rows `owner` may see. A row bound to another person's identity shows only
     * when it is shared with `owner` and its identity's policy allows that; admins get no more (fail closed on an error).
     */
    async _identityRowFilter(rows, owner) {
        const own = (row) => row?.identityMode !== "user" || identityOwnedBy(row.identityOwner || row.identity, owner);
        const others = rows.filter((row) => row && !own(row)).map((row) => String(row.sessionId ?? "")).filter(Boolean);
        const lookup = this.transport?.filterVisibleSessionIds;
        if (!others.length || !owner || typeof lookup !== "function") return own;
        let shared;
        try {
            shared = new Set(await lookup.call(this.transport, others, { provider: owner.provider, subject: owner.subject }));
        } catch {
            return own;
        }
        return (row) => own(row) || shared.has(String(row?.sessionId ?? ""));
    }

    /** Identity sessions: drop session rows bound to another person's identity that are not shared with `owner`. */
    async _filterIdentityRows(result, owner) {
        this._assertIdentityTransportCompatible();
        const rows = Array.isArray(result) ? result : Array.isArray(result?.sessions) ? result.sessions : [];
        const keep = await this._identityRowFilter(rows, owner);
        if (Array.isArray(result)) return result.filter(keep);
        if (result && Array.isArray(result.sessions)) return { ...result, sessions: result.sessions.filter(keep) };
        return result;
    }

    /**
     * Identity sessions: one listSessionsPage page of the rows `owner` may see. The next
     * cursor is the last row returned, never a hidden row (no field of a hidden identity session
     * leaves in it). Visibility is applied BEFORE hasMore / the cursor are decided: the catalog is read
     * page by page, its own cursors kept internal, until `options.limit + 1` visible rows are known or
     * the catalog is exhausted, so a tail of only hidden rows answers exactly like the end of the list.
     * Nothing visible is skipped or repeated. A catalog cursor that does not advance counts as exhausted.
     */
    async _listVisibleSessionsPage(options, owner) {
        this._assertIdentityTransportCompatible();
        const limit = options.limit;
        const visible = [];
        let cursor = options.cursor ?? null;
        let first = null;
        scan: for (;;) {
            const page = await this.transport.mgmt.listSessionsPage({ ...options, cursor });
            if (!page || !Array.isArray(page.sessions)) {
                if (!first) return page;
                break;
            }
            first ??= page;
            const keep = await this._identityRowFilter(page.sessions, owner);
            for (const row of page.sessions) {
                if (!keep(row)) continue;
                visible.push(row);
                if (visible.length > limit) break scan;
            }
            const next = page.hasMore === true ? page.nextCursor : null;
            if (!next || (cursor && next.updatedAt === cursor.updatedAt && next.sessionId === cursor.sessionId)) break;
            cursor = next;
        }
        const hasMore = visible.length > limit;
        const sessions = visible.slice(0, limit);
        const last = sessions[sessions.length - 1];
        const { nextCursor: _hidden, ...rest } = first;
        return {
            ...rest,
            sessions,
            hasMore,
            ...(hasMore ? { nextCursor: { updatedAt: last.updatedAt, sessionId: last.sessionId } } : {}),
        };
    }

    /** Identity sessions: drop every identity-session fact, for every caller (the store is off for them). */
    async _filterIdentityFacts(result, owner) {
        const facts = Array.isArray(result?.facts) ? result.facts : null;
        if (!facts || facts.length === 0) return result;
        const sessionOf = (f) => factSessionId(f);
        const identities = await this._sessionIdentities(facts.map(sessionOf));
        const kept = facts.filter((f) => {
            const sid = sessionOf(f);
            const identity = sid ? identities.get(sid) : null;
            return identity?.mode !== "user";
        });
        if (kept.length === facts.length) return result;
        const removed = facts.length - kept.length;
        return {
            ...result,
            facts: kept,
            ...(typeof result.count === "number" ? { count: Math.max(0, result.count - removed) } : {}),
        };
    }

    _decideSessionAccess(method, accessClass, snapshot, sessionId, authContext, { isAdmin, effectiveEnforce, narrowing = false }) {
        // Identity sessions are enforced whatever the ownership switch
        // says: no dark launch and no admin break-glass for them. A tree whose
        // identity's policy says no sharing is enforced too: its stored grants
        // and shared visibility never serve a non-owner.
        if (snapshot?.identityMode === "user" || snapshot?.sharing === "private") effectiveEnforce = true;
        const decision = evaluateSessionAccess(accessClass, snapshot, {
            isAdmin,
            adminScope: this.authz.adminScope,
            systemReadable: this.authz.systemVisibility === "read",
            narrowing,
        });

        if (decision.allowed) {
            if (decision.breakGlass && BREAK_GLASS_AUDITED[accessClass !== "session:read" ? "any" : method]) {
                const actor = this._auditActor(authContext);
                const actorKey = `${actor.provider}/${actor.subject}`;
                if (this._shouldRecordBreakGlass(actorKey, String(sessionId))) {
                    this._recordAudit({
                        actor,
                        action: method,
                        sessionId: String(sessionId),
                        decision: "break_glass",
                        reason: "Admin access to a private session owned by another user",
                    });
                }
            }
            return { snapshot };
        }

        this._recordAudit({
            actor: this._auditActor(authContext),
            action: method,
            sessionId: sessionId ? String(sessionId) : null,
            decision: effectiveEnforce ? "deny" : "would_deny",
            reason: decision.notFound ? "not visible" : decision.reason,
        });

        if (!effectiveEnforce) return { snapshot };
        if (decision.notFound) throw notFoundError();
        // A share refused by the session's identity, for a caller who may see it: the typed refusal of its policy.
        if (decision.sharing) throw new SharingDisabledError(decision.identityId, decision.identityLabel, decision.sharing);
        if (decision.identity && accessClass === "session:share") throw Object.assign(forbiddenError(decision.reason), { identityShareRefusal: true });
        throw forbiddenError(decision.reason);
    }

    /**
     * Facts write containment: non-admin callers may write/delete shared
     * facts (the deployment's collaboration memory) and facts of sessions
     * they can WRITE; anything else — in particular pattern deletes over
     * other sessions' private facts — is denied.
     */
    async _authorizeFactsWrite(method, safeParams, authContext, { owner, isAdmin }) {
        const resourceAdmin = this._resourceAdmin(isAdmin);
        const inputs = Array.isArray(safeParams.input) ? safeParams.input : [safeParams.input];
        // No fact write or delete names an identity session, for anyone.
        for (const input of inputs) {
            await this._refuseIdentityFacts(factSessionId(input), owner);
        }
        if (resourceAdmin) return;
        for (const input of inputs) {
            const sessionId = typeof input?.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim() : null;
            const scopeKey = typeof input?.scopeKey === "string" ? input.scopeKey : "";
            const sessionScopeFromKey = scopeKey.startsWith("session:") ? scopeKey.split(":")[1] || null : null;
            const targetSession = sessionId || sessionScopeFromKey;
            const isSharedScope = !targetSession && (input?.shared === true || scopeKey.startsWith("shared:") || input?.scope === "shared" || (!scopeKey && !sessionId));
            if (isSharedScope) continue;
            await this._gateSession(method, "session:write", targetSession, authContext, { owner, isAdmin });
        }
    }

    async _authorizeGroupManage(method, safeParams, authContext, { owner, isAdmin }) {
        if (this._resourceAdmin(isAdmin)) return;
        const groupId = safeParams.groupId ? String(safeParams.groupId) : null;
        if (groupId) {
            const groups = await this.transport.mgmt.listSessionGroups(this._placementViewer(authContext, isAdmin));
            const group = (groups || []).find((g) => g.groupId === groupId);
            if (!group && this.authz.enforce) throw notFoundError();
            if (group) {
                const groupOwner = normalizeOwnerPrincipal(group.owner);
                const allowed = !groupOwner || (owner && groupOwner.provider === owner.provider && groupOwner.subject === owner.subject);
                if (!allowed) {
                    this._recordAudit({
                        actor: this._auditActor(authContext),
                        action: method,
                        target: `group:${groupId}`,
                        decision: this.authz.enforce ? "deny" : "would_deny",
                        reason: "group owned by another user",
                    });
                    if (this.authz.enforce) {
                        throw forbiddenError("Only the group owner or an admin can manage this group.");
                    }
                }
            }
        }
        // Assign/move (including ungroup, groupId=null) also mutates the
        // sessions themselves — gate each as session:manage so a user can't
        // pull another user's session out of (or into) a group
        // (adversarial review MEDIUM-2).
        const sessionIds = Array.isArray(safeParams.sessionIds) ? safeParams.sessionIds : [];
        for (const sessionId of sessionIds) {
            await this._gateSession(method, "session:manage", sessionId, authContext, { owner, isAdmin });
        }
    }

    /**
     * Placement viewer for the CMS placement procs. canRead inside the procs
     * is permissive when ownership enforcement is off (admin OR NOT enforce);
     * the target-group ownership check is always enforced regardless.
     */
    _placementViewer(authContext, isAdmin) {
        return { ...placementPrincipal(authContext), isAdmin: this._resourceAdmin(isAdmin) || !this.authz.enforce };
    }

    /**
     * Viewer-private placement: upsert (or clear, when groupId is null) the
     * caller's own group placement for each session tree root. Requires read
     * access per session; the target group must be owned by the caller —
     * cross-user placement is structurally impossible.
     */
    async _placeSessionsInGroup(method, safeParams, authContext, { isAdmin }) {
        const groupId = safeParams.groupId == null ? null : String(safeParams.groupId).trim() || null;
        const sessionIds = Array.isArray(safeParams.sessionIds) ? safeParams.sessionIds : [];
        try {
            return await this.transport.mgmt.placeSessionsInGroup(
                this._placementViewer(authContext, isAdmin),
                sessionIds,
                groupId,
            );
        } catch (error) {
            if (/was not found or is not owned by the caller/i.test(String(error?.message || ""))) {
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: method,
                    target: `group:${groupId}`,
                    decision: "deny",
                    reason: "group not found or not owned by the caller",
                });
                throw forbiddenError("Session group not found or not owned by you.");
            }
            throw error;
        }
    }

    /** A creator-supplied groupId is an initial placement: it must be one of the caller's groups. */
    /** The workers' published owner-bound eligibility snapshot, or null when there is none or it cannot be read. */
    async _readRunAsMeEligibility() {
        if (typeof this.transport.readRunAsMeEligibility !== "function") return null;
        try {
            return await this.transport.readRunAsMeEligibility();
        } catch (error) {
            console.warn(`[portal] owner-bound eligibility could not be read: ${error?.message ?? error}`);
            return null;
        }
    }

    /** Whose identities a list may name: the authenticated caller, and whether a person signed in for this request. */
    _identityDiscovery(owner, person) {
        return { principal: owner ? { provider: owner.provider, subject: owner.subject } : null, ctx: discoveryContext("portal", person) };
    }

    /** The worker fence; a transport that cannot report workers closes it. */
    async _runAsMeWorkerFence() {
        if (typeof this.transport.runAsMeWorkerFence !== "function") {
            return { ok: false, reason: "This deployment cannot check whether its workers support this identity.", blockingWorkers: [] };
        }
        try {
            const fence = await this.transport.runAsMeWorkerFence();
            if (fence && !fence.ok && fence.blockingWorkers?.length) {
                console.warn(`[portal] owner-bound fence closed by workers without the check: ${fence.blockingWorkers.join(", ")}`);
            }
            return fence?.ok === true ? fence : { ok: false, reason: fence?.reason || "This identity cannot be checked right now.", blockingWorkers: fence?.blockingWorkers ?? [] };
        } catch (error) {
            console.warn(`[portal] owner-bound fence could not be read: ${error?.message ?? error}`);
            return { ok: false, reason: "This identity cannot be checked right now.", blockingWorkers: [] };
        }
    }

    /** The eligibility key of the copy a create would start for this viewer, or null (none visible). */
    async _runAsMeCopyKey(agentName, owner, isAdmin) {
        if (typeof this.transport.runAsMeCopyKey !== "function") return null;
        try {
            return await this.transport.runAsMeCopyKey(String(agentName ?? ""), owner, isAdmin);
        } catch {
            return null;
        }
    }

    /**
     * With more than one identity registered, each creatable agent row says whether its own copy can run under an owner-bound
     * identity, and why not. Where one answer cannot be right for every non-default identity, `identities` gives each
     * owner-bound identity's own; an identity it does not name has no such limit. `eligible` and `reason` stay the combined
     * answer, for clients that do not read `identities`. An exact answer may be wider than the combined one only when every
     * live worker checks exact identities (fence.exact).
     */
    async _withRunAsMeRows(rows, discovery = null) {
        if (!Array.isArray(rows)) return rows;
        if (!identitySessionsEnabled(process.env)) return rowsWithOwnerBoundOff(rows, discovery);
        const fence = await this._runAsMeWorkerFence();
        const snapshot = fence.ok ? await this._readRunAsMeEligibility() : null;
        return rows.map((row) => {
            if (!row || typeof row.name !== "string") return row;
            if (!fence.ok) {
                const off = { eligible: false, reason: fence.reason };
                return { ...row, runAsMe: { ...off, ...perIdentityAnswers(discovery, () => off) } };
            }
            const key = typeof row.packageId === "string" && row.packageId
                ? runAsMeCopyKey({ name: row.name, packageId: row.packageId }) : runAsMeCopyKey({ name: row.name });
            const answer = (id) => { const { eligible, reason } = runAsMeEligibilityFromSnapshot(snapshot, key, fence.exact ? id : null); return { eligible, reason }; };
            const limit = (id) => { const found = identityAgentLimit(snapshot, key, id); return found && { eligible: false, reason: found.reason }; };
            return { ...row, runAsMe: { ...answer(), ...perIdentityAnswers(discovery, answer, limit) } };
        });
    }

    /** With identity sessions on, each creatable Workflow row says whether it can run as you (the create decides again). */
    async _withWorkflowRunAsMeRows(rows, discovery = null) {
        if (!Array.isArray(rows)) return rows;
        if (!identitySessionsEnabled(process.env)) return rowsWithOwnerBoundOff(rows, discovery);
        const fence = await this._runAsMeWorkerFence();
        const answer = (features) => (!fence.ok ? { eligible: false, reason: fence.reason }
            : features.workflows !== true ? { eligible: false, reason: WORKFLOWS_NOT_AS_YOU } : { eligible: true, reason: null });
        const runAsMe = { ...answer(ownerBoundIdentitiesFeatures()),
            ...perIdentityAnswers(discovery, (id) => answer(registeredIdentityFeatures(id))) };
        return rows.map((row) => (row && typeof row === "object" ? { ...row, runAsMe } : row));
    }

    async _assertPlacementGroupOwned(groupId, authContext, { isAdmin }) {
        const normalized = groupId == null ? null : String(groupId).trim() || null;
        if (!normalized) return;
        const groups = await this.transport.mgmt.listSessionGroups(this._placementViewer(authContext, isAdmin));
        if (!(groups || []).some((group) => group.groupId === normalized)) {
            throw forbiddenError("Session group not found or not owned by you.");
        }
    }

    /**
     * Guarantee a created session lands in the requested group under the
     * placement principal, not the session owner. CMS places in-transaction
     * only when an owner principal reaches it, so no-auth deployments (owner
     * null, placement viewer anonymous) would otherwise drop the group
     * silently. The upsert is idempotent, so the authenticated path (already
     * placed) is skipped via the viewerGroupId check; ownership was verified
     * before create, so a placement failure is unexpected and best-effort.
     */
    /**
     * The identity a create binds to, resolved by the sealed registry for the authenticated caller: the request's
     * identityId and legacy identityMode as given, or the registry default when it names neither. Unknown, unauthorized
     * and denied selectors (the default included) are the same 403; a conflict is disclosed only after every candidate
     * may be. Returns the projected mode, the visibility the tree starts with, and the selectors to forward unchanged (the
     * writer resolves them again at the authoritative create boundary).
     */
    _resolveIdentitySelection(params, owner, ctx) {
        const selectors = params?.identityId !== undefined ? { identityId: params.identityId } : {};
        const principal = owner ? { provider: owner.provider, subject: owner.subject } : null;
        const registry = identityRegistry();
        // An explicit identityId is bind-checked here too (identical 403s); a legacy or omitted selector is resolved for
        // the route rules and keeps its existing refusals here; the writer bind-checks every create. A restricted calling
        // client (ctx.restrictedClient, from the verified token) reaches no owner-bound identity, the default included.
        const identity = registry.resolveCreate(selectors, principal, { surface: "portal", ...ctx },
            { legacyPins: legacyIdentityPins(), bindCheck: params?.identityId !== undefined });
        return { id: identity.id, mode: registry.projectedMode(identity.id), selectors,
            // The visibility a new root is stored with: an owner-bound or private one starts private, and a read-only
            // identity's is at most shared_read. Its owner may share an owner-bound one later, as its policy allows.
            visibility: (wanted) => identity.ownerBound || identity.sharing === "private" ? "private"
                : identity.sharing === "read" && wanted === "shared_write" ? "shared_read" : wanted };
    }

    /**
     * The identity checks of a generic or named-agent create, in order: the legacy selector's syntax and, for a legacy
     * Owner-bound request, its existing refusals first; then the resolved identity (default included); then, for an
     * owner-bound one, a signed-in non-anonymous owner and the worker fence.
     */
    async _prepareIdentityCreate(params, owner, role, ctx) {
        const requireOwner = () => {
            if (!owner) throw Object.assign(new Error("An identity session requires a signed-in user."), { code: "UNAUTHORIZED", status: 401 });
            if (role === "anonymous") throw forbiddenError("An identity session requires a signed-in user.");
        };
        const prepared = this._resolveIdentitySelection(params, owner, ctx);
        if (prepared.mode === "user") {
            requireOwner();
            // No owner-bound session while a worker without the check serves. A generic create asks only a transport that
            // reports workers; a named-agent create always asks (a transport with no fence refuses it).
            if (ctx.route === "agent" || ctx.route === "workflow" || typeof this.transport.runAsMeWorkerFence === "function") {
                const fence = await this._runAsMeWorkerFence();
                if (!fence.ok) {
                    const what = ctx.agentName ? `for ${ctx.agentName}` : "right now";
                    throw Object.assign(new Error(`This identity is not available ${what}. ${fence.reason}`), { code: "IDENTITY_SESSION_DENIED", status: 400 });
                }
            }
        }
        return prepared;
    }

    /**
     * START-ID refusal order for a create (plan rev 3a): a connection with no signed-in person, or a restricted client,
     * gets the one connection refusal for every create that did not bind — whatever the name class, flag state or
     * indeterminate check — and a signed-in person gets the one generic selection refusal when identity sessions are off.
     * Shape refusals and every other error pass unchanged. Runs around the whole create, the writer's own refusals included.
     */
    async _inRefusalOrder(restriction, create) {
        try {
            return await create();
        } catch (error) {
            throw identityCreateRefusal(error, { supported: restriction?.restrictedClient !== true }) ?? error;
        }
    }

    async _ensureCreatedPlacement(view, groupId, authContext, isAdmin) {
        const normalized = groupId == null ? null : String(groupId).trim() || null;
        if (!normalized || !view?.sessionId || view.viewerGroupId === normalized) return view;
        try {
            await this.transport.mgmt.placeSessionsInGroup(
                this._placementViewer(authContext, isAdmin),
                [view.sessionId],
                normalized,
            );
            return { ...view, viewerGroupId: normalized };
        } catch {
            return view;
        }
    }

    /**
     * Viewer descriptor for viewer-scoped listing, or null for unfiltered.
     * A non-admin without a resolvable identity in enforce mode gets a viewer
     * that matches no owner and no targeted share, so they see only
     * deployment-shared trees (shared_read/shared_write are visible to every
     * admitted user by design) — never the unfiltered fleet or another user's
     * private sessions (adversarial review LOW-1 / NEW-5).
     */
    _listViewer(owner, isAdmin, forceScoped = false) {
        if (!forceScoped && (this._resourceAdmin(isAdmin) || !this.authz.enforce)) return null;
        if (!owner) return { provider: "\0nomatch", subject: "\0nomatch", systemVisible: false };
        return {
            provider: owner.provider,
            subject: owner.subject,
            systemVisible: isAdmin || this.authz.systemVisibility === "read",
        };
    }

    notifySessionEventWake(sessionId, maxSeq = null) {
        if (!this.started) return;
        this.transport.notifySessionEventWake?.(sessionId, maxSeq);
    }

    setLiveEventWakeConnected(connected) {
        this._liveEventWakeConnected = Boolean(connected);
        if (this.started) {
            this.transport.setLiveEventWakeConnected?.(this._liveEventWakeConnected);
        }
    }

    async start() {
        if (this.started) return;
        if (!this.startPromise) {
            this.startPromise = this.transport.start()
                .then(() => {
                    this.started = true;
                    const wakeConnected = this._liveEventWakeConnected || Boolean(this.livePlane?.isConnected?.());
                    this.transport.setLiveEventWakeConnected?.(wakeConnected);
                })
                .finally(() => {
                    this.startPromise = null;
                });
        }
        await this.startPromise;
    }

    async stop() {
        if (!this.started && !this.startPromise) return;
        if (this.startPromise) {
            await this.startPromise.catch(() => {});
        }
        if (this.started) {
            await this.transport.stop();
            this.started = false;
        }
    }

    async resolveSessionGroupOwner(input = {}, authOwner = null) {
        // Groups belong to the authenticated creator. Ownership is never
        // inferred from selected sessions, and never null: no-auth
        // deployments use the same anonymous principal as placement so
        // every group can receive placements.
        if (authOwner) return authOwner;
        const inputOwner = normalizeOwnerPrincipal(input?.owner);
        if (inputOwner) return inputOwner;
        return { provider: "anonymous", subject: "anonymous" };
    }

    async getBootstrap() {
        await this.start();
        return {
            mode: this.mode,
            workerCount: typeof this.transport.getWorkerCount === "function"
                ? this.transport.getWorkerCount()
                : null,
            logConfig: typeof this.transport.getLogConfig === "function"
                ? this.transport.getLogConfig()
                : null,
            defaultModel: typeof this.transport.getDefaultModel === "function"
                ? this.transport.getDefaultModel()
                : null,
            modelsByProvider: typeof this.transport.getModelsByProvider === "function"
                ? this.transport.getModelsByProvider()
                : [],
            modelsByProviderKind: "provider_type",
            creatableAgents: typeof this.transport.listCreatableAgents === "function"
                // Viewer-less bootstrap: baked + shared-scope only (null
                // principal, non-admin) so no user-scope package ever rides
                // the shared bootstrap payload. Pickers fetch the
                // viewer-scoped union per open via the listCreatableAgents op.
                ? await this._withRunAsMeRows(await this.transport.listCreatableAgents(null, false))
                : [],
            sessionCreationPolicy: typeof this.transport.getSessionCreationPolicy === "function"
                ? this.transport.getSessionCreationPolicy()
                : null,
            // Ownership/visibility posture (security model) so clients (portal,
            // MCP) can explain why a session isn't listed or a send was
            // refused, and default the share UI correctly.
            authz: {
                adminScope: this.authz.adminScope ?? "unrestricted",
                policyVersion: ADMIN_SCOPE_POLICY_VERSION,
                ownershipEnforced: this.authz.enforce,
                defaultVisibility: this.authz.defaultVisibility,
                systemVisibility: this.authz.systemVisibility,
            },
            // Workflow support (design 04 "Advertise capability/version in bootstrap"; D11): what this deployment takes now
            // (its reads, and a person's commands off unless enabled), so clients
            // gate their workflow surface before a call is refused. Configuration only; every call is decided again.
            workflows: typeof this.transport.getWorkflowCapabilities === "function"
                ? await this.transport.getWorkflowCapabilities()
                : null,
            // ToolsSandbox startup posture: when neither managed providers nor
            // host AdminContributions are registered, clients keep the exact
            // main-branch request count and hide empty Sandboxes chrome.
            toolsSandbox: {
                hasManagedProviders: Array.isArray(this.transport?.toolsSandboxProviders)
                    && this.transport.toolsSandboxProviders.length > 0,
                hasAdminContributions: Boolean(
                    (Array.isArray(this.transport?.adminContributions) && this.transport.adminContributions.length > 0)
                    || (typeof this.transport?.mgmt?.getAdminContributionRegistry === "function"
                        && this.transport.mgmt.getAdminContributionRegistry().listSerializable().length > 0),
                ),
            },
            ...(identitySessionsEnabled(process.env) ? {
                identitySessions: "available",
                // The identities whose canvas pages and HTML previews run scripts (an explicit canvasScripts: true); the
                // client shows every other owner-bound session's HTML as source text.
                userSessions: { canvasScriptIdentities: canvasScriptIdentityIds() },
            } : {}),
            signals: {
                wait: true,
                races: true,
                webhooks: Boolean(typeof this.transport.getWebhookCapabilities === "function"
                    ? this.transport.getWebhookCapabilities()?.enabled
                    : false),
            },
            webhooks: typeof this.transport.getWebhookCapabilities === "function"
                ? this.transport.getWebhookCapabilities()
                : { enabled: false, publicOrigin: null },
        };
    }

    getWebhookConfig() {
        return typeof this.transport?.getWebhookConfig === "function"
            ? this.transport.getWebhookConfig()
            : { enabled: false, publicOrigin: null };
    }

    async getWebhookRuntime() {
        await this.start();
        return typeof this.transport?.getWebhookRuntime === "function"
            ? this.transport.getWebhookRuntime()
            : null;
    }

    _webhookViewer(owner, isAdmin) {
        const principal = owner
            ? {
                provider: owner.provider,
                subject: owner.subject,
                ...(owner.displayName ? { displayName: owner.displayName } : {}),
                ...(owner.email ? { email: owner.email } : {}),
            }
            : { provider: "local", subject: "default" };
        return { principal, isAdmin: Boolean(isAdmin) };
    }

    async call(method, params = {}, authContext = null, callOptions = null) {
        if (!IDENTITY_TOKEN_ROUTE_METHODS.has(method)) return this._callImpl(method, params, authContext, callOptions);
        // Start-up, parameter checks and authorization on a token route are inside the fixed boundary.
        try {
            return await this._callImpl(method, params, authContext, callOptions);
        } catch (error) {
            throw identityTokenRouteError(error);
        }
    }

    async _callImpl(method, params = {}, authContext = null, callOptions = null) {
        await this.start();
        const safeParams = normalizeParams(params);
        const owner = normalizeSessionOwner(authContext);
        // The only authority that reaches an identity session from the portal is the
        // authenticated caller as its owner. Server-stamped after any client options; admin role adds nothing.
        const identityAccess = { owner: owner ? { provider: owner.provider, subject: owner.subject } : null };
        // Privileged when admin-role, or no-auth ("anonymous" = full access on a
        // trusted deployment). Non-admin facts reads are restricted to shared
        // visibility so a plain caller cannot read another session's private facts.
        const role = authContext?.authorization?.role;
        const isAdmin = role === "admin" || role === "anonymous";
        // From the verified token only (auth/client-restriction.js); forwarded to every identity decision and create.
        const restrictedClient = isRestrictedClient(authContext);
        // REQ16 (team/owner/req/asme-visibility-rule): an owner-bound identity shows only where a person signed in, from the verified
        // credential only. Discovery uses it; every create stamps it for the root's stored record (migration 0127).
        const person = personSignedIn(authContext);
        // R-Q1: a caller who is no signed-in person (an app-only service token) cannot create an owner-bound root either.
        const restriction = restrictedClient || !person ? { restrictedClient: true } : {};
        const resourceAdmin = this._resourceAdmin(isAdmin);
        if (this.authz.adminScope === "cluster" && (!owner || role === "anonymous")) {
            throw forbiddenError("Cluster-scoped administration requires an authenticated user.");
        }
        // Ownership/visibility gate — the single enforcement point for both
        // the generated /api/v1 routes and the legacy /api/rpc dispatcher.
        const gate = await this._authorizeCall(method, safeParams, authContext, { owner, isAdmin });
        // Row 8: an update never rebinds a session's identity or owner. After the gate (another principal still gets
        // NOT_FOUND), before anything is applied; /api/v1, /api/rpc and in-process callers all pass here.
        assertNoIdentityRebind(method, safeParams);
        if (gate.snapshot?.isSystem && (method === "setSessionVisibility" || method === "grantSessionShare")) {
            this._recordAudit({
                actor: this._auditActor(authContext),
                action: method,
                sessionId: String(safeParams.sessionId),
                decision: "deny",
                reason: "system_session_sharing_policy",
            });
            throw systemSessionSharingError();
        }
        if (gate.snapshot?.identityMode === "user" && getMethodAccess(method)?.access === "session:share" && !shareCallNarrows(method, safeParams)
            && (gate.snapshot.sharing ?? "private") === "private") {
            // Not shared while its identity's policy is private — the owner included (the typed refusal of that policy).
            throw await this._typedSharingRefusal(safeParams.sessionId,
                Object.assign(forbiddenError("Identity sessions cannot be shared."), { identityShareRefusal: true }));
        }
        if (IDENTITY_CANVAS_PORTAL_UNSUPPORTED.has(method)
            || (method === "sendMessage" && typeof safeParams.prompt === "string" && safeParams.prompt.startsWith("[canvas-action] "))) {
            // An owner-bound session's canvases take page actions and reach session files only when its identity declares
            // canvasActions, and shared KV only when it declares canvasKv. Another principal (admins included) gets NOT_FOUND first; the owner
            // gets a clear refusal.
            const snapshot = gate.snapshot ?? await this._assertIdentityReachable(safeParams.sessionId, owner);
            if (snapshot?.identityMode === "user") {
                const features = await this._sessionIdentityFeatures(safeParams.sessionId);
                const allowed = IDENTITY_CANVAS_KV_METHODS.has(method) ? features.canvasKv === true : features.canvasActions === true;
                if (!allowed) {
                    const off = [...(features.canvasKv === true ? [] : ["canvas KV"]), ...(features.canvasActions === true ? [] : ["canvas files", "page actions"])];
                    throw new IdentitySessionError(
                        `${IDENTITY_TOOL_NOT_SUPPORTED}: For this session's identity ${off.length > 1 ? `${off.slice(0, -1).join(", ")} and ${off.at(-1)} are` : `${off[0]} is`} off. Nothing was changed.`,
                        IDENTITY_TOOL_NOT_SUPPORTED, 403);
                }
            }
        }
        const listViewer = this._listViewer(owner, isAdmin);
        const dispatch = async () => {
        switch (method) {
            case "listSessions": {
                // Identity sessions: only their owner (or a person it is shared with) lists them, admins included.
                const list = await this._filterIdentityRows(await (listViewer
                    ? this.transport.mgmt.listSessionsVisible(listViewer, placementPrincipal(authContext))
                    : this.transport.mgmt.listSessions(placementPrincipal(authContext))), owner);
                return Array.isArray(list) ? list.map((s) => this._sessionViewForViewer(s, owner, isAdmin)) : list;
            }
            case "listSessionGroups":
                // Viewer-scoped: everyone (admins included) sees only their
                // own groups — a group is a user's private organization.
                return this.transport.mgmt.listSessionGroups(this._placementViewer(authContext, isAdmin));
            case "createSessionGroup":
                return this.transport.createSessionGroup({
                    ...(safeParams.input || {}),
                    owner: await this.resolveSessionGroupOwner(safeParams.input || {}, owner),
                });
            case "updateSessionGroup":
                return this.transport.updateSessionGroup(safeParams.groupId, safeParams.patch || {});
            case "placeSessionsInGroup":
            case "assignSessionsToGroup":
            case "moveSessionsToGroup":
                return this._placeSessionsInGroup(method, safeParams, authContext, { isAdmin });
            case "getChildOutcome":
                return this.transport.getChildOutcome(safeParams.childSessionId);
            case "listChildOutcomes":
                return this.transport.listChildOutcomes(safeParams.parentSessionId);
            case "listSessionsPage": {
                // The portal opts into a personal catalog even when its user
                // also has unrestricted fleet administration. With no signed-in
                // principal (trusted no-auth deployments), retain the legacy
                // unfiltered behavior because there is no "me" to scope to.
                const pageViewer = safeParams.viewerOnly === true && owner
                    ? this._listViewer(owner, isAdmin, true)
                    : listViewer;
                // Identity sessions: hidden rows never reach the page, nor its next cursor.
                const page = await this._listVisibleSessionsPage({
                    ...normalizeSessionPageOptions(safeParams),
                    ...(pageViewer ? { viewer: pageViewer } : {}),
                    placement: placementPrincipal(authContext),
                }, owner);
                if (page && Array.isArray(page.sessions)) {
                    return { ...page, sessions: page.sessions.map((s) => this._sessionViewForViewer(s, owner, isAdmin)) };
                }
                return page;
            }
            case "getSession": {
                const view = await this.transport.mgmt.getSession(safeParams.sessionId, placementPrincipal(authContext));
                return this._sessionViewForViewer(view, owner, isAdmin);
            }
            case "getOrchestrationStats":
                return this.transport.getOrchestrationStats(safeParams.sessionId);
            case "getSessionMetricSummary":
                return this.transport.getSessionMetricSummary(safeParams.sessionId);
            case "getSessionFootprint":
                return this.transport.getSessionFootprint(safeParams.sessionId);
            case "getSessionWorkspace": {
                const canReadFiles = gate.snapshot
                    ? evaluateSessionAccess("session:files", gate.snapshot, {
                        isAdmin,
                        adminScope: this.authz.adminScope,
                        systemReadable: this.authz.systemVisibility === "read",
                    }).allowed
                    : true;
                return this.transport.mgmt?._runWithPortalAccessHint
                    ? this.transport.mgmt._runWithPortalAccessHint(
                        safeParams.sessionId,
                        { ...(gate.snapshot || {}), canReadFiles },
                        () => this.transport.getSessionWorkspace(safeParams.sessionId),
                    )
                    : this.transport.getSessionWorkspace(safeParams.sessionId);
            }
            // Workflow: the read-only view of a workflow session, after the session:read gate above (its not-found
            // privacy comes first). Only an absent run is omitted: a run given, empty or not a string included, reaches the
            // adapter's own validation unchanged. The run is looked up within the authorized workflow; nothing is changed.
            // A section's next page (cursor) and one execution's whole value (executionId) are reads of the same workflow
            // under the same gate; each option is passed only when given, and the adapter checks it.
            // When the deployment takes a person's workflow commands, the view says which ones this workflow
            // takes, and this adds whether the caller may send them (updateWorkflow's own gate, decided on this read's access).
            // A draft's YAML (personCommands.draft: the scripts and prompts the graph does not show) is for a caller who may
            // change the draft; it is left out for anyone else. So are the values the definition's author wrote in its input
            // schema and its diagnostics' paths and messages (adversarial review R2-SF-2, workflowReaderView): a caller who
            // can read the session but not change the workflow cannot read its YAML either.
            case "readWorkflow": {
                // The read's options are the operation's declared query parameters (protocol.js), each passed only when given.
                const readOptions = {};
                for (const [key, spec] of Object.entries(getOperation("readWorkflow").params)) {
                    if (spec.in !== "path" && safeParams[key] !== undefined && safeParams[key] !== null) readOptions[key] = safeParams[key];
                }
                // A definition revision's YAML (comparing two versions, owner decision q4) and a step's inputs with the draft's
                // YAML they propose (q6) are for a person who may change the workflow, as the draft's YAML is; anyone else who
                // can read the session is refused before anything is read.
                if (readOptions.definitionRevision !== undefined || readOptions.stepInput !== undefined) {
                    const viewer = this._workflowCommandViewer(gate.snapshot, isAdmin);
                    if (!viewer.allowed) throw forbiddenError(`${viewer.reason ?? "You cannot change this workflow."} Its versions' YAML is for those who can.`);
                }
                // Re-run grants and pinned approval ownership are evaluated against the signed-in caller.
                const read = await this.transport.readWorkflow(safeParams.sessionId, readOptions,
                    { principal: owner ? { provider: owner.provider, subject: owner.subject, displayName: owner.displayName ?? null } : null });
                const viewer = this._workflowCommandViewer(gate.snapshot, isAdmin);
                if (readOptions.rerunPlan !== undefined && !viewer.allowed) return rerunPlanForReader(read);
                const readerView = viewer.allowed ? read : workflowReaderView(read);
                if (!readerView || typeof readerView !== "object" || Array.isArray(readerView)) return readerView;
                // Review SF-D4: whether this viewer may read the Workflow's owner-only files (its whole base instructions),
                // on every Workflow read, whether or not the deployment takes a person's workflow commands; the portal shows
                // the owner-only summary otherwise. The file stays gated on each read of it.
                const overview = !["cursor", "executionId", "kvRevision", "kvKey", "agentVersions", "definitionRevision", "stepInput", "rerunPlan"]
                    .some((key) => readOptions[key] !== undefined);
                const view = overview
                    ? { ...readerView, ownerOnlyArtifacts: { readable: this._ownerOnlyArtifactsReadable(gate?.snapshot ?? null, isAdmin) } }
                    : readerView;
                // The SDK's answer rules (workflowApprovalAnswers) on each approval row, for this viewer's access only: the owner
                // who may change the Workflow. The SDK read already judged the run, branch and deadline by PostgreSQL's clock;
                // this only lowers its answer.
                const commands = view.personCommands && typeof view.personCommands === "object" ? view.personCommands : null;
                workflowApprovalAnswers(view, { callerIsOwner: viewer.allowed && gate.snapshot?.viewerIsOwner === true,
                    ...(commands ? { acceptsAnswer: commands.operations?.includes("approval_respond") === true && !commands.restriction } : {}) });
                if (!commands) return view;
                const { draft, ...personCommands } = commands;
                return { ...view, personCommands: { ...personCommands, ...(viewer.allowed && draft !== undefined ? { draft } : {}), viewer } };
            }
            // Workflow: a person's command, after the session:manage gate
            // above, which is enforced for it even while the ownership switch is off. The actor is the signed-in caller,
            // never a field of the command; the command is passed as it is, and the adapter refuses what is not one.
            // Stage 2.1: a session's Workflow Definitions, after the gate above (session:read for list and read, session:manage for
            // a person's save, start and delete; enforced whatever the ownership switch says). The actor is the signed-in caller.
            case "listSessionWorkflowDefinitions":
                return this.transport.listSessionWorkflowDefinitions(safeParams.sessionId, { includeDeleted: safeParams.includeDeleted === true });
            // Stage 2.1b: the read says whether this caller may save, start and delete (updateWorkflow's own gate on this read's
            // access, as a Workflow's read says it). A revision's YAML is for one who may; anyone else who can read the session gets
            // no YAML, and the input schema and diagnostics as a Workflow's reader gets them (workflowReaderView, R2-SF-2).
            case "readSessionWorkflowDefinition": {
                const read = await this.transport.readSessionWorkflowDefinition(safeParams.sessionId, { definitionId: safeParams.definitionId ?? null,
                    name: safeParams.name ?? null, revision: safeParams.revision ?? null });
                if (!read || typeof read !== "object" || Array.isArray(read)) return read;
                const viewer = this._workflowCommandViewer(gate.snapshot, isAdmin);
                if (viewer.allowed) return { ...read, viewer };
                const reader = workflowReaderView(read);
                if (!reader.revision || typeof reader.revision !== "object") return { ...reader, viewer };
                const { yaml: _yaml, ...revision } = reader.revision;
                return { ...reader, revision, viewer };
            }
            case "readSessionWorkflowCard":
                return this.transport.readSessionWorkflowCard(safeParams.sessionId, { name: safeParams.name });
            case "readWorkflowSkills":
                return this.transport.readWorkflowSkills(
                    safeParams.name !== undefined && safeParams.name !== null ? { name: safeParams.name } : {},
                );
            case "validateWorkflowDefinition":
                return this.transport.validateWorkflowDefinition(safeParams.yaml);
            case "saveSessionWorkflowDefinition":
                return this.transport.saveSessionWorkflowDefinition(safeParams.sessionId, { name: safeParams.name, yaml: safeParams.yaml,
                    definitionId: safeParams.definitionId ?? null, expectedRevision: safeParams.expectedRevision ?? null, operationId: safeParams.operationId },
                    { principal: owner ? { provider: owner.provider, subject: owner.subject, displayName: owner.displayName ?? owner.email ?? null } : null,
                        ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}) });
            case "startSessionWorkflowDefinition":
                return this.transport.startSessionWorkflowDefinition(safeParams.sessionId, {
                    ...(safeParams.definitionId !== undefined ? { definitionId: safeParams.definitionId } : {}),
                    ...(safeParams.name !== undefined ? { name: safeParams.name } : {}),
                    revision: safeParams.revision ?? null, runAgainOf: safeParams.runAgainOf ?? null, inputs: safeParams.inputs ?? {},
                    vars: safeParams.vars ?? null, notifyParent: safeParams.notifyParent !== false, operationId: safeParams.operationId,
                    ...(safeParams.key !== undefined ? { key: safeParams.key } : {}),
                    ...(Object.hasOwn(safeParams, "workspace") ? { workspace: safeParams.workspace } : {}),
                    // OF-S2-7: agent node models chosen at start (the SDK checks them against the revision and the owning session's catalog).
                    ...(safeParams.agentModels !== undefined && safeParams.agentModels !== null ? { agentModels: safeParams.agentModels } : {}),
                    ...(safeParams.decisionModels !== undefined && safeParams.decisionModels !== null ? { decisionModels: safeParams.decisionModels } : {}),
                    // Phase 3 I7: a re-run from a step, and whether an MCP server sent it (OQ5: it never reuses an answered approval).
                    ...(safeParams.rerunFrom !== undefined && safeParams.rerunFrom !== null ? { rerunFrom: safeParams.rerunFrom, viaMcp: Boolean(safeParams.viaMcp) } : {}) },
                    { principal: owner ? { provider: owner.provider, subject: owner.subject } : null,
                        ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}) });
            case "deleteSessionWorkflowDefinition":
                return this.transport.deleteSessionWorkflowDefinition(safeParams.sessionId, {
                    ...(safeParams.definitionId !== undefined ? { definitionId: safeParams.definitionId } : {}),
                    ...(safeParams.name !== undefined ? { name: safeParams.name } : {}),
                    operationId: safeParams.operationId },
                    { principal: owner ? { provider: owner.provider, subject: owner.subject, displayName: owner.displayName ?? null } : null,
                        ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}) });
            // Stage 2.3: a person's Make a copy of a package's locked definition, and its package's newer version for the next
            // Workflow, after the session:manage gate above.
            case "copySessionWorkflowDefinition":
                return this.transport.copySessionWorkflowDefinition(safeParams.sessionId, {
                    ...(safeParams.definitionId !== undefined ? { definitionId: safeParams.definitionId } : {}),
                    ...(safeParams.name !== undefined ? { name: safeParams.name } : {}),
                    revision: safeParams.revision ?? null, operationId: safeParams.operationId },
                    { principal: owner ? { provider: owner.provider, subject: owner.subject, displayName: owner.displayName ?? owner.email ?? null } : null,
                        ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}) });
            case "updateSessionWorkflowPackage":
                return this.transport.updateSessionWorkflowPackage(safeParams.sessionId, {
                    ...(safeParams.definitionId !== undefined ? { definitionId: safeParams.definitionId } : {}),
                    ...(safeParams.name !== undefined ? { name: safeParams.name } : {}),
                    operationId: safeParams.operationId },
                    { principal: owner ? { provider: owner.provider, subject: owner.subject, displayName: owner.displayName ?? null } : null,
                        ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}) });
            case "updateWorkflow": {
                // The session the command comes from, when the caller names one: a definition operation from inside a Workflow
                // is refused (review SF-2).
                const workflowOptions = {
                    principal: owner ? { provider: owner.provider, subject: owner.subject } : null,
                    identityAccess,
                    ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}),
                };
                // Portal-attested admin rides on a separate trailing host-only argument, never on options.principal or command JSON.
                // The portal vouches for a person. A call that names a session comes from an agent, whoever signed it in.
                return workflowOptions.originatingSessionId == null && this._resourceAdmin(isAdmin, gate.snapshot)
                    ? this.transport.updateWorkflow(safeParams.sessionId, safeParams.command, workflowOptions, { portalAdmin: true })
                    : this.transport.updateWorkflow(safeParams.sessionId, safeParams.command, workflowOptions);
            }
            case "sendWorkflowInput": {
                const input = {
                    contract: safeParams.contract,
                    ...(Object.hasOwn(safeParams, "payload") ? { payload: safeParams.payload } : {}),
                    ...(safeParams.correlation !== undefined ? { correlation: safeParams.correlation } : {}),
                    operationId: safeParams.operationId,
                    ...(safeParams.ttlSeconds !== undefined ? { ttlSeconds: safeParams.ttlSeconds } : {}),
                    ...(safeParams.runId !== undefined ? { runId: safeParams.runId } : {}),
                };
                return this.transport.sendWorkflowInput(safeParams.sessionId, input,
                    { principal: owner ? { provider: owner.provider, subject: owner.subject } : null, identityAccess,
                        ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}) });
            }
            // Session workspaces: the wait for the answer holds this request,
            // so the caller's timeout is bounded like the other long waits.
            case "setSessionWorkspace":
                return this.transport.setSessionWorkspace(
                    safeParams.sessionId,
                    { expectedRevision: safeParams.expectedRevision, workspace: safeParams.workspace ?? null },
                    { ...(safeParams.options || {}), identityAccess, timeoutMs: clampInteger(safeParams.options?.timeoutMs, 120_000, 1_000, 300_000) },
                );
            case "retrySessionWorkspace":
                return this.transport.retrySessionWorkspace(
                    safeParams.sessionId,
                    { ...(safeParams.options || {}), identityAccess, timeoutMs: clampInteger(safeParams.options?.timeoutMs, 60_000, 1_000, 300_000) },
                );
            // Workspace files (the Workspace pane): the session's owner only
            // (session:files); the files are on this portal's own mount.
            case "listSessionWorkspaceFolders":
                return this.transport.mgmt?._runWithPortalAccessHint
                    ? this.transport.mgmt._runWithPortalAccessHint(safeParams.sessionId, gate.snapshot, () =>
                        this.transport.listSessionWorkspaceFolders(safeParams.sessionId))
                    : this.transport.listSessionWorkspaceFolders(safeParams.sessionId);
            case "sessionWorkspaceFiles":
                return this.transport.mgmt?._runWithPortalAccessHint
                    ? this.transport.mgmt._runWithPortalAccessHint(safeParams.sessionId, gate.snapshot, () =>
                        this.transport.sessionWorkspaceFiles(safeParams.sessionId, safeParams.call || {}))
                    : this.transport.sessionWorkspaceFiles(safeParams.sessionId, safeParams.call || {});
            case "canvasWorkspace":
                return this.transport.mgmt?._runWithPortalAccessHint
                    ? this.transport.mgmt._runWithPortalAccessHint(safeParams.sessionId, gate.snapshot, () =>
                        this.transport.canvasWorkspace(safeParams.sessionId, safeParams.slot, safeParams.call || {}))
                    : this.transport.canvasWorkspace(safeParams.sessionId, safeParams.slot, safeParams.call || {});
            case "regenerateSession":
                return this.transport.regenerateSession(safeParams.sessionId, { ...(safeParams.options || {}), identityAccess });
            case "getSessionTokensByModel":
                return this.transport.getSessionTokensByModel(safeParams.sessionId);
            case "getSessionTreeStats":
                return this.transport.getSessionTreeStats(safeParams.sessionId);
            case "getFleetStats": {
                const stats = await this.transport.getFleetStats({
                    includeDeleted: safeParams.includeDeleted,
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
                return resourceAdmin ? stats : projectFleetAccounting(stats);
            }
            case "getUserStats": {
                const stats = await this.transport.getUserStats({
                    includeDeleted: safeParams.includeDeleted,
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
                return resourceAdmin ? stats : projectUserAccounting(stats);
            }
            case "getCurrentUserProfile": {
                const profile = await this.transport.getCurrentUserProfile({
                    principal: requireUserPrincipal(authContext, "getCurrentUserProfile"),
                });
                return profile ? { ...profile, isAdmin, adminScope: this.authz.adminScope ?? "unrestricted", capabilities: adminCapabilities(isAdmin, this.authz.adminScope) } : profile;
            }
            case "setCurrentUserProfileSettings":
                return this.transport.setCurrentUserProfileSettings({
                    principal: requireUserPrincipal(authContext, "setCurrentUserProfileSettings"),
                    settings: safeParams.settings,
                });
            case "setCurrentUserGitHubCopilotKey":
                return this.transport.setCurrentUserGitHubCopilotKey({
                    principal: requireUserPrincipal(authContext, "setCurrentUserGitHubCopilotKey"),
                    key: typeof safeParams.key === "string" ? safeParams.key : null,
                });
            case "setSystemGitHubCopilotKey": {
                if (!isAdmin) {
                    const err = new Error("Portal RPC 'setSystemGitHubCopilotKey' requires the admin role.");
                    err.code = "PORTAL_ADMIN_REQUIRED";
                    throw err;
                }
                return this.transport.setSystemGitHubCopilotKey({
                    actor: normalizeSessionOwner(authContext),
                    key: typeof safeParams.key === "string" ? safeParams.key : null,
                });
            }
            case "getSystemGitHubCopilotKeyStatus": {
                if (!isAdmin) {
                    const err = new Error("Portal RPC 'getSystemGitHubCopilotKeyStatus' requires the admin role.");
                    err.code = "PORTAL_ADMIN_REQUIRED";
                    throw err;
                }
                return this.transport.getSystemGitHubCopilotKeyStatus();
            }
            case "getSessionSkillUsage":
                return this.transport.getSessionSkillUsage(safeParams.sessionId, {
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
            case "getSessionTreeSkillUsage":
                return this.transport.getSessionTreeSkillUsage(safeParams.sessionId, {
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
            case "getFleetSkillUsage":
                return this.transport.getFleetSkillUsage({
                    includeDeleted: safeParams.includeDeleted,
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
            case "getFleetRetrievalUsage":
                return this.transport.getFleetRetrievalUsage({
                    includeDeleted: safeParams.includeDeleted,
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
            case "getSessionRetrievalUsage":
                return this.transport.getSessionRetrievalUsage(safeParams.sessionId, {
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
            case "getSessionTreeRetrievalUsage":
                return this.transport.getSessionTreeRetrievalUsage(safeParams.sessionId, {
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                });
            case "getSessionGraphNodeUsage":
                return this.transport.getSessionGraphNodeUsage(safeParams.sessionId, {
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                    limit: safeParams.limit,
                    nodeKeyLike: safeParams.nodeKeyLike,
                    kind: safeParams.kind,
                });
            case "getSessionGraphEdgeSearchUsage":
                return this.transport.getSessionGraphEdgeSearchUsage(safeParams.sessionId, {
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                    limit: safeParams.limit,
                });
            case "getSessionGraphSearches":
                return this.transport.getSessionGraphSearches(safeParams.sessionId, safeParams.limit);
            case "getFleetGraphNodeUsage":
                return this.transport.getFleetGraphNodeUsage({
                    includeDeleted: safeParams.includeDeleted,
                    since: safeParams.since ? new Date(safeParams.since) : undefined,
                    limit: safeParams.limit,
                    nodeKeyLike: safeParams.nodeKeyLike,
                    kind: safeParams.kind,
                });
            case "getSessionFactsStats":
                return this.transport.getSessionFactsStats(safeParams.sessionId);
            case "getSessionTreeFactsStats":
                return this.transport.getSessionTreeFactsStats(safeParams.sessionId);
            case "getSharedFactsStats":
                return this.transport.getSharedFactsStats();
            case "getFactsTombstoneStats":
                return this.transport.getFactsTombstoneStats({ ttlSeconds: safeParams.ttlSeconds });

            // ── Facts data-plane ────────────────────────────────────────
            case "factsCapabilities":
                return this.transport.factsCapabilities();
            case "readFacts": {
                // Identity sessions: no identity-session fact leaves, admins included.
                if (typeof safeParams.sessionId === "string" && safeParams.sessionId.trim()) {
                    await this._refuseIdentityFacts(safeParams.sessionId, owner);
                }
                if (!resourceAdmin && typeof safeParams.sessionId === "string" && safeParams.sessionId.trim()) {
                    const sessionId = safeParams.sessionId.trim();
                    await this._gateSession(method, "session:read", sessionId, authContext, { owner, isAdmin });
                    return this._filterIdentityFacts(await this.transport.readFacts(safeParams, { admin: false, sessionId }), owner);
                }
                if (typeof safeParams.sessionId === "string" && safeParams.sessionId.trim()) {
                    await this._assertIdentityReachable(safeParams.sessionId, owner);
                }
                return this._filterIdentityFacts(await this.transport.readFacts(safeParams, { admin: resourceAdmin }), owner);
            }
            case "storeFact":
                return this.transport.storeFact(safeParams.input);
            case "deleteFact":
                return this.transport.deleteFactRecord(safeParams.input);
            case "searchFacts":
                return this._filterIdentityFacts(await this.transport.searchFacts(safeParams.query, safeParams.opts, { admin: resourceAdmin }), owner);
            case "similarFacts": {
                const anchorSessionId = factSessionId({ scopeKey: safeParams.scopeKey });
                if (anchorSessionId) await this._refuseIdentityFacts(anchorSessionId, owner);
                return this._filterIdentityFacts(await this.transport.similarFacts(safeParams.scopeKey, safeParams.opts, { admin: resourceAdmin }), owner);
            }
            case "getEmbedderStatus":
                return this.transport.getFactsEmbedderStatus();
            case "startFactsEmbedder":
                return this.transport.startFactsEmbedder({ intervalSeconds: safeParams.intervalSeconds, batch: safeParams.batch });
            case "stopFactsEmbedder":
                return this.transport.stopFactsEmbedder(safeParams.reason);
            case "forcePurgeFacts":
                return this.transport.forcePurgeFacts(safeParams.input);

            // ── Graph data-plane ────────────────────────────────────────
            case "searchGraphNodes":
                return this.transport.searchGraphNodes(safeParams.query);
            case "searchGraphEdges":
                return this.transport.searchGraphEdges(safeParams.query);
            case "graphNeighbourhood":
                return this.transport.graphNeighbourhood(safeParams.nodeKey, safeParams.depth, { namespace: safeParams.namespace });
            case "upsertGraphNode":
                return this.transport.upsertGraphNode(safeParams.input);
            case "upsertGraphEdge":
                return this.transport.upsertGraphEdge(safeParams.input);
            case "deleteGraphNode":
                return this.transport.deleteGraphNode(safeParams.nodeKey, { namespace: safeParams.namespace });
            case "deleteGraphEdge":
                return this.transport.deleteGraphEdge(safeParams.fromKey, safeParams.toKey, safeParams.predicateKey, { namespace: safeParams.namespace });
            case "graphStats":
                return this.transport.graphStats({ namespace: safeParams.namespace });
            case "listGraphNamespaces":
                return this.transport.listGraphNamespaces({ prefix: safeParams.prefix, includeArchived: safeParams.includeArchived, includeDetails: safeParams.includeDetails });
            case "getGraphNamespace":
                return this.transport.getGraphNamespace(safeParams.namespace);
            case "upsertGraphNamespace":
                return this.transport.upsertGraphNamespace(safeParams.input);
            case "deleteGraphNamespace":
                return this.transport.deleteGraphNamespace(safeParams.namespace);
            case "pruneDeletedSummaries":
                return this.transport.pruneDeletedSummaries(new Date(safeParams.olderThan));
            case "getExecutionHistory":
                return this.transport.getExecutionHistory(safeParams.sessionId, safeParams.executionId);
            case "createSession":
            case "createSessionWithIdentity": return this._inRefusalOrder(restriction, async () => {
                // START-ID: omission only on the ordinary op, one required name on the named one, read raw first.
                const named = method === "createSessionWithIdentity";
                const selection = readCreateInput(method, params);
                const safeParams = withSelection(params, selection);
                // Identity sessions: bound to the AUTHENTICATED caller
                // (never to params). The identity is resolved here for every create, the default included, so its route
                // rules apply; the selectors go to the writer unchanged, which checks them again.
                const prepared = await this._prepareIdentityCreate(safeParams, owner, role, { route: "generic", ...restriction });
                await this._assertPlacementGroupOwned(safeParams.groupId, authContext, { isAdmin });
                const created = await this.transport.createSession({
                    model: safeParams.model,
                    reasoningEffort: safeParams.reasoningEffort,
                    contextTier: safeParams.contextTier,
                    groupId: safeParams.groupId,
                    owner,
                    visibility: prepared.visibility(normalizeVisibility(safeParams.visibility, this.authz.defaultVisibility)),
                    ...(safeParams.workspace != null ? { workspace: safeParams.workspace } : {}),
                    ...(safeParams.toolsSandbox !== undefined ? { toolsSandbox: safeParams.toolsSandbox } : {}),
                    ...prepared.selectors,
                    identityBindContext: { surface: "portal", route: "generic", ...restriction, personSignedIn: person },
                });
                return this._ensureCreatedPlacement(assertNamedEcho(created, selection, named), safeParams.groupId, authContext, isAdmin);
            });
            case "listBindableIdentities": {
                // Display only: filtered by the sealed bind rule for the authenticated caller; create checks again.
                const { principal, ctx } = this._identityDiscovery(owner, person);
                return identityRegistry().listBindable(principal, ctx);
            }
            case "createSessionForAgent":
            case "createSessionForAgentWithIdentity": return this._inRefusalOrder(restriction, async () => {
                const named = method === "createSessionForAgentWithIdentity";
                const selection = readCreateInput(method, params);
                const safeParams = withSelection(params, selection);
                // Owner-bound for a named agent only when the workers' published snapshot finds it eligible. This check
                // decides; the worker checks again when it binds the agent. Every create resolves its identity here, the
                // default included; the selectors go to the writer unchanged.
                const prepared = await this._prepareIdentityCreate(safeParams, owner, role, { route: "agent", agentName: safeParams.agentName, ...restriction });
                if (prepared.mode === "user") {
                    // Only the copy this viewer would start is judged; another owner's copy reads like an unknown name.
                    const copyKey = await this._runAsMeCopyKey(safeParams.agentName, owner, resourceAdmin);
                    // The fence is read again here: one that closed since _prepareIdentityCreate refuses too.
                    const fence = await this._runAsMeWorkerFence();
                    const eligibility = !fence.ok ? { eligible: false, unsupported: [], reason: fence.reason }
                        : runAsMeEligibilityFromSnapshot(await this._readRunAsMeEligibility(), copyKey, fence.exact ? prepared.id : null);
                    if (!eligibility.eligible) {
                        throw Object.assign(new Error(`This identity is not available for ${safeParams.agentName}. ${eligibility.reason}`),
                            { code: "IDENTITY_SESSION_DENIED", status: 400, blockers: eligibility.unsupported });
                    }
                } else if (identityRegistry().ids().length > 1 && identitySessionsEnabled(process.env)) {
                    // Another identity is refused only for a tool that leaves it out; the worker checks again when it binds the agent.
                    const limit = identityAgentLimit(await this._readRunAsMeEligibility().catch(() => null),
                        await this._runAsMeCopyKey(safeParams.agentName, owner, resourceAdmin), prepared.id);
                    if (limit) {
                        throw Object.assign(new Error(`This identity is not available for ${safeParams.agentName}. ${limit.reason}`),
                            { code: "IDENTITY_SESSION_DENIED", status: 400, blockers: limit.unsupported });
                    }
                }
                await this._assertPlacementGroupOwned(safeParams.groupId, authContext, { isAdmin });
                const created = await this.transport.createSessionForAgent(safeParams.agentName, {
                    model: safeParams.model,
                    reasoningEffort: safeParams.reasoningEffort,
                    contextTier: safeParams.contextTier,
                    title: safeParams.title,
                    splash: safeParams.splash,
                    splashMobile: safeParams.splashMobile,
                    initialPrompt: safeParams.initialPrompt,
                    groupId: safeParams.groupId,
                    owner,
                    isAdmin: resourceAdmin,
                    visibility: prepared.visibility(normalizeVisibility(safeParams.visibility, this.authz.defaultVisibility)),
                    ...(safeParams.workspace != null ? { workspace: safeParams.workspace } : {}),
                    ...(safeParams.toolsSandbox !== undefined ? { toolsSandbox: safeParams.toolsSandbox } : {}),
                    ...prepared.selectors,
                    identityBindContext: { surface: "portal", route: "agent", agentName: String(safeParams.agentName ?? ""), ...restriction, personSignedIn: person },
                });
                return this._ensureCreatedPlacement(assertNamedEcho(created, selection, named), safeParams.groupId, authContext, isAdmin);
            });
            case "listCreatableAgents":
                return this._withRunAsMeRows(await this.transport.listCreatableAgents(owner, resourceAdmin), this._identityDiscovery(owner, person));
            // Stage 2.3 (P1, P2): the package Workflow Definitions the caller can make a session for, and making one. The caller's
            // own packages and the shared ones; the session is theirs.
            case "listCreatableWorkflows":
                return this._withWorkflowRunAsMeRows(await this.transport.listCreatableWorkflows(owner), this._identityDiscovery(owner, person));
            case "createSessionForWorkflow":
            case "createSessionForWorkflowWithIdentity": return this._inRefusalOrder(restriction, async () => {
                const named = method === "createSessionForWorkflowWithIdentity";
                const selection = readCreateInput(method, params);
                const safeParams = withSelection(params, selection);
                // A Workflow's coordinating session binds its identity as any create does (_prepareIdentityCreate): a
                // restricted calling client reaches no owner-bound identity (the unknown-identity 403), and an owner-bound
                // one needs a signed-in owner, the worker fence and Workflows on as you. The writer checks again.
                const prepared = await this._prepareIdentityCreate(safeParams, owner, role, { route: "workflow", ...restriction });
                if (prepared.mode === "user" && registeredIdentityFeatures(prepared.id).workflows !== true) {
                    throw Object.assign(new Error(WORKFLOWS_NOT_AS_YOU), { code: "IDENTITY_SESSION_DENIED", status: 400 });
                }
                await this._assertPlacementGroupOwned(safeParams.groupId, authContext, { isAdmin });
                if (typeof safeParams.ref !== "string" || !safeParams.ref.includes("/")) {
                    throw Object.assign(new Error("createSessionForWorkflow requires ref: <package>/<name>"), { code: "INVALID_REQUEST", status: 400 });
                }
                // Identity sessions: another identity's session cannot originate anything.
                if (typeof safeParams.originatingSessionId === "string") {
                    await this._assertIdentityReachable(safeParams.originatingSessionId, owner);
                }
                const created = await this.transport.createSessionForWorkflow(safeParams.ref, {
                    model: safeParams.model,
                    reasoningEffort: safeParams.reasoningEffort,
                    contextTier: safeParams.contextTier,
                    groupId: safeParams.groupId,
                    owner,
                    visibility: prepared.visibility(normalizeVisibility(safeParams.visibility, this.authz.defaultVisibility)),
                    ...(safeParams.originatingSessionId !== undefined ? { originatingSessionId: safeParams.originatingSessionId } : {}),
                    ...(safeParams.toolsSandbox !== undefined ? { toolsSandbox: safeParams.toolsSandbox } : {}),
                    ...prepared.selectors,
                    identityBindContext: { surface: "portal", route: "workflow", ...restriction, personSignedIn: person },
                });
                return this._ensureCreatedPlacement(assertNamedEcho(created, selection, named), safeParams.groupId, authContext, isAdmin);
            });
            case "getSessionCreationPolicy":
                return this.transport.getSessionCreationPolicy();

            // ── Agent packages (docs/proposals/agent-packages.md) ────
            // access "authed" + creator-or-admin enforcement in the registry
            // procs; viewer filtering in the catalog reads. `owner` is the
            // authenticated principal, `resourceAdmin` the resolved role.
            case "listAgentPackages":
                return this.transport.listAgentPackages(owner, resourceAdmin);
            case "getAgentPackage":
                return this.transport.getAgentPackage(safeParams.name, owner, resourceAdmin, packageSelectorParams(safeParams));
            case "getAgentPackageTree":
                return this.transport.getAgentPackageTree(safeParams.name, safeParams.semver ?? null, owner, resourceAdmin, packageSelectorParams(safeParams));
            case "getAgentPackageFile":
                return this.transport.getAgentPackageFile(safeParams.name, safeParams.semver ?? null, safeParams.filePath, owner, resourceAdmin, packageSelectorParams(safeParams));
            case "uploadAgentPackage":
                return this.transport.uploadAgentPackage(safeParams.files, safeParams.scope, owner, resourceAdmin);
            case "listAgentWorkerState": {
                const rows = await this.transport.listAgentWorkerState();
                return resourceAdmin ? rows : rows.map(projectAgentWorkerState);
            }
            case "listWorkers": {
                const rows = await this.transport.listWorkers();
                return resourceAdmin ? rows : rows.map(projectWorker);
            }
            case "setAgentPackageScope":
                // `scope` here is the TARGET; the copy selector carries only
                // the optional admin owner override (source scope is derived
                // from the direction in the transport).
                return this.transport.setAgentPackageScope(safeParams.name, safeParams.scope, owner, resourceAdmin, packageSelectorParams(safeParams, { scopeless: true }));
            case "setAgentPackageEnabled":
                return this.transport.setAgentPackageEnabled(safeParams.name, safeParams.enabled, owner, resourceAdmin, packageSelectorParams(safeParams));
            case "grantAgentPackageEditor": {
                const grantee = safeParams.user && typeof safeParams.user === "object" ? safeParams.user : {};
                if (!grantee.provider || !grantee.subject) {
                    throw Object.assign(new Error("grantAgentPackageEditor requires user { provider, subject }"), { code: "INVALID_REQUEST" });
                }
                await this.transport.grantAgentPackageEditor(safeParams.name, grantee, owner, resourceAdmin);
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "grantAgentPackageEditor",
                    sessionId: null,
                    target: `${grantee.provider}/${grantee.subject}`,
                    decision: "share_change",
                    reason: `package=${safeParams.name}`,
                });
                return { name: safeParams.name, granted: { provider: grantee.provider, subject: grantee.subject } };
            }
            case "revokeAgentPackageEditor": {
                const grantee = safeParams.user && typeof safeParams.user === "object" ? safeParams.user : {};
                if (!grantee.provider || !grantee.subject) {
                    throw Object.assign(new Error("revokeAgentPackageEditor requires user { provider, subject }"), { code: "INVALID_REQUEST" });
                }
                await this.transport.revokeAgentPackageEditor(safeParams.name, grantee, owner, resourceAdmin);
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "revokeAgentPackageEditor",
                    sessionId: null,
                    target: `${grantee.provider}/${grantee.subject}`,
                    decision: "share_change",
                    reason: `package=${safeParams.name}`,
                });
                return { name: safeParams.name, revoked: { provider: grantee.provider, subject: grantee.subject } };
            }
            case "listAgentPackageEditors":
                return this.transport.listAgentPackageEditors(safeParams.name);
            case "pinAgentPackageVersion":
                return this.transport.pinAgentPackageVersion(safeParams.name, safeParams.semver, owner, resourceAdmin, packageSelectorParams(safeParams));
            case "deleteAgentPackage":
                return this.transport.deleteAgentPackage(safeParams.name, owner, resourceAdmin, packageSelectorParams(safeParams));
            case "republishAgentPackageVersion":
                return this.transport.republishAgentPackageVersion(
                    safeParams.name, safeParams.semver ?? null, safeParams.targetScope,
                    owner, resourceAdmin, {
                        selector: packageSelectorParams(safeParams),
                        createdBy: principalLabel(authContext),
                    },
                );

            case "listFeatureFlags":
            case "getClusterFeatureFlags":
            case "getMyFeatureFlags":
                return this.transport.mgmt[method]({ principal: owner, isAdmin });
            case "getCurrentMotd":
                return this.transport.mgmt.getCurrentMotd({ principal: owner, isAdmin });
            case "dismissMotd":
            case "deleteMotd":
                return this.transport.mgmt[method]({ principal: owner, isAdmin }, safeParams.motdId);
            case "getMotdImage":
                return this.transport.mgmt.getMotdImage({ principal: owner, isAdmin }, safeParams.motdId, safeParams.mobile);
            case "listMotds":
                return this.transport.mgmt.listMotds({ principal: owner, isAdmin }, safeParams.limit, safeParams.before);

            // ── ToolsSandbox management & declarative host administration ──
            case "listToolsSandboxProfiles":
                return this.transport.mgmt.listToolsSandboxProfiles(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    { ...(safeParams.agentId !== undefined ? { agentId: safeParams.agentId } : {}) },
                );
            case "getToolsSandboxDefaults":
                return this.transport.mgmt.getToolsSandboxDefaults(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                );
            case "setToolsSandboxDefault":
                return this.transport.mgmt.setToolsSandboxDefault(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                );
            case "createToolsSandbox":
                return this.transport.mgmt.createToolsSandbox(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                );
            case "listToolsSandboxes":
                return this.transport.mgmt.listToolsSandboxes(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    { ...(safeParams.includeDeleted !== undefined ? { includeDeleted: safeParams.includeDeleted } : {}) },
                );
            case "getToolsSandbox":
                return this.transport.mgmt.getToolsSandbox(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams.sandboxId,
                );
            case "detachToolsSandboxSession":
                return this.transport.mgmt.detachToolsSandboxSession(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                );
            case "deleteToolsSandbox":
                return this.transport.mgmt.deleteToolsSandbox(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                );
            case "stopToolsSandboxCompute":
                return this.transport.mgmt.stopToolsSandboxCompute(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                );
            case "restartToolsSandbox":
                return this.transport.mgmt.restartToolsSandbox(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                );
            case "retireToolsSandbox":
                return this.transport.mgmt.retireToolsSandbox(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                );
            case "listAdminContributions":
                return this.transport.mgmt.listAdminContributions(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                );
            case "invokeAdminOperation": {
                // Pass AbortSignal out-of-band via callOptions so caller-supplied `_signal` in /api/rpc body is rejected as 400 INVALID_INPUT.
                const signal = callOptions?.signal instanceof AbortSignal ? callOptions.signal : undefined;
                return this.transport.mgmt.invokeAdminOperation(
                    this._toolsSandboxCaller(authContext, owner, isAdmin),
                    safeParams,
                    signal,
                );
            }
            case "createMotd":
                return this.transport.mgmt.createMotd({ principal: owner, isAdmin }, safeParams);
            case "getUserFeatureFlags":
                return this.transport.mgmt.getUserFeatureFlags({ principal: owner, isAdmin }, Number(safeParams.userId));
            case "setClusterFeatureFlag":
            case "resetClusterFeatureFlag":
            case "setMyFeatureFlag":
            case "unsetMyFeatureFlag":
                return this.transport.mgmt[method]({ principal: owner, isAdmin }, safeParams);
            case "setUserFeatureFlag":
            case "unsetUserFeatureFlag":
                return this.transport.mgmt[method]({ principal: owner, isAdmin }, Number(safeParams.userId), safeParams);
            case "listFeatureFlagChanges":
                return this.transport.mgmt.listFeatureFlagChanges({ principal: owner, isAdmin }, safeParams.limit);
            case "listFeatureFlagUsers":
                return this.transport.mgmt.listFeatureFlagUsers({ principal: owner, isAdmin }, safeParams.query);

            // ── Provider budgets (docs/proposals/providers-and-budgets.md) ──
            // One family, one handler. `owner` is the authenticated
            // principal and `isAdmin` the resolved role — both server-side,
            // never off the wire.
            case "listProviders":
            case "getProviderStatus":
            case "getProviderUsageGrid":
            case "getProviderUsageSummary":
            case "getProviderUsageAgents":
            case "createProvider":
            case "createMyProvider":
            case "updateMyProviderCredential":
            case "updateSharedProviderCredential":
            case "deleteProvider":
            case "deleteMyProvider":
            case "clearProviderRoutingDependencies":
            case "setProviderLimit":
            case "removeProviderLimit":
            case "setProviderAllowance":
            case "setProviderHold":
            case "getDefaults":
            case "getModelDefaults":
            case "setModelDefault":
            case "setProviderSystemUse":
            case "getLegacyProviderMigrationStatus":
            case "adoptLegacySystemGitHubCopilotKey":
            case "setSystemModelDefault":
            case "setSystemSessionModel":
            case "clearSystemSessionModel":
            case "setClusterDefault":
            case "setMyDefault":
            case "getProviderUsage":
            case "listPausedSessions":
                return this._callProvider(method, safeParams, { principal: owner, isAdmin, adminScope: this.authz.adminScope });

            case "sendMessage": {
                // Canvas actions are CREATOR-only — not shared writers, not
                // admins. The canvas mutates: two viewers can be looking at
                // different revisions of the same surface, so only the one
                // person whose view the agent is provably conversing with may
                // answer through it (everyone else has the chat box, which
                // quotes its own words). The prefix is the wire marker the
                // browser bridge stamps on validated actions; enforcement
                // must live HERE because the prefix is trivially forgeable by
                // any API caller. Enforced even during the ownership
                // dark-launch: a brand-new capability has no pre-model
                // behavior to preserve (same rule as session:share). Fails
                // closed when no access snapshot is resolvable.
                if (typeof safeParams.prompt === "string" && safeParams.prompt.startsWith("[canvas-action] ")) {
                    const snapshot = gate.snapshot ?? await this._getAccessSnapshot(safeParams.sessionId, owner);
                    // Anyone who may WRITE the session may ring the doorbell
                    // (interactive-canvas-apps Part E): they can send a chat
                    // message already, so an action is no new power. Read-only
                    // viewers and link bearers are refused — their requests
                    // land in the KV as `suggested` instead.
                    const mayRing = Boolean(snapshot) && (
                        snapshot.viewerIsOwner || this._resourceAdmin(isAdmin, snapshot)
                        || snapshot.viewerShareAccess === "write" || snapshot.visibility === "shared_write");
                    if (!mayRing) {
                        throw forbiddenError("Canvas actions are accepted only from people who can write this session. Use the chat box, or ask the owner.");
                    }
                }
                const sent = await this.transport.sendMessage(safeParams.sessionId, safeParams.prompt, {
                    ...(safeParams.options && typeof safeParams.options === "object" ? safeParams.options : {}),
                    // Server-stamped; a client-supplied options.sender is overwritten.
                    sender: this._buildSender(authContext, gate.snapshot, { isAdmin, origin: safeParams.options?.origin }),
                    identityAccess,
                });
                // The owner's message wakes a session waiting on their approval: it asks again with a fresh request.
                // Cleared only after the enqueue succeeded, so a failed send keeps the Retry bar.
                await this._clearIdentityWaitingOnWake(safeParams.sessionId, gate.snapshot, owner);
                return sent;
            }
            case "sendAnswer":
                return this.transport.sendAnswer(safeParams.sessionId, safeParams.answer, {
                    ...(safeParams.options?.expectedQuestion !== undefined ? { expectedQuestion: safeParams.options.expectedQuestion } : {}),
                    sender: this._buildSender(authContext, gate.snapshot, { isAdmin }),
                    identityAccess,
                });
            case "sendSessionEvent":
                // F-FU9-2: server-stamped as for sendMessage; a sender inside the event's data is dropped (client.ts sendEvent).
                return this.transport.sendSessionEvent(safeParams.sessionId, safeParams.eventName, safeParams.data, {
                    sender: this._buildSender(authContext, gate.snapshot, { isAdmin }),
                    identityAccess,
                });

            // ── Durable Signals & Webhooks ──────────────────────────────
            case "raiseSignal": {
                const viewer = this._webhookViewer(owner, resourceAdmin);
                return this.transport.raiseSignal(safeParams.sessionId, safeParams.name, {
                    ...(safeParams.data !== undefined ? { data: safeParams.data } : {}),
                    ...(safeParams.payloadRef !== undefined ? { payloadRef: safeParams.payloadRef } : {}),
                    ...(safeParams.signalId !== undefined ? { signalId: safeParams.signalId } : {}),
                    wake: safeParams.wake === true,
                    source: {
                        kind: "api",
                        actorId: `${viewer.principal.provider}:${viewer.principal.subject}`,
                        ...(viewer.principal.displayName ? { detail: viewer.principal.displayName } : {}),
                    },
                });
            }
            case "getSessionSignalState":
                return this.transport.getSessionSignalState(safeParams.sessionId);
            case "createSignalEndpoint":
                return this.transport.createSignalEndpoint(safeParams.sessionId, safeParams.signalName, {
                    label: safeParams.label,
                    hmacSecretRef: safeParams.hmacSecretRef,
                    wake: safeParams.wake,
                    expiresInSeconds: safeParams.expiresInSeconds,
                    maxUses: safeParams.maxUses,
                    rateLimitPerMin: safeParams.rateLimitPerMin,
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "listSignalEndpoints":
                return this.transport.listSignalEndpoints(safeParams.sessionId);
            case "revokeSignalEndpoint":
                return this.transport.revokeSignalEndpoint(safeParams.endpointId, {
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "createWebhookConnector":
                return this.transport.createWebhookConnector({
                    provider: safeParams.provider,
                    name: safeParams.name,
                    enabled: safeParams.enabled,
                    authConfig: safeParams.authConfig,
                    allowedEvents: safeParams.allowedEvents,
                    allowUserBindings: safeParams.allowUserBindings,
                    allowedRepositories: safeParams.allowedRepositories,
                    rateLimitPerMin: safeParams.rateLimitPerMin,
                }, { viewer: this._webhookViewer(owner, isAdmin) });
            case "listWebhookConnectors":
                return this.transport.listWebhookConnectors({ viewer: this._webhookViewer(owner, isAdmin) });
            case "updateWebhookConnector":
                return this.transport.updateWebhookConnector(safeParams.connectorId, {
                    name: safeParams.name,
                    enabled: safeParams.enabled,
                    authConfig: safeParams.authConfig,
                    allowedEvents: safeParams.allowedEvents,
                    allowUserBindings: safeParams.allowUserBindings,
                    allowedRepositories: safeParams.allowedRepositories,
                    rateLimitPerMin: safeParams.rateLimitPerMin,
                    expectedRevision: safeParams.expectedRevision,
                }, { viewer: this._webhookViewer(owner, isAdmin) });
            case "revokeWebhookConnector":
                return this.transport.revokeWebhookConnector(safeParams.connectorId, {
                    viewer: this._webhookViewer(owner, isAdmin),
                });
            case "createWebhookSessionTemplate":
                return this.transport.createWebhookSessionTemplate({
                    name: safeParams.name,
                    enabled: safeParams.enabled,
                    config: safeParams.config,
                }, { viewer: this._webhookViewer(owner, isAdmin) });
            case "listWebhookSessionTemplates":
                return this.transport.listWebhookSessionTemplates({ viewer: this._webhookViewer(owner, isAdmin) });
            case "updateWebhookSessionTemplate":
                return this.transport.updateWebhookSessionTemplate(safeParams.templateId, {
                    name: safeParams.name,
                    enabled: safeParams.enabled,
                    config: safeParams.config,
                    expectedRevision: safeParams.expectedRevision,
                }, { viewer: this._webhookViewer(owner, isAdmin) });
            case "revokeWebhookSessionTemplate":
                return this.transport.revokeWebhookSessionTemplate(safeParams.templateId, {
                    viewer: this._webhookViewer(owner, isAdmin),
                });
            case "createWebhookBinding":
                return this.transport.createWebhookBinding({
                    connectorId: safeParams.connectorId,
                    name: safeParams.name,
                    enabled: safeParams.enabled,
                    eventTypes: safeParams.eventTypes,
                    filters: safeParams.filters,
                    actionKind: safeParams.actionKind,
                    actionConfig: safeParams.actionConfig,
                    coalescing: safeParams.coalescing,
                    rateLimitPerMin: safeParams.rateLimitPerMin,
                }, { viewer: this._webhookViewer(owner, resourceAdmin) });
            case "listWebhookBindings":
                return this.transport.listWebhookBindings({
                    connectorId: safeParams.connectorId,
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "updateWebhookBinding":
                return this.transport.updateWebhookBinding(safeParams.bindingId, {
                    name: safeParams.name,
                    enabled: safeParams.enabled,
                    eventTypes: safeParams.eventTypes,
                    filters: safeParams.filters,
                    actionConfig: safeParams.actionConfig,
                    coalescing: safeParams.coalescing,
                    rateLimitPerMin: safeParams.rateLimitPerMin,
                    expectedRevision: safeParams.expectedRevision,
                }, { viewer: this._webhookViewer(owner, resourceAdmin) });
            case "revokeWebhookBinding":
                return this.transport.revokeWebhookBinding(safeParams.bindingId, {
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "testWebhookBinding":
                return this.transport.testWebhookBinding(safeParams.bindingId, safeParams.samplePayload, {
                    sampleHeaders: safeParams.sampleHeaders,
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "listWebhookReceipts":
                return this.transport.listWebhookReceipts(safeParams.query || {}, {
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "getWebhookReceipt":
                return this.transport.getWebhookReceipt(safeParams.receiptId, {
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "replayWebhookReceipt":
                return this.transport.replayWebhookReceipt(safeParams.receiptId, {
                    confirm: safeParams.confirm === true,
                    viewer: this._webhookViewer(owner, resourceAdmin),
                });
            case "getWebhookMetrics":
                return this.transport.getWebhookMetrics();
            case "getWebhookRetentionPolicy":
                return this.transport.getWebhookRetentionPolicy();
            case "updateWebhookRetentionPolicy":
                return this.transport.updateWebhookRetentionPolicy({
                    terminalReceiptDays: safeParams.terminalReceiptDays,
                    replayWindowDays: safeParams.replayWindowDays,
                    dedupeRetentionDays: safeParams.dedupeRetentionDays,
                    sweepBatchSize: safeParams.sweepBatchSize,
                    expectedRevision: safeParams.expectedRevision,
                }, { viewer: this._webhookViewer(owner, isAdmin) });

            // ── Session sharing (security model) ────────────────────────
            case "getSessionAccess": {
                const snapshot = gate.snapshot ?? await this._getAccessSnapshot(safeParams.sessionId, owner);
                if (!snapshot) {
                    throw notFoundError();
                }
                const relation = snapshot.viewerIsOwner ? "owner" : (this._resourceAdmin(isAdmin, snapshot) ? "admin" : (snapshot.viewerShareAccess ? "collaborator" : "none"));
                const canWrite = this._resourceAdmin(isAdmin, snapshot) || snapshot.viewerIsOwner || snapshot.visibility === "shared_write" || snapshot.viewerShareAccess === "write";
                const canManage = this._resourceAdmin(isAdmin, snapshot) || snapshot.viewerIsOwner;
                // The caller's private placement of this tree (placements
                // live on the root), never another viewer's.
                const rootView = snapshot.rootSessionId
                    ? await this.transport.mgmt.getSession(snapshot.rootSessionId, placementPrincipal(authContext)).catch(() => null)
                    : null;
                // Workflow agent states (design 03 human-input denial): a session in an agent state's subtree takes no
                // prompts, answers or steers from people, whatever their write access. Separate from canWrite, which
                // still governs everything else; the SDK refuses such input wherever it comes from.
                const workflowInput = typeof this.transport.getWorkflowInputPolicy === "function"
                    ? await this.transport.getWorkflowInputPolicy(safeParams.sessionId)
                    : null;
                return {
                    sessionId: safeParams.sessionId,
                    rootSessionId: snapshot.rootSessionId,
                    isSystem: snapshot.isSystem,
                    systemVisibility: snapshot.isSystem ? this.authz.systemVisibility : null,
                    visibility: snapshot.visibility,
                    owner: snapshot.owner,
                    relation,
                    canWrite: snapshot.isSystem ? isAdmin : canWrite,
                    canManage: snapshot.isSystem ? isAdmin : canManage,
                    ...(workflowInput && !workflowInput.canSendPrompt ? {
                        canSendPrompt: false, canAnswer: false, canSteer: false,
                        workflowInput: { reason: workflowInput.reason, workflowSessionId: workflowInput.workflowSessionId,
                            controllingSessionId: workflowInput.controllingSessionId },
                    } : {}),
                    viewerGroupId: rootView?.viewerGroupId ?? null,
                    enforced: this.authz.enforce,
                    // The identity's current sharing policy (the catalog's one decision); absent when it is unknown.
                    ...(snapshot.sharingDecision ? { sharing: snapshot.sharingDecision } : {}),
                };
            }
            case "setSessionVisibility": {
                const visibility = normalizeVisibility(safeParams.visibility, null);
                if (!visibility) {
                    throw Object.assign(new Error("visibility must be private | shared_read | shared_write"), { code: "INVALID_REQUEST" });
                }
                await this.transport.setSessionVisibility(safeParams.sessionId, visibility, this._auditActor(authContext));
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "setSessionVisibility",
                    sessionId: String(safeParams.sessionId),
                    decision: "share_change",
                    reason: `visibility=${visibility}`,
                });
                return { sessionId: safeParams.sessionId, visibility };
            }
            case "grantSessionShare": {
                const grantee = safeParams.user && typeof safeParams.user === "object" ? safeParams.user : {};
                const access = safeParams.access === "write" ? "write" : safeParams.access === "read" ? "read" : null;
                if (!grantee.provider || !grantee.subject || !access) {
                    throw Object.assign(new Error("grantSessionShare requires user { provider, subject } and access read|write"), { code: "INVALID_REQUEST" });
                }
                await this.transport.grantSessionShare(safeParams.sessionId, grantee, access, owner, this._auditActor(authContext));
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "grantSessionShare",
                    sessionId: String(safeParams.sessionId),
                    target: `${grantee.provider}/${grantee.subject}`,
                    decision: "share_change",
                    reason: `access=${access}`,
                });
                return { sessionId: safeParams.sessionId, granted: { ...grantee, access } };
            }
            case "revokeSessionShare": {
                const grantee = safeParams.user && typeof safeParams.user === "object" ? safeParams.user : {};
                if (!grantee.provider || !grantee.subject) {
                    throw Object.assign(new Error("revokeSessionShare requires user { provider, subject }"), { code: "INVALID_REQUEST" });
                }
                await this.transport.revokeSessionShare(safeParams.sessionId, grantee);
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "revokeSessionShare",
                    sessionId: String(safeParams.sessionId),
                    target: `${grantee.provider}/${grantee.subject}`,
                    decision: "share_change",
                    reason: "revoked",
                });
                return { sessionId: safeParams.sessionId, revoked: grantee };
            }
            case "listSessionShares":
                return this.transport.listSessionShares(safeParams.sessionId);
            case "listKnownUsers":
                return typeof this.transport.listKnownUsers === "function"
                    ? this.transport.listKnownUsers({ limit: safeParams.limit })
                    : [];
            case "listAuthzAudit":
                return this._withoutPrivateAuditSessions(await this.transport.listAuthzAudit({
                    limit: safeParams.limit,
                    sessionId: safeParams.sessionId ?? null,
                }), owner);
            case "getSessionStatus":
                return this.transport.getSessionStatus(safeParams.sessionId);
            case "waitForStatusChange": {
                // Long-poll: the server holds the request open, capped well
                // below typical ingress idle timeouts. On timeout the
                // underlying wait throws; translate that into "no change"
                // by returning the current status, so the client sees a
                // clean unchanged snapshot and loops (instead of a 500).
                const sessionId = safeParams.sessionId;
                const afterVersion = Number(safeParams.afterVersion) || 0;
                const timeoutMs = clampInteger(safeParams.timeoutMs, 25_000, 1_000, 300_000);
                try {
                    return await this.transport.waitForStatusChange(sessionId, afterVersion, timeoutMs);
                } catch (error) {
                    if (/Timed out waiting/i.test(String(error?.message || ""))) {
                        return this.transport.getSessionStatus(sessionId);
                    }
                    throw error;
                }
            }
            case "getLatestResponse":
                return this.transport.getLatestResponse(safeParams.sessionId);
            case "cancelPendingMessage":
                return this.transport.cancelPendingMessage(safeParams.sessionId, safeParams.clientMessageIds, { identityAccess });
            case "submitIdentityToken":
            case "denyIdentityToken":
            case "revokeIdentityToken":
                return this._identityTokenCall(method, safeParams, owner, authContext);
            case "listIdentityTokens":
            case "listIdentityTokenRequests":
            case "revokeAllIdentityTokens":
            case "getIdentityTokenRevokeStatus":
                return this._identityTokenOwnerCall(method, owner, authContext);
            case "listIdentityToolCalls":
                return this._identityToolCallsCall(safeParams, owner);
            case "renameSession":
                // The caller's own view of the agent catalog: another user's
                // private package must never shape this session's title.
                return this.transport.renameSession(safeParams.sessionId, safeParams.title, { viewer: owner, isAdmin: resourceAdmin, identityAccess });
            case "cancelSession":
                return this.transport.cancelSession(safeParams.sessionId, { identityAccess });
            case "cancelSessionGroup":
                return this.transport.cancelSessionGroup(safeParams.groupId, safeParams.reason);
            case "completeSession":
                return this.transport.completeSession(safeParams.sessionId, safeParams.reason, { identityAccess });
            case "completeSessionGroup":
                return this.transport.completeSessionGroup(safeParams.groupId, safeParams.options || {});
            case "deleteSession":
                return this.transport.deleteSession(safeParams.sessionId, { identityAccess });
            case "restartSystemSession":
                return this.transport.restartSystemSession(safeParams.agentIdOrSessionId, safeParams.options || {});
            case "setSessionModel":
                return this.transport.setSessionModel(safeParams.sessionId, { ...(safeParams.options || {}), identityAccess });
            case "stopSessionTurn":
            case "steerSessionTurn":
                // Server-stamped caller (P18): the sender and the viewer that
                // resolves sessions.steering come from the authenticated
                // context; a client-supplied options.caller is overwritten.
                return this.transport[method](safeParams.sessionId, {
                    ...(safeParams.options && typeof safeParams.options === "object" ? safeParams.options : {}),
                    caller: {
                        sender: this._buildSender(authContext, gate.snapshot, { isAdmin, origin: safeParams.options?.origin }),
                        viewer: { principal: owner, isAdmin },
                    },
                    identityAccess,
                });
            case "deleteSessionGroup":
                return this.transport.deleteSessionGroup(safeParams.groupId);
            case "listModels":
                return this.transport.listModels({ principal: owner, isAdmin });
            case "listRuntimeDecisionModels":
                return this.transport.listRuntimeDecisionModels({ principal: owner, isAdmin });
            case "listArtifacts": {
                // A caller who may not read an owner-only file (SF-3) is not shown its name either.
                const listed = await this.transport.listArtifacts(safeParams.sessionId);
                if (this._ownerOnlyArtifactsReadable(gate?.snapshot ?? null, isAdmin)) return listed;
                const visible = entry => !isOwnerOnlyArtifact(typeof entry === "string" ? entry : entry?.filename);
                if (Array.isArray(listed)) return listed.filter(visible);
                if (listed && Array.isArray(listed.artifacts)) return { ...listed, artifacts: listed.artifacts.filter(visible) };
                return listed;
            }
            case "getArtifactMetadata":
                return this.transport.getArtifactMetadata(safeParams.sessionId, safeParams.filename);
            case "deleteArtifact":
                return this.transport.deleteArtifact(safeParams.sessionId, safeParams.filename);
            case "downloadArtifact":
                return this.transport.downloadArtifact(safeParams.sessionId, safeParams.filename);
            case "uploadArtifact":
                return this.transport.uploadArtifactContent(
                    safeParams.sessionId,
                    safeParams.filename,
                    safeParams.content,
                    safeParams.contentType,
                    safeParams.contentEncoding,
                    safeParams.ifAbsent === true,
                );
            case "copyArtifact":
                // Four arguments unless a digest is asked for, so a transport without the option sees the call as before.
                return safeParams.expectedSha256 !== undefined
                    ? this.transport.copyArtifact(
                        safeParams.fromSessionId,
                        safeParams.fromFilename,
                        safeParams.toSessionId,
                        safeParams.toFilename,
                        { expectedSha256: safeParams.expectedSha256 },
                    )
                    : this.transport.copyArtifact(
                        safeParams.fromSessionId,
                        safeParams.fromFilename,
                        safeParams.toSessionId,
                        safeParams.toFilename,
                    );
            case "setArtifactPinned":
                return this.transport.setArtifactPinned(safeParams.sessionId, safeParams.filename, safeParams.pinned);
            case "readArtifactBase64":
                return this.transport.readArtifactBase64(safeParams.sessionId, safeParams.filename, safeParams.maxBytes);
            case "exportExecutionHistory":
                return this.transport.exportExecutionHistory(safeParams.sessionId);
            case "getModelsByProvider":
                return this.transport.getModelsByProvider();
            case "getDefaultModel":
                return this.transport.getDefaultModel();
            case "getSessionEvents":
                return eventsForViewer(await this.transport.getSessionEvents(safeParams.sessionId, safeParams.afterSeq, safeParams.limit, safeParams.eventTypes), gate.snapshot);
            case "getSessionEventsBefore":
                return eventsForViewer(await this.transport.getSessionEventsBefore(safeParams.sessionId, safeParams.beforeSeq, safeParams.limit, safeParams.eventTypes), gate.snapshot);
            case "getCanvasLive":
                return this.transport.getCanvasLive(safeParams.sessionId);
            case "getLive":
                return this.transport.getLive(safeParams.sessionId, safeParams.topics);
            case "readCanvasKv": {
                const slot = this._canvasKvSlot(safeParams.slot);
                return this.transport.readCanvasKv(safeParams.sessionId, slot, this._canvasKvPrincipal(authContext, owner, this._resourceAdmin(isAdmin, gate.snapshot)), {
                    prefix: safeParams.prefix ?? null,
                    limit: safeParams.limit ?? null,
                    after: safeParams.after ?? null,
                    key: safeParams.key ?? null,
                });
            }
            case "writeCanvasKv": {
                const slot = this._canvasKvSlot(safeParams.slot);
                const ops = Array.isArray(safeParams.ops) ? safeParams.ops : [];
                if (ops.length === 0 || ops.length > 50) {
                    throw Object.assign(new Error("writeCanvasKv requires ops: [{op, key, value?, ifMatch?}] (1-50)"), { code: "INVALID_REQUEST" });
                }
                const who = `${owner?.provider ?? ""}/${owner?.subject ?? ""}`;
                // Rate limits live at the door (Part I): 10 WRITES/s per
                // viewer across the session, 50/s per canvas. Counted per op,
                // not per request, or one 50-op request would be free.
                if (!this._canvasKvRateOk(`${safeParams.sessionId}:${who}`, 10, ops.length) || !this._canvasKvRateOk(`${safeParams.sessionId}:${slot}`, 50, ops.length)) {
                    throw Object.assign(new Error("canvas KV write rate exceeded (10 writes/s per viewer, 50/s per canvas)"), { code: "RATE_LIMITED", status: 429 });
                }
                return this.transport.writeCanvasKv(safeParams.sessionId, slot, this._canvasKvPrincipal(authContext, owner, this._resourceAdmin(isAdmin, gate.snapshot)), ops);
            }
            case "setCanvasKvAccess": {
                const slot = this._canvasKvSlot(safeParams.slot);
                const access = String(safeParams.access ?? "");
                if (!["owner", "readers", "link"].includes(access)) {
                    throw Object.assign(new Error("setCanvasKvAccess requires access: owner | readers | link"), { code: "INVALID_REQUEST" });
                }
                await this.transport.setCanvasKvAccess(safeParams.sessionId, slot, access);
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "setCanvasKvAccess",
                    sessionId: String(safeParams.sessionId),
                    decision: "share_change",
                    reason: `slot=${slot} kv-access=${access}`,
                });
                return { sessionId: safeParams.sessionId, slot, access };
            }
            case "getCanvasShareLink":
                return this.transport.getCanvasShareLink(safeParams.sessionId, safeParams.slot);
            case "resetCanvasShareLink": {
                const slot = coerceShareSlot(safeParams.slot);
                const minted = await this.transport.resetCanvasShareLink(safeParams.sessionId, slot, principalLabel(authContext));
                // A public link is a share change (interactive-canvas-apps H.3).
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "resetCanvasShareLink",
                    sessionId: String(safeParams.sessionId),
                    decision: "share_change",
                    reason: `slot=${slot} public view link minted or rotated`,
                });
                return minted;
            }
            case "removeCanvasShareLink": {
                const slot = coerceShareSlot(safeParams.slot);
                const removed = await this.transport.removeCanvasShareLink(safeParams.sessionId, slot);
                this._recordAudit({
                    actor: this._auditActor(authContext),
                    action: "removeCanvasShareLink",
                    sessionId: String(safeParams.sessionId),
                    decision: "share_change",
                    reason: `slot=${slot} public view link removed`,
                });
                return removed;
            }
            case "getTopEventEmitters":
                return this.transport.getTopEventEmitters(normalizeTopEventEmitterOptions(safeParams));
            case "getLogConfig":
                return this.transport.getLogConfig();
            case "getWorkerCount":
                return this.transport.getWorkerCount();
            default:
                throw new Error(`Unsupported portal RPC method: ${method}`);
        }
        };
        if (safeParams.sessionId && gate.snapshot?.toolsSandboxKind !== undefined && this.transport.mgmt?._runWithPortalAccessHint) {
            return this.transport.mgmt._runWithPortalAccessHint(String(safeParams.sessionId), gate.snapshot, dispatch);
        }
        return dispatch();
    }

    /**
     * The provider-budget operations
     * (docs/proposals/providers-and-budgets-surface.md).
     *
     * Nothing here asks whether the viewer may do the thing. The
     * `cms_provider_*` procedures decide that — an admin and a plain user
     * call the same operation and the database gives them different answers
     * — so this method only reshapes the wire params and turns the refusal
     * code into an HTTP status.
     *
     * The management client is reached directly rather than through a
     * transport wrapper, like the other viewer-carrying calls above
     * (listSessionsPage, getSession, placeSessionsInGroup): a wrapper would
     * stamp the transport's own current user over the request's viewer.
     */
    async _callProvider(method, params, viewer) {
        const mgmt = this.transport.mgmt;
        try {
            switch (method) {
                case "listProviders":
                    return await mgmt.listProviders(viewer);
                case "getProviderStatus":
                    return await mgmt.getProviderStatus(viewer, providerNames(params.names));
                // The table's one read. The viewer is stamped here, from the
                // authenticated request — the wire carries no user id, so no
                // caller can ask for somebody else's "your usage" column.
                case "getProviderUsageGrid":
                    return await mgmt.getProviderUsageGrid(viewer);
                case "createProvider":
                    return await mgmt.createProvider(viewer, {
                        name: params.name,
                        type: params.type,
                        credentials: params.credentials,
                        baseUrl: params.baseUrl,
                    });
                case "createMyProvider":
                    return await mgmt.createMyProvider(viewer, {
                        name: params.name,
                        type: params.type,
                        credentials: params.credentials,
                        baseUrl: params.baseUrl,
                    });
                case "updateMyProviderCredential":
                    return await mgmt.updateMyProviderCredential(viewer, {
                        name: params.name,
                        credentials: params.credentials,
                    });
                case "updateSharedProviderCredential":
                    return await mgmt.updateSharedProviderCredential(viewer, {
                        name: params.name,
                        credentials: params.credentials,
                    });
                case "deleteProvider":
                    return await mgmt.deleteProvider(viewer, params.name);
                case "deleteMyProvider":
                    return await mgmt.deleteMyProvider(viewer, params.name);
                case "clearProviderRoutingDependencies":
                    return await mgmt.clearProviderRoutingDependencies(viewer, params.name);
                case "setProviderLimit":
                    return await mgmt.setProviderLimit(viewer, {
                        provider: params.name,
                        period: params.period,
                        model: params.model ?? null,
                        tokens: params.tokens,
                    });
                case "removeProviderLimit":
                    return await mgmt.removeProviderLimit(viewer, {
                        provider: params.name,
                        period: params.period,
                        model: params.model ?? null,
                    });
                case "setProviderAllowance":
                    return await mgmt.setProviderAllowance(viewer, { provider: params.name, pct: params.pct });
                case "setProviderHold":
                    return await mgmt.setProviderHold(viewer, {
                        provider: params.name,
                        untilUtc: params.untilUtc ?? null,
                        release: params.release === true,
                    });
                case "getDefaults":
                    return await mgmt.getDefaults(viewer);
                case "getModelDefaults":
                    return await mgmt.getModelDefaults(viewer);
                case "setModelDefault":
                    return await mgmt.setModelDefault(viewer, {
                        scope: params.scope,
                        provider: params.provider ?? null,
                        model: params.model ?? null,
                        reasoningEffort: params.reasoningEffort ?? null,
                        contextTier: params.contextTier ?? null,
                    });
                case "setProviderSystemUse":
                    return await mgmt.setProviderSystemUse(viewer, {
                        provider: params.name,
                        enabled: params.enabled === true,
                    });
                case "getLegacyProviderMigrationStatus":
                    return await mgmt.getLegacyProviderMigrationStatus(viewer);
                case "adoptLegacySystemGitHubCopilotKey":
                    return await mgmt.adoptLegacySystemGitHubCopilotKey(viewer, {
                        name: params.name,
                    });
                case "setSystemModelDefault":
                    return await mgmt.setSystemModelDefault(viewer, {
                        provider: params.provider ?? null,
                        model: params.model ?? null,
                        reasoningEffort: params.reasoningEffort ?? null,
                        contextTier: params.contextTier ?? null,
                        restartExisting: params.restartExisting || false,
                    });
                case "setSystemSessionModel":
                    return await mgmt.setSystemSessionModel(viewer, {
                        agentId: params.agentId,
                        provider: params.provider,
                        model: params.model,
                        reasoningEffort: params.reasoningEffort ?? null,
                        contextTier: params.contextTier ?? null,
                    });
                case "clearSystemSessionModel":
                    return await mgmt.clearSystemSessionModel(viewer, params.agentId);
                case "setClusterDefault":
                    return await mgmt.setClusterDefault(viewer, {
                        provider: params.provider ?? null,
                        model: params.model ?? null,
                        reasoning: params.reasoning ?? null,
                        context: params.context ?? null,
                    });
                case "setMyDefault":
                    return await mgmt.setMyDefault(viewer, {
                        provider: params.provider ?? null,
                        model: params.model ?? null,
                        reasoning: params.reasoning ?? null,
                        context: params.context ?? null,
                    });
                case "getProviderUsageSummary":
                    return await mgmt.getProviderUsageSummary(viewer, {
                        days: params.days,
                        // One comma-separated query value on the wire; names
                        // never contain commas.
                        providers: typeof params.providers === "string"
                            ? params.providers.split(",").map((p) => p.trim()).filter(Boolean)
                            : (Array.isArray(params.providers) ? params.providers : []),
                    });
                case "getProviderUsageAgents":
                    return await mgmt.getProviderUsageAgents(viewer, {
                        days: params.days,
                        providers: typeof params.providers === "string"
                            ? params.providers.split(",").map((p) => p.trim()).filter(Boolean)
                            : (Array.isArray(params.providers) ? params.providers : []),
                    });
                case "getProviderUsage":
                    return await mgmt.getProviderUsage(viewer, {
                        days: params.days,
                        // Resolved from the authenticated caller, not from the
                        // wire: a boolean cannot name somebody else.
                        mine: params.mine === true || params.mine === "true",
                        ownerUserId: params.ownerUserId ?? null,
                        provider: params.provider ?? null,
                        model: params.model ?? null,
                        sessionId: params.sessionId ?? null,
                        chargeClass: params.chargeClass ?? null,
                        dimension: params.dimension ?? null,
                        limit: params.limit,
                    });
                case "listPausedSessions":
                    return await mgmt.listPausedSessions(viewer);
                default:
                    throw new Error(`Unsupported portal RPC method: ${method}`);
            }
        } catch (error) {
            const status = PROVIDER_ERROR_STATUS[error?.code];
            if (status) error.status = status;
            throw error;
        }
    }

    /**
     * Server-stamped message sender: identity from the validated auth
     * context, relation from the access snapshot. Never trusts
     * client-supplied identity fields; `origin` is client-declared display
     * metadata only.
     */
    _buildSender(authContext, snapshot, { isAdmin = false, origin } = {}) {
        const principal = normalizeSessionOwner(authContext);
        if (!principal) return undefined;
        const allowedOrigins = new Set(["portal", "mcp", "api"]);
        return {
            kind: "user",
            provider: principal.provider,
            subject: principal.subject,
            display: principal.displayName || principal.email || principal.subject,
            relation: relationFor(snapshot, { isAdmin, adminScope: this.authz.adminScope }),
            origin: allowedOrigins.has(origin) ? origin : "api",
        };
    }

    async downloadArtifact(sessionId, filename, authContext = null) {
        await this.start();
        await this._gateBespokeRead("downloadArtifact", sessionId, authContext, filename);
        return this.transport.downloadArtifact(sessionId, filename);
    }

    async getArtifactMetadata(sessionId, filename, authContext = null) {
        await this.start();
        await this._gateBespokeRead("getArtifactMetadata", sessionId, authContext, filename);
        if (typeof this.transport.getArtifactMetadata !== "function") return null;
        return this.transport.getArtifactMetadata(sessionId, filename);
    }

    async downloadArtifactBinary(sessionId, filename, authContext = null) {
        await this.start();
        await this._gateBespokeRead("downloadArtifact", sessionId, authContext, filename);
        if (typeof this.transport.downloadArtifactBinary === "function") {
            return this.transport.downloadArtifactBinary(sessionId, filename);
        }
        const content = await this.transport.downloadArtifact(sessionId, filename);
        return {
            filename,
            contentType: "text/plain",
            isBinary: false,
            sizeBytes: Buffer.byteLength(content, "utf8"),
            uploadedAt: new Date().toISOString(),
            source: "agent",
            body: Buffer.from(content, "utf8"),
        };
    }

    async downloadAgentPackageBinary(name, semver, authContext = null, selector = null) {
        await this.start();
        const owner = normalizeSessionOwner(authContext);
        const role = authContext?.authorization?.role;
        const isAdmin = role === "admin" || role === "anonymous";
        return this.transport.downloadAgentPackage(name, semver ?? null, owner, this._resourceAdmin(isAdmin), selector);
    }

    /**
     * session:read gate for the bespoke (non-dispatched) artifact routes; session:manage, enforced, for an owner-only
     * file (`filename`, isOwnerOnlyArtifact; SF-3).
     */
    async _gateBespokeRead(action, sessionId, authContext, filename = null) {
        const role = authContext?.authorization?.role;
        const isAdmin = role === "admin" || role === "anonymous";
        const owner = normalizeSessionOwner(authContext);
        const ownerOnly = isOwnerOnlyArtifact(filename);
        return this._gateSession(action, ownerOnly ? "session:manage" : "session:read", sessionId, authContext, { owner, isAdmin, enforce: ownerOnly });
    }

    /**
     * WebSocket subscription gate (api/ws.js). Throws 403/404 when the
     * caller cannot read the session; audited like every other decision.
     * Answers what the socket applies to the subscription: `ownerBound`, whose
     * access is checked again whatever the ownership switch says, and
     * `showEvent`, the event as this viewer may see it.
     */
    async authorizeSessionSubscribe(sessionId, authContext) {
        await this.start();
        const { snapshot } = await this._gateBespokeRead("subscribeSession", sessionId, authContext) ?? {};
        return { ownerBound: snapshot?.identityMode === "user", showEvent: (event) => eventForViewer(event, snapshot) };
    }

    /** Log tail is fleet-wide observability: admin (or dark-launch). */
    async authorizeLogSubscribe(authContext) {
        const role = authContext?.authorization?.role;
        const isAdmin = role === "admin" || role === "anonymous";
        if (this._resourceAdmin(isAdmin)) return;
        this._recordAudit({
            actor: this._auditActor(authContext),
            action: "subscribeLogs",
            decision: this.authz.enforce ? "deny" : "would_deny",
            reason: "log tail requires the admin role",
        });
        if (this.authz.enforce) {
            throw forbiddenError("The live log tail requires the admin role.");
        }
    }

    subscribeSession(sessionId, handler) {
        return this.transport.subscribeSession(sessionId, handler);
    }

    async getLive(sessionId, topics) {
        await this.start();
        if (typeof this.transport.getLive !== "function") return [];
        return this.transport.getLive(sessionId, topics);
    }

    /**
     * The canvas share-token doors. The raw token is hashed HERE (sha256);
     * only the hash ever reaches the catalog. Returns the canvas the token
     * views, or null — and null is the only error shape, so the doors leak
     * nothing about why a token failed.
     */
    async resolveCanvasShareToken(rawToken) {
        const token = String(rawToken || "").trim();
        if (!token || token.length > 512) return null;
        if (typeof this.transport.resolveCanvasShareTokenHash !== "function") return null;
        if (!this._identityTransportCompatible()) return null;
        const { createHash } = await import("node:crypto");
        const hash = createHash("sha256").update(token, "utf8").digest("hex");
        try {
            const scope = await this.transport.resolveCanvasShareTokenHash(hash);
            // A scope that names no session cannot be checked for identity: a dead link.
            if (!scope?.sessionId) return null;
            // Identity sessions have no public links; a failed lookup is a dead link (fail closed). The tree identity's
            // current sharing policy decides at each read: a private or unresolved named identity's link is dead.
            const identities = await this._sessionIdentities([String(scope.sessionId)]);
            const identity = identities?.get(String(scope.sessionId));
            if (identity?.mode === "user") return null;
            if (identity && identitySharingFor(identity.identity ?? null, null, identity.binding ?? null) === "private") return null;
            return scope;
        } catch {
            return null;
        }
    }

    /** Share door: the canvas document bytes for a validated token. */
    async getCanvasShareDoc(rawToken) {
        const scope = await this.resolveCanvasShareToken(rawToken);
        if (!scope) return null;
        const filename = scope.slot === 1 ? "canvas.html" : `canvas${scope.slot}.html`;
        try {
            // Transport-level fetch, deliberately: the token IS the
            // authorization here; the runtime's auth-gated wrapper is for
            // signed-in principals.
            const artifact = await this.transport.downloadArtifactBinary(scope.sessionId, filename);
            const body = artifact?.body;
            if (!body) return null;
            const html = Buffer.isBuffer(body) ? body.toString("utf8") : String(body);
            return { ...scope, html };
        } catch {
            return null;
        }
    }

    /** The KV chokepoint's user principal for a signed-in caller. */
    _canvasKvPrincipal(authContext, owner, isAdmin) {
        // `label` is what other people SEE on a row: the display name, then
        // the email, then the bare subject. (principalLabel prefers email —
        // it was written for share-link provenance, not for attribution.)
        const p = authContext?.principal ?? owner ?? {};
        const label = String(p?.displayName || owner?.displayName || p?.email || owner?.email || p?.subject || "").trim();
        return {
            kind: "user",
            provider: String(owner?.provider ?? ""),
            subject: String(owner?.subject ?? ""),
            isAdmin: Boolean(isAdmin),
            label: label || null,
        };
    }

    /** A canvas slot from a request param: an integer 1-10 (missing is 1), else INVALID_REQUEST. */
    _canvasKvSlot(raw) {
        const value = raw && typeof raw === "object" && raw.slot !== undefined ? raw.slot : raw;
        const slot = normalizeCanvasSlot(value);
        if (slot === null) {
            throw Object.assign(new Error(CANVAS_SLOT_ERROR), { code: "INVALID_REQUEST" });
        }
        return slot;
    }

    /** Sliding one-second window per key; true when `count` more writes fit. */
    _canvasKvRateOk(key, perSecond, count = 1) {
        if (!this._canvasKvRate) this._canvasKvRate = new Map();
        const now = Date.now();
        const stamps = (this._canvasKvRate.get(key) || []).filter((t) => now - t < 1000);
        if (stamps.length + count > perSecond) {
            this._canvasKvRate.set(key, stamps);
            return false;
        }
        for (let i = 0; i < count; i++) stamps.push(now);
        this._canvasKvRate.set(key, stamps);
        // Bound the map: forget idle keys on every 500th check.
        if (this._canvasKvRate.size > 2000) {
            for (const [k, v] of this._canvasKvRate) {
                if (v.length === 0 || now - v[v.length - 1] > 5000) this._canvasKvRate.delete(k);
            }
        }
        return true;
    }

    /**
     * Share door: the KV store for a validated token — READ ONLY. Session
     * and slot come from the token row; the bearer never names them.
     */
    async getCanvasShareKv(rawToken, query = {}) {
        const scope = await this.resolveCanvasShareToken(rawToken);
        if (!scope) return null;
        if (typeof this.transport.readCanvasKvForLink !== "function") return null;
        try {
            const read = await this.transport.readCanvasKvForLink(scope.sessionId, scope.slot, query);
            return { slot: scope.slot, ...read };
        } catch {
            return null;
        }
    }

    /** Share door: the live last-value state for a validated token. */
    async getCanvasShareLive(rawToken) {
        const scope = await this.resolveCanvasShareToken(rawToken);
        if (!scope) return null;
        try {
            const rows = await this.transport.getCanvasLive(scope.sessionId);
            const hit = (rows || []).find((r) => Number(r.slot) === scope.slot) || null;
            return { slot: scope.slot, live: hit };
        } catch {
            return { slot: scope.slot, live: null };
        }
    }

    getAdminContributionRegistry() {
        return this.transport?.getAdminContributionRegistry?.()
            ?? this.transport?.mgmt?.getAdminContributionRegistry?.()
            ?? null;
    }

    _sessionViewForViewer(view, owner, isAdmin) {
        if (!view?.toolsSandbox) return view;
        const viewer = { provider: owner?.provider, subject: owner?.subject, isAdmin, adminScope: this.authz.adminScope };
        return { ...view, toolsSandbox: sessionToolsSandboxForViewer(view.toolsSandbox, view.owner, viewer) };
    }

    _toolsSandboxCaller(authContext, owner, isAdmin) {
        const principal = owner || normalizeSessionOwner(authContext);
        const role = authContext?.authorization?.role;
        const roles = Array.isArray(authContext?.authorization?.matchedGroups)
            ? [...authContext.authorization.matchedGroups]
            : [];
        if (role && !roles.includes(role)) roles.unshift(role);
        return {
            provider: principal?.provider ?? "",
            subject: principal?.subject ?? "",
            ...(principal?.email ? { email: principal.email } : {}),
            displayName: principal?.displayName ?? null,
            isAdmin: Boolean(isAdmin),
            adminScope: this.authz.adminScope ?? "unrestricted",
            roles,
        };
    }

    startLogTail(handler) {
        return this.transport.startLogTail(handler);
    }
}
