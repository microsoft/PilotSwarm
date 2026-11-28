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
    // Without the run's failure (a succeeded run, or another terminal): Reached.
    assert.equal(workflowNodeNow(node, execution, Date.parse(at("10:05:00"))), "Reached · 10:00 UTC");
    assert.equal(workflowNodeNow(node, execution, Date.parse(at("10:05:00")), { failure: { ...failure, stateId: "done" } }), "Reached · 10:00 UTC");
    const html = renderToStaticMarkup(React.createElement(WorkflowNodeSummary, {
        selected: node, nodes: [node], select() {}, runId: model.run.runId, failure,
    }));
    assert.ok(html.includes(`Failed · ${SENTENCE}`), html);
    assert.ok(!html.includes("Reached"), html);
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
