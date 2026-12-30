// Live activity status line — single dim line pinned outside the scrolling
// transcript (portal: bottom-sticky strip; host: below the transcript).
// Replaces the old multi-line bordered card: spinner + "Working" + elapsed +
// a HIGH-LEVEL phase only ("running tool: X…", "thinking…") — never raw event
// payloads; detail lives in the Inspector.
import test from "node:test";
import assert from "node:assert/strict";
import { appendEventToHistory, buildHistoryModel, CHAT_HISTORY_EVENT_TYPES, mergeHistoryEvents } from "../src/history.js";
import {
    createInitialState,
    appReducer,
    selectLiveActivityLines,
} from "../src/index.js";

function loadRunningSessionWithActivity(activity, chat = [
    { id: "u1", role: "user", text: "Keep checking every hour.", createdAt: 1_700_000_000_000 },
    { id: "a1", role: "assistant", text: "I will keep watching.", createdAt: 1_700_000_001_000 },
]) {
    let state = createInitialState();
    state = appReducer(state, {
        type: "sessions/loaded",
        sessions: [{
            sessionId: "session-1",
            title: "Live turn",
            status: "running",
            updatedAt: 1_700_000_001_000,
        }],
    });
    state = appReducer(state, { type: "sessions/selected", sessionId: "session-1" });
    state = appReducer(state, {
        type: "history/set",
        sessionId: "session-1",
        history: { chat, events: [], activity },
    });
    return state;
}

function flatten(lines) {
    return lines.flat().map((run) => run.text).join("");
}

test("emits ONE line with Working, elapsed, and a high-level tool phase", () => {
    const state = loadRunningSessionWithActivity([{
        seq: 10,
        eventType: "tool.execution_start",
        text: "20:07 \u25b6 get_file_contents(path: src/x.ts)",
        createdAt: 1_700_000_002_000,
    }]);

    const lines = selectLiveActivityLines(state, {
        spinnerFrame: "*",
        now: 1_700_000_065_000,
        maxWidth: 96,
    });

    assert.equal(lines.length, 1, "exactly one status line, no card");
    const text = flatten(lines);
    assert.match(text, /\* Working/);
    assert.match(text, /1m 05s/, "elapsed anchored on the latest user message");
    assert.match(text, /running tool: get_file_contents/);
    assert.doesNotMatch(text, /src\/x\.ts/, "raw payloads never surface");
});

test("thinking phase from reasoning events; stays visible after assistant output while running", () => {
    const state = loadRunningSessionWithActivity([{
        seq: 11,
        eventType: "assistant.reasoning",
        text: "[assistant.reasoning] weighing options",
        createdAt: 1_700_000_002_000,
    }]);

    const text = flatten(selectLiveActivityLines(state, { spinnerFrame: "*", now: 1_700_000_014_000, maxWidth: 72 }));
    assert.match(text, /Working/);
    assert.match(text, /— thinking…/);
});

test("unmapped event types fall back to a bare Working line — no raw detail leaks", () => {
    const state = loadRunningSessionWithActivity([{
        seq: 12,
        eventType: "session.tools_updated",
        text: "[session.tools_updated] {\"model\":\"gpt-5.4\"}",
        createdAt: 1_700_000_002_000,
    }]);

    const text = flatten(selectLiveActivityLines(state, { spinnerFrame: "*", now: 1_700_000_014_000, maxWidth: 72 }));
    assert.match(text, /Working/);
    assert.doesNotMatch(text, /gpt-5\.4/);
    assert.doesNotMatch(text, /—/, "no phase suffix for unmapped types");
});

test("fact, graph, and skill tools get first-class phases instead of generic tool text", () => {
    const cases = [
        ["read_facts", /— reading facts…/],
        ["facts_search", /— reading facts…/],
        ["store_fact", /— writing facts…/],
        ["graph_search_nodes", /— reading the graph…/],
        ["graph_neighbourhood", /— reading the graph…/],
        ["graph_upsert_node", /— writing to the graph…/],
        ["graph_merge_nodes", /— writing to the graph…/],
        ["search_skills", /— loading skills…/],
    ];
    for (const [tool, expected] of cases) {
        const state = loadRunningSessionWithActivity([{
            seq: 20,
            eventType: "tool.execution_start",
            text: `20:07 \u25b6 ${tool}(q: secret)`,
            createdAt: 1_700_000_002_000,
        }]);
        const text = flatten(selectLiveActivityLines(state, { spinnerFrame: "*", now: 1_700_000_010_000, maxWidth: 96 }));
        assert.match(text, expected, `${tool} phase`);
        assert.doesNotMatch(text, /running tool:/, `${tool} must not fall back to generic phase`);
        assert.doesNotMatch(text, /secret/, `${tool} payload must not leak`);
    }
});

