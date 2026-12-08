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
import { IDENTITY_TOKEN_LOGIN_BYPASSES_RLS } from "./identity-token-store.js";
import {
    IDENTITY_TOKEN_KEY_PROVIDER_MISSING, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED, IDENTITY_TOKEN_LIVE_DISABLED, identityTokenConfigFromEnv,
    keyProviderFromEnv,
} from "./identity-token-crypto.js";
import {
    IDENTITY_ADO_ORGANIZATION_ENV, IDENTITY_ADO_ORGANIZATION_INVALID, IDENTITY_ADO_PROFILE, IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED, identityAdoOrganization,
} from "./identity-token-profile.js";
import { IDENTITY_TOKEN_RESOURCE_UNKNOWN, resolveIdentityTokenResources } from "./identity-token-resources.js";
import { IDENTITY_TOKEN_CLAIMS_REFUSED } from "./identity-token-claims.js";
import { identitySessionsEnabled, registerIdentityOwnerTokenTool, trustIdentityToolDelegate, trustedIdentityDelegateBinding } from "./identity-sessions.js";
import {
    DELEGATED_TOOL_REGISTRY, IDENTITY_ADO_FETCH_DELEGATION, IDENTITY_KUSTO_FETCH_DELEGATION, IDENTITY_TOOL_AUTH_ENV,
    IDENTITY_TOOL_SETTINGS_INVALID, delegatedEntryByName, delegatedEntryForTool, identityHostAllowed, identityHostRefusalText,
    identityToolAuthFromEnv, identityToolHostsFromEnv, type DelegatedToolEntry,
} from "./identity-delegated-tools.js";
import { IDENTITY_POLICY_CODES, explicitToolCredentialClass } from "./identity-tool-policy.js";
const IDENTITY_USER_AUTH_UNAVAILABLE = IDENTITY_POLICY_CODES.userAuthUnavailable;
import type { IdentitySecret } from "./identity-secret-redaction.js";
import { identityBaseUrl } from "./identity-base-url.js";
import type { IdentitySendGate } from "./identity-sessions.js";
import {
    IDENTITY_AUDIT_UNAVAILABLE, createIdentityToolAudit, identityAuditWho, identityToolAuditFromEnv, identityToolOutcome,
    type IdentityToolAudit, type IdentityToolAuditMode, type IdentityToolCallStore, type IdentityToolCallTrack,
    type IdentityToolCallWorkflowContext,
} from "./identity-tool-audit.js";


/** The application tool that acts as the session owner in a Run-as-me session (same name and parameters everywhere). */
export const ADO_REST_TOOL = "ado_rest";
/** A registered tool that sets `identityDelegation` to this value runs its Azure DevOps calls through `adoFetch`. */
export { IDENTITY_ADO_FETCH_DELEGATION };
/**
 * A statically registered Kusto tool that sets `identityDelegation` to this value acts as the owner in a Run-as-me
 * session: it runs inside an identity tool context that carries only `kustoFetch`.
 */
export { IDENTITY_KUSTO_FETCH_DELEGATION };
export { IDENTITY_ADO_ORGANIZATION_ENV, IDENTITY_ADO_ORGANIZATION_INVALID };
export const IDENTITY_TOKEN_UNAVAILABLE = "IDENTITY_TOKEN_UNAVAILABLE";
export const IDENTITY_ADO_REQUEST_FAILED = "IDENTITY_ADO_REQUEST_FAILED";
export const IDENTITY_ADO_RESPONSE_TOO_LARGE = "IDENTITY_ADO_RESPONSE_TOO_LARGE";
export const IDENTITY_TOOL_NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";
/** A delegated call over its per-session rate limit: wait and retry. The message names the retry-after time. Not IDENTITY_TOOL_NOT_SUPPORTED ("never"). */
export const IDENTITY_RATE_LIMITED = "IDENTITY_RATE_LIMITED";
/** A stopped Workflow script run's call: nothing was sent. */
export const IDENTITY_SCRIPT_STOPPED = "IDENTITY_SCRIPT_STOPPED";

/** The only broker codes passed on; anything else is IDENTITY_TOKEN_UNAVAILABLE. */
const BROKER_CODES: ReadonlySet<string> = new Set([
    IDENTITY_TOKEN_APPROVAL_TIMEOUT, IDENTITY_TOKEN_APPROVAL_DENIED, IDENTITY_SIGNIN_EXPIRED, IDENTITY_TOKEN_NOT_IDENTITY_TREE,
    IDENTITY_TOKEN_REVOKED, IDENTITY_TOKEN_STORE_UNAVAILABLE, IDENTITY_TOKEN_LIVE_DISABLED, IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED, IDENTITY_TOKEN_KEY_PROVIDER_MISSING, IDENTITY_TOKEN_KEY_PROVIDER_REFUSED,
    IDENTITY_ADO_ORGANIZATION_INVALID, IDENTITY_TOKEN_CLAIMS_REFUSED, IDENTITY_TOKEN_LOGIN_BYPASSES_RLS,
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
        case IDENTITY_TOKEN_CLAIMS_REFUSED:
            return "Next: the sign-in returned an application token, not your user token. "
                + "Ask an administrator to fix the sign-in app's configuration, then ask again.";
        case IDENTITY_TOKEN_LIVE_DISABLED:
        case IDENTITY_TOKEN_PROFILE_UNCONFIGURED:
        case IDENTITY_TOKEN_PROFILE_MISMATCH:
        case IDENTITY_TOKEN_KEY_PROVIDER_MISSING:
        case IDENTITY_TOKEN_KEY_PROVIDER_REFUSED:
        case IDENTITY_ADO_ORGANIZATION_INVALID:
        case IDENTITY_TOKEN_LOGIN_BYPASSES_RLS:
            return IDENTITY_NEXT_ENABLE_TOKENS;
        default: return `Next: ${NEXT_RETRY}`;
    }
}

/** The approval text the owner sees the first time (fixed: no tool argument reaches the prompt). */
export const IDENTITY_ADO_ACTION = "Read Azure DevOps as you (ado_rest GET)";
/** The approval text for the one allowed POST: a read-only work-item query. */
export const IDENTITY_ADO_WIQL_ACTION = "Run a work-item query (WIQL) as you (ado_rest POST)";

