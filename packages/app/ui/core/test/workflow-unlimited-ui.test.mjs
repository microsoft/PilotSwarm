/**
 * UI projection & Portal panel tests for E05:
 * - projectWorkflow passes prunedExecutions into node projection context
 * - When context.complete && prunedExecutions > 0, node sets partial: false and pruned: runs > list.length
 * - When older retained pages still exist (complete === false), partial stays true so Load older visits still works
 * - When prunedExecutions === 0, finite partial behavior is unchanged
 * - WorkflowAgentLog shows "Older visits pruned" instead of a no-op "Load older visits" button when pruned
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { projectWorkflow } from "../src/workflow-view.js";
import { workflowAgentNodeLog } from "../src/workflow-agent-log.js";
import { workflowNodeSummary } from "../src/workflow-node-summary.js";
import { WorkflowAgentLog, WorkflowNodeContent, WorkflowNodeSummary } from "../../react/src/workflow-panels.js";
import { readModel, done } from "./workflow-fixtures.mjs";

const byId = (projection, id) => projection.nodes.find(node => node.id === id);

test("E05: complete pruned run sets partial=false and pruned=(runs > list.length) on projected nodes", () => {
    const model = readModel({
        run: { prunedExecutions: 500 },
        nodeExecutions: [
            done("poll", 501, "again"),
            done("poll", 502, "changed"),
            done("notify", 1, "sent"),
        ],
    });
    const projection = projectWorkflow({ readModel: model });
    assert.equal(projection.readModel.run.prunedExecutions, 500);
    assert.equal(projection.historyComplete, true);

    const poll = byId(projection, "poll");
    assert.equal(poll.runs, 502);
    assert.equal(poll.partial, false, "pruned complete run must not flag poll as partial");
    assert.equal(poll.pruned, true, "poll has older pruned visits (502 > 2)");
    assert.equal(poll.card.badge.text, "↻ 502");

    // A state whose visits were all retained (runs === list.length) is neither partial nor pruned.
    const notify = byId(projection, "notify");
    assert.equal(notify.runs, 1);
    assert.equal(notify.partial, false);
    assert.equal(notify.pruned, false);

    // Details tab does not falsely say "502 in loaded history".
    const detailsHtml = renderToStaticMarkup(React.createElement(WorkflowNodeContent, {
        tab: "details",
        selected: poll,
        nodes: projection.nodes,
        select: () => {},
    }));
    assert.ok(!detailsHtml.includes("in loaded history"), detailsHtml);

    // D1: non-agent unlimited runs surface "Older visits pruned" in the run banner and Node panel Visits tooltip.
    assert.ok(
        projection.banners.some(b => b.level === "info" && b.text === "Older visits pruned (500)"),
        JSON.stringify(projection.banners),
    );
    assert.equal(workflowNodeSummary(poll).runsTitle, "Older visits pruned");
    assert.equal(workflowNodeSummary(notify).runsTitle, null);
    const summaryHtml = renderToStaticMarkup(React.createElement(WorkflowNodeSummary, {
        selected: poll,
        nodes: projection.nodes,
        select: () => {},
    }));
    assert.ok(summaryHtml.includes('title="Older visits pruned"'), summaryHtml);
});

test("E05: pruned run with unloaded retained pages keeps partial=true until all retained pages are loaded", () => {
    const model = readModel({
        run: {
            prunedExecutions: 500,
            pages: {
                executions: { order: "newest_first", limit: 2, nextCursor: { v: 1, section: "executions", after: { enteredAt: "t", nodeExecutionId: "nx-poll-501" } }, openComplete: true },
                inbox: { order: "newest_first", limit: 50, nextCursor: null, openComplete: true },
                outbox: { order: "newest_first", limit: 50, nextCursor: null, openComplete: true },
            },
        },
        nodeExecutions: [
            done("poll", 501, "again"),
            done("poll", 502, "again"),
        ],
    });
    const projection = projectWorkflow({ readModel: model });
    assert.equal(projection.historyComplete, false);
    const poll = byId(projection, "poll");
    assert.equal(poll.partial, true);
    assert.equal(poll.pruned, false);
});

test("E05: finite unpruned run keeps partial=true when runs > list.length", () => {
    const model = readModel({
        nodeExecutions: [
            done("poll", 10, "again"),
            done("poll", 11, "again"),
        ],
    });
    const projection = projectWorkflow({ readModel: model });
    assert.ok(!projection.banners.some(b => /Older visits pruned/.test(b.text)), JSON.stringify(projection.banners));
    const poll = byId(projection, "poll");
    assert.equal(poll.partial, true);
    assert.equal(poll.pruned, false);
    assert.equal(workflowNodeSummary(poll).runsTitle, "Older visits not loaded");
});

test("E05: Portal WorkflowAgentLog shows 'Older visits pruned' instead of a no-op Load older visits button", () => {
    const prunedNode = {
        id: "poll",
        type: "script",
        runs: 502,
        partial: false,
        pruned: true,
        executions: [
            { id: "nx-poll-502", stateId: "poll", ordinal: 502, status: "completed", outcome: "again", resultKind: "business", enteredAt: "2026-12-19T00:10:00.000Z", endedAt: "2026-12-19T00:10:01.000Z" },
            { id: "nx-poll-501", stateId: "poll", ordinal: 501, status: "completed", outcome: "again", resultKind: "business", enteredAt: "2026-12-19T00:09:00.000Z", endedAt: "2026-12-19T00:09:01.000Z" },
        ],
    };
    const log = workflowAgentNodeLog({ node: prunedNode, events: [], agentSessions: new Map(), runId: "run-1" });
    assert.equal(log.partial, false);
    assert.equal(log.pruned, true);

    const html = renderToStaticMarkup(React.createElement(WorkflowAgentLog, {
        log,
        nodeId: "poll",
        onOlderVisits: () => {},
    }));
    assert.ok(html.includes("Older visits pruned"), `expected 'Older visits pruned' in:\n${html}`);
    assert.ok(!html.includes("Load older visits"), `must not render no-op Load older visits button:\n${html}`);
    assert.ok(!html.includes('data-action="older-executions"'), `must not render older-executions button:\n${html}`);

    // Contrast: when partial=true (unloaded retained pages), Load older visits button still renders.
    const partialLog = workflowAgentNodeLog({ node: { ...prunedNode, partial: true, pruned: false }, events: [], agentSessions: new Map(), runId: "run-1" });
    const partialHtml = renderToStaticMarkup(React.createElement(WorkflowAgentLog, {
        log: partialLog,
        nodeId: "poll",
        onOlderVisits: () => {},
    }));
    assert.ok(partialHtml.includes("Older visits not loaded.") && partialHtml.includes('data-action="older-executions"'), partialHtml);
});
