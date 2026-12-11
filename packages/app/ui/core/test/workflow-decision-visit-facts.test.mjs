// Issue #338: Decision facts in WorkflowNodeSummary / RunNodePanel must match the shown visit
// (live selectedExecution or pinned replay frame), not always the node's current/latest visit.
// Run: node --test packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { projectWorkflow, workflowReplayFrames } from "../src/workflow-view.js";
import { RunNodePanel } from "../../react/src/workflow-tab.js";
import { done, readModel, row } from "./workflow-fixtures.mjs";

process.env.TZ = "UTC";
const BASE = Date.parse("2026-11-20T15:00:00.000Z");
const T = seconds => new Date(BASE + seconds * 1000).toISOString();
const MODEL = "shared-decision:ps-decision-1-1";

const CHOICE_STATES = [
    {
        id: "route_ticket",
        type: "decision",
        input: "${input}",
        question: {
            type: "choice",
            instructions: "Which team should handle this ticket?",
            criteria: {
                engineering: "Bugs and outages",
                billing: "Payments and refunds",
                support: "Account access",
            },
        },
        confidence: { minimumProbability: 0.5 },
        next: { engineering: "route_ticket", billing: "done", support: "route_ticket", uncertain: "done", failure: "done" },
    },
    { id: "done", type: "terminal", outcome: "succeeded" },
];

const SCORE_STATES = [
    {
        id: "score_ticket",
        type: "decision",
        input: "${input}",
        question: {
            type: "score",
            instructions: "How severe is this incident?",
            criteria: ["Minor", "Major"],
        },
        next: { scored: "done", failure: "done" },
    },
    { id: "done", type: "terminal", outcome: "succeeded" },
];

const controller = {
    dispatch() {},
    loadSession: async () => {},
    selectWorkflowExecution() {},
    loadWorkflowExecutionValue: async () => {},
};

function choiceOutput(outcome, selection, confidence, probabilities, { minimumProbability = 0.5, uncertain = false } = {}) {
    return {
        questionType: "choice",
        outcome,
        selection,
        confidence,
        probabilities,
        policy: { minimumProbability, uncertain },
        model: { qualified: MODEL },
    };
}

function factValue(html, fact) {
    const match = html.match(new RegExp(`data-fact="${fact}"[^>]*><span>[^<]*</span><strong>([^<]*)</strong>`));
    return match ? match[1] : null;
}

const VISIT_1_OUT = choiceOutput("engineering", "engineering", 0.92, { engineering: 0.92, billing: 0.05, support: 0.03 });
const VISIT_2_OUT = choiceOutput("support", "support", 0.85, { engineering: 0.05, billing: 0.1, support: 0.85 });
const VISIT_3_OUT = choiceOutput("billing", "billing", 0.6, { engineering: 0.2, billing: 0.6, support: 0.2 });

const CHOICE_LOOP_MODEL = readModel({
    graph: { revision: 1, initial: "route_ticket", states: CHOICE_STATES },
    run: { status: "completed", outcome: "succeeded", terminalState: "done", agentModels: { route_ticket: { model: MODEL } } },
    nodeExecutions: [
        done("route_ticket", 1, "engineering", {
            enteredAt: T(0), endedAt: T(5),
            inputPreview: "{\"attempt\":1}",
            outputPreview: JSON.stringify(VISIT_1_OUT),
            decisionInference: [{ nodeExecutionId: "nx-route_ticket-1", attempt: 1, usageKnown: true, usageState: "known", latencyMs: 210 }],
        }),
        done("route_ticket", 2, "support", {
            enteredAt: T(10), endedAt: T(15),
            inputPreview: "{\"attempt\":2}",
            outputPreview: JSON.stringify(VISIT_2_OUT),
            decisionInference: [{ nodeExecutionId: "nx-route_ticket-2", attempt: 1, usageKnown: true, usageState: "known", latencyMs: 310 }],
        }),
        done("route_ticket", 3, "billing", {
            enteredAt: T(20), endedAt: T(25),
            inputPreview: "{\"attempt\":3}",
            outputPreview: JSON.stringify(VISIT_3_OUT),
            decisionInference: [{ nodeExecutionId: "nx-route_ticket-3", attempt: 2, usageKnown: true, usageState: "known", latencyMs: 540 }],
        }),
        done("done", 1, "succeeded", { enteredAt: T(25), endedAt: T(25) }),
    ],
});

