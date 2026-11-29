/**
 * Workflow Simplified, owner feedback 2026-11-06T13:43Z: the Workflow tab's header and toolbar buttons are icons whose
 * tooltip reads "name — explanation" (F1), and the count of a definition's Workflows is in the Workflow picker, not
 * beside the definition (F2): one group labelled with the count, newest first, each option "#7 · Running · 05:38:01",
 * and the closed picker "#7" (ruling 9: was "#7 of 7").
 *
 * Run: node --test ui/core/test/workflow-simplified-icons-picker.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    workflowElapsedText, workflowPickerFace, workflowPickerGroupLabel, workflowPickerOptionLabel, workflowRunTimes, workflowSessionClock, workflowStateOf, workflowTabButtonTip,
} from "../src/workflow-owner.js";

test("the Workflow picker's group says the count, each option its number, state and start, and the closed picker '#n of count'", () => {
    assert.equal(workflowPickerGroupLabel(7), "7 Workflows");
    assert.equal(workflowPickerGroupLabel(1), "1 Workflow");
    assert.equal(workflowPickerGroupLabel(undefined), "0 Workflows");
    assert.equal(workflowPickerOptionLabel({ number: 7, state: "Running", started: "05:38:01" }), "#7 · Running · 05:38:01");
    // A part not known yet is left out, never shown as a placeholder.
    assert.equal(workflowPickerOptionLabel({ number: 3, state: "Completed" }), "#3 · Completed");
    assert.equal(workflowPickerOptionLabel({ number: 2, state: null, started: "" }), "#2");
    // Review UI2-F5: on a phone the run's revision follows, when known.
    assert.equal(workflowPickerOptionLabel({ number: 7, state: "Running", started: "05:38:01", revision: 2 }), "#7 · Running · 05:38:01 · rev 2"); // UX-A6: the header meta's "rev N"
    assert.equal(workflowPickerOptionLabel({ number: 7, state: "Running", revision: null }), "#7 · Running");
    // Owner, 2026-11-07T00:03Z: "#1 · 1.0.0 · Canceled · 15:40".
    assert.equal(workflowPickerOptionLabel({ number: 1, version: "1.0.0", state: "Canceled", started: "15:40" }), "#1 · 1.0.0 · Canceled · 15:40");
    assert.equal(workflowPickerFace(7), "#7");
    assert.equal(workflowPickerFace(2), "#2");
    assert.equal(workflowPickerFace(1, 0), "#1");
});

test("a Workflow's start and elapsed time come from its live run's own events; a test run's are left out", () => {
    const at = seconds => new Date(Date.UTC(2026, 10, 6, 13, 38, seconds)).toISOString();
    const events = [
        { eventType: "workflow.started", createdAt: at(1), data: { runId: "run-test", mode: "test" } },
        { eventType: "workflow.started", createdAt: at(2), data: { runId: "run-1" } },
        { eventType: "workflow.completed", createdAt: at(50), data: { runId: "run-test", mode: "test" } },
    ];
    const running = workflowRunTimes(events, "run-1", Date.parse(at(2)) + 165_000);
    assert.equal(running.started, Date.parse(at(2)));
    assert.equal(workflowElapsedText(running.took), "2:45", "still running: up to now");
    const ended = workflowRunTimes([...events, { eventType: "workflow.failed", createdAt: at(32), data: { runId: "run-1" } }], "run-1");
    assert.equal(workflowElapsedText(ended.took), "0:30");
    assert.deepEqual(workflowRunTimes([], null), { started: null, took: null });
    // Review 18:45Z (D-W6's exception): the Workflow's own elapsed time is the owner's clock form, m:ss or h:mm:ss.
    assert.equal(workflowElapsedText(3_725_000), "1:02:05");
    assert.equal(workflowElapsedText(820), "0:01");
    assert.equal(workflowElapsedText(null), null);
});

test("review UX-A 4: an ended run's clock stops at its end, and the list and header read the same run times", () => {
    const at = seconds => new Date(Date.UTC(2026, 10, 28, 19, 20, 0) + seconds * 1000).toISOString();
    const events = [{ eventType: "workflow.started", createdAt: at(0), data: { runId: "run-1" } },
        { eventType: "workflow.node.completed", createdAt: at(400), data: { runId: "run-1" } }];
    const later = Date.parse(at(533));
    // The live completion arrived in the read model before its end event: the clock froze at the run's end (7:22), not now (8:53).
    const run = { runId: "run-1", mode: "live", status: "completed", createdAt: at(0), finishedAt: at(442) };
    assert.equal(workflowElapsedText(workflowRunTimes(events, "run-1", later, run).took), "7:22");
    // Fix 2, ruling 7: ended with no end time known yet: no clock, never one taken from its last event nor now.
    assert.equal(workflowRunTimes(events, "run-1", later, { ...run, finishedAt: null }).took, null);
    // A running run still counts up to now; another run's times are never borrowed.
    assert.equal(workflowElapsedText(workflowRunTimes(events, "run-1", later, { ...run, status: "running", finishedAt: null }).took), "8:53");
    assert.equal(workflowElapsedText(workflowRunTimes(events, "run-1", later, { ...run, runId: "run-2" }).took), "8:53");
    // The list (no events loaded) and the header (events loaded) say the same time: the run's own.
    const failed = { runId: "run-1", mode: "live", status: "failed", createdAt: at(0), finishedAt: at(9) };
    assert.equal(workflowElapsedText(workflowRunTimes(undefined, "run-1", later, failed).took), "0:09");
    assert.equal(workflowElapsedText(workflowRunTimes([...events, { eventType: "workflow.failed", createdAt: at(0), data: { runId: "run-1" } }],
        "run-1", later, failed).took), "0:09");
});

test("review fixes, ruling 7: the clock freezes from the state chip's own end evidence, never from unrelated events", () => {
    const at = seconds => new Date(Date.UTC(2026, 10, 28, 19, 20, 0) + seconds * 1000).toISOString();
    const later = Date.parse(at(533));
    const events = [{ eventType: "workflow.started", createdAt: at(0), data: { runId: "run-1" } },
        { eventType: "workflow.node.completed", createdAt: at(100), data: { runId: "run-1" } },
        // Unrelated events after the run (an unscoped note, another run's line) never become its end.
        { eventType: "session.note", createdAt: at(500), data: {} },
        { eventType: "workflow.node.completed", createdAt: at(510), data: { runId: "run-2" } }];
    const ended = { runId: "run-1", mode: "live", status: "completed", createdAt: at(0), finishedAt: null };
    // Fix 2, ruling 7: neither the run's finishedAt nor its own end event: no end is invented.
    assert.equal(workflowRunTimes(events, "run-1", later, ended).took, null);
    // Ended with no evidence of when: unknown, never a clock that keeps counting.
    assert.equal(workflowRunTimes([], "run-1", later, { ...ended, createdAt: at(0) }).took, null);
    const child = (status, updatedAt) => ({ sessionId: "wf-1", parentSessionId: "owner", sessionKind: "workflow", status, updatedAt,
        workflowRun: { status }, title: "Workflow: flow" });
    const view = run => ({ readModel: { run, runs: [{ runId: "run-1", mode: "live", status: run.status, createdAt: run.createdAt, finishedAt: run.finishedAt ?? null }] },
        readModelAt: at(200) });
    const running = { runId: "run-1", mode: "live", status: "running", createdAt: at(0), finishedAt: null };
    // A live run counts up to now.
    assert.equal(workflowElapsedText(workflowSessionClock(child("running", at(200)), view(running), events, later).took), "8:53");
    // Stale read, then a reconnect: the row says it ended after the read, so the chip says Completed and the clock stops
    // with no time (fix 2, ruling 7: never the row's update), not now.
    const stale = child("completed", at(442));
    assert.equal(workflowSessionClock(stale, view(running), [], later).took, null);
    // The list with no detailed run read: the live summary row in runs[] has the run's own times.
    const listed = { readModel: { run: null, runs: [{ runId: "run-1", mode: "live", status: "failed", createdAt: at(0), finishedAt: at(9) }] } };
    assert.equal(workflowElapsedText(workflowSessionClock(child("failed", at(9)), listed, undefined, later).took), "0:09");
    // A detailed read of another run (a replayed or older run) never lends its times to the live run.
    const other = { readModel: { run: { ...running, runId: "run-0", finishedAt: at(3) }, runs: listed.readModel.runs } };
    assert.equal(workflowElapsedText(workflowSessionClock(child("failed", at(9)), other, undefined, later).took), "0:09");
});

test("fix 2 R7: the state chip and the clock end on one run-scoped observation, never a session update", () => {
    const at = seconds => new Date(Date.UTC(2026, 10, 28, 19, 20, 0) + seconds * 1000).toISOString();
    const later = Date.parse(at(900));
    const child = (status, updatedAt) => ({ sessionId: "wf-1", parentSessionId: "owner", sessionKind: "workflow", status, updatedAt,
        workflowRun: { status }, title: "Workflow: flow" });
    const runRow = (status, finishedAt = null) => ({ runId: "run-1", mode: "live", status, createdAt: at(0), finishedAt });
    const view = (run, readAt = at(100)) => ({ readModel: { run, runs: [{ ...run }] }, readModelAt: readAt });
    // As the runtime records them: started, node lines and the end event, each naming its run; another run's end too.
    const replay = [
        { eventType: "workflow.started", createdAt: at(0), data: { runId: "run-1", name: "flow" } },
        { eventType: "workflow.node.started", createdAt: at(1), data: { runId: "run-1", stateId: "draft" } },
        { eventType: "workflow.node.completed", createdAt: at(300), data: { runId: "run-1", stateId: "draft", outcome: "succeeded" } },
        { eventType: "workflow.failed", createdAt: at(350), data: { runId: "run-0", stateId: "fail", outcome: "failed" } },
        { eventType: "workflow.completed", createdAt: at(442), data: { runId: "run-1", name: "flow", stateId: "done", outcome: "succeeded" } },
    ];
    // Event before row: the end event is loaded while the read model and the row still say running. Both end together.
    const running = view(runRow("running"));
    const early = child("running", at(100));
    assert.equal(workflowStateOf(early, running, replay).key, "completed");
    assert.equal(workflowElapsedText(workflowSessionClock(early, running, replay, later).took), "7:22");
    // Without the end event (only another run's), both still run.
    const others = replay.filter(event => event.eventType !== "workflow.completed");
    assert.equal(workflowStateOf(early, running, others).key, "running");
    assert.equal(workflowElapsedText(workflowSessionClock(early, running, others, later).took), "15:00");
    // A title written after the end, then a reconnect: the row's update moves, the clock does not.
    for (const updated of [at(442), at(800)]) {
        const row = child("completed", updated);
        assert.equal(workflowStateOf(row, running, replay).key, "completed");
        assert.equal(workflowElapsedText(workflowSessionClock(row, running, replay, later).took), "7:22");
        // Only the row says it ended: the chip ends and the clock stops with no time, never at the row's update.
        assert.equal(workflowStateOf(row, running, []).key, "completed");
        assert.equal(workflowSessionClock(row, running, [], later).took, null);
    }
    // A summary-only list (runs[] row, no detailed read, no events): the run's own finishedAt.
    const listed = { readModel: { run: null, runs: [runRow("completed", at(442))] } };
    assert.equal(workflowElapsedText(workflowSessionClock(child("completed", at(800)), listed, undefined, later).took), "7:22");
    // The read caught up: same chip, same time.
    const caught = view(runRow("completed", at(442)), at(442));
    assert.equal(workflowStateOf(child("completed", at(800)), caught, replay).key, "completed");
    assert.equal(workflowElapsedText(workflowSessionClock(child("completed", at(800)), caught, replay, later).took), "7:22");
});

test("fix 3 R2: history before the read: the chip and the clock read the run's own end, never Running beside a stopped clock", () => {
    const at = seconds => new Date(Date.UTC(2026, 10, 28, 19, 20, 0) + seconds * 1000).toISOString();
    const later = Date.parse(at(60));
    // The session row still says running, and no read model has arrived yet (what WorkflowRunView and the lists pass).
    const row = { sessionId: "wf-1", parentSessionId: "owner", sessionKind: "workflow", status: "running", updatedAt: at(1),
        workflowRun: { status: "running" }, title: "Workflow: flow" };
    const view = {};
    const history = [
        { eventType: "workflow.started", createdAt: at(0), data: { runId: "run-1", mode: "live", name: "flow" } },
        { eventType: "workflow.failed", createdAt: at(3), data: { runId: "run-1", stateId: "poll", outcome: null,
            error: JSON.stringify({ code: "timed_out", message: "poll timed out." }) } },
    ];
    const chip = workflowStateOf(row, view, history);
    const clock = workflowSessionClock(row, view, history, later);
    assert.equal(chip.key, "failed");
    assert.equal(workflowElapsedText(clock.took), "0:03");
    // History that names no live run it started (another run's end, a test's start): neither the chip nor the clock use it.
    for (const other of [[history[1]], [{ ...history[0], data: { ...history[0].data, mode: "test" } }, history[1]]]) {
        assert.equal(workflowStateOf(row, view, other).key, "running");
        assert.equal(workflowSessionClock(row, view, other, later).took, null);
    }
});

test("each icon button of the Workflow tab has its explanation, for a tooltip that reads 'name — explanation'", () => {
    assert.equal(workflowTabButtonTip("pause"), "no new node starts; started nodes finish");
    assert.equal(workflowTabButtonTip("start", { number: 8 }), "start Workflow #8 from this definition");
    assert.equal(workflowTabButtonTip("start-another", { name: "watch-flow", number: 3 }), "ask the session to start watch-flow #3 from this definition");
    assert.equal(workflowTabButtonTip("save", { revision: 4 }), "save as a new revision after revision 4");
    // Owner, 2026-11-06T19:40Z (F7): full screen's way out.
    assert.equal(workflowTabButtonTip("exit-full-screen"), "bring back the session and the sessions");
    for (const kind of ["definition", "workflows", "start", "start-another", "yaml", "compare", "pause", "resume", "stop", "save", "discard",
        "exit-full-screen"]) {
        const tip = workflowTabButtonTip(kind);
        assert.ok(typeof tip === "string" && tip.length > 0 && tip.length <= 80, `${kind}: a short explanation`);
        assert.equal(tip[0], tip[0].toLowerCase(), `${kind}: it follows "name — "`);
    }
    assert.equal(workflowTabButtonTip("nothing"), null);
});

// The Workflow tab as rendered: a session with two Workflows of watch-flow, #1 running (its person may pause and stop it)
// and #2 failed; the tab shows #1.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PilotSwarmUiController, appReducer, createInitialState, createStore } from "../src/index.js";
import { WorkflowTab } from "../../react/src/workflow-tab.js";
// The phone query of the Workflow tab (0.8.10: phones in either orientation), as the tab reads it.
import { PHONE_MEDIA_QUERY } from "../../react/src/use-media-query.js";

const STATES = [{ id: "poll", type: "script", runtime: "node", timeoutSeconds: 60, outcomes: ["changed"], next: { changed: "done" } },
    { id: "done", type: "terminal", outcome: "succeeded" }];
const modelOf = (workflowId, runId, status, extra = {}) => ({
    workflowId, definition: { state: "published", semver: "1.0.0", currentRevision: 1, publishedRevision: 1 },
    revision: { revision: 1, definitionHash: "h1", valid: true, name: "watch-flow", diagnostics: [] },
    graph: { revision: 1, initial: "poll", states: STATES },
    runs: [{ runId, mode: "live", status, revision: 1, outcome: null }],
    run: { runId, mode: "live", status, outcome: null, nodeExecutions: [], inbox: [], outbox: [], kv: "{}", kvRevision: 1 },
    ...extra,
});
function mountTab() {
    const store = createStore(appReducer, createInitialState({ mode: "api" }));
    const at = Date.now();
    store.dispatch({ type: "sessions/loaded", sessions: [
        { sessionId: "owner", title: "Release triage agent", createdAt: at - 60_000, updatedAt: at },
        { sessionId: "wf-1", sessionKind: "workflow", title: "Workflow: watch-flow", status: "running", parentSessionId: "owner", createdAt: at - 50_000, updatedAt: at },
        { sessionId: "wf-2", sessionKind: "workflow", title: "Workflow: watch-flow", status: "failed", parentSessionId: "owner", createdAt: at - 40_000, updatedAt: at },
    ] });
    store.dispatch({ type: "ui/workflowView", sessionId: "wf-1", view: { readModel: modelOf("wf-1", "run-1", "running", {
        personCommands: { operations: ["pause", "resume", "stop", "cancel"], viewer: { allowed: true }, run: { runId: "run-1", stop: true } } }),
        readModelRunId: null } });
    store.dispatch({ type: "ui/workflowView", sessionId: "wf-2", view: { readModel: modelOf("wf-2", "run-2", "failed"), readModelRunId: null } });
    store.dispatch({ type: "sessions/selected", sessionId: "owner", workflowRowId: "wf-1" });
    return new PilotSwarmUiController({ store, transport: {} });
}
const buttonsOf = (html, from, to) => {
    const part = html.slice(html.indexOf(from), to ? html.indexOf(to, html.indexOf(from)) : undefined);
    return [...part.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attributes, inner]) => ({
        name: /aria-label="([^"]*)"/.exec(attributes)?.[1] ?? null, pressed: /aria-pressed="([^"]*)"/.exec(attributes)?.[1] ?? null,
        tip: /data-title="([^"]*)"/.exec(attributes)?.[1] ?? null, words: inner.replace(/<[^>]*>/g, "").trim() }));
};

test("the Workflow tab's header and toolbar buttons are named icons with tooltips, and the Workflow picker holds the count", () => {
    const html = renderToStaticMarkup(React.createElement(WorkflowTab, { controller: mountTab(), mobile: false }));
    const head = buttonsOf(html, "<header class=\"ps-wf-tab-head\"", "</header>");
    assert.deepEqual(head.map(button => [button.name, button.pressed, button.words]),
        [["Definition", "false", ""], ["Workflows", "true", ""]], "two icon toggles, no count beside the definition");
    assert.deepEqual(head.map(button => button.tip), ["the definition&#x27;s graph", "every Workflow started from this definition"]);
    const bar = buttonsOf(html, "<div class=\"ps-wf-bar is-run\"", "<div class=\"ps-wf-main\"");
    assert.deepEqual(bar.map(button => [button.name, button.words, button.tip]), [
        ["Pause", "", "no new node starts; started nodes finish"],
        ["Stop…", "", "let started nodes finish, or cancel now"],
    ]);
    // The definition picker: the definition and its version (owner, 2026-11-07T00:03Z: each version its own option), no count.
    assert.match(html, /<option value="watch-flow" selected="">watch-flow · 1\.0\.0<\/option>/);
    // The Workflow picker: one group that says how many, newest first; closed, "#1 of 2". OF-S2-8: "Workflow" in words beside it.
    assert.match(html, /<label for="(wf-number-[^"]+)" class="ps-wf-picker-label">Workflow<\/label><span class="ps-wf-picker is-faced is-number"><span class="ps-workflow-input ps-wf-picker-face" aria-hidden="true"><span class="ps-wf-picker-face-text">#1<\/span><\/span><select id="\1"/);
    // Owner, 2026-11-07T00:03Z: each Workflow's version follows its number.
    assert.match(html, /<optgroup label="2 Workflows"><option value="wf-2"[^>]*>#2 · 1\.0\.0 · Failed<\/option><option value="wf-1"[^>]*>#1 · 1\.0\.0 · Running<\/option><\/optgroup><option value="__all__">All Workflows<\/option>/);
    // Desktop keeps its meta line.
    // UX C2 (ruling 2): each meta part is its own box.
    assert.match(html, /<span class="ps-wf-bar-text ps-wf-bar-meta"[^>]*><span data-part="rev">rev 1<\/span><\/span>/);
});

// Owner, 2026-11-06T19:40Z (F7): in full screen the portal hands the tab's header a framed Exit full screen (a Workflow tool
// button, its icon, name and tooltip), where Full screen was.
test("F7: the full-screen header button is a named, framed icon with its tooltip", async () => {
    const { WorkflowToolButton, WORKFLOW_TOOL_GLYPHS } = await import("../../react/src/workflow-tool-button.js");
    assert.equal(typeof WORKFLOW_TOOL_GLYPHS["exit-full-screen"], "function");
    const exit = React.createElement(WorkflowToolButton, { label: "Exit full screen", glyph: "exit-full-screen", title: workflowTabButtonTip("exit-full-screen"),
        onClick: () => {} });
    const html = renderToStaticMarkup(React.createElement(WorkflowTab, { controller: mountTab(), mobile: false, modeButtons: exit }));
    const head = buttonsOf(html, "<header class=\"ps-wf-tab-head\"", "</header>");
    assert.deepEqual(head.map(button => [button.name, button.words, button.tip]).at(-1), ["Exit full screen", "", "bring back the session and the sessions"]);
    assert.match(html, /<span class="ps-wf-tab-modes"><span class="ps-workflow-tool-wrap"><button type="button" class="ps-mini-button ps-workflow-tool-button" aria-label="Exit full screen"/);
});

test("on a phone the Workflow tab has no meta line: the state carries the time taken, its tooltip the start and revision", () => {
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    const before = globalThis.window;
    // The portal's phone query (600 px or less) matches.
    globalThis.window = { matchMedia: query => ({ matches: query === PHONE_MEDIA_QUERY, addEventListener() {}, removeEventListener() {} }) };
    try {
        const phone = renderToStaticMarkup(React.createElement(WorkflowTab, { controller: mountTab(), mobile: true }));
        assert.match(phone, /^<section class="ps-wf-tab is-mobile is-phone"/);
        assert.ok(!phone.includes("ps-wf-bar-text"), "no meta line");
        // No events read here: no time taken yet, and the revision is in the state's tooltip.
        assert.match(phone, /<span class="ps-wf-state is-running" data-state="running" title="rev 1">Running<\/span>/);
        // A wide window in the mobile layout (601 to 920 px) is not a phone: it keeps the meta line.
        globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
        const tablet = renderToStaticMarkup(React.createElement(WorkflowTab, { controller: mountTab(), mobile: true }));
        assert.match(tablet, /^<section class="ps-wf-tab is-mobile"/);
        assert.match(tablet, /<span class="ps-wf-bar-text ps-wf-bar-meta"[^>]*><span data-part="rev">rev 1<\/span><\/span>/);
    } finally {
        if (hadWindow) globalThis.window = before; else delete globalThis.window;
    }
});

test("r3 (390 px): on a phone a failed Workflow's failure line is a button that shows all of it; a desktop keeps the plain line", () => {
    const failedTab = () => {
        const controller = mountTab();
        controller.dispatch({ type: "ui/workflowView", sessionId: "wf-2", view: { readModel: modelOf("wf-2", "run-2", "failed", {
            run: { runId: "run-2", mode: "live", status: "failed", outcome: null, nodeExecutions: [], inbox: [], outbox: [], kv: "{}", kvRevision: 1,
                error: JSON.stringify({ code: "SCRIPT_FAILED", message: "the feed did not answer" }) } }), readModelRunId: null } });
        controller.dispatch({ type: "sessions/selected", sessionId: "owner", workflowRowId: "wf-2" });
        return controller;
    };
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    const before = globalThis.window;
    globalThis.window = { matchMedia: query => ({ matches: query === PHONE_MEDIA_QUERY, addEventListener() {}, removeEventListener() {} }) };
    try {
        const phone = renderToStaticMarkup(React.createElement(WorkflowTab, { controller: failedTab(), mobile: true }));
        assert.match(phone, /<p class="ps-wf-line is-error" role="status"><button type="button" class="ps-wf-failure-toggle" aria-expanded="false" title="Failed: the feed did not answer"><span class="ps-wf-failure-toggle-text">Failed: the feed did not answer<\/span><\/button><\/p>/);
    } finally {
        if (hadWindow) globalThis.window = before; else delete globalThis.window;
    }
    const desktop = renderToStaticMarkup(React.createElement(WorkflowTab, { controller: failedTab(), mobile: false }));
    assert.match(desktop, /<p class="ps-wf-line is-error" role="status">Failed: the feed did not answer<\/p>/);
});
