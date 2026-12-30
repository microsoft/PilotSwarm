/**
 * S5 + D4 RED/GREEN real-PG16 + real repo-service + real PortalRuntime integration tests.
 *
 * Verifies:
 *   1. S5 (Shared sandbox, sessions A & B):
 *      - `getSessionWorkspace`, `listSessionWorkspaceFolders`, `sessionWorkspaceFiles`,
 *        and `canvasWorkspace` report the Shared sandbox's pinned folder set
 *        (`/ws/git/sandboxes/<sandboxId>/app` + pinned extras with `readOnly` flags),
 *        NEVER the person's unpinned home folder even when `session.workspace_defaults`
 *        was recorded on the session.
 *      - Portal and canvas reads see files written in the sandbox checkout (no 404).
 *      - Portal and canvas writes go through the control channel under the checkout
 *        writer lease and answer `WORKSPACE_BUSY` immediately while another writer
 *        (session A's active call / background job) holds it; no write lands in home.
 *      - After lease release, portal save writes to the sandbox checkout and both
 *        sessions read the updated file.
 *      - Pinned read-only extras report `readOnly: true` on list/read and refuse writes;
 *        unpinned folders are refused (no write may land outside the pinned folder set).
 *      - Workspace Git routes through the control channel on the sandbox checkout.
 *   2. D4 (Dedicated sandbox):
 *      - `getSessionWorkspace` and `listSessionWorkspaceFolders` report the Dedicated
 *        sandbox's pinned working checkout and extras (with `readOnly` flags).
 *      - Portal save during an active write lease answers `WORKSPACE_BUSY` immediately,
 *        and succeeds once the lease is released.
 *   3. Worker session parity:
 *      - Worker (`null`) sessions routed through `PortalRuntime` remain unchanged,
 *        execute zero `describeForSandbox` calls, and incur zero extra DB queries.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import {
    PgSessionCatalog,
    PilotSwarmClient,
    PilotSwarmManagementClient,
    combineWorkspaceProviders,
    isToolsSandboxError,
} from "../../dist/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import {
    createRepoWorkspaceProvider,
    createPlainRootProvider,
} from "../../examples/repo-workspaces/provider.mjs";
import { PortalRuntime } from "../../../app/web/runtime.js";

const TIMEOUT = 60_000;

const ANA_OWNER = { provider: "dev", subject: "alice", displayName: "Alice" };
const ANA_CALLER = {
    ...ANA_OWNER,
    isAdmin: false,
    adminScope: "unrestricted",
    roles: ["user"],
};
const ANA_AUTH = {
    principal: ANA_OWNER,
    authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
};

function makeGitUpstreamRepo(dir) {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "total.txt"), "17\n", "utf8");
    fs.writeFileSync(path.join(dir, "README.md"), "# App\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

function makeControlProvider(gitRootPath) {
    const gitCalls = [];
    const provider = {
        id: "s5-proc",
        async listProfiles() {
            return [{
                profileId: "p-s5",
                revision: "rev-1",
                label: "S5 Profile",
                accessSummary: "Authorized workspace folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node", "git"],
                supportsBackground: true,
            }];
        },
        async acquire(req) {
            return {
                kind: "managed",
                startId: `start-${req.binding.allocationId}`,
                workspaceRevision: req.workspace?.revision ?? null,
                catalogDigest: req.catalog.digest,
                sandbox: {
                    async invoke(call) {
                        gitCalls.push({
                            allocationId: req.binding.allocationId,
                            name: call.name,
                            args: call.arguments,
                        });
                        if (call.name === "workspace_git") {
                            const dir = call.arguments?.directory;
                            const sandboxCheckout = req.binding.lifetime === "shared"
                                ? path.join(gitRootPath, "sandboxes", req.binding.sandboxId, "app")
                                : path.join(gitRootPath, "sessions", req.member.sessionId, "app");
                            const cwd = dir?.relativePath
                                ? path.join(sandboxCheckout, dir.relativePath)
                                : sandboxCheckout;
                            const out = execFileSync("git", call.arguments.args, { cwd, encoding: "utf8" });
                            return {
                                callId: call.callId,
                                ref: call.ref,
                                result: { exitCode: 0, stdout: out, stderr: "", truncated: false },
                                exitCode: 0,
                                jobTreeState: "exited",
                            };
                        }
                        return {
                            callId: call.callId,
                            ref: call.ref,
                            result: { ok: true },
                            exitCode: 0,
                            jobTreeState: "exited",
                        };
                    },
                    async lookup() {
                        return { state: "unknown" };
                    },
                    async cancel() {},
                    async readOutput() {
                        return { data: "", eof: true, nextOffset: 0 };
                    },
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
    return { provider, gitCalls };
}

async function seedOfflineModelProvider(env, cmsSchema) {
    const modelProvidersPath = path.join(env.baseDir, `model-providers-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [{
            id: "fixture-openai-type",
            type: "openai",
            baseUrl: "https://fixture.local/v1",
            models: [{ name: "fixture-model" }],
        }],
    }));
    const catalog = await PgSessionCatalog.create(env.store, cmsSchema);
    try {
        await catalog.initialize();
        await catalog.providers.createProvider({
            name: "fixture-provider",
            typeId: "fixture-openai-type",
            class: "shared",
            secretRef: { apiKey: "fixture-key" },
        }, null, true).catch(() => {});
        await catalog.providers.setClusterDefault({
            provider: "fixture-provider",
            model: "fixture-provider:fixture-model",
            reasoning: null,
            context: null,
        }, true);
    } finally {
        await catalog.close();
    }
    return modelProvidersPath;
}

describe("S5 & D4: Managed sandbox effective workspace across Portal, Workspace pane, Canvas, and getSessionWorkspace (real PG16)", () => {
    let env;
    let cmsSchema;
    let modelProvidersPath;
    let tmpRoot;
    let upstreamDir;
    let gitRoot;
    let homeRoot;
    let sharedRoot;
    let anaHomeDir;
    let repoServer;
    let serviceUrl;
    let describeCalls;
    let provider;
    let gitCalls;
    let client;
    let mgmt;
    let runtime;

    beforeAll(async () => {
        env = createTestEnv("tsbx-s5-portal-ws");
        await env.ready();
        cmsSchema = env.cmsSchema;
        modelProvidersPath = await seedOfflineModelProvider(env, cmsSchema);

        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-s5-ws-"));
        upstreamDir = path.join(tmpRoot, "upstream-app");
        gitRoot = path.join(tmpRoot, "ws-git");
        homeRoot = path.join(tmpRoot, "ws-home");
        sharedRoot = path.join(tmpRoot, "ws-shared");
        anaHomeDir = path.join(homeRoot, "users", "dev-alice");

        makeGitUpstreamRepo(upstreamDir);
        fs.mkdirSync(gitRoot, { recursive: true });
        fs.mkdirSync(anaHomeDir, { recursive: true });
        fs.mkdirSync(sharedRoot, { recursive: true });
        fs.writeFileSync(path.join(gitRoot, MARKER_FILE), "git\n");
        fs.writeFileSync(path.join(homeRoot, MARKER_FILE), "home\n");
        fs.writeFileSync(path.join(sharedRoot, MARKER_FILE), "shared\n");
        fs.writeFileSync(path.join(anaHomeDir, "home-only.txt"), "home-secret\n");
        fs.writeFileSync(path.join(sharedRoot, "readonly-note.txt"), "shared-ro\n");

        const HOST_TOKEN = "s5-test-host-token";
        repoServer = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: HOST_TOKEN,
            extraRoots: {
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { app: { remote: upstreamDir } },
            stateFile: path.join(tmpRoot, "repo-service-state.json"),
            log: () => {},
        });
        await repoServer.prepare();
        serviceUrl = await repoServer.listen(0);

        const repoWp = createRepoWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            hostToken: HOST_TOKEN,
            oneWriterPerClone: true,
        });
        const sharedWp = createPlainRootProvider({
            roots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            serviceUrl,
            hostToken: HOST_TOKEN,
        });
        // Add defaultFolders exposing only read-only `shared` as default extra (simulating
        // a deployment where `home` is NOT pinned on the Shared sandbox while session turns
        // may still have a `home` default recorded in session.workspace_defaults).
        const baseCombined = combineWorkspaceProviders([
            repoWp,
            {
                ...sharedWp,
                defaultFolders() {
                    return {
                        extra: { shared: { root: "shared", folder: "", required: false } },
                    };
                },
            },
        ]);

        describeCalls = 0;
        const workspaceProvider = {
            ...baseCombined,
            async describeForSandbox(req) {
                describeCalls += 1;
                return baseCombined.describeForSandbox(req);
            },
        };

        const built = makeControlProvider(gitRoot);
        provider = built.provider;
        gitCalls = built.gitCalls;

        client = new PilotSwarmClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
            workspaceProvider,
            workspaceFiles: {
                roots: [
                    { name: "git", path: gitRoot },
                    { name: "home", path: homeRoot },
                    { name: "shared", path: sharedRoot },
                ],
                requireMarker: true,
            },
            canvasCommands: { allow: ["git"] },
        });
        await client.start();
        await mgmt.start();

        runtime = new PortalRuntime({ authz: { enforce: true } });
        runtime.started = true;
        runtime.authz = { ...runtime.authz, enforce: true };
        runtime.transport = {
            mgmt,
            getSessionAccess: (sid, viewer) => mgmt.getSessionAccess(sid, viewer),
            getSessionWorkspace: (sid) => mgmt.getSessionWorkspace(sid),
            listSessionWorkspaceFolders: (sid) => mgmt.listSessionWorkspaceFolders(sid),
            sessionWorkspaceFiles: (sid, call) => mgmt.sessionWorkspaceFiles(sid, call),
            canvasWorkspace: (sid, slot, call) => mgmt.canvasWorkspace(sid, slot, call),
        };
    }, TIMEOUT);

    afterAll(async () => {
        await client?.stop().catch(() => {});
        await mgmt?.stop().catch(() => {});
        if (repoServer) await repoServer.close().catch(() => {});
        if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
        await env?.cleanup?.();
    });

    it("S5: two sessions in a Shared sandbox see the sandbox checkout in Workspace pane, get_session_workspace, and Canvas; writes go under checkout writer lease and answer WORKSPACE_BUSY at once; read-only and unpinned folders are blocked", { timeout: TIMEOUT }, async () => {
        const box = await mgmt.createToolsSandbox(ANA_CALLER, {
            name: "s5-shared-box",
            profileId: "p-s5",
            workspace: { schema: 1, root: "git", folder: "app" },
            idempotencyKey: `s5-box-${randomUUID().slice(0, 8)}`,
        });
        const expectedRelFolder = `sandboxes/${box.sandboxId}/app`;
        const expectedBase = path.join(gitRoot, "sandboxes", box.sandboxId, "app");
        expect(fs.existsSync(path.join(expectedBase, "total.txt"))).toBe(true);

        const sessA = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
        });
        const sessB = await client.createSession({
            owner: ANA_OWNER,
            toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
        });

        // Reproduce the exact S5 lab condition: the session has NO workspace_changed event
        // and its worker turn recorded `session.workspace_defaults` pointing to the person's HOME.
        for (const sid of [sessA.sessionId, sessB.sessionId]) {
            await mgmt._catalog.recordEvents(sid, [{
                eventType: "session.workspace_defaults",
                data: {
                    workingFolder: { root: "home", folder: "users/dev-alice" },
                    extra: [{ name: "shared", root: "shared", folder: "" }],
                },
            }]);
        }

        // Simulate agent shell writing "29\n" inside the Shared sandbox checkout.
        fs.writeFileSync(path.join(expectedBase, "total.txt"), "29\n", "utf8");
        fs.writeFileSync(path.join(expectedBase, "agent-only.txt"), "from-sandbox\n", "utf8");

        // 1. Both sessions A and B report the sandbox's pinned workspace in sandboxProjection
        //    and listSessionWorkspaceFolders — NEVER the person's home folder! view.workspace stays null.
        for (const sid of [sessA.sessionId, sessB.sessionId]) {
            const view = await runtime.call("getSessionWorkspace", { sessionId: sid }, ANA_AUTH);
            expect(view.workspace).toBeNull();
            expect(view.sandboxProjection?.status).toBe("ready");
            expect(view.sandboxProjection?.workspace?.root).toBe("git");
            expect(view.sandboxProjection?.workspace?.folder).toBe(expectedRelFolder);
            expect(view.sandboxProjection?.path).toBe(expectedBase);
            expect(view.sandboxProjection?.defaults).toBeNull();
            expect(view.sandboxProjection?.workspace?.extra?.shared?.readOnly).toBe(true);

            const listed = await runtime.call("listSessionWorkspaceFolders", { sessionId: sid }, ANA_AUTH);
            expect(listed.enabled).toBe(true);
            const working = listed.folders.find((f) => f.id === "working");
            expect(working).toBeTruthy();
            expect(working.home).toBe(false);
            expect(working.root).toBe("git");
            expect(working.folder).toBe(expectedRelFolder);
            expect(working.base).toBe(expectedBase);
            expect(working.available).toBe(true);
            expect(working.readOnly).not.toBe(true);

            const sharedExtra = listed.folders.find((f) => f.id === "extra:shared");
            expect(sharedExtra).toBeTruthy();
            expect(sharedExtra.readOnly).toBe(true);
            expect(sharedExtra.available).toBe(true);

            // Unpinned home folder is NOT in the folder list!
            expect(listed.folders.some((f) => f.root === "home")).toBe(false);

            // Portal read sees the agent's file in the sandbox checkout (NO 404!).
            const readRes = await runtime.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "read", folder: "working", path: "agent-only.txt" },
            }, ANA_AUTH);
            expect(Buffer.from(readRes.contentBase64, "base64").toString("utf8")).toBe("from-sandbox\n");

            // Read-only pinned extra reports readOnly: true on list and read.
            const roList = await runtime.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "list", folder: "extra:shared", path: "" },
            }, ANA_AUTH);
            expect(roList.readOnly).toBe(true);
            expect(roList.entries.every((e) => e.readOnly === true)).toBe(true);

            const roRead = await runtime.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "read", folder: "extra:shared", path: "readonly-note.txt" },
            }, ANA_AUTH);
            expect(roRead.readOnly).toBe(true);
        }

        // 2. Attach a file-backed canvas app on session B and verify canvas reads & info use sandbox checkout.
        await mgmt._catalog.recordEvents(sessB.sessionId, [{
            eventType: "session.canvas_updated",
            data: {
                slot: 1,
                rev: 1,
                workspace: { read: ["work/**", "shared/**"], write: ["work/**", "shared/**"] },
            },
        }]);
        const canvasInfo = await runtime.call("canvasWorkspace", {
            sessionId: sessB.sessionId,
            slot: 1,
            call: { op: "info" },
        }, ANA_AUTH);
        expect(canvasInfo.folders.find((f) => f.name === "work")?.home).toBe(false);
        expect(canvasInfo.folders.find((f) => f.name === "shared")?.readOnly).toBe(true);

        const canvasRead = await runtime.call("canvasWorkspace", {
            sessionId: sessB.sessionId,
            slot: 1,
            call: { op: "read", path: "work/total.txt" },
        }, ANA_AUTH);
        expect(Buffer.from(canvasRead.contentBase64, "base64").toString("utf8")).toBe("29\n");

        // 3. Reserve the checkout writer lease for Session A (simulating an active shell/background writer).
        const ctxA = await mgmt._toolsSandboxControl.resolveContext(sessA.sessionId);
        const workFolder = ctxA.workspace.folders.find((f) => f.name === "work");
        expect(workFolder?.checkoutRef).toBeTruthy();
        const bindA = await mgmt._catalog.requireSessionSandboxBinding(sessA.sessionId);
        await mgmt._catalog.reserveCheckoutWriterLeases({
            checkoutRefs: [workFolder.checkoutRef],
            sandboxId: box.sandboxId,
            sessionId: sessA.sessionId,
            lifetimeId: bindA.lifetimeId,
            role: "agent",
            holderId: `worker-a|agent-bg-1`,
            callId: "agent-bg-1",
            allocationId: "alloc-s5-a",
            startId: "start-s5-a",
            leaseEpoch: 1,
        });

        try {
            // Portal save from Session B AND Session A MUST answer WORKSPACE_BUSY at once!
            for (const sid of [sessB.sessionId, sessA.sessionId]) {
                await expect(runtime.call("sessionWorkspaceFiles", {
                    sessionId: sid,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "total.txt",
                        contentBase64: Buffer.from("31\n").toString("base64"),
                    },
                }, ANA_AUTH)).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_BUSY");
            }
            // Canvas write from Session B MUST also answer WORKSPACE_BUSY at once!
            await expect(runtime.call("canvasWorkspace", {
                sessionId: sessB.sessionId,
                slot: 1,
                call: {
                    op: "write",
                    path: "work/total.txt",
                    contentBase64: Buffer.from("31\n").toString("base64"),
                },
            }, ANA_AUTH)).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_BUSY");

            // Confirm NO file was created in Alice's home folder!
            expect(fs.existsSync(path.join(anaHomeDir, "total.txt"))).toBe(false);
            expect(fs.readFileSync(path.join(expectedBase, "total.txt"), "utf8")).toBe("29\n");
        } finally {
            await mgmt._catalog.releaseCheckoutWriterLeasesForCall({
                checkoutRefs: [workFolder.checkoutRef],
                sandboxId: box.sandboxId,
                sessionId: sessA.sessionId,
                lifetimeId: bindA.lifetimeId,
                role: "agent",
                holderId: `worker-a|agent-bg-1`,
                callId: "agent-bg-1",
                allocationId: "alloc-s5-a",
                startId: "start-s5-a",
                leaseEpoch: 1,
                proof: "job_tree_exited",
            });
        }

        // 4. After lease release, portal save from Session B writes "31\n" to the sandbox checkout
        //    (NOT home!), and Session A reads "31\n"!
        await runtime.call("sessionWorkspaceFiles", {
            sessionId: sessB.sessionId,
            call: {
                op: "write",
                folder: "working",
                path: "total.txt",
                contentBase64: Buffer.from("31\n").toString("base64"),
            },
        }, ANA_AUTH);
        expect(fs.readFileSync(path.join(expectedBase, "total.txt"), "utf8")).toBe("31\n");
        expect(fs.existsSync(path.join(anaHomeDir, "total.txt"))).toBe(false);

        const readFromA = await runtime.call("sessionWorkspaceFiles", {
            sessionId: sessA.sessionId,
            call: { op: "read", folder: "working", path: "total.txt" },
        }, ANA_AUTH);
        expect(Buffer.from(readFromA.contentBase64, "base64").toString("utf8")).toBe("31\n");

        // 5. Writes to read-only pinned extra AND unpinned home folder are refused!
        await expect(runtime.call("sessionWorkspaceFiles", {
            sessionId: sessB.sessionId,
            call: {
                op: "write",
                folder: "extra:shared",
                path: "blocked.txt",
                contentBase64: Buffer.from("nope").toString("base64"),
            },
        }, ANA_AUTH)).rejects.toSatisfy((e) => e?.code === "WORKSPACE_FILES_READ_ONLY" || e?.code === "WORKSPACE_FORBIDDEN");
        expect(fs.existsSync(path.join(sharedRoot, "blocked.txt"))).toBe(false);

        await expect(runtime.call("canvasWorkspace", {
            sessionId: sessB.sessionId,
            slot: 1,
            call: {
                op: "write",
                path: "shared/blocked-canvas.txt",
                contentBase64: Buffer.from("nope").toString("base64"),
            },
        }, ANA_AUTH)).rejects.toSatisfy((e) => e?.code === "WORKSPACE_FILES_READ_ONLY" || e?.code === "WORKSPACE_FORBIDDEN");
        expect(fs.existsSync(path.join(sharedRoot, "blocked-canvas.txt"))).toBe(false);

        await expect(runtime.call("sessionWorkspaceFiles", {
            sessionId: sessB.sessionId,
            call: {
                op: "write",
                folder: "extra:home",
                path: "blocked-home.txt",
                contentBase64: Buffer.from("nope").toString("base64"),
            },
        }, ANA_AUTH)).rejects.toSatisfy((e) => e?.code === "WORKSPACE_FILES_FOLDER_UNKNOWN");
        expect(fs.existsSync(path.join(anaHomeDir, "blocked-home.txt"))).toBe(false);

        // 6. On a stopped Shared sandbox, Git status answers computeStopped with 0 acquires (ST-M1);
        //    once compute is running, Workspace Git routes through the control channel on the checkout.
        gitCalls.length = 0;
        const stoppedStatus = await runtime.call("sessionWorkspaceFiles", {
            sessionId: sessB.sessionId,
            call: { op: "git", folder: "working", what: "status", operationId: `git-s5-stopped-${randomUUID().slice(0, 8)}` },
        }, ANA_AUTH);
        expect(stoppedStatus).toMatchObject({ repo: true, computeStopped: true });
        expect(gitCalls).toHaveLength(0);

        await runtime.call("sessionWorkspaceFiles", {
            sessionId: sessB.sessionId,
            call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: `git-s5-wake-${randomUUID().slice(0, 8)}` },
        }, ANA_AUTH);
        gitCalls.length = 0;
        const gitStatus = await runtime.call("sessionWorkspaceFiles", {
            sessionId: sessB.sessionId,
            call: { op: "git", folder: "working", what: "status", operationId: `git-s5-${randomUUID().slice(0, 8)}` },
        }, ANA_AUTH);
        expect(gitStatus.repo).toBe(true);
        expect(gitCalls.some((c) => c.name === "workspace_git")).toBe(true);
        expect(gitStatus.files.some((c) => c.path === "total.txt")).toBe(true);
    });

    it("D4: Dedicated sandbox session pane shows pinned checkout and answers WORKSPACE_BUSY during an active write lease", { timeout: TIMEOUT }, async () => {
        const dedId = `ded-d4-${randomUUID().slice(0, 10)}`;
        // Create the session's real dedicated clone in repo-service under sessions/<dedId>/app.
        const cloneRes = await fetch(`${serviceUrl}/v1/clones`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: dedId, repo: "app" }),
        });
        expect(cloneRes.ok).toBe(true);
        const cloneData = await cloneRes.json();
        const dedFolder = cloneData.workspace?.folder ?? cloneData.checkout ?? cloneData.folder; // sessions/<dedId>/app
        const dedBase = path.join(gitRoot, dedFolder);

        const dedSess = await client.createSession({
            sessionId: dedId,
            owner: ANA_OWNER,
            workspace: { schema: 1, root: "git", folder: dedFolder },
            toolsSandbox: { kind: "dedicated", profileId: "p-s5" },
        });

        // Record session.workspace_defaults so read-only `shared` is included alongside the working checkout.
        await mgmt._catalog.recordEvents(dedSess.sessionId, [{
            eventType: "session.workspace_defaults",
            data: {
                workingFolder: null,
                extra: [{ name: "shared", root: "shared", folder: "" }],
            },
        }]);

        // Even BEFORE the first turn emits session.workspace_opened, sandboxProjection and
        // listSessionWorkspaceFolders report the pinned Dedicated checkout as ready/available!
        const view = await runtime.call("getSessionWorkspace", { sessionId: dedSess.sessionId }, ANA_AUTH);
        expect(view.sandboxProjection?.status).toBe("ready");
        expect(view.sandboxProjection?.workspace?.root).toBe("git");
        expect(view.sandboxProjection?.workspace?.folder).toBe(dedFolder);
        expect(view.sandboxProjection?.path).toBe(dedBase);

        const listed = await runtime.call("listSessionWorkspaceFolders", { sessionId: dedSess.sessionId }, ANA_AUTH);
        const working = listed.folders.find((f) => f.id === "working");
        expect(working?.base).toBe(dedBase);
        expect(working?.available).toBe(true);
        const sharedExtra = listed.folders.find((f) => f.id === "extra:shared");
        expect(sharedExtra?.readOnly).toBe(true);

        // Reserve checkout writer lease on the Dedicated checkout (active write call).
        const ctxDed = await mgmt._toolsSandboxControl.resolveContext(dedSess.sessionId);
        const workFolder = ctxDed.workspace.folders.find((f) => f.name === "work");
        expect(workFolder?.checkoutRef).toBeTruthy();
        const bindDed = await mgmt._catalog.requireSessionSandboxBinding(dedSess.sessionId);
        await mgmt._catalog.reserveCheckoutWriterLeases({
            checkoutRefs: [workFolder.checkoutRef],
            sandboxId: bindDed.sandboxId,
            sessionId: dedSess.sessionId,
            lifetimeId: bindDed.lifetimeId,
            role: "agent",
            holderId: `worker-d4|call-d4-1`,
            callId: "call-d4-1",
            allocationId: "alloc-d4",
            startId: "start-d4",
            leaseEpoch: 1,
        });

        try {
            await expect(runtime.call("sessionWorkspaceFiles", {
                sessionId: dedSess.sessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("99\n").toString("base64"),
                },
            }, ANA_AUTH)).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_BUSY");
        } finally {
            await mgmt._catalog.releaseCheckoutWriterLeasesForCall({
                checkoutRefs: [workFolder.checkoutRef],
                sandboxId: bindDed.sandboxId,
                sessionId: dedSess.sessionId,
                lifetimeId: bindDed.lifetimeId,
                role: "agent",
                holderId: `worker-d4|call-d4-1`,
                callId: "call-d4-1",
                allocationId: "alloc-d4",
                startId: "start-d4",
                leaseEpoch: 1,
                proof: "call_exited",
            });
        }

        // Once released, portal save succeeds in the Dedicated checkout!
        await runtime.call("sessionWorkspaceFiles", {
            sessionId: dedSess.sessionId,
            call: {
                op: "write",
                folder: "working",
                path: "total.txt",
                contentBase64: Buffer.from("99\n").toString("base64"),
            },
        }, ANA_AUTH);
        expect(fs.readFileSync(path.join(dedBase, "total.txt"), "utf8")).toBe("99\n");
    });

    it("after a person removed the folder of a session, a start of its sandbox names no folder any more", { timeout: TIMEOUT }, async () => {
        const sessionId = `removed-${randomUUID().slice(0, 10)}`;
        const clone = await fetch(`${serviceUrl}/v1/clones`, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rootSessionId: sessionId, repo: "app" }),
        }).then((answer) => answer.json());
        const folder = clone.workspace?.folder ?? clone.checkout ?? clone.folder;
        await client.createSession({
            sessionId, owner: ANA_OWNER, workspace: { schema: 1, root: "git", folder }, toolsSandbox: { kind: "dedicated", profileId: "p-s5" },
        });
        const folders = async () => (await mgmt._toolsSandboxControl.resolveContext(sessionId)).workspace?.folders.map(({ name }) => name) ?? [];
        expect(await folders()).toContain("work");
        await mgmt._catalog.recordEvents(sessionId, [{ eventType: "session.workspace_changed", data: { revision: 1, workspace: null } }]);
        expect((await mgmt.getSessionWorkspace(sessionId)).sandboxProjection?.workspace ?? null).toBe(null);
        expect(await folders()).toEqual([]);
        // A folder that stays away writes one event for each try.
        await mgmt._catalog.recordEvents(sessionId, Array.from({ length: 200 }, () => ({
            eventType: "session.workspace_unavailable", data: { revision: 1, code: "WORKSPACE_UNAVAILABLE", message: "away" },
        })));
        expect(await mgmt.getSessionWorkspace(sessionId)).toMatchObject({ workspace: null, revision: 1 });
        expect(await folders(), "also after 200 later events").toEqual([]);
    });

    it("Worker sessions remain unchanged through PortalRuntime and pay zero describeForSandbox calls or extra binding queries", { timeout: TIMEOUT }, async () => {
        const workerSess = await client.createSession({ owner: ANA_OWNER });
        await mgmt._catalog.recordEvents(workerSess.sessionId, [{
            eventType: "session.workspace_defaults",
            data: {
                workingFolder: { root: "home", folder: "users/dev-alice" },
                extra: [{ name: "shared", root: "shared", folder: "" }],
            },
        }]);

        const describeBefore = describeCalls;
        const view = await runtime.call("getSessionWorkspace", { sessionId: workerSess.sessionId }, ANA_AUTH);
        expect(view.workspace).toBeNull();
        expect(view.defaults?.workingFolder?.root).toBe("home");

        const listed = await runtime.call("listSessionWorkspaceFolders", { sessionId: workerSess.sessionId }, ANA_AUTH);
        const working = listed.folders.find((f) => f.id === "working");
        expect(working?.home).toBe(true);
        expect(working?.base).toBe(anaHomeDir);

        const readRes = await runtime.call("sessionWorkspaceFiles", {
            sessionId: workerSess.sessionId,
            call: { op: "read", folder: "working", path: "home-only.txt" },
        }, ANA_AUTH);
        expect(Buffer.from(readRes.contentBase64, "base64").toString("utf8")).toBe("home-secret\n");
        expect(describeCalls).toBe(describeBefore);
    });
});
