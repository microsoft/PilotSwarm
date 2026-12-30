/**
 * The commands of a Workflow step in a sandbox and the step in the database (PostgreSQL): an old attempt and a decided step write
 * no command and take no channel, and the controller hears which decided steps still have an open one. Real processes.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { ToolsSandboxDispatcher, createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../src/tools-sandbox-journal.ts";
import { ToolsSandboxProviderRegistry } from "../../src/null-tools-sandbox.ts";
import { computeToolsSandboxCatalogDigest } from "../../src/tools-sandbox.ts";
import { deriveInjectiveWorkflowCallId, isCallOfWorkflowScript } from "../../src/tools-sandbox-routing.ts";
import { workflowAgentChildSessionId, workflowAgentSessionId } from "../../src/workflow/agent-ids.ts";
import { ToolsSandboxCleanupProcessor } from "../../src/tools-sandbox-cleanup.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../src/workflow/runtime.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const owner = { provider: "test", subject: "step-commands-owner" };
const stale = { code: "STALE_EPOCH" };
const terminal = { done: { type: "terminal", outcome: "succeeded" }, failed: { type: "terminal", outcome: "failed" } };

async function withRun(states, run, more = {}) {
    const env = getEnv();
    const h = await openWorkflowStore(env);
    const processes = new SupervisedProcessToolsSandboxProvider();
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(processes);
    const sandbox = { toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
        resolvedToolsSandboxProfile: { providerId: processes.id, profileId: "proc-runtime24", profileRevision: "r1" } };
    try {
        const parent = randomUUID();
        await h.catalog.createSession(parent, { owner, ...sandbox });
        const host = { store: h.store, catalog: h.catalog, scripts: true, sandboxScripts: async () => true,
            duroxideClient: { startOrchestrationVersioned: async () => {}, getStatus: async () => ({ status: "Running" }), enqueueEvent: async () => {} } };
        const yaml = JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "commands", version: "1.0.0" }, initial: Object.keys(states)[0], ...more, states: { ...states, ...terminal } });
        const saved = (await saveSessionWorkflowDefinition(host, { ownerSessionId: parent, name: "commands", yaml, expected: null, actor: { kind: "session", sessionId: parent }, operationId: randomUUID(), by: "session" })).receipt;
        expect(saved.valid, JSON.stringify(saved.diagnostics)).toBe(true);
        const { workflowId, runId } = await startSessionWorkflowDefinition(host, { ownerSessionId: parent, definition: { definitionId: saved.definitionId }, inputs: {},
            binding: { parentSessionId: parent, policy: "node-parent-tools-v1", owner, config: {}, capabilities: { revision: 0, selections: [] }, sourceRevisions: {}, excludedTools: [],
                boundAgentFingerprint: "base", agentStepTools: "selections", tools: [] },
            actor: { kind: "agent", sessionId: parent }, operationId: randomUUID(), owner });
        await h.store.beginRun(runId, { sessionId: workflowId }, { deadlineSeconds: 600 });
        const enter = async (nodeId, { ordinal = 1, scopeId = "root", nodeType = "script", predecessorId = null, ...more } = {}) => {
            const nodeExecutionId = nodeExecutionIdFor(runId, scopeId, nodeId, ordinal);
            await h.store.enterNode({ runId, nodeExecutionId, nodeId, scopeId, ordinal, nodeType, predecessorId, arrivalRoute: null, inputText: "{}", kvRevision: 1,
                waitSeconds: null, immediate: null, ...(typeof more.agent === "function" ? { agent: more.agent(nodeExecutionId) } : {}) });
            return nodeExecutionId;
        };
        const decide = nodeExecutionId => h.store.completeNode(nodeExecutionId, { outcome: "next", resultKind: "business", valueText: "null", winner: "effect" });
        const tools = [{ name: "spawn_tree", inputSchema: { type: "object" } }];
        const catalog = { ref: "proc-runtime24:r1:agent", digest: computeToolsSandboxCatalogDigest(tools), tools };
        const worker = ownerId => {
            const dispatcher = new ToolsSandboxDispatcher({ providers, authority: createCmsToolsSandboxAuthorityStore(h.catalog), journal: createCmsManagedToolCallJournalStore(h.catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(h.catalog), ownerId });
            return {
                /** Leaves a process running under this name. */
                leave: (callId, { sessionId = workflowId, turnId = null, ...more } = {}) => dispatcher.invoke({ sessionId, role: "agent", callId, turnId, sourceCallId: callId, executionClass: "write",
                    name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: callId.slice(-8) }, catalog, ...more }),
                end: (callIds, more) => dispatcher.endCalls({ sessionId: workflowId, which: call => callIds.includes(call.callId), catalog, ...more }),
            };
        };
        const epoch = async () => Number((await h.q("SELECT agent_lease_epoch FROM SCHEMA.session_sandbox_bindings WHERE session_id = $1", [workflowId]))[0].agent_lease_epoch ?? 0);
        const rows = async () => Object.fromEntries((await h.q("SELECT call_id, cancel_requested_at IS NOT NULL AS ordered FROM SCHEMA.managed_tool_calls")).map(row => [row.call_id, row.ordered]));
        await run({ h, processes, workflowId, runId, sandbox, parent, enter, decide, epoch, rows, one: worker("one"), two: worker("two"),
            callOf: (nodeExecutionId, attempt = 1, callOrdinal = 1) => deriveInjectiveWorkflowCallId({ workflowRunId: runId, nodeExecutionId, attempt, callOrdinal }).callId,
            open: async ids => Object.fromEntries((await h.store.stepsWithOpenCommands(runId, workflowId, ids, isCallOfWorkflowScript)).map(step => [step.nodeExecutionId, step.tools])) });
    } finally {
        await processes.shutdownAll();
        await h.stop();
    }
}
const script = next => ({ type: "script", source: 'await setResult("next", null);', transition: { next: { next, failure: "failed" } } });

