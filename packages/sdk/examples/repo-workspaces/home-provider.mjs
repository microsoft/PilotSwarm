/**
 * Each person's own folder (docs/proposals/session-workspaces.md, section 4.11).
 * One root, for example home=/ws/home, holds a folder per person:
 *
 *   <home>/users/<person>/          the person's folder
 *     AGENTS.md                     their instructions for every session
 *     .github/agents/*.agent.md     their agents (native tasks)
 *     .github/skills/<name>/        their skills
 *     .sandbox/<provider>/          the one folder that the sandboxes of this provider can write
 *
 * defaultFolders(ctx)   every session gets its person's folder: the working
 *                       folder when its record has none, else extra folder
 *                       "home"; plus the plain roots named in defaultExtras
 *                       (for example "shared"), as extra folders. System
 *                       sessions and their sub-agents get none
 * ensureAttached(req)   the root's marker; the folder must be the session
 *                       owner's own (level 1: a path rule against mistakes,
 *                       not a security wall; every session is uid 1000); a
 *                       person's folder that does not exist yet is made and
 *                       given the starter files; everything in the person's
 *                       folder is adopted, with no git needed (adopt.folder),
 *                       except below ".sandbox"
 * describeForSandbox(req)  the home for a sandbox: read-only, with the folder
 *                       of its provider (req.providerId) writable in it. The
 *                       folder is made when it is missing, and the sandbox
 *                       starts there
 *
 * Folder names (personFolderName): a signed-in person by email, lowercased,
 * with other characters as "_" (Ada@Example.com ->
 * ada_example.com); a portal without sign-in -> "_anon"; a system
 * session and its sub-agents -> "_system" (used only when such a session sets
 * that folder itself). A name starting with "_" is never a person's. An email
 * that changes gives a new, empty folder.
 *
 * File calls on the mount run in child processes with a deadline.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SANDBOX_HOME_FOLDER, computeToolsSandboxWorkspaceRevision, sandboxHomeFolder, workspacePersonFolderName } from "pilotswarm-sdk";
import { probeOutOfProcess } from "./provider.mjs";
import { MARKER_FILE } from "./repo-service.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The starter files a new person's folder gets. */
export const DEFAULT_HOME_SEED = path.join(HERE, "seed", "home");

const ADOPT_ALL = Object.freeze({ agents: true, skills: true, instructions: true, folder: true });

/** The folder name of a session's person (delegates to the single SDK canonical helper). */
export function personFolderName(owner, isSystem) {
    return workspacePersonFolderName(owner, Boolean(isSystem));
}

// Makes <root>/<folder> and copies the starter files into it without
// replacing anything that is there. Prints {"made":true|false,"kind":"folder"|"link"|"file"}.
const MAKE_SCRIPT = `
const fs = require("fs"), path = require("path");
const [root, folder, seed] = process.argv.slice(1);
const target = path.join(root, folder);
let made = false;
try { fs.mkdirSync(target); made = true; } catch (e) { if (e.code !== "EEXIST") throw e; }
const copy = (from, to) => {
  let entries = [];
  try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch (e) { return; }
  for (const entry of entries) {
    const a = path.join(from, entry.name), b = path.join(to, entry.name);
    if (entry.isDirectory()) { try { fs.mkdirSync(b); } catch (e) { if (e.code !== "EEXIST") throw e; } copy(a, b); }
    else if (entry.isFile()) { try { fs.copyFileSync(a, b, fs.constants.COPYFILE_EXCL); } catch (e) { if (e.code !== "EEXIST") throw e; } }
  }
};
if (made && seed) copy(seed, target);
const stat = fs.lstatSync(target);
process.stdout.write(JSON.stringify({ made, kind: stat.isDirectory() ? "folder" : stat.isSymbolicLink() ? "link" : "file" }));
`;

function makePersonFolder(rootPath, folder, seedDir, timeoutMs) {
    return runInChild(MAKE_SCRIPT, [rootPath, folder, seedDir ?? ""], timeoutMs);
}

