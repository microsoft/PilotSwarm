/**
 * The header of a grouped run of tool calls in the session ("3 tool calls · latest: enable_workflows · Done"). A failed
 * state must never sit beside the name of a call that succeeded: a group in which an earlier call (the CLI's `skill`)
 * failed and the latest (enable_workflows) succeeded read "latest: enable_workflows … Failed".
 *
 * Run: node --test ui/core/test/chat-activity-run-header.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chatActivityRunHeader, chatCallLine } from "../src/chat-activity.js";
import { appendEventToHistory, buildHistoryModel } from "../src/history.js";

const call = (name, status, category = "Tool") => ({ callKey: name, category, status, text: `${name} — args` });

test("a group whose calls all succeeded reads Done beside the latest call", () => {
    const header = chatActivityRunHeader([call("skill", "Done"), call("bash", "Done"), call("enable_workflows", "Done")]);
    assert.equal(header.countLabel, "3 tool calls");
    assert.equal(header.latestName, "enable_workflows");
    assert.equal(header.status, "Done");
    assert.equal(header.failed, false);
    assert.deepEqual(header.failedNames, []);
});

test("an earlier failed call and a latest that succeeded: the state counts the failures, never a bare Failed", () => {
    const header = chatActivityRunHeader([call("skill", "Failed"), call("bash", "Done"), call("enable_workflows", "Done")]);
    assert.equal(header.latestName, "enable_workflows");
    assert.equal(header.status, "1 of 3 failed");
    assert.notEqual(header.status, "Failed");
    assert.equal(header.failed, true);
    assert.deepEqual(header.failedNames, ["skill"]);
});

test("a latest call that failed is counted the same way; a single failed call says Failed", () => {
    const latestFailed = chatActivityRunHeader([call("bash", "Done"), call("skill", "Failed")]);
    assert.equal(latestFailed.latestName, "skill");
    assert.equal(latestFailed.status, "1 of 2 failed");
    assert.deepEqual(latestFailed.failedNames, ["skill"]);
    const single = chatActivityRunHeader([call("skill", "Failed")]);
    assert.equal(single.countLabel, "1 tool call");
    assert.equal(single.status, "Failed");
});

test("several failed calls are counted and named once each", () => {
    const header = chatActivityRunHeader([call("skill", "Failed"), call("bash", "Failed"), call("skill", "Failed"), call("view", "Done")]);
    assert.equal(header.status, "3 of 4 failed");
    assert.deepEqual(header.failedNames, ["skill", "bash"]);
});

test("a running latest call keeps Working (and the group's failed mark), as before", () => {
    const header = chatActivityRunHeader([call("skill", "Failed"), call("bash", "Called")]);
    assert.equal(header.status, "Working");
    assert.equal(header.active, true);
    assert.equal(header.failed, true);
    const agents = chatActivityRunHeader([call("spawn_agent", "Started", "Agent")]);
    assert.equal(agents.countLabel, "1 agent activity");
    assert.equal(agents.status, "Working");
    assert.equal(chatActivityRunHeader([call("a", "Done"), call("spawn_agent", "Done", "Agent")]).countLabel, "2 activities");
});

const eventsOf = (events) => events.map(([type, toolCallId, second, toolName = "bash", more = {}], i) => ({
    sessionId: "s", seq: i + 1, eventType: type.includes(".") ? type : `tool.execution_${type}`, createdAt: new Date(1_700_000_000_000 + second * 1000).toISOString(),
    data: type.includes(".") ? more : { toolCallId, toolName, ...(type === "complete" ? { success: true } : {}), ...more },
}));
/** The lines of a block, as the chat builds them from events: [event, call, second, tool]. Live and after a reload, it must say the same. */
function block(events) {
    const list = eventsOf(events), linesOf = ({ chat }) => chat.filter(({ kind }) => kind === "chat-call").map(chatCallLine);
    const live = linesOf(list.reduce(appendEventToHistory, { chat: [], activity: [], events: [] }));
    assert.deepEqual(linesOf(buildHistoryModel(list)), live);
    return live;
}

test("a group is not Done while an earlier call still runs beside later ones that ended", () => {
    const header = chatActivityRunHeader(block([["start", "tests", 0], ["start", "lint", 0], ["start", "view", 0.02, "view"], ["complete", "view", 1, "view"], ["complete", "lint", 120]]));
    assert.deepEqual([header.countLabel, header.status, header.active, header.latestName], ["3 tool calls", "Working", true, "bash"]);
});

