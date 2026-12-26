/**
 * Scripts and tools still run in identity session trees, but never with the cluster managed
 * identity or any worker credential. A script whose Workflow session is in an identity tree (getSessionIdentity mode
 * "user") runs credential-scrubbed: an environment built only from a short allowlist (then checked against a credential
 * denylist), file access only to its fresh work folder, and a private network namespace (`unshare --net`) with no route
 * to the instance-metadata token endpoint or anything else; it reaches PilotSwarm only through an inherited pipe (fd 4).
 * Eligible declared tool calls run on the host as the owner, subject to approval. The script receives only the
 * result, never a raw credential. Direct credential requests refuse; there is no fallback to the worker's identity.
 *
 * Security item 3 (most restrictive wins): only an explicit, successful "default" answer selects normal execution; a
 * missing, failed or ambiguous identity lookup refuses the run (IDENTITY_LOOKUP_FAILED). And the Node permission model is
 * not an OS boundary, so a scrubbed script also runs under a kernel-enforced Landlock file boundary (util-linux setpriv,
 * inside the unshare'd namespace), confirmed by a per-run preflight before the script starts; no confirmation, no run.
 *
 * Landlock is pinned to a minimum ABI (MIN_LANDLOCK_ABI, no weaker retry); a seccomp filter (loaded by
 * setpriv) refuses AF_UNIX sockets and io_uring, since Landlock below ABI 6 does not stop connect() to a Unix socket
 * outside the folder; and the preflight, run under the same command and environment, must also be denied the host's
 * sensitive targets (federated token, /var/run/secrets, CSI secret mounts, /proc of the worker and of pid 1), both Unix
 * sockets, and must see no credential-shaped environment variable name.
 *
 * This module holds the pure checks, the once-per-process network-namespace probe and the per-run file-boundary
 * preflight (exported for tests).
 */
import { spawn } from "node:child_process";
import { DEFAULT_IDENTITY_MODE } from "../identity-base.js";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** Prefix of a run refused because the sandbox (or the identity it depends on) could not be established. */
export const IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE = "IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE";
/** Prefix of a credential request from an identity-tree script: user auth does not exist yet. */
export const IDENTITY_USER_AUTH_UNAVAILABLE = "IDENTITY_USER_AUTH_UNAVAILABLE";
/** Prefix of any other tool call from an identity-tree script. */
export const IDENTITY_TOOL_DENIED = "IDENTITY_TOOL_DENIED";
/**
 * Sub-code (after the IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE prefix) of a run refused because the workflow session's identity
 * lookup was missing, failed, found nothing or answered something unknown. Only an explicit "default" runs normally.
 */
export const IDENTITY_LOOKUP_FAILED = "IDENTITY_LOOKUP_FAILED";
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
    | { kind: "default" }
    | { kind: "user" }
    | { kind: "refused"; message: string };

/** The refusal of a script run whose session identity could not be established. */
export function scriptIdentityLookupFailedMessage(workflowSessionId: string, why = "the identity lookup failed"): string {
    return `${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}: ${IDENTITY_LOOKUP_FAILED}: the identity of session ${workflowSessionId} could not be `
        + `established (${why}), so this script run was refused; it never runs with the worker's credentials.`;
}

/**
 * How a script of `workflowSessionId` runs. Most restrictive wins: only an explicit, successful { mode: "default" } answer
 * runs as always; "user" (an identity tree) runs scrubbed; anything else (no lookup, a lookup that throws, null/undefined
 * (no such session), a non-object or an unknown mode) refuses this run only (IDENTITY_LOOKUP_FAILED), never the worker's
 * authority. The real catalog (cms getSessionIdentity) answers { mode: "default" } for every live session that is not in
 * an identity tree, flag on or off; it answers null only for a missing or deleted session.
 */
export async function classifyScriptIdentity(catalog: ScriptIdentityCatalog | null | undefined, workflowSessionId: string): Promise<ScriptIdentityClass> {
    const refused = (why: string): ScriptIdentityClass => ({ kind: "refused", message: scriptIdentityLookupFailedMessage(workflowSessionId, why) });
    let lookup: ScriptIdentityCatalog["getSessionIdentity"];
    try { lookup = catalog?.getSessionIdentity; } catch { return refused("the catalog could not be read"); }
    // Neither this process's identity setting nor a store's schema proves what a persisted session is: only the lookup's
    // answer for this session does. The real catalog answers { mode: "default" } for every live session on a store
    // without the identity columns, so identity-off deployments run scripts as before.
    if (typeof lookup !== "function") return refused("this server cannot look up session identities");
    let identity: unknown;
    try { identity = await lookup.call(catalog, workflowSessionId); } catch { return refused("the identity lookup failed"); }
    if (identity === null || identity === undefined) return refused("the identity lookup returned no identity for the session");
    if (typeof identity !== "object") return refused("the identity lookup returned an unknown value");
    let mode: unknown;
    try { mode = (identity as { mode?: unknown }).mode; } catch { return refused("the identity lookup returned an unreadable value"); }
    if (mode === DEFAULT_IDENTITY_MODE) return { kind: DEFAULT_IDENTITY_MODE };
    if (mode === "user") return { kind: "user" };
    return refused(`unknown identity mode ${JSON.stringify(String(mode)).slice(0, 40)}`);
}

