/**
 * Reference workspace provider (docs/proposals/session-workspaces.md, 5.3).
 *
 * ensureAttached(req), on the worker that runs the turn:
 *   1. the root is not mounted here -> attach(root)          (a deployment's attacher; optional)
 *   2. child process: stat <root>/.pilotswarm-export         (an empty mount point is not a mount)
 *      and resolve the folder's real path under the root     (symlinks cannot pick the checkout)
 *      The folder is missing, the attach is for a turn, and the folder names
 *      this tree's clone -> POST <service>/v1/clones/restore, then look again
 *      (only a clone that idle cleanup removed comes back)
 *   3. the real path must be sessions/<tree>/<repo>[/...]; its first three
 *      segments name the checkout -> POST <service>/v1/leases
 *   4. { ok: true, path, adopt, notice? }                    (adopt comes from the service's repo config;
 *                                                             notice, once, when the clone was made again)
 * release(req): DELETE the caller's lease entry for the checkout it attached,
 *   if this worker still holds it. Best effort.
 *
 * The provider serves session clones only: every attach, a subfolder of a
 * clone included, takes a lease on the clone that contains it.
 *
 * File calls on the mount run in child processes with a deadline: a call
 * into a hung NFS mount blocks for as long as the server is gone.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertManagedCheckoutAccess, computeToolsSandboxWorkspaceRevision } from "pilotswarm-sdk";
import {
    MARKER_FILE,
    OWNER_BOUND_MARKER_FILE,
    formatSandboxOwnerId,
    normalizePlainRootOwnerFolders,
    parseCheckout,
    parseSandboxCheckout,
} from "./repo-service.mjs";

function canonicalRootPath(rootPath) {
    const resolved = path.resolve(rootPath);
    try { return fs.realpathSync(resolved); } catch { return resolved; }
}

function assertNonOverlappingRoots(roots, label) {
    const inside = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : `${b}${path.sep}`);
    const resolved = [];
    for (const root of roots) {
        const real = canonicalRootPath(root.path);
        for (const prev of resolved) {
            if (prev.name === root.name) {
                throw new Error(`${label}: duplicate root name "${root.name}"`);
            }
            if (inside(real, prev.real) || inside(prev.real, real)) {
                throw new Error(`${label}: root "${root.name}" (${root.path}) overlaps root "${prev.name}" (${prev.path})`);
            }
        }
        resolved.push({ name: root.name, path: root.path, real });
    }
}

function collectSpecsFromRetainRequest(req) {
    const specs = [];
    const seen = new Set();
    const push = (spec) => {
        if (seen.has(spec.name)) return;
        seen.add(spec.name);
        specs.push(spec);
    };
    if (req.workspace) {
        push({
            name: "work",
            root: req.workspace.root,
            ...(req.workspace.folder ? { folder: req.workspace.folder } : {}),
            required: true,
            isWorking: true,
        });
        for (const [name, extra] of Object.entries(req.workspace.extra ?? {})) {
            push({
                name,
                root: extra.root,
                ...(extra.folder ? { folder: extra.folder } : {}),
                required: extra.required !== false,
                isWorking: false,
            });
        }
    } else if (req.defaults?.workingFolder) {
        push({
            name: req.defaults.workingFolder.name ?? "home",
            root: req.defaults.workingFolder.root,
            ...(req.defaults.workingFolder.folder ? { folder: req.defaults.workingFolder.folder } : {}),
            required: req.defaults.workingFolder.required === true,
            isWorking: true,
            home: true,
        });
    }
    for (const extra of req.defaults?.extra ?? []) {
        push({
            name: extra.name,
            root: extra.root,
            ...(extra.folder ? { folder: extra.folder } : {}),
            required: extra.required === true,
            isWorking: false,
            ...(extra.home === true ? { home: true } : {}),
        });
    }
    return specs;
}

function projectRetainedFolderSpecs(rawSpecs, rootName, checkout, workingRelativePath) {
    const retainedFolder = workingRelativePath
        ? `${checkout}/${workingRelativePath}`
        : checkout;
    if (Array.isArray(rawSpecs) && rawSpecs.length > 0) {
        return rawSpecs.map((spec, idx) => (
            (spec?.isWorking === true || (idx === 0 && spec?.name === "work")) && spec?.root === rootName
                ? { ...spec, folder: retainedFolder }
                : spec
        ));
    }
    return [{
        name: "work",
        root: rootName,
        folder: retainedFolder,
        required: true,
        isWorking: true,
    }];
}

const sandboxRefusal = (code, message, retryable = false, retryAfterMs) => ({
    ok: false,
    code,
    message,
    retryable,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
});

function checkOwnerForSandbox(owner) {
    if (!owner || typeof owner !== "object" || typeof owner.provider !== "string" || !owner.provider.trim()
        || typeof owner.subject !== "string" || !owner.subject.trim()) {
        return sandboxRefusal("WORKSPACE_FORBIDDEN", "authenticated sandbox owner (provider and subject) is required");
    }
    if (owner.provider === "system") {
        return sandboxRefusal("WORKSPACE_FORBIDDEN", "system sessions cannot use a user's managed sandbox workspace");
    }
    return null;
}

function checkSignalAborted(signal) {
    if (signal?.aborted) {
        return sandboxRefusal("WORKSPACE_UNAVAILABLE", "workspace operation was aborted", true);
    }
    return null;
}

function mapServiceSandboxError(error, fallbackCode = "WORKSPACE_UNAVAILABLE") {
    if (error?.name === "AbortError") {
        return sandboxRefusal("WORKSPACE_UNAVAILABLE", "workspace operation was aborted", true);
    }
    const known = new Set([
        "WORKSPACE_UNSUPPORTED",
        "WORKSPACE_NOT_FOUND",
        "WORKSPACE_FORBIDDEN",
        "WORKSPACE_MISMATCH",
        "WORKSPACE_BUSY",
        "WORKSPACE_UNAVAILABLE",
    ]);
    const code = known.has(error?.code) ? error.code : fallbackCode;
    const retryable = code === "WORKSPACE_BUSY" || code === "WORKSPACE_UNAVAILABLE";
    return sandboxRefusal(code, String(error?.message ?? error), retryable);
}

// Verify EVERY relative Git alternates line resolves to <root>/repos/<repo>.git/objects.
// It only reads files. Never start git here: a sandbox can write the checkout's git settings, and git
// starts the programs that they name, on this Worker. The repo service checks that HEAD resolves,
// with a git directory of its own (verifyGitObjectDependency).
const GIT_DEP_PROBE_SCRIPT = `
const fs = require("fs"), path = require("path");
const [root, checkout, repo] = process.argv.slice(1);
const out = (v) => process.stdout.write(JSON.stringify(v));
try {
  const realRoot = fs.realpathSync(root);
  const target = path.join(realRoot, checkout);
  const objectsDir = path.join(target, ".git", "objects");
  const altFile = path.join(objectsDir, "info", "alternates");
  const lines = fs.readFileSync(altFile, "utf8").split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) { out({ ok: false, reason: "alternates file is empty" }); process.exit(0); }
  const mirrorObjects = fs.realpathSync(path.join(realRoot, "repos", repo + ".git", "objects"));
  const allValid = lines.every((entry) => {
    if (path.isAbsolute(entry)) return false;
    try { return fs.realpathSync(path.resolve(objectsDir, entry)) === mirrorObjects; } catch { return false; }
  });
  if (!allValid) { out({ ok: false, reason: "alternates must contain only relative entries resolving to mirror objects" }); process.exit(0); }
  out({ ok: true });
} catch (e) {
  out({ ok: false, reason: String((e && e.message) || e) });
}
`;

export function probeGitDependencyOutOfProcess(rootPath, checkout, repo, timeoutMs) {
    return new Promise((resolve) => {
        execFile(process.execPath, ["-e", GIT_DEP_PROBE_SCRIPT, rootPath, checkout, repo], { timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout) => {
            if (error && (error.killed || error.signal)) return resolve({ ok: false, reason: "timeout" });
            try { resolve(JSON.parse(String(stdout || ""))); } catch { resolve({ ok: false, reason: "probe error" }); }
        });
    });
}

// Marker check, owner-bound marker lstat check, symlink-component check,
// then the folder's real path relative to the root's real path.
const PROBE_SCRIPT = `
const fs = require("fs"), path = require("path");
const [root, folder, marker, ownerBoundMarker, expectedUidArg] = process.argv.slice(1);
const expectedUid = expectedUidArg !== undefined && expectedUidArg !== "" && Number.isInteger(Number(expectedUidArg)) && Number(expectedUidArg) >= 0 ? Number(expectedUidArg) : 0;
const out = (value) => process.stdout.write(JSON.stringify(value));
try { fs.statSync(path.join(root, marker)); } catch (e) { out({ marker: e.code || "ERROR" }); process.exit(0); }
let ownerBound = { status: "absent" };
if (ownerBoundMarker) {
  try {
    const st = fs.lstatSync(path.join(root, ownerBoundMarker));
    const dev = Number(st.dev || 0), ino = Number(st.ino || 0);
    if (st.uid !== expectedUid) {
      ownerBound = { status: "nonconforming", reason: "uid " + st.uid + " !== " + expectedUid, uid: st.uid, mode: st.mode, dev, ino };
    } else if (!st.isFile()) {
      ownerBound = { status: "invalid", reason: "not a regular file", uid: st.uid, mode: st.mode, dev, ino };
    } else if ((st.mode & 0o022) !== 0) {
      ownerBound = { status: "nonconforming", reason: "writable mode 0" + (st.mode & 0o777).toString(8), uid: st.uid, mode: st.mode, dev, ino };
    } else {
      ownerBound = { status: "conforming", uid: st.uid, mode: st.mode, dev, ino };
    }
  } catch (e) {
    if (e && e.code === "ENOENT") ownerBound = { status: "absent" };
    else ownerBound = { status: "error", code: String((e && e.code) || "ERROR"), message: String((e && e.message) || e) };
  }
}
try {
  let hasSymlink = false;
  const parts = String(folder || "").split(/[\\\\/]+/).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    try { if (fs.lstatSync(cur).isSymbolicLink()) hasSymlink = true; } catch {}
  }
  const rel = path.relative(fs.realpathSync(root), fs.realpathSync(path.join(root, folder)));
  out({ marker: "ok", ownerBound, rel: rel.split(path.sep).join("/"), hasSymlink });
} catch (e) { out({ marker: "ok", ownerBound, folderError: e.code || "ERROR" }); }
`;

/** The marker check, owner-bound marker lstat check, and real-path probe in a child process, with a deadline. */
export function probeOutOfProcess(rootPath, folder, timeoutMs, expectedUid = 0) {
    return new Promise((resolve) => {
        execFile(process.execPath, ["-e", PROBE_SCRIPT, rootPath, folder, MARKER_FILE, OWNER_BOUND_MARKER_FILE, String(expectedUid)], { timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout) => {
            if (error && (error.killed || error.signal)) return resolve({ marker: "TIMEOUT" });
            try { resolve(JSON.parse(String(stdout || ""))); } catch { resolve({ marker: "ERROR" }); }
        });
    });
}

