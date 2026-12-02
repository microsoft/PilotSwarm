/**
 * WO-DEV-7 (owner correction): scripts and tools still run in identity session trees, but never with the cluster managed
 * identity or any worker credential. A script whose Workflow session is in an identity tree (getSessionIdentity mode
 * "user") runs credential-scrubbed: an environment built only from a short allowlist (then checked against a credential
 * denylist), file access only to its fresh work folder, and a private network namespace (`unshare --net`) with no route
 * to the instance-metadata token endpoint or anything else; it reaches PilotSwarm through a Unix socket in its folder.
 * When it needs auth it must run as the user, and no user-token broker exists yet, so a credential request fails closed
 * (IDENTITY_USER_AUTH_UNAVAILABLE); it never falls back to the worker's identity.
 *
 * This module holds the pure checks and the once-per-process network-namespace probe (exported for tests).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Prefix of a run refused because the sandbox (or the identity it depends on) could not be established. */
export const IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE = "IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE";
/** Prefix of a credential request from an identity-tree script: user auth does not exist yet. */
export const IDENTITY_USER_AUTH_UNAVAILABLE = "IDENTITY_USER_AUTH_UNAVAILABLE";
/** Prefix of any other tool call from an identity-tree script. */
export const IDENTITY_TOOL_DENIED = "IDENTITY_TOOL_DENIED";
/** Prefix of a credential request from a script outside an identity tree. */
export const CREDENTIAL_REQUEST_UNSUPPORTED = "CREDENTIAL_REQUEST_UNSUPPORTED";

/** The reserved tool name the prelude's requestCredential(scope) calls. Never routed to a real tool. */
export const SCRIPT_CREDENTIAL_TOOL = "__pilotswarm_credential__";

export const IDENTITY_USER_AUTH_UNAVAILABLE_MESSAGE =
    `${IDENTITY_USER_AUTH_UNAVAILABLE}: this script needs user auth; user authentication is not available yet`;
export const CREDENTIAL_REQUEST_UNSUPPORTED_MESSAGE = `${CREDENTIAL_REQUEST_UNSUPPORTED}: scripts cannot request credentials`;
export const SCRIPT_NETWORK_ISOLATION_UNAVAILABLE_MESSAGE = `${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}: cannot guarantee the script has no `
    + "route to credential endpoints (network namespace isolation unavailable)";

export function identityToolDeniedMessage(name: string): string {
    return `${IDENTITY_TOOL_DENIED}: tool ${name} is not available to scripts in identity sessions yet`;
}

/** A tool name that looks like a request for a credential (an identity-tree script gets IDENTITY_USER_AUTH_UNAVAILABLE). */
const CREDENTIAL_TOOL_PATTERN = /(credential|token|auth|login|secret|password|keyvault|key_vault|managed_identity|msi|imds|az_cli|azure_cli|kubeconfig|kubectl|get_?access)/i;

export function looksLikeCredentialTool(name: string): boolean {
    return name === SCRIPT_CREDENTIAL_TOOL || CREDENTIAL_TOOL_PATTERN.test(name);
}

/** An Error with a string code (the script sees both on its rejected callTool). */
export function scriptToolError(message: string): Error & { code: string } {
    const code = message.slice(0, message.indexOf(":") > 0 ? message.indexOf(":") : message.length);
    return Object.assign(new Error(message), { code });
}

/** A credential-scrubbed run could not be set up; the run is refused (fail closed), the tree is not. */
export class ScriptSandboxUnavailableError extends Error {
    readonly code = IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE;
    constructor(message: string) {
        super(message.startsWith(`${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}:`) ? message : `${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}: ${message}`);
        this.name = "ScriptSandboxUnavailableError";
    }
}

// ─── Classification ───

/** The catalog read classification needs (optional: a catalog without it cannot classify, so the run is refused). */
export interface ScriptIdentityCatalog {
    getSessionIdentity?(sessionId: string): Promise<{ mode: string } | null>;
}

