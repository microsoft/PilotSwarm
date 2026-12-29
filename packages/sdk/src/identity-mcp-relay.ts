/**
 * Identity sessions: a relay that lets a deployment MCP server process act as the session's owner.
 *
 * A deployment `.mcp.json` server whose `identityContexts` list an owner-bound identity, with a `credentialTarget`, runs in
 * a session bound to that exact identity as a child process of the Copilot CLI. That process never receives a token. The worker opens one Unix socket
 * per (session, server) in a directory only the worker user can enter (0700), and gives the process the socket path and
 * a single-use ticket in its environment. The process connects, presents the ticket as its first line, then sends
 * newline-delimited JSON request frames. Each request frame names the call it serves: its grant id (from the tools/call
 * frame's params._meta["pilotswarm/grant"]) and its method. The relay honors it only under that call's live grant (same
 * session, server, method, credential target, owner and policy generation; mcp-call-grants.ts), with the caller's current
 * row and its server's membership (identityContexts) still admitting it and resolving the same Y, and then sends it itself with Y's credential only: an owner-bound Y
 * through the session's identity user fetch (the owner's token from the broker, the consent prompt, the audit row, the
 * size cap and the error codes all apply), a custom Y through its own registered provider. No token reaches the process.
 * The relay refuses any host the credential target does not list.
 *
 * Frames (one JSON object per line):
 *   client → relay: {"ticket":"..."}                      then {"id":1,"method":"POST","url":"https://...","headers":{...},"body":"...","grant":"...","tool":"..."}
 *   relay → client: {"ok":true}                            then {"id":1,"status":200,"headers":{...},"body":"..."} or {"id":1,"error":{"code","message"}}
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { getIdentityTokenResource, resolveIdentityTokenResources, type IdentityTokenResource } from "./identity-token-resources.js";
import { currentIdentityUserFetch, type IdentityUserDelegation } from "./identity-user-fetch.js";
import { identityTokenMaskedPath, IDENTITY_SIGNIN_PENDING } from "./identity-token-broker.js";
import { mcpToolIdentityDecision } from "./tool-identity-check.js";
import { identityRegistry } from "./identity-registry.js";
import { IDENTITY_RELAY_GRANT_INVALID, liveMcpCallGrant } from "./mcp-call-grants.js";

export const IDENTITY_MCP_RELAY_SOCKET_ENV = "PILOTSWARM_IDENTITY_RELAY_SOCKET";
export const IDENTITY_MCP_RELAY_TICKET_ENV = "PILOTSWARM_IDENTITY_RELAY_TICKET";

export const IDENTITY_RELAY_TICKET_REFUSED = "IDENTITY_RELAY_TICKET_REFUSED";
export const IDENTITY_RELAY_HOST_REFUSED = "IDENTITY_RELAY_HOST_REFUSED";
export const IDENTITY_RELAY_FRAME_INVALID = "IDENTITY_RELAY_FRAME_INVALID";
export const IDENTITY_RELAY_TARGET_INVALID = "IDENTITY_RELAY_TARGET_INVALID";
/** The grant's executor has no route through the relay (not owner-bound, no provider of its own, or its provider failed). */
export const IDENTITY_RELAY_EXECUTOR_UNAVAILABLE = "IDENTITY_RELAY_EXECUTOR_UNAVAILABLE";
export { IDENTITY_RELAY_GRANT_INVALID };

