// Fix round 2 (ruling 11): one run-scoped, masked failure sentence for the banner, the terminal or causal Node, both
// Workflows lists and the TUI; a terminal-only failure says it on its terminal Node, never "Reached" with no reason; the
// lists use the run's end event when it is loaded; a Decision failure reads the same code-free sentence.
//
// Run: node --test packages/app/ui/core/test/workflow-run-failure.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { projectWorkflow } from "../src/workflow-view.js";
import { workflowNodeNow, workflowNodeSummary } from "../src/workflow-node-summary.js";
import { workflowRunFailure, workflowStateOf } from "../src/workflow-owner.js";
import { PilotSwarmUiController, appReducer, buildHistoryModel, createInitialState, createStore, selectWorkflowViewModal } from "../src/index.js";
import { WorkflowNodeSummary } from "../../react/src/workflow-panels.js";
import { done, readModel } from "./workflow-fixtures.mjs";

process.env.TZ = "UTC";
const states = [
    { id: "check", type: "script", runtime: "node", timeoutSeconds: 60, outcomes: ["empty", "ok"], next: { empty: "failed", ok: "done" } },
    { id: "done", type: "terminal", outcome: "succeeded" },
    { id: "failed", type: "terminal", outcome: "failed" },
];
const at = clock => `2026-11-28T${clock}.000Z`;
const rows = [
    done("check", 1, "empty", { enteredAt: at("10:00:00"), endedAt: at("10:00:01"), outputPreview: "{}" }),
    done("failed", 1, "failed", { enteredAt: at("10:00:01"), endedAt: at("10:00:01"), outputPreview: "{}" }),
];
const failedEvent = (runId, extra = {}) => ({ eventType: "workflow.failed",
    data: { runId, name: "watch-flow", stateId: "failed", outcome: "failed", summary: "The feed had no stories.", ...extra } });
const SENTENCE = "The feed had no stories.";

test("one failure from the run's read or its own end event; never another run's event", () => {
    const failedRun = { runId: "run-1", mode: "live", status: "failed", terminalState: "failed", outcome: "failed", error: null, nodeExecutions: rows };
    // The read says failed: its terminal and the end event's summary.
    assert.equal(workflowRunFailure(failedRun, [failedEvent("run-1")]).headline, SENTENCE);
    // The read has not caught up (still running): the run's end event says it, with its terminal.
    const stale = { ...failedRun, status: "running", terminalState: null };
    const fromEvent = workflowRunFailure(stale, [failedEvent("run-1")]);
    assert.deepEqual({ stateId: fromEvent.stateId, words: fromEvent.words, headline: fromEvent.headline }, { stateId: "failed", words: SENTENCE, headline: SENTENCE });
    // No read at all (a list row): the named run's event.
    assert.equal(workflowRunFailure(null, [failedEvent("run-1")], { runId: "run-1" }).headline, SENTENCE);
    // Another run's event, or no run named: nothing.
    assert.equal(workflowRunFailure(stale, [failedEvent("run-0")]), null);
    assert.equal(workflowRunFailure(null, [failedEvent("run-1")]), null);
    // A masked error on the end event: its words, never the envelope.
    const error = JSON.stringify({ code: "execution_failed", message: "The API refused the call.", details: { requestId: "secret-1" } });
    const masked = workflowRunFailure(null, [failedEvent("run-1", { stateId: "check", summary: null, error })], { runId: "run-1" });
    assert.equal(masked.headline, "check failed: The API refused the call.");
    assert.doesNotMatch(JSON.stringify(masked.headline), /secret-1|execution_failed|requestId/);
    // A list row's reason comes from the loaded end event while the read model still says running.
    const session = { sessionId: "wf-1", sessionKind: "workflow", status: "running", parentSessionId: "owner" };
    const model = readModel({ graph: { revision: 1, initial: "check", states }, nodeExecutions: rows, run: { status: "running" } });
    const state = workflowStateOf(session, { readModel: model }, [failedEvent(model.run.runId)]);
    assert.deepEqual({ key: state.key, reason: state.reason }, { key: "failed", reason: SENTENCE });
});

