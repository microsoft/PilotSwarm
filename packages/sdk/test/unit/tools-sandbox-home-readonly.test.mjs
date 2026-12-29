/**
 * The person's home folder in a tool sandbox: read-only, with one writable folder inside.
 *
 *   F   the folder description: `writableSubfolder`
 *   P   which paths can change: file calls of the portal, of canvas apps and of read_artifact toFile
 *   H   the example's home provider
 *   W   a session on the Worker follows no file that a sandbox could have written
 *   N   what the agent and the person are told
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    combineWorkspaceProviders,
    computeToolsSandboxWorkspaceRevision,
    describeWorkspaceForSandbox,
    resolveCheckoutWriterPlan,
    retainWorkspaceForSandbox,
    sandboxHomeFolder,
    validateToolsSandboxWorkspace,
    workspacesMatchForSharedSandbox,
} from "../../dist/index.js";
import { prepareWorkspace, prepareWorkspaceExtras } from "../../dist/workspace.js";
import { SessionManager, formatManagedFoldersHint, withManagedBuiltInToolHint } from "../../dist/session-manager.js";
import { folderAccessOf, isReadOnlyPath, readOnlyMessage, showWritableSubfolder } from "../../dist/workspace-files.js";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { MARKER_FILE, createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { formatToolsSandboxWorkspace } from "../../../app/ui/core/src/tools-sandbox.js";

const linuxOnly = process.platform !== "linux" && "sandbox folders need Linux";
const ANA = { provider: "idp", subject: "ana", email: "ana@example.invalid", displayName: "Ana" };
const MINE = "users/ana_example.invalid";
const signal = () => new AbortController().signal;
const cleanups = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

const home = { name: "home", sourceRef: "src-home", checkoutRef: null, readOnly: true, writableSubfolder: ".sandbox/aks", required: false };
const work = { name: "work", sourceRef: "src-work", checkoutRef: "chk-work", readOnly: false, required: true };
const workspaceOf = (folders, workingDirectory) => ({ workspaceRef: "wsref-1", revision: computeToolsSandboxWorkspaceRevision({ folders }), folders, workingDirectory });

describe("F: a read-only folder with one writable folder inside", () => {
    it("is part of the workspace's revision, and of the check that two members have the same folders", () => {
        const { writableSubfolder: _none, ...closed } = home;
        const open = { ...closed, readOnly: false };
        const revisions = [home, closed, open, { ...home, writableSubfolder: ".sandbox/docker" }].map((folder) => computeToolsSandboxWorkspaceRevision({ folders: [folder] }));
        assert.equal(new Set(revisions).size, 4);
        const at = { folder: "home", relativePath: "" };
        const one = workspaceOf([home], at);
        assert.equal(workspacesMatchForSharedSandbox(one, workspaceOf([home], at)).ok, true);
        assert.equal(workspacesMatchForSharedSandbox(one, { ...workspaceOf([closed], at), revision: one.revision }).code, "WORKSPACE_MISMATCH");
    });

    it("starts in the writable folder when the working directory is the top of the folder", () => {
        assert.deepEqual(validateToolsSandboxWorkspace(workspaceOf([home], { folder: "home", relativePath: "" })).workingDirectory, { folder: "home", relativePath: ".sandbox/aks" });
        assert.deepEqual(validateToolsSandboxWorkspace(workspaceOf([home], { folder: "home", relativePath: ".sandbox/aks/a" })).workingDirectory, { folder: "home", relativePath: ".sandbox/aks/a" });
        assert.deepEqual(validateToolsSandboxWorkspace(workspaceOf([work, home], { folder: "work", relativePath: "" })).workingDirectory, { folder: "work", relativePath: "" });
    });

    it("takes only the folder of a provider, and refuses a folder that is writable or a checkout", () => {
        const names = ["sandbox", "aks", ".github", ".sandbox", ".sandbox/", ".sandbox/aks/", ".sandbox/aks/x", ".sandbox/..", ".sandbox/.", ".sandbox/.git", ".sandbox//aks", "./.sandbox/aks",
            "/.sandbox/aks", ".sandbox\\aks", ".Sandbox/aks", ".sandbox/a:b", ".sandbox/a%3ab", ".sandbox/%61ks", ".sandbox/a%2Fb", ".sandbox/%", ".github/aks", "a/b", "..", "", 1];
        for (const bad of [...names.map((writableSubfolder) => ({ writableSubfolder })), { readOnly: false }, { checkoutRef: "chk-1" }]) {
            assert.throws(() => computeToolsSandboxWorkspaceRevision({ folders: [{ ...home, ...bad }] }), /writableSubfolder/, JSON.stringify(bad));
        }
        assert.equal(sandboxHomeFolder("a:b"), ".sandbox/a%3Ab");
        assert.ok(computeToolsSandboxWorkspaceRevision({ folders: [{ ...home, writableSubfolder: sandboxHomeFolder("a:b") }] }));
        for (const bad of ["", "..", "a/b", ".aks", undefined]) assert.throws(() => sandboxHomeFolder(bad), { code: "INVALID_INPUT" }, String(bad));
    });

    it("the folder provider is asked for one sandbox provider, and may not answer with the folder of another", async () => {
        const asked = [];
        const answer = (request, writableSubfolder) => {
            asked.push(request.providerId);
            return { ok: true, workspaceRef: "wsref-1", workspace: workspaceOf([{ ...home, writableSubfolder }], { folder: "home", relativePath: "" }) };
        };
        let folder = sandboxHomeFolder;
        const child = {
            listRoots: async () => [{ name: "home", path: "/ws/home" }], ensureAttached: async () => ({ ok: true, path: "/ws/home" }), release: async () => {}, releaseSandbox: async () => ({ ok: true }),
            describeForSandbox: async (request) => answer(request, folder(request.providerId)), retainForSandbox: async (request) => answer(request, folder(request.providerId)),
        };
        const base = { owner: ANA, profileId: "p", profileRevision: "1", sandboxId: "box-1", signal: signal() };
        const workspace = { schema: 1, root: "home", folder: "ana" };
        const target = { lifetime: "dedicated", sandboxId: "box-1", sessionId: "s1", rootSessionId: "s1", workspace, defaults: null };
        for (const provider of [child, combineWorkspaceProviders([child])]) {
            folder = sandboxHomeFolder;
            for (const providerId of ["aks", "docker"]) {
                asked.length = 0;
                const described = await describeWorkspaceForSandbox(provider, { ...base, providerId, target });
                assert.deepEqual([described.workspace.folders[0].writableSubfolder, described.workspace.workingDirectory.relativePath], [`.sandbox/${providerId}`, `.sandbox/${providerId}`]);
                const retained = await retainWorkspaceForSandbox(provider, { ...base, providerId, workspace, defaults: null });
                assert.equal(retained.workspace.folders[0].writableSubfolder, `.sandbox/${providerId}`);
                assert.ok(asked.length >= 2 && asked.every((one) => one === providerId), JSON.stringify(asked));
            }
            folder = () => ".sandbox/docker";
            await assert.rejects(describeWorkspaceForSandbox(provider, { ...base, providerId: "aks", target }), /is not the folder of sandbox provider "aks"/);
            await assert.rejects(retainWorkspaceForSandbox(provider, { ...base, providerId: "aks", workspace, defaults: null }), /is not the folder of sandbox provider "aks"/);
        }
    });
});

describe("P: which paths can change", () => {
    it("only what is inside the writable folder, never the folder itself", () => {
        const readOnly = ["AGENTS.md", ".github/skills/x/SKILL.md", "", ".", "sandbox/x", ".sandbox", ".sandbox/x", ".sandbox/aks", ".sandbox/aks/", ".sandbox/aks/../x", ".sandbox/aksx/a", ".sandbox/docker", ".sandbox/docker/x", "x/.sandbox/aks/a", "../x"];
        for (const one of readOnly) assert.equal(isReadOnlyPath(home, one), true, one);
        for (const one of [".sandbox/aks/a.txt", ".sandbox/aks/a/b", "./.sandbox/aks/a.txt"]) assert.equal(isReadOnlyPath(home, one), false, one);
        assert.equal(isReadOnlyPath(home, ".sandbox/aks", "inside"), false, "new files go into it");
        for (const one of ["", ".sandbox", ".sandbox/docker"]) assert.equal(isReadOnlyPath(home, one, "inside"), true, one);
        assert.equal(isReadOnlyPath({ readOnly: true }, ".sandbox/aks/a.txt"), true);
        assert.equal(isReadOnlyPath({}, "AGENTS.md"), false);
        assert.deepEqual([folderAccessOf(home), folderAccessOf(work), folderAccessOf({ readOnly: true })],
            [{ readOnly: true, writableSubfolder: ".sandbox/aks" }, {}, { readOnly: true }]);
        assert.match(readOnlyMessage(home), /only files in its folder "\.sandbox\/aks" can be changed/);
    });

    it("a refused write names the folder that can be written", () => {
        const says = (folders, operation) => resolveCheckoutWriterPlan(workspaceOf(folders, { folder: "home", relativePath: "" }), operation).message;
        assert.equal(says([home], { kind: "portal_file_write", folder: "home", path: "report.txt" }), 'Folder "home" is read-only; only files in its folder ".sandbox/aks" can be changed.');
        assert.equal(says([home], { kind: "portal_file_move", folder: "home", path: ".sandbox/aks/a", toPath: "a" }), 'Destination folder "home" is read-only; only files in its folder ".sandbox/aks" can be changed.');
        const { writableSubfolder: _none, ...closed } = home;
        assert.equal(says([closed], { kind: "portal_file_write", folder: "home", path: "report.txt" }), 'Folder "home" is read-only.');
    });

    it("a planned write or move follows the same rule", () => {
        const workspace = workspaceOf([work, home], { folder: "work", relativePath: "" });
        const plan = (operation) => { const answer = resolveCheckoutWriterPlan(workspace, operation); return answer.ok ? answer.checkoutRefs : answer.code; };
        assert.equal(plan({ kind: "portal_file_write", folder: "home", path: "AGENTS.md" }), "WORKSPACE_FORBIDDEN");
        assert.equal(plan({ kind: "portal_file_write", folder: "home" }), "WORKSPACE_FORBIDDEN", "without a path nothing is assumed");
        assert.deepEqual(plan({ kind: "portal_file_write", folder: "home", path: ".sandbox/aks/a.txt" }), []);
        assert.equal(plan({ kind: "portal_file_move", folder: "home", path: ".sandbox/aks/a.txt", toPath: "AGENTS.md" }), "WORKSPACE_FORBIDDEN");
        assert.equal(plan({ kind: "portal_file_move", folder: "home", path: "AGENTS.md", toPath: ".sandbox/aks/a.txt" }), "WORKSPACE_FORBIDDEN");
        assert.deepEqual(plan({ kind: "portal_file_move", folder: "home", toFolder: "work", path: ".sandbox/aks/a.txt", toPath: "a.txt" }), ["chk-work"]);
    });

    it("the person changes all of the home, but not the folder that the sandbox has mounted, nor the folders above it", () => {
        const fixed = [".sandbox", ".sandbox/", ".sandbox/aks", "./.sandbox/aks/", "x/../.sandbox/aks", ""];
        for (const one of fixed) assert.equal(isReadOnlyPath(home, one, "entry", "person"), true, one);
        for (const one of ["AGENTS.md", ".github/skills/x/SKILL.md", ".sandbox/docker", ".sandbox/docker/x", ".sandbox/new", ".sandbox/aks/a.txt", "sandbox"]) assert.equal(isReadOnlyPath(home, one, "entry", "person"), false, one);
        for (const one of ["", ".github", ".sandbox", ".sandbox/aks"]) assert.equal(isReadOnlyPath(home, one, "inside", "person"), false, one);
        assert.equal(isReadOnlyPath({ readOnly: true }, "a.txt", "entry", "person"), true, "a read-only folder without such a part stays read-only");
        const workspace = workspaceOf([work, home], { folder: "work", relativePath: "" });
        const plan = (operation) => { const answer = resolveCheckoutWriterPlan(workspace, operation); return answer.ok ? "ok" : answer.message; };
        const write = { kind: "portal_file_write", folder: "home", path: "AGENTS.md" };
        assert.deepEqual([plan({ ...write, byPerson: true }), plan(write)], ["ok", 'Folder "home" is read-only; only files in its folder ".sandbox/aks" can be changed.']);
        const move = { kind: "portal_file_move", folder: "home", path: ".sandbox/aks/.github/skills/x", toPath: ".github/skills/x" };
        assert.equal(plan({ ...move, byPerson: true }), "ok");
        assert.match(plan(move), /^Destination folder "home" is read-only/);
        for (const change of [{ path: ".sandbox/aks" }, { path: ".sandbox" }, { toPath: ".sandbox/aks" }]) assert.match(plan({ ...move, byPerson: true, ...change }), /cannot be renamed, moved or deleted here/, JSON.stringify(change));
    });

    it("a list marks what the person cannot rename, and for the sandbox where new files go", () => {
        const listed = (names, at, by) => {
            const result = { entries: names.map((name) => ({ name, kind: "dir", ...(by === "person" ? {} : { readOnly: true }) })) };
            showWritableSubfolder(result, home, at, by);
            return result.entries.map(({ name, readOnly, fixed }) => [name, readOnly === true, fixed === true]);
        };
        assert.deepEqual(listed([".github", ".sandbox"], "", "person"), [[".github", false, false], [".sandbox", false, true]]);
        assert.deepEqual(listed(["aks", "docker"], ".sandbox", "person"), [["aks", false, true], ["docker", false, false]]);
        assert.deepEqual(listed(["aks"], ".sandbox/aks", "person"), [["aks", false, false]]);
        assert.deepEqual(listed([".github", ".sandbox"], ""), [[".github", true, false], [".sandbox", true, false]]);
        assert.deepEqual(listed(["aks", "docker"], ".sandbox"), [["aks", false, false], ["docker", true, false]]);
    });
});

/** The example's providers with the real service. */
async function start() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-home-readonly-")));
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
    const roots = Object.fromEntries(["git", "home", "shared"].map((name) => [name, path.join(base, name)]));
    for (const dir of Object.values(roots)) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, MARKER_FILE), "ok\n"); }
    fs.mkdirSync(path.join(roots.home, "users"));
    const hostToken = "home-readonly-test-token";
    const service = createRepoService({
        root: roots.git, rootName: "git", stateFile: path.join(base, "state.json"), hostToken, repos: {}, log: () => {}, idleCloneMs: 0,
        extraRoots: { home: { path: roots.home, kind: "home", readOnly: false }, shared: { path: roots.shared, kind: "shared", readOnly: true } },
    });
    cleanups.push(() => service.close());
    const serviceUrl = await service.listen(0);
    const homeProvider = createHomeProvider({
        root: { name: "home", path: roots.home }, getCatalog: () => ({ getSession: async () => ({ owner: ANA }) }), defaultExtras: ["shared"], serviceUrl, hostToken,
    });
    const provider = combineWorkspaceProviders([
        createRepoWorkspaceProvider({ roots: [{ name: "git", path: roots.git }], serviceUrls: { git: serviceUrl }, hostToken }),
        createPlainRootProvider({ roots: [{ name: "shared", path: roots.shared, readOnly: true }], serviceUrl, hostToken }),
        homeProvider,
    ]);
    const mine = path.join(roots.home, MINE);
    const defaults = { workingFolder: { name: "home", root: "home", folder: MINE }, extra: [{ name: "shared", root: "shared" }] };
    const base2 = { owner: ANA, providerId: "aks", profileId: "p", profileRevision: "1" };
    const describeIt = (required = false, providerId = "aks") => describeWorkspaceForSandbox(provider, {
        ...base2, providerId, signal: signal(), target: { lifetime: "dedicated", sandboxId: "box-1", sessionId: "s1", rootSessionId: "s1", workspace: null,
            defaults: required ? { ...defaults, workingFolder: { ...defaults.workingFolder, required } } : defaults },
    });
    const attach = (folder, more = {}) => ({
        sessionId: "s1", rootSessionId: "s1", workspace: { schema: 1, root: "home", folder }, revision: 1, workerNodeId: "w1", turnIndex: 1, purpose: "turn", ...more,
    });
    return { roots, provider, homeProvider, mine, defaults, base: base2, describeIt, attach };
}

