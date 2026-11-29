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
import { workflowAgentNodeLog } from "../src/workflow-agent-log.js";
import { PilotSwarmUiController, UI_COMMANDS, appReducer, buildHistoryModel, createInitialState, createStore, selectWorkflowViewModal } from "../src/index.js";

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

// ── C2 fix round 1 (review of e309ddbb8) ──

/** The TUI's mounted details of `stateId` (its lines' text), with `view` merged into the Workflow view (a chosen visit). */
async function tuiDetails(read, stateId, options = {}) {
    const { store } = await tuiMount(read, stateId, options);
    return selectWorkflowViewModal(store.getState(), 200).detailsLines.map(line => line.text).join("\n");
}

/** The TUI's Workflow view mounted on `stateId`: { store, controller, reads } (`reads`, every readWorkflow call's options). */
async function tuiMount(read, stateId, { view = {}, events = [], definitions = null } = {}) {
    const reads = [];
    const transport = { getSessionEventsBefore: async () => [], readWorkflow: async (_id, options) => {
        reads.push(options ?? null);
        // An execution's whole value, as the server answers it (its input; its result the receipt).
        return options?.executionId ? { runId: options.runId, execution: { nodeExecutionId: options.executionId, input: { note: "whole" },
            result: { kind: "output", value: { clientMessageId: "workflow:c48f0f9f" } } } } : read;
    } };
    const store = createStore(appReducer, createInitialState({ mode: "local" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/loaded", sessions: [
        { sessionId: "owner", title: "Owner", status: "idle" },
        { sessionId: "wf", title: "Workflow: probe", status: read.run.status, sessionKind: "workflow", parentSessionId: "owner" },
    ] });
    store.dispatch({ type: "sessions/selected", sessionId: "wf" });
    store.dispatch({ type: "history/set", sessionId: "wf", history: buildHistoryModel(events) });
    store.dispatch({ type: "ui/workflowView", sessionId: "wf", view: { readModel: read, readModelRunId: null, ...view } });
    if (definitions) store.dispatch({ type: "ui/sessionDefinitions", ownerId: "owner", patch: { items: definitions } });
    await controller.handleCommand(UI_COMMANDS.OPEN_WORKFLOW_VIEW);
    store.dispatch({ type: "ui/modal", modal: { ...store.getState().ui.modal, selectedNodeId: stateId, detailsScroll: 0 } });
    return { store, controller, reads };
}
const chosen = (stateId, executionId) => ({ view: { selectedExecution: { runId: "run-1", stateId, executionId } } });
const SENTENCE = "Health probe failed because the target endpoint returned HTTP 503.";
const count = (text, part) => text.split(part).length - 1;

test("fix 1 A: the TUI binds the run's failure to the visit that failed it; an earlier visit of the step says its own status", async () => {
    const loop = [{ id: "probe", type: "script", runtime: "node", outcomes: ["ok", "retry"], next: { ok: "done", retry: "probe" } },
        { id: "done", type: "terminal", outcome: "succeeded" }];
    const read = readModel({ graph: { revision: 1, initial: "probe", states: loop },
        run: { status: "failed", terminalState: "probe", error: JSON.stringify({ code: "execution_failed", message: SENTENCE, details: { nodeExecutionId: "nx-probe-2" } }) },
        nodeExecutions: [done("probe", 1, "retry", { enteredAt: AT, endedAt: AT }),
            done("probe", 2, "execution_failed", { resultKind: "runtime_error", enteredAt: LATER, endedAt: LATER, predecessorId: "nx-probe-1",
                errorPreview: JSON.stringify({ code: "execution_failed", message: SENTENCE }) })] });
    const first = await tuiDetails(read, "probe", chosen("probe", "nx-probe-1"));
    assert.match(first, /^Status: Done · retry/m, first);
    assert.doesNotMatch(first, /^Status: Failed|^Outcome: ✕/m);
    // The failed visit: the banner's sentence and Status's, once each; no Error block says it again.
    const failed = await tuiDetails(read, "probe", chosen("probe", "nx-probe-2"));
    assert.match(failed, new RegExp(`^Status: Failed · ${SENTENCE.replace(/[.]/g, "\\.")}$`, "m"), failed);
    assert.equal(count(failed, SENTENCE), 2, failed);
    assert.doesNotMatch(failed, /^\s*Error\b/m);
});