export function identityAdoConnectionDataUrl(organization: string): string {
    return `${IDENTITY_ADO_PROFILE.adoOrigin}/${organization}/_apis/connectionData`;
}

/**
 * What a tool handler sees while it runs in a Run-as-me session. Shared through a
 * process-wide symbol so an application can read it without importing the SDK.
 */
export interface IdentityToolContext {
    mode: "user";
    /** ado_rest only: the only Azure DevOps transport in a Run-as-me session. Throws a coded error; never falls back. */
    adoFetch?: (url: string, init?: IdentityAdoFetchInit) => Promise<Response>;
    /** Kusto tools only: the only Kusto transport in a Run-as-me session, one read-only query POST. Throws a coded error; never falls back. */
    kustoFetch?: (url: string, init?: IdentityKustoFetchInit) => Promise<Response>;
}

export interface IdentityKustoFetchInit {
    /** POST only. */
    method?: string;
    headers?: Record<string, string> | Headers;
    /** Network timeout, applied after the owner's token is available (the first approval can take longer). */
    timeoutMs?: number;
    /** The caller's abort signal. Already aborted: nothing is sent. Aborted later: the request is cancelled. */
    signal?: AbortSignal;
    /** A JSON string `{"db": "...", "csl": "...", "properties": {...}}`, at most 64 KiB. */
    body?: string | null;
}

export interface IdentityAdoFetchInit {
    method?: string;
    headers?: Record<string, string> | Headers;
    /** Network timeout, applied after the owner's token is available (the first approval can take longer). */
    timeoutMs?: number;
    /** The caller's abort signal. Already aborted: nothing is sent. Aborted later: the request is cancelled. */
    signal?: AbortSignal;
    /** Only for POST to wit/wiql: a JSON string `{"query": "SELECT ..."}`, at most 64 KiB. */
    body?: string | null;
}

/** The one POST a Run-as-me session may send: a WIQL read query. */
export const IDENTITY_WIQL_MAX_BODY_BYTES = 65_536;
const WIQL_PROJECT_MAX_CHARS = 64;
const WIQL_TOP_MAX = 1000;
/** Sent when a WIQL query names no $top, so ADO never returns its unbounded default. */
export const IDENTITY_WIQL_DEFAULT_TOP = 200;
/** A WIQL response is read while streaming and stopped past this size, before it is buffered whole. */
export const IDENTITY_WIQL_MAX_RESPONSE_BYTES = 1_048_576;
const METHOD_OVERRIDE_HEADERS = ["x-http-method-override", "x-http-method", "x-method-override"];
// Exactly one member, "query", whose value is a JSON string. No other key, no duplicate key, no other shape.
const WIQL_BODY = /^\s*\{\s*"query"\s*:\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")\s*\}\s*$/;

function refuseUnsupported(detail: string): never {
    throw new IdentityAdoError(IDENTITY_TOOL_NOT_SUPPORTED, `${detail}; nothing was sent.`);
}

function wiqlProjectSegment(segment: string): boolean {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { return false; }
    if (!decoded || decoded.length > WIQL_PROJECT_MAX_CHARS || decoded === "." || decoded === "..") return false;
    if (/[\/\\\u0000-\u001f\u007f]/.test(decoded)) return false;
    // One canonical encoding only, so the project ADO sees is the one that was checked.
    return encodeURIComponent(decoded) === segment;
}

/**
 * Validate a WIQL POST and return the body to send. Every check runs before the broker is asked for a token.
 * The query text is never logged, never put in an error and never passed to the broker.
 */
function validatedWiqlBody(rawUrl: string, url: URL, segments: string[], headers: Headers, body: unknown): string {
    const route = segments.length === 5 ? segments.slice(2) : segments.length === 6 ? segments.slice(3) : [];
    if (route.join("/") !== "_apis/wit/wiql" || (segments.length === 6 && !wiqlProjectSegment(segments[2]))) {
        refuseUnsupported("A Run-as-me session sends GET only, plus POST to an Azure DevOps WIQL query (_apis/wit/wiql)");
    }
    if (String(rawUrl) !== url.href || url.hash) refuseUnsupported("The WIQL query URL is not in its canonical form");
    const seen = new Set<string>();
    for (const [key, value] of url.searchParams) {
        if (seen.has(key)) refuseUnsupported("A WIQL query parameter is repeated");
        seen.add(key);
        const ok = key === "api-version" ? value === "7.1"
            : key === "$top" ? /^[1-9][0-9]{0,3}$/.test(value) && Number(value) <= WIQL_TOP_MAX
            : key === "timePrecision" ? value === "true" || value === "false"
            : false;
        if (!ok) refuseUnsupported("Only api-version=7.1, $top (1 to 1000) and timePrecision are allowed on a WIQL query");
    }
    if (!seen.has("api-version")) refuseUnsupported("A WIQL query needs api-version=7.1");
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test((headers.get("content-type") ?? "").trim())) {
        refuseUnsupported("A WIQL query body must be application/json in UTF-8");
    }
    if (headers.has("content-encoding")) refuseUnsupported("A WIQL query body cannot be compressed");
    if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > IDENTITY_WIQL_MAX_BODY_BYTES) {
        refuseUnsupported(`A WIQL query body must be a JSON string of at most ${IDENTITY_WIQL_MAX_BODY_BYTES} bytes`);
    }
    const match = WIQL_BODY.exec(body);
    let query: unknown = null;
    if (match) { try { query = JSON.parse(match[1]); } catch { query = null; } }
    if (typeof query !== "string" || !/^\s*select\b/i.test(query)) {
        refuseUnsupported("A WIQL query body must be exactly {\"query\": \"SELECT ...\"}");
    }
    const sent = JSON.stringify({ query });
    if (Buffer.byteLength(sent, "utf8") > IDENTITY_WIQL_MAX_BODY_BYTES) {
        refuseUnsupported(`A WIQL query body must be a JSON string of at most ${IDENTITY_WIQL_MAX_BODY_BYTES} bytes`);
    }
    return sent;
}

function responseTooLarge(): never {
    throw new IdentityAdoError(IDENTITY_ADO_RESPONSE_TOO_LARGE,
        "The WIQL response is larger than 1 MiB, so it was not read. Add a narrower WHERE clause or a smaller $top, then ask again.");
}

/**
 * Read a WIQL response with a byte cap, chunk by chunk. Past the cap the stream is cancelled and the request
 * aborted; the oversize body is never buffered whole. The result is a new Response with the same status and headers.
 */
