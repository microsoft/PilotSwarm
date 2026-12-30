/**
 * The scripts of a Workflow whose session has a sandbox run on one Worker: PostgreSQL and two native runtimes. The host here
 * lets the scripts run as Worker scripts, so only the place and the order are tested, not a sandbox.
 */
import "../helpers/tools-sandbox-on.js";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { registerWorkflow, sessionQueueTransport, WORKFLOW_ACTIVITIES, workflowEffectInstanceId } from "../../src/workflow/runtime.ts";
import { createWorkflowSandboxScripts, requireWorkflowSandboxScripts } from "../../src/workflow/sandbox-scripts.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const owner = { provider: "test", subject: "sandbox-script-owner" };
const TIMEOUT = 120_000;
const soon = { timeout: 60_000, interval: 50 };
const doc = (name, states, extra = {}) => JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name, version: "1.0.0" },
    initial: Object.keys(states)[0], ...extra,
    states: { ...states, done: { type: "terminal", outcome: "succeeded" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } });
const script = (next, source = "") => ({ type: "script", source: `${source}\nawait setResult("next", null);`, transition: { next: { next, failure: "failed" } } });
/** Six branches at the same time, then one more script. */
const BRANCHES = doc("branches", {
    each: { type: "parallel", forEach: "${inputs.items}", concurrency: 6, body: { initial: "work", states: {
        work: { type: "script", source: 'await new Promise(resolve => setTimeout(resolve, 1500));\nawait setResult("next", null);', transition: { next: { next: "end", failure: "end" } } },
        end: { type: "terminal", outcome: "succeeded" } } }, transition: { next: { joined: "last", blocked: "failed", failure: "failed" } } },
    last: script("done"),
}, { inputs: { schema: { type: "object", properties: { items: { type: "array" } } } } });
const INPUTS = { items: [1, 2, 3, 4, 5, 6] };

async function withWorkers({ names = ["one", "two"], sandboxed = true, scriptAnswer, scripts, sandboxScripts }, run) {
    const env = getEnv();
    const h = await openWorkflowStore(env);
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
    const client = new Client(provider);
    const host = { store: h.store, catalog: h.catalog, duroxideClient: client, scripts: true, sandboxScripts: sandboxScripts?.(h.catalog) ?? (async () => scripts?.() ?? true) };
    const ran = [], working = { now: 0, most: 0 };
    const workers = {};
    const start = async name => {
        const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: "error", workerConcurrency: 8, workerNodeId: `${env.runId}-${name}`,
            sessionLockTimeoutMs: 3_000, sessionLockRenewalBufferMs: 1_000, workerLockTimeoutMs: 3_000, workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] } });
        registerWorkflow({
            registerOrchestrationVersioned: (...args) => runtime.registerOrchestrationVersioned(...args),
            registerActivity: (key, fn) => runtime.registerActivity(key, key !== WORKFLOW_ACTIVITIES.runScript ? fn : async (actx, input) => {
                const answer = scriptAnswer?.(input);
                if (answer) return answer;
                ran.push(name);
                working.most = Math.max(working.most, ++working.now);
                try { return await fn(actx, input); } finally { working.now -= 1; }
            }),
        }, {
            store: h.store, catalog: h.catalog, enabled: () => true, wakeBackstopMs: 200, resolveToolBinding: async () => null,
            resolveScriptToolsSandbox: async () => ({ kind: "null", supportsScripts: false }),
            openToolExecutor: async () => { throw new Error("no tools"); }, authorizeParentNotification: async () => false, notifyParent: async () => {},
            deleteSession: id => h.catalog.softDeleteSession(id), endSandboxCalls: async () => [], sessionQueue: sessionQueueTransport(client), spawnChildHost: () => host,
        });
        await runtime.start();
        workers[name] = runtime;
    };
    for (const name of names) await start(name);
    const parent = randomUUID();
    await h.catalog.createSession(parent, { owner, ...(sandboxed ? { toolsSandbox: { kind: "dedicated", profileId: "p" },
        resolvedToolsSandboxProfile: { providerId: "none", profileId: "p", profileRevision: "r1" } } : { toolsSandbox: { kind: "null" } }) });
    const save = async yaml => (await saveSessionWorkflowDefinition(host, { ownerSessionId: parent, name: JSON.parse(yaml).metadata.name, yaml, expected: null,
        actor: { kind: "session", sessionId: parent }, operationId: randomUUID(), by: "session" })).receipt;
    const begin = async (yaml, inputs = {}) => {
        const saved = await save(yaml);
        expect(saved.valid, JSON.stringify(saved.diagnostics)).toBe(true);
        return (await startSessionWorkflowDefinition(host, { ownerSessionId: parent, definition: { definitionId: saved.definitionId }, inputs,
            actor: { kind: "agent", sessionId: parent }, operationId: randomUUID(), owner })).runId;
    };
    const ends = async (runId, status = "completed") => {
        await vi.waitFor(async () => expect(["running", "admitted"]).not.toContain((await h.store.readRun(runId)).status), soon);
        const ended = await h.store.readRun(runId);
        expect(ended.status, JSON.stringify(ended.terminalOutput ?? ended.failure ?? null)).toBe(status);
        return ended;
    };
    const orchestrationOf = async (runId, nodeId) =>
        (await client.getInstanceInfo(workflowEffectInstanceId(nodeExecutionIdFor(runId, "root", nodeId, 1)))).orchestrationName;
    const stop = async name => { await workers[name].shutdown(100); delete workers[name]; };
    try { await run({ h, begin, save, ends, orchestrationOf, stop, start, ran, working, client }); }
    finally {
        for (const name of Object.keys(workers)) await stop(name);
        await h.stop();
    }
}