it("an old attempt, and an attempt of a decided step, write no command and take no channel", { timeout: 120_000 }, async () => {
    await withRun({ only: script("done") }, async ({ h, enter, decide, epoch, rows, one, two, callOf }) => {
        const step = await enter("only");
        const at = attempt => ({ workflowStep: { nodeExecutionId: step, attempt } });
        expect(await h.store.enterScript(step, () => {})).toMatchObject({ entered: true, attempt: 1 });
        await one.leave(callOf(step), at(1));
        expect(await epoch()).toBe(1);

        // Two workers saw attempt 1. The second one takes the channel and starts attempt 2.
        await two.end([callOf(step)], at(1));
        expect(await epoch()).toBe(2);
        await expect(h.store.enterScript(step, () => {}, { after: 1, leaseEpoch: 1 })).resolves.toMatchObject({ entered: false });
        await expect(h.store.enterScript(step, () => {}, { after: 1, leaseEpoch: 2 })).resolves.toMatchObject({ entered: true, attempt: 2 });
        await two.leave(callOf(step, 2), at(2));
        // The first one comes late: it takes nothing from the second one, and what the first attempt still sends is refused.
        await expect(one.end([callOf(step, 2)], at(1))).rejects.toMatchObject(stale);
        await expect(one.leave(callOf(step, 1, 2), at(1))).rejects.toMatchObject(stale);
        await expect(two.leave(callOf(step, 1, 3), at(1))).rejects.toMatchObject(stale);
        expect(await epoch()).toBe(2);

        await decide(step);
        await expect(two.leave(callOf(step, 2, 2), at(2))).rejects.toMatchObject({ ...stale, message: expect.stringMatching(/step is over/) });
        expect(Object.keys(await rows()).sort()).toEqual([callOf(step), callOf(step, 2)].sort());
    });
});

it("a late execution orders the end of nothing that a newer attempt has", { timeout: 120_000 }, async () => {
    await withRun({ only: script("done") }, async ({ h, enter, rows, one, two, callOf }) => {
        const step = await enter("only");
        const at = { workflowStep: { nodeExecutionId: step, attempt: 1 } };
        await h.store.enterScript(step, () => {});
        await one.leave(callOf(step), at);
        // The second worker has its place for attempt 2, and starts it while the first one is on its way to the channel.
        await two.leave(callOf(step, 2), at);
        const both = [callOf(step), callOf(step, 2)];
        const acquire = h.catalog.beginToolsSandboxAcquire.bind(h.catalog);
        const channel = vi.spyOn(h.catalog, "beginToolsSandboxAcquire").mockImplementationOnce(async input => {
            await expect(h.store.enterScript(step, () => {}, { after: 1, leaseEpoch: 2 })).resolves.toMatchObject({ entered: true, attempt: 2 });
            return await acquire(input);
        });
        await expect(one.end(both, at)).rejects.toMatchObject(stale);
        expect(channel).toHaveBeenCalledTimes(1);
        expect(await rows()).toEqual({ [callOf(step)]: true, [callOf(step, 2)]: false });
        // Now attempt 2 has begun, and the late one does not come to the channel at all.
        await expect(one.end(both, at)).rejects.toMatchObject(stale);
        expect(await rows()).toMatchObject({ [callOf(step, 2)]: false });
        expect(channel).toHaveBeenCalledTimes(1);
        channel.mockRestore();
    });
});

