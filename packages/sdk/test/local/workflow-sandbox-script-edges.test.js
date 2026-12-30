/**
 * One execution of a script step in a sandbox, at its edges: its time ends while it still prepares, or another worker has a newer
 * attempt. The database is real (PostgreSQL) and the scripts are real processes. The test plays the engine and the other worker.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { ScriptHost, scriptSandbox } from "../helpers/script-sandbox.mjs";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../src/workflow/runtime.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { ToolsSandboxProviderError } from "../../src/tools-sandbox.ts";
import { WorkflowPackageCheckError, WorkflowToolChangedError, workflowToolGrant } from "../../src/workflow/tool-policy.ts";

const getEnv = useSuiteEnv(import.meta.url);
const owner = { provider: "test", subject: "sandbox-script-owner" };
const later = ms => new Promise(resolve => setTimeout(resolve, ms));
const tool = { name: "bash", input_schema: { type: "object" } };
const changed = new WorkflowToolChangedError([{ kind: "removed", tool: "bash", admitted: null, current: null }]);

/** A run whose script step waits for its execution. `openTools` is what its worker does to open the tools of the Workflow. */
async function withStep({ timeoutSeconds = 60, source = 'await setResult("next", context.attempt);', openTools, activitySlots, beforeBinding, openScriptSandbox, scriptOverrunMs, outputSchema = {} }, run) {
    const h = await openWorkflowStore(getEnv());
    const scripts = new ScriptHost();
    const activities = new Map();
    const log = [];
    try {
        const parent = randomUUID();
        await h.catalog.createSession(parent, { owner, toolsSandbox: { kind: "dedicated", profileId: "p" },
            resolvedToolsSandboxProfile: { providerId: "none", profileId: "p", profileRevision: "r1" } });
        const host = { store: h.store, catalog: h.catalog, scripts: true, sandboxScripts: async () => true,
            duroxideClient: { startOrchestrationVersioned: async () => {}, getStatus: async () => ({ status: "Running" }), enqueueEvent: async () => {} } };
        const yaml = JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "edges", version: "1.0.0" }, schemas: { Any: outputSchema }, initial: "only", states: {
            only: { type: "script", source, timeoutSeconds, outputSchema: { $ref: "#/schemas/Any" }, transition: { next: { next: "done", failure: "failed" } } },
            done: { type: "terminal", outcome: "succeeded" }, failed: { type: "terminal", outcome: "failed" } } });
        const saved = (await saveSessionWorkflowDefinition(host, { ownerSessionId: parent, name: "edges", yaml, expected: null,
            actor: { kind: "session", sessionId: parent }, operationId: randomUUID(), by: "session" })).receipt;
        expect(saved.valid, JSON.stringify(saved.diagnostics)).toBe(true);
        const binding = { parentSessionId: parent, policy: "node-parent-tools-v1", owner, config: {}, capabilities: { revision: 0, selections: [] },
            sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "base", agentStepTools: "selections", tools: [workflowToolGrant(tool)] };
        const { workflowId, runId } = await startSessionWorkflowDefinition(host, { ownerSessionId: parent, definition: { definitionId: saved.definitionId }, binding, inputs: {},
            actor: { kind: "agent", sessionId: parent }, operationId: randomUUID(), owner });
        registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned() {} }, {
            store: h.store, catalog: h.catalog, enabled: () => true, livenessIntervalMs: 100, resolveToolBinding: async () => { await beforeBinding?.(step); return binding; },
            resolveScriptToolsSandbox: async () => ({ kind: "dedicated", supportsScripts: true }), openScriptSandbox: async () => await openScriptSandbox?.(scriptSandbox(scripts, log)) ?? scriptSandbox(scripts, log), activitySlots, scriptOverrunMs,
            openToolExecutor: async (_id, _binding, _step, options) => await openTools?.(options, step) ?? { call: async () => null, close: async () => {} },
        });
        // The channel that scriptSandbox names.
        await h.catalog.pool.query(`UPDATE "${getEnv().cmsSchema}".session_sandbox_bindings SET agent_lease_epoch = 1 WHERE session_id = $1`, [workflowId]);
        await h.store.beginRun(runId, { sessionId: workflowId }, { deadlineSeconds: 600 });
        const enter = async ordinal => {
            const nodeExecutionId = nodeExecutionIdFor(runId, "root", "only", ordinal);
            await h.store.enterNode({ runId, nodeExecutionId, nodeId: "only", scopeId: "root", ordinal, nodeType: "script", predecessorId: null, arrivalRoute: null,
                inputText: "{}", kvRevision: 1, waitSeconds: null, immediate: null });
            return nodeExecutionId;
        };
        const nodeExecutionId = await enter(1);
        const input = { runId, nodeExecutionId, controllerInstanceId: "controller" };
        const actx = { isCancelled: () => false, traceWarn() {}, getClient: () => null };
        const step = {
            h, log, scripts, enter,
            execute: ({ isCancelled = () => false, ...more } = {}) => activities.get(WORKFLOW_ACTIVITIES.runScript)({ ...actx, isCancelled }, { ...input, workflowSessionId: workflowId, ...more }),
            record: outcome => activities.get(WORKFLOW_ACTIVITIES.recordEffectResult)(actx, { ...input, outcome }),
            otherWorkerStarts: async () => expect(await h.store.enterScript(nodeExecutionId, () => {})).toMatchObject({ entered: true }),
            state: async () => ({ ...await h.store.readScriptAttempt(nodeExecutionId), run: (await h.store.readRun(runId)).status }),
        };
        await run(step);
        expect(scripts.running).toBe(0);
    } finally {
        await scripts.close();
        await h.stop();
    }
}
const timedOut = { kind: "result", result: { outcome: "timed_out" } };