async function cappedWiqlResponse(res: Response, abort: () => void): Promise<Response> {
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > IDENTITY_WIQL_MAX_RESPONSE_BYTES) {
        abort();
        await res.body?.cancel().catch(() => {});
        responseTooLarge();
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
            let step: ReadableStreamReadResult<Uint8Array>;
            try { step = await reader.read(); } catch {
                throw new IdentityAdoError(IDENTITY_ADO_REQUEST_FAILED, "The Azure DevOps request did not complete.");
            }
            if (step.done) break;
            total += step.value.byteLength;
            if (total > IDENTITY_WIQL_MAX_RESPONSE_BYTES) {
                abort();
                await reader.cancel().catch(() => {});
                responseTooLarge();
            }
            chunks.push(step.value);
        }
    }
    const capped = new Response(res.body ? Buffer.concat(chunks) : null, { status: res.status, statusText: res.statusText, headers: res.headers });
    Object.defineProperty(capped, "url", { value: res.url });
    return capped;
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
    /** AUDIT-1: the one writer of identity_tool_calls; null or absent when PILOTSWARM_IDENTITY_TOOL_AUDIT is off. */
    audit?: IdentityToolAudit | null;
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
 * AUDIT-1: one delegated call under the audit. The attempt row is written inside the call, after the identity check and
 * before the token is read (a failed write sends nothing); the row is settled here once the call ends: "ok" for a 2xx
 * answer, HTTP_<status> for another answer, or the error's code. A refusal writes one row with its code.
 */
async function auditedIdentityCall(
    audit: IdentityToolAudit | null | undefined, invocation: any, tool: string, resource: string, rawUrl: unknown,
    resolveIdentity: (sessionId: string) => Promise<IdentityTreeInfo | null>,
    run: (track: IdentityToolCallTrack | null) => Promise<Response>,
): Promise<Response> {
    if (!audit) return run(null);
    const sessionId = invocationSessionId(invocation);
    const track = audit.track({
        sessionId, tool, resource, baseUrl: identityBaseUrl(rawUrl) || null, workflow: workflowContextOf(invocation),
        resolveOwner: async () => identityAuditWho(sessionId ? await resolveIdentity(sessionId) : null),
    });
    let res: Response;
    try {
        res = await run(track);
    } catch (err: any) {
        await track.finish(identityToolOutcome(err?.code));
        throw err;
    }
    await track.finish(res.ok ? "ok" : `HTTP_${res.status}`);
    return res;
}

/** The attempt row, before the token is read. */
async function auditAttempt(track: IdentityToolCallTrack | null, identity: IdentityTreeInfo, fail: () => Error): Promise<void> {
    if (!track) return;
    track.identify(identity as any);
    try { await track.attempt(); } catch { throw fail(); }
}

/** The token resource key and the settings that name where its token may be sent. */
export const IDENTITY_KUSTO_RESOURCE_KEY = "kusto";
/**
 * The default Kusto cluster hosts the owner's token is sent to (the kusto registry entry's defaultHosts). A deployment
 * sets its own list in PILOTSWARM_IDENTITY_TOOL_HOSTS.
 */
export const IDENTITY_KUSTO_ALLOWED_HOSTS: readonly string[] = delegatedEntryByName("kusto")!.defaultHosts;
export const IDENTITY_KUSTO_HOST_INVALID = "IDENTITY_KUSTO_HOST_INVALID";
export const IDENTITY_KUSTO_REQUEST_FAILED = "IDENTITY_KUSTO_REQUEST_FAILED";
export const IDENTITY_KUSTO_RESPONSE_TOO_LARGE = "IDENTITY_KUSTO_RESPONSE_TOO_LARGE";
/** The approval text the owner sees (fixed: no cluster, database or query text reaches the prompt). */
export const IDENTITY_KUSTO_ACTION = "Run a Kusto query as you (kusto POST)";
export const IDENTITY_KUSTO_MAX_BODY_BYTES = 65_536;
export const IDENTITY_KUSTO_MAX_RESPONSE_BYTES = 16 * 1_048_576;
const KUSTO_QUERY_PATHS: ReadonlySet<string> = new Set(["/v2/rest/query", "/v1/rest/query"]);
/** The one management route. Only a command whose first token is `.show` may use it; Kusto checks the user's rights. */
const KUSTO_MGMT_PATH = "/v1/rest/mgmt";
/** The allowed management command: first token `.show`, any case. Every other "." command is refused. */
const KUSTO_SHOW_COMMAND = /^\.show(?=\s|$)/i;
const KUSTO_DB_MAX_CHARS = 256;
/**
 * ADX request options forced to true on every query (Kusto request properties). A caller may repeat one only as
 * `true`; any other value is refused, never silently overridden.
 */
export const IDENTITY_KUSTO_FORCED_OPTIONS: Readonly<Record<string, true>> = Object.freeze({
    request_readonly: true,
    request_readonly_hardline: true,
    request_callout_disabled: true,
    request_impersonation_disabled: true,
    request_remote_entities_disabled: true,
    request_external_data_disabled: true,
});
/** The longest server timeout a caller may ask for, in seconds. */
export const IDENTITY_KUSTO_MAX_SERVER_TIMEOUT_SECONDS = 300;
const KUSTO_TRUNCATION_OPTIONS = ["truncationmaxrecords", "truncationmaxsize"];
const KUSTO_TIMESPAN = /^(\d{2}):([0-5]\d):([0-5]\d)(?:\.\d{1,7})?$/;
/** Caller headers kept on a Kusto query; everything else, credentials included, is dropped. */
const KUSTO_FORWARDED_HEADERS = ["x-ms-client-request-id", "x-ms-app", "x-ms-user"];

/** A coded Kusto refusal. The message is fixed wording: no token, URL argument, query text or upstream text. */
export class IdentityKustoError extends IdentityAdoError {
    constructor(code: string, message: string) {
        super(code, message);
        this.name = "IdentityKustoError";
    }
}

function kustoRefuse(detail: string): never {
    throw new IdentityKustoError(IDENTITY_TOOL_NOT_SUPPORTED, `${detail}; nothing was sent.`);
}

