/**
 * "Tool sandboxes" (feature flag sessions.tools_sandbox) and a running Workflow, end to end: a real worker (PostgreSQL,
 * Duroxide and the Copilot CLI) with the model scripted. The flag adds and removes the tools that manage sandboxes: a
 * management agent has them, and so have the scripts of its Workflows. A restart changes a sandbox's channel. A Workflow
 * compares only the tools that it calls, so neither may pause it (tool_changed, issue 580). A script that calls one of the
 * management tools itself does pause when the flag goes off. The scripts here run in a Worker session: a sandboxed session
 * refuses script steps.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { defineTool } from "@github/copilot-sdk";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { computeToolsSandboxInputHash } from "../../src/tools-sandbox.ts";
import { createWorkflow } from "../../src/workflow/service.ts";
import { declareToolRows } from "../helpers/tool-rows-src.js";

// Every deployment tool has an identity row.
declareToolRows("note", "change");

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;
const FLAG = "sessions.tools_sandbox";
const OWNER = { provider: "test", subject: "flag-workflow-owner", email: null, displayName: null };
const WORKSPACE = { root: "work", folder: "task" };
const MANAGE = "list_tools_sandboxes";
const ENDED = ["completed", "failed", "cancelled", "stopped", "paused"];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Run a Workflow of one person. Each agent step makes the calls of `agents[step]`, then finishes. A call is [tool, arguments,
 * what changes before it]. The worker's own tool "note" writes a line, and its tool "change" makes `change` for a script.
 * A sandboxed session has neither of them. With `deploymentDefault`, the person never turned the flag on.
 */
