/**
 * IDENT-MANIFEST step 4: the session-bound dispatch gate in front of every HTTP MCP server.
 *
 * No HTTP MCP server reaches its upstream without PilotSwarm deciding the call. The session manager gives the Copilot
 * CLI a local endpoint of this gate per (session, server) (127.0.0.1, an unguessable path) instead of the server: the
 * CLI holds no upstream URL and no header. An endpoint is bound to the session, the server's trusted canonical id and the
 * fingerprint of its published transport binding. For every request the gate:
 *   1. takes the server from the endpoint's binding, never from the request, and the tool from `params.name`;
 *   2. resolves the session's trusted caller X and decides the call on the CURRENT row with the one evaluator
 *      (X in visibleTo; Y = X for inherit, else the declared id);
 *   3. chooses Y's credential route with the executor credential primitive (mcpExecutorRoute): none for a public
 *      binding, the configured headers for the default identity, the owner's user fetch for an owner-bound identity, a
 *      custom identity's own provider. A transport that cannot honor Y is refused (TOOL_RUN_AS_DENIED);
 *   4. right before the upstream send, after every await (caller lookup, token fetch, approval wait), checks again that
 *      the policy generation, the published binding, the decision and Y are those the call was authorized under; any
 *      change is refused with MCP_DISPATCH_STALE and nothing is sent: never a credential switch.
 * A refusal answers a JSON-RPC error: no approval, no token, no send. Protocol traffic (initialize, listings,
 * notifications, ping) needs the caller admitted to at least one method; it carries Y's credential only when every
 * admitted method runs as that one Y, and none otherwise. tools/list answers are narrowed to the admitted methods. A
 * batch, an unknown method, an unparseable body and stream resumption (GET, DELETE) are refused
 * (MCP_ROUTE_UNSUPPORTED / 405). A publication that changes or removes a binding closes its endpoints at once.
 * A native task's endpoint is opened with the task's exact methods: any other tools/call is TOOL_CALLER_DENIED (nothing
 * sent), and admission, credentials and listings cover only those methods.
 */
import http from "node:http";
import { randomBytes } from "node:crypto";
import {
    MCP_DISPATCH_STALE, identityRegistry, mcpPackageServicePeriod, mcpToolPolicyGeneration,
    onMcpToolPolicyPublished, type McpTransportBinding, type PublishedMcpBinding,
} from "./identity-registry.js";
import { getIdentityTokenResource, resolveIdentityTokenResources } from "./identity-token-resources.js";
import { mcpToolIdentityDecision, TOOL_CALLER_DENIED, TOOL_RUN_AS_DENIED } from "./tool-identity-check.js";
import { classifyMcpBody, mcpExecutorRoute, mcpProtocolAdmission, mcpServingBinding, mcpTargetHostAllowed, MCP_ROUTE_UNSUPPORTED, type McpExecutorRoute } from "./mcp-dispatch.js";

const MAX_BODY_BYTES = 4 * 1_048_576;
/** Request headers the CLI may pass through (never a credential). */
const PASS_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version"];
const RESPONSE_HEADERS = ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"];

export interface McpHttpGateOpen {
    sessionId: string;
    /** The CLI's server name. */
    server: string;
    /** The trusted canonical server id its rows and published binding are declared under. */
    canonicalId: string;
    /**
     * A package server ("pkg:" id): the definition its session was composed with, from the trusted capability source or the
     * bound agent (mcpServingBinding). A deployment id never uses it.
     */
    attached?: McpTransportBinding;
    /** The service period its definition was read in (mcpPackageServicePeriod); absent: now. An ended one is refused. */
    period?: number;
    /**
     * A native task's endpoint: the task's exact methods. Only these are decided and forwarded (any other tools/call is
     * TOOL_CALLER_DENIED, nothing sent), and protocol traffic and tools/list cover only these. Absent: every method the
     * rows admit for the session's caller.
     */
    methods?: readonly string[];
}

export interface McpHttpGateHost {
    /** A local endpoint for this session and server's published HTTP binding; the CLI is given only this URL. */
    open(request: McpHttpGateOpen): Promise<{ url: string }>;
    closeSession(sessionId: string): void;
    closeAll(): Promise<void>;
    /** The published binding a local endpoint URL stands for (audit and tests); null for any other URL. */
    describe(url: string): (Omit<McpHttpGateOpen, "methods"> & { binding: McpTransportBinding; methods?: string[] }) | null;
}

