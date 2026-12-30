/**
 * Session workspaces on a repo pod: the worker side of the reference
 * deployment (docs/proposals/session-workspaces.md, sections 5 and 12.1).
 * Load it with the worker's extension-module hook:
 *
 *   PILOTSWARM_EXTENSION_MODULES=/app/packages/sdk/examples/repo-workspaces/index.mjs
 *   PS_WORKSPACE_ROOTS=a=/ws/a                 repo roots: name = path on this pod (comma list)
 *   REPO_SERVICE_URL=http://repo-cache:8080    the repo service (per root: REPO_SERVICE_URL_<NAME>)
 *   PS_PLAIN_ROOTS=shared=/ws/shared           optional plain roots (comma list): folders with no
 *                                              repo service, such as a shared folder or a log
 *                                              share. Each needs the .pilotswarm-export marker.
 *                                              Sessions use them as extra folders (section 4.10).
 *   ATTACHER_SOCKET=/run/pilotswarm-attacher/sock   optional: the node attacher (attacher.mjs);
 *                                              a root that is not mounted in this pod is
 *                                              mounted through it on first use
 *   PS_HOME_ROOT=home=/ws/home                 optional: each person's own folder (section 4.11):
 *                                              users/<person> under it is every session's default
 *                                              working folder, or extra folder "home" when the
 *                                              session works elsewhere (home-provider.mjs)
 *   PS_DEFAULT_EXTRAS=shared                   optional, with PS_HOME_ROOT: plain roots (comma list)
 *                                              every session gets as extra folders of the same name
 *   PS_WINDOWS_ROOT=wintrial                   optional: the owner-bound plain root where sessions
 *                                              with a Windows sandbox start, each in its owner's
 *                                              PS_PLAIN_ROOT_OWNERS folder, with no other folder
 *   PS_ONE_WRITER_PER_CLONE=1                  optional: only one command or save of a sandbox at a time
 *                                              writes in a clone. Off: they write at the same time
 *
 * register(worker) sets the workspace provider and adds the clone tools.
 * The repo service itself runs on the repo pod: repo-service.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { combineWorkspaceProviders } from "pilotswarm-sdk";
import { callAttacher, isMountedAt } from "./attacher.mjs";
import { createHomeProvider } from "./home-provider.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "./provider.mjs";
import { OWNER_BOUND_MARKER_FILE, extraRootsFromEnv, formatSandboxOwnerId, parsePlainRootOwners } from "./repo-service.mjs";
import { createRepoTools } from "./tools.mjs";
export { OWNER_BOUND_MARKER_FILE, extraRootsFromEnv, parsePlainRootOwners };

/** "a=/ws/a,b=/ws/b" -> [{ name: "a", path: "/ws/a" }, ...] */
export function parseRoots(value) {
    return String(value || "").split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
        const eq = entry.indexOf("=");
        if (eq <= 0) throw new Error(`PS_WORKSPACE_ROOTS entry "${entry}" must be name=path`);
        return { name: entry.slice(0, eq).trim(), path: entry.slice(eq + 1).trim() };
    });
}

/**
 * The attach options for the node attacher at `socketPath`: a root that is
 * not a mount point in this pod is mounted through it; a stale one is
 * remounted.
 */
export function attacherOptions(socketPath) {
    return {
        isMounted: (root) => isMountedAt(root.path, fs.readFileSync("/proc/self/mountinfo", "utf8")),
        attach: async (root) => { await callAttacher(socketPath, "POST", "/mount", { root: root.name }); },
        remount: async (root) => { await callAttacher(socketPath, "POST", "/remount", { root: root.name }); },
    };
}

/**
 * The worker's one provider: the repo roots, plus the plain roots and the
 * home root when there are any. A root name listed twice, or a root that
 * overlaps another, stops the worker at start.
 */
