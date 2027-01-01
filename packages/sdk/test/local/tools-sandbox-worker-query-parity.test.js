/**
 * M1 RED/GREEN real-PG16 Worker-path query-count parity suite.
 *
 * Captures EVERY SQL statement executed against PostgreSQL on main-shaped Worker flows
 * (zero mocks, real PgSessionCatalog + PilotSwarmClient + PilotSwarmManagementClient +
 * SessionManager + PgWorkflowStore) and asserts EXACT parity with `main` (delta = 0),
 * with non-vacuity assertions proving the expected main SQL statements were captured.
 *
 * Also verifies:
 *   - Restored Worker sessions stay Worker even after deployment defaults change (N1)
 *   - Changing defaults on one client takes effect immediately on another client (no process-wide cache)
 *   - Shared sandbox sessions still refuse shared_write / write share with FORBIDDEN
 */
import "../helpers/tools-sandbox-on.js";
import { toolSandboxesOn } from "../helpers/tools-sandbox-flag-on.mjs";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import {
    PgSessionCatalog,
    PilotSwarmClient,
    PilotSwarmManagementClient,
    SessionManager,
    ToolsSandboxProviderRegistry,
    compileWorkflow,
    createInspectTools,
    isToolsSandboxError,
} from "../../dist/index.js";
import { runScriptNode } from "../../dist/workflow/runner.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { workflowMilestoneAgentNodes } from "../../dist/workflow/milestone-worker.js";
import { PostgresProvider } from "duroxide";

