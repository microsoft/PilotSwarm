/**
 * Migration 0114 — logical identities: the identity a session tree runs under, and the one-time upgrade from main 0112.
 *
 * Every session stores, fixed at insert and never changed:
 * - identity: the exact registered identity name ([a-z0-9-]{1,40}).
 * - identity_binding: the provider pin, the built-in provider the name was registered on when its root was created:
 *   'ambient' or 'owner-token-broker'. Custom provider binding is disabled, so no other key is stored.
 * - identity_provider / identity_subject: the owner pair of an owner-bound tree (both or neither), present exactly when
 *   the pin is 'owner-token-broker'.
 * - incarnation (a new value per row) and identity_bind_context (the root's verified picker context, or NULL).
 * Every reader resolves the name with its pin in the sealed registry; a pair that does not resolve is private and refused.
 * There is no session mode, sentinel name or inferred pin.
 *
 * A root takes the name, the pin and (only with the owner-token broker) the owner pair from the current writer's
 * transaction-local requests for exactly its session id (pilotswarm.identity_id, pilotswarm.identity_binding,
 * pilotswarm.identity_request). Storage supplies no default: a root without a valid name and pin, or with an owner pair
 * that does not match its pin, is refused (IDENTITY_BINDING_REQUIRED) and no row is written; so is a child of a row
 * without a valid pair, and a Workflow run whose session has none. A child takes its live parent's
 * name, pin, owner pair and (owner-bound) root; a request that names anything else for it is refused. Workflow runs copy
 * their Workflow session's name, pin and owner pair at insert. Owner-bound trees are private and never shared, given
 * co-owners, published through canvas links or discovered through groups; a tree whose identity is recorded private in
 * identity_sharing is never shared or widened.
 *
 * One-time upgrade from main. On a database whose recorded history is exactly main's migrations through 0112 followed by
 * the store reader floor (0113, committed before this migration in its own transaction), with no
 * identity object, the rows present when this migration runs are pre-identity ordinary sessions. In this transaction,
 * under the migrator's advisory lock and an exclusive lock on sessions and workflow_runs, they are bound once to the
 * caller's compatibility default (the registry's default identity, only when it is authority-equivalent: built-in ambient
 * provider, not owner-bound, sharing allowed) and the 'ambient' pin. Columns are added with that value as their default
 * and the default is dropped at once, so only those rows take it; nothing else is written to them (no UPDATE, trigger,
 * notification or timestamp). Owners, shares, visibility, groups and Workflow state are unchanged. Workflow runs take
 * their session's pair (a run whose session row is gone stays unbound). Without a compatible default, a non-empty
 * database stops here and the whole migration rolls back. Any other history, or any identity object already present,
 * stops it too. It never runs again, so a retry, a restart or a later default change rebinds nothing.
 */

/** The compatibility default a main-0112 upgrade binds existing rows to, or why there is none (identityUpgradeDefault). */
export type IdentityUpgradeDefault = { readonly identity: string } | { readonly refused: string };

const NAME = /^[a-z0-9-]{1,40}$/;
const sqlText = (value: string): string => `'${value.replace(/'/g, "''")}'`;

