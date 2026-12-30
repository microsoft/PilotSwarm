/**
 * Real-PG16 + real-SessionManager verification suite for Job 13a (Worker-only
 * deployment declaration parity with main a8a2e2fc3; Hazards 0-10):
 *
 * Ruling: A management agent is offered ToolsSandbox owner tools, admin sandbox tools,
 * and `create_agent_session`'s `toolsSandbox` parameter ONLY when:
 *   (a) this worker's provider registry holds at least one managed provider
 *       (anything other than the built-in Null provider), OR
 *   (b) the session's own sandbox kind is `dedicated` or `shared`.
 *
 * Proof method for (ii) "equal to main without main in the tree":
 *   Compare the gated-off real-PG16 `SessionManager` output against a baseline
 *   run of `SessionManager` on the same session row where the catalog omits
 *   ToolsSandbox methods (`getToolsSandbox` absent -> ToolsSandbox tool source
 *   cannot fire) and against the exact `featureToolFingerprint` formula of main
 *   (`sha256(JSON.stringify([...featureTools, ...motdTools]))`), plus exact
 *   verification that `create_agent_session` has main's exact 7 properties
 *   (`agent_name`, `prompt`, `title`, `model`, `reasoning_effort`, `test_of`, `key`).
 */
import "../helpers/tools-sandbox-on.js";
import { toolSandboxesOn } from "../helpers/tools-sandbox-flag-on.mjs";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    SessionManager,
    ManagedSession,
    PgSessionCatalog,
    PilotSwarmClient,
    ToolsSandboxProviderRegistry,
    AdminContributionRegistry,
    TOOLS_SANDBOX_TOOL_NAMES,
    TOOLS_SANDBOX_SELECTION_SCHEMA,
    createCmsToolsSandboxAuthorityStore,
    createCmsManagedToolCallJournalStore,
    createCmsCheckoutWriterLeaseStore,
    createInspectTools,
} from "../../dist/index.js";
import { reservedPlatformToolNames } from "../../dist/reserved-tool-names.js";
import {
    captureWorkflowTools,
    resolveWorkflowTool,
} from "../../dist/workflow/tool-policy.js";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 90_000;
const flagOn = await toolSandboxesOn();

const ANA = { provider: "entra", subject: "ana-wp-1", displayName: "Ana" };
const ADMIN = { provider: "entra", subject: "admin-wp-1", displayName: "Fleet Admin" };

// Exact declaration list SHA-256 digests captured directly from candidate 3 (42e17a5d5), re-captured after main 3241b7a2c changed workflow_definition's fixtures description and main f7efdc10a added a sentence to load_skill
// BEFORE Job 13a changes, using the identical fixture (human Worker & admin agent-manager).
const EXPECTED_42E17A5D5_ADMIN_DECLS_SHA256 = "0e18083a66faf1eb4d210dcd696bd409673b05849a4f88694bdadcfb19fe66e7";

const MAIN_CREATE_AGENT_SESSION_PROPS = [
    "agent_name",
    "key",
    "model",
    "prompt",
    "reasoning_effort",
    "test_of",
    "title",
];

const OWNER_TOOL_NAMES = [
    "list_tools_sandbox_profiles",
    "get_tools_sandbox_defaults",
    "set_tools_sandbox_default",
    "create_tools_sandbox",
    "list_tools_sandboxes",
    "get_tools_sandbox",
    "detach_tools_sandbox_session",
    "delete_tools_sandbox",
];

const ADMIN_TOOL_NAMES = [
    "retire_tools_sandbox",
    "list_admin_contributions",
    "invoke_admin_operation",
];

