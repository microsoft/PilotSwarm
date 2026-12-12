/**
 * Run-as-me emergency stop (M5-03): an operator stops user tokens and calls made as users without a restart.
 *
 * The stop is one flag with a generation that moves on with every change (getStop/setStop). Every gate reads it and
 * fails closed: the broker at the start of getToken (a stored token included) and on every poll of a wait for the
 * owner's answer, and the dispatch check before a call is sent. Each worker's stop watcher polls it and, on a new
 * stop, aborts every user-token call and broker wait registered in this process with IDENTITY_TOKEN_STOPPED and
 * closes its MCP relays; a failed read aborts nothing. Synthetic values only.
 *
 * STOP-ACTIVE: active as-me work does not outlive a stop the worker cannot see. A watcher whose reads fail or do not
 * answer (each read is bounded) for longer than PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS (3 polls by default) aborts
 * every registered call and wait with IDENTITY_TOKEN_STOP_UNAVAILABLE and closes the relays; a good read resets the
 * bound. The flag keeps the generation of the last stop (lastStopGeneration), so a stop and resume between two reads
 * still aborts. A whole getToken call is registered, and every awaited store step is followed by a check of its abort
 * signal, so an answer a read returns after the abort is neither delivered nor stored.
 *
 * Run (after npm run build): node --test test/unit/identity-token-stop.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { setup, BROKER_TREE } from "../support/identity-token-broker-fixture.mjs";
import {
    fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, BEARER_CREDENTIAL,
    fixtureVault, resetFixtureVault,
} from "../support/identity-token-fixture.mjs";

const loadStop = () => import("../../dist/identity-token-stop.js");
const loadUserFetch = () => import("../../dist/identity-user-fetch.js");
const loadMgmt = () => import("../../dist/management-client.js");

const STOPPED = "IDENTITY_TOKEN_STOPPED";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ADA = Object.freeze({ provider: "entra", subject: "oid-ada" });
const jwt = (marker) => [
    Buffer.from(JSON.stringify({ typ: "JWT", alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify({ scp: "items.read" })).toString("base64url"),
    marker,
].join(".");
const STORED = jwt("CANARY-stop-stored-sig");
const LATE = jwt("CANARY-stop-late-sig");
const REQ = Object.freeze({ sessionId: "child-1", rootSessionId: BROKER_TREE, owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: "read items", agent: "generic" });
const ENV = Object.freeze({ ...fixtureKeyProviderEnv() });
const URL_ = `https://${FIXTURE_RESOURCE_HOST}/items/42`;

const noSchedule = () => () => {};
const code = (c) => (err) => err?.code === c;

/** A watcher on `store` that never polls by itself; the test polls. */
async function watcherFor(store, extra = {}) {
    const { startIdentityTokenStopWatcher } = await loadStop();
    const lines = [];
    const relays = { closed: 0, closeAll() { this.closed += 1; } };
    const watcher = startIdentityTokenStopWatcher({ store, relays: () => relays, log: (l) => lines.push(l), schedule: noSchedule, ...extra });
    return { watcher, relays, lines };
}

/** Clear anything a test left registered, then check the registry is empty. */
async function drained() {
    const { abortIdentityTokenCalls, identityTokenCallsInFlight } = await loadStop();
    abortIdentityTokenCalls();
    assert.equal(identityTokenCallsInFlight(), 0);
}

/** userFetch for one Run-as-me invocation, over `broker` and `fetchImpl`. */
async function userFetchOver(broker, fetchImpl) {
    const { createIdentityUserFetch } = await loadUserFetch();
    return createIdentityUserFetch({
        broker,
        resolveIdentity: async () => ({ mode: "user", rootSessionId: BROKER_TREE, provider: OWNER.provider, subject: OWNER.subject }),
        env: ENV, fetch: fetchImpl, log: () => {},
    })({ durableSessionId: "child-1", toolName: "example_rest" });
}

const liveBroker = (extra = {}) => ({
    async getToken() { return { token: STORED, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } }; },
    async assertCurrent() {},
    ...extra,
});

test("ES-01 the memory store: not stopped at first; each set moves the generation on and records who, when and why", async () => {
    const { createMemoryIdentityTokenStopStore, IDENTITY_TOKEN_STOPPED, IDENTITY_TOKEN_STOP_REASON_MAX } = await loadStop();
    assert.equal(IDENTITY_TOKEN_STOPPED, STOPPED);
    assert.equal(IDENTITY_TOKEN_STOP_REASON_MAX, 200);
    const store = createMemoryIdentityTokenStopStore();
    assert.deepEqual(await store.getStop(), { stopped: false, generation: 0, changedAt: null, changedBy: null, reason: null, lastStopGeneration: 0 });

    const before = Date.now();
    const stopped = await store.setStop({ stopped: true, by: ADA, reason: "  incident 42  " });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.generation, 1);
    assert.deepEqual(stopped.changedBy, ADA);
    assert.equal(stopped.reason, "incident 42");
    assert.ok(stopped.changedAt >= before && stopped.changedAt <= Date.now());
    assert.deepEqual(await store.getStop(), stopped);

    const resumed = await store.setStop({ stopped: false, by: ADA });
    assert.deepEqual([resumed.stopped, resumed.generation, resumed.reason], [false, 2, null]);
    // A second stop is a new generation, so every watcher acts on it again.
    assert.equal((await store.setStop({ stopped: true, by: ADA })).generation, 3);

    for (const bad of [{}, { stopped: "true" }, { stopped: 1 }, null]) {
        await assert.rejects(store.setStop(bad), code("INVALID_REQUEST"));
    }
    assert.equal((await store.getStop()).generation, 3, "a refused change moves nothing");
    assert.equal((await store.setStop({ stopped: true, reason: "x".repeat(500) })).reason.length, 200);
});

