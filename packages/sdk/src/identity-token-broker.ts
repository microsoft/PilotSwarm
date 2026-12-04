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
import { getIdentityTokenResource, type IdentityTokenResources } from "./identity-token-resources.js";
import { identitySecret, type IdentitySecret } from "./identity-secret-redaction.js";

export const IDENTITY_TOKEN_APPROVAL_EVENT = "identity.token_approval_requested";
export const IDENTITY_TOKEN_APPROVAL_TIMEOUT = "IDENTITY_TOKEN_APPROVAL_TIMEOUT";
export const IDENTITY_TOKEN_APPROVAL_DENIED = "IDENTITY_TOKEN_APPROVAL_DENIED";
export const IDENTITY_SIGNIN_EXPIRED = "IDENTITY_SIGNIN_EXPIRED";
export const IDENTITY_TOKEN_NOT_IDENTITY_TREE = "IDENTITY_TOKEN_NOT_IDENTITY_TREE";
export const IDENTITY_TOKEN_STORE_UNAVAILABLE = "IDENTITY_TOKEN_STORE_UNAVAILABLE";
export const IDENTITY_TOKEN_REVOKED = "IDENTITY_TOKEN_REVOKED";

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
}

export interface IdentityTokenStore {
    getCache(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<{ envelope: IdentityTokenEnvelope; expiresAt: number } | null>;
    /** Writes only while the tree is still at `generation`; answers false when it moved on (revoked). */
    putCache(row: { rootSessionId: string; resource: string; owner: IdentityTokenOwner; envelope: IdentityTokenEnvelope; expiresAt: number; generation?: number }): Promise<boolean | void>;
    revokeCache?(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<boolean>;
    createRequest(row: {
        requestId: string; sessionId: string; rootSessionId: string; resource: string; owner: IdentityTokenOwner;
        action: string; agent: string; kind: "approval" | "renewal"; expiresAt: number;
        /** What the request is for, for the owner's approval queue: plain strings, never a token, body or header. */
        context?: Record<string, string>;
    }): Promise<{ generation: number } | void>;
    /** Single use: the handoff of this request only, deleted by the read. */
    takeHandoff(requestId: string, nowMs: number): Promise<IdentityTokenHandoff | null>;
    /** The request, while it is still pending or answered; null once revoke, cancel or delete dropped it. */
    getRequest?(requestId: string): Promise<unknown | null>;
}

export interface IdentityTokenRequest {
    sessionId: string;
    rootSessionId: string;
    owner: IdentityTokenOwner | null | undefined;
    resourceKey: string;
    action?: string;
    agent?: string;
    /** The tool call the token is for, shown in the approval prompt. Only these four fields are kept. */
    call?: IdentityTokenCall;
}

export interface IdentityTokenCall {
    toolName?: string;
    httpMethod?: string;
    httpPath?: string;
    resourceOrganization?: string;
}

/** What the approval prompt shows about a session. Read from the session catalog, never from the model. */
export interface IdentityTokenSessionDescription {
    title?: string | null;
    parentSessionId?: string | null;
    promptExcerpt?: string | null;
}

/** The prompt excerpt length in the approval event. */
export const IDENTITY_TOKEN_PROMPT_EXCERPT_LIMIT = 160;

export interface IdentityTokenBroker {
    getToken(request: IdentityTokenRequest): Promise<{ token: IdentitySecret; expiresAt: number }>;
}

export interface IdentityTokenBrokerOptions {
    store: IdentityTokenStore;
    keyProvider: IdentityTokenKeyProvider | null | undefined;
    resources: IdentityTokenResources;
    recordEvent: (sessionId: string, event: { eventType: string; data: Record<string, unknown> }) => Promise<void>;
    /** Pause the session's turn when sign-in has expired and no tab renewed it. */
    onSignInExpired?: (sessionId: string) => unknown;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
    approvalTimeoutMs?: number;
    /** The settings the complete token configuration is checked against on every call (default: process.env). */
    env?: Record<string, string | undefined>;
    /** Session title, parent and latest prompt for the approval prompt. Best effort: a failure leaves them out. */
    describeSession?: (sessionId: string) => Promise<IdentityTokenSessionDescription | null | undefined>;
}

interface PendingRequest {
    requestId: string;
    rootSessionId: string;
    resource: string;
    owner: IdentityTokenOwner;
    action: string;
    expiresAt: number;
    generation: number;
    kind: "approval" | "renewal";
}

function clip(text: unknown, max: number): string {
    const value = typeof text === "string" ? text.trim() : "";
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** One line of plain text: control characters dropped, whitespace collapsed, clipped. */
function oneLine(text: unknown, max: number): string {
    const value = typeof text === "string" ? text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ") : "";
    return clip(value, max);
}

/** The call fields the prompt may show: a method word, a path without query or fragment, plain names. */
function approvalCallFields(call: IdentityTokenCall | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!call || typeof call !== "object") return out;
    const toolName = oneLine(call.toolName, 64);
    if (/^[A-Za-z0-9_.-]+$/.test(toolName)) out.toolName = toolName;
    const method = oneLine(call.httpMethod, 10).toUpperCase();
    if (/^[A-Z]+$/.test(method)) out.httpMethod = method;
    const path = oneLine(String(call.httpPath ?? "").split(/[?#]/)[0], 200);
    if (path.startsWith("/")) out.httpPath = path;
    const org = oneLine(call.resourceOrganization, 100);
    if (/^[A-Za-z0-9_.-]+$/.test(org)) out.resourceOrganization = org;
    return out;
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
        createRequest: (row) => guarded(() => rawStore.createRequest(row)),
        takeHandoff: (id, n) => guarded(() => rawStore.takeHandoff(id, n)),
        ...(typeof rawStore.getRequest === "function"
            ? { getRequest: (id: string) => guarded(() => rawStore.getRequest!(id)) }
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

    function signInExpired(sessionId: string, displayName: string): IdentitySessionError {
        try { void Promise.resolve(options.onSignInExpired?.(sessionId)).catch(() => {}); } catch { /* the pause is best effort */ }
        return new IdentitySessionError(
            `Sign-in expired for ${displayName}. Open the session in the portal to sign in again.`,
            IDENTITY_SIGNIN_EXPIRED, 401);
    }

    async function acceptHandoff(pending: PendingRequest, handoff: IdentityTokenHandoff, late: () => IdentitySessionError) {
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
        const tokenExpiresAt = handoff.tokenExpiresAt as number;
        const token = await openIdentityToken(keyProvider!, identityTokenHandoffBinding(pending, tokenExpiresAt), handoff.envelope);
        // The deadline and the token lifetime are checked again after decryption.
        if (now() >= pending.expiresAt) throw late();
        const cacheUntil = tokenExpiresAt - IDENTITY_TOKEN_EXPIRY_SKEW_MS;
        if (cacheUntil <= now()) throw late();
        const envelope = await sealIdentityToken(keyProvider!, cacheBinding(pending.rootSessionId, pending.resource, pending.owner), token);
        const written = await store.putCache({
            rootSessionId: pending.rootSessionId, resource: pending.resource, owner: pending.owner,
            envelope, expiresAt: cacheUntil, generation: pending.generation,
        });
        if (written === false) throw revoked();
        return { token: identitySecret(token), expiresAt: tokenExpiresAt };
    }

    async function describe(sessionId: string): Promise<IdentityTokenSessionDescription | null> {
        if (!options.describeSession || !sessionId) return null;
        try { return (await options.describeSession(sessionId)) ?? null; } catch { return null; }
    }

    /** The asking session's title and latest prompt, and its parent's title, for the approval prompt. */
    async function approvalSessionFields(sessionId: string): Promise<Record<string, string>> {
        const out: Record<string, string> = {};
        const asking = await describe(sessionId);
        if (!asking) return out;
        const title = oneLine(asking.title, 120);
        if (title) out.askingSessionTitle = title;
        const excerpt = oneLine(asking.promptExcerpt, IDENTITY_TOKEN_PROMPT_EXCERPT_LIMIT);
        if (excerpt) out.promptExcerpt = excerpt;
        const parentId = typeof asking.parentSessionId === "string" ? asking.parentSessionId.trim() : "";
        if (parentId && /^[A-Za-z0-9-]{1,64}$/.test(parentId)) {
            out.parentSessionId = parentId;
            const parentTitle = oneLine((await describe(parentId))?.title, 120);
            if (parentTitle) out.parentSessionTitle = parentTitle;
        }
        return out;
    }

    async function requestToken(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, scope: string, kind: "approval" | "renewal"): Promise<PendingRequest> {
        const requestId = crypto.randomUUID();
        const action = clip(req.action, 200) || "use this resource";
        const agent = clip(req.agent, 100) || "agent";
        const expiresAt = Math.trunc(now()) + approvalTimeoutMs;
        const context = { ...approvalCallFields(req.call), ...(await approvalSessionFields(req.sessionId)) };
        const created = await store.createRequest({
            requestId, sessionId: req.sessionId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
            action, agent, kind, expiresAt, context,
        });
        const generation = Number.isSafeInteger((created as any)?.generation) ? (created as any).generation : 0;
        const event = {
            eventType: IDENTITY_TOKEN_APPROVAL_EVENT,
            data: {
                requestId, resource: req.resourceKey, scope, action, agent, kind, expiresAt, askingSessionId: req.sessionId,
                ...context,
            },
        };
        await recordEvent(req.sessionId, event);
        // The owner watches the tree root; a sub-agent's request would otherwise never be shown there.
        if (req.rootSessionId !== req.sessionId) await recordEvent(req.rootSessionId, event);
        return { requestId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner, action, expiresAt, generation, kind };
    }

    async function waitForHandoff(pending: PendingRequest, late: () => IdentitySessionError) {
        for (;;) {
            const remaining = pending.expiresAt - now();
            if (remaining <= 0) throw late();
            await sleep(Math.min(pollMs, remaining));
            const handoff = await store.takeHandoff(pending.requestId, now());
            if (!handoff) {
                // Revoke, cancel and tree delete drop the request: stop waiting at once.
                if (store.getRequest && now() < pending.expiresAt
                    && !(await store.getRequest(pending.requestId))) throw revoked();
                continue;
            }
            return acceptHandoff(pending, handoff, late);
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
            const req = { ...request, owner: { provider: owner.provider, subject: owner.subject } };
            const renewalKey = JSON.stringify([req.rootSessionId, req.resourceKey, owner.provider, owner.subject]);
            const expired = () => signInExpired(req.sessionId, resource.displayName);

            // A silent renewal this broker asked for may have been answered: take that request's handoff only.
            const renewal = pendingRenewals.get(renewalKey);
            if (renewal) {
                if (renewal.expiresAt <= now()) {
                    pendingRenewals.delete(renewalKey);
                } else {
                    const answered = await store.takeHandoff(renewal.requestId, now());
                    if (answered) {
                        pendingRenewals.delete(renewalKey);
                        if (answered.status === "approved") {
                            try { return await acceptHandoff(renewal, answered, expired); } catch { /* fall back to the cache */ }
                        }
                    }
                }
            }

            const cached = await store.getCache(req.rootSessionId, req.resourceKey, req.owner);
            if (cached && cached.expiresAt > now()) {
                const token = await openIdentityToken(keyProvider, cacheBinding(req.rootSessionId, req.resourceKey, req.owner), cached.envelope);
                if (cached.expiresAt - now() <= IDENTITY_TOKEN_RENEW_WINDOW_MS && !pendingRenewals.has(renewalKey)) {
                    pendingRenewals.set(renewalKey, await requestToken(req, resource.scope, "renewal"));
                }
                return { token: identitySecret(token), expiresAt: cached.expiresAt + IDENTITY_TOKEN_EXPIRY_SKEW_MS };
            }

            if (cached) {
                // Expired: drop it, try one silent renewal, then pause with sign-in expired.
                await store.revokeCache!(req.rootSessionId, req.resourceKey, req.owner);
                pendingRenewals.delete(renewalKey);
                const pending = await requestToken(req, resource.scope, "renewal");
                return waitForHandoff(pending, expired);
            }

            const pending = await requestToken(req, resource.scope, "approval");
            return waitForHandoff(pending, () => new IdentitySessionError(
                `No answer to the ${resource.displayName} access request within ${Math.round(approvalTimeoutMs / 1000)} seconds.`,
                IDENTITY_TOKEN_APPROVAL_TIMEOUT, 408));
        },
    };
}
