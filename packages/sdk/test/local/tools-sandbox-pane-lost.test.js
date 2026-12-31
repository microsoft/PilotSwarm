/**
 * What the portal shows of a lost sandbox: PostgreSQL 16 and a provider with real processes. The pod is lost while a command runs.
 * The sandbox only stops: files can be read all the time and saved when the pod is proven gone, Git reads and canvas commands say
 * that it stops or is stopped, and the next command starts it again. Nobody confirms anything. No call starts a pod before that.
 *
 * Also: if the folders themselves cannot be checked, the answers are those of an unavailable workspace.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    PgSessionCatalog,
    ToolsSandboxProviderRegistry,
    ToolsSandboxDispatcher,
    ToolsSandboxCleanupProcessor,
    createCmsToolsSandboxAuthorityStore,
    createCmsManagedToolCallJournalStore,
    createCmsCheckoutWriterLeaseStore,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { createScenarioSandboxProvider } from "../helpers/tools-sandbox-scenario-harness.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;

const ALICE = { provider: "aad", subject: "alice-lost2", displayName: "Alice" };
const ALICE_AUTH = { principal: ALICE, isAdmin: false };
const ALICE_CALLER = { ...ALICE, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };

const VERIFY_WRITE_MSG = "Workspace provider is unavailable; writes are disabled until sandbox workspace verification succeeds.";
const VERIFY_GIT_WRITE_MSG = "Workspace provider is unavailable; Git mutations are disabled.";
const VERIFY_CANVAS_MSG = "Workspace provider is unavailable; canvas writes and commands are disabled.";

const AGENT_TOOLS = [{ name: "echo", parameters: { type: "object" } }];
const AGENT_CATALOG_DIGEST = computeToolsSandboxCatalogDigest(AGENT_TOOLS);

function makeAgentCatalog(profileId = "proc-runtime24", rev = "r1") {
    return {
        ref: buildToolsSandboxCatalogRef(profileId, rev, "agent"),
        digest: AGENT_CATALOG_DIGEST,
        tools: AGENT_TOOLS,
    };
}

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
    fs.writeFileSync(path.join(seed, "README.md"), "# lost2\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    return bare;
}

describe("A sandbox whose pod is lost: it stops, everything can be read, and it starts again with the next command (Dedicated and Shared)", () => {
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
        cmsSchema = `ps_test_cms_lost2_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-lost2-"));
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
                id: "lost2-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "lost2-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "lost2-prov",
                typeId: "lost2-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "lost2-prov",
                model: "lost2-prov:lost2-model",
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

    async function makeRealStack({ describeOverride = null } = {}) {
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
            listProfiles: (...args) => baseProvider.listProfiles(...args),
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

        const baseWp = createRepoWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            hostToken: serviceToken,
            requireMarker: true,
            oneWriterPerClone: true,
        });
        const wp = describeOverride
            ? {
                ...baseWp,
                describeForSandbox: (req) => describeOverride(req, (r) => baseWp.describeForSandbox(r)),
            }
            : baseWp;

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

        const dispatcher = new ToolsSandboxDispatcher({
            providers: registry.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(mgmt._catalog),
            journal: createCmsManagedToolCallJournalStore(mgmt._catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(mgmt._catalog),
            ownerId: `worker-lost2-${crypto.randomBytes(4).toString("hex")}`,
        });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog: mgmt._catalog,
            getProvider: (id) => registry.get(id),
            listLocalProviderIds: () => [provider.id],
            workspaceProvider: wp,
            workerId: `cleanup-lost2-${crypto.randomBytes(4).toString("hex")}`,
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

        async function attachCanvas(sessionId) {
            await mgmt._catalog.recordEvents(sessionId, [{
                eventType: "session.canvas_updated",
                data: {
                    slot: 1,
                    rev: 1,
                    workspace: {
                        read: ["work/**"],
                        write: ["work/**"],
                        commands: {
                            gstat: {
                                in: "work",
                                run: ["cat", "{file}"],
                                params: { file: { type: "path" } },
                            },
                        },
                    },
                },
            }]);
        }

        async function startBackgroundWriteAndLose(sessionId, sandboxId, callId) {
            const ws = (await mgmt._toolsSandboxControl.resolveContext(sessionId)).workspace;
            const started = await dispatcher.invoke({
                sessionId,
                role: "agent",
                callId,
                turnId: "0.1",
                sourceCallId: callId,
                name: "bash",
                arguments: { command: "sleep 30", mode: "async", shellId: `bg-${callId}` },
                executionClass: "write",
                catalog: makeAgentCatalog(),
                workspace: ws,
                effectiveGrantsHash: "grants-lost2",
            });
            expect(started.exitCode).toBe(0);
            const sbRunning = await mgmt._catalog.getToolsSandbox(sandboxId);
            expect(sbRunning?.computeState).toBe("running");
            const allocId = sbRunning.allocationId;
            expect(allocId).toBeTruthy();

            await mgmt._catalog.reportToolsSandboxAllocationLost({ sandboxId, allocationId: allocId, errorCode: "ALLOCATION_LOST" });
        }

        async function assertLostSandboxOnlyStops(sessionId, sandboxId, prefix) {
            const pane = (call) => runtime.call("sessionWorkspaceFiles", { sessionId, call: { folder: "working", ...call } }, ALICE_AUTH);
            const canvas = (call) => runtime.call("canvasWorkspace", { sessionId, slot: 1, call }, ALICE_AUTH);
            const save = (file, text = "saved\n") => pane({ op: "write", path: file, contentBase64: Buffer.from(text).toString("base64") });
            const status = (id) => pane({ op: "git", what: "status", operationId: `${prefix}-status-${id}` });
            const command = (id) => canvas({ op: "run", command: "gstat", params: { file: "work/README.md" }, operationId: `${prefix}-run-${id}` });
            const textOf = ({ contentBase64 }) => Buffer.from(contentBase64, "base64").toString("utf8");
            acquireCalls = 0;
            for (const state of ["stopping", "stopped"]) {
                if (state === "stopped") await cleanup.drain();
                expect((await runtime.call("getSession", { sessionId }, ALICE_AUTH)).toolsSandbox.computeState).toBe(state);
                expect((await runtime.call("getToolsSandbox", { sandboxId }, ALICE_AUTH)).state).toBe(state);
                expect((await runtime.call("getSessionWorkspace", { sessionId }, ALICE_AUTH)).sandboxProjection).toMatchObject({ status: "ready", computeState: state });
                const stopped = { computeStopped: true, available: false, reason: expect.stringContaining(`Compute is ${state}`) };
                expect(await status(state)).toMatchObject({ repo: true, ...stopped });
                expect(await command(state)).toMatchObject(stopped);
                expect((await pane({ op: "list", path: "" })).entries.map(({ name }) => name)).toContain("README.md");
                expect(textOf(await pane({ op: "read", path: "README.md" }))).toContain("# lost2");
                expect(textOf(await canvas({ op: "read", path: "work/README.md" }))).toContain("# lost2");
                if (state === "stopping") {
                    // The command that ran can still write until the pod is proven gone.
                    await expect(save("notes.txt")).rejects.toMatchObject({ code: "WORKSPACE_BUSY", retryable: true });
                    await expect(pane({ op: "git", what: "checkout", branch: "main", operationId: `${prefix}-co-${state}` })).rejects.toMatchObject({ code: "SANDBOX_BUSY", retryable: true });
                } else {
                    await save("notes.txt");
                    expect(textOf(await pane({ op: "read", path: "notes.txt" }))).toBe("saved\n");
                    await canvas({ op: "write", path: "work/canvas.txt", contentBase64: Buffer.from("saved\n").toString("base64") });
                }
            }
            expect(acquireCalls).toBe(0);

            await pane({ op: "git", what: "checkout", branch: "main", operationId: `${prefix}-wake` });
            expect(acquireCalls).toBeGreaterThanOrEqual(1);
            expect((await runtime.call("getSession", { sessionId }, ALICE_AUTH)).toolsSandbox.computeState).toBe("running");
            expect(await status("running")).toMatchObject({ repo: true, branch: "main" });
            expect(await command("running")).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("# lost2") });
        }

        async function assertOverSandboxKeepsFiles(sessionId, sandboxId) {
            await mgmt._catalog.requestToolsSandboxComputeStop({ sandboxId, ownerId: (await mgmt._catalog.getToolsSandbox(sandboxId)).ownerId, isAdmin: true, expectedVersion: (await mgmt._catalog.getToolsSandbox(sandboxId)).version });
            await cleanup.drain();
            await mgmt._catalog.updateSession(sessionId, { state: "completed", orchestrationId: `session-${sessionId}` });
            expect(await mgmt._catalog.endToolsSandbox(sandboxId, `session-${sessionId}`)).toBe("over");
            const pane = (call) => runtime.call("sessionWorkspaceFiles", { sessionId, call: { folder: "working", ...call } }, ALICE_AUTH);
            const message = "The session is over, so its sandbox does not start again. Its files are still in the Workspace pane.";
            const over = { computeStopped: true, available: false, reason: message };
            acquireCalls = 0;
            expect(await pane({ op: "git", what: "status", operationId: "over-status" })).toMatchObject({ repo: true, ...over });
            expect(await runtime.call("canvasWorkspace", { sessionId, slot: 1, call: { op: "run", command: "gstat", params: { file: "work/README.md" }, operationId: "over-run" } }, ALICE_AUTH)).toMatchObject(over);
            await expect(mgmt.restartToolsSandbox(ALICE_CALLER, { sessionId })).rejects.toMatchObject({ code: "SANDBOX_DETACHED", retryable: false, message });
            await pane({ op: "write", path: "late.txt", contentBase64: Buffer.from("late").toString("base64") });
            expect(Buffer.from((await pane({ op: "read", path: "late.txt" })).contentBase64, "base64").toString()).toBe("late");
            expect(acquireCalls).toBe(0);
        }

        return {
            mgmt,
            client,
            runtime,
            cleanup,
            attachCanvas,
            assertOverSandboxKeepsFiles,
            startBackgroundWriteAndLose,
            assertLostSandboxOnlyStops,
            getAcquireCalls: () => acquireCalls,
            resetAcquireCalls: () => { acquireCalls = 0; },
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
                await baseProvider.disposeAll?.().catch(() => {});
            },
        };
    }

    it("Shared: a lost sandbox only stops, and the next command starts it again", { timeout: TIMEOUT }, async () => {
        const stack = await makeRealStack();
        try {
            const box = await stack.mgmt.createToolsSandbox(ALICE_CALLER, {
                name: "lost2-shared-box",
                profileId: "proc-runtime24",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `lost2-sh-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            await stack.attachCanvas(sess.sessionId);
            await stack.startBackgroundWriteAndLose(sess.sessionId, box.sandboxId, "lost2-sh-write-1");
            await stack.assertLostSandboxOnlyStops(sess.sessionId, box.sandboxId, "sh");
        } finally {
            await stack.close();
        }
    });

    it("Dedicated: a lost sandbox only stops, and the next command starts it again", { timeout: TIMEOUT }, async () => {
        let foldersAway = false;
        const stack = await makeRealStack({ describeOverride: async (req, next) => foldersAway ? { ok: false, code: "PROVIDER_UNAVAILABLE", retryable: true, message: "" } : next(req) });
        try {
            const dedId = `lost2-ded-${crypto.randomBytes(4).toString("hex")}`;
            const cloneRes = await fetch(`${serviceUrl}/v1/clones`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
                body: JSON.stringify({ repo: "app", rootSessionId: dedId }),
            });
            expect(cloneRes.ok).toBe(true);
            const cloneData = await cloneRes.json();
            const dedFolder = cloneData.workspace?.folder ?? cloneData.checkout ?? cloneData.folder;

            const sess = await stack.client.createSession({
                sessionId: dedId,
                owner: ALICE,
                workspace: { schema: 1, root: "git", folder: dedFolder },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const bind = await stack.mgmt._catalog.requireSessionSandboxBinding(sess.sessionId);
            await stack.mgmt._catalog.recordEvents(sess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: { schema: 1, root: "git", folder: dedFolder },
                    path: path.join(gitRoot, dedFolder),
                },
            }]);
            await stack.attachCanvas(sess.sessionId);
            await stack.startBackgroundWriteAndLose(sess.sessionId, bind.sandboxId, "lost2-ded-write-1");
            await stack.assertLostSandboxOnlyStops(sess.sessionId, bind.sandboxId, "ded");
            await stack.assertOverSandboxKeepsFiles(sess.sessionId, bind.sandboxId);
            // Also when its folders cannot be read, a restart says why it does not come.
            foldersAway = true;
            await expect(stack.mgmt.restartToolsSandbox(ALICE_CALLER, { sessionId: sess.sessionId })).rejects.toMatchObject({ code: "SANDBOX_DETACHED", message: expect.stringContaining("The session is over") });
        } finally {
            await stack.close();
        }
    });

    it("the folders cannot be checked: WORKSPACE_UNAVAILABLE & {repo:false,enabled:false}", { timeout: TIMEOUT }, async () => {
        let failDescribe = false;
        const stack = await makeRealStack({
            describeOverride: async (req, next) => {
                if (failDescribe) {
                    return { ok: false, code: "PROVIDER_UNAVAILABLE", retryable: true, message: "" };
                }
                return next(req);
            },
        });
        try {
            const box = await stack.mgmt.createToolsSandbox(ALICE_CALLER, {
                name: "lost2-verify-box",
                profileId: "proc-runtime24",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `lost2-ver-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            await stack.attachCanvas(sess.sessionId);

            // Warm last-good projection while running, then trigger real describe outage.
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'running' WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            const warm = await stack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, ALICE_AUTH);
            expect(warm.sandboxProjection?.status).toBe("ready");

            stack.mgmt._invalidateSandboxDescribeCache({ sandboxId: box.sandboxId, sessionId: sess.sessionId });
            failDescribe = true;
            stack.resetAcquireCalls();

            const gitStatusOutage = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "ver-git-status" },
            }, ALICE_AUTH);
            expect(gitStatusOutage).toEqual({ repo: false, enabled: false });

            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "ver-git-co" },
                }, ALICE_AUTH),
            ).rejects.toMatchObject({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: VERIFY_GIT_WRITE_MSG,
            });

            await expect(
                stack.runtime.call("canvasWorkspace", {
                    sessionId: sess.sessionId,
                    slot: 1,
                    call: { op: "run", command: "gstat", params: { file: "work/README.md" }, operationId: "ver-cv-run" },
                }, ALICE_AUTH),
            ).rejects.toMatchObject({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: VERIFY_CANVAS_MSG,
            });

            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "ver-blocked.txt",
                        contentBase64: Buffer.from("x").toString("base64"),
                    },
                }, ALICE_AUTH),
            ).rejects.toMatchObject({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: VERIFY_WRITE_MSG,
            });

            expect(stack.getAcquireCalls()).toBe(0);
        } finally {
            await stack.close();
        }
    });
});
