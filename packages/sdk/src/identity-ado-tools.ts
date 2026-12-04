/**
 * The user-token path for the application's own `ado_rest` tool.
 *
 * There is no separate identity-only tool. In a Run-as-me (identity) session the
 * worker runs the registered `ado_rest` handler inside an identity tool context
 * whose `adoFetch` is the only way it can reach Azure DevOps: it asks the broker
 * for the session owner's token, sends one GET to the pinned organization, and
 * returns ADO's Response unchanged. It never falls back to the cluster managed
 * identity; a missing or refused token throws a coded error and nothing is sent.
 * The token never reaches the tool, its result or a log. A regular session never
 * enters this path.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Tool } from "@github/copilot-sdk";
import {
    IDENTITY_SIGNIN_EXPIRED, IDENTITY_TOKEN_APPROVAL_DENIED, IDENTITY_TOKEN_APPROVAL_TIMEOUT, IDENTITY_TOKEN_NOT_IDENTITY_TREE,
    IDENTITY_TOKEN_REVOKED, IDENTITY_TOKEN_STORE_UNAVAILABLE, createIdentityTokenBroker,
} from "./identity-token-broker.js";
import type { IdentityTokenBrokerOptions, IdentityTokenStore } from "./identity-token-broker.js";
import {
    IDENTITY_TOKEN_KEY_PROVIDER_MISSING, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED, IDENTITY_TOKEN_LIVE_DISABLED, identityTokenConfigFromEnv,
    keyProviderFromEnv,
} from "./identity-token-crypto.js";
import {
    IDENTITY_ADO_ORGANIZATION_ENV, IDENTITY_ADO_ORGANIZATION_INVALID, IDENTITY_ADO_PROFILE, IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED, identityAdoOrganization,
} from "./identity-token-profile.js";
import { resolveIdentityTokenResources } from "./identity-token-resources.js";
import { identitySessionsEnabled, trustIdentityToolDelegate } from "./identity-sessions.js";
import type { IdentitySecret } from "./identity-secret-redaction.js";


/** The application tool that acts as the session owner in a Run-as-me session (same name and parameters everywhere). */
export const ADO_REST_TOOL = "ado_rest";
/** A registered tool that sets `identityDelegation` to this value runs its Azure DevOps calls through `adoFetch`. */
export const IDENTITY_ADO_FETCH_DELEGATION = "ado-fetch-v1";
export { IDENTITY_ADO_ORGANIZATION_ENV, IDENTITY_ADO_ORGANIZATION_INVALID };
export const IDENTITY_TOKEN_UNAVAILABLE = "IDENTITY_TOKEN_UNAVAILABLE";
export const IDENTITY_ADO_REQUEST_FAILED = "IDENTITY_ADO_REQUEST_FAILED";
export const IDENTITY_TOOL_NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";

/** The only broker codes passed on; anything else is IDENTITY_TOKEN_UNAVAILABLE. */
const BROKER_CODES: ReadonlySet<string> = new Set([
    IDENTITY_TOKEN_APPROVAL_TIMEOUT, IDENTITY_TOKEN_APPROVAL_DENIED, IDENTITY_SIGNIN_EXPIRED, IDENTITY_TOKEN_NOT_IDENTITY_TREE,
    IDENTITY_TOKEN_REVOKED, IDENTITY_TOKEN_STORE_UNAVAILABLE, IDENTITY_TOKEN_LIVE_DISABLED, IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED, IDENTITY_TOKEN_KEY_PROVIDER_MISSING, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED,
    IDENTITY_ADO_ORGANIZATION_INVALID,
]);

const NEXT_REISSUE = "nothing was sent and the request was cancelled. Ask again, then click Allow when the prompt appears on any portal page.";
const NEXT_RETRY = "wait a minute, then ask again.";
/** Asking an administrator is the only way forward when this worker has no user tokens. */
export const IDENTITY_NEXT_ENABLE_TOKENS = "Next: ask an administrator to turn on user tokens, or use a regular session (it runs as the cluster identity, not as you).";