test("live visit selection aligns Decision facts and warning with the chosen visit and falls back cleanly for non-matching selections", () => {
    const live = projectWorkflow({ readModel: CHOICE_LOOP_MODEL });
    const node = live.nodes.find(item => item.id === "route_ticket");
    const render = selectedExecution => renderToStaticMarkup(React.createElement(RunNodePanel, {
        controller,
        selected: node,
        child: { sessionId: "wf-1", view: { selectedExecution }, projection: live, nodes: live.nodes },
    }));

    const visit1Html = render({ runId: live.runId, stateId: "route_ticket", executionId: "nx-route_ticket-1" });
    assert.match(visit1Html, /data-visit="nx-route_ticket-1"/);
    assert.ok(visit1Html.includes("Visit 1 of 3"), visit1Html);
    assert.equal(factValue(visit1Html, "decision-outcome"), "engineering");
    assert.equal(factValue(visit1Html, "decision-confidence"), "92%");
    assert.equal(factValue(visit1Html, "decision-probabilities"), "engineering 92% · billing 5% · support 3%");
    assert.equal(factValue(visit1Html, "decision-latency"), "210 ms");
    assert.doesNotMatch(visit1Html, /data-field="decision-warning"/, "visit 1 used one attempt and must not inherit visit 3's warning");

    for (const nonMatching of [
        null,
        { runId: "run-other", stateId: "route_ticket", executionId: "nx-route_ticket-1" },
        { runId: live.runId, stateId: "done", executionId: "nx-route_ticket-1" },
        { runId: live.runId, stateId: "route_ticket", executionId: "nx-route_ticket-99" },
    ]) {
        const fallbackHtml = render(nonMatching);
        assert.match(fallbackHtml, /data-visit="nx-route_ticket-3"/);
        assert.equal(factValue(fallbackHtml, "decision-outcome"), "billing");
        assert.equal(factValue(fallbackHtml, "decision-confidence"), "60%");
        assert.equal(factValue(fallbackHtml, "decision-latency"), "540 ms");
        assert.match(fallbackHtml, /data-field="decision-warning"/);
    }
});

test("live selection of a completed Decision visit while a later visit is pending shows the chosen visit's facts and keeps Now Running", () => {
    const runningModel = readModel({
        graph: { revision: 1, initial: "route_ticket", states: CHOICE_STATES },
        run: { status: "running", agentModels: { route_ticket: { model: MODEL } } },
        nodeExecutions: [
            done("route_ticket", 1, "engineering", {
                enteredAt: T(0), endedAt: T(5),
                inputPreview: "{\"attempt\":1}",
                outputPreview: JSON.stringify(VISIT_1_OUT),
                decisionInference: [{ nodeExecutionId: "nx-route_ticket-1", attempt: 1, usageKnown: true, usageState: "known", latencyMs: 210 }],
            }),
            done("route_ticket", 2, "support", {
                enteredAt: T(10), endedAt: T(15),
                inputPreview: "{\"attempt\":2}",
                outputPreview: JSON.stringify(VISIT_2_OUT),
            }),
            row("route_ticket", 3, "pending", { enteredAt: T(20), inputPreview: "{\"attempt\":3}" }),
        ],
    });
    const live = projectWorkflow({ readModel: runningModel });
    const node = live.nodes.find(item => item.id === "route_ticket");
    const html = renderToStaticMarkup(React.createElement(RunNodePanel, {
        controller,
        selected: node,
        child: {
            sessionId: "wf-1",
            view: { selectedExecution: { runId: live.runId, stateId: "route_ticket", executionId: "nx-route_ticket-1" } },
            projection: live,
            nodes: live.nodes,
        },
    }));

    assert.match(factValue(html, "now") ?? "", /^Running/);
    assert.ok(html.includes("Visit 1 of 3"), html);
    assert.equal(factValue(html, "decision-outcome"), "engineering");
    assert.equal(factValue(html, "decision-confidence"), "92%");
    assert.equal(factValue(html, "decision-probabilities"), "engineering 92% · billing 5% · support 3%");
    assert.equal(factValue(html, "decision-latency"), "210 ms");
});

