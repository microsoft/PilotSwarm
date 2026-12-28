/**
 * Identity sessions — a resumed call whose stored delegated grant has expired.
 *
 * The real broker and the real userFetch run over the in-memory store with a fake clock; only the service (a fetch
 * spy) and the owner's answer (a handoff written as the portal writes it) are fakes. The rule: an expired stored grant
 * is dropped and the call then behaves exactly as in a tree that never had one. It asks the owner once, waits, and
 * sends once with the fresh credential after Allow; a denied, cancelled, aborted or unanswered request sends nothing.
 * No call ever sends with the stale credential or with any other credential.
 *
 * Run: node --test test/unit/identity-token-expiry-reapproval.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { memoryStore } from "../support/identity-token-broker-fixture.mjs";
import {
    createFixtureKeyProvider, fixtureKeyProviderEnv, resetFixtureVault,
    FIXTURE_RESOURCE, FIXTURE_RESOURCE_KEY, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCES_JSON, BEARER_CREDENTIAL,
} from "../support/identity-token-fixture.mjs";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const loadBroker = () => import("../../dist/identity-token-broker.js");
const loadCrypto = () => import("../../dist/identity-token-crypto.js");
const loadResources = () => import("../../dist/identity-token-resources.js");
const loadFetch = () => import("../../dist/identity-user-fetch.js");

const jwt = (marker) => [
    Buffer.from(JSON.stringify({ typ: "JWT", alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify({ scp: "items.read" })).toString("base64url"),
    marker,
].join(".");
const STALE = jwt("CANARY-stale-grant");
const FRESH = jwt("CANARY-fresh-grant");
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const TREE = "root-1";
const ASKING = "child-1";
const PORTAL = "https://portal.example.test";
const URL_ = `https://${FIXTURE_RESOURCE_HOST}/items/42`;
const REQ = Object.freeze({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/items/{id}", target: "items", readOnly: true } });
const PROMPT = "identity.token_approval_requested";

/**
 * One worker: the real broker over `store` (shared when a second worker is simulated), a fake clock starting at the
 * real time (userFetch checks token expiry against the real clock), and the real userFetch with a fetch spy.
 */
async function worker(shared = {}) {
    const { createIdentityTokenBroker } = await loadBroker();
    const { resolveIdentityTokenResources } = await loadResources();
    const { createIdentityUserFetch } = await loadFetch();
    const clock = shared.clock ?? { t: Date.now() };
    const store = shared.store ?? memoryStore();
    // As the PG store: a request that a revoke or cancel ended is gone, so a waiting call stops at once.
    store.getRequest ??= async (id) => {
        const request = store.requests.get(id);
        return request && request.generation === (store.generations.get(request.rootSessionId) ?? 0) ? request : null;
    };
    const events = shared.events ?? [];
    const sends = shared.sends ?? [];
    const keyProvider = shared.keyProvider ?? (resetFixtureVault(), createFixtureKeyProvider());
    const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON, PILOTSWARM_PORTAL_URL: PORTAL };
    const resources = resolveIdentityTokenResources(env);
    const w = { onSleep: shared.onSleep };
    const broker = createIdentityTokenBroker({
        store, keyProvider, resources, env,
        recordEvent: async (sessionId, event) => { events.push({ sessionId, ...event }); },
        now: () => clock.t,
        sleep: async (ms) => { clock.t += ms; await w.onSleep?.(); },
        pollMs: 1_000,
        approvalTimeoutMs: 3_000,
    });
    const userFetch = createIdentityUserFetch({
        broker,
        env,
        resolveIdentity: async (sessionId) => ({ mode: "user", rootSessionId: TREE, provider: OWNER.provider, subject: OWNER.subject, sessionId, identity: "user", binding: "owner-token-broker" }),
        fetch: async (url, init) => {
            sends.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
        },
        log: () => {},
    })({ durableSessionId: ASKING, toolName: "example_rest" });
    return Object.assign(w, { broker, userFetch, store, events, sends, keyProvider, clock, resources });
}