/** One plain next step for the user, per refusal code. */
export function identityTokenNextStep(code: string): string {
    switch (code) {
        case IDENTITY_TOKEN_APPROVAL_TIMEOUT: return `Next: ${NEXT_REISSUE}`;
        case IDENTITY_TOKEN_APPROVAL_DENIED: return "Next: ask again and click Allow if you want to continue.";
        case IDENTITY_SIGNIN_EXPIRED: return "Next: sign in to the portal again, then ask again.";
        case IDENTITY_TOKEN_REVOKED: return "Next: ask again and click Allow to give this session access again.";
        case IDENTITY_TOKEN_LIVE_DISABLED:
        case IDENTITY_TOKEN_PROFILE_UNCONFIGURED:
        case IDENTITY_TOKEN_PROFILE_MISMATCH:
        case IDENTITY_TOKEN_KEY_PROVIDER_MISSING:
        case IDENTITY_TOKEN_KEY_PROVIDER_REFUSED:
        case IDENTITY_ADO_ORGANIZATION_INVALID:
            return IDENTITY_NEXT_ENABLE_TOKENS;
        default: return `Next: ${NEXT_RETRY}`;
    }
}

/** The approval text the owner sees the first time (fixed: no tool argument reaches the prompt). */
export const IDENTITY_ADO_ACTION = "Read Azure DevOps as you (ado_rest GET)";

export function identityAdoConnectionDataUrl(organization: string): string {
    return `${IDENTITY_ADO_PROFILE.adoOrigin}/${organization}/_apis/connectionData`;
}

/**
 * What a tool handler sees while it runs in a Run-as-me session. Shared through a
 * process-wide symbol so an application can read it without importing the SDK.
 */
export interface IdentityToolContext {
    mode: "user";
    /** The only Azure DevOps transport in a Run-as-me session. Throws a coded error; never falls back. */
    adoFetch: (url: string, init?: IdentityAdoFetchInit) => Promise<Response>;
}

export interface IdentityAdoFetchInit {
    method?: string;
    headers?: Record<string, string> | Headers;
    /** Network timeout, applied after the owner's token is available (the first approval can take longer). */
    timeoutMs?: number;
    /** The caller's abort signal. Already aborted: nothing is sent. Aborted later: the request is cancelled. */
    signal?: AbortSignal;
}

export const IDENTITY_TOOL_CONTEXT_SYMBOL = Symbol.for("pilotswarm.identityToolContext");

export function identityToolContextStorage(): AsyncLocalStorage<IdentityToolContext> {
    const g = globalThis as any;
    if (!(g[IDENTITY_TOOL_CONTEXT_SYMBOL] instanceof AsyncLocalStorage)) g[IDENTITY_TOOL_CONTEXT_SYMBOL] = new AsyncLocalStorage();
    return g[IDENTITY_TOOL_CONTEXT_SYMBOL];
}

export interface IdentityTreeInfo {
    mode: string;
    rootSessionId: string | null;
    provider: string | null;
    subject: string | null;
}

export interface IdentityAdoFetchOptions {
    broker: {
        getToken(req: any): Promise<{ token: string | IdentitySecret; expiresAt?: number; lease?: unknown }>;
        /** The dispatch check: refuses when a revoke has passed the lease since the token was read. */
        assertCurrent?(lease: unknown): Promise<void>;
    };
    resolveIdentity: (sessionId: string) => Promise<IdentityTreeInfo | null>;
    organization: string;
    /** The settings the approved organization is read from (PILOTSWARM_IDENTITY_ADO_ORGANIZATION). */
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
    timeoutMs?: number;
    log?: (message: string) => void;
}

/** A coded refusal. The message is fixed wording: no token, URL argument or upstream text. */
export class IdentityAdoError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(`${code}: ${message}`);
        this.name = "IdentityAdoError";
        this.code = code;
    }
}

