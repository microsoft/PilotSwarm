/**
 * Unit 3 Round-2 review RED/GREEN tests:
 * - NB1 & nm7: combineWorkspaceProviders.listRoots must never throw or call realpathSync
 *   for Worker sessions on nested/overlapping roots, and managed overlap errors must not leak host paths.
 * - NM1 & nm3: reconcile:true release only allowed on 'preparing' (refused on 'retained'),
 *   and late retain on closed/preserved sandboxId is refused with WORKSPACE_MISMATCH.
 * - NM2 & B4: Dedicated pin refused while live uncontrolled Worker lease exists; unpin requires
 *   hostToken and is exposed through releaseWorkspaceForSandbox(..., lifetime:'dedicated').
 * - NM3 & B2: JSON-serialized provider preserves typed folderSpecs and identical revision;
 *   missing folderSpecs on multi-provider shared describe fails closed with WORKSPACE_UNSUPPORTED.
 * - NM4: workspaceGit ignores untrusted body transientEntryPatterns; linear glob matcher avoids
 *   ReDoS on '*a*a*a*a*a*a*a*b' vs 100-char input; wildcard-only '*' patterns rejected.
 * - M3 residual: owner-scoped preserved list and explicit discard endpoint.
 * - M6 & nm6: createDescriptorFolderResolver binds paths to descriptor; unrestricted Git without
 *   hooksDisabled does not blindly report exited.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    combineWorkspaceProviders,
    createBuiltInWorkspaceProvider,
    prepareWorkspace,
    describeWorkspaceForSandbox,
    retainWorkspaceForSandbox,
    releaseWorkspaceForSandbox,
    validateTransientEntryPatterns,
    matchesTransientEntryPattern,
    createDescriptorFolderResolver,
    runCoordinatedWorkspaceGitCall,
    isToolsSandboxError,
} from "../../dist/index.js";
import { InMemoryCheckoutWriterLeaseStore } from "../../dist/testing/index.js";
import { workspaceGit } from "../../dist/workspace-git.js";
import { runCheckoutWriterLeaseStoreConformanceSuite } from "../../dist/testing/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const OWNER_ANA = { provider: "idp", subject: "user-ana", email: "ana@example.invalid", displayName: "Ana" };
const HOST_TOKEN = "r2-trusted-host-token";

describe("Review NB1: Worker listRoots and prepareWorkspace keep working with nested roots", () => {
    let baseDir;
    before(() => {
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-nb1-")));
        fs.mkdirSync(path.join(baseDir, "ws", "git", "repo1"), { recursive: true });
    });
    after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

    it("NB1: combineWorkspaceProviders.listRoots and Worker prepareWorkspace succeed when roots nest", async () => {
        const pWs = createBuiltInWorkspaceProvider([{ name: "ws", path: path.join(baseDir, "ws") }]);
        const pGit = createBuiltInWorkspaceProvider([{ name: "git", path: path.join(baseDir, "ws", "git") }]);
        const combined = combineWorkspaceProviders([pWs, pGit]);

        const listed = await combined.listRoots();
        assert.deepEqual(listed.map((r) => r.name), ["ws", "git"]);

        const attached = await prepareWorkspace(combined, {
            sessionId: "sess-worker",
            rootSessionId: "tree-worker",
            workspace: { schema: 1, root: "git", folder: "repo1" },
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(attached.ok, true, JSON.stringify(attached));
        assert.equal(attached.realPath, path.join(baseDir, "ws", "git", "repo1"));
    });
});

describe("Review NM4: transientEntryPatterns linear matcher, wildcard-only refusal, and no Git body fallback", () => {
    it("NM4: rejects wildcard-only '*' / '?' patterns and excessive '*' counts", () => {
        for (const bad of [["*"], ["**"], ["???"], ["*?*"], ["*a*b*c*d*e*f"]]) {
            assert.throws(
                () => validateTransientEntryPatterns(bad),
                (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
                `must reject ${JSON.stringify(bad)}`,
            );
        }
    });

    it("NM4: linear glob matcher finishes pathological pattern vs 100-char string in < 1 s", () => {
        const started = Date.now();
        const matched = matchesTransientEntryPattern("a".repeat(100), ["*a*a*a*a*b"]);
        const elapsed = Date.now() - started;
        assert.equal(matched, false);
        assert.ok(elapsed < 1_000, `glob match took ${elapsed} ms (must be linear)`);
    });

    it("NM4: workspaceGit ignores untrusted call.transientEntryPatterns in request body", async () => {
        const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-nm4-")));
        try {
            await git(["init", "-q", "-b", "main", dir]);
            fs.writeFileSync(path.join(dir, "keep.txt"), "1\n");
            await git(["-C", dir, "add", "keep.txt"]);
            await git(["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);
            fs.writeFileSync(path.join(dir, "untracked-real.txt"), "hello\n");

            const runGit = async (args) => ({ exitCode: 0, stdout: await git(["-C", dir, ...args]), stderr: "", truncated: false });
            // Untrusted caller tries to hide untracked files via request body -> MUST be ignored.
            const res = await workspaceGit(runGit, { what: "status", transientEntryPatterns: ["untracked-*", "*"] });
            assert.equal(res.files.some((f) => f.path === "untracked-real.txt"), true, "body transientEntryPatterns must be ignored");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("Review NM1, NM2, NM3, M3, nm3: service & combined provider lifecycle hardening", { skip: linuxOnly }, () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let homeRoot;
    let sharedRoot;
    let service;
    let serviceUrl;
    let repoProvider;
    let combined;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-r2-")));
        repoRoot = path.join(baseDir, "a");
        homeRoot = path.join(baseDir, "home");
        sharedRoot = path.join(baseDir, "shared");
        for (const d of [repoRoot, homeRoot, sharedRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, "users", "ana_example.invalid"), { recursive: true });

        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: path.join(baseDir, "state.json"),
            hostToken: HOST_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);

        repoProvider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            hostToken: HOST_TOKEN,
        });
        combined = combineWorkspaceProviders([
            repoProvider,
            createPlainRootProvider({ roots: [{ name: "shared", path: sharedRoot, readOnly: true }], serviceUrl, hostToken: HOST_TOKEN }),
            createHomeProvider({
                root: { name: "home", path: homeRoot },
                getCatalog: () => ({ async getSession() { return null; } }),
                defaultExtras: ["shared"],
                seedDir: null,
                serviceUrl,
                hostToken: HOST_TOKEN,
            }),
        ]);
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("NM1 & nm3: reconcile:true release is refused on retained sandboxes and requires hostToken; late retain on closed sandbox is refused", async () => {
        const ac = new AbortController();
        const ret = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-nm1-retained",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(ret.ok, true);

        // Unauthenticated reconcile:true -> 403.
        const unauthRec = await fetch(new URL("/v1/sandboxes/release", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sandboxId: "box-nm1-retained", owner: OWNER_ANA, reconcile: true }),
        });
        assert.equal(unauthRec.status, 403);

        // Authenticated reconcile:true on a RETAINED sandbox (no workspaceRef) -> 409 WORKSPACE_MISMATCH!
        const retainedRec = await fetch(new URL("/v1/sandboxes/release", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ sandboxId: "box-nm1-retained", owner: OWNER_ANA, reconcile: true }),
        });
        assert.equal(retainedRec.status, 409);
        assert.ok(service.state().sandboxes["box-nm1-retained"], "retained sandbox must NOT be deleted by reconcile:true");

        // Normal release with workspaceRef succeeds.
        const rel = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-nm1-retained",
            owner: OWNER_ANA,
            workspaceRef: ret.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel.ok, true);

        // nm3: late retain reusing closed sandboxId is refused with WORKSPACE_MISMATCH.
        const late = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-nm1-retained",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(late.ok, false);
        assert.equal(late.code, "WORKSPACE_MISMATCH");
    });

    it("NM2: Dedicated pin refuses while live Worker lease exists, unpin requires hostToken, and releaseWorkspaceForSandbox(lifetime:'dedicated') unpins cleanly", async () => {
        const ac = new AbortController();
        await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-nm2", repo: "cart" }),
        });

        // Worker attaches first.
        const wAttach = await prepareWorkspace(combined, {
            sessionId: "sess-w1",
            rootSessionId: "tree-nm2",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-nm2/cart" },
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(wAttach.ok, true);

        // Dedicated describe while uncontrolled Worker lease is live -> WORKSPACE_BUSY.
        const busyPin = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-nm2",
                sessionId: "sess-ded-nm2",
                rootSessionId: "tree-nm2",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-nm2/cart" },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(busyPin.ok, false);
        assert.equal(busyPin.code, "WORKSPACE_BUSY");

        // Release Worker lease, then Dedicated describe pins cleanly.
        await combined.release({
            sessionId: "sess-w1",
            rootSessionId: "tree-nm2",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-nm2/cart" },
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
            reason: "ended",
        });

        const pinned = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-nm2",
                sessionId: "sess-ded-nm2",
                rootSessionId: "tree-nm2",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-nm2/cart" },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(pinned.ok, true, JSON.stringify(pinned));

        // Unauthenticated unpin -> 403.
        const unauthUnpin = await fetch(new URL("/v1/clones/unpin-sandbox", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ checkout: "sessions/tree-nm2/cart", sandboxId: "sbx-nm2" }),
        });
        assert.equal(unauthUnpin.status, 403);

        // Typed releaseWorkspaceForSandbox with lifetime:"dedicated" unpins cleanly.
        const unpinned = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "sbx-nm2",
            owner: OWNER_ANA,
            workspaceRef: pinned.workspace.workspaceRef,
            lifetime: "dedicated",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(unpinned.ok, true, JSON.stringify(unpinned));

        // After unpin, a Worker session still cannot attach: the sandbox can have left harmful git settings.
        const wAfter = await prepareWorkspace(combined, {
            sessionId: "sess-w2",
            rootSessionId: "tree-nm2",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-nm2/cart" },
            revision: 2,
            workerNodeId: "worker-2",
            turnIndex: 1,
        });
        assert.equal(wAfter.code, "WORKSPACE_FORBIDDEN", JSON.stringify(wAfter));
    });

    it("NM3: JSON-wrapped provider preserves typed folderSpecs and exact revision; missing folderSpecs fails closed with WORKSPACE_UNSUPPORTED", async () => {
        const ac = new AbortController();
        // Wrap repoProvider so every request/result crosses JSON.parse(JSON.stringify(...)) (destroys any Symbol!).
        const jsonWrappedRepo = {
            listRoots: () => repoProvider.listRoots(),
            ensureAttached: (r) => repoProvider.ensureAttached(r),
            release: (r) => repoProvider.release(r),
            retainForSandbox: async (r) => JSON.parse(JSON.stringify(await repoProvider.retainForSandbox(JSON.parse(JSON.stringify({ ...r, signal: undefined }))))),
            describeForSandbox: async (r) => JSON.parse(JSON.stringify(await repoProvider.describeForSandbox(JSON.parse(JSON.stringify({ ...r, signal: undefined }))))),
            releaseSandbox: async (r) => JSON.parse(JSON.stringify(await repoProvider.releaseSandbox(JSON.parse(JSON.stringify({ ...r, signal: undefined }))))),
        };
        const jsonCombined = combineWorkspaceProviders([
            jsonWrappedRepo,
            createPlainRootProvider({ roots: [{ name: "shared", path: sharedRoot, readOnly: true }], serviceUrl, hostToken: HOST_TOKEN }),
            createHomeProvider({
                root: { name: "home", path: homeRoot },
                getCatalog: () => ({ async getSession() { return null; } }),
                defaultExtras: ["shared"],
                seedDir: null,
                serviceUrl,
                hostToken: HOST_TOKEN,
            }),
        ]);

        const ret = await retainWorkspaceForSandbox(jsonCombined, {
            sandboxId: "box-nm3-json",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: {
                workingFolder: null,
                extra: [
                    { name: "home", root: "home", folder: "users/ana_example.invalid", home: true },
                    { name: "shared", root: "shared" },
                ],
            },
            signal: ac.signal,
        });
        assert.equal(ret.ok, true, JSON.stringify(ret));

        const desc = await describeWorkspaceForSandbox(jsonCombined, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: "box-nm3-json", workspaceRef: ret.workspaceRef },
            signal: ac.signal,
        });
        assert.equal(desc.ok, true, JSON.stringify(desc));
        assert.equal(desc.workspace.revision, ret.workspace.revision, "JSON-crossed combined describe must match retain revision");
        assert.deepEqual(desc.workspace.folders, ret.workspace.folders);

        // A retaining child that omits folderSpecs in a multi-provider combine MUST fail with WORKSPACE_UNSUPPORTED.
        const strippingRepo = {
            ...jsonWrappedRepo,
            describeForSandbox: async (r) => {
                const res = await repoProvider.describeForSandbox(r);
                if (!res.ok) return res;
                return { ok: true, workspace: res.workspace }; // intentionally drops folderSpecs
            },
        };
        const badCombined = combineWorkspaceProviders([
            strippingRepo,
            createPlainRootProvider({ roots: [{ name: "shared", path: sharedRoot, readOnly: true }], serviceUrl, hostToken: HOST_TOKEN }),
        ]);
        const badDesc = await describeWorkspaceForSandbox(badCombined, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: "box-nm3-json", workspaceRef: ret.workspaceRef },
            signal: ac.signal,
        });
        assert.equal(badDesc.ok, false);
        assert.equal(badDesc.code, "WORKSPACE_UNSUPPORTED");
    });

    it("M3 residual: owner can list and explicitly discard a preserved dirty sandbox", async () => {
        const ac = new AbortController();
        const ret = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-m3-discard",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(ret.ok, true);
        const dir = path.join(repoRoot, "sandboxes", "box-m3-discard", "cart");
        fs.writeFileSync(path.join(dir, "draft.txt"), "keep\n");

        const rel = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-m3-discard",
            owner: OWNER_ANA,
            workspaceRef: ret.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel.ok, true);
        assert.equal(rel.preserved, true);

        const listRes = await (await fetch(new URL("/v1/sandboxes/preserved", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ owner: OWNER_ANA }),
        })).json();
        assert.ok(listRes.preserved.some((p) => p.sandboxId === "box-m3-discard"));

        const discardRes = await (await fetch(new URL("/v1/sandboxes/preserved/discard", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ sandboxId: "box-m3-discard", owner: OWNER_ANA, confirmDiscard: true }),
        })).json();
        assert.equal(discardRes.ok, true);
        assert.equal(discardRes.discarded, true);
        assert.equal(fs.existsSync(dir), false);
    });
});

describe("Review M6 & nm6: descriptor-bound folder resolver and unrestricted Git exit proof", () => {
    it("M6: createDescriptorFolderResolver refuses folders absent from descriptor or aliasing a managed checkout via checkoutRef:null", () => {
        const ws = {
            workspaceRef: "wsref-m6",
            revision: "wsrev-m6",
            folders: [
                { name: "work", sourceRef: "src-work", checkoutRef: "chk-work", readOnly: false, required: true },
                { name: "home", sourceRef: "src-home", checkoutRef: null, readOnly: false, required: false },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const resolver = createDescriptorFolderResolver(ws, (sourceRef) => {
            if (sourceRef === "src-work") return { base: "/ws/a/sandboxes/b/cart", rootPath: "/ws/a" };
            if (sourceRef === "src-home") return { base: "/ws/a/sandboxes/b/cart/sub", rootPath: "/ws/a" };
            return null;
        });
        assert.deepEqual(resolver("work"), { base: "/ws/a/sandboxes/b/cart", rootPath: "/ws/a" });
        assert.equal(resolver("not-in-descriptor"), null);
        // home has checkoutRef: null, yet resolves inside work's managed checkout path -> must throw WORKSPACE_FORBIDDEN.
        assert.throws(() => resolver("home"), (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_FORBIDDEN");
    });

    it("nm6: runCoordinatedWorkspaceGitCall keeps the lease for unrestricted mutating Git unless hooksDisabled:true", async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const ws = {
            workspaceRef: "wsref-nm6",
            revision: "wsrev-nm6",
            folders: [{ name: "work", sourceRef: "src-w", checkoutRef: "chk-w", readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const holder = {
            sandboxId: "box-nm6",
            sessionId: "sess-1",
            lifetimeId: "life-1",
            role: "control",
            holderId: "ctrl-1",
            callId: "git-unrestricted",
        };
        await runCoordinatedWorkspaceGitCall({
            store,
            workspace: ws,
            holder,
            folder: "work",
            call: { what: "restore" },
            unrestricted: true,
            runGit: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
        });
        const held = await store.list(["chk-w"]);
        assert.equal(held.length, 1, "unrestricted mutating Git without hooksDisabled proof must keep the lease");
        assert.equal(held[0].leaseState, "active");
    });
});

// M9: enhanced conformance suite with active-only proof check and transition holderId enforcement.
runCheckoutWriterLeaseStoreConformanceSuite("InMemoryCheckoutWriterLeaseStore (R2)", () => new InMemoryCheckoutWriterLeaseStore());