function runInChild(script, args, timeoutMs) {
    return new Promise((resolve) => {
        execFile(process.execPath, ["-e", script, ...args], { timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout) => {
            if (error) return resolve({ ok: false, message: error.killed ? `no answer within ${timeoutMs} ms` : String(error.message ?? error).split("\n")[0] });
            try { resolve({ ok: true, ...JSON.parse(String(stdout || "{}")) }); } catch { resolve({ ok: false, message: "unreadable answer" }); }
        });
    });
}

// Makes <base>/<part>/<part>... and looks at each part before it goes on: a part that is a link would make the next one
// somewhere else. Prints {"kind":"folder"}, or the first part that is none: {"kind":"link"|"file","at":".sandbox"}.
const MAKE_FOLDERS_SCRIPT = `
const fs = require("fs"), path = require("path");
const [base, folder] = process.argv.slice(1);
let at = "", answer = { kind: "folder" };
for (const part of folder.split("/")) {
  at = at ? at + "/" + part : part;
  try { fs.mkdirSync(path.join(base, at)); } catch (e) { if (e.code !== "EEXIST") throw e; }
  const stat = fs.lstatSync(path.join(base, at));
  if (!stat.isDirectory()) { answer = { kind: stat.isSymbolicLink() ? "link" : "file", at }; break; }
}
process.stdout.write(JSON.stringify(answer));
`;

function makeSandboxFolder(home, folder, timeoutMs) {
    return runInChild(MAKE_FOLDERS_SCRIPT, [home, folder], timeoutMs);
}

/**
 * @param {object} options
 * @param {{ name: string, path: string }} options.root       the home root
 * @param {() => ({ getSession(id: string): Promise<any> } | null)} options.getCatalog  the worker's session catalog
 * @param {string[]} [options.defaultExtras]  plain root names every session gets as extra folders of the same name
 * @param {string|null} [options.seedDir]     starter files for a new person's folder (default: seed/home; null: none)
 * @param {(root) => boolean|Promise<boolean>} [options.isMounted]
 * @param {(root) => Promise<void>} [options.attach]
 * @param {(root) => Promise<void>} [options.remount]
 * @param {number} [options.statTimeoutMs]
 */