function makeFakeManagedProvider(id = "fake-managed") {
    return {
        id,
        async listProfiles() {
            return [{
                profileId: "p-wp-1",
                revision: "r1",
                label: "Fake Managed Profile",
                accessSummary: "Authorized workspace folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash", "git"],
                supportsBackground: true,
            }];
        },
        async acquire() {
            throw new Error("unused in declaration test");
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeHostContribution() {
    return {
        id: "host-wp-ext",
        view: {
            sectionId: "wp-dest",
            parentSection: "sandboxes",
            title: "WP Destinations",
            tables: [],
            actions: [],
        },
        operations: [{
            name: "listWpDestinations",
            method: "GET",
            path: "/wp-destinations",
            summary: "List WP destinations.",
            access: "fleet:admin",
            mutates: false,
            inputSchema: { type: "object", additionalProperties: false, properties: {} },
            outputSchema: { type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array" } } },
            authorize: () => true,
            handler: async () => ({ items: [] }),
        }],
    };
}

function normalizeDeclarations(tools) {
    return tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
}

function sha256Json(value) {
    return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function makeFakeFactStore() {
    return {
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    };
}

describe("Job 13a: Worker-only deployment declaration parity with main (real PG16 + real SessionManager)", () => {
    let cmsSchema;
    let tmpDir;
    let catalog;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        cmsSchema = `ps_test_cms_wp13a_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-wp13a-"));
        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "wp13a-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "wp13a-model" }],
            }],
        }));

        catalog = await PgSessionCatalog.create(STORE, cmsSchema);
        await catalog.initialize();
        await catalog.providers.createProvider({
            name: "wp13a-prov",
            typeId: "wp13a-openai-type",
            class: "shared",
            secretRef: { apiKey: "fixture-key" },
        }, null, true).catch(() => {});
        await catalog.providers.setClusterDefault({
            provider: "wp13a-prov",
            model: "wp13a-prov:wp13a-model",
            reasoning: null,
            context: null,
        }, true);
        await catalog.setUserRole(ADMIN, "admin");
        await catalog.setUserRole(ANA, "user");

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
        if (catalog) {
            await catalog.pool.query(`DROP SCHEMA IF EXISTS "${cmsSchema}" CASCADE`).catch(() => {});
            await catalog.close().catch(() => {});
        }
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function createHarness({ withManagedProvider = false, registerAfterExtensions = false, withHostContribution = false, customCatalog = null, wireManagedRuntimeForProvider = null } = {}) {
        const home = fs.mkdtempSync(path.join(tmpDir, "sm-home-"));
        const offeredConfigs = [];
        const manager = new SessionManager(undefined, null, {}, home);
        manager.setFactStore(makeFakeFactStore());

        const providerRegistry = new ToolsSandboxProviderRegistry();
        if (withManagedProvider && !registerAfterExtensions) {
            providerRegistry.register(makeFakeManagedProvider());
        }
        const adminRegistry = new AdminContributionRegistry(withHostContribution ? [makeHostContribution()] : []);
        manager.setToolsSandboxExtensions(providerRegistry, adminRegistry);
        manager.setFeatureFlagCache(flagOn);
        // Hazard 3: verify late registration before freeze is observed dynamically by the gate!
        if (withManagedProvider && registerAfterExtensions) {
            providerRegistry.register(makeFakeManagedProvider());
        }
        providerRegistry.freeze();

        const effectiveCatalog = customCatalog ?? catalog;
        manager.setSessionCatalog(effectiveCatalog);

        if (wireManagedRuntimeForProvider) {
            const rtRegistry = new ToolsSandboxProviderRegistry();
            rtRegistry.register(wireManagedRuntimeForProvider);
            rtRegistry.freeze();
            manager.setToolsSandboxRuntime({
                providers: rtRegistry.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: `worker-wp13a-${crypto.randomBytes(4).toString("hex")}`,
                resolveSessionOpenCapabilities: async () => ({
                    capabilities: {
                        tools: ["bash", "view", "edit", "create", "glob", "grep"],
                        builtInTools: [
                            { name: "bash", inputSchema: { type: "object" } },
                            { name: "view", inputSchema: { type: "object" } },
                            { name: "edit", inputSchema: { type: "object" } },
                            { name: "create", inputSchema: { type: "object" } },
                            { name: "glob", inputSchema: { type: "object" } },
                            { name: "grep", inputSchema: { type: "object" } },
                        ],
                        mcpServers: [],
                        supportsScripts: false,
                    },
                }),
                describeWorkspace: async () => ({
                    workspaceRef: "ws-wp13a",
                    revision: "rev-1",
                    folders: [{ name: "work", sourceRef: "src-work", checkoutRef: "chk-work", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                }),
            });
        }

        const open = (cfg) => {
            offeredConfigs.push(cfg);
            fs.mkdirSync(path.join(home, cfg.sessionId), { recursive: true });
            const rawTools = Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? []);
            const metaTools = rawTools.map((t) => ({
                name: t.name,
                input_schema: t.parameters ?? { type: "object", properties: {} },
            }));
            return {
                disconnect: async () => {},
                rpc: {
                    tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) },
                    tools: {
                        initializeAndValidate: async () => {},
                        getCurrentMetadata: async () => ({ tools: metaTools }),
                    },
                },
            };
        };
        manager.ensureClient = async () => ({
            rpc: {
                tools: {
                    list: async () => ({
                        tools: ["bash", "view", "edit", "create", "glob", "grep"].map((name) => ({ name })),
                    }),
                },
            },
            createSession: async (c) => open(c),
            resumeSession: async (_id, c) => open(c),
            deleteSession: async () => {},
        });

        return {
            manager,
            offeredConfigs,
            async close() {
                for (const id of [...manager.sessions.keys()]) {
                    await manager.dropWarmSession(id);
                }
            },
        };
    }

    it("(i) + (ii) + Hazards 0,1,2,5,9: provider-less worker offers ZERO ToolsSandbox tools, strips create_agent_session.toolsSandbox in both schemas, equals main declarations & featureToolFingerprint with 0 extra DB queries, keeps names reserved, and refuses explicit toolsSandbox", { timeout: TIMEOUT }, async () => {
        const client = new PilotSwarmClient({ store: STORE, cmsSchema, modelProvidersPath });
        await client.start();
        try {
            const userSess = await client.createSession({ owner: ANA });
            const adminSess = await client.createSession({ owner: ADMIN });

            // ── Provider-less worker on REAL PgSessionCatalog ──
            const noProv = createHarness({ withManagedProvider: false, withHostContribution: true });
            try {
                // Count real PG SQL queries during getOrCreate for ordinary Worker session
                const origQuery = catalog.pool.query.bind(catalog.pool);
                const sqlLog = [];
                catalog.pool.query = (...args) => {
                    sqlLog.push(typeof args[0] === "string" ? args[0] : args[0]?.text ?? "");
                    return origQuery(...args);
                };
                const userConfig = { toolNames: [] };
                try {
                    await noProv.manager.getOrCreate(userSess.sessionId, userConfig, { turnIndex: 0 });
                } finally {
                    catalog.pool.query = origQuery;
                }
                const userOffer = noProv.offeredConfigs.at(-1);
                const userDecls = normalizeDeclarations(userOffer.tools);
                const userNames = new Set(userDecls.map((t) => t.name));

                // (i) NONE of TOOLS_SANDBOX_TOOL_NAMES is declared; spawn_agent has no toolsSandbox property
                for (const name of TOOLS_SANDBOX_TOOL_NAMES) {
                    expect(userNames.has(name), `provider-less Worker session must not declare ${name}`).toBe(false);
                }
                expect(userNames.has("list_wp_destinations")).toBe(false);
                const spawnDecl = userDecls.find((t) => t.name === "spawn_agent");
                expect(spawnDecl).toBeTruthy();
                expect(spawnDecl.parameters?.properties?.toolsSandbox).toBeUndefined();

                // Hazard 9: No managed built-in tool hint or sandbox instruction text in systemMessage
                const sysStr = JSON.stringify(userOffer.systemMessage ?? "");
                expect(sysStr).not.toContain("For files and search, use the tools offered here");

                // Hazard 1: featureToolFingerprint equals main's empty-feature-tools hash
                const mainEmptyFeatureHash = crypto.createHash("sha256").update("[]").digest("hex");
                const storedUserConfig = noProv.manager.sessionConfigs.get(userSess.sessionId);
                expect(storedUserConfig?.featureToolFingerprint).toBe(mainEmptyFeatureHash);

                // Hazard 1 & 7: ZERO extra standalone sandbox/binding SQL queries on Worker open
                // (only the existing cms_get_session row read that main already executes).
                const extraBindingQueries = sqlLog.filter((q) =>
                    /\b(tools_sandboxes|session_sandbox_bindings|tools_sandbox_defaults)\b/i.test(q)
                    && !/\bcms_get_session\b/i.test(q),
                );
                expect(extraBindingQueries).toEqual([]);

                // Hazard 2: Reserved names stay reserved in reservedPlatformToolNames()
                const reserved = reservedPlatformToolNames();
                for (const name of TOOLS_SANDBOX_TOOL_NAMES) {
                    expect(reserved.has(name), `reservedPlatformToolNames must keep ${name}`).toBe(true);
                }

                // Hazard 5: Captured Workflow binding on gated-off worker holds ZERO owner sandbox tools
                const wfBinding = await noProv.manager.captureWorkflowToolBinding(userSess.sessionId);
                for (const name of TOOLS_SANDBOX_TOOL_NAMES) {
                    expect(wfBinding.tools.some((t) => t.name === name)).toBe(false);
                }

                // ── (ii) Proof of deep-equality against a build with ToolsSandbox tool source absent ──
                // Proxy over the REAL PgSessionCatalog that hides ONLY ToolsSandbox catalog methods so
                // every non-ToolsSandbox main feature (MOTD, provider budgets, capabilities, etc.) stays intact.
                const mainLikeCatalog = new Proxy(catalog, {
                    get(target, prop, receiver) {
                        if (typeof prop === "string" && /sandbox/i.test(prop)) return undefined;
                        const val = Reflect.get(target, prop, target);
                        return typeof val === "function" ? val.bind(target) : val;
                    },
                });
                const baseline = createHarness({ withManagedProvider: false, customCatalog: mainLikeCatalog });
                try {
                    const baseUserConfig = { toolNames: [] };
                    await baseline.manager.getOrCreate(userSess.sessionId, baseUserConfig, { turnIndex: 0 });
                    const baseUserOffer = baseline.offeredConfigs.at(-1);
                    const baseUserDecls = normalizeDeclarations(baseUserOffer.tools);

                    expect(userDecls).toEqual(baseUserDecls);
                    expect(JSON.stringify(userOffer.systemMessage)).toBe(JSON.stringify(baseUserOffer.systemMessage));
                    expect(storedUserConfig?.featureToolFingerprint).toBe(
                        baseline.manager.sessionConfigs.get(userSess.sessionId)?.featureToolFingerprint,
                    );

                    // ── (v) Admin management agent on provider-less worker vs baseline ──
                    const adminConfig = { toolNames: [], agentIdentity: "agent-manager" };
                    await noProv.manager.getOrCreate(adminSess.sessionId, adminConfig, { turnIndex: 0 });
                    const adminOffer = noProv.offeredConfigs.at(-1);
                    const adminDecls = normalizeDeclarations(adminOffer.tools);
                    const adminNames = new Set(adminDecls.map((t) => t.name));

                    for (const name of [...OWNER_TOOL_NAMES, ...ADMIN_TOOL_NAMES, "list_wp_destinations"]) {
                        expect(adminNames.has(name), `provider-less admin agent-manager must not declare ${name}`).toBe(false);
                    }
                    // Hazard 0: create_agent_session declaration (agent-manager-tools.ts) has NO toolsSandbox
                    const casDecl = adminDecls.find((t) => t.name === "create_agent_session");
                    expect(casDecl).toBeTruthy();
                    expect(Object.keys(casDecl.parameters.properties).sort()).toEqual(MAIN_CREATE_AGENT_SESSION_PROPS);
                    expect(casDecl.parameters.properties.toolsSandbox).toBeUndefined();

                    // Hazard 0: ManagedSession per-turn handler declaration (managed-session.ts) ALSO has NO toolsSandbox
                    const managedAdmin = noProv.manager.sessions.get(adminSess.sessionId);
                    expect(managedAdmin).toBeTruthy();
                    let bridgeCalls = [];
                    const perTurnTools = managedAdmin.buildToolHandlers(
                        { pendingActions: [] },
                        {
                            turnIndex: 0,
                            controlToolBridge: {
                                createAgentSession: async (args) => {
                                    bridgeCalls.push(args);
                                    // Mirror session-proxy.ts forwarding to client.createSession on provider-less worker
                                    try {
                                        await client.createSession({ owner: ADMIN, ...(args.toolsSandbox !== undefined ? { toolsSandbox: args.toolsSandbox } : {}) });
                                        return "CREATED";
                                    } catch (err) {
                                        return JSON.stringify({ code: err.code, retryable: Boolean(err.retryable), message: err.message });
                                    }
                                },
                            },
                        },
                    );
                    const casTurnTools = perTurnTools.filter((t) => t.name === "create_agent_session");
                    expect(casTurnTools.length).toBeGreaterThanOrEqual(2);
                    for (const t of casTurnTools) {
                        expect(Object.keys(t.parameters.properties).sort()).toEqual(MAIN_CREATE_AGENT_SESSION_PROPS);
                        expect(t.parameters.properties.toolsSandbox).toBeUndefined();
                    }
                    // The real per-turn handler is appended last (replaces the inspect-tools stub in the handler map)
                    const casTurnTool = casTurnTools.at(-1);

                    // Hazard 0: explicit toolsSandbox passed to create_agent_session when gate is off MUST refuse,
                    // never silently strip and create a Worker child!
                    const rawRefused = await casTurnTool.handler({
                        agent_name: "triager",
                        toolsSandbox: { kind: "dedicated", profileId: "p-wp-1" },
                    });
                    const refused = typeof rawRefused === "string" ? JSON.parse(rawRefused) : rawRefused;
                    expect(refused.code).toBe("PROFILE_UNAVAILABLE");
                    expect(bridgeCalls).toHaveLength(1);
                    expect(bridgeCalls[0].toolsSandbox).toEqual({ kind: "dedicated", profileId: "p-wp-1" });

                    // Baseline admin manager deep-equality
                    const baseAdminConfig = { toolNames: [], agentIdentity: "agent-manager" };
                    await baseline.manager.getOrCreate(adminSess.sessionId, baseAdminConfig, { turnIndex: 0 });
                    const baseAdminOffer = baseline.offeredConfigs.at(-1);
                    expect(adminDecls).toEqual(normalizeDeclarations(baseAdminOffer.tools));
                    expect(JSON.stringify(adminOffer.systemMessage)).toBe(JSON.stringify(baseAdminOffer.systemMessage));
                    expect(noProv.manager.sessionConfigs.get(adminSess.sessionId)?.featureToolFingerprint).toBe(
                        baseline.manager.sessionConfigs.get(adminSess.sessionId)?.featureToolFingerprint,
                    );
                } finally {
                    await baseline.close();
                }
            } finally {
                await noProv.close();
            }
        } finally {
            await client.stop();
        }
    });

    it("(iii) + Hazards 3,5,10: worker with one managed provider (registered before close) produces declarations byte-equal to 42e17a5d5 (and cross-worker Workflow tool refusal uses existing path)", { timeout: TIMEOUT }, async () => {
        const rows = new Map([
            ["sess-user", { sessionId: "sess-user", owner: { provider: "entra", subject: "ana-1", displayName: "Ana" }, isSystem: false, state: "idle", toolsSandboxKind: "null" }],
            ["sess-admin", { sessionId: "sess-admin", agentId: "agent-manager", owner: { provider: "entra", subject: "admin-1", displayName: "Admin" }, isSystem: false, state: "idle", toolsSandboxKind: "null" }],
        ]);
        const parityCatalog = {
            async getSession(id) { return rows.get(id) ?? null; },
            async getUserRole(o) { return { role: o?.subject === "admin-1" ? "admin" : "user", seenAt: new Date() }; },
            async getToolsSandbox() { return null; },
            async listToolsSandboxes() { return []; },
            async getToolsSandboxDefault() { return null; },
            async resolveEffectiveToolsSandboxSelection() { return { kind: "null" }; },
            async getSessionSandboxBinding() { return null; },
            async requireSessionSandboxBinding() { return { sessionId: "s", lifetimeId: "l", kind: "null", sandboxId: null, membershipState: "active" }; },
            async listToolsSandboxMembers() { return []; },
            async listToolsSandboxOpenCalls() { return []; },
            async listToolsSandboxPendingCleanup() { return []; },
            async setToolsSandboxDefault() {},
            async reserveSharedToolsSandbox() { throw new Error("unused"); },
        };

        // Register provider AFTER setToolsSandboxExtensions (before freeze) to prove Hazard 3!
        const withProv = createHarness({
            withManagedProvider: true,
            registerAfterExtensions: true,
            withHostContribution: false,
            customCatalog: parityCatalog,
        });
        const withoutProv = createHarness({
            withManagedProvider: false,
            withHostContribution: false,
            customCatalog: parityCatalog,
        });
        try {
            await withProv.manager.getOrCreate("sess-user", { toolNames: [] }, { turnIndex: 0 });
            const userDeclsWithProv = normalizeDeclarations(withProv.offeredConfigs.at(-1).tools);
            await withProv.manager.getOrCreate("sess-admin", { toolNames: [], agentIdentity: "agent-manager" }, { turnIndex: 0 });
            const adminDeclsWithProv = normalizeDeclarations(withProv.offeredConfigs.at(-1).tools);
            // Newer than that commit: the tool that lists identities.
            expect(adminDeclsWithProv.some((t) => t.name === "list_logical_identities")).toBe(true);
            expect(sha256Json(adminDeclsWithProv.filter((t) => t.name !== "list_logical_identities"))).toBe(EXPECTED_42E17A5D5_ADMIN_DECLS_SHA256);
            const casWithProv = adminDeclsWithProv.find((t) => t.name === "create_agent_session");
            expect(casWithProv.parameters.properties.toolsSandbox).toEqual(TOOLS_SANDBOX_SELECTION_SCHEMA);

            // Also verify byte savings vs provider-less worker on the exact same fixture!
            await withoutProv.manager.getOrCreate("sess-user", { toolNames: [] }, { turnIndex: 0 });
            // An ordinary session has the tools of main, with a provider too.
            expect(userDeclsWithProv).toEqual(normalizeDeclarations(withoutProv.offeredConfigs.at(-1).tools));
            await withoutProv.manager.getOrCreate("sess-admin", { toolNames: [], agentIdentity: "agent-manager" }, { turnIndex: 0 });
            const adminDeclsNoProv = normalizeDeclarations(withoutProv.offeredConfigs.at(-1).tools);

            const adminBytesSaved = Buffer.byteLength(JSON.stringify(adminDeclsWithProv), "utf8")
                - Buffer.byteLength(JSON.stringify(adminDeclsNoProv), "utf8");
            expect(adminBytesSaved).toBe(4941);

            // Hazard 5: Workflow binding of a management agent captured on provider-enabled worker holds owner sandbox tools;
            // resolving that tool against a provider-less worker's offered tools hits existing unavailable refusal!
            const grantedMeta = adminDeclsWithProv.map((d) => ({ name: d.name, input_schema: d.parameters ?? { type: "object", properties: {} } }));
            const offeredNoProvMeta = adminDeclsNoProv.map((d) => ({ name: d.name, input_schema: d.parameters ?? { type: "object", properties: {} } }));
            const capturedGrants = captureWorkflowTools(grantedMeta, []);
            expect(capturedGrants.some((g) => g.name === "list_tools_sandboxes")).toBe(true);
            expect(() => resolveWorkflowTool("list_tools_sandboxes", capturedGrants, offeredNoProvMeta, [])).toThrow(
                /unavailable or its contract changed since workflow admission/,
            );
        } finally {
            await withProv.close();
            await withoutProv.close();
        }
    });

    it("(iv) + Hazards 7,8: Dedicated AND Shared sessions on a worker whose provider registry has NO managed provider: an admin manager still gets owner + admin tools & create_agent_session.toolsSandbox, an ordinary agent none; unwired worker still fails closed", { timeout: TIMEOUT }, async () => {
        const fakeProv = makeFakeManagedProvider("runtime-only-prov");
        const creator = new PilotSwarmClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [fakeProv],
        });
        await creator.start();
        try {
            const dedSess = await creator.createSession({
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "p-wp-1" },
            });
            const adminDedSess = await creator.createSession({
                owner: ADMIN,
                toolsSandbox: { kind: "dedicated", profileId: "p-wp-1" },
            });
            const sharedBox = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                name: `wp-shared-${crypto.randomBytes(4).toString("hex")}`,
                providerId: fakeProv.id,
                profileId: "p-wp-1",
                profileRevision: "r1",
                requestKey: `ik-wp-sh-${crypto.randomBytes(4).toString("hex")}`,
                inputHash: "hash-wp-sh",
            });
            await catalog.completeSharedToolsSandboxRetention({
                sandboxId: sharedBox.sandbox.sandboxId,
                workspaceRef: "ws-wp-shared",
                workspaceRevision: "rev-1",
                workspaceSummary: null,
            });
            const sharedSess = await creator.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: sharedBox.sandbox.sandboxId },
            });

            // 1. Worker whose toolsSandboxProviderRegistry has NO managed provider (only built-in Null),
            //    with runtime wired so Dedicated & Shared sessions can open: rule (b) STILL grants a management agent its tools!
            const ruleB = createHarness({
                withManagedProvider: false,
                withHostContribution: true,
                wireManagedRuntimeForProvider: fakeProv,
            });
            try {
                // Dedicated user session
                await ruleB.manager.getOrCreate(dedSess.sessionId, { toolNames: [] }, { turnIndex: 0 });
                const dedOffer = ruleB.offeredConfigs.at(-1);
                const dedTools = Array.isArray(dedOffer.tools) ? dedOffer.tools : dedOffer.tools.definitions;
                const dedNames = new Set(dedTools.map((t) => t.name));
                for (const name of [...OWNER_TOOL_NAMES, ...ADMIN_TOOL_NAMES]) {
                    expect(dedNames.has(name), `Dedicated session must not have ${name}`).toBe(false);
                }

                // Shared user session
                await ruleB.manager.getOrCreate(sharedSess.sessionId, { toolNames: [] }, { turnIndex: 0 });
                const shOffer = ruleB.offeredConfigs.at(-1);
                const shTools = Array.isArray(shOffer.tools) ? shOffer.tools : shOffer.tools.definitions;
                const shNames = new Set(shTools.map((t) => t.name));
                for (const name of [...OWNER_TOOL_NAMES, ...ADMIN_TOOL_NAMES]) {
                    expect(shNames.has(name), `Shared session must not have ${name}`).toBe(false);
                }

                // Dedicated admin management agent session -> gets owner + admin + host + create_agent_session.toolsSandbox!
                await ruleB.manager.getOrCreate(adminDedSess.sessionId, { toolNames: [], agentIdentity: "agent-manager" }, { turnIndex: 0 });
                const admDedOffer = ruleB.offeredConfigs.at(-1);
                const admDedTools = Array.isArray(admDedOffer.tools) ? admDedOffer.tools : admDedOffer.tools.definitions;
                const admDedNames = new Set(admDedTools.map((t) => t.name));
                for (const name of [...OWNER_TOOL_NAMES, ...ADMIN_TOOL_NAMES, "list_wp_destinations"]) {
                    expect(admDedNames.has(name), `Dedicated admin manager on registry-empty worker missing ${name}`).toBe(true);
                }
                const casAdmDed = admDedTools.find((t) => t.name === "create_agent_session");
                expect(casAdmDed.parameters.properties.toolsSandbox).toEqual(TOOLS_SANDBOX_SELECTION_SCHEMA);
            } finally {
                await ruleB.close();
            }

            // 2. Hazard 7: Unwired provider-less worker still fails closed on Dedicated/Shared with SANDBOX_BINDING_MISSING!
            const unwired = createHarness({ withManagedProvider: false });
            try {
                await expect(
                    unwired.manager.getOrCreate(dedSess.sessionId, { toolNames: [] }, { turnIndex: 0 }),
                ).rejects.toMatchObject({ code: "SANDBOX_BINDING_MISSING" });
            } finally {
                await unwired.close();
            }
        } finally {
            await creator.stop();
        }
    });
});
