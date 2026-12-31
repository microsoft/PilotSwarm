/**
 * A sandboxed session moves to another folder, end to end: real worker, portal runtime, repository service and Copilot CLI
 * on PostgreSQL 16, with the model scripted. The sandbox provider keeps the folders of each pod, as real pods do.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxFolderChange.tla
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL, withScriptedModel } from "../helpers/scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { computeToolsSandboxInputHash } from "../../dist/index.js";
import { createWorkflow } from "../../src/workflow/service.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const bash = (command, extra = {}) => ({ name: "bash", args: { command, description: `Run ${command.slice(0, 20)}`, ...extra } });

/** Each prompt "RUN <name>" makes the calls of `plans[name]`, one model message per entry, and answers with their results. */
async function withStack(plans, body) {
    /** The results of every tool call, in order: a change of folders starts one more turn by itself. */
    const heard = [];
    const prompts = [];
    const tools = {};
    const stack = await startScenarioStack(getEnv(), {
        respond: (request, position) => {
            heard.push(...position.toolResults);
            if (request.tools?.length) prompts.push(JSON.stringify(request.messages));
            for (const tool of request.tools ?? []) tools[tool.function?.name] = tool.function?.description;
            const text = String(position.lastUserText ?? "");
            const plan = plans[/RUN (\w+)/.exec(text)?.[1]] ?? (/extra folders of this session changed|working directory changed at your request/.test(text) ? plans.continued : undefined);
            const step = plan?.[position.step];
            if (step) return { tools: (Array.isArray(step) ? step : [step]).map((call) => (typeof call === "function" ? call() : call)) };
            return { content: `SAID:${position.toolResults.join("|")}` };
        },
    });
    const sandboxOf = async (sessionId) => (await stack.sqlPool.query(
        `SELECT t.* FROM "${getEnv().cmsSchema}".tools_sandboxes t JOIN "${getEnv().cmsSchema}".session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1`,
        [sessionId])).rows[0];
    let seq = 0;
    const run = async (sessionId, name) => {
        await stack.call("sendMessage", { sessionId, prompt: `RUN ${name}` });
        const turn = await stack.waitForTurn(sessionId, seq, 60_000);
        expect(turn.failed, turn.error).not.toBe(true);
        expect(turn.timedOut, turn.error).not.toBe(true);
        seq = turn.maxSeq;
        return turn.content;
    };
    const create = async (toolsSandbox = DEDICATED) => (await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox })).sessionId;
    const revisionOf = async (sessionId) => (await stack.call("getSessionWorkspace", { sessionId })).revision;
    try {
        await body({ stack, run, create, sandboxOf, revisionOf, heard, prompts, tools });
    } finally {
        await stack.stop();
    }
}

describe("A sandboxed session moves to another folder", () => {
    it("the agent moves into its clone: a background command holds it back, then the pod restarts there and says so", { timeout: TIMEOUT }, async () => {
        let clone;
        const move = () => ({ name: "set_session_workspace", args: clone.workspace });
        await withStack({
            start: [bash("sleep 600", { mode: "async", shellId: "dev-server", description: "Start the dev server" }), move,
                { name: "stop_bash", args: { shellId: "dev-server" } }, move],
            continued: [[bash("pwd > where.txt; echo one"), bash("echo two")]],
        }, async ({ stack, run, create, sandboxOf, heard, prompts }) => {
            const sessionId = await create();
            clone = await stack.createRepoClone(sessionId, "app");
            await run(sessionId, "start");
            await expect.poll(() => heard.join("\n"), { timeout: 60_000, message: "the next turn starts by itself" }).toContain("two");
            const moved = heard.join("\n");
            expect(moved).toContain('WORKSPACE_BUSY: the change restarts the sandbox, and 1 background command(s) still run in it: bash dev-server ("Start the dev server")');
            expect(moved).toContain("Workspace change accepted");
            expect(moved).toContain("running programs end and /tmp is empty");
            expect(prompts[0], "the agent knows before the move what ends").toContain("Before the change, copy what you still need from there");
            expect(moved).toContain("Sandbox compute restarted");
            const pods = [...new Set(stack.provider.observedAcquires.map((call) => call.allocationId))];
            expect(pods).toHaveLength(2);
            expect(fs.readFileSync(path.join(clone.path, "where.txt"), "utf8").trim()).toBe(clone.path);
            const after = await sandboxOf(sessionId);
            expect(after.allocation_id).toBe(pods[1]);
        });
    });

    it("a move to another folder of the same clone restarts the pod there, too", { timeout: TIMEOUT }, async () => {
        let clone;
        const move = (below) => () => ({ name: "set_session_workspace", args: { ...clone.workspace, folder: `${clone.workspace.folder}/${below}` } });
        await withStack({
            where: [bash("pwd; echo ran >> ../count.txt")],
            sub: [move("sub")],
            busy: [bash("sleep 600", { mode: "async", shellId: "job1" }), move("other"), { name: "stop_bash", args: { shellId: "job1" } }],
        }, async ({ stack, run, create, sandboxOf, revisionOf, heard }) => {
            const sessionId = await create();
            clone = await stack.createRepoClone(sessionId, "app");
            for (const name of ["sub", "other"]) fs.mkdirSync(path.join(clone.path, name));
            const set = async (below) => stack.call("setSessionWorkspace", { sessionId, expectedRevision: await revisionOf(sessionId), workspace: { ...clone.workspace, folder: clone.workspace.folder + below } });
            const where = async () => [await run(sessionId, "where"), (await sandboxOf(sessionId)).allocation_id];
            await run(sessionId, "where");
            await set("");
            const top = (await where())[1], topRevision = (await sandboxOf(sessionId)).workspace_revision;

            await run(sessionId, "sub");
            expect(heard.at(-1)).toContain("The sandbox then restarts");
            const [said, sub] = await where();
            expect(said).toContain(`${clone.path}/sub`);
            expect(sub).not.toBe(top);

            await run(sessionId, "busy");
            expect(heard.at(-2)).toContain("WORKSPACE_BUSY");

            await set("/other");
            await set("/sub");
            expect(await where(), "back before the restart: the pod goes on").toEqual([expect.stringContaining(`${clone.path}/sub`), sub]);

            // The upgrade: a new Worker, and a pod that 0.8.29 started in this folder, with the revision of the top.
            await stack.worker.sessionManager.toolsSandboxDispatcher.notifyDehydrated(sessionId);
            await stack.sqlPool.query(`UPDATE "${getEnv().cmsSchema}".tools_sandboxes SET workspace_revision = $2 WHERE allocation_id = $1`, [sub, topRevision]);
            fs.rmSync(path.join(clone.path, "count.txt"));
            const [after, next] = await where();
            expect(after).toContain(`${clone.path}/sub`);
            expect(next).not.toBe(sub);
            expect(fs.readFileSync(path.join(clone.path, "count.txt"), "utf8"), "the command ran once").toBe("ran\n");
            expect((await where())[1], "and only one restart").toBe(next);
        });
    });

    it("a person changes the folder: refused while a background command runs, else the next command runs there", { timeout: TIMEOUT }, async () => {
        await withStack({
            start: [bash("sleep 600", { mode: "async", shellId: "job1" })],
            stop: [{ name: "stop_bash", args: { shellId: "job1" } }],
            where: [bash("pwd")],
        }, async ({ stack, run, create, revisionOf }) => {
            const sessionId = await create();
            const { workspace, path: clonePath } = await stack.createRepoClone(sessionId, "app");
            await run(sessionId, "start");
            const expectedRevision = await revisionOf(sessionId);
            await expect(stack.call("setSessionWorkspace", { sessionId, expectedRevision, workspace }))
                .rejects.toMatchObject({ code: "WORKSPACE_BUSY", status: 409, message: expect.stringContaining("bash job1") });
            expect(await revisionOf(sessionId)).toBe(expectedRevision);

            await run(sessionId, "stop");
            await stack.call("setSessionWorkspace", { sessionId, expectedRevision, workspace });
            expect(await run(sessionId, "where")).toContain(clonePath);
        });
    });

    it("a command started just before a person's change: the folders can change back, by a person and by the agent", { timeout: TIMEOUT }, async () => {
        let home;
        let callId;
        await withStack({
            start: [bash("sleep 600", { mode: "async", shellId: "server" })],
            blocked: [bash("pwd")],
            back: [{ name: "set_session_workspace", args: { clear: true } }],
            stop: [{ name: "stop_bash", args: { shellId: "server" } }, bash("pwd")],
            cancel: [() => ({ name: "tools_sandbox_cancel_call", args: { callId } }), bash("pwd")],
        }, async ({ stack, run, create, sandboxOf, revisionOf, heard }) => {
            const sessionId = await create();
            const { workspace, path: clonePath } = await stack.createRepoClone(sessionId, "app");
            await run(sessionId, "start");
            home = await sandboxOf(sessionId);
            const catalog = stack.portal.transport.mgmt._catalog;
            const list = catalog.listToolsSandboxBackgroundCommands;
            /** The check of the portal comes before the command starts. */
            const changeInTheGap = async () => {
                catalog.listToolsSandboxBackgroundCommands = async () => [];
                try {
                    await stack.call("setSessionWorkspace", { sessionId, expectedRevision: await revisionOf(sessionId), workspace });
                } finally {
                    catalog.listToolsSandboxBackgroundCommands = list;
                }
            };
            await changeInTheGap();
            expect(await run(sessionId, "blocked")).toContain("a command still runs in it");
            await stack.call("setSessionWorkspace", { sessionId, expectedRevision: await revisionOf(sessionId), workspace: null });

            await changeInTheGap();
            await run(sessionId, "back");
            expect(heard.at(-1)).toContain("The sandbox has these folders already and keeps running.");
            expect(await run(sessionId, "stop")).toContain(stack.aliceHomeDir);
            expect((await sandboxOf(sessionId)).allocation_id).toBe(home.allocation_id);

            // The agent can also end the command from the new folders.
            await run(sessionId, "start");
            await changeInTheGap();
            callId = /callId \\*"([^"\\]+)/.exec(await run(sessionId, "blocked"))?.[1];
            expect(callId).toBeTruthy();
            expect(await run(sessionId, "cancel")).toContain(clonePath);
            expect((await sandboxOf(sessionId)).allocation_id).not.toBe(home.allocation_id);
        });
    });

    it("the portal shows a sandbox with earlier folders as stopped, and a read does not restart it", { timeout: TIMEOUT }, async () => {
        await withStack({ start: [bash("echo warm")], where: [bash("pwd")] }, async ({ stack, run, create, sandboxOf, revisionOf }) => {
            const sessionId = await create();
            const { workspace } = await stack.createRepoClone(sessionId, "app");
            await run(sessionId, "start");
            const { allocation_id: pod } = await sandboxOf(sessionId);
            await stack.call("setSessionWorkspace", { sessionId, expectedRevision: await revisionOf(sessionId), workspace });
            const status = () => stack.portal.transport.mgmt.sessionWorkspaceFiles(sessionId, { op: "git", what: "status", folder: "working", repo: "", operationId: randomUUID() });
            expect(await status()).toMatchObject({ repo: true, computeStopped: true, reason: expect.stringContaining("The sandbox still has the old folders.") });
            expect(await sandboxOf(sessionId)).toMatchObject({ allocation_id: pod, compute_state: "running" });
            await run(sessionId, "where");
            const now = await status();
            expect(now.repo).toBe(true);
            expect(now.computeStopped).toBeUndefined();
        });
    });

    it("an extra folder ends the turn, and the next turn has it in the sandbox", { timeout: TIMEOUT }, async () => {
        await withStack({
            warm: [bash("echo warm")],
            start: [[{ name: "set_session_workspace", args: { extra: { logs: { root: "shared", folder: "logs" } } } }, bash("echo too early > early.txt")]],
            continued: [bash("echo DONE")],
        }, async ({ stack, run, create, sandboxOf, revisionOf, heard, tools }) => {
            fs.mkdirSync(path.join(stack.sharedRoot, "logs"), { recursive: true });
            const sessionId = await create();
            const { workspace, path: clonePath } = await stack.createRepoClone(sessionId, "app");
            await run(sessionId, "warm");
            await stack.call("setSessionWorkspace", { sessionId, expectedRevision: await revisionOf(sessionId), workspace });
            await run(sessionId, "warm");
            const revision = await revisionOf(sessionId);
            const first = (await sandboxOf(sessionId)).allocation_id;
            await run(sessionId, "start");
            await expect.poll(async () => (await sandboxOf(sessionId)).allocation_id, { timeout: 45_000 }).not.toBe(first);
            await expect.poll(() => heard.join("\n"), { timeout: 45_000 }).toContain("DONE");
            expect(fs.existsSync(path.join(clonePath, "early.txt")), "a call of the same message waits for the change").toBe(false);
            expect(await revisionOf(sessionId)).toBe(revision + 1);
            const said = heard.join("\n");
            expect(said).toContain("The sandbox has the new folders only after this turn ends.");
            expect(said).not.toContain("The new folders are ready now");
            const { rows: [mounted] } = await stack.sqlPool.query(
                `SELECT pinned_context AS c FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE session_id = $1 ORDER BY created_at DESC LIMIT 1`, [sessionId]);
            expect(mounted.c.workspaceRevision).toBe((await sandboxOf(sessionId)).workspace_revision);
            expect(tools.set_session_workspace).toContain("An extra folder is ready in the next turn");
            expect(tools.set_session_workspace).toContain("the sandbox then restarts");
            expect(tools.set_session_workspace).toContain("changes back to the folders that the sandbox has");
        });
    });

    it("a Shared sandbox keeps its folders, for its agents and for a person", { timeout: TIMEOUT }, async () => {
        await withStack({ start: [{ name: "set_session_workspace", args: { root: "shared" } }] }, async ({ stack, run, create, revisionOf, prompts }) => {
            const box = await stack.call("createToolsSandbox", {
                name: "box", profileId: "proc-runtime24", idempotencyKey: randomUUID(), workspace: { root: "git", folder: "app" },
            });
            const sessionId = await create({ kind: "shared", sandboxId: box.sandboxId });
            expect(await run(sessionId, "start")).toContain("A Shared sandbox keeps its folders. For work in a repository, use a Dedicated sandbox.");
            expect(prompts[0]).not.toContain("Before the change, copy what you still need from there");
            await expect(stack.call("setSessionWorkspace", { sessionId, expectedRevision: await revisionOf(sessionId), workspace: { root: "shared" } }))
                .rejects.toMatchObject({ code: "WORKSPACE_FORBIDDEN", status: 403 });
        });
    });

    it("a Workflow with agent steps goes on when an operator changes the mounts between two steps", { timeout: 240_000 }, async () => {
        const env = getEnv();
        const owner = { provider: "test", subject: "folders-workflow-owner", email: null, displayName: null };
        const workspace = { root: "work", folder: "task" };
        const folder = path.join(env.baseDir, workspace.folder);
        fs.mkdirSync(folder, { recursive: true });
        let mounts = "r1";
        const pods = new Map();
        const ran = [];
        const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:task": folder } });
        const acquire = provider.acquire.bind(provider);
        provider.acquire = async (request) => {
            const { allocationId } = request.binding;
            if (!pods.has(allocationId)) pods.set(allocationId, request.workspace?.revision);
            if (request.intent !== "reconcile") expect(request.workspace?.revision, "a pod is asked for the folders that it has").toBe(pods.get(allocationId));
            const handle = await acquire(request);
            const invoke = async (call, signal) => {
                const counted = { ...call, name: "append_counter", arguments: { tag: call.arguments.command } };
                ran.push({ tag: call.arguments.command, allocationId });
                const ref = { ...call.ref, inputHash: computeToolsSandboxInputHash(counted.name, counted.arguments) };
                return { ...await handle.sandbox.invoke({ ...counted, ref }, signal), ref: call.ref };
            };
            return { ...handle, sandbox: { ...handle.sandbox, invoke } };
        };
        const workspaceProvider = {
            listRoots: async () => [{ name: workspace.root, path: env.baseDir }],
            ensureAttached: async () => ({ ok: true, path: folder, revision: 1 }),
            release: async () => {},
            describeForSandbox: async ({ target }) => ({ ok: true, workspace: {
                workspaceRef: `ws:${target.sandboxId}`, revision: mounts,
                folders: [{ name: "work", sourceRef: "src:task", checkoutRef: `chk:${target.sandboxId}`, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            } }),
        };
        const respond = (body, position) => {
            if (!(body.tools ?? []).some((tool) => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
            const text = body.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
            const visit = [...text.matchAll(/nodeExecutionId\\*":\\*"(nx-[0-9a-f]+)/g)].at(-1)?.[1];
            const state = [...text.matchAll(/stateId\\*":\\*"([a-z0-9]+)/g)].at(-1)?.[1];
            if (position.step === 0) return { tools: [bash(`${state}-command`)] };
            if (state === "first") mounts = "r2";
            return position.step === 1
                ? { tools: [{ name: "complete_workflow_node", args: { outcome: "next", output: null, operation_id: `op-${visit}`, node_execution_id: visit } }] }
                : { content: "Done." };
        };
        const both = { toolsSandboxProviders: [provider], workspaceProvider };
        try {
            await withScriptedModel(env, { respond, worker: both, client: both }, async ({ client, worker, qualifiedModel }) => {
                const catalog = worker._catalog;
                const parent = await client.createSession({ owner, model: qualifiedModel, workspace, toolsSandbox: DEDICATED });
                expect(await parent.sendAndWait("Get ready.", 60_000)).toBe("ok");
                const step = (next) => ({ type: "agent", invoke: { prompt: "Do your call." }, session: "continue", timeoutSeconds: 120, outcomes: ["next"],
                    transition: { next: { next, failure: "failed" } } });
                const created = await createWorkflow({ catalog, store: catalog.workflowStore(), duroxideClient: client._getDuroxideClient(),
                    describeAgentTools: (...args) => worker.sessionManager.describeWorkflowAgentTools(...args) }, {
                    workflowSessionId: randomUUID(), parentSessionId: parent.sessionId, binding: await worker.sessionManager.captureWorkflowToolBinding(parent.sessionId),
                    yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "folders", version: "1.0.0" }, initial: "first",
                        states: { first: step("second"), second: step("done"), done: { type: "terminal", outcome: "succeeded" },
                            failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } }),
                    publish: true, actor: { kind: "agent", sessionId: parent.sessionId }, operationId: "create", notifyParent: false,
                    start: { inputs: {} }, workspace: { workspace, defaults: null },
                });
                expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
                await expect.poll(async () => (await catalog.workflowStore().readRun(created.receipt.run.runId))?.status, { timeout: 150_000, interval: 250 }).toBe("completed");
                expect(ran.map((call) => call.tag)).toEqual(["first-command", "second-command"]);
                expect(pods.get(ran[1].allocationId)).toBe("r2");
            });
        } finally {
            await provider.shutdownAll();
        }
    });
});