test("a terminal-only failure says its sentence on the terminal Node, never \"Reached\" with no reason", () => {
    const model = readModel({ graph: { revision: 1, initial: "check", states }, nodeExecutions: rows,
        run: { status: "failed", terminalState: "failed", outcome: "failed", error: null } });
    const failure = workflowRunFailure(model.run, [failedEvent(model.run.runId)]);
    const node = projectWorkflow({ readModel: model }).nodes.find(item => item.id === "failed");
    const execution = node.executions.at(-1);
    assert.equal(workflowNodeNow(node, execution, Date.parse(at("10:05:00")), { failure }), `Failed · ${SENTENCE} · 10:00 UTC`);
    assert.equal(workflowNodeSummary(node, { execution, failure, now: Date.parse(at("10:05:00")) }).now, `Failed · ${SENTENCE} · 10:00 UTC`);
    // Without the run's failure (a succeeded run, or another terminal): UX C2 (ruling 6) an end state says its outcome's
    // word ("Done"; this failed end, "Failed"), never "Reached".
    assert.equal(workflowNodeNow(node, execution, Date.parse(at("10:05:00"))), "Failed · 10:00 UTC");
    assert.equal(workflowNodeNow(node, execution, Date.parse(at("10:05:00")), { failure: { ...failure, stateId: "done" } }), "Failed · 10:00 UTC");
    const html = renderToStaticMarkup(React.createElement(WorkflowNodeSummary, {
        selected: node, nodes: [node], select() {}, runId: model.run.runId, failure,
    }));
    assert.ok(html.includes(`Failed · ${SENTENCE}`), html);
    assert.ok(!html.includes("Reached"), html);
});

// Fix 3 (ruling 4): an unrouted Decision failure, its end event loaded before the read says failed (the read was taken while
// the Decision ran). Each surface's own formatter, called as that surface calls it: the banner (WorkflowRunView), the
// Node (WorkflowNodeSummary), the Workflows list of the definition (WorkflowList) and of the session (SessionWorkflowList),
// whose reason is the chip's (workflowStateOf), and the TUI pane. All say the causal visit's sentence, as once the read
// catches up; never the run's "has no route" wrapper.
test("fix 3 R4: an unrouted Decision failure before the read says one sentence on the banner, the Node, both lists and the TUI", () => {
    const decisionStates = [
        { id: "route", type: "decision", question: { type: "choice", instructions: "Who owns it?", criteria: { engineering: "Engineering" } },
            next: { engineering: "done" } },
        { id: "done", type: "terminal", outcome: "succeeded" },
    ];
    const WORDS = "The Decision provider did not answer before the limit.";
    const visitError = JSON.stringify({ code: "timed_out", message: WORDS });
    const wrapper = "State 'route' ended with runtime error 'timed_out' and has no route for it.";
    const pending = { nodeExecutionId: "nx-route-1", stateId: "route", scopeId: "root", ordinal: 1, state: "pending", outcome: null, resultKind: null,
        winner: null, attempts: 1, kvRevision: 1, enteredAt: at("10:00:00") };
    const model = readModel({ graph: { revision: 1, initial: "route", states: decisionStates }, nodeExecutions: [pending], run: { status: "running" } });
    const runId = model.run.runId;
    const events = [
        { seq: 1, eventType: "workflow.started", createdAt: at("10:00:00"), data: { runId, mode: "live", name: "triage", initial: "route", states: decisionStates } },
        { seq: 2, eventType: "workflow.state_started", createdAt: at("10:00:00"), data: { runId, nodeExecutionId: "nx-route-1", stateId: "route", step: 1 } },
        { seq: 3, eventType: "workflow.state_failed", createdAt: at("10:00:30"), data: { runId, nodeExecutionId: "nx-route-1", stateId: "route", step: 1,
            outcome: "timed_out", resultKind: "runtime_error", error: visitError, errorWords: WORDS } },
        { seq: 4, eventType: "workflow.failed", createdAt: at("10:00:30"), data: { runId, name: "triage", stateId: "route", outcome: null,
            error: JSON.stringify({ code: "timed_out", message: wrapper, details: { nodeExecutionId: "nx-route-1" } }), errorWords: wrapper } },
    ];
    const session = { sessionId: "wf-1", sessionKind: "workflow", status: "running", parentSessionId: "owner" };
    const view = { readModel: model };
    const sentence = `route failed: ${WORDS}`;
    // The banner, as WorkflowRunView computes it.
    assert.equal(workflowStateOf(session, view, events).key, "failed");
    assert.equal(workflowRunFailure(model.run, events, { runId, graph: model.graph }).headline, sentence);
    // Both lists: the reason beside the chip, and the row's reason (live run of runs[]).
    assert.equal(workflowStateOf(session, view, events).reason, sentence);
    const live = model.runs.find(run => run.mode === "live");
    assert.equal(workflowRunFailure(model.run, events, { runId: live.runId, graph: model.graph }).headline, sentence);
    // The Node: the Decision's verdict says the same words.
    const projection = projectWorkflow({ readModel: model, events });
    const node = projection.nodes.find(item => item.id === "route");
    const html = renderToStaticMarkup(React.createElement(WorkflowNodeSummary, { selected: node, nodes: projection.nodes, select() {}, runId }));
    assert.match(html, new RegExp(`data-fact="decision-verdict">Failure · ${WORDS.replace(/[.]/g, "\\.")}<`), html);
    assert.doesNotMatch(html, /has no route/);
    // The TUI pane: the same sentence first.
    const store = createStore(appReducer, createInitialState({ mode: "local" }));
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "wf", title: "Workflow: triage", status: "running", sessionKind: "workflow" }] });
    store.dispatch({ type: "sessions/selected", sessionId: "wf" });
    store.dispatch({ type: "history/set", sessionId: "wf", history: buildHistoryModel(events.map(event => ({ sessionId: "wf", ...event }))) });
    store.dispatch({ type: "ui/workflowView", sessionId: "wf", view: { readModel: model, readModelRunId: null } });
    store.dispatch({ type: "ui/modal", modal: { type: "workflowView", sessionId: "wf", selectedNodeId: "route", detailsScroll: 0 } });
    new PilotSwarmUiController({ store, transport: {} });
    const lines = selectWorkflowViewModal(store.getState(), 160, 80).detailsLines.map(line => line.text.trim());
    assert.ok(lines.includes(sentence), lines.join("\n"));
    assert.ok(!lines.some(line => line.includes("has no route")), lines.join("\n"));
});