async function runWorkflow({ sandbox = null, deploymentDefault = null, states, agents = {}, change }, check) {
    const env = getEnv();
    const folder = join(env.baseDir, WORKSPACE.folder);
    mkdirSync(folder, { recursive: true });
    const notes = [], answers = [], offered = [];
    let context;
    const tools = [
        defineTool("note", { description: "Write one line.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
            handler: async ({ text }) => { notes.push(text); return "written"; } }),
        defineTool("change", { description: "Change the deployment.", parameters: { type: "object", properties: {} },
            handler: async () => { await change(context); return "changed"; } }),
    ];
    const respond = async (body, position) => {
        const names = (body.tools ?? []).map(tool => tool.function?.name);
        if (!names.includes("complete_workflow_node")) return { content: "ok" };
        const text = body.messages.map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
        const visit = [...text.matchAll(/nodeExecutionId\\*":\\*"(nx-[0-9a-f]+)/g)].at(-1)?.[1];
        const calls = agents[[...text.matchAll(/stateId\\*":\\*"([a-z0-9]+)/g)].at(-1)?.[1]];
        if (position.step === 0) offered.push(names);
        else answers.push(...position.toolResults);
        const call = calls[position.step];
        await call?.[2]?.(context);
        if (call) return { tools: [{ name: call[0], args: call[1] ?? {} }] };
        return position.step === calls.length
            ? { tools: [{ name: "complete_workflow_node", args: { outcome: "next", output: null, operation_id: `op-${visit}`, node_execution_id: visit } }] }
            : { content: "Done." };
    };
    const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:task": folder } });
    // The sandbox process of the tests has no shell. A shell call counts there, so a count that begins again is a new start.
    const acquire = provider.acquire.bind(provider);
    provider.acquire = async (request) => {
        const handle = await acquire(request);
        const invoke = async (call, signal) => {
            const counted = { ...call, name: "append_counter", arguments: { tag: call.arguments.command } };
            const ref = { ...call.ref, inputHash: computeToolsSandboxInputHash(counted.name, counted.arguments) };
            return { ...await handle.sandbox.invoke({ ...counted, ref }, signal), ref: call.ref };
        };
        return { ...handle, sandbox: { ...handle.sandbox, invoke } };
    };
    const workspaceProvider = {
        listRoots: async () => [{ name: WORKSPACE.root, path: env.baseDir }],
        ensureAttached: async () => ({ ok: true, path: folder, revision: 1 }),
        release: async () => {},
        describeForSandbox: async ({ target }) => ({ ok: true, workspace: {
            workspaceRef: `ws:${target.sandboxId}`, revision: "r1",
            folders: [{ name: "work", sourceRef: "src:task", checkoutRef: `chk:${target.sandboxId}`, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        } }),
    };
    const both = { toolsSandboxProviders: [provider], workspaceProvider };
    try {
        await withScriptedModel(env, { respond, tools, worker: { ...both, workflowScripts: { enabled: true } }, client: both }, async ({ client, worker, qualifiedModel }) => {
            const catalog = worker._catalog;
            const store = catalog.workflowStore();
            /** The person sets the flag, as in the portal, and the worker reads it. */
            const setFlag = async (enabled) => {
                expect(worker._featureFlags.resolve(FLAG, OWNER, { fallback: enabled }).enabled).toBe(!enabled);
                await catalog.pool.query(`SELECT "${env.cmsSchema}".cms_register_user($1, $2, NULL, NULL)`, [OWNER.provider, OWNER.subject]);
                const viewer = { principal: OWNER, isAdmin: false };
                const { flags } = await catalog.features.read(viewer, "user");
                await catalog.features.mutate(viewer, "user", { featureKey: FLAG, enabled, requestId: randomUUID(),
                    expectedRevision: flags.find(flag => flag.featureKey === FLAG).revision }, false);
                await worker._featureFlags.pollRevisionsAndRefresh();
                expect(worker._featureFlags.resolve(FLAG, OWNER, { fallback: !enabled }).enabled).toBe(enabled);
            };
            /** Every sandbox that runs now gets a new start, as after a restart of its pod. */
            const restartSandboxes = async () => {
                const { rows } = await catalog.pool.query(`SELECT allocation_id AS id FROM "${env.cmsSchema}".tools_sandboxes WHERE allocation_id IS NOT NULL`);
                for (const { id } of rows) await provider.simulateChannelRestart(id, { confirmPriorStartsExited: true });
                return rows.length;
            };
            context = { setFlag, restartSandboxes };
            if (deploymentDefault) await catalog.setToolsSandboxDefault({ scope: "deployment", selection: deploymentDefault });
            else await setFlag(true);
            const parent = await client.createSession({ owner: OWNER, model: qualifiedModel, workspace: WORKSPACE, agentId: "agent-manager",
                ...(sandbox ? { toolsSandbox: sandbox } : { toolNames: ["note", "change"] }) });
            expect(await parent.sendAndWait("Get ready.", 60_000)).toBe("ok");
            const binding = await worker.sessionManager.captureWorkflowToolBinding(parent.sessionId);
            expect(binding.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([...(sandbox ? ["store_fact", "bash"] : ["note", "change"]), ...(deploymentDefault ? [] : [MANAGE])]));

            const workflowSessionId = randomUUID();
            const yaml = JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "flag", version: "1.0.0" }, initial: Object.keys(states)[0],
                states: { ...states, done: { type: "terminal", outcome: "succeeded" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } });
            const created = await createWorkflow({ catalog, store, duroxideClient: client._getDuroxideClient(),
                describeAgentTools: (...args) => worker.sessionManager.describeWorkflowAgentTools(...args) }, {
                workflowSessionId, parentSessionId: parent.sessionId, binding, yaml, publish: true, actor: { kind: "agent", sessionId: parent.sessionId },
                operationId: "create", notifyParent: true, start: { inputs: {} }, workspace: { workspace: WORKSPACE, defaults: null },
            });
            expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
            let run;
            for (const end = Date.now() + 150_000; Date.now() < end && !ENDED.includes(run?.status); await pause(200)) run = await store.readRun(created.receipt.run.runId);
            const nodes = await store.listNodeExecutions(run.runId);
            const seen = JSON.stringify({ run: { status: run.status, output: run.terminalOutput, pause: run.toolPause }, notes, answers, nodes }).slice(0, 6_000);
            await check({ run, nodes, notes, answers, offered, seen, catalog, parentId: parent.sessionId });
        });
    } finally {
        await provider.shutdownAll();
    }
}

const agent = next => ({ type: "agent", invoke: { prompt: "Do your calls." }, timeoutSeconds: 120, outcomes: ["next"], transition: { next: { next, failure: "failed" } } });
const script = (source, next) => ({ type: "script", source: `${source}\nawait setResult("next", null);`, transition: { next: { next, failure: "failed" } } });
const note = text => `await callTool("note", { text: "${text}" });`;

const finished = ({ run, nodes, seen }) => {
    expect(run, seen).toMatchObject({ status: "completed", terminalOutcome: "succeeded" });
    expect(run.toolPause ?? null, seen).toBeNull();
    expect(nodes.filter(node => node.winner === "tool_changed" || node.toolChange), seen).toEqual([]);
    expect(run.toolAudit ?? []).toEqual([]);
};

