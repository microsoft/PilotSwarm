// Playwright E2E spec for ToolsSandbox portal surfaces (Unit 6b):
//   - Runs the browser against the REAL PortalRuntime + REAL createApiRouter +
//     REAL AdminContributionRegistry + REAL ToolsSandboxManagementService +
//     REAL SupervisedProcessToolsSandboxProvider (NB1, NB4, B1)
//   - Worker-only deployment (no provider, no host contribution, auth disabled):
//     real GET /api/v1/bootstrap returns 200, portal loads cleanly, zero sandbox
//     requests on New session and Admin open, Sandboxes hidden, Worker details unchanged
//   - Ana scenario steps 1-7
//   - Declarative host AdminContribution: table, M8 boolean=false default, m9 action label & confirm
//   - Transcript scroll position preserved across Admin round-trip & dialog cancel
//   - Desktop (1440x900) and phone (390x844, vertical list, >=44px targets, >=16px inputs)
//     in both workspace-dark and github-light themes
import { test, expect } from "@playwright/test";
import http from "node:http";
import express from "express";
import { mkdirSync } from "node:fs";
import path from "node:path";

import {
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxWorkspaceRevision,
    validateToolsSandboxWorkspace,
} from "pilotswarm-sdk";
import { refuseGoneToolsSandboxDefault } from "../../../../sdk/dist/tools-sandbox.js";
import { InMemoryToolsSandboxManagementStore } from "../../../../sdk/test/helpers/in-memory-tools-sandbox-store.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../../../../sdk/test/helpers/supervised-process-tools-sandbox.mjs";
import { createApiRouter } from "../../api/router.js";
import { createNoAuthUnknownPrincipal } from "../../auth/index.js";
import { PortalRuntime, portalRuntimeOptions } from "../../runtime.js";
import { startStubServer } from "./stub-server.mjs";
import { collectPageErrors } from "./page-errors.mjs";

const ANA = {
    provider: "entra",
    subject: "ana-subj",
    displayName: "Ana",
    isAdmin: true,
    adminScope: "all",
    roles: ["admin"],
};

const BEN = {
    provider: "entra",
    subject: "ben-subj",
    displayName: "Ben",
    isAdmin: false,
    adminScope: "none",
    roles: ["user"],
};

/** With `windows`, there is also a profile that says it runs on Windows. */
function makeProcessProvider({ windows = false } = {}) {
    const provider = new SupervisedProcessToolsSandboxProvider({
        id: "supervised-process",
        profiles: [
            {
                profileId: "proc-node24",
                revision: "r1",
                label: "Build West · Node 24",
                accessSummary: "Authorized workspace folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node", "git"],
                supportsBackground: true,
                whenToChoose: "For builds and tests in a repository.",
                whatToExpect: ["The first command takes about 5 seconds.", "Your folders stay. Everything else is gone after a stop."],
            },
            {
                profileId: "proc-py313",
                revision: "r2",
                label: "Python 3.13",
                accessSummary: "Workspace read-write",
                modes: ["dedicated"],
                available: true,
                programs: ["python3"],
                supportsBackground: false,
            },
            ...(windows ? [{
                profileId: "win-dev",
                revision: "r1",
                label: "Windows Dev",
                accessSummary: "Your Windows folder",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["pwsh"],
                supportsBackground: true,
            }] : []),
        ],
    });
    if (windows) {
        const capabilities = provider.getExecutorCapabilities.bind(provider);
        provider.getExecutorCapabilities = async (req) => ({
            ...await capabilities(req), sandboxOs: req.profileId === "win-dev" ? "windows" : "linux",
        });
    }
    return provider;
}

function buildContractWorkspace(sandboxId, relativePath = "cart") {
    const folders = [
        {
            name: "work",
            sourceRef: `src-work-${sandboxId}`,
            checkoutRef: `chk-${sandboxId}`,
            readOnly: false,
            required: true,
        },
        {
            name: "git-objects-cart",
            sourceRef: `src-git-${sandboxId}`,
            checkoutRef: null,
            readOnly: true,
            required: true,
        },
    ];
    return validateToolsSandboxWorkspace({
        workspaceRef: `ws-${sandboxId}`,
        revision: computeToolsSandboxWorkspaceRevision({ folders }),
        folders,
        workingDirectory: { folder: "work", relativePath },
    });
}

/** `windowsFolder`: whether the person has a Windows folder. Null: the provider names no default folders. */
function makeContractWorkspaceProvider({ windowsFolder = null } = {}) {
    const retained = new Map();
    return {
        ...(windowsFolder === null ? {} : {
            async defaultFolders({ target }) {
                if (target?.sandboxOs !== "windows") return null;
                if (windowsFolder) return { home: { name: "home", root: "win", folder: "ana/trial1" } };
                throw Object.assign(new Error("No Windows folder is set up for this account. Ask the operator."), { code: "WORKSPACE_FORBIDDEN" });
            },
        }),
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox({ target }) {
            const ws = retained.get(target.sandboxId) || buildContractWorkspace(target.sandboxId, "cart");
            return { ok: true, workspace: ws };
        },
        async retainForSandbox({ sandboxId, workspace }) {
            const rel = typeof workspace?.folder === "string" && workspace.folder.trim()
                ? workspace.folder.trim()
                : "cart";
            const ws = buildContractWorkspace(sandboxId, rel);
            retained.set(sandboxId, ws);
            return { ok: true, workspaceRef: ws.workspaceRef, workspace: ws };
        },
        async releaseSandbox({ sandboxId }) {
            retained.delete(sandboxId);
            return { ok: true };
        },
    };
}

function makeTestHostContribution() {
    const destinations = [
        {
            destId: "dest-west",
            name: "Build West",
            region: "westus3",
            status: "ready",
            capacity: 8,
            updatedAt: "2026-12-16T08:00:00.000Z",
        },
    ];
    return {
        id: "host-fixture",
        view: {
            sectionId: "destinations",
            parentSection: "sandboxes",
            title: "Destinations",
            tables: [
                {
                    id: "dest-list",
                    title: "Attached destinations",
                    listOperation: "listFixtureDestinations",
                    rowKey: "destId",
                    columns: [
                        { key: "name", label: "Name", kind: "text" },
                        { key: "region", label: "Region", kind: "text" },
                        { key: "status", label: "Status", kind: "badge" },
                        { key: "capacity", label: "Capacity", kind: "count" },
                    ],
                    rowActions: ["validateFixtureDestination"],
                },
            ],
            actions: [
                {
                    id: "attachFixtureDestination",
                    label: "Attach destination",
                    operation: "attachFixtureDestination",
                    scope: "section",
                    confirmMessage: "Validate and register this destination for new sandboxes?",
                    fields: [
                        { key: "name", label: "Display name", kind: "text", required: true },
                        { key: "region", label: "Region", kind: "select", required: true, optionsFromOperation: "listFixtureRegions" },
                        { key: "capacity", label: "Capacity limit", kind: "number", required: true },
                        { key: "enabled", label: "Accept new sessions", kind: "boolean" },
                    ],
                },
                {
                    id: "validateFixtureDestination",
                    label: "Validate",
                    operation: "validateFixtureDestination",
                    scope: "row",
                    fields: [],
                },
            ],
        },
        operations: [
            {
                name: "listFixtureDestinations",
                method: "GET",
                path: "/destinations",
                summary: "List attached destinations.",
                access: "fleet:admin",
                mutates: false,
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destinations"],
                    properties: { destinations: { type: "array", items: { type: "object" } } },
                },
                authorize: () => true,
                handler: async () => ({ destinations: destinations.map((d) => ({ ...d })) }),
            },
            {
                name: "listFixtureRegions",
                method: "GET",
                path: "/regions",
                summary: "List regions.",
                access: "fleet:admin",
                mutates: false,
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["regions"],
                    properties: { regions: { type: "array", items: { type: "string" } } },
                },
                authorize: () => true,
                handler: async () => ({ regions: ["westus3", "eastus2", "northeurope"] }),
            },
            {
                name: "attachFixtureDestination",
                method: "POST",
                path: "/destinations",
                params: { name: { in: "body" }, region: { in: "body" }, capacity: { in: "body" }, enabled: { in: "body" } },
                summary: "Attach a destination.",
                access: "fleet:admin",
                mutates: true,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["name", "region", "capacity"],
                    properties: {
                        name: { type: "string", minLength: 1 },
                        region: { type: "string", minLength: 1 },
                        capacity: { type: "number", minimum: 1 },
                        enabled: { type: "boolean" },
                    },
                },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destId", "name"],
                    properties: { destId: { type: "string" }, name: { type: "string" } },
                },
                authorize: () => true,
                handler: async (_principal, input) => {
                    const entry = {
                        destId: `dest-${destinations.length + 1}`,
                        name: input.name,
                        region: input.region,
                        status: input.enabled === true ? "ready" : "paused",
                        capacity: input.capacity,
                        updatedAt: "2026-12-16T08:15:00.000Z",
                    };
                    destinations.push(entry);
                    return { destId: entry.destId, name: entry.name };
                },
            },
            {
                name: "validateFixtureDestination",
                method: "POST",
                path: "/destinations/validate",
                params: { destId: { in: "body" } },
                summary: "Validate an attached destination.",
                access: "fleet:admin",
                mutates: true,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destId"],
                    properties: { destId: { type: "string", minLength: 1 } },
                },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destId", "status"],
                    properties: { destId: { type: "string" }, status: { type: "string" } },
                },
                authorize: () => true,
                handler: async (_principal, input) => {
                    const found = destinations.find((d) => d.destId === input.destId);
                    if (found) found.status = "verified";
                    return { destId: input.destId, status: "verified" };
                },
            },
        ],
    };
}

