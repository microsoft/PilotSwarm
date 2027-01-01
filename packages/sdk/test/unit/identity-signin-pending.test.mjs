/**
 * Identity sessions — non-blocking sign-in (deferApproval).
 *
 * A call that needs the owner's sign-in returns at once with IDENTITY_SIGNIN_PENDING, the request id, its expiry and
 * the approval link. The request stays open for hours. When the owner approves later, the next call takes the handoff
 * and later calls use the stored token. An expired request is replaced by a new one.
 *
 * Run: node --test test/unit/identity-signin-pending.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { setup, BROKER_TREE } from "../support/identity-token-broker-fixture.mjs";
import { fixtureKeyProviderEnv, FIXTURE_RESOURCE_KEY } from "../support/identity-token-fixture.mjs";

const loadBroker = () => import("../../dist/identity-token-broker.js");

const jwt = (marker) => [
    Buffer.from(JSON.stringify({ typ: "JWT", alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify({ scp: "code.read items.read" })).toString("base64url"),
    marker,
].join(".");
const TOKEN = jwt("pending-approval-token");
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const REQ = Object.freeze({
    sessionId: "child-1", rootSessionId: BROKER_TREE, owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY,
    action: "list IcM tools", agent: "generic", deferApproval: true,
});
const PORTAL = "https://portal.example.test";
const HOUR = 60 * 60_000;

async function deferred(extra = {}) {
    const onApprovalWaiting = [];
    const ctx = await setup({
        ...extra,
        options: {
            env: { ...fixtureKeyProviderEnv(), PILOTSWARM_PORTAL_URL: PORTAL },
            onApprovalWaiting: (id) => onApprovalWaiting.push(id),
            ...extra.options,
        },
    });
    ctx.onApprovalWaiting = onApprovalWaiting;
    return ctx;
}

const pending = (err) => err?.code === "IDENTITY_SIGNIN_PENDING";

test("a deferred call returns IDENTITY_SIGNIN_PENDING at once, with the link, the request id and an expiry hours away", async () => {
    const { IDENTITY_SIGNIN_PENDING, IDENTITY_TOKEN_PENDING_TTL_MS } = await loadBroker();
    assert.equal(IDENTITY_SIGNIN_PENDING, "IDENTITY_SIGNIN_PENDING");
    assert.equal(IDENTITY_TOKEN_PENDING_TTL_MS, 12 * HOUR);
    const ctx = await deferred();
    const start = ctx.now();
    const err = await ctx.broker.getToken(REQ).then(() => null, (e) => e);
    assert.ok(pending(err), `got ${err?.code}`);
    assert.equal(ctx.now(), start, "no wait: the clock did not move");
    assert.equal(ctx.store.requests.size, 1);
    const [request] = ctx.store.requests.values();
    assert.equal(request.kind, "approval");
    assert.equal(request.expiresAt, start + 12 * HOUR);
    assert.equal(err.requestId, request.requestId);
    assert.equal(err.expiresAt, request.expiresAt);
    assert.equal(err.approvalUrl, `${PORTAL}/?session=${BROKER_TREE}`);
    assert.match(err.message, /sign-in/i);
    assert.ok(err.message.includes(err.approvalUrl), "the link is in the message");
    assert.equal(ctx.events.length, 1, "one approval event");
    assert.equal(ctx.events[0].data.expiresAt, request.expiresAt);
    assert.deepEqual(ctx.onApprovalWaiting, [], "the turn is not ended");
});

test("a repeat while pending returns the same request and posts no new event", async () => {
    const ctx = await deferred();
    const first = await ctx.broker.getToken(REQ).catch((e) => e);
    ctx.advance(3 * HOUR);
    const second = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(first) && pending(second));
    assert.equal(second.requestId, first.requestId);
    assert.equal(second.expiresAt, first.expiresAt);
    assert.equal(ctx.store.requests.size, 1);
    assert.equal(ctx.events.length, 1);
});

test("approval hours later: the next call takes the handoff, and later calls use the stored token with no prompt", async () => {
    const ctx = await deferred();
    const first = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(first));
    ctx.advance(5 * HOUR);
    const request = await ctx.handOff(TOKEN, ctx.now() + 75 * 60_000);
    assert.equal(request.requestId, first.requestId);
    ctx.advance(10 * 60_000);
    const out = await ctx.broker.getToken(REQ);
    assert.equal(out.token.reveal(), TOKEN);
    assert.equal(ctx.store.handoffs.size, 0, "the handoff is single use");
    assert.equal(ctx.store.tokens.size, 1, "stored");
    ctx.advance(30 * 60_000);
    const again = await ctx.broker.getToken(REQ);
    assert.equal(again.token.reveal(), TOKEN);
    assert.equal(ctx.events.length, 1, "no new prompt");
    assert.equal(ctx.store.requests.size, 1);
});

test("a denial is reported once as denied; the next call asks again", async () => {
    const ctx = await deferred();
    const first = await ctx.broker.getToken(REQ).catch((e) => e);
    ctx.store.putHandoff(first.requestId, { status: "denied", expiresAt: first.expiresAt, generation: 0, ownerGeneration: 0 });
    await assert.rejects(() => ctx.broker.getToken(REQ), (e) => e?.code === "IDENTITY_TOKEN_APPROVAL_DENIED");
    const next = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(next));
    assert.notEqual(next.requestId, first.requestId);
});

test("an expired pending request is replaced by a new one with a new link expiry", async () => {
    const ctx = await deferred();
    const first = await ctx.broker.getToken(REQ).catch((e) => e);
    ctx.advance(12 * HOUR + 1);
    const second = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(second));
    assert.notEqual(second.requestId, first.requestId);
    assert.equal(second.expiresAt, ctx.now() + 12 * HOUR);
    assert.equal(ctx.events.length, 2);
});

test("an approval whose handoff expired before any call is replaced by a new request", async () => {
    const ctx = await deferred();
    const first = await ctx.broker.getToken(REQ).catch((e) => e);
    await ctx.handOff(TOKEN, ctx.now() + 75 * 60_000);
    // The portal keeps a handoff only until the token's stored lifetime ends.
    const handoff = ctx.store.handoffs.get(first.requestId);
    handoff.expiresAt = ctx.now() + 70 * 60_000;
    ctx.advance(2 * HOUR);
    const second = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(second));
    assert.notEqual(second.requestId, first.requestId);
});

test("an expired stored token in deferred mode returns pending at once instead of waiting", async () => {
    const ctx = await deferred();
    await ctx.broker.getToken(REQ).catch((e) => e);
    await ctx.handOff(TOKEN, ctx.now() + 75 * 60_000);
    assert.equal((await ctx.broker.getToken(REQ)).token.reveal(), TOKEN);
    ctx.advance(2 * HOUR);
    const start = ctx.now();
    const err = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(err), `got ${err?.code}`);
    assert.equal(ctx.now(), start);
    assert.equal(ctx.store.tokens.size, 0, "the expired token was dropped");
});

test("a revoke ends a pending request: the next call makes a new one", async () => {
    const ctx = await deferred();
    const first = await ctx.broker.getToken(REQ).catch((e) => e);
    ctx.store.bump(BROKER_TREE);
    const second = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(second));
    assert.notEqual(second.requestId, first.requestId);
});

test("without deferApproval the call still waits and times out as before", async () => {
    const ctx = await deferred({ options: { approvalTimeoutMs: 3_000 } });
    const { deferApproval: _ignored, ...blocking } = REQ;
    await assert.rejects(() => ctx.broker.getToken(blocking), (e) => e?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    assert.ok(ctx.now() > Date.parse("2026-12-03T17:00:00Z"), "it waited");
});

test("with no portal link configured the pending result still says where to approve", async () => {
    const ctx = await setup({ options: { env: fixtureKeyProviderEnv() } });
    const err = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(err));
    assert.equal(err.approvalUrl, undefined);
    assert.match(err.message, /portal/i);
});

// A relayed MCP server's first request may wait until a deadline for the owner's answer, so the server's tools load
// in the same turn (the runtime waits for tools/list up to the server's MCP timeout).
const denial = (request) => ({ status: "denied", expiresAt: request.expiresAt, generation: 0, ownerGeneration: 0 });

test("with a wait, an approval during it returns the token in the same call, with one prompt", async () => {
    let approved = false;
    const ctx = await deferred({ onSleep: async (c) => {
        if (!approved && c.store.requests.size === 1) { approved = true; await c.handOff(TOKEN, c.now() + 75 * 60_000); }
    } });
    const start = ctx.now();
    const out = await ctx.broker.getToken({ ...REQ, deferApprovalUntil: start + 45_000 });
    assert.equal(out.token.reveal(), TOKEN);
    assert.ok(ctx.now() - start <= 45_000, "within the wait");
    assert.equal(ctx.events.length, 1, "one prompt");
    assert.equal(ctx.store.tokens.size, 1, "stored for later calls");
});

test("with a wait and no answer, the call answers pending at the deadline; a repeat keeps the same request", async () => {
    const ctx = await deferred();
    const start = ctx.now();
    const first = await ctx.broker.getToken({ ...REQ, deferApprovalUntil: start + 45_000 }).catch((e) => e);
    assert.ok(pending(first), `got ${first?.code}`);
    assert.equal(ctx.now() - start, 45_000);
    const second = await ctx.broker.getToken({ ...REQ, deferApprovalUntil: ctx.now() + 45_000 }).catch((e) => e);
    assert.ok(pending(second));
    assert.equal(second.requestId, first.requestId);
    assert.equal(ctx.events.length, 1);
});

test("the deadline is absolute: time spent before the broker counts, and it is capped 50 s after the call starts", async () => {
    const { IDENTITY_DEFER_APPROVAL_MAX_WAIT_MS } = await loadBroker();
    assert.equal(IDENTITY_DEFER_APPROVAL_MAX_WAIT_MS, 50_000);
    const ctx = await deferred();
    let start = ctx.now();
    const until = start + 45_000;
    ctx.advance(30_000);
    assert.ok(pending(await ctx.broker.getToken({ ...REQ, deferApprovalUntil: until }).catch((e) => e)));
    assert.equal(ctx.now(), until, "pending at the deadline set before the call");
    start = ctx.now();
    assert.ok(pending(await ctx.broker.getToken({ ...REQ, deferApprovalUntil: start + 10 * 60_000 }).catch((e) => e)));
    assert.equal(ctx.now() - start, IDENTITY_DEFER_APPROVAL_MAX_WAIT_MS);
    for (const none of [start, start - 5, Number.NaN, String(start + 45_000), undefined]) {
        start = ctx.now();
        assert.ok(pending(await ctx.broker.getToken({ ...REQ, deferApprovalUntil: none }).catch((e) => e)));
        assert.equal(ctx.now(), start, `no wait for ${String(none)}`);
    }
});

test("an approval whose store read ends after the deadline answers pending on time and is kept for the next call", async () => {
    let approved = false;
    const ctx = await deferred({ onSleep: async (c) => {
        if (!approved && c.store.requests.size === 1) { approved = true; await c.handOff(TOKEN, c.now() + 75 * 60_000); }
    } });
    const take = ctx.store.takeHandoff.bind(ctx.store);
    // A slow read: it starts before the deadline and returns after it.
    ctx.store.takeHandoff = async (id, nowMs) => { const h = await take(id, nowMs); if (h) ctx.advance(60_000); return h; };
    const start = ctx.now();
    const err = await ctx.broker.getToken({ ...REQ, deferApprovalUntil: start + 45_000 }).catch((e) => e);
    assert.ok(pending(err), `a late approval must answer pending, got ${err?.code ?? "a token"}`);
    assert.equal(ctx.store.tokens.size, 1, "the approval is kept as the stored grant");
    const next = await ctx.broker.getToken(REQ);
    assert.equal(next.token.reveal(), TOKEN, "the next call uses it with no new prompt");
    assert.equal(ctx.events.length, 1);
});

test("a wait that ends during a slow store read answers pending; an approval after it is taken by the next call", async () => {
    const ctx = await deferred();
    const take = ctx.store.takeHandoff.bind(ctx.store);
    let slow = true;
    // The read overlaps the deadline (and the server's MCP timeout behind it).
    ctx.store.takeHandoff = async (id, nowMs) => { const h = await take(id, nowMs); if (slow) ctx.advance(60_000); return h; };
    const start = ctx.now();
    const err = await ctx.broker.getToken({ ...REQ, deferApprovalUntil: start + 45_000 }).catch((e) => e);
    assert.ok(pending(err), `got ${err?.code ?? "a token"}`);
    slow = false;
    const request = await ctx.handOff(TOKEN, ctx.now() + 75 * 60_000);
    assert.equal(request.requestId, err.requestId, "the owner answers the same request");
    const next = await ctx.broker.getToken(REQ);
    assert.equal(next.token.reveal(), TOKEN, "the late approval is not lost");
    assert.equal(ctx.events.length, 1, "no new prompt");
});

test("a denial during the wait is reported as denied", async () => {
    let answered = false;
    const ctx = await deferred({ onSleep: async (c) => {
        const [request] = c.store.requests.values();
        if (!answered && request) { answered = true; c.store.putHandoff(request.requestId, denial(request)); }
    } });
    await assert.rejects(() => ctx.broker.getToken({ ...REQ, deferApprovalUntil: ctx.now() + 45_000 }), (e) => e?.code === "IDENTITY_TOKEN_APPROVAL_DENIED");
});

test("two waiters on one request and one denial: both report denied, neither keeps waiting or gets a token", async () => {
    let answered = false;
    const ctx = await deferred({ onSleep: async (c) => {
        const [request] = c.store.requests.values();
        if (!answered && request) { answered = true; c.store.putHandoff(request.requestId, denial(request)); }
    } });
    const until = ctx.now() + 45_000;
    assert.ok(pending(await ctx.broker.getToken(REQ).catch((e) => e)), "the request is open before the two waiters");
    answered = false;
    const start = ctx.now();
    const results = await Promise.all([1, 2].map(() => ctx.broker.getToken({ ...REQ, deferApprovalUntil: until }).then(() => "token", (e) => e?.code)));
    assert.deepEqual(results, ["IDENTITY_TOKEN_APPROVAL_DENIED", "IDENTITY_TOKEN_APPROVAL_DENIED"]);
    assert.ok(ctx.now() - start < 45_000, "neither waited to the deadline");
    assert.equal(ctx.store.requests.size, 1, "one request");
    assert.equal(ctx.store.tokens.size, 0);
});

test("a waiter whose request was answered elsewhere stops at once with pending and gets no token", async () => {
    let answered = false;
    const ctx = await deferred({ onSleep: async (c) => {
        if (!answered && c.store.requests.size === 1) {
            answered = true;
            const request = await c.handOff(TOKEN, c.now() + 75 * 60_000);
            await c.store.takeHandoff(request.requestId, c.now()); // another worker's waiter took the answer
        }
    } });
    const start = ctx.now();
    const err = await ctx.broker.getToken({ ...REQ, deferApprovalUntil: start + 45_000 }).catch((e) => e);
    assert.ok(pending(err), `got ${err?.code ?? "a token"}`);
    assert.ok(ctx.now() - start < 45_000, "it stopped before the deadline");
    assert.equal(ctx.store.tokens.size, 0);
});

// The deadline settles the call by itself, even while a store read is outstanding, and the first read of an open
// request follows the same deadline and denial rules as the later reads.
const flush = async (turns = 30) => { for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve)); };

function manualTimers(ctx) {
    const timers = [];
    return {
        setTimer: (ms, fn) => { const t = { at: ctx().now() + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
        fireDue: () => { for (const t of timers) if (t.live && t.at <= ctx().now()) { t.live = false; t.fn(); } },
    };
}

test("a slow first read of an open request answers pending at the deadline while the read is outstanding; its late approval is kept", async () => {
    let ctxRef;
    const timers = manualTimers(() => ctxRef);
    const ctx = ctxRef = await deferred({ options: { setTimer: timers.setTimer } });
    const opened = await ctx.broker.getToken(REQ).catch((e) => e);
    assert.ok(pending(opened));
    await ctx.handOff(TOKEN, ctx.now() + 75 * 60_000);
    const take = ctx.store.takeHandoff.bind(ctx.store);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reads = 0;
    ctx.store.takeHandoff = async (id, nowMs) => { reads += 1; if (reads === 1) await gate; return take(id, nowMs); };
    const start = ctx.now();
    const until = start + 45_000;
    let settled = null;
    ctx.broker.getToken({ ...REQ, deferApprovalUntil: until })
        .then(() => { settled = { at: ctx.now(), code: "token" }; }, (e) => { settled = { at: ctx.now(), code: e?.code }; });
    await flush();
    assert.equal(settled, null, "still waiting before the deadline");
    ctx.advance(45_000);
    timers.fireDue();
    await flush();
    assert.deepEqual(settled, { at: until, code: "IDENTITY_SIGNIN_PENDING" }, "pending is delivered at the deadline");
    assert.equal(reads, 1, "the store read is still outstanding");
    release();
    await flush();
    assert.deepEqual(settled, { at: until, code: "IDENTITY_SIGNIN_PENDING" }, "the late approval is not delivered to the expired call");
    assert.equal(ctx.store.tokens.size, 1, "the late approval is kept as the stored grant");
    const next = await ctx.broker.getToken(REQ);
    assert.equal(next.token.reveal(), TOKEN);
    assert.equal(ctx.events.length, 1, "no new prompt");
});

test("a first read that takes a denial stops a same-broker waiter on that request as denied", async () => {
    let waiterStarted = false;
    let second = null;
    const ctx = await deferred({ onSleep: async (c) => {
        if (waiterStarted || second) return;
        waiterStarted = true;
        const [request] = c.store.requests.values();
        c.store.putHandoff(request.requestId, denial(request));
        second = await c.broker.getToken({ ...REQ, deferApprovalUntil: c.now() + 45_000 }).then(() => "token", (e) => e?.code);
    } });
    assert.ok(pending(await ctx.broker.getToken(REQ).catch((e) => e)), "the request is open");
    const start = ctx.now();
    const first = await ctx.broker.getToken({ ...REQ, deferApprovalUntil: start + 45_000 }).then(() => "token", (e) => e?.code);
    assert.equal(second, "IDENTITY_TOKEN_APPROVAL_DENIED", "the first read took the denial");
    assert.equal(first, "IDENTITY_TOKEN_APPROVAL_DENIED", "the waiter sees it too");
    assert.ok(ctx.now() - start < 45_000);
    assert.equal(ctx.store.tokens.size, 0);
});

test("a token-cache read still outstanding at the deadline does not hold the call: pending at the deadline, a later approval is reusable", async () => {
    let ctxRef;
    const timers = manualTimers(() => ctxRef);
    const ctx = ctxRef = await deferred({ options: { setTimer: timers.setTimer } });
    const getStored = ctx.store.getStoredToken.bind(ctx.store);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reads = 0;
    ctx.store.getStoredToken = async (...args) => { reads += 1; if (reads === 1) await gate; return getStored(...args); };
    const start = ctx.now();
    const until = start + 45_000;
    let settled = null;
    ctx.broker.getToken({ ...REQ, deferApprovalUntil: until })
        .then(() => { settled = { at: ctx.now(), code: "token" }; }, (e) => { settled = { at: ctx.now(), code: e?.code }; });
    await flush();
    assert.equal(settled, null);
    ctx.advance(45_000);
    timers.fireDue();
    await flush();
    assert.deepEqual(settled, { at: until, code: "IDENTITY_SIGNIN_PENDING" }, "pending is delivered at the deadline while the cache read is outstanding");
    release();
    await flush();
    assert.equal(settled.code, "IDENTITY_SIGNIN_PENDING", "nothing is delivered to the expired call");
    assert.equal(ctx.store.requests.size, 1, "the approval request is still raised for the owner");
    await ctx.handOff(TOKEN, ctx.now() + 75 * 60_000);
    const next = await ctx.broker.getToken(REQ);
    assert.equal(next.token.reveal(), TOKEN, "the later approval is reusable");
    assert.equal(ctx.events.length, 1);
});