it("the result of its own attempt is stored", { timeout: 60_000 }, async () => {
    await withStep({}, async ({ execute, record, state }) => {
        const outcome = await execute();
        expect(outcome).toMatchObject({ kind: "result", result: { outcome: "next", valueText: "1" }, attempt: 1 });
        expect(await record(outcome)).toMatchObject({ won: true, outcome: "next" });
        expect(await state()).toMatchObject({ pending: false, attempt: 1 });
    });
});

it.each([
    ["the tools of the Workflow do not open", { openTools: async ({ signal }) => await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))) }],
    ["the opening of the tools does not listen to it", { openTools: () => new Promise(() => {}) }],
    ["the packages of the Workflow cannot be read", { openTools: async () => { await later(1_100); throw new WorkflowPackageCheckError("The catalog does not answer."); } }],
])("the time of the step ends while %s", { timeout: 60_000 }, async (_when, setup) => {
    await withStep({ timeoutSeconds: 1, ...setup }, async ({ execute, record, state }) => {
        const outcome = await execute();
        expect(outcome).toMatchObject({ ...timedOut, attempt: 0, remainingMs: 0 });
        expect(await record(outcome)).toMatchObject({ won: true, outcome: "timed_out" });
        expect(await state()).toMatchObject({ pending: false, attempt: 0 });
    });
});

it("the time of the step ends while the database admits the attempt: the script does not start", { timeout: 60_000 }, async () => {
    await withStep({ timeoutSeconds: 2 }, async ({ h, execute, record, state, log }) => {
        h.control.hook = async ({ sql, params, query }) => {
            if (/SET effect_attempts = effect_attempts \+ 1/.test(sql)) await later(2_100);
            return await query(sql, params);
        };
        const outcome = await execute();
        h.control.hook = null;
        expect(outcome).toMatchObject({ ...timedOut, attempt: 1 });
        expect(log).toEqual(["place"]);
        expect(await record(outcome)).toMatchObject({ won: true, outcome: "timed_out" });
        expect(await state()).toMatchObject({ pending: false, attempt: 1 });
    });
});

/** A sandbox that also has the command `wf-left` of the first attempt, until somebody ends it. */
const withLeft = (ended, refuse = () => null) => sandbox => ({ ...sandbox,
    live: async mine => [...await sandbox.live(mine), ...(ended.includes("wf-left") ? [] : ["wf-left"])],
    end: async callIds => {
        const error = refuse();
        if (error) throw error;
        ended.push(...callIds);
        return await sandbox.end(callIds.filter(id => id !== "wf-left"));
    } });
const unavailable = () => new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", message: "No answer.", retryable: true });

it("a retry after the end of the time needs no slot and no tools: it ends what the first attempt left, then the step has its result", { timeout: 60_000 }, async () => {
    const ended = [];
    let opened = 0;
    const openTools = async () => { opened += 1; };
    await withStep({ timeoutSeconds: 1, activitySlots: 1, openTools, openScriptSandbox: withLeft(ended) }, async ({ execute, otherWorkerStarts }) => {
        await otherWorkerStarts();
        await later(1_100);
        expect(await execute()).toMatchObject({ ...timedOut, attempt: 1 });
        expect([ended, opened]).toEqual([["wf-left"], 0]);
    });
});

