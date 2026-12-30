/**
 * Real-PG16 verification suite for the fix5b review, round 2 (`delta2`):
 *   - D2-B1 (1): Cross-owner home peek blocked: Dedicated session with NOT_FOUND
 *                working folder + extra:peek pointing to another user's home folder
 *                and no turn yet -> extra:peek is NOT listed, NOT readable, NOT writable
 *                through the Workspace pane, the file API, or a file-backed canvas.
 *   - D2-B1 (2): NOT_FOUND working folder alone gives unavailable (no folders).
 *   - D2-B1 (3): After one successful describe, a later transient failure still serves
 *                the last-good view (reads succeed, writes fail WORKSPACE_UNAVAILABLE).
 *   - D2-B1 (4): A session that had a turn serves ONLY worker-reported folders
 *                (eventView.path / eventView.extraPaths) on a cold transient failure;
 *                any unattached extra is never opened.
 *   - D2-m1: Admin starting a Workflow on a Dedicated session triggers 0 provider calls.
 *   - D2-m2: Revision change drops/misses stale last-good projection (Dedicated & Shared).
 *   - D2-m3: Direct-SDK assertSessionNotDetached returns { kind, lifetimeId } and seeds
 *            the Worker cache (1 binding statement across repeated sends, not N).
 *   - D2-m4: readDefinition returns sessionLifetimeId and resolveScriptToolsSandbox
 *            passes it so cached null is honoured across script states.
 *   - D2-m5: membership_state === 'detaching' refuses writes with non-retryable
 *            SANDBOX_DETACHED (not retryable WORKSPACE_UNAVAILABLE) with 0 describe calls.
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
    SessionManager,
    ToolsSandboxProviderRegistry,
    PgSessionCatalog,
    isToolsSandboxError,
    workspaceFileFolders,
    combineWorkspaceProviders,
    createBuiltInWorkspaceProvider,
} from "../../dist/index.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider, personFolderName } from "../../examples/repo-workspaces/home-provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;

const ALICE = { provider: "aad", subject: "alice-r2", email: "alice@example.test", displayName: "Alice" };
const BOB = { provider: "aad", subject: "bob-r2", email: "bob@example.test", displayName: "Bob" };
const ADMIN = { provider: "aad", subject: "admin-r2", email: "admin@example.test", displayName: "Admin" };

const ALICE_AUTH = { principal: ALICE, isAdmin: false };
const BOB_AUTH = { principal: BOB, isAdmin: false };
const ADMIN_AUTH = { principal: ADMIN, isAdmin: true };
const ALICE_CALLER = { provider: ALICE.provider, subject: ALICE.subject, displayName: ALICE.displayName, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };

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

function makeFakeProvider(providerId = "rev2-prov") {
    return {
        id: providerId,
        async listProfiles() {
            return [{
                profileId: "prof-r2",
                revision: "rev1",
                label: "Review2 Profile",
                accessSummary: "isolated",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash", "git"],
                supportsBackground: true,
            }];
        },
        async acquire() { throw new Error("not used directly"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeSeedRepo(tmpRoot) {
    const bare = path.join(tmpRoot, "app.git");
    const seed = path.join(tmpRoot, "seed");
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(seed, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(seed, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(seed, "README.md"), "# app\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    return bare;
}

function buildMinimalControlHost(recorded) {
    return {
        channel: {
            async isManagedSession() { return true; },
            async runPortalFileCall(req) {
                recorded.push({ kind: "file", ...req });
                return { ok: true };
            },
            async runCommand(req) {
                recorded.push({ kind: "command", ...req });
                return { stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false, truncated: false };
            },
            async verifyCallJobTreeExited() { return { exited: true }; },
        },
        async resolveContext(sessionId, opts) {
            recorded.push({ kind: "resolveContext", sessionId, hadPreResolved: Boolean(opts?.preResolvedWorkspace) });
            return {
                catalog: { ref: "prof-r2-rev1-control", digest: "sha256-ctrl" },
                workspace: opts?.preResolvedWorkspace ?? {
                    workspaceRef: "wsref-fallback",
                    revision: "rev-1",
                    folders: [{ name: "work", sourceRef: "src-work", checkoutRef: "chk-work", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
    };
}

function instrumentCatalogQueries(catalog) {
    const queries = [];
    const orig = catalog.pool.query.bind(catalog.pool);
    catalog.pool.query = function (...args) {
        const sql = typeof args[0] === "string" ? args[0] : (args[0]?.text ?? "");
        queries.push(sql.replace(/\s+/g, " ").trim());
        return orig(...args);
    };
    return {
        queries,
        reset: () => { queries.length = 0; },
        restore: () => { catalog.pool.query = orig; },
    };
}

describe("fix5b review round 2 (delta2) — D2-B1 and D2-m1..m5", () => {
    let cmsSchema;
    let tmpDir;
    let gitRoot;
    let sharedRoot;
    let homeRoot;
    let repoService;
    let serviceUrl;
    let serviceToken;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;
    let aliceFolder;
    let bobFolder;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        cmsSchema = `ps_test_cms_tsbx_r2_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-fix5b-r2-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        homeRoot = path.join(tmpDir, "roots", "home");
        for (const d of [gitRoot, sharedRoot, homeRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        aliceFolder = `users/${personFolderName(ALICE, false)}`;
        bobFolder = `users/${personFolderName(BOB, false)}`;
        fs.mkdirSync(path.join(homeRoot, aliceFolder), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, aliceFolder, "secret.txt"), "ALICE_TOP_SECRET_DATA\n");
        fs.mkdirSync(path.join(homeRoot, bobFolder), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, bobFolder, "bob.txt"), "BOB_OWN_DATA\n");
        fs.writeFileSync(path.join(sharedRoot, "shared.txt"), "SHARED_DATA\n");

        const bareRepo = makeSeedRepo(tmpDir);
        serviceToken = `tok-${crypto.randomBytes(8).toString("hex")}`;
        repoService = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: serviceToken,
            repos: { app: { remote: bareRepo } },
            extraRoots: {
                home: { path: homeRoot, kind: "home" },
                shared: { path: sharedRoot, kind: "shared" },
            },
            stateFile: path.join(tmpDir, "repo-service-state.json"),
            log: () => {},
        });
        await repoService.prepare();
        serviceUrl = await repoService.listen(0);

        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "r2-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "r2-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "r2-prov",
                typeId: "r2-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "r2-prov",
                model: "r2-prov:r2-model",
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

    async function makeStack({ describeWrapper } = {}) {
        const provider = makeFakeProvider();
        let catalogRef = null;
        const homeWp = createHomeProvider({
            root: { name: "home", path: homeRoot },
            serviceUrl,
            hostToken: serviceToken,
            getCatalog: () => catalogRef,
            defaultExtras: ["shared"],
        });
        const repoWp = createRepoWorkspaceProvider({
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
            ],
            serviceUrls: { git: serviceUrl },
            hostToken: serviceToken,
            requireMarker: true,
        });
        const combined = combineWorkspaceProviders([homeWp, repoWp]);
        const wp = describeWrapper
            ? {
                ...combined,
                describeForSandbox: (req) => describeWrapper(req, (r) => combined.describeForSandbox(r)),
            }
            : combined;

        const recordedCommands = [];
        const controlHost = buildMinimalControlHost(recordedCommands);
        const workspaceFiles = {
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
                { name: "home", path: homeRoot },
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
            toolsSandboxControl: controlHost,
        });
        const client = new PilotSwarmClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        await mgmt.start();
        await client.start();
        catalogRef = mgmt._catalog;

        const runtime = new PortalRuntime({
            authz: { enforce: true, adminScope: "unrestricted", systemVisibility: "read" },
        });
        runtime.started = true;
        runtime.authz = { ...runtime.authz, enforce: true, adminScope: "unrestricted", systemVisibility: "read" };
        runtime.transport = {
            mgmt,
            getSessionAccess: (sid, viewer) => mgmt.getSessionAccess(sid, viewer),
            getSessionWorkspace: (sid) => mgmt.getSessionWorkspace(sid),
            setSessionWorkspace: (sid, body, opts) => mgmt.setSessionWorkspace(sid, body, opts),
            listSessionWorkspaceFolders: (sid) => mgmt.listSessionWorkspaceFolders(sid),
            sessionWorkspaceFiles: (sid, call) => mgmt.sessionWorkspaceFiles(sid, call),
            canvasWorkspace: (sid, slot, call) => mgmt.canvasWorkspace(sid, slot, call),
            getSession: (sid) => mgmt.getSession(sid),
        };

        return {
            mgmt,
            client,
            runtime,
            wp,
            recordedCommands,
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
            },
        };
    }

    it("D2-B1 (1): Dedicated session with NOT_FOUND working folder + extra:peek to Alice's home cannot list, read, or write Alice's files via pane, file API, or file-backed canvas", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r2" },
                workspace: {
                    schema: 1,
                    root: "home",
                    folder: `${bobFolder}/nope`,
                    extra: {
                        peek: { root: "home", folder: aliceFolder },
                    },
                },
            });

            // 1. Workspace view & pane: unavailable, extra:peek MUST NOT be listed!
            const view = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(view.sandboxProjection?.status).toBe("unavailable");
            const paneFolders = await stack.runtime.call("listSessionWorkspaceFolders", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(paneFolders.folders ?? paneFolders).toEqual([]);

            // 2. File API: list, read, and write on extra:peek MUST ALL FAIL and never touch Alice's folder!
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "list", folder: "extra:peek", path: "" },
                }, BOB_AUTH),
            ).rejects.toThrow();
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "read", folder: "extra:peek", path: "secret.txt" },
                }, BOB_AUTH),
            ).rejects.toThrow();
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: {
                        op: "write",
                        folder: "extra:peek",
                        path: "pwned.txt",
                        contentBase64: Buffer.from("bad\n").toString("base64"),
                    },
                }, BOB_AUTH),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_UNAVAILABLE");
            expect(fs.existsSync(path.join(homeRoot, aliceFolder, "pwned.txt"))).toBe(false);

            // 3. File-backed canvas declaring peek/** read/write MUST NOT list, read, or write Alice's files!
            await stack.mgmt._catalog.recordEvents(bobSess.sessionId, [{
                eventType: "session.canvas_updated",
                data: {
                    slot: 1,
                    rev: 1,
                    workspace: {
                        read: ["peek/**"],
                        write: ["peek/**"],
                        watch: false,
                        commands: {},
                    },
                },
            }]);

            const canvasInfo = await stack.runtime.call("canvasWorkspace", {
                sessionId: bobSess.sessionId,
                slot: 1,
                call: { op: "info" },
            }, BOB_AUTH);
            expect(canvasInfo.folders.some((f) => f.name === "peek")).toBe(false);

            await expect(
                stack.runtime.call("canvasWorkspace", {
                    sessionId: bobSess.sessionId,
                    slot: 1,
                    call: { op: "list", path: "peek" },
                }, BOB_AUTH),
            ).rejects.toThrow();
            await expect(
                stack.runtime.call("canvasWorkspace", {
                    sessionId: bobSess.sessionId,
                    slot: 1,
                    call: { op: "read", path: "peek/secret.txt" },
                }, BOB_AUTH),
            ).rejects.toThrow();
            await expect(
                stack.runtime.call("canvasWorkspace", {
                    sessionId: bobSess.sessionId,
                    slot: 1,
                    call: {
                        op: "write",
                        path: "peek/canvas-pwn.txt",
                        contentBase64: Buffer.from("bad\n").toString("base64"),
                    },
                }, BOB_AUTH),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_UNAVAILABLE");
            expect(fs.existsSync(path.join(homeRoot, aliceFolder, "canvas-pwn.txt"))).toBe(false);
        } finally {
            await stack.close();
        }
    });

    it("D2-B1 (2): Dedicated session with NOT_FOUND working folder alone gives unavailable", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r2" },
                workspace: { schema: 1, root: "shared", folder: "nope-alone" },
            });
            const view = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(view.sandboxProjection?.status).toBe("unavailable");
            const paneFolders = await stack.runtime.call("listSessionWorkspaceFolders", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(paneFolders.folders ?? paneFolders).toEqual([]);
        } finally {
            await stack.close();
        }
    });

    it("D2-B1 (3): After one successful describe, a later transient failure still serves the last-good view", { timeout: TIMEOUT }, async () => {
        let failTransient = false;
        const stack = await makeStack({
            describeWrapper: async (req, next) => {
                if (failTransient) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "provider down", retryable: true };
                }
                return next(req);
            },
        });
        try {
            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r2" },
                workspace: { schema: 1, root: "home", folder: bobFolder },
            });

            // 1. Successful describe warms last-good projection
            const okView = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(okView.sandboxProjection?.status).toBe("ready");
            const okRead = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: bobSess.sessionId,
                call: { op: "read", folder: "working", path: "bob.txt" },
            }, BOB_AUTH);
            expect(Buffer.from(okRead.contentBase64, "base64").toString("utf8")).toContain("BOB_OWN_DATA");

            // 2. Expire TTL cache, trigger transient provider failure -> serves last-good for reads, refuses writes
            stack.mgmt._sandboxDescribeCache.clear();
            failTransient = true;
            const staleView = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(staleView.sandboxProjection?.status).toBe("ready");
            expect(staleView.sandboxProjection?.stale).toBe(true);
            expect(staleView.sandboxProjection?.commandsUnavailable).toBe(true);

            const staleRead = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: bobSess.sessionId,
                call: { op: "read", folder: "working", path: "bob.txt" },
            }, BOB_AUTH);
            expect(Buffer.from(staleRead.contentBase64, "base64").toString("utf8")).toContain("BOB_OWN_DATA");

            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "bob.txt",
                        contentBase64: Buffer.from("blocked\n").toString("base64"),
                    },
                }, BOB_AUTH),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_UNAVAILABLE");
        } finally {
            await stack.close();
        }
    });

    it("D2-B1 (4): Session that had a turn serves ONLY worker-reported folders on a cold transient failure", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack({
            describeWrapper: async () => ({
                ok: false,
                code: "WORKSPACE_UNAVAILABLE",
                message: "provider temporarily unavailable",
                retryable: true,
            }),
        });
        try {
            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r2" },
            });
            // Worker ran a turn and reported path for working + extraPaths ONLY for 'shared' (NOT 'unattached')
            await stack.mgmt._catalog.recordEvents(bobSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: {
                        schema: 1,
                        root: "home",
                        folder: bobFolder,
                        extra: {
                            shared: { root: "shared" },
                            unattached: { root: "home", folder: aliceFolder },
                        },
                    },
                    path: path.join(homeRoot, bobFolder),
                    extraPaths: { shared: sharedRoot },
                },
            }]);

            const view = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(view.sandboxProjection?.status).toBe("ready");
            expect(view.sandboxProjection?.stale).toBe(true);
            expect(view.sandboxProjection?.commandsUnavailable).toBe(true);

            const folders = workspaceFileFolders(view, stack.mgmt.config.workspaceFiles);
            expect(folders.some((f) => f.id === "working" && f.available)).toBe(true);
            expect(folders.some((f) => f.id === "extra:shared" && f.available)).toBe(true);
            // Unattached extra (no worker-reported path) MUST NOT be listed or readable!
            expect(folders.some((f) => f.id === "extra:unattached")).toBe(false);

            const bobRead = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: bobSess.sessionId,
                call: { op: "read", folder: "working", path: "bob.txt" },
            }, BOB_AUTH);
            expect(Buffer.from(bobRead.contentBase64, "base64").toString("utf8")).toContain("BOB_OWN_DATA");

            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "read", folder: "extra:unattached", path: "secret.txt" },
                }, BOB_AUTH),
            ).rejects.toThrow();
        } finally {
            await stack.close();
        }
    });

    it("D2-m1: Admin starting a Workflow on Ana's Dedicated session triggers 0 provider describeForSandbox calls", { timeout: TIMEOUT }, async () => {
        let describeCalls = 0;
        const stack = await makeStack({
            describeWrapper: async (req, next) => {
                describeCalls += 1;
                return next(req);
            },
        });
        try {
            const aliceSess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r2" },
                workspace: { schema: 1, root: "home", folder: aliceFolder },
            });
            // Record workspace_defaults so startSessionWorkflowDefinition reaches resolveWorkspace without rejecting on missing defaults
            await stack.mgmt._catalog.recordEvents(aliceSess.sessionId, [{
                eventType: "session.workspace_defaults",
                data: { workingFolder: { root: "home", folder: aliceFolder }, extra: [] },
            }]);

            // Save a minimal valid workflow definition via the real management API
            const saved = await stack.mgmt.saveSessionWorkflowDefinition(
                aliceSess.sessionId,
                {
                    name: "d2-m1-wf",
                    yaml: [
                        "apiVersion: pilotswarm.dev/v1",
                        "kind: Workflow",
                        "metadata: { name: d2-m1-wf, version: \"1.0.0\" }",
                        "initial: hold",
                        "states:",
                        "  hold: { type: wait, seconds: 30, transition: { next: { elapsed: done } } }",
                        "  done: { type: terminal, outcome: succeeded }",
                    ].join("\n"),
                    operationId: "d2-m1-save-1",
                },
                { principal: ALICE },
            );

            describeCalls = 0;
            // Admin calls startSessionWorkflowDefinition — resolveWorkspace runs and MUST NOT call describeForSandbox!
            // (We swallow only downstream orchestration-start errors after resolveWorkspace.)
            let startErr = null;
            await stack.mgmt.startSessionWorkflowDefinition(
                aliceSess.sessionId,
                { definitionId: saved.definitionId, operationId: "d2-m1-start-1" },
                { principal: ADMIN },
            ).catch((e) => { startErr = e; });
            if (startErr && /WORKFLOW_COMMAND_INVALID|NOT_FOUND|VALIDATION|DEFINITION/i.test(String(startErr.code ?? startErr.message))) {
                throw startErr;
            }

            expect(describeCalls).toBe(0);
        } finally {
            await stack.close();
        }
    });

    it("D2-m2: Revision change drops/misses stale last-good projection for Dedicated and Shared sandboxes", { timeout: TIMEOUT }, async () => {
        let failTransient = false;
        const stack = await makeStack({
            describeWrapper: async (req, next) => {
                if (failTransient) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "repo service down", retryable: true };
                }
                return next(req);
            },
        });
        try {
            // 1. Dedicated: warm at revision 1 (bob's home), then worker-side moves to revision 2 (shared root, no path yet)
            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r2" },
            });
            await stack.mgmt._catalog.recordEvents(bobSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: { schema: 1, root: "home", folder: bobFolder },
                    path: path.join(homeRoot, bobFolder),
                },
            }]);
            const r1 = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(r1.sandboxProjection?.status).toBe("ready");

            // Simulate another worker moving working folder to revision 2 (without calling setSessionWorkspace on this portal)
            await stack.mgmt._catalog.recordEvents(bobSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 2,
                    workspace: { schema: 1, root: "shared" },
                },
            }]);

            failTransient = true;
            const r2 = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            // Must NOT serve stale revision-1 folder!
            expect(r2.sandboxProjection?.status).toBe("unavailable");
            expect(workspaceFileFolders(r2, stack.mgmt.config.workspaceFiles)).toEqual([]);

            // 2. Shared: warm at initial workspace_revision, then another instance updates workspace_revision in DB
            failTransient = false;
            const SHARED_OWNER = { provider: "aad", subject: "alice-sh-r2", displayName: "Alice" };
            const SHARED_AUTH = { principal: SHARED_OWNER, isAdmin: false };
            const SHARED_CALLER = { ...SHARED_OWNER, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
            const sharedSb = await stack.mgmt.createToolsSandbox(SHARED_CALLER, {
                name: "d2-m2-shared",
                profileId: "prof-r2",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `d2-m2-shared-${crypto.randomBytes(4).toString("hex")}`,
            });
            const shSess = await stack.client.createSession({
                owner: SHARED_OWNER,
                toolsSandbox: { kind: "shared", sandboxId: sharedSb.sandboxId },
            });
            const s1 = await stack.runtime.call("getSessionWorkspace", { sessionId: shSess.sessionId }, SHARED_AUTH);
            expect(s1.sandboxProjection?.status).toBe("ready");

            // Simulate workspace_revision changing on another portal/worker
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET workspace_revision = 'wsrev-changed-on-other-node' WHERE sandbox_id = $1`,
                [sharedSb.sandboxId],
            );
            failTransient = true;
            const s2 = await stack.runtime.call("getSessionWorkspace", { sessionId: shSess.sessionId }, SHARED_AUTH);
            expect(s2.sandboxProjection?.status).toBe("unavailable");
            expect(workspaceFileFolders(s2, stack.mgmt.config.workspaceFiles)).toEqual([]);
        } finally {
            await stack.close();
        }
    });

    it("D2-m3: Direct-SDK assertSessionNotDetached returns { kind, lifetimeId } and seeds Worker cache (1 binding read across repeated calls)", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const workerSess = await stack.client.createSession({ owner: ALICE });

            // Fresh cold management client — never called getSession / listSessions / getSessionWorkspace!
            const coldMgmt = new PilotSwarmManagementClient({
                store: STORE,
                cmsSchema,
                modelProvidersPath,
                toolsSandboxProviders: [makeFakeProvider()],
            });
            await coldMgmt.start();
            try {
                const directRes = await coldMgmt._toolsSandboxService.assertSessionNotDetached(workerSess.sessionId);
                expect(directRes).toEqual({
                    kind: "null",
                    lifetimeId: expect.any(String),
                });
                expect(directRes.lifetimeId.length).toBeGreaterThan(0);

                // Now test cold _assertSessionNotDetached on a second fresh client across 5 repeated calls -> 1 binding query!
                const coldMgmt2 = new PilotSwarmManagementClient({
                    store: STORE,
                    cmsSchema,
                    modelProvidersPath,
                    toolsSandboxProviders: [makeFakeProvider()],
                });
                await coldMgmt2.start();
                try {
                    const spy = instrumentCatalogQueries(coldMgmt2._catalog);
                    try {
                        for (let i = 0; i < 5; i += 1) {
                            await coldMgmt2._assertSessionNotDetached(workerSess.sessionId);
                        }
                    } finally {
                        spy.restore();
                    }
                    const bindingQueries = spy.queries.filter((q) => q.includes("session_sandbox_bindings"));
                    expect(bindingQueries.length).toBe(1);
                } finally {
                    await coldMgmt2.stop().catch(() => {});
                }
            } finally {
                await coldMgmt.stop().catch(() => {});
            }
        } finally {
            await stack.close();
        }
    });

    it("D2-m4: readDefinition returns sessionLifetimeId and resolveScriptToolsSandbox honours cached null when lifetime matches", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const wfSess = await stack.client.createSession({ owner: ALICE });
            const row = await stack.mgmt._catalog.getSession(wfSess.sessionId);
            expect(row?.lifetimeId).toBeTruthy();

            // Insert a minimal workflow definition row for wfSess and read it via workflowStore().readDefinition
            const wfStore = stack.mgmt._catalog.workflowStore();
            await stack.mgmt._catalog.pool.query(
                `INSERT INTO "${cmsSchema}".workflow_definitions
                    (workflow_session_id, parent_session_id, api_version, state, current_revision)
                 VALUES ($1, NULL, 'v1', 'draft', 1)
                 ON CONFLICT (workflow_session_id) DO NOTHING`,
                [wfSess.sessionId],
            );
            const defRow = await wfStore.readDefinition(wfSess.sessionId);
            expect(defRow?.sessionLifetimeId).toBe(row.lifetimeId);

            // SessionManager.resolveWorkflowScriptSandbox with defRow.sessionLifetimeId caches null on call 1 -> 0 DB reads on call 2
            let bindingReads = 0;
            const fakeCatalog = {
                async requireSessionSandboxBinding(sid) {
                    bindingReads += 1;
                    return {
                        sessionId: sid,
                        lifetimeId: row.lifetimeId,
                        kind: "null",
                        sandboxId: null,
                        membershipState: "active",
                    };
                },
            };
            const sm = new SessionManager({});
            sm.setSessionCatalog(fakeCatalog);
            const r1 = await sm.resolveWorkflowScriptSandbox(wfSess.sessionId, { lifetimeId: defRow.sessionLifetimeId });
            const r2 = await sm.resolveWorkflowScriptSandbox(wfSess.sessionId, { lifetimeId: defRow.sessionLifetimeId });
            expect(r1).toEqual({ kind: "null", supportsScripts: false });
            expect(r2).toEqual({ kind: "null", supportsScripts: false });
            expect(bindingReads).toBe(1);

            // A different lifetime MUST still miss the cache and re-read
            const r3 = await sm.resolveWorkflowScriptSandbox(wfSess.sessionId, { lifetimeId: "new-lifetime-after-restore" });
            expect(r3).toEqual({ kind: "null", supportsScripts: false });
            expect(bindingReads).toBe(2);
        } finally {
            await stack.close();
        }
    });

    it("D2-m5: membership_state === 'detaching' refuses pane and canvas writes with non-retryable SANDBOX_DETACHED and 0 describe calls", { timeout: TIMEOUT }, async () => {
        let describeCalls = 0;
        const stack = await makeStack({
            describeWrapper: async (req, next) => {
                describeCalls += 1;
                return next(req);
            },
        });
        try {
            const sharedSb = await stack.mgmt.createToolsSandbox(ALICE_CALLER, {
                name: "d2-m5-detaching",
                profileId: "prof-r2",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `d2-m5-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "shared", sandboxId: sharedSb.sandboxId },
            });
            await stack.mgmt._catalog.recordEvents(sess.sessionId, [{
                eventType: "session.canvas_updated",
                data: {
                    slot: 1,
                    rev: 1,
                    workspace: { read: ["work/**"], write: ["work/**"], watch: false, commands: {} },
                },
            }]);

            // Put member into 'detaching' (as retireToolsSandbox / detachToolsSandboxSession does while session cleanup is pending)
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".session_sandbox_bindings
                    SET membership_state = 'detaching', revocation_reason = 'detached'
                  WHERE session_id = $1`,
                [sess.sessionId],
            );

            describeCalls = 0;
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "README.md",
                        contentBase64: Buffer.from("nope\n").toString("base64"),
                    },
                }, ALICE_AUTH),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED" && e.retryable === false);

            await expect(
                stack.runtime.call("canvasWorkspace", {
                    sessionId: sess.sessionId,
                    slot: 1,
                    call: {
                        op: "write",
                        path: "work/README.md",
                        contentBase64: Buffer.from("nope\n").toString("base64"),
                    },
                }, ALICE_AUTH),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED" && e.retryable === false);

            expect(describeCalls).toBe(0);
        } finally {
            await stack.close();
        }
    });
});
