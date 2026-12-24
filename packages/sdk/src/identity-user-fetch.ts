/**
 * The user-token transport for application tools in an owner-bound session.
 *
 * A tool that declares `identityCredential: "user"` runs, in an owner-bound session, inside an identity tool context whose
 * `userFetch` is its only way to act as the signed-in user. `userFetch` asks the broker for the session owner's token
 * for one configured audience, attaches it as a bearer header, sends exactly one request and returns the Response.
 * The token never reaches the tool, its result or a log, and there is never a fallback to the deployment's own credentials.
 *
 * The SDK applies only transport hygiene: https only, no userinfo, no redirects (the token is never forwarded), a
 * response size cap and a timeout. Which hosts, paths, methods and parameters a tool may use is the application's
 * own policy, checked by the tool before it calls `userFetch`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Tool } from "@github/copilot-sdk";
import {
    IDENTITY_SIGNIN_EXPIRED, IDENTITY_SIGNIN_PENDING, IDENTITY_TOKEN_APPROVAL_DENIED, IDENTITY_TOKEN_APPROVAL_TIMEOUT, IDENTITY_TOKEN_NOT_IDENTITY_TREE,
    IDENTITY_TOKEN_REVOKED, IDENTITY_TOKEN_STORE_UNAVAILABLE, createIdentityTokenBroker,
} from "./identity-token-broker.js";
import type { IdentityTokenBrokerOptions, IdentityTokenCallDescription, IdentityTokenStore } from "./identity-token-broker.js";
import { IDENTITY_TOKEN_LOGIN_BYPASSES_RLS } from "./identity-token-store.js";
import {
    IDENTITY_TOKEN_STOPPED, IDENTITY_TOKEN_STOP_UNAVAILABLE, assertIdentityTokenStopAdmission, identityTokenStopAbortCode, identityTokenStopAborted,
    trackIdentityTokenCall,
} from "./identity-token-stop.js";
import {
    IDENTITY_TOKEN_KEY_PROVIDER_MISSING, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED, IDENTITY_TOKEN_LIVE_DISABLED, identityTokenConfigFromEnv,
    keyProviderFromEnv,
} from "./identity-token-crypto.js";
import {
    IDENTITY_TOKEN_CLAIMS_REFUSED, IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED, IDENTITY_TOKEN_PROFILE_MISMATCH, IDENTITY_TOKEN_PROFILE_UNCONFIGURED,
    IDENTITY_TOKEN_PROVIDER_UNKNOWN, delegatedCredentialProviders, type DelegatedCredentialRegistry,
    decodeDelegatedCredential,
} from "./identity-credential-provider.js";
import {
    IDENTITY_TOKEN_RESOURCE_UNKNOWN, credentialTargetOf, getIdentityTokenResource, identityTokenResourceForAudience,
    resolveIdentityTokenResources, type IdentityTokenResource,
} from "./identity-token-resources.js";
import { IdentitySessionError, identitySessionsEnabled, registerIdentityOwnerTokenTool, resolveSessionIdentityId, storedIdentityBinding, trustIdentityToolDelegate, trustedIdentityDelegateBinding } from "./identity-sessions.js";
import { identityRegistry } from "./identity-registry.js";
import { registerStampTool } from "./identity-tool-policy.js";
import type { IdentitySecret } from "./identity-secret-redaction.js";
import { identityBaseUrl } from "./identity-base-url.js";
import type { IdentitySendGate } from "./identity-sessions.js";
import {
    IDENTITY_AUDIT_UNAVAILABLE, createIdentityToolAudit, identityAuditWho, identityToolAuditFromEnv, identityToolOutcome,
    type IdentityToolAudit, type IdentityToolAuditMode, type IdentityToolCallStore, type IdentityToolCallTrack,
    type IdentityToolCallWorkflowContext,
} from "./identity-tool-audit.js";

export const IDENTITY_TOKEN_UNAVAILABLE = "IDENTITY_TOKEN_UNAVAILABLE";
export const IDENTITY_TOOL_NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";
/** A delegated call over its per-session rate limit: wait and retry. The message names the retry-after time. Not IDENTITY_TOOL_NOT_SUPPORTED ("never"). */
export const IDENTITY_RATE_LIMITED = "IDENTITY_RATE_LIMITED";
/** A stopped Workflow script run's call: nothing was sent. */
export const IDENTITY_SCRIPT_STOPPED = "IDENTITY_SCRIPT_STOPPED";
export const IDENTITY_DELEGATED_URL_INVALID = "IDENTITY_DELEGATED_URL_INVALID";
export const IDENTITY_DELEGATED_REQUEST_FAILED = "IDENTITY_DELEGATED_REQUEST_FAILED";
export const IDENTITY_DELEGATED_RESPONSE_TOO_LARGE = "IDENTITY_DELEGATED_RESPONSE_TOO_LARGE";
/** The trusted binding of the worker's user-token delegate. */
export const IDENTITY_USER_FETCH_BINDING = "user-fetch-v1";
/** The response cap when the tool names none. */
export const IDENTITY_USER_FETCH_DEFAULT_MAX_RESPONSE_BYTES = 16 * 1_048_576;
export const IDENTITY_USER_FETCH_DEFAULT_TIMEOUT_MS = 60_000;

/** The only broker codes passed on; anything else is IDENTITY_TOKEN_UNAVAILABLE. */
const BROKER_CODES: ReadonlySet<string> = new Set([
    IDENTITY_TOKEN_APPROVAL_TIMEOUT, IDENTITY_TOKEN_APPROVAL_DENIED, IDENTITY_SIGNIN_EXPIRED, IDENTITY_SIGNIN_PENDING, IDENTITY_TOKEN_NOT_IDENTITY_TREE,
    IDENTITY_TOKEN_REVOKED, IDENTITY_TOKEN_STORE_UNAVAILABLE, IDENTITY_TOKEN_LIVE_DISABLED, IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED, IDENTITY_TOKEN_KEY_PROVIDER_MISSING, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED,
    IDENTITY_TOKEN_CLAIMS_REFUSED, IDENTITY_TOKEN_LOGIN_BYPASSES_RLS, IDENTITY_TOKEN_RESOURCE_UNKNOWN,
    IDENTITY_TOKEN_PROVIDER_UNKNOWN, IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED, IDENTITY_TOKEN_STOPPED, IDENTITY_TOKEN_STOP_UNAVAILABLE,
]);