test("ES-02 the watcher polls every 15 s by default (PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS, at least 1 s)", async () => {
    const { identityTokenStopPollMs, IDENTITY_TOKEN_STOP_POLL_MS_ENV, createMemoryIdentityTokenStopStore } = await loadStop();
    assert.equal(IDENTITY_TOKEN_STOP_POLL_MS_ENV, "PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS");
    assert.equal(identityTokenStopPollMs({}), 15_000);
    assert.equal(identityTokenStopPollMs({ PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS: "2500" }), 2_500);
    assert.equal(identityTokenStopPollMs({ PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS: "10" }), 1_000);
    for (const bad of ["", "soon", "-5", "1.5"]) assert.equal(identityTokenStopPollMs({ PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS: bad }), 15_000, bad);

    let scheduled = null;
    let cancelled = 0;
    const { watcher } = await watcherFor(createMemoryIdentityTokenStopStore(), {
        env: { PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS: "4000" },
        schedule: (fn, ms) => { scheduled = { fn, ms }; return () => { cancelled += 1; }; },
    });
    assert.equal(scheduled.ms, 4_000);
    assert.equal(watcher.pollMs, 4_000);
    watcher.stop();
    assert.equal(cancelled, 1);
});

test("ES-03 on a stop the watcher aborts every registered call with IDENTITY_TOKEN_STOPPED and closes the MCP relays, once per stop", async () => {
    const { createMemoryIdentityTokenStopStore, trackIdentityTokenCall, identityTokenCallsInFlight } = await loadStop();
    await drained();
    const store = createMemoryIdentityTokenStopStore();
    let tick = null;
    const { watcher, relays, lines } = await watcherFor(store, { schedule: (fn) => { tick = fn; return () => {}; } });
    const a = new AbortController();
    const b = new AbortController();
    trackIdentityTokenCall(a);
    const releaseB = trackIdentityTokenCall(b);
    releaseB(); // a released call is not aborted
    assert.equal(identityTokenCallsInFlight(), 1);

    await watcher.poll();
    assert.equal(a.signal.aborted, false, "not stopped: nothing happens");
    assert.equal(relays.closed, 0);

    await store.setStop({ stopped: true, by: ADA, reason: "incident" });
    tick();
    await watcher.poll();
    assert.equal(a.signal.aborted, true);
    assert.equal(a.signal.reason?.code, STOPPED);
    assert.equal(b.signal.aborted, false);
    assert.equal(relays.closed, 1);
    assert.equal(identityTokenCallsInFlight(), 0);
    assert.ok(lines.some((l) => l.includes("identity_token_stop_applied")));

    await watcher.poll();
    assert.equal(relays.closed, 1, "the same stop is applied once");

    // Resume, then stop again: a new generation is applied again.
    await store.setStop({ stopped: false, by: ADA });
    await watcher.poll();
    const c = new AbortController();
    trackIdentityTokenCall(c);
    await store.setStop({ stopped: true, by: ADA });
    await watcher.poll();
    assert.equal(c.signal.reason?.code, STOPPED);
    assert.equal(relays.closed, 2);

    watcher.stop();
    await drained();
});

test("ES-04 a failed read of the flag is logged without its cause and aborts nothing", async () => {
    const { trackIdentityTokenCall } = await loadStop();
    await drained();
    const store = { getStop: async () => { throw new Error("relation identity_token_stop at db-canary.internal is gone"); } };
    const { watcher, relays, lines } = await watcherFor(store);
    const a = new AbortController();
    const release = trackIdentityTokenCall(a);
    await watcher.poll();
    assert.equal(a.signal.aborted, false);
    assert.equal(relays.closed, 0);
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes("canary"));
    release();
    watcher.stop();
    await drained();
});

