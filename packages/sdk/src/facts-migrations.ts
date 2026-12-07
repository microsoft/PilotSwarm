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
            name: "identity_private_sessions",
            sql: migration_0013_identity_private_sessions(schema),
        },
        {
            version: "0014",
            name: "identity_private_guard",
            sql: migration_0014_identity_private_guard(schema),
        },
        {
            version: "0015",
            name: "identity_private_purge",
            sql: migration_0015_identity_private_purge(schema),
        },
        {
            version: "0016",
            name: "identity_private_classified",
            sql: migration_0016_identity_private_classified(schema),
        },
        {
            version: "0017",
            name: "identity_private_write_time",
            sql: migration_0017_identity_private_write_time(schema),
        },
        {
            version: "0018",
            name: "identity_private_cutover",
            sql: migration_0018_identity_private_cutover(schema),
        },
        {
            version: "0019",
            name: "shared_facts_visibility",
            sql: migration_0019_shared_facts_visibility(schema),
        },
        {
            version: "0020",
            name: "identity_private_single_class",
            sql: migration_0020_identity_private_single_class(schema),
        },
        {
            version: "0021",
            name: "identity_private_least_privilege",
            sql: migration_0021_identity_private_least_privilege(schema),
        },
        {
            version: "0022",
            name: "publish_skill",
            sql: migration_0022_publish_skill(schema),
        },
        {
            version: "0023",
            name: "identity_private_incarnation",
            sql: migration_0023_identity_private_incarnation(schema),
        },
        {
            version: "0024",
            name: "identity_private_fence",
            sql: migration_0024_identity_private_fence(schema),
        },
        {
            version: "0025",
            name: "identity_private_fence_identity",
            sql: migration_0025_fence_functions(schema),
        },
        {
            version: "0026",
            name: "identity_private_reset_epoch",
            sql: migration_0026_reset_sets_epoch(schema),
        },
        {
            version: "0027",
            name: "identity_private_epoch_27",
            sql: migration_0027_epoch_bump(schema),
        },
    ];
}

/**
 * The routines a current build calls run with this setting; row security
 * admits nothing else. A release that changes what the store checks before it
 * trusts a session mark moves it with a migration, so a connection of the
 * preceding release on the same login reaches nothing once that migration
 * commits. 0024 set "24"; 0027 (the catalog check on every global path) "27".
 */
export const FACTS_EPOCH = "27";

/**
 * Catalog-only effective access to one facts schema, by role: every login,
 * and every role with an open backend on this database even when its LOGIN
 * was removed. For each, every role it can become (inherited or by SET ROLE,
 * any depth), with any table or column privilege on a fact relation, EXECUTE
 * on a SECURITY DEFINER routine (named by its exact signature), ownership of
 * the schema or membership of the table owner, and its open backends. A view
 * or routine outside the schema that depends on a fact relation is listed as
 * "dependent:" under its owner. Takes the schema name as $1 and needs no
 * facts migration, so it also runs before an upgrade.
 */
export const FACTS_ACCESS_INVENTORY_SQL = `
WITH ns AS (
    SELECT n.oid, n.nspowner FROM pg_catalog.pg_namespace n WHERE n.nspname = $1
), trusted AS (
    SELECT c.relowner AS oid FROM pg_catalog.pg_class c JOIN ns ON c.relnamespace = ns.oid
     WHERE c.relname = 'facts' AND c.relkind IN ('r', 'p')
), rels AS (
    SELECT c.oid, c.relname FROM pg_catalog.pg_class c JOIN ns ON c.relnamespace = ns.oid
     WHERE c.relkind IN ('r', 'p', 'v', 'm') AND c.relname <> 'schema_migrations'
), procs AS (
    SELECT p.oid, p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' AS proname
      FROM pg_catalog.pg_proc p JOIN ns ON p.pronamespace = ns.oid WHERE p.prosecdef
), logins AS (
    SELECT r.oid, r.rolname::text AS rolname, r.rolsuper, r.rolbypassrls,
           EXISTS (SELECT 1 FROM trusted t WHERE pg_catalog.pg_has_role(r.oid, t.oid, 'MEMBER')) AS trusted
      FROM pg_catalog.pg_roles r
     WHERE r.rolcanlogin OR EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity b
                                     WHERE b.usesysid = r.oid AND b.datname = pg_catalog.current_database())
), reach AS (
    SELECT l.rolname, g.oid AS via FROM logins l JOIN pg_catalog.pg_roles g ON pg_catalog.pg_has_role(l.oid, g.oid, 'MEMBER')
     WHERE NOT l.rolsuper AND NOT l.trusted
), access AS (
    SELECT l.rolname, 'owner' AS access FROM logins l JOIN trusted t ON l.oid = t.oid
    UNION SELECT l.rolname, 'superuser' FROM logins l WHERE l.rolsuper AND NOT EXISTS (SELECT 1 FROM trusted t WHERE t.oid = l.oid)
    UNION SELECT l.rolname, 'member:' || pg_catalog.pg_get_userbyid(t.oid) FROM logins l, trusted t
     WHERE l.trusted AND l.oid <> t.oid AND NOT l.rolsuper
    UNION SELECT l.rolname, 'bypassrls' FROM logins l WHERE l.trusted AND l.rolbypassrls AND NOT l.rolsuper
    UNION SELECT r.rolname, 'schema-owner' FROM reach r JOIN ns ON r.via = ns.nspowner
    UNION SELECT r.rolname, 'table:' || x.relname FROM reach r, rels x
     WHERE pg_catalog.has_table_privilege(r.via, x.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR pg_catalog.has_any_column_privilege(r.via, x.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
    UNION SELECT r.rolname, 'execute:' || f.proname FROM reach r, procs f
     WHERE pg_catalog.has_function_privilege(r.via, f.oid, 'EXECUTE')
    UNION SELECT pg_catalog.pg_get_userbyid(c.relowner)::text, 'dependent:' || c.oid::pg_catalog.regclass::text
      FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_rewrite w ON d.classid = 'pg_catalog.pg_rewrite'::pg_catalog.regclass AND d.objid = w.oid
      JOIN pg_catalog.pg_class c ON c.oid = w.ev_class
     WHERE d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid IN (SELECT oid FROM rels)
       AND c.relnamespace NOT IN (SELECT oid FROM ns)
    UNION SELECT pg_catalog.pg_get_userbyid(p.proowner)::text, 'dependent:' || p.oid::pg_catalog.regprocedure::text
      FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_proc p ON d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid
     WHERE d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid IN (SELECT oid FROM rels)
       AND p.pronamespace NOT IN (SELECT oid FROM ns)
)
SELECT a.rolname AS role_name, a.access,
       coalesce((SELECT pg_catalog.array_agg(b.pid ORDER BY b.pid) FROM pg_catalog.pg_stat_activity b
                  WHERE b.usename = a.rolname AND b.datname = pg_catalog.current_database()
                    AND b.pid <> pg_catalog.pg_backend_pid()), '{}'::int[]) AS backend_pids
  FROM access a
 WHERE EXISTS (SELECT 1 FROM trusted)
 ORDER BY 1, 2`;

