// A panel and the main chat each have their own transcript of a session, but
// share its waiting prompts. When one of them shows a prompt, the prompt must
// not disappear from the others, whose own reads may come later or fail.
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmUiController, appReducer, createInitialState, createStore } from "pilotswarm/ui-core";
import { linkSessionOutbox } from "../src/moa/session-outbox-link.js";

const SID = "s1";
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const event = (seq, eventType, data) => ({ seq, sessionId: SID, eventType, createdAt: new Date(1e12 + seq * 1000).toISOString(), data });
const receipt = (seq, id) => event(seq, "user.message", { content: `text of ${id}`, clientMessageIds: [id] });
const prompt = (id) => ({ id, text: `text of ${id}`, createdAt: 1, phase: "queued", attempted: true, clientMessageIds: [id] });

/** A controller over the server's events whose reads can be made to fail. */
function view(server, transport = {}) {
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: SID, title: "T", status: "running" }] });
    const v = { offline: false };
    v.controller = new PilotSwarmUiController({ store, transport: {
        getSessionEvents: async (_id, after) => {
            if (v.offline) throw new Error("network");
            return server.filter((row) => row.seq > (after || 0));
        },
        subscribeSession: () => () => {},
        stop: async () => {},
        ...transport,
    } });
    v.strip = () => v.controller.getSessionOutbox(SID).map((item) => item.id);
    v.chat = () => (v.controller.getState().history.bySessionId.get(SID)?.chat || []).filter((m) => m.role === "user").map((m) => m.text);
    v.seqs = () => v.controller.getState().history.bySessionId.get(SID).events.map((row) => row.seq);
    return v;
}

async function views({ prompts = [prompt("a"), prompt("b")], childTransport } = {}) {
    const server = [event(1, "assistant.message", { content: "hello" })];
    const main = view(server), panel = view(server, childTransport), other = view(server);
    for (const v of [main, panel, other]) await v.controller.ensureSessionHistory(SID, { force: true });
    main.controller.setSessionOutboxItems(SID, prompts);
    linkSessionOutbox(main.controller, panel.controller, SID);
    linkSessionOutbox(main.controller, other.controller, SID);
    for (const v of [panel, other]) v.offline = true;
    return { server, main, panel, other };
}

for (const first of ["main", "panel"]) {
    test(`a prompt the ${first} view shows first moves to the transcript of every view`, async () => {
        const all = await views();
        all.main.offline = true;
        all.server.push(event(2, "session.info", { message: "x" }), receipt(3, "a"));
        all[first].controller.mergeSessionEvents(SID, all.server.slice(1));
        for (const name of ["main", "panel", "other"]) assert.deepEqual([all[name].strip(), all[name].chat()], [["b"], ["text of a"]], name);
        // Control: a cancelled prompt leaves every view and is in no transcript.
        all[first].controller.mergeSessionEvents(SID, [event(4, "pending_messages.cancelled", { clientMessageIds: ["b"] })]);
        for (const name of ["main", "panel", "other"]) assert.deepEqual([all[name].strip(), all[name].chat()], [[], ["text of a"]], name);
        // Each view reads what it still misses, and shows the prompt once.
        all.server.push(event(4, "pending_messages.cancelled", { clientMessageIds: ["b"] }));
        for (const name of ["main", "panel", "other"]) {
            all[name].offline = false;
            await all[name].controller.syncSessionEvents(SID);
            assert.deepEqual([all[name].seqs(), all[name].chat()], [[1, 2, 3, 4], ["text of a"]], name);
        }
    });
}

test("a panel whose stream skipped the prompt shows it at its place", async () => {
    const { server, main, panel } = await views();
    server.push(receipt(2, "a"), event(3, "user.message", { content: "later" }));
    panel.controller.mergeSessionEvents(SID, [server[2]]);
    main.controller.mergeSessionEvents(SID, server.slice(1));
    assert.deepEqual([panel.strip(), panel.chat(), panel.seqs()], [["b"], ["text of a", "later"], [1, 2, 3]]);
});

test("a panel's send that is answered after its receipt goes out once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sends = [];
    let answer;
    const { server, main, panel } = await views({ prompts: [], childTransport: {
        sendMessage: (_id, text, options) => { sends.push(options.clientMessageIds); return new Promise((resolve) => { answer = resolve; }); },
    } });
    panel.controller.queuePromptInOutbox(SID, "text of a");
    const [{ id }] = panel.controller.getSessionOutbox(SID);
    const sending = panel.controller.dispatchPendingOutbox(SID);
    await settle();
    assert.deepEqual([main.strip(), panel.strip()], [[id], [id]]);
    server.push(receipt(2, id));
    main.controller.mergeSessionEvents(SID, [server[1]]);
    answer({ queued: true });
    await sending;
    for (let i = 0; i < 5; i++) { t.mock.timers.tick(50); await settle(); }
    assert.deepEqual(sends, [[id]]);
    assert.deepEqual([main.strip(), panel.strip(), panel.chat()], [[], [], [`text of ${id}`]]);
});
