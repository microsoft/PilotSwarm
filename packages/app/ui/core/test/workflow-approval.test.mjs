import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { workflowApprovalView, workflowRunCommandArgs, workflowRunCommandWire } from "../src/workflow-commands.js";
import { projectWorkflow, workflowExecutionOfRow } from "../src/workflow-view.js";
import { workflowNodeSummary } from "../src/workflow-node-summary.js";
import { WorkflowApprovalDetails } from "../../react/src/workflow-tab.js";
import { readModel } from "./workflow-fixtures.mjs";

const approval = { approvalId: "visit-a", question: "Approve <this> exact release?", context: { change: "Read this full context", secretless: "<script>unsafe()</script>" },
    contextSha256: "a".repeat(64), owner: { provider: "dev", subject: "alice", displayName: "Alice" }, activatedAt: "2026-11-12T00:00:00Z",
    deadlineAt: "2026-12-01T00:00:00Z", status: "pending", decision: null };
const execution = { nodeExecutionId: "visit-a", stateId: "consent", ordinal: 1, state: "pending", approval };
// The server's per-caller answer is on the approval row itself (mayAnswer, answerReason).
const answerable = { ...execution, approval: { ...approval, mayAnswer: true, answerReason: null } };
const model = { personCommands: { operations: ["approval_respond"] }, run: { runId: "run", status: "running" } };

test("the shared command pins the exact visit and digest and never carries an actor", () => {
    const checked = workflowRunCommandArgs("approval_respond", { approvalId: "visit-a", contextSha256: approval.contextSha256, decision: "rejected", reason: "Not ready" });
    assert.equal(checked.ok, true);
    assert.deepEqual(workflowRunCommandWire("approval_respond", "run", "op", checked.args), { operation: "approval_respond", operation_id: "op", run_id: "run",
        approval_id: "visit-a", context_sha256: approval.contextSha256, decision: "rejected", reason: "Not ready" });
    assert.equal(workflowRunCommandArgs("approval_respond", { ...checked.args, reason: " " }).ok, false);
    assert.equal(workflowRunCommandArgs("approval_respond", { ...checked.args, contextSha256: "stale" }).ok, false);
});
test("command access alone never infers consent authority and another visit cannot borrow it", () => {
    assert.equal(workflowApprovalView(model, answerable).mayAnswer, true);
    assert.equal(workflowApprovalView({ ...model, personCommands: { viewer: { allowed: true } } }, answerable).mayAnswer, false);
    assert.equal(workflowApprovalView({ ...model, personCommands: { operations: ["approval_respond"], viewer: { allowed: true } } }, execution).mayAnswer, false);
    assert.equal(workflowApprovalView(model, { approval: { ...approval, approvalId: "visit-b" } }).mayAnswer, false);
    assert.equal(workflowExecutionOfRow(execution).approval, approval);
});
for (const mobile of [false, true]) {
    test(`${mobile ? "phone" : "desktop"} approval details show the frozen proposal before usable controls`, () => {
        const html = renderToStaticMarkup(React.createElement("main", { className: mobile ? "is-mobile" : "is-desktop" },
            React.createElement(WorkflowApprovalDetails, { sessionId: "wf", controller: {}, approval: workflowApprovalView(model, answerable) })));
        assert.ok(html.indexOf("Proposal context") < html.indexOf(">Approve<"));
        assert.ok(html.includes("Read this full context") && html.includes("Owner: Alice") && html.includes("Answer before:"));
        assert.ok(html.includes("&lt;script&gt;") && !html.includes("<script>"));
        assert.ok(html.includes("font-size:16px") && html.includes("min-height:44px") && html.includes("maxLength=\"2000\""));
        const readOnly = renderToStaticMarkup(React.createElement(WorkflowApprovalDetails, { sessionId: "wf", controller: {},
            approval: workflowApprovalView({ ...model, personCommands: null }, answerable) }));
        assert.ok(!readOnly.includes(">Approve<") && !readOnly.includes(">Reject<"));
        assert.ok(readOnly.includes("directly or through a session that may control the Workflow"));
    });
}
// Build 4 guard: a row the server stamps false (no approval_respond) shows no bar on an overview read or a slice read.
test("a row stamped mayAnswer false for a Workflow without approval_respond shows no bar on an overview or a slice", () => {
    const stamped = { ...execution, approval: { ...approval, mayAnswer: false, answerReason: "This Workflow does not accept a person's approval answer." } };
    const reads = [{ ...model, personCommands: { operations: ["pause", "stop", "cancel"] } }, { ...model, personCommands: null }];
    for (const read of reads) {
        assert.equal(workflowApprovalView(read, stamped).mayAnswer, false);
        const html = renderToStaticMarkup(React.createElement(WorkflowApprovalDetails, { sessionId: "wf", controller: {},
            approval: workflowApprovalView(read, stamped) }));
        assert.ok(!html.includes("data-field=\"approval-bar\"") && !html.includes(">Approve<") && !html.includes("data-field=\"approval-reason\""));
        assert.ok(html.includes("This Workflow does not accept a person"));
    }
});
test("approval graphs project as approval nodes and host words direct the person to the portal", () => {
    const graph = { initial: "consent", states: [{ id: "consent", type: "approval", question: approval.question, timeoutSeconds: 172800,
        outcomes: ["approved", "rejected"], next: { approved: "done", rejected: "done", timed_out: "done" } }, { id: "done", type: "terminal", outcome: "succeeded" }] };
    const projection = projectWorkflow({ readModel: readModel({ graph: { ...graph, revision: 1 }, nodeExecutions: [execution] }) });
    const node = projection.nodes.find(item => item.id === "consent");
    assert.equal(node.kind, "approval");
    assert.equal(node.current.approval, approval);
    assert.match(workflowNodeSummary(node).now, /answer directly in the portal/i);
});