it("a decided step tells its open commands and orders their end; a parallel step tells those of its branches, and only of its own", { timeout: 120_000 }, async () => {
    const branch = name => ({ initial: name, states: { [name]: { ...script(`${name}_end`), transition: { next: { next: `${name}_end`, failure: `${name}_bad` } } },
        [`${name}_end`]: { type: "terminal", outcome: "succeeded" }, [`${name}_bad`]: { type: "terminal", outcome: "failed" } } });
    await withRun({ before: script("both"), both: { type: "parallel", branches: { left: branch("left"), right: branch("right") }, transition: { next: { joined: "done", blocked: "failed", failure: "failed" } } } },
        async ({ h, enter, decide, rows, one, callOf, open }) => {
            const before = await enter("before");
            const both = nodeExecutionIdFor((await h.store.readNodeExecution(before)).runId, "root", "both", 1);
            const left = await enter("left", { scopeId: `${both}#0` }), right = await enter("right", { scopeId: `${both}#1` });
            await one.leave(callOf(before));
            await one.leave(callOf(left));
            expect(await open([before, left, right]), "a step that is not decided holds nothing back").toEqual({});
            for (const id of [before, left, right]) await decide(id);
            expect(await rows()).toEqual({ [callOf(before)]: false, [callOf(left)]: false });
            expect(await open([left, right]), "the right branch does not wait for the left one").toEqual({ [left]: ["spawn_tree"] });
            expect(await rows()).toEqual({ [callOf(before)]: false, [callOf(left)]: true });
            await h.q(`INSERT INTO SCHEMA.workflow_node_executions (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, state, outcome, result_kind, winner, completed_at, entered_at, input, input_sha256, kv_revision, output)
                SELECT $1, run_id, 'root', 'both', 1, 'parallel', 'completed', 'joined', 'business', 'controller', now(), now(), '{}', input_sha256, 1, 'null' FROM SCHEMA.workflow_node_executions WHERE node_execution_id = $2`, [both, left]);
            expect(await open([both])).toEqual({ [both]: ["spawn_tree"] });
            await one.end([callOf(before), callOf(left)]);
            await vi.waitFor(async () => expect(await open([before, both])).toEqual({}), { timeout: 10_000 });
        });
});

it("an end with a wrong output waits for the commands of the step before, also when a pause comes before its finish", { timeout: 120_000 }, async () => {
    const report = { type: "terminal", outcome: "succeeded", output: "text", outputSchema: { $ref: "#/schemas/Number" } };
    await withRun({ only: script("report"), report, repair: script("done") }, async ({ h, workflowId, runId, enter, decide, one, callOf }) => {
        const activities = new Map();
        registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned() {} }, { store: h.store, catalog: h.catalog, enabled: () => true });
        const ask = (name, input) => activities.get(WORKFLOW_ACTIVITIES[name])({ isCancelled: () => false, traceWarn() {}, traceInfo() {}, getClient: () => null }, { runId, ...input });
        const only = await enter("only");
        await one.leave(callOf(only));
        await decide(only);
        const terminalNodeExecutionId = await enter("report", { nodeType: "terminal", predecessorId: only });
        const paused = pause => h.store.setRunPaused({ workflowSessionId: workflowId, runId, pause, operationId: `pause-${pause}`, requestSha256: `${pause}`, actor: { kind: "agent", sessionId: "s" }, reason: null });
        await paused(true);
        const finish = () => ask("finish", { terminalNodeExecutionId, routeOutputErrors: true });
        expect((await finish()).routed).toMatchObject({ nodeExecutionId: terminalNodeExecutionId, code: "invalid_output", waits: true });
        const look = async () => { const { collected, held = [] } = await ask("collect", { nodeExecutionIds: [terminalNodeExecutionId] }); return [collected.length, held.length]; };
        expect(await look(), "a paused run holds nothing, because it routes nothing").toEqual([1, 0]);
        await paused(false);
        expect(await look()).toEqual([0, 1]);
        await one.end([callOf(only)]);
        await vi.waitFor(async () => expect(await look()).toEqual([1, 0]), { timeout: 10_000 });
        expect((await finish()).routed.waits).toBeUndefined();
    }, { catchAll: "repair", schemas: { Number: { type: "integer" } } });
});

