/**
 * Migration 0115 — the owner-token broker store and the audit of calls made with an owner's token.
 *
 * Token rows belong to a live owner-bound tree: its root is pinned to the owner-token broker ('owner-token-broker') and
 * carries the owner pair the rows name.
 * - identity_token_requests: approval or renewal requests; no token.
 * - identity_token_handoffs: the portal's answer to one request; rows live at most 24 hours.
 * - identity_tokens: the encrypted access token per (tree, resource, owner).
 * - identity_token_generations / identity_token_owner_generations: per-tree and per-owner counters. Revoke, cancel and
 *   delete bump them, and a row from an older generation is refused. revoke_seq counts revokes; swept_seq is the last
 *   revoke the background sweep has finished.
 * - identity_token_waiting: a session whose sign-in request expired unanswered.
 * - identity_token_stop: the operator's emergency stop (one row, seeded not stopped). While stopped, no token is handed
 *   over, released or sent; generation moves on with every change and last_stop_generation keeps the last stop.
 * Triggers keep rows to live owner-bound trees under the bound owner. A request, handoff or token insert holds the tree's
 * generation row (cms_identity_token_lock_tree) and must carry the current generation and writer_epoch = 1. Request,
 * handoff, token and waiting rows are under forced row security: a connection sees or writes them only after it sets
 * pilotswarm.identity_epoch to this release's value. Soft-deleting an owner-bound root bumps its generation and removes
 * its rows; a hard delete cascades.
 *
 * identity_tool_calls: one audit row per tool call made with an owner's token, written before the call ('attempt') and
 * settled after it. No token, header, argument or result is stored. Forced row security: any login may insert; only the
 * owner named by pilotswarm.identity_audit_owner may read its rows or settle an 'attempt' row; nothing is deleted.
 *
 * Runs on every deployment after 0114. Both providers (postgres, horizondb) run it through CMS_MIGRATIONS.
 */
const SETTING = "pilotswarm.identity_epoch";
const OWNER_SETTING = "pilotswarm.identity_audit_owner";

