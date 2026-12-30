/**
 * Unit 3 RED/GREEN behavior tests: live workspace Describe / Retain / Release,
 * named sandbox checkouts under `sandboxes/<sandboxId>/<repo>`, Git alternates
 * object-dependency verification, combined multi-root providers, worker
 * attach/release isolation, dirty-work preservation, and Worker exclusion.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    combineWorkspaceProviders,
    prepareWorkspace,
    assertProviderSupportsWorkspaceRef,
    computeToolsSandboxWorkspaceRevision,
    describeWorkspaceForSandbox,
    retainWorkspaceForSandbox,
    releaseWorkspaceForSandbox,
    validateToolsSandboxWorkspace,
    workspacesMatchForSharedSandbox,
    ToolsSandboxError,
} from "../../dist/index.js";
import { hasSandboxFolders } from "../../dist/workspace-defaults.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const OWNER_ANA = { provider: "idp", subject: "user-ana", displayName: "Ana" };
const OWNER_BEN = { provider: "idp", subject: "user-ben", displayName: "Ben" };
const OWNER_SYSTEM = { provider: "system", subject: "system" };

function assertOpaqueRef(value, label) {
    assert.equal(typeof value, "string", `${label} must be a string`);
    assert.ok(value.length > 0, `${label} must be non-empty`);
    assert.equal(value.startsWith("/"), false, `${label} must be opaque, not an absolute host path: ${value}`);
    assert.equal(/^[A-Za-z]:[\\/]/.test(value), false, `${label} must not be a Windows path: ${value}`);
    assert.equal(value.includes("://"), false, `${label} must not contain a URL or credentials: ${value}`);
    assert.equal(value.includes(".."), false, `${label} must not contain path traversal: ${value}`);
}

describe("Unit 3: WorkspaceProvider sandbox capabilities and validation", () => {
    it("fails clearly with WORKSPACE_UNSUPPORTED when a provider lacks sandbox hooks", async () => {
        const stockProvider = {
            async listRoots() { return [{ name: "a", path: "/tmp/unused" }]; },
            async ensureAttached() { return { ok: true, path: "/tmp/unused" }; },
        };
        const ac = new AbortController();

        await assert.rejects(
            () => retainWorkspaceForSandbox(stockProvider, {
                sandboxId: "box-1",
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                workspace: { schema: 1, root: "a", folder: "cart" },
                defaults: null,
                signal: ac.signal,
            }),
            (err) => err?.code === "WORKSPACE_UNSUPPORTED",
        );

        await assert.rejects(
            () => describeWorkspaceForSandbox(stockProvider, {
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                target: {
                    lifetime: "dedicated",
                    sandboxId: "sbx-ded-1",
                    sessionId: "sess-1",
                    rootSessionId: "tree-1",
                    workspace: { schema: 1, root: "a", folder: "sessions/tree-1/cart" },
                    defaults: null,
                },
                signal: ac.signal,
            }),
            (err) => err?.code === "WORKSPACE_UNSUPPORTED",
        );
    });

    it("gates workspaceRef on validateWorkspaceSandboxCapabilities and refuses stock providers before calling ensureAttached", async () => {
        let attachCalls = 0;
        const stockProvider = {
            async listRoots() { return [{ name: "a", path: "/tmp/unused" }]; },
            async ensureAttached() {
                attachCalls += 1;
                return { ok: true, path: "/tmp/unused" };
            },
        };

        assert.throws(
            () => assertProviderSupportsWorkspaceRef(stockProvider, "wsref:box-42"),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_UNSUPPORTED",
        );

        const prepared = await prepareWorkspace(stockProvider, {
            sessionId: "sess-1",
            rootSessionId: "tree-1",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-42/cart" },
            workspaceRef: "wsref:box-42",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(prepared.ok, false);
        assert.equal(prepared.code, "WORKSPACE_UNSUPPORTED");
        assert.equal(attachCalls, 0, "stock provider ensureAttached must never be called when workspaceRef is unsupported");

        // A combined provider whose routed child lacks sandbox capabilities must also refuse workspaceRef.
        let stockChildCalls = 0;
        const stockChild = {
            async listRoots() { return [{ name: "legacy", path: "/tmp/legacy" }]; },
            async ensureAttached() {
                stockChildCalls += 1;
                return { ok: true, path: "/tmp/legacy" };
            },
        };
        const sandboxCapable = {
            async listRoots() { return [{ name: "a", path: "/tmp/a" }]; },
            async ensureAttached() { return { ok: true, path: "/tmp/a" }; },
            async retainForSandbox() { return { ok: true, workspaceRef: "wsref:ok", workspace: null }; },
            async describeForSandbox() { return { ok: true, workspace: null }; },
            async releaseSandbox() { return { ok: true }; },
        };
        const mixed = combineWorkspaceProviders([sandboxCapable, stockChild]);
        const mixedAttach = await mixed.ensureAttached({
            sessionId: "sess-1",
            rootSessionId: "tree-1",
            workspace: { schema: 1, root: "legacy", folder: "sub" },
            workspaceRef: "wsref:box-42",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(mixedAttach.ok, false);
        assert.equal(mixedAttach.code, "WORKSPACE_UNSUPPORTED");
        assert.equal(stockChildCalls, 0);
    });

    it("omits workspace (returns null) for dedicated target when there are zero folders", async () => {
        const stockProvider = {
            async listRoots() { return []; },
            async ensureAttached() { return { ok: false, code: "WORKSPACE_ROOT_UNKNOWN", message: "none" }; },
        };
        const res = await describeWorkspaceForSandbox(stockProvider, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-empty",
                sessionId: "sess-empty",
                rootSessionId: "tree-empty",
                workspace: null,
                defaults: null,
            },
            signal: new AbortController().signal,
        });
        assert.deepEqual(res, { ok: true, workspace: null });
    });

    it("default extra folders without a home are no folders: the provider is asked for none", async () => {
        const asked = [];
        const provider = {
            async listRoots() { return []; },
            async ensureAttached() { return { ok: false, code: "WORKSPACE_ROOT_UNKNOWN", message: "none" }; },
            async describeForSandbox({ target }) { asked.push(target.defaults); return { ok: true, workspace: null }; },
        };
        const defaults = { workingFolder: null, extra: [{ name: "shared", root: "shared" }] };
        const res = await describeWorkspaceForSandbox(provider, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "dedicated", sandboxId: "sbx-extra", sessionId: "sess-extra", rootSessionId: "tree-extra", workspace: null, defaults },
            signal: new AbortController().signal,
        });
        assert.deepEqual(res, { ok: true, workspace: null });
        assert.deepEqual(asked, [null]);
        assert.equal(hasSandboxFolders(null, defaults), false);
        assert.equal(hasSandboxFolders({ schema: 1, root: "a" }, defaults), true);
        assert.equal(hasSandboxFolders(null, { ...defaults, workingFolder: { root: "home", folder: "users/ana" } }), true);
    });

    it("rejects non-opaque folder refs, empty non-null workspace, and hidden writable checkouts", () => {
        assert.throws(
            () => validateToolsSandboxWorkspace({
                workspaceRef: "wsref-1",
                revision: "rev-1",
                folders: [],
                workingDirectory: null,
            }),
            (err) => err?.code === "INVALID_INPUT",
        );

        assert.throws(
            () => validateToolsSandboxWorkspace({
                workspaceRef: "wsref-1",
                revision: "rev-1",
                folders: [{ name: "work", sourceRef: "/ws/a/sandboxes/box-42/cart", checkoutRef: "chk-1", readOnly: false, required: true }],
                workingDirectory: null,
            }),
            (err) => err?.code === "INVALID_INPUT",
        );

        // A writable folder with checkoutRef: null must not alias a folder carrying a checkoutRef.
        assert.throws(
            () => validateToolsSandboxWorkspace({
                workspaceRef: "wsref-1",
                revision: "rev-1",
                folders: [
                    { name: "work", sourceRef: "folder:abc", checkoutRef: "checkout:abc", readOnly: false, required: true },
                    { name: "sneaky", sourceRef: "folder:abc", checkoutRef: null, readOnly: false, required: false },
                ],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            (err) => err?.code === "INVALID_INPUT",
        );
    });

    it("computes revision from backing identities, access modes and dependencies, ignoring workingDirectory", () => {
        const foldersA = [
            { name: "work", sourceRef: "folder:1", checkoutRef: "checkout:1", readOnly: false, required: true },
            { name: "home", sourceRef: "folder:2", checkoutRef: null, readOnly: false, required: false },
        ];
        const rev1 = computeToolsSandboxWorkspaceRevision({ folders: foldersA, dependencies: ["dep:mirror-cart"] });
        const rev2 = computeToolsSandboxWorkspaceRevision({ folders: [...foldersA].reverse(), dependencies: ["dep:mirror-cart"] });
        assert.equal(rev1, rev2, "folder ordering must not alter revision");

        const revReadOnly = computeToolsSandboxWorkspaceRevision({
            folders: [
                { ...foldersA[0], readOnly: true },
                foldersA[1],
            ],
            dependencies: ["dep:mirror-cart"],
        });
        assert.notEqual(rev1, revReadOnly, "access mode change must alter revision");

        const revDepChanged = computeToolsSandboxWorkspaceRevision({ folders: foldersA, dependencies: ["dep:mirror-other"] });
        assert.notEqual(rev1, revDepChanged, "dependency identity change must alter revision");

        const ws1 = { workspaceRef: "wsref:box-42", revision: rev1, folders: foldersA, workingDirectory: { folder: "work", relativePath: "src" } };
        const ws2 = { workspaceRef: "wsref:box-42", revision: rev1, folders: foldersA, workingDirectory: { folder: "work", relativePath: "tests" } };
        assert.equal(workspacesMatchForSharedSandbox(ws1, ws2).ok, true, "different member workingDirectory is allowed on same shared sandbox");

        const wsDifferentAccess = { workspaceRef: "wsref:box-42", revision: revReadOnly, folders: [{ ...foldersA[0], readOnly: true }, foldersA[1]], workingDirectory: null };
        const mismatch = workspacesMatchForSharedSandbox(ws1, wsDifferentAccess);
        assert.equal(mismatch.ok, false);
        assert.equal(mismatch.code, "WORKSPACE_MISMATCH");
    });
});

describe("Unit 3: Repo workspace provider Describe / Retain / Release and live checkout sharing", () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let homeRoot;
    let sharedRoot;
    let extraRoot;
    let stateFile;
    let service;
    let serviceUrl;
    let combined;
    const sessionOwners = new Map();

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-u3-")));
        repoRoot = path.join(baseDir, "a");
        homeRoot = path.join(baseDir, "home");
        sharedRoot = path.join(baseDir, "shared");
        extraRoot = path.join(baseDir, "catalog");
        stateFile = path.join(baseDir, "state", "repo-service.json");

        for (const dir of [repoRoot, homeRoot, sharedRoot, extraRoot]) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, MARKER_FILE), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });
        fs.mkdirSync(path.join(extraRoot, "docs"), { recursive: true });
        fs.writeFileSync(path.join(extraRoot, "docs", "readme.txt"), "catalog\n");

        const TEST_HOST_TOKEN = "u3-provider-test-host-token";
        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile,
            hostToken: TEST_HOST_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
                catalog: { path: extraRoot, kind: "plain", readOnly: false },
            },
            repos: {
                cart: { remote: fixture.remote, adopt: { agents: false, skills: false, instructions: true } },
            },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);

        const repoProvider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            hostToken: TEST_HOST_TOKEN,
            oneWriterPerClone: true,
        });
        const plainProvider = createPlainRootProvider({
            roots: [
                { name: "shared", path: sharedRoot, readOnly: true },
                { name: "catalog", path: extraRoot },
            ],
            serviceUrl,
            hostToken: TEST_HOST_TOKEN,
        });
        const homeProvider = createHomeProvider({
            root: { name: "home", path: homeRoot },
            getCatalog: () => ({
                async getSession(id) { return sessionOwners.get(id) ?? null; },
            }),
            defaultExtras: ["shared"],
            seedDir: null,
            serviceUrl,
            hostToken: TEST_HOST_TOKEN,
        });
        combined = combineWorkspaceProviders([repoProvider, plainProvider, homeProvider]);
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("Describe (dedicated): keeps checkout under sessions/<tree>/<repo>, verifies Git alternates dependency, and ignores file edits in revision", { skip: linuxOnly }, async () => {
        const makeRes = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-ded-1", repo: "cart", sessionId: "sess-ded-1" }),
        });
        const made = await makeRes.json();
        assert.equal(made.workspace.folder, "sessions/tree-ded-1/cart");
        fs.mkdirSync(path.join(made.path, "src"), { recursive: true });
        fs.writeFileSync(path.join(made.path, "src", "total.txt"), "17\n");

        const described = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-ded-1",
                sessionId: "sess-ded-1",
                rootSessionId: "tree-ded-1",
                workspace: {
                    schema: 1,
                    root: "a",
                    folder: "sessions/tree-ded-1/cart/src",
                    extra: { catalog: { root: "catalog", folder: "docs", required: true } },
                },
                defaults: {
                    workingFolder: null,
                    extra: [
                        { name: "home", root: "home", folder: "users/idp-user-ana", home: true },
                        { name: "shared", root: "shared" },
                    ],
                },
            },
            signal: new AbortController().signal,
        });

        assert.equal(described.ok, true, JSON.stringify(described));
        assert.ok(described.workspace);
        assertOpaqueRef(described.workspace.workspaceRef, "workspaceRef");
        assert.deepEqual(described.workspace.workingDirectory, { folder: "work", relativePath: "src" });

        const byName = new Map(described.workspace.folders.map((f) => [f.name, f]));
        assert.ok(byName.has("work"));
        assert.ok(byName.has("home"));
        assert.ok(byName.has("shared"));
        assert.ok(byName.has("catalog"));

        const work = byName.get("work");
        assertOpaqueRef(work.sourceRef, "work.sourceRef");
        assertOpaqueRef(work.checkoutRef, "work.checkoutRef");
        assert.match(work.sourceRef, /^src-[0-9a-f]{24}$/);
        assert.match(work.checkoutRef, /^chk-[0-9a-f]{24}$/);
        assert.equal(work.readOnly, false);
        assert.equal(work.required, true);

        const gitObjects = byName.get("git-objects-cart");
        assert.ok(gitObjects, "must include read-only git-objects dependency folder");
        assert.match(gitObjects.sourceRef, /^src-[0-9a-f]{24}$/);
        assert.equal(gitObjects.checkoutRef, null);
        assert.equal(gitObjects.readOnly, true);
        assert.equal(gitObjects.required, true);

        const home = byName.get("home");
        assert.match(home.sourceRef, /^src-[0-9a-f]{24}$/);
        assert.equal(home.checkoutRef, null, "home folder has null checkoutRef");
        assert.equal(home.readOnly, true);
        assert.equal(home.writableSubfolder, ".sandbox/proc", "one folder in the home stays writable");

        const shared = byName.get("shared");
        assert.match(shared.sourceRef, /^src-[0-9a-f]{24}$/);
        assert.equal(shared.checkoutRef, null, "shared folder has null checkoutRef");
        assert.equal(shared.readOnly, true, "configured readOnly mode must be preserved without silent upgrade");

        const catalog = byName.get("catalog");
        assert.match(catalog.sourceRef, /^src-[0-9a-f]{24}$/);
        assert.equal(catalog.checkoutRef, null);
        assert.equal(catalog.readOnly, false);
        assert.equal(catalog.required, true);

        // File edits must not change workspace revision.
        fs.writeFileSync(path.join(made.path, "src", "total.txt"), "29\n");
        const describe = (folder) => describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-ded-1",
                sessionId: "sess-ded-1",
                rootSessionId: "tree-ded-1",
                workspace: {
                    schema: 1,
                    root: "a",
                    folder,
                    extra: { catalog: { root: "catalog", folder: "docs", required: true } },
                },
                defaults: {
                    workingFolder: null,
                    extra: [
                        { name: "home", root: "home", folder: "users/idp-user-ana", home: true },
                        { name: "shared", root: "shared" },
                    ],
                },
            },
            signal: new AbortController().signal,
        });
        const describedAfterEdit = await describe("sessions/tree-ded-1/cart/src");
        assert.equal(describedAfterEdit.ok, true);
        assert.equal(describedAfterEdit.workspace.revision, described.workspace.revision, "file edit must not change revision");
        const top = await describe("sessions/tree-ded-1/cart");
        assert.notEqual(top.workspace.revision, described.workspace.revision, "a Dedicated sandbox starts again for another start folder");
        assert.equal(top.workspace.folders.find((f) => f.name === "work").checkoutRef, work.checkoutRef, "subdirectory and root of same clone share canonical checkoutRef");

        // In the home, the start is the sandbox's own folder. Its revision stays the one of earlier versions, so an upgrade restarts no sandbox there.
        const { workspace: atHome } = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA, providerId: "proc", profileId: "p17", profileRevision: "1", signal: new AbortController().signal,
            target: { lifetime: "dedicated", sandboxId: "sbx-ded-1", sessionId: "sess-ded-1", rootSessionId: "tree-ded-1", workspace: null, defaults: { workingFolder: { root: "home", folder: "users/idp-user-ana" }, extra: [] } },
        });
        assert.equal(atHome.workingDirectory.relativePath, ".sandbox/proc");
        assert.equal(atHome.revision, computeToolsSandboxWorkspaceRevision({ folders: atHome.folders }));

        // Corrupting the separate Git alternates object dependency must fail with WORKSPACE_UNAVAILABLE.
        const altPath = path.join(made.path, ".git", "objects", "info", "alternates");
        const origAlt = fs.readFileSync(altPath, "utf8");
        fs.writeFileSync(altPath, "../../missing-mirror/objects\n");
        try {
            const broken = await describeWorkspaceForSandbox(combined, {
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                target: {
                    lifetime: "dedicated",
                    sandboxId: "sbx-ded-1",
                    sessionId: "sess-ded-1",
                    rootSessionId: "tree-ded-1",
                    workspace: { schema: 1, root: "a", folder: "sessions/tree-ded-1/cart" },
                    defaults: null,
                },
                signal: new AbortController().signal,
            });
            assert.equal(broken.ok, false);
            assert.equal(broken.code, "WORKSPACE_UNAVAILABLE");
        } finally {
            fs.writeFileSync(altPath, origAlt);
        }
    });

    it("Describe: refuses another user's home, system owner, and missing required folder; omits missing optional folder", { skip: linuxOnly }, async () => {
        const wrongHome = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-bad-home",
                sessionId: "sess-bad-home",
                rootSessionId: "tree-ded-1",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-ded-1/cart" },
                defaults: {
                    workingFolder: null,
                    extra: [{ name: "home", root: "home", folder: "users/idp-user-ben", home: true, required: true }],
                },
            },
            signal: new AbortController().signal,
        });
        assert.equal(wrongHome.ok, false);
        assert.equal(wrongHome.code, "WORKSPACE_FORBIDDEN");

        const sysAttempt = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_SYSTEM,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-sys",
                sessionId: "sess-sys",
                rootSessionId: "tree-ded-1",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-ded-1/cart" },
                defaults: null,
            },
            signal: new AbortController().signal,
        });
        assert.equal(sysAttempt.ok, false);
        assert.equal(sysAttempt.code, "WORKSPACE_FORBIDDEN");

        const missingRequired = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-miss-req",
                sessionId: "sess-miss-req",
                rootSessionId: "tree-ded-1",
                workspace: {
                    schema: 1,
                    root: "a",
                    folder: "sessions/tree-ded-1/cart",
                    extra: { missing: { root: "catalog", folder: "does-not-exist", required: true } },
                },
                defaults: null,
            },
            signal: new AbortController().signal,
        });
        assert.equal(missingRequired.ok, false);
        assert.equal(missingRequired.code, "WORKSPACE_NOT_FOUND");

        const missingOptional = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-miss-opt",
                sessionId: "sess-miss-opt",
                rootSessionId: "tree-ded-1",
                workspace: {
                    schema: 1,
                    root: "a",
                    folder: "sessions/tree-ded-1/cart",
                    extra: { opt: { root: "catalog", folder: "does-not-exist", required: false } },
                },
                defaults: null,
            },
            signal: new AbortController().signal,
        });
        assert.equal(missingOptional.ok, true);
        assert.equal(missingOptional.workspace.folders.some((f) => f.name === "opt"), false);
    });

    it("Retain / Describe / Worker Attach & Release / Release (named sandbox): pins sandboxes/box-42/cart, excludes uncontrolled Worker, keeps hold across worker release, and preserves dirty work on release", { skip: linuxOnly }, async () => {
        const ac = new AbortController();
        // Step 1: Retain box-42 independently of any session tree.
        const retained = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-42",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: {
                workingFolder: null,
                extra: [
                    { name: "home", root: "home", folder: "users/idp-user-ana", home: true },
                    { name: "shared", root: "shared" },
                ],
            },
            signal: ac.signal,
        });
        assert.equal(retained.ok, true, JSON.stringify(retained));
        assertOpaqueRef(retained.workspaceRef, "retained.workspaceRef");
        assert.ok(retained.workspace);
        assert.equal(retained.workspace.workspaceRef, retained.workspaceRef);
        const retainedWork = retained.workspace.folders.find((f) => f.name === "work");
        assert.match(retainedWork?.sourceRef ?? "", /^src-[0-9a-f]{24}$/);
        assert.match(retainedWork?.checkoutRef ?? "", /^chk-[0-9a-f]{24}$/);
        const retainedGitObj = retained.workspace.folders.find((f) => f.name === "git-objects-cart");
        assert.match(retainedGitObj?.sourceRef ?? "", /^src-[0-9a-f]{24}$/);
        assert.equal(retainedGitObj?.readOnly, true);

        const checkoutPath = path.join(repoRoot, "sandboxes", "box-42", "cart");
        assert.equal(fs.existsSync(checkoutPath), true, "named checkout must live under sandboxes/box-42/cart");
        const alternates = fs.readFileSync(path.join(checkoutPath, ".git", "objects", "info", "alternates"), "utf8").trim();
        assert.equal(path.isAbsolute(alternates), false, "Git alternates must stay relative");
        assert.equal(
            path.resolve(path.join(checkoutPath, ".git", "objects"), alternates),
            path.join(repoRoot, "repos", "cart.git", "objects"),
            "Git alternates must resolve to mirror objects",
        );

        // Idempotent retry returns identical workspaceRef and checkoutRef.
        const retainedAgain = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-42",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: {
                workingFolder: null,
                extra: [
                    { name: "home", root: "home", folder: "users/idp-user-ana", home: true },
                    { name: "shared", root: "shared" },
                ],
            },
            signal: ac.signal,
        });
        assert.equal(retainedAgain.ok, true);
        assert.equal(retainedAgain.workspaceRef, retained.workspaceRef);
        assert.equal(retainedAgain.workspace.revision, retained.workspace.revision);

        // Another owner cannot retain or describe box-42.
        const benDescribe = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_BEN,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: "box-42", workspaceRef: retained.workspaceRef },
            signal: ac.signal,
        });
        assert.equal(benDescribe.ok, false);
        assert.equal(benDescribe.code, "WORKSPACE_FORBIDDEN");

        // Uncontrolled Worker (Null) session without workspaceRef is refused from attaching sandboxes/box-42/cart.
        const unfencedWorker = await prepareWorkspace(combined, {
            sessionId: "sess-null",
            rootSessionId: "tree-null",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-42/cart" },
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(unfencedWorker.ok, false);
        assert.equal(unfencedWorker.code, "WORKSPACE_FORBIDDEN");

        // Two bound sessions (Fix and Review) attach via workspaceRef + authenticated owner and see the exact same live file.
        const fixAttach = await prepareWorkspace(combined, {
            sessionId: "sess-fix",
            rootSessionId: "tree-fix",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-42/cart" },
            workspaceRef: retained.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(fixAttach.ok, true, JSON.stringify(fixAttach));
        assert.equal(fixAttach.realPath, fs.realpathSync(checkoutPath));

        fs.mkdirSync(path.join(fixAttach.realPath, "src"), { recursive: true });
        fs.writeFileSync(path.join(fixAttach.realPath, "src", "total.txt"), "29\n");

        const reviewAttach = await prepareWorkspace(combined, {
            sessionId: "sess-review",
            rootSessionId: "tree-review",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-42/cart" },
            workspaceRef: retained.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "worker-2",
            turnIndex: 1,
        });
        assert.equal(reviewAttach.ok, true, JSON.stringify(reviewAttach));
        assert.equal(fs.readFileSync(path.join(reviewAttach.realPath, "src", "total.txt"), "utf8"), "29\n");

        // Releasing worker-1's attachment must NOT remove the named hold or break worker-2 / describe.
        await combined.release({
            sessionId: "sess-fix",
            rootSessionId: "tree-fix",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-42/cart" },
            workspaceRef: retained.workspaceRef,
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
            reason: "moved",
        });

        const stillThere = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "shared",
                sandboxId: "box-42",
                workspaceRef: retained.workspaceRef,
                workingDirectory: { folder: "work", relativePath: "src" },
            },
            signal: ac.signal,
        });
        assert.equal(stillThere.ok, true, JSON.stringify(stillThere));
        assert.deepEqual(stillThere.workspace.workingDirectory, { folder: "work", relativePath: "src" });

        // Releasing named hold BEFORE confirmed compute removal is refused.
        const premature = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-42",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: false });
        assert.equal(premature.ok, false);
        assert.equal(premature.code, "WORKSPACE_BUSY");

        // Releasing while worker-2 still holds a live lease is refused with WORKSPACE_BUSY.
        const busyRelease = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-42",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(busyRelease.ok, false);
        assert.equal(busyRelease.code, "WORKSPACE_BUSY");

        // Release worker-2, then release box-42: dirty work (src/total.txt) MUST be preserved on disk.
        await combined.release({
            sessionId: "sess-review",
            rootSessionId: "tree-review",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-42/cart" },
            workspaceRef: retained.workspaceRef,
            revision: 1,
            workerNodeId: "worker-2",
            turnIndex: 1,
            reason: "ended",
        });

        const released = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-42",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(released.ok, true, JSON.stringify(released));
        assert.equal(fs.readFileSync(path.join(checkoutPath, "src", "total.txt"), "utf8"), "29\n", "dirty unpublished files must be preserved");

        // Duplicate release is harmless / idempotent.
        const releasedAgain = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-42",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(releasedAgain.ok, true);
    });

    it("Retain reconciliation & clean release: reconciles interrupted reservation and removes clean never-started sandbox checkout", { skip: linuxOnly }, async () => {
        const ac = new AbortController();
        // Retain clean box-43 (never started any compute allocation).
        const retained = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-43",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(retained.ok, true, JSON.stringify(retained));
        const checkout43 = path.join(repoRoot, "sandboxes", "box-43", "cart");
        assert.equal(fs.existsSync(checkout43), true);

        // Simulate an interrupted reservation: remove the directory while keeping the state entry marked preparing.
        // We simulate this by restarting a fresh service over a state file that has an interrupted "preparing" sandbox.
        const interState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        interState.sandboxes = interState.sandboxes || {};
        interState.sandboxes["box-44"] = {
            sandboxId: "box-44",
            owner: { provider: OWNER_ANA.provider, subject: OWNER_ANA.subject },
            repo: "cart",
            checkout: "sandboxes/box-44/cart",
            workspaceRef: "wsref:interrupted-box-44",
            status: "preparing",
            createdAt: Date.now(),
        };
        const restartedService = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: path.join(baseDir, "state", "interrupted.json"),
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        fs.writeFileSync(path.join(baseDir, "state", "interrupted.json"), JSON.stringify(interState));
        const restartedService2 = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: path.join(baseDir, "state", "interrupted.json"),
            hostToken: "u3-reconcile-host-token",
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await restartedService.close();
        const url2 = await restartedService2.listen(0);
        try {
            const p2 = createRepoWorkspaceProvider({ roots: [{ name: "a", path: repoRoot }], serviceUrls: { a: url2 }, hostToken: "u3-reconcile-host-token" });
            // Before reconciliation, describing the preparing sandbox must fail (do not admit members).
            const beforeReconcile = await describeWorkspaceForSandbox(p2, {
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                target: { lifetime: "shared", sandboxId: "box-44", workspaceRef: "wsref:interrupted-box-44" },
                signal: ac.signal,
            });
            assert.equal(beforeReconcile.ok, false);
            assert.equal(beforeReconcile.code, "WORKSPACE_UNAVAILABLE");

            // Retrying retain reconciles the interrupted reservation and keeps the reserved workspaceRef.
            const reconciled = await retainWorkspaceForSandbox(p2, {
                sandboxId: "box-44",
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                workspace: { schema: 1, root: "a", folder: "cart" },
                defaults: null,
                signal: ac.signal,
            });
            assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
            assert.equal(reconciled.workspaceRef, "wsref:interrupted-box-44");
            assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", "box-44", "cart")), true);

            // Clean release of never-started box-44 removes the clean checkout directory.
            const rel44 = await releaseWorkspaceForSandbox(p2, {
                sandboxId: "box-44",
                owner: OWNER_ANA,
                workspaceRef: "wsref:interrupted-box-44",
                signal: ac.signal,
            }, { computeReleaseConfirmed: true });
            assert.equal(rel44.ok, true);
            assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", "box-44", "cart")), false);
        } finally {
            await restartedService2.close();
        }

        // Clean release of never-started box-43 (without requiring any allocation) removes its clean directory.
        const rel43 = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-43",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel43.ok, true);
        assert.equal(fs.existsSync(checkout43), false);
    });

    it("Retain: supports empty folder set with an opaque workspaceRef and null workspace", async () => {
        const ac = new AbortController();
        const empty = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-empty",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: null,
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(empty.ok, true, JSON.stringify(empty));
        assertOpaqueRef(empty.workspaceRef, "empty.workspaceRef");
        assert.equal(empty.workspace, null);

        const described = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: "box-empty", workspaceRef: empty.workspaceRef },
            signal: ac.signal,
        });
        assert.equal(described.ok, true);
        assert.equal(described.workspace, null);

        const released = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-empty",
            owner: OWNER_ANA,
            workspaceRef: empty.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(released.ok, true);
    });

    it("Describe & Release edge cases: aliases to same checkout share checkoutRef, symlink from plain/home root to checkout is refused, unpushed commits are preserved, and idle cleanup leaves named holds alone", { skip: linuxOnly }, async () => {
        const ac = new AbortController();

        // 1. Live provider alias: work = sessions/tree-ded-1/cart, extra cart-sub = sessions/tree-ded-1/cart/src
        const aliased = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-alias-live",
                sessionId: "sess-ded-1",
                rootSessionId: "tree-ded-1",
                workspace: {
                    schema: 1,
                    root: "a",
                    folder: "sessions/tree-ded-1/cart",
                    extra: { "cart-sub": { root: "a", folder: "sessions/tree-ded-1/cart/src", required: true } },
                },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(aliased.ok, true, JSON.stringify(aliased));
        const fWork = aliased.workspace.folders.find((f) => f.name === "work");
        const fSub = aliased.workspace.folders.find((f) => f.name === "cart-sub");
        assert.ok(fWork && fSub);
        assert.equal(fWork.checkoutRef, fSub.checkoutRef, "aliases to the same checkout must emit identical canonical checkoutRef");
        assert.equal(
            aliased.workspace.folders.filter((f) => f.name === "git-objects-cart").length,
            1,
            "shared git-objects dependency must be deduplicated",
        );

        // 2. Symlink planted in plain root pointing out to a managed checkout is refused with WORKSPACE_FORBIDDEN.
        const escapeLink = path.join(extraRoot, "escape-to-cart");
        fs.symlinkSync(path.join(repoRoot, "sessions", "tree-ded-1", "cart"), escapeLink);
        try {
            const escaped = await describeWorkspaceForSandbox(combined, {
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                target: {
                    lifetime: "dedicated",
                    sandboxId: "sbx-escape",
                    sessionId: "sess-ded-1",
                    rootSessionId: "tree-ded-1",
                    workspace: {
                        schema: 1,
                        root: "a",
                        folder: "sessions/tree-ded-1/cart",
                        extra: { sneaky: { root: "catalog", folder: "escape-to-cart", required: true } },
                    },
                    defaults: null,
                },
                signal: ac.signal,
            });
            assert.equal(escaped.ok, false);
            assert.equal(escaped.code, "WORKSPACE_FORBIDDEN");
        } finally {
            fs.rmSync(escapeLink, { force: true });
        }

        // 3. Unpushed commit (clean working tree) in a named sandbox is preserved on release, and idle cleanup ignores named holds.
        const retUnpushed = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-unpushed",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(retUnpushed.ok, true);
        const unpushedDir = path.join(repoRoot, "sandboxes", "box-unpushed", "cart");
        await git(["-C", unpushedDir, "switch", "-q", "-c", "local-only-branch"]);
        fs.writeFileSync(path.join(unpushedDir, "unpushed.txt"), "keep-me\n");
        await git(["-C", unpushedDir, "add", "unpushed.txt"]);
        await git(["-C", unpushedDir, "-c", "user.name=tester", "-c", "user.email=tester@example.invalid", "commit", "-q", "-m", "unpushed commit"]);

        // Idle cleanup pass does not remove the retained named checkout.
        await service.removeIdleClones();
        assert.equal(fs.existsSync(unpushedDir), true);

        // Releasing the named hold preserves the unpushed commit on disk.
        const relUnpushed = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-unpushed",
            owner: OWNER_ANA,
            workspaceRef: retUnpushed.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(relUnpushed.ok, true);
        assert.equal(fs.readFileSync(path.join(unpushedDir, "unpushed.txt"), "utf8"), "keep-me\n");
    });
});
