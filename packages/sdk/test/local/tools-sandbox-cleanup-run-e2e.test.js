/**
 * T23: End-to-end integration tests for the ToolsSandbox Cleanup Workflow over
 * the deployed PilotSwarmWorker + Duroxide + PostgreSQL 16 path, with repair.
 *
 * Proves:
 * 1. Ensure, called as the Sandbox Manager, starts the Cleanup run; deleted
 *    sessions' dedicated sandboxes reach `deleted` through the live run with
 *    workflow scripts disabled (no script subprocess).
 * 2. A crash between admission and dispatch is re-driven to completion without
 *    creating a second run; a cancelled Duroxide controller is recovered under
 *    the fence and replaced by a new live run that drains queued work.
 * 3. The same `pass` visit delivered twice through Duroxide `workflow-effect`
 *    1.0.0 uses distinct per-invocation owner tokens and commits each cleanup
 *    row at most once (both concurrent pre-completion duplicate delivery with
 *    reclaim and post-completion duplicate delivery).
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tools-sandbox-cleanup-run-e2e.test.js
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useSuiteEnv, testTime } from "../helpers/local-env.js";
import { PilotSwarmWorker } from "../../src/worker.ts";
import { PgSessionCatalog, readSystemWorkflowControl } from "../../src/cms.ts";
import {
    WORKFLOW_EFFECT_1_0_0_NAME,
    WORKFLOW_EFFECT_1_0_0_VERSION,
} from "../../src/workflow/effect_1_0_0/index.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
} from "../../src/workflow/system-workflows.ts";
import { workflowStartOperationId } from "../../src/workflow/session-definitions.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
    TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
    ToolsSandboxCleanupSanitizedError,
    createToolsSandboxCleanupManagerTools,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const { Client } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);

const TIMEOUT = testTime.ms(180_000);
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const ANA = { provider: "entra", subject: "t23-ana", displayName: "Ana" };

function qId(ident) {
    return `"${String(ident).replace(/"/g, '""')}"`;
}

function makeTempSchema(prefix) {
    return `ps_t23_${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(label, check, timeoutMs = 45_000) {
    const deadline = Date.now() + testTime.ms(timeoutMs);
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await pause(75);
    }
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

function assertNoLeaks(payload, secrets = []) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    expect(text).not.toMatch(UUID_RE);
    for (const secret of secrets) {
        if (secret) expect(text).not.toContain(secret);
    }
}

function makeProfile(providerId) {
    return {
        providerId,
        profileId: `${providerId}-default`,
        profileRevision: "r1",
    };
}

function makeControlledProvider(id, onRelease) {
    const releaseCalls = [];
    const profileId = `${id}-default`;
    return {
        id,
        releaseCalls,
        async listProfiles() {
            return [{
                profileId,
                revision: "r1",
                label: `E2E ${id}`,
                accessSummary: "E2E test sandbox",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
            }];
        },
        async acquire() {
            throw new Error("acquire is driven directly in CMS for T23 e2e");
        },
        async releaseSession() {}, async release() {},
        async stop(request) {
            releaseCalls.push(request);
            if (onRelease) {
                return onRelease(request, releaseCalls.length);
            }
        },
    };
}

async function seedSandboxManagerSession(catalog, cmsSchema) {
    const s = qId(cmsSchema);
    await catalog.pool.query(
        `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, $2, NULL, NULL, NULL, NULL)`,
        [SANDBOX_MANAGER_SESSION_ID, SANDBOX_MANAGER_AGENT_ID],
    );
    const { rows } = await catalog.pool.query(
        `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`,
        [SANDBOX_MANAGER_SESSION_ID],
    );
    expect(rows).toHaveLength(1);
    return rows[0].lifetime_id;
}

async function createAndAcquireDedicatedSandbox(catalog, { providerId, workerNodeId, tag }) {
    const prof = makeProfile(providerId);
    const sessionId = crypto.randomUUID();
    await catalog.createSession(sessionId, {
        owner: ANA,
        toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
        resolvedToolsSandboxProfile: prof,
    });
    const sessionRow = await catalog.getSession(sessionId);
    const binding = await catalog.requireSessionSandboxBinding(sessionId);
    expect(binding.kind).toBe("dedicated");
    expect(binding.sandboxId).toBeTruthy();

    const acq = await catalog.beginToolsSandboxAcquire({
        sessionId,
        lifetimeId: sessionRow.lifetimeId,
        role: "agent",
        ownerId: workerNodeId,
    });
    await catalog.completeToolsSandboxAcquire({
        sandboxId: binding.sandboxId,
        sessionId,
        lifetimeId: sessionRow.lifetimeId,
        role: "agent",
        leaseEpoch: acq.member.leaseEpoch,
        allocationId: acq.binding.allocationId,
        startId: `start-${tag}-${crypto.randomUUID().slice(0, 8)}`,
        workspaceRevision: null,
    });

    const runningBox = await catalog.getToolsSandbox(binding.sandboxId);
    expect(runningBox?.computeState).toBe("running");

    return {
        sessionId,
        lifetimeId: sessionRow.lifetimeId,
        sandboxId: binding.sandboxId,
        allocationId: acq.binding.allocationId,
    };
}

function resolveEnsureTool(worker, duroxideClient) {
    const registered = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
    if (registered) return registered;
    const tools = createToolsSandboxCleanupManagerTools({
        catalog: worker._catalog,
        duroxideClient,
        descriptor: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
        scripts: false,
    });
    const ensure = tools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
    expect(ensure).toBeTruthy();
    return ensure;
}

describe("T23: ToolsSandbox Cleanup Workflow end-to-end over PG16 (deployed path, repair, duplicate visit)", () => {
    let tmpDir;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;
    let prevWorkflowScripts;
    const schemasToDrop = [];

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-t23-e2e-"));
        prevModelProvidersPath = process.env.MODEL_PROVIDERS_PATH;
        prevPsModelProvidersPath = process.env.PS_MODEL_PROVIDERS_PATH;
        prevWorkflowScripts = process.env.PILOTSWARM_WORKFLOW_SCRIPTS;
        // Keep system agents blocked from making live LLM calls while still
        // loading sandbox-manager and the locked cleanup system workflow.
        // Without a path, the Worker looks for the model file of the machine.
        const noModels = path.join(tmpDir, "no-models.json");
        fs.writeFileSync(noModels, JSON.stringify({ providers: [] }));
        process.env.MODEL_PROVIDERS_PATH = noModels;
        process.env.PS_MODEL_PROVIDERS_PATH = noModels;
        delete process.env.PILOTSWARM_WORKFLOW_SCRIPTS;
    });

    afterAll(async () => {
        if (prevModelProvidersPath === undefined) delete process.env.MODEL_PROVIDERS_PATH;
        else process.env.MODEL_PROVIDERS_PATH = prevModelProvidersPath;
        if (prevPsModelProvidersPath === undefined) delete process.env.PS_MODEL_PROVIDERS_PATH;
        else process.env.PS_MODEL_PROVIDERS_PATH = prevPsModelProvidersPath;
        if (prevWorkflowScripts === undefined) delete process.env.PILOTSWARM_WORKFLOW_SCRIPTS;
        else process.env.PILOTSWARM_WORKFLOW_SCRIPTS = prevWorkflowScripts;

        if (schemasToDrop.length > 0) {
            const cat = await PgSessionCatalog.create(getEnv().store, "public");
            try {
                for (const schema of schemasToDrop) {
                    await cat.pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
                }
            } finally {
                await cat.close().catch(() => {});
            }
        }
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function startWorkerHarness(tag, provider, change = () => {}) {
        const cmsSchema = makeTempSchema(`${tag}_cms`);
        const duroxideSchema = makeTempSchema(`${tag}_dux`);
        const factsSchema = makeTempSchema(`${tag}_facts`);
        schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

        const workerNodeId = `t23-worker-${tag}`;
        const worker = new PilotSwarmWorker({
            store: getEnv().store,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, `state-${tag}`),
            workerNodeId,
            disableManagementAgents: false,
            workflowScripts: { enabled: false },
            toolsSandboxProviders: [provider],
            logLevel: "error",
        });

        // Verify deployed management wiring before starting the runtime.
        expect(worker.systemAgents.some((a) => a.id === SANDBOX_MANAGER_AGENT_ID)).toBe(true);
        const loadedSystemWf = worker.getSystemWorkflow(TOOLS_SANDBOX_CLEANUP_REF);
        expect(loadedSystemWf).toBeTruthy();
        expect(loadedSystemWf.yamlSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);

        change(worker);
        await worker.start();
        // These tests call ensure themselves, so the look of the Worker must not come first.
        const ownLook = worker._ensureToolsSandboxCleanup;
        worker._ensureToolsSandboxCleanup = null;
        await worker._providerReconciliation;
        try {
            expect(worker.sessionManager.workflowScriptsEnabled).toBe(false);
            expect(typeof worker.toolsSandboxCleanupPassHandler).toBe("function");

            const catalog = worker._catalog;
            const store = catalog.workflowStore();
            const duroxideClient = new Client(worker._provider);
            const managerLifetimeId = await seedSandboxManagerSession(catalog, cmsSchema);
            const ensureTool = resolveEnsureTool(worker, duroxideClient);
            const statusTool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
            expect(statusTool).toBeTruthy();

            return {
                worker,
                ownLook,
                workerNodeId,
                cmsSchema,
                duroxideSchema,
                factsSchema,
                catalog,
                store,
                duroxideClient,
                managerLifetimeId,
                ensureTool,
                statusTool,
                async stop() {
                    await worker.stop();
                },
            };
        } catch (err) {
            await worker.stop().catch(() => {});
            throw err;
        }
    }

    it("starts the Cleanup run via ensure as the manager and drives deleted sessions' sandboxes to deleted with scripts disabled", { timeout: TIMEOUT }, async () => {
        const provider = makeControlledProvider("e2e-aks-1");
        const h = await startWorkerHarness("happy", provider);
        const origComplete = h.catalog.completeToolsSandboxCleanupItem.bind(h.catalog);
        const committedTokensByCleanupId = new Map();
        h.catalog.completeToolsSandboxCleanupItem = async (...args) => {
            const [cleanupId, ownerToken] = args;
            const result = await origComplete(...args);
            if (result === true) committedTokensByCleanupId.set(Number(cleanupId), ownerToken);
            return result;
        };
        try {
            const s = qId(h.cmsSchema);

            // Non-manager callers are rejected before any run starts.
            await expect(
                h.ensureTool.handler({}, {
                    durableSessionId: crypto.randomUUID(),
                    lifetimeId: h.managerLifetimeId,
                }),
            ).rejects.toMatchObject({ code: "SANDBOX_MANAGER_ONLY" });

            // Create and acquire two dedicated sandboxes; soft-delete session 1 before starting the run.
            const sbx1 = await createAndAcquireDedicatedSandbox(h.catalog, {
                providerId: provider.id,
                workerNodeId: h.workerNodeId,
                tag: "s1",
            });
            const sbx2 = await createAndAcquireDedicatedSandbox(h.catalog, {
                providerId: provider.id,
                workerNodeId: h.workerNodeId,
                tag: "s2",
            });

            await h.catalog.softDeleteSession(sbx1.sessionId);
            expect((await h.catalog.getToolsSandbox(sbx1.sandboxId))?.computeState).toBe("deleting");

            // Ensure, called as the Sandbox Manager, starts the Cleanup run with scripts disabled.
            const started = await h.ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: h.managerLifetimeId,
            });
            expect(started.action).toBe("started");
            expect(started.run?.state).toBe("admitted");
            expect(started.run?.version).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(started.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(started.fleetNonUniform).toBe(false);
            assertNoLeaks(started, [SANDBOX_MANAGER_SESSION_ID, h.managerLifetimeId, sbx1.sandboxId, sbx1.sessionId]);

            const run = await h.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run).toBeTruthy();
            expect(run.systemRef).toBe(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run.systemVersion).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(run.systemYamlSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
            expect(run.systemManagerLifetimeId).toBe(h.managerLifetimeId);

            // Wait for sandbox 1 to reach `deleted` through the live Cleanup run's first pass.
            await until("sandbox 1 to reach deleted through Cleanup run", async () => {
                const box = await h.catalog.getToolsSandbox(sbx1.sandboxId);
                return box?.computeState === "deleted" ? box : null;
            });

            // A repeat ensure while the run is live reports active without starting another run.
            const repeat = await h.ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: h.managerLifetimeId,
            });
            expect(repeat.action).toBe("none");
            expect(repeat.reason).toBe("active");
            expect(repeat.run?.state).toBe("running");

            // Soft-delete session 2 while the run is in its 2s busy_wait -> next pass drains it to `deleted`.
            await h.catalog.softDeleteSession(sbx2.sessionId);
            await until("sandbox 2 to reach deleted on next Cleanup pass", async () => {
                const box = await h.catalog.getToolsSandbox(sbx2.sandboxId);
                return box?.computeState === "deleted" ? box : null;
            });
            // Each deleted sandbox has one last entry, and the pass after it tells the provider.
            await until("the provider to hear that both sandboxes are over", async () => {
                const { rows } = await h.catalog.pool.query(
                    `SELECT sandbox_id FROM ${s}.tools_sandbox_cleanup WHERE scope = 'sandbox' AND status = 'completed' AND sandbox_id = ANY($1::text[])`,
                    [[sbx1.sandboxId, sbx2.sandboxId]],
                );
                return rows.length === 2 ? rows : null;
            });

            // Verify provider release calls, per-pass owner tokens, workflow visits, and control-row counters.
            const releasedAllocs = provider.releaseCalls
                .map((r) => r.binding.allocationId);
            expect(releasedAllocs).toContain(sbx1.allocationId);
            expect(releasedAllocs).toContain(sbx2.allocationId);

            const { rows: cleanupRows } = await h.catalog.pool.query(
                `SELECT cleanup_id, sandbox_id, status, lease_owner
                   FROM ${s}.tools_sandbox_cleanup
                  WHERE sandbox_id = ANY($1::text[]) AND scope = 'resource'
                  ORDER BY cleanup_id ASC`,
                [[sbx1.sandboxId, sbx2.sandboxId]],
            );
            expect(cleanupRows).toHaveLength(2);
            const expectedPrefix = `pass:${h.workerNodeId}:${run.runId}:`;
            const tokens = [];
            for (const row of cleanupRows) {
                expect(row.status).toBe("completed");
                expect(row.lease_owner).toBeNull();
                const token = committedTokensByCleanupId.get(Number(row.cleanup_id));
                expect(typeof token).toBe("string");
                expect(token.startsWith(expectedPrefix)).toBe(true);
                tokens.push(token);
            }
            expect(tokens[0]).not.toBe(tokens[1]);

            // Wait for at least two pass visits to complete with outcome 'busy' and busy_wait elapsed.
            const visits = await until("at least 2 completed busy passes and busy_wait elapsed", async () => {
                const { rows } = await h.catalog.pool.query(
                    `SELECT node_id, state, outcome
                       FROM ${s}.workflow_node_executions
                      WHERE run_id = $1
                      ORDER BY entered_at ASC`,
                    [run.runId],
                );
                const busyPasses = rows.filter((v) => v.node_id === "pass" && v.state === "completed" && v.outcome === "busy");
                const hasBusyWaitElapsed = rows.some((v) => v.node_id === "busy_wait" && v.state === "completed" && v.outcome === "elapsed");
                return busyPasses.length >= 2 && hasBusyWaitElapsed ? rows : null;
            });
            expect(visits.filter((v) => v.node_id === "pass" && v.state === "completed" && v.outcome === "busy").length).toBeGreaterThanOrEqual(2);
            expect(visits.some((v) => v.node_id === "busy_wait" && v.state === "completed" && v.outcome === "elapsed")).toBe(true);

            // Wait for control row passCount >= 2 and verify manager status tool.
            const control = await until("control row passCount >= 2", async () => {
                const c = await readSystemWorkflowControl(h.catalog.pool, h.cmsSchema, TOOLS_SANDBOX_CLEANUP_REF);
                return c && c.passCount >= 2 ? c : null;
            });
            expect(control.providerlessPassCount).toBe(0);
            expect(control.lastPass?.workerHasProvider).toBe(true);

            const status = await h.statusTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: h.managerLifetimeId,
            });
            expect(status.action).toBe("none");
            expect(status.reason).toBe("active");
            expect(status.run?.state).toBe("running");
            expect(status.passCount).toBeGreaterThanOrEqual(2);
            expect(status.providerlessPassCount).toBe(0);
            expect(status.queue).toMatchObject({ pending: 0, inProgress: 0, failing: 0 });
            assertNoLeaks(status, [SANDBOX_MANAGER_SESSION_ID, h.managerLifetimeId, run.runId]);
        } finally {
            h.catalog.completeToolsSandboxCleanupItem = origComplete;
            await h.stop();
        }
    });

    it("no turn of the Sandbox Manager runs: two Workers that look at the same time start one run, and none after an admin stopped it", { timeout: TIMEOUT }, async () => {
        const provider = makeControlledProvider("e2e-aks-look");
        // No model is configured here, so the manager has no turn at all. A Stop of its first turn leaves the same.
        const h = await startWorkerHarness("look", provider);
        const second = new PilotSwarmWorker({ store: getEnv().store, cmsSchema: h.cmsSchema, duroxideSchema: h.duroxideSchema, factsSchema: h.factsSchema,
            sessionStateDir: path.join(tmpDir, "state-look-2"), workerNodeId: "t23-worker-look-2", disableManagementAgents: false,
            workflowScripts: { enabled: false }, toolsSandboxProviders: [provider], logLevel: "error" });
        const workers = [h.worker, second];
        const look = () => Promise.all(workers.map((worker) => { worker._reconcileProvidersAndSystemAgents(false); return worker._providerReconciliation; }));
        const runs = async () => (await h.catalog.pool.query(`SELECT run_id, status, controller_instance_id FROM ${qId(h.cmsSchema)}.workflow_runs WHERE system_ref = $1`, [TOOLS_SANDBOX_CLEANUP_REF])).rows;
        try {
            const box = await createAndAcquireDedicatedSandbox(h.catalog, { providerId: provider.id, workerNodeId: h.workerNodeId, tag: "look" });
            await h.catalog.softDeleteSession(box.sessionId);
            await second.start();
            h.worker._ensureToolsSandboxCleanup = h.ownLook;
            await look();
            await look();
            const [run, ...others] = await runs();
            expect(others).toEqual([]);
            await until("the sandbox of the deleted session is gone", async () => (await h.catalog.getToolsSandbox(box.sandboxId))?.computeState === "deleted");

            await h.catalog.writeSystemWorkflowHold({ ref: TOOLS_SANDBOX_CLEANUP_REF, kind: "stop", runId: run.run_id, lifetimeId: h.managerLifetimeId, at: new Date() });
            await h.duroxideClient.cancelInstance(run.controller_instance_id, "stopped");
            await until("the controller has ended", async () => (await h.duroxideClient.getStatus(run.controller_instance_id)).status === "Failed");
            await look();
            await look();
            expect((await runs()).map(({ run_id, status }) => [run_id, status])).toEqual([[run.run_id, "failed"]]);
        } finally {
            await second.stop();
            await h.stop();
        }
    });

    it("a Worker without any model looks after the Cleanup run again and again, also when its look at the system agents fails", { timeout: TIMEOUT }, async () => {
        const every30 = vi.spyOn(globalThis, "setInterval");
        const h = await startWorkerHarness("no_model", makeControlledProvider("e2e-aks-no-model"), (worker) => {
            worker._modelProvidersReloader = null;
            worker._modelProviders = undefined;
            worker._modelProviderTypes = undefined;
        });
        try {
            const at = every30.mock.results.findIndex(({ value }) => value === h.worker._modelProvidersReloadTimer);
            expect(every30.mock.calls[at]?.[1]).toBe(30_000);
            const [tick] = every30.mock.calls[at];
            h.worker._ensureToolsSandboxCleanup = h.ownLook;
            const run = async () => await h.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            tick();
            const first = await until("the first run", run);
            await until("its controller runs", async () => (await h.duroxideClient.getStatus(first.controllerInstanceId)).status === "Running");
            await h.duroxideClient.cancelInstance(first.controllerInstanceId, "lost");
            await until("its controller has ended", async () => (await h.duroxideClient.getStatus(first.controllerInstanceId)).status === "Failed");
            await h.worker._providerReconciliation;
            h.worker._startSystemAgents = async () => { throw new Error("no answer"); };
            tick();
            await until("another run", async () => (await run()).runId !== first.runId);
        } finally {
            every30.mockRestore();
            await h.stop();
        }
    });

    it("re-drives a crash between admission and dispatch, and recovers then replaces a cancelled controller", { timeout: TIMEOUT }, async () => {
        const provider = makeControlledProvider("e2e-aks-repair");
        const h = await startWorkerHarness("repair", provider);
        const origComplete = h.catalog.completeToolsSandboxCleanupItem.bind(h.catalog);
        const committedTokensByCleanupId = new Map();
        h.catalog.completeToolsSandboxCleanupItem = async (...args) => {
            const [cleanupId, ownerToken] = args;
            const result = await origComplete(...args);
            if (result === true) committedTokensByCleanupId.set(Number(cleanupId), ownerToken);
            return result;
        };
        try {
            const s = qId(h.cmsSchema);

            // Part A: Simulate crash between admission commit and Duroxide dispatch.
            let failFirstDispatch = true;
            const crashingClient = {
                async startOrchestrationVersioned(id, name, input, version) {
                    if (failFirstDispatch) {
                        failFirstDispatch = false;
                        throw new Error(`simulated crash dispatching ${id}`);
                    }
                    return h.duroxideClient.startOrchestrationVersioned(id, name, input, version);
                },
                async getStatus(instanceId) {
                    return h.duroxideClient.getStatus(instanceId);
                },
                async enqueueEvent(instanceId, eventName, payload) {
                    return h.duroxideClient.enqueueEvent(instanceId, eventName, payload);
                },
            };
            const crashingEnsureTool = createToolsSandboxCleanupManagerTools({
                catalog: h.catalog,
                duroxideClient: crashingClient,
                descriptor: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
                scripts: false,
            }).find((t) => t.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);

            const sbx1 = await createAndAcquireDedicatedSandbox(h.catalog, {
                providerId: provider.id,
                workerNodeId: h.workerNodeId,
                tag: "rep1",
            });
            await h.catalog.softDeleteSession(sbx1.sessionId);

            // First ensure commits admission in PG16 then crashes before dispatch.
            let crashErr = null;
            try {
                await crashingEnsureTool.handler({}, {
                    durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                    lifetimeId: h.managerLifetimeId,
                });
            } catch (e) {
                crashErr = e;
            }
            expect(crashErr).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
            assertNoLeaks(crashErr.message, [SANDBOX_MANAGER_SESSION_ID, h.managerLifetimeId]);

            const run1 = await h.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1).toBeTruthy();
            expect(run1.status).toBe("admitted");
            expect((await h.duroxideClient.getStatus(run1.controllerInstanceId)).status).toBe("NotFound");

            // Healthy ensure sees NotFound on the unbegun run and re-drives the exact same controller.
            const redriven = await h.ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: h.managerLifetimeId,
            });
            expect(redriven.action).toBe("redriven");
            expect(redriven.reason).toBeUndefined();
            assertNoLeaks(redriven, [run1.runId, SANDBOX_MANAGER_SESSION_ID, h.managerLifetimeId]);

            // No second run was created; the re-driven controller runs and deletes sandbox 1.
            const run1AfterRedrive = await h.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1AfterRedrive.runId).toBe(run1.runId);

            await until("sandbox 1 deleted by re-driven run", async () => {
                const box = await h.catalog.getToolsSandbox(sbx1.sandboxId);
                return box?.computeState === "deleted" ? box : null;
            });
            const { rows: [sbx1Cleanup] } = await h.catalog.pool.query(
                `SELECT cleanup_id FROM ${s}.tools_sandbox_cleanup WHERE sandbox_id = $1 AND scope = 'resource'`,
                [sbx1.sandboxId],
            );
            expect(committedTokensByCleanupId.get(Number(sbx1Cleanup.cleanup_id))?.startsWith(`pass:${h.workerNodeId}:${run1.runId}:`)).toBe(true);
            await until("run 1 reaches running status", async () => {
                const r = await h.store.readRun(run1.runId);
                return r?.status === "running" ? r : null;
            });
            expect((await h.duroxideClient.getStatus(run1.controllerInstanceId)).status).toBe("Running");

            // Part B: Cancel run 1's Duroxide controller directly, leaving run 1 wedged active in PG16.
            await h.duroxideClient.cancelInstance(run1.controllerInstanceId, "simulated controller death");
            await until("run 1 controller reaches terminal Duroxide status", async () => {
                const st = await h.duroxideClient.getStatus(run1.controllerInstanceId);
                return ["Failed", "Terminated", "Completed"].includes(st.status) ? st : null;
            });

            // Run 1 remains active in PG16 and no admin hold exists.
            const wedgedRun1 = await h.store.readRun(run1.runId);
            expect(wedgedRun1?.status).toBe("running");
            const controlBeforeRecover = await readSystemWorkflowControl(h.catalog.pool, h.cmsSchema, TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlBeforeRecover?.hold ?? null).toBeNull();

            // Queue a second deleted session's sandbox so the replacement run proves liveness.
            const sbx2 = await createAndAcquireDedicatedSandbox(h.catalog, {
                providerId: provider.id,
                workerNodeId: h.workerNodeId,
                tag: "rep2",
            });
            await h.catalog.softDeleteSession(sbx2.sessionId);

            // Ensure recovers the wedged run under the fence and starts a replacement run.
            const recovered = await h.ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: h.managerLifetimeId,
            });
            expect(recovered.action).toBe("recovered");
            expect(recovered.reason).toBeUndefined();
            expect(recovered.run?.state).toBe("admitted");
            assertNoLeaks(recovered, [run1.runId, SANDBOX_MANAGER_SESSION_ID, h.managerLifetimeId]);

            // Old run is marked failed with the fenced recover receipt.
            const run1AfterRecover = await h.store.readRun(run1.runId);
            expect(run1AfterRecover?.status).toBe("failed");
            const { rows: opRows } = await h.catalog.pool.query(
                `SELECT operation_id, kind
                   FROM ${s}.workflow_operations
                  WHERE workflow_session_id = $1 AND operation_id = $2`,
                [run1.workflowSessionId, `ensure:${run1.runId}:${h.managerLifetimeId}`],
            );
            expect(opRows).toHaveLength(1);
            expect(opRows[0].kind).toBe("recover");

            // Replacement run has a new runId + workflowSessionId + monotonic generation start key.
            const run2 = await h.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2).toBeTruthy();
            expect(run2.runId).not.toBe(run1.runId);
            expect(run2.workflowSessionId).not.toBe(run1.workflowSessionId);
            const expectedStartKey = `tools-sandbox-cleanup:${h.managerLifetimeId}:2`;
            expect(run2.startOperationId).toBe(`start:${workflowStartOperationId(expectedStartKey, expectedStartKey)}`);

            // Replacement run's controller starts and drives sandbox 2 to `deleted`.
            await until("sandbox 2 deleted by replacement run", async () => {
                const box = await h.catalog.getToolsSandbox(sbx2.sandboxId);
                return box?.computeState === "deleted" ? box : null;
            });
            const { rows: [sbx2Cleanup] } = await h.catalog.pool.query(
                `SELECT cleanup_id FROM ${s}.tools_sandbox_cleanup WHERE sandbox_id = $1 AND scope = 'resource'`,
                [sbx2.sandboxId],
            );
            expect(committedTokensByCleanupId.get(Number(sbx2Cleanup.cleanup_id))?.startsWith(`pass:${h.workerNodeId}:${run2.runId}:`)).toBe(true);
            await until("replacement run 2 reaches running status", async () => {
                const r = await h.store.readRun(run2.runId);
                return r?.status === "running" ? r : null;
            });
            expect((await h.duroxideClient.getStatus(run2.controllerInstanceId)).status).toBe("Running");
        } finally {
            h.catalog.completeToolsSandboxCleanupItem = origComplete;
            await h.stop();
        }
    });

    it("delivers the same pass visit twice through workflow-effect and commits each cleanup row at most once", { timeout: TIMEOUT }, async () => {
        const firstReleaseEntered = deferred();
        const firstReleaseGate = deferred();
        const secondReleaseEntered = deferred();
        const lateCompleteObserved = deferred();
        let resourceReleaseCount = 0;

        const provider = makeControlledProvider("e2e-aks-dup", async (request) => {
            resourceReleaseCount += 1;
            if (resourceReleaseCount === 1) {
                firstReleaseEntered.resolve(request);
                await firstReleaseGate.promise;
                return;
            }
            if (resourceReleaseCount === 2) {
                secondReleaseEntered.resolve(request);
            }
        });

        const h = await startWorkerHarness("dupvisit", provider);
        const origComplete = h.catalog.completeToolsSandboxCleanupItem.bind(h.catalog);
        const completeCalls = [];
        let trackedCleanupId = null;

        h.catalog.completeToolsSandboxCleanupItem = async (...args) => {
            const [cleanupId, workerId] = args;
            const result = await origComplete(...args);
            completeCalls.push({ cleanupId, ownerToken: workerId, result });
            if (cleanupId === trackedCleanupId && result === true) {
                // While the pass visit is still pending (before delivery #2 records
                // the effect result), release delivery #1 so its late commit runs
                // directly against PG16 and is refused.
                firstReleaseGate.resolve();
                let fallbackTimer;
                try {
                    await Promise.race([
                        lateCompleteObserved.promise,
                        new Promise((resolve) => { fallbackTimer = setTimeout(resolve, 10_000); }),
                    ]);
                } finally {
                    clearTimeout(fallbackTimer);
                }
            } else if (cleanupId === trackedCleanupId && result === false) {
                lateCompleteObserved.resolve();
            }
            return result;
        };

        try {
            const s = qId(h.cmsSchema);

            const sbx = await createAndAcquireDedicatedSandbox(h.catalog, {
                providerId: provider.id,
                workerNodeId: h.workerNodeId,
                tag: "dup1",
            });
            await h.catalog.softDeleteSession(sbx.sessionId);

            const { rows: [queued] } = await h.catalog.pool.query(
                `SELECT cleanup_id FROM ${s}.tools_sandbox_cleanup WHERE sandbox_id = $1 AND scope = 'resource'`,
                [sbx.sandboxId],
            );
            expect(queued).toBeTruthy();
            trackedCleanupId = Number(queued.cleanup_id);

            // Start the live Cleanup run via ensure.
            const started = await h.ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: h.managerLifetimeId,
            });
            expect(started.action).toBe("started");

            const run = await h.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run).toBeTruthy();

            // Wait for delivery #1 of the pass visit to claim the cleanup row and pause inside provider.release.
            await firstReleaseEntered.promise;

            const { rows: [pendingVisit] } = await h.catalog.pool.query(
                `SELECT node_execution_id, state, effect_attempts
                   FROM ${s}.workflow_node_executions
                  WHERE run_id = $1 AND node_id = 'pass' AND state = 'pending'
                  ORDER BY entered_at DESC
                  LIMIT 1`,
                [run.runId],
            );
            expect(pendingVisit).toBeTruthy();
            const nodeExecutionId = pendingVisit.node_execution_id;

            const { rows: [claimedRow] } = await h.catalog.pool.query(
                `SELECT status, attempts, lease_owner
                   FROM ${s}.tools_sandbox_cleanup
                  WHERE cleanup_id = $1`,
                [trackedCleanupId],
            );
            expect(claimedRow.status).toBe("in_progress");
            expect(Number(claimedRow.attempts)).toBe(1);
            const owner1 = claimedRow.lease_owner;
            const tokenPrefix = `pass:${h.workerNodeId}:${run.runId}:${nodeExecutionId}:`;
            expect(owner1.startsWith(tokenPrefix)).toBe(true);

            // Expire the lease and deliver the EXACT SAME visit a second time through Duroxide workflow-effect 1.0.0.
            await h.catalog.pool.query(
                `UPDATE ${s}.tools_sandbox_cleanup
                    SET lease_expires_at = now() - interval '5 seconds'
                  WHERE cleanup_id = $1`,
                [trackedCleanupId],
            );

            const dupEffectId = `dup-visit-${crypto.randomUUID()}`;
            await h.duroxideClient.startOrchestrationVersioned(
                dupEffectId,
                WORKFLOW_EFFECT_1_0_0_NAME,
                {
                    runId: run.runId,
                    nodeExecutionId,
                    controllerInstanceId: run.controllerInstanceId,
                },
                WORKFLOW_EFFECT_1_0_0_VERSION,
            );

            await secondReleaseEntered.promise;

            // Wait for the duplicate effect and the pass visit to finish.
            await until("duplicate workflow-effect to complete", async () => {
                const st = await h.duroxideClient.getStatus(dupEffectId);
                return st.status === "Completed" ? st : null;
            });
            await until("pass visit to reach completed", async () => {
                const node = await h.store.readNodeExecution(nodeExecutionId);
                return node?.state === "completed" ? node : null;
            });
            await until("both complete calls observed", async () => completeCalls.filter((c) => c.cleanupId === trackedCleanupId).length >= 2);

            // Verify exactly ONE commit succeeded and the late commit from delivery #1 was refused.
            const rowCompleteCalls = completeCalls.filter((c) => c.cleanupId === trackedCleanupId);
            expect(rowCompleteCalls).toHaveLength(2);
            const committed = rowCompleteCalls.filter((c) => c.result === true);
            const refused = rowCompleteCalls.filter((c) => c.result === false);
            expect(committed).toHaveLength(1);
            expect(refused).toHaveLength(1);
            expect(refused[0].ownerToken).toBe(owner1);
            const owner2 = committed[0].ownerToken;
            expect(owner2).not.toBe(owner1);
            expect(owner2.startsWith(tokenPrefix)).toBe(true);

            // Durable catalog state: completed once under owner2, sandbox deleted, effect_attempts >= 2.
            const { rows: [finalCleanupRow] } = await h.catalog.pool.query(
                `SELECT status, attempts, lease_owner
                   FROM ${s}.tools_sandbox_cleanup
                  WHERE cleanup_id = $1`,
                [trackedCleanupId],
            );
            expect(finalCleanupRow.status).toBe("completed");
            expect(Number(finalCleanupRow.attempts)).toBe(2);
            expect(finalCleanupRow.lease_owner).toBeNull();
            expect((await h.catalog.getToolsSandbox(sbx.sandboxId))?.computeState).toBe("deleted");

            const finalNode = await h.store.readNodeExecution(nodeExecutionId);
            expect(finalNode?.state).toBe("completed");
            expect(finalNode?.effectAttempts).toBeGreaterThanOrEqual(2);

            // Post-completion duplicate delivery of the exact same visit must short-circuit with zero work.
            const releasesBeforeReplay = provider.releaseCalls.length;
            const completesBeforeReplay = completeCalls.length;
            const postCompleteDupId = `dup-visit-after-${crypto.randomUUID()}`;
            await h.duroxideClient.startOrchestrationVersioned(
                postCompleteDupId,
                WORKFLOW_EFFECT_1_0_0_NAME,
                {
                    runId: run.runId,
                    nodeExecutionId,
                    controllerInstanceId: run.controllerInstanceId,
                },
                WORKFLOW_EFFECT_1_0_0_VERSION,
            );
            await until("post-completion duplicate effect to complete", async () => {
                const st = await h.duroxideClient.getStatus(postCompleteDupId);
                return st.status === "Completed" ? st : null;
            });
            expect(provider.releaseCalls.length).toBe(releasesBeforeReplay);
            expect(completeCalls.length).toBe(completesBeforeReplay);
            const nodeAfterReplay = await h.store.readNodeExecution(nodeExecutionId);
            expect(nodeAfterReplay?.effectAttempts).toBe(finalNode?.effectAttempts);
            expect(nodeAfterReplay?.outcome).toBe(finalNode?.outcome);
        } finally {
            firstReleaseGate.resolve();
            lateCompleteObserved.resolve();
            h.catalog.completeToolsSandboxCleanupItem = origComplete;
            await h.stop();
        }
    });
});