const homeOf = (described) => described.workspace.folders.find((one) => one.name === "home");
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=Ana", "-c", "user.email=ana@example.invalid", ...args], { encoding: "utf8" }).trim();

describe("H: the home provider of the example", { skip: linuxOnly }, () => {
    it("gives a Dedicated sandbox the home folder for reading, and the folder of its provider to write and to start in", async () => {
        const s = await start();
        const described = await s.describeIt();
        assert.equal(described.ok, true, JSON.stringify(described));
        assert.deepEqual([homeOf(described).readOnly, homeOf(described).writableSubfolder], [true, ".sandbox/aks"]);
        assert.deepEqual(described.workspace.workingDirectory, { folder: "home", relativePath: ".sandbox/aks" });
        assert.ok(fs.statSync(path.join(s.mine, ".sandbox/aks")).isDirectory(), "the folder exists before a pod mounts it");
        assert.ok(fs.existsSync(path.join(s.mine, "AGENTS.md")), "the starter files are in the home folder");
        assert.deepEqual(fs.readdirSync(path.join(s.mine, ".sandbox/aks")), []);
        fs.writeFileSync(path.join(s.mine, ".sandbox/aks/note.txt"), "kept");
        assert.deepEqual(await s.describeIt(), described, "the same at the next turn");
        assert.equal(fs.readFileSync(path.join(s.mine, ".sandbox/aks/note.txt"), "utf8"), "kept");
    });

    it("gives two providers of one person two folders, and two sandboxes of one provider the same", async () => {
        const s = await start();
        const [aks, docker, odd] = [await s.describeIt(), await s.describeIt(false, "docker"), await s.describeIt(false, "a:b")];
        assert.deepEqual([aks, docker, odd].map((one) => homeOf(one).writableSubfolder), [".sandbox/aks", ".sandbox/docker", ".sandbox/a%3Ab"]);
        assert.deepEqual(fs.readdirSync(path.join(s.mine, ".sandbox")).sort(), ["a%3Ab", "aks", "docker"]);
        assert.equal(new Set([aks, docker, odd].map((one) => one.workspace.revision)).size, 3, "another folder is another mount");
        assert.deepEqual(await s.describeIt(), aks, "another provider changes nothing for this one");
    });

    it("gives a Shared sandbox the same, also when it is described again", async () => {
        const s = await start();
        for (const providerId of ["aks", "docker"]) {
            const base = { ...s.base, providerId, sandboxId: `team-${providerId}` };
            const kept = await retainWorkspaceForSandbox(s.provider, { ...base, workspace: null, defaults: s.defaults, signal: signal() });
            assert.equal(kept.ok, true, JSON.stringify(kept));
            for (const workingDirectory of [undefined, { folder: "home", relativePath: "" }]) {
                const again = await describeWorkspaceForSandbox(s.provider, {
                    ...base, target: { lifetime: "shared", sandboxId: base.sandboxId, workspaceRef: kept.workspaceRef, ...(workingDirectory ? { workingDirectory } : {}) }, signal: signal(),
                });
                assert.equal(again.ok, true, JSON.stringify(again));
                assert.equal(again.workspace.revision, kept.workspace.revision);
                assert.equal(homeOf(again).writableSubfolder, `.sandbox/${providerId}`);
                assert.deepEqual(again.workspace.workingDirectory, { folder: "home", relativePath: `.sandbox/${providerId}` });
            }
        }
    });

    it("refuses a link or a file in the place of one of the two folders, for good, and says what to do", async () => {
        const s = await start();
        const outside = path.join(s.mine, ".github");
        fs.mkdirSync(outside, { recursive: true });
        const before = fs.readdirSync(outside);
        // A sandbox could write where a link points.
        for (const place of [".sandbox", ".sandbox/aks"]) {
            const at = path.join(s.mine, place);
            fs.rmSync(path.join(s.mine, ".sandbox"), { recursive: true, force: true });
            fs.mkdirSync(path.dirname(at), { recursive: true });
            for (const [kind, make] of [["link", () => fs.symlinkSync(outside, at)], ["link", () => fs.symlinkSync("nowhere", at)], ["file", () => fs.writeFileSync(at, "")]]) {
                make();
                const refused = await s.describeIt(true);
                assert.deepEqual([refused.code, refused.retryable], ["WORKSPACE_FORBIDDEN", false], `${place} ${kind}`);
                const why = `${MINE}/${place} is a ${kind}, and a sandbox needs a folder there. Rename the ${kind}, and try again.`;
                assert.ok(refused.message.includes(why), refused.message);
                // An optional home: the sandbox runs without it, and the person reads the same reason.
                const without = await s.describeIt();
                assert.deepEqual([without.ok, without.workspace, without.missingHome.code], [true, null, "WORKSPACE_FORBIDDEN"], kind);
                assert.ok(without.missingHome.message.includes(why), without.missingHome.message);
                assert.deepEqual(fs.readdirSync(outside), before, "nothing was made where the link points");
                assert.equal((await s.describeIt(false, "docker")).workspace !== null, place === ".sandbox/aks", "a wrong folder of one provider does not matter to another one");
                fs.rmSync(at);
            }
        }
        assert.equal((await s.describeIt()).ok, true);
    });

    it("refuses a request that does not say which provider asks", async () => {
        const s = await start();
        for (const providerId of [undefined, "", "../x", "a/b"]) {
            const refused = await s.homeProvider.describeForSandbox({
                ...s.base, providerId, signal: signal(),
                target: { lifetime: "dedicated", sandboxId: "box-1", sessionId: "s1", rootSessionId: "s1", workspace: { schema: 1, root: "home", folder: MINE }, defaults: null },
            });
            assert.deepEqual([refused.ok, refused.code, refused.retryable], [false, "WORKSPACE_FORBIDDEN", false], String(providerId));
            assert.match(refused.message, /providerId/);
        }
        assert.equal(fs.existsSync(path.join(s.mine, ".sandbox")), false, "nothing was made");
    });

    it("works with a git repository in the folder, and with a home that is one", async () => {
        const s = await start();
        const first = await s.describeIt();
        const project = path.join(s.mine, ".sandbox/aks/project");
        fs.mkdirSync(project);
        for (const repo of [project, s.mine]) {
            git(repo, "init", "-q");
            git(repo, "commit", "-q", "--allow-empty", "-m", "one");
            assert.deepEqual(await s.describeIt(), first);
            assert.equal(git(project, "rev-parse", "--show-toplevel"), project);
        }
        assert.equal((await s.describeIt(false, "docker")).ok, true);
    });
});