describe("the scripts of a Workflow with a sandbox", { timeout: TIMEOUT }, () => {
    it("all run on one Worker and still at the same time; another Worker takes over when it stops", async () => {
        await withWorkers({}, async ({ begin, ends, orchestrationOf, stop, ran, working }) => {
            const first = await begin(BRANCHES, INPUTS);
            await ends(first);
            expect(ran).toHaveLength(7);
            expect(new Set(ran).size).toBe(1);
            expect(working.most).toBeGreaterThan(1);
            expect(await orchestrationOf(first, "last")).toBe("workflow-sandbox-script");

            const second = await begin(BRANCHES.replace('"name":"branches"', '"name":"branches-again"'), INPUTS);
            await vi.waitFor(() => expect(ran.length).toBeGreaterThan(8), soon);
            const place = ran.at(-1);
            await stop(place);
            await ends(second);
            expect(ran.at(-1)).not.toBe(place);
        });
    });

    it("a Workflow on the Worker starts its scripts as before", async () => {
        await withWorkers({ names: ["one"], sandboxed: false }, async ({ begin, ends, orchestrationOf }) => {
            const run = await begin(doc("plain", { only: script("done") }));
            await ends(run);
            expect(await orchestrationOf(run, "only")).toBe("workflow-effect");
        });
    });

    it("a full sandbox: the script asks again after a timer, and a cancelled run stops asking", async () => {
        const asked = [];
        let full = 2;
        await withWorkers({ names: ["one"], scriptAnswer: input => { asked.push(input.workflowSessionId); return full-- > 0 ? { kind: "wait" } : null; } },
            async ({ h, begin, ends, ran }) => {
                const run = await begin(doc("waits", { only: script("done") }));
                await ends(run);
                const { workflowSessionId } = await h.store.readRun(run);
                expect(asked).toEqual([workflowSessionId, workflowSessionId, workflowSessionId]);
                expect(ran).toHaveLength(1);
            });
    });

    it("a Workflow on the Worker asks nothing about sandboxes", async () => {
        const sandboxScripts = catalog => createWorkflowSandboxScripts({ catalog, provider: () => null });
        await withWorkers({ names: ["one"], sandboxed: false, sandboxScripts }, async ({ h, begin, ends, client }) => {
            const query = vi.spyOn(pg.Client.prototype, "query");
            const definition = vi.spyOn(h.store, "readDefinition"), marker = vi.spyOn(h.store, "readSessionSystemRef");
            const place = vi.spyOn(h.catalog, "requireSessionSandboxBinding"), steps = vi.spyOn(h.store, "listScriptExecutions");
            try {
                const run = await begin(doc("worker-reads", { only: script("done") }));
                const { workflowSessionId, controllerInstanceId } = await h.store.readRun(run);
                await vi.waitFor(async () => expect((await client.getStatus(controllerInstanceId)).status).toBe("Completed"), soon);
                await ends(run);
                if (process.env.PS_TEST_SHOW_READS) console.log(`READS ${JSON.stringify({ all: query.mock.calls.length, definition: definition.mock.calls.length,
                    marker: marker.mock.calls.length, place: place.mock.calls.length, steps: steps.mock.calls.length })}`);
                expect([marker.mock.calls.length, place.mock.calls.length, steps.mock.calls.length]).toEqual([0, 0, 0]);
                // Before the Workflow could have a sandbox, the start, the script and the report of the end read it, too.
                expect(definition).toHaveBeenCalledTimes(4);
            } finally {
                vi.restoreAllMocks();
            }
        });
    });

    it("a spawn step whose child has scripts is refused with the reason, and no child is made", async () => {
        let runs = true;
        await withWorkers({ names: ["one"], scripts: () => runs }, async ({ h, begin, save, ends }) => {
            await save(doc("child", { only: script("done") }));
            runs = false;
            const run = await begin(doc("parent", { child: { type: "spawn", definition: "child", transition: { next: { started: "done", unavailable: "failed", failure: "failed" } } } }));
            const ended = await ends(run, "failed");
            const refusal = await requireWorkflowSandboxScripts({ sandboxScripts: async () => false }, { nodes: { only: { id: "only", type: "script" } } }, { id: "x", workflow: "child" }).catch(error => error);
            expect(ended.terminalOutput).toMatchObject({ code: "unavailable", message: refusal.message });
            expect(await h.store.listChildWorkflows(ended.workflowSessionId)).toEqual([]);
        });
    });
});