test("ES-05 the watcher aborts a userFetch request in flight: the call ends with IDENTITY_TOKEN_STOPPED", async () => {
    const { createMemoryIdentityTokenStopStore, identityTokenCallsInFlight } = await loadStop();
    await drained();
    let sent;
    const reached = new Promise((resolve) => { sent = resolve; });
    const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
        sent(init.signal);
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
    const userFetch = await userFetchOver(liveBroker(), fetchImpl);
    const call = userFetch({ audience: FIXTURE_RESOURCE }, URL_);
    const signal = await reached;
    assert.equal(identityTokenCallsInFlight(), 1, "the request is registered while it runs");

    const store = createMemoryIdentityTokenStopStore();
    await store.setStop({ stopped: true, by: ADA });
    const { watcher } = await watcherFor(store);
    await watcher.poll();
    const err = await call.then(() => null, (e) => e);
    assert.equal(err?.code, STOPPED);
    assert.match(err.message, /^IDENTITY_TOKEN_STOPPED: /);
    assert.ok(!err.message.includes("CANARY"));
    assert.equal(signal.aborted, true);
    assert.equal(identityTokenCallsInFlight(), 0);
    watcher.stop();
});

test("ES-06 a stop during the last check before the send: nothing is sent", async () => {
    const { createMemoryIdentityTokenStopStore } = await loadStop();
    await drained();
    let checking;
    const inCheck = new Promise((resolve) => { checking = resolve; });
    let finishCheck;
    const broker = liveBroker({ assertCurrent: () => new Promise((resolve) => { finishCheck = resolve; checking(); }) });
    const fetched = [];
    const userFetch = await userFetchOver(broker, async (url) => { fetched.push(url); return new Response("{}"); });
    const call = userFetch({ audience: FIXTURE_RESOURCE }, URL_);
    await inCheck;
    const store = createMemoryIdentityTokenStopStore();
    await store.setStop({ stopped: true });
    const { watcher } = await watcherFor(store);
    await watcher.poll();
    finishCheck();
    await assert.rejects(call, code(STOPPED));
    assert.deepEqual(fetched, []);
    watcher.stop();
});

test("ES-07 userFetch refuses while stopped and sends nothing: the broker's start check and the dispatch check", async () => {
    const { identityTokenStoppedError } = await loadStop();
    await drained();
    // The broker refuses at the start of getToken.
    const ctx = await setup();
    ctx.store.getStop = async () => ({ stopped: true, generation: 1 });
    const fetched = [];
    const fakeFetch = async (url) => { fetched.push(url); return new Response("{}"); };
    const viaBroker = await userFetchOver(ctx.broker, fakeFetch);
    const err = await viaBroker({ audience: FIXTURE_RESOURCE }, URL_).then(() => null, (e) => e);
    assert.equal(err?.code, STOPPED);
    assert.match(err.message, /nothing was sent/);
    assert.equal(ctx.store.requests.size, 0, "no approval is asked for");
    assert.equal(ctx.allEvents.length, 0);

    // The dispatch check refuses (the catalog store answers the stop from the same query as the revoke check).
    const checked = liveBroker({ assertCurrent: async () => { throw identityTokenStoppedError(); } });
    await assert.rejects((await userFetchOver(checked, fakeFetch))({ audience: FIXTURE_RESOURCE }, URL_), code(STOPPED));
    assert.deepEqual(fetched, []);
});

test("ES-08 broker getToken refuses while stopped, a stored token included; an unreadable flag refuses too", async () => {
    const ctx = await setup();
    await ctx.store.putStoredToken({ rootSessionId: BROKER_TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER,
        envelope: await ctx.seal("cache", STORED), expiresAt: ctx.now() + 3_600_000 });
    let state = { stopped: true, generation: 1 };
    ctx.store.getStop = async () => state;
    await assert.rejects(ctx.broker.getToken(REQ), code(STOPPED));
    assert.deepEqual(ctx.store.served, [], "the stored token is not served");

    ctx.store.getStop = async () => { throw new Error("db-canary down"); };
    const err = await ctx.broker.getToken(REQ).then(() => null, (e) => e);
    assert.equal(err?.code, "IDENTITY_TOKEN_STORE_UNAVAILABLE");
    assert.ok(!String(err.message).includes("canary"));

    // Resumed: the same stored token is served again (the stop revoked nothing).
    state = { stopped: false, generation: 2 };
    ctx.store.getStop = async () => state;
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), STORED);
});

test("ES-09 a wait for the owner's answer ends when the stop appears; the late approval is not taken", async () => {
    const { identityTokenCallsInFlight } = await loadStop();
    await drained();
    let stopped = false;
    let registered = -1;
    const ctx = await setup({
        onSleep: async (c) => {
            if (stopped) return;
            registered = identityTokenCallsInFlight();
            await c.handOff(LATE, c.now() + 3_600_000);
            stopped = true;
        },
    });
    ctx.store.getStop = async () => ({ stopped, generation: stopped ? 1 : 0 });
    await assert.rejects(ctx.broker.getToken(REQ), code(STOPPED));
    assert.equal(registered, 1, "the wait is registered with the in-flight calls");
    assert.equal(ctx.store.handoffs.size, 1, "the approval that came after the stop is left untaken");
    assert.equal(ctx.store.tokens.size, 0);
    assert.equal(identityTokenCallsInFlight(), 0);
});

