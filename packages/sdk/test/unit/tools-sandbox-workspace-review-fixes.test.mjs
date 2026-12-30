/**
 * Unit 3 review-fix RED/GREEN tests (Phase 1: B1, B2, B5, M1, M4, M9, m1, m3, m4, m9).
 * Reproduces every example from the unit 3 review before implementation.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    combineWorkspaceProviders,
    describeWorkspaceForSandbox,
    retainWorkspaceForSandbox,
    releaseWorkspaceForSandbox,
    withCheckoutWriterReservation,
    isToolsSandboxError,
} from "../../dist/index.js";
import {
    InMemoryCheckoutWriterLeaseStore,
    runCheckoutWriterLeaseStoreConformanceSuite,
} from "../../dist/testing/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const OWNER_ANA = { provider: "idp", subject: "user-ana", email: "ana.contoso@example.invalid", displayName: "Ana" };
const HOST_TOKEN = "trusted-host-resolve-token-test";

const WORKSPACE_ONE = {
    workspaceRef: "wsref-box-42",
    revision: "wsrev-1",
    folders: [
        { name: "work", sourceRef: "src-cart-1", checkoutRef: "chk-cart-1", readOnly: false, required: true },
    ],
    workingDirectory: { folder: "work", relativePath: "" },
};

function makeHolder(overrides = {}) {
    return {
        sandboxId: "box-42",
        sessionId: "sess-fix",
        lifetimeId: "life-fix-1",
        role: "agent",
        holderId: "agent:sess-fix",
        callId: "call-1",
        allocationId: "a7",
        startId: "start-1",
        leaseEpoch: 1,
        ...overrides,
    };
}

// ─── B1: Fail-closed writer guard ────────────────────────────────────────────

describe("Review B1: withCheckoutWriterReservation fails closed on every unproven exit", () => {
    for (const [label, makeErr] of [
        ["ECONNRESET", () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
        ["TimeoutError", () => Object.assign(new Error("timed out"), { name: "TimeoutError" })],
        ["STALE_EPOCH", () => Object.assign(new Error("stale epoch"), { code: "STALE_EPOCH" })],
        ["OUTPUT_EXPIRED", () => Object.assign(new Error("output expired"), { code: "OUTPUT_EXPIRED" })],
        ["WORKSPACE_UNAVAILABLE", () => Object.assign(new Error("mount lost"), { code: "WORKSPACE_UNAVAILABLE" })],
        ["RELEASE_UNCONFIRMED", () => Object.assign(new Error("unconfirmed"), { code: "RELEASE_UNCONFIRMED" })],
        ["generic Error", () => new Error("unexpected failure")],
    ]) {
        it(`keeps the lease when run throws ${label}`, async () => {
            const store = new InMemoryCheckoutWriterLeaseStore();
            await assert.rejects(
                () => withCheckoutWriterReservation({
                    store,
                    workspace: WORKSPACE_ONE,
                    operation: { kind: "shell" },
                    holder: makeHolder({ callId: `call-err-${label.replace(/\W+/g, "-")}` }),
                    run: async () => { throw makeErr(); },
                }),
            );
            const leases = await store.list(["chk-cart-1"]);
            assert.equal(leases.length, 1, `lease must stay held after ${label}`);
            assert.equal(leases[0].leaseState, "active");
        });
    }

    it("keeps the lease when background_job returns jobTreeState:'unknown' or omits jobTreeState", async () => {
        for (const payload of [{ value: "ok", jobTreeState: "unknown" }, { value: "ok" }]) {
            const store = new InMemoryCheckoutWriterLeaseStore();
            await withCheckoutWriterReservation({
                store,
                workspace: WORKSPACE_ONE,
                operation: { kind: "background_job" },
                holder: makeHolder({ callId: "call-unknown-state" }),
                run: async () => payload,
            });
            const leases = await store.list(["chk-cart-1"]);
            assert.equal(leases.length, 1, `lease must stay held for ${JSON.stringify(payload)}`);
            assert.equal(leases[0].leaseState, "active");
        }
    });

    it("keeps lease active and never releases when store.transition throws 40001 on job_running", async () => {
        const inner = new InMemoryCheckoutWriterLeaseStore();
        const failingStore = {
            reserve: (req) => inner.reserve(req),
            transition: async () => { throw Object.assign(new Error("serialization failure"), { code: "40001" }); },
            release: (req) => inner.release(req),
            list: (refs) => inner.list(refs),
        };
        await assert.rejects(
            () => withCheckoutWriterReservation({
                store: failingStore,
                workspace: WORKSPACE_ONE,
                operation: { kind: "background_job" },
                holder: makeHolder({ callId: "call-40001" }),
                run: async () => ({ value: "started", jobTreeState: "running" }),
            }),
            (err) => err?.code === "40001",
        );
        const leases = await inner.list(["chk-cart-1"]);
        assert.equal(leases.length, 1, "store.transition failure must NEVER trigger store.release");
        assert.equal(leases[0].leaseState, "active");
    });
});

// ─── M1: Same-holder re-entrancy refusal ─────────────────────────────────────

describe("Review M1: Same-holder re-entrancy cannot admit two concurrent writers or drop a live lease", () => {
    it("refuses a second concurrent execution with identical holder key and preserves first lease until its own exit", async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const sharedHolder = makeHolder({ callId: "reused-op-1" });
        let releaseFirst;
        const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
        let firstEntered;
        const entered = new Promise((resolve) => { firstEntered = resolve; });

        const firstPromise = withCheckoutWriterReservation({
            store,
            workspace: WORKSPACE_ONE,
            operation: { kind: "shell" },
            holder: sharedHolder,
            run: async () => {
                firstEntered();
                await firstGate;
                return { jobTreeState: "exited" };
            },
        });
        await entered;

        // Concurrent duplicate with the EXACT same caller holder must get WORKSPACE_BUSY.
        await assert.rejects(
            () => withCheckoutWriterReservation({
                store,
                workspace: WORKSPACE_ONE,
                operation: { kind: "shell" },
                holder: sharedHolder,
                run: async () => ({ jobTreeState: "exited" }),
            }),
            (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_BUSY",
        );

        // First lease is still held until first finishes.
        assert.equal((await store.list(["chk-cart-1"])).length, 1);
        releaseFirst();
        await firstPromise;
        assert.equal((await store.list(["chk-cart-1"])).length, 0);
    });
});

// ─── M9: Seam conformance suite (InMemory + Unit 2 CMS adapter shape) ────────

runCheckoutWriterLeaseStoreConformanceSuite("InMemoryCheckoutWriterLeaseStore", () => new InMemoryCheckoutWriterLeaseStore());

describe("Review M9: withCheckoutWriterReservation handles Unit 2 CMS adapter conflict shape without message/retryable", () => {
    it("produces non-empty WORKSPACE_BUSY message and uses leaseState on transition", async () => {
        const seenTransition = [];
        const cmsShapedStore = {
            async reserve(req) {
                if (req.holder.callId === "call-busy") {
                    // Exact Unit 2 CmsCheckoutWriterLeaseStoreAdapter return shape (no message/retryable).
                    return {
                        ok: false,
                        code: "WORKSPACE_BUSY",
                        conflicts: [{
                            checkoutRef: "chk-cart-1",
                            sandboxId: "box-42",
                            sessionId: "sess-fix",
                            lifetimeId: "life-fix-1",
                            role: "agent",
                            holderId: "exec-1",
                            callId: "call-1",
                            allocationId: "a7",
                            startId: "start-1",
                            leaseEpoch: 1,
                            leaseState: "job_running",
                            acquiredAt: new Date(),
                            updatedAt: new Date(),
                        }],
                    };
                }
                return {
                    ok: true,
                    leases: [{
                        checkoutRef: "chk-cart-1",
                        sandboxId: req.holder.sandboxId,
                        sessionId: req.holder.sessionId,
                        lifetimeId: req.holder.lifetimeId,
                        role: req.holder.role,
                        holderId: req.holder.holderId,
                        callId: req.holder.callId,
                        allocationId: req.holder.allocationId ?? null,
                        startId: req.holder.startId ?? null,
                        leaseEpoch: req.holder.leaseEpoch ?? 1,
                        leaseState: "active",
                        acquiredAt: new Date(),
                        updatedAt: new Date(),
                    }],
                };
            },
            async transition(req) {
                seenTransition.push(req);
                assert.ok(typeof req.leaseState === "string" && req.leaseState.length > 0, "transition must pass leaseState");
                return { updated: 1 };
            },
            async release() { return { released: 1 }; },
            async list() { return []; },
        };

        await withCheckoutWriterReservation({
            store: cmsShapedStore,
            workspace: WORKSPACE_ONE,
            operation: { kind: "background_job" },
            holder: makeHolder({ callId: "call-bg" }),
            run: async () => ({ jobTreeState: "running" }),
        });
        assert.equal(seenTransition.length, 1);
        assert.equal(seenTransition[0].leaseState, "job_running");

        await assert.rejects(
            () => withCheckoutWriterReservation({
                store: cmsShapedStore,
                workspace: WORKSPACE_ONE,
                operation: { kind: "shell" },
                holder: makeHolder({ callId: "call-busy" }),
                run: async () => ({ jobTreeState: "exited" }),
            }),
            (err) => isToolsSandboxError(err)
                && err.code === "WORKSPACE_BUSY"
                && typeof err.message === "string"
                && err.message.includes("chk-cart-1"),
        );
    });
});

// ─── B5, B2, M4, m1, m3, m4, m9: Opaque refs, cross-process describe, generation, strict alternates ───

describe("Review B5, B2, M4: opaque refs, host-internal resolve, cross-process durability, clone generation, overlapping roots, and strict alternates", { skip: linuxOnly }, () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let homeRoot;
    let sharedRoot;
    let extraRoot;
    let stateFile;
    let service;
    let serviceUrl;

    function buildCombinedInstance() {
        const repoProvider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            hostToken: HOST_TOKEN,
            oneWriterPerClone: true,
        });
        const plainProvider = createPlainRootProvider({
            roots: [
                { name: "shared", path: sharedRoot, readOnly: true },
                { name: "catalog", path: extraRoot },
            ],
            serviceUrl,
            hostToken: HOST_TOKEN,
        });
        const homeProvider = createHomeProvider({
            root: { name: "home", path: homeRoot },
            getCatalog: () => ({ async getSession() { return null; } }),
            defaultExtras: ["shared"],
            seedDir: null,
            serviceUrl,
            hostToken: HOST_TOKEN,
        });
        return combineWorkspaceProviders([repoProvider, plainProvider, homeProvider]);
    }

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-u3-rev-")));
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

        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile,
            hostToken: HOST_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
                catalog: { path: extraRoot, kind: "plain", readOnly: false },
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

    it("B5 & m1: opaque refs contain no path/email/base64url, survive 140-char subfolders, and resolve only via trusted host endpoint", async () => {
        const longSub = "a".repeat(65) + "/" + "b".repeat(65);
        const homeDir = path.join(homeRoot, "users", "ana.contoso_example.invalid");
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(path.join(extraRoot, "docs", longSub), { recursive: true });

        const makeRes = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-b5", repo: "cart" }),
        });
        await makeRes.json();

        const combined = buildCombinedInstance();
        const described = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-b5",
                sessionId: "sess-b5",
                rootSessionId: "tree-b5",
                workspace: {
                    schema: 1,
                    root: "a",
                    folder: "sessions/tree-b5/cart",
                    extra: { catalog: { root: "catalog", folder: `docs/${longSub}`, required: true } },
                },
                defaults: {
                    workingFolder: null,
                    extra: [
                        { name: "home", root: "home", folder: "users/ana.contoso_example.invalid", home: true },
                        { name: "shared", root: "shared" },
                    ],
                },
            },
            signal: new AbortController().signal,
        });
        assert.equal(described.ok, true, JSON.stringify(described));

        for (const f of described.workspace.folders) {
            assert.ok(f.sourceRef.length <= 48, `opaque sourceRef must stay compact: ${f.sourceRef}`);
            assert.equal(f.sourceRef.includes("ana"), false, `sourceRef must not leak email/owner: ${f.sourceRef}`);
            assert.equal(f.sourceRef.includes("docs"), false, `sourceRef must not leak path: ${f.sourceRef}`);
            assert.equal(f.sourceRef.includes("ZG9jcw"), false, `sourceRef must not be base64url path: ${f.sourceRef}`);
            assert.equal(f.name.includes(":"), false, `folder name "${f.name}" should not contain ":" (m4)`);
        }

        // Unauthenticated resolve is refused; trusted host token resolves all opaque refs.
        const allRefs = described.workspace.folders.map((f) => f.sourceRef);
        const unauth = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ refs: allRefs }),
        });
        assert.equal(unauth.status, 403);

        const authed = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ refs: allRefs }),
        });
        assert.equal(authed.status, 200);
        const resolved = await authed.json();
        for (const f of described.workspace.folders) {
            assert.ok(resolved.resolved[f.sourceRef], `ref ${f.sourceRef} must resolve for trusted host`);
        }
        const gitObjFolder = described.workspace.folders.find((f) => f.name.startsWith("git-objects"));
        assert.ok(gitObjFolder);
        assert.equal(resolved.resolved[gitObjFolder.sourceRef].readOnly, true);
        assert.ok(resolved.resolved[gitObjFolder.sourceRef].placement, "git-objects resolve must carry placement for relative alternates");
    });

    it("B2 & m3: retain on process A and describe on fresh process B yield identical folders, workingDirectory, and revision", async () => {
        const instanceA = buildCombinedInstance();
        const instanceB = buildCombinedInstance();
        const ac = new AbortController();

        const retained = await retainWorkspaceForSandbox(instanceA, {
            sandboxId: "box-b2",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: {
                schema: 1,
                root: "a",
                folder: "cart/src",
                extra: { catalog: { root: "catalog", folder: "docs", required: true } },
            },
            defaults: {
                workingFolder: null,
                extra: [
                    { name: "home", root: "home", folder: "users/ana.contoso_example.invalid", home: true },
                    { name: "shared", root: "shared" },
                ],
            },
            signal: ac.signal,
        });
        assert.equal(retained.ok, true, JSON.stringify(retained));
        assert.deepEqual(retained.workspace.workingDirectory, { folder: "work", relativePath: "src" });

        // Brand-new instanceB (zero shared in-memory state) describes the exact same sandbox.
        const describedB = await describeWorkspaceForSandbox(instanceB, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: "box-b2", workspaceRef: retained.workspaceRef },
            signal: ac.signal,
        });
        assert.equal(describedB.ok, true, JSON.stringify(describedB));
        assert.equal(describedB.workspace.revision, retained.workspace.revision, "cross-process revision must match exactly");
        assert.deepEqual(describedB.workspace.folders, retained.workspace.folders, "cross-process folder set must match exactly");
        assert.deepEqual(describedB.workspace.workingDirectory, { folder: "work", relativePath: "src" }, "retained subfolder must survive describe (m3)");

        // Unknown sandbox on instanceB returns WORKSPACE_NOT_FOUND (no fallback).
        const missingB = await describeWorkspaceForSandbox(instanceB, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: "box-never", workspaceRef: "wsref-nope" },
            signal: ac.signal,
        });
        assert.equal(missingB.ok, false);
        assert.equal(missingB.code, "WORKSPACE_NOT_FOUND");

        const rel = await releaseWorkspaceForSandbox(instanceB, {
            sandboxId: "box-b2",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel.ok, true);
    });

    it("M4 & m9: clone recreation changes revision, overlapping roots are refused, and extra absolute Git alternates are rejected", async () => {
        // Overlapping roots at construction must throw.
        assert.throws(
            () => createRepoWorkspaceProvider({
                roots: [
                    { name: "a", path: repoRoot },
                    { name: "a2", path: repoRoot },
                ],
                serviceUrls: { a: serviceUrl, a2: serviceUrl },
            }),
            /overlap/i,
        );
        assert.throws(
            () => createPlainRootProvider({
                roots: [
                    { name: "p1", path: baseDir },
                    { name: "p2", path: sharedRoot },
                ],
            }),
            /overlap/i,
        );

        // Clone recreation must change sourceRef, checkoutRef, and revision.
        const make1 = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-gen", repo: "cart" }),
        });
        const c1 = await make1.json();
        const combined = buildCombinedInstance();
        const d1 = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-gen-1",
                sessionId: "sess-gen",
                rootSessionId: "tree-gen",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-gen/cart" },
                defaults: null,
            },
            signal: new AbortController().signal,
        });
        assert.equal(d1.ok, true);

        // m9: Adding an extra absolute alternates line alongside the valid relative line must fail with WORKSPACE_UNAVAILABLE.
        const altPath = path.join(c1.path, ".git", "objects", "info", "alternates");
        const origAlt = fs.readFileSync(altPath, "utf8");
        fs.writeFileSync(altPath, `${origAlt.trim()}\n/tmp/extra-objects\n`);
        try {
            const badAlt = await describeWorkspaceForSandbox(combined, {
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                target: {
                    lifetime: "dedicated",
                    sandboxId: "sbx-gen-1",
                    sessionId: "sess-gen",
                    rootSessionId: "tree-gen",
                    workspace: { schema: 1, root: "a", folder: "sessions/tree-gen/cart" },
                    defaults: null,
                },
                signal: new AbortController().signal,
            });
            assert.equal(badAlt.ok, false);
            assert.equal(badAlt.code, "WORKSPACE_UNAVAILABLE");
        } finally {
            fs.writeFileSync(altPath, origAlt);
        }

        // Unpin (via authenticated hostToken), delete, and recreate clone -> generation & revision MUST differ.
        const unpinRes = await fetch(new URL("/v1/clones/unpin-sandbox", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ checkout: "sessions/tree-gen/cart", sandboxId: "sbx-gen-1", owner: OWNER_ANA }),
        });
        assert.equal(unpinRes.status, 200);
        const delRes = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-gen", repo: "cart" }),
        });
        assert.equal(delRes.status, 200);
        await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-gen", repo: "cart" }),
        });

        const d2 = await describeWorkspaceForSandbox(combined, {
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-gen-2",
                sessionId: "sess-gen",
                rootSessionId: "tree-gen",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-gen/cart" },
                defaults: null,
            },
            signal: new AbortController().signal,
        });
        assert.equal(d2.ok, true);
        assert.notEqual(d2.workspace.revision, d1.workspace.revision, "recreated clone must have a new revision");
        assert.notEqual(
            d2.workspace.folders.find((f) => f.name === "work").checkoutRef,
            d1.workspace.folders.find((f) => f.name === "work").checkoutRef,
            "recreated clone must have a new checkoutRef",
        );
    });
});