/**
 * Starts an HTTP server mounting the REAL `createApiRouter` backed by a REAL
 * `PortalRuntime` (created via `portalRuntimeOptions` with its real
 * `NodeSdkTransport`, real `PilotSwarmManagementClient`, and real
 * `AdminContributionRegistry` — zero stubbed registry or hand-written bootstrap).
 * Static SPA assets and transcript fixtures come from `startStubServer`.
 */
async function startRealPortalRuntimeHarness({
    themeId = "workspace-dark",
    admin = true,
    withManagedProvider = true,
    withContribution = false,
    authDisabled = false,
    windowsFolder = null,
} = {}) {
    const assetStub = await startStubServer(0, { sessionCount: 3, transcriptTurns: 24, admin, themeId });
    const processProvider = withManagedProvider ? makeProcessProvider({ windows: windowsFolder !== null }) : null;
    const workspaceProvider = makeContractWorkspaceProvider({ windowsFolder });
    const adminContributions = withContribution ? [makeTestHostContribution()] : [];

    // Construct REAL PortalRuntime through the real startup option builder.
    const runtime = new PortalRuntime(portalRuntimeOptions({ store: "sqlite::memory:" }, "remote", {
        ...(withManagedProvider || withContribution
            ? {
                hostExtensions: {
                    ...(processProvider ? { toolsSandboxProviders: [processProvider] } : {}),
                    ...(adminContributions.length > 0 ? { adminContributions } : {}),
                },
            }
            : {}),
        workspaceProvider,
    }));
    runtime.started = true;
    runtime.authz = { ...runtime.authz, enforce: !authDisabled };

    // Build the REAL ToolsSandboxManagementService around the runtime's OWN real AdminContributionRegistry.
    const providerRegistry = new ToolsSandboxProviderRegistry();
    if (processProvider) providerRegistry.register(processProvider);
    const store = new InMemoryToolsSandboxManagementStore();
    const realAdminRegistry = runtime.transport.mgmt.getAdminContributionRegistry();
    const service = new ToolsSandboxManagementService({
        store,
        providerRegistry,
        workspaceProvider,
        adminRegistry: realAdminRegistry,
    });

    if (withManagedProvider) {
        // Seed another owner's named sandbox to verify strict ownership isolation.
        await service.createToolsSandbox(BEN, {
            name: "ben-private-box",
            profileId: "proc-node24",
            workspace: { root: "git", folder: "secret-repo" },
            idempotencyKey: "ben-seed-key",
        });
    }

    const baseSessionsResp = await fetch(`http://127.0.0.1:${assetStub.port}/api/v1/management/sessions`).then((r) => r.json());
    const baseSessions = (baseSessionsResp.result?.sessions || []).map((row) => ({
        ...row,
        toolsSandbox: {
            selection: { kind: "null" },
            kind: "null",
            sandboxId: null,
            sandboxName: null,
            profileId: null,
            profileRevision: null,
            computeState: null,
            membershipState: "active",
        },
    }));
    const baseEventsResp = await fetch(`http://127.0.0.1:${assetStub.port}/api/v1/sessions/${baseSessions[0].sessionId}/events`).then((r) => r.json());
    const baseEvents = baseEventsResp.result || [];

    const createdSessions = [];
    let sessionSeq = 0;
    let profileSettings = { themeId };
    const requests = [];

    const allSessions = () => [...createdSessions, ...baseSessions];

    // Wire in-memory session & model backing onto the real transport (keeping the real AdminContributionRegistry intact!).
    runtime.transport.getWorkerCount = () => 1;
    runtime.transport.getLogConfig = () => ({ available: false, availabilityReason: "e2e" });
    runtime.transport.getDefaultModel = () => "copilot-shared:claude-sonnet-5";
    runtime.transport.getModelsByProvider = () => [{
        providerId: "copilot-shared",
        type: "github-copilot",
        models: [{ qualifiedName: "copilot-shared:claude-sonnet-5", providerId: "copilot-shared", modelName: "claude-sonnet-5" }],
    }];
    runtime.transport.listModels = async () => [{
        qualifiedName: "copilot-shared:claude-sonnet-5",
        providerId: "copilot-shared",
        modelName: "claude-sonnet-5",
    }];
    runtime.transport.listCreatableAgents = async () => [{ name: "builder", title: "Builder", description: "Builds and tests code" }];
    runtime.transport.listCreatableWorkflows = async () => [];
    runtime.transport.getSessionCreationPolicy = () => ({ creation: { allowGeneric: true } });
    runtime.transport.getWorkflowCapabilities = async () => ({ schema: 1, enabled: true });
    runtime.transport.getSessionEvents = async () => baseEvents;
    runtime.transport.getSessionEventsBefore = async () => [];
    runtime.transport.getCanvasLive = async () => [];
    runtime.transport.listArtifacts = async () => [];
    runtime.transport.getLive = async () => ({});
    runtime.transport.getSessionAccess = async (sessionId, viewer) => {
        const s = allSessions().find((x) => x.sessionId === sessionId);
        if (!s) return null;
        const viewerIsOwner = authDisabled || Boolean(viewer?.provider && s.owner && viewer.provider === s.owner.provider && viewer.subject === s.owner.subject);
        return {
            sessionId,
            rootSessionId: sessionId,
            isSystem: false,
            visibility: s.visibility || "private",
            owner: s.owner,
            viewerIsOwner,
            viewerShareAccess: viewerIsOwner ? null : "read",
        };
    };

    const bindSession = async (options = {}) => {
        sessionSeq += 1;
        const sessionId = `bbbb0000-0000-4000-8000-00000000000${sessionSeq}`;
        const title = sessionSeq === 1 ? "Fix totals" : sessionSeq === 2 ? "Review totals" : `Session ${sessionSeq}`;
        const caller = authDisabled
            ? { provider: "", subject: "", displayName: "", isAdmin: true, adminScope: "unrestricted", roles: ["anonymous"] }
            : { ...ANA, isAdmin: admin, adminScope: admin ? "all" : "none", roles: admin ? ["admin"] : ["user"] };
        const binding = authDisabled
            ? {
                selection: { kind: "null" },
                kind: "null",
                sandboxId: null,
                sandboxName: null,
                profileId: null,
                profileRevision: null,
                computeState: null,
                membershipState: "active",
            }
            : await service.bindNewSession(caller, {
                sessionId,
                lifetimeId: `life-${sessionSeq}`,
                toolsSandbox: options.toolsSandbox,
                visibility: options.visibility,
            }).catch(error => {
                if (options.toolsSandbox !== undefined) throw error;
                refuseGoneToolsSandboxDefault(error);
            });
        const session = {
            viewerGroupId: null,
            sessionId,
            title,
            status: "idle",
            model: options.model || "copilot-shared:claude-sonnet-5",
            agentId: options.agentName || null,
            isSystem: false,
            owner: { provider: "entra", subject: "ana-subj", displayName: "Ana" },
            parentSessionId: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            contextUsage: { currentTokens: 1200, tokenLimit: 200000 },
            toolsSandbox: binding,
        };
        createdSessions.push(session);
        return session;
    };

    runtime.transport.createSession = async (options = {}) => bindSession(options);
    runtime.transport.createSessionForAgent = async (agentName, options = {}) => bindSession({ ...options, agentName });

    // Wire real ToolsSandboxManagementService methods onto the real mgmt instance.
    const mgmt = runtime.transport.mgmt;
    mgmt.listToolsSandboxProfiles = (caller, opts) => service.listToolsSandboxProfiles(caller, opts);
    mgmt.getToolsSandboxDefaults = (caller) => service.getToolsSandboxDefaults(caller);
    mgmt.setToolsSandboxDefault = (caller, input) => service.setToolsSandboxDefault(caller, input);
    mgmt.createToolsSandbox = (caller, input) => service.createToolsSandbox(caller, input);
    mgmt.listToolsSandboxes = (caller, opts) => service.listToolsSandboxes(caller, opts);
    mgmt.getToolsSandbox = (caller, sandboxId) => service.getToolsSandbox(caller, { sandboxId });
    mgmt.detachToolsSandboxSession = (caller, input) => service.detachToolsSandboxSession(caller, input);
    mgmt.deleteToolsSandbox = (caller, input) => service.deleteToolsSandbox(caller, input);
    mgmt.retireToolsSandbox = (caller, input) => service.retireToolsSandbox(caller, input);
    mgmt.listAdminContributions = (caller) => service.listAdminContributions(caller);
    mgmt.invokeAdminOperation = (caller, input, signal) => service.invokeAdminOperation(caller, input, signal);
    mgmt.listSessions = async () => allSessions();
    mgmt.listSessionsVisible = async () => allSessions();
    mgmt.listSessionsPage = async () => ({ sessions: allSessions(), hasMore: false, nextCursor: null });
    mgmt.getSession = async (id) => {
        const found = allSessions().find((s) => s.sessionId === id);
        return found ? { ...found, messages: [], events: [], pendingMessages: [] } : null;
    };
    mgmt.deleteSession = async (sessionId) => {
        const idx = createdSessions.findIndex((s) => s.sessionId === sessionId);
        const removed = idx >= 0 ? createdSessions.splice(idx, 1)[0] : null;
        if (removed?.toolsSandbox?.kind === "shared" && removed.toolsSandbox.sandboxId) {
            const caller = { ...ANA, isAdmin: admin, adminScope: admin ? "all" : "none", roles: admin ? ["admin"] : ["user"] };
            const detail = await service.getToolsSandbox(caller, { sandboxId: removed.toolsSandbox.sandboxId });
            await service.detachToolsSandboxSession(caller, {
                sandboxId: detail.sandboxId,
                sessionId,
                version: detail.version,
            });
        }
        return { sessionId, deleted: Boolean(removed), toolsSandbox: removed?.toolsSandbox ?? null };
    };
    runtime.transport.getCurrentUserProfile = async () => ({
        provider: "entra",
        subject: "ana-subj",
        displayName: "Ana",
        isAdmin: admin,
        profileSettings,
    });
    runtime.transport.setCurrentUserProfileSettings = async ({ settings } = {}) => {
        profileSettings = { ...profileSettings, ...(settings || {}) };
        return { profileSettings };
    };
    runtime.transport.getSystemGitHubCopilotKeyStatus = async () => ({ configured: false });
    runtime.transport.listSessionGroups = async () => [];
    runtime.transport.listAgentPackages = async () => [];
    runtime.transport.listAgentWorkerState = async () => [];
    runtime.transport.listWorkers = async () => [];
    mgmt.listSessionGroups = async () => [];
    mgmt.getCurrentUserProfile = async () => ({
        provider: "entra",
        subject: "ana-subj",
        displayName: "Ana",
        isAdmin: admin,
        profileSettings,
    });
    mgmt.setCurrentUserProfileSettings = async (_principal, patch) => {
        profileSettings = { ...profileSettings, ...(patch || {}) };
        return { profileSettings };
    };
    mgmt.listProviders = async () => ({
        providers: [{
            name: "copilot-shared",
            typeId: "github-copilot",
            class: "shared",
            mine: false,
            usableByMe: true,
            systemEligible: true,
        }],
    });
    mgmt.getDefaults = async () => ({
        userSession: null,
        clusterSession: { provider: "copilot-shared", model: "copilot-shared:claude-sonnet-5", reasoning: null, context: null },
        effective: { model: "copilot-shared:claude-sonnet-5", source: "cluster_default" },
    });
    mgmt.getModelDefaults = async () => ({
        userSession: { configured: null, effective: { model: "copilot-shared:claude-sonnet-5", source: "cluster_default" } },
        clusterSession: { configured: { provider: "copilot-shared", model: "copilot-shared:claude-sonnet-5", reasoning: null, context: null }, effective: { model: "copilot-shared:claude-sonnet-5", source: "cluster_default" } },
        system: { configured: null, effective: null },
        systemOverrides: [],
    });
    mgmt.getProviderStatus = async () => [{ name: "copilot-shared", state: "ok", limits: [] }];
    mgmt.listAgentPackages = async () => [];
    mgmt.listAgentWorkerState = async () => [];
    mgmt.listWorkers = async () => [];
    mgmt.getCurrentMotd = async () => null;
    mgmt.listMotds = async () => ({ messages: [], hasMore: false });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        requests.push({ method: req.method, path: req.path });
        next();
    });
    app.get("/api/health", (_req, res) => res.json({ ok: true }));
    app.get("/api/auth-config", (_req, res) => res.json({ enabled: false, provider: "none", displayName: "No auth", client: null }));
    app.get("/api/portal-config", (_req, res) => res.json({
        ok: true,
        portal: { branding: { title: "PilotSwarm", pageTitle: "PilotSwarm" } },
        auth: { enabled: false, provider: "none", displayName: "No auth", client: null },
        workflows: { schema: 1, enabled: true },
    }));
    app.get("/api/auth/me", (_req, res) => res.json({
        ok: true,
        principal: authDisabled
            ? createNoAuthUnknownPrincipal()
            : { provider: "entra", subject: "ana-subj", displayName: "Ana", groups: [], roles: admin ? ["admin"] : ["user"] },
        authorization: { allowed: true, role: authDisabled ? "anonymous" : (admin ? "admin" : "user"), reason: authDisabled ? "Authentication disabled" : "test", matchedGroups: [] },
    }));
    app.use("/api/v1", createApiRouter({
        runtime,
        requireAuth: (req, _res, next) => {
            req.auth = authDisabled
                ? { ok: true, status: 200, principal: createNoAuthUnknownPrincipal(), authorization: { allowed: true, role: "anonymous", reason: "auth disabled", matchedGroups: [] } }
                : { ok: true, status: 200, principal: { provider: "entra", subject: "ana-subj", displayName: "Ana" }, authorization: { allowed: true, role: admin ? "admin" : "user", reason: "test", matchedGroups: [] } };
            next();
        },
    }));
    // Proxy static SPA bundle (index.html + assets) from assetStub (which also enforces assertFreshBundle).
    app.use((req, res) => {
        const proxyReq = http.request({
            hostname: "127.0.0.1",
            port: assetStub.port,
            path: req.url,
            method: req.method,
            headers: req.headers,
        }, (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
            proxyRes.pipe(res);
        });
        req.pipe(proxyReq);
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    return {
        port,
        runtime,
        service,
        store,
        requests,
        async close() {
            await new Promise((resolve) => {
                server.close(resolve);
                server.closeAllConnections?.();
            });
            await new Promise((resolve) => assetStub.server.close(resolve));
        },
    };
}

async function captureShot(page, name) {
    const dir = process.env.PS_TOOLS_SANDBOX_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false });
}