const NEXT_REISSUE = "nothing was sent and the request was cancelled. Ask again, then click Allow when the prompt appears on any portal page.";
const NEXT_RETRY = "wait a minute, then ask again.";
/** Asking an administrator is the only way forward when this worker has no user tokens. */
export const IDENTITY_NEXT_ENABLE_TOKENS = "Next: ask an administrator to turn on user tokens, or use a regular session (it uses the deployment's own credentials, not your sign-in).";

/** One plain next step for the user, per refusal code. */
export function identityTokenNextStep(code: string): string {
    switch (code) {
        case IDENTITY_TOKEN_APPROVAL_TIMEOUT: return `Next: ${NEXT_REISSUE}`;
        case IDENTITY_TOKEN_APPROVAL_DENIED: return "Next: ask again and click Allow if you want to continue.";
        case IDENTITY_SIGNIN_EXPIRED: return "Next: sign in to the portal again, then ask again.";
        case IDENTITY_SIGNIN_PENDING: return "Next: approve the sign-in in the portal when you can, then ask again; the request stays open for hours.";
        case IDENTITY_TOKEN_REVOKED: return "Next: ask again and click Allow to give this session access again.";
        case IDENTITY_TOKEN_STOPPED: return "Next: an administrator has stopped calls made as users; ask again after they resume them.";
        case IDENTITY_TOKEN_STOP_UNAVAILABLE:
            return "Next: this worker could not confirm that calls made as users are allowed; wait a minute, then ask again.";
        case IDENTITY_TOKEN_CLAIMS_REFUSED:
            return "Next: the sign-in returned an application token, not your user token. "
                + "Ask an administrator to fix the sign-in app's configuration, then ask again.";
        case IDENTITY_TOKEN_LIVE_DISABLED:
        case IDENTITY_TOKEN_PROFILE_UNCONFIGURED:
        case IDENTITY_TOKEN_PROFILE_MISMATCH:
        case IDENTITY_TOKEN_KEY_PROVIDER_MISSING:
        case IDENTITY_TOKEN_KEY_PROVIDER_REFUSED:
        case IDENTITY_TOKEN_LOGIN_BYPASSES_RLS:
        case IDENTITY_TOKEN_RESOURCE_UNKNOWN:
        case IDENTITY_TOKEN_PROVIDER_UNKNOWN:
        case IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED:
            return IDENTITY_NEXT_ENABLE_TOKENS;
        default: return `Next: ${NEXT_RETRY}`;
    }
}

/** What the calling tool says about one call. The tool owns this text; the SDK only checks its character set. */
export interface IdentityUserFetchRequest {
    /** The token audience: a configured resource's resource id or one of its audiences. */
    audience: string;
    /** Internal exact target binding. Host relay code sets it to prevent a second audience lookup. */
    resourceKey?: string;
    /** For the approval card and the audit: a route template, a short target and whether the call only reads. */
    describe?: IdentityTokenCallDescription & {
        /** The approval text the owner sees, at most 200 characters. */
        action?: string;
    };
}

export interface IdentityUserFetchInit {
    method?: string;
    headers?: Record<string, string> | Headers;
    body?: string | Uint8Array | null;
    /** Network timeout, applied after the owner's token is available (the first approval can take longer). */
    timeoutMs?: number;
    /** The caller's abort signal. Already aborted: nothing is sent. Aborted later: the request is cancelled. */
    signal?: AbortSignal;
    /** The response is read under this cap; larger answers are refused with IDENTITY_DELEGATED_RESPONSE_TOO_LARGE. */
    maxResponseBytes?: number;
    /** A per-session rate limit for this kind of call, chosen by the tool. */
    rateLimit?: { key?: string; calls: number; windowMs: number };
    /**
     * Do not wait for the owner's approval. Without a usable token the call fails at once with IDENTITY_SIGNIN_PENDING,
     * carrying the approval link, request id and expiry; a later call after approval uses the cached token.
     */
    deferApproval?: boolean;
    /** With deferApproval: first wait until this time (epoch ms; capped by the broker) for the owner's answer. */
    deferApprovalUntil?: number;
    /**
     * The caller's last check, run synchronously after every other check and right before the send, with nothing awaited
     * in between. A throw sends nothing and is rethrown unchanged (a dispatch gate refuses a call whose authorization
     * went stale while the token was read or the owner's approval was awaited).
     */
    assertBeforeSend?: () => void;
}

export type IdentityUserFetch = (
    request: IdentityUserFetchRequest,
    url: string,
    init?: IdentityUserFetchInit,
) => Promise<Response>;

/** Options of one token request: the call it is for (approval card and audit only), the caller's abort, deferred approval. */
export interface IdentityUserGetTokenOptions {
    /** The HTTP method the tool will send with the token (shown on the approval card). */
    method?: string;
    /** The https URL the tool will send the token to (its scheme, host and path are shown on the approval card). */
    url?: string;
    signal?: AbortSignal;
    deferApproval?: boolean;
    deferApprovalUntil?: number;
}

/** An access token in the @azure/identity AccessToken shape. */
export interface IdentityUserAccessToken {
    token: string;
    expiresOnTimestamp: number;
}

/**
 * The owner's bearer token for one configured resource, after every check userFetch makes before it sends: the session is
 * the owner's own owner-bound session, the identity is still registered, the broker's dispatch check passes. The tool sends
 * the request itself. Throws a coded IdentityUserFetchError; never falls back to another identity.
 */
export type IdentityUserGetToken = (request: IdentityUserFetchRequest, options?: IdentityUserGetTokenOptions) => Promise<IdentityUserAccessToken>;

/**
 * What a tool handler sees while it runs in an owner-bound session. Shared through a process-wide symbol so an
 * application can read it without importing the SDK.
 */
export interface IdentityToolContext {
    mode: "user";
    /** The session's registered logical identity (the tree's one identity), resolved from the catalog when the call started. */
    identity?: string;
    /** One way the tool acts as the signed-in user: the SDK attaches the token and sends. Throws a coded error; never falls back. */
    userFetch: IdentityUserFetch;
    /** The other way: the tool gets the owner's token for one configured resource and sends the request itself. */
    getToken?: IdentityUserGetToken;
}

/** A coded refusal. The message is fixed wording: no token, URL argument or upstream text. */
export class IdentityUserFetchError extends Error {
    readonly code: string;
    /** IDENTITY_SIGNIN_PENDING only: the open approval request. */
    approvalUrl?: string;
    requestId?: string;
    expiresAt?: number;
    constructor(code: string, message: string) {
        super(`${code}: ${message}`);
        this.name = "IdentityUserFetchError";
        this.code = code;
    }
}

