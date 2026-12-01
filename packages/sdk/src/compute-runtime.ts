/**
 * Keeping model credentials on the worker while the Copilot runtime runs somewhere else.
 *
 * The worker stays the trusted side. Two pieces:
 *
 *   redactProviderSecrets       the model provider config sent to the remote runtime carries placeholders, not keys
 *   RemoteRuntimeRequestHandler every model request the runtime makes comes back through the worker, which checks it against the session's grant, swaps the
 *                               placeholders for the real credentials and sends it; anything outside the grant is refused, never sent
 *
 * The handler extends the worker's own `ByokRequestCompatibility` (copilot-client.ts), so the worker's tool-catalog adaptation applies to a remote runtime
 * exactly as it does to a local one. None of this depends on the provider of the compute host.
 */
import { randomBytes } from "node:crypto";
import type { CopilotRequestContext, CopilotWebSocketHandler } from "@github/copilot-sdk";
import { isPlainRecord } from "./compute-target.js";
import { ByokRequestCompatibility } from "./copilot-client.js";
import { RemoteRuntimeError } from "./remote-runtime.js";

const PLACEHOLDER_PREFIX = "pilotswarm-worker-secret";

/**
 * @internal Fields permitted in a model provider config forwarded to an untrusted remote runtime (strict allowlist). A contract test holds this list to exactly
 * the fields the worker's model catalog produces, so a new provider field fails CI until someone decides how a remote runtime gets it.
 */
export const REMOTE_PROVIDER_FIELDS = Object.freeze([
    "type",
    "baseUrl",
    "wireApi",
    "azure",
    "apiKey",
    "bearerToken",
    "bearerTokenProvider",
    "headers",
] as const);
/** @internal The fields of `azure` permitted on a remote runtime. */
export const REMOTE_PROVIDER_AZURE_FIELDS = Object.freeze(["apiVersion"] as const);
const ALLOWED_REMOTE_PROVIDER_KEYS: ReadonlySet<string> = new Set(REMOTE_PROVIDER_FIELDS);
const ALLOWED_REMOTE_AZURE_KEYS: ReadonlySet<string> = new Set(REMOTE_PROVIDER_AZURE_FIELDS);

/** Header names allowed to receive substituted `apiKey` or `bearerToken` placeholders (lowercase). */
const API_KEY_ALLOWED_HEADERS = Object.freeze(["authorization", "api-key", "x-api-key"] as const);
const BEARER_ALLOWED_HEADERS = Object.freeze(["authorization"] as const);

/**
 * The model endpoints a remote runtime may call, by method, as the path that follows its grant's path prefix. A provider credential often opens much
 * more than a model turn needs (files, batches, stored completions, fine-tuning); a remote runtime gets inference, token counting and the model list.
 * Each may also follow `v1/`, so a base URL without a version path still works for a provider whose client adds one.
 */
const REMOTE_MODEL_ENDPOINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
    POST: Object.freeze(["chat/completions", "responses", "messages", "messages/count_tokens"]),
    GET: Object.freeze(["models"]),
});

/**
 * Request headers a remote runtime may set that are never forwarded: ones a proxy or gateway in front of the model provider may read as the request's
 * host, path, method or client, hop-by-hop connection headers, and cookies. An entry ending in `*` covers every name with that prefix.
 */
const REMOTE_DROPPED_REQUEST_HEADERS = Object.freeze([
    "host", "forwarded", "x-forwarded-*", "x-real-ip", "x-original-*", "x-rewrite-url", "x-http-method-override", "via",
    "connection", "keep-alive", "te", "trailer", "upgrade", "proxy-*", "cookie",
] as const);

/** What the worker keeps for one placeholder: how to resolve the real credential and which header names may carry it. */
export interface RemoteSecretEntry {
    readonly resolve: () => Promise<string> | string;
    readonly allowedHeaders: readonly string[];
}

/** What the worker keeps for one session: placeholder → secret entry. */
export type RemoteSecretMap = Map<string, RemoteSecretEntry>;

/**
 * What a remote session's model requests may do: reach the model endpoints (REMOTE_MODEL_ENDPOINTS) of one origin under one path prefix (the session's model
 * provider), with these placeholders swapped for real credentials in their permitted headers only. Anything else is refused.
 */
