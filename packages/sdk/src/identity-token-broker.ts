/**
 * Identity sessions: the worker-side user token broker.
 *
 * getToken(request) answers from the encrypted token store when it can. On a miss it
 * records an approval request and posts an "approval requested" event (never a
 * token) to the session, then waits up to two minutes for the portal's
 * single-use encrypted handoff. Deny and timeout fail clearly. With
 * deferApproval the call does not wait: it answers IDENTITY_SIGNIN_PENDING with
 * the approval link at once, the request stays open for 12 hours, and a later
 * call after the owner approves takes the handoff and caches it. Near expiry the
 * stored token is still served and one silent renewal is requested. Once it has
 * expired, the stale entry is dropped and the call goes on as if there never was one.
 *
 * Every stored value is sealed with the binding (purpose, tree, resource,
 * owner) in the AES-GCM associated data. There is no service or worker
 * credential path here: a user token comes from the user or not at all.
 *
 * A handoff is bound to one request (id, action, deadline, token
 * expiry, tree generation) both by key and in the associated data; the broker
 * waits on its own request id only, checks the deadline again after
 * decryption, and refuses a handoff or token write from an older generation
 * (revoke, cancel or delete bumps it). A silent renewal that times out pauses the session.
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
import { getIdentityTokenResource, identityTokenTargetBinding, type IdentityTokenResource, type IdentityTokenResources } from "./identity-token-resources.js";
import { identitySecret, type IdentitySecret } from "./identity-secret-redaction.js";
import { sanitizeIdentityTokenRequestedScope, type IdentityTokenRequestContext } from "./identity-token-store.js";
import {
    IDENTITY_TOKEN_STOPPED, assertIdentityTokenStopAdmission, identityTokenAbortError, identityTokenCallTracked, identityTokenStopAborted,
    identityTokenStoppedError, trackIdentityTokenCall,
} from "./identity-token-stop.js";
import {
    decodeDelegatedCredential,
    requireSynchronousPolicyResult,
    delegatedCredentialProviders,
    type DelegatedCredentialRegistry,
} from "./identity-credential-provider.js";

type CredentialMetadata = { version: number; provider: string; kind: string };
import { identityBaseUrl } from "./identity-base-url.js";
export { IDENTITY_BASE_URL_MAX, identityBaseUrl } from "./identity-base-url.js";

export const IDENTITY_TOKEN_APPROVAL_EVENT = "identity.token_approval_requested";
export const IDENTITY_TOKEN_APPROVAL_TIMEOUT = "IDENTITY_TOKEN_APPROVAL_TIMEOUT";
export const IDENTITY_TOKEN_APPROVAL_DENIED = "IDENTITY_TOKEN_APPROVAL_DENIED";
export const IDENTITY_SIGNIN_EXPIRED = "IDENTITY_SIGNIN_EXPIRED";
export const IDENTITY_TOKEN_NOT_IDENTITY_TREE = "IDENTITY_TOKEN_NOT_IDENTITY_TREE";
export const IDENTITY_TOKEN_STORE_UNAVAILABLE = "IDENTITY_TOKEN_STORE_UNAVAILABLE";
export const IDENTITY_TOKEN_REVOKED = "IDENTITY_TOKEN_REVOKED";
export const IDENTITY_TOKEN_WRITER_OUTDATED = "IDENTITY_TOKEN_WRITER_OUTDATED";
/** A deferred call needs the owner's sign-in: it returned at once, and the request stays open for the owner. */
export const IDENTITY_SIGNIN_PENDING = "IDENTITY_SIGNIN_PENDING";

/** The longest the broker waits for the owner to answer; also the handoff TTL ceiling. */
export const IDENTITY_TOKEN_APPROVAL_TIMEOUT_MS = 120_000;
/** A stored token expires this long before the token does; a token closer to expiry than this is never served. */
export const IDENTITY_TOKEN_EXPIRY_SKEW_MS = 5 * 60_000;
/**
 * How long a deferred sign-in request stays open for the owner. It is our own request row: nothing is pending at
 * the token endpoint, so the owner may answer at any time inside this window.
 */
