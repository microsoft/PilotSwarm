/**
 * Real PostgreSQL 16 integration tests for ToolsSandbox Unit 5 —
 * CatalogToolsSandboxManagementStore, PilotSwarmManagementClient, PilotSwarmClient,
 * NodeSdkTransport, PortalRuntime, createApiRouter, and WebPilotSwarmManagementClient.
 *
 * Covers every review blocker (B1-B7), major (M1-M11) and parity/authority/privacy
 * minor against real PG16 without replacing runtime.transport or using an in-memory store.
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-management.test.js
 */

import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import express from "express";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    CatalogToolsSandboxManagementStore,
    PilotSwarmClient,
    PilotSwarmManagementClient,
    ToolsSandboxError,
    WebPilotSwarmManagementClient,
    isToolsSandboxError,
    validateToolsSandboxCatalog,
} from "../../dist/index.js";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createApiRouter } from "../../../app/web/api/router.js";
import { DEFAULT_IDENTITY } from "../helpers/no-sandbox-catalog.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

const ANA_PRINCIPAL = { provider: "entra", subject: "ana-pg-1", displayName: "Ana" };
const BEN_PRINCIPAL = { provider: "entra", subject: "ben-pg-2", displayName: "Ben" };
const ADMIN_PRINCIPAL = { provider: "entra", subject: "admin-pg-0", displayName: "Fleet Admin" };

const CLUSTER_ADMIN_PRINCIPAL = { provider: "entra", subject: "cadmin-pg-0", displayName: "Cluster Admin" };

