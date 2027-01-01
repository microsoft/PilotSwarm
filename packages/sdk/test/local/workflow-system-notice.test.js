/**
 * T11: Workflow tools off for the Sandbox Manager, no enable_workflows by any path,
 * [WORKFLOW_UPDATE trigger ignores marked runs, and marked runs send a scoped
 * [SANDBOX_CLEANUP_RUN_ENDED outcome=... reason=...] notice only to the recorded
 * manager lifetime with no ids or actor names.
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/workflow-system-notice.test.js
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import "../helpers/prepared-stores.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { ManagedSession } from "../../src/managed-session.ts";
import { systemAgentUUID, systemChildAgentUUID } from "../../src/agent-loader.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
} from "../../src/workflow/system-workflows.ts";
import { SYSTEM_WORKFLOW_LOCKED } from "../../src/workflow/system-workflow-policy.ts";
import {
    WORKFLOW_CONTEXT_STUB,
    WORKFLOW_SESSION_GUIDANCE,
} from "../../src/workflow/guidance.ts";
import { promptsHaveUnmarkedWorkflowUpdate } from "../../src/session-proxy.ts";
import {
    registerWorkflow,
    systemWorkflowRunEndNotice,
} from "../../src/workflow/runtime.ts";
import { workflowParentNotifier } from "../../src/workflow/parent-delivery.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const WORKFLOW_TOOLS = [
    "workflow_definition",
    "update_workflow",
    "read_workflow",
    "send_workflow_input",
    "respond_session_request",
    "spawn_workflow",
];
const SANDBOX_MANAGER_SESSION_ID = systemChildAgentUUID(
    systemAgentUUID("pilotswarm"),
    SANDBOX_MANAGER_AGENT_ID,
);

const cleanup = [];
afterEach(async () => {
    while (cleanup.length) await cleanup.pop()();
});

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
        max: 4,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function openCatalog() {
    const env = getEnv();
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const pool = new pg.Pool(pgPoolConfig(env.store));
    cleanup.push(async () => {
        await pool.end();
        await catalog.close();
    });
    return { env, catalog, pool, schema: env.cmsSchema, store: catalog.workflowStore() };
}

async function seedWorkflowRows(pool, schema, {
    workflowSessionId,
    parentSessionId,
    runId,
    status = "completed",
    terminalNodeId = "retired",
    terminalOutcome = "succeeded",
    terminalError = null,
    yamlSha256 = TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
    sessionSystemRef = null,
    runSystemRef = null,
    systemManagerLifetimeId = null,
    insertRun = true,
}) {
    const s = qId(schema);
    await pool.query(
        `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
        [workflowSessionId, parentSessionId, sessionSystemRef],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_definitions
            (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
             published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
         VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, $3, 'irsha', now(), TRUE)`,
        [workflowSessionId, parentSessionId, yamlSha256],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_revisions
            (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
         VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', $2, TRUE, '[]', 'tools-sandbox-cleanup', '1.0.0', '{}', 'irsha', '{"kind":"system"}')`,
        [workflowSessionId, yamlSha256],
    );
    if (insertRun) {
        const finishedAt = ["completed", "failed", "cancelled", "stopped"].includes(status)
            ? new Date().toISOString()
            : null;
        await pool.query(
            `INSERT INTO ${s}.workflow_runs
                (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                 controller_instance_id, status, terminal_node_id, terminal_outcome, terminal_error,
                 finished_at, start_operation_id, kv, kv_revision,
                 system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id)
             VALUES ($1, $2, 'live', 1, $3, 'irsha', '{}', $4, $5, $6, $7, $8, $9, $10, '{}', 1, $11, $12, $13, $14)`,
            [
                runId,
                workflowSessionId,
                yamlSha256,
                `workflow-${workflowSessionId}-run-${runId}`,
                status,
                terminalNodeId,
                terminalOutcome,
                terminalError ? JSON.stringify(terminalError) : null,
                finishedAt,
                `op-${runId}`,
                runSystemRef,
                runSystemRef ? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version : null,
                runSystemRef ? yamlSha256 : null,
                runSystemRef ? systemManagerLifetimeId : null,
            ],
        );
    }
}

function createSessionManagerFixture({
    sessionId = "chat-" + randomUUID().slice(0, 8),
    agentIdentity,
    boundAgentName,
    catalogAgentId,
    isSystem = false,
    initialState = { revision: 0, selections: [] },
} = {}) {
    const dir = mkdtempSync(join(tmpdir(), "ps-t11-mgr-"));
    let state = structuredClone(initialState);
    const saves = [];
    const owner = isSystem ? null : { provider: "test", subject: "t11-owner", email: null, displayName: null };
    const row = {
        sessionId,
        owner,
        isSystem,
        parentSessionId: null,
        rootSessionId: sessionId,
        ...(catalogAgentId ? { agentId: catalogAgentId } : {}),
    };
    const catalog = {
        getSession: async (id) => (id === row.sessionId ? row : null),
        getUserRole: async () => ({ role: "user", seenAt: new Date() }),
        recordEvents: async () => {},
        getSessionCapabilities: async () => structuredClone(state),
        saveSessionCapabilities: async (_id, expected, next) => {
            saves.push(structuredClone(next));
            if (state.revision !== expected) return false;
            state = structuredClone(next);
            return true;
        },
    };
    const manager = new SessionManager(undefined, null, {
        frameworkBasePrompt: "legacy base",
        nativeSubagents: "off",
        getCapabilitySources: () => [],
    }, dir);
    manager.workflowScriptsEnabled = true;
    manager.setSessionCatalog(catalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    const opened = [];
    const open = (kind, config) => {
        mkdirSync(join(dir, config.sessionId), { recursive: true });
        const handle = {
            sessionId: config.sessionId,
            disconnect: vi.fn(async () => {}),
            registerTools: vi.fn(),
            rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } },
        };
        opened.push({ kind, config, handle });
        return handle;
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open("create", config),
        resumeSession: async (_id, config) => open("resume", config),
        deleteSession: async () => {},
    });
    cleanup.push(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        rmSync(dir, { recursive: true, force: true });
    });

    const turn = async (index, extra = {}) => {
        const session = await manager.getOrCreate(row.sessionId, {
            model: "gpt-test",
            workflowMilestoneTurn: true,
            ...(agentIdentity ? { agentIdentity } : {}),
            ...(boundAgentName ? { boundAgentName } : {}),
            ...extra,
        }, { turnIndex: index });
        const last = opened.at(-1).config;
        return {
            session,
            config: session.config,
            names: last.tools.map((tool) => tool.name),
            prompt: JSON.stringify(last.systemMessage ?? null),
        };
    };

    return { manager, turn, saves, get state() { return state; } };
}

describe("T11: hasWorkflows skips marked definitions and marked child runs", () => {
    it("returns false when a session owns only marked definitions and/or marked child workflows, and true for unmarked ones (never by YAML hash)", { timeout: TIMEOUT }, async () => {
        const { catalog, pool, schema, store } = await openCatalog();
        const s = qId(schema);

        // Session A: only a marked definition in session_workflow_definitions (branch 1).
        const sessionDefOnly = randomUUID();
        await catalog.createSession(sessionDefOnly, { isSystem: true, agentId: SANDBOX_MANAGER_AGENT_ID });
        await pool.query(
            `INSERT INTO ${s}.session_workflow_definitions
                (definition_id, owner_session_id, name, current_revision, source, created_by, locked, package_name)
             VALUES ($1, $2, $3, 1, 'package', '{"kind":"system","name":"ensure"}', TRUE, 'pilotswarm')`,
            [randomUUID(), sessionDefOnly, TOOLS_SANDBOX_CLEANUP_REF],
        );
        expect(await store.sessionDefinitions.hasWorkflows(sessionDefOnly)).toBe(false);

        // Session B: only a marked child workflow with both sessions.system_ref and workflow_runs.system_ref (branch 2).
        const sessionChildBoth = randomUUID();
        await catalog.createSession(sessionChildBoth, { isSystem: true });
        const parentB = await catalog.getSession(sessionChildBoth);
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: randomUUID(),
            parentSessionId: sessionChildBoth,
            runId: randomUUID(),
            sessionSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            runSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemManagerLifetimeId: parentB.lifetimeId,
        });
        expect(await store.sessionDefinitions.hasWorkflows(sessionChildBoth)).toBe(false);

        // Session C: marked child with only sessions.system_ref set (no run yet).
        const sessionChildShellOnly = randomUUID();
        await catalog.createSession(sessionChildShellOnly, { isSystem: true });
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: randomUUID(),
            parentSessionId: sessionChildShellOnly,
            runId: randomUUID(),
            sessionSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            insertRun: false,
        });
        expect(await store.sessionDefinitions.hasWorkflows(sessionChildShellOnly)).toBe(false);

        // Session D: marked child with only workflow_runs.system_ref set.
        const sessionChildRunOnly = randomUUID();
        await catalog.createSession(sessionChildRunOnly, { isSystem: true });
        const parentD = await catalog.getSession(sessionChildRunOnly);
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: randomUUID(),
            parentSessionId: sessionChildRunOnly,
            runId: randomUUID(),
            sessionSystemRef: null,
            runSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemManagerLifetimeId: parentD.lifetimeId,
        });
        expect(await store.sessionDefinitions.hasWorkflows(sessionChildRunOnly)).toBe(false);

        // Control 1: adding an unmarked definition turns hasWorkflows true (even alongside a marked one).
        await pool.query(
            `INSERT INTO ${s}.session_workflow_definitions
                (definition_id, owner_session_id, name, current_revision, source, created_by, locked)
             VALUES ($1, $2, 'user-daily-check', 1, 'session', '{"kind":"session","sessionId":"x"}', FALSE)`,
            [randomUUID(), sessionDefOnly],
        );
        expect(await store.sessionDefinitions.hasWorkflows(sessionDefOnly)).toBe(true);

        // Control 2: an unmarked child run with the SAME YAML hash still makes hasWorkflows true (never recognized by YAML hash).
        const sessionUnmarkedSameHash = randomUUID();
        await catalog.createSession(sessionUnmarkedSameHash, {});
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: randomUUID(),
            parentSessionId: sessionUnmarkedSameHash,
            runId: randomUUID(),
            yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            sessionSystemRef: null,
            runSystemRef: null,
        });
        expect(await store.sessionDefinitions.hasWorkflows(sessionUnmarkedSameHash)).toBe(true);
    });
});

describe("T11: [WORKFLOW_UPDATE trigger ignores marked runs", () => {
    it("ignores [WORKFLOW_UPDATE from marked runs/sessions and [SANDBOX_CLEANUP_RUN_ENDED], while honoring unmarked runs", { timeout: TIMEOUT }, async () => {
        const { catalog, pool, schema, store } = await openCatalog();
        const parentId = randomUUID();
        await catalog.createSession(parentId, {});
        const parent = await catalog.getSession(parentId);

        const markedWfId = randomUUID();
        const markedRunId = randomUUID();
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: markedWfId,
            parentSessionId: parentId,
            runId: markedRunId,
            sessionSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            runSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemManagerLifetimeId: parent.lifetimeId,
        });

        const unmarkedWfId = randomUUID();
        const unmarkedRunId = randomUUID();
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: unmarkedWfId,
            parentSessionId: parentId,
            runId: unmarkedRunId,
            yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            sessionSystemRef: null,
            runSystemRef: null,
        });

        // Marked run without workflow= ref in header (recognized via system_ref in store).
        const markedHeaderNoName = `[WORKFLOW_UPDATE from=${markedWfId} run=${markedRunId} type=ended status=failed]`;
        expect(await promptsHaveUnmarkedWorkflowUpdate([markedHeaderNoName], store)).toBe(false);

        // Marked system descriptor ref in header.
        const markedHeaderByRef = `[WORKFLOW_UPDATE from=other workflow=${TOOLS_SANDBOX_CLEANUP_REF}@1.0.0 run=unknown type=ended status=completed]`;
        expect(await promptsHaveUnmarkedWorkflowUpdate([markedHeaderByRef], store)).toBe(false);

        // Scoped run-ended notice never triggers Workflows.
        const scopedNotice = systemWorkflowRunEndNotice({
            status: "failed",
            outcome: "failed",
            errorCode: "CLEANUP_FAILED",
        });
        expect(await promptsHaveUnmarkedWorkflowUpdate([scopedNotice], store)).toBe(false);

        // Unmarked run (even with the same YAML hash) still triggers.
        const unmarkedHeader = `[WORKFLOW_UPDATE from=${unmarkedWfId} run=${unmarkedRunId} type=ended status=completed]`;
        expect(await promptsHaveUnmarkedWorkflowUpdate([unmarkedHeader], store)).toBe(true);

        // Mixed marked + unmarked triggers because of the unmarked one.
        expect(await promptsHaveUnmarkedWorkflowUpdate([markedHeaderNoName, unmarkedHeader], store)).toBe(true);
    });
});

describe("T11: enable_workflows refused for Sandbox Manager by every path", () => {
    it("declares no Workflow tools or enable_workflows for sandbox-manager even with lasting triggers, saved flag, or ownsCheck", async () => {
        const cases = [
            { label: "agentIdentity", opts: { agentIdentity: SANDBOX_MANAGER_AGENT_ID, isSystem: true } },
            { label: "boundAgentName", opts: { boundAgentName: SANDBOX_MANAGER_AGENT_ID, isSystem: true } },
            { label: "catalogAgentId", opts: { catalogAgentId: SANDBOX_MANAGER_AGENT_ID, isSystem: true } },
            { label: "fixedSessionId", opts: { sessionId: SANDBOX_MANAGER_SESSION_ID, isSystem: true } },
        ];

        for (const { label, opts } of cases) {
            const f = createSessionManagerFixture({
                ...opts,
                initialState: { revision: 2, selections: [], workflows: true },
            });
            const t = await f.turn(0, {
                workflowContextTrigger: "lasting",
                workflowContextOwnsCheck: async () => true,
            });
            expect(t.config.workflowContext, label).toBe("none");
            expect(t.names, label).not.toContain("enable_workflows");
            for (const wfTool of WORKFLOW_TOOLS) {
                expect(t.names, `${label}: ${wfTool}`).not.toContain(wfTool);
            }
            expect(t.prompt, label).not.toContain(WORKFLOW_CONTEXT_STUB.slice(0, 40));
            expect(t.prompt, label).not.toContain(WORKFLOW_SESSION_GUIDANCE.split("\n\n")[1].slice(0, 40));

            let caught = null;
            try {
                await t.config.capabilityServices.enableWorkflows();
            } catch (error) {
                caught = error;
            }
            expect(caught, label).toBeTruthy();
            expect(caught.code, label).toBe(SYSTEM_WORKFLOW_LOCKED);
            expect(caught.message, label).toContain(SYSTEM_WORKFLOW_LOCKED);
            expect(f.saves, label).toEqual([]);
        }
    });

    it("refuses enable_workflows directly in ManagedSession tool handler for sandbox-manager without calling capabilityServices", async () => {
        const enableSpy = vi.fn(async () => ({ changed: true, revision: 1 }));
        let registeredTools = [];
        let capturedResult = null;
        const catchAll = [];
        const byType = new Map();
        const emit = (type, data = {}) => {
            for (const fn of catchAll) fn({ type, data });
            for (const fn of byType.get(type) ?? []) fn({ data });
        };
        const fakeCopilotSession = {
            sessionId: SANDBOX_MANAGER_SESSION_ID,
            registerTools: (tools) => { registeredTools = tools; },
            on: (eventType, handler) => {
                if (typeof eventType === "function") {
                    catchAll.push(eventType);
                    return () => {};
                }
                const list = byType.get(eventType) ?? [];
                list.push(handler);
                byType.set(eventType, list);
                return () => {};
            },
            send: async () => {
                queueMicrotask(async () => {
                    const enableTool = registeredTools.find((t) => t.name === "enable_workflows");
                    capturedResult = enableTool ? await enableTool.handler({}, { toolCallId: "tc-1" }) : null;
                    emit("assistant.message", { content: "done" });
                    emit("session.idle");
                });
            },
            abort: () => {},
            rpc: { tasks: { list: async () => ({ tasks: [] }) } },
            disconnect: async () => {},
        };

        const managed = new ManagedSession(SANDBOX_MANAGER_SESSION_ID, fakeCopilotSession, {
            model: "gpt-test",
            agentIdentity: SANDBOX_MANAGER_AGENT_ID,
            workflowContext: "off",
            capabilityServices: {
                search: async () => ({ capabilities: [], coverage: {} }),
                load: async () => ({}),
                list: async () => ({ revision: 0, selections: [], unavailable: [] }),
                use: async () => ({ changed: false, revision: 0 }),
                enableWorkflows: enableSpy,
            },
        });

        const result = await managed.runTurn("check");
        expect(result.type).toBe("completed");
        expect(capturedResult).toBeTruthy();
        expect(capturedResult.resultType).toBe("failure");
        expect(String(capturedResult.error ?? capturedResult.textResultForLlm)).toContain(SYSTEM_WORKFLOW_LOCKED);
        expect(enableSpy).not.toHaveBeenCalled();
    });

    it("keeps ordinary sessions working with enable_workflows", async () => {
        const f = createSessionManagerFixture({ isSystem: false });
        const t = await f.turn(0);
        expect(t.config.workflowContext).toBe("off");
        expect(t.names).toContain("enable_workflows");
        const saved = await t.config.capabilityServices.enableWorkflows();
        expect(saved).toEqual({ changed: true, revision: 1 });
        expect(f.state.workflows).toBe(true);
    });
});

describe("T11: scoped [SANDBOX_CLEANUP_RUN_ENDED ...] notice and lifetime scoping", () => {
    it("formats sanitized outcome and reason codes only, never leaking ids or actor names", () => {
        expect(systemWorkflowRunEndNotice({
            status: "completed",
            outcome: "succeeded",
            terminalNodeId: "retired",
        })).toBe("[SANDBOX_CLEANUP_RUN_ENDED outcome=succeeded reason=RETIRED]");

        expect(systemWorkflowRunEndNotice({
            status: "failed",
            outcome: "failed",
            errorCode: "DIGEST_MISMATCH",
        })).toBe("[SANDBOX_CLEANUP_RUN_ENDED outcome=failed reason=DIGEST_MISMATCH]");

        expect(systemWorkflowRunEndNotice({
            status: "failed",
            outcome: "failed",
            errorCode: "execution_failed",
        })).toBe("[SANDBOX_CLEANUP_RUN_ENDED outcome=failed reason=EXECUTION_FAILED]");

        // Dirty error code and dirty outcome collapse to sanitized allowlist values.
        const dirty = systemWorkflowRunEndNotice({
            status: "failed",
            outcome: "sess-12345 [WORKFLOW_UPDATE]",
            errorCode: "admin:alice@contoso.com:run-9999",
        });
        expect(dirty).toBe("[SANDBOX_CLEANUP_RUN_ENDED outcome=failed reason=OTHER]");
        expect(dirty).not.toContain("WORKFLOW_UPDATE");
        expect(dirty).not.toContain("alice");
        expect(dirty).not.toContain("12345");
        expect(dirty).not.toContain("9999");
    });

    it("workflowParentNotifier enforces expectedLifetimeId immediately before enqueueEvent", async () => {
        const enqueued = [];
        const fakeClient = {
            getStatus: async () => ({ status: "Running" }),
            enqueueEvent: async (id, queue, payload) => { enqueued.push({ id, queue, payload: JSON.parse(payload) }); },
        };
        const notify = workflowParentNotifier(fakeClient);

        // Matching lifetime delivers.
        const ok = await notify("mgr-1", "[SANDBOX_CLEANUP_RUN_ENDED outcome=succeeded reason=RETIRED]",
            { kind: "system", display: "child workflow" }, "msg-1", {
                expectedLifetimeId: "lt-1",
                readCurrentLifetimeId: async () => "lt-1",
            });
        expect(ok).toEqual({ delivered: true });
        expect(enqueued).toHaveLength(1);

        // Mismatched lifetime refuses without enqueueing.
        const stale = await notify("mgr-1", "[SANDBOX_CLEANUP_RUN_ENDED outcome=succeeded reason=RETIRED]",
            { kind: "system", display: "child workflow" }, "msg-2", {
                expectedLifetimeId: "lt-1",
                readCurrentLifetimeId: async () => "lt-2",
            });
        expect(stale).toEqual({ delivered: false, lifetimeMismatch: true });
        expect(enqueued).toHaveLength(1);

        // Missing reader when expectedLifetimeId is set fails closed.
        const noReader = await notify("mgr-1", "[SANDBOX_CLEANUP_RUN_ENDED outcome=succeeded reason=RETIRED]",
            { kind: "system", display: "child workflow" }, "msg-3", {
                expectedLifetimeId: "lt-1",
            });
        expect(noReader).toEqual({ delivered: false, lifetimeMismatch: true });
        expect(enqueued).toHaveLength(1);
    });

    it("notifyParent activity sends scoped notice only to matching manager lifetime, strips ids/actors, skips stale lifetime, and preserves [WORKFLOW_UPDATE] for unmarked runs", { timeout: TIMEOUT }, async () => {
        const { catalog, pool, schema, store } = await openCatalog();
        const s = qId(schema);

        const enqueued = [];
        let parentOrchStatus = "Running";
        const fakeClient = {
            getStatus: async () => ({ status: parentOrchStatus }),
            enqueueEvent: async (id, queue, payload) => {
                enqueued.push({ id, queue, raw: payload, parsed: JSON.parse(payload) });
            },
        };
        const activities = new Map();
        registerWorkflow({
            registerActivity: (name, fn) => activities.set(name, fn),
            registerOrchestrationVersioned: () => {},
        }, {
            store,
            catalog,
            enabled: () => false,
            resolveToolBinding: async () => null,
            openToolExecutor: async () => { throw new Error("unused"); },
            authorizeParentNotification: async () => true,
            notifyParent: workflowParentNotifier(fakeClient),
            deleteSession: async (id) => catalog.softDeleteSession(id),
        });

        const notifyActivity = activities.get("workflow.notifyParent");
        expect(notifyActivity, "workflow.notifyParent activity must be registered").toBeTypeOf("function");

        // Create manager session with lifetime L1.
        const managerId = randomUUID();
        await catalog.createSession(managerId, { isSystem: true, agentId: SANDBOX_MANAGER_AGENT_ID });
        const managerRow1 = await catalog.getSession(managerId);
        const lifetime1 = managerRow1.lifetimeId;
        expect(lifetime1).toBeTruthy();

        // Case 1: Marked failed run with dirty error message containing runId, sessionId, and actor name.
        const wfId1 = randomUUID();
        const runId1 = randomUUID();
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: wfId1,
            parentSessionId: managerId,
            runId: runId1,
            status: "failed",
            terminalNodeId: "pass",
            terminalOutcome: "failed",
            terminalError: {
                code: "admin_bob@contoso.com_custom",
                message: `Admin bob@contoso.com failed run ${runId1} on session ${wfId1} for manager ${managerId}`,
                details: { actor: "bob@contoso.com", runId: runId1, sessionId: wfId1 },
            },
            sessionSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            runSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemManagerLifetimeId: lifetime1,
        });

        await notifyActivity({ getClient: () => fakeClient }, { runId: runId1 });
        expect(enqueued).toHaveLength(1);
        const notice1 = enqueued[0].parsed.prompt;
        expect(notice1).toBe("[SANDBOX_CLEANUP_RUN_ENDED outcome=failed reason=OTHER]");
        expect(notice1).not.toContain("[WORKFLOW_UPDATE");
        // Verify no ids or actor names appear anywhere in the entire enqueued JSON payload.
        for (const forbidden of [runId1, wfId1, managerId, lifetime1, "bob@contoso.com", "bob"]) {
            expect(enqueued[0].raw).not.toContain(forbidden);
        }
        const events1 = await catalog.getSessionEvents(wfId1, 0, 50, ["workflow.parent_notified", "workflow.parent_notification_skipped"]);
        expect(events1.map((e) => e.eventType)).toEqual(["workflow.parent_notified"]);

        // Case 2: Marked run when manager orchestration is NotFound does NOT write session_workflow_notes.
        parentOrchStatus = "NotFound";
        const wfIdNotStarted = randomUUID();
        const runIdNotStarted = randomUUID();
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: wfIdNotStarted,
            parentSessionId: managerId,
            runId: runIdNotStarted,
            status: "completed",
            terminalNodeId: "retired",
            terminalOutcome: "succeeded",
            sessionSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            runSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemManagerLifetimeId: lifetime1,
        });
        await notifyActivity({ getClient: () => fakeClient }, { runId: runIdNotStarted });
        expect(enqueued).toHaveLength(1);
        const { rows: noteRows } = await pool.query(
            `SELECT * FROM ${s}.session_workflow_notes WHERE owner_session_id = $1`,
            [managerId],
        );
        expect(noteRows).toHaveLength(0);

        // Case 3: Manager rotates lifetime to L2 (restart) — old run (recorded L1) MUST NOT notify L2.
        parentOrchStatus = "Running";
        const lifetime2 = randomUUID();
        await pool.query(
            `UPDATE ${s}.sessions SET lifetime_id = $2 WHERE session_id = $1`,
            [managerId, lifetime2],
        );
        const wfIdStale = randomUUID();
        const runIdStale = randomUUID();
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: wfIdStale,
            parentSessionId: managerId,
            runId: runIdStale,
            status: "cancelled",
            terminalNodeId: null,
            terminalOutcome: null,
            terminalError: { code: "cancelled", message: "Admin alice cancelled", details: { requestedBy: "alice" } },
            sessionSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            runSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemManagerLifetimeId: lifetime1,
        });
        await notifyActivity({ getClient: () => fakeClient }, { runId: runIdStale });
        expect(enqueued).toHaveLength(1);
        const staleEvents = await catalog.getSessionEvents(wfIdStale, 0, 50, ["workflow.parent_notified", "workflow.parent_notification_skipped"]);
        expect(staleEvents.map((e) => e.eventType)).toEqual(["workflow.parent_notification_skipped"]);
        expect(staleEvents[0].data.reason).toMatch(/lifetime/i);

        // Case 4: Marked run created for L2 delivers cleanly to L2 with sanitized CANCELLED reason and no actor name.
        const wfIdL2 = randomUUID();
        const runIdL2 = randomUUID();
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: wfIdL2,
            parentSessionId: managerId,
            runId: runIdL2,
            status: "cancelled",
            terminalNodeId: null,
            terminalOutcome: null,
            terminalError: { code: "cancelled", message: "Admin alice cancelled", details: { requestedBy: "alice" } },
            sessionSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            runSystemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemManagerLifetimeId: lifetime2,
        });
        await notifyActivity({ getClient: () => fakeClient }, { runId: runIdL2 });
        expect(enqueued).toHaveLength(2);
        expect(enqueued[1].parsed.prompt).toBe("[SANDBOX_CLEANUP_RUN_ENDED outcome=cancelled reason=CANCELLED]");
        expect(enqueued[1].raw).not.toContain("alice");
        expect(enqueued[1].raw).not.toContain(runIdL2);
        expect(enqueued[1].raw).not.toContain(wfIdL2);

        // Case 5: Control — unmarked run with the exact same YAML hash still sends normal [WORKFLOW_UPDATE ...].
        const regularParentId = randomUUID();
        await catalog.createSession(regularParentId, {});
        const unmarkedWfId = randomUUID();
        const unmarkedRunId = randomUUID();
        await seedWorkflowRows(pool, schema, {
            workflowSessionId: unmarkedWfId,
            parentSessionId: regularParentId,
            runId: unmarkedRunId,
            status: "completed",
            terminalNodeId: "retired",
            terminalOutcome: "succeeded",
            yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            sessionSystemRef: null,
            runSystemRef: null,
        });
        await notifyActivity({ getClient: () => fakeClient }, { runId: unmarkedRunId });
        expect(enqueued).toHaveLength(3);
        expect(enqueued[2].parsed.prompt).toMatch(/^\[WORKFLOW_UPDATE /);
    });
});
