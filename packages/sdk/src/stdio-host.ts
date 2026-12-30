/**
 * IDENT-MANIFEST step 5: PilotSwarm owns every STDIO MCP server process.
 *
 * Each STDIO server a session is offered reaches the Copilot CLI as the launcher shim (stdio-host-shim.js) with a
 * single-use ticket. The real server runs as a child of the worker, one host per key
 *     (canonical server, session id)
 * never per tool, tree, user or executor, and never shared across sessions. The host binds the session's immutable
 * identity X and its verified owner when its key is first claimed (for inherit too) and checks both on every frame.
 * Native tasks run inside their invoking session's CLI session, so they reach that session's host; a durable child is
 * its own session and gets its own host.
 *
 * - Bound to the published policy: the host's launch definition is the server's published transport binding (an
 *   attached package server not in the catalog: its capability source's definition), and it runs as the common runAs of
 *   the server's enabled rows (X for inherit, else the declared id). A server with no enabled method has no host.
 * - Lazy: the process starts on the first authorized tools/call, never at shim launch, at discovery (initialize and
 *   tools/list are answered by the host) or on a refused call. Concurrent first calls join one start: one PID.
 * - Every tools/call is decided on the current row of (canonical server, params.name) for X, the warm host included,
 *   and right before the frame is written the policy generation, the host generation, the decision and the executor
 *   are read again (MCP_DISPATCH_STALE). A refusal writes nothing to the process. tools/list is narrowed to X's methods.
 * - Rebinding: a publication that changes the server's binding or executor, or disables its last method, invalidates
 *   the host's process before the key is used again: in-flight calls are answered MCP_DISPATCH_STALE, the process is
 *   reaped, and the next authorized call starts a fresh process with the new definition and environment.
 * - Fencing: tickets carry the session's epoch; teardown bumps it and marks the session's hosts closing before it kills
 *   anything; a stale ticket starts nothing; a start that resolves after teardown or a rebind is reaped, never published.
 *   A call waiting on a start that is reaped is answered STDIO_HOST_CLOSED and never written to any process.
 * - Teardown terminates and reaps each process tree exactly once and leaves other sessions' hosts alone.
 * - Grants (Security F1): when the server's binding has a credential target, each written tools/call carries a grant for
 *   exactly that call (mcp-call-grants.ts) in params._meta["pilotswarm/grant"]; the identity relay honors credential
 *   requests only under a live grant. The grant ends with the call's response or error, its cancellation, the host's
 *   rebind or teardown, and every policy publication. A public server's calls get none.
 * - Scrubbed: PATH, LANG, LC_ALL, TZ, its own HOME and temp folder, and the server's declared env minus anything that
 *   could carry a worker or caller credential; never the CLI's environment. Only a host that runs as the default identity
 *   keeps the worker's four workload identity variables.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
    MCP_DISPATCH_STALE, identityRegistry, mcpDeclaredToolNames, mcpPackageInService, mcpPackageServicePeriod, mcpStdioHostExecutor, mcpToolPolicyGeneration,
    onMcpToolPolicyPublished, type McpTransportBinding, type PublishedMcpBinding,
} from "./identity-registry.js";
import { mcpToolIdentityDecision, TOOL_CALLER_DENIED } from "./tool-identity-check.js";
import { classifyMcpMessage, mcpProtocolAdmission, mcpServingBinding, MCP_ROUTE_UNSUPPORTED } from "./mcp-dispatch.js";
import { endMcpCallGrant, endMcpCallGrants, issueMcpCallGrant, MCP_CALL_GRANT_META_KEY } from "./mcp-call-grants.js";

export const STDIO_HOST_SOCKET_ENV = "PILOTSWARM_STDIO_HOST_SOCKET";
export const STDIO_HOST_TICKET_ENV = "PILOTSWARM_STDIO_HOST_TICKET";
export const STDIO_HOST_TICKET_REFUSED = "STDIO_HOST_TICKET_REFUSED";
export const STDIO_HOST_TICKET_STALE = "STDIO_HOST_TICKET_STALE";
export const STDIO_HOST_CLOSED = "STDIO_HOST_CLOSED";
export const STDIO_HOST_START_FAILED = "STDIO_HOST_START_FAILED";
export const STDIO_HOST_IDENTITY_CHANGED = "STDIO_HOST_IDENTITY_CHANGED";

const TICKET_TTL_MS = 10 * 60_000;
const MAX_LINE_BYTES = 8 * 1_048_576;
const KILL_GRACE_MS = 2_000;
const START_TIMEOUT_MS = 30_000;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

/** The only worker variables a host inherits (as a scrubbed Workflow script does). */
const HOST_INHERITED_ENV = ["PATH", "LANG", "LC_ALL", "TZ"] as const;
/** Credential families of the worker's environment: never passed to a host, whatever the server's env names them. */
const HOST_ENV_LEAK_PATTERN = /^(AZURE_|AWS_|GOOGLE_|GCE_|ARM_|MSI|IDENTITY_|KUBE|PG|DATABASE_URL|COPILOT_|GITHUB_|GH_|ACTIONS_|SSH_|NPM_TOKEN)/i;
const CREDENTIAL_KEY_WORD = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|CONNECTION_?STRING|_KEY$)/i;
/** The worker's workload identity: a host that runs as the default identity keeps exactly these; any other host none. */
export const STDIO_HOST_DEFAULT_IDENTITY_ENV = ["AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_FEDERATED_TOKEN_FILE", "AZURE_AUTHORITY_HOST"] as const;
/** The relay's own variables: the only PILOTSWARM_* keys a host gets. */
const HOST_ALLOWED_PILOTSWARM = new Set(["PILOTSWARM_IDENTITY_RELAY_SOCKET", "PILOTSWARM_IDENTITY_RELAY_TICKET"]);