test("ES-10 the watcher rejects a pending broker wait at once, blocking and deferred", async () => {
    const { createMemoryIdentityTokenStopStore } = await loadStop();
    for (const extra of [{}, { deferApproval: true }]) {
        await drained();
        let entered;
        const waiting = new Promise((resolve) => { entered = resolve; });
        const ctx = await setup({ options: { sleep: () => { entered(); return new Promise(() => {}); } } });
        const store = createMemoryIdentityTokenStopStore();
        ctx.store.getStop = () => store.getStop();
        const call = ctx.broker.getToken({ ...REQ, ...extra, ...(extra.deferApproval ? { deferApprovalUntil: ctx.now() + 30_000 } : {}) });
        await waiting;
        await store.setStop({ stopped: true, by: ADA });
        const { watcher } = await watcherFor(store);
        await watcher.poll();
        await assert.rejects(call, code(STOPPED), JSON.stringify(extra));
        watcher.stop();
    }
});

test("ES-11 the broker's dispatch check passes the stop on as IDENTITY_TOKEN_STOPPED, not as a store failure", async () => {
    const { identityTokenStoppedError } = await loadStop();
    const ctx = await setup();
    const lease = { rootSessionId: BROKER_TREE, owner: OWNER, generation: 0, ownerGeneration: 0 };
    await ctx.broker.assertCurrent(lease);
    ctx.store.isCurrent = async () => { throw identityTokenStoppedError(); };
    await assert.rejects(ctx.broker.assertCurrent(lease), code(STOPPED));
    ctx.store.isCurrent = async () => { throw new Error("db down"); };
    await assert.rejects(ctx.broker.assertCurrent(lease), code("IDENTITY_TOKEN_STORE_UNAVAILABLE"));
});

test("ES-12 the management client reads and sets the stop through the catalog's token store, and fails closed without one", async () => {
    const { PilotSwarmManagementClient } = await loadMgmt();
    const { createMemoryIdentityTokenStopStore } = await loadStop();
    const store = createMemoryIdentityTokenStopStore();
    const client = Object.create(PilotSwarmManagementClient.prototype);
    client._started = true;
    client._catalog = { identityTokenStore: () => store };
    assert.equal((await client.getIdentityTokenStopState()).stopped, false);
    const set = await client.setIdentityTokenStopState({ stopped: true, reason: "incident", by: ADA });
    assert.deepEqual([set.stopped, set.generation, set.reason, set.changedBy], [true, 1, "incident", ADA]);
    assert.deepEqual(await client.getIdentityTokenStopState(), set);
    await assert.rejects(client.setIdentityTokenStopState({ stopped: "yes", by: ADA }), code("INVALID_REQUEST"));

    const bare = Object.create(PilotSwarmManagementClient.prototype);
    bare._started = true;
    bare._catalog = {};
    await assert.rejects(bare.getIdentityTokenStopState());
    await assert.rejects(bare.setIdentityTokenStopState({ stopped: true, by: ADA }));
});

test("ES-13 the stop is exported from the package root, and the web client's ops carry both admin operations", async () => {
    const root = await import("../../dist/index.js");
    for (const name of ["IDENTITY_TOKEN_STOPPED", "IDENTITY_TOKEN_STOP_POLL_MS_ENV", "createMemoryIdentityTokenStopStore", "startIdentityTokenStopWatcher", "identityTokenStoppedError"]) {
        assert.ok(root[name] !== undefined, name);
    }
    const { GENERATED_OP_NAMES, createManagementOps } = await import("../../dist/web/generated-op-methods.js");
    const calls = [];
    const ops = createManagementOps(async (name, params) => { calls.push([name, params]); return "ok"; });
    for (const name of ["getIdentityTokenStop", "setIdentityTokenStop"]) assert.ok(GENERATED_OP_NAMES.includes(name), name);
    await ops.setIdentityTokenStop({ stopped: true, reason: "incident" });
    await ops.getIdentityTokenStop();
    assert.deepEqual(calls, [["setIdentityTokenStop", { stopped: true, reason: "incident" }], ["getIdentityTokenStop", {}]]);
});

// ── STOP-READER: stop support is mandatory for live delegation ──

const UNREADABLE = "IDENTITY_TOKEN_STORE_UNAVAILABLE";
const RUNNING = async () => ({ stopped: false, generation: 0 });
const STORE_CALLS = ["getStoredToken", "takeHandoff", "createRequest", "putStoredToken", "findOpenRequest", "markStoredTokenServed"];

/** Count the store calls that read, take, ask for or write a credential. */
function countStore(store) {
    const counts = {};
    for (const name of STORE_CALLS) {
        const original = store[name].bind(store);
        counts[name] = 0;
        store[name] = async (...args) => { counts[name] += 1; return original(...args); };
    }
    return counts;
}
const NO_CALLS = Object.freeze(Object.fromEntries(STORE_CALLS.map((name) => [name, 0])));

/** A broker over a store that holds a live stored token for the tree. */
async function warmBroker() {
    const ctx = await setup();
    await ctx.store.putStoredToken({ rootSessionId: BROKER_TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER,
        envelope: await ctx.seal("cache", STORED), expiresAt: ctx.now() + 3_600_000 });
    return ctx;
}

