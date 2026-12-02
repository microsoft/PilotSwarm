/**
 * WO-DEV-7 (owner correction): scripts and tools still run in identity session trees, but never with the cluster managed
 * identity or any worker credential. A script whose Workflow session is in an identity tree (getSessionIdentity mode
 * "user") runs credential-scrubbed: an environment built only from a short allowlist (then checked against a credential
 * denylist), file access only to its fresh work folder, and a private network namespace (`unshare --net`) with no route
 * to the instance-metadata token endpoint or anything else; it reaches PilotSwarm through a Unix socket in its folder.
 * When it needs auth it must run as the user, and no user-token broker exists yet, so a credential request fails closed
 * (IDENTITY_USER_AUTH_UNAVAILABLE); it never falls back to the worker's identity.
 *
 * Security item 3 (most restrictive wins): only an explicit, successful "managed" answer selects normal execution; a
 * missing, failed or ambiguous identity lookup refuses the run (IDENTITY_LOOKUP_FAILED). And the Node permission model is
 * not an OS boundary, so a scrubbed script also runs under a kernel-enforced Landlock file boundary (util-linux setpriv,
 * inside the unshare'd namespace), confirmed by a per-run preflight before the script starts; no confirmation, no run.
 *
 * This module holds the pure checks, the once-per-process network-namespace probe and the per-run file-boundary
 * preflight (exported for tests).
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
/**
 * Sub-code (after the IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE prefix) of a run refused because the workflow session's identity
 * lookup was missing, failed, found nothing or answered something unknown. Only an explicit "managed" runs normally.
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
    | { kind: "managed" }
    | { kind: "user" }
    | { kind: "refused"; message: string };

/**
 * How a script of `workflowSessionId` runs. Most restrictive wins: only an explicit, successful { mode: "managed" } answer
 * runs as always; "user" (an identity tree) runs scrubbed; anything else (no lookup, a lookup that throws, null/undefined
 * (no such session), a non-object or an unknown mode) refuses this run only (IDENTITY_LOOKUP_FAILED), never the worker's
 * authority. The real catalog (cms getSessionIdentity) answers { mode: "managed" } for every live session that is not in
 * an identity tree, flag on or off; it answers null only for a missing or deleted session.
 */