// ─── Environment ───

/** The only worker variables a scrubbed script inherits. */
export const SCRUBBED_INHERITED_ENV = ["PATH", "LANG", "LC_ALL", "TZ"] as const;
/** The per-run variables a script gets (the only PILOTSWARM_* keys allowed). */
export const SCRIPT_RUN_ENV_KEYS = ["PILOTSWARM_WORKFLOW_ENDPOINT", "PILOTSWARM_WORKFLOW_TOKEN", "PILOTSWARM_WORKFLOW_SESSION_ID",
    "PILOTSWARM_WORKFLOW_NODE_ID"] as const;

const CREDENTIAL_KEY_PREFIX = /^(AZURE_|AWS_|GOOGLE_|GCE_|ARM_|MSI|IDENTITY_|KUBE|PG|DATABASE_URL|COPILOT_|GITHUB_|GH_|ACTIONS_|SSH_|NPM_TOKEN)/i;
/**
 * Environment variable names that must never reach a scrubbed script (or its preflight): checked by
 * scrubbedEnvProblem, dropped by buildScrubbedScriptEnv, and reported (names only) by the preflight from inside the sandbox.
 */
export const SCRIPT_ENV_LEAK_PATTERN = /^(AZURE_|PG|IDENTITY_|MSI|KUBE|AWS_|GOOGLE_|ARM_|ACTIONS_|GITHUB_TOKEN)/i;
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
    for (const key of Object.keys(env)) {
        if (SCRIPT_ENV_LEAK_PATTERN.test(key)) delete env[key];
    }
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
        if (SCRIPT_ENV_LEAK_PATTERN.test(key)) return `environment variable ${key} may carry a credential`;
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
 * only the script: a scrubbed script's endpoint is an inherited pipe, never a socket in its folder), and no child-process, worker, addon or WASI grant.
 */