test("SDK knowledge events map directly: skills, facts, graph", () => {
    const cases = [
        ["learned_skill.read", /— loading skills…/],
        ["skills.searched", /— loading skills…/],
        ["facts.searched", /— reading facts…/],
        ["facts.similar", /— reading facts…/],
        ["graph.searched", /— reading the graph…/],
        ["graph.node_loaded", /— reading the graph…/],
        ["graph.namespace_mutated", /— writing to the graph…/],
    ];
    for (const [eventType, expected] of cases) {
        const state = loadRunningSessionWithActivity([{
            seq: 21,
            eventType,
            text: `20:07 [${eventType}] {"detail":"hidden"}`,
            createdAt: 1_700_000_002_000,
        }]);
        const text = flatten(selectLiveActivityLines(state, { spinnerFrame: "*", now: 1_700_000_010_000, maxWidth: 96 }));
        assert.match(text, expected, eventType);
        assert.doesNotMatch(text, /hidden/, `${eventType} payload must not leak`);
    }
});

test("new-turn gap: no stale elapsed or phase while history still shows the previous turn ended", () => {
    // Status is already "running" for the NEW turn, but history so far only
    // contains the PREVIOUS turn (user msg → tool → turn_end). The old bug:
    // elapsed anchored on the stale user message → flashed the whole idle
    // gap ("2h 14m") before snapping to the real timer.
    const state = loadRunningSessionWithActivity([
        { seq: 1, eventType: "assistant.turn_start", text: "[assistant.turn_start] {}", createdAt: 1_700_000_000_500 },
        { seq: 2, eventType: "tool.execution_complete", text: "[tool.execution_complete] search_code {}", createdAt: 1_700_000_001_500 },
        { seq: 3, eventType: "assistant.turn_end", text: "[assistant.turn_end] {}", createdAt: 1_700_000_002_000 },
    ]);

    const text = flatten(selectLiveActivityLines(state, {
        spinnerFrame: "*",
        now: 1_700_008_000_000, // ~2h13m after the stale anchors
        maxWidth: 96,
    }));
    assert.match(text, /Working/);
    assert.doesNotMatch(text, /·/, "no elapsed until evidence of the current turn exists");
    assert.doesNotMatch(text, /2h/, "the idle gap must never flash as elapsed");
    assert.doesNotMatch(text, /finished tool/, "previous turn's phase must not leak");
});

test("cron/command turns anchor elapsed on the current turn_start, not the old user message", () => {
    const state = loadRunningSessionWithActivity([
        { seq: 1, eventType: "assistant.turn_end", text: "[assistant.turn_end] {}", createdAt: 1_700_000_002_000 },
        { seq: 2, eventType: "assistant.turn_start", text: "[assistant.turn_start] {}", createdAt: 1_700_007_935_000 },
        { seq: 3, eventType: "assistant.reasoning", text: "[assistant.reasoning] planning", createdAt: 1_700_007_940_000 },
    ]);

    const text = flatten(selectLiveActivityLines(state, {
        spinnerFrame: "*",
        now: 1_700_008_000_000, // 65s after the new turn_start
        maxWidth: 96,
    }));
    assert.match(text, /1m 05s/, "elapsed measures the current turn, not the gap since the last user message");
    assert.match(text, /— thinking…/);
});

const T0 = 1_700_000_000_000;
const lineAt = (seconds, chat, activity = [], maxWidth = 120) => flatten(selectLiveActivityLines(loadRunningSessionWithActivity(activity, [
    { id: "u1", role: "user", text: "Test it.", createdAt: T0 }, ...chat,
]), { spinnerFrame: "*", now: T0 + seconds * 1000, maxWidth }));
const bash = (id, status, second, description) => ({ id, kind: "chat-call", role: "tool", name: "bash", status, createdAt: T0 + second * 1000,
    arguments: { command: "cargo test --token SECRET", description } });

test("the line names the oldest call that runs, with its own time, and not a shorter one that has ended", () => {
    const text = lineAt(1200, [bash("tests", "Called", 780, "Run all tests"), bash("lint", "Done", 780, "Lint")],
        [{ seq: 9, eventType: "tool.execution_complete", text: "✓ bash", createdAt: T0 + 900_000 }]);
    assert.match(text, /Working · 20m 00s — Run all tests \(7m 00s\)$/);
});

test("on a narrow screen the line has only the time of the call, and the words are cut and not the time", () => {
    const text = lineAt(1200, [bash("tests", "Called", 780, "Run full workspace tests without feature flags")], [], 48);
    assert.match(text, /^\* Working — Run full workspace te… \(7m 00s\)$/);
    assert.ok(text.length <= 44, `${text.length}: ${text}`);
});

test("without the agent's words, the line names the tool and never its arguments", () => {
    const text = lineAt(60, [bash("x", "Called", 30, undefined)]);
    assert.match(text, /— running tool: bash… \(30s\)$/);
    assert.doesNotMatch(text, /SECRET/);
});

test("a helper task counts as a running call, and an ended one does not", () => {
    const group = (status) => ({ id: "g", kind: "native-task-group", role: "system", createdAt: T0 + 5000, tasks: [{ id: "t", title: "Validate tests", status, startedAt: T0 + 5000 }] });
    assert.match(lineAt(965, [group("running")]), /— Validate tests \(16m 00s\)$/);
    assert.doesNotMatch(lineAt(965, [group("completed")]), /Validate/);
});

