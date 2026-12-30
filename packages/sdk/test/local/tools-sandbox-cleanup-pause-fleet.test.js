/**
 * T31: End-to-end integration tests for ToolsSandbox Cleanup pause cases and fleet uniformity.
 *
 * Uses real PilotSwarmWorker instances, real Duroxide PostgreSQL runtime, real CMS/WorkflowStore,
 * and real PilotSwarmManagementClient with portal admin attestation (`{ portalAdmin: true }`).
 *
 * Covers:
 * 1. Paused run is never repaired, replaced, or resumed by ensure: both with an ended controller
 *    (`Failed` or `Terminated`) and with a `NotFound` controller; recovers cleanly once an admin resumes it.
 * 2. Pause before begin (`paused_from = 'admitted'`) stays paused after ensure re-drives a lost
 *    dispatch onto a real Worker (real controller runs beginRun, admits zero pass visits, and
 *    resumes cleanly once an admin resumes it).
 * 3. Round-3 design fix (c): a portal-admin pause accepted during the controller probe (both on
 *    ensure's probe and on recover's second probe under the row lock) is never lost and does not
 *    poison the recover receipt, so a subsequent admin resume allows recovery in the same lifetime.
 * 4. Non-uniform fleet: one provider Worker and one providerless Worker on one queue — providerless
 *    visits bump `providerlessPassCount`, claim nothing, and status reports `fleetNonUniform: true`.
 * 5. Uniform fleet: two provider Workers on one queue report `fleetNonUniform: false` and settle a
 *    queued sandbox stop.
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tools-sandbox-cleanup-pause-fleet.test.js
 */
import "../helpers/prepared-stores.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, testTime } from "../helpers/local-env.js";
import { PilotSwarmWorker } from "../../src/worker.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY } from "../../src/cms.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
} from "../../src/workflow/system-workflows.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
    TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
    ensureToolsSandboxCleanup,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const ADMIN = { provider: "dev", subject: "ada-admin" };
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

async function until(predicate, label, timeoutMs = testTime.ms(45_000), intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            const value = await predicate();
            if (value) return value;
        } catch (err) {
            lastError = err;
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    const detail = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : "";
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}

function assertNoLeaks(payload, secrets = []) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    expect(text).not.toMatch(UUID_RE);
    for (const secret of secrets) {
        if (secret) expect(text).not.toContain(secret);
    }
}

function makeFakeProvider(id, onRelease) {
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
            throw new Error("unused in pause/fleet test");
        },
        async releaseSession() {}, async release() {},
        async stop(req) {
            if (onRelease) await onRelease(req);
        },
    };
}

async function waitForWorkerRow(catalog, workerNodeId, timeoutMs = testTime.ms(20_000)) {
    return until(async () => {
        const workers = await catalog.listWorkers();
        return workers.find((w) => w.workerNodeId === workerNodeId) ?? null;
    }, `worker heartbeat for ${workerNodeId}`, timeoutMs, 100);
}

/** A Worker looks after the Cleanup run once at its start. After that look, the test is the first one that starts the run. */
async function startWorker(worker) {
    await worker.start();
    await worker._providerReconciliation;
}