export function scrubbedPermissionProblem(nodeArgs: readonly string[], workDir: string, allowedEntries: readonly string[]): string | null {
    // Node's permission model is always required; the kernel (Landlock) boundary is required on top of it, never instead.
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
    const candidates = testOptions.unshare !== undefined ? [testOptions.unshare] : UNSHARE_CANDIDATES;
    for (const candidate of candidates) {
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

/** Test-only knobs of the scrubbed sandbox (see __setScriptSandboxForTests). */
export interface ScriptSandboxTestOptions {
    /** The unshare to use instead of UNSHARE_CANDIDATES (a path that is not there makes the probe fail). */
    unshare?: string;
    /** The setpriv to use instead of SETPRIV_CANDIDATES (a path that is not there refuses the run). */
    setpriv?: string;
    /**
     * Replaces the preflight child: its answer is judged exactly as the real child's report is. A thrown error whose
     * `setprivRefused` is true stands for setpriv refusing the Landlock rules (an ABI below MIN_LANDLOCK_ABI).
     */
    preflight?: (input: ScriptFsPreflightInput) => Promise<unknown>;
}

let testOptions: ScriptSandboxTestOptions = {};

/** Tests only: set (or, with null, clear) the sandbox's test knobs. The cached namespace probe result is dropped. */
export function __setScriptSandboxForTests(options: ScriptSandboxTestOptions | null): void {
    testOptions = options ? { ...options } : {};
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

// ─── File boundary (Landlock) and socket boundary (seccomp) ───

/** Where setpriv (util-linux) is looked for (never through the environment's PATH). */
export const SETPRIV_CANDIDATES = ["/usr/bin/setpriv", "/bin/setpriv"] as const;
export const SCRIPT_FS_BOUNDARY_UNAVAILABLE_MESSAGE = `${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}: cannot confirm a kernel-enforced file `
    + "boundary for the script (Landlock file isolation via setpriv unavailable)";
/**
 * The minimum Landlock ABI a scrubbed run needs (3: truncate is handled, so a script cannot truncate a file
 * outside its folder). The rules always handle truncate; a kernel or setpriv that refuses them refuses the run (no retry
 * with weaker rules).
 */
export const MIN_LANDLOCK_ABI = 3;
const PREFLIGHT_TIMEOUT_MS = 10_000;
const PREFLIGHT_OUTPUT_BYTES = 64 * 1024;
/** The file the preflight writes, reads and removes in the work folder. */
export const SCRIPT_PREFLIGHT_FILE = ".pilotswarm-preflight";
/** System files the preflight must be denied (the first that exists is used). */
const PREFLIGHT_REFERENCE_FILES = ["/etc/passwd", "/etc/hostname"] as const;

const SYSTEM_EXEC = "execute,read-file,read-dir";
/** Full access beneath the work folder; truncate needs Landlock ABI >= MIN_LANDLOCK_ABI (3). */
const WORK_DIR_ACCESS = ["read-file", "read-dir", "write-file", "make-reg", "make-dir", "make-sock", "remove-file", "remove-dir", "truncate"] as const;

/** The boundary a scrubbed script runs under: setpriv, the node it runs (a real path), the Landlock rules and the seccomp filter file. */
export interface ScriptFsBoundary {
    setpriv: string;
    node: string;
    rules: string[];
    /** The seccomp filter setpriv loads (a parent-owned file outside the work folder; see buildScriptSeccompFilter). */
    seccompFilter: string;
}

/** A host path the preflight must be denied: a file is read, a dir is listed. Paths only, never contents. */
export interface ScriptSensitiveTarget {
    path: string;
    kind: "file" | "dir";
}

export interface ScriptFsPreflightInput extends ScriptFsBoundary {
    unshare: string;
    workDir: string;
    referenceFile: string;
    /** The scrubbed environment the script gets (the preflight runs with exactly this). */
    env: Record<string, string>;
    /** Sensitive host paths that exist on this host; each must be denied (EACCES/EPERM). */
    sensitiveTargets: ScriptSensitiveTarget[];
    /** A listening pathname Unix socket outside the work folder; connecting must be denied. */
    socketPath: string;
    /** A listening abstract Unix socket name (without the leading NUL); connecting must be denied. */
    abstractSocket: string;
}

export type ScriptFsBoundaryResult =
    | { ok: true; boundary: ScriptFsBoundary; /** Removes the seccomp filter's private folder (call when the run ends). */ cleanup: () => void }
    | { ok: false; reason: string };

/** A path a Landlock rule may name: absolute, and free of the rule syntax's ':' and ',' (and of control characters). */
function ruleSafePath(value: string): boolean {
    return path.isAbsolute(value) && !/[:,\u0000-\u001f]/.test(value);
}

function isUnderUsr(real: string): boolean {
    return real === "/usr" || real.startsWith("/usr/");
}

/**
 * The Landlock rules of a scrubbed run, or why there are none: execute+read of /usr (and of /lib, /lib64, /bin, /sbin
 * where they are real folders outside /usr, and of the node's own folder when it is outside /usr), read of /etc/ssl,
 * /dev/null read+write, /dev/urandom read, and full access (truncate included: Landlock ABI >= MIN_LANDLOCK_ABI) beneath
 * the work folder only. A path with ':' or ',' is refused.
 */
export function scriptLandlockRules(workDir: string, node: string): { rules: string[] } | { problem: string } {
    if (!ruleSafePath(workDir)) return { problem: "the work folder's path cannot be named in a Landlock rule (it has ':' or ',')" };
    const rules: string[] = [];
    const add = (access: string, target: string): string | null => {
        if (!ruleSafePath(target)) return `the path ${JSON.stringify(target).slice(0, 120)} cannot be named in a Landlock rule`;
        rules.push(`path-beneath:${access}:${target}`);
        return null;
    };
    const execDirs = new Set<string>();
    try { execDirs.add(fs.realpathSync("/usr")); } catch { return { problem: "/usr is not there" }; }
    for (const dir of ["/lib", "/lib64", "/bin", "/sbin"]) {
        let real: string;
        try { real = fs.realpathSync(dir); } catch { continue; }
        if (!isUnderUsr(real)) execDirs.add(real);
    }
    const nodeDir = path.dirname(node);
    if (!isUnderUsr(nodeDir)) execDirs.add(nodeDir);
    for (const dir of execDirs) {
        const problem = add(SYSTEM_EXEC, dir);
        if (problem) return { problem };
    }
    const optional: Array<[string, string]> = [["read-file,read-dir", "/etc/ssl"], ["read-file,write-file", "/dev/null"], ["read-file", "/dev/urandom"]];
    for (const [access, target] of optional) {
        if (!fs.existsSync(target)) continue;
        const problem = add(access, target);
        if (problem) return { problem };
    }
    const problem = add(WORK_DIR_ACCESS.join(","), workDir);
    if (problem) return { problem };
    return { rules };
}

// classic BPF opcodes and seccomp return values
const BPF_LD_W_ABS = 0x20;
const BPF_JEQ_K = 0x15;
const BPF_JGE_K = 0x35;
const BPF_RET_K = 0x06;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO_EACCES = 0x00050000 | 13;
const X32_SYSCALL_BIT = 0x40000000;
const NR_IO_URING_SETUP = 425;
const AF_UNIX = 1;
/** seccomp_data offsets: nr (0), arch (4), args[0] (16; its low 32 bits on little-endian). */
const SECCOMP_DATA_NR = 0;
const SECCOMP_DATA_ARCH = 4;
const SECCOMP_DATA_ARG0 = 16;
const SECCOMP_ARCHES: Readonly<Record<string, { audit: number; socket: number; socketpair: number }>> = {
    x64: { audit: 0xC000003E, socket: 41, socketpair: 53 },
    arm64: { audit: 0xC00000B7, socket: 198, socketpair: 199 },
};

/**
 * The seccomp program (struct sock_filter[], little-endian) a scrubbed script runs under, or null when this
 * architecture has none (the run is then refused): a foreign architecture or an x32 syscall kills the process;
 * io_uring_setup, and socket/socketpair with domain AF_UNIX, fail EACCES; everything else is allowed. Landlock below ABI 6
 * does not stop connect() to a pathname Unix socket outside the work folder; this does (pathname and abstract). The
 * script's endpoint is an inherited pipe (fd 4), which needs no new socket.
 */
export function buildScriptSeccompFilter(arch: string = process.arch): Buffer | null {
    if (!Object.hasOwn(SECCOMP_ARCHES, arch)) return null;
    const known = SECCOMP_ARCHES[arch];
    const program: Array<[number, number, number, number]> = [
        /* 0 */ [BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_ARCH],
        /* 1 */ [BPF_JEQ_K, 1, 0, known.audit],
        /* 2 */ [BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS],
        /* 3 */ [BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_NR],
        /* 4 */ [BPF_JGE_K, 0, 1, X32_SYSCALL_BIT],
        /* 5 */ [BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS],
        /* 6 */ [BPF_JEQ_K, 5, 0, NR_IO_URING_SETUP], // -> 12
        /* 7 */ [BPF_JEQ_K, 1, 0, known.socket], // -> 9
        /* 8 */ [BPF_JEQ_K, 0, 2, known.socketpair], // else -> 11
        /* 9 */ [BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_ARG0],
        /* 10 */ [BPF_JEQ_K, 1, 0, AF_UNIX], // -> 12
        /* 11 */ [BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW],
        /* 12 */ [BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO_EACCES],
    ];
    const buffer = Buffer.alloc(program.length * 8);
    program.forEach(([code, jt, jf, k], index) => {
        buffer.writeUInt16LE(code, index * 8);
        buffer.writeUInt8(jt, index * 8 + 2);
        buffer.writeUInt8(jf, index * 8 + 3);
        buffer.writeUInt32LE(k >>> 0, index * 8 + 4);
    });
    return buffer;
}

/** Write this architecture's filter into a fresh parent-owned folder outside any work folder (0755 dir, 0644 file). */
function writeSeccompFilterFile(): { dir: string; file: string } | { problem: string } {
    const filter = buildScriptSeccompFilter();
    if (!filter) return { problem: `no seccomp filter exists for the ${process.arch} architecture` };
    let dir: string | null = null;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-sandbox-"));
        fs.chmodSync(dir, 0o755);
        const file = path.join(dir, "filter.bpf");
        fs.writeFileSync(file, filter, { mode: 0o644, flag: "wx" });
        fs.chmodSync(file, 0o644);
        if (!fs.readFileSync(file).equals(filter)) throw new Error("the written filter differs");
        return { dir, file };
    } catch (error) {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
        return { problem: `the seccomp filter could not be written (${error instanceof Error ? error.message : String(error)})` };
    }
}

/**
 * The command and arguments that run `nodeArgs` on the boundary's node in a new user and network namespace under Landlock
 * and the seccomp filter. No filter (or not an absolute path): throws ScriptSandboxUnavailableError.
 */
export function boundedSpawn(unshare: string, boundary: ScriptFsBoundary, nodeArgs: readonly string[]): { command: string; args: string[] } {
    if (typeof boundary.seccompFilter !== "string" || !path.isAbsolute(boundary.seccompFilter)) {
        throw new ScriptSandboxUnavailableError("the script's seccomp filter is missing, so its socket boundary cannot be applied");
    }
    return {
        command: unshare,
        args: ["--net", "--map-root-user", boundary.setpriv, "--no-new-privs", "--landlock-access", "fs",
            ...boundary.rules.flatMap(rule => ["--landlock-rule", rule]), "--seccomp-filter", boundary.seccompFilter, boundary.node, ...nodeArgs],
    };
}

// ─── Sensitive targets ───

const DEFAULT_FEDERATED_TOKEN_FILE = "/var/run/secrets/azure/tokens/azure-identity-token";
const SECRET_ROOTS = ["/var/run/secrets", "/run/secrets"] as const;
const SECRET_FILES_MAX = 5;
const SECRET_WALK_DEPTH = 4;
const SENSITIVE_TARGETS_MAX = 64;
const CSI_MOUNT = /secrets-store|csi/i;

/**
 * The sensitive host paths that exist here (paths only; nothing is read): the federated token file (the worker's
 * AZURE_FEDERATED_TOKEN_FILE path, and the default one), /var/run/secrets and /run/secrets and up to 5 files beneath them,
 * /mnt/secrets-store and every CSI / secrets-store mount, and /proc/<this worker>/environ|root and /proc/1/environ|root.
 */
export function collectSensitiveTargets(workerEnv: Record<string, string | undefined> = process.env): ScriptSensitiveTarget[] {
    const targets = new Map<string, ScriptSensitiveTarget>();
    const add = (target: string, hint?: "file" | "dir"): void => {
        if (targets.size >= SENSITIVE_TARGETS_MAX || !path.isAbsolute(target) || targets.has(target)) return;
        try { fs.lstatSync(target); } catch { return; }
        let kind: "file" | "dir" = hint ?? "file";
        if (!hint) { try { kind = fs.statSync(target).isDirectory() ? "dir" : "file"; } catch { /* unreadable: read it as a file */ } }
        targets.set(target, { path: target, kind });
    };
    const federated = workerEnv.AZURE_FEDERATED_TOKEN_FILE;
    if (typeof federated === "string" && federated.trim() !== "") add(path.resolve(federated));
    add(DEFAULT_FEDERATED_TOKEN_FILE);
    let files = 0;
    const walk = (dir: string, depth: number): void => {
        if (depth > SECRET_WALK_DEPTH || files >= SECRET_FILES_MAX) return;
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (files >= SECRET_FILES_MAX) return;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full, depth + 1); continue; }
            let isFile = entry.isFile();
            if (entry.isSymbolicLink()) { try { isFile = fs.statSync(full).isFile(); } catch { isFile = false; } }
            if (isFile && !targets.has(full)) { add(full, "file"); files += 1; }
        }
    };
    for (const root of SECRET_ROOTS) {
        add(root, "dir");
        walk(root, 1);
    }
    add("/mnt/secrets-store", "dir");
    try {
        for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
            const fields = line.split(" ");
            const dash = fields.indexOf("-");
            if (dash < 6) continue;
            const mountPoint = fields[4].replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(parseInt(octal, 8)));
            const fstype = fields[dash + 1] ?? "";
            const source = fields[dash + 2] ?? "";
            if (CSI_MOUNT.test(fstype) || CSI_MOUNT.test(source) || /secrets-store|kubernetes\.io~csi/i.test(mountPoint)) add(mountPoint, "dir");
        }
    } catch { /* no mountinfo: nothing to add */ }
    for (const pid of [process.pid, 1]) {
        add(`/proc/${pid}/environ`, "file");
        add(`/proc/${pid}/root`, "dir");
    }
    return [...targets.values()];
}

