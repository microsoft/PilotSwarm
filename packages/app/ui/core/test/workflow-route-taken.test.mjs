// Review 2026-11-28 (R2): ▶ in Next and "took" in a Decision's verdict mark only the route the visit shown took, from
// evidence: the visit that followed it in its own scope, or the run's terminal step for the last root visit. One helper
// (workflowRouteTaken) gives both, for the portal and the TUI.
//
// Run: node --test packages/app/ui/core/test/workflow-route-taken.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { workflowNodeNext, workflowRouteTaken } from "../src/workflow-node-summary.js";
import { workflowDecisionSummary } from "../src/workflow-decision.js";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { projectWorkflow, workflowReplayFrames } from "../src/workflow-view.js";
import { WorkflowNodeSummary } from "../../react/src/workflow-panels.js";
import { readModel, done } from "./workflow-fixtures.mjs";
import { PilotSwarmUiController, UI_COMMANDS, appReducer, buildHistoryModel, createInitialState, createStore, selectWorkflowViewModal } from "../src/index.js";

const at = minute => `2026-11-28T19:${String(minute).padStart(2, "0")}:00.000Z`;
const visit = (id, stateId, minute, extra = {}) => ({ id, stateId, status: "completed", enteredAt: at(minute), completedAt: at(minute), ...extra });
const DECISION = { id: "route", type: "decision", kind: "decision", question: { type: "choice" }, confidence: { minimumProbability: 0.8 },
    next: { engineering: "fix", billing: "refund", uncertain: "human", failure: "recover" } };
const UNCERTAIN = JSON.stringify({ questionType: "choice", outcome: "uncertain", selection: "engineering", confidence: 0.67,
    probabilities: { engineering: 0.67, billing: 0.33 }, policy: { minimumProbability: 0.8, uncertain: true }, model: { qualified: "p:ps-decision-1-1" } });

test("R2: a supplied or reused re-run visit took the route its successor shows", () => {
    const supplied = visit("d1", "route", 1, { outcome: "billing", supplied: { by: "person" } });
    const reused = visit("d2", "route", 1, { outcome: "engineering", reused: { fromRunId: "r1" } });
    assert.equal(workflowRouteTaken(DECISION, supplied, [supplied, visit("n1", "refund", 2, { predecessorId: "d1" })]), "billing");
    assert.equal(workflowRouteTaken(DECISION, reused, [reused, visit("n1", "fix", 2, { predecessorId: "d2" })]), "engineering");
    // A successor that names another visit as its predecessor is no evidence for this one.
    assert.equal(workflowRouteTaken(DECISION, reused, [reused, visit("n1", "fix", 2, { predecessorId: "other" })]), null);
});

test("R2: a failure's fallback edge is the route taken, and Next marks it", () => {
    const failed = visit("d1", "route", 1, { resultKind: "runtime_error", outcome: null });
    const taken = workflowRouteTaken(DECISION, failed, [failed, visit("n1", "recover", 2, { predecessorId: "d1" })]);
    assert.equal(taken, "failure");
    const next = workflowNodeNext(DECISION, taken);
    assert.deepEqual(next.lines.filter(line => line.taken).map(line => line.label), ["failure"]);
    assert.ok(next.lines.find(line => line.label === "failure").text.startsWith("▶ "));
});

test("R2: a completed run that did not advance shows no ▶ and no took", () => {
    const ended = visit("d1", "route", 1, { resultKind: "business", outcome: "uncertain", outputPreview: UNCERTAIN });
    const taken = workflowRouteTaken(DECISION, ended, [ended]);
    assert.equal(taken, null);
    assert.equal(workflowNodeNext(DECISION, taken).lines.some(line => line.taken || line.text.startsWith("▶")), false);
    assert.doesNotMatch(workflowDecisionSummary(DECISION, ended, { taken }).text, /took/);
    // UX C2 (ruling 15): the run's end alone is no evidence; the terminal step's own recorded visit is, for "took" and ▶ alike.
    const end = workflowRouteTaken(DECISION, ended, [ended, visit("h1", "human", 2, { predecessorId: "d1" })]);
    assert.equal(end, "uncertain");
    assert.match(workflowDecisionSummary(DECISION, ended, { taken: end }).text, /^Uncertain · took human \(engineering 67%, needs 80%\)/);
    // A visit still running took none, even with a successor that names it (UX C2, ruling 16: the pending guard decides).
    assert.equal(workflowRouteTaken(DECISION, { ...ended, status: "pending" }, [ended, visit("n1", "human", 2, { predecessorId: "d1" })]), null);
});