export function createWorkspaceProvider({
    roots, serviceUrls, plainRoots = [], plainRootOwners = {}, windowsRoot = null, home = null, defaultExtras = [], getCatalog, seedDir, attach, isMounted, remount, hostToken, mintToken, ownerBoundMarkerUid, oneWriterPerClone = false,
}) {
    const mountOptions = { ...(attach ? { attach } : {}), ...(isMounted ? { isMounted } : {}), ...(remount ? { remount } : {}) };
    const refMintOpt = mintToken ? { mintToken } : (hostToken ? { hostToken } : {});
    const repoProvider = createRepoWorkspaceProvider({ roots, serviceUrls, oneWriterPerClone, ...refMintOpt, ...mountOptions });
    const normalizedOwnerMaps = parsePlainRootOwners(plainRootOwners);
    for (const rootName of Object.keys(normalizedOwnerMaps)) {
        if (!plainRoots.some((root) => root.name === rootName)) {
            throw new Error(`PS_PLAIN_ROOT_OWNERS: "${rootName}" is not a plain root (PS_PLAIN_ROOTS)`);
        }
    }
    if (defaultExtras.length > 0 && !home) throw new Error("PS_DEFAULT_EXTRAS needs PS_HOME_ROOT: the defaults come with each person's folder");
    for (const name of defaultExtras) {
        if (!plainRoots.some((root) => root.name === name)) throw new Error(`PS_DEFAULT_EXTRAS: "${name}" is not a plain root (PS_PLAIN_ROOTS)`);
        if (Object.prototype.hasOwnProperty.call(normalizedOwnerMaps, name)) {
            throw new Error(`PS_DEFAULT_EXTRAS: owner-bound plain root "${name}" cannot be a default extra folder`);
        }
    }
    if (windowsRoot && !Object.prototype.hasOwnProperty.call(normalizedOwnerMaps, windowsRoot)) {
        throw new Error(`PS_WINDOWS_ROOT: "${windowsRoot}" is not an owner-bound plain root (PS_PLAIN_ROOT_OWNERS)`);
    }
    if (plainRoots.length === 0 && !home) return repoProvider;
    // A plain or home root has no leases. One that is, holds or sits inside
    // another root would reach its folders around that root's rules (for a
    // repo root: WORKSPACE_IN_USE), so it stops the worker at start.
    const inside = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : `${b}${path.sep}`);
    const seen = [...roots.map((root) => ({ ...root, kind: "repo root" }))];
    const others = [...plainRoots.map((root) => ({ ...root, kind: "plain root", setting: "PS_PLAIN_ROOTS" })),
        ...(home ? [{ ...home, kind: "home root", setting: "PS_HOME_ROOT" }] : [])];
    for (const root of others) {
        const clash = seen.find((other) => other.name === root.name);
        if (clash) throw new Error(`${root.setting}: root "${root.name}" is also a ${clash.kind}`);
        const mine = path.resolve(root.path);
        for (const other of seen) {
            const theirs = path.resolve(other.path);
            if (inside(mine, theirs) || inside(theirs, mine)) {
                throw new Error(`${root.setting}: root "${root.name}" (${root.path}) overlaps ${other.kind} "${other.name}" (${other.path})`);
            }
        }
        seen.push(root);
    }
    const primaryServiceUrl = Object.values(serviceUrls ?? {})[0];
    const configuredPlainRoots = plainRoots.map((root) => (
        Object.prototype.hasOwnProperty.call(normalizedOwnerMaps, root.name)
            ? { ...root, ownerFolders: normalizedOwnerMaps[root.name] }
            : root
    ));
    const combined = combineWorkspaceProviders([
        repoProvider,
        ...(configuredPlainRoots.length > 0 ? [createPlainRootProvider({ roots: configuredPlainRoots, getCatalog, ...(primaryServiceUrl ? { serviceUrl: primaryServiceUrl } : {}), ...(ownerBoundMarkerUid !== undefined ? { ownerBoundMarkerUid } : {}), ...refMintOpt, ...mountOptions })] : []),
        ...(home ? [createHomeProvider({ root: home, getCatalog, defaultExtras, ...(primaryServiceUrl ? { serviceUrl: primaryServiceUrl } : {}), ...refMintOpt, ...(seedDir !== undefined ? { seedDir } : {}), ...mountOptions })] : []),
    ]);
    if (!combined.defaultFolders && !windowsRoot) return combined;
    return {
        ...combined,
        async defaultFolders(ctx) {
            if (ctx.target?.sandboxOs !== "windows") return await combined.defaultFolders?.(ctx) ?? null;
            return windowsDefaultFolders(windowsRoot, normalizedOwnerMaps[windowsRoot], ctx.owner);
        },
    };
}

