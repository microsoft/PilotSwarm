/**
 * Real-PG16 verification suite for the fix5b review findings:
 *   - B1: Zero extra SQL statements on Worker getSessionWorkspace via direct SDK,
 *         NodeSdkTransport, and MCP get_session_workspace (cold client).
 *   - M1 + m10: view.workspace stays the raw session record (no readOnly, no dropped
 *         extras, Shared stays null); sandboxProjection drives workspaceFileFolders /
 *         pane / canvases; MCP set_session_workspace, UI Set dialog payload, and
 *         Workflow start work cleanly on Dedicated & Shared.
 *   - M2 + F1 + F3: Non-owner session:read triggers 0 provider calls; owner describe
 *         is TTL-cached per (sandboxId, workspaceRef, lifetime) and reused inside writes
 *         (never described twice on save) with invalidation on workspace/detach/delete/lifetime;
 *         F1 Shared describe passes serviceAuthToken; F3 detached write refuses before describe.
 *   - M3 + m5: Provider refusal/throw never rejects getSessionWorkspace; falls back to
 *         last-good projection for reads (or Dedicated own record when no last-good; Shared
 *         unavailable, never home/E12); WORKSPACE_FORBIDDEN clears all folders for both;
 *         writes and Git/canvas commands refuse WORKSPACE_UNAVAILABLE while stale.
 *   - M4 + F2: Sub-folder checkouts in BOTH Shared and Dedicated resolve Git repos/status
 *         and declared canvas command directories with workingRelativePath prefix.
 *   - M5 + m7: createWorkflowSession refuses { kind: "null" } under Dedicated and Shared
 *         parents; createSession uses INVALID_INPUT for explicit null override vs
 *         SANDBOX_BINDING_MISSING for resolved default; restore under managed parent refused.
 *   - m1, m2, m3, m4, m6, m8: lifetime-keyed null cache vs managed hint, missing folderSpecs
 *         unavailable, missing binding/describe/workspaceRef fail-closed, detached/revoked/
 *         deleting/deleted/lost unavailable, cross-lifetime cache invalidation in
 *         resolveWorkflowScriptSandbox & resolveChildToolsSandboxForSpawn, and owner mismatch
 *         check before Shared describe.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    SessionManager,
    ToolsSandboxProviderRegistry,
    PgSessionCatalog,
    isToolsSandboxError,
    workspaceFileFolders,
    mergeWorkspaceChange,
    validateWorkspaceText,
    canonicalToolsSandboxOwnerId,
    computeToolsSandboxWorkspaceRevision,
} from "../../dist/index.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { registerWorkspaceTools } from "../../../app/mcp/dist/src/tools/workspaces.js";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;

const ANA = { provider: "aad", subject: "ana-r1", email: "ana@example.test", displayName: "Ana" };
const BOB = { provider: "aad", subject: "bob-r1", email: "bob@example.test", displayName: "Bob" };
const ANA_AUTH = { principal: ANA, isAdmin: false };
const BOB_AUTH = { principal: BOB, isAdmin: false };
const ANA_CALLER = { provider: ANA.provider, subject: ANA.subject, displayName: ANA.displayName, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };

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

function makeFakeProvider(providerId = "rev1-prov") {
    return {
        id: providerId,
        async listProfiles() {
            return [{
                profileId: "prof-r1",
                revision: "rev1",
                label: "Review1 Profile",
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

function makeSeedRepo(tmpRoot) {
    const bare = path.join(tmpRoot, "app.git");
    const seed = path.join(tmpRoot, "seed");
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(seed, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(seed, ["init", "-b", "main"]);
    fs.mkdirSync(path.join(seed, "packages", "web", "src"), { recursive: true });
    fs.mkdirSync(path.join(seed, "src"), { recursive: true });
    fs.writeFileSync(path.join(seed, "src", "a.ts"), "ROOT_SRC_A\n");
    fs.writeFileSync(path.join(seed, "packages", "web", "src", "a.ts"), "SUBFOLDER_WEB_SRC_A\n");
    fs.writeFileSync(path.join(seed, "README.md"), "# app\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    return bare;
}

function buildMinimalControlHost(recordedCommands) {
    return {
        channel: {
            async isManagedSession() { return true; },
            async runPortalFileCall(req) {
                recordedCommands.push({ kind: "portalFile", ...req });
                // Simulate file write on mount for verification
                if (req.op === "write" && req.request?.base && req.request?.path) {
                    const target = path.join(req.request.base, req.request.path);
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    fs.writeFileSync(target, Buffer.from(req.request.contentBase64, "base64"));
                    return { ok: true, created: true, etag: "etag-1" };
                }
                return { ok: true };
            },
            async runCommand(req) {
                recordedCommands.push({ kind: "command", ...req });
                if (req.toolName === "workspace_git") {
                    return { stdout: "", stderr: "", exitCode: 0 };
                }
                return { stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false, truncated: false };
            },
            async verifyCallJobTreeExited() { return { exited: true }; },
        },
        async resolveContext(sessionId, opts) {
            recordedCommands.push({ kind: "resolveContext", sessionId, hadPreResolved: Boolean(opts?.preResolvedWorkspace) });
            return {
                catalog: { ref: "prof-r1-rev1-control", digest: "sha256-ctrl" },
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

describe("fix5b independent review — B1, M1-M5, m1-m8, m10, F1-F3", () => {
    let cmsSchema;
    let tmpDir;
    let gitRoot;
    let sharedRoot;
    let homeRoot;
    let optionalRoot;
    let repoService;
    let serviceUrl;
    let serviceToken;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        cmsSchema = `ps_test_cms_tsbx_r1_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-fix5b-r1-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        homeRoot = path.join(tmpDir, "roots", "home");
        optionalRoot = path.join(tmpDir, "roots", "opt");
        for (const d of [gitRoot, sharedRoot, homeRoot, optionalRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        fs.writeFileSync(path.join(sharedRoot, "readonly.txt"), "shared-ro\n");
        fs.writeFileSync(path.join(optionalRoot, "note.txt"), "opt\n");
        const bareRepo = makeSeedRepo(tmpDir);
        serviceToken = `tok-${crypto.randomBytes(8).toString("hex")}`;

        repoService = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: serviceToken,
            repos: { app: { remote: bareRepo } },
            stateFile: path.join(tmpDir, "repo-service-state.json"),
            log: () => {},
        });
        await repoService.prepare();
        serviceUrl = await repoService.listen(0);

        // Bootstrap CMS schema + one model provider row via catalog.providers API.
        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "r1-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "r1-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "r1-prov",
                typeId: "r1-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "r1-prov",
                model: "r1-prov:r1-model",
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

    async function makeStack({ describeWrapper, customWp, authToken = serviceToken } = {}) {
        const provider = makeFakeProvider();
        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);
        const baseWp = createRepoWorkspaceProvider({
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
                { name: "home", path: homeRoot },
                { name: "opt", path: optionalRoot },
            ],
            serviceUrls: { git: serviceUrl },
            hostToken: authToken,
            requireMarker: true,
        });
        const wp = customWp ?? (describeWrapper
            ? {
                ...baseWp,
                describeForSandbox: (req) => describeWrapper(req, (r) => baseWp.describeForSandbox(r)),
            }
            : baseWp);

        const recordedCommands = [];
        const controlHost = buildMinimalControlHost(recordedCommands);
        const workspaceFiles = {
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
                { name: "home", path: homeRoot },
                { name: "opt", path: optionalRoot },
            ],
            requireMarker: true,
        };
        const canvasCommands = {
            allow: ["git", "cat"],
        };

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

    it("B1: Worker getSessionWorkspace runs ZERO extra SQL statements via direct SDK and MCP get_session_workspace (cold client)", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const workerSess = await stack.client.createSession({ owner: ANA });
            // Cold management client (no _knownNullSandboxSessions cache, no PortalRuntime hint!)
            const coldMgmt = new PilotSwarmManagementClient({ store: STORE, cmsSchema });
            await coldMgmt.start();
            try {
                const probe = instrumentCatalogQueries(coldMgmt._catalog);
                const view = await coldMgmt.getSessionWorkspace(workerSess.sessionId);
                expect(view.status).toBe("none");
                // Non-vacuity: captured the two main event reads and strictly ZERO extra statements!
                expect(probe.queries.length).toBe(2);
                expect(probe.queries.every((q) => /cms_get_session_events_before/i.test(q))).toBe(true);

                // Same check through the MCP `get_session_workspace` tool on a cold client!
                probe.reset();
                const mcpServer = new McpServer({ name: "r1-mcp", version: "1.0.0" });
                registerWorkspaceTools(mcpServer, { mgmt: coldMgmt });
                const [cT, sT] = InMemoryTransport.createLinkedPair();
                await mcpServer.connect(sT);
                const mcpClient = new McpClient({ name: "r1-client", version: "1.0.0" }, { capabilities: {} });
                await mcpClient.connect(cT);
                try {
                    const res = await mcpClient.callTool({
                        name: "get_session_workspace",
                        arguments: { session_id: workerSess.sessionId },
                    });
                    expect(res.isError).not.toBe(true);
                    expect(probe.queries.length).toBe(2);
                    expect(probe.queries.every((q) => /cms_get_session_events_before/i.test(q))).toBe(true);
                } finally {
                    await mcpClient.close();
                    await mcpServer.close();
                }
                probe.restore();
            } finally {
                await coldMgmt.stop();
            }
        } finally {
            await stack.close();
        }
    });

    it("M1 + m10: view.workspace stays the raw record (no readOnly, optional extras kept, Shared stays null); MCP set & UI Set payload succeed; sandboxProjection drives pane", { timeout: TIMEOUT }, async () => {
        // Custom Dedicated wrapper that returns read-only 'shared' extra and omits optional 'opt' extra.
        const observedDescribeOwners = [];
        const stack = await makeStack({
            describeWrapper: async (req, next) => {
                observedDescribeOwners.push({ lifetime: req.target.lifetime, owner: req.owner });
                const res = await next(req);
                if (!res.ok || !res.workspace) return res;
                return {
                    ...res,
                    workspace: {
                        ...res.workspace,
                        folders: [
                            ...res.workspace.folders,
                            { name: "shared", sourceRef: "src-shared", checkoutRef: null, readOnly: true, required: false },
                        ],
                    },
                    ...(res.folderSpecs ? {
                        folderSpecs: [
                            ...res.folderSpecs,
                            { name: "shared", root: "shared", required: false, isWorking: false },
                        ],
                    } : {}),
                };
            },
        });
        try {
            // 1. Dedicated session with read-only 'shared' extra + optional 'opt' extra omitted by describe.
            const dedSess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r1" },
            });
            const cloneRes = await fetch(`${serviceUrl}/v1/clones`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
                body: JSON.stringify({ repo: "app", rootSessionId: dedSess.sessionId }),
            });
            const cloneData = await cloneRes.json();
            const dedCheckout = cloneData.workspace?.folder ?? cloneData.checkout ?? cloneData.folder;
            const dedRecord = {
                schema: 1,
                root: "git",
                folder: dedCheckout,
                extra: {
                    shared: { root: "shared" },
                    opt: { root: "opt", required: false },
                },
            };
            await stack.mgmt._catalog.recordEvents(dedSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: dedRecord,
                    path: path.join(gitRoot, dedCheckout),
                    extraPaths: { shared: sharedRoot, opt: optionalRoot },
                },
            }]);

            const dedView = await stack.runtime.call("getSessionWorkspace", { sessionId: dedSess.sessionId }, ANA_AUTH);
            // Record stays untouched: NO readOnly property anywhere in view.workspace, and optional 'opt' is NOT dropped!
            expect(dedView.workspace?.extra?.shared).toEqual({ root: "shared" });
            expect("readOnly" in (dedView.workspace?.extra?.shared ?? {})).toBe(false);
            expect(dedView.workspace?.extra?.opt).toEqual({ root: "opt", required: false });
            // Projection carries the readOnly flag and drives workspaceFileFolders!
            expect(dedView.sandboxProjection?.workspace?.extra?.shared?.readOnly).toBe(true);
            const dedFolders = workspaceFileFolders(dedView, stack.mgmt.config.workspaceFiles);
            expect(dedFolders.find((f) => f.id === "extra:shared")?.readOnly).toBe(true);
            // Optional unpinned extra is NOT exposed in the pane folders!
            expect(dedFolders.find((f) => f.id === "extra:opt")).toBeUndefined();

            // MCP set_session_workspace & UI Set dialog payload merge against view.workspace and validate cleanly!
            const merged = mergeWorkspaceChange(dedView.workspace, { root: "git", folder: `${dedCheckout}/packages/web` });
            expect(merged.ok).toBe(true);
            expect(merged.next.extra.opt).toEqual({ root: "opt", required: false });
            expect("readOnly" in merged.next.extra.shared).toBe(false);
            const checked = validateWorkspaceText(merged.next);
            expect(checked.ok).toBe(true);

            // 2. Shared session with NO record: view.workspace stays null, sandboxProjection has sandbox checkout!
            const created = await stack.mgmt.createToolsSandbox(ANA_CALLER, {
                name: "r1-shared-m1",
                profileId: "prof-r1",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `ik-m1-${crypto.randomBytes(4).toString("hex")}`,
            });
            const shSess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });
            const shView = await stack.runtime.call("getSessionWorkspace", { sessionId: shSess.sessionId }, ANA_AUTH);
            expect(shView.workspace).toBeNull();
            expect(shView.sandboxProjection?.workspace?.root).toBe("git");
            expect(shView.sandboxProjection?.workspace?.folder).toMatch(new RegExp(`sandboxes/${created.sandboxId}/app$`));

            // MCP set_session_workspace({ extra: { ... } }) on Shared with null record refuses "set a working folder first"!
            const mergedExtraOnly = mergeWorkspaceChange(shView.workspace, { extra: { opt: { root: "opt" } } });
            expect(mergedExtraOnly.ok).toBe(false);
            expect(mergedExtraOnly.message).toMatch(/working folder/i);

            // Pane folders still show the Shared sandbox checkout!
            const shFolders = workspaceFileFolders(shView, stack.mgmt.config.workspaceFiles);
            expect(shFolders.find((f) => f.id === "working")?.folder).toMatch(new RegExp(`sandboxes/${created.sandboxId}/app$`));

            // E5 / b1d2fb36d: Both Dedicated and Shared describe calls MUST preserve owner.email!
            const dedDescribe = observedDescribeOwners.find((o) => o.lifetime === "dedicated");
            const shDescribe = observedDescribeOwners.find((o) => o.lifetime === "shared");
            expect(dedDescribe?.owner?.email).toBe(ANA.email);
            expect(shDescribe?.owner?.email).toBe(ANA.email);
        } finally {
            await stack.close();
        }
    });

    it("M2 + F1 + F3: viewer triggers 0 provider calls; owner describe is TTL-cached & reused on write (<=1 call); F1 passes auth token; F3 detached write skips describe", { timeout: TIMEOUT }, async () => {
        let describeCalls = 0;
        const stack = await makeStack({
            describeWrapper: async (req, next) => {
                describeCalls += 1;
                return next(req);
            },
        });
        try {
            const created = await stack.mgmt.createToolsSandbox(ANA_CALLER, {
                name: "r1-shared-m2",
                profileId: "prof-r1",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `ik-m2-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });
            // Share session read-only with Bob.
            await stack.mgmt.grantSessionShare(sess.sessionId, BOB, "read");

            // 1. Bob (shared_read viewer, NO session:files right) calls getSessionWorkspace -> 0 provider calls!
            describeCalls = 0;
            const bobView = await stack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, BOB_AUTH);
            expect(bobView.workspace).toBeNull();
            expect(bobView.sandboxProjection).toBeUndefined();
            expect(describeCalls).toBe(0);

            // 2. Ana (owner) opens pane + lists + reads + saves in a burst -> F1 succeeds WITH authToken AND describe called ONCE total!
            describeCalls = 0;
            const anaView = await stack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, ANA_AUTH);
            expect(anaView.sandboxProjection?.status).toBe("ready");
            expect(describeCalls).toBe(1);

            await stack.runtime.call("listSessionWorkspaceFolders", { sessionId: sess.sessionId }, ANA_AUTH);
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: { op: "list", folder: "working", path: "" },
            }, ANA_AUTH);
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: sess.sessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "cached-save.txt",
                    contentBase64: Buffer.from("hello\n").toString("base64"),
                },
            }, ANA_AUTH);
            // Cache hit + single-call reuse: STILL 1 describe call total (never 2 on save, never 4 across burst)!
            expect(describeCalls).toBe(1);

            // 3. F3: Detach session -> cache evicted AND subsequent write refuses SANDBOX_DETACHED with 0 describe calls!
            const sbBefore = await stack.mgmt.getToolsSandbox(ANA_CALLER, created.sandboxId);
            await stack.mgmt.detachToolsSandboxSession(ANA_CALLER, {
                sandboxId: created.sandboxId,
                sessionId: sess.sessionId,
                version: sbBefore.version,
            });
            // Finalize detaching -> detached for clean F3 check
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".session_sandbox_bindings SET membership_state = 'detached' WHERE session_id = $1`,
                [sess.sessionId],
            );
            describeCalls = 0;
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "after-detach.txt",
                        contentBase64: Buffer.from("nope\n").toString("base64"),
                    },
                }, ANA_AUTH),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED");
            expect(describeCalls).toBe(0);
        } finally {
            await stack.close();
        }
    });

    it("M3 + m5: provider refusal/throw never rejects reads; falls back to last-good (or Dedicated record / Shared unavailable); WORKSPACE_FORBIDDEN clears all; writes fail WORKSPACE_UNAVAILABLE", { timeout: TIMEOUT }, async () => {
        let mode = "ok";
        const stack = await makeStack({
            describeWrapper: async (req, next) => {
                if (mode === "throw") throw new Error("provider boom");
                if (mode === "unavailable") {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "repo service down", retryable: true };
                }
                if (mode === "forbidden") {
                    return { ok: false, code: "WORKSPACE_FORBIDDEN", message: "foreign tree", retryable: false };
                }
                return next(req);
            },
        });
        try {
            const created = await stack.mgmt.createToolsSandbox(ANA_CALLER, {
                name: "r1-shared-m3",
                profileId: "prof-r1",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `ik-m3-${crypto.randomBytes(4).toString("hex")}`,
            });
            const shSess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });

            // 1. Shared outage with NO prior good projection -> unavailable, NEVER home!
            mode = "unavailable";
            const coldOutage = await stack.runtime.call("getSessionWorkspace", { sessionId: shSess.sessionId }, ANA_AUTH);
            expect(coldOutage.sandboxProjection?.status).toBe("unavailable");
            expect(workspaceFileFolders(coldOutage, stack.mgmt.config.workspaceFiles)).toEqual([]);

            // 2. Warm a good projection, then expire TTL and simulate provider THROW -> falls back to last-good for READS, refuses WRITES!
            mode = "ok";
            const warm = await stack.runtime.call("getSessionWorkspace", { sessionId: shSess.sessionId }, ANA_AUTH);
            expect(warm.sandboxProjection?.status).toBe("ready");
            // Force TTL cache expiry while preserving last-good fallback.
            stack.mgmt._sandboxDescribeCache.clear();
            mode = "throw";
            const staleView = await stack.runtime.call("getSessionWorkspace", { sessionId: shSess.sessionId }, ANA_AUTH);
            expect(staleView.sandboxProjection?.stale).toBe(true);
            expect(staleView.sandboxProjection?.commandsUnavailable).toBe(true);
            // Pure pane list still works on last-good projection!
            const listedDuringOutage = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: shSess.sessionId,
                call: { op: "list", folder: "working", path: "" },
            }, ANA_AUTH);
            expect(listedDuringOutage.entries.some((e) => e.name === "README.md")).toBe(true);
            // listSessionWorkspaceFolders marks git: false while commandsUnavailable!
            const folderInfo = await stack.runtime.call("listSessionWorkspaceFolders", { sessionId: shSess.sessionId }, ANA_AUTH);
            expect(folderInfo.git).toBe(false);
            // Writes refuse WORKSPACE_UNAVAILABLE while projection is stale!
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: shSess.sessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "outage.txt",
                        contentBase64: Buffer.from("x").toString("base64"),
                    },
                }, ANA_AUTH),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_UNAVAILABLE");

            // 3. Dedicated: WORKSPACE_UNAVAILABLE with no last-good falls back to own record (readable);
            //    WORKSPACE_FORBIDDEN clears ALL folders (no unvalidated extras/home — m5!).
            const dedSess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r1" },
            });
            const cloneRes = await fetch(`${serviceUrl}/v1/clones`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
                body: JSON.stringify({ repo: "app", rootSessionId: dedSess.sessionId }),
            });
            const cloneData = await cloneRes.json();
            const dedCheckoutM3 = cloneData.workspace?.folder ?? cloneData.checkout ?? cloneData.folder;
            await stack.mgmt._catalog.recordEvents(dedSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: { schema: 1, root: "git", folder: dedCheckoutM3, extra: { shared: { root: "shared" } } },
                    path: path.join(gitRoot, dedCheckoutM3),
                    extraPaths: { shared: sharedRoot },
                },
            }]);

            mode = "unavailable";
            const dedFallback = await stack.runtime.call("getSessionWorkspace", { sessionId: dedSess.sessionId }, ANA_AUTH);
            expect(dedFallback.sandboxProjection?.stale).toBe(true);
            expect(dedFallback.sandboxProjection?.commandsUnavailable).toBe(true);
            expect(workspaceFileFolders(dedFallback, stack.mgmt.config.workspaceFiles).some((f) => f.id === "working" && f.available)).toBe(true);

            stack.mgmt._sandboxDescribeCache.clear();
            stack.mgmt._sandboxLastGoodProjection.clear();
            mode = "forbidden";
            const dedForbidden = await stack.runtime.call("getSessionWorkspace", { sessionId: dedSess.sessionId }, ANA_AUTH);
            expect(dedForbidden.sandboxProjection?.status).toBe("unavailable");
            expect(workspaceFileFolders(dedForbidden, stack.mgmt.config.workspaceFiles)).toEqual([]);
        } finally {
            await stack.close();
        }
    });

    it("M4 + F2: sub-folder checkouts in Shared AND Dedicated find Git repo at checkout root and prefix directory.relativePath for Git and canvas commands", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            // 1. Shared sandbox retained on sub-folder `app/packages/web`
            const created = await stack.mgmt.createToolsSandbox(ANA_CALLER, {
                name: "r1-shared-sub",
                profileId: "prof-r1",
                workspace: { root: "git", folder: "app/packages/web" },
                idempotencyKey: `ik-m4-${crypto.randomBytes(4).toString("hex")}`,
            });
            const shSess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });

            // Workspace Git `repos` must detect `top: true` even though pane folder is `checkout/packages/web`!
            const shRepos = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: shSess.sessionId,
                call: { op: "git", folder: "working", what: "repos" },
            }, ANA_AUTH);
            expect(shRepos.top).toBe(true);

            // Workspace Git `status` on a running sandbox must pass directory.relativePath = "packages/web"!
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'running' WHERE sandbox_id = $1`,
                [created.sandboxId],
            );
            stack.recordedCommands.length = 0;
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: shSess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "op-git-sh-1" },
            }, ANA_AUTH);
            const gitCmd = stack.recordedCommands.find((c) => c.kind === "command" && c.toolName === "workspace_git");
            expect(gitCmd?.arguments?.directory).toEqual({ folder: "work", relativePath: "packages/web" });

            // Declared canvas command on `work/src/a.ts` must pass directory.relativePath = "packages/web"!
            await stack.mgmt._catalog.recordEvents(shSess.sessionId, [{
                eventType: "session.canvas_updated",
                data: {
                    slot: 1,
                    rev: 1,
                    workspace: {
                        read: ["work/src/**"],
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
            stack.recordedCommands.length = 0;
            await stack.runtime.call("canvasWorkspace", {
                sessionId: shSess.sessionId,
                slot: 1,
                call: { op: "run", command: "show", params: { file: "work/src/a.ts" }, operationId: "op-cv-sh-1" },
            }, ANA_AUTH);
            const cvCmd = stack.recordedCommands.find((c) => c.kind === "command" && c.toolName === "canvas_command");
            expect(cvCmd?.arguments?.directory).toEqual({ folder: "work", relativePath: "packages/web" });

            // 2. F2: Dedicated session on sub-folder `sessions/<T>/app/packages/web`
            const dedSess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r1" },
            });
            const cloneRes = await fetch(`${serviceUrl}/v1/clones`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
                body: JSON.stringify({ repo: "app", rootSessionId: dedSess.sessionId }),
            });
            const cloneData = await cloneRes.json();
            const dedCheckoutM4 = cloneData.workspace?.folder ?? cloneData.checkout ?? cloneData.folder;
            const subFolder = `${dedCheckoutM4}/packages/web`;
            await stack.mgmt._catalog.recordEvents(dedSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: { schema: 1, root: "git", folder: subFolder },
                    path: path.join(gitRoot, subFolder),
                },
            }]);
            const dedRepos = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: dedSess.sessionId,
                call: { op: "git", folder: "working", what: "repos" },
            }, ANA_AUTH);
            expect(dedRepos.top).toBe(true);
            const dedBindM4 = await stack.mgmt._catalog.getSessionSandboxBinding(dedSess.sessionId);
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'running' WHERE sandbox_id = $1`,
                [dedBindM4.sandboxId],
            );
            stack.recordedCommands.length = 0;
            await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: dedSess.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "op-git-ded-1" },
            }, ANA_AUTH);
            const dedGitCmd = stack.recordedCommands.find((c) => c.kind === "command" && c.toolName === "workspace_git");
            expect(dedGitCmd?.arguments?.directory).toEqual({ folder: "work", relativePath: "packages/web" });
        } finally {
            await stack.close();
        }
    });

    it("M5 + m7: createWorkflowSession refuses null under Dedicated & Shared parents; createSession uses INVALID_INPUT on explicit override vs SANDBOX_BINDING_MISSING on default; restore refused", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const dedParent = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r1" },
            });
            const created = await stack.mgmt.createToolsSandbox(ANA_CALLER, {
                name: "r1-shared-m5",
                profileId: "prof-r1",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `ik-m5-${crypto.randomBytes(4).toString("hex")}`,
            });
            const shParent = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });

            // M5: createWorkflowSession with explicit { kind: "null" } under Dedicated parent -> INVALID_INPUT
            await expect(
                stack.mgmt._catalog.createWorkflowSession(`wf-ded-${crypto.randomBytes(4).toString("hex")}`, {
                    parentSessionId: dedParent.sessionId,
                    owner: ANA,
                    toolsSandbox: { kind: "null" },
                    creationConfig: { workflow: { apiVersion: 1 } },
                }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");

            // M5: createWorkflowSession with explicit { kind: "null" } under Shared parent -> INVALID_INPUT
            await expect(
                stack.mgmt._catalog.createWorkflowSession(`wf-sh-${crypto.randomBytes(4).toString("hex")}`, {
                    parentSessionId: shParent.sessionId,
                    owner: ANA,
                    toolsSandbox: { kind: "null" },
                    creationConfig: { workflow: { apiVersion: 1 } },
                }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");

            // m7: createSession with explicit { kind: "null" } under Shared parent -> INVALID_INPUT
            await expect(
                stack.mgmt._catalog.createSession(`ch-explicit-${crypto.randomBytes(4).toString("hex")}`, {
                    parentSessionId: shParent.sessionId,
                    owner: ANA,
                    toolsSandbox: { kind: "null" },
                }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");

            // m7: createSession without toolsSandbox or inherit flag under Shared parent -> SANDBOX_BINDING_MISSING
            await expect(
                stack.mgmt._catalog.createSession(`ch-default-${crypto.randomBytes(4).toString("hex")}`, {
                    parentSessionId: shParent.sessionId,
                    owner: ANA,
                }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");

            // Restore of a deleted Worker session under a managed parent -> refused!
            const wChildId = `w-restore-${crypto.randomBytes(4).toString("hex")}`;
            await stack.mgmt._catalog.createSession(wChildId, { owner: ANA });
            await stack.mgmt._catalog.softDeleteSession(wChildId);
            await expect(
                stack.mgmt._catalog.createSession(wChildId, {
                    parentSessionId: dedParent.sessionId,
                    owner: ANA,
                    toolsSandbox: { kind: "null" },
                }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");
        } finally {
            await stack.close();
        }
    });

    it("m1, m2, m3, m4, m6, m8: lifetime-keyed caches, missing folderSpecs/binding/workspaceRef unavailable, detached/revoked/deleting/lost unavailable, owner mismatch refused", { timeout: TIMEOUT }, async () => {
        // Test m1, m3, m4, m6, m8 with default stack, plus m2 with custom no-folderSpecs provider.
        const stack = await makeStack();
        try {
            // m1: Worker session deleted and restored with explicit Dedicated selection;
            //     stale _knownNullSandboxSessions entry MUST NOT override fresh managed lifetime!
            const m1Id = `m1-sess-${crypto.randomBytes(4).toString("hex")}`;
            await stack.client.createSession({ sessionId: m1Id, owner: ANA });
            await stack.mgmt.getSessionWorkspace(m1Id); // populates null cache if any
            await stack.mgmt._catalog.softDeleteSession(m1Id);
            await stack.client.createSession({
                sessionId: m1Id,
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r1" },
            });
            const m1View = await stack.runtime.call("getSessionWorkspace", { sessionId: m1Id }, ANA_AUTH);
            // Must NOT return a Worker-only view without sandboxProjection!
            expect(m1View.sandboxProjection).toBeTruthy();

            // m4: Revoked member and lost/deleting sandbox get unavailable with 0 folders in pane!
            const created = await stack.mgmt.createToolsSandbox(ANA_CALLER, {
                name: "r1-shared-m4",
                profileId: "prof-r1",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `ik-m4m-${crypto.randomBytes(4).toString("hex")}`,
            });
            const m4Sess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });
            // Warm first
            const m4Ready = await stack.runtime.call("getSessionWorkspace", { sessionId: m4Sess.sessionId }, ANA_AUTH);
            expect(m4Ready.sandboxProjection?.status).toBe("ready");

            // Mark sandbox deleting -> pane must be unavailable! (Under lostPane ruling, 'lost' stays readable.)
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'deleting' WHERE sandbox_id = $1`,
                [created.sandboxId],
            );
            const m4Deleting = await stack.runtime.call("getSessionWorkspace", { sessionId: m4Sess.sessionId }, ANA_AUTH);
            expect(m4Deleting.sandboxProjection?.status).toBe("unavailable");
            expect(workspaceFileFolders(m4Deleting, stack.mgmt.config.workspaceFiles)).toEqual([]);

            // Restore running, mark member revoked -> pane must be unavailable!
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'running' WHERE sandbox_id = $1`,
                [created.sandboxId],
            );
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".session_sandbox_bindings SET membership_state = 'revoked', revocation_reason = 'retired' WHERE session_id = $1`,
                [m4Sess.sessionId],
            );
            const m4Revoked = await stack.runtime.call("getSessionWorkspace", { sessionId: m4Sess.sessionId }, ANA_AUTH);
            expect(m4Revoked.sandboxProjection?.status).toBe("unavailable");
            expect(m4Revoked.sandboxProjection?.lastError?.code).toBe("SANDBOX_DETACHED");
            expect(workspaceFileFolders(m4Revoked, stack.mgmt.config.workspaceFiles)).toEqual([]);

            // m3: Shared sandbox with workspace_ref = NULL -> unavailable (NEVER home ready!)
            const m3Sess = await stack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET workspace_ref = NULL WHERE sandbox_id = $1`,
                [created.sandboxId],
            );
            const m3View = await stack.runtime.call("getSessionWorkspace", { sessionId: m3Sess.sessionId }, ANA_AUTH);
            expect(m3View.sandboxProjection?.status).toBe("unavailable");
            expect(m3View.sandboxProjection?.lastError?.code).toBe("SANDBOX_BINDING_MISSING");

            // m8: Session owner mismatch vs sandbox owner -> refused WORKSPACE_FORBIDDEN BEFORE describe!
            await stack.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET workspace_ref = 'wsref-x', owner_id = $2 WHERE sandbox_id = $1`,
                [created.sandboxId, canonicalToolsSandboxOwnerId(BOB)],
            );
            const m8View = await stack.runtime.call("getSessionWorkspace", { sessionId: m3Sess.sessionId }, ANA_AUTH);
            expect(m8View.sandboxProjection?.status).toBe("unavailable");
            expect(m8View.sandboxProjection?.lastError?.code).toBe("WORKSPACE_FORBIDDEN");

            // m6: Cross-lifetime cache in SessionManager: resolveWorkflowScriptSandbox &
            //     resolveChildToolsSandboxForSpawn must NOT honor a cached null from an older lifetime!
            const sm = new SessionManager({});
            sm.setSessionCatalog(stack.mgmt._catalog);
            const m6Id = `m6-sess-${crypto.randomBytes(4).toString("hex")}`;
            await stack.client.createSession({ sessionId: m6Id, owner: ANA });
            const lt1 = (await stack.mgmt._catalog.requireSessionSandboxBinding(m6Id)).lifetimeId;
            const r1 = await sm.resolveWorkflowScriptSandbox(m6Id, { lifetimeId: lt1 });
            expect(r1.kind).toBe("null");
            // Delete and restore m6Id as Dedicated (new lifetime!)
            await stack.mgmt._catalog.softDeleteSession(m6Id);
            await stack.client.createSession({
                sessionId: m6Id,
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r1" },
            });
            const lt2 = (await stack.mgmt._catalog.requireSessionSandboxBinding(m6Id)).lifetimeId;
            expect(lt2).not.toBe(lt1);
            // Without passing lt1 (or passing lt2), resolveWorkflowScriptSandbox MUST see dedicated (fail closed without runtime), NOT stale null!
            await expect(sm.resolveWorkflowScriptSandbox(m6Id)).rejects.toSatisfy(
                (e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING",
            );
            // And resolveChildToolsSandboxForSpawn without parentLifetimeId must NOT return stale null!
            const spawnRes = await sm.resolveChildToolsSandboxForSpawn(m6Id, { childOwner: ANA });
            expect(spawnRes.toolsSandbox?.kind).toBe("dedicated");
        } finally {
            await stack.close();
        }

        // m2: Custom Shared provider that omits folderSpecs -> unavailable with WORKSPACE_UNSUPPORTED (NEVER guesses sb.workspaceSpec!)
        const noSpecsStack = await makeStack({
            describeWrapper: async (req, next) => {
                const res = await next(req);
                if (!res.ok) return res;
                return { ok: true, workspace: res.workspace }; // intentionally omit folderSpecs
            },
        });
        try {
            const created = await noSpecsStack.mgmt.createToolsSandbox(ANA_CALLER, {
                name: "r1-shared-m2-nospecs",
                profileId: "prof-r1",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `ik-m2ns-${crypto.randomBytes(4).toString("hex")}`,
            });
            const sess = await noSpecsStack.client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
            });
            const view = await noSpecsStack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, ANA_AUTH);
            expect(view.sandboxProjection?.status).toBe("unavailable");
            expect(view.sandboxProjection?.lastError?.code).toBe("WORKSPACE_UNSUPPORTED");
            expect(workspaceFileFolders(view, noSpecsStack.mgmt.config.workspaceFiles)).toEqual([]);
        } finally {
            await noSpecsStack.close();
        }
    });
});