export const IDENTITY_TOOL_CONTEXT_SYMBOL = Symbol.for("pilotswarm.identityToolContext");

export function identityToolContextStorage(): AsyncLocalStorage<IdentityToolContext> {
    const g = globalThis as any;
    if (!(g[IDENTITY_TOOL_CONTEXT_SYMBOL] instanceof AsyncLocalStorage)) g[IDENTITY_TOOL_CONTEXT_SYMBOL] = new AsyncLocalStorage();
    return g[IDENTITY_TOOL_CONTEXT_SYMBOL];
}

const trustedIdentityToolContexts = new WeakSet<IdentityToolContext>();

/** The user fetch of the identity tool call that runs now (inside a delegate), or null outside one. */
export function currentIdentityUserFetch(): IdentityUserFetch | null {
    const context = identityToolContextStorage().getStore();
    return context && trustedIdentityToolContexts.has(context) ? context.userFetch : null;
}

export interface IdentityTreeInfo {
    mode: string;
    rootSessionId: string | null;
    provider: string | null;
    subject: string | null;
    /** The stored identity name (CMS 0114); absent only from a catalog that does not report it. */
    identity?: string | null;
    /** The tree's provider binding key (CMS 0114): null when none was pinned; absent from a catalog that does not report it. */
    binding?: string | null;
}

/**
 * The session's logical identity, revalidated at every owner-token use: it must resolve now to a registered,
 * owner-bound identity on the owner-token broker. A removed, renamed or re-providered identity refuses.
 */
function ownerTokenIdentityValid(identity: IdentityTreeInfo): boolean {
    // The pinned provider decides: only an owner-bound identity on the owner-token broker, resolved by name and pin.
    const id = resolveSessionIdentityId(identity.identity ?? null, null, storedIdentityBinding(identity));
    const registered = id ? identityRegistry().get(id) : null;
    return Boolean(registered && registered.ownerBound && registered.providerKind === "owner-token-broker");
}

export interface IdentityUserFetchOptions {
    broker: {
        getToken(req: any): Promise<{
            token: string | IdentitySecret;
            expiresAt?: number;
            lease?: unknown;
            credential?: { version: number; provider: string; kind: string };
        }>;
        /** The dispatch check: refuses when a revoke has passed the lease since the token was read. */
        assertCurrent?(lease: unknown): Promise<void>;
    };
    resolveIdentity: (sessionId: string) => Promise<IdentityTreeInfo | null>;
    /** The token resources (PILOTSWARM_IDENTITY_TOKEN_RESOURCES) and the token configuration. */
    env?: Record<string, string | undefined>;
    /** The delegated credential providers the resources name. Defaults to the process registry. */
    providers?: DelegatedCredentialRegistry;
    fetch?: typeof fetch;
    timeoutMs?: number;
    log?: (message: string) => void;
    /** The one writer of identity_tool_calls; null or absent when PILOTSWARM_IDENTITY_TOOL_AUDIT is off. */
    audit?: IdentityToolAudit | null;
}

function invocationSessionId(invocation: any): string {
    const id = invocation?.durableSessionId ?? invocation?.sessionId;
    return typeof id === "string" ? id : "";
}

/** The send gate bound by the host's entry point (a Workflow script step), or null. */
function sendGateOf(invocation: any): IdentitySendGate | null {
    const gate = invocation?.sendGate;
    return gate && typeof gate === "object" ? gate as IdentitySendGate : null;
}

/** Links the caller's stop signal to the request controller until the request is cleaned up. Answers the unlink. */
function linkSendGateStop(gate: IdentitySendGate | null, controller: AbortController): () => void {
    const signal = gate?.signal;
    if (!signal) return () => {};
    const onStop = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onStop, { once: true });
    return () => signal.removeEventListener("abort", onStop);
}

/** Stopped, checked synchronously with nothing awaited between this check and the send. */
function sendGateStopped(gate: IdentitySendGate | null): boolean {
    return gate?.signal?.aborted === true;
}

/** The Workflow script step's context bound by the host's entry point, or null (a chat or agent-step call). */
function workflowContextOf(invocation: any): IdentityToolCallWorkflowContext | null {
    const w = invocation?.identityWorkflow;
    return w && typeof w === "object" && typeof w.runId === "string" && typeof w.nodeExecutionId === "string"
        && Number.isInteger(w.step) ? { runId: w.runId, nodeExecutionId: w.nodeExecutionId, step: w.step } : null;
}

/**
 * One delegated call under the audit. The attempt row is written inside the call, after the identity check and
 * before the token is read (a failed write sends nothing); the row is settled here once the call ends: "ok" for a 2xx
 * answer, HTTP_<status> for another answer, or the error's code. A refusal writes one row with its code.
 */
async function auditedIdentityCall<T>(
    audit: IdentityToolAudit | null | undefined, invocation: any, tool: string, resource: string, rawUrl: unknown,
    resolveIdentity: (sessionId: string) => Promise<IdentityTreeInfo | null>,
    run: (track: IdentityToolCallTrack | null) => Promise<T>,
): Promise<T> {
    if (!audit) return run(null);
    const sessionId = invocationSessionId(invocation);
    const track = audit.track({
        sessionId, tool, resource, baseUrl: identityBaseUrl(rawUrl) || null, workflow: workflowContextOf(invocation),
        resolveOwner: async () => identityAuditWho(sessionId ? await resolveIdentity(sessionId) : null),
    });
    let res: T;
    try {
        res = await run(track);
    } catch (err: any) {
        await track.finish(identityToolOutcome(err?.code));
        throw err;
    }
    await track.finish(res instanceof Response && !res.ok ? `HTTP_${res.status}` : "ok");
    return res;
}

/** The attempt row, before the token is read. */
async function auditAttempt(track: IdentityToolCallTrack | null, identity: IdentityTreeInfo, fail: () => Error): Promise<void> {
    if (!track) return;
    track.identify(identity as any);
    try { await track.attempt(); } catch { throw fail(); }
}


const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const METHOD = /^[A-Z]{1,16}$/;
const RATE_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Headers the tool may not set: the SDK alone attaches the credential, and a method override would hide the real method. */
const REFUSED_HEADERS = ["authorization", "proxy-authorization", "cookie", "x-http-method-override", "x-http-method", "x-method-override"];