/**
 * A host subprocess's scrubbed environment: PATH, LANG, LC_ALL and TZ from the worker, its own HOME and temp folder, and
 * the server's declared env, minus anything that could carry a worker or caller credential: a key in a credential
 * family, any PILOTSWARM_* key but the relay's socket and ticket, and any value equal to a credential-named worker
 * variable or naming a worker credential file. A host that runs as the default identity (`runsAsDefault`) also keeps
 * exactly the worker's STDIO_HOST_DEFAULT_IDENTITY_ENV values; the server's env cannot supply or change them. Returns
 * the env and the dropped names (names only).
 */
export function buildStdioHostEnv(specEnv: Readonly<Record<string, string>> | undefined, home: string,
    workerEnv: Record<string, string | undefined> = process.env, runsAsDefault = false): { env: Record<string, string>; dropped: string[] } {
    const env: Record<string, string> = {};
    for (const key of HOST_INHERITED_ENV) { const value = workerEnv[key]; if (typeof value === "string") env[key] = value; }
    Object.assign(env, { HOME: home, TMPDIR: home, TMP: home, TEMP: home });
    const secretValues = new Set<string>();
    for (const [key, value] of Object.entries(workerEnv)) {
        if (typeof value === "string" && value.length >= 8 && (HOST_ENV_LEAK_PATTERN.test(key) || CREDENTIAL_KEY_WORD.test(key))) secretValues.add(value);
    }
    const credentialFiles = ["AZURE_FEDERATED_TOKEN_FILE", "KUBECONFIG", "GOOGLE_APPLICATION_CREDENTIALS"]
        .map((name) => workerEnv[name]).filter((value): value is string => typeof value === "string" && value !== "");
    const dropped: string[] = [];
    for (const [key, value] of Object.entries(specEnv ?? {})) {
        if (typeof value !== "string") continue;
        const credentialKey = HOST_ENV_LEAK_PATTERN.test(key) || (/^PILOTSWARM_/i.test(key) && !HOST_ALLOWED_PILOTSWARM.has(key));
        const credentialValue = secretValues.has(value) || credentialFiles.some((file) => value === file || value.split(path.delimiter).includes(file));
        if (credentialKey || credentialValue) { dropped.push(key); continue; }
        env[key] = value;
    }
    if (runsAsDefault) {
        for (const key of STDIO_HOST_DEFAULT_IDENTITY_ENV) { const value = workerEnv[key]; if (typeof value === "string" && value !== "") env[key] = value; }
    }
    return { env, dropped };
}

/** The launcher shim the CLI runs in place of a STDIO server. */
export function stdioHostShimPath(): string {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const built = path.join(here, "stdio-host-shim.js");
    // Run from source (tests), Node runs the TypeScript shim directly (type stripping).
    return fs.existsSync(built) ? built : path.join(here, "stdio-host-shim.ts");
}

/** The host key: the canonical server and the actual session id. Never the tool, tree, user or executor. */
export function stdioHostKey(key: { canonicalId: string; sessionId: string }): string {
    return `${key.canonicalId}\u0000${key.sessionId}`;
}

export interface StdioHostIssueRequest {
    sessionId: string;
    /** The CLI's server name (messages only). */
    server: string;
    /** The trusted canonical server id its rows and published binding are declared under. */
    canonicalId: string;
    /** A "pkg:" server: the definition its session was composed with (mcpServingBinding). */
    attached?: McpTransportBinding;
    /** The service period its definition was read in (mcpPackageServicePeriod); absent: now. An ended one is refused. */
    period?: number;
    /** The identity relay's socket and ticket for this session's server, if it has one (the only PILOTSWARM_* keys kept). */
    relayEnv?: Record<string, string>;
}

export interface StdioHostInfo {
    server: string;
    canonicalId: string;
    sessionId: string;
    /** X, bound at the key's first claim. */
    identityId: string;
    /** The identity the process runs as (the common runAs of the server's enabled rows). */
    executor: string | null;
    pid: number | null;
    state: "idle" | "starting" | "live" | "disabled" | "closing" | "closed";
    epoch: number;
    hostGeneration: number;
    clients: number;
}

export interface StdioHostRegistry {
    readonly dir: string;
    /** A shim launch config for the CLI: node + the shim, with this binding's socket and single-use ticket. */
    issue(request: StdioHostIssueRequest): { command: string; args: string[]; env: Record<string, string> };
    /** Teardown of one session's hosts (end, cancel, delete, dehydrate, warm discard). Resolves when every process is reaped. */
    closeSession(sessionId: string): Promise<void>;
    closeAll(): Promise<void>;
    /** Every bound host (audit and tests). */
    hosts(): StdioHostInfo[];
    /** What an issued, unclaimed ticket stands for (audit and tests): the request and its current launch definition. */
    describe(ticket: string): (StdioHostIssueRequest & { binding: McpTransportBinding | null }) | null;
}

