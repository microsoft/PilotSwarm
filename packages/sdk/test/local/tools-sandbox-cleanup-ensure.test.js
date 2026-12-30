/**
 * ToolsSandbox Cleanup ensure core (T14) and ensure repair / pause preservation (T15) tests.
 *
 * Covers:
 * - T14: caller check (direct + end-to-end through ManagedSession with unforged durableSessionId/lifetimeId,
 *   sanitized "<CODE>: " error prefix per T16 D1), cold start with scripts off (T06 D3), control-row creation,
 *   pool-scoped fleetNonUniform (T03 D4), status wiring (T16 D5), throwing clock sanitization (T16 D3),
 *   singleton concurrency across two Workers, deferral below floor, digest mismatch refusal (floor, asset, D4),
 *   and stale manager lifetime refusal.
 * - T15: lost dispatch re-drive (admitted + paused before begin), dead/cancelled controller fenced recovery
 *   (`ensure:<runId>:<lifetime>`) and replacement (`tools-sandbox-cleanup:<lifetime>:<generation>`),
 *   unreadable controller status (throws / empty / Unknown), paused run never moved, Round-3 fix (c)
 *   (pause accepted during controller probe preserved under recovery lock, then recoverable after admin resume
 *   in the same lifetime), and admin hold kept across controller death until next manager lifetime.
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tools-sandbox-cleanup-ensure.test.js
 */
import { installDefaultIdentity } from "../helpers/prepared-stores.js";
import { describe, it, expect, vi } from "vitest";
import pg from "pg";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import {
    PgSessionCatalog,
    WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY,
    raiseSystemWorkflowFloorInTx,
    readSystemWorkflowControl,
    writeSystemWorkflowHoldInTx,
} from "../../src/cms.ts";
import { systemAgentUUID } from "../../src/agent-loader.ts";
import { WorkflowStore } from "../../src/workflow/store.ts";
import { dispatchWorkflowRun, recoverWorkflowRun } from "../../src/workflow/service.ts";
import { jsonSha256 } from "../../src/workflow/json.ts";
import { workflowStartOperationId } from "../../src/workflow/session-definitions.ts";
import { ManagedSession } from "../../src/managed-session.ts";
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
    ToolsSandboxCleanupSanitizedError,
    createToolsSandboxCleanupEnsureTool,
    createToolsSandboxCleanupManagerTools,
    ensureToolsSandboxCleanup,
    readToolsSandboxCleanupStatus,
    sanitizeToolsSandboxCleanupError,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const getEnv = useSuiteEnv(import.meta.url);
