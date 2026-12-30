/** Optional folders of a sandbox: which reasons leave one out, what is kept for later, and how two sets of folders compare. */
import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import { combineWorkspaceProviders, computeToolsSandboxWorkspaceRevision, describeWorkspaceForSandbox, retainWorkspaceForSandbox } from "../../dist/index.js";
import { prepareWorkspace } from "../../dist/workspace.js";
import { foldersOfPod, onlyOptionalFoldersDiffer } from "../../dist/tools-sandbox-workspace.js";
import { MANAGED_HOME_SUBFOLDER_MESSAGE } from "../../dist/workspace-check.js";

const OWNER = { provider: "dev", subject: "ana", email: "ana@example.com", displayName: "Ana" };
const base = () => ({ owner: OWNER, profileId: "p", profileRevision: "1", signal: new AbortController().signal });
const REFUSALS = {
    "not found": () => ({ ok: false, code: "WORKSPACE_NOT_FOUND", message: "missing", retryable: false }),
    "away": () => ({ ok: false, code: "WORKSPACE_UNAVAILABLE", message: "the server is away", retryable: true }),
    "refused": () => ({ ok: false, code: "WORKSPACE_FORBIDDEN", message: "a link", retryable: false }),
    "an error": () => { throw new Error("no answer"); },
};
const HANGS = () => new Promise(() => {});
/** Short limits, so that a test of a provider that hangs is quick. */
const LIMITS = { optionalFolderTimeoutMs: 40 };

/** Roots git (keeps Shared sandboxes), home and shared. `state.shared` or `state.home` can say why that folder is missing. */
function rig() {
    const state = {};
    let kept = null;
    const folderOf = (root) => ({ name: root, sourceRef: `src-${root}`, checkoutRef: root === "git" ? "chk-git" : null, readOnly: false, required: true });
    const provider = (root, more = {}) => ({
        listRoots: async () => (await state.roots?.[root]?.()) ?? [{ name: root, path: `/mnt/${root}` }],
        ensureAttached: async () => ({ ok: true, path: `/mnt/${root}` }),
        describeForSandbox: async (req) => {
            if (req.target.lifetime === "shared") {
                return { ok: true, workspace: { workspaceRef: "ref-kept", revision: "r", folders: [folderOf("git")], workingDirectory: { folder: "git", relativePath: "" } }, folderSpecs: kept };
            }
            const why = await state[root]?.();
            if (why) return why;
            const { workspace } = req.target;
            return {
                ok: true, workspace: { workspaceRef: `ref-${root}`, revision: "r", folders: [folderOf(root)], workingDirectory: { folder: root, relativePath: "" } },
                folderSpecs: [{ name: root, root, ...(workspace.folder ? { folder: workspace.folder } : {}), required: true, isWorking: true }],
            };
        },
        ...more,
    });
    const combined = combineWorkspaceProviders([
        provider("git", {
            retainForSandbox: async (req) => {
                kept = req.folderSpecs;
                return { ok: true, workspaceRef: "ref-kept", workspace: { workspaceRef: "ref-kept", revision: "r", folders: [folderOf("git")], workingDirectory: { folder: "git", relativePath: "" } }, folderSpecs: kept };
            },
            releaseSandbox: async () => ({ ok: true }),
        }),
        provider("home", { defaultFolders: async () => ({ home: { root: "home", folder: "users/ana" } }) }), provider("shared"),
    ], LIMITS);
    const dedicated = (workspace, defaults = null) => describeWorkspaceForSandbox(combined, {
        ...base(), target: { lifetime: "dedicated", sandboxId: "box", sessionId: "s", rootSessionId: "s", workspace, defaults },
    });
    const shared = (more = {}) => describeWorkspaceForSandbox(combined, { ...base(), target: { lifetime: "shared", sandboxId: "box", workspaceRef: "ref-kept", ...more } });
    const retain = (workspace, defaults = null) => retainWorkspaceForSandbox(combined, { ...base(), sandboxId: "box", workspace, defaults });
    return { state, dedicated, shared, retain, kept: () => kept };
}
const names = (list) => list.map((one) => one.name).sort();
const work = (required) => ({ schema: 1, root: "git", folder: "a", extra: { docs: { root: "shared", folder: "d", ...(required ? {} : { required: false }) } } });
const defaults = { workingFolder: { name: "home", root: "home", folder: "users/ana" }, extra: [{ name: "shared", root: "shared" }] };

