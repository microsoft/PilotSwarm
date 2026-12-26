/**
 * Issue #349 local PostgreSQL regression tests: non-workspace refusals and receipt-first replay on
 * PilotSwarmManagementClient.startSessionWorkflowDefinition must run before the uncaptured default-folders check.
 *
 * Run:
 *   npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-start-refusal-order.test.js
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmManagementClient } from "../helpers/local-workers.js";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { saveSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { WORKFLOW_CONTROLLER_VERSION, workflowAgentChildSessionId, workflowLiveControllerInstanceId } from "../../src/workflow/runtime.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const OWNER = { provider: "test", subject: `issue-349-${randomUUID()}` };
const PERSON = { provider: OWNER.provider, subject: OWNER.subject, displayName: "Ada Lovelace" };

const STEP_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: stepper, version: "1.0.0" }
initial: talk
states:
  talk:
    type: agent
    invoke: { prompt: "Say one thing." }
    timeoutSeconds: 600
    transition: { next: { said: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

const WAIT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: waiter, version: "1.0.0" }
initial: hold
states:
  hold: { type: wait, seconds: 30, transition: { next: { elapsed: done } } }
  done: { type: terminal, outcome: succeeded }
`;

const SCRIPT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: scripter, version: "1.0.0" }
initial: run
states:
  run:
    type: script
    runtime: node
    source: "await setResult('ok', {});"
    timeoutSeconds: 30
    transition: { next: { ok: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

async function refused(promise, code, status) {
    const error = await promise.then(() => null, (e) => e);
    expect(error, `expected refusal ${code} (${status})`).not.toBeNull();
    expect(error.code, error.message).toBe(code);
    if (status !== undefined) expect(error.status, error.message).toBe(status);
    return error;
}

describe("issue #349: person Workflow Start runs non-workspace refusals before default-folders check", () => {
    it("refuses an agent step session and its child with 403 WORKFLOW_HUMAN_INPUT_DENIED even with no default-folders record", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const store = catalog.workflowStore();
        const mgmt = new PilotSwarmManagementClient({
            store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {},
        });
        await mgmt.start();
        try {
            const ownerSession = randomUUID();
            await catalog.createSession(ownerSession, { owner: OWNER, ...rootBinding() });
            const workflowSessionId = randomUUID();
            const runId = randomUUID();
            const compiled = compileWorkflow(STEP_YAML);
            expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
            expect((await catalog.createWorkflowSession(workflowSessionId, {
                parentSessionId: ownerSession, owner: OWNER,
                creationConfig: { workflow: { requestSha256: "issue-349-step" } },
            })).created).toBe(true);
            await store.createDefinition({
                workflowSessionId, parentSessionId: ownerSession, notifyParent: false, yaml: STEP_YAML, compiled,
                actor: { kind: "system", name: "issue-349-test" }, operationId: "create", requestSha256: "issue-349-step",
                publish: true, title: "Workflow: stepper",
                start: {
                    runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId),
                    inputsText: "{}", kvText: "{}", testAgentMode: null, controllerVersion: WORKFLOW_CONTROLLER_VERSION,
                },
            });
            const nodeExecutionId = nodeExecutionIdFor(runId, "root", "talk", 1);
            const step = workflowAgentChildSessionId(nodeExecutionId);
            expect(await store.enterNode({
                runId, nodeExecutionId, scopeId: "root", nodeId: "talk", ordinal: 1, nodeType: "agent",
                predecessorId: null, arrivalRoute: null, inputText: canonicalJson({}), kvRevision: 1,
                waitSeconds: null, immediate: null,
                agent: {
                    childSessionId: step, controllingSessionId: ownerSession,
                    task: { source: "prompt", prompt: "Say one thing." }, outcomes: ["said"],
                    outputSchema: null, timeoutSeconds: 600,
                },
            })).toMatchObject({ admitted: true });
            await catalog.createSession(step, { parentSessionId: workflowSessionId, owner: OWNER });
            const below = randomUUID();
            await catalog.createSession(below, { parentSessionId: step, owner: OWNER });
            // Neither step nor below has any session.workspace_defaults event or creationConfig.workspaceDefaults.

            for (const session of [step, below]) {
                const err = await refused(
                    mgmt.startSessionWorkflowDefinition(session, { definitionId: "def-any", operationId: `start-${session}` }, { principal: PERSON }),
                    "WORKFLOW_HUMAN_INPUT_DENIED",
                    403,
                );
                expect(err.message).toContain(`runs a step of workflow ${workflowSessionId}: people cannot save, start, test, copy, update or delete its Workflow Definitions.`);
                expect(await store.sessionDefinitions.listDefinitions(session, { includeDeleted: true })).toEqual([]);
                expect(await store.sessionDefinitions.pendingNotes(session)).toEqual([]);
            }

            // Explicit workspace arguments (null or workspace object) on a 0-turn step session also get 403, not 400.
            for (const workspace of [null, { schema: 1, root: "repos", folder: "x" }]) {
                await refused(
                    mgmt.startSessionWorkflowDefinition(step, { definitionId: "def-any", workspace, operationId: `start-ws-${randomUUID()}` }, { principal: PERSON }),
                    "WORKFLOW_HUMAN_INPUT_DENIED",
                    403,
                );
            }
        } finally {
            await mgmt.stop();
            await catalog.close();
        }
    });

    it("refuses a level-3 session with 409 WORKFLOW_NESTING_LIMIT even with no default-folders record", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await openWorkflowStore(env);
        const host = { catalog: h.catalog, store: h.store, duroxideClient: { startOrchestrationVersioned: async () => {} } };
        const mgmt = new PilotSwarmManagementClient({
            store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {},
        });
        await mgmt.start();
        try {
            const root = randomUUID();
            const child = randomUUID();
            const grandchild = randomUUID();
            const greatGrandchild = randomUUID();
            await h.catalog.createSession(root, { owner: OWNER, ...rootBinding() });
            await h.catalog.createSession(child, { parentSessionId: root, owner: OWNER });
            await h.catalog.createSession(grandchild, { parentSessionId: child, owner: OWNER });
            await h.catalog.createSession(greatGrandchild, { parentSessionId: grandchild, owner: OWNER });
            // Deliberately do NOT record session.workspace_defaults on greatGrandchild.

            const saved = (await saveSessionWorkflowDefinition(host, {
                ownerSessionId: greatGrandchild, name: "waiter", yaml: WAIT_YAML, expected: null,
                actor: { kind: "session", sessionId: greatGrandchild }, operationId: `save-${randomUUID()}`, by: "session",
            })).receipt;

            const err = await refused(
                mgmt.startSessionWorkflowDefinition(greatGrandchild, { definitionId: saved.definitionId, operationId: `start-${randomUUID()}` }, { principal: OWNER }),
                "WORKFLOW_NESTING_LIMIT",
                409,
            );
            expect(err.message).toMatch(/^This session is at level 3, and the Workflow it starts would be at level 3\./);
            expect(await h.store.sessionDefinitions.listWorkflows({ definitionId: saved.definitionId })).toEqual([]);
            const { rows } = await h.pool.query(
                `SELECT count(*)::int AS n FROM "${env.cmsSchema}".sessions WHERE parent_session_id = $1`,
                [greatGrandchild],
            );
            expect(rows[0].n).toBe(0);
        } finally {
            await mgmt.stop();
            await h.stop();
        }
    });

    it("on a 0-turn top-level session: runs missing-definition, scripts-gate, and replay before default-folders refusal, and still refuses valid uncaptured Start with 400", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await openWorkflowStore(env);
        const host = { catalog: h.catalog, store: h.store, duroxideClient: { startOrchestrationVersioned: async () => {} } };
        const mgmt = new PilotSwarmManagementClient({
            store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {},
        });
        const mgmtNoScripts = new PilotSwarmManagementClient({
            store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {}, workflowScripts: false,
        });
        await mgmt.start();
        await mgmtNoScripts.start();
        // Prevent Duroxide dispatch side effects when verifying workspace:"none" start + replay.
        mgmt._duroxideClient = Object.assign(Object.create(mgmt._duroxideClient), { startOrchestrationVersioned: async () => {} });
        try {
            const session = randomUUID();
            await h.catalog.createSession(session, { owner: OWNER, ...rootBinding() });
            const waitSaved = (await saveSessionWorkflowDefinition(host, {
                ownerSessionId: session, name: "waiter", yaml: WAIT_YAML, expected: null,
                actor: { kind: "session", sessionId: session }, operationId: `save-wait-${randomUUID()}`, by: "session",
            })).receipt;
            expect(waitSaved.valid).toBe(true);
            const scriptSaved = (await saveSessionWorkflowDefinition(host, {
                ownerSessionId: session, name: "scripter", yaml: SCRIPT_YAML, expected: null,
                actor: { kind: "session", sessionId: session }, operationId: `save-script-${randomUUID()}`, by: "session",
            })).receipt;

            expect(scriptSaved.valid).toBe(true);

            // Missing definition returns 404 DEFINITION_NOT_FOUND, not 400 "Send one turn".
            await refused(
                mgmt.startSessionWorkflowDefinition(session, { definitionId: "def-missing", operationId: `op-miss-${randomUUID()}` }, { principal: OWNER }),
                "DEFINITION_NOT_FOUND",
                404,
            );

            // Disabled scripts returns 422 WORKFLOW_SCRIPTS_DISABLED, not 400 "Send one turn".
            await refused(
                mgmtNoScripts.startSessionWorkflowDefinition(session, { definitionId: scriptSaved.definitionId, operationId: `op-script-${randomUUID()}` }, { principal: OWNER }),
                "WORKFLOW_SCRIPTS_DISABLED",
                422,
            );

            // Control: valid non-script definition on 0-turn session with omitted workspace still refuses 400 with exact message and 0 rows.
            const uncapturedErr = await refused(
                mgmt.startSessionWorkflowDefinition(session, { definitionId: waitSaved.definitionId, operationId: `op-uncap-${randomUUID()}` }, { principal: OWNER }),
                "WORKFLOW_COMMAND_INVALID",
                400,
            );
            expect(uncapturedErr.message).toBe("The Workflow was not started because this session's effective default folders have not "
                + "been captured yet. Send one turn in the session, then start it again. Nothing was started.");
            expect(await h.store.sessionDefinitions.listWorkflows({ definitionId: waitSaved.definitionId })).toEqual([]);

            // Start with workspace: "none", then idempotent retry with omitted workspace replays instead of failing 400.
            const replayOp = `op-replay-${randomUUID()}`;
            const first = await mgmt.startSessionWorkflowDefinition(
                session,
                { definitionId: waitSaved.definitionId, workspace: "none", operationId: replayOp },
                { principal: OWNER },
            );
            expect(first.replayed).toBe(false);
            const replayed = await mgmt.startSessionWorkflowDefinition(
                session,
                { definitionId: waitSaved.definitionId, operationId: replayOp },
                { principal: OWNER },
            );
            expect(replayed.replayed).toBe(true);
            expect(replayed.workflowId).toBe(first.workflowId);

            // Retry with a conflicting explicit workspace returns 409 OPERATION_CONFLICT.
            await refused(
                mgmt.startSessionWorkflowDefinition(
                    session,
                    { definitionId: waitSaved.definitionId, workspace: { schema: 1, root: "repos", folder: "x" }, operationId: replayOp },
                    { principal: OWNER },
                ),
                "OPERATION_CONFLICT",
                409,
            );

            // Retry with explicit workspace: null against a 0-turn workspace: "none" start still runs resolveWorkspace and refuses 400.
            await refused(
                mgmt.startSessionWorkflowDefinition(
                    session,
                    { definitionId: waitSaved.definitionId, workspace: null, operationId: replayOp },
                    { principal: OWNER },
                ),
                "WORKFLOW_COMMAND_INVALID",
                400,
            );
        } finally {
            await mgmtNoScripts.stop();
            await mgmt.stop();
            await h.stop();
        }
    });

    it("on replay with an explicit non-none workspace: replays when resolved defaults match and conflicts 409 when defaults change", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await openWorkflowStore(env);
        const host = { catalog: h.catalog, store: h.store, duroxideClient: { startOrchestrationVersioned: async () => {} } };
        const mgmt = new PilotSwarmManagementClient({
            store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {},
        });
        await mgmt.start();
        mgmt._duroxideClient = Object.assign(Object.create(mgmt._duroxideClient), { startOrchestrationVersioned: async () => {} });
        try {
            const session = randomUUID();
            const defaultsOne = { workingFolder: { root: "home", folder: "people/alice" }, extra: [] };
            const defaultsTwo = { workingFolder: { root: "home", folder: "people/bob" }, extra: [] };
            const explicitWs = { schema: 1, root: "repos", folder: "proj-a" };
            await h.catalog.createSession(session, { owner: OWNER, ...rootBinding() });
            await h.catalog.recordEvents(session, [{
                eventType: "session.workspace_defaults",
                data: { revision: 1, ...defaultsOne, capturedDefaults: defaultsOne },
            }], "issue-349-defaults-1");

            const saved = (await saveSessionWorkflowDefinition(host, {
                ownerSessionId: session, name: "waiter", yaml: WAIT_YAML, expected: null,
                actor: { kind: "session", sessionId: session }, operationId: `save-ws-${randomUUID()}`, by: "session",
            })).receipt;
            expect(saved.valid).toBe(true);

            const opId = `op-explicit-replay-${randomUUID()}`;
            const first = await mgmt.startSessionWorkflowDefinition(
                session,
                { definitionId: saved.definitionId, workspace: explicitWs, operationId: opId },
                { principal: OWNER },
            );
            expect(first.replayed).toBe(false);

            // Same explicit workspace and unchanged defaults -> replays cleanly.
            const second = await mgmt.startSessionWorkflowDefinition(
                session,
                { definitionId: saved.definitionId, workspace: explicitWs, operationId: opId },
                { principal: OWNER },
            );
            expect(second.replayed).toBe(true);
            expect(second.workflowId).toBe(first.workflowId);

            // After session defaults change to defaultsTwo, retrying with the same explicit workspace conflicts 409.
            await h.catalog.recordEvents(session, [{
                eventType: "session.workspace_defaults",
                data: { revision: 2, ...defaultsTwo, capturedDefaults: defaultsTwo },
            }], "issue-349-defaults-2");
            await refused(
                mgmt.startSessionWorkflowDefinition(
                    session,
                    { definitionId: saved.definitionId, workspace: explicitWs, operationId: opId },
                    { principal: OWNER },
                ),
                "OPERATION_CONFLICT",
                409,
            );
        } finally {
            await mgmt.stop();
            await h.stop();
        }
    });
});
