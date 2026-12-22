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

/**
 * The store transition record (store-lifecycle.ts): one row per target generation, written by the store initializer or
 * the explicit migration under the migration lock before any change, and set to 'done' last. Its state only moves
 * forward: open -> blocked -> drained -> migrating -> verifying -> done (the initializer skips blocked and drained).
 * Runtime refuses a store with any row not 'done'. The fencing token (the holder's lock generation) never decreases;
 * every write of the record and every session catalog migration checks it under a row lock. Target, kind,
 * destinations and approved roles never change; evidence is append-only; a 'done' row never changes; no row is removed.
 * Created here for new stores and by the explicit migration before 0113 on an older store.
 */
export function storeTransitionTableSql(schema: string): string {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.store_transition (
    target          TEXT PRIMARY KEY CHECK (target ~ '^store-generation-[0-9]{1,4}$'),
    kind            TEXT NOT NULL CHECK (kind IN ('initialize', 'migrate')),
    destinations    JSONB NOT NULL,
    approved_roles  JSONB NOT NULL,
    evidence        JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence) = 'array'),
    state           TEXT NOT NULL CHECK (state IN ('open', 'blocked', 'drained', 'migrating', 'verifying', 'done')),
    fencing_token   BIGINT NOT NULL CHECK (fencing_token >= 1),
    holder          TEXT NOT NULL,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION ${s}.cms_store_transition_guard() RETURNS trigger AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
        RAISE EXCEPTION 'STORE_TRANSITION_IMMUTABLE: a store transition record cannot be removed' USING ERRCODE = 'P0001';
    END IF;
    IF OLD.state = 'done' THEN
        RAISE EXCEPTION 'STORE_TRANSITION_IMMUTABLE: the completed transition to % cannot change', OLD.target USING ERRCODE = 'P0001';
    END IF;
    IF NEW.target IS DISTINCT FROM OLD.target OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.destinations IS DISTINCT FROM OLD.destinations OR NEW.approved_roles IS DISTINCT FROM OLD.approved_roles
       OR NEW.started_at IS DISTINCT FROM OLD.started_at THEN
        RAISE EXCEPTION 'STORE_TRANSITION_IMMUTABLE: the target, destinations and approved roles of the transition to % cannot change', OLD.target
            USING ERRCODE = 'P0001';
    END IF;
    IF array_position(ARRAY['open', 'blocked', 'drained', 'migrating', 'verifying', 'done'], NEW.state)
       < array_position(ARRAY['open', 'blocked', 'drained', 'migrating', 'verifying', 'done'], OLD.state) THEN
        RAISE EXCEPTION 'STORE_TRANSITION_IMMUTABLE: the transition to % cannot move back from % to %', OLD.target, OLD.state, NEW.state
            USING ERRCODE = 'P0001';
    END IF;
    IF NEW.fencing_token < OLD.fencing_token THEN
        RAISE EXCEPTION 'STORE_TRANSITION_IMMUTABLE: the fencing token of the transition to % cannot decrease', OLD.target USING ERRCODE = 'P0001';
    END IF;
    IF jsonb_typeof(NEW.evidence) IS DISTINCT FROM 'array'
       OR jsonb_array_length(NEW.evidence) < jsonb_array_length(OLD.evidence)
       OR COALESCE((SELECT jsonb_agg(e.value ORDER BY e.ordinality) FROM jsonb_array_elements(NEW.evidence) WITH ORDINALITY AS e
                    WHERE e.ordinality <= jsonb_array_length(OLD.evidence)), '[]'::jsonb) IS DISTINCT FROM OLD.evidence THEN
        RAISE EXCEPTION 'STORE_TRANSITION_IMMUTABLE: transition evidence is append-only' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_store_transition_guard ON ${s}.store_transition;
CREATE TRIGGER cms_store_transition_guard
    BEFORE UPDATE OR DELETE ON ${s}.store_transition
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_store_transition_guard();
DROP TRIGGER IF EXISTS cms_store_transition_truncate ON ${s}.store_transition;
CREATE TRIGGER cms_store_transition_truncate
    BEFORE TRUNCATE ON ${s}.store_transition
    FOR EACH STATEMENT EXECUTE FUNCTION ${s}.cms_store_transition_guard();
`;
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
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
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
DROP TRIGGER IF EXISTS cms_store_reader_floor_truncate ON ${s}.store_reader_floor;
CREATE TRIGGER cms_store_reader_floor_truncate
    BEFORE TRUNCATE ON ${s}.store_reader_floor
    FOR EACH STATEMENT EXECUTE FUNCTION ${s}.cms_store_reader_floor_guard();
${storeTransitionTableSql(schema)}

INSERT INTO ${s}.store_reader_floor AS f (id, min_reader_generation, set_by)
VALUES (1, ${STORE_READER_GENERATION}, '${setBy}')
ON CONFLICT (id) DO UPDATE
   SET min_reader_generation = GREATEST(f.min_reader_generation, EXCLUDED.min_reader_generation),
       set_by = CASE WHEN EXCLUDED.min_reader_generation > f.min_reader_generation THEN EXCLUDED.set_by ELSE f.set_by END,
       set_at = CASE WHEN EXCLUDED.min_reader_generation > f.min_reader_generation THEN now() ELSE f.set_at END;
`;
}
