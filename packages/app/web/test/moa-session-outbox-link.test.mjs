// A panel and the main chat each have their own transcript of a session, but
// share its waiting prompts. A prompt must not leave a panel before the panel's
// own transcript shows it.
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmUiController, appReducer, createInitialState, createStore } from "pilotswarm/ui-core";
import { linkSessionOutbox } from "../src/moa/session-outbox-link.js";

const SID = "s1";
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function makeController(server, transport = {}) {
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: SID, title: "T", status: "running" }] });
    return new PilotSwarmUiController({ store, transport: {
        getSessionEvents: async (_id, after) => server.filter((event) => event.seq > (after || 0)),
        subscribeSession: () => () => {},
        stop: async () => {},
        ...transport,
    } });
}

const event = (seq, eventType, data) => ({ seq, sessionId: SID, eventType, createdAt: new Date(1e12 + seq * 1000).toISOString(), data });
const prompt = (id) => ({ id, text: `text of ${id}`, createdAt: 1, phase: "queued", attempted: true, clientMessageIds: [id] });
const held = (controller) => controller.getSessionOutbox(SID).map((item) => item.id);
const inChat = (controller) => (controller.getState().history.bySessionId.get(SID)?.chat || []).filter((m) => m.role === "user").map((m) => m.text);

async function linked({ readFails = false } = {}) {
    const server = [event(1, "assistant.message", { content: "hello" })];
    const gate = { fail: false, reads: 0 };
    const parent = makeController(server);
    const child = makeController(server, { getSessionEvents: async (_id, after) => {
        gate.reads += 1;
        if (gate.fail) throw new Error("network");
        return server.filter((row) => row.seq > (after || 0));
    } });
    await parent.ensureSessionHistory(SID, { force: true });
    await child.ensureSessionHistory(SID, { force: true });
    parent.setSessionOutboxItems(SID, [prompt("a"), prompt("b")]);
    const unlink = linkSessionOutbox(parent, child, SID);
    assert.deepEqual(held(child), ["a", "b"]);
    gate.fail = readFails;
    return { server, gate, parent, child, unlink };
}

test("a panel keeps a prompt the main chat already shows until its own read brings it", async () => {
    const { server, gate, parent, child } = await linked({ readFails: true });
    server.push(event(2, "user.message", { content: "text of a", clientMessageIds: ["a"] }));
    await parent.syncSessionEvents(SID);
    await settle();
    assert.deepEqual([held(parent), inChat(parent)], [["b"], ["text of a"]]);
    assert.deepEqual([held(child), inChat(child)], [["a", "b"], []]);
    // A change made in the panel does not bring the prompt back to the main chat.
    child.setSessionOutboxItems(SID, [...child.getSessionOutbox(SID), prompt("c")]);
    assert.deepEqual([held(parent), held(child)], [["b", "c"], ["a", "b", "c"]]);
    gate.fail = false;
    await child.syncSessionEvents(SID);
    assert.deepEqual([held(child), inChat(child)], [["b", "c"], ["text of a"]]);
    assert.deepEqual(held(parent), ["b", "c"]);
});

test("the panel reads at once when the main chat shows a prompt first", async () => {
    const { server, gate, parent, child } = await linked();
    server.push(event(2, "user.message", { content: "text of a", clientMessageIds: ["a"] }));
    const reads = gate.reads;
    await parent.syncSessionEvents(SID);
    await settle();
    assert.equal(gate.reads, reads + 1);
    assert.deepEqual([held(child), inChat(child)], [["b"], ["text of a"]]);
});

test("a cancelled prompt leaves the panel and the main chat together, and the panel's own receipt clears both", async () => {
    const { server, parent, child, unlink } = await linked({ readFails: true });
    server.push(event(2, "pending_messages.cancelled", { clientMessageIds: ["a"] }));
    await parent.syncSessionEvents(SID);
    assert.deepEqual([held(parent), held(child)], [["b"], ["b"]]);
    child.mergeSessionEvents(SID, [event(3, "user.message", { content: "text of b", clientMessageIds: ["b"] })]);
    assert.deepEqual([held(parent), held(child), inChat(child)], [[], [], ["text of b"]]);
    unlink();
    child.setSessionOutboxItems(SID, [prompt("local")]);
    assert.deepEqual([held(parent), held(child)], [[], ["local"]]);
});