export type ScriptIdentityClass =
    | { kind: "managed" }
    | { kind: "user" }
    | { kind: "refused"; message: string };

/**
 * How a script of `workflowSessionId` runs: null or "managed" identity, as always; "user" (an identity tree), scrubbed;
 * anything else, no lookup, or a lookup that throws, refused (this run only).
 */
export async function classifyScriptIdentity(catalog: ScriptIdentityCatalog | null | undefined, workflowSessionId: string): Promise<ScriptIdentityClass> {
    const refused = (why: string): ScriptIdentityClass => ({ kind: "refused", message: `${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}: the identity of `
        + `session ${workflowSessionId} could not be established (${why}), so this script run was refused; it never runs with the worker's credentials.` });
    let lookup: ScriptIdentityCatalog["getSessionIdentity"];
    try { lookup = catalog?.getSessionIdentity; } catch { return refused("the catalog could not be read"); }
    if (typeof lookup !== "function") return refused("this server cannot look up session identities");
    let identity: { mode?: unknown } | null;
    try { identity = await lookup.call(catalog, workflowSessionId); } catch { return refused("the identity lookup failed"); }
    if (identity === null || identity === undefined) return { kind: "managed" };
    if (typeof identity !== "object") return refused("the identity lookup returned an unknown value");
    if (identity.mode === "managed") return { kind: "managed" };
    if (identity.mode === "user") return { kind: "user" };
    return refused(`unknown identity mode ${JSON.stringify(String(identity.mode)).slice(0, 40)}`);
}

// ─── Environment ───

/** The only worker variables a scrubbed script inherits. */
export const SCRUBBED_INHERITED_ENV = ["PATH", "LANG", "LC_ALL", "TZ"] as const;
/** The per-run variables a script gets (the only PILOTSWARM_* keys allowed). */
export const SCRIPT_RUN_ENV_KEYS = ["PILOTSWARM_WORKFLOW_ENDPOINT", "PILOTSWARM_WORKFLOW_TOKEN", "PILOTSWARM_WORKFLOW_SESSION_ID",
    "PILOTSWARM_WORKFLOW_NODE_ID"] as const;

const CREDENTIAL_KEY_PREFIX = /^(AZURE_|AWS_|GOOGLE_|GCE_|ARM_|MSI_|IDENTITY_|KUBE|PG|DATABASE_URL|COPILOT_|GITHUB_|GH_|ACTIONS_|SSH_|NPM_TOKEN)/i;
const CREDENTIAL_KEY_WORD = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|CONNECTION_?STRING|_KEY$)/i;
/** Worker variables naming credential files: no scrubbed value may name them. */
const CREDENTIAL_PATH_VARIABLES = ["AZURE_FEDERATED_TOKEN_FILE", "KUBECONFIG"] as const;

export interface ScrubbedEnvInput {
    workDir: string;
    endpoint: string;
    token: string;
    sessionId: string;
    nodeId: string;
}

/** A scrubbed script's environment: PATH, LANG, LC_ALL, TZ from the worker, its folder as HOME and temp, and the run's variables. */
export function buildScrubbedScriptEnv(input: ScrubbedEnvInput, workerEnv: Record<string, string | undefined> = process.env): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of SCRUBBED_INHERITED_ENV) {
        const value = workerEnv[key];
        if (typeof value === "string") env[key] = value;
    }
    Object.assign(env, {
        HOME: input.workDir,
        TMPDIR: input.workDir,
        TMP: input.workDir,
        TEMP: input.workDir,
        PILOTSWARM_WORKFLOW_ENDPOINT: input.endpoint,
        PILOTSWARM_WORKFLOW_TOKEN: input.token,
        PILOTSWARM_WORKFLOW_SESSION_ID: input.sessionId,
        PILOTSWARM_WORKFLOW_NODE_ID: input.nodeId,
    });
    return env;
}

