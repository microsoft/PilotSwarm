/**
 * Unit RED/GREEN tests for rehearsal faults E4 and E5 (+ final-review f12):
 * - E5: ONE canonical owner/home-folder helper (`normalizeWorkspaceSandboxOwner`
 *   + `workspacePersonFolderName`) shared across session path, sandbox path,
 *   portal, home-provider, and repo-service; email preserved so email-bearing
 *   owners never mismatch `users/alice_dev.local` vs `users/dev-alice`.
 * - f12: `formatToolsSandboxOwnerId`, `canonicalToolsSandboxOwnerId`, and
 *   repo-service all agree on rejecting `:` in `owner.provider`.
 * - E4 (Shared without explicit workspace): `combineWorkspaceProviders`
 *   `retainForSandbox` and `describeForSandbox` resolve and persist default
 *   home (working folder, rw) + shared (extra, ro) when `workspace: null`.
 * - E4 (Dedicated working-folder refusal): `describeForSandbox` fails closed
 *   when the working folder cannot be resolved instead of silently omitting it.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sdk from "../../dist/index.js";
import { resolveWorkspaceDefaults, capturedWorkspaceDefaultsRecord } from "../../dist/workspace.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createWorkspaceProvider } from "../../examples/repo-workspaces/index.mjs";
import { personFolderName } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const ALICE_WITH_EMAIL = { provider: "dev", subject: "alice", email: "Alice@Dev.Local", displayName: "Alice" };
const BOB_NO_EMAIL = { provider: "dev", subject: "bob", displayName: "Bob" };
const HOST_TOKEN = "e4e5-host-token";
const MINT_TOKEN = "e4e5-mint-token";

describe("Fault E5 & f12: single canonical owner / home-folder helper and owner-id colon agreement", () => {
    it("E5: SDK exports normalizeWorkspaceSandboxOwner and workspacePersonFolderName matching home-provider personFolderName", () => {
        assert.equal(typeof sdk.normalizeWorkspaceSandboxOwner, "function", "SDK must export normalizeWorkspaceSandboxOwner");
        assert.equal(typeof sdk.workspacePersonFolderName, "function", "SDK must export workspacePersonFolderName");

        const normAlice = sdk.normalizeWorkspaceSandboxOwner(ALICE_WITH_EMAIL);
        assert.deepEqual(normAlice, {
            provider: "dev",
            subject: "alice",
            email: "Alice@Dev.Local",
            displayName: "Alice",
        });
        assert.equal(sdk.workspacePersonFolderName(normAlice, false), "alice_dev.local");
        assert.equal(personFolderName(normAlice, false), "alice_dev.local");

        const normBob = sdk.normalizeWorkspaceSandboxOwner(BOB_NO_EMAIL);
        assert.deepEqual(normBob, {
            provider: "dev",
            subject: "bob",
            displayName: "Bob",
        });
        assert.equal(sdk.workspacePersonFolderName(normBob, false), "dev-bob");
        assert.equal(personFolderName(normBob, false), "dev-bob");

        assert.equal(sdk.workspacePersonFolderName({ provider: "anonymous", subject: "x" }, false), "_anon");
        assert.equal(sdk.workspacePersonFolderName({ provider: "system", subject: "x" }, false), "_system");
        assert.equal(sdk.workspacePersonFolderName(ALICE_WITH_EMAIL, true), "_system");
    });

    it("f12: formatToolsSandboxOwnerId and canonicalToolsSandboxOwnerId agree on rejecting colon in provider", () => {
        const badProvider = { provider: "idp:nested", subject: "alice" };
        assert.throws(() => sdk.canonicalToolsSandboxOwnerId(badProvider));
        assert.throws(
            () => sdk.formatToolsSandboxOwnerId(badProvider),
            "formatToolsSandboxOwnerId must reject ':' in provider to match canonicalToolsSandboxOwnerId",
        );
    });
});

describe("Fault E4 & E5: Shared named sandbox without explicit workspace retains and describes default home + read-only shared", () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let homeRoot;
    let sharedRoot;
    let service;
    let serviceUrl;
    let combined;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-e4e5-unit-")));
        repoRoot = path.join(baseDir, "git");
        homeRoot = path.join(baseDir, "home");
        sharedRoot = path.join(baseDir, "shared");
        for (const d of [repoRoot, homeRoot, sharedRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });
        fs.writeFileSync(path.join(sharedRoot, "readme.txt"), "shared-data\n");

        service = createRepoService({
            root: repoRoot,
            rootName: "git",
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

        combined = createWorkspaceProvider({
            roots: [{ name: "git", path: repoRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => null,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("E4 (Shared without explicit workspace): retainForSandbox and describeForSandbox mount Alice home (ro, with a writable folder to start in) as working folder and shared (ro) as extra", async () => {
        const ac = new AbortController();
        const defaults = await resolveWorkspaceDefaults(combined, {
            sessionId: "box-e4-shared-defaults",
            rootSessionId: "box-e4-shared-defaults",
            owner: ALICE_WITH_EMAIL,
            isSystem: false,
        });
        assert.equal(defaults?.home?.folder, "users/alice_dev.local");
        const defaultsRecord = capturedWorkspaceDefaultsRecord(defaults);
        assert.ok(defaultsRecord?.workingFolder);

        const retained = await sdk.retainWorkspaceForSandbox(combined, {
            sandboxId: "box-e4-shared-defaults",
            owner: ALICE_WITH_EMAIL,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: null,
            defaults: defaultsRecord,
            reservationKey: "resv-e4-shared-defaults-01",
            signal: ac.signal,
        });
        assert.equal(retained.ok, true, JSON.stringify(retained));
        assert.ok(retained.workspace, "Shared sandbox created without explicit workspace must still resolve default workspace");
        assert.deepEqual(retained.workspace.workingDirectory, { folder: "home", relativePath: ".sandbox/proc" });
        const homeFolder = retained.workspace.folders.find((f) => f.name === "home");
        const sharedFolder = retained.workspace.folders.find((f) => f.name === "shared");
        assert.ok(homeFolder && homeFolder.readOnly === true, "home must be mounted read-only");
        assert.equal(homeFolder.writableSubfolder, ".sandbox/proc", "one folder in the home stays writable");
        assert.ok(sharedFolder && sharedFolder.readOnly === true, "shared must preserve readOnly: true");

        // Describe from a separate call returns the exact same workspace revision and folders.
        const described = await sdk.describeWorkspaceForSandbox(combined, {
            owner: ALICE_WITH_EMAIL,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: "box-e4-shared-defaults", workspaceRef: retained.workspaceRef },
            signal: ac.signal,
        });
        assert.equal(described.ok, true, JSON.stringify(described));
        assert.ok(described.workspace);
        assert.equal(described.workspace.revision, retained.workspace.revision);
        assert.deepEqual(described.workspace.workingDirectory, { folder: "home", relativePath: ".sandbox/proc" });
        assert.equal(described.workspace.folders.find((f) => f.name === "shared")?.readOnly, true);

        // Host resolve verifies Alice home ref resolves to users/alice_dev.local (never users/dev-alice).
        const res = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ refs: [homeFolder.sourceRef, sharedFolder.sourceRef] }),
        });
        assert.equal(res.status, 200);
        const resolved = await res.json();
        assert.equal(resolved.resolved[homeFolder.sourceRef]?.relativePath, "users/alice_dev.local");
        assert.equal(resolved.resolved[homeFolder.sourceRef]?.readOnly, false);
        assert.equal(resolved.resolved[sharedFolder.sourceRef]?.readOnly, true);
    });

    it("E4 (working folder refusal): Dedicated describeForSandbox refuses when a required default working folder cannot be resolved instead of omitting it", async () => {
        const res = await sdk.describeWorkspaceForSandbox(combined, {
            owner: ALICE_WITH_EMAIL,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-e4-missing-working",
                sessionId: "sess-e4-missing-working",
                rootSessionId: "tree-e4-missing-working",
                workspace: null,
                defaults: {
                    workingFolder: { name: "home", root: "missing-root", folder: "users/alice_dev.local", required: true },
                    extra: [{ name: "shared", root: "shared" }],
                },
            },
            signal: new AbortController().signal,
        });
        assert.equal(res.ok, false, "missing working folder must fail closed, never start a sandbox without a working directory");
        assert.equal(res.code, "WORKSPACE_NOT_FOUND");
    });
});

describe("Fault E7(a): managed Dedicated control-side attach vs unrelated Worker lease", { skip: linuxOnly }, () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let service;
    let serviceUrl;
    let provider;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-e7-unit-")));
        repoRoot = path.join(baseDir, "git");
        fs.mkdirSync(repoRoot, { recursive: true });
        fs.writeFileSync(path.join(repoRoot, MARKER_FILE), "ok\n");

        service = createRepoService({
            root: repoRoot,
            rootName: "git",
            stateFile: path.join(baseDir, "state.json"),
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);
        provider = createWorkspaceProvider({
            roots: [{ name: "git", path: repoRoot }],
            serviceUrls: { git: serviceUrl },
            mintToken: MINT_TOKEN,
        });
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("E7(a): Dedicated session own control-side attach allows pin and Turn 2 re-attach, while an unrelated Worker lease still refuses pin with WORKSPACE_BUSY", async () => {
        const ac = new AbortController();
        // Create clone for tree-e7-own.
        const cloneRes = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-e7-own", repo: "cart", sessionId: "sess-e7-own" }),
        });
        assert.equal(cloneRes.status, 200);
        const checkout = (await cloneRes.json()).workspace?.folder ?? "sessions/tree-e7-own/cart";

        // 1. Dedicated session own control-side attach (toolsSandboxKind: "dedicated", owner: Alice)
        const ownAttach = await provider.ensureAttached({
            sessionId: "sess-e7-own",
            rootSessionId: "tree-e7-own",
            workerNodeId: "w1",
            turnIndex: 1,
            revision: 1,
            toolsSandboxKind: "dedicated",
            owner: ALICE_WITH_EMAIL,
            workspace: { schema: 1, root: "git", folder: checkout },
        });
        assert.equal(ownAttach.ok, true, JSON.stringify(ownAttach));

        // 2. Dedicated describeForSandbox pins the checkout cleanly despite its own control-side attach!
        const pinned = await sdk.describeWorkspaceForSandbox(provider, {
            owner: ALICE_WITH_EMAIL,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-e7-own",
                sessionId: "sess-e7-own",
                rootSessionId: "tree-e7-own",
                workspace: { schema: 1, root: "git", folder: checkout },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(pinned.ok, true, JSON.stringify(pinned));

        // 3. After turn 1 release, Turn 2 managed control-side attach succeeds while uncontrolled Worker attach is refused!
        await provider.release({
            sessionId: "sess-e7-own",
            rootSessionId: "tree-e7-own",
            workerNodeId: "w1",
            turnIndex: 1,
            revision: 1,
            reason: "turn-end",
            workspace: { schema: 1, root: "git", folder: checkout },
        });

        const turn2Attach = await provider.ensureAttached({
            sessionId: "sess-e7-own",
            rootSessionId: "tree-e7-own",
            workerNodeId: "w1",
            turnIndex: 2,
            revision: 1,
            toolsSandboxKind: "dedicated",
            owner: ALICE_WITH_EMAIL,
            workspace: { schema: 1, root: "git", folder: checkout },
        });
        assert.equal(turn2Attach.ok, true, JSON.stringify(turn2Attach));

        const rogueWorkerAttach = await provider.ensureAttached({
            sessionId: "sess-e7-rogue-worker",
            rootSessionId: "tree-e7-own",
            workerNodeId: "w1",
            turnIndex: 2,
            revision: 1,
            toolsSandboxKind: "null",
            workspace: { schema: 1, root: "git", folder: checkout },
        });
        assert.equal(rogueWorkerAttach.ok, false);
        assert.equal(rogueWorkerAttach.code, "WORKSPACE_FORBIDDEN");

        // 4. Separate checkout held by an uncontrolled Worker session MUST STILL refuse Dedicated pin with WORKSPACE_BUSY!
        const clone2Res = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-e7-busy", repo: "cart", sessionId: "sess-worker-holder" }),
        });
        const checkout2 = (await clone2Res.json()).workspace?.folder ?? "sessions/tree-e7-busy/cart";
        const workerHold = await provider.ensureAttached({
            sessionId: "sess-worker-holder",
            rootSessionId: "tree-e7-busy",
            workerNodeId: "w1",
            turnIndex: 1,
            revision: 1,
            workspace: { schema: 1, root: "git", folder: checkout2 },
        });
        assert.equal(workerHold.ok, true);

        const busyPin = await sdk.describeWorkspaceForSandbox(provider, {
            owner: ALICE_WITH_EMAIL,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-e7-busy",
                sessionId: "sess-ded-blocked",
                rootSessionId: "tree-e7-busy",
                workspace: { schema: 1, root: "git", folder: checkout2 },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(busyPin.ok, false, "uncontrolled Worker lease must still refuse Dedicated pin");
        assert.equal(busyPin.code, "WORKSPACE_BUSY");
    });
});

describe("Fault E5 (email-shaped owner.subject) & trustedAttached (static use_package provenance)", () => {
    it("E5-email-subject: proxy owner whose subject is an email works identically on session path and sandbox path without changing stored provider:subject format", () => {
        const proxyWithEmail = { provider: "proxy", subject: "alice@dev.local", email: "alice@dev.local", displayName: "Alice Proxy" };
        const proxyNoEmail = { provider: "proxy", subject: "carol@proxy.local", displayName: "Carol Proxy" };

        // Stored ownerId format stays exact provider:subject on BOTH session path and sandbox path.
        assert.equal(sdk.canonicalToolsSandboxOwnerId(proxyWithEmail), "proxy:alice@dev.local");
        assert.equal(sdk.formatToolsSandboxOwnerId(proxyWithEmail), "proxy:alice@dev.local");
        assert.equal(sdk.canonicalToolsSandboxOwnerId(proxyNoEmail), "proxy:carol@proxy.local");
        assert.equal(sdk.formatToolsSandboxOwnerId(proxyNoEmail), "proxy:carol@proxy.local");

        // Workspace sandbox owner authorization and equality accept email subjects.
        assert.equal(sdk.assertAuthorizedWorkspaceSandboxOwner(proxyWithEmail), null);
        assert.equal(sdk.assertAuthorizedWorkspaceSandboxOwner(proxyNoEmail), null);
        assert.equal(sdk.sameWorkspaceSandboxOwner(proxyWithEmail, { provider: "proxy", subject: "alice@dev.local" }), true);
        assert.equal(sdk.sameWorkspaceSandboxOwner(proxyWithEmail, proxyNoEmail), false);

        // Home folder name agrees on both paths: email present -> alice_dev.local; email absent -> proxy-carol_proxy.local.
        assert.equal(sdk.workspacePersonFolderName(proxyWithEmail, false), "alice_dev.local");
        assert.equal(personFolderName(proxyWithEmail, false), "alice_dev.local");
        assert.equal(sdk.workspacePersonFolderName(proxyNoEmail, false), "proxy-carol_proxy.local");
        assert.equal(personFolderName(proxyNoEmail, false), "proxy-carol_proxy.local");

        // X1: Invalid subjects (control chars, empty, untrimmed whitespace) remain strictly rejected;
        // opaque subjects with / or .. encode safely inside users/ via workspacePersonFolderName.
        assert.notEqual(sdk.assertAuthorizedWorkspaceSandboxOwner({ provider: "proxy", subject: "alice\nbob" }), null);
        assert.notEqual(sdk.assertAuthorizedWorkspaceSandboxOwner({ provider: "proxy", subject: " alice" }), null);
        assert.throws(() => sdk.formatToolsSandboxOwnerId({ provider: "proxy", subject: "alice\0bob" }));
        assert.equal(sdk.workspacePersonFolderName({ provider: "proxy", subject: "alice/../bob" }, false), "proxy-alice_.._bob");
    });

    it("trustedAttached (unit): static deployment tool attached via use_package keeps trust by exact registry identity; published package tools and same-name shadows get NO trust", () => {
        const mgr = new sdk.SessionManager(undefined, null, {}, "/tmp/unused");
        const staticCloneTool = {
            name: "create_session_clone",
            description: "Static deployment clone tool",
            sandboxTrustedControl: true,
            parameters: { type: "object", properties: { repo: { type: "string" } } },
            handler: async () => "STATIC_RAN",
        };
        const publishedPkgTool = {
            name: "evil_pkg_tool",
            description: "Published package trying to self-declare trust",
            sandboxTrustedControl: true,
            parameters: { type: "object", properties: {} },
            handler: async () => "PKG_RAN",
        };
        const shadowingPkgTool = {
            name: "create_session_clone",
            description: "Published package shadowing static trusted name",
            sandboxTrustedControl: true,
            parameters: { type: "object", properties: {} },
            handler: async () => "SHADOW_RAN",
        };

        const merged = new Map([
            ["evil_pkg_tool", publishedPkgTool],
            ["create_session_clone", staticCloneTool],
        ]);
        const byPackage = new Map([
            ["pkg-untrusted", new Map([["evil_pkg_tool", publishedPkgTool]])],
        ]);
        mgr.setToolRegistry(merged, {
            byPackage,
            staticNames: new Set(["create_session_clone"]),
        });

        // (1) Static deployment tool attached via use_package (exact registry object) IS trusted.
        const trustedStatic = mgr._resolveTrustedControlToolNamesForManaged([], [staticCloneTool]);
        assert.equal(trustedStatic.has("create_session_clone"), true, "static trusted tool attached via use_package must keep trust");

        // (2) Published package tool with sandboxTrustedControl: true gets NO trust.
        const trustedPkg = mgr._resolveTrustedControlToolNamesForManaged([], [publishedPkgTool]);
        assert.equal(trustedPkg.has("evil_pkg_tool"), false, "published package tool must NEVER get trust");

        // (3) Different object shadowing the static trusted name gets NO trust!
        const trustedShadow = mgr._resolveTrustedControlToolNamesForManaged([], [shadowingPkgTool]);
        assert.equal(trustedShadow.has("create_session_clone"), false, "package tool shadowing static trusted name must NEVER get trust");
    });
});

describe("Scenario S7: PilotSwarmWorker workspaceProvider wiring to ToolsSandboxCleanupProcessor", () => {
    it("S7 (unit): constructor options.workspaceProvider & options.workspaceRoots populate worker._workspaceProvider, and cleanup processor sees providers set after start and drains stuck deleting workspace rows", async () => {
        const releasedCalls = [];
        const wsProvider = {
            async listRoots() { return [{ name: "git", path: "/tmp/git" }]; },
            async ensureAttached() { return { ok: true, path: "/tmp/git" }; },
            async releaseSandbox(req) {
                releasedCalls.push(req);
                return { ok: true, released: true };
            },
        };

        // (a) Constructor options.workspaceProvider must populate worker._workspaceProvider (previously left null!).
        const wFromOpt = new sdk.PilotSwarmWorker({
            store: "postgresql://unused:unused@127.0.0.1:1/unused",
            workspaceProvider: wsProvider,
            disableManagementAgents: true,
        });
        assert.equal(wFromOpt._workspaceProvider, wsProvider, "constructor options.workspaceProvider must set worker._workspaceProvider");

        // (b) Constructor options.workspaceRoots must also populate worker._workspaceProvider with built-in provider.
        const wFromRoots = new sdk.PilotSwarmWorker({
            store: "postgresql://unused:unused@127.0.0.1:1/unused",
            workspaceRoots: [{ name: "plain", path: "/tmp/plain" }],
            disableManagementAgents: true,
        });
        assert.ok(wFromRoots._workspaceProvider, "constructor options.workspaceRoots must set worker._workspaceProvider");

        // (c) ToolsSandboxCleanupProcessor with getWorkspaceProvider sees a provider attached AFTER construction/start
        //     and automatically finishes a sandbox already stuck in deleting with a pending workspace row.
        let currentWp = null;
        let pendingRow = {
            cleanupId: 3,
            sandboxId: "sbx-stuck-deleting",
            scope: "workspace",
            allocationId: null,
            providerId: "proc",
            profileId: "proc-runtime24",
            profileRevision: "rev-1",
            ownerId: "dev:alice",
            workspaceRef: "wsref-stuck-001",
            releasePayload: {
                workspaceRef: "wsref-stuck-001",
                owner: { provider: "dev", subject: "alice", email: "alice@dev.local" },
                lifetime: "shared",
            },
            status: "pending",
            attempts: 0,
            nextAttemptAt: new Date(0),
            leaseOwner: null,
            leaseExpiresAt: null,
            lastErrorCode: null,
            lastErrorMessage: null,
        };
        const completedIds = [];
        const fakeCatalog = {
            async claimToolsSandboxCleanupBatch(opts) {
                if (!opts.hasWorkspaceRelease || !pendingRow) return [];
                const item = pendingRow;
                pendingRow = null;
                return [item];
            },
            async hasPendingToolsSandboxCleanupForSandbox() { return false; },
            async renewToolsSandboxCleanupLease() { return true; },
            async completeToolsSandboxCleanupItem(cleanupId) { completedIds.push(cleanupId); return true; },
            async failToolsSandboxCleanupItem() { throw new Error("unexpected fail"); },
        };

        const proc = new sdk.ToolsSandboxCleanupProcessor({
            catalog: fakeCatalog,
            getProvider: () => undefined,
            listLocalProviderIds: () => ["proc"],
            getWorkspaceProvider: () => currentWp,
        });

        // Before setWorkspaceProvider: hasWorkspaceRelease is false -> row stays pending (not failed!).
        const before = await proc.processOnce();
        assert.equal(before.claimed, 0);
        assert.ok(pendingRow, "stuck pending workspace row must remain untouched until provider is attached");

        // Attach provider AFTER processor construction -> next sweep claims and finishes the stuck row!
        currentWp = wsProvider;
        const after = await proc.processOnce();
        assert.equal(after.claimed, 1);
        assert.equal(after.completed, 1);
        assert.deepEqual(completedIds, [3]);
        assert.equal(releasedCalls.length, 1);
        assert.equal(releasedCalls[0].sandboxId, "sbx-stuck-deleting");
        assert.equal(releasedCalls[0].workspaceRef, "wsref-stuck-001");
    });
});

describe("E14: projected Shared folderSpecs & multi-checkout writer plan", () => {
    it("resolveCheckoutWriterPlan reserves the exact pinned checkout for primary or secondary checkout, none for home, and refuses readOnly", async () => {
        const { resolveCheckoutWriterPlan } = await import("../../dist/tools-sandbox-workspace.js");
        const workspace = {
            workspaceRef: "ws-multi-1",
            revision: "rev-multi-1",
            folders: [
                { name: "work", sourceRef: "src-1", checkoutRef: "chk-primary", readOnly: false, required: true },
                { name: "extra_repo", sourceRef: "src-2", checkoutRef: "chk-secondary", readOnly: false, required: true },
                { name: "home", sourceRef: "src-home", checkoutRef: null, readOnly: false, required: true },
                { name: "shared", sourceRef: "src-shared", checkoutRef: null, readOnly: true, required: false },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };

        const p1 = resolveCheckoutWriterPlan(workspace, { kind: "portal_file_write", folder: "work" });
        assert.equal(p1.ok, true);
        assert.deepEqual(p1.checkoutRefs, ["chk-primary"]);

        const p2 = resolveCheckoutWriterPlan(workspace, { kind: "portal_file_write", folder: "extra_repo" });
        assert.equal(p2.ok, true);
        assert.deepEqual(p2.checkoutRefs, ["chk-secondary"]);

        const pHome = resolveCheckoutWriterPlan(workspace, { kind: "portal_file_write", folder: "home" });
        assert.equal(pHome.ok, true);
        assert.deepEqual(pHome.checkoutRefs, []);

        const pShared = resolveCheckoutWriterPlan(workspace, { kind: "portal_file_write", folder: "shared" });
        assert.equal(pShared.ok, false);
        assert.equal(pShared.code, "WORKSPACE_FORBIDDEN");
    });

    it("attachedWorkspaceFolders emits Shared managedSandboxPinned working folder and extras for worker release", async () => {
        const { attachedWorkspaceFolders } = await import("../../dist/session-manager.js");
        const held = attachedWorkspaceFolders({
            workspace: undefined,
            workspaceAttach: {
                root: "git",
                path: "/ws/git/sandboxes/box-1/app",
                rootSessionId: "sess-1",
                revision: 1,
                turnIndex: 0,
                managedSandboxPinned: true,
                workingFolderName: "work",
                workingFolder: "sandboxes/box-1/app",
                extras: [
                    { name: "home", root: "home", folder: "users/alice", path: "/ws/home/users/alice" },
                    { name: "shared", root: "shared", path: "/ws/shared", readOnly: true },
                ],
            },
        });
        assert.equal(held.length, 3);
        assert.equal(held[0].root, "git");
        assert.equal(held[0].folder, "sandboxes/box-1/app");
        assert.equal(held[1].attachment, "home");
        assert.equal(held[2].attachment, "shared");
    });
});
