/**
 * UX C2 (Impeccable re-review of build 4): the Node panel and wording rulings that the shared model and the markup carry,
 * on the portal (desktop and phone) and the TUI alike.
 *
 * Run: node --test ui/core/test/workflow-ux-c-panels.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { projectWorkflow, workflowReplayFrames } from "../src/workflow-view.js";
import { workflowNodeNow, workflowNodeRuns } from "../src/workflow-node-summary.js";
import { workflowVisitIo } from "../src/workflow-visit-io.js";
import { workflowRerunSheet, workflowVisitProvenance } from "../src/workflow-rerun.js";
import * as errorWords from "../src/workflow-error-words.js";
import { workflowShortTime, workflowTimeTitle } from "../src/workflow-words.js";
import { ReplayBar, WorkflowLog, workflowApprovalDigest } from "../../react/src/workflow-tab.js";
import { WorkflowFailureDetails, WorkflowNodeSummary } from "../../react/src/workflow-panels.js";
import { WorkflowVisitSection } from "../../react/src/workflow-visit-io.js";
import { done, readModel, states } from "./workflow-fixtures.mjs";

// Not UTC on purpose: every Workflow time is in the reader's own zone (ruling 21, owner decision local-time-20261104).
process.env.TZ = "America/Los_Angeles";
const h = React.createElement;
const AT = "2026-11-28T23:28:38.000Z";
const LATER = "2026-11-28T23:36:23.000Z";
const NOW = Date.parse("2026-11-28T23:40:00.000Z");
const script = (outcomes, next) => ({ id: "provision", kind: "script", type: "script", outcomes, next, runs: 1 });
const visit = (extra = {}) => ({ id: "nx-1", ordinal: 1, status: "completed", resultKind: "business", outcome: "ok", enteredAt: AT, endedAt: LATER, ...extra });

test("ruling 5: a supplied result did not run: no duration, its reason once in the verdict, who supplied it by name", () => {
    const node = script(["provisioned", "failed"], { provisioned: "configure", failed: "failed" });
    const supplied = visit({ outcome: "provisioned", supplied: { from: { workflowId: "wf-5", executionId: "nx-src" }, note: "Checked in Azure.",
        at: AT, by: { by: "a person", name: "Ada (dev)" } } });
    assert.equal(workflowNodeRuns(node, supplied, NOW), "1 · did not run");
    assert.equal(workflowNodeNow(node, supplied, NOW), "Supplied · provisioned · Checked in Azure.");
    const provenance = workflowVisitProvenance(supplied, { numberOf: id => ({ "wf-5": 5, "wf-6": 6 })[id] ?? null, workflowNumber: 6, now: NOW });
    assert.equal(provenance.head, "✎ Supplied in #6 · by a person · Ada (dev) · 15:28:38 PST");
    const io = workflowVisitIo(node, supplied, { numberOf: () => 5, workflowNumber: 6, now: NOW });
    const html = renderToStaticMarkup(h(WorkflowVisitSection, { io }));
    assert.doesNotMatch(html, /data-field="supplied-reason"/);
    assert.doesNotMatch(html, /Checked in Azure/);
    // A visit that ran keeps its duration.
    assert.match(workflowNodeRuns(node, visit({ outcome: "provisioned" }), NOW), /^1 · last 7 min 45 s at 15:28 PST$/);
});

test("ruling 6: one status pattern, Done · <route>, on the Node panel and the graph and TUI state", () => {
    const two = script(["provisioned", "failed"], { provisioned: "configure", failed: "failed" });
    const one = script(["ok"], { ok: "next", failure: "failed" });
    assert.equal(workflowNodeNow(two, visit({ outcome: "provisioned" }), NOW), "Done · provisioned · 15:36 PST");
    assert.equal(workflowNodeNow(one, visit(), NOW), "Done · 15:36 PST");
    const agent = { id: "draft", kind: "agent", type: "agent", outcomes: ["done", "blocked"], next: { done: "a", blocked: "b" }, runs: 1 };
    assert.equal(workflowNodeNow(agent, visit({ outcome: "done" }), NOW), "Done · 15:36 PST");
    const ask = { id: "ask", kind: "request", type: "messaging", mode: "request", outcomes: ["responded", "declined"], next: { responded: "a" }, runs: 1 };
    assert.equal(workflowNodeNow(ask, visit({ outcome: "responded" }), NOW), "Done · answered · 15:36 PST");
    const end = { id: "done", kind: "terminal", type: "terminal", outcome: "succeeded", runs: 1 };
    assert.equal(workflowNodeNow(end, visit({ outcome: null }), NOW), "Done · 15:36 PST");
    // Failed keeps its word.
    assert.match(workflowNodeNow(two, visit({ resultKind: "runtime_error", outcome: "timed_out" }), NOW), /^Failed · limit/);
    // The graph and the TUI say the same: the shared state label.
    const projection = projectWorkflow({ readModel: readModel({ run: { status: "completed", terminalState: "done" },
        nodeExecutions: [done("poll", 1, "changed"), done("notify", 1, "sent"), done("await_ack", 1, "received"), done("done", 1, "succeeded")] }) });
    const label = id => projection.nodes.find(node => node.id === id).stateLabel;
    assert.equal(label("poll"), "Done · changed");
    assert.equal(label("await_ack"), "Done · received");
    assert.equal(label("done"), "Done");
    assert.ok(!projection.nodes.some(node => /Reached|Done · done|✓ answered/.test(node.stateLabel ?? "")));
    assert.ok(states.length);
});

test("ruling 7: the re-run sheet says a supplied step does not run once, not again as a warning", () => {
    const plan = {
        of: { workflowId: "wf-5", revision: 1 }, from: { executionId: "nx-route-1", stateId: "route", visit: 1 }, mode: "supply",
        modesAvailable: ["run_again", "continue", "supply"], supplyContract: { outcomes: ["a", "b"], outcomeOnly: true, nextByOutcome: {} },
        revision: { target: 1, source: 1, fits: true, problems: [] }, reused: { visits: 0, steps: [] },
        warnings: [{ code: "result_supplied", stateId: "route", message: "route · visit 1 does not run. Its result is supplied." },
            { code: "messages_sent", stateId: null, message: "The source Workflow sent 1 message after this point." }],
    };
    const sheet = workflowRerunSheet(plan, { draft: { mode: "supply", revision: 1, outcome: null }, name: "ux-sample", sourceNumber: 5, nextNumber: 6 });
    const all = [sheet.effect, ...sheet.warnings].join("\n");
    assert.equal(all.match(/does not run/g).length, 1, all);
    assert.deepEqual(sheet.warnings, ["The source Workflow sent 1 message after this point."]);
});

test("ruling 9a: a send step's Output is what it sent, its contract and payload, never the envelope", () => {
    const node = { id: "tell_parent", kind: "send", type: "messaging", mode: "send", contract: "Note@1", runs: 1 };
    const receipt = '{"attempts":1,"clientMessageId":"workflow:c48f0f9f-1111-2222-3333-444444444444:run-1:nx-1","contract":"Note@1","deliveredAt":"2026-11-28T23:30:00.000000Z","exchangeId":"…';
    const sent = visit({ outcome: "sent", outputPreview: receipt, outbox: { state: "delivered", contract: "Note@1", payloadPreview: '{"text":"Ready for review"}' } });
    const io = workflowVisitIo(node, sent, { now: NOW });
    assert.deepEqual(JSON.parse(io.output.text), { contract: "Note@1", payload: { text: "Ready for review" } });
    const noOutbox = workflowVisitIo(node, visit({ outcome: "sent", outputPreview: receipt }), { now: NOW });
    assert.deepEqual(JSON.parse(noOutbox.output.text), { contract: "Note@1" });
    for (const shown of [io.output.text, noOutbox.output.text]) assert.doesNotMatch(shown, /clientMessageId|attempts|exchangeId|deliveredAt/);
});

test("ruling 9b: a failure's Details: a readable line, stderr in at most 20 lines, the raw JSON under a closed Raw", () => {
    const stderr = Array.from({ length: 30 }, (_, at) => `    at frame${at} (file.js:${at}:1)`);
    const error = JSON.stringify({ code: "execution_failed", message: "The script exited with code 1.", details: { exitCode: 1, stderr: ["Error: boom", ...stderr].join("\n") } }, null, 2);
    const view = errorWords.workflowErrorDetailView(error);
    assert.equal(view.line, "execution_failed · The script exited with code 1. · exit code 1");
    assert.equal(view.stderr.split("\n").length, 21);
    assert.equal(view.stderr.split("\n").at(-1), "…");
    const html = renderToStaticMarkup(h(WorkflowFailureDetails, { failure: { words: "check failed: boom", details: error, leavesOut: false } }));
    const line = html.indexOf('data-field="failure-detail-line"'), err = html.indexOf('data-field="failure-stderr"'), raw = html.indexOf('data-field="failure-raw"');
    assert.ok(line > 0 && err > line && raw > err, html);
    assert.match(html, /<details class="ps-wf-failure-raw" data-field="failure-raw"><summary>Raw<\/summary><pre>/);
    assert.doesNotMatch(html.slice(0, raw), /&quot;code&quot;/);
});

test("ruling 21: every time is the reader's: single times say the zone, stacked rows are bare and their list says it once", () => {
    // 23:28:38 UTC is 15:28:38 PST in Los Angeles.
    assert.equal(workflowShortTime(AT, NOW), "15:28:38");
    assert.equal(workflowShortTime(AT, Date.parse("2026-11-30T20:00:00Z")), "2026-11-28 15:28:38");
    assert.equal(workflowTimeTitle(AT), "2026-11-28 15:28:38 PST");
    const node = script(["ok"], { ok: "next" });
    assert.equal(workflowVisitIo(node, visit(), { now: NOW }).header, "Visit 1 of 1 · entered 15:28:38 · ended 15:36:23 PST");
    assert.equal(workflowVisitIo(node, visit({ status: "pending", endedAt: null }), { now: NOW }).header, "Visit 1 of 1 · entered 15:28:38 PST · running");
    const projection = projectWorkflow({ readModel: readModel({ nodeExecutions: [done("poll", 1, "changed", { enteredAt: AT, completedAt: LATER })] }) });
    const frames = workflowReplayFrames(projection.allExecutions);
    const bar = renderToStaticMarkup(h(ReplayBar, { frames, index: null, playing: false, ended: true, startMs: frames[0].atMs, onGo() {}, onPlay() {}, onPause() {} }));
    assert.match(bar, /Live (2026-11-28 )?15:28:38 PST · poll/);
    const log = renderToStaticMarkup(h(WorkflowLog, { events: [{ seq: 1, eventType: "workflow.started", createdAt: AT, data: { runId: "run-1", name: "watch-flow" } }], runId: "run-1" }));
    assert.match(log, /data-field="log-zone"[^>]*>Times P[SD]T</);
    assert.doesNotMatch(log, /<time[^>]*>[^<]*P[SD]T/, "each row's time is bare; its tooltip has the full local time");
    assert.match(log, /<time title="2026-11-28 15:28:38 PST">/);
    assert.doesNotMatch(renderToStaticMarkup(h(WorkflowLog, { events: [], runId: "run-1" })) + bar + log, /UTC/);
});

test("ruling 11: the approval Context digest is key: value, never raw JSON", () => {
    const digest = workflowApprovalDigest({ issue: { title: "Fix it", number: 4 }, labels: ["a", "b"], change: "Merge PR 12" });
    assert.equal(digest, "issue: {…} · labels: [2 items] · change: Merge PR 12");
    assert.equal(workflowApprovalDigest('{"pr":12,"repo":"pilotswarm"}'), "pr: 12 · repo: pilotswarm");
});

test("ruling 19: a failed script's Node verdict is the banner's sentence, said once", async () => {
    const { workflowRunFailure } = await import("../src/workflow-owner.js");
    const SENTENCE = "Health probe failed because the target endpoint returned HTTP 503.";
    const error = JSON.stringify({ code: "execution_failed", message: SENTENCE });
    const read = readModel({ graph: { revision: 1, initial: "poll", states },
        run: { status: "failed", terminalState: "poll", outcome: null, error: JSON.stringify({ code: "execution_failed", message: SENTENCE,
            details: { nodeExecutionId: "nx-poll-1" } }) },
        nodeExecutions: [done("poll", 1, "execution_failed", { resultKind: "runtime_error", enteredAt: AT, endedAt: LATER, errorPreview: error })] });
    const projection = projectWorkflow({ readModel: read });
    const failure = workflowRunFailure(read.run, [], { graph: read.graph });
    assert.equal(failure.headline, `poll failed: ${SENTENCE}`);
    const node = projection.nodes.find(item => item.id === "poll");
    assert.equal(workflowNodeNow(node, node.current, NOW, { failure }), `Failed · ${SENTENCE} · 15:36 PST`);
    const html = renderToStaticMarkup(h(WorkflowNodeSummary, { selected: node, nodes: projection.nodes, select() {}, runId: projection.runId,
        visits: projection.allExecutions, failure }));
    assert.match(html, new RegExp(`data-fact="now"[^>]*>Failed · ${SENTENCE.replace(/[.]/g, "\\.")} · `));
    assert.equal(html.split(SENTENCE).length - 1, 1, "the sentence is said once, in the verdict");
    // Another node's failed visit keeps its own words.
    assert.match(workflowNodeNow({ ...node, id: "other" }, node.current, NOW, { failure }), /^Failed · execution failed/);
});

test("ruling 12: a send step's stub description that restates its head is left out", () => {
    const node = { id: "tell_parent", kind: "send", type: "messaging", mode: "send", contract: "Note@1", recipient: "parent", label: "Send · Note@1",
        runs: 0, next: { sent: "done" }, outcomes: ["sent"] };
    const html = renderToStaticMarkup(h(WorkflowNodeSummary, { selected: node, nodes: [node], select() {} }));
    assert.doesNotMatch(html, /Sends a Note@1 message/);
    const described = { ...node, about: { description: "Tells the parent the review is ready." } };
    assert.match(renderToStaticMarkup(h(WorkflowNodeSummary, { selected: described, nodes: [described], select() {} })), /Tells the parent the review is ready\./);
});
