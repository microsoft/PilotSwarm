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
/** The one text an `authorization` header may hold before a placeholder. */
const BEARER_PREFIX = "Bearer ";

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
 * Request headers that are never forwarded from a remote runtime, whatever they hold: ones a proxy or gateway in front of the model provider may read as
 * the request's host, path, method or client, hop-by-hop connection headers, and cookies. A provider config that defines one is refused, so none is
 * ever forwarded as a provider-config header and no credential placeholder belongs in one. An entry ending in `*` covers every name with that prefix.
 */
const REMOTE_DROPPED_REQUEST_HEADERS = Object.freeze([
    "host", "forwarded", "x-forwarded-*", "x-real-ip", "x-original-*", "x-rewrite-url", "x-http-method-override", "via",
    "connection", "keep-alive", "te", "trailer", "upgrade", "proxy-*", "cookie",
] as const);

/**
 * The only request headers forwarded from a remote runtime besides those that carry its grant's credentials and provider-config values (each of which
 * must hold exactly its placeholder): what a model client needs to describe its request (content type, accepted response, user agent, request id), the
 * version header of the messages API, and the telemetry headers model client libraries send (every name with the prefix below). Every other header is
 * dropped, whatever it holds, so none the runtime adds can route the request, pick a model or deployment, name an account or project, or turn on a
 * beta feature (a provider config may still set such a header for every request).
 */
const REMOTE_FORWARDED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
    "content-type", "accept", "user-agent", "x-request-id", "anthropic-version",
]);
const REMOTE_FORWARDED_REQUEST_HEADER_PREFIX = "x-stainless-";

/** What the worker keeps for one placeholder: how to resolve the real credential and which header names may carry it. */
export interface RemoteSecretEntry {
    readonly resolve: () => Promise<string> | string;
    readonly allowedHeaders: readonly string[];
}

/** What the worker keeps for one session: placeholder → secret entry. */
export type RemoteSecretMap = Map<string, RemoteSecretEntry>;

/**
 * What a remote session's model requests may do: reach the model endpoints (REMOTE_MODEL_ENDPOINTS) of one origin under one path prefix (the session's model
 * provider), with exactly the query the provider takes, for the session's model only, and with these placeholders swapped for real credentials in their
 * permitted headers only. Anything else is refused.
 */
export interface RemoteSessionGrant {
    secrets: RemoteSecretMap;
    origin: string;
    pathPrefix: string;
    /** The only query a request may carry, in canonical form (canonicalQuery); empty when the provider takes none. */
    query: string;
    /** The model every request body must name: the one the worker resolved for the session's turn. A grant without one admits no request with a body. */
    model?: string;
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
            if (isDroppedRemoteHeader(name)) {
                throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED",
                    `remote model provider header "${name}" is a routing, connection or cookie header, which no request of a remote runtime carries`);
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
 * (which could hold API keys such as `?api-key=` or `?code=` that would otherwise cross verbatim into the remote runtime). So the base URL gives a
 * request no query; the only one it may carry is `api-version` with the provider config's own `azure.apiVersion` (`apiVersion`), which the runtime adds
 * to the requests of a provider configured with one. `model`: the model the requests must name (checkRequestModel).
 */
export function remoteSessionGrant(baseUrl: unknown, secrets: RemoteSecretMap, pins: { apiVersion?: string; model?: string } = {}): RemoteSessionGrant | null {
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
    const query = new URLSearchParams(pins.apiVersion ? { "api-version": pins.apiVersion } : {});
    return { secrets, origin: url.origin, pathPrefix, query: canonicalQuery(query), ...(pins.model ? { model: pins.model } : {}) };
}

/** A query's parameters, sorted by name and then value, as one string: two queries with the same parameters compare equal in any order. */
function canonicalQuery(params: URLSearchParams): string {
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return new URLSearchParams([...params].sort(([nameA, valueA], [nameB, valueB]) => order(nameA, nameB) || order(valueA, valueB))).toString();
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
    // A gateway may read its own parameters (a key, a deployment, a route) from the query: only the provider's own is sent, exactly.
    if (canonicalQuery(url.searchParams) !== grant.query) {
        throw new Error("refusing a model request: its query is not exactly the one this session's model provider takes");
    }
}

/**
 * @internal exported for tests. The largest request body a remote runtime may send, in bytes. The worker holds a body in memory to check and send it
 * (as bytes, as text, parsed and serialized again), so this bounds what one request can make it hold; a model request with several images inline stays
 * well under it.
 */
export const REMOTE_MODEL_REQUEST_MAX_BODY_BYTES = 32 * 1024 * 1024;

/** The request's body as text. Past REMOTE_MODEL_REQUEST_MAX_BODY_BYTES the request is refused: its body is read no further and none of it decoded. */
async function readCappedBody(request: Request): Promise<string> {
    if (!request.body) return "";
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
        size += next.value.byteLength;
        if (size > REMOTE_MODEL_REQUEST_MAX_BODY_BYTES) {
            reader.cancel().catch(() => {});
            throw new Error(`refusing a model request: its body is larger than ${REMOTE_MODEL_REQUEST_MAX_BODY_BYTES} bytes`);
        }
        chunks.push(next.value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks, size));
}