/** The owner's approval requests as the portal sees them (the asking session's copy). */
const prompts = (w) => w.events.filter((e) => e.eventType === PROMPT && e.sessionId === e.data.askingSessionId);
/** Sends with any credential other than the fresh grant: the stale one, none, or anything else. */
const fallbacks = (w) => w.sends.filter((s) => s.authorization !== `Bearer ${FRESH}`);

async function putExpiredGrant(w) {
    const { sealIdentityToken } = await loadCrypto();
    const { identityTokenTargetBinding } = await loadResources();
    const envelope = await sealIdentityToken(w.keyProvider, {
        purpose: "cache", rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, STALE, { ...BEARER_CREDENTIAL, target: identityTokenTargetBinding(w.resources[FIXTURE_RESOURCE_KEY]) });
    await w.store.putStoredToken({ rootSessionId: TREE, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope, expiresAt: w.clock.t - 1_000 });
}

/** The owner clicks Allow on request `requestId`: the portal's handoff, bound to that request. */
async function approve(w, requestId, token = FRESH) {
    const { sealIdentityToken, identityTokenHandoffBinding } = await loadCrypto();
    const request = w.store.requests.get(requestId);
    const tokenExpiresAt = w.clock.t + 75 * 60_000;
    const envelope = await sealIdentityToken(w.keyProvider, identityTokenHandoffBinding(request, tokenExpiresAt), token, BEARER_CREDENTIAL);
    w.store.putHandoff(requestId, {
        status: "approved", envelope, tokenExpiresAt, expiresAt: request.expiresAt, generation: request.generation, ownerGeneration: request.ownerGeneration,
    });
}

const caught = (p) => p.then(() => null, (e) => e);

/** The newest approval request, and the owner's answer to it while the call waits (once). */
const newest = (w) => [...w.store.requests.values()].at(-1);
function answerWhileWaiting(w, answer) {
    w.onSleep = async () => {
        w.onSleep = null;
        assert.equal(w.sends.length, 0, "nothing is sent before the owner answers");
        await answer(newest(w));
    };
}
const deny = (w) => async (request) => w.store.putHandoff(request.requestId,
    { status: "denied", expiresAt: request.expiresAt, generation: request.generation, ownerGeneration: request.ownerGeneration });

test("EXPIRY-01 a call with an expired grant drops it, asks once, waits, and the same call sends once with the fresh credential", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    let tokensWhileAsking;
    answerWhileWaiting(w, (request) => { tokensWhileAsking = w.store.tokens.size; return approve(w, request.requestId); });
    assert.equal((await w.userFetch(REQ, URL_)).status, 200, "the call that asked finishes: no second message is needed");
    assert.equal(tokensWhileAsking, 0, "the stale entry is discarded before the owner is asked");
    const asked = prompts(w);
    assert.equal(asked.length, 1, "exactly one approval request");
    assert.deepEqual([asked[0].data.kind, asked[0].data.resource, asked[0].data.rootSessionId, asked[0].data.askingSessionId],
        ["approval", FIXTURE_RESOURCE_KEY, TREE, ASKING], "a prompt, not a silent renewal");
    assert.deepEqual(w.sends.map((s) => s.authorization), [`Bearer ${FRESH}`]);
    // A later call uses the stored fresh grant: one more send, still no prompt.
    await w.userFetch(REQ, URL_);
    assert.equal(w.sends.length, 2);
    assert.equal(fallbacks(w).length, 0);
    assert.equal(prompts(w).length, 1);
});

