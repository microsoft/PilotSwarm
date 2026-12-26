/**
 * Run-as-me emergency stop on PostgreSQL: an approved answer cannot cross the operator's stop (STOP-INTAKE).
 *
 * The portal checks the stop before it reads a request, but validation and sealing run between that check and the
 * write. The store's approved write therefore reads the stop row first in its own transaction, with FOR SHARE, and
 * setStop's update takes the same row lock, so the two are serialized:
 * - a stop that committed before the write is seen: the write is refused with IDENTITY_TOKEN_STOPPED, no handoff is
 *   stored and the request stays pending (a missing stop row refuses the same way);
 * - a stop that has not committed yet makes the write wait; when it commits, the write is refused the same way;
 * - a stop issued while an approved write holds the row waits until that write commits; then the stop is on and the
 *   dispatch check refuses every later delivery;
 * - a denial does not read the stop: it is recorded while the stop is on and does not wait on the row.
 * Synthetic values only: the envelope is an opaque placeholder, never a token.
 */
import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createPgIdentityTokenStore } from "../../src/identity-token-store.ts";
import { createIdentityTokenBroker } from "../../src/identity-token-broker.ts";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const STOPPED = "IDENTITY_TOKEN_STOPPED";
const ALICE = { provider: "entra", subject: "oid-alice" };
const ADA = { provider: "entra", subject: "oid-ada" };
// What the store keeps for an approved answer is opaque JSON; this placeholder stands in for a sealed envelope.
const ENVELOPE = Object.freeze({ v: 1, placeholder: "stop-intake" });

// The deployment registers user (Run-as-me). This suite runs the SDK from src, so it sets src's registry (the shared
// helper in ../helpers/identity-registry.mjs drives dist's): { default, user } when on, { default } otherwise.
function useRunAsMeRegistry(on = true) { resetIdentityRegistryForTests(); if (on) registerRunAsMeIdentities(); }

async function caught(promise) {
    try { await promise; } catch (err) { return err; }
    return null;
}

/**
 * One throwaway schema with an identity tree of Alice's. `store` runs on a pool whose next transaction COMMIT the test
 * can hold (holdNextCommit), so a write can be stopped just before it commits; `admin` is an ordinary store.
 */
async function withIntake(run) {
    useRunAsMeRegistry();
    const url = getEnv().store;
    const schema = `itstopin_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const S = `"${schema}"`;
    let catalog = null;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    // Migration 0115 fences token rows to connections that carry the release epoch, as the catalog pool sets it.
    pool.on("connect", (client) => client.query("SELECT set_config('pilotswarm.identity_epoch', '1', false)"));
    const holders = [];
    try {
        await ensureTestCatalogSchema(schema, { store: url });
        catalog = await PgSessionCatalog.create(url, schema);
        await catalog.initialize();
        const tree = `stop-intake-${randomUUID()}`;
        await catalog.createSession(tree, { model: "m", owner: { ...ALICE, email: "alice@example.test", displayName: "alice" },
            identityMode: "user", ...rootBinding("user"), trustedBootstrap: true });

        let nextCommit = null;
        const holdNextCommit = () => {
            let reached;
            let release;
            const reachedP = new Promise((resolve) => { reached = resolve; });
            const held = new Promise((resolve) => { release = resolve; });
            nextCommit = { reached, held };
            return { reached: reachedP, release };
        };
        const gatedPool = {
            query: (...args) => pool.query(...args),
            connect: async () => {
                const client = await pool.connect();
                return {
                    query: async (text, values) => {
                        if (text === "COMMIT" && nextCommit) {
                            const gate = nextCommit;
                            nextCommit = null;
                            gate.reached();
                            await gate.held;
                        }
                        return client.query(text, values);
                    },
                    release: (err) => client.release(err),
                };
            },
        };
        const store = createPgIdentityTokenStore({ pool: gatedPool, schema });
        const admin = createPgIdentityTokenStore({ pool, schema });
        const q = (text, values = []) => pool.query(text, values);
        const holder = async () => {
            const client = new pg.Client({ connectionString: url });
            await client.connect();
            holders.push(client);
            return client;
        };
        const newRequest = async () => {
            const requestId = randomUUID();
            await admin.createRequest({
                requestId, sessionId: tree, rootSessionId: tree, resource: "example-api", owner: ALICE,
                action: "read items", agent: "generic", kind: "approval", expiresAt: Date.now() + 120_000,
            });
            return admin.getRequest(requestId);
        };
        const approve = (request) => store.writeHandoff({
            requestId: request.requestId, status: "approved", envelope: ENVELOPE, tokenExpiresAt: Date.now() + 3_600_000,
            ttlMs: 120_000, generation: request.generation,
        });
        const deny = (request) => store.writeHandoff({ requestId: request.requestId, status: "denied", generation: request.generation });
        const handoffs = async (requestId) =>
            (await q(`SELECT status FROM ${S}.identity_token_handoffs WHERE request_id = $1`, [requestId])).rows.map((r) => r.status);
        const requestStatus = async (requestId) =>
            (await q(`SELECT status FROM ${S}.identity_token_requests WHERE request_id = $1`, [requestId])).rows[0]?.status;
        /** Until a statement on this schema's stop row waits on a lock. */
        const untilBlocked = async () => {
            for (let i = 0; i < 400; i++) {
                const { rows } = await q(
                    `SELECT count(*)::int AS n FROM pg_stat_activity
                      WHERE datname = current_database() AND wait_event_type = 'Lock'
                        AND query LIKE $1 AND query LIKE '%identity_token_stop%'`, [`%${schema}%`]);
                if (rows[0].n > 0) return;
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            throw new Error("no statement on the stop row became blocked");
        };
        const lease = { rootSessionId: tree, owner: ALICE, generation: 0, ownerGeneration: 0 };
        await run({ store, admin, q, S, holder, holdNextCommit, newRequest, approve, deny, handoffs, requestStatus, untilBlocked, lease });
    } finally {
        for (const client of holders) {
            await client.query("ROLLBACK").catch(() => {});
            await client.end().catch(() => {});
        }
        await pool.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`).catch(() => {});
        await pool.end();
        await catalog?.close?.();
        useRunAsMeRegistry(false);
    }
}

describe("STOP-INTAKE: the approved answer is serialized with the operator's stop", () => {
    it("SI-01 a stop committed before the approved write refuses it: no handoff, the request stays pending; a missing row refuses too", { timeout: 240000 }, async () => {
        await withIntake(async ({ admin, newRequest, approve, handoffs, requestStatus, q, S }) => {
            const request = await newRequest();
            await admin.setStop({ stopped: true, by: ADA, reason: "incident 51" });
            expect((await caught(approve(request)))?.code).toBe(STOPPED);
            expect(await handoffs(request.requestId)).toEqual([]);
            expect(await requestStatus(request.requestId)).toBe("pending");
            expect((await admin.listOwnerPendingRequests(ALICE)).map((r) => r.requestId)).toEqual([request.requestId]);

            // A missing stop row reads as stopped.
            await q(`DELETE FROM ${S}.identity_token_stop`);
            expect((await caught(approve(request)))?.code).toBe(STOPPED);
            expect(await handoffs(request.requestId)).toEqual([]);
            expect(await requestStatus(request.requestId)).toBe("pending");

            // After the resume the same request is answered as usual: the refusal used nothing up.
            await admin.setStop({ stopped: false, by: ADA });
            await approve(request);
            expect(await handoffs(request.requestId)).toEqual(["approved"]);
            expect(await requestStatus(request.requestId)).toBe("answered");
        });
    });

    it("SI-02 a stop that has not committed yet makes the approved write wait; once it commits, the write is refused and nothing is stored", { timeout: 240000 }, async () => {
        await withIntake(async ({ newRequest, approve, handoffs, requestStatus, holder, untilBlocked, S }) => {
            const request = await newRequest();
            // A stop in flight: the same row update setStop makes, not committed yet.
            const stopping = await holder();
            await stopping.query("BEGIN");
            await stopping.query(`UPDATE ${S}.identity_token_stop SET stopped = true, generation = generation + 1, changed_at = now() WHERE id = 1`);
            const writing = caught(approve(request));
            await untilBlocked();
            await stopping.query("COMMIT");
            expect((await writing)?.code).toBe(STOPPED);
            expect(await handoffs(request.requestId)).toEqual([]);
            expect(await requestStatus(request.requestId)).toBe("pending");
        });
    });

    it("SI-03 a stop issued while an approved write holds the stop row waits for its commit; then the stop is on and delivery is refused", { timeout: 240000 }, async () => {
        await withIntake(async ({ admin, newRequest, approve, handoffs, requestStatus, holdNextCommit, untilBlocked, lease }) => {
            const request = await newRequest();
            const hold = holdNextCommit();
            try {
                const writing = approve(request);
                await hold.reached; // the request is answered and the handoff written; the COMMIT is held
                let stopSettled = false;
                const stopping = admin.setStop({ stopped: true, by: ADA, reason: "incident 52" })
                    .finally(() => { stopSettled = true; });
                await untilBlocked();
                await new Promise((resolve) => setTimeout(resolve, 200));
                expect(stopSettled).toBe(false);
                hold.release();
                await writing;
                const state = await stopping;
                expect(state.stopped).toBe(true);
                expect(await handoffs(request.requestId)).toEqual(["approved"]);
                expect(await requestStatus(request.requestId)).toBe("answered");
            } finally {
                hold.release();
            }
            // The write won the row, so its handoff exists; the stop that followed refuses every later delivery.
            expect((await admin.getStop()).stopped).toBe(true);
            await expect(admin.isCurrent(lease)).rejects.toMatchObject({ code: STOPPED });
            const broker = createIdentityTokenBroker({ store: admin, keyProvider: null, resources: {}, recordEvent: async () => {} });
            await expect(broker.assertCurrent(lease)).rejects.toMatchObject({ code: STOPPED });
        });
    });

    it("SI-04 a deny during the stop is recorded and does not wait on the stop row", { timeout: 240000 }, async () => {
        await withIntake(async ({ admin, newRequest, deny, handoffs, requestStatus, holder, S }) => {
            await admin.setStop({ stopped: true, by: ADA, reason: "incident 53" });
            const first = await newRequest();
            await deny(first);
            expect(await handoffs(first.requestId)).toEqual(["denied"]);
            expect(await requestStatus(first.requestId)).toBe("answered");

            // The stop row is held by another transaction: a deny does not read it, so it does not wait.
            const second = await newRequest();
            const locking = await holder();
            await locking.query("BEGIN");
            await locking.query(`SELECT 1 FROM ${S}.identity_token_stop WHERE id = 1 FOR UPDATE`);
            const outcome = await Promise.race([
                deny(second).then(() => "denied"),
                new Promise((resolve) => setTimeout(() => resolve("waited"), 5_000)),
            ]);
            await locking.query("COMMIT");
            expect(outcome).toBe("denied");
            expect(await handoffs(second.requestId)).toEqual(["denied"]);
        });
    });
});
