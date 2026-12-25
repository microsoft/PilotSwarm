/** helpers/tool-results.mjs: a reply with the right word is no proof that the tool worked. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { childStatusReport, factReadBack, listedToolNames, quietRepeats, replyAfter, replyDuringTimer, runtimeTimer } from "../helpers/tool-results.mjs";

const complete = (seq, toolName, content, { success = true, args = {} } = {}) => ({
    seq, eventType: "tool.execution_complete", data: { toolName, success, arguments: args, result: { content } },
});
const reply = (seq, content) => ({ seq, eventType: "assistant.message", data: { content } });

test("a fact counts as read back only when a later read returned the stored value", () => {
    const wanted = { key: "probe/color", value: "teal" };
    const store = complete(1, "store_fact", '{"key":"probe/color","stored":true}', { args: wanted });
    const read = complete(2, "read_facts", '{"count":1,"facts":[{"key":"probe/color","value":"teal"}]}');
    const echo = reply(3, "teal");
    assert.equal(factReadBack([store, read, echo], wanted)?.seq, 2);

    const starts = ["store_fact", "read_facts"].map((toolName, seq) => ({ seq, eventType: "tool.execution_start", data: { toolName, arguments: wanted } }));
    const failedRead = complete(2, "read_facts", "read_facts failed: teal", { success: false });
    const emptyRead = complete(2, "read_facts", '{"count":0,"facts":[]}');
    const refusedStore = complete(1, "store_fact", '{"stored":false}', { args: wanted });
    for (const [name, events] of Object.entries({
        "only the starts": [...starts, echo],
        "the read failed": [store, failedRead, echo],
        "the read was empty": [store, emptyRead, echo],
        "the store was refused": [refusedStore, read, echo],
        "the read came first": [{ ...read, seq: 0 }, store, echo],
        "another value": [store, complete(2, "read_facts", '{"facts":[{"key":"probe/color","value":"red"}]}'), echo],
    })) assert.equal(factReadBack(events, wanted), null, name);
});

test("a child counts as checked only when a report has its id and its status", () => {
    const spawned = complete(1, "spawn_agent", "[SYSTEM: Sub-agent spawned successfully.\n  Agent ID: session-child-1]");
    const text = "[SYSTEM: Sub-agent status report (2 agents):\n  - Agent session-child-0\n    Status: idle\n  - Agent session-child-1\n    Title: (untitled)\n    Status: running]";
    assert.equal(childStatusReport([spawned, complete(2, "check_agents", text)], "child-1")?.seq, 2);
    for (const [name, event] of Object.entries({
        "no check": reply(2, "CHILD-ID session-child-1"),
        "a failed check": complete(2, "check_agents", text, { success: false }),
        "an empty report": complete(2, "check_agents", "[SYSTEM: No sub-agents have been spawned yet.]"),
        "another child": complete(2, "check_agents", text.replaceAll("child-1", "child-2")),
        "no status for this child": complete(2, "check_agents", text.replace("Status: running", "Output: none")),
    })) assert.equal(childStatusReport([spawned, event], "child-1"), null, name);
});

test("a reply before the result does not count", () => {
    const events = [reply(1, "teal"), complete(2, "read_facts", "{}")];
    assert.equal(replyAfter(events, 2, text => text.includes("teal")), null);
    assert.equal(replyAfter([...events, reply(3, "teal")], 2, text => text.includes("teal"))?.seq, 3);
});

const at = (seq, eventType, data = {}) => ({ seq, eventType, data });
const requested = at(1, "session.wait_started", { seconds: 20, reason: "x", preserveWorkerAffinity: true });
const started = at(2, "session.wait_started", { seconds: 20, reason: "x", preserveAffinity: true });

test("a request for a timer is not a timer that ran", () => {
    const completed = at(5, "session.wait_completed", { seconds: 12 });
    assert.deepEqual(runtimeTimer([requested], () => true), { started: null, completed: null });
    assert.deepEqual(runtimeTimer([requested, completed], () => true), { started: null, completed: null });
    assert.deepEqual(runtimeTimer([requested, started], () => true), { started, completed: null });
    assert.deepEqual(runtimeTimer([requested, started, completed], () => true), { started, completed });
    assert.deepEqual(runtimeTimer([requested, started, completed], data => data.seconds === 5), { started: null, completed: null });
});

test("only the model's own reply during the timer answers the person", () => {
    const asked = at(3, "user.message", { content: "hey are you there?" });
    const own = reply(4, "Yes.");
    const synthetic = at(4, "assistant.message", { content: "I'm here. Resuming the timer.", synthetic: true, reason: "wait_interrupt_empty_reply" });
    const completed = at(5, "session.wait_completed", { seconds: 12 });
    const ended = reply(6, "TIMER-ENDED");
    const answered = events => replyDuringTimer(events, "are you there", () => true);
    assert.equal(answered([requested, started, asked, own, completed, ended])?.seq, 4);
    for (const [name, events] of Object.entries({
        "the runtime wrote the reply": [requested, started, asked, synthetic, completed, ended],
        "an empty reply": [requested, started, asked, reply(4, " "), completed, ended],
        "the reply came after the timer": [requested, started, asked, completed, ended],
        "the reply came before the message": [requested, started, reply(2.5, "Started."), asked, completed, ended],
        "the timer never ended": [requested, started, asked, own],
        "the runtime started no timer": [requested, asked, own, completed, ended],
    })) assert.equal(answered(events), null, name);
    assert.equal(replyAfter([synthetic], 0, () => true), null);
});

test("a quiet first notice is not a quiet repeat", () => {
    const quietIn = (...counts) => quietRepeats(counts.map((quietSoFar, index) => ({ poll: index + 1, repeat: index > 0, quietSoFar })));
    assert.equal(quietIn(1, 1), 0, "only the first notice was quiet");
    assert.equal(quietIn(1, 1, 1, 1), 0);
    assert.equal(quietIn(0, 0, 0, 0), 0);
    assert.equal(quietIn(0, 1), 1);
    assert.equal(quietIn(1, 2), 1);
    assert.equal(quietIn(1, 1, 2), 1);
});

test("a list of tool names is read with or without the provider's namespace, and nothing else is a list", () => {
    assert.deepEqual(listedToolNames('["wait", "functions.bash", "multi_tool_use.parallel"]'), ["bash", "wait"]);
    assert.deepEqual(listedToolNames('```json\n["wait"]\n```'), ["wait"]);
    assert.deepEqual(listedToolNames('```json\r\n["wait"]\r\n```'), ["wait"]);
    assert.equal(listedToolNames('My tools:\r\n```json\r\n["wait"]\r\n```'), null);
    assert.deepEqual(listedToolNames("[]"), []);
    assert.equal(listedToolNames("I can't provide that."), null);
    assert.equal(listedToolNames("[1]"), null);
    assert.equal(listedToolNames('I cannot call any of these: ["wait"]'), null);
    assert.equal(listedToolNames('{"unavailable":["wait"]}'), null);
});