describe("Optional folders of a sandbox", () => {
    it("one that is not found, away, refused or fails is left out and named; a required one is a refusal", async () => {
        for (const [reason, why] of Object.entries(REFUSALS)) {
            const r = rig();
            r.state.shared = why;
            const described = await r.dedicated(work(false));
            assert.equal(described.ok, true, reason);
            assert.deepEqual([names(described.workspace.folders), names(described.missing)], [["work"], ["docs"]], reason);
            const refused = await r.dedicated(work(true)).catch((error) => ({ ok: false, error }));
            assert.equal(refused.ok, false, reason);
        }
    });

    it("one whose provider hangs, or cannot say its roots, is left out too, and takes no time from the required folder", async () => {
        const hold = () => new Promise((done) => setTimeout(done, 3 * LIMITS.optionalFolderTimeoutMs));
        for (const [reason, state] of Object.entries({
            "hangs": { shared: HANGS }, "roots fail": { roots: { shared: REFUSALS["an error"] } }, "roots hang": { roots: { shared: HANGS } },
        })) {
            const r = rig();
            Object.assign(r.state, state, { git: hold });
            const described = await r.dedicated(work(false));
            assert.equal(described.ok, true, reason);
            assert.deepEqual([names(described.workspace.folders), names(described.missing)], [["work"], ["docs"]], reason);
        }
        const required = rig();
        required.state.roots = { shared: REFUSALS["an error"] };
        await assert.rejects(() => required.dedicated(work(true)), /no answer/);
    });

    it("roots that one provider cannot list do not hide the folders of another one, and their own folders are not called unknown", async () => {
        const providers = (listRoots) => combineWorkspaceProviders([
            { listRoots, ensureAttached: async () => ({ ok: true, path: "/mnt/shared" }) },
            { listRoots: async () => [{ name: "git", path: os.tmpdir() }], ensureAttached: async () => ({ ok: true, path: os.tmpdir() }) },
        ], LIMITS);
        for (const [listRoots, code] of [[HANGS, "WORKSPACE_ATTACH_TIMEOUT"], [async () => { throw new Error("no answer"); }, "WORKSPACE_ATTACH_FAILED"]]) {
            const attach = (root) => prepareWorkspace(providers(listRoots), { sessionId: "s", rootSessionId: "s", revision: 1, workerNodeId: "w", turnIndex: 1, workspace: { schema: 1, root } }, { attachTimeoutMs: 1_000 });
            assert.equal((await attach("git")).ok, true);
            const other = await attach("shared");
            assert.deepEqual([other.ok, other.code], [false, code]);
            assert.deepEqual((await providers(listRoots).listRoots()).map((root) => root.name), ["git"]);
        }
    });

    it("a slow provider of a required folder has the whole time of the caller, not the short limit of an optional folder", async () => {
        const slow = (roots) => () => new Promise((done) => setTimeout(() => done(roots), 3 * LIMITS.optionalFolderTimeoutMs));
        const provider = combineWorkspaceProviders([
            { listRoots: HANGS, ensureAttached: HANGS },
            { listRoots: slow([{ name: "git", path: os.tmpdir() }]), ensureAttached: async () => ({ ok: true, path: os.tmpdir() }) },
        ], LIMITS);
        const attached = await prepareWorkspace(provider, { sessionId: "s", rootSessionId: "s", revision: 1, workerNodeId: "w", turnIndex: 1, workspace: { schema: 1, root: "git" } }, { attachTimeoutMs: 2_000 });
        assert.equal(attached.ok, true, attached.message);
        const r = rig();
        r.state.roots = { git: slow(undefined) };
        assert.equal((await r.dedicated(work(false))).ok, true);
    });

    it("the optional home as an extra folder follows the same rule, and a sub-folder of the home stays forbidden", async () => {
        const r = rig();
        r.state.home = REFUSALS.away;
        const described = await r.dedicated({ schema: 1, root: "git", folder: "a" }, defaults);
        assert.deepEqual([names(described.workspace.folders), names(described.missing)], [["shared", "work"], ["home"]]);
        const refused = await r.dedicated({ schema: 1, root: "git", folder: "a", extra: { mine: { root: "home", folder: "users/ana/notes", required: false } } }, null);
        assert.deepEqual([refused.ok, refused.message], [false, MANAGED_HOME_SUBFOLDER_MESSAGE]);
    });

    it("the optional home as the only folder: the sandbox runs without folders and says why; a required home is a refusal", async () => {
        const r = rig();
        r.state.home = REFUSALS.away;
        const missingHome = { code: "WORKSPACE_UNAVAILABLE", message: "the server is away" };
        const { missing, ...rest } = await r.dedicated(null, defaults);
        assert.deepEqual([rest, names(missing)], [{ ok: true, workspace: null, missingHome }, ["home", "shared"]]);
        for (const why of [HANGS, REFUSALS["an error"]]) {
            r.state.home = why;
            assert.deepEqual(names((await r.dedicated(null, defaults)).missing), ["home", "shared"]);
        }
        r.state.home = REFUSALS.away;
        assert.equal((await r.dedicated(null, { ...defaults, workingFolder: { ...defaults.workingFolder, required: true } })).ok, false);
    });

    it("a missing optional home does not hide a default folder that is required: the sandbox does not start", async () => {
        const r = rig();
        r.state.home = REFUSALS.away;
        const team = { ...defaults, extra: [{ name: "shared", root: "shared", required: true }] };
        assert.deepEqual(await r.dedicated(null, team), REFUSALS.away());
        delete r.state.home;
        assert.deepEqual(names((await r.dedicated(null, team)).workspace.folders), ["home", "shared"]);
        r.state.shared = REFUSALS.away;
        assert.equal((await r.dedicated(null, team)).ok, false);
    });

    it("a Shared sandbox keeps the wish for a folder that is away at its creation, and has it when it is back", async () => {
        const r = rig();
        r.state.shared = REFUSALS.away;
        const made = await r.retain(work(false));
        assert.deepEqual([names(made.workspace.folders), names(r.kept())], [["work"], ["docs", "work"]]);
        const away = await r.shared();
        assert.deepEqual([away.workspace.revision, names(away.missing)], [made.workspace.revision, ["docs"]]);
        delete r.state.shared;
        const back = await r.shared();
        assert.deepEqual([names(back.workspace.folders), back.missing], [["docs", "work"], undefined]);
        assert.deepEqual(onlyOptionalFoldersDiffer(away.workspace.revision, back.workspace.revision), { back: true, gone: false });
    });

    it("a member that starts in a folder that is away starts in the folder of the sandbox", async () => {
        const r = rig();
        await r.retain(work(false));
        const workingDirectory = { folder: "docs", relativePath: "x" };
        assert.deepEqual((await r.shared({ workingDirectory })).workspace.workingDirectory, workingDirectory);
        r.state.shared = REFUSALS.away;
        assert.deepEqual((await r.shared({ workingDirectory })).workspace.workingDirectory, { folder: "work", relativePath: "" });
    });
});

