/**
 * Who else opens the folders of a Shared sandbox: the script of a Workflow, and a parent that is opened again for a spawn. The
 * sandbox has no other folders than its own, and starts in the part of the home that can be written. End to end on
 * PostgreSQL 16: real worker, portal runtime, repository service and Copilot CLI, with the model scripted.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { withScriptHost } from "../helpers/script-sandbox.mjs";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { registerActivities } from "../../src/session-proxy.ts";
import { ToolsSandboxProviderError } from "../../src/tools-sandbox.ts";
import { startSessionWorkflowTest } from "../../src/workflow/definition-test.ts";
import { createWorkflow } from "../../src/workflow/service.ts";
import { parseTestFixtures } from "../../src/workflow/test-mode.ts";

const getEnv = useSuiteEnv(import.meta.url);

const PREPARED = { prepared: "from the test", missing: expect.stringMatching(/not_granted/) };

/** An agent tests its Workflow with a prepared answer. `run`: that test, when it has ended. */
async function withWorkflowTest(sandboxOf, body) {
    const stack = await startScenarioStack(getEnv(), { respond: () => ({ content: "ok" }), wrapProvider: withScriptHost });
    try {
        const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: await sandboxOf(stack) });
        await stack.call("sendMessage", { sessionId, prompt: "Get ready." });
        await stack.waitForTurn(sessionId, 0, 60_000);
        await stack.call("saveSessionWorkflowDefinition", { sessionId, name: "work", operationId: randomUUID(),
            yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "work", version: "1.0.0" }, initial: "work", states: {
                work: { type: "script", source: `
                    const prepared = await callTool("bash", { command: "echo real", description: "Look" });
                    const missing = await callTool("not_granted", {}).catch(error => error.message);
                    await setResult("next", { prepared, missing });`, timeoutSeconds: 40, transition: { next: { next: "done", failure: "failed" } } },
                done: { type: "terminal", outcome: "succeeded", output: "${input}" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } }) });
        const { _catalog: catalog, sessionManager } = stack.worker;
        const store = catalog.workflowStore();
        const opened = vi.spyOn(sessionManager, "openWorkflowToolExecutor");
        const answers = [{ tool: "bash", state: "work", response: { kind: "success", value: "from the test" } }];
        const { runId, testId } = await startSessionWorkflowTest({ catalog, store, testMode: "on", duroxideClient: stack.portal.transport.client._getDuroxideClient(),
            describeAgentTools: (...args) => sessionManager.describeWorkflowAgentTools(...args) }, { ownerSessionId: sessionId, definition: { name: "work" }, inputs: {}, operationId: randomUUID(),
            fixtures: parseTestFixtures(answers),
            actor: { kind: "session", sessionId }, owner: async () => (await catalog.getSession(sessionId)).owner, binding: () => sessionManager.captureWorkflowToolBinding(sessionId) });
        const endOf = async (id) => {
            await expect.poll(async () => (await store.readRun(id))?.status, { timeout: 60_000, interval: 300 }).toMatch(/completed|failed|waiting/);
            return await store.readRun(id);
        };
        await body({ stack, catalog, store, opened, sessionId, testId, answers, endOf, run: await endOf(runId) });
    } finally {
        await stack.stop();
    }
}

