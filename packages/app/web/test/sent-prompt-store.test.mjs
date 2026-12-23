// The browser keeps a sent prompt that waits for its turn, so a reload of the
// tab can show it again.
import test from "node:test";
import assert from "node:assert/strict";
import { createSentPromptStore } from "../src/lib/sent-prompt-store.js";

function fakeStorage() {
    const rows = new Map();
    return {
        get length() { return rows.size; },
        key: (index) => [...rows.keys()][index] ?? null,
        getItem: (key) => rows.get(key) ?? null,
        setItem: (key, value) => { rows.set(key, String(value)); },
        removeItem: (key) => { rows.delete(key); },
    };
}

const prompt = (id, createdAt = 1_000, extra = {}) => (
    { id, text: `text of ${id}`, createdAt, phase: "queued", attempted: true, sentAfterSeq: 7, clientMessageIds: [id], ...extra });

test("lists the prompts of one user and session, oldest first, and removes one by id", () => {
    const storage = fakeStorage();
    const store = createSentPromptStore({ storage: () => storage, now: () => 5_000 });
    store.put("entra\u0001ann", "s1", prompt("msg:2", 2_000, { attachments: [{ filename: "a.png" }], overflowNotice: { seq: 1 } }));
    store.put("entra\u0001ann", "s1", prompt("msg:1"));
    store.put("entra\u0001ann", "s10", prompt("msg:3"));
    store.put("entra\u0001bob", "s1", prompt("msg:4"));
    assert.deepEqual(store.list("entra\u0001ann", "s1"), [
        prompt("msg:1"),
        prompt("msg:2", 2_000, { attachments: [{ filename: "a.png" }] }),
    ]);
    store.remove("entra\u0001ann", "s1", "msg:1");
    assert.deepEqual(store.list("entra\u0001ann", "s1").map((item) => item.id), ["msg:2"]);
    assert.deepEqual(store.list("entra\u0001bob", "s1").map((item) => item.id), ["msg:4"]);
});

test("a prompt older than 24 hours or damaged is dropped", () => {
    const storage = fakeStorage();
    const day = 24 * 60 * 60 * 1000;
    const store = createSentPromptStore({ storage: () => storage, now: () => 1_000 + day });
    store.put("", "s1", prompt("old"));
    store.put("", "s1", prompt("fresh", 1_001));
    store.put("", "s1", prompt("damaged", 1_001));
    storage.setItem([...Array(storage.length).keys()].map((i) => storage.key(i)).find((key) => key.endsWith("damaged")), "{");
    assert.deepEqual(store.list("", "s1").map((item) => item.id), ["fresh"]);
    assert.equal(storage.length, 1);
});

test("blocked or full storage never breaks a send", () => {
    const blocked = createSentPromptStore({ storage: () => { throw new Error("SecurityError"); } });
    blocked.put("", "s1", prompt("a"));
    blocked.remove("", "s1", "a");
    assert.deepEqual(blocked.list("", "s1"), []);
    const full = createSentPromptStore({ storage: () => ({ ...fakeStorage(), setItem() { throw new Error("QuotaExceededError"); } }) });
    assert.doesNotThrow(() => full.put("", "s1", prompt("a")));
});