it("the clean-up ends a call of a script whose worker is gone soon after the order, also while other scripts of the run go on", { timeout: 120_000 }, async () => {
    await withRun({ only: script("done") }, async ({ h, workflowId, enter, one, callOf, processes }) => {
        const call = callOf(await enter("only"));
        await one.leave(call);
        const due = async () => (await h.catalog.claimObservableRunningManagedJobCalls({ providerIds: [processes.id], observeIntervalSeconds: 0.05, now: new Date(Date.now() + 1_000) }))
            .map(({ callId, cancelRequested }) => [callId, cancelRequested]);
        await h.q("UPDATE SCHEMA.sessions SET state = 'running' WHERE session_id = $1", [workflowId]);
        const ordered = ago => h.q("UPDATE SCHEMA.managed_tool_calls SET status = 'pending', job_observed_at = NULL, cancel_requested_at = now() - make_interval(secs => $2) WHERE call_id = $1", [call, ago]);
        await ordered(10);
        expect(await due(), "its worker can still end it").toEqual([]);
        await ordered(120);
        expect(await due()).toEqual([[call, true]]);
    });
});

it("the clean-up ends an open call of a tool server only when no parallel branch has one, and a shell command at once", { timeout: 120_000 }, async () => {
    const branch = name => ({ initial: name, states: { [name]: { ...script(`${name}_end`), transition: { next: { next: `${name}_end`, failure: `${name}_bad` } } },
        [`${name}_end`]: { type: "terminal", outcome: "succeeded" }, [`${name}_bad`]: { type: "terminal", outcome: "failed" } } });
    await withRun({ both: { type: "parallel", branches: { left: branch("left"), right: branch("right") }, transition: { next: { joined: "done", blocked: "failed", failure: "failed" } } } },
        async ({ h, workflowId, runId, enter, one, callOf, processes }) => {
            const both = nodeExecutionIdFor(runId, "root", "both", 1);
            const left = callOf(await enter("left", { scopeId: `${both}#0` })), right = callOf(await enter("right", { scopeId: `${both}#1` }));
            for (const [call, jobTag] of [[left, "left"], [right, "right"]]) {
                one.leave(call, { arguments: { mode: "block", jobTag } }).catch(() => undefined);
                await vi.waitFor(async () => expect(await processes.observeJobStarted(jobTag)).toBe(true), { timeout: 30_000 });
            }
            /** The left script ended two minutes ago, and its worker waits for the call of the right one. A paused run, or one that goes on. */
            const pass = async (state, toolName) => {
                await h.q("UPDATE SCHEMA.sessions SET state = $2 WHERE session_id = $1", [workflowId, state]);
                await h.q("UPDATE SCHEMA.managed_tool_calls SET tool_name = $2, job_observed_at = NULL, cancel_requested_at = now() - interval '2 minutes' WHERE call_id = $1", [left, toolName]);
                await new ToolsSandboxCleanupProcessor({ catalog: h.catalog, getProvider: () => processes, listLocalProviderIds: () => [processes.id] }).drain();
                return [await processes.observeJobTreeAlive("left"), await processes.observeJobTreeAlive("right")];
            };
            for (const state of ["running", "waiting"]) expect(await pass(state, "server_tool"), state).toEqual([true, true]);
            expect(await pass("running", "bash"), "a shell command has its own process").toEqual([false, true]);

            // The same for a server, when the call of the right script is over.
            const again = callOf(await enter("left", { scopeId: `${both}#0`, ordinal: 2 }));
            one.leave(again, { arguments: { mode: "block", jobTag: "again" } }).catch(() => undefined);
            await vi.waitFor(async () => expect(await processes.observeJobStarted("again")).toBe(true), { timeout: 30_000 });
            await h.q("UPDATE SCHEMA.managed_tool_calls SET tool_name = 'server_tool', cancel_requested_at = now() - interval '2 minutes' WHERE call_id = $1", [again]);
            await pass("running", "bash");
            expect(await processes.observeJobTreeAlive("again")).toBe(true);
            await one.end([right]);
            await h.q("UPDATE SCHEMA.managed_tool_calls SET job_observed_at = NULL WHERE call_id = $1", [again]);
            await pass("running", "bash");
            expect(await processes.observeJobTreeAlive("again")).toBe(false);
        });
});

