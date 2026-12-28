# Facts Migration 0013 — Conditional Store

Migration file: `facts-migrations.ts` — `migration_0013_conditional_store`

Adds a compare-and-set store of one fact. A caller passes the etag it read
(`FactRecord.etag`) or got back from its last conditional write, or `NULL` when
it read no row. The write lands only while that is still true, compared and
written in one statement. It backs `FactStore.storeFactIf` (`PgFactStore`) and
the tools facts accessor's `storeIf`. The Horizon provider gets the same function
as `facts_store_if` in its migration `0015_conditional_store.sql`.

## Table Changes

None.

## Index Changes

None. Both branches address the row by `scope_key`, which has a unique index.

## Function Changes

### `facts_store_fact_if(jsonb, bigint)` — new

```diff
+CREATE OR REPLACE FUNCTION SCHEMA.facts_store_fact_if(
+    p_fact     JSONB,
+    p_if_match BIGINT
+) RETURNS TABLE (stored BOOLEAN, etag BIGINT)
+LANGUAGE plpgsql AS $$
+-- The ON CONFLICT and SET column names would otherwise be ambiguous against
+-- the etag OUT column; every other reference is table-qualified.
+#variable_conflict use_column
+DECLARE
+    v_scope_key TEXT := p_fact->>'scopeKey';
+    v_shared    BOOLEAN := coalesce((p_fact->>'shared')::boolean, false);
+    v_transient BOOLEAN := coalesce((p_fact->>'transient')::boolean, NOT coalesce((p_fact->>'shared')::boolean, false));
+    v_tags      TEXT[] := coalesce(ARRAY(SELECT jsonb_array_elements_text(p_fact->'tags')), '{}'::text[]);
+    v_etag      BIGINT;
+BEGIN
+    IF v_scope_key IS NULL OR v_scope_key = '' THEN
+        RAISE EXCEPTION 'facts_store_fact_if requires a scopeKey';
+    END IF;
+    IF p_if_match IS NOT NULL AND p_if_match < 0 THEN
+        RAISE EXCEPTION 'facts_store_fact_if: p_if_match must be NULL or a non-negative etag';
+    END IF;
+
+    IF p_if_match IS NULL THEN
+        INSERT INTO SCHEMA.facts AS f
+            (scope_key, key, value, agent_id, session_id, shared, transient, tags)
+        VALUES (v_scope_key, p_fact->>'key', p_fact->'value', p_fact->>'agentId',
+                p_fact->>'sessionId', v_shared, v_transient, v_tags)
+        ON CONFLICT (scope_key) DO UPDATE SET
+            key        = EXCLUDED.key,
+            value      = EXCLUDED.value,
+            agent_id   = EXCLUDED.agent_id,
+            session_id = EXCLUDED.session_id,
+            shared     = EXCLUDED.shared,
+            transient  = EXCLUDED.transient,
+            tags       = EXCLUDED.tags,
+            deleted_at = NULL,
+            updated_at = now(),
+            etag       = f.etag + 1
+        WHERE f.deleted_at IS NOT NULL
+        RETURNING f.etag INTO v_etag;
+    ELSE
+        UPDATE SCHEMA.facts AS f SET
+            key        = p_fact->>'key',
+            value      = p_fact->'value',
+            agent_id   = p_fact->>'agentId',
+            session_id = p_fact->>'sessionId',
+            shared     = v_shared,
+            transient  = v_transient,
+            tags       = v_tags,
+            updated_at = now(),
+            etag       = f.etag + 1
+        WHERE f.scope_key = v_scope_key
+          AND f.deleted_at IS NULL
+          AND f.etag = p_if_match
+        RETURNING f.etag INTO v_etag;
+    END IF;
+
+    IF v_etag IS NOT NULL THEN
+        RETURN QUERY SELECT TRUE, v_etag;
+    ELSE
+        RETURN QUERY SELECT FALSE,
+            (SELECT c.etag FROM SCHEMA.facts c WHERE c.scope_key = v_scope_key AND c.deleted_at IS NULL);
+    END IF;
+END $$;
```

The two branches:

| `p_if_match` | Statement | Lands when |
|---|---|---|
| `NULL` | `INSERT … ON CONFLICT (scope_key) DO UPDATE … WHERE f.deleted_at IS NOT NULL` | the key has no row, or only a tombstone (revived) |
| `>= 0` | `UPDATE … WHERE f.scope_key = … AND f.deleted_at IS NULL AND f.etag = p_if_match` | the live row still has that etag |

Why one statement is enough under READ COMMITTED:

- Two `UPDATE`s on one row: the second waits for the first, then re-checks its
  `WHERE` against the committed row. The etag has moved, so it updates nothing.
- Two `INSERT … ON CONFLICT`s on one key: the second waits for the first, then
  evaluates `DO UPDATE … WHERE` against the committed row. The row is live, so
  it updates nothing.
- READ COMMITTED is PostgreSQL's default, and the store sets no other level. A
  database whose default is REPEATABLE READ or SERIALIZABLE makes the second
  writer fail with a serialization error (SQLSTATE `40001`) instead; it still
  writes nothing.

Etag rules:

- The `facts_touch` trigger (`0010`) adds 1 when `key`, `value` or `deleted_at`
  changes, and sets 1 on insert. The explicit `etag = f.etag + 1` also moves the
  etag when the value is unchanged, so a landed conditional write always
  returns a new etag. Both paths give the same number.
- A revived tombstone continues the tombstone's etag (delete added 1, revive
  adds 1), so a caller that still holds the etag read before the delete fails.
- A row not written since `0010` added the column has etag 0, so 0 is a valid
  `p_if_match`.
- Limit: a purge removes a tombstone for good (`facts_purge_expired` on its next
  run after a crawler has marked it reconciled, otherwise once it is older than
  its TTL; an admin's `forcePurgeFacts` at any time). A new row of that key then
  starts again at etag 1. A caller must not hold an etag across a delete.

`stored = FALSE` writes nothing. Its `etag` is read by a second statement, after
the write attempt, so it is information for the caller, not a lock.

`#variable_conflict use_column`: `etag` is both an OUT column and a table column
(the same pattern as `cms_place_sessions_in_group`). Every other reference is
table-qualified (`f.`, `c.`).

## Compatibility

Additive. No existing function, table or index changes. The SDK migrator skips
versions it does not know, so an older build keeps running after `0013` has run.