/** getToken and userFetch over `ctx` both refuse with `expected`; nothing is read, taken, asked, opened or sent. */
async function assertServesNothing(ctx, label, expected = UNREADABLE) {
    const counts = countStore(ctx.store);
    for (const extra of [{}, { deferApproval: true, deferApprovalUntil: ctx.now() + 30_000 }]) {
        resetFixtureVault();
        const err = await ctx.broker.getToken({ ...REQ, ...extra }).then(() => null, (e) => e);
        assert.equal(err?.code, expected, `${label} ${JSON.stringify(extra)}: ${err?.code}`);
        assert.ok(!/canary|CANARY/.test(String(err.message)), label);
        assert.ok(!fixtureVault.calls.includes("unwrapkey"), `${label}: the stored token was not opened`);
    }
    const fetched = [];
    const userFetch = await userFetchOver(ctx.broker, async (url) => { fetched.push(url); return new Response("{}"); });
    const err = await userFetch({ audience: FIXTURE_RESOURCE }, URL_).then(() => null, (e) => e);
    assert.equal(err?.code, expected, `${label} via userFetch`);
    assert.deepEqual(fetched, [], `${label}: nothing was sent`);
    assert.deepEqual(counts, NO_CALLS, `${label}: no stored token read, handoff taken, request asked or token written`);
    assert.deepEqual(ctx.store.served, [], `${label}: the stored token was not served`);
    assert.equal(ctx.store.requests.size, 0, `${label}: no approval is asked for`);
    assert.equal(ctx.allEvents.length, 0, label);
}

test("ES-14 a token store without the stop flag serves nothing: no stored token, handoff, request or vault use, nothing sent", async () => {
    await drained();
    const ctx = await warmBroker();
    delete ctx.store.getStop;
    await assertServesNothing(ctx, "no stop reader");
});

test("ES-15 a missing stop row and a rejected read refuse alike, without the cause", async () => {
    await drained();
    const failures = {
        "row missing": async () => { throw new Error("The identity token stop row is missing."); },
        "read rejected": () => Promise.reject(new Error("relation identity_token_stop at db-canary.internal refused")),
    };
    for (const [label, getStop] of Object.entries(failures)) {
        const ctx = await warmBroker();
        ctx.store.getStop = getStop;
        await assertServesNothing(ctx, label);
    }
});

test("ES-16 a wait for the owner's answer refuses once the store cannot read the stop; the late approval is not taken", async () => {
    for (const extra of [{}, { deferApproval: true }]) {
        await drained();
        let dropped = false;
        const ctx = await setup({
            onSleep: async (c) => {
                if (dropped) return;
                await c.handOff(LATE, c.now() + 3_600_000);
                delete c.store.getStop;
                dropped = true;
            },
        });
        ctx.store.getStop = RUNNING;
        const call = ctx.broker.getToken({ ...REQ, ...extra, ...(extra.deferApproval ? { deferApprovalUntil: ctx.now() + 30_000 } : {}) });
        await assert.rejects(call, code(UNREADABLE), JSON.stringify(extra));
        assert.equal(dropped, true, "the wait polled");
        assert.equal(ctx.store.handoffs.size, 1, "the approval is left untaken");
        assert.equal(ctx.store.tokens.size, 0, "nothing was stored");
    }
});

test("ES-17 an answered silent renewal is not taken when the store cannot read the stop", async () => {
    const ctx = await setup();
    ctx.store.getStop = RUNNING;
    await ctx.store.putStoredToken({ rootSessionId: BROKER_TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER,
        envelope: await ctx.seal("cache", STORED), expiresAt: ctx.now() + 2 * 60_000 });
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), STORED, "positive control: served while the stop is readable");
    assert.equal(ctx.events.at(-1)?.data.kind, "renewal");
    await ctx.handOff(LATE, ctx.now() + 3_600_000);
    delete ctx.store.getStop;
    const counts = countStore(ctx.store);
    await assert.rejects(ctx.broker.getToken(REQ), code(UNREADABLE));
    assert.equal(ctx.store.handoffs.size, 1, "the renewal's answer is left untaken");
    assert.deepEqual(counts, NO_CALLS);
});

test("ES-18 the dispatch check refuses a store without the stop flag", async () => {
    const ctx = await setup();
    const lease = { rootSessionId: BROKER_TREE, owner: OWNER, generation: 0, ownerGeneration: 0 };
    ctx.store.getStop = RUNNING;
    await ctx.broker.assertCurrent(lease);
    delete ctx.store.getStop;
    await assert.rejects(ctx.broker.assertCurrent(lease), code(UNREADABLE));
});

