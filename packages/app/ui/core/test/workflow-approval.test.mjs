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
    test(`${mobile ? "phone" : "desktop"} approval details put the answer first and the context once, closed`, () => {
        const html = renderToStaticMarkup(React.createElement("main", { className: mobile ? "is-mobile" : "is-desktop" },
            React.createElement(WorkflowApprovalDetails, { sessionId: "wf", controller: {}, approval: workflowApprovalView(model, answerable) })));
        // Review 2026-11-28 (UX-A1): the sticky bar, then the question, the due line, the Reason, and the context.
        const order = ["data-field=\"approval-bar\"", ">Approve<", ">Reject<", "data-field=\"approval-question\"", "data-field=\"approval-due\"",
            "data-field=\"approval-reason\"", "data-field=\"approval-context\""].map(mark => html.indexOf(mark));
        assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), `order ${order}`);
        assert.ok(html.includes("Waiting for you · due 00:00 UTC · You or the session can answer"));
        assert.ok(!html.includes("<details class=\"ps-wf-approval-context\" data-field=\"approval-context\" open"));
        assert.equal(html.split("Read this full context").length - 1, 2, "the digest and the closed context; no second copy");
        assert.ok(!html.includes("Proposal context") && !html.includes("Owner: Alice") && !html.includes("Answer before:"));
        assert.match(html, /title="This answer applies only to this proposal[^"]*"[^>]*>Approve</);
        assert.ok(html.includes("&lt;script&gt;") && !html.includes("<script>"));
        assert.ok(html.includes("font-size:16px") && html.includes("min-height:44px") && html.includes("maxLength=\"2000\""));
        const readOnly = renderToStaticMarkup(React.createElement(WorkflowApprovalDetails, { sessionId: "wf", controller: {},
            approval: workflowApprovalView({ ...model, personCommands: null }, answerable) }));
        assert.ok(!readOnly.includes(">Approve<") && !readOnly.includes(">Reject<") && !readOnly.includes("approval-bar"));
        assert.ok(readOnly.includes("directly or through a session that may control the Workflow"));
    });
}
test("an answered approval is one line: the verdict, who, and when in UTC", () => {
    const answered = { ...approval, status: "approved", decision: { decision: "approved", decidedBy: { name: "Ada" }, decidedAt: "2026-11-28T19:33:23Z" } };
    const html = renderToStaticMarkup(React.createElement(WorkflowApprovalDetails, { sessionId: "wf", controller: {},
        approval: workflowApprovalView(model, { ...execution, approval: answered }) }));
    assert.match(html, /<p class="ps-wf-approval-answered"[^>]*><strong>Approved<\/strong> by Ada · 2026-11-28 19:33:23 UTC<\/p>/);
    assert.ok(!html.includes("approval-bar") && !html.includes("approval-due"));
});
// Build 4 merge (UX A's sticky bar on the approvals follow-up): the bar reads the row's own mayAnswer, never a mirror.
test("the sticky answer bar follows the approval row's mayAnswer and the person's approval_respond command", () => {
    const render = (m, exec) => renderToStaticMarkup(React.createElement(WorkflowApprovalDetails, { sessionId: "wf", controller: {},
        approval: workflowApprovalView(m, exec) }));
    const bar = "data-field=\"approval-bar\"";
    assert.ok(render(model, answerable).includes(bar));
    const refused = render(model, { ...execution, approval: { ...approval, mayAnswer: false, answerReason: "Only Alice can answer this." } });
    assert.ok(!refused.includes(bar) && !refused.includes("data-field=\"approval-reason\"") && refused.includes("Only Alice can answer this."));
    const mirrorOnly = { ...model, personCommands: { ...model.personCommands, approvals: [{ approvalId: "visit-a", runId: "run", mayAnswer: true, reason: null }] } };
    assert.ok(!render(mirrorOnly, execution).includes(bar));
    assert.ok(!render({ ...model, personCommands: { operations: [] } }, answerable).includes(bar));
});
test("approval graphs project as approval nodes and the status line says who can answer and when", () => {
    const graph = { initial: "consent", states: [{ id: "consent", type: "approval", question: approval.question, timeoutSeconds: 172800,
        outcomes: ["approved", "rejected"], next: { approved: "done", rejected: "done", timed_out: "done" } }, { id: "done", type: "terminal", outcome: "succeeded" }] };
    const projection = projectWorkflow({ readModel: readModel({ graph: { ...graph, revision: 1 }, nodeExecutions: [execution] }) });
    const node = projection.nodes.find(item => item.id === "consent");
    assert.equal(node.kind, "approval");
    assert.equal(node.current.approval, approval);
    assert.equal(workflowNodeSummary(node).now, "Waiting for you · due 00:00 UTC · You or the session can answer");
    assert.equal(workflowNodeSummary({ ...node, current: { ...node.current, deadline: "2026-11-29T05:37:25Z" } }).now,
        "Waiting for you · due 05:37 UTC · You or the session can answer");
});
