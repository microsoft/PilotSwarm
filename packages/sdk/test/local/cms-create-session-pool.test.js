/**
 * A creation needs one database connection only. When it asked for a second one inside its transaction, creations that
 * started together in a new process held the whole pool and waited for each other until the connection timeout.
 *
 * Run: npx vitest run test/local/cms-create-session-pool.test.js
 */
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { rootBinding } from "../helpers/identity-root-src.js";
import { PgSessionCatalog } from "../../src/cms.ts";

const getEnv = useSuiteEnv(import.meta.url);

afterEach(() => { vi.unstubAllEnvs(); });

it.each([1, 2, 3])("many sessions created at the same moment in a new process, with a pool of %i", { timeout: 60_000 }, async (poolMax) => {
    const env = getEnv();
    vi.stubEnv("PILOTSWARM_CMS_PG_POOL_MAX", String(poolMax));
    // A new catalog knows nothing yet, as in a new process.
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    try {
        await catalog.initialize();
        const ids = Array.from({ length: 8 }, () => randomUUID());
        await Promise.all(ids.map((id) => catalog.createSession(id, rootBinding())));
        expect((await catalog.listSessions()).map((row) => row.sessionId)).toEqual(expect.arrayContaining(ids));
    } finally {
        await catalog.close();
    }
});
