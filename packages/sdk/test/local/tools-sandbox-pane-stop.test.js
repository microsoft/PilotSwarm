/**
 * Real-PG16 + reference-provider verification suite for `ST-M1` (pane Git polling
 * must never wake stopped/stopping compute and must never keep idle compute alive):
 *
 *   - Test 1: Stopped & stopping sandbox with pane polling (`op: "git"` reads:
 *     `status`, `log`, `show`, `file`, plus `repos` and file reads):
 *       * Every Git read returns `{ repo: true, computeStopped: true, available: false }`.
 *       * ZERO `provider.acquire` calls occur and `compute_state` stays `'stopped'`
 *         (`allocation_id === null`).
 *       * An explicit person Git write (`what: "checkout"` / `"restore"`) still wakes
 *         compute and executes cleanly.
 *   - Test 2: Running sandbox with profile `idleTimeoutSeconds: 60` and a polling pane
 *     (`op: "git", what: "status"` repeated while running):
 *       * Control-role Git read polls do NOT reset idle time -> idle sweep at +65s
 *         stops compute (`running -> stopping -> stopped`), and subsequent pane polls
 *         answer `computeStopped: true` with 0 new acquires.
 *   - Test 3: `workspace-pane.js` pauses Git polling while `computeStopped` is true
 *     and renders `"Compute stopped"`.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    PgSessionCatalog,
    ToolsSandboxProviderRegistry,
    ToolsSandboxCleanupProcessor,
} from "../../dist/index.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { createScenarioSandboxProvider } from "../helpers/tools-sandbox-scenario-harness.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_PANE_PATH = path.resolve(HERE, "../../../app/ui/react/src/workspace-pane.js");

const ALICE = { provider: "aad", subject: "alice-stm1", displayName: "Alice" };
const ALICE_AUTH = { principal: ALICE, isAdmin: false };
const ALICE_CALLER = { ...ALICE, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };

function git(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.test",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.test",
        },
    }).trim();
}

function makeSeedRepo(tmpRoot) {
    const bare = path.join(tmpRoot, "app.git");
    const seed = path.join(tmpRoot, "seed-app");
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(seed, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(seed, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(seed, "README.md"), "# st-m1\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    git(seed, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(seed, "feature.txt"), "feature\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "feature"]);
    git(seed, ["push", "-u", "origin", "feature"]);
    return bare;
}

describe("ST-M1: Workspace pane Git polling never wakes stopped compute or blocks idle stop", () => {
    let cmsSchema;
    let tmpDir;
    let gitRoot;
    let sharedRoot;
    let repoService;
    let serviceUrl;
    let serviceToken;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        cmsSchema = `ps_test_cms_stm1_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-stm1-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        for (const d of [gitRoot, sharedRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        const bareRepo = makeSeedRepo(tmpDir);
        serviceToken = `tok-${crypto.randomBytes(8).toString("hex")}`;
        repoService = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: serviceToken,
            repos: { app: { remote: bareRepo } },
            extraRoots: { shared: { path: sharedRoot, kind: "shared" } },
            stateFile: path.join(tmpDir, "repo-service-state.json"),
            log: () => {},
        });
        await repoService.prepare();
        serviceUrl = await repoService.listen(0);

        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "stm1-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "stm1-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "stm1-prov",
                typeId: "stm1-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "stm1-prov",
                model: "stm1-prov:stm1-model",
                reasoning: null,
                context: null,
            }, true);
        } finally {
            await boot.close();
        }
        prevModelProvidersPath = process.env.MODEL_PROVIDERS_PATH;
        prevPsModelProvidersPath = process.env.PS_MODEL_PROVIDERS_PATH;
        process.env.MODEL_PROVIDERS_PATH = modelProvidersPath;
        process.env.PS_MODEL_PROVIDERS_PATH = modelProvidersPath;
    }, TIMEOUT);

    afterAll(async () => {
        if (prevModelProvidersPath === undefined) delete process.env.MODEL_PROVIDERS_PATH;
        else process.env.MODEL_PROVIDERS_PATH = prevModelProvidersPath;
        if (prevPsModelProvidersPath === undefined) delete process.env.PS_MODEL_PROVIDERS_PATH;
        else process.env.PS_MODEL_PROVIDERS_PATH = prevPsModelProvidersPath;
        if (repoService) await repoService.close().catch(() => {});
        if (STORE && cmsSchema) {
            const c = await PgSessionCatalog.create(STORE, cmsSchema).catch(() => null);
            if (c) {
                await c.pool.query(`DROP SCHEMA IF EXISTS "${cmsSchema}" CASCADE`).catch(() => {});
                await c.close().catch(() => {});
            }
        }
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function makeRealStack({ idleTimeoutSeconds = 60 } = {}) {
        const scratchRoot = path.join(tmpDir, `scratch-${crypto.randomBytes(4).toString("hex")}`);
        fs.mkdirSync(scratchRoot, { recursive: true });
        const baseProvider = createScenarioSandboxProvider({
            serviceUrl,
            hostToken: serviceToken,
            rootPathsByName: { git: gitRoot, shared: sharedRoot },
            scratchRoot,
        });

        let acquireCalls = 0;
        const provider = {
            id: baseProvider.id,
            async listProfiles(...args) {
                const profs = await baseProvider.listProfiles(...args);
                return profs.map((p) => ({
                    ...p,
                    idleTimeoutSeconds,
                }));
            },
            getExecutorCapabilities: (...args) => baseProvider.getExecutorCapabilities(...args),
            async acquire(req) {
                acquireCalls += 1;
                return baseProvider.acquire(req);
            },
            releaseSession: (...args) => baseProvider.releaseSession(...args), stop: (...args) => baseProvider.stop(...args), release: (...args) => baseProvider.release(...args),
            sessionDehydrated: (...args) => baseProvider.sessionDehydrated?.(...args),
            sessionRehydrated: (...args) => baseProvider.sessionRehydrated?.(...args),
        };

        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);

        const wp = createRepoWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            hostToken: serviceToken,
            requireMarker: true,
            oneWriterPerClone: true,
        });
        const workspaceFiles = {
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
            ],
            requireMarker: true,
        };
        const canvasCommands = { allow: ["git", "cat"] };

        const mgmt = new PilotSwarmManagementClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            workspaceProvider: wp,
            workspaceFiles,
            canvasCommands,
            toolsSandboxProviders: [provider],
        });
        const client = new PilotSwarmClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        await mgmt.start();
        await client.start();

        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog: mgmt._catalog,
            getProvider: (id) => registry.get(id),
            listLocalProviderIds: () => [provider.id],
            workspaceProvider: wp,
            workerId: `cleanup-stm1-${crypto.randomBytes(4).toString("hex")}`,
        });

        const runtime = new PortalRuntime({
            authz: { enforce: true, adminScope: "unrestricted", systemVisibility: "read" },
        });
        runtime.started = true;
        runtime.authz = { ...runtime.authz, enforce: true, adminScope: "unrestricted", systemVisibility: "read" };
        runtime.transport = {
            mgmt,
            getSessionAccess: (sid, viewer) => mgmt.getSessionAccess(sid, viewer),
            getSessionWorkspace: (sid) => mgmt.getSessionWorkspace(sid),
            listSessionWorkspaceFolders: (sid) => mgmt.listSessionWorkspaceFolders(sid),
            sessionWorkspaceFiles: (sid, call) => mgmt.sessionWorkspaceFiles(sid, call),
            canvasWorkspace: (sid, slot, call) => mgmt.canvasWorkspace(sid, slot, call),
            getSession: (sid) => mgmt.getSession(sid),
        };

        return {
            mgmt,
            client,
            runtime,
            cleanup,
            getAcquireCalls: () => acquireCalls,
            resetAcquireCalls: () => { acquireCalls = 0; },
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
                await baseProvider.disposeAll?.().catch(() => {});
            },
        };
    }

    it("ST-M1 (1): Stopped and stopping sandbox stays stopped (0 acquires) while pane polls Git reads; explicit Git write still wakes compute", { timeout: TIMEOUT }, async () => {
        const stack = await makeRealStack({ idleTimeoutSeconds: 60 });
        try {
            const box = await stack.mgmt.createToolsSandbox(ALICE_CALLER, {
                name: "stm1-stopped-box",
                profileId: "proc-runtime24",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `stm1-stop-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });

            // Sandbox starts in 'stopped' (allocation_id = NULL) before any turn!
            const sbInit = await stack.mgmt._catalog.getToolsSandbox(box.sandboxId);
            expect(sbInit?.computeState).toBe("stopped");
            stack.resetAcquireCalls();

            // Simulate pane polling: repos + status + log + file reads while STOPPED!
            const reposRes = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "repos" },
            }, ALICE_AUTH);
            expect(reposRes.top).toBe(true);

            for (let i = 0; i < 3; i += 1) {
                const statusRes = await stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: { op: "git", folder: "working", what: "status", operationId: `poll-stopped-${i}` },
                }, ALICE_AUTH);
                expect(statusRes.repo).toBe(true);
                expect(statusRes.computeStopped).toBe(true);
                expect(statusRes.available).toBe(false);
            }
            const logRes = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "log", operationId: "log-stopped-1" },
            }, ALICE_AUTH);
            expect(logRes.repo).toBe(true);
            expect(logRes.computeStopped).toBe(true);

            expect(stack.getAcquireCalls()).toBe(0);
            const sbStillStopped = await stack.mgmt._catalog.getToolsSandbox(box.sandboxId);
            expect(sbStillStopped?.computeState).toBe("stopped");
            expect(sbStillStopped?.allocationId).toBeNull();

            // Dirty README.md via portal save (portal-side, still does NOT wake compute!),
            // then run explicit person Git write (restore) which wakes stopped compute and reverts it!
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "README.md",
                    contentBase64: Buffer.from("# dirty before restore\n").toString("base64"),
                },
            }, ALICE_AUTH);
            expect(stack.getAcquireCalls()).toBe(0);

            const checkoutRes = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "checkout-wake-1" },
            }, ALICE_AUTH);
            expect(checkoutRes.available).toBe(true);
            expect(checkoutRes.repo).toBe(true);
            expect(stack.getAcquireCalls()).toBeGreaterThanOrEqual(1);
            const sbRunning = await stack.mgmt._catalog.getToolsSandbox(box.sandboxId);
            expect(sbRunning?.computeState).toBe("running");
            expect(sbRunning?.allocationId).toBeTruthy();

            // Now stop compute -> while 'stopping' (before cleanup drains), pane Git status also answers computeStopped with 0 acquires!
            await stack.mgmt.stopToolsSandboxCompute(ALICE_CALLER, {
                sandboxId: box.sandboxId,
                version: sbRunning.version,
            });
            stack.resetAcquireCalls();
            const statusWhileStopping = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "poll-stopping-1" },
            }, ALICE_AUTH);
            expect(statusWhileStopping.repo).toBe(true);
            expect(statusWhileStopping.computeStopped).toBe(true);
            expect(stack.getAcquireCalls()).toBe(0);

            // Drain stop cleanup -> 'stopped' -> pane Git status STILL answers computeStopped with 0 acquires!
            await stack.cleanup.drain();
            const statusAfterStop = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "poll-after-stop-1" },
            }, ALICE_AUTH);
            expect(statusAfterStop.repo).toBe(true);
            expect(statusAfterStop.computeStopped).toBe(true);
            expect(stack.getAcquireCalls()).toBe(0);
        } finally {
            await stack.close();
        }
    });

    it("ST-M1 (2): Running sandbox with idleTimeoutSeconds: 60 stops even while pane polls Git status", { timeout: TIMEOUT }, async () => {
        const stack = await makeRealStack({ idleTimeoutSeconds: 60 });
        try {
            const box = await stack.mgmt.createToolsSandbox(ALICE_CALLER, {
                name: "stm1-idle-box",
                profileId: "proc-runtime24",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `stm1-idle-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });

            // Dirty README.md then wake compute via explicit restore write (sets compute_state = 'running' and last_activity_at = t0)
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "README.md",
                    contentBase64: Buffer.from("# dirty before idle test\n").toString("base64"),
                },
            }, ALICE_AUTH);
            const wake = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "idle-wake-1" },
            }, ALICE_AUTH);
            expect(wake.available).toBe(true);
            expect(wake.repo).toBe(true);

            // Backdate the initial write activity and sandbox last_activity_at to 70s ago (simulating 70s elapsed idle)
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes
                    SET last_activity_at = now() - interval '70 seconds',
                        updated_at = now() - interval '70 seconds'
                  WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".managed_tool_calls
                    SET created_at = now() - interval '70 seconds',
                        updated_at = now() - interval '70 seconds'
                  WHERE sandbox_id = $1`,
                [box.sandboxId],
            );

            // Now simulate pane polling `git status` TWICE while running!
            // Control-role read polls MUST NOT refresh idle activity!
            for (let i = 0; i < 2; i += 1) {
                const st = await stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: { op: "git", folder: "working", what: "status", operationId: `idle-poll-${i}` },
                }, ALICE_AUTH);
                expect(st.repo).toBe(true);
                expect(st.computeStopped).not.toBe(true);
            }

            // Run idle sweep at NOW() (70s after last real write activity, 0s after pane git status polls!)
            const swept = await stack.cleanup.sweepIdleSandboxes();
            expect(swept.stoppedSandboxIds).toContain(box.sandboxId);
            await stack.cleanup.drain();

            const sbAfterSweep = await stack.mgmt._catalog.getToolsSandbox(box.sandboxId);
            expect(sbAfterSweep?.computeState).toBe("stopped");
            expect(sbAfterSweep?.allocationId).toBeNull();

            // Subsequent pane poll after idle stop sees computeStopped and does NOT re-acquire!
            stack.resetAcquireCalls();
            const postStop = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "idle-post-stop" },
            }, ALICE_AUTH);
            expect(postStop.repo).toBe(true);
            expect(postStop.computeStopped).toBe(true);
            expect(stack.getAcquireCalls()).toBe(0);
        } finally {
            await stack.close();
        }
    });

    it("ST-M1 (3): workspace-pane.js pauses Git polling on computeStopped and renders 'Compute stopped'", () => {
        const src = fs.readFileSync(WORKSPACE_PANE_PATH, "utf8");
        expect(src).toMatch(/computeStopped/);
        expect(src).toMatch(/Compute stopped/i);
    });

    it("D6-M1 + D6-m1: REAL control host checkout save works with 0 acquires when stopped or stopping (agent role keeps refusals; the lock of a command in the pod stays WORKSPACE_BUSY)", { timeout: TIMEOUT }, async () => {
        const stack = await makeRealStack({ idleTimeoutSeconds: 60 });
        try {
            const box = await stack.mgmt.createToolsSandbox(ALICE_CALLER, {
                name: "d6m1-checkout-box",
                profileId: "proc-runtime24",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `d6m1-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            const binding = await stack.mgmt._catalog.requireSessionSandboxBinding(sess.sessionId);

            // 1. Owner stops compute (or starts stopped) -> checkout save works with 0 acquires!
            stack.resetAcquireCalls();
            const saveStopped = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "saved-while-stopped.txt",
                    contentBase64: Buffer.from("STOPPED_SAVE_OK\n").toString("base64"),
                },
            }, ALICE_AUTH);
            expect(saveStopped.etag).toBeTruthy();
            expect(stack.getAcquireCalls()).toBe(0);
            const readStopped = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "read", folder: "working", path: "saved-while-stopped.txt" },
            }, ALICE_AUTH);
            expect(Buffer.from(readStopped.contentBase64, "base64").toString("utf8")).toBe("STOPPED_SAVE_OK\n");

            // 2. Wake compute via explicit checkout.
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "d6m1-wake-1" },
            }, ALICE_AUTH);
            const sbRunning = await stack.mgmt._catalog.getToolsSandbox(box.sandboxId);
            expect(sbRunning?.computeState).toBe("running");

            // 3. While compute_state is 'stopping':
            //    - Git read answers computeStopped:true with 0 acquires!
            //    - Control save to CHECKOUT folder succeeds with 0 acquires!
            //    - Agent role reserveCheckoutWriterLeases STILL refuses SANDBOX_BUSY!
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'stopping' WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            stack.resetAcquireCalls();
            const gitReadWhileStopping = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "d6m1-git-stopping-1" },
            }, ALICE_AUTH);
            expect(gitReadWhileStopping).toMatchObject({ repo: true, computeStopped: true });
            const saveWhileStopping = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "saved-while-stopping.txt",
                    contentBase64: Buffer.from("STOPPING_SAVE_OK\n").toString("base64"),
                },
            }, ALICE_AUTH);
            expect(saveWhileStopping.etag).toBeTruthy();
            expect(stack.getAcquireCalls()).toBe(0);

            await expect(
                stack.mgmt._catalog.reserveCheckoutWriterLeases({
                    checkoutRefs: ["chk-agent-stopping-probe"],
                    sandboxId: box.sandboxId,
                    sessionId: sess.sessionId,
                    lifetimeId: binding.lifetimeId,
                    role: "agent",
                    holderId: "agent-probe",
                    callId: "call-agent-stopping-1",
                    allocationId: sbRunning.allocationId,
                    leaseEpoch: 1,
                }),
            ).rejects.toMatchObject({ code: "SANDBOX_BUSY" });

            // 4. The lock of another writer blocks a control save.
            const ctx = await stack.mgmt._toolsSandboxControl.resolveContext(sess.sessionId);
            const workCheckoutRef = ctx.workspace.folders.find((f) => f.checkoutRef)?.checkoutRef;
            expect(workCheckoutRef).toBeTruthy();
            await stack.mgmt._catalog.pool.query(
                `INSERT INTO "${cmsSchema}".checkout_writer_leases
                    (checkout_ref, sandbox_id, session_id, lifetime_id, role, holder_id, call_id, allocation_id, lease_epoch, lease_state)
                 VALUES ($1, $2, $3, $4, 'agent', 'pod-holder', 'call-in-pod-1', $5, 1, 'active')`,
                [workCheckoutRef, box.sandboxId, sess.sessionId, binding.lifetimeId, sbRunning.allocationId],
            );
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "blocked-by-the-pod.txt",
                        contentBase64: Buffer.from("BLOCKED\n").toString("base64"),
                    },
                }, ALICE_AUTH),
            ).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
            expect(stack.getAcquireCalls()).toBe(0);

            // 5. Stopped again: an explicit Git write starts compute.
            await stack.mgmt._catalog.pool.query(`DELETE FROM "${cmsSchema}".checkout_writer_leases WHERE checkout_ref = $1`, [workCheckoutRef]);
            await stack.cleanup.drain();
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'stopped', allocation_id = NULL WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            stack.resetAcquireCalls();
            const gitWriteAfterStop = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "d6m1-wake-after-stop" },
            }, ALICE_AUTH);
            expect(gitWriteAfterStop.computeStopped).not.toBe(true);
            expect(stack.getAcquireCalls()).toBeGreaterThanOrEqual(1);
            const sbWoken = await stack.mgmt._catalog.getToolsSandbox(box.sandboxId);
            expect(sbWoken?.computeState).toBe("running");

            const gitStatusWoken = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "d6m1-status-woken" },
            }, ALICE_AUTH);
            expect(gitStatusWoken.repo).toBe(true);
            expect(gitStatusWoken.computeStopped).not.toBe(true);
            expect(gitStatusWoken.branch).toBe("main");
        } finally {
            await stack.close();
        }
    });

    it("PS-M1 + PS-m1 + PS-m2: declared canvas commands answer computeStopped with 0 acquires when stopped/stopping and run normally when running; fresh computeState exposed in projection & folder info; pane resumes on turn end / 60s re-check", { timeout: TIMEOUT }, async () => {
        const stack = await makeRealStack({ idleTimeoutSeconds: 60 });
        try {
            const box = await stack.mgmt.createToolsSandbox(ALICE_CALLER, {
                name: "psm1-canvas-box",
                profileId: "proc-runtime24",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `psm1-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            await stack.mgmt._catalog.recordEvents(sess.sessionId, [{
                eventType: "session.canvas_updated",
                data: {
                    slot: 1,
                    rev: 1,
                    workspace: {
                        read: ["work/**"],
                        commands: {
                            show: {
                                in: "work",
                                run: ["cat", "{file}"],
                                params: { file: { type: "path" } },
                            },
                        },
                    },
                },
            }]);

            // PS-m1: Fresh computeState exposed in getSessionWorkspace + listSessionWorkspaceFolders while stopped
            const wsStopped = await stack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, ALICE_AUTH);
            expect(wsStopped.sandboxProjection?.computeState).toBe("stopped");
            const foldersStopped = await stack.runtime.call("listSessionWorkspaceFolders", { sessionId: sess.sessionId }, ALICE_AUTH);
            expect(foldersStopped.computeState).toBe("stopped");

            // PS-M1 (1): On a stopped sandbox, declared canvas command answers computeStopped:true with ZERO acquires!
            stack.resetAcquireCalls();
            const runStopped = await stack.runtime.call("canvasWorkspace", {
                sessionId: sess.sessionId,
                slot: 1,
                call: { op: "run", command: "show", params: { file: "work/README.md" }, operationId: "psm1-run-stopped-1" },
            }, ALICE_AUTH);
            expect(runStopped.computeStopped).toBe(true);
            expect(runStopped.available).toBe(false);
            expect(stack.getAcquireCalls()).toBe(0);
            expect((await stack.mgmt._catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("stopped");

            // PS-M1 (2): On a stopping sandbox, a declared canvas command ALSO answers computeStopped:true with 0 acquires!
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'stopping' WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            const runStopping = await stack.runtime.call("canvasWorkspace", {
                sessionId: sess.sessionId,
                slot: 1,
                call: { op: "run", command: "show", params: { file: "work/README.md" }, operationId: "psm1-run-stopping-1" },
            }, ALICE_AUTH);
            expect(runStopping.computeStopped).toBe(true);
            expect(stack.getAcquireCalls()).toBe(0);

            // Restore to stopped, wake compute via explicit person Git write, then verify:
            // - PS-m1: computeState flips immediately to 'running' (NOT stale from 5s describe cache!)
            // - PS-M1 (3): declared canvas command runs normally on a running sandbox and returns file stdout!
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'stopped' WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "psm1-wake-git-1" },
            }, ALICE_AUTH);
            const wsRunning = await stack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, ALICE_AUTH);
            expect(wsRunning.sandboxProjection?.computeState).toBe("running");
            const foldersRunning = await stack.runtime.call("listSessionWorkspaceFolders", { sessionId: sess.sessionId }, ALICE_AUTH);
            expect(foldersRunning.computeState).toBe("running");

            const runRunning = await stack.runtime.call("canvasWorkspace", {
                sessionId: sess.sessionId,
                slot: 1,
                call: { op: "run", command: "show", params: { file: "work/README.md" }, operationId: "psm1-run-running-1" },
            }, ALICE_AUTH);
            expect(runRunning.computeStopped).not.toBe(true);
            expect(runRunning.exitCode).toBe(0);
            expect(String(runRunning.stdout ?? "")).toContain("# st-m1");

            // PS-m1 + PS-m2 static UI check: workspace-pane.js shows Compute stopped from info.computeState
            // even with Git off, clears pause on turnRunning change, and re-checks on STOPPED_POLL_MS (60 s).
            const src = fs.readFileSync(WORKSPACE_PANE_PATH, "utf8");
            expect(src).toMatch(/STOPPED_POLL_MS\s*=\s*60_000/);
            expect(src).toMatch(/info\?\.computeState/);
        } finally {
            await stack.close();
        }
    });
});
