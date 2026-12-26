/**
 * Identity sessions — two calls hit the same expired stored grant at once, on two workers over one PG store.
 *
 * Row 12: on a resumed call with an expired stored grant the broker drops the stale entry and asks the owner for
 * approval once per tree, owner, provider and resource; the call answers IDENTITY_SIGNIN_PENDING and sends nothing.
 * Here two workers (two brokers, two pools) run that call concurrently over the same catalog schema. Exactly one
 * approval request may exist afterwards, both calls must answer pending with it, nothing is sent and the stale row is
 * gone.
 *
 * Real: the catalog and its migrations, the PG token store, the broker and userFetch. Fake: only the service (a fetch
 * spy) and the vault (the fixture key provider). To make the two calls overlap on every run rather than by luck, each
 * worker's store reads (the stored grant, then the open request) wait, after the real read returned, until the other
 * worker has read too (at most 2 seconds): the worst interleaving of two workers that start together. Nothing the
 * store returns is changed.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-token-expiry-race.test.js
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../dist/cms.js";
import { createPgIdentityTokenStore } from "../../dist/identity-token-store.js";
import { createIdentityTokenBroker } from "../../dist/identity-token-broker.js";
import { createIdentityUserFetch } from "../../dist/identity-user-fetch.js";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { resolveIdentityTokenResources, identityTokenTargetBinding } from "../../dist/identity-token-resources.js";
import {
    createFixtureKeyProvider, fixtureKeyProviderEnv, resetFixtureVault,
    FIXTURE_RESOURCE, FIXTURE_RESOURCE_KEY, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCES_JSON, BEARER_CREDENTIAL,
} from "../support/identity-token-fixture.mjs";
import { admittedUserRootCreates, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

const DATABASE_URL = process.env.DATABASE_URL;
const SCHEMA = `tidrace_${Date.now().toString(36)}`;
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ownerInfo = (o) => ({ ...o, email: `${o.subject}@example.test`, displayName: o.subject });
const PORTAL = "https://portal.example.test";
const URL_ = `https://${FIXTURE_RESOURCE_HOST}/items/42`;
const REQ = Object.freeze({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/items/{id}", target: "items", readOnly: true } });
const jwt = (marker) => [
    Buffer.from(JSON.stringify({ typ: "JWT", alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify({ scp: "items.read" })).toString("base64url"),
    marker,
].join(".");
const STALE = jwt("CANARY-stale-grant");
let seq = 0;
const sid = (tag) => `idrace-${tag}-${Date.now().toString(36)}-${++seq}`;
const caught = (p) => p.then(() => null, (e) => e);

/** A meeting point per store read: the first two reads of each name wait for each other (at most `timeoutMs`). */
function rendezvous(timeoutMs = 2_000) {
    const points = new Map();
    return async (name) => {
        let point = points.get(name);
        if (!point) {
            let open;
            point = { arrived: 0, opened: new Promise((resolve) => { open = resolve; }) };
            point.open = open;
            points.set(name, point);
        }
        point.arrived += 1;
        if (point.arrived > 2) return;
        if (point.arrived === 2) { point.open(); return; }
        await Promise.race([point.opened, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    };
}

/** The real store, with `meet` after each listed read: the same calls and results, only the timing is forced. */
function meetingAfter(store, meet, names) {
    return Object.fromEntries(Object.entries(store).map(([name, fn]) => [name, typeof fn === "function" && names.includes(name)
        ? async (...args) => { const result = await fn(...args); await meet(name); return result; }
        : fn]));
}

describe.skipIf(!DATABASE_URL)("two calls on one expired grant at once (row 12)", () => {
    let catalog, pg;
    const pools = [];
    const S = `"${SCHEMA}"`;

    async function newPool() {
        const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
        // Migration 0115 fences token rows to connections that carry the release epoch, as the catalog pool sets it.
        pool.on("connect", (client) => client.query("SELECT set_config('pilotswarm.identity_epoch', '1', false)"));
        pools.push(pool);
        return pool;
    }

    /** One worker: its own pool and store over the shared schema, the real broker and the real userFetch. */
    async function worker({ keyProvider, events, sends, tree, asking, meet }) {
        const raw = createPgIdentityTokenStore({ pool: await newPool(), schema: SCHEMA });
        const store = meetingAfter(raw, meet, ["getStoredToken", "findOpenRequest"]);
        const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON, PILOTSWARM_PORTAL_URL: PORTAL };
        const resources = resolveIdentityTokenResources(env);
        const broker = createIdentityTokenBroker({
            store, keyProvider, resources, env, pollMs: 50, approvalTimeoutMs: 3_000,
            recordEvent: async (sessionId, event) => { events.push({ sessionId, ...event }); },
        });
        const userFetch = createIdentityUserFetch({
            broker, env, log: () => {},
            resolveIdentity: async (sessionId) => ({ mode: "user", rootSessionId: tree, provider: OWNER.provider, subject: OWNER.subject, sessionId, identity: "user", binding: "owner-token-broker" }),
            fetch: async (url, init) => {
                sends.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
                return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
            },
        })({ durableSessionId: asking, toolName: "example_rest" });
        return { store: raw, resources, userFetch };
    }

    beforeAll(async () => {
        useRunAsMeRegistry();
        await ensureTestCatalogSchema(SCHEMA, { store: DATABASE_URL });
        catalog = admittedUserRootCreates(await PgSessionCatalog.create(DATABASE_URL, SCHEMA));
        await catalog.initialize();
        pg = (await import("pg")).default;
    });

    afterAll(async () => {
        useRunAsMeRegistry(false);
        try {
            await pools[0]?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
            for (const pool of pools) await pool.end();
        } finally {
            await catalog?.close?.();
        }
    });

    it("EXPIRY-RACE-01 two workers, one expired grant, Promise.all: one approval request, both pending with it, zero sends, stale row gone", async () => {
        resetFixtureVault();
        const keyProvider = createFixtureKeyProvider();
        const tree = sid("tree");
        const askingA = sid("child-a");
        const askingB = sid("child-b");
        await catalog.createSession(tree, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.createSession(askingA, { model: "m", parentSessionId: tree, owner: ownerInfo(OWNER) });
        await catalog.createSession(askingB, { model: "m", parentSessionId: tree, owner: ownerInfo(OWNER) });
        const events = [];
        const sends = [];
        const meet = rendezvous();
        const a = await worker({ keyProvider, events, sends, tree, asking: askingA, meet });
        const b = await worker({ keyProvider, events, sends, tree, asking: askingB, meet });

        // The stored grant, sealed for this target, expired a minute ago.
        const envelope = await sealIdentityToken(keyProvider, {
            purpose: "cache", rootSessionId: tree, resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
        }, STALE, { ...BEARER_CREDENTIAL, target: identityTokenTargetBinding(a.resources[FIXTURE_RESOURCE_KEY]) });
        expect(await a.store.putStoredToken({ rootSessionId: tree, resource: FIXTURE_RESOURCE_KEY, owner: OWNER, envelope, expiresAt: Date.now() - 60_000 })).toBe(true);
        const { rows: before } = await pools[0].query(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [tree]);
        expect(before[0].n).toBe(1);

        const [errA, errB] = await Promise.all([caught(a.userFetch(REQ, URL_)), caught(b.userFetch(REQ, URL_))]);

        expect(errA?.code).toBe("IDENTITY_SIGNIN_PENDING");
        expect(errB?.code).toBe("IDENTITY_SIGNIN_PENDING");
        const { rows: requests } = await pools[0].query(
            `SELECT request_id, kind, status FROM ${S}.identity_token_requests
              WHERE root_session_id = $1 AND resource = $2 AND owner_provider = $3 AND owner_subject = $4`,
            [tree, FIXTURE_RESOURCE_KEY, OWNER.provider, OWNER.subject]);
        expect(requests.map((r) => [r.kind, r.status])).toEqual([["approval", "pending"]]);
        expect(errA.requestId).toBe(requests[0].request_id);
        expect(errB.requestId).toBe(requests[0].request_id);
        // The owner is asked once: one prompt per asking session's copy, for the one request.
        const prompts = events.filter((e) => e.eventType === "identity.token_approval_requested" && e.sessionId === e.data.askingSessionId);
        expect(prompts.map((e) => e.data.requestId)).toEqual([requests[0].request_id]);
        expect(sends).toEqual([]);
        const { rows: after } = await pools[0].query(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [tree]);
        expect(after[0].n).toBe(0);
    });
});