/** The query text after leading whitespace and `//` line comments. A leading "." starts a management command. */
function kustoLeadingText(csl: string): string {
    let rest = csl;
    for (;;) {
        rest = rest.replace(/^\s+/, "");
        if (!rest.startsWith("//")) return rest;
        const end = rest.search(/[\r\n]/);
        if (end < 0) return "";
        rest = rest.slice(end);
    }
}

function plainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * The request options to send: the caller's allowed options (servertimeout up to 5 minutes, truncation limits) and
 * the forced safety options. Parameters, other properties and other options are refused.
 */
function kustoOptions(properties: unknown): Record<string, unknown> {
    if (properties !== undefined && !plainObject(properties)) kustoRefuse("Kusto request properties must be a JSON object");
    if (properties && Object.keys(properties).some((key) => key !== "Options")) {
        kustoRefuse("Kusto request properties may carry only Options in a Run-as-me session");
    }
    const options = properties?.Options;
    if (options !== undefined && !plainObject(options)) kustoRefuse("Kusto request Options must be a JSON object");
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(options ?? {})) {
        if (Object.prototype.hasOwnProperty.call(IDENTITY_KUSTO_FORCED_OPTIONS, key)) {
            if (value !== true) kustoRefuse(`The Kusto request option ${key} is always true in a Run-as-me session`);
        } else if (key === "servertimeout") {
            const match = typeof value === "string" ? KUSTO_TIMESPAN.exec(value) : null;
            const seconds = match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : NaN;
            if (!match || seconds < 1 || seconds > IDENTITY_KUSTO_MAX_SERVER_TIMEOUT_SECONDS
                || (seconds === IDENTITY_KUSTO_MAX_SERVER_TIMEOUT_SECONDS && /\.\d*[1-9]/.test(value as string))) {
                kustoRefuse("The Kusto servertimeout must be a timespan hh:mm:ss of at most 00:05:00");
            }
            out[key] = value;
        } else if (KUSTO_TRUNCATION_OPTIONS.includes(key)) {
            if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
                kustoRefuse(`The Kusto request option ${key} must be a whole number`);
            }
            out[key] = value;
        } else {
            kustoRefuse("That Kusto request option is not supported in a Run-as-me session");
        }
    }
    return { ...out, ...IDENTITY_KUSTO_FORCED_OPTIONS };
}

/** The authority part of a URL as written; the URL parser hides a default port such as ":443". */
function kustoAuthority(rawUrl: unknown): string {
    return String(rawUrl).replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#\\]/)[0];
}

/**
 * Validate a Kusto request body and return the body to send and whether it is a `.show` management command. The
 * query text is never logged or put in an error.
 */
function validatedKustoBody(body: unknown): { sent: string; management: boolean } {
    if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > IDENTITY_KUSTO_MAX_BODY_BYTES) {
        kustoRefuse(`A Kusto query body must be a JSON string of at most ${IDENTITY_KUSTO_MAX_BODY_BYTES} bytes`);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    if (!plainObject(parsed) || Object.keys(parsed).some((key) => key !== "db" && key !== "csl" && key !== "properties")) {
        kustoRefuse("A Kusto query body must be exactly {\"db\": \"...\", \"csl\": \"...\"} with an optional \"properties\" object");
    }
    const { db, csl, properties } = parsed;
    if (typeof db !== "string" || !db.trim() || db.length > KUSTO_DB_MAX_CHARS || /[\u0000-\u001f\u007f]/.test(db)) {
        kustoRefuse("A Kusto query body needs a database name (db)");
    }
    if (typeof csl !== "string" || !csl.trim()) kustoRefuse("A Kusto query body needs a query (csl)");
    const leading = kustoLeadingText(csl);
    const management = leading.startsWith(".");
    if (management && !KUSTO_SHOW_COMMAND.test(leading)) {
        kustoRefuse("Of the Kusto management commands (starting with \".\"), a Run-as-me session runs only .show commands. "
            + "To find a table's columns, run the query `<Table> | getschema`");
    }
    const sent = JSON.stringify({ db, csl, properties: { Options: kustoOptions(properties) } });
    if (Buffer.byteLength(sent, "utf8") > IDENTITY_KUSTO_MAX_BODY_BYTES) {
        kustoRefuse(`A Kusto query body must be a JSON string of at most ${IDENTITY_KUSTO_MAX_BODY_BYTES} bytes`);
    }
    return { sent, management };
}

function kustoResponseTooLarge(): never {
    throw new IdentityKustoError(IDENTITY_KUSTO_RESPONSE_TOO_LARGE,
        "The Kusto response is larger than 16 MiB, so it was not read. Add a narrower filter, a smaller take/limit or fewer columns, then ask again.");
}

/** Read a Kusto response with a byte cap, chunk by chunk; past the cap the stream is cancelled and the request aborted. */
async function cappedKustoResponse(res: Response, abort: () => void): Promise<Response> {
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > IDENTITY_KUSTO_MAX_RESPONSE_BYTES) {
        abort();
        await res.body?.cancel().catch(() => {});
        kustoResponseTooLarge();
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
            let step: ReadableStreamReadResult<Uint8Array>;
            try { step = await reader.read(); } catch {
                throw new IdentityKustoError(IDENTITY_KUSTO_REQUEST_FAILED, "The Kusto request did not complete.");
            }
            if (step.done) break;
            total += step.value.byteLength;
            if (total > IDENTITY_KUSTO_MAX_RESPONSE_BYTES) {
                abort();
                await reader.cancel().catch(() => {});
                kustoResponseTooLarge();
            }
            chunks.push(step.value);
        }
    }
    const capped = new Response(res.body ? Buffer.concat(chunks) : null, { status: res.status, statusText: res.statusText, headers: res.headers });
    Object.defineProperty(capped, "url", { value: res.url });
    return capped;
}

export interface IdentityKustoFetchOptions {
    broker: IdentityAdoFetchOptions["broker"];
    resolveIdentity: (sessionId: string) => Promise<IdentityTreeInfo | null>;
    /** The settings the token resources are read from. */
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
    timeoutMs?: number;
    log?: (message: string) => void;
    /** The tool name the approval prompt shows (default "kusto"). */
    toolName?: string;
    /** AUDIT-1: the one writer of identity_tool_calls; null or absent when PILOTSWARM_IDENTITY_TOOL_AUDIT is off. */
    audit?: IdentityToolAudit | null;
}

