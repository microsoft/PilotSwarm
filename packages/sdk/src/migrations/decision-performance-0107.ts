/**
 * Migration 0107 — Decision performance: inference-ledger composite indexes,
 * explicit RETURNS TABLE definitions for usage summary-row helpers, and a
 * shared-only credential stored procedure.
 *
 * Uses `steps` (individually autocommitted, idempotent statements) so:
 *   1. Step 0 replaces `cms_provider_usage_summary_rows` and
 *      `cms_provider_usage_summary_rows_cluster` atomically under a 5 s
 *      lock_timeout with explicit 13-column `RETURNS TABLE(...)` definitions,
 *      explicit named column projections on `provider_usage_ledger` (removing
 *      `SETOF provider_usage_ledger` and `SELECT l.*` positional coupling),
 *      and B-tree-indexable owner predicates (replacing `IS NOT DISTINCT FROM`
 *      with an equivalent `= / IS NULL` form), and creates
 *      `cms_provider_shared_credentials()` filtered to `class = 'shared'`.
 *   2. Steps 1–4 drop any invalid leftover index (`NOT i.indisvalid`, as
 *      migrations 0088 and 0104 do) under a 5 s lock_timeout before building
 *      each partial composite index `CONCURRENTLY IF NOT EXISTS`.
 */