/** The publisher routine, by exact signature, as the inventory names it. */
export const FACTS_PUBLISHER_ACCESS = "execute:facts_publish_skill_v2(text, jsonb, text[])";

/**
 * The inventory rows that break the fence: any access other than a superuser,
 * the table owner itself, or EXECUTE on the publisher routine alone.
 */
export const FACTS_FENCE_VIOLATIONS_SQL = `
SELECT v.role_name, v.access, v.backend_pids FROM (${FACTS_ACCESS_INVENTORY_SQL}) v
 WHERE v.access NOT IN ('superuser', 'owner', '${FACTS_PUBLISHER_ACCESS}')
 ORDER BY 1, 2`;

/**
 * Identity mode only (the store checks it before migrating and before
 * serving): the runtime login or role that is a superuser or has BYPASSRLS
 * (it skips the row-security fence), and every open client backend on this
 * database of another role that is a superuser or has any access in the
 * inventory other than the publisher routine. Backends of the runtime login
 * itself are fenced by row security on the epoch, which moves (0027) whenever a
 * release changes what a mark is trusted for. Without pg_read_all_stats the backend
 * type of another role is hidden, so every backend with a role counts.
 * Takes the schema name as $1.
 */
export const FACTS_DRAIN_SQL = `
SELECT r.rolname::text AS role_name,
       CASE WHEN r.rolsuper THEN 'runtime is superuser' ELSE 'runtime has bypassrls' END AS access, '{}'::int[] AS backend_pids
  FROM pg_catalog.pg_roles r
 WHERE r.rolname IN (current_user, session_user) AND (r.rolsuper OR r.rolbypassrls)
UNION ALL
SELECT r.rolname::text, CASE WHEN r.rolsuper THEN 'live superuser backend' ELSE 'live backend with access' END,
       pg_catalog.array_agg(b.pid ORDER BY b.pid)
  FROM pg_catalog.pg_stat_activity b JOIN pg_catalog.pg_roles r ON r.oid = b.usesysid
 WHERE b.datname = pg_catalog.current_database() AND b.pid <> pg_catalog.pg_backend_pid()
   AND r.rolname <> session_user
   AND (r.rolsuper OR EXISTS (SELECT 1 FROM (${FACTS_ACCESS_INVENTORY_SQL}) v
                               WHERE v.role_name = r.rolname AND v.access <> '${FACTS_PUBLISHER_ACCESS}'))
 GROUP BY r.rolname, r.rolsuper
 ORDER BY 1, 2`;

// ─── Migration 0024: only the current routines reach the fact tables ──────
//
// The fact tables get forced row-level security: a row is visible or
// writable only while pilotswarm.facts_epoch is '24'. The current store sets
// it on every connection it opens, and the publisher routine sets it for its
// own transaction. Direct SQL from a client that does not set it (an older
// build that kept the owner credential, an ad hoc login) reads and changes
// nothing. This is a version fence, not a boundary against the owner: the
// owner can set the value or turn row security off, so the owner credential
// stays trusted-service only. Superusers and BYPASSRLS roles skip row
// security; the start refuses any other login that can reach the tables.
// facts_read_session_rows_v2 replaces the store's last direct table read.
// facts_access_inventory_v2 now reports effective access (see
// FACTS_ACCESS_INVENTORY_SQL); facts_fence_violations_v2 lists what breaks the
// fence, and this migration refuses (55000) while anything does.
// A later migration runs on a store connection, so it already has the epoch.
function migration_0024_identity_private_fence(schema: string): string {
    const s = `"${schema}"`;
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_read_session_rows_v2(
    p_ids TEXT[], p_session_only BOOLEAN, p_reader TEXT, p_scope_keys TEXT[], p_key_pattern TEXT,
    p_tags TEXT[], p_session_id TEXT, p_agent_id TEXT, p_limit INT
) RETURNS SETOF ${s}.facts
LANGUAGE sql STABLE AS $$
    SELECT f.* FROM ${s}.facts f
     WHERE f.deleted_at IS NULL AND f.shared = FALSE AND f.session_id = ANY(p_ids)
       AND (NOT p_session_only OR f.session_id = p_reader)
       AND (p_scope_keys IS NULL OR f.scope_key = ANY(p_scope_keys))
       AND (p_key_pattern IS NULL OR f.key LIKE p_key_pattern)
       AND (p_tags IS NULL OR f.tags @> p_tags)
       AND (p_session_id IS NULL OR f.session_id = p_session_id)
       AND (p_agent_id IS NULL OR f.agent_id = p_agent_id)
     ORDER BY f.updated_at DESC
     LIMIT greatest(0, p_limit)
$$;

${fenceFunctions(schema)}
REVOKE EXECUTE ON FUNCTION ${s}.facts_read_session_rows_v2(text[], boolean, text, text[], text, text[], text, text, integer) FROM PUBLIC;
${migration_0022_publish_skill(schema, "24")}

DO $fence$
BEGIN
${fencePolicies(schema, "24")}
    IF EXISTS (SELECT 1 FROM ${s}.facts_fence_violations_v2()) THEN
        RAISE EXCEPTION 'other roles can reach the fact tables: %',
            (SELECT string_agg(v.role_name || ' (' || v.access || ')', ', ') FROM ${s}.facts_fence_violations_v2() v)
            USING ERRCODE = '55000';
    END IF;
END
$fence$;
`;
}

/** Forced row security on every fact table, open only to connections that carry `epoch`. Runs inside a DO block. */
function fencePolicies(schema: string, epoch: string): string {
    const ns = `'${`"${schema}"`.replace(/'/g, "''")}'::regnamespace`;
    const policy = `current_setting(''pilotswarm.facts_epoch'', true) = ''${epoch}''`;
    return `
    DECLARE r RECORD;
    BEGIN
    FOR r IN SELECT c.oid::regclass AS rel FROM pg_class c
              WHERE c.relnamespace = ${ns} AND c.relkind IN ('r', 'p') AND c.relname <> 'schema_migrations'
    LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', r.rel);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', r.rel);
        EXECUTE format('DROP POLICY IF EXISTS facts_fence ON %s', r.rel);
        EXECUTE format('CREATE POLICY facts_fence ON %s FOR ALL USING (${policy}) WITH CHECK (${policy})', r.rel);
    END LOOP;
    END;`;
}

