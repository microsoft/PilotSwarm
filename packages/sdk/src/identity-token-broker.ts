/**
 * Identity sessions: the worker-side user token broker.
 *
 * getToken(request) answers from the encrypted cache when it can. On a miss it
 * records an approval request and posts an "approval requested" event (never a
 * token) to the session, then waits up to two minutes for the portal's
 * single-use encrypted handoff. Deny and timeout fail clearly. Near expiry the
 * cached token is still served and one silent renewal is requested; once it has
 * expired with no tab to renew it, the call answers IDENTITY_SIGNIN_EXPIRED.
 *
 * Every stored value is sealed with the binding (purpose, tree, resource,
 * owner) in the AES-GCM associated data. There is no service or worker
 * credential path here: a user token comes from the user or not at all.
 *
 * A handoff is bound to one request (id, action, deadline, token
 * expiry, tree generation) both by key and in the associated data; the broker
 * waits on its own request id only, checks the deadline again after
 * decryption, and refuses a handoff or cache write from an older generation
 * (revoke, cancel or delete bumps it). Sign-in expiry pauses the session.
 *
 * The token is returned as an IdentitySecret (renders as "[REDACTED]"), and a
 * store or event-sink failure becomes a fixed message with no cause, so no
 * token text can ride out on an error.
 */
import crypto from "node:crypto";
import { IdentitySessionError } from "./identity-sessions.js";
import {
    IDENTITY_TOKEN_KEY_PROVIDER_MISSING,
    identityTokenConfigFromEnv,
    identityTokenHandoffBinding,
    openIdentityToken,
    sealIdentityToken,
    type IdentityTokenBinding,
    type IdentityTokenEnvelope,
    type IdentityTokenKeyProvider,
} from "./identity-token-crypto.js";
import { getIdentityTokenResource, type IdentityTokenResource, type IdentityTokenResources } from "./identity-token-resources.js";
import { identityAdoOrganization } from "./identity-token-profile.js";
import { identitySecret, type IdentitySecret } from "./identity-secret-redaction.js";
import { sanitizeIdentityTokenRequestedScope, type IdentityTokenRequestContext } from "./identity-token-store.js";
import { checkDelegatedTokenClaims, identityTokenClaimsOf } from "./identity-token-claims.js";

export const IDENTITY_TOKEN_APPROVAL_EVENT = "identity.token_approval_requested";
export const IDENTITY_TOKEN_APPROVAL_TIMEOUT = "IDENTITY_TOKEN_APPROVAL_TIMEOUT";
export const IDENTITY_TOKEN_APPROVAL_DENIED = "IDENTITY_TOKEN_APPROVAL_DENIED";
export const IDENTITY_SIGNIN_EXPIRED = "IDENTITY_SIGNIN_EXPIRED";
export const IDENTITY_TOKEN_NOT_IDENTITY_TREE = "IDENTITY_TOKEN_NOT_IDENTITY_TREE";
export const IDENTITY_TOKEN_STORE_UNAVAILABLE = "IDENTITY_TOKEN_STORE_UNAVAILABLE";
export const IDENTITY_TOKEN_REVOKED = "IDENTITY_TOKEN_REVOKED";
export const IDENTITY_TOKEN_WRITER_OUTDATED = "IDENTITY_TOKEN_WRITER_OUTDATED";
/** A non-interactive caller (a Workflow script step) needs a grant the owner has not given yet; the owner is never asked. */
export const IDENTITY_GRANT_REQUIRED = "IDENTITY_GRANT_REQUIRED";

/** The longest the broker waits for the owner to answer; also the handoff TTL ceiling. */
export const IDENTITY_TOKEN_APPROVAL_TIMEOUT_MS = 120_000;
/** The cache expires this long before the token does; a token closer to expiry than this is never served. */
export const IDENTITY_TOKEN_EXPIRY_SKEW_MS = 5 * 60_000;
/** Inside this window before cache expiry, a silent renewal is requested. */
export const IDENTITY_TOKEN_RENEW_WINDOW_MS = 10 * 60_000;