/**
 * @internal exported for tests. Throws unless the request is for the grant's model, and returns the body to send in its place: the object that was
 * checked, serialized again, so the provider reads exactly what was checked (a key the runtime wrote twice, which another parser may read the other way,
 * goes out once, as checked). Every model endpoint a remote runtime may POST to (chat completions, responses, messages and their token count) takes the
 * model in its JSON body, so a POST whose body is not a JSON object naming the grant's model, as a string, is refused; a GET (the model list) has no body.
 * Reads the request's body.
 */
export async function checkRequestModel(request: Request, grant: RemoteSessionGrant): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (request.method === "GET") return undefined;
    const text = await readCappedBody(request);
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        body = undefined;
    }
    const model = isPlainRecord(body) ? body.model : undefined;
    if (typeof model !== "string") throw new Error("refusing a model request: its body names no model");
    if (!grant.model || model !== grant.model) {
        throw new Error(`refusing a model request: its body names another model than this session's (${grant.model ?? "none granted"})`);
    }
    return new TextEncoder().encode(JSON.stringify(body));
}

/** The URL a checked request is sent to: its origin and path, with the grant's own query (checkModelRequest compared the request's to it, decoded). */
function grantedRequestUrl(request: Request, grant: RemoteSessionGrant): string {
    const url = new URL(request.url);
    url.search = grant.query;
    return url.href;
}

/** @internal exported for tests. Whether a request header a remote runtime set is dropped before the request is sent (REMOTE_DROPPED_REQUEST_HEADERS). */
export function isDroppedRemoteHeader(name: string): boolean {
    const lower = name.toLowerCase();
    return REMOTE_DROPPED_REQUEST_HEADERS.some((entry) => (entry.endsWith("*") ? lower.startsWith(entry.slice(0, -1)) : lower === entry));
}

/** The header names that carry a credential or a provider-config value of `secrets`: each must hold exactly its placeholder (injectSecrets). */
function credentialHeaderNames(secrets: RemoteSecretMap | undefined): Set<string> {
    const names = new Set<string>();
    for (const entry of secrets?.values() ?? []) for (const name of entry.allowedHeaders) names.add(name);
    return names;
}

/**
 * @internal exported for tests. The headers of a remote runtime's request that are forwarded: those of REMOTE_FORWARDED_REQUEST_HEADERS and those that
 * carry a credential or a provider-config value of `secrets`. Every other is dropped, whatever it holds, a placeholder too, and so is a routing,
 * connection or cookie header (isDroppedRemoteHeader) in any case.
 */
export function forwardedRemoteHeaders(headers: Headers, secrets: RemoteSecretMap | undefined): Headers {
    const credentialHeaders = credentialHeaderNames(secrets);
    const forwarded = new Headers();
    for (const [name, value] of headers) {
        if (isDroppedRemoteHeader(name)) continue;
        if (REMOTE_FORWARDED_REQUEST_HEADERS.has(name) || name.startsWith(REMOTE_FORWARDED_REQUEST_HEADER_PREFIX) || credentialHeaders.has(name)) {
            forwarded.set(name, value);
        }
    }
    return forwarded;
}

/**
 * The request handler for a remote runtime, made for one session: a request whose runtime-reported `context.sessionId` names another session is refused
 * (so a shared host cannot use another bound session's grant), and one that names none is that session's. It serves one binding of that session: the
 * one it is pinned to (pinBinding), or else the one whose grant it first uses. Another binding's grant (a later turn's) is refused, with or without credentials.
 * A handler made with `requirePin` refuses every request until it is pinned, and one that was revoked refuses every request. For each model request it checks the
 * destination, endpoint, query and model against the session's current grant, forwards only the allowed headers (forwardedRemoteHeaders), swaps
 * placeholders strictly in their permitted headers, and sends the grant's query and the checked body, with redirects refused, unless the grant ended or
 * was replaced, or the handler revoked, before the send (while the body was read, the credentials were resolved or the body was read again for the tool-catalog adaptation).
 * WebSocket transports are refused.
 */
export class RemoteRuntimeRequestHandler extends ByokRequestCompatibility {
    /** The binding this handler serves: the one it was pinned to, or that of the first grant it used. */
    private servedBinding: unknown;
    private revoked = false;
    private readonly requirePin: boolean;