test("R2: in a multi-visit replay, each visit's route is its own, as the moment shown has it", () => {
    const first = visit("d1", "route", 1, { outcome: "engineering" });
    const fix = visit("f1", "fix", 2, { predecessorId: "d1" });
    const second = visit("d2", "route", 3, { outcome: "billing", predecessorId: "f1" });
    const refund = visit("r1", "refund", 4, { predecessorId: "d2" });
    const visits = [first, fix, second, refund];
    assert.equal(workflowRouteTaken(DECISION, first, visits), "engineering");
    assert.equal(workflowRouteTaken(DECISION, second, visits), "billing");
    // Replayed before the second visit's successor was entered: not yet taken, even with the run's end known.
    assert.equal(workflowRouteTaken(DECISION, second, visits, { atMs: Date.parse(at(3)) }), null);
    // A visit in another scope (a branch) is not the root visit's successor.
    const branchVisit = visit("b1", "refund", 2, { branch: { parallelNodeExecutionId: "p1", index: 0 } });
    assert.equal(workflowRouteTaken(DECISION, first, [first, branchVisit]), null);
});

// Round 2 (R1): only a recorded successor in the same run and scope, or a real move to a terminal step, marks ▶.
const PARALLEL = { id: "fan", type: "parallel", next: { joined: "review", blocked: "fix" } };

test("R1: a parallel visit's branch entries never shadow its root successor after the join", () => {
    const fan = visit("p1", "fan", 1, { outcome: "joined", completedAt: at(5) });
    // The engine makes each branch's entry name the enclosing parallel visit as its predecessor, and enter by @branch.
    const branch = visit("b1", "review", 2, { scopeId: "p1#0", branch: { parallelNodeExecutionId: "p1", index: 0 }, predecessorId: "p1", arrivalRoute: "@branch" });
    const after = visit("r1", "review", 6, { predecessorId: "p1", arrivalRoute: "joined" });
    assert.equal(workflowRouteTaken(PARALLEL, fan, [fan, branch, after]), "joined");
    assert.equal(workflowRouteTaken(PARALLEL, fan, [branch, fan, after]), "joined", "whatever the order the read lists them in");
    // With only the branch entry loaded there is no evidence yet.
    assert.equal(workflowRouteTaken(PARALLEL, fan, [fan, branch]), null);
    // A visit of another run is never a successor.
    assert.equal(workflowRouteTaken(PARALLEL, { ...fan, runId: "run-1" }, [{ ...after, runId: "run-2" }]), null);
});

test("R1: an unrouted failure of a looping step takes no route, even though the run names it as its terminal step", () => {
    const LOOP = { id: "poll", type: "script", next: { again: "poll", done: "end" } };
    const first = visit("l1", "poll", 1, { outcome: "again", resultKind: "business" });
    const second = visit("l2", "poll", 2, { predecessorId: "l1", arrivalRoute: "again", resultKind: "runtime_error", outcome: "execution_failed" });
    // The engine ends an unrouted failure naming the failed step itself (finishRun's failure.nodeId).
    assert.equal(workflowRouteTaken(LOOP, second, [first, second], { terminalState: "poll" }), null);
    assert.equal(workflowRouteTaken(LOOP, first, [first, second], { terminalState: "poll" }), "again", "its successor is the evidence");
    // A lone visit of a self-loop whose run failed there shows nothing either.
    assert.equal(workflowRouteTaken(LOOP, first, [first], { terminalState: "poll" }), null);
    assert.equal(workflowNodeNext(LOOP, null).lines.some(line => line.text.startsWith("▶")), false);
});