/**
 * Why `env` could carry a worker credential, or null. Refused: a key on the credential denylist (except the run's own
 * PILOTSWARM_WORKFLOW_TOKEN), any PILOTSWARM_* key other than the run's four, and any value that names the worker's
 * AZURE_FEDERATED_TOKEN_FILE or KUBECONFIG path.
 */
export function scrubbedEnvProblem(env: Record<string, string | undefined>, workerEnv: Record<string, string | undefined> = process.env): string | null {
    const runKeys = new Set<string>(SCRIPT_RUN_ENV_KEYS);
    for (const key of Object.keys(env)) {
        if (/^PILOTSWARM_/i.test(key) && !runKeys.has(key)) return `environment variable ${key} is not one of the run's variables`;
        if (key === "PILOTSWARM_WORKFLOW_TOKEN") continue;
        if (CREDENTIAL_KEY_PREFIX.test(key) || CREDENTIAL_KEY_WORD.test(key)) return `environment variable ${key} may carry a credential`;
    }
    const credentialPaths = CREDENTIAL_PATH_VARIABLES.map(name => workerEnv[name]).filter((value): value is string => typeof value === "string" && value.trim() !== "");
    for (const [key, value] of Object.entries(env)) {
        if (typeof value !== "string") continue;
        for (const credentialPath of credentialPaths) {
            if (value === credentialPath || value.split(path.delimiter).includes(credentialPath)) {
                return `environment variable ${key} names a worker credential file`;
            }
        }
    }
    return null;
}

// ─── Files and permissions ───

/** The permission-model flags a scrubbed script must never get. */
const FORBIDDEN_PERMISSION_FLAGS = ["--allow-child-process", "--allow-worker", "--allow-addons", "--allow-wasi"];
const WORK_DIR_PREFIX = "pilotswarm-script-";

/**
 * Why `nodeArgs` (the node flags and script path) or `workDir` breaks the scrubbed file rules, or null: --permission on,
 * file reads and writes only of the fresh work folder (a 0700 folder this process owns, directly under os.tmpdir(), holding
 * only the script and the socket), and no child-process, worker, addon or WASI grant.
 */
