/**
 * Migration 0113 — reader_floor: the lowest store reader generation that may open this store.
 *
 * It runs before the first identity migration (0114), as its own migration and so in its own transaction: once a build
 * that writes identity rows starts migrating, the store carries the floor, also when a later migration stops. A reader
 * whose generation is below the floor must not open the store. Generation 1 is every pre-identity reader (the table is
 * absent); this build is generation 2 (STORE_READER_GENERATION). The single row is never lowered or removed: a later
 * build raises it with the same statement, and the guard refuses a lower value or a delete.
 *
 * Kept as the first migration of the identity sequence so that a later store-access change (for example a dedicated
 * role) can be added to it.
 */
import { createRequire } from "node:module";

/** The store reader generation this build writes and reads. A store whose floor is higher refuses this build at start. */
export const STORE_READER_GENERATION = 2;

function sdkVersion(): string {
    try {
        const version = createRequire(import.meta.url)("../../package.json").version;
        return typeof version === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(version) ? version : "unknown";
    } catch {
        return "unknown";
    }
}

export function readerFloorMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    const setBy = `pilotswarm ${sdkVersion()}`.replace(/'/g, "''");
    return `
-- 0113_reader_floor

CREATE TABLE IF NOT EXISTS ${s}.store_reader_floor (
    id                    SMALLINT PRIMARY KEY CHECK (id = 1),
    min_reader_generation INTEGER NOT NULL CHECK (min_reader_generation >= 1),
    set_by                TEXT NOT NULL,
    set_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ${s}.cms_store_reader_floor_guard() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'STORE_READER_FLOOR_IMMUTABLE: the store reader floor cannot be removed' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.min_reader_generation < OLD.min_reader_generation THEN
        RAISE EXCEPTION 'STORE_READER_FLOOR_IMMUTABLE: the store reader floor cannot be lowered (% to %)',
            OLD.min_reader_generation, NEW.min_reader_generation USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_store_reader_floor_guard ON ${s}.store_reader_floor;
CREATE TRIGGER cms_store_reader_floor_guard
    BEFORE UPDATE OR DELETE ON ${s}.store_reader_floor
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_store_reader_floor_guard();

INSERT INTO ${s}.store_reader_floor AS f (id, min_reader_generation, set_by)
VALUES (1, ${STORE_READER_GENERATION}, '${setBy}')
ON CONFLICT (id) DO UPDATE
   SET min_reader_generation = GREATEST(f.min_reader_generation, EXCLUDED.min_reader_generation),
       set_by = CASE WHEN EXCLUDED.min_reader_generation > f.min_reader_generation THEN EXCLUDED.set_by ELSE f.set_by END,
       set_at = CASE WHEN EXCLUDED.min_reader_generation > f.min_reader_generation THEN now() ELSE f.set_at END;
`;
}