/** Everything that a session on the Worker follows, in one folder. */
function plant(dir) {
    fs.mkdirSync(path.join(dir, ".github/skills/planted"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".github/agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "PLANTED\n");
    fs.writeFileSync(path.join(dir, ".github/copilot-instructions.md"), "PLANTED\n");
    fs.writeFileSync(path.join(dir, ".github/skills/planted/SKILL.md"), "---\nname: planted\ndescription: PLANTED\n---\nPLANTED\n");
    fs.writeFileSync(path.join(dir, ".github/agents/planted.agent.md"), "---\nname: planted\ndescription: PLANTED\n---\nPLANTED\n");
}

describe("W: a session on the Worker", { skip: linuxOnly }, () => {
    it("adopts nothing below .sandbox, and still everything from the home folder", async () => {
        const s = await start();
        await s.describeIt();
        await s.describeIt(false, "docker");
        const inside = [".sandbox", ".sandbox/aks", ".sandbox/docker", ".sandbox/aks/project"];
        for (const folder of inside) plant(path.join(s.mine, folder));
        plant(s.mine);
        plant(path.join(s.mine, ".sandboxes"));
        fs.symlinkSync(".sandbox/aks/project", path.join(s.mine, "link"));
        // With git too: a repository in the folder, and a home that is one.
        for (const repo of [null, path.join(s.mine, ".sandbox/aks/project"), s.mine]) {
            if (repo) git(repo, "init", "-q");
            for (const folder of [...inside, "link"]) {
                const there = await prepareWorkspace(s.provider, s.attach(`${MINE}/${folder}`));
                assert.equal(there.ok, true, JSON.stringify(there));
                assert.deepEqual([there.sandboxWritable, there.adopt, there.repo], [true, undefined, undefined], folder);
            }
            const top = await prepareWorkspace(s.provider, s.attach(MINE));
            assert.equal(top.sandboxWritable, undefined);
            assert.deepEqual([top.adopt.instructions, top.adopt.skills, top.adopt.agents], [true, true, true]);
            assert.equal(JSON.stringify(top.repo).includes(".sandbox"), false);
        }
        assert.equal((await prepareWorkspace(s.provider, s.attach(`${MINE}/.sandboxes`))).sandboxWritable, undefined, "only this name");
        const [extra] = await prepareWorkspaceExtras(s.provider, { ...s.attach(""), workspace: { schema: 1, root: "git", extra: { home: { root: "home", folder: MINE } } } }, { adoptFrom: "home" });
        assert.ok(extra.adopt.skills);
    });

    it("the example itself says so, by the real path", async () => {
        const s = await start();
        await s.describeIt();
        fs.symlinkSync(".sandbox/aks", path.join(s.mine, "link"));
        for (const [folder, writable] of [[".sandbox", true], [".sandbox/aks", true], ["link", true], ["", undefined]]) {
            const answer = await s.homeProvider.ensureAttached(s.attach(path.posix.join(MINE, folder)));
            assert.deepEqual([answer.ok, answer.sandboxWritable, answer.adopt === undefined], [true, writable, writable === true], folder);
        }
    });

    it("a provider that asks to adopt from such a folder is not followed", async () => {
        const s = await start();
        const dir = path.join(s.roots.shared, "x");
        plant(dir);
        const provider = {
            listRoots: async () => [{ name: "shared", path: s.roots.shared }],
            ensureAttached: async () => ({ ok: true, path: dir, sandboxWritable: true, adopt: { agents: true, skills: true, instructions: true, folder: true } }),
        };
        const prepared = await prepareWorkspace(provider, { ...s.attach("x"), workspace: { schema: 1, root: "shared", folder: "x" } });
        assert.deepEqual([prepared.ok, prepared.adopt, prepared.repo], [true, undefined, undefined]);
    });

    it("the CLI gets options that keep it from such files", async (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-home-readonly-cli-"));
        const configs = [];
        const manager = new SessionManager(undefined, null, {}, dir);
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        const open = async (config) => {
            configs.push(config);
            fs.mkdirSync(path.join(dir, config.sessionId), { recursive: true });
            return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
        };
        manager.ensureClient = async () => ({ createSession: open, resumeSession: async (_id, config) => open(config), deleteSession: async () => {} });
        t.after(async () => {
            for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
            fs.rmSync(dir, { recursive: true, force: true });
        });
        const keys = ["skipCustomInstructions", "enableOnDemandInstructionDiscovery", "enableConfigDiscovery", "enableHostGitOperations", "enableFileHooks"];
        const adopt = { agents: false, skills: false, instructions: true };
        let turnIndex = 0;
        const optionsFor = async (sandboxWritable) => {
            await manager.getOrCreate("s1", {
                workspace: { schema: 1, root: "home", folder: "me" },
                workspaceAttach: {
                    root: "home", rootPath: "/ws/home", path: "/ws/home/me", realPath: "/ws/home/me",
                    ...(sandboxWritable ? { sandboxWritable } : { adopt }),
                },
            }, { turnIndex: turnIndex++ });
            return keys.map((key) => configs.at(-1)[key]);
        };
        assert.deepEqual(await optionsFor(undefined), [false, undefined, undefined, undefined, false], "as before");
        assert.deepEqual(await optionsFor(true), [true, false, false, false, false]);
        assert.equal(configs.length, 2, "a warm session gets the new options at its next turn");
    });
});

describe("N: what people and agents are told", () => {
    it("the agent knows where it can write, and that this wins over other instructions", { skip: linuxOnly }, () => {
        const note = formatManagedFoldersHint([home, { name: "shared", readOnly: true }, { name: "git-objects-app", readOnly: true }, work],
            { home: "/ws/home/users/ana", shared: "/ws/shared", work: "/ws/git/x" });
        assert.match(note, /You can read all of your user's own folder \/ws\/home\/users\/ana\. In it, you can write only in \/ws\/home\/users\/ana\/\.sandbox\/aks\./);
        assert.match(note, /also when other instructions tell you to save them elsewhere/);
        assert.match(note, /You can only read \/ws\/shared\.$/);
        assert.match(note, /When your user wants a skill or an agent for later sessions, write it there: skills in \S+\/\.sandbox\/aks\/\.github\/skills\/<name>\/SKILL\.md \(it must start with the head --- name, description ---\), agents in \S+\/\.sandbox\/aks\/\.github\/agents\/<name>\.agent\.md\. Every session/);
        assert.match(note, /Only your user can change the rest of \/ws\/home\/users\/ana, for example in the Workspace tab of the portal\. If they ask you for such a change, or for a skill or an agent in all their sessions, tell them to do it in that tab, and give them the path and the text\./);
        const silent = formatManagedFoldersHint([home], { home: "/ws/home/users/ana" }, { skills: false, agents: false });
        assert.equal(/skill|agent/.test(silent), false, "a deployment that loads nothing from the home does not promise it");
        assert.equal(formatManagedFoldersHint([{ name: "shared", readOnly: true }, work], { shared: "/ws/shared", work: "/x" }), null);
        const message = withManagedBuiltInToolHint({ mode: "append", content: "BASE" }, ["view"], null, { folders: note });
        assert.ok(message.content.includes(note));
    });

    it("the person sees which part of a folder is writable", () => {
        const { folders } = formatToolsSandboxWorkspace({ folders: [home, { name: "shared", readOnly: true }, work] });
        assert.deepEqual(folders.map((folder) => folder.accessLabel), ["read-only, except .sandbox/aks", "read-only", "read-write"]);
    });
});