/**
 * The organization is pinned to the configured one. Only `<org>` or exactly `https://dev.azure.com/<org>` is
 * accepted; anything else, or no configured organization, is refused, never rewritten.
 */
function pinnedOrganization(organization: string, env: Record<string, string | undefined>): string {
    const approved = identityAdoOrganization(env);
    const value = typeof organization === "string" ? organization : "";
    if (value !== approved && value !== `${IDENTITY_ADO_PROFILE.adoOrigin}/${approved}`) {
        throw Object.assign(new Error("The ADO organization is not the approved one."), { code: IDENTITY_ADO_ORGANIZATION_INVALID });
    }
    return approved;
}

function invocationSessionId(invocation: any): string {
    const id = invocation?.durableSessionId ?? invocation?.sessionId;
    return typeof id === "string" ? id : "";
}

/**
 * Build the per-invocation `adoFetch`. Order of checks, each failing closed before anything is sent:
 * URL (origin, pinned organization), method (GET only), caller abort, identity tree, token configuration,
 * broker token, deadline. Then exactly one request: no retry, no redirect, no other credential.
 */
export function createIdentityAdoFetch(options: IdentityAdoFetchOptions): (invocation: any) => IdentityToolContext["adoFetch"] {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const env = options.env ?? process.env;
    const log = options.log ?? ((m: string) => console.warn(m));
    return (invocation: any) => async (rawUrl: string, init: IdentityAdoFetchInit = {}) => {
        const sessionId = invocationSessionId(invocation);
        let org: string;
        try { org = pinnedOrganization(options.organization, env); } catch {
            throw new IdentityAdoError(IDENTITY_ADO_ORGANIZATION_INVALID, "The Azure DevOps organization is not configured for user tokens; nothing was sent.");
        }
        let url: URL;
        try { url = new URL(String(rawUrl)); } catch {
            throw new IdentityAdoError(IDENTITY_ADO_ORGANIZATION_INVALID, "The Azure DevOps URL is not valid; nothing was sent.");
        }
        const segments = url.pathname.split("/");
        if (url.origin !== IDENTITY_ADO_PROFILE.adoOrigin || url.username || url.password || segments[1] !== org) {
            throw new IdentityAdoError(IDENTITY_ADO_ORGANIZATION_INVALID,
                `In a Run-as-me session only ${IDENTITY_ADO_PROFILE.adoOrigin}/${org} can be called; nothing was sent.`);
        }
        const method = String(init.method ?? "GET").toUpperCase();
        if (method !== "GET") {
            throw new IdentityAdoError(IDENTITY_TOOL_NOT_SUPPORTED, `${method} is not supported in a Run-as-me session (GET only); nothing was sent.`);
        }
        if (init.signal?.aborted) {
            throw new IdentityAdoError(IDENTITY_ADO_REQUEST_FAILED, "The Azure DevOps request was cancelled; nothing was sent.");
        }
        const identity = sessionId ? await options.resolveIdentity(sessionId).catch(() => null) : null;
        if (!identity || identity.mode !== "user" || !identity.rootSessionId || !identity.provider || !identity.subject) {
            throw new IdentityAdoError(IDENTITY_TOKEN_NOT_IDENTITY_TREE, "The owner's token is only used in the owner's own Run-as-me session; nothing was sent.");
        }
        // The complete token configuration is checked again at every call, before the broker opens anything.
        try { identityTokenConfigFromEnv(env); } catch (err: any) {
            const code = typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_KEY_PROVIDER_REFUSED;
            throw new IdentityAdoError(code, `User tokens are not configured on this worker; nothing was sent. ${IDENTITY_NEXT_ENABLE_TOKENS}`);
        }
        let token: string | IdentitySecret;
        let expiresAt: number | undefined;
        let lease: unknown;
        try {
            ({ token, expiresAt, lease } = await options.broker.getToken({
                sessionId,
                rootSessionId: identity.rootSessionId,
                owner: { provider: identity.provider, subject: identity.subject },
                resourceKey: "ado",
                action: IDENTITY_ADO_ACTION,
                agent: typeof invocation?.agent === "string" ? invocation.agent : "",
                call: { toolName: ADO_REST_TOOL, httpMethod: method, httpPath: url.pathname },
            }));
        } catch (err: any) {
            const code = typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE;
            throw new IdentityAdoError(code,
                `Your Azure DevOps token is not available, and a Run-as-me session never uses the cluster identity; nothing was sent. ${identityTokenNextStep(code)}`);
        }
        if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
            throw new IdentityAdoError(IDENTITY_SIGNIN_EXPIRED, `Your Azure DevOps token has expired; nothing was sent. ${identityTokenNextStep(IDENTITY_SIGNIN_EXPIRED)}`);
        }
        const headers = new Headers(init.headers as any);
        for (const name of ["authorization", "cookie", "proxy-authorization", "x-tfs-fedauthredirect"]) headers.delete(name);
        if (!headers.has("accept")) headers.set("accept", "application/json");
        headers.set("authorization", `Bearer ${typeof token === "string" ? token : token.reveal()}`);
        // Ask ADO for a plain 401 instead of a sign-in redirect when it rejects the token.
        headers.set("X-TFS-FedAuthRedirect", "Suppress");
        const timeoutMs = typeof init.timeoutMs === "number" && init.timeoutMs > 0 ? init.timeoutMs : (options.timeoutMs ?? 30_000);
        // The caller may have aborted while the owner's token was being fetched.
        if (init.signal?.aborted) {
            throw new IdentityAdoError(IDENTITY_ADO_REQUEST_FAILED, "The Azure DevOps request was cancelled; nothing was sent.");
        }
        // Register the abort listener and the timeout before the awaited check, so an abort during the check is seen.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const onCallerAbort = () => controller.abort();
        init.signal?.addEventListener("abort", onCallerAbort, { once: true });
        const release = () => {
            clearTimeout(timer);
            init.signal?.removeEventListener("abort", onCallerAbort);
        };
        // The last step before dispatch: a revoke that committed while the token was read or decrypted stops the call.
        // Accepted best effort: a call is refused if its generation check sees the committed revoke. A call whose
        // check used an earlier snapshot may still be sent after the revoke commits. The window has no guaranteed
        // duration.
        try {
            if (typeof options.broker.assertCurrent !== "function") {
                throw Object.assign(new Error("no dispatch check"), { code: IDENTITY_TOKEN_UNAVAILABLE });
            }
            await options.broker.assertCurrent(lease);
        } catch (err: any) {
            release();
            const code = typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE;
            throw new IdentityAdoError(code,
                `Your Azure DevOps token is not available, and a Run-as-me session never uses the cluster identity; nothing was sent. ${identityTokenNextStep(code)}`);
        }
        // An abort or timeout during the check: nothing is sent.
        if (controller.signal.aborted) {
            release();
            throw new IdentityAdoError(IDENTITY_ADO_REQUEST_FAILED, "The Azure DevOps request was cancelled; nothing was sent.");
        }
        let res: Response;
        try {
            res = await fetchImpl(url.toString(), { method: "GET", headers, signal: controller.signal, redirect: "error" });
        } catch {
            throw new IdentityAdoError(IDENTITY_ADO_REQUEST_FAILED, "The Azure DevOps request did not complete.");
        } finally {
            release();
        }
        // Audit, server side only: which identity answered. Never in the tool result.
        log(`[identity] ado_rest identity=user-delegated session=${sessionId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64)} status=${res.status}`);
        return res;
    };
}