/** The operator views of the fence, built from the SQL above. */
function fenceFunctions(schema: string): string {
    const s = `"${schema}"`;
    const lit = `'${schema.replace(/'/g, "''")}'`;
    const inventory = FACTS_ACCESS_INVENTORY_SQL.replace(/\$1/g, lit);
    const violations = FACTS_FENCE_VIOLATIONS_SQL.replace(/\$1/g, lit);
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_access_inventory_v2()
RETURNS TABLE (role_name TEXT, access TEXT, backend_pids INT[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$${inventory}
$$;
CREATE OR REPLACE FUNCTION ${s}.facts_fence_violations_v2()
RETURNS TABLE (role_name TEXT, access TEXT, backend_pids INT[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$${violations}
$$;
REVOKE EXECUTE ON FUNCTION ${s}.facts_access_inventory_v2() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ${s}.facts_fence_violations_v2() FROM PUBLIC;
`;
}

// ─── Migration 0025: the inventory names routines by signature ────────────
//
// The inventory also covers roles with an open backend whose LOGIN was
// removed, and views or routines outside the schema that depend on a fact
// relation; the publisher exemption matches its exact signature.
function migration_0025_fence_functions(schema: string): string {
    return fenceFunctions(schema);
}

// ─── Migration 0026: the classification reset works from plain SQL ────────
//
// Row security admits only sessions that carry the current epoch, so an
// operator's direct call to the reset updated nothing. The routine now sets
// the epoch for its own run; it can only withdraw managed marks.
function migration_0026_reset_sets_epoch(schema: string, epoch = "24"): string {
    const s = `"${schema}"`;
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_reset_classification_v2() RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
    v_prior TEXT := current_setting('pilotswarm.facts_epoch', true);
BEGIN
    PERFORM set_config('pilotswarm.facts_epoch', '${epoch}', true);
    UPDATE ${s}.facts_session_class SET state = 'pending', classified_at = now() WHERE state = 'managed';
    GET DIAGNOSTICS v_count = ROW_COUNT;
    PERFORM set_config('pilotswarm.facts_epoch', COALESCE(v_prior, ''), true);
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;
REVOKE EXECUTE ON FUNCTION ${s}.facts_reset_classification_v2() FROM PUBLIC;
`;
}

// ─── Migration 0027: the preceding release on the same login is fenced ────
//
// The drain check cannot tell a backend of the preceding release from one of
// this release when both use the runtime login, and a rotated credential does
// not end an established connection. The preceding release sets epoch 24 and
// trusts a mark without the catalog check on its global paths. Row security
// now admits only epoch 27, so once this commits such a backend reads and
// changes nothing. The publisher and the reset set the new epoch.
function migration_0027_epoch_bump(schema: string): string {
    return `
DO $fence$
BEGIN
${fencePolicies(schema, FACTS_EPOCH)}
END
$fence$;
${migration_0022_publish_skill(schema, FACTS_EPOCH)}
${migration_0026_reset_sets_epoch(schema, FACTS_EPOCH)}`;
}

// ─── Migration 0023: a classification is bound to one session incarnation ──
//
// A managed mark kept by bare session id stayed open for a later session that
// reused the id (a purge and a new create, or a catalog restored or imported
// next to a fact store it was not paired with). Now each classification row
// records the catalog incarnation it was made for (CMS 0119), and
// facts_bind_sessions_v2 is the only writer. A bind from the same incarnation
// keeps or opens the row (private still wins). A bind from a different
// incarnation while the id still has facts or tombstones makes the row private,
// keeps the old incarnation and returns the id, so the caller refuses the read
// or write. An id with no facts or tombstones left can be rebound; a private
// one only as private.
// A row with no incarnation (written before this migration) is adopted only by
// a "legacy:" incarnation, or when the id has no facts. The upgrade turns every
// managed row into 'pending', and so does facts_reset_classification_v2, so
// each one is revalidated against the catalog before its rows open again.
// The update trigger refuses private to anything else and any change of a
// recorded incarnation. facts_classify_sessions_v2 now refuses (55000).
function migration_0023_identity_private_incarnation(schema: string): string {
    const s = `"${schema}"`;
    const c = `${s}.facts_session_class`;
    const t = `${s}.facts`;
    return `
ALTER TABLE ${c} ADD COLUMN IF NOT EXISTS incarnation TEXT;
ALTER TABLE ${c} DROP CONSTRAINT IF EXISTS facts_session_class_state_check;
UPDATE ${c} SET state = 'pending' WHERE state = 'managed';
ALTER TABLE ${c} ADD CONSTRAINT facts_session_class_state_check CHECK (state IN ('managed', 'private', 'pending'));
ALTER TABLE ${c} ADD CONSTRAINT facts_session_class_managed_bound CHECK (state <> 'managed' OR incarnation IS NOT NULL);

CREATE OR REPLACE FUNCTION ${s}.facts_session_class_bu() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.session_id IS DISTINCT FROM OLD.session_id
       OR (OLD.state = 'private' AND NEW.state <> 'private')
       OR (OLD.incarnation IS NOT NULL AND NEW.incarnation IS DISTINCT FROM OLD.incarnation) THEN
        RAISE EXCEPTION 'a private or bound session classification cannot be reopened or rebound' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS facts_session_class_bu ON ${c};
CREATE TRIGGER facts_session_class_bu BEFORE UPDATE ON ${c}
    FOR EACH ROW EXECUTE FUNCTION ${s}.facts_session_class_bu();

CREATE OR REPLACE FUNCTION ${s}.facts_classify_sessions_v2(
    p_managed TEXT[], p_private TEXT[], p_unknown TEXT[]
) RETURNS VOID AS $$
BEGIN
    RAISE EXCEPTION 'facts schema upgraded: restart this process with a current SDK' USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_bind_sessions_v2(p_entries JSONB) RETURNS SETOF TEXT AS $$
DECLARE
    e RECORD;
    v_row RECORD;
    v_state TEXT;
    v_has_facts BOOLEAN;
BEGIN
    FOR e IN
        SELECT x.id,
               CASE WHEN bool_or(x.st = 'private') THEN 'private'
                    WHEN bool_and(x.st = 'managed') THEN 'managed'
                    ELSE 'unknown' END AS st,
               bool_and(x.st IN ('managed', 'private', 'unknown')) AS valid,
               max(x.inc) AS inc,
               count(DISTINCT x.inc) AS n_inc
          FROM (SELECT j->>'id' AS id, coalesce(j->>'state', 'unknown') AS st, nullif(j->>'incarnation', '') AS inc
                  FROM jsonb_array_elements(coalesce(p_entries, '[]'::jsonb)) j) x
         WHERE x.id IS NOT NULL AND x.id <> ''
         GROUP BY x.id
         ORDER BY x.id
    LOOP
        IF NOT e.valid OR e.n_inc > 1 THEN
            RAISE EXCEPTION 'invalid session classification for %', e.id USING ERRCODE = '22023';
        END IF;
        v_state := CASE WHEN e.st = 'managed' AND e.inc IS NULL THEN 'unknown' ELSE e.st END;
        -- A pending row with no incarnation means the same as no row; inserting it first makes a concurrent
        -- first classification wait on this one, and the row lock below serializes every later step.
        INSERT INTO ${c} (session_id, state) VALUES (e.id, 'pending') ON CONFLICT (session_id) DO NOTHING;
        SELECT session_id, state, incarnation INTO v_row FROM ${c} WHERE session_id = e.id FOR UPDATE;
        IF v_state = 'unknown' THEN
            IF v_row.state = 'managed' THEN
                UPDATE ${c} SET state = 'pending', classified_at = now() WHERE session_id = e.id;
            END IF;
            CONTINUE;
        END IF;
        IF e.inc IS NULL THEN
            IF v_row.state <> 'private' THEN
                UPDATE ${c} SET state = 'private', classified_at = now() WHERE session_id = e.id;
            END IF;
            CONTINUE;
        END IF;
        v_has_facts := EXISTS (SELECT 1 FROM ${t} f WHERE f.session_id = e.id);
        IF v_row.incarnation = e.inc
              OR (v_row.incarnation IS NULL AND (left(e.inc, 7) = 'legacy:' OR NOT v_has_facts)) THEN
            UPDATE ${c}
               SET incarnation = e.inc,
                   state = CASE WHEN v_row.state = 'private' OR v_state = 'private' THEN 'private' ELSE 'managed' END,
                   classified_at = now()
             WHERE session_id = e.id;
        ELSIF NOT v_has_facts AND (v_row.state <> 'private' OR v_state = 'private') THEN
            DELETE FROM ${c} WHERE session_id = e.id;
            INSERT INTO ${c} (session_id, state, incarnation) VALUES (e.id, v_state, e.inc);
        ELSE
            IF v_row.state <> 'private' THEN
                UPDATE ${c} SET state = 'private', classified_at = now() WHERE session_id = e.id;
            END IF;
            RETURN NEXT e.id;
        END IF;
    END LOOP;
END;
$$ LANGUAGE plpgsql;
REVOKE EXECUTE ON FUNCTION ${s}.facts_bind_sessions_v2(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ${s}.facts_reset_classification_v2() RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
BEGIN
    UPDATE ${c} SET state = 'pending', classified_at = now() WHERE state = 'managed';
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_unregistered_session_ids_v2(p_after TEXT, p_limit INT DEFAULT 500) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
    SELECT DISTINCT f.session_id FROM ${t} f
     WHERE f.session_id IS NOT NULL
       AND (p_after IS NULL OR f.session_id > p_after)
       AND NOT EXISTS (SELECT 1 FROM ${c} c WHERE c.session_id = f.session_id AND c.state <> 'pending')
     ORDER BY f.session_id
     LIMIT greatest(1, p_limit)
$$;
`;
}

// ─── Migration 0022: a publisher routine scoped to skills/ ───────────────
//
// The publisher used the general guarded store, so it chose the scope key,
// sharing, owning session and agent itself and could write any shared key or a
// managed session's fact. facts_publish_skill_v2 takes only a key, a value and
// tags. It accepts keys under skills/ only, and it sets the rest: scope key
// shared:<key>, shared, not transient, no session, no agent. It locks the
// conflicting row and refuses to replace a row that a session owns, a
// non-shared row or a tombstone. It runs as the owner, so a publisher needs
// EXECUTE on this routine alone.
function migration_0022_publish_skill(schema: string, setEpoch: string | false = false): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_publish_skill_v2(p_key TEXT, p_value JSONB, p_tags TEXT[])
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_scope TEXT := 'shared:' || p_key;
    v_row RECORD;
BEGIN
    IF p_key IS NULL OR left(p_key, 7) <> 'skills/' OR length(p_key) = 7 OR p_value IS NULL THEN
        RAISE EXCEPTION 'a published skill needs a key under skills/ and a value' USING ERRCODE = '22023';
    END IF;${setEpoch ? `
    PERFORM set_config('pilotswarm.facts_epoch', '${setEpoch}', true);` : ""}
    SELECT f.session_id, f.shared, f.deleted_at INTO v_row FROM ${t} f WHERE f.scope_key = v_scope FOR UPDATE;
    IF FOUND AND (v_row.session_id IS NOT NULL OR NOT v_row.shared OR v_row.deleted_at IS NOT NULL) THEN
        RAISE EXCEPTION 'the key belongs to a session or was deleted' USING ERRCODE = '42501';
    END IF;
    INSERT INTO ${t} AS f (scope_key, key, value, agent_id, session_id, shared, transient, tags)
    VALUES (v_scope, p_key, p_value, NULL, NULL, TRUE, FALSE, coalesce(p_tags, '{}'::text[]))
    ON CONFLICT (scope_key) DO UPDATE SET
        value = EXCLUDED.value, tags = EXCLUDED.tags, updated_at = now()
    WHERE f.session_id IS NULL AND f.shared AND f.deleted_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'the key belongs to a session or was deleted' USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION ${s}.facts_publish_skill_v2(text, jsonb, text[]) FROM PUBLIC;
`;
}

// ─── Migration 0021: least-privilege callers and an access inventory ──────
//
// The fact store's own role owns the tables and can bypass every function, so
// it stays trusted-service only. Other callers get a narrow path: the guarded
// store and delete run as their owner (SECURITY DEFINER, fixed search_path),
// so an operator can grant a publisher EXECUTE on the guarded store alone,
// with no table privilege. Classification, reset and the inventory are no
// longer executable by PUBLIC. facts_access_inventory_v2 lists every role that
// can reach the facts tables or these functions, with its open backends, for
// the drained cutover (see the Run-as-me facts upgrade docs).
function migration_0021_identity_private_least_privilege(schema: string): string {
    const s = `"${schema}"`;
    const ns = `'${s.replace(/'/g, "''")}'::regnamespace`;
    const fns = [
        "facts_store_fact_guarded_v2(jsonb)",
        "facts_delete_fact_guarded_v2(text, boolean, text, text, boolean)",
        "facts_classify_sessions_v2(text[], text[], text[])",
        "facts_reset_classification_v2()",
        "facts_managed_session_ids_v2(text, integer)",
    ];
    const names = ["facts_store_fact_guarded_v2", "facts_delete_fact_guarded_v2", "facts_classify_sessions_v2",
        "facts_reset_classification_v2", "facts_managed_session_ids_v2", "facts_access_inventory_v2"]
        .map((n) => `'${n}'`).join(", ");
    return `
ALTER FUNCTION ${s}.facts_store_fact_guarded_v2(jsonb) SECURITY DEFINER SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION ${s}.facts_delete_fact_guarded_v2(text, boolean, text, text, boolean) SECURITY DEFINER SET search_path = pg_catalog, pg_temp;
${fns.map((f) => `REVOKE EXECUTE ON FUNCTION ${s}.${f} FROM PUBLIC;`).join("\n")}

CREATE OR REPLACE FUNCTION ${s}.facts_access_inventory_v2()
RETURNS TABLE (role_name TEXT, access TEXT, backend_pids INT[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    WITH rels AS (
        SELECT c.relname, c.relowner, c.relacl FROM pg_class c
         WHERE c.relnamespace = ${ns} AND c.relkind IN ('r', 'v', 'p', 'm')
    ), procs AS (
        SELECT p.proname, p.proowner, p.proacl FROM pg_proc p
         WHERE p.pronamespace = ${ns} AND p.proname IN (${names})
    ), direct AS (
        SELECT o.relowner AS grantee, 'owner'::text AS access FROM rels o
        UNION SELECT a.grantee, 'table:' || o.relname FROM rels o, aclexplode(o.relacl) a WHERE a.grantee <> o.relowner
        UNION SELECT a.grantee, 'execute:' || p.proname FROM procs p, aclexplode(p.proacl) a WHERE a.grantee <> p.proowner
    ), roles AS (
        SELECT CASE WHEN d.grantee = 0 THEN 'PUBLIC' ELSE r.rolname::text END AS role_name, d.access
          FROM direct d LEFT JOIN pg_roles r ON r.oid = d.grantee
        UNION SELECT m.rolname::text, 'member:' || g.rolname
          FROM direct d JOIN pg_auth_members am ON am.roleid = d.grantee
          JOIN pg_roles m ON m.oid = am.member JOIN pg_roles g ON g.oid = d.grantee
        UNION SELECT r.rolname::text, 'superuser' FROM pg_roles r WHERE r.rolsuper
    )
    SELECT x.role_name, x.access,
           coalesce((SELECT array_agg(a.pid ORDER BY a.pid) FROM pg_stat_activity a
                      WHERE a.usename = x.role_name AND a.datname = current_database()
                        AND a.pid <> pg_backend_pid()), '{}'::int[])
      FROM roles x
     ORDER BY 1, 2
$$;
REVOKE EXECUTE ON FUNCTION ${s}.facts_access_inventory_v2() FROM PUBLIC;
`;
}

// ─── Migration 0020: one classification row per session, private wins ──
//
// 0016 and 0017 kept managed and private marks in two tables joined by
// triggers, so two concurrent first classifications could leave both, and a
// managed mark kept by bare session id outlived a catalog restore or an id
// reused for a Run-as-me session. Now facts_session_class holds one row per
// session with state 'managed' or 'private'. Only facts_classify_sessions_v2
// writes it: a private mark always wins (upsert to 'private'), a managed mark
// never replaces a private one, and an "unknown" answer from the catalog
// withdraws a managed mark. The upgrade withdraws every existing managed mark,
// so each one is revalidated against the catalog before its rows open again.
// facts_reset_classification_v2 does the same after a restore or import.
// The old table names stay as read-only views for the existing functions; a
// direct insert into them (an older SDK's registry write) fails.
// Both old tables are locked before the copy, so a mark an older process
// commits while the upgrade runs is either copied or waits for the new table.
function migration_0020_identity_private_single_class(schema: string): string {
    const s = `"${schema}"`;
    const c = `${s}.facts_session_class`;
    return `
LOCK TABLE ${s}.facts_private_sessions, ${s}.facts_managed_sessions IN ACCESS EXCLUSIVE MODE;
CREATE TABLE ${c} (
    session_id    TEXT PRIMARY KEY,
    state         TEXT NOT NULL CHECK (state IN ('managed', 'private')),
    classified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO ${c} (session_id, state, classified_at)
SELECT session_id, 'private', marked_at FROM ${s}.facts_private_sessions;

DROP TRIGGER IF EXISTS facts_private_clears_managed ON ${s}.facts_private_sessions;
DROP TRIGGER IF EXISTS facts_managed_skips_private ON ${s}.facts_managed_sessions;
DROP FUNCTION IF EXISTS ${s}.facts_private_clears_managed();
DROP FUNCTION IF EXISTS ${s}.facts_managed_skips_private();
DROP TABLE ${s}.facts_private_sessions;
DROP TABLE ${s}.facts_managed_sessions;

CREATE VIEW ${s}.facts_private_sessions AS
    SELECT DISTINCT session_id, classified_at AS marked_at FROM ${c} WHERE state = 'private';
CREATE VIEW ${s}.facts_managed_sessions AS
    SELECT DISTINCT session_id, classified_at FROM ${c} WHERE state = 'managed';

CREATE OR REPLACE FUNCTION ${s}.facts_session_open(p_session_id TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT p_session_id IS NULL
        OR EXISTS (SELECT 1 FROM ${c} c WHERE c.session_id = p_session_id AND c.state = 'managed')
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_session_lock_open(p_session_id TEXT) RETURNS BOOLEAN AS $$
BEGIN
    IF p_session_id IS NULL THEN
        RETURN TRUE;
    END IF;
    PERFORM 1 FROM ${c} WHERE session_id = p_session_id AND state = 'managed' FOR SHARE;
    RETURN FOUND;
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION ${s}.facts_classify_sessions_v2(
    p_managed TEXT[], p_private TEXT[], p_unknown TEXT[]
) RETURNS VOID AS $$
BEGIN
    INSERT INTO ${c} (session_id, state)
    SELECT DISTINCT id, 'private' FROM unnest(coalesce(p_private, '{}'::text[])) id WHERE id <> ''
    ORDER BY 1
    ON CONFLICT (session_id) DO UPDATE SET state = 'private', classified_at = now()
        WHERE ${c}.state <> 'private';
    DELETE FROM ${c}
     WHERE state = 'managed'
       AND session_id = ANY(coalesce(p_unknown, '{}'::text[]))
       AND session_id <> ALL(coalesce(p_private, '{}'::text[]));
    INSERT INTO ${c} (session_id, state)
    SELECT DISTINCT id, 'managed' FROM unnest(coalesce(p_managed, '{}'::text[])) id
     WHERE id <> ''
       AND id <> ALL(coalesce(p_private, '{}'::text[]))
       AND id <> ALL(coalesce(p_unknown, '{}'::text[]))
    ORDER BY 1
    ON CONFLICT (session_id) DO NOTHING;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_managed_session_ids_v2(p_after TEXT, p_limit INT)
RETURNS SETOF TEXT LANGUAGE sql STABLE AS $$
    SELECT session_id FROM ${c}
     WHERE state = 'managed' AND (p_after IS NULL OR session_id > p_after)
     ORDER BY session_id
     LIMIT greatest(1, p_limit)
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_reset_classification_v2() RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
BEGIN
    DELETE FROM ${c} WHERE state = 'managed';
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0019: operator count of hidden shared facts ──
//
// After the upgrade, a session's shared facts stay hidden until the session is
// classified managed. This read-only count tells an operator how many live
// shared facts are visible, private (Run-as-me) or still waiting for
// classification, so a stuck classification is visible. It returns counts
// only, never keys or values.
function migration_0019_shared_facts_visibility(schema: string): string {
    const s = `"${schema}"`;
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_shared_visibility_v2()
RETURNS TABLE (visible BIGINT, private BIGINT, unclassified BIGINT, unclassified_sessions BIGINT)
LANGUAGE sql STABLE AS $$
    WITH live AS (
        SELECT f.session_id,
               ${s}.facts_session_open(f.session_id) AS is_open,
               EXISTS (SELECT 1 FROM ${s}.facts_private_sessions p WHERE p.session_id = f.session_id) AS is_private
          FROM ${s}.facts f
         WHERE f.shared = TRUE AND f.deleted_at IS NULL
    )
    SELECT count(*) FILTER (WHERE is_open),
           count(*) FILTER (WHERE is_private),
           count(*) FILTER (WHERE NOT is_open AND NOT is_private),
           count(DISTINCT session_id) FILTER (WHERE NOT is_open AND NOT is_private)
      FROM live
$$;
`;
}

// ─── Migration 0018: drained cutover; old entry points refuse ──
//
// The rules above live in SQL functions, but a process running an older SDK
// may still hold a connection and call functions whose earlier contract it
// relies on. To make the cutover enforced rather than documented, every entry
// point is renamed to <name>_v2 (the current SDK calls only those) and the old
// name becomes a stub that raises 55000. An older process therefore fails
// closed on its first facts call instead of overlapping with the new rules.
// Later migrations must CREATE OR REPLACE the *_v2 names.
//
// facts_private_registry_state is recreated as an unused one-row table so an
// older backfiller's marker write still succeeds harmlessly; nothing reads it.
const CUTOVER_FUNCTIONS = [
    "facts_store_fact",
    "facts_read_facts",
    "facts_delete_fact",
    "facts_delete_session_facts",
    "facts_get_session_facts_stats",
    "facts_get_facts_stats_for_sessions",
    "facts_get_shared_facts_stats",
    "facts_read_uncrawled",
    "facts_set_crawled_by_keys",
    "facts_set_crawled_by_prefix",
    "facts_purge_expired",
    "facts_tombstone_stats",
    "facts_force_purge",
    "facts_store_fact_guarded",
    "facts_delete_fact_guarded",
    "facts_unregistered_session_ids",
];

function migration_0018_identity_private_cutover(schema: string): string {
    const s = `"${schema}"`;
    const names = CUTOVER_FUNCTIONS.map((n) => `'${n}'`).join(", ");
    return `
DO $cutover$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT p.oid, p.proname, pg_get_function_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS res
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${schema}' AND (p.proname IN (${names}) OR p.proname = 'facts_private_registry_ready')
    LOOP
        IF r.proname = 'facts_private_registry_ready' THEN
            EXECUTE format('DROP FUNCTION %s', r.oid::regprocedure);
        ELSE
            EXECUTE format('ALTER FUNCTION %s RENAME TO %I', r.oid::regprocedure, r.proname || '_v2');
        END IF;
        EXECUTE format(
            'CREATE FUNCTION %I.%I(%s) RETURNS %s AS $stub$ BEGIN RAISE EXCEPTION ''facts schema upgraded: restart this process with a current SDK'' USING ERRCODE = ''55000''; END $stub$ LANGUAGE plpgsql',
            '${schema}', r.proname, r.args, r.res);
    END LOOP;
END
$cutover$;
${guardedFunctions(schema, "_v2")}
CREATE TABLE IF NOT EXISTS ${s}.facts_private_registry_state (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    backfilled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
}

// The guarded write and delete. 0018 renames the entry points to *_v2, so it
// recreates these with v = "_v2" to call the renamed functions.
function guardedFunctions(schema: string, v: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const lockOpen = `${s}.facts_session_lock_open`;
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_store_fact_guarded${v}(p_facts JSONB) RETURNS INT AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_facts) e WHERE NOT ${lockOpen}(e->>'sessionId')) THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
    RETURN ${s}.facts_store_fact${v}(p_facts);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_delete_fact_guarded${v}(
    p_key_or_pattern TEXT,
    p_pattern BOOLEAN DEFAULT FALSE,
    p_scope TEXT DEFAULT NULL,
    p_session_id TEXT DEFAULT NULL,
    p_unrestricted BOOLEAN DEFAULT FALSE
) RETURNS BIGINT AS $$
DECLARE
    v_owner TEXT;
BEGIN
    IF NOT ${lockOpen}(p_session_id) THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
    IF NOT p_pattern THEN
        SELECT f.session_id INTO v_owner FROM ${t} f WHERE f.scope_key = p_key_or_pattern FOR UPDATE;
        IF FOUND AND NOT ${lockOpen}(v_owner) THEN
            RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN ${s}.facts_delete_fact${v}(p_key_or_pattern, p_pattern, p_scope, p_session_id, p_unrestricted);
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0017: the open check runs on the row a write actually meets ──
//
// 0016 checked the current owner of a key first and then upserted without a
// condition, so at READ COMMITTED a row inserted concurrently by a session that
// is not open could be taken over. The upsert now carries the check in its
// ON CONFLICT ... WHERE, which PostgreSQL evaluates on the locked, latest row;
// a skipped row aborts the whole call with 42501. facts_session_lock_open
// takes a share lock on the managed mark, and marking a session private
// deletes that mark, so a write and a concurrent private mark are serialized:
// the write either commits before the mark or sees the session as private.
function migration_0017_identity_private_write_time(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const p = `${s}.facts_private_sessions`;
    const m = `${s}.facts_managed_sessions`;
    const lockOpen = `${s}.facts_session_lock_open`;
    return `
CREATE OR REPLACE FUNCTION ${lockOpen}(p_session_id TEXT) RETURNS BOOLEAN AS $$
BEGIN
    IF p_session_id IS NULL THEN
        RETURN TRUE;
    END IF;
    PERFORM 1 FROM ${m} WHERE session_id = p_session_id FOR SHARE;
    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;
    RETURN NOT EXISTS (SELECT 1 FROM ${p} WHERE session_id = p_session_id);
END;
$$ LANGUAGE plpgsql VOLATILE;

-- A private mark removes any managed mark for the session.
CREATE OR REPLACE FUNCTION ${s}.facts_private_clears_managed() RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM ${m} WHERE session_id = NEW.session_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS facts_private_clears_managed ON ${p};
CREATE TRIGGER facts_private_clears_managed AFTER INSERT ON ${p}
    FOR EACH ROW EXECUTE FUNCTION ${s}.facts_private_clears_managed();
DELETE FROM ${m} m USING ${p} p WHERE m.session_id = p.session_id;

-- A managed mark is never recorded for a session that is private.
CREATE OR REPLACE FUNCTION ${s}.facts_managed_skips_private() RETURNS TRIGGER AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM ${p} WHERE session_id = NEW.session_id) THEN
        RETURN NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS facts_managed_skips_private ON ${m};
CREATE TRIGGER facts_managed_skips_private BEFORE INSERT ON ${m}
    FOR EACH ROW EXECUTE FUNCTION ${s}.facts_managed_skips_private();

CREATE OR REPLACE FUNCTION ${s}.facts_store_fact(p_facts JSONB)
RETURNS INT AS $$
DECLARE
    v_count INT;
BEGIN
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
        INSERT INTO ${t} AS f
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
        WHERE f.session_id IS NOT DISTINCT FROM EXCLUDED.session_id
           OR ${lockOpen}(f.session_id)
        RETURNING 1
    )
    SELECT count(*)::int INTO v_count FROM upserted;
    IF v_count < jsonb_array_length(p_facts) THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