export const IDENTITY_TOKEN_PENDING_TTL_MS = 12 * 60 * 60_000;
/** The longest a deferred call may wait for the owner's answer before it answers IDENTITY_SIGNIN_PENDING. */
export const IDENTITY_DEFER_APPROVAL_MAX_WAIT_MS = 50_000;
/**
 * The default renewal window. The broker uses the owning provider's renewWindowSeconds: inside that window before
 * the stored token expires, a silent renewal is requested.
 */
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
    getStoredToken(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<{ envelope: IdentityTokenEnvelope; expiresAt: number; generation?: number; ownerGeneration?: number } | null>;
    /** Writes only while the tree and the owner are still at `generation` and `ownerGeneration`; false after a revoke. */
    putStoredToken(row: { rootSessionId: string; resource: string; owner: IdentityTokenOwner; envelope: IdentityTokenEnvelope; expiresAt: number; generation?: number; ownerGeneration?: number }): Promise<boolean | void>;
    /** Stamp "last served"; called only after a live stored token was served. */
    markStoredTokenServed?(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<void>;
    revokeStoredToken?(rootSessionId: string, resource: string, owner: IdentityTokenOwner, opts?: { expiresAtMost?: number }): Promise<boolean>;
    /**
     * Evict one refused token row version: only while the row still holds `envelope` under `generation`. In the same
     * transaction the tree generation moves on, so every renewal, handoff or token write taken under the old
     * generation is refused, even one that commits later. False when the row was already replaced or revoked.
     * Eviction and every token-row insert serialize on the tree generation row (migration 0116): a replacement that
     * commits first survives and the eviction answers false; a write that waits behind the eviction is refused.
     * The bump is tree-wide and happens only after a true match on the refused version. It fails closed: the tree's
     * other resources, pending approvals and outstanding leases end too and must be asked for again.
     */
    evictStoredToken?(input: { rootSessionId: string; resource: string; owner: IdentityTokenOwner; generation: number; envelope: IdentityTokenEnvelope }): Promise<boolean>;
    createRequest(row: {
        requestId: string; sessionId: string; rootSessionId: string; resource: string; owner: IdentityTokenOwner;
        action: string; agent: string; kind: "approval" | "renewal"; expiresAt: number;
        /** What the request is for, for the owner's approval queue: plain strings and the bound scope, never a token, body or header. */
        context?: IdentityTokenRequestContext;
    }): Promise<{ generation: number; ownerGeneration?: number } | void>;
    /**
     * createRequest for an approval, atomically unless one is already pending: while an unexpired, unanswered approval
     * of the same (tree, resource, owner) and target binding is pending under the current generations, nothing is
     * created and that request is returned instead. Two workers that find no open request at the same moment then
     * still leave one request. Optional: without it the broker uses createRequest.
     */
    createApprovalRequestOnce?(row: Parameters<IdentityTokenStore["createRequest"]>[0]): Promise<
        | { created: true; generation: number; ownerGeneration?: number }
        | { created: false; open: { requestId: string; action: string; expiresAt: number; generation: number; ownerGeneration?: number } }>;
    /** Single use: the handoff of this request only, deleted by the read. */
    takeHandoff(requestId: string, nowMs: number): Promise<IdentityTokenHandoff | null>;
    /**
     * The newest unexpired approval request of (tree, resource, owner) under the current generations, pending or
     * answered; null when there is none. Used by deferred calls to reuse one open request.
     */
    findOpenRequest?(rootSessionId: string, resource: string, owner: IdentityTokenOwner, nowMs: number): Promise<{
        requestId: string; rootSessionId: string; resource: string; owner: IdentityTokenOwner; action: string;
        expiresAt: number; generation: number; ownerGeneration?: number; status: string; targetBinding?: string;
    } | null>;
    /** The request, while it is still pending or answered; null once revoke, cancel or delete dropped it. */
    getRequest?(requestId: string): Promise<unknown | null>;
    /**
     * The dispatch check: true only while the tree and owner generations equal the lease's. One indexed read. A store
     * with the operator's stop (getStop) throws IDENTITY_TOKEN_STOPPED from it while the stop is on, and, when the lease
     * names the last stop its call was admitted under, when the row's last stop differs (a stop came since).
     */
    isCurrent?(lease: { rootSessionId: string; owner: IdentityTokenOwner; generation: number; ownerGeneration: number; lastStopGeneration?: number }): Promise<boolean>;
    /**
     * The operator's emergency stop (migration 0116): read at the start of every call and on every poll of a wait.
     * Optional in the type for older callers only: a store without it serves nothing (IDENTITY_TOKEN_STORE_UNAVAILABLE).
     * The last stop read at the start of a call is the generation that call was admitted under.
     */
    getStop?(): Promise<{ stopped: boolean; lastStopGeneration?: number }>;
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
     * Do not wait for the owner. Without a usable token the call fails at once with IDENTITY_SIGNIN_PENDING and the
     * request stays open for IDENTITY_TOKEN_PENDING_TTL_MS; a later call takes the owner's answer.
     */
    deferApproval?: boolean;
    /**
     * With deferApproval: wait until this time (epoch ms; at most IDENTITY_DEFER_APPROVAL_MAX_WAIT_MS after the call
     * starts) for the owner's answer to the open request, then answer IDENTITY_SIGNIN_PENDING. The same request and
     * prompt are kept. Default: no wait.
     */
    deferApprovalUntil?: number;
    /**
     * The signal of the caller's own registration with the in-flight calls (userFetch registers its call at admission).
     * When it is registered, this call uses it as its only registration, so one stop abort ends the whole call; otherwise
     * the broker registers the call itself.
     */
    signal?: AbortSignal;
}

export interface IdentityTokenCall {
    toolName?: string;
    httpMethod?: string;
    /** Input only: reduced to a route template before anything is stored or posted. */
    httpPath?: string;
    /** Input only: reduced to the base URL (scheme, host, path) before anything is stored or posted. */
    url?: string;
    /**
     * The calling tool's own description of the call: a route template and a short target. Each is checked against a
     * fixed character set and dropped when it does not match; free text never reaches the prompt.
     */
    describe?: IdentityTokenCallDescription;
}

export interface IdentityTokenCallDescription {
    /** A path template such as `/{project}/items/{id}`: no query, at most 400 characters. */
    routeTemplate?: string;
    /** A short name the tool validated itself, for example an account or project: at most 80 characters. */
    target?: string;
    readOnly?: boolean;
}

const TARGET_TEXT = /^[A-Za-z0-9_.-]{1,80}$/;
const ROUTE_TEXT = /^\/[A-Za-z0-9_.~{}:$@!*+,;=%/-]{0,399}$/;

/** A request path with every segment masked: `/a/b/123?x` becomes `/{value}/{value}/{value}`. */
export function identityTokenMaskedPath(path: unknown): string {
    const raw = typeof path === "string" ? path.split(/[?#]/)[0] : "";
    const segments = raw.split("/").filter(Boolean).slice(0, 32);
    return segments.length ? `/${segments.map(() => "{value}").join("/")}` : "";
}

/**
 * The generations a token was released under. The tool checks it with `assertCurrent` as the last step before it
 * sends the request, so a revoke that commits while the token is decrypted or stored still stops the call.
 */
export interface IdentityTokenLease {
    rootSessionId: string;
    owner: IdentityTokenOwner;
    generation: number;
    ownerGeneration: number;
    /**
     * The operator's last stop (generation) the call was admitted under, read at the start of getToken. The dispatch
     * check refuses the call when the stop row's last stop has moved on since. Absent when the store did not name one.
     */
    lastStopGeneration?: number;
}

export interface IdentityTokenBroker {
    getToken(request: IdentityTokenRequest): Promise<{
        token: IdentitySecret;
        expiresAt: number;
        lease: IdentityTokenLease;
        credential?: { version: number; provider: string; kind: string };
    }>;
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
    /** The delegated credential providers the resources name. Defaults to the process registry. */
    providers?: DelegatedCredentialRegistry;
    recordEvent: (sessionId: string, event: { eventType: string; data: Record<string, unknown> }) => Promise<void>;
    /** Pause the session's turn when sign-in has expired and no tab renewed it. */
    onSignInExpired?: (sessionId: string) => unknown;
    /** End the asking session's turn when its first sign-in request expired unanswered; it is now waiting on the owner. */
    onApprovalWaiting?: (sessionId: string) => unknown;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
    /** Runs `fn` after `ms` and answers a cancel function; the deferred sign-in deadline uses it (default: setTimeout). */
    setTimer?: (ms: number, fn: () => void) => () => void;
    approvalTimeoutMs?: number;
    /** The settings the complete token configuration is checked against on every call (default: process.env). */
    env?: Record<string, string | undefined>;
    /** One line per prompt the broker raises: names only, never a token (default: console.info). */
    log?: (line: string) => void;
}

/** One deferred call: the request it waits on, once known, and whether its deadline already settled it. */
interface DeferredRun {
    expired: boolean;
    pending?: PendingRequest;
    /** Set when the call runs on its caller's registration: registers the work that goes on after the deadline answered. */
    detach?: () => void;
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
    targetBinding: string;
}

function clip(text: unknown, max: number): string {
    const value = typeof text === "string" ? text.trim() : "";
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * The pop-up context of a call: the tool name, the resource's display name, the tool's own target and route template
 * when they pass the fixed character checks (else every path segment masked), and the base URL (scheme, host and path).
 * No query, body, header, session title, prompt text or other tool argument.
 */
export function identityTokenCallContext(resource: Pick<IdentityTokenResource, "displayName"> | null | undefined, call: IdentityTokenCall | undefined): IdentityTokenRequestContext {
    const out: IdentityTokenRequestContext = {};
    const displayName = typeof resource?.displayName === "string" ? resource.displayName.trim().slice(0, 80) : "";
    if (displayName) out.provider = displayName;
    if (!call || typeof call !== "object") return out;
    const toolName = typeof call.toolName === "string" ? call.toolName.trim() : "";
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(toolName)) out.toolName = toolName;
    const describe = call.describe && typeof call.describe === "object" ? call.describe : undefined;
    const target = typeof describe?.target === "string" ? describe.target.trim() : "";
    if (TARGET_TEXT.test(target)) out.target = target;
    const method = typeof call.httpMethod === "string" ? call.httpMethod.trim().toUpperCase() : "";
    const template = typeof describe?.routeTemplate === "string" ? describe.routeTemplate.trim() : "";
    const route = ROUTE_TEXT.test(template) ? template : identityTokenMaskedPath(call.httpPath);
    const masked = [/^[A-Z]{1,10}$/.test(method) ? method : "", route].filter(Boolean).join(" ");
    if (masked) out.maskedCall = masked;
    const baseUrl = identityBaseUrl(call.url);
    if (baseUrl) out.baseUrl = baseUrl;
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
    const providers = options.providers ?? delegatedCredentialProviders;
    const keyProvider = options.keyProvider;
    const env = options.env ?? process.env;
    const log = options.log ?? ((line: string) => console.info(line));
    const rawStore = options.store;
    const store: IdentityTokenStore = {
        getStoredToken: (r, res, o) => guarded(() => rawStore.getStoredToken(r, res, o)),
        putStoredToken: (row) => guarded(() => rawStore.putStoredToken(row)),
        revokeStoredToken: (r, res, o, opts) => guarded(async () => (typeof rawStore.revokeStoredToken === "function" ? rawStore.revokeStoredToken(r, res, o, opts) : false)),
        ...(typeof rawStore.evictStoredToken === "function"
            ? { evictStoredToken: (input: Parameters<NonNullable<IdentityTokenStore["evictStoredToken"]>>[0]) => guarded(() => rawStore.evictStoredToken!(input)) }
            : {}),
        createRequest: (row) => guarded(() => rawStore.createRequest(row)),
        ...(typeof rawStore.createApprovalRequestOnce === "function"
            ? { createApprovalRequestOnce: (row: Parameters<IdentityTokenStore["createRequest"]>[0]) => guarded(() => rawStore.createApprovalRequestOnce!(row)) }
            : {}),
        takeHandoff: (id, n) => guarded(() => rawStore.takeHandoff(id, n)),
        ...(typeof rawStore.getRequest === "function"
            ? { getRequest: (id: string) => guarded(() => rawStore.getRequest!(id)) }
            : {}),
        ...(typeof rawStore.findOpenRequest === "function"
            ? { findOpenRequest: (r: string, res: string, o: IdentityTokenOwner, n: number) => guarded(() => rawStore.findOpenRequest!(r, res, o, n)) }
            : {}),
        ...(typeof rawStore.markStoredTokenServed === "function"
            ? { markStoredTokenServed: (r: string, res: string, o: IdentityTokenOwner) => guarded(() => rawStore.markStoredTokenServed!(r, res, o)) }
            : {}),
    };
    const credentialMetadata = (envelope: IdentityTokenEnvelope) =>
        envelope.credentialVersion == null && envelope.credentialProvider == null && envelope.credentialKind == null
            ? undefined
            : {
                version: Number(envelope.credentialVersion),
                provider: String(envelope.credentialProvider ?? ""),
                kind: String(envelope.credentialKind ?? "bearer"),
            };
    const recordEvent: IdentityTokenBrokerOptions["recordEvent"] = (sessionId, event) => guarded(() => options.recordEvent(sessionId, event));
    const now = options.now ?? (() => Date.now());
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const pollMs = Math.max(1, options.pollMs ?? 1_000);
    const setTimer = options.setTimer ?? ((ms: number, fn: () => void) => {
        const timer = setTimeout(fn, ms);
        (timer as { unref?: () => void }).unref?.();
        return () => clearTimeout(timer);
    });
    const approvalTimeoutMs = Math.min(
        IDENTITY_TOKEN_APPROVAL_TIMEOUT_MS,
        Math.max(1, options.approvalTimeoutMs ?? IDENTITY_TOKEN_APPROVAL_TIMEOUT_MS),
    );
    /** A store that cannot read the operator's stop: the stop cannot be checked, so nothing is served (fail closed). */
    const stopUnreadable = () => new IdentitySessionError("The identity token store is unavailable.", IDENTITY_TOKEN_STORE_UNAVAILABLE, 503);
    /**
     * The operator's stop: refuses while it is on. Stop support is mandatory: a store without the stop reader, a
     * missing row and a failed read all refuse (IDENTITY_TOKEN_STORE_UNAVAILABLE). Looked up on the raw store at each
     * call, so a reader the store gains or loses after the broker is built is honoured.
     */
    /**
     * A getToken call the worker's stop watcher aborted (a stop, or a stop it could not verify) goes no further. Checked
     * after every awaited step, store reads included, so what a read answers after the abort is neither delivered nor
     * stored: a handoff it took is dropped (handoffs are single use) and no token is returned.
     */
    const throwIfAborted = (signal: AbortSignal) => {
        if (signal.aborted) throw identityTokenAbortError(signal.reason);
    };
    // The last stop each running call was admitted under (read at its start), by the call's signal.
    const admittedUnder = new WeakMap<AbortSignal, number>();
    /**
     * Refuses while the stop is on, and once the last stop has moved on since the call was admitted (a stop and resume
     * during a wait). Answers the state read.
     */
    const assertNotStopped = async (signal: AbortSignal) => {
        if (typeof rawStore.getStop !== "function") throw stopUnreadable();
        const state = await guarded(() => rawStore.getStop!());
        throwIfAborted(signal);
        if (state?.stopped !== false) throw identityTokenStoppedError();
        const admitted = admittedUnder.get(signal);
        if (admitted !== undefined && state.lastStopGeneration !== admitted) throw identityTokenStoppedError();
        return state;
    };
    /** The first stop read of a call: the last stop it is admitted under, kept for its waits and its lease. */
    const admitUnderStop = async (signal: AbortSignal) => {
        const state = await assertNotStopped(signal);
        if (Number.isSafeInteger(state.lastStopGeneration)) admittedUnder.set(signal, state.lastStopGeneration as number);
    };
    /** One poll interval of a wait for the owner's answer; the stop watcher's abort ends it at once. */
    const stoppableSleep = async (ms: number, signal: AbortSignal) => {
        throwIfAborted(signal);
        let onAbort = () => {};
        const aborted = new Promise<never>((_, reject) => {
            onAbort = () => reject(identityTokenAbortError(signal.reason));
            signal.addEventListener("abort", onAbort, { once: true });
        });
        aborted.catch(() => {});
        try {
            await Promise.race([sleep(ms), aborted]);
        } finally {
            signal.removeEventListener("abort", onAbort);
        }
    };
    /**
     * Run one getToken call registered with the process's in-flight calls, from its first store read to its answer
     * (waits for the owner included), so an operator stop seen by the stop watcher aborts it wherever it is. A caller
     * that registered its call already (userFetch, from admission) passes its signal: that registration is the only one,
     * and its abort ends this call with the same reason. Should a deferred call's deadline answer the caller while the
     * work goes on, the work is registered on its own from then.
     */
    const asStoppableCall = async <T>(caller: AbortSignal | undefined, run: DeferredRun, call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
        if (caller && identityTokenStopAborted(caller)) throw identityTokenAbortError(caller.reason);
        const controller = new AbortController();
        let untrack = () => {};
        let unlink = () => {};
        if (caller && identityTokenCallTracked(caller)) {
            const onAbort = () => controller.abort(caller.reason);
            caller.addEventListener("abort", onAbort, { once: true });
            unlink = () => caller.removeEventListener("abort", onAbort);
            if (caller.aborted) controller.abort(caller.reason);
            run.detach = () => { unlink(); untrack(); untrack = trackIdentityTokenCall(controller); };
        } else {
            untrack = trackIdentityTokenCall(controller);
        }
        try {
            return await call(controller.signal);
        } finally {
            unlink();
            untrack();
        }
    };
    /** Renewal requests in flight, by (tree, resource, owner): no duplicate prompts; their handoff is taken by id. */
    const pendingRenewals = new Map<string, PendingRequest>();

    const tokenBinding = (root: string, resourceKey: string, owner: IdentityTokenOwner): IdentityTokenBinding => ({
        purpose: "cache", rootSessionId: root, resource: resourceKey, ownerProvider: owner.provider, ownerSubject: owner.subject,
    });

    /** The lease of a released token: its generations and the last stop its call was admitted under. */
    const leaseOf = (rootSessionId: string, owner: IdentityTokenOwner, generation: unknown, ownerGeneration: unknown, signal: AbortSignal) => {
        const lastStopGeneration = admittedUnder.get(signal);
        return ({
            rootSessionId, owner: { provider: owner.provider, subject: owner.subject }, generation, ownerGeneration,
            ...(lastStopGeneration !== undefined ? { lastStopGeneration } : {}),
        }) as IdentityTokenLease;
    };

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
        checkGrant: (token: string, credential?: CredentialMetadata) => CredentialMetadata, signal: AbortSignal) {
        throwIfAborted(signal);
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
        throwIfAborted(signal);
        // An application token is never stored or returned.
        const credential = checkGrant(token, credentialMetadata(handoff.envelope));
        // The deadline and the token lifetime are checked again after decryption.
        if (now() >= pending.expiresAt) throw late();
        const cacheUntil = tokenExpiresAt - IDENTITY_TOKEN_EXPIRY_SKEW_MS;
        if (cacheUntil <= now()) throw late();
        // The stored grant names the target it was approved for (checked equal to the current one before it was taken).
        const envelope = await sealIdentityToken(keyProvider!, tokenBinding(pending.rootSessionId, pending.resource, pending.owner), token,
            { ...credential, target: pending.targetBinding });
        // Aborted while it was opened or sealed: not stored.
        throwIfAborted(signal);
        const written = await store.putStoredToken({
            rootSessionId: pending.rootSessionId, resource: pending.resource, owner: pending.owner,
            envelope, expiresAt: cacheUntil, generation: pending.generation,
            ...(pending.ownerGeneration !== undefined ? { ownerGeneration: pending.ownerGeneration } : {}),
        });
        if (written === false) throw revoked();
        // Aborted while it was stored: not returned.
        throwIfAborted(signal);
        const ownerGeneration = pending.ownerGeneration ?? handoff.ownerGeneration ?? handoff.currentOwnerGeneration;
        return {
            token: identitySecret(token),
            expiresAt: tokenExpiresAt,
            lease: leaseOf(pending.rootSessionId, pending.owner, pending.generation, ownerGeneration, signal),
            ...(credential ? { credential } : {}),
        };
    }

    /**
     * Ask the owner. With `once` (a deferred approval) a store that can do it creates the request only while no approval
     * of the same tree, resource, owner and target is pending, and otherwise answers with that one: no second prompt.
     */
    async function requestToken(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, resource: IdentityTokenResource,
        kind: "approval" | "renewal", ttlMs: number = approvalTimeoutMs, once = false): Promise<PendingRequest> {
        const requestId = crypto.randomUUID();
        const action = clip(req.action, 200) || "use this resource";
        const agent = clip(req.agent, 100) || "agent";
        const expiresAt = Math.trunc(now()) + ttlMs;
        // One bound scope: what the prompt shows is what the sign-in acquires and what the portal checks.
        const scope = identityTokenRequestScope(resource);
        const targetBinding = identityTokenTargetBinding(resource);
        const callContext = identityTokenCallContext(resource, req.call);
        const context: IdentityTokenRequestContext = { ...callContext, requestedScope: scope, targetBinding };
        const row = {
            requestId, sessionId: req.sessionId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
            action, agent, kind, expiresAt, context,
        };
        let created: unknown;
        if (once && kind === "approval" && store.createApprovalRequestOnce) {
            const result = await store.createApprovalRequestOnce(row);
            if (result && result.created === false) {
                const open = result.open;
                return {
                    requestId: open.requestId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
                    action: String(open.action ?? ""), expiresAt: open.expiresAt, generation: open.generation,
                    ...(Number.isSafeInteger(open.ownerGeneration) ? { ownerGeneration: open.ownerGeneration } : {}),
                    kind: "approval", targetBinding,
                };
            }
            created = result;
        } else {
            created = await store.createRequest(row);
        }
        const generation = Number.isSafeInteger((created as any)?.generation) ? (created as any).generation : 0;
        const ownerGeneration = Number.isSafeInteger((created as any)?.ownerGeneration) ? (created as any).ownerGeneration as number : undefined;
        const event = {
            eventType: IDENTITY_TOKEN_APPROVAL_EVENT,
            data: {
                requestId, resource: req.resourceKey, scope, targetBinding, action, agent, kind, expiresAt, askingSessionId: req.sessionId,
                rootSessionId: req.rootSessionId, ...callContext,
            },
        };
        log(JSON.stringify({
            event: "identity_token_prompt", requestId, kind, sessionId: req.sessionId, rootSessionId: req.rootSessionId,
            resource: req.resourceKey, agent,
        }));
        await recordEvent(req.sessionId, event);
        // The owner watches the tree root; a sub-agent's request would otherwise never be shown there.
        if (req.rootSessionId !== req.sessionId) await recordEvent(req.rootSessionId, event);
        return { requestId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner, action, expiresAt, generation, ownerGeneration, kind, targetBinding };
    }

    async function waitForHandoff(pending: PendingRequest, late: () => IdentitySessionError,
        checkGrant: (token: string, credential?: CredentialMetadata) => CredentialMetadata, signal: AbortSignal) {
        for (;;) {
            const remaining = pending.expiresAt - now();
            if (remaining <= 0) throw late();
            await stoppableSleep(Math.min(pollMs, remaining), signal);
            // An answer that arrives while the operator's stop is on is never taken or delivered.
            await assertNotStopped(signal);
            const handoff = await store.takeHandoff(pending.requestId, now());
            // Taken after the stop watcher aborted this call: not released.
            throwIfAborted(signal);
            if (!handoff) {
                // A revoke marker, cancel or tree delete hides the request: stop waiting at once.
                if (store.getRequest && now() < pending.expiresAt) {
                    const live = await store.getRequest(pending.requestId);
                    throwIfAborted(signal);
                    if (!live) throw revoked();
                }
                continue;
            }
            return acceptHandoff(pending, handoff, late, checkGrant, signal);
        }
    }

    /** Pending before this call learned its request (a slow store at the deadline): the next call finds the request. */
    function signInPendingNoRequest(displayName: string): IdentitySessionError {
        return new IdentitySessionError(
            `Sign-in to ${displayName} is pending: the call did not run. Open this session in the portal to approve it. `
            + "After you approve, the next call runs with your sign-in.",
            IDENTITY_SIGNIN_PENDING, 401);
    }

    function signInPending(req: IdentityTokenRequest, displayName: string, pending: PendingRequest): IdentitySessionError {
        const base = String(env.PILOTSWARM_PORTAL_URL ?? "").trim().replace(/\/+$/, "");
        const approvalUrl = /^https:\/\/[^\s?#]+$/.test(base) ? `${base}/?session=${encodeURIComponent(req.rootSessionId)}` : undefined;
        const until = new Date(pending.expiresAt).toISOString();
        const where = approvalUrl ? `Approve it here: ${approvalUrl}` : "Open this session in the portal to approve it.";
        const error = new IdentitySessionError(
            `Sign-in to ${displayName} is pending: the call did not run. ${where} The request stays open until ${until}. `
            + "After you approve, the next call runs with your sign-in.",
            IDENTITY_SIGNIN_PENDING, 401) as IdentitySessionError & { requestId: string; expiresAt: number; approvalUrl?: string };
        error.requestId = pending.requestId;
        error.expiresAt = pending.expiresAt;
        if (approvalUrl) error.approvalUrl = approvalUrl;
        return error;
    }

    type OpenRequest = NonNullable<Awaited<ReturnType<NonNullable<IdentityTokenBrokerStore["findOpenRequest"]>>>>;
    const openPending = (req: IdentityTokenRequest & { owner: IdentityTokenOwner }, open: OpenRequest): PendingRequest => ({
        requestId: open.requestId, rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
        action: String(open.action ?? ""), expiresAt: open.expiresAt, generation: open.generation,
        ...(Number.isSafeInteger(open.ownerGeneration) ? { ownerGeneration: open.ownerGeneration } : {}),
        kind: "approval",
        targetBinding: String(open.targetBinding ?? (open as any).context?.targetBinding ?? ""),
    });

    /**
     * Deferred sign-in. Take the owner's answer to the open request when there is one; otherwise answer pending with
     * the open request, or with a new one when none is open. With deferApprovalUntil the call first waits until then
     * (capped) for the owner's answer to that same request.
     */
    async function deferredToken(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, resource: IdentityTokenResource,
        checkGrant: (token: string, credential?: CredentialMetadata) => CredentialMetadata, run: DeferredRun, signal: AbortSignal) {
        const open = store.findOpenRequest ? await store.findOpenRequest(req.rootSessionId, req.resourceKey, req.owner, now()) : null;
        throwIfAborted(signal);
        if (open && Number.isSafeInteger(open.generation) && open.expiresAt > now()) {
            const pending = openPending(req, open);
            if (pending.targetBinding !== identityTokenTargetBinding(resource)) {
                const fresh = await requestToken(req, resource, "approval", IDENTITY_TOKEN_PENDING_TTL_MS, true);
                throwIfAborted(signal);
                return awaitDeferred(req, resource, fresh, checkGrant, run, signal);
            }
            run.pending = pending;
            const handoff = await takeDeferredHandoff(pending.requestId);
            // Taken after the stop watcher aborted this call: not released.
            throwIfAborted(signal);
            if (handoff) return acceptDeferred(req, resource, pending, handoff, checkGrant, run, signal);
            // Still unanswered: the same request. An answered request whose handoff is gone is used up: ask again.
            if (open.status === "pending") return awaitDeferred(req, resource, pending, checkGrant, run, signal);
        }
        const fresh = await requestToken(req, resource, "approval", IDENTITY_TOKEN_PENDING_TTL_MS, true);
        throwIfAborted(signal);
        return awaitDeferred(req, resource, fresh, checkGrant, run, signal);
    }

    /** The still unused answer to an answered request, for a call that does not defer; null when it is used up or for another target. */
    async function answeredToken(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, resource: IdentityTokenResource, open: OpenRequest,
        checkGrant: (token: string, credential?: CredentialMetadata) => CredentialMetadata, run: DeferredRun, signal: AbortSignal) {
        const pending = openPending(req, open);
        if (!Number.isSafeInteger(open.generation) || pending.targetBinding !== identityTokenTargetBinding(resource)) return null;
        const handoff = await takeDeferredHandoff(pending.requestId);
        throwIfAborted(signal);
        return handoff ? acceptDeferred(req, resource, pending, handoff, checkGrant, run, signal) : null;
    }

    /** The deferred call's deadline (epoch ms), or undefined when it does not wait. */
    const deferredDeadline = (req: IdentityTokenRequest) =>
        typeof req.deferApprovalUntil === "number" && Number.isFinite(req.deferApprovalUntil) ? req.deferApprovalUntil : undefined;

    /**
     * Accepts an answer for a deferred call. Past the deadline (or once the deadline timer settled the call) a valid
     * approval is still kept as the stored grant for the next call, and this call answers pending: nothing is sent.
     */
    async function acceptDeferred(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, resource: IdentityTokenResource,
        pending: PendingRequest, handoff: IdentityTokenHandoff,
        checkGrant: (token: string, credential?: CredentialMetadata) => CredentialMetadata, run: DeferredRun, signal: AbortSignal) {
        const late = () => signInPending(req, resource.displayName, pending);
        const granted = await acceptHandoff(pending, handoff, late, checkGrant, signal);
        const deadline = deferredDeadline(req);
        if (run.expired || (deadline !== undefined && now() >= deadline)) throw late();
        return granted;
    }

    /**
     * A deferred call with a deadline is settled by a timer at that deadline, even while a store read or write is still
     * outstanding: the caller gets pending on time (so a relay marks the next-turn reconnect before the MCP timeout),
     * and the outstanding work finishes alone; any answer it takes is kept as the stored grant and never delivered.
     */
    async function settleByDeadline<T>(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, resource: IdentityTokenResource,
        run: DeferredRun, work: () => Promise<T>): Promise<T> {
        const deadline = deferredDeadline(req);
        if (deadline === undefined) return work();
        let cancel = () => {};
        const expired = new Promise<never>((_, reject) => {
            cancel = setTimer(Math.max(0, deadline - now()), () => {
                run.expired = true;
                // The caller is answered now and releases its registration; the work that goes on keeps one of its own.
                run.detach?.();
                reject(run.pending ? signInPending(req, resource.displayName, run.pending) : signInPendingNoRequest(resource.displayName));
            });
        });
        expired.catch(() => {});
        const running = work();
        running.catch(() => {});
        try {
            return await Promise.race([running, expired]);
        } finally {
            cancel();
        }
    }

    // Denials taken by a deferred waiter of this broker, by request id, so the other waiters on the same request see
    // them too (a handoff is single use).
    const takenDenials = new Map<string, number>();
    const denialTaken = (requestId: string) => (takenDenials.get(requestId) ?? 0) > now();
    const takeDeferredHandoff = async (requestId: string) => {
        const handoff = await store.takeHandoff(requestId, now());
        if (handoff?.status === "denied") {
            for (const [id, until] of takenDenials) if (until <= now()) takenDenials.delete(id);
            takenDenials.set(requestId, now() + 2 * IDENTITY_DEFER_APPROVAL_MAX_WAIT_MS);
        }
        return handoff;
    };
    const deniedForWaiter = () => new IdentitySessionError("The owner denied access to this resource.", IDENTITY_TOKEN_APPROVAL_DENIED, 403);

    /**
     * Waits until the deferred call's deadline for the owner's answer to this request, then answers pending. An answer
     * that arrives after the deadline is still kept as the stored grant for the next call, and this call answers pending
     * on time. A waiter that loses the request's answer to another waiter stops: a denial is reported as denied,
     * anything else as pending. Nothing is sent in either case.
     */
    async function awaitDeferred(req: IdentityTokenRequest & { owner: IdentityTokenOwner }, resource: IdentityTokenResource,
        pending: PendingRequest, checkGrant: (token: string, credential?: CredentialMetadata) => CredentialMetadata,
        run: DeferredRun, signal: AbortSignal) {
        run.pending = pending;
        const late = () => signInPending(req, resource.displayName, pending);
        const deadline = Math.min(pending.expiresAt, deferredDeadline(req) ?? 0);
        const accept = (handoff: IdentityTokenHandoff) => acceptDeferred(req, resource, pending, handoff, checkGrant, run, signal);
        for (;;) {
            if (denialTaken(pending.requestId)) throw deniedForWaiter();
            if (run.expired) throw late();
            const remaining = deadline - now();
            if (remaining <= 0) throw late();
            await stoppableSleep(Math.min(pollMs, remaining), signal);
            await assertNotStopped(signal);
            const handoff = await takeDeferredHandoff(pending.requestId);
            // Taken after the stop watcher aborted this call: not released.
            throwIfAborted(signal);
            if (handoff) return accept(handoff);
            if (denialTaken(pending.requestId)) throw deniedForWaiter();
            // A revoke marker, cancel or tree delete hides the request: stop waiting at once.
            if (store.getRequest) {
                const live = await store.getRequest(pending.requestId);
                throwIfAborted(signal);
                if (!live) throw revoked();
            }
            if (store.findOpenRequest) {
                const open = await store.findOpenRequest(req.rootSessionId, req.resourceKey, req.owner, now());
                throwIfAborted(signal);
                if (open?.requestId !== pending.requestId || open.status !== "pending") {
                    // Answered meanwhile: take the answer if it is still there; otherwise another waiter took it, so stop.
                    const last = open?.requestId === pending.requestId ? await takeDeferredHandoff(pending.requestId) : null;
                    throwIfAborted(signal);
                    if (last) return accept(last);
                    if (denialTaken(pending.requestId)) throw deniedForWaiter();
                    throw late();
                }
            }
        }
    }

    return {
        async getToken(request) {
            // No admission before this process's stop watcher has its baseline (when one is installed): nothing is read.
            assertIdentityTokenStopAdmission();
            const startedAt = now();
            const owner = request?.owner;
            if (!request?.rootSessionId || !request?.sessionId || !owner?.provider || !owner?.subject) {
                throw new IdentitySessionError("User tokens are only available inside an identity session.", IDENTITY_TOKEN_NOT_IDENTITY_TREE, 400);
            }
            const resource = getIdentityTokenResource(resources, request.resourceKey);
            // The complete token configuration is required on every call, before any handoff, stored token or vault use.
            identityTokenConfigFromEnv(env, { providers });
            const provider = providers.get(resource.provider);
            const renewWindowMs = provider.renewWindowSeconds * 1000;
            if (!keyProvider) {
                throw new IdentitySessionError("No identity token key provider is configured.", IDENTITY_TOKEN_KEY_PROVIDER_MISSING, 503);
            }
            // A resource whose scope cannot be bound is refused before any handoff, stored token or vault use.
            identityTokenRequestScope(resource);
            const until = request.deferApprovalUntil;
            const req = {
                ...request,
                owner: { provider: owner.provider, subject: owner.subject },
                deferApprovalUntil: typeof until === "number" && Number.isFinite(until)
                    ? Math.min(until, startedAt + IDENTITY_DEFER_APPROVAL_MAX_WAIT_MS) : undefined,
            };
            const renewalKey = JSON.stringify([req.rootSessionId, req.resourceKey, owner.provider, owner.subject]);
            const expired = () => signInExpired(req.sessionId, resource.displayName);
            // Every token returned, from a handoff or the token store, must name its provider and kind and pass the
            // provider's recheck. A legacy value (no credential metadata) is never decoded: no provider sees it.
            const checkGrant = (payload: string, credential?: CredentialMetadata): CredentialMetadata => {
                const decoded = decodeDelegatedCredential(payload, resource.provider, provider.credentialKinds, credential);
                requireSynchronousPolicyResult(
                    provider.recheck({ issuer: "", subject: req.owner.subject, expiresAt: 0, credential: decoded.credential }),
                );
                return credential!;
            };
            const targetBinding = identityTokenTargetBinding(resource);

            // A deferred call with a deadline is settled by its timer from here on, before the first store operation: a
            // slow renewal read, token-cache read or request write cannot hold the pending answer past the deadline.
            const run: DeferredRun = { expired: false };
            // The whole lookup is registered with the in-flight calls: a stop the watcher applies (or a stop it cannot
            // verify) aborts it wherever it is, and every awaited step below is followed by a check of that abort.
            const lookup = (): ReturnType<IdentityTokenBroker["getToken"]> => asStoppableCall<Awaited<ReturnType<IdentityTokenBroker["getToken"]>>>(request.signal, run, async (signal) => {
                // The operator's stop, before any handoff, stored token or vault use. Its last stop is the one this call
                // is admitted under: a wait refuses once it moves on, and the dispatch check gets it with the lease.
                await admitUnderStop(signal);
                // A silent renewal this broker asked for may have been answered: take that request's handoff only.
                const renewal = pendingRenewals.get(renewalKey);
                if (renewal) {
                    // A renewal asked for another target (its provider, request, audiences or hosts changed since) is never
                    // consumed: its answer stays unused and the stored token is checked as usual.
                    if (renewal.expiresAt <= now() || renewal.targetBinding !== targetBinding) {
                        pendingRenewals.delete(renewalKey);
                    } else {
                        const answered = await store.takeHandoff(renewal.requestId, now());
                        // A renewal answer taken after the stop watcher aborted this call is not released.
                        throwIfAborted(signal);
                        if (answered) {
                            pendingRenewals.delete(renewalKey);
                            if (answered.status === "approved") {
                                try {
                                    return await acceptHandoff(renewal, answered, expired, checkGrant, signal);
                                } catch (err) {
                                    // A store that refuses this release's writes refuses its tokens too: no stored-token fallback.
                                    if ((err as { code?: unknown })?.code === IDENTITY_TOKEN_WRITER_OUTDATED) throw err;
                                    // Nor does an aborted call fall back.
                                    throwIfAborted(signal);
                                    /* otherwise fall back to the stored token */
                                }
                            }
                        }
                    }
                }

                let cached = await store.getStoredToken(req.rootSessionId, req.resourceKey, req.owner);
                throwIfAborted(signal);
                if (cached && (credentialMetadata(cached.envelope) === undefined || cached.envelope.credentialTarget !== targetBinding)) {
                    // A row from before credentials named their provider, or one approved for another target (the provider,
                    // request, audiences or hosts changed since) or for an unrecorded one: it is never opened or served. Only
                    // the version read here is dropped, any renewal is forgotten, and the owner is asked afresh.
                    pendingRenewals.delete(renewalKey);
                    if (typeof store.evictStoredToken === "function" && Number.isSafeInteger(cached.generation)) {
                        await store.evictStoredToken({
                            rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
                            generation: cached.generation as number, envelope: cached.envelope,
                        }).catch(() => false);
                        throwIfAborted(signal);
                    }
                    cached = null;
                }
                if (cached && cached.expiresAt > now()) {
                    const token = await openIdentityToken(keyProvider, tokenBinding(req.rootSessionId, req.resourceKey, req.owner), cached.envelope);
                    throwIfAborted(signal);
                    let credential: CredentialMetadata;
                    try {
                        credential = checkGrant(token, credentialMetadata(cached.envelope));
                    } catch (err) {
                        // A stored grant the current policy refuses is evicted, but only the version read here: a newer
                        // row survives, and outstanding renewals and handoffs of the tree are invalidated with it. A store
                        // that cannot evict conditionally deletes nothing; the refusal still stands.
                        pendingRenewals.delete(renewalKey);
                        if (typeof store.evictStoredToken === "function" && Number.isSafeInteger(cached.generation)) {
                            await store.evictStoredToken({
                                rootSessionId: req.rootSessionId, resource: req.resourceKey, owner: req.owner,
                                generation: cached.generation as number, envelope: cached.envelope,
                            }).catch(() => false);
                        }
                        throw err;
                    }
                    // "Last served" is bookkeeping: a failed stamp never blocks a live token.
                    await store.markStoredTokenServed?.(req.rootSessionId, req.resourceKey, req.owner).catch(() => {});
                    if (cached.expiresAt - now() <= renewWindowMs && !pendingRenewals.has(renewalKey)) {
                        pendingRenewals.set(renewalKey, await requestToken(req, resource, "renewal"));
                    }
                    // The last check before the stored token is released.
                    throwIfAborted(signal);
                    return {
                        token: identitySecret(token),
                        expiresAt: cached.expiresAt + IDENTITY_TOKEN_EXPIRY_SKEW_MS,
                        lease: leaseOf(req.rootSessionId, req.owner, cached.generation, cached.ownerGeneration, signal),
                        ...(credential ? { credential } : {}),
                    };
                }

                if (cached) {
                    // Expired: drop the stale entry (never a newer grant another worker stored meanwhile) and go on as in
                    // a tree that never had one.
                    await store.revokeStoredToken!(req.rootSessionId, req.resourceKey, req.owner, { expiresAtMost: cached.expiresAt });
                    throwIfAborted(signal);
                    pendingRenewals.delete(renewalKey);
                }

                if (req.deferApproval === true) return deferredToken(req, resource, checkGrant, run, signal);
                // A long-lived sign-in request is already open (asked for by a deferred call): take its answer, or answer
                // pending with it. A second prompt is never opened while it is open.
                if (store.findOpenRequest) {
                    const open = await store.findOpenRequest(req.rootSessionId, req.resourceKey, req.owner, now());
                    throwIfAborted(signal);
                    if (open && open.expiresAt - now() > approvalTimeoutMs) {
                        if (open.status !== "answered") return deferredToken(req, resource, checkGrant, run, signal);
                        // Answered: its approval is used when it is still there. A used-up answer leaves this call as any other.
                        const granted = await answeredToken(req, resource, open, checkGrant, run, signal);
                        if (granted) return granted;
                    }
                }
                const pending = await requestToken(req, resource, "approval");
                throwIfAborted(signal);
                try {
                    return await waitForHandoff(pending, () => new IdentitySessionError(
                        `No answer to the ${resource.displayName} access request within ${Math.round(approvalTimeoutMs / 1000)} seconds. `
                        + "The call did not run. The session is waiting on your approval: open it and click \"Retry and ask me\", "
                        + "or send it any message, to ask again.",
                        IDENTITY_TOKEN_APPROVAL_TIMEOUT, 408), checkGrant, signal);
                } catch (err) {
                    if ((err as any)?.code === IDENTITY_TOKEN_APPROVAL_TIMEOUT) await approvalWaiting(req, pending);
                    throw err;
                }
            });
            return req.deferApproval === true ? settleByDeadline(req, resource, run, lookup) : lookup();
        },

        async assertCurrent(lease) {
            const valid = lease && typeof lease === "object"
                && typeof lease.rootSessionId === "string" && lease.rootSessionId
                && typeof lease.owner?.provider === "string" && lease.owner.provider
                && typeof lease.owner?.subject === "string" && lease.owner.subject
                && Number.isSafeInteger(lease.generation) && Number.isSafeInteger(lease.ownerGeneration);
            if (!valid) throw revoked();
            if (typeof rawStore.isCurrent !== "function") throw revoked();
            // Stop support is mandatory here too: a store that cannot read the operator's stop sends nothing. The catalog
            // store reads the flag in the same statement as the generations (isCurrent), so no second read is made.
            if (typeof rawStore.getStop !== "function") throw stopUnreadable();
            // The last stop the call was admitted under: the store refuses it once a stop came since (one statement).
            const admitted = Number.isSafeInteger(lease.lastStopGeneration) ? { lastStopGeneration: lease.lastStopGeneration } : {};
            let current: boolean;
            try {
                current = await rawStore.isCurrent({
                    rootSessionId: lease.rootSessionId, owner: { provider: lease.owner.provider, subject: lease.owner.subject },
                    generation: lease.generation, ownerGeneration: lease.ownerGeneration, ...admitted,
                });
            } catch (err) {
                if ((err as { code?: unknown })?.code === IDENTITY_TOKEN_STOPPED) throw identityTokenStoppedError();
                throw new IdentitySessionError("The identity token store is unavailable.", IDENTITY_TOKEN_STORE_UNAVAILABLE, 503);
            }
            if (current !== true) throw revoked();
        },
    };
}
