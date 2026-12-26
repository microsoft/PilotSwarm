/**
 * Identity sessions — a resumed call whose stored delegated grant has expired.
 *
 * The real broker and the real userFetch run over the in-memory store with a fake clock; only the service (a fetch
 * spy) and the owner's answer (a handoff written as the portal writes it) are fakes. On a resumed call with an expired
 * stored grant the broker drops the stale entry and asks the owner for approval once for the same tree, owner,
 * provider and resource; the call is refused as pending and nothing is sent. A repeat while the request is open asks
 * nothing new. After the owner approves, an explicit retry sends once with the fresh credential. A denied or cancelled
 * request stays blocked. No call ever sends with the stale credential or with any other credential.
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
    const events = shared.events ?? [];
    const sends = shared.sends ?? [];
    const keyProvider = shared.keyProvider ?? (resetFixtureVault(), createFixtureKeyProvider());
    const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON, PILOTSWARM_PORTAL_URL: PORTAL };
    const resources = resolveIdentityTokenResources(env);
    const broker = createIdentityTokenBroker({
        store, keyProvider, resources, env,
        recordEvent: async (sessionId, event) => { events.push({ sessionId, ...event }); },
        now: () => clock.t,
        sleep: async (ms) => { clock.t += ms; },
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
    return { broker, userFetch, store, events, sends, keyProvider, clock, resources };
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

test("EXPIRY-01 a resumed call with an expired grant drops it, asks for approval once and sends nothing", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const err = await caught(w.userFetch(REQ, URL_));
    assert.equal(err?.code, "IDENTITY_SIGNIN_PENDING", `blocked as pending, not only expired (got ${err?.code})`);
    assert.equal(w.store.tokens.size, 0, "the stale entry is discarded");
    // The owner sees an approval prompt, not a silent renewal: a pending answer alone proves nothing.
    const asked = prompts(w);
    assert.equal(asked.length, 1, "exactly one approval request");
    assert.equal(asked[0].data.kind, "approval");
    assert.equal(asked[0].data.resource, FIXTURE_RESOURCE_KEY);
    assert.equal(asked[0].data.rootSessionId, TREE);
    assert.equal(asked[0].data.askingSessionId, ASKING);
    const stored = w.store.requests.get(asked[0].data.requestId);
    assert.deepEqual([stored.rootSessionId, stored.resource, stored.owner.provider, stored.owner.subject], [TREE, FIXTURE_RESOURCE_KEY, OWNER.provider, OWNER.subject]);
    assert.equal(err.requestId, asked[0].data.requestId, "the refusal names the open request");
    assert.equal(err.approvalUrl, `${PORTAL}/?session=${TREE}`);
    assert.equal(w.sends.length, 0, "zero sends");
    assert.equal(fallbacks(w).length, 0, "zero fallbacks");

    // A repeat while the request is open: blocked, the same request, no second prompt, still nothing sent.
    w.clock.t += 60_000;
    const again = await caught(w.userFetch(REQ, URL_));
    assert.equal(again?.code, "IDENTITY_SIGNIN_PENDING");
    assert.equal(again.requestId, err.requestId);
    assert.equal(prompts(w).length, 1, "approval is requested once");
    assert.equal(w.sends.length, 0);
});

test("EXPIRY-02 after the owner approves, an explicit retry sends exactly once with the fresh credential", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const err = await caught(w.userFetch(REQ, URL_));
    assert.equal(err?.code, "IDENTITY_SIGNIN_PENDING");
    await approve(w, err.requestId);
    assert.equal(w.sends.length, 0, "the approval alone sends nothing");
    const res = await w.userFetch(REQ, URL_);
    assert.equal(res.status, 200);
    assert.equal(w.sends.length, 1, "one send");
    assert.equal(w.sends[0].authorization, `Bearer ${FRESH}`, "with the fresh credential");
    assert.equal(fallbacks(w).length, 0, "never the stale credential or another one");
    assert.equal(prompts(w).length, 1, "no second prompt");
    assert.equal(w.store.handoffs.size, 0, "the answer is taken once");
    // A later call uses the stored fresh grant: one more send, still no prompt.
    await w.userFetch(REQ, URL_);
    assert.deepEqual(w.sends.map((s) => s.authorization), [`Bearer ${FRESH}`, `Bearer ${FRESH}`]);
    assert.equal(prompts(w).length, 1);
});

test("EXPIRY-03 a call resumed on another worker finds the same open request: no second prompt, nothing sent", async () => {
    const a = await worker();
    await putExpiredGrant(a);
    const first = await caught(a.userFetch(REQ, URL_));
    assert.equal(first?.code, "IDENTITY_SIGNIN_PENDING");
    // A fresh process (no in-memory broker state) over the same durable store.
    const b = await worker({ store: a.store, events: a.events, sends: a.sends, keyProvider: a.keyProvider, clock: a.clock });
    const second = await caught(b.userFetch(REQ, URL_));
    assert.equal(second?.code, "IDENTITY_SIGNIN_PENDING");
    assert.equal(second.requestId, first.requestId);
    assert.equal(prompts(a).length, 1);
    assert.equal(a.sends.length, 0);
    // The owner approves; the retry on the second worker sends once with the fresh credential.
    await approve(a, first.requestId);
    assert.equal((await b.userFetch(REQ, URL_)).status, 200);
    assert.deepEqual(a.sends.map((s) => s.authorization), [`Bearer ${FRESH}`]);
});

test("EXPIRY-04 a denied re-approval stays blocked: zero sends, zero fallbacks", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const err = await caught(w.userFetch(REQ, URL_));
    const request = w.store.requests.get(err.requestId);
    w.store.putHandoff(err.requestId, { status: "denied", expiresAt: request.expiresAt, generation: request.generation, ownerGeneration: request.ownerGeneration });
    const denied = await caught(w.userFetch(REQ, URL_));
    assert.equal(denied?.code, "IDENTITY_TOKEN_APPROVAL_DENIED");
    assert.equal(w.sends.length, 0);
    assert.equal(fallbacks(w).length, 0);
});

test("EXPIRY-05 a cancelled re-approval stays blocked: a late Allow of it is never used and nothing is sent", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const err = await caught(w.userFetch(REQ, URL_));
    assert.equal(err?.code, "IDENTITY_SIGNIN_PENDING");
    // The owner cancels (a revoke of the tree): the open request is no longer current.
    w.store.bump(TREE);
    // A late Allow of the cancelled request arrives anyway.
    await approve(w, err.requestId);
    const retry = await caught(w.userFetch(REQ, URL_));
    assert.ok(retry, "the retry is refused");
    assert.notEqual(retry.code, undefined);
    assert.equal(w.sends.length, 0, "zero sends");
    assert.equal(fallbacks(w).length, 0, "zero fallbacks");
    assert.ok(w.store.handoffs.has(err.requestId), "the cancelled request's answer was never taken");
    assert.equal(w.store.tokens.size, 0, "nothing stored from the cancelled request");
});

test("EXPIRY-06 a caller that aborts while the re-approval is open sends nothing and asks nothing new", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const err = await caught(w.userFetch(REQ, URL_));
    await approve(w, err.requestId);
    const ac = new AbortController();
    ac.abort();
    const aborted = await caught(w.userFetch(REQ, URL_, { signal: ac.signal }));
    assert.ok(aborted, "refused");
    assert.equal(w.sends.length, 0);
    assert.equal(prompts(w).length, 1);
    // The approval is still the owner's answer: the next explicit retry sends once with it.
    assert.equal((await w.userFetch(REQ, URL_)).status, 200);
    assert.deepEqual(w.sends.map((s) => s.authorization), [`Bearer ${FRESH}`]);
});

test("EXPIRY-07 revoking a pending request excludes its late approval; fresh approval and explicit retry send once", async () => {
    const w = await worker();
    await putExpiredGrant(w);
    const pending = await caught(w.userFetch(REQ, URL_));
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