test("EXPIRY-02 an expired grant and no grant at all give the same result for every answer of the owner", async () => {
    const answers = {
        allow: (w) => (request) => approve(w, request.requestId),
        deny,
        cancel: (w) => async () => { w.store.bump(TREE); },
        none: () => async () => {},
    };
    const outcome = async (answer, expired) => {
        const w = await worker();
        if (expired) await putExpiredGrant(w);
        const start = w.clock.t;
        answerWhileWaiting(w, answers[answer](w));
        const result = await w.userFetch(REQ, URL_).then((r) => r.status, (e) => e?.code);
        return {
            result, waited: w.clock.t - start, sends: w.sends, kinds: prompts(w).map((e) => e.data.kind),
            ttl: newest(w).expiresAt - start, tokens: w.store.tokens.size, waiting: [...w.store.waiting.keys()],
        };
    };
    const seen = {};
    for (const answer of Object.keys(answers)) {
        const expired = await outcome(answer, true);
        assert.deepEqual(expired, await outcome(answer, false), answer);
        seen[answer] = [expired.result, expired.sends.length, expired.waiting];
    }
    assert.deepEqual(seen, {
        allow: [200, 1, []],
        deny: ["IDENTITY_TOKEN_APPROVAL_DENIED", 0, []],
        cancel: ["IDENTITY_TOKEN_REVOKED", 0, []],
        none: ["IDENTITY_TOKEN_APPROVAL_TIMEOUT", 0, [ASKING]],
    });
});

test("EXPIRY-03 unanswered, the session waits on the owner; a later call, also on another worker, asks again and finishes", async () => {
    const a = await worker();
    await putExpiredGrant(a);
    assert.equal((await caught(a.userFetch(REQ, URL_)))?.code, "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const first = newest(a).requestId;
    // A fresh process (no in-memory broker state) over the same durable store.
    const b = await worker({ store: a.store, events: a.events, sends: a.sends, keyProvider: a.keyProvider, clock: a.clock });
    answerWhileWaiting(b, (request) => approve(b, request.requestId));
    assert.equal((await b.userFetch(REQ, URL_)).status, 200);
    assert.notEqual(newest(b).requestId, first);
    assert.equal(prompts(a).length, 2);
    assert.deepEqual(a.sends.map((s) => s.authorization), [`Bearer ${FRESH}`]);
});

test("EXPIRY-04 a grant another worker stored between the read and the cleanup of the expired one survives", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const [key, expired] = [...w.store.tokens][0];
    const newer = { ...expired, expiresAt: w.clock.t + 60 * 60_000 };
    const read = w.store.getStoredToken.bind(w.store);
    w.store.getStoredToken = async (...args) => {
        const row = await read(...args);
        w.store.tokens.set(key, newer);
        return row;
    };
    await caught(w.userFetch(REQ, URL_));
    assert.equal(w.store.tokens.get(key), newer);
});

test("EXPIRY-09 a used-up long-lived approval does not make an ordinary call pending: it asks, waits and finishes", async () => {
    const w = await worker();
    const pending = await caught(w.userFetch(REQ, URL_, { deferApproval: true }));
    assert.equal(pending?.code, "IDENTITY_SIGNIN_PENDING");
    await approve(w, pending.requestId);
    assert.equal((await w.userFetch(REQ, URL_)).status, 200, "the unused answer of the open request serves an ordinary call");
    assert.equal(prompts(w).length, 1);
    w.clock.t += 2 * 60 * 60_000;
    assert.ok(w.store.requests.get(pending.requestId).expiresAt > w.clock.t, "the answered request is still open");
    answerWhileWaiting({ ...w, sends: [], set onSleep(value) { w.onSleep = value; } }, (request) => approve(w, request.requestId));
    assert.equal((await w.userFetch(REQ, URL_)).status, 200);
    assert.equal(prompts(w).length, 2);
});

test("EXPIRY-05 a late Allow of a cancelled request is never used and nothing is sent", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    answerWhileWaiting(w, async () => { w.store.bump(TREE); });
    assert.equal((await caught(w.userFetch(REQ, URL_)))?.code, "IDENTITY_TOKEN_REVOKED");
    const cancelled = newest(w).requestId;
    await approve(w, cancelled);
    assert.ok(await caught(w.userFetch(REQ, URL_)), "the next call asks again; without an answer it is refused");
    assert.equal(w.sends.length, 0, "zero sends");
    assert.ok(w.store.handoffs.has(cancelled), "the cancelled request's answer was never taken");
    assert.equal(w.store.tokens.size, 0, "nothing stored from the cancelled request");
});