${guardedFunctions(schema, "")}`;
}

// ─── Migration 0016: a session row is open only when classified managed ──
//
// Fail closed. facts_managed_sessions records sessions the catalog positively
// classified as managed; facts_private_sessions records Run-as-me and unknown
// sessions, and wins. A row with a session that is in neither table (a row an
// older SDK wrote, or one written before the runtime classified its session) is
// treated as private by every function below: privileged reads, the crawl
// queue, crawl flags, pattern deletes, targeted deletes, shared stats,
// tombstone stats, force-purge and writes over another session's key. The rule
// lives in these SQL functions, so an older SDK calling them gets the same
// result. There is no readiness marker: a late write stays hidden until a
// later classification pass opens it. Automatic retention and per-session
// paths are unchanged.
function migration_0016_identity_private_classified(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const p = `${s}.facts_private_sessions`;
    const m = `${s}.facts_managed_sessions`;
    const open = `${s}.facts_session_open`;
    return `
CREATE TABLE IF NOT EXISTS ${m} (
    session_id    TEXT PRIMARY KEY,
    classified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ${open}(p_session_id TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT p_session_id IS NULL
        OR (EXISTS (SELECT 1 FROM ${m} m WHERE m.session_id = p_session_id)
            AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = p_session_id))
$$;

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

    -- A row of a session not classified managed reaches only that session or an
    -- explicitly granted reader; never shared, unrestricted, or anonymous reads.
    IF p_reader_session_id IS NOT NULL AND NOT p_unrestricted THEN
        where_clauses := array_append(where_clauses,
            '(${open}(f.session_id) OR (f.shared = FALSE AND (f.session_id = '
            || quote_literal(p_reader_session_id)
            || CASE WHEN p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0
                    THEN ' OR f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[])' ELSE '' END
            || ')))');
    ELSE
        where_clauses := array_append(where_clauses, '${open}(f.session_id)');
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
            (v_scope = 'shared' AND f.shared = TRUE AND ${open}(f.session_id))
            OR (v_scope = 'session' AND f.shared = FALSE AND f.session_id = p_session_id)
            OR (v_scope = 'all' AND p_unrestricted = TRUE AND ${open}(f.session_id))
          );
    ELSE
        -- One key: the owning session, or any caller when the owner is open.
        UPDATE ${t} f
           SET deleted_at = now(), updated_at = now()
         WHERE f.scope_key = p_key_or_pattern
           AND f.deleted_at IS NULL
           AND (f.session_id = p_session_id OR ${open}(f.session_id));
    END IF;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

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
      AND ${open}(f.session_id)
    ORDER BY f.key, f.id
    LIMIT p_limit;
