/**
 * Issue 513: the session dump shows a session's first prompt, named after the sender that wrote it.
 *
 * The worker records the opening prompt of a session that an agent, an agent definition or a Workflow started as a
 * `user.message` with the marker `bootstrap: true`. The dump printed every `user.message` as "User:", which would
 * call an agent's task or a definition's kickoff a person's words.
 *
 * Run: npm run build --workspace=packages/sdk && node --test test/unit/session-dumper-opening-prompt.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { SessionDumper } from "../../dist/session-dumper.js";

const SESSION = "c1c1c1c1-0000-4000-8000-000000000001";
const TASK = "Review the schema for races.";

function dumpOf(events) {
    const row = { sessionId: SESSION, title: "Child", state: "idle", createdAt: new Date("2026-12-13T10:00:00Z"), updatedAt: new Date("2026-12-13T10:05:00Z") };
    const catalog = {
        getSession: async (id) => (id === SESSION ? row : null),
        getSessionEvents: async () => events.map((event, index) => ({
            sessionId: SESSION, seq: index + 1, createdAt: new Date(Date.UTC(2026, 11, 13, 10, 2, index)), ...event,
        })),
        getDescendantSessionIds: async () => [],
        listSessions: async () => [row],
    };
    return new SessionDumper(catalog).dump(SESSION);
}

test("the dump labels the first prompt with its sender, not as a person's message", async () => {
    const dump = await dumpOf([
        { eventType: "user.message", data: { content: TASK, bootstrap: true, sender: { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" } } },
        { eventType: "assistant.message", data: { content: "I will review the schema." } },
    ]);
    const lines = dump.split("\n");
    const at = lines.findIndex((line) => line.includes("First prompt"));
    assert.notEqual(at, -1, "the dump has a first-prompt line");
    assert.match(lines[at], /\*\*First prompt\*\* \(agent-manager · task\):$/);
    assert.equal(lines[at + 2], `> ${TASK}`, "the prompt text follows, quoted");
    assert.equal(dump.includes("**User:**"), false, "an agent's task is not printed as a person's message");
    assert.ok(dump.indexOf("First prompt") < dump.indexOf("**Assistant:**"), "it comes before the first answer");
});

test("a first prompt whose sender has no display name is still labelled", async () => {
    const dump = await dumpOf([{ eventType: "user.message", data: { content: TASK, bootstrap: true, sender: { kind: "system" } } }]);
    assert.match(dump, /\*\*First prompt:\*\*\n\n> Review the schema for races\./);
    assert.equal(dump.includes("**User:**"), false);
});

test("an ordinary user message is printed as before", async () => {
    const dump = await dumpOf([{ eventType: "user.message", data: { content: "what is the train status?" } }]);
    assert.match(dump, /👤 \*\*User:\*\*\n\n> what is the train status\?/);
    assert.equal(dump.includes("First prompt"), false);
});
