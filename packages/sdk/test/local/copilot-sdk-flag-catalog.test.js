/**
 * Migration 0106 publishes `copilot.sdk_v2` exactly as the code defines it,
 * Off for the cluster with user override, and the catalog claims the
 * Copilot SDK of each transcript generation once.
 *
 * Needs PostgreSQL: PS_TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PgSessionCatalog } from "../../src/cms.ts";
import { FEATURE_FLAGS } from "../../src/feature-flags.ts";
import { FeatureFlagCache } from "../../src/feature-flag-cache.ts";
import { COPILOT_SDK_V2_FEATURE } from "../../src/copilot-sdk-flag.ts";

const key = COPILOT_SDK_V2_FEATURE;
const schema = `ps_test_copilot_sdk_${randomUUID().replaceAll("-", "")}`;
const url = process.env.PS_TEST_DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/pilotswarm";
const pool = new pg.Pool({ connectionString: url, max: 2 });
const alice = { principal: { provider: "test", subject: "alice" }, isAdmin: false };
let catalog;

beforeAll(async () => {
    catalog = await PgSessionCatalog.create(url, schema);
    await catalog.initialize();
    await catalog.setUserProfileSettings(alice.principal, {});
});

afterAll(async () => {
    await catalog?.close();
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
});

describe("copilot.sdk_v2 catalog", () => {
    it("publishes the code definition with an Off cluster setting users may override", async () => {
        const snapshot = await catalog.features.snapshot([key]);
        expect(snapshot.definitions).toEqual([{ featureKey: key, ...FEATURE_FLAGS[key], revision: "1" }]);
        const settings = (await pool.query(`
            SELECT scope, user_id, enabled, allow_user_override, revision, updated_by
            FROM "${schema}".feature_flag_settings WHERE feature_key = $1`, [key])).rows;
        expect(settings).toEqual([{
            scope: "cluster", user_id: null, enabled: false, allow_user_override: true,
            revision: "1", updated_by: "migration:0106",
        }]);
    });

    it("turns on for one person through their own setting", async () => {
        const cache = new FeatureFlagCache(catalog.features);
        await cache.pollRevisionsAndRefresh();
        expect(cache.resolve(key, alice.principal, { fallback: false }).enabled).toBe(false);
        await catalog.features.mutate(alice, "user", { featureKey: key, expectedRevision: "1", requestId: randomUUID(), enabled: true });
        await cache.pollRevisionsAndRefresh();
        expect(cache.resolve(key, alice.principal, { fallback: false }).enabled).toBe(true);
        expect(cache.resolve(key, { provider: "test", subject: "bob" }, { fallback: false }).enabled).toBe(false);
        await cache.stop();
    });

    it("claims one Copilot SDK per transcript generation; the first claim wins", async () => {
        const sessionId = randomUUID();
        const creationConfig = { model: "test:model" };
        await catalog.createSession(sessionId, { model: "test:model", creationConfig });
        expect((await catalog.getSession(sessionId)).copilotSdkClaim).toBe(null);

        expect(await catalog.claimSessionCopilotSdk(sessionId, 0, 2)).toEqual({ sdk: 2, epoch: 0 });
        expect(await catalog.claimSessionCopilotSdk(sessionId, 0, 1), "a later claim for the same generation gets the winner").toEqual({ sdk: 2, epoch: 0 });
        expect((await catalog.getSession(sessionId)).copilotSdkClaim).toEqual({ sdk: 2, epoch: 0 });

        // No writer of the creation config can erase it.
        await catalog.createSession(sessionId, { model: "test:model", creationConfig });
        await pool.query(`UPDATE "${schema}".sessions SET creation_config = '{}'::jsonb WHERE session_id = $1`, [sessionId]);
        expect((await catalog.getSession(sessionId)).copilotSdkClaim).toEqual({ sdk: 2, epoch: 0 });

        expect(await catalog.claimSessionCopilotSdk(sessionId, 1, 1), "a new generation claims again").toEqual({ sdk: 1, epoch: 1 });
        expect(await catalog.claimSessionCopilotSdk(sessionId, 0, 2), "an older generation never replaces it").toEqual({ sdk: 1, epoch: 1 });
        await expect(catalog.claimSessionCopilotSdk(randomUUID(), 0, 2)).rejects.toThrow(/not found/);
    });

    it("refuses a half-written claim", async () => {
        const sessionId = randomUUID();
        await catalog.createSession(sessionId, { model: "test:model" });
        for (const [sdk, epoch] of [[1, null], [null, 0], [3, 0], [2, -1]]) {
            await expect(pool.query(
                `UPDATE "${schema}".sessions SET copilot_sdk = $2, copilot_sdk_epoch = $3 WHERE session_id = $1`,
                [sessionId, sdk, epoch],
            ), `copilot_sdk=${sdk} copilot_sdk_epoch=${epoch}`).rejects.toThrow(/check constraint/);
        }
        expect((await catalog.getSession(sessionId)).copilotSdkClaim).toBe(null);
    });

    it("gives concurrent claims for one generation the same winner", async () => {
        const sessionId = randomUUID();
        await catalog.createSession(sessionId, { model: "test:model" });
        const claims = await Promise.all(Array.from({ length: 8 }, (_, i) => catalog.claimSessionCopilotSdk(sessionId, 0, i % 2 ? 2 : 1)));
        expect(new Set(claims.map(claim => claim.sdk)).size).toBe(1);
        expect((await catalog.getSession(sessionId)).copilotSdkClaim).toEqual(claims[0]);
    });
});
