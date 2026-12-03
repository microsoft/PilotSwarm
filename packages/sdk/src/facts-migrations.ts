/**
 * Facts Migration definitions — ordered SQL migrations for the facts store.
 *
 * Each migration is a function of schema name → SQL string so that the schema
 * placeholder is resolved at runtime (supporting isolated test schemas).
 *
 * @module
 */

import type { MigrationEntry } from "./pg-migrator.js";

/**
 * Return the ordered list of Facts migrations for a given schema.
 */
export function FACTS_MIGRATIONS(schema: string): MigrationEntry[] {
    return [
        {
            version: "0001",
            name: "baseline",
            sql: migration_0001_baseline(schema),
        },
        {
            version: "0002",
            name: "stored_procedures",
            sql: migration_0002_stored_procedures(schema),
        },
        {
            version: "0003",
            name: "facts_stats_procs",
            sql: migration_0003_facts_stats_procs(schema),
        },
        {
            version: "0004",
            name: "facts_read_unrestricted",
            sql: migration_0004_facts_read_unrestricted(schema),
        },
        {
            version: "0005",
            name: "facts_read_scope_keys",
            sql: migration_0005_facts_read_scope_keys(schema),
        },
        {
            version: "0006",
            name: "crawl_queue",
            sql: migration_0006_crawl_queue(schema),
        },
        {
            version: "0007",
            name: "minimal_crawl_queue",
            sql: migration_0007_minimal_crawl_queue(schema),
        },
        {
            version: "0008",
            name: "batch_store_pattern_delete",
            sql: migration_0008_batch_store_pattern_delete(schema),
        },
        {
            version: "0009",
            name: "unified_store_delete_api",
            sql: migration_0009_unified_store_delete_api(schema),
        },
        {
            version: "0010",
            name: "soft_delete_etag",
            sql: migration_0010_soft_delete_etag(schema),
        },
        {
            version: "0011",
            name: "prefix_crawl_flag",
            sql: migration_0011_prefix_crawl_flag(schema),
        },
        {
            version: "0012",
            name: "apps_namespace",
            sql: migration_0012_apps_namespace(schema),
        },
        {
            version: "0013",
            name: "identity_session_facts",
            sql: migration_0013_identity_session_facts(schema),
        },
        {
            version: "0014",
            name: "identity_facts_privileged_paths",
            sql: migration_0014_identity_facts_privileged_paths(schema),
        },
        {
            version: "0015",
            name: "identity_facts_orphans",
            sql: migration_0015_identity_facts_orphans(schema),
        },
        {
            version: "0016",
            name: "identity_facts_readiness",
            sql: migration_0016_identity_facts_readiness(schema),
        },
        {
            version: "0017",
            name: "identity_facts_pair_readiness",
            sql: migration_0017_identity_facts_pair_readiness(schema),
        },
        {
            version: "0018",
            name: "identity_facts_monotonic_readiness",
            sql: migration_0018_identity_facts_monotonic_readiness(schema),
        },
        {
            version: "0019",
            name: "identity_facts_store_epoch",
            sql: migration_0019_identity_facts_store_epoch(schema),
        },
        {
            version: "0020",
            name: "identity_facts_server_identity",
            sql: migration_0020_identity_facts_server_identity(schema),
        },
        {
            version: "0021",
            name: "identity_facts_store_generation_and_authority",
            sql: migration_0021_identity_facts_store_generation_and_authority(schema),
        },
        {
            version: "0022",
            name: "identity_facts_pin_gate_and_runtime_role",
            sql: migration_0022_identity_facts_pin_gate_and_runtime_role(schema),
        },
        {
            version: "0023",
            name: "identity_facts_deployment_boundary",
            sql: migration_0023_identity_facts_deployment_boundary(schema),
        },
        {
            version: "0024",
            name: "identity_facts_store_classification",
            sql: migration_0024_identity_facts_store_classification(schema),
        },
    ];
}

/**
 * WO-SEC-13 (facts migration 0019): the readiness rule epoch. A readiness row is open only when it
 * carries this epoch and the live store identity (facts_identity_store_id()); rows written before
 * 0019 (rule_epoch NULL) are never trusted until a fresh successful mark stamps them.
 */
export const IDENTITY_RULE_EPOCH = 19;

/**
 * WO-SEC-15 (facts 0021, CMS 0109): the database role that holds identity store rotation. Only the
 * owner of the identity tables (or a member of it) and members of this role may write the store,
 * readiness and catalog binding tables or execute the rotation.
 */
export const IDENTITY_ADMIN_ROLE = "pilotswarm_identity_admin";

/**
 * WO-SEC-16 (facts 0022): the role identity facts stores run as (through a LOGIN member). It has
 * the facts rights and EXECUTE on facts_identity_reconcile_and_mark, but no write on the identity
 * control tables and no rotation. PgFactStore refuses a privileged role at startup.
 */
export const IDENTITY_RUNTIME_ROLE = "pilotswarm_identity_runtime";

// ─── Migration 0019: rule epoch and store-owned identity (WO-SEC-13) ─────────
//
// Before 0019 a 'ready' row written under an older rule (0016/0017 mark set
// ready without counting unmarked session facts) stayed trusted, and the
// admission pair named the database by its server identity (system identifier
// or host/port), which a restored or cloned database shares. 0019:
//
// 1. facts_identity_store: a singleton row with a random store_id (no
//    extension: md5(random() || clock_timestamp())::uuid), created once per
//    facts schema. facts_identity_store_id() returns it, or NULL when the table
//    is missing or empty (identity then stays refused everywhere).
// 2. facts_identity_readiness gains rule_epoch INT and store_id UUID. Existing
//    rows keep NULL (pre-0019).
// 3. Fix-up, in order: (a) every 'ready' row -> 'pending' while
//    facts_identity_unmarked_count() > 0; (b) every 'absent' row -> 'pending'
//    while session facts exist (0018's fix-up, kept); (c) 'absent' rows with no
//    session facts are stamped (rule_epoch 19, current store id). Remaining
//    'ready' rows keep NULL: closed until a fresh successful mark.
// 4. A row is OPEN only when state IN ('ready','absent') AND rule_epoch = 19
//    AND store_id = facts_identity_store_id() (both non-null). Any other row
//    is closed, exactly like pending/failed. facts_identity_ready() and
//    facts_identity_pair_ready() (redefined, same signatures) use it; both are
//    FALSE while facts_identity_store_id() is NULL. Every 0016 read wrapper
//    calls facts_identity_ready(), so all session-row reads are gated by it.
// 5. facts_identity_readiness_mark: 0018's rule, and a 'ready' outcome also
//    stamps rule_epoch = 19 and the current store id; with no store id the row
//    is recorded failed ('store identity missing').
// 6. facts_identity_readiness_begin: 0018's rule; a brand-new 'absent' row is
//    stamped. A stale 'ready' row stays 'ready' (closed by the gate) and is
//    reconciled by the caller.
// 0018 and earlier are unchanged.
function migration_0019_identity_facts_store_epoch(schema: string): string {
    const s = `"${schema}"`;
    const rd = `${s}.facts_identity_readiness`;
    const st = `${s}.facts_identity_store`;
    const schemaLit = schema.replace(/'/g, "''");
    const epoch = String(IDENTITY_RULE_EPOCH);
    const storeId = `${s}.facts_identity_store_id()`;
    // TRUE while any fact (soft-deleted included) carries a session id (idx_<schema>_facts_session).
    const sessionFacts = `EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.session_id > '')`;
    // A readiness row r is open (never NULL): ready/absent, current epoch, current store (v_store non-null).
    const open = (v: string) => `COALESCE(r.state IN ('ready', 'absent') AND r.rule_epoch IS NOT NULL AND r.rule_epoch = ${epoch}`
        + ` AND r.store_id IS NOT NULL AND ${v} IS NOT NULL AND r.store_id = ${v}, FALSE)`;
    return `
-- Store-owned identity: one random id per facts schema.
CREATE TABLE IF NOT EXISTS ${st} (
    singleton   BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    store_id    UUID NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO ${st} (singleton, store_id)
VALUES (TRUE, md5(random()::text || clock_timestamp()::text)::uuid)
ON CONFLICT DO NOTHING;

-- The store id, or NULL when the table is missing, empty or unreadable (identity refused).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_store_id() RETURNS UUID
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_rel REGCLASS;
    v_id UUID;
BEGIN
    v_rel := to_regclass(format('%I.facts_identity_store', '${schemaLit}'));
    IF v_rel IS NULL THEN
        RETURN NULL;
    END IF;
    EXECUTE format('SELECT t.store_id FROM %s t WHERE t.singleton IS TRUE LIMIT 1', v_rel) INTO v_id;
    RETURN v_id;
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

ALTER TABLE ${rd}
    ADD COLUMN IF NOT EXISTS rule_epoch INT,
    ADD COLUMN IF NOT EXISTS store_id UUID;

-- Fix-up (a): a ready row is not trusted while session facts are unmarked.
UPDATE ${rd}
   SET state = 'pending', last_error = '0019: ready row with unmarked session facts'
 WHERE state = 'ready' AND (SELECT ${s}.facts_identity_unmarked_count()) > 0;

-- Fix-up (b): an absent row while session facts exist (as 0018).
UPDATE ${rd}
   SET state = 'pending', last_error = '0019: absent row with session facts'
 WHERE state = 'absent' AND ${sessionFacts};

-- Fix-up (c): an absent row with no session facts is legitimate under the current rule.
UPDATE ${rd}
   SET rule_epoch = ${epoch}, store_id = ${storeId}
 WHERE state = 'absent' AND NOT ${sessionFacts};

-- Positive readiness: only open rows (current epoch and store) count as ready/absent.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    WITH cur AS (SELECT ${storeId} AS id)
    SELECT COALESCE((
        SELECT cur.id IS NOT NULL
           AND NOT EXISTS (
                   SELECT 1 FROM ${rd} r
                    WHERE NOT ${open("cur.id")}
                      AND (${s}.facts_identity_catalog(r.cms_schema) OR ${sessionFacts})
               )
           AND NOT EXISTS (
                   SELECT 1 FROM ${rd} r
                    WHERE r.state = 'absent'
                      AND ${s}.facts_identity_catalog(r.cms_schema)
               )
           AND NOT EXISTS (
                   SELECT 1 FROM ${s}.facts_identity_cms c
                    WHERE NOT EXISTS (SELECT 1 FROM ${rd} r WHERE r.cms_schema = c.cms_schema)
               )
           AND (NOT ${sessionFacts}
                OR EXISTS (SELECT 1 FROM ${rd} r WHERE ${open("cur.id")}))
          FROM cur), FALSE);
$$;

-- The pair (this facts schema, p_cms_schema) is positively ready: its own row is open and ready.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_pair_ready(p_cms_schema TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    WITH cur AS (SELECT ${storeId} AS id)
    SELECT COALESCE((
        SELECT cur.id IS NOT NULL
           AND NULLIF(btrim(p_cms_schema), '') IS NOT NULL
           AND EXISTS (
                   SELECT 1 FROM ${rd} r
                    WHERE r.cms_schema = btrim(p_cms_schema)
                      AND r.state = 'ready'
                      AND ${open("cur.id")}
               )
           AND ${s}.facts_identity_ready()
          FROM cur), FALSE);
$$;

-- 0018's begin; a brand-new 'absent' row is stamped with the epoch and the current store id.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_begin(p_cms_schema TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_identity BOOLEAN;
    v_new TEXT;
    v_state TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    v_identity := ${s}.facts_identity_catalog(v_schema);
    v_new := CASE WHEN v_identity OR ${sessionFacts} THEN 'pending' ELSE 'absent' END;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, rule_epoch, store_id)
    VALUES (v_schema, v_new, now(),
            CASE WHEN v_new = 'absent' THEN ${epoch} END,
            CASE WHEN v_new = 'absent' THEN ${storeId} END)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = CASE WHEN r.state = 'absent' AND v_identity THEN 'pending' ELSE r.state END,
            attempted_at = now()
    RETURNING r.state INTO v_state;
    RETURN v_state;
END;
$$ LANGUAGE plpgsql;

-- 0018's mark; 'ready' also stamps the epoch and the current store id (none: recorded failed).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_error TEXT := left(COALESCE(p_error, 'not reconciled'), 500);
    v_state TEXT;
    v_unmarked BIGINT;
    v_store UUID;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    IF p_ok IS TRUE THEN
        SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema FOR UPDATE;
        IF v_state IS NULL THEN
            INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
            VALUES (v_schema, 'failed', now(), 'readiness row missing at mark (registration did not complete)')
            ON CONFLICT (cms_schema) DO NOTHING;
            SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema;
            RETURN CASE WHEN v_state = 'ready' THEN 'failed' ELSE COALESCE(v_state, 'failed') END;
        END IF;
        IF v_state = 'absent' THEN
            RETURN 'absent';   -- never ready
        END IF;
        v_store := ${storeId};
        IF v_store IS NULL THEN
            UPDATE ${rd} AS r
               SET state = 'failed', last_error = 'store identity missing'
             WHERE r.cms_schema = v_schema;
            RETURN 'failed';
        END IF;
        v_unmarked := ${s}.facts_identity_unmarked_count();
        IF v_unmarked = 0 THEN
            UPDATE ${rd} AS r
               SET state = 'ready', ready_at = now(), last_error = NULL,
                   rule_epoch = ${epoch}, store_id = v_store
             WHERE r.cms_schema = v_schema;
            RETURN 'ready';
        END IF;
        UPDATE ${rd} AS r
           SET state = 'failed', last_error = 'unmarked session facts remain: ' || v_unmarked
         WHERE r.cms_schema = v_schema;
        RETURN 'failed';
    END IF;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
    VALUES (v_schema, 'failed', now(), v_error)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = 'failed',
            last_error = EXCLUDED.last_error;
    RETURN 'failed';
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0020: server identity and owner-only rotation (WO-SEC-14) ─────
//
// 0019's store id lives in a row, so a dump/restore or a clone carries it (and
// every stamp) to another server, where it was trusted as the same store. 0020
// adds a second factor that is not in any copied row: the server identity,
// "<pg_control_system().system_identifier>/<database oid>".
//
// 1. facts_identity_server_identity(): the live server identity, or NULL when
//    it cannot be read (identity then stays refused).
// 2. facts_identity_store gains server_identity TEXT. Existing rows keep NULL:
//    an unbound store. Nothing in 0020 binds an existing store (no
//    trust-on-first-use); only facts_identity_store_rotate() does.
// 3. facts_identity_store_state(): 'ok' (bound to this server), 'copied'
//    (bound to another server), 'unbound', 'missing' or 'unverifiable'.
//    facts_identity_store_id() (redefined) returns the id only when 'ok'.
// 4. facts_identity_readiness gains server_identity TEXT. A row is OPEN only
//    when 0019's rule holds AND its server_identity equals the live one.
//    ready, pair_ready, begin and mark are redefined (same signatures): begin
//    and mark stamp the live server identity with the store id.
// 5. facts_identity_store_rotate() (owner-only: EXECUTE revoked from PUBLIC):
//    writes a new store id bound to the live server identity, moves every
//    readiness row to 'pending' (stamps cleared), and returns the new id. A
//    fresh reconcile is required before any read opens. The migrator calls it
//    once when it creates the facts schema; operators run it after every
//    clone or restore (docs/developer/deploy/identity-store-rotation.md).
// 0019 and earlier are unchanged.
function migration_0020_identity_facts_server_identity(schema: string): string {
    const s = `"${schema}"`;
    const rd = `${s}.facts_identity_readiness`;
    const st = `${s}.facts_identity_store`;
    const schemaLit = schema.replace(/'/g, "''");
    const epoch = String(IDENTITY_RULE_EPOCH);
    const storeId = `${s}.facts_identity_store_id()`;
    const server = `${s}.facts_identity_server_identity()`;
    const sessionFacts = `EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.session_id > '')`;
    // A readiness row r is open (never NULL): 0019's rule plus the live server identity.
    const open = (v: string, srv: string) => `COALESCE(r.state IN ('ready', 'absent') AND r.rule_epoch IS NOT NULL AND r.rule_epoch = ${epoch}`
        + ` AND r.store_id IS NOT NULL AND ${v} IS NOT NULL AND r.store_id = ${v}`
        + ` AND r.server_identity IS NOT NULL AND ${srv} IS NOT NULL AND r.server_identity = ${srv}, FALSE)`;
    return `
-- The live server identity: system identifier and database oid (NULL when unreadable).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_server_identity() RETURNS TEXT
LANGUAGE plpgsql STABLE AS $$
BEGIN
    RETURN (SELECT c.system_identifier::text FROM pg_control_system() c)
        || '/' || (SELECT d.oid::text FROM pg_database d WHERE d.datname = current_database());
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

ALTER TABLE ${st}
    ADD COLUMN IF NOT EXISTS server_identity TEXT;

ALTER TABLE ${rd}
    ADD COLUMN IF NOT EXISTS server_identity TEXT;

-- 'ok' | 'copied' | 'unbound' | 'missing' | 'unverifiable'.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_store_state() RETURNS TEXT
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_rel REGCLASS;
    v_id UUID;
    v_bound TEXT;
    v_live TEXT;
BEGIN
    v_rel := to_regclass(format('%I.facts_identity_store', '${schemaLit}'));
    IF v_rel IS NULL THEN
        RETURN 'missing';
    END IF;
    EXECUTE format('SELECT t.store_id, t.server_identity FROM %s t WHERE t.singleton IS TRUE LIMIT 1', v_rel)
        INTO v_id, v_bound;
    IF v_id IS NULL THEN
        RETURN 'missing';
    END IF;
    v_live := ${server};
    IF v_live IS NULL THEN
        RETURN 'unverifiable';
    END IF;
    IF v_bound IS NULL THEN
        RETURN 'unbound';
    END IF;
    IF v_bound <> v_live THEN
        RETURN 'copied';
    END IF;
    RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
    RETURN 'unverifiable';
END;
$$;

-- The store id only while the store is bound to this server; NULL otherwise (identity refused).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_store_id() RETURNS UUID
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_rel REGCLASS;
    v_id UUID;
BEGIN
    IF ${s}.facts_identity_store_state() <> 'ok' THEN
        RETURN NULL;
    END IF;
    v_rel := to_regclass(format('%I.facts_identity_store', '${schemaLit}'));
    EXECUTE format('SELECT t.store_id FROM %s t WHERE t.singleton IS TRUE AND t.server_identity = $1 LIMIT 1', v_rel)
        INTO v_id USING ${server};
    RETURN v_id;
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

-- Positive readiness: only rows open under the store id AND the server identity count.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    WITH cur AS (SELECT ${storeId} AS id, ${server} AS srv)
    SELECT COALESCE((
        SELECT cur.id IS NOT NULL
           AND cur.srv IS NOT NULL
           AND NOT EXISTS (
                   SELECT 1 FROM ${rd} r
                    WHERE NOT ${open("cur.id", "cur.srv")}
                      AND (${s}.facts_identity_catalog(r.cms_schema) OR ${sessionFacts})
               )
           AND NOT EXISTS (
                   SELECT 1 FROM ${rd} r
                    WHERE r.state = 'absent'
                      AND ${s}.facts_identity_catalog(r.cms_schema)
               )
           AND NOT EXISTS (
                   SELECT 1 FROM ${s}.facts_identity_cms c
                    WHERE NOT EXISTS (SELECT 1 FROM ${rd} r WHERE r.cms_schema = c.cms_schema)
               )
           AND (NOT ${sessionFacts}
                OR EXISTS (SELECT 1 FROM ${rd} r WHERE ${open("cur.id", "cur.srv")}))
          FROM cur), FALSE);
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_identity_pair_ready(p_cms_schema TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    WITH cur AS (SELECT ${storeId} AS id, ${server} AS srv)
    SELECT COALESCE((
        SELECT cur.id IS NOT NULL
           AND cur.srv IS NOT NULL
           AND NULLIF(btrim(p_cms_schema), '') IS NOT NULL
           AND EXISTS (
                   SELECT 1 FROM ${rd} r
                    WHERE r.cms_schema = btrim(p_cms_schema)
                      AND r.state = 'ready'
                      AND ${open("cur.id", "cur.srv")}
               )
           AND ${s}.facts_identity_ready()
          FROM cur), FALSE);
$$;

-- 0019's begin; a brand-new 'absent' row is also stamped with the server identity.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_begin(p_cms_schema TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_identity BOOLEAN;
    v_new TEXT;
    v_state TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    v_identity := ${s}.facts_identity_catalog(v_schema);
    v_new := CASE WHEN v_identity OR ${sessionFacts} THEN 'pending' ELSE 'absent' END;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, rule_epoch, store_id, server_identity)
    VALUES (v_schema, v_new, now(),
            CASE WHEN v_new = 'absent' THEN ${epoch} END,
            CASE WHEN v_new = 'absent' THEN ${storeId} END,
            CASE WHEN v_new = 'absent' THEN ${server} END)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = CASE WHEN r.state = 'absent' AND v_identity THEN 'pending' ELSE r.state END,
            attempted_at = now()
    RETURNING r.state INTO v_state;
    RETURN v_state;
END;
$$ LANGUAGE plpgsql;

-- 0019's mark; 'ready' also stamps the server identity. No bound store id: recorded failed.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_error TEXT := left(COALESCE(p_error, 'not reconciled'), 500);
    v_state TEXT;
    v_unmarked BIGINT;
    v_store UUID;
    v_server TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    IF p_ok IS TRUE THEN
        SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema FOR UPDATE;
        IF v_state IS NULL THEN
            INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
            VALUES (v_schema, 'failed', now(), 'readiness row missing at mark (registration did not complete)')
            ON CONFLICT (cms_schema) DO NOTHING;
            SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema;
            RETURN CASE WHEN v_state = 'ready' THEN 'failed' ELSE COALESCE(v_state, 'failed') END;
        END IF;
        IF v_state = 'absent' THEN
            RETURN 'absent';   -- never ready
        END IF;
        v_store := ${storeId};
        v_server := ${server};
        IF v_store IS NULL OR v_server IS NULL THEN
            UPDATE ${rd} AS r
               SET state = 'failed',
                   last_error = 'store identity not bound to this server (' || ${s}.facts_identity_store_state() || ')'
             WHERE r.cms_schema = v_schema;
            RETURN 'failed';
        END IF;
        v_unmarked := ${s}.facts_identity_unmarked_count();
        IF v_unmarked = 0 THEN
            UPDATE ${rd} AS r
               SET state = 'ready', ready_at = now(), last_error = NULL,
                   rule_epoch = ${epoch}, store_id = v_store, server_identity = v_server
             WHERE r.cms_schema = v_schema;
            RETURN 'ready';
        END IF;
        UPDATE ${rd} AS r
           SET state = 'failed', last_error = 'unmarked session facts remain: ' || v_unmarked
         WHERE r.cms_schema = v_schema;
        RETURN 'failed';
    END IF;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
    VALUES (v_schema, 'failed', now(), v_error)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = 'failed',
            last_error = EXCLUDED.last_error;
    RETURN 'failed';
END;
$$ LANGUAGE plpgsql;

-- Owner-only rotation: a new store id bound to this server; every stamp cleared, every row pending.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_store_rotate() RETURNS UUID AS $$
DECLARE
    v_server TEXT := ${server};
    v_id UUID := md5(random()::text || clock_timestamp()::text)::uuid;
BEGIN
    IF v_server IS NULL THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_UNVERIFIABLE: the server identity (pg_control_system) cannot be read';
    END IF;
    INSERT INTO ${st} AS t (singleton, store_id, server_identity)
    VALUES (TRUE, v_id, v_server)
    ON CONFLICT (singleton) DO UPDATE
        SET store_id = EXCLUDED.store_id, server_identity = EXCLUDED.server_identity, created_at = now();
    UPDATE ${rd} AS r
       SET state = 'pending', rule_epoch = NULL, store_id = NULL, server_identity = NULL,
           last_error = 'store rotated', attempted_at = now();
    RETURN v_id;
END;
$$ LANGUAGE plpgsql;
REVOKE ALL ON FUNCTION ${s}.facts_identity_store_rotate() FROM PUBLIC;
`;
}

// ─── Migration 0021: store generation and database-role authority (WO-SEC-15) ─
//
// 1. Rotation race. Reconcile and mark are separate statements, so a rotation
//    between them was overwritten by the mark ('ready' under the new store id
//    without a reconcile after the rotation). facts_identity_store gains a
//    generation (bumped by every rotation); facts_identity_store_generation()
//    reads it. begin records the generation in the row (begin_generation; a
//    rotation clears it), and the generation-bound
//    facts_identity_readiness_mark(cms, ok, error, generation) opens a row only
//    when the generation the caller read before begin, the row's
//    begin_generation and the live generation are equal. It holds the store
//    row FOR SHARE, so a concurrent rotation waits for it (and then closes the
//    row) or commits first (and the mark answers 'stale'). The 0020 3-argument
//    mark carries no generation: it never opens a row (answers 'stale').
// 2. Authority from the database role, not from the caller. The role
//    pilotswarm_identity_admin (NOLOGIN; created when the migrating role may)
//    holds the rotation: EXECUTE on facts_identity_store_rotate() is granted to
//    it only (PUBLIC revoked; the function is not SECURITY DEFINER, so it runs
//    with the caller's rights). Row and TRUNCATE triggers on the store and
//    readiness tables refuse every write (42501 IDENTITY_ADMIN_REQUIRED) unless
//    the current role is the table owner (or a member of it) or a member of the
//    admin role. begin and mark become SECURITY DEFINER (fixed search_path), so
//    the runtime role writes readiness only through them.
// 0020 and earlier are unchanged.
function migration_0021_identity_facts_store_generation_and_authority(schema: string): string {
    const s = `"${schema}"`;
    const rd = `${s}.facts_identity_readiness`;
    const st = `${s}.facts_identity_store`;
    const epoch = String(IDENTITY_RULE_EPOCH);
    const storeId = `${s}.facts_identity_store_id()`;
    const server = `${s}.facts_identity_server_identity()`;
    const sessionFacts = `EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.session_id > '')`;
    const role = IDENTITY_ADMIN_ROLE;
    const guard = `${s}.facts_identity_admin_guard()`;
    return `