export interface IdentityTokenToolsCatalog {
    identityTokenStore?(): IdentityTokenStore;
    recordEvents(sessionId: string, events: { eventType: string; data: unknown }[]): Promise<void>;
    getSessionIdentity(sessionId: string): Promise<IdentityTreeInfo | null>;
}

/** Wraps a tool handler so it runs with the owner's `adoFetch`. Created only by createIdentityAdoDelegation. */
export type IdentityToolDelegate = (
    handler: (args: any, invocation: any) => any,
    durableSessionId?: string,
) => (args: any, invocation: any) => Promise<any>;

export interface IdentityAdoDelegation {
    delegate: IdentityToolDelegate;
}

/**
 * The worker's user-token delegation for `ado_rest`. Every setting must be present: the identity flag, a catalog
 * with the token store, the ADO organization and an admitted key provider. Anything missing or refused answers
 * null (the refusal is logged by code), and a Run-as-me session then refuses `ado_rest`; there is never a
 * managed-identity path.
 */
export function createIdentityAdoDelegation(options: {
    catalog: IdentityTokenToolsCatalog | null | undefined;
    env?: Record<string, string | undefined>;
    log?: (message: string) => void;
    fetch?: typeof fetch;
    brokerOptions?: Partial<Pick<IdentityTokenBrokerOptions, "now" | "sleep" | "pollMs" | "approvalTimeoutMs" | "onSignInExpired" | "onApprovalWaiting">>;
}): IdentityAdoDelegation | null {
    const env = options.env ?? process.env;
    const catalog = options.catalog;
    if (!identitySessionsEnabled(env) || !catalog || typeof catalog.identityTokenStore !== "function") return null;
    const organization = String(env[IDENTITY_ADO_ORGANIZATION_ENV] ?? "").trim();
    if (!organization) return null;
    const log = options.log ?? ((message: string) => console.warn(message));
    let keyProvider;
    let resources;
    try {
        pinnedOrganization(organization, env);
        keyProvider = keyProviderFromEnv(env);
        resources = resolveIdentityTokenResources(env);
    } catch (err: any) {
        // A fixed code only; no upstream message reaches the log.
        const code = typeof err?.code === "string" && /^IDENTITY_[A-Z_]{1,64}$/.test(err.code) ? err.code : IDENTITY_TOKEN_KEY_PROVIDER_REFUSED;
        log(`[identity] ${ADO_REST_TOOL} user-token delegation not enabled: ${code}`);
        return null;
    }
    if (!keyProvider) {
        log(`[identity] ${ADO_REST_TOOL} user-token delegation not enabled: no identity token key provider is configured.`);
        return null;
    }
    const broker = createIdentityTokenBroker({
        ...(options.brokerOptions ?? {}),
        store: catalog.identityTokenStore(),
        keyProvider,
        resources,
        recordEvent: (sessionId, event) => catalog.recordEvents(sessionId, [event]),
        env,
    });
    const adoFetchFor = createIdentityAdoFetch({
        broker,
        resolveIdentity: (sessionId) => catalog.getSessionIdentity(sessionId),
        organization,
        env,
        log,
        ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const storage = identityToolContextStorage();
    // The guard wraps the session's outer handler, so the durable session id comes from the session itself.
    const delegate: IdentityToolDelegate = (handler, durableSessionId) => async (args, invocation) => {
        const bound = durableSessionId ? { ...(invocation ?? {}), durableSessionId } : invocation;
        const context: IdentityToolContext = Object.freeze({ mode: "user" as const, adoFetch: adoFetchFor(bound) });
        return storage.run(context, () => handler(args, invocation));
    };
    trustIdentityToolDelegate(delegate);
    return { delegate };
}

/**
 * Attach the delegation to the statically registered tools that ask for it. Tools without the marker, or a
 * worker without a delegation, get nothing, so a Run-as-me session refuses them.
 */
export function attachIdentityToolDelegates(tools: Iterable<Tool<any>>, delegation: IdentityAdoDelegation | null): number {
    let attached = 0;
    for (const tool of tools) {
        const t = tool as any;
        if (t?.name === ADO_REST_TOOL && t.identityDelegation === IDENTITY_ADO_FETCH_DELEGATION && delegation) {
            t.identityDelegate = delegation.delegate;
            attached++;
        }
    }
    return attached;
}