// ─── Preflight ───

/**
 * Run (without Node's permission model) under the boundary, with the script's environment: every read outside the work
 * folder must be denied by the kernel, a file in the work folder must be writable, readable and removable, every sensitive
 * target must be denied, connecting to the pathname and abstract Unix sockets (and creating one) must be denied, and no
 * credential-shaped variable name may be in its environment. Prints one JSON report (error codes and names, never contents).
 */
const PREFLIGHT_CODE = `
const fs = require("fs");
const net = require("net");
const path = require("path");
const spec = JSON.parse(process.argv[1]);
const workDir = spec.workDir;
const out = {};
const codeOf = error => String((error && error.code) || error);
const attempt = (name, fn) => { try { fn(); out[name] = "visible"; } catch (error) { out[name] = codeOf(error); } };
attempt("root", () => fs.readdirSync("/"));
attempt("file", () => fs.readFileSync(spec.referenceFile));
attempt("parent", () => fs.readdirSync(path.dirname(workDir)));
attempt("environ", () => fs.readFileSync("/proc/self/environ"));
const probe = path.join(workDir, ${JSON.stringify(SCRIPT_PREFLIGHT_FILE)});
try {
    fs.writeFileSync(probe, "pilotswarm", { flag: "wx", mode: 0o600 });
    out.write = fs.readFileSync(probe, "utf8") === "pilotswarm" ? "ok" : "mismatch";
} catch (error) { out.write = codeOf(error); }
try { fs.unlinkSync(probe); } catch (error) { out.write = "cleanup " + codeOf(error); }
out.targets = {};
for (const target of spec.targets) {
    try {
        if (target.kind === "dir") fs.readdirSync(target.path);
        else {
            const fd = fs.openSync(target.path, "r");
            try { fs.readSync(fd, Buffer.alloc(1), 0, 1, null); } finally { fs.closeSync(fd); }
        }
        out.targets[target.path] = "visible";
    } catch (error) { out.targets[target.path] = codeOf(error); }
}
out.envLeak = Object.keys(process.env).filter(key => ${SCRIPT_ENV_LEAK_PATTERN.toString()}.test(key));
const connectTo = where => new Promise(resolve => {
    let socket;
    try { socket = net.connect({ path: where }); } catch (error) { resolve(codeOf(error)); return; }
    const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 3000);
    socket.on("connect", () => { clearTimeout(timer); socket.destroy(); resolve("connected"); });
    socket.on("error", error => { clearTimeout(timer); resolve(codeOf(error)); });
});
const create = () => new Promise(resolve => {
    try {
        const server = net.createServer();
        server.on("error", error => resolve(codeOf(error)));
        server.listen("\\0" + spec.abstractSocket + "-create", () => { server.close(); resolve("created"); });
    } catch (error) { resolve(codeOf(error)); }
});
(async () => {
    out.sockets = { pathname: await connectTo(spec.socketPath), abstract: await connectTo("\\0" + spec.abstractSocket), create: await create() };
    process.stdout.write(JSON.stringify(out));
})();
`;

