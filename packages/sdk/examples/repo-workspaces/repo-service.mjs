/**
 * Reference repo service for session workspaces
 * (docs/proposals/session-workspaces.md, sections 5.1 to 5.4).
 *
 * It runs on the repo pod, next to the NFS server, and is the only thing
 * that runs git on a mirror. It owns one root:
 *
 *   <root>/.pilotswarm-export            the marker the provider checks
 *   <root>/repos/<repo>.git              mirrors; sessions only read them
 *   <root>/sessions/<rootSessionId>/<repo>   session clones (clone --shared)
 *
 * Leases live here, in the service's own state file, never on the export.
 *
 *   POST   /v1/clones        { rootSessionId, repo, sessionId? }   make a session clone
 *   GET    /v1/clones?rootSessionId=                     list clones, and the removed ones
 *   DELETE /v1/clones        { rootSessionId, repo }     remove one (refused while a lease entry is live)
 *   POST   /v1/clones/restore { rootSessionId, repo, sessionId }  make again a clone that
 *                                                        idle cleanup removed (the provider calls it)
 *   POST   /v1/leases        { checkout, sessionId, rootSessionId, workerNodeId, turnIndex }
 *   DELETE /v1/leases        { checkout, sessionId, workerNodeId, turnIndex }   only the holder's own entry
 *                            for a named sandbox checkout (sandboxes/<id>/<repo>) POST needs the service
 *                            credential and takes { epoch, replaces }: it accepts an attach only above the
 *                            session's highest accepted epoch (a refusal names that epoch), refuses a turn
 *                            older than the session's newest, replaces a live lease of the same turn only
 *                            when `replaces` names its leaseId, and answers a new leaseId; DELETE refuses it
 *   DELETE /v1/sandboxes/leases   { checkout, sessionId, workerNodeId, leaseId }  ends that one named lease;
 *                                 { checkout, sessionId, terminal: true } ends an ended session's (hostToken)
 *   POST   /v1/mirrors/fetch { repo }                    fetch the mirror from its remote        (admin token)
 *   POST   /v1/maintenance   { repo, operation }         a named maintenance operation           (admin token)
 *   POST   /v1/token         { protocol, host, path }    a token for a served repo's remote only
 *   GET/POST /git/<repo>.git/...                         a repo's sandbox remote (git smart HTTP,
 *                                                        token in HTTP Basic auth); only for repos
 *                                                        with `sandbox: true`
 *
 * Worker pods, and so agent shells, can reach this port (section 5.2). The
 * two admin endpoints therefore need the admin token, which workers never
 * get; without one configured they are off.
 *
 * Idle cleanup (section 5.3): a clone no session has used for `idleCloneMs`
 * (7 days by default) is removed. "Used" means a lease taken or released.
 * Each removal is logged and kept as a removal record: when, why, the last
 * branch and commit, and whether work was left unpushed. When a session of
 * the tree comes back, the provider asks for the clone again (restore); the
 * new clone is fresh, and every session that used the old one is told once.
 * Pushed branches live in the remote, so they outlast the clone.
 *
 * Run on the pod: node repo-service.mjs (configuration from the environment,
 * see main() at the end). Tests import createRepoService().
 */