test("fix 1 A: a failed Decision that failed the run says its failure once, in Status, with no second Decision line", async () => {
    const message = "The Decision provider is unavailable. Try again later.";
    const decide = [{ id: "route_ticket", type: "decision", input: "${input}", question: { type: "choice", instructions: "Which team?",
        criteria: { engineering: "Bugs", billing: "Payments" } }, next: { engineering: "done", billing: "done" } }, { id: "done", type: "terminal", outcome: "succeeded" }];
    const read = readModel({ graph: { revision: 1, initial: "route_ticket", states: decide },
        run: { status: "failed", terminalState: "route_ticket", error: JSON.stringify({ code: "unavailable", message, details: { nodeExecutionId: "nx-route_ticket-1" } }) },
        nodeExecutions: [done("route_ticket", 1, "unavailable", { resultKind: "runtime_error", enteredAt: AT, endedAt: LATER, attempts: 1,
            errorPreview: JSON.stringify({ code: "unavailable", message }) })] });
    const text = await tuiDetails(read, "route_ticket");
    assert.match(text, /^Status: Failed · The Decision provider is unavailable\. Try again later\.$/m, text);
    assert.doesNotMatch(text, /^Decision: /m);
    assert.equal(count(text, message), 2, "the banner and Status");
});

test("fix 1 C: the TUI's supplied Decision did not run and says who supplied it; its reason only in the verdict", async () => {
    const decide = [{ id: "route_ticket", type: "decision", input: "${input}", question: { type: "choice", instructions: "Which team?",
        criteria: { engineering: "Bugs", billing: "Payments" } }, next: { engineering: "done", billing: "done" } }, { id: "done", type: "terminal", outcome: "succeeded" }];
    const verdict = "Supplied · engineering · Engineering confirmed.";
    const read = readModel({ graph: { revision: 1, initial: "route_ticket", states: decide }, run: { status: "running" },
        nodeExecutions: [done("route_ticket", 1, "engineering", { enteredAt: AT, endedAt: LATER,
            outputPreview: JSON.stringify({ questionType: "choice", outcome: "engineering", selection: "engineering", model: null }),
            decisionSummary: { supplied: true, outcome: "engineering", text: verdict },
            supplied: { from: { workflowId: "wf-5", executionId: "nx-src" }, by: { by: "a person", name: "Ada (dev)" }, note: "Engineering confirmed.", at: AT } })] });
    const text = await tuiDetails(read, "route_ticket");
    assert.match(text, /^Visits: 1 · did not run$/m, text);
    assert.match(text, /^✎ Supplied in this Workflow · by a person · Ada \(dev\) · (2026-11-28 )?15:28:38 PST$/m);
    assert.equal(count(text, "Engineering confirmed."), 1, text);
    assert.match(text, /^Decision: Supplied · engineering · Engineering confirmed\.$/m);
});