export interface RemoteSessionGrant {
    secrets: RemoteSecretMap;
    origin: string;
    pathPrefix: string;
    /** The binding the grant was made for. A request handler serves the binding of the first grant it uses; a grant without one stands for itself. */
    binding?: symbol;
}

/**
 * Allowlist and redact a provider config before sending it to a remote runtime. Unknown fields (which might carry credentials) are refused rather than forwarded.
 * Placeholders carry the session id and a fresh random nonce and are bound to the exact header name(s) allowed to receive the real credential.
 */
export function redactProviderSecrets<T extends Record<string, any> | undefined>(
    provider: T,
    sessionId: string,
): { provider: T; secrets: RemoteSecretMap } {
    const secrets: RemoteSecretMap = new Map();
    if (!provider) return { provider, secrets };
    if (!isPlainRecord(provider)) {
        throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "remote model provider config must be a plain object");
    }
    for (const key of Object.keys(provider)) {
        if (!ALLOWED_REMOTE_PROVIDER_KEYS.has(key)) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", `remote model provider field "${key}" is not allowed on a remote runtime`);
        }
    }
    const out: Record<string, any> = {};
    for (const field of ["type", "baseUrl", "wireApi"] as const) {
        const value = provider[field];
        if (value === undefined) continue;
        if (typeof value !== "string") {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", `remote model provider ${field} must be a string`);
        }
        out[field] = value;
    }
    if (provider.azure !== undefined) {
        if (!isPlainRecord(provider.azure)) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "remote model provider azure options must be a plain object");
        }
        const safeAzure: Record<string, unknown> = {};
        for (const key of Object.keys(provider.azure)) {
            if (!ALLOWED_REMOTE_AZURE_KEYS.has(key)) {
                throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", `remote model provider azure field "${key}" is not allowed on a remote runtime`);
            }
            const value = provider.azure[key];
            if (typeof value !== "string") {
                throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", `remote model provider azure ${key} must be a string`);
            }
            safeAzure[key] = value;
        }
        out.azure = safeAzure;
    }

    const nonce = randomBytes(16).toString("hex");
    const tag = (field: string) => `${PLACEHOLDER_PREFIX}-${field}-${sessionId}-${nonce}`;
    if (provider.apiKey !== undefined) {
        if (typeof provider.apiKey !== "string") {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "remote model provider apiKey must be a string");
        }
        if (provider.apiKey) {
            const real = provider.apiKey;
            out.apiKey = tag("apiKey");
            secrets.set(out.apiKey, { resolve: () => real, allowedHeaders: API_KEY_ALLOWED_HEADERS });
        }
    }
    if (provider.bearerToken !== undefined) {
        if (typeof provider.bearerToken !== "string") {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "remote model provider bearerToken must be a string");
        }
        if (provider.bearerToken) {
            const real = provider.bearerToken;
            out.bearerToken = tag("bearerToken");
            secrets.set(out.bearerToken, { resolve: () => real, allowedHeaders: BEARER_ALLOWED_HEADERS });
        }
    }
    if (provider.bearerTokenProvider !== undefined) {
        if (typeof provider.bearerTokenProvider !== "function") {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "remote model provider bearerTokenProvider must be a function");
        }
        const real = provider.bearerTokenProvider;
        const placeholder = tag("bearerTokenProvider");
        // The runtime still asks for a token per request; it gets the placeholder, and the worker substitutes a fresh real token.
        out.bearerTokenProvider = async () => placeholder;
        secrets.set(placeholder, { resolve: () => real(), allowedHeaders: BEARER_ALLOWED_HEADERS });
    }
    if (provider.headers !== undefined) {
        if (!isPlainRecord(provider.headers)) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "remote model provider headers must be a plain object");
        }
        // Fixed request headers may carry credentials too; treat every value as one and pin it to that exact header name.
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(provider.headers)) {
            if (typeof value !== "string") {
                throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", `remote model provider header "${name}" must be a string`);
            }
            if (!value) continue;
            const lower = name.toLowerCase();
            const placeholder = tag(`header-${lower}`);
            headers[name] = placeholder;
            secrets.set(placeholder, { resolve: () => value, allowedHeaders: Object.freeze([lower]) });
        }
        out.headers = headers;
    }
    return { provider: out as T, secrets };
}