const TICKET_TTL_MS = 10 * 60_000;
const MAX_PENDING_TICKETS = 8;
const MAX_FRAME_BYTES = 1_048_576;
const MAX_IN_FLIGHT = 8;
const METHODS = new Set(["GET", "POST", "DELETE"]);
/** Request headers a frame may carry. Everything else (a credential above all) is dropped before the user fetch refuses it. */
const REQUEST_HEADERS = new Set(["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]);
const RESPONSE_HEADERS = ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"];
const SERVER_NAME = /^[A-Za-z0-9_.-]{1,48}$/;

export interface IdentityMcpRelayOpen {
    socketPath: string;
    ticket: string;
}

export interface IdentityMcpRelayHost {
    /** The 0700 directory that holds every socket of this host. */
    readonly dir: string;
    /** A socket for the (session, server) pair, created on first use, and a new single-use ticket for it. */
    open(request: { sessionId: string; server: string; credentialTarget: string; approvalWaitMs?: number }): Promise<IdentityMcpRelayOpen>;
    /** A new single-use ticket for an open relay of the pair, by its socket path (a server process that starts later or again); null when none is open there. */
    renewTicket?(request: { sessionId: string; server: string; socketPath: string }): string | null;
    closeSession(sessionId: string): void;
    closeAll(): void;
    /**
     * True once after a request of this session answered IDENTITY_SIGNIN_PENDING. The CLI drops such a server, so the
     * session must be recreated on its next turn for the server to connect again with the owner's approval.
     */
    takeSignInPending?(sessionId: string): boolean;
}

/** One request, sent as the session's owner. */
export type IdentityMcpRelaySend = (request: {
    sessionId: string;
    server: string;
    resource: IdentityTokenResource;
    url: URL;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
    /** Until when (epoch ms) the request may wait for the owner's sign-in before it answers IDENTITY_SIGNIN_PENDING. */
    approvalUntil?: number;
    /** Run by the user fetch as its last step before the send (a throw sends nothing). The relay always sets it. */
    assertBeforeSend?: () => void;
    /** Aborted when the MCP client goes away: a wait for the owner's sign-in ends too. */
    signal?: AbortSignal;
}) => Promise<Response>;

class RelayError extends Error {
    constructor(readonly code: string, message: string) { super(message); }
}

/** The send through the worker's delegation: the session's user fetch, audited under `mcp.<server>`. */
export function identityMcpRelaySendFor(delegation: IdentityUserDelegation): IdentityMcpRelaySend {
    return async ({ sessionId, server, resource, url, method, headers, body, approvalUntil, assertBeforeSend, signal }) => {
        const toolName = `mcp.${server}`.slice(0, 64);
        const run = delegation.delegate(async () => currentIdentityUserFetch()!({
            audience: resource.resource,
            resourceKey: resource.key,
            describe: { routeTemplate: identityTokenMaskedPath(url.pathname), target: server },
        }, url.href, { method, headers, deferApproval: true, ...(signal ? { signal } : {}), ...(assertBeforeSend ? { assertBeforeSend } : {}),
            ...(approvalUntil !== undefined ? { deferApprovalUntil: approvalUntil } : {}), ...(body !== undefined ? { body } : {}) }),
        sessionId, { toolName });
        return await run({}, { toolName }) as Response;
    };
}

/**
 * The relay host. `send` (the owner-bound executor's route) defaults to the delegation's user fetch; `fetch` is the
 * network for a custom executor's provider token; `env` supplies the credential targets and their `hosts`. A target
 * with no `hosts` refuses to open: the relay never sends to a host the deployment did not name. Every request needs its
 * call's live grant; with `callerIdentity` the call's (server, method) row is decided again for the session's trusted
 * caller and must resolve the grant's Y; with `sessionOwner` the session's owner must be the grant's. A refusal sends
 * nothing and asks no provider. The frame cannot name an identity.
 */
export function createIdentityMcpRelayHost(options: {
    delegation?: IdentityUserDelegation | null;
    send?: IdentityMcpRelaySend;
    fetch?: typeof fetch;
    callerIdentity?: (sessionId: string) => Promise<string | null | undefined>;
    sessionOwner?: (sessionId: string) => Promise<string | null | undefined>;
    env?: Record<string, string | undefined>;
    dir?: string;
    log?: (message: string) => void;
    now?: () => number;
}): IdentityMcpRelayHost {
    const send = options.send ?? (options.delegation ? identityMcpRelaySendFor(options.delegation) : null);
    if (!send) throw new RelayError(IDENTITY_RELAY_TARGET_INVALID, "The identity MCP relay needs a user-token delegation.");
    const env = options.env ?? process.env;
    const log = options.log ?? ((m: string) => console.warn(m));
    const now = options.now ?? Date.now;
    const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-"));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    interface Relay {
        sessionId: string;
        server: string;
        resource: IdentityTokenResource;
        hosts: Set<string>;
        socketPath: string;
        tickets: Array<{ value: Buffer; expiresAt: number }>;
        approvalWaitMs: number;
        netServer: net.Server;
        sockets: Set<net.Socket>;
    }
    const relays = new Map<string, Relay>();
    const signInPending = new Set<string>();
    const keyOf = (sessionId: string, server: string) => `${sessionId}\u0000${server}`;

    const claim = (relay: Relay, presented: unknown): boolean => {
        relay.tickets = relay.tickets.filter((t) => t.expiresAt > now());
        if (typeof presented !== "string" || !presented) return false;
        const value = Buffer.from(presented);
        const index = relay.tickets.findIndex((t) => t.value.length === value.length && timingSafeEqual(t.value, value));
        if (index < 0) return false;
        relay.tickets.splice(index, 1);
        return true;
    };

    const callerIdentity = options.callerIdentity;
    const fetchImpl = options.fetch ?? ((input: any, init: any) => fetch(input, init));
    const grantRefused = (why: string) => new RelayError(IDENTITY_RELAY_GRANT_INVALID, `The request names no live grant of a call of this session (${why}); nothing was sent.`);
    /**
     * The call's authority, before any credential: its live grant (session, server, method, target), the session's owner,
     * and the caller's current row resolving the grant's Y. Answers the grant.
     */
    const checkCall = async (relay: Relay, frame: any) => {
        const tool = typeof frame?.tool === "string" ? frame.tool : null;
        const grant = liveMcpCallGrant(frame?.grant);
        if (!grant) throw grantRefused("missing, unknown or ended");
        if (grant.sessionId !== relay.sessionId || grant.server !== relay.server || grant.target !== relay.resource.key) throw grantRefused("another binding");
        if (tool === null || grant.method !== tool) throw grantRefused("another method");
        if (options.sessionOwner) {
            let owner: string | null = null;
            try { owner = (await options.sessionOwner(relay.sessionId)) ?? null; } catch { owner = null; }
            if (owner !== grant.owner) throw grantRefused("another owner");
        }
        if (callerIdentity) {
            let caller: string | null = null;
            try { caller = (await callerIdentity(relay.sessionId)) ?? null; } catch { caller = null; }
            const decision = mcpToolIdentityDecision({ server: relay.server, tool, callerIdentityId: caller });
            if (!decision.ok) throw new RelayError(decision.code, `${decision.message} Nothing was sent.`);
            if (decision.runAsIdentityId !== grant.executor) throw grantRefused("another executor");
        }
        return grant;
    };

    const handleFrame = async (relay: Relay, frame: any, signal: AbortSignal): Promise<Record<string, unknown>> => {
        // The sign-in wait counts from the frame's arrival, not from when the broker starts.
        const approvalUntil = relay.approvalWaitMs > 0 ? now() + relay.approvalWaitMs : undefined;
        const id = frame?.id;
        if (!(typeof id === "number" || typeof id === "string")) throw new RelayError(IDENTITY_RELAY_FRAME_INVALID, "A request frame needs an id.");
        const method = typeof frame.method === "string" ? frame.method.toUpperCase() : "";
        if (!METHODS.has(method)) throw new RelayError(IDENTITY_RELAY_FRAME_INVALID, "The request method is not supported; nothing was sent.");
        let url: URL;
        try { url = new URL(String(frame.url)); } catch { throw new RelayError(IDENTITY_RELAY_FRAME_INVALID, "The request URL is not valid; nothing was sent."); }
        if (url.protocol !== "https:" || !relay.hosts.has(url.hostname.toLowerCase())) {
            throw new RelayError(IDENTITY_RELAY_HOST_REFUSED, `The host is not allowed for ${relay.resource.displayName}; nothing was sent.`);
        }
        const grant = await checkCall(relay, frame);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(frame.headers && typeof frame.headers === "object" ? frame.headers : {})) {
            if (REQUEST_HEADERS.has(name.toLowerCase()) && typeof value === "string") headers[name.toLowerCase()] = value;
        }
        const body = typeof frame.body === "string" ? frame.body : undefined;
        // Right before the send, after every await (owner, caller, token, approval): the grant is still live.
        const assertBeforeSend = () => { if (liveMcpCallGrant(frame.grant) !== grant) throw grantRefused("ended while the request waited"); };
        let identity: ReturnType<ReturnType<typeof identityRegistry>["get"]> | undefined;
        try { identity = identityRegistry().get(grant.executor); } catch { identity = undefined; }
        let res: Response;
        if (identity && (identity.ownerBound || identity.providerKind === "owner-token-broker")) {
            res = await send({ sessionId: relay.sessionId, server: relay.server, resource: relay.resource, url, method, headers, body,
                ...(approvalUntil !== undefined ? { approvalUntil } : {}), assertBeforeSend, signal });
        } else if (identity?.providerKind === "custom") {
            let token: unknown;
            try { token = await identity.provider.getToken(relay.resource.resource, { sessionId: relay.sessionId, server: relay.server, tool: grant.method, executor: grant.executor }); }
            catch { token = undefined; }
            if (typeof token !== "string" || token === "") {
                throw new RelayError(IDENTITY_RELAY_EXECUTOR_UNAVAILABLE, `'${grant.executor}''s provider issued no token; nothing was sent.`);
            }
            assertBeforeSend();
            res = await fetchImpl(url, { method, headers: { ...headers, authorization: `Bearer ${token}` }, ...(body !== undefined ? { body } : {}), redirect: "error", signal });
        } else {
            throw new RelayError(IDENTITY_RELAY_EXECUTOR_UNAVAILABLE, `MCP server "${relay.server}" runs as '${grant.executor}', which has no credential route through the relay; nothing was sent.`);
        }
        const out: Record<string, string> = {};
        for (const name of RESPONSE_HEADERS) { const v = res.headers.get(name); if (v !== null) out[name] = v; }
        return { id, status: res.status, headers: out, body: await res.text() };
    };

    const errorFrame = (id: unknown, err: any) => ({
        ...(id !== undefined ? { id } : {}),
        error: {
            code: typeof err?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code : "IDENTITY_RELAY_FAILED",
            message: typeof err?.message === "string" ? err.message.slice(0, 1000) : "The request failed.",
            ...(typeof err?.approvalUrl === "string" && /^https:\/\/[^\s]{1,500}$/.test(err.approvalUrl) ? { approvalUrl: err.approvalUrl } : {}),
            ...(typeof err?.requestId === "string" && err.requestId.length <= 128 ? { requestId: err.requestId } : {}),
            ...(Number.isFinite(err?.expiresAt) ? { expiresAt: Number(err.expiresAt) } : {}),
        },
    });

    const serve = (relay: Relay, socket: net.Socket) => {
        relay.sockets.add(socket);
        const gone = new AbortController();
        socket.on("close", () => { relay.sockets.delete(socket); gone.abort(); });
        socket.on("error", () => {});
        socket.setEncoding("utf8");
        let buffer = "";
        let admitted = false;
        let inFlight = 0;
        const write = (frame: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`); };
        const refuse = (code: string, message: string) => { write(errorFrame(undefined, { code, message })); socket.end(); socket.destroy(); };
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES && !buffer.includes("\n")) {
                refuse(IDENTITY_RELAY_FRAME_INVALID, "The frame is too large.");
                return;
            }
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                let frame: any;
                try { frame = JSON.parse(line); } catch { frame = undefined; }
                if (!admitted) {
                    if (!claim(relay, frame?.ticket)) {
                        log(`[identity] MCP relay refused a connection for "${relay.server}": ${IDENTITY_RELAY_TICKET_REFUSED}`);
                        refuse(IDENTITY_RELAY_TICKET_REFUSED, "The relay ticket is missing, wrong or already used.");
                        return;
                    }
                    admitted = true;
                    write({ ok: true });
                    continue;
                }
                if (inFlight >= MAX_IN_FLIGHT) { write(errorFrame(frame?.id, new RelayError(IDENTITY_RELAY_FRAME_INVALID, "Too many requests in flight."))); continue; }
                inFlight++;
                handleFrame(relay, frame, gone.signal).then(write, (err) => {
                    if (err?.code === IDENTITY_SIGNIN_PENDING) signInPending.add(relay.sessionId);
                    write(errorFrame(frame?.id, err));
                }).finally(() => { inFlight--; });
            }
        });
    };

    const issueTicket = (relay: Relay): string => {
        relay.tickets = relay.tickets.filter((t) => t.expiresAt > now()).slice(-(MAX_PENDING_TICKETS - 1));
        const ticket = randomBytes(32).toString("base64url");
        relay.tickets.push({ value: Buffer.from(ticket), expiresAt: now() + TICKET_TTL_MS });
        return ticket;
    };

    const closeRelay = (key: string) => {
        const relay = relays.get(key);
        if (!relay) return;
        relays.delete(key);
        for (const s of relay.sockets) s.destroy();
        relay.netServer.close();
        try { fs.unlinkSync(relay.socketPath); } catch {}
    };

    return {
        dir,
        async open({ sessionId, server, credentialTarget, approvalWaitMs }) {
            if (typeof sessionId !== "string" || !sessionId || !SERVER_NAME.test(server)) {
                throw new RelayError(IDENTITY_RELAY_TARGET_INVALID, "The relay needs a session and a valid server name.");
            }
            const key = keyOf(sessionId, server);
            let relay = relays.get(key);
            if (!relay) {
                const resource = getIdentityTokenResource(resolveIdentityTokenResources(env), credentialTarget);
                const hosts = new Set((resource.hosts ?? []).map((h) => h.toLowerCase()));
                if (hosts.size === 0) {
                    throw new RelayError(IDENTITY_RELAY_TARGET_INVALID, `Credential target "${credentialTarget}" lists no hosts; the relay is not opened.`);
                }
                const socketPath = path.join(dir, `${randomBytes(12).toString("hex")}.sock`);
                const created: Relay = { sessionId, server, resource, hosts, socketPath, tickets: [], approvalWaitMs: 0, netServer: null as any, sockets: new Set() };
                created.netServer = net.createServer((socket) => serve(created, socket));
                await new Promise<void>((resolve, reject) => {
                    created.netServer.once("error", reject);
                    created.netServer.listen(socketPath, () => { created.netServer.off("error", reject); resolve(); });
                });
                fs.chmodSync(socketPath, 0o600);
                // A second open raced this one: keep the first.
                if (relays.has(key)) { created.netServer.close(); try { fs.unlinkSync(socketPath); } catch {} relay = relays.get(key)!; }
                else { relays.set(key, created); relay = created; }
            }
            relay.approvalWaitMs = typeof approvalWaitMs === "number" && Number.isFinite(approvalWaitMs) && approvalWaitMs > 0 ? approvalWaitMs : 0;
            return { socketPath: relay.socketPath, ticket: issueTicket(relay) };
        },
        renewTicket({ sessionId, server, socketPath }) {
            const relay = relays.get(keyOf(sessionId, server));
            return relay && relay.socketPath === socketPath ? issueTicket(relay) : null;
        },
        closeSession(sessionId) {
            for (const [key, relay] of [...relays]) if (relay.sessionId === sessionId) closeRelay(key);
            signInPending.delete(sessionId);
        },
        closeAll() {
            for (const key of [...relays.keys()]) closeRelay(key);
            signInPending.clear();
        },
        takeSignInPending(sessionId) {
            return signInPending.delete(sessionId);
        },
    };
}

/**
 * How long a relayed server's request may wait for the owner's sign-in. The runtime waits for a server's tools/list up
 * to its MCP timeout before the first model request; the relay answers 15 s before that, at most after 45 s, so a
 * sign-in that comes later still marks the session for the next-turn reconnect. A server without a timeout does not wait.
 */
export function identityMcpRelayApprovalWaitMs(timeoutMs: unknown): number {
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) return 0;
    return Math.max(0, Math.min(45_000, timeoutMs - 15_000));
}

/**
 * A copy of an owner-bound session's MCP servers in which each server with a credential target carries the relay's socket and
 * a new single-use ticket in its environment. A server the relay cannot open is dropped (fail closed). The input is
 * not changed.
 */
export async function identityMcpRelayServers<T extends Record<string, any>>(
    servers: Record<string, T>,
    sessionId: string,
    credentialTargets: ReadonlyMap<string, string> | undefined,
    relay: IdentityMcpRelayHost,
    log: (message: string) => void = (m) => console.warn(m),
): Promise<Record<string, T>> {
    const out: Record<string, T> = {};
    for (const [name, cfg] of Object.entries(servers)) {
        const target = credentialTargets?.get(name);
        if (!target) { out[name] = cfg; continue; }
        try {
            const { socketPath, ticket } = await relay.open({ sessionId, server: name, credentialTarget: target,
                approvalWaitMs: identityMcpRelayApprovalWaitMs(cfg.timeout) });
            out[name] = { ...cfg, env: { ...(cfg.env ?? {}), [IDENTITY_MCP_RELAY_SOCKET_ENV]: socketPath, [IDENTITY_MCP_RELAY_TICKET_ENV]: ticket } };
        } catch {
            // A fixed line: the error, its code and the server's configuration are not logged.
            log("[identity] an MCP server was dropped: its credential relay did not open.");
        }
    }
    return out;
}