$$;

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
          AND ${open}(f.session_id)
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
        WHERE ${open}(f.session_id)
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

CREATE OR REPLACE FUNCTION ${s}.facts_tombstone_stats(
    p_ttl_seconds INT DEFAULT 21600
) RETURNS TABLE (
    pending_total BIGINT,
    unreconciled BIGINT,
    ttl_blocked BIGINT,
    oldest_unreconciled_age_seconds DOUBLE PRECISION,
    reconciled_unswept BIGINT
) LANGUAGE sql STABLE AS $$
    WITH visible AS (
        SELECT f.deleted_at, f.last_crawled_at
          FROM ${t} f
         WHERE f.deleted_at IS NOT NULL
           AND ${open}(f.session_id)
    )
    SELECT
        count(*)::BIGINT AS pending_total,
        count(*) FILTER (WHERE last_crawled_at IS NULL)::BIGINT AS unreconciled,
        count(*) FILTER (
            WHERE last_crawled_at IS NULL
              AND deleted_at >= now() - make_interval(secs => GREATEST(p_ttl_seconds, 0))
        )::BIGINT AS ttl_blocked,
        EXTRACT(EPOCH FROM (now() - MIN(deleted_at) FILTER (
            WHERE last_crawled_at IS NULL
        )))::DOUBLE PRECISION AS oldest_unreconciled_age_seconds,
        count(*) FILTER (WHERE last_crawled_at IS NOT NULL)::BIGINT AS reconciled_unswept
    FROM visible;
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
        SELECT f.id
        FROM ${t} f
        WHERE f.deleted_at IS NOT NULL
          AND f.deleted_at < p_cutoff
          AND (p_only_unreconciled IS DISTINCT FROM TRUE OR f.last_crawled_at IS NULL)
          AND (p_key_prefix IS NULL OR starts_with(f.key, p_key_prefix))
          AND ${open}(f.session_id)
        ORDER BY f.deleted_at, f.id
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE OF f SKIP LOCKED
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
      AND ${open}(f.session_id)
    GROUP BY 1
    ORDER BY fact_count DESC, namespace;
