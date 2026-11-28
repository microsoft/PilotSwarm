/**
 * Review 2026-11-28 (stream A): the route a decision took is marked, a Log visit links only its node's name, and the
 * Variables panel says "No variables." with Remove off when there is nothing to remove.
 *
 * Run: node --test ui/core/test/workflow-ux-a.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { workflowNodeNext } from "../src/workflow-node-summary.js";
import { WorkflowLog } from "../../react/src/workflow-tab.js";
import { WorkflowVariables } from "../../react/src/workflow-panels.js";

process.env.TZ = "UTC";

test("UX-A3: Next marks only the route taken with ▶", () => {
    const node = { id: "route", type: "decision", next: { agent_review: "review", human_review: "ask" } };
    const taken = workflowNodeNext(node, "agent_review");
    assert.deepEqual(taken.lines.map(line => line.text), ["▶ agent_review → review", "human_review → ask"]);
    assert.equal(taken.lines[0].taken, true);
    assert.equal(Object.hasOwn(taken.lines[1], "taken"), false);
    assert.ok(workflowNodeNext(node).lines.every(line => !line.text.startsWith("▶")), "no visit shown: no mark");
});

test("UX-A11: a Log visit is plain text with only its node's name as the link", () => {
    const events = [{ seq: 1, eventType: "workflow.state_started", createdAt: "2026-11-28T19:27:58.000Z",
        data: { runId: "run-1", nodeExecutionId: "nx-1", stateId: "poll", ordinal: 1, step: 1, type: "script" } }];
    const html = renderToStaticMarkup(React.createElement(WorkflowLog, { events, runId: "run-1", runs: [{ runId: "run-1", mode: "live", status: "running" }],
        replay: { current: null, visits: new Set(["nx-1"]), onVisit: () => {} } }));
    const link = /<button[^>]*data-action="replay-visit"[^>]*>([^<]*)<\/button>/u.exec(html);
    assert.ok(link, html);
    assert.equal(link[1], "poll", "the link is the node's name only");
    assert.match(html, /<span>● <button[^>]*>poll<\/button> started<\/span>/u);
    assert.match(link[0], /aria-label="● poll started"/u, "the button's name keeps the whole line");
});

test("UX-A12: no variables says so in two words; the help is a tooltip; Remove is off with no name", () => {
    const model = { runId: "run-1", revision: 1, entries: [], complete: true, editable: true, busy: false, note: "No variables.", preview: null };
    const html = renderToStaticMarkup(React.createElement(WorkflowVariables, { controller: {}, sessionId: "s-1", model, id: "vars" }));
    assert.match(html, /No variables\./u);
    assert.match(html, /data-field="variables-help"[^>]*>ⓘ</u);
    assert.doesNotMatch(html, /<p[^>]*>Nodes read these variables/u, "no help paragraph");
    assert.match(html, /<button[^>]*disabled=""[^>]*data-operation="remove"|<button[^>]*data-operation="remove"[^>]*disabled=""/u, html);
});
