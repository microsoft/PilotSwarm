import test from "node:test";
import assert from "node:assert/strict";
import { buildHistoryModel } from "../src/history.js";

test("the Activity says that a sandbox started with a new version", () => {
    const { activity } = buildHistoryModel([{ sessionId: "s", seq: 1, eventType: "tools_sandbox.profile_repinned", createdAt: new Date(0).toISOString(),
        data: { profileId: "linux", previousRevision: "3", newRevision: "4", allocationId: "alloc-1" } }]);
    assert.equal(activity.length, 1);
    const text = JSON.stringify(activity[0]);
    assert.match(text, /\[sandbox\]/);
    assert.match(text, /takes the new version of linux \(3 → 4\)/);
    assert.doesNotMatch(text, /alloc-1/);
});
