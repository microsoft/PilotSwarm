// Review ux-tester-fixes rounds 3 and 4 (A): the timeline's seek of older visits and its one loader (workflow-timeline-seek.js),
// driven as the run view drives it, over a simulated store and server: the real retention (workflowTimelineVisits, with a
// small cap so visits are let go) and the real replay frames, with each read's page landing in the store, the read's
// answer reaching the loader and the next render as SEPARATE events, in every order, up to depth 5. The oracle (where a
// seek must land) is computed from the whole run, not from the model's helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    SEEK_START, TIMELINE_OLDER_PAGES_MAX, timelineFullForwardOn, timelineIndexAt, timelineSeekInitial, timelineSeekReduce, timelineTapSeeks,
} from "../../react/src/workflow-timeline-seek.js";
import { workflowTimelineVisits } from "../../react/src/workflow-tab.js";
import { workflowReplayFrames } from "../src/workflow-view.js";

const BASE = Date.parse("2026-11-30T00:00:00.000Z");
/**
 * A run (in the replay frames' order: time, visit number, id), the server's pages of it (newest first by time, then id:
 * the first page, then pages of 2) and the places tapped. `ties`: two visits begin at 20 ms; the server lists "c2" before
 * "c1", and a page boundary falls between them; "e2" and "e1" begin at 40. `zma` (the reviewer's round 4 case): z, m and
 * a begin at 40 ms in that order; the server lists z and m on one page and a on the next, so a cap of 4 lets z go and
 * keeps m while a is unread.
 */