import { execFile } from "node:child_process";
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Keep repo-service.mjs 100% free of npm package imports (deploy/Dockerfile.repo-cache
// copies only examples/repo-workspaces/). Parity with SDK exports is enforced by
// test/unit/tools-sandbox-x2-repo-service-standalone.test.mjs.
const OWNER_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const OWNER_SUBJECT_CONTROL_RE = /[\u0000-\u001F\u007F]/;

export function personFolderNameForOwner(owner, isSystem = false) {
    if (isSystem || !owner || owner.provider === "system") return "_system";
    if (owner.provider === "anonymous") return "_anon";
    const email = typeof owner.email === "string" ? owner.email.trim().toLowerCase() : "";
    const raw = email || `${owner.provider}-${owner.subject}`.toLowerCase();
    let name = raw.replace(/[^a-z0-9._-]/g, "_").replace(/_+/g, "_").slice(0, 128);
    if (!name || name.startsWith("_") || name.startsWith(".")) name = `u${name}`;
    return name;
}

export function formatSandboxOwnerId(owner) {
    if (!owner?.provider || !owner?.subject) return "system";
    const provider = typeof owner.provider === "string" ? owner.provider : "";
    const subject = typeof owner.subject === "string" ? owner.subject : "";
    if (!provider || provider !== provider.trim() || !OWNER_PROVIDER_RE.test(provider) || provider.includes(":")) {
        throw new Error("Owner provider is invalid or contains ':'.");
    }
    if (!subject || subject !== subject.trim() || subject.length > 256 || OWNER_SUBJECT_CONTROL_RE.test(subject)) {
        throw new Error("Owner subject is not a valid ToolsSandbox owner subject.");
    }
    return `${provider}:${subject}`;
}
import { createSandboxRemotes } from "./sandbox-remote.mjs";

export const MARKER_FILE = ".pilotswarm-export";
/**
 * Regular file marker (`root:root 0644`, never a symlink) placed on any
 * owner-bound plain root's actual export next to `.pilotswarm-export`. Every
 * layer checks this marker with `lstat` before attach, describe, mint, or
 * resolve: marker without a `PS_PLAIN_ROOT_OWNERS` map (or map without marker)
 * refuses all access on that root fail-closed with a loud error log.
 */
export const OWNER_BOUND_MARKER_FILE = ".pilotswarm-owner-bound";

const PLAIN_ROOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Minimal zero-dependency JSON duplicate-key scanner so duplicate object
 * keys in `PS_PLAIN_ROOT_OWNERS` (at top level or inside any root map) throw
 * instead of silently taking the last value.
 */
function assertNoDuplicateJsonKeys(jsonText, label) {
    let i = 0;
    const len = jsonText.length;
    const skipWs = () => {
        while (i < len && (jsonText[i] === " " || jsonText[i] === "\t" || jsonText[i] === "\r" || jsonText[i] === "\n")) i += 1;
    };
    const readString = () => {
        if (jsonText[i] !== "\"") return null;
        const start = i;
        i += 1;
        while (i < len) {
            const ch = jsonText[i];
            if (ch === "\\") { i += 2; continue; }
            if (ch === "\"") {
                i += 1;
                return JSON.parse(jsonText.slice(start, i));
            }
            i += 1;
        }
        return null;
    };
    const scanValue = () => {
        skipWs();
        if (i >= len) return;
        const ch = jsonText[i];
        if (ch === "\"") { readString(); return; }
        if (ch === "{") {
            i += 1;
            const seen = new Set();
            skipWs();
            if (jsonText[i] === "}") { i += 1; return; }
            while (i < len) {
                skipWs();
                const key = readString();
                if (key === null) return;
                if (seen.has(key)) {
                    throw new Error(`${label} contains duplicate JSON key "${key}"`);
                }
                seen.add(key);
                skipWs();
                if (jsonText[i] !== ":") return;
                i += 1;
                scanValue();
                skipWs();
                if (jsonText[i] === ",") { i += 1; continue; }
                if (jsonText[i] === "}") { i += 1; return; }
                return;
            }
            return;
        }
        if (ch === "[") {
            i += 1;
            skipWs();
            if (jsonText[i] === "]") { i += 1; return; }
            while (i < len) {
                scanValue();
                skipWs();
                if (jsonText[i] === ",") { i += 1; continue; }
                if (jsonText[i] === "]") { i += 1; return; }
                return;
            }
            return;
        }
        while (i < len && !",}] \t\r\n".includes(jsonText[i])) i += 1;
    };
    scanValue();
}

export const DEFAULT_MARKER_LSTAT_TIMEOUT_MS = 5_000;
export const DEFAULT_MARKER_CACHE_TTL_MS = 5_000;

/**
 * Classify an `fs.Stats` object from `lstat(<root>/.pilotswarm-owner-bound)`.
 *  - `uid !== expectedUid` -> `"nonconforming"` (ignored with warning on unbound roots, refused on bound roots)
 *  - `uid === expectedUid && !st.isFile()` -> `"invalid"` (FORBIDDEN — symlink/directory/non-regular file)
 *  - `uid === expectedUid && st.isFile() && (st.mode & 0o022) !== 0` -> `"nonconforming"` (group/other-writable)
 *  - `uid === expectedUid && st.isFile() && (st.mode & 0o022) === 0` -> `"conforming"`
 */
export function classifyOwnerBoundMarkerStat(st, expectedUid = 0) {
    if (!st || typeof st.isFile !== "function") {
        return { status: "error", code: "EINVAL", message: "lstat returned invalid stat object" };
    }
    const uid = Number(st.uid);
    const mode = Number(st.mode);
    const dev = Number(st.dev ?? 0);
    const ino = Number(st.ino ?? 0);
    if (uid !== expectedUid) {
        return { status: "nonconforming", reason: `uid ${uid} !== ${expectedUid}`, uid, mode, dev, ino };
    }
    if (!st.isFile()) {
        return { status: "invalid", reason: "not a regular file", uid, mode, dev, ino };
    }
    if ((mode & 0o022) !== 0) {
        return { status: "nonconforming", reason: `writable mode 0${(mode & 0o777).toString(8)}`, uid, mode, dev, ino };
    }
    return { status: "conforming", uid, mode, dev, ino };
}

/**
 * Inspect `<rootDir>/.pilotswarm-owner-bound` asynchronously via `lstat` with a
 * deadline. Never follows symlinks and never blocks the event loop.
 */
export async function inspectOwnerBoundMarkerAsync(
    rootDir,
    { lstat = fs.promises.lstat, timeoutMs = DEFAULT_MARKER_LSTAT_TIMEOUT_MS, expectedUid = 0 } = {},
) {
    const markerPath = path.join(rootDir, OWNER_BOUND_MARKER_FILE);
    const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_MARKER_LSTAT_TIMEOUT_MS;
    let timer = null;
    try {
        const st = await Promise.race([
            Promise.resolve().then(() => lstat(markerPath)),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const err = new Error(`lstat of ${OWNER_BOUND_MARKER_FILE} timed out after ${deadlineMs} ms`);
                    err.code = "ETIMEDOUT";
                    reject(err);
                }, deadlineMs);
                if (typeof timer.unref === "function") timer.unref();
            }),
        ]);
        return classifyOwnerBoundMarkerStat(st, expectedUid);
    } catch (err) {
        if (err?.code === "ENOENT") return { status: "absent" };
        return {
            status: "error",
            code: String(err?.code || "ERROR"),
            message: String(err?.message || err),
        };
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

/**
 * Synchronous marker inspection helper. Prefer `inspectOwnerBoundMarkerAsync`
 * on request paths so NFS hangs cannot stall the event loop.
 */
export function inspectOwnerBoundMarker(rootDir, { expectedUid = 0 } = {}) {
    try {
        const st = fs.lstatSync(path.join(rootDir, OWNER_BOUND_MARKER_FILE));
        return classifyOwnerBoundMarkerStat(st, expectedUid);
    } catch (err) {
        if (err?.code === "ENOENT") return { status: "absent" };
        return {
            status: "error",
            code: String(err?.code || "ERROR"),
            message: String(err?.message || err),
        };
    }
}

/**
 * Validate and normalize an exact-owner folder map (`{ "<provider>:<subject>": "carol/trial1" }`)
 * for an owner-bound plain root. Rejects `system` and `anonymous`
 * owners, malformed owner IDs, empty root paths, leading/trailing slashes,
 * backslashes, NUL, `.`/`..` segments, and equal/nested/overlapping folders.
 */
export function normalizePlainRootOwnerFolders(ownerFolders, rootName = "plain") {
    if (!ownerFolders || typeof ownerFolders !== "object" || Array.isArray(ownerFolders)) {
        throw new Error(`PS_PLAIN_ROOT_OWNERS: owner map for root "${rootName}" must be a plain object`);
    }
    const out = {};
    const assigned = [];
    for (const [rawOwnerId, rawFolder] of Object.entries(ownerFolders)) {
        if (typeof rawOwnerId !== "string" || rawOwnerId.length === 0 || rawOwnerId !== rawOwnerId.trim()) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: invalid owner id "${String(rawOwnerId)}" for root "${rootName}"`);
        }
        const colon = rawOwnerId.indexOf(":");
        if (colon <= 0 || colon === rawOwnerId.length - 1) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: owner id "${rawOwnerId}" for root "${rootName}" must use canonical "<provider>:<subject>" form`);
        }
        const provider = rawOwnerId.slice(0, colon);
        const subject = rawOwnerId.slice(colon + 1);
        if (provider === "system" || provider === "anonymous" || !OWNER_PROVIDER_RE.test(provider) || provider.includes(":")) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: owner provider "${provider}" is not allowed for root "${rootName}"`);
        }
        if (subject !== subject.trim() || subject.length === 0 || subject.length > 256 || OWNER_SUBJECT_CONTROL_RE.test(subject)) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: owner subject in "${rawOwnerId}" is invalid for root "${rootName}"`);
        }
        if (typeof rawFolder !== "string" || rawFolder.length === 0 || rawFolder.includes("\0") || rawFolder.includes("\\")) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: folder for "${rawOwnerId}" in root "${rootName}" must be a non-empty POSIX relative path`);
        }
        if (rawFolder.startsWith("/") || rawFolder.endsWith("/")) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: folder "${rawFolder}" for "${rawOwnerId}" in root "${rootName}" must not start or end with "/"`);
        }
        const parts = rawFolder.split("/");
        if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: folder "${rawFolder}" for "${rawOwnerId}" in root "${rootName}" must be normalized with no empty, ".", or ".." segments`);
        }
        const normalized = parts.join("/");
        for (const prev of assigned) {
            if (
                normalized === prev.folder
                || normalized.startsWith(`${prev.folder}/`)
                || prev.folder.startsWith(`${normalized}/`)
            ) {
                throw new Error(
                    `PS_PLAIN_ROOT_OWNERS: folder "${normalized}" for "${rawOwnerId}" overlaps "${prev.folder}" for "${prev.ownerId}" in root "${rootName}"`,
                );
            }
        }
        assigned.push({ ownerId: rawOwnerId, folder: normalized });
        out[rawOwnerId] = normalized;
    }
    return Object.freeze(out);
}

/**
 * Parse `PS_PLAIN_ROOT_OWNERS` (JSON string or object mapping `<rootName>` -> `{ "<provider>:<subject>": "<exact-folder>" }`).
 * Detects duplicate JSON keys and rejects malformed maps fail-closed.
 * Shared by `index.mjs` (Worker & portal) and `extraRootsFromEnv` / repo-service launchers.
 */
export function parsePlainRootOwners(raw) {
    if (raw === undefined || raw === null) return Object.freeze({});
    let parsed = raw;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return Object.freeze({});
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS must be valid JSON: ${err?.message ?? err}`);
        }
        assertNoDuplicateJsonKeys(trimmed, "PS_PLAIN_ROOT_OWNERS");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("PS_PLAIN_ROOT_OWNERS must be a JSON object mapping root names to owner folder maps");
    }
    const out = {};
    for (const [rootName, ownerMap] of Object.entries(parsed)) {
        if (!PLAIN_ROOT_NAME_RE.test(rootName)) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: invalid root name "${rootName}"`);
        }
        out[rootName] = normalizePlainRootOwnerFolders(ownerMap, rootName);
    }
    return Object.freeze(out);
}

/**
 * Parse `TSBX_REPO_EXTRA_ROOTS` together with `PS_PLAIN_ROOT_OWNERS` into
 * the `extraRoots` object passed to `createRepoService(...)`. Shared by `main()`
 * and by a deployment's own entry file.
 * Refuses malformed entries, duplicate extra root names, an owner map for a
 * root not listed in `TSBX_REPO_EXTRA_ROOTS`, and an owner map on a home root.
 */
export function extraRootsFromEnv(env = process.env) {
    const extraRoots = {};
    const entries = String(env?.TSBX_REPO_EXTRA_ROOTS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    for (const pair of entries) {
        const eq = pair.indexOf("=");
        if (eq <= 0) {
            throw new Error(`TSBX_REPO_EXTRA_ROOTS: bad entry "${pair}" (want name=/absolute/path)`);
        }
        const name = pair.slice(0, eq).trim();
        const dir = pair.slice(eq + 1).trim();
        if (!PLAIN_ROOT_NAME_RE.test(name) || !dir || !dir.startsWith("/")) {
            throw new Error(`TSBX_REPO_EXTRA_ROOTS: bad entry "${pair}" (want name=/absolute/path)`);
        }
        if (Object.prototype.hasOwnProperty.call(extraRoots, name)) {
            throw new Error(`TSBX_REPO_EXTRA_ROOTS: duplicate extra root "${name}"`);
        }
        extraRoots[name] = {
            path: dir,
            kind: name === "home" || name === "shared" ? name : "plain",
        };
    }

    const plainRootOwners = parsePlainRootOwners(env?.PS_PLAIN_ROOT_OWNERS || "");
    for (const [rootName, ownerFolders] of Object.entries(plainRootOwners)) {
        if (!Object.prototype.hasOwnProperty.call(extraRoots, rootName)) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: "${rootName}" is not listed in TSBX_REPO_EXTRA_ROOTS`);
        }
        if (extraRoots[rootName].kind === "home") {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: home root "${rootName}" cannot also set ownerFolders`);
        }
        extraRoots[rootName] = { ...extraRoots[rootName], ownerFolders };
    }
    return extraRoots;
}
/** Storage-specific lingering-delete filename pattern (exact 28-char name; never hides .nfsrc). */
export const DEFAULT_TRANSIENT_ENTRY_PATTERNS = Object.freeze([`.nfs${"?".repeat(24)}`]);
const MAX_REF_TABLE_ENTRIES = 50_000;

const ownerHomeSegment = (owner) => personFolderNameForOwner(owner, false);

/**
 * Validate a root-relative path and walk every component with lstat WITHOUT
 * following symbolic links. Refuses traversal, empty segments, and any symlink.
 */
function walkPathNoSymlinks(rootDir, relativePath, { requireSubpath = false } = {}) {
    if (typeof relativePath !== "string" || relativePath.includes("\0") || relativePath.includes("\\")) {
        throw new ServiceError(400, "BAD_REQUEST", "relativePath contains invalid characters");
    }
    const trimmed = relativePath.replace(/\/+$/, "");
    if (trimmed.startsWith("/")) {
        throw new ServiceError(400, "BAD_REQUEST", "relativePath must be relative to the root");
    }
    const parts = trimmed === "" ? [] : trimmed.split("/");
    if (requireSubpath && parts.length === 0) {
        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "a whole root cannot be resolved as one sandbox folder");
    }
    for (const part of parts) {
        if (!part || part === "." || part === "..") {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `invalid path component "${part}" in relativePath`);
        }
    }
    let current = rootDir;
    let rootStat;
    try { rootStat = fs.lstatSync(current); } catch {
        throw new ServiceError(404, "WORKSPACE_NOT_FOUND", "configured root path does not exist");
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "configured root path must be a real directory");
    }
    for (const part of parts) {
        current = path.join(current, part);
        let st;
        try { st = fs.lstatSync(current); } catch (error) {
            if (error?.code === "ENOENT") {
                throw new ServiceError(404, "WORKSPACE_NOT_FOUND", `folder "${trimmed}" does not exist`);
            }
            throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `cannot stat "${trimmed}": ${error?.message ?? error}`);
        }
        if (st.isSymbolicLink()) {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `symbolic link component "${part}" is refused for sandbox workspace paths`);
        }
        if (!st.isDirectory()) {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `path component "${part}" is not a directory`);
        }
    }
    return trimmed;
}
/** The hold window plus the eviction margin (section 5.3): an entry older than this is dead. */
export const DEFAULT_ENTRY_TTL_MS = 40 * 60 * 1000;
/** A clone no session has used for this long is removed (section 5.3). */
export const DEFAULT_IDLE_CLONE_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a removal record is kept. */
export const DEFAULT_REMOVAL_RECORD_MS = 365 * 24 * 60 * 60 * 1000;
/** How many session ids a clone remembers, to tell them after a restore. */
const MAX_CLONE_USERS = 100;
/** Each git call that inspects a clone before its removal. */
const INSPECT_TIMEOUT_MS = 20_000;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** How often the idle pass runs: a twelfth of the idle time, from 1 to 15 minutes. */
export function idleCheckIntervalMs(idleCloneMs) {
    return Math.min(15 * 60 * 1000, Math.max(60 * 1000, Math.floor(idleCloneMs / 12)));
}

class ServiceError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

/** The checkout folder of a session clone, relative to the root. */
export function checkoutFolder(rootSessionId, repo) {
    return `sessions/${rootSessionId}/${repo}`;
}

/** Parses `sessions/<rootSessionId>/<repo>`; null for anything else. */
export function parseCheckout(folder) {
    const parts = String(folder || "").split("/");
    if (parts.length !== 3 || parts[0] !== "sessions" || !SEGMENT.test(parts[1]) || !SEGMENT.test(parts[2])) return null;
    return { rootSessionId: parts[1], repo: parts[2] };
}

/** The checkout folder of a named sandbox, relative to the root. */
export function sandboxCheckoutFolder(sandboxId, repo) {
    return `sandboxes/${sandboxId}/${repo}`;
}

/** Parses `sandboxes/<sandboxId>/<repo>`; null for anything else. */
export function parseSandboxCheckout(folder) {
    const parts = String(folder || "").split("/");
    if (parts.length !== 3 || parts[0] !== "sandboxes" || !SEGMENT.test(parts[1]) || !SEGMENT.test(parts[2])) return null;
    return { sandboxId: parts[1], repo: parts[2] };
}

/**
 * Mirror maintenance (section 5.1), by name only. Callers never pass git
 * arguments: git accepts abbreviated long options (`--prun=now`) and options
 * that undo others (`--no-keep-unreachable`), so no argument filter is safe.
 * Every operation pins gc.pruneExpire=never, so no unreachable object that a
 * session clone may borrow is dropped.
 */
export const MAINTENANCE_OPERATIONS = Object.freeze({
    gc: ["-c", "gc.pruneExpire=never", "gc"],
    "maintenance-run": ["-c", "gc.pruneExpire=never", "maintenance", "run"],
    "repack-keep-unreachable": ["-c", "gc.pruneExpire=never", "repack", "-a", "-d", "-k"],
    "repack-cruft": ["-c", "gc.pruneExpire=never", "repack", "--cruft", "--cruft-expiration=never", "-d"],
});

/**
 * Checks every segment of a path under the root (and the clone's .git when
 * asked): each must be a real directory, never a symlink. The service acts
 * as a more privileged uid than sessions, and a session can plant links.
 */
function segmentsAreReal(root, relative, { withGit = true } = {}) {
    let current = root;
    for (const segment of [...relative.split("/"), ...(withGit ? [".git"] : [])]) {
        current = path.join(current, segment);
        let stat;
        try { stat = fs.lstatSync(current); } catch { return false; }
        if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
    return true;
}

/**
 * Runs a command, as `uid` through setpriv when given (the deployment's
 * session uid, 1000). A service that already runs as that uid (a laptop run,
 * where setpriv may not exist) runs the command directly.
 */
function runAs(command, args, { cwd, env, uid, timeoutMs } = {}) {
    const [file, argv] = uid === undefined || uid === process.getuid?.()
        ? [command, args]
        : ["setpriv", [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", command, ...args]];
    return new Promise((resolve, reject) => {
        const limits = timeoutMs > 0 ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {};
        execFile(file, argv, { cwd, env: env ?? process.env, maxBuffer: 64 * 1024 * 1024, ...limits }, (error, stdout, stderr) => {
            if (error) reject(Object.assign(new Error(`${command} ${args.join(" ")} failed: ${String(stderr || error.message).trim()}`), { stderr: String(stderr) }));
            else resolve(String(stdout).trim());
        });
    });
}

/**
 * runAs for a child that must see held descriptors: inheritFds[i] becomes the
 * child's descriptor 3 + i, so /proc/self/fd/3 in the child is the held folder.
 */
function runWithFds(command, args, { cwd, env, uid, timeoutMs, inheritFds, raw = false }) {
    const [file, argv] = uid === undefined || uid === process.getuid?.()
        ? [command, args]
        : ["setpriv", [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", command, ...args]];
    return new Promise((resolve, reject) => {
        const child = spawn(file, argv, { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe", ...inheritFds] });
        const out = [];
        const err = [];
        let size = 0;
        let stopped = null;
        const timer = timeoutMs > 0 ? setTimeout(() => { stopped = "timed out"; child.kill("SIGKILL"); }, timeoutMs) : null;
        child.stdout.on("data", (chunk) => {
            size += chunk.length;
            if (size > 64 * 1024 * 1024) { stopped = "output too large"; child.kill("SIGKILL"); } else out.push(chunk);
        });
        let errSize = 0;
        child.stderr.on("data", (chunk) => {
            errSize += chunk.length;
            if (errSize > 64 * 1024 * 1024) { stopped = "error output too large"; child.kill("SIGKILL"); } else err.push(chunk);
        });
        child.on("error", (error) => {
            if (timer) clearTimeout(timer);
            reject(Object.assign(new Error(`${command} ${args.join(" ")} failed: ${error.message}`), { stderr: "" }));
        });
        child.on("close", (code, signal) => {
            if (timer) clearTimeout(timer);
            const stderr = Buffer.concat(err).toString();
            if (code === 0 && !stopped) resolve(raw ? Buffer.concat(out) : Buffer.concat(out).toString().trim());
            else reject(Object.assign(new Error(`${command} ${args.join(" ")} failed: ${String(stderr || stopped || `exit ${code ?? signal}`).trim()}`), { stderr }));
        });
    });
}

/** runAs for git with `input` written to its stdin; the output is not trimmed. */
function runGitWithInput(args, input, { cwd, env, uid, timeoutMs } = {}) {
    const [file, argv] = uid === undefined || uid === process.getuid?.()
        ? ["git", args]
        : ["setpriv", [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "git", ...args]];
    return new Promise((resolve, reject) => {
        const limits = timeoutMs > 0 ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {};
        const child = execFile(file, argv, { cwd, env: env ?? process.env, maxBuffer: 64 * 1024 * 1024, ...limits }, (error, stdout, stderr) => {
            if (error) reject(new Error(`git ${args.join(" ")} failed: ${String(stderr || error.message).trim()}`));
            else resolve(String(stdout));
        });
        child.stdin.on("error", () => { /* git may exit before it reads everything; the callback reports it */ });
        child.stdin.end(input);
    });
}

/** Quotes one word for sh, which runs git's --upload-pack command. */
function shellQuote(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function defaultRunGit(args, opts = {}) {
    return runAs("git", args, opts);
}

const PROC_SELF_FD_DIR = "/proc/self/fd";
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_CLOEXEC = fs.constants.O_CLOEXEC ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_CLONE_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_HEAD_BYTES = 4096;
const MAX_INDEX_BYTES = 256 * 1024 * 1024;
const MAX_PACKED_REFS_BYTES = 64 * 1024 * 1024;
const MAX_EXCLUDE_BYTES = 1024 * 1024;
const MAX_ALTERNATES_BYTES = 64 * 1024;
const MAX_REF_FILE_BYTES = 4096;
const MAX_REFS_DEPTH = 32;

/** Minimal environment for every git invocation touching a session clone. */
function minimalCloneGitEnv(homeDir) {
    return {
        PATH: process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        LANG: "C",
        HOME: homeDir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
    };
}

function chownTreeIfNeeded(targetPath, uid) {
    if (uid === undefined || uid === process.getuid?.()) return;
    fs.chownSync(targetPath, uid, uid);
    const st = fs.lstatSync(targetPath);
    if (st.isDirectory()) {
        for (const entry of fs.readdirSync(targetPath)) {
            chownTreeIfNeeded(path.join(targetPath, entry), uid);
        }
    }
}

function requireProcSelfFd() {
    if (!fs.existsSync(PROC_SELF_FD_DIR) || !O_NOFOLLOW || !O_DIRECTORY) {
        throw new Error("no-follow descriptor confinement requires /proc/self/fd, O_NOFOLLOW, and O_DIRECTORY");
    }
}

function openDirNoFollow(dirPath) {
    return fs.openSync(dirPath, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}

function openDirChildNoFollow(parentFd, name) {
    return fs.openSync(
        `${PROC_SELF_FD_DIR}/${parentFd}/${name}`,
        fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
    );
}

function readFdAll(fd, maxBytes) {
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
        const n = fs.readSync(fd, buf, 0, buf.length, total);
        if (n === 0) break;
        total += n;
        if (total > maxBytes) {
            throw new Error(`file exceeds size limit (${total} > ${maxBytes})`);
        }
        chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
}

function readRegularFileChildNoFollow(parentFd, name, maxBytes, { optional = false } = {}) {
    let fd;
    try {
        fd = fs.openSync(
            `${PROC_SELF_FD_DIR}/${parentFd}/${name}`,
            fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC,
        );
    } catch (error) {
        if (optional && error?.code === "ENOENT") return null;
        throw error;
    }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
            throw new Error(`"${name}" is not a regular file`);
        }
        if (st.size > maxBytes) {
            throw new Error(`"${name}" exceeds size limit (${st.size} > ${maxBytes})`);
        }
        return readFdAll(fd, maxBytes);
    } finally {
        fs.closeSync(fd);
    }
}

function copyRefsTreeNoFollow(srcDirFd, dstDir, state = { count: 0 }, depth = 0) {
    if (depth > MAX_REFS_DEPTH) {
        throw new Error(".git/refs exceeds maximum depth");
    }
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    const entries = fs.readdirSync(`${PROC_SELF_FD_DIR}/${srcDirFd}`, { withFileTypes: true });
    for (const entry of entries) {
        if (++state.count > MAX_REF_TABLE_ENTRIES) {
            throw new Error(".git/refs exceeds entry limit");
        }
        if (entry.isSymbolicLink()) {
            throw new Error(`refusing symbolic link "${entry.name}" inside .git/refs`);
        }
        if (entry.isDirectory()) {
            const childFd = openDirChildNoFollow(srcDirFd, entry.name);
            try {
                copyRefsTreeNoFollow(childFd, path.join(dstDir, entry.name), state, depth + 1);
            } finally {
                fs.closeSync(childFd);
            }
        } else if (entry.isFile()) {
            const bytes = readRegularFileChildNoFollow(srcDirFd, entry.name, MAX_REF_FILE_BYTES);
            fs.writeFileSync(path.join(dstDir, entry.name), bytes, { mode: 0o600 });
        } else {
            throw new Error(`unsupported entry "${entry.name}" inside .git/refs`);
        }
    }
}

/** By-path reads for hosts without /proc/self/fd: no symbolic link, the expected kind. */
function lstatNoFollowByPath(p, kind) {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
        throw new Error(`refusing symbolic link "${path.basename(p)}"`);
    }
    if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
        throw new Error(`"${path.basename(p)}" is not a ${kind === "dir" ? "directory" : "regular file"}`);
    }
    return st;
}

/** Reads a regular file by path; refuses unless the opened file is the one lstat saw. */
function readRegularFileByPath(p, maxBytes, { optional = false } = {}) {
    let before;
    try {
        before = lstatNoFollowByPath(p, "file");
    } catch (error) {
        if (optional && error?.code === "ENOENT") return null;
        throw error;
    }
    const fd = fs.openSync(p, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) {
            throw new Error(`"${path.basename(p)}" changed while it was read`);
        }
        if (st.size > maxBytes) {
            throw new Error(`"${path.basename(p)}" exceeds size limit (${st.size} > ${maxBytes})`);
        }
        return readFdAll(fd, maxBytes);
    } finally {
        fs.closeSync(fd);
    }
}

function copyRefsTreeByPath(srcDir, dstDir, state = { count: 0 }, depth = 0) {
    if (depth > MAX_REFS_DEPTH) {
        throw new Error(".git/refs exceeds maximum depth");
    }
    lstatNoFollowByPath(srcDir, "dir");
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
        if (++state.count > MAX_REF_TABLE_ENTRIES) {
            throw new Error(".git/refs exceeds entry limit");
        }
        if (entry.isSymbolicLink()) {
            throw new Error(`refusing symbolic link "${entry.name}" inside .git/refs`);
        }
        if (entry.isDirectory()) {
            copyRefsTreeByPath(path.join(srcDir, entry.name), path.join(dstDir, entry.name), state, depth + 1);
        } else if (entry.isFile()) {
            const bytes = readRegularFileByPath(path.join(srcDir, entry.name), MAX_REF_FILE_BYTES);
            fs.writeFileSync(path.join(dstDir, entry.name), bytes, { mode: 0o600 });
        } else {
            throw new Error(`unsupported entry "${entry.name}" inside .git/refs`);
        }
    }
}

/**
 * Writes <segments...>/<fileName> below the folder held as dirFd, following no link on
 * the way: each folder is opened no-follow, an existing file is unlinked, and the new one
 * is created exclusively.
 */
function writeFileBelowHeld(dirFd, segments, fileName, content, uid) {
    const fds = [];
    try {
        let at = dirFd;
        for (const name of segments) {
            at = openDirChildNoFollow(at, name);
            fds.push(at);
        }
        const file = `${PROC_SELF_FD_DIR}/${at}/${fileName}`;
        try {
            fs.unlinkSync(file);
        } catch (error) {
            if (error?.code !== "ENOENT") throw error;
        }
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
        try {
            if (uid !== undefined && uid !== process.getuid?.()) fs.fchownSync(fd, uid, uid);
            fs.writeSync(fd, content);
        } finally {
            fs.closeSync(fd);
        }
    } finally {
        closeAllFds(fds);
    }
}

/**
 * The entries of `git ls-files --others -t -z` output, byte for byte: NUL-terminated
 * records, each "? " and a name. A record that does not parse, an empty one included,
 * still counts as an entry: any nonempty output is untracked work. Answers display
 * forms (JSON strings), one per entry.
 */
function untrackedEntries(out) {
    const bytes = Buffer.isBuffer(out) ? out : Buffer.from(String(out ?? ""), "utf8");
    if (bytes.length === 0) return [];
    const entries = [];
    let start = 0;
    for (let index = 0; index <= bytes.length; index += 1) {
        if (index < bytes.length && bytes[index] !== 0) continue;
        if (index === bytes.length && start === bytes.length) break;
        const record = bytes.subarray(start, index);
        const tagged = record.length >= 2 && record[0] === 0x3f && record[1] === 0x20;
        entries.push(tagged ? JSON.stringify(record.subarray(2).toString("utf8")) : `unparsed ${JSON.stringify(record.toString("utf8"))}`);
        start = index + 1;
    }
    return entries;
}

/** The names the service gives its own staging and removal folders; a record naming anything else is refused. */
const STAGING_NAME = /^\.ps-staging-[0-9a-f]{16}$/;
const REMOVING_NAME = /^\.ps-removing-[0-9a-f]{16}$/;

/**
 * Renames folder entry `from` to `to` inside the folder held as dirFd without replacing
 * anything that holds data. Node has no RENAME_NOREPLACE, so `to` is first made as an
 * empty folder (a name in use refuses with EEXIST), and rename(2) can then replace at
 * most an empty folder; a file or a link at `to` makes it fail. On failure the
 * placeholder goes again when it is still empty.
 */
function renameDirNoReplace(dirFd, from, to) {
    const base = `${PROC_SELF_FD_DIR}/${dirFd}`;
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Placeholder
    fs.mkdirSync(`${base}/${to}`, { mode: 0o700 });
    try {
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Rename
        fs.renameSync(`${base}/${from}`, `${base}/${to}`);
    } catch (error) {
        try {
            fs.rmdirSync(`${base}/${to}`);
        } catch {
            // Not empty, or gone: left as it is.
        }
        throw error;
    }
}

function closeAllFds(fds) {
    for (const fd of [...fds].reverse()) {
        try {
            fs.closeSync(fd);
        } catch {
            // already closed
        }
    }
}

/**
 * True when the folder held open as dirFd treats names that differ only in case
 * as one entry (SMB or CIFS, a casefold folder). Works through the descriptor:
 * makes a lowercase entry, looks up its uppercase name, and removes the entry
 * again. Only ENOENT means the names stay apart; any other error is thrown.
 */
function folderFdIgnoresCase(dirFd) {
    const base = `${PROC_SELF_FD_DIR}/${dirFd}`;
    const name = `.ps-case-probe-${randomBytes(6).toString("hex")}`;
    fs.mkdirSync(`${base}/${name}`, { mode: 0o700 });
    try {
        fs.lstatSync(`${base}/${name.toUpperCase()}`);
        return true;
    } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw error;
    } finally {
        fs.rmdirSync(`${base}/${name}`);
    }
}

/**
 * Removes everything inside the folder held open as dirFd and never follows a
 * link: a child folder is opened no-follow through its parent's descriptor
 * before its entries go; files and links are unlinked. A child that turns into
 * a link or a file meanwhile stops the removal with an error.
 */
async function emptyHeldFolder(dirFd) {
    const base = `${PROC_SELF_FD_DIR}/${dirFd}`;
    for (const entry of await fs.promises.readdir(base, { withFileTypes: true })) {
        const child = `${base}/${entry.name}`;
        if (!entry.isDirectory()) {
            await fs.promises.unlink(child);
            continue;
        }
        const childFd = openDirChildNoFollow(dirFd, entry.name);
        try {
            await emptyHeldFolder(childFd);
            if (!heldEntryIsSame(dirFd, entry.name, childFd)) throw new Error(`"${entry.name}" changed while it was removed`);
            await fs.promises.rmdir(child);
        } finally {
            fs.closeSync(childFd);
        }
    }
}

/** True when entry `name` of the folder held as parentFd is the folder held as dirFd. */
function heldEntryIsSame(parentFd, name, dirFd) {
    const held = fs.fstatSync(dirFd, { bigint: true });
    const entry = fs.lstatSync(`${PROC_SELF_FD_DIR}/${parentFd}/${name}`, { bigint: true });
    return entry.isDirectory() && entry.dev === held.dev && entry.ino === held.ino;
}

function parseBooleanConfigValue(value) {
    if (value === null) return "true";
    const norm = String(value).trim().toLowerCase();
    if (norm === "" || norm === "true" || norm === "yes" || norm === "on" || norm === "1") return "true";
    if (norm === "false" || norm === "no" || norm === "off" || norm === "0") return "false";
    return null;
}

/**
 * Builds a minimal, service-authored git config containing ONLY
 * `core.repositoryformatversion`, `core.bare = false`, and validated safe
 * `extensions.*` entries read from the clone's config via `git config --file`.
 */
function buildMinimalPrivateConfig(rawConfigOut, { allowSplitIndex = false } = {}) {
    let formatVersion = "0";
    let splitIndex = false;
    const extensions = new Map();
    for (const rawEntry of String(rawConfigOut ?? "").split("\0")) {
        if (!rawEntry) continue;
        const nl = rawEntry.indexOf("\n");
        const key = (nl === -1 ? rawEntry : rawEntry.slice(0, nl)).toLowerCase();
        const value = nl === -1 ? null : rawEntry.slice(nl + 1);
        if (key === "core.repositoryformatversion") {
            formatVersion = String(value ?? "").trim();
        } else if (key === "core.splitindex") {
            const parsed = parseBooleanConfigValue(value);
            if (parsed === "true") splitIndex = true;
        } else if (key.startsWith("extensions.")) {
            extensions.set(key.slice("extensions.".length), value);
        }
    }
    if (splitIndex && !allowSplitIndex) {
        throw new Error("split index is not supported for safe inspection");
    }
    if (formatVersion !== "0" && formatVersion !== "1") {
        throw new Error(`unsupported repositoryformatversion "${formatVersion}"`);
    }
    const lines = [
        "[core]",
        `\trepositoryformatversion = ${formatVersion}`,
        "\tbare = false",
    ];
    if (formatVersion === "1" && extensions.size > 0) {
        const extLines = [];
        for (const [extName, extVal] of extensions.entries()) {
            if (extName === "objectformat") {
                const val = String(extVal ?? "").trim().toLowerCase();
                if (val !== "sha1" && val !== "sha256") {
                    throw new Error(`unsupported extensions.objectformat "${extVal}"`);
                }
                extLines.push(`\tobjectformat = ${val}`);
            } else if (extName === "refstorage") {
                const val = String(extVal ?? "").trim().toLowerCase();
                if (val !== "files") {
                    throw new Error(`unsupported extensions.refstorage "${extVal}"`);
                }
                extLines.push("\trefstorage = files");
            } else if (extName === "noop" || extName === "preciousobjects") {
                const val = parseBooleanConfigValue(extVal);
                if (val === null) {
                    throw new Error(`invalid boolean value for extensions.${extName}`);
                }
                extLines.push(`\t${extName} = ${val}`);
            } else {
                throw new Error(`unsupported or unknown git extension "extensions.${extName}"`);
            }
        }
        if (extLines.length > 0) {
            lines.push("[extensions]", ...extLines);
        }
    }
    return `${lines.join("\n")}\n`;
}

const HEX_OBJECT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** .git entries that hold work while a merge, rebase, am, cherry-pick, revert or bisect is half done. */
const IN_PROGRESS_GIT_ENTRIES = Object.freeze([
    "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START",
]);

/** A loose ref or HEAD exactly as Git writes it: { objectName } or { symref }. Anything else throws. */
function parseRefFileValue(text, name) {
    const value = String(text).replace(/\n$/, "");
    if (HEX_OBJECT_NAME.test(value)) return { objectName: value };
    const symbolic = /^ref: (refs\/[^\s\0]+)$/.exec(value);
    if (symbolic) return { symref: symbolic[1] };
    throw new Error(`${name} holds neither an object name nor a symbolic ref`);
}

/**
 * Every ref of a private, service-written copy of a checkout's refs and packed-refs:
 * name -> { objectName } or { symref }. A loose ref wins over its packed line, as in
 * Git. Any entry or line Git would not write throws, so nothing is skipped silently.
 */
function readCopiedRefs(gitDir) {
    const refs = new Map();
    const walk = (dir, prefix) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const name = `${prefix}/${entry.name}`;
            if (entry.isDirectory()) walk(path.join(dir, entry.name), name);
            else if (entry.isFile()) refs.set(name, parseRefFileValue(fs.readFileSync(path.join(dir, entry.name), "utf8"), name));
            else throw new Error(`${name} is neither a ref nor a folder of refs`);
        }
    };
    walk(path.join(gitDir, "refs"), "refs");
    const packedPath = path.join(gitDir, "packed-refs");
    if (!fs.existsSync(packedPath)) return refs;
    const lines = fs.readFileSync(packedPath, "utf8").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    let afterRef = false;
    for (const [index, line] of lines.entries()) {
        if (index === 0 && line.startsWith("# pack-refs with:")) continue;
        const peeled = /^\^([0-9a-f]+)$/.exec(line);
        if (peeled && afterRef && HEX_OBJECT_NAME.test(peeled[1])) {
            afterRef = false;
            continue;
        }
        const packed = /^([0-9a-f]+) (refs\/[^\s\0]+)$/.exec(line);
        if (!packed || !HEX_OBJECT_NAME.test(packed[1])) throw new Error(`packed-refs line ${index + 1} is not one Git writes`);
        if (!refs.has(packed[2])) refs.set(packed[2], { objectName: packed[1] });
        afterRef = true;
    }
    return refs;
}

/**
 * Reads, through a checkout's held .git descriptor, the state a release must see before
 * it may delete: stash entries in the stash reflog, linked worktrees, and half-done
 * operations. Every error other than a verified absence throws.
 */
function readLosslessState(gitDirFd, topEntries) {
    const state = { stashReflog: false, linkedWorktrees: false, inProgress: topEntries.filter((entry) => IN_PROGRESS_GIT_ENTRIES.includes(entry)) };
    const openOptionalDir = (parentFd, name) => {
        try {
            return openDirChildNoFollow(parentFd, name);
        } catch (error) {
            if (error?.code === "ENOENT") return undefined;
            throw error;
        }
    };
    if (topEntries.includes("worktrees")) {
        const worktreesFd = openDirChildNoFollow(gitDirFd, "worktrees");
        try {
            state.linkedWorktrees = fs.readdirSync(`${PROC_SELF_FD_DIR}/${worktreesFd}`).length > 0;
        } finally {
            fs.closeSync(worktreesFd);
        }
    }
    const logsFd = openOptionalDir(gitDirFd, "logs");
    if (logsFd === undefined) return state;
    try {
        const logRefsFd = openOptionalDir(logsFd, "refs");
        if (logRefsFd === undefined) return state;
        try {
            let stashFd;
            try {
                stashFd = fs.openSync(`${PROC_SELF_FD_DIR}/${logRefsFd}/stash`, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
            } catch (error) {
                if (error?.code === "ENOENT") return state;
                throw error;
            }
            try {
                const st = fs.fstatSync(stashFd);
                if (!st.isFile()) throw new Error("the stash reflog is not a regular file");
                state.stashReflog = st.size > 0;
            } finally {
                fs.closeSync(stashFd);
            }
        } finally {
            fs.closeSync(logRefsFd);
        }
    } finally {
        fs.closeSync(logsFd);
    }
    return state;
}

const MAX_LOCK_WALK_ENTRIES = 20_000;

/**
 * Removes stale git lock files in a clone's .git, never under objects/.
 * Returns the removed paths. The caller checks the checkout with
 * segmentsAreReal first; the walk never follows a symlink (Dirent types are
 * the link's own) and stops after MAX_LOCK_WALK_ENTRIES entries.
 */
export function removeStaleGitLocks(clonePath) {
    const removed = [];
    let visited = 0;
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (++visited > MAX_LOCK_WALK_ENTRIES) return;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name !== "objects") walk(full);
            } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".lock")) {
                try { fs.unlinkSync(full); removed.push(path.relative(clonePath, full)); } catch { /* already gone */ }
            }
        }
    };
    walk(path.join(clonePath, ".git"));
    return removed;
}

/**
 * @param {object} options
 * @param {string} options.root            the export root on this pod
 * @param {string} [options.rootName]      the root's name in workspace records (default "a")
 * @param {Record<string, { remote?: string, upstream?: string, sandbox?: boolean, adopt?: { agents?: boolean, skills?: boolean, instructions?: boolean } }>} options.repos
 *        `remote` is the clones' origin. `upstream`, when given, is where the
 *        mirror fetches from instead. `sandbox: true` makes this service host
 *        the remote itself (sandbox-remote.mjs), at `${publicUrl}/git/<repo>.git`.
 * @param {string} [options.publicUrl]     this service's URL as workers reach it; needed for sandboxes
 * @param {(workerNodeId: string) => (boolean|Promise<boolean>)} [options.isWorkerAlive]
 *        the worker registry; without it, only an entry's age decides
 * @param {number} [options.entryTtlMs]    hold window plus eviction margin
 * @param {(req: { repo: string, url: string }) => (string|null|Promise<string|null>)} [options.mintToken]
 *        a short-lived token for the repo's remote, minted with the deployment identity
 * @param {string} [options.credentialHelper]  the helper each clone sets after clearing others
 * @param {number} [options.cloneUid]      the session uid clone creation runs as (a deployment sets 1000)
 * @param {string} [options.adminToken]    required for mirror fetch and maintenance; without it they are off
 * @param {string} [options.stateFile]     service-private state; never on the export
 * @param {number} [options.idleCloneMs]   remove a clone no session has used for this long
 *        (default 7 days; 0 = never)
 * @param {number} [options.removalRecordMs]  how long removal records are kept (default 1 year)
 * @param {(entry: object) => void} [options.log]  one call per clone event; by default one
 *        JSON line on stdout, which the cluster's log collector keeps
 * @param {() => number} [options.now]
 * @param {Function} [options.runGit]
 * @param {(req: import("node:http").IncomingMessage) => (string|null|Promise<string|null>)} [options.authenticateWorker]
 *        the worker node ID a request's own credential proves (a deployment's per-worker check);
 *        when given, a named sandbox lease is taken and ended only by the worker it names
 */
export function createRepoService(options) {
    const root = path.resolve(options.root);
    const rootName = options.rootName ?? "a";
    const transientEntryPatterns = Array.isArray(options.transientEntryPatterns)
        ? [...options.transientEntryPatterns]
        : [...DEFAULT_TRANSIENT_ENTRY_PATTERNS];
    // A sandbox repo's remote is this service; fill it in from publicUrl.
    const repos = Object.fromEntries(Object.entries(options.repos ?? {}).map(([name, config]) => {
        if (!config?.sandbox) return [name, config];
        if (!options.publicUrl) throw new Error(`repo "${name}" has a sandbox remote, which needs publicUrl`);
        return [name, { ...config, remote: `${String(options.publicUrl).replace(/\/+$/, "")}/git/${name}.git` }];
    }));
    const entryTtlMs = options.entryTtlMs ?? DEFAULT_ENTRY_TTL_MS;
    const now = options.now ?? (() => Date.now());
    const runGit = options.runGit ?? defaultRunGit;
    // A named sandbox clone and its setup each get this deadline.
    const namedCloneTimeoutMs = options.namedCloneTimeoutMs ?? 30 * 60 * 1000;
    // The default runner hands a held folder to git as its descriptor 3; a runner given in the
    // options gets the service's own descriptor path, which a git of the same uid can open.
    const usesDefaultRunner = typeof options.runGit !== "function";
    const heldGitPath = (fd) => (usesDefaultRunner ? `${PROC_SELF_FD_DIR}/3` : `/proc/${process.pid}/fd/${fd}`);
    const heldInheritFds = (fd) => (usesDefaultRunner ? [fd] : undefined);
    // Git in a held folder: the default runner passes the descriptors; a given runner gets the path.
    const runGitHeld = (args, opts = {}) => (opts.inheritFds ? runWithFds("git", args, opts) : runGit(args, opts));
    const isWorkerAlive = options.isWorkerAlive ?? (() => true);
    const stateFile = options.stateFile ?? null;
    // Sandbox remotes get tokens from this service: random, short-lived, in
    // memory. A deployment with real remotes passes its own mintToken.
    const sandboxTokens = new Map();
    const tokenTtlMs = options.tokenTtlMs ?? 15 * 60 * 1000;
    const mintSandboxToken = () => {
        for (const [token, expiry] of sandboxTokens) if (expiry <= now()) sandboxTokens.delete(token);
        const token = randomBytes(24).toString("base64url");
        sandboxTokens.set(token, now() + tokenTtlMs);
        return token;
    };
    const hasSandbox = Object.values(repos).some((config) => config?.sandbox);
    const sandboxes = hasSandbox ? createSandboxRemotes({
        root,
        runGit: (args) => runGit(args),
        isValidToken: (token) => {
            const expiry = sandboxTokens.get(token);
            return typeof expiry === "number" && expiry > now();
        },
    }) : null;
    const idleCloneMs = options.idleCloneMs ?? DEFAULT_IDLE_CLONE_MS;
    const removalRecordMs = options.removalRecordMs ?? DEFAULT_REMOVAL_RECORD_MS;
    const iso = (ms) => new Date(ms).toISOString();
    const log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
    /** One clone event: a JSON line with the time, this component and the event name first. */
    const emit = (event, fields) => {
        try { log({ time: iso(now()), component: "repo-service", event, ...fields }); } catch { /* logging never fails a request */ }
    };
    // clones: checkout -> { rootSessionId, repo, createdAt, lastUsedAt, users, previous? }
    //   users     the sessions that took a lease on it, newest last
    //   previous  set when the clone was made again after a removal: the
    //             removal, the sessions still to tell, and the turn each was told in
    // sandboxes: sandboxId -> { sandboxId, owner: { provider, subject }, repo, checkout, workspaceRef, status: "preparing"|"retained", createdAt, updatedAt }
    // leases: checkout -> Map(sessionId -> { sessionId, rootSessionId, workerNodeId, turnIndex, time })
    // removals: removal records, oldest first
    const clones = new Map();
    const sandboxesById = new Map();
    const preservedSandboxes = new Map();
    const closedSandboxes = new Map();
    const refsByKey = new Map();
    const refsById = new Map();
    const leases = new Map();
    let removals = [];
    // Per named checkout and session, for the life of the sandbox record (its generation):
    // the highest epoch the service accepted and the newest turn that took a lease. Acceptance is
    // monotonic, so no attach is ever accepted twice, and the memory per session is constant.
    const namedLeaseMarks = new Map();
    // Checkouts being made, made again or removed: one operation at a time each.
    const busy = new Map();

    const backingRootId = (() => {
        try { return fs.realpathSync(root); } catch { return root; }
    })();

    // Authorized non-repo roots registered with the service (home, shared, plain).
    // Keys are root names; readOnly and kind come strictly from server configuration.
    // Refuse any extraRoot that overlaps the Git root or another extraRoot.
    const pathsOverlapDir = (a, b) => a === b
        || a.startsWith(b.endsWith(path.sep) ? b : `${b}${path.sep}`)
        || b.startsWith(a.endsWith(path.sep) ? a : `${a}${path.sep}`);
    const authorizedExtraRoots = new Map();
    for (const [name, cfg] of Object.entries(options.extraRoots ?? {})) {
        if (!cfg || typeof cfg !== "object" || typeof cfg.path !== "string") continue;
        if (name === rootName) {
            throw new Error(`extraRoots: root "${name}" duplicates the repo root name`);
        }
        const resolvedPath = path.resolve(cfg.path);
        let realPath;
        try { realPath = fs.realpathSync(resolvedPath); } catch { realPath = resolvedPath; }
        if (pathsOverlapDir(realPath, backingRootId)) {
            throw new Error(`extraRoots: root "${name}" overlaps the repo root "${rootName}"`);
        }
        for (const [otherName, otherCfg] of authorizedExtraRoots) {
            if (pathsOverlapDir(realPath, otherCfg.backingRootId)) {
                throw new Error(`extraRoots: root "${name}" overlaps extra root "${otherName}"`);
            }
        }
        const kind = cfg.kind === "home" || cfg.kind === "shared" || cfg.kind === "plain" ? cfg.kind : "plain";
        let ownerFolders = null;
        if (cfg.ownerFolders !== undefined && cfg.ownerFolders !== null) {
            if (kind === "home") {
                throw new Error(`extraRoots: home root "${name}" cannot also set ownerFolders`);
            }
            ownerFolders = normalizePlainRootOwnerFolders(cfg.ownerFolders, name);
        }
        authorizedExtraRoots.set(name, {
            name,
            path: realPath,
            backingRootId: realPath,
            kind,
            readOnly: cfg.readOnly === true,
            ownerFolders,
        });
    }
    const maxRefs = Number.isInteger(options.maxRefs) && options.maxRefs > 0 ? options.maxRefs : MAX_REF_TABLE_ENTRIES;
    const maxRefsPerOwner = Number.isInteger(options.maxRefsPerOwner) && options.maxRefsPerOwner > 0 ? options.maxRefsPerOwner : 500;
    const markerLstat = typeof options.markerLstatImpl === "function" ? options.markerLstatImpl : fs.promises.lstat;
    const markerLstatTimeoutMs = Number.isFinite(options.markerLstatTimeoutMs) && options.markerLstatTimeoutMs > 0
        ? options.markerLstatTimeoutMs
        : DEFAULT_MARKER_LSTAT_TIMEOUT_MS;
    const markerCacheTtlMs = Number.isFinite(options.markerCacheTtlMs) && options.markerCacheTtlMs >= 0
        ? options.markerCacheTtlMs
        : DEFAULT_MARKER_CACHE_TTL_MS;
    const ownerBoundMarkerUid = Number.isInteger(options.ownerBoundMarkerUid) && options.ownerBoundMarkerUid >= 0
        ? options.ownerBoundMarkerUid
        : 0;
    // At most ONE async fs op (marker lstat OR owner-bound folder walk) in
    // flight per root + short marker classification cache (~5 s) so a hung NFS mount can
    // block at most one libuv thread, never stalls the event loop, and never starves `shared`.
    const rootOpInFlight = new Map();
    const markerResultCache = new Map();
    // Warn once per root per change (keyed on dev, ino, mode, uid).
    const warnedNonConformingByRoot = new Map();
    const warnNonConformingMarkerOnce = (rootNameForWarn, marker) => {
        const key = `${marker.dev ?? ""}:${marker.ino ?? ""}:${marker.mode ?? ""}:${marker.uid ?? ""}`;
        if (warnedNonConformingByRoot.get(rootNameForWarn) === key) return;
        warnedNonConformingByRoot.set(rootNameForWarn, key);
        console.warn(`[repo-service] WARNING ignoring non-conforming ${OWNER_BOUND_MARKER_FILE} marker on unbound root "${rootNameForWarn}" (${marker.reason})`);
    };
    const clearNonConformingWarning = (rootNameForWarn) => {
        warnedNonConformingByRoot.delete(rootNameForWarn);
    };

    const runRootOpBounded = async (rootNameKey, opKey, fn) => {
        const existing = rootOpInFlight.get(rootNameKey);
        if (existing) {
            if (existing.timedOut) {
                return {
                    ok: false,
                    code: "ETIMEDOUT",
                    hungAlreadyLogged: true,
                    message: `fs operation already hung in flight for root "${rootNameKey}" since ${existing.hungSinceIso}`,
                };
            }
            if (existing.opKey === opKey) {
                return existing.waitPromise;
            }
            return {
                ok: false,
                code: "EBUSY",
                hungAlreadyLogged: false,
                message: `another fs operation is already in flight for root "${rootNameKey}"`,
            };
        }
        const entry = {
            opKey,
            timedOut: false,
            startedAtMs: Date.now(),
            startedAtIso: new Date().toISOString(),
            hungSinceIso: null,
            waitPromise: null,
        };
        const rawPromise = Promise.resolve()
            .then(() => fn())
            .finally(() => {
                if (rootOpInFlight.get(rootNameKey) === entry) {
                    rootOpInFlight.delete(rootNameKey);
                }
                // Log once when leaving the hung state, with the start time.
                if (entry.timedOut) {
                    const elapsedMs = Date.now() - entry.startedAtMs;
                    console.warn(`[repo-service] RECOVERED root "${rootNameKey}" fs op "${opKey}" settled after ${elapsedMs} ms (hung since ${entry.hungSinceIso}); leaving hung state`);
                }
            });
        let timer = null;
        entry.waitPromise = Promise.race([
            rawPromise,
            new Promise((resolve) => {
                timer = setTimeout(() => {
                    entry.timedOut = true;
                    entry.hungSinceIso = new Date().toISOString();
                    // Log once when entering the hung state, with the start time.
                    console.error(`[repo-service] HUNG root "${rootNameKey}" fs op "${opKey}" exceeded ${markerLstatTimeoutMs} ms; entered hung state at ${entry.hungSinceIso} (returning 503 until kernel lstat settles)`);
                    resolve({
                        ok: false,
                        code: "ETIMEDOUT",
                        hungAlreadyLogged: true,
                        message: `fs op "${opKey}" on root "${rootNameKey}" timed out after ${markerLstatTimeoutMs} ms`,
                    });
                }, markerLstatTimeoutMs);
                if (typeof timer.unref === "function") timer.unref();
            }),
        ]).finally(() => {
            if (timer !== null) clearTimeout(timer);
        });
        rootOpInFlight.set(rootNameKey, entry);
        return entry.waitPromise;
    };

    const inspectRootMarker = async (rootCfg) => {
        const cacheKey = rootCfg.name;
        const now = Date.now();
        if (markerCacheTtlMs > 0) {
            const cached = markerResultCache.get(cacheKey);
            if (cached && now < cached.expiresAt) return cached.result;
        }
        const markerPath = path.join(rootCfg.path, OWNER_BOUND_MARKER_FILE);
        const outcome = await runRootOpBounded(cacheKey, "marker", async () => {
            let result;
            try {
                const st = await markerLstat(markerPath);
                result = classifyOwnerBoundMarkerStat(st, ownerBoundMarkerUid);
            } catch (err) {
                if (err?.code === "ENOENT") {
                    result = { status: "absent" };
                } else {
                    result = {
                        status: "error",
                        code: String(err?.code || "ERROR"),
                        message: String(err?.message || err),
                    };
                }
            }
            if (markerCacheTtlMs > 0 && result.status !== "error") {
                markerResultCache.set(cacheKey, { result, expiresAt: Date.now() + markerCacheTtlMs });
            }
            return { ok: true, result };
        });
        if (!outcome.ok) {
            return {
                status: "error",
                code: outcome.code,
                message: outcome.message,
                hungAlreadyLogged: outcome.hungAlreadyLogged === true,
            };
        }
        return outcome.result;
    };

    /**
     * Async no-symlink component walk for owner-bound plain roots under the same
     * one-in-flight-per-root gate and deadline as `inspectRootMarker`, so a hung mount
     * never blocks the event loop or starves `shared` mints.
     */
    const walkOwnerBoundFolderAsync = async (rootCfg, relativePath) => {
        if (typeof relativePath !== "string" || relativePath.includes("\0") || relativePath.includes("\\")) {
            throw new ServiceError(400, "BAD_REQUEST", "relativePath contains invalid characters");
        }
        const trimmed = relativePath.replace(/\/+$/, "");
        if (trimmed.startsWith("/")) {
            throw new ServiceError(400, "BAD_REQUEST", "relativePath must be relative to the root");
        }
        const parts = trimmed === "" ? [] : trimmed.split("/");
        if (parts.length === 0) {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "a whole root cannot be resolved as one sandbox folder");
        }
        for (const part of parts) {
            if (!part || part === "." || part === "..") {
                throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `invalid path component "${part}" in relativePath`);
            }
        }
        const outcome = await runRootOpBounded(rootCfg.name, `walk:${trimmed}`, async () => {
            let rootStat;
            try {
                rootStat = await markerLstat(rootCfg.path);
            } catch (error) {
                if (error?.code === "ENOENT") {
                    return { ok: true, error: new ServiceError(404, "WORKSPACE_NOT_FOUND", "configured root path does not exist") };
                }
                return { ok: true, error: new ServiceError(503, "WORKSPACE_UNAVAILABLE", `cannot stat root "${rootCfg.name}": ${error?.message ?? error}`) };
            }
            if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
                return { ok: true, error: new ServiceError(403, "WORKSPACE_FORBIDDEN", "configured root path must be a real directory") };
            }
            let current = rootCfg.path;
            for (const part of parts) {
                current = path.join(current, part);
                let st;
                try {
                    st = await markerLstat(current);
                } catch (error) {
                    if (error?.code === "ENOENT") {
                        return { ok: true, error: new ServiceError(404, "WORKSPACE_NOT_FOUND", "the owner's folder does not exist") };
                    }
                    return { ok: true, error: new ServiceError(503, "WORKSPACE_UNAVAILABLE", `cannot read the owner's folder (${error?.code ?? "ERROR"})`) };
                }
                if (st.isSymbolicLink()) {
                    return { ok: true, error: new ServiceError(403, "WORKSPACE_FORBIDDEN", "a symbolic link in the owner's folder path is refused") };
                }
                if (!st.isDirectory()) {
                    return { ok: true, error: new ServiceError(403, "WORKSPACE_FORBIDDEN", "the owner's folder must be a directory") };
                }
            }
            return { ok: true, cleanRel: parts.join("/") };
        });
        if (!outcome.ok) {
            throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", outcome.message);
        }
        if (outcome.error) throw outcome.error;
        return outcome.cleanRel;
    };
    const hashReservationKey = (key) => createHash("sha256").update(String(key), "utf8").digest("hex");
    const reservationKeyMatches = (presented, storedHash) => {
        if (typeof presented !== "string" || !presented || typeof storedHash !== "string" || !storedHash) return false;
        const a = Buffer.from(hashReservationKey(presented), "utf8");
        const b = Buffer.from(storedHash, "utf8");
        return a.length === b.length && timingSafeEqual(a, b);
    };

    if (stateFile && fs.existsSync(stateFile)) {
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        for (const [checkout, record] of Object.entries(saved.clones ?? {})) {
            // A clone recorded before idle cleanup existed starts its idle
            // time now: nothing says when a session last used it.
            const loadedPins = record.managedSandboxPins && typeof record.managedSandboxPins === "object"
                ? { ...record.managedSandboxPins }
                : {};
            if (Object.keys(loadedPins).length === 0 && Array.isArray(record.managedSandboxes) && record.managedWorkspaceRef) {
                for (const id of record.managedSandboxes) {
                    loadedPins[id] = { workspaceRef: record.managedWorkspaceRef, owner: record.managedOwner ?? null };
                }
            }
            clones.set(checkout, {
                ...record,
                generation: record.generation || `gen-${randomBytes(8).toString("hex")}`,
                lastUsedAt: record.lastUsedAt ?? now(),
                users: Array.isArray(record.users) ? record.users : [],
                managedSandboxes: Object.keys(loadedPins),
                managedSandboxPins: loadedPins,
            });
        }
        for (const [sandboxId, record] of Object.entries(saved.sandboxes ?? {})) {
            if (record && typeof record === "object") {
                sandboxesById.set(sandboxId, {
                    ...record,
                    generation: record.generation || `gen-${randomBytes(8).toString("hex")}`,
                });
            }
        }
        for (const [sandboxId, record] of Object.entries(saved.preservedSandboxes ?? {})) {
            if (record && typeof record === "object") preservedSandboxes.set(sandboxId, { ...record });
        }
        for (const [sandboxId, record] of Object.entries(saved.closedSandboxes ?? {})) {
            if (record && typeof record === "object") closedSandboxes.set(sandboxId, { ...record });
        }
        for (const [key, entry] of Object.entries(saved.refs?.byKey ?? {})) {
            if (entry && typeof entry === "object") refsByKey.set(key, { ...entry });
        }
        for (const [id, entry] of Object.entries(saved.refs?.byId ?? {})) {
            if (entry && typeof entry === "object") refsById.set(id, { ...entry });
        }
        for (const [checkout, entries] of Object.entries(saved.leases ?? {})) {
            leases.set(checkout, new Map(entries.map((entry) => [entry.sessionId, entry])));
        }
        removals = Array.isArray(saved.removals) ? saved.removals : [];
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla RestartService
        for (const [key, mark] of Object.entries(saved.namedLeaseMarks ?? {})) {
            if (mark && typeof mark === "object" && Number.isSafeInteger(mark.epoch) && Number.isInteger(mark.turn) && typeof mark.generation === "string") {
                namedLeaseMarks.set(key, { epoch: mark.epoch, turn: mark.turn, generation: mark.generation, checkout: String(mark.checkout ?? "") });
            }
        }
    }
    const persist = () => {
        if (!stateFile) return;
        const data = {
            clones: Object.fromEntries(clones),
            sandboxes: Object.fromEntries(sandboxesById),
            preservedSandboxes: Object.fromEntries(preservedSandboxes),
            closedSandboxes: Object.fromEntries(closedSandboxes),
            refs: {
                byKey: Object.fromEntries(refsByKey),
                byId: Object.fromEntries(refsById),
            },
            leases: Object.fromEntries([...leases].map(([checkout, entries]) => [checkout, [...entries.values()]])),
            removals,
            namedLeaseMarks: Object.fromEntries(namedLeaseMarks),
        };
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(data));
        fs.renameSync(`${stateFile}.tmp`, stateFile);
    };
    /** A removal record as the API shows it: times as ISO strings, without the session list. */
    const publicRemoval = (removal) => {
        const { users: _users, removedAt, createdAt, lastUsedAt, recreatedAt, ...rest } = removal;
        return {
            ...rest,
            workspace: { root: rootName, folder: removal.checkout },
            removedAt: iso(removedAt),
            ...(createdAt !== undefined ? { createdAt: iso(createdAt) } : {}),
            ...(lastUsedAt !== undefined ? { lastUsedAt: iso(lastUsedAt) } : {}),
            ...(recreatedAt !== undefined ? { recreatedAt: iso(recreatedAt) } : {}),
        };
    };
    const latestRemoval = (checkout) => {
        for (let i = removals.length - 1; i >= 0; i -= 1) if (removals[i].checkout === checkout) return removals[i];
        return null;
    };
    const idleHours = (ms) => Math.round((ms / (60 * 60 * 1000)) * 10) / 10;

    const repoConfig = (repo) => {
        if (!SEGMENT.test(String(repo || "")) || !Object.hasOwn(repos, repo)) {
            throw new ServiceError(404, "REPO_UNKNOWN", `repo "${repo}" is not served here`);
        }
        return repos[repo];
    };
    const mirrorPath = (repo) => path.join(root, "repos", `${repo}.git`);

    const tokenMatches = (req, expectedSecret) => {
        if (!expectedSecret) return false;
        const presented = Buffer.from(String(req?.headers?.authorization ?? "").replace(/^Bearer\s+/i, ""));
        const expected = Buffer.from(expectedSecret);
        return presented.length === expected.length && timingSafeEqual(presented, expected);
    };

    const requireHostAuth = (req) => {
        // hostToken is strictly separate from adminToken and refMintToken;
        // always fails closed (403) when hostToken is unset.
        if (!options.hostToken) {
            throw new ServiceError(403, "HOST_AUTH_DISABLED", "privileged host endpoint is off: no hostToken is configured");
        }
        if (!tokenMatches(req, options.hostToken)) {
            throw new ServiceError(403, "HOST_AUTH_REQUIRED", "this endpoint needs the trusted hostToken");
        }
    };

    const requireRefMintAuth = (req) => {
        // refMintToken is the Worker's credential: it mints refs, and it releases or reconciles a sandbox by its exact
        // ref or reservation key. hostToken is also accepted for host-side calls. Never accepts adminToken.
        if (!options.refMintToken && !options.hostToken) {
            throw new ServiceError(403, "HOST_AUTH_DISABLED", "ref mint endpoint is off: no refMintToken or hostToken is configured");
        }
        if (!tokenMatches(req, options.refMintToken) && !tokenMatches(req, options.hostToken)) {
            throw new ServiceError(403, "HOST_AUTH_REQUIRED", "this endpoint needs refMintToken or hostToken");
        }
    };

    /**
     * Every named sandbox route (/v1/sandboxes/...) needs the service credential that
     * workers (refMintToken) or the host (hostToken) hold. A service with neither, such as
     * the unconfigured direct entry point, has its named sandbox checkouts off.
     */
    const requireSandboxRouteAuth = (req) => {
        if (!options.refMintToken && !options.hostToken) {
            throw new ServiceError(403, "HOST_AUTH_DISABLED", "named sandbox checkouts are off: no refMintToken or hostToken is configured");
        }
        if (!tokenMatches(req, options.refMintToken) && !tokenMatches(req, options.hostToken)) {
            throw new ServiceError(403, "HOST_AUTH_REQUIRED", "named sandbox routes need refMintToken or hostToken");
        }
    };

    /**
     * The writer lease check before a named checkout is released or discarded. With a
     * configured hasActiveWriterLease, only an exact `false` lets the removal go on; an
     * error or any other answer refuses it, and nothing is removed.
     */
    async function namedWriterLeaseHeld(checkoutRef) {
        if (typeof options.hasActiveWriterLease !== "function" || !checkoutRef) return false;
        let answer;
        try {
            answer = await options.hasActiveWriterLease(checkoutRef);
        } catch (error) {
            throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `the writer lease check failed (${errorCode(error)}); nothing was removed`);
        }
        if (answer === true || answer === false) return answer;
        throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", "the writer lease check gave no yes-or-no answer; nothing was removed");
    }

    const formatOwnerId = (owner) => (owner ? formatSandboxOwnerId(owner) : null);

    /**
     * Mint or retrieve a durable opaque sourceRef (and checkoutRef for checkouts)
     * keyed by canonical backing identity + generation. Metadata is immutable
     * once minted and persisted only when a new ref is created.
     */
    function mintOpaqueRef(spec) {
        const canonicalRoot = String(spec.backingRootId || backingRootId);
        const rel = String(spec.relativePath ?? "");
        const gen = String(spec.generation ?? "");
        const owner = spec.owner ? { provider: spec.owner.provider, subject: spec.owner.subject } : null;
        const ownerId = formatOwnerId(owner);
        const key = JSON.stringify([spec.kind, canonicalRoot, rel, gen, ownerId ?? ""]);
        const existingPair = refsByKey.get(key);
        if (existingPair) {
            const existingMeta = refsById.get(existingPair.sourceRef);
            if (existingMeta) {
                if (Boolean(existingMeta.readOnly) !== Boolean(spec.readOnly)) {
                    throw new ServiceError(409, "WORKSPACE_MISMATCH", "cannot alter readOnly mode of an existing workspace ref");
                }
                if ((existingMeta.ownerId ?? null) !== ownerId) {
                    throw new ServiceError(409, "WORKSPACE_MISMATCH", "cannot alter owner of an existing workspace ref");
                }
                if (spec.ownerBound && !existingMeta.ownerBound) {
                    existingMeta.ownerBound = true;
                    persist();
                }
            }
            return existingPair;
        }
        if (refsById.size >= maxRefs) {
            throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", "workspace reference table capacity reached");
        }
        if (ownerId) {
            let ownerCount = 0;
            for (const entry of refsById.values()) {
                if (entry.ownerId === ownerId) ownerCount += 1;
            }
            if (ownerCount >= maxRefsPerOwner) {
                throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `per-owner workspace reference limit (${maxRefsPerOwner}) reached`);
            }
        }
        const sourceRef = `src-${randomBytes(12).toString("hex")}`;
        const checkoutRef = spec.kind === "checkout" ? `chk-${randomBytes(12).toString("hex")}` : null;
        const pair = { sourceRef, checkoutRef };
        refsByKey.set(key, pair);

        const meta = {
            ref: pair.sourceRef,
            ...(pair.checkoutRef ? { checkoutRef: pair.checkoutRef } : {}),
            kind: spec.kind,
            rootName: String(spec.rootName || rootName),
            backingRootId: canonicalRoot,
            relativePath: rel,
            readOnly: Boolean(spec.readOnly),
            owner,
            ownerId,
            ...(spec.ownerBound ? { ownerBound: true } : {}),
            ...(gen ? { generation: gen } : {}),
            ...(spec.repo ? { repo: spec.repo } : {}),
            ...(spec.placement ? { placement: spec.placement } : {}),
        };
        refsById.set(pair.sourceRef, meta);
        if (pair.checkoutRef) {
            refsById.set(pair.checkoutRef, { ...meta, ref: pair.checkoutRef });
        }
        persist();
        return pair;
    }

    function mintCheckoutAndMirrorRefs({ checkout, repo, generation, owner }) {
        const checkoutRefs = mintOpaqueRef({
            kind: "checkout",
            rootName,
            backingRootId,
            relativePath: checkout,
            generation,
            readOnly: false,
            owner,
            repo,
        });
        const mirrorRefs = mintOpaqueRef({
            kind: "git-objects",
            rootName,
            backingRootId,
            relativePath: `repos/${repo}.git/objects`,
            readOnly: true,
            owner: null,
            repo,
            placement: {
                relativeToRoot: `repos/${repo}.git/objects`,
                alternatesFromCheckoutObjects: `../../../repos/${repo}.git/objects`,
            },
        });
        return {
            sourceRef: checkoutRefs.sourceRef,
            checkoutRef: checkoutRefs.checkoutRef,
            gitObjectsSourceRef: mirrorRefs.sourceRef,
        };
    }

    function revokeCheckoutRefs({ checkout, generation, owner, sourceRef, checkoutRef } = {}) {
        const ownerId = formatOwnerId(owner ? { provider: owner.provider, subject: owner.subject } : null);
        if (checkout && generation !== undefined) {
            const key = JSON.stringify(["checkout", backingRootId, String(checkout), String(generation ?? ""), ownerId ?? ""]);
            const pair = refsByKey.get(key);
            if (pair) {
                refsByKey.delete(key);
                if (pair.sourceRef) refsById.delete(pair.sourceRef);
                if (pair.checkoutRef) refsById.delete(pair.checkoutRef);
            }
        }
        const idsToDelete = new Set();
        if (sourceRef) idsToDelete.add(sourceRef);
        if (checkoutRef) idsToDelete.add(checkoutRef);
        for (const [id, meta] of refsById.entries()) {
            if (meta?.kind !== "checkout") continue;
            if (idsToDelete.has(id)
                || (checkout && meta.backingRootId === backingRootId && meta.relativePath === checkout
                    && (!generation || meta.generation === generation)
                    && (!ownerId || meta.ownerId === ownerId))) {
                idsToDelete.add(id);
                if (meta.checkoutRef) idsToDelete.add(meta.checkoutRef);
                if (meta.ref) idsToDelete.add(meta.ref);
            }
        }
        for (const id of idsToDelete) refsById.delete(id);
        for (const [k, pair] of refsByKey.entries()) {
            if ((pair?.sourceRef && idsToDelete.has(pair.sourceRef)) || (pair?.checkoutRef && idsToDelete.has(pair.checkoutRef))) {
                refsByKey.delete(k);
            }
        }
    }

    function appendManagedTransientExcludes(target, { heldFd } = {}) {
        if (transientEntryPatterns.length === 0) return;
        let targetFd;
        let gitFd;
        let infoFd;
        let excludeFd;
        try {
            requireProcSelfFd();
            targetFd = heldFd ?? openDirNoFollow(target);
            gitFd = openDirChildNoFollow(targetFd, ".git");
            const infoPath = `${PROC_SELF_FD_DIR}/${gitFd}/info`;
            try {
                infoFd = openDirChildNoFollow(gitFd, "info");
            } catch (err) {
                if (err?.code === "ENOENT") {
                    try {
                        fs.mkdirSync(infoPath, { mode: 0o755 });
                    } catch (mkErr) {
                        if (mkErr?.code !== "EEXIST") throw mkErr;
                    }
                    infoFd = openDirChildNoFollow(gitFd, "info");
                    if (options.cloneUid !== undefined && options.cloneUid !== process.getuid?.()) {
                        try { fs.fchownSync(infoFd, options.cloneUid, options.cloneUid); } catch {}
                    }
                } else {
                    throw err;
                }
            }
            const excludePath = `${PROC_SELF_FD_DIR}/${infoFd}/exclude`;
            let created = false;
            try {
                excludeFd = fs.openSync(
                    excludePath,
                    fs.constants.O_RDWR | fs.constants.O_APPEND | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC,
                );
            } catch (err) {
                if (err?.code === "ENOENT") {
                    excludeFd = fs.openSync(
                        excludePath,
                        fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC,
                        0o644,
                    );
                    created = true;
                } else {
                    throw err;
                }
            }
            const st = fs.fstatSync(excludeFd);
            if (!st.isFile()) {
                emit("clone.exclude.skipped", { target, reason: ".git/info/exclude is not a regular file" });
                return;
            }
            if (st.size > MAX_EXCLUDE_BYTES) {
                emit("clone.exclude.skipped", { target, reason: `.git/info/exclude exceeds size limit (${st.size})` });
                return;
            }
            if (created && options.cloneUid !== undefined && options.cloneUid !== process.getuid?.()) {
                try { fs.fchownSync(excludeFd, options.cloneUid, options.cloneUid); } catch {}
            }
            const existingBuf = readFdAll(excludeFd, MAX_EXCLUDE_BYTES);
            const existingText = existingBuf.toString("utf8");
            const existingLines = new Set(existingText.split(/\r?\n/).map((l) => l.trim()));
            const toAdd = transientEntryPatterns.filter((p) => p && !existingLines.has(p));
            if (toAdd.length > 0) {
                const prefix = existingText.length > 0 && !existingText.endsWith("\n") ? "\n" : "";
                const payload = Buffer.from(`${prefix}${toAdd.join("\n")}\n`, "utf8");
                let written = 0;
                while (written < payload.length) {
                    written += fs.writeSync(excludeFd, payload, written, payload.length - written, null);
                }
            }
        } catch (error) {
            emit("clone.exclude.skipped", {
                target,
                reason: error?.code ? `${error.code}: ${error?.message ?? error}` : String(error?.message ?? error),
            });
        } finally {
            if (excludeFd !== undefined) try { fs.closeSync(excludeFd); } catch {}
            if (infoFd !== undefined) try { fs.closeSync(infoFd); } catch {}
            if (gitFd !== undefined) try { fs.closeSync(gitFd); } catch {}
            if (targetFd !== undefined && targetFd !== heldFd) try { fs.closeSync(targetFd); } catch {}
        }
    }

    function validateCloneAlternatesThroughFd(objectsFd, objectsRealPath, expectedMirrorObjects, { requirePresent = false } = {}) {
        let objInfoFd;
        let altBytes = null;
        try {
            objInfoFd = openDirChildNoFollow(objectsFd, "info");
            altBytes = readRegularFileChildNoFollow(objInfoFd, "alternates", MAX_ALTERNATES_BYTES, { optional: !requirePresent });
        } catch (err) {
            if (!requirePresent && err?.code === "ENOENT") {
                return;
            }
            throw err;
        } finally {
            if (objInfoFd !== undefined) {
                try { fs.closeSync(objInfoFd); } catch {}
            }
        }
        if (altBytes === null) {
            if (requirePresent) {
                throw new Error("clone is missing its Git object alternates dependency");
            }
            return;
        }
        const lines = altBytes.toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (requirePresent && lines.length === 0) {
            throw new Error("clone Git alternates file is empty");
        }
        for (const entry of lines) {
            if (path.isAbsolute(entry) || entry.startsWith("\"")) {
                throw new Error("clone Git alternates must contain only relative entries resolving to service mirror objects");
            }
            let resolved;
            try {
                resolved = fs.realpathSync(path.resolve(objectsRealPath, entry));
            } catch {
                throw new Error("clone Git alternates entry cannot be resolved");
            }
            if (resolved !== expectedMirrorObjects) {
                throw new Error("clone Git alternates names a path other than the service mirror objects");
            }
        }
    }

    /**
     * Prepare a private, service-authored git directory for safe read-only git
     * commands against a session-writable clone, run `fn`, and always delete the
     * private directory afterwards.
     *
     * `mode === "head"` (attach/describe) prepares only HEAD, refs, packed-refs,
     * minimal config, and verified objects alternates so valid split-index clones
     * attach without index inspection restrictions.
     * `mode === "inspect"` (removal/release cleanliness) additionally checks for
     * split index and copies `index` and regular `.git/info/exclude`.
     * `collect(gitDirFd, topEntries)`, when given, reads more of the clone's .git
     * through the held descriptor before the descriptors close.
     */
    async function withPrivateGitDir(target, fn, { mode = "inspect", expectedMirrorObjects = null, requireAlternates = false, heldFd, collect = null } = {}) {
        requireProcSelfFd();
        const bound = heldFd !== undefined;
        const isInspect = mode === "inspect";
        const privateBase = fs.mkdtempSync(path.join(os.tmpdir(), "repo-service-inspect-"));
        const privateHome = path.join(privateBase, "home");
        const privateGitDir = path.join(privateBase, "git");
        let targetFd;
        let gitDirFd;
        let objectsFd;
        let excludeInfoFd;
        try {
            fs.mkdirSync(privateHome, { mode: 0o700 });
            fs.mkdirSync(privateGitDir, { mode: 0o700 });

            targetFd = bound ? heldFd : openDirNoFollow(target);
            gitDirFd = openDirChildNoFollow(targetFd, ".git");

            const topEntries = fs.readdirSync(`${PROC_SELF_FD_DIR}/${gitDirFd}`);
            for (const entry of topEntries) {
                if (isInspect && entry.startsWith("sharedindex.")) {
                    throw new Error("split index is not supported for safe inspection");
                }
                if (entry === "commondir") {
                    throw new Error("linked worktree (commondir) is not supported for safe inspection");
                }
            }
            if (typeof collect === "function") collect(gitDirFd, topEntries);

            const cloneConfigBytes = readRegularFileChildNoFollow(gitDirFd, "config", MAX_CLONE_CONFIG_BYTES);
            const cloneConfigCopy = path.join(privateBase, "clone-config");
            fs.writeFileSync(cloneConfigCopy, cloneConfigBytes, { mode: 0o600 });
            chownTreeIfNeeded(privateBase, options.cloneUid);

            const env = minimalCloneGitEnv(privateHome);
            const rawConfigOut = await runGit(
                ["config", "--no-includes", "--file", cloneConfigCopy, "--null", "--list"],
                { uid: options.cloneUid, env, cwd: privateHome, timeoutMs: INSPECT_TIMEOUT_MS },
            );
            fs.rmSync(cloneConfigCopy, { force: true });

            const minimalConfig = buildMinimalPrivateConfig(rawConfigOut, { allowSplitIndex: !isInspect });
            fs.writeFileSync(path.join(privateGitDir, "config"), minimalConfig, { mode: 0o600 });

            const headBytes = readRegularFileChildNoFollow(gitDirFd, "HEAD", MAX_HEAD_BYTES);
            fs.writeFileSync(path.join(privateGitDir, "HEAD"), headBytes, { mode: 0o600 });

            if (isInspect) {
                const indexBytes = readRegularFileChildNoFollow(gitDirFd, "index", MAX_INDEX_BYTES, { optional: true });
                if (indexBytes !== null) {
                    fs.writeFileSync(path.join(privateGitDir, "index"), indexBytes, { mode: 0o600 });
                }
            }

            const packedRefsBytes = readRegularFileChildNoFollow(gitDirFd, "packed-refs", MAX_PACKED_REFS_BYTES, { optional: true });
            if (packedRefsBytes !== null) {
                fs.writeFileSync(path.join(privateGitDir, "packed-refs"), packedRefsBytes, { mode: 0o600 });
            }

            const refsFd = openDirChildNoFollow(gitDirFd, "refs");
            try {
                copyRefsTreeNoFollow(refsFd, path.join(privateGitDir, "refs"));
            } finally {
                fs.closeSync(refsFd);
            }

            if (isInspect) {
                // Copy .git/info/exclude ONLY if both .git/info and exclude are real (never follow links).
                try {
                    excludeInfoFd = openDirChildNoFollow(gitDirFd, "info");
                    const excludeBytes = readRegularFileChildNoFollow(excludeInfoFd, "exclude", MAX_EXCLUDE_BYTES, { optional: true });
                    if (excludeBytes !== null) {
                        fs.mkdirSync(path.join(privateGitDir, "info"), { recursive: true, mode: 0o700 });
                        fs.writeFileSync(path.join(privateGitDir, "info", "exclude"), excludeBytes, { mode: 0o600 });
                    }
                } catch {
                    // Ignore missing/symlinked .git/info or exclude; never follow a link.
                } finally {
                    if (excludeInfoFd !== undefined) {
                        try { fs.closeSync(excludeInfoFd); } catch {}
                        excludeInfoFd = undefined;
                    }
                }
            }

            objectsFd = openDirChildNoFollow(gitDirFd, "objects");
            const objectsRealPath = fs.readlinkSync(`${PROC_SELF_FD_DIR}/${objectsFd}`);
            if (!objectsRealPath || objectsRealPath.includes("\n") || objectsRealPath.includes("\0")) {
                throw new Error("clone objects path is invalid");
            }
            // Validate objects/info/alternates through the held descriptor right before
            // spawning git. Remaining TOCTOU window: a concurrent session process could
            // rewrite the clone's objects/info/alternates between this check and the git
            // subprocess opening objects/; inspection runs no clone commands and exposes
            // only a dirty boolean and commit count, so we do not copy object stores.
            if (expectedMirrorObjects) {
                validateCloneAlternatesThroughFd(objectsFd, objectsRealPath, expectedMirrorObjects, {
                    requirePresent: requireAlternates,
                });
            }
            fs.mkdirSync(path.join(privateGitDir, "objects", "info"), { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(privateGitDir, "objects", "info", "alternates"), `${objectsRealPath}\n`, { mode: 0o600 });

            // Close clone descriptors before spawning git.
            fs.closeSync(objectsFd); objectsFd = undefined;
            fs.closeSync(gitDirFd); gitDirFd = undefined;
            if (!bound) { fs.closeSync(targetFd); targetFd = undefined; }

            chownTreeIfNeeded(privateGitDir, options.cloneUid);
            // Bound: git works in the held folder itself (-C through its descriptor), never its path.
            const worktree = bound
                ? { worktreeArgs: ["-C", heldGitPath(heldFd), "--work-tree=."], inheritFds: heldInheritFds(heldFd) }
                : { worktreeArgs: [`--work-tree=${target}`], inheritFds: undefined };
            return await fn({ gitDir: privateGitDir, homeDir: privateHome, env, ...worktree });
        } finally {
            if (excludeInfoFd !== undefined) try { fs.closeSync(excludeInfoFd); } catch {}
            if (objectsFd !== undefined) try { fs.closeSync(objectsFd); } catch {}
            if (gitDirFd !== undefined) try { fs.closeSync(gitDirFd); } catch {}
            if (targetFd !== undefined && !bound) try { fs.closeSync(targetFd); } catch {}
            fs.rmSync(privateBase, { recursive: true, force: true });
        }
    }

    /**
     * withPrivateGitDir for hosts without /proc/self/fd: the same private,
     * service-authored git directory (minimal config, copied HEAD, refs,
     * packed-refs, index and info/exclude, alternates to the clone's objects),
     * but each part of the clone is read by path: lstat first (no symbolic
     * link, the expected kind), then open and fstat, refused unless both name
     * the same file. A swap of a parent folder between the checks can only
     * point a read at another tree, which changes what the inspection reports
     * (branch, commit, dirty, unpushed); git still runs with only the private
     * directory's config, so no command the clone names can run. Its answer
     * only reports: a retained sandbox's release never deletes on it.
     */
    async function withPrivateGitDirByPath(target, fn, { mode = "inspect", expectedMirrorObjects = null, requireAlternates = false } = {}) {
        const isInspect = mode === "inspect";
        const privateBase = fs.mkdtempSync(path.join(os.tmpdir(), "repo-service-inspect-"));
        const privateHome = path.join(privateBase, "home");
        const privateGitDir = path.join(privateBase, "git");
        try {
            fs.mkdirSync(privateHome, { mode: 0o700 });
            fs.mkdirSync(privateGitDir, { mode: 0o700 });

            lstatNoFollowByPath(target, "dir");
            const gitDir = path.join(target, ".git");
            lstatNoFollowByPath(gitDir, "dir");

            const topEntries = fs.readdirSync(gitDir);
            for (const entry of topEntries) {
                if (isInspect && entry.startsWith("sharedindex.")) {
                    throw new Error("split index is not supported for safe inspection");
                }
                if (entry === "commondir") {
                    throw new Error("linked worktree (commondir) is not supported for safe inspection");
                }
            }

            const cloneConfigBytes = readRegularFileByPath(path.join(gitDir, "config"), MAX_CLONE_CONFIG_BYTES);
            const cloneConfigCopy = path.join(privateBase, "clone-config");
            fs.writeFileSync(cloneConfigCopy, cloneConfigBytes, { mode: 0o600 });
            chownTreeIfNeeded(privateBase, options.cloneUid);

            const env = minimalCloneGitEnv(privateHome);
            const rawConfigOut = await runGit(
                ["config", "--no-includes", "--file", cloneConfigCopy, "--null", "--list"],
                { uid: options.cloneUid, env, cwd: privateHome, timeoutMs: INSPECT_TIMEOUT_MS },
            );
            fs.rmSync(cloneConfigCopy, { force: true });

            const minimalConfig = buildMinimalPrivateConfig(rawConfigOut, { allowSplitIndex: !isInspect });
            fs.writeFileSync(path.join(privateGitDir, "config"), minimalConfig, { mode: 0o600 });

            const headBytes = readRegularFileByPath(path.join(gitDir, "HEAD"), MAX_HEAD_BYTES);
            fs.writeFileSync(path.join(privateGitDir, "HEAD"), headBytes, { mode: 0o600 });

            if (isInspect) {
                const indexBytes = readRegularFileByPath(path.join(gitDir, "index"), MAX_INDEX_BYTES, { optional: true });
                if (indexBytes !== null) {
                    fs.writeFileSync(path.join(privateGitDir, "index"), indexBytes, { mode: 0o600 });
                }
            }

            const packedRefsBytes = readRegularFileByPath(path.join(gitDir, "packed-refs"), MAX_PACKED_REFS_BYTES, { optional: true });
            if (packedRefsBytes !== null) {
                fs.writeFileSync(path.join(privateGitDir, "packed-refs"), packedRefsBytes, { mode: 0o600 });
            }

            copyRefsTreeByPath(path.join(gitDir, "refs"), path.join(privateGitDir, "refs"));

            if (isInspect) {
                // Copy .git/info/exclude ONLY if both .git/info and exclude are real (never follow links).
                try {
                    lstatNoFollowByPath(path.join(gitDir, "info"), "dir");
                    const excludeBytes = readRegularFileByPath(path.join(gitDir, "info", "exclude"), MAX_EXCLUDE_BYTES, { optional: true });
                    if (excludeBytes !== null) {
                        fs.mkdirSync(path.join(privateGitDir, "info"), { recursive: true, mode: 0o700 });
                        fs.writeFileSync(path.join(privateGitDir, "info", "exclude"), excludeBytes, { mode: 0o600 });
                    }
                } catch {
                    // Ignore missing/symlinked .git/info or exclude; never follow a link.
                }
            }

            const objectsDir = path.join(gitDir, "objects");
            lstatNoFollowByPath(objectsDir, "dir");
            const objectsRealPath = fs.realpathSync(objectsDir);
            if (!objectsRealPath || objectsRealPath.includes("\n") || objectsRealPath.includes("\0")) {
                throw new Error("clone objects path is invalid");
            }
            if (expectedMirrorObjects) {
                validateCloneAlternatesByPath(objectsDir, objectsRealPath, expectedMirrorObjects, {
                    requirePresent: requireAlternates,
                });
            }
            fs.mkdirSync(path.join(privateGitDir, "objects", "info"), { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(privateGitDir, "objects", "info", "alternates"), `${objectsRealPath}\n`, { mode: 0o600 });

            chownTreeIfNeeded(privateGitDir, options.cloneUid);
            return await fn({ gitDir: privateGitDir, homeDir: privateHome, env });
        } finally {
            fs.rmSync(privateBase, { recursive: true, force: true });
        }
    }

    function validateCloneAlternatesByPath(objectsDir, objectsRealPath, expectedMirrorObjects, { requirePresent = false } = {}) {
        let altBytes = null;
        try {
            lstatNoFollowByPath(path.join(objectsDir, "info"), "dir");
            altBytes = readRegularFileByPath(path.join(objectsDir, "info", "alternates"), MAX_ALTERNATES_BYTES, { optional: !requirePresent });
        } catch (err) {
            if (!requirePresent && err?.code === "ENOENT") {
                return;
            }
            throw err;
        }
        if (altBytes === null) {
            if (requirePresent) {
                throw new Error("clone is missing its Git object alternates dependency");
            }
            return;
        }
        const lines = altBytes.toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (requirePresent && lines.length === 0) {
            throw new Error("clone Git alternates file is empty");
        }
        for (const entry of lines) {
            if (path.isAbsolute(entry) || entry.startsWith("\"")) {
                throw new Error("clone Git alternates must contain only relative entries resolving to service mirror objects");
            }
            let resolved;
            try {
                resolved = fs.realpathSync(path.resolve(objectsRealPath, entry));
            } catch {
                throw new Error("clone Git alternates entry cannot be resolved");
            }
            if (resolved !== expectedMirrorObjects) {
                throw new Error("clone Git alternates names a path other than the service mirror objects");
            }
        }
    }

    let sandboxMutationTail = Promise.resolve();
    /** Runs sandbox checkout admissions, reuses and removals one at a time, across every name. */
    function withSandboxMutationLock(fn) {
        const run = sandboxMutationTail.then(fn, fn);
        sandboxMutationTail = run.then(() => undefined, () => undefined);
        return run;
    }

    const errorCode = (error) => error?.code ?? error?.message ?? String(error);

    /**
     * Opens a sandbox checkout's path with no-follow descriptors, the configured
     * root included: the root, "sandboxes", the sandbox's folder and the checkout. { fds, present: true }
     * when every part is a folder; { fds, present: false } when a part is verified
     * absent (ENOENT); { fds, unsafe: true } when a part is a link or not a folder.
     * Any other error is thrown. The caller closes fds.
     */
    function openSandboxCheckoutPath(checkout) {
        const fds = [];
        try {
            fds.push(openDirNoFollow(root));
            for (const segment of checkout.split("/")) {
                try {
                    fds.push(openDirChildNoFollow(fds[fds.length - 1], segment));
                } catch (error) {
                    if (error?.code === "ENOENT") return { fds, present: false };
                    if (error?.code === "ELOOP" || error?.code === "ENOTDIR") return { fds, unsafe: true };
                    throw error;
                }
            }
            return { fds, present: true };
        } catch (error) {
            closeAllFds(fds);
            throw error;
        }
    }

    /**
     * True when another active, preparing or preserved record may hold the folder
     * whose device and inode are `held`. A record whose folder cannot be read counts
     * as holding it unless its absence is verified. The other record is named only in
     * the service's own log, never in an answer.
     */
    function anotherRecordMayHold(held, sandboxId) {
        const others = [];
        for (const [id, record] of sandboxesById) if (id !== sandboxId && record?.checkout) others.push([id, record.checkout]);
        for (const [id, record] of preservedSandboxes) if (id !== sandboxId && record?.checkout) others.push([id, record.checkout]);
        for (const [id, checkout] of others) {
            let detail = null;
            let walk = null;
            try {
                if (!parseSandboxCheckout(checkout)) {
                    detail = "its checkout path is not a sandbox checkout path";
                } else {
                    walk = openSandboxCheckoutPath(checkout);
                    if (walk.unsafe) detail = "a link or a file is on its path";
                    else if (walk.present) {
                        const other = fs.fstatSync(walk.fds[walk.fds.length - 1], { bigint: true });
                        if (other.dev === held.dev && other.ino === held.ino) detail = "it holds the same folder";
                    }
                }
            } catch (error) {
                detail = `its folder cannot be read: ${errorCode(error)}`;
            } finally {
                if (walk) closeAllFds(walk.fds);
            }
            if (detail) {
                emit("sandbox.checkout_gate", { sandboxId, otherSandboxId: id, detail });
                return true;
            }
        }
        return false;
    }

    /**
     * The one gate in front of every sandbox checkout deletion, every reuse of a folder
     * that is already there, and every hand-out of a checkout (refs, a lease, a resolve).
     * Call it under withSandboxMutationLock, or synchronously right before a hand-out.
     * It needs a Linux host; every folder from the root to the checkout a real folder,
     * opened no-follow; the sandboxes folder (the sandbox ID) and the checkout's parent
     * (the repository) telling names apart by case, probed through those descriptors;
     * the checkout's parent the service's own, with no write for others, so that only
     * the service renames entries in it; and no other active, preparing or preserved
     * record holding the same device and inode. Answers
     *   { ok: false, reason, unsafe?, present? }          use, hand out and delete nothing
     *   { ok: true, present: false }                      verified absent: nothing to remove
     *   { ok: true, present: true, fd, owns(), remove() }
     * fd is the held checkout; owns(record) tells whether it is the folder that record
     * made (a record without a recorded identity owns nothing); remove(record) deletes
     * it with write-ahead custody. Always call close(). Answers name no other sandbox.
     */
    function sandboxCheckoutGate(checkout, sandboxId, { withGit = false, claims = true, parentOwned = true } = {}) {
        const refused = (reason, extra = {}) => ({ ok: false, reason, close() {}, ...extra });
        if (process.platform !== "linux") return refused("a host other than Linux cannot verify which folder this is");
        if (!parseSandboxCheckout(checkout)) return refused(`"${checkout}" is not a sandbox checkout path`, { unsafe: true });
        let walk;
        try {
            requireProcSelfFd();
            walk = openSandboxCheckoutPath(checkout);
        } catch (error) {
            return refused(`the checkout path cannot be checked: ${errorCode(error)}`);
        }
        const close = () => closeAllFds(walk.fds);
        const fail = (reason, extra = {}) => {
            close();
            return refused(reason, extra);
        };
        if (walk.unsafe) return fail("a link or a file is on the checkout path", { unsafe: true });
        const [rootFd, sandboxesFd, parentFd, checkoutFd] = walk.fds;
        try {
            // A folder that is not there yet takes its parent's setting.
            for (const fd of parentFd === undefined ? [sandboxesFd ?? rootFd] : [sandboxesFd, parentFd]) {
                if (folderFdIgnoresCase(fd)) return fail("names that differ only in case reach the same folder", { present: walk.present });
            }
        } catch (error) {
            return fail(`case sensitivity cannot be checked: ${errorCode(error)}`, { present: walk.present });
        }
        if (parentOwned && parentFd !== undefined) {
            let owned;
            try {
                owned = parentIsServiceOwned(parentFd);
            } catch (error) {
                return fail(`the sandbox's folder cannot be checked: ${errorCode(error)}`, { present: walk.present });
            }
            if (!owned) return fail("the sandbox's folder is not the service's own, or others can write in it", { present: walk.present });
        }
        if (!walk.present) {
            close();
            return { ok: true, present: false, close() {} };
        }
        if (withGit) {
            try {
                fs.closeSync(openDirChildNoFollow(checkoutFd, ".git"));
            } catch (error) {
                if (error?.code === "ENOENT" || error?.code === "ELOOP" || error?.code === "ENOTDIR") {
                    return fail("the checkout's .git is not a plain folder", { unsafe: true });
                }
                return fail(`the checkout's .git cannot be checked: ${errorCode(error)}`, { present: true });
            }
        }
        let held;
        try {
            held = fs.fstatSync(checkoutFd, { bigint: true });
        } catch (error) {
            return fail(`the checkout cannot be checked: ${errorCode(error)}`, { present: true });
        }
        if (claims) {
            let mayBeHeld;
            try {
                mayBeHeld = anotherRecordMayHold(held, sandboxId);
            } catch (error) {
                return fail(`ownership cannot be checked: ${errorCode(error)}`, { present: true });
            }
            if (mayBeHeld) return fail("another sandbox record may hold the same folder", { present: true });
        }
        const [, idName, repoName] = checkout.split("/");
        const owns = (record) => {
            try {
                return Boolean(record?.checkoutIdentity) && sameRecordedFolder(checkoutFd, record.checkoutIdentity, parentFd);
            } catch {
                return false;
            }
        };
        return {
            ok: true,
            present: true,
            /** The held, checked checkout folder: inspect, reuse and remove only through it. */
            fd: checkoutFd,
            owns,
            /** Deletes the checked folder with write-ahead custody, then the sandbox's folder when empty. */
            async remove(record) {
                if (!owns(record)) {
                    throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", "The folder at the checkout path is not the one this sandbox's service made. Nothing was deleted.");
                }
                await removeWithCustody(record, parentFd, repoName, checkoutFd);
                removeEmptySandboxFolder(sandboxesFd, idName, parentFd);
            },
            close,
        };
    }

    /** True when the folder held as fd is the service's own and no one else can write in it. */
    function parentIsServiceOwned(fd) {
        const st = fs.fstatSync(fd);
        return st.uid === process.getuid?.() && (st.mode & 0o022) === 0;
    }
    function requireServiceOwnedParent(fd) {
        let owned = false;
        try {
            owned = parentIsServiceOwned(fd);
        } catch {
            owned = false;
        }
        if (!owned) {
            throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", "The sandbox's folder is not the service's own, or others can write in it. Nothing was changed; an operator must recover it.");
        }
    }
    const custodyRefused = () => new ServiceError(
        409,
        "WORKSPACE_UNSUPPORTED",
        "A change to this checkout stopped part way and the service cannot prove where its folder is. Nothing more was changed; an operator must recover it.",
    );
    const identityOf = (fd) => {
        const st = fs.fstatSync(fd, { bigint: true });
        return { dev: String(st.dev), ino: String(st.ino) };
    };

    /**
     * True when the folder held as fd is the recorded one: the same inode, on the file
     * system of the folder held as parentFd. The recorded device is not compared, since a
     * remount or a move to another node can change it while the inode stays. A reused
     * inode needs the folder's removal, which only the service does, in a parent that
     * only it can write.
     */
    function sameRecordedFolder(fd, recorded, parentFd) {
        if (!recorded || !/^[0-9]+$/.test(String(recorded.ino ?? ""))) return false;
        const st = fs.fstatSync(fd, { bigint: true });
        const parent = fs.fstatSync(parentFd, { bigint: true });
        return st.isDirectory() && String(st.ino) === String(recorded.ino) && st.dev === parent.dev;
    }

    /** Removes the sandbox's folder when it is empty, through the held descriptors. */
    function removeEmptySandboxFolder(sandboxesFd, idName, parentFd) {
        try {
            if (heldEntryIsSame(sandboxesFd, idName, parentFd)) fs.rmdirSync(`${PROC_SELF_FD_DIR}/${sandboxesFd}/${idName}`);
        } catch {
            // Not empty, or already gone: it stays as it is.
        }
    }

    /**
     * Opens root, "sandboxes" and the sandbox's folder no-follow, as the gate does, and
     * checks that both folders keep names apart that differ only in case; null when one
     * of them is verified absent. Anything it cannot verify refuses (409).
     */
    function openSandboxFolder(sandboxId) {
        const fds = [];
        const refuse = (reason) => new ServiceError(409, "WORKSPACE_UNSUPPORTED", `Sandbox checkouts need plain folders and a case-sensitive file system; here ${reason}. Nothing was deleted.`);
        try {
            fds.push(openDirNoFollow(root));
            for (const name of ["sandboxes", sandboxId]) {
                try {
                    fds.push(openDirChildNoFollow(fds[fds.length - 1], name));
                } catch (error) {
                    if (error?.code === "ENOENT") {
                        closeAllFds(fds);
                        return null;
                    }
                    throw error;
                }
            }
            for (const fd of fds.slice(1)) {
                let ignoresCase;
                try {
                    ignoresCase = folderFdIgnoresCase(fd);
                } catch (error) {
                    throw refuse(`case sensitivity cannot be checked: ${errorCode(error)}`);
                }
                if (ignoresCase) throw refuse("names that differ only in case reach the same folder");
            }
            return fds;
        } catch (error) {
            closeAllFds(fds);
            if (error instanceof ServiceError) throw error;
            if (error?.code === "ELOOP" || error?.code === "ENOTDIR") throw refuse("a link or a file is on the checkout path");
            throw refuse(`the checkout path cannot be checked: ${errorCode(error)}`);
        }
    }

    /** Opens entry `name` of the folder held as dirFd no-follow into `opened`; null when it is verified absent. */
    function openEntry(dirFd, name, opened) {
        try {
            const fd = openDirChildNoFollow(dirFd, name);
            opened.push(fd);
            return fd;
        } catch (error) {
            if (error?.code === "ENOENT") return null;
            throw custodyRefused();
        }
    }

    /**
     * Removes the folder that is entry `name` of the folder held as parentFd and is the
     * folder held as heldFd, with write-ahead custody. The record notes each step before
     * it is taken, and the note is saved: "intent" before the folder is renamed to a fresh
     * private name (without replacing anything), "moved" once that name holds the held
     * folder, and "emptied" before the folder itself goes. If another folder took the name,
     * it is put back untouched and nothing is deleted. resumeRemoval() proves where the
     * folder is after a failure or a restart, and finishes or undoes the step.
     */
    async function removeWithCustody(record, parentFd, name, heldFd) {
        requireServiceOwnedParent(parentFd);
        const destination = `.ps-removing-${randomBytes(8).toString("hex")}`;
        record.removal = { source: name, destination, ...identityOf(heldFd), phase: "intent" };
        record.updatedAt = now();
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla RecordIntent, WriteAhead
        persist();
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla TakeCustody
        renameDirNoReplace(parentFd, name, destination);
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla CheckCustody
        if (!heldEntryIsSame(parentFd, destination, heldFd)) {
            renameDirNoReplace(parentFd, destination, name);
            delete record.removal;
            persist();
            throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", "The checkout changed before it could be removed; nothing was deleted.");
        }
        record.removal.phase = "moved";
        persist();
        await finishRemoval(record, parentFd, heldFd);
    }

    /** From "moved" or "emptied": empties the held folder, saves "emptied", removes it, then the note. */
    async function finishRemoval(record, parentFd, heldFd) {
        const { destination } = record.removal;
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla RemoveContents
        await emptyHeldFolder(heldFd);
        if (!heldEntryIsSame(parentFd, destination, heldFd)) throw custodyRefused();
        if (record.removal.phase !== "emptied") {
            record.removal.phase = "emptied";
            persist();
        }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla FinishRemoval
        fs.rmdirSync(`${PROC_SELF_FD_DIR}/${parentFd}/${destination}`);
        delete record.removal;
        record.updatedAt = now();
        persist();
    }

    /**
     * Settles a removal that stopped part way (record.removal), proving where the folder is
     * by its recorded inode: "intent" with the folder still at its name means the rename
     * did not happen (an empty folder at the private name is the placeholder; it goes), and
     * the note is dropped ("notStarted"); a folder at the private name is finished ("done");
     * "emptied" with nothing at the private name was finished already ("done"). Anything
     * else refuses (409) and changes nothing. Answers "none" without a pending removal.
     */
    async function resumeRemoval(record, sandboxId) {
        const removal = record?.removal;
        if (!removal) return "none";
        if (process.platform !== "linux") {
            throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", "A removal stopped part way; only a Linux host can finish it. Nothing was changed.");
        }
        const known = REMOVING_NAME.test(String(removal.destination))
            && typeof removal.source === "string"
            && (STAGING_NAME.test(removal.source) || SEGMENT.test(removal.source))
            && ["intent", "moved", "emptied"].includes(removal.phase);
        if (!known) throw custodyRefused();
        requireProcSelfFd();
        const fds = openSandboxFolder(sandboxId);
        if (!fds) throw custodyRefused();
        const opened = [];
        try {
            const parentFd = fds[2];
            requireServiceOwnedParent(parentFd);
            const recorded = (fd) => fd !== null && sameRecordedFolder(fd, removal, parentFd);
            const destFd = openEntry(parentFd, removal.destination, opened);
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Locate
            if (removal.phase === "intent" && !recorded(destFd)) {
                if (!recorded(openEntry(parentFd, removal.source, opened))) throw custodyRefused();
                if (destFd !== null) {
                    try {
                        fs.rmdirSync(`${PROC_SELF_FD_DIR}/${parentFd}/${removal.destination}`);
                    } catch {
                        throw custodyRefused();
                    }
                }
                delete record.removal;
                persist();
                return "notStarted";
            }
            if (destFd === null) {
                if (removal.phase !== "emptied") throw custodyRefused();
                delete record.removal;
                persist();
            } else {
                if (!recorded(destFd)) throw custodyRefused();
                if (removal.phase === "intent") {
                    removal.phase = "moved";
                    persist();
                }
                await finishRemoval(record, parentFd, destFd);
            }
            removeEmptySandboxFolder(fds[1], sandboxId, parentFd);
            return "done";
        } finally {
            closeAllFds(opened);
            closeAllFds(fds);
        }
    }

    /**
     * Settles an unfinished checkout (record.staging) after a failure or a restart. A
     * checkout that was moved into place before the record said so ("installing", and the
     * checkout's name holds the recorded inode) is adopted; a staging folder that is still
     * there is removed with custody; a staging folder that is verified absent is forgotten.
     * Anything the service cannot prove refuses (409) and changes nothing.
     */
    async function settleStaging(record, sandboxId) {
        const staging = record?.staging;
        if (!staging) return;
        if (process.platform !== "linux") {
            throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", "Sandbox checkouts need a Linux host; the unfinished checkout is kept.");
        }
        const installing = staging.phase === "installing";
        if (!STAGING_NAME.test(String(staging.name)) || !(installing || staging.phase === undefined || staging.phase === "made")) {
            throw custodyRefused();
        }
        requireProcSelfFd();
        const fds = openSandboxFolder(sandboxId);
        if (!fds) {
            if (installing) throw custodyRefused();
            delete record.staging;
            persist();
            return;
        }
        const opened = [];
        try {
            const parentFd = fds[2];
            requireServiceOwnedParent(parentFd);
            const [, , repoName] = record.checkout.split("/");
            const stagingFd = openEntry(parentFd, staging.name, opened);
            if (installing) {
                const finalFd = openEntry(parentFd, repoName, opened);
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Locate
                if (finalFd !== null && sameRecordedFolder(finalFd, staging, parentFd)) {
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla CompleteMove
                    record.checkoutIdentity = identityOf(finalFd);
                    delete record.staging;
                    record.updatedAt = now();
                    persist();
                    return;
                }
                if (stagingFd === null || !sameRecordedFolder(stagingFd, staging, parentFd)) throw custodyRefused();
                if (finalFd !== null) {
                    // The empty placeholder made for the move goes; anything else stays, and the gate refuses it.
                    try {
                        fs.rmdirSync(`${PROC_SELF_FD_DIR}/${parentFd}/${repoName}`);
                    } catch {
                        // Not empty: not the placeholder.
                    }
                }
                staging.phase = "made";
                persist();
            }
            if (stagingFd === null) {
                delete record.staging;
                persist();
                return;
            }
            if (!sameRecordedFolder(stagingFd, staging, parentFd)) throw custodyRefused();
            await removeWithCustody(record, parentFd, staging.name, stagingFd);
            delete record.staging;
            record.updatedAt = now();
            persist();
            removeEmptySandboxFolder(fds[1], sandboxId, parentFd);
        } finally {
            closeAllFds(opened);
            closeAllFds(fds);
        }
    }

    /**
     * Makes a named sandbox checkout in exclusive, service-owned staging and moves it into
     * place. "sandboxes" and the sandbox's folder are made or opened no-follow, and the
     * sandbox's folder must be the service's own with no write for others. A fresh staging
     * folder is made and recorded before Git writes; Git clones into that held folder
     * through its descriptor, with a deadline. Before the move, record.staging is saved as
     * "installing"; the move replaces nothing; then the checkout's identity is recorded. A
     * failure leaves the record "preparing", with what was made recorded, for
     * settleStaging(). Answers { fd, close() } holding the new checkout.
     */
    async function makeNamedClone(record) {
        const config = repoConfig(record.repo);
        const mirror = await ensureMirror(record.repo);
        const [, idName, repoName] = record.checkout.split("/");
        requireProcSelfFd();
        const fds = [];
        const cloneHome = fs.mkdtempSync(path.join(os.tmpdir(), "repo-service-clone-home-"));
        try {
            fds.push(openDirNoFollow(root));
            // The service keeps "sandboxes" and the sandbox's folder; only the checkout is the session's.
            for (const name of ["sandboxes", idName]) {
                const parentFd = fds[fds.length - 1];
                let made = false;
                try {
                    fs.mkdirSync(`${PROC_SELF_FD_DIR}/${parentFd}/${name}`, { mode: 0o755 });
                    made = true;
                } catch (error) {
                    if (error?.code !== "EEXIST") throw error;
                }
                const fd = openDirChildNoFollow(parentFd, name);
                fds.push(fd);
                if (made && name === idName) fs.fchmodSync(fd, 0o755);
            }
            const idFd = fds[2];
            requireServiceOwnedParent(idFd);
            try {
                fs.lstatSync(`${PROC_SELF_FD_DIR}/${idFd}/${repoName}`);
                throw new ServiceError(409, "CHECKOUT_EXISTS", `${record.checkout} exists but is not a clone this service made`);
            } catch (error) {
                if (error?.code !== "ENOENT") throw error;
            }
            const stagingName = `.ps-staging-${randomBytes(8).toString("hex")}`;
            fs.mkdirSync(`${PROC_SELF_FD_DIR}/${idFd}/${stagingName}`, { mode: 0o755 });
            const stagingFd = openDirChildNoFollow(idFd, stagingName);
            fds.push(stagingFd);
            const made = identityOf(stagingFd);
            record.staging = { name: stagingName, ...made, phase: "made" };
            record.updatedAt = now();
            persist();
            if (options.cloneUid !== undefined && options.cloneUid !== process.getuid?.()) fs.fchownSync(stagingFd, options.cloneUid, options.cloneUid);
            chownTreeIfNeeded(cloneHome, options.cloneUid);
            const cloneEnv = minimalCloneGitEnv(cloneHome);
            const here = heldGitPath(stagingFd);
            const inheritFds = heldInheritFds(stagingFd);
            const run = (args) => runGitHeld(["-C", here, ...args], {
                uid: options.cloneUid,
                env: cloneEnv,
                timeoutMs: namedCloneTimeoutMs,
                ...(inheritFds ? { inheritFds } : {}),
            });
            const uploadPack = `git -c ${shellQuote(`safe.directory=${mirror}`)} upload-pack`;
            await run(["clone", "-q", "--shared", `--upload-pack=${uploadPack}`, mirror, "."]);
            // Relative alternates keep the clone valid at its final path on every pod.
            const finalObjects = path.join(root, record.checkout, ".git", "objects");
            writeFileBelowHeld(stagingFd, [".git", "objects", "info"], "alternates", `${path.relative(finalObjects, path.join(mirror, "objects"))}\n`, options.cloneUid);
            await run(["remote", "set-url", "origin", config.remote]);
            if (options.credentialHelper) {
                await run(["config", "credential.helper", ""]);
                await run(["config", "--add", "credential.helper", options.credentialHelper]);
                await run(["config", "credential.useHttpPath", "true"]);
            }
            record.staging.phase = "installing";
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla WriteAhead
            persist();
            try {
                renameDirNoReplace(idFd, stagingName, repoName);
            } catch (error) {
                if (error?.code !== "EEXIST") throw error;
                record.staging.phase = "made";
                persist();
                throw new ServiceError(409, "CHECKOUT_EXISTS", `${record.checkout} exists but is not a clone this service made`);
            }
            if (!heldEntryIsSame(idFd, repoName, stagingFd)) throw custodyRefused();
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla CompleteMove
            record.checkoutIdentity = made;
            delete record.staging;
            record.updatedAt = now();
            persist();
            const held = fds.pop();
            closeAllFds(fds);
            return { fd: held, close: () => closeAllFds([held]) };
        } catch (error) {
            closeAllFds(fds);
            throw error;
        } finally {
            fs.rmSync(cloneHome, { recursive: true, force: true });
        }
    }

    /**
     * Why the record's checkout may not be handed out now (refs, a lease, a resolve), or
     * null. Synchronous, so it binds the hand-out that follows it: the record is current,
     * no removal or unfinished checkout is pending, nothing else is making or removing the
     * checkout (`ownMutation`: the caller's own retain holds that mark), and the gate passes
     * for the folder that this record made.
     */
    function handOutRefusal(record, sandboxId, { ownMutation = false } = {}) {
        const refusal = (status, code, message) => ({ status, code, message });
        if (sandboxesById.get(sandboxId) !== record) return refusal(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" changed while it was checked`);
        if (record.removal || record.staging || (!ownMutation && busy.has(record.checkout))) {
            return refusal(409, "WORKSPACE_UNSUPPORTED", "A change to this checkout is pending. Nothing was handed out.");
        }
        const gate = sandboxCheckoutGate(record.checkout, sandboxId, { withGit: true });
        try {
            if (gate.unsafe || (gate.ok && !gate.present)) {
                return refusal(503, "WORKSPACE_UNAVAILABLE", `${record.checkout} is missing or not a plain checkout directory`);
            }
            if (!gate.ok) {
                return refusal(409, "WORKSPACE_UNSUPPORTED", `Sandbox checkouts need a Linux host, plain folders, a case-sensitive file system, a sandbox folder only the service can write and a folder no other record holds; here ${gate.reason}. Nothing was handed out.`);
            }
            if (!gate.owns(record)) {
                return refusal(409, "WORKSPACE_UNSUPPORTED", record.checkoutIdentity
                    ? "The folder at the checkout path is not the one this sandbox's service made. Nothing was handed out."
                    : "This sandbox's record names no folder identity (an older service made it). Nothing was handed out; an operator must recover it.");
            }
            return null;
        } finally {
            gate.close();
        }
    }
    function requireHandOut(record, sandboxId, options = {}) {
        const refusal = handOutRefusal(record, sandboxId, options);
        if (refusal) throw new ServiceError(refusal.status, refusal.code, refusal.message);
    }

    /**
     * Before refs are handed out for a retained checkout (describe, retain again): the
     * hand-out check, the Git check through the held folder, and the hand-out check
     * again after that await, so the refs that follow are bound to the folder checked.
     */
    async function fenceRetainedCheckout(record, sandboxId, options = {}) {
        requireHandOut(record, sandboxId, options);
        const gate = sandboxCheckoutGate(record.checkout, sandboxId, { withGit: true });
        try {
            if (!gate.ok || !gate.present || !gate.owns(record)) requireHandOut(record, sandboxId, options);
            await verifyGitObjectDependency(record.checkout, record.repo, { heldFd: gate.fd });
        } finally {
            gate.close();
        }
        if (sandboxesById.get(sandboxId) !== record || record.status !== "retained") {
            throw new ServiceError(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" changed while it was checked`);
        }
        requireHandOut(record, sandboxId, options);
    }

    /**
     * Reconciles a "preparing" reservation's checkout, under the service-wide lock:
     * a removal that stopped part way and an unfinished checkout are settled first; a
     * folder at the checkout path is reused only when it is the one this record made and
     * passes the gate and the Git check through the held folder. A failed check keeps it
     * (503); a folder the record did not make is neither reused nor deleted (409, operator
     * recovery). With no folder there, a new one is made.
     */
    async function reconcileNamedCheckout(record, sandboxId) {
        const current = () => {
            if (sandboxesById.get(sandboxId) !== record || record.status !== "preparing") {
                throw new ServiceError(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" changed while it was reconciled`);
            }
        };
        await resumeRemoval(record, sandboxId);
        current();
        await settleStaging(record, sandboxId);
        current();
        const target = path.join(root, record.checkout);
        const gate = sandboxCheckoutGate(record.checkout, sandboxId);
        try {
            if (gate.unsafe) {
                throw new ServiceError(409, "CHECKOUT_UNSAFE", `${record.checkout} parent is not a plain folder`);
            }
            if (!gate.ok) {
                throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", `Sandbox checkouts need a Linux host, plain folders, a case-sensitive file system, a sandbox folder only the service can write and a folder no other record holds; here ${gate.reason}. Nothing was reused or deleted.`);
            }
            if (gate.present) {
                if (!gate.owns(record)) {
                    throw new ServiceError(409, "CHECKOUT_EXISTS", `${record.checkout} exists but is not a checkout this reservation made. Nothing was reused or deleted; an operator must recover it.`);
                }
                try {
                    await verifyGitObjectDependency(record.checkout, record.repo, { heldFd: gate.fd });
                } catch {
                    throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `${record.checkout} could not be verified; it is kept. Try again later.`);
                }
                current();
                appendManagedTransientExcludes(target, { heldFd: gate.fd });
                return;
            }
        } finally {
            gate.close();
        }
        const made = await makeNamedClone(record);
        try {
            current();
            await verifyGitObjectDependency(record.checkout, record.repo, { heldFd: made.fd });
            current();
            appendManagedTransientExcludes(target, { heldFd: made.fd });
        } finally {
            made.close();
        }
    }

    /** A preserved or released record as callers see it: without the service's own bookkeeping. */
    const shownPreservation = ({ checkoutIdentity: _identity, removal: _removal, staging: _staging, ...shown }) => shown;

    /**
     * A retain that makes, retries or reconciles a checkout needs the gate's host,
     * path and case conditions; refused with WORKSPACE_UNSUPPORTED otherwise.
     */
    function requireSandboxCheckoutAdmission(checkout) {
        const gate = sandboxCheckoutGate(checkout, null, { claims: false, parentOwned: false });
        gate.close();
        if (!gate.ok) {
            throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", `Sandbox checkouts need a Linux host, plain folders and a case-sensitive file system; here ${gate.reason}.`);
        }
    }

    const checkSandboxOwner = (owner) => {
        if (!owner || typeof owner !== "object" || typeof owner.provider !== "string" || !owner.provider || owner.provider !== owner.provider.trim()
            || typeof owner.subject !== "string" || !owner.subject || owner.subject !== owner.subject.trim()) {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "authenticated sandbox owner (provider and subject) is required");
        }
        const provider = owner.provider;
        const subject = owner.subject;
        if (provider === "system") {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "system sessions cannot own a named sandbox workspace");
        }
        if (provider.includes(":")) {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "sandbox owner provider cannot contain ':'");
        }
        const email = typeof owner.email === "string" && owner.email.trim() ? owner.email.trim() : undefined;
        return { provider, subject, ...(email ? { email } : {}) };
    };

    const sameOwner = (a, b) => Boolean(a && b && a.provider === b.provider && a.subject === b.subject);

    /**
     * Verify a shared clone's separate Git object dependency: EVERY non-empty line
     * in .git/objects/info/alternates must be relative and resolve to this repo's
     * mirror objects directory, and HEAD^{commit} must resolve.
     */
    async function verifyGitObjectDependency(checkout, repo, { heldFd } = {}) {
        const target = path.join(root, checkout);
        if (heldFd === undefined && (!fs.existsSync(target) || !segmentsAreReal(root, checkout))) {
            throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `${checkout} is missing or not a plain checkout directory`);
        }
        let expectedMirrorObjects;
        try {
            expectedMirrorObjects = fs.realpathSync(path.join(mirrorPath(repo), "objects"));
        } catch {
            throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `mirror objects for "${repo}" are unavailable`);
        }
        try {
            await withPrivateGitDir(target, async ({ gitDir, homeDir, env, worktreeArgs, inheritFds }) => {
                const [chdirArgs, workTreeArgs] = worktreeArgs[0] === "-C" ? [worktreeArgs.slice(0, 2), worktreeArgs.slice(2)] : [[], worktreeArgs];
                await runGitHeld(
                    [
                        ...chdirArgs,
                        `--git-dir=${gitDir}`,
                        ...workTreeArgs,
                        "--no-optional-locks",
                        "-c", "core.fsmonitor=false",
                        "-c", "core.attributesFile=/dev/null",
                        "-c", "core.hooksPath=/dev/null",
                        "rev-parse", "-q", "--verify", "HEAD^{commit}",
                    ],
                    { uid: options.cloneUid, env, cwd: homeDir, timeoutMs: INSPECT_TIMEOUT_MS, ...(inheritFds ? { inheritFds } : {}) },
                );
            }, { mode: "head", expectedMirrorObjects, requireAlternates: true, ...(heldFd !== undefined ? { heldFd } : {}) });
        } catch (error) {
            throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `${checkout} cannot resolve HEAD through its Git object store: ${error?.message ?? error}`);
        }
        return true;
    }

    /** Mirror fetch and maintenance: only with the admin token, which workers never get. */
    const requireAdmin = (req) => {
        if (!options.adminToken) throw new ServiceError(403, "ADMIN_DISABLED", "mirror fetch and maintenance are off: no admin token is configured");
        const presented = Buffer.from(String(req?.headers?.authorization ?? "").replace(/^Bearer\s+/i, ""));
        const expected = Buffer.from(options.adminToken);
        if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
            throw new ServiceError(403, "ADMIN_REQUIRED", "this endpoint needs the repo service admin token");
        }
    };

    async function isLive(entry) {
        if (now() - entry.time > entryTtlMs) return false;
        try { return Boolean(await isWorkerAlive(entry.workerNodeId)); } catch { return true; }
    }

    async function liveEntries(checkout) {
        const entries = leases.get(checkout);
        if (!entries) return [];
        const live = [];
        for (const entry of entries.values()) if (await isLive(entry)) live.push(entry);
        return live;
    }

    async function ensureMirror(repo) {
        const config = repoConfig(repo);
        const mirror = mirrorPath(repo);
        if (fs.existsSync(mirror)) return mirror;
        fs.mkdirSync(path.dirname(mirror), { recursive: true });
        await runGit(["init", "-q", "--bare", mirror]);
        for (const [key, value] of [
            ["remote.origin.url", config.upstream ?? config.remote],
            ["remote.origin.fetch", "+refs/heads/*:refs/heads/*"],
            ["gc.auto", "0"],
            ["maintenance.auto", "false"],
            ["gc.pruneExpire", "never"],
        ]) await runGit(["-C", mirror, "config", key, value]);
        await runGit(["-C", mirror, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*"]);
        await runGit(["-C", mirror, "fetch", "-q", "--prune", "origin"]);
        await followUpstreamHead(mirror);
        return mirror;
    }

    /**
     * Points the mirror's HEAD at the upstream's default branch. `git init`
     * names its own default (often master); a clone of a mirror whose HEAD
     * names a missing branch checks out nothing.
     */
    async function followUpstreamHead(mirror) {
        const symref = await runGit(["-C", mirror, "ls-remote", "--symref", "origin", "HEAD"]).catch(() => "");
        const match = /^ref:\s+(refs\/heads\/\S+)\s+HEAD/m.exec(symref);
        if (match) await runGit(["-C", mirror, "symbolic-ref", "HEAD", match[1]]);
    }

    /**
     * One operation per checkout at a time. Two makes of one clone share the
     * work: the second waits, then finds the clone. The pin and unpin of a
     * sandbox wait too, and others wait for them: sub-agents can start
     * together. Only a removal does not wait, and nobody waits for one: the
     * second one is refused with CLONE_BUSY.
     */
    const pinInProgress = (checkout) => ["pin", "unpin"].includes(busy.get(checkout)?.kind);
    async function exclusive(checkout, kind, fn) {
        const current = busy.get(checkout);
        if (current) {
            if (kind !== "remove" && current.kind !== "remove") {
                await current.done;
                return exclusive(checkout, kind, fn);
            }
            throw new ServiceError(409, "CLONE_BUSY", `${checkout} is being ${current.kind === "remove" ? "removed" : "made"}; ask again shortly`);
        }
        let finish;
        busy.set(checkout, { kind, done: new Promise((resolve) => { finish = resolve; }) });
        try {
            return await fn();
        } finally {
            busy.delete(checkout);
            finish();
        }
    }

    /** Clones the mirror into the checkout, as the session uid. The caller keeps the record. */
    async function makeClone(repo, checkout) {
        const config = repoConfig(repo);
        const target = path.join(root, checkout);
        if (fs.existsSync(target)) throw new ServiceError(409, "CHECKOUT_EXISTS", `${checkout} exists but is not a clone this service made`);
        const mirror = await ensureMirror(repo);
        // sessions/<tree> belongs to the session uid, so the clone step (as that uid) can write in it.
        if (options.cloneUid === undefined) fs.mkdirSync(path.dirname(target), { recursive: true });
        else await runAs("mkdir", ["-p", path.dirname(target)], { uid: options.cloneUid });
        // A symlinked sessions/ or sessions/<tree> would put the clone somewhere else.
        if (!segmentsAreReal(root, path.posix.dirname(checkout), { withGit: false })) {
            throw new ServiceError(409, "CHECKOUT_UNSAFE", `${path.posix.dirname(checkout)} is not a plain folder`);
        }
        const cloneHome = fs.mkdtempSync(path.join(os.tmpdir(), "repo-service-clone-home-"));
        chownTreeIfNeeded(cloneHome, options.cloneUid);
        const cloneEnv = minimalCloneGitEnv(cloneHome);
        try {
            // The clone runs as the session uid, but the mirror belongs to the
            // service. Git refuses to read a repository another uid owns
            // ("dubious ownership"), and a -c before `clone` does not reach
            // the upload-pack that reads the mirror. So the exception is given
            // to that upload-pack only, and names only this mirror.
            const uploadPack = `git -c ${shellQuote(`safe.directory=${mirror}`)} upload-pack`;
            await runGit(["clone", "-q", "--shared", `--upload-pack=${uploadPack}`, mirror, target], { uid: options.cloneUid, env: cloneEnv });
            // Relative alternates keep the clone valid at the same path on every pod.
            const objectsDir = path.join(target, ".git", "objects");
            fs.writeFileSync(path.join(objectsDir, "info", "alternates"), `${path.relative(objectsDir, path.join(mirror, "objects"))}\n`);
            await runGit(["-C", target, "remote", "set-url", "origin", config.remote], { uid: options.cloneUid, env: cloneEnv });
            if (options.credentialHelper) {
                // An empty helper first clears every inherited one, URL-scoped
                // ones from a shared HOME included; then only this clone's helper.
                await runGit(["-C", target, "config", "credential.helper", ""], { uid: options.cloneUid, env: cloneEnv });
                await runGit(["-C", target, "config", "--add", "credential.helper", options.credentialHelper], { uid: options.cloneUid, env: cloneEnv });
                await runGit(["-C", target, "config", "credential.useHttpPath", "true"], { uid: options.cloneUid, env: cloneEnv });
            }
        } catch (error) {
            // A half-made clone would refuse every later try (CHECKOUT_EXISTS),
            // and a restore runs without anyone to clean up. The tree folder
            // was checked above, so this removes no link's target.
            await fs.promises.rm(target, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        } finally {
            fs.rmSync(cloneHome, { recursive: true, force: true });
        }
        return target;
    }

    /**
     * The record of a clone just made. After a removal it remembers who used
     * the old clone, so each of them is told once (tellAboutPrevious).
     * `tell` picks those sessions: all of them after a restore; all but the
     * caller when a session made the clone itself and saw the answer.
     */
    function recordNewClone(rootSessionId, repo, checkout, removal, tell) {
        const record = {
            rootSessionId,
            repo,
            generation: `gen-${randomBytes(8).toString("hex")}`,
            createdAt: now(),
            lastUsedAt: now(),
            users: [],
            managedSandboxes: [],
            managedSandboxPins: {},
        };
        if (removal && !removal.recreatedAt) {
            removal.recreatedAt = now();
            record.previous = { removal: publicRemoval(removal), pending: (removal.users ?? []).filter(tell), told: {} };
        }
        clones.set(checkout, record);
        persist();
        return record;
    }

    /**
     * The removal a session has to hear about: on its first attach for a
     * turn after the clone was made again, and again only for a retry of that
     * same turn. A check (set_session_workspace, spawn_agent) tells no one:
     * the turn after it does.
     */
    function tellAboutPrevious(record, sessionId, turnIndex, purpose) {
        const previous = record.previous;
        if (!previous || purpose === "check") return null;
        const turn = Number.isInteger(turnIndex) ? turnIndex : null;
        if (previous.pending.includes(sessionId)) {
            previous.pending = previous.pending.filter((id) => id !== sessionId);
            previous.told[sessionId] = turn;
            return previous.removal;
        }
        if (turn !== null && Object.hasOwn(previous.told, sessionId) && previous.told[sessionId] === turn) return previous.removal;
        return null;
    }

    /**
     * What a clone held when it was removed: its branch, its commit, and work
     * that no remote has. Runs read-only git commands against a private,
     * service-authored git directory as the session uid with a minimal
     * environment so no command named by the clone's config, attributes, or
     * submodules can run inside the repository service pod. Each failure is
     * noted in inspectError; never falls back to running git in the clone's own
     * .git directory. Linux builds the private git directory through
     * /proc/self/fd; other hosts build it by path (withPrivateGitDirByPath).
     *
     * `proof` (the default when Git runs in a held folder, as a named sandbox's
     * release does) also answers whether deleting the checkout loses nothing:
     * `published: true` only when the tree is clean (only the service's own
     * exclude patterns apply; no assume-unchanged or skip-worktree entry; no
     * submodule), there is no stash entry, no linked worktree and no half-done
     * operation, and every ref and a detached HEAD name an object that the
     * service's own mirror (and, for a sandbox repo, its sandbox remote) already
     * holds, and no untracked file exists beyond the service's own transient
     * patterns, whatever ignore rules the checkout carries and whatever its name
     * (the listing is read raw, never trimmed). The checkout's remote-tracking refs
     * prove nothing. Reflogs other than the stash's are not work. A read that fails
     * or cannot be parsed, and any host but Linux, answer `published: false` with
     * the reason in inspectError.
     */
    async function inspectClone(target, repo, { heldFd, proof = heldFd !== undefined } = {}) {
        const facts = { branch: null, head: null };
        const errors = [];
        if (proof && process.platform !== "linux") {
            return { ...facts, published: false, inspectError: "kept: only a Linux host can show that nothing would be lost" };
        }
        let expectedMirrorObjects;
        try {
            if (!repo) throw new Error("repository name is required to verify mirror objects");
            expectedMirrorObjects = fs.realpathSync(path.join(mirrorPath(repo), "objects"));
        } catch (error) {
            errors.push(`prepare: ${String(error?.message ?? error).slice(0, 200)}`);
            return { ...facts, ...(proof ? { published: false } : {}), inspectError: errors.join("; ") };
        }
        let lossless = null;
        let unpublished = null;
        try {
            const prepare = process.platform === "linux" || heldFd !== undefined ? withPrivateGitDir : withPrivateGitDirByPath;
            await prepare(target, async ({ gitDir, homeDir, env, worktreeArgs = [`--work-tree=${target}`], inheritFds }) => {
                const [chdirArgs, workTreeArgs] = worktreeArgs[0] === "-C" ? [worktreeArgs.slice(0, 2), worktreeArgs.slice(2)] : [[], worktreeArgs];
                if (proof) {
                    // The checkout's own info/exclude is local and unpublished: only the service's patterns hide files.
                    fs.mkdirSync(path.join(gitDir, "info"), { recursive: true, mode: 0o755 });
                    fs.writeFileSync(path.join(gitDir, "info", "exclude"), transientEntryPatterns.map((pattern) => `${pattern}\n`).join(""), { mode: 0o644 });
                }
                const baseArgs = [
                    ...chdirArgs,
                    `--git-dir=${gitDir}`,
                    ...workTreeArgs,
                    "--no-optional-locks",
                    ...(proof ? ["--no-replace-objects", "-c", "core.untrackedCache=false", "-c", "core.commitGraph=false"] : []),
                    "-c", "core.fsmonitor=false",
                    "-c", "core.attributesFile=/dev/null",
                    "-c", "core.hooksPath=/dev/null",
                ];
                const git = (args, extra = {}) => runGitHeld([...baseArgs, ...args], {
                    uid: options.cloneUid,
                    env,
                    cwd: homeDir,
                    timeoutMs: INSPECT_TIMEOUT_MS,
                    ...(inheritFds ? { inheritFds } : {}),
                    ...extra,
                });
                facts.branch = (await git(["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "")) || null;
                facts.head = (await git(["rev-parse", "-q", "--verify", "HEAD^{commit}"]).catch(() => "")) || null;
                let hasGitlink = false;
                try {
                    const stageOut = await git(["ls-files", "--stage", "-z"]);
                    hasGitlink = stageOut.split("\0").some((entry) => entry.startsWith("160000 "));
                    if (hasGitlink) {
                        errors.push("submodules not inspected");
                    }
                } catch (error) {
                    errors.push(`submodules: ${String(error?.message ?? error).slice(0, 200)}`);
                }
                try {
                    const statusOut = await git(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=all"]);
                    if (statusOut.length > 0) {
                        facts.dirty = true;
                    } else if (!hasGitlink) {
                        facts.dirty = false;
                    }
                } catch (error) { errors.push(`status: ${String(error?.message ?? error).slice(0, 200)}`); }
                try {
                    facts.unpushedCommits = Number(await git(["rev-list", "--count", "--branches", "--not", "--remotes"]));
                } catch (error) { errors.push(`unpushed: ${String(error?.message ?? error).slice(0, 200)}`); }
                if (proof) {
                    const reasons = [];
                    if (lossless.inProgress.length > 0) reasons.push(`a Git operation is half done (${lossless.inProgress.join(", ")})`);
                    if (lossless.linkedWorktrees) reasons.push("it has linked worktrees");
                    try {
                        const flagged = (await git(["ls-files", "-v", "-z"])).split("\0").filter((entry) => /^(?:[a-z]|S )/.test(entry));
                        if (flagged.length > 0) reasons.push("files are hidden from status (assume-unchanged or skip-worktree)");
                    } catch (error) { errors.push(`index flags: ${String(error?.message ?? error).slice(0, 200)}`); }
                    try {
                        // Every untracked file or folder, whatever ignore rules the checkout carries (an
                        // untracked .gitignore can hide itself and its neighbours from status), less only
                        // the service's own transient patterns: without --exclude-standard no .gitignore,
                        // info/exclude or core.excludesFile applies.
                        // Raw and tagged ("? " per record): a name made only of whitespace is a name.
                        const untracked = untrackedEntries(await git([
                            "ls-files", "--others", "--directory", "--no-empty-directory", "-t", "-z",
                            `--exclude-from=${path.join(gitDir, "info", "exclude")}`,
                        ], { raw: true }));
                        if (untracked.length > 0) {
                            reasons.push(`untracked files beyond the service's transient patterns: ${untracked.slice(0, 5).join(", ")}${untracked.length > 5 ? ` and ${untracked.length - 5} more` : ""}`);
                        }
                    } catch (error) { errors.push(`untracked: ${String(error?.message ?? error).slice(0, 200)}`); }
                    // Last: this narrows the private directory's objects to the trusted stores.
                    try {
                        unpublished = await unpublishedRefs(gitDir, { env, cwd: homeDir }, repo, expectedMirrorObjects, lossless.stashReflog);
                        if (unpublished.length > 0) {
                            reasons.push(`not in the mirror: ${unpublished.slice(0, 10).join(", ")}${unpublished.length > 10 ? ` and ${unpublished.length - 10} more` : ""}`);
                        }
                    } catch (error) { errors.push(`published: ${String(error?.message ?? error).slice(0, 200)}`); }
                    if (reasons.length > 0) errors.push(`kept: ${reasons.join("; ")}`);
                }
            }, {
                mode: "inspect",
                expectedMirrorObjects,
                requireAlternates: false,
                ...(heldFd !== undefined ? { heldFd } : {}),
                ...(proof ? { collect: (gitDirFd, topEntries) => { lossless = readLosslessState(gitDirFd, topEntries); } } : {}),
            });
        } catch (error) {
            errors.push(`prepare: ${String(error?.message ?? error).slice(0, 200)}`);
        }
        if (proof) {
            facts.published = errors.length === 0 && facts.dirty === false && Array.isArray(unpublished) && unpublished.length === 0;
            // The proof, not the remote-tracking refs, says what is unpublished.
            if (facts.published) facts.unpushedCommits = 0;
            if (unpublished?.length) facts.unpublishedRefs = unpublished.slice(0, 50);
        }
        return errors.length > 0 ? { ...facts, inspectError: errors.join("; ") } : facts;
    }

    /**
     * The refs (and a detached HEAD) of a private copy of a checkout's refs whose
     * objects none of the service's trusted stores holds: the repo's mirror and, for a
     * sandbox repo, its sandbox remote. It points the private directory's alternates at
     * those stores alone, so an object that only the checkout has cannot answer. A
     * stash entry is always unpublished. Throws when the refs or the answer cannot be read.
     */
    async function unpublishedRefs(gitDir, { env, cwd }, repo, mirrorObjects, stashReflog) {
        const refs = readCopiedRefs(gitDir);
        const head = parseRefFileValue(fs.readFileSync(path.join(gitDir, "HEAD"), "utf8"), "HEAD");
        const unpublished = [];
        if (refs.has("refs/stash") || stashReflog) unpublished.push("refs/stash");
        const trusted = [mirrorObjects];
        if (repos[repo]?.sandbox && sandboxes) {
            const remoteObjects = path.join(sandboxes.sandboxPath(repo), "objects");
            if (fs.existsSync(remoteObjects)) trusted.push(fs.realpathSync(remoteObjects));
        }
        fs.writeFileSync(path.join(gitDir, "objects", "info", "alternates"), trusted.map((store) => `${store}\n`).join(""));
        const roots = [...refs].filter(([name, value]) => name !== "refs/stash" && value.objectName);
        if (head.objectName) roots.push(["HEAD", head]);
        const objectNames = [...new Set(roots.map(([, value]) => value.objectName))];
        if (objectNames.length === 0) return unpublished;
        const answer = await runGitWithInput(
            [`--git-dir=${gitDir}`, "--no-replace-objects", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
            `${objectNames.join("\n")}\n`,
            { uid: options.cloneUid, env, cwd, timeoutMs: INSPECT_TIMEOUT_MS },
        );
        const lines = answer.split("\n");
        if (lines[lines.length - 1] === "") lines.pop();
        if (lines.length !== objectNames.length) throw new Error("cat-file answered another number of lines than it was asked");
        const held = new Set();
        for (const [index, line] of lines.entries()) {
            const objectName = objectNames[index];
            if (line === `${objectName} missing`) continue;
            if (!/^[0-9a-f]+ (?:commit|tag|tree|blob)$/.test(line) || !line.startsWith(`${objectName} `)) {
                throw new Error("cat-file answered a line it should not");
            }
            held.add(objectName);
        }
        for (const [name, value] of roots) if (!held.has(value.objectName)) unpublished.push(name);
        return unpublished;
    }

    function pruneRemovals() {
        const kept = removals.filter((removal) => now() - removal.removedAt <= removalRecordMs).slice(-10_000);
        const changed = kept.length !== removals.length;
        removals = kept;
        return changed;
    }

    /**
     * Removes a clone: refused while a lease entry is live or through a link.
     * Leaves a removal record and a `clone.removed` log line.
     * `reason`: "idle" (idle cleanup; a session of the tree gets it back by
     * attaching) or "request" (DELETE /v1/clones; it stays removed).
     */
    const hasActiveWriterLease = options.hasActiveWriterLease ?? (async () => false);


    const isWorkerNodeId = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !OWNER_SUBJECT_CONTROL_RE.test(value);

    const sameLeaseId = (stored, presented) => {
        if (typeof stored !== "string" || !stored || typeof presented !== "string") return false;
        const a = Buffer.from(stored);
        const b = Buffer.from(presented);
        return a.length === b.length && timingSafeEqual(a, b);
    };

    /**
     * With options.authenticateWorker (a deployment's per-worker credential check), a named
     * lease call must come from the worker it names. Without it the service credential is the
     * boundary: a holder of refMintToken or hostToken may act for the worker it names.
     */
    async function requireAuthenticatedWorker(req, workerNodeId) {
        if (typeof options.authenticateWorker !== "function") return;
        let proven = null;
        try {
            proven = await options.authenticateWorker(req);
        } catch {
            proven = null;
        }
        if (typeof proven !== "string" || proven !== workerNodeId) {
            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "the request's credential does not prove the worker it names");
        }
    }

    function ensureManagedPinMap(record) {
        if (!record.managedSandboxPins || typeof record.managedSandboxPins !== "object") {
            record.managedSandboxPins = {};
        }
        return record.managedSandboxPins;
    }

    function findManagedPinByRef(record, workspaceRef) {
        if (typeof workspaceRef !== "string" || !workspaceRef) return null;
        const pins = record?.managedSandboxPins;
        if (!pins || typeof pins !== "object") return null;
        for (const [sandboxId, entry] of Object.entries(pins)) {
            if (entry && entry.workspaceRef === workspaceRef) {
                return { sandboxId, workspaceRef: entry.workspaceRef, owner: entry.owner ?? record.managedOwner ?? null };
            }
        }
        return null;
    }

    function isManagedClone(record) {
        const pinCount = record?.managedSandboxPins && typeof record.managedSandboxPins === "object"
            ? Object.keys(record.managedSandboxPins).length
            : 0;
        return pinCount > 0 || (Array.isArray(record?.managedSandboxes) && record.managedSandboxes.length > 0);
    }

    /**
     * Whether a sandbox can have the clone mounted. A turn that only talks describes the folder too, and starts no pod. So a
     * sandbox holds the clone from the moment the host looks the folder up to mount it, until the end of its pod is confirmed: the host says that the sandbox has no pod (`sandboxHasPod` answers exactly `false`), or the sandbox gives the
     * clone back (unpin-sandbox). The time since the last use is no proof, because a pod can run for weeks without a lookup.
     * A sandbox that got the folder a moment ago can be starting, so it holds the clone for `entryTtlMs` in any case.
     */
    async function inUseBySandbox(record) {
        if (!isManagedClone(record)) return false;
        if (now() - record.lastUsedAt <= entryTtlMs) return true;
        const pins = record.managedSandboxPins ?? {};
        const holders = new Set([...Object.keys(pins), ...(record.managedSandboxes ?? [])].filter((id) => pins[id]?.lookedUp !== false));
        for (const sandboxId of holders) {
            const answer = await Promise.resolve().then(() => options.sandboxHasPod?.(sandboxId)).catch(() => undefined);
            if (answer !== false) return true;
        }
        return false;
    }

    function removeClone(checkout, { reason, idleFor }) {
        return exclusive(checkout, "remove", async () => {
            const record = clones.get(checkout);
            if (!record) throw new ServiceError(404, "CLONE_UNKNOWN", `no clone ${checkout}`);
            if (await inUseBySandbox(record)) {
                throw new ServiceError(409, "WORKSPACE_BUSY", `${checkout} is in use by a sandbox; it is free when the pod of the sandbox is gone, and ${Math.ceil(entryTtlMs / 60_000)} minutes after the last use`);
            }
            if (record.checkoutRef && await hasActiveWriterLease(record.checkoutRef)) {
                throw new ServiceError(409, "WORKSPACE_BUSY", `${checkout} has an active writer lease`);
            }
            const live = await liveEntries(checkout);
            if (live.length > 0) {
                throw new ServiceError(409, "CHECKOUT_IN_USE", `${checkout} has ${live.length} live lease entr${live.length === 1 ? "y" : "ies"}`);
            }
            const target = path.join(root, checkout);
            const exists = fs.existsSync(target);
            if (exists && !segmentsAreReal(root, checkout)) {
                throw new ServiceError(409, "CHECKOUT_UNSAFE", `${checkout} or its .git is not a plain folder; refusing to delete through a link`);
            }
            const facts = exists ? await inspectClone(target, record.repo) : { inspectError: "the folder was already gone" };
            await fs.promises.rm(target, { recursive: true, force: true });
            // The tree's folder goes with its last clone. rmdir removes only an
            // empty folder, and segmentsAreReal above checked it is no link.
            try {
                fs.rmdirSync(path.dirname(target));
            } catch (error) {
                if (error?.code !== "ENOTEMPTY" && error?.code !== "EEXIST" && error?.code !== "ENOENT") throw error;
            }
            const removal = {
                checkout,
                rootSessionId: record.rootSessionId,
                repo: record.repo,
                reason,
                createdAt: record.createdAt,
                lastUsedAt: record.lastUsedAt,
                removedAt: now(),
                ...(idleFor !== undefined ? { idleHours: idleHours(idleFor) } : {}),
                ...facts,
                users: record.users ?? [],
            };
            clones.delete(checkout);
            leases.delete(checkout);
            removals.push(removal);
            pruneRemovals();
            persist();
            emit("clone.removed", publicRemoval(removal));
            return removal;
        });
    }

    /** One idle pass: removes every clone that no session has used for idleCloneMs. */
    async function removeIdleClones() {
        const removed = [];
        if (!(idleCloneMs > 0)) return removed;
        for (const [checkout, record] of [...clones]) {
            if (busy.has(checkout)) continue;
            if (await inUseBySandbox(record)) continue;
            if (record.checkoutRef && await hasActiveWriterLease(record.checkoutRef)) continue;
            const idleFor = now() - (record.lastUsedAt ?? record.createdAt ?? now());
            if (idleFor < idleCloneMs) continue;
            if ((await liveEntries(checkout)).length > 0) continue;
            try {
                removed.push(publicRemoval(await removeClone(checkout, { reason: "idle", idleFor })));
            } catch (error) {
                emit("clone.remove_failed", {
                    checkout, rootSessionId: record.rootSessionId, repo: record.repo, reason: "idle",
                    code: error?.code ?? "INTERNAL", message: String(error?.message ?? error),
                });
            }
        }
        if (pruneRemovals()) persist();
        return removed;
    }

    const handlers = {
        async "POST /v1/clones"({ rootSessionId, repo, sessionId }) {
            if (!SEGMENT.test(String(rootSessionId || ""))) throw new ServiceError(400, "BAD_REQUEST", "rootSessionId is required");
            repoConfig(repo);
            const checkout = checkoutFolder(rootSessionId, repo);
            const made = await exclusive(checkout, "make", async () => {
                if (clones.has(checkout)) return { created: false };
                await makeClone(repo, checkout);
                const record = recordNewClone(rootSessionId, repo, checkout, latestRemoval(checkout), (id) => id !== sessionId);
                emit("clone.created", {
                    checkout, rootSessionId, repo,
                    ...(typeof sessionId === "string" ? { sessionId } : {}),
                    ...(record.previous ? { previous: record.previous.removal } : {}),
                });
                return { created: true, ...(record.previous ? { previous: record.previous.removal } : {}) };
            });
            return {
                workspace: { root: rootName, folder: checkout },
                path: path.join(root, checkout),
                ...made,
                ...(idleCloneMs > 0 ? { removedAfterIdleHours: idleHours(idleCloneMs) } : {}),
            };
        },

        async "POST /v1/clones/restore"({ rootSessionId, repo, sessionId }) {
            if (!SEGMENT.test(String(rootSessionId || ""))) throw new ServiceError(400, "BAD_REQUEST", "rootSessionId is required");
            repoConfig(repo);
            const checkout = checkoutFolder(rootSessionId, repo);
            return exclusive(checkout, "make", async () => {
                const answer = { workspace: { root: rootName, folder: checkout }, path: path.join(root, checkout) };
                if (clones.has(checkout)) return { ...answer, restored: false };
                // Only what idle cleanup removed comes back by itself. A clone
                // removed on request stays removed until a session makes it again.
                const removal = latestRemoval(checkout);
                if (!removal || removal.reason !== "idle" || removal.recreatedAt) {
                    throw new ServiceError(404, "NOT_RESTORABLE", `${checkout} was not removed by idle cleanup`);
                }
                await makeClone(repo, checkout);
                recordNewClone(rootSessionId, repo, checkout, removal, () => true);
                emit("clone.restored", {
                    checkout, rootSessionId, repo,
                    ...(typeof sessionId === "string" ? { sessionId } : {}),
                    removedAt: iso(removal.removedAt),
                });
                return { ...answer, restored: true };
            });
        },

        async "GET /v1/clones"(_body, query) {
            const tree = query.get("rootSessionId");
            const mine = (record) => !tree || record.rootSessionId === tree;
            const list = [];
            for (const [checkout, record] of clones) {
                if (!mine(record)) continue;
                const { users: _users, previous, createdAt, lastUsedAt, ...rest } = record;
                const inUse = (await liveEntries(checkout)).length > 0;
                const usedAt = lastUsedAt ?? createdAt;
                list.push({
                    ...rest,
                    workspace: { root: rootName, folder: checkout },
                    createdAt: iso(createdAt),
                    lastUsedAt: iso(usedAt),
                    inUse,
                    // Without a session on it, the clone goes at this time.
                    ...(idleCloneMs > 0 && !inUse ? { removeAfter: iso(usedAt + idleCloneMs) } : {}),
                    ...(previous ? { previous: previous.removal } : {}),
                });
            }
            return {
                clones: list,
                removed: removals.filter(mine).map(publicRemoval),
                ...(idleCloneMs > 0 ? { removedAfterIdleHours: idleHours(idleCloneMs) } : {}),
            };
        },

        async "DELETE /v1/clones"({ rootSessionId, repo }) {
            const removal = await removeClone(checkoutFolder(rootSessionId, repo), { reason: "request" });
            return { deleted: true, removal: publicRemoval(removal) };
        },

        async "POST /v1/refs/mint"({ kind, rootName: reqRootName, relativePath, owner }, _query, req) {
            // Mint accepts refMintToken or hostToken,
            // validates rootName against authorized extraRoots (ignoring worker mount-path differences),
            // walks every component with lstat WITHOUT following symlinks, refuses whole home/Git roots,
            // and enforces owner scoping on per-person home roots.
            requireRefMintAuth(req);
            const normalizedKind = typeof kind === "string" ? kind.trim() : "";
            if (normalizedKind !== "home" && normalizedKind !== "shared" && normalizedKind !== "plain") {
                throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `external ref minting is only permitted for home, shared, or plain roots (not "${normalizedKind}")`);
            }
            const targetRootName = typeof reqRootName === "string" ? reqRootName.trim() : "";
            if (!targetRootName || targetRootName === rootName) {
                throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "Git checkout root cannot be minted through /v1/refs/mint");
            }
            const rootCfg = authorizedExtraRoots.get(targetRootName);
            if (!rootCfg) {
                throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `root "${targetRootName}" is not an authorized extra root on this service`);
            }
            if (rootCfg.kind === "home" && normalizedKind !== "home") {
                throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `per-person root "${targetRootName}" can only mint kind "home"`);
            }
            if (normalizedKind === "home" && rootCfg.kind !== "home") {
                throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `root "${targetRootName}" is not configured as a home root`);
            }

            // Check `.pilotswarm-owner-bound` marker asynchronously with a
            // deadline on every non-home extra root before minting.
            //  - lstat error/timeout -> retryable 503 WORKSPACE_UNAVAILABLE
            //  - invalid (non-regular root-owned) -> 403 WORKSPACE_FORBIDDEN
            //  - nonconforming (uid != 0 or writable) -> ignored with warning on unbound root,
            //    403 WORKSPACE_FORBIDDEN on bound root
            //  - conforming marker without map, or map without conforming marker -> 403 WORKSPACE_FORBIDDEN
            if (rootCfg.kind !== "home") {
                const marker = await inspectRootMarker(rootCfg);
                if (marker.status === "error") {
                    if (!marker.hungAlreadyLogged) {
                        console.error(`[repo-service] UNAVAILABLE root "${targetRootName}": ${OWNER_BOUND_MARKER_FILE} lstat failed (${marker.code}: ${marker.message})`);
                    }
                    throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `root "${targetRootName}" ${OWNER_BOUND_MARKER_FILE} marker check failed (${marker.code})`);
                }
                if (marker.status === "invalid") {
                    console.error(`[repo-service] REFUSING root "${targetRootName}": invalid ${OWNER_BOUND_MARKER_FILE} marker (${marker.reason})`);
                    throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `root "${targetRootName}" has an invalid ${OWNER_BOUND_MARKER_FILE} marker (${marker.reason})`);
                }
                if (marker.status === "nonconforming") {
                    if (rootCfg.ownerFolders) {
                        console.error(`[repo-service] REFUSING root "${targetRootName}": non-conforming ${OWNER_BOUND_MARKER_FILE} marker (${marker.reason})`);
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `root "${targetRootName}" requires a conforming root-owned non-writable ${OWNER_BOUND_MARKER_FILE} marker (${marker.reason})`);
                    }
                    warnNonConformingMarkerOnce(targetRootName, marker);
                } else {
                    clearNonConformingWarning(targetRootName);
                    if (marker.status === "conforming" && !rootCfg.ownerFolders) {
                        console.error(`[repo-service] REFUSING root "${targetRootName}": ${OWNER_BOUND_MARKER_FILE} marker is present but PS_PLAIN_ROOT_OWNERS has no map for this root`);
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `root "${targetRootName}" is owner-bound (${OWNER_BOUND_MARKER_FILE}) but has no owner map configured`);
                    }
                    if (marker.status === "absent" && rootCfg.ownerFolders) {
                        console.error(`[repo-service] REFUSING root "${targetRootName}": PS_PLAIN_ROOT_OWNERS is configured but ${OWNER_BOUND_MARKER_FILE} marker is missing`);
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `root "${targetRootName}" has an owner map configured but is missing ${OWNER_BOUND_MARKER_FILE} marker`);
                    }
                }
            }

            let validatedOwner = null;
            let cleanRel;
            if (rootCfg.ownerFolders) {
                // Verify owner and exact allowed folder BEFORE walking disk so
                // unauthorized callers cannot probe path existence (always 403, never 404).
                validatedOwner = checkSandboxOwner(owner);
                const ownerId = formatSandboxOwnerId(validatedOwner);
                const allowedFolder = Object.prototype.hasOwnProperty.call(rootCfg.ownerFolders, ownerId)
                    ? rootCfg.ownerFolders[ownerId]
                    : null;
                const rawRel = typeof relativePath === "string" ? relativePath : "";
                if (!allowedFolder || rawRel.includes("\0") || rawRel.includes("\\") || rawRel.startsWith("/")) {
                    throw new ServiceError(
                        403,
                        "WORKSPACE_FORBIDDEN",
                        `this folder is not authorized for the owner in root "${targetRootName}"`,
                    );
                }
                const lexicalRel = rawRel.replace(/\/+$/, "");
                if (lexicalRel !== allowedFolder) {
                    throw new ServiceError(
                        403,
                        "WORKSPACE_FORBIDDEN",
                        `this folder is not authorized for the owner in root "${targetRootName}"`,
                    );
                }
                // Validate the owner's fixed allowed folder asynchronously under the
                // same per-root single-in-flight gate and deadline so a hung mount never
                // blocks the event loop or starves `shared` mints.
                cleanRel = await walkOwnerBoundFolderAsync(rootCfg, lexicalRel);
                if (cleanRel !== allowedFolder) {
                    throw new ServiceError(
                        403,
                        "WORKSPACE_FORBIDDEN",
                        `this folder is not authorized for the owner in root "${targetRootName}"`,
                    );
                }
            } else {
                cleanRel = walkPathNoSymlinks(rootCfg.path, String(relativePath ?? ""), {
                    requireSubpath: rootCfg.kind === "home",
                });
                if (rootCfg.kind === "home") {
                    validatedOwner = checkSandboxOwner(owner);
                    const expectedPerson = ownerHomeSegment(owner);
                    const expectedPrefix = `users/${expectedPerson}`;
                    if (cleanRel !== expectedPrefix && !cleanRel.startsWith(`${expectedPrefix}/`)) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `home path "${cleanRel}" is outside the caller's own folder (${expectedPrefix})`);
                    }
                }
            }

            const effectiveKind = rootCfg.kind === "shared" ? "shared" : rootCfg.kind === "home" ? "home" : "plain";
            const pair = mintOpaqueRef({
                kind: effectiveKind,
                rootName: rootCfg.name,
                backingRootId: rootCfg.backingRootId,
                relativePath: cleanRel,
                readOnly: rootCfg.readOnly === true,
                owner: validatedOwner,
                ownerBound: Boolean(rootCfg.ownerFolders),
            });
            return { ok: true, sourceRef: pair.sourceRef, checkoutRef: pair.checkoutRef };
        },

        // `sandboxId` is optional: the sandbox whose pod mounts the folders. Without it, every sandbox that got the clone holds it.
        async "POST /v1/refs/resolve"({ refs, sandboxId }, _query, req) {
            requireHostAuth(req);
            if (!Array.isArray(refs)) {
                throw new ServiceError(400, "BAD_REQUEST", "refs array is required");
            }
            const resolved = {};
            const missing = [];
            let used = false;
            // Inspect owner-bound root markers at most once per root per request
            // (and at most one fs op in flight per root via inspectRootMarker), ONLY for roots
            // with an ownerFolders map or refs minted with ownerBound=true. Unbound `shared`
            // resolution never touches disk. Any transient marker error throws HTTP 503 for
            // the whole resolve batch so AKS consumers treat it as retryable.
            const markerCache = new Map();
            for (const ref of refs) {
                if (typeof ref !== "string" || !ref) continue;
                let entry = refsById.get(ref);
                if (!entry) {
                    missing.push(ref);
                    continue;
                }
                // Defense in depth (AKS blocker c): never resolve a whole home or Git root.
                const rel = String(entry.relativePath ?? "");
                if (
                    (entry.kind === "home" && (!rel || rel === "users" || !rel.startsWith("users/")))
                    || (entry.kind === "checkout" && !parseCheckout(rel) && !parseSandboxCheckout(rel))
                ) {
                    missing.push(ref);
                    continue;
                }
                // A named sandbox checkout ref resolves only to the current, verified checkout of the
                // retained record that holds it, in that record's generation, checked now: never a
                // folder being made or removed, never a preserved record's (bookkeeping only), never
                // a path the gate cannot verify as the record's own folder.
                const sandboxCheckout = entry.kind === "checkout" ? parseSandboxCheckout(rel) : null;
                if (sandboxCheckout) {
                    const active = sandboxesById.get(sandboxCheckout.sandboxId);
                    const holds = active?.status === "retained"
                        && active.checkout === rel
                        && active.generation === entry.generation
                        && (active.sourceRef === ref || active.checkoutRef === ref)
                        && formatOwnerId(active.owner ? { provider: active.owner.provider, subject: active.owner.subject } : null) === (entry.ownerId ?? null);
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla MintRefs
                    if (!holds || handOutRefusal(active, sandboxCheckout.sandboxId)) {
                        missing.push(ref);
                        continue;
                    }
                }
                // Re-check owner-bound plain refs only.
                const extraCfg = entry.rootName ? authorizedExtraRoots.get(entry.rootName) : null;
                const needsOwnerBoundCheck = Boolean(
                    extraCfg && extraCfg.kind !== "home" && (extraCfg.ownerFolders || entry.ownerBound === true),
                );
                if (needsOwnerBoundCheck) {
                    let marker = markerCache.get(extraCfg.name);
                    if (marker === undefined) {
                        marker = await inspectRootMarker(extraCfg);
                        markerCache.set(extraCfg.name, marker);
                    }
                    // Re-read the ref after awaiting; a concurrent release/eviction
                    // must be reported as `missing`, never resolved from a stale copy.
                    entry = refsById.get(ref);
                    if (!entry) {
                        missing.push(ref);
                        continue;
                    }
                    if (marker.status === "error") {
                        if (!marker.hungAlreadyLogged) {
                            console.error(`[repo-service] UNAVAILABLE resolve root "${extraCfg.name}": ${OWNER_BOUND_MARKER_FILE} lstat failed (${marker.code}: ${marker.message})`);
                        }
                        throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `root "${extraCfg.name}" ${OWNER_BOUND_MARKER_FILE} marker check failed (${marker.code})`);
                    }
                    const currentRel = String(entry.relativePath ?? "");
                    const entryOwnerId = entry.ownerId ?? (entry.owner ? formatSandboxOwnerId(entry.owner) : null);
                    const allowed = extraCfg.ownerFolders && entryOwnerId && Object.prototype.hasOwnProperty.call(extraCfg.ownerFolders, entryOwnerId)
                        ? extraCfg.ownerFolders[entryOwnerId]
                        : null;
                    if (marker.status !== "conforming" || !allowed || currentRel !== allowed) {
                        missing.push(ref);
                        continue;
                    }
                }
                // A lookup is a use of a session clone: the sandbox provider asks before it runs a command.
                const clone = entry.kind === "checkout" ? clones.get(rel) : null;
                if (clone && clone.generation === entry.generation) {
                    clone.lastUsedAt = now();
                    const pins = clone.managedSandboxPins ?? {};
                    for (const id of typeof sandboxId === "string" && Object.hasOwn(pins, sandboxId) ? [sandboxId] : Object.keys(pins)) pins[id].lookedUp = true;
                    used = true;
                }
                resolved[ref] = {
                    ...entry,
                    owner: entry.owner ? { ...entry.owner } : null,
                    ownerId: entry.ownerId ?? (entry.owner ? formatOwnerId(entry.owner) : null),
                };
            }
            if (used) persist();
            return { ok: true, resolved, missing };
        },

        async "POST /v1/clones/describe-sandbox"({ checkout, rootSessionId, sandboxId, owner }, _query, req) {
            if (options.refMintToken || options.hostToken) {
                requireRefMintAuth(req);
            }
            const parsed = parseCheckout(checkout);
            if (!parsed) throw new ServiceError(400, "BAD_REQUEST", "checkout must be sessions/<rootSessionId>/<repo>");
            if (!SEGMENT.test(String(sandboxId || ""))) throw new ServiceError(400, "BAD_REQUEST", "sandboxId is required");
            const principal = checkSandboxOwner(owner);
            // Serialize Dedicated pin with exclusive() so no Worker attach can slip in during verification.
            return exclusive(checkout, "pin", async () => {
                const record = clones.get(checkout);
                if (!record) {
                    throw new ServiceError(404, "WORKSPACE_NOT_FOUND", `clone "${checkout}" does not exist`);
                }
                if (record.rootSessionId !== rootSessionId) {
                    throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `checkout "${checkout}" belongs to another session tree`);
                }
                if (record.managedOwner && !sameOwner(record.managedOwner, principal)) {
                    throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `checkout "${checkout}" is bound to another owner`);
                }
                // Refuse to pin a Dedicated clone while any uncontrolled Worker lease is live.
                // A managed Dedicated session's own control-side mount (toolsSandboxKind === "dedicated",
                // same rootSessionId, same owner) is NOT an uncontrolled Worker writer.
                const live = await liveEntries(checkout);
                const nonManagedLive = live.filter((entry) => {
                    if (findManagedPinByRef(record, entry.workspaceRef)) return false;
                    if (
                        entry.toolsSandboxKind === "dedicated"
                        && entry.rootSessionId === rootSessionId
                        && entry.owner
                        && sameOwner(entry.owner, principal)
                    ) {
                        return false;
                    }
                    return true;
                });
                if (nonManagedLive.length > 0) {
                    throw new ServiceError(409, "WORKSPACE_BUSY", `${checkout} has ${nonManagedLive.length} active uncontrolled Worker lease(s); cannot pin for Dedicated sandbox`);
                }
                await verifyGitObjectDependency(checkout, record.repo);
                appendManagedTransientExcludes(path.join(root, checkout));
                const refs = mintCheckoutAndMirrorRefs({
                    checkout,
                    repo: record.repo,
                    generation: record.generation,
                    owner: principal,
                });
                // Mint one workspaceRef per (clone, sandboxId) pin so one sandbox cannot unpin another.
                const pins = ensureManagedPinMap(record);
                let pin = Object.hasOwn(pins, sandboxId) ? pins[sandboxId] : null;
                if (pin) {
                    if (pin.owner && !sameOwner(pin.owner, principal)) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `dedicated sandbox "${sandboxId}" belongs to another owner`);
                    }
                } else {
                    pin = {
                        workspaceRef: `wsref-${randomBytes(12).toString("hex")}`,
                        owner: principal,
                        lookedUp: false,
                    };
                    pins[sandboxId] = pin;
                }
                record.managedSandboxes = Object.keys(pins);
                record.managedOwner = principal;
                delete record.managedWorkspaceRef;
                record.sourceRef = refs.sourceRef;
                record.checkoutRef = refs.checkoutRef;
                record.lastUsedAt = now();
                persist();
                return {
                    ok: true,
                    checkout,
                    repo: record.repo,
                    rootName,
                    generation: record.generation,
                    workspaceRef: pin.workspaceRef,
                    sourceRef: refs.sourceRef,
                    checkoutRef: refs.checkoutRef,
                    gitObjectsSourceRef: refs.gitObjectsSourceRef,
                    ...(transientEntryPatterns.length > 0 ? { transientEntryPatterns } : {}),
                    adopt: repos[record.repo]?.adopt ?? null,
                };
            });
        },

        async "POST /v1/clones/unpin-sandbox"({ checkout, sandboxId, owner, workspaceRef }, _query, req) {
            // Workers hold refMintToken (no hostToken) and authorize Dedicated unpin
            // via the exact per-pin workspaceRef + owner bound to (clone, sandboxId).
            requireRefMintAuth(req);
            const isHostCaller = tokenMatches(req, options.hostToken);
            if (!SEGMENT.test(String(sandboxId || ""))) {
                throw new ServiceError(400, "BAD_REQUEST", "sandboxId is required");
            }
            let targetCheckout = checkout && clones.has(checkout) ? checkout : null;
            let record = targetCheckout ? clones.get(targetCheckout) : null;
            if (!record) {
                for (const [candidateCheckout, candidate] of clones.entries()) {
                    const hasPin = (candidate.managedSandboxPins && Object.hasOwn(candidate.managedSandboxPins, sandboxId))
                        || (Array.isArray(candidate.managedSandboxes) && candidate.managedSandboxes.includes(sandboxId));
                    if (!hasPin) continue;
                    // A sandbox can have used several clones: the reference names one of them.
                    const named = findManagedPinByRef(candidate, workspaceRef)?.sandboxId === sandboxId;
                    if (record && !named) continue;
                    targetCheckout = candidateCheckout;
                    record = candidate;
                    if (named) break;
                }
            }
            if (!record) {
                if (!isHostCaller && !workspaceRef) {
                    throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "workspaceRef and owner are required for worker-scoped Dedicated unpin");
                }
                return { ok: true, unpinned: false };
            }
            return exclusive(targetCheckout, "unpin", async () => {
                const current = clones.get(targetCheckout);
                if (!current) return { ok: true, unpinned: false };
                const pins = ensureManagedPinMap(current);
                const pin = Object.hasOwn(pins, sandboxId) ? pins[sandboxId] : null;
                if (!pin) {
                    if (!isHostCaller && !workspaceRef) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", "workspaceRef and owner are required for worker-scoped Dedicated unpin");
                    }
                    return { ok: true, unpinned: false };
                }
                if (!isHostCaller) {
                    const principal = checkSandboxOwner(owner);
                    if (!pin.owner || !sameOwner(pin.owner, principal)) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `dedicated sandbox "${sandboxId}" belongs to another owner`);
                    }
                    if (typeof workspaceRef !== "string" || !workspaceRef || pin.workspaceRef !== workspaceRef) {
                        throw new ServiceError(409, "WORKSPACE_MISMATCH", `workspaceRef does not match dedicated sandbox "${sandboxId}"`);
                    }
                } else {
                    if (owner && pin.owner && !sameOwner(pin.owner, checkSandboxOwner(owner))) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `dedicated sandbox "${sandboxId}" belongs to another owner`);
                    }
                    if (workspaceRef && pin.workspaceRef !== workspaceRef) {
                        throw new ServiceError(409, "WORKSPACE_MISMATCH", `workspaceRef does not match dedicated sandbox "${sandboxId}"`);
                    }
                }
                // Without a named checkout, the sandbox is released: it gives back every clone that it used.
                for (const held of checkout ? [current] : clones.values()) {
                    const heldPins = held.managedSandboxPins ?? {};
                    if (!Object.hasOwn(heldPins, sandboxId)) continue;
                    if (held !== current && !(pin.owner && heldPins[sandboxId].owner && sameOwner(heldPins[sandboxId].owner, pin.owner))) continue;
                    delete heldPins[sandboxId];
                    held.managedSandboxes = Object.keys(heldPins);
                    // managedOwner stays: it marks a clone that a sandbox could write, for the clone's whole life.
                    if (held.managedSandboxes.length === 0) delete held.managedWorkspaceRef;
                }
                persist();
                return { ok: true, unpinned: true };
            });
        },

        async "POST /v1/sandboxes/retain"({ sandboxId, owner, repo, workingRelativePath, folderSpecs, reservationKey }, _query, req) {
            // Require refMintToken (or hostToken) whenever configured so unauthenticated
            // callers can neither create holds nor read back an existing hold's workspaceRef.
            if (options.refMintToken || options.hostToken) {
                requireRefMintAuth(req);
            }
            if (!SEGMENT.test(String(sandboxId || ""))) {
                throw new ServiceError(400, "BAD_REQUEST", "sandboxId is required");
            }
            const principal = checkSandboxOwner(owner);
            // A released (closed or preserved) sandboxId cannot be silently re-retained.
            if (closedSandboxes.has(sandboxId) || preservedSandboxes.has(sandboxId)) {
                throw new ServiceError(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" was already released and cannot be re-retained`);
            }
            const normalizedRepo = repo === null || repo === undefined || repo === "" ? null : String(repo);
            if (normalizedRepo !== null) repoConfig(normalizedRepo);
            if (normalizedRepo !== null && process.platform !== "linux") {
                // Off Linux the service cannot tie a checkout folder to the record that made it
                // (on a case-insensitive file system another sandbox's checkout can answer to the
                // same name), so it neither makes nor reconciles one: refused before any record or lock.
                throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", "Sandbox checkouts need a Linux host.");
            }
            const checkout = normalizedRepo ? sandboxCheckoutFolder(sandboxId, normalizedRepo) : null;
            if (checkout) requireSandboxCheckoutAdmission(checkout);
            const relSubpath = typeof workingRelativePath === "string" ? workingRelativePath : "";
            const specsList = Array.isArray(folderSpecs) ? folderSpecs : null;
            const resvHash = typeof reservationKey === "string" && reservationKey.trim().length > 0
                ? hashReservationKey(reservationKey.trim())
                : null;
            const lockKey = checkout ?? `sandbox:${sandboxId}`;

            return withSandboxMutationLock(() => exclusive(lockKey, "make", async () => {
                if (closedSandboxes.has(sandboxId) || preservedSandboxes.has(sandboxId)) {
                    throw new ServiceError(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" was already released and cannot be re-retained`);
                }
                if (checkout) requireSandboxCheckoutAdmission(checkout);
                const existing = sandboxesById.get(sandboxId);
                if (existing) {
                    if (!sameOwner(existing.owner, principal)) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `sandbox "${sandboxId}" belongs to another owner`);
                    }
                    if ((existing.repo ?? null) !== normalizedRepo) {
                        throw new ServiceError(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" is already retained for another repository`);
                    }
                    // Never attach a caller's reservationKey to an existing keyless record,
                    // and refuse a mismatched key on a keyed record.
                    if (resvHash) {
                        if (!existing.reservationKeyHash) {
                            throw new ServiceError(409, "WORKSPACE_MISMATCH", `cannot attach reservationKey to existing keyless sandbox "${sandboxId}"`);
                        }
                        if (!reservationKeyMatches(reservationKey.trim(), existing.reservationKeyHash)) {
                            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `reservationKey does not match existing sandbox "${sandboxId}"`);
                        }
                    }
                    if (existing.status !== "retained") {
                        // Reconcile interrupted reservation before admitting members:
                        // a folder found there is untrusted unless this reservation made it.
                        if (existing.checkout) {
                            await reconcileNamedCheckout(existing, sandboxId);
                            requireHandOut(existing, sandboxId, { ownMutation: true });
                            const refs = mintCheckoutAndMirrorRefs({
                                checkout: existing.checkout,
                                repo: existing.repo,
                                generation: existing.generation,
                                owner: existing.owner,
                            });
                            existing.sourceRef = refs.sourceRef;
                            existing.checkoutRef = refs.checkoutRef;
                            existing.gitObjectsSourceRef = refs.gitObjectsSourceRef;
                        }
                        if (specsList) existing.folderSpecs = specsList;
                        if (relSubpath && !existing.workingRelativePath) existing.workingRelativePath = relSubpath;
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla FinishRetain
                        existing.status = "retained";
                        existing.updatedAt = now();
                        persist();
                        emit("sandbox.retained", { sandboxId, repo: existing.repo, checkout: existing.checkout, reconciled: true });
                    } else if (existing.checkout) {
                        await fenceRetainedCheckout(existing, sandboxId, { ownMutation: true });
                        if (!existing.sourceRef || !existing.checkoutRef || !existing.gitObjectsSourceRef) {
                            const refs = mintCheckoutAndMirrorRefs({
                                checkout: existing.checkout,
                                repo: existing.repo,
                                generation: existing.generation,
                                owner: existing.owner,
                            });
                            existing.sourceRef = refs.sourceRef;
                            existing.checkoutRef = refs.checkoutRef;
                            existing.gitObjectsSourceRef = refs.gitObjectsSourceRef;
                            persist();
                        }
                    }
                    return {
                        ok: true,
                        sandboxId,
                        workspaceRef: existing.workspaceRef,
                        checkout: existing.checkout,
                        repo: existing.repo,
                        rootName,
                        generation: existing.generation,
                        workingRelativePath: existing.workingRelativePath ?? "",
                        folderSpecs: existing.folderSpecs ?? null,
                        ...(existing.sourceRef ? { sourceRef: existing.sourceRef } : {}),
                        ...(existing.checkoutRef ? { checkoutRef: existing.checkoutRef } : {}),
                        ...(existing.gitObjectsSourceRef ? { gitObjectsSourceRef: existing.gitObjectsSourceRef } : {}),
                        ...(transientEntryPatterns.length > 0 ? { transientEntryPatterns } : {}),
                        adopt: existing.repo ? (repos[existing.repo]?.adopt ?? null) : null,
                    };
                }

                if (checkout) {
                    // An occupied checkout path is refused before any record can claim it.
                    const gate = sandboxCheckoutGate(checkout, sandboxId, { claims: false, parentOwned: false });
                    try {
                        if (gate.unsafe) {
                            throw new ServiceError(409, "CHECKOUT_UNSAFE", `${checkout} parent is not a plain folder`);
                        }
                        if (!gate.ok) {
                            throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", `Sandbox checkouts need a Linux host, plain folders and a case-sensitive file system; here ${gate.reason}.`);
                        }
                        if (gate.present) {
                            throw new ServiceError(409, "CHECKOUT_EXISTS", `${checkout} exists but is not a clone this service made`);
                        }
                    } finally {
                        gate.close();
                    }
                }

                // Reserve the named ID first in durable state before creating the checkout.
                const workspaceRef = `wsref-${randomBytes(12).toString("hex")}`;
                const generation = `gen-${randomBytes(8).toString("hex")}`;
                const record = {
                    sandboxId,
                    owner: principal,
                    repo: normalizedRepo,
                    checkout,
                    workspaceRef,
                    generation,
                    workingRelativePath: relSubpath,
                    folderSpecs: specsList,
                    ...(resvHash ? { reservationKeyHash: resvHash } : {}),
                    status: "preparing",
                    createdAt: now(),
                    updatedAt: now(),
                };
                sandboxesById.set(sandboxId, record);
                persist();

                if (checkout) {
                    // Made in service-owned staging; a failure leaves the record "preparing", with
                    // what it made recorded, for the guarded reconcile.
                    const made = await makeNamedClone(record);
                    try {
                        await verifyGitObjectDependency(checkout, normalizedRepo, { heldFd: made.fd });
                        appendManagedTransientExcludes(path.join(root, checkout), { heldFd: made.fd });
                    } finally {
                        made.close();
                    }
                    if (sandboxesById.get(sandboxId) !== record || record.status !== "preparing") {
                        throw new ServiceError(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" changed while it was made`);
                    }
                    requireHandOut(record, sandboxId, { ownMutation: true });
                    const refs = mintCheckoutAndMirrorRefs({ checkout, repo: normalizedRepo, generation, owner: principal });
                    record.sourceRef = refs.sourceRef;
                    record.checkoutRef = refs.checkoutRef;
                    record.gitObjectsSourceRef = refs.gitObjectsSourceRef;
                }
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla FinishRetain
                record.status = "retained";
                record.updatedAt = now();
                persist();
                emit("sandbox.retained", { sandboxId, repo: normalizedRepo, checkout });

                return {
                    ok: true,
                    sandboxId,
                    workspaceRef,
                    checkout,
                    repo: normalizedRepo,
                    rootName,
                    generation,
                    workingRelativePath: record.workingRelativePath,
                    folderSpecs: record.folderSpecs,
                    ...(record.sourceRef ? { sourceRef: record.sourceRef } : {}),
                    ...(record.checkoutRef ? { checkoutRef: record.checkoutRef } : {}),
                    ...(record.gitObjectsSourceRef ? { gitObjectsSourceRef: record.gitObjectsSourceRef } : {}),
                    ...(transientEntryPatterns.length > 0 ? { transientEntryPatterns } : {}),
                    adopt: normalizedRepo ? (repos[normalizedRepo]?.adopt ?? null) : null,
                };
            }));
        },

        async "POST /v1/sandboxes/describe"({ sandboxId, owner, workspaceRef }) {
            if (!SEGMENT.test(String(sandboxId || ""))) {
                throw new ServiceError(400, "BAD_REQUEST", "sandboxId is required");
            }
            const principal = checkSandboxOwner(owner);
            // Read, checked and answered under the service-wide lock, so a release or discard
            // cannot end the record between the check and the refs handed out.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla QueueDescribe
            return withSandboxMutationLock(async () => {
                const record = sandboxesById.get(sandboxId);
                if (!record) {
                    throw new ServiceError(404, "WORKSPACE_NOT_FOUND", `named sandbox "${sandboxId}" is not retained here`);
                }
                if (!sameOwner(record.owner, principal)) {
                    throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `sandbox "${sandboxId}" belongs to another owner`);
                }
                if (record.workspaceRef !== workspaceRef) {
                    throw new ServiceError(409, "WORKSPACE_MISMATCH", `workspaceRef does not match retained sandbox "${sandboxId}"`);
                }
                if (record.status !== "retained") {
                    throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `sandbox "${sandboxId}" retention is still in "${record.status}" state`);
                }
                if (record.checkout) {
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla MintRefs
                    await fenceRetainedCheckout(record, sandboxId);
                    if (!record.sourceRef || !record.checkoutRef || !record.gitObjectsSourceRef) {
                        const refs = mintCheckoutAndMirrorRefs({
                            checkout: record.checkout,
                            repo: record.repo,
                            generation: record.generation,
                            owner: record.owner,
                        });
                        record.sourceRef = refs.sourceRef;
                        record.checkoutRef = refs.checkoutRef;
                        record.gitObjectsSourceRef = refs.gitObjectsSourceRef;
                        persist();
                    }
                }
                return {
                    ok: true,
                    sandboxId,
                    workspaceRef: record.workspaceRef,
                    checkout: record.checkout,
                    repo: record.repo,
                    rootName,
                    generation: record.generation,
                    workingRelativePath: record.workingRelativePath ?? "",
                    folderSpecs: record.folderSpecs ?? null,
                    ...(record.sourceRef ? { sourceRef: record.sourceRef } : {}),
                    ...(record.checkoutRef ? { checkoutRef: record.checkoutRef } : {}),
                    ...(record.gitObjectsSourceRef ? { gitObjectsSourceRef: record.gitObjectsSourceRef } : {}),
                    ...(transientEntryPatterns.length > 0 ? { transientEntryPatterns } : {}),
                    adopt: record.repo ? (repos[record.repo]?.adopt ?? null) : null,
                };
            });
        },

        async "POST /v1/sandboxes/release"({ sandboxId, owner, workspaceRef, reconcile, reservationKey }, _query, req) {
            if (!SEGMENT.test(String(sandboxId || ""))) {
                throw new ServiceError(400, "BAD_REQUEST", "sandboxId is required");
            }
            const principal = checkSandboxOwner(owner);
            const missingRef = workspaceRef === undefined || workspaceRef === null || workspaceRef === "";
            const isHostCaller = tokenMatches(req, options.hostToken);
            if (reconcile === true && missingRef) {
                // worker-side reconcile requires refMintToken + matching reservationKey
                // (or hostToken when reconciling a preparing row without a key). Always fails closed when unset.
                if (typeof reservationKey === "string" && reservationKey.trim().length > 0) {
                    requireRefMintAuth(req);
                } else {
                    requireHostAuth(req);
                }
            } else if (options.refMintToken || options.hostToken) {
                // Normal release with workspaceRef is authorized by refMintToken (or hostToken) + exact workspaceRef.
                requireRefMintAuth(req);
            }
            // Owner, status, reservation key and workspace ref: checked here and again under the locks,
            // where an overlapping retain may have finished or a release may have preserved or closed it.
            const replayReleased = () => {
                const preserved = preservedSandboxes.get(sandboxId);
                if (preserved) {
                    if (!sameOwner(preserved.owner, principal)) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `sandbox "${sandboxId}" belongs to another owner`);
                    }
                    return { ok: true, released: false, preserved: true, preservation: shownPreservation(preserved) };
                }
                const closed = closedSandboxes.get(sandboxId);
                if (closed) {
                    if (!sameOwner(closed.owner, principal)) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `sandbox "${sandboxId}" belongs to another owner`);
                    }
                    return { ok: true, released: false, preserved: false };
                }
                return null;
            };
            const authorizeRelease = (rec) => {
                if (!sameOwner(rec.owner, principal)) {
                    throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `sandbox "${sandboxId}" belongs to another owner`);
                }
                // reconcile-by-id without workspaceRef is permitted ONLY for status === "preparing",
                // and requires matching reservationKeyHash for non-host (worker) callers.
                const reconcileById = reconcile === true && missingRef && rec.status === "preparing";
                if (reconcileById) {
                    if (typeof reservationKey === "string" && reservationKey.trim().length > 0) {
                        if (!reservationKeyMatches(reservationKey.trim(), rec.reservationKeyHash)) {
                            throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `reservationKey does not match preparing sandbox "${sandboxId}"`);
                        }
                    } else if (!isHostCaller) {
                        throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `reconcile release of sandbox "${sandboxId}" requires reservationKey`);
                    }
                } else if (rec.workspaceRef !== workspaceRef) {
                    throw new ServiceError(
                        409,
                        "WORKSPACE_MISMATCH",
                        reconcile === true && missingRef
                            ? `reconcile release without workspaceRef is only permitted while sandbox "${sandboxId}" is in "preparing" state (current: "${rec.status}")`
                            : `workspaceRef does not match retained sandbox "${sandboxId}"`,
                    );
                }
            };
            const record = sandboxesById.get(sandboxId);
            if (!record) {
                // Already preserved or cleanly closed -> idempotent answer with preserved info.
                const replay = replayReleased();
                if (replay) return replay;
                // If state was lost while sandboxes/<sandboxId> still exists on disk, refuse rather than silently succeeding.
                const orphanDir = path.join(root, "sandboxes", sandboxId);
                if (fs.existsSync(orphanDir)) {
                    throw new ServiceError(503, "WORKSPACE_UNAVAILABLE", `sandbox "${sandboxId}" folder exists on disk without a service record`);
                }
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla WorkspaceReleaseSandbox
                closedSandboxes.set(sandboxId, {
                    sandboxId,
                    owner: principal,
                    workspaceRef: missingRef ? null : String(workspaceRef),
                    closedAt: iso(now()),
                });
                persist();
                return { ok: true, released: false, preserved: false };
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla QueueReconcile, QueueDuplicate
            authorizeRelease(record);
            const lockKey = record.checkout ?? `sandbox:${sandboxId}`;
            return withSandboxMutationLock(() => exclusive(lockKey, "remove", async () => {
                const current = sandboxesById.get(sandboxId);
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla ReplayRelease
                if (!current) return replayReleased() ?? { ok: true, released: false, preserved: false };
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla ReconcileRelease
                authorizeRelease(current);
                if (current.checkout) {
                    if (current.checkoutRef && await namedWriterLeaseHeld(current.checkoutRef)) {
                        throw new ServiceError(409, "WORKSPACE_BUSY", `${current.checkout} still has an active writer lease`);
                    }
                    const live = await liveEntries(current.checkout);
                    if (live.length > 0) {
                        throw new ServiceError(409, "WORKSPACE_BUSY", `${current.checkout} still has ${live.length} active worker lease(s)`);
                    }
                    const target = path.join(root, current.checkout);
                    const retained = current.status === "retained";
                    const unchanged = () => {
                        if (sandboxesById.get(sandboxId) !== current) {
                            throw new ServiceError(409, "WORKSPACE_MISMATCH", `sandbox "${sandboxId}" changed while it was released`);
                        }
                    };
                    unchanged();
                    // Why a retained checkout is kept without inspection; null when it may be inspected.
                    let keptReason = null;
                    if (current.removal) {
                        // A removal that stopped part way is finished first, on the folder it recorded.
                        try {
                            await resumeRemoval(current, sandboxId);
                        } catch (error) {
                            if (!retained) throw error;
                            keptReason = "a removal stopped part way and the service cannot prove where its folder is";
                        }
                        unchanged();
                    }
                    if (!retained) {
                        // The unfinished checkout this reservation made, and only that, is settled.
                        await settleStaging(current, sandboxId);
                        unchanged();
                    }
                    // Under both locks, for the current checkout: the folder is deleted only through the gate.
                    const gate = keptReason
                        ? { ok: false, close() {} }
                        : sandboxCheckoutGate(current.checkout, sandboxId, { withGit: retained });
                    try {
                        if (!retained) {
                            if (gate.unsafe) {
                                throw new ServiceError(409, "CHECKOUT_UNSAFE", `${current.checkout} or its .git is not a plain folder`);
                            }
                            if (!gate.ok) {
                                throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", `Sandbox checkouts need a Linux host, plain folders, a case-sensitive file system, a sandbox folder only the service can write and a folder no other record holds; here ${gate.reason}. ${current.checkout} of an unfinished reservation is kept.`);
                            }
                            if (gate.present && !gate.owns(current)) {
                                throw new ServiceError(409, "CHECKOUT_EXISTS", `${current.checkout} is not a checkout this reservation made. Nothing was deleted and the reservation is kept; an operator must recover it.`);
                            }
                        } else if (!keptReason && !gate.ok) {
                            keptReason = gate.reason;
                        } else if (!keptReason && gate.present && !gate.owns(current)) {
                            keptReason = current.checkoutIdentity
                                ? "the folder at the checkout path is not the one this sandbox's service made"
                                : "this record names no folder identity (an older service made it)";
                        }
                        let facts;
                        if (keptReason) {
                            // Kept as preserved work with its refs; a tree that cannot be verified is not inspected.
                            facts = { branch: null, head: null, inspectError: `kept, not inspected: ${keptReason}` };
                        } else if (retained && gate.present) {
                            // Git inspects the held folder through its descriptor, the one remove() would delete.
                            facts = await inspectClone(target, current.repo, { heldFd: gate.fd });
                            unchanged();
                        } else if (retained) {
                            // Verified absent through the gate's walk: nothing there to lose.
                            facts = { dirty: false, unpushedCommits: 0, published: true };
                        } else {
                            // A preparing reservation that never finished cloning has no user work to preserve.
                            facts = { dirty: false, unpushedCommits: 0 };
                        }
                        // A retained checkout is deleted only on the inspector's positive proof that
                        // nothing would be lost; anything else, an error or a missing answer, keeps it.
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Inspect
                        const hasUnpublishedWork = retained && facts.published !== true;
                        if (!keptReason && gate.ok && gate.present && !hasUnpublishedWork) {
                            await gate.remove(current);
                            unchanged();
                        }
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Release
                        sandboxesById.delete(sandboxId);
                        leases.delete(current.checkout);
                        if (hasUnpublishedWork) {
                            const preservation = {
                                sandboxId,
                                owner: current.owner,
                                repo: current.repo,
                                checkout: current.checkout,
                                workspaceRef: current.workspaceRef,
                                generation: current.generation,
                                ...(current.sourceRef ? { sourceRef: current.sourceRef } : {}),
                                ...(current.checkoutRef ? { checkoutRef: current.checkoutRef } : {}),
                                ...(current.checkoutIdentity ? { checkoutIdentity: current.checkoutIdentity } : {}),
                                ...(current.removal ? { removal: current.removal } : {}),
                                preservedAt: iso(now()),
                                dirty: facts.dirty === true,
                                unpushedCommits: Number.isInteger(facts.unpushedCommits) ? facts.unpushedCommits : 0,
                                ...(facts.branch ? { branch: facts.branch } : {}),
                                ...(facts.head ? { head: facts.head } : {}),
                                ...(facts.inspectError ? { inspectError: facts.inspectError } : {}),
                            };
                            preservedSandboxes.set(sandboxId, preservation);
                            persist();
                            emit("sandbox.released", {
                                sandboxId,
                                checkout: current.checkout,
                                repo: current.repo,
                                preserved: true,
                            });
                            return { ok: true, released: true, preserved: true, preservation: shownPreservation(preservation), ...facts };
                        }
                        revokeCheckoutRefs(current);
                        closedSandboxes.set(sandboxId, {
                            sandboxId,
                            owner: current.owner,
                            workspaceRef: current.workspaceRef,
                            closedAt: iso(now()),
                        });
                        persist();
                        emit("sandbox.released", {
                            sandboxId,
                            checkout: current.checkout,
                            repo: current.repo,
                            preserved: false,
                        });
                        return { ok: true, released: true, preserved: false, ...facts };
                    } finally {
                        gate.close();
                    }
                }

                sandboxesById.delete(sandboxId);
                closedSandboxes.set(sandboxId, {
                    sandboxId,
                    owner: current.owner,
                    workspaceRef: current.workspaceRef,
                    closedAt: iso(now()),
                });
                persist();
                emit("sandbox.released", { sandboxId, checkout: null, repo: null, preserved: false });
                return { ok: true, released: true, preserved: false };
            }));
        },

        async "POST /v1/sandboxes/preserved"({ owner }, _query, req) {
            // Always require hostToken (fail closed when unset).
            requireHostAuth(req);
            const principal = checkSandboxOwner(owner);
            const list = [];
            for (const entry of preservedSandboxes.values()) {
                if (sameOwner(entry.owner, principal)) list.push(shownPreservation(entry));
            }
            return { ok: true, preserved: list };
        },

        async "POST /v1/sandboxes/preserved/discard"({ sandboxId, owner, confirmDiscard }, _query, req) {
            // Always require hostToken (fail closed when unset).
            requireHostAuth(req);
            if (!SEGMENT.test(String(sandboxId || ""))) {
                throw new ServiceError(400, "BAD_REQUEST", "sandboxId is required");
            }
            if (confirmDiscard !== true) {
                throw new ServiceError(400, "BAD_REQUEST", "confirmDiscard: true is required to discard preserved unpublished work");
            }
            const principal = checkSandboxOwner(owner);
            return withSandboxMutationLock(async () => {
                const entry = preservedSandboxes.get(sandboxId);
                if (!entry) {
                    throw new ServiceError(404, "WORKSPACE_NOT_FOUND", `no preserved sandbox "${sandboxId}"`);
                }
                if (!sameOwner(entry.owner, principal)) {
                    throw new ServiceError(403, "WORKSPACE_FORBIDDEN", `preserved sandbox "${sandboxId}" belongs to another owner`);
                }
                if (await namedWriterLeaseHeld(entry.checkoutRef)) {
                    throw new ServiceError(409, "WORKSPACE_BUSY", `${entry.checkout} still has an active writer lease; nothing was discarded`);
                }
                // A removal that stopped part way is finished first, on the folder it recorded.
                await resumeRemoval(entry, sandboxId);
                if (preservedSandboxes.get(sandboxId) !== entry) {
                    throw new ServiceError(409, "WORKSPACE_MISMATCH", `preserved sandbox "${sandboxId}" changed while it was discarded`);
                }
                // The preserved folder is deleted only through the gate, and only when it is this record's own.
                const gate = sandboxCheckoutGate(entry.checkout, sandboxId);
                try {
                    if (gate.unsafe) {
                        throw new ServiceError(409, "CHECKOUT_UNSAFE", "the checkout path is not a plain folder; nothing was deleted and the record is kept");
                    }
                    if (!gate.ok) {
                        throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", `The service cannot show that the checkout belongs only to this preserved sandbox (${gate.reason}). Nothing was deleted and the record is kept; an operator must recover it.`);
                    }
                    if (gate.present && !gate.owns(entry)) {
                        throw new ServiceError(409, "WORKSPACE_UNSUPPORTED", entry.checkoutIdentity
                            ? "The folder at the checkout path is not the one this preserved sandbox kept. Nothing was deleted and the record is kept; an operator must recover it."
                            : "This preserved record names no folder identity (an older service made it). Nothing was deleted and the record is kept; an operator must recover it.");
                    }
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Inspect
                    if (gate.present) await gate.remove(entry);
                } finally {
                    gate.close();
                }
                revokeCheckoutRefs(entry);
                preservedSandboxes.delete(sandboxId);
                closedSandboxes.set(sandboxId, {
                    sandboxId,
                    owner: entry.owner,
                    workspaceRef: entry.workspaceRef,
                    closedAt: iso(now()),
                    discardedPreserved: true,
                });
                persist();
                emit("sandbox.preserved_discarded", { sandboxId, checkout: entry.checkout, repo: entry.repo });
                return { ok: true, discarded: true };
            });
        },

        async "DELETE /v1/sandboxes/leases"({ checkout, sessionId, workerNodeId, leaseId, terminal }, _query, req) {
            if (!parseSandboxCheckout(checkout)) throw new ServiceError(400, "BAD_REQUEST", "checkout must be sandboxes/<sandboxId>/<repo>");
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla TerminalRelease
            if (terminal === true && leaseId === undefined) {
                // The session ended or left the sandbox: only the trusted host ends its lease
                // without the leaseId, whichever worker holds it. Workers never hold hostToken.
                if (!SEGMENT.test(String(sessionId || ""))) throw new ServiceError(400, "BAD_REQUEST", "sessionId is required");
                if (!tokenMatches(req, options.hostToken)) {
                    throw new ServiceError(403, "HOST_AUTH_REQUIRED", "only the trusted host ends a named lease without its leaseId");
                }
                const held = leases.get(checkout);
                if (!held?.has(sessionId)) return { deleted: false };
                held.delete(sessionId);
                if (held.size === 0) leases.delete(checkout);
                persist();
                return { deleted: true };
            }
            if (!SEGMENT.test(String(sessionId || "")) || !isWorkerNodeId(workerNodeId) || typeof leaseId !== "string" || !leaseId) {
                throw new ServiceError(400, "BAD_REQUEST", "sessionId, workerNodeId and leaseId are required");
            }
            await requireAuthenticatedWorker(req, workerNodeId);
            const entries = leases.get(checkout);
            const entry = entries?.get(sessionId);
            if (!entry) return { deleted: false };
            // Only the exact lease instance ends: a newer attach of this session, on this worker
            // or another, holds another leaseId and stays.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Detach, ApplyDelete, ApplyFirstDetach, EndLease
            if (entry.workerNodeId !== workerNodeId || !sameLeaseId(entry.leaseId, leaseId)) {
                return { deleted: false, reason: "another lease instance holds the entry" };
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla DropGrant, ReleaseSuccessor
            entries.delete(sessionId);
            if (entries.size === 0) leases.delete(checkout);
            persist();
            return { deleted: true };
        },

        async "POST /v1/leases"({ checkout, sessionId, rootSessionId, workerNodeId, turnIndex, purpose, workspaceRef, owner, toolsSandboxKind, epoch, replaces }, _query, req) {
            const parsedSession = parseCheckout(checkout);
            const parsedSandbox = !parsedSession ? parseSandboxCheckout(checkout) : null;
            if (!parsedSession && !parsedSandbox) {
                throw new ServiceError(400, "BAD_REQUEST", "checkout must be sessions/<rootSessionId>/<repo> or sandboxes/<sandboxId>/<repo>");
            }
            if (parsedSandbox) {
                // A named checkout's lease needs the service credential and is held for the worker it
                // proves; it is one instance (leaseId), which only DELETE /v1/sandboxes/leases ends.
                requireSandboxRouteAuth(req);
                if (!SEGMENT.test(String(sessionId || "")) || !isWorkerNodeId(workerNodeId)) {
                    throw new ServiceError(400, "BAD_REQUEST", "sessionId and workerNodeId are required");
                }
                if (turnIndex !== undefined && turnIndex !== null && !(Number.isInteger(turnIndex) && turnIndex >= 0)) {
                    throw new ServiceError(400, "BAD_REQUEST", "turnIndex must be a whole number");
                }
                if (epoch !== undefined && epoch !== null && !(Number.isSafeInteger(epoch) && epoch > 0)) {
                    throw new ServiceError(400, "BAD_REQUEST", "epoch must be a positive whole number");
                }
                if (replaces !== undefined && replaces !== null && !(typeof replaces === "string" && replaces.length > 0 && replaces.length <= 256)) {
                    throw new ServiceError(400, "BAD_REQUEST", "replaces must be the leaseId this attach replaces");
                }
                await requireAuthenticatedWorker(req, workerNodeId);
            }
            while (pinInProgress(checkout)) await busy.get(checkout).done;
            const inProgress = busy.get(checkout);
            if (inProgress) {
                return {
                    ok: false, code: "WORKSPACE_ATTACH_FAILED",
                    message: `${checkout} is being ${inProgress.kind === "remove" ? "removed" : "made"}`,
                    retryAfterMs: 30_000,
                };
            }
            if (parsedSandbox) {
                const sandboxRecord = sandboxesById.get(parsedSandbox.sandboxId);
                if (!sandboxRecord || sandboxRecord.checkout !== checkout) {
                    return { ok: false, code: "WORKSPACE_FOLDER_MISSING", message: `${checkout} is not a retained named sandbox checkout` };
                }
                if (sandboxRecord.status !== "retained") {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `${checkout} is still preparing`, retryAfterMs: 30_000 };
                }
                if (!workspaceRef || workspaceRef !== sandboxRecord.workspaceRef) {
                    return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `${checkout} requires its matching named sandbox workspaceRef` };
                }
                // Verify authenticated owner in addition to workspaceRef.
                if (!owner || typeof owner !== "object" || !sameOwner(sandboxRecord.owner, owner)) {
                    return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `${checkout} belongs to a different owner` };
                }
                const entries = leases.get(checkout) ?? new Map();
                const states = [];
                for (const entry of entries.values()) states.push({ entry, live: await isLive(entry) });
                if (busy.has(checkout) || sandboxesById.get(parsedSandbox.sandboxId) !== sandboxRecord) {
                    return { ok: false, code: "WORKSPACE_ATTACH_FAILED", message: `${checkout} changed while attaching`, retryAfterMs: 30_000 };
                }
                // The folder a Worker would mount passes the hand-out check now, right before the lease.
                const refusedAttach = handOutRefusal(sandboxRecord, parsedSandbox.sandboxId);
                if (refusedAttach) {
                    return {
                        ok: false,
                        code: refusedAttach.code,
                        message: `${checkout} cannot be attached: ${refusedAttach.message}`,
                        ...(refusedAttach.status === 503 ? { retryAfterMs: 30_000 } : {}),
                    };
                }
                const dead = states.filter((s) => !s.live).map((s) => s.entry);
                // The table's map now, not the one read before the awaits; only the exact dead entries go.
                const held = leases.get(checkout) ?? entries;
                // The service orders this session's attaches, never a Worker's clock. It accepts an
                // attach only above the highest epoch it accepted (an attach without one counts as epoch 1),
                // so a repeated or delayed attach is never accepted again, also after a release or a
                // restart. An older turn never takes the lease; the same turn (or no turn) replaces a live
                // lease only by naming its leaseId (compare-and-swap).
                const markKey = `${checkout}\0${sessionId}`;
                const stored = namedLeaseMarks.get(markKey);
                const mark = stored && stored.generation === String(sandboxRecord.generation ?? "") ? stored : { epoch: 0, turn: -1 };
                const proposed = Number.isSafeInteger(epoch) ? epoch : 1;
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla ReplayAcquire, RetryFirst
                if (proposed <= mark.epoch) {
                    return {
                        ok: false, code: "WORKSPACE_ATTACH_FAILED", stale: true, epoch: mark.epoch,
                        message: `${checkout}: an attach at or below epoch ${mark.epoch} of this session is not accepted again`,
                    };
                }
                const mine = held.get(sessionId);
                const mineLive = Boolean(mine) && (states.find((s) => s.entry === mine)?.live ?? true);
                const turn = Number.isInteger(turnIndex) && turnIndex >= 0 ? turnIndex : null;
                if (turn !== null && turn < mark.turn) {
                    return { ok: false, code: "WORKSPACE_ATTACH_FAILED", message: `${checkout} is held by a newer attach of this session` };
                }
                const newerTurn = turn !== null && Number.isInteger(mine?.turnIndex) && turn > mine.turnIndex;
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla AdmitReceipt
                if (mineLive && !newerTurn && !sameLeaseId(mine.leaseId, replaces)) {
                    return {
                        ok: false, code: "WORKSPACE_BUSY",
                        message: `${checkout} is held by another attach of this session's turn; it ends with that attach's release or its Worker`,
                        retryAfterMs: 30_000,
                    };
                }
                // NEVER remove Git lock files in a named sandbox checkout; sandbox tool processes are invisible to worker leases.
                for (const entry of dead) if (held.get(entry.sessionId) === entry) held.delete(entry.sessionId);
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla Attach, NewGrant, AdmitReceipt
                const leaseId = `lease-${randomBytes(16).toString("hex")}`;
                held.set(sessionId, { sessionId, rootSessionId, workerNodeId, turnIndex, leaseId, time: now(), epoch: proposed });
                namedLeaseMarks.set(markKey, {
                    epoch: proposed,
                    turn: turn !== null ? Math.max(mark.turn, turn) : mark.turn,
                    generation: String(sandboxRecord.generation ?? ""),
                    checkout,
                });
                // A mark lives as long as its sandbox record: the marks of a record that is gone, or made
                // again, are dropped.
                for (const [key, old] of namedLeaseMarks) {
                    const owner = parseSandboxCheckout(old.checkout);
                    const live = owner ? sandboxesById.get(owner.sandboxId) : null;
                    if (!live || live.checkout !== old.checkout || String(live.generation ?? "") !== old.generation) namedLeaseMarks.delete(key);
                }
                leases.set(checkout, held);
                sandboxRecord.updatedAt = now();
                persist();
                return {
                    ok: true,
                    leaseId,
                    epoch: proposed,
                    adopt: repos[sandboxRecord.repo]?.adopt ?? null,
                };
            }

            const record = clones.get(checkout);
            if (!record) return { ok: false, code: "WORKSPACE_FOLDER_MISSING", message: `${checkout} is not a session clone` };
            // A clone belongs to one session tree until cleanup deletes it,
            // whether or not the tree holds a live entry (section 5.3).
            if (record.rootSessionId !== rootSessionId) {
                return { ok: false, code: "WORKSPACE_IN_USE", message: `${checkout} belongs to session tree ${record.rootSessionId}` };
            }
            const normalizedOwner = owner && typeof owner === "object"
                && typeof owner.provider === "string" && owner.provider.trim()
                && typeof owner.subject === "string" && owner.subject.trim()
                ? { provider: owner.provider.trim(), subject: owner.subject.trim() }
                : null;
            const controlledDedicatedAttach = toolsSandboxKind === "dedicated"
                && record.rootSessionId === rootSessionId
                && Boolean(normalizedOwner && normalizedOwner.provider !== "system");

            // Once a Dedicated sandbox was given a session clone, refuse uncontrolled Worker attaches for the clone's
            // whole life, also when no sandbox is left: the sandbox can have left git settings that start a program,
            // and git would start it on the Worker. Allow either an active pin's workspaceRef + owner
            // or the session tree's own managed control-side attach (toolsSandboxKind === "dedicated" + same owner).
            if (isManagedClone(record) || record.managedOwner) {
                const matchedPin = findManagedPinByRef(record, workspaceRef);
                if (matchedPin) {
                    if (matchedPin.owner && (!normalizedOwner || !sameOwner(matchedPin.owner, normalizedOwner))) {
                        return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `${checkout} is bound to a different sandbox owner` };
                    }
                } else if (controlledDedicatedAttach) {
                    if (record.managedOwner && !sameOwner(record.managedOwner, normalizedOwner)) {
                        return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `${checkout} is bound to a different sandbox owner` };
                    }
                } else {
                    return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `A sandbox used the clone ${checkout}, so no session on the Worker can use it any more. To keep its work, push it from a session with a Dedicated sandbox. Then delete the clone with remove_session_clone, and make a new one with create_session_clone.` };
                }
            }
            const entries = leases.get(checkout) ?? new Map();
            const states = [];
            for (const entry of entries.values()) states.push({ entry, live: await isLive(entry) });
            // The same for a pin: look at everything again after it.
            if (pinInProgress(checkout)) return handlers["POST /v1/leases"](...arguments);
            // The liveness lookups may have let a removal start: it must not
            // delete the clone under the entry this call is about to add.
            if (busy.has(checkout) || clones.get(checkout) !== record) {
                return { ok: false, code: "WORKSPACE_ATTACH_FAILED", message: `${checkout} changed while attaching`, retryAfterMs: 30_000 };
            }
            const dead = states.filter((s) => !s.live).map((s) => s.entry);
            const anyLive = states.some((s) => s.live);
            let removedLocks = [];
            // Never remove Git locks in a checkout bound to a Dedicated sandbox or holding a managed/writer lease.
            const hasManagedLease = controlledDedicatedAttach
                || states.some((s) => s.entry.toolsSandboxKind === "dedicated" || Boolean(s.entry.workspaceRef));
            const lockSafeForCleanup = !isManagedClone(record)
                && !hasManagedLease
                && !(record.checkoutRef && await hasActiveWriterLease(record.checkoutRef));
            if (lockSafeForCleanup && dead.length > 0 && !anyLive && segmentsAreReal(root, checkout)) {
                removedLocks = removeStaleGitLocks(path.join(root, checkout));
            }
            for (const entry of dead) entries.delete(entry.sessionId);
            // Never replace ANY live untagged Worker lease (from another worker OR the same worker) with a tagged managed attach.
            const existingLive = entries.get(sessionId);
            const existingIsUntagged = Boolean(existingLive && !existingLive.workspaceRef && existingLive.toolsSandboxKind !== "dedicated");
            const incomingIsTagged = Boolean(workspaceRef || toolsSandboxKind === "dedicated");
            if (existingIsUntagged && incomingIsTagged) {
                return {
                    ok: false,
                    code: "WORKSPACE_BUSY",
                    message: `${checkout} still has a live uncontrolled Worker lease from worker ${existingLive.workerNodeId ?? "unknown"}; refusing to overwrite with managed attach`,
                };
            }
            entries.set(sessionId, {
                sessionId,
                rootSessionId,
                workerNodeId,
                turnIndex,
                time: now(),
                ...(workspaceRef ? { workspaceRef } : {}),
                ...(toolsSandboxKind ? { toolsSandboxKind } : {}),
                ...(normalizedOwner ? { owner: normalizedOwner } : {}),
            });
            leases.set(checkout, entries);
            record.lastUsedAt = now();
            record.users = [...(record.users ?? []).filter((id) => id !== sessionId), sessionId].slice(-MAX_CLONE_USERS);
            const recreated = tellAboutPrevious(record, sessionId, turnIndex, purpose);
            persist();
            return {
                ok: true,
                adopt: repos[record.repo]?.adopt ?? null,
                ...(removedLocks.length ? { removedLocks } : {}),
                // The clone was made again after a removal, and this session used the old one.
                ...(recreated ? { recreated } : {}),
            };
        },

        async "DELETE /v1/leases"({ checkout, sessionId, workerNodeId, turnIndex }) {
            // A named sandbox lease ends only through DELETE /v1/sandboxes/leases, with its leaseId.
            if (parseSandboxCheckout(checkout)) return { deleted: false, reason: "a named sandbox lease ends through DELETE /v1/sandboxes/leases" };
            const entries = leases.get(checkout);
            const entry = entries?.get(sessionId);
            if (!entry) return { deleted: false };
            // A release can arrive late, after the session attached on
            // another worker, or again on this one in a newer turn. It must
            // not delete that newer entry: without a live entry, cleanup and
            // stale-lock removal would run under a working session.
            if (workerNodeId !== undefined && entry.workerNodeId !== workerNodeId) {
                return { deleted: false, reason: "another worker holds the entry" };
            }
            if (Number.isInteger(turnIndex) && Number.isInteger(entry.turnIndex) && entry.turnIndex > turnIndex) {
                return { deleted: false, reason: "a newer turn holds the entry" };
            }
            entries.delete(sessionId);
            if (entries.size === 0) leases.delete(checkout);
            // A release is a use: the idle time counts from when the session left.
            const record = clones.get(checkout);
            if (record) record.lastUsedAt = now();
            persist();
            return { deleted: true };
        },

        async "POST /v1/mirrors/fetch"({ repo }, _query, req) {
            requireAdmin(req);
            repoConfig(repo);
            const mirror = await ensureMirror(repo);
            await runGit(["-C", mirror, "fetch", "-q", "--prune", "origin"]);
            return { fetched: true };
        },

        async "POST /v1/maintenance"({ repo, operation }, _query, req) {
            requireAdmin(req);
            repoConfig(repo);
            if (!Object.hasOwn(MAINTENANCE_OPERATIONS, String(operation))) {
                throw new ServiceError(400, "MAINTENANCE_UNKNOWN", `unknown maintenance operation "${operation}"; use one of ${Object.keys(MAINTENANCE_OPERATIONS).join(", ")}`);
            }
            await runGit(["-C", mirrorPath(repo), ...MAINTENANCE_OPERATIONS[operation]]);
            return { ran: operation };
        },

        async "POST /v1/token"({ protocol, host, path: repoPath }) {
            // Only a configured remote gets a token, so a push to any other
            // host cannot carry one out (section 5.4).
            const asked = `${protocol}://${host}/${String(repoPath || "").replace(/^\/+/, "")}`.replace(/\.git$/, "");
            const match = Object.entries(repos).find(([, config]) => {
                try {
                    const url = new URL(config.remote);
                    return `${url.protocol.replace(/:$/, "")}://${url.host}/${url.pathname.replace(/^\/+/, "")}`.replace(/\.git$/, "") === asked;
                } catch { return false; }
            });
            if (!match) return {};
            if (match[1].sandbox) return { username: "x-token", password: mintSandboxToken() };
            if (!options.mintToken) return {};
            const token = await options.mintToken({ repo: match[0], url: match[1].remote });
            return token ? { username: "x-token", password: token } : {};
        },
    };

    /** Mirrors every repo, and makes its sandbox; at start, before the first clone asks. */
    async function prepare() {
        for (const [repo, config] of Object.entries(repos)) {
            const existed = fs.existsSync(mirrorPath(repo));
            const mirror = await ensureMirror(repo);
            if (existed) await followUpstreamHead(mirror);
            if (config?.sandbox) {
                await sandboxes.ensure(repo, mirror);
                await sandboxes.syncFromMirror(repo, mirror);
            }
        }
    }

    /** Fetches every mirror from its upstream, then brings each sandbox's protected branches up to date. */
    async function refresh() {
        for (const [repo, config] of Object.entries(repos)) {
            const mirror = mirrorPath(repo);
            if (!fs.existsSync(mirror)) continue;
            await runGit(["-C", mirror, "fetch", "-q", "--prune", "origin"]);
            if (config?.sandbox) await sandboxes.syncFromMirror(repo, mirror);
        }
    }

    const server = http.createServer(async (req, res) => {
        if (sandboxes && sandboxes.handle(req, res)) return;
        const url = new URL(req.url, "http://repo-service");
        const handler = handlers[`${req.method} ${url.pathname}`];
        const reply = (status, body) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        if (!handler) return reply(404, { error: { code: "NOT_FOUND", message: `${req.method} ${url.pathname}` } });
        try {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const text = Buffer.concat(chunks).toString();
            if (url.pathname.startsWith("/v1/sandboxes/")) requireSandboxRouteAuth(req);
            reply(200, await handler(text ? JSON.parse(text) : {}, url.searchParams, req));
        } catch (error) {
            if (error instanceof ServiceError) return reply(error.status, { error: { code: error.code, message: error.message } });
            reply(500, { error: { code: "INTERNAL", message: String(error?.message ?? error) } });
        }
    });

    let refreshTimer = null;
    let idleTimer = null;
    let idlePassRunning = false;
    return {
        server,
        prepare,
        refresh,
        removeIdleClones,
        /** Refreshes every `intervalMs` in the background; errors are logged, not thrown. */
        startRefresh(intervalMs, log = console.error) {
            if (refreshTimer || !(intervalMs > 0)) return;
            refreshTimer = setInterval(() => { refresh().catch((error) => log(`[repo-service] refresh failed: ${error?.message ?? error}`)); }, intervalMs);
            refreshTimer.unref?.();
        },
        /** Runs the idle pass every `intervalMs` in the background; off when idleCloneMs is 0. */
        startIdleCleanup(intervalMs = idleCheckIntervalMs(idleCloneMs)) {
            if (idleTimer || !(idleCloneMs > 0) || !(intervalMs > 0)) return;
            idleTimer = setInterval(() => {
                // A slow pass (many large clones) is not run twice at once.
                if (idlePassRunning) return;
                idlePassRunning = true;
                removeIdleClones()
                    .catch((error) => emit("clone.idle_pass_failed", { message: String(error?.message ?? error) }))
                    .finally(() => { idlePassRunning = false; });
            }, intervalMs);
            idleTimer.unref?.();
        },
        /** Test and admin view of the service state. */
        state: () => ({
            clones: Object.fromEntries(clones),
            sandboxes: Object.fromEntries(sandboxesById),
            preservedSandboxes: Object.fromEntries(preservedSandboxes),
            closedSandboxes: Object.fromEntries(closedSandboxes),
            refs: {
                byKey: Object.fromEntries(refsByKey),
                byId: Object.fromEntries(refsById),
            },
            leases: Object.fromEntries([...leases].map(([checkout, entries]) => [checkout, [...entries.values()]])),
            removals: removals.map((removal) => ({ ...removal })),
        }),
        /** Remove an opaque ref by id from memory and persist the state file. */
        revokeRef(refId) {
            const removed = refsById.delete(refId);
            let keyRemoved = false;
            for (const [k, pair] of refsByKey.entries()) {
                if (pair?.sourceRef === refId || pair?.checkoutRef === refId) {
                    refsByKey.delete(k);
                    keyRemoved = true;
                }
            }
            if (removed || keyRemoved) persist();
            return removed;
        },
        async listen(port = 0, host = "127.0.0.1") {
            await new Promise((resolve) => server.listen(port, host, resolve));
            const address = server.address();
            return `http://${address.address}:${address.port}`;
        },
        async close() {
            if (refreshTimer) clearInterval(refreshTimer);
            refreshTimer = null;
            if (idleTimer) clearInterval(idleTimer);
            idleTimer = null;
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

/**
 * Pod entry point. Environment:
 *   REPO_SERVICE_ROOT        the export root (default /ws/a)
 *   REPO_SERVICE_ROOT_NAME   its name in workspace records (default a)
 *   REPO_SERVICE_REPOS       JSON: { "<repo>": { "remote": "<url>", "upstream"?: "<url>", "sandbox"?: true, "adopt": { ... } } }
 *   REPO_SERVICE_PUBLIC_URL  this service's URL as workers reach it (sandbox remotes need it)
 *   REPO_SERVICE_REFRESH_S   how often mirrors fetch and sandboxes follow them (default 300; 0 = never)
 *   REPO_SERVICE_STATE_FILE  service-private state (default /var/lib/repo-service/state.json)
 *   REPO_SERVICE_PORT        default 8080
 *   REPO_SERVICE_HOST        the address to listen on (default 0.0.0.0; a laptop run uses 127.0.0.1)
 *   REPO_SERVICE_CLONE_UID   the session uid for clone creation (default 1000)
 *   REPO_SERVICE_CREDENTIAL_HELPER  the helper command clones set
 *   REPO_SERVICE_IDLE_CLONE_HOURS   remove a clone no session has used for this many hours
 *                            (default 168 = 7 days; 0 = never)
 *   REPO_SERVICE_ADMIN_TOKEN the admin token for mirror fetch and maintenance (never given to workers)
 *   REPO_SERVICE_REF_MINT_TOKEN[_FILE]  the credential workers present (their REPO_SERVICE_MINT_TOKEN)
 *   REPO_SERVICE_HOST_TOKEN[_FILE]      the trusted host's credential (never given to workers)
 *                            Named sandbox checkouts (/v1/sandboxes/...) are off unless one of
 *                            these two is set. This entry point wires no hasActiveWriterLease:
 *                            the host ends every writer lease before it releases a sandbox.
 *                            It wires no sandboxHasPod either: a clone that a Dedicated sandbox got
 *                            stays until PilotSwarm gives it back at the end of that sandbox.
 *   TSBX_REPO_EXTRA_ROOTS    optional comma list of extra roots (name=/absolute/path)
 *   PS_PLAIN_ROOT_OWNERS     optional JSON map binding extra plain roots to exact per-owner folders
 * Token minting and the worker registry are deployment-specific; wire them
 * in a wrapper that calls createRepoService() with mintToken and isWorkerAlive.
 */
/** REPO_SERVICE_IDLE_CLONE_HOURS in milliseconds: unset = 7 days, 0 = never. */
export function idleCloneMsFromEnv(value) {
    if (value === undefined || String(value).trim() === "") return DEFAULT_IDLE_CLONE_MS;
    const hours = Number(value);
    if (!Number.isFinite(hours) || hours < 0) throw new Error(`REPO_SERVICE_IDLE_CLONE_HOURS must be a number of hours (0 = never), not "${value}"`);
    return Math.round(hours * 60 * 60 * 1000);
}

/**
 * A credential for the pod entry point: the trimmed text of the file `<name>_FILE`
 * names (a mounted secret), else `<name>`; undefined when neither is set. `<name>` is
 * removed from env, so the git processes the service starts do not inherit it.
 */
export function secretFromEnv(env, name) {
    const file = String(env[`${name}_FILE`] ?? "").trim();
    const inline = String(env[name] ?? "").trim();
    delete env[name];
    if (file) {
        const text = fs.readFileSync(file, "utf8").trim();
        if (!text) throw new Error(`${name}_FILE names an empty file`);
        return text;
    }
    return inline || undefined;
}

async function main() {
    const env = process.env;
    const extraRoots = extraRootsFromEnv(env);
    const service = createRepoService({
        root: env.REPO_SERVICE_ROOT || "/ws/a",
        rootName: env.REPO_SERVICE_ROOT_NAME || "a",
        repos: JSON.parse(env.REPO_SERVICE_REPOS || "{}"),
        stateFile: env.REPO_SERVICE_STATE_FILE || "/var/lib/repo-service/state.json",
        cloneUid: env.REPO_SERVICE_CLONE_UID ? Number(env.REPO_SERVICE_CLONE_UID) : 1000,
        credentialHelper: env.REPO_SERVICE_CREDENTIAL_HELPER || undefined,
        adminToken: env.REPO_SERVICE_ADMIN_TOKEN || undefined,
        refMintToken: secretFromEnv(env, "REPO_SERVICE_REF_MINT_TOKEN"),
        hostToken: secretFromEnv(env, "REPO_SERVICE_HOST_TOKEN"),
        publicUrl: env.REPO_SERVICE_PUBLIC_URL || undefined,
        idleCloneMs: idleCloneMsFromEnv(env.REPO_SERVICE_IDLE_CLONE_HOURS),
        ...(Object.keys(extraRoots).length > 0 ? { extraRoots } : {}),
    });
    // Mirror and sandbox every repo before taking requests: a first clone
    // then finds a ready mirror.
    await service.prepare();
    const port = env.REPO_SERVICE_PORT !== undefined && env.REPO_SERVICE_PORT !== ""
        ? Number(env.REPO_SERVICE_PORT)
        : 8080;
    const url = await service.listen(port, env.REPO_SERVICE_HOST || "0.0.0.0");
    service.startRefresh(Number(env.REPO_SERVICE_REFRESH_S ?? 300) * 1000);
    service.startIdleCleanup();
    console.log(`[repo-service] listening at ${url}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