function cleanAction(value: unknown, fallback: string): string {
    const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim() : "";
    return text ? text.slice(0, 200) : fallback;
}

/** The authority part of a URL as written, so `https://a@b` or `https://h:443` is seen even when the URL parser normalises it. */
function writtenAuthority(rawUrl: unknown): string {
    return String(rawUrl).replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#\\]/)[0];
}

/**
 * Read a response with a byte cap, chunk by chunk. Past the cap the stream is cancelled and the request aborted; the
 * oversize body is never buffered whole. The result is a new Response with the same status, headers and URL.
 */
async function cappedResponse(res: Response, maxBytes: number, abort: () => void): Promise<Response> {
    const tooLarge = () => new IdentityUserFetchError(IDENTITY_DELEGATED_RESPONSE_TOO_LARGE,
        `The response is larger than ${maxBytes} bytes, so it was not read. Ask for less data, then ask again.`);
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
        abort();
        await res.body?.cancel().catch(() => {});
        throw tooLarge();
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
            let step: ReadableStreamReadResult<Uint8Array>;
            try { step = await reader.read(); } catch {
                throw new IdentityUserFetchError(IDENTITY_DELEGATED_REQUEST_FAILED, "The request did not complete.");
            }
            if (step.done) break;
            total += step.value.byteLength;
            if (total > maxBytes) {
                abort();
                await reader.cancel().catch(() => {});
                throw tooLarge();
            }
            chunks.push(step.value);
        }
    }
    const capped = new Response(res.body ? Buffer.concat(chunks) : null, { status: res.status, statusText: res.statusText, headers: res.headers });
    Object.defineProperty(capped, "url", { value: res.url });
    return capped;
}

/**
 * The one user-token call path. Order of checks, each failing closed before anything is sent: the audience is a
 * configured resource, URL (https, no userinfo, no port in the written authority), headers, caller abort, rate,
 * identity tree, audit attempt, token configuration, broker token, deadline, dispatch check, deadline again. Then
 * exactly one request with the bearer token: no retry, no redirect, no other credential. The approval card and the
 * audit row get the call's base URL and the tool's description only: no query, no body.
 */
export function createIdentityUserFetch(options: IdentityUserFetchOptions)
    : (invocation: any) => IdentityToolContext["userFetch"] {
    return createIdentityUserAccess(options).userFetchFor;
}