/** What one upstream send looked like (tests and audit): never the credential itself. */
export interface McpHttpGateSendRecord {
    sessionId: string;
    server: string;
    method: string;
    tool: string | null;
    /** Y, the executor the call runs as (null only for protocol traffic whose admitted methods run as several). */
    executor: string | null;
    credential: "none" | "configured" | "user" | "provider";
}

/**
 * The owner's route: sends one request with the owner's token through the user fetch (the broker, the verified owner,
 * the approval and the audit), and calls `assertBeforeSend` as its last step before the send.
 */
export type McpHttpGateUserSend = (request: {
    sessionId: string;
    server: string;
    resource: ReturnType<typeof getIdentityTokenResource>;
    url: URL;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
    assertBeforeSend: () => void;
    /** Aborted when the caller goes away: a wait for the owner's sign-in ends too. */
    signal?: AbortSignal;
}) => Promise<Response>;

export interface McpHttpGateOptions {
    /** The session's trusted caller X. */
    callerIdentity: (sessionId: string) => Promise<string | null | undefined>;
    /** Plain upstream fetch (public and configured routes, and a custom provider's bearer token). */
    fetch?: typeof fetch;
    /** The owner's route (null: an owner-bound executor is refused). */
    userSend?: (() => McpHttpGateUserSend | null) | null;
    env?: Record<string, string | undefined>;
    log?: (message: string) => void;
    /** Called for every upstream send, right before it is made. */
    onSend?: (record: McpHttpGateSendRecord) => void;
}

interface Endpoint {
    sessionId: string;
    server: string;
    canonicalId: string;
    fingerprint: string;
    /** mcpPackageServicePeriod when it was opened. */
    period: number;
    /** The definition a package server's endpoint was opened with. */
    attached: McpTransportBinding | undefined;
    /** A native task's methods (McpHttpGateOpen.methods); null: every admitted method. */
    methods: ReadonlySet<string> | null;
    /** The answers in progress: closing the session ends the ones that stream. */
    open: Set<http.ServerResponse>;
}

/** The caller's admitted methods on an endpoint and their executors, within the endpoint's methods when it has them. */
function endpointAdmission(endpoint: Endpoint, caller: string | null): { tools: Set<string>; executors: Set<string> } {
    const admission = mcpProtocolAdmission(endpoint.canonicalId, caller);
    if (!endpoint.methods) return admission;
    const tools = new Set([...admission.tools].filter((tool) => endpoint.methods!.has(tool)));
    const executors = new Set<string>();
    for (const tool of tools) {
        const decision = mcpToolIdentityDecision({ server: endpoint.canonicalId, tool, callerIdentityId: caller });
        if (decision.ok) executors.add(decision.runAsIdentityId);
    }
    return { tools, executors };
}

/** The binding an endpoint serves now (mcpServingBinding). */
function currentBinding(endpoint: Endpoint): PublishedMcpBinding | null {
    return endpoint.period === mcpPackageServicePeriod(endpoint.canonicalId) ? mcpServingBinding(endpoint) : null;
}

class GateRefusal extends Error {
    constructor(readonly code: string, message: string) { super(message); }
}

function jsonRpcError(id: unknown, code: string, message: string): string {
    return JSON.stringify({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code: -32001, message: `${code}: ${message}`, data: { code } } });
}