/** From the model step to the tab "Sandbox" of the create-session dialog. */
async function openSandboxTab(page) {
    await expect(page.locator(".ps-modal")).toBeVisible();
    await page.keyboard.press("Enter");
    await page.locator(".ps-sandbox-line").click();
    await expect(page.getByRole("radiogroup", { name: "Sandbox" })).toBeVisible();
    return page.locator(".ps-sandbox-tab");
}

// ── NB1 / B2 / M1 / M10: Real PortalRuntime, auth disabled, no managed provider, no host contribution ──

test("NB1/B2/M1/M10: real PortalRuntime with zero providers and zero host contributions loads cleanly, fires zero sandbox requests, hides Sandboxes, and creates Worker sessions", async ({ page }) => {
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    const h = await startRealPortalRuntimeHarness({
        themeId: "workspace-dark",
        admin: true,
        withManagedProvider: false,
        withContribution: false,
        authDisabled: true,
    });
    try {
        // Real /api/v1/bootstrap must return 200 (would 500 under NB1!)
        const bootRes = await fetch(`http://127.0.0.1:${h.port}/api/v1/bootstrap`);
        expect(bootRes.status).toBe(200);
        const bootJson = await bootRes.json();
        expect(bootJson.toolsSandbox).toEqual({ hasManagedProviders: false, hasAdminContributions: false });

        await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
        await page.locator(".ps-session-list-button").first().waitFor();

        // M1: Worker session details show NO Sandbox row
        const detailBox = page.locator(".ps-session-detail-box");
        if (await detailBox.evaluate((el) => el.classList.contains("is-collapsed"))) {
            await detailBox.locator(".ps-session-detail-summary").click();
        }
        await expect(detailBox).not.toContainText("Sandbox");

        // M10: Admin/Settings console hides Sandboxes section and fires zero sandbox requests
        await page.locator('button[aria-label="Admin console"], button[aria-label="Settings"]').first().click();
        await expect(page.locator(".ps-admin-tree__row", { hasText: "Sandboxes" })).toHaveCount(0);
        await page.locator('button[aria-label="Close admin console"], button[aria-label="Close settings"]').first().click();

        // B2: New session (model) skips sandbox step cleanly and creates a Worker session
        await page.locator('button[aria-label^="New session"]').first().click();
        await expect(page.locator(".ps-modal")).toBeVisible();
        await page.keyboard.press("Enter");
        await expect(page.locator('input[aria-label="Search agents"]')).toBeVisible();
        await expect(page.locator(".ps-sandbox-line, .ps-modal [role=tab]")).toHaveCount(0);
        await page.keyboard.press("Enter");
        await expect(page.locator(".ps-modal")).toHaveCount(0);

        const sandboxRequests = h.requests.filter((r) => r.path.includes("/tools-sandboxes") || r.path.includes("/admin/extensions"));
        expect(sandboxRequests).toEqual([]);
        expect(errors).toEqual([]);
    } finally {
        await h.close();
    }
});

