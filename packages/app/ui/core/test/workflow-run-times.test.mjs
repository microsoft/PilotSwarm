/**
 * A run's times in the reader's own zone (owner decision local-time-20261104; UX C2, ruling 21): a single time is "21:37 PST",
 * its tooltip the full local time "2026-11-28 21:37:25 PST", across a date boundary (05:37 UTC on 29 Nov is 21:37 PST
 * on 28 Nov). Stored data stays ISO UTC.
 *
 * Run: node --test ui/core/test/workflow-run-times.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.TZ = "America/Los_Angeles";
const { workflowClock, workflowShortTime, workflowTimeTitle, workflowZoneName, workflowZoneTime } = await import("../src/workflow-words.js");
const { workflowNodeNow, workflowNodeNowTitle, workflowNodeSummary } = await import("../src/workflow-node-summary.js");

const late = "2026-11-29T05:37:25.000Z";

test("a Los Angeles reader across a date boundary reads the local clock with its zone, and the local date in the tooltip", () => {
    assert.equal(new Date(late).getDate(), 28, "the test runs where it is still 28 Nov");
    assert.equal(workflowClock(late), "21:37 PST");
    assert.equal(workflowTimeTitle(late), "2026-11-28 21:37:25 PST");
    assert.equal(workflowZoneTime(late, Date.parse(late)), "21:37:25 PST");
    // A stacked list's row is bare; the list says its zone once.
    assert.equal(workflowShortTime(late, Date.parse(late)), "21:37:25");
    assert.equal(workflowZoneName(late), "PST");
});

test("a node's status line says HH:MM and the zone, and its tooltip the full local times", () => {
    const now = Date.parse(late) + 60_000;
    const node = { name: "fact", kind: "agent", type: "agent", runs: 1 };
    const pending = { status: "pending", enteredAt: late, deadline: "2026-11-29T06:00:00.000Z" };
    assert.equal(workflowNodeNow(node, pending, now), "Running · since 21:37 PST · due 22:00 PST");
    assert.equal(workflowNodeNowTitle(node, pending), "since 2026-11-28 21:37:25 PST · due 2026-11-28 22:00:00 PST");
    const done = { status: "completed", enteredAt: late, endedAt: "2026-11-29T05:38:01.000Z", outcome: "produced" };
    assert.equal(workflowNodeNowTitle(node, done), "2026-11-28 21:38:01 PST");
    assert.equal(workflowNodeSummary({ ...node, current: done }, { now }).nowTitle, "2026-11-28 21:38:01 PST");
    assert.equal(workflowNodeNowTitle(node, null), null);
});
