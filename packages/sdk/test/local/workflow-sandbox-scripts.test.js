/**
 * A Workflow with scripts, started in a session whose sandbox cannot run them: each new Start is refused before anything is
 * written. PostgreSQL, a person's management client and the agent's tool. No worker runs, so no Workflow goes on.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmManagementClient } from "../helpers/local-workers.js";
import { ToolsSandboxProviderError } from "../../src/tools-sandbox.ts";
import { applyWorkflowUpdate, createWorkflow } from "../../src/workflow/service.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { spawnWorkflowFromTool } from "../../src/workflow/spawn.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { workflowDefinitionFromTool } from "../../src/workflow/definition-tool.ts";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "sandbox-scripts-owner", displayName: "Ana" };
const ACTOR = { kind: "user", provider: OWNER.provider, subject: OWNER.subject, name: "Ana" };
const CODE = "WORKFLOW_SCRIPTS_NOT_IN_SANDBOX";
const TEXT = "The sandbox of this session cannot run scripts. Nothing was started. To run the script step of this Workflow (check), "
    + "use a session with its tools on the Worker.";
const yaml = (name, step) => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: ${name}, version: "1.0.0" }
initial: check
states:
  check: ${step}
  done: { type: terminal, outcome: succeeded }
`;
const SCRIPT = yaml("checker", `{ type: script, runtime: node, source: "await setResult('done', {});", timeoutSeconds: 30, transition: { next: { done: done, failure: done } } }`);
const WAIT = yaml("waiter", "{ type: wait, seconds: 30, transition: { next: { elapsed: done } } }");

async function withClient(run) {
    const env = getEnv();
    const providerId = `scripts-${randomUUID().slice(0, 8)}`;
    // What the current version of the profile and a running sandbox can do; a function can throw.
    const can = { current: () => false, running: () => false };
    const asked = [];
    const provider = {
        id: providerId,
        listProfiles: async () => [{ profileId: "p", revision: "r1", label: "P", accessSummary: "Workspace only", modes: ["dedicated", "shared"],
            available: true, programs: [], supportsBackground: false }],
        getExecutorCapabilities: async ({ allocationId = null }) => {
            asked.push(allocationId);
            return { tools: [], builtInTools: [], mcpServers: [], supportsScripts: allocationId ? can.running() : can.current() };
        },
        acquire: async () => { throw new Error("no sandbox starts here"); },
        releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    };
    const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema, workflowCommands: {}, toolsSandboxProviders: [provider] });
    await mgmt.start();
    const catalog = mgmt._catalog;
    const session = async (toolsSandbox = { kind: "null" }) => {
        const id = randomUUID();
        await catalog.createSession(id, { owner: OWNER, toolsSandbox,
            ...(toolsSandbox.kind === "dedicated" ? { resolvedToolsSandboxProfile: { providerId, profileId: "p", profileRevision: "r1" } } : {}) });
        await catalog.recordEvents(id, [{ eventType: "session.workspace_defaults", data: { workingFolder: null, extra: [] } }]);
        return id;
    };
    const host = await mgmt._sessionForDefinitions(await session());
    const definition = async (ownerSessionId, text = SCRIPT) => (await saveSessionWorkflowDefinition(host, { ownerSessionId,
        name: /name: ([a-z]+)/.exec(text)[1], yaml: text, expected: null, actor: ACTOR, operationId: randomUUID(), by: "person" })).receipt.definitionId;
    const start = (ownerSessionId, definitionId, options = {}) => mgmt.startSessionWorkflowDefinition(ownerSessionId,
        { definitionId, operationId: randomUUID(), workspace: "none", ...options }, { principal: OWNER });
    const children = async parent => (await catalog.pool.query(
        `SELECT session_id FROM "${env.cmsSchema}".sessions WHERE parent_session_id = $1`, [parent])).rows.length;
    try {
        await run({ mgmt, catalog, host, session, definition, start, children, can, asked, providerId });
    } finally { await mgmt.stop(); }
}

const refusal = promise => promise.then(() => { throw new Error("not refused"); }, error => error);

describe("a Workflow with scripts in a session with a sandbox", { timeout: 120_000 }, () => {
    it("a person's Start is refused before anything is written, and the same request works once the sandbox can run scripts", async () => {
        await withClient(async ({ session, definition, start, children, can, asked }) => {
            const parent = await session({ kind: "dedicated", profileId: "p" });
            const id = await definition(parent);
            const request = { operationId: "start-1" };
            const error = await refusal(start(parent, id, request));
            expect(error).toMatchObject({ code: CODE, status: 422, message: TEXT, details: { scriptNodes: ["check"] } });
            expect(await children(parent)).toBe(0);
            expect(asked).toEqual([null]);

            can.current = () => true;
            const started = await start(parent, id, request);
            expect(started.replayed).toBe(false);
            // A repeated request keeps its answer, whatever the sandbox can do now.
            can.current = () => false;
            expect(await start(parent, id, request)).toMatchObject({ workflowId: started.workflowId, runId: started.runId, replayed: true });
            expect((await refusal(start(parent, id, { runAgainOf: started.workflowId }))).code).toBe(CODE);
            expect(await children(parent)).toBe(1);
        });
    });

    it("a session on the Worker and a Workflow without scripts ask no provider", async () => {
        await withClient(async ({ session, definition, start, asked }) => {
            const worker = await session();
            expect((await start(worker, await definition(worker))).runId).toBeTruthy();
            const sandboxed = await session({ kind: "dedicated", profileId: "p" });
            expect((await start(sandboxed, await definition(sandboxed, WAIT))).runId).toBeTruthy();
            expect(asked).toEqual([]);
        });
    });

    it("a Shared sandbox counts as it runs now, a Dedicated one as a new one starts", async () => {
        await withClient(async ({ catalog, session, definition, start, can, asked, providerId }) => {
            const { sandbox } = await catalog.reserveSharedToolsSandbox({ requestKey: "shared", owner: OWNER, name: "team", inputHash: "shared", providerId, profileId: "p", profileRevision: "r1" });
            await catalog.completeSharedToolsSandboxRetention({ sandboxId: sandbox.sandboxId, workspaceRef: "ws", workspaceRevision: "w1" });
            const running = async sessionId => {
                const { lifetimeId } = await catalog.requireSessionSandboxBinding(sessionId);
                const { binding } = await catalog.beginToolsSandboxAcquire({ sessionId, lifetimeId, role: "agent", ownerId: "worker" });
                return binding.allocationId;
            };
            const shared = await session({ kind: "shared", sandboxId: sandbox.sandboxId });
            const dedicated = await session({ kind: "dedicated", profileId: "p" });
            const allocationId = await running(shared);
            await running(dedicated);

            can.current = () => true;
            expect((await refusal(start(shared, await definition(shared), { workspace: null }))).code).toBe(CODE);
            expect((await start(dedicated, await definition(dedicated))).runId).toBeTruthy();
            expect(asked).toEqual([allocationId, null]);
        });
    });

    it("a Start that was interrupted after its claim is checked again, and a re-run too", async () => {
        await withClient(async ({ catalog, host, session, definition, children, can }) => {
            const parent = await session({ kind: "dedicated", profileId: "p" });
            const definitionId = await definition(parent);
            can.current = () => true;
            const request = { ownerSessionId: parent, definition: { definitionId }, inputs: {}, actor: ACTOR, owner: OWNER, operationId: "interrupted" };
            const broken = Object.create(host.store, { createDefinition: { value: async () => { throw new Error("connection lost"); } } });
            expect((await refusal(startSessionWorkflowDefinition({ ...host, store: broken }, request))).message).toBe("connection lost");
            expect(await children(parent)).toBe(1);
            can.current = () => false;
            expect((await refusal(startSessionWorkflowDefinition(host, request))).message).toBe(TEXT);
            can.current = () => true;
            const { workflowId, runId, replayed } = await startSessionWorkflowDefinition(host, request);
            expect({ replayed, runs: await children(parent) }).toEqual({ replayed: false, runs: 1 });

            // The script failed once. A person gives its result and wants to go on from there.
            const visit = nodeExecutionIdFor(runId, "root", "check", 1);
            await host.store.beginRun(runId, { sessionId: workflowId }, { deadlineSeconds: 120 });
            await host.store.enterNode({ runId, nodeExecutionId: visit, scopeId: "root", nodeId: "check", ordinal: 1, nodeType: "script",
                predecessorId: null, arrivalRoute: null, inputText: "{}", kvRevision: 1, waitSeconds: null, immediate: null });
            await host.store.completeNode(visit, { outcome: "failure", resultKind: "runtime_error", valueText: '{"code":"failure","message":"no"}', winner: "effect" });
            await catalog.pool.query(`UPDATE "${getEnv().cmsSchema}".workflow_runs SET status = 'failed', finished_at = now() WHERE run_id = $1`, [runId]);
            const rerun = operationId => startSessionWorkflowDefinition(host, { ...request, operationId,
                rerunFrom: { workflowId, executionId: visit, mode: "supply", result: { outcome: "done", output: {} }, note: "checked by hand" } });
            can.current = () => false;
            expect((await refusal(rerun("again"))).message).toBe(TEXT);
            expect(await children(parent)).toBe(1);
            can.current = () => true;
            expect((await rerun("again")).rerun).toMatchObject({ ofWorkflowId: workflowId, mode: "supply" });
        });
    });

    it("an existing Workflow with a sandbox: publish_and_start and start are refused, and the draft stays a draft", async () => {
        await withClient(async ({ mgmt, host, session, can }) => {
            const parent = await session({ kind: "dedicated", profileId: "p" });
            const workflowSessionId = randomUUID();
            const created = await createWorkflow(host, { workflowSessionId, parentSessionId: parent, owner: OWNER, yaml: SCRIPT, actor: ACTOR, operationId: "create" });
            const definitionHash = created.receipt.yamlSha256;
            const command = operation => applyWorkflowUpdate(host, workflowSessionId, { operation, expectedRevision: 1, definitionHash, inputs: {} }, { actor: ACTOR, operationId: `op-${operation}` });
            expect((await refusal(command("publish_and_start"))).message).toBe(TEXT);
            expect((await host.store.readDefinition(workflowSessionId)).state).toBe("draft");
            await command("publish");
            const person = await refusal(mgmt.updateWorkflow(workflowSessionId, { operation: "start", definition_hash: definitionHash, inputs: {}, operation_id: "person" }, { principal: OWNER }));
            expect(person).toMatchObject({ code: CODE, status: 422, message: TEXT });
            can.current = () => true;
            const { receipt } = await command("start");
            can.current = () => false;
            expect(await command("start")).toMatchObject({ replayed: true, receipt: { run: { runId: receipt.run.runId } } });
        });
    });

    it("the agent's tools give the same answer, and a Start goes on if the provider does not answer", async () => {
        await withClient(async ({ host, session, definition, start, children, can }) => {
            const parent = await session({ kind: "dedicated", profileId: "p" });
            const spawned = JSON.parse(await spawnWorkflowFromTool({ yaml: SCRIPT, key: "a", state: "published", start: true, inputs: {} }, { toolCallId: "call-1" },
                { parentSessionId: parent, enabled: () => true, resolveOwner: async () => OWNER, captureToolBinding: async () => null, workflowHost: async () => host }));
            expect(spawned.error).toMatchObject({ code: CODE, message: TEXT });
            // The definition is saved. Only its start is refused.
            const [{ definitionId }] = await host.store.sessionDefinitions.listDefinitions(parent);
            const tool = JSON.parse(await workflowDefinitionFromTool({ operation: "start", definition_id: definitionId, inputs: {} },
                { callerSessionId: parent, host, toolCallId: "call-2", owner: OWNER, binding: async () => null }));
            expect(tool.error).toMatchObject({ code: CODE, message: TEXT });
            expect(await children(parent)).toBe(0);

            // The provider does not answer: the script step says what is wrong when it runs, as before.
            can.current = () => { throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "down" }); };
            expect((await start(parent, definitionId)).runId).toBeTruthy();
        });
    });
});
