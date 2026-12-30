/**
 * Integration tests for ToolsSandbox Cleanup Workflow upgrade (marker-based retire)
 * and copied-YAML refusal with scripts disabled (candidate 8, T30).
 *
 * Covers:
 * 1. V1 ("0.9.0", distinct YAML bytes & SHA-256) is active and ONLY V2 ("1.0.0")
 *    Workers run with scripts disabled throughout:
 *    - Real V2 Worker's registered `runScript` activity routes V1 to the SDK pass
 *      handler through its immutable `system_ref` marker (not YAML bytes).
 *    - V2 handler raises the version floor under the control-row lock to "1.0.0"
 *      and returns `retire` without claiming or releasing the queued stop.
 *    - V1 completes cleanly through `retired` (`status = 'completed'`, `outcome = 'succeeded'`).
 *    - Sandbox Manager's `tools_sandbox_cleanup_ensure` upgrades the definition
 *      and starts V2 ("1.0.0") with scripts still disabled.
 *    - V2 runs its pass on the real V2 Worker and drains the queued stop through
 *      the registered ToolsSandboxProvider.
 * 2. Copied Cleanup YAML in a user session definition (exact shipped YAML bytes &
 *    SHA-256), started without the trusted internal start:
 *    - Refused at Save and Start with `WORKFLOW_SCRIPTS_DISABLED` when scripts are
 *      off, leaving zero runs and zero pass handler invocations.
 *    - Defense in depth: even when started through a host that omits `scripts`,
 *      the admitted session and run stay unmarked (`system_ref IS NULL`) and fail
 *      with `unavailable` (`WORKFLOW_SCRIPTS_DISABLED_MESSAGE`) on the scripts-off
 *      Worker without ever invoking the SDK pass handler or draining the stop.
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tools-sandbox-cleanup-upgrade.test.js
 */