/** The line after these events, live and after a reload. */
function lineAfter(seconds, events) {
    const list = events.map(([eventType, second, data = {}], i) => ({ sessionId: "s", seq: i + 1, eventType, createdAt: new Date(T0 + second * 1000).toISOString(), data }));
    const [live, reloaded] = [list.reduce(appendEventToHistory, { chat: [], activity: [], events: [] }), buildHistoryModel(list)]
        .map(({ chat, activity }) => flatten(selectLiveActivityLines(loadRunningSessionWithActivity(activity, chat), { spinnerFrame: "*", now: T0 + seconds * 1000, maxWidth: 120 })));
    assert.equal(live, reloaded);
    return live;
}
const starts = (toolCallId, second, description, more = {}) => ["tool.execution_start", second, { toolCallId, toolName: "bash", arguments: { command: "x", description }, ...more }];

test("a message after a Stop does not bring back the call of the stopped turn", () => {
    const events = [["user.message", 0, { content: "Test it." }], starts("tests", 1, "Run all tests"), starts("lint", 1, "Lint"), ["tool.execution_complete", 3, { toolCallId: "lint", success: true }]];
    assert.match(lineAfter(5, events), /— Run all tests \(4s\)$/);
    assert.doesNotMatch(lineAfter(20, [...events, ["user.stop", 9], ["session.turn_stopped", 10], ["user.message", 15, { content: "Go on." }]]), /Run all tests/);
});

test("after a Stop, a scheduled turn counts from its own start, and nothing of the stopped one is shown", () => {
    const events = [["user.message", 0, { content: "Test it." }], starts("tests", 1, "Run all tests"), ["user.stop", 9], ["session.turn_stopped", 10]];
    assert.equal(lineAfter(3600, events), "* Working", "the state says running before the first event of the new turn is here");
    assert.equal(lineAfter(3605, [...events, ["assistant.turn_start", 3600]]), "* Working · 5s");
});

test("scrolling back to a call without an end does not make it run again: the page brings the next step of the agent too", () => {
    const events = [["user.message", 0, { content: "Test it." }], starts("lost", 1, "Lint"), ["assistant.turn_start", 20],
        ...Array.from({ length: 5 }, (_, i) => ["session.info", 21 + i]), starts("tests", 30, "Run all tests")]
        .map(([eventType, second, data = {}], i) => ({ sessionId: "s", seq: i + 1, eventType, createdAt: new Date(T0 + second * 1000).toISOString(), data }));
    // The window has only the end. The server gives the older events by type.
    const older = events.slice(0, 7).filter(({ eventType }) => CHAT_HISTORY_EVENT_TYPES.includes(eventType));
    const window = { ...buildHistoryModel(events.slice(7)), hasOlderEvents: true };
    const statesOf = ({ chat }) => chat.filter(({ kind }) => kind === "chat-call").map(({ status }) => status);
    const joined = mergeHistoryEvents(window, [...older, ...window.events]);
    assert.deepEqual(statesOf(joined), ["End unknown", "Called"]);
    assert.deepEqual(statesOf(joined), statesOf(buildHistoryModel(events)));
});

test("a slow call stays in the line when another one starts beside it 11 seconds later", () => {
    assert.match(lineAfter(60, [starts("tests", 0, "Run all tests"), starts("lint", 11, "Lint"), ["tool.execution_complete", 12, { toolCallId: "lint", success: true }]]), /— Run all tests \(1m 00s\)$/);
});

test("a command that a turn before started in the background is found when the agent waits for it", () => {
    assert.match(lineAfter(300, [starts("tests", 0, "Run all tests"),
        ["tool.execution_complete", 30, { toolCallId: "tests", success: true, result: { content: "<command with shellId: 7 is still running after 30 seconds.>" } }],
        ["session.turn_completed", 100], ["user.message", 110, { content: "And?" }],
        ["tool.execution_start", 120, { toolCallId: "wait", toolName: "read_bash", arguments: { shellId: "7", delay: 600 } }]]), /— Run all tests \(5m 00s\)$/);
});

test("hides when the session is no longer running", () => {
    let state = loadRunningSessionWithActivity([{
        seq: 13,
        eventType: "assistant.reasoning",
        text: "[assistant.reasoning] wrap up",
        createdAt: 1_700_000_002_000,
    }]);
    state = appReducer(state, {
        type: "sessions/loaded",
        sessions: [{
            sessionId: "session-1",
            title: "Live turn",
            status: "idle",
            updatedAt: 1_700_000_002_000,
        }],
    });

    const lines = selectLiveActivityLines(state, { spinnerFrame: "*", now: 1_700_000_014_000, maxWidth: 72 });
    assert.equal(lines.length, 0);
    // (The 5s post-turn linger is host-side — useLingeringLines in the portal —
    // so the selector itself must go empty immediately.)
});
