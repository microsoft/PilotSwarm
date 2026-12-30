/** The orchestration of a script state in a sandbox session, and the one execution of a step on a Worker. */
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_IDENTITY } from "../helpers/no-sandbox-catalog.mjs";
import { registerWorkflow, WORKFLOW_ACTIVITIES, workflowSandboxScript } from "../../dist/workflow/runtime.js";

const BASE = { runId: "run", nodeExecutionId: "nx", controllerInstanceId: "controller" };
const INPUT = { ...BASE, workflowSessionId: "wf" };
const done = { kind: "result", result: { outcome: "next", resultKind: "business", valueText: "null", winner: "effect" } };
const task = (name, input, together) => ({ name, input, together, withTag(tag) { this.tag = tag; return this; } });
const ctx = { scheduleActivityTyped: task, scheduleActivityOnSessionTyped: task, scheduleTimer: ms => ({ timer: ms }) };

/** Every step that the orchestration schedules, with the answers in their order. */
function schedule(answers) {
    const steps = [];
    const run = workflowSandboxScript(ctx, INPUT);
    let next = run.next();
    while (!next.done) {
        const { withTag, ...step } = next.value;
        steps.push(step);
        const answer = step.name === WORKFLOW_ACTIVITIES.runScript ? answers.shift() : null;
        next = answer instanceof Error ? run.throw(answer) : run.next(answer);
    }
    return steps;
}
const tag = "pilotswarm.workflow-request.v1";
const ask = { name: "workflow.runScript", input: INPUT, together: "wf", tag };
const end = outcome => [{ name: "workflow.recordEffectResult", input: { ...BASE, outcome }, together: undefined, tag }, { name: "workflow.wake", input: BASE, together: undefined, tag }];

test("the script goes to the Worker of its Workflow, and each wait is a longer durable timer", () => {
    assert.deepEqual(schedule([done]), [ask, ...end(done)]);
    const waits = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000];
    assert.deepEqual(schedule([...waits.map(() => ({ kind: "wait" })), { kind: "completed" }]),
        [...waits.flatMap(timer => [ask, { timer }]), ask, ...end({ kind: "completed" })]);
});

test("a failure of the activity has no attempt, so it decides nothing for 70 minutes", () => {
    const failure = text => new Error(`Activity 'workflow.runScript' JS execution failed: GenericFailure, Error: ${text}`);
    assert.deepEqual(schedule([failure("The worker is gone."), done]), [ask, { timer: 1_000 }, ask, ...end(done)]);

    // The waits of an answer with an attempt, for example for a place, do not count.
    const full = Array.from({ length: 6 }, () => ({ kind: "wait", attempt: 0, remainingMs: 3_600_000 }));
    const steps = schedule([...full, ...Array.from({ length: 141 }, (_, index) => index % 2 ? failure("password=hunter2 is wrong") : { kind: "wait", error: "The connection broke." })]);
    const timers = steps.flatMap(step => step.timer ?? []);
    assert.equal(timers.slice(6).reduce((sum, timer) => sum + timer, 0), 70 * 60_000);
    const last = steps.slice(-2);
    assert.deepEqual(last.map(step => step.name), [WORKFLOW_ACTIVITIES.recordEffectResult, WORKFLOW_ACTIVITIES.wake]);
    const { outcome } = last[0].input;
    assert.deepEqual([outcome.kind, outcome.attempt, outcome.result.outcome], ["result", undefined, "execution_failed"]);
    assert.match(outcome.result.valueText, /The connection broke\./);
});

test("the last error of a step without an attempt names no secret", () => {
    const steps = schedule(Array.from({ length: 200 }, () => new Error("password=hunter2 is wrong")));
    assert.match(steps.at(-2).input.outcome.result.valueText, /password=<hidden> is wrong/);
});

test("an hour of waiting for a place is at most 125 questions", () => {
    const run = workflowSandboxScript(ctx, INPUT);
    let now = 0, asked = 0;
    for (let { value } = run.next(); now < 3_600_000; { value } = run.next({ kind: "wait" })) {
        if (value.timer) now += value.timer;
        else asked += 1;
    }
    assert.ok(asked > 100 && asked <= 125, `${asked} questions`);
});

