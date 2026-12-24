/** helpers/tool-results.mjs: a reply with the right word is no proof that the tool worked. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { childStatusReport, factReadBack, replyAfter } from "../helpers/tool-results.mjs";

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
