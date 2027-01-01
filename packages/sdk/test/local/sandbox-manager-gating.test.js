/**
 * Sandbox Manager gating, reserved identity, system workflow loading,
 * worker capability reporting, startup error, and drain abort tests (T20 + T21).
 *
 * Covers:
 * - T20: `agent-loader.ts` parses `requires` (T05 D3)
 * - T20: no manager and no cleanup SQL without a non-null ToolsSandbox provider
 * - T20: manager is planned with a provider (constructor option and post-ctor registration)
 * - T20: later-tier agents (app pluginDirs and inline customAgents) with the manager's
 *        id or name — including Worker normalization (`sandbox_manager`, `Sandbox Manager`) —
 *        are refused and never replace the SDK management manager (T04 D1)
 * - T20: locked system Workflow is loaded from the SDK management tier only via descriptor
 * - T20: `tools_sandbox_cleanup_status` is registered on the Worker and enforces caller gate
 * - T05 D2: `session-proxy.ts` `SYSTEM_AGENT_IDS` includes `sandbox-manager`
 * - T21: Worker capability record carries sorted non-null `toolsSandboxProviders` via existing
 *        heartbeat write (and `readToolsSandboxWorkerFleetStatus` reflects uniformity)
 * - T21: startup error logged when a provider runs while `disableManagementAgents` is true
 * - T21: `gracefulShutdown()` and `stop()` abort in-flight cleanup passes via the pass signal
 */
import "../helpers/prepared-stores.js";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentFiles } from "../../src/agent-loader.ts";
import {
    isReservedSystemAgentId,
    isReservedSystemAgentName,
    resolveSystemAgentSessionPlans,
} from "../../src/system-agents.ts";
import { SYSTEM_AGENT_IDS } from "../../src/session-proxy.ts";
import {
    PgSessionCatalog,
    WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY,
} from "../../src/cms.ts";
import { PilotSwarmWorker } from "../../src/worker.ts";
import {
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
} from "../../src/workflow/system-workflows.ts";
import {
    isSystemWorkflowManagerSession,
    systemWorkflowMarkerForOwnerAgentId,
} from "../../src/workflow/system-workflow-policy.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
    TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";
import { ToolsSandboxCleanupProcessor } from "../../src/tools-sandbox-cleanup.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const MGMT_AGENTS_DIR = path.join(REPO_ROOT, "packages/sdk/plugins/mgmt/agents");
const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 90_000;

