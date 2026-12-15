import { expect, it, vi } from "vitest";
import { PgSessionCatalog } from "../../src/cms.ts";
import { useSuiteEnv } from "../helpers/local-env.js";

const getEnv = useSuiteEnv(import.meta.url);

it("reads only the requested parent's live rows in catalog order", async () => {
    const env = getEnv();
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    try {
        await catalog.initialize();
        const sessions = `"${env.cmsSchema}".sessions`;
        await catalog.pool.query(`INSERT INTO ${sessions} (session_id, parent_session_id, updated_at, deleted_at)
            VALUES ('first', 'parent', now(), NULL), ('second', 'parent', now(), NULL),
                   ('newest', 'parent', now() + interval '1 second', NULL),
                   ('removed', 'parent', now(), now()), ('nested', 'first', now(), NULL)`);
        await catalog.pool.query(`INSERT INTO ${sessions} (session_id, parent_session_id)
            SELECT 'other-' || i, 'unrelated' FROM generate_series(1, 1000) i`);

        const query = vi.spyOn(catalog.pool, "query");
        const rows = await catalog.listSessionsByParent("parent");
        expect(rows.map(row => row.sessionId)).toEqual(["newest", "second", "first"]);
        expect(query).toHaveBeenCalledTimes(1);
        expect((await query.mock.results[0].value).rowCount).toBe(3);
        expect(await catalog.listSessionsByParent("missing")).toEqual([]);
    } finally {
        await catalog.close();
    }
}, 180_000);
