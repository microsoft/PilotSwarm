/**
 * A Workflow agent step in a sandbox whose folder the workspace provider refuses for good, end to end: a real worker
 * (PostgreSQL, Duroxide and the Copilot CLI) with the model scripted. The refusal comes before the turn starts, and
 * nobody sends the step's task again. So the step fails at once, and the run says why. An ordinary chat gets the refusal
 * as its answer and waits for the person.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PilotSwarmClient, PilotSwarmWorker } from "../helpers/local-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createWorkflow } from "../../src/workflow/service.ts";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "step-folder-owner", email: null, displayName: null };
const ACTOR = { kind: "system", name: "tools-sandbox-agent-step-folder-test" };
const ENDED = ["completed", "failed", "cancelled", "stopped"];
const WORKSPACE = { root: "work", folder: "task" };
const REFUSAL = { code: "WORKSPACE_FORBIDDEN", message: "Your account cannot use this folder." };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const yamlOf = session => JSON.stringify({
    apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "step-folder", version: "1.0.0" }, initial: "work",
    states: {
        work: { type: "agent", invoke: { prompt: "Do the task." }, session, timeoutSeconds: 200,
            transition: { next: { again: "work", finish: "done", failure: "failed" } } },
        done: { type: "terminal", outcome: "succeeded", output: "${input}" },
        failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" },
    },
});

async function until(label, check, timeoutMs, evidence = async () => null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const found = await check();
        if (found) return found;
        await pause(200);
    }
    throw new Error(`not reached: ${label}: ${JSON.stringify(await evidence()).slice(0, 4_000)}`);
}
const textOf = message => typeof message?.content === "string" ? message.content : (message?.content ?? []).map(part => part?.text ?? "").join("");

/** A worker with a sandbox provider and one folder, which `state.refuse` makes forbidden. */
async function withWorker(body) {
    const env = getEnv();
    const folder = join(env.baseDir, WORKSPACE.folder);
    mkdirSync(folder, { recursive: true });
    const state = { refuse: false, refuseAfterCycle1: false, visits: [] };
    const model = await startScriptedModel({ respond: (request, position) => {
        if (!(request.tools ?? []).some(tool => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
        const visit = [...request.messages.map(textOf).join("\n").matchAll(/WORKFLOW NODE INVOCATION[\s\S]*?"nodeExecutionId":"(nx-[0-9a-f]+)"/g)].at(-1)?.[1];
        if (visit && state.visits.at(-1) !== visit) state.visits.push(visit);
        if (position.step > 0) return { content: "Done." };
        const again = state.refuseAfterCycle1 && state.visits.length === 1;
        if (again) state.refuse = true;
        return { tools: [{ name: "complete_workflow_node",
            args: { outcome: again ? "again" : "finish", output: null, operation_id: `op-${state.visits.length}`, node_execution_id: visit } }] };
    } });
    const sandboxes = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:folder": folder } });
    const workspaceProvider = {
        listRoots: async () => [{ name: "work", path: env.baseDir }],
        ensureAttached: async () => ({ ok: true, path: folder, revision: 1 }),
        release: async () => {},
        describeForSandbox: async ({ target }) => state.refuse ? { ok: false, retryable: false, ...REFUSAL } : { ok: true, workspace: {
            workspaceRef: `ws:${target.sandboxId}`, revision: "r1",
            folders: [{ name: "work", sourceRef: "src:folder", checkoutRef: `chk:${target.sandboxId}`, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        } },
    };
    const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const names = { store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, modelProvidersPath };
    const both = { toolsSandboxProviders: [sandboxes], workspaceProvider };
    const client = new PilotSwarmClient({ ...names, ...both });
    await client.start();
    const worker = new PilotSwarmWorker({ ...names, ...both, sessionStateDir: env.sessionStateDir, workerNodeId: "step-folder-a",
        disableManagementAgents: true, logLevel: "error" });
    await worker.start();
    const pool = new pg.Pool({ connectionString: env.store, max: 1 });
    try {
        const eventsOf = async (session, types) => (await catalog.getSessionEvents(session, 0, 1_000, types)).map(event => ({ type: event.eventType, data: event.data }));
        await body({ state, catalog, client, pool, schema: env.cmsSchema, eventsOf });
    } finally {
        await worker.stop();
        await client.stop();
        await pool.end();
        await catalog.close();
        await model.close();
        await sandboxes.shutdownAll();
    }
}

const SANDBOX = { toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
    resolvedToolsSandboxProfile: { providerId: "supervised-process", profileId: "proc-runtime24", profileRevision: "r1" } };

describe("a sandbox folder that is refused for good", () => {
    for (const [name, session, later] of [
        ["a later cycle of a step that continues its session", "continue", true],
        ["the first cycle of a step that continues its session", "continue", false],
        ["a step with a session of its own", "new", false],
    ]) it(`${name}: the step fails at once and says why`, { timeout: 180_000 }, () => withWorker(async ({ state, catalog, client, pool, schema, eventsOf }) => {
        const store = catalog.workflowStore();
        const parentSessionId = randomUUID(), workflowSessionId = randomUUID();
        await catalog.createSession(parentSessionId, { owner: OWNER, ...SANDBOX });
        state.refuse = !later;
        state.refuseAfterCycle1 = later;
        const created = await createWorkflow({ catalog, store, duroxideClient: client._getDuroxideClient() }, { workflowSessionId, parentSessionId,
            yaml: yamlOf(session), actor: ACTOR, operationId: "create", publish: true, start: { inputs: {} }, notifyParent: false,
            workspace: { workspace: WORKSPACE, defaults: null } });
        expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
        const { runId } = created.receipt.run;
        const stepSession = async () => (await pool.query(
            `SELECT child_session_id AS id FROM "${schema}".workflow_agent_invocations WHERE run_id = $1 ORDER BY created_at DESC LIMIT 1`, [runId])).rows[0]?.id;
        const evidence = async () => ({ visits: state.visits, run: (await store.readRun(runId))?.status,
            events: (await eventsOf(await stepSession(), undefined)).map(event => [event.type, JSON.stringify(event.data).slice(0, 200)]).slice(-25) });

        // The time limit of the step is 200 s, so an end before that is the refusal's.
        const run = await until("the run ends", async () => {
            const current = await store.readRun(runId);
            return current && ENDED.includes(current.status) ? current : null;
        }, 90_000, evidence);
        expect(run, JSON.stringify(await evidence())).toMatchObject({ status: "failed", terminalOutcome: "failed" });
        const id = await stepSession();
        expect((await catalog.requireSessionSandboxBinding(id)).kind).toBe("dedicated");
        expect((await eventsOf(id, ["session.workspace_unavailable"])).map(event => event.data)).toEqual([expect.objectContaining(REFUSAL)]);
        const [failed] = await eventsOf(workflowSessionId, ["workflow.state_failed"]);
        expect(failed.data).toMatchObject({ stateId: "work", outcome: "execution_failed" });
        expect(failed.data.error).toContain(`Sandbox workspace refused (${REFUSAL.code}): ${REFUSAL.message}`);
        const said = await eventsOf(id, ["assistant.message"]);
        expect(said.map(event => event.data.content).filter(content => content.includes("refused")), "the refusal is no answer of the agent").toEqual([]);
        expect(state.visits, "the agent never ran without its folder").toHaveLength(later ? 1 : 0);
    }));

    it("an ordinary chat gets the refusal as its answer, and the next message runs once the folder is right", { timeout: 120_000 }, () => withWorker(async ({ state, client, eventsOf }) => {
        const chat = await client.createSession({ owner: OWNER, toolsSandbox: SANDBOX.toolsSandbox, workspace: WORKSPACE });
        state.refuse = true;
        expect(await chat.sendAndWait("hello", 60_000)).toMatch(/^Sandbox workspace refused \(WORKSPACE_FORBIDDEN\): Your account cannot use this folder\./);
        expect((await eventsOf(chat.sessionId, ["session.workspace_unavailable"]))[0].data).toMatchObject(REFUSAL);
        state.refuse = false;
        expect(await chat.sendAndWait("go on", 60_000)).toBe("ok");
    }));
});