import "../helpers/prepared-stores.js";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "duroxide";
import { useSuiteEnv, testTime } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { PilotSwarmWorker } from "../../src/worker.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { WORKFLOW_CONTROLLER_VERSION } from "../../src/workflow/controller-version.ts";
import { jsonSha256 } from "../../src/workflow/json.ts";
import {
    WORKFLOW_SCRIPTS_DISABLED,
    WORKFLOW_SCRIPTS_DISABLED_MESSAGE,
} from "../../src/workflow/scripts-gate.ts";
import { controlWorkflowRun, dispatchWorkflowRun } from "../../src/workflow/service.ts";
import { startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { WorkflowStore } from "../../src/workflow/store.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    loadSystemWorkflow,
} from "../../src/workflow/system-workflows.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
    TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = testTime.ms(120_000);

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function makeTempSchema(prefix) {
    return `ps_test_${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

function makeFakeProvider(id, releasedAllocations) {
    return {
        id,
        async listProfiles() {
            return [{
                profileId: `${id}-default`,
                revision: "r1",
                label: `Fake ${id}`,
                accessSummary: "Upgrade test workspace",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
            }];
        },
        async acquire() {
            throw new Error("acquire is unused in cleanup upgrade test");
        },
        async releaseSession() {}, async release() {},
        async stop(req) {
            releasedAllocations.push(req.binding.allocationId);
        },
    };
}

async function waitUntil(fn, timeoutMs, label, intervalMs = 150, describeState = null) {
    const deadline = Date.now() + timeoutMs;
    let lastValue;
    while (Date.now() < deadline) {
        lastValue = await fn();
        if (lastValue) return lastValue;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    let detail = "";
    if (typeof describeState === "function") {
        try {
            detail = `\nState: ${JSON.stringify(await describeState(), null, 2)}`;
        } catch (err) {
            detail = `\nState read failed: ${String(err)}`;
        }
    }
    throw new Error(`Timed out after ${timeoutMs} ms waiting for: ${label}${detail}`);
}

async function seedResourceCleanupStop(pool, schema, { providerId, tag }) {
    const s = qId(schema);
    const sandboxId = `sbx-upg-${tag}-${crypto.randomUUID().slice(0, 8)}`;
    const allocId = `alloc-upg-${tag}-${crypto.randomUUID().slice(0, 8)}`;
    const ownerId = `aad:user-upg-${tag}`;
    const binding = {
        sandboxId,
        allocationId: allocId,
        providerId,
        profileId: `${providerId}-default`,
        profileRevision: "r1",
        ownerId,
        lifetime: "dedicated",
    };
    await pool.query(
        `INSERT INTO ${s}.tools_sandboxes
            (sandbox_id, owner_id, owner_provider, owner_subject, lifetime,
             provider_id, profile_id, profile_revision, allocation_id, compute_state, version)
         VALUES ($1, $2, 'aad', $3, 'dedicated', $4, $5, 'r1', $6, 'stopping', 1)`,
        [sandboxId, ownerId, `user-upg-${tag}`, providerId, `${providerId}-default`, allocId],
    );
    const { rows: [row] } = await pool.query(
        `INSERT INTO ${s}.tools_sandbox_cleanup
            (scope, sandbox_id, allocation_id, provider_id, release_payload, status, attempts, next_attempt_at)
         VALUES ('resource', $1, $2, $3, $4::jsonb, 'pending', 0, now() - interval '10 seconds')
         RETURNING cleanup_id`,
        [sandboxId, allocId, providerId, JSON.stringify({ binding })],
    );
    return { cleanupId: Number(row.cleanup_id), sandboxId, allocId, binding };
}

describe("T30: ToolsSandbox cleanup upgrade (marker-based retire) and copied YAML refusal", () => {
    let tmpDir;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;
    let prevWorkflowScripts;
    const schemasToDrop = [];

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-upgrade-"));
        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "upgrade-test-openai",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "upgrade-test-model" }],
            }],
        }));
        prevModelProvidersPath = process.env.MODEL_PROVIDERS_PATH;
        prevPsModelProvidersPath = process.env.PS_MODEL_PROVIDERS_PATH;
        prevWorkflowScripts = process.env.PILOTSWARM_WORKFLOW_SCRIPTS;
        process.env.MODEL_PROVIDERS_PATH = modelProvidersPath;
        process.env.PS_MODEL_PROVIDERS_PATH = modelProvidersPath;
        process.env.PILOTSWARM_WORKFLOW_SCRIPTS = "0";
    });

    afterAll(async () => {
        if (prevModelProvidersPath === undefined) delete process.env.MODEL_PROVIDERS_PATH;
        else process.env.MODEL_PROVIDERS_PATH = prevModelProvidersPath;
        if (prevPsModelProvidersPath === undefined) delete process.env.PS_MODEL_PROVIDERS_PATH;
        else process.env.PS_MODEL_PROVIDERS_PATH = prevPsModelProvidersPath;
        if (prevWorkflowScripts === undefined) delete process.env.PILOTSWARM_WORKFLOW_SCRIPTS;
        else process.env.PILOTSWARM_WORKFLOW_SCRIPTS = prevWorkflowScripts;

        const store = getEnv().store;
        if (schemasToDrop.length > 0 && store) {
            const cat = await PgSessionCatalog.create(store, "public");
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

    it("V1 active with only V2 Workers running (scripts off): V1 retires through its marker, V2 starts and drains a queued stop", { timeout: TIMEOUT }, async () => {
        const storeUrl = getEnv().store;
        const cmsSchema = makeTempSchema("tsbx_upg_cms");
        const duroxideSchema = makeTempSchema("tsbx_upg_dux");
        const factsSchema = makeTempSchema("tsbx_upg_facts");
        schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

        const releasedAllocations = [];
        const providerId = "aks-upgrade-v2";
        const workerNodeId = "v2-upgrade-worker-1";
        const passHandlerMetaSpy = vi.spyOn(WorkflowStore.prototype, "readSessionSystemMeta");

        const worker = new PilotSwarmWorker({
            store: storeUrl,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-upgrade-v2"),
            modelProvidersPath,
            workerNodeId,
            disableManagementAgents: false,
            workflowScripts: { enabled: false },
            toolsSandboxProviders: [makeFakeProvider(providerId, releasedAllocations)],
            logLevel: "error",
        });

        await worker.start();
        try {
            expect(worker.sessionManager.workflowScriptsEnabled).toBe(false);
            expect(typeof worker.toolsSandboxCleanupPassHandler).toBe("function");
            // The Worker looks after the Cleanup run once at its start. If this look finds the manager below, it attaches V2 before V1.
            await worker._providerReconciliation;

            const ensureTool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
            const statusTool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
            expect(ensureTool).toBeTruthy();
            expect(statusTool).toBeTruthy();

            const catalog = worker._catalog;
            const store = catalog.workflowStore();
            const duroxideClient = new Client(worker._provider);
            const s = qId(cmsSchema);

            // Wait for the V2 provider Worker to register its heartbeat in the workers table.
            const workerRow = await waitUntil(async () => {
                const workers = await catalog.listWorkers();
                return workers.find((w) => w.workerNodeId === workerNodeId) ?? null;
            }, testTime.ms(15_000), "V2 worker heartbeat");
            expect(workerRow).toBeTruthy();

            // Create the Sandbox Manager system session and capture its current lifetime id.
            await catalog.pool.query(
                `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, $2, NULL, NULL, NULL, NULL)`,
                [SANDBOX_MANAGER_SESSION_ID, SANDBOX_MANAGER_AGENT_ID],
            );
            const { rows: [mgrRow] } = await catalog.pool.query(
                `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            const lifetimeId = mgrRow.lifetime_id;
            expect(typeof lifetimeId).toBe("string");
            expect(lifetimeId.length).toBeGreaterThan(0);

            // Queue a ToolsSandbox stop waiting to be drained.
            const queuedStop = await seedResourceCleanupStop(catalog.pool, cmsSchema, {
                providerId,
                tag: "v1v2",
            });

            // Build V1 ("0.9.0") with distinct YAML bytes and SHA-256 from V2 ("1.0.0").
            const v2Loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
            expect(v2Loaded.descriptor.version).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            const v1Yaml = v2Loaded.yaml
                .replace(`version: "${TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version}"`, 'version: "0.9.0"')
                .replace(
                    "One cleanup pass. The SDK runs it in-process for the marked run.",
                    "One V1 cleanup pass. Retires through its marker on V2 Workers.",
                );
            const v1Compiled = compileWorkflow(v1Yaml);
            expect(v1Compiled.valid).toBe(true);
            expect(v1Compiled.version).toBe("0.9.0");
            expect(v1Compiled.yamlSha256).not.toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);

            // Attach V1 revision 1 to the Sandbox Manager definition (mirrors an active V1 deployment).
            const v1Attached = await store.sessionDefinitions.attachPackage({
                ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
                name: TOOLS_SANDBOX_CLEANUP_REF,
                yaml: v1Yaml,
                compiled: v1Compiled,
                package: {
                    packageId: "sdk-mgmt",
                    packageName: "pilotswarm",
                    semver: "0.9.0",
                    sha256: v1Compiled.yamlSha256,
                    cardDigest: v2Loaded.cardDigest,
                },
                card: v2Loaded.card,
                actor: { kind: "system", name: SANDBOX_MANAGER_AGENT_ID },
                operationId: `tools-sandbox-cleanup:attach:${lifetimeId}:0.9.0`,
                requestSha256: jsonSha256({ op: "attach-v1", version: "0.9.0", sha: v1Compiled.yamlSha256 }),
                seenBySession: false,
                internalSystemAttach: {
                    marker: TOOLS_SANDBOX_CLEANUP_REF,
                    managerSessionId: SANDBOX_MANAGER_SESSION_ID,
                },
            });
            expect(v1Attached.receipt.revision).toBe(1);

            // Admit V1 ("0.9.0") as the active marked Cleanup run and seed the control row floor at 0.9.0.
            const v1WorkflowSessionId = crypto.randomUUID();
            const v1RunId = crypto.randomUUID();
            const v1OperationId = `tools-sandbox-cleanup:${lifetimeId}:v1-seed`;
            const v1RequestSha = jsonSha256({ op: v1OperationId, sha: v1Compiled.yamlSha256 });
            const v1Attestation = {
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                version: "0.9.0",
                yamlSha256: v1Compiled.yamlSha256,
                managerLifetimeId: lifetimeId,
            };
            const v1Stored = await store.createDefinition({
                workflowSessionId: v1WorkflowSessionId,
                parentSessionId: SANDBOX_MANAGER_SESSION_ID,
                notifyParent: true,
                yaml: v1Yaml,
                compiled: v1Compiled,
                actor: { kind: "system", name: SANDBOX_MANAGER_AGENT_ID },
                operationId: v1OperationId,
                requestSha256: v1RequestSha,
                publish: true,
                start: {
                    runId: v1RunId,
                    mode: "live",
                    controllerInstanceId: `session-${v1WorkflowSessionId}`,
                    inputsText: "{}",
                    kvText: "{}",
                    testAgentMode: null,
                    controllerVersion: WORKFLOW_CONTROLLER_VERSION,
                    systemStart: v1Attestation,
                },
                title: "Workflow: tools-sandbox-cleanup",
                sessionPin: {
                    ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
                    definitionId: v1Attached.receipt.definitionId,
                    revision: v1Attached.receipt.revision,
                },
                systemStart: {
                    attestation: v1Attestation,
                    creationConfig: {
                        workflow: {
                            apiVersion: "pilotswarm.dev/v1",
                            fingerprint: "workflow-create-v1",
                            requestSha256: v1RequestSha,
                            operationId: v1OperationId,
                            name: v1Compiled.name,
                            version: v1Compiled.version,
                            yamlSha256: v1Compiled.yamlSha256,
                            irSha256: v1Compiled.irSha256,
                            sessionPin: {
                                ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
                                definitionId: v1Attached.receipt.definitionId,
                                revision: v1Attached.receipt.revision,
                            },
                        },
                    },
                },
            });

            // Control row starts at V1 floor ("0.9.0").
            const controlBeforeRetire = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlBeforeRetire).toMatchObject({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: "0.9.0",
                minVersionSha256: v1Compiled.yamlSha256,
                passCount: 0,
            });

            // Dispatch V1's real Duroxide controller onto the running V2 Worker (scripts disabled).
            const workflowHost = {
                catalog,
                store,
                duroxideClient,
                scripts: false,
            };
            await dispatchWorkflowRun(workflowHost, v1Stored.receipt, {
                policyActor: {
                    kind: "manager_ensure",
                    marker: TOOLS_SANDBOX_CLEANUP_REF,
                    sessionId: SANDBOX_MANAGER_SESSION_ID,
                },
            });

            // Wait for V1 to visit `pass` on the V2 Worker, raise the floor, return `retire`, and end cleanly.
            const v1FinalRun = await waitUntil(async () => {
                const run = await store.readRun(v1RunId);
                return run && run.status === "completed" ? run : null;
            }, testTime.ms(30_000), "V1 run retiring on V2 Worker", 150, async () => {
                const [run, ctl, ctrlStatus, nodes] = await Promise.all([
                    store.readRun(v1RunId),
                    catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF),
                    duroxideClient.getStatus(`session-${v1WorkflowSessionId}`).catch((e) => ({ err: String(e) })),
                    catalog.pool.query(
                        `SELECT node_id, state, outcome, result_kind, error FROM ${s}.workflow_node_executions WHERE run_id = $1 ORDER BY ordinal ASC`,
                        [v1RunId],
                    ).then((r) => r.rows),
                ]);
                return { runStatus: run?.status, ctrlStatus, ctl, nodes };
            });
            expect(v1FinalRun.terminalOutcome).toBe("succeeded");
            expect(v1FinalRun.terminalNodeId).toBe("retired");
            expect(v1FinalRun.systemVersion).toBe("0.9.0");
            expect(v1FinalRun.systemYamlSha256).toBe(v1Compiled.yamlSha256);

            const { rows: v1Nodes } = await catalog.pool.query(
                `SELECT node_id, state, outcome, result_kind
                   FROM ${s}.workflow_node_executions
                  WHERE run_id = $1
                  ORDER BY ordinal ASC`,
                [v1RunId],
            );
            const v1Pass = v1Nodes.find((n) => n.node_id === "pass");
            const v1Retired = v1Nodes.find((n) => n.node_id === "retired");
            expect(v1Pass).toMatchObject({ state: "completed", outcome: "retire", result_kind: "business" });
            expect(v1Retired).toMatchObject({ state: "completed", outcome: "succeeded", result_kind: "business" });

            // Floor was raised to V2 ("1.0.0") under the control-row lock, and V1 did NOT claim or release the queued stop.
            const controlAfterRetire = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlAfterRetire).toMatchObject({
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                passCount: 0,
                providerlessPassCount: 0,
            });
            expect(releasedAllocations).toEqual([]);
            const { rows: [stopBeforeV2] } = await catalog.pool.query(
                `SELECT status FROM ${s}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [queuedStop.cleanupId],
            );
            expect(stopBeforeV2.status).toBe("pending");

            // Now Sandbox Manager calls the real Worker's registered `tools_sandbox_cleanup_ensure` tool.
            const ensureRes = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId,
            });
            expect(ensureRes).toMatchObject({
                action: "started",
                floor: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                fleetNonUniform: false,
                run: {
                    version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                },
            });

            const v2Run = await store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(v2Run).toBeTruthy();
            expect(v2Run.runId).not.toBe(v1RunId);
            expect(v2Run.systemRef).toBe(TOOLS_SANDBOX_CLEANUP_REF);
            expect(v2Run.systemVersion).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(v2Run.systemYamlSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);

            // Manager definition upgraded cleanly from V1 revision 1 to V2 revision 2.
            const upgradedDef = await store.sessionDefinitions.readDefinitionByName(
                SANDBOX_MANAGER_SESSION_ID,
                TOOLS_SANDBOX_CLEANUP_REF,
            );
            expect(upgradedDef?.currentRevision).toBe(2);

            // Wait for V2 to run its pass on the real V2 Worker (scripts still disabled) and drain the queued stop.
            const drainedRow = await waitUntil(async () => {
                const { rows } = await catalog.pool.query(
                    `SELECT status, attempts FROM ${s}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                    [queuedStop.cleanupId],
                );
                return rows[0]?.status === "completed" ? rows[0] : null;
            }, testTime.ms(30_000), "V2 Cleanup run draining queued stop");
            expect(drainedRow.status).toBe("completed");
            expect(releasedAllocations).toEqual([queuedStop.allocId]);

            // Sandbox compute_state transitioned to stopped.
            const sandboxAfter = await catalog.getToolsSandbox(queuedStop.sandboxId);
            expect(sandboxAfter?.computeState).toBe("stopped");

            // V2's first pass execution completed with outcome `busy` and updated control-row counters.
            const v2PassNode = await waitUntil(async () => {
                const { rows } = await catalog.pool.query(
                    `SELECT node_id, state, outcome, result_kind, output
                       FROM ${s}.workflow_node_executions
                      WHERE run_id = $1 AND node_id = 'pass' AND state = 'completed'
                      ORDER BY ordinal ASC LIMIT 1`,
                    [v2Run.runId],
                );
                return rows[0] ?? null;
            }, testTime.ms(15_000), "V2 pass node completion");
            expect(v2PassNode).toMatchObject({ state: "completed", outcome: "busy", result_kind: "business" });
            const v2PassOutput = typeof v2PassNode.output === "string"
                ? JSON.parse(v2PassNode.output)
                : v2PassNode.output;
            expect(v2PassOutput).toMatchObject({
                claimed: 1,
                completed: 1,
                failed: 0,
                deferred: 0,
                workerHasProvider: true,
            });
            expect(passHandlerMetaSpy).toHaveBeenCalled();

            const controlAfterDrain = await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlAfterDrain.passCount).toBeGreaterThanOrEqual(1);
            expect(controlAfterDrain.providerlessPassCount).toBe(0);
            expect(controlAfterDrain.lastPass).toMatchObject({
                workerHasProvider: true,
            });

            // Status tool reports V2 active and empty queue.
            const statusAfterDrain = await statusTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId,
            });
            expect(statusAfterDrain).toMatchObject({
                action: "none",
                reason: "active",
                floor: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                fleetNonUniform: false,
                run: {
                    state: "running",
                    version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                },
                queue: {
                    pending: 0,
                    inProgress: 0,
                    failing: 0,
                    openOver5m: 0,
                },
            });
            expect(statusAfterDrain.passCount).toBeGreaterThanOrEqual(1);
        } finally {
            passHandlerMetaSpy.mockRestore();
            await worker.stop();
        }
    });

    it("copied Cleanup YAML in a session definition is refused at Start with scripts off and never reaches the SDK pass handler", { timeout: TIMEOUT }, async () => {
        const storeUrl = getEnv().store;
        const cmsSchema = makeTempSchema("tsbx_copy_cms");
        const duroxideSchema = makeTempSchema("tsbx_copy_dux");
        const factsSchema = makeTempSchema("tsbx_copy_facts");
        schemasToDrop.push(cmsSchema, duroxideSchema, factsSchema);

        const releasedAllocations = [];
        const providerId = "aks-copy-test";
        const workerNodeId = "v2-copy-worker-1";

        // `readSessionSystemMeta` is invoked exclusively by `createToolsSandboxCleanupPassHandler`.
        const passHandlerMetaSpy = vi.spyOn(WorkflowStore.prototype, "readSessionSystemMeta");

        const worker = new PilotSwarmWorker({
            store: storeUrl,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            sessionStateDir: path.join(tmpDir, "state-copy-v2"),
            modelProvidersPath,
            workerNodeId,
            disableManagementAgents: false,
            workflowScripts: { enabled: false },
            toolsSandboxProviders: [makeFakeProvider(providerId, releasedAllocations)],
            logLevel: "error",
        });

        await worker.start();

        const mgmt = new PilotSwarmManagementClient({
            store: storeUrl,
            cmsSchema,
            duroxideSchema,
            factsSchema,
            modelProvidersPath,
            workflowCommands: {},
            workflowScripts: false,
        });
        await mgmt.start();

        try {
            expect(worker.sessionManager.workflowScriptsEnabled).toBe(false);

            const catalog = worker._catalog;
            const store = catalog.workflowStore();
            const duroxideClient = new Client(worker._provider);
            const s = qId(cmsSchema);

            // Create a normal user session and a queued stop that must stay untouched.
            const userSessionId = crypto.randomUUID();
            const principal = { provider: "entra", subject: "copied-yaml-user" };
            await catalog.pool.query(
                `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, $2, $3)`,
                [userSessionId, principal.provider, principal.subject],
            );
            const queuedStop = await seedResourceCleanupStop(catalog.pool, cmsSchema, {
                providerId,
                tag: "copied",
            });

            // Exact shipped Cleanup YAML (byte-for-byte identical, matching descriptor SHA-256).
            const shipped = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
            expect(shipped.yamlSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);

            // 1. Saving the copied YAML through the scripts-off management client is refused.
            await expect(
                mgmt.saveSessionWorkflowDefinition(
                    userSessionId,
                    {
                        name: "tools-sandbox-cleanup",
                        yaml: shipped.yaml,
                        operationId: "op-save-copied-refused",
                    },
                    { principal },
                ),
            ).rejects.toMatchObject({ code: WORKFLOW_SCRIPTS_DISABLED });

            // 2. Simulate a pre-existing session definition holding the exact copied Cleanup YAML.
            const copiedCompiled = compileWorkflow(shipped.yaml);
            expect(copiedCompiled.valid).toBe(true);
            expect(copiedCompiled.yamlSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
            const savedCopied = await store.sessionDefinitions.save({
                ownerSessionId: userSessionId,
                name: "tools-sandbox-cleanup",
                yaml: shipped.yaml,
                compiled: copiedCompiled,
                expected: null,
                actor: { kind: "user", provider: principal.provider, subject: principal.subject },
                operationId: "op-save-copied-direct",
                requestSha256: jsonSha256({ op: "save-copied", sha: shipped.yamlSha256 }),
                seenBySession: false,
            });
            expect(savedCopied.receipt.definitionId).toBeTruthy();

            // 3. Starting the copied definition without `systemStart` is refused at Start with scripts off
            //    both via `startSessionWorkflowDefinition` directly and via `PilotSwarmManagementClient`.
            const hostScriptsOff = {
                catalog,
                store,
                duroxideClient,
                scripts: false,
            };
            await expect(
                startSessionWorkflowDefinition(hostScriptsOff, {
                    ownerSessionId: userSessionId,
                    definition: { definitionId: savedCopied.receipt.definitionId },
                    inputs: {},
                    actor: { kind: "user", provider: principal.provider, subject: principal.subject },
                    operationId: "op-start-copied-direct",
                    key: "copied-start-direct",
                }),
            ).rejects.toMatchObject({ code: WORKFLOW_SCRIPTS_DISABLED });

            await expect(
                mgmt.startSessionWorkflowDefinition(
                    userSessionId,
                    {
                        definitionId: savedCopied.receipt.definitionId,
                        inputs: {},
                        workspace: "none",
                        operationId: "op-start-copied-mgmt",
                        key: "copied-start-mgmt",
                    },
                    { principal },
                ),
            ).rejects.toMatchObject({ code: WORKFLOW_SCRIPTS_DISABLED });

            // Zero runs, zero workflow sessions, zero pass handler calls, and queued stop untouched.
            const { rows: [countsAfterRefusal] } = await catalog.pool.query(
                `SELECT
                    (SELECT count(*)::int FROM ${s}.workflow_runs) AS runs,
                    (SELECT count(*)::int FROM ${s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow') AS wf_sessions`,
                [userSessionId],
            );
            expect(countsAfterRefusal).toEqual({ runs: 0, wf_sessions: 0 });
            expect(passHandlerMetaSpy).not.toHaveBeenCalled();
            expect(releasedAllocations).toEqual([]);

            // 4. Defense in depth: even if started through a host that omits `scripts` (scripts: undefined),
            //    the admitted session and run stay unmarked (`system_ref IS NULL`) and the scripts-off Worker
            //    refuses `pass` as an ordinary disabled script — never invoking the SDK pass handler.
            const hostScriptsUnknown = {
                catalog,
                store,
                duroxideClient,
            };
            const unmarkedStart = await startSessionWorkflowDefinition(hostScriptsUnknown, {
                ownerSessionId: userSessionId,
                definition: { definitionId: savedCopied.receipt.definitionId },
                inputs: {},
                actor: { kind: "user", provider: principal.provider, subject: principal.subject },
                operationId: "op-start-copied-unmarked",
                key: "copied-start-unmarked",
            });
            expect(unmarkedStart.runId).toBeTruthy();

            const { rows: [unmarkedSess] } = await catalog.pool.query(
                `SELECT system_ref FROM ${s}.sessions WHERE session_id = $1`,
                [unmarkedStart.workflowId],
            );
            expect(unmarkedSess.system_ref).toBeNull();

            const { rows: [unmarkedRun] } = await catalog.pool.query(
                `SELECT yaml_sha256, system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id
                   FROM ${s}.workflow_runs WHERE run_id = $1`,
                [unmarkedStart.runId],
            );
            expect(unmarkedRun).toEqual({
                yaml_sha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                system_ref: null,
                system_version: null,
                system_yaml_sha256: null,
                system_manager_lifetime_id: null,
            });

            // Wait for the real scripts-off Worker to visit `pass` on the unmarked copied run.
            const unmarkedPass = await waitUntil(async () => {
                const { rows } = await catalog.pool.query(
                    `SELECT node_id, state, outcome, result_kind, error
                       FROM ${s}.workflow_node_executions
                      WHERE run_id = $1 AND node_id = 'pass' AND state = 'completed'
                      ORDER BY ordinal ASC LIMIT 1`,
                    [unmarkedStart.runId],
                );
                return rows[0] ?? null;
            }, testTime.ms(30_000), "unmarked copied YAML pass rejection on scripts-off Worker");

            expect(unmarkedPass.result_kind).toBe("runtime_error");
            const parsedError = typeof unmarkedPass.error === "string"
                ? JSON.parse(unmarkedPass.error)
                : unmarkedPass.error;
            expect(parsedError).toMatchObject({
                code: "unavailable",
                message: WORKFLOW_SCRIPTS_DISABLED_MESSAGE,
            });

            // SDK pass handler was never invoked, no control row was created, and the queued stop remains pending.
            expect(passHandlerMetaSpy).not.toHaveBeenCalled();
            expect(releasedAllocations).toEqual([]);
            expect(await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF)).toBeNull();
            const { rows: [stopAfterCopied] } = await catalog.pool.query(
                `SELECT status FROM ${s}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [queuedStop.cleanupId],
            );
            expect(stopAfterCopied.status).toBe("pending");

            // Cancel the unmarked run cleanly before shutting down the worker.
            await controlWorkflowRun(
                hostScriptsUnknown,
                unmarkedStart.workflowId,
                {
                    operation: "cancel",
                    runId: unmarkedStart.runId,
                    reason: "test teardown",
                },
                {
                    actor: { kind: "user", provider: principal.provider, subject: principal.subject },
                    operationId: "op-cancel-copied-unmarked",
                },
            );
        } finally {
            passHandlerMetaSpy.mockRestore();
            await mgmt.stop().catch(() => {});
            await worker.stop().catch(() => {});
        }
    });
});