END;
$$ LANGUAGE plpgsql;

-- A write may not take over a key whose current owner is another session that
-- is not open (Run-as-me, unknown or unclassified).
CREATE OR REPLACE FUNCTION ${s}.facts_store_fact(p_facts JSONB)
RETURNS INT AS $$
DECLARE
    v_count INT;
BEGIN
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_facts) e
          JOIN ${t} f ON f.scope_key = e->>'scopeKey'
         WHERE f.session_id IS DISTINCT FROM e->>'sessionId'
           AND NOT ${open}(f.session_id)
    ) THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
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
    SELECT count(*)::int INTO v_count FROM upserted;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

-- Operator writes and deletes aimed at a session: refused unless the session,
-- and the current owner of the key, is open.
CREATE OR REPLACE FUNCTION ${s}.facts_store_fact_guarded(p_facts JSONB) RETURNS INT AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_facts) e
         WHERE NOT ${open}(e->>'sessionId')
            OR EXISTS (SELECT 1 FROM ${t} f
                        WHERE f.scope_key = e->>'scopeKey' AND NOT ${open}(f.session_id))
    ) THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
    RETURN ${s}.facts_store_fact(p_facts);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_delete_fact_guarded(
    p_key_or_pattern TEXT,
    p_pattern BOOLEAN DEFAULT FALSE,
    p_scope TEXT DEFAULT NULL,
    p_session_id TEXT DEFAULT NULL,
    p_unrestricted BOOLEAN DEFAULT FALSE
) RETURNS BIGINT AS $$
BEGIN
    IF NOT ${open}(p_session_id)
       OR (NOT p_pattern AND EXISTS (
            SELECT 1 FROM ${t} f
             WHERE f.scope_key = p_key_or_pattern AND NOT ${open}(f.session_id)))
    THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
    RETURN ${s}.facts_delete_fact(p_key_or_pattern, p_pattern, p_scope, p_session_id, p_unrestricted);