it("the connection breaks at the end of the time: the step has no result before what it left has ended", { timeout: 60_000 }, async () => {
    const ended = [];
    let refused = 0;
    const openScriptSandbox = withLeft(ended, () => (refused++ < 2 ? unavailable() : null));
    await withStep({ timeoutSeconds: 1, openScriptSandbox }, async ({ execute, otherWorkerStarts }) => {
        await otherWorkerStarts();
        await later(1_100);
        for (let i = 0; i < 2; i += 1) expect(await execute()).toMatchObject({ kind: "wait", attempt: 1, remainingMs: 0 });
        expect(await execute()).toMatchObject({ ...timedOut, attempt: 1 });
        expect(ended).toEqual(["wf-left"]);
    });
});

it("a retry that starts long after the end of the time still has time to end what the first attempt left", { timeout: 60_000 }, async () => {
    const ended = [];
    // As in a real sandbox, each answer needs a moment.
    const slow = sandbox => {
        const { live, end, ...more } = withLeft(ended)(sandbox);
        return { ...more, live: async mine => { await later(200); return await live(mine); }, end: async (...args) => { await later(200); return await end(...args); } };
    };
    await withStep({ timeoutSeconds: 1, scriptOverrunMs: 1_000, openScriptSandbox: slow }, async ({ execute, otherWorkerStarts }) => {
        await otherWorkerStarts();
        await later(2_100);
        expect(await execute()).toMatchObject({ ...timedOut, attempt: 1 });
        expect(ended).toEqual(["wf-left"]);
    });
});

it.each([
    ["a result of the wrong type", 'await setResult("next", "seven");', "invalid_output", /Output does not match Any\. It left a command running, .*: bash "npm start"\. The next step begins/],
    ["the end of its time", "await new Promise(resolve => setTimeout(resolve, 60_000));", "timed_out", /ran past its 3s timeout\. It left a command running, .*: bash "npm start"\. The next step begins/],
    ["a good result", 'await setResult("next", 7);', "execution_failed", /'only' ended, but the sandbox did not prove the end of what it left running: bash "npm start"\. The step fails/],
])("a script leaves a command and has %s: it keeps its own error and names the command", { timeout: 60_000 }, async (_what, source, code, message) => {
    let left = [];
    const openTools = async () => ({ call: async () => { left = ["wf-left"]; }, close: async () => {}, describeSandboxCall: id => (id === "wf-left" ? 'bash "npm start"' : undefined) });
    // The command never ends.
    const openScriptSandbox = sandbox => ({ ...sandbox, live: async mine => [...await sandbox.live(mine), ...left],
        end: async ids => ({ ...await sandbox.end(ids.filter(id => id !== "wf-left")), left }) });
    await withStep({ timeoutSeconds: 3, source: `await callTool("bash", {});${source}`, outputSchema: { type: "integer" }, openTools, openScriptSandbox }, async ({ execute }) => {
        const { result } = await execute();
        expect(result.outcome).toBe(code);
        expect(JSON.parse(result.valueText).message).toMatch(message);
    });
});

it("a sandbox that never proves the end does not hold the step for ever, and the step says it", { timeout: 60_000 }, async () => {
    await withStep({ timeoutSeconds: 1, scriptOverrunMs: 500, openScriptSandbox: withLeft([], unavailable) }, async ({ execute, otherWorkerStarts }) => {
        await otherWorkerStarts();
        await later(1_600);
        const outcome = await execute();
        expect(outcome).toMatchObject({ kind: "result", attempt: 1, result: { outcome: "execution_failed" } });
        expect(outcome.result.valueText).toContain("ran past its 1s timeout, and the sandbox did not prove the end of what it left running");
    });
});

it("a full sandbox: the step says how much time it has, and ends with its time", { timeout: 60_000 }, async () => {
    await withStep({ timeoutSeconds: 2 }, async ({ scripts, execute }) => {
        scripts.places = 0;
        const full = await execute();
        expect(full).toMatchObject({ kind: "wait", attempt: 0 });
        expect(full.remainingMs).toBeGreaterThan(0);
        expect(full.remainingMs).toBeLessThan(2_000);
        await later(full.remainingMs);
        expect(await execute()).toMatchObject({ ...timedOut, attempt: 0 });
    });
});

it.each([["a tool changed", changed], ["the tools do not open", new Error("No tools here.")]])(
    "another worker started a newer attempt, and here %s: this decides nothing", { timeout: 60_000 }, async (_when, error) => {
        await withStep({ openTools: async (_options, step) => { await step.otherWorkerStarts(); throw error; } }, async ({ execute, record, state }) => {
            const outcome = await execute();
            expect(outcome).toMatchObject({ kind: "result", attempt: 0 });
            expect(await record(outcome)).toMatchObject({ won: false, old: true });
            expect(await state()).toEqual({ pending: true, attempt: 1, run: "running" });
        });
    });

