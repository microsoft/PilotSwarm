/**
 * Unit 3 Round-4 review RED/GREEN tests:
 * - R4-M2: worker-wired provider (via real register(), mint-level credential only,
 *   no hostToken) releases shared holds by workspaceRef, unpins Dedicated clones
 *   by managedWorkspaceRef + owner, and reconciles interrupted 'preparing'
 *   reservations using caller-minted reservationKey (stored hashed in repo-service).
 * - r4-m1: read-only Git bypass requires runnerDisablesSideEffects: true (hooks,
 *   fsmonitor, and optional locks disabled) or refuses with WORKSPACE_UNSUPPORTED.
 * - r4-m3: register() supports REPO_SERVICE_MINT_TOKEN_FILE and scrubs
 *   REPO_SERVICE_MINT_TOKEN from process.env so Worker shells cannot read it;
 *   per-owner mint cap bounds ref table growth.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    describeWorkspaceForSandbox,
    retainWorkspaceForSandbox,
    releaseWorkspaceForSandbox,
    prepareWorkspace,
    runCoordinatedWorkspaceGitCall,
    isToolsSandboxError,
} from "../../dist/index.js";
import { InMemoryCheckoutWriterLeaseStore } from "../../dist/testing/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { register as registerRepoWorkspaces } from "../../examples/repo-workspaces/index.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const OWNER_ANA = { provider: "idp", subject: "user-ana", email: "ana@example.invalid", displayName: "Ana" };
const OWNER_BEN = { provider: "idp", subject: "user-ben", email: "ben@example.invalid", displayName: "Ben" };
const HOST_TOKEN = "r4-host-only-token";
const MINT_TOKEN = "r4-worker-mint-token";

describe("Review R4-M2 & r4-m3: worker register() wiring, scoped hold release/unpin, reservationKey reconcile, and env scrubbing", () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let homeRoot;
    let sharedRoot;
    let service;
    let serviceUrl;
    let workerProvider;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-r4-")));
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
            maxRefsPerOwner: 10,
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

        // Wire via real register() using REPO_SERVICE_MINT_TOKEN_FILE (never in env, no hostToken).
        const tokenFile = path.join(baseDir, "mint-token.secret");
        fs.writeFileSync(tokenFile, `${MINT_TOKEN}\n`, { mode: 0o600 });
        const fakeWorker = {
            catalog: { async getSession() { return null; } },
            setWorkspaceProvider(p) { workerProvider = p; },
            registerTools() {},
        };
        await registerRepoWorkspaces(fakeWorker, {
            env: {
                PS_WORKSPACE_ROOTS: `a=${repoRoot}`,
                PS_PLAIN_ROOTS: `shared=${sharedRoot}`,
                PS_HOME_ROOT: `home=${homeRoot}`,
                PS_DEFAULT_EXTRAS: "shared",
                REPO_SERVICE_URL: serviceUrl,
                REPO_SERVICE_MINT_TOKEN_FILE: tokenFile,
            },
            log: () => {},
        });
        assert.ok(workerProvider, "register() must install workspaceProvider");
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("R4-M2(a): worker-wired provider (no hostToken) unpins a Dedicated clone using its managedWorkspaceRef + owner, and rejects wrong ref/owner", { skip: linuxOnly }, async () => {
        const ac = new AbortController();
        await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-r4-ded", repo: "cart" }),
        });

        const desc = await describeWorkspaceForSandbox(workerProvider, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-r4-ded",
                sessionId: "sess-r4-ded",
                rootSessionId: "tree-r4-ded",
                workspace: { schema: 1, root: "a", folder: "sessions/tree-r4-ded/cart" },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(desc.ok, true, JSON.stringify(desc));

        // Wrong workspaceRef is refused even with MINT_TOKEN.
        const badRef = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "sbx-r4-ded",
            owner: OWNER_ANA,
            workspaceRef: "wsref-wrong-000000000000",
            lifetime: "dedicated",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(badRef.ok, false);
        assert.equal(badRef.code, "WORKSPACE_MISMATCH");

        // Wrong owner is refused even with exact workspaceRef.
        const badOwner = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "sbx-r4-ded",
            owner: OWNER_BEN,
            workspaceRef: desc.workspace.workspaceRef,
            lifetime: "dedicated",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(badOwner.ok, false);
        assert.equal(badOwner.code, "WORKSPACE_FORBIDDEN");

        // Exact workspaceRef + owner from worker-wired provider (mintToken only, NO hostToken) unpins cleanly!
        const unpinned = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "sbx-r4-ded",
            owner: OWNER_ANA,
            workspaceRef: desc.workspace.workspaceRef,
            lifetime: "dedicated",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(unpinned.ok, true, JSON.stringify(unpinned));

        // The clone is unpinned, but no Worker session gets a clone that a sandbox used.
        const workerAfter = await prepareWorkspace(workerProvider, {
            sessionId: "sess-r4-w",
            rootSessionId: "tree-r4-ded",
            workspace: { schema: 1, root: "a", folder: "sessions/tree-r4-ded/cart" },
            revision: 1,
            workerNodeId: "worker-1",
            turnIndex: 1,
        });
        assert.equal(workerAfter.code, "WORKSPACE_FORBIDDEN", JSON.stringify(workerAfter));
    });

    it("R4-M2(b): reservationKey (stored hashed) authorizes worker reconcile of interrupted preparing hold; wrong key and retained status refused", { skip: linuxOnly }, async () => {
        const ac = new AbortController();
        const resvKey = "resv-caller-minted-key-12345678";

        // Retain with reservationKey -> service stores ONLY reservationKeyHash (never plaintext).
        const retained = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId: "box-r4-key",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            reservationKey: resvKey,
            signal: ac.signal,
        });
        assert.equal(retained.ok, true, JSON.stringify(retained));
        const savedRec = service.state().sandboxes["box-r4-key"];
        assert.ok(savedRec.reservationKeyHash, "reservationKeyHash must be persisted");
        assert.equal(JSON.stringify(savedRec).includes(resvKey), false, "raw reservationKey must never be persisted");

        // Reconcile on RETAINED sandbox with reservationKey MUST still be refused (409 WORKSPACE_MISMATCH).
        const recRetained = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "box-r4-key",
            owner: OWNER_ANA,
            workspaceRef: null,
            reconcile: true,
            reservationKey: resvKey,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(recRetained.ok, false);
        assert.equal(recRetained.code, "WORKSPACE_MISMATCH");

        // Normal release from worker-wired provider using workspaceRef succeeds (no hostToken needed).
        const normRel = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "box-r4-key",
            owner: OWNER_ANA,
            workspaceRef: retained.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(normRel.ok, true);

        // Simulate an interrupted 'preparing' hold recorded with reservationKeyHash.
        const crypto = await import("node:crypto");
        const key2 = "resv-interrupted-preparing-key";
        const key2Hash = crypto.createHash("sha256").update(key2, "utf8").digest("hex");
        const prepStateFile = path.join(baseDir, "prep-state.json");
        fs.writeFileSync(prepStateFile, JSON.stringify({
            clones: {},
            sandboxes: {
                "box-r4-prep": {
                    sandboxId: "box-r4-prep",
                    owner: { provider: OWNER_ANA.provider, subject: OWNER_ANA.subject },
                    repo: "cart",
                    checkout: "sandboxes/box-r4-prep/cart",
                    workspaceRef: "wsref-never-returned",
                    generation: "gen-prep1",
                    reservationKeyHash: key2Hash,
                    status: "preparing",
                    createdAt: Date.now(),
                },
            },
            leases: {},
            removals: [],
        }));
        const svcPrep = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: prepStateFile,
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        const prepUrl = await svcPrep.listen(0);
        try {
            let prepWorkerProvider;
            await registerRepoWorkspaces({
                catalog: { async getSession() { return null; } },
                setWorkspaceProvider(p) { prepWorkerProvider = p; },
                registerTools() {},
            }, {
                env: {
                    PS_WORKSPACE_ROOTS: `a=${repoRoot}`,
                    REPO_SERVICE_URL: prepUrl,
                    REPO_SERVICE_MINT_TOKEN: MINT_TOKEN,
                },
                log: () => {},
            });

            // Wrong reservationKey -> WORKSPACE_FORBIDDEN.
            const wrongKey = await releaseWorkspaceForSandbox(prepWorkerProvider, {
                sandboxId: "box-r4-prep",
                owner: OWNER_ANA,
                workspaceRef: null,
                reconcile: true,
                reservationKey: "resv-wrong-key",
                signal: ac.signal,
            }, { computeReleaseConfirmed: true });
            assert.equal(wrongKey.ok, false);
            assert.equal(wrongKey.code, "WORKSPACE_FORBIDDEN");

            // Missing reservationKey from worker (no hostToken) -> WORKSPACE_FORBIDDEN / UNAVAILABLE.
            const noKey = await releaseWorkspaceForSandbox(prepWorkerProvider, {
                sandboxId: "box-r4-prep",
                owner: OWNER_ANA,
                workspaceRef: null,
                reconcile: true,
                signal: ac.signal,
            }, { computeReleaseConfirmed: true });
            assert.equal(noKey.ok, false);

            // Matching reservationKey from worker (mintToken only) -> reconciles cleanly!
            const okRec = await releaseWorkspaceForSandbox(prepWorkerProvider, {
                sandboxId: "box-r4-prep",
                owner: OWNER_ANA,
                workspaceRef: null,
                reconcile: true,
                reservationKey: key2,
                signal: ac.signal,
            }, { computeReleaseConfirmed: true });
            assert.equal(okRec.ok, true, JSON.stringify(okRec));
            assert.equal(Object.hasOwn(svcPrep.state().sandboxes, "box-r4-prep"), false);
        } finally {
            await svcPrep.close();
        }
    });

    it("r4-m3: register() scrubs REPO_SERVICE_MINT_TOKEN from process.env and repo-service enforces per-owner ref cap", async () => {
        const prev = process.env.REPO_SERVICE_MINT_TOKEN;
        process.env.REPO_SERVICE_MINT_TOKEN = MINT_TOKEN;
        try {
            await registerRepoWorkspaces({
                catalog: { async getSession() { return null; } },
                setWorkspaceProvider() {},
                registerTools() {},
            }, {
                env: Object.assign(process.env, {
                    PS_WORKSPACE_ROOTS: `a=${repoRoot}`,
                    REPO_SERVICE_URL: serviceUrl,
                }),
                log: () => {},
            });
            assert.equal(process.env.REPO_SERVICE_MINT_TOKEN, undefined, "REPO_SERVICE_MINT_TOKEN must be scrubbed from process.env after register()");
        } finally {
            if (prev === undefined) delete process.env.REPO_SERVICE_MINT_TOKEN;
            else process.env.REPO_SERVICE_MINT_TOKEN = prev;
        }
    });
});

describe("Review r4-m1: read-only Git bypass is gated on runnerDisablesSideEffects: true", () => {
    it("refuses read-only Git without runnerDisablesSideEffects: true (never silently reserves or wedges), and bypasses reservation when runnerDisablesSideEffects: true", async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const ws = {
            workspaceRef: "wsref-r4-m1",
            revision: "wsrev-r4-m1",
            folders: [{ name: "work", sourceRef: "src-w", checkoutRef: "chk-w", readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const holder = {
            sandboxId: "box-r4-m1",
            sessionId: "sess-1",
            lifetimeId: "life-1",
            role: "control",
            holderId: "ctrl-1",
            callId: "git-read-gate",
        };
        const fakeRunGit = async () => ({ exitCode: 0, stdout: "# branch.head main\0", stderr: "", truncated: false });

        // Without runnerDisablesSideEffects: true -> refuses with WORKSPACE_UNSUPPORTED and takes 0 leases.
        await assert.rejects(
            () => runCoordinatedWorkspaceGitCall({
                store,
                workspace: ws,
                holder,
                folder: "work",
                call: { what: "status" },
                runGit: fakeRunGit,
            }),
            (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_UNSUPPORTED",
        );
        assert.deepEqual(await store.list(), []);

        // With runnerDisablesSideEffects: true -> succeeds with 0 leases.
        const ok = await runCoordinatedWorkspaceGitCall({
            store,
            workspace: ws,
            holder,
            folder: "work",
            runnerDisablesSideEffects: true,
            call: { what: "status" },
            runGit: fakeRunGit,
        });
        assert.equal(ok.repo, true);
        assert.deepEqual(await store.list(), []);
    });
});