export function createHomeProvider(options) {
    const root = { name: options.root.name, path: options.root.path };
    const statTimeoutMs = options.statTimeoutMs ?? 5_000;
    const serviceTimeoutMs = options.serviceTimeoutMs ?? 10_000;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    // Prefer least-privilege mintToken over hostToken for /v1/refs/mint.
    const mintToken = options.mintToken ?? options.hostToken;
    const seedDir = options.seedDir === undefined ? DEFAULT_HOME_SEED : options.seedDir;
    const defaultExtras = [...new Set(options.defaultExtras ?? [])];
    const fail = (code, message, retryAfterMs) => ({ ok: false, code, message, ...(retryAfterMs ? { retryAfterMs } : {}) });
    // A session's person never changes: one catalog read per session.
    const people = new Map();
    const personOf = async (sessionId) => {
        if (people.has(sessionId)) return people.get(sessionId);
        const row = await options.getCatalog?.()?.getSession(sessionId);
        if (!row) return null;
        const name = personFolderName(row.owner ?? null, Boolean(row.isSystem));
        if (people.size > 5_000) people.clear();
        people.set(sessionId, name);
        return name;
    };

    return {
        async listRoots() {
            return [{ ...root }];
        },

        defaultFolders(ctx) {
            // PilotSwarm's own system agents, and their sub-agents, keep
            // running as they did: no default folders. They can still set
            // users/_system as their workspace themselves.
            const person = personFolderName(ctx.owner, ctx.isSystem);
            if (person === "_system") return null;
            return {
                home: { name: "home", root: root.name, folder: `users/${person}` },
                ...(defaultExtras.length > 0 ? { extra: Object.fromEntries(defaultExtras.map((name) => [name, { root: name }])) } : {}),
            };
        },

        async ensureAttached(req) {
            if (req.workspace.root !== root.name) return fail("WORKSPACE_ROOT_UNKNOWN", `root "${req.workspace.root}" is not served by this provider`);
            if (options.attach && !(await options.isMounted?.(root))) {
                try { await options.attach(root); } catch (error) {
                    return fail("WORKSPACE_ATTACH_FAILED", `attach of root "${root.name}" failed: ${error?.message ?? error}`, 30_000);
                }
            }
            // The owner rule (level 1): only this session's person's folder.
            let person;
            try { person = await personOf(req.sessionId); } catch (error) {
                return fail("WORKSPACE_ATTACH_FAILED", `could not read the session's owner: ${error?.message ?? error}`, 30_000);
            }
            if (!person) return fail("WORKSPACE_ATTACH_FAILED", "the session's owner is unknown", 30_000);
            const folder = path.posix.normalize(req.workspace.folder ?? "");
            const mine = `users/${person}`;
            if (folder !== mine && !folder.startsWith(`${mine}/`)) {
                return fail("WORKSPACE_PATH_INVALID", `folder "${folder}" is not this session's own folder (${mine}) in root "${root.name}"`);
            }
            let probe = await probeOutOfProcess(root.path, folder, statTimeoutMs);
            if (probe.marker === "TIMEOUT") return fail("WORKSPACE_ATTACH_TIMEOUT", `root "${root.name}" did not answer within ${statTimeoutMs} ms`, 30_000);
            if (probe.marker === "ESTALE") {
                Promise.resolve().then(() => options.remount?.(root)).catch(() => undefined);
                return fail("WORKSPACE_STALE_MOUNT", `root "${root.name}" has a stale file handle; it needs a remount`, 30_000);
            }
            if (probe.marker !== "ok") return fail("WORKSPACE_NOT_MOUNTED", `root "${root.name}" has no ${MARKER_FILE} marker (${probe.marker})`, 30_000);
            if (probe.folderError && folder === mine) {
                // First use: make the person's folder and give it the starter files.
                const made = await makePersonFolder(root.path, mine, seedDir, statTimeoutMs * 2);
                if (!made.ok) return fail("WORKSPACE_ATTACH_FAILED", `could not make ${mine}: ${made.message}`, 30_000);
                probe = await probeOutOfProcess(root.path, folder, statTimeoutMs);
            }
            if (probe.marker !== "ok" || probe.folderError) {
                return fail("WORKSPACE_FOLDER_MISSING", `folder "${folder}" is not available (${probe.folderError ?? probe.marker})`);
            }
            // The real path must stay inside the person's folder: a link out of it is refused.
            if (probe.rel !== mine && !String(probe.rel).startsWith(`${mine}/`)) {
                return fail("WORKSPACE_PATH_INVALID", `folder "${folder}" resolves outside ${mine}`);
            }
            const at = folder ? path.join(root.path, folder) : root.path;
            // Sandboxes can write below ".sandbox", so a session on the Worker follows no file there. By the real path: a link
            // elsewhere in the home can lead there too.
            const sandboxFolders = `${mine}/${SANDBOX_HOME_FOLDER}`;
            if (probe.rel === sandboxFolders || String(probe.rel).startsWith(`${sandboxFolders}/`)) return { ok: true, path: at, sandboxWritable: true };
            return { ok: true, path: at, adopt: { ...ADOPT_ALL } };
        },

        async describeForSandbox(req) {
            if (req.signal?.aborted) {
                return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "home describe was aborted", retryable: true };
            }
            if (!req.owner || !req.owner.provider || !req.owner.subject || req.owner.provider === "system") {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: "authenticated non-system owner is required for home folder", retryable: false };
            }
            if (req.target.lifetime !== "dedicated" || !req.target.workspace) {
                return { ok: false, code: "WORKSPACE_NOT_FOUND", message: "home provider does not hold independent named sandboxes", retryable: false };
            }
            if (req.target.workspace.root !== root.name) {
                return { ok: false, code: "WORKSPACE_NOT_FOUND", message: `root "${req.target.workspace.root}" is not served by this home provider`, retryable: false };
            }
            // Each sandbox provider has a folder of its own. Without its name, nobody knows which one may be written.
            let sandboxFolder;
            try { sandboxFolder = sandboxHomeFolder(req.providerId); } catch (error) {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `the home folder needs the name of the sandbox provider (providerId): ${error?.message ?? error}`, retryable: false };
            }
            if (options.attach && !(await options.isMounted?.(root))) {
                try { await options.attach(root); } catch (error) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `attach of root "${root.name}" failed: ${error?.message ?? error}`, retryable: true, retryAfterMs: 30_000 };
                }
            }
            const person = personFolderName(req.owner, false);
            const mine = `users/${person}`;
            const folder = path.posix.normalize(req.target.workspace.folder ?? "");
            if (folder !== mine && !folder.startsWith(`${mine}/`)) {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `folder "${folder}" is not this owner's home folder (${mine})`, retryable: false };
            }
            let probe = await probeOutOfProcess(root.path, folder, statTimeoutMs);
            if (probe.marker !== "ok") {
                return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `home root "${root.name}" is unavailable (${probe.marker})`, retryable: true, retryAfterMs: 30_000 };
            }
            if (probe.folderError && folder === mine) {
                const made = await makePersonFolder(root.path, mine, seedDir, statTimeoutMs * 2);
                if (!made.ok) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `could not create ${mine}: ${made.message}`, retryable: true, retryAfterMs: 30_000 };
                }
                probe = await probeOutOfProcess(root.path, folder, statTimeoutMs);
            }
            if (probe.marker !== "ok" || probe.folderError) {
                return { ok: false, code: "WORKSPACE_NOT_FOUND", message: `home folder "${folder}" is not available (${probe.folderError ?? probe.marker})`, retryable: false };
            }
            if (probe.hasSymlink) {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `home folder "${folder}" traverses a symbolic link`, retryable: false };
            }
            if (probe.rel !== mine && !String(probe.rel).startsWith(`${mine}/`)) {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `home folder "${folder}" resolves outside ${mine}`, retryable: false };
            }
            const whole = folder === mine;
            // The sandbox starts in its folder, so the folder must exist before the pod mounts it.
            const made = await makeSandboxFolder(path.join(root.path, mine), sandboxFolder, statTimeoutMs * 2);
            if (!made.ok) {
                return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `could not make ${mine}/${sandboxFolder}: ${made.message}`, retryable: true, retryAfterMs: 30_000 };
            }
            // For good: a sandbox could write where a link points.
            if (made.kind !== "folder") {
                return { ok: false, code: "WORKSPACE_FORBIDDEN", message: `${mine}/${made.at} is a ${made.kind}, and a sandbox needs a folder there. Rename the ${made.kind}, and try again.`, retryable: false };
            }
            if (!options.serviceUrl) {
                // Refuse rather than inventing unresolvable per-process random refs.
                return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `home root "${root.name}" requires serviceUrl to mint durable resolvable sandbox refs`, retryable: false };
            }
            let sourceRef;
            try {
                const signal = req.signal
                    ? AbortSignal.any([req.signal, AbortSignal.timeout(serviceTimeoutMs)])
                    : AbortSignal.timeout(serviceTimeoutMs);
                const headers = { "content-type": "application/json" };
                if (mintToken) headers.authorization = `Bearer ${mintToken}`;
                const response = await fetchImpl(new URL("/v1/refs/mint", options.serviceUrl), {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        kind: "home",
                        rootName: root.name,
                        relativePath: probe.rel,
                        owner: req.owner,
                    }),
                    signal,
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || !data?.sourceRef) {
                    const code = data?.error?.code === "WORKSPACE_FORBIDDEN" ? "WORKSPACE_FORBIDDEN" : "WORKSPACE_UNAVAILABLE";
                    return { ok: false, code, message: data?.error?.message || `ref mint failed: HTTP ${response.status}`, retryable: code === "WORKSPACE_UNAVAILABLE" };
                }
                sourceRef = data.sourceRef;
            } catch (error) {
                return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: String(error?.message ?? error), retryable: true };
            }
            const folders = [{
                name: "home",
                sourceRef,
                checkoutRef: null,
                readOnly: true,
                ...(whole ? { writableSubfolder: sandboxFolder } : {}),
                required: false,
            }];
            const revision = computeToolsSandboxWorkspaceRevision({ folders });
            const workspaceRef = `wsref-${sourceRef.slice(4)}`;
            return {
                ok: true,
                workspace: {
                    workspaceRef,
                    revision,
                    folders,
                    workingDirectory: { folder: "home", relativePath: whole ? sandboxFolder : "" },
                },
                folderSpecs: [{
                    name: "home",
                    root: root.name,
                    folder: probe.rel,
                    required: false,
                    isWorking: true,
                    home: true,
                }],
            };
        },
    };
}