const CMS_LOCK_SEED = 0x63_6d_73;
const TIMEOUT = 120_000;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function pgPoolConfig(connectionString) {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") ?? "").toLowerCase();
    const relaxSsl = sslMode === "require" || sslMode === "prefer";
    if (relaxSsl) parsed.searchParams.delete("sslmode");
    return {
        connectionString: parsed.toString(),
        max: 12,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function setupEnv(prefix = "tsbx_ens", opts = {}) {
    const connStr = getEnv().store;
    const pool = new pg.Pool(pgPoolConfig(connStr));
    const schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const s = qId(schema);
    await pool.query(`CREATE SCHEMA ${s}`);
    await runMigrations(pool, schema, CMS_MIGRATIONS(schema), CMS_LOCK_SEED);
    await installDefaultIdentity(pool, schema);
    const catalog = await PgSessionCatalog.create(connStr, schema);
    const store = new WorkflowStore(pool, schema);

    const dispatches = [];
    const controllerStatuses = new Map();
    let getStatusImpl = opts.getStatus ?? (async (instanceId) => {
        const entry = controllerStatuses.get(instanceId);
        if (entry instanceof Error) throw entry;
        if (typeof entry === "function") return entry(instanceId);
        if (entry !== undefined) return entry;
        return { status: "NotFound" };
    });
    let startOrchImpl = opts.startOrchestrationVersioned ?? (async (id, name, input, version) => {
        dispatches.push({ id, name, input, version });
        if (!controllerStatuses.has(id) || controllerStatuses.get(id)?.status === "NotFound") {
            controllerStatuses.set(id, { status: "Running" });
        }
    });

    const duroxideClient = {
        async startOrchestrationVersioned(id, name, input, version) {
            return startOrchImpl(id, name, input, version);
        },
        async getStatus(instanceId) {
            return getStatusImpl(instanceId);
        },
        async enqueueEvent() {},
    };

    const workflowHost = {
        catalog,
        store,
        duroxideClient,
        scripts: opts.scripts ?? false,
    };

    async function createManagerSession(sessionId = SANDBOX_MANAGER_SESSION_ID) {
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, $2, NULL, NULL, NULL, NULL)`,
            [sessionId, SANDBOX_MANAGER_AGENT_ID],
        );
        const { rows } = await pool.query(`SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`, [sessionId]);
        return rows[0].lifetime_id;
    }

    async function rotateManagerLifetime(sessionId = SANDBOX_MANAGER_SESSION_ID) {
        const nextLifetime = randomUUID();
        await pool.query(`UPDATE ${s}.sessions SET lifetime_id = $2 WHERE session_id = $1`, [sessionId, nextLifetime]);
        return nextLifetime;
    }

    return {
        pool,
        schema,
        s,
        catalog,
        store,
        duroxideClient,
        workflowHost,
        dispatches,
        controllerStatuses,
        setGetStatus(fn) {
            getStatusImpl = fn;
        },
        setStartOrchestration(fn) {
            startOrchImpl = fn;
        },
        createManagerSession,
        rotateManagerLifetime,
        async teardown() {
            try { await catalog.close(); } catch {}
            try { await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); } finally { await pool.end(); }
        },
    };
}

function assertNoLeaks(payload, secrets = []) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    expect(text).not.toMatch(UUID_RE);
    for (const secret of secrets) {
        if (secret) expect(text).not.toContain(secret);
    }
}

/** Minimal fake CopilotSession that triggers a registered tool handler directly when send() is invoked. */
function createFakeCopilotSessionForTool(toolName, rawInvocation = {}) {
    let handlers = [];
    let toolCapture = null;
    const listeners = new Set();
    return {
        getLastToolResult() {
            return toolCapture;
        },
        on(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        registerTools(tools) {
            handlers = Array.isArray(tools) ? tools : [];
        },
        async send() {
            const tool = handlers.find((t) => t.name === toolName);
            if (!tool) {
                toolCapture = { missing: true };
            } else {
                toolCapture = await tool.handler({}, { toolCallId: `tc-${randomUUID()}`, ...rawInvocation });
            }
            for (const fn of [...listeners]) {
                fn({ type: "assistant.message", data: { content: "done" } });
                fn({ type: "session.idle", data: {} });
            }
        },
        async abort() {},
        async disconnect() {},
    };
}

describe("T14: tools_sandbox_cleanup_ensure core", () => {
    it("names an ended manager, and the log names the code of every other error", async () => {
        const said = vi.spyOn(console, "warn").mockImplementation(() => {});
        const ensure = (error) => {
            const fail = async () => { throw error; };
            return ensureToolsSandboxCleanup({ catalog: { getSession: fail, readSystemWorkflowControl: fail, readToolsSandboxWorkerFleetStatus: fail },
                workflowHost: { store: { readLatestMarkedRun: fail } } }, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: "life-1" })
                .then(() => "worked", (refused) => refused.code);
        };
        try {
            expect(await ensure(Object.assign(new Error("session ada-1 is not live"), { code: "SESSION_NOT_LIVE" }))).toBe("SESSION_NOT_LIVE");
            expect(said).not.toHaveBeenCalled();
            expect(await ensure(Object.assign(new Error("deadlock of ada-1"), { code: "40P01" }))).toBe("OTHER");
            expect(await ensure(new TypeError("ada-1 is undefined"))).toBe("OTHER");
            expect(said.mock.calls.flat()).toEqual(["40P01", "TypeError"].map((cause) => `[ToolsSandboxCleanup] The Cleanup run could not be ensured: ${cause}`));
        } finally {
            said.mockRestore();
        }
    });

    it("enforces caller check directly and end-to-end through ManagedSession (unforgeable durableSessionId + lifetimeId, prefixed failure text)", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t14_caller");
        try {
            const lifetimeId = await env.createManagerSession();
            const spoofId = randomUUID();

            // Direct non-manager callers fail closed with SANDBOX_MANAGER_ONLY and "<CODE>: " prefix (T16 D1).
            for (const badCaller of [
                { durableSessionId: spoofId, lifetimeId },
                { durableSessionId: systemAgentUUID("pilotswarm"), lifetimeId },
                { durableSessionId: "", lifetimeId },
                null,
            ]) {
                let err = null;
                try {
                    await ensureToolsSandboxCleanup(
                        { catalog: env.catalog, workflowHost: env.workflowHost },
                        badCaller,
                    );
                } catch (e) {
                    err = e;
                }
                expect(err).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
                expect(err.code).toBe("SANDBOX_MANAGER_ONLY");
                expect(err.message.startsWith("SANDBOX_MANAGER_ONLY: ")).toBe(true);
                expect(sanitizeToolsSandboxCleanupError(err.message).code).toBe("SANDBOX_MANAGER_ONLY");
                assertNoLeaks(err.message, [spoofId, SANDBOX_MANAGER_SESSION_ID, lifetimeId]);
            }

            // Missing lifetimeId fails closed with STALE_MANAGER_LIFETIME.
            await expect(
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
                ),
            ).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });

            // Control row must not have been created by refused calls.
            expect(await readSystemWorkflowControl(env.pool, env.schema, TOOLS_SANDBOX_CLEANUP_REF)).toBeNull();

            // End-to-end through ManagedSession (T16 D7): non-manager cannot forge durableSessionId or lifetimeId.
            const managerTools = createToolsSandboxCleanupManagerTools({
                catalog: env.catalog,
                workflowHost: env.workflowHost,
            });
            expect(managerTools.map((t) => t.name).sort()).toEqual([
                TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
                TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
            ]);

            const fakeNonMgrCopilot = createFakeCopilotSessionForTool(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId,
            });
            const nonMgrSession = new ManagedSession(spoofId, fakeNonMgrCopilot, {
                tools: managerTools,
                sessionLifetimeId: lifetimeId,
            });
            await nonMgrSession.runTurn("try ensure");
            const forgedResult = fakeNonMgrCopilot.getLastToolResult();
            expect(forgedResult?.resultType).toBe("failure");
            expect(String(forgedResult?.error)).toMatch(/^SANDBOX_MANAGER_ONLY: /);
            expect(sanitizeToolsSandboxCleanupError(forgedResult.error).code).toBe("SANDBOX_MANAGER_ONLY");
            assertNoLeaks(forgedResult.error, [spoofId, SANDBOX_MANAGER_SESSION_ID, lifetimeId]);

            // Same end-to-end check for status tool.
            const fakeNonMgrStatusCopilot = createFakeCopilotSessionForTool(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
            });
            const nonMgrStatusSession = new ManagedSession(spoofId, fakeNonMgrStatusCopilot, {
                tools: managerTools,
            });
            await nonMgrStatusSession.runTurn("try status");
            const forgedStatusResult = fakeNonMgrStatusCopilot.getLastToolResult();
            expect(forgedStatusResult?.resultType).toBe("failure");
            expect(String(forgedStatusResult?.error)).toMatch(/^SANDBOX_MANAGER_ONLY: /);

            // Authentic Sandbox Manager session invokes ensure through ManagedSession: lifetimeId is wired automatically.
            const fakeMgrCopilot = createFakeCopilotSessionForTool(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME, {
                durableSessionId: spoofId,
                lifetimeId: "forged-lifetime",
            });
            const mgrSession = new ManagedSession(SANDBOX_MANAGER_SESSION_ID, fakeMgrCopilot, {
                tools: managerTools,
                sessionLifetimeId: lifetimeId,
            });
            await mgrSession.runTurn("ensure");
            const mgrResult = fakeMgrCopilot.getLastToolResult();
            expect(mgrResult?.action).toBe("started");
            expect(mgrResult?.run?.state).toBe("admitted");
            expect(mgrResult?.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            assertNoLeaks(mgrResult, [SANDBOX_MANAGER_SESSION_ID, lifetimeId]);

            // After updateConfig changes sessionLifetimeId to a stale value, ManagedSession passes the stale lifetimeId.
            mgrSession.updateConfig({ sessionLifetimeId: randomUUID() });
            await mgrSession.runTurn("ensure stale");
            const staleResult = fakeMgrCopilot.getLastToolResult();
            expect(staleResult?.resultType).toBe("failure");
            expect(String(staleResult?.error)).toMatch(/^STALE_MANAGER_LIFETIME: /);
        } finally {
            await env.teardown();
        }
    });

    it("starts on cold DB with scripts disabled via internal attach, creates control row, wires status probe (T16 D5), sanitizes throwing clock (T16 D3), and scopes fleetNonUniform by pool (T03 D4)", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t14_cold", { scripts: false });
        // The sandbox of the manager would run no scripts either: a trusted system Workflow starts none.
        env.workflowHost.sandboxScripts = async () => false;
        try {
            const lifetimeId = await env.createManagerSession();
            const now = new Date("2026-12-19T06:00:00.000Z");

            // Pool "queue-a" is non-uniform; pool "queue-b" is uniform.
            await env.catalog.workerHeartbeat({
                workerNodeId: "worker-a1",
                pool: "queue-a",
                phase: "ready",
                info: { capabilities: { [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["aks"] } },
            });
            await env.catalog.workerHeartbeat({
                workerNodeId: "worker-a2",
                pool: "queue-a",
                phase: "ready",
                info: { capabilities: {} },
            });
            await env.catalog.workerHeartbeat({
                workerNodeId: "worker-b1",
                pool: "queue-b",
                phase: "ready",
                info: { capabilities: { [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["aks"] } },
            });

            const toolsA = createToolsSandboxCleanupManagerTools({
                catalog: env.catalog,
                workflowHost: env.workflowHost,
                fleetPool: "queue-a",
                now: () => now,
            });
            const ensureA = toolsA.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
            const statusA = toolsA.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);

            // Cold start succeeds with scripts: false!
            const started = await ensureA.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(started.action).toBe("started");
            expect(started.reason).toBeUndefined();
            expect(started.run?.state).toBe("admitted");
            expect(started.run?.version).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(started.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(started.fleetNonUniform).toBe(true);
            expect(started.passCount).toBe(0);
            expect(started.providerlessPassCount).toBe(0);
            expect(env.dispatches).toHaveLength(1);
            assertNoLeaks(started, [SANDBOX_MANAGER_SESSION_ID, lifetimeId, "worker-a1", "worker-a2"]);

            // Control row was created by ensure admission (required since T12+T29 pass handler no longer creates it).
            const control = await readSystemWorkflowControl(env.pool, env.schema, TOOLS_SANDBOX_CLEANUP_REF);
            expect(control).not.toBeNull();
            expect(control?.minVersion).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(control?.minVersionSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);

            // Status tool registered via factory automatically received readLatestMarkedRun + controller probe (T16 D5).
            const statusRes = await statusA.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(statusRes.reason).toBe("active");
            expect(statusRes.run?.state).toBe("admitted");
            expect(statusRes.fleetNonUniform).toBe(true);

            // Same active run on uniform pool "queue-b" reports fleetNonUniform: false and action: "none", reason: "active".
            const ensureB = createToolsSandboxCleanupEnsureTool({
                catalog: env.catalog,
                workflowHost: env.workflowHost,
                fleetPool: "queue-b",
                now: () => now,
            });
            const activeB = await ensureB.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId });
            expect(activeB.action).toBe("none");
            expect(activeB.reason).toBe("active");
            expect(activeB.fleetNonUniform).toBe(false);
            expect(env.dispatches).toHaveLength(1);

            // Throwing clock is sanitized in both status (T16 D3) and ensure.
            const secretUuid = randomUUID();
            await expect(
                readToolsSandboxCleanupStatus(
                    { catalog: env.catalog, now: () => { throw new Error(`clock boom ${secretUuid}`); } },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
                ),
            ).rejects.toSatisfy((err) => err instanceof ToolsSandboxCleanupSanitizedError
                && err.code === "OTHER"
                && !err.message.includes(secretUuid));
            await expect(
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost, now: () => { throw new Error(`clock boom ${secretUuid}`); } },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                ),
            ).rejects.toSatisfy((err) => err instanceof ToolsSandboxCleanupSanitizedError
                && err.code === "OTHER"
                && !err.message.includes(secretUuid));
        } finally {
            await env.teardown();
        }
    });

    it("two Workers calling ensure concurrently admit exactly one run", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t14_race", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();

            const [r1, r2] = await Promise.all([
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                ),
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                ),
            ]);

            const actions = [r1.action, r2.action].sort();
            expect(actions).toEqual(["none", "started"]);
            const noneRes = r1.action === "none" ? r1 : r2;
            expect(noneRes.reason).toBe("active");

            const { rows } = await env.pool.query(
                `SELECT run_id, status FROM ${env.s}.workflow_runs WHERE system_ref = $1 AND mode = 'live'`,
                [TOOLS_SANDBOX_CLEANUP_REF],
            );
            expect(rows).toHaveLength(1);
            expect(rows[0].status).toBe("admitted");
            const controlAfterRace = await env.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlAfterRace?.runGeneration).toBe(1);
        } finally {
            await env.teardown();
        }
    });

    it("defers below the version floor (both pre-check and concurrent admission race) without creating a workflow session", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t14_defer", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();

            const client = await env.pool.connect();
            try {
                await client.query("BEGIN");
                await raiseSystemWorkflowFloorInTx(client, env.schema, {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: "2.0.0",
                    sha256: "a".repeat(64),
                });
                await client.query("COMMIT");
            } finally {
                client.release();
            }

            const deferred = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(deferred.action).toBe("none");
            expect(deferred.reason).toBe("deferred");
            expect(deferred.floor).toBe("2.0.0");
            expect(deferred.run).toBeUndefined();
            expect(env.dispatches).toHaveLength(0);

            const { rows: wfSessions } = await env.pool.query(
                `SELECT session_id FROM ${env.s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(wfSessions).toHaveLength(0);

            // Race path: floor is 1.0.0 at initial read, then raised to 2.0.0 before admission tx commits.
            await env.pool.query(`DELETE FROM ${env.s}.system_workflow_control WHERE ref = $1`, [TOOLS_SANDBOX_CLEANUP_REF]);
            let readCount = 0;
            const racingCatalog = new Proxy(env.catalog, {
                get(target, prop, receiver) {
                    if (prop === "readSystemWorkflowControl") {
                        return async (ref) => {
                            readCount += 1;
                            if (readCount === 1) {
                                // Raise floor in DB right after returning null so pre-check passes and tx catches SYSTEM_WORKFLOW_DEFERRED.
                                const c = await env.pool.connect();
                                try {
                                    await c.query("BEGIN");
                                    await raiseSystemWorkflowFloorInTx(c, env.schema, {
                                        ref: TOOLS_SANDBOX_CLEANUP_REF,
                                        version: "2.0.0",
                                        sha256: "a".repeat(64),
                                    });
                                    await c.query("COMMIT");
                                } finally {
                                    c.release();
                                }
                                return null;
                            }
                            return target.readSystemWorkflowControl(ref);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === "function" ? val.bind(target) : val;
                },
            });
            const racedDefer = await ensureToolsSandboxCleanup(
                { catalog: racingCatalog, workflowHost: { ...env.workflowHost, catalog: racingCatalog } },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(racedDefer.action).toBe("none");
            expect(racedDefer.reason).toBe("deferred");
            expect(racedDefer.floor).toBe("2.0.0");
            const { rows: wfSessionsAfterRace } = await env.pool.query(
                `SELECT session_id FROM ${env.s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(wfSessionsAfterRace).toHaveLength(0);
        } finally {
            await env.teardown();
        }
    });

    it("refuses on floor digest mismatch, tampered asset digest, and descriptor/D4 mismatch", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t14_digest", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();

            // 1. Floor at 1.0.0 with a different sha256 -> DIGEST_MISMATCH.
            const client = await env.pool.connect();
            try {
                await client.query("BEGIN");
                await raiseSystemWorkflowFloorInTx(client, env.schema, {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                    sha256: "b".repeat(64),
                });
                await client.query("COMMIT");
            } finally {
                client.release();
            }

            let err = null;
            try {
                await ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                );
            } catch (e) {
                err = e;
            }
            expect(err).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
            expect(err.code).toBe("DIGEST_MISMATCH");
            expect(err.message.startsWith("DIGEST_MISMATCH: ")).toBe(true);
            assertNoLeaks(err.message);

            // 2. Tampered asset on disk -> DIGEST_MISMATCH before any admission.
            const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-tamper-"));
            try {
                const wfDir = path.join(tmpRoot, "plugins", "mgmt", "workflows", "tools-sandbox-cleanup");
                fs.mkdirSync(wfDir, { recursive: true });
                const realLoaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
                fs.writeFileSync(path.join(wfDir, "workflow.yaml"), `${realLoaded.yaml}\n# tampered\n`, "utf8");
                fs.writeFileSync(path.join(wfDir, "card.md"), realLoaded.cardSource, "utf8");

                // Reset control row to clean 1.0.0 sha so only the tampered asset triggers DIGEST_MISMATCH.
                await env.pool.query(`DELETE FROM ${env.s}.system_workflow_control WHERE ref = $1`, [TOOLS_SANDBOX_CLEANUP_REF]);

                await expect(
                    ensureToolsSandboxCleanup(
                        {
                            catalog: env.catalog,
                            workflowHost: env.workflowHost,
                            loaderOptions: { sdkRoot: tmpRoot },
                        },
                        { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                    ),
                ).rejects.toMatchObject({ code: "DIGEST_MISMATCH" });
            } finally {
                fs.rmSync(tmpRoot, { recursive: true, force: true });
            }

            // 3. D4: descriptor mismatch with this process's shipped TOOLS_SANDBOX_CLEANUP_DESCRIPTOR -> DIGEST_MISMATCH.
            await expect(
                ensureToolsSandboxCleanup(
                    {
                        catalog: env.catalog,
                        workflowHost: env.workflowHost,
                        descriptor: {
                            ...TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
                            version: "9.9.9",
                        },
                    },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                ),
            ).rejects.toMatchObject({ code: "DIGEST_MISMATCH" });
        } finally {
            await env.teardown();
        }
    });
});

describe("T15: tools_sandbox_cleanup_ensure repair and pause preservation", () => {
    it("re-drives a lost dispatch after admission (same controller id, both admitted and paused-before-begin)", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t15_redrive", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();

            // Simulate a crash between commit and dispatch on the first ensure.
            let failFirstDispatch = true;
            env.setStartOrchestration(async (id, name, input, version) => {
                if (failFirstDispatch) {
                    failFirstDispatch = false;
                    throw new Error(`network lost dispatching ${id}`);
                }
                env.dispatches.push({ id, name, input, version });
                env.controllerStatuses.set(id, { status: "Running" });
            });

            await expect(
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                ),
            ).rejects.toBeInstanceOf(ToolsSandboxCleanupSanitizedError);

            // Run was committed in DB with status='admitted', controller status is NotFound.
            const admitted = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(admitted).not.toBeNull();
            expect(admitted.status).toBe("admitted");

            // Second ensure probes NotFound -> re-drives the exact same controller instance id.
            const redriven = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(redriven.action).toBe("redriven");
            expect(redriven.reason).toBeUndefined();
            expect(redriven.run?.state).toBe("admitted");
            expect(env.dispatches).toHaveLength(1);
            expect(env.dispatches[0].id).toBe(admitted.controllerInstanceId);

            // Admin pauses BEFORE begin (paused_from='admitted') and controller is NotFound -> re-drives and STAYS paused!
            await env.store.setRunPaused({
                workflowSessionId: admitted.workflowSessionId,
                runId: admitted.runId,
                pause: true,
                operationId: "op-admin-pause-before-begin",
                requestSha256: "sha-pause-1",
                actor: { kind: "user", provider: "entra", subject: "admin-1", admin: true },
                reason: "maintenance",
            });
            env.controllerStatuses.set(admitted.controllerInstanceId, { status: "NotFound" });

            const redrivenPaused = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(redrivenPaused.action).toBe("redriven");
            expect(redrivenPaused.reason).toBe("paused");
            expect(redrivenPaused.run?.state).toBe("paused");
            expect(env.dispatches).toHaveLength(2);
            expect(env.dispatches[1].id).toBe(admitted.controllerInstanceId);

            const stillPaused = await env.store.readRun(admitted.runId);
            expect(stillPaused?.status).toBe("paused");
            expect(stillPaused?.pausedFrom).toBe("admitted");
        } finally {
            await env.teardown();
        }
    });

    it("recovers a cancelled/terminated controller under fence (ensure:<runId>:<lifetime>) and starts a replacement run", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t15_recover", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();

            const first = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(first.action).toBe("started");

            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1).not.toBeNull();
            // Transition run1 to running, then kill its controller.
            await env.pool.query(`UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [run1.runId]);
            const secretWorkerId = `worker-secret-${randomUUID()}`;
            env.controllerStatuses.set(run1.controllerInstanceId, {
                status: "Terminated",
                error: `terminated on ${secretWorkerId} actor alice@contoso.com`,
            });

            const recovered = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(recovered.action).toBe("recovered");
            expect(recovered.reason).toBeUndefined();
            expect(recovered.run?.state).toBe("admitted");
            assertNoLeaks(recovered, [run1.runId, secretWorkerId, "alice@contoso.com", lifetimeId]);

            const run1After = await env.store.readRun(run1.runId);
            expect(run1After?.status).toBe("failed");
            // Stored controller error must not leak raw worker/actor details.
            expect(JSON.stringify(run1After?.terminalError)).not.toContain(secretWorkerId);
            expect(JSON.stringify(run1After?.terminalError)).not.toContain("alice@contoso.com");

            // Recover operation receipt recorded under ensure:<runId>:<lifetime>.
            const { rows: opRows } = await env.pool.query(
                `SELECT operation_id, kind FROM ${env.s}.workflow_operations WHERE workflow_session_id = $1 AND operation_id = $2`,
                [run1.workflowSessionId, `ensure:${run1.runId}:${lifetimeId}`],
            );
            expect(opRows).toHaveLength(1);
            expect(opRows[0].kind).toBe("recover");

            // Replacement run exists and uses start key tools-sandbox-cleanup:<lifetime>:<generation>.
            const run2 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2).not.toBeNull();
            expect(run2.runId).not.toBe(run1.runId);
            expect(run2.status).toBe("admitted");
            const expectedStartKey = `tools-sandbox-cleanup:${lifetimeId}:2`;
            expect(run2.startOperationId).toBe(`start:${workflowStartOperationId(expectedStartKey, expectedStartKey)}`);
            const controlAfterRecover = await env.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlAfterRecover?.runGeneration).toBe(2);
        } finally {
            await env.teardown();
        }
    });

    it("returns unreadable when controller status throws or is blank/Unknown and never treats it as missing", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t15_unreadable", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();
            await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            const dispatchCountBefore = env.dispatches.length;

            // 1. Throwing status read.
            const secretErrToken = `duroxide-err-${randomUUID()}`;
            env.controllerStatuses.set(
                run1.controllerInstanceId,
                new Error(`timeout for ${run1.controllerInstanceId} ${secretErrToken} alice@contoso.com`),
            );
            const resThrow = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(resThrow.action).toBe("none");
            expect(resThrow.reason).toBe("unreadable");
            expect(resThrow.run?.state).toBe("admitted");
            assertNoLeaks(resThrow, [secretErrToken, "alice@contoso.com", run1.runId]);
            expect(env.dispatches).toHaveLength(dispatchCountBefore);

            // 2. Unknown / blank status read.
            env.controllerStatuses.set(run1.controllerInstanceId, { status: "Unknown" });
            const resUnknown = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(resUnknown.action).toBe("none");
            expect(resUnknown.reason).toBe("unreadable");
            expect(env.dispatches).toHaveLength(dispatchCountBefore);

            const stillRun1 = await env.store.readRun(run1.runId);
            expect(stillRun1?.status).toBe("admitted");
        } finally {
            await env.teardown();
        }
    });

    it("never moves a paused run on dead controller and preserves a pause accepted during the controller probe (Round-3 fix (c))", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t15_fixc", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();
            await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            await env.pool.query(`UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [run1.runId]);

            // Round-3 fix (c): run1 is running when ensure reads step 2; WHILE the controller probe runs,
            // a portal admin pauses run1! The probe returns Terminated, recover acquires the lock, rechecks
            // pause under the lock, and MUST preserve the pause (and NOT poison the recover operation id).
            let pauseInjected = false;
            env.setGetStatus(async (instanceId) => {
                if (instanceId === run1.controllerInstanceId && !pauseInjected) {
                    pauseInjected = true;
                    await env.store.setRunPaused({
                        workflowSessionId: run1.workflowSessionId,
                        runId: run1.runId,
                        pause: true,
                        operationId: "op-admin-pause-during-probe",
                        requestSha256: "sha-pause-probe",
                        actor: { kind: "user", provider: "entra", subject: "admin-1", admin: true },
                        reason: "investigating",
                    });
                }
                return { status: "Terminated" };
            });

            const afterRace = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(pauseInjected).toBe(true);
            expect(afterRace.action).toBe("none");
            expect(afterRace.reason).toBe("paused");
            expect(afterRace.run?.state).toBe("paused");

            const run1Paused = await env.store.readRun(run1.runId);
            expect(run1Paused?.status).toBe("paused");
            expect(run1Paused?.pausedFrom).toBe("running");

            // Subsequent ensure while still paused with dead controller still does nothing.
            const stillPausedRes = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(stillPausedRes.action).toBe("none");
            expect(stillPausedRes.reason).toBe("paused");
            expect((await env.store.readRun(run1.runId))?.status).toBe("paused");

            // Admin resumes run1 in the SAME lifetime; controller is still Terminated.
            // Next ensure MUST now recover run1 under the same ensure:<runId>:<lifetime> id and start a replacement!
            await env.store.setRunPaused({
                workflowSessionId: run1.workflowSessionId,
                runId: run1.runId,
                pause: false,
                operationId: "op-admin-resume-after-probe",
                requestSha256: "sha-resume-probe",
                actor: { kind: "user", provider: "entra", subject: "admin-1", admin: true },
                reason: "done investigating",
            });

            const afterResume = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(afterResume.action).toBe("recovered");
            expect(afterResume.reason).toBeUndefined();
            expect(afterResume.run?.state).toBe("admitted");
            expect((await env.store.readRun(run1.runId))?.status).toBe("failed");

            const run2 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2?.runId).not.toBe(run1.runId);
            expect(run2?.status).toBe("admitted");
        } finally {
            await env.teardown();
        }
    });

    it("exercises finishRun under-lock skipIfPaused when admin pauses during recover's own second getStatus (D1)", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t15_d1_lock", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();
            await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            await env.pool.query(`UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [run1.runId]);

            // Probe #1 (ensure's probe) sees Terminated while run1 is still running.
            // recoverWorkflowRun reads run1 (status === 'running'), then calls its OWN second getStatus.
            // Inject admin pause during call #2 so recoverWorkflowRun reaches store.finishRun({ skipIfPaused: true }).
            let statusCalls = 0;
            let pauseInjectedOnSecondProbe = false;
            env.setGetStatus(async (instanceId) => {
                if (instanceId === run1.controllerInstanceId) {
                    statusCalls += 1;
                    if (statusCalls === 2) {
                        pauseInjectedOnSecondProbe = true;
                        await env.store.setRunPaused({
                            workflowSessionId: run1.workflowSessionId,
                            runId: run1.runId,
                            pause: true,
                            operationId: "op-admin-pause-during-recover-probe",
                            requestSha256: "sha-pause-recover-probe",
                            actor: { kind: "user", provider: "entra", subject: "admin-1", admin: true },
                            reason: "pause during recover second probe",
                        });
                    }
                    return { status: "Terminated" };
                }
                return { status: "Running" };
            });

            const afterSecondProbeRace = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(pauseInjectedOnSecondProbe).toBe(true);
            expect(afterSecondProbeRace.action).toBe("none");
            expect(afterSecondProbeRace.reason).toBe("paused");
            expect(afterSecondProbeRace.run?.state).toBe("paused");
            expect(statusCalls).toBe(2);

            const run1StillPaused = await env.store.readRun(run1.runId);
            expect(run1StillPaused?.status).toBe("paused");
            expect(run1StillPaused?.pausedFrom).toBe("running");

            // No permanent recover receipt recorded, so after admin resumes in the same lifetime, ensure repairs run1.
            const { rows: opRows } = await env.pool.query(
                `SELECT operation_id FROM ${env.s}.workflow_operations WHERE workflow_session_id = $1 AND operation_id = $2`,
                [run1.workflowSessionId, `ensure:${run1.runId}:${lifetimeId}`],
            );
            expect(opRows).toHaveLength(0);

            await env.store.setRunPaused({
                workflowSessionId: run1.workflowSessionId,
                runId: run1.runId,
                pause: false,
                operationId: "op-admin-resume-after-d1",
                requestSha256: "sha-resume-d1",
                actor: { kind: "user", provider: "entra", subject: "admin-1", admin: true },
                reason: "resume",
            });

            const recoveredAfterResume = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(recoveredAfterResume.action).toBe("recovered");
            expect(recoveredAfterResume.run?.state).toBe("admitted");
            expect((await env.store.readRun(run1.runId))?.status).toBe("failed");
        } finally {
            await env.teardown();
        }
    });

    it("does not store a permanent recover receipt when recover's second probe returns a non-ended/unreadable status (D2)", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t15_d2_receipt", { scripts: false });
        try {
            const lifetimeId = await env.createManagerSession();
            await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            await env.pool.query(`UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [run1.runId]);

            // Call #1 (ensure probe) -> Terminated; Call #2 (recover probe) -> Unknown;
            // Call #3 (next ensure probe) -> Terminated; Call #4 (next recover probe) -> "";
            // Call #5 & #6 -> Terminated -> MUST recover and replace run1 in the SAME lifetime!
            let calls = 0;
            env.setGetStatus(async (instanceId) => {
                if (instanceId === run1.controllerInstanceId) {
                    calls += 1;
                    if (calls === 1) return { status: "Terminated" };
                    if (calls === 2) return { status: "Unknown" };
                    if (calls === 3) return { status: "Terminated" };
                    if (calls === 4) return { status: "" };
                    return { status: "Terminated" };
                }
                return { status: "Running" };
            });

            const firstAttempt = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(firstAttempt.action).toBe("none");
            expect(firstAttempt.reason).toBe("unreadable");

            const secondAttempt = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(secondAttempt.action).toBe("none");
            expect(secondAttempt.reason).toBe("unreadable");

            // No permanent receipt stored for either non-ended second probe.
            const { rows: opRowsBefore } = await env.pool.query(
                `SELECT operation_id FROM ${env.s}.workflow_operations WHERE workflow_session_id = $1 AND operation_id = $2`,
                [run1.workflowSessionId, `ensure:${run1.runId}:${lifetimeId}`],
            );
            expect(opRowsBefore).toHaveLength(0);

            // Third ensure in the SAME lifetime recovers run1 cleanly instead of replaying a poisoned "none/running" receipt.
            const thirdAttempt = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(thirdAttempt.action).toBe("recovered");
            expect(thirdAttempt.reason).toBeUndefined();
            expect(thirdAttempt.run?.state).toBe("admitted");
            expect((await env.store.readRun(run1.runId))?.status).toBe("failed");

            const run2 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2?.runId).not.toBe(run1.runId);
            expect(run2?.status).toBe("admitted");
        } finally {
            await env.teardown();
        }
    });

    it("keeps an admin hold after controller death and clears it only on the next manager lifetime", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_t15_hold", { scripts: false });
        try {
            const lifetime1 = await env.createManagerSession();
            await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            await env.pool.query(`UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [run1.runId]);

            // Record an admin stop hold for lifetime1 AND kill the controller while run1 is still active (stopping + dead controller).
            const holdAt = new Date("2026-12-19T06:10:00.000Z");
            const client = await env.pool.connect();
            try {
                await client.query("BEGIN");
                await writeSystemWorkflowHoldInTx(client, env.schema, {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    kind: "stop",
                    runId: run1.runId,
                    lifetimeId: lifetime1,
                    at: holdAt,
                });
                await client.query("COMMIT");
            } finally {
                client.release();
            }
            env.controllerStatuses.set(run1.controllerInstanceId, { status: "Terminated" });

            // First ensure recovers the dead run, then sees the durable hold for lifetime1 -> no new run admitted!
            const heldAfterRecover = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(heldAfterRecover.action).toBe("recovered");
            expect(heldAfterRecover.reason).toBe("held");
            expect(heldAfterRecover.hold).toEqual({ kind: "stop", at: holdAt.toISOString() });
            expect(heldAfterRecover.run?.state).toBe("ended");
            assertNoLeaks(heldAfterRecover, [run1.runId, lifetime1]);

            // Second ensure in lifetime1 reports action: "none", reason: "held" and starts nothing.
            const heldAgain = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(heldAgain.action).toBe("none");
            expect(heldAgain.reason).toBe("held");
            expect(heldAgain.hold).toEqual({ kind: "stop", at: holdAt.toISOString() });

            // Only 1 run exists so far.
            const { rows: runsBeforeRestart } = await env.pool.query(
                `SELECT run_id FROM ${env.s}.workflow_runs WHERE system_ref = $1`,
                [TOOLS_SANDBOX_CLEANUP_REF],
            );
            expect(runsBeforeRestart).toHaveLength(1);

            // Restart Sandbox Manager -> new lifetime2!
            const lifetime2 = await env.rotateManagerLifetime();

            // Old lifetime1 invocation is refused with STALE_MANAGER_LIFETIME.
            await expect(
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
                ),
            ).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });

            // New lifetime2 clears the stale hold and admits a fresh run!
            const restarted = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime2 },
            );
            expect(restarted.action).toBe("started");
            expect(restarted.reason).toBeUndefined();
            expect(restarted.hold).toBeUndefined();
            expect(restarted.run?.state).toBe("admitted");

            const controlAfter = await readSystemWorkflowControl(env.pool, env.schema, TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlAfter?.hold).toBeNull();
        } finally {
            await env.teardown();
        }
    });
});

describe("F2 + D4: lifetime fences across re-drive, recover, attach, and active-first readLatestMarkedRun", () => {
    function makeStaleSessionCatalog(catalog, staleLifetimeId) {
        const proxy = Object.create(catalog);
        proxy.getSession = async (sessionId) => {
            const row = await catalog.getSession(sessionId);
            if (!row || sessionId !== SANDBOX_MANAGER_SESSION_ID) return row;
            return { ...row, lifetimeId: staleLifetimeId };
        };
        return proxy;
    }

    async function waitForBlockedWaiter(pool, blockerPid, timeoutMs = 15_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const { rows } = await pool.query(
                `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
                [blockerPid],
            );
            if (rows.length > 0) return;
            await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for a transaction blocked on pid ${blockerPid}`);
    }

    it("mixed snapshots across manager archive and replacement admission: old-lifetime ensure cannot re-drive or recover the replacement run", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_f2_mixed");
        try {
            const lifetime1 = await env.createManagerSession();
            const first = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(first.action).toBe("started");
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1).not.toBeNull();

            // Simulate manager archive (run1 cancelled, manager lifetime rotated to lifetime2) + replacement admission (run2).
            await env.pool.query(
                `UPDATE ${env.s}.workflow_runs SET status = 'cancelled', finished_at = now() WHERE run_id = $1`,
                [run1.runId],
            );
            const lifetime2 = await env.rotateManagerLifetime();
            const second = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime2 },
            );
            expect(second.action).toBe("started");
            const run2 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2).not.toBeNull();
            expect(run2.runId).not.toBe(run1.runId);
            expect(run2.systemManagerLifetimeId).toBe(lifetime2);

            // --- Case A: mixed snapshot on re-drive (old manager snapshot lifetime1 + new admitted run2 with NotFound controller) ---
            env.dispatches.length = 0;
            env.controllerStatuses.set(run2.controllerInstanceId, { status: "NotFound" });
            const staleCatalog = makeStaleSessionCatalog(env.catalog, lifetime1);

            let redriveErr = null;
            try {
                await ensureToolsSandboxCleanup(
                    { catalog: staleCatalog, workflowHost: { ...env.workflowHost, catalog: staleCatalog } },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
                );
            } catch (err) {
                redriveErr = err;
            }
            expect(redriveErr).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
            expect(redriveErr.code).toBe("STALE_MANAGER_LIFETIME");
            expect(redriveErr.message).toMatch(/^STALE_MANAGER_LIFETIME: /);
            expect(UUID_RE.test(redriveErr.message)).toBe(false);
            expect(env.dispatches).toHaveLength(0);

            // Direct dispatchWorkflowRun with stale lifetime1 on run2 must also refuse with STALE_MANAGER_LIFETIME.
            await expect(
                dispatchWorkflowRun(
                    env.workflowHost,
                    {
                        workflowSessionId: run2.workflowSessionId,
                        operation: "start",
                        state: "published",
                        revision: run2.revision,
                        yamlSha256: run2.yamlSha256,
                        valid: true,
                        irSha256: run2.irSha256,
                        diagnostics: [],
                        publishedRevision: run2.revision,
                        run: {
                            runId: run2.runId,
                            mode: run2.mode,
                            controllerInstanceId: run2.controllerInstanceId,
                            revision: run2.revision,
                            irSha256: run2.irSha256,
                        },
                    },
                    {
                        policyActor: {
                            kind: "manager_ensure",
                            marker: TOOLS_SANDBOX_CLEANUP_REF,
                            sessionId: SANDBOX_MANAGER_SESSION_ID,
                        },
                        managerLifetimeId: lifetime1,
                        requireNotBegun: true,
                    },
                ),
            ).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });
            expect(env.dispatches).toHaveLength(0);

            // --- Case B: mixed snapshot on recover (old manager snapshot lifetime1 + new running run2 with Terminated controller) ---
            await env.pool.query(
                `UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`,
                [run2.runId],
            );
            env.controllerStatuses.set(run2.controllerInstanceId, { status: "Terminated" });

            let recoverErr = null;
            try {
                await ensureToolsSandboxCleanup(
                    { catalog: staleCatalog, workflowHost: { ...env.workflowHost, catalog: staleCatalog } },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
                );
            } catch (err) {
                recoverErr = err;
            }
            expect(recoverErr).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
            expect(recoverErr.code).toBe("STALE_MANAGER_LIFETIME");
            expect(UUID_RE.test(recoverErr.message)).toBe(false);

            // run2 must still be running, with no recover receipt or failure event written.
            const run2After = await env.store.readRun(run2.runId);
            expect(run2After?.status).toBe("running");

            // Direct recoverWorkflowRun with stale lifetime1 on run2 must refuse with STALE_MANAGER_LIFETIME.
            await expect(
                recoverWorkflowRun(env.workflowHost, run2.runId, {
                    requestedBy: SANDBOX_MANAGER_SESSION_ID,
                    operationId: `ensure:${run2.runId}:${lifetime1}`,
                    policyActor: {
                        kind: "manager_ensure",
                        marker: TOOLS_SANDBOX_CLEANUP_REF,
                        sessionId: SANDBOX_MANAGER_SESSION_ID,
                    },
                    preservePaused: true,
                    managerLifetimeId: lifetime1,
                }),
            ).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });
            const run2AfterDirect = await env.store.readRun(run2.runId);
            expect(run2AfterDirect?.status).toBe("running");
        } finally {
            await env.teardown();
        }
    });

    it("stale ensure cannot attach a definition for a replacement lifetime (mixed snapshot and under Lock #1 -> Lock #2)", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_f2_attach");
        const blocker = await env.pool.connect();
        try {
            const lifetime1 = await env.createManagerSession();
            // Seed control row without attaching any definition yet.
            await env.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const lifetime2 = await env.rotateManagerLifetime();

            // Mixed snapshot: old ensure saw manager row at lifetime1 before archive, DB is already lifetime2.
            const staleCatalog = makeStaleSessionCatalog(env.catalog, lifetime1);
            await expect(
                ensureToolsSandboxCleanup(
                    { catalog: staleCatalog, workflowHost: { ...env.workflowHost, catalog: staleCatalog } },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
                ),
            ).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });

            // Zero rows written to session_workflow_definitions or session_workflow_revisions.
            const { rows: defsAfterMixed } = await env.pool.query(
                `SELECT definition_id FROM ${env.s}.session_workflow_definitions WHERE owner_session_id = $1`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(defsAfterMixed).toHaveLength(0);

            // Lock-order contention test: hold Lock #1 (system_workflow_control FOR UPDATE), call attachPackage
            // with current lifetime2, then rotate to lifetime3 before committing Lock #1.
            const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
            await blocker.query("BEGIN");
            const { rows: [{ pid: blockerPid }] } = await blocker.query("SELECT pg_backend_pid() AS pid");
            await blocker.query(
                `SELECT ref FROM ${env.s}.system_workflow_control WHERE ref = $1 FOR UPDATE`,
                [TOOLS_SANDBOX_CLEANUP_REF],
            );

            const attachPromise = env.store.sessionDefinitions.attachPackage({
                ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
                name: TOOLS_SANDBOX_CLEANUP_REF,
                yaml: loaded.yaml,
                compiled: loaded.compiled,
                package: {
                    packageId: "sdk-mgmt",
                    packageName: "pilotswarm",
                    semver: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                    sha256: loaded.yamlSha256,
                    cardDigest: loaded.cardDigest,
                },
                card: loaded.card,
                actor: { kind: "system", name: SANDBOX_MANAGER_AGENT_ID },
                operationId: `tools-sandbox-cleanup:attach:${lifetime2}:lock-race`,
                requestSha256: jsonSha256({ kind: "f2-attach-race", lifetime2 }),
                seenBySession: false,
                internalSystemAttach: {
                    marker: TOOLS_SANDBOX_CLEANUP_REF,
                    managerSessionId: SANDBOX_MANAGER_SESSION_ID,
                    managerLifetimeId: lifetime2,
                },
            });

            // It can refuse before the check below looks at it.
            attachPromise.catch(() => {});

            // attachPackage must block on Lock #1 (system_workflow_control FOR UPDATE) before locking sessions.
            await waitForBlockedWaiter(env.pool, blockerPid);

            const lifetime3 = randomUUID();
            await blocker.query(
                `UPDATE ${env.s}.sessions SET lifetime_id = $2 WHERE session_id = $1`,
                [SANDBOX_MANAGER_SESSION_ID, lifetime3],
            );
            await blocker.query("COMMIT");

            await expect(attachPromise).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });

            const { rows: defsAfterRace } = await env.pool.query(
                `SELECT definition_id FROM ${env.s}.session_workflow_definitions WHERE owner_session_id = $1`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(defsAfterRace).toHaveLength(0);
        } catch (err) {
            try { await blocker.query("ROLLBACK"); } catch {}
            throw err;
        } finally {
            blocker.release();
            await env.teardown();
        }
    });

    it("races after initial read: re-drive refuses stale lifetime and skips already-begun run; recover refuses stale lifetime under lock", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_f2_races");
        try {
            const lifetime1 = await env.createManagerSession();
            await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1?.status).toBe("admitted");

            // 1. Same-lifetime re-drive when run transitions admitted -> running during probe: must NOT re-drive.
            env.dispatches.length = 0;
            env.setGetStatus(async () => {
                await env.pool.query(
                    `UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`,
                    [run1.runId],
                );
                return { status: "NotFound" };
            });
            const skippedRedrive = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(skippedRedrive.action).toBe("none");
            expect(skippedRedrive.reason).toBe("active");
            expect(env.dispatches).toHaveLength(0);

            // 2. Recover race: run1 is running (lifetime1); hold Lock #1 (system_workflow_control FOR UPDATE)
            //    after recover's second probe, rotate manager to lifetime2 under Lock #1, then commit ->
            //    finishRun must block on Lock #1, then refuse with STALE_MANAGER_LIFETIME under Lock #1->#2->#3.
            const blocker = await env.pool.connect();
            let rotatedLifetime = null;
            try {
                let probeCalls = 0;
                let blockerPid = null;
                env.setGetStatus(async () => {
                    probeCalls += 1;
                    if (probeCalls === 2) {
                        await blocker.query("BEGIN");
                        const { rows: [{ pid }] } = await blocker.query("SELECT pg_backend_pid() AS pid");
                        blockerPid = pid;
                        await blocker.query(
                            `SELECT ref FROM ${env.s}.system_workflow_control WHERE ref = $1 FOR UPDATE`,
                            [TOOLS_SANDBOX_CLEANUP_REF],
                        );
                    }
                    return { status: "Terminated" };
                });
                // Its handler is there from the start: the refusal can arrive before the answer to COMMIT.
                const refused = expect(ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
                )).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });
                // Wait until probeCalls === 2 has acquired Lock #1 and finishRun is queued behind blockerPid.
                const deadline = Date.now() + 15_000;
                while (blockerPid === null && Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 20));
                }
                expect(blockerPid).not.toBeNull();
                await waitForBlockedWaiter(env.pool, blockerPid);

                rotatedLifetime = randomUUID();
                await blocker.query(
                    `UPDATE ${env.s}.sessions SET lifetime_id = $2 WHERE session_id = $1`,
                    [SANDBOX_MANAGER_SESSION_ID, rotatedLifetime],
                );
                await blocker.query("COMMIT");

                await refused;
            } catch (err) {
                try { await blocker.query("ROLLBACK"); } catch {}
                throw err;
            } finally {
                blocker.release();
            }
            expect(rotatedLifetime).toBeTruthy();

            // run1 was NOT ended by the stale recover call, and no recover receipt was stored.
            const run1AfterRecoverRace = await env.store.readRun(run1.runId);
            expect(run1AfterRecoverRace?.status).toBe("running");
            const { rows: receipts } = await env.pool.query(
                `SELECT operation_id FROM ${env.s}.workflow_operations WHERE workflow_session_id = $1 AND kind = 'recover'`,
                [run1.workflowSessionId],
            );
            expect(receipts).toHaveLength(0);

            // 3. Re-drive race: revert run1 to admitted under rotatedLifetime, then rotate during NotFound probe -> STALE_MANAGER_LIFETIME.
            await env.pool.query(
                `UPDATE ${env.s}.workflow_runs SET status = 'cancelled', finished_at = now() WHERE run_id = $1`,
                [run1.runId],
            );
            env.setGetStatus(async () => ({ status: "Running" }));
            const started2 = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: rotatedLifetime },
            );
            expect(started2.action).toBe("started");
            const run2 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2?.status).toBe("admitted");

            env.dispatches.length = 0;
            env.setGetStatus(async () => {
                await env.rotateManagerLifetime();
                return { status: "NotFound" };
            });
            await expect(
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: rotatedLifetime },
                ),
            ).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });
            expect(env.dispatches).toHaveLength(0);
        } finally {
            await env.teardown();
        }
    });

    it("D4: readLatestMarkedRun prefers an active run even with an inverted created_at, and uses latest terminal run only when none is active", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_d4_order");
        try {
            const lifetime1 = await env.createManagerSession();

            // Admit run1 and end it as failed.
            const first = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(first.action).toBe("started");
            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1).not.toBeNull();
            await env.pool.query(
                `UPDATE ${env.s}.workflow_runs SET status = 'failed', finished_at = now() WHERE run_id = $1`,
                [run1.runId],
            );

            // Admit run2 (active).
            const second = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(second.action).toBe("started");
            const run2 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2).not.toBeNull();
            expect(run2.runId).not.toBe(run1.runId);

            // Invert created_at: terminal run1 has a NEWER created_at than active run2!
            await env.pool.query(
                `UPDATE ${env.s}.workflow_runs SET created_at = '2026-12-31T00:00:00.000Z' WHERE run_id = $1`,
                [run1.runId],
            );
            await env.pool.query(
                `UPDATE ${env.s}.workflow_runs SET created_at = '2026-01-01T00:00:00.000Z' WHERE run_id = $1`,
                [run2.runId],
            );

            // For every active status (admitted, running, paused), readLatestMarkedRun MUST return active run2.
            for (const [activeStatus, pausedFrom] of [["admitted", null], ["running", null], ["paused", "running"]]) {
                await env.pool.query(
                    `UPDATE ${env.s}.workflow_runs SET status = $2, paused_from = $3 WHERE run_id = $1`,
                    [run2.runId, activeStatus, pausedFrom],
                );
                const latest = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
                expect(latest?.runId, `active status=${activeStatus}`).toBe(run2.runId);
                expect(latest?.status, `active status=${activeStatus}`).toBe(activeStatus);
            }

            // Ensure sees active run2 (paused) and does NOT try to admit a replacement run.
            env.dispatches.length = 0;
            const resActive = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(resActive.action).toBe("none");
            expect(resActive.reason).toBe("paused");
            expect(env.dispatches).toHaveLength(0);

            // Once run2 becomes terminal (still keeping its older created_at), readLatestMarkedRun falls back
            // to the latest terminal run (run1, created_at 2026-12-31), which MUST NOT drive the next start key.
            await env.pool.query(
                `UPDATE ${env.s}.workflow_runs SET status = 'failed', paused_from = NULL, finished_at = now() WHERE run_id = $1`,
                [run2.runId],
            );
            const latestTerminal = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(latestTerminal?.runId).toBe(run1.runId);

            // Next ensure in the SAME lifetime admits a fresh run3 using monotonic run_generation (3),
            // never colliding with run2's key or replaying ended run2.
            env.dispatches.length = 0;
            const third = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 },
            );
            expect(third.action).toBe("started");
            expect(env.dispatches).toHaveLength(1);
            const run3 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run3?.status).toBe("admitted");
            expect(run3?.runId).not.toBe(run1.runId);
            expect(run3?.runId).not.toBe(run2.runId);
            const expectedStartKey = `tools-sandbox-cleanup:${lifetime1}:3`;
            expect(run3?.startOperationId).toBe(
                `start:${workflowStartOperationId(expectedStartKey, expectedStartKey)}`,
            );
            const controlAfter = await env.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlAfter?.runGeneration).toBe(3);
        } finally {
            await env.teardown();
        }
    });
});