test("EXPIRY-06 a caller that aborts while the owner is asked sends nothing", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const ac = new AbortController();
    answerWhileWaiting(w, async (request) => { ac.abort(); await approve(w, request.requestId); });
    assert.ok(await caught(w.userFetch(REQ, URL_, { signal: ac.signal })), "refused");
    assert.equal(w.sends.length, 0);
    assert.equal(prompts(w).length, 1);
});

test("EXPIRY-07 deferred (an MCP call): revoking a pending request excludes its late approval; fresh approval and explicit retry send once", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const pending = await caught(w.userFetch(REQ, URL_, { deferApproval: true }));
    assert.equal(pending?.code, "IDENTITY_SIGNIN_PENDING");
    const cancelled = w.store.requests.get(pending.requestId);
    assert.ok(cancelled);
    assert.equal(prompts(w).length, 1);
    assert.equal(w.sends.length, 0);

    const ac = new AbortController();
    ac.abort();
    const aborted = await caught(w.userFetch(REQ, URL_, { signal: ac.signal }));
    assert.equal(aborted?.code, "IDENTITY_DELEGATED_REQUEST_FAILED", "the pre-aborted call is refused, not merely pending");
    assert.equal(w.sends.length, 0);
    assert.equal(prompts(w).length, 1, "aborting the call does not ask again");

    // Revoking the tree, not aborting the call above, invalidates the pending request.
    w.store.bump(TREE);
    const lateCredential = jwt("CANARY-cancelled-request");
    await approve(w, pending.requestId, lateCredential);
    assert.equal(w.sends.length, 0, "recording an approval does not initiate a request");
    // Revocation left no cached grant; explicitly ask for a new nonblocking approval.
    const fresh = await caught(w.userFetch(REQ, URL_, { deferApproval: true }));
    assert.equal(fresh?.code, "IDENTITY_SIGNIN_PENDING");
    assert.notEqual(fresh.requestId, pending.requestId, "a cancelled request cannot be reused");
    const replacement = w.store.requests.get(fresh.requestId);
    assert.ok(replacement.generation > cancelled.generation);
    assert.deepEqual(
        [replacement.rootSessionId, replacement.resource, replacement.owner.provider, replacement.owner.subject],
        [TREE, FIXTURE_RESOURCE_KEY, OWNER.provider, OWNER.subject],
        "the fresh request remains bound to the same tree, resource and owner",
    );
    assert.equal(prompts(w).length, 2, "one prompt for each distinct approval request");
    assert.equal(w.store.tokens.size, 0, "the cancelled request's credential was not cached");
    assert.ok(w.store.handoffs.has(pending.requestId), "the late cancelled handoff was not consumed");
    assert.equal(w.sends.length, 0);

    const stillPending = await caught(w.userFetch(REQ, URL_));
    assert.equal(stillPending?.code, "IDENTITY_SIGNIN_PENDING");
    assert.equal(stillPending.requestId, fresh.requestId);
    assert.equal(prompts(w).length, 2, "pending retries do not duplicate the fresh prompt");
    assert.equal(w.sends.length, 0);

    await approve(w, fresh.requestId);
    assert.equal(w.sends.length, 0, "fresh approval alone still sends nothing");
    const response = await w.userFetch(REQ, URL_);
    assert.equal(response.status, 200);
    assert.deepEqual(w.sends, [{ url: URL_, authorization: `Bearer ${FRESH}` }],
        "only the explicit retry sends, with neither the expired nor cancelled credential");
    assert.equal(fallbacks(w).length, 0);
    assert.equal(prompts(w).length, 2);
    assert.equal(w.store.handoffs.has(fresh.requestId), false, "fresh approval is consumed once");
});