describe("a session in a Shared sandbox", () => {
    it("its Workflow script and its cold parent have the folders of the sandbox too", { timeout: 240_000 }, async () => {
        const stack = await startScenarioStack(getEnv(), { respond: () => ({ content: "ok" }), wrapProvider: withScriptHost });
        try {
            const home = stack.aliceHomeDir;
            const start = stack.aliceSandboxDir;
            fs.mkdirSync(start, { recursive: true });
            fs.writeFileSync(path.join(start, "note.txt"), "from the start folder");
            const box = await stack.call("createToolsSandbox", { name: "home-box", profileId: "proc-runtime24", idempotencyKey: randomUUID() });
            const { sessionId: parent } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await stack.call("sendMessage", { sessionId: parent, prompt: "Get ready." });
            expect((await stack.waitForTurn(parent, 0, 60_000)).content).toBe("ok");
            const { sessionManager, _catalog: catalog } = stack.worker;
            const workspace = await sessionManager.captureWorkflowWorkspace(parent);
            expect(workspace, "a session hands on the names of its folders, never a path; a place is computed where it is used").toEqual({ workspace: null, defaults: null });
            const binding = await sessionManager.captureWorkflowToolBinding(parent);
            binding.workspace = workspace;
            const script = `
                const place = await callTool("bash", { command: "pwd", description: "Look" });
                const saved = await callTool("write_artifact", { filename: "note.txt", fromFile: place.stdout.trim() + "/note.txt" });
                await setResult("next", { place, saved });`;
            const created = await createWorkflow({ catalog, store: catalog.workflowStore(), duroxideClient: stack.portal.transport.client._getDuroxideClient(),
                describeAgentTools: (...args) => sessionManager.describeWorkflowAgentTools(...args) }, {
                workflowSessionId: randomUUID(), parentSessionId: parent, binding, workspace,
                yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "in-home", version: "1.0.0" }, initial: "work", states: {
                    work: { type: "script", source: script, transition: { next: { next: "done", failure: "failed" } } },
                    done: { type: "terminal", outcome: "succeeded", output: "${input}" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } }),
                publish: true, actor: { kind: "agent", sessionId: parent }, operationId: "create", notifyParent: false, start: { inputs: {} },
            });
            expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
            const run = () => catalog.workflowStore().readRun(created.receipt.run.runId);
            await expect.poll(async () => (await run())?.status, { timeout: 120_000, interval: 500 }).toMatch(/completed|failed/);
            const ended = await run();
            expect(ended.status, JSON.stringify(ended.terminalOutput)).toBe("completed");
            expect(ended.terminalOutput.place.stdout.trim()).toBe(start);
            expect(JSON.stringify(ended.terminalOutput.saved)).toMatch(/artifact:/);

            const handlers = new Map();
            registerActivities({ registerActivity: (name, handler) => handlers.set(name, handler) }, sessionManager, stack.worker.sessionStore,
                undefined, catalog, undefined, undefined, getEnv().cmsSchema, undefined, [], null, [], []);
            await sessionManager.dropWarmSession(parent);
            const opened = vi.spyOn(sessionManager, "getOrCreate");
            await handlers.get("captureSpawnToolsV1")({ traceInfo() {} }, { parentSessionId: parent, childConfig: { model: FIXTURE_QUALIFIED_MODEL }, agent: null,
                parentContext: { transcriptEpoch: 0, workspaceRevision: 1, turnIndex: 1 } });
            expect(opened.mock.calls[0][1].workspaceAttach).toMatchObject({ managedSandboxPinned: true, path: home });
        } finally {
            await stack.stop();
        }
    });

    it("a Workflow that a person starts has its folders too, and so has every session after its script started the pod", { timeout: 240_000 }, async () => {
        const pods = new Map();
        // A pod keeps the folders that it started with, and a command that names others is refused, as on a cluster.
        const wrapProvider = provider => {
            const scripts = withScriptHost(provider);
            return Object.assign(Object.create(scripts), { acquire: async request => {
                const { allocationId } = request.binding;
                const folders = request.workspace?.revision ?? "";
                if (request.intent !== "reconcile") {
                    if (!pods.has(allocationId)) pods.set(allocationId, { folders, startedBy: request.member.sessionId });
                    if (pods.get(allocationId).folders !== folders) throw new ToolsSandboxProviderError({ code: "WORKSPACE_UNAVAILABLE", retryable: true, message: "The folders of this session changed." });
                }
                return await scripts.acquire(request);
            } });
        };
        const stack = await startScenarioStack(getEnv(), { wrapProvider, respond: ({ messages = [] }, { step, toolResults }) => {
            if (!String(messages.findLast(({ role }) => role === "user")?.content).includes("Look")) return { content: "ok" };
            return step === 0 ? { tools: [{ name: "bash", args: { command: "cat total.txt", description: "Look" } }] } : { content: `READ ${toolResults.join(" ")}` };
        } });
        try {
            const box = await stack.call("createToolsSandbox", { name: "team-box", profileId: "proc-runtime24", idempotencyKey: randomUUID(), workspace: { root: "git", folder: "app" } });
            fs.writeFileSync(path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app", "total.txt"), "from the folder");
            const chats = [];
            for (const _ of [1, 2]) {
                const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
                await stack.call("sendMessage", { sessionId, prompt: "Get ready." });
                chats.push({ sessionId, seen: await stack.waitForTurn(sessionId, 0, 60_000) });
            }
            expect(pods.size, "no command ran yet, so there is no pod").toBe(0);

            const [{ sessionId: ownerSessionId }] = chats;
            const save = (name, initial, states) => stack.call("saveSessionWorkflowDefinition", { sessionId: ownerSessionId, name, operationId: randomUUID(),
                yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name, version: "1.0.0" }, initial,
                    states: { ...states, done: { type: "terminal", outcome: "succeeded" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } }) });
            const work = { type: "script", source: 'await setResult("next", null);', timeoutSeconds: 40, transition: { next: { next: "done", failure: "failed" } } };
            await save("inner", "work", { work });
            await save("outer", "work", { work: { ...work, transition: { next: { next: "child", failure: "failed" } } },
                child: { type: "spawn", definition: "inner", inputs: {}, transition: { next: { started: "ends", failure: "failed" } } },
                ends: { type: "messaging", mode: "receive", contract: "WorkflowEnded@1", wait: { seconds: 60 }, transition: { next: { received: "done", elapsed: "failed", failure: "failed" } } } });
            const { _catalog: catalog, sessionManager } = stack.worker;
            const store = catalog.workflowStore();
            const succeeds = async runId => {
                await expect.poll(async () => (await store.readRun(runId))?.status, { timeout: 90_000, interval: 300 }).toMatch(/completed|failed|cancelled/);
                const { status, terminalOutput } = await store.readRun(runId);
                expect(status, JSON.stringify(terminalOutput)).toBe("completed");
            };
            const outer = await stack.call("startSessionWorkflowDefinition", { sessionId: ownerSessionId, name: "outer", notifyParent: false, operationId: randomUUID() });
            await succeeds(outer.runId);
            expect([...pods.values()]).toEqual([{ folders: expect.stringMatching(/./), startedBy: outer.workflowId }]);
            const { rows: [run] } = await catalog.pool.query(`SELECT run_id FROM "${getEnv().cmsSchema}".workflow_runs r JOIN "${getEnv().cmsSchema}".sessions s
                ON s.session_id = r.workflow_session_id WHERE s.parent_session_id = $1`, [outer.workflowId]);
            await succeeds(run.run_id);
            const test = await startSessionWorkflowTest({ catalog, store, testMode: "on", duroxideClient: stack.portal.transport.client._getDuroxideClient(),
                describeAgentTools: (...args) => sessionManager.describeWorkflowAgentTools(...args) }, { ownerSessionId, definition: { name: "inner" }, inputs: {}, fixtures: [], operationId: randomUUID(),
                actor: { kind: "session", sessionId: ownerSessionId }, owner: async () => (await catalog.getSession(ownerSessionId)).owner, binding: async () => null });
            await succeeds(test.runId);

            for (const { sessionId, seen } of chats) {
                await stack.call("sendMessage", { sessionId, prompt: "Look at the file." });
                expect((await stack.waitForTurn(sessionId, seen.maxSeq, 60_000)).content).toMatch(/^READ .*from the folder/);
            }
            expect(pods.size, "all of them used the pod that the script started").toBe(1);
        } finally {
            await stack.stop();
        }
    });

    it("a step begins only when the commands of the step before have ended, also when their end takes a while", { timeout: 240_000 }, async () => {
        const slow = { on: false };
        const later = ms => new Promise(resolve => setTimeout(resolve, ms));
        const stack = await startScenarioStack(getEnv(), { wrapProvider: withScriptHost,
            beforeLookup: async ({ callId }) => { if (slow.on && !callId.startsWith("wfs:")) await later(800); },
            respond: ({ messages = [], tools = [] }, { step }) => {
                if (!tools.some(tool => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
                const visit = [...JSON.stringify(messages).matchAll(/nodeExecutionId[\\\\]*":[\\\\]*"(nx-[0-9a-f]+)/g)].at(-1)[1];
                if (step === 0) return { tools: [{ name: "bash", args: { command: "sleep 60", mode: "async", shellId: "server", description: "Serve" } }] };
                if (step > 1) return { content: "Reported." };
                slow.on = true;
                return { tools: [{ name: "complete_workflow_node", args: { outcome: "next", output: null, operation_id: `op-${visit}`, node_execution_id: visit } }] };
            } });
        try {
            const box = await stack.call("createToolsSandbox", { name: "team-box", profileId: "proc-runtime24", idempotencyKey: randomUUID(), workspace: { root: "git", folder: "app" } });
            const { sessionId: parent } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await stack.call("sendMessage", { sessionId: parent, prompt: "Get ready." });
            await stack.waitForTurn(parent, 0, 60_000);
            const { sessionManager, _catalog: catalog } = stack.worker;
            const binding = await sessionManager.captureWorkflowToolBinding(parent);
            binding.workspace = await sessionManager.captureWorkflowWorkspace(parent);
            const store = catalog.workflowStore();
            const created = await createWorkflow({ catalog, store, duroxideClient: stack.portal.transport.client._getDuroxideClient(),
                describeAgentTools: (...args) => sessionManager.describeWorkflowAgentTools(...args) }, {
                workflowSessionId: randomUUID(), parentSessionId: parent, binding, workspace: binding.workspace,
                yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "two-steps", version: "1.0.0" }, initial: "look", states: {
                    look: { type: "agent", invoke: { prompt: "Serve and report." }, timeoutSeconds: 120, outcomes: ["next"], transition: { next: { next: "write", failure: "failed" } } },
                    write: { type: "script", source: 'await setResult("next", await callTool("bash", { command: "echo ok > next.txt && cat next.txt", description: "Write" }));',
                        timeoutSeconds: 60, transition: { next: { next: "done", failure: "failed" } } },
                    done: { type: "terminal", outcome: "succeeded", output: "${input}" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } }),
                publish: true, actor: { kind: "agent", sessionId: parent }, operationId: "create", notifyParent: false, start: { inputs: {} },
            });
            expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
            const { runId } = created.receipt.run;
            await expect.poll(async () => (await store.readRun(runId))?.status, { timeout: 120_000, interval: 300 }).toMatch(/completed|failed/);
            const run = await store.readRun(runId);
            expect(run.status, JSON.stringify(run.terminalOutput)).toBe("completed");
            const { rows: [{ alone }] } = await catalog.pool.query(`SELECT c.updated_at <= n.entered_at AS alone FROM "${getEnv().cmsSchema}".workflow_node_executions n
                JOIN "${getEnv().cmsSchema}".workflow_agent_invocations i ON i.run_id = n.run_id JOIN "${getEnv().cmsSchema}".managed_tool_calls c ON c.session_id = i.child_session_id
                WHERE n.run_id = $1 AND n.node_id = 'write'`, [runId]);
            expect(alone, "the row of the server was closed before the next step began").toBe(true);
        } finally {
            await stack.stop();
        }
    });

    it("a Workflow test with prepared answers opens no real tools, and a call that has none fails", { timeout: 120_000 }, async () => {
        await withWorkflowTest(async (stack) => {
            const box = await stack.call("createToolsSandbox", { name: "team-box", profileId: "proc-runtime24", idempotencyKey: randomUUID(), workspace: { root: "git", folder: "app" } });
            return { kind: "shared", sandboxId: box.sandboxId };
        }, async ({ catalog, run, opened }) => {
            expect(run.terminalOutput, JSON.stringify(run)).toEqual(PREPARED);
            expect(opened).not.toHaveBeenCalled();
            expect((await catalog.pool.query(`SELECT 1 FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE tool_name = 'bash'`)).rowCount).toBe(0);
        });
    });

    it("a Workflow that names another folder, an extra one that the sandbox does not have, or none, is refused at its start, as a chat is, and nothing is made", { timeout: 120_000 }, async () => {
        const stack = await startScenarioStack(getEnv(), { respond: () => ({ content: "ok" }), wrapProvider: withScriptHost });
        try {
            const box = await stack.call("createToolsSandbox", { name: "team-box", profileId: "proc-runtime24", idempotencyKey: randomUUID(), workspace: { root: "git", folder: "app", extra: { docs: { root: "shared" } } } });
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await stack.call("sendMessage", { sessionId, prompt: "Get ready." });
            await stack.waitForTurn(sessionId, 0, 60_000);
            await stack.call("saveSessionWorkflowDefinition", { sessionId, name: "work", operationId: randomUUID(),
                yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "work", version: "1.0.0" }, initial: "work", states: {
                    work: { type: "script", source: 'await setResult("next", null);', timeoutSeconds: 40, transition: { next: { next: "done", failure: "failed" } } },
                    done: { type: "terminal", outcome: "succeeded" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } }) });
            const startWith = workspace => stack.call("startSessionWorkflowDefinition", { sessionId, name: "work", notifyParent: false, operationId: randomUUID(), workspace });
            const start = folder => startWith({ root: "git", folder });
            await expect(start("other-repo")).rejects.toThrow(/does not match the named sandbox's retained checkout/);
            const withExtra = extra => startWith({ root: "git", folder: "app", extra });
            for (const extra of [{ inputs: { root: "shared" } }, { docs: { root: "shared", folder: "other" } }]) await expect(withExtra(extra)).rejects.toThrow(/does not match the named sandbox's retained checkout/);
            await expect(startWith("none")).rejects.toThrow(/All its sessions have the folders of the sandbox, so a Workflow in it cannot run without them/);
            const { pool } = stack.worker._catalog;
            expect((await pool.query(`SELECT 1 FROM "${getEnv().cmsSchema}".sessions WHERE parent_session_id = $1`, [sessionId])).rowCount).toBe(0);
            expect((await start("app")).runId).toBeTruthy();
            expect((await withExtra({ docs: { root: "shared" } })).runId).toBeTruthy();
        } finally {
            await stack.stop();
        }
    });

    it("a Start compares its folders with those that the sandbox keeps: with the defaults, and without an optional one that was away", { timeout: 120_000 }, async () => {
        const stack = await startScenarioStack(getEnv(), { respond: () => ({ content: "ok" }), wrapProvider: withScriptHost });
        try {
            const app = { root: "git", folder: "app" }, inputs = { root: "shared", folder: "not-there" };
            const box = await stack.call("createToolsSandbox", { name: "team-box", profileId: "proc-runtime24", idempotencyKey: randomUUID(), workspace: { ...app, extra: { inputs: { ...inputs, required: false } } } });
            const { pool } = stack.worker._catalog;
            const { rows: [{ kept }] } = await pool.query(`SELECT workspace_spec->'_keptExtras' AS kept FROM "${getEnv().cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`, [box.sandboxId]);
            // The deployment gives each sandbox the home of its owner.
            expect(kept).toEqual({ home: { root: "home", folder: expect.stringMatching(/^users\//) }, inputs: { ...inputs, away: true } });
            const { home } = kept;
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await stack.call("sendMessage", { sessionId, prompt: "Get ready." });
            await stack.waitForTurn(sessionId, 0, 60_000);
            await stack.call("saveSessionWorkflowDefinition", { sessionId, name: "work", operationId: randomUUID(),
                yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "work", version: "1.0.0" }, initial: "work", states: {
                    work: { type: "script", source: 'await setResult("next", null);', transition: { next: { next: "done" } } }, done: { type: "terminal", outcome: "succeeded" } } }) });
            const start = extra => stack.call("startSessionWorkflowDefinition", { sessionId, name: "work", notifyParent: false, operationId: randomUUID(), workspace: { ...app, extra } });
            for (const extra of [{ home: { root: "shared" } }, { inputs }]) await expect(start(extra)).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
            expect((await pool.query(`SELECT 1 FROM "${getEnv().cmsSchema}".sessions WHERE parent_session_id = $1`, [sessionId])).rowCount).toBe(0);
            for (const extra of [{ home }, { home, inputs: { ...inputs, required: false } }]) expect((await start(extra)).runId).toBeTruthy();
        } finally {
            await stack.stop();
        }
    });
});