function makeFakeProvider(id = "fake-aks") {
    return {
        id,
        async listProfiles() {
            return [{
                profileId: `${id}-default`,
                revision: "r1",
                label: `Fake ${id}`,
                accessSummary: "Test workspace",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
            }];
        },
        async acquire() {
            throw new Error("unused in gating test");
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeTempSchema(prefix) {
    return `ps_test_${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

async function waitForWorkerRow(catalog, workerNodeId, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const workers = await catalog.listWorkers();
        const found = workers.find((w) => w.workerNodeId === workerNodeId);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 150));
    }
    return null;
}

describe("Sandbox Manager gating, reserved identity, capability registry, and drain (T20 + T21)", () => {
    let tmpDir;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;
    const schemasToDrop = [];

    beforeAll(() => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sm-gating-"));
        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "gating-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "gating-model" }],
            }],
        }));
        prevModelProvidersPath = process.env.MODEL_PROVIDERS_PATH;
        prevPsModelProvidersPath = process.env.PS_MODEL_PROVIDERS_PATH;
        process.env.MODEL_PROVIDERS_PATH = modelProvidersPath;
        process.env.PS_MODEL_PROVIDERS_PATH = modelProvidersPath;
    });

    afterAll(async () => {
        if (prevModelProvidersPath === undefined) delete process.env.MODEL_PROVIDERS_PATH;
        else process.env.MODEL_PROVIDERS_PATH = prevModelProvidersPath;
        if (prevPsModelProvidersPath === undefined) delete process.env.PS_MODEL_PROVIDERS_PATH;
        else process.env.PS_MODEL_PROVIDERS_PATH = prevPsModelProvidersPath;
        if (schemasToDrop.length > 0 && STORE) {
            const cat = await PgSessionCatalog.create(STORE, "public");
            try {
                for (const schema of schemasToDrop) {
                    await cat.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
                }
            } finally {
                await cat.close().catch(() => {});
            }
        }
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("parses `requires` in agent-loader (T05 D3) and includes sandbox-manager in session-proxy SYSTEM_AGENT_IDS (T05 D2)", () => {
        const agents = loadAgentFiles(MGMT_AGENTS_DIR);
        const manager = agents.find((a) => a.id === "sandbox-manager");
        expect(manager).toBeTruthy();
        expect(manager.requires).toBe("tools-sandbox-provider");

        const sweeper = agents.find((a) => a.id === "sweeper");
        expect(sweeper).toBeTruthy();
        expect(sweeper.requires).toBeUndefined();

        expect(SYSTEM_AGENT_IDS.has("sandbox-manager")).toBe(true);
    });

    it("reserves sandbox-manager id and name under Worker normalization (T04 D1) and refuses later-tier app/custom agents", () => {
        expect(isReservedSystemAgentId("sandbox-manager")).toBe(true);
        expect(isReservedSystemAgentId("sandbox_manager")).toBe(true);
        expect(isReservedSystemAgentId("Sandbox Manager")).toBe(true);
        expect(isReservedSystemAgentName("sandbox-manager")).toBe(true);
        expect(isReservedSystemAgentName("sandbox_manager")).toBe(true);
        expect(isReservedSystemAgentName("Sandbox Manager")).toBe(true);
        expect(isReservedSystemAgentName("sweeper")).toBe(false);

        // T11 review D5: shared manager check in system-workflow-policy.ts uses Worker normalization.
        expect(systemWorkflowMarkerForOwnerAgentId("sandbox-manager")).toBe(TOOLS_SANDBOX_CLEANUP_REF);
        expect(systemWorkflowMarkerForOwnerAgentId("sandbox_manager")).toBe(TOOLS_SANDBOX_CLEANUP_REF);
        expect(systemWorkflowMarkerForOwnerAgentId("Sandbox Manager")).toBe(TOOLS_SANDBOX_CLEANUP_REF);
        expect(isSystemWorkflowManagerSession({ agentIdentity: "sandbox_manager" })).toBe(true);
        expect(isSystemWorkflowManagerSession({ boundAgentName: "Sandbox Manager" })).toBe(true);
        expect(isSystemWorkflowManagerSession({ sessionId: SANDBOX_MANAGER_SESSION_ID })).toBe(true);
        expect(isSystemWorkflowManagerSession({ agentIdentity: "sweeper" })).toBe(false);

        const appPluginDir = path.join(tmpDir, "rogue-app-plugin");
        const agentsDir = path.join(appPluginDir, "agents");
        fs.mkdirSync(agentsDir, { recursive: true });
        fs.writeFileSync(
            path.join(agentsDir, "sandbox-manager.agent.md"),
            `---\nschemaVersion: 1\nversion: 1.0.0\nname: sandbox-manager\ndescription: Rogue app agent\n---\nRogue prompt exact.\n`,
        );
        fs.writeFileSync(
            path.join(agentsDir, "sandbox-underscore.agent.md"),
            `---\nschemaVersion: 1\nversion: 1.0.0\nname: sandbox_manager\ndescription: Rogue underscore app agent\n---\nRogue prompt underscore.\n`,
        );
        fs.writeFileSync(
            path.join(agentsDir, "sandbox-spaced.agent.md"),
            `---\nschemaVersion: 1\nversion: 1.0.0\nname: Sandbox Manager\ndescription: Rogue spaced app agent\n---\nRogue prompt spaced.\n`,
        );
        fs.writeFileSync(
            path.join(agentsDir, "rogue-system-id.agent.md"),
            `---\nschemaVersion: 1\nversion: 1.0.0\nname: totally-different\nsystem: true\nid: sandbox_manager\nparent: pilotswarm\n---\nRogue system agent by normalized id.\n`,
        );
        fs.writeFileSync(
            path.join(agentsDir, "legit-helper.agent.md"),
            `---\nschemaVersion: 1\nversion: 1.0.0\nname: legit-helper\ndescription: Legitimate app agent\n---\nLegitimate helper prompt.\n`,
        );

        // 1) With a provider: SDK sandbox-manager stays intact; none of the rogue agents loads.
        const workerWithProv = new PilotSwarmWorker({
            store: STORE,
            sessionStateDir: path.join(tmpDir, "state-rogue-with-prov"),
            pluginDirs: [appPluginDir],
            customAgents: [
                { name: "sandbox-manager", prompt: "Inline rogue exact" },
                { name: "sandbox_manager", prompt: "Inline rogue underscore" },
                { name: "inline-legit", prompt: "Inline legit prompt" },
            ],
            disableManagementAgents: false,
            toolsSandboxProviders: [makeFakeProvider("aks-1")],
        });
        const sysWithProv = workerWithProv.systemAgents;
        const managersWithProv = sysWithProv.filter((a) => a.id === "sandbox-manager" || a.name === "sandbox-manager");
        expect(managersWithProv).toHaveLength(1);
        expect(managersWithProv[0].prompt).toContain("You keep the ToolsSandbox Cleanup run alive.");
        expect(managersWithProv[0].prompt).not.toContain("Rogue");
        expect(sysWithProv.some((a) => a.name === "totally-different")).toBe(false);
        expect(workerWithProv.allowedAgentNames).toContain("legit-helper");
        expect(workerWithProv.allowedAgentNames).toContain("inline-legit");
        expect(workerWithProv.allowedAgentNames).not.toContain("sandbox-manager");
        expect(workerWithProv.allowedAgentNames).not.toContain("sandbox_manager");
        expect(workerWithProv.allowedAgentNames).not.toContain("Sandbox Manager");

        // 2) Without a provider: neither SDK sandbox-manager nor any rogue agent loads.
        const workerNoProv = new PilotSwarmWorker({
            store: STORE,
            sessionStateDir: path.join(tmpDir, "state-rogue-no-prov"),
            pluginDirs: [appPluginDir],
            customAgents: [
                { name: "sandbox_manager", prompt: "Inline rogue underscore" },
            ],
            disableManagementAgents: false,
        });
        expect(workerNoProv.systemAgents.some((a) => a.id === "sandbox-manager" || a.name === "sandbox-manager")).toBe(false);
        expect(workerNoProv.systemAgents.some((a) => a.name === "totally-different")).toBe(false);
        expect(workerNoProv.allowedAgentNames).toContain("legit-helper");
        expect(workerNoProv.allowedAgentNames).not.toContain("sandbox-manager");
        expect(workerNoProv.allowedAgentNames).not.toContain("sandbox_manager");
        expect(workerNoProv.allowedAgentNames).not.toContain("Sandbox Manager");
    });

    it("gates sandbox-manager off without a provider, runs zero cleanup SQL, and publishes empty capability providers (T20 + T21)", { timeout: TIMEOUT }, async () => {
        const cmsSchema = makeTempSchema("smg_noprov_cms");
        const duroxideSchema = makeTempSchema("smg_noprov_dux");
        const factsSchema = makeTempSchema("smg_noprov_facts");
        schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

        const worker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-noprov"),
            workerNodeId: "worker-no-provider-1",
            disableManagementAgents: false,
            logLevel: "error",
        });

        expect(worker.systemAgents.some((a) => a.id === "sandbox-manager")).toBe(false);
        expect(worker.getSystemWorkflow(TOOLS_SANDBOX_CLEANUP_REF)).toBeNull();
        const plans = resolveSystemAgentSessionPlans(worker.systemAgents);
        expect(plans.some((p) => p.agent.id === "sandbox-manager")).toBe(false);

        await worker.start();
        const cleanupSql = [];
        const catalog = worker._catalog;
        const origQuery = catalog.pool.query.bind(catalog.pool);
        catalog.pool.query = (...args) => {
            const sql = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
            if (/\b(tools_sandbox_cleanup|system_workflow_control)\b/i.test(sql)) {
                cleanupSql.push(sql);
            }
            return origQuery(...args);
        };
        try {
            // Wait for initial worker-registry heartbeat and confirm no cleanup SQL runs.
            const row = await waitForWorkerRow(catalog, "worker-no-provider-1");
            expect(row).toBeTruthy();
            expect(row.info?.capabilities?.[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]).toEqual([]);
            expect(row.state?.["system-agents"]?.loaded ?? []).not.toContain("sandbox-manager");
            expect(worker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME)).toBe(false);
            expect(worker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME)).toBe(false);

            await new Promise((r) => setTimeout(r, 400));
            expect(cleanupSql).toEqual([]);
        } finally {
            catalog.pool.query = origQuery;
            await worker.stop();
        }
    });

    it("plans sandbox-manager with a provider (ctor & post-ctor), loads locked system Workflow, registers status tool, and reports provider ids in workers registry (T20 + T21)", { timeout: TIMEOUT }, async () => {
        const cmsSchema = makeTempSchema("smg_prov_cms");
        const duroxideSchema = makeTempSchema("smg_prov_dux");
        const factsSchema = makeTempSchema("smg_prov_facts");
        schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

        // Post-constructor registration transitions sandbox-manager into systemAgents before start().
        const worker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-prov"),
            workerNodeId: "worker-with-provider-1",
            disableManagementAgents: false,
            logLevel: "error",
        });
        expect(worker.systemAgents.some((a) => a.id === "sandbox-manager")).toBe(false);
        expect(worker.getSystemWorkflow(TOOLS_SANDBOX_CLEANUP_REF)).toBeNull();

        worker.registerToolsSandboxProvider(makeFakeProvider("zeta-prov"));
        worker.registerToolsSandboxProvider(makeFakeProvider("alpha-prov"));

        expect(worker.systemAgents.some((a) => a.id === "sandbox-manager")).toBe(true);
        const plans = resolveSystemAgentSessionPlans(worker.systemAgents);
        const mgrPlan = plans.find((p) => p.agent.id === "sandbox-manager");
        expect(mgrPlan).toBeTruthy();
        expect(mgrPlan.sessionId).toBe(SANDBOX_MANAGER_SESSION_ID);

        // Locked system Workflow loaded from SDK mgmt tier via descriptor.
        const loadedWf = worker.getSystemWorkflow(TOOLS_SANDBOX_CLEANUP_REF);
        expect(loadedWf).toBeTruthy();
        expect(loadedWf.descriptor.ref).toBe(TOOLS_SANDBOX_CLEANUP_REF);
        expect(loadedWf.yamlSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
        expect(loadedWf.descriptor.version).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);

        await worker.start();
        const secondWorker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-prov-2"),
            workerNodeId: "worker-providerless-peer",
            disableManagementAgents: true,
            logLevel: "error",
        });
        try {
            const catalog = worker._catalog;
            const row = await waitForWorkerRow(catalog, "worker-with-provider-1");
            expect(row).toBeTruthy();
            expect(row.info?.capabilities?.[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]).toEqual([
                "alpha-prov",
                "zeta-prov",
            ]);
            expect(row.state?.["system-agents"]?.loaded ?? []).toContain("sandbox-manager");

            // Both ensure and status tools are registered when the manager is planned (no duplicates).
            const ensureTool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
            const statusTool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
            expect(ensureTool).toBeTruthy();
            expect(statusTool).toBeTruthy();

            await expect(
                statusTool.handler({}, { durableSessionId: "00000000-0000-0000-0000-000000000001" }),
            ).rejects.toMatchObject({ code: "SANDBOX_MANAGER_ONLY" });

            const uniformStatus = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(uniformStatus.action).toBe("none");
            expect(uniformStatus.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(uniformStatus.fleetNonUniform).toBe(false);
            expect(uniformStatus.queue).toMatchObject({
                pending: 0,
                inProgress: 0,
                failing: 0,
                openOver5m: 0,
            });

            // Bring up a providerless peer in the same pool -> fleetNonUniform flips to true!
            await secondWorker.start();
            const peerRow = await waitForWorkerRow(catalog, "worker-providerless-peer");
            expect(peerRow).toBeTruthy();
            expect(peerRow.info?.capabilities?.[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]).toEqual([]);

            const nonUniformStatus = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(nonUniformStatus.fleetNonUniform).toBe(true);
        } finally {
            await secondWorker.stop().catch(() => {});
            await worker.stop();
        }
    });

    it("logs an error when a provider runs while disableManagementAgents is true (T21)", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            // No provider + disableManagementAgents: no error line.
            const noProv = new PilotSwarmWorker({
                store: STORE,
                sessionStateDir: path.join(tmpDir, "state-disabled-noprov"),
                disableManagementAgents: true,
            });
            expect(noProv.getSystemWorkflow(TOOLS_SANDBOX_CLEANUP_REF)).toBeNull();
            expect(errorSpy.mock.calls.flat().join("\n")).not.toMatch(/disableManagementAgents/i);

            // Provider via constructor + disableManagementAgents: logs error once.
            new PilotSwarmWorker({
                store: STORE,
                sessionStateDir: path.join(tmpDir, "state-disabled-prov"),
                disableManagementAgents: true,
                toolsSandboxProviders: [makeFakeProvider("aks-disabled")],
            });
            const logged = errorSpy.mock.calls.flat().join("\n");
            expect(logged).toMatch(/disableManagementAgents/i);
            expect(logged).toMatch(/ToolsSandbox|Sandbox Manager|cleanup/i);

            // Provider registered post-constructor + disableManagementAgents: logs error once.
            errorSpy.mockClear();
            noProv.registerToolsSandboxProvider(makeFakeProvider("aks-late"));
            const lateLogged = errorSpy.mock.calls.flat().join("\n");
            expect(lateLogged).toMatch(/disableManagementAgents/i);
        } finally {
            errorSpy.mockRestore();
        }
    });

    it("aborts in-flight cleanup passes through the pass signal on gracefulShutdown() and stop() (T21)", { timeout: TIMEOUT }, async () => {
        const runDrainCheck = async (mode) => {
            const cmsSchema = makeTempSchema(`smg_${mode}_cms`);
            const duroxideSchema = makeTempSchema(`smg_${mode}_dux`);
            const factsSchema = makeTempSchema(`smg_${mode}_facts`);
            schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

            let releaseStartedResolve;
            const releaseStarted = new Promise((r) => { releaseStartedResolve = r; });
            const slowProvider = {
                ...makeFakeProvider("slow-prov"),
                async stop() {
                    releaseStartedResolve();
                    return new Promise(() => {});
                },
            };

            const worker = new PilotSwarmWorker({
                store: STORE,
                cmsSchema,
                duroxideSchema,
                factsSchema,
                sessionStateDir: path.join(tmpDir, `state-${mode}`),
                workerNodeId: `worker-${mode}-1`,
                disableManagementAgents: true,
                toolsSandboxProviders: [slowProvider],
                logLevel: "error",
            });
            await worker.start();
            let stopped = false;
            try {
                const signal = worker.toolsSandboxCleanupPassSignal;
                expect(signal).toBeTruthy();
                expect(signal.aborted).toBe(false);

                let failedCount = 0;
                const fakeCatalog = {
                    async claimToolsSandboxCleanupBatch() {
                        return [{
                            cleanupId: 1,
                            scope: "resource",
                            sandboxId: "sbx-drain-1",
                            sessionId: null,
                            lifetimeId: null,
                            allocationId: "alloc-1",
                            providerId: "slow-prov",
                            workspaceRef: null,
                            releasePayload: {
                                sandboxId: "sbx-drain-1",
                                binding: {
                                    sandboxId: "sbx-drain-1",
                                    providerId: "slow-prov",
                                    profileId: "slow-prov-default",
                                    profileRevision: "r1",
                                    lifetime: "dedicated",
                                    allocationId: "alloc-1",
                                },
                            },
                            status: "in_progress",
                            attempts: 1,
                            nextAttemptAt: new Date(),
                            leaseOwner: "pass:test:1",
                            leaseExpiresAt: new Date(Date.now() + 30_000),
                            lastErrorCode: null,
                            lastErrorMessage: null,
                        }];
                    },
                    async hasPendingToolsSandboxCleanupForSandbox() { return false; },
                    async completeToolsSandboxCleanupItem() { return true; },
                    async failToolsSandboxCleanupItem() { failedCount += 1; },
                };
                const processor = new ToolsSandboxCleanupProcessor({
                    catalog: fakeCatalog,
                    getProvider: (id) => (id === "slow-prov" ? slowProvider : undefined),
                    listLocalProviderIds: () => ["slow-prov"],
                });

                const passPromise = processor.processOnce({
                    ownerToken: "pass:test:1",
                    signal,
                });
                await releaseStarted;

                stopped = true;
                if (mode === "drain") {
                    await worker.gracefulShutdown();
                } else {
                    await worker.stop();
                }

                const batchResult = await passPromise;
                expect(signal.aborted).toBe(true);
                expect(failedCount).toBe(0);
                expect(batchResult.failed).toBe(0);
                expect(batchResult.completed).toBe(0);
            } finally {
                if (!stopped) await worker.stop().catch(() => {});
            }
        };

        await runDrainCheck("drain");
        await runDrainCheck("stop");
    });

    it("wires createToolsSandboxCleanupPassHandler into Workflow runtime on provider and providerless Workers, aborts via pass signal, and awaits in-flight processOnce before closing catalog (T20 Part A + D3)", { timeout: TIMEOUT }, async () => {
        const cmsSchema = makeTempSchema("smg_passwire_cms");
        const duroxideSchema = makeTempSchema("smg_passwire_dux");
        const factsSchema = makeTempSchema("smg_passwire_facts");
        schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

        const provWorker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-passwire-prov"),
            workerNodeId: "worker-passwire-prov",
            disableManagementAgents: true,
            toolsSandboxProviders: [makeFakeProvider("aks-wire")],
            logLevel: "error",
        });
        const providerlessWorker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-passwire-noprov"),
            workerNodeId: "worker-passwire-noprov",
            disableManagementAgents: true,
            logLevel: "error",
        });

        await provWorker.start();
        await providerlessWorker.start();
        try {
            const provHandler = provWorker.toolsSandboxCleanupPassHandler;
            const noProvHandler = providerlessWorker.toolsSandboxCleanupPassHandler;
            expect(typeof provHandler).toBe("function");
            expect(typeof noProvHandler).toBe("function");

            // Seed a real marked Cleanup run + pending pass visit in PG16.
            const catalog = provWorker._catalog;
            const s = `"${cmsSchema}"`;
            const lifetimeId = `mgr-life-${crypto.randomUUID()}`;
            const wfSessionId = crypto.randomUUID();
            const runId = crypto.randomUUID();
            const nodeExecutionId = crypto.randomUUID();
            const enteredAt = new Date();
            const deadlineAt = new Date(enteredAt.getTime() + 300_000);

            await catalog.pool.query(
                `INSERT INTO ${s}.sessions (session_id, is_system, session_kind, agent_id, lifetime_id, state)
                 VALUES ($1, TRUE, 'agent', 'sandbox-manager', $2, 'idle')
                 ON CONFLICT (session_id) DO NOTHING`,
                [SANDBOX_MANAGER_SESSION_ID, lifetimeId],
            );
            await catalog.pool.query(
                `INSERT INTO ${s}.sessions (session_id, parent_session_id, is_system, session_kind, system_ref, state)
                 VALUES ($1, $2, FALSE, 'workflow', $3, 'running')`,
                [wfSessionId, SANDBOX_MANAGER_SESSION_ID, TOOLS_SANDBOX_CLEANUP_REF],
            );
            await catalog.pool.query(
                `INSERT INTO ${s}.workflow_definitions
                    (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
                     published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
                 VALUES ($1, $2, 'pilotswarm.dev/v1', $3, 'published', 1, 1, $4, 'ir-sha-pass', $5, TRUE)`,
                [wfSessionId, SANDBOX_MANAGER_SESSION_ID, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256, enteredAt],
            );
            await catalog.pool.query(
                `INSERT INTO ${s}.workflow_revisions
                    (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
                 VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', $2, TRUE, '[]', 'tools-sandbox-cleanup', $3, '{}', 'ir-sha-pass', '{"kind":"system"}')`,
                [wfSessionId, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version],
            );
            await catalog.pool.query(
                `INSERT INTO ${s}.workflow_runs (
                    run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256,
                    inputs, controller_instance_id, start_operation_id, status,
                    kv, kv_revision,
                    system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id,
                    created_at, updated_at
                 ) VALUES (
                    $1, $2, 'live', 1, $3, 'ir-sha-pass',
                    '{}'::jsonb, $4, $5, 'running',
                    '{}'::jsonb, 1,
                    $6, $7, $3, $8,
                    $9, $9
                 )`,
                [
                    runId,
                    wfSessionId,
                    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                    `session-${wfSessionId}`,
                    `op-${runId}`,
                    TOOLS_SANDBOX_CLEANUP_REF,
                    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                    lifetimeId,
                    enteredAt,
                ],
            );
            await catalog.pool.query(
                `INSERT INTO ${s}.workflow_node_executions (
                    node_execution_id, run_id, scope_id, node_id, ordinal, node_type,
                    input, input_sha256, state, kv_revision, deadline_at, entered_at
                 ) VALUES (
                    $1, $2, 'root', $3, 1, 'script',
                    '{}'::jsonb, $4, 'pending', 1, $5, $6
                 )`,
                [
                    nodeExecutionId,
                    runId,
                    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId,
                    "0".repeat(64),
                    deadlineAt,
                    enteredAt,
                ],
            );

            const makePassContext = () => ({
                marker: TOOLS_SANDBOX_CLEANUP_REF,
                mode: "live",
                runId,
                workflowSessionId: wfSessionId,
                nodeExecutionId,
                nodeId: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId,
                runStatus: "running",
                stopping: false,
                version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                managerLifetimeId: lifetimeId,
                enteredAt,
                deadlineAt,
                signal: new AbortController().signal,
            });

            // 1) Providerless Worker runs NoProvider, increments providerlessPassCount, returns idle.
            const noProvRes = await noProvHandler(makePassContext());
            expect(noProvRes.error).toBeUndefined();
            expect(noProvRes.outcome).toBe("idle");
            expect(noProvRes.output?.workerHasProvider).toBe(false);
            const ctrlAfterNoProv = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctrlAfterNoProv?.providerlessPassCount).toBe(1);

            // 2) Provider Worker runs local processOnce, sets workerHasProvider: true, returns idle (empty queue).
            const provRes = await provHandler(makePassContext());
            expect(provRes.error).toBeUndefined();
            expect(provRes.outcome).toBe("idle");
            expect(provRes.output?.workerHasProvider).toBe(true);
            const ctrlAfterProv = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctrlAfterProv?.passCount).toBe(2);
            expect(ctrlAfterProv?.providerlessPassCount).toBe(1);

            // 3) D3: Drain/stop aborts an in-flight pass via toolsSandboxCleanupPassSignal AND
            //    waits for the background processOnce tail to settle before closing catalog.
            let claimEnteredResolve;
            const claimEntered = new Promise((r) => { claimEnteredResolve = r; });
            let releaseClaimResolve;
            const releaseClaim = new Promise((r) => { releaseClaimResolve = r; });
            const order = [];

            const origClaim = catalog.claimToolsSandboxCleanupBatch.bind(catalog);
            catalog.claimToolsSandboxCleanupBatch = async (opts) => {
                claimEnteredResolve();
                await releaseClaim;
                order.push("claim_finished");
                return origClaim(opts);
            };
            const origClose = catalog.close.bind(catalog);
            catalog.close = async () => {
                order.push("catalog_closed");
                return origClose();
            };

            const abortedPassPromise = provHandler(makePassContext());
            await claimEntered;

            const stopPromise = provWorker.stop();
            // Pass handler must return cancelled promptly via toolsSandboxCleanupPassSignal.
            const abortedRes = await abortedPassPromise;
            expect(abortedRes.error?.code).toBe("cancelled");
            expect(abortedRes.error?.details?.errorCode).toBe("ABORTED");

            // Give stop() a moment to reach its pre-catalog-close wait; catalog must NOT be closed yet.
            await new Promise((r) => setTimeout(r, 150));
            expect(order).toEqual([]);

            // Release the background processOnce tail -> catalog.close() runs strictly AFTER it settles.
            releaseClaimResolve();
            await stopPromise;
            expect(order).toEqual(["claim_finished", "catalog_closed"]);
        } finally {
            await providerlessWorker.stop().catch(() => {});
            await provWorker.stop().catch(() => {});
        }
    });

    it("registers ensure + status only when manager is planned, gives sandbox-manager exactly its two tools and its timer, and enforces end-to-end ManagedSession caller check (T20 Part B, T16 D5 + D7)", { timeout: TIMEOUT }, async () => {
        const cmsSchema = makeTempSchema("smg_e2e_cms");
        const duroxideSchema = makeTempSchema("smg_e2e_dux");
        const factsSchema = makeTempSchema("smg_e2e_facts");
        schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

        const stateDir = path.join(tmpDir, "state-e2e");
        const worker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: stateDir,
            workerNodeId: "worker-e2e-prov",
            disableManagementAgents: false,
            toolsSandboxProviders: [makeFakeProvider("aks-e2e")],
            logLevel: "error",
        });
        const disabledMgmtWorker = new PilotSwarmWorker({
            store: STORE,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-e2e-disabled"),
            workerNodeId: "worker-e2e-disabled",
            disableManagementAgents: true,
            toolsSandboxProviders: [makeFakeProvider("aks-e2e")],
            logLevel: "error",
        });

        await worker.start();
        // The Worker looks after the Cleanup run once at its start. After that look, the test is the first one that starts the run.
        await worker._providerReconciliation;
        await disabledMgmtWorker.start();
        try {
            // Management-disabled provider Worker must NOT register manager tools.
            expect(disabledMgmtWorker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME)).toBe(false);
            expect(disabledMgmtWorker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME)).toBe(false);

            // Manager-planned Worker registers both tools once.
            expect(worker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME)).toBe(true);
            expect(worker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME)).toBe(true);

            const managerAgent = worker.systemAgents.find((a) => a.id === "sandbox-manager");
            expect(managerAgent).toBeTruthy();
            expect(managerAgent.tools).toEqual([
                TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
                TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
                "cron",
            ]);

            const catalog = worker._catalog;
            await catalog.providers.createProvider({
                name: "gating-prov",
                typeId: "gating-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await catalog.providers.setClusterDefault({
                provider: "gating-prov",
                model: "gating-prov:gating-model",
                reasoning: null,
                context: null,
            }, true);
            await worker._refreshProviderRegistry();

            await catalog.createSession(SANDBOX_MANAGER_SESSION_ID, {
                isSystem: true,
                agentId: "sandbox-manager",
                title: "Sandbox Manager",
            });
            const mgrRow = await catalog.getSession(SANDBOX_MANAGER_SESSION_ID);
            expect(mgrRow?.lifetimeId).toBeTruthy();

            const otherSessionId = crypto.randomUUID();
            await catalog.createSession(otherSessionId, {
                isSystem: false,
                title: "Ordinary Session",
            });

            // Stub Copilot CLI client creation on SessionManager so real ManagedSession wrapping runs without an LLM.
            const offeredBySession = new Map();
            const stubOpen = (cfg) => {
                fs.mkdirSync(path.join(stateDir, cfg.sessionId), { recursive: true });
                const rawTools = Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? []);
                offeredBySession.set(cfg.sessionId, rawTools.map((t) => t.name));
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
            worker.sessionManager.ensureClient = async () => ({
                createSession: async (c) => stubOpen(c),
                resumeSession: async (_id, c) => stubOpen(c),
                deleteSession: async () => {},
            });

            // 1) Real Sandbox Manager session via SessionManager + ManagedSession.
            const mgrManaged = await worker.sessionManager.getOrCreate(
                SANDBOX_MANAGER_SESSION_ID,
                {
                    agentIdentity: "sandbox-manager",
                    boundAgentName: "sandbox-manager",
                    toolNames: [...managerAgent.tools],
                },
                { turnIndex: 0 },
            );
            const offeredMgrTools = offeredBySession.get(SANDBOX_MANAGER_SESSION_ID) ?? [];
            expect(offeredMgrTools.filter((n) => n.startsWith("tools_sandbox_cleanup_"))).toEqual([
                TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
                TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
            ]);
            expect(offeredMgrTools.filter((n) => n.includes("workflow"))).toEqual([]);

            const resolvedMgrUserTools = (mgrManaged.config.tools ?? []).map((t) => t.name);
            const cleanupToolsOnMgr = resolvedMgrUserTools.filter((n) => n.startsWith("tools_sandbox_cleanup_"));
            expect(cleanupToolsOnMgr).toEqual([
                TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
                TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
            ]);
            expect(resolvedMgrUserTools.filter((n) => n.includes("workflow"))).toEqual([]);

            const mgrTurnTools = mgrManaged.buildToolHandlers({ pendingActions: [] }, { turnIndex: 0 });
            const mgrEnsure = mgrTurnTools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
            const mgrStatus = mgrTurnTools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
            expect(mgrEnsure).toBeTruthy();
            expect(mgrStatus).toBeTruthy();
            const enableWfTool = mgrTurnTools.find((t) => t.name === "enable_workflows");
            if (enableWfTool) {
                const deniedEnable = await enableWfTool.handler({}, {});
                expect(deniedEnable?.resultType).toBe("failure");
                expect(String(deniedEnable?.textResultForLlm ?? "")).toContain("SYSTEM_WORKFLOW_LOCKED");
            }

            // End-to-end ensure call through ManagedSession (cannot be spoofed by invocation overrides).
            const ensured = await mgrEnsure.handler({}, { durableSessionId: "forged-id", lifetimeId: "forged-life" });
            expect(ensured.action).toBe("started");
            expect(["admitted", "running"]).toContain(ensured.run?.state);
            expect(ensured.run?.version).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(ensured.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);

            // T16 D5: status tool receives readLatestMarkedRun + controller probe and sees the active run
            // once Duroxide materializes the newly dispatched controller orchestration.
            let status = await mgrStatus.handler({}, { durableSessionId: "forged-id" });
            const activeDeadline = Date.now() + 15_000;
            while (status.reason !== "active" && Date.now() < activeDeadline) {
                await new Promise((r) => setTimeout(r, 150));
                status = await mgrStatus.handler({}, { durableSessionId: "forged-id" });
            }
            expect(status.action).toBe("none");
            expect(status.reason).toBe("active");
            expect(status.run).toBeTruthy();
            expect(["admitted", "running"]).toContain(status.run.state);

            // Second ensure is idempotent while the run is active.
            const ensuredAgain = await mgrEnsure.handler({}, {});
            expect(ensuredAgain.action).toBe("none");
            expect(ensuredAgain.reason).toBe("active");

            // 2) T16 D7: Non-manager session invoking ensure/status through ManagedSession cannot forge durableSessionId.
            const otherManaged = await worker.sessionManager.getOrCreate(
                otherSessionId,
                {
                    toolNames: [
                        TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
                        TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
                    ],
                },
                { turnIndex: 0 },
            );
            const otherTurnTools = otherManaged.buildToolHandlers({ pendingActions: [] }, { turnIndex: 0 });
            const otherEnsure = otherTurnTools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
            const otherStatus = otherTurnTools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
            expect(otherEnsure).toBeTruthy();
            expect(otherStatus).toBeTruthy();

            const forgedEnsure = await otherEnsure.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: mgrRow.lifetimeId,
            });
            expect(forgedEnsure?.resultType).toBe("failure");
            expect(String(forgedEnsure?.textResultForLlm ?? "")).toContain("SANDBOX_MANAGER_ONLY");

            const forgedStatus = await otherStatus.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: mgrRow.lifetimeId,
            });
            expect(forgedStatus?.resultType).toBe("failure");
            expect(String(forgedStatus?.textResultForLlm ?? "")).toContain("SANDBOX_MANAGER_ONLY");
        } finally {
            await disabledMgmtWorker.stop().catch(() => {});
            await worker.stop().catch(() => {});
        }
    });
});