export interface StdioHostRegistryOptions {
    /** The session's trusted caller X. */
    callerIdentity: (sessionId: string) => Promise<string | null | undefined>;
    /** The session's verified owner ("provider\u0001subject", or null for none); bound at first claim and checked per frame. */
    sessionOwner?: (sessionId: string) => Promise<string | null | undefined>;
    dir?: string;
    log?: (message: string) => void;
    now?: () => number;
    killGraceMs?: number;
    /**
     * A new relay ticket for a process that starts: the one the binding was issued with is single-use and expires, but a
     * process starts at the first call and again after an exit. Null keeps the issued one.
     */
    renewRelayTicket?: (request: { sessionId: string; server: string; socketPath: string }) => string | null;
    /** The worker environment a host's scrubbed env is built from (tests); default process.env. */
    workerEnv?: Record<string, string | undefined>;
    onStarting?: (info: StdioHostInfo) => void;
    onSpawn?: (info: StdioHostInfo) => void;
    onExit?: (info: StdioHostInfo & { code: number | null; signal: string | null }) => void;
    /** A frame refused before it reached the process. */
    onRefuse?: (info: { sessionId: string; canonicalId: string; tool: string | null; code: string }) => void;
    /** One worker decision of one tools/call (tests count them). */
    onDecision?: (info: { sessionId: string; canonicalId: string; tool: string; ok: boolean; executor: string | null }) => void;
}

class HostError extends Error {
    constructor(readonly code: string, message: string) { super(message); }
}

interface Ticket {
    value: Buffer;
    expiresAt: number;
    request: StdioHostIssueRequest;
    epoch: number;
    /** mcpPackageServicePeriod when the ticket was issued. */
    period: number;
}

interface Client {
    id: number;
    socket: net.Socket;
}

interface Route {
    client: Client | null;
    id: unknown;
    /** The call's grant, ended when the route ends. */
    grantId?: string;
    internal?: "initialize" | "tools/list";
    /** tools/list from a client: the methods the caller may see. */
    narrow?: ReadonlySet<string>;
}

/** One process generation of a host. */
interface Proc {
    hostGeneration: number;
    state: "starting" | "live" | "closing" | "closed";
    proc: ChildProcess | null;
    pid: number | null;
    start: Promise<Proc> | null;
    exited: Promise<void> | null;
    reaped: boolean;
    closing: Promise<void> | null;
    home: string | null;
    stdout: Buffer;
    pending: Map<number, Route>;
    nextId: number;
    onInitialized: ((result: unknown) => void) | null;
    /** Settles a start still in progress with this error (a no-op once the start has settled). */
    abortStart: ((error: Error) => void) | null;
}

interface Bound {
    binding: McpTransportBinding;
    fingerprint: string;
    executor: string;
}

interface Host {
    key: string;
    request: StdioHostIssueRequest;
    epoch: number;
    /** mcpPackageServicePeriod when the ticket was issued. */
    period: number;
    identityId: string;
    owner: string | null;
    state: "open" | "closing" | "closed";
    bound: Bound | null;
    hostGeneration: number;
    current: Proc | null;
    clients: Map<number, Client>;
    clientInitialize: Record<string, unknown> | null;
    initializeResult: unknown;
}

/**
 * The registry's listening address. Linux and macOS: an owner-only Unix socket in the registry's 0700 folder. Windows has
 * no Unix sockets on file paths (libuv binds only named pipes), so a uniquely named pipe; the single-use ticket is what
 * admits a client on every platform.
 */
export function stdioHostSocketPath(dir: string, platform: NodeJS.Platform = process.platform): string {
    const name = randomBytes(12).toString("hex");
    return platform === "win32" ? `\\\\.\\pipe\\pilotswarm-stdiohost-${name}` : path.join(dir, `${name}.sock`);
}

