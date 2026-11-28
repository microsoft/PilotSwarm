/**
 * Review fixes, ruling 8: one UTC short format ("05:37 UTC") with a full UTC tooltip, whatever the viewer's zone, and
 * across a date boundary (21:37 PST on 28 Nov is 05:37 UTC on 29 Nov).
 *
 * Run: TZ=America/Los_Angeles node --test ui/core/test/workflow-utc-times.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.TZ = "America/Los_Angeles";
const { workflowUtcClock, workflowUtcTitle, workflowShortTime } = await import("../src/workflow-words.js");
const { workflowNodeNow, workflowNodeNowTitle, workflowNodeSummary } = await import("../src/workflow-node-summary.js");

const late = "2026-11-29T05:37:25.000Z";

test("a non-UTC viewer across a date boundary reads the UTC clock and the UTC date in the tooltip", () => {
    assert.equal(new Date(late).getDate(), 28, "the test runs where it is still 28 Nov");
    assert.equal(workflowUtcClock(late), "05:37 UTC");
    assert.equal(workflowUtcTitle(late), "2026-11-29 05:37:25 UTC");
    // The local form would say 21:37: the run screens never use it for a run's start.
    assert.match(workflowShortTime(late, Date.parse(late)), /21:37/);
});

test("a node's status line says HH:MM UTC and its tooltip the full UTC times", () => {
    const now = Date.parse(late) + 60_000;
    const node = { name: "fact", kind: "agent", type: "agent", runs: 1 };
    const pending = { status: "pending", enteredAt: late, deadline: "2026-11-29T06:00:00.000Z" };
    assert.equal(workflowNodeNow(node, pending, now), "Running · since 05:37 UTC · due 06:00 UTC");
    assert.equal(workflowNodeNowTitle(node, pending), "since 2026-11-29 05:37:25 UTC · due 2026-11-29 06:00:00 UTC");
    const done = { status: "completed", enteredAt: late, endedAt: "2026-11-29T05:38:01.000Z", outcome: "produced" };
    assert.equal(workflowNodeNowTitle(node, done), "2026-11-29 05:38:01 UTC");
    assert.equal(workflowNodeSummary({ ...node, current: done }, { now }).nowTitle, "2026-11-29 05:38:01 UTC");
    assert.equal(workflowNodeNowTitle(node, null), null);
});