/**
 * The service-specific request checks of one delegated tool, keyed by its registry entry's requestRules. Everything
 * else (auth mode, hosts, identity, audit, broker, token, dispatch) is the generic path's.
 */
interface PreparedDelegatedCall {
    url: URL;
    method: string;
    /** The body to send (validated and rebuilt here); never logged, never on the card or in the audit row. */
    body?: string;
    callerHeaders: Headers;
    /** The fixed approval text the owner sees. */
    action: string;
    /** True when this call takes a rate slot. */
    rateLimited: boolean;
    /** True when the response is read under the entry's cap. */
    capped: boolean;
}

interface DelegatedRequestRules {
    readonly ErrorClass: new (code: string, message: string) => IdentityAdoError;
    readonly failedCode: string;
    readonly hostInvalidCode: string;
    readonly defaultTimeoutMs: number;
    /** Settings checked before the URL: a refusal sends nothing. Answers this entry's per-call settings. */
    preflight(options: IdentityDelegatedFetchOptions, env: Record<string, string | undefined>): { org?: string };
    /** Checks after the host check: path, method, body and headers. */
    prepare(rawUrl: string, url: URL, init: IdentityDelegatedFetchInit, settings: { org?: string }): PreparedDelegatedCall;
    /** The request headers, without the credential. */
    headers(call: PreparedDelegatedCall): Headers;
    finish(res: Response, call: PreparedDelegatedCall, abort: () => void): Promise<Response>;
}

export type IdentityDelegatedFetchInit = IdentityAdoFetchInit & IdentityKustoFetchInit;

function readCallerHeaders(init: IdentityDelegatedFetchInit, refuse: (detail: string) => never): Headers {
    let callerHeaders: Headers;
    try { callerHeaders = new Headers(init.headers as any); } catch { refuse("The request headers are not valid"); }
    if (METHOD_OVERRIDE_HEADERS.some((name) => callerHeaders.has(name))) refuse("A method override header is not supported in a Run-as-me session");
    return callerHeaders;
}

const DELEGATED_REQUEST_RULES: Readonly<Record<DelegatedToolEntry["requestRules"], DelegatedRequestRules>> = Object.freeze({
    "ado-rest-v1": {
        ErrorClass: IdentityAdoError,
        failedCode: IDENTITY_ADO_REQUEST_FAILED,
        hostInvalidCode: IDENTITY_ADO_ORGANIZATION_INVALID,
        defaultTimeoutMs: 30_000,
        preflight(options, env) {
            try { return { org: pinnedOrganization(options.organization ?? "", env) }; } catch {
                throw new IdentityAdoError(IDENTITY_ADO_ORGANIZATION_INVALID, "The Azure DevOps organization is not configured for user tokens; nothing was sent.");
            }
        },
        prepare(rawUrl, url, init, { org }) {
            const segments = url.pathname.split("/");
            if (segments[1] !== org) {
                throw new IdentityAdoError(IDENTITY_ADO_ORGANIZATION_INVALID,
                    `In a Run-as-me session only the ${org} Azure DevOps organization can be called; nothing was sent.`);
            }
            const method = String(init.method ?? "GET").toUpperCase();
            const callerHeaders = readCallerHeaders(init, refuseUnsupported);
            let body: string | undefined;
            if (method === "GET") {
                if (init.body !== undefined && init.body !== null) refuseUnsupported("A GET request cannot carry a body");
            } else if (method === "POST") {
                body = validatedWiqlBody(String(rawUrl), url, segments, callerHeaders, init.body);
                if (!url.searchParams.has("$top")) url.search += `&$top=${IDENTITY_WIQL_DEFAULT_TOP}`;
            } else {
                refuseUnsupported(`${method} is not supported in a Run-as-me session (GET only, plus POST to a WIQL query)`);
            }
            return { url, method, body, callerHeaders, action: body !== undefined ? IDENTITY_ADO_WIQL_ACTION : IDENTITY_ADO_ACTION,
                rateLimited: body !== undefined, capped: body !== undefined };
        },
        headers(call) {
            // A WIQL POST gets headers built here only; a GET keeps the caller's harmless headers.
            const headers = call.body !== undefined ? new Headers() : call.callerHeaders;
            for (const name of ["authorization", "cookie", "proxy-authorization", "x-tfs-fedauthredirect"]) headers.delete(name);
            if (call.body !== undefined) headers.set("content-type", "application/json; charset=utf-8");
            if (!headers.has("accept")) headers.set("accept", "application/json");
            // Ask ADO for a plain 401 instead of a sign-in redirect when it rejects the token.
            headers.set("X-TFS-FedAuthRedirect", "Suppress");
            return headers;
        },
        finish: (res, call, abort) => (call.capped ? cappedWiqlResponse(res, abort) : Promise.resolve(res)),
    },
    "kusto-query-v1": {
        ErrorClass: IdentityKustoError,
        failedCode: IDENTITY_KUSTO_REQUEST_FAILED,
        hostInvalidCode: IDENTITY_KUSTO_HOST_INVALID,
        defaultTimeoutMs: 300_000,
        preflight(_options, env) {
            let configured = false;
            try { configured = Object.prototype.hasOwnProperty.call(resolveIdentityTokenResources(env), IDENTITY_KUSTO_RESOURCE_KEY); } catch { configured = false; }
            if (!configured) {
                throw new IdentityKustoError(IDENTITY_TOKEN_RESOURCE_UNKNOWN,
                    `Kusto is not configured for user tokens on this worker; nothing was sent. ${IDENTITY_NEXT_ENABLE_TOKENS}`);
            }
            return {};
        },
        prepare(_rawUrl, url, init) {
            const method = String(init.method ?? "GET").toUpperCase();
            if (method !== "POST") kustoRefuse(`${method} is not supported for Kusto in a Run-as-me session (POST of a query only)`);
            if ((!KUSTO_QUERY_PATHS.has(url.pathname) && url.pathname !== KUSTO_MGMT_PATH) || url.search || url.hash) {
                kustoRefuse("A Run-as-me session sends Kusto queries only to /v2/rest/query or /v1/rest/query, "
                    + "and .show commands only to /v1/rest/mgmt, with no query string");
            }
            const { sent: body, management } = validatedKustoBody(init.body);
            if (management !== (url.pathname === KUSTO_MGMT_PATH)) {
                kustoRefuse(management
                    ? "A Kusto .show command goes to /v1/rest/mgmt"
                    : "A Kusto query goes to /v2/rest/query or /v1/rest/query, not /v1/rest/mgmt");
            }
            const callerHeaders = readCallerHeaders(init, kustoRefuse);
            if (callerHeaders.has("content-encoding")) kustoRefuse("A Kusto query body cannot be compressed");
            return { url, method, body, callerHeaders, action: IDENTITY_KUSTO_ACTION, rateLimited: true, capped: true };
        },
        headers(call) {
            // Headers built here only: the caller's credentials and cookies never pass.
            const headers = new Headers();
            for (const name of KUSTO_FORWARDED_HEADERS) {
                const value = call.callerHeaders.get(name);
                if (value && value.length <= 256) headers.set(name, value);
            }
            headers.set("content-type", "application/json; charset=utf-8");
            headers.set("accept", "application/json");
            return headers;
        },
        finish: (res, _call, abort) => cappedKustoResponse(res, abort),
    },
});