/** Terminate a host process and its descendants: its process group on POSIX, its process tree on Windows. */
function signalProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
    const pid = child.pid;
    if (!pid) return;
    if (process.platform === "win32") {
        // No process groups or signals on Windows: end the whole tree (the server may have started its own children).
        try { spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 }); } catch { /* gone */ }
        try { child.kill(sig); } catch { /* gone */ }
        return;
    }
    try { process.kill(-pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
}

export function createStdioHostRegistry(options: StdioHostRegistryOptions): StdioHostRegistry {
    const log = options.log ?? ((m: string) => console.warn(m));
    const now = options.now ?? Date.now;
    const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ps-stdiohost-"));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const socketPath = stdioHostSocketPath(dir);
    const tickets: Ticket[] = [];
    const hosts = new Map<string, Host>();
    const epochs = new Map<string, number>();
    /** The tool listing of each canonical server, from its first live process: discovery never starts a process. */
    const toolListings = new Map<string, unknown[]>();
    /** Each revision of a package has its own listing. */
    const listingKey = (request: StdioHostIssueRequest) => request.attached ? `${request.canonicalId}\u0000${mcpServingBinding(request)?.fingerprint}` : request.canonicalId;
    let nextClientId = 1;
    let netServer: net.Server | null = null;
    let listening: Promise<void> | null = null;

    const epochOf = (sessionId: string) => epochs.get(sessionId) ?? 1;
    const defaultId = () => { try { return identityRegistry().defaultIdentity().id; } catch { return null; } };
    const procState = (host: Host): StdioHostInfo["state"] => host.state !== "open" ? host.state
        : !host.bound ? "disabled" : host.current?.state === "live" ? "live" : host.current?.state === "starting" ? "starting" : "idle";
    const info = (host: Host): StdioHostInfo => ({
        server: host.request.server, canonicalId: host.request.canonicalId, sessionId: host.request.sessionId,
        identityId: host.identityId, executor: host.bound?.executor ?? null, pid: host.current?.pid ?? null, state: procState(host),
        epoch: host.epoch, hostGeneration: host.hostGeneration, clients: host.clients.size,
    });
    const write = (socket: net.Socket, message: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`); };
    const rpcError = (id: unknown, code: string, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code: -32001, message: `${code}: ${message}`, data: { code } } });

    /** The launch definition and executor the published policy gives this host now (null: no host may run). */
    const currentBound = (request: StdioHostIssueRequest, identityId: string): Bound | null => {
        let binding: PublishedMcpBinding | null;
        try { binding = mcpServingBinding(request); } catch { binding = null; }
        if (!binding || binding.binding.transport !== "stdio" || typeof binding.binding.command !== "string") return null;
        const executor = mcpStdioHostExecutor(request.canonicalId, identityId);
        return executor ? { binding: binding.binding, fingerprint: binding.fingerprint, executor } : null;
    };
    const sameBound = (a: Bound | null, b: Bound | null) => (a === null) === (b === null)
        && (a === null || (a.fingerprint === b!.fingerprint && a.executor === b!.executor));

    const claim = (presented: unknown): Ticket | null => {
        for (let i = tickets.length - 1; i >= 0; i--) if (tickets[i]!.expiresAt <= now()) tickets.splice(i, 1);
        if (typeof presented !== "string" || !presented) return null;
        const value = Buffer.from(presented);
        const index = tickets.findIndex((t) => t.value.length === value.length && timingSafeEqual(t.value, value));
        if (index < 0) return null;
        return tickets.splice(index, 1)[0]!;
    };

    const rawWrite = (proc: Proc, message: unknown) => {
        if (proc.proc?.stdin && !proc.proc.stdin.destroyed) proc.proc.stdin.write(`${JSON.stringify(message)}\n`);
    };

    /** Answer every client request still waiting on a process generation, which will never answer it. */
    const failPending = (proc: Proc, code: string, message: string) => {
        for (const [hostId, route] of [...proc.pending]) {
            proc.pending.delete(hostId);
            endMcpCallGrant(route.grantId, "host-ended");
            if (route.client) write(route.client.socket, rpcError(route.id, code, message));
        }
    };

    const onProcessLine = (host: Host, proc: Proc, line: string) => {
        if (host.current !== proc || proc.state === "closing" || proc.state === "closed") return;
        let message: any;
        try { message = JSON.parse(line); } catch { return; }
        if (!message || typeof message !== "object") return;
        const isResponse = !Object.hasOwn(message, "method") && Object.hasOwn(message, "id");
        if (isResponse) {
            const route = typeof message.id === "number" ? proc.pending.get(message.id) : undefined;
            if (!route) return;
            proc.pending.delete(message.id);
            endMcpCallGrant(route.grantId, "completed");
            if (route.internal === "initialize") { proc.onInitialized?.(Object.hasOwn(message, "result") ? message.result : undefined); return; }
            if (route.internal === "tools/list") {
                if (Array.isArray(message.result?.tools)) toolListings.set(listingKey(host.request), message.result.tools);
                return;
            }
            if (!route.client) return;
            if (route.narrow && Array.isArray(message.result?.tools)) {
                message.result.tools = message.result.tools.filter((tool: any) => typeof tool?.name === "string" && route.narrow!.has(tool.name));
            }
            write(route.client.socket, { ...message, id: route.id });
            return;
        }
        if (Object.hasOwn(message, "id")) {
            // A request from the server (sampling, roots): to the most recent client.
            const last = [...host.clients.values()].pop();
            if (last) write(last.socket, message);
            return;
        }
        for (const client of host.clients.values()) write(client.socket, message);
    };

    /** Terminate and reap one process generation, exactly once. */
    const reap = (proc: Proc): Promise<void> => {
        if (proc.closing) return proc.closing;
        proc.closing = (async () => {
            // A start still in progress ends here: the calls waiting on it are answered, never left waiting.
            if (proc.state === "starting") proc.abortStart?.(new HostError(STDIO_HOST_CLOSED, "The server process was stopped during its start."));
            if (proc.state !== "closed") proc.state = "closing";
            failPending(proc, STDIO_HOST_CLOSED, "The server process stopped.");
            const child = proc.proc;
            if (child && !proc.reaped && child.pid) {
                const signal = (sig: NodeJS.Signals) => signalProcessTree(child, sig);
                signal("SIGTERM");
                const timer = setTimeout(() => signal("SIGKILL"), killGraceMs);
                await proc.exited;
                clearTimeout(timer);
            }
            proc.state = "closed";
            if (proc.home) { try { fs.rmSync(proc.home, { recursive: true, force: true }); } catch { /* best effort */ } }
        })();
        return proc.closing;
    };

    /**
     * Start a process generation for the host's bound definition: spawn it scrubbed, initialize it with the first client's
     * initialize params, and publish it only then. A teardown or a rebind before that reaps it; it is never published.
     */
    const startProc = (host: Host): Proc => {
        const bound = host.bound!;
        const proc: Proc = {
            hostGeneration: host.hostGeneration, state: "starting", proc: null, pid: null, start: null, exited: null, reaped: false,
            closing: null, home: null, stdout: Buffer.alloc(0), pending: new Map(), nextId: 1, onInitialized: null, abortStart: null,
        };
        host.current = proc;
        const fenced = () => host.state !== "open" || host.current !== proc || proc.state !== "starting"
            || epochOf(host.request.sessionId) !== host.epoch;
        proc.start = new Promise<Proc>((resolve, reject) => {
            proc.abortStart = reject;
            const spec = bound.binding;
            let child: ChildProcess;
            try {
                proc.home = fs.mkdtempSync(path.join(dir, "home-"));
                const specEnv = { ...(spec.env ?? {}) };
                const relayEnv = { ...(host.request.relayEnv ?? {}) };
                const relaySocket = relayEnv.PILOTSWARM_IDENTITY_RELAY_SOCKET;
                const ticket = relaySocket
                    ? options.renewRelayTicket?.({ sessionId: host.request.sessionId, server: host.request.server, socketPath: relaySocket }) : null;
                if (ticket) relayEnv.PILOTSWARM_IDENTITY_RELAY_TICKET = ticket;
                for (const [key, value] of Object.entries(relayEnv)) if (HOST_ALLOWED_PILOTSWARM.has(key)) specEnv[key] = value;
                const { env, dropped } = buildStdioHostEnv(specEnv, proc.home, options.workerEnv ?? process.env, bound.executor === defaultId());
                if (dropped.length) log(`[stdio-host] "${host.request.server}": dropped credential-like variables from its env: ${dropped.join(", ")}`);
                child = spawn(spec.command!, [...(spec.args ?? [])], { cwd: spec.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true, windowsHide: true });
            } catch (error) {
                proc.state = "closed";
                if (host.current === proc) host.current = null;
                reject(new HostError(STDIO_HOST_START_FAILED, `MCP server "${host.request.server}" did not start: ${(error as Error).message}`));
                return;
            }
            proc.proc = child;
            proc.pid = child.pid ?? null;
            proc.exited = new Promise<void>((done) => child.once("exit", (code, signal) => {
                proc.reaped = true;
                const was = proc.state;
                proc.state = "closed";
                failPending(proc, STDIO_HOST_CLOSED, "The server process exited.");
                if (host.current === proc) host.current = null;
                if (proc.home) { try { fs.rmSync(proc.home, { recursive: true, force: true }); } catch { /* best effort */ } }
                if (proc.pid !== null) options.onExit?.({ ...info(host), pid: proc.pid, code, signal: signal ?? null });
                if (was === "starting") reject(new HostError(STDIO_HOST_START_FAILED, `MCP server "${host.request.server}" exited during start.`));
                done();
            }));
            child.stdout!.on("data", (chunk: Buffer) => {
                proc.stdout = Buffer.concat([proc.stdout, chunk]);
                if (proc.stdout.length > MAX_LINE_BYTES && proc.stdout.indexOf(10) < 0) { proc.stdout = Buffer.alloc(0); return; }
                let newline: number;
                while ((newline = proc.stdout.indexOf(10)) >= 0) {
                    const line = proc.stdout.subarray(0, newline).toString("utf8");
                    proc.stdout = proc.stdout.subarray(newline + 1);
                    if (line.trim()) onProcessLine(host, proc, line);
                }
            });
            child.stderr!.on("data", () => { /* the server's own diagnostics stay on the worker */ });
            child.stdin!.on("error", () => {});
            child.once("error", (error) => {
                if (proc.state === "starting") {
                    proc.state = "closed";
                    if (host.current === proc) host.current = null;
                    reject(new HostError(STDIO_HOST_START_FAILED, `MCP server "${host.request.server}" did not start: ${error.message}`));
                }
            });
            options.onStarting?.(info(host));
            child.once("spawn", () => {
                proc.pid = child.pid ?? null;
                if (fenced()) {
                    void reap(proc);
                    reject(new HostError(STDIO_HOST_CLOSED, `MCP server "${host.request.server}": its binding ended during start.`));
                    return;
                }
                const timer = setTimeout(() => {
                    if (proc.state !== "starting") return;
                    void reap(proc);
                    reject(new HostError(STDIO_HOST_START_FAILED, `MCP server "${host.request.server}" did not answer initialize.`));
                }, START_TIMEOUT_MS);
                proc.onInitialized = (result) => {
                    clearTimeout(timer);
                    proc.onInitialized = null;
                    if (fenced() || result === undefined) {
                        const wasFenced = fenced();
                        void reap(proc);
                        reject(new HostError(wasFenced ? STDIO_HOST_CLOSED : STDIO_HOST_START_FAILED, `MCP server "${host.request.server}" did not start.`));
                        return;
                    }
                    host.initializeResult ??= result;
                    proc.state = "live";
                    rawWrite(proc, { jsonrpc: "2.0", method: "notifications/initialized" });
                    if (!toolListings.has(listingKey(host.request))) {
                        const listId = proc.nextId++;
                        proc.pending.set(listId, { client: null, id: listId, internal: "tools/list" });
                        rawWrite(proc, { jsonrpc: "2.0", id: listId, method: "tools/list", params: {} });
                    }
                    options.onSpawn?.(info(host));
                    resolve(proc);
                };
                const initId = proc.nextId++;
                proc.pending.set(initId, { client: null, id: initId, internal: "initialize" });
                rawWrite(proc, { jsonrpc: "2.0", id: initId, method: "initialize", params: host.clientInitialize
                    ?? { protocolVersion: DEFAULT_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pilotswarm-stdio-host", version: "1" } } });
            });
        });
        proc.start.catch(() => {});
        return proc;
    };

    /** The host's live process generation, started on demand (joining a start in flight). */
    const ensureStarted = async (host: Host): Promise<Proc> => {
        if (host.state !== "open") throw new HostError(STDIO_HOST_CLOSED, "The host is closing.");
        if (!host.bound) throw new HostError(MCP_DISPATCH_STALE, `MCP server "${host.request.server}" has no enabled method; no host runs.`);
        const current = host.current;
        if (current?.state === "live") return current;
        if (current?.state === "starting") return current.start!;
        return startProc(host).start!;
    };

    /**
     * A publication changed what this host may run (binding, executor, or no enabled method): the running process
     * generation is invalidated and reaped before the key is used again; its in-flight calls are refused.
     */
    const rebind = (host: Host) => {
        if (host.state !== "open") return;
        const next = currentBound(host.request, host.identityId);
        if (sameBound(host.bound, next)) return;
        host.bound = next;
        host.hostGeneration += 1;
        endMcpCallGrants((grant) => grant.sessionId === host.request.sessionId && grant.server === host.request.canonicalId, "host-rebound");
        const old = host.current;
        host.current = null;
        if (old) {
            failPending(old, MCP_DISPATCH_STALE, `MCP server "${host.request.server}": its binding changed; the call was not completed.`);
            void reap(old);
        }
    };
    const unsubscribe = onMcpToolPolicyPublished(() => {
        // A package that left service: its tickets and hosts end for good, also when it comes back (perhaps another owner's).
        const ended = (of: { request: StdioHostIssueRequest; period: number }) => of.period !== mcpPackageServicePeriod(of.request.canonicalId);
        for (let i = tickets.length - 1; i >= 0; i--) if (ended(tickets[i]!)) tickets.splice(i, 1);
        for (const host of [...hosts.values()]) {
            rebind(host);
            if (host.state === "open" && ended(host)) {
                hosts.delete(host.key);
                void closeHosts([host]);
            }
        }
    });

    const acquire = async (ticket: Ticket): Promise<Host> => {
        const request = ticket.request;
        if (ticket.epoch !== epochOf(request.sessionId)) throw new HostError(STDIO_HOST_TICKET_STALE, "The ticket belongs to an ended binding of this session.");
        let caller: string | null = null;
        let owner: string | null = null;
        try { caller = (await options.callerIdentity(request.sessionId)) ?? null; } catch { caller = null; }
        try { owner = options.sessionOwner ? (await options.sessionOwner(request.sessionId)) ?? null : null; } catch { owner = null; }
        if (!caller) throw new HostError(TOOL_CALLER_DENIED, "The session's identity could not be established; no host is bound.");
        if (ticket.epoch !== epochOf(request.sessionId)) throw new HostError(STDIO_HOST_TICKET_STALE, "The session ended while the ticket was claimed.");
        if (ticket.period !== mcpPackageServicePeriod(request.canonicalId)) throw new HostError(STDIO_HOST_TICKET_STALE, "The server's package left service.");
        const key = stdioHostKey(request);
        let host = hosts.get(key);
        if (host) {
            if (host.state !== "open") throw new HostError(STDIO_HOST_CLOSED, "The host is closing.");
            if (host.identityId !== caller || host.owner !== owner) throw new HostError(STDIO_HOST_IDENTITY_CHANGED, "The session's identity is not the host's.");
            return host;
        }
        // Bound, not started: the process starts on the first authorized call.
        host = {
            key, request, epoch: ticket.epoch, period: ticket.period, identityId: caller, owner, state: "open", bound: currentBound(request, caller),
            hostGeneration: 1, current: null, clients: new Map(), clientInitialize: null, initializeResult: undefined,
        };
        hosts.set(key, host);
        return host;
    };

    const refuse = (host: Host, client: Client, message: any, code: string, text: string) => {
        const tool = message?.method === "tools/call" && typeof message?.params?.name === "string" ? message.params.name : null;
        options.onRefuse?.({ sessionId: host.request.sessionId, canonicalId: host.request.canonicalId, tool, code });
        if (Array.isArray(message)) { write(client.socket, rpcError(null, code, text)); return; }
        if (message && typeof message === "object" && Object.hasOwn(message, "id") && typeof message.method === "string") {
            write(client.socket, rpcError(message.id, code, text));
        }
    };

    /** A protocol answer while no process runs: the server's first listing, or its declared names, narrowed. */
    const idleAnswer = (host: Host, method: string, admitted: ReadonlySet<string>): unknown => {
        if (method === "tools/list") {
            const listed = toolListings.get(listingKey(host.request));
            const tools = listed
                ? listed.filter((tool: any) => admitted.has(tool?.name))
                : [...admitted].sort().map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: true } }));
            return { tools };
        }
        if (method === "resources/list") return { resources: [] };
        if (method === "resources/templates/list") return { resourceTemplates: [] };
        if (method === "prompts/list") return { prompts: [] };
        return {};
    };

    const fromClient = async (host: Host, client: Client, message: any) => {
        const frame = classifyMcpMessage(message);
        if (frame.kind === "unsupported") {
            refuse(host, client, message, MCP_ROUTE_UNSUPPORTED, `MCP server "${host.request.server}": ${frame.reason}; nothing was sent.`);
            return;
        }
        if (host.state !== "open") { refuse(host, client, message, STDIO_HOST_CLOSED, "The host is closing."); return; }
        // The host's identity and owner are the session's: checked on every frame.
        let caller: string | null = null;
        let owner: string | null = null;
        try { caller = (await options.callerIdentity(host.request.sessionId)) ?? null; } catch { caller = null; }
        try { owner = options.sessionOwner ? (await options.sessionOwner(host.request.sessionId)) ?? null : null; } catch { owner = null; }
        if (caller !== host.identityId || owner !== host.owner) {
            refuse(host, client, message, STDIO_HOST_IDENTITY_CHANGED, "The session's identity is not the host's; nothing was sent.");
            return;
        }
        if (frame.kind === "call") {
            const decide = () => mcpToolIdentityDecision({ server: host.request.canonicalId, tool: frame.tool, callerIdentityId: caller });
            const decision = decide();
            options.onDecision?.({ sessionId: host.request.sessionId, canonicalId: host.request.canonicalId, tool: frame.tool, ok: decision.ok,
                executor: decision.ok ? decision.runAsIdentityId : null });
            if (!decision.ok) { refuse(host, client, message, decision.code, decision.message); return; }
            const generation = mcpToolPolicyGeneration();
            const hostGeneration = host.hostGeneration;
            if (!host.bound || decision.runAsIdentityId !== host.bound.executor) {
                refuse(host, client, message, MCP_DISPATCH_STALE, `MCP server "${host.request.server}": the call would run as '${decision.runAsIdentityId}', not as its host; nothing was sent.`);
                return;
            }
            let proc: Proc;
            try { proc = await ensureStarted(host); } catch (error: any) {
                refuse(host, client, message, error?.code ?? STDIO_HOST_START_FAILED, error?.message ?? "The host did not start.");
                return;
            }
            // The frame write: everything the call was authorized under, read again, with nothing awaited before the write.
            const now = decide();
            const stale = host.state !== "open" ? "its host closed"
                : host.current !== proc || proc.state !== "live" || host.hostGeneration !== hostGeneration ? "its host was rebound"
                : mcpToolPolicyGeneration() !== generation ? "the MCP policy was published again"
                : !now.ok ? `${now.code}: ${now.message}`
                : now.runAsIdentityId !== decision.runAsIdentityId ? "its executor changed" : null;
            if (stale) { refuse(host, client, message, MCP_DISPATCH_STALE, `MCP server "${host.request.server}": ${stale} while the call waited; nothing was sent.`); return; }
            // A credentialed server's call carries a grant for exactly this call; a public server's carries none. A grant
            // field the client supplied is never passed on.
            const params = { ...(message.params ?? {}) };
            const meta = { ...(params._meta && typeof params._meta === "object" ? params._meta : {}) };
            delete meta[MCP_CALL_GRANT_META_KEY];
            const target = host.bound!.binding.credentialTarget;
            const grantId = target ? issueMcpCallGrant({ sessionId: host.request.sessionId, server: host.request.canonicalId,
                hostGeneration, policyGeneration: generation, method: frame.tool, executor: decision.runAsIdentityId,
                owner: host.owner, target }) : undefined;
            if (grantId) meta[MCP_CALL_GRANT_META_KEY] = grantId;
            if (Object.keys(meta).length) params._meta = meta; else delete params._meta;
            const hostId = proc.nextId++;
            proc.pending.set(hostId, { client, id: message.id, ...(grantId ? { grantId } : {}) });
            rawWrite(proc, { ...message, id: hostId, params });
            return;
        }
        const method = frame.kind === "protocol" ? frame.method : "";
        const isRequest = frame.kind === "protocol" && Object.hasOwn(message, "id");
        const admission = mcpProtocolAdmission(host.request.canonicalId, caller);
        if (frame.kind === "protocol" && !method.startsWith("notifications/") && !admission.tools.size) {
            refuse(host, client, message, TOOL_CALLER_DENIED, `MCP server "${host.request.server}": the caller is admitted to none of its methods; nothing was sent.`);
            return;
        }
        if (isRequest && method === "initialize") {
            // Answered by the host: the real server is initialized by the registry when a process starts.
            if (!host.clientInitialize && message.params && typeof message.params === "object") host.clientInitialize = message.params;
            write(client.socket, { jsonrpc: "2.0", id: message.id, result: host.initializeResult ?? {
                protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
                capabilities: { tools: {} }, serverInfo: { name: host.request.server, version: "pilotswarm-stdio-host" },
            } });
            return;
        }
        if (method === "notifications/initialized") return;
        const proc = host.current?.state === "live" ? host.current : null;
        if (!proc) {
            // Discovery and protocol traffic never start a process.
            if (isRequest) write(client.socket, { jsonrpc: "2.0", id: message.id, result: idleAnswer(host, method, admission.tools) });
            return;
        }
        if (isRequest) {
            const hostId = proc.nextId++;
            proc.pending.set(hostId, { client, id: message.id, ...(method === "tools/list" ? { narrow: admission.tools } : {}) });
            rawWrite(proc, { ...message, id: hostId });
            return;
        }
        if (method === "notifications/cancelled" && message.params && Object.hasOwn(message.params, "requestId")) {
            const entry = [...proc.pending].find(([, route]) => route.client === client && route.id === message.params.requestId);
            if (entry) {
                // A cancelled call's authority ends now; the process is told to stop it.
                endMcpCallGrant(entry[1].grantId, "cancelled");
                rawWrite(proc, { ...message, params: { ...message.params, requestId: entry[0] } });
            }
            return;
        }
        rawWrite(proc, message);
    };

    const serve = (socket: net.Socket) => {
        socket.on("error", () => {});
        let buffer = Buffer.alloc(0);
        let host: Host | null = null;
        let client: Client | null = null;
        let claimed = false;
        let queue: Promise<void> = Promise.resolve();
        const refuseConnection = (code: string, message: string) => { write(socket, { ok: false, error: { code, message } }); socket.end(); socket.destroy(); };
        socket.on("close", () => {
            if (host && client) {
                host.clients.delete(client.id);
                const proc = host.current;
                if (proc) {
                    for (const [hostId, route] of [...proc.pending]) {
                        if (route.client !== client) continue;
                        proc.pending.delete(hostId);
                        endMcpCallGrant(route.grantId, "client-closed");
                    }
                }
            }
        });
        socket.on("data", (chunk: Buffer) => {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > MAX_LINE_BYTES && buffer.indexOf(10) < 0) { refuseConnection(MCP_ROUTE_UNSUPPORTED, "The frame is too large."); return; }
            let newline: number;
            while ((newline = buffer.indexOf(10)) >= 0) {
                const line = buffer.subarray(0, newline).toString("utf8");
                buffer = buffer.subarray(newline + 1);
                if (!claimed) {
                    claimed = true;
                    let hello: any;
                    try { hello = JSON.parse(line); } catch { hello = null; }
                    const ticket = claim(hello?.ticket);
                    if (!ticket) { log(`[stdio-host] refused a connection: ${STDIO_HOST_TICKET_REFUSED}`); refuseConnection(STDIO_HOST_TICKET_REFUSED, "The ticket is missing, wrong or already used."); return; }
                    socket.pause();
                    queue = acquire(ticket).then((acquired) => {
                        if (acquired.state !== "open" || socket.destroyed) {
                            if (!socket.destroyed) refuseConnection(STDIO_HOST_CLOSED, "The host is not running.");
                            return;
                        }
                        host = acquired;
                        client = { id: nextClientId++, socket };
                        acquired.clients.set(client.id, client);
                        write(socket, { ok: true });
                    }, (error: any) => {
                        log(`[stdio-host] refused "${ticket.request.server}" for session ${ticket.request.sessionId}: ${error?.code ?? "error"}`);
                        refuseConnection(error?.code ?? STDIO_HOST_START_FAILED, error?.message ?? "The host was not bound.");
                    }).finally(() => socket.resume());
                    continue;
                }
                let message: unknown;
                try { message = JSON.parse(line); } catch { message = undefined; }
                queue = queue.then(async () => {
                    if (!host || !client) return;
                    try { await fromClient(host, client, message); }
                    catch (error: any) {
                        const id = (message as any)?.id;
                        if (id !== undefined) write(socket, rpcError(id, error?.code ?? STDIO_HOST_CLOSED, error?.message ?? "failed"));
                    }
                });
            }
        });
    };

    // A worker that exits without a shutdown still takes its server process groups with it (they are detached so that
    // teardown can end a server's whole tree).
    const killAllOnExit = () => {
        for (const host of hosts.values()) {
            const pid = host.current?.pid;
            if (pid && !host.current!.reaped && host.current!.proc) signalProcessTree(host.current!.proc, "SIGKILL");
        }
    };
    process.once("exit", killAllOnExit);

    const ensureListening = () => {
        if (listening) return;
        netServer = net.createServer(serve);
        listening = new Promise<void>((resolve, reject) => {
            netServer!.once("error", reject);
            netServer!.listen(socketPath, () => {
                netServer!.off("error", reject);
                if (process.platform !== "win32") { try { fs.chmodSync(socketPath, 0o600); } catch {} }
                resolve();
            });
        });
        listening.catch(() => {});
        netServer.unref();
    };

    const closeHosts = async (own: Host[]) => {
        const reaps: Promise<void>[] = [];
        for (const host of own) {
            host.state = "closing";
            for (const client of host.clients.values()) client.socket.destroy();
            host.clients.clear();
            if (host.current) reaps.push(reap(host.current));
        }
        await Promise.all(reaps);
        for (const host of own) {
            host.state = "closed";
            if (hosts.get(host.key) === host) hosts.delete(host.key);
        }
    };

    const closeSession = async (sessionId: string) => {
        // Fence first: stale every ticket and block every acquire of this session, then kill.
        epochs.set(sessionId, epochOf(sessionId) + 1);
        for (let i = tickets.length - 1; i >= 0; i--) if (tickets[i]!.request.sessionId === sessionId) tickets.splice(i, 1);
        endMcpCallGrants((grant) => grant.sessionId === sessionId, "teardown");
        await closeHosts([...hosts.values()].filter((host) => host.request.sessionId === sessionId));
    };

    return {
        dir,
        issue(request) {
            if (!request?.sessionId || !request.canonicalId || !request.server) {
                throw new HostError(STDIO_HOST_TICKET_REFUSED, "A STDIO host ticket needs a session, a server and its canonical id.");
            }
            const period = request.period ?? mcpPackageServicePeriod(request.canonicalId);
            if (period !== mcpPackageServicePeriod(request.canonicalId) || !mcpPackageInService(request.canonicalId)) {
                throw new HostError(STDIO_HOST_TICKET_REFUSED, "The server's package left service.");
            }
            ensureListening();
            const value = randomBytes(32).toString("base64url");
            tickets.push({ value: Buffer.from(value), expiresAt: now() + TICKET_TTL_MS, request: structuredClone(request), epoch: epochOf(request.sessionId), period });
            return { command: process.execPath, args: [stdioHostShimPath()], env: { [STDIO_HOST_SOCKET_ENV]: socketPath, [STDIO_HOST_TICKET_ENV]: value } };
        },
        closeSession,
        async closeAll() {
            unsubscribe();
            const sessions = new Set([...hosts.values()].map((host) => host.request.sessionId));
            for (const ticket of tickets) sessions.add(ticket.request.sessionId);
            await Promise.all([...sessions].map((sessionId) => closeSession(sessionId)));
            const server = netServer;
            netServer = null;
            listening = null;
            if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
            if (process.platform !== "win32") { try { fs.unlinkSync(socketPath); } catch {} }
            process.removeListener("exit", killAllOnExit);
        },
        hosts() {
            return [...hosts.values()].map(info);
        },
        describe(ticket) {
            const value = Buffer.from(String(ticket ?? ""));
            const found = tickets.find((t) => t.expiresAt > now() && t.value.length === value.length && timingSafeEqual(t.value, value));
            if (!found) return null;
            let binding = mcpServingBinding(found.request)?.binding ?? null;
            if (binding && Object.keys(found.request.relayEnv ?? {}).length) {
                // The launch definition the host would run: the binding's env plus this session's relay socket and ticket.
                binding = { ...binding, env: { ...(binding.env ?? {}), ...found.request.relayEnv } };
            }
            return { ...structuredClone(found.request), binding: binding ? structuredClone(binding) : null };
        },
    };
}
