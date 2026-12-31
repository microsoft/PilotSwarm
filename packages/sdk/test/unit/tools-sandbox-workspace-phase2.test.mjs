/**
 * Unit 3 review-fix RED/GREEN tests (Phase 2: B3, B4, M2, M3, M5, M6, M7, M8,
 * m7, m10, and provider-neutral transientEntryPatterns from live-mount study).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    combineWorkspaceProviders,
    prepareWorkspace,
    describeWorkspaceForSandbox,
    retainWorkspaceForSandbox,
    releaseWorkspaceForSandbox,
    isToolsSandboxError,
    runCoordinatedPortalFileCall,
    runCoordinatedWorkspaceGitCall,
    runCoordinatedCanvasCommand,
    runCoordinatedCanvasFileCall,
    matchesTransientEntryPattern,
} from "../../dist/index.js";
import { InMemoryCheckoutWriterLeaseStore } from "../../dist/testing/index.js";
import { createRepoService, DEFAULT_ENTRY_TTL_MS, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox checkouts and fenced writes need Linux";

const OWNER_ANA = { provider: "idp", subject: "user-ana", displayName: "Ana" };
const OWNER_BEN = { provider: "idp", subject: "user-ben", displayName: "Ben" };

function makeHolder(overrides = {}) {
    return {
        sandboxId: "box-p2",
        sessionId: "sess-fix",
        lifetimeId: "life-fix-1",
        role: "control",
        holderId: "portal-inst-1",
        callId: "op-1",
        allocationId: null,
        startId: null,
        leaseEpoch: 1,
        ...overrides,
    };
}

// ─── B3 & M8: Repo service safety (never delete Git locks or idle-remove managed clones) ───

describe("Review B3 & M8: repo-service never deletes Git locks or idle-removes managed checkouts", { skip: linuxOnly }, () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let fakeNow;
    let sandboxHasPod;
    let activeWriterRefs;
    let service;
    let serviceUrl;
    let provider;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-u3-b3-")));
        repoRoot = path.join(baseDir, "a");
        fs.mkdirSync(repoRoot, { recursive: true });
        fs.writeFileSync(path.join(repoRoot, MARKER_FILE), "ok\n");

        fakeNow = Date.parse("2026-12-16T08:00:00Z");
        sandboxHasPod = () => false;
        activeWriterRefs = new Set();
        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: path.join(baseDir, "state.json"),
            hostToken: "test-b3-host-token",
            repos: { cart: { remote: fixture.remote } },
            now: () => fakeNow,
            idleCloneMs: 60 * 60 * 1000, // 1 hour
            entryTtlMs: 40 * 60 * 1000,  // 40 minutes
            isWorkerAlive: () => false,  // worker looks dead
            hasActiveWriterLease: async (checkoutRef) => activeWriterRefs.has(checkoutRef),
            sandboxHasPod: async (sandboxId) => sandboxHasPod(sandboxId),
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);
        provider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            hostToken: "test-b3-host-token",
            oneWriterPerClone: true,
        });
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("B3: dead worker entry + Workspace tab attach NEVER deletes .git/index.lock or refs lock in named or Dedicated checkouts", async () => {
        const ac = new AbortController();
        const retained = await retainWorkspaceForSandbox(provider, {
            sandboxId: "box-locks",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(retained.ok, true);

        // Attach once, then advance clock past 40m TTL so entry is dead.
        const a1 = await prepareWorkspace(provider, {
            sessionId: "sess-1",
            rootSessionId: "tree-1",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-locks/cart" },
            workspaceRef: retained.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "dead-worker",
            turnIndex: 1,
        });
        assert.equal(a1.ok, true);

        const namedIndexLock = path.join(repoRoot, "sandboxes", "box-locks", "cart", ".git", "index.lock");
        const namedRefLock = path.join(repoRoot, "sandboxes", "box-locks", "cart", ".git", "refs", "heads", "main.lock");
        fs.writeFileSync(namedIndexLock, "active rebase\n");
        fs.writeFileSync(namedRefLock, "active ref update\n");

        fakeNow += 50 * 60 * 1000; // > 40m TTL

        // Second attach (e.g. Ana opens Workspace tab) must leave both locks untouched.
        const a2 = await prepareWorkspace(provider, {
            sessionId: "sess-2",
            rootSessionId: "tree-2",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-locks/cart" },
            workspaceRef: retained.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "portal-reader",
            turnIndex: 1,
        });
        assert.equal(a2.ok, true);
        assert.equal(fs.existsSync(namedIndexLock), true, "named sandbox .git/index.lock must survive attach");
        assert.equal(fs.existsSync(namedRefLock), true, "named sandbox refs lock must survive attach");

        // Dedicated checkout: bind via describeForSandbox, plant lock, expire worker entry, re-attach -> lock stays.
        const made = await (await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-ded-lock", repo: "cart" }),
        })).json();
        const dedDesc = await describeWorkspaceForSandbox(provider, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-ded-lock",
                sessionId: "sess-ded-lock",
                rootSessionId: "tree-ded-lock",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-ded-lock/cart" },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(dedDesc.ok, true);
        const dedAttach1 = await prepareWorkspace(provider, {
            sessionId: "sess-ded-lock",
            rootSessionId: "tree-ded-lock",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-ded-lock/cart" },
            workspaceRef: dedDesc.workspace.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "dedicated",
            revision: 1,
            workerNodeId: "dead-worker",
            turnIndex: 1,
        });
        assert.equal(dedAttach1.ok, true);
        const dedIndexLock = path.join(made.path, ".git", "index.lock");
        fs.writeFileSync(dedIndexLock, "dedicated git gc\n");
        fakeNow += 50 * 60 * 1000;
        const dedAttach2 = await prepareWorkspace(provider, {
            sessionId: "sess-ded-lock",
            rootSessionId: "tree-ded-lock",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-ded-lock/cart" },
            workspaceRef: dedDesc.workspace.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "dedicated",
            revision: 2,
            workerNodeId: "worker-2",
            turnIndex: 2,
        });
        assert.equal(dedAttach2.ok, true);
        assert.equal(fs.existsSync(dedIndexLock), true, "dedicated sandbox .git/index.lock must survive attach");
    });

    it("M8: a clone is protected from idle cleanup and DELETE /v1/clones while a Dedicated sandbox uses it or a writer lease is held", async () => {
        const ac = new AbortController();
        const made = await (await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-m8", repo: "cart" }),
        })).json();
        fs.writeFileSync(path.join(made.path, "wip.txt"), "running server\n");

        const desc = await describeWorkspaceForSandbox(provider, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-m8",
                sessionId: "sess-m8",
                rootSessionId: "tree-m8",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-m8/cart" },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(desc.ok, true);

        // Past idleCloneMs with no Worker lease. The provider looked the folder up 40 minutes ago, before a command.
        const work = desc.workspace.folders.find((f) => f.name === "work");
        const remove = () => fetch(new URL("/v1/clones", serviceUrl), {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-m8", repo: "cart" }),
        });
        fakeNow += 48 * 60 * 60 * 1000;
        const looked = await (await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer test-b3-host-token" },
            body: JSON.stringify({ refs: [work.sourceRef] }),
        })).json();
        assert.deepEqual(looked.missing, []);
        fakeNow += DEFAULT_ENTRY_TTL_MS;
        await service.removeIdleClones();
        assert.equal(fs.existsSync(path.join(made.path, "wip.txt")), true, "Dedicated clone must survive idle cleanup");

        // DELETE /v1/clones is refused, too.
        const used = await remove();
        assert.equal(used.status, 409);
        assert.match(await used.text(), /is in use by a sandbox; it is free when the pod of the sandbox is gone, and 40 minutes after the last use/);

        // A month without a lookup is no proof: the pod can still run. A host that does not know, or fails, is no proof either.
        fakeNow += 30 * 24 * 60 * 60 * 1000;
        for (const answer of [() => true, () => undefined, () => { throw new Error("no database"); }]) {
            sandboxHasPod = answer;
            await service.removeIdleClones();
            assert.equal((await remove()).status, 409);
        }
        assert.equal(fs.existsSync(path.join(made.path, "wip.txt")), true, "the clone of a running pod stays");
        sandboxHasPod = () => false;

        // The hold is over, but a writer lease still protects the clone.
        fakeNow += 1;
        activeWriterRefs.add(work.checkoutRef);
        assert.equal((await remove()).status, 409);
        activeWriterRefs.delete(work.checkoutRef);

        // Nobody said that the sandbox is gone. No session on a Worker gets the clone, and it can be removed.
        const attach = await (await fetch(new URL("/v1/leases", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ checkout: "sessions/tree-m8/cart", sessionId: "s-worker", rootSessionId: "tree-m8", workerNodeId: "w1", turnIndex: 1 }),
        })).json();
        assert.equal(attach.code, "WORKSPACE_FORBIDDEN");
        assert.equal((await remove()).status, 200);
        assert.equal(fs.existsSync(made.path), false);
    });

    /** What a host does before it mounts folders into a pod. */
    const lookUp = async (folders, sandboxId) => {
        const answer = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-b3-host-token" },
            body: JSON.stringify({ refs: folders.map((folder) => folder.sourceRef), ...(sandboxId ? { sandboxId } : {}) }),
        });
        assert.deepEqual((await answer.json()).missing, []);
    };

    it("M8: an idle clone goes when its Dedicated sandbox has no pod, or gave the clone back", async () => {
        await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rootSessionId: "tree-m8b", repo: "cart" }),
        });
        const desc = await describeWorkspaceForSandbox(provider, {
            owner: OWNER_ANA, profileId: "p17", profileRevision: "r1", signal: new AbortController().signal,
            target: { lifetime: "dedicated", sandboxId: "sbx-m8b", sessionId: "sess-m8b", rootSessionId: "tree-m8b",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-m8b/cart" }, defaults: null },
        });
        assert.equal(desc.ok, true);
        await lookUp(desc.workspace.folders);
        fakeNow += 48 * 60 * 60 * 1000;
        sandboxHasPod = () => undefined;
        const isRemoved = async () => (await service.removeIdleClones()).some((removal) => removal.checkout === "sessions/tree-m8b/cart");
        assert.equal(await isRemoved(), false, "nobody said that the pod is gone");
        assert.equal((await provider.releaseSandbox({
            sandboxId: "sbx-m8b", owner: OWNER_ANA, workspaceRef: desc.workspace.workspaceRef, lifetime: "dedicated", signal: new AbortController().signal,
        })).ok, true);
        assert.equal(await isRemoved(), true);
    });

    it("M8: a sandbox that was only described, and that no pod ever started for, does not hold the clone for good", async () => {
        const root = "tree-m8f";
        await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rootSessionId: root, repo: "cart" }),
        });
        const describe = (sandboxId = "sbx-m8f") => describeWorkspaceForSandbox(provider, {
            owner: OWNER_ANA, profileId: "p17", profileRevision: "r1", signal: new AbortController().signal,
            target: { lifetime: "dedicated", sandboxId, sessionId: "s", rootSessionId: root, workspace: { schema: 1, root: "a", folder: `sessions/${root}/cart` }, defaults: null },
        });
        const { workspace } = await describe();
        sandboxHasPod = () => undefined;
        const goes = async () => (await service.removeIdleClones()).some((removal) => removal.checkout === `sessions/${root}/cart`);
        fakeNow += DEFAULT_ENTRY_TTL_MS;
        assert.equal(await goes(), false, "a start can be on its way");

        // The host asks where the folder is before a pod mounts it. From then on, only the end of the pod frees the clone.
        // The sandbox of a sub-agent in the same clone only talks, so it holds nothing.
        await describe("sbx-m8f-child");
        await lookUp(workspace.folders, "sbx-m8f");
        fakeNow += 48 * 60 * 60 * 1000;
        assert.equal(await goes(), false);
        await provider.releaseSandbox({ sandboxId: "sbx-m8f", owner: OWNER_ANA, workspaceRef: workspace.workspaceRef, lifetime: "dedicated", signal: new AbortController().signal });

        await describe();
        fakeNow += 48 * 60 * 60 * 1000;
        assert.equal(await goes(), true, "only described since then");
    });

    it("M8: a sandbox that used two clones gives both back at its end, and a clone that another sandbox holds stays", async () => {
        const signal = new AbortController().signal;
        const get = async (rootSessionId, sandboxId) => {
            await fetch(new URL("/v1/clones", serviceUrl), {
                method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rootSessionId, repo: "cart" }),
            });
            const described = await describeWorkspaceForSandbox(provider, {
                owner: OWNER_ANA, profileId: "p17", profileRevision: "r1", signal,
                target: { lifetime: "dedicated", sandboxId, sessionId: rootSessionId, rootSessionId, workspace: { schema: 1, root: "a", folder: `sessions/${rootSessionId}/cart` }, defaults: null },
            });
            await lookUp(described.workspace.folders);
            return described.workspace.workspaceRef;
        };
        await get("tree-m8c", "sbx-m8c");
        const last = await get("tree-m8d", "sbx-m8c");
        await get("tree-m8c", "sbx-m8-other");
        await get("tree-m8e", "sbx-m8c");
        const released = await provider.releaseSandbox({ sandboxId: "sbx-m8c", owner: OWNER_ANA, workspaceRef: last, lifetime: "dedicated", signal });
        assert.deepEqual(released, { ok: true });
        fakeNow += 48 * 60 * 60 * 1000;
        sandboxHasPod = () => undefined;
        const gone = (await service.removeIdleClones()).map((removal) => removal.checkout).filter((checkout) => /tree-m8[cde]/.test(checkout)).sort();
        assert.deepEqual(gone, ["sessions/tree-m8d/cart", "sessions/tree-m8e/cart"]);
    });
});