it.each([[true, { pending: true, attempt: 1, run: "running" }], [false, { pending: false, attempt: 0, run: "paused" }]])(
    "a pause that the database did not take is asked again for its own attempt only (a newer one is there: %s)", { timeout: 60_000 }, async (newer, after) => {
        await withStep({ openTools: async () => { throw changed; } }, async ({ h, execute, record, state, otherWorkerStarts }) => {
            h.control.hook = async ({ sql, params, query }) => {
                if (/winner\s*=\s*'tool_changed'/.test(sql)) throw new Error("The connection broke.");
                return await query(sql, params);
            };
            const outcome = await execute();
            h.control.hook = null;
            expect(outcome).toMatchObject({ kind: "tool_changed", attempt: 0 });
            if (newer) await otherWorkerStarts();
            expect(await record(outcome)).toMatchObject(newer ? { won: false, old: true } : { won: true });
            expect(await state()).toMatchObject(after);
        });
    });

it("a plan from before the sandbox scripts never gets the answer to wait", { timeout: 60_000 }, async () => {
    await withStep({}, async ({ scripts, execute }) => {
        scripts.places = 0;
        const outcome = await execute({ workflowSessionId: undefined });
        expect(outcome).toMatchObject({ kind: "result", result: { outcome: "execution_failed" } });
        expect(outcome.result.valueText).toMatch(/requires managed sandbox script execution/);
        expect(scripts.scripts.size).toBe(0);
    });
});

const SLOW = "await new Promise(resolve => setTimeout(resolve, 3_000)); await setResult('next', null);";
it.each([[3, 2], [12, 8], [2, 1], [1, 1]])("with %i slots of the worker, %i scripts run in sandboxes, and the others ask again", { timeout: 60_000 }, async (activitySlots, most) => {
    await withStep({ source: SLOW, activitySlots }, async ({ enter, execute, scripts }) => {
        const steps = [undefined];
        for (let ordinal = 2; ordinal <= most + 2; ordinal += 1) steps.push(await enter(ordinal));
        const run = nodeExecutionId => execute(nodeExecutionId ? { nodeExecutionId } : {});
        const outcomes = await Promise.all(steps.map(run));
        expect(outcomes.filter(({ kind }) => kind === "result")).toHaveLength(most);
        const waiting = steps.filter((_, index) => outcomes[index].kind === "wait");
        expect(waiting).toHaveLength(2);
        expect(scripts.scripts.size).toBe(most);
        // Each ended script gave its slot back.
        for (const step of waiting) expect(await run(step)).toMatchObject({ kind: "result", attempt: 1 });
    });
});

it("the time of the step ends while no slot of the worker is free", { timeout: 60_000 }, async () => {
    await withStep({ source: SLOW, activitySlots: 1, timeoutSeconds: 5 }, async ({ enter, execute, h, log }) => {
        const first = execute();
        while (!log.includes("start")) await later(20);
        const nodeExecutionId = await enter(2);
        // It has waited for almost all of its time already.
        await h.q("UPDATE SCHEMA.workflow_node_executions SET entered_at = entered_at - interval '4 seconds' WHERE node_execution_id = $1", [nodeExecutionId]);
        const full = await execute({ nodeExecutionId });
        expect(full).toMatchObject({ kind: "wait", attempt: 0 });
        expect(full.remainingMs).toBeLessThanOrEqual(1_000);
        await later(full.remainingMs);
        expect(await execute({ nodeExecutionId })).toMatchObject({ ...timedOut, attempt: 0 });
        expect(await first).toMatchObject({ kind: "result", result: { outcome: "next" } });
    });
});

it("a second delivery that fails before it prepared anything decides nothing for a newer attempt", { timeout: 60_000 }, async () => {
    await withStep({ beforeBinding: async step => { await step.otherWorkerStarts(); throw new Error("The binding cannot be read."); } }, async ({ execute, record, state }) => {
        const outcome = await execute();
        expect(outcome).toMatchObject({ kind: "result", result: { outcome: "execution_failed" }, attempt: 0 });
        expect(await record(outcome)).toMatchObject({ won: false, old: true });
        expect(await state()).toEqual({ pending: true, attempt: 1, run: "running" });
    });
});

