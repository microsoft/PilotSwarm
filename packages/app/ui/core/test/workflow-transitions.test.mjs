/**
 * Owner 2026-11-09T03:37Z (the timeline as a viewing mode): "as a workflow is executing, the last four transitions need to be
 * visually lit up. if the transitions are already lit up then they need to be double lit". One model for both renderers:
 * workflowTransitions (how each visit was entered: the root's chain, each branch's own, a branch's first visit from its
 * parallel visit, a catch-all's arrival and the run's first visit as the step only, a boxed parallel's routes from its
 * join bar) and workflowLitTransitions (the last four up to the visit shown, counted across branches, with each part's
 * count and age); and how both renderers draw them (data-lit, data-lit-age, data-current).
 *
 * Run: node --test ui/core/test/workflow-transitions.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    workflowDefinition, workflowReplayFrames,
} from "../src/workflow-view.js";
import { workflowGraphEdgeKey, workflowGraphEdgeKeys, workflowGroupId, workflowJoinId } from "../src/workflow-graph-layout.js";
import { WORKFLOW_LIT_TRANSITIONS, workflowLitLevel, workflowLitTransitions, workflowTransitions } from "../src/workflow-transitions.js";
import { WorkflowGraph } from "../../react/src/workflow-graph.js";

const at = seconds => new Date(Date.UTC(2026, 10, 9, 3, 0, seconds)).toISOString();
const visit = (id, stateId, seconds, extra = {}) => ({ id, stateId, enteredAt: at(seconds), ordinal: extra.ordinal ?? 1, ...extra });
const key = workflowGraphEdgeKey;

// A watch loop: check, then wait and check again until it changed, then done.
const LOOP = workflowDefinition({ revision: 1, initial: "check", states: [
    { id: "check", type: "script", outcomes: ["unchanged", "changed"], next: { unchanged: "wait", changed: "done" } },
    { id: "wait", type: "wait", seconds: 30, outcomes: ["elapsed"], next: { elapsed: "check" } },
    { id: "done", type: "terminal", outcome: "succeeded" },
] });
const loopVisits = names => names.map((stateId, index) => visit(`nx-${index}`, stateId, index * 10, { ordinal: index + 1 }));

test("the root's chain: each visit came from the visit before it; the run's first visit is its step only", () => {
    const transitions = workflowTransitions(loopVisits(["check", "wait", "check", "done"]), LOOP);
    assert.deepEqual(transitions, [
        { nodeExecutionId: "nx-0", fromStateId: null, toStateId: "check", edgeKey: null },
        { nodeExecutionId: "nx-1", fromStateId: "check", toStateId: "wait", edgeKey: key("check", "wait") },
        { nodeExecutionId: "nx-2", fromStateId: "wait", toStateId: "check", edgeKey: key("wait", "check") },
        { nodeExecutionId: "nx-3", fromStateId: "check", toStateId: "done", edgeKey: key("check", "done") },
    ]);
    // In the timeline's order (entry time), whatever order they were listed in.
    assert.deepEqual(workflowTransitions(loopVisits(["check", "wait", "check", "done"]).reverse(), LOOP).map(item => item.nodeExecutionId),
        ["nx-0", "nx-1", "nx-2", "nx-3"]);
});

test("the last four transitions are lit, newest age 0; a part taken twice among them is double lit", () => {
    const transitions = workflowTransitions(loopVisits(["check", "wait", "check", "wait", "check", "wait", "check"]), LOOP);
    assert.equal(WORKFLOW_LIT_TRANSITIONS, 4);
    const lit = workflowLitTransitions(transitions);
    // Visits 4 to 7 (wait, check, wait, check): check→wait and wait→check twice each.
    assert.deepEqual([...lit.edges].sort(), [[key("check", "wait"), { count: 2, age: 1 }], [key("wait", "check"), { count: 2, age: 0 }]].sort());
    assert.deepEqual(Object.fromEntries(lit.nodes), { check: { count: 2, age: 0 }, wait: { count: 2, age: 1 } });
    assert.equal(lit.current, "check");
    assert.deepEqual([workflowLitLevel(lit.edges.get(key("check", "wait"))), workflowLitLevel({ count: 1, age: 0 }), workflowLitLevel({ count: 5, age: 2 }),
        workflowLitLevel(null)], ["2", "1", "2", null]);
    // Up to the visit shown (history): the four ending there; the newest visit is not counted.
    const shown = workflowLitTransitions(transitions, 2);
    assert.deepEqual(Object.fromEntries(shown.edges), { [key("check", "wait")]: { count: 1, age: 1 }, [key("wait", "check")]: { count: 1, age: 0 } });
    assert.deepEqual(Object.fromEntries(shown.nodes), { check: { count: 2, age: 0 }, wait: { count: 1, age: 1 } });
    assert.equal(shown.current, "check");
    // The window's edge: at the first visit, its step only; past the newest, the newest; none, nothing.
    assert.deepEqual([workflowLitTransitions(transitions, 0).edges.size, Object.fromEntries(workflowLitTransitions(transitions, 0).nodes)],
        [0, { check: { count: 1, age: 0 } }]);
    assert.equal(workflowLitTransitions(transitions, 99).current, "check");
    assert.deepEqual(workflowLitTransitions([], null), { edges: new Map(), nodes: new Map(), current: null });
    assert.deepEqual(workflowLitTransitions(null), { edges: new Map(), nodes: new Map(), current: null });
});

test("a catch-all's arrival lights its step only; a predecessor named by the read model is taken over the chain", () => {
    const transitions = workflowTransitions([
        visit("nx-0", "check", 0), visit("nx-1", "wait", 10), visit("nx-2", "done", 20, { catchAll: true }),
    ], LOOP);
    assert.deepEqual(transitions[2], { nodeExecutionId: "nx-2", fromStateId: null, toStateId: "done", edgeKey: null });
    const lit = workflowLitTransitions(transitions);
    assert.ok(lit.nodes.has("done") && !lit.edges.has(key("wait", "done")) && !lit.edges.has(key("check", "done")));
    // A visit whose predecessor the read model names comes from it, not from the visit before it.
    const named = workflowTransitions([visit("nx-0", "check", 0), visit("nx-1", "wait", 10), visit("nx-2", "done", 20, { predecessorId: "nx-0" })], LOOP);
    assert.deepEqual(named[2], { nodeExecutionId: "nx-2", fromStateId: "check", toStateId: "done", edgeKey: key("check", "done") });
    // A predecessor not loaded: the chain decides.
    const missing = workflowTransitions([visit("nx-1", "wait", 10), visit("nx-2", "check", 20, { predecessorId: "nx-gone" })], LOOP);
    assert.equal(missing[1].fromStateId, "wait");
});

// A For each in a box: fan's items run fetch then save; its routes leave from its join bar.
const FAN = workflowDefinition({ revision: 1, initial: "fan", states: [
    { id: "fan", type: "parallel", concurrency: 2, join: "all_required", body: { initial: "fetch", states: ["fetch", "save"] },
        outcomes: ["joined", "blocked"], next: { joined: "report", blocked: "report" } },
    { id: "fetch", type: "script", outcomes: ["ok"], next: { ok: "save" }, parallel: "fan" },
    { id: "save", type: "terminal", outcome: "succeeded", parallel: "fan" },
    { id: "report", type: "terminal", outcome: "succeeded" },
] });
const item = index => ({ scopeId: `nx-fan#${index}`, branch: { parallelNodeExecutionId: "nx-fan", index } });

test("branches: each its own chain; a branch's first visit came from its parallel visit; the routes after a box leave its join bar", () => {
    const keys = workflowGraphEdgeKeys(FAN);
    assert.ok(keys.has(key("fan", workflowGroupId("fan"))) && keys.has(key(workflowJoinId("fan"), "report")) && keys.has(key("fetch", "save")));
    // No line into a join bar is ever one a visit takes.
    assert.ok(![...keys].some(edge => JSON.parse(edge)[1].startsWith("join:")));
    const transitions = workflowTransitions([
        visit("nx-fan", "fan", 0),
        visit("nx-a0", "fetch", 1, item(0)), visit("nx-a1", "fetch", 2, item(1)),
        visit("nx-b0", "save", 3, { ...item(0), ordinal: 2 }), visit("nx-b1", "save", 4, { ...item(1), ordinal: 2 }),
        visit("nx-report", "report", 5),
    ], FAN);
    assert.deepEqual(transitions.map(item => [item.nodeExecutionId, item.fromStateId, item.edgeKey]), [
        ["nx-fan", null, null],
        ["nx-a0", "fan", key("fan", workflowGroupId("fan"))],
        ["nx-a1", "fan", key("fan", workflowGroupId("fan"))],
        ["nx-b0", "fetch", key("fetch", "save")],
        ["nx-b1", "fetch", key("fetch", "save")],
        ["nx-report", "fan", key(workflowJoinId("fan"), "report")],
    ]);
    // Counted across every branch in the timeline's order: the last four are both saves, the second fetch and the report.
    const lit = workflowLitTransitions(transitions);
    assert.deepEqual(Object.fromEntries(lit.edges), {
        [key(workflowJoinId("fan"), "report")]: { count: 1, age: 0 }, [key("fetch", "save")]: { count: 2, age: 1 },
        [key("fan", workflowGroupId("fan"))]: { count: 1, age: 3 },
    });
});

test("named branches: a lane's first visit came by its lane's line from the parallel step", () => {
    const NAMED = workflowDefinition({ revision: 1, initial: "views", states: [
        { id: "views", type: "parallel", concurrency: 2, join: "all_required",
            branches: [{ name: "quick", initial: "quick_work", states: ["quick_work"] }, { name: "careful", initial: "careful_work", states: ["careful_work"] }],
            body: { initial: "quick_work", states: ["quick_work", "careful_work"] }, outcomes: ["joined"], next: { joined: "done" } },
        { id: "quick_work", type: "terminal", outcome: "succeeded", parallel: "views", branchName: "quick" },
        { id: "careful_work", type: "terminal", outcome: "succeeded", parallel: "views", branchName: "careful" },
        { id: "done", type: "terminal", outcome: "succeeded" },
    ] });
    const transitions = workflowTransitions([visit("nx-views", "views", 0),
        visit("nx-q", "quick_work", 1, { scopeId: "nx-views#0", branch: { parallelNodeExecutionId: "nx-views", index: 0, name: "quick" } }),
        visit("nx-c", "careful_work", 2, { scopeId: "nx-views#1", branch: { parallelNodeExecutionId: "nx-views", index: 1, name: "careful" } })], NAMED);
    assert.deepEqual(transitions.slice(1).map(item => item.edgeKey), [key("views", "quick_work"), key("views", "careful_work")]);
});

test("both renderers draw the lit parts: data-lit, data-lit-age and the current step (the plain picture here)", () => {
    const transitions = workflowTransitions(loopVisits(["check", "wait", "check", "wait", "check"]), LOOP);
    const lit = workflowLitTransitions(transitions);
    const nodes = LOOP.states.map(state => ({ id: state.id, type: state.type, kind: state.type === "terminal" ? "terminal" : state.type,
        state: "done", phase: "done", label: state.id, stateLabel: "Done" }));
    const html = renderToStaticMarkup(React.createElement(WorkflowGraph, { definition: LOOP, nodes, selected: nodes[1], select() {}, lit }));
    const card = id => new RegExp(`<div[^>]*data-node-id="${id}"[^>]*>`).exec(html)?.[0] ?? "";
    assert.match(card("check"), /data-lit="2"/);
    assert.match(card("check"), /data-lit-age="0"/);
    assert.match(card("check"), /data-current="true"/);
    assert.match(card("wait"), /data-lit="2"[^>]*data-lit-age="1"|data-lit-age="1"[^>]*data-lit="2"/);
    assert.ok(!/data-current/.test(card("wait")) && !/data-lit/.test(card("done")), card("done"));
    // The selection keeps its own mark.
    assert.match(card("wait"), /is-selected/);
    const edge = (from, to) => new RegExp(`<g class="ps-workflow-edge"[^>]*data-from="${from}" data-to="${to}"[^>]*>`).exec(html)?.[0] ?? "";
    assert.match(edge("check", "wait"), /data-lit="2"/);
    assert.match(edge("wait", "check"), /data-lit-age="0"/);
    assert.ok(!/data-lit/.test(edge("check", "done")));
    // A lit edge has its own arrowhead in the lit colour; the others share the graph's.
    assert.equal((html.match(/class="ps-workflow-edge-lit-arrow"/g) || []).length, 2);
    // Owner 2026-11-09T06:40Z: an active run's lit edges carry the moving light (pathLength 1); an ended run's do not.
    assert.equal((html.match(/class="ps-workflow-edge-flow"/g) || []).length, 0, "no flow without lit.flow");
    const flowing = renderToStaticMarkup(React.createElement(WorkflowGraph, { definition: LOOP, nodes, selected: nodes[1], select() {},
        lit: { ...lit, flow: true } }));
    const lights = flowing.match(/<path class="ps-workflow-edge-flow"[^>]*>/g) || [];
    assert.equal(lights.length, 2);
    for (const light of lights) assert.match(light, /pathLength="1"/);
    assert.match(flowing, /data-from="check" data-to="done"(?:(?!<\/g>).)*<\/g>/s);
    assert.ok(!/data-from="check" data-to="done"[^>]*>(?:(?!<\/g>).)*ps-workflow-edge-flow/s.test(flowing), "an unlit edge has no light");
});

// ─── The timeline bar (workflow-tab.js ReplayBar, timelineVisitAt) ───

import {
    ReplayBar, REWIND_SHORT_WORDS, TIMELINE_PLAY_LIVE_TITLE, WORKFLOW_TIMELINE_VISITS_KEPT, timelineIndexAt, timelineScale, timelineVisitAt,
    workflowReplayStatus, workflowRewindShort, workflowTimelineVisits,
} from "../../react/src/workflow-tab.js";

const FRAMES = workflowReplayFrames(loopVisits(["check", "wait", "check", "done"]));

test("the slider's positions are the visits; the right end is Live, so a position there or past it shows Live", () => {
    assert.deepEqual([0, 1, 2, 3, 4, -1, null, 1.5].map(index => timelineVisitAt(FRAMES, index)), ["nx-0", "nx-1", "nx-2", null, null, null, null, null]);
    assert.equal(timelineVisitAt([], 0), null);
    assert.equal(timelineVisitAt(FRAMES.slice(0, 1), 0), null);
});

// Owner 2026-11-30T04:30Z (VS Code's debug toolbar): Full rewind, Step back, Play or Pause, Step forward, Full forward, then the
// slider; no words, Latest, Older or Re-run on the bar (the graph's status says Live, Latest or Replay).
test("the bar: five icons in order, then the slider; off, never gone, where they cannot act; the status words", () => {
    const render = props => renderToStaticMarkup(React.createElement(ReplayBar, { frames: FRAMES, index: null, playing: false, onGo() {}, onPlay() {}, onPause() {},
        onFirst() {}, ...props }));
    const button = (html, label) => new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(html)?.[0] ?? "";
    const off = (html, label) => /aria-disabled="true"/.test(button(html, label));
    const live = render({});
    assert.match(live, /aria-label="Timeline"/);
    assert.match(live, /data-mode="live"/);
    assert.deepEqual([...live.matchAll(/<button[^>]*aria-label="([^"]+)"/g)].map(match => match[1]),
        ["Full rewind", "Step back", "Play", "Step forward", "Full forward"]);
    assert.ok(live.indexOf('aria-label="Full forward"') < live.indexOf('type="range"'), "the slider after the icons");
    for (const gone of ["ps-wf-replay-label", "replay-older", "rerun-from-timeline", ">Live<", ">Latest<"]) assert.ok(!live.includes(gone), gone);
    // UXP-TL-04: the slider's scale is time: Live sits at its right end, the newest visit's start.
    const range = /<input[^>]*type="range"[^>]*>/.exec(live)[0];
    const attr = name => Number(new RegExp(` ${name}="([^"]+)"`).exec(range)[1]);
    assert.equal(attr("min"), FRAMES[0].atMs);
    assert.equal(attr("max"), FRAMES[3].atMs);
    assert.equal(attr("value"), FRAMES[3].atMs);
    assert.match(range, /aria-valuetext="Live · [^"]*done visit 4"/);
    assert.ok(off(live, "Play") && live.includes(`data-title="${TIMELINE_PLAY_LIVE_TITLE}"`), "Play's reason in Live");
    for (const label of ["Step forward", "Full forward"]) assert.ok(off(live, label), label);
    for (const label of ["Step back", "Full rewind"]) assert.ok(!off(live, label), label);
    // History, at the first visit: Full rewind and Step back off; Play, Step forward and Full forward on.
    const history = render({ index: 0 });
    assert.match(history, /data-mode="history"/);
    for (const label of ["Full rewind", "Step back"]) assert.ok(off(history, label), label);
    for (const label of ["Play", "Step forward", "Full forward"]) assert.ok(!off(history, label), label);
    // UXP-TL-04: with older visits to load, Full rewind and Step back from the oldest loaded are on (they load them first).
    for (const label of ["Full rewind", "Step back"]) assert.ok(!off(render({ index: 0, canOlder: true }), label), label);
    // At the visit before the newest, Step forward goes back to Live.
    assert.ok(render({ index: 2 }).includes('data-title="Back to Live"'));
    // Playing: Pause in Play's place.
    assert.match(render({ index: 1, playing: true }), /aria-label="Step back".*aria-label="Pause".*aria-label="Step forward"/s);
    // No visit yet: every control off.
    const empty = render({ frames: [] });
    assert.match(empty, /data-mode="empty"/);
    assert.match(empty, /<input[^>]*disabled=""/);
    for (const label of ["Full rewind", "Step back", "Play", "Step forward", "Full forward"]) assert.ok(off(empty, label), label);
    // The graph's status.
    assert.deepEqual([workflowReplayStatus(FRAMES, null, false).mode, workflowReplayStatus(FRAMES, null, false).text], ["live", "Live"]);
    const latest = workflowReplayStatus(FRAMES, null, true);
    assert.deepEqual([latest.mode, latest.text], ["latest", "Latest"]);
    assert.match(latest.more, /^ · .*done visit 4$/);
    const replay = workflowReplayStatus(FRAMES, 0, true);
    assert.equal(replay.mode, "replay");
    assert.match(replay.text, /^Replay · .* · check visit 1$/);
    assert.equal(replay.more, " · 3 newer");
    assert.equal(replay.title, `${replay.text} · 3 newer`);
    assert.equal(workflowReplayStatus([], null, false).mode, "empty");
    // Review header-two-rows R3-1, round 3 A: a seek of older visits that stopped short says so where the view stayed (Live,
    // Latest or the visit shown), and why; Full rewind then offers to try again.
    const short = workflowReplayStatus(FRAMES, 0, false, workflowRewindShort("cap"));
    assert.equal(short.mode, "replay");
    assert.match(short.text, new RegExp(`^Replay · .*check visit 1 — ${REWIND_SHORT_WORDS}$`));
    assert.match(short.title, /· it read 25 pages of older steps; press Full rewind to read more · 3 newer$/);
    assert.match(workflowReplayStatus(FRAMES, 1, false, "x").text, new RegExp(` — ${REWIND_SHORT_WORDS}$`));
    const shortLive = workflowReplayStatus(FRAMES, null, false, "x");
    assert.equal(shortLive.mode, "live");
    assert.equal(shortLive.text, `Live — ${REWIND_SHORT_WORDS}`);
    assert.equal(workflowReplayStatus(FRAMES, null, true, "x").text, `Latest — ${REWIND_SHORT_WORDS}`);
    assert.match(workflowRewindShort("failed", "HTTP 500"), /^older steps could not be read: HTTP 500; press Full rewind to try again$/);
    assert.match(workflowRewindShort("evicted"), /keeps the newest 20,000 steps/);
    const again = render({ index: 0, canOlder: true, short: "x" });
    assert.ok(again.includes('data-title="Try again to show the first step"'));
    const busy = button(render({ index: 2, canOlder: true, rewinding: true }), "Full rewind");
    assert.match(busy, /aria-busy="true"/);
    assert.match(busy, /data-pending="true"/);
});

// Review header-two-rows R3-1: the timeline says when it let a visit go (it keeps WORKFLOW_TIMELINE_VISITS_KEPT), so a Full
// rewind knows its oldest visit may not be the run's first.
test("R3-1: the timeline marks itself evicted once it lets a visit go", () => {
    const at = i => new Date(Date.parse("2026-11-09T05:00:00Z") + i * 1_000).toISOString();
    const many = Array.from({ length: WORKFLOW_TIMELINE_VISITS_KEPT + 1 }, (_, i) => ({ id: `nx-${i}`, enteredAt: at(i) }));
    const small = workflowTimelineVisits(null, "run-1", many.slice(0, 3));
    assert.equal(small.evicted, false);
    const full = workflowTimelineVisits(null, "run-1", many);
    assert.equal(full.evicted, true);
    assert.equal(full.list.length, WORKFLOW_TIMELINE_VISITS_KEPT);
    assert.ok(!full.list.some(item => item.id === "nx-0"));
    assert.equal(workflowTimelineVisits(full, "run-1", [{ id: "nx-new", enteredAt: at(WORKFLOW_TIMELINE_VISITS_KEPT + 5) }]).evicted, true);
});

// UXP-TL-04 (owner, TEST at 09d98247): the thumb jittered on a long running run, as the loaded visits changed at both ends.
test("UXP-TL-04: the slider's scale is time from the run's start to the newest visit; a value shows the last visit begun by then", () => {
    const start = FRAMES[0].atMs - 5_000;
    assert.deepEqual(timelineScale(FRAMES, start), { min: start, max: FRAMES[3].atMs });
    // A start later than the first visit seen, or none: the first visit.
    assert.deepEqual(timelineScale(FRAMES, FRAMES[1].atMs), { min: FRAMES[0].atMs, max: FRAMES[3].atMs });
    assert.deepEqual(timelineScale(FRAMES, null), { min: FRAMES[0].atMs, max: FRAMES[3].atMs });
    assert.deepEqual(timelineScale(FRAMES.slice(0, 1), null), { min: FRAMES[0].atMs, max: FRAMES[0].atMs + 1 });
    assert.deepEqual(timelineScale([], null), { min: 0, max: 1 });
    // A visit keeps its value whatever is loaded before or after it.
    const value = FRAMES[2].atMs;
    assert.equal(timelineIndexAt(FRAMES, value), 2);
    assert.equal(timelineIndexAt(FRAMES.slice(1), value), 1);
    assert.equal(timelineIndexAt(FRAMES, value + 9_000), 2, "between two visits: the one begun");
    assert.equal(timelineIndexAt(FRAMES, FRAMES[0].atMs - 1), 0, "before every visit: the first");
    assert.equal(timelineIndexAt(FRAMES, FRAMES[3].atMs), 3, "the right end: the newest (Live)");
});

test("UXP-TL-04: the timeline keeps every visit of the run it has seen; a new run starts afresh; an unchanged read keeps the list", () => {
    const visits = loopVisits(["check", "wait", "check", "done"]);
    let seen = workflowTimelineVisits(null, "run-1", visits.slice(2));
    assert.deepEqual(seen.list.map(item => item.id), ["nx-2", "nx-3"]);
    // Older visits loaded later join; visits that leave the loaded window stay.
    seen = workflowTimelineVisits(seen, "run-1", visits.slice(0, 2));
    assert.deepEqual(seen.list.map(item => item.id).sort(), ["nx-0", "nx-1", "nx-2", "nx-3"]);
    const same = workflowTimelineVisits(seen, "run-1", visits.slice(0, 2));
    assert.equal(same, seen, "nothing new: the same list");
    // A newer copy of a visit replaces it.
    const ended = { ...visits[3], status: "completed" };
    assert.equal(workflowTimelineVisits(seen, "run-1", [ended]).list.find(item => item.id === "nx-3").status, "completed");
    assert.deepEqual(workflowTimelineVisits(seen, "run-2", visits.slice(1, 2)).list.map(item => item.id), ["nx-1"]);
});