/** userFetch and getToken for one invocation, sharing the identity, broker, stop and audit checks. */
export function createIdentityUserAccess(options: IdentityUserFetchOptions): {
    userFetchFor: (invocation: any) => IdentityUserFetch;
    getTokenFor: (invocation: any) => IdentityUserGetToken;
} {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const env = options.env ?? process.env;
    const providers = options.providers ?? delegatedCredentialProviders;
    const log = options.log ?? ((m: string) => console.warn(m));
    const toolNameOf = (invocation: any) => typeof invocation?.toolName === "string" && TOOL_NAME.test(invocation.toolName)
        ? invocation.toolName as string : "unknown";
    const calls = new Map<string, number[]>();
    /** Takes a slot and answers 0, or answers the milliseconds until the oldest slot frees. */
    const takeSlot = (key: string, limit: { calls: number; windowMs: number }): number => {
        const now = Date.now();
        const recent = (calls.get(key) ?? []).filter((t) => now - t < limit.windowMs);
        if (recent.length >= limit.calls) { calls.set(key, recent); return Math.max(1, recent[0] + limit.windowMs - now); }
        recent.push(now);
        calls.set(key, recent);
        if (calls.size > 10_000) calls.delete(calls.keys().next().value as string);
        return 0;
    };
    const Err = IdentityUserFetchError;
    const cancelled = () => new Err(IDENTITY_DELEGATED_REQUEST_FAILED, "The request was cancelled; nothing was sent.");
    /**
     * The stop watcher aborted the request: the operator's stop, or a stop this worker could not verify for too long.
     * It may already have reached the service.
     */
    const stopped = (signal: AbortSignal) => {
        const code = identityTokenStopAbortCode(signal) ?? IDENTITY_TOKEN_STOPPED;
        return new Err(code, code === IDENTITY_TOKEN_STOP_UNAVAILABLE
            ? `The request was cancelled because this worker could not confirm that calls made as users are allowed. ${identityTokenNextStep(code)}`
            : `The request was cancelled because calls made as users were stopped. ${identityTokenNextStep(code)}`);
    };
    const unavailable = (label: string, code: string) => new Err(code,
        `Your ${label} token is not available, and an owner-bound session never uses the deployment's own credentials; nothing was sent. ${identityTokenNextStep(code)}`);
    const expired = (label: string) => new Err(IDENTITY_SIGNIN_EXPIRED,
        `Your ${label} token has expired; nothing was sent. ${identityTokenNextStep(IDENTITY_SIGNIN_EXPIRED)}`);
    const signInPending = (label: string, err: any) => {
        const expiresAt = Number.isFinite(err?.expiresAt) ? Number(err.expiresAt) : undefined;
        const approvalUrl = typeof err?.approvalUrl === "string" && /^https:\/\/[^\s]+$/.test(err.approvalUrl) ? err.approvalUrl : undefined;
        const where = approvalUrl ? `Approve it here: ${approvalUrl}` : "Open this session in the portal to approve it.";
        const until = expiresAt ? ` The request stays open until ${new Date(expiresAt).toISOString()}.` : "";
        const e = new Err(IDENTITY_SIGNIN_PENDING,
            `Sign-in to ${label} is pending; nothing was sent. ${where}${until} After you approve, the next call runs with your sign-in.`);
        if (approvalUrl) e.approvalUrl = approvalUrl;
        if (typeof err?.requestId === "string") e.requestId = err.requestId;
        if (expiresAt) e.expiresAt = expiresAt;
        return e;
    };
    const resourceFor = (request: IdentityUserFetchRequest): IdentityTokenResource => {
        try {
            const resources = resolveIdentityTokenResources(env, { providers });
            if (typeof request?.resourceKey === "string") {
                const exact = getIdentityTokenResource(resources, request.resourceKey);
                if (exact.resource !== request.audience && !exact.audiences.includes(request.audience)) {
                    throw new IdentitySessionError("The audience does not match the bound credential resource.", IDENTITY_TOKEN_RESOURCE_UNKNOWN, 400);
                }
                return exact;
            }
            return identityTokenResourceForAudience(resources, request?.audience);
        } catch (err: any) {
            const code = err?.code === IDENTITY_TOKEN_RESOURCE_UNKNOWN ? IDENTITY_TOKEN_RESOURCE_UNKNOWN : IDENTITY_TOKEN_PROFILE_UNCONFIGURED;
            throw new Err(code, `This deployment has no user-token resource for that audience; nothing was sent. ${IDENTITY_NEXT_ENABLE_TOKENS}`);
        }
    };
    const once = async (invocation: any, track: IdentityToolCallTrack | null, resource: IdentityTokenResource,
        request: IdentityUserFetchRequest, rawUrl: string, init: IdentityUserFetchInit): Promise<Response> => {
        const sessionId = invocationSessionId(invocation);
        const gate = sendGateOf(invocation);
        const toolName = toolNameOf(invocation);
        const label = resource.displayName;
        let url: URL | null = null;
        try { url = new URL(String(rawUrl)); } catch { url = null; }
        if (!url || url.protocol !== "https:" || url.username || url.password || url.port !== "" || /[:@]/.test(writtenAuthority(rawUrl))) {
            throw new Err(IDENTITY_DELEGATED_URL_INVALID, "The URL must be https, with no user name, password or port; nothing was sent.");
        }
        const method = String(init.method ?? "GET").toUpperCase();
        if (!METHOD.test(method)) throw new Err(IDENTITY_TOOL_NOT_SUPPORTED, "The request method is not valid; nothing was sent.");
        let headers: Headers;
        try { headers = new Headers(init.headers as any); } catch {
            throw new Err(IDENTITY_TOOL_NOT_SUPPORTED, "The request headers are not valid; nothing was sent.");
        }
        if (REFUSED_HEADERS.some((name) => headers.has(name))) {
            throw new Err(IDENTITY_TOOL_NOT_SUPPORTED, "A credential, cookie or method override header is not supported in an owner-bound session; nothing was sent.");
        }
        const maxBytes = typeof init.maxResponseBytes === "number" && init.maxResponseBytes > 0
            ? Math.min(init.maxResponseBytes, IDENTITY_USER_FETCH_DEFAULT_MAX_RESPONSE_BYTES) : IDENTITY_USER_FETCH_DEFAULT_MAX_RESPONSE_BYTES;
        if (init.signal?.aborted) throw cancelled();
        const rate = init.rateLimit;
        if (rate && Number.isInteger(rate.calls) && rate.calls > 0 && Number.isFinite(rate.windowMs) && rate.windowMs > 0) {
            const key = `${sessionId}\u0000${toolName}\u0000${typeof rate.key === "string" && RATE_KEY.test(rate.key) ? rate.key : ""}`;
            const waitMs = takeSlot(key, rate);
            if (waitMs > 0) {
                const retryAfterSeconds = Math.ceil(waitMs / 1000);
                throw Object.assign(new Err(IDENTITY_RATE_LIMITED, `Too many calls: at most ${rate.calls} in ${Math.round(rate.windowMs / 1000)} seconds `
                    + `in one session. Retry after ${retryAfterSeconds} seconds; nothing was sent.`), { retryAfterSeconds });
            }
        }
        const identity = sessionId ? await options.resolveIdentity(sessionId).catch(() => null) : null;
        if (!identity || !identity.rootSessionId || !identity.provider || !identity.subject
            || !ownerTokenIdentityValid(identity)) {
            throw new Err(IDENTITY_TOKEN_NOT_IDENTITY_TREE, "The owner's token is only used in the owner's own owner-bound session; nothing was sent.");
        }
        await auditAttempt(track, identity, () => new Err(IDENTITY_AUDIT_UNAVAILABLE, "The call's audit record could not be written; nothing was sent."));
        // The complete token configuration is checked again at every call, before the broker opens anything.
        try { identityTokenConfigFromEnv(env, { providers }); } catch (err: any) {
            const code = typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_KEY_PROVIDER_REFUSED;
            throw new Err(code, `User tokens are not configured on this worker; nothing was sent. ${IDENTITY_NEXT_ENABLE_TOKENS}`);
        }
        const { action, ...describe } = request.describe ?? {};
        // Admission. Refused before any credential read while this process's stop watcher has no baseline yet.
        try { assertIdentityTokenStopAdmission(); } catch (err: any) {
            throw unavailable(label, err?.code === IDENTITY_TOKEN_STOP_UNAVAILABLE ? IDENTITY_TOKEN_STOP_UNAVAILABLE : IDENTITY_TOKEN_UNAVAILABLE);
        }
        // One registration with the process's in-flight calls, from admission until the response body is read or the call
        // fails: the broker's credential application runs on it too (its signal is passed in), so an operator stop seen
        // by the watcher at any point aborts this one controller.
        const controller = new AbortController();
        const untrack = trackIdentityTokenCall(controller);
        /** A refusal before the request's own cleanup is set up: the registration is released with it. */
        const refuse = (err: Error): Error => { untrack(); return err; };
        let token: string | IdentitySecret;
        let expiresAt: number | undefined;
        let lease: unknown;
        let credentialMetadata: { version: number; provider: string; kind: string } | undefined;
        try {
            ({ token, expiresAt, lease, credential: credentialMetadata } = await options.broker.getToken({
                sessionId,
                rootSessionId: identity.rootSessionId,
                owner: { provider: identity.provider, subject: identity.subject },
                resourceKey: resource.key,
                action: cleanAction(action, `Use ${label} with your sign-in (${toolName} ${method})`),
                agent: typeof invocation?.agent === "string" ? invocation.agent : "",
                call: { toolName, httpMethod: method, httpPath: url.pathname, url: url.href, describe },
                ...(init.deferApproval === true ? { deferApproval: true,
                    ...(init.deferApprovalUntil !== undefined ? { deferApprovalUntil: init.deferApprovalUntil } : {}) } : {}),
                signal: controller.signal,
            }));
        } catch (err: any) {
            if (err?.code === IDENTITY_SIGNIN_PENDING) throw refuse(signInPending(label, err));
            throw refuse(unavailable(label, typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE));
        }
        if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw refuse(expired(label));
        // The owning provider attaches the credential; the caller never sees it.
        try {
            const provider = providers.get(resource.provider);
            const decoded = decodeDelegatedCredential(
                typeof token === "string" ? token : token.reveal(),
                resource.provider,
                provider.credentialKinds,
                credentialMetadata,
            );
            const credential = decoded.credential;
            const applied = await provider.apply(new Request(url.href, { headers }), credential, credentialTargetOf(resource, [url.host]));
            headers = new Headers(applied.headers);
        } catch (err: any) {
            throw refuse(unavailable(label, typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE));
        }
        // The caller may have aborted while the owner's token was being fetched.
        if (init.signal?.aborted) throw refuse(cancelled());
        const timeoutMs = typeof init.timeoutMs === "number" && init.timeoutMs > 0 ? init.timeoutMs : (options.timeoutMs ?? IDENTITY_USER_FETCH_DEFAULT_TIMEOUT_MS);
        // Register the abort listener and the timeout before the awaited check, so an abort during the check is seen.
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const onCallerAbort = () => controller.abort();
        init.signal?.addEventListener("abort", onCallerAbort, { once: true });
        const unlinkStop = linkSendGateStop(gate, controller);
        const release = () => {
            clearTimeout(timer);
            init.signal?.removeEventListener("abort", onCallerAbort);
            unlinkStop();
            untrack();
        };
        // The last step before dispatch: a revoke that committed while the token was read or decrypted stops the call, and
        // so does a stop that came since the call was admitted (the lease names the last stop it was admitted under).
        // Accepted best effort: a call is refused if its generation check sees the committed revoke. A call whose
        // check used an earlier snapshot may still be sent after the revoke commits. The window has no guaranteed duration.
        try {
            if (typeof options.broker.assertCurrent !== "function") {
                throw Object.assign(new Error("no dispatch check"), { code: IDENTITY_TOKEN_UNAVAILABLE });
            }
            await options.broker.assertCurrent(lease);
        } catch (err: any) {
            release();
            throw unavailable(label, typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE);
        }
        // The asking session is read again: it must still be live, in the same tree, bound to the same owner and to the
        // same registered owner-bound identity. A session deleted or changed since admission sends nothing.
        let now: IdentityTreeInfo | null = null;
        try { now = await options.resolveIdentity(sessionId); } catch { now = null; }
        if (!now || now.rootSessionId !== identity.rootSessionId || (now.binding ?? null) !== (identity.binding ?? null) || now.provider !== identity.provider
            || now.subject !== identity.subject || (now.identity ?? null) !== (identity.identity ?? null) || !ownerTokenIdentityValid(now)) {
            release();
            throw new Err(IDENTITY_TOKEN_NOT_IDENTITY_TREE, "The owner's token is only used in the owner's own owner-bound session; nothing was sent.");
        }
        // From here to the send nothing is awaited. A stopped run sends nothing.
        if (sendGateStopped(gate)) {
            release();
            throw new Err(IDENTITY_SCRIPT_STOPPED, "The call was stopped; nothing was sent.");
        }
        // An abort, timeout or operator stop during the credential application or the checks: nothing is sent.
        if (controller.signal.aborted) {
            release();
            throw identityTokenStopAborted(controller.signal)
                ? unavailable(label, identityTokenStopAbortCode(controller.signal) ?? IDENTITY_TOKEN_STOPPED) : cancelled();
        }
        // The dispatch check can wait; a token that expired meanwhile is not sent.
        if (expiresAt <= Date.now()) {
            release();
            throw expired(label);
        }
        if (typeof init.assertBeforeSend === "function") {
            try { init.assertBeforeSend(); } catch (err) { release(); throw err; }
        }
        let res: Response;
        if (gate) gate.state = "dispatched";
        track?.dispatched();
        try {
            const body = init.body ?? undefined;
            res = await fetchImpl(url.toString(), body !== undefined
                ? { method, headers, body: body as any, signal: controller.signal, redirect: "error" }
                : { method, headers, signal: controller.signal, redirect: "error" });
        } catch {
            release();
            if (identityTokenStopAborted(controller.signal)) throw stopped(controller.signal);
            throw new Err(IDENTITY_DELEGATED_REQUEST_FAILED, `The ${label} request did not complete.`);
        }
        if (gate) gate.state = "answered";
        track?.answered();
        // The body is read here under the cap, with the timeout and the caller's abort still in force.
        try {
            res = await cappedResponse(res, maxBytes, () => controller.abort());
            // A stop that came while the body was read: the answer is not handed on, even when the read completed.
            if (identityTokenStopAborted(controller.signal)) throw stopped(controller.signal);
        } catch (err) {
            if (identityTokenStopAborted(controller.signal)) throw stopped(controller.signal);
            throw err;
        } finally {
            release();
        }
        // Audit, server side only: which identity answered. No token, URL argument or body.
        log(`[identity] ${toolName} identity=user-delegated resource=${resource.key} session=${sessionId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64)} status=${res.status}`);
        return res;
    };
    /** The token path: the same checks as a send, up to and including the dispatch check, then the bearer token itself. */
    const tokenOnce = async (invocation: any, track: IdentityToolCallTrack | null, resource: IdentityTokenResource,
        request: IdentityUserFetchRequest, opts: IdentityUserGetTokenOptions): Promise<IdentityUserAccessToken> => {
        const sessionId = invocationSessionId(invocation);
        const gate = sendGateOf(invocation);
        const toolName = toolNameOf(invocation);
        const label = resource.displayName;
        const method = String(opts.method ?? "GET").toUpperCase();
        if (!METHOD.test(method)) throw new Err(IDENTITY_TOOL_NOT_SUPPORTED, "The request method is not valid; nothing was sent.");
        let url: URL | null = null;
        if (opts.url !== undefined) {
            try { url = new URL(String(opts.url)); } catch { url = null; }
            if (!url || url.protocol !== "https:" || url.username || url.password) {
                throw new Err(IDENTITY_DELEGATED_URL_INVALID, "The URL must be https, with no user name or password; nothing was sent.");
            }
        }
        if (opts.signal?.aborted) throw cancelled();
        const identity = sessionId ? await options.resolveIdentity(sessionId).catch(() => null) : null;
        if (!identity || !identity.rootSessionId || !identity.provider || !identity.subject
            || !ownerTokenIdentityValid(identity)) {
            throw new Err(IDENTITY_TOKEN_NOT_IDENTITY_TREE, "The owner's token is only used in the owner's own owner-bound session; nothing was sent.");
        }
        await auditAttempt(track, identity, () => new Err(IDENTITY_AUDIT_UNAVAILABLE, "The call's audit record could not be written; nothing was sent."));
        try { identityTokenConfigFromEnv(env, { providers }); } catch (err: any) {
            const code = typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_KEY_PROVIDER_REFUSED;
            throw new Err(code, `User tokens are not configured on this worker; nothing was sent. ${IDENTITY_NEXT_ENABLE_TOKENS}`);
        }
        const { action, ...describe } = request.describe ?? {};
        try { assertIdentityTokenStopAdmission(); } catch (err: any) {
            throw unavailable(label, err?.code === IDENTITY_TOKEN_STOP_UNAVAILABLE ? IDENTITY_TOKEN_STOP_UNAVAILABLE : IDENTITY_TOKEN_UNAVAILABLE);
        }
        const controller = new AbortController();
        const untrack = trackIdentityTokenCall(controller);
        const onCallerAbort = () => controller.abort();
        opts.signal?.addEventListener("abort", onCallerAbort, { once: true });
        const unlinkStop = linkSendGateStop(gate, controller);
        try {
            let token: string | IdentitySecret;
            let expiresAt: number | undefined;
            let lease: unknown;
            let credentialMetadata: { version: number; provider: string; kind: string } | undefined;
            try {
                ({ token, expiresAt, lease, credential: credentialMetadata } = await options.broker.getToken({
                    sessionId,
                    rootSessionId: identity.rootSessionId,
                    owner: { provider: identity.provider, subject: identity.subject },
                    resourceKey: resource.key,
                    action: cleanAction(action, `Use ${label} with your sign-in (${toolName} ${method})`),
                    agent: typeof invocation?.agent === "string" ? invocation.agent : "",
                    call: { toolName, httpMethod: method, httpPath: url?.pathname ?? "", url: url?.href ?? "", describe },
                    ...(opts.deferApproval === true ? { deferApproval: true,
                        ...(opts.deferApprovalUntil !== undefined ? { deferApprovalUntil: opts.deferApprovalUntil } : {}) } : {}),
                    signal: controller.signal,
                }));
            } catch (err: any) {
                if (err?.code === IDENTITY_SIGNIN_PENDING) throw signInPending(label, err);
                throw unavailable(label, typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE);
            }
            if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw expired(label);
            let bearer: string;
            try {
                const provider = providers.get(resource.provider);
                const { credential } = decodeDelegatedCredential(typeof token === "string" ? token : token.reveal(), resource.provider,
                    provider.credentialKinds, credentialMetadata);
                const value = (credential as { kind?: unknown; token?: unknown });
                if (value.kind !== "bearer" || typeof value.token !== "string" || !value.token) throw new Error("not a bearer credential");
                bearer = value.token;
            } catch (err: any) {
                throw unavailable(label, typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE);
            }
            try {
                if (typeof options.broker.assertCurrent !== "function") {
                    throw Object.assign(new Error("no dispatch check"), { code: IDENTITY_TOKEN_UNAVAILABLE });
                }
                await options.broker.assertCurrent(lease);
            } catch (err: any) {
                throw unavailable(label, typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE);
            }
            let now: IdentityTreeInfo | null = null;
            try { now = await options.resolveIdentity(sessionId); } catch { now = null; }
            if (!now || now.rootSessionId !== identity.rootSessionId || (now.binding ?? null) !== (identity.binding ?? null) || now.provider !== identity.provider
                || now.subject !== identity.subject || (now.identity ?? null) !== (identity.identity ?? null) || !ownerTokenIdentityValid(now)) {
                throw new Err(IDENTITY_TOKEN_NOT_IDENTITY_TREE, "The owner's token is only used in the owner's own owner-bound session; nothing was sent.");
            }
            if (sendGateStopped(gate)) throw new Err(IDENTITY_SCRIPT_STOPPED, "The call was stopped; nothing was sent.");
            if (controller.signal.aborted) {
                throw identityTokenStopAborted(controller.signal)
                    ? unavailable(label, identityTokenStopAbortCode(controller.signal) ?? IDENTITY_TOKEN_STOPPED) : cancelled();
            }
            if (expiresAt <= Date.now()) throw expired(label);
            track?.dispatched();
            track?.answered();
            log(`[identity] ${toolName} identity=user-delegated resource=${resource.key} session=${sessionId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64)} token=issued`);
            return { token: bearer, expiresOnTimestamp: expiresAt };
        } finally {
            opts.signal?.removeEventListener("abort", onCallerAbort);
            unlinkStop();
            untrack();
        }
    };
    return {
        userFetchFor: (invocation: any) => async (request: IdentityUserFetchRequest, rawUrl: string, init: IdentityUserFetchInit = {}) => {
            const resource = resourceFor(request);
            return auditedIdentityCall(options.audit, invocation, toolNameOf(invocation), resource.key, rawUrl, options.resolveIdentity,
                (track) => once(invocation, track, resource, request, rawUrl, init));
        },
        getTokenFor: (invocation: any) => async (request: IdentityUserFetchRequest, opts: IdentityUserGetTokenOptions = {}) => {
            const resource = resourceFor(request);
            return auditedIdentityCall(options.audit, invocation, toolNameOf(invocation), resource.key, opts.url ?? "", options.resolveIdentity,
                (track) => tokenOnce(invocation, track, resource, request, opts));
        },
    };
}