// Each folder from the root to `rel`, looked at without following links: every one must be a
// real folder. The answer is their device and inode numbers, so two looks show a change.
const FOLDER_IDENTITY_SCRIPT = `
const fs = require("fs"), path = require("path");
const [root, rel] = process.argv.slice(1);
const out = (value) => process.stdout.write(JSON.stringify(value));
try {
  const ids = [];
  let cur = root;
  for (const part of String(rel || "").split("/").filter(Boolean)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) { out({ ok: false, reason: "a link or a file is on the path" }); process.exit(0); }
    ids.push(String(st.dev) + ":" + String(st.ino));
  }
  out({ ok: true, id: ids.join("/") });
} catch (e) { out({ ok: false, reason: e.code || "ERROR" }); }
`;

/** FOLDER_IDENTITY_SCRIPT in a child process, with a deadline. */
function folderIdentityOutOfProcess(rootPath, rel, timeoutMs) {
    return new Promise((resolve) => {
        execFile(process.execPath, ["-e", FOLDER_IDENTITY_SCRIPT, rootPath, rel], { timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout) => {
            if (error && (error.killed || error.signal)) return resolve({ ok: false, reason: "timeout" });
            try { resolve(JSON.parse(String(stdout || ""))); } catch { resolve({ ok: false, reason: "probe error" }); }
        });
    });
}

/** The checkout (sessions/<tree>/<repo>) that contains a real path under the root, or null. */
export function checkoutOf(relativeRealPath) {
    const parts = String(relativeRealPath || "").split("/");
    if (parts.length < 3 || parts[0] !== "sessions") return null;
    return parseCheckout(parts.slice(0, 3).join("/")) ? parts.slice(0, 3).join("/") : null;
}

/** The named sandbox checkout (sandboxes/<sandboxId>/<repo>) that contains a real path under the root, or null. */
export function sandboxCheckoutOf(relativeRealPath) {
    const parts = String(relativeRealPath || "").split("/");
    if (parts.length < 3 || parts[0] !== "sandboxes") return null;
    return parseSandboxCheckout(parts.slice(0, 3).join("/")) ? parts.slice(0, 3).join("/") : null;
}

/**
 * A requested folder in the named sandbox namespace (sandboxes/...), from the request's
 * own normalized text, before any link is resolved: undefined outside that namespace; otherwise
 * the named checkout it names exactly, or null when it names anything else (a folder inside a
 * checkout, or a path that is not a checkout).
 */
export function namedNamespaceCheckout(folder) {
    const asked = path.posix.normalize(String(folder ?? "")).replace(/^\/+|\/+$/g, "");
    if (asked.split("/")[0] !== "sandboxes") return undefined;
    return sandboxCheckoutOf(asked) === asked ? asked : null;
}

/**
 * What the model is told, once, when its clone was removed and made again:
 * the old files are gone, and where pushed work still is.
 */
export function recreatedNotice(checkout, removal) {
    const why = removal.reason === "idle"
        ? `because no session had used it for ${removal.idleHours ?? "many"} hours`
        : "because a session removed it";
    const lines = [
        `Your clone "${checkout}" was removed on ${removal.removedAt} ${why}. It has been made again as a fresh clone of ${removal.repo}.`,
    ];
    const lost = [];
    if (removal.dirty === true) lost.push("uncommitted changes");
    if (Number.isInteger(removal.unpushedCommits) && removal.unpushedCommits > 0) {
        lost.push(`${removal.unpushedCommits} commit${removal.unpushedCommits === 1 ? "" : "s"} that no remote had`);
    }
    lines.push(lost.length > 0
        ? `The old clone had ${lost.join(" and ")}. Those are gone.`
        : "Uncommitted changes and unpushed commits in the old clone are gone.");
    if (removal.branch) {
        lines.push(`The old clone was on branch "${removal.branch}"${removal.head ? ` at ${String(removal.head).slice(0, 12)}` : ""}. `
            + `If that branch was pushed, get it back with: git fetch origin && git switch ${removal.branch}`);
    } else if (removal.head) {
        lines.push(`The old clone was at commit ${String(removal.head).slice(0, 12)}, on no branch.`);
    }
    return lines.join("\n");
}

async function callService(fetchImpl, baseUrl, method, pathname, body, timeoutMs, callerSignal, bearerToken) {
    const signal = callerSignal
        ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
    const headers = { "content-type": "application/json" };
    if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
    const response = await fetchImpl(new URL(pathname, baseUrl), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw Object.assign(new Error(data?.error?.message || `${method} ${pathname}: HTTP ${response.status}`), { code: data?.error?.code, status: response.status });
    }
    return data;
}

/**
 * @param {object} options
 * @param {Array<{ name: string, path: string }>} options.roots
 * @param {Record<string, string>} options.serviceUrls  root name -> repo service URL
 * @param {(root: { name: string, path: string }) => (boolean|Promise<boolean>)} [options.isMounted]
 * @param {(root: { name: string, path: string }) => Promise<void>} [options.attach]
 * @param {number} [options.statTimeoutMs]
 * @param {number} [options.serviceTimeoutMs]
 * @param {number} [options.restoreTimeoutMs]  a restore clones the repo again; under PilotSwarm's 30 s attach deadline
 * @param {boolean} [options.oneWriterPerClone]  for sandboxes: only one command or save at a time can write in a clone, and the
 *     next one gets WORKSPACE_BUSY. Default false: they write at the same time, as sessions on a Worker do.
 */