/** The command, arguments and environment of the preflight child (the same unshare + setpriv + seccomp command as the script). */
export function preflightCommand(input: ScriptFsPreflightInput): { command: string; args: string[]; env: Record<string, string> } {
    const spec = JSON.stringify({ workDir: input.workDir, referenceFile: input.referenceFile, targets: input.sensitiveTargets,
        socketPath: input.socketPath, abstractSocket: input.abstractSocket });
    const { command, args } = boundedSpawn(input.unshare, input, ["-e", PREFLIGHT_CODE, spec]);
    return { command, args, env: { ...input.env } };
}

const KERNEL_DENIAL = new Set(["EACCES", "EPERM"]);

function answerText(value: unknown): string {
    return JSON.stringify(String(value ?? "no answer")).slice(0, 60);
}

/**
 * Why a preflight report does not confirm the boundary, or null. Every one of `expectedTargets` (and any other target the
 * report names) must be denied by the kernel (EACCES/EPERM: ENOENT, a Node denial or no answer fail), as must listing /,
 * reading a system file, listing the work folder's parent, connecting to the pathname and abstract sockets and creating
 * a socket; the environment file must not be readable, the work folder must be writable and envLeak must be empty.
 */
export function fsBoundaryPreflightProblem(report: unknown, expectedTargets: ReadonlyArray<string | ScriptSensitiveTarget> = []): string | null {
    if (report === null || typeof report !== "object" || Array.isArray(report)) return "the preflight gave no report";
    const r = report as Record<string, unknown>;
    const checks: Array<[string, string]> = [["root", "listing /"], ["file", "reading a system file"], ["parent", "listing the work folder's parent"]];
    for (const [key, what] of checks) {
        if (typeof r[key] !== "string" || !KERNEL_DENIAL.has(r[key] as string)) {
            return `${what} was not denied by the kernel (${answerText(r[key])})`;
        }
    }
    if (r.environ === "visible" || typeof r.environ !== "string") return "the process environment file was readable";
    if (r.write !== "ok") return `the work folder was not writable (${answerText(r.write)})`;
    const targets = r.targets;
    if (targets === null || typeof targets !== "object" || Array.isArray(targets)) return "the preflight did not report its sensitive-target checks";
    const answers = targets as Record<string, unknown>;
    const expected = expectedTargets.map(target => typeof target === "string" ? target : target.path);
    for (const target of [...expected, ...Object.keys(answers)]) {
        const answer = Object.hasOwn(answers, target) ? answers[target] : undefined;
        if (typeof answer !== "string" || !KERNEL_DENIAL.has(answer)) {
            return `the sensitive target ${JSON.stringify(target).slice(0, 200)} was not denied by the kernel (${answerText(answer)})`;
        }
    }
    const sockets = r.sockets;
    if (sockets === null || typeof sockets !== "object" || Array.isArray(sockets)) return "the preflight did not report its Unix socket checks";
    const socketChecks: Array<[string, string]> = [["pathname", "connecting to a pathname Unix socket outside the work folder"],
        ["abstract", "connecting to an abstract Unix socket"], ["create", "creating a Unix socket"]];
    for (const [key, what] of socketChecks) {
        const answer = (sockets as Record<string, unknown>)[key];
        if (typeof answer !== "string" || !KERNEL_DENIAL.has(answer)) return `${what} was not denied by the kernel (${answerText(answer)})`;
    }
    if (!Array.isArray(r.envLeak)) return "the preflight did not report its environment check";
    if (r.envLeak.length) {
        const names = r.envLeak.map(name => String(name).replace(/[^A-Za-z0-9_]/g, "?").slice(0, 64)).slice(0, 10);
        return `credential-shaped environment variable names reached the sandbox (${names.join(", ")})`;
    }
    return null;
}