export interface IdentityTokenToolsCatalog {
    identityTokenStore?(): IdentityTokenStore;
    recordEvents(sessionId: string, events: { eventType: string; data: unknown }[]): Promise<void>;
    getSessionIdentity(sessionId: string): Promise<IdentityTreeInfo | null>;
    /** Required when PILOTSWARM_IDENTITY_TOOL_AUDIT is on (migration 0114). */
    identityToolCallStore?(): IdentityToolCallStore;
}

/** Wraps a tool handler so it runs with the owner's `userFetch`. Created only by createIdentityUserDelegation. */
export type IdentityToolDelegate = (
    handler: (args: any, invocation: any) => any,
    durableSessionId?: string,
    /**
     * sendGate: a Workflow script step's stop signal and send state; workflow: its run, node execution and step for the
     * audit row. Both are bound only by the host's entry point.
     */
    opts?: { sendGate?: IdentitySendGate; workflow?: IdentityToolCallWorkflowContext; toolName?: string },
) => (args: any, invocation: any) => Promise<any>;

export interface IdentityUserDelegation {
    delegate: IdentityToolDelegate;
    /** The one writer of identity_tool_calls, or null when the setting is off. */
    audit?: IdentityToolAudit | null;
}

/**
 * The worker's user-token delegation. Every setting must be present: the identity flag, a catalog with the token
 * store, valid token resources and an admitted key provider. Anything missing or refused answers null (the refusal is
 * logged by code), and an owner-bound session then refuses every user-credential tool; there is never a cluster-identity path.
 */