// ─── B4 & M5: Who may attach (Dedicated Worker exclusion, owner + membership checks) ───

describe("Review B4 & M5: Worker exclusion on Dedicated checkouts and owner/membership authorization on attach", { skip: linuxOnly }, () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let service;
    let serviceUrl;
    let authorizedMembers;
    let provider;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-u3-b4-")));
        repoRoot = path.join(baseDir, "a");
        fs.mkdirSync(repoRoot, { recursive: true });
        fs.writeFileSync(path.join(repoRoot, MARKER_FILE), "ok\n");

        authorizedMembers = new Set(["sess-member-ana"]);
        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: path.join(baseDir, "state.json"),
            hostToken: "test-b4-host-token",
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);
        provider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            hostToken: "test-b4-host-token",
            isAuthorizedMember: async (req) => authorizedMembers.has(req.sessionId),
        });
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("B4: once Dedicated describes a session clone, an uncontrolled Worker attach gets WORKSPACE_FORBIDDEN", async () => {
        await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-b4", repo: "cart" }),
        });
        const desc = await describeWorkspaceForSandbox(provider, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-b4",
                sessionId: "sess-member-ana",
                rootSessionId: "tree-b4",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-b4/cart" },
                defaults: null,
            },
            signal: new AbortController().signal,
        });
        assert.equal(desc.ok, true);

        // Worker child in the same tree without workspaceRef -> WORKSPACE_FORBIDDEN.
        const workerNoRef = await prepareWorkspace(provider, {
            sessionId: "sess-worker-child",
            rootSessionId: "tree-b4",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-b4/cart" },
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(workerNoRef.ok, false);
        assert.equal(workerNoRef.code, "WORKSPACE_FORBIDDEN");

        // Worker explicitly marked toolsSandboxKind: "null" even WITH workspaceRef -> WORKSPACE_FORBIDDEN.
        const workerWithRef = await prepareWorkspace(provider, {
            sessionId: "sess-member-ana",
            rootSessionId: "tree-b4",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-b4/cart" },
            workspaceRef: desc.workspace.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "null",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(workerWithRef.ok, false);
        assert.equal(workerWithRef.code, "WORKSPACE_FORBIDDEN");
    });

    it("M5: named checkout attach requires matching owner AND active membership, not just bearer workspaceRef", async () => {
        const retained = await retainWorkspaceForSandbox(provider, {
            sandboxId: "box-m5",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: new AbortController().signal,
        });
        assert.equal(retained.ok, true);

        // Missing owner -> WORKSPACE_FORBIDDEN.
        const noOwner = await prepareWorkspace(provider, {
            sessionId: "sess-member-ana",
            rootSessionId: "tree-m5",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-m5/cart" },
            workspaceRef: retained.workspaceRef,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(noOwner.ok, false);
        assert.equal(noOwner.code, "WORKSPACE_FORBIDDEN");

        // Different owner who learned workspaceRef -> WORKSPACE_FORBIDDEN.
        const wrongOwner = await prepareWorkspace(provider, {
            sessionId: "sess-member-ana",
            rootSessionId: "tree-m5",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-m5/cart" },
            workspaceRef: retained.workspaceRef,
            owner: OWNER_BEN,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(wrongOwner.ok, false);
        assert.equal(wrongOwner.code, "WORKSPACE_FORBIDDEN");

        // Right owner, non-member (detached) session -> WORKSPACE_FORBIDDEN.
        const detached = await prepareWorkspace(provider, {
            sessionId: "sess-detached",
            rootSessionId: "tree-m5",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-m5/cart" },
            workspaceRef: retained.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(detached.ok, false);
        assert.equal(detached.code, "WORKSPACE_FORBIDDEN");

        // Right owner + active member -> ok.
        const ok = await prepareWorkspace(provider, {
            sessionId: "sess-member-ana",
            rootSessionId: "tree-m5",
            workspace: { schema: 1, root: "a", folder: "sandboxes/box-m5/cart" },
            workspaceRef: retained.workspaceRef,
            owner: OWNER_ANA,
            toolsSandboxKind: "shared",
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(ok.ok, true, JSON.stringify(ok));
    });
});

// ─── M2, M3, M7, m7: Release reconciliation, preserved unpublished work, crashed writer recovery ───

describe("Review M2, M3, M7, m7: interrupted retain reconcile, preserved record, signal abort, and crashed writer recovery", () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let extraRoot;
    let stateFile;
    let service;
    let serviceUrl;
    let combined;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-u3-m2-")));
        repoRoot = path.join(baseDir, "a");
        extraRoot = path.join(baseDir, "catalog");
        stateFile = path.join(baseDir, "state.json");
        for (const dir of [repoRoot, extraRoot]) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, MARKER_FILE), "ok\n");
        }
        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile,
            hostToken: "test-m2-host-token",
            extraRoots: {
                catalog: { path: extraRoot, kind: "plain", readOnly: false },
            },
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);
        combined = combineWorkspaceProviders([
            createRepoWorkspaceProvider({ roots: [{ name: "a", path: repoRoot }], serviceUrls: { a: serviceUrl }, hostToken: "test-m2-host-token" }),
            createPlainRootProvider({ roots: [{ name: "catalog", path: extraRoot }], serviceUrl, hostToken: "test-m2-host-token" }),
        ]);
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("M2: reconciles interrupted preparing reservation by sandboxId without workspaceRef, repairs half-made clone, honours AbortSignal, and does not leak primary on extra failure", { skip: linuxOnly }, async () => {
        // 1. Combined retain with a missing required extra must NOT leak a primary checkout hold.
        const failedRetain = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-no-leak",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: {
                schema: 1,
                root: "a",
                folder: "cart",
                extra: { nope: { root: "catalog", folder: "missing-dir", required: true } },
            },
            defaults: null,
            signal: new AbortController().signal,
        });
        assert.equal(failedRetain.ok, false);
        assert.equal(failedRetain.code, "WORKSPACE_NOT_FOUND");
        assert.equal(Object.hasOwn(service.state().sandboxes, "box-no-leak"), false, "primary hold must not leak when extra fails");
        assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", "box-no-leak")), false);

        // 2. Aborted signal refuses without creating a hold.
        const aborted = new AbortController();
        aborted.abort();
        const abortedRes = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-aborted",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: aborted.signal,
        });
        assert.equal(abortedRes.ok, false);
        assert.equal(abortedRes.code, "WORKSPACE_UNAVAILABLE");
        assert.equal(Object.hasOwn(service.state().sandboxes, "box-aborted"), false);

        // 3. Half-made clone left behind in preparing state -> retry retain repairs it, and reconcile-by-id release cleans up another preparing one.
        const halfStatePath = path.join(baseDir, "half-state.json");
        const halfDir1 = path.join(repoRoot, "sandboxes", "box-half-repair", "cart");
        const halfDir2 = path.join(repoRoot, "sandboxes", "box-half-release", "cart");
        fs.mkdirSync(halfDir1, { recursive: true });
        fs.writeFileSync(path.join(halfDir1, "partial.tmp"), "junk");
        fs.mkdirSync(halfDir2, { recursive: true });
        fs.writeFileSync(path.join(halfDir2, "partial.tmp"), "junk");

        fs.writeFileSync(halfStatePath, JSON.stringify({
            clones: {},
            sandboxes: {
                "box-half-repair": {
                    sandboxId: "box-half-repair",
                    owner: { provider: OWNER_ANA.provider, subject: OWNER_ANA.subject },
                    repo: "cart",
                    checkout: "sandboxes/box-half-repair/cart",
                    workspaceRef: "wsref-half-repair",
                    generation: "gen-half1",
                    status: "preparing",
                    createdAt: Date.now(),
                },
                "box-half-release": {
                    sandboxId: "box-half-release",
                    owner: { provider: OWNER_ANA.provider, subject: OWNER_ANA.subject },
                    repo: "cart",
                    checkout: "sandboxes/box-half-release/cart",
                    workspaceRef: "wsref-never-learned",
                    generation: "gen-half2",
                    status: "preparing",
                    createdAt: Date.now(),
                },
            },
            leases: {},
            removals: [],
        }));
        // A half-made clone is one the service made in its own staging folder and recorded; a folder
        // it did not make at the checkout path is never reused or deleted.
        const halfStaging = ".ps-staging-0123456789abcdef";
        const halfState = JSON.parse(fs.readFileSync(halfStatePath, "utf8"));
        for (const [sandboxId, dir] of [["box-half-repair", halfDir1], ["box-half-release", halfDir2]]) {
            fs.chmodSync(path.dirname(dir), 0o755);
            fs.renameSync(dir, path.join(path.dirname(dir), halfStaging));
            const made = fs.statSync(path.join(path.dirname(dir), halfStaging), { bigint: true });
            halfState.sandboxes[sandboxId].staging = { name: halfStaging, dev: String(made.dev), ino: String(made.ino) };
        }
        fs.writeFileSync(halfStatePath, JSON.stringify(halfState));
        const svc2 = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: halfStatePath,
            hostToken: "test-half-host-token",
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        const url2 = await svc2.listen(0);
        try {
            const p2 = createRepoWorkspaceProvider({ roots: [{ name: "a", path: repoRoot }], serviceUrls: { a: url2 }, hostToken: "test-half-host-token" });
            const repaired = await retainWorkspaceForSandbox(p2, {
                sandboxId: "box-half-repair",
                owner: OWNER_ANA,
                profileId: "p17",
                profileRevision: "r1",
                workspace: { schema: 1, root: "a", folder: "cart" },
                defaults: null,
                signal: new AbortController().signal,
            });
            assert.equal(repaired.ok, true, JSON.stringify(repaired));
            assert.equal(fs.existsSync(path.join(halfDir1, ".git")), true);
            assert.deepEqual(fs.readdirSync(path.dirname(halfDir1)), ["cart"], "the recorded staging folder is removed");

            // Reconcile release by sandboxId + owner WITHOUT workspaceRef (CMS never learned it).
            const recRelease = await releaseWorkspaceForSandbox(p2, {
                sandboxId: "box-half-release",
                owner: OWNER_ANA,
                workspaceRef: null,
                reconcile: true,
                signal: new AbortController().signal,
            }, { computeReleaseConfirmed: true });
            assert.equal(recRelease.ok, true, JSON.stringify(recRelease));
            assert.equal(fs.existsSync(halfDir2), false);
            assert.equal(fs.existsSync(path.dirname(halfDir2)), false, "the recorded staging folder is removed");
            assert.equal(Object.hasOwn(svc2.state().sandboxes, "box-half-release"), false);
        } finally {
            await svc2.close();
        }
    });

    it("M3 & m7: release with dirty work keeps folder + durable preserved record and reports preserved:true; lost state with folder on disk refuses", { skip: linuxOnly }, async () => {
        const ac = new AbortController();
        const retained = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-dirty-m3",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(retained.ok, true);
        const dir = path.join(repoRoot, "sandboxes", "box-dirty-m3", "cart");
        fs.writeFileSync(path.join(dir, "unpublished.txt"), "important\n");

        const rel = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-dirty-m3",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel.ok, true);
        assert.equal(rel.preserved, true, "release must report preserved:true");
        assert.equal(rel.preservation?.dirty, true);
        assert.equal(fs.readFileSync(path.join(dir, "unpublished.txt"), "utf8"), "important\n");
        assert.ok(service.state().preservedSandboxes["box-dirty-m3"], "durable preservedSandboxes record must exist");

        // m7: orphan folder on disk with no service record refuses release instead of silent ok.
        fs.mkdirSync(path.join(repoRoot, "sandboxes", "box-lost-state", "cart"), { recursive: true });
        const lost = await releaseWorkspaceForSandbox(combined, {
            sandboxId: "box-lost-state",
            owner: OWNER_ANA,
            workspaceRef: "wsref-unknown",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(lost.ok, false);
        assert.equal(lost.code, "WORKSPACE_UNAVAILABLE");
    });
});