export function identityTokenStoreMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const fenced = `${schema.replace(/"/g, '""').replace(/'/g, "''")}`;
    const owner = `(owner_provider || chr(1) || owner_subject) = current_setting('${OWNER_SETTING}', true)`;
    // Token rows are served only to connections that carry this release's epoch.
    const value = "'1'";
    const fencedTables = ["identity_token_requests", "identity_token_handoffs", "identity_tokens", "identity_token_waiting"];
    const policies = fencedTables.map((table) => `
ALTER TABLE ${s}.${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.${table} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS identity_token_release_fence ON ${s}.${table};
CREATE POLICY identity_token_release_fence ON ${s}.${table} FOR ALL
    USING (current_setting('${SETTING}', true) = ${value})
    WITH CHECK (current_setting('${SETTING}', true) = ${value});`).join("\n");
    return `
-- 1. The owner-token broker store.
CREATE TABLE IF NOT EXISTS ${s}.identity_token_requests (
    request_id       TEXT PRIMARY KEY,
    session_id       TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    root_session_id  TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    action           TEXT NOT NULL DEFAULT '',
    agent            TEXT NOT NULL DEFAULT '',
    kind             TEXT NOT NULL CHECK (kind IN ('approval', 'renewal')),
    status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at       TIMESTAMPTZ NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 0,
    context          JSONB,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    writer_epoch     SMALLINT
);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_root ON ${s}.identity_token_requests (root_session_id);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_expires ON ${s}.identity_token_requests (expires_at);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_owner_pending
    ON ${s}.identity_token_requests (owner_provider, owner_subject) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS ${s}.identity_token_handoffs (
    root_session_id  TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    request_id       TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('approved', 'denied')),
    envelope         JSONB,
    token_expires_at TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at       TIMESTAMPTZ NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 0,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    writer_epoch     SMALLINT,
    CONSTRAINT identity_token_handoffs_pkey PRIMARY KEY (request_id),
    CHECK ((status = 'approved' AND envelope IS NOT NULL AND token_expires_at IS NOT NULL)
        OR (status = 'denied' AND envelope IS NULL)),
    CONSTRAINT identity_token_handoffs_ttl_check CHECK (expires_at <= created_at + interval '24 hours')
);
CREATE INDEX IF NOT EXISTS idx_identity_token_handoffs_expires ON ${s}.identity_token_handoffs (expires_at);
CREATE INDEX IF NOT EXISTS idx_identity_token_handoffs_root ON ${s}.identity_token_handoffs (root_session_id);

CREATE TABLE IF NOT EXISTS ${s}.identity_tokens (
    root_session_id  TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    envelope         JSONB NOT NULL,
    expires_at       TIMESTAMPTZ NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at     TIMESTAMPTZ,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    generation       BIGINT NOT NULL DEFAULT 0,
    writer_epoch     SMALLINT,
    PRIMARY KEY (root_session_id, resource, owner_provider, owner_subject)
);
CREATE INDEX IF NOT EXISTS idx_identity_tokens_expires ON ${s}.identity_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_identity_tokens_owner ON ${s}.identity_tokens (owner_provider, owner_subject);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_generations (
    root_session_id TEXT PRIMARY KEY REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    generation      BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_owner_generations (
    owner_provider  TEXT NOT NULL,
    owner_subject   TEXT NOT NULL,
    generation      BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    revoke_seq      BIGINT NOT NULL DEFAULT 0 CHECK (revoke_seq >= 0),
    swept_seq       BIGINT NOT NULL DEFAULT 0 CHECK (swept_seq >= 0),
    revoked_at      TIMESTAMPTZ,
    swept_at        TIMESTAMPTZ,
    PRIMARY KEY (owner_provider, owner_subject)
);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_waiting (
    session_id       TEXT PRIMARY KEY,
    root_session_id  TEXT NOT NULL,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 0,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    waiting_since    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_identity_token_waiting_owner ON ${s}.identity_token_waiting (owner_provider, owner_subject);
CREATE INDEX IF NOT EXISTS idx_identity_token_waiting_root ON ${s}.identity_token_waiting (root_session_id);

-- Lock a tree's generation row (seeding generation 0 for an existing session) and answer the generation.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_lock_tree(p_root TEXT)
RETURNS BIGINT AS $$
DECLARE
    v_generation BIGINT;
BEGIN
    INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
        SELECT p_root, 0, now() WHERE EXISTS (SELECT 1 FROM ${s}.sessions WHERE session_id = p_root)
        ON CONFLICT (root_session_id) DO NOTHING;
    SELECT g.generation INTO v_generation FROM ${s}.identity_token_generations g WHERE g.root_session_id = p_root FOR UPDATE;
    RETURN COALESCE(v_generation, 0);
END;
$$ LANGUAGE plpgsql VOLATILE;

-- Rows exist only for a live owner-bound tree root pinned to the owner-token broker, under its owner pair; a request or flag names a session in the tree.
-- A request, handoff or token insert must come from a current writer and carry the tree's current generation.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_binding TEXT; v_provider TEXT; v_subject TEXT; v_root TEXT; v_deleted TIMESTAMPTZ;
    v_child_root TEXT; v_child_deleted TIMESTAMPTZ; v_generation BIGINT;
BEGIN
    -- First, before any lock: a token-row insert from a writer older than this migration is refused.
    -- Nested so that NEW.writer_epoch is never read on the waiting table, which has no such column.
    IF TG_OP = 'INSERT' AND TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_handoffs', 'identity_tokens') THEN
        IF NEW.writer_epoch IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_WRITER_OUTDATED: the token write for identity session tree % is from an older release', NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    SELECT x.identity_binding, x.identity_provider, x.identity_subject, x.root_session_id, x.deleted_at
      INTO v_binding, v_provider, v_subject, v_root, v_deleted
      FROM ${s}.sessions x WHERE x.session_id = NEW.root_session_id;
    IF NOT FOUND OR v_binding IS DISTINCT FROM 'owner-token-broker' OR v_provider IS NULL OR v_root IS DISTINCT FROM NEW.root_session_id OR v_deleted IS NOT NULL THEN
        RAISE EXCEPTION 'IDENTITY_TOKEN_NOT_IDENTITY_TREE: session % is not a live identity session tree', NEW.root_session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF NEW.owner_provider IS DISTINCT FROM v_provider OR NEW.owner_subject IS DISTINCT FROM v_subject THEN
        RAISE EXCEPTION 'IDENTITY_TOKEN_OWNER_MISMATCH: the owner does not match identity session tree %', NEW.root_session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_waiting') THEN
        SELECT COALESCE(c.root_session_id, c.session_id), c.deleted_at INTO v_child_root, v_child_deleted
          FROM ${s}.sessions c WHERE c.session_id = NEW.session_id;
        IF NOT FOUND OR v_child_root IS DISTINCT FROM NEW.root_session_id OR v_child_deleted IS NOT NULL THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_NOT_IDENTITY_TREE: session % is not in identity session tree %', NEW.session_id, NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    IF TG_OP = 'INSERT' AND TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_handoffs', 'identity_tokens') THEN
        v_generation := ${s}.cms_identity_token_lock_tree(NEW.root_session_id);
        IF NEW.generation IS DISTINCT FROM v_generation THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_STALE_GENERATION: the write for identity session tree % is from an older generation', NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_requests_guard ON ${s}.identity_token_requests;
CREATE TRIGGER cms_identity_token_requests_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_requests
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_token_handoffs_guard ON ${s}.identity_token_handoffs;
CREATE TRIGGER cms_identity_token_handoffs_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_handoffs
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_tokens_guard ON ${s}.identity_tokens;
CREATE TRIGGER cms_identity_tokens_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_tokens
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_token_waiting_guard ON ${s}.identity_token_waiting;
CREATE TRIGGER cms_identity_token_waiting_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_waiting
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();

-- Soft-deleting a tree root bumps its generation and removes every token row of the tree.
-- It runs with the release epoch, so any build's session delete clears the tree. The epoch is set in the body and
-- put back before it returns: a function-level SET clause on a custom setting needs a superuser or a parameter grant
-- when the function is created, which an application login does not have.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_on_delete()
RETURNS TRIGGER AS $$
DECLARE
    prior TEXT := current_setting('${SETTING}', true);
BEGIN
    PERFORM set_config('${SETTING}', ${value}, true);
    INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
        VALUES (NEW.session_id, 1, now())
        ON CONFLICT (root_session_id) DO UPDATE
            SET generation = ${s}.identity_token_generations.generation + 1, updated_at = now();
    DELETE FROM ${s}.identity_tokens WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_handoffs WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_requests WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_waiting WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    PERFORM set_config('${SETTING}', coalesce(prior, ''), true);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_rows_on_delete ON ${s}.sessions;
CREATE TRIGGER cms_identity_token_rows_on_delete
    AFTER UPDATE OF deleted_at ON ${s}.sessions
    FOR EACH ROW
    WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND NEW.identity_provider IS NOT NULL)
    EXECUTE FUNCTION ${s}.cms_identity_token_rows_on_delete();

-- Request, handoff, token and waiting rows are visible and writable only with the release epoch.
${policies}

-- Only a sweep that can see the token rows marks a revoke swept.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_sweep_fence()
RETURNS TRIGGER AS $$
BEGIN
    IF current_setting('${SETTING}', true) IS DISTINCT FROM '1'
       AND row_security_active(format('%I.%I', '${fenced}', 'identity_tokens')::regclass) THEN
        IF TG_OP = 'INSERT' THEN
            NEW.swept_seq := 0;
            NEW.swept_at := NULL;
        ELSE
            NEW.swept_seq := OLD.swept_seq;
            NEW.swept_at := OLD.swept_at;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_sweep_fence ON ${s}.identity_token_owner_generations;
CREATE TRIGGER cms_identity_token_sweep_fence
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_owner_generations
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_sweep_fence();

-- 2. The operator's emergency stop of owner tokens.
CREATE TABLE IF NOT EXISTS ${s}.identity_token_stop (
    id                   SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    stopped              BOOLEAN NOT NULL DEFAULT false,
    generation           BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    changed_by_provider  TEXT,
    changed_by_subject   TEXT,
    reason               TEXT CHECK (reason IS NULL OR char_length(reason) <= 200),
    changed_at           TIMESTAMPTZ,
    last_stop_generation BIGINT NOT NULL DEFAULT 0
);
INSERT INTO ${s}.identity_token_stop (id, stopped, generation) VALUES (1, false, 0)
    ON CONFLICT (id) DO NOTHING;

-- 3. The audit of every tool call made with an owner's token.
CREATE TABLE IF NOT EXISTS ${s}.identity_tool_calls (
    call_id              UUID PRIMARY KEY,
    owner_provider       TEXT,
    owner_subject        TEXT,
    root_session_id      TEXT,
    session_id           TEXT NOT NULL,
    run_id               TEXT,
    node_execution_id    TEXT,
    step                 INTEGER,
    tool                 TEXT NOT NULL,
    resource             TEXT NOT NULL,
    outcome              TEXT NOT NULL DEFAULT 'attempt',
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at             TIMESTAMPTZ,
    base_url             TEXT,
    CONSTRAINT identity_tool_calls_base_url_shape
        CHECK (base_url IS NULL OR (char_length(base_url) <= 512 AND position('?' in base_url) = 0 AND position('#' in base_url) = 0))
);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_session ON ${s}.identity_tool_calls (session_id);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_root ON ${s}.identity_tool_calls (root_session_id);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_run ON ${s}.identity_tool_calls (run_id);

ALTER TABLE ${s}.identity_tool_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.identity_tool_calls FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS identity_tool_calls_insert ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_insert ON ${s}.identity_tool_calls FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS identity_tool_calls_owner_read ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_owner_read ON ${s}.identity_tool_calls FOR SELECT USING (${owner});
DROP POLICY IF EXISTS identity_tool_calls_settle ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_settle ON ${s}.identity_tool_calls FOR UPDATE
    USING (outcome = 'attempt' AND ${owner})
    WITH CHECK (outcome <> 'attempt' AND ended_at IS NOT NULL AND ${owner});

CREATE OR REPLACE FUNCTION ${s}.cms_identity_tool_calls_settle_only()
RETURNS TRIGGER AS $$
BEGIN
    IF (NEW.call_id, NEW.owner_provider, NEW.owner_subject, NEW.root_session_id, NEW.session_id, NEW.run_id,
        NEW.node_execution_id, NEW.step, NEW.tool, NEW.resource, NEW.started_at, NEW.base_url)
       IS DISTINCT FROM
       (OLD.call_id, OLD.owner_provider, OLD.owner_subject, OLD.root_session_id, OLD.session_id, OLD.run_id,
        OLD.node_execution_id, OLD.step, OLD.tool, OLD.resource, OLD.started_at, OLD.base_url) THEN
        RAISE EXCEPTION 'identity_tool_calls: only outcome and ended_at change when a call is settled'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS identity_tool_calls_settle_only ON ${s}.identity_tool_calls;
CREATE TRIGGER identity_tool_calls_settle_only BEFORE UPDATE ON ${s}.identity_tool_calls
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_tool_calls_settle_only();
`;
}