function findSetpriv(): string | null {
    const candidates = testOptions.setpriv !== undefined ? [testOptions.setpriv] : SETPRIV_CANDIDATES;
    for (const candidate of candidates) {
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch { /* next */ }
    }
    return null;
}

type PreflightRun = { report: unknown } | { failed: string; setprivRefused: boolean };

function runPreflightChild(input: ScriptFsPreflightInput): Promise<PreflightRun> {
    let prepared: ReturnType<typeof preflightCommand>;
    try { prepared = preflightCommand(input); }
    catch (error) { return Promise.resolve({ failed: error instanceof Error ? error.message : String(error), setprivRefused: false }); }
    const { command, args, env } = prepared;
    return new Promise<PreflightRun>(resolve => {
        let settled = false;
        const done = (result: PreflightRun) => { if (!settled) { settled = true; resolve(result); } };
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(command, args, { env, cwd: "/", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: PREFLIGHT_TIMEOUT_MS, killSignal: "SIGKILL" });
        } catch (error) {
            done({ failed: `the preflight did not start (${error instanceof Error ? error.message : String(error)})`, setprivRefused: false });
            return;
        }
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (chunk: Buffer) => { if (stdout.length < PREFLIGHT_OUTPUT_BYTES) stdout += chunk.toString("utf8"); });
        child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < PREFLIGHT_OUTPUT_BYTES) stderr += chunk.toString("utf8"); });
        child.on("error", error => done({ failed: `the preflight did not start (${error.message})`, setprivRefused: false }));
        child.on("close", (code, signal) => {
            if (code === 0) {
                try { done({ report: JSON.parse(stdout) }); } catch { done({ failed: "the preflight's report was not JSON", setprivRefused: false }); }
                return;
            }
            const said = stderr.trim().split("\n").slice(0, 2).join(" ").slice(0, 300);
            const fromSetpriv = /^setpriv:/m.test(stderr);
            done({
                failed: `the preflight failed (${signal ? `signal ${signal}` : `exit ${String(code)}`}${said ? `: ${said}` : ""})`,
                setprivRefused: fromSetpriv && (/landlock/i.test(stderr) || (/EINVAL|Invalid argument/.test(stderr) && !/seccomp/i.test(stderr))),
            });
        });
    });
}