test("the group names the call that runs in the agent's words, and since when", () => {
    const says = (description) => ({ arguments: { command: "cargo test --token SECRET", description } });
    const header = chatActivityRunHeader(block([["start", "tests", 0, "bash", says("Run all tests\nsecond line")], ["start", "lint", 0, "bash", says("Lint")], ["complete", "lint", 2]]));
    assert.equal(header.latestName, "Run all tests");
    assert.match(header.since, /\d\d:\d\d$/);
    assert.equal(`${header.since}:20`, block([["start", "x", 0]])[0].time, "the time as the chat shows it, without the seconds");
    assert.equal(chatActivityRunHeader(block([["start", "x", 0, "create_item", says("A text for the item")]])).latestName, "create_item");
});

test("a call that waits for a shell has the words and the start of the command in it", () => {
    const wait = (content) => block([
        ["start", "tests", 0, "bash", { arguments: { command: "cargo test", description: "Run all tests" } }],
        ["complete", "tests", 120, "bash", { result: { content } }],
        ["start", "wait", 121, "read_bash", { arguments: { shellId: "b47b-20", delay: 600 } }],
    ]);
    const known = wait("<command with shellId: b47b-20 is still running after 120 seconds.>");
    assert.deepEqual([chatActivityRunHeader(known).latestName, `${chatActivityRunHeader(known).since}:20`], ["Run all tests", known[0].time]);
    assert.equal(chatActivityRunHeader(wait("<command with shellId: b47b-2 is still running.>")).latestName, "waits for a command");
});

test("a slow call stays in view when another one starts beside it later, however much later", () => {
    const both = [["start", "tests", 0, "bash", { arguments: { description: "Run all tests" } }], ["start", "lint", 11], ["complete", "lint", 12]];
    for (const more of [[], [["progress", "tests", 13, "bash", { progressMessage: "50%" }]]]) {
        const header = chatActivityRunHeader(block([...both, ...more]));
        assert.deepEqual([header.status, header.latestName], ["Working", "Run all tests"]);
    }
});

for (const [name, boundary, status] of [["a Stop", "session.turn_stopped", "Interrupted"], ["the end of its turn", "session.turn_completed", "End unknown"], ["the next step of the agent", "assistant.turn_start", "End unknown"]]) {
    test(`after ${name}, a call without an end does not run any more, and it does not say Done`, () => {
        const cut = [["start", "tests", 0], ["start", "lint", 0], ["complete", "lint", 2], [boundary, null, 3]];
        const header = chatActivityRunHeader(block(cut));
        assert.deepEqual([header.status, header.active, header.latestName, header.since], [status, false, "bash", ""]);
        assert.equal(chatActivityRunHeader(block([...cut, ["complete", "tests", 4]])).status, "Done", "its end came late, and it counts");
        const next = chatActivityRunHeader(block([...cut, ["start", "again", 5, "bash", { arguments: { description: "Try again" } }]]));
        assert.deepEqual([next.status, next.latestName], ["Working", "Try again"], "only 2 seconds later");
    });
}

test("a call that waits for a shell knows the command also when a message stands between them", () => {
    const launch = (toolName, arguments_, content) => [["start", "tests", 0, toolName, { arguments: { command: "cargo test", description: "Run all tests", ...arguments_ } }], ["complete", "tests", 1, toolName, { result: { content } }]];
    const waits = (start) => chatActivityRunHeader(block([...start, ["user.message", null, 60, null, { content: "How is it?" }], ["start", "wait", 61, "read_bash", { arguments: { shellId: "tests-1" } }]]).slice(-1));
    const named = waits(launch("bash", { shellId: "tests-1" }, "started"));
    assert.equal(named.latestName, "Run all tests");
    assert.equal(`${named.since}:20`, block([["start", "x", 0]])[0].time, "since the start of the command");
    assert.equal(waits(launch("bash", {}, "log\n<command started in background with shellId: tests-1>")).latestName, "Run all tests");
    assert.equal(waits(launch("bash", {}, "<shellId: tests-1 is only text>\n<shellId: 4 completed with exit code 0>")).latestName, "waits for a command", "the output of a command is not its shell");
    assert.equal(waits(launch("powershell", { shellId: "tests-1" }, "started")).latestName, "waits for a command", "another kind of shell");
});

test("an agent that was started has no end of its own, so an earlier one does not keep the group at Working", () => {
    assert.equal(chatActivityRunHeader([call("Agent started", "Started", "Agent"), call("bash", "Done")]).status, "Done");
});

test("the browser's grouped run renders these words (web-app.js uses the helper)", () => {
    const source = readFileSync(fileURLToPath(new URL("../../react/src/web-app.js", import.meta.url)), "utf8");
    const run = source.slice(source.indexOf("function ChatActivityRun("), source.indexOf("function CanvasActionLine("));
    assert.match(run, /chatActivityRunHeader\(calls\)/);
    assert.doesNotMatch(run, /failed \? "Failed"/);
    assert.match(run, /since \? .*`running: \$\{latestName\}`.*: React\.createElement\(.*`latest: \$\{latestName\}`/s);
    assert.match(run, /`Failed: \$\{failedNames\.join\(", "\)\}`/);
});