// ─── M6, m10, and transientEntryPatterns ─────────────────────────────────────

describe("Review M6, m10, and neutral transientEntryPatterns across portal listing, canvas listing, and Git status", () => {
    let dir;
    let rootDir;
    let cartDir;
    let libDir;
    let filesConfig;
    let workspace;

    before(async () => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-u3-m6-")));
        rootDir = path.join(dir, "a");
        cartDir = path.join(rootDir, "sandboxes", "box-m6", "cart");
        libDir = path.join(rootDir, "sandboxes", "box-m6", "lib");
        fs.mkdirSync(path.join(cartDir, "src"), { recursive: true });
        fs.mkdirSync(libDir, { recursive: true });
        fs.writeFileSync(path.join(rootDir, ".pilotswarm-export"), "ok\n");
        await git(["init", "-q", "-b", "main", cartDir]);
        fs.writeFileSync(path.join(cartDir, "src", "total.txt"), "17\n");
        await git(["-C", cartDir, "add", "src/total.txt"]);
        await git(["-C", cartDir, "-c", "user.name=tester", "-c", "user.email=tester@example.invalid", "commit", "-q", "-m", "init"]);

        filesConfig = { roots: [{ name: "a", path: rootDir }], requireMarker: true };
        workspace = {
            workspaceRef: "wsref-box-m6",
            revision: "wsrev-box-m6",
            folders: [
                { name: "work", sourceRef: "src-cart-m6", checkoutRef: "chk-cart-m6", readOnly: false, required: true },
                { name: "lib", sourceRef: "src-lib-m6", checkoutRef: "chk-lib-m6", readOnly: false, required: false },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };
    });

    after(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("M6 & m10: coordinated entry points for portal, Git, canvas command, and canvas files require store, block Worker null, reserve checkouts, and honor busy exclusion", { skip: linuxOnly }, async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const resolveFolder = (name) => (name === "work" ? { base: cartDir, rootPath: rootDir } : name === "lib" ? { base: libDir, rootPath: rootDir } : null);

        // Missing store refused with INVALID_INPUT.
        await assert.rejects(
            () => runCoordinatedWorkspaceGitCall({
                store: null,
                workspace,
                holder: makeHolder({ callId: "git-no-store" }),
                folder: "work",
                call: { what: "status" },
                runGit: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
            }),
            (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
        );

        // Uncontrolled Worker ("null") refused on managed checkout via assertManagedCheckoutAccess.
        await assert.rejects(
            () => runCoordinatedCanvasCommand({
                store,
                workspace,
                bindingKind: "null",
                holder: makeHolder({ callId: "cmd-null" }),
                folder: "work",
                run: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, jobTreeState: "exited" }),
            }),
            (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_FORBIDDEN",
        );

        // Hold chk-lib-m6 -> default unrestricted mutating workspace_git on work gets WORKSPACE_BUSY (m10),
        // while explicit unrestricted: false on work succeeds.
        const libBlocker = makeHolder({ sessionId: "sess-other", lifetimeId: "life-other", holderId: "other-1", callId: "hold-lib" });
        await store.reserve({ checkoutRefs: ["chk-lib-m6"], holder: libBlocker });
        try {
            await assert.rejects(
                () => runCoordinatedWorkspaceGitCall({
                    store,
                    workspace,
                    bindingKind: "shared",
                    holder: makeHolder({ callId: "git-default-unrestricted" }),
                    folder: "work",
                    hooksDisabled: true,
                    call: { what: "checkout", branch: "main" },
                    runGit: async (args) => ({ exitCode: 0, stdout: await git(["-C", cartDir, ...args]), stderr: "", truncated: false }),
                }),
                (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_BUSY",
            );

            const scopedGit = await runCoordinatedWorkspaceGitCall({
                store,
                workspace,
                bindingKind: "shared",
                holder: makeHolder({ callId: "git-scoped" }),
                folder: "work",
                unrestricted: false,
                call: { what: "checkout", branch: "main" },
                runGit: async (args) => ({ exitCode: 0, stdout: await git(["-C", cartDir, ...args]), stderr: "", truncated: false }),
            });
            assert.equal(scopedGit.repo, true);

            // Canvas command defaults to all writable checkouts -> gets WORKSPACE_BUSY while lib is held.
            await assert.rejects(
                () => runCoordinatedCanvasCommand({
                    store,
                    workspace,
                    bindingKind: "shared",
                    holder: makeHolder({ callId: "canvas-cmd-busy" }),
                    folder: "work",
                    run: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, jobTreeState: "exited" }),
                }),
                (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_BUSY",
            );

            // Canvas file write to work (whose checkout chk-cart-m6 is free) succeeds and releases.
            const cWrite = await runCoordinatedCanvasFileCall({
                store,
                workspace,
                bindingKind: "shared",
                holder: makeHolder({ callId: "canvas-write-ok" }),
                filesConfig,
                resolveFolder,
                call: { op: "write", folder: "work", path: "src/canvas.txt", contentBase64: Buffer.from("hi\n").toString("base64") },
            });
            assert.ok(cWrite.etag);
            assert.deepEqual(await store.list(["chk-cart-m6"]), []);
        } finally {
            await store.release({ checkoutRefs: ["chk-lib-m6"], holder: libBlocker, proof: "call_exited" });
        }
    });

    it("transientEntryPatterns: hides matching entries from portal listing, canvas listing, and Git status only when declared; hides nothing when omitted", { skip: linuxOnly }, async () => {
        const ghostFile = path.join(cartDir, "src", ".ghost-0001");
        fs.writeFileSync(ghostFile, "lingering delete\n");
        const store = new InMemoryCheckoutWriterLeaseStore();
        const resolveFolder = (name) => (name === "work" ? { base: cartDir, rootPath: rootDir } : null);
        const runGit = async (args) => ({ exitCode: 0, stdout: await git(["-C", cartDir, ...args]), stderr: "", truncated: false });

        assert.equal(matchesTransientEntryPattern("src/.ghost-0001", [".ghost-*"]), true);
        assert.equal(matchesTransientEntryPattern("src/total.txt", [".ghost-*"]), false);
        assert.equal(matchesTransientEntryPattern("src/.ghost-0001", []), false);

        try {
            // 1. With NO transientEntryPatterns: ghost entry IS visible in portal list, canvas list, and Git status.
            const portalNoFilter = await runCoordinatedPortalFileCall({
                store,
                workspace,
                holder: makeHolder({ callId: "list-no-filter" }),
                filesConfig,
                resolveFolder,
                call: { op: "list", folder: "work", path: "src" },
            });
            assert.equal(portalNoFilter.entries.some((e) => e.name === ".ghost-0001"), true, "without pattern, entry must be visible in portal list");

            const gitNoFilter = await runCoordinatedWorkspaceGitCall({
                store,
                workspace,
                holder: makeHolder({ callId: "git-no-filter" }),
                folder: "work",
                unrestricted: false,
                runnerDisablesSideEffects: true,
                call: { what: "status" },
                runGit,
            });
            assert.equal(gitNoFilter.files.some((f) => f.path === "src/.ghost-0001"), true, "without pattern, entry must be visible in git status");

            // 2. With transientEntryPatterns: [".ghost-*"] declared on workspace: hidden from portal list, canvas list, and Git status.
            const wsWithPattern = { ...workspace, transientEntryPatterns: [".ghost-*"] };

            const portalFiltered = await runCoordinatedPortalFileCall({
                store,
                workspace: wsWithPattern,
                holder: makeHolder({ callId: "list-filtered" }),
                filesConfig,
                resolveFolder,
                call: { op: "list", folder: "work", path: "src" },
            });
            assert.equal(portalFiltered.entries.some((e) => e.name === ".ghost-0001"), false, "matching transient entry must be hidden in portal list");
            assert.equal(portalFiltered.entries.some((e) => e.name === "total.txt"), true, "ordinary files must remain visible");

            const canvasFiltered = await runCoordinatedCanvasFileCall({
                store,
                workspace: wsWithPattern,
                holder: makeHolder({ callId: "canvas-list-filtered" }),
                filesConfig,
                resolveFolder,
                call: { op: "list", folder: "work", path: "src" },
            });
            assert.equal(canvasFiltered.entries.some((e) => e.name === ".ghost-0001"), false, "matching transient entry must be hidden in canvas list");

            const gitFiltered = await runCoordinatedWorkspaceGitCall({
                store,
                workspace: wsWithPattern,
                holder: makeHolder({ callId: "git-filtered" }),
                folder: "work",
                unrestricted: false,
                runnerDisablesSideEffects: true,
                call: { what: "status" },
                runGit,
            });
            assert.equal(gitFiltered.files.some((f) => f.path === "src/.ghost-0001"), false, "matching transient entry must be hidden in git status");
        } finally {
            fs.rmSync(ghostFile, { force: true });
        }
    });
});