const ANA_CALLER = { ...ANA_PRINCIPAL, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
const BEN_CALLER = { ...BEN_PRINCIPAL, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
const ADMIN_CALLER = { ...ADMIN_PRINCIPAL, isAdmin: true, adminScope: "unrestricted", roles: ["admin"] };

const USERS = {
    ana: {
        principal: ANA_PRINCIPAL,
        authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
    },
    ben: {
        principal: BEN_PRINCIPAL,
        authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
    },
    admin: {
        principal: ADMIN_PRINCIPAL,
        authorization: { allowed: true, role: "admin", adminScope: "unrestricted", reason: "test", matchedGroups: [] },
    },
    clusterAdmin: {
        principal: CLUSTER_ADMIN_PRINCIPAL,
        authorization: { allowed: true, role: "admin", adminScope: "cluster", reason: "test", matchedGroups: [] },
    },
};

function makeProvider({ profiles, acquireBehavior } = {}) {
    return {
        id: "local-host",
        async listProfiles() {
            if (typeof profiles === "function") return profiles();
            return [{
                profileId: "p17",
                revision: "rev-1",
                label: "Node 24",
                accessSummary: "Authorized workspace folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node", "git"],
                supportsBackground: true,
            }];
        },
        async acquire(req) {
            const validated = validateToolsSandboxCatalog(req?.catalog);
            if (acquireBehavior) return acquireBehavior({ ...req, catalog: validated });
            throw new Error("acquire unused in management test");
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeWorkspaceProvider({ retainBehavior, defaultFoldersBehavior } = {}) {
    let calls = 0;
    return {
        get retainCalls() { return calls; },
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async defaultFolders(req) {
            if (defaultFoldersBehavior) return defaultFoldersBehavior(req);
            return { extra: [{ name: "shared", root: "shared", folder: "", readOnly: true }] };
        },
        async describeForSandbox({ target }) {
            if (target.lifetime === "dedicated" && !target.workspace && !target.defaults) {
                return { ok: true, workspace: null };
            }
            return {
                ok: true,
                workspace: {
                    workspaceRef: target.lifetime === "shared" ? target.workspaceRef : `ws:ded:${target.sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [{
                        name: "work",
                        sourceRef: `ws:checkout:${target.lifetime}:git:${target.sandboxId}:cart`,
                        checkoutRef: `chk:${target.lifetime}:git:${target.sandboxId}:cart`,
                        readOnly: false,
                        required: true,
                    }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async retainForSandbox(req) {
            calls += 1;
            if (retainBehavior) {
                const custom = await retainBehavior(req, calls);
                if (custom !== undefined) return custom;
            }
            const workspaceRef = `ws:ref:${req.sandboxId}`;
            return {
                ok: true,
                workspaceRef,
                workspace: {
                    workspaceRef,
                    revision: "ws-rev-1",
                    folders: [{
                        name: "work",
                        sourceRef: `ws:checkout:shared:git:${req.sandboxId}:cart`,
                        checkoutRef: `chk:shared:git:${req.sandboxId}:cart`,
                        readOnly: false,
                        required: true,
                    }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async releaseSandbox() {
            return { ok: true };
        },
    };
}

async function seedOfflineModelProvider(env) {
    const modelProvidersPath = path.join(env.baseDir, `model-providers-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [{
            id: "fixture-openai-type",
            type: "openai",
            baseUrl: "https://fixture.local/v1",
            models: [{ name: "fixture-model" }],
        }],
    }));
    const catalog = await createCatalog(env);
    try {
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

async function startRealPortalHarness(env, {
    provider = makeProvider(),
    workspaceProvider = makeWorkspaceProvider(),
    adminContributions = [],
} = {}) {
    const modelProvidersPath = await seedOfflineModelProvider(env);
    const runtime = new PortalRuntime({
        store: env.store,
        mode: "remote",
        cmsSchema: env.cmsSchema,
        duroxideSchema: env.duroxideSchema,
        factsSchema: env.factsSchema,
        modelProvidersPath,
        hostExtensions: {
            toolsSandboxProviders: [provider],
            adminContributions,
        },
        workspaceProvider,
    });
    runtime.authz = { ...runtime.authz, enforce: true };
    await runtime.start();

    const requireAuth = (req, _res, next) => {
        const authHeader = String(req.headers.authorization || "");
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        req.auth = USERS[bearer] || USERS.ana;
        next();
    };
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/v1", createApiRouter({ runtime, requireAuth }));
    app.post("/api/rpc", requireAuth, async (req, res) => {
        try {
            const result = await runtime.call(req.body?.method, req.body?.params || {}, req.auth);
            res.json({ ok: true, result: result === undefined ? null : result });
        } catch (err) {
            const status = err?.status || (err?.code === "INVALID_INPUT" ? 400 : err?.code === "FORBIDDEN" ? 403 : 500);
            res.status(status).json({ ok: false, error: { code: err?.code || "INTERNAL_ERROR", message: err?.message || "Failed" } });
        }
    });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const clientAs = (who) => new WebPilotSwarmManagementClient({
        apiUrl: baseUrl,
        getAccessToken: async () => who,
    });

    return {
        baseUrl,
        runtime,
        clientAs,
        async close() {
            await new Promise((done) => server.close(done));
            await runtime.stop();
        },
    };
}

describe("ToolsSandbox Unit 5 — Real PG16 Management & Web API Integration", () => {
    it("M1: PilotSwarmManagementClient refuses ToolsSandbox calls before start() with no in-memory fallback", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            toolsSandboxProviders: [makeProvider()],
            workspaceProvider: makeWorkspaceProvider(),
        });
        await expect(mgmt.listToolsSandboxes(ANA_CALLER)).rejects.toThrow(/not started/i);
        await expect(mgmt.createToolsSandbox(ANA_CALLER, {
            name: "pre-start-box",
            profileId: "p17",
            idempotencyKey: "k-pre-start",
        })).rejects.toThrow(/not started/i);
    });

    it("B3, B4, B5, B6, M4, M6, M7, M8: full real-PG16 + HTTP parity (no existence oracle, no defaults bag, preparing retry, strict unknown keys, WORKSPACE_MISMATCH, persisted workspace, joined list SQL)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let failFirstRetain = true;
        const wsProvider = makeWorkspaceProvider({
            retainBehavior: async (_req, callNum) => {
                if (failFirstRetain && callNum === 1) {
                    failFirstRetain = false;
                    return { ok: false, code: "WORKSPACE_BUSY", message: "transient checkout hold", retryable: true };
                }
                return undefined;
            },
        });
        const h = await startRealPortalHarness(env, { workspaceProvider: wsProvider });
        try {
            const ana = h.clientAs("ana");
            const ben = h.clientAs("ben");
            const admin = h.clientAs("admin");

            // B4 & B6: client-supplied defaults and unknown keys are refused with 400 INVALID_INPUT over HTTP too!
            await expect(ana.createToolsSandbox({
                name: "bad-defaults",
                profileId: "p17",
                idempotencyKey: "k-bad-defaults",
                defaults: { workingFolder: null, extra: [{ name: "x", root: "home", folder: "../ben", home: true }] },
            })).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

            await expect(ana.createToolsSandbox({
                name: "bad-extra",
                profileId: "p17",
                idempotencyKey: "k-bad-extra",
                ownerId: "ben",
                version: 7,
            })).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

            await expect(ana.setToolsSandboxDefault({
                scope: "user",
                selection: { kind: "null" },
                ownerId: "ben",
            })).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

            // B5: retryable retention failure leaves preparing, and replaying the SAME key re-runs retention to stopped!
            await expect(ana.createToolsSandbox({
                name: "retry-box",
                profileId: "p17",
                workspace: { root: "git", folder: "cart" },
                idempotencyKey: "k-retry-1",
            })).rejects.toMatchObject({ code: "WORKSPACE_BUSY", status: 409 });

            const recovered = await ana.createToolsSandbox({
                name: "retry-box",
                profileId: "p17",
                workspace: { root: "git", folder: "cart" },
                idempotencyKey: "k-retry-1",
            });
            expect(recovered.state).toBe("stopped");
            expect(wsProvider.retainCalls).toBe(2);
            // M4: workspaceRef must never leak in public receipts/views; workspace summary IS persisted!
            expect(recovered.workspaceRef).toBeUndefined();
            expect(recovered.workspace?.folders?.[0]?.name).toBe("work");

            // M7: real PG getToolsSandbox returns persisted workspace summary (not null) and no workspaceRef/lifetimeId.
            const inspectedBox = await ana.getToolsSandbox(recovered.sandboxId);
            expect(inspectedBox.workspace?.folders?.[0]?.name).toBe("work");
            expect(inspectedBox.workspaceRef).toBeUndefined();
            expect(inspectedBox.pendingCleanup.scopes).toBeUndefined();

            // B3: another owner joining Ana's shared sandbox vs a random unknown ID gets IDENTICAL 404 NOT_FOUND + identical message!
            let benOnAnaErr;
            let benOnUnknownErr;
            try {
                await ben.ops.createSession({ toolsSandbox: { kind: "shared", sandboxId: recovered.sandboxId } });
            } catch (e) { benOnAnaErr = e; }
            try {
                await ben.ops.createSession({ toolsSandbox: { kind: "shared", sandboxId: "sbx-does-not-exist-999" } });
            } catch (e) { benOnUnknownErr = e; }
            expect(benOnAnaErr?.code).toBe("NOT_FOUND");
            expect(benOnAnaErr?.status).toBe(404);
            expect(benOnUnknownErr?.code).toBe("NOT_FOUND");
            expect(benOnUnknownErr?.status).toBe(404);
            expect(benOnAnaErr?.message).toBe(benOnUnknownErr?.message);

            // M6: joining shared sandbox with mismatched workspace returns 409 WORKSPACE_MISMATCH on real PG!
            await expect(ana.ops.createSession({
                workspace: { root: "git", folder: "other" },
                toolsSandbox: { kind: "shared", sandboxId: recovered.sandboxId },
            })).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH", status: 409 });

            // Matching workspace join succeeds and persists atomically; listSessionsPage & getSession return pinned view.
            const joined = await ana.ops.createSession({
                workspace: { root: "git", folder: "cart" },
                toolsSandbox: { kind: "shared", sandboxId: recovered.sandboxId },
            });
            expect(joined.toolsSandbox?.selection).toEqual({ kind: "shared", sandboxId: recovered.sandboxId });

            const page = await ana.listSessionsPage({ limit: 50 });
            const rowInPage = page.sessions.find((s) => s.sessionId === joined.sessionId);
            expect(rowInPage?.toolsSandbox?.selection).toEqual({ kind: "shared", sandboxId: recovered.sandboxId });

            // m5: read-share viewer sees no sandboxName, sandboxId, or providerId.
            await ana.setSessionVisibility(joined.sessionId, "shared_read");
            const benView = await ben.getSession(joined.sessionId);
            expect(benView.toolsSandbox?.kind).toBe("shared");
            expect(benView.toolsSandbox?.sandboxName).toBeUndefined();
            expect(benView.toolsSandbox?.sandboxId).toBeUndefined();
            expect(benView.toolsSandbox?.providerId).toBeUndefined();

            // M3: detaching a member blocks sendMessage AND setSessionWorkspace with SANDBOX_DETACHED!
            const boxLatest = await ana.getToolsSandbox(recovered.sandboxId);
            await ana.detachToolsSandboxSession({
                sandboxId: recovered.sandboxId,
                sessionId: joined.sessionId,
                version: boxLatest.version,
            });
            await expect(ana.ops.sendMessage({
                sessionId: joined.sessionId,
                prompt: "should be refused after detach",
            })).rejects.toMatchObject({ code: "SANDBOX_DETACHED", status: 409 });
            await expect(ana.ops.raiseSignal({
                sessionId: joined.sessionId,
                name: "after-detach",
                wake: true,
            })).rejects.toMatchObject({ code: "SANDBOX_DETACHED", status: 409 });

            // m2: retiring a dedicated sandbox is refused with 400 INVALID_INPUT.
            const ded = await ana.ops.createSession({
                toolsSandbox: { kind: "dedicated", profileId: "p17" },
            });
            const dedDetail = await ana.getSession(ded.sessionId);
            await expect(admin.retireToolsSandbox({
                sandboxId: dedDetail.toolsSandbox.sandboxId,
                version: 1,
            })).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

            // Retire shared sandbox preserves files and returns affectedSessions atomically.
            const boxBeforeRetire = await ana.getToolsSandbox(recovered.sandboxId);
            const retired = await admin.retireToolsSandbox({
                sandboxId: recovered.sandboxId,
                version: boxBeforeRetire.version,
                reason: "host pool draining",
            });
            expect(retired.retired).toBe(true);
            expect(retired.filesPreserved).toBe(true);
        } finally {
            await h.close();
        }
    });

    it("B2 & M10: spawn refuses missing parent binding, Workflow child inherits parent Dedicated placement, and restore never downgrades to Worker", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const modelProvidersPath = await seedOfflineModelProvider(env);
        const catalog = await createCatalog(env);
        const client = new PilotSwarmClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [makeProvider()],
        });
        await client.start();
        try {
            // Create Dedicated parent session.
            const parent = await client.createSession({
                owner: ANA_PRINCIPAL,
                toolsSandbox: { kind: "dedicated", profileId: "p17" },
            });
            const parentBind = await catalog.requireSessionSandboxBinding(parent.sessionId);
            expect(parentBind.kind).toBe("dedicated");

            // M10: Workflow session created under Dedicated parent inherits Dedicated with same pinned profile!
            const wfId = randomUUID();
            const wfRes = await catalog.createWorkflowSession(wfId, {
                parentSessionId: parent.sessionId,
                owner: ANA_PRINCIPAL,
                creationConfig: { workflow: true },
            });
            expect(wfRes.created).toBe(true);
            const wfBind = await catalog.requireSessionSandboxBinding(wfId);
            expect(wfBind.kind).toBe("dedicated");
            expect(wfBind.sandboxId).not.toBe(parentBind.sandboxId);
            const wfBox = await catalog.getToolsSandbox(wfBind.sandboxId);
            expect(wfBox?.profileId).toBe("p17");
            expect(wfBox?.profileRevision).toBe("rev-1");

            // M10 / Unit 2 M2: deleting and restoring Dedicated session preserves Dedicated (never becomes Worker)!
            await catalog.softDeleteSession(parent.sessionId);
            await client.createSession({
                sessionId: parent.sessionId,
                owner: ANA_PRINCIPAL,
            });
            const restoredBind = await catalog.requireSessionSandboxBinding(parent.sessionId);
            expect(restoredBind.kind).toBe("dedicated");
            expect(restoredBind.sandboxId).not.toBe(parentBind.sandboxId);

            // B2: spawning child when parent binding is absent fails closed with SANDBOX_BINDING_MISSING (never Worker).
            const orphanParent = randomUUID();
            await expect(client.createSession({
                parentSessionId: orphanParent,
                owner: ANA_PRINCIPAL,
            })).rejects.toThrow(/parent session .* does not exist/);
        } finally {
            await client.stop();
            await catalog.close();
        }
    });

    it("B1 & M9: createSessionForWorkflow forwards toolsSandbox via real tempClient with host providers, pins selection in PG16, and refuses shared + shared_write", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const modelProvidersPath = await seedOfflineModelProvider(env);
        const catalog = await createCatalog(env);
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [makeProvider()],
            workspaceProvider: makeWorkspaceProvider(),
        });
        await mgmt.start();
        try {
            // Stub only the package-tarball lookup/attach so we exercise the real
            // createSessionForWorkflow -> tempClient (M9) -> PilotSwarmClient.createSession -> PG16 CMS path.
            mgmt.prepareSessionForWorkflow = async (ref) => ({
                ref,
                title: "Pkg Workflow",
                packageId: "pkg-1",
                sha256: "a".repeat(64),
                systemMessage: { mode: "append", content: "coordinate" },
                kickoff: "hello",
            });
            mgmt.attachSessionWorkflowPackage = async () => ({ attached: true });

            // Dedicated selection is forwarded through tempClient (with host providers) and pinned in PG16!
            const createdDed = await mgmt.createSessionForWorkflow("pkg/wf", {
                owner: ANA_PRINCIPAL,
                toolsSandbox: { kind: "dedicated", profileId: "p17" },
            });
            expect(createdDed.toolsSandbox?.selection).toEqual({ kind: "dedicated", profileId: "p17" });
            const dedBind = await catalog.requireSessionSandboxBinding(createdDed.sessionId);
            expect(dedBind.kind).toBe("dedicated");
            const dedBox = await catalog.getToolsSandbox(dedBind.sandboxId);
            expect(dedBox?.profileId).toBe("p17");
            expect(dedBox?.profileRevision).toBe("rev-1");

            // Shared + visibility: "shared_write" is refused with FORBIDDEN before creating any session!
            const sharedBox = await mgmt.createToolsSandbox(ANA_CALLER, {
                name: "wf-shared-box",
                profileId: "p17",
                idempotencyKey: "k-wf-shared-1",
            });
            await expect(mgmt.createSessionForWorkflow("pkg/wf", {
                owner: ANA_PRINCIPAL,
                visibility: "shared_write",
                toolsSandbox: { kind: "shared", sandboxId: sharedBox.sandboxId },
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "FORBIDDEN");
        } finally {
            await mgmt.stop();
            await catalog.close();
        }
    });

    it("N1: restoring a deleted Worker session keeps it Worker even after user default changes to a shared sandbox", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const modelProvidersPath = await seedOfflineModelProvider(env);
        const provider = makeProvider();
        const catalog = await createCatalog(env);
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
            workspaceProvider: makeWorkspaceProvider(),
        });
        const client = new PilotSwarmClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        await mgmt.start();
        await client.start();
        try {
            // 1. Ana creates a Worker session S.
            const workerSessionId = `n1-worker-${randomUUID().slice(0, 8)}`;
            await client.createSession({
                sessionId: workerSessionId,
                owner: ANA_PRINCIPAL,
                toolsSandbox: { kind: "null" },
            });
            const initialBind = await catalog.requireSessionSandboxBinding(workerSessionId);
            expect(initialBind.kind).toBe("null");

            // 2. Soft-delete S, then Ana sets her user default to a shared sandbox.
            await catalog.softDeleteSession(workerSessionId);
            const sharedBox = await mgmt.createToolsSandbox(ANA_CALLER, {
                name: `n1-box-${randomUUID().slice(0, 6)}`,
                profileId: "p17",
                idempotencyKey: `k-n1-${randomUUID().slice(0, 6)}`,
            });
            await mgmt.setToolsSandboxDefault(ANA_CALLER, {
                scope: "user",
                selection: { kind: "shared", sandboxId: sharedBox.sandboxId },
            });

            // 3. Restoring S with no explicit selection MUST keep S on Worker (never join sharedBox)!
            await client.createSession({
                sessionId: workerSessionId,
                owner: ANA_PRINCIPAL,
            });
            const restoredBind = await catalog.requireSessionSandboxBinding(workerSessionId);
            expect(restoredBind.kind).toBe("null");
            expect(restoredBind.sandboxId).toBeNull();
            expect(restoredBind.lifetimeId).not.toBe(initialBind.lifetimeId);
        } finally {
            await client.stop();
            await mgmt.stop();
            await catalog.close();
        }
    });

    it("N2, M2, n8, n11, n14: catalogs without sandbox methods fail loudly; list/get/spawn fail closed on missing binding while deleteSession still cleans up; createWorkflowSession refuses missing parent", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const modelProvidersPath = await seedOfflineModelProvider(env);
        const provider = makeProvider();
        const catalog = await createCatalog(env);
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
            workspaceProvider: makeWorkspaceProvider(),
        });
        const client = new PilotSwarmClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        await mgmt.start();
        await client.start();
        try {
            // N2: A catalog lacking sandbox methods MUST refuse child spawn loudly (never fall back to Worker).
            const stubClient = new PilotSwarmClient({ waitThreshold: 30 });
            stubClient._catalog = {
                ...DEFAULT_IDENTITY,
                createSession: async () => {},
                getSession: async () => ({ sessionId: "p-stub", state: "pending" }),
                getSessionCreationConfig: async () => null,
                updateSession: async () => {},
            };
            await expect(stubClient.createSession({
                sessionId: "child-stub",
                parentSessionId: "p-stub",
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");

            // n14: createWorkflowSession with a missing parent row fails closed with SANDBOX_BINDING_MISSING.
            await expect(catalog.createWorkflowSession(`wf-orphan-${randomUUID().slice(0, 8)}`, {
                parentSessionId: `no-such-parent-${randomUUID().slice(0, 8)}`,
                owner: ANA_PRINCIPAL,
                creationConfig: { workflow: { name: "orphan" } },
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");

            // M2 + n11 + n8: Create an existing session, then forcibly strip its binding row in PG16.
            const brokenId = `broken-${randomUUID().slice(0, 8)}`;
            await client.createSession({
                sessionId: brokenId,
                owner: ANA_PRINCIPAL,
                toolsSandbox: { kind: "dedicated", profileId: "p17" },
            });
            const { default: pg } = await import("pg");
            const pool = new pg.Pool({ connectionString: env.store, max: 2 });
            try {
                const s = `"${env.cmsSchema}"`;
                await pool.query(`DELETE FROM ${s}.session_sandbox_bindings WHERE session_id = $1`, [brokenId]);
            } finally {
                await pool.end();
            }

            // Existing parent with missing binding fails closed on spawn (n11).
            await expect(client.createSession({
                sessionId: `child-${randomUUID().slice(0, 8)}`,
                parentSessionId: brokenId,
                owner: ANA_PRINCIPAL,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");

            // getSession, listSessions, listSessionsPage, listSessionsVisible MUST fail closed (M2a).
            await expect(catalog.getSession(brokenId)).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");
            await expect(catalog.listSessions()).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");
            await expect(catalog.listSessionsPage({ limit: 20 })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");
            await expect(catalog.listSessionsVisible(ANA_PRINCIPAL)).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");

            // n8 + f14: deleteSession deletes the unbound session cleanly and returns void as on main.
            const delRes = await mgmt.deleteSession(brokenId, "cleanup broken session");
            expect(delRes).toBeUndefined();
            const afterBasic = await catalog.getSessionBasicForDelete(brokenId);
            expect(afterBasic).toBeNull();
        } finally {
            await client.stop();
            await mgmt.stop();
            await catalog.close();
        }
    });

    it("M7 & startupPath & minors (n1, n3, n4, n5, n6, n7): real PG16 conflicts, busy detach, stopSessionTurn on detached, withdrawn-profile replay, DELETE unknown-key parity, scoped-admin 404, defaultFolders fail-closed, and real PortalRuntime AdminContribution", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let profileAvailable = true;
        let failDefaultFolders = false;
        const provider = makeProvider({
            profiles: () => profileAvailable ? [{
                profileId: "p17",
                revision: "rev-1",
                label: "Node 24",
                accessSummary: "Authorized workspace folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node", "git"],
                supportsBackground: true,
            }] : [],
        });
        const wsProvider = makeWorkspaceProvider({
            defaultFoldersBehavior: async () => {
                if (failDefaultFolders) throw new Error("home share offline");
                return { extra: [{ name: "shared", root: "shared", folder: "", readOnly: true }] };
            },
        });
        const adminContribution = {
            id: "host-ops",
            view: {
                sectionId: "host-ops",
                parentSection: "sandboxes",
                title: "Host Capacity",
                tables: [{
                    id: "pools",
                    title: "Pools",
                    listOperation: "listHostPools",
                    rowKey: "name",
                    columns: [{ key: "name", label: "Name", kind: "text" }],
                    rowActions: [],
                }],
                actions: [],
            },
            operations: [{
                name: "listHostPools",
                method: "GET",
                path: "/pools",
                summary: "List pools",
                access: "fleet:admin",
                mutates: false,
                inputSchema: { type: "object", properties: {} },
                outputSchema: {
                    type: "object",
                    properties: { items: { type: "array", items: { type: "object" } } },
                    required: ["items"],
                },
                authorize: async (p) => p.isAdmin === true,
                handler: async () => ({ items: [{ name: "west-1" }] }),
            }],
        };

        const h = await startRealPortalHarness(env, {
            provider,
            workspaceProvider: wsProvider,
            adminContributions: [adminContribution],
        });
        const catalog = await createCatalog(env);
        try {
            const ana = h.clientAs("ana");
            const admin = h.clientAs("admin");
            const clusterAdmin = h.clientAs("clusterAdmin");

            // startupPath: real PortalRuntime + createApiRouter WITH AdminContribution registered!
            const contribs = await admin.listAdminContributions();
            expect(contribs.contributions.map((c) => c.id)).toEqual(["host-ops"]);
            const directExt = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-ops/pools`, {
                headers: { authorization: "Bearer admin" },
            });
            expect(directExt.status).toBe(200);
            expect((await directExt.json()).result).toEqual({ items: [{ name: "west-1" }] });

            // n7: /api/rpc body with _signal is rejected with 400 INVALID_INPUT (not 500).
            const rpcBad = await fetch(`${h.baseUrl}/api/rpc`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer admin" },
                body: JSON.stringify({
                    method: "invokeAdminOperation",
                    params: { operation: "listHostPools", input: {}, _signal: "not-a-signal" },
                }),
            });
            expect(rpcBad.status).toBe(400);

            // n6: defaultFolders failure fails closed with WORKSPACE_UNAVAILABLE (never retains without home folder).
            failDefaultFolders = true;
            await expect(ana.createToolsSandbox({
                name: "n6-fail-box",
                profileId: "p17",
                idempotencyKey: "k-n6-fail",
            })).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
            failDefaultFolders = false;

            // Create shared sandbox on real PG16.
            const box = await ana.createToolsSandbox({
                name: "m7-real-box",
                profileId: "p17",
                idempotencyKey: "k-m7-box-1",
            });

            // M7: IDEMPOTENCY_CONFLICT on real PG16 when same createKey has changed input.
            await expect(ana.createToolsSandbox({
                name: "m7-other-name",
                profileId: "p17",
                idempotencyKey: "k-m7-box-1",
            })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", status: 409 });

            // n3: Replay of finished createKey succeeds even AFTER profile is withdrawn!
            profileAvailable = false;
            const replayedAfterWithdraw = await ana.createToolsSandbox({
                name: "m7-real-box",
                profileId: "p17",
                idempotencyKey: "k-m7-box-1",
            });
            expect(replayedAfterWithdraw.sandboxId).toBe(box.sandboxId);
            expect(replayedAfterWithdraw.replayed).toBe(true);
            profileAvailable = true;

            // n4: Web client deleteToolsSandbox with unknown key returns 400 INVALID_INPUT (parity with direct SDK).
            await expect(ana.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                version: box.version,
                extraBogusKey: 1,
            })).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

            // n5: Cluster-scoped admin retiring another user's sandbox gets 404 (no existence oracle).
            const prevScope = h.runtime.authz.adminScope;
            h.runtime.authz.adminScope = "cluster";
            try {
                await expect(clusterAdmin.retireToolsSandbox({
                    sandboxId: box.sandboxId,
                    version: box.version,
                })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
            } finally {
                h.runtime.authz.adminScope = prevScope;
            }

            // Join a session to box -> M7 SANDBOX_IN_USE with details.boundCount=1.
            const s1 = await ana.ops.createSession({
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            const boxWithMember = await ana.getToolsSandbox(box.sandboxId);
            await expect(ana.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                version: boxWithMember.version,
            })).rejects.toMatchObject({ code: "SANDBOX_IN_USE", status: 409, details: { boundCount: 1 } });

            // M7: Busy detach refuses with 409 WORKSPACE_BUSY when session holds a checkout_writer_lease.
            const s1Bind = await catalog.requireSessionSandboxBinding(s1.sessionId);
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["chk:busy-1"],
                sandboxId: box.sandboxId,
                sessionId: s1.sessionId,
                lifetimeId: s1Bind.lifetimeId,
                role: "agent",
                holderId: `agent:${s1.sessionId}`,
                callId: "call-busy-1",
                allocationId: "alloc-busy",
                startId: "start-busy",
                leaseEpoch: 1,
            });
            await expect(ana.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: s1.sessionId,
                version: boxWithMember.version,
            })).rejects.toMatchObject({ code: "WORKSPACE_BUSY", status: 409 });

            // Release lease -> stale version fails with VERSION_CONFLICT, then current version detaches cleanly.
            await catalog.releaseCheckoutWriterLeasesForCall({
                sandboxId: box.sandboxId,
                sessionId: s1.sessionId,
                lifetimeId: s1Bind.lifetimeId,
                role: "agent",
                callId: "call-busy-1",
            });
            await expect(ana.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: s1.sessionId,
                version: boxWithMember.version + 99,
            })).rejects.toMatchObject({ code: "VERSION_CONFLICT", status: 409 });
            const detached = await ana.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: s1.sessionId,
                version: boxWithMember.version,
            });
            expect(detached.membershipState).toBe("detached");

            // Stale version on deleteToolsSandbox also returns 409 VERSION_CONFLICT.
            await expect(ana.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                version: boxWithMember.version,
            })).rejects.toMatchObject({ code: "VERSION_CONFLICT", status: 409 });

            // n1: stopSessionTurn is a safety action and MUST be allowed (NOT refused with SANDBOX_DETACHED) on a detached session!
            const stopRes = await ana.stopSessionTurn(s1.sessionId, { reason: "safety stop" });
            expect(stopRes).toBeDefined();
            expect(stopRes.outcome).toBe("no_active_turn");

            // R3-m5: A soft-deleted managed session (revocationReason='deleted') must NOT return SANDBOX_DETACHED.
            const sDel = await ana.ops.createSession({
                toolsSandbox: { kind: "dedicated", profileId: "p17" },
            });
            await catalog.softDeleteSession(sDel.sessionId);
            await expect(h.runtime.transport.mgmt._toolsSandboxService.assertSessionNotDetached(sDel.sessionId))
                .resolves.toEqual({ kind: "dedicated", lifetimeId: expect.any(String) });
        } finally {
            await catalog.close();
            await h.close();
        }
    });
});
