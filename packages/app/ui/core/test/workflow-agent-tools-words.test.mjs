// Workflow Simplified stage 2.1c, FU-17: an agent node's tool limit in words, from
// the graph's `tools` (describeWorkflowState shows it only for a state that sets one): "None (it can only finish the
// step)" for `tools: none`, the names for a list, and nothing for a state without a limit.
//
// Run: node --test packages/app/ui/core/test/workflow-agent-tools-words.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { projectWorkflow, workflowAgentTools } from "../src/workflow-view.js";
import { workflowNodeSummary } from "../src/workflow-node-summary.js";
import { WorkflowNodeContent } from "../../react/src/workflow-panels.js";
import { readModel } from "./workflow-fixtures.mjs";

process.env.TZ = "UTC";

const states = [
    { id: "sealed", type: "agent", invoke: { source: "prompt" }, timeoutSeconds: 600, outcomes: ["ok"], tools: [], next: { ok: "listed" } },
    { id: "listed", type: "agent", invoke: { source: "prompt" }, timeoutSeconds: 600, outcomes: ["ok"], tools: ["read_facts", "web_fetch"],
        next: { ok: "open" } },
    { id: "open", type: "agent", invoke: { source: "prompt" }, timeoutSeconds: 600, outcomes: ["ok"], next: { ok: "done" } },
    { id: "done", type: "terminal", outcome: "succeeded" },
];
const model = readModel({ graph: { revision: 1, initial: "sealed", states } });
const nodeOf = id => projectWorkflow({ readModel: model }).nodes.find(node => node.id === id);

test("the tool limit in words, from the graph; the Node details say it only for a state that sets one", () => {
    assert.equal(workflowAgentTools(nodeOf("sealed")), "None");
    assert.equal(workflowAgentTools(nodeOf("listed")), "read_facts, web_fetch");
    assert.equal(workflowAgentTools(nodeOf("open")), null);
    assert.equal(workflowAgentTools(null), null);
    assert.equal(workflowNodeSummary(nodeOf("listed")).agent.tools, "read_facts, web_fetch");
    const projection = projectWorkflow({ readModel: model });
    for (const [id, words] of [["sealed", "None"], ["listed", "read_facts, web_fetch"], ["open", null]]) {
        const html = renderToStaticMarkup(React.createElement(WorkflowNodeContent, {
            tab: "details", selected: projection.nodes.find(node => node.id === id), nodes: projection.nodes, select: () => {},
        }));
        if (words === null) assert.ok(!html.includes("Tools"), id);
        else assert.ok(html.includes("Tools") && html.includes(words), `${id}: ${words}`);
    }
});