/** A Windows session's only default folder: the owner's exact folder in the Windows root. No entry is a refusal; no Windows root, no folder. */
function windowsDefaultFolders(windowsRoot, ownerFolders, owner) {
    if (!windowsRoot) return null;
    const ownerId = owner ? formatSandboxOwnerId(owner) : "";
    if (!Object.prototype.hasOwnProperty.call(ownerFolders, ownerId)) {
        throw Object.assign(new Error("No Windows folder is set up for this account. Ask the operator."), { code: "WORKSPACE_FORBIDDEN" });
    }
    return { home: { name: "home", root: windowsRoot, folder: ownerFolders[ownerId], required: true } };
}

function readWorkerMintToken(env) {
    // Prefer a mounted secret file (REPO_SERVICE_MINT_TOKEN_FILE) so the
    // credential never sits in process.env; if supplied via REPO_SERVICE_MINT_TOKEN,
    // capture it into closure memory and scrub process.env before Worker shells spawn.
    const tokenFile = String(env.REPO_SERVICE_MINT_TOKEN_FILE || "").trim();
    if (tokenFile) {
        const text = fs.readFileSync(tokenFile, "utf8").trim();
        if (text) return text;
    }
    const inline = String(env.REPO_SERVICE_MINT_TOKEN || "").trim();
    if (inline && env === process.env) {
        delete process.env.REPO_SERVICE_MINT_TOKEN;
    }
    return inline || undefined;
}

export async function register(worker, context = {}) {
    const env = context.env ?? process.env;
    const roots = parseRoots(env.PS_WORKSPACE_ROOTS || "a=/ws/a");
    const plainRoots = parseRoots(env.PS_PLAIN_ROOTS || "");
    const plainRootOwners = parsePlainRootOwners(env.PS_PLAIN_ROOT_OWNERS || "");
    const homeRoots = parseRoots(env.PS_HOME_ROOT || "");
    if (homeRoots.length > 1) throw new Error("PS_HOME_ROOT names one root: name=path");
    const defaultExtras = String(env.PS_DEFAULT_EXTRAS || "").split(",").map((name) => name.trim()).filter(Boolean);
    if (!env.REPO_SERVICE_URL) throw new Error("REPO_SERVICE_URL is required");
    const serviceUrls = Object.fromEntries(roots.map((root) => [
        root.name,
        env[`REPO_SERVICE_URL_${root.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`] || env.REPO_SERVICE_URL,
    ]));
    const mintToken = readWorkerMintToken(env);
    // Workers hold only the mint-level credential (scoped to mint,
    // hold-ref release/unpin, and reservationKey reconcile), never the hostToken.
    worker.setWorkspaceProvider(createWorkspaceProvider({
        roots, serviceUrls, plainRoots, plainRootOwners,
        windowsRoot: String(env.PS_WINDOWS_ROOT || "").trim() || null,
        home: homeRoots[0] ?? null, defaultExtras, getCatalog: () => worker.catalog,
        oneWriterPerClone: env.PS_ONE_WRITER_PER_CLONE === "1",
        ...(mintToken ? { mintToken } : {}),
        ...(context.ownerBoundMarkerUid !== undefined ? { ownerBoundMarkerUid: context.ownerBoundMarkerUid } : {}),
        ...(env.ATTACHER_SOCKET ? attacherOptions(env.ATTACHER_SOCKET) : {}),
    }));
    worker.registerTools(createRepoTools({ serviceUrl: env.REPO_SERVICE_URL, getCatalog: () => worker.catalog }));
    const ownerBoundNames = Object.keys(plainRootOwners);
    context.log?.(`repo workspaces: roots ${roots.map((root) => `${root.name}=${root.path}`).join(", ")}`
        + (plainRoots.length > 0 ? `; plain roots ${plainRoots.map((root) => `${root.name}=${root.path}`).join(", ")}` : "")
        + (ownerBoundNames.length > 0 ? `; owner-bound plain roots ${ownerBoundNames.join(", ")}` : "")
        + (homeRoots.length > 0 ? `; home root ${homeRoots[0].name}=${homeRoots[0].path}` : "")
        + (defaultExtras.length > 0 ? `; default extra folders ${defaultExtras.join(", ")}` : ""));
}