export function createIdentityUserDelegation(options: {
    catalog: IdentityTokenToolsCatalog | null | undefined;
    env?: Record<string, string | undefined>;
    /** The delegated credential providers the resources name. Defaults to the process registry. */
    providers?: DelegatedCredentialRegistry;
    log?: (message: string) => void;
    fetch?: typeof fetch;
    brokerOptions?: Partial<Pick<IdentityTokenBrokerOptions, "now" | "sleep" | "pollMs" | "approvalTimeoutMs" | "onSignInExpired" | "onApprovalWaiting">>;
    /** PILOTSWARM_IDENTITY_TOOL_AUDIT as the worker resolved it; read from env when absent (a malformed value throws). */
    toolAudit?: IdentityToolAuditMode;
    /** A broker in place of the worker's own (for a deployment with its own token endpoint). */
    broker?: IdentityUserFetchOptions["broker"];
}): IdentityUserDelegation | null {
    const env = options.env ?? process.env;
    const providers = options.providers ?? delegatedCredentialProviders;
    const auditMode = options.toolAudit ?? identityToolAuditFromEnv(env);
    const catalog = options.catalog;
    if (!identitySessionsEnabled(env) || !catalog || typeof catalog.identityTokenStore !== "function") return null;
    const log = options.log ?? ((message: string) => console.warn(message));
    let keyProvider;
    let resources;
    try {
        keyProvider = keyProviderFromEnv(env, { providers });
        resources = resolveIdentityTokenResources(env, { providers });
    } catch (err: any) {
        // A fixed code only; no upstream message reaches the log.
        const code = typeof err?.code === "string" && /^IDENTITY_[A-Z_]{1,64}$/.test(err.code) ? err.code : IDENTITY_TOKEN_KEY_PROVIDER_REFUSED;
        log(`[identity] user-token delegation not enabled: ${code}`);
        return null;
    }
    if (!keyProvider) {
        log("[identity] user-token delegation not enabled: no identity token key provider is configured.");
        return null;
    }
    if (Object.keys(resources).length === 0) {
        log("[identity] user-token delegation not enabled: no token resource is configured.");
        return null;
    }
    const broker = options.broker ?? createIdentityTokenBroker({
        ...(options.brokerOptions ?? {}),
        store: catalog.identityTokenStore(),
        keyProvider,
        resources,
        providers,
        recordEvent: (sessionId, event) => catalog.recordEvents(sessionId, [event]),
        env,
    });
    // One writer for every delegated call; none when the setting is off.
    let audit: IdentityToolAudit | null = null;
    if (auditMode === "on") {
        const store = (catalog as IdentityTokenToolsCatalog).identityToolCallStore?.();
        if (!store) {
            log(`[identity] user-token delegation not enabled: ${IDENTITY_AUDIT_UNAVAILABLE} (the tool-call audit is on but this catalog has no audit table).`);
            return null;
        }
        audit = createIdentityToolAudit(store);
    }
    const { userFetchFor, getTokenFor } = createIdentityUserAccess({
        broker,
        audit,
        resolveIdentity: (sessionId) => catalog.getSessionIdentity(sessionId),
        env,
        providers,
        log,
        ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const storage = identityToolContextStorage();
    const delegate: IdentityToolDelegate = (handler, durableSessionId, opts) => async (args, invocation) => {
        // The gate, the Workflow context and the tool name come only from the host's entry point, never from the invocation.
        const bound: any = { ...(invocation ?? {}), sendGate: opts?.sendGate, identityWorkflow: opts?.workflow };
        if (typeof opts?.toolName === "string") bound.toolName = opts.toolName;
        if (durableSessionId) bound.durableSessionId = durableSessionId;
        // The tree's logical identity, for a tool that selects its credential by identity (getCredential(identity)).
        let logical: string | undefined;
        try {
            const stored = bound.durableSessionId ? await catalog.getSessionIdentity(bound.durableSessionId) : null;
            logical = stored ? resolveSessionIdentityId(stored.identity ?? null, stored.mode, storedIdentityBinding(stored)) ?? undefined : undefined;
        } catch { logical = undefined; }
        const identity = Object.freeze({ mode: "user" as const, ...(logical ? { identity: logical } : {}),
            userFetch: userFetchFor(bound), getToken: getTokenFor(bound) });
        const context = identity as IdentityToolContext;
        trustedIdentityToolContexts.add(context);
        return storage.run(context, () => handler(args, { ...(invocation ?? {}), identity }));
    };
    trustIdentityToolDelegate(delegate, IDENTITY_USER_FETCH_BINDING);
    return { delegate, audit };
}

/**
 * Attach the delegation to the statically registered tools that declare `identityCredential: "user"` (a tool that
 * declares "stamp" is recorded as a stamp tool). Such a tool
 * becomes an owner-token tool even on a worker without a delegation, so an owner-bound session offers it and refuses it
 * with a clear message. A tool without the declaration gets nothing. A second tool with the same name in one batch
 * gets nothing, and a name that already has another credential class never becomes a user tool.
 */
export function attachIdentityToolDelegates(tools: Iterable<Tool<any>>, delegation: IdentityUserDelegation | null): number {
    let attached = 0;
    const seen = new Set<string>();
    for (const tool of tools) {
        const t = tool as any;
        if (t?.identityCredential === "stamp" && typeof t.name === "string") registerStampTool(t.name);
        if (t?.identityCredential !== "user" || !registerIdentityOwnerTokenTool(t.name)) continue;
        if (seen.has(t.name)) {
            delete t.identityDelegate;
            continue;
        }
        seen.add(t.name);
        const delegate = delegation?.delegate;
        if (delegate && trustedIdentityDelegateBinding(delegate) === IDENTITY_USER_FETCH_BINDING) {
            const name = t.name;
            // The tool's own name is bound into every invocation, for the approval card, the audit and the rate limit.
            const bound: IdentityToolDelegate = (handler, durableSessionId, opts) => delegate(handler, durableSessionId, { ...(opts ?? {}), toolName: name });
            trustIdentityToolDelegate(bound, IDENTITY_USER_FETCH_BINDING);
            t.identityDelegate = bound;
            attached++;
        }
    }
    return attached;
}