/** Keep only the admitted tools in a tools/list result (JSON, or an SSE stream of JSON events). */
function narrowToolsList(text: string, contentType: string, admitted: ReadonlySet<string>): string {
    const narrow = (value: any) => {
        if (value && typeof value === "object" && value.result && Array.isArray(value.result.tools)) {
            value.result.tools = value.result.tools.filter((tool: any) => typeof tool?.name === "string" && admitted.has(tool.name));
        }
        return value;
    };
    if (contentType.includes("text/event-stream")) {
        return text.split("\n").map((line) => {
            if (!line.startsWith("data:")) return line;
            try { return `data: ${JSON.stringify(narrow(JSON.parse(line.slice(5).trim())))}`; } catch { return "data: {}"; }
        }).join("\n");
    }
    try { return JSON.stringify(narrow(JSON.parse(text))); } catch {
        return jsonRpcError(null, MCP_ROUTE_UNSUPPORTED, "the tool listing could not be read; nothing was returned.");
    }
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((v) => b.has(v));

export function createMcpHttpGate(options: McpHttpGateOptions): McpHttpGateHost {
    const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    const log = options.log ?? ((m: string) => console.warn(m));
    const endpoints = new Map<string, Endpoint>();
    let server: http.Server | null = null;
    let listening: Promise<number> | null = null;

    // A publication that changes or removes a binding invalidates its endpoints before the key is used again.
    const unsubscribe = onMcpToolPolicyPublished(() => {
        for (const [path, endpoint] of [...endpoints]) {
            if (currentBinding(endpoint)?.fingerprint !== endpoint.fingerprint) endpoints.delete(path);
        }
    });

    const respond = (res: http.ServerResponse, status: number, body: string) => {
        if (res.headersSent) { res.end(); return; }
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
    };

    const readBody = (req: http.IncomingMessage): Promise<string | null> => new Promise((resolve) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) { resolve(null); req.destroy(); return; }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", () => resolve(null));
    });

    const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
        const path = String(req.url ?? "").split("?")[0] ?? "";
        const endpoint = endpoints.get(path);
        if (!endpoint) { respond(res, 404, JSON.stringify({ error: "unknown endpoint" })); return; }
        if (req.method !== "POST") {
            // No notification stream, no stream resumption and no session deletion: a GET could replay a tool result the
            // gate never decided.
            res.writeHead(405, { allow: "POST" });
            res.end();
            return;
        }
        const body = await readBody(req);
        const frame = classifyMcpBody(body);
        if (frame.kind === "unsupported") {
            respond(res, frame.id === undefined ? 400 : 200, jsonRpcError(frame.id, MCP_ROUTE_UNSUPPORTED, `MCP server "${endpoint.server}": ${frame.reason}; nothing was sent.`));
            return;
        }
        const refuse = (code: string, message: string) => respond(res, 200, jsonRpcError(frame.id, code, message));
        let caller: string | null = null;
        try { caller = (await options.callerIdentity(endpoint.sessionId)) ?? null; } catch { caller = null; }

        // The authorization: one generation, one published binding, one decision.
        const generation = mcpToolPolicyGeneration();
        const published = currentBinding(endpoint);
        if (endpoints.get(path) !== endpoint || !published || published.fingerprint !== endpoint.fingerprint) {
            endpoints.delete(path);
            refuse(MCP_DISPATCH_STALE, `MCP server "${endpoint.server}": its binding changed since this endpoint opened; nothing was sent.`);
            return;
        }
        const binding = published.binding;
        let tool: string | null = null;
        let route: McpExecutorRoute | { kind: "public"; executor: null };
        let admittedTools: Set<string> | null = null;
        let current: () => string | null;
        if (frame.kind === "call") {
            tool = frame.tool;
            if (endpoint.methods && !endpoint.methods.has(tool)) {
                refuse(TOOL_CALLER_DENIED, `MCP server "${endpoint.server}": '${tool}' is not one of this endpoint's methods; nothing was sent.`);
                return;
            }
            const decision = mcpToolIdentityDecision({ server: endpoint.canonicalId, tool, callerIdentityId: caller });
            if (!decision.ok) { refuse(decision.code, decision.message); return; }
            const executor = decision.runAsIdentityId;
            route = mcpExecutorRoute(binding, executor, endpoint.server);
            const callTool = tool;
            current = () => {
                const now = mcpToolIdentityDecision({ server: endpoint.canonicalId, tool: callTool, callerIdentityId: caller });
                if (!now.ok) return `${now.code}: ${now.message}`;
                return now.runAsIdentityId === executor ? null : `the call would now run as '${now.runAsIdentityId}', not '${executor}'`;
            };
        } else {
            const admission = endpointAdmission(endpoint, caller);
            if (!admission.tools.size) {
                refuse(TOOL_CALLER_DENIED, `MCP server "${endpoint.server}": the caller is admitted to none of its methods; nothing was sent.`);
                return;
            }
            // Protocol traffic carries Y's credential only when every admitted method runs as that one Y.
            route = admission.executors.size === 1 ? mcpExecutorRoute(binding, [...admission.executors][0]!, endpoint.server)
                : { kind: "public", executor: null };
            if (frame.kind === "protocol" && frame.method === "tools/list") admittedTools = admission.tools;
            current = () => {
                const now = endpointAdmission(endpoint, caller);
                return sameSet(now.tools, admission.tools) && sameSet(now.executors, admission.executors) ? null : "the caller's admitted methods changed";
            };
        }
        if (route.kind === "refused") { refuse(route.code, route.message); return; }

        const method = frame.kind === "call" ? "tools/call" : frame.kind === "protocol" ? frame.method : "response";
        const credential: McpHttpGateSendRecord["credential"] = route.kind === "public" ? "none"
            : route.kind === "configured" ? "configured" : route.kind === "owner" ? "user" : "provider";
        // The forward: everything the call was authorized under, read again with nothing awaited before the send.
        const assertBeforeSend = () => {
            const stale = endpoints.get(path) !== endpoint ? "its endpoint was closed"
                : mcpToolPolicyGeneration() !== generation ? "the MCP policy was published again"
                : currentBinding(endpoint)?.fingerprint !== endpoint.fingerprint ? "its binding changed"
                : current();
            if (stale) throw new GateRefusal(MCP_DISPATCH_STALE, `MCP server "${endpoint.server}": ${stale} while the call waited; nothing was sent.`);
            options.onSend?.({ sessionId: endpoint.sessionId, server: endpoint.server, method, tool, executor: route.executor, credential });
        };

        const headers: Record<string, string> = {};
        for (const name of PASS_HEADERS) {
            const value = req.headers[name];
            if (typeof value === "string") headers[name] = value;
        }
        const upstreamUrl = binding.url ?? "";
        // The caller went away (or the gate closes): nothing waits for the upstream any longer.
        const gone = new AbortController();
        endpoint.open.add(res);
        const closed = new Promise<void>((resolve) => res.once("close", () => { endpoint.open.delete(res); gone.abort(); resolve(); }));
        let upstream: Response;
        try {
            if (route.kind === "owner" || route.kind === "provider") {
                const url = new URL(upstreamUrl);
                const resource = getIdentityTokenResource(resolveIdentityTokenResources(options.env ?? process.env), route.target);
                if (!mcpTargetHostAllowed(upstreamUrl, route.target, options.env)) {
                    throw new GateRefusal(TOOL_RUN_AS_DENIED, `MCP server "${endpoint.server}": the host is not allowed for its credential target; nothing was sent.`);
                }
                if (route.kind === "owner") {
                    const send = options.userSend?.() ?? null;
                    if (!send) throw new GateRefusal(TOOL_RUN_AS_DENIED, `MCP server "${endpoint.server}": the owner's route is not available; nothing was sent.`);
                    upstream = await send({ sessionId: endpoint.sessionId, server: endpoint.server, resource, url, method: "POST", headers,
                        body: body ?? undefined, assertBeforeSend, signal: gone.signal });
                } else {
                    let token: unknown;
                    try {
                        const identity = identityRegistry().get(route.executor);
                        token = await identity?.provider.getToken(resource.resource, { sessionId: endpoint.sessionId, server: endpoint.server, tool, executor: route.executor });
                    } catch { token = undefined; }
                    if (typeof token !== "string" || token === "") {
                        throw new GateRefusal(TOOL_RUN_AS_DENIED, `MCP server "${endpoint.server}": '${route.executor}''s provider issued no token; nothing was sent.`);
                    }
                    assertBeforeSend();
                    upstream = await fetchImpl(url, { method: "POST", headers: { ...headers, authorization: `Bearer ${token}` }, body: body ?? undefined, redirect: "error", signal: gone.signal });
                }
            } else {
                if (route.kind === "configured") {
                    for (const [name, value] of Object.entries(binding.headers ?? {})) headers[name] = value;
                }
                assertBeforeSend();
                upstream = await fetchImpl(upstreamUrl, { method: "POST", headers, body: body ?? undefined, redirect: "error", signal: gone.signal });
            }
        } catch (error: any) {
            const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : "MCP_UPSTREAM_FAILED";
            refuse(code, `MCP server "${endpoint.server}": ${String(error?.message ?? error).slice(0, 500)}`);
            return;
        }
        const outHeaders: Record<string, string> = {};
        for (const name of RESPONSE_HEADERS) { const value = upstream.headers.get(name); if (value !== null) outHeaders[name] = value; }
        if (admittedTools) {
            const text = await upstream.text();
            res.writeHead(upstream.status, outHeaders);
            res.end(narrowToolsList(text, outHeaders["content-type"] ?? "", admittedTools));
            return;
        }
        res.writeHead(upstream.status, outHeaders);
        if (!upstream.body) { res.end(); return; }
        const reader = upstream.body.getReader();
        const stop = () => { reader.cancel().catch(() => {}); };
        gone.signal.addEventListener("abort", stop, { once: true });
        if (gone.signal.aborted) stop();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!res.write(value) && !gone.signal.aborted) {
                    await Promise.race([closed, new Promise<void>((resolve) => res.once("drain", () => resolve()))]);
                }
            }
        } catch { /* the upstream stream ended early */ }
        res.end();
    };

    const ensureListening = (): Promise<number> => {
        if (listening) return listening;
        server = http.createServer((req, res) => {
            // A fixed line: the error text may carry request or connection details.
            handle(req, res).catch(() => {
                log("[mcp-gate] a request failed inside the gate; it was answered with an error.");
                respond(res, 500, JSON.stringify({ error: "gate failure" }));
            });
        });
        listening = new Promise<number>((resolve, reject) => {
            server!.once("error", reject);
            server!.listen(0, "127.0.0.1", () => {
                server!.off("error", reject);
                resolve((server!.address() as { port: number }).port);
            });
        });
        server.unref();
        return listening;
    };

    return {
        async open(request) {
            if (!request?.sessionId || !request.server || !request.canonicalId) {
                throw new Error("The MCP gate needs a session, a server and its canonical id.");
            }
            const attached = request.attached && structuredClone(request.attached);
            const period = request.period ?? mcpPackageServicePeriod(request.canonicalId);
            const published = period === mcpPackageServicePeriod(request.canonicalId) ? mcpServingBinding({ canonicalId: request.canonicalId, attached }) : null;
            if (!published || published.binding.transport !== "http" || typeof published.binding.url !== "string") {
                throw new Error(`MCP server "${request.server}" has no published HTTP binding; not offered.`);
            }
            try { new URL(published.binding.url); } catch { throw new Error(`MCP server "${request.server}" has no valid published URL; not offered.`); }
            const port = await ensureListening();
            // The package may have left while the listener started: an endpoint opened now would miss that notice.
            if (period !== mcpPackageServicePeriod(request.canonicalId)) throw new Error(`MCP server "${request.server}" left service; not offered.`);
            const path = `/mcp/${randomBytes(24).toString("base64url")}`;
            const methods = Array.isArray(request.methods) ? new Set(request.methods.filter((m) => typeof m === "string" && m !== "")) : null;
            if (methods && methods.size === 0) throw new Error(`MCP server "${request.server}": an endpoint with methods needs at least one; not offered.`);
            endpoints.set(path, { sessionId: request.sessionId, server: request.server, canonicalId: request.canonicalId,
                fingerprint: published.fingerprint, period, attached, methods, open: new Set() });
            return { url: `http://127.0.0.1:${port}${path}` };
        },
        closeSession(sessionId) {
            for (const [path, endpoint] of [...endpoints]) {
                if (endpoint.sessionId !== sessionId) continue;
                endpoints.delete(path);
                // One that still waits is answered by its own last check (the endpoint was closed).
                for (const res of endpoint.open) if (res.headersSent) res.destroy();
            }
        },
        describe(url) {
            let path = "";
            try { path = new URL(String(url)).pathname; } catch { return null; }
            const endpoint = endpoints.get(path);
            const published = endpoint ? currentBinding(endpoint) : null;
            if (!endpoint || !published || published.fingerprint !== endpoint.fingerprint) return null;
            return { sessionId: endpoint.sessionId, server: endpoint.server, canonicalId: endpoint.canonicalId, binding: structuredClone(published.binding),
                ...(endpoint.methods ? { methods: [...endpoint.methods] } : {}) };
        },
        async closeAll() {
            unsubscribe();
            endpoints.clear();
            const current = server;
            server = null;
            listening = null;
            if (current) await new Promise<void>((resolve) => {
                current.close(() => resolve());
                // An open answer (an event stream) would keep the server open for as long as its upstream lasts.
                current.closeAllConnections();
            });
        },
    };
}