it("a person tests a Workflow again in the test session of an agent (Dedicated): it works until the agent's session has ended. Then the start is refused, and nothing is left", { timeout: 180_000 }, async () => {
    await withWorkflowTest(async () => ({ kind: "dedicated", profileId: "proc-runtime24" }), async ({ stack, catalog, store, sessionId, testId, answers, endOf, run }) => {
        expect(run.terminalOutput, JSON.stringify(run)).toEqual(PREPARED);
        stack.portal.transport.mgmt.config.workflowCommands = { testMode: true };
        const { yamlSha256 } = await store.readRevision(testId, 1);
        const again = () => stack.call("updateWorkflow", { sessionId: testId, command: { operation: "test", operation_id: randomUUID(), expected_revision: 1, definition_hash: yamlSha256,
            inputs: {}, agent_mode: "mocked", fixtures: answers } });
        const { sandboxId } = await catalog.requireSessionSandboxBinding(testId);
        const testRuns = async () => (await catalog.pool.query(`SELECT count(*)::int AS n FROM "${getEnv().cmsSchema}".workflow_runs WHERE workflow_session_id = $1`, [testId])).rows[0].n;
        for (let round = 0; round < 2; round += 1) {
            const next = await endOf((await again()).run.runId);
            expect(next.terminalOutput, JSON.stringify(next)).toEqual(PREPARED);
        }
        expect((await catalog.getToolsSandbox(sandboxId)).overAt ?? null).toBe(null);

        await stack.call("completeSession", { sessionId, reason: "finished" });
        await expect.poll(async () => Boolean((await catalog.getToolsSandbox(sandboxId)).overAt), { timeout: 60_000, interval: 300 }).toBe(true);
        const tests = await testRuns();
        await expect(again()).rejects.toMatchObject({ code: "SESSION_NOT_LIVE", message: expect.stringMatching(/Nothing was tested/) });
        expect(await testRuns()).toBe(tests);
    });
});