test("fix 3 R4: an end event with its masked error at the top level says the same sentence as the read that follows", () => {
    const message = "Re-run pass-over diverged from the expected cut point; stopped before starting new work.";
    const model = readModel({ graph: { revision: 1, initial: "check", states }, nodeExecutions: [], run: { status: "running" } });
    const runId = model.run.runId;
    const events = [{ eventType: "workflow.failed", data: { runId, code: "rerun_diverged", message, details: { reason: "input_mismatch" } } }];
    const before = workflowRunFailure(model.run, events, { runId });
    const after = workflowRunFailure({ ...model.run, status: "failed", error: JSON.stringify({ code: "rerun_diverged", message, details: { reason: "input_mismatch" } }) },
        events, { runId });
    assert.equal(after.headline, `Failed: ${message}`);
    assert.equal(before?.headline, after.headline);
});

test("the TUI pane says the same sentence first and on its terminal Node's Status, never \"Reached\"", () => {
    const model = readModel({ graph: { revision: 1, initial: "check", states }, nodeExecutions: rows,
        run: { status: "failed", terminalState: "failed", outcome: "failed", error: null } });
    const store = createStore(appReducer, createInitialState({ mode: "local" }));
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "wf", title: "Workflow: watch-flow", status: "failed", sessionKind: "workflow" }] });
    store.dispatch({ type: "sessions/selected", sessionId: "wf" });
    store.dispatch({ type: "history/set", sessionId: "wf", history: buildHistoryModel([{ sessionId: "wf", seq: 1, createdAt: at("10:00:02"), ...failedEvent(model.run.runId) }]) });
    store.dispatch({ type: "ui/workflowView", sessionId: "wf", view: { readModel: model, readModelRunId: null } });
    store.dispatch({ type: "ui/modal", modal: { type: "workflowView", sessionId: "wf", selectedNodeId: "failed", detailsScroll: 0 } });
    new PilotSwarmUiController({ store, transport: {} });
    const lines = selectWorkflowViewModal(store.getState(), 160, 80).detailsLines.map(line => line.text.trim());
    assert.ok(lines.includes(SENTENCE), lines.join("\n"));
    assert.ok(lines.includes(`Status: Failed · ${SENTENCE}`), lines.join("\n"));
    assert.ok(!lines.some(line => /^Status: Reached/.test(line)), lines.join("\n"));
});