export function logicalIdentitiesMigration(
    schema: string,
    mainHistory: ReadonlyArray<readonly [string, string]>,
    upgrade: IdentityUpgradeDefault | null,
): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const lit = sqlText(schema);
    if (mainHistory.length === 0) throw new Error("Migration 0114 needs main's migration history.");
    const expected = mainHistory.map(([version, name]) => `(${sqlText(version)}, ${sqlText(name)})`).join(",\n            ");
    const identity = upgrade && "identity" in upgrade && NAME.test(upgrade.identity) ? upgrade.identity : null;
    const refusal = identity ? "" : upgrade && "refused" in upgrade ? upgrade.refused : "no compatibility default was supplied";
    return `
-- ══ 0. Prove the pre-identity cohort and bind it once ════════════════
LOCK TABLE ${s}.sessions, ${s}.workflow_runs IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
    v_default  TEXT := ${identity ? sqlText(identity) : "NULL"};
    v_refusal  TEXT := ${sqlText(refusal)};
    v_bad      TEXT;
    v_sessions BIGINT;
    v_runs     BIGINT;
BEGIN
    -- Exactly main's recorded history through 0112, by version and name, then the reader floor (0113), and nothing else.
    SELECT string_agg(COALESCE(m.version, e.version), ', ' ORDER BY COALESCE(m.version, e.version)) INTO v_bad
      FROM ${s}.schema_migrations m
      FULL JOIN (VALUES
            ${expected}
      ) AS e(version, name) ON e.version = m.version
     WHERE m.version IS NULL OR e.version IS NULL OR m.name IS DISTINCT FROM e.name;
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'IDENTITY_UPGRADE_UNPROVEN: the recorded migration history is not main''s through 0112 (versions %)', left(v_bad, 300)
            USING ERRCODE = 'P0001';
    END IF;
    -- No identity object of any earlier build.
    SELECT string_agg(o.what, ', ' ORDER BY o.what) INTO v_bad FROM (
        SELECT c.table_name || '.' || c.column_name AS what
          FROM information_schema.columns c
         WHERE c.table_schema = ${lit}
           AND ((c.table_name = 'sessions' AND c.column_name IN ('identity', 'identity_binding',
                    'identity_provider', 'identity_subject', 'incarnation', 'identity_bind_context'))
             OR (c.table_name = 'workflow_runs' AND c.column_name IN ('identity', 'identity_binding', 'identity_provider', 'identity_subject'))
             OR (c.table_name = 'workflow_outbox' AND c.column_name = 'admission_fingerprint'))
        UNION ALL
        SELECT 'relation ' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = ${lit} AND c.relname LIKE 'identity\\_%'
        UNION ALL
        SELECT 'function ' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = ${lit}
           AND (p.proname LIKE 'cms\\_identity\\_%' OR p.proname LIKE 'cms\\_workflow\\_runs\\_identity%'
                OR p.proname IN ('cms_is_identity_session', 'cms_session_incarnation_bu'))
    ) o;
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'IDENTITY_UPGRADE_UNPROVEN: identity objects of another build already exist (%)', left(v_bad, 300)
            USING ERRCODE = 'P0001';
    END IF;

    -- The cohort: every row present now. The exclusive locks above keep any writer out until this commits.
    SELECT count(*) INTO v_sessions FROM ${s}.sessions;
    SELECT count(*) INTO v_runs FROM ${s}.workflow_runs;
    IF (v_sessions > 0 OR v_runs > 0) AND v_default IS NULL THEN
        RAISE EXCEPTION 'IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE: % existing sessions and % Workflow runs need an authority-equivalent compatibility default, and %',
            v_sessions, v_runs, v_refusal
            USING ERRCODE = 'P0001';
    END IF;

    IF v_sessions > 0 THEN
        -- Only the rows present at this statement take these values; the defaults are dropped before anything else runs.
        EXECUTE format('ALTER TABLE %I.sessions ADD COLUMN identity TEXT DEFAULT %L, ADD COLUMN identity_binding TEXT DEFAULT %L',
            ${lit}, v_default, 'ambient');
        EXECUTE format('ALTER TABLE %I.sessions ALTER COLUMN identity DROP DEFAULT, ALTER COLUMN identity_binding DROP DEFAULT', ${lit});
    ELSE
        EXECUTE format('ALTER TABLE %I.sessions ADD COLUMN identity TEXT, ADD COLUMN identity_binding TEXT', ${lit});
    END IF;

    ALTER TABLE ${s}.sessions
        ADD COLUMN identity_provider TEXT,
        ADD COLUMN identity_subject TEXT,
        ADD COLUMN incarnation TEXT NOT NULL DEFAULT gen_random_uuid()::text,
        ADD COLUMN identity_bind_context JSONB;

    ALTER TABLE ${s}.workflow_runs
        ADD COLUMN identity TEXT,
        ADD COLUMN identity_binding TEXT,
        ADD COLUMN identity_provider TEXT,
        ADD COLUMN identity_subject TEXT;
    -- Each existing run takes its Workflow session's pair (and owner pair: NULL here); a run whose session is gone stays unbound.
    UPDATE ${s}.workflow_runs r
       SET identity = s2.identity, identity_binding = s2.identity_binding,
           identity_provider = s2.identity_provider, identity_subject = s2.identity_subject
      FROM ${s}.sessions s2
     WHERE s2.session_id = r.workflow_session_id;

    CREATE TABLE ${s}.identity_main_upgrade (
        id               SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        identity         TEXT CHECK (identity IS NULL OR identity ~ '^[a-z0-9-]{1,40}$'),
        identity_binding TEXT CHECK (identity_binding IS NULL OR identity_binding = 'ambient'),
        sessions         BIGINT NOT NULL CHECK (sessions >= 0),
        workflow_runs    BIGINT NOT NULL CHECK (workflow_runs >= 0),
        unbound_runs     BIGINT NOT NULL CHECK (unbound_runs >= 0),
        upgraded_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        CHECK ((identity IS NULL) = (identity_binding IS NULL)),
        CHECK (sessions = 0 OR identity IS NOT NULL)
    );
    INSERT INTO ${s}.identity_main_upgrade (id, identity, identity_binding, sessions, workflow_runs, unbound_runs)
    SELECT 1,
           CASE WHEN v_sessions > 0 THEN v_default END,
           CASE WHEN v_sessions > 0 THEN 'ambient' END,
           v_sessions, v_runs,
           (SELECT count(*) FROM ${s}.workflow_runs WHERE identity IS NULL);
END $$;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_main_upgrade_guard()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the record of the main upgrade cannot change' USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_main_upgrade_guard
    BEFORE UPDATE OR DELETE ON ${s}.identity_main_upgrade
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_main_upgrade_guard();

-- ══ 1. Shape ═══════════════════════════════════════════════════════════
ALTER TABLE ${s}.sessions ALTER COLUMN identity SET NOT NULL, ALTER COLUMN identity_binding SET NOT NULL;
ALTER TABLE ${s}.sessions
    ADD CONSTRAINT sessions_identity_name_check CHECK (identity ~ '^[a-z0-9-]{1,40}$'),
    ADD CONSTRAINT sessions_identity_binding_check CHECK (identity_binding IN ('ambient', 'owner-token-broker')),
    ADD CONSTRAINT sessions_identity_owner_check CHECK (
        (identity_provider IS NULL) = (identity_subject IS NULL)
        AND (identity_binding = 'owner-token-broker') = (identity_provider IS NOT NULL)
    ),
    ADD CONSTRAINT sessions_identity_bind_context_shape CHECK (
        identity_bind_context IS NULL OR (
            jsonb_typeof(identity_bind_context) = 'object'
            AND (identity_bind_context - 'surface' - 'personSignedIn') = '{}'::jsonb
            AND identity_bind_context->>'surface' IN ('portal', 'rest', 'rpc', 'mcp', 'sdk', 'worker')
            AND jsonb_typeof(identity_bind_context->'personSignedIn') = 'boolean'
            AND ((identity_bind_context->>'personSignedIn')::boolean = false OR identity_bind_context->>'surface' = 'portal')
        )
    );
ALTER TABLE ${s}.workflow_runs
    ADD CONSTRAINT workflow_runs_identity_check CHECK (
        (identity IS NULL) = (identity_binding IS NULL)
        AND (identity IS NULL OR identity ~ '^[a-z0-9-]{1,40}$')
        AND (identity_binding IS NULL OR identity_binding IN ('ambient', 'owner-token-broker'))
        AND (identity_provider IS NULL) = (identity_subject IS NULL)
        AND (identity_provider IS NULL OR identity_binding = 'owner-token-broker')
    );

CREATE INDEX idx_sessions_identity_owner
    ON ${s}.sessions (identity_provider, identity_subject)
    WHERE identity_provider IS NOT NULL;

-- The current sharing policy of each stored identity name, recorded at startup from the sealed registry
-- (PgSessionCatalog.recordIdentitySharing); a name that is not registered is recorded private.
CREATE TABLE ${s}.identity_sharing (
    identity   TEXT PRIMARY KEY,
    sharing    TEXT NOT NULL CHECK (sharing IN ('allowed', 'private')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every Workflow message carries the identity-configuration fingerprint of the process that admitted it.
ALTER TABLE ${s}.workflow_outbox ADD COLUMN admission_fingerprint TEXT;

-- ══ 2. A new row's identity ════════════════════════════════════════════
-- Requests are transaction-local and name exactly one session id:
--   pilotswarm.identity_id      = <name> chr(31) <session_id>
--   pilotswarm.identity_binding = <session_id> chr(31) <pin>
--   pilotswarm.identity_request = 'owner' chr(31) <provider> chr(31) <subject> chr(31) <session_id>
--   pilotswarm.identity_bind_context = <session_id> chr(31) <json>
-- A value the INSERT itself supplies for these columns is never trusted.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bi()
RETURNS TRIGGER AS $$
DECLARE
    v_name_req TEXT := COALESCE(current_setting('pilotswarm.identity_id', true), '');
    v_pin_req  TEXT := COALESCE(current_setting('pilotswarm.identity_binding', true), '');
    v_own_req  TEXT := COALESCE(current_setting('pilotswarm.identity_request', true), '');
    v_ctx_req  TEXT := COALESCE(current_setting('pilotswarm.identity_bind_context', true), '');
    v_name_mine BOOLEAN;
    v_pin_mine  BOOLEAN;
    v_own_mine  BOOLEAN;
    v_name      TEXT;
    v_pin       TEXT;
    p           RECORD;
BEGIN
    v_name_mine := v_name_req <> '' AND split_part(v_name_req, chr(31), 2) = NEW.session_id;
    v_pin_mine := v_pin_req <> '' AND split_part(v_pin_req, chr(31), 1) = NEW.session_id;
    v_own_mine := v_own_req <> '' AND split_part(v_own_req, chr(31), 1) = 'owner' AND split_part(v_own_req, chr(31), 4) = NEW.session_id;

    IF NEW.parent_session_id IS NOT NULL THEN
        -- The parent row is locked (shared), so a concurrent delete waits for this insert or wins before it.
        SELECT x.identity, x.identity_binding, x.identity_provider, x.identity_subject,
               COALESCE(x.root_session_id, x.session_id) AS root
          INTO p
          FROM ${s}.sessions x
         WHERE x.session_id = NEW.parent_session_id AND x.deleted_at IS NULL
           FOR SHARE;
        -- A child needs a live parent: a missing or deleted parent never yields an unchecked root.
        IF NOT FOUND THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: the parent session of % does not exist or was deleted', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        -- A parent without a valid stored pair (only possible for a row written with the checks disabled) has no tree
        -- identity to inherit: no child is created under it.
        IF p.identity IS NULL OR p.identity !~ '^[a-z0-9-]{1,40}$'
           OR p.identity_binding IS NULL OR p.identity_binding NOT IN ('ambient', 'owner-token-broker') THEN
            RAISE EXCEPTION 'IDENTITY_BINDING_REQUIRED: the parent of % has no valid provider pin', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF v_own_mine AND p.identity_provider IS NULL THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % cannot be an owner-bound session under a parent that is not', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF (v_name_mine AND split_part(v_name_req, chr(31), 1) IS DISTINCT FROM p.identity)
           OR (v_pin_mine AND split_part(v_pin_req, chr(31), 2) IS DISTINCT FROM p.identity_binding)
           OR (v_own_mine AND (split_part(v_own_req, chr(31), 2) IS DISTINCT FROM p.identity_provider
                               OR split_part(v_own_req, chr(31), 3) IS DISTINCT FROM p.identity_subject)) THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: session % inherits identity %, its provider pin and its owner from its parent', NEW.session_id, p.identity
                USING ERRCODE = 'P0001';
        END IF;
        NEW.identity := p.identity;
        NEW.identity_binding := p.identity_binding;
        NEW.identity_provider := p.identity_provider;
        NEW.identity_subject := p.identity_subject;
        NEW.identity_bind_context := NULL;
        IF p.identity_provider IS NOT NULL THEN
            NEW.root_session_id := p.root;
            NEW.visibility := 'private';
        END IF;
    ELSE
        v_name := CASE WHEN v_name_mine THEN split_part(v_name_req, chr(31), 1) END;
        v_pin := CASE WHEN v_pin_mine THEN split_part(v_pin_req, chr(31), 2) END;
        IF v_name IS NULL OR v_name !~ '^[a-z0-9-]{1,40}$' THEN
            RAISE EXCEPTION 'IDENTITY_BINDING_REQUIRED: root session % has no identity name', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF v_pin IS NULL OR v_pin NOT IN ('ambient', 'owner-token-broker') THEN
            RAISE EXCEPTION 'IDENTITY_BINDING_REQUIRED: root session % has no provider pin', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF (v_pin = 'owner-token-broker') IS DISTINCT FROM v_own_mine
           OR (v_own_mine AND (split_part(v_own_req, chr(31), 2) = '' OR split_part(v_own_req, chr(31), 3) = '')) THEN
            RAISE EXCEPTION 'IDENTITY_BINDING_REQUIRED: root session % has an owner binding that does not match its provider pin', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        NEW.identity := v_name;
        NEW.identity_binding := v_pin;
        IF v_own_mine THEN
            NEW.identity_provider := split_part(v_own_req, chr(31), 2);
            NEW.identity_subject := split_part(v_own_req, chr(31), 3);
            NEW.root_session_id := NEW.session_id;
            NEW.visibility := 'private';
        ELSE
            NEW.identity_provider := NULL;
            NEW.identity_subject := NULL;
        END IF;
        IF v_ctx_req <> '' AND split_part(v_ctx_req, chr(31), 1) = NEW.session_id THEN
            NEW.identity_bind_context := NULLIF(split_part(v_ctx_req, chr(31), 2), '')::jsonb;
        ELSE
            NEW.identity_bind_context := NULL;
        END IF;
    END IF;

    -- A tree whose identity is recorded private is created private.
    IF NEW.visibility IS DISTINCT FROM 'private' AND EXISTS (
        SELECT 1 FROM ${s}.identity_sharing sp WHERE sp.identity = NEW.identity AND sp.sharing = 'private'
    ) THEN
        NEW.visibility := 'private';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_sessions_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_bi();

-- ══ 3. Immutability ════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.identity IS DISTINCT FROM OLD.identity THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF NEW.identity_binding IS DISTINCT FROM OLD.identity_binding THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the provider binding of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF NEW.identity_bind_context IS DISTINCT FROM OLD.identity_bind_context THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity picker context of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF NEW.identity_provider IS DISTINCT FROM OLD.identity_provider
       OR NEW.identity_subject IS DISTINCT FROM OLD.identity_subject THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner binding of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;

    IF OLD.identity_provider IS NOT NULL THEN
        IF NEW.parent_session_id IS DISTINCT FROM OLD.parent_session_id
           OR NEW.root_session_id IS DISTINCT FROM OLD.root_session_id THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the lineage of owner-bound session % cannot change', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF NEW.visibility IS DISTINCT FROM 'private' AND NEW.visibility IS DISTINCT FROM OLD.visibility THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: owner-bound session % cannot be shared', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;

    -- A row that is not owner-bound never moves into another identity's tree or an owner-bound tree.
    IF (NEW.parent_session_id IS DISTINCT FROM OLD.parent_session_id
        OR NEW.root_session_id IS DISTINCT FROM OLD.root_session_id)
       AND EXISTS (
           SELECT 1 FROM ${s}.sessions x
            WHERE x.session_id IN (NEW.parent_session_id, NEW.root_session_id)
              AND (x.identity_provider IS NOT NULL OR x.identity IS DISTINCT FROM OLD.identity
                   OR x.identity_binding IS DISTINCT FROM OLD.identity_binding)
       ) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % cannot join another identity''s session tree', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_sessions_bu
    BEFORE UPDATE ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_bu();

CREATE OR REPLACE FUNCTION ${s}.cms_session_incarnation_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.incarnation IS DISTINCT FROM OLD.incarnation THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the incarnation of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_session_incarnation_bu BEFORE UPDATE OF incarnation ON ${s}.sessions
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_session_incarnation_bu();

CREATE OR REPLACE FUNCTION ${s}.cms_workflow_runs_identity_biu()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.identity IS DISTINCT FROM OLD.identity OR NEW.identity_provider IS DISTINCT FROM OLD.identity_provider
           OR NEW.identity_subject IS DISTINCT FROM OLD.identity_subject THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity of a Workflow run cannot change' USING ERRCODE = 'P0001';
        END IF;
        IF NEW.identity_binding IS DISTINCT FROM OLD.identity_binding THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the provider binding of a Workflow run cannot change' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;
    -- A new run takes its Workflow session's pair; a session that is missing or has no valid pair creates no run.
    -- (Runs that predate the upgrade and lost their session stay unbound; only inserts are checked here.)
    SELECT s2.identity, s2.identity_binding, s2.identity_provider, s2.identity_subject
      INTO NEW.identity, NEW.identity_binding, NEW.identity_provider, NEW.identity_subject
      FROM ${s}.sessions s2 WHERE s2.session_id = NEW.workflow_session_id;
    IF NOT FOUND OR NEW.identity IS NULL OR NEW.identity !~ '^[a-z0-9-]{1,40}$'
       OR NEW.identity_binding IS NULL OR NEW.identity_binding NOT IN ('ambient', 'owner-token-broker') THEN
        RAISE EXCEPTION 'IDENTITY_BINDING_REQUIRED: the Workflow session of run % has no valid provider pin', NEW.run_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_workflow_runs_identity_biu
    BEFORE INSERT OR UPDATE ON ${s}.workflow_runs
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_workflow_runs_identity_biu();

-- ══ 4. Owner-bound and private trees ═══════════════════════════════════
-- True when the session or its tree root is owner-bound, or the tree's identity is recorded private.
CREATE OR REPLACE FUNCTION ${s}.cms_is_identity_session(p_session_id TEXT)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM ${s}.sessions x
        LEFT JOIN ${s}.sessions r ON r.session_id = x.root_session_id
        WHERE x.session_id = p_session_id
          AND (x.identity_provider IS NOT NULL OR r.identity_provider IS NOT NULL
               OR EXISTS (SELECT 1 FROM ${s}.identity_sharing p
                           WHERE p.identity = COALESCE(r.identity, x.identity) AND p.sharing = 'private'))
    );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_session_shares_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: identity sessions cannot be shared'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_session_shares_guard
    BEFORE INSERT OR UPDATE ON ${s}.session_shares
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_session_shares_guard();

-- The owner of an owner-bound session is its owner pair; it cannot be swapped or removed.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_session_owners_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_provider TEXT;
    v_subject  TEXT;
BEGIN
    IF TG_OP IN ('DELETE', 'UPDATE') THEN
        -- After a sessions row is deleted (ON DELETE CASCADE) it no longer exists here.
        SELECT x.identity_provider INTO v_provider FROM ${s}.sessions x WHERE x.session_id = OLD.session_id;
        IF v_provider IS NOT NULL THEN
            IF TG_OP = 'DELETE' THEN
                RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % cannot be removed', OLD.session_id
                    USING ERRCODE = 'P0001';
            ELSIF NEW.session_id IS DISTINCT FROM OLD.session_id THEN
                RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % cannot be moved', OLD.session_id
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
    END IF;

    SELECT x.identity_provider, x.identity_subject
      INTO v_provider, v_subject
      FROM ${s}.sessions x WHERE x.session_id = NEW.session_id;
    IF v_provider IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ${s}.users u
         WHERE u.user_id = NEW.user_id AND u.provider = v_provider AND u.subject = v_subject
    ) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % must be its identity', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_session_owners_guard
    BEFORE INSERT OR UPDATE OR DELETE ON ${s}.session_owners
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_session_owners_guard();

CREATE OR REPLACE FUNCTION ${s}.cms_identity_canvas_links_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: identity sessions cannot have public canvas links'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_canvas_links_guard
    BEFORE INSERT OR UPDATE ON ${s}.canvas_share_links
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_canvas_links_guard();

CREATE OR REPLACE FUNCTION ${s}.cms_identity_sharing_visibility_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % runs under an identity that cannot be shared', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_sharing_visibility_bu
    BEFORE UPDATE OF visibility ON ${s}.sessions
    FOR EACH ROW
    WHEN (NEW.visibility IS DISTINCT FROM 'private' AND NEW.visibility IS DISTINCT FROM OLD.visibility)
    EXECUTE FUNCTION ${s}.cms_identity_sharing_visibility_bu();

-- ══ 5. Group listings and placement ════════════════════════════════════
-- A row counts for a viewer-free listing only when it and its canonical live root are not owner-bound and carry the
-- same name and pin; a viewer's own owner-bound tree counts for that viewer. The registered visibility of each name
-- comes from the caller (pilotswarm.identity_visibility).
-- ── cms_list_session_groups() (unscoped) ─────────────────────────
CREATE OR REPLACE FUNCTION ${s}.cms_list_session_groups()
RETURNS TABLE (
    group_id                  TEXT,
    title                     TEXT,
    description               TEXT,
    owner                     JSONB,
    metadata                  JSONB,
    member_count              INT,
    running_count             INT,
    waiting_count             INT,
    completed_count           INT,
    failed_count              INT,
    cancelled_count           INT,
    latest_activity_at        TIMESTAMPTZ,
    latest_summary_updated_at TIMESTAMPTZ,
    created_at                TIMESTAMPTZ,
    updated_at                TIMESTAMPTZ
) AS $$
DECLARE
    -- The current registered visibility of each stored identity name, from the caller (transaction-local
    -- pilotswarm.identity_visibility = {"open": [...], "private": [...]}). A name in neither list is not counted. A caller
    -- that sets nothing (a writer before this version) keeps the stored-name rule alone.
    v_vis     JSONB  := NULLIF(current_setting('pilotswarm.identity_visibility', true), '')::jsonb;
    v_open    TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'open', '[]'::jsonb)));
    v_private TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'private', '[]'::jsonb)));
BEGIN
    RETURN QUERY
    SELECT
        g.group_id,
        g.title,
        g.description,
        CASE WHEN u.user_id IS NULL THEN NULL ELSE jsonb_build_object(
            'provider', u.provider,
            'subject', u.subject,
            'email', u.email,
            'displayName', u.display_name
        ) END AS owner,
        g.metadata,
        COUNT(sess.session_id)::INT AS member_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('running', 'idle', 'pending'))::INT AS running_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('waiting', 'input_required'))::INT AS waiting_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'completed')::INT AS completed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('failed', 'error'))::INT AS failed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'cancelled')::INT AS cancelled_count,
        MAX(COALESCE(sess.last_active_at, sess.updated_at)) AS latest_activity_at,
        MAX(sess.summary_updated_at) AS latest_summary_updated_at,
        g.created_at,
        g.updated_at
    FROM ${s}.session_groups g
    LEFT JOIN ${s}.session_group_owners go ON go.group_id = g.group_id
    LEFT JOIN ${s}.users u ON u.user_id = go.user_id
    LEFT JOIN ${s}.sessions sess
        ON sess.group_id = g.group_id
       AND sess.deleted_at IS NULL
       -- no viewer here, so no identity session (nor any row of an identity tree) is counted:
       -- a managed row whose canonical root is a live root row, managed under the same identity name.
       AND sess.identity_provider IS NULL
       AND EXISTS (
            SELECT 1 FROM ${s}.sessions rr
             WHERE rr.session_id = COALESCE(sess.root_session_id, sess.session_id)
               AND rr.parent_session_id IS NULL AND rr.deleted_at IS NULL
               AND COALESCE(rr.root_session_id, rr.session_id) = rr.session_id
               AND rr.identity_provider IS NULL
               AND rr.identity = sess.identity
               AND rr.identity_binding = sess.identity_binding
       )
       -- no viewer: only an identity that is currently open (not private, not owner-bound) is counted.
       AND (v_vis IS NULL OR sess.identity = ANY(v_open))
    GROUP BY g.group_id, g.title, g.description, u.user_id, u.provider, u.subject, u.email, u.display_name, g.metadata, g.created_at, g.updated_at
    ORDER BY MAX(sess.summary_updated_at) DESC NULLS LAST, g.updated_at DESC, g.group_id DESC;
END;
$$ LANGUAGE plpgsql;

-- ── cms_list_session_groups (viewer-scoped overload) ─────────────
CREATE OR REPLACE FUNCTION ${s}.cms_list_session_groups(
    p_provider TEXT,
    p_subject  TEXT,
    p_is_admin BOOLEAN
) RETURNS TABLE (
    group_id                  TEXT,
    title                     TEXT,
    description               TEXT,
    owner                     JSONB,
    metadata                  JSONB,
    member_count              INT,
    running_count             INT,
    waiting_count             INT,
    completed_count           INT,
    failed_count              INT,
    cancelled_count           INT,
    latest_activity_at        TIMESTAMPTZ,
    latest_summary_updated_at TIMESTAMPTZ,
    created_at                TIMESTAMPTZ,
    updated_at                TIMESTAMPTZ
) AS $$
DECLARE
    v_user BIGINT;
    -- The current registered visibility of each stored identity name, from the caller (transaction-local
    -- pilotswarm.identity_visibility = {"open": [...], "private": [...]}). A name in neither list is not counted. A caller
    -- that sets nothing (a writer before this version) keeps the stored-name rule alone.
    v_vis     JSONB  := NULLIF(current_setting('pilotswarm.identity_visibility', true), '')::jsonb;
    v_open    TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'open', '[]'::jsonb)));
    v_private TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'private', '[]'::jsonb)));
BEGIN
    SELECT u.user_id INTO v_user
    FROM ${s}.users u
    WHERE u.provider = BTRIM(p_provider) AND u.subject = BTRIM(p_subject);
    IF v_user IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        g.group_id,
        g.title,
        g.description,
        jsonb_build_object(
            'provider', u.provider,
            'subject', u.subject,
            'email', u.email,
            'displayName', u.display_name
        ) AS owner,
        g.metadata,
        COUNT(sess.session_id)::INT AS member_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('running', 'idle', 'pending'))::INT AS running_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('waiting', 'input_required'))::INT AS waiting_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'completed')::INT AS completed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('failed', 'error'))::INT AS failed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'cancelled')::INT AS cancelled_count,
        MAX(COALESCE(sess.last_active_at, sess.updated_at)) AS latest_activity_at,
        MAX(sess.summary_updated_at) AS latest_summary_updated_at,
        g.created_at,
        g.updated_at
    FROM ${s}.session_groups g
    JOIN ${s}.session_group_owners go ON go.group_id = g.group_id AND go.user_id = v_user
    JOIN ${s}.users u ON u.user_id = go.user_id
    LEFT JOIN ${s}.user_session_group_placements usgp
        ON usgp.group_id = g.group_id AND usgp.user_id = v_user
    -- ir: the row's root when that root is an identity session (NULL otherwise).
    LEFT JOIN (
        ${s}.sessions sess
        LEFT JOIN ${s}.sessions ir
            ON ir.session_id = sess.root_session_id
           AND ir.identity_provider IS NOT NULL
    )
        ON sess.session_id = usgp.root_session_id
       AND sess.deleted_at IS NULL
       AND (
            p_is_admin
            OR EXISTS (
                SELECT 1 FROM ${s}.session_owners so
                WHERE so.session_id = sess.session_id AND so.user_id = v_user
            )
            OR COALESCE(sess.visibility, 'private') IN ('shared_read', 'shared_write')
            OR EXISTS (
                SELECT 1 FROM ${s}.session_shares sh
                WHERE sh.session_id = sess.session_id AND sh.user_id = v_user
            )
       )
       -- another identity's session (an admin's or legacy placement) is never counted.
       AND (
            (sess.identity_provider IS NULL AND ir.session_id IS NULL AND EXISTS (
            SELECT 1 FROM ${s}.sessions rr
             WHERE rr.session_id = COALESCE(sess.root_session_id, sess.session_id)
               AND rr.parent_session_id IS NULL AND rr.deleted_at IS NULL
               AND COALESCE(rr.root_session_id, rr.session_id) = rr.session_id
               AND rr.identity_provider IS NULL
               AND rr.identity = sess.identity
               AND rr.identity_binding = sess.identity_binding
       )
            -- the identity's current registered visibility, as a scoped page applies it: open, or private and the
            -- viewer's own row.
            AND (v_vis IS NULL OR sess.identity = ANY(v_open)
                 OR (sess.identity = ANY(v_private) AND EXISTS (
                        SELECT 1 FROM ${s}.session_owners so3 WHERE so3.session_id = sess.session_id AND so3.user_id = v_user))))
            OR COALESCE(
                sess.identity_provider = BTRIM(p_provider)
                AND sess.identity_subject = BTRIM(p_subject)
                AND EXISTS (
                    SELECT 1 FROM ${s}.sessions ru
                     WHERE ru.session_id = COALESCE(sess.root_session_id, sess.session_id)
                       AND ru.parent_session_id IS NULL AND ru.deleted_at IS NULL
                       AND COALESCE(ru.root_session_id, ru.session_id) = ru.session_id
                       AND ru.identity_provider IS NOT NULL
                       AND ru.identity_provider = sess.identity_provider
                       AND ru.identity_subject = sess.identity_subject
                       AND ru.identity = sess.identity
                       AND ru.identity_binding = sess.identity_binding
                ),
                FALSE)
       )
    GROUP BY g.group_id, g.title, g.description, u.provider, u.subject, u.email, u.display_name, g.metadata, g.created_at, g.updated_at
    ORDER BY MAX(sess.summary_updated_at) DESC NULLS LAST, g.updated_at DESC, g.group_id DESC;
END;
$$ LANGUAGE plpgsql;

-- ── cms_list_group_sessions ─────────────────────────────────────
CREATE OR REPLACE FUNCTION ${s}.cms_list_group_sessions(
    p_group_id           TEXT,
    p_placement_provider TEXT DEFAULT NULL,
    p_placement_subject  TEXT DEFAULT NULL
) RETURNS TABLE (
    session_id         TEXT,
    orchestration_id   TEXT,
    title              TEXT,
    title_locked       BOOLEAN,
    state              TEXT,
    model              TEXT,
    reasoning_effort   TEXT,
    group_id           TEXT,
    short_summary      TEXT,
    summary_state      JSONB,
    summary_updated_at TIMESTAMPTZ,
    created_at         TIMESTAMPTZ,
    updated_at         TIMESTAMPTZ,
    last_active_at     TIMESTAMPTZ,
    deleted_at         TIMESTAMPTZ,
    current_iteration  INTEGER,
    last_error         TEXT,
    parent_session_id  TEXT,
    wait_reason        TEXT,
    is_system          BOOLEAN,
    agent_id           TEXT,
    splash             TEXT,
    owner_provider     TEXT,
    owner_subject      TEXT,
    owner_email        TEXT,
    owner_display_name TEXT,
    splash_mobile      TEXT,
    visibility         TEXT,
    root_session_id    TEXT
) AS $$
DECLARE
    -- Security round 5, finding 5: members are enumerated under the same rule as the group's count and a scoped page:
    -- each stored identity name's current registered visibility (transaction-local pilotswarm.identity_visibility, as
    -- cms_list_session_groups reads it), open, or private and the placement viewer's own row. A name in neither list is
    -- not listed. A caller that sets nothing (a writer before this version) keeps the stored-name rule alone.
    v_vis     JSONB  := NULLIF(current_setting('pilotswarm.identity_visibility', true), '')::jsonb;
    v_open    TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'open', '[]'::jsonb)));
    v_private TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'private', '[]'::jsonb)));
BEGIN
    RETURN QUERY
    SELECT * FROM ${s}.cms_list_sessions(p_placement_provider, p_placement_subject) sess
    WHERE EXISTS (
        SELECT 1
        FROM ${s}.user_session_group_placements usgp
        JOIN ${s}.users pu ON pu.user_id = usgp.user_id
        WHERE usgp.root_session_id = COALESCE(sess.root_session_id, sess.session_id)
          AND usgp.group_id = p_group_id
          AND pu.provider = BTRIM(p_placement_provider)
          AND pu.subject = BTRIM(p_placement_subject)
    )
    -- rows of another identity's tree are never listed (no placement viewer: none at all). A row is listed only with
    -- a canonical root that is a live root row under the same identity name: a managed tree, or the placement viewer's own
    -- owner-bound tree with a complete, matching binding. A row of an orphaned or malformed tree is never listed.
    AND EXISTS (
        SELECT 1 FROM ${s}.sessions ix
         WHERE ix.session_id = sess.session_id
           AND (
               (ix.identity_provider IS NULL AND EXISTS (
                    SELECT 1 FROM ${s}.sessions rr
                     WHERE rr.session_id = COALESCE(ix.root_session_id, ix.session_id)
                       AND rr.parent_session_id IS NULL AND rr.deleted_at IS NULL
                       AND COALESCE(rr.root_session_id, rr.session_id) = rr.session_id
                       AND rr.identity_provider IS NULL
                       AND rr.identity = ix.identity
                       AND rr.identity_binding = ix.identity_binding
               )
               AND (v_vis IS NULL OR ix.identity = ANY(v_open)
                    OR (ix.identity = ANY(v_private) AND EXISTS (
                        SELECT 1 FROM ${s}.session_owners so3
                          JOIN ${s}.users vu ON vu.user_id = so3.user_id
                         WHERE so3.session_id = sess.session_id
                           AND vu.provider = BTRIM(p_placement_provider)
                           AND vu.subject = BTRIM(p_placement_subject)))))
               OR COALESCE(ix.identity_provider = BTRIM(p_placement_provider)
                   AND ix.identity_subject = BTRIM(p_placement_subject)
                   AND EXISTS (
                       SELECT 1 FROM ${s}.sessions ru
                        WHERE ru.session_id = COALESCE(ix.root_session_id, ix.session_id)
                          AND ru.parent_session_id IS NULL AND ru.deleted_at IS NULL
                          AND COALESCE(ru.root_session_id, ru.session_id) = ru.session_id
                          AND ru.identity_provider IS NOT NULL
                          AND ru.identity_provider = ix.identity_provider
                          AND ru.identity_subject = ix.identity_subject
                          AND ru.identity = ix.identity
                          AND ru.identity_binding = ix.identity_binding
                   ), FALSE)
           )
    )
    ORDER BY sess.updated_at DESC, sess.session_id DESC;
END;
$$ LANGUAGE plpgsql;

-- ── cms_place_sessions_in_group ─────────────────────────────────
CREATE OR REPLACE FUNCTION ${s}.cms_place_sessions_in_group(
    p_provider    TEXT,
    p_subject     TEXT,
    p_is_admin    BOOLEAN,
    p_session_ids TEXT[],
    p_group_id    TEXT
) RETURNS TABLE (
    root_session_id TEXT,
    placed          BOOLEAN,
    reason          TEXT
) AS $$
-- The ON CONFLICT column list would otherwise be ambiguous against the
-- root_session_id OUT column; every other reference is table-qualified.
#variable_conflict use_column
DECLARE
    v_group_id TEXT := NULLIF(BTRIM(p_group_id), '');
    v_user BIGINT;
    v_id TEXT;
    v_root TEXT;
    v_is_system BOOLEAN;
    v_readable BOOLEAN;
    v_seen TEXT[] := ARRAY[]::TEXT[];
BEGIN
    v_user := ${s}.cms_register_user(p_provider, p_subject, NULL, NULL);

    IF v_group_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ${s}.session_group_owners go
        WHERE go.group_id = v_group_id AND go.user_id = v_user
    ) THEN
        RAISE EXCEPTION 'Session group % was not found or is not owned by the caller', v_group_id;
    END IF;

    FOREACH v_id IN ARRAY COALESCE(p_session_ids, ARRAY[]::TEXT[]) LOOP
        v_root := ${s}.cms_resolve_root_session(v_id);

        -- Unknown and unreadable ids must be indistinguishable: echo the INPUT
        -- id and dedupe on it, never on the resolved root — keying on the
        -- resolved root would leak the existence, id, and co-membership of a
        -- private foreign tree the caller cannot read.
        IF v_root IS NULL THEN
            IF array_position(v_seen, v_id) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_id;
            root_session_id := v_id; placed := FALSE; reason := 'not_found';
            RETURN NEXT;
            CONTINUE;
        END IF;

        -- an identity tree is readable only by its identity, admins included; any
        -- other caller gets the same not_found as an unknown id.
        SELECT r.is_system,
               CASE
                   WHEN r.identity_provider IS NULL THEN
                       (p_is_admin
                        OR EXISTS (
                            SELECT 1 FROM ${s}.session_owners so
                            WHERE so.session_id = r.session_id AND so.user_id = v_user
                        )
                        OR COALESCE(r.visibility, 'private') IN ('shared_read', 'shared_write')
                        OR EXISTS (
                            SELECT 1 FROM ${s}.session_shares sh
                            WHERE sh.session_id = r.session_id AND sh.user_id = v_user
                        ))
                   ELSE COALESCE(
                       r.identity_provider = BTRIM(p_provider)
                       AND r.identity_subject = BTRIM(p_subject),
                       FALSE)
               END
        INTO v_is_system, v_readable
        FROM ${s}.sessions r
        WHERE r.session_id = v_root AND r.deleted_at IS NULL;

        IF NOT FOUND THEN
            IF array_position(v_seen, v_id) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_id;
            root_session_id := v_id; placed := FALSE; reason := 'not_found';
            RETURN NEXT;
            CONTINUE;
        END IF;

        -- System trees are deployment-visible: their root id is not private, so
        -- reason='system' may key on the resolved root.
        IF v_is_system THEN
            IF array_position(v_seen, v_root) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_root;
            root_session_id := v_root; placed := FALSE; reason := 'system';
            RETURN NEXT;
            CONTINUE;
        END IF;

        IF NOT v_readable THEN
            IF array_position(v_seen, v_id) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_id;
            root_session_id := v_id; placed := FALSE; reason := 'not_found';
            RETURN NEXT;
            CONTINUE;
        END IF;

        IF array_position(v_seen, v_root) IS NOT NULL THEN
            CONTINUE;
        END IF;
        v_seen := v_seen || v_root;

        IF v_group_id IS NULL THEN
            DELETE FROM ${s}.user_session_group_placements p
            WHERE p.user_id = v_user AND p.root_session_id = v_root;
        ELSE
            INSERT INTO ${s}.user_session_group_placements (user_id, root_session_id, group_id)
            VALUES (v_user, v_root, v_group_id)
            ON CONFLICT (user_id, root_session_id) DO UPDATE
            SET group_id = EXCLUDED.group_id,
                updated_at = now();
        END IF;
        root_session_id := v_root; placed := TRUE; reason := NULL;
        RETURN NEXT;
    END LOOP;
END;
$$ LANGUAGE plpgsql;
`;
}
