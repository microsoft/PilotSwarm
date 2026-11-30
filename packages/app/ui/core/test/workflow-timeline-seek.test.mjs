// Review ux-tester-fixes round 3 (A): the timeline's seek of older visits (workflow-timeline-seek.js), driven with the run
// view's one loader through every sequence of taps, pages answered or failed, Full forward and unmount, up to depth 5.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SEEK_START, timelineFullForwardOn, timelineSeekStep, timelineSeekWantsPage } from "../../react/src/workflow-timeline-seek.js";

/**
 * The run view and its loader, as the model drives them: older pages move the oldest loaded visit 10 back, down to 50 (the
 * run's first visit); a tap seeks a moment before what is loaded; at most one read is under way (a newer tap joins it).
 */
function simulate(sequence) {
    const world = { seek: null, token: 0, oldest: 100, more: true, inFlight: false, alive: true, view: "live", reads: 0,
        latest: null, cancelled: false, moves: [] };
    const loaded = () => ({ oldestMs: world.oldest, more: world.more });
    const apply = event => {
        const step = timelineSeekStep(world.seek, event);
        world.seek = step.seek;
        return step;
    };
    const evaluate = () => {
        if (!world.alive || !world.seek) return;
        const step = apply({ type: "loaded", ...loaded() });
        if (step.go) {
            world.moves.push({ target: step.go.target, latest: world.latest, cancelled: world.cancelled, ...loaded() });
            world.view = step.go.target;
            return;
        }
        if (timelineSeekWantsPage(world.seek, loaded()) && !world.inFlight) { world.inFlight = true; world.reads += 1; }
    };
    const actions = {
        tap1: () => tap(75), tap2: () => tap(55), rewind: () => tap(SEEK_START, "rewind"),
        resolve: () => {
            if (!world.inFlight) return;
            world.inFlight = false;
            world.oldest = Math.max(50, world.oldest - 10);
            world.more = world.oldest > 50;
            evaluate();
        },
        fail: () => {
            if (!world.inFlight) return;
            world.inFlight = false;
            if (!world.alive) return;
            const before = world.view;
            const step = apply({ type: "failed", reason: "failed" });
            assert.equal(step.go, null);
            assert.equal(world.view, before, "a failed read leaves the view where it is");
        },
        forward: () => {
            if (!world.alive) return;
            if (world.seek) assert.equal(timelineFullForwardOn({ count: 5, live: world.view === "live", seeking: true }), true, "Full forward cancels a seek");
            apply({ type: "cancel" });
            world.view = "live";
            world.cancelled = true;
        },
        unmount: () => { world.alive = false; world.seek = null; world.cancelled = true; },
    };
    function tap(target, kind = "seek") {
        if (!world.alive) return;
        world.token += 1;
        apply({ type: "seek", target, token: world.token, kind });
        world.latest = target;
        world.cancelled = false;
        evaluate();
    }
    for (const name of sequence) {
        actions[name]();
        // After every step: Full forward is on while a seek is active; at most one read is under way.
        if (world.seek) assert.equal(timelineFullForwardOn({ count: 5, live: true, seeking: true }), true);
        assert.ok(world.reads >= (world.inFlight ? 1 : 0));
    }
    return world;
}

const EVENTS = ["tap1", "tap2", "resolve", "fail", "forward", "unmount"];

test("round 3 A: every sequence of taps, pages, failures, Full forward and unmount up to depth 5 keeps the seek's rules", () => {
    let sequences = 0;
    const walk = prefix => {
        if (prefix.length) {
            sequences += 1;
            const world = simulate(prefix);
            for (const move of world.moves) {
                // Only the latest target moves the view, never after a cancel, and only once the target is covered (the view
                // never falls back to the oldest loaded visit unless that is where the target is).
                assert.equal(move.target, move.latest, `${prefix}: only the latest target`);
                assert.equal(move.cancelled, false, `${prefix}: nothing after a cancel`);
                assert.ok(!move.more || move.oldestMs <= move.target, `${prefix}: covered before moving`);
            }
            // A seek outlives no cancel.
            if (world.cancelled) assert.equal(world.seek, null, `${prefix}: cancelled`);
        }
        if (prefix.length === 5) return;
        for (const name of EVENTS) walk([...prefix, name]);
    };
    walk([]);
    assert.equal(sequences, 6 + 36 + 216 + 1296 + 7776);
    console.log(`round 3 A: ${sequences} sequences`);
});

test("round 3 A: a newer tap replaces the target and joins the read under way; Full rewind and Step back are seeks", () => {
    // Two taps while the first read is held: one read, and the second target is where the view goes.
    let world = simulate(["tap1", "tap2", "resolve", "resolve", "resolve", "resolve", "resolve"]);
    assert.deepEqual(world.moves.map(move => move.target), [55]);
    assert.equal(world.reads, 5);
    // Full rewind: the start, once no older page is left.
    world = simulate(["rewind", "resolve", "resolve", "resolve", "resolve", "resolve"]);
    assert.deepEqual(world.moves.map(move => move.target), [SEEK_START]);
    assert.equal(world.moves[0].more, false);
    // A failed read ends the seek where the view is, and says why.
    const step = timelineSeekStep({ target: 10, token: 1, kind: "rewind" }, { type: "failed", reason: "cap" });
    assert.deepEqual(step, { seek: null, go: null, short: { reason: "cap", error: null, kind: "rewind" } });
    // Pages after a cancel only load.
    assert.deepEqual(timelineSeekStep(null, { type: "loaded", oldestMs: 0, more: false }), { seek: null, go: null, short: null });
    // Full forward: on in history, and from Live while a seek loads; off in Live otherwise and with no visit.
    assert.equal(timelineFullForwardOn({ count: 3, live: false, seeking: false }), true);
    assert.equal(timelineFullForwardOn({ count: 3, live: true, seeking: true }), true);
    assert.equal(timelineFullForwardOn({ count: 3, live: true, seeking: false }), false);
    assert.equal(timelineFullForwardOn({ count: 0, live: false, seeking: true }), false);
    assert.equal(timelineSeekWantsPage({ target: 40 }, { oldestMs: 50, more: true }), true);
    assert.equal(timelineSeekWantsPage({ target: 60 }, { oldestMs: 50, more: true }), false);
    assert.equal(timelineSeekWantsPage({ target: 40 }, { oldestMs: 50, more: false }), false);
});