    /** `options.requirePin`: serve no request before pinBinding (a store-owned turn's handler); without it the handler serves the binding whose grant it first uses. */
    constructor(
        private readonly expectedSessionId: string,
        private readonly grantFor: (sessionId: string) => RemoteSessionGrant | undefined,
        toolCatalog?: ConstructorParameters<typeof ByokRequestCompatibility>[0],
        options: { requirePin?: boolean } = {},
    ) {
        super(toolCatalog);
        this.requirePin = options.requirePin === true;
        if (typeof expectedSessionId !== "string" || !expectedSessionId) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_INVALID", "a remote model request handler serves one session and needs its id");
        }
    }

    /**
     * Pin this handler to one binding, the token `bindRemoteRuntime` returned, before it serves a request: it then serves that binding's grant only, so a client that
     * made no request in its own turn never serves a later turn's grant. A handler already serving another binding is refused.
     */
    pinBinding(binding: symbol): void {
        if (this.revoked || typeof binding !== "symbol" || (this.servedBinding !== undefined && this.servedBinding !== binding)) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_INVALID", "a remote model request handler serves one binding; it cannot be pinned to another");
        }
        this.servedBinding = binding;
    }

    /** Refuse every later request, whatever binding or grant is current: the turn this handler was made for has ended. Idempotent. */
    revoke(): void {
        this.revoked = true;
    }

    protected override async sendRequest(request: Request, context: CopilotRequestContext): Promise<Response> {
        const sessionId = this.expectedSessionId;
        if (context.sessionId && context.sessionId !== sessionId) {
            throw new Error("refusing a model request: session does not match this runtime's bound session");
        }
        if (this.revoked) throw new Error("refusing a model request: this runtime's turn ended");
        if (this.requirePin && this.servedBinding === undefined) throw new Error("refusing a model request: this runtime's turn has not bound it");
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
        // What was checked is what is sent: the grant's query, the checked body (its length computed again) and the allowed headers.
        const body = await checkRequestModel(request, grant);
        const headers = forwardedRemoteHeaders(request.headers, grant.secrets);
        const checked = new Request(grantedRequestUrl(request, grant), { method: request.method, headers, body });
        const injected = await injectSecrets(checked, grant.secrets);
        // The binding may be released, the handler revoked, or a new turn granted, while the body is read or a token is fetched: checked with nothing awaited between
        // the check and the send, so nothing is sent on a grant that is no longer current.
        return this.sendAdapted(new Request(injected, { redirect: "error" }), context, () => {
            if (this.revoked || this.grantFor(sessionId) !== grant) {
                throw new Error("refusing a model request: this session's model grant ended before the request was sent");
            }
        });
    }

    protected override async openWebSocket(_context: CopilotRequestContext): Promise<CopilotWebSocketHandler> {
        throw new Error("refusing a model WebSocket from a remote runtime: not supported");
    }
}

/**
 * @internal exported for tests. The request with each placeholder swapped for its real credential. A header that holds one must be one of the header
 * names the credential is pinned to, and its value must be exactly the placeholder, or exactly `Bearer <placeholder>` in `authorization`: no text the
 * remote runtime chose goes out next to a credential. Anything else that holds a placeholder is refused, and so is a header that a credential or a
 * provider-config value is pinned to but that holds none: the remote runtime cannot set its own value there.
 */
export async function injectSecrets(request: Request, secrets: RemoteSecretMap | undefined): Promise<Request> {
    const credentialHeaders = credentialHeaderNames(secrets);
    let headers: Headers | null = null;
    for (const [name, value] of request.headers) {
        const lowerName = name.toLowerCase();
        if (!containsWorkerPlaceholder(value)) {
            if (credentialHeaders.has(lowerName)) {
                throw new Error(`refusing a model request: header "${name}" must hold exactly its credential placeholder, not a value of its own`);
            }
            continue;
        }
        const bearer = lowerName === "authorization" && value.startsWith(BEARER_PREFIX);
        const placeholder = bearer ? value.slice(BEARER_PREFIX.length) : value;
        const entry = secrets?.get(placeholder);
        const held = entry ?? [...secrets ?? []].find(([known]) => value.includes(known))?.[1];
        if (held && !held.allowedHeaders.includes(lowerName)) {
            throw new Error(`refusing a model request: credential placeholder is not allowed in header "${name}"`);
        }
        if (!entry) {
            throw new Error(held
                ? `refusing a model request: header "${name}" must hold exactly its credential placeholder, with no other text`
                : `refusing a model request: header "${name}" holds a credential placeholder this worker cannot resolve`);
        }
        const real = await entry.resolve();
        headers ??= new Headers(request.headers);
        headers.set(name, bearer ? `${BEARER_PREFIX}${real}` : real);
    }
    return headers ? new Request(request, { headers }) : request;
}
