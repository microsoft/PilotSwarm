/**
 * After its report, a Workflow agent step starts no command in the sandbox of its session, and its background commands end.
 * The sandbox starts slowly, so a call of the report's own message still waits for it when the report is recorded. A real
 * worker (PostgreSQL, Duroxide and the Copilot CLI) with the model scripted. The command itself is not real: the test only
 * sees that it starts and that somebody ends it.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PilotSwarmClient, PilotSwarmWorker } from "../helpers/local-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createWorkflow } from "../../src/workflow/service.ts";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "step-report-owner", email: null, displayName: null };
const START_MS = 3_000;
const REPLY = "The answer is zebra-42.";
const yaml = JSON.stringify({
    apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "step-report", version: "1.0.0" }, initial: "work",
    states: {
        work: { type: "agent", invoke: { prompt: "Do the task." }, session: "continue", timeoutSeconds: 100,
            transition: { next: { again: "work", finish: "done", failure: "failed" } } },
        done: { type: "terminal", outcome: "succeeded", output: "${input}" },
        failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" },
    },
});
const textOf = message => typeof message?.content === "string" ? message.content : (message?.content ?? []).map(part => part?.text ?? "").join("");

it.each([
    ["ordered together with its report never starts", true, []],
    ["started before its report has ended when the next cycle starts", false, ["command started", "command ended"]],
])("a background command that a step %s, and the next cycle knows the reply", { timeout: 150_000 }, async (_name, together, expected) => {
    const env = getEnv();
    const folder = join(env.baseDir, "task");
    mkdirSync(folder, { recursive: true });
    const steps = [];
    const visits = [];
    let recalled = false;
    const model = await startScriptedModel({ respond: (request, position) => {
        if (!(request.tools ?? []).some(tool => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
        const visit = [...request.messages.map(textOf).join("\n").matchAll(/WORKFLOW NODE INVOCATION[\s\S]*?"nodeExecutionId":"(nx-[0-9a-f]+)"/g)].at(-1)?.[1];
        if (visit && visits.at(-1) !== visit) { visits.push(visit); steps.push(`cycle ${visits.length}`); }
        if (visits.length === 2) recalled = request.messages.some(message => message.role === "assistant" && textOf(message).includes(REPLY));
        const report = { name: "complete_workflow_node", args: { outcome: visits.length === 1 ? "again" : "finish", output: null, operation_id: `op-${visits.length}`, node_execution_id: visit } };
        const serve = { name: "bash", args: { command: "serve", description: "a dev server" } };
        const plan = visits.length === 2 ? [[report]] : together ? [[report, serve]] : [[serve], [report]];
        return plan[position.step] ? { tools: plan[position.step] } : { content: REPLY };
    } });
    const processes = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:folder": folder } });
    const ended = new Set();
    const sandboxes = Object.assign(Object.create(processes), { acquire: async request => {
        if ((request.intent ?? "invoke") === "invoke") await new Promise(resolve => setTimeout(resolve, START_MS));
        const handle = await processes.acquire(request);
        const result = { textResultForLlm: "started", resultType: "success" };
        return { ...handle, sandbox: { ...handle.sandbox,
            invoke: async call => { steps.push("command started"); return { callId: call.callId, ref: call.ref, jobTreeState: "running", exitCode: 0, result }; },
            cancel: async ref => { ended.add(ref.callId); steps.push("command ended"); },
            lookup: async ref => ({ status: "completed", outcome: { callId: ref.callId, ref, jobTreeState: ended.has(ref.callId) ? "exited" : "running", exitCode: 0, result } }),
        } };
    } });
    const workspaceProvider = {
        listRoots: async () => [{ name: "work", path: env.baseDir }],
        ensureAttached: async () => ({ ok: true, path: folder, revision: 1 }),
        release: async () => {},
        describeForSandbox: async ({ target }) => ({ ok: true, workspace: { workspaceRef: `ws:${target.sandboxId}`, revision: "r1",
            folders: [{ name: "work", sourceRef: "src:folder", checkoutRef: `chk:${target.sandboxId}`, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" } } }),
    };
    const both = { store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema,
        modelProvidersPath: await registerScriptedProvider(env, model.baseUrl), toolsSandboxProviders: [sandboxes], workspaceProvider };
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const client = new PilotSwarmClient(both);
    await client.start();
    const worker = new PilotSwarmWorker({ ...both, sessionStateDir: env.sessionStateDir, workerNodeId: "step-report", disableManagementAgents: true, logLevel: "error" });
    await worker.start();
    try {
        const parentSessionId = randomUUID();
        await catalog.createSession(parentSessionId, { owner: OWNER, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: { providerId: processes.id, profileId: "proc-runtime24", profileRevision: "r1" } });
        const store = catalog.workflowStore();
        const created = await createWorkflow({ catalog, store, duroxideClient: client._getDuroxideClient() }, { workflowSessionId: randomUUID(), parentSessionId, yaml,
            actor: { kind: "system", name: "step-report-test" }, operationId: "create", publish: true, start: { inputs: {} }, notifyParent: false,
            workspace: { workspace: { root: "work", folder: "task" }, defaults: null } });
        const { runId } = created.receipt.run;
        await vi.waitFor(async () => expect((await store.readRun(runId)).status).toBe("completed"), { timeout: 120_000, interval: 200 });
        expect(steps).toEqual(["cycle 1", ...expected, "cycle 2"]);
        expect(recalled).toBe(true);
    } finally {
        await worker.stop();
        await client.stop();
        await catalog.close();
        await model.close();
        await processes.shutdownAll();
    }
});