/** `localhost`, `127.0.0.0/8` and `::1`: a model provider on the worker's own host. A name below `localhost` may resolve anywhere. */
function isLoopbackHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    if (host === "localhost" || host === "[::1]") return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * The grant for a session's model provider: its base URL pins the origin and path prefix. A provider config without a usable base URL gets no grant.
 * The URL must be `https:` (plain `http:` is accepted only for a loopback host), must not carry credentials, and must not carry query strings or fragments
 * (which could hold API keys such as `?api-key=` or `?code=` that would otherwise cross verbatim into the remote runtime).
 */
export function remoteSessionGrant(baseUrl: unknown, secrets: RemoteSecretMap): RemoteSessionGrant | null {
    if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
    let url: URL;
    try {
        url = new URL(baseUrl.trim());
    } catch {
        return null;
    }
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) return null;
    const pathPrefix = url.pathname.replace(/\/+$/, "") + "/";
    return { secrets, origin: url.origin, pathPrefix };
}

/** Whether a string still holds a worker placeholder (it must never leave the worker unswapped). */
export function containsWorkerPlaceholder(value: string): boolean {
    return value.includes(PLACEHOLDER_PREFIX);
}

const DOT_SEGMENT_OR_BACKSLASH = /(^|\/)\.\.?(\/|$)|\\/;
const ENCODED_DOT_SLASH_OR_BACKSLASH = /%2e|%2f|%5c/i;

/**
 * A dot segment, a backslash, or an encoded dot, slash or backslash, in the path or after decoding it once; and any double encoding (`%25`), which a
 * gateway that decodes again could turn into one of those.
 */
function hasPathTraversal(rawPathname: string): boolean {
    if (/%25/i.test(rawPathname) || DOT_SEGMENT_OR_BACKSLASH.test(rawPathname) || ENCODED_DOT_SLASH_OR_BACKSLASH.test(rawPathname)) return true;
    let decoded: string;
    try {
        decoded = decodeURIComponent(rawPathname);
    } catch {
        return true;
    }
    return DOT_SEGMENT_OR_BACKSLASH.test(decoded) || ENCODED_DOT_SLASH_OR_BACKSLASH.test(decoded);
}