test("R1: when several routes lead to the same step, the successor's recorded arrival route decides, else none", () => {
    const SAME = { id: "gate", type: "decision", next: { approve: "ship", auto: "ship", reject: "fix" } };
    const gate = visit("g1", "gate", 1, { outcome: null });
    assert.equal(workflowRouteTaken(SAME, gate, [gate, visit("s1", "ship", 2, { predecessorId: "g1", arrivalRoute: "auto" })]), "auto");
    assert.equal(workflowRouteTaken(SAME, gate, [gate, visit("s1", "ship", 2, { predecessorId: "g1" })]), null, "no guess between approve and auto");
    // The recorded route wins over the outcome's name.
    assert.equal(workflowRouteTaken(SAME, { ...gate, outcome: "approve" }, [gate, visit("s1", "ship", 2, { predecessorId: "g1", arrivalRoute: "auto" })]), "auto");
});

test("R1: mounted replay of a looping Decision marks each visit's own route in Next, from the read's arrival routes", () => {
    const states = [
        { id: "route", type: "decision", question: { type: "choice", instructions: "Where?", criteria: { a: "A", b: "B" } },
            next: { a: "work", b: "work", uncertain: "done" } },
        { id: "work", type: "script", runtime: "node", outcomes: ["ok"], next: { ok: "route" } },
        { id: "done", type: "terminal", outcome: "succeeded" },
    ];
    const t = minute => `2026-11-28T19:${String(minute).padStart(2, "0")}:00.000Z`;
    const visitRow = (stateId, ordinal, outcome, minute, extra = {}) => done(stateId, ordinal, outcome,
        { enteredAt: t(minute), endedAt: t(minute), ...extra });
    const rows = [
        visitRow("route", 1, "a", 1), visitRow("work", 2, "ok", 2, { predecessorId: "nx-route-1", arrivalRoute: "a" }),
        visitRow("route", 3, "b", 3, { predecessorId: "nx-work-2", arrivalRoute: "ok" }),
        visitRow("work", 4, "ok", 4, { predecessorId: "nx-route-3", arrivalRoute: "b" }),
        visitRow("route", 5, "uncertain", 5, { predecessorId: "nx-work-4", arrivalRoute: "ok" }),
        // UX C2 (ruling 15): the terminal's own visit is the evidence of the last route.
        visitRow("done", 6, "succeeded", 6, { predecessorId: "nx-route-5", arrivalRoute: "uncertain" }),
    ];
    const read = readModel({ graph: { revision: 1, initial: "route", states }, nodeExecutions: rows,
        run: { status: "completed", terminalState: "done", outcome: "succeeded", completedAt: t(6) } });
    const projection = projectWorkflow({ readModel: read });
    const visits = projection.allExecutions;
    const frames = workflowReplayFrames(visits);
    // As the Portal mounts a moment: the projection as of that visit, every recorded visit, and the run's end then.
    const marked = id => {
        const frame = frames.find(item => item.nodeExecutionId === id);
        assert.ok(frame, id);
        const replayed = projectWorkflow({ readModel: read, asOf: frame.atMs });
        const node = replayed.nodes.find(item => item.id === "route");
        const html = renderToStaticMarkup(React.createElement(WorkflowNodeSummary, { selected: node, nodes: replayed.nodes, select() {},
            runId: projection.runId, visits, terminalState: replayed.status?.terminalState ?? null,
            terminalOutcome: replayed.status?.businessOutcome ?? null, replay: { frame } }));
        return [...html.matchAll(/▶ ([^<→]+) →/gu)].map(match => match[1].trim());
    };
    // At the moment a Decision visit begins it has taken no route yet; at its successor's moment the Decision node shows
    // that visit (its latest by then) with the route the successor recorded.
    assert.deepEqual(marked("nx-route-1"), []);
    assert.deepEqual(marked("nx-work-2"), ["a"]);
    assert.deepEqual(marked("nx-route-3"), []);
    assert.deepEqual(marked("nx-work-4"), ["b"], "the second visit's own route, though a and b both lead to work");
    assert.deepEqual(marked("nx-route-5"), [], "the run's end alone is no evidence (UX C2, ruling 15)");
    assert.deepEqual(marked("nx-done-6"), ["uncertain"], "the terminal's own visit names the route it arrived by");
});