END;
$$ LANGUAGE plpgsql;

-- Sessions with facts that are neither managed nor private (classification work).
CREATE OR REPLACE FUNCTION ${s}.facts_unregistered_session_ids(p_after TEXT, p_limit INT DEFAULT 500) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
    SELECT DISTINCT f.session_id FROM ${t} f
     WHERE f.session_id IS NOT NULL
       AND (p_after IS NULL OR f.session_id > p_after)
       AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)
       AND NOT EXISTS (SELECT 1 FROM ${m} m WHERE m.session_id = f.session_id)
     ORDER BY f.session_id
     LIMIT greatest(1, p_limit)
$$;

-- Kept for older SDKs that still ask; the SQL functions above no longer depend on it.
CREATE OR REPLACE FUNCTION ${s}.facts_private_registry_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$ SELECT TRUE $$;

DROP TABLE IF EXISTS ${s}.facts_private_registry_state;
`;
}

// ─── Migration 0015: operator purge and tombstone stats skip private rows ──
//
// The operator force-purge waits for the registry backfill (SQLSTATE 55000)
// and leaves Run-as-me rows out before ORDER BY, LIMIT and the count. The
// tombstone stats leave them out too; before the backfill they count only
// sessionless rows, because an unregistered session row is not classified yet.
// Automatic retention (facts_purge_expired) is unchanged.
function migration_0015_identity_private_purge(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const p = `${s}.facts_private_sessions`;
    return `