for (const themeId of ["workspace-dark", "github-light"]) {
    test.describe(`[${themeId}] ToolsSandbox desktop flow (real PortalRuntime + createApiRouter + SupervisedProcessToolsSandboxProvider)`, () => {
        test("no host contribution renders My sandboxes only, full Ana steps 1-7 work", async ({ page }) => {
            const errors = [];
            page.on("pageerror", collectPageErrors(errors));
            const h = await startRealPortalRuntimeHarness({ themeId, admin: true, withManagedProvider: true, withContribution: false });
            try {
                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await page.locator(".ps-session-list-button").first().waitFor();

                // Verify transcript scroll stays paused across Admin round-trip and dialog cancel
                const chatScroller = page.locator(".ps-chat-panel .ps-scroll-panel").first();
                await expect.poll(() => chatScroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(200);
                await chatScroller.evaluate((node) => { node.scrollTop = 320; node.dispatchEvent(new Event("scroll")); });
                await expect.poll(() => chatScroller.evaluate((el) => Math.round(el.scrollTop))).toBeGreaterThan(250);
                const beforeScroll = await chatScroller.evaluate((node) => Math.round(node.scrollTop));

                // M10: Opening Admin Console fires ZERO sandbox requests until Sandboxes is clicked
                await page.locator('button[aria-label="Admin console"]').click();
                await expect(page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" })).toBeVisible();
                expect(h.requests.filter((r) => r.path.includes("/tools-sandboxes") || r.path.includes("/admin/extensions"))).toEqual([]);

                // Open Sandboxes -> My sandboxes
                await page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" }).click();
                await expect(page.locator(".ps-admin-sandboxes")).toBeVisible();
                expect(h.requests.filter((r) => r.path === "/api/v1/tools-sandboxes/defaults")).toEqual([]);
                await expect(page.locator(".ps-admin-tree__row", { hasText: "Destinations" })).toHaveCount(0);
                await expect(page.locator(".ps-admin-sandboxes")).not.toContainText("ben-private-box");
                // NB9: Available profiles uses available/unavailable, never ready
                await expect(page.locator(".ps-admin-sandboxes")).toContainText("available");
                await captureShot(page, `admin-my-sandboxes-empty-${themeId}-desktop`);

                // Step 1: Create build-box
                await page.getByRole("button", { name: "New sandbox" }).click();
                await expect(page.locator(".ps-sandbox-create-dialog")).toBeVisible();
                await page.getByLabel("Sandbox name").fill("build-box");
                await page.getByLabel("Workspace root").fill("git");
                await page.getByLabel("Workspace folder").fill("cart");
                await captureShot(page, `admin-create-sandbox-${themeId}-desktop`);
                await page.getByRole("button", { name: "Create sandbox" }).click();

                await expect(page.locator(".ps-admin-sandboxes__table").first()).toContainText("build-box");
                await expect(page.locator(".ps-admin-sandboxes__table").first()).toContainText("work/cart");
                await expect(page.locator(".ps-admin-sandboxes")).not.toContainText("ws-sbx-");
                await captureShot(page, `admin-my-sandboxes-list-${themeId}-desktop`);

                // Return to Workspace and verify paused scroll survived Admin round-trip
                await page.locator('button[aria-label="Close admin console"]').click();
                await expect(chatScroller).toBeVisible();
                await expect.poll(async () => Math.abs((await chatScroller.evaluate((n) => Math.round(n.scrollTop))) - beforeScroll))
                    .toBeLessThanOrEqual(60);

                // Open the tab and cancel: transcript scroll stays paused
                await page.locator('button[aria-label^="New session"]').first().click();
                await openSandboxTab(page);
                await page.locator(".ps-modal").getByRole("button", { name: "Cancel", exact: true }).click();
                await expect(page.locator(".ps-modal")).toHaveCount(0);
                await expect.poll(async () => Math.abs((await chatScroller.evaluate((n) => Math.round(n.scrollTop))) - beforeScroll))
                    .toBeLessThanOrEqual(60);

                // Step 2: Start Fix totals joining Shared: build-box
                await page.locator('button[aria-label^="New session"]').first().click();
                const tab = await openSandboxTab(page);
                await tab.getByRole("radio", { name: /build-box/ }).click();
                await expect(tab).toContainText("work/cart");
                await expect(tab).toContainText("read-only");
                await expect(tab).toContainText(/uncommitted changes/i);
                await captureShot(page, `new-session-sandbox-tab-${themeId}-desktop`);

                await page.getByRole("tab", { name: "Agent" }).click();
                await expect(page.locator(".ps-sandbox-line")).toHaveText(/build-box.*your choice/);
                await page.locator('input[aria-label="Search agents"]').press("Enter");
                await expect(page.locator(".ps-modal")).toHaveCount(0);

                // Step 4: Expand session details and verify pinned selection
                const detailBox = page.locator(".ps-session-detail-box");
                if (await detailBox.evaluate((el) => el.classList.contains("is-collapsed"))) {
                    await detailBox.locator(".ps-session-detail-summary").click();
                }
                await expect(detailBox).toContainText("Shared · build-box");
                await captureShot(page, `session-details-shared-${themeId}-desktop`);

                // Step 3: Start Review totals joining build-box
                await page.locator('button[aria-label^="New session"]').first().click();
                const again = await openSandboxTab(page);
                await again.getByRole("radio", { name: /build-box.*1 session/ }).click();
                await expect(again).toContainText(/In it now\s*Fix totals/);
                // Who works in it stands before the texts of the profile, in view without a scroll.
                await expect(again.locator("section h4").first()).toHaveText("Now");
                await expect(again.getByText("In it now")).toBeInViewport();
                await page.keyboard.press("Enter");
                await expect(page.locator(".ps-modal")).toHaveCount(0);

                // Step 6: Delete Fix totals session
                await page.locator(".ps-session-list-button", { hasText: "Fix totals" }).click();
                await page.locator('button[aria-label^="Terminate"]').click();
                await page.locator(".ps-modal").getByRole("button", { name: "Delete Session" }).click();
                await expect(page.locator(".ps-modal")).toContainText("build-box");
                await page.locator(".ps-modal").getByRole("button", { name: "Delete", exact: true }).click();
                await expect(page.locator(".ps-session-list-button", { hasText: "Fix totals" })).toHaveCount(0);

                // Step 5 & 7: Admin -> Inspect build-box -> NB10 "Deleted session" -> SANDBOX_IN_USE -> Detach Review totals -> Delete build-box
                await page.locator('button[aria-label="Admin console"]').click();
                await page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" }).click();
                await page.getByRole("button", { name: "Inspect build-box" }).click();
                await expect(page.locator(".ps-sandbox-detail")).toContainText("Review totals");
                await expect(page.locator(".ps-sandbox-detail")).toContainText("Deleted session");
                await expect(page.locator(".ps-sandbox-detail")).toContainText("work/cart");
                await expect(page.locator(".ps-sandbox-detail")).not.toContainText("Version");

                await page.locator(".ps-sandbox-detail").getByRole("button", { name: "Delete build-box" }).click();
                await page.getByRole("button", { name: "Confirm delete" }).click();
                await expect(page.locator(".ps-sandbox-refusal")).toContainText("SANDBOX_IN_USE");
                await captureShot(page, `admin-sandbox-inspect-members-${themeId}-desktop`);
                await page.locator(".ps-sandbox-confirm-dialog").getByRole("button", { name: "Cancel" }).click();

                await page.locator(".ps-sandbox-detail").getByRole("button", { name: /Detach Review totals/i }).click();
                await expect(page.locator(".ps-sandbox-confirm-dialog")).toContainText("Review totals");
                await page.getByRole("button", { name: "Confirm detach" }).click();

                await page.locator(".ps-sandbox-detail").getByRole("button", { name: "Delete build-box" }).click();
                await page.getByRole("button", { name: "Confirm delete" }).click();
                await expect(page.locator(".ps-admin-sandboxes__table").first()).toContainText("deleting");
                await expect(page.locator(".ps-sandbox-detail")).toContainText("deleting");

                expect(errors).toEqual([]);
            } finally {
                await h.close();
            }
        });

        test("declarative host AdminContribution renders table and form with M8 boolean default=false and m9 action label", async ({ page }) => {
            const errors = [];
            page.on("pageerror", collectPageErrors(errors));
            const h = await startRealPortalRuntimeHarness({ themeId, admin: true, withManagedProvider: true, withContribution: true });
            try {
                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await page.locator(".ps-session-list-button").first().waitFor();
                await page.locator('button[aria-label="Admin console"]').click();

                await page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" }).click();
                const extNav = page.locator(".ps-admin-tree__row", { hasText: "Destinations" });
                await expect(extNav).toBeVisible();
                await extNav.click();

                await expect(page.locator(".ps-admin-contribution")).toContainText("Build West");
                await page.getByRole("button", { name: "Attach destination" }).click();
                const dialog = page.locator(".ps-admin-contribution-dialog");
                await expect(dialog).toBeVisible();
                await expect(dialog.getByLabel("Accept new sessions")).not.toBeChecked();
                await dialog.getByLabel("Display name").fill("Build East");
                await dialog.getByLabel("Region").selectOption("eastus2");
                await dialog.getByLabel("Capacity limit").fill("16");
                await dialog.getByLabel("Accept new sessions").check();
                await captureShot(page, `admin-host-contribution-${themeId}-desktop`);
                await dialog.getByRole("button", { name: "Attach destination" }).click();

                await expect(page.locator(".ps-admin-contribution")).toContainText("Build East");

                await page.getByRole("button", { name: "Validate dest-west" }).click();
                await expect(page.locator(".ps-admin-contribution-dialog")).toBeVisible();
                await page.locator(".ps-admin-contribution-dialog").getByRole("button", { name: "Validate" }).click();
                await expect(page.locator(".ps-admin-contribution")).toContainText("verified");

                expect(errors).toEqual([]);
            } finally {
                await h.close();
            }
        });
    });

    test.describe(`[${themeId}] ToolsSandbox phone flow (390x844)`, () => {
        test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });

        test("vertical list keeps actions reachable without sideways scroll, >=44px targets, >=16px inputs, and phone details shot", async ({ page }) => {
            const errors = [];
            page.on("pageerror", collectPageErrors(errors));
            const h = await startRealPortalRuntimeHarness({ themeId, admin: true, withManagedProvider: true, withContribution: true });
            try {
                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await page.locator(".ps-toolbar.is-mobile").waitFor();

                await page.getByRole("button", { name: "Admin Console", exact: true }).click();
                await page.getByRole("button", { name: "Sandboxes" }).click();
                await expect(page.locator(".ps-admin-sandboxes")).toBeVisible();
                await captureShot(page, `admin-my-sandboxes-empty-${themeId}-phone`);

                const newBtn = page.getByRole("button", { name: "New sandbox" });
                expect((await newBtn.boundingBox()).height).toBeGreaterThanOrEqual(44);
                await newBtn.click();

                const nameInput = page.getByLabel("Sandbox name");
                expect(await nameInput.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
                await nameInput.fill("build-box");
                await page.getByLabel("Workspace root").fill("git");
                await page.getByLabel("Workspace folder").fill("cart");
                await captureShot(page, `admin-create-sandbox-${themeId}-phone`);

                const createBtn = page.getByRole("button", { name: "Create sandbox" });
                const createBox = await createBtn.boundingBox();
                expect(createBox.height).toBeGreaterThanOrEqual(44);
                expect(createBox.y + createBox.height).toBeLessThanOrEqual(844);
                await createBtn.click();

                const mobileRow = page.locator(".ps-sandbox-mobile-row", { hasText: "build-box" });
                await expect(mobileRow).toBeVisible();
                const mobileRowBox = await mobileRow.boundingBox();
                expect(mobileRowBox.height).toBeGreaterThanOrEqual(44);
                expect(mobileRowBox.x + mobileRowBox.width).toBeLessThanOrEqual(390);
                await captureShot(page, `admin-my-sandboxes-list-${themeId}-phone`);

                await page.getByRole("button", { name: "Destinations" }).click();
                await expect(page.locator(".ps-admin-contribution")).toContainText("Build West");
                const validateBtn = page.getByRole("button", { name: "Validate dest-west" });
                const validateBox = await validateBtn.boundingBox();
                expect(validateBox.height).toBeGreaterThanOrEqual(44);
                expect(validateBox.x + validateBox.width).toBeLessThanOrEqual(390);
                await captureShot(page, `admin-host-contribution-${themeId}-phone`);

                await page.getByRole("button", { name: /Back to Settings/i }).click();
                await page.getByRole("button", { name: /Back to Sessions/i }).click();

                await page.locator('.ps-toolbar.is-mobile button[aria-label^="New session"]').first().click();
                const tab = await openSandboxTab(page);
                const sharedRow = tab.getByRole("radio", { name: /build-box/ });
                expect((await sharedRow.boundingBox()).height).toBeGreaterThanOrEqual(44);
                await sharedRow.click();
                await expect(tab).toContainText("work/cart");
                await expect(tab).toContainText("read-only");
                // On a phone, the details stand under the row, and both are in view.
                const [area, row, life] = await Promise.all([tab, sharedRow, tab.getByText("Several of your sessions use it together.")].map((part) => part.boundingBox()));
                expect(row.y).toBeGreaterThanOrEqual(area.y - 2);
                expect(life.y).toBeGreaterThanOrEqual(row.y + row.height);
                expect(life.y + life.height).toBeLessThanOrEqual(area.y + area.height + 2);
                await captureShot(page, `new-session-sandbox-tab-${themeId}-phone`);

                for (const button of await page.locator(".ps-modal-footer button").all()) {
                    const box = await button.boundingBox();
                    expect(box.height).toBeGreaterThanOrEqual(44);
                    expect(box.y + box.height).toBeLessThanOrEqual(844);
                }
                await page.getByRole("tab", { name: "Agent" }).click();
                expect((await page.locator(".ps-sandbox-line").boundingBox()).height).toBeGreaterThanOrEqual(44);
                await page.keyboard.press("Enter");
                await expect(page.locator(".ps-modal")).toHaveCount(0);

                await page.locator('.ps-toolbar.is-mobile button[aria-label="Sessions"]').click();
                await expect(page.locator(".ps-mobile-session-slideover.is-open")).toBeVisible();
                const phoneDetailBox = page.locator(".ps-mobile-session-slideover .ps-session-detail-box");
                if (await phoneDetailBox.evaluate((el) => el.classList.contains("is-collapsed"))) {
                    await phoneDetailBox.locator(".ps-session-detail-summary").click();
                }
                await expect(phoneDetailBox).toContainText("Shared · build-box");
                await captureShot(page, `session-details-shared-${themeId}-phone`);

                await page.keyboard.press("Escape");

                await page.getByRole("button", { name: "Admin Console", exact: true }).click();
                await page.getByRole("button", { name: "Sandboxes" }).click();
                await page.locator(".ps-sandbox-mobile-row", { hasText: "build-box" }).click();
                await expect(page.locator(".ps-sandbox-detail")).toContainText("Fix totals");
                await captureShot(page, `admin-sandbox-inspect-members-${themeId}-phone`);

                const detachBtn = page.locator(".ps-sandbox-detail").getByRole("button", { name: /Detach Fix totals/i });
                const detachBox = await detachBtn.boundingBox();
                expect(detachBox.height).toBeGreaterThanOrEqual(44);
                expect(detachBox.x + detachBox.width).toBeLessThanOrEqual(390);
                await detachBtn.click();
                await page.getByRole("button", { name: "Confirm detach" }).click();

                const deleteBtn = page.locator(".ps-sandbox-detail").getByRole("button", { name: "Delete build-box" });
                const deleteBox = await deleteBtn.boundingBox();
                expect(deleteBox.height).toBeGreaterThanOrEqual(44);
                expect(deleteBox.x + deleteBox.width).toBeLessThanOrEqual(390);
                await deleteBtn.click();
                await page.getByRole("button", { name: "Confirm delete" }).click();
                await expect(page.locator(".ps-sandbox-detail")).toContainText("deleting");

                expect(errors).toEqual([]);
            } finally {
                await h.close();
            }
        });
    });
}

for (const [device, use] of [
    ["desktop", {}],
    ["phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
]) {
    test.describe(`Windows profile and the person's folder (${device})`, () => {
        test.use(use);

        const openTab = async (page, h) => {
            await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
            await page.locator(`${device === "phone" ? ".ps-toolbar.is-mobile " : ""}button[aria-label^="New session"]`).first().click();
            const tab = await openSandboxTab(page);
            return {
                tab,
                windows: tab.getByRole("radio", { name: /Windows Dev/ }),
                worker: tab.getByRole("radio", { name: /^Worker/ }),
                create: page.getByRole("button", { name: "Create Session" }),
                reason: "No Windows folder is set up for this account. Ask the operator.",
            };
        };
        const windowsByDefault = (h) => h.service.setToolsSandboxDefault({ ...ANA, isAdmin: false }, {
            scope: "user", selection: { kind: "dedicated", profileId: "win-dev" },
        });

        test("without a folder, the default is not taken, and its row shows the reason", async ({ page }) => {
            const h = await startRealPortalRuntimeHarness({ admin: false, windowsFolder: false });
            try {
                await windowsByDefault(h);
                const { tab, windows, worker, create, reason } = await openTab(page, h);
                await expect(tab).toContainText("Your default sandbox is not available. Choose one from the list.");
                await expect(tab.locator('[aria-checked="true"]')).toHaveCount(0);
                await expect(create).toBeDisabled();
                await expect(windows).toContainText("not available");

                await windows.click();
                await expect(tab.getByRole("alert")).toHaveText(reason);
                await expect(page.locator(".ps-modal-footer")).toContainText(reason);
                await expect(create).toBeDisabled();
                await page.keyboard.press("Enter");
                await expect(windows).toBeVisible();
                expect((await page.locator(".ps-sandbox-tab__row.is-selected .ps-sandbox-tab__name").boundingBox()).width, "two badges leave room for the name").toBeGreaterThan(100);
                await captureShot(page, `tab-no-windows-folder-${device}`);

                await worker.click();
                await expect(create).toBeEnabled();
                await page.getByRole("tab", { name: "Agent" }).click();
                await expect(page.locator(".ps-sandbox-line")).toHaveText(/Worker.*your choice/);
            } finally {
                await h.close();
            }
        });

        test("with a folder, the default is selected", async ({ page }) => {
            const h = await startRealPortalRuntimeHarness({ admin: false, windowsFolder: true });
            try {
                await windowsByDefault(h);
                const { tab, windows, create, reason } = await openTab(page, h);
                await expect(windows).toHaveAttribute("aria-checked", "true");
                await expect(windows).toHaveText(/your default/);
                await expect(tab).not.toContainText(reason);
                await expect(create).toBeEnabled();
                await captureShot(page, `tab-with-windows-folder-${device}`);
            } finally {
                await h.close();
            }
        });
    });
}

// ── "Tool sandboxes" is off until the person turns it on ──

for (const [device, use] of [
    ["desktop", {}],
    ["phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
]) {
    test.describe(`Tool sandboxes, off until the person turns them on (${device})`, () => {
        test.use(use);

        test("off: no tab; turned on in Settings: the next session shows it, without a reload", async ({ page }) => {
            const phone = device === "phone";
            const errors = [];
            page.on("pageerror", collectPageErrors(errors));
            // On a phone, only an administrator can change a flag.
            const h = await startRealPortalRuntimeHarness({ admin: phone });
            h.store.toolsSandboxEnabled = false;
            let revision = 1;
            const flag = () => ({
                featureKey: "sessions.tools_sandbox", revision: String(revision),
                displayName: "Tool sandboxes",
                description: "Choose a sandbox for the tools of a new session. While this is off, new sessions run their tools on the Worker and no sandbox choice is shown. Sandboxes that you already have keep working.",
                defaultEnabled: false, defaultAllowUserOverride: true, requiredCapability: null, supported: true, alwaysOn: false,
                cluster: { enabled: false, allowUserOverride: true }, user: h.store.toolsSandboxEnabled ? { enabled: true } : null,
                effective: h.store.toolsSandboxEnabled, source: h.store.toolsSandboxEnabled ? "user" : "cluster", userOverrideIgnored: false,
            });
            h.runtime.transport.mgmt.getMyFeatureFlags = async () => ({ userId: 1, flags: [flag()] });
            h.runtime.transport.mgmt.listFeatureFlagUsers = async () => [];
            h.runtime.transport.mgmt.setMyFeatureFlag = async (_viewer, input) => {
                h.store.toolsSandboxEnabled = input.enabled;
                revision += 1;
                return { featureKey: input.featureKey, scope: "user", userId: 1, revision: String(revision), setting: { enabled: input.enabled } };
            };
            const chooseModel = async () => {
                await page.locator(`${phone ? ".ps-toolbar.is-mobile " : ""}button[aria-label^="New session"]`).first().click();
                await expect(page.locator(".ps-modal")).toBeVisible();
                await page.keyboard.press("Enter");
            };
            const agentStep = page.locator('input[aria-label="Search agents"]');
            const line = page.locator(".ps-sandbox-line");
            try {
                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await chooseModel();
                await expect(agentStep).toBeVisible();
                await expect(line).toHaveCount(0);
                await captureShot(page, `opt-in-1-off-new-session-${device}`);
                await page.keyboard.press("Escape");
                await expect(page.locator(".ps-modal")).toHaveCount(0);

                await page.getByRole("button", { name: phone ? "Admin Console" : "Settings", exact: true }).first().click();
                if (!phone) {
                    await expect(page.locator(".ps-admin-tree__row", { hasText: "Feature flags" })).toBeVisible();
                    await expect(page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" })).toHaveCount(0);
                }
                await page.getByRole("button", { name: "Feature flags", exact: true }).click();
                const panel = page.locator(".ps-feature-flags-panel");
                await expect(panel).toContainText("Tool sandboxes");
                if (phone) await panel.getByRole("switch").check();
                else await panel.getByRole("radio", { name: "On for me", exact: true }).check();
                await captureShot(page, `opt-in-2-settings-${device}`);
                await panel.getByRole("button", { name: "Save changes", exact: true }).click();
                await expect(panel).toContainText("Setting saved.");
                if (phone) {
                    await page.getByRole("button", { name: /Back to Settings/i }).click();
                    await page.getByRole("button", { name: /Back to Sessions/i }).click();
                } else {
                    await expect(page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" })).toBeVisible();
                    await page.locator('button[aria-label="Close settings"]').first().click();
                }

                await chooseModel();
                await line.click();
                await expect(page.locator(".ps-sandbox-tab")).toContainText("Build West · Node 24");
                await captureShot(page, `opt-in-3-on-new-session-${device}`);
                expect(errors).toEqual([]);
            } finally {
                await h.close();
            }
        });
    });
}

// ── The create-session dialog: the line, the tab, a refusal, and Back ──

for (const [device, use] of [
    ["desktop", {}],
    ["phone", { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
]) {
    test.describe(`The create-session dialog (${device})`, () => {
        test.use(use);

        test("the default, another sandbox, a refusal, and Back to another model without losing a choice", async ({ page }) => {
            const errors = [];
            page.on("pageerror", collectPageErrors(errors));
            const h = await startRealPortalRuntimeHarness({ admin: false });
            const model = (modelName, more) => ({ qualifiedName: `copilot-shared:${modelName}`, providerId: "copilot-shared", modelName, supportedReasoningEfforts: ["low", "medium", "high"], ...more });
            h.runtime.transport.listModels = async () => [model("first", { supportedContextTiers: ["default", "long_context"] }), model("second")];
            const modal = page.locator(".ps-modal");
            const title = modal.locator(".ps-modal-title");
            const row = (text) => modal.locator(".ps-modal-list-button", { hasText: text });
            const line = page.locator(".ps-sandbox-line");
            const footer = async (...names) => {
                await expect(modal.locator(".ps-modal-footer button")).toHaveText(names);
                const boxes = await modal.locator(".ps-modal-footer button").evaluateAll((all) => all.map((one) => one.getBoundingClientRect().top));
                expect(Math.max(...boxes) - Math.min(...boxes), "one row").toBeLessThan(4);
                expect(await modal.evaluate((el) => {
                    const { right } = el.getBoundingClientRect();
                    return [...el.querySelectorAll("*")].filter((one) => !one.closest(".ps-modal-list-line") && one.getBoundingClientRect().right > right + 1).map((one) => `${one.className} ${one.textContent.slice(0, 40)}`);
                }), "nothing is wider than the dialog").toEqual([]);
            };
            try {
                await h.service.setToolsSandboxDefault({ ...ANA, isAdmin: true }, { scope: "deployment", selection: { kind: "dedicated", profileId: "proc-node24" } });
                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await page.locator(`${device === "phone" ? ".ps-toolbar.is-mobile " : ""}button[aria-label^="New session"]`).first().click();
                await expect(title).toHaveText(/Select model/);
                await footer("Cancel", "Next");
                await modal.getByRole("button", { name: "Next" }).click();
                await expect(title).toHaveText(/Reasoning effort/);
                await row("high").click();
                await modal.getByRole("button", { name: "Next" }).click();
                await expect(title).toHaveText(/Context window/);
                await page.keyboard.press("Enter");
                await expect(title).toHaveText("New session");
                await expect(line).toHaveText(/Build West · Node 24.*cluster default/);
                await footer("Back", "Cancel", "Create Session");
                await row("Builder").click();

                // The keyboard: the line, the list, and back along the tabs.
                await line.focus();
                await page.keyboard.press("Enter");
                await expect(page.locator(".ps-sandbox-tab")).toContainText("Only this session uses it. It ends with the session.");
                await expect(page.getByRole("radio", { name: /Build West/ })).toBeFocused();
                await page.keyboard.press("ArrowUp");
                await expect(page.getByRole("radio", { name: /^Worker/ })).toBeFocused();
                await expect(page.locator(".ps-sandbox-tab")).toContainText("Nothing separates them from the Worker.");
                await footer("Back", "Cancel", "Create Session");
                await page.getByRole("tab", { name: "Sandbox" }).press("ArrowLeft");
                await expect(page.getByRole("tab", { name: "Agent" })).toBeFocused();
                await expect(line).toHaveText(/Worker.*your choice/);

                // Back to the first step, and another model that has no context window.
                for (const step of [/Context window/, /Reasoning effort/, /Select model/]) {
                    await modal.getByRole("button", { name: "Back" }).click();
                    await expect(title).toHaveText(step);
                }
                await row("second").click();
                await modal.getByRole("button", { name: "Next" }).click();
                await expect(modal.locator(".is-selected")).toContainText("high");
                await page.keyboard.press("Enter");
                await expect(title).toHaveText("New session");
                await expect(modal.locator(".is-selected")).toContainText("Builder");
                await expect(line).toHaveText(/Worker.*your choice/);

                // The server refuses it once.
                await line.click();
                await page.getByRole("radio", { name: /Build West/ }).click();
                const asked = [];
                await page.route("**/api/v1/sessions/for-agent", async (route) => {
                    asked.push(route.request().postDataJSON());
                    return asked.length > 1 ? route.fallback()
                        : route.fulfill({ status: 409, json: { ok: false, error: { code: "SANDBOX_BUSY", message: "The sandbox is stopping.", retryable: true } } });
                });
                await modal.getByRole("button", { name: "Create Session" }).click();
                await expect(modal.getByRole("alert")).toContainText("The sandbox is stopping.");
                await expect(page.getByRole("tab", { name: "Sandbox" })).toHaveAttribute("aria-selected", "true");
                await expect(page.getByRole("radio", { name: /Build West/ })).toHaveAttribute("aria-checked", "true");
                await captureShot(page, `create-dialog-refused-${device}`);
                await page.keyboard.press("Enter");
                await expect(modal).toHaveCount(0);
                expect(asked).toHaveLength(2);
                expect(asked[1]).toMatchObject({ agentName: "builder", model: "copilot-shared:second", reasoningEffort: "high", toolsSandbox: { kind: "dedicated", profileId: "proc-node24" } });
                expect(asked[1].contextTier).toBe(undefined);
                expect(errors).toEqual([]);
            } finally {
                await h.close();
            }
        });
    });
}

test("the list of sandboxes comes while the person types in the search box: no letter is lost", async ({ page }) => {
    const h = await startRealPortalRuntimeHarness({ admin: false });
    let answer;
    const mayAnswer = new Promise((resolve) => { answer = resolve; });
    try {
        await page.route(/api\/v1\/tools-sandboxes/, async (route) => { await mayAnswer; await route.fallback(); });
        await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
        await page.locator('button[aria-label^="New session"]').first().click();
        await expect(page.locator(".ps-modal")).toBeVisible();
        await page.keyboard.press("Enter");
        const search = page.getByLabel("Search agents");
        await expect(search).toBeFocused();
        await page.keyboard.type("bui");
        await expect(page.locator(".ps-sandbox-line")).toHaveCount(0);
        answer();
        await expect(page.locator(".ps-sandbox-line")).toBeVisible();
        await page.keyboard.type("lder");
        await expect(search).toHaveValue("builder");
    } finally {
        await h.close();
    }
});

test("the keyboard never loses the dialog: the list fails, Retry has the focus, then the tab, then the selected row", async ({ page }) => {
    const h = await startRealPortalRuntimeHarness({ admin: false });
    let isBroken = true;
    let answer;
    try {
        await page.route(/api\/v1\/tools-sandboxes\/profiles/, async (route) => {
            if (isBroken) return route.fulfill({ status: 503, json: { ok: false, error: { code: "PROVIDER_UNAVAILABLE", message: "No answer.", retryable: true } } });
            await new Promise((resolve) => { answer = resolve; });
            await route.fallback();
        });
        await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
        await page.locator('button[aria-label^="New session"]').first().click();
        await expect(page.locator(".ps-modal")).toBeVisible();
        await page.keyboard.press("Enter");
        await expect(page.locator(".ps-sandbox-line")).toContainText("cannot be read");
        await page.locator(".ps-sandbox-line").press("Enter");
        const retry = page.locator(".ps-modal").getByRole("button", { name: "Retry" });
        await expect(retry).toBeFocused();
        // The text beside it does not press its label into three lines.
        expect(await retry.evaluate((button) => { const text = document.createRange(); text.selectNodeContents(button); return text.getClientRects().length; })).toBe(1);
        const again = page.waitForResponse(/tools-sandboxes\/profiles/);
        await page.keyboard.press("Enter");
        await again;
        await expect(retry).toBeFocused();
        isBroken = false;
        await page.keyboard.press("Enter");
        await expect(page.getByRole("tab", { name: "Sandbox" })).toBeFocused();
        await expect.poll(() => typeof answer).toBe("function");
        answer();
        await expect(page.getByRole("radio", { checked: true })).toBeFocused();
        await expect(page.locator(".ps-modal")).toBeVisible();
        expect(h.requests.filter((request) => request.method === "POST" && /sessions/.test(request.path))).toEqual([]);
    } finally {
        await h.close();
    }
});

// ── What the person sees and confirms is what happens ──

for (const [device, use] of [
    ["desktop", {}],
    ["phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
]) {
    test.describe(`A default that is gone (${device})`, () => {
        test.use(use);

        test("the last provider is gone: choose Worker after the refusal and change the saved default", async ({ page }) => {
            const phone = device === "phone";
            const h = await startRealPortalRuntimeHarness({ admin: false, withManagedProvider: false });
            try {
                await h.store.setToolsSandboxDefault({ scope: "user", ownerId: "entra:ana-subj", selection: { kind: "dedicated", profileId: "linux" } });
                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await page.locator(`${phone ? ".ps-toolbar.is-mobile " : ""}button[aria-label^="New session"]`).first().click();
                await expect(page.locator(".ps-modal")).toBeVisible();
                await page.keyboard.press("Enter");
                const agents = page.getByLabel("Search agents");
                await expect(agents).toBeVisible();
                expect(h.requests.some(r => r.path.includes("/tools-sandboxes"))).toBe(false);
                await agents.press("Enter");
                const tab = page.locator(".ps-sandbox-tab");
                await expect(tab).toContainText("Your default sandbox no longer exists. Choose the Worker, or cancel.");
                await expect(page.locator(".ps-modal > .ps-sandbox-refusal")).toContainText("PROFILE_UNAVAILABLE");
                await expect(page.locator(".ps-modal > .ps-sandbox-refusal")).toContainText("The profile of your default sandbox is not available.");
                await captureShot(page, `choose-after-refusal-${device}`);
                await expect(tab.locator('[aria-checked="true"]')).toHaveCount(0);
                const create = page.getByRole("button", { name: "Create Session" });
                await expect(create).toBeDisabled();
                await tab.getByRole("radio", { name: /Worker/ }).click();
                await create.click();
                await expect(page.locator(".ps-modal")).toHaveCount(0);
                await page.getByRole("button", { name: "Settings", exact: true }).first().click();
                await page.getByRole("button", { name: phone ? "Sandboxes" : "My sandboxes", exact: true }).click();
                const mine = page.getByLabel("My default sandbox");
                await expect(mine.locator("option:checked")).toHaveText("No longer exists · linux");
                await mine.selectOption({ label: "Worker" });
                await expect(mine.locator("option:checked")).toHaveText("Worker");
            } finally {
                await h.close();
            }
        });

        test("nothing is selected until the person chooses, and Settings shows the old default until it is cleared", async ({ page }) => {
            const phone = device === "phone";
            const h = await startRealPortalRuntimeHarness({ admin: false });
            const ana = { ...ANA, isAdmin: false };
            try {
                const box = await h.service.createToolsSandbox(ana, { name: "build-box", profileId: "proc-node24", workspace: { root: "git", folder: "cart" }, idempotencyKey: "gone-1" });
                await h.service.setToolsSandboxDefault(ana, { scope: "user", selection: { kind: "shared", sandboxId: box.sandboxId } });
                await h.service.deleteToolsSandbox(ana, { sandboxId: box.sandboxId, version: box.version });

                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await page.locator(`${phone ? ".ps-toolbar.is-mobile " : ""}button[aria-label^="New session"]`).first().click();
                await expect(page.locator(".ps-modal")).toBeVisible();
                await page.keyboard.press("Enter");
                await expect(page.locator(".ps-sandbox-line")).toContainText("Please choose. Your default sandbox no longer exists.");
                expect(await page.locator(".ps-sandbox-line").evaluate((line) => [...line.children].filter((one) => one.getBoundingClientRect().right > line.getBoundingClientRect().right).map((one) => one.textContent)), "nothing runs out of the box").toEqual([]);
                await captureShot(page, `default-gone-1-agent-${device}`);
                const create = page.getByRole("button", { name: "Create Session" });
                await create.click();
                const tab = page.locator(".ps-sandbox-tab");
                await expect(tab).toContainText("Your default sandbox no longer exists. Choose one from the list.");
                await expect(tab.locator('[aria-checked="true"]')).toHaveCount(0);
                await expect(create).toBeDisabled();
                await page.keyboard.press("Enter");
                await expect(tab).toBeVisible();
                await tab.getByRole("radio", { name: /Build West · Node 24/ }).click();
                await expect(create).toBeEnabled();
                await captureShot(page, `default-gone-2-chosen-${device}`);
                await page.locator(".ps-modal").getByRole("button", { name: "Cancel", exact: true }).click();

                await page.getByRole("button", { name: "Settings", exact: true }).first().click();
                await page.getByRole("button", { name: phone ? "Sandboxes" : "My sandboxes", exact: true }).click();
                const mine = page.getByLabel("My default sandbox");
                await expect(mine.locator("option:checked")).toHaveText("No longer exists · Shared");
                await captureShot(page, `default-gone-3-settings-${device}`);
                await mine.selectOption({ index: 0 });
                await expect(mine.locator("option", { hasText: "No longer exists" })).toHaveCount(0);
                expect(await h.store.getToolsSandboxDefault({ scope: "user", ownerId: "entra:ana-subj" })).toBeNull();
            } finally {
                await h.close();
            }
        });
    });
}

test("New sandbox replaces a pending Retire preview", async ({ page }) => {
    const h = await startRealPortalRuntimeHarness({ admin: true });
    const preview = Promise.withResolvers();
    try {
        await h.service.createToolsSandbox(ANA, { name: "build-box", profileId: "proc-node24", workspace: { root: "git", folder: "cart" }, idempotencyKey: "preview" });
        h.runtime.transport.mgmt.retireToolsSandbox = async (caller, input) => {
            await preview.promise;
            return h.service.retireToolsSandbox(caller, input);
        };
        await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
        await page.locator('button[aria-label="Admin console"]').click();
        await page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" }).click();
        const reply = page.waitForResponse(response => response.url().endsWith("/retire"));
        await page.getByRole("button", { name: "Retire build-box" }).click();
        await page.getByRole("button", { name: "New sandbox" }).click();
        preview.resolve();
        await (await reply).finished();
        await page.getByLabel("Sandbox name").fill("second-box");
        await expect(page.locator(".ps-sandbox-confirm-dialog")).toHaveCount(0);
    } finally {
        preview.resolve();
        await h.close();
    }
});

test("Retire: a session that joins after the question is not detached before the person saw it", async ({ page }) => {
    const h = await startRealPortalRuntimeHarness({ admin: true });
    try {
        const box = await h.service.createToolsSandbox(ANA, { name: "build-box", profileId: "proc-node24", workspace: { root: "git", folder: "cart" }, idempotencyKey: "retire-1" });
        const toolsSandbox = { kind: "shared", sandboxId: box.sandboxId };
        await h.runtime.transport.createSession({ toolsSandbox });
        await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
        await page.locator('button[aria-label="Admin console"]').click();
        await page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" }).click();
        await page.getByRole("button", { name: "Retire build-box" }).click();
        const dialog = page.locator(".ps-sandbox-confirm-dialog");
        await expect(dialog.getByRole("listitem")).toHaveCount(1);

        await h.runtime.transport.createSession({ toolsSandbox });
        await dialog.getByRole("button", { name: "Confirm retire" }).click();
        await expect(dialog.getByRole("alert")).toContainText("This sandbox changed. Nothing was done.");
        await expect(dialog.getByRole("listitem")).toHaveCount(2);
        const states = async () => (await h.store.listToolsSandboxMembers(box.sandboxId)).map((member) => member.membershipState);
        expect(await states()).toEqual(["active", "active"]);
        await captureShot(page, "retire-changed-desktop");

        await dialog.getByRole("button", { name: "Confirm retire" }).click();
        await expect(dialog).toHaveCount(0);
        expect(await states()).not.toContain("active");
    } finally {
        await h.close();
    }
});

test("New sandbox: a folder without its root is refused in the form", async ({ page }) => {
    const h = await startRealPortalRuntimeHarness({ admin: true });
    try {
        await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
        await page.locator('button[aria-label="Admin console"]').click();
        await page.locator(".ps-admin-tree__row", { hasText: "My sandboxes" }).click();
        await page.getByRole("button", { name: "New sandbox" }).click();
        await page.getByLabel("Sandbox name").fill("build-box");
        await page.getByLabel("Workspace folder").fill("cart");
        await page.getByRole("button", { name: "Create sandbox" }).click();
        await expect(page.locator(".ps-sandbox-create-dialog").getByRole("alert")).toContainText("Enter the workspace root of this folder too");
        expect(await h.service.listToolsSandboxes(ANA)).toMatchObject({ sandboxes: [] });
        await page.getByLabel("Workspace root").fill("git");
        await page.getByRole("button", { name: "Create sandbox" }).click();
        await expect(page.locator(".ps-admin-sandboxes__table").first()).toContainText("build-box");
    } finally {
        await h.close();
    }
});

// ── Restart sandbox: "Manage session", General, Sandbox ──

for (const [device, use] of [
    ["desktop", { viewport: { width: 1440, height: 900 } }],
    ["phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
]) {
    test.describe(`Restart a sandbox (${device})`, () => {
        test.use(use);

        test("the question names what ends; the section shows Stopping, Starting and Running, or the reason of a failed start", async ({ page }) => {
            const phone = device === "phone";
            const errors = [];
            page.on("pageerror", collectPageErrors(errors));
            const h = await startRealPortalRuntimeHarness();
            const person = { ...ANA, isAdmin: false, adminScope: "none", roles: ["user"] };
            const shared = await h.service.createToolsSandbox(person, { name: "build-box", profileId: "proc-node24", workspace: { root: "git", folder: "cart" }, idempotencyKey: "restart-box" });
            const sessions = [];
            for (const toolsSandbox of [{ kind: "shared", sandboxId: shared.sandboxId }, { kind: "shared", sandboxId: shared.sandboxId }, { kind: "dedicated", profileId: "proc-py313" }]) {
                sessions.push(await h.runtime.transport.createSession({ toolsSandbox }));
            }
            const setState = (sandboxId, computeState) => {
                h.store._sandboxes.get(sandboxId).computeState = computeState;
                for (const session of sessions) if (session.toolsSandbox.sandboxId === sandboxId) session.toolsSandbox = { ...session.toolsSandbox, computeState };
            };
            for (const session of sessions) setState(session.toolsSandbox.sandboxId, "running");
            const [mine, other, dedicated] = sessions;
            const command = (session, description) => ({ callId: description, sessionId: session.sessionId, toolName: "bash", description });
            h.store.openCalls.set(shared.sandboxId, [command(other, "Start the dev server"), command(mine, "Run the tests")]);
            /** The restart waits here, until the test lets it go on. */
            const asked = [];
            let finish;
            h.runtime.transport.mgmt.restartToolsSandbox = async (_caller, { sessionId }) => {
                asked.push(sessionId);
                return await new Promise((resolve, reject) => { finish = { resolve, reject }; });
            };

            const open = async (title) => {
                if (phone) await page.locator('.ps-toolbar.is-mobile button[aria-label="Sessions"]').click();
                await page.locator(`${phone ? ".ps-mobile-session-slideover " : ""}.ps-session-list-button`, { hasText: title }).click({ position: { x: 60, y: 10 } });
                if (phone) await page.locator('.ps-toolbar.is-mobile button[aria-label="Sessions"]').click();
                await page.getByRole("button", { name: /^Manage session/ }).click();
            };
            const manage = page.locator(".ps-share-modal");
            const line = manage.locator(".ps-manage-sandbox");
            const restart = manage.getByRole("button", { name: "Restart sandbox…" });
            const dialog = page.locator(".ps-sandbox-confirm-dialog");
            const question = dialog.locator(".ps-sandbox-restart-question");
            const confirm = dialog.getByRole("button", { name: "Restart sandbox" });
            const after = "Files in its folders stay. Programs end, and other files can be lost. It starts again at once.";
            try {
                await page.goto(`http://127.0.0.1:${h.port}`, { waitUntil: "networkidle" });
                await open("Fix totals");
                await expect(line).toContainText("Running · Shared · build-box");
                await restart.scrollIntoViewIfNeeded();
                await captureShot(page, `restart-1-section-${device}`);
                await restart.click();
                await expect(dialog).toContainText("Restart this sandbox?");
                await expect(question.locator("p")).toHaveText(["1 other session uses it too.", "This ends 2 commands:", after]);
                await expect(question.locator("strong")).toHaveText(["This session", "Review totals"]);
                await expect(question.locator("li")).toHaveText(["Run the tests", "Start the dev server"]);
                const left = async (locator) => Math.round((await locator.boundingBox()).x);
                expect(await left(question)).toBe(await left(dialog.locator(".ps-modal-title")));
                await captureShot(page, `restart-2-question-shared-${device}`);
                await confirm.click();
                await expect(dialog).toHaveCount(0);
                await expect(line).toContainText("Stopping · Shared · build-box");
                await expect(restart).toHaveCount(0);
                setState(shared.sandboxId, "starting");
                await expect(line).toContainText("Starting · Shared · build-box", { timeout: 15_000 });
                setState(shared.sandboxId, "running");
                finish.resolve({ sandboxId: shared.sandboxId, state: "running", version: 9, endedCalls: [] });
                await expect(line).toContainText("Running · Shared · build-box");
                expect(asked).toEqual([mine.sessionId]);

                await restart.click();
                await confirm.click();
                await expect.poll(() => asked.length).toBe(2);
                setState(shared.sandboxId, "stopped");
                finish.reject(new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "No node for this profile is free." }));
                await expect(manage.getByRole("alert")).toHaveText("No node for this profile is free.");
                await expect(line).toContainText("Stopped · Shared · build-box");
                await expect(manage).toContainText("It starts with the agent's next command.");
                await expect(restart).toHaveCount(0);
                await captureShot(page, `restart-3-failed-${device}`);
                await manage.getByRole("button", { name: "Close" }).click();
                if (phone) await page.keyboard.press("Escape");

                await open("Session 3");
                await restart.click();
                await expect(question.locator("p")).toHaveText(["No command runs in it now.", after]);
                await dialog.getByRole("button", { name: "Cancel" }).click();
                h.runtime.transport.mgmt.getToolsSandbox = async () => { throw new Error("no answer"); };
                await restart.click();
                await expect(question.locator("p")).toHaveText(["Commands that still run in it end.", after]);
                await dialog.getByRole("button", { name: "Cancel" }).click();
                expect([asked.length, dedicated.toolsSandbox.computeState]).toEqual([2, "running"]);
                expect(errors).toEqual([]);
            } finally {
                await h.close();
            }
        });
    });
}