// Fix round 3 (ruling 1): ▶ only from recorded evidence. The successor that names the visit as its predecessor, or the
// run's own entry of its terminal step (a terminal outcome); never the failed run's terminalState, which the execution
// limit sets to the next step it never admitted (controller: finishRun's failure.nodeId = cursor.nodeId before R.enter).
const SHIP_STATES = [
    { id: "review", type: "script", runtime: "node", outcomes: ["ok", "redo"], next: { ok: "ship", redo: "review" } },
    { id: "ship", type: "script", runtime: "node", outcomes: ["ok"], next: { ok: "done" } },
    { id: "done", type: "terminal", outcome: "succeeded" },
];
const t3 = second => `2026-11-28T20:00:${String(second).padStart(2, "0")}.000Z`;
const LIMIT_ERROR = JSON.stringify({ code: "limit_exceeded", message: "The run reached its limit of 1 node executions.", details: { nodeExecutionId: null } });

function portalMarks(read, stateId) {
    const projection = projectWorkflow({ readModel: read });
    const node = projection.nodes.find(item => item.id === stateId);
    const html = renderToStaticMarkup(React.createElement(WorkflowNodeSummary, { selected: node, nodes: projection.nodes, select() {},
        runId: projection.runId, visits: projection.allExecutions, terminalState: projection.status?.terminalState ?? null,
        terminalOutcome: projection.status?.businessOutcome ?? null }));
    return [...html.matchAll(/▶ ([^<→]+) →/gu)].map(match => match[1].trim());
}

async function tuiMarks(read, stateId) {
    const transport = { getSessionEventsBefore: async () => [], readWorkflow: async () => read };
    const store = createStore(appReducer, createInitialState({ mode: "local" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/loaded", sessions: [
        { sessionId: "owner", title: "Owner", status: "idle" },
        { sessionId: "wf", title: "Workflow: ship", status: read.run.status, sessionKind: "workflow", parentSessionId: "owner" },
    ] });
    store.dispatch({ type: "sessions/selected", sessionId: "wf" });
    store.dispatch({ type: "history/set", sessionId: "wf", history: buildHistoryModel([]) });
    store.dispatch({ type: "ui/workflowView", sessionId: "wf", view: { readModel: read, readModelRunId: null } });
    await controller.handleCommand(UI_COMMANDS.OPEN_WORKFLOW_VIEW);
    store.dispatch({ type: "ui/modal", modal: { ...store.getState().ui.modal, selectedNodeId: stateId, detailsScroll: 0 } });
    const text = selectWorkflowViewModal(store.getState(), 120).detailsLines.map(line => line.text).join("\n");
    return [...text.matchAll(/▶ ([^→\n]+) →/gu)].map(match => match[1].trim());
}

test("fix 3 R1: a run failed by its execution limit before admitting the next step marks no route, on the Portal and the TUI", async () => {
    const review = done("review", 1, "ok", { enteredAt: t3(1), endedAt: t3(2) });
    const read = readModel({ graph: { revision: 1, initial: "review", states: SHIP_STATES }, nodeExecutions: [review],
        run: { status: "failed", terminalState: "ship", outcome: null, error: LIMIT_ERROR } });
    const visit = projectWorkflow({ readModel: read }).allExecutions.find(item => item.id === "nx-review-1");
    assert.equal(workflowRouteTaken(SHIP_STATES[0], visit, [visit], { terminalState: "ship", terminalOutcome: null }), null);
    assert.deepEqual(portalMarks(read, "review"), []);
    assert.deepEqual(await tuiMarks(read, "review"), []);
});

