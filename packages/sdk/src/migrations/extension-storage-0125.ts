/**
 * A small private storage for extensions, one table for all of them (extension-storage.ts). Every write goes through one
 * function, so a commit is one statement, and nothing stays locked when its caller hangs.
 *
 * - The locks are for keys and not for rows, because a commit can also require that an entry is not there. They are taken in
 *   one order. A key that is only checked is shared, so commits under the same lock entry do not wait for each other.
 * - The time is read after the locks. Whoever takes over an entry that has ended needs its lock, so it waits for a commit that
 *   still found it.
 * - The clean-up takes no such lock. So it removes an entry one minute after its end at the earliest: a commit that found the
 *   entry in its last moment can still extend it. If a commit takes even longer, it fails and writes nothing.
 * - A version comes from a sequence. So a key never gets the same one twice, also not after a delete.
 */
export function extensionStorageMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const lockName = `'${schema.replace(/'/g, "''")}:extension-storage:'`;
    return `
-- 0125_extension_storage
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS ${s}.extension_storage (
    extension  TEXT COLLATE "C" NOT NULL,
    key        TEXT COLLATE "C" NOT NULL,
    value      JSON             NOT NULL,
    version    BIGINT           NOT NULL,
    expires_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ      NOT NULL DEFAULT now(),
    PRIMARY KEY (extension, key)
);

CREATE INDEX IF NOT EXISTS idx_extension_storage_expires
    ON ${s}.extension_storage (extension, expires_at)
    WHERE expires_at IS NOT NULL;

CREATE SEQUENCE IF NOT EXISTS ${s}.extension_storage_version;

CREATE OR REPLACE FUNCTION ${s}.cms_extension_storage_commit(
    p_extension      TEXT,
    p_check_keys     TEXT[],
    p_check_versions TEXT[],
    p_put_keys       TEXT[],
    p_put_values     TEXT[],
    p_put_expires_ms BIGINT[],
    p_delete_keys    TEXT[],
    p_extend_keys    TEXT[],
    p_extend_ms      BIGINT[]
) RETURNS JSONB LANGUAGE plpgsql SET lock_timeout = '5s' AS $$
DECLARE
    v_lock    RECORD;
    v_now     TIMESTAMPTZ;
    v_failed  TEXT[];
    v_version BIGINT;
    v_count   BIGINT;
BEGIN
    -- Each statement below must see what was committed while this one waited for its locks.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'cms_extension_storage_commit needs READ COMMITTED';
    END IF;

    FOR v_lock IN
        SELECT hashtextextended(${lockName} || p_extension || ' ' || k.key, 0) AS id, bool_or(k.writes) AS writes
          FROM (SELECT unnest(p_check_keys) AS key, FALSE AS writes
                UNION ALL SELECT unnest(p_put_keys || p_delete_keys || p_extend_keys), TRUE) k
         GROUP BY 1 ORDER BY 1
    LOOP
        IF v_lock.writes THEN
            PERFORM pg_advisory_xact_lock(v_lock.id);
        ELSE
            PERFORM pg_advisory_xact_lock_shared(v_lock.id);
        END IF;
    END LOOP;
    v_now := clock_timestamp();

    SELECT array_agg(DISTINCT f.key ORDER BY f.key) INTO v_failed
      FROM (SELECT c.key
              FROM unnest(p_check_keys, p_check_versions) AS c(key, version)
              LEFT JOIN ${s}.extension_storage e
                ON e.extension = p_extension AND e.key = c.key AND (e.expires_at IS NULL OR e.expires_at > v_now)
             WHERE e.version::text IS DISTINCT FROM c.version
            UNION ALL
            SELECT x.key
              FROM unnest(p_extend_keys) AS x(key)
             WHERE NOT EXISTS (SELECT 1 FROM ${s}.extension_storage e
                                WHERE e.extension = p_extension AND e.key = x.key AND (e.expires_at IS NULL OR e.expires_at > v_now))) f;
    IF v_failed IS NOT NULL THEN
        RETURN jsonb_build_object('failed', to_jsonb(v_failed));
    END IF;

    DELETE FROM ${s}.extension_storage WHERE extension = p_extension AND key = ANY(p_delete_keys);

    IF cardinality(p_put_keys) > 0 THEN
        v_version := nextval('${s.replace(/'/g, "''")}.extension_storage_version');
        INSERT INTO ${s}.extension_storage (extension, key, value, version, expires_at, updated_at)
        SELECT p_extension, p.key, p.value::json, v_version, v_now + p.ms * interval '1 millisecond', v_now
          FROM unnest(p_put_keys, p_put_values, p_put_expires_ms) AS p(key, value, ms)
        ON CONFLICT (extension, key) DO UPDATE
           SET value = EXCLUDED.value, version = EXCLUDED.version, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at;
    END IF;

    UPDATE ${s}.extension_storage e
       SET expires_at = v_now + x.ms * interval '1 millisecond'
      FROM unnest(p_extend_keys, p_extend_ms) AS x(key, ms)
     WHERE e.extension = p_extension AND e.key = x.key;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count <> cardinality(p_extend_keys) THEN
        RAISE EXCEPTION 'cms_extension_storage_commit took too long: an entry to extend is gone';
    END IF;

    -- Entries that have ended are not there for anybody. As many go with a commit as one can add, so they cannot pile up.
    DELETE FROM ${s}.extension_storage
     WHERE extension = p_extension
       AND key IN (SELECT key FROM ${s}.extension_storage
                    WHERE extension = p_extension AND expires_at <= v_now - interval '1 minute'
                    ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED);

    RETURN jsonb_build_object('version', v_version::text);
END;
$$;
`;
}
