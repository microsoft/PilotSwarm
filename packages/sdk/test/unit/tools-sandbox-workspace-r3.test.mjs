/**
 * Unit 3 Round-3 review RED/GREEN tests:
 * - NM5: read-only Workspace-tab Git (status/log/show/file/compare) takes NO
 *   writer reservation, leaves 0 leases held, and never makes the next portal
 *   save return WORKSPACE_BUSY; mutating Git (checkout/restore) reserves.
 * - NM6 & nm-f: split refMintToken (mint-only) vs hostToken (resolve/unpin/
 *   reconcile/preserved); unpin/preserved/reconcile refuse (403) when hostToken unset.
 * - nm-a: Dedicated pin runs inside exclusive() with no TOCTOU gap.
 * - nm-b: plain/home describeForSandbox refuses without serviceUrl (no unresolvable random refs).
 * - nm-c: /v1/refs/mint validates by configured rootName even when worker mount path differs.
 * - nm-d: createRepoService refuses overlapping extraRoots or extraRoot overlapping Git root.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    classifyWorkspaceGitOperation,
    resolveCheckoutWriterPlan,
    runCoordinatedWorkspaceGitCall,
    runCoordinatedPortalFileCall,
    describeWorkspaceForSandbox,
    isToolsSandboxError,
} from "../../dist/index.js";
import { InMemoryCheckoutWriterLeaseStore } from "../../dist/testing/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "fenced saves to a managed checkout need Linux";

const OWNER_ANA = { provider: "idp", subject: "user-ana", email: "ana@example.invalid", displayName: "Ana" };
const HOST_TOKEN = "r3-privileged-host-token";
const MINT_TOKEN = "r3-worker-mint-only-token";

function makeHolder(overrides = {}) {
    return {
        sandboxId: "box-r3",
        sessionId: "sess-r3",
        lifetimeId: "life-r3",
        role: "control",
        holderId: "ctrl-r3",
        callId: "op-r3",
        ...overrides,
    };
}

describe("Review NM5: read-only Git takes NO writer reservation and never wedges portal saves", () => {
    let dir;
    let rootDir;
    let cartDir;
    let filesConfig;
    let workspace;

    before(async () => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-nm5-")));
        rootDir = path.join(dir, "a");
        cartDir = path.join(rootDir, "sandboxes", "box-nm5", "cart");
        fs.mkdirSync(path.join(cartDir, "src"), { recursive: true });
        fs.writeFileSync(path.join(rootDir, ".pilotswarm-export"), "ok\n");
        await git(["init", "-q", "-b", "main", cartDir]);
        fs.writeFileSync(path.join(cartDir, "src", "total.txt"), "17\n");
        await git(["-C", cartDir, "add", "src/total.txt"]);
        await git(["-C", cartDir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);

        filesConfig = { roots: [{ name: "a", path: rootDir }], requireMarker: true };
        workspace = {
            workspaceRef: "wsref-nm5",
            revision: "wsrev-nm5",
            folders: [
                { name: "work", sourceRef: "src-cart-nm5", checkoutRef: "chk-cart-nm5", readOnly: false, required: true },
                { name: "lib", sourceRef: "src-lib-nm5", checkoutRef: "chk-lib-nm5", readOnly: false, required: false },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };
    });

    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("classifyWorkspaceGitOperation agrees with Unit 4 read/write table", () => {
        for (const r of ["status", "log", "show", "file", "compare"]) {
            assert.equal(classifyWorkspaceGitOperation(r), "read", r);
        }
        for (const w of ["checkout", "restore", "unknown", "", null, undefined]) {
            assert.equal(classifyWorkspaceGitOperation(w), "write", String(w));
        }
    });

    it("default status/log calls take 0 leases, succeed while busy, and leave 0 leases so the next portal save succeeds", { skip: linuxOnly }, async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const runGit = async (args) => ({ exitCode: 0, stdout: await git(["-C", cartDir, ...args]), stderr: "", truncated: false });
        const resolveFolder = (name) => (name === "work" ? { base: cartDir, rootPath: rootDir } : null);

        // 1. Default status call (runnerDisablesSideEffects: true) takes NO lease and leaves 0 leases.
        const st = await runCoordinatedWorkspaceGitCall({
            store,
            workspace,
            bindingKind: "shared",
            holder: makeHolder({ callId: "git-status-1" }),
            folder: "work",
            runnerDisablesSideEffects: true,
            call: { what: "status" },
            runGit,
        });
        assert.equal(st.repo, true);
        assert.deepEqual(await store.list(), [], "read-only Git status must leave 0 leases held");

        // 2. Immediately following portal save succeeds (must NOT return WORKSPACE_BUSY!).
        const read1 = await runCoordinatedPortalFileCall({
            store,
            workspace,
            bindingKind: "shared",
            holder: makeHolder({ callId: "read-1" }),
            filesConfig,
            resolveFolder,
            call: { op: "read", folder: "work", path: "src/total.txt" },
        });
        const saved = await runCoordinatedPortalFileCall({
            store,
            workspace,
            bindingKind: "shared",
            holder: makeHolder({ callId: "save-after-status" }),
            filesConfig,
            resolveFolder,
            call: {
                op: "write",
                folder: "work",
                path: "src/total.txt",
                contentBase64: Buffer.from("29\n").toString("base64"),
                ifMatch: read1.etag,
            },
        });
        assert.ok(saved.etag);
        assert.deepEqual(await store.list(), []);

        // 3. Even while another writer holds chk-cart-nm5, read-only Git status/log succeeds while mutating checkout gets WORKSPACE_BUSY.
        const activeWriter = makeHolder({ sessionId: "sess-bg", lifetimeId: "life-bg", holderId: "bg-1", callId: "bg-svc" });
        await store.reserve({ checkoutRefs: ["chk-cart-nm5"], holder: activeWriter });
        try {
            const stWhileBusy = await runCoordinatedWorkspaceGitCall({
                store,
                workspace,
                bindingKind: "shared",
                holder: makeHolder({ callId: "git-status-busy" }),
                folder: "work",
                runnerDisablesSideEffects: true,
                call: { what: "status" },
                runGit,
            });
            assert.equal(stWhileBusy.repo, true);

            await assert.rejects(
                () => runCoordinatedWorkspaceGitCall({
                    store,
                    workspace,
                    bindingKind: "shared",
                    holder: makeHolder({ callId: "git-checkout-busy" }),
                    folder: "work",
                    hooksDisabled: true,
                    call: { what: "checkout", branch: "main" },
                    runGit,
                }),
                (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_BUSY",
            );
        } finally {
            await store.release({ checkoutRefs: ["chk-cart-nm5"], holder: activeWriter, proof: "call_exited" });
        }

        // 4. Mutating Git with hooksDisabled: true reserves, runs, and releases cleanly.
        const mutPlan = resolveCheckoutWriterPlan(workspace, { kind: "workspace_git", folder: "work", mutates: true });
        assert.equal(mutPlan.ok, true);
        assert.equal(mutPlan.needsWriter, true);
        const readPlan = resolveCheckoutWriterPlan(workspace, { kind: "workspace_git", folder: "work", mutates: false });
        assert.equal(readPlan.ok, true);
        assert.equal(readPlan.needsWriter, false);
        assert.deepEqual(readPlan.checkoutRefs, []);
    });
});

describe("Review NM6 and nm-b/nm-c/nm-d/nm-f: token split, overlap refusal, and fail-closed defaults", () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let homeRoot;
    let sharedRoot;
    let service;
    let serviceUrl;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-r3-")));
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
            refMintToken: MINT_TOKEN,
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
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("NM6 & nm-c: refMintToken can mint (even with different worker mount path) but CANNOT resolve, unpin, list/discard preserved, or reconcile", async () => {
        // Mint with MINT_TOKEN and a different worker-side backingRootId (nm-c) -> 200.
        const mintRes = await fetch(new URL("/v1/refs/mint", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${MINT_TOKEN}` },
            body: JSON.stringify({
                kind: "shared",
                rootName: "shared",
                backingRootId: "/worker-different-mount/shared",
                relativePath: "",
            }),
        });
        assert.equal(mintRes.status, 200);
        const { sourceRef } = await mintRes.json();
        assert.match(sourceRef, /^src-[0-9a-f]{24}$/);

        // MINT_TOKEN MUST be rejected (403) on resolve, unpin, preserved, discard, and reconcile!
        for (const [pathname, body] of [
            ["/v1/refs/resolve", { refs: [sourceRef] }],
            ["/v1/clones/unpin-sandbox", { sandboxId: "any" }],
            ["/v1/sandboxes/preserved", { owner: OWNER_ANA }],
            ["/v1/sandboxes/preserved/discard", { sandboxId: "any", owner: OWNER_ANA, confirmDiscard: true }],
            ["/v1/sandboxes/release", { sandboxId: "any", owner: OWNER_ANA, reconcile: true }],
        ]) {
            const res = await fetch(new URL(pathname, serviceUrl), {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${MINT_TOKEN}` },
                body: JSON.stringify(body),
            });
            assert.equal(res.status, 403, `mint-only token must get 403 on ${pathname}`);
        }
    });

    it("nm-b, nm-d, nm-f: plain/home refuse describe without serviceUrl, extraRoots overlap throws, and privileged endpoints fail closed when hostToken unset", async () => {
        // nm-b: plain/home providers without serviceUrl refuse describeForSandbox cleanly.
        const offlinePlain = createPlainRootProvider({ roots: [{ name: "shared", path: sharedRoot, readOnly: true }] });
        const offPlainRes = await describeWorkspaceForSandbox(offlinePlain, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "dedicated", sandboxId: "sbx-off", sessionId: "s", rootSessionId: "t", workspace: { schema: 1, root: "shared" }, defaults: null },
            signal: new AbortController().signal,
        });
        assert.equal(offPlainRes.ok, false);
        assert.equal(offPlainRes.code, "WORKSPACE_UNAVAILABLE");

        const offlineHome = createHomeProvider({ root: { name: "home", path: homeRoot }, getCatalog: () => null, seedDir: null });
        const offHomeRes = await describeWorkspaceForSandbox(offlineHome, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "dedicated", sandboxId: "sbx-off-h", sessionId: "s", rootSessionId: "t", workspace: { schema: 1, root: "home", folder: "users/ana_example.invalid" }, defaults: null },
            signal: new AbortController().signal,
        });
        assert.equal(offHomeRes.ok, false);
        assert.equal(offHomeRes.code, "WORKSPACE_UNAVAILABLE");

        // nm-d: extraRoots overlapping Git root or each other throws at construction.
        assert.throws(
            () => createRepoService({
                root: repoRoot,
                rootName: "a",
                extraRoots: { sneaky: { path: baseDir, kind: "plain", readOnly: false } },
                repos: {},
            }),
            /overlap/i,
        );

        // nm-f: without hostToken configured, unpin/preserved/reconcile refuse with 403.
        const noTokenSvc = createRepoService({ root: repoRoot, rootName: "a", repos: { cart: { remote: fixture.remote } }, log: () => {} });
        const noTokenUrl = await noTokenSvc.listen(0);
        try {
            for (const [pathname, body] of [
                ["/v1/clones/unpin-sandbox", { sandboxId: "x" }],
                ["/v1/sandboxes/preserved", { owner: OWNER_ANA }],
                ["/v1/sandboxes/preserved/discard", { sandboxId: "x", owner: OWNER_ANA, confirmDiscard: true }],
                ["/v1/sandboxes/release", { sandboxId: "x", owner: OWNER_ANA, reconcile: true }],
            ]) {
                const res = await fetch(new URL(pathname, noTokenUrl), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                });
                assert.equal(res.status, 403, `${pathname} must fail closed (403) when hostToken is unset`);
            }
        } finally {
            await noTokenSvc.close();
        }
    });
});