it("an execution that cannot read its step asks again", { timeout: 60_000 }, async () => {
    await withStep({}, async ({ h, execute }) => {
        vi.spyOn(h.store, "readNodeExecution").mockRejectedValueOnce(new Error("The connection broke."));
        expect(await execute()).toEqual({ kind: "wait", error: "The connection broke." });
        expect(await execute()).toMatchObject({ kind: "result", result: { outcome: "next" }, attempt: 1 });
    });
});

const noClose = async () => ({ call: async () => null, close: async () => { throw new Error("The task did not stop."); } });
it("tools that do not close: a timeout and a cancellation stay, a success becomes a failure", { timeout: 60_000 }, async () => {
    await withStep({ source: SLOW, timeoutSeconds: 1, openTools: noClose }, async ({ execute }) => {
        expect(await execute()).toMatchObject({ ...timedOut, attempt: 1 });
    });
    await withStep({ source: SLOW, openTools: noClose }, async ({ execute, log }) => {
        expect(await execute({ isCancelled: () => log.includes("start") })).toMatchObject({ kind: "result", result: { outcome: "cancelled" }, attempt: 1 });
    });
    await withStep({ openTools: noClose }, async ({ execute }) => {
        const outcome = await execute();
        expect(outcome).toMatchObject({ kind: "result", result: { outcome: "execution_failed" }, attempt: 1 });
        expect(outcome.result.valueText).toMatch(/The task did not stop/);
    });
});

const never = () => new Promise(() => {});
it.each(["the sandbox does not open", "the first exchange gets no answer", "the database does not admit the attempt"])(
    "%s: the slot of the worker is free soon after the end of the time", { timeout: 60_000 }, async what => {
        let hang = true;
        const signals = [];
        const watches = new Set();
        const { setInterval, clearInterval } = globalThis;
        vi.stubGlobal("setInterval", (run, ms, ...args) => { const timer = setInterval(run, ms, ...args); if (ms === 250) watches.add(timer); return timer; });
        vi.stubGlobal("clearInterval", timer => { watches.delete(timer); clearInterval(timer); });
        await withStep({ timeoutSeconds: 2, activitySlots: 1, scriptOverrunMs: 500,
            openScriptSandbox: sandbox => (hang && what === "the sandbox does not open" ? never() : { ...sandbox, run: call => {
                signals.push(call.signal);
                return sandbox.run({ ...call, onSend: channel => call.onSend({ ...channel, exchange: (message, signal) => {
                    signals.push(signal);
                    return channel.exchange(message, signal);
                } }) });
            } }) }, async ({ h, scripts, enter, execute, record, log }) => {
            if (what === "the first exchange gets no answer") scripts.exchange = never;
            if (what === "the database does not admit the attempt") vi.spyOn(h.store, "enterScript").mockImplementationOnce(never);
            const from = Date.now();
            const outcome = await execute();
            expect(Date.now() - from).toBeLessThan(4_000);
            expect(outcome).toMatchObject({ ...timedOut, attempt: 0 });
            expect(await record(outcome)).toMatchObject({ won: true, outcome: "timed_out" });
            expect(log).not.toContain("start");
            // Nothing of the execution goes on.
            expect(signals.length).toBeGreaterThanOrEqual(what === "the sandbox does not open" ? 0 : 2);
            expect(signals.every(signal => signal.aborted)).toBe(true);
            expect(watches.size).toBe(0);
            hang = false;
            delete scripts.exchange;
            expect(await execute({ nodeExecutionId: await enter(2) })).toMatchObject({ kind: "result", result: { outcome: "next" }, attempt: 1 });
        }).finally(() => vi.unstubAllGlobals());
    });

it("the database admits the attempt after its execution gave up: the next execution ends the step, and no script starts", { timeout: 60_000 }, async () => {
    await withStep({ timeoutSeconds: 1, scriptOverrunMs: 300 }, async ({ h, execute, record, state, log }) => {
        h.control.hook = async ({ sql, params, query }) => {
            if (/SET effect_attempts = effect_attempts \+ 1/.test(sql)) await later(4_000);
            return await query(sql, params);
        };
        const outcome = await execute();
        expect(outcome).toMatchObject({ ...timedOut, attempt: 0 });
        h.control.hook = null;
        await vi.waitFor(async () => expect(await state()).toMatchObject({ pending: true, attempt: 1 }), { timeout: 10_000 });
        expect(await record(outcome)).toMatchObject({ won: false, old: true });
        const next = await execute();
        expect(next).toMatchObject({ ...timedOut, attempt: 1 });
        expect(await record(next)).toMatchObject({ won: true, outcome: "timed_out" });
        await later(500);
        expect(log).not.toContain("start");
    });
});