CREATE OR REPLACE FUNCTION ${s}.facts_tombstone_stats(
    p_ttl_seconds INT DEFAULT 21600
) RETURNS TABLE (
    pending_total BIGINT,
    unreconciled BIGINT,
    ttl_blocked BIGINT,
    oldest_unreconciled_age_seconds DOUBLE PRECISION,
    reconciled_unswept BIGINT
) LANGUAGE sql STABLE AS $$
    WITH visible AS (
        SELECT f.deleted_at, f.last_crawled_at
          FROM ${t} f
         WHERE f.deleted_at IS NOT NULL
           AND (f.session_id IS NULL
                OR (${s}.facts_private_registry_ready()
                    AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)))
    )
    SELECT
        count(*)::BIGINT AS pending_total,
        count(*) FILTER (WHERE last_crawled_at IS NULL)::BIGINT AS unreconciled,
        count(*) FILTER (
            WHERE last_crawled_at IS NULL
              AND deleted_at >= now() - make_interval(secs => GREATEST(p_ttl_seconds, 0))
        )::BIGINT AS ttl_blocked,
        EXTRACT(EPOCH FROM (now() - MIN(deleted_at) FILTER (
            WHERE last_crawled_at IS NULL
        )))::DOUBLE PRECISION AS oldest_unreconciled_age_seconds,
        count(*) FILTER (WHERE last_crawled_at IS NOT NULL)::BIGINT AS reconciled_unswept
    FROM visible;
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
    IF NOT ${s}.facts_private_registry_ready() THEN
        RAISE EXCEPTION 'facts registry backfill pending' USING ERRCODE = '55000';
    END IF;
    WITH candidates AS (
        SELECT f.id
        FROM ${t} f
        WHERE f.deleted_at IS NOT NULL
          AND f.deleted_at < p_cutoff
          AND (p_only_unreconciled IS DISTINCT FROM TRUE OR f.last_crawled_at IS NULL)
          AND (p_key_prefix IS NULL OR starts_with(f.key, p_key_prefix))
          AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)
        ORDER BY f.deleted_at, f.id
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE OF f SKIP LOCKED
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

// ─── Migration 0014: guarded operator changes and the registry backfill ──
//
// Operator writes and deletes aimed at one session go through the guarded
// functions, which refuse a session in facts_private_sessions (SQLSTATE 42501).
// A store upgraded with session facts that predate the registry is not ready
// until the runtime backfill has marked every Run-as-me or unknown session and
// set the marker row; until then the guarded functions refuse (SQLSTATE 55000)
// and the store refuses its cross-session paths. A store with no session facts
// is ready at once.
function migration_0014_identity_private_guard(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const p = `${s}.facts_private_sessions`;
    const r = `${s}.facts_private_registry_state`;
    return `
CREATE TABLE IF NOT EXISTS ${r} (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    backfilled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO ${r} (id)
SELECT TRUE
 WHERE NOT EXISTS (
    SELECT 1 FROM ${t} f
     WHERE f.session_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)
 )
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION ${s}.facts_private_registry_ready() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM ${r})
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_unregistered_session_ids(p_after TEXT, p_limit INT DEFAULT 500) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
    SELECT DISTINCT f.session_id FROM ${t} f
     WHERE f.session_id IS NOT NULL
       AND (p_after IS NULL OR f.session_id > p_after)
       AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)
     ORDER BY f.session_id
     LIMIT greatest(1, p_limit)
$$;

CREATE OR REPLACE FUNCTION ${s}.facts_store_fact_guarded(p_facts JSONB) RETURNS INT AS $$
BEGIN
    IF NOT ${s}.facts_private_registry_ready() THEN
        RAISE EXCEPTION 'facts registry backfill pending' USING ERRCODE = '55000';
    END IF;
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_facts) e
         WHERE EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = e->>'sessionId')
            OR EXISTS (SELECT 1 FROM ${t} f JOIN ${p} p ON p.session_id = f.session_id
                        WHERE f.scope_key = e->>'scopeKey')
    ) THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
    RETURN ${s}.facts_store_fact(p_facts);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.facts_delete_fact_guarded(
    p_key_or_pattern TEXT,
    p_pattern BOOLEAN DEFAULT FALSE,
    p_scope TEXT DEFAULT NULL,
    p_session_id TEXT DEFAULT NULL,
    p_unrestricted BOOLEAN DEFAULT FALSE
) RETURNS BIGINT AS $$
BEGIN
    IF NOT ${s}.facts_private_registry_ready() THEN
        RAISE EXCEPTION 'facts registry backfill pending' USING ERRCODE = '55000';
    END IF;
    IF EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = p_session_id)
       OR (NOT p_pattern AND EXISTS (
            SELECT 1 FROM ${t} f JOIN ${p} p ON p.session_id = f.session_id
             WHERE f.scope_key = p_key_or_pattern))
    THEN
        RAISE EXCEPTION 'facts of a private session' USING ERRCODE = '42501';
    END IF;
    IF NOT p_pattern THEN
        RETURN ${s}.facts_delete_fact(p_key_or_pattern, FALSE, NULL, NULL, FALSE);
    END IF;
    RETURN ${s}.facts_delete_fact(p_key_or_pattern, p_pattern, p_scope, p_session_id, p_unrestricted);
END;
$$ LANGUAGE plpgsql;
`;
}

// ─── Migration 0013: Run-as-me private sessions ──────────────────
//
// A Run-as-me (identity) tree keeps its facts to itself. The session catalog
// forgets a session when it is deleted, so classification cannot come from it
// alone: this registry records every identity session id and is never pruned,
// so its rows stay private after the session (or its catalog row) is gone.
// Every unrestricted or cross-session path below excludes those rows in SQL,
// before LIMIT and counts: admin/crawler reads, the crawl queue, the crawl-flag
// writers and pattern delete with scope 'all'.
function migration_0013_identity_private_sessions(schema: string): string {
    const s = `"${schema}"`;
    const t = `${s}.facts`;
    const p = `${s}.facts_private_sessions`;
    return `
CREATE TABLE IF NOT EXISTS ${p} (
    session_id TEXT PRIMARY KEY,
    marked_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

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

    -- Run-as-me privacy: a private session's rows reach only that session or an
    -- explicitly granted reader; never shared, unrestricted, or anonymous reads.
    IF p_reader_session_id IS NOT NULL AND NOT p_unrestricted THEN
        where_clauses := array_append(where_clauses,
            '(NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id) OR (f.shared = FALSE AND (f.session_id = '
            || quote_literal(p_reader_session_id)
            || CASE WHEN p_granted_ids IS NOT NULL AND array_length(p_granted_ids, 1) > 0
                    THEN ' OR f.session_id = ANY(' || quote_literal(p_granted_ids)::TEXT || '::TEXT[])' ELSE '' END
            || ')))');
    ELSE
        where_clauses := array_append(where_clauses,
            'NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)');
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
            (v_scope = 'shared' AND f.shared = TRUE
                AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id))
            OR (v_scope = 'session' AND f.shared = FALSE AND f.session_id = p_session_id)
            OR (v_scope = 'all' AND p_unrestricted = TRUE
                AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id))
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
      AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)
    ORDER BY f.key, f.id
    LIMIT p_limit;
$$;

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
          AND NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)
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
        WHERE NOT EXISTS (SELECT 1 FROM ${p} p WHERE p.session_id = f.session_id)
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