/**
 * Identity sessions — the PG token-broker store (migration 0116).
 *
 * Requests, single-use encrypted handoffs with a 2-minute TTL, and the
 * encrypted token store bound to (tree, resource, owner). Only identity trees can
 * hold rows; a soft-deleted tree loses its stored tokens. A canary token driven
 * through the real broker never appears in any CMS table in plaintext.
 *
 * DB-only (no workers, no LLM): throwaway schema, full migration chain.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-token-store.test.js
 */

import crypto from "node:crypto";
import { ensureTestCatalogSchema } from "../helpers/local-env.js";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { createPgIdentityTokenStore } from "../../dist/identity-token-store.js";
import { createIdentityTokenBroker } from "../../dist/identity-token-broker.js";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { createFixtureKeyProvider, fixtureKeyProviderEnv, fixtureVault, resetFixtureVault, identityTokenHandoffBinding, FIXTURE_RESOURCES_JSON, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { resolveIdentityTokenResources } from "../../dist/identity-token-resources.js";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { runMigrations } from "../../dist/pg-migrator.js";
import { admittedUserRootCreates, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { rootBinding } from "../helpers/identity-root.mjs";

const DATABASE_URL = process.env.DATABASE_URL;
const SCHEMA = `tidtok_${Date.now().toString(36)}`;
const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJzY3AiOiJ2c28uY29kZSB2c28ud29yayJ9.CANARY-s2-store-canary-sig";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const OTHER = Object.freeze({ provider: "entra", subject: "oid-bob" });
const ownerInfo = (o) => ({ ...o, email: `${o.subject}@example.test`, displayName: o.subject });
let seq = 0;
const sid = (tag) => `idtok-${tag}-${Date.now().toString(36)}-${++seq}`;

async function caught(promise) {
    try { await promise; } catch (err) { return err; }
    return null;
}

describe.skipIf(!DATABASE_URL)("identity token store (migration 0116)", () => {
    let catalog, pool, store, keyProvider;
    let tree, child, managed;
    const S = `"${SCHEMA}"`;
    const q = (text, values = []) => pool.query(text, values);
    const binding = (purpose, root = tree, owner = OWNER) => ({
        purpose, rootSessionId: root, resource: "example-api", ownerProvider: owner.provider, ownerSubject: owner.subject,
    });
    /** A pending request on a tree, read back as the store holds it. */
    async function newRequest(root = tree, session = root, action = "x") {
        const requestId = crypto.randomUUID();
        await store.createRequest({
            requestId, sessionId: session, rootSessionId: root, resource: "example-api", owner: OWNER,
            action, agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
        });
        return store.getRequest(requestId);
    }
    /** The handoff the portal would seal for exactly this request, as a current (versioned bearer) credential. */
    const sealFor = (request, tokenExpiresAt, token = CANARY) =>
        sealIdentityToken(keyProvider, identityTokenHandoffBinding(request, tokenExpiresAt), token, BEARER_CREDENTIAL);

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
        useRunAsMeRegistry(); // the deployment registers user: Run-as-me sessions can be created
        await ensureTestCatalogSchema(SCHEMA, { store: DATABASE_URL });
        catalog = admittedUserRootCreates(await PgSessionCatalog.create(DATABASE_URL, SCHEMA));
        await catalog.initialize();
        const { default: pg } = await import("pg");
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        // Migration 0116 fences token rows to connections that carry the release epoch, as the catalog pool sets it.
        pool.on("connect", (client) => client.query("SELECT set_config('pilotswarm.identity_epoch', '1', false)"));
        store = createPgIdentityTokenStore({ pool, schema: SCHEMA });
        keyProvider = createFixtureKeyProvider();

        tree = sid("tree");
        child = sid("child");
        managed = sid("managed");
        await catalog.createSession(tree, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        await catalog.createSession(child, { model: "m", parentSessionId: tree, owner: ownerInfo(OWNER) });
        await catalog.createSession(managed, { model: "m", owner: ownerInfo(OWNER), ...rootBinding() });
    });

    afterAll(async () => {
        useRunAsMeRegistry(false);
        try {
            await pool?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
            await pool?.end();
        } finally {
            await catalog?.close?.();
        }
    });

    it("TS01 migration 0116 creates the request, handoff, token, generation and stop tables", async () => {
        const { rows } = await q(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND (table_name LIKE 'identity\\_token\\_%' OR table_name = 'identity_tokens') ORDER BY table_name COLLATE "C"`,
            [SCHEMA]);
        expect(rows.map((r) => r.table_name)).toEqual(["identity_token_generations", "identity_token_handoffs", "identity_token_owner_generations", "identity_token_requests", "identity_token_stop", "identity_token_waiting", "identity_tokens"]);
        const { rows: v } = await q(`SELECT version, name FROM ${S}.schema_migrations WHERE version = '0116'`);
        expect(v.map((r) => `${r.version}:${r.name}`)).toEqual(["0116:identity_token_store"]);
        // A handoff answers exactly one request: it is keyed by the request id.
        const { rows: pk } = await q(
            `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
              WHERE i.indrelid = '${S}.identity_token_handoffs'::regclass AND i.indisprimary`);
        expect(pk.map((r) => r.attname)).toEqual(["request_id"]);
    });

    it("TS02 requests: identity trees only; the request names its tree, resource and owner", async () => {
        const requestId = crypto.randomUUID();
        await store.createRequest({
            requestId, sessionId: child, rootSessionId: tree, resource: "example-api", owner: OWNER,
            action: "read repo", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
        });
        const got = await store.getRequest(requestId);
        expect(got).toMatchObject({ requestId, sessionId: child, rootSessionId: tree, resource: "example-api", status: "pending" });
        expect(got.owner).toEqual(OWNER);

        // A managed session cannot hold a request, a handoff or a token row (DB backstop).
        const err = await caught(store.createRequest({
            requestId: crypto.randomUUID(), sessionId: managed, rootSessionId: managed, resource: "example-api", owner: OWNER,
            action: "x", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
        }));
        expect(`${err?.code ?? ""} ${err?.message ?? ""}`).toMatch(/IDENTITY_TOKEN_NOT_IDENTITY_TREE/);
        // The owner must be the tree's bound owner.
        const err2 = await caught(store.createRequest({
            requestId: crypto.randomUUID(), sessionId: tree, rootSessionId: tree, resource: "example-api", owner: OTHER,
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

    it("TS04 handoff TTL is at most 24 hours; an expired handoff is never served and is purged", async () => {
        const request = await newRequest();
        const requestId = request.requestId;
        const envelope = await sealFor(request, Date.now() + 3_600_000);
        const tooLong = await caught(store.writeHandoff({ requestId, status: "approved", envelope, tokenExpiresAt: Date.now() + 3_600_000, ttlMs: 25 * 3_600_000 }));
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

    it("TS04b a deferred sign-in: a 12-hour request is found open, and its answer outlives 2 minutes", async () => {
        const root = sid("ts04b");
        await catalog.createSession(root, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const requestId = crypto.randomUUID();
        await store.createRequest({
            requestId, sessionId: root, rootSessionId: root, resource: "example-api", owner: OWNER,
            action: "deferred", agent: "generic", kind: "approval", expiresAt: Date.now() + 12 * 3_600_000,
        });
        const open = await store.findOpenRequest(root, "example-api", OWNER, Date.now());
        expect(open).toMatchObject({ requestId, status: "pending", action: "deferred" });
        expect(open.expiresAt).toBeGreaterThan(Date.now() + 11 * 3_600_000);
        expect(await store.findOpenRequest(root, "example-api", OTHER, Date.now())).toBeNull();
        expect(await store.findOpenRequest(root, "other-api", OWNER, Date.now())).toBeNull();

        const request = await store.getRequest(requestId);
        const tokenExpiresAt = Date.now() + 3_600_000;
        await store.writeHandoff({ requestId, status: "approved", envelope: await sealFor(request, tokenExpiresAt), tokenExpiresAt, ttlMs: 3 * 3_600_000 });
        expect((await store.findOpenRequest(root, "example-api", OWNER, Date.now())).status).toBe("answered");
        // Served 2 hours after the answer: the old 2-minute bound no longer applies.
        const taken = await store.takeHandoff(requestId, Date.now() + 2 * 3_600_000);
        expect(taken?.status).toBe("approved");

        // A revoke ends the open request.
        const again = crypto.randomUUID();
        await store.createRequest({
            requestId: again, sessionId: root, rootSessionId: root, resource: "example-api", owner: OWNER,
            action: "deferred", agent: "generic", kind: "approval", expiresAt: Date.now() + 12 * 3_600_000,
        });
        await store.bumpGeneration(root);
        expect(await store.findOpenRequest(root, "example-api", OWNER, Date.now())).toBeNull();
    });

    it("TS05 stored tokens: upsert, read, revoke; bound by key (tree, resource, owner)", async () => {
        const envelope = await sealIdentityToken(keyProvider, binding("cache"), CANARY);
        const expiresAt = Date.now() + 50 * 60_000;
        await store.putStoredToken({ rootSessionId: tree, resource: "example-api", owner: OWNER, envelope, expiresAt });
        await store.putStoredToken({ rootSessionId: tree, resource: "example-api", owner: OWNER, envelope, expiresAt: expiresAt + 1 });
        const got = await store.getStoredToken(tree, "example-api", OWNER);
        expect(got.envelope).toEqual(envelope);
        expect(got.expiresAt).toBe(expiresAt + 1);
        expect(await store.getStoredToken(tree, "example-api", OTHER)).toBeNull();
        expect(await store.getStoredToken(tree, "other-api", OWNER)).toBeNull();

        // The cleanup of an expired token names the expiry it read: a grant that expires later stays.
        expect(await store.revokeStoredToken(tree, "example-api", OWNER, { expiresAtMost: got.expiresAt - 1 })).toBe(false);
        expect(await store.revokeStoredToken(tree, "example-api", OWNER)).toBe(true);
        expect(await store.getStoredToken(tree, "example-api", OWNER)).toBeNull();
    });

    it("TS06 deleting the tree removes its stored tokens, requests and handoffs", async () => {
        const gone = sid("gone");
        await catalog.createSession(gone, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const envelope = await sealIdentityToken(keyProvider, binding("cache", gone), CANARY);
        await store.putStoredToken({ rootSessionId: gone, resource: "example-api", owner: OWNER, envelope, expiresAt: Date.now() + 60_000 });
        await catalog.softDeleteSession(gone);
        expect(await store.getStoredToken(gone, "example-api", OWNER)).toBeNull();
        const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [gone]);
        expect(rows[0].n).toBe(0);
    });

    it("TS07 copying a token row to another tree fails to decrypt (binding in the AAD)", async () => {
        const other = sid("other");
        await catalog.createSession(other, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const envelope = await sealIdentityToken(keyProvider, binding("cache"), CANARY);
        await store.putStoredToken({ rootSessionId: tree, resource: "example-api", owner: OWNER, envelope, expiresAt: Date.now() + 50 * 60_000 });
        await q(
            `INSERT INTO ${S}.identity_tokens (root_session_id, resource, owner_provider, owner_subject, envelope, expires_at, writer_epoch)
             SELECT $2, resource, owner_provider, owner_subject, envelope, expires_at, 1 FROM ${S}.identity_tokens WHERE root_session_id = $1`,
            [tree, other]);
        const broker = createIdentityTokenBroker({
            store, keyProvider, resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }),
            recordEvent: async () => {}, approvalTimeoutMs: 1, pollMs: 1, env: fixtureKeyProviderEnv(),
        });
        const err = await caught(broker.getToken({ sessionId: other, rootSessionId: other, owner: OWNER, resourceKey: "example-api", action: "x", agent: "generic" }));
        expect(err?.code).toMatch(/^IDENTITY_/);
        expect(String(err?.message)).not.toContain(CANARY);
        await store.revokeStoredToken(tree, "example-api", OWNER);
        await store.revokeStoredToken(other, "example-api", OWNER);
    });

    it("TS09 canary token and DEKs: a child's approval answered in the root, deny, a handoff for another request, revoke in flight and timeout leave neither in any table, dump, event or error", async () => {
        resetFixtureVault();
        const deks = [];
        fixtureVault.onDek = (dek) => deks.push(Buffer.from(dek));
        const t2 = sid("ts09");
        await catalog.createSession(t2, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const c2 = sid("ts09-child");
        await catalog.createSession(c2, { model: "m", parentSessionId: t2, owner: ownerInfo(OWNER) });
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
            await store.revokeStoredToken(t2, "example-api", OWNER);
            // The approval comes from a child; every other outcome from the root itself.
            const session = name === "approve" ? c2 : t2;
            const recipients = [];
            const broker = createIdentityTokenBroker({
                store, keyProvider, resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }), env: fixtureKeyProviderEnv(),
                recordEvent: async (sessionId, event) => {
                    events.push(event);
                    recipients.push({ sessionId, eventType: event.eventType });
                    await catalog.recordEvents(sessionId, [event]);
                    // The portal answers the request in the root view, where the owner sees it.
                    if (answer && sessionId === t2) await answer(await store.getRequest(event.data.requestId));
                },
                pollMs: 5, approvalTimeoutMs: 300,
            });
            const call = () => broker.getToken({ sessionId: session, rootSessionId: t2, owner: OWNER, resourceKey: "example-api", action: name, agent: "generic" });
            const err = await caught(call());
            outcomes[name] = err ? err.code : "ok";
            if (err) errors.push(err);
            if (name !== "approve") continue;
            expect(recipients).toEqual([
                { sessionId: c2, eventType: "identity.token_approval_requested" },
                { sessionId: t2, eventType: "identity.token_approval_requested" },
            ]);
            const { token } = await call();
            expect(String(token)).toBe("[REDACTED]");
            expect(JSON.stringify({ token })).not.toContain(CANARY);
            expect(token.reveal()).toBe(CANARY);
            // The second call above hit the token store: no new event.
            expect(recipients.length).toBe(2);
            const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [t2]);
            expect(rows[0].n).toBe(1);
        }
        expect(outcomes).toEqual({
            approve: "ok",
            deny: "IDENTITY_TOKEN_APPROVAL_DENIED",
            otherAction: "IDENTITY_TOKEN_DECRYPT_FAILED",
            revokeInFlight: "IDENTITY_TOKEN_REVOKED",
            timeout: "IDENTITY_TOKEN_APPROVAL_TIMEOUT",
        });
        // Revoke in flight left no stored token behind.
        expect(await store.getStoredToken(t2, "example-api", OWNER)).toBeNull();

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

    it("TS10 revoke bumps the generation: pending requests and handoffs die, and an older-generation token write is refused", async () => {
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
        expect(await store.putStoredToken({ rootSessionId: t3, resource: "example-api", owner: OWNER, envelope, expiresAt: Date.now() + 60_000, generation: before })).toBe(false);
        expect(await store.getStoredToken(t3, "example-api", OWNER)).toBeNull();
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
        await store.putStoredToken({ rootSessionId: mine, resource: "example-api", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", mine), CANARY), expiresAt });
        await store.putStoredToken({ rootSessionId: theirs, resource: "example-api", owner: OTHER, envelope: await sealIdentityToken(keyProvider, binding("cache", theirs, OTHER), CANARY), expiresAt });

        const listed = (await store.listOwnerTokens(OWNER)).filter((r) => r.rootSessionId === mine || r.rootSessionId === theirs);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ rootSessionId: mine, title: "My work items", resource: "example-api", expiresAt, lastServedAt: null });
        expect(Number.isFinite(listed[0].lastApprovedAt)).toBe(true);
        expect(Object.keys(listed[0]).sort()).toEqual(["expiresAt", "lastApprovedAt", "lastServedAt", "resource", "rootSessionId", "title"]);
        expect(JSON.stringify(listed)).not.toContain(CANARY);

        expect(await store.getStoredToken(mine, "example-api", OWNER)).not.toBeNull();
        const [used] = (await store.listOwnerTokens(OWNER)).filter((r) => r.rootSessionId === mine);
        expect(Number.isFinite(used.lastServedAt)).toBe(true);

        // Another owner cannot mark my tree; nothing moves.
        const genBefore = await store.getGeneration(mine);
        expect(await store.markRevoked(OTHER, { rootSessionId: mine })).toMatchObject({ rootSessionIds: [] });
        expect(await store.getGeneration(mine)).toBe(genBefore);
        expect(await store.getStoredToken(mine, "example-api", OWNER)).not.toBeNull();

        // My revoke of one tree is a marker: the row is refused at once, and stays until the sweep.
        const pending = await newRequest(mine);
        expect(await store.markRevoked(OWNER, { rootSessionId: mine })).toMatchObject({ rootSessionIds: [mine] });
        expect(await store.getGeneration(mine)).toBe(genBefore + 1);
        expect(await store.getRequest(pending.requestId)).toBeNull();
        expect(await store.getStoredToken(mine, "example-api", OWNER)).toBeNull();
        expect((await store.listOwnerTokens(OWNER)).some((r) => r.rootSessionId === mine)).toBe(false);
        const { rows: kept } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [mine]);
        expect(kept[0].n).toBe(1);
        expect(await store.getStoredToken(theirs, "example-api", OTHER)).not.toBeNull();

        // Revoke all: every row of mine, none of theirs.
        await store.putStoredToken({ rootSessionId: mine, resource: "example-api", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", mine), CANARY), expiresAt });
        expect(await store.getStoredToken(mine, "example-api", OWNER)).not.toBeNull();
        await store.markRevoked(OWNER, {});
        expect((await store.listOwnerTokens(OWNER)).length).toBe(0);
        expect(await store.getStoredToken(mine, "example-api", OWNER)).toBeNull();
        expect(await store.getStoredToken(theirs, "example-api", OTHER)).not.toBeNull();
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
                requestId, sessionId: session, rootSessionId: root, resource: "example-api", owner,
                action: "read", agent: "generic", kind: "approval", expiresAt, context,
            });
            return requestId;
        };
        const fromChild = await make(rootA, childA, {
            context: {
                askingSessionTitle: "Helper", promptExcerpt: "List my items", toolName: "example_rest", provider: "Example API",
                target: "org", maskedCall: "GET /{account}/{project}/items/query",
                httpMethod: "GET", httpRoute: "/x", httpPath: "/org/Secret/items/query", resourceOrganization: "org", resourceProject: "Secret",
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
            sessionId: childA, rootSessionId: rootA, resource: "example-api", action: "read", agent: "generic", kind: "approval",
        });
        expect(child.context).toEqual({
            toolName: "example_rest", provider: "Example API", target: "org", maskedCall: "GET /{account}/{project}/items/query",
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

    it("TS13 F2 High: a pending approval on a cold tree (no token row) is refused after revoke, before the sweep runs", async () => {
        for (const filter of ["all", "tree"]) {
            const cold = sid(`ts13-${filter}`);
            await catalog.createSession(cold, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            const request = await newRequest(cold);
            expect(request).not.toBeNull();
            const { rows: none } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [cold]);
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
        // A token write under the old owner generation is refused.
        const envelope = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        expect(await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope, expiresAt: Date.now() + 60_000, generation: request.generation, ownerGeneration: request.ownerGeneration })).toBe(false);

        // Broker level: the owner approves, then revokes before the worker takes the handoff.
        let step = 0;
        const broker = createIdentityTokenBroker({
            store, keyProvider, resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }), recordEvent: async () => {}, pollMs: 1, env: fixtureKeyProviderEnv(),
            sleep: async () => {
                if (step++ !== 0) return;
                const { rows } = await q(`SELECT request_id FROM ${S}.identity_token_requests WHERE root_session_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`, [t]);
                const live = await store.getRequest(rows[0].request_id);
                await store.writeHandoff({ requestId: live.requestId, status: "approved", envelope: await sealFor(live, tokenExpiresAt), tokenExpiresAt, generation: live.generation });
                await store.markRevoked(OWNER, {});
            },
        });
        const err = await caught(broker.getToken({ sessionId: t, rootSessionId: t, owner: OWNER, resourceKey: "example-api", action: "x", agent: "generic" }));
        expect(err?.code).toBe("IDENTITY_TOKEN_REVOKED");
        expect(await store.getStoredToken(t, "example-api", OWNER)).toBeNull();
        const { rows: cached } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [t]);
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
        await store.putStoredToken({ rootSessionId: a, resource: "example-api", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", a), CANARY), expiresAt });
        await store.putStoredToken({ rootSessionId: theirs, resource: "example-api", owner: OTHER, envelope: await sealIdentityToken(keyProvider, binding("cache", theirs, OTHER), CANARY), expiresAt });
        await newRequest(b);
        const answered = await newRequest(a);
        await store.writeHandoff({ requestId: answered.requestId, status: "denied", generation: answered.generation });
        const theirRequestId = crypto.randomUUID();
        await store.createRequest({ requestId: theirRequestId, sessionId: theirs, rootSessionId: theirs, resource: "example-api", owner: OTHER, action: "x", agent: "g", kind: "approval", expiresAt: Date.now() + 120_000 });

        await store.markRevoked(OWNER, {});
        expect((await store.getRevokeStatus(OWNER)).state).toBe("revoking");
        const snapshot = async () => {
            const out = {};
            for (const t of ["identity_token_requests", "identity_token_handoffs", "identity_tokens"]) {
                const { rows } = await q(`SELECT root_session_id, resource FROM ${S}.${t} WHERE root_session_id = ANY($1) ORDER BY 1, 2`, [[a, b, theirs]]);
                out[t] = rows;
            }
            return out;
        };
        const first = await store.sweepRevoked(OWNER);
        expect(first.requests + first.handoffs + first.tokens).toBeGreaterThanOrEqual(4);
        const afterFirst = await snapshot();
        const second = await store.sweepRevoked(OWNER);
        expect(second).toEqual({ requests: 0, handoffs: 0, tokens: 0 });
        expect(await snapshot()).toEqual(afterFirst);
        expect(afterFirst.identity_tokens.map((r) => r.root_session_id)).toEqual([theirs]);
        expect(afterFirst.identity_token_requests.map((r) => r.root_session_id)).toEqual([theirs]);
        expect(afterFirst.identity_token_handoffs).toEqual([]);
        expect((await store.getRevokeStatus(OWNER)).state).toBe("revoked");
        expect(await store.getRequest(theirRequestId)).not.toBeNull();
        expect(await store.getStoredToken(theirs, "example-api", OTHER)).not.toBeNull();
    });

    it("TS16 F2 Low: last served is stamped only when a live token is read; last approved moves on each new approval", async () => {
        const t = sid("ts16");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const envelope = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope, expiresAt: Date.now() + 50 * 60_000 });
        const { rows: first } = await q(`SELECT updated_at FROM ${S}.identity_tokens WHERE root_session_id = $1`, [t]);
        await q(`UPDATE ${S}.identity_tokens SET created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour' WHERE root_session_id = $1`, [t]);
        await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope, expiresAt: Date.now() + 55 * 60_000 });
        const [row] = (await store.listOwnerTokens(OWNER)).filter((r) => r.rootSessionId === t);
        expect(row.lastApprovedAt).toBeGreaterThanOrEqual(new Date(first[0].updated_at).getTime() - 1000);
        // An expired row is still returned to the broker (to renew), but is not "served".
        await q(`UPDATE ${S}.identity_tokens SET expires_at = now() - interval '1 second', last_used_at = NULL WHERE root_session_id = $1`, [t]);
        expect(await store.getStoredToken(t, "example-api", OWNER)).not.toBeNull();
        const { rows } = await q(`SELECT last_used_at FROM ${S}.identity_tokens WHERE root_session_id = $1`, [t]);
        expect(rows[0].last_used_at).toBeNull();
    });

    it("TS17 F2 High re-review: the stored-token read names its generations, and the dispatch check refuses them after a per-tree or owner-wide revoke", async () => {
        for (const scope of ["tree", "all"]) {
            const t = sid(`ts17-${scope}`);
            const other = sid(`ts17-${scope}-other`);
            await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            await catalog.createSession(other, { model: "m", owner: ownerInfo(OTHER), identityMode: "user" });
            await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: await sealIdentityToken(keyProvider, binding("cache", t), CANARY), expiresAt: Date.now() + 50 * 60_000 });
            await store.putStoredToken({ rootSessionId: other, resource: "example-api", owner: OTHER, envelope: await sealIdentityToken(keyProvider, binding("cache", other, OTHER), CANARY), expiresAt: Date.now() + 50 * 60_000 });
            const read = await store.getStoredToken(t, "example-api", OWNER);
            expect(Number.isInteger(read.generation)).toBe(true);
            expect(Number.isInteger(read.ownerGeneration)).toBe(true);
            const lease = { rootSessionId: t, owner: OWNER, generation: read.generation, ownerGeneration: read.ownerGeneration };
            const theirs = await store.getStoredToken(other, "example-api", OTHER);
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
        await store.markWaiting({ sessionId: c, rootSessionId: t, resource: "example-api", owner: OWNER });
        const mine = (await store.listOwnerWaiting(OWNER)).filter((r) => r.rootSessionId === t);
        expect(mine.map((r) => [r.sessionId, r.rootSessionId, r.resource])).toEqual([[c, t, "example-api"]]);
        expect(Number.isFinite(mine[0].since)).toBe(true);
        expect(Object.keys(mine[0]).sort()).toEqual(["resource", "rootSessionId", "sessionId", "since"]);
        expect((await store.listOwnerWaiting(OTHER)).some((r) => r.rootSessionId === t)).toBe(false);
        // Marking again keeps one row per session.
        await store.markWaiting({ sessionId: c, rootSessionId: t, resource: "example-api", owner: OWNER });
        const { rows: one } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_waiting WHERE session_id = $1`, [c]);
        expect(one[0].n).toBe(1);
        // Only free-text-free columns.
        const { rows: cols } = await q(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'identity_token_waiting' ORDER BY 1`, [SCHEMA]);
        expect(cols.map((r) => r.column_name)).toEqual(["generation", "owner_generation", "owner_provider", "owner_subject", "resource", "root_session_id", "session_id", "waiting_since"]);
        // Identity trees and their bound owner only; the session must be in the tree.
        expect((await caught(store.markWaiting({ sessionId: managed, rootSessionId: managed, resource: "example-api", owner: OWNER })))?.code).toBe("IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        expect((await caught(store.markWaiting({ sessionId: c, rootSessionId: t, resource: "example-api", owner: OTHER })))?.code).toBe("IDENTITY_TOKEN_OWNER_MISMATCH");
        expect((await caught(store.markWaiting({ sessionId: child, rootSessionId: t, resource: "example-api", owner: OWNER })))?.code).toBe("IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        // A turn that began before the flag was set (the turn that set it) does not clear it.
        expect(await store.clearWaiting(c, { before: mine[0].since - 1000 })).toBe(false);
        // Another owner cannot clear it.
        expect(await store.clearWaiting(c, { owner: OTHER })).toBe(false);
        expect((await store.listOwnerWaiting(OWNER)).some((r) => r.sessionId === c)).toBe(true);
        // A later turn, or a wake, clears it.
        expect(await store.clearWaiting(c, { before: Date.now() + 1000 })).toBe(true);
        expect((await store.listOwnerWaiting(OWNER)).some((r) => r.sessionId === c)).toBe(false);
        await store.markWaiting({ sessionId: c, rootSessionId: t, resource: "example-api", owner: OWNER });
        expect(await store.clearWaiting(c, { owner: OWNER })).toBe(true);
        expect(await store.clearWaiting(c, { owner: OWNER })).toBe(false);
    });

    it("TS20 revoke clears the waiting flag: hidden at once by the marker, deleted by the sweep, and gone on tree cancel", async () => {
        for (const filter of ["all", "tree"]) {
            const t = sid(`ts18-${filter}`);
            await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            await store.markWaiting({ sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER });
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
        await store.markWaiting({ sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER });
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
            expect(await store.markWaiting({ sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER, generation, ownerGeneration })).toBe(false);
            expect(await count()).toBe(0);
        }
        // Current generations write the flag.
        expect(await store.markWaiting({
            sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER, generation: await store.getGeneration(t), ownerGeneration: await ownerGen(),
        })).toBe(true);
        expect(await count()).toBe(1);
    });
    it("TS22 a stored requestedScope that is not already canonical reads as unbound on both read paths", async () => {
        const t = sid("ts22");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const make = async (requestedScope) => {
            const requestId = crypto.randomUUID();
            await store.createRequest({
                requestId, sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER,
                action: "read", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000, context: { requestedScope: "code.read items.read" },
            });
            // Write the raw value straight into the row, as a legacy or tampered row would hold it.
            await q(`UPDATE ${S}.identity_token_requests SET context = jsonb_set(context, '{requestedScope}', to_jsonb($2::text)) WHERE request_id = $1`, [requestId, requestedScope]);
            return requestId;
        };
        const good = await make("code.read items.read");
        const padded = [
            await make(" code.read items.read"), await make("code.read items.read "), await make("code.read  items.read"), await make("\tcode.read items.read"),
        ];
        expect((await store.getRequest(good)).requestedScope).toBe("code.read items.read");
        const listed = (await store.listOwnerPendingRequests(OWNER)).filter((r) => r.rootSessionId === t);
        expect(listed.find((r) => r.requestId === good).context.requestedScope).toBe("code.read items.read");
        for (const id of padded) {
            expect(await store.getRequest(id)).not.toHaveProperty("requestedScope");
            expect(listed.find((r) => r.requestId === id).context).not.toHaveProperty("requestedScope");
        }
    });
    it("TS23 RENEWAL-RACE: a refused token row is evicted only at its own version; the eviction kills older renewals and handoffs", async () => {
        const t = sid("ts23");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const expiresAt = Date.now() + 50 * 60_000;
        const stale = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        const fresh = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: stale, expiresAt, generation: 0 });
        // A renewal replaced the row after the refused read: the stale version is gone, nothing changes.
        await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: fresh, expiresAt, generation: 0 });
        expect(await store.evictStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, generation: 0, envelope: stale })).toBe(false);
        expect(await store.evictStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, generation: 1, envelope: fresh })).toBe(false);
        expect(await store.evictStoredToken({ rootSessionId: t, resource: "example-api", owner: OTHER, generation: 0, envelope: fresh })).toBe(false);
        expect((await store.getStoredToken(t, "example-api", OWNER)).envelope).toEqual(fresh);
        expect(await store.getGeneration(t)).toBe(0);
        // A renewal request and its handoff are outstanding under generation 0 when the row is evicted.
        const request = await newRequest(t);
        const tokenExpiresAt = Date.now() + 3_600_000;
        await store.writeHandoff({ requestId: request.requestId, status: "approved", envelope: await sealFor(request, tokenExpiresAt), tokenExpiresAt, ttlMs: 120_000, generation: request.generation });
        expect(await store.evictStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, generation: 0, envelope: fresh })).toBe(true);
        expect(await store.getGeneration(t)).toBe(1);
        expect(await store.getStoredToken(t, "example-api", OWNER)).toBeNull();
        expect(await store.takeHandoff(request.requestId, Date.now())).toBeNull();
        // The renewal commits late, under the old generation: refused.
        expect(await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: fresh, expiresAt, generation: 0 })).toBe(false);
        expect(await store.getStoredToken(t, "example-api", OWNER)).toBeNull();
        // Evicting the same version twice is a no-op.
        expect(await store.evictStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, generation: 0, envelope: fresh })).toBe(false);
        expect(await store.getGeneration(t)).toBe(1);
    });
    /** Until a statement on the token tables is waiting on a lock held by another connection. */
    async function untilBlocked() {
        for (let i = 0; i < 400; i++) {
            const { rows } = await q(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%identity_token%'`);
            if (rows[0].n > 0) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error("no statement became blocked");
    }

    it("TS24 RENEWAL-RACE two connections, replacement wins: a renewal holding its write when the eviction starts survives it", async () => {
        const { default: pg } = await import("pg");
        const t = sid("ts24");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const expiresAt = Date.now() + 50 * 60_000;
        const stale = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        const fresh = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: stale, expiresAt, generation: 0 });
        const renewal = new pg.Client({ connectionString: DATABASE_URL });
        await renewal.connect();
        const evictPool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        try {
            await renewal.query("BEGIN");
            const renewing = createPgIdentityTokenStore({ pool: { query: (text, values) => renewal.query(text, values) }, schema: SCHEMA });
            expect(await renewing.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: fresh, expiresAt, generation: 0 })).toBe(true);
            const evicting = createPgIdentityTokenStore({ pool: evictPool, schema: SCHEMA })
                .evictStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, generation: 0, envelope: stale });
            await untilBlocked();
            await renewal.query("COMMIT");
            expect(await evicting).toBe(false);
            expect((await store.getStoredToken(t, "example-api", OWNER)).envelope).toEqual(fresh);
            expect(await store.getGeneration(t)).toBe(0);
        } finally {
            await renewal.end();
            await evictPool.end();
        }
    });

    it("TS25 RENEWAL-RACE two connections, eviction wins: an old-generation write waiting on the eviction is refused and leaves no row", async () => {
        const { default: pg } = await import("pg");
        const t = sid("ts25");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const expiresAt = Date.now() + 50 * 60_000;
        const stale = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        const fresh = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
        await store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: stale, expiresAt, generation: 0 });
        const evictPool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        let atCommit, release;
        const reached = new Promise((resolve) => { atCommit = resolve; });
        const gate = new Promise((resolve) => { release = resolve; });
        // The eviction's COMMIT is held until the old-generation renewal is waiting on it.
        const gated = {
            query: (text, values) => evictPool.query(text, values),
            async connect() {
                const c = await evictPool.connect();
                return {
                    async query(text, values) {
                        if (text === "COMMIT") { atCommit(); await gate; }
                        return c.query(text, values);
                    },
                    release: () => c.release(),
                };
            },
        };
        try {
            const evicting = createPgIdentityTokenStore({ pool: gated, schema: SCHEMA })
                .evictStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, generation: 0, envelope: stale });
            await reached;
            const renewing = store.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope: fresh, expiresAt, generation: 0 });
            await untilBlocked();
            release();
            expect(await evicting).toBe(true);
            expect(await renewing).toBe(false);
            expect(await store.getGeneration(t)).toBe(1);
            const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [t]);
            expect(rows[0].n).toBe(0);
        } finally {
            release();
            await evictPool.end();
        }
    });

    it("TS26 HANDOFF-DEADLINE: a request that expires while its answer waits on the tree lock is refused and leaves no handoff", async () => {
        const { default: pg } = await import("pg");
        const t = sid("ts26");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const requestId = crypto.randomUUID();
        await store.createRequest({
            requestId, sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER,
            action: "x", agent: "generic", kind: "approval", expiresAt: Date.now() + 1_500,
        });
        const request = await store.getRequest(requestId);
        const envelope = await sealFor(request, Date.now() + 3_600_000);
        const holder = new pg.Client({ connectionString: DATABASE_URL });
        await holder.connect();
        try {
            await holder.query("BEGIN");
            await holder.query(`SELECT ${S}.cms_identity_token_lock_tree($1)`, [t]);
            const answering = caught(store.writeHandoff({ requestId, status: "approved", envelope, tokenExpiresAt: Date.now() + 3_600_000, ttlMs: 120_000 }));
            await untilBlocked();
            while (Date.now() < request.expiresAt + 300) await new Promise((resolve) => setTimeout(resolve, 50));
            await holder.query("COMMIT");
            expect((await answering)?.code).toBe("IDENTITY_TOKEN_REQUEST_NOT_FOUND");
            const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_handoffs WHERE request_id = $1`, [requestId]);
            expect(rows[0].n).toBe(0);
        } finally {
            await holder.query("ROLLBACK").catch(() => {});
            await holder.end();
        }
    });

    it("TS29 HANDOFF-DEADLINE: a request that expires while its answer waits on the request row is refused and leaves no handoff", async () => {
        const { default: pg } = await import("pg");
        const t = sid("ts29");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const requestId = crypto.randomUUID();
        await store.createRequest({
            requestId, sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER,
            action: "x", agent: "generic", kind: "approval", expiresAt: Date.now() + 1_500,
        });
        const request = await store.getRequest(requestId);
        const envelope = await sealFor(request, Date.now() + 3_600_000);
        const holder = new pg.Client({ connectionString: DATABASE_URL });
        await holder.connect();
        try {
            // The request row, not the tree, is held: the answer passes the tree lock and waits on the row.
            await holder.query("BEGIN");
            await holder.query(`SELECT 1 FROM ${S}.identity_token_requests WHERE request_id = $1 FOR UPDATE`, [requestId]);
            const answering = caught(store.writeHandoff({ requestId, status: "approved", envelope, tokenExpiresAt: Date.now() + 3_600_000, ttlMs: 120_000 }));
            await untilBlocked();
            while (Date.now() < request.expiresAt + 300) await new Promise((resolve) => setTimeout(resolve, 50));
            await holder.query("COMMIT");
            expect((await answering)?.code).toBe("IDENTITY_TOKEN_REQUEST_NOT_FOUND");
            const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_handoffs WHERE request_id = $1`, [requestId]);
            expect(rows[0].n).toBe(0);
        } finally {
            await holder.query("ROLLBACK").catch(() => {});
            await holder.end();
        }
    });

    it("TS27 ROLLOUT-LOCKS: a token-row insert from an older writer is refused at once, without waiting on a held tree lock", async () => {
        const { default: pg } = await import("pg");
        const t = sid("ts27");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const holder = new pg.Client({ connectionString: DATABASE_URL });
        await holder.connect();
        try {
            await holder.query("BEGIN");
            await holder.query(`SELECT ${S}.cms_identity_token_lock_tree($1)`, [t]);
            const tables = {
                identity_token_requests: [`(request_id, session_id, root_session_id, resource, owner_provider, owner_subject, action, agent, kind, expires_at)`,
                    `($1, $2, $2, 'example-api', $3, $4, 'x', 'a', 'approval', now() + interval '1 minute')`, [crypto.randomUUID(), t, OWNER.provider, OWNER.subject]],
                identity_token_handoffs: [`(root_session_id, resource, owner_provider, owner_subject, request_id, status, expires_at)`,
                    `($1, 'example-api', $2, $3, $4, 'denied', now() + interval '1 minute')`, [t, OWNER.provider, OWNER.subject, crypto.randomUUID()]],
                identity_tokens: [`(root_session_id, resource, owner_provider, owner_subject, envelope, expires_at)`,
                    `($1, 'example-api', $2, $3, '{}'::jsonb, now() + interval '1 minute')`, [t, OWNER.provider, OWNER.subject]],
            };
            for (const [table, [cols, values, args]] of Object.entries(tables)) {
                const client = new pg.Client({ connectionString: DATABASE_URL });
                await client.connect();
                try {
                    await client.query("SET lock_timeout = '3s'");
                    const started = Date.now();
                    const err = await caught(client.query(`INSERT INTO ${S}.${table} ${cols} VALUES ${values}`, args));
                    expect(err?.message ?? "").toMatch(/IDENTITY_TOKEN_WRITER_OUTDATED/);
                    expect(Date.now() - started).toBeLessThan(2_000);
                } finally {
                    await client.end();
                }
            }
        } finally {
            await holder.query("ROLLBACK").catch(() => {});
            await holder.end();
        }
    });

    it("TS28 ROLLOUT-LOCKS: an older handoff writer (request row first) against a tree revoke: no deadlock, the revoke wins", async () => {
        const { default: pg } = await import("pg");
        const t = sid("ts28");
        await catalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
        const request = await newRequest(t);
        const old = new pg.Client({ connectionString: DATABASE_URL });
        await old.connect();
        try {
            await old.query("SET deadlock_timeout = '100ms'");
            // An older writeHandoff (no writer epoch): lock the request row by answering it, then insert the handoff.
            await old.query("BEGIN");
            const answered = await old.query(
                `UPDATE ${S}.identity_token_requests SET status = 'answered' WHERE request_id = $1 AND status = 'pending'
                  RETURNING root_session_id, resource, owner_provider, owner_subject, generation, owner_generation`, [request.requestId]);
            expect(answered.rows.length).toBe(1);
            const revoking = caught(store.bumpGeneration(t));
            await untilBlocked();
            const r = answered.rows[0];
            const err = await caught(old.query(
                `INSERT INTO ${S}.identity_token_handoffs
                    (root_session_id, resource, owner_provider, owner_subject, request_id, status, created_at, expires_at, generation, owner_generation)
                 VALUES ($1, $2, $3, $4, $5, 'denied', now(), now() + interval '1 minute', $6, $7)`,
                [r.root_session_id, r.resource, r.owner_provider, r.owner_subject, request.requestId, r.generation, r.owner_generation]));
            expect(err?.message ?? "").toMatch(/IDENTITY_TOKEN_WRITER_OUTDATED/);
            await old.query("ROLLBACK");
            expect(await revoking).toBe(null);
            expect(await store.getGeneration(t)).toBe(1);
            const { rows } = await q(`SELECT count(*)::int AS n FROM ${S}.identity_token_requests WHERE root_session_id = $1`, [t]);
            expect(rows[0].n).toBe(0);
        } finally {
            await old.query("ROLLBACK").catch(() => {});
            await old.end();
        }
    });
    it("TS32 WRITER-OUTDATED-CACHE: a worker without the release epoch (rollout overlap or rollback) serves no token and writes nothing", async () => {
        const { default: pg } = await import("pg");
        const schema = `${SCHEMA}_fence`;
        const F = `"${schema}"`;
        const role = `${schema}_app`;
        const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        // The application login: not a superuser, so row security applies to it.
        const asApp = (url) => { const u = new URL(url); u.searchParams.set("options", `-c role=${role}`); return u.toString(); };
        let newCatalog, oldPool;
        try {
            await runMigrations(admin, schema, CMS_MIGRATIONS(schema), 0x5151);
            await admin.query(`CREATE ROLE "${role}" NOLOGIN`);
            await admin.query(`GRANT USAGE ON SCHEMA ${F} TO "${role}"`);
            await admin.query(`GRANT ALL ON ALL TABLES IN SCHEMA ${F} TO "${role}"`);
            await admin.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${F} TO "${role}"`);
            await admin.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${F} TO "${role}"`);

            // This release sets the epoch on every catalog connection: it stores a token and holds its lease.
            newCatalog = admittedUserRootCreates(await PgSessionCatalog.create(asApp(DATABASE_URL), schema));
            const t = sid("ts32");
            await newCatalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            const current = newCatalog.identityTokenStore();
            const envelope = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
            const expiresAt = Date.now() + 50 * 60_000;
            const gen = await current.getGeneration(t);
            expect(await current.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope, expiresAt, generation: gen })).toBe(true);
            const warm = await current.getStoredToken(t, "example-api", OWNER);
            expect(warm.envelope).toEqual(envelope);
            const lease = { rootSessionId: t, owner: OWNER, generation: warm.generation, ownerGeneration: warm.ownerGeneration };
            expect(await current.isCurrent(lease)).toBe(true);

            // An older binary (still running during a rollout, or rolled back to) sets no release epoch.
            oldPool = new pg.Pool({ connectionString: asApp(DATABASE_URL), max: 1 });
            const old = createPgIdentityTokenStore({ pool: oldPool, schema });
            expect(await old.getStoredToken(t, "example-api", OWNER)).toBeNull();
            const put = await caught(old.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope, expiresAt, generation: gen }));
            expect(put).not.toBe(null);
            const request = await caught(old.createRequest({
                requestId: crypto.randomUUID(), sessionId: t, rootSessionId: t, resource: "example-api", owner: OWNER,
                action: "x", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
            }));
            expect(request).not.toBe(null);
            const { rows: none } = await admin.query(`SELECT count(*)::int AS n FROM ${F}.identity_token_requests WHERE root_session_id = $1`, [t]);
            expect(none[0].n).toBe(0);
            expect((await current.getStoredToken(t, "example-api", OWNER)).envelope).toEqual(envelope);

            // A soft delete from the older binary still clears the tree's token rows.
            await oldPool.query(`UPDATE ${F}.sessions SET deleted_at = now() WHERE session_id = $1`, [t]);
            const { rows: left } = await admin.query(`SELECT count(*)::int AS n FROM ${F}.identity_tokens WHERE root_session_id = $1`, [t]);
            expect(left[0].n).toBe(0);
            expect(await createPgIdentityTokenStore({ pool: admin, schema }).getGeneration(t)).toBe(gen + 1);
        } finally {
            await oldPool?.end().catch(() => {});
            await newCatalog?.close?.().catch(() => {});
            await admin.query(`DROP SCHEMA IF EXISTS ${F} CASCADE`).catch(() => {});
            await admin.query(`DROP OWNED BY "${role}"`).catch(() => {});
            await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
            await admin.end();
        }
    });

    it("TS33 LEGACY-SWEEP-STATUS: a sweep from a build without the release epoch removes no fenced row and does not mark the revoke swept", async () => {
        const { default: pg } = await import("pg");
        const role = `${SCHEMA}_ts33`;
        const asApp = (url) => { const u = new URL(url); u.searchParams.set("options", `-c role=${role}`); return u.toString(); };
        const carol = { provider: "entra", subject: `oid-carol-${seq}` };
        let oldPool;
        try {
            await q(`CREATE ROLE "${role}" NOLOGIN`);
            await q(`GRANT USAGE ON SCHEMA ${S} TO "${role}"`);
            await q(`GRANT ALL ON ALL TABLES IN SCHEMA ${S} TO "${role}"`);
            await q(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${S} TO "${role}"`);
            const t = sid("ts33");
            await catalog.createSession(t, { model: "m", owner: ownerInfo(carol), identityMode: "user" });
            const current = catalog.identityTokenStore();
            const envelope = await sealIdentityToken(keyProvider, binding("cache", t, carol), CANARY);
            expect(await current.putStoredToken({ rootSessionId: t, resource: "example-api", owner: carol, envelope, expiresAt: Date.now() + 50 * 60_000 })).toBe(true);
            await current.markRevoked(carol, {});
            expect((await current.getRevokeStatus(carol)).state).toBe("revoking");

            // An older portal (no release epoch, ordinary login) runs its sweep: row security hides the token row.
            oldPool = new pg.Pool({ connectionString: asApp(DATABASE_URL), max: 1 });
            const old = createPgIdentityTokenStore({ pool: oldPool, schema: SCHEMA });
            expect(await old.sweepRevoked(carol)).toEqual({ requests: 0, handoffs: 0, tokens: 0 });
            const left = async () => (await q(`SELECT count(*)::int AS n FROM ${S}.identity_tokens WHERE root_session_id = $1`, [t])).rows[0].n;
            expect(await left()).toBe(1);
            expect((await current.getRevokeStatus(carol)).state).toBe("revoking");

            // This release's sweep removes the row and only then reports the revoke done.
            expect((await current.sweepRevoked(carol)).tokens).toBe(1);
            expect(await left()).toBe(0);
            expect((await current.getRevokeStatus(carol)).state).toBe("revoked");
        } finally {
            await oldPool?.end().catch(() => {});
            await q(`DROP OWNED BY "${role}"`).catch(() => {});
            await q(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
        }
    });

    it("TS34 WRITER-OUTDATED-CACHE: with live user tokens on, the catalog's token store refuses a superuser or BYPASSRLS login and serves an ordinary one", async () => {
        const plain = `${SCHEMA}_ts34`;
        const bypass = `${SCHEMA}_ts34b`;
        const as = (role) => { const u = new URL(DATABASE_URL); u.searchParams.set("options", `-c role=${role}`); return u.toString(); };
        const LIVE = "PILOTSWARM_IDENTITY_TOKEN_LIVE";
        const saved = process.env[LIVE];
        const opened = [];
        const open = async (url) => { const c = await PgSessionCatalog.create(url, SCHEMA); opened.push(c); return c.identityTokenStore(); };
        try {
            for (const [role, attrs] of [[plain, ""], [bypass, " BYPASSRLS"]]) {
                await q(`CREATE ROLE "${role}" NOLOGIN${attrs}`);
                await q(`GRANT USAGE ON SCHEMA ${S} TO "${role}"`);
                await q(`GRANT ALL ON ALL TABLES IN SCHEMA ${S} TO "${role}"`);
                await q(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${S} TO "${role}"`);
            }
            const t = sid("ts34");
            process.env[LIVE] = "1";
            // The test database login is a superuser; the second login only carries BYPASSRLS.
            for (const url of [DATABASE_URL, as(bypass)]) {
                const store34 = await open(url);
                for (const call of [() => store34.getStoredToken(t, "example-api", OWNER), () => store34.isCurrent({ rootSessionId: t, owner: OWNER, generation: 0, ownerGeneration: 0 })]) {
                    const err = await caught(call());
                    expect(err?.code).toBe("IDENTITY_TOKEN_LOGIN_BYPASSES_RLS");
                    expect(err?.status).toBe(503);
                }
            }
            expect(await (await open(as(plain))).getStoredToken(t, "example-api", OWNER)).toBeNull();
            // With live user tokens off there are no real tokens, and the check does not run.
            delete process.env[LIVE];
            expect(await (await open(DATABASE_URL)).getStoredToken(t, "example-api", OWNER)).toBeNull();
        } finally {
            if (saved === undefined) delete process.env[LIVE]; else process.env[LIVE] = saved;
            for (const c of opened) await c.close?.().catch(() => {});
            for (const role of [plain, bypass]) {
                await q(`DROP OWNED BY "${role}"`).catch(() => {});
                await q(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
            }
        }
    });

    it("TS35 APP-LOGIN-MIGRATION: an ordinary login with no parameter grant runs the migrations, and its soft delete still clears the tree", async () => {
        const { default: pg } = await import("pg");
        const schema = `${SCHEMA}_app`;
        const F = `"${schema}"`;
        const role = `${schema}_owner`;
        const asApp = () => { const u = new URL(DATABASE_URL); u.searchParams.set("options", `-c role=${role}`); return u.toString(); };
        const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        let appPool, appCatalog;
        try {
            // Not a superuser, and no GRANT SET ON PARAMETER: only CREATE on the database, like an application login.
            await admin.query(`CREATE ROLE "${role}" NOLOGIN`);
            const { rows: [{ db }] } = await admin.query("SELECT current_database() AS db");
            await admin.query(`GRANT CREATE ON DATABASE "${db}" TO "${role}"`);
            appPool = new pg.Pool({ connectionString: asApp(), max: 2 });
            await runMigrations(appPool, schema, CMS_MIGRATIONS(schema), 0x5135);
            const { rows: applied } = await admin.query(`SELECT max(version) AS v FROM ${F}.schema_migrations`);
            expect(applied[0].v).toBe(CMS_MIGRATIONS(schema).at(-1).version);
            const { rows: fn } = await admin.query(
                `SELECT p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = 'cms_identity_token_rows_on_delete'`, [schema]);
            expect(fn).toHaveLength(1);
            expect(fn[0].proconfig).toBeNull();

            appCatalog = admittedUserRootCreates(await PgSessionCatalog.create(asApp(), schema));
            const t = sid("ts35");
            await appCatalog.createSession(t, { model: "m", owner: ownerInfo(OWNER), identityMode: "user" });
            const appStore = appCatalog.identityTokenStore();
            const gen = await appStore.getGeneration(t);
            const envelope = await sealIdentityToken(keyProvider, binding("cache", t), CANARY);
            expect(await appStore.putStoredToken({ rootSessionId: t, resource: "example-api", owner: OWNER, envelope, expiresAt: Date.now() + 50 * 60_000, generation: gen })).toBe(true);

            // A delete from a connection without the release epoch: the trigger sets it for its own work and puts the caller's value back.
            const client = await appPool.connect();
            try {
                await client.query("BEGIN");
                await client.query(`UPDATE ${F}.sessions SET deleted_at = now() WHERE session_id = $1`, [t]);
                const { rows: [after] } = await client.query("SELECT coalesce(current_setting('pilotswarm.identity_epoch', true), '') AS epoch");
                expect(after.epoch).toBe("");
                await client.query("COMMIT");
            } finally {
                await client.query("ROLLBACK").catch(() => {});
                client.release();
            }
            const { rows: left } = await admin.query(`SELECT count(*)::int AS n FROM ${F}.identity_tokens WHERE root_session_id = $1`, [t]);
            expect(left[0].n).toBe(0);
            expect(await createPgIdentityTokenStore({ pool: admin, schema }).getGeneration(t)).toBe(gen + 1);
        } finally {
            await appCatalog?.close?.().catch(() => {});
            await appPool?.end().catch(() => {});
            await admin.query(`DROP SCHEMA IF EXISTS ${F} CASCADE`).catch(() => {});
            const { rows: [{ db }] } = await admin.query("SELECT current_database() AS db");
            await admin.query(`REVOKE CREATE ON DATABASE "${db}" FROM "${role}"`).catch(() => {});
            await admin.query(`DROP OWNED BY "${role}"`).catch(() => {});
            await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
            await admin.end();
        }
    });
});