function dataset(rows, first, taps) {
    const run = rows.map(([id, ms, ordinal]) => ({ id, ms: BASE + ms, ordinal }));
    const server = run.slice().sort((x, y) => y.ms - x.ms || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
    return { run, server, first, page: 2, taps: Object.fromEntries(Object.entries(taps).map(([name, ms]) => [name, BASE + ms])) };
}
const TIES = dataset([["a", 10, 1], ["c1", 20, 2], ["c2", 20, 3], ["d", 30, 4], ["e2", 40, 5], ["e1", 40, 6], ["f", 50, 7], ["g", 60, 8],
    ["h", 70, 9], ["i", 80, 10]], 4, { mid: 45, early: 15, tie: 20 });
const ZMA = dataset([["b", 10, 1], ["z", 40, 2], ["m", 40, 3], ["a", 40, 4], ["n", 60, 5], ["o", 70, 6], ["p", 80, 7]], 3, { mid: 45, early: 15, tie: 40 });
const item = visit => ({ id: visit.id, stateId: "step", ordinal: visit.ordinal, enteredAt: new Date(visit.ms).toISOString() });

/** Where a seek must land over the whole run: the visit's id. */
function oracle(seek, run) {
    if (seek.kind === "rewind") return run[0].id;
    if (seek.kind === "step") return run[Math.max(0, run.findIndex(visit => visit.id === seek.anchorId) - 1)].id;
    const at = run.filter(visit => visit.ms <= seek.target);
    return (at.at(-1) ?? run[0]).id;
}

function world(keep, D = TIES) {
    return { D, keep, cursor: D.first, rows: D.server.slice(0, D.first).map(item), seen: null, frames: [], evicted: false,
        model: timelineSeekInitial(), life: 0, alive: true, flights: [], render: false, view: "live", token: 0,
        latest: null, cancelled: false, moves: [], shorts: [], reads: 0 };
}
const more = w => w.cursor < w.D.server.length;
function dispatch(w, event) {
    const { state, effects } = timelineSeekReduce(w.model, event);
    const seek = w.model.seek;
    w.model = state;
    for (const effect of effects) {
        if (effect.type === "read") {
            // Once visits were let go, every target is settled (kept, or gone for good): never read on for one.
            if (event.type === "coverage") assert.equal(event.evicted, false, "no read once the timeline let visits go");
            w.flights.push({ generation: effect.generation, life: w.life, landed: false }); w.reads += 1;
        }
        else if (effect.type === "go") {
            const frame = w.frames[effect.index] ?? null;
            w.moves.push({ token: effect.token, latest: w.latest, cancelled: w.cancelled, seek, id: frame?.nodeExecutionId ?? null,
                index: effect.index, kept: w.frames.map(f => f.nodeExecutionId) });
            w.view = frame?.nodeExecutionId ?? "live";
        } else if (effect.type === "short") w.shorts.push({ reason: effect.reason, seek, moves: w.moves.length, evicted: w.evicted });
    }
}
function render(w) {
    w.seen = workflowTimelineVisits(w.seen, "run-1", w.rows, w.keep);
    w.frames = workflowReplayFrames(w.seen.list);
    w.evicted = w.seen.evicted === true;
    w.render = false;
    if (w.alive && w.model.seek) dispatch(w, { type: "coverage", frames: w.frames, evicted: w.evicted, more: more(w) });
}
function seekTo(w, target, kind, anchorId = null) {
    w.token += 1; w.latest = w.token; w.cancelled = false;
    dispatch(w, { type: "seek", target, token: w.token, kind, anchorId });
    w.render = true;
}
function tap(w, target) {
    if (!w.alive || !w.frames.length) return;
    // The bar's own rule (timelineTapSeeks): a place at or before the oldest visit kept, while an older page is left, is
    // sought; else it is shown at once.
    if (timelineTapSeeks(w.frames, target, { canOlder: more(w) })) return seekTo(w, target, "seek");
    dispatch(w, { type: "cancel" }); w.latest = null; w.cancelled = true;
    w.view = w.frames[timelineIndexAt(w.frames, target)].nodeExecutionId;
}
const open = w => w.flights.find(flight => !flight.landed) ?? null;
const landed = w => w.flights.find(flight => flight.landed) ?? null;
function answer(w, flight, ok) {
    w.flights.splice(w.flights.indexOf(flight), 1);
    // The run view takes an answer only for its own life (and the model only for its current read).
    if (flight.life !== w.life || !w.alive) return;
    dispatch(w, { type: "settled", generation: flight.generation, ok, reason: ok ? null : "failed", error: ok ? null : "boom" });
    w.render = true;
}

const ACTIONS = {
    tapMid: w => tap(w, w.D.taps.mid),
    tapEarly: w => tap(w, w.D.taps.early),
    tapTie: w => tap(w, w.D.taps.tie),
    step: w => { if (w.alive && w.frames.length && more(w)) seekTo(w, w.frames[0].atMs, "step", w.frames[0].nodeExecutionId); },
    rewind: w => { if (w.alive && more(w)) seekTo(w, SEEK_START, "rewind"); },
    // The read's page lands in the store (the controller dispatches it before it answers).
    land: w => {
        const flight = open(w);
        if (!flight) return;
        flight.landed = true;
        w.rows = [...w.rows, ...w.D.server.slice(w.cursor, w.cursor + w.D.page).map(item)];
        w.cursor = Math.min(w.D.server.length, w.cursor + w.D.page);
        w.render = true;
    },
    settle: w => { const flight = landed(w); if (flight) answer(w, flight, true); },
    fail: w => { const flight = open(w); if (flight) answer(w, flight, false); },
    render: w => render(w),
    forward: w => {
        if (!w.alive) return;
        if (w.model.seek) assert.equal(timelineFullForwardOn({ count: w.frames.length, live: w.view === "live", seeking: true }), true);
        dispatch(w, { type: "cancel" }); w.view = "live"; w.latest = null; w.cancelled = true;
    },
    // A run switch in the same view (round 4 A, the Minor): the model resets; a read still under way answers for the old one.
    runSwitch: w => { if (!w.alive) return; w.life += 1; dispatch(w, { type: "reset" }); w.latest = null; w.cancelled = true; w.render = true; },
    unmount: w => { if (!w.alive) return; w.life += 1; dispatch(w, { type: "reset" }); w.alive = false; w.latest = null; w.cancelled = true; },
};
const NAMES = Object.keys(ACTIONS);

function clone(w) {
    const copy = { ...w, rows: [...w.rows], flights: w.flights.map(flight => ({ ...flight })), moves: [...w.moves], shorts: [...w.shorts],
        seen: w.seen ? { ...w.seen, byId: new Map(w.seen.byId), list: [...w.seen.list] } : null };
    return copy;
}
/** Every pending render, page and answer delivered, in that order of preference, until nothing is left. */
function drain(w) {
    for (let guard = 0; guard < 500; guard += 1) {
        if (w.render) { render(w); continue; }
        const flight = landed(w);
        if (flight) { answer(w, flight, true); continue; }
        if (open(w)) { ACTIONS.land(w); continue; }
        return;
    }
    assert.fail("drain did not settle");
}

function check(w, label) {
    for (const move of w.moves) {
        // Only the current seek moves the view, never after a cancel or a run switch.
        assert.equal(move.token, move.latest, `${label}: only the latest seek moves the view`);
        assert.equal(move.cancelled, false, `${label}: nothing moves after a cancel`);
        // Where it lands: the oracle's visit when the timeline keeps it; else the oldest kept, saying the start was let go
        // (a target older than every visit kept).
        const expected = oracle(move.seek, w.D.run);
        if (move.kept.includes(expected)) assert.equal(move.id, expected, `${label}: lands on ${expected}, not ${move.id}`);
        else {
            assert.equal(move.index, 0, `${label}: an evicted target lands on the oldest kept`);
            assert.ok(w.shorts.some(short => short.reason === "evicted" && short.seek === move.seek), `${label}: says the start was let go`);
            if (move.seek.kind === "seek") {
                const keptMs = w.D.run.filter(visit => move.kept.includes(visit.id)).map(visit => visit.ms);
                assert.ok(keptMs.every(ms => ms > move.seek.target), `${label}: lands on the oldest kept only for a target older than all kept`);
            }
        }
    }
    // Round 5: a seek that ends "evicted" without moving does so only once visits were let go.
    for (const short of w.shorts) if (short.reason === "evicted") assert.equal(short.evicted, true, `${label}: evicted only when let go`);
    // Full forward is on while a seek is active; at most one read of the current life is under way.
    if (w.model.seek) assert.equal(timelineFullForwardOn({ count: w.frames.length || 1, live: true, seeking: true }), true);
    assert.ok(w.flights.filter(flight => flight.life === w.life).length <= 1, `${label}: one read at a time`);
}

function explore(keep, depth, D = TIES) {
    let sequences = 0;
    const start = world(keep, D);
    render(start);
    const walk = (w, prefix) => {
        if (prefix.length) {
            sequences += 1;
            check(w, prefix.join(","));
            // Never busy for ever: once every page, answer and render is delivered, the seek has landed or ended.
            const settled = clone(w);
            drain(settled);
            check(settled, `${prefix.join(",")} (drained)`);
            assert.equal(settled.model.seek, null, `${prefix.join(",")}: still loading after every page and render`);
            assert.ok(settled.reads <= TIMELINE_OLDER_PAGES_MAX * 20);
        }
        if (prefix.length === depth) return;
        for (const name of NAMES) {
            const next = clone(w);
            ACTIONS[name](next);
            walk(next, [...prefix, name]);
        }
    };
    walk(start, []);
    return sequences;
}

const EXPECTED = Array.from({ length: 5 }, (_, i) => NAMES.length ** (i + 1)).reduce((a, b) => a + b, 0);

test("rounds 4 and 5 A: every sequence up to depth 5 over taps, Step back, Full rewind, page landed, answered or failed, render, Full forward, run switch and unmount keeps the seek's rules (two runs with split ties, roomy and evicting timelines)", () => {
    const counts = [explore(100, 5, TIES), explore(6, 5, TIES), explore(100, 5, ZMA), explore(4, 5, ZMA)];
    for (const count of counts) assert.equal(count, EXPECTED);
    const total = counts.reduce((a, b) => a + b, 0);
    console.log(`round 5 A: ${total} sequences (${NAMES.length} events, depth ≤ 5, two runs × two retention caps)`);
});

const run = (keep, names, D = TIES) => { const w = world(keep, D); render(w); for (const name of names) ACTIONS[name](w); return w; };

test("round 5 A, reviewer repro: z, m and a begin in one millisecond; z and m are on one page and a on the next; at the cap z goes: a seek there ends 'evicted' where the view is, never on m", () => {
    const w = run(4, ["tapMid", "render", "land", "settle", "render"], ZMA);
    assert.equal(w.evicted, true);
    assert.deepEqual(w.frames.map(frame => frame.nodeExecutionId), ["m", "n", "o", "p"]);
    assert.equal(w.model.seek, null, "not busy");
    assert.deepEqual(w.moves, [], "no visit of the split millisecond is picked");
    assert.equal(w.view, "live");
    assert.deepEqual(w.shorts.map(short => short.reason), ["evicted"]);
    // Without the cap, the same seek waits for a and lands on it.
    const roomy = run(100, ["tapMid", "render"], ZMA);
    drain(roomy);
    assert.equal(roomy.view, "a");
});

test("round 5 A: Step back whose predecessor's millisecond is split across pages waits for all of it (n → a, never m); at the cap it ends 'evicted' where the view is", () => {
    // From n (60 ms, the oldest loaded): z and m (40 ms) come on the next page, a (also 40 ms, after m) on the one after.
    const roomy = run(100, ["step"], ZMA);
    drain(roomy);
    assert.equal(roomy.view, "a");
    const tight = run(4, ["step"], ZMA);
    drain(tight);
    assert.deepEqual(tight.moves, []);
    assert.deepEqual(tight.shorts.map(short => short.reason), ["evicted"]);
});

test("round 5 A, reviewer repro: a tap exactly on the oldest loaded millisecond is sought (its other visits may be on the next page)", () => {
    // Loaded down to z and m (40 ms); a, also 40 ms, is on the next page.
    const w = run(100, ["tapMid", "render", "land", "settle", "render"], ZMA);
    assert.equal(w.frames[0].atMs, BASE + 40);
    assert.equal(timelineTapSeeks(w.frames, BASE + 40, { canOlder: true }), true);
    assert.equal(timelineTapSeeks(w.frames, BASE + 41, { canOlder: true }), false);
    assert.equal(timelineTapSeeks(w.frames, BASE + 40, { canOlder: false }), false);
    ACTIONS.tapTie(w);
    drain(w);
    assert.equal(w.view, "a", "the last visit begun then, read from the next page");
});

test("round 4 A, reviewer repro 1: a page that crosses the target but whose older visits are let go settles at once at the oldest kept, short 'evicted'", () => {
    // Cap 6: the newest 4, then e2 and e1; the next page (d, c2) crosses 15 ms only as raw rows: retention lets them go.
    const w = run(6, ["tapEarly", "render", "land", "settle", "render", "land", "settle", "render"]);
    assert.equal(w.evicted, true);
    assert.equal(w.model.seek, null, "not busy");
    assert.deepEqual(w.moves.map(move => move.index), [0]);
    assert.equal(w.view, w.frames[0].nodeExecutionId);
    assert.deepEqual(w.shorts.map(short => short.reason), ["evicted"]);
    assert.ok(more(w), "older pages remain; none is read");
    // Already let go: a later seek before the oldest kept settles at the first render, with no read.
    const reads = w.reads;
    ACTIONS.tapEarly(w); ACTIONS.render(w);
    assert.equal(w.model.seek, null);
    assert.equal(w.reads, reads);
});

test("round 4 A, reviewer repro 2: Step back at a page boundary lands on the visit begun in the same millisecond, not an earlier one", () => {
    // Loaded down to c2 (20 ms); c1 began in the same millisecond and is on the next page with a (10 ms).
    const w = run(100, ["tapTie", "render", "land", "settle", "render", "land", "settle", "render"]);
    assert.equal(w.frames[0].nodeExecutionId, "c2");
    ACTIONS.step(w);
    drain(w);
    assert.equal(w.view, "c1", "the sorted predecessor, by id");
    // A time of one millisecond before c2 (the old target) would have shown a.
    assert.equal(timelineIndexAt(w.frames, w.frames.find(f => f.nodeExecutionId === "c2").atMs - 1), 0);
});

test("round 4 A, reviewer repro 3: after a run switch with a read under way, a new seek owns a new read at once; the old answer only loads", () => {
    const w = run(100, ["tapEarly", "render"]);
    assert.equal(w.flights.length, 1);
    ACTIONS.runSwitch(w);
    ACTIONS.render(w);
    ACTIONS.tapEarly(w);
    ACTIONS.render(w);
    assert.equal(w.flights.length, 2, "a second read, not stranded behind the first");
    assert.notEqual(w.flights[0].life, w.flights[1].life);
    drain(w);
    assert.equal(w.view, "a");
    assert.equal(w.model.seek, null);
});

test("round 4 A: a time on a millisecond shared by two visits waits for both (the frame-later one shows)", () => {
    const w = run(100, ["tapTie", "render"]);
    drain(w);
    assert.equal(w.view, "c2");
});

test("round 4 A: the page cap and a failed read end the seek where the view is, saying why", () => {
    let state = { ...timelineSeekInitial(), pages: TIMELINE_OLDER_PAGES_MAX, seek: { target: 1, token: 1, kind: "seek", anchorId: null } };
    const capped = timelineSeekReduce(state, { type: "coverage", frames: [{ atMs: 5, nodeExecutionId: "x" }], evicted: false, more: true });
    assert.equal(capped.state.seek, null);
    assert.deepEqual(capped.effects, [{ type: "short", reason: "cap", error: null, kind: "seek" }]);
    const w = run(100, ["tapEarly", "render", "fail"]);
    assert.equal(w.model.seek, null);
    assert.equal(w.view, "live");
    assert.deepEqual(w.shorts.map(short => short.reason), ["failed"]);
    // An answer for an older read is ignored.
    state = { ...timelineSeekInitial(), flight: 3, generation: 3, seek: { target: 1, token: 1, kind: "seek", anchorId: null } };
    assert.deepEqual(timelineSeekReduce(state, { type: "settled", generation: 2, ok: false }).effects, []);
    assert.equal(timelineFullForwardOn({ count: 3, live: true, seeking: false }), false);
    assert.equal(timelineFullForwardOn({ count: 0, live: false, seeking: true }), false);
});