test("ES-19 a worker whose token store cannot read the stop enables no delegation, logs one line and starts no watcher", async () => {
    const stop = await loadStop();
    const { identityDelegationStopSupport, createMemoryIdentityTokenStopStore } = stop;
    assert.equal(typeof identityDelegationStopSupport, "function", "the worker's stop-support decision is exported");
    const delegation = Object.freeze({ delegate: () => {} });
    const LINE = "[identity] user-token delegation not enabled: IDENTITY_TOKEN_STOP_UNAVAILABLE";
    const refused = [
        ["no stop reader", { identityTokenStore: () => ({ getStoredToken: async () => null }) }],
        ["the store lookup throws", { identityTokenStore: () => { throw new Error("db-canary.internal"); } }],
        ["no token store", {}],
        ["no catalog", null],
    ];
    for (const [label, catalog] of refused) {
        const lines = [];
        assert.deepEqual(identityDelegationStopSupport(delegation, catalog, (l) => lines.push(l)), { delegation: null, stopStore: null }, label);
        assert.deepEqual(lines, [LINE], label);
    }
    const store = createMemoryIdentityTokenStopStore();
    const lines = [];
    const kept = identityDelegationStopSupport(delegation, { identityTokenStore: () => store }, (l) => lines.push(l));
    assert.equal(kept.delegation, delegation);
    assert.equal(kept.stopStore, store);
    // Delegation not configured: nothing to refuse and nothing logged.
    assert.deepEqual(identityDelegationStopSupport(null, { identityTokenStore: () => ({}) }, (l) => lines.push(l)), { delegation: null, stopStore: null });
    assert.deepEqual(lines, []);

    // The worker takes its delegation (and so its tools and MCP relay) and its stop watcher's store from this decision.
    const worker = readFileSync(fileURLToPath(new URL("../../src/worker.ts", import.meta.url)), "utf8");
    assert.equal(worker.match(/identityDelegationStopSupport\(/g)?.length, 1);
    assert.match(worker, /this\._identityUserDelegation = stopSupport\.delegation;/);
    assert.match(worker, /store: stopSupport\.stopStore,/);
});

// ── STOP-ACTIVE: active as-me work ends when the stop cannot be verified, after a stop and resume, and inside store reads ──

const UNAVAILABLE = "IDENTITY_TOKEN_STOP_UNAVAILABLE";

/** `promise`, or a failure when it does not settle within `ms` (a poll that hangs fails the test instead of hanging it). */
async function bounded(promise, ms = 2_000) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms); });
    try {
        return await Promise.race([promise, late]);
    } finally {
        clearTimeout(timer);
    }
}

/** A userFetch request sent and still waiting for its answer. `settled` answers its error (or null). */
async function fetchInFlight() {
    let sent;
    const reached = new Promise((resolve) => { sent = resolve; });
    const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
        sent(init.signal);
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
    const userFetch = await userFetchOver(liveBroker(), fetchImpl);
    const settled = userFetch({ audience: FIXTURE_RESOURCE }, URL_).then(() => null, (e) => e);
    const signal = await reached;
    return { settled, signal };
}

/** The `skip`+1-th call of store[name] waits until finish(), then runs as usual. */
function blockCall(store, name, skip = 0) {
    const original = store[name].bind(store);
    let entered;
    let open;
    const enteredP = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { open = resolve; });
    let calls = 0;
    store[name] = async (...args) => {
        calls += 1;
        if (calls !== skip + 1) return original(...args);
        entered();
        await gate;
        return original(...args);
    };
    return { entered: enteredP, finish: () => open() };
}

test("ES-20 the unverified limit: PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS, three polls by default and at least one; each read is bounded", async () => {
    const { identityTokenStopUnverifiedMs, IDENTITY_TOKEN_STOP_UNVERIFIED_MS_ENV, createMemoryIdentityTokenStopStore } = await loadStop();
    const NAME = "PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS";
    assert.equal(IDENTITY_TOKEN_STOP_UNVERIFIED_MS_ENV, NAME);
    assert.equal(identityTokenStopUnverifiedMs({}, 15_000), 45_000);
    assert.equal(identityTokenStopUnverifiedMs({ [NAME]: "60000" }, 15_000), 60_000);
    assert.equal(identityTokenStopUnverifiedMs({ [NAME]: "500" }, 15_000), 15_000, "at least one poll");
    for (const bad of ["", "soon", "-5", "1.5"]) assert.equal(identityTokenStopUnverifiedMs({ [NAME]: bad }, 15_000), 45_000, bad);

    const store = createMemoryIdentityTokenStopStore();
    const a = await watcherFor(store, { pollMs: 2_000, env: {} });
    assert.deepEqual([a.watcher.pollMs, a.watcher.unverifiedMs, a.watcher.readTimeoutMs], [2_000, 6_000, 2_000]);
    a.watcher.stop();
    const b = await watcherFor(store, { env: { PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS: "30000", [NAME]: "120000" } });
    assert.deepEqual([b.watcher.pollMs, b.watcher.unverifiedMs, b.watcher.readTimeoutMs], [30_000, 120_000, 10_000]);
    b.watcher.stop();
    const c = await watcherFor(store, { env: {} });
    assert.deepEqual([c.watcher.pollMs, c.watcher.unverifiedMs, c.watcher.readTimeoutMs], [15_000, 45_000, 10_000]);
    c.watcher.stop();
});

