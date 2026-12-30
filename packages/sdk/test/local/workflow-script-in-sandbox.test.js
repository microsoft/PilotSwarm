/**
 * Scripts of a Workflow whose session has a sandbox, end to end: real workers (PostgreSQL, Duroxide and the Copilot CLI) and
 * a scripted model. The sandbox runs the scripts as real processes (helpers/script-sandbox.mjs).
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmWorker } from "../helpers/local-workers.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { withScriptHost } from "../helpers/script-sandbox.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { computeToolsSandboxInputHash, ToolsSandboxProviderError } from "../../src/tools-sandbox.ts";
import { ToolsSandboxCleanupProcessor } from "../../src/tools-sandbox-cleanup.ts";
import { workflowEffectInstanceId } from "../../src/workflow/runtime.ts";
import { controlWorkflowRun, createWorkflow } from "../../src/workflow/service.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "sandbox-script-owner", email: null, displayName: null };
const WORKSPACE = { root: "work", folder: "task" };
const soon = { timeout: 100_000, interval: 100 };

async function withSandboxWorkflow({ states, more = {}, inputs = {}, places, workspace = WORKSPACE, byPerson = false, providerAwayMs = 0 }, body) {
    const env = getEnv();
    const folder = join(env.baseDir, WORKSPACE.folder);
    mkdirSync(folder, { recursive: true });
    const processes = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:task": folder } });
    // The sandbox process of the tests has no shell. A shell call counts there, and "background" leaves a process running.
    /** A lost pod gives no answer any more. The process that stands for it would still tell how the command ended. */
    const pod = { lost: false };
    const acquires = [];
    const shell = Object.assign(Object.create(processes), { acquire: async request => {
        acquires.push({ sessionId: request.member.sessionId, folders: request.workspace?.folders.length ?? 0 });
        const handle = await processes.acquire(request);
        return { ...handle, sandbox: { ...handle.sandbox, invoke: async (call, signal) => {
            const { command } = call.arguments;
            const counted = command === "block" ? { ...call, name: "spawn_tree", arguments: { mode: "block", jobTag: command } }
                : command === "background" ? { ...call, name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: command } }
                : { ...call, name: "append_counter", arguments: { tag: command } };
            const ref = { ...call.ref, inputHash: computeToolsSandboxInputHash(counted.name, counted.arguments) };
            const answer = await handle.sandbox.invoke({ ...counted, ref }, signal);
            if (pod.lost) throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", message: "The pod is gone.", retryable: false });
            return { ...answer, ref: call.ref };
        } } };
    } });
    const provider = withScriptHost(shell, { places });
    const { getExecutorCapabilities } = provider;
    const away = { until: 0, refused: 0 };
    provider.getExecutorCapabilities = async request => {
        if (Date.now() < away.until) {
            away.refused += 1;
            throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The provider cannot read its records now." });
        }
        return await getExecutorCapabilities.call(provider, request);
    };
    const workspaceProvider = {
        listRoots: async () => [{ name: WORKSPACE.root, path: env.baseDir }],
        ensureAttached: async () => ({ ok: true, path: folder, revision: 1 }),
        release: async () => {},
        describeForSandbox: async ({ target }) => ({ ok: true, workspace: !target.workspace ? null : {
            workspaceRef: `ws:${target.sandboxId}`, revision: "r1",
            folders: [{ name: "work", sourceRef: "src:task", checkoutRef: `chk:${target.sandboxId}`, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        } }),
    };
    const both = { toolsSandboxProviders: [provider], workspaceProvider };
    const workers = [];
    try {
        await withScriptedModel(env, { respond: async () => ({ content: "ok" }), worker: both, client: both }, async ({ client, worker, modelProvidersPath, qualifiedModel }) => {
            const startWorker = async name => {
                const next = new PilotSwarmWorker({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema,
                    sessionStateDir: env.sessionStateDir, workerNodeId: name, disableManagementAgents: true, modelProvidersPath, logLevel: "error", ...both });
                await next.start();
                workers.push(next);
            };
            const catalog = client._catalog ?? worker._catalog;
            const store = catalog.workflowStore();
            const parent = await client.createSession({ owner: OWNER, model: qualifiedModel, workspace: WORKSPACE, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } });
            expect(await parent.sendAndWait("Get ready.", 60_000)).toBe("ok");
            const binding = await worker.sessionManager.captureWorkflowToolBinding(parent.sessionId);
            // As a start does (session-definitions.ts).
            if (!workspace) binding.workspace = { workspace, defaults: null };
            const workflowSessionId = randomUUID();
            const yaml = JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "in-sandbox", version: "1.0.0" }, initial: Object.keys(states)[0],
                inputs: { schema: { type: "object" } }, ...more,
                states: { ...states, done: { type: "terminal", outcome: "succeeded", output: "${input}" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } });
            const host = { catalog, store, duroxideClient: client._getDuroxideClient(),
                describeAgentTools: (...args) => worker.sessionManager.describeWorkflowAgentTools(...args) };
            away.until = Date.now() + providerAwayMs;
            const created = await createWorkflow(host, {
                workflowSessionId, parentSessionId: parent.sessionId, binding: byPerson ? null : binding, yaml, publish: true, actor: { kind: "agent", sessionId: parent.sessionId },
                operationId: "create", notifyParent: true, start: { inputs }, workspace: { workspace, defaults: null },
            });
            expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
            const { runId } = created.receipt.run;

            const callsOf = async () => (await catalog.pool.query(`SELECT call_id, tool_name, status, job_tree_state, arguments_canonical
                FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1 ORDER BY created_at`, [workflowSessionId])).rows;
            const ends = async status => {
                await vi.waitFor(async () => expect(["running", "admitted"]).not.toContain((await store.readRun(runId)).status), soon);
                const run = await store.readRun(runId);
                expect(run.status, JSON.stringify({ output: run.terminalOutput, nodes: await store.listNodeExecutions(runId), calls: await callsOf() }).slice(0, 5_000)).toBe(status);
                return run;
            };
            const cancel = () => controlWorkflowRun(host, workflowSessionId, { operation: "cancel", reason: "not needed" },
                { actor: { kind: "agent", sessionId: parent.sessionId }, operationId: "cancel" });
            const allocation = async () => (await catalog.pool.query(`SELECT s.allocation_id FROM "${env.cmsSchema}".tools_sandboxes s
                JOIN "${env.cmsSchema}".managed_tool_calls c USING (sandbox_id) WHERE c.session_id = $1 LIMIT 1`, [workflowSessionId])).rows[0].allocation_id;
            /** The orchestration of the step is over: it asks for no place any more. */
            const effectEnds = nodeId => vi.waitFor(async () => {
                const info = await client._getDuroxideClient().getInstanceInfo(workflowEffectInstanceId(nodeExecutionIdFor(runId, "root", nodeId, 1)));
                expect(`${info.status} ${info.output}`).toMatch(/^Completed|^Failed.*cancel/i);
            }, soon);
            /** The Cleanup pass, which does not run by itself here. */
            const cleanUp = () => new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => [provider.id] }).drain();
            await body({ away, cleanUp, pod, acquires, catalog, workflowSessionId, effectEnds, parent, allocation, processes, worker, startWorker, scripts: provider.hostOf(workflowSessionId), ends, callsOf, cancel, store, runId });
        });
    } finally {
        for (const worker of workers) await worker.stop();
        await Promise.all([...provider.hosts.values()].map(host => host.close()));
        await processes.shutdownAll();
    }
}

