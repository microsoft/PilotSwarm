/**
 * The controller and a decided step whose commands still run in the sandbox: nothing begins beside them, and the end of the run
 * does not wait. The real generator with answers of its activities.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { workflowController } from "../../dist/workflow/runtime.js";

const step = (next, more = {}) => ({ type: "script", next, ...more });
const end = { type: "terminal", next: {} };

/** `results`: what each step answers. `leaves`: how many looks find a command of the step. `badOutput`: this terminal's output is wrong. */
function drive(nodes, { catchAll = null, results = {}, leaves = {}, badOutput = null, items = 1 }) {
    const ctx = {
        instanceId: "controller", setCustomStatus() {}, traceInfo() {}, traceWarn() {}, traceError() {}, traceDebug() {},
        utcNow: () => ({ kind: "now" }), scheduleTimer: ms => ({ kind: "timer", ms }), dequeueEvent: queue => ({ kind: "dequeue", queue }),
        race: (left, right) => ({ kind: "race", left, right }),
        scheduleActivityTyped: (name, input) => ({ kind: "activity", name, input, withTag() { return this; } }),
        startOrchestrationVersioned: () => ({ kind: "start" }),
        continueAsNewVersioned: () => assert.fail("no new execution is needed"),
    };
    const plan = { name: "held", version: "1.0.0", initial: Object.keys(nodes)[0], maxNodeExecutions: 100, wakeBackstopMs: 30_000, catchAll, sandboxScripts: true, nodes };
    const log = [], timers = [], nodeOf = new Map(), looks = {};
    const generator = workflowController(ctx, { v: 1, workflowSessionId: "wf", runId: "run" });
    let task = generator.next(), now = 1_794_000_000_000;
    for (let steps = 0; steps < 500; steps += 1) {
        if (task.done) return { log, timers, result: task.value };
        const work = task.value;
        let result = null;
        if (work.kind === "now") result = now;
        else if (work.kind === "race") {
            result = { index: 1 };
            now += work.right.ms;
            if (work.right.ms >= 1_000) timers.push(work.right.ms);
        } else if (work.kind === "activity") {
            const { input } = work;
            switch (work.name.split(".").at(-1)) {
                case "begin": result = { status: "running", irSha256: "sha", initial: plan.initial, outcome: null }; break;
                case "plan": result = plan; break;
                case "enter": {
                    log.push(input.nodeId);
                    const nodeExecutionId = `nx-${nodeOf.size}`;
                    nodeOf.set(nodeExecutionId, input.nodeId);
                    result = { admitted: true, nodeExecutionId, state: "pending", deadlineMs: null, ...(nodes[input.nodeId].type === "parallel" ? { branches: items } : {}) };
                    break;
                }
                case "collect": {
                    const collected = [], held = [];
                    for (const id of input.nodeExecutionIds) {
                        const nodeId = nodeOf.get(id);
                        if (nodes[nodeId].type === "parallel") continue;
                        const item = { nodeExecutionId: id, outcome: "next", resultKind: "business", ...results[nodeId] };
                        looks[nodeId] = (looks[nodeId] ?? 0) + 1;
                        if (looks[nodeId] <= (leaves[nodeId] ?? 0)) { held.push(item); log.push(`${nodeId} left a command`); } else collected.push(item);
                    }
                    result = { collected, ...(held.length > 0 ? { held } : {}) };
                    break;
                }
                case "endBranch": result = { succeeded: true }; break;
                case "finish":
                    result = nodeOf.get(input.terminalNodeExecutionId) === badOutput && input.routeOutputErrors
                        ? { routed: { nodeExecutionId: input.terminalNodeExecutionId, code: "invalid_output", ...(leaves[badOutput] ? { waits: true } : {}) } } : { runId: "run", status: "completed", outcome: "succeeded" };
                    break;
                case "join": return { log, timers, result: null };
                default: break;
            }
        }
        task = generator.next(result);
    }
    return assert.fail(`the controller did not end: ${log.join(", ")}`);
}

test("the next step begins only when the last one left nothing, and the controller looks again soon", () => {
    const { log, timers } = drive({ one: step({ next: "two" }), two: step({ next: "done" }), done: end }, { leaves: { one: 3 } });
    assert.deepEqual(log, ["one", "one left a command", "one left a command", "one left a command", "two", "done"]);
    assert.deepEqual(timers.slice(0, 3), [1_000, 2_000, 4_000]);
});

test("the end of the run does not wait for a command of its last step", () => {
    const { log } = drive({ one: step({ next: "done" }), done: end }, { leaves: { one: 100 } });
    assert.deepEqual(log, ["one", "one left a command", "done"]);
});

test("an end waits for nothing when its output is right, also if a catch-all step exists", () => {
    const nodes = { one: step({ next: "done" }), done: end, repair: step({ next: "repaired" }), repaired: end };
    const { log } = drive(nodes, { catchAll: "repair", leaves: { one: 100 } });
    assert.deepEqual(log, ["one", "one left a command", "done"]);
});

test("the catch-all step after an end with a wrong output waits for the commands of the step before", () => {
    const nodes = { one: step({ next: "done" }), done: end, repair: step({ next: "repaired" }), repaired: end };
    const wrong = { catchAll: "repair", badOutput: "done", results: { done: { outcome: "invalid_output", resultKind: "runtime_error" } } };
    assert.deepEqual(drive(nodes, { ...wrong, leaves: { one: 100, done: 2 } }).log, ["one", "one left a command", "done", "done left a command", "done left a command", "repair", "repaired"]);
    assert.deepEqual(drive(nodes, wrong).log, ["one", "done", "repair", "repaired"]);
});

test("the next item of a parallel step waits for the commands of the last one, and the last item waits for nothing", () => {
    const nodes = { each: { type: "parallel", next: { joined: "done" }, parallel: { initial: "work", concurrency: 1, failFast: false } }, work: step({ next: "worked" }), worked: end, done: end };
    const { log } = drive(nodes, { items: 2, leaves: { work: 2 } });
    assert.deepEqual(log, ["each", "work", "work left a command", "work left a command", "worked", "work", "worked"]);
});