-- The identity admin role (NOLOGIN). Absent when the migrating role may not create roles:
-- then only the table owner rotates.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN
        CREATE ROLE ${role} NOLOGIN;
    END IF;
EXCEPTION WHEN insufficient_privilege OR duplicate_object OR unique_violation THEN
    NULL;
END $$;

-- Writes to the identity tables: the table owner (or a member of it) or the admin role only.
CREATE OR REPLACE FUNCTION ${guard} RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_ok BOOLEAN := FALSE;
BEGIN
    IF pg_catalog.pg_has_role(current_user, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'MEMBER') THEN
        v_ok := TRUE;
    ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN
        -- Nested: pg_has_role raises for a role that does not exist.
        v_ok := pg_catalog.pg_has_role(current_user, '${role}', 'MEMBER');
    END IF;
    IF v_ok THEN
        IF TG_LEVEL = 'STATEMENT' THEN
            RETURN NULL;
        ELSIF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'IDENTITY_ADMIN_REQUIRED: % is written only by its owner or the ${role} role', TG_TABLE_NAME
        USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION ${guard} FROM PUBLIC;

DROP TRIGGER IF EXISTS facts_identity_store_admin_guard ON ${st};
CREATE TRIGGER facts_identity_store_admin_guard BEFORE INSERT OR UPDATE OR DELETE ON ${st} FOR EACH ROW EXECUTE FUNCTION ${guard};
DROP TRIGGER IF EXISTS facts_identity_store_admin_guard_truncate ON ${st};
CREATE TRIGGER facts_identity_store_admin_guard_truncate BEFORE TRUNCATE ON ${st} FOR EACH STATEMENT EXECUTE FUNCTION ${guard};
DROP TRIGGER IF EXISTS facts_identity_readiness_admin_guard ON ${rd};
CREATE TRIGGER facts_identity_readiness_admin_guard BEFORE INSERT OR UPDATE OR DELETE ON ${rd} FOR EACH ROW EXECUTE FUNCTION ${guard};
DROP TRIGGER IF EXISTS facts_identity_readiness_admin_guard_truncate ON ${rd};
CREATE TRIGGER facts_identity_readiness_admin_guard_truncate BEFORE TRUNCATE ON ${rd} FOR EACH STATEMENT EXECUTE FUNCTION ${guard};

ALTER TABLE ${st}
    ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0;

ALTER TABLE ${rd}
    ADD COLUMN IF NOT EXISTS begin_generation BIGINT;

-- The live store generation (0 when the store row is absent).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_store_generation() RETURNS BIGINT
LANGUAGE sql STABLE AS $$
    SELECT COALESCE((SELECT t.generation FROM ${st} t WHERE t.singleton IS TRUE LIMIT 1), 0);
$$;

-- 0020's begin; the row also records the generation it began under.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_begin(p_cms_schema TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_identity BOOLEAN;
    v_new TEXT;
    v_state TEXT;
    v_gen BIGINT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    SELECT t.generation INTO v_gen FROM ${st} t WHERE t.singleton IS TRUE FOR SHARE;
    v_gen := COALESCE(v_gen, 0);
    v_identity := ${s}.facts_identity_catalog(v_schema);
    v_new := CASE WHEN v_identity OR ${sessionFacts} THEN 'pending' ELSE 'absent' END;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, rule_epoch, store_id, server_identity, begin_generation)
    VALUES (v_schema, v_new, now(),
            CASE WHEN v_new = 'absent' THEN ${epoch} END,
            CASE WHEN v_new = 'absent' THEN ${storeId} END,
            CASE WHEN v_new = 'absent' THEN ${server} END,
            v_gen)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = CASE WHEN r.state = 'absent' AND v_identity THEN 'pending' ELSE r.state END,
            attempted_at = now(),
            begin_generation = v_gen
    RETURNING r.state INTO v_state;
    RETURN v_state;
END;
$$;

-- 0020's mark, bound to the store generation the caller read before begin.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT, p_generation BIGINT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_error TEXT := left(COALESCE(p_error, 'not reconciled'), 500);
    v_state TEXT;
    v_begin BIGINT;
    v_gen BIGINT;
    v_unmarked BIGINT;
    v_store UUID;
    v_server TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    IF p_ok IS TRUE THEN
        -- Held until commit: a concurrent rotation waits for this mark, or committed before it.
        SELECT t.generation INTO v_gen FROM ${st} t WHERE t.singleton IS TRUE FOR SHARE;
        v_gen := COALESCE(v_gen, 0);
        SELECT r.state, r.begin_generation INTO v_state, v_begin FROM ${rd} r WHERE r.cms_schema = v_schema FOR UPDATE;
        IF v_state IS NULL THEN
            INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
            VALUES (v_schema, 'failed', now(), 'readiness row missing at mark (registration did not complete)')
            ON CONFLICT (cms_schema) DO NOTHING;
            SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema;
            RETURN CASE WHEN v_state = 'ready' THEN 'failed' ELSE COALESCE(v_state, 'failed') END;
        END IF;
        IF v_state = 'absent' THEN
            RETURN 'absent';   -- never ready
        END IF;
        IF p_generation IS NULL OR v_begin IS NULL OR p_generation <> v_gen OR v_begin <> v_gen THEN
            UPDATE ${rd} AS r
               SET state = CASE WHEN r.state = 'failed' THEN 'failed' ELSE 'pending' END,
                   rule_epoch = NULL, store_id = NULL, server_identity = NULL,
                   last_error = 'stale generation: the store was rotated after this reconcile began'
             WHERE r.cms_schema = v_schema;
            RETURN 'stale';
        END IF;
        v_store := ${storeId};
        v_server := ${server};
        IF v_store IS NULL OR v_server IS NULL THEN
            UPDATE ${rd} AS r
               SET state = 'failed',
                   last_error = 'store identity not bound to this server (' || ${s}.facts_identity_store_state() || ')'
             WHERE r.cms_schema = v_schema;
            RETURN 'failed';
        END IF;
        v_unmarked := ${s}.facts_identity_unmarked_count();
        IF v_unmarked = 0 THEN
            UPDATE ${rd} AS r
               SET state = 'ready', ready_at = now(), last_error = NULL,
                   rule_epoch = ${epoch}, store_id = v_store, server_identity = v_server
             WHERE r.cms_schema = v_schema;
            RETURN 'ready';
        END IF;
        UPDATE ${rd} AS r
           SET state = 'failed', last_error = 'unmarked session facts remain: ' || v_unmarked
         WHERE r.cms_schema = v_schema;
        RETURN 'failed';
    END IF;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
    VALUES (v_schema, 'failed', now(), v_error)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = 'failed',
            last_error = EXCLUDED.last_error;
    RETURN 'failed';
END;
$$;

-- The 0020 signature (older workers): carries no generation, so it never opens a row.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RETURN ${s}.facts_identity_readiness_mark(p_cms_schema, p_ok, p_error, NULL::BIGINT);
END;
$$;

-- 0020's rotation; also advances the generation and clears every begin_generation.
-- Runs with the caller's rights (not a definer): the guards above decide who may write.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_store_rotate() RETURNS UUID AS $$
DECLARE
    v_server TEXT := ${server};
    v_id UUID := md5(random()::text || clock_timestamp()::text)::uuid;
BEGIN
    IF v_server IS NULL THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_UNVERIFIABLE: the server identity (pg_control_system) cannot be read';
    END IF;
    INSERT INTO ${st} AS t (singleton, store_id, server_identity, generation)
    VALUES (TRUE, v_id, v_server, 1)
    ON CONFLICT (singleton) DO UPDATE
        SET store_id = EXCLUDED.store_id, server_identity = EXCLUDED.server_identity, created_at = now(),
            generation = t.generation + 1;
    UPDATE ${rd} AS r
       SET state = 'pending', rule_epoch = NULL, store_id = NULL, server_identity = NULL,
           begin_generation = NULL, last_error = 'store rotated', attempted_at = now();
    RETURN v_id;
END;
$$ LANGUAGE plpgsql;
REVOKE ALL ON FUNCTION ${s}.facts_identity_store_rotate() FROM PUBLIC;

-- The admin role rotates: EXECUTE on the rotation and the rights it needs (only when the role exists).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN
        GRANT USAGE ON SCHEMA ${s} TO ${role};
        GRANT SELECT, INSERT, UPDATE ON ${st}, ${rd} TO ${role};
        GRANT SELECT ON ${s}.facts_identity_cms TO ${role};
        GRANT EXECUTE ON FUNCTION ${s}.facts_identity_store_generation(), ${server} TO ${role};
        GRANT EXECUTE ON FUNCTION ${s}.facts_identity_store_rotate() TO ${role};
    END IF;
END $$;
`;
}

// ─── Migration 0022: in-statement pin gate, held marker, trusted reconcile+mark, runtime role (WO-SEC-16) ──
//
// 1. The deployment pin (PILOTSWARM_IDENTITY_FACTS_STORE_PIN, outside the database) is checked
//    inside every facts statement: facts_identity_gate(pin, flag, read) is part of the same SQL as
//    the read, write, delete, purge or crawl mark (PgFactStore), so no separate precheck can race
//    a restore. facts_identity_reconcile_and_mark gates itself the same way.
// 2. The held marker: facts_identity_marker gets its one row the first time a live (not
//    quarantined) identity-protected fact is written or a readiness row is opened with the identity
//    flag on, and is never removed. A store that has held
//    identity data refuses reads with the identity flag off (IDENTITY_FACTS_STORE_HELD) and needs
//    the pin for writes; a store that never held identity data keeps flag-off managed use.
// 3. facts_identity_reconcile_and_mark(cms, pin, flag): begin, reconcile and mark in one trusted
//    transaction (SECURITY DEFINER). It computes the reconcile result itself; no caller supplies
//    success. The store generation is held FOR SHARE for the whole transaction, so a rotation
//    either waits for it or commits first (and the row is then rewritten pending by the rotation).
// 4. The 0016–0021 begin and marks no longer change readiness at all: they answer 'refused'.
//    Workers older than 0022 are excluded from the identity cutover (they cannot open or close a row).
// 5. PUBLIC loses EXECUTE on begin, the marks, reconcile and attach. The role
//    pilotswarm_identity_runtime (NOLOGIN; created when the migrating role may) gets the facts
//    rights a store needs and EXECUTE on reconcile_and_mark, but no write on the identity control
//    tables (store, readiness, marker, catalog registry) and no rotation.
function migration_0022_identity_facts_pin_gate_and_runtime_role(schema: string): string {
    const s = `"${schema}"`;
    const rd = `${s}.facts_identity_readiness`;
    const st = `${s}.facts_identity_store`;
    const mk = `${s}.facts_identity_marker`;
    const cms = `${s}.facts_identity_cms`;
    const epoch = String(IDENTITY_RULE_EPOCH);
    const storeId = `${s}.facts_identity_store_id()`;
    const server = `${s}.facts_identity_server_identity()`;
    const sessionFacts = `EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.session_id > '')`;
    const admin = IDENTITY_ADMIN_ROLE;
    const runtime = IDENTITY_RUNTIME_ROLE;
    const unheldGuc = "pilotswarm.identity_unheld_open";
    return `
-- The runtime role (NOLOGIN). Absent when the migrating role may not create roles.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${runtime}') THEN
        CREATE ROLE ${runtime} NOLOGIN;
    END IF;
EXCEPTION WHEN insufficient_privilege OR duplicate_object OR unique_violation THEN
    NULL;
END $$;

-- The held marker: one row, inserted once, never updated or removed.
CREATE TABLE IF NOT EXISTS ${mk} (
    singleton  BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    held_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ${s}.facts_identity_marker_guard() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RAISE EXCEPTION 'IDENTITY_FACTS_STORE_HELD: facts_identity_marker is never changed or removed'
        USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_marker_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS facts_identity_marker_guard ON ${mk};
CREATE TRIGGER facts_identity_marker_guard BEFORE UPDATE OR DELETE ON ${mk} FOR EACH ROW EXECUTE FUNCTION ${s}.facts_identity_marker_guard();
DROP TRIGGER IF EXISTS facts_identity_marker_guard_truncate ON ${mk};
CREATE TRIGGER facts_identity_marker_guard_truncate BEFORE TRUNCATE ON ${mk} FOR EACH STATEMENT EXECUTE FUNCTION ${s}.facts_identity_marker_guard();

CREATE OR REPLACE FUNCTION ${s}.facts_identity_mark_held() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.identity_protected IS TRUE AND NEW.identity_quarantined_at IS NULL THEN
        INSERT INTO ${mk} (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_mark_held() FROM PUBLIC;
DROP TRIGGER IF EXISTS facts_identity_mark_held ON ${s}.facts;
CREATE TRIGGER facts_identity_mark_held AFTER INSERT OR UPDATE ON ${s}.facts FOR EACH ROW EXECUTE FUNCTION ${s}.facts_identity_mark_held();

-- Existing stores: held when a live identity fact exists or a readiness row was ever opened.
INSERT INTO ${mk} (singleton)
SELECT TRUE
 WHERE EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.identity_protected IS TRUE AND f.identity_quarantined_at IS NULL)
    OR EXISTS (SELECT 1 FROM ${rd} r WHERE r.ready_at IS NOT NULL)
ON CONFLICT (singleton) DO NOTHING;

-- The live store against the deployment pin: 'ok', 'missing' (no entry) or 'mismatch'.
-- An unreadable live value (an unbound or copied store, no server identity, a Unix socket) never matches.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_pin_state(p_pin JSONB) RETURNS TEXT
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_uuid TEXT;
    v_server TEXT;
    v_addr TEXT;
BEGIN
    IF p_pin IS NULL OR jsonb_typeof(p_pin) <> 'array' OR jsonb_array_length(p_pin) = 0 THEN
        RETURN 'missing';
    END IF;
    v_uuid := lower(${storeId}::text);
    v_server := ${server};
    v_addr := host(inet_server_addr()) || ':' || inet_server_port()::text;
    IF v_uuid IS NULL OR v_server IS NULL OR v_addr IS NULL THEN
        RETURN 'mismatch';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_pin) e
                WHERE jsonb_typeof(e) = 'object'
                  AND lower(e ->> 'uuid') = v_uuid AND e ->> 'server' = v_server AND e ->> 'addr' = v_addr) THEN
        RETURN 'ok';
    END IF;
    RETURN 'mismatch';
END;
$$;

-- The gate every facts statement carries. TRUE or an exception (the statement then does nothing).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_gate(p_pin JSONB, p_flag BOOLEAN, p_read BOOLEAN) RETURNS BOOLEAN
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_held BOOLEAN := EXISTS (SELECT 1 FROM ${mk});
    v_pin TEXT;
BEGIN
    PERFORM set_config('${unheldGuc}', '', true);
    IF p_flag IS NOT TRUE THEN
        IF NOT v_held THEN
            PERFORM set_config('${unheldGuc}', '${schema.replace(/'/g, "''")}', true);
            RETURN TRUE;   -- never held identity data: managed use without a pin
        END IF;
        IF p_read IS NOT FALSE THEN
            RAISE EXCEPTION 'IDENTITY_FACTS_STORE_HELD: facts schema ${schema.replace(/'/g, "''")} has held identity data; its facts are not read with the identity flag off'
                USING ERRCODE = '42501';
        END IF;
    END IF;
    v_pin := ${s}.facts_identity_pin_state(p_pin);
    IF v_pin = 'missing' THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_PIN_MISSING: PILOTSWARM_IDENTITY_FACTS_STORE_PIN has no entry for facts schema ${schema.replace(/'/g, "''")}'
            USING ERRCODE = '42501';
    END IF;
    IF v_pin <> 'ok' THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_PIN_MISMATCH: the live facts store (store id, server identity or address) is not the pinned one'
            USING ERRCODE = '42501';
    END IF;
    -- TODO(restore-generation): when the owner chooses an external restore-generation counter, compare it here (p_pin entries may carry it); until then an operator rule applies.
    RETURN TRUE;
END;
$$;

-- Begin, reconcile and mark in one trusted transaction. The result is computed here; no caller supplies it.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_reconcile_and_mark(p_cms_schema TEXT, p_pin JSONB, p_flag BOOLEAN) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_identity BOOLEAN;
    v_new TEXT;
    v_state TEXT;
    v_gen BIGINT;
    v_ok BOOLEAN := FALSE;
    v_error TEXT;
    v_unmarked BIGINT;
    v_store UUID;
    v_server TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    BEGIN
        PERFORM ${s}.facts_identity_gate(p_pin, p_flag, FALSE);
    EXCEPTION WHEN OTHERS THEN
        RETURN 'refused';
    END;
    -- Held until commit: a rotation waits for this transaction or committed before it.
    SELECT t.generation INTO v_gen FROM ${st} t WHERE t.singleton IS TRUE FOR SHARE;
    v_gen := COALESCE(v_gen, 0);
    v_identity := ${s}.facts_identity_catalog(v_schema);
    v_new := CASE WHEN v_identity OR ${sessionFacts} THEN 'pending' ELSE 'absent' END;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, rule_epoch, store_id, server_identity, begin_generation)
    VALUES (v_schema, v_new, now(),
            CASE WHEN v_new = 'absent' THEN ${epoch} END,
            CASE WHEN v_new = 'absent' THEN ${storeId} END,
            CASE WHEN v_new = 'absent' THEN ${server} END,
            v_gen)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = CASE WHEN r.state = 'absent' AND v_identity THEN 'pending' ELSE r.state END,
            attempted_at = now(),
            begin_generation = v_gen
    RETURNING r.state INTO v_state;
    IF v_state = 'absent' THEN
        -- Register the catalog (attach) so its session rows keep other pairs from quarantining its facts.
        BEGIN
            PERFORM ${s}.facts_identity_reconcile(v_schema);
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
        RETURN 'absent';
    END IF;
    BEGIN
        v_ok := ${s}.facts_identity_reconcile(v_schema) IS TRUE;
        IF NOT v_ok THEN
            v_error := 'facts_identity_reconcile returned false';
        END IF;
    EXCEPTION WHEN OTHERS THEN
        v_ok := FALSE;
        v_error := 'facts_identity_reconcile failed: ' || SQLERRM;
    END;
    IF NOT v_ok THEN
        UPDATE ${rd} AS r SET state = 'failed', last_error = left(v_error, 500) WHERE r.cms_schema = v_schema;
        RETURN 'failed';
    END IF;
    v_store := ${storeId};
    v_server := ${server};
    IF v_store IS NULL OR v_server IS NULL THEN
        UPDATE ${rd} AS r
           SET state = 'failed',
               last_error = 'store identity not bound to this server (' || ${s}.facts_identity_store_state() || ')'
         WHERE r.cms_schema = v_schema;
        RETURN 'failed';
    END IF;
    v_unmarked := ${s}.facts_identity_unmarked_count();
    IF v_unmarked = 0 THEN
        UPDATE ${rd} AS r
           SET state = 'ready', ready_at = now(), last_error = NULL,
               rule_epoch = ${epoch}, store_id = v_store, server_identity = v_server
         WHERE r.cms_schema = v_schema;
        IF p_flag IS TRUE THEN
            -- Opened for identity use: the store is held from now on (as the backfill counts ready_at).
            INSERT INTO ${mk} (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;
        END IF;
        RETURN 'ready';
    END IF;
    UPDATE ${rd} AS r
       SET state = 'failed', last_error = 'unmarked session facts remain: ' || v_unmarked
     WHERE r.cms_schema = v_schema;
    RETURN 'failed';
END;
$$;

-- The old begin and marks (workers before 0022) change no readiness row: excluded from the cutover.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_begin(p_cms_schema TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RETURN 'refused';
END;
$$;
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT, p_generation BIGINT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RETURN 'refused';
END;
$$;
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RETURN 'refused';
END;
$$;

-- Flag-off managed reads on a store that never held identity data: the gate (flag off, no marker)
-- sets ${unheldGuc} to this schema for the transaction; facts_identity_ready() then opens only
-- while the marker is still empty. A held store (marker row) is never opened by it.
DO $$
BEGIN
    IF to_regprocedure('${s.replace(/'/g, "''")}.facts_identity_ready_strict()') IS NULL THEN
        ALTER FUNCTION ${s}.facts_identity_ready() RENAME TO facts_identity_ready_strict;
    END IF;
END $$;
CREATE OR REPLACE FUNCTION ${s}.facts_identity_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT (COALESCE(current_setting('${unheldGuc}', true), '') = '${schema.replace(/'/g, "''")}'
            AND NOT EXISTS (SELECT 1 FROM ${mk}))
        OR ${s}.facts_identity_ready_strict();