const script = (next, source, more = {}) => ({ type: "script", source, transition: { next: { next, failure: "failed" } }, ...more });
const closed = calls => expect(calls.filter(call => call.status === "pending" || call.job_tree_state !== "exited"), JSON.stringify(calls)).toEqual([]);

describe("a script of a Workflow in a sandbox", { timeout: 240_000 }, () => {
    it("runs there, uses the tools of the sandbox and of the worker, and gives its result to the next one", async () => {
        await withSandboxWorkflow({ inputs: { word: "hello" }, states: {
            first: script("second", `
                const counted = await callTool("bash", { command: context.inputs.word, description: "Count" });
                await callTool("store_fact", { key: "sandbox/script", value: context.inputs.word });
                await setResult("next", { counted, attempt: context.attempt });`),
            second: script("done", 'await setResult("next", context.input);', { input: "${input}" }),
        } }, async ({ scripts, ends, callsOf }) => {
            const run = await ends("completed");
            expect(JSON.stringify(run.terminalOutput)).toMatch(/count\\*":1/);
            expect(run.terminalOutput).toMatchObject({ attempt: 1 });
            expect(scripts.scripts.size).toBe(2);
            expect(scripts.refusedMessages).toEqual([]);
            const calls = await callsOf();
            expect(calls.map(call => call.tool_name)).toEqual(["workflow_script", "bash", "workflow_script"]);
            expect(calls.map(call => Object.keys(JSON.parse(call.arguments_canonical)))).toEqual(calls.map(() => ["inputSha256"]));
            closed(calls);
        });
    });

    it("runs there without any folder, and so does a tool that it calls", async () => {
        await withSandboxWorkflow({ workspace: null, states: {
            only: script("done", 'await setResult("next", await callTool("bash", { command: "alone", description: "Count" }));'),
        } }, async ({ ends, callsOf, acquires, workflowSessionId }) => {
            expect(JSON.stringify((await ends("completed")).terminalOutput)).toMatch(/count\\*":1/);
            const own = acquires.filter(acquire => acquire.sessionId === workflowSessionId);
            expect(own.length).toBeGreaterThan(0);
            expect(own.filter(acquire => acquire.folders > 0)).toEqual([]);
            closed(await callsOf());
        });
    });

    it("has the folders of its session also when a person started the Workflow, so that it has no tools", async () => {
        await withSandboxWorkflow({ byPerson: true, states: { only: script("done", 'await setResult("next", null);') } }, async ({ ends, callsOf, acquires, workflowSessionId }) => {
            await ends("completed");
            const own = acquires.filter(acquire => acquire.sessionId === workflowSessionId);
            expect(own.length).toBeGreaterThan(0);
            expect(own.filter(acquire => acquire.folders !== 1)).toEqual([]);
            closed(await callsOf());
        });
    });

    it("waits while its provider is away for a moment, also before anything of it started", async () => {
        await withSandboxWorkflow({ providerAwayMs: 4_000, states: { first: script("done", 'await setResult("next", { attempt: context.attempt });') } }, async ({ away, scripts, ends }) => {
            const run = await ends("completed");
            expect(run.terminalOutput).toEqual({ attempt: 1 });
            expect(away.refused).toBeGreaterThan(0);
            expect(scripts.scripts.size).toBe(1);
        });
    });

    it("a full sandbox: four of six have a place, the others wait, and what each left running ends with it", async () => {
        const counted = { type: "parallel", forEach: "${inputs.items}", concurrency: 6, transition: { next: { joined: "done", blocked: "failed", failure: "failed" } },
            body: { initial: "work", states: {
                work: { type: "script", source: `
                    if (context.branch.index === 0) await callTool("bash", { command: "background", description: "Serve" });
                    else await callTool("bash", { command: "branch-" + context.branch.index, description: "Count" });
                    await new Promise(resolve => setTimeout(resolve, 2_000));
                    await setResult("next", null);`, transition: { next: { next: "end", failure: "bad" } } },
                end: { type: "terminal", outcome: "succeeded" }, bad: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } } };
        vi.stubEnv("PILOTSWARM_WORKER_CONCURRENCY", "9");
        await withSandboxWorkflow({ places: 4, inputs: { items: [0, 1, 2, 3, 4, 5] }, states: { each: counted } }, async ({ processes, scripts, ends, callsOf }) => {
            let most = 0;
            const watch = setInterval(() => { most = Math.max(most, scripts.running); }, 20);
            await vi.waitFor(async () => expect(await processes.observeJobTreeAlive("background")).toBe(true), soon);
            await ends("completed");
            clearInterval(watch);
            expect(most).toBe(4);
            expect(await processes.observeJobTreeAlive("background")).toBe(false);
            const calls = await callsOf();
            closed(calls);
            expect(calls.filter(call => call.tool_name === "bash")).toHaveLength(6);
            expect(calls.filter(call => call.tool_name === "workflow_script" && call.status === "completed")).toHaveLength(6);
            expect(calls.filter(call => call.tool_name === "workflow_script" && call.status === "failed").length).toBeGreaterThanOrEqual(2);
        }).finally(() => vi.unstubAllEnvs());
    });

    it("sixteen run at the same time, and their tool calls take turns", async () => {
        const items = Array.from({ length: 16 }, (_, index) => index);
        const each = { type: "parallel", forEach: "${inputs.items}", concurrency: 16, transition: { next: { joined: "done", blocked: "failed", failure: "failed" } },
            body: { initial: "work", states: {
                work: { type: "script", source: `
                    await new Promise(resolve => setTimeout(resolve, 5_000));
                    await callTool("bash", { command: "branch-" + context.branch.index, description: "Count" });
                    await callTool("store_fact", { key: "sixteen/" + context.branch.index, value: "x" });
                    await setResult("next", null);`, transition: { next: { next: "end", failure: "bad" } } },
                end: { type: "terminal", outcome: "succeeded" }, bad: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } } };
        vi.stubEnv("PILOTSWARM_WORKER_CONCURRENCY", "24");
        await withSandboxWorkflow({ inputs: { items }, states: { each } }, async ({ scripts, ends, callsOf }) => {
            let most = 0;
            const watch = setInterval(() => { most = Math.max(most, scripts.running); }, 20);
            await ends("completed");
            clearInterval(watch);
            expect(most).toBe(16);
            const calls = await callsOf();
            closed(calls);
            // No try was refused, and no script needed a second attempt.
            expect(calls.map(call => `${call.tool_name} ${call.status}`).sort()).toEqual([...items.map(() => "bash completed"), ...items.map(() => "workflow_script completed")]);
        }).finally(() => vi.unstubAllEnvs());
    });

    it("leaves room on its worker for the agents: with three slots, two of four scripts run, and the parent answers meanwhile", async () => {
        const each = { type: "parallel", forEach: "${inputs.items}", concurrency: 4, transition: { next: { joined: "done", blocked: "failed", failure: "failed" } },
            body: { initial: "work", states: {
                work: { type: "script", source: 'await new Promise(resolve => setTimeout(resolve, 10_000)); await setResult("next", null);', transition: { next: { next: "end", failure: "bad" } } },
                end: { type: "terminal", outcome: "succeeded" }, bad: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } } };
        vi.stubEnv("PILOTSWARM_WORKER_CONCURRENCY", "3");
        await withSandboxWorkflow({ inputs: { items: [0, 1, 2, 3] }, states: { each } }, async ({ parent, scripts, ends, callsOf }) => {
            let most = 0;
            const watch = setInterval(() => { most = Math.max(most, scripts.running); }, 20);
            await vi.waitFor(() => expect(scripts.running).toBe(2), soon);
            expect(await parent.sendAndWait("Are you there?", 60_000)).toBe("ok");
            // No script ended for this answer.
            expect([...scripts.scripts.values()].map(({ state }) => state)).toEqual(["running", "running"]);
            await ends("completed");
            clearInterval(watch);
            expect(most).toBe(2);
            const calls = await callsOf();
            closed(calls);
            expect(calls.map(call => call.status)).toEqual(["completed", "completed", "completed", "completed"]);
        }).finally(() => vi.unstubAllEnvs());
    });

    it("fails with the name of the command when the end of what it left running is not proven, and the end of the run tries again", async () => {
        await withSandboxWorkflow({ states: { only: script("done", `
            await callTool("bash", { command: "background", description: "Serve" });
            await new Promise(resolve => setTimeout(resolve, 3_000));
            await setResult("next", null);`, { timeoutSeconds: 15 }) } }, async ({ processes, ends, callsOf, allocation }) => {
            await vi.waitFor(async () => expect(await processes.observeJobTreeAlive("background")).toBe(true), soon);
            await processes.setBlockTermination(await allocation(), true);
            const run = await ends("failed");
            expect(run.terminalOutput).toMatchObject({ code: "execution_failed" });
            expect(run.terminalOutput.message).toMatch(/'only' ended, but the sandbox did not prove the end of what it left running: bash "background"\. The step fails/);
            expect((await callsOf()).find(call => call.tool_name === "bash")).toMatchObject({ status: "completed", job_tree_state: "running" });
            await processes.setBlockTermination(await allocation(), false);
            await vi.waitFor(async () => closed(await callsOf()), soon);
            expect(await processes.observeJobTreeAlive("background")).toBe(false);
        });
    });

    it("a script that failed keeps its error and names what it left running, and the step for the repair begins only when that has ended", async () => {
        await withSandboxWorkflow({ states: {
            broken: script("done", `
                await callTool("bash", { command: "background", description: "Serve" });
                await new Promise(resolve => setTimeout(resolve, 3_000));
                process.exit(3);`, { timeoutSeconds: 15, transition: { next: { next: "failed", failure: "repair" } } }),
            repair: script("done", 'await setResult("next", context.input);', { input: "${runtime.error}" }),
        } }, async ({ processes, ends, allocation, store, runId, cleanUp }) => {
            const steps = async () => Object.fromEntries((await store.listNodeExecutions(runId)).map(row => [row.nodeId, row]));
            await vi.waitFor(async () => expect(await processes.observeJobTreeAlive("background")).toBe(true), soon);
            await processes.setBlockTermination(await allocation(), true);
            await vi.waitFor(async () => expect((await steps()).broken?.state).toBe("completed"), soon);
            await new Promise(resolve => setTimeout(resolve, 5_000));
            expect((await steps()).repair).toBeUndefined();
            expect((await store.readRun(runId)).status).toBe("running");
            await processes.setBlockTermination(await allocation(), false);
            // The order to end it is written down, so the clean-up ends it.
            await vi.waitFor(async () => { await cleanUp(); expect(await processes.observeJobTreeAlive("background")).toBe(false); }, soon);
            const run = await ends("completed");
            expect(run.terminalOutput).toMatchObject({ code: "execution_failed", details: { exitCode: 3 } });
            expect(run.terminalOutput.message).toBe('The script exited with code 3. It left a command running, and the sandbox did not prove its end: bash "background". The next step begins when it has ended.');
        });
    });

    it("an end with a wrong output goes to the catch-all step only when the commands of the step before have ended", async () => {
        await withSandboxWorkflow({ more: { catchAll: "repair", schemas: { Number: { type: "integer" } } }, states: {
            broken: script("done", `
                await callTool("bash", { command: "background", description: "Serve" });
                await new Promise(resolve => setTimeout(resolve, 3_000));
                process.exit(3);`, { timeoutSeconds: 15, transition: { next: { next: "failed", failure: "report" } } }),
            report: { type: "terminal", outcome: "succeeded", output: "text", outputSchema: { $ref: "#/schemas/Number" } },
            repair: script("done", 'await setResult("next", "repaired");'),
        } }, async ({ processes, ends, allocation, store, runId, cleanUp }) => {
            const steps = async () => Object.fromEntries((await store.listNodeExecutions(runId)).map(row => [row.nodeId, row]));
            await vi.waitFor(async () => expect(await processes.observeJobTreeAlive("background")).toBe(true), soon);
            await processes.setBlockTermination(await allocation(), true);
            await vi.waitFor(async () => expect((await steps()).report?.outcome).toBe("invalid_output"), soon);
            await new Promise(resolve => setTimeout(resolve, 5_000));
            expect((await steps()).repair).toBeUndefined();
            await processes.setBlockTermination(await allocation(), false);
            await vi.waitFor(async () => { await cleanUp(); expect(await processes.observeJobTreeAlive("background")).toBe(false); }, soon);
            expect((await ends("completed")).terminalOutput).toBe("repaired");
        });
    });

    it("what a script left running ends while a parallel script waits for its own long call", async () => {
        const branch = (name, source, timeoutSeconds) => ({ initial: name, states: { [name]: script(`${name}_end`, source, { timeoutSeconds, transition: { next: { next: `${name}_end`, failure: `${name}_bad` } } }),
            [`${name}_end`]: { type: "terminal", outcome: "succeeded" }, [`${name}_bad`]: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } });
        vi.stubEnv("PILOTSWARM_WORKER_CONCURRENCY", "9");
        await withSandboxWorkflow({ states: { both: { type: "parallel", transition: { next: { joined: "done", blocked: "failed", failure: "failed" } }, branches: {
            short: branch("short", `await callTool("bash", { command: "background", description: "Serve" });
                await new Promise(resolve => setTimeout(resolve, 6_000));
                await setResult("next", null);`, 12),
            long: branch("long", `await new Promise(resolve => setTimeout(resolve, 1_500));
                await callTool("bash", { command: "block", description: "Wait" });
                await setResult("next", null);`, 60),
        } } } }, async ({ processes, cancel, ends, store, runId, callsOf }) => {
            await vi.waitFor(async () => expect(await processes.observeJobStarted("block")).toBe(true), soon);
            const short = async () => (await store.listNodeExecutions(runId)).find(row => row.nodeId === "short");
            expect((await short()).state).toBe("pending");
            await vi.waitFor(async () => expect((await short()).state).toBe("completed"), soon);
            expect((await short()).outcome, JSON.stringify([await short(), await callsOf()])).toBe("next");
            expect([await processes.observeJobTreeAlive("background"), await processes.observeJobTreeAlive("block")]).toEqual([false, true]);
            await cancel();
            await ends("cancelled");
        }).finally(() => vi.unstubAllEnvs());
    });

    it("a run that is cancelled while no place is free never runs its script, also when a place gets free", async () => {
        await withSandboxWorkflow({ places: 0, states: { only: script("done", 'await setResult("next", null);') } }, async ({ scripts, ends, callsOf, cancel, effectEnds }) => {
            await vi.waitFor(async () => expect((await callsOf()).map(call => call.status)).toContain("failed"), soon);
            await cancel();
            await ends("cancelled");
            scripts.places = 16;
            await effectEnds("only");
            expect(scripts.scripts.size).toBe(0);
            closed(await callsOf());
        });
    });

    it("the pod is lost during a write of a script: the step goes on, and the checkout is free again, only when the release of the pod is confirmed", async () => {
        await withSandboxWorkflow({ states: { only: script("done", `
            if (context.attempt > 1) throw new Error("This attempt began after the release.");
            await callTool("bash", { command: "block", description: "Write" });
            await setResult("next", null);`) } }, async ({ cleanUp, pod, processes, ends, callsOf, allocation, catalog }) => {
            const leases = async () => (await catalog.pool.query(`SELECT lease_state FROM "${getEnv().cmsSchema}".checkout_writer_leases`)).rows.map(row => row.lease_state);
            const write = async () => (await callsOf()).find(call => call.tool_name === "bash");
            await vi.waitFor(async () => expect(await processes.observeJobStarted("block")).toBe(true), soon);
            const stop = processes.stop.bind(processes);
            let asked = 0;
            processes.stop = async () => { asked += 1; throw new ToolsSandboxProviderError({ code: "RELEASE_UNCONFIRMED", retryable: true, message: "The pod is still there." }); };
            pod.lost = true;
            await processes.simulateAllocationLoss(await allocation());
            // Nobody can prove that the command ended, so its checkout stays locked, and the step waits.
            await vi.waitFor(() => expect(asked).toBeGreaterThan(0), soon);
            expect([(await write()).status, (await leases()).length]).toEqual(["pending", 1]);
            processes.stop = stop;
            await vi.waitFor(async () => {
                await cleanUp();
                expect(await write()).toMatchObject({ status: "failed", job_tree_state: "exited" });
            }, soon);
            expect(await leases()).toEqual([]);
            // The step hears of the loss, or it starts once more in a new pod. The time decides which.
            await ends("failed");
        });
    });

    it("starts again on another worker when its worker stops, and the old one is gone first", async () => {
        await withSandboxWorkflow({ states: { only: script("done", `
            await callTool("bash", { command: "attempt-" + context.attempt, description: "Count" });
            if (context.attempt === 1) await new Promise(resolve => setTimeout(resolve, 100_000));
            await setResult("next", context.attempt);`, { timeoutSeconds: 200 }) } }, async ({ worker, startWorker, scripts, ends, callsOf }) => {
            await vi.waitFor(async () => expect((await callsOf()).filter(call => call.tool_name === "bash" && call.status === "completed")).toHaveLength(1), soon);
            await startWorker("second");
            await worker.stop();
            expect((await ends("completed")).terminalOutput).toBe(2);
            expect(scripts.running).toBe(0);
            closed(await callsOf());
        });
    });

    for (const [when, before] of [["during a script", false], ["before the database admits the script", true]]) {
        it(`a run that is cancelled while no worker lives leaves nothing in the sandbox: its worker stopped ${when}`, async () => {
            await withSandboxWorkflow({ states: { only: script("done", "await new Promise(resolve => setTimeout(resolve, 100_000));", { timeoutSeconds: 200 }) } },
                async ({ worker, startWorker, scripts, ends, callsOf, cancel, store, runId }) => {
                    if (before) scripts.exchange = async () => ({ state: "unknown" });
                    await vi.waitFor(() => expect(before ? scripts.scripts.size : scripts.running).toBe(1), soon);
                    scripts.deafTo = 1;
                    await worker.stop();
                    if (before) expect((await store.listNodeExecutions(runId))[0].effectAttempts).toBe(0);
                    await cancel();
                    // Its worker is dead, so its row is still open.
                    expect((await callsOf()).map(call => call.status)).toEqual(["pending"]);
                    await startWorker("second");
                    await ends("cancelled");
                    await vi.waitFor(async () => {
                        expect([...scripts.scripts.values()].map(each => each.state)).toEqual(["ended"]);
                        closed(await callsOf());
                    }, soon);
                });
        });
    }
});