test("fix 3 R1: a run that entered its terminal step marks the route into it, from its terminal outcome or the terminal's own visit", async () => {
    const states = [{ ...SHIP_STATES[0], next: { ok: "done", redo: "review" } }, SHIP_STATES[2]];
    const review = done("review", 1, "ok", { enteredAt: t3(1), endedAt: t3(2) });
    const ended = { status: "completed", terminalState: "done", outcome: "succeeded" };
    // UX C2 (ruling 15): the terminal's visit not loaded: the run's outcome proves it entered done, not by which route.
    const bare = readModel({ graph: { revision: 1, initial: "review", states }, nodeExecutions: [review], run: ended });
    assert.deepEqual(portalMarks(bare, "review"), []);
    assert.deepEqual(await tuiMarks(bare, "review"), []);
    // The terminal's visit names the visit before it.
    const entered = readModel({ graph: { revision: 1, initial: "review", states }, run: ended, nodeExecutions: [review,
        done("done", 1, "succeeded", { enteredAt: t3(3), endedAt: t3(3), predecessorId: "nx-review-1", arrivalRoute: "ok" })] });
    assert.deepEqual(portalMarks(entered, "review"), ["ok"]);
    assert.deepEqual(await tuiMarks(entered, "review"), ["ok"]);
});

// UX C2 (ruling 15): `review` has only ok → done, times out, and the catch-all terminal `done` is entered by @catchAll.
test("UX C2 R15: a terminal entered by the catch-all marks no route, its visit missing or loaded; an ordinary terminal entry does", async () => {
    const states = [{ id: "review", type: "script", runtime: "node", outcomes: ["ok"], next: { ok: "done" } }, { id: "done", type: "terminal", outcome: "succeeded" }];
    const graph = { revision: 1, initial: "review", states, catchAll: "done" };
    const ended = { status: "completed", terminalState: "done", outcome: "succeeded" };
    const timedOut = done("review", 1, "timed_out", { enteredAt: t3(1), endedAt: t3(2), resultKind: "runtime_error" });
    const missing = readModel({ graph, nodeExecutions: [timedOut], run: ended });
    assert.deepEqual(portalMarks(missing, "review"), []);
    assert.deepEqual(await tuiMarks(missing, "review"), []);
    const caught = readModel({ graph, run: ended, nodeExecutions: [timedOut,
        done("done", 1, "succeeded", { enteredAt: t3(3), endedAt: t3(3), predecessorId: "nx-review-1", arrivalRoute: "@catchAll", catchAll: true })] });
    assert.deepEqual(portalMarks(caught, "review"), []);
    assert.deepEqual(await tuiMarks(caught, "review"), []);
    const ok = done("review", 1, "ok", { enteredAt: t3(1), endedAt: t3(2) });
    const ordinary = readModel({ graph, run: ended, nodeExecutions: [ok,
        done("done", 1, "succeeded", { enteredAt: t3(3), endedAt: t3(3), predecessorId: "nx-review-1", arrivalRoute: "ok" })] });
    assert.deepEqual(portalMarks(ordinary, "review"), ["ok"]);
    assert.deepEqual(await tuiMarks(ordinary, "review"), ["ok"]);
});

test("fix 3 R1: a recorded arrival route that names no route to the successor marks none, with no guess from the outcome", () => {
    const GATE = { id: "gate", type: "decision", next: { approve: "ship", reject: "fix" } };
    const gate = visit("g1", "gate", 1, { outcome: "approve" });
    assert.equal(workflowRouteTaken(GATE, gate, [gate, visit("s1", "ship", 2, { predecessorId: "g1", arrivalRoute: "auto" })]), null);
    assert.equal(workflowRouteTaken({ ...GATE, next: { approve: "ship" } }, gate,
        [gate, visit("s1", "ship", 2, { predecessorId: "g1", arrivalRoute: "auto" })]), null, "nor the only route to it");
    // A visit with no successor naming it took no route, whatever was entered after it.
    assert.equal(workflowRouteTaken(GATE, gate, [gate, visit("s1", "ship", 2)]), null);
});