test("ES-21 reads that fail or never answer past the limit end an active fake fetch with IDENTITY_TOKEN_STOP_UNAVAILABLE and close the relays; a good read resets the bound", async () => {
    const { trackIdentityTokenCall, identityTokenCallsInFlight } = await loadStop();
    await drained();
    let clock = 1_000_000;
    let mode = "fail";
    const store = {
        getStop: () => (mode === "ok" ? Promise.resolve({ stopped: false, generation: 0, lastStopGeneration: 0 })
            : mode === "hang" ? new Promise(() => {})
                : Promise.reject(new Error("relation identity_token_stop at db-canary.internal refused"))),
    };
    const { watcher, relays, lines } = await watcherFor(store, { pollMs: 1_000, readTimeoutMs: 5, now: () => clock });
    const unverified = (l) => l.includes("identity_token_stop_unverified");
    try {
        const first = await fetchInFlight();
        // Within the limit (3 s with a 1 s poll): logged, nothing aborted.
        clock += 1_000;
        await bounded(watcher.poll());
        mode = "hang";
        clock += 1_500;
        await bounded(watcher.poll());
        assert.equal(first.signal.aborted, false);
        assert.equal(relays.closed, 0);

        // Past the limit, with a read that never answers: the request ends, the relays close, one line says why.
        clock += 1_000;
        await bounded(watcher.poll());
        assert.equal(first.signal.aborted, true);
        const err = await first.settled;
        assert.equal(err?.code, UNAVAILABLE);
        assert.ok(!String(err.message).includes("CANARY"));
        assert.equal(relays.closed, 1);
        assert.equal(identityTokenCallsInFlight(), 0);
        assert.equal(lines.filter(unverified).length, 1);
        assert.ok(!lines.join("\n").includes("canary"), "the read's cause is not logged");

        // Still unverified: a call registered meanwhile is ended at the next poll; the transition is logged once.
        const late = new AbortController();
        trackIdentityTokenCall(late);
        mode = "fail";
        clock += 1_000;
        await bounded(watcher.poll());
        assert.equal(late.signal.reason?.code, UNAVAILABLE);
        assert.equal(lines.filter(unverified).length, 1);

        // A good read ends the unverified state and resets the bound.
        mode = "ok";
        clock += 1_000;
        await bounded(watcher.poll());
        assert.ok(lines.some((l) => l.includes("identity_token_stop_verified")));
        const second = await fetchInFlight();
        mode = "fail";
        clock += 2_500;
        await bounded(watcher.poll());
        assert.equal(second.signal.aborted, false, "2.5 s since the last good read");
        clock += 1_000;
        await bounded(watcher.poll());
        assert.equal(second.signal.aborted, true);
        assert.equal((await second.settled)?.code, UNAVAILABLE);
        assert.equal(lines.filter(unverified).length, 2);
    } finally {
        watcher.stop();
        await drained();
    }
});

test("ES-22 a stop and resume between two reads still ends an active fake fetch and closes the relays; a watcher started after an old stop aborts nothing", async () => {
    const { createMemoryIdentityTokenStopStore, trackIdentityTokenCall } = await loadStop();
    await drained();
    const store = createMemoryIdentityTokenStopStore();
    const { watcher, relays, lines } = await watcherFor(store);
    try {
        await watcher.poll(); // running, no stop yet
        const active = await fetchInFlight();
        await store.setStop({ stopped: true, by: ADA, reason: "incident 61" });
        await store.setStop({ stopped: false, by: ADA });
        const state = await store.getStop();
        assert.deepEqual([state.stopped, state.generation, state.lastStopGeneration], [false, 2, 1]);

        await watcher.poll(); // sees only the resumed state
        assert.equal(active.signal.aborted, true);
        assert.equal((await active.settled)?.code, STOPPED);
        assert.equal(relays.closed, 1);
        assert.ok(lines.some((l) => l.includes("identity_token_stop_applied")));
        await watcher.poll();
        assert.equal(relays.closed, 1, "the stop is applied once");
    } finally {
        watcher.stop();
        await drained();
    }

    // A worker that starts after that stop is over aborts nothing for it.
    const fresh = await watcherFor(store);
    const other = new AbortController();
    const release = trackIdentityTokenCall(other);
    try {
        await fresh.watcher.poll();
        await fresh.watcher.poll();
        assert.equal(other.signal.aborted, false);
        assert.equal(fresh.relays.closed, 0);
    } finally {
        release();
        fresh.watcher.stop();
        await drained();
    }
});