it("an agent's report orders the end of the commands of its turn, and only a session that goes on keeps those of earlier turns", { timeout: 120_000 }, async () => {
    const review = { type: "agent", session: "continue", invoke: { prompt: "Look." }, outcomes: ["next"], timeoutSeconds: 60, transition: { next: { next: "done", failure: "failed" } } };
    await withRun({ goesOn: review, ownSession: { ...review, session: "new" } }, async ({ h, workflowId, runId, sandbox, parent, enter, one, rows, open }) => {
        for (const [nodeId, childOf, kept] of [["goesOn", () => workflowAgentSessionId(runId, "root", "goesOn", 1), true], ["ownSession", workflowAgentChildSessionId, false]]) {
            let child;
            const step = await enter(nodeId, { nodeType: "agent", agent: id => ({ childSessionId: child = childOf(id), controllingSessionId: parent, task: { source: "prompt", prompt: "Look." },
                outcomes: ["next"], outputSchema: null, timeoutSeconds: 60 }) });
            await h.catalog.createSession(child, { parentSessionId: workflowId, owner, ...sandbox });
            const of = turnId => ({ sessionId: child, turnId, workflowStep: { nodeExecutionId: step } });
            await one.leave(`${nodeId}-server`, of("turn-1"));
            await one.leave(`${nodeId}-build`, of("turn-2"));
            // An agent that the agent of the step started.
            const helper = randomUUID();
            await h.catalog.createSession(helper, { parentSessionId: child, owner, ...sandbox });
            await one.leave(`${nodeId}-helper`, { ...of("turn-1"), sessionId: helper });
            expect(await h.store.completeAgentNode({ childSessionId: child, nodeExecutionId: step, operationId: "report", call: { outcome: "next", output: null }, sandboxTurnId: "turn-2" })).toMatchObject({ kind: "accepted" });
            expect(await rows()).toMatchObject({ [`${nodeId}-server`]: false, [`${nodeId}-build`]: true });
            await expect(one.leave(`${nodeId}-late`, of("turn-2"))).rejects.toMatchObject(stale);
            expect((await open([step]))[step]).toHaveLength(kept ? 2 : 3);
            expect(await rows()).toMatchObject({ [`${nodeId}-server`]: !kept, [`${nodeId}-helper`]: true });
            if (!kept) continue;
            // Its next visit ends without a report. What this visit and its helper started ends, and the server from before stays.
            const again = await enter(nodeId, { ordinal: 2, nodeType: "agent", agent: () => ({ childSessionId: child, controllingSessionId: parent, task: { source: "prompt", prompt: "Look." },
                outcomes: ["next"], outputSchema: null, timeoutSeconds: 60 }) });
            const more = { workflowStep: { nodeExecutionId: again } };
            await one.leave(`${nodeId}-late-build`, { ...of("turn-3"), ...more });
            await one.leave(`${nodeId}-late-help`, { ...of("turn-3"), ...more, sessionId: helper });
            expect((await h.store.readWorkflowLineage(helper)).agentRoot).toMatchObject({ nodeExecutionId: again, distance: 1 });
            await h.store.completeNode(again, { outcome: "timed_out", resultKind: "runtime_error", valueText: JSON.stringify({ code: "timed_out", message: "Late." }), winner: "deadline" });
            // The third one is the build of the first visit, whose end was ordered.
            expect((await open([again]))[again]).toHaveLength(3);
            expect(await rows()).toMatchObject({ [`${nodeId}-server`]: false, [`${nodeId}-late-build`]: true, [`${nodeId}-late-help`]: true });
            // What the helper starts after the visit belongs to no step.
            await one.leave(`${nodeId}-own-work`, { sessionId: helper, turnId: "turn-4" });
            expect((await open([again]))[again]).toHaveLength(3);
            expect(await rows()).toMatchObject({ [`${nodeId}-own-work`]: false });
            await expect(one.leave(`${nodeId}-too-late`, { ...of("turn-3"), ...more, sessionId: helper })).rejects.toMatchObject(stale);
        }
    });
});