export function createRepoWorkspaceProvider(options) {
    const roots = options.roots.map((root) => ({ name: root.name, path: root.path }));
    assertNonOverlappingRoots(roots, "createRepoWorkspaceProvider");
    const statTimeoutMs = options.statTimeoutMs ?? 5_000;
    const serviceTimeoutMs = options.serviceTimeoutMs ?? 10_000;
    const restoreTimeoutMs = options.restoreTimeoutMs ?? 20_000;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    // Workers hold mintToken (never hostToken); host-side instances may pass hostToken.
    const serviceAuthToken = options.mintToken ?? options.hostToken;
    const lockOf = (data) => (options.oneWriterPerClone === true ? data.checkoutRef : null);
    const fail = (code, message) => ({ ok: false, code, message });
    // What each session leased here, per workspace record, so a release names the same checkout.
    const leased = new Map();
    const leaseKey = (sessionId, workspace) => `${sessionId}\0${workspace?.root ?? ""}\0${workspace?.folder ?? ""}`;
    // Named sandbox leases: per session and checkout, the worker, the receipt (leaseId) and
    // turn of the newest attach that took the lease here, how many attaches each turn made here, the
    // turns already released here, and the highest epoch the service named. A release names no
    // attach, so it ends the lease only when it can name exactly one: see releaseNamedFolder.
    const namedLeases = new Map();
    const namedFolders = new Map();
    const namedLocks = new Map();
    const namedEpochs = new Map();
    const namedLeaseKey = (sessionId, checkout) => `${sessionId}\0${checkout}`;
    /** Runs one named attach or release of a session's checkout at a time. */
    const withNamedLock = (key, fn) => {
        const run = (namedLocks.get(key) ?? Promise.resolve()).then(fn, fn);
        const tail = run.then(() => undefined, () => undefined);
        namedLocks.set(key, tail);
        tail.then(() => { if (namedLocks.get(key) === tail) namedLocks.delete(key); });
        return run;
    };
    const endNamedLease = (held, sessionId, leaseId) => {
        const serviceUrl = options.serviceUrls[held.root];
        if (!serviceUrl) return Promise.resolve();
        return callService(fetchImpl, serviceUrl, "DELETE", "/v1/sandboxes/leases", {
            checkout: held.checkout,
            sessionId,
            workerNodeId: held.workerNodeId,
            leaseId,
        }, serviceTimeoutMs, undefined, serviceAuthToken).catch(() => { /* best effort: the entry ages out */ });
    };
    /**
     * The release of a named folder. A release names no attach, only a turn, so it ends the lease
     * (DELETE with the receipt of the attach it releases, never another one) only when it names
     * exactly one: it comes from the worker that holds the lease, names the turn of the attach that
     * took the lease here, that turn made one attach here, and no release of that turn came before.
     * Any other release ends nothing: a repeated release, a release of a turn with two attaches
     * here, a release of an older turn (its attach no longer holds the lease). A release when the
     * session ended (reason "ended", or turnIndex -1) ends the session's lease here.
     */
    const releaseNamedFolder = (req, folderKey) => {
        const key = namedFolders.get(folderKey);
        return withNamedLock(key, async () => {
            const held = namedLeases.get(key);
            if (!held || namedFolders.get(folderKey) !== key) return;
            if (typeof req.workerNodeId === "string" && req.workerNodeId && typeof held.workerNodeId === "string"
                && held.workerNodeId && req.workerNodeId !== held.workerNodeId) return;
            const lease = held.current;
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla FinalCallback
            if (req.turnIndex === -1 || req.reason === "ended") {
                for (const [one, owner] of namedFolders) if (owner === key) namedFolders.delete(one);
                namedLeases.delete(key);
                if (lease) await endNamedLease(held, req.sessionId, lease.leaseId);
                return;
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla ReleaseFirstHold, SendOldRelease
            if (!Number.isInteger(req.turnIndex) || req.turnIndex < 0 || held.released.has(req.turnIndex)) return;
            held.released.add(req.turnIndex);
            if (!lease || lease.turn !== req.turnIndex || held.attaches.get(req.turnIndex) !== 1) return;
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla SendFirstDetach
            held.current = null;
            await endNamedLease(held, req.sessionId, lease.leaseId);
        });
    };

    /**
     * A missing folder that names this tree's clone: ask the service to make
     * it again. "restored" when it did (or another session just did);
     * "no" when the service has nothing to bring back; or a failure to
     * return. Checks never restore: only the turn that needs the folder does.
     */
    const restoreRemoved = async (root, folder, req) => {
        if (req.purpose === "check") return "no";
        const checkout = checkoutOf(path.posix.normalize(String(folder)));
        const clone = checkout ? parseCheckout(checkout) : null;
        const serviceUrl = options.serviceUrls[root.name];
        if (!clone || clone.rootSessionId !== req.rootSessionId || !serviceUrl) return "no";
        try {
            await callService(fetchImpl, serviceUrl, "POST", "/v1/clones/restore", {
                rootSessionId: clone.rootSessionId, repo: clone.repo, sessionId: req.sessionId,
            }, restoreTimeoutMs);
            return "restored";
        } catch (error) {
            if (error?.code === "NOT_RESTORABLE" || error?.code === "REPO_UNKNOWN") return "no";
            return { ...fail("WORKSPACE_ATTACH_FAILED", `restoring ${checkout}: ${error?.message ?? error}`), retryAfterMs: 30_000 };
        }
    };

    return {
        async listRoots() {
            return roots.map((root) => ({ ...root }));
        },

        async ensureAttached(req) {
            const root = roots.find((candidate) => candidate.name === req.workspace.root);
            if (!root) return fail("WORKSPACE_ROOT_UNKNOWN", `root "${req.workspace.root}" is not served by this provider`);
            if (options.attach && !(await options.isMounted?.(root))) {
                try { await options.attach(root); } catch (error) {
                    return { ...fail("WORKSPACE_ATTACH_FAILED", `attach of root "${root.name}" failed: ${error?.message ?? error}`), retryAfterMs: 30_000 };
                }
            }
            const folder = req.workspace.folder ?? "";
            let probe = await probeOutOfProcess(root.path, folder, statTimeoutMs);
            const marker = probe.marker;
            if (marker === "TIMEOUT") return { ...fail("WORKSPACE_ATTACH_TIMEOUT", `root "${root.name}" did not answer within ${statTimeoutMs} ms`), retryAfterMs: 30_000 };
            if (marker === "ESTALE") {
                // Ask the attacher for a fresh mount; the next attempt uses it.
                Promise.resolve().then(() => options.remount?.(root)).catch(() => undefined);
                return { ...fail("WORKSPACE_STALE_MOUNT", `root "${root.name}" has a stale file handle; it needs a remount`), retryAfterMs: 30_000 };
            }
            if (marker !== "ok") return { ...fail("WORKSPACE_NOT_MOUNTED", `root "${root.name}" has no ${MARKER_FILE} marker (${marker})`), retryAfterMs: 30_000 };
            if (probe.folderError) {
                // Idle cleanup may have removed the clone while no session used it.
                const restored = await restoreRemoved(root, folder, req);
                if (restored !== "restored" && restored !== "no") return restored;
                if (restored === "restored") probe = await probeOutOfProcess(root.path, folder, statTimeoutMs);
                if (probe.marker !== "ok" || probe.folderError) {
                    return fail("WORKSPACE_FOLDER_MISSING", `folder "${folder}" is not available (${probe.folderError ?? probe.marker})`);
                }
            }

            // A request in the named namespace is classified by the path it names, not by
            // where links lead: it must be a named checkout's root, at that real path, and it is
            // never handed to a session clone's lease.
            const askedNamed = namedNamespaceCheckout(folder);
            if (askedNamed !== undefined && (!askedNamed || probe.hasSymlink || probe.rel !== askedNamed)) {
                return fail("WORKSPACE_PATH_INVALID", `folder "${folder}" is in the named sandbox namespace: a named sandbox checkout is attached only at its root (sandboxes/<id>/<repo>), by its real path`);
            }
            const attachPath = folder ? path.join(root.path, folder) : root.path;
            const sessionCheckout = checkoutOf(probe.rel);
            const namedCheckout = !sessionCheckout ? sandboxCheckoutOf(probe.rel) : null;
            const checkout = sessionCheckout ?? namedCheckout;
            if (!checkout) {
                return fail("WORKSPACE_PATH_INVALID", `folder "${folder}" is not inside a session clone (sessions/<tree>/<repo>) or named sandbox checkout (sandboxes/<id>/<repo>)`);
            }
            if (namedCheckout) {
                if (req.toolsSandboxKind === "null") {
                    try {
                        assertManagedCheckoutAccess({ bindingKind: "null", checkoutRef: namedCheckout });
                    } catch (error) {
                        return fail(error?.code || "WORKSPACE_FORBIDDEN", String(error?.message ?? error));
                    }
                }
                if (!req.workspaceRef) {
                    return fail("WORKSPACE_FORBIDDEN", `named sandbox checkout "${namedCheckout}" requires workspaceRef; uncontrolled Worker access is refused`);
                }
                if (!req.owner || typeof req.owner.provider !== "string" || typeof req.owner.subject !== "string") {
                    return fail("WORKSPACE_FORBIDDEN", `named sandbox checkout "${namedCheckout}" requires authenticated owner alongside workspaceRef`);
                }
                if (typeof options.isAuthorizedMember === "function") {
                    let allowed = false;
                    try { allowed = Boolean(await options.isAuthorizedMember(req)); } catch { allowed = false; }
                    if (!allowed) {
                        return fail("WORKSPACE_FORBIDDEN", `session "${req.sessionId}" is not an active member for named sandbox checkout "${namedCheckout}"`);
                    }
                }
            }

            const serviceUrl = options.serviceUrls[root.name];
            if (namedCheckout) {
                // A named attachment never goes through a link, and the worker gets the real path
                // of the folder the service leased, bound to the folder identity seen around the lease.
                const realFolder = String(probe.rel ?? "");
                const asked = path.posix.normalize(String(folder ?? "")).replace(/\/+$/, "");
                if (probe.hasSymlink || realFolder !== asked) {
                    return fail("WORKSPACE_PATH_INVALID", `folder "${folder}" of named sandbox checkout "${namedCheckout}" goes through a link or another path; only its real path can be attached`);
                }
                // Only the checkout's root. Its parents are the service's, so no session can
                // put another folder at its name; a folder inside it could be swapped after any check.
                if (realFolder !== namedCheckout) {
                    return fail("WORKSPACE_PATH_INVALID", `named sandbox checkout "${namedCheckout}" is attached only at its root; the subfolder "${folder}" is refused`);
                }
                const realPath = path.join(root.path, realFolder);
                const key = namedLeaseKey(req.sessionId, checkout);
                return withNamedLock(key, async () => {
                    const before = await folderIdentityOutOfProcess(root.path, realFolder, statTimeoutMs);
                    if (!before.ok) return fail("WORKSPACE_PATH_INVALID", `folder "${folder}" cannot be attached: ${before.reason}`);
                    const previous = namedLeases.get(key);
                    const turn = Number.isInteger(req.turnIndex) && req.turnIndex >= 0 ? req.turnIndex : null;
                    // The service accepts an attach only above the highest epoch it accepted for this
                    // session: propose the next one, and once more above the epoch a refusal names.
                    let seen = namedEpochs.get(key) ?? 0;
                    let named;
                    for (let round = 0; round < 2; round++) {
                        try {
                            named = await callService(fetchImpl, serviceUrl, "POST", "/v1/leases", {
                                checkout,
                                sessionId: req.sessionId,
                                rootSessionId: req.rootSessionId,
                                workerNodeId: req.workerNodeId,
                                ...(turn !== null ? { turnIndex: turn } : {}),
                                epoch: seen + 1,
                                ...(previous?.current ? { replaces: previous.current.leaseId } : {}),
                                workspaceRef: req.workspaceRef,
                                owner: req.owner,
                            }, serviceTimeoutMs, undefined, serviceAuthToken);
                        } catch (error) {
                            if (error?.status >= 400 && error?.status < 500 && error?.code) return fail(error.code, `repo service: ${error.message}`);
                            return { ...fail("WORKSPACE_ATTACH_FAILED", `repo service: ${error?.message ?? error}`), retryAfterMs: 30_000 };
                        }
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla DeliverReceipt
                        if (Number.isSafeInteger(named?.epoch) && named.epoch > seen) {
                            seen = named.epoch;
                            namedEpochs.set(key, seen);
                        }
                        if (!(named?.ok === false && named.stale === true)) break;
                    }
                    if (!named.ok || typeof named.leaseId !== "string" || !named.leaseId) {
                        return {
                            ...fail(named.code || "WORKSPACE_ATTACH_FAILED", named.message || "the repo service refused the lease"),
                            ...(Number.isFinite(named.retryAfterMs) && named.retryAfterMs > 0 ? { retryAfterMs: named.retryAfterMs } : {}),
                        };
                    }
                    // The service keeps one lease per session and checkout: the new receipt replaced the
                    // one this provider held, so an earlier attach here is now protected by this lease.
                    const held = previous ?? { root: root.name, checkout, current: null, attaches: new Map(), released: new Set() };
                    const earlier = held.current;
                    held.workerNodeId = req.workerNodeId;
                    namedLeases.set(key, held);
                    // The root's identity again, right before its path is handed out.
                    const after = await folderIdentityOutOfProcess(root.path, realFolder, statTimeoutMs);
                    if (!after.ok || after.id !== before.id) {
                        // The checkout changed while the lease was taken: it is not attached. The new lease
                        // stays for an earlier attach here that still uses it, and ends otherwise.
                        if (earlier) {
                            held.current = { ...earlier, leaseId: named.leaseId };
                        } else {
                            await endNamedLease(held, req.sessionId, named.leaseId);
                        }
                        return fail("WORKSPACE_ATTACH_FAILED", `folder "${folder}" changed while it was attached; nothing was attached`);
                    }
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxNamedCheckout.tla AttachTurn, AddHold
                    held.current = { leaseId: named.leaseId, turn };
                    if (turn !== null) {
                        held.attaches.set(turn, (held.attaches.get(turn) ?? 0) + 1);
                        for (const one of held.released) if (one < turn) held.released.delete(one);
                        for (const one of held.attaches.keys()) if (one < turn) held.attaches.delete(one);
                    }
                    namedFolders.set(leaseKey(req.sessionId, req.workspace), key);
                    return { ok: true, path: realPath, ...(named.adopt ? { adopt: named.adopt } : {}) };
                });
            }
            let lease;
            try {
                lease = await callService(fetchImpl, serviceUrl, "POST", "/v1/leases", {
                    checkout,
                    sessionId: req.sessionId,
                    rootSessionId: req.rootSessionId,
                    workerNodeId: req.workerNodeId,
                    turnIndex: req.turnIndex,
                    ...(req.purpose ? { purpose: req.purpose } : {}),
                    ...(req.workspaceRef ? { workspaceRef: req.workspaceRef } : {}),
                    ...(req.owner ? { owner: req.owner } : {}),
                    ...(req.toolsSandboxKind ? { toolsSandboxKind: req.toolsSandboxKind } : {}),
                }, serviceTimeoutMs);
            } catch (error) {
                return { ...fail("WORKSPACE_ATTACH_FAILED", `repo service: ${error?.message ?? error}`), retryAfterMs: 30_000 };
            }
            if (!lease.ok) {
                return {
                    ...fail(lease.code || "WORKSPACE_ATTACH_FAILED", lease.message || "the repo service refused the lease"),
                    ...(Number.isFinite(lease.retryAfterMs) && lease.retryAfterMs > 0 ? { retryAfterMs: lease.retryAfterMs } : {}),
                };
            }
            leased.set(leaseKey(req.sessionId, req.workspace), { root: root.name, checkout });
            return {
                ok: true,
                path: attachPath,
                ...(lease.adopt ? { adopt: lease.adopt } : {}),
                ...(lease.recreated ? { notice: recreatedNotice(checkout, lease.recreated) } : {}),
            };
        },

        async release(req) {
            // The checkout this worker leased; after a restart, resolve it again.
            const key = leaseKey(req.sessionId, req.workspace);
            // A named attach is released only through the receipt this provider keeps for it.
            if (namedFolders.has(key)) return releaseNamedFolder(req, key);
            let target = leased.get(key);
            // A folder in the named namespace is released only as the named checkout it names.
            const askedNamed = namedNamespaceCheckout(req.workspace?.folder);
            if (askedNamed !== undefined) {
                if (!askedNamed) return;
                target = { root: req.workspace.root, checkout: askedNamed };
            }
            if (!target && req.workspace) {
                const root = roots.find((candidate) => candidate.name === req.workspace.root);
                const probe = root ? await probeOutOfProcess(root.path, req.workspace.folder ?? "", statTimeoutMs) : null;
                const checkout = probe && !probe.folderError ? (checkoutOf(probe.rel) ?? sandboxCheckoutOf(probe.rel)) : null;
                if (checkout) target = { root: root.name, checkout };
            }
            if (!target) return;
            leased.delete(key);
            const serviceUrl = options.serviceUrls[target.root];
            if (!serviceUrl) return;
            if (parseSandboxCheckout(target.checkout)) {
                // No receipt here (another process, or after a restart): only the trusted host ends
                // the lease, and only for a session that ended (turnIndex -1); otherwise it ages out.
                if (req.turnIndex !== -1 || !options.hostToken) return;
                await callService(fetchImpl, serviceUrl, "DELETE", "/v1/sandboxes/leases",
                    { checkout: target.checkout, sessionId: req.sessionId, terminal: true },
                    serviceTimeoutMs, undefined, options.hostToken)
                    .catch(() => { /* best effort: the entry ages out */ });
                return;
            }
            // The service deletes the entry only if this worker still holds
            // it: a release that arrives after the session moved on must not
            // delete the new worker's entry.
            await callService(fetchImpl, serviceUrl, "DELETE", "/v1/leases", {
                checkout: target.checkout,
                sessionId: req.sessionId,
                ...(req.workerNodeId ? { workerNodeId: req.workerNodeId } : {}),
                ...(Number.isInteger(req.turnIndex) && req.turnIndex >= 0 ? { turnIndex: req.turnIndex } : {}),
            }, serviceTimeoutMs)
                .catch(() => { /* best effort: the entry ages out */ });
        },

        async retainForSandbox(req) {
            const abortErr = checkSignalAborted(req.signal);
            if (abortErr) return abortErr;
            const ownerErr = checkOwnerForSandbox(req.owner);
            if (ownerErr) return ownerErr;
            const folderSpecs = Array.isArray(req.folderSpecs)
                ? [...req.folderSpecs]
                : collectSpecsFromRetainRequest(req);
            if (!req.workspace) {
                const firstRoot = roots[0];
                const serviceUrl = firstRoot ? options.serviceUrls[firstRoot.name] : null;
                if (!serviceUrl) return sandboxRefusal("WORKSPACE_UNAVAILABLE", "no repo service configured", true);
                try {
                    const data = await callService(fetchImpl, serviceUrl, "POST", "/v1/sandboxes/retain", {
                        sandboxId: req.sandboxId,
                        owner: req.owner,
                        repo: null,
                        workingRelativePath: "",
                        folderSpecs,
                        ...(req.reservationKey ? { reservationKey: req.reservationKey } : {}),
                    }, serviceTimeoutMs, req.signal, serviceAuthToken);
                    return {
                        ok: true,
                        workspaceRef: data.workspaceRef,
                        workspace: null,
                        folderSpecs: Array.isArray(data.folderSpecs) ? data.folderSpecs : folderSpecs,
                        root: firstRoot.name,
                    };
                } catch (error) {
                    return mapServiceSandboxError(error);
                }
            }

            const root = roots.find((candidate) => candidate.name === req.workspace.root);
            if (!root) return sandboxRefusal("WORKSPACE_NOT_FOUND", `root "${req.workspace.root}" is not served by this provider`);
            const serviceUrl = options.serviceUrls[root.name];
            if (!serviceUrl) return sandboxRefusal("WORKSPACE_UNAVAILABLE", `no repo service for root "${root.name}"`, true);

            const normalized = path.posix.normalize(String(req.workspace.folder ?? "")).replace(/^\/+|\/+$/g, "");
            if (!normalized || normalized === "." || normalized.startsWith("..")) {
                return sandboxRefusal("WORKSPACE_NOT_FOUND", `workspace folder "${req.workspace.folder ?? ""}" does not name a repository`);
            }
            const parts = normalized.split("/");
            let repo;
            let relativePath = "";
            if (parts[0] === "sandboxes" && parts.length >= 3) {
                if (parts[1] !== req.sandboxId) {
                    return sandboxRefusal("WORKSPACE_MISMATCH", `folder "${normalized}" does not match sandboxId "${req.sandboxId}"`);
                }
                repo = parts[2];
                relativePath = parts.slice(3).join("/");
            } else if (parts[0] === "sessions") {
                return sandboxRefusal("WORKSPACE_MISMATCH", `named sandbox cannot borrow a session-tree checkout "${normalized}"`);
            } else {
                repo = parts[0];
                relativePath = parts.slice(1).join("/");
            }

            let data;
            try {
                data = await callService(fetchImpl, serviceUrl, "POST", "/v1/sandboxes/retain", {
                    sandboxId: req.sandboxId,
                    owner: req.owner,
                    repo,
                    workingRelativePath: relativePath,
                    folderSpecs,
                    ...(req.reservationKey ? { reservationKey: req.reservationKey } : {}),
                }, restoreTimeoutMs, req.signal, serviceAuthToken);
            } catch (error) {
                return mapServiceSandboxError(error, error?.code === "REPO_UNKNOWN" ? "WORKSPACE_NOT_FOUND" : "WORKSPACE_UNAVAILABLE");
            }

            const rollbackRetain = async () => {
                await callService(fetchImpl, serviceUrl, "POST", "/v1/sandboxes/release", {
                    sandboxId: req.sandboxId,
                    owner: req.owner,
                    workspaceRef: data.workspaceRef,
                }, serviceTimeoutMs, undefined, serviceAuthToken).catch(() => {});
            };

            const abortAfter = checkSignalAborted(req.signal);
            if (abortAfter) {
                await rollbackRetain();
                return abortAfter;
            }

            const probe = await probeOutOfProcess(root.path, data.checkout, statTimeoutMs);
            if (probe.marker !== "ok" || probe.folderError) {
                await rollbackRetain();
                return sandboxRefusal("WORKSPACE_UNAVAILABLE", `retained checkout "${data.checkout}" is not visible on mount (${probe.folderError ?? probe.marker})`, true);
            }
            const gitDep = await probeGitDependencyOutOfProcess(root.path, data.checkout, repo, statTimeoutMs);
            if (!gitDep.ok) {
                await rollbackRetain();
                return sandboxRefusal("WORKSPACE_UNAVAILABLE", `retained checkout "${data.checkout}" failed Git dependency verification: ${gitDep.reason}`, true);
            }

            const folders = [
                {
                    name: "work",
                    sourceRef: data.sourceRef,
                    checkoutRef: lockOf(data),
                    readOnly: false,
                    required: true,
                },
                {
                    name: `git-objects-${repo}`,
                    sourceRef: data.gitObjectsSourceRef,
                    checkoutRef: null,
                    readOnly: true,
                    required: true,
                },
            ];
            const revision = computeToolsSandboxWorkspaceRevision({ folders });
            return {
                ok: true,
                root: root.name,
                workspaceRef: data.workspaceRef,
                workspace: {
                    workspaceRef: data.workspaceRef,
                    revision,
                    folders,
                    workingDirectory: { folder: "work", relativePath: data.workingRelativePath ?? relativePath },
                    ...(Array.isArray(data.transientEntryPatterns) && data.transientEntryPatterns.length > 0
                        ? { transientEntryPatterns: data.transientEntryPatterns }
                        : {}),
                },
                folderSpecs: projectRetainedFolderSpecs(
                    Array.isArray(data.folderSpecs) ? data.folderSpecs : folderSpecs,
                    root.name,
                    data.checkout,
                    data.workingRelativePath ?? relativePath,
                ),
            };
        },

        async describeForSandbox(req) {
            const abortErr = checkSignalAborted(req.signal);
            if (abortErr) return abortErr;
            const ownerErr = checkOwnerForSandbox(req.owner);
            if (ownerErr) return ownerErr;

            if (req.target.lifetime === "dedicated") {
                if (!req.target.workspace) return { ok: true, workspace: null };
                const root = roots.find((candidate) => candidate.name === req.target.workspace.root);
                if (!root) return sandboxRefusal("WORKSPACE_NOT_FOUND", `root "${req.target.workspace.root}" is not served by this provider`);
                if (options.attach && !(await options.isMounted?.(root))) {
                    try { await options.attach(root); } catch (error) {
                        return sandboxRefusal("WORKSPACE_UNAVAILABLE", `attach of root "${root.name}" failed: ${error?.message ?? error}`, true, 30_000);
                    }
                }
                const folder = req.target.workspace.folder ?? "";
                const probe = await probeOutOfProcess(root.path, folder, statTimeoutMs);
                if (probe.marker !== "ok") {
                    return sandboxRefusal("WORKSPACE_UNAVAILABLE", `root "${root.name}" is unavailable (${probe.marker})`, true, 30_000);
                }
                if (probe.folderError) {
                    return sandboxRefusal("WORKSPACE_NOT_FOUND", `folder "${folder}" is missing (${probe.folderError})`);
                }
                const checkout = checkoutOf(probe.rel);
                const parsed = checkout ? parseCheckout(checkout) : null;
                if (!checkout || !parsed) {
                    return sandboxRefusal("WORKSPACE_NOT_FOUND", `folder "${folder}" is not inside a dedicated session checkout`);
                }
                if (parsed.rootSessionId !== req.target.rootSessionId) {
                    return sandboxRefusal("WORKSPACE_FORBIDDEN", `checkout "${checkout}" belongs to another session tree`);
                }
                const gitDep = await probeGitDependencyOutOfProcess(root.path, checkout, parsed.repo, statTimeoutMs);
                if (!gitDep.ok) {
                    return sandboxRefusal("WORKSPACE_UNAVAILABLE", `dedicated checkout "${checkout}" failed Git object dependency verification: ${gitDep.reason}`, true);
                }
                const serviceUrl = options.serviceUrls[root.name];
                if (!serviceUrl) return sandboxRefusal("WORKSPACE_UNAVAILABLE", `no repo service for root "${root.name}"`, true);
                let data;
                try {
                    data = await callService(fetchImpl, serviceUrl, "POST", "/v1/clones/describe-sandbox", {
                        checkout,
                        rootSessionId: req.target.rootSessionId,
                        sandboxId: req.target.sandboxId,
                        owner: req.owner,
                    }, serviceTimeoutMs, req.signal, serviceAuthToken);
                } catch (error) {
                    return mapServiceSandboxError(error);
                }
                const relativePath = probe.rel === checkout ? "" : probe.rel.slice(checkout.length + 1);
                const folders = [
                    {
                        name: "work",
                        sourceRef: data.sourceRef,
                        checkoutRef: lockOf(data),
                        readOnly: false,
                        required: true,
                    },
                    {
                        name: `git-objects-${parsed.repo}`,
                        sourceRef: data.gitObjectsSourceRef,
                        checkoutRef: null,
                        readOnly: true,
                        required: true,
                    },
                ];
                const revision = computeToolsSandboxWorkspaceRevision({ folders, ...(relativePath ? { start: relativePath } : {}) });
                return {
                    ok: true,
                    workspace: {
                        workspaceRef: data.workspaceRef,
                        revision,
                        folders,
                        workingDirectory: { folder: "work", relativePath },
                        ...(Array.isArray(data.transientEntryPatterns) && data.transientEntryPatterns.length > 0
                            ? { transientEntryPatterns: data.transientEntryPatterns }
                            : {}),
                    },
                    folderSpecs: [{
                        name: "work",
                        root: root.name,
                        folder: probe.rel,
                        required: true,
                        isWorking: true,
                    }],
                };
            }

            // Shared target
            let lastRefusal = null;
            for (const root of roots) {
                const serviceUrl = options.serviceUrls[root.name];
                if (!serviceUrl) continue;
                let data;
                try {
                    data = await callService(fetchImpl, serviceUrl, "POST", "/v1/sandboxes/describe", {
                        sandboxId: req.target.sandboxId,
                        owner: req.owner,
                        workspaceRef: req.target.workspaceRef,
                    }, serviceTimeoutMs, req.signal, serviceAuthToken);
                } catch (error) {
                    const refusal = mapServiceSandboxError(error);
                    if (refusal.code !== "WORKSPACE_NOT_FOUND") return refusal;
                    lastRefusal = refusal;
                    continue;
                }
                if (!data.checkout) {
                    return {
                        ok: true,
                        workspace: null,
                        folderSpecs: Array.isArray(data.folderSpecs) ? data.folderSpecs : [],
                    };
                }
                const probe = await probeOutOfProcess(root.path, data.checkout, statTimeoutMs);
                if (probe.marker !== "ok" || probe.folderError) {
                    return sandboxRefusal("WORKSPACE_UNAVAILABLE", `retained checkout "${data.checkout}" is not visible on mount (${probe.folderError ?? probe.marker})`, true);
                }
                const gitDep = await probeGitDependencyOutOfProcess(root.path, data.checkout, data.repo, statTimeoutMs);
                if (!gitDep.ok) {
                    return sandboxRefusal("WORKSPACE_UNAVAILABLE", `retained checkout "${data.checkout}" failed Git dependency verification: ${gitDep.reason}`, true);
                }
                const folders = [
                    {
                        name: "work",
                        sourceRef: data.sourceRef,
                        checkoutRef: lockOf(data),
                        readOnly: false,
                        required: true,
                    },
                    {
                        name: `git-objects-${data.repo}`,
                        sourceRef: data.gitObjectsSourceRef,
                        checkoutRef: null,
                        readOnly: true,
                        required: true,
                    },
                ];
                const revision = computeToolsSandboxWorkspaceRevision({ folders });
                const workingDirectory = req.target.workingDirectory !== undefined
                    ? req.target.workingDirectory
                    : { folder: "work", relativePath: data.workingRelativePath ?? "" };
                return {
                    ok: true,
                    workspace: {
                        workspaceRef: data.workspaceRef,
                        revision,
                        folders,
                        workingDirectory,
                        ...(Array.isArray(data.transientEntryPatterns) && data.transientEntryPatterns.length > 0
                            ? { transientEntryPatterns: data.transientEntryPatterns }
                            : {}),
                    },
                    folderSpecs: projectRetainedFolderSpecs(
                        data.folderSpecs,
                        root.name,
                        data.checkout,
                        data.workingRelativePath ?? "",
                    ),
                };
            }
            return lastRefusal ?? sandboxRefusal("WORKSPACE_NOT_FOUND", `named sandbox "${req.target.sandboxId}" was not found`);
        },

        async releaseSandbox(req) {
            const abortErr = checkSignalAborted(req.signal);
            if (abortErr) return abortErr;
            const ownerErr = checkOwnerForSandbox(req.owner);
            if (ownerErr) return ownerErr;
            // Only the service that keeps the folders can end this. Another one knows nothing of the sandbox, and would say that it is gone.
            const services = roots.filter((root) => options.serviceUrls[root.name] && (!req.root || root.name === req.root));
            if (services.length === 0) return sandboxRefusal("WORKSPACE_UNAVAILABLE", `no repo service for ${req.root ? `root "${req.root}"` : "any root"} here`, true);
            if (req.lifetime === "dedicated") {
                for (const root of services) {
                    const serviceUrl = options.serviceUrls[root.name];
                    try {
                        await callService(fetchImpl, serviceUrl, "POST", "/v1/clones/unpin-sandbox", {
                            sandboxId: req.sandboxId,
                            owner: req.owner,
                            ...(req.workspaceRef ? { workspaceRef: req.workspaceRef } : {}),
                        }, serviceTimeoutMs, req.signal, serviceAuthToken);
                    } catch (error) {
                        return mapServiceSandboxError(error);
                    }
                }
                return { ok: true };
            }
            let preserved = false;
            let preservation;
            for (const root of services) {
                const serviceUrl = options.serviceUrls[root.name];
                try {
                    const data = await callService(fetchImpl, serviceUrl, "POST", "/v1/sandboxes/release", {
                        sandboxId: req.sandboxId,
                        owner: req.owner,
                        ...(req.workspaceRef !== undefined ? { workspaceRef: req.workspaceRef } : {}),
                        ...(req.reconcile === true ? { reconcile: true } : {}),
                        ...(req.reservationKey ? { reservationKey: req.reservationKey } : {}),
                    }, serviceTimeoutMs, req.signal, serviceAuthToken);
                    if (data?.preserved === true) {
                        preserved = true;
                        if (data.preservation) preservation = data.preservation;
                    }
                } catch (error) {
                    return mapServiceSandboxError(error);
                }
            }
            return {
                ok: true,
                ...(preserved ? { preserved: true } : {}),
                ...(preservation ? { preservation } : {}),
            };
        },
    };
}

/**
 * A provider for plain roots (section 5.3, "Plain roots"): folders with no
 * repo service behind them, such as a shared folder every session may write,
 * or a log share. Sessions use them as extra folders (section 4.10).
 *
 * Unlike PilotSwarm's built-in provider it checks the mount: the root's
 * `.pilotswarm-export` marker must be there (an unmounted mount point is an
 * empty local folder, and writes would land on the node), and the folder
 * must resolve inside the root. No leases; nothing adopted; release does
 * nothing.
 *
 * @param {object} options
 * @param {Array<{ name: string, path: string, readOnly?: boolean }>} options.roots
 * @param {string} [options.serviceUrl]  optional repo service URL for minting durable resolvable opaque refs
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.serviceTimeoutMs]
 * @param {(root: { name: string, path: string }) => (boolean|Promise<boolean>)} [options.isMounted]
 * @param {(root: { name: string, path: string }) => Promise<void>} [options.attach]
 * @param {(root: { name: string, path: string }) => Promise<void>} [options.remount]
 * @param {number} [options.statTimeoutMs]
 */
/**
 * Plain-root workspace provider (`PS_PLAIN_ROOTS`, optional `ownerFolders` via
 * `PS_PLAIN_ROOT_OWNERS`).
 *
 * Security boundary (accepted residual risk):
 * On the Worker and portal, `ownerFolders` is a level-1 path rule (like
 * `home-provider.mjs`), NOT OS/UID isolation: the Worker pod mounts the whole
 * root as uid 1000, so unsandboxed Worker `{ kind: "null" }` shells can still
 * read/write across the mounted root directly. Strong mutual isolation holds
 * for Windows sandbox pods (separate per-owner SMB shares/mounts) and the
 * portal file pane. Keep trial data disposable. Worker `{ kind: "null" }`
 * attaches are intentionally allowed for mapped owners (for Linux-side trial
 * inspection).
 *
 * Owner-bound root marker:
 * Every plain root is checked via `lstat(<root>/.pilotswarm-owner-bound)`.
 *  - Marker present as regular file + no `ownerFolders` map -> refuse ALL access on that root (loud log).
 *  - `ownerFolders` map present + marker absent or invalid (e.g. symlink) -> refuse ALL access on that root (loud log).
 *  - Marker absent + no `ownerFolders` map -> ordinary plain root (e.g. `shared`), unchanged.
 *
 * Path normalization:
 * PilotSwarm's `validateWorkspaceText` / `prepareWorkspace` normalizes lexical
 * aliases (such as `carol/trial1/`, `carol/./trial1`, `alice/../carol/trial1`)
 * before calling `ensureAttached`, so aliases that normalize to the owner's own
 * mapped folder are accepted while any path resolving elsewhere is refused.
 */
export function createPlainRootProvider(options) {
    const roots = options.roots.map((root) => ({
        name: root.name,
        path: root.path,
        readOnly: root.readOnly === true,
        ownerFolders: root.ownerFolders !== undefined && root.ownerFolders !== null
            ? normalizePlainRootOwnerFolders(root.ownerFolders, root.name)
            : null,
    }));
    assertNonOverlappingRoots(roots, "createPlainRootProvider");
    const statTimeoutMs = options.statTimeoutMs ?? 5_000;
    const serviceTimeoutMs = options.serviceTimeoutMs ?? 10_000;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const ownerBoundMarkerUid = Number.isInteger(options.ownerBoundMarkerUid) && options.ownerBoundMarkerUid >= 0
        ? options.ownerBoundMarkerUid
        : 0;
    const probeFn = typeof options.probeOutOfProcess === "function"
        ? options.probeOutOfProcess
        : (rootPath, folder, timeoutMs) => probeOutOfProcess(rootPath, folder, timeoutMs, ownerBoundMarkerUid);
    const getCatalog = options.getCatalog;
    // Prefer least-privilege mintToken over hostToken for /v1/refs/mint.
    const mintToken = options.mintToken ?? options.hostToken;
    const fail = (code, message) => ({ ok: false, code, message });
    // Warn once per root per change (keyed on dev, ino, mode, uid).
    const warnedNonConformingByRoot = new Map();

    const checkOwnerBoundMarkerState = (root, probe) => {
        const raw = probe?.ownerBound;
        const ob = raw && typeof raw === "object"
            ? raw
            : (raw === "file" ? { status: "conforming" }
                : raw === "invalid" ? { status: "invalid", reason: "not a regular file" }
                    : !raw || raw === "absent" ? { status: "absent" }
                        : { status: "error", code: String(raw), message: String(raw) });
        if (ob.status === "error") {
            const msg = `root "${root.name}" ${OWNER_BOUND_MARKER_FILE} lstat failed (${ob.code || "ERROR"})`;
            console.error(`[repo-workspaces] UNAVAILABLE ${msg}`);
            return { ok: false, retryable: true, message: msg };
        }
        if (ob.status === "invalid") {
            const msg = `root "${root.name}" has an invalid ${OWNER_BOUND_MARKER_FILE} marker (${ob.reason || "not a regular file"}); refusing all access on this root`;
            console.error(`[repo-workspaces] REFUSING ${msg}`);
            return { ok: false, retryable: false, message: msg };
        }
        if (ob.status === "nonconforming") {
            if (root.ownerFolders) {
                const msg = `root "${root.name}" requires a conforming root-owned non-writable ${OWNER_BOUND_MARKER_FILE} marker (${ob.reason || "non-conforming"}); refusing all access on this root`;
                console.error(`[repo-workspaces] REFUSING ${msg}`);
                return { ok: false, retryable: false, message: msg };
            }
            const warnKey = `${ob.dev ?? ""}:${ob.ino ?? ""}:${ob.mode ?? ""}:${ob.uid ?? ""}`;
            if (warnedNonConformingByRoot.get(root.name) !== warnKey) {
                warnedNonConformingByRoot.set(root.name, warnKey);
                console.warn(`[repo-workspaces] WARNING ignoring non-conforming ${OWNER_BOUND_MARKER_FILE} marker on unbound root "${root.name}" (${ob.reason || "non-conforming"})`);
            }
            return { ok: true };
        }
        warnedNonConformingByRoot.delete(root.name);
        if (ob.status === "conforming" && !root.ownerFolders) {
            const msg = `root "${root.name}" carries ${OWNER_BOUND_MARKER_FILE} marker but has no PS_PLAIN_ROOT_OWNERS map; refusing all access on this root`;
            console.error(`[repo-workspaces] REFUSING ${msg}`);
            return { ok: false, retryable: false, message: msg };
        }
        if (ob.status === "absent" && root.ownerFolders) {
            const msg = `root "${root.name}" has PS_PLAIN_ROOT_OWNERS configured but is missing ${OWNER_BOUND_MARKER_FILE} marker; refusing all access on this root`;
            console.error(`[repo-workspaces] REFUSING ${msg}`);
            return { ok: false, retryable: false, message: msg };
        }
        return { ok: true };
    };

    const normalizeExactFolder = (rawFolder) => {
        if (rawFolder === undefined || rawFolder === null || rawFolder === "") return "";
        if (typeof rawFolder !== "string" || rawFolder.includes("\0") || rawFolder.includes("\\") || rawFolder.startsWith("/")) {
            return null;
        }
        const trimmed = rawFolder.replace(/\/+$/, "");
        if (!trimmed) return "";
        const parts = trimmed.split("/");
        if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
        return parts.join("/");
    };

    const resolveOwnerForAttach = async (req, root) => {
        const reqOwner = req.owner ?? null;
        let catalogOwner = null;
        // When getCatalog is wired and sessionId is provided, always
        // cross-check the catalog row; a missing/unready catalog is retryable,
        // while a truly absent session row remains FORBIDDEN.
        if (typeof getCatalog === "function" && req.sessionId) {
            const catalog = getCatalog();
            if (!catalog || typeof catalog.getSession !== "function") {
                return {
                    ok: false,
                    code: "WORKSPACE_ATTACH_FAILED",
                    message: `session catalog is unavailable for owner-bound root "${root.name}"`,
                    retryAfterMs: 30_000,
                };
            }
            let row;
            try {
                row = await catalog.getSession(req.sessionId);
            } catch (error) {
                return {
                    ok: false,
                    code: "WORKSPACE_ATTACH_FAILED",
                    message: `could not read session owner for owner-bound root "${root.name}": ${error?.message ?? error}`,
                    retryAfterMs: 30_000,
                };
            }
            if (!row) {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `session "${req.sessionId}" not found for owner-bound root "${root.name}"` };
            }
            if (row.isSystem) {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `system sessions cannot access owner-bound root "${root.name}"` };
            }
            catalogOwner = row.owner ?? null;
        }

        const owner = reqOwner ?? catalogOwner;
        const ownerErr = checkOwnerForSandbox(owner);
        if (ownerErr) {
            return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `authenticated non-system owner is required for root "${root.name}"` };
        }
        let ownerId;
        try {
            ownerId = formatSandboxOwnerId(owner);
        } catch {
            return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `invalid owner identity for root "${root.name}"` };
        }
        if (reqOwner && typeof getCatalog === "function" && req.sessionId) {
            const catErr = checkOwnerForSandbox(catalogOwner);
            if (catErr) {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `catalog owner missing or invalid for session "${req.sessionId}" on root "${root.name}"` };
            }
            let catalogOwnerId;
            try {
                catalogOwnerId = formatSandboxOwnerId(catalogOwner);
            } catch {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `invalid catalog owner identity for root "${root.name}"` };
            }
            if (catalogOwnerId !== ownerId) {
                return {
                    ok: false,
                    code: "WORKSPACE_FORBIDDEN",
                    message: `request owner does not match session catalog owner for root "${root.name}"`,
                };
            }
        }
        const allowedFolder = Object.prototype.hasOwnProperty.call(root.ownerFolders, ownerId)
            ? root.ownerFolders[ownerId]
            : null;
        if (!allowedFolder) {
            return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `this session's owner has no folder in root "${root.name}"` };
        }
        return { ok: true, owner, ownerId, allowedFolder };
    };

    return {
        async listRoots() {
            return roots.map((root) => ({ name: root.name, path: root.path }));
        },
        async ensureAttached(req) {
            const root = roots.find((candidate) => candidate.name === req.workspace.root);
            if (!root) return fail("WORKSPACE_ROOT_UNKNOWN", `root "${req.workspace.root}" is not served by this provider`);
            let ownerBound = null;
            if (root.ownerFolders) {
                const resolved = await resolveOwnerForAttach(req, root);
                if (!resolved.ok) {
                    return resolved.retryAfterMs !== undefined
                        ? { ...fail(resolved.code, resolved.message), retryAfterMs: resolved.retryAfterMs }
                        : fail(resolved.code, resolved.message);
                }
                const normalized = normalizeExactFolder(req.workspace.folder);
                if (normalized === null || normalized !== resolved.allowedFolder) {
                    return fail(
                        "WORKSPACE_FORBIDDEN",
                        `this folder is not authorized for the session's owner in root "${root.name}"`,
                    );
                }
                ownerBound = resolved;
            }
            if (options.attach && !(await options.isMounted?.(root))) {
                try { await options.attach(root); } catch (error) {
                    return { ...fail("WORKSPACE_ATTACH_FAILED", `attach of root "${root.name}" failed: ${error?.message ?? error}`), retryAfterMs: 30_000 };
                }
            }
            const folder = ownerBound ? ownerBound.allowedFolder : (req.workspace.folder ?? "");
            const shownFolder = ownerBound ? "the owner's folder" : `folder "${folder}"`;
            const probe = await probeFn(root.path, folder, statTimeoutMs);
            if (probe.marker === "TIMEOUT") return { ...fail("WORKSPACE_ATTACH_TIMEOUT", `root "${root.name}" did not answer within ${statTimeoutMs} ms`), retryAfterMs: 30_000 };
            if (probe.marker === "ESTALE") {
                Promise.resolve().then(() => options.remount?.(root)).catch(() => undefined);
                return { ...fail("WORKSPACE_STALE_MOUNT", `root "${root.name}" has a stale file handle; it needs a remount`), retryAfterMs: 30_000 };
            }
            if (probe.marker !== "ok") return { ...fail("WORKSPACE_NOT_MOUNTED", `root "${root.name}" has no ${MARKER_FILE} marker (${probe.marker})`), retryAfterMs: 30_000 };
            const markerCheck = checkOwnerBoundMarkerState(root, probe);
            if (!markerCheck.ok) {
                return markerCheck.retryable
                    ? { ...fail("WORKSPACE_ATTACH_FAILED", markerCheck.message), retryAfterMs: 30_000 }
                    : fail("WORKSPACE_FORBIDDEN", markerCheck.message);
            }
            if (probe.folderError) return fail("WORKSPACE_FOLDER_MISSING", `${shownFolder} is not available (${probe.folderError})`);
            if (ownerBound) {
                if (probe.hasSymlink) {
                    return fail("WORKSPACE_FORBIDDEN", `${shownFolder} traverses a symbolic link in root "${root.name}"`);
                }
                const rel = String(probe.rel || "");
                if (rel !== ownerBound.allowedFolder) {
                    return fail("WORKSPACE_FORBIDDEN", `${shownFolder} resolves outside allowed folder in root "${root.name}"`);
                }
            }
            return {
                ok: true,
                path: folder ? path.join(root.path, folder) : root.path,
                ...(root.readOnly ? { readOnly: true } : {}),
            };
        },
        async describeForSandbox(req) {
            const abortErr = checkSignalAborted(req.signal);
            if (abortErr) return abortErr;
            const ownerErr = checkOwnerForSandbox(req.owner);
            if (ownerErr) return ownerErr;
            if (req.target.lifetime !== "dedicated" || !req.target.workspace) {
                return sandboxRefusal("WORKSPACE_NOT_FOUND", "plain root provider does not hold independent named sandboxes");
            }
            const root = roots.find((candidate) => candidate.name === req.target.workspace.root);
            if (!root) return sandboxRefusal("WORKSPACE_NOT_FOUND", `root "${req.target.workspace.root}" is not served by this provider`);
            let ownerBoundAllowed = null;
            if (root.ownerFolders) {
                let ownerId;
                try {
                    ownerId = formatSandboxOwnerId(req.owner);
                } catch {
                    return sandboxRefusal("WORKSPACE_FORBIDDEN", `invalid owner identity for root "${root.name}"`);
                }
                const allowedFolder = Object.prototype.hasOwnProperty.call(root.ownerFolders, ownerId)
                    ? root.ownerFolders[ownerId]
                    : null;
                if (!allowedFolder) {
                    return sandboxRefusal("WORKSPACE_FORBIDDEN", `this session's owner has no folder in root "${root.name}"`);
                }
                const normalized = normalizeExactFolder(req.target.workspace.folder);
                if (normalized === null || normalized !== allowedFolder) {
                    return sandboxRefusal(
                        "WORKSPACE_FORBIDDEN",
                        `this folder is not authorized for the session's owner in root "${root.name}"`,
                    );
                }
                ownerBoundAllowed = allowedFolder;
            }
            if (options.attach && !(await options.isMounted?.(root))) {
                try { await options.attach(root); } catch (error) {
                    return sandboxRefusal("WORKSPACE_UNAVAILABLE", `attach of root "${root.name}" failed: ${error?.message ?? error}`, true, 30_000);
                }
            }
            const folder = ownerBoundAllowed ?? (req.target.workspace.folder ?? "");
            const shownFolder = ownerBoundAllowed !== null ? "the owner's folder" : `folder "${folder}"`;
            const probe = await probeFn(root.path, folder, statTimeoutMs);
            if (probe.marker !== "ok") {
                return sandboxRefusal("WORKSPACE_UNAVAILABLE", `root "${root.name}" is unavailable (${probe.marker})`, true, 30_000);
            }
            const markerCheck = checkOwnerBoundMarkerState(root, probe);
            if (!markerCheck.ok) {
                return markerCheck.retryable
                    ? sandboxRefusal("WORKSPACE_UNAVAILABLE", markerCheck.message, true, 30_000)
                    : sandboxRefusal("WORKSPACE_FORBIDDEN", markerCheck.message);
            }
            if (probe.folderError) {
                return sandboxRefusal("WORKSPACE_NOT_FOUND", `${shownFolder} is missing (${probe.folderError})`);
            }
            if (probe.hasSymlink) {
                return sandboxRefusal("WORKSPACE_FORBIDDEN", `${shownFolder} traverses a symbolic link in root "${root.name}"`);
            }
            const rel = String(probe.rel || "");
            if (rel === ".." || rel.startsWith("../")) {
                return sandboxRefusal("WORKSPACE_FORBIDDEN", `${shownFolder} resolves outside root "${root.name}"`);
            }
            if (ownerBoundAllowed !== null && rel !== ownerBoundAllowed) {
                return sandboxRefusal("WORKSPACE_FORBIDDEN", `${shownFolder} resolves outside allowed folder in root "${root.name}"`);
            }
            if (!options.serviceUrl) {
                // Refuse rather than inventing unresolvable per-process random refs.
                return sandboxRefusal("WORKSPACE_UNAVAILABLE", `plain root "${root.name}" requires serviceUrl to mint durable resolvable sandbox refs`, false);
            }
            let sourceRef;
            try {
                const minted = await callService(fetchImpl, options.serviceUrl, "POST", "/v1/refs/mint", {
                    kind: root.readOnly ? "shared" : "plain",
                    rootName: root.name,
                    relativePath: rel,
                    ...(ownerBoundAllowed !== null ? { owner: req.owner } : {}),
                }, serviceTimeoutMs, req.signal, mintToken);
                sourceRef = minted.sourceRef;
            } catch (error) {
                return mapServiceSandboxError(error);
            }
            const folders = [{
                name: root.name,
                sourceRef,
                checkoutRef: null,
                readOnly: root.readOnly === true,
                required: true,
            }];
            const revision = computeToolsSandboxWorkspaceRevision({ folders });
            return {
                ok: true,
                workspace: {
                    workspaceRef: `wsref-${sourceRef.slice(4)}`,
                    revision,
                    folders,
                    workingDirectory: { folder: root.name, relativePath: "" },
                },
                folderSpecs: [{
                    name: root.name,
                    root: root.name,
                    ...(rel ? { folder: rel } : {}),
                    required: true,
                    isWorking: true,
                }],
            };
        },
    };
}