test("fix 1 D: the TUI's send Output is what it sent (contract and masked payload), never the receipt's envelope", async () => {
    const receipt = '{"attempts":1,"clientMessageId":"workflow:c48f0f9f:run-1:nx-notify-1","contract":"Alert@1","deliveredAt":"2026-11-28T23:30:00.000000Z","exchangeId":"…';
    const read = (payloadPreview) => readModel({ run: { status: "running", outbox: [{ nodeExecutionId: "nx-notify-1", state: "delivered", attempts: 1,
        contract: "Alert@1", payloadPreview }] }, nodeExecutions: [done("notify", 1, "sent", { enteredAt: AT, endedAt: LATER, outputPreview: receipt })] });
    const text = await tuiDetails(read('{"text":"Ready for review"}'), "notify");
    assert.match(text, /^ {2}Output:\n {4}\{\n {6}"contract": "Alert@1",\n {6}"payload": \{\n {8}"text": "Ready for review"\n {6}\}\n {4}\}$/m, text);
    assert.doesNotMatch(text, /clientMessageId|attempts|exchangeId|deliveredAt/);
    assert.doesNotMatch(text, /f reads all/);
    // A payload cut short keeps its boundary; f does not offer the envelope as the whole value.
    const cut = await tuiDetails(read('{"text":"Ready for rev…'), "notify");
    assert.match(cut, /"payload": \{"text":"Ready for rev…/, cut);
    assert.doesNotMatch(cut, /clientMessageId|f reads all/);
});

test("fix 1 E: each time says the zone in force at its instant; a list says one zone only when all its rows share it", async () => {
    // 2026-11-01 in Los Angeles: 08:55Z is 01:55 PDT, 09:05Z is 01:05 PST (the clocks went back at 09:00Z).
    const before = "2026-11-01T08:55:00.000Z", after = "2026-11-01T09:05:00.000Z", now = Date.parse("2026-11-01T09:10:00.000Z");
    const node = script(["ok"], { ok: "next" });
    assert.equal(workflowVisitIo(node, visit({ enteredAt: before, endedAt: after }), { now }).header,
        "Visit 1 of 1 · entered 01:55:00 PDT · ended 01:05:00 PST");
    assert.equal(workflowVisitIo(node, visit({ enteredAt: before, endedAt: after }), { now, atMs: Date.parse("2026-11-01T09:00:00.000Z") }).header,
        "Visit 1 of 1 · entered 01:55:00 PDT · running");
    assert.equal(workflowVisitIo(node, visit({ enteredAt: after, endedAt: "2026-11-01T09:06:00.000Z" }), { now }).header,
        "Visit 1 of 1 · entered 01:05:00 · ended 01:06:00 PST");
    // The Workflow Log: no shared caption across the change; each row says its own zone.
    const events = [{ seq: 1, eventType: "workflow.started", createdAt: before, data: { runId: "run-1", name: "watch-flow" } },
        { seq: 2, eventType: "workflow.state_started", createdAt: after, data: { runId: "run-1", nodeExecutionId: "nx-poll-1", stateId: "poll", ordinal: 1 } }];
    const log = renderToStaticMarkup(h(WorkflowLog, { events, runId: "run-1" }));
    assert.doesNotMatch(log, /data-field="log-zone"/);
    assert.match(log, /<time[^>]*>(2026-11-01 )?01:55:00 PDT<\/time>/);
    assert.match(log, /<time[^>]*>(2026-11-01 )?01:05:00 PST<\/time>/);
    const one = renderToStaticMarkup(h(WorkflowLog, { events: events.slice(1), runId: "run-1" }));
    assert.match(one, /data-field="log-zone"[^>]*>Times PST</);
    assert.match(one, /<time[^>]*>(2026-11-01 )?01:05:00<\/time>/);
    // An agent node's Log: its visits' starts across the change.
    const agent = { id: "draft", kind: "agent", type: "agent", runs: 2, executions: [
        { id: "nx-draft-1", stateId: "draft", ordinal: 1, status: "completed", outcome: "done", resultKind: "business", enteredAt: before, endedAt: before },
        { id: "nx-draft-2", stateId: "draft", ordinal: 2, status: "completed", outcome: "done", resultKind: "business", enteredAt: after, endedAt: after }] };
    const alog = workflowAgentNodeLog({ node: agent, runId: "run-1", now });
    assert.equal(alog.zone, null);
    assert.deepEqual(alog.groups.map(group => group.header).sort(), ["Visit 1 · 01:55:00 PDT", "Visit 2 · 01:05:00 PST"]);
    assert.equal(workflowAgentNodeLog({ node: { ...agent, runs: 1, executions: agent.executions.slice(1) }, runId: "run-1", now }).zone, "PST");
    // The TUI's activity of a visit.
    const read = readModel({ nodeExecutions: [done("poll", 1, "changed", { enteredAt: before, endedAt: after })], run: { status: "running" } });
    const tuiEvents = [{ seq: 2, eventType: "workflow.state_started", createdAt: before, data: { runId: "run-1", nodeExecutionId: "nx-poll-1", stateId: "poll", ordinal: 1 } },
        { seq: 3, eventType: "workflow.state_completed", createdAt: after, data: { runId: "run-1", nodeExecutionId: "nx-poll-1", stateId: "poll", outcome: "changed", resultKind: "business" } }];
    const tui = await tuiDetails(read, "poll", { events: tuiEvents });
    assert.match(tui, /^Activity of this visit · newest first:$/m, tui);
    assert.match(tui, /^ {2}(2026-11-01 )?01:55:00 PDT · /m);
    assert.match(tui, /^ {2}(2026-11-01 )?01:05:00 PST · /m);
});

test("fix 1 G: a terminal the run reached, its visit not loaded, says Done, never Reached", () => {
    const projection = projectWorkflow({ readModel: readModel({ nodeExecutions: [done("poll", 1, "changed", { enteredAt: AT, endedAt: LATER })],
        run: { status: "completed", terminalState: "done", outcome: "succeeded" } }) });
    const end = projection.nodes.find(node => node.id === "done");
    assert.equal(end.stateLabel, "Done");
    assert.doesNotMatch(JSON.stringify(projection.nodes.map(node => node.stateLabel)), /Reached/);
});

test("fix 1 H: the TUI leaves out a send's stub description and keeps an authored one", async () => {
    const read = (about) => readModel({ graph: { revision: 1, initial: "poll", states: states.map(state => state.id === "notify" && about ? { ...state, about } : state) },
        run: { status: "running" } });
    assert.doesNotMatch(await tuiDetails(read(null), "notify"), /Sends an? Alert@1 message/);
    assert.match(await tuiDetails(read({ description: "Tells the parent what changed." }), "notify"), /^Tells the parent what changed\.$/m);
});

// ── C2 fix round 2 (review of 24fc52c66) ──

test("fix 2 A: a failure that names no visit (an execution limit before the next visit) stays the run's; the visit keeps its own words", async () => {
    const { workflowRunFailure } = await import("../src/workflow-owner.js");
    const LIMIT = "The run reached its limit of 1 node executions.";
    const OWN = "The script exited with code 1.";
    const loop = [{ id: "probe", type: "script", runtime: "node", outcomes: ["ok"], next: { ok: "done", failure: "probe" } },
        { id: "done", type: "terminal", outcome: "succeeded" }];
    const read = readModel({ graph: { revision: 1, initial: "probe", states: loop },
        run: { status: "failed", terminalState: "probe", error: JSON.stringify({ code: "limit_exceeded", message: LIMIT, details: { nodeExecutionId: null } }) },
        nodeExecutions: [done("probe", 1, "execution_failed", { resultKind: "runtime_error", enteredAt: AT, endedAt: LATER,
            errorPreview: JSON.stringify({ code: "execution_failed", message: OWN }) })] });
    const failure = workflowRunFailure(read.run, [], { graph: read.graph });
    assert.equal(failure.headline, `probe failed: ${LIMIT}`);
    const node = projectWorkflow({ readModel: read }).nodes.find(item => item.id === "probe");
    assert.doesNotMatch(workflowNodeNow(node, node.current, NOW, { failure }), /limit of 1/);
    const text = await tuiDetails(read, "probe");
    assert.equal(count(text, LIMIT), 1, `only the run's banner says the limit\n${text}`);
    assert.doesNotMatch(text, /^Status: Failed · The run reached/m);
    assert.match(text, new RegExp(`^ {2}Error · execution failed: .*${OWN.replace(/[.]/g, "\\.")}`, "m"), text);
});

test("fix 2 C: the TUI numbers the Workflow a supplied visit was supplied in, when its owner's definitions are loaded", async () => {
    const decide = [{ id: "route_ticket", type: "decision", input: "${input}", question: { type: "choice", instructions: "Which team?",
        criteria: { engineering: "Bugs", billing: "Payments" } }, next: { engineering: "done", billing: "done" } }, { id: "done", type: "terminal", outcome: "succeeded" }];
    const read = readModel({ graph: { revision: 1, initial: "route_ticket", states: decide }, run: { status: "running" },
        nodeExecutions: [done("route_ticket", 1, "engineering", { enteredAt: AT, endedAt: LATER,
            decisionSummary: { supplied: true, outcome: "engineering", text: "Supplied · engineering · Engineering confirmed." },
            supplied: { from: { workflowId: "wf-5", executionId: "nx-src" }, by: { by: "a person", name: "Ada (dev)" }, note: "Engineering confirmed.", at: AT } })] });
    const definitions = [{ definitionId: "def-1", name: "triage", currentRevision: 1, revisions: [], workflows: [
        { workflowSessionId: "wf-5", number: 5, revision: 1, runStatus: "completed" }, { workflowSessionId: "wf", number: 6, revision: 1, runStatus: "running" }] }];
    const text = await tuiDetails(read, "route_ticket", { definitions });
    assert.match(text, /^✎ Supplied in #6 · by a person · Ada \(dev\) · (2026-11-28 )?15:28:38 PST$/m, text);
});

test("fix 2 D: the TUI's send Output keeps the payload's strings as they are; f reads no receipt and says what it shows", async () => {
    const receipt = '{"attempts":1,"clientMessageId":"workflow:c48f0f9f:run-1:nx-notify-1","contract":"Alert@1","exchangeId":"ex-1"}';
    const read = (inputPreview) => readModel({ run: { status: "running", outbox: [{ nodeExecutionId: "nx-notify-1", state: "delivered", attempts: 1,
        contract: "Alert@1", payloadPreview: '{"text":"Ready  for review"}' }] },
        nodeExecutions: [done("notify", 1, "sent", { enteredAt: AT, endedAt: LATER, outputPreview: receipt, inputPreview })] });
    const whole = await tuiMount(read("{}"), "notify");
    const text = selectWorkflowViewModal(whole.store.getState(), 200).detailsLines.map(line => line.text).join("\n");
    assert.match(text, /^ {8}"text": "Ready {2}for review"$/m, text);
    const before = whole.reads.length;
    await whole.controller.loadWorkflowViewExecutionValue();
    assert.equal(whole.reads.length, before, "f does not read the send's receipt");
    assert.equal(whole.store.getState().ui.statusText, "This send's input and Output are shown whole; there is nothing more to read");
    // A cut input: f reads it, and says it read the input.
    const cut = await tuiMount(read(`{"note":"${"n".repeat(40)}…`), "notify");
    const at = cut.reads.length;
    await cut.controller.loadWorkflowViewExecutionValue();
    assert.ok(cut.reads.slice(at).some(options => options?.executionId === "nx-notify-1"), JSON.stringify(cut.reads));
    assert.match(cut.store.getState().ui.statusText, /whole input/);
    assert.doesNotMatch(selectWorkflowViewModal(cut.store.getState(), 200).detailsLines.map(line => line.text).join("\n"), /clientMessageId|exchangeId/);
});

// ── C2 fix round 3 (review of 2e5c42142) ──

test("fix 3: at 120 columns the TUI's send Output wraps a long payload line and keeps every character; f says shown whole only when it is", async () => {
    const receipt = '{"attempts":1,"clientMessageId":"workflow:c48f0f9f:run-1:nx-notify-1","contract":"Alert@1","exchangeId":"ex-1"}';
    const long = `Deploy  window opens at 09:00 PST for the westus3 canary ring; ${"rollout steps verified ".repeat(3)}with approval ref APR-7731`;
    const payloadPreview = JSON.stringify({ text: long });
    assert.ok(payloadPreview.length > 120);
    const read = (preview) => readModel({ run: { status: "running", outbox: [{ nodeExecutionId: "nx-notify-1", state: "delivered", attempts: 1,
        contract: "Alert@1", payloadPreview: preview }] },
        nodeExecutions: [done("notify", 1, "sent", { enteredAt: AT, endedAt: LATER, outputPreview: receipt, inputPreview: "{}" })] });
    const whole = await tuiMount(read(payloadPreview), "notify");
    const lines = selectWorkflowViewModal(whole.store.getState(), 120).detailsLines.map(line => line.text);
    const start = lines.indexOf("  Output:");
    assert.ok(start >= 0, lines.join("\n"));
    let end = start + 1;
    while (end < lines.length && lines[end].startsWith("    ")) end += 1;
    const block = lines.slice(start + 1, end);
    const squeeze = text => text.replace(/\s+/g, "");
    const sent = JSON.stringify({ contract: "Alert@1", payload: { text: long } }, null, 2);
    assert.equal(squeeze(block.join("")), squeeze(sent), block.join("\n"));
    assert.match(block.join("\n"), /"Deploy {2}window/);
    assert.match(block.join("\n"), /approval ref APR-7731"$/m);
    for (const line of lines) assert.ok(line.length <= 116, `${line.length}: ${line}`);
    const before = whole.reads.length;
    await whole.controller.loadWorkflowViewExecutionValue();
    assert.equal(whole.reads.length, before);
    assert.equal(whole.store.getState().ui.statusText, "This send's input and Output are shown whole; there is nothing more to read");
    // A payload preview the server cut short is not shown whole: f reads the whole input and says the message was longer.
    const clipped = await tuiMount(read(`${payloadPreview.slice(0, 60)}…`), "notify");
    const at = clipped.reads.length;
    await clipped.controller.loadWorkflowViewExecutionValue();
    const status = clipped.store.getState().ui.statusText;
    assert.doesNotMatch(status, /shown whole/);
    assert.match(status, /The sent message is longer than its stored preview/);
    assert.ok(clipped.reads.slice(at).some(options => options?.executionId === "nx-notify-1"), JSON.stringify(clipped.reads));
    assert.doesNotMatch(selectWorkflowViewModal(clipped.store.getState(), 120).detailsLines.map(line => line.text).join("\n"), /clientMessageId|exchangeId/);
});
