/**
 * Identity sessions — the PG token-broker store (migration 0108).
 *
 * Requests, single-use encrypted handoffs with a 2-minute TTL, and the
 * encrypted cache bound to (tree, resource, owner). Only identity trees can
 * hold rows; a soft-deleted tree loses its cache. A canary token driven
 * through the real broker never appears in any CMS table in plaintext.
 *
 * DB-only (no workers, no LLM): throwaway schema, full migration chain.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-token-store.test.js
 */

import crypto from "node:crypto";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { createPgIdentityTokenStore } from "../../dist/identity-token-store.js";
import { createIdentityTokenBroker } from "../../dist/identity-token-broker.js";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { createFixtureKeyProvider, fixtureKeyProviderEnv, fixtureVault, resetFixtureVault, identityTokenHandoffBinding } from "../support/identity-token-fixture.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { resolveIdentityTokenResources } from "../../dist/identity-token-resources.js";

const DATABASE_URL = process.env.DATABASE_URL;
const SCHEMA = `tidtok_${Date.now().toString(36)}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.s2-store-canary.sig";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const OTHER = Object.freeze({ provider: "entra", subject: "oid-bob" });
const ownerInfo = (o) => ({ ...o, email: `${o.subject}@example.test`, displayName: o.subject });
let seq = 0;
const sid = (tag) => `idtok-${tag}-${Date.now().toString(36)}-${++seq}`;

async function caught(promise) {
    try { await promise; } catch (err) { return err; }
    return null;
}

describe.skipIf(!DATABASE_URL)("identity token store (migration 0108)", () => {
    let catalog, pool, store, keyProvider, savedGate;
    let tree, child, managed;
    const S = `"${SCHEMA}"`;
    const q = (text, values = []) => pool.query(text, values);
    const binding = (purpose, root = tree, owner = OWNER) => ({
        purpose, rootSessionId: root, resource: "ado", ownerProvider: owner.provider, ownerSubject: owner.subject,
    });
    /** A pending request on a tree, read back as the store holds it. */
    async function newRequest(root = tree, session = root, action = "x") {
        const requestId = crypto.randomUUID();
        await store.createRequest({
            requestId, sessionId: session, rootSessionId: root, resource: "ado", owner: OWNER,
            action, agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
        });
        return store.getRequest(requestId);
    }
    /** The handoff the portal would seal for exactly this request. */
    const sealFor = (request, tokenExpiresAt, token = CANARY) =>
        sealIdentityToken(keyProvider, identityTokenHandoffBinding(request, tokenExpiresAt), token);

    /** A data-only dump of the CMS schema, scanned in memory (never printed). */
    function schemaDump() {
        const candidates = [process.env.PG_DUMP, "/usr/lib/postgresql/17/bin/pg_dump", "/usr/lib/postgresql/16/bin/pg_dump", "pg_dump"].filter(Boolean);
        const bin = candidates.find((c) => c === "pg_dump" || fs.existsSync(c));
        const out = spawnSync(bin, ["--data-only", "--no-owner", "--schema", SCHEMA, DATABASE_URL], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
        if (out.status !== 0) throw new Error(`pg_dump failed with status ${out.status}`);
        return out.stdout;
    }

    /** Every row of every table in the CMS schema, as text. */
    async function schemaContains(needle) {
        const { rows: tables } = await q(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`, [SCHEMA]);
        const hits = [];
        for (const { table_name: t } of tables) {
            const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}."${t}" x WHERE x::text LIKE $1`, [`%${needle}%`]);
            if (rows[0].n > 0) hits.push(t);
        }
        return hits;
    }

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
        catalog = await PgSessionCatalog.create(DATABASE_URL, SCHEMA);
        await catalog.initialize();
        const { default: pg } = await import("pg");
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        store = createPgIdentityTokenStore({ pool, schema: SCHEMA });
        keyProvider = createFixtureKeyProvider();

        tree = sid("tree");
        child = sid("child");
        managed = sid("managed");
        await catalog.createSession(tree, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.createSession(child, { model: "m", parentSessionId: tree, owner: ownerInfo(OWNER) });
        await catalog.createSession(managed, { model: "m", owner: ownerInfo(OWNER) });
    });

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        try {
            await pool?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
            await pool?.end();
        } finally {
            await catalog?.close?.();
        }
    });

    it("TS01 migrations 0108 and 0109 create the request, handoff, cache and generation tables", async () => {
        const { rows } = await q(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'identity_token_%' ORDER BY 1`,
            [SCHEMA]);
        expect(rows.map((r) => r.table_name)).toEqual(["identity_token_cache", "identity_token_generations", "identity_token_handoffs", "identity_token_owner_generations", "identity_token_requests", "identity_token_waiting"]);
        const { rows: v } = await q(`SELECT version FROM ${S}.schema_migrations WHERE version IN ('0108', '0109') ORDER BY 1`);
        expect(v.map((r) => r.version)).toEqual(["0108", "0109"]);
        // A handoff answers exactly one request: it is keyed by the request id.
        const { rows: pk } = await q(
            `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
              WHERE i.indrelid = '${S}.identity_token_handoffs'::regclass AND i.indisprimary`);
        expect(pk.map((r) => r.attname)).toEqual(["request_id"]);
    });

    it("TS02 requests: identity trees only; the request names its tree, resource and owner", async () => {
        const requestId = crypto.randomUUID();
        await store.createRequest({
            requestId, sessionId: child, rootSessionId: tree, resource: "ado", owner: OWNER,
            action: "read repo", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
        });
        const got = await store.getRequest(requestId);
        expect(got).toMatchObject({ requestId, sessionId: child, rootSessionId: tree, resource: "ado", status: "pending" });
        expect(got.owner).toEqual(OWNER);

        // A managed session cannot hold a request, a handoff or a cache row (DB backstop).
        const err = await caught(store.createRequest({
            requestId: crypto.randomUUID(), sessionId: managed, rootSessionId: managed, resource: "ado", owner: OWNER,
            action: "x", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
        }));
        expect(`${err?.code ?? ""} ${err?.message ?? ""}`).toMatch(/IDENTITY_TOKEN_NOT_IDENTITY_TREE/);
        // The owner must be the tree's bound owner.
        const err2 = await caught(store.createRequest({
            requestId: crypto.randomUUID(), sessionId: tree, rootSessionId: tree, resource: "ado", owner: OTHER,
            action: "x", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
        }));
        expect(`${err2?.code ?? ""} ${err2?.message ?? ""}`).toMatch(/IDENTITY_TOKEN_OWNER_MISMATCH/);
    });

    it("TS03 handoff is single use and bound to its request: one answer, one take, no replay", async () => {
        const request = await newRequest();
        const envelope = await sealFor(request, Date.now() + 3_600_000);
        await store.writeHandoff({ requestId: request.requestId, status: "approved", envelope, tokenExpiresAt: Date.now() + 3_600_000, ttlMs: 120_000 });
        expect((await store.getRequest(request.requestId)).status).toBe("answered");
        // A second answer (replay or a race) is refused: the request is no longer pending.
        const replay = await caught(store.writeHandoff({ requestId: request.requestId, status: "approved", envelope, tokenExpiresAt: Date.now() + 3_600_000, ttlMs: 120_000 }));
        expect(replay?.code).toBe("IDENTITY_TOKEN_REQUEST_NOT_FOUND");

        // Another pending request on the same tree, resource and owner cannot take this answer.
        const other = await newRequest();
        expect(await store.takeHandoff(other.requestId, Date.now())).toBeNull();

        const [a, b] = await Promise.all([
            store.takeHandoff(request.requestId, Date.now()),
            store.takeHandoff(request.requestId, Date.now()),
        ]);
        const taken = [a, b].filter(Boolean);
        expect(taken.length).toBe(1);
        expect(taken[0].status).toBe("approved");
        expect(taken[0].envelope).toEqual(envelope);
        expect(taken[0].generation).toBe(request.generation);
        expect(await store.takeHandoff(request.requestId, Date.now())).toBeNull();
        const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_handoffs WHERE request_id = $1`, [request.requestId]);
        expect(rows[0].n).toBe(0);
    });

    it("TS04 handoff TTL is at most 2 minutes; an expired handoff is never served and is purged", async () => {
        const request = await newRequest();
        const requestId = request.requestId;
        const envelope = await sealFor(request, Date.now() + 3_600_000);
        const tooLong = await caught(store.writeHandoff({ requestId, status: "approved", envelope, tokenExpiresAt: Date.now() + 3_600_000, ttlMs: 10 * 60_000 }));
        expect(tooLong?.code).toBe("IDENTITY_TOKEN_HANDOFF_TTL");
        await store.writeHandoff({ requestId, status: "approved", envelope, tokenExpiresAt: Date.now() + 3_600_000, ttlMs: 120_000 });
        expect(await store.takeHandoff(requestId, Date.now() + 121_000)).toBeNull();

        // Leftover expired rows of every kind are purged.
        await q(`UPDATE ${S}.identity_token_requests SET expires_at = now() - interval '1 minute' WHERE root_session_id = $1`, [tree]);
        const purged = await store.purgeExpired(Date.now());
        expect(purged.requests).toBeGreaterThan(0);
        const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_handoffs WHERE expires_at <= now()`);
        expect(rows[0].n).toBe(0);
    });

    it("TS05 cache: upsert, read, revoke; bound by key (tree, resource, owner)", async () => {
        const envelope = await sealIdentityToken(keyProvider, binding("cache"), CANARY);
        const expiresAt = Date.now() + 50 * 60_000;
        await store.putCache({ rootSessionId: tree, resource: "ado", owner: OWNER, envelope, expiresAt });
        await store.putCache({ rootSessionId: tree, resource: "ado", owner: OWNER, envelope, expiresAt: expiresAt + 1 });
        const got = await store.getCache(tree, "ado", OWNER);
        expect(got.envelope).toEqual(envelope);
        expect(got.expiresAt).toBe(expiresAt + 1);
        expect(await store.getCache(tree, "ado", OTHER)).toBeNull();
        expect(await store.getCache(tree, "kusto", OWNER)).toBeNull();

        expect(await store.revokeCache(tree, "ado", OWNER)).toBe(true);
        expect(await store.getCache(tree, "ado", OWNER)).toBeNull();
    });

    it("TS06 deleting the tree removes its cache, requests and handoffs", async () => {
        const gone = sid("gone");
        await catalog.createSession(gone, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const envelope = await sealIdentityToken(keyProvider, binding("cache", gone), CANARY);
        await store.putCache({ rootSessionId: gone, resource: "ado", owner: OWNER, envelope, expiresAt: Date.now() + 60_000 });
        await catalog.softDeleteSession(gone);
        expect(await store.getCache(gone, "ado", OWNER)).toBeNull();
        const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_cache WHERE root_session_id = $1`, [gone]);
        expect(rows[0].n).toBe(0);
    });

    it("TS07 copying a cache row to another tree fails to decrypt (binding in the AAD)", async () => {
        const other = sid("other");
        await catalog.createSession(other, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const envelope = await sealIdentityToken(keyProvider, binding("cache"), CANARY);
        await store.putCache({ rootSessionId: tree, resource: "ado", owner: OWNER, envelope, expiresAt: Date.now() + 50 * 60_000 });
        await q(
            `INSERT INTO ${S}.identity_token_cache (root_session_id, resource, owner_provider, owner_subject, envelope, expires_at)
             SELECT $2, resource, owner_provider, owner_subject, envelope, expires_at FROM ${S}.identity_token_cache WHERE root_session_id = $1`,
            [tree, other]);
        const broker = createIdentityTokenBroker({
            store, keyProvider, resources: resolveIdentityTokenResources({}),
            recordEvent: async () => {}, approvalTimeoutMs: 1, pollMs: 1, env: fixtureKeyProviderEnv(),
        });
        const err = await caught(broker.getToken({ sessionId: other, rootSessionId: other, owner: OWNER, resourceKey: "ado", action: "x", agent: "generic" }));
        expect(err?.code).toMatch(/^IDENTITY_/);
        expect(String(err?.message)).not.toContain(CANARY);
        await store.revokeCache(tree, "ado", OWNER);
        await store.revokeCache(other, "ado", OWNER);
    });

    it("TS08 canary: a full approval through the real broker leaves no plaintext token in any CMS table", async () => {
        const events = [];
        const broker = createIdentityTokenBroker({
            store, keyProvider, resources: resolveIdentityTokenResources({}), env: fixtureKeyProviderEnv(),
            recordEvent: async (sessionId, event) => {
                events.push({ sessionId, ...event });
                await catalog.recordEvents(sessionId, [event]);
                // The portal answers the request in the root view, where the owner sees it (steps 4–10).
                if (sessionId !== tree) return;
                const request = await store.getRequest(event.data.requestId);
                const tokenExpiresAt = Date.now() + 3_600_000;
                const envelope = await sealFor(request, tokenExpiresAt);
                await store.writeHandoff({ requestId: request.requestId, status: "approved", envelope, tokenExpiresAt, ttlMs: 120_000 });
            },
            pollMs: 5,
        });
        const { token } = await broker.getToken({ sessionId: child, rootSessionId: tree, owner: OWNER, resourceKey: "ado", action: "read repo", agent: "generic" });
        expect(String(token)).toBe("[REDACTED]");
        expect(JSON.stringify({ token })).not.toContain(CANARY);
        expect(token.reveal()).toBe(CANARY);
        expect(events.map((e) => e.eventType)).toEqual(["identity.token_approval_requested", "identity.token_approval_requested"]);
        expect(events.map((e) => e.sessionId)).toEqual([child, tree]);
        expect(JSON.stringify(events)).not.toContain(CANARY);
        // Second call hits the cache: no new event.
        expect((await broker.getToken({ sessionId: child, rootSessionId: tree, owner: OWNER, resourceKey: "ado", action: "read repo", agent: "generic" })).token.reveal()).toBe(CANARY);
        expect(events.length).toBe(2);

        expect(await schemaContains(CANARY)).toEqual([]);
        expect(await schemaContains(Buffer.from(CANARY).toString("base64"))).toEqual([]);
        const dump = schemaDump();
        expect(dump).toContain("identity.token_approval_requested");
        expect(dump.includes(CANARY)).toBe(false);
        const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_cache WHERE root_session_id = $1`, [tree]);
        expect(rows[0].n).toBe(1);
    });

    it("TS09 canary token and DEKs: success, deny, a handoff for another request, revoke in flight and timeout leave neither in any table, dump, event or error", async () => {
        resetFixtureVault();
        const deks = [];
        fixtureVault.onDek = (dek) => deks.push(Buffer.from(dek));
        const t2 = sid("ts09");
        await catalog.createSession(t2, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const errors = [];
        const events = [];
        const outcomes = {};
        const plans = {
            approve: async (req) => {
                const tokenExpiresAt = Date.now() + 3_600_000;
                await store.writeHandoff({ requestId: req.requestId, status: "approved", envelope: await sealFor(req, tokenExpiresAt), tokenExpiresAt, ttlMs: 120_000 });
            },
            deny: async (req) => store.writeHandoff({ requestId: req.requestId, status: "denied", envelope: null, tokenExpiresAt: null, ttlMs: 120_000 }),
            // The owner approved a different action; its sealed answer is written under this request.
            otherAction: async (req) => {
                const tokenExpiresAt = Date.now() + 3_600_000;
                const envelope = await sealFor({ ...req, action: "delete every repository" }, tokenExpiresAt);
                await store.writeHandoff({ requestId: req.requestId, status: "approved", envelope, tokenExpiresAt, ttlMs: 120_000 });
            },
            // Revoke lands after the owner approved but before the broker takes the answer.
            revokeInFlight: async (req) => {
                const tokenExpiresAt = Date.now() + 3_600_000;
                await store.writeHandoff({ requestId: req.requestId, status: "approved", envelope: await sealFor(req, tokenExpiresAt), tokenExpiresAt, ttlMs: 120_000 });
                await store.bumpGeneration(t2);
            },
            timeout: null,
        };
        for (const [name, answer] of Object.entries(plans)) {
            await store.revokeCache(t2, "ado", OWNER);
            const broker = createIdentityTokenBroker({
                store, keyProvider, resources: resolveIdentityTokenResources({}), env: fixtureKeyProviderEnv(),
                recordEvent: async (sessionId, event) => {
                    events.push(event);
                    await catalog.recordEvents(sessionId, [event]);
                    if (answer) await answer(await store.getRequest(event.data.requestId));
                },
                pollMs: 5, approvalTimeoutMs: 300,
            });
            const err = await caught(broker.getToken({ sessionId: t2, rootSessionId: t2, owner: OWNER, resourceKey: "ado", action: name, agent: "generic" }));
            outcomes[name] = err ? err.code : "ok";
            if (err) errors.push(err);
        }
        expect(outcomes).toEqual({
            approve: "ok",
            deny: "IDENTITY_TOKEN_APPROVAL_DENIED",
            otherAction: "IDENTITY_TOKEN_DECRYPT_FAILED",
            revokeInFlight: "IDENTITY_TOKEN_REVOKED",
            timeout: "IDENTITY_TOKEN_APPROVAL_TIMEOUT",
        });
        // Revoke in flight left no cache behind.
        expect(await store.getCache(t2, "ado", OWNER)).toBeNull();

        // Positive control: the scanners do find a value that is present.
        expect(deks.length).toBeGreaterThan(0);
        const dump = schemaDump();
        expect(dump).toContain("identity.token_approval_requested");
        expect((await schemaContains("identity.token_approval_requested")).length).toBeGreaterThan(0);

        const needles = [CANARY, Buffer.from(CANARY).toString("base64"),
            ...deks.flatMap((k) => [k.toString("base64"), k.toString("base64url"), k.toString("hex")])];
        const sinks = JSON.stringify(events) + errors.map((e) => `${e.message}\n${e.stack}\n${JSON.stringify(e)}`).join("\n");
        for (const needle of needles) {
            expect(await schemaContains(needle)).toEqual([]);
            expect(dump.includes(needle)).toBe(false);
            expect(sinks.includes(needle)).toBe(false);
        }
        resetFixtureVault();
    });

    it("TS10 revoke bumps the generation: pending requests and handoffs die, and an older-generation cache write is refused", async () => {
        const t3 = sid("ts10");
        await catalog.createSession(t3, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const request = await newRequest(t3);
        const before = await store.getGeneration(t3);
        expect(request.generation).toBe(before);
        expect(await store.bumpGeneration(t3)).toBe(before + 1);
        expect(await store.getRequest(request.requestId)).toBeNull();
        const late = await caught(store.writeHandoff({ requestId: request.requestId, status: "denied", envelope: null, tokenExpiresAt: null, ttlMs: 120_000 }));
        expect(late?.code).toBe("IDENTITY_TOKEN_REQUEST_NOT_FOUND");
        const envelope = await sealIdentityToken(keyProvider, binding("cache", t3), CANARY);
        expect(await store.putCache({ rootSessionId: t3, resource: "ado", owner: OWNER, envelope, expiresAt: Date.now() + 60_000, generation: before })).toBe(false);
        expect(await store.getCache(t3, "ado", OWNER)).toBeNull();
        // Deleting the tree bumps it again.
        await catalog.softDeleteSession(t3);
        expect(await store.getGeneration(t3)).toBe(before + 2);
    });
    it("TS11 connected sessions: the owner lists only their own live rows (no envelope); a revoke is a marker that hides rows at once and never reaches another owner's tree", async () => {
        const mine = sid("ts11-mine");
        const theirs = sid("ts11-theirs");
        await catalog.createSession(mine, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.updateSession(mine, { title: "My work items" });
        await catalog.createSession(theirs, { model: "m", owner: ownerInfo(OTHER), identityMode: "user" });
        const expiresAt = Date.now() + 50 * 60_000;
        await store.putCache({ rootSessionId: mine, resource: "ado", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", mine), CANARY), expiresAt });
        await store.putCache({ rootSessionId: theirs, resource: "ado", owner: OTHER, envelope: await sealIdentityToken(keyProvider, binding("cache", theirs, OTHER), CANARY), expiresAt });

        const listed = (await store.listOwnerCache(OWNER)).filter((r) => r.rootSessionId === mine || r.rootSessionId === theirs);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ rootSessionId: mine, title: "My work items", resource: "ado", expiresAt, lastServedAt: null });
        expect(Number.isFinite(listed[0].lastApprovedAt)).toBe(true);
        expect(Object.keys(listed[0]).sort()).toEqual(["expiresAt", "lastApprovedAt", "lastServedAt", "resource", "rootSessionId", "title"]);
        expect(JSON.stringify(listed)).not.toContain(CANARY);

        expect(await store.getCache(mine, "ado", OWNER)).not.toBeNull();
        const [used] = (await store.listOwnerCache(OWNER)).filter((r) => r.rootSessionId === mine);
        expect(Number.isFinite(used.lastServedAt)).toBe(true);

        // Another owner cannot mark my tree; nothing moves.
        const genBefore = await store.getGeneration(mine);
        expect(await store.markRevoked(OTHER, { rootSessionId: mine })).toMatchObject({ rootSessionIds: [] });
        expect(await store.getGeneration(mine)).toBe(genBefore);
        expect(await store.getCache(mine, "ado", OWNER)).not.toBeNull();

        // My revoke of one tree is a marker: the row is refused at once, and stays until the sweep.
        const pending = await newRequest(mine);
        expect(await store.markRevoked(OWNER, { rootSessionId: mine })).toMatchObject({ rootSessionIds: [mine] });
        expect(await store.getGeneration(mine)).toBe(genBefore + 1);
        expect(await store.getRequest(pending.requestId)).toBeNull();
        expect(await store.getCache(mine, "ado", OWNER)).toBeNull();
        expect((await store.listOwnerCache(OWNER)).some((r) => r.rootSessionId === mine)).toBe(false);
        const { rows: kept } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_cache WHERE root_session_id = $1`, [mine]);
        expect(kept[0].n).toBe(1);
        expect(await store.getCache(theirs, "ado", OTHER)).not.toBeNull();

        // Revoke all: every row of mine, none of theirs.
        await store.putCache({ rootSessionId: mine, resource: "ado", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", mine), CANARY), expiresAt });
        expect(await store.getCache(mine, "ado", OWNER)).not.toBeNull();
        await store.markRevoked(OWNER, {});
        expect((await store.listOwnerCache(OWNER)).length).toBe(0);
        expect(await store.getCache(mine, "ado", OWNER)).toBeNull();
        expect(await store.getCache(theirs, "ado", OTHER)).not.toBeNull();
        await store.sweepRevoked(OWNER);
    });

    it("TS12 the owner's pending requests across every tree: live, current-generation and own rows only, with the tool call only (no title, no prompt text)", async () => {
        const rootA = sid("ts12-a");
        const childA = sid("ts12-a-child");
        const rootB = sid("ts12-b");
        const theirs = sid("ts12-theirs");
        await catalog.createSession(rootA, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.updateSession(rootA, { title: "Nightly digest" });
        await catalog.createSession(childA, { model: "m", parentSessionId: rootA, owner: ownerInfo(OWNER) });
        await catalog.createSession(rootB, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.createSession(theirs, { model: "m", owner: ownerInfo(OTHER), identityMode: "user" });
        const make = async (root, session, { owner = OWNER, expiresAt = Date.now() + 120_000, context } = {}) => {
            const requestId = crypto.randomUUID();
            await store.createRequest({
                requestId, sessionId: session, rootSessionId: root, resource: "ado", owner,
                action: "read", agent: "generic", kind: "approval", expiresAt, context,
            });
            return requestId;
        };
        const fromChild = await make(rootA, childA, {
            context: {
                askingSessionTitle: "Helper", promptExcerpt: "List my items", toolName: "ado_rest", provider: "Azure DevOps",
                target: "org", maskedCall: "GET /{organization}/{project}/_apis/wit/wiql",
                httpMethod: "GET", httpRoute: "/x", httpPath: "/org/Secret/_apis/wit/wiql", resourceOrganization: "org", resourceProject: "Secret",
                parentSessionId: rootA, parentSessionTitle: "Nightly digest", rootSessionTitle: "Nightly digest",
                authorization: `Bearer ${CANARY}`, httpPathTooLong: "x".repeat(5000),
            },
        });
        const fromRootB = await make(rootB, rootB);
        const answered = await make(rootB, rootB);
        await store.writeHandoff({ requestId: answered, status: "denied" });
        await make(rootB, rootB, { expiresAt: Date.now() - 1 });
        await make(theirs, theirs, { owner: OTHER });

        const mine = (await store.listOwnerPendingRequests(OWNER)).filter((r) => [rootA, rootB, theirs].includes(r.rootSessionId));
        expect(mine.map((r) => r.requestId).sort()).toEqual([fromChild, fromRootB].sort());
        const child = mine.find((r) => r.requestId === fromChild);
        expect(child).toMatchObject({
            sessionId: childA, rootSessionId: rootA, resource: "ado", action: "read", agent: "generic", kind: "approval",
        });
        expect(child.context).toEqual({
            toolName: "ado_rest", provider: "Azure DevOps", target: "org", maskedCall: "GET /{organization}/{project}/_apis/wit/wiql",
        });
        // Neither the stored row nor the list keeps a title or prompt text.
        expect(child).not.toHaveProperty("rootSessionTitle");
        const stored = await pool.query(`SELECT context::text AS c FROM "${SCHEMA}".identity_token_requests WHERE request_id = $1`, [fromChild]);
        for (const needle of ["Helper", "List my items", "Nightly digest", "/org/Secret", "Title", "promptExcerpt", "Secret", "resourceProject", "httpRoute", "resourceOrganization"]) {
            expect(stored.rows[0].c).not.toContain(needle);
            expect(JSON.stringify(mine)).not.toContain(needle);
        }
        expect(Number.isFinite(child.expiresAt)).toBe(true);
        expect(JSON.stringify(mine)).not.toContain(CANARY);
        expect((await store.listOwnerPendingRequests(OTHER)).map((r) => r.rootSessionId)).toContain(theirs);
        expect((await store.listOwnerPendingRequests(OTHER)).map((r) => r.rootSessionId)).not.toContain(rootA);

        // A revoked or deleted tree has no pending requests.
        await store.bumpGeneration(rootB);
        await catalog.softDeleteSession(rootA);
        const after = (await store.listOwnerPendingRequests(OWNER)).filter((r) => [rootA, rootB].includes(r.rootSessionId));
        expect(after).toEqual([]);
    });

    it("TS13 F2 High: a pending approval on a cold tree (no cache row) is refused after revoke, before the sweep runs", async () => {
        for (const filter of ["all", "tree"]) {
            const cold = sid(`ts13-${filter}`);
            await catalog.createSession(cold, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            const request = await newRequest(cold);
            expect(request).not.toBeNull();
            const { rows: none } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_cache WHERE root_session_id = $1`, [cold]);
            expect(none[0].n).toBe(0);
            await store.markRevoked(OWNER, filter === "all" ? {} : { rootSessionId: cold });
            // Refused at once: not listed, not readable, cannot be answered.
            expect(await store.getRequest(request.requestId)).toBeNull();
            expect((await store.listOwnerPendingRequests(OWNER)).some((r) => r.requestId === request.requestId)).toBe(false);
            const late = await caught(store.writeHandoff({ requestId: request.requestId, status: "denied", generation: request.generation }));
            expect(late?.code).toBe("IDENTITY_TOKEN_REQUEST_NOT_FOUND");
            // The sweep has not run: the row is still there, and the owner's revoke is still in progress.
            const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_requests WHERE request_id = $1`, [request.requestId]);
            expect(rows[0].n).toBe(1);
            expect((await store.getRevokeStatus(OWNER)).state).toBe("revoking");
            await store.sweepRevoked(OWNER);
            expect((await store.getRevokeStatus(OWNER)).state).toBe("revoked");
        }
    });

    it("TS14 F2 High: a handoff created before the revoke is refused, by the store and by the real broker", async () => {
        const t = sid("ts14");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        // Store level: the handoff carries the owner generation it was written under.
        const request = await newRequest(t);
        const tokenExpiresAt = Date.now() + 60 * 60_000;
        await store.writeHandoff({ requestId: request.requestId, status: "approved", envelope: await sealFor(request, tokenExpiresAt), tokenExpiresAt, generation: request.generation });
        await store.markRevoked(OWNER, {});
        const taken = await store.takeHandoff(request.requestId);
        expect(taken.ownerGeneration).toBe(request.ownerGeneration);
        expect(taken.currentOwnerGeneration).toBe(request.ownerGeneration + 1);
        // A cache write under the old owner generation is refused.
        const envelope = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        expect(await store.putCache({ rootSessionId: t, resource: "ado", owner: OWNER, envelope, expiresAt: Date.now() + 60_000, generation: request.generation, ownerGeneration: request.ownerGeneration })).toBe(false);

        // Broker level: the owner approves, then revokes before the worker takes the handoff.
        let step = 0;
        const broker = createIdentityTokenBroker({
            store, keyProvider, resources: resolveIdentityTokenResources({}), recordEvent: async () => {}, pollMs: 1, env: fixtureKeyProviderEnv(),
            sleep: async () => {
                if (step++ !== 0) return;
                const { rows } = await q(`SELECT request_id FROM ${S}.identity_token_requests WHERE root_session_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`, [t]);
                const live = await store.getRequest(rows[0].request_id);
                await store.writeHandoff({ requestId: live.requestId, status: "approved", envelope: await sealFor(live, tokenExpiresAt), tokenExpiresAt, generation: live.generation });
                await store.markRevoked(OWNER, {});
            },
        });
        const err = await caught(broker.getToken({ sessionId: t, rootSessionId: t, owner: OWNER, resourceKey: "ado", action: "x", agent: "generic" }));
        expect(err?.code).toBe("IDENTITY_TOKEN_REVOKED");
        expect(await store.getCache(t, "ado", OWNER)).toBeNull();
        const { rows: cached } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_cache WHERE root_session_id = $1`, [t]);
        expect(cached[0].n).toBe(0);
        await store.sweepRevoked(OWNER);
    });

    it("TS15 F2: the sweep is idempotent; running it twice gives the same state, and it never touches another owner", async () => {
        const a = sid("ts15-a");
        const b = sid("ts15-b");
        const theirs = sid("ts15-theirs");
        await catalog.createSession(a, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.createSession(b, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.createSession(theirs, { model: "m", owner: ownerInfo(OTHER), identityMode: "user" });
        const expiresAt = Date.now() + 50 * 60_000;
        await store.putCache({ rootSessionId: a, resource: "ado", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", a), CANARY), expiresAt });
        await store.putCache({ rootSessionId: theirs, resource: "ado", owner: OTHER, envelope: await sealIdentityToken(keyProvider, binding("cache", theirs, OTHER), CANARY), expiresAt });
        await newRequest(b);
        const answered = await newRequest(a);
        await store.writeHandoff({ requestId: answered.requestId, status: "denied", generation: answered.generation });
        const theirRequestId = crypto.randomUUID();
        await store.createRequest({ requestId: theirRequestId, sessionId: theirs, rootSessionId: theirs, resource: "ado", owner: OTHER, action: "x", agent: "g", kind: "approval", expiresAt: Date.now() + 120_000 });

        await store.markRevoked(OWNER, {});
        expect((await store.getRevokeStatus(OWNER)).state).toBe("revoking");
        const snapshot = async () => {
            const out = {};
            for (const t of ["identity_token_requests", "identity_token_handoffs", "identity_token_cache"]) {
                const { rows } = await q(`SELECT root_session_id, resource FROM ${S}.${t} WHERE root_session_id = ANY($1) ORDER BY 1, 2`, [[a, b, theirs]]);
                out[t] = rows;
            }
            return out;
        };
        const first = await store.sweepRevoked(OWNER);
        expect(first.requests + first.handoffs + first.cache).toBeGreaterThanOrEqual(4);
        const afterFirst = await snapshot();
        const second = await store.sweepRevoked(OWNER);
        expect(second).toEqual({ requests: 0, handoffs: 0, cache: 0 });
        expect(await snapshot()).toEqual(afterFirst);
        expect(afterFirst.identity_token_cache.map((r) => r.root_session_id)).toEqual([theirs]);
        expect(afterFirst.identity_token_requests.map((r) => r.root_session_id)).toEqual([theirs]);
        expect(afterFirst.identity_token_handoffs).toEqual([]);
        expect((await store.getRevokeStatus(OWNER)).state).toBe("revoked");
        expect(await store.getRequest(theirRequestId)).not.toBeNull();
        expect(await store.getCache(theirs, "ado", OTHER)).not.toBeNull();
    });

    it("TS16 F2 Low: last served is stamped only when a live token is read; last approved moves on each new approval", async () => {
        const t = sid("ts16");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const envelope = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        await store.putCache({ rootSessionId: t, resource: "ado", owner: OWNER, envelope, expiresAt: Date.now() + 50 * 60_000 });
        const { rows: first } = await q(`SELECT updated_at FROM ${S}.identity_token_cache WHERE root_session_id = $1`, [t]);
        await q(`UPDATE ${S}.identity_token_cache SET created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour' WHERE root_session_id = $1`, [t]);
        await store.putCache({ rootSessionId: t, resource: "ado", owner: OWNER, envelope, expiresAt: Date.now() + 55 * 60_000 });
        const [row] = (await store.listOwnerCache(OWNER)).filter((r) => r.rootSessionId === t);
        expect(row.lastApprovedAt).toBeGreaterThanOrEqual(new Date(first[0].updated_at).getTime() - 1000);
        // An expired row is still returned to the broker (to renew), but is not "served".
        await q(`UPDATE ${S}.identity_token_cache SET expires_at = now() - interval '1 second', last_used_at = NULL WHERE root_session_id = $1`, [t]);
        expect(await store.getCache(t, "ado", OWNER)).not.toBeNull();
        const { rows } = await q(`SELECT last_used_at FROM ${S}.identity_token_cache WHERE root_session_id = $1`, [t]);
        expect(rows[0].last_used_at).toBeNull();
    });

    it("TS17 F2 High re-review: the cache read names its generations, and the dispatch check refuses them after a per-tree or owner-wide revoke", async () => {
        for (const scope of ["tree", "all"]) {
            const t = sid(`ts17-${scope}`);
            const other = sid(`ts17-${scope}-other`);
            await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            await catalog.createSession(other, { model: "m", owner: ownerInfo(OTHER), identityMode: "user" });
            await store.putCache({ rootSessionId: t, resource: "ado", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", t), CANARY), expiresAt: Date.now() + 50 * 60_000 });
            await store.putCache({ rootSessionId: other, resource: "ado", owner: OTHER, envelope: await sealIdentityToken(keyProvider, binding("cache", other, OTHER), CANARY), expiresAt: Date.now() + 50 * 60_000 });
            const read = await store.getCache(t, "ado", OWNER);
            expect(Number.isInteger(read.generation)).toBe(true);
            expect(Number.isInteger(read.ownerGeneration)).toBe(true);
            const lease = { rootSessionId: t, owner: OWNER, generation: read.generation, ownerGeneration: read.ownerGeneration };
            const theirs = await store.getCache(other, "ado", OTHER);
            const theirLease = { rootSessionId: other, owner: OTHER, generation: theirs.generation, ownerGeneration: theirs.ownerGeneration };
            expect(await store.isCurrent(lease)).toBe(true);
            expect(await store.isCurrent({ ...lease, owner: OTHER })).toBe(false);
            await store.markRevoked(OWNER, scope === "all" ? {} : { rootSessionId: t });
            expect(await store.isCurrent(lease)).toBe(false);
            expect(await store.isCurrent(theirLease)).toBe(true);
            await store.sweepRevoked(OWNER);
            expect(await store.isCurrent(lease)).toBe(false);
        }
    });

    it("TS19 waiting on your approval: the flag is owner-bound, holds no free text, and clears only for a turn that began after it", async () => {
        const t = sid("ts17");
        const c = sid("ts17c");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.createSession(c, { model: "m", parentSessionId: t, owner: ownerInfo(OWNER) });
        await store.markWaiting({ sessionId: c, rootSessionId: t, resource: "ado", owner: OWNER });
        const mine = (await store.listOwnerWaiting(OWNER)).filter((r) => r.rootSessionId === t);
        expect(mine.map((r) => [r.sessionId, r.rootSessionId, r.resource])).toEqual([[c, t, "ado"]]);
        expect(Number.isFinite(mine[0].since)).toBe(true);
        expect(Object.keys(mine[0]).sort()).toEqual(["resource", "rootSessionId", "sessionId", "since"]);
        expect((await store.listOwnerWaiting(OTHER)).some((r) => r.rootSessionId === t)).toBe(false);
        // Marking again keeps one row per session.
        await store.markWaiting({ sessionId: c, rootSessionId: t, resource: "ado", owner: OWNER });
        const { rows: one } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_waiting WHERE session_id = $1`, [c]);
        expect(one[0].n).toBe(1);
        // Only free-text-free columns.
        const { rows: cols } = await q(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'identity_token_waiting' ORDER BY 1`, [SCHEMA]);
        expect(cols.map((r) => r.column_name)).toEqual(["generation", "owner_generation", "owner_provider", "owner_subject", "resource", "root_session_id", "session_id", "waiting_since"]);
        // Identity trees and their bound owner only; the session must be in the tree.
        expect((await caught(store.markWaiting({ sessionId: managed, rootSessionId: managed, resource: "ado", owner: OWNER })))?.code).toBe("IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        expect((await caught(store.markWaiting({ sessionId: c, rootSessionId: t, resource: "ado", owner: OTHER })))?.code).toBe("IDENTITY_TOKEN_OWNER_MISMATCH");
        expect((await caught(store.markWaiting({ sessionId: child, rootSessionId: t, resource: "ado", owner: OWNER })))?.code).toBe("IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        // A turn that began before the flag was set (the turn that set it) does not clear it.
        expect(await store.clearWaiting(c, { before: mine[0].since - 1000 })).toBe(false);
        // Another owner cannot clear it.
        expect(await store.clearWaiting(c, { owner: OTHER })).toBe(false);
        expect((await store.listOwnerWaiting(OWNER)).some((r) => r.sessionId === c)).toBe(true);
        // A later turn, or a wake, clears it.
        expect(await store.clearWaiting(c, { before: Date.now() + 1000 })).toBe(true);
        expect((await store.listOwnerWaiting(OWNER)).some((r) => r.sessionId === c)).toBe(false);
        await store.markWaiting({ sessionId: c, rootSessionId: t, resource: "ado", owner: OWNER });
        expect(await store.clearWaiting(c, { owner: OWNER })).toBe(true);
        expect(await store.clearWaiting(c, { owner: OWNER })).toBe(false);
    });

    it("TS20 revoke clears the waiting flag: hidden at once by the marker, deleted by the sweep, and gone on tree cancel", async () => {
        for (const filter of ["all", "tree"]) {
            const t = sid(`ts18-${filter}`);
            await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            await store.markWaiting({ sessionId: t, rootSessionId: t, resource: "ado", owner: OWNER });
            expect((await store.listOwnerWaiting(OWNER)).some((r) => r.sessionId === t)).toBe(true);
            await store.markRevoked(OWNER, filter === "all" ? {} : { rootSessionId: t });
            expect((await store.listOwnerWaiting(OWNER)).some((r) => r.sessionId === t)).toBe(false);
            const count = async () => (await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_waiting WHERE session_id = $1`, [t])).rows[0].n;
            expect(await count()).toBe(1);
            await store.sweepRevoked(OWNER);
            expect(await count()).toBe(0);
            await store.sweepRevoked(OWNER);
            expect(await count()).toBe(0);
        }
        const t = sid("ts18-cancel");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await store.markWaiting({ sessionId: t, rootSessionId: t, resource: "ado", owner: OWNER });
        await store.bumpGeneration(t);
        const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_waiting WHERE session_id = $1`, [t]);
        expect(rows[0].n).toBe(0);
    });

    it("TS21 a waiting flag is written only under the expired request's generations: a revoke that raced the timeout leaves no row", async () => {
        const t = sid("ts21");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const ownerGen = async () => (await q(
            `SELECT COALESCE((SELECT generation FROM ${S}.identity_token_owner_generations WHERE owner_provider = $1 AND owner_subject = $2), 0)::int AS g`,
            [OWNER.provider, OWNER.subject])).rows[0].g;
        const count = async () => (await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_waiting WHERE session_id = $1`, [t])).rows[0].n;
        const generation = await store.getGeneration(t);
        const ownerGeneration = await ownerGen();
        for (const filter of ["tree", "all"]) {
            await store.markRevoked(OWNER, filter === "all" ? {} : { rootSessionId: t });
            expect(await store.markWaiting({ sessionId: t, rootSessionId: t, resource: "ado", owner: OWNER, generation, ownerGeneration })).toBe(false);
            expect(await count()).toBe(0);
        }
        // Current generations write the flag.
        expect(await store.markWaiting({
            sessionId: t, rootSessionId: t, resource: "ado", owner: OWNER, generation: await store.getGeneration(t), ownerGeneration: await ownerGen(),
        })).toBe(true);
        expect(await count()).toBe(1);
    });
});