/** @internal exported for tests. Throws when the request is outside the grant. */
export function checkModelRequest(request: Request, grant: RemoteSessionGrant): void {
    let url: URL;
    try {
        url = new URL(request.url);
    } catch {
        throw new Error("refusing a model request: its URL does not parse");
    }
    if (url.origin !== grant.origin) {
        throw new Error(`refusing a model request to ${url.origin}: this session's model provider is ${grant.origin}`);
    }
    if (url.username || url.password) throw new Error("refusing a model request: its URL carries credentials");
    if (hasPathTraversal(url.pathname)) {
        throw new Error("refusing a model request outside this session's model provider path");
    }
    const pathname = url.pathname.replace(/\/+$/, "") + "/";
    if (!pathname.startsWith(grant.pathPrefix)) {
        throw new Error("refusing a model request outside this session's model provider path");
    }
    const endpoints = Object.hasOwn(REMOTE_MODEL_ENDPOINTS, request.method) ? REMOTE_MODEL_ENDPOINTS[request.method] : undefined;
    if (!endpoints) {
        throw new Error(`refusing a model request with method ${request.method}`);
    }
    const endpoint = pathname.slice(grant.pathPrefix.length, -1).replace(/^v1\//, "");
    if (!endpoints.includes(endpoint)) {
        throw new Error(`refusing a model request: ${request.method} to this path is not a model endpoint a remote runtime may call`);
    }
}

/** @internal exported for tests. Whether a request header a remote runtime set is dropped before the request is sent (REMOTE_DROPPED_REQUEST_HEADERS). */
export function isDroppedRemoteHeader(name: string): boolean {
    const lower = name.toLowerCase();
    return REMOTE_DROPPED_REQUEST_HEADERS.some((entry) => (entry.endsWith("*") ? lower.startsWith(entry.slice(0, -1)) : lower === entry));
}

/**
 * @internal exported for tests. The request without the headers a remote runtime may not set (isDroppedRemoteHeader). A header that holds a worker
 * placeholder came from the provider config and stays: injectSecrets checks it against the header names its credential is pinned to.
 */
export function dropRemoteHeaders(request: Request): Request {
    const dropped = [...request.headers].filter(([name, value]) => isDroppedRemoteHeader(name) && !containsWorkerPlaceholder(value)).map(([name]) => name);
    if (dropped.length === 0) return request;
    const headers = new Headers(request.headers);
    for (const name of dropped) headers.delete(name);
    return new Request(request, { headers });
}

/**
 * The request handler for a remote runtime, made for one session: a request whose runtime-reported `context.sessionId` names another session is refused
 * (so a shared host cannot use another bound session's grant), and one that names none is that session's. It serves one binding of that session, the
 * one whose grant it first uses: another binding's grant (a later turn's) is refused, with or without credentials. For each model request it checks the
 * destination and endpoint against the session's current grant, drops the routing and connection headers the remote runtime set, swaps placeholders
 * strictly in their permitted headers, and forwards with redirects refused, unless the grant ended or was replaced before the send (while the
 * credentials were resolved or the body was read for the tool-catalog adaptation). WebSocket transports are refused.
 */
export class RemoteRuntimeRequestHandler extends ByokRequestCompatibility {
    /** The binding this handler serves: that of the first grant it used. */
    private servedBinding: unknown;

    constructor(
        private readonly expectedSessionId: string,
        private readonly grantFor: (sessionId: string) => RemoteSessionGrant | undefined,
        toolCatalog?: ConstructorParameters<typeof ByokRequestCompatibility>[0],
    ) {
        super(toolCatalog);
        if (typeof expectedSessionId !== "string" || !expectedSessionId) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_INVALID", "a remote model request handler serves one session and needs its id");
        }
    }

    protected override async sendRequest(request: Request, context: CopilotRequestContext): Promise<Response> {
        const sessionId = this.expectedSessionId;
        if (context.sessionId && context.sessionId !== sessionId) {
            throw new Error("refusing a model request: session does not match this runtime's bound session");
        }
        const grant = this.grantFor(sessionId);
        if (!grant) throw new Error("refusing a model request: this session holds no model grant on this worker");
        // A runtime opened for one turn never uses a later turn's grant. A grant made again for the same binding (an open retried on it) is still
        // that binding's.
        const binding = grant.binding ?? grant;
        this.servedBinding ??= binding;
        if (this.servedBinding !== binding) {
            throw new Error("refusing a model request: this runtime was bound for an earlier turn of this session");
        }
        checkModelRequest(request, grant);
        const injected = await injectSecrets(dropRemoteHeaders(request), grant.secrets);
        // The binding may be released, or a new turn granted, while a token is fetched or the body is read: checked with nothing awaited between
        // the check and the send, so nothing is sent on a grant that is no longer current.
        return this.sendAdapted(new Request(injected, { redirect: "error" }), context, () => {
            if (this.grantFor(sessionId) !== grant) {
                throw new Error("refusing a model request: this session's model grant ended before the request was sent");
            }
        });
    }

    protected override async openWebSocket(_context: CopilotRequestContext): Promise<CopilotWebSocketHandler> {
        throw new Error("refusing a model WebSocket from a remote runtime: not supported");
    }
}

/** @internal exported for tests */
export async function injectSecrets(request: Request, secrets: RemoteSecretMap | undefined): Promise<Request> {
    let headers: Headers | null = null;
    for (const [name, value] of request.headers) {
        if (!containsWorkerPlaceholder(value)) continue;
        const lowerName = name.toLowerCase();
        let next = value;
        for (const [placeholder, entry] of secrets ?? []) {
            if (!next.includes(placeholder)) continue;
            if (!entry.allowedHeaders.includes(lowerName)) {
                throw new Error(`refusing a model request: credential placeholder is not allowed in header "${name}"`);
            }
            next = next.split(placeholder).join(await entry.resolve());
        }
        if (containsWorkerPlaceholder(next)) {
            throw new Error(`refusing a model request: header "${name}" holds a credential placeholder this worker cannot resolve`);
        }
        headers ??= new Headers(request.headers);
        headers.set(name, next);
    }
    return headers ? new Request(request, { headers }) : request;
}