export function scrubbedPermissionProblem(nodeArgs: readonly string[], workDir: string, allowedEntries: readonly string[]): string | null {
    if (!nodeArgs.includes("--permission")) return "the permission model is not on";
    for (const arg of nodeArgs) {
        const flag = arg.split("=")[0];
        if (FORBIDDEN_PERMISSION_FLAGS.includes(flag)) return `flag ${flag} is not allowed`;
        if (flag === "--allow-fs-read" || flag === "--allow-fs-write") {
            if (arg !== `${flag}=${workDir}`) return `${flag} grants more than the script's work folder`;
        } else if (flag.startsWith("--allow-") && flag !== "--allow-net") {
            return `flag ${flag} is not allowed`;
        }
    }
    try {
        const parent = fs.realpathSync(path.dirname(workDir));
        if (parent !== fs.realpathSync(os.tmpdir())) return "the work folder is not directly under the temp folder";
        if (!path.basename(workDir).startsWith(WORK_DIR_PREFIX)) return "the work folder is not a fresh script folder";
        const stat = fs.lstatSync(workDir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return "the work folder is not a directory";
        if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return "the work folder is not owned by this worker";
        if ((stat.mode & 0o077) !== 0) return "the work folder is readable by others";
        const extra = fs.readdirSync(workDir).filter(entry => !allowedEntries.includes(entry));
        if (extra.length) return "the work folder is not fresh";
    } catch (error) {
        return `the work folder cannot be checked (${error instanceof Error ? error.message : String(error)})`;
    }
    return null;
}

// ─── Network namespace ───

/** Where unshare is looked for (never through the environment's PATH). */
export const UNSHARE_CANDIDATES = ["/usr/bin/unshare", "/bin/unshare"] as const;
const PROBE_TIMEOUT_MS = 10_000;

export type ScriptSandboxProbeResult = { ok: true; unshare: string } | { ok: false; reason: string };
export type ScriptSandboxProbe = () => Promise<ScriptSandboxProbeResult>;

/** The command and arguments that run node with `nodeArgs` in a new user and network namespace. */
export function sandboxedSpawn(unshare: string, execPath: string, nodeArgs: readonly string[]): { command: string; args: string[] } {
    return { command: unshare, args: ["--net", "--map-root-user", execPath, ...nodeArgs] };
}

/**
 * Run in the probe's namespace: exits 0 only when there is no IPv4 route at all (/proc/net/route is empty or its header),
 * every IPv6 route is on lo, and lo is the only interface.
 */
const PROBE_CODE = `
const fs = require("fs");
const lines = file => fs.readFileSync(file, "utf8").split("\\n").filter(line => line.trim() !== "");
const v4 = lines("/proc/net/route");
if (v4.length > 1 || (v4.length === 1 && !/^Iface\\s/.test(v4[0]))) process.exit(3);
let v6 = [];
try { v6 = lines("/proc/net/ipv6_route"); } catch {}
if (v6.some(line => line.trim().split(/\\s+/).at(-1) !== "lo")) process.exit(4);
const devices = lines("/proc/net/dev").slice(2).map(line => line.split(":")[0].trim());
if (devices.some(name => name !== "lo")) process.exit(5);
process.exit(0);
`;

function findUnshare(): string | null {
    for (const candidate of UNSHARE_CANDIDATES) {
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch { /* next */ }
    }
    return null;
}

/** The real probe: a throwaway node in a new network namespace checks it has no route out. */
export async function probeScriptNetworkIsolation(): Promise<ScriptSandboxProbeResult> {
    if (process.platform !== "linux") return { ok: false, reason: `network namespaces are not available on ${process.platform}` };
    const unshare = findUnshare();
    if (!unshare) return { ok: false, reason: "unshare is not installed" };
    const { command, args } = sandboxedSpawn(unshare, process.execPath, ["-e", PROBE_CODE]);
    return new Promise<ScriptSandboxProbeResult>(resolve => {
        let settled = false;
        const done = (result: ScriptSandboxProbeResult) => { if (!settled) { settled = true; resolve(result); } };
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(command, args, { env: {}, stdio: "ignore", windowsHide: true, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL" });
        } catch (error) {
            done({ ok: false, reason: `unshare did not start (${error instanceof Error ? error.message : String(error)})` });
            return;
        }
        child.on("error", error => done({ ok: false, reason: `unshare did not start (${error.message})` }));
        child.on("close", (code, signal) => done(code === 0
            ? { ok: true, unshare }
            : { ok: false, reason: `the namespace probe failed (${signal ? `signal ${signal}` : `exit ${String(code)}`})` }));
    });
}

let probeOverride: ScriptSandboxProbe | null = null;
let probeSuccess: Promise<ScriptSandboxProbeResult> | null = null;

/**
 * Tests only: replace the probe (null restores the real one). Either way the cached result is dropped, so the next
 * scrubbed run probes again.
 */
export function __setScriptSandboxProbeForTests(probe: ScriptSandboxProbe | null): void {
    probeOverride = probe;
    probeSuccess = null;
}

/**
 * Whether a scrubbed script can run in a private network namespace, and with which unshare. The real probe runs once per
 * process while it succeeds (its success is cached); a failure is not cached, so a later run probes again.
 */
export async function scriptSandboxAvailable(): Promise<ScriptSandboxProbeResult> {
    if (probeOverride) {
        try { return await probeOverride(); } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : String(error) }; }
    }
    if (probeSuccess) return probeSuccess;
    const attempt = probeScriptNetworkIsolation().catch((error): ScriptSandboxProbeResult => ({ ok: false, reason: String(error) }));
    probeSuccess = attempt;
    const result = await attempt;
    if (!result.ok && probeSuccess === attempt) probeSuccess = null;
    return result;
}
