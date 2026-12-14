/**
 * Issue 513: a session's first prompt is the first row of the chat pane.
 *
 * The worker now records the opening prompt of a session that an agent, an agent definition or a Workflow started, as
 * a `user.message` with its sender and the marker `bootstrap: true`. This file checks what the UI makes of it:
 *   - the chat message carries the marker;
 *   - a marked message from an agent is its own collapsed row, labelled with the sender. It is not a call row, which
 *     the portal folds into an "N activities" bar, and it is never labelled "You";
 *   - a message without the marker renders as before.
 *
 * Run: node --test ui/core/test/opening-prompt-row.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { buildHistoryModel, appendEventToHistory } from "../src/history.js";
import { createInitialState, appReducer, selectChatLines } from "../src/index.js";
import * as selectors from "../src/selectors.js";

const { isAgentKickoffMessage } = selectors;

const TASK = "Review the schema for races.\nReport each one with its table.";
const SPAWN_SENDER = { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" };

const event = (seq, eventType, data = {}) => ({
    seq, eventType, data, sessionId: "c1", createdAt: new Date(1788800000000 + seq * 1000).toISOString(),
});
const opening = (sender = SPAWN_SENDER, seq = 1) => event(seq, "user.message", { content: TASK, sender, bootstrap: true });
const answer = (seq = 2) => event(seq, "assistant.message", { content: "I will review the schema." });

/** The chat lines of session c1: portal mode (sentinel lines) or terminal mode. */
function lines(history, browser = true) {
    let state = createInitialState();
    state = appReducer(state, { type: "sessions/loaded", sessions: [{ sessionId: "c1", title: "Child", status: "idle" }] });
    state = appReducer(state, { type: "sessions/selected", sessionId: "c1" });
    state = appReducer(state, { type: "history/set", sessionId: "c1", history });
    return selectChatLines(state, 80, browser ? { tableMode: "sentinel" } : {});
}
const notices = (rows) => rows.filter((line) => line?.kind === "systemNotice");
const calls = (rows) => rows.filter((line) => line?.kind === "chatCall" || line?.callPreview !== undefined);

test("the chat message carries the bootstrap marker, and only a marked event's message does", () => {
    const history = buildHistoryModel([opening(), event(2, "user.message", { content: "a later message" })]);
    assert.equal(history.chat[0].bootstrap, true);
    assert.deepEqual(history.chat[0].sender, SPAWN_SENDER);
    assert.equal("bootstrap" in history.chat[1], false, "an ordinary message gets no new key");
});

test("an agent's opening prompt is its own row at the top, not a call row", () => {
    const rows = lines(buildHistoryModel([opening(), answer()]));
    const [row] = notices(rows);
    assert.ok(row, "the opening prompt is a notice row");
    assert.equal(row.callPreview, undefined, "a row with a call preview is folded into the activities bar");
    assert.equal(calls(rows).length, 0, "nothing of this transcript is a call row");
    // It comes before the agent's answer.
    const first = rows.findIndex((line) => line === row);
    const reply = rows.findIndex((line) => JSON.stringify(line).includes("I will review the schema."));
    assert.ok(first >= 0 && reply > first, "the opening row is above the answer");
});

test("the opening row names its real sender and opens to the full prompt", () => {
    const [row] = notices(lines(buildHistoryModel([opening(), answer()])));
    assert.match(row.text, /agent-manager · task: first prompt$/);
    assert.match(row.body, /Review the schema for races\./);
    assert.match(row.body, /Report each one with its table\./, "the collapsed row keeps the whole text");
});

test("the terminal shows the opening row with the sender's name, never as the reader's own words", () => {
    const rows = lines(buildHistoryModel([opening(), answer()]), false);
    const [row] = notices(rows);
    assert.ok(row, "the terminal draws the same row");
    assert.match(row.text, /agent-manager · task: first prompt$/);
    assert.equal(JSON.stringify(rows).includes("You"), false, "nothing in this transcript is the reader's");
});

test("a session that receives the events one by one shows the same rows as a reload", () => {
    const events = [opening(), answer()];
    const live = events.reduce(appendEventToHistory, buildHistoryModel([]));
    assert.equal(live.chat[0].bootstrap, true);
    const text = (rows) => rows.map((line) => (line?.kind ? `${line.kind}:${line.text ?? ""}` : JSON.stringify(line)));
    assert.deepEqual(text(lines(live)), text(lines(buildHistoryModel(events))));
    assert.equal(calls(lines(live)).length, 0);
});

test("a later message from an agent, which has no marker, is still a call row", () => {
    const later = event(3, "user.message", { content: "Also check the indexes", sender: { kind: "agent", sessionId: "mgr-1", display: "agent-manager" } });
    const rows = lines(buildHistoryModel([opening(), answer(), later]));
    assert.equal(notices(rows).length, 1, "only the opening prompt is a notice row");
    const callRows = calls(rows);
    assert.equal(callRows.length, 1);
    assert.match(callRows[0].text, /agent-manager — Also check the indexes$/);
});

test("an agent definition's kickoff keeps its row, with or without the marker", () => {
    const kickoff = { kind: "system", display: "dobby kickoff", origin: "api" };
    for (const data of [{ content: TASK, sender: kickoff, bootstrap: true }, { content: TASK, sender: kickoff, budgetQueued: true }]) {
        const rows = lines(buildHistoryModel([event(1, "user.message", data), answer()]));
        const [row] = notices(rows);
        assert.ok(row, JSON.stringify(Object.keys(data)));
        assert.match(row.text, /dobby kickoff: opening instruction$/);
        assert.equal(row.callPreview, undefined);
    }
});

test("a marked message with a person's sender stays an ordinary message", () => {
    const person = { kind: "user", provider: "entra", subject: "abc", display: "Affan Dar" };
    const rows = lines(buildHistoryModel([event(1, "user.message", { content: "hello there", sender: person, bootstrap: true }), answer()]));
    assert.equal(notices(rows).length, 0);
    assert.equal(calls(rows).length, 0);
    assert.ok(JSON.stringify(rows).includes("hello there"));
});

test("isOpeningPromptMessage: a marked user-role message from an agent or the system", () => {
    const { isOpeningPromptMessage } = selectors;
    assert.equal(typeof isOpeningPromptMessage, "function");
    const agent = { role: "user", text: TASK, sender: SPAWN_SENDER, bootstrap: true };
    assert.equal(isOpeningPromptMessage(agent), true);
    assert.equal(isOpeningPromptMessage({ role: "user", text: TASK, sender: { kind: "system", display: "dobby kickoff" }, bootstrap: true }), true);
    // No marker: a later message from an agent.
    assert.equal(isOpeningPromptMessage({ role: "user", text: "do this", sender: SPAWN_SENDER }), false);
    // A person's message is theirs, marked or not.
    assert.equal(isOpeningPromptMessage({ role: "user", text: "hi", sender: { kind: "user", provider: "entra", subject: "abc" }, bootstrap: true }), false);
    assert.equal(isOpeningPromptMessage({ role: "user", text: "hi", bootstrap: true }), false);
    assert.equal(isOpeningPromptMessage({ role: "assistant", text: "hi", sender: SPAWN_SENDER, bootstrap: true }), false);
    assert.equal(isOpeningPromptMessage(null), false);
    // The kickoff predicate keeps its meaning: a system sender only.
    assert.equal(isAgentKickoffMessage(agent), false);
});