export interface IdentityDelegatedFetchOptions {
    broker: IdentityAdoFetchOptions["broker"];
    resolveIdentity: (sessionId: string) => Promise<IdentityTreeInfo | null>;
    /** The deployment settings: token resources, PILOTSWARM_IDENTITY_TOOL_AUTH and PILOTSWARM_IDENTITY_TOOL_HOSTS. */
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
    timeoutMs?: number;
    log?: (message: string) => void;
    /** AUDIT-1: the one writer of identity_tool_calls; null or absent when PILOTSWARM_IDENTITY_TOOL_AUDIT is off. */
    audit?: IdentityToolAudit | null;
    /** An entry with an ADO organization: the approved organization. */
    organization?: string;
    /** A "marker" entry: the tool name used when the invocation names none (default: the entry's name). */
    toolName?: string;
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * One delegated call path for every registry entry. Order of checks, each failing closed before anything is sent:
 * auth mode (PILOTSWARM_IDENTITY_TOOL_AUTH; "off" refuses), entry settings, URL (https, no userinfo, no port, a host on
 * the entry's allowed list), the entry's request rules (path, method, body, headers), caller abort, rate, identity
 * tree, audit attempt, token configuration, broker token with the entry's profile, deadline, dispatch check, deadline
 * again. Then exactly one request with the token attached as the entry declares: no retry, no redirect, no other
 * credential. The card and the audit row get the call's base URL only: no query, no body.
 */
export function createIdentityDelegatedFetch(entry: DelegatedToolEntry, options: IdentityDelegatedFetchOptions)
    : (invocation: any) => (rawUrl: string, init?: IdentityDelegatedFetchInit) => Promise<Response> {
    const rules = DELEGATED_REQUEST_RULES[entry.requestRules];
    if (!rules || entry.attach !== "bearer" || entry.baseUrl !== "scheme-host-path") {
        throw new Error(`delegated tool ${entry.name}: unknown request rules, token attachment or base-URL form`);
    }
    const Err = rules.ErrorClass;
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const env = options.env ?? process.env;
    const log = options.log ?? ((m: string) => console.warn(m));
    const defaultTool = typeof options.toolName === "string" && TOOL_NAME.test(options.toolName) ? options.toolName : entry.name;
    const toolNameOf = (invocation: any) => entry.toolMatch === "marker" && typeof invocation?.toolName === "string" && TOOL_NAME.test(invocation.toolName)
        ? invocation.toolName as string : defaultTool;
    const calls = new Map<string, number[]>();
    const rate = entry.rateLimit;
    /** Takes a slot and answers 0, or answers the milliseconds until the oldest slot frees. */
    const takeSlot = (sessionId: string): number => {
        const now = Date.now();
        const recent = (calls.get(sessionId) ?? []).filter((t) => now - t < rate.windowMs);
        if (recent.length >= rate.calls) { calls.set(sessionId, recent); return Math.max(1, recent[0] + rate.windowMs - now); }
        recent.push(now);
        calls.set(sessionId, recent);
        if (calls.size > 10_000) calls.delete(calls.keys().next().value as string);
        return 0;
    };
    const cancelled = () => new Err(rules.failedCode, `The ${entry.label} request was cancelled; nothing was sent.`);
    const unavailable = (code: string) => new Err(code,
        `Your ${entry.label} token is not available, and a Run-as-me session never uses the cluster identity; nothing was sent. ${identityTokenNextStep(code)}`);
    const expired = () => new Err(IDENTITY_SIGNIN_EXPIRED, `Your ${entry.label} token has expired; nothing was sent. ${identityTokenNextStep(IDENTITY_SIGNIN_EXPIRED)}`);
    const once = async (invocation: any, track: IdentityToolCallTrack | null, rawUrl: string, init: IdentityDelegatedFetchInit): Promise<Response> => {
        const sessionId = invocationSessionId(invocation);
        const gate = sendGateOf(invocation);
        const toolName = toolNameOf(invocation);
        let mode: string | undefined;
        let allowed: readonly string[] = [];
        try {
            mode = identityToolAuthFromEnv(env, explicitToolCredentialClass).get(entry.name);
            allowed = identityToolHostsFromEnv(env).get(entry.name) ?? [];
        } catch {
            throw new Err(IDENTITY_TOOL_SETTINGS_INVALID, `The ${entry.label} user-token settings of this worker are not valid; nothing was sent. `
                + IDENTITY_NEXT_ENABLE_TOKENS);
        }
        if (mode !== "user") {
            throw new Err(IDENTITY_USER_AUTH_UNAVAILABLE, `Tool ${toolName} cannot run as you: this deployment turned off user tokens for `
                + `${entry.label}, and a Run-as-me session never uses the cluster identity. Nothing was sent. Next: ask an operator to set it to `
                + `"user" in ${IDENTITY_TOOL_AUTH_ENV}, or use a regular session (it runs as the cluster identity, not as you).`);
        }
        const settings = rules.preflight(options, env);
        let url: URL | null = null;
        try { url = new URL(String(rawUrl)); } catch { url = null; }
        if (!url) throw new Err(rules.hostInvalidCode, `The ${entry.label} URL is not valid; nothing was sent.`);
        const host = url.hostname.toLowerCase();
        if (url.protocol !== "https:" || url.username || url.password || url.port !== "" || /[:@]/.test(kustoAuthority(rawUrl))
            || !identityHostAllowed(host, allowed)) {
            throw new Err(rules.hostInvalidCode, identityHostRefusalText(entry, host, allowed));
        }
        const call = rules.prepare(String(rawUrl), url, init, settings);
        if (init.signal?.aborted) throw cancelled();
        const waitMs = call.rateLimited ? takeSlot(sessionId) : 0;
        if (waitMs > 0) {
            const retryAfterSeconds = Math.ceil(waitMs / 1000);
            throw Object.assign(new Err(IDENTITY_RATE_LIMITED, `Too many ${rate.noun}: at most ${rate.calls} in ${Math.round(rate.windowMs / 1000)} seconds `
                + `in one session. Retry after ${retryAfterSeconds} seconds; nothing was sent.`), { retryAfterSeconds });
        }
        const identity = sessionId ? await options.resolveIdentity(sessionId).catch(() => null) : null;
        if (!identity || identity.mode !== "user" || !identity.rootSessionId || !identity.provider || !identity.subject) {
            throw new Err(IDENTITY_TOKEN_NOT_IDENTITY_TREE, "The owner's token is only used in the owner's own Run-as-me session; nothing was sent.");
        }
        await auditAttempt(track, identity, () => new Err(IDENTITY_AUDIT_UNAVAILABLE, "The call's audit record could not be written; nothing was sent."));
        // The complete token configuration is checked again at every call, before the broker opens anything.
        try { identityTokenConfigFromEnv(env); } catch (err: any) {
            const code = typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_KEY_PROVIDER_REFUSED;
            throw new Err(code, `User tokens are not configured on this worker; nothing was sent. ${IDENTITY_NEXT_ENABLE_TOKENS}`);
        }
        let token: string | IdentitySecret;
        let expiresAt: number | undefined;
        let lease: unknown;
        try {
            ({ token, expiresAt, lease } = await options.broker.getToken({
                sessionId,
                rootSessionId: identity.rootSessionId,
                owner: { provider: identity.provider, subject: identity.subject },
                resourceKey: entry.tokenProfile.resourceKey,
                action: call.action,
                agent: typeof invocation?.agent === "string" ? invocation.agent : "",
                call: { toolName, httpMethod: call.method, httpPath: url.pathname, url: url.href },
            }));
        } catch (err: any) {
            throw unavailable(typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE);
        }
        if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw expired();
        const headers = rules.headers(call);
        headers.set("authorization", `Bearer ${typeof token === "string" ? token : token.reveal()}`);
        const timeoutMs = typeof init.timeoutMs === "number" && init.timeoutMs > 0 ? init.timeoutMs : (options.timeoutMs ?? rules.defaultTimeoutMs);
        // The caller may have aborted while the owner's token was being fetched.
        if (init.signal?.aborted) throw cancelled();
        // Register the abort listener and the timeout before the awaited check, so an abort during the check is seen.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const onCallerAbort = () => controller.abort();
        init.signal?.addEventListener("abort", onCallerAbort, { once: true });
        const unlinkStop = linkSendGateStop(gate, controller);
        const release = () => {
            clearTimeout(timer);
            init.signal?.removeEventListener("abort", onCallerAbort);
            unlinkStop();
        };
        // The last step before dispatch: a revoke that committed while the token was read or decrypted stops the call.
        // Accepted best effort: a call is refused if its generation check sees the committed revoke. A call whose
        // check used an earlier snapshot may still be sent after the revoke commits. The window has no guaranteed duration.
        try {
            if (typeof options.broker.assertCurrent !== "function") {
                throw Object.assign(new Error("no dispatch check"), { code: IDENTITY_TOKEN_UNAVAILABLE });
            }
            await options.broker.assertCurrent(lease);
        } catch (err: any) {
            release();
            throw unavailable(typeof err?.code === "string" && BROKER_CODES.has(err.code) ? err.code : IDENTITY_TOKEN_UNAVAILABLE);
        }
        // From here to the send nothing is awaited. A stopped run sends nothing.
        if (sendGateStopped(gate)) {
            release();
            throw new Err(IDENTITY_SCRIPT_STOPPED, "The call was stopped; nothing was sent.");
        }
        // An abort or timeout during the checks: nothing is sent.
        if (controller.signal.aborted) {
            release();
            throw cancelled();
        }
        // The dispatch check can wait; a token that expired meanwhile is not sent.
        if (expiresAt <= Date.now()) {
            release();
            throw expired();
        }
        let res: Response;
        if (gate) gate.state = "dispatched";
        track?.dispatched();
        try {
            res = await fetchImpl(url.toString(), call.body !== undefined
                ? { method: call.method, headers, body: call.body, signal: controller.signal, redirect: "error" }
                : { method: call.method, headers, signal: controller.signal, redirect: "error" });
        } catch {
            release();
            throw new Err(rules.failedCode, `The ${entry.label} request did not complete.`);
        }
        if (gate) gate.state = "answered";
        track?.answered();
        // The body is read here under the entry's cap, with the timeout and the caller's abort still in force.
        try {
            res = await rules.finish(res, call, () => controller.abort());
        } finally {
            release();
        }
        // Audit, server side only: which identity answered. No token, URL argument or body.
        log(`[identity] ${entry.name} identity=user-delegated session=${sessionId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64)} status=${res.status}`);
        return res;
    };
    return (invocation: any) => (rawUrl: string, init: IdentityDelegatedFetchInit = {}) =>
        auditedIdentityCall(options.audit, invocation, toolNameOf(invocation), entry.tokenProfile.resourceKey, rawUrl, options.resolveIdentity,
            (track) => once(invocation, track, rawUrl, init));
}

/** The ado_rest registry entry's fetch (the generic path). */
export function createIdentityAdoFetch(options: IdentityAdoFetchOptions): (invocation: any) => NonNullable<IdentityToolContext["adoFetch"]> {
    return createIdentityDelegatedFetch(delegatedEntryByName("ado_rest")!, options);
}

/** The kusto registry entry's fetch (the generic path). */
export function createIdentityKustoFetch(options: IdentityKustoFetchOptions): (invocation: any) => NonNullable<IdentityToolContext["kustoFetch"]> {
    return createIdentityDelegatedFetch(delegatedEntryByName("kusto")!, options);
}

export interface IdentityTokenToolsCatalog {
    identityTokenStore?(): IdentityTokenStore;
    recordEvents(sessionId: string, events: { eventType: string; data: unknown }[]): Promise<void>;
    getSessionIdentity(sessionId: string): Promise<IdentityTreeInfo | null>;
    /** AUDIT-1 (migration 0121): required when PILOTSWARM_IDENTITY_TOOL_AUDIT is on. */
    identityToolCallStore?(): IdentityToolCallStore;
}

/** Wraps a tool handler so it runs with the owner's `adoFetch`. Created only by createIdentityAdoDelegation. */
export type IdentityToolDelegate = (
    handler: (args: any, invocation: any) => any,
    durableSessionId?: string,
    /**
     * sendGate: a Workflow script step's stop signal and send state; workflow: its run, node execution and step for the
     * audit row. Both are bound only by the host's entry point.
     */
    opts?: { sendGate?: IdentitySendGate; workflow?: IdentityToolCallWorkflowContext },
) => (args: any, invocation: any) => Promise<any>;

export interface IdentityAdoDelegation {
    /** ado_rest only: its context carries only adoFetch. */
    delegate: IdentityToolDelegate;
    /** Kusto-marked tools only: their context carries only kustoFetch. */
    kustoDelegate?: IdentityToolDelegate;
    /** Every registry entry's delegate, by its binding value. attachIdentityToolDelegates reads only this. */
    delegates?: ReadonlyMap<string, IdentityToolDelegate>;
    /** AUDIT-1: the one writer of identity_tool_calls, or null when the setting is off. */
    audit?: IdentityToolAudit | null;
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
    /** PILOTSWARM_IDENTITY_TOOL_AUDIT as the worker resolved it; read from env when absent (a malformed value throws). */
    toolAudit?: IdentityToolAuditMode;
    /** Tests only: a broker in place of the worker's own (the generated registry tests use a fake token endpoint). */
    broker?: IdentityDelegatedFetchOptions["broker"];
}): IdentityAdoDelegation | null {
    const env = options.env ?? process.env;
    const auditMode = options.toolAudit ?? identityToolAuditFromEnv(env);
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
    const broker = options.broker ?? createIdentityTokenBroker({
        ...(options.brokerOptions ?? {}),
        store: catalog.identityTokenStore(),
        keyProvider,
        resources,
        recordEvent: (sessionId, event) => catalog.recordEvents(sessionId, [event]),
        env,
    });
    // AUDIT-1: one writer for every delegated call; none when the setting is off.
    let audit: IdentityToolAudit | null = null;
    if (auditMode === "on") {
        const store = (catalog as IdentityTokenToolsCatalog).identityToolCallStore?.();
        if (!store) {
            log(`[identity] ${ADO_REST_TOOL} user-token delegation not enabled: ${IDENTITY_AUDIT_UNAVAILABLE} (the tool-call audit is on but this catalog has no audit table).`);
            return null;
        }
        audit = createIdentityToolAudit(store);
    }
    // One generic path per registry entry: same broker, same audit, the entry's own profile, hosts and request rules.
    const fetchFor = new Map(DELEGATED_TOOL_REGISTRY.map((entry) => [entry.delegation, {
        entry,
        fetchFor: createIdentityDelegatedFetch(entry, {
            broker,
            audit,
            resolveIdentity: (sessionId) => catalog.getSessionIdentity(sessionId),
            organization,
            env,
            log,
            ...(options.fetch ? { fetch: options.fetch } : {}),
        }),
    }]));
    const storage = identityToolContextStorage();
    // The guard wraps the session's outer handler, so the durable session id comes from the session itself.
    const bindInvocation = (invocation: any, durableSessionId: string | undefined,
        opts: { sendGate?: IdentitySendGate; workflow?: IdentityToolCallWorkflowContext } | undefined): any => {
        // The gate and the Workflow context come only from the host's entry point, never from the invocation.
        const bound = { ...(invocation ?? {}), sendGate: opts?.sendGate, identityWorkflow: opts?.workflow };
        return durableSessionId ? { ...bound, durableSessionId } : bound;
    };
    const delegates = new Map<string, IdentityToolDelegate>();
    for (const { entry, fetchFor: forInvocation } of fetchFor.values()) {
        const delegate: IdentityToolDelegate = (handler, durableSessionId, opts) => async (args, invocation) => {
            const bound = bindInvocation(invocation, durableSessionId, opts);
            // The context carries only this entry's fetch.
            const context = Object.freeze({ mode: "user" as const, [entry.contextKey]: forInvocation(bound) }) as IdentityToolContext;
            return storage.run(context, () => handler(args, invocation));
        };
        trustIdentityToolDelegate(delegate, entry.delegation);
        delegates.set(entry.delegation, delegate);
    }
    return {
        delegate: delegates.get(IDENTITY_ADO_FETCH_DELEGATION)!,
        kustoDelegate: delegates.get(IDENTITY_KUSTO_FETCH_DELEGATION),
        delegates,
        audit,
    };
}

/**
 * Attach the delegation to the statically registered tools that ask for it: ado_rest with its own marker gets the
 * ADO delegate, and a tool marked IDENTITY_KUSTO_FETCH_DELEGATION gets the Kusto delegate. A marked tool becomes an
 * owner-token tool even on a worker without a delegation, so a Run-as-me session offers it and refuses it with a
 * clear message. Tools without a marker get nothing, so a Run-as-me session refuses them. A second tool with the
 * same marked name in one batch gets nothing.
 */
export function attachIdentityToolDelegates(tools: Iterable<Tool<any>>, delegation: IdentityAdoDelegation | null): number {
    let attached = 0;
    const seen = new Set<string>();
    for (const tool of tools) {
        const t = tool as any;
        const entry = delegatedEntryForTool(t);
        // A marker entry's tool becomes delegated in the policy; a name that already has another class never does.
        if (!entry || (entry.toolMatch === "marker" && !registerIdentityOwnerTokenTool(t.name))) continue;
        if (seen.has(t.name)) {
            delete t.identityDelegate;
            continue;
        }
        seen.add(t.name);
        // The delegate that is trusted to serve this entry's binding; no tool-name or binding-specific branch.
        const delegate = [delegation?.delegates?.get(entry.delegation), delegation?.delegate, delegation?.kustoDelegate]
            .find((d) => trustedIdentityDelegateBinding(d) === entry.delegation);
        if (delegate) {
            t.identityDelegate = delegate;
            attached++;
        }
    }
    return attached;
}