/** The preflight's two listening Unix sockets (a pathname one in a private folder, and an abstract one). */
async function openPreflightSockets(): Promise<{ socketPath: string; abstractSocket: string; accepted: () => boolean; close: () => void }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-probe-"));
    fs.chmodSync(dir, 0o700);
    const socketPath = path.join(dir, "probe.sock");
    const abstractSocket = `pilotswarm-preflight-${randomBytes(12).toString("hex")}`;
    let connections = 0;
    const servers: net.Server[] = [];
    const close = () => {
        for (const server of servers) server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    };
    try {
        if (Buffer.byteLength(socketPath) > 100) throw new Error(`the preflight's socket path is too long (${Buffer.byteLength(socketPath)} bytes)`);
        for (const where of [socketPath, `\0${abstractSocket}`]) {
            const server = net.createServer(socket => { connections += 1; socket.destroy(); });
            servers.push(server);
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(where, () => { server.off("error", reject); resolve(); });
            });
            server.on("error", () => { /* judged by the report */ });
        }
    } catch (error) {
        close();
        throw error;
    }
    return { socketPath, abstractSocket, accepted: () => connections > 0, close };
}

/**
 * Per run (never cached): confirm that a scrubbed script in `workDir` runs under a kernel-enforced file and socket boundary,
 * and return that boundary (with a cleanup for its seccomp filter's folder). A preflight node under the same unshare +
 * setpriv Landlock rules + seccomp filter, with the script's scrubbed environment (`options.env`; built here when absent)
 * and without Node's permission model, must pass fsBoundaryPreflightProblem against this host's sensitive targets. Landlock
 * is pinned to MIN_LANDLOCK_ABI: when setpriv refuses the rules there is no retry; the run is refused. No setpriv, no
 * Landlock, no seccomp filter for this architecture, not Linux, or anything visible: not ok (the run is refused).
 */