export interface IdentityTokenOwner { provider: string; subject: string }

export interface IdentityTokenHandoff {
    status: "approved" | "denied";
    envelope?: IdentityTokenEnvelope | null;
    tokenExpiresAt?: number | null;
    expiresAt: number;
    /** The tree generation the handoff was written under, and the tree's generation now. */
    generation?: number;
    currentGeneration?: number;
    /** The owner generation the handoff was written under, and the owner's generation now ("revoke all" bumps it). */
    ownerGeneration?: number;
    currentOwnerGeneration?: number;
}

export interface IdentityTokenStore {
    /** A live row under the current generations, with the generations it was read under (the lease). */
    getCache(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<{ envelope: IdentityTokenEnvelope; expiresAt: number; generation?: number; ownerGeneration?: number } | null>;
    /** Writes only while the tree and the owner are still at `generation` and `ownerGeneration`; false after a revoke. */
    putCache(row: { rootSessionId: string; resource: string; owner: IdentityTokenOwner; envelope: IdentityTokenEnvelope; expiresAt: number; generation?: number; ownerGeneration?: number }): Promise<boolean | void>;
    /** Stamp "last served"; called only after a live cached token was served. */
    markCacheServed?(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<void>;
    revokeCache?(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<boolean>;
    /**
     * Evict one refused cache row version: only while the row still holds `envelope` under `generation`. In the same
     * transaction the tree generation moves on, so every renewal, handoff or cache write taken under the old
     * generation is refused, even one that commits later. False when the row was already replaced or revoked.
     * Eviction and every token-row insert serialize on the tree generation row (migration 0114): a replacement that
     * commits first survives and the eviction answers false; a write that waits behind the eviction is refused.
     * The bump is tree-wide and happens only after a true match on the refused version. It fails closed: the tree's
     * other resources, pending approvals and outstanding leases end too and must be asked for again.
     */
    evictCache?(input: { rootSessionId: string; resource: string; owner: IdentityTokenOwner; generation: number; envelope: IdentityTokenEnvelope }): Promise<boolean>;
    createRequest(row: {
        requestId: string; sessionId: string; rootSessionId: string; resource: string; owner: IdentityTokenOwner;
        action: string; agent: string; kind: "approval" | "renewal"; expiresAt: number;
        /** What the request is for, for the owner's approval queue: plain strings and the bound scope, never a token, body or header. */
        context?: IdentityTokenRequestContext;
    }): Promise<{ generation: number; ownerGeneration?: number } | void>;
    /** Single use: the handoff of this request only, deleted by the read. */
    takeHandoff(requestId: string, nowMs: number): Promise<IdentityTokenHandoff | null>;
    /** The request, while it is still pending or answered; null once revoke, cancel or delete dropped it. */
    getRequest?(requestId: string): Promise<unknown | null>;
    /** The dispatch check: true only while the tree and owner generations equal the lease's. One indexed read. */
    isCurrent?(lease: { rootSessionId: string; owner: IdentityTokenOwner; generation: number; ownerGeneration: number }): Promise<boolean>;
    /** Flag the asking session "waiting on your approval" after its request expired unanswered. */
    markWaiting?(input: {
        sessionId: string; rootSessionId: string; resource: string; owner: IdentityTokenOwner;
        generation?: number; ownerGeneration?: number;
    }): Promise<boolean | void>;
}

export interface IdentityTokenRequest {
    sessionId: string;
    rootSessionId: string;
    owner: IdentityTokenOwner | null | undefined;
    resourceKey: string;
    action?: string;
    agent?: string;
    /** The tool call the token is for. Only its route template and names are kept, never the raw path. */
    call?: IdentityTokenCall;
    /**
     * false: never ask the owner, never start a renewal and never take a renewal handoff. Only a current cached token
     * the owner already approved is served; anything else is IDENTITY_GRANT_REQUIRED. Absent means interactive.
     */
    interactive?: boolean;
}

export interface IdentityTokenCall {
    toolName?: string;
    httpMethod?: string;
    /** Input only: reduced to a route template before anything is stored or posted. */
    httpPath?: string;
}

/** Fixed Azure DevOps API words a route template keeps after `_apis`. Every other segment becomes a placeholder. */
const ADO_ROUTE_WORDS = new Set([
    "_apis", "approvals", "artifacts", "attachments", "branches", "build", "builds", "changes", "classificationnodes",
    "comments", "commits", "connectiondata", "core", "definitions", "diffs", "distributedtask", "fields", "git", "graph",
    "identities", "items", "iterations", "labels", "logs", "me", "pipelines", "policy", "profile", "profiles", "projects",
    "pullrequests", "pushes", "queries", "refs", "release", "releases", "repositories", "revisions", "reviewers", "runs",
    "search", "stats", "statuses", "tags", "teams", "teamsettings", "test", "threads", "timeline", "updates", "users",
    "wiql", "wit", "work", "workitems", "workitemsbatch", "workitemtypes",
]);
const ROUTE_ID = /^(?:\d{1,20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * A request path as a route template: `/org/proj/_apis/wit/workitems/123?x` becomes
 * `/{organization}/{project}/_apis/wit/workitems/{id}`. Query and fragment are dropped, fixed API words are kept,
 * and every user value, the organization and project included, is a placeholder.
 */
export function identityTokenRouteTemplate(path: unknown): { route: string } {
    const raw = typeof path === "string" ? path.split(/[?#]/)[0] : "";
    const segments = raw.split("/").filter(Boolean).slice(0, 32);
    const apis = segments.findIndex((segment) => segment.toLowerCase() === "_apis");
    const prefixEnd = apis < 0 ? segments.length : apis;
    const prefix = ["{organization}", "{project}", "{team}"];
    const parts = segments.map((segment, index) => {
        if (index < prefixEnd) return prefix[index] ?? "{value}";
        if (ADO_ROUTE_WORDS.has(segment.toLowerCase())) return segment;
        return ROUTE_ID.test(segment) ? "{id}" : "{value}";
    });
    return { route: parts.length ? `/${parts.join("/")}` : "" };
}

const TARGET_LIMIT = 80;
const TARGET_TEXT = /^[A-Za-z0-9_.-]{1,80}$/;

/**
 * The fixed provider registry: the display name the pop-up shows, and the adapter that derives a short target
 * only from values the broker validates itself against its configuration. Free-form tool input is never a target;
 * a provider that cannot derive a validated target gives none.
 */
export const IDENTITY_TOKEN_PROVIDERS: Readonly<Record<string, {
    displayName: string;
    target: (call: IdentityTokenCall, env: Record<string, string | undefined>) => string | undefined;
    /** The masked route for the prompt, when the provider's paths are not Azure DevOps routes. */
    route?: (call: IdentityTokenCall) => string;
}>> = Object.freeze({
    ado: {
        displayName: "Azure DevOps",
        // The configured organization, and only when the call's path is under it. No project: it is not allowlisted.
        target: (call, env) => {
            let org = "";
            try { org = identityAdoOrganization(env); } catch { return undefined; }
            const first = typeof call.httpPath === "string" ? call.httpPath.split(/[?#]/)[0].split("/").filter(Boolean)[0] : undefined;
            return first === org && TARGET_TEXT.test(org) ? org.slice(0, TARGET_LIMIT) : undefined;
        },
    },
    kusto: {
        displayName: "Kusto",
        // No cluster or database allowlist exists yet, so no validated target.
        target: () => undefined,
        // Only the two fixed query routes are shown; any other path shows no route.
        route: (call) => {
            const path = typeof call.httpPath === "string" ? call.httpPath.split(/[?#]/)[0] : "";
            return path === "/v1/rest/query" || path === "/v2/rest/query" ? path : "";
        },
    },
});

/**
 * The generations a token was released under. The tool checks it with `assertCurrent` as the last step before it
 * sends the request, so a revoke that commits while the token is decrypted or cached still stops the call.
 */
export interface IdentityTokenLease {
    rootSessionId: string;
    owner: IdentityTokenOwner;
    generation: number;
    ownerGeneration: number;
}

export interface IdentityTokenBroker {
    getToken(request: IdentityTokenRequest): Promise<{ token: IdentitySecret; expiresAt: number; lease: IdentityTokenLease }>;
    /**
     * The dispatch boundary: one indexed read of the tree and owner revoke generations. Refuses (IDENTITY_TOKEN_REVOKED)
     * a missing lease or one a revoke has passed; a store error refuses too, without its cause.
     * Accepted best effort: a call is refused if its generation check sees the committed revoke. A call whose check
     * used an earlier snapshot may still be sent after the revoke commits. The window has no guaranteed duration.
     */
    assertCurrent(lease: IdentityTokenLease | null | undefined): Promise<void>;
}

export interface IdentityTokenBrokerOptions {
    store: IdentityTokenStore;
    keyProvider: IdentityTokenKeyProvider | null | undefined;
    resources: IdentityTokenResources;
    recordEvent: (sessionId: string, event: { eventType: string; data: Record<string, unknown> }) => Promise<void>;
    /** Pause the session's turn when sign-in has expired and no tab renewed it. */
    onSignInExpired?: (sessionId: string) => unknown;
    /** End the asking session's turn when its first sign-in request expired unanswered; it is now waiting on the owner. */
    onApprovalWaiting?: (sessionId: string) => unknown;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
    approvalTimeoutMs?: number;
    /** The settings the complete token configuration is checked against on every call (default: process.env). */
    env?: Record<string, string | undefined>;
}

interface PendingRequest {
    requestId: string;
    rootSessionId: string;
    resource: string;
    owner: IdentityTokenOwner;
    action: string;
    expiresAt: number;
    generation: number;
    ownerGeneration?: number;
    kind: "approval" | "renewal";
}

function clip(text: unknown, max: number): string {
    const value = typeof text === "string" ? text.trim() : "";
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * The pop-up context of a call, provider-generic: the tool name, the provider's display name from the fixed
 * registry, the provider's validated target, and the masked call (method word and route template). No query,
 * body, header, session title, prompt text or other tool argument.
 */
export function identityTokenCallContext(resourceKey: string, call: IdentityTokenCall | undefined, env: Record<string, string | undefined>): IdentityTokenRequestContext {
    const out: IdentityTokenRequestContext = {};
    const provider = Object.prototype.hasOwnProperty.call(IDENTITY_TOKEN_PROVIDERS, resourceKey) ? IDENTITY_TOKEN_PROVIDERS[resourceKey] : undefined;
    if (provider) out.provider = provider.displayName;
    if (!call || typeof call !== "object") return out;
    const toolName = typeof call.toolName === "string" ? call.toolName.trim() : "";
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(toolName)) out.toolName = toolName;
    const target = provider?.target(call, env);
    if (target) out.target = target;
    const method = typeof call.httpMethod === "string" ? call.httpMethod.trim().toUpperCase() : "";
    const route = (provider?.route ? provider.route(call) : identityTokenRouteTemplate(call.httpPath).route).slice(0, 400);
    const masked = [/^[A-Z]{1,10}$/.test(method) ? method : "", route].filter(Boolean).join(" ");
    if (masked) out.maskedCall = masked;
    return out;
}

export const IDENTITY_TOKEN_SCOPE_UNBOUND = "IDENTITY_TOKEN_SCOPE_UNBOUND";

/**
 * The one scope a request is bound to, owned by the server: the resource's configured scope, exactly as the store
 * keeps it. The stored request, the owner's queue, renewal and the browser acquisition all read this one value. A
 * scope the store would drop or rewrite is refused before anything is asked.
 */
export function identityTokenRequestScope(resource: { scope: string }): string {
    const scope = String(resource?.scope ?? "");
    if (!scope || sanitizeIdentityTokenRequestedScope(scope) !== scope) {
        throw new IdentitySessionError("This resource's sign-in scope cannot be bound to a request. Nothing was asked or sent.",
            IDENTITY_TOKEN_SCOPE_UNBOUND, 500);
    }
    return scope;
}

/** Run a store or event-sink call; anything but our own identity error becomes a fixed, cause-free error. */
async function guarded<T>(call: () => Promise<T>): Promise<T> {
    try {
        return await call();
    } catch (error: any) {
        if (error instanceof IdentitySessionError && /^IDENTITY_[A-Z_]+$/.test(String((error as any).code ?? ""))) throw error;
        throw new IdentitySessionError("The identity token store is unavailable.", IDENTITY_TOKEN_STORE_UNAVAILABLE, 503);
    }
}

function revoked(): IdentitySessionError {
    return new IdentitySessionError("Access to this resource was revoked for this session.", IDENTITY_TOKEN_REVOKED, 403);
}

export function createIdentityTokenBroker(options: IdentityTokenBrokerOptions): IdentityTokenBroker {
    const { resources } = options;
    const keyProvider = options.keyProvider;
    const env = options.env ?? process.env;
    const rawStore = options.store;
    const store: IdentityTokenStore = {
        getCache: (r, res, o) => guarded(() => rawStore.getCache(r, res, o)),
        putCache: (row) => guarded(() => rawStore.putCache(row)),
        revokeCache: (r, res, o) => guarded(async () => (typeof rawStore.revokeCache === "function" ? rawStore.revokeCache(r, res, o) : false)),
        ...(typeof rawStore.evictCache === "function"
            ? { evictCache: (input: Parameters<NonNullable<IdentityTokenStore["evictCache"]>>[0]) => guarded(() => rawStore.evictCache!(input)) }
            : {}),
        createRequest: (row) => guarded(() => rawStore.createRequest(row)),
        takeHandoff: (id, n) => guarded(() => rawStore.takeHandoff(id, n)),
        ...(typeof rawStore.getRequest === "function"
            ? { getRequest: (id: string) => guarded(() => rawStore.getRequest!(id)) }
            : {}),
        ...(typeof rawStore.markCacheServed === "function"
            ? { markCacheServed: (r: string, res: string, o: IdentityTokenOwner) => guarded(() => rawStore.markCacheServed!(r, res, o)) }
            : {}),
    };
    const recordEvent: IdentityTokenBrokerOptions["recordEvent"] = (sessionId, event) => guarded(() => options.recordEvent(sessionId, event));
    const now = options.now ?? (() => Date.now());
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const pollMs = Math.max(1, options.pollMs ?? 1_000);
    const approvalTimeoutMs = Math.min(
        IDENTITY_TOKEN_APPROVAL_TIMEOUT_MS,
        Math.max(1, options.approvalTimeoutMs ?? IDENTITY_TOKEN_APPROVAL_TIMEOUT_MS),
    );
    /** Renewal requests in flight, by (tree, resource, owner): no duplicate prompts; their handoff is taken by id. */
    const pendingRenewals = new Map<string, PendingRequest>();

    const cacheBinding = (root: string, resourceKey: string, owner: IdentityTokenOwner): IdentityTokenBinding => ({
        purpose: "cache", rootSessionId: root, resource: resourceKey, ownerProvider: owner.provider, ownerSubject: owner.subject,
    });

    const leaseOf = (rootSessionId: string, owner: IdentityTokenOwner, generation: unknown, ownerGeneration: unknown) =>
        ({ rootSessionId, owner: { provider: owner.provider, subject: owner.subject }, generation, ownerGeneration }) as IdentityTokenLease;

    function signInExpired(sessionId: string, displayName: string): IdentitySessionError {
        try { void Promise.resolve(options.onSignInExpired?.(sessionId)).catch(() => {}); } catch { /* the pause is best effort */ }
        return new IdentitySessionError(
            `Sign-in expired for ${displayName}. Open the session in the portal to sign in again.`,
            IDENTITY_SIGNIN_EXPIRED, 401);
    }

    /**
     * The unanswered request expired: flag the asking session "waiting on your approval" and end its turn. Nothing
     * waits on the expired request; a wake makes a fresh request. Both steps are best effort: the call fails closed anyway.
     */
    async function approvalWaiting(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, pending: PendingRequest) {
        try {
            if (typeof rawStore.markWaiting === "function") {
                // The expired request's generations: a revoke that raced the timeout leaves no stale flag.
                await rawStore.markWaiting({
                    sessionId: req.sessionId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
                    generation: pending.generation, ownerGeneration: pending.ownerGeneration,
                });
            }
        } catch { /* the flag is best effort */ }
        try { void Promise.resolve(options.onApprovalWaiting?.(req.sessionId)).catch(() => {}); } catch { /* the turn end is best effort */ }
    }

    async function acceptHandoff(pending: PendingRequest, handoff: IdentityTokenHandoff, late: () => IdentitySessionError,
        checkGrant: (token: string) => void) {
        if (handoff.status === "denied") {
            throw new IdentitySessionError("The owner denied access to this resource.", IDENTITY_TOKEN_APPROVAL_DENIED, 403);
        }
        if (handoff.status !== "approved" || !handoff.envelope || !Number.isSafeInteger(handoff.tokenExpiresAt)) {
            throw new IdentitySessionError("The user token handoff is incomplete.", IDENTITY_TOKEN_APPROVAL_DENIED, 403);
        }
        if (handoff.generation !== pending.generation
            || (handoff.currentGeneration !== undefined && handoff.currentGeneration !== pending.generation)) {
            throw revoked();
        }
        // The owner's revoke marker: a handoff from before it is never used, swept or not.
        if (pending.ownerGeneration !== undefined
            && ((handoff.ownerGeneration !== undefined && handoff.ownerGeneration !== pending.ownerGeneration)
                || (handoff.currentOwnerGeneration !== undefined && handoff.currentOwnerGeneration !== pending.ownerGeneration))) {
            throw revoked();
        }
        const tokenExpiresAt = handoff.tokenExpiresAt as number;
        const token = await openIdentityToken(keyProvider!, identityTokenHandoffBinding(pending, tokenExpiresAt), handoff.envelope);
        // An application token is never cached or returned.
        checkGrant(token);
        // The deadline and the token lifetime are checked again after decryption.
        if (now() >= pending.expiresAt) throw late();
        const cacheUntil = tokenExpiresAt - IDENTITY_TOKEN_EXPIRY_SKEW_MS;
        if (cacheUntil <= now()) throw late();
        const envelope = await sealIdentityToken(keyProvider!, cacheBinding(pending.rootSessionId, pending.resource, pending.owner), token);
        const written = await store.putCache({
            rootSessionId: pending.rootSessionId, resource: pending.resource, owner: pending.owner,
            envelope, expiresAt: cacheUntil, generation: pending.generation,
            ...(pending.ownerGeneration !== undefined ? { ownerGeneration: pending.ownerGeneration } : {}),
        });
        if (written === false) throw revoked();
        const ownerGeneration = pending.ownerGeneration ?? handoff.ownerGeneration ?? handoff.currentOwnerGeneration;
        return { token: identitySecret(token), expiresAt: tokenExpiresAt, lease: leaseOf(pending.rootSessionId, pending.owner, pending.generation, ownerGeneration) };
    }

    async function requestToken(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, resource: IdentityTokenResource, kind: "approval" | "renewal"): Promise<PendingRequest> {
        const requestId = crypto.randomUUID();
        const action = clip(req.action, 200) || "use this resource";
        const agent = clip(req.agent, 100) || "agent";
        const expiresAt = Math.trunc(now()) + approvalTimeoutMs;
        // One bound scope: what the prompt shows is what the sign-in acquires and what the portal checks.
        const scope = identityTokenRequestScope(resource);
        const callContext = identityTokenCallContext(req.resourceKey, req.call, env);
        const context: IdentityTokenRequestContext = { ...callContext, requestedScope: scope };
        const created = await store.createRequest({
            requestId, sessionId: req.sessionId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
            action, agent, kind, expiresAt, context,
        });
        const generation = Number.isSafeInteger((created as any)?.generation) ? (created as any).generation : 0;
        const ownerGeneration = Number.isSafeInteger((created as any)?.ownerGeneration) ? (created as any).ownerGeneration as number : undefined;
        const event = {
            eventType: IDENTITY_TOKEN_APPROVAL_EVENT,
            data: {
                requestId, resource: req.resourceKey, scope, action, agent, kind, expiresAt, askingSessionId: req.sessionId,
                rootSessionId: req.rootSessionId, ...callContext,
            },
        };
        await recordEvent(req.sessionId, event);
        // The owner watches the tree root; a sub-agent's request would otherwise never be shown there.
        if (req.rootSessionId !== req.sessionId) await recordEvent(req.rootSessionId, event);
        return { requestId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner, action, expiresAt, generation, ownerGeneration, kind };
    }

    async function waitForHandoff(pending: PendingRequest, late: () => IdentitySessionError, checkGrant: (token: string) => void) {
        for (;;) {
            const remaining = pending.expiresAt - now();
            if (remaining <= 0) throw late();
            await sleep(Math.min(pollMs, remaining));
            const handoff = await store.takeHandoff(pending.requestId, now());
            if (!handoff) {
                // A revoke marker, cancel or tree delete hides the request: stop waiting at once.
                if (store.getRequest && now() < pending.expiresAt
                    && !(await store.getRequest(pending.requestId))) throw revoked();
                continue;
            }
            return acceptHandoff(pending, handoff, late, checkGrant);
        }
    }

    return {
        async getToken(request) {
            const owner = request?.owner;
            if (!request?.rootSessionId || !request?.sessionId || !owner?.provider || !owner?.subject) {
                throw new IdentitySessionError("User tokens are only available inside an identity session.", IDENTITY_TOKEN_NOT_IDENTITY_TREE, 400);
            }
            const resource = getIdentityTokenResource(resources, request.resourceKey);
            // The complete token configuration is required on every call, before any handoff, cache or vault use.
            identityTokenConfigFromEnv(env);
            if (!keyProvider) {
                throw new IdentitySessionError("No identity token key provider is configured.", IDENTITY_TOKEN_KEY_PROVIDER_MISSING, 503);
            }
            // A resource whose scope cannot be bound is refused before any handoff, cache or vault use.
            identityTokenRequestScope(resource);
            const req = { ...request, owner: { provider: owner.provider, subject: owner.subject } };
            const renewalKey = JSON.stringify([req.rootSessionId, req.resourceKey, owner.provider, owner.subject]);
            const expired = () => signInExpired(req.sessionId, resource.displayName);
            // Every token returned, from a handoff or the cache, must pass the portal's delegated-claim check.
            const checkGrant = (token: string) => {
                checkDelegatedTokenClaims(identityTokenClaimsOf(token));
            };
            const interactive = request.interactive !== false;

            // A silent renewal this broker asked for may have been answered: take that request's handoff only.
            const renewal = interactive ? pendingRenewals.get(renewalKey) : undefined;
            if (renewal) {
                if (renewal.expiresAt <= now()) {
                    pendingRenewals.delete(renewalKey);
                } else {
                    const answered = await store.takeHandoff(renewal.requestId, now());
                    if (answered) {
                        pendingRenewals.delete(renewalKey);
                        if (answered.status === "approved") {
                            try {
                                return await acceptHandoff(renewal, answered, expired, checkGrant);
                            } catch (err) {
                                // A store that refuses this release's writes refuses its tokens too: no cache fallback.
                                if ((err as { code?: unknown })?.code === IDENTITY_TOKEN_WRITER_OUTDATED) throw err;
                                /* otherwise fall back to the cache */
                            }
                        }
                    }
                }
            }

            const cached = await store.getCache(req.rootSessionId, req.resourceKey, req.owner);
            if (cached && cached.expiresAt > now()) {
                const token = await openIdentityToken(keyProvider, cacheBinding(req.rootSessionId, req.resourceKey, req.owner), cached.envelope);
                try {
                    checkGrant(token);
                } catch (err) {
                    // A cached grant the current policy refuses is evicted, but only the version read here: a newer
                    // row survives, and outstanding renewals and handoffs of the tree are invalidated with it. A store
                    // that cannot evict conditionally deletes nothing; the refusal still stands.
                    pendingRenewals.delete(renewalKey);
                    if (typeof store.evictCache === "function" && Number.isSafeInteger(cached.generation)) {
                        await store.evictCache({
                            rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
                            generation: cached.generation as number, envelope: cached.envelope,
                        }).catch(() => false);
                    }
                    throw err;
                }
                // "Last served" is bookkeeping: a failed stamp never blocks a live token.
                await store.markCacheServed?.(req.rootSessionId, req.resourceKey, req.owner).catch(() => {});
                if (interactive && cached.expiresAt - now() <= IDENTITY_TOKEN_RENEW_WINDOW_MS && !pendingRenewals.has(renewalKey)) {
                    pendingRenewals.set(renewalKey, await requestToken(req, resource, "renewal"));
                }
                return {
                    token: identitySecret(token),
                    expiresAt: cached.expiresAt + IDENTITY_TOKEN_EXPIRY_SKEW_MS,
                    lease: leaseOf(req.rootSessionId, req.owner, cached.generation, cached.ownerGeneration),
                };
            }

            if (!interactive) {
                throw new IdentitySessionError(
                    `No current ${resource.displayName} grant from the owner for this tree; nothing was sent and the owner was not asked. `
                    + "Next: the owner uses the tool once in the session to approve it, then the Workflow is run again.",
                    IDENTITY_GRANT_REQUIRED, 403);
            }

            if (cached) {
                // Expired: drop it, try one silent renewal, then pause with sign-in expired.
                await store.revokeCache!(req.rootSessionId, req.resourceKey, req.owner);
                pendingRenewals.delete(renewalKey);
                const pending = await requestToken(req, resource, "renewal");
                return waitForHandoff(pending, expired, checkGrant);
            }

            const pending = await requestToken(req, resource, "approval");
            try {
                return await waitForHandoff(pending, () => new IdentitySessionError(
                    `No answer to the ${resource.displayName} access request within ${Math.round(approvalTimeoutMs / 1000)} seconds. `
                    + "The call did not run. The session is waiting on your approval: open it and click \"Retry and ask me\", "
                    + "or send it any message, to ask again.",
                    IDENTITY_TOKEN_APPROVAL_TIMEOUT, 408), checkGrant);
            } catch (err) {
                if ((err as any)?.code === IDENTITY_TOKEN_APPROVAL_TIMEOUT) await approvalWaiting(req, pending);
                throw err;
            }
        },

        async assertCurrent(lease) {
            const valid = lease && typeof lease === "object"
                && typeof lease.rootSessionId === "string" && lease.rootSessionId
                && typeof lease.owner?.provider === "string" && lease.owner.provider
                && typeof lease.owner?.subject === "string" && lease.owner.subject
                && Number.isSafeInteger(lease.generation) && Number.isSafeInteger(lease.ownerGeneration);
            if (!valid) throw revoked();
            if (typeof rawStore.isCurrent !== "function") throw revoked();
            let current: boolean;
            try {
                current = await rawStore.isCurrent({
                    rootSessionId: lease.rootSessionId, owner: { provider: lease.owner.provider, subject: lease.owner.subject },
                    generation: lease.generation, ownerGeneration: lease.ownerGeneration,
                });
            } catch {
                throw new IdentitySessionError("The identity token store is unavailable.", IDENTITY_TOKEN_STORE_UNAVAILABLE, 503);
            }
            if (current !== true) throw revoked();
        },
    };
}