$$;

REVOKE ALL ON FUNCTION ${s}.facts_identity_readiness_begin(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ${s}.facts_identity_readiness_mark(TEXT, BOOLEAN, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ${s}.facts_identity_readiness_mark(TEXT, BOOLEAN, TEXT, BIGINT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ${s}.facts_identity_reconcile(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ${s}.facts_identity_attach(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ${s}.facts_identity_reconcile_and_mark(TEXT, JSONB, BOOLEAN) FROM PUBLIC;

-- The runtime role: facts rights, read-only identity control tables, the trusted reconcile+mark.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${runtime}') THEN
        GRANT USAGE ON SCHEMA ${s} TO ${runtime};
        GRANT SELECT, INSERT, UPDATE, DELETE ON ${s}.facts TO ${runtime};
        GRANT SELECT, INSERT, UPDATE, DELETE ON ${s}.facts_identity_tombstones TO ${runtime};
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${runtime};
        GRANT SELECT ON ${st}, ${rd}, ${mk}, ${cms}, ${s}.schema_migrations TO ${runtime};
        GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_readiness_begin(TEXT) FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_readiness_mark(TEXT, BOOLEAN, TEXT) FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_readiness_mark(TEXT, BOOLEAN, TEXT, BIGINT) FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_reconcile(TEXT) FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_attach(TEXT) FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_store_rotate() FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_admin_guard() FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_marker_guard() FROM ${runtime};
        REVOKE EXECUTE ON FUNCTION ${s}.facts_identity_mark_held() FROM ${runtime};
    END IF;
END $$;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${st} FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${rd} FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${mk} FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${cms} FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${runtime}') THEN
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${st} FROM ${runtime};
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${rd} FROM ${runtime};
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${mk} FROM ${runtime};
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${cms} FROM ${runtime};
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${admin}') THEN
        GRANT SELECT ON ${mk} TO ${admin};
        -- The maintenance operation registers its configured catalog on an unbound store.
        GRANT INSERT ON ${cms} TO ${admin};
        GRANT EXECUTE ON FUNCTION ${s}.facts_identity_pin_state(JSONB) TO ${admin};
    END IF;
END $$;
`;
}

// ─── Migration 0018: monotonic identity readiness (WO-SEC-12) ────────────────
//
// 0016/0017 begin rewrote a pending/failed row to 'absent' once its catalog was
// no longer an identity catalog (e.g. dropped), and 'absent' counts as positive
// readiness: a pair that never reconciled could open by losing its catalog. 0017
// mark also set 'ready' without checking that every session fact was marked.
// 0018 makes facts_identity_readiness.state monotonic, fail closed:
//
// - Closed states: pending, failed. Open states: ready, absent.
// - Open -> closed: always allowed (mark(FALSE); begin closes an absent row
//   whose catalog has become an identity catalog).
// - Closed -> open: only pending|failed -> ready, only by
//   facts_identity_readiness_mark(ok = TRUE), and only while
//   facts_identity_unmarked_count() = 0. Otherwise the row is recorded failed
//   ('unmarked session facts remain: <n>').
// - 'absent' is written only when begin INSERTs a brand-new row for a catalog
//   that is not an identity catalog while no session fact exists. Nothing
//   UPDATEs a row to 'absent'; nothing sets an absent row to 'ready'.
//
// 1. facts_identity_unmarked_count(): session facts not yet safe — unprotected
//    facts of identity sessions in any existing registered catalog, plus
//    unprotected, unquarantined orphans (no row in any existing registered
//    catalog) at or after the identity-era cutoff, with 0015's predicates. No
//    registered catalog / unknown era: every unprotected, unquarantined orphan.
// 2. facts_identity_readiness_begin / _mark: redefined (same signatures) per
//    the rule above.
// 3. Fix-up: every 'absent' row is set 'pending' while session facts exist
//    (rows 0016/0017 begin may have downgraded).
// facts_identity_ready() and facts_identity_pair_ready() keep 0017's
// definitions. 0017 and earlier are unchanged.
function migration_0018_identity_facts_monotonic_readiness(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const rd = `${s}.facts_identity_readiness`;
    // TRUE while any fact (soft-deleted included) carries a session id (idx_<schema>_facts_session).
    const sessionFacts = `EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.session_id > '')`;
    return `
-- Session facts that are not safe yet (see the header of migration_0018, item 1).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_unmarked_count() RETURNS BIGINT AS $$
DECLARE
    v_cms TEXT;
    v_rel REGCLASS;
    v_mig REGCLASS;
    v_applied TIMESTAMPTZ;
    v_cutoff TIMESTAMPTZ;
    v_cutoff_known BOOLEAN := TRUE;
    v_no_row TEXT := '';
    v_n BIGINT;
    v_total BIGINT := 0;
BEGIN
    FOR v_cms IN
        SELECT DISTINCT c.cms_schema FROM ${s}.facts_identity_cms c WHERE c.cms_schema IS NOT NULL
    LOOP
        v_rel := to_regclass(format('%I.sessions', v_cms));
        CONTINUE WHEN v_rel IS NULL;
        -- A session row in any catalog (any mode, soft-deleted included) means not an orphan.
        v_no_row := v_no_row || format(' AND NOT EXISTS (SELECT 1 FROM %s s WHERE s.session_id = f.session_id)', v_rel);
        CONTINUE WHEN NOT EXISTS (
            SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = v_rel AND a.attname = 'identity_mode' AND NOT a.attisdropped
        );

        -- Unprotected facts of an identity session (soft-deleted rows included).
        EXECUTE format(
            'SELECT count(*) FROM ${t} f WHERE f.identity_protected = FALSE AND f.session_id IN (SELECT s.session_id FROM %s s WHERE s.identity_mode = %L)',
            v_rel, 'user')
           INTO v_n;
        v_total := v_total + COALESCE(v_n, 0);

        -- Identity era: when this catalog applied CMS migration 0106 (0015's cutoff).
        v_applied := NULL;
        v_mig := to_regclass(format('%I.schema_migrations', v_cms));
        IF v_mig IS NOT NULL AND (
            SELECT count(*) FROM pg_attribute a
             WHERE a.attrelid = v_mig AND a.attname IN ('version', 'applied_at') AND NOT a.attisdropped
        ) = 2 THEN
            EXECUTE format('SELECT max(m.applied_at) FROM %s m WHERE m.version = %L', v_mig, '0106')
               INTO v_applied;
        END IF;
        IF v_applied IS NULL THEN
            v_cutoff_known := FALSE;
        ELSIF v_cutoff IS NULL OR v_applied < v_cutoff THEN
            v_cutoff := v_applied;
        END IF;
    END LOOP;
    IF NOT v_cutoff_known THEN
        v_cutoff := NULL;   -- era unknown (or no identity catalog): every orphan counts
    END IF;

    -- Identity-era orphans the reconcile has not quarantined (0015's predicates).
    EXECUTE
        'SELECT count(*) FROM ${t} f'
        || ' WHERE f.identity_protected = FALSE AND f.identity_quarantined_at IS NULL'
        || ' AND f.session_id IS NOT NULL AND length(f.session_id) > 0'
        || ' AND ($1::timestamptz IS NULL OR GREATEST(f.created_at, f.updated_at, f.deleted_at) >= $1::timestamptz)'
        || v_no_row
      INTO v_n
      USING v_cutoff;
    RETURN v_total + COALESCE(v_n, 0);
END;
$$ LANGUAGE plpgsql STABLE;

-- Run (own statement) before facts_identity_reconcile. Returns the resulting state. Never opens a row:
-- 'absent' only for a brand-new row (no identity catalog, no session fact); an existing pending/failed/ready
-- row keeps its state; an absent row closes (pending) once its catalog is an identity catalog.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_begin(p_cms_schema TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_identity BOOLEAN;
    v_state TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    v_identity := ${s}.facts_identity_catalog(v_schema);
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at)
    VALUES (v_schema,
            CASE WHEN v_identity OR ${sessionFacts} THEN 'pending' ELSE 'absent' END,
            now())
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = CASE WHEN r.state = 'absent' AND v_identity THEN 'pending' ELSE r.state END,
            attempted_at = now()
    RETURNING r.state INTO v_state;
    RETURN v_state;
END;
$$ LANGUAGE plpgsql;

-- Record a reconcile outcome. Returns the resulting state. pending/failed/ready -> 'ready' only with zero
-- unmarked session facts; an absent row is never made ready; a missing row is recorded failed.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_error TEXT := left(COALESCE(p_error, 'not reconciled'), 500);
    v_state TEXT;
    v_unmarked BIGINT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    IF p_ok IS TRUE THEN
        SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema FOR UPDATE;
        IF v_state IS NULL THEN
            INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
            VALUES (v_schema, 'failed', now(), 'readiness row missing at mark (registration did not complete)')
            ON CONFLICT (cms_schema) DO NOTHING;
            SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema;
            RETURN CASE WHEN v_state = 'ready' THEN 'failed' ELSE COALESCE(v_state, 'failed') END;
        END IF;
        IF v_state = 'absent' THEN
            RETURN 'absent';   -- never ready
        END IF;
        v_unmarked := ${s}.facts_identity_unmarked_count();
        IF v_unmarked = 0 THEN
            UPDATE ${rd} AS r
               SET state = 'ready', ready_at = now(), last_error = NULL
             WHERE r.cms_schema = v_schema;
            RETURN 'ready';
        END IF;
        UPDATE ${rd} AS r
           SET state = 'failed', last_error = 'unmarked session facts remain: ' || v_unmarked
         WHERE r.cms_schema = v_schema;
        RETURN 'failed';
    END IF;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
    VALUES (v_schema, 'failed', now(), v_error)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = 'failed',
            last_error = EXCLUDED.last_error;
    RETURN 'failed';
END;
$$ LANGUAGE plpgsql;

-- Fail closed: an absent row while session facts exist may have been downgraded by 0016/0017 begin.
UPDATE ${rd}
   SET state = 'pending', last_error = '0018: absent row with session facts'
 WHERE state = 'absent' AND ${sessionFacts};
`;
}

// ─── Migration 0017: positive readiness for the actual pair (WO-SEC-11) ──────
//
// 0016 inferred "ready" from the absence of a blocking row: a deleted or never
// written readiness row, a pending/failed pair whose catalog was dropped, and a
// failed readiness registration all read as ready. 0017 requires positive
// readiness, fail closed:
//
// 1. facts_identity_ready() (same signature; every 0016 wrapper calls it) is
//    TRUE only when (a) no pending/failed row names a catalog with identity
//    sessions — or ANY session fact (deleted or not) remains in this schema;
//    (b) no absent row's catalog has gained identity sessions (0016 rule);
//    (c) every catalog in facts_identity_cms has a readiness row; and (d) while
//    session facts exist, at least one row is ready or absent.
// 2. facts_identity_pair_ready(cms): that pair's row exists and is ready, and
//    facts_identity_ready(). NULL/blank/missing => FALSE. PgFactStore decides
//    its own readiness with it (a missing own row is never ready).
// 3. facts_identity_readiness_mark sets 'ready' only on an existing pending or
//    ready row (the one begin wrote); a missing row is recorded failed, a
//    failed/absent row is left as it is. A failure is recorded as before.
// 4. facts_tombstone_stats returns no row while not ready (wraps the previous
//    function, renamed facts_tombstone_stats_0016, body unchanged).
// 0016 and earlier are unchanged.
function migration_0017_identity_facts_pair_readiness(schema: string): string {
    const s = `"${schema}"`;
    const rd = `${s}.facts_identity_readiness`;
    const ready = `${s}.facts_identity_ready()`;
    // TRUE while any fact (soft-deleted included) carries a session id (idx_<schema>_facts_session).
    const sessionFacts = `EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.session_id > '')`;
    return `
-- Positive readiness only: see the header of migration_0017 for (a)-(d).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT NOT EXISTS (
               SELECT 1 FROM ${rd} r
                WHERE r.state IN ('pending', 'failed')
                  AND (${s}.facts_identity_catalog(r.cms_schema) OR ${sessionFacts})
           )
       AND NOT EXISTS (
               SELECT 1 FROM ${rd} r
                WHERE r.state = 'absent'
                  AND ${s}.facts_identity_catalog(r.cms_schema)
           )
       AND NOT EXISTS (
               SELECT 1 FROM ${s}.facts_identity_cms c
                WHERE NOT EXISTS (SELECT 1 FROM ${rd} r WHERE r.cms_schema = c.cms_schema)
           )
       AND (NOT ${sessionFacts}
            OR EXISTS (SELECT 1 FROM ${rd} r WHERE r.state IN ('ready', 'absent')));
$$;

-- The pair (this facts schema, p_cms_schema) is positively ready.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_pair_ready(p_cms_schema TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(
        NULLIF(btrim(p_cms_schema), '') IS NOT NULL
        AND EXISTS (
            SELECT 1 FROM ${rd} r
             WHERE r.cms_schema = btrim(p_cms_schema)
               AND r.state = 'ready'
        )
        AND ${ready},
        FALSE);
$$;

-- Record a reconcile outcome. Returns the resulting state. 'ready' only on the row begin wrote.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_error TEXT := left(COALESCE(p_error, 'not reconciled'), 500);
    v_state TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    IF p_ok IS TRUE THEN
        UPDATE ${rd} AS r
           SET state = 'ready', ready_at = now(), last_error = NULL
         WHERE r.cms_schema = v_schema AND r.state IN ('pending', 'ready')
        RETURNING r.state INTO v_state;
        IF v_state IS NOT NULL THEN
            RETURN v_state;
        END IF;
        SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema;
        IF v_state IS NOT NULL THEN
            RETURN v_state;   -- failed/absent: not overwritten with ready
        END IF;
        INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
        VALUES (v_schema, 'failed', now(), 'readiness row missing at mark (registration did not complete)')
        ON CONFLICT (cms_schema) DO NOTHING;
        SELECT r.state INTO v_state FROM ${rd} r WHERE r.cms_schema = v_schema;
        RETURN CASE WHEN v_state = 'ready' THEN 'failed' ELSE COALESCE(v_state, 'failed') END;
    END IF;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, last_error)
    VALUES (v_schema, 'failed', now(), v_error)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = 'failed',
            last_error = EXCLUDED.last_error;
    RETURN 'failed';
END;
$$ LANGUAGE plpgsql;

-- Admin tombstone aggregate: no row while not ready (previous body unchanged, renamed).
ALTER FUNCTION ${s}.facts_tombstone_stats(INT) RENAME TO facts_tombstone_stats_0016;
CREATE OR REPLACE FUNCTION ${s}.facts_tombstone_stats(
    p_ttl_seconds INT DEFAULT 21600
) RETURNS TABLE (
    pending_total BIGINT,
    unreconciled BIGINT,
    ttl_blocked BIGINT,
    oldest_unreconciled_age_seconds DOUBLE PRECISION,
    reconciled_unswept BIGINT
) AS $$
BEGIN
    IF ${ready} IS NOT TRUE THEN
        RETURN;
    END IF;
    RETURN QUERY SELECT r.* FROM ${s}.facts_tombstone_stats_0016(p_ttl_seconds) r;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0016: durable identity readiness (WO-SEC-10) ──────────────────
//
// A failed facts_identity_reconcile (0015) used to refuse identity mode only in
// the process that ran it: every other process sharing the facts schema kept
// serving rows that may be unprotected identity facts. 0016 makes the outcome
// durable and gates the session-row reads on it.
//
// 1. facts_identity_readiness: one row per CMS schema attached to this facts
//    schema — pending (a reconcile is due or running), ready, failed, or absent
//    (the catalog has no identity sessions table). Pairs registered before 0016
//    start pending: they are not ready until new code reconciles them.
// 2. facts_identity_ready(): FALSE while any pending/failed row names a catalog
//    that still has an identity sessions table. Dropped or non-identity catalogs
//    never block.
// 3. facts_identity_readiness_begin / _mark: PgFactStore.initialize (and its
//    retry timer) runs begin in its own statement BEFORE the reconcile, so a
//    crash or failure leaves a durable not-ready row, then marks the outcome.
//    A ready row stays ready while it is re-verified (readers do not flap).
// 4. Reads: facts_read_facts and facts_read_uncrawled return only rows without
//    a session id while not ready; the three facts stats functions return no
//    rows. Each wraps the 0015 function, renamed <name>_0015 (bodies unchanged).
//    Independent of PILOTSWARM_IDENTITY_SESSIONS. Writes, deletes, purge,
//    tombstone stats and crawl flags are unchanged.
function migration_0016_identity_facts_readiness(schema: string): string {
    const s = `"${schema}"`;
    const rd = `${s}.facts_identity_readiness`;
    const ready = `${s}.facts_identity_ready()`;
    const factRow = `
    scope_key  TEXT,
    key        TEXT,
    value      JSONB,
    agent_id   TEXT,
    session_id TEXT,
    shared     BOOLEAN,
    tags       TEXT[],
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    etag       BIGINT`;
    const statsRow = `
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ`;
    return `
CREATE TABLE IF NOT EXISTS ${rd} (
    cms_schema    TEXT PRIMARY KEY,
    state         TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'failed', 'absent')),
    attempted_at  TIMESTAMPTZ,
    ready_at      TIMESTAMPTZ,
    last_error    TEXT
);

-- Pairs attached before 0016 are not ready until new code reconciles them.
INSERT INTO ${rd} (cms_schema, state)
SELECT c.cms_schema, 'pending' FROM ${s}.facts_identity_cms c
ON CONFLICT (cms_schema) DO NOTHING;

-- TRUE when the catalog has a sessions table with an identity_mode column.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_catalog(p_cms_schema TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = to_regclass(format('%I.sessions', NULLIF(btrim(p_cms_schema), '')))
           AND a.attname = 'identity_mode'
           AND NOT a.attisdropped
    );
$$;

-- FALSE while a pending/failed pair names a catalog that still holds identity sessions.
-- An 'absent' pair whose catalog has gained identity sessions since (CMS migrated after
-- the facts store checked it) was never reconciled: it blocks too, until begin re-runs.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT NOT EXISTS (
        SELECT 1 FROM ${rd} r
         WHERE r.state IN ('pending', 'failed', 'absent')
           AND ${s}.facts_identity_catalog(r.cms_schema)
    );
$$;

-- Run (own statement) before facts_identity_reconcile. Returns the resulting state.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_begin(p_cms_schema TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_state TEXT;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    IF NOT ${s}.facts_identity_catalog(v_schema) THEN
        INSERT INTO ${rd} AS r (cms_schema, state, attempted_at) VALUES (v_schema, 'absent', now())
        ON CONFLICT (cms_schema) DO UPDATE SET state = 'absent', attempted_at = now();
        RETURN 'absent';
    END IF;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at) VALUES (v_schema, 'pending', now())
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = CASE WHEN r.state = 'ready' THEN 'ready' ELSE 'pending' END,
            attempted_at = now()
    RETURNING r.state INTO v_state;
    RETURN v_state;
END;
$$ LANGUAGE plpgsql;

-- Record a reconcile outcome. Returns the resulting state.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_readiness_mark(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT) RETURNS TEXT AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_ok BOOLEAN := p_ok IS TRUE;
    v_state TEXT := CASE WHEN p_ok IS TRUE THEN 'ready' ELSE 'failed' END;
    v_error TEXT := CASE WHEN p_ok IS TRUE THEN NULL ELSE left(COALESCE(p_error, 'not reconciled'), 500) END;
BEGIN
    IF v_schema IS NULL THEN
        RETURN 'absent';
    END IF;
    INSERT INTO ${rd} AS r (cms_schema, state, attempted_at, ready_at, last_error)
    VALUES (v_schema, v_state, now(), CASE WHEN v_ok THEN now() END, v_error)
    ON CONFLICT (cms_schema) DO UPDATE
        SET state = EXCLUDED.state,
            ready_at = CASE WHEN v_ok THEN now() ELSE r.ready_at END,
            last_error = EXCLUDED.last_error;
    RETURN v_state;
END;
$$ LANGUAGE plpgsql;

-- Reads: wrap the 0015 functions (bodies unchanged, renamed <name>_0015).
ALTER FUNCTION ${s}.facts_read_facts(TEXT, TEXT, TEXT[], TEXT, TEXT[], TEXT, TEXT, INT, BOOLEAN, TEXT[], TEXT, TEXT, TEXT) RENAME TO facts_read_facts_0015;
CREATE OR REPLACE FUNCTION ${s}.facts_read_facts(
    p_scope              TEXT,
    p_reader_session_id  TEXT,
    p_granted_ids        TEXT[],
    p_key_pattern        TEXT,
    p_tags               TEXT[],
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_limit              INT,
    p_unrestricted       BOOLEAN DEFAULT FALSE,
    p_scope_keys         TEXT[]  DEFAULT NULL,
    p_cms_schema         TEXT    DEFAULT NULL,
    p_principal_provider TEXT    DEFAULT NULL,
    p_principal_subject  TEXT    DEFAULT NULL
) RETURNS TABLE (${factRow}
) AS $$
DECLARE
    v_ready BOOLEAN := ${ready};
BEGIN
    RETURN QUERY
    SELECT r.* FROM ${s}.facts_read_facts_0015(
        p_scope, p_reader_session_id, p_granted_ids, p_key_pattern, p_tags, p_session_id, p_agent_id,
        p_limit, p_unrestricted, p_scope_keys, p_cms_schema, p_principal_provider, p_principal_subject) r
    WHERE v_ready OR r.session_id IS NULL OR r.session_id = '';
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION ${s}.facts_read_uncrawled(TEXT, INT) RENAME TO facts_read_uncrawled_0015;
CREATE OR REPLACE FUNCTION ${s}.facts_read_uncrawled(
    p_key_prefix TEXT,
    p_limit      INT
) RETURNS TABLE (${factRow}
) AS $$
DECLARE
    v_ready BOOLEAN := ${ready};
BEGIN
    RETURN QUERY
    SELECT r.* FROM ${s}.facts_read_uncrawled_0015(p_key_prefix, p_limit) r
    WHERE v_ready OR r.session_id IS NULL OR r.session_id = '';
END;
$$ LANGUAGE plpgsql STABLE;

-- Stats aggregate session rows: nothing while not ready.
ALTER FUNCTION ${s}.facts_get_session_facts_stats(TEXT) RENAME TO facts_get_session_facts_stats_0015;
CREATE OR REPLACE FUNCTION ${s}.facts_get_session_facts_stats(
    p_session_id TEXT
) RETURNS TABLE (${statsRow}
) AS $$
BEGIN
    IF ${ready} IS NOT TRUE THEN
        RETURN;
    END IF;
    RETURN QUERY SELECT r.* FROM ${s}.facts_get_session_facts_stats_0015(p_session_id) r;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION ${s}.facts_get_facts_stats_for_sessions(TEXT[]) RENAME TO facts_get_facts_stats_for_sessions_0015;
CREATE OR REPLACE FUNCTION ${s}.facts_get_facts_stats_for_sessions(
    p_session_ids TEXT[]
) RETURNS TABLE (${statsRow}
) AS $$
BEGIN
    IF ${ready} IS NOT TRUE THEN
        RETURN;
    END IF;
    RETURN QUERY SELECT r.* FROM ${s}.facts_get_facts_stats_for_sessions_0015(p_session_ids) r;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION ${s}.facts_get_shared_facts_stats() RENAME TO facts_get_shared_facts_stats_0015;
CREATE OR REPLACE FUNCTION ${s}.facts_get_shared_facts_stats()
RETURNS TABLE (${statsRow}
) AS $$
BEGIN
    IF ${ready} IS NOT TRUE THEN
        RETURN;
    END IF;
    RETURN QUERY SELECT r.* FROM ${s}.facts_get_shared_facts_stats_0015() r;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0015: legacy orphan facts (WO-SEC-9) ──────────────────────────
//
// 0014 marks a fact identity-protected only when its CMS session row says
// identity_mode = 'user' at write time. Two gaps remain:
//
// 1. Tombstones. A hard-deleted identity session leaves its session id in
//    facts_identity_tombstones (the cascade records it before deleting the
//    facts). The stamp trigger protects any later write for a tombstoned id —
//    a write that raced the delete is protected, and with no identity row left
//    the read paths (0014's orphan clause) hide it from everyone.
// 2. Orphans from before 0014. A fact whose session_id has no row at all in
//    any registered CMS (an identity session hard-deleted before the cascade
//    existed) was stored unprotected. facts_identity_reconcile (run by
//    PgFactStore.initialize) quarantines every such fact last touched
//    (GREATEST of created_at, updated_at, deleted_at) on or after the identity
//    era began — CMS migration 0106's applied_at, the earliest across the
//    registered identity CMS schemas; when that cannot be read, every orphan:
//    identity_protected = TRUE, identity_quarantined_at = now(), session id
//    tombstoned. Older orphans predate identity sessions and stay as they are.
//
// facts_identity_reconcile also re-runs 0014's attach (registration + cascade
// trigger) and the identity mark, and records reconciled_at. It returns TRUE
// only when every step succeeded; anything else refuses identity mode for the
// process (IDENTITY_FACTS_NOT_RECONCILED). Idempotent.
function migration_0015_identity_facts_orphans(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const tomb = `${s}.facts_identity_tombstones`;
    const schemaLit = schema.replace(/'/g, "''");
    return `
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS identity_quarantined_at TIMESTAMPTZ NULL;
ALTER TABLE ${s}.facts_identity_cms ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ NULL;

-- Session ids of identity sessions that were hard-deleted, and of quarantined orphans.
CREATE TABLE IF NOT EXISTS ${tomb} (
    session_id  TEXT PRIMARY KEY,
    deleted_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ${s}.facts_identity_tombstoned(p_session_id TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT p_session_id IS NOT NULL AND length(p_session_id) > 0
       AND EXISTS (SELECT 1 FROM ${tomb} tb WHERE tb.session_id = p_session_id);
$$;

-- 0014's stamp, plus: a tombstoned session id is always protected. A write that
-- moves the row to another session replaces its content: re-evaluated, quarantine cleared.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_stamp() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.session_id IS DISTINCT FROM OLD.session_id THEN
        NEW.identity_protected := ${s}.facts_is_identity_session(NEW.session_id)
            OR ${s}.facts_identity_tombstoned(NEW.session_id);
        NEW.identity_quarantined_at := NULL;
        RETURN NEW;
    END IF;
    IF (TG_OP = 'UPDATE' AND OLD.identity_protected) OR NEW.identity_protected THEN
        NEW.identity_protected := TRUE;
        RETURN NEW;
    END IF;
    NEW.identity_protected := ${s}.facts_is_identity_session(NEW.session_id)
        OR ${s}.facts_identity_tombstoned(NEW.session_id);
    RETURN NEW;
END $$;

-- 0014's cascade, plus the tombstone (same transaction as the session row delete).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_session_purge() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.identity_mode = 'user' THEN
        INSERT INTO ${tomb} (session_id) VALUES (OLD.session_id) ON CONFLICT (session_id) DO NOTHING;
        DELETE FROM ${t} WHERE session_id = OLD.session_id;
    END IF;
    RETURN OLD;
END $$;

CREATE OR REPLACE FUNCTION ${s}.facts_identity_reconcile(p_cms_schema TEXT) RETURNS BOOLEAN AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_lock_timeout TEXT := current_setting('lock_timeout');
    v_cms TEXT;
    v_rel REGCLASS;
    v_mig REGCLASS;
    v_applied TIMESTAMPTZ;
    v_cutoff TIMESTAMPTZ;
    v_cutoff_known BOOLEAN := TRUE;
    v_identity_cms INT := 0;
    v_no_row TEXT := '';
BEGIN
    IF v_schema IS NULL THEN
        RETURN FALSE;
    END IF;
    -- Processes booting together reconcile one at a time (no deadlocks between the UPDATEs).
    PERFORM pg_advisory_xact_lock(hashtext('facts_identity_reconcile:${schemaLit}'));

    -- Registration, identity mark and cascade trigger (0014).
    IF ${s}.facts_identity_attach(v_schema) IS DISTINCT FROM TRUE THEN
        RETURN FALSE;
    END IF;
    -- attach shortens lock_timeout for its CREATE TRIGGER; the rest runs under the caller's.
    PERFORM set_config('lock_timeout', v_lock_timeout, true);

    FOR v_cms IN
        SELECT DISTINCT q.x FROM (
            SELECT v_schema AS x
            UNION ALL
            SELECT c.cms_schema FROM ${s}.facts_identity_cms c
        ) q WHERE q.x IS NOT NULL
    LOOP
        v_rel := to_regclass(format('%I.sessions', v_cms));
        CONTINUE WHEN v_rel IS NULL;
        -- A session row in any catalog (any mode, soft-deleted included) means not an orphan.
        v_no_row := v_no_row || format(' AND NOT EXISTS (SELECT 1 FROM %s s WHERE s.session_id = f.session_id)', v_rel);
        CONTINUE WHEN NOT EXISTS (
            SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = v_rel AND a.attname = 'identity_mode' AND NOT a.attisdropped
        );
        v_identity_cms := v_identity_cms + 1;

        -- Mark every fact of an identity session (soft-deleted rows included).
        EXECUTE format(
            'UPDATE ${t} f SET identity_protected = TRUE WHERE f.identity_protected = FALSE AND f.session_id IN (SELECT s.session_id FROM %s s WHERE s.identity_mode = %L)',
            v_rel, 'user');

        -- Identity era: when this catalog applied CMS migration 0106.
        v_applied := NULL;
        v_mig := to_regclass(format('%I.schema_migrations', v_cms));
        IF v_mig IS NOT NULL AND (
            SELECT count(*) FROM pg_attribute a
             WHERE a.attrelid = v_mig AND a.attname IN ('version', 'applied_at') AND NOT a.attisdropped
        ) = 2 THEN
            EXECUTE format('SELECT max(m.applied_at) FROM %s m WHERE m.version = %L', v_mig, '0106')
               INTO v_applied;
        END IF;
        IF v_applied IS NULL THEN
            v_cutoff_known := FALSE;
        ELSIF v_cutoff IS NULL OR v_applied < v_cutoff THEN
            v_cutoff := v_applied;
        END IF;
    END LOOP;
    IF v_identity_cms = 0 THEN
        RETURN FALSE;
    END IF;
    IF NOT v_cutoff_known THEN
        v_cutoff := NULL;   -- era unknown: every orphan is quarantined
    END IF;

    -- Tombstoned session ids are protected.
    UPDATE ${t} f SET identity_protected = TRUE
     WHERE f.identity_protected = FALSE
       AND EXISTS (SELECT 1 FROM ${tomb} tb WHERE tb.session_id = f.session_id);

    -- Quarantine identity-era orphans; their session ids are tombstoned so later writes stay protected.
    EXECUTE
        'WITH q AS (UPDATE ${t} f SET identity_protected = TRUE, identity_quarantined_at = now()'
        || ' WHERE f.identity_quarantined_at IS NULL'
        || ' AND f.session_id IS NOT NULL AND length(f.session_id) > 0'
        || ' AND ($1::timestamptz IS NULL OR GREATEST(f.created_at, f.updated_at, f.deleted_at) >= $1::timestamptz)'
        || v_no_row
        || ' RETURNING f.session_id)'
        || ' INSERT INTO ${tomb} (session_id) SELECT DISTINCT q.session_id FROM q ON CONFLICT (session_id) DO NOTHING'
      USING v_cutoff;

    UPDATE ${s}.facts_identity_cms SET reconciled_at = now() WHERE cms_schema = v_schema;
    RETURN TRUE;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0014: identity facts on privileged paths + hard delete ────────
//
// IDS-SEC-08. 0013 protects identity facts only while their CMS sessions row
// exists, and only in facts_read_facts. This migration closes the rest:
//
// 1. A protection mark on the fact itself: facts.identity_protected, stamped by
//    the facts_identity_stamp trigger on every write from the CMS schemas
//    registered in facts_identity_cms (facts_identity_attach, called by
//    PgFactStore.initialize). The mark is sticky while session_id is unchanged,
//    so it survives a hard delete of the session row.
// 2. Fail closed on orphans: facts_read_facts returns an identity-protected
//    fact only through 0013's owner/tree rule, which needs the CMS row. No row
//    (hard-deleted) or no CMS ⇒ hidden from everyone, owner included.
// 3. Cascade: facts_identity_attach installs an AFTER DELETE trigger on the
//    CMS sessions table that hard-deletes every fact (shared rows and
//    tombstones included) of a hard-deleted identity session.
// 4. The crawler queue (facts_read_uncrawled) and the backlog stats
//    (facts_tombstone_stats, facts_get_shared_facts_stats) never include an
//    identity-protected fact: those callers have no trusted owner.
// 5. Privileged deletes: pattern scope 'shared' / 'all' and exact shared deletes
//    never touch an identity fact, whoever asks (an identity tree changes its
//    own facts through session-scope deletes only). facts_delete_fact gains
//    p_cms_schema; the 5-arg overload is dropped (a 5-arg call resolves to the
//    new function with the registered CMS schemas only).
function migration_0014_identity_facts_privileged_paths(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const schemaLit = schema.replace(/'/g, "''");
    return `
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS identity_protected BOOLEAN NOT NULL DEFAULT FALSE;

-- CMS schemas (same database) whose identity sessions protect facts in this store.
CREATE TABLE IF NOT EXISTS ${s}.facts_identity_cms (
    cms_schema  TEXT PRIMARY KEY,
    attached_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- TRUE when p_session_id is an identity session (identity_mode = 'user', soft-deleted
-- rows included) in p_cms_schema or any registered CMS schema.
CREATE OR REPLACE FUNCTION ${s}.facts_is_identity_session(
    p_session_id TEXT,
    p_cms_schema TEXT DEFAULT NULL
) RETURNS BOOLEAN AS $$
DECLARE
    v_schema TEXT;
    v_rel REGCLASS;
    v_found BOOLEAN;
BEGIN
    IF p_session_id IS NULL OR p_session_id = '' THEN
        RETURN FALSE;
    END IF;
    FOR v_schema IN
        SELECT DISTINCT q.x FROM (
            SELECT NULLIF(btrim(p_cms_schema), '') AS x
            UNION ALL
            SELECT c.cms_schema FROM ${s}.facts_identity_cms c
        ) q WHERE q.x IS NOT NULL
    LOOP
        v_rel := to_regclass(format('%I.sessions', v_schema));
        CONTINUE WHEN v_rel IS NULL;
        CONTINUE WHEN NOT EXISTS (
            SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = v_rel AND a.attname = 'identity_mode' AND NOT a.attisdropped
        );
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s s WHERE s.session_id = $1 AND s.identity_mode = %L)', v_rel, 'user')
           INTO v_found
          USING p_session_id;
        IF v_found THEN
            RETURN TRUE;
        END IF;
    END LOOP;
    RETURN FALSE;
END;
$$ LANGUAGE plpgsql STABLE;

-- Stamp the protection mark on every write. Sticky while session_id is unchanged
-- (the CMS row may be gone); a write that moves the row to another session
-- replaces its content and is re-evaluated.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_stamp() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.session_id IS DISTINCT FROM OLD.session_id THEN
        NEW.identity_protected := ${s}.facts_is_identity_session(NEW.session_id);
        RETURN NEW;
    END IF;
    IF (TG_OP = 'UPDATE' AND OLD.identity_protected) OR NEW.identity_protected THEN
        NEW.identity_protected := TRUE;
        RETURN NEW;
    END IF;
    NEW.identity_protected := ${s}.facts_is_identity_session(NEW.session_id);
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS facts_identity_stamp ON ${t};
CREATE TRIGGER facts_identity_stamp
    BEFORE INSERT OR UPDATE OF session_id, identity_protected ON ${t}
    FOR EACH ROW EXECUTE FUNCTION ${s}.facts_identity_stamp();

-- Cascade target: a hard-deleted identity session takes all of its facts with it.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_session_purge() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.identity_mode = 'user' THEN
        DELETE FROM ${t} WHERE session_id = OLD.session_id;
    END IF;
    RETURN OLD;
END $$;

-- Register a CMS schema: backfill the mark and install the cascade trigger on its
-- sessions table. Idempotent. FALSE when the CMS has no identity sessions table
-- (nothing to protect) or the trigger cannot be installed (no privilege — the
-- read path still fails closed on orphans).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_attach(p_cms_schema TEXT) RETURNS BOOLEAN AS $$
DECLARE
    v_schema TEXT := NULLIF(btrim(p_cms_schema), '');
    v_rel REGCLASS;
    v_trigger TEXT := 'facts_identity_cascade_' || substr(md5('${schemaLit}'), 1, 16);
BEGIN
    IF v_schema IS NULL THEN
        RETURN FALSE;
    END IF;
    INSERT INTO ${s}.facts_identity_cms (cms_schema) VALUES (v_schema) ON CONFLICT (cms_schema) DO NOTHING;
    v_rel := to_regclass(format('%I.sessions', v_schema));
    IF v_rel IS NULL OR NOT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_rel AND a.attname = 'identity_mode' AND NOT a.attisdropped
    ) THEN
        RETURN FALSE;
    END IF;

    EXECUTE format(
        'UPDATE ${t} f SET identity_protected = TRUE WHERE f.identity_protected = FALSE AND f.session_id IN (SELECT s.session_id FROM %s s WHERE s.identity_mode = %L)',
        v_rel, 'user');

    IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = v_rel AND tg.tgname = v_trigger) THEN
        -- CREATE TRIGGER locks the sessions table against writes: never queue behind a
        -- long transaction. A miss is retried by the next initialize; until then the
        -- read path keeps orphans hidden.
        PERFORM set_config('lock_timeout', '2s', true);
        BEGIN
            EXECUTE format(
                'CREATE TRIGGER %I AFTER DELETE ON %s FOR EACH ROW WHEN (OLD.identity_mode = %L) EXECUTE FUNCTION ${s}.facts_identity_session_purge()',
                v_trigger, v_rel, 'user');
        EXCEPTION
            WHEN duplicate_object THEN NULL;
            WHEN insufficient_privilege OR lock_not_available THEN
                RAISE WARNING 'facts_identity_attach: identity cascade trigger not installed on %: %', v_rel, SQLERRM;
                RETURN FALSE;
        END;
    END IF;
    RETURN TRUE;
END;
$$ LANGUAGE plpgsql;

-- Read: 0013's rule, plus fail closed on identity-protected facts without a CMS row.
CREATE OR REPLACE FUNCTION ${s}.facts_read_facts(
    p_scope              TEXT,
    p_reader_session_id  TEXT,
    p_granted_ids        TEXT[],
    p_key_pattern        TEXT,
    p_tags               TEXT[],
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_limit              INT,
    p_unrestricted       BOOLEAN DEFAULT FALSE,
    p_scope_keys         TEXT[]  DEFAULT NULL,
    p_cms_schema         TEXT    DEFAULT NULL,
    p_principal_provider TEXT    DEFAULT NULL,
    p_principal_subject  TEXT    DEFAULT NULL
) RETURNS TABLE (
    scope_key  TEXT,
    key        TEXT,
    value      JSONB,
    agent_id   TEXT,
    session_id TEXT,
    shared     BOOLEAN,
    tags       TEXT[],
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    etag       BIGINT
) AS $$
DECLARE
    base_sql TEXT;
    where_clauses TEXT[] := ARRAY[]::TEXT[];
    final_sql TEXT;
    v_cms_schema TEXT := COALESCE(NULLIF(btrim(p_cms_schema), ''), 'copilot_sessions');
    v_sessions_rel REGCLASS;
    v_sessions TEXT;
    v_provider TEXT := NULLIF(btrim(p_principal_provider), '');
    v_subject TEXT := NULLIF(btrim(p_principal_subject), '');
    v_reader_root TEXT;
    v_owner_pred TEXT;
    v_tree_pred TEXT;
BEGIN
    base_sql := 'SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared, f.tags, f.created_at, f.updated_at, f.deleted_at, f.etag FROM ${t} f WHERE f.deleted_at IS NULL AND ';

    IF p_unrestricted THEN
        where_clauses := array_append(where_clauses, 'TRUE');
    ELSIF p_scope = 'shared' THEN
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    ELSIF p_scope = 'session' THEN
        IF p_reader_session_id IS NULL THEN
            RETURN;
        END IF;
        where_clauses := array_append(where_clauses,
            'f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id));
    ELSIF p_reader_session_id IS NOT NULL THEN
        DECLARE
            vis_parts TEXT[] := ARRAY[
                'f.shared = TRUE',
                '(f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id) || ')'
            ];
        BEGIN
            IF p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0 THEN
                vis_parts := array_append(vis_parts,
                    '(f.shared = FALSE AND f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[]))');
            END IF;
            where_clauses := array_append(where_clauses, '(' || array_to_string(vis_parts, ' OR ') || ')');
        END;
    ELSE
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    END IF;

    v_sessions_rel := to_regclass(format('%I.sessions', v_cms_schema));
    IF v_sessions_rel IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_sessions_rel
           AND a.attname = 'identity_mode'
           AND NOT a.attisdropped
    ) THEN
        v_sessions := format('%I.sessions', v_cms_schema);

        IF p_reader_session_id IS NOT NULL THEN
            EXECUTE format(
                'SELECT COALESCE(r.root_session_id, r.session_id) FROM %s r WHERE r.session_id = $1 AND r.identity_mode = %L',
                v_sessions, 'user')
               INTO v_reader_root
              USING p_reader_session_id;
        END IF;

        IF v_provider IS NOT NULL AND v_subject IS NOT NULL THEN
            v_owner_pred := format('(s.identity_provider = %L AND s.identity_subject = %L)', v_provider, v_subject);
        ELSE
            v_owner_pred := 'FALSE';
        END IF;
        IF v_reader_root IS NOT NULL THEN
            v_tree_pred := format('COALESCE(s.root_session_id, s.session_id) = %L', v_reader_root);
        ELSE
            v_tree_pred := 'FALSE';
        END IF;

        -- Orphan (IDS-SEC-08): a protected fact whose identity row is gone is hidden from everyone.
        where_clauses := array_append(where_clauses, format(
            '(f.identity_protected = FALSE OR EXISTS (SELECT 1 FROM %s s WHERE s.session_id = f.session_id AND s.identity_mode = %L))',
            v_sessions, 'user'));

        -- Ownership: a fact of an identity session needs its owner or its own tree.
        where_clauses := array_append(where_clauses, format(
            'NOT EXISTS (SELECT 1 FROM %s s WHERE s.session_id = f.session_id AND s.identity_mode = %L AND NOT (%s OR %s))',
            v_sessions, 'user', v_owner_pred, v_tree_pred));

        IF v_reader_root IS NOT NULL THEN
            where_clauses := array_append(where_clauses, format(
                'f.shared = FALSE AND f.session_id IN (SELECT t.session_id FROM %s t WHERE COALESCE(t.root_session_id, t.session_id) = %L)',
                v_sessions, v_reader_root));
        END IF;
    ELSE
        -- No identity CMS to prove ownership against: protected facts stay hidden.
        where_clauses := array_append(where_clauses, 'f.identity_protected = FALSE');
    END IF;

    IF p_scope_keys IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.scope_key = ANY(' || quote_literal(p_scope_keys)::TEXT || '::TEXT[])');
    END IF;
    IF p_key_pattern IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.key LIKE ' || quote_literal(p_key_pattern));
    END IF;
    IF p_tags IS NOT NULL AND array_length(p_tags, 1) > 0 THEN
        where_clauses := array_append(where_clauses,
            'f.tags @> ' || quote_literal(p_tags)::TEXT || '::TEXT[]');
    END IF;
    IF p_session_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.session_id = ' || quote_literal(p_session_id));
    END IF;
    IF p_agent_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.agent_id = ' || quote_literal(p_agent_id));
    END IF;

    final_sql := base_sql || array_to_string(where_clauses, ' AND ')
        || ' ORDER BY f.updated_at DESC LIMIT ' || p_limit;

    RETURN QUERY EXECUTE final_sql;
END;
$$ LANGUAGE plpgsql;

-- Crawler queue: privileged, no trusted owner ⇒ never an identity fact (tombstones included).
CREATE OR REPLACE FUNCTION ${s}.facts_read_uncrawled(
    p_key_prefix TEXT,
    p_limit      INT
) RETURNS TABLE (
    scope_key    TEXT,
    key          TEXT,
    value        JSONB,
    agent_id     TEXT,
    session_id   TEXT,
    shared       BOOLEAN,
    tags         TEXT[],
    created_at   TIMESTAMPTZ,
    updated_at   TIMESTAMPTZ,
    deleted_at   TIMESTAMPTZ,
    etag         BIGINT
) LANGUAGE sql STABLE AS $$
    SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared,
           f.tags, f.created_at, f.updated_at, f.deleted_at, f.etag
    FROM ${t} f
    WHERE f.last_crawled_at IS NULL
      AND f.identity_protected = FALSE
      AND (p_key_prefix IS NULL
           OR f.key LIKE ${s}.facts_like_prefix(p_key_prefix) ESCAPE chr(92))
    ORDER BY f.key, f.id
    LIMIT p_limit;
$$;

-- Backlog stats never count identity facts.
CREATE OR REPLACE FUNCTION ${s}.facts_tombstone_stats(
    p_ttl_seconds INT DEFAULT 21600
) RETURNS TABLE (
    pending_total BIGINT,
    unreconciled BIGINT,
    ttl_blocked BIGINT,
    oldest_unreconciled_age_seconds DOUBLE PRECISION,
    reconciled_unswept BIGINT
) LANGUAGE sql STABLE AS $$
    SELECT
        count(*) FILTER (WHERE deleted_at IS NOT NULL)::BIGINT AS pending_total,
        count(*) FILTER (WHERE deleted_at IS NOT NULL AND last_crawled_at IS NULL)::BIGINT AS unreconciled,
        count(*) FILTER (
            WHERE deleted_at IS NOT NULL
              AND last_crawled_at IS NULL
              AND deleted_at >= now() - make_interval(secs => GREATEST(p_ttl_seconds, 0))
        )::BIGINT AS ttl_blocked,
        EXTRACT(EPOCH FROM (now() - MIN(deleted_at) FILTER (
            WHERE deleted_at IS NOT NULL AND last_crawled_at IS NULL
        )))::DOUBLE PRECISION AS oldest_unreconciled_age_seconds,
        count(*) FILTER (WHERE deleted_at IS NOT NULL AND last_crawled_at IS NOT NULL)::BIGINT AS reconciled_unswept
    FROM ${t}
    WHERE identity_protected = FALSE;
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_get_shared_facts_stats()
RETURNS TABLE (
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        ${s}.facts_namespace_for_key(f.key)               AS namespace,
        COUNT(*)::BIGINT                                  AS fact_count,
        COALESCE(SUM(pg_column_size(f.value)), 0)::BIGINT AS total_value_bytes,
        MIN(f.created_at)                                 AS oldest_created_at,
        MAX(f.updated_at)                                 AS newest_updated_at
    FROM ${t} f
    WHERE f.shared = TRUE
      AND f.deleted_at IS NULL
      AND f.identity_protected = FALSE
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;

-- Delete: shared / all scopes (and exact shared deletes) skip identity facts.
DROP FUNCTION IF EXISTS ${s}.facts_delete_fact(TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN);
CREATE OR REPLACE FUNCTION ${s}.facts_delete_fact(
    p_key_or_pattern TEXT,
    p_pattern BOOLEAN DEFAULT FALSE,
    p_scope TEXT DEFAULT NULL,
    p_session_id TEXT DEFAULT NULL,
    p_unrestricted BOOLEAN DEFAULT FALSE,
    p_cms_schema TEXT DEFAULT NULL
) RETURNS BIGINT AS $$
DECLARE
    deleted_count BIGINT;
    v_scope TEXT;
BEGIN
    IF p_pattern THEN
        IF p_key_or_pattern IS NULL OR p_key_or_pattern = '' THEN
            RAISE EXCEPTION 'facts_delete_fact pattern mode requires key';
        END IF;
        v_scope := coalesce(p_scope, 'session');
        IF v_scope NOT IN ('session', 'shared', 'all') THEN
            RAISE EXCEPTION 'facts_delete_fact scope must be session, shared, or all';
        END IF;
        IF v_scope = 'all' AND p_unrestricted IS DISTINCT FROM TRUE THEN
            RAISE EXCEPTION 'facts_delete_fact scope=all requires unrestricted=true';
        END IF;
        IF v_scope = 'session' AND p_session_id IS NULL THEN
            RAISE EXCEPTION 'facts_delete_fact scope=session requires sessionId';
        END IF;

        UPDATE ${t} f
           SET deleted_at = now(), updated_at = now()
         WHERE f.deleted_at IS NULL
           AND f.key LIKE p_key_or_pattern
           AND (
            (v_scope = 'shared' AND f.shared = TRUE)
            OR (v_scope = 'session' AND f.shared = FALSE AND f.session_id = p_session_id)
            OR (v_scope = 'all' AND p_unrestricted = TRUE)
          )
           AND (
            v_scope = 'session'
            OR (f.identity_protected = FALSE
                AND NOT ${s}.facts_is_identity_session(f.session_id, p_cms_schema))
          );
    ELSE
        UPDATE ${t} f
           SET deleted_at = now(), updated_at = now()
         WHERE f.scope_key = p_key_or_pattern
           AND f.deleted_at IS NULL
           AND (
            f.shared = FALSE
            OR (f.identity_protected = FALSE
                AND NOT ${s}.facts_is_identity_session(f.session_id, p_cms_schema))
          );
    END IF;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0013: identity-session facts never leave their owner ──────────
//
// IDS-SEC-07. A fact whose session_id is an identity session (CMS
// sessions.identity_mode = 'user', soft-deleted rows included) is returned
// ONLY when (i) the caller principal {provider, subject} is the identity
// owner, or (ii) the trusted reader session is in the same identity tree
// (same root). This holds for unrestricted reads, granted ids, and shared
// rows carrying such a session_id. A reader that IS an identity session reads
// tree-only: non-shared facts of its own identity tree, nothing global.
//
// The CMS lives in the same database as the facts table by default (different
// schema). p_cms_schema names it (default copilot_sessions). When that schema
// has no sessions table, or the table predates identity sessions (CMS 0106),
// no identity row can exist there and the identity predicates are skipped.
// The previous 10-arg overload is dropped; a 10-arg call now resolves to this
// function with the default CMS schema and no principal (fail closed).
function migration_0013_identity_session_facts(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
DROP FUNCTION IF EXISTS ${s}.facts_read_facts(TEXT, TEXT, TEXT[], TEXT, TEXT[], TEXT, TEXT, INT, BOOLEAN, TEXT[]) CASCADE;
CREATE OR REPLACE FUNCTION ${s}.facts_read_facts(
    p_scope              TEXT,
    p_reader_session_id  TEXT,
    p_granted_ids        TEXT[],
    p_key_pattern        TEXT,
    p_tags               TEXT[],
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_limit              INT,
    p_unrestricted       BOOLEAN DEFAULT FALSE,
    p_scope_keys         TEXT[]  DEFAULT NULL,
    p_cms_schema         TEXT    DEFAULT NULL,
    p_principal_provider TEXT    DEFAULT NULL,
    p_principal_subject  TEXT    DEFAULT NULL
) RETURNS TABLE (
    scope_key  TEXT,
    key        TEXT,
    value      JSONB,
    agent_id   TEXT,
    session_id TEXT,
    shared     BOOLEAN,
    tags       TEXT[],
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    etag       BIGINT
) AS $$
DECLARE
    base_sql TEXT;
    where_clauses TEXT[] := ARRAY[]::TEXT[];
    final_sql TEXT;
    v_cms_schema TEXT := COALESCE(NULLIF(btrim(p_cms_schema), ''), 'copilot_sessions');
    v_sessions_rel REGCLASS;
    v_sessions TEXT;
    v_provider TEXT := NULLIF(btrim(p_principal_provider), '');
    v_subject TEXT := NULLIF(btrim(p_principal_subject), '');
    v_reader_root TEXT;
    v_owner_pred TEXT;
    v_tree_pred TEXT;
BEGIN
    base_sql := 'SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared, f.tags, f.created_at, f.updated_at, f.deleted_at, f.etag FROM ${t} f WHERE f.deleted_at IS NULL AND ';

    IF p_unrestricted THEN
        where_clauses := array_append(where_clauses, 'TRUE');
    ELSIF p_scope = 'shared' THEN
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    ELSIF p_scope = 'session' THEN
        IF p_reader_session_id IS NULL THEN
            RETURN;
        END IF;
        where_clauses := array_append(where_clauses,
            'f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id));
    ELSIF p_reader_session_id IS NOT NULL THEN
        DECLARE
            vis_parts TEXT[] := ARRAY[
                'f.shared = TRUE',
                '(f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id) || ')'
            ];
        BEGIN
            IF p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0 THEN
                vis_parts := array_append(vis_parts,
                    '(f.shared = FALSE AND f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[]))');
            END IF;
            where_clauses := array_append(where_clauses, '(' || array_to_string(vis_parts, ' OR ') || ')');
        END;
    ELSE
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    END IF;

    -- Identity sessions (IDS-SEC-07): applied after visibility, unrestricted included.
    v_sessions_rel := to_regclass(format('%I.sessions', v_cms_schema));
    IF v_sessions_rel IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_sessions_rel
           AND a.attname = 'identity_mode'
           AND NOT a.attisdropped
    ) THEN
        v_sessions := format('%I.sessions', v_cms_schema);

        -- R: the reader's identity tree root, when the reader is an identity session.
        IF p_reader_session_id IS NOT NULL THEN
            EXECUTE format(
                'SELECT COALESCE(r.root_session_id, r.session_id) FROM %s r WHERE r.session_id = $1 AND r.identity_mode = %L',
                v_sessions, 'user')
               INTO v_reader_root
              USING p_reader_session_id;
        END IF;

        IF v_provider IS NOT NULL AND v_subject IS NOT NULL THEN
            v_owner_pred := format('(s.identity_provider = %L AND s.identity_subject = %L)', v_provider, v_subject);
        ELSE
            v_owner_pred := 'FALSE';
        END IF;
        IF v_reader_root IS NOT NULL THEN
            v_tree_pred := format('COALESCE(s.root_session_id, s.session_id) = %L', v_reader_root);
        ELSE
            v_tree_pred := 'FALSE';
        END IF;

        -- Ownership: a fact of an identity session needs its owner or its own tree.
        where_clauses := array_append(where_clauses, format(
            'NOT EXISTS (SELECT 1 FROM %s s WHERE s.session_id = f.session_id AND s.identity_mode = %L AND NOT (%s OR %s))',
            v_sessions, 'user', v_owner_pred, v_tree_pred));

        -- Tree-only: an identity reader sees non-shared facts of its own tree, nothing else.
        IF v_reader_root IS NOT NULL THEN
            where_clauses := array_append(where_clauses, format(
                'f.shared = FALSE AND f.session_id IN (SELECT t.session_id FROM %s t WHERE COALESCE(t.root_session_id, t.session_id) = %L)',
                v_sessions, v_reader_root));
        END IF;
    END IF;

    IF p_scope_keys IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.scope_key = ANY(' || quote_literal(p_scope_keys)::TEXT || '::TEXT[])');
    END IF;
    IF p_key_pattern IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.key LIKE ' || quote_literal(p_key_pattern));
    END IF;
    IF p_tags IS NOT NULL AND array_length(p_tags, 1) > 0 THEN
        where_clauses := array_append(where_clauses,
            'f.tags @> ' || quote_literal(p_tags)::TEXT || '::TEXT[]');
    END IF;
    IF p_session_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.session_id = ' || quote_literal(p_session_id));
    END IF;
    IF p_agent_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.agent_id = ' || quote_literal(p_agent_id));
    END IF;

    final_sql := base_sql || array_to_string(where_clauses, ' AND ')
        || ' ORDER BY f.updated_at DESC LIMIT ' || p_limit;

    RETURN QUERY EXECUTE final_sql;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0012: the `apps` namespace in stats ───────────────
//
// The canvas app catalog (interactive-canvas-apps Part F) lives in the shared
// facts namespace `apps/<name>`. Search already works on any prefix; this
// only stops the stats views from bucketing catalog rows under "(other)".
function migration_0012_apps_namespace(schema: string): string {
    const s = `"${schema}"`;
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_namespace_for_key(p_key TEXT)
    RETURNS TEXT AS $$
DECLARE
    v_first TEXT;
BEGIN
    IF p_key IS NULL OR p_key = '' THEN
        RETURN '(other)';
    END IF;
    v_first := split_part(p_key, '/', 1);
    IF v_first IN ('skills', 'asks', 'intake', 'config', 'apps') THEN
        RETURN v_first;
    END IF;
    RETURN '(other)';
END;
$$ LANGUAGE plpgsql IMMUTABLE;
`;
}

// ─── Migration 0001: Baseline ────────────────────────────────────

function migration_0001_baseline(schema: string): string {
    const table = `${schema}.facts`;
    return `
-- 0001_baseline: captures the facts schema as of v0.
-- All statements are idempotent.

CREATE TABLE IF NOT EXISTS ${table} (
    id          BIGSERIAL PRIMARY KEY,
    scope_key   TEXT NOT NULL UNIQUE,
    key         TEXT NOT NULL,
    value       JSONB NOT NULL,
    agent_id    TEXT,
    session_id  TEXT,
    shared      BOOLEAN NOT NULL DEFAULT FALSE,
    transient   BOOLEAN NOT NULL DEFAULT FALSE,
    tags        TEXT[] NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (NOT (shared AND transient))
);

CREATE INDEX IF NOT EXISTS idx_${schema}_facts_key ON ${table}(key);
CREATE INDEX IF NOT EXISTS idx_${schema}_facts_tags ON ${table} USING GIN (tags);
CREATE INDEX IF NOT EXISTS idx_${schema}_facts_session ON ${table}(session_id);
CREATE INDEX IF NOT EXISTS idx_${schema}_facts_agent ON ${table}(agent_id);
CREATE INDEX IF NOT EXISTS idx_${schema}_facts_shared ON ${table}(shared);
CREATE INDEX IF NOT EXISTS idx_${schema}_facts_transient ON ${table}(transient);

-- Column migrations (idempotent for existing DBs that predate scope_key)
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS scope_key TEXT;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS shared BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS transient BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Backfill scope_key for rows that predate it
UPDATE ${table}
SET scope_key = CASE
    WHEN shared THEN 'shared:' || key
    ELSE 'session:' || COALESCE(session_id, '') || ':' || key
END
WHERE scope_key IS NULL;
`;
}

// ─── Migration 0002: Stored Procedures ───────────────────────────

function migration_0002_stored_procedures(schema: string): string {
    const table = `${schema}.facts`;
    return `
-- 0002_stored_procedures: all data-access for the facts store moves behind functions.

-- ── facts_store_fact ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ${schema}.facts_store_fact(
    p_scope_key  TEXT,
    p_key        TEXT,
    p_value      JSONB,
    p_agent_id   TEXT,
    p_session_id TEXT,
    p_shared     BOOLEAN,
    p_transient  BOOLEAN,
    p_tags       TEXT[]
) RETURNS VOID AS $$
BEGIN
    INSERT INTO ${table}
        (scope_key, key, value, agent_id, session_id, shared, transient, tags)
    VALUES
        (p_scope_key, p_key, p_value, p_agent_id, p_session_id, p_shared, p_transient, p_tags)
    ON CONFLICT (scope_key) DO UPDATE SET
        value      = EXCLUDED.value,
        agent_id   = EXCLUDED.agent_id,
        session_id = EXCLUDED.session_id,
        shared     = EXCLUDED.shared,
        transient  = EXCLUDED.transient,
        tags       = EXCLUDED.tags,
        updated_at = now();
END;
$$ LANGUAGE plpgsql;

-- ── facts_read_facts ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ${schema}.facts_read_facts(
    p_scope              TEXT,
    p_reader_session_id  TEXT,
    p_granted_ids        TEXT[],
    p_key_pattern        TEXT,
    p_tags               TEXT[],
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_limit              INT
) RETURNS TABLE (
    key        TEXT,
    value      JSONB,
    agent_id   TEXT,
    session_id TEXT,
    shared     BOOLEAN,
    tags       TEXT[],
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
) AS $$
DECLARE
    base_sql TEXT;
    where_clauses TEXT[] := ARRAY[]::TEXT[];
    final_sql TEXT;
BEGIN
    base_sql := 'SELECT f.key, f.value, f.agent_id, f.session_id, f.shared, f.tags, f.created_at, f.updated_at FROM ${table} f WHERE ';

    -- Scope filter
    IF p_scope = 'shared' THEN
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    ELSIF p_scope = 'session' THEN
        IF p_reader_session_id IS NULL THEN
            RETURN;
        END IF;
        where_clauses := array_append(where_clauses,
            'f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id));
    ELSIF p_reader_session_id IS NOT NULL THEN
        -- "accessible" or "descendants"
        DECLARE
            vis_parts TEXT[] := ARRAY[
                'f.shared = TRUE',
                '(f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id) || ')'
            ];
        BEGIN
            IF p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0 THEN
                vis_parts := array_append(vis_parts,
                    '(f.shared = FALSE AND f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[]))');
            END IF;
            where_clauses := array_append(where_clauses, '(' || array_to_string(vis_parts, ' OR ') || ')');
        END;
    ELSE
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    END IF;

    -- Optional filters
    IF p_key_pattern IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.key LIKE ' || quote_literal(p_key_pattern));
    END IF;
    IF p_tags IS NOT NULL AND array_length(p_tags, 1) > 0 THEN
        where_clauses := array_append(where_clauses,
            'f.tags @> ' || quote_literal(p_tags)::TEXT || '::TEXT[]');
    END IF;
    IF p_session_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.session_id = ' || quote_literal(p_session_id));
    END IF;
    IF p_agent_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.agent_id = ' || quote_literal(p_agent_id));
    END IF;

    final_sql := base_sql || array_to_string(where_clauses, ' AND ')
        || ' ORDER BY f.updated_at DESC LIMIT ' || p_limit;

    RETURN QUERY EXECUTE final_sql;
END;
$$ LANGUAGE plpgsql;

-- ── facts_delete_fact ────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ${schema}.facts_delete_fact(
    p_scope_key TEXT
) RETURNS BIGINT AS $$
DECLARE
    deleted_count BIGINT;
BEGIN
    DELETE FROM ${table} WHERE scope_key = p_scope_key;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

-- ── facts_delete_session_facts ───────────────────────────────────
CREATE OR REPLACE FUNCTION ${schema}.facts_delete_session_facts(
    p_session_id TEXT
) RETURNS BIGINT AS $$
DECLARE
    deleted_count BIGINT;
BEGIN
    DELETE FROM ${table}
    WHERE session_id = p_session_id
      AND shared = FALSE;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0003: Facts Stats Procs ───────────────────────────

function migration_0003_facts_stats_procs(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0003_facts_stats_procs: per-session, tree, and shared facts aggregates.
-- Bucketed by knowledge namespace (the first path segment of the key —
-- 'skills', 'asks', 'intake', 'config', or '(other)'), with row counts,
-- byte totals (pg_column_size of the JSONB value), and timestamps.
--
-- These power the agent-tuner's facts-observability tools and the
-- portal stats pane "Facts" cards. They never expose fact values.

-- Helper: classify a key into a namespace bucket.
-- Top-level segment for the curated/intake namespaces; '(other)' otherwise.
CREATE OR REPLACE FUNCTION ${s}.facts_namespace_for_key(p_key TEXT)
    RETURNS TEXT AS $$
DECLARE
    v_first TEXT;
BEGIN
    IF p_key IS NULL OR p_key = '' THEN
        RETURN '(other)';
    END IF;
    v_first := split_part(p_key, '/', 1);
    IF v_first IN ('skills', 'asks', 'intake', 'config') THEN
        RETURN v_first;
    END IF;
    RETURN '(other)';
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- ── facts_get_session_facts_stats ────────────────────────────────
-- Aggregates non-shared facts owned by a single session.
DROP FUNCTION IF EXISTS ${s}.facts_get_session_facts_stats(TEXT) CASCADE;
CREATE OR REPLACE FUNCTION ${s}.facts_get_session_facts_stats(
    p_session_id TEXT
) RETURNS TABLE (
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        ${s}.facts_namespace_for_key(f.key)             AS namespace,
        COUNT(*)::BIGINT                                AS fact_count,
        COALESCE(SUM(pg_column_size(f.value)), 0)::BIGINT AS total_value_bytes,
        MIN(f.created_at)                               AS oldest_created_at,
        MAX(f.updated_at)                               AS newest_updated_at
    FROM ${t} f
    WHERE f.session_id = p_session_id
      AND f.shared = FALSE
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;

-- ── facts_get_facts_stats_for_sessions ───────────────────────────
-- Same row shape as the per-session form, aggregated across an array of
-- session ids (used by the management API to roll up a spawn tree after
-- it has resolved the lineage from the CMS).
DROP FUNCTION IF EXISTS ${s}.facts_get_facts_stats_for_sessions(TEXT[]) CASCADE;
CREATE OR REPLACE FUNCTION ${s}.facts_get_facts_stats_for_sessions(
    p_session_ids TEXT[]
) RETURNS TABLE (
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        ${s}.facts_namespace_for_key(f.key)             AS namespace,
        COUNT(*)::BIGINT                                AS fact_count,
        COALESCE(SUM(pg_column_size(f.value)), 0)::BIGINT AS total_value_bytes,
        MIN(f.created_at)                               AS oldest_created_at,
        MAX(f.updated_at)                               AS newest_updated_at
    FROM ${t} f
    WHERE f.session_id = ANY(p_session_ids)
      AND f.shared = FALSE
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;

-- ── facts_get_shared_facts_stats ─────────────────────────────────
-- Shared facts (cross-session) bucketed by namespace.
DROP FUNCTION IF EXISTS ${s}.facts_get_shared_facts_stats() CASCADE;
CREATE OR REPLACE FUNCTION ${s}.facts_get_shared_facts_stats(
) RETURNS TABLE (
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        ${s}.facts_namespace_for_key(f.key)             AS namespace,
        COUNT(*)::BIGINT                                AS fact_count,
        COALESCE(SUM(pg_column_size(f.value)), 0)::BIGINT AS total_value_bytes,
        MIN(f.created_at)                               AS oldest_created_at,
        MAX(f.updated_at)                               AS newest_updated_at
    FROM ${t} f
    WHERE f.shared = TRUE
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0004: facts_read_facts unrestricted bypass ───────

function migration_0004_facts_read_unrestricted(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0004_facts_read_unrestricted: bumps facts_read_facts to support an
-- explicit "unrestricted" reader path used by the agent-tuner system
-- agent. Tuner is read-only by definition (no store_fact / delete_fact
-- access), but its job is to investigate ARBITRARY sessions, not just
-- those in its own spawn lineage. The previous proc enforced lineage
-- visibility for any reader_session_id, which silently returned 0 rows
-- for the tuner — the exact failure that prompted this migration.
--
-- When p_unrestricted = TRUE the visibility OR-group is replaced with
-- TRUE; optional filters (key_pattern, session_id, agent_id, tags)
-- still apply normally so tuner queries remain targeted.

DROP FUNCTION IF EXISTS ${s}.facts_read_facts(TEXT, TEXT, TEXT[], TEXT, TEXT[], TEXT, TEXT, INT) CASCADE;

CREATE OR REPLACE FUNCTION ${s}.facts_read_facts(
    p_scope              TEXT,
    p_reader_session_id  TEXT,
    p_granted_ids        TEXT[],
    p_key_pattern        TEXT,
    p_tags               TEXT[],
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_limit              INT,
    p_unrestricted       BOOLEAN DEFAULT FALSE
) RETURNS TABLE (
    key        TEXT,
    value      JSONB,
    agent_id   TEXT,
    session_id TEXT,
    shared     BOOLEAN,
    tags       TEXT[],
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
) AS $$
DECLARE
    base_sql TEXT;
    where_clauses TEXT[] := ARRAY[]::TEXT[];
    final_sql TEXT;
BEGIN
    base_sql := 'SELECT f.key, f.value, f.agent_id, f.session_id, f.shared, f.tags, f.created_at, f.updated_at FROM ${t} f WHERE ';

    IF p_unrestricted THEN
        -- Bypass visibility entirely; only optional filters apply.
        where_clauses := array_append(where_clauses, 'TRUE');
    ELSIF p_scope = 'shared' THEN
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    ELSIF p_scope = 'session' THEN
        IF p_reader_session_id IS NULL THEN
            RETURN;
        END IF;
        where_clauses := array_append(where_clauses,
            'f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id));
    ELSIF p_reader_session_id IS NOT NULL THEN
        -- "accessible" or "descendants"
        DECLARE
            vis_parts TEXT[] := ARRAY[
                'f.shared = TRUE',
                '(f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id) || ')'
            ];
        BEGIN
            IF p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0 THEN
                vis_parts := array_append(vis_parts,
                    '(f.shared = FALSE AND f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[]))');
            END IF;
            where_clauses := array_append(where_clauses, '(' || array_to_string(vis_parts, ' OR ') || ')');
        END;
    ELSE
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    END IF;

    -- Optional filters
    IF p_key_pattern IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.key LIKE ' || quote_literal(p_key_pattern));
    END IF;
    IF p_tags IS NOT NULL AND array_length(p_tags, 1) > 0 THEN
        where_clauses := array_append(where_clauses,
            'f.tags @> ' || quote_literal(p_tags)::TEXT || '::TEXT[]');
    END IF;
    IF p_session_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.session_id = ' || quote_literal(p_session_id));
    END IF;
    IF p_agent_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.agent_id = ' || quote_literal(p_agent_id));
    END IF;

    final_sql := base_sql || array_to_string(where_clauses, ' AND ')
        || ' ORDER BY f.updated_at DESC LIMIT ' || p_limit;

    RETURN QUERY EXECUTE final_sql;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0005: facts_read_facts exposes scope_key + accepts scopeKeys ──

function migration_0005_facts_read_scope_keys(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0005_facts_read_scope_keys (enhancedfactstore 02 §1c): the read proc now
-- (a) RETURNS the canonical scope_key (so graph 'evidence' arrays can reference
--     a real fact and resolve back), and
-- (b) accepts an optional p_scope_keys TEXT[] for bulk read-by-key — the way
--     graph evidence resolves into facts. ACL still applies; the scope_keys
--     filter only narrows. Additive + idempotent.
--
-- The return shape changes (adds scope_key), so the previous 9-arg proc must be
-- DROPped before recreating.

DROP FUNCTION IF EXISTS ${s}.facts_read_facts(TEXT, TEXT, TEXT[], TEXT, TEXT[], TEXT, TEXT, INT, BOOLEAN) CASCADE;

CREATE OR REPLACE FUNCTION ${s}.facts_read_facts(
    p_scope              TEXT,
    p_reader_session_id  TEXT,
    p_granted_ids        TEXT[],
    p_key_pattern        TEXT,
    p_tags               TEXT[],
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_limit              INT,
    p_unrestricted       BOOLEAN DEFAULT FALSE,
    p_scope_keys         TEXT[]  DEFAULT NULL
) RETURNS TABLE (
    scope_key  TEXT,
    key        TEXT,
    value      JSONB,
    agent_id   TEXT,
    session_id TEXT,
    shared     BOOLEAN,
    tags       TEXT[],
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
) AS $$
DECLARE
    base_sql TEXT;
    where_clauses TEXT[] := ARRAY[]::TEXT[];
    final_sql TEXT;
BEGIN
    base_sql := 'SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared, f.tags, f.created_at, f.updated_at FROM ${t} f WHERE ';

    IF p_unrestricted THEN
        -- Bypass visibility entirely; only optional filters apply.
        where_clauses := array_append(where_clauses, 'TRUE');
    ELSIF p_scope = 'shared' THEN
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    ELSIF p_scope = 'session' THEN
        IF p_reader_session_id IS NULL THEN
            RETURN;
        END IF;
        where_clauses := array_append(where_clauses,
            'f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id));
    ELSIF p_reader_session_id IS NOT NULL THEN
        -- "accessible" or "descendants"
        DECLARE
            vis_parts TEXT[] := ARRAY[
                'f.shared = TRUE',
                '(f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id) || ')'
            ];
        BEGIN
            IF p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0 THEN
                vis_parts := array_append(vis_parts,
                    '(f.shared = FALSE AND f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[]))');
            END IF;
            where_clauses := array_append(where_clauses, '(' || array_to_string(vis_parts, ' OR ') || ')');
        END;
    ELSE
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    END IF;

    -- Bulk read-by-key (narrows within the visibility filter above). A non-null
    -- but EMPTY array matches nothing (caller asked for zero facts), so it can
    -- only narrow — never widen — what the visibility clause already permits.
    IF p_scope_keys IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.scope_key = ANY(' || quote_literal(p_scope_keys)::TEXT || '::TEXT[])');
    END IF;

    -- Optional filters
    IF p_key_pattern IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.key LIKE ' || quote_literal(p_key_pattern));
    END IF;
    IF p_tags IS NOT NULL AND array_length(p_tags, 1) > 0 THEN
        where_clauses := array_append(where_clauses,
            'f.tags @> ' || quote_literal(p_tags)::TEXT || '::TEXT[]');
    END IF;
    IF p_session_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.session_id = ' || quote_literal(p_session_id));
    END IF;
    IF p_agent_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.agent_id = ' || quote_literal(p_agent_id));
    END IF;

    final_sql := base_sql || array_to_string(where_clauses, ' AND ')
        || ' ORDER BY f.updated_at DESC LIMIT ' || p_limit;

    RETURN QUERY EXECUTE final_sql;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0006: crawl queue (base-store, vanilla PG — no extension) ─────

function migration_0006_crawl_queue(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0006_crawl_queue (enhancedfactstore 07 D3): the facts↔graph crawl bridge lives
-- on the BASE facts store as plain facts-table bookkeeping — so a base-Postgres
-- deployment can feed a separate GraphStore harvester. Vanilla PG, no extension.
--
--   - content_hash     : trigger-maintained md5 of (key, value); the receipt
--                        key for the read→mark race guard.
--   - last_crawled_at  : NULL ⇒ pending crawl. Reset to NULL whenever content
--                        changes (the facts_touch trigger).
--   - facts_read_uncrawled / facts_mark_crawled : the harvester work queue.
--
-- Additive + idempotent. Inert unless a graph harvester runs.

ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS content_hash    TEXT;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS last_crawled_at TIMESTAMPTZ;

-- Backfill content_hash for rows that predate this migration. last_crawled_at
-- stays NULL (pending) — correct: nothing has crawled them yet.
UPDATE ${t}
SET content_hash = md5(coalesce(key, '') || E'\\x1f' || coalesce(value::text, ''))
WHERE content_hash IS NULL;

-- Work-queue index: only the pending rows.
CREATE INDEX IF NOT EXISTS idx_${schema}_facts_uncrawled
    ON ${t} (id) WHERE last_crawled_at IS NULL;

-- Write-resets-pending-state: recompute content_hash on every write; when it
-- CHANGES, reset last_crawled_at → NULL so a harvester re-crawls. Identical
-- content writes change nothing (so re-storing an unchanged fact is a no-op for
-- the queue).
CREATE OR REPLACE FUNCTION ${s}.facts_touch() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    new_hash TEXT;
BEGIN
    new_hash := md5(coalesce(NEW.key, '') || E'\\x1f' || coalesce(NEW.value::text, ''));
    -- Keep content_hash authoritative on every write (defends against any
    -- direct content_hash tampering by other code paths).
    NEW.content_hash := new_hash;
    -- Re-queue (reset crawl stamp) ONLY when the embeddable content changed.
    IF TG_OP = 'INSERT' OR new_hash IS DISTINCT FROM OLD.content_hash THEN
        NEW.last_crawled_at := NULL;
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS facts_touch ON ${t};
CREATE TRIGGER facts_touch
    BEFORE INSERT OR UPDATE ON ${t}
    FOR EACH ROW EXECUTE FUNCTION ${s}.facts_touch();

-- Harvester work queue: pending facts (last_crawled_at IS NULL), across ALL
-- scopes (privileged), optionally narrowed by a key prefix. Returns the
-- content_hash so the caller can produce a mark receipt.
CREATE OR REPLACE FUNCTION ${s}.facts_read_uncrawled(
    p_ns_prefix TEXT,
    p_limit     INT
) RETURNS TABLE (
    scope_key    TEXT,
    key          TEXT,
    value        JSONB,
    agent_id     TEXT,
    session_id   TEXT,
    shared       BOOLEAN,
    tags         TEXT[],
    created_at   TIMESTAMPTZ,
    updated_at   TIMESTAMPTZ,
    content_hash TEXT
) LANGUAGE sql STABLE AS $$
    SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared,
           f.tags, f.created_at, f.updated_at, f.content_hash
    FROM ${t} f
    WHERE f.last_crawled_at IS NULL
      AND (p_ns_prefix IS NULL OR starts_with(f.key, p_ns_prefix))
    ORDER BY f.id
    LIMIT p_limit;
$$;

-- Stamp last_crawled_at = now(), but ONLY where content_hash still matches the
-- supplied receipt (a fact edited mid-crawl keeps last_crawled_at = NULL and
-- re-enters the queue). Mismatches are skipped, not errors.
CREATE OR REPLACE FUNCTION ${s}.facts_mark_crawled(p_stamps JSONB)
RETURNS TABLE (marked INT, skipped INT)
LANGUAGE sql AS $$
    WITH stamps AS (
        SELECT e->>'scopeKey' AS scope_key, e->>'contentHash' AS content_hash
        FROM jsonb_array_elements(p_stamps) e
    ),
    upd AS (
        UPDATE ${t} f
           SET last_crawled_at = now()
          FROM stamps s
         WHERE f.scope_key = s.scope_key
                     AND f.content_hash = s.content_hash
        RETURNING f.scope_key
    )
    SELECT (SELECT count(*) FROM upd)::int AS marked,
           ((SELECT count(*) FROM stamps) - (SELECT count(*) FROM upd))::int AS skipped;
$$;
`;
}

function migration_0007_minimal_crawl_queue(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0007_minimal_crawl_queue: remove content_hash from the base facts final
-- schema. Crawl state is intentionally minimal: last_crawled_at NULL means
-- pending, and facts_mark_crawled accepts scopeKey-only receipts.

CREATE OR REPLACE FUNCTION ${s}.facts_touch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' OR NEW.key IS DISTINCT FROM OLD.key OR NEW.value IS DISTINCT FROM OLD.value THEN
        NEW.last_crawled_at := NULL;
    END IF;
    RETURN NEW;
END $$;

ALTER TABLE ${t} DROP COLUMN IF EXISTS content_hash;

DROP FUNCTION IF EXISTS ${s}.facts_read_uncrawled(TEXT, INT);

CREATE OR REPLACE FUNCTION ${s}.facts_read_uncrawled(
    p_ns_prefix TEXT,
    p_limit     INT
) RETURNS TABLE (
    scope_key    TEXT,
    key          TEXT,
    value        JSONB,
    agent_id     TEXT,
    session_id   TEXT,
    shared       BOOLEAN,
    tags         TEXT[],
    created_at   TIMESTAMPTZ,
    updated_at   TIMESTAMPTZ
) LANGUAGE sql STABLE AS $$
    SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared,
           f.tags, f.created_at, f.updated_at
    FROM ${t} f
    WHERE f.last_crawled_at IS NULL
      AND (p_ns_prefix IS NULL OR starts_with(f.key, p_ns_prefix))
    ORDER BY f.id
    LIMIT p_limit;
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_mark_crawled(p_stamps JSONB)
RETURNS TABLE (marked INT, skipped INT)
LANGUAGE sql AS $$
    WITH stamps AS (
        SELECT e->>'scopeKey' AS scope_key
        FROM jsonb_array_elements(p_stamps) e
    ),
    upd AS (
        UPDATE ${t} f
           SET last_crawled_at = now()
          FROM stamps s
         WHERE f.scope_key = s.scope_key
           AND f.last_crawled_at IS NULL
        RETURNING f.scope_key
    )
    SELECT (SELECT count(*) FROM upd)::int AS marked,
           ((SELECT count(*) FROM stamps) - (SELECT count(*) FROM upd))::int AS skipped;
$$;
`;
}

function migration_0008_batch_store_pattern_delete(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0008_batch_store_pattern_delete: batch fact ingestion and explicit pattern
-- deletes for the base FactStore. Stored procedures stay the only write/delete
-- data-access surface.

CREATE OR REPLACE FUNCTION ${s}.facts_store_facts(p_facts JSONB)
RETURNS INT
LANGUAGE sql AS $$
    WITH input AS (
        SELECT
            e->>'scopeKey' AS scope_key,
            e->>'key' AS key,
            e->'value' AS value,
            e->>'agentId' AS agent_id,
            e->>'sessionId' AS session_id,
            coalesce((e->>'shared')::boolean, false) AS shared,
            coalesce((e->>'transient')::boolean, true) AS transient,
            coalesce(ARRAY(SELECT jsonb_array_elements_text(e->'tags')), '{}'::text[]) AS tags
        FROM jsonb_array_elements(p_facts) e
    ), upserted AS (
        INSERT INTO ${t}
            (scope_key, key, value, agent_id, session_id, shared, transient, tags)
        SELECT scope_key, key, value, agent_id, session_id, shared, transient, tags
        FROM input
        ON CONFLICT (scope_key) DO UPDATE SET
            value      = EXCLUDED.value,
            agent_id   = EXCLUDED.agent_id,
            session_id = EXCLUDED.session_id,
            shared     = EXCLUDED.shared,
            transient  = EXCLUDED.transient,
            tags       = EXCLUDED.tags,
            updated_at = now()
        RETURNING 1
    )
    SELECT count(*)::int FROM upserted;
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_store_fact(
    p_scope_key  TEXT,
    p_key        TEXT,
    p_value      JSONB,
    p_agent_id   TEXT,
    p_session_id TEXT,
    p_shared     BOOLEAN,
    p_transient  BOOLEAN,
    p_tags       TEXT[]
) RETURNS VOID AS $$
BEGIN
    PERFORM ${s}.facts_store_facts(jsonb_build_array(jsonb_build_object(
        'scopeKey', p_scope_key,
        'key', p_key,
        'value', p_value,
        'agentId', p_agent_id,
        'sessionId', p_session_id,
        'shared', p_shared,
        'transient', p_transient,
        'tags', coalesce(p_tags, '{}'::text[])
    )));
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_delete_facts(
    p_key_pattern TEXT,
    p_scope       TEXT,
    p_session_id  TEXT,
    p_unrestricted BOOLEAN DEFAULT FALSE
) RETURNS BIGINT AS $$
DECLARE
    deleted_count BIGINT;
BEGIN
    IF p_key_pattern IS NULL OR p_key_pattern = '' THEN
        RAISE EXCEPTION 'facts_delete_facts requires a key pattern';
    END IF;
    IF p_scope NOT IN ('session', 'shared', 'all') THEN
        RAISE EXCEPTION 'facts_delete_facts scope must be session, shared, or all';
    END IF;
    IF p_scope = 'all' AND p_unrestricted IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'facts_delete_facts scope=all requires unrestricted=true';
    END IF;
    IF p_scope = 'session' AND p_session_id IS NULL THEN
        RAISE EXCEPTION 'facts_delete_facts scope=session requires sessionId';
    END IF;

    DELETE FROM ${t} f
    WHERE f.key LIKE p_key_pattern
      AND (
        (p_scope = 'shared' AND f.shared = TRUE)
        OR (p_scope = 'session' AND f.shared = FALSE AND f.session_id = p_session_id)
        OR (p_scope = 'all' AND p_unrestricted = TRUE)
      );
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;
`;
}

function migration_0009_unified_store_delete_api(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0009_unified_store_delete_api: collapse plural stored procedure names back
-- into the singular store/delete API. Batch store is facts_store_fact(jsonb);
-- pattern delete is facts_delete_fact(key, pattern, scope, sessionId, unrestricted).

DROP FUNCTION IF EXISTS ${s}.facts_store_fact(JSONB);
DROP FUNCTION IF EXISTS ${s}.facts_store_fact(TEXT, TEXT, JSONB, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT[]);
CREATE OR REPLACE FUNCTION ${s}.facts_store_fact(p_facts JSONB)
RETURNS INT
LANGUAGE sql AS $$
    WITH input AS (
        SELECT
            e->>'scopeKey' AS scope_key,
            e->>'key' AS key,
            e->'value' AS value,
            e->>'agentId' AS agent_id,
            e->>'sessionId' AS session_id,
            coalesce((e->>'shared')::boolean, false) AS shared,
            coalesce((e->>'transient')::boolean, true) AS transient,
            coalesce(ARRAY(SELECT jsonb_array_elements_text(e->'tags')), '{}'::text[]) AS tags
        FROM jsonb_array_elements(p_facts) e
    ), upserted AS (
        INSERT INTO ${t}
            (scope_key, key, value, agent_id, session_id, shared, transient, tags)
        SELECT scope_key, key, value, agent_id, session_id, shared, transient, tags
        FROM input
        ON CONFLICT (scope_key) DO UPDATE SET
            value      = EXCLUDED.value,
            agent_id   = EXCLUDED.agent_id,
            session_id = EXCLUDED.session_id,
            shared     = EXCLUDED.shared,
            transient  = EXCLUDED.transient,
            tags       = EXCLUDED.tags,
            updated_at = now()
        RETURNING 1
    )
    SELECT count(*)::int FROM upserted;
$$;

DROP FUNCTION IF EXISTS ${s}.facts_delete_fact(TEXT);
DROP FUNCTION IF EXISTS ${s}.facts_delete_fact(TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN);
CREATE OR REPLACE FUNCTION ${s}.facts_delete_fact(
    p_key_or_pattern TEXT,
    p_pattern BOOLEAN DEFAULT FALSE,
    p_scope TEXT DEFAULT NULL,
    p_session_id TEXT DEFAULT NULL,
    p_unrestricted BOOLEAN DEFAULT FALSE
) RETURNS BIGINT AS $$
DECLARE
    deleted_count BIGINT;
    v_scope TEXT;
BEGIN
    IF p_pattern THEN
        IF p_key_or_pattern IS NULL OR p_key_or_pattern = '' THEN
            RAISE EXCEPTION 'facts_delete_fact pattern mode requires key';
        END IF;
        v_scope := coalesce(p_scope, 'session');
        IF v_scope NOT IN ('session', 'shared', 'all') THEN
            RAISE EXCEPTION 'facts_delete_fact scope must be session, shared, or all';
        END IF;
        IF v_scope = 'all' AND p_unrestricted IS DISTINCT FROM TRUE THEN
            RAISE EXCEPTION 'facts_delete_fact scope=all requires unrestricted=true';
        END IF;
        IF v_scope = 'session' AND p_session_id IS NULL THEN
            RAISE EXCEPTION 'facts_delete_fact scope=session requires sessionId';
        END IF;

        DELETE FROM ${t} f
        WHERE f.key LIKE p_key_or_pattern
          AND (
            (v_scope = 'shared' AND f.shared = TRUE)
            OR (v_scope = 'session' AND f.shared = FALSE AND f.session_id = p_session_id)
            OR (v_scope = 'all' AND p_unrestricted = TRUE)
          );
    ELSE
        DELETE FROM ${t} WHERE scope_key = p_key_or_pattern;
    END IF;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

DROP FUNCTION IF EXISTS ${s}.facts_store_facts(JSONB);
DROP FUNCTION IF EXISTS ${s}.facts_delete_facts(TEXT, TEXT, TEXT, BOOLEAN);
`;
}

function migration_0010_soft_delete_etag(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0010_soft_delete_etag: soft-delete facts and protect crawl mark writes with
-- a per-row etag. The facts store stays graph-agnostic: deleted facts remain in
-- the crawl queue until a crawler marks them, or until the Facts Manager TTL
-- purge removes expired tombstones.

ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS etag BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_${schema}_facts_tombstones
    ON ${t} (deleted_at) WHERE deleted_at IS NOT NULL;

-- Crawl-relevant state changes bump the etag and re-enter the crawl queue.
-- Embedding state does not exist in the base store, so only crawl bookkeeping is
-- handled here. last_crawled_at-only writes (facts_mark_crawled) do not bump etag.
CREATE OR REPLACE FUNCTION ${s}.facts_touch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.etag := COALESCE(NEW.etag, 0) + 1;
        NEW.last_crawled_at := NULL;
    ELSIF NEW.key IS DISTINCT FROM OLD.key
       OR NEW.value IS DISTINCT FROM OLD.value
       OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
        NEW.etag := COALESCE(OLD.etag, 0) + 1;
        NEW.last_crawled_at := NULL;
    END IF;
    RETURN NEW;
END $$;

DROP FUNCTION IF EXISTS ${s}.facts_store_fact(JSONB);
CREATE OR REPLACE FUNCTION ${s}.facts_store_fact(p_facts JSONB)
RETURNS INT
LANGUAGE sql AS $$
    WITH input AS (
        SELECT
            e->>'scopeKey' AS scope_key,
            e->>'key' AS key,
            e->'value' AS value,
            e->>'agentId' AS agent_id,
            e->>'sessionId' AS session_id,
            coalesce((e->>'shared')::boolean, false) AS shared,
            coalesce((e->>'transient')::boolean, true) AS transient,
            coalesce(ARRAY(SELECT jsonb_array_elements_text(e->'tags')), '{}'::text[]) AS tags
        FROM jsonb_array_elements(p_facts) e
    ), upserted AS (
        INSERT INTO ${t}
            (scope_key, key, value, agent_id, session_id, shared, transient, tags)
        SELECT scope_key, key, value, agent_id, session_id, shared, transient, tags
        FROM input
        ON CONFLICT (scope_key) DO UPDATE SET
            key        = EXCLUDED.key,
            value      = EXCLUDED.value,
            agent_id   = EXCLUDED.agent_id,
            session_id = EXCLUDED.session_id,
            shared     = EXCLUDED.shared,
            transient  = EXCLUDED.transient,
            tags       = EXCLUDED.tags,
            deleted_at = NULL,
            updated_at = now()
        RETURNING 1
    )
    SELECT count(*)::int FROM upserted;
$$;

DROP FUNCTION IF EXISTS ${s}.facts_delete_fact(TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN);
CREATE OR REPLACE FUNCTION ${s}.facts_delete_fact(
    p_key_or_pattern TEXT,
    p_pattern BOOLEAN DEFAULT FALSE,
    p_scope TEXT DEFAULT NULL,
    p_session_id TEXT DEFAULT NULL,
    p_unrestricted BOOLEAN DEFAULT FALSE
) RETURNS BIGINT AS $$
DECLARE
    deleted_count BIGINT;
    v_scope TEXT;
BEGIN
    IF p_pattern THEN
        IF p_key_or_pattern IS NULL OR p_key_or_pattern = '' THEN
            RAISE EXCEPTION 'facts_delete_fact pattern mode requires key';
        END IF;
        v_scope := coalesce(p_scope, 'session');
        IF v_scope NOT IN ('session', 'shared', 'all') THEN
            RAISE EXCEPTION 'facts_delete_fact scope must be session, shared, or all';
        END IF;
        IF v_scope = 'all' AND p_unrestricted IS DISTINCT FROM TRUE THEN
            RAISE EXCEPTION 'facts_delete_fact scope=all requires unrestricted=true';
        END IF;
        IF v_scope = 'session' AND p_session_id IS NULL THEN
            RAISE EXCEPTION 'facts_delete_fact scope=session requires sessionId';
        END IF;

        UPDATE ${t} f
           SET deleted_at = now(), updated_at = now()
         WHERE f.deleted_at IS NULL
           AND f.key LIKE p_key_or_pattern
           AND (
            (v_scope = 'shared' AND f.shared = TRUE)
            OR (v_scope = 'session' AND f.shared = FALSE AND f.session_id = p_session_id)
            OR (v_scope = 'all' AND p_unrestricted = TRUE)
          );
    ELSE
        UPDATE ${t}
           SET deleted_at = now(), updated_at = now()
         WHERE scope_key = p_key_or_pattern
           AND deleted_at IS NULL;
    END IF;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_delete_session_facts(
    p_session_id TEXT
) RETURNS BIGINT AS $$
DECLARE
    deleted_count BIGINT;
BEGIN
    UPDATE ${t}
       SET deleted_at = now(), updated_at = now()
     WHERE session_id = p_session_id
       AND shared = FALSE
       AND deleted_at IS NULL;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

DROP FUNCTION IF EXISTS ${s}.facts_read_facts(TEXT, TEXT, TEXT[], TEXT, TEXT[], TEXT, TEXT, INT, BOOLEAN, TEXT[]) CASCADE;
CREATE OR REPLACE FUNCTION ${s}.facts_read_facts(
    p_scope              TEXT,
    p_reader_session_id  TEXT,
    p_granted_ids        TEXT[],
    p_key_pattern        TEXT,
    p_tags               TEXT[],
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_limit              INT,
    p_unrestricted       BOOLEAN DEFAULT FALSE,
    p_scope_keys         TEXT[]  DEFAULT NULL
) RETURNS TABLE (
    scope_key  TEXT,
    key        TEXT,
    value      JSONB,
    agent_id   TEXT,
    session_id TEXT,
    shared     BOOLEAN,
    tags       TEXT[],
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    etag       BIGINT
) AS $$
DECLARE
    base_sql TEXT;
    where_clauses TEXT[] := ARRAY[]::TEXT[];
    final_sql TEXT;
BEGIN
    base_sql := 'SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared, f.tags, f.created_at, f.updated_at, f.deleted_at, f.etag FROM ${t} f WHERE f.deleted_at IS NULL AND ';

    IF p_unrestricted THEN
        where_clauses := array_append(where_clauses, 'TRUE');
    ELSIF p_scope = 'shared' THEN
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    ELSIF p_scope = 'session' THEN
        IF p_reader_session_id IS NULL THEN
            RETURN;
        END IF;
        where_clauses := array_append(where_clauses,
            'f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id));
    ELSIF p_reader_session_id IS NOT NULL THEN
        DECLARE
            vis_parts TEXT[] := ARRAY[
                'f.shared = TRUE',
                '(f.shared = FALSE AND f.session_id = ' || quote_literal(p_reader_session_id) || ')'
            ];
        BEGIN
            IF p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0 THEN
                vis_parts := array_append(vis_parts,
                    '(f.shared = FALSE AND f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[]))');
            END IF;
            where_clauses := array_append(where_clauses, '(' || array_to_string(vis_parts, ' OR ') || ')');
        END;
    ELSE
        where_clauses := array_append(where_clauses, 'f.shared = TRUE');
    END IF;

    IF p_scope_keys IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.scope_key = ANY(' || quote_literal(p_scope_keys)::TEXT || '::TEXT[])');
    END IF;
    IF p_key_pattern IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.key LIKE ' || quote_literal(p_key_pattern));
    END IF;
    IF p_tags IS NOT NULL AND array_length(p_tags, 1) > 0 THEN
        where_clauses := array_append(where_clauses,
            'f.tags @> ' || quote_literal(p_tags)::TEXT || '::TEXT[]');
    END IF;
    IF p_session_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.session_id = ' || quote_literal(p_session_id));
    END IF;
    IF p_agent_id IS NOT NULL THEN
        where_clauses := array_append(where_clauses,
            'f.agent_id = ' || quote_literal(p_agent_id));
    END IF;

    final_sql := base_sql || array_to_string(where_clauses, ' AND ')
        || ' ORDER BY f.updated_at DESC LIMIT ' || p_limit;

    RETURN QUERY EXECUTE final_sql;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_get_session_facts_stats(
    p_session_id TEXT
) RETURNS TABLE (
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        ${s}.facts_namespace_for_key(f.key)               AS namespace,
        COUNT(*)::BIGINT                                  AS fact_count,
        COALESCE(SUM(pg_column_size(f.value)), 0)::BIGINT AS total_value_bytes,
        MIN(f.created_at)                                 AS oldest_created_at,
        MAX(f.updated_at)                                 AS newest_updated_at
    FROM ${t} f
    WHERE f.session_id = p_session_id
      AND f.shared = FALSE
      AND f.deleted_at IS NULL
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_get_facts_stats_for_sessions(
    p_session_ids TEXT[]
) RETURNS TABLE (
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        ${s}.facts_namespace_for_key(f.key)               AS namespace,
        COUNT(*)::BIGINT                                  AS fact_count,
        COALESCE(SUM(pg_column_size(f.value)), 0)::BIGINT AS total_value_bytes,
        MIN(f.created_at)                                 AS oldest_created_at,
        MAX(f.updated_at)                                 AS newest_updated_at
    FROM ${t} f
    WHERE f.session_id = ANY(p_session_ids)
      AND f.shared = FALSE
      AND f.deleted_at IS NULL
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_get_shared_facts_stats()
RETURNS TABLE (
    namespace          TEXT,
    fact_count         BIGINT,
    total_value_bytes  BIGINT,
    oldest_created_at  TIMESTAMPTZ,
    newest_updated_at  TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        ${s}.facts_namespace_for_key(f.key)               AS namespace,
        COUNT(*)::BIGINT                                  AS fact_count,
        COALESCE(SUM(pg_column_size(f.value)), 0)::BIGINT AS total_value_bytes,
        MIN(f.created_at)                                 AS oldest_created_at,
        MAX(f.updated_at)                                 AS newest_updated_at
    FROM ${t} f
    WHERE f.shared = TRUE
      AND f.deleted_at IS NULL
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;

DROP FUNCTION IF EXISTS ${s}.facts_read_uncrawled(TEXT, INT);
CREATE OR REPLACE FUNCTION ${s}.facts_read_uncrawled(
    p_ns_prefix TEXT,
    p_limit     INT
) RETURNS TABLE (
    scope_key    TEXT,
    key          TEXT,
    value        JSONB,
    agent_id     TEXT,
    session_id   TEXT,
    shared       BOOLEAN,
    tags         TEXT[],
    created_at   TIMESTAMPTZ,
    updated_at   TIMESTAMPTZ,
    deleted_at   TIMESTAMPTZ,
    etag         BIGINT
) LANGUAGE sql STABLE AS $$
    SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared,
           f.tags, f.created_at, f.updated_at, f.deleted_at, f.etag
    FROM ${t} f
    WHERE f.last_crawled_at IS NULL
      AND (p_ns_prefix IS NULL OR starts_with(f.key, p_ns_prefix))
    ORDER BY f.id
    LIMIT p_limit;
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_mark_crawled(p_stamps JSONB)
RETURNS TABLE (marked INT, skipped INT)
LANGUAGE sql AS $$
    WITH stamps AS (
         SELECT e->>'scopeKey' AS scope_key,
             CASE WHEN (e->>'etag') ~ '^[0-9]+$' THEN (e->>'etag')::BIGINT ELSE NULL END AS etag
        FROM jsonb_array_elements(p_stamps) e
    ), upd AS (
        UPDATE ${t} f
           SET last_crawled_at = now()
          FROM stamps s
         WHERE f.scope_key = s.scope_key
           AND f.last_crawled_at IS NULL
           AND f.etag = s.etag
        RETURNING f.scope_key
    )
    SELECT (SELECT count(*) FROM upd)::int AS marked,
           ((SELECT count(*) FROM stamps) - (SELECT count(*) FROM upd))::int AS skipped;
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_purge_expired(
    p_ttl_seconds INT DEFAULT 21600,
    p_limit       INT DEFAULT 1000
) RETURNS BIGINT AS $$
DECLARE
    purged BIGINT;
BEGIN
    WITH candidates AS (
        SELECT id
        FROM ${t}
        WHERE deleted_at IS NOT NULL
          AND (
            last_crawled_at IS NOT NULL
            OR deleted_at < now() - make_interval(secs => GREATEST(p_ttl_seconds, 0))
          )
        -- Prefer already-reconciled tombstones within a batch so a lagging (not
        -- dead) crawler's unreconciled tombstones get maximum time before the TTL
        -- backstop reclaims them and strands their graph evidence.
        ORDER BY (last_crawled_at IS NULL), deleted_at, id
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE SKIP LOCKED
    ), del AS (
        DELETE FROM ${t} f
        USING candidates c
        WHERE f.id = c.id
        RETURNING 1
    )
    SELECT count(*) INTO purged FROM del;
    RETURN COALESCE(purged, 0);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_tombstone_stats(
    p_ttl_seconds INT DEFAULT 21600
) RETURNS TABLE (
    pending_total BIGINT,
    unreconciled BIGINT,
    ttl_blocked BIGINT,
    oldest_unreconciled_age_seconds DOUBLE PRECISION,
    reconciled_unswept BIGINT
) LANGUAGE sql STABLE AS $$
    SELECT
        count(*) FILTER (WHERE deleted_at IS NOT NULL)::BIGINT AS pending_total,
        count(*) FILTER (WHERE deleted_at IS NOT NULL AND last_crawled_at IS NULL)::BIGINT AS unreconciled,
        count(*) FILTER (
            WHERE deleted_at IS NOT NULL
              AND last_crawled_at IS NULL
              AND deleted_at >= now() - make_interval(secs => GREATEST(p_ttl_seconds, 0))
        )::BIGINT AS ttl_blocked,
        EXTRACT(EPOCH FROM (now() - MIN(deleted_at) FILTER (
            WHERE deleted_at IS NOT NULL AND last_crawled_at IS NULL
        )))::DOUBLE PRECISION AS oldest_unreconciled_age_seconds,
        count(*) FILTER (WHERE deleted_at IS NOT NULL AND last_crawled_at IS NOT NULL)::BIGINT AS reconciled_unswept
    FROM ${t};
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_force_purge(
    p_cutoff TIMESTAMPTZ,
    p_only_unreconciled BOOLEAN DEFAULT FALSE,
    p_key_prefix TEXT DEFAULT NULL,
    p_limit INT DEFAULT 1000
) RETURNS BIGINT AS $$
DECLARE
    purged BIGINT;
BEGIN
    WITH candidates AS (
        SELECT id
        FROM ${t}
        WHERE deleted_at IS NOT NULL
          AND deleted_at < p_cutoff
          AND (p_only_unreconciled IS DISTINCT FROM TRUE OR last_crawled_at IS NULL)
          AND (p_key_prefix IS NULL OR starts_with(key, p_key_prefix))
        ORDER BY deleted_at, id
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE SKIP LOCKED
    ), del AS (
        DELETE FROM ${t} f
        USING candidates c
        WHERE f.id = c.id
        RETURNING 1
    )
    SELECT count(*) INTO purged FROM del;
    RETURN COALESCE(purged, 0);
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0011: Prefix-scoped crawl flag (multi-crawler Phase 1) ─────────

function migration_0011_prefix_crawl_flag(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
-- 0011_prefix_crawl_flag: generalize the single-crawler queue into N crawlers
-- over DISJOINT key prefixes. No registry / lock / per-crawler state (Phase 2).
-- Because each fact lives under exactly one crawler's prefix, no two crawlers
-- touch the same row, so the single last_crawled_at column never contends.
--
--   - facts_like_prefix(text)     : escape % _ \\ in a literal prefix so LIKE
--                                   matches it literally while still letting the
--                                   planner use a text_pattern_ops index range.
--   - facts_read_uncrawled        : param p_ns_prefix -> p_key_prefix, escaped
--                                   literal-prefix LIKE, ORDER BY key,id.
--   - facts_set_crawled_by_prefix : flip last_crawled_at for a whole literal prefix.
--   - facts_set_crawled_by_keys   : flip last_crawled_at for an explicit batch of
--                                   {scopeKey, etag?} receipts (1..500).
--   - facts_mark_crawled          : DROPPED — replaced by facts_set_crawled_by_keys.
--   - idx_${schema}_facts_uncrawled_key : (key text_pattern_ops, id) WHERE last_crawled_at IS NULL.
--                                   Supersedes the id-only idx_${schema}_facts_uncrawled.
--
-- Crawl writes only touch last_crawled_at; facts_touch never bumps etag for a
-- last_crawled_at-only write, so a {scopeKey, etag} receipt survives a recrawl.

-- Escape a literal key prefix into a LIKE pattern (escape \\ % _, append %).
-- Pair with \`ESCAPE chr(92)\` at the call site. chr(92) is a literal backslash;
-- using it avoids backslash-quoting ambiguity across SQL string forms.
CREATE OR REPLACE FUNCTION ${s}.facts_like_prefix(p_prefix TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT replace(replace(replace(p_prefix, chr(92), chr(92) || chr(92)),
                           '%', chr(92) || '%'), '_', chr(92) || '_') || '%';
$$;

-- Queue-prefix index: pending rows keyed by key for prefix range scans. The
-- text_pattern_ops opclass is required because the database collation is not C.
-- This supersedes the id-only uncrawled index (ORDER BY key,id uses this one).
DROP INDEX IF EXISTS ${s}.idx_${schema}_facts_uncrawled;
CREATE INDEX IF NOT EXISTS idx_${schema}_facts_uncrawled_key
    ON ${t} (key text_pattern_ops, id) WHERE last_crawled_at IS NULL;

-- Read: pending facts (last_crawled_at IS NULL) across ALL scopes, narrowed by a
-- literal key prefix, oldest-first within the prefix. The param is renamed
-- (p_ns_prefix -> p_key_prefix), which requires DROP before re-create.
DROP FUNCTION IF EXISTS ${s}.facts_read_uncrawled(TEXT, INT);
CREATE OR REPLACE FUNCTION ${s}.facts_read_uncrawled(
    p_key_prefix TEXT,
    p_limit      INT
) RETURNS TABLE (
    scope_key    TEXT,
    key          TEXT,
    value        JSONB,
    agent_id     TEXT,
    session_id   TEXT,
    shared       BOOLEAN,
    tags         TEXT[],
    created_at   TIMESTAMPTZ,
    updated_at   TIMESTAMPTZ,
    deleted_at   TIMESTAMPTZ,
    etag         BIGINT
) LANGUAGE sql STABLE AS $$
    SELECT f.scope_key, f.key, f.value, f.agent_id, f.session_id, f.shared,
           f.tags, f.created_at, f.updated_at, f.deleted_at, f.etag
    FROM ${t} f
    WHERE f.last_crawled_at IS NULL
      AND (p_key_prefix IS NULL
           OR f.key LIKE ${s}.facts_like_prefix(p_key_prefix) ESCAPE chr(92))
    ORDER BY f.key, f.id
    LIMIT p_limit;
$$;

-- Prefix writer: flip last_crawled_at for a whole literal prefix.
--   crawled=true  : queued (NULL) -> now(); NEVER a tombstone (a blind flush
--                   must not turn unreconciled deletes into purgeable rows).
--   crawled=false : crawled -> NULL (recrawl); tombstones included.
-- affected = rows that changed state. skipped = rows that matched the prefix
-- selector but were already in the requested state. An empty prefix is a no-op.
CREATE OR REPLACE FUNCTION ${s}.facts_set_crawled_by_prefix(
    p_key_prefix TEXT,
    p_crawled    BOOLEAN
) RETURNS TABLE (affected INT, skipped INT)
LANGUAGE sql AS $$
    WITH matched AS (
        SELECT f.id
        FROM ${t} f
        WHERE p_key_prefix IS NOT NULL
          AND p_key_prefix <> ''
          AND f.key LIKE ${s}.facts_like_prefix(p_key_prefix) ESCAPE chr(92)
          AND (NOT p_crawled OR f.deleted_at IS NULL)
    ), upd AS (
        UPDATE ${t} f
           SET last_crawled_at = CASE WHEN p_crawled THEN now() ELSE NULL END
          FROM matched m
         WHERE f.id = m.id
           AND ( (p_crawled     AND f.last_crawled_at IS NULL)
              OR (NOT p_crawled AND f.last_crawled_at IS NOT NULL) )
        RETURNING f.id
    )
    SELECT (SELECT count(*) FROM upd)::int AS affected,
           ((SELECT count(*) FROM matched) - (SELECT count(*) FROM upd))::int AS skipped;
$$;

-- Explicit-batch writer: 1..500 {scopeKey, etag?} receipts.
--   with etag    : conditional — facts.etag must match, else skipped.
--   without etag : unconditional stomp of that key's crawl flag.
-- affected = rows that changed state. skipped = an existing fact matched the
-- scopeKey but did not change (etag mismatch, or already in the requested
-- state). A non-existent scopeKey is neither affected nor skipped.
CREATE OR REPLACE FUNCTION ${s}.facts_set_crawled_by_keys(
    p_keys    JSONB,
    p_crawled BOOLEAN
) RETURNS TABLE (affected INT, skipped INT)
LANGUAGE plpgsql AS $$
DECLARE
    v_count INT;
    v_bad   BOOLEAN;
    v_dup   BOOLEAN;
BEGIN
    IF jsonb_typeof(p_keys) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'facts_set_crawled_by_keys requires a JSON array';
    END IF;
    v_count := jsonb_array_length(p_keys);
    IF v_count = 0 OR v_count > 500 THEN
        RAISE EXCEPTION 'facts_set_crawled_by_keys requires 1..500 entries';
    END IF;

    SELECT
        bool_or(scope_key IS NULL OR scope_key = '' OR (has_etag AND (etag IS NULL OR etag <= 0))),
        count(*) <> count(DISTINCT scope_key)
      INTO v_bad, v_dup
    FROM (
        SELECT e->>'scopeKey' AS scope_key,
               (e ? 'etag') AS has_etag,
               CASE WHEN (e ? 'etag') AND (e->>'etag') ~ '^[0-9]+$'
                    THEN (e->>'etag')::BIGINT ELSE NULL END AS etag
        FROM jsonb_array_elements(p_keys) e
    ) q;
    IF v_bad OR v_dup THEN
        RAISE EXCEPTION 'facts_set_crawled_by_keys entries require unique scopeKey values and optional numeric etags';
    END IF;

    RETURN QUERY
    WITH input AS (
        SELECT e->>'scopeKey' AS scope_key,
               (e ? 'etag') AS has_etag,
               CASE WHEN (e ? 'etag') AND (e->>'etag') ~ '^[0-9]+$'
                    THEN (e->>'etag')::BIGINT ELSE NULL END AS etag
        FROM jsonb_array_elements(p_keys) e
    ), matched AS (
        SELECT f.id, i.has_etag, i.etag AS input_etag
        FROM ${t} f
        JOIN input i ON i.scope_key = f.scope_key
    ), upd AS (
        UPDATE ${t} f
           SET last_crawled_at = CASE WHEN p_crawled THEN now() ELSE NULL END
          FROM matched m
         WHERE f.id = m.id
           AND (NOT m.has_etag OR f.etag = m.input_etag)
           AND ( (p_crawled     AND f.last_crawled_at IS NULL)
              OR (NOT p_crawled AND f.last_crawled_at IS NOT NULL) )
        RETURNING f.id
    )
    SELECT (SELECT count(*) FROM upd)::int AS affected,
           ((SELECT count(*) FROM matched) - (SELECT count(*) FROM upd))::int AS skipped;
END;
$$;

-- The legacy single-shape receipt mark is replaced by facts_set_crawled_by_keys.
DROP FUNCTION IF EXISTS ${s}.facts_mark_crawled(JSONB);
`;
}

// ─── Migration 0023: the database is the identity boundary (WO-SEC-17) ───────
// The runtime role keeps no rights on the facts and tombstone tables and no legacy entry point.
// It calls only the gated routines (facts_gated_<op>), SECURITY DEFINER wrappers that take the
// deployment pin and flag from the trusted stored deployment binding (facts_identity_deployment,
// written only by the maintenance role); the caller's values must agree with it. Reconciliation
// (facts_identity_reconcile_and_mark()) is maintenance-only and takes the catalog, pin and flag
// from the binding; the caller-argument 3-arg version changes nothing.
function gatedFactsOps(): Array<{ op: string; fn: string; args: string[]; returns: string; read: boolean }> {
    const factsRow = "TABLE(scope_key TEXT, key TEXT, value JSONB, agent_id TEXT, session_id TEXT, shared BOOLEAN, tags TEXT[], "
        + "created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, deleted_at TIMESTAMPTZ, etag BIGINT)";
    const statsRow = "TABLE(namespace TEXT, fact_count BIGINT, total_value_bytes BIGINT, oldest_created_at TIMESTAMPTZ, newest_updated_at TIMESTAMPTZ)";
    const crawlRow = "TABLE(affected INT, skipped INT)";
    return [
        { op: "store_fact", fn: "facts_store_fact", args: ["JSONB"], returns: "INT", read: false },
        { op: "read_facts", fn: "facts_read_facts",
            args: ["TEXT", "TEXT", "TEXT[]", "TEXT", "TEXT[]", "TEXT", "TEXT", "INT", "BOOLEAN", "TEXT[]", "TEXT", "TEXT", "TEXT"],
            returns: factsRow, read: true },
        { op: "delete_fact", fn: "facts_delete_fact", args: ["TEXT", "BOOLEAN", "TEXT", "TEXT", "BOOLEAN", "TEXT"], returns: "BIGINT", read: false },
        { op: "delete_session_facts", fn: "facts_delete_session_facts", args: ["TEXT"], returns: "BIGINT", read: false },
        { op: "get_session_facts_stats", fn: "facts_get_session_facts_stats", args: ["TEXT"], returns: statsRow, read: true },
        { op: "get_facts_stats_for_sessions", fn: "facts_get_facts_stats_for_sessions", args: ["TEXT[]"], returns: statsRow, read: true },
        { op: "get_shared_facts_stats", fn: "facts_get_shared_facts_stats", args: [], returns: statsRow, read: true },
        { op: "read_uncrawled", fn: "facts_read_uncrawled", args: ["TEXT", "INT"], returns: factsRow, read: true },
        { op: "set_crawled_by_keys", fn: "facts_set_crawled_by_keys", args: ["JSONB", "BOOLEAN"], returns: crawlRow, read: false },
        { op: "set_crawled_by_prefix", fn: "facts_set_crawled_by_prefix", args: ["TEXT", "BOOLEAN"], returns: crawlRow, read: false },
        { op: "purge_expired", fn: "facts_purge_expired", args: ["INT", "INT"], returns: "BIGINT", read: false },
        { op: "tombstone_stats", fn: "facts_tombstone_stats", args: ["INT"], returns: "TABLE(pending_total BIGINT, unreconciled BIGINT, "
            + "ttl_blocked BIGINT, oldest_unreconciled_age_seconds DOUBLE PRECISION, reconciled_unswept BIGINT)", read: true },
        { op: "force_purge", fn: "facts_force_purge", args: ["TIMESTAMPTZ", "BOOLEAN", "TEXT", "INT"], returns: "BIGINT", read: false },
    ];
}

function migration_0023_identity_facts_deployment_boundary(schema: string): string {
    const s = `"${schema}"`;
    const lit = schema.replace(/'/g, "''");
    const dep = `${s}.facts_identity_deployment`;
    const mk = `${s}.facts_identity_marker`;
    const rd = `${s}.facts_identity_readiness`;
    const st = `${s}.facts_identity_store`;
    const cms = `${s}.facts_identity_cms`;
    const admin = IDENTITY_ADMIN_ROLE;
    const runtime = IDENTITY_RUNTIME_ROLE;
    const definer = `SECURITY DEFINER SET search_path = pg_catalog, pg_temp`;
    const ops = gatedFactsOps();
    const wrappers = ops.map((g) => {
        const params = g.args.map((t, i) => `p${i + 1} ${t}`);
        const callArgs = g.args.map((_, i) => `p${i + 1}`).join(", ");
        const sig = [...params, "p_gate_pin JSONB", "p_gate_flag BOOLEAN"].join(", ");
        const set = g.returns.startsWith("TABLE");
        const body = set
            ? `RETURN QUERY SELECT * FROM ${s}.${g.fn}(${callArgs});`
            : `RETURN ${s}.${g.fn}(${callArgs});`;
        return `
CREATE OR REPLACE FUNCTION ${s}.facts_gated_${g.op}(${sig}) RETURNS ${g.returns}
LANGUAGE plpgsql VOLATILE ${definer} AS $$
#variable_conflict use_column
BEGIN
    PERFORM ${s}.facts_identity_gate_stored(p_gate_pin, p_gate_flag, ${g.read ? "TRUE" : "FALSE"});
    ${body}
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_gated_${g.op}(${[...g.args, "JSONB", "BOOLEAN"].join(", ")}) FROM PUBLIC;`;
    }).join("\n");
    const gatedSigs = ops.map((g) => `${s}.facts_gated_${g.op}(${[...g.args, "JSONB", "BOOLEAN"].join(", ")})`);
    return `
-- The trusted deployment binding: one row, written only by the maintenance role.
CREATE TABLE IF NOT EXISTS ${dep} (
    singleton   BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    pin         JSONB,
    flag        BOOLEAN NOT NULL,
    cms_schema  TEXT NOT NULL,
    set_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    set_by      TEXT NOT NULL DEFAULT current_user
);
REVOKE ALL ON ${dep} FROM PUBLIC;

-- Why a store counts as held (NULL: it never held identity data).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_held_reason() RETURNS TEXT
LANGUAGE sql STABLE ${definer} AS $$
    SELECT CASE WHEN EXISTS (SELECT 1 FROM ${mk}) THEN 'IDENTITY_FACTS_STORE_HELD' END;
$$;

-- Record the deployment binding: the pin (NULL or '[]' for none), the identity flag and the one
-- approved session catalog. A pin must match the live store.
CREATE OR REPLACE FUNCTION ${s}.facts_identity_set_deployment(p_pin JSONB, p_flag BOOLEAN, p_cms_schema TEXT) RETURNS TEXT
LANGUAGE plpgsql VOLATILE ${definer} AS $$
DECLARE
    v_pin JSONB := p_pin;
    v_cms TEXT := NULLIF(btrim(p_cms_schema), '');
BEGIN
    IF p_flag IS NULL THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_DEPLOYMENT_UNSET: the deployment flag is required' USING ERRCODE = '22023';
    END IF;
    IF v_cms IS NULL OR v_cms !~ '^[A-Za-z_][A-Za-z0-9_]*$' THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_DEPLOYMENT_UNSET: the deployment session catalog must be a plain schema name' USING ERRCODE = '22023';
    END IF;
    IF v_pin IS NOT NULL AND jsonb_typeof(v_pin) = 'array' AND jsonb_array_length(v_pin) = 0 THEN
        v_pin := NULL;
    END IF;
    IF v_pin IS NOT NULL AND ${s}.facts_identity_pin_state(v_pin) <> 'ok' THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_PIN_MISMATCH: the deployment pin does not match the live facts store ${lit}'
            USING ERRCODE = '42501';
    END IF;
    INSERT INTO ${dep} AS d (singleton, pin, flag, cms_schema, set_at, set_by)
    VALUES (TRUE, v_pin, p_flag, v_cms, now(), session_user)
    ON CONFLICT (singleton) DO UPDATE
        SET pin = EXCLUDED.pin, flag = EXCLUDED.flag, cms_schema = EXCLUDED.cms_schema,
            set_at = EXCLUDED.set_at, set_by = EXCLUDED.set_by;
    RETURN 'set';
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_set_deployment(JSONB, BOOLEAN, TEXT) FROM PUBLIC;

-- The gate every gated routine runs first. The stored binding decides; the caller's pin and flag
-- must agree with it. TRUE or an exception (the routine then does nothing).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_gate_stored(p_env_pin JSONB, p_env_flag BOOLEAN, p_read BOOLEAN) RETURNS BOOLEAN
LANGUAGE plpgsql VOLATILE ${definer} AS $$
DECLARE
    d RECORD;
    v_reason TEXT;
    v_pin TEXT;
BEGIN
    SELECT x.pin, x.flag INTO d FROM ${dep} x WHERE x.singleton IS TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_DEPLOYMENT_UNSET: facts schema ${lit} has no deployment binding; run pilotswarm identity set-deployment'
            USING ERRCODE = '42501';
    END IF;
    IF COALESCE(p_env_flag, FALSE) IS DISTINCT FROM d.flag THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_DEPLOYMENT_MISMATCH: this worker''s identity flag does not match the deployment binding of facts schema ${lit}'
            USING ERRCODE = '42501';
    END IF;
    IF d.flag IS FALSE THEN
        v_reason := ${s}.facts_identity_held_reason();
        IF v_reason IS NULL THEN
            RETURN TRUE;   -- classified as never held: managed use without a pin
        END IF;
        IF p_read IS NOT FALSE THEN
            RAISE EXCEPTION '%: facts schema ${lit} is not open for managed reads with the identity flag off', v_reason
                USING ERRCODE = '42501';
        END IF;
    END IF;
    IF d.pin IS NULL THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_PIN_MISSING: the deployment binding of facts schema ${lit} has no pin'
            USING ERRCODE = '42501';
    END IF;
    IF ${s}.facts_identity_pin_state(d.pin) <> 'ok' THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_PIN_MISMATCH: the live facts store is not the one in the deployment binding'
            USING ERRCODE = '42501';
    END IF;
    v_pin := ${s}.facts_identity_pin_state(p_env_pin);
    IF v_pin = 'missing' THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_PIN_MISSING: PILOTSWARM_IDENTITY_FACTS_STORE_PIN has no entry for facts schema ${lit}'
            USING ERRCODE = '42501';
    END IF;
    IF v_pin <> 'ok' THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_PIN_MISMATCH: the live facts store (store id, server identity or address) is not the pinned one'
            USING ERRCODE = '42501';
    END IF;
    -- TODO(restore-generation): when the owner chooses an external restore-generation counter, compare it here (the stored and worker pin entries may carry it); until then an operator rule applies.
    RETURN TRUE;
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_gate_stored(JSONB, BOOLEAN, BOOLEAN) FROM PUBLIC;
${wrappers}

-- Flag-off managed reads open only where the stored binding is flag-off and the store never held
-- identity data (the gate checked the caller's flag against the binding in the same statement).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE ${definer} AS $$
    SELECT (COALESCE((SELECT d.flag FROM ${dep} d WHERE d.singleton IS TRUE), TRUE) IS FALSE
            AND ${s}.facts_identity_held_reason() IS NULL)
        OR ${s}.facts_identity_ready_strict();
$$;
ALTER FUNCTION ${s}.facts_identity_ready_strict() SECURITY DEFINER SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION ${s}.facts_identity_unmarked_count() SECURITY DEFINER SET search_path = pg_catalog, pg_temp;
-- A hard-deleted identity session purges its facts whoever deletes the session row.
ALTER FUNCTION ${s}.facts_identity_session_purge() SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

-- Reconciliation: the maintenance role only, for the binding's catalog, pin and flag.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = '${s.replace(/'/g, "''")}'::regnamespace
                   AND p.proname = 'facts_identity_reconcile_and_mark_core') THEN
        ALTER FUNCTION ${s}.facts_identity_reconcile_and_mark(TEXT, JSONB, BOOLEAN) RENAME TO facts_identity_reconcile_and_mark_core;
    END IF;
END $$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_reconcile_and_mark_core(TEXT, JSONB, BOOLEAN) FROM PUBLIC;
CREATE OR REPLACE FUNCTION ${s}.facts_identity_reconcile_and_mark() RETURNS TEXT
LANGUAGE plpgsql VOLATILE ${definer} AS $$
DECLARE
    d RECORD;
BEGIN
    SELECT x.pin, x.flag, x.cms_schema INTO d FROM ${dep} x WHERE x.singleton IS TRUE;
    IF NOT FOUND THEN
        RETURN 'refused';
    END IF;
    BEGIN
        PERFORM ${s}.facts_identity_gate_stored(d.pin, d.flag, FALSE);
    EXCEPTION WHEN OTHERS THEN
        RETURN 'refused';
    END;
    RETURN ${s}.facts_identity_reconcile_and_mark_core(d.cms_schema, d.pin, d.flag);
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_reconcile_and_mark() FROM PUBLIC;
-- Caller-supplied catalog, pin and flag: changes nothing (workers before 0023 are excluded from the cutover).
CREATE OR REPLACE FUNCTION ${s}.facts_identity_reconcile_and_mark(p_cms_schema TEXT, p_pin JSONB, p_flag BOOLEAN) RETURNS TEXT
LANGUAGE plpgsql ${definer} AS $$
BEGIN
    RETURN 'refused';
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_reconcile_and_mark(TEXT, JSONB, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION ${s}.facts_identity_gate(JSONB, BOOLEAN, BOOLEAN) FROM PUBLIC;

-- No function of the facts schema is executable by PUBLIC or the runtime role unless granted below.
DO $$
DECLARE
    r RECORD;
    v_runtime BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${runtime}');
BEGIN
    FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_catalog.pg_proc p
              WHERE p.pronamespace = '${s.replace(/'/g, "''")}'::regnamespace AND p.prokind = 'f' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', r.sig);
        IF v_runtime THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM ${runtime}', r.sig);
        END IF;
    END LOOP;
END $$;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${dep} FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${runtime}') THEN
        REVOKE ALL ON FUNCTION ${s}.facts_identity_gate(JSONB, BOOLEAN, BOOLEAN) FROM PUBLIC, pilotswarm_identity_runtime;
        REVOKE ALL ON FUNCTION ${s}.facts_identity_reconcile_and_mark(TEXT, JSONB, BOOLEAN) FROM PUBLIC, pilotswarm_identity_runtime;
        REVOKE ALL ON ${s}.facts FROM pilotswarm_identity_runtime;
        REVOKE ALL ON ${s}.facts_identity_tombstones FROM pilotswarm_identity_runtime;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${s} FROM ${runtime};
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${dep} FROM ${runtime};
        GRANT USAGE ON SCHEMA ${s} TO ${runtime};
        GRANT SELECT ON ${st}, ${rd}, ${mk}, ${cms}, ${dep}, ${s}.schema_migrations TO ${runtime};
        GRANT EXECUTE ON FUNCTION ${gatedSigs.join(", ")} TO ${runtime};
        GRANT EXECUTE ON FUNCTION ${s}.facts_identity_store_id(), ${s}.facts_identity_store_state(),
            ${s}.facts_identity_server_identity(), ${s}.facts_identity_store_generation(),
            ${s}.facts_identity_pair_ready(TEXT), ${s}.facts_identity_ready(),
            ${s}.facts_identity_pin_state(JSONB) TO ${runtime};
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${admin}') THEN
        GRANT USAGE ON SCHEMA ${s} TO ${admin};
        GRANT SELECT ON ${st}, ${rd}, ${mk}, ${cms}, ${dep} TO ${admin};
        GRANT EXECUTE ON FUNCTION ${s}.facts_identity_set_deployment(JSONB, BOOLEAN, TEXT),
            ${s}.facts_identity_reconcile_and_mark(),
            ${s}.facts_identity_store_rotate(), ${s}.facts_identity_store_id(), ${s}.facts_identity_store_state(),
            ${s}.facts_identity_server_identity(), ${s}.facts_identity_store_generation(),
            ${s}.facts_identity_pair_ready(TEXT), ${s}.facts_identity_ready(),
            ${s}.facts_identity_pin_state(JSONB) TO ${admin};
    END IF;
END $$;
`;
}

// ─── Migration 0024: unclassified stores count as held (WO-SEC-17) ───────────
// A store opens for flag-off managed reads only after the maintenance role records, once, that it
// never held identity data (facts_identity_classify_never_held()). Until then held_reason answers
// IDENTITY_FACTS_STORE_UNCLASSIFIED. The classification refuses on a store with any trace of
// identity data: the held marker, an identity-protected fact (quarantined too), a readiness row,
// or an identity tombstone. The held marker always wins over it.
function migration_0024_identity_facts_store_classification(schema: string): string {
    const s = `"${schema}"`;
    const lit = schema.replace(/'/g, "''");
    const cl = `${s}.facts_identity_classification`;
    const mk = `${s}.facts_identity_marker`;
    const admin = IDENTITY_ADMIN_ROLE;
    const runtime = IDENTITY_RUNTIME_ROLE;
    const definer = `SECURITY DEFINER SET search_path = pg_catalog, pg_temp`;
    return `
CREATE TABLE IF NOT EXISTS ${cl} (
    singleton      BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    never_held     BOOLEAN NOT NULL CHECK (never_held),
    classified_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    classified_by  TEXT NOT NULL DEFAULT session_user
);
REVOKE ALL ON ${cl} FROM PUBLIC;

CREATE OR REPLACE FUNCTION ${s}.facts_identity_held_reason() RETURNS TEXT
LANGUAGE sql STABLE ${definer} AS $$
    SELECT CASE
        WHEN EXISTS (SELECT 1 FROM ${mk}) THEN 'IDENTITY_FACTS_STORE_HELD'
        WHEN NOT EXISTS (SELECT 1 FROM ${cl} c WHERE c.never_held IS TRUE) THEN 'IDENTITY_FACTS_STORE_UNCLASSIFIED'
    END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_held_reason() FROM PUBLIC;

CREATE OR REPLACE FUNCTION ${s}.facts_identity_classify_never_held() RETURNS TEXT
LANGUAGE plpgsql VOLATILE ${definer} AS $$
BEGIN
    LOCK TABLE ${cl} IN EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM ${mk})
       OR EXISTS (SELECT 1 FROM ${s}.facts f WHERE f.identity_protected IS TRUE)
       OR EXISTS (SELECT 1 FROM ${s}.facts_identity_readiness)
       OR EXISTS (SELECT 1 FROM ${s}.facts_identity_tombstones) THEN
        RAISE EXCEPTION 'IDENTITY_FACTS_STORE_HELD: facts schema ${lit} holds or held identity data; it cannot be classified never held'
            USING ERRCODE = '42501';
    END IF;
    INSERT INTO ${cl} (singleton, never_held, classified_at, classified_by)
    VALUES (TRUE, TRUE, now(), session_user)
    ON CONFLICT (singleton) DO NOTHING;
    RETURN 'never_held';
END;
$$;
REVOKE ALL ON FUNCTION ${s}.facts_identity_classify_never_held() FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${cl} FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${runtime}') THEN
        REVOKE ALL ON FUNCTION ${s}.facts_identity_classify_never_held() FROM ${runtime};
        REVOKE ALL ON FUNCTION ${s}.facts_identity_held_reason() FROM ${runtime};
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${cl} FROM ${runtime};
        GRANT SELECT ON ${cl} TO ${runtime};
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${admin}') THEN
        GRANT SELECT ON ${cl} TO ${admin};
        GRANT EXECUTE ON FUNCTION ${s}.facts_identity_classify_never_held() TO ${admin};
    END IF;
END $$;
`;
}