export async function classifyScriptIdentity(catalog: ScriptIdentityCatalog | null | undefined, workflowSessionId: string): Promise<ScriptIdentityClass> {
    const refused = (why: string): ScriptIdentityClass => ({ kind: "refused", message: `${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}: `
        + `${IDENTITY_LOOKUP_FAILED}: the identity of session ${workflowSessionId} could not be established (${why}), so this script `
        + "run was refused; it never runs with the worker's credentials." });
    let lookup: ScriptIdentityCatalog["getSessionIdentity"];
    try { lookup = catalog?.getSessionIdentity; } catch { return refused("the catalog could not be read"); }
    if (typeof lookup !== "function") return refused("this server cannot look up session identities");
    let identity: unknown;
    try { identity = await lookup.call(catalog, workflowSessionId); } catch { return refused("the identity lookup failed"); }
    if (identity === null || identity === undefined) return refused("the identity lookup returned no identity for the session");
    if (typeof identity !== "object") return refused("the identity lookup returned an unknown value");
    let mode: unknown;
    try { mode = (identity as { mode?: unknown }).mode; } catch { return refused("the identity lookup returned an unreadable value"); }
    if (mode === "managed") return { kind: "managed" };
    if (mode === "user") return { kind: "user" };
    return refused(`unknown identity mode ${JSON.stringify(String(mode)).slice(0, 40)}`);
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
export function scrubbedPermissionProblem(nodeArgs: readonly string[], workDir: string, allowedEntries: readonly string[],
    options: { requirePermission?: boolean } = {}): string | null {
    // requirePermission: false only when a test turned the permission model off (__setScriptSandboxForTests), so a test can
    // prove the kernel (Landlock) boundary alone; the Landlock boundary is required either way.
    if (options.requirePermission !== false && !nodeArgs.includes("--permission")) return "the permission model is not on";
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
    /** Replaces the preflight child: its answer is judged exactly as the real child's report is. */
    preflight?: (input: ScriptFsPreflightInput) => Promise<unknown>;
    /** false: run the script WITHOUT Node's --permission, so a test proves the kernel boundary alone. */
    nodePermission?: boolean;
}

let testOptions: ScriptSandboxTestOptions = {};

/** Tests only: set (or, with null, clear) the sandbox's test knobs. The cached namespace probe result is dropped. */
export function __setScriptSandboxForTests(options: ScriptSandboxTestOptions | null): void {
    testOptions = options ? { ...options } : {};
    probeSuccess = null;
}

/** Whether a scrubbed script runs with Node's permission model (always, unless a test turned it off). */
export function scriptNodePermissionRequired(): boolean {
    return testOptions.nodePermission !== false;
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

// ─── File boundary (Landlock) ───

/** Where setpriv (util-linux) is looked for (never through the environment's PATH). */
export const SETPRIV_CANDIDATES = ["/usr/bin/setpriv", "/bin/setpriv"] as const;
export const SCRIPT_FS_BOUNDARY_UNAVAILABLE_MESSAGE = `${IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE}: cannot confirm a kernel-enforced file `
    + "boundary for the script (Landlock file isolation via setpriv unavailable)";
const PREFLIGHT_TIMEOUT_MS = 10_000;
const PREFLIGHT_OUTPUT_BYTES = 8 * 1024;
/** The file the preflight writes, reads and removes in the work folder. */
export const SCRIPT_PREFLIGHT_FILE = ".pilotswarm-preflight";
/** System files the preflight must be denied (the first that exists is used). */
const PREFLIGHT_REFERENCE_FILES = ["/etc/passwd", "/etc/hostname"] as const;

const SYSTEM_EXEC = "execute,read-file,read-dir";
const WORK_DIR_ACCESS = ["read-file", "read-dir", "write-file", "make-reg", "make-dir", "make-sock", "remove-file", "remove-dir"] as const;
/** Needs Landlock ABI >= 3 (and a setpriv that knows it); dropped when setpriv refuses it. */
const WORK_DIR_TRUNCATE = "truncate";

/** The Landlock boundary a scrubbed script runs under: setpriv, the node it runs (a real path) and the rules. */
export interface ScriptFsBoundary {
    setpriv: string;
    node: string;
    rules: string[];
}

export interface ScriptFsPreflightInput extends ScriptFsBoundary {
    unshare: string;
    workDir: string;
    referenceFile: string;
}

export type ScriptFsBoundaryResult = { ok: true; boundary: ScriptFsBoundary } | { ok: false; reason: string };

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
 * /dev/null read+write, /dev/urandom read, and full access beneath the work folder only. A path with ':' or ',' is refused.
 */
export function scriptLandlockRules(workDir: string, node: string, options: { truncate?: boolean } = {}): { rules: string[] } | { problem: string } {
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
    const workAccess = options.truncate === false ? [...WORK_DIR_ACCESS] : [...WORK_DIR_ACCESS, WORK_DIR_TRUNCATE];
    const problem = add(workAccess.join(","), workDir);
    if (problem) return { problem };
    return { rules };
}

/** The command and arguments that run `nodeArgs` on the boundary's node in a new user and network namespace under Landlock. */
export function boundedSpawn(unshare: string, boundary: ScriptFsBoundary, nodeArgs: readonly string[]): { command: string; args: string[] } {
    return {
        command: unshare,
        args: ["--net", "--map-root-user", boundary.setpriv, "--no-new-privs", "--landlock-access", "fs",
            ...boundary.rules.flatMap(rule => ["--landlock-rule", rule]), boundary.node, ...nodeArgs],
    };
}

/**
 * Run (without Node's permission model) under the boundary: every read outside the work folder must be denied by the kernel,
 * and a file in the work folder must be writable, readable and removable. Prints one JSON report.
 */
const PREFLIGHT_CODE = `
const fs = require("fs");
const path = require("path");
const [workDir, referenceFile] = process.argv.slice(1);
const out = {};
const attempt = (name, fn) => { try { fn(); out[name] = "visible"; } catch (error) { out[name] = String((error && error.code) || error); } };
attempt("root", () => fs.readdirSync("/"));
attempt("file", () => fs.readFileSync(referenceFile));
attempt("parent", () => fs.readdirSync(path.dirname(workDir)));
attempt("environ", () => fs.readFileSync("/proc/self/environ"));
const probe = path.join(workDir, ${JSON.stringify(SCRIPT_PREFLIGHT_FILE)});
try {
    fs.writeFileSync(probe, "pilotswarm", { flag: "wx", mode: 0o600 });
    out.write = fs.readFileSync(probe, "utf8") === "pilotswarm" ? "ok" : "mismatch";
} catch (error) { out.write = String((error && error.code) || error); }
try { fs.unlinkSync(probe); } catch (error) { out.write = "cleanup " + String((error && error.code) || error); }
process.stdout.write(JSON.stringify(out));
`;

const KERNEL_DENIAL = new Set(["EACCES", "EPERM"]);

/** Why a preflight report does not confirm the boundary, or null. */
export function fsBoundaryPreflightProblem(report: unknown): string | null {
    if (report === null || typeof report !== "object" || Array.isArray(report)) return "the preflight gave no report";
    const r = report as Record<string, unknown>;
    const checks: Array<[string, string]> = [["root", "listing /"], ["file", "reading a system file"], ["parent", "listing the work folder's parent"]];
    for (const [key, what] of checks) {
        if (typeof r[key] !== "string" || !KERNEL_DENIAL.has(r[key] as string)) {
            return `${what} was not denied by the kernel (${JSON.stringify(String(r[key] ?? "no answer")).slice(0, 60)})`;
        }
    }
    if (r.environ === "visible" || typeof r.environ !== "string") return "the process environment file was readable";
    if (r.write !== "ok") return `the work folder was not writable (${JSON.stringify(String(r.write ?? "no answer")).slice(0, 60)})`;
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
    const { command, args } = boundedSpawn(input.unshare, input, ["-e", PREFLIGHT_CODE, input.workDir, input.referenceFile]);
    return new Promise<PreflightRun>(resolve => {
        let settled = false;
        const done = (result: PreflightRun) => { if (!settled) { settled = true; resolve(result); } };
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(command, args, { env: {}, cwd: "/", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: PREFLIGHT_TIMEOUT_MS, killSignal: "SIGKILL" });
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
            done({
                failed: `the preflight failed (${signal ? `signal ${signal}` : `exit ${String(code)}`}${said ? `: ${said}` : ""})`,
                setprivRefused: /^setpriv:/m.test(stderr) && /landlock/i.test(stderr),
            });
        });
    });
}

/**
 * Per run (never cached): confirm that a scrubbed script in `workDir` runs under a kernel-enforced file boundary, and
 * return that boundary. A preflight node under the same unshare + setpriv Landlock rules (without Node's permission model)
 * must be denied (EACCES/EPERM) listing /, reading a system file and listing the work folder's parent, and must write and
 * read a file in the work folder. No setpriv, no Landlock, not Linux, or anything visible: not ok (the run is refused).
 * When setpriv refuses the truncate access (Landlock ABI < 3), the rules are tried once more without it.
 */
export async function confirmScriptFsBoundary(unshare: string, workDir: string, execPath: string = process.execPath): Promise<ScriptFsBoundaryResult> {
    if (process.platform !== "linux") return { ok: false, reason: `Landlock is not available on ${process.platform}` };
    const setpriv = findSetpriv();
    if (!setpriv) return { ok: false, reason: `setpriv (util-linux) is not installed (looked for ${(testOptions.setpriv !== undefined ? [testOptions.setpriv] : SETPRIV_CANDIDATES).join(", ")})` };
    let node: string;
    try { node = fs.realpathSync(execPath); } catch { return { ok: false, reason: "this worker's node cannot be resolved" }; }
    const referenceFile = PREFLIGHT_REFERENCE_FILES.find(file => fs.existsSync(file));
    if (!referenceFile) return { ok: false, reason: `no reference file (${PREFLIGHT_REFERENCE_FILES.join(" or ")}) to confirm the boundary with` };
    let lastFailure = "the preflight did not run";
    for (const truncate of [true, false]) {
        const planned = scriptLandlockRules(workDir, node, { truncate });
        if ("problem" in planned) return { ok: false, reason: planned.problem };
        const input: ScriptFsPreflightInput = { setpriv, node, rules: planned.rules, unshare, workDir, referenceFile };
        let ran: PreflightRun;
        if (testOptions.preflight) {
            try { ran = { report: await testOptions.preflight(input) }; }
            catch (error) { ran = { failed: `the preflight failed (${error instanceof Error ? error.message : String(error)})`, setprivRefused: false }; }
        } else {
            ran = await runPreflightChild(input);
        }
        if ("report" in ran) {
            const problem = fsBoundaryPreflightProblem(ran.report);
            if (problem) return { ok: false, reason: `the file-boundary preflight did not confirm it: ${problem}` };
            if (fs.existsSync(path.join(workDir, SCRIPT_PREFLIGHT_FILE))) return { ok: false, reason: "the file-boundary preflight left its file behind" };
            return { ok: true, boundary: { setpriv, node, rules: planned.rules } };
        }
        lastFailure = ran.failed;
        if (!ran.setprivRefused) break;
    }
    return { ok: false, reason: lastFailure };
}