describe("the flag for tool sandboxes and a running Workflow", () => {
    it("a Worker session: off and on again pause neither a script nor an agent step that calls an unchanged tool", { timeout: TIMEOUT }, () => runWorkflow({
        states: {
            first: script(`${note("first")} await callTool("change", {}); ${note("first, off")}`, "second"),
            second: script(note("second, off"), "ask"),
            ask: agent("third"),
            third: script(note("third, on"), "again"),
            again: agent("done"),
        },
        agents: {
            ask: [["note", { text: "ask, off" }], ["note", { text: "ask, on" }, ({ setFlag }) => setFlag(true)]],
            again: [["note", { text: "again, on" }]],
        },
        change: ({ setFlag }) => setFlag(false),
    }, (result) => {
        finished(result);
        expect(result.notes).toEqual(["first", "first, off", "second, off", "ask, off", "ask, on", "third, on", "again, on"]);
        expect(result.offered).toHaveLength(2);
        expect(result.offered.flat(), "an agent step has no tool that manages sandboxes").not.toContain(MANAGE);
    }));

    it("a sandboxed session: off, on again and a restart of the sandbox pause no agent step, and its shell still runs there", { timeout: TIMEOUT }, () => {
        const shell = tag => ["bash", { command: tag, description: "Count" }];
        const fact = key => ["store_fact", { key, value: "kept" }];
        const changeTo = enabled => async ({ setFlag, restartSandboxes }) => {
            await setFlag(enabled);
            expect(await restartSandboxes()).toBeGreaterThan(0);
        };
        return runWorkflow({
            sandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            states: { ask: agent("again"), again: agent("done") },
            agents: {
                ask: [fact("ask/on"), shell("ask-1"), [...shell("ask-2"), changeTo(false)], shell("ask-3"), fact("ask/off")],
                again: [fact("again/off"), shell("again-1"), [...shell("again-2"), changeTo(true)], shell("again-3"), fact("again/on")],
            },
        }, (result) => {
            finished(result);
            const counts = result.answers.flatMap(answer => /"count":1/.test(answer) ? [answer.match(/(ask|again)-\d/)[0]]
                : /This call did not start, so nothing of it ran/.test(answer) ? ["restarted"] : []);
            expect(counts, result.seen).toEqual(["ask-1", "restarted", "ask-3", "again-1", "restarted", "again-3"]);
            expect(result.answers.filter(answer => /(ask|again)\/(on|off)/.test(answer)), result.seen).toHaveLength(4);
        });
    });

    it("the deployment default is a sandbox, and the person never turned the flag on: the Workflow and its agent steps run on the Worker", { timeout: TIMEOUT }, () => runWorkflow({
        deploymentDefault: { kind: "dedicated", profileId: "proc-runtime24" },
        states: { first: script(note("script"), "ask"), ask: agent("done") },
        agents: { ask: [["note", { text: "agent step" }]] },
    }, async (result) => {
        finished(result);
        expect(result.notes).toEqual(["script", "agent step"]);
        const { rows } = await result.catalog.pool.query(`SELECT session_id AS id FROM "${getEnv().cmsSchema}".sessions`);
        // The session of the person, the one of the Workflow, and the one of the agent step.
        expect(rows.length, result.seen).toBeGreaterThanOrEqual(3);
        for (const { id } of rows) expect((await result.catalog.requireSessionSandboxBinding(id)).kind, id).toBe("null");
    }));

    const useIt = `await callTool("${MANAGE}", {});`;
    it("a script that itself calls a tool that manages sandboxes pauses when the flag is off, and the parent reads which tool is gone", { timeout: TIMEOUT }, () => runWorkflow({
        states: { first: script(`${useIt} await callTool("change", {});`, "use"), use: script(`${useIt} ${note("not reached")}`, "done") },
        change: ({ setFlag }) => setFlag(false),
    }, async ({ run, nodes, notes, seen, catalog, parentId }) => {
        expect(run, seen).toMatchObject({ status: "paused", toolPause: { reason: "tool_changed", stateId: "use" } });
        expect(notes).toEqual([]);
        expect(nodes.find(node => node.winner === "tool_changed").toolChange.changes[0]).toMatchObject({ tool: MANAGE, kind: "removed", steps: ["use", "first"], current: null });
        let told;
        for (const end = Date.now() + 30_000; Date.now() < end && !told; await pause(200)) {
            told = (await catalog.getSessionEvents(parentId, 0, 1_000)).map(event => event.data?.content)
                .find(content => typeof content === "string" && content.includes("type=tools_changed"));
        }
        expect(told, seen).toMatch(new RegExp(`state=use[\\s\\S]*A tool changed\\.[\\s\\S]*"removed":\\["${MANAGE}"`));
    }));
});