test("score Decision loop aligns Score, Levels, and Latency with the chosen live visit", () => {
    const score1 = {
        questionType: "score",
        outcome: "scored",
        score: 1.25,
        levels: [{ label: "Minor", probability: 0.8 }, { label: "Major", probability: 0.2 }],
        model: { qualified: MODEL },
    };
    const score2 = {
        questionType: "score",
        outcome: "scored",
        score: 2.37,
        levels: [{ label: "Minor", probability: 0.1 }, { label: "Major", probability: 0.9 }],
        model: { qualified: MODEL },
    };
    const scoreModel = readModel({
        graph: { revision: 1, initial: "score_ticket", states: SCORE_STATES },
        run: { status: "completed", outcome: "succeeded", terminalState: "done", agentModels: { score_ticket: { model: MODEL } } },
        nodeExecutions: [
            done("score_ticket", 1, "scored", {
                enteredAt: T(0), endedAt: T(5),
                outputPreview: JSON.stringify(score1),
                decisionInference: [{ nodeExecutionId: "nx-score_ticket-1", attempt: 1, usageKnown: true, usageState: "known", latencyMs: 180 }],
            }),
            done("score_ticket", 2, "scored", {
                enteredAt: T(10), endedAt: T(15),
                outputPreview: JSON.stringify(score2),
                decisionInference: [{ nodeExecutionId: "nx-score_ticket-2", attempt: 1, usageKnown: true, usageState: "known", latencyMs: 620 }],
            }),
            done("done", 1, "succeeded", { enteredAt: T(15), endedAt: T(15) }),
        ],
    });
    const live = projectWorkflow({ readModel: scoreModel });
    const node = live.nodes.find(item => item.id === "score_ticket");
    const html = renderToStaticMarkup(React.createElement(RunNodePanel, {
        controller,
        selected: node,
        child: {
            sessionId: "wf-1",
            view: { selectedExecution: { runId: live.runId, stateId: "score_ticket", executionId: "nx-score_ticket-1" } },
            projection: live,
            nodes: live.nodes,
        },
    }));

    assert.match(html, /data-visit="nx-score_ticket-1"/);
    assert.ok(html.includes("Visit 1 of 2"), html);
    assert.equal(factValue(html, "decision-score"), "1.25");
    assert.equal(factValue(html, "decision-levels"), "Minor 80% · Major 20%");
    assert.equal(factValue(html, "decision-latency"), "180 ms");
});

test("replay pinned to an earlier Decision visit on a tied timestamp aligns Decision facts with the pinned visit", () => {
    const uncertainOut = choiceOutput("uncertain", "billing", 0.45, { engineering: 0.35, billing: 0.45, support: 0.2 },
        { minimumProbability: 0.5, uncertain: true });
    const tiedModel = readModel({
        graph: { revision: 1, initial: "route_ticket", states: CHOICE_STATES },
        run: { status: "completed", outcome: "succeeded", terminalState: "done", agentModels: { route_ticket: { model: MODEL } } },
        nodeExecutions: [
            done("route_ticket", 1, "engineering", {
                enteredAt: T(10), endedAt: T(10),
                inputPreview: "{\"attempt\":1}",
                outputPreview: JSON.stringify(VISIT_1_OUT),
                decisionInference: [{ nodeExecutionId: "nx-route_ticket-1", attempt: 1, usageKnown: true, usageState: "known", latencyMs: 210 }],
            }),
            done("route_ticket", 2, "uncertain", {
                enteredAt: T(10), endedAt: T(10),
                inputPreview: "{\"attempt\":2}",
                outputPreview: JSON.stringify(uncertainOut),
                decisionInference: [{ nodeExecutionId: "nx-route_ticket-2", attempt: 2, usageKnown: true, usageState: "known", latencyMs: 540 }],
            }),
            done("done", 1, "succeeded", { enteredAt: T(15), endedAt: T(15) }),
        ],
    });
    const live = projectWorkflow({ readModel: tiedModel });
    const frame = workflowReplayFrames(live.allExecutions).find(item => item.nodeExecutionId === "nx-route_ticket-1");
    assert.ok(frame);
    const replayed = projectWorkflow({ readModel: tiedModel, asOf: frame.atMs });
    const node = replayed.nodes.find(item => item.id === "route_ticket");
    assert.equal(node.current.id, "nx-route_ticket-2", "precondition: node.current is visit 2 on tied timestamp");

    const html = renderToStaticMarkup(React.createElement(RunNodePanel, {
        controller,
        selected: node,
        replayFrame: frame,
        visits: live.allExecutions,
        child: { sessionId: "wf-1", view: {}, projection: replayed, nodes: replayed.nodes },
    }));

    assert.match(html, /data-visit="nx-route_ticket-1"/);
    assert.equal(factValue(html, "decision-outcome"), "engineering");
    assert.equal(factValue(html, "decision-uncertain"), "No");
    assert.equal(factValue(html, "decision-confidence"), "92%");
    assert.equal(factValue(html, "decision-latency"), "210 ms");
    assert.doesNotMatch(html, /data-field="decision-warning"/);
});