test("no wait is longer than the time that the step still has", () => {
    const wait = remainingMs => ({ kind: "wait", attempt: 0, remainingMs });
    const timers = schedule([wait(60_000), wait(59_000), wait(57_000), wait(3_200), wait(0), { kind: "completed" }]).flatMap(step => step.timer ?? []);
    assert.deepEqual(timers, [1_000, 2_000, 4_000, 3_200, 1_000]);
});

test("the result of an old attempt is not stored, and the script asks again", () => {
    const run = workflowSandboxScript(ctx, INPUT);
    run.next();
    assert.equal(run.next({ ...done, attempt: 1 }).value.name, WORKFLOW_ACTIVITIES.recordEffectResult);
    assert.equal(run.next({ won: false, old: true }).value.timer, 1_000);
    assert.deepEqual(run.next().value.input, INPUT);
    assert.equal(run.next({ ...done, attempt: 2 }).value.input.outcome.attempt, 2);
    assert.equal(run.next({ won: true }).value.name, WORKFLOW_ACTIVITIES.wake);
});

test("a step that comes to a Worker twice runs once, and both get its answer", async () => {
    const activities = new Map();
    let reads = 0, open;
    const reading = new Promise(resolve => { open = resolve; });
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned() {} }, { catalog: {}, enabled: () => true, store: {
        readNodeExecution: async () => { reads += 1; await reading; return { nodeExecutionId: "nx", runId: "run", state: "completed" }; },
    } });
    const run = activities.get(WORKFLOW_ACTIVITIES.runScript);
    const context = { isCancelled: () => false, traceWarn() {}, getClient: () => null };
    const both = [run(context, INPUT), run(context, INPUT)];
    const other = run(context, { ...INPUT, nodeExecutionId: "nx-2" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    open();
    assert.deepEqual(await Promise.all(both), [{ kind: "completed" }, { kind: "completed" }]);
    await other;
    await run(context, INPUT);
    assert.equal(reads, 3, "a later delivery runs again");
    // A Workflow on the Worker keeps today's behavior.
    await Promise.all([run(context, BASE), run(context, BASE)]);
    assert.equal(reads, 5);
});

test("a script that two deliveries wait for stops only when both are cancelled", async () => {
    const activities = new Map();
    const node = { id: "slow", type: "script", outcomes: ["next"], timeoutSeconds: 60, source: "await new Promise(resolve => setTimeout(resolve, 60_000));" };
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned() {} }, { catalog: DEFAULT_IDENTITY, enabled: () => true, resolveToolBinding: async () => null,
        store: {
            readNodeExecution: async () => ({ nodeExecutionId: "nx", runId: "run", nodeId: "slow", ordinal: 1, nodeType: "script", state: "pending", scopeId: "root", kvRevision: null, input: {},
                enteredAt: new Date() }),
            readRun: async () => ({ runId: "run", workflowSessionId: "wf", mode: "live", status: "running", revision: 1, irSha256: "a".repeat(64), inputs: {} }),
            readRevisionIr: async () => ({ name: "test", version: "1", nodes: { slow: node }, schemaDefs: {} }),
            readDefinition: async () => ({ parentSessionId: "parent", toolsSandboxKind: "null" }),
            recordSessionEvents: async () => {}, isNodePending: async () => true, enterScript: async (_id, start) => { start(1); entered(); return { entered: true }; },
        } });
    const cancelled = [false, false];
    const answers = cancelled.map((_, index) => activities.get(WORKFLOW_ACTIVITIES.runScript)({ isCancelled: () => cancelled[index], traceWarn() {}, getClient: () => null }, INPUT));
    let ended = false;
    void answers[0].finally(() => { ended = true; });
    await started;
    cancelled[0] = true;
    await new Promise(resolve => setTimeout(resolve, 1_500));
    assert.equal(ended, false);
    cancelled[1] = true;
    assert.deepEqual(await answers[0], await answers[1]);
});