export function decisionPerformanceMigration(schema: string): string[] {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const name = schema.replace(/'/g, "''");
    const dropInvalidIndex = (indexName: string, tag: string) => `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $${tag}$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = '${name}'
          AND c.relname = '${indexName}'
          AND NOT i.indisvalid
    ) THEN
        EXECUTE format('DROP INDEX %I.%I', '${name}', '${indexName}');
    END IF;
END
$${tag}$;
COMMIT;
`;
    return [
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS ${s}.cms_provider_usage_summary_rows_cluster(BIGINT, BOOLEAN, TIMESTAMPTZ, TEXT[]);
DROP FUNCTION IF EXISTS ${s}.cms_provider_usage_summary_rows(BIGINT, BOOLEAN, TIMESTAMPTZ, TEXT[]);

-- Explicit RETURNS TABLE and explicit column names decouple usage summaries from
-- future ALTER TABLE ... ADD COLUMN migrations on provider_usage_ledger.
-- The owner predicate avoids IS NOT DISTINCT FROM so PostgreSQL can use B-tree
-- indexes on (owner_user_id, created_at DESC) and (owner_user_id, settled_at DESC).
CREATE FUNCTION ${s}.cms_provider_usage_summary_rows(
    p_viewer BIGINT, p_is_admin BOOLEAN, p_since TIMESTAMPTZ, p_providers TEXT[]
) RETURNS TABLE(
    session_id         TEXT,
    turn_index         INTEGER,
    provider_name      TEXT,
    model_qualified    TEXT,
    owner_user_id      BIGINT,
    charge_class       TEXT,
    tokens_input       BIGINT,
    tokens_output      BIGINT,
    tokens_cache_read  BIGINT,
    tokens_cache_write BIGINT,
    tokens_total       BIGINT,
    agent_id           TEXT,
    created_at         TIMESTAMPTZ
) AS $$
    SELECT l.session_id, l.turn_index, l.provider_name, l.model_qualified,
           l.owner_user_id, l.charge_class, l.tokens_input, l.tokens_output,
           l.tokens_cache_read, l.tokens_cache_write, l.tokens_total,
           l.agent_id, l.created_at
      FROM ${s}.provider_usage_ledger l
     WHERE l.created_at >= p_since
       AND (COALESCE(p_is_admin, FALSE)
            OR (p_viewer IS NOT NULL AND l.owner_user_id = p_viewer)
            OR (p_viewer IS NULL AND l.owner_user_id IS NULL))
       AND (p_providers IS NULL OR cardinality(p_providers) = 0 OR l.provider_name = ANY(p_providers))
    UNION ALL
    SELECT o.session_id, -o.attempt, o.provider_name, o.model_qualified,
           o.owner_user_id, o.charge_class,
           CASE WHEN o.tokens_total IS NULL THEN NULL ELSE o.tokens_input END,
           CASE WHEN o.tokens_total IS NULL THEN NULL ELSE o.tokens_output END,
           CASE WHEN o.tokens_total IS NULL THEN NULL ELSE o.tokens_cache_read END,
           CASE WHEN o.tokens_total IS NULL THEN NULL ELSE o.tokens_cache_write END,
           o.tokens_total,
           o.agent_id, o.settled_at
      FROM ${s}.provider_inference_operations o
     WHERE o.settled_at IS NOT NULL AND o.settled_at >= p_since
       AND (COALESCE(p_is_admin, FALSE)
            OR (p_viewer IS NOT NULL AND o.owner_user_id = p_viewer)
            OR (p_viewer IS NULL AND o.owner_user_id IS NULL))
       AND (p_providers IS NULL OR cardinality(p_providers) = 0 OR o.provider_name = ANY(p_providers));
$$ LANGUAGE sql STABLE;

CREATE FUNCTION ${s}.cms_provider_usage_summary_rows_cluster(
    p_viewer BIGINT, p_is_admin BOOLEAN, p_since TIMESTAMPTZ, p_providers TEXT[]
) RETURNS TABLE(
    session_id         TEXT,
    turn_index         INTEGER,
    provider_name      TEXT,
    model_qualified    TEXT,
    owner_user_id      BIGINT,
    charge_class       TEXT,
    tokens_input       BIGINT,
    tokens_output      BIGINT,
    tokens_cache_read  BIGINT,
    tokens_cache_write BIGINT,
    tokens_total       BIGINT,
    agent_id           TEXT,
    created_at         TIMESTAMPTZ
) AS $$
    SELECT l.session_id, l.turn_index, l.provider_name, l.model_qualified,
           l.owner_user_id, l.charge_class, l.tokens_input, l.tokens_output,
           l.tokens_cache_read, l.tokens_cache_write, l.tokens_total,
           CASE WHEN l.owner_user_id = p_viewer OR l.charge_class = 'system'
                THEN l.agent_id ELSE '(other users agents)' END, l.created_at
      FROM ${s}.cms_provider_usage_summary_rows(p_viewer, p_is_admin, p_since, p_providers) l;
$$ LANGUAGE sql STABLE;

-- Shared provider credentials only, for Decision capability and Workflow Start
-- binding reads without touching personal provider rows or personal secrets.
CREATE OR REPLACE FUNCTION ${s}.cms_provider_shared_credentials()
RETURNS TABLE(
    provider_instance_id TEXT,
    updated_at           TEXT,
    name                 TEXT,
    type_id              TEXT,
    class                TEXT,
    owner_user_id        BIGINT,
    base_url             TEXT,
    secret_ref           JSONB,
    system_use_enabled   BOOLEAN
) AS $$
    SELECT pi.provider_instance_id::text,
           to_jsonb(pi)->>'updated_at',
           pi.name,
           pi.type_id,
           pi.class,
           pi.owner_user_id,
           pi.base_url,
           pi.secret_ref,
           pi.system_use_enabled
      FROM ${s}.provider_instances pi
     WHERE pi.class = 'shared'
     ORDER BY pi.created_at, pi.name;
$$ LANGUAGE sql STABLE;

COMMIT;
`,
        dropInvalidIndex("provider_inference_operations_owner_settled", "drop_pio_owner_settled"),
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_inference_operations_owner_settled
    ON ${s}.provider_inference_operations (owner_user_id, settled_at DESC)
    WHERE settled_at IS NOT NULL;`,
        dropInvalidIndex("provider_inference_operations_provider_settled", "drop_pio_provider_settled"),
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_inference_operations_provider_settled
    ON ${s}.provider_inference_operations (provider_name, settled_at DESC)
    WHERE settled_at IS NOT NULL;`,
    ];
}
