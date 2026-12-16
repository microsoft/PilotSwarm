/**
 * Migration 0111 — Durable signal endpoints, provider webhook connectors,
 * trusted bindings, approved session templates, atomic coalescing, durable
 * receipts/outbox, sliding-window rate limits, retention policy, and audit log.
 *
 * Design notes:
 * - Single clean migration (no follow-up patch migration).
 * - Uses `gen_random_uuid()` (RFC 4122 v4).
 * - Zero triggers on `session_events` (dispositions are recorded explicitly via
 *   `cms_webhook_record_disposition`, avoiding cross-subsystem lock coupling).
 * - Zero global advisory locks on ingress; sliding two-bucket rate limits avoid
 *   per-request DELETE churn and are pruned by `cms_webhook_retention_sweep`.
 * - Atomic `cms_webhook_claim_coalescing` pre-assigns a deterministic `session_id`
 *   under a row lock on `(binding_id, coalesce_key)` so creator retries are
 *   idempotent and followers defer without burning retry attempts.
 */
export function webhooksMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    return `
-- 0111_webhooks

SET LOCAL lock_timeout = '5s';

-- ── 1. Capability Signal Endpoints ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.signal_endpoints (
    endpoint_id        TEXT PRIMARY KEY,
    token_hash         TEXT NOT NULL UNIQUE,
    session_id         TEXT NOT NULL,
    signal_name        TEXT NOT NULL,
    label              TEXT,
    hmac_secret_ref    TEXT,
    wake               BOOLEAN NOT NULL DEFAULT FALSE,
    rate_limit_per_min INT NOT NULL DEFAULT 60,
    max_uses           INT,
    use_count          INT NOT NULL DEFAULT 0,
    created_by         JSONB NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at         TIMESTAMPTZ,
    revoked_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_signal_endpoints_session
    ON ${s}.signal_endpoints (session_id, created_at DESC);

-- ── 2. Provider Connectors (Admin-Owned) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_connectors (
    connector_id         TEXT PRIMARY KEY,
    provider             TEXT NOT NULL CHECK (provider IN ('github', 'ado')),
    name                 TEXT NOT NULL,
    enabled              BOOLEAN NOT NULL DEFAULT TRUE,
    auth_config          JSONB NOT NULL DEFAULT '{}'::jsonb,
    allowed_events       TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
    allow_user_bindings  BOOLEAN NOT NULL DEFAULT FALSE,
    allowed_repositories TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
    rate_limit_per_min   INT NOT NULL DEFAULT 120,
    revision             INT NOT NULL DEFAULT 1,
    created_by           JSONB NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at           TIMESTAMPTZ
);

-- ── 3. Approved Session Templates (Admin-Owned) ──────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_session_templates (
    template_id        TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    enabled            BOOLEAN NOT NULL DEFAULT TRUE,
    config             JSONB NOT NULL,
    revision           INT NOT NULL DEFAULT 1,
    created_by         JSONB NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at         TIMESTAMPTZ
);

-- ── 4. Trusted Event Bindings ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_bindings (
    binding_id         TEXT PRIMARY KEY,
    connector_id       TEXT NOT NULL REFERENCES ${s}.webhook_connectors(connector_id),
    name               TEXT NOT NULL,
    enabled            BOOLEAN NOT NULL DEFAULT TRUE,
    event_types        TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
    filters            JSONB NOT NULL DEFAULT '{}'::jsonb,
    action_kind        TEXT NOT NULL CHECK (action_kind IN ('create_session', 'raise_signal', 'enqueue_prompt')),
    action_config      JSONB NOT NULL DEFAULT '{}'::jsonb,
    coalescing_config  JSONB,
    rate_limit_per_min INT NOT NULL DEFAULT 60,
    owner_provider     TEXT NOT NULL,
    owner_subject      TEXT NOT NULL,
    owner_display      TEXT,
    owner_email        TEXT,
    created_by_admin   BOOLEAN NOT NULL DEFAULT FALSE,
    revision           INT NOT NULL DEFAULT 1,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_webhook_bindings_connector
    ON ${s}.webhook_bindings (connector_id)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_webhook_bindings_owner
    ON ${s}.webhook_bindings (owner_provider, owner_subject, created_at DESC);

-- ── 5. Delivery Deduplication Tombstones ─────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_deliveries (
    scope_key          TEXT NOT NULL,
    delivery_key       TEXT NOT NULL,
    first_receipt_id   TEXT NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    retain_until       TIMESTAMPTZ,
    PRIMARY KEY (scope_key, delivery_key)
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_retain
    ON ${s}.webhook_deliveries (retain_until)
    WHERE retain_until IS NOT NULL;

-- ── 6. Durable Receipts ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_receipts (
    receipt_id           TEXT PRIMARY KEY,
    source_kind          TEXT NOT NULL CHECK (source_kind IN ('signal_endpoint', 'connector')),
    provider             TEXT,
    connector_id         TEXT,
    binding_id           TEXT,
    endpoint_id          TEXT,
    delivery_id          TEXT,
    event_type           TEXT,
    action_kind          TEXT,
    status               TEXT NOT NULL,
    http_status          INT,
    error_code           TEXT,
    error_message        TEXT,
    session_id           TEXT,
    signal_id            TEXT,
    payload_ref          TEXT,
    coalesce_key         TEXT,
    replay_of_receipt_id TEXT,
    replay_expires_at    TIMESTAMPTZ,
    retain_until         TIMESTAMPTZ,
    owner                JSONB,
    summary              JSONB,
    timeline             JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_receipts_created
    ON ${s}.webhook_receipts (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_receipts_status
    ON ${s}.webhook_receipts (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_receipts_session
    ON ${s}.webhook_receipts (session_id, created_at DESC)
    WHERE session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_webhook_receipts_retain
    ON ${s}.webhook_receipts (retain_until)
    WHERE retain_until IS NOT NULL;

-- ── 7. Bounded Sanitized Payloads (Outbox + Replay) ──────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_payloads (
    receipt_id         TEXT PRIMARY KEY REFERENCES ${s}.webhook_receipts(receipt_id) ON DELETE CASCADE,
    payload_json       JSONB NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_payloads_expires
    ON ${s}.webhook_payloads (expires_at);

-- ── 8. Routing Outbox ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_outbox (
    outbox_id          BIGSERIAL PRIMARY KEY,
    receipt_id         TEXT NOT NULL UNIQUE REFERENCES ${s}.webhook_receipts(receipt_id) ON DELETE CASCADE,
    attempts           INT NOT NULL DEFAULT 0,
    max_attempts       INT NOT NULL DEFAULT 8,
    next_attempt_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_owner        TEXT,
    lease_expires_at   TIMESTAMPTZ,
    last_error         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_outbox_due
    ON ${s}.webhook_outbox (next_attempt_at ASC)
    WHERE lease_expires_at IS NULL;

-- ── 9. Atomic Coalescing Table (Pre-Assigned Session ID) ─────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_coalescing (
    binding_id         TEXT NOT NULL,
    coalesce_key       TEXT NOT NULL,
    session_id         TEXT NOT NULL,
    creator_receipt_id TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('creating', 'ready')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (binding_id, coalesce_key)
);

CREATE INDEX IF NOT EXISTS idx_webhook_coalescing_session
    ON ${s}.webhook_coalescing (session_id);

-- ── 10. Sliding-Window Rate Buckets ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_rate_windows (
    scope_key          TEXT NOT NULL,
    bucket_start       TIMESTAMPTZ NOT NULL,
    hit_count          INT NOT NULL DEFAULT 0,
    PRIMARY KEY (scope_key, bucket_start)
);

CREATE INDEX IF NOT EXISTS idx_webhook_rate_windows_bucket
    ON ${s}.webhook_rate_windows (bucket_start);

-- ── 11. Singleton Retention Policy ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_retention_policy (
    policy_id             INT PRIMARY KEY CHECK (policy_id = 1),
    terminal_receipt_days INT NOT NULL DEFAULT 30,
    replay_window_days    INT NOT NULL DEFAULT 30,
    dedupe_retention_days INT NOT NULL DEFAULT 90,
    sweep_batch_size      INT NOT NULL DEFAULT 1000,
    revision              INT NOT NULL DEFAULT 1,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by            JSONB
);

INSERT INTO ${s}.webhook_retention_policy (policy_id)
VALUES (1)
ON CONFLICT (policy_id) DO NOTHING;

-- ── 12. Audit Log ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.webhook_audit_log (
    audit_id           BIGSERIAL PRIMARY KEY,
    action             TEXT NOT NULL,
    resource_kind      TEXT NOT NULL,
    resource_id        TEXT NOT NULL,
    actor              JSONB,
    detail             JSONB,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_audit_created
    ON ${s}.webhook_audit_log (created_at DESC);

-- ── Stored Procedures ────────────────────────────────────────────────────

-- Sliding two-minute weighted rate limiter (no per-request DELETE, no global lock).
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_check_rate_limit(
    p_scope_key     TEXT,
    p_limit_per_min INT,
    p_now           TIMESTAMPTZ DEFAULT now()
) RETURNS BOOLEAN AS $$
DECLARE
    v_curr_bucket TIMESTAMPTZ := date_trunc('minute', p_now);
    v_prev_bucket TIMESTAMPTZ := v_curr_bucket - interval '1 minute';
    v_elapsed     DOUBLE PRECISION := EXTRACT(EPOCH FROM (p_now - v_curr_bucket)) / 60.0;
    v_prev_count  INT := 0;
    v_curr_count  INT := 0;
    v_weighted    DOUBLE PRECISION;
BEGIN
    IF p_limit_per_min IS NULL OR p_limit_per_min <= 0 THEN
        RETURN TRUE;
    END IF;

    INSERT INTO ${s}.webhook_rate_windows (scope_key, bucket_start, hit_count)
    VALUES (p_scope_key, v_curr_bucket, 0)
    ON CONFLICT (scope_key, bucket_start) DO NOTHING;

    SELECT hit_count INTO v_curr_count
    FROM ${s}.webhook_rate_windows
    WHERE scope_key = p_scope_key AND bucket_start = v_curr_bucket
    FOR UPDATE;

    SELECT COALESCE(hit_count, 0) INTO v_prev_count
    FROM ${s}.webhook_rate_windows
    WHERE scope_key = p_scope_key AND bucket_start = v_prev_bucket;

    v_weighted := (v_prev_count * GREATEST(0.0, 1.0 - v_elapsed)) + v_curr_count;
    IF v_weighted >= p_limit_per_min THEN
        RETURN FALSE;
    END IF;

    UPDATE ${s}.webhook_rate_windows
    SET hit_count = v_curr_count + 1
    WHERE scope_key = p_scope_key AND bucket_start = v_curr_bucket;

    RETURN TRUE;
END;
$$ LANGUAGE plpgsql;

-- Atomic delivery deduplication check/insert.
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_claim_delivery(
    p_scope_key    TEXT,
    p_delivery_key TEXT,
    p_receipt_id   TEXT,
    p_now          TIMESTAMPTZ DEFAULT now()
) RETURNS TABLE(claimed BOOLEAN, first_receipt_id TEXT) AS $$
DECLARE
    v_dedupe_days INT;
    v_existing    TEXT;
BEGIN
    SELECT dedupe_retention_days INTO v_dedupe_days
    FROM ${s}.webhook_retention_policy WHERE policy_id = 1;

    INSERT INTO ${s}.webhook_deliveries (scope_key, delivery_key, first_receipt_id, created_at, retain_until)
    VALUES (
        p_scope_key,
        p_delivery_key,
        p_receipt_id,
        p_now,
        CASE WHEN COALESCE(v_dedupe_days, 0) > 0 THEN p_now + make_interval(days => v_dedupe_days) ELSE NULL END
    )
    ON CONFLICT (scope_key, delivery_key) DO NOTHING;

    IF FOUND THEN
        RETURN QUERY SELECT TRUE, p_receipt_id;
        RETURN;
    END IF;

    SELECT d.first_receipt_id INTO v_existing
    FROM ${s}.webhook_deliveries d
    WHERE d.scope_key = p_scope_key AND d.delivery_key = p_delivery_key;

    RETURN QUERY SELECT FALSE, COALESCE(v_existing, p_receipt_id);
END;
$$ LANGUAGE plpgsql;

-- Lookup signal endpoint by token hash, distinguishing live vs exhausted (max_uses reached, not revoked/expired)
-- so Idempotency-Key retries on single-use endpoints can return 202 duplicate without creating a token oracle.
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_lookup_signal_endpoint(
    p_token_hash TEXT,
    p_now        TIMESTAMPTZ DEFAULT now()
) RETURNS TABLE(
    found              BOOLEAN,
    exhausted          BOOLEAN,
    endpoint_id        TEXT,
    session_id         TEXT,
    signal_name        TEXT,
    label              TEXT,
    hmac_secret_ref    TEXT,
    wake               BOOLEAN,
    rate_limit_per_min INT,
    created_by         JSONB
) AS $$
DECLARE
    v_row ${s}.signal_endpoints%ROWTYPE;
BEGIN
    SELECT * INTO v_row
    FROM ${s}.signal_endpoints
    WHERE token_hash = p_token_hash;

    IF NOT FOUND OR v_row.revoked_at IS NOT NULL OR (v_row.expires_at IS NOT NULL AND v_row.expires_at <= p_now) THEN
        RETURN QUERY SELECT FALSE, FALSE, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::BOOLEAN, NULL::INT, NULL::JSONB;
        RETURN;
    END IF;

    RETURN QUERY SELECT
        TRUE,
        (v_row.max_uses IS NOT NULL AND v_row.use_count >= v_row.max_uses),
        v_row.endpoint_id,
        v_row.session_id,
        v_row.signal_name,
        v_row.label,
        v_row.hmac_secret_ref,
        v_row.wake,
        v_row.rate_limit_per_min,
        v_row.created_by;
END;
$$ LANGUAGE plpgsql;

-- Read-only delivery dedupe probe (used for Idempotency-Key retry check on exhausted endpoints).
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_find_delivery(
    p_scope_key    TEXT,
    p_delivery_key TEXT
) RETURNS TEXT AS $$
DECLARE
    v_first TEXT;
BEGIN
    SELECT first_receipt_id INTO v_first
    FROM ${s}.webhook_deliveries
    WHERE scope_key = p_scope_key AND delivery_key = p_delivery_key;
    RETURN v_first;
END;
$$ LANGUAGE plpgsql;

-- Increment endpoint use_count after auth/body/rate-limit checks pass (atomic with max_uses check).
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_increment_endpoint_use(
    p_endpoint_id TEXT,
    p_now         TIMESTAMPTZ DEFAULT now()
) RETURNS BOOLEAN AS $$
BEGIN
    UPDATE ${s}.signal_endpoints
    SET use_count = use_count + 1
    WHERE endpoint_id = p_endpoint_id
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > p_now)
      AND (max_uses IS NULL OR use_count < max_uses);
    RETURN FOUND;
END;
$$ LANGUAGE plpgsql;

-- Claim due outbox items with FOR UPDATE SKIP LOCKED.
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_claim_outbox(
    p_worker_id     TEXT,
    p_limit         INT DEFAULT 10,
    p_lease_seconds INT DEFAULT 60,
    p_now           TIMESTAMPTZ DEFAULT now()
) RETURNS TABLE(
    outbox_id      BIGINT,
    receipt_id     TEXT,
    attempts       INT,
    max_attempts   INT,
    payload_json   JSONB
) AS $$
BEGIN
    RETURN QUERY
    WITH picked AS (
        SELECT o.outbox_id
        FROM ${s}.webhook_outbox o
        WHERE o.next_attempt_at <= p_now
          AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= p_now)
        ORDER BY o.next_attempt_at ASC, o.outbox_id ASC
        LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 100))
        FOR UPDATE SKIP LOCKED
    ),
    updated AS (
        UPDATE ${s}.webhook_outbox o
        SET attempts = o.attempts + 1,
            lease_owner = p_worker_id,
            lease_expires_at = p_now + make_interval(secs => GREATEST(5, COALESCE(p_lease_seconds, 60))),
            updated_at = p_now
        FROM picked
        WHERE o.outbox_id = picked.outbox_id
        RETURNING o.outbox_id, o.receipt_id, o.attempts, o.max_attempts
    )
    SELECT u.outbox_id, u.receipt_id, u.attempts, u.max_attempts, p.payload_json
    FROM updated u
    LEFT JOIN ${s}.webhook_payloads p ON p.receipt_id = u.receipt_id;
END;
$$ LANGUAGE plpgsql;

-- Atomic coalescing claim with pre-assigned session_id (no READ COMMITTED snapshot race,
-- no orphaned duplicate sessions, zero follower retry burn).
-- TLA+: docs/formal/session-signals/WebhookCoalescing.tla ClaimCoalescing
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_claim_coalescing(
    p_binding_id          TEXT,
    p_coalesce_key        TEXT,
    p_receipt_id          TEXT,
    p_proposed_session_id TEXT,
    p_now                 TIMESTAMPTZ DEFAULT now()
) RETURNS TABLE(
    outcome            TEXT,
    session_id         TEXT,
    creator_receipt_id TEXT
) AS $$
DECLARE
    v_row            ${s}.webhook_coalescing%ROWTYPE;
    v_sess_state     TEXT;
    v_sess_deleted   TIMESTAMPTZ;
    v_creator_active BOOLEAN;
    v_creator_status TEXT;
BEGIN
    INSERT INTO ${s}.webhook_coalescing (binding_id, coalesce_key, session_id, creator_receipt_id, status, created_at, updated_at)
    VALUES (p_binding_id, p_coalesce_key, p_proposed_session_id, p_receipt_id, 'creating', p_now, p_now)
    ON CONFLICT (binding_id, coalesce_key) DO NOTHING;

    SELECT * INTO v_row
    FROM ${s}.webhook_coalescing
    WHERE binding_id = p_binding_id AND coalesce_key = p_coalesce_key
    FOR UPDATE;

    -- Same receipt retrying its own creation path:
    -- if already marked 'ready', return 'creator_done' so the creator finishes
    -- its receipt cleanly without routing itself as a coalesced follower!
    IF v_row.creator_receipt_id = p_receipt_id THEN
        IF v_row.status = 'ready' THEN
            RETURN QUERY SELECT 'creator_done'::TEXT, v_row.session_id, v_row.creator_receipt_id;
        ELSE
            RETURN QUERY SELECT 'creator'::TEXT, v_row.session_id, v_row.creator_receipt_id;
        END IF;
        RETURN;
    END IF;

    -- Existing mapping is ready: verify the session is still live; if terminal/deleted, start fresh.
    IF v_row.status = 'ready' THEN
        SELECT sess.state, sess.deleted_at INTO v_sess_state, v_sess_deleted
        FROM ${s}.sessions sess
        WHERE sess.session_id = v_row.session_id;

        IF FOUND AND v_sess_deleted IS NULL AND v_sess_state NOT IN ('completed', 'failed', 'cancelled') THEN
            RETURN QUERY SELECT 'ready'::TEXT, v_row.session_id, v_row.creator_receipt_id;
            RETURN;
        END IF;

        -- Existing session ended or was deleted: atomically rotate coalescing row to a fresh creator.
        UPDATE ${s}.webhook_coalescing
        SET session_id = p_proposed_session_id,
            creator_receipt_id = p_receipt_id,
            status = 'creating',
            updated_at = p_now
        WHERE binding_id = p_binding_id AND coalesce_key = p_coalesce_key;

        RETURN QUERY SELECT 'creator'::TEXT, p_proposed_session_id, p_receipt_id;
        RETURN;
    END IF;

    -- Existing mapping is still 'creating' by another receipt: check if creator is still live in outbox.
    SELECT EXISTS(
        SELECT 1 FROM ${s}.webhook_outbox o WHERE o.receipt_id = v_row.creator_receipt_id
    ) INTO v_creator_active;

    IF v_creator_active THEN
        RETURN QUERY SELECT 'wait_creator'::TEXT, v_row.session_id, v_row.creator_receipt_id;
        RETURN;
    END IF;

    SELECT r.status INTO v_creator_status
    FROM ${s}.webhook_receipts r
    WHERE r.receipt_id = v_row.creator_receipt_id;

    -- Creator finished (queued/consumed) without flipping ready? Check if the session exists.
    SELECT sess.state, sess.deleted_at INTO v_sess_state, v_sess_deleted
    FROM ${s}.sessions sess
    WHERE sess.session_id = v_row.session_id;

    IF FOUND AND v_sess_deleted IS NULL AND v_sess_state NOT IN ('completed', 'failed', 'cancelled')
       AND v_creator_status IN ('queued', 'consumed')
    THEN
        UPDATE ${s}.webhook_coalescing
        SET status = 'ready', updated_at = p_now
        WHERE binding_id = p_binding_id AND coalesce_key = p_coalesce_key;
        RETURN QUERY SELECT 'ready'::TEXT, v_row.session_id, v_row.creator_receipt_id;
        RETURN;
    END IF;

    -- Creator failed/dead-lettered before completing kickoff: atomically take over.
    -- Reuse v_row.session_id if a pending session row already exists so zero sessions are orphaned;
    -- otherwise assign p_proposed_session_id.
    IF FOUND AND v_sess_deleted IS NULL AND v_sess_state NOT IN ('completed', 'failed', 'cancelled') THEN
        UPDATE ${s}.webhook_coalescing
        SET creator_receipt_id = p_receipt_id,
            status = 'creating',
            updated_at = p_now
        WHERE binding_id = p_binding_id AND coalesce_key = p_coalesce_key;
        RETURN QUERY SELECT 'takeover_creator'::TEXT, v_row.session_id, p_receipt_id;
        RETURN;
    END IF;

    UPDATE ${s}.webhook_coalescing
    SET session_id = p_proposed_session_id,
        creator_receipt_id = p_receipt_id,
        status = 'creating',
        updated_at = p_now
    WHERE binding_id = p_binding_id AND coalesce_key = p_coalesce_key;

    RETURN QUERY SELECT 'takeover_creator'::TEXT, p_proposed_session_id, p_receipt_id;
END;
$$ LANGUAGE plpgsql;

-- Mark a coalescing row ready (guarded by creator_receipt_id).
-- TLA+: docs/formal/session-signals/WebhookCoalescing.tla MarkCoalescingReady
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_mark_coalescing_ready(
    p_binding_id   TEXT,
    p_coalesce_key TEXT,
    p_receipt_id   TEXT,
    p_session_id   TEXT,
    p_now          TIMESTAMPTZ DEFAULT now()
) RETURNS BOOLEAN AS $$
BEGIN
    UPDATE ${s}.webhook_coalescing
    SET status = 'ready',
        session_id = p_session_id,
        updated_at = p_now
    WHERE binding_id = p_binding_id
      AND coalesce_key = p_coalesce_key
      AND creator_receipt_id = p_receipt_id;
    RETURN FOUND;
END;
$$ LANGUAGE plpgsql;

-- Transition a receipt status, append to timeline, stamp retention on terminal transitions.
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_transition_receipt(
    p_receipt_id    TEXT,
    p_status        TEXT,
    p_detail        TEXT DEFAULT NULL,
    p_error_code    TEXT DEFAULT NULL,
    p_error_message TEXT DEFAULT NULL,
    p_session_id    TEXT DEFAULT NULL,
    p_signal_id     TEXT DEFAULT NULL,
    p_http_status   INT DEFAULT NULL,
    p_now           TIMESTAMPTZ DEFAULT now()
) RETURNS VOID AS $$
DECLARE
    v_retain_days INT := 30;
    v_replay_days INT := 30;
    v_current     TEXT;
    v_is_retainable BOOLEAN := p_status IN (
        'queued', 'consumed', 'dropped', 'rejected', 'duplicate', 'unmatched',
        'rate_limited', 'disabled', 'expired', 'target_terminal', 'dead_lettered'
    );
    v_entry       JSONB;
BEGIN
    SELECT status INTO v_current
    FROM ${s}.webhook_receipts
    WHERE receipt_id = p_receipt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    -- Monotonic disposition guard: never regress consumed/dropped back to any non-terminal or retry state.
    IF v_current IN ('consumed', 'dropped') AND p_status IN ('routed', 'queued', 'routing_failed', 'dead_lettered') THEN
        RETURN;
    END IF;

    SELECT terminal_receipt_days, replay_window_days
    INTO v_retain_days, v_replay_days
    FROM ${s}.webhook_retention_policy WHERE policy_id = 1;

    v_entry := jsonb_strip_nulls(jsonb_build_object(
        'status', p_status,
        'at', to_char(p_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'detail', p_detail
    ));

    UPDATE ${s}.webhook_receipts
    SET status = p_status,
        http_status = COALESCE(p_http_status, http_status),
        error_code = COALESCE(p_error_code, error_code),
        error_message = COALESCE(p_error_message, error_message),
        session_id = COALESCE(p_session_id, session_id),
        signal_id = COALESCE(p_signal_id, signal_id),
        timeline = timeline || jsonb_build_array(v_entry),
        retain_until = CASE
            WHEN v_is_retainable THEN COALESCE(retain_until, p_now + make_interval(days => GREATEST(1, v_retain_days)))
            ELSE retain_until
        END,
        replay_expires_at = CASE
            WHEN p_status IN ('dead_lettered', 'routing_failed', 'target_terminal')
            THEN COALESCE(replay_expires_at, p_now + make_interval(days => GREATEST(1, v_replay_days)))
            ELSE replay_expires_at
        END,
        updated_at = p_now
    WHERE receipt_id = p_receipt_id;
END;
$$ LANGUAGE plpgsql;

-- Explicit disposition recording called from session-proxy after signal consumption/drop.
-- Verifies receipt.session_id matches p_session_id when supplied so callers cannot spoof.
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_record_disposition(
    p_receipt_id  TEXT,
    p_disposition TEXT,
    p_session_id  TEXT DEFAULT NULL,
    p_now         TIMESTAMPTZ DEFAULT now()
) RETURNS VOID AS $$
DECLARE
    v_current    TEXT;
    v_session_id TEXT;
BEGIN
    IF p_disposition NOT IN ('consumed', 'dropped') THEN
        RETURN;
    END IF;

    SELECT status, session_id INTO v_current, v_session_id
    FROM ${s}.webhook_receipts
    WHERE receipt_id = p_receipt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF p_session_id IS NOT NULL AND v_session_id IS NOT NULL AND v_session_id <> p_session_id THEN
        RETURN;
    END IF;

    IF v_current IN ('consumed', 'dropped') THEN
        RETURN;
    END IF;

    PERFORM ${s}.cms_webhook_transition_receipt(
        p_receipt_id,
        p_disposition,
        'signal ' || p_disposition || ' by session',
        NULL,
        NULL,
        p_session_id,
        NULL,
        NULL,
        p_now
    );

    -- Promptly expire stored payload once consumed/dropped (replay no longer needed).
    UPDATE ${s}.webhook_payloads
    SET expires_at = LEAST(expires_at, p_now)
    WHERE receipt_id = p_receipt_id;
END;
$$ LANGUAGE plpgsql;

-- Bounded retention sweep (independent of ingress; preserves active outbox work).
CREATE OR REPLACE FUNCTION ${s}.cms_webhook_retention_sweep(
    p_now TIMESTAMPTZ DEFAULT now()
) RETURNS TABLE(
    purged_payloads   INT,
    purged_receipts   INT,
    purged_rates      INT,
    purged_deliveries INT,
    purged_coalescing INT
) AS $$
DECLARE
    v_batch      INT := 500;
    v_payloads   INT := 0;
    v_receipts   INT := 0;
    v_rates      INT := 0;
    v_deliveries INT := 0;
    v_coalescing INT := 0;
BEGIN
    SELECT GREATEST(10, LEAST(COALESCE(sweep_batch_size, 500), 5000))
    INTO v_batch
    FROM ${s}.webhook_retention_policy WHERE policy_id = 1;

    -- 1. Expired payloads not attached to any active outbox row.
    WITH doomed AS (
        SELECT p.receipt_id
        FROM ${s}.webhook_payloads p
        WHERE p.expires_at <= p_now
          AND NOT EXISTS (SELECT 1 FROM ${s}.webhook_outbox o WHERE o.receipt_id = p.receipt_id)
        LIMIT v_batch
    )
    DELETE FROM ${s}.webhook_payloads p
    USING doomed d WHERE p.receipt_id = d.receipt_id;
    GET DIAGNOSTICS v_payloads = ROW_COUNT;

    -- 2. Expired terminal receipts with no active outbox row.
    WITH doomed AS (
        SELECT r.receipt_id
        FROM ${s}.webhook_receipts r
        WHERE r.retain_until IS NOT NULL
          AND r.retain_until <= p_now
          AND NOT EXISTS (SELECT 1 FROM ${s}.webhook_outbox o WHERE o.receipt_id = r.receipt_id)
        LIMIT v_batch
    )
    DELETE FROM ${s}.webhook_receipts r
    USING doomed d WHERE r.receipt_id = d.receipt_id;
    GET DIAGNOSTICS v_receipts = ROW_COUNT;

    -- 3. Rate buckets older than 5 minutes.
    WITH doomed AS (
        SELECT rw.scope_key, rw.bucket_start
        FROM ${s}.webhook_rate_windows rw
        WHERE rw.bucket_start < p_now - interval '5 minutes'
        LIMIT v_batch
    )
    DELETE FROM ${s}.webhook_rate_windows rw
    USING doomed d WHERE rw.scope_key = d.scope_key AND rw.bucket_start = d.bucket_start;
    GET DIAGNOSTICS v_rates = ROW_COUNT;

    -- 4. Expired delivery dedupe tombstones.
    WITH doomed AS (
        SELECT del.scope_key, del.delivery_key
        FROM ${s}.webhook_deliveries del
        WHERE del.retain_until IS NOT NULL AND del.retain_until <= p_now
        LIMIT v_batch
    )
    DELETE FROM ${s}.webhook_deliveries del
    USING doomed d WHERE del.scope_key = d.scope_key AND del.delivery_key = d.delivery_key;
    GET DIAGNOSTICS v_deliveries = ROW_COUNT;

    -- 5. Stale coalescing rows for revoked bindings or deleted/terminal sessions older than 7 days.
    WITH doomed AS (
        SELECT c.binding_id, c.coalesce_key
        FROM ${s}.webhook_coalescing c
        LEFT JOIN ${s}.webhook_bindings b ON b.binding_id = c.binding_id
        LEFT JOIN ${s}.sessions sess ON sess.session_id = c.session_id
        WHERE c.updated_at < p_now - interval '7 days'
          AND (
              b.binding_id IS NULL
              OR b.revoked_at IS NOT NULL
              OR sess.session_id IS NULL
              OR sess.deleted_at IS NOT NULL
              OR sess.state IN ('completed', 'failed', 'cancelled')
          )
        LIMIT v_batch
    )
    DELETE FROM ${s}.webhook_coalescing c
    USING doomed d WHERE c.binding_id = d.binding_id AND c.coalesce_key = d.coalesce_key;
    GET DIAGNOSTICS v_coalescing = ROW_COUNT;

    RETURN QUERY SELECT v_payloads, v_receipts, v_rates, v_deliveries, v_coalescing;
END;
$$ LANGUAGE plpgsql;

-- ── Control-Plane, Access, Outbox & Metrics Stored Procedures ────────────

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_audit(
    p_action        TEXT,
    p_resource_kind TEXT,
    p_resource_id   TEXT,
    p_actor         JSONB,
    p_detail        JSONB DEFAULT NULL
) RETURNS VOID AS $$
BEGIN
    INSERT INTO ${s}.webhook_audit_log (action, resource_kind, resource_id, actor, detail)
    VALUES (p_action, p_resource_kind, p_resource_id, p_actor, p_detail);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_session_target(
    p_session_id TEXT
) RETURNS TABLE(
    exists_row     BOOLEAN,
    deleted        BOOLEAN,
    is_system      BOOLEAN,
    session_kind   TEXT,
    state          TEXT,
    visibility     TEXT,
    owner_provider TEXT,
    owner_subject  TEXT
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        TRUE,
        (sess.deleted_at IS NOT NULL),
        COALESCE(sess.is_system, FALSE),
        sess.session_kind,
        sess.state,
        COALESCE(sess.visibility, 'private'),
        u.provider,
        u.subject
    FROM ${s}.sessions sess
    LEFT JOIN ${s}.session_owners so ON so.session_id = sess.session_id
    LEFT JOIN ${s}.users u ON u.user_id = so.user_id
    WHERE sess.session_id = p_session_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_check_session_write_access(
    p_session_id TEXT,
    p_provider   TEXT,
    p_subject    TEXT
) RETURNS BOOLEAN AS $$
DECLARE
    v_sess RECORD;
    v_acc  RECORD;
BEGIN
    SELECT sess.deleted_at, sess.is_system, sess.session_kind
    INTO v_sess
    FROM ${s}.sessions sess
    WHERE sess.session_id = p_session_id;

    IF NOT FOUND OR v_sess.deleted_at IS NOT NULL OR COALESCE(v_sess.is_system, FALSE) OR v_sess.session_kind = 'workflow' THEN
        RETURN FALSE;
    END IF;

    -- Delegate to canonical root-resolved access snapshot (visibility, owner, shares, and
    -- soft-deleted root checks all live at the root session).
    SELECT * INTO v_acc
    FROM ${s}.cms_get_session_access(p_session_id, p_provider, p_subject);

    IF NOT FOUND OR COALESCE(v_acc.is_system, FALSE) THEN
        RETURN FALSE;
    END IF;

    -- Self-minted signal endpoint on an unowned session (local/direct SDK or auth-disabled).
    IF v_acc.owner_provider IS NULL AND p_provider = 'session' AND p_subject = p_session_id THEN
        RETURN TRUE;
    END IF;

    RETURN COALESCE(v_acc.viewer_is_owner, FALSE)
        OR v_acc.visibility = 'shared_write'
        OR v_acc.viewer_share_access = 'write';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_is_user_admin(
    p_provider TEXT,
    p_subject  TEXT
) RETURNS BOOLEAN AS $$
DECLARE
    v_role TEXT;
BEGIN
    SELECT r.role INTO v_role
    FROM ${s}.cms_get_user_role(p_provider, p_subject) r;
    RETURN v_role IN ('admin', 'anonymous');
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_create_signal_endpoint(
    p_endpoint_id        TEXT,
    p_token_hash         TEXT,
    p_session_id         TEXT,
    p_signal_name        TEXT,
    p_label              TEXT,
    p_hmac_secret_ref    TEXT,
    p_wake               BOOLEAN,
    p_rate_limit_per_min INT,
    p_max_uses           INT,
    p_created_by         JSONB,
    p_expires_at         TIMESTAMPTZ
) RETURNS SETOF ${s}.signal_endpoints AS $$
BEGIN
    RETURN QUERY
    INSERT INTO ${s}.signal_endpoints (
        endpoint_id, token_hash, session_id, signal_name, label,
        hmac_secret_ref, wake, rate_limit_per_min, max_uses, created_by, expires_at
    ) VALUES (
        p_endpoint_id, p_token_hash, p_session_id, p_signal_name, p_label,
        p_hmac_secret_ref, p_wake, p_rate_limit_per_min, p_max_uses, p_created_by, p_expires_at
    ) RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_list_signal_endpoints(
    p_session_id TEXT
) RETURNS SETOF ${s}.signal_endpoints AS $$
BEGIN
    RETURN QUERY
    SELECT * FROM ${s}.signal_endpoints
    WHERE session_id = p_session_id
    ORDER BY created_at DESC LIMIT 200;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_signal_endpoint(
    p_endpoint_id TEXT
) RETURNS SETOF ${s}.signal_endpoints AS $$
BEGIN
    RETURN QUERY SELECT * FROM ${s}.signal_endpoints WHERE endpoint_id = p_endpoint_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_revoke_signal_endpoint(
    p_endpoint_id TEXT
) RETURNS SETOF ${s}.signal_endpoints AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.signal_endpoints
    SET revoked_at = COALESCE(revoked_at, now())
    WHERE endpoint_id = p_endpoint_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_create_connector(
    p_connector_id         TEXT,
    p_provider             TEXT,
    p_name                 TEXT,
    p_enabled              BOOLEAN,
    p_auth_config          JSONB,
    p_allowed_events       TEXT[],
    p_allow_user_bindings  BOOLEAN,
    p_allowed_repositories TEXT[],
    p_rate_limit_per_min   INT,
    p_created_by           JSONB
) RETURNS SETOF ${s}.webhook_connectors AS $$
BEGIN
    RETURN QUERY
    INSERT INTO ${s}.webhook_connectors (
        connector_id, provider, name, enabled, auth_config, allowed_events,
        allow_user_bindings, allowed_repositories, rate_limit_per_min, created_by
    ) VALUES (
        p_connector_id, p_provider, p_name, p_enabled, p_auth_config, p_allowed_events,
        p_allow_user_bindings, p_allowed_repositories, p_rate_limit_per_min, p_created_by
    ) RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_list_connectors(
    p_is_admin BOOLEAN
) RETURNS SETOF ${s}.webhook_connectors AS $$
BEGIN
    IF p_is_admin THEN
        RETURN QUERY SELECT * FROM ${s}.webhook_connectors ORDER BY created_at DESC LIMIT 200;
    ELSE
        RETURN QUERY SELECT * FROM ${s}.webhook_connectors
        WHERE revoked_at IS NULL AND enabled = TRUE AND allow_user_bindings = TRUE
        ORDER BY created_at DESC LIMIT 200;
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_connector(
    p_connector_id TEXT
) RETURNS SETOF ${s}.webhook_connectors AS $$
BEGIN
    RETURN QUERY SELECT * FROM ${s}.webhook_connectors WHERE connector_id = p_connector_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_update_connector(
    p_connector_id         TEXT,
    p_name                 TEXT,
    p_enabled              BOOLEAN,
    p_auth_config          JSONB,
    p_allowed_events       TEXT[],
    p_allow_user_bindings  BOOLEAN,
    p_allowed_repositories TEXT[],
    p_rate_limit_per_min   INT,
    p_expected_revision    INT
) RETURNS SETOF ${s}.webhook_connectors AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.webhook_connectors
    SET name = p_name, enabled = p_enabled, auth_config = p_auth_config, allowed_events = p_allowed_events,
        allow_user_bindings = p_allow_user_bindings, allowed_repositories = p_allowed_repositories,
        rate_limit_per_min = p_rate_limit_per_min, revision = revision + 1, updated_at = now()
    WHERE connector_id = p_connector_id AND revision = p_expected_revision
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_revoke_connector(
    p_connector_id TEXT
) RETURNS SETOF ${s}.webhook_connectors AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.webhook_connectors
    SET enabled = FALSE, revoked_at = COALESCE(revoked_at, now()), revision = revision + 1, updated_at = now()
    WHERE connector_id = p_connector_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_create_template(
    p_template_id TEXT,
    p_name        TEXT,
    p_enabled     BOOLEAN,
    p_config      JSONB,
    p_created_by  JSONB
) RETURNS SETOF ${s}.webhook_session_templates AS $$
BEGIN
    RETURN QUERY
    INSERT INTO ${s}.webhook_session_templates (template_id, name, enabled, config, created_by)
    VALUES (p_template_id, p_name, p_enabled, p_config, p_created_by)
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_list_templates(
    p_is_admin BOOLEAN
) RETURNS SETOF ${s}.webhook_session_templates AS $$
BEGIN
    IF p_is_admin THEN
        RETURN QUERY SELECT * FROM ${s}.webhook_session_templates ORDER BY created_at DESC LIMIT 200;
    ELSE
        RETURN QUERY SELECT * FROM ${s}.webhook_session_templates
        WHERE revoked_at IS NULL AND enabled = TRUE
        ORDER BY created_at DESC LIMIT 200;
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_template(
    p_template_id TEXT
) RETURNS SETOF ${s}.webhook_session_templates AS $$
BEGIN
    RETURN QUERY SELECT * FROM ${s}.webhook_session_templates WHERE template_id = p_template_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_update_template(
    p_template_id       TEXT,
    p_name              TEXT,
    p_enabled           BOOLEAN,
    p_config            JSONB,
    p_expected_revision INT
) RETURNS SETOF ${s}.webhook_session_templates AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.webhook_session_templates
    SET name = p_name, enabled = p_enabled, config = p_config, revision = revision + 1, updated_at = now()
    WHERE template_id = p_template_id AND revision = p_expected_revision
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_revoke_template(
    p_template_id TEXT
) RETURNS SETOF ${s}.webhook_session_templates AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.webhook_session_templates
    SET enabled = FALSE, revoked_at = COALESCE(revoked_at, now()), revision = revision + 1, updated_at = now()
    WHERE template_id = p_template_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_count_active_bindings(
    p_connector_id TEXT
) RETURNS INT AS $$
DECLARE
    v_cnt INT;
BEGIN
    SELECT count(*)::int INTO v_cnt
    FROM ${s}.webhook_bindings
    WHERE connector_id = p_connector_id AND revoked_at IS NULL;
    RETURN COALESCE(v_cnt, 0);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_create_binding(
    p_binding_id         TEXT,
    p_connector_id       TEXT,
    p_name               TEXT,
    p_enabled            BOOLEAN,
    p_event_types        TEXT[],
    p_filters            JSONB,
    p_action_kind        TEXT,
    p_action_config      JSONB,
    p_coalescing_config  JSONB,
    p_rate_limit_per_min INT,
    p_owner_provider     TEXT,
    p_owner_subject      TEXT,
    p_owner_display      TEXT,
    p_owner_email        TEXT,
    p_created_by_admin   BOOLEAN
) RETURNS SETOF ${s}.webhook_bindings AS $$
BEGIN
    RETURN QUERY
    INSERT INTO ${s}.webhook_bindings (
        binding_id, connector_id, name, enabled, event_types, filters,
        action_kind, action_config, coalescing_config, rate_limit_per_min,
        owner_provider, owner_subject, owner_display, owner_email, created_by_admin
    ) VALUES (
        p_binding_id, p_connector_id, p_name, p_enabled, p_event_types, p_filters,
        p_action_kind, p_action_config, p_coalescing_config, p_rate_limit_per_min,
        p_owner_provider, p_owner_subject, p_owner_display, p_owner_email, p_created_by_admin
    ) RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_list_bindings(
    p_is_admin     BOOLEAN,
    p_provider     TEXT,
    p_subject      TEXT,
    p_connector_id TEXT DEFAULT NULL
) RETURNS SETOF ${s}.webhook_bindings AS $$
BEGIN
    RETURN QUERY
    SELECT * FROM ${s}.webhook_bindings
    WHERE (p_is_admin OR (owner_provider = p_provider AND owner_subject = p_subject))
      AND (p_connector_id IS NULL OR connector_id = p_connector_id)
    ORDER BY created_at DESC LIMIT 200;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_list_active_bindings(
    p_connector_id TEXT
) RETURNS SETOF ${s}.webhook_bindings AS $$
BEGIN
    RETURN QUERY
    SELECT * FROM ${s}.webhook_bindings
    WHERE connector_id = p_connector_id AND enabled = TRUE AND revoked_at IS NULL
    ORDER BY created_at ASC;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_binding(
    p_binding_id TEXT
) RETURNS SETOF ${s}.webhook_bindings AS $$
BEGIN
    RETURN QUERY SELECT * FROM ${s}.webhook_bindings WHERE binding_id = p_binding_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_update_binding(
    p_binding_id         TEXT,
    p_name               TEXT,
    p_enabled            BOOLEAN,
    p_event_types        TEXT[],
    p_filters            JSONB,
    p_action_config      JSONB,
    p_coalescing_config  JSONB,
    p_rate_limit_per_min INT,
    p_expected_revision  INT
) RETURNS SETOF ${s}.webhook_bindings AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.webhook_bindings
    SET name = p_name, enabled = p_enabled, event_types = p_event_types, filters = p_filters,
        action_config = p_action_config, coalescing_config = p_coalescing_config,
        rate_limit_per_min = p_rate_limit_per_min, revision = revision + 1, updated_at = now()
    WHERE binding_id = p_binding_id AND revision = p_expected_revision
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_revoke_binding(
    p_binding_id TEXT
) RETURNS SETOF ${s}.webhook_bindings AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.webhook_bindings
    SET enabled = FALSE, revoked_at = COALESCE(revoked_at, now()), revision = revision + 1, updated_at = now()
    WHERE binding_id = p_binding_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_count_outbox_depth(
    p_cap INT
) RETURNS INT AS $$
DECLARE
    v_cnt INT;
BEGIN
    SELECT count(*)::int INTO v_cnt FROM (SELECT 1 FROM ${s}.webhook_outbox LIMIT p_cap) sub;
    RETURN COALESCE(v_cnt, 0);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_create_receipt_atomic(
    p_receipt_id            TEXT,
    p_source_kind           TEXT,
    p_provider              TEXT,
    p_connector_id          TEXT,
    p_binding_id            TEXT,
    p_endpoint_id           TEXT,
    p_delivery_id           TEXT,
    p_event_type            TEXT,
    p_action_kind           TEXT,
    p_status                TEXT,
    p_http_status           INT,
    p_error_code            TEXT,
    p_error_message         TEXT,
    p_session_id            TEXT,
    p_signal_id             TEXT,
    p_payload_ref           TEXT,
    p_coalesce_key          TEXT,
    p_replay_of_receipt_id  TEXT,
    p_owner                 JSONB,
    p_summary               JSONB,
    p_timeline              JSONB,
    p_payload_for_outbox    JSONB,
    p_enqueue_outbox        BOOLEAN,
    p_max_attempts          INT,
    p_claim_scope_key       TEXT DEFAULT NULL,
    p_claim_delivery_key    TEXT DEFAULT NULL,
    p_increment_endpoint_id TEXT DEFAULT NULL,
    p_now                   TIMESTAMPTZ DEFAULT now()
) RETURNS JSONB AS $$
DECLARE
    v_retain_days   INT := 30;
    v_replay_days   INT := 30;
    v_claimed       BOOLEAN;
    v_first_id      TEXT;
    v_inc_ok        BOOLEAN;
    v_is_retainable BOOLEAN;
    v_retain_until  TIMESTAMPTZ;
    v_payload_exp   TIMESTAMPTZ;
    v_row           ${s}.webhook_receipts%ROWTYPE;
BEGIN
    SELECT terminal_receipt_days, replay_window_days
    INTO v_retain_days, v_replay_days
    FROM ${s}.webhook_retention_policy WHERE policy_id = 1;

    IF p_claim_scope_key IS NOT NULL AND p_claim_delivery_key IS NOT NULL THEN
        SELECT c.claimed, c.first_receipt_id INTO v_claimed, v_first_id
        FROM ${s}.cms_webhook_claim_delivery(p_claim_scope_key, p_claim_delivery_key, p_receipt_id, p_now) c;

        IF NOT v_claimed THEN
            INSERT INTO ${s}.webhook_receipts (
                receipt_id, source_kind, provider, connector_id, binding_id, endpoint_id,
                delivery_id, event_type, action_kind, status, http_status, session_id,
                signal_id, retain_until, owner, summary, timeline, created_at, updated_at
            ) VALUES (
                p_receipt_id, p_source_kind, p_provider, p_connector_id, p_binding_id, p_endpoint_id,
                p_delivery_id, p_event_type, p_action_kind, 'duplicate', 202, p_session_id,
                p_signal_id, p_now + make_interval(days => GREATEST(1, COALESCE(v_retain_days, 30))),
                p_owner, p_summary,
                jsonb_build_array(jsonb_build_object(
                    'status', 'duplicate',
                    'at', to_char(p_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    'detail', 'duplicate of ' || COALESCE(v_first_id, p_receipt_id)
                )),
                p_now, p_now
            ) RETURNING * INTO v_row;

            RETURN jsonb_build_object(
                'duplicate', TRUE,
                'firstReceiptId', COALESCE(v_first_id, p_receipt_id),
                'endpointExhausted', FALSE,
                'receipt', to_jsonb(v_row)
            );
        END IF;
    END IF;

    IF p_increment_endpoint_id IS NOT NULL THEN
        SELECT ${s}.cms_webhook_increment_endpoint_use(p_increment_endpoint_id, p_now) INTO v_inc_ok;
        IF NOT COALESCE(v_inc_ok, FALSE) THEN
            -- Delete any delivery claim just written in this statement if endpoint exhausted concurrently.
            IF p_claim_scope_key IS NOT NULL AND p_claim_delivery_key IS NOT NULL THEN
                DELETE FROM ${s}.webhook_deliveries
                WHERE scope_key = p_claim_scope_key AND delivery_key = p_claim_delivery_key AND first_receipt_id = p_receipt_id;
            END IF;
            RETURN jsonb_build_object('duplicate', FALSE, 'endpointExhausted', TRUE, 'receipt', NULL);
        END IF;
    END IF;

    v_is_retainable := p_status IN (
        'queued', 'consumed', 'dropped', 'rejected', 'duplicate', 'unmatched',
        'rate_limited', 'disabled', 'expired', 'target_terminal', 'dead_lettered'
    );
    v_retain_until := CASE WHEN v_is_retainable THEN p_now + make_interval(days => GREATEST(1, COALESCE(v_retain_days, 30))) ELSE NULL END;
    v_payload_exp := p_now + make_interval(days => GREATEST(1, COALESCE(v_replay_days, 30)));

    INSERT INTO ${s}.webhook_receipts (
        receipt_id, source_kind, provider, connector_id, binding_id, endpoint_id,
        delivery_id, event_type, action_kind, status, http_status, error_code,
        error_message, session_id, signal_id, payload_ref, coalesce_key,
        replay_of_receipt_id, retain_until, owner, summary, timeline, created_at, updated_at
    ) VALUES (
        p_receipt_id, p_source_kind, p_provider, p_connector_id, p_binding_id, p_endpoint_id,
        p_delivery_id, p_event_type, p_action_kind, p_status, p_http_status, p_error_code,
        p_error_message, p_session_id, p_signal_id, p_payload_ref, p_coalesce_key,
        p_replay_of_receipt_id, v_retain_until, p_owner, p_summary, p_timeline, p_now, p_now
    ) RETURNING * INTO v_row;

    IF p_payload_for_outbox IS NOT NULL THEN
        INSERT INTO ${s}.webhook_payloads (receipt_id, payload_json, expires_at, created_at)
        VALUES (p_receipt_id, p_payload_for_outbox, v_payload_exp, p_now);
    END IF;

    IF COALESCE(p_enqueue_outbox, FALSE) THEN
        INSERT INTO ${s}.webhook_outbox (receipt_id, max_attempts, next_attempt_at, created_at, updated_at)
        VALUES (p_receipt_id, COALESCE(p_max_attempts, 8), p_now, p_now, p_now);
    END IF;

    RETURN jsonb_build_object(
        'duplicate', FALSE,
        'endpointExhausted', FALSE,
        'receipt', to_jsonb(v_row)
    );
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_finish_outbox_success(
    p_outbox_id     BIGINT,
    p_receipt_id    TEXT,
    p_status        TEXT,
    p_detail        TEXT DEFAULT NULL,
    p_error_code    TEXT DEFAULT NULL,
    p_error_message TEXT DEFAULT NULL,
    p_session_id    TEXT DEFAULT NULL,
    p_signal_id     TEXT DEFAULT NULL,
    p_now           TIMESTAMPTZ DEFAULT now()
) RETURNS VOID AS $$
BEGIN
    PERFORM ${s}.cms_webhook_transition_receipt(
        p_receipt_id, p_status, p_detail, p_error_code, p_error_message, p_session_id, p_signal_id, NULL, p_now
    );
    DELETE FROM ${s}.webhook_outbox WHERE outbox_id = p_outbox_id;
    IF p_status IN ('consumed', 'disabled', 'unmatched') THEN
        UPDATE ${s}.webhook_payloads SET expires_at = LEAST(expires_at, p_now) WHERE receipt_id = p_receipt_id;
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_defer_outbox_no_burn(
    p_outbox_id     BIGINT,
    p_delay_seconds INT DEFAULT 2,
    p_note          TEXT DEFAULT NULL,
    p_now           TIMESTAMPTZ DEFAULT now()
) RETURNS VOID AS $$
BEGIN
    UPDATE ${s}.webhook_outbox
    SET attempts = GREATEST(0, attempts - 1),
        lease_owner = NULL,
        lease_expires_at = NULL,
        next_attempt_at = p_now + make_interval(secs => GREATEST(1, LEAST(COALESCE(p_delay_seconds, 2), 30))),
        last_error = COALESCE(p_note, last_error),
        updated_at = p_now
    WHERE outbox_id = p_outbox_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_fail_outbox(
    p_outbox_id       BIGINT,
    p_receipt_id      TEXT,
    p_attempts        INT,
    p_max_attempts    INT,
    p_error_code      TEXT,
    p_error_message   TEXT,
    p_retryable       BOOLEAN,
    p_terminal_status TEXT DEFAULT NULL,
    p_now             TIMESTAMPTZ DEFAULT now()
) RETURNS TEXT AS $$
DECLARE
    v_attempts    INT := GREATEST(1, COALESCE(p_attempts, 1));
    v_dead_letter BOOLEAN := (NOT COALESCE(p_retryable, TRUE)) OR (v_attempts >= GREATEST(1, COALESCE(p_max_attempts, 8)));
    v_status      TEXT := CASE WHEN v_dead_letter THEN COALESCE(p_terminal_status, 'dead_lettered') ELSE 'routing_failed' END;
    v_backoff_sec INT := LEAST(300, GREATEST(2, power(2, LEAST(v_attempts, 9))::int));
BEGIN
    PERFORM ${s}.cms_webhook_transition_receipt(
        p_receipt_id,
        v_status,
        CASE WHEN v_dead_letter
            THEN 'routing ended after ' || v_attempts || ' attempt(s): ' || p_error_code
            ELSE 'attempt ' || v_attempts || '/' || p_max_attempts || ' failed: ' || p_error_code
        END,
        p_error_code,
        left(COALESCE(p_error_message, ''), 512),
        NULL, NULL, NULL, p_now
    );

    IF v_dead_letter THEN
        DELETE FROM ${s}.webhook_outbox WHERE outbox_id = p_outbox_id;
    ELSE
        UPDATE ${s}.webhook_outbox
        SET lease_owner = NULL,
            lease_expires_at = NULL,
            next_attempt_at = p_now + make_interval(secs => v_backoff_sec),
            last_error = p_error_code || ': ' || left(COALESCE(p_error_message, ''), 400),
            updated_at = p_now
        WHERE outbox_id = p_outbox_id;
    END IF;
    RETURN v_status;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_count_live_sessions_for_binding(
    p_binding_id         TEXT,
    p_exclude_session_id TEXT DEFAULT NULL
) RETURNS INT AS $$
DECLARE
    v_cnt INT;
BEGIN
    SELECT count(DISTINCT r.session_id)::int INTO v_cnt
    FROM ${s}.webhook_receipts r
    JOIN ${s}.sessions sess ON sess.session_id = r.session_id
    WHERE r.binding_id = p_binding_id
      AND r.action_kind = 'create_session'
      AND r.session_id IS NOT NULL
      AND (p_exclude_session_id IS NULL OR r.session_id <> p_exclude_session_id)
      AND sess.deleted_at IS NULL
      AND sess.state NOT IN ('completed', 'failed', 'cancelled');
    RETURN COALESCE(v_cnt, 0);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_receipt(
    p_receipt_id TEXT
) RETURNS SETOF ${s}.webhook_receipts AS $$
BEGIN
    RETURN QUERY SELECT * FROM ${s}.webhook_receipts WHERE receipt_id = p_receipt_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_list_receipts(
    p_is_admin     BOOLEAN,
    p_provider     TEXT,
    p_subject      TEXT,
    p_status       TEXT DEFAULT NULL,
    p_connector_id TEXT DEFAULT NULL,
    p_binding_id   TEXT DEFAULT NULL,
    p_endpoint_id  TEXT DEFAULT NULL,
    p_session_id   TEXT DEFAULT NULL,
    p_limit        INT DEFAULT 50
) RETURNS SETOF ${s}.webhook_receipts AS $$
BEGIN
    RETURN QUERY
    SELECT * FROM ${s}.webhook_receipts
    WHERE (p_is_admin OR (owner->>'provider' = p_provider AND owner->>'subject' = p_subject))
      AND (p_status IS NULL OR status = p_status)
      AND (p_connector_id IS NULL OR connector_id = p_connector_id)
      AND (p_binding_id IS NULL OR binding_id = p_binding_id)
      AND (p_endpoint_id IS NULL OR endpoint_id = p_endpoint_id)
      AND (p_session_id IS NULL OR session_id = p_session_id)
    ORDER BY created_at DESC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_has_active_outbox(
    p_receipt_id TEXT
) RETURNS BOOLEAN AS $$
BEGIN
    RETURN EXISTS(SELECT 1 FROM ${s}.webhook_outbox WHERE receipt_id = p_receipt_id);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_payload(
    p_receipt_id TEXT
) RETURNS TABLE(payload_json JSONB, expires_at TIMESTAMPTZ) AS $$
BEGIN
    RETURN QUERY SELECT p.payload_json, p.expires_at FROM ${s}.webhook_payloads p WHERE p.receipt_id = p_receipt_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_retention_policy()
RETURNS SETOF ${s}.webhook_retention_policy AS $$
BEGIN
    RETURN QUERY SELECT * FROM ${s}.webhook_retention_policy WHERE policy_id = 1;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_update_retention_policy(
    p_terminal_receipt_days INT,
    p_replay_window_days    INT,
    p_dedupe_retention_days INT,
    p_sweep_batch_size      INT,
    p_updated_by            JSONB,
    p_expected_revision     INT
) RETURNS SETOF ${s}.webhook_retention_policy AS $$
BEGIN
    RETURN QUERY
    UPDATE ${s}.webhook_retention_policy
    SET terminal_receipt_days = p_terminal_receipt_days,
        replay_window_days = p_replay_window_days,
        dedupe_retention_days = p_dedupe_retention_days,
        sweep_batch_size = p_sweep_batch_size,
        revision = revision + 1,
        updated_at = now(),
        updated_by = p_updated_by
    WHERE policy_id = 1 AND revision = p_expected_revision
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_webhook_get_metrics()
RETURNS JSONB AS $$
DECLARE
    v_by_status  JSONB;
    v_pending    INT;
    v_leased     INT;
    v_dlq_count  INT;
    v_oldest_age DOUBLE PRECISION;
    v_connectors INT;
    v_bindings   INT;
    v_templates  INT;
    v_endpoints  INT;
    v_policy     JSONB;
BEGIN
    SELECT COALESCE(jsonb_object_agg(status, cnt), '{}'::jsonb) INTO v_by_status
    FROM (SELECT status, count(*)::int AS cnt FROM ${s}.webhook_receipts GROUP BY status) t;

    SELECT
        count(*) FILTER (WHERE lease_expires_at IS NULL OR lease_expires_at <= now())::int,
        count(*) FILTER (WHERE lease_expires_at > now())::int
    INTO v_pending, v_leased
    FROM ${s}.webhook_outbox;

    SELECT
        count(*)::int,
        EXTRACT(EPOCH FROM (now() - min(created_at)))::double precision
    INTO v_dlq_count, v_oldest_age
    FROM ${s}.webhook_receipts
    WHERE status = 'dead_lettered';

    SELECT count(*)::int INTO v_connectors FROM ${s}.webhook_connectors WHERE revoked_at IS NULL AND enabled = TRUE;
    SELECT count(*)::int INTO v_bindings FROM ${s}.webhook_bindings WHERE revoked_at IS NULL AND enabled = TRUE;
    SELECT count(*)::int INTO v_templates FROM ${s}.webhook_session_templates WHERE revoked_at IS NULL AND enabled = TRUE;
    SELECT count(*)::int INTO v_endpoints FROM ${s}.signal_endpoints WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now());
    SELECT to_jsonb(p) INTO v_policy FROM ${s}.webhook_retention_policy p WHERE p.policy_id = 1;

    RETURN jsonb_build_object(
        'receiptsByStatus', v_by_status,
        'outboxPending', COALESCE(v_pending, 0),
        'outboxLeased', COALESCE(v_leased, 0),
        'deadLetterCount', COALESCE(v_dlq_count, 0),
        'oldestDeadLetterAgeSeconds', CASE WHEN v_oldest_age IS NOT NULL THEN GREATEST(0, round(v_oldest_age)) ELSE NULL END,
        'activeConnectors', COALESCE(v_connectors, 0),
        'activeBindings', COALESCE(v_bindings, 0),
        'activeTemplates', COALESCE(v_templates, 0),
        'activeEndpoints', COALESCE(v_endpoints, 0),
        'retentionPolicy', v_policy
    );
END;
$$ LANGUAGE plpgsql;
`;
}