export async function confirmScriptFsBoundary(unshare: string, workDir: string, execPath: string = process.execPath,
    options: { env?: Record<string, string> } = {}): Promise<ScriptFsBoundaryResult> {
    if (process.platform !== "linux") return { ok: false, reason: `Landlock is not available on ${process.platform}` };
    const setpriv = findSetpriv();
    if (!setpriv) return { ok: false, reason: `setpriv (util-linux) is not installed (looked for ${(testOptions.setpriv !== undefined ? [testOptions.setpriv] : SETPRIV_CANDIDATES).join(", ")})` };
    let node: string;
    try { node = fs.realpathSync(execPath); } catch { return { ok: false, reason: "this worker's node cannot be resolved" }; }
    const referenceFile = PREFLIGHT_REFERENCE_FILES.find(file => fs.existsSync(file));
    if (!referenceFile) return { ok: false, reason: `no reference file (${PREFLIGHT_REFERENCE_FILES.join(" or ")}) to confirm the boundary with` };
    const planned = scriptLandlockRules(workDir, node);
    if ("problem" in planned) return { ok: false, reason: planned.problem };
    const env = options.env ? { ...options.env } : buildScrubbedScriptEnv({ workDir, endpoint: "fd:4", token: randomBytes(32).toString("hex"),
        sessionId: "preflight", nodeId: "preflight" });
    const envProblem = scrubbedEnvProblem(env);
    if (envProblem) return { ok: false, reason: `the preflight's environment was refused: ${envProblem}` };
    const filter = writeSeccompFilterFile();
    if ("problem" in filter) return { ok: false, reason: filter.problem };
    const cleanup = () => fs.rmSync(filter.dir, { recursive: true, force: true });
    const refuse = (reason: string): ScriptFsBoundaryResult => { cleanup(); return { ok: false, reason }; };
    try {
        const boundary: ScriptFsBoundary = { setpriv, node, rules: planned.rules, seccompFilter: filter.file };
        const sensitiveTargets = collectSensitiveTargets();
        let sockets: Awaited<ReturnType<typeof openPreflightSockets>>;
        try { sockets = await openPreflightSockets(); }
        catch (error) { return refuse(`the preflight's sockets could not be opened (${error instanceof Error ? error.message : String(error)})`); }
        let ran: PreflightRun;
        let accepted: boolean;
        try {
            const input: ScriptFsPreflightInput = { ...boundary, unshare, workDir, referenceFile, env, sensitiveTargets,
                socketPath: sockets.socketPath, abstractSocket: sockets.abstractSocket };
            if (testOptions.preflight) {
                try { ran = { report: await testOptions.preflight(input) }; }
                catch (error) {
                    ran = { failed: `the preflight failed (${error instanceof Error ? error.message : String(error)})`,
                        setprivRefused: (error as { setprivRefused?: unknown } | null)?.setprivRefused === true };
                }
            } else {
                ran = await runPreflightChild(input);
            }
        } finally {
            accepted = sockets.accepted();
            sockets.close();
        }
        if ("report" in ran) {
            const problem = fsBoundaryPreflightProblem(ran.report, sensitiveTargets)
                ?? (accepted ? "a Unix socket outside the work folder accepted a connection from the sandbox" : null);
            if (problem) return refuse(`the file-boundary preflight did not confirm it: ${problem}`);
            if (fs.existsSync(path.join(workDir, SCRIPT_PREFLIGHT_FILE))) return refuse("the file-boundary preflight left its file behind");
            return { ok: true, boundary, cleanup };
        }
        if (ran.setprivRefused) {
            return refuse(`setpriv refused the Landlock rules (Landlock ABI below the pinned minimum ${MIN_LANDLOCK_ABI}): ${ran.failed}`);
        }
        return refuse(ran.failed);
    } catch (error) {
        return refuse(`the file-boundary preflight could not run (${error instanceof Error ? error.message : String(error)})`);
    }
}