test("ES-23 a broker wait blocked inside a store read is aborted; what the read then returns is neither delivered nor stored (blocking and deferred)", async () => {
    const { abortIdentityTokenCalls, identityTokenCallsInFlight } = await loadStop();
    const cases = [
        { label: "blocking wait, handoff read", extra: {}, call: "takeHandoff", skip: 0, taken: true },
        { label: "deferred wait, handoff read", extra: { deferApproval: true }, call: "takeHandoff", skip: 0, taken: true },
        { label: "blocking wait, stop read", extra: {}, call: "getStop", skip: 1, taken: false },
    ];
    for (const { label, extra, call, skip, taken } of cases) {
        await drained();
        const ctx = await setup();
        const blocked = blockCall(ctx.store, call, skip);
        const settled = ctx.broker.getToken({ ...REQ, ...extra, ...(extra.deferApproval ? { deferApprovalUntil: ctx.now() + 30_000 } : {}) })
            .then(() => null, (e) => e);
        await bounded(blocked.entered);
        // The owner approves while the read is outstanding; then the stop watcher aborts the call.
        await ctx.handOff(LATE, ctx.now() + 3_600_000);
        assert.equal(identityTokenCallsInFlight(), 1, `${label}: the call is registered`);
        abortIdentityTokenCalls();
        blocked.finish();
        const err = await bounded(settled);
        assert.equal(err?.code, STOPPED, `${label}: ${err?.code}`);
        assert.ok(!String(err?.message).includes("CANARY"), label);
        assert.equal(ctx.store.handoffs.size, taken ? 0 : 1, `${label}: ${taken ? "the read took the approval" : "the approval is left untaken"}`);
        assert.equal(ctx.store.tokens.size, 0, `${label}: nothing was stored`);
        assert.equal(identityTokenCallsInFlight(), 0, label);
    }
});

test("ES-24 a renewal answer taken by a read the stop interrupted is neither delivered nor stored, and the call does not fall back to the stored token", async () => {
    const { abortIdentityTokenCalls } = await loadStop();
    await drained();
    const ctx = await setup();
    await ctx.store.putStoredToken({ rootSessionId: BROKER_TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER,
        envelope: await ctx.seal("cache", STORED), expiresAt: ctx.now() + 2 * 60_000 });
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), STORED, "positive control: served, and a renewal asked");
    assert.equal(ctx.events.at(-1)?.data.kind, "renewal");
    await ctx.handOff(LATE, ctx.now() + 3_600_000);
    const storedBefore = JSON.stringify([...ctx.store.tokens.values()].map((r) => r.envelope));
    const served = ctx.store.served.length;

    const blocked = blockCall(ctx.store, "takeHandoff");
    const settled = ctx.broker.getToken(REQ).then(() => null, (e) => e);
    await bounded(blocked.entered);
    abortIdentityTokenCalls();
    blocked.finish();
    const err = await bounded(settled);
    assert.equal(err?.code, STOPPED, String(err?.code));
    assert.equal(ctx.store.handoffs.size, 0, "the renewal's answer was taken by the read");
    assert.equal(JSON.stringify([...ctx.store.tokens.values()].map((r) => r.envelope)), storedBefore, "the late renewal was not stored");
    assert.equal(ctx.store.served.length, served, "the stored token was not served instead");
    await drained();
});

test("ES-25 a stored-token read the watcher interrupted serves nothing; the abort's reason is the answer (stopped or unavailable)", async () => {
    const { abortIdentityTokenCalls } = await loadStop();
    for (const [reason, expected] of [[undefined, STOPPED], ["unavailable", UNAVAILABLE]]) {
        await drained();
        const ctx = await warmBroker();
        resetFixtureVault();
        const blocked = blockCall(ctx.store, "getStoredToken");
        const settled = ctx.broker.getToken(REQ).then(() => null, (e) => e);
        await bounded(blocked.entered);
        abortIdentityTokenCalls(reason);
        blocked.finish();
        const err = await bounded(settled);
        assert.equal(err?.code, expected, `${reason}: ${err?.code}`);
        assert.deepEqual(ctx.store.served, [], `${reason}: the stored token was not served`);
        assert.ok(!fixtureVault.calls.includes("unwrapkey"), `${reason}: the stored token was not opened`);
    }
    await drained();
});

test("ES-26 the flag keeps the generation of the last stop: a stop sets it, a resume keeps it", async () => {
    const { createMemoryIdentityTokenStopStore } = await loadStop();
    const store = createMemoryIdentityTokenStopStore();
    assert.equal((await store.getStop()).lastStopGeneration, 0);
    assert.equal((await store.setStop({ stopped: true, by: ADA })).lastStopGeneration, 1);
    assert.deepEqual(await store.setStop({ stopped: false, by: ADA }).then((s) => [s.generation, s.lastStopGeneration]), [2, 1]);
    assert.deepEqual(await store.setStop({ stopped: false, by: ADA }).then((s) => [s.generation, s.lastStopGeneration]), [3, 1]);
    assert.deepEqual(await store.setStop({ stopped: true, by: ADA }).then((s) => [s.generation, s.lastStopGeneration]), [4, 4]);
    assert.equal(store.state.lastStopGeneration, 4);
    assert.equal(createMemoryIdentityTokenStopStore({ generation: 7, lastStopGeneration: 5 }).state.lastStopGeneration, 5);
    assert.equal(createMemoryIdentityTokenStopStore({ stopped: true, generation: 7 }).state.lastStopGeneration, 7);
});