describe("Two sets of folders", () => {
    const folder = (name, required, more = {}) => ({ name, sourceRef: `src-${name}`, checkoutRef: null, readOnly: false, required, ...more });
    const workspace = (folders, asked = [{ name: "docs", root: "r" }]) => ({
        workspaceRef: "ref", folders, workingDirectory: { folder: "work", relativePath: "" }, revision: computeToolsSandboxWorkspaceRevision({ folders, asked }),
    });
    const alone = workspace([folder("work", true)]);
    const both = workspace([folder("work", true), folder("docs", false)]);

    it("differ only in optional folders, or in something that the pod must have", () => {
        assert.deepEqual(onlyOptionalFoldersDiffer(alone.revision, both.revision), { back: true, gone: false });
        assert.deepEqual(onlyOptionalFoldersDiffer(both.revision, alone.revision), { back: false, gone: true });
        const again = workspace([folder("work", true), folder("docs", false, { sourceRef: "src-new" })]);
        assert.deepEqual(onlyOptionalFoldersDiffer(both.revision, again.revision), { back: true, gone: true }, "made again");
        for (const other of [
            alone, workspace([folder("work", true, { sourceRef: "src-other" })]), workspace([folder("work", true), folder("docs", true)]), workspace([folder("work", true)], []),
            workspace([folder("work", true)], [{ name: "docs", root: "r", folder: "elsewhere" }]), { revision: "" }, { revision: "own-name" }, { revision: null },
        ]) assert.equal(onlyOptionalFoldersDiffer(alone.revision, other.revision), null, String(other.revision));
        assert.equal(onlyOptionalFoldersDiffer("own.1", "own.2"), null, "a revision that a provider made in its own way");
    });

    it("a pod has the folders of its start", () => {
        assert.deepEqual(foldersOfPod(both, alone), alone);
        assert.deepEqual(foldersOfPod(alone, both), both);
        assert.equal(foldersOfPod(both, null), both);
        const other = workspace([folder("work", true, { sourceRef: "src-other" })]);
        assert.equal(foldersOfPod(other, both), other, "a change of a required folder is not hidden");
    });
});
