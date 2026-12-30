/**
 * Issue 594 with a gate: a gate refuses a turn, and the session is then told to end.
 *
 * No turn starts in a session that ends. So the session ends as asked, when its sub-agent has ended or at the 60 s
 * deadline, and the refused turn does not run.
 *
 * Run: node --test test/unit/orchestration-ending-refused-turn.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { driveSession, elapse } from "../helpers/orchestration-clock.mjs";

const USER = { kind: "user", provider: "test", subject: "user-1", relation: "owner", origin: "api", display: "Test User" };
const CHILD = { orchId: "session-child-a", sessionId: "child-a", task: "helper", status: "running" };
const ENDS = { done: "done", cancel: "cancelled", delete: "deleted" };
const REFUSALS = {
    workspace: { type: "wait", seconds: 5, reason: "the folder is not there", gate: "workspace", workerNodeId: "w-1" },
    budget: { type: "wait", seconds: 30, reason: "the budget is used up", gate: "budget", budget: true },
};
const task = { prompt: "the task", clientMessageIds: ["task"], sender: USER };

for (const [gate, refusal] of Object.entries(REFUSALS)) {
    for (const [cmd, end] of Object.entries(ENDS)) for (const childEndsMs of [9_000, Infinity]) {
        test(`${gate}: ${cmd} while the gate holds the turn, with a sub-agent that ${childEndsMs === Infinity ? "never ends" : "ends"}`, async () => {
            const run = await driveSession([task, { type: "cmd", cmd, id: "stop", args: { reason: "test" } }, elapse(600_000)], {
                start: { subAgents: [CHILD] }, turn: () => refusal, childStatus: (nowMs) => (nowMs >= childEndsMs ? "completed" : "running"),
            });
            assert.equal(run.error, null, run.error?.stack);
            assert.equal(run.end, end);
            assert.equal(run.turns.length, 1, "the refused turn does not start in a session that ends");
            const [answer] = run.answers.filter(({ id }) => id === "stop");
            assert.equal(answer.result?.ok, true);
            const [from, to] = childEndsMs === Infinity ? [60_000, 66_000] : [9_000, 15_000];
            assert.ok(answer.atMs >= from && answer.atMs < to, `ended at ${answer.atMs} ms`);
        });
    }
}