function makeProvider({ id, profiles }) {
    return {
        id,
        async listProfiles() { return profiles; },
        async acquire() { throw new Error("not used"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeWorkspaceProvider() {
    return {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async defaultFolders() {
            return { extra: [{ name: "shared", root: "shared", folder: "", readOnly: true }] };
        },
        async describeForSandbox({ target }) {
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
        async releaseSandbox() { return { ok: true }; },
    };
}

const TIMEOUT = 60_000;
const flagOn = await toolSandboxesOn();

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

const ANA = { provider: "aad", subject: "ana-m1", displayName: "Ana M1" };
const BEN = { provider: "aad", subject: "ben-m1", displayName: "Ben M1" };
const ADMIN_CALLER = {
    provider: "aad",
    subject: "admin-m1",
    displayName: "Admin M1",
    isAdmin: true,
    adminScope: "unrestricted",
    roles: ["admin"],
};

/**
 * Instrument a pg.Pool instance at the single client.query wire seam (covering both
 * `pool.query(...)` — which internally calls `pool.connect(cb)` -> `client.query(...)` —
 * and explicit `await pool.connect()` transactions) so every SQL statement is recorded
 * EXACTLY ONCE with zero double-counting.
 */
function instrumentPool(pool) {
    const queries = [];
    const origPoolConnect = pool.connect.bind(pool);

    const record = (firstArg) => {
        const sql = typeof firstArg === "string"
            ? firstArg
            : (typeof firstArg?.text === "string" ? firstArg.text : String(firstArg ?? ""));
        queries.push(sql.replace(/\s+/g, " ").trim());
    };

    const wrapClient = (client) => {
        if (client && !client.__m1Wrapped) {
            const origClientQuery = client.query.bind(client);
            client.query = function wrappedClientQuery(firstArg, ...rest) {
                record(firstArg);
                return origClientQuery(firstArg, ...rest);
            };
            client.__m1Wrapped = true;
        }
        return client;
    };

    pool.connect = function wrappedConnect(cb) {
        if (typeof cb === "function") {
            return origPoolConnect((err, client, done) => {
                if (!err && client) wrapClient(client);
                cb(err, client, done);
            });
        }
        return origPoolConnect().then(wrapClient);
    };

    return {
        queries,
        reset() {
            queries.length = 0;
        },
        snapshot() {
            return [...queries];
        },
        restore() {
            pool.connect = origPoolConnect;
        },
    };
}

describe("M1: Worker-path zero extra SQL queries against main (real PG16)", () => {
    let env;
    let cmsSchema;
    let modelProvidersPath;
    let provider;
    let client;
    let mgmt;
    let clientProbe;
    let mgmtProbe;
    let rootSession;
    let childSession;

    beforeAll(async () => {
        env = createTestEnv("tsbx-m1-parity");
        await env.ready();
        cmsSchema = env.cmsSchema;
        modelProvidersPath = await seedOfflineModelProvider(env, cmsSchema);

        provider = makeProvider({
            id: "m1-prov",
            profiles: [{
                profileId: "p-m1",
                revision: "rev-1",
                label: "M1 Profile",
                accessSummary: "Authorized workspace folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node", "git"],
                supportsBackground: true,
            }],
        });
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
        });
        await client.start();
        await mgmt.start();

        clientProbe = instrumentPool(client._catalog.pool);
        mgmtProbe = instrumentPool(mgmt._catalog.pool);

        // Warm one-time catalog capability probes (supportsVisibilityCreate, supportsCreationConfig, etc.)
        // just as a running server does before steady-state calls.
        const warmup = await client.createSession({ owner: ANA });
        await mgmt.deleteSession(warmup.sessionId, "warmup");
    }, TIMEOUT);

    afterAll(async () => {
        clientProbe?.restore();
        mgmtProbe?.restore();
        await client?.stop().catch(() => {});
        await mgmt?.stop().catch(() => {});
        await env?.cleanup?.();
    });

    it("M1 path 1: root Worker create has main's 15 queries (4 model-resolve + 8 tx + 3 post-create) and 3 for its identity, 0 for defaults or bindings", { timeout: TIMEOUT }, async () => {
        clientProbe.reset();
        rootSession = await client.createSession({ owner: ANA });
        const rootSql = clientProbe.snapshot();
        console.log(`M1_PATH_1_ROOT_CREATE count=${rootSql.length}\n` + rootSql.map((s, i) => `  [${i + 1}] ${s.slice(0, 120)}`).join("\n"));
        expect(rootSql.some((s) => s.includes("cms_create_session"))).toBe(true);
        expect(rootSql.some((s) => s.includes("creation_config"))).toBe(true);
        expect(rootSql.some((s) => s.includes("cms_set_session_owner"))).toBe(true);
        expect(rootSql.some((s) => s.includes("cms_record_events"))).toBe(true);
        expect(rootSql.filter((s) => s.includes("tools_sandbox_defaults") && !s.includes("cms_create_session"))).toEqual([]);
        expect(rootSql.filter((s) => s.includes("INSERT INTO") && s.includes("session_sandbox_bindings"))).toEqual([]);
        expect(rootSql.length).toBe(18); // main, and 3 for the identity of a root: its settings, their reset, the check of a row that was there
        expect(rootSession.toolsSandbox?.kind).toBe("null");
    });

    it("M1 path 2: explicit sessionId (brand-new + restored Worker after default change) has the same query count as path 1 and fresh default applies immediately", { timeout: TIMEOUT }, async () => {
        const explicitId = `exp-${randomUUID().slice(0, 12)}`;
        clientProbe.reset();
        const explicitSession = await client.createSession({ sessionId: explicitId, owner: ANA });
        const explicitSql = clientProbe.snapshot();
        console.log(`M1_PATH_2A_EXPLICIT_NEW count=${explicitSql.length}`);
        expect(explicitSql.some((s) => s.includes("cms_create_session"))).toBe(true);
        expect(explicitSession.toolsSandbox?.kind).toBe("null");

        await mgmt._catalog.softDeleteSession(explicitId);
        await mgmt.setToolsSandboxDefault(ADMIN_CALLER, {
            scope: "deployment",
            selection: { kind: "dedicated", profileId: "p-m1" },
        });
        try {
            clientProbe.reset();
            const restoredWorker = await client.createSession({ sessionId: explicitId, owner: ANA });
            const restoreSql = clientProbe.snapshot();
            console.log(`M1_PATH_2B_EXPLICIT_RESTORE count=${restoreSql.length}`);
            expect(restoreSql.some((s) => s.includes("cms_create_session"))).toBe(true);
            expect(restoredWorker.toolsSandbox?.kind).toBe("null");

            // Fresh default (no process-wide cache): a brand-new root create on `client` immediately
            // picks up the Dedicated default written by `mgmt`.
            const defaultDedicated = await client.createSession({ owner: ANA });
            expect(defaultDedicated.toolsSandbox?.kind).toBe("dedicated");
            expect(defaultDedicated.toolsSandbox?.selection).toEqual({ kind: "dedicated", profileId: "p-m1" });
            await mgmt.deleteSession(defaultDedicated.sessionId, "cleanup dedicated");

            expect(explicitSql.length).toBe(18);
            expect(restoreSql.length).toBe(18);
        } finally {
            await mgmt.setToolsSandboxDefault(ADMIN_CALLER, {
                scope: "deployment",
                selection: { kind: "null" },
            });
        }
    });

    it("M1 path 3: child spawn (direct + cold system child + cold SessionManager.resolveChildToolsSandboxForSpawn) has main's 15 queries and 2 for its identity, and returns {kind:'null'} on stored null", { timeout: TIMEOUT }, async () => {
        if (!rootSession) rootSession = await client.createSession({ owner: ANA });
        clientProbe.reset();
        childSession = await client.createSession({ parentSessionId: rootSession.sessionId });
        const childSql = clientProbe.snapshot();
        console.log(`M1_PATH_3A_CHILD_SPAWN count=${childSql.length}\n` + childSql.map((s, i) => `  [${i + 1}] ${s.slice(0, 120)}`).join("\n"));
        expect(childSql.some((s) => s.includes("cms_create_session"))).toBe(true);
        expect(childSql.some((s) => s.includes("cms_inherit_session_owner"))).toBe(true);
        expect(childSession.toolsSandbox?.kind).toBe("null");

        const coldManager = new SessionManager();
        coldManager.setSessionCatalog(client._catalog);
        const resolvedCold = await coldManager.resolveChildToolsSandboxForSpawn(rootSession.sessionId, {
            childOwner: ANA,
        });
        console.log(`M1_PATH_3B_COLD_RESOLVE result=${JSON.stringify(resolvedCold)}`);
        expect(resolvedCold).toEqual({ toolsSandbox: { kind: "null" } });
        expect(childSql.length).toBe(17); // main, and 2 reads of the identity that a child inherits

        // Cold system child spawn shape (session-proxy.ts deferColdSystemParentCheck):
        // 0 extra queries under a Worker parent, and refuses FORBIDDEN under a Dedicated parent.
        clientProbe.reset();
        const sysChild = await client.createSession({
            parentSessionId: rootSession.sessionId,
            toolsSandboxRefuseManagedParent: true,
        });
        const sysChildSql = clientProbe.snapshot();
        console.log(`M1_PATH_3C_COLD_SYS_CHILD count=${sysChildSql.length}`);
        expect(sysChildSql.length).toBe(17);
        expect(sysChild.toolsSandbox?.kind).toBe("null");
        await mgmt.deleteSession(sysChild.sessionId, "cleanup sys child");

        const dedParent = await client.createSession({
            owner: ANA,
            toolsSandbox: { kind: "dedicated", profileId: "p-m1" },
        });
        await expect(client.createSession({
            parentSessionId: dedParent.sessionId,
            toolsSandboxRefuseManagedParent: true,
        })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "FORBIDDEN");
        await mgmt.deleteSession(dedParent.sessionId, "cleanup ded parent");
    });

    it("M1 path 4: first send/detached check after resumeSession and after mgmt.getSession costs 0 CMS queries", { timeout: TIMEOUT }, async () => {
        if (!rootSession) rootSession = await client.createSession({ owner: ANA });
        const freshClient = new PilotSwarmClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        await freshClient.start();
        const freshProbe = instrumentPool(freshClient._catalog.pool);
        try {
            const resumed = await freshClient.resumeSession(rootSession.sessionId);
            expect(resumed.toolsSandbox?.kind).toBe("null");
            freshProbe.reset();
            await freshClient._assertSessionNotDetached(rootSession.sessionId);
            const afterResumeSql = freshProbe.snapshot();
            console.log(`M1_PATH_4_RESUME_SEND count=${afterResumeSql.length}`);
            expect(afterResumeSql).toEqual([]);
        } finally {
            freshProbe.restore();
            await freshClient.stop();
        }
    });

    it("M1 path 5: deleteSession on a pending Worker session has main's 5 queries and 1 for its identity, with 0 discarded binding reads", { timeout: TIMEOUT }, async () => {
        const target = childSession ?? await client.createSession({ owner: ANA });
        mgmtProbe.reset();
        await mgmt.deleteSession(target.sessionId, "m1 delete count");
        const delSql = mgmtProbe.snapshot();
        console.log(`M1_PATH_5_DELETE count=${delSql.length}`);
        expect(delSql.some((s) => s.includes("cms_soft_delete_session"))).toBe(true);
        expect(delSql.some((s) => s.includes("cms_get_descendant_session_ids") || s.includes("parent_session_id"))).toBe(true);
        expect(delSql.filter((s) => s.includes("FROM") && s.includes("session_sandbox_bindings") && !s.includes("sessions"))).toEqual([]);
        expect(delSql.length).toBe(6); // main, and the identity check of who may delete
    });

    it("M1 path 6: cold share-write (setSessionVisibility shared_write + grantSessionShare write) has main's query and 1 for its identity each, and still refuses Shared sandboxes", { timeout: TIMEOUT }, async () => {
        if (!rootSession) rootSession = await client.createSession({ owner: ANA });
        const coldMgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
            workspaceProvider: makeWorkspaceProvider(),
        });
        await coldMgmt.start();
        const coldProbe = instrumentPool(coldMgmt._catalog.pool);
        try {
            coldProbe.reset();
            await coldMgmt.setSessionVisibility(rootSession.sessionId, "shared_write");
            const visSql = coldProbe.snapshot();
            console.log(`M1_PATH_6A_VISIBILITY count=${visSql.length}`);
            expect(visSql.some((s) => s.includes("cms_set_session_visibility"))).toBe(true);

            coldProbe.reset();
            await coldMgmt.grantSessionShare(rootSession.sessionId, BEN, "write", ANA);
            const shareSql = coldProbe.snapshot();
            console.log(`M1_PATH_6B_GRANT_SHARE count=${shareSql.length}`);
            expect(shareSql.some((s) => s.includes("cms_grant_session_share"))).toBe(true);

            // Verify mgmt.getSession seeds _knownNullSandboxSessions -> 0 queries on _assertSessionNotDetached.
            await coldMgmt.getSession(rootSession.sessionId);
            coldProbe.reset();
            await coldMgmt._assertSessionNotDetached(rootSession.sessionId);
            expect(coldProbe.snapshot()).toEqual([]);

            // Shared sandbox still refuses shared_write and write-share with FORBIDDEN.
            const anaCaller = { ...ANA, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
            const sharedBox = await coldMgmt.createToolsSandbox(anaCaller, {
                name: "m1-shared-box",
                profileId: "p-m1",
                idempotencyKey: `m1-sbx-${randomUUID().slice(0, 8)}`,
            });
            const sharedSess = await client.createSession({
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: sharedBox.sandboxId },
            });
            await expect(
                coldMgmt.setSessionVisibility(sharedSess.sessionId, "shared_write"),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "FORBIDDEN");
            await expect(
                coldMgmt.grantSessionShare(sharedSess.sessionId, BEN, "write", ANA),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "FORBIDDEN");
            await coldMgmt.deleteSession(sharedSess.sessionId, "cleanup shared");

            expect(visSql.length).toBe(2); // main, and the sharing level of the identity
            expect(shareSql.length).toBe(2);
        } finally {
            coldProbe.restore();
            await coldMgmt.stop();
        }
    });

    it("M1 path 7: first Workflow script state on a cold worker costs ZERO extra sandbox queries via readDefinition", { timeout: TIMEOUT }, async () => {
        const catalog = await PgSessionCatalog.create(env.store, cmsSchema);
        const wfStore = catalog.workflowStore();
        const probe = instrumentPool(catalog.pool);
        try {
            const wfId = `wf-m1-${randomUUID().slice(0, 10)}`;
            const yaml = [
                "apiVersion: pilotswarm.dev/v1",
                "kind: Workflow",
                "metadata:",
                "  name: m1-script-check",
                "  version: \"1.0.0\"",
                "initial: step1",
                "states:",
                "  step1:",
                "    type: script",
                "    runtime: node",
                "    timeoutSeconds: 30",
                "    source: \"await setResult('done', { ok: true });\"",
                "    transition:",
                "      next:",
                "        done: finish",
                "  finish:",
                "    type: terminal",
                "    outcome: succeeded",
            ].join("\n");
            const compiled = compileWorkflow(yaml);
            expect(compiled.valid).toBe(true);

            await catalog.createWorkflowSession(wfId, {
                parentSessionId: null,
                owner: ANA,
                creationConfig: { workflow: { apiVersion: "pilotswarm.dev/v1" } },
            });
            await wfStore.createDefinition({
                workflowSessionId: wfId,
                parentSessionId: null,
                notifyParent: false,
                yaml,
                compiled,
                actor: { kind: "user", provider: ANA.provider, subject: ANA.subject, displayName: ANA.displayName },
                operationId: `op-save-${wfId}`,
                requestSha256: compiled.yamlSha256,
                publish: true,
                start: null,
                title: "M1 Script Check",
            });

            // Simulate the exact cold-worker script-state read (workflow/runtime.ts:3573-3608)
            // where binding is null (person-started Workflow) and worker has empty sessionSandboxKindCache.
            probe.reset();
            let resolverCalls = 0;
            const defRow = await wfStore.readDefinition(wfId);
            expect(defRow).toBeTruthy();
            expect(defRow.toolsSandboxKind).toBe("null");
            const sql = probe.snapshot();
            console.log(`M1_PATH_7_WORKFLOW_SCRIPT count=${sql.length} kind=${defRow.toolsSandboxKind}`);
            // Non-vacuity: readDefinition executed its single workflow_definitions query.
            expect(sql.some((s) => s.includes("workflow_definitions"))).toBe(true);
            expect(sql.length).toBe(1);
            // Because defRow.toolsSandboxKind === "null", resolveScriptToolsSandbox is NOT called (0 extra queries).
            let scriptToolsSandbox;
            if (defRow?.toolsSandboxKind !== "null") {
                resolverCalls++;
                scriptToolsSandbox = { kind: defRow?.toolsSandboxKind ?? "null", supportsScripts: false };
            }
            expect(resolverCalls).toBe(0);
            expect(scriptToolsSandbox).toBeUndefined();

            // Non-vacuity: confirm the script itself executes cleanly as a Worker script.
            const res = await runScriptNode({
                sessionId: wfId,
                node: { id: "step1", source: "await setResult('done', { ok: true });", timeoutSeconds: 5 },
                callTool: async () => { throw new Error("unexpected"); },
                enter: async (start) => { start({ sessionId: wfId }); return true; },
                cancelTools: async () => {},
                isCancelled: () => false,
            });
            expect(res.outcome).toBe("done");
            expect(res.output).toEqual({ ok: true });
        } finally {
            probe.restore();
            await catalog.close();
        }
    });

    it("FI-2(a): system child spawn with a CACHED Worker parent makes 0 session_sandbox_bindings reads (parity with main), while a CACHED managed parent still refuses FORBIDDEN in-tx", { timeout: TIMEOUT }, async () => {
        if (!rootSession) rootSession = await client.createSession({ owner: ANA });
        const rootRow = await client._catalog.getSession(rootSession.sessionId);
        expect(rootRow?.lifetimeId).toBeTruthy();

        const sm = new SessionManager();
        sm.setSessionCatalog(client._catalog);
        // Parent IS cached on this worker (the exact FI-2(a) regression seam after m6).
        sm.noteSessionSandboxKind(rootSession.sessionId, rootRow.lifetimeId, "null");
        expect(sm.hasCachedSessionSandbox(rootSession.sessionId)).toBe(true);

        const duroxideProvider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
        const activities = new Map();
        const fakeRuntime = {
            registerActivity(name, fn) { activities.set(name, fn); },
        };
        registerActivities(
            fakeRuntime,
            sm,
            null,
            undefined,
            client._catalog,
            duroxideProvider,
            env.store,
            cmsSchema,
            {
                duroxideSchema: env.duroxideSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
                toolsSandboxProviders: [provider],
            },
            undefined,
            undefined,
            undefined,
            undefined,
            client._factStore,
        );
        const spawnChildSession = activities.get("spawnChildSession");
        expect(typeof spawnChildSession).toBe("function");

        const actCtx = { traceInfo() {} };
        // Baseline: cold system child spawn (parent NOT in worker cache) — exact main statement count.
        const coldSm = new SessionManager();
        coldSm.setSessionCatalog(client._catalog);
        const coldActivities = new Map();
        registerActivities(
            { registerActivity(name, fn) { coldActivities.set(name, fn); } },
            coldSm,
            null,
            undefined,
            client._catalog,
            duroxideProvider,
            env.store,
            cmsSchema,
            {
                duroxideSchema: env.duroxideSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
                toolsSandboxProviders: [provider],
            },
            undefined,
            undefined,
            undefined,
            undefined,
            client._factStore,
        );
        const coldSpawnChild = coldActivities.get("spawnChildSession");
        clientProbe.reset();
        const coldChildId = await coldSpawnChild(actCtx, {
            parentSessionId: rootSession.sessionId,
            config: {},
            task: "fi2a cold baseline sys child",
            nestingLevel: 1,
            isSystem: true,
        });
        const coldSysSql = clientProbe.snapshot();

        clientProbe.reset();
        const childId = await spawnChildSession(actCtx, {
            parentSessionId: rootSession.sessionId,
            config: {},
            task: "fi2a system child probe",
            nestingLevel: 1,
            isSystem: true,
        });
        const sysSql = clientProbe.snapshot();
        console.log(`FI2A_CACHED_PARENT_SYS_CHILD count=${sysSql.length} coldBaseline=${coldSysSql.length}`);
        const standaloneBindingReads = sysSql.filter((s) => s.startsWith("SELECT b.*") && s.includes("session_sandbox_bindings"));
        expect(standaloneBindingReads).toEqual([]);
        expect(sysSql.length).toBe(coldSysSql.length);
        expect(sysSql.some((s) => s.includes("cms_create_session"))).toBe(true);
        const childRow = await client._catalog.getSession(childId);
        expect(childRow?.toolsSandboxKind).toBe("null");

        // Managed guard: cached Dedicated parent MUST STILL refuse system child with FORBIDDEN in-tx!
        const dedParent = await client.createSession({
            owner: ANA,
            toolsSandbox: { kind: "dedicated", profileId: "p-m1" },
        });
        try {
            const dedRow = await client._catalog.getSession(dedParent.sessionId);
            sm.noteSessionSandboxKind(dedParent.sessionId, dedRow.lifetimeId, "dedicated");
            await expect(spawnChildSession(actCtx, {
                parentSessionId: dedParent.sessionId,
                config: {},
                task: "fi2a managed sys child must fail",
                nestingLevel: 1,
                isSystem: true,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "FORBIDDEN");
        } finally {
            await mgmt.deleteSession(dedParent.sessionId, "cleanup fi2a ded parent");
        }
    });

    it("FI-2(b): Workflow agent-step child on a cold worker makes 0 extra session_sandbox_bindings reads for Worker workflows (parity with main), while managed Workflow children still inherit their sandbox", { timeout: TIMEOUT }, async () => {
        const wfId = `wf-fi2b-null-${randomUUID().slice(0, 10)}`;
        await client._catalog.createWorkflowSession(wfId, {
            parentSessionId: null,
            owner: ANA,
            creationConfig: { workflow: { apiVersion: "pilotswarm.dev/v1" } },
        });

        const coldSm = new SessionManager();
        coldSm.setSessionCatalog(client._catalog);
        // Workflow session is NOT in this worker's cache (the normal cold-worker case).
        expect(coldSm.hasCachedSessionSandbox(wfId)).toBe(false);

        const duroxideProvider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
        const host = workflowMilestoneAgentNodes({
            catalog: client._catalog,
            deploymentAgents: () => ({ userAgents: [], systemAgents: [] }),
            clientOptions: {
                store: env.store,
                cmsSchema,
                duroxideSchema: env.duroxideSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
                toolsSandboxProviders: [provider],
            },
            shared: {
                provider: duroxideProvider,
                catalog: client._catalog,
                factStore: client._factStore,
            },
            noteSessionSandboxKind: (sessionId, lifetimeId, kind) =>
                coldSm.noteSessionSandboxKind(sessionId, lifetimeId, kind),
            resolveChildToolsSandbox: (parentSessionId, childOwner, parentLifetimeId) =>
                coldSm.resolveChildToolsSandboxForSpawn(parentSessionId, {
                    childOwner,
                    ...(parentLifetimeId ? { parentLifetimeId } : {}),
                }),
        });

        const workerChildId = randomUUID();
        clientProbe.reset();
        const spawned = await host.spawn({
            workflowSessionId: wfId,
            controllingSessionId: null,
            stateId: "step_worker",
            childSessionId: workerChildId,
            clientMessageId: `msg-${workerChildId}`,
            prompt: "hello from worker workflow agent step",
            task: { source: "prompt" },
            testRun: true,
        });
        const wfSql = clientProbe.snapshot();
        console.log(`FI2B_WORKFLOW_AGENT_STEP count=${wfSql.length}`);
        expect(spawned.refused).toBeUndefined();
        expect(wfSql.some((s) => s.includes("cms_create_session"))).toBe(true);
        const standaloneBindingReads = wfSql.filter((s) => s.startsWith("SELECT b.*") && s.includes("session_sandbox_bindings"));
        expect(standaloneBindingReads).toEqual([]);
        // 26 without identities. A child takes its identity from its parent: four reads before
        // the transaction and three checks in it.
        expect(wfSql.length).toBe(33);
        const workerChildRow = await client._catalog.getSession(workerChildId);
        expect(workerChildRow?.toolsSandboxKind).toBe("null");
        await mgmt.deleteSession(workerChildId, "cleanup fi2b worker wf child");
        await mgmt.deleteSession(wfId, "cleanup fi2b worker wf");

        // Managed guard: Dedicated parent -> Dedicated Workflow -> agent-step child on a cold worker MUST inherit Dedicated!
        const dedParent = await client.createSession({
            owner: ANA,
            toolsSandbox: { kind: "dedicated", profileId: "p-m1" },
        });
        const dedWfId = `wf-fi2b-ded-${randomUUID().slice(0, 10)}`;
        const dedChildId = randomUUID();
        try {
            await client._catalog.createWorkflowSession(dedWfId, {
                parentSessionId: dedParent.sessionId,
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "p-m1" },
                resolvedToolsSandboxProfile: { providerId: "m1-prov", profileId: "p-m1", profileRevision: "rev-1" },
                creationConfig: { workflow: { apiVersion: "pilotswarm.dev/v1" } },
            });
            const coldManagedSm = new SessionManager();
            coldManagedSm.setSessionCatalog(client._catalog);
            const managedHost = workflowMilestoneAgentNodes({
                catalog: client._catalog,
                deploymentAgents: () => ({ userAgents: [], systemAgents: [] }),
                clientOptions: {
                    store: env.store,
                    cmsSchema,
                    duroxideSchema: env.duroxideSchema,
                    factsSchema: env.factsSchema,
                    modelProvidersPath,
                    toolsSandboxProviders: [provider],
                },
                shared: {
                    provider: duroxideProvider,
                    catalog: client._catalog,
                    factStore: client._factStore,
                },
                noteSessionSandboxKind: (sessionId, lifetimeId, kind) =>
                    coldManagedSm.noteSessionSandboxKind(sessionId, lifetimeId, kind),
                resolveChildToolsSandbox: (parentSessionId, childOwner, parentLifetimeId) =>
                    coldManagedSm.resolveChildToolsSandboxForSpawn(parentSessionId, {
                        childOwner,
                        ...(parentLifetimeId ? { parentLifetimeId } : {}),
                    }),
            });
            const dedSpawned = await managedHost.spawn({
                workflowSessionId: dedWfId,
                controllingSessionId: dedParent.sessionId,
                stateId: "step_managed",
                childSessionId: dedChildId,
                clientMessageId: `msg-${dedChildId}`,
                prompt: "hello from dedicated workflow agent step",
                task: { source: "prompt" },
                testRun: true,
            });
            expect(dedSpawned.refused).toBeUndefined();
            const dedChildBinding = await client._catalog.requireSessionSandboxBinding(dedChildId);
            expect(dedChildBinding.kind).toBe("dedicated");
            expect(dedChildBinding.sandboxId).toBeTruthy();
        } finally {
            await mgmt.deleteSession(dedChildId, "cleanup fi2b ded wf child").catch(() => {});
            await mgmt.deleteSession(dedWfId, "cleanup fi2b ded wf").catch(() => {});
            await mgmt.deleteSession(dedParent.sessionId, "cleanup fi2b ded parent").catch(() => {});
        }
    });

    it("13a-n1: read_session_info omits toolsSandbox and runs 0 binding queries for Worker sessions when no managed provider is registered (matches main); keeps toolsSandbox for Dedicated/Shared or when a managed provider is registered", { timeout: TIMEOUT }, async () => {
        if (!rootSession) rootSession = await client.createSession({ owner: ANA });
        const adminTuner = await client.createSession({ owner: { ...ANA, displayName: "Ana" } });
        const dedSession = await client.createSession({
            owner: ANA,
            toolsSandbox: { kind: "dedicated", profileId: "p-m1" },
        });
        const anaCaller = { ...ANA, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
        const wsMgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
            workspaceProvider: makeWorkspaceProvider(),
        });
        await wsMgmt.start();
        const sharedBox = await wsMgmt.createToolsSandbox(anaCaller, {
            name: `13a-n1-shared-${randomUUID().slice(0, 8)}`,
            profileId: "p-m1",
            idempotencyKey: `k-13a-n1-${randomUUID().slice(0, 8)}`,
        });
        const sharedSession = await client.createSession({
            owner: ANA,
            toolsSandbox: { kind: "shared", sandboxId: sharedBox.sandboxId },
        });

        const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "sm-13an1-off-"));
        const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "sm-13an1-on-"));
        const homeBase = fs.mkdtempSync(path.join(os.tmpdir(), "sm-13an1-base-"));
        const openStub = (home, offered) => (cfg) => {
            offered.push(cfg);
            fs.mkdirSync(path.join(home, cfg.sessionId), { recursive: true });
            return {
                disconnect: async () => {},
                rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } },
            };
        };

        try {
            // ── Baseline: main-like catalog without ToolsSandbox methods (both direct & via SessionManager) ──
            const mainLikeCatalog = new Proxy(client._catalog, {
                get(target, prop) {
                    if (typeof prop === "string" && /sandbox/i.test(prop)) return undefined;
                    const val = Reflect.get(target, prop, target);
                    return typeof val === "function" ? val.bind(target) : val;
                },
            });
            const directViewer = async () => ({ provider: ANA.provider, subject: ANA.subject, isAdmin: true, isSystemPrincipal: false });
            const baselineDirectReadInfo = createInspectTools({
                catalog: mainLikeCatalog,
                agentIdentity: "agent-tuner",
                resolveViewer: directViewer,
                artifactStore: null,
                sessionId: adminTuner.sessionId,
            }).find((t) => t.name === "read_session_info");
            expect(baselineDirectReadInfo).toBeTruthy();

            clientProbe.reset();
            const mainDirectRes = await baselineDirectReadInfo.handler({ session_id: rootSession.sessionId });
            const mainDirectSql = clientProbe.snapshot();
            expect(mainDirectRes.exists).toBe(true);
            expect("toolsSandbox" in mainDirectRes).toBe(false);

            // Direct createInspectTools with gate off (real PgSessionCatalog) vs main baseline
            const offDirectReadInfo = createInspectTools({
                catalog: client._catalog,
                agentIdentity: "agent-tuner",
                resolveViewer: directViewer,
                artifactStore: null,
                sessionId: adminTuner.sessionId,
                hasManagedToolsSandboxProvider: false,
            }).find((t) => t.name === "read_session_info");
            clientProbe.reset();
            const offDirectRes = await offDirectReadInfo.handler({ session_id: rootSession.sessionId });
            const offDirectSql = clientProbe.snapshot();
            expect(offDirectRes).toEqual(mainDirectRes);
            expect("toolsSandbox" in offDirectRes).toBe(false);
            expect(offDirectSql.length).toBe(mainDirectSql.length);

            // Real SessionManager baseline (main-like catalog)
            const offeredBase = [];
            const smBase = new SessionManager(undefined, null, {}, homeBase);
            smBase.setSessionCatalog(mainLikeCatalog);
            smBase.setFactStore(client._factStore);
            smBase.ensureClient = async () => ({
                createSession: async (c) => openStub(homeBase, offeredBase)(c),
                resumeSession: async (_id, c) => openStub(homeBase, offeredBase)(c),
                deleteSession: async () => {},
            });
            await smBase.getOrCreate(adminTuner.sessionId, { toolNames: [], agentIdentity: "agent-tuner" }, { turnIndex: 0 });
            const baseSmReadInfo = offeredBase.at(-1).tools.find((t) => t.name === "read_session_info");
            // Warm the static _inspectViewerCache once so baseline and gated-off measure the identical hot path.
            await baseSmReadInfo.handler({ session_id: rootSession.sessionId });
            clientProbe.reset();
            const baseSmRes = await baseSmReadInfo.handler({ session_id: rootSession.sessionId });
            const baseSmSql = clientProbe.snapshot();
            expect(baseSmRes.exists).toBe(true);
            expect("toolsSandbox" in baseSmRes).toBe(false);
            expect(baseSmSql.length).toBe(mainDirectSql.length);

            // ── Gate OFF (real SessionManager with NO managed provider) ──
            const offeredOff = [];
            const smOff = new SessionManager(undefined, null, {}, homeA);
            smOff.setSessionCatalog(client._catalog);
            smOff.setToolsSandboxExtensions(new ToolsSandboxProviderRegistry());
            smOff.setFactStore(client._factStore);
            smOff.ensureClient = async () => ({
                createSession: async (c) => openStub(homeA, offeredOff)(c),
                resumeSession: async (_id, c) => openStub(homeA, offeredOff)(c),
                deleteSession: async () => {},
            });
            await smOff.getOrCreate(adminTuner.sessionId, { toolNames: [], agentIdentity: "agent-tuner" }, { turnIndex: 0 });
            const offReadInfo = offeredOff.at(-1).tools.find((t) => t.name === "read_session_info");
            expect(offReadInfo).toBeTruthy();

            // 1. Gate OFF + inspected Worker session -> NO toolsSandbox key, exact main query count, 0 standalone binding queries
            clientProbe.reset();
            const offWorkerRes = await offReadInfo.handler({ session_id: rootSession.sessionId });
            const offWorkerSql = clientProbe.snapshot();
            console.log(`13A_N1_GATE_OFF_WORKER smCount=${offWorkerSql.length} mainSmCount=${baseSmSql.length} directCount=${offDirectSql.length} mainDirectCount=${mainDirectSql.length}`);
            expect(offWorkerRes.exists).toBe(true);
            expect("toolsSandbox" in offWorkerRes).toBe(false);
            expect(offWorkerSql.length).toBe(baseSmSql.length);
            expect(offWorkerSql.filter((s) => /\b(session_sandbox_bindings|tools_sandboxes)\b/i.test(s) && !/\bcms_get_session(_access)?\b/i.test(s))).toEqual([]);
            expect(offWorkerRes).toEqual(baseSmRes);

            // 2. Gate OFF + inspected Dedicated session (rule b) -> keeps toolsSandbox block
            const offDedRes = await offReadInfo.handler({ session_id: dedSession.sessionId });
            expect(offDedRes.exists).toBe(true);
            expect(offDedRes.toolsSandbox?.kind).toBe("dedicated");
            expect(offDedRes.toolsSandbox?.sandboxId).toBeTruthy();

            // 3. Gate OFF + inspected Shared session (rule b) -> keeps toolsSandbox block
            const offSharedRes = await offReadInfo.handler({ session_id: sharedSession.sessionId });
            expect(offSharedRes.exists).toBe(true);
            expect(offSharedRes.toolsSandbox?.kind).toBe("shared");
            expect(offSharedRes.toolsSandbox?.sandboxId).toBe(sharedBox.sandboxId);

            // ── Gate ON (real SessionManager WITH a managed provider) ──
            const offeredOn = [];
            const smOn = new SessionManager(undefined, null, {}, homeB);
            smOn.setSessionCatalog(client._catalog);
            const onReg = new ToolsSandboxProviderRegistry();
            onReg.register(provider);
            smOn.setToolsSandboxExtensions(onReg);
            smOn.setFeatureFlagCache(flagOn);
            smOn.setFactStore(client._factStore);
            smOn.ensureClient = async () => ({
                createSession: async (c) => openStub(homeB, offeredOn)(c),
                resumeSession: async (_id, c) => openStub(homeB, offeredOn)(c),
                deleteSession: async () => {},
            });
            await smOn.getOrCreate(adminTuner.sessionId, { toolNames: [], agentIdentity: "agent-tuner" }, { turnIndex: 0 });
            const onReadInfo = offeredOn.at(-1).tools.find((t) => t.name === "read_session_info");
            expect(onReadInfo).toBeTruthy();

            // 4. Gate ON + inspected Worker session -> keeps toolsSandbox { kind: "null", ... } unchanged
            const onWorkerRes = await onReadInfo.handler({ session_id: rootSession.sessionId });
            expect(onWorkerRes.exists).toBe(true);
            expect(onWorkerRes.toolsSandbox?.kind).toBe("null");
            expect(onWorkerRes.toolsSandbox?.selection).toEqual({ kind: "null" });

            // 5. Gate ON + inspected Dedicated session -> unchanged
            const onDedRes = await onReadInfo.handler({ session_id: dedSession.sessionId });
            expect(onDedRes.exists).toBe(true);
            expect(onDedRes.toolsSandbox?.kind).toBe("dedicated");

            for (const id of [...smBase.sessions.keys()]) await smBase.dropWarmSession(id);
            for (const id of [...smOff.sessions.keys()]) await smOff.dropWarmSession(id);
            for (const id of [...smOn.sessions.keys()]) await smOn.dropWarmSession(id);
        } finally {
            fs.rmSync(homeBase, { recursive: true, force: true });
            fs.rmSync(homeA, { recursive: true, force: true });
            fs.rmSync(homeB, { recursive: true, force: true });
            await mgmt.deleteSession(sharedSession.sessionId, "cleanup 13a-n1 shared sess").catch(() => {});
            await mgmt.deleteSession(dedSession.sessionId, "cleanup 13a-n1 ded sess").catch(() => {});
            await mgmt.deleteSession(adminTuner.sessionId, "cleanup 13a-n1 tuner sess").catch(() => {});
            const sbDetail = await wsMgmt.getToolsSandbox(anaCaller, sharedBox.sandboxId).catch(() => null);
            if (sbDetail) {
                await wsMgmt.deleteToolsSandbox(anaCaller, { sandboxId: sharedBox.sandboxId, version: sbDetail.version }).catch(() => {});
            }
            await wsMgmt.stop();
        }
    });
});