async function seedSandboxManagerSession(catalog, schema) {
    const s = qId(schema);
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

async function seedQueuedStop(catalog, schema, { providerId, tag }) {
    const s = qId(schema);
    const sandboxId = `sbx-pf-${tag}-${randomUUID().slice(0, 8)}`;
    const allocId = `alloc-pf-${tag}-${randomUUID().slice(0, 8)}`;
    const ownerId = `aad:user-pf-${tag}`;
    const binding = {
        sandboxId,
        allocationId: allocId,
        providerId,
        profileId: `${providerId}-default`,
        profileRevision: "r1",
        ownerId,
        lifetime: "dedicated",
    };
    await catalog.pool.query(
        `INSERT INTO ${s}.tools_sandboxes
            (sandbox_id, owner_id, owner_provider, owner_subject, lifetime,
             provider_id, profile_id, profile_revision, allocation_id, compute_state, version)
         VALUES ($1, $2, 'aad', $3, 'dedicated', $4, $5, 'r1', $6, 'stopping', 1)`,
        [sandboxId, ownerId, `user-pf-${tag}`, providerId, `${providerId}-default`, allocId],
    );
    const { rows: [row] } = await catalog.pool.query(
        `INSERT INTO ${s}.tools_sandbox_cleanup
            (scope, sandbox_id, allocation_id, provider_id, release_payload, status, attempts, next_attempt_at)
         VALUES ('resource', $1, $2, $3, $4::jsonb, 'pending', 0, now() - interval '10 seconds')
         RETURNING cleanup_id`,
        [sandboxId, allocId, providerId, JSON.stringify({ binding })],
    );
    return { cleanupId: Number(row.cleanup_id), sandboxId, allocId };
}

async function readCleanupRowStatus(catalog, schema, cleanupId) {
    const { rows } = await catalog.pool.query(
        `SELECT status, attempts, lease_owner FROM ${qId(schema)}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
        [cleanupId],
    );
    return rows[0] ?? null;
}

async function countMarkedRuns(catalog, schema) {
    const { rows } = await catalog.pool.query(
        `SELECT count(*)::int AS cnt FROM ${qId(schema)}.workflow_runs WHERE system_ref = $1 AND mode = 'live'`,
        [TOOLS_SANDBOX_CLEANUP_REF],
    );
    return rows[0].cnt;
}

async function countRecoverOps(catalog, schema, workflowSessionId, operationId) {
    const { rows } = await catalog.pool.query(
        `SELECT count(*)::int AS cnt FROM ${qId(schema)}.workflow_operations
          WHERE workflow_session_id = $1 AND operation_id = $2`,
        [workflowSessionId, operationId],
    );
    return rows[0].cnt;
}

function getEnsureTool(worker) {
    const tool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
    expect(tool).toBeTruthy();
    return tool;
}

function getStatusTool(worker) {
    const tool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
    expect(tool).toBeTruthy();
    return tool;
}

describe("T31: ToolsSandbox Cleanup pause cases and fleet uniformity (real Workers)", () => {
    let tmpDir;
    let emptyModelProvidersPath;

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-pf-"));
        emptyModelProvidersPath = path.join(tmpDir, "empty-model-providers.json");
        fs.writeFileSync(emptyModelProvidersPath, JSON.stringify({ providers: [] }), "utf8");
    });

    afterAll(() => {
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function createWorker(env, {
        workerNodeId,
        workerPool,
        providers = [],
        disableManagementAgents = false,
        stateSubdir = workerNodeId,
        workerLockTimeoutMs,
        orchestratorLockTimeoutMs,
    }) {
        const sessionStateDir = path.join(env.sessionStateDir, stateSubdir);
        fs.mkdirSync(sessionStateDir, { recursive: true });
        return new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            sessionStateDir,
            modelProvidersPath: emptyModelProvidersPath,
            workerNodeId,
            workerPool,
            disableManagementAgents,
            ...(providers.length > 0 ? { toolsSandboxProviders: providers } : {}),
            ...(workerLockTimeoutMs !== undefined ? { workerLockTimeoutMs } : {}),
            ...(orchestratorLockTimeoutMs !== undefined ? { orchestratorLockTimeoutMs } : {}),
            logLevel: process.env.DUROXIDE_LOG_LEVEL || "error",
        });
    }

    function createMgmt(env) {
        return new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath: emptyModelProvidersPath,
            workflowCommands: {},
        });
    }

    it("never repairs, replaces, or resumes a paused run with an ended controller or a NotFound controller, and repairs after admin resume", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const poolName = `pf-pause-${env.runId}`;
        const released = [];
        const provider = makeFakeProvider("prov-pause", (req) => {
            released.push(req.binding.allocationId);
        });
        const worker = createWorker(env, {
            workerNodeId: `w-pause-${env.runId}`,
            workerPool: poolName,
            providers: [provider],
            disableManagementAgents: false,
        });
        const mgmt = createMgmt(env);

        await startWorker(worker);
        await mgmt.start();
        try {
            const catalog = worker._catalog;
            const store = catalog.workflowStore();
            const duroxideClient = mgmt._duroxideClient;
            await waitForWorkerRow(catalog, `w-pause-${env.runId}`);
            const lifetimeId = await seedSandboxManagerSession(catalog, env.cmsSchema);

            const ensureTool = getEnsureTool(worker);
            const statusTool = getStatusTool(worker);

            const started = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(started.action).toBe("started");
            expect(["admitted", "running"]).toContain(started.run?.state);
            expect(started.fleetNonUniform).toBe(false);
            assertNoLeaks(started, [SANDBOX_MANAGER_SESSION_ID, lifetimeId]);

            const run1 = await until(async () => {
                const run = await store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
                const ctrl = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                return run?.status === "running" && (ctrl?.passCount ?? 0) >= 1 ? run : null;
            }, "Cleanup run to begin and complete its first pass");

            // Portal admin pauses the active run.
            const pauseReceipt = await mgmt.updateWorkflow(
                run1.workflowSessionId,
                { operation: "pause", operation_id: "t31-pause-1", run_id: run1.runId, reason: "maintenance" },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            expect(pauseReceipt.status).toBe("paused");
            expect((await store.readRun(run1.runId))?.pausedFrom).toBe("running");
            expect((await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF))?.hold).toBeNull();

            // Sub-case A: controller ends (Failed or Terminated) while paused -> ensure never repairs, replaces, or resumes.
            await duroxideClient.cancelInstance(run1.controllerInstanceId, "terminated by T31");
            const endedStatus = await until(async () => {
                const st = await duroxideClient.getStatus(run1.controllerInstanceId);
                return st?.status === "Failed" || st?.status === "Terminated" ? st : null;
            }, "cancelled controller to enter ended status");
            expect(["Failed", "Terminated"]).toContain(endedStatus.status);

            for (let i = 0; i < 2; i += 1) {
                const res = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
                expect(res.action).toBe("none");
                expect(res.reason).toBe("paused");
                expect(res.run?.state).toBe("paused");
                assertNoLeaks(res, [run1.runId, run1.workflowSessionId, lifetimeId, ADMIN.subject]);
            }
            const afterEnded = await store.readRun(run1.runId);
            expect(afterEnded?.status).toBe("paused");
            expect(afterEnded?.pausedFrom).toBe("running");
            expect(await countMarkedRuns(catalog, env.cmsSchema)).toBe(1);
            expect(await countRecoverOps(catalog, env.cmsSchema, run1.workflowSessionId, `ensure:${run1.runId}:${lifetimeId}`)).toBe(0);

            // Sub-case B: controller is deleted (NotFound) while paused -> ensure still does nothing (no re-drive, no replace, no resume).
            await duroxideClient.deleteInstance(run1.controllerInstanceId, true);
            expect((await duroxideClient.getStatus(run1.controllerInstanceId))?.status).toBe("NotFound");

            const queued = await seedQueuedStop(catalog, env.cmsSchema, { providerId: "prov-pause", tag: "paused" });
            for (let i = 0; i < 2; i += 1) {
                const res = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
                expect(res.action).toBe("none");
                expect(res.reason).toBe("paused");
                expect(res.run?.state).toBe("paused");
                assertNoLeaks(res, [run1.runId, queued.sandboxId, queued.allocId]);
            }
            expect((await duroxideClient.getStatus(run1.controllerInstanceId))?.status).toBe("NotFound");
            expect((await store.readRun(run1.runId))?.status).toBe("paused");
            expect(await countMarkedRuns(catalog, env.cmsSchema)).toBe(1);
            expect((await readCleanupRowStatus(catalog, env.cmsSchema, queued.cleanupId))?.status).toBe("pending");
            expect(released).toEqual([]);

            const pausedStatus = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(pausedStatus.reason).toBe("paused");
            expect(pausedStatus.run?.state).toBe("paused");
            expect(pausedStatus.queue.pending).toBe(1);

            // Once portal admin resumes the paused run, ensure recovers the dead run and replacement settles the queued stop.
            const resumeReceipt = await mgmt.updateWorkflow(
                run1.workflowSessionId,
                { operation: "resume", operation_id: "t31-resume-1", run_id: run1.runId, reason: "resume after maintenance" },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            expect(resumeReceipt.status).toBe("running");

            const recovered = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(recovered.action).toBe("recovered");
            expect(recovered.reason).toBeUndefined();
            expect(["admitted", "running"]).toContain(recovered.run?.state);
            expect((await store.readRun(run1.runId))?.status).toBe("failed");

            const run2 = await store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2?.runId).not.toBe(run1.runId);

            await until(async () => {
                const sb = await catalog.getToolsSandbox(queued.sandboxId);
                const row = await readCleanupRowStatus(catalog, env.cmsSchema, queued.cleanupId);
                return sb?.computeState === "stopped" && row?.status === "completed";
            }, "replacement Cleanup run to settle queued stop");
            expect(released).toEqual([queued.allocId]);
        } finally {
            await mgmt.stop().catch(() => {});
            await worker.stop().catch(() => {});
        }
    });

    it("keeps a pause before begin paused after ensure re-drives a lost dispatch onto a real Worker", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const poolName = `pf-prebegin-${env.runId}`;
        const released = [];
        const provider = makeFakeProvider("prov-prebegin", (req) => {
            released.push(req.binding.allocationId);
        });
        const worker = createWorker(env, {
            workerNodeId: `w-prebegin-${env.runId}`,
            workerPool: poolName,
            providers: [provider],
            disableManagementAgents: false,
        });
        const mgmt = createMgmt(env);

        await startWorker(worker);
        await mgmt.start();
        try {
            const catalog = worker._catalog;
            const store = catalog.workflowStore();
            const duroxideClient = mgmt._duroxideClient;
            await waitForWorkerRow(catalog, `w-prebegin-${env.runId}`);
            const lifetimeId = await seedSandboxManagerSession(catalog, env.cmsSchema);

            // Queue a stop before admission so any unpaused pass would immediately claim it.
            const queued = await seedQueuedStop(catalog, env.cmsSchema, { providerId: "prov-prebegin", tag: "prebegin" });

            // Simulate a crash between admission commit and controller dispatch.
            const failingHost = {
                catalog,
                store,
                scripts: false,
                duroxideClient: {
                    getStatus: (id) => duroxideClient.getStatus(id),
                    enqueueEvent: (id, q, data) => duroxideClient.enqueueEvent(id, q, data),
                    startOrchestrationVersioned: async () => {
                        throw new Error("simulated lost dispatch after admission");
                    },
                },
            };
            await expect(
                ensureToolsSandboxCleanup(
                    { catalog, workflowHost: failingHost, fleetPool: poolName },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                ),
            ).rejects.toBeTruthy();

            const admitted = await store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(admitted?.status).toBe("admitted");
            expect(admitted?.pausedFrom).toBeNull();
            expect((await duroxideClient.getStatus(admitted.controllerInstanceId))?.status).toBe("NotFound");

            // Portal admin pauses the run BEFORE its controller has begun.
            const pauseReceipt = await mgmt.updateWorkflow(
                admitted.workflowSessionId,
                { operation: "pause", operation_id: "t31-prebegin-pause", run_id: admitted.runId, reason: "hold before begin" },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            expect(pauseReceipt.status).toBe("paused");
            const pausedBeforeBegin = await store.readRun(admitted.runId);
            expect(pausedBeforeBegin?.status).toBe("paused");
            expect(pausedBeforeBegin?.pausedFrom).toBe("admitted");
            expect((await duroxideClient.getStatus(admitted.controllerInstanceId))?.status).toBe("NotFound");

            // Real Worker's ensure re-drives the exact lost dispatch; real controller begins and MUST stay paused.
            const ensureTool = getEnsureTool(worker);
            const statusTool = getStatusTool(worker);
            const redriven = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(redriven.action).toBe("redriven");
            expect(redriven.reason).toBe("paused");
            expect(redriven.run?.state).toBe("paused");

            // Wait until the real Workflow controller runs beginRun (paused_from flips from 'admitted' -> 'running').
            const begunPaused = await until(async () => {
                const run = await store.readRun(admitted.runId);
                const st = await duroxideClient.getStatus(admitted.controllerInstanceId);
                return run?.pausedFrom === "running" && st?.status === "Running" ? run : null;
            }, "re-driven controller to run beginRun while staying paused");
            expect(begunPaused.status).toBe("paused");
            expect(begunPaused.pausedFrom).toBe("running");

            // Zero pass visits admitted and queued stop remains untouched.
            expect(await store.listNodeExecutions(admitted.runId)).toEqual([]);
            expect((await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF))?.passCount).toBe(0);
            expect((await readCleanupRowStatus(catalog, env.cmsSchema, queued.cleanupId))?.status).toBe("pending");
            expect(released).toEqual([]);

            // Repeat ensure sees a begun paused run -> action "none", reason "paused".
            const afterRedrive = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(afterRedrive.action).toBe("none");
            expect(afterRedrive.reason).toBe("paused");
            expect(afterRedrive.run?.state).toBe("paused");
            expect(await countMarkedRuns(catalog, env.cmsSchema)).toBe(1);

            const st = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(st.reason).toBe("paused");
            expect(st.passCount).toBe(0);
            expect(st.queue.pending).toBe(1);
            expect(await store.listNodeExecutions(admitted.runId)).toEqual([]);
            expect((await readCleanupRowStatus(catalog, env.cmsSchema, queued.cleanupId))?.status).toBe("pending");
            expect(released).toEqual([]);

            // Admin resume wakes the already-begun controller and drains the queued stop.
            const resumeReceipt = await mgmt.updateWorkflow(
                admitted.workflowSessionId,
                { operation: "resume", operation_id: "t31-prebegin-resume", run_id: admitted.runId },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            expect(resumeReceipt.status).toBe("running");

            await until(async () => {
                const sb = await catalog.getToolsSandbox(queued.sandboxId);
                const row = await readCleanupRowStatus(catalog, env.cmsSchema, queued.cleanupId);
                const ctrl = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                return sb?.computeState === "stopped"
                    && row?.status === "completed"
                    && (ctrl?.passCount ?? 0) >= 1;
            }, "resumed Cleanup run to settle queued stop and record passCount");
            expect(released).toEqual([queued.allocId]);
            expect((await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF))?.passCount).toBeGreaterThanOrEqual(1);
        } finally {
            await mgmt.stop().catch(() => {});
            await worker.stop().catch(() => {});
        }
    });

    it("preserves a portal-admin pause accepted during the controller probe under the recovery lock (Round-3 fix (c))", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const poolName = `pf-fixc-${env.runId}`;
        const provider = makeFakeProvider("prov-fixc");
        const worker = createWorker(env, {
            workerNodeId: `w-fixc-${env.runId}`,
            workerPool: poolName,
            providers: [provider],
            disableManagementAgents: false,
        });
        const mgmt = createMgmt(env);

        await startWorker(worker);
        await mgmt.start();
        try {
            const catalog = worker._catalog;
            const store = catalog.workflowStore();
            const duroxideClient = mgmt._duroxideClient;
            await waitForWorkerRow(catalog, `w-fixc-${env.runId}`);
            const lifetimeId = await seedSandboxManagerSession(catalog, env.cmsSchema);

            const ensureTool = getEnsureTool(worker);
            const started = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(started.action).toBe("started");

            const run1 = await until(async () => {
                const run = await store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
                const ctrl = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                return run?.status === "running" && (ctrl?.passCount ?? 0) >= 1 ? run : null;
            }, "Cleanup run to enter running state and execute a pass");

            // Kill the real controller while run1 is running.
            await duroxideClient.cancelInstance(run1.controllerInstanceId, "terminated for fix (c) race");
            await until(async () => {
                const st = await duroxideClient.getStatus(run1.controllerInstanceId);
                return st?.status === "Failed" || st?.status === "Terminated";
            }, "controller to enter ended status");

            const recoverOpId = `ensure:${run1.runId}:${lifetimeId}`;

            // Window 1: portal admin pauses DURING ensure's initial controller probe.
            let probe1Injected = false;
            const probe1Host = {
                catalog,
                store,
                scripts: false,
                duroxideClient: {
                    startOrchestrationVersioned: (...args) => duroxideClient.startOrchestrationVersioned(...args),
                    enqueueEvent: (...args) => duroxideClient.enqueueEvent(...args),
                    async getStatus(instanceId) {
                        if (instanceId === run1.controllerInstanceId && !probe1Injected) {
                            probe1Injected = true;
                            await mgmt.updateWorkflow(
                                run1.workflowSessionId,
                                { operation: "pause", operation_id: "t31-fixc-pause-1", run_id: run1.runId, reason: "probe1 race" },
                                { principal: ADMIN },
                                { portalAdmin: true },
                            );
                        }
                        return duroxideClient.getStatus(instanceId);
                    },
                },
            };

            const res1 = await ensureToolsSandboxCleanup(
                { catalog, workflowHost: probe1Host, fleetPool: poolName },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(probe1Injected).toBe(true);
            expect(res1.action).toBe("none");
            expect(res1.reason).toBe("paused");
            expect(res1.run?.state).toBe("paused");
            expect((await store.readRun(run1.runId))?.status).toBe("paused");
            expect(await countMarkedRuns(catalog, env.cmsSchema)).toBe(1);
            expect(await countRecoverOps(catalog, env.cmsSchema, run1.workflowSessionId, recoverOpId)).toBe(0);

            // Admin resumes run1; Window 2: portal admin pauses DURING recoverWorkflowRun's second probe
            // so the pause is rechecked inside store.finishRun({ skipIfPaused: true }) under the row lock.
            await mgmt.updateWorkflow(
                run1.workflowSessionId,
                { operation: "resume", operation_id: "t31-fixc-resume-1", run_id: run1.runId },
                { principal: ADMIN },
                { portalAdmin: true },
            );

            let statusCalls = 0;
            let probe2Injected = false;
            const probe2Host = {
                catalog,
                store,
                scripts: false,
                duroxideClient: {
                    startOrchestrationVersioned: (...args) => duroxideClient.startOrchestrationVersioned(...args),
                    enqueueEvent: (...args) => duroxideClient.enqueueEvent(...args),
                    async getStatus(instanceId) {
                        if (instanceId === run1.controllerInstanceId) {
                            statusCalls += 1;
                            if (statusCalls === 2 && !probe2Injected) {
                                probe2Injected = true;
                                await mgmt.updateWorkflow(
                                    run1.workflowSessionId,
                                    { operation: "pause", operation_id: "t31-fixc-pause-2", run_id: run1.runId, reason: "probe2 race" },
                                    { principal: ADMIN },
                                    { portalAdmin: true },
                                );
                            }
                        }
                        return duroxideClient.getStatus(instanceId);
                    },
                },
            };

            const res2 = await ensureToolsSandboxCleanup(
                { catalog, workflowHost: probe2Host, fleetPool: poolName },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(probe2Injected).toBe(true);
            expect(statusCalls).toBe(2);
            expect(res2.action).toBe("none");
            expect(res2.reason).toBe("paused");
            expect(res2.run?.state).toBe("paused");
            expect((await store.readRun(run1.runId))?.status).toBe("paused");
            expect(await countMarkedRuns(catalog, env.cmsSchema)).toBe(1);
            expect(await countRecoverOps(catalog, env.cmsSchema, run1.workflowSessionId, recoverOpId)).toBe(0);

            // Admin resumes run1 again -> real Worker's ensure now recovers run1 and starts a healthy replacement.
            await mgmt.updateWorkflow(
                run1.workflowSessionId,
                { operation: "resume", operation_id: "t31-fixc-resume-2", run_id: run1.runId },
                { principal: ADMIN },
                { portalAdmin: true },
            );

            const recovered = await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(recovered.action).toBe("recovered");
            expect(recovered.reason).toBeUndefined();
            expect(["admitted", "running"]).toContain(recovered.run?.state);
            expect((await store.readRun(run1.runId))?.status).toBe("failed");

            const run2 = await until(async () => {
                const latest = await store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
                if (!latest || latest.runId === run1.runId || latest.status !== "running") return null;
                const ctrl = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                if ((ctrl?.passCount ?? 0) < 1) return null;
                const nodes = await store.listNodeExecutions(latest.runId);
                return nodes.length >= 1 ? latest : null;
            }, "replacement Cleanup run to run a pass and record its node execution on the real Worker");
            expect(recovered.run?.version).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(run2.systemRef).toBe(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2.systemVersion).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect((await store.listNodeExecutions(run2.runId)).length).toBeGreaterThanOrEqual(1);
        } finally {
            await mgmt.stop().catch(() => {});
            await worker.stop().catch(() => {});
        }
    });

    it("detects a non-uniform fleet (provider Worker + providerless Worker on one queue) via providerlessPassCount and fleetNonUniform", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const poolName = `pf-nonuniform-${env.runId}`;
        const provNodeId = `w-prov-${env.runId}`;
        const noProvNodeId = `w-noprov-${env.runId}`;
        const released = [];
        const makeProv = () => makeFakeProvider("prov-fleet", (req) => {
            released.push(req.binding.allocationId);
        });

        // Short Duroxide lock timeouts so any orchestration/worker lock held by
        // providerWorker when stop() runs expires in 5 s instead of the 60 s default
        // (microsoft/duroxide#83), letting providerlessWorker take over deterministically.
        const handoffLocks = { workerLockTimeoutMs: 5_000, orchestratorLockTimeoutMs: 5_000 };
        let providerWorker = createWorker(env, {
            workerNodeId: provNodeId,
            workerPool: poolName,
            providers: [makeProv()],
            disableManagementAgents: false,
            stateSubdir: "prov-1",
            ...handoffLocks,
        });
        const providerlessWorker = createWorker(env, {
            workerNodeId: noProvNodeId,
            workerPool: poolName,
            providers: [],
            disableManagementAgents: true,
            stateSubdir: "noprov-1",
            ...handoffLocks,
        });

        await startWorker(providerWorker);
        await providerlessWorker.start();
        try {
            const catalog = providerWorker._catalog;
            const provRow = await waitForWorkerRow(catalog, provNodeId);
            const noProvRow = await waitForWorkerRow(catalog, noProvNodeId);
            expect(provRow.info?.capabilities?.[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]).toEqual(["prov-fleet"]);
            expect(noProvRow.info?.capabilities?.[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]).toEqual([]);

            const lifetimeId = await seedSandboxManagerSession(catalog, env.cmsSchema);

            // Before starting the run, status already detects the non-uniform fleet on this pool.
            const initialStatus = await getStatusTool(providerWorker).handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
            });
            expect(initialStatus.fleetNonUniform).toBe(true);
            expect(initialStatus.providerlessPassCount).toBe(0);

            // Queue an initial stop (so a provider-handled pass 1 enters the 2 s busy wait) and start the run.
            await seedQueuedStop(catalog, env.cmsSchema, { providerId: "prov-fleet", tag: "mixed1" });
            const started = await getEnsureTool(providerWorker).handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId,
            });
            expect(started.action).toBe("started");
            expect(started.fleetNonUniform).toBe(true);

            // (1) Wait for pass 1 to complete and the controller to park in its wait state before stopping the provider Worker.
            const store = catalog.workflowStore();
            await until(async () => {
                const c = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                if (!c || c.passCount < 1) return null;
                const run = await store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
                if (!run) return null;
                const nodes = await store.listNodeExecutions(run.runId);
                const passDone = nodes.some(
                    (n) => n.nodeId === TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId && n.state === "completed",
                );
                const inWait = nodes.some(
                    (n) => (n.nodeId === "busy_wait" || n.nodeId === "idle_wait") && n.state === "pending",
                );
                return passDone && inWait ? c : null;
            }, "first Cleanup pass to complete and enter wait state on mixed fleet");

            // (2) Stop the provider Worker so only the providerless Worker polls the shared queue.
            await providerWorker.stop();
            providerWorker = null;

            // (3) Queue the untouched item AFTER the provider Worker has stopped, then record the baseline count.
            const untouchedItem = await seedQueuedStop(providerlessWorker._catalog, env.cmsSchema, {
                providerId: "prov-fleet",
                tag: "untouched",
            });
            const beforeProviderless = (
                await providerlessWorker._catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF)
            )?.providerlessPassCount ?? 0;

            // (4) Wait for the providerless Worker to execute a pass and bump providerlessPassCount.
            const control = await until(async () => {
                const c = await providerlessWorker._catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                return c && c.providerlessPassCount > beforeProviderless ? c : null;
            }, "providerless Worker to execute a pass and bump providerlessPassCount");

            // (5) Providerless visit claimed nothing and left the newly queued item pending.
            expect(control.lastPass?.workerHasProvider).toBe(false);
            expect(control.lastPass?.claimed).toBe(0);
            expect((await readCleanupRowStatus(providerlessWorker._catalog, env.cmsSchema, untouchedItem.cleanupId))?.status).toBe("pending");
            expect((await providerlessWorker._catalog.getToolsSandbox(untouchedItem.sandboxId))?.computeState).toBe("stopping");

            // (6) Restart the provider Worker on the same pool and read status/ensure.
            providerWorker = createWorker(env, {
                workerNodeId: provNodeId,
                workerPool: poolName,
                providers: [makeProv()],
                disableManagementAgents: false,
                stateSubdir: "prov-2",
                ...handoffLocks,
            });
            await providerWorker.start();
            await waitForWorkerRow(providerWorker._catalog, provNodeId);

            const statusAfter = await getStatusTool(providerWorker).handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
            });
            expect(statusAfter.fleetNonUniform).toBe(true);
            expect(statusAfter.providerlessPassCount).toBeGreaterThanOrEqual(beforeProviderless + 1);
            expect(statusAfter.passCount).toBeGreaterThanOrEqual(2);
            assertNoLeaks(statusAfter, [provNodeId, noProvNodeId, untouchedItem.sandboxId, untouchedItem.allocId]);

            const ensureAfter = await getEnsureTool(providerWorker).handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId,
            });
            expect(ensureAfter.action).toBe("none");
            expect(ensureAfter.reason).toBe("active");
            expect(ensureAfter.fleetNonUniform).toBe(true);
            expect(ensureAfter.providerlessPassCount).toBeGreaterThanOrEqual(beforeProviderless + 1);
            assertNoLeaks(ensureAfter, [provNodeId, noProvNodeId, untouchedItem.sandboxId, untouchedItem.allocId]);
        } finally {
            await providerWorker?.stop().catch(() => {});
            await providerlessWorker.stop().catch(() => {});
        }
    });

    it("uniform fleet (all provider Workers on one queue) reports fleetNonUniform=false and settles a queued stop", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const poolName = `pf-uniform-${env.runId}`;
        const node1 = `w-uni1-${env.runId}`;
        const node2 = `w-uni2-${env.runId}`;
        const released = [];

        const worker1 = createWorker(env, {
            workerNodeId: node1,
            workerPool: poolName,
            providers: [makeFakeProvider("prov-uniform", (req) => {
                released.push({ worker: node1, allocId: req.binding.allocationId });
            })],
            disableManagementAgents: false,
            stateSubdir: "uni-1",
        });
        const worker2 = createWorker(env, {
            workerNodeId: node2,
            workerPool: poolName,
            providers: [makeFakeProvider("prov-uniform", (req) => {
                released.push({ worker: node2, allocId: req.binding.allocationId });
            })],
            disableManagementAgents: false,
            stateSubdir: "uni-2",
        });

        await startWorker(worker1);
        await startWorker(worker2);
        try {
            const catalog = worker1._catalog;
            const row1 = await waitForWorkerRow(catalog, node1);
            const row2 = await waitForWorkerRow(catalog, node2);
            expect(row1.info?.capabilities?.[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]).toEqual(["prov-uniform"]);
            expect(row2.info?.capabilities?.[WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]).toEqual(["prov-uniform"]);

            const lifetimeId = await seedSandboxManagerSession(catalog, env.cmsSchema);

            const preStatus = await getStatusTool(worker1).handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
            });
            expect(preStatus.fleetNonUniform).toBe(false);
            expect(preStatus.providerlessPassCount).toBe(0);

            const queued = await seedQueuedStop(catalog, env.cmsSchema, { providerId: "prov-uniform", tag: "uni" });

            const started = await getEnsureTool(worker1).handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId,
            });
            expect(started.action).toBe("started");
            expect(started.fleetNonUniform).toBe(false);

            // Whichever provider Worker takes the visit settles the queued stop and writes the pass summary.
            await until(async () => {
                const sb = await catalog.getToolsSandbox(queued.sandboxId);
                const row = await readCleanupRowStatus(catalog, env.cmsSchema, queued.cleanupId);
                const ctrl = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                return sb?.computeState === "stopped"
                    && sb?.allocationId === null
                    && row?.status === "completed"
                    && (ctrl?.passCount ?? 0) >= 1
                    && ctrl?.lastPass?.workerHasProvider === true;
            }, "uniform fleet to settle queued stop and record pass summary");

            const settledSandbox = await catalog.getToolsSandbox(queued.sandboxId);
            expect(settledSandbox?.computeState).toBe("stopped");
            expect(settledSandbox?.allocationId).toBeNull();
            expect(released.map((r) => r.allocId)).toEqual([queued.allocId]);

            const control = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(control?.passCount).toBeGreaterThanOrEqual(1);
            expect(control?.providerlessPassCount).toBe(0);
            expect(control?.lastPass?.workerHasProvider).toBe(true);

            // Both Workers report a uniform fleet and an empty cleanup queue.
            for (const w of [worker1, worker2]) {
                const st = await getStatusTool(w).handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
                expect(st.fleetNonUniform).toBe(false);
                expect(st.providerlessPassCount).toBe(0);
                expect(st.passCount).toBeGreaterThanOrEqual(1);
                expect(st.queue.pending).toBe(0);
                expect(st.queue.inProgress).toBe(0);
                expect(st.queue.failing).toBe(0);
                assertNoLeaks(st, [node1, node2, queued.sandboxId, queued.allocId]);
            }
        } finally {
            await worker2.stop().catch(() => {});
            await worker1.stop().catch(() => {});
        }
    });
});
