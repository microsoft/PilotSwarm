/**
 * The Horizon facts provider keeps no Run-as-me facts.
 *
 * The provider has no SQL protection for private session rows, so the SDK wraps it: it never reports identity
 * scoping, and it refuses every write that carries a session id the catalog does not classify as managed —
 * Run-as-me, unknown, unclassifiable, or written before a classifier is set. Shared facts with no session id and
 * managed-session writes pass through.
 *
 * Run: node --test test/unit/identity-facts-horizon.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { guardHorizonIdentityFacts } from "../../dist/facts-store.js";

function fakeHorizonStore() {
    const writes = [];
    return {
        writes,
        supportsIdentityScoping: true,
        async initialize() {},
        async storeFact(input) {
            const list = Array.isArray(input) ? input : [input];
            writes.push(...list);
            const facts = list.map((f) => ({ key: f.key, shared: !!f.shared, stored: true }));
            return Array.isArray(input) ? { stored: facts.length, facts } : facts[0];
        },
    };
}

const classifier = async (ids) => new Map(ids.map((id) => [id,
    id.startsWith("m-") ? "managed" : id.startsWith("u-") ? "private" : "unknown"]));

test("HZ-01 the guarded Horizon store never reports identity scoping", () => {
    const store = guardHorizonIdentityFacts(fakeHorizonStore());
    assert.notEqual(store.supportsIdentityScoping, true);
});

test("HZ-02 writes from a Run-as-me or unknown session are refused and never reach the provider", async () => {
    const inner = fakeHorizonStore();
    const store = guardHorizonIdentityFacts(inner);
    store.setSessionClassifier(classifier);
    for (const sessionId of ["u-alice", "x-gone"]) {
        for (const shared of [false, true]) {
            await assert.rejects(() => store.storeFact({ key: "k", value: 1, shared, sessionId }),
                (err) => err.code === "IDENTITY_SESSION_DENIED");
        }
    }
    await assert.rejects(() => store.storeFact([
        { key: "a", value: 1, sessionId: "m-bob" },
        { key: "b", value: 1, sessionId: "u-alice" },
    ]), (err) => err.code === "IDENTITY_SESSION_DENIED");
    assert.equal(inner.writes.length, 0);
});

test("HZ-03 a session write without a classifier, or with a failing one, is refused", async () => {
    const inner = fakeHorizonStore();
    const store = guardHorizonIdentityFacts(inner);
    await assert.rejects(() => store.storeFact({ key: "k", value: 1, sessionId: "m-bob" }),
        (err) => err.code === "IDENTITY_SESSION_DENIED");
    store.setSessionClassifier(async () => { throw new Error("catalog down"); });
    await assert.rejects(() => store.storeFact({ key: "k", value: 1, sessionId: "m-bob" }),
        (err) => err.code === "IDENTITY_SESSION_DENIED");
    assert.equal(inner.writes.length, 0);
});

// HZ-02..HZ-05 describe a deployment with the identity flag off; HZ-06 and HZ-07 the flag on.
test("HZ-04 managed-session writes and shared writes with no session pass through", () => withIdentityFlag(undefined, async () => {
    const inner = fakeHorizonStore();
    const store = guardHorizonIdentityFacts(inner);
    await store.storeFact({ key: "skills/x", value: 1, shared: true });
    store.setSessionClassifier(classifier);
    await store.storeFact({ key: "k", value: 1, sessionId: "m-bob" });
    const batch = await store.storeFact([{ key: "a", value: 1, sessionId: "m-bob" }, { key: "b", value: 2, shared: true }]);
    assert.equal(batch.stored, 2);
    assert.deepEqual(inner.writes.map((w) => w.key), ["skills/x", "k", "a", "b"]);
}));

function retainingStore(sessionIds) {
    const inner = fakeHorizonStore();
    inner.initialized = 0;
    inner.initialize = async () => { inner.initialized += 1; };
    inner.listFactSessionIds = async () => [...sessionIds];
    return inner;
}

async function withIdentityFlag(value, fn) {
    const prior = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    if (value === undefined) delete process.env.PILOTSWARM_IDENTITY_SESSIONS;
    else process.env.PILOTSWARM_IDENTITY_SESSIONS = value;
    try { return await fn(); } finally {
        if (prior === undefined) delete process.env.PILOTSWARM_IDENTITY_SESSIONS;
        else process.env.PILOTSWARM_IDENTITY_SESSIONS = prior;
    }
}

test("HZ-05 initialize refuses a store that holds facts of a Run-as-me or unknown session, or that cannot be checked", () => withIdentityFlag(undefined, async () => {
    for (const ids of [["m-bob", "u-alice"], ["x-gone"]]) {
        const store = guardHorizonIdentityFacts(retainingStore(ids));
        store.setSessionClassifier(classifier);
        await assert.rejects(() => store.initialize(),
            (err) => err.code === "IDENTITY_SESSION_DENIED" && /holds facts/.test(err.message));
    }
    const failing = guardHorizonIdentityFacts(retainingStore(["m-bob"]));
    failing.setSessionClassifier(async () => { throw new Error("catalog down"); });
    await assert.rejects(() => failing.initialize(), (err) => err.code === "IDENTITY_SESSION_DENIED");
    const unlisted = fakeHorizonStore();
    unlisted.initialize = async () => {};
    const blind = guardHorizonIdentityFacts(unlisted);
    blind.setSessionClassifier(classifier);
    await assert.rejects(() => blind.initialize(), (err) => err.code === "IDENTITY_SESSION_DENIED");
    const managed = guardHorizonIdentityFacts(retainingStore(["m-bob"]));
    managed.setSessionClassifier(classifier);
    await managed.initialize();
}));

test("HZ-06 in identity mode a store with no classifier initializes only when it holds no session facts", async () => {
    await withIdentityFlag("true", async () => {
        const store = guardHorizonIdentityFacts(retainingStore(["m-bob"]));
        await assert.rejects(() => store.initialize(), (err) => err.code === "IDENTITY_SESSION_DENIED");
        await guardHorizonIdentityFacts(retainingStore([])).initialize();
    });
    await withIdentityFlag(undefined, async () => {
        await guardHorizonIdentityFacts(retainingStore(["m-bob"])).initialize();
    });
});

test("HZ-07 in identity mode the store keeps no session facts: a retained row whose id now reads as managed stops start, and session writes are refused", async () => {
    await withIdentityFlag("true", async () => {
        // A restored Run-as-me row whose id the catalog now reports as managed: the mode alone proves nothing.
        const store = guardHorizonIdentityFacts(retainingStore(["m-reused"]));
        store.setSessionClassifier(classifier);
        await assert.rejects(() => store.initialize(),
            (err) => err.code === "IDENTITY_SESSION_DENIED" && /holds facts/.test(err.message));
        const inner = retainingStore([]);
        const empty = guardHorizonIdentityFacts(inner);
        empty.setSessionClassifier(classifier);
        await empty.initialize();
        await assert.rejects(() => empty.storeFact({ key: "k", value: 1, shared: true, sessionId: "m-bob" }),
            (err) => err.code === "IDENTITY_SESSION_DENIED");
        await empty.storeFact({ key: "skills/x", value: 1, shared: true });
        assert.deepEqual(inner.writes.map((w) => w.key), ["skills/x"]);
    });
});
