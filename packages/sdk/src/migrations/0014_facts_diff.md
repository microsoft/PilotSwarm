# Facts Migration 0014 — Identity Facts on Privileged Paths (IDS-SEC-08)

Migration file: `facts-migrations.ts` — `migration_0014_identity_facts_privileged_paths`

0013 kept identity-session facts with their owner/tree in `facts_read_facts`,
but only while the CMS `sessions` row existed, and not on the crawler queue,
backlog stats or privileged deletes. 0014 closes those paths. Most restrictive
choice throughout: privileged callers (crawler, facts-manager, tuner, admin)
have no trusted owner, so they never see, count or delete identity facts.

## Table Changes

```diff
+ALTER TABLE SCHEMA.facts ADD COLUMN IF NOT EXISTS identity_protected BOOLEAN NOT NULL DEFAULT FALSE;
+CREATE TABLE IF NOT EXISTS SCHEMA.facts_identity_cms (cms_schema TEXT PRIMARY KEY, attached_at TIMESTAMPTZ NOT NULL DEFAULT now());
```

`identity_protected` is the protection mark carried by the fact itself, so it
survives a hard delete of the session row. `facts_identity_cms` lists the CMS
schemas (same database) registered by `PgFactStore.initialize`.

## Trigger Changes

- `facts_identity_stamp` (BEFORE INSERT OR UPDATE OF session_id, identity_protected
  ON facts): sets the mark when the row's session is an identity session in a
  registered CMS. Sticky while `session_id` is unchanged; re-evaluated when a
  write moves the row to another session (its content is replaced).
- `facts_identity_cascade_<md5(schema)>` (AFTER DELETE ON <cms>.sessions, WHEN
  identity_mode = 'user'), installed by `facts_identity_attach`: hard-deletes
  every fact (shared rows and tombstones included) of the deleted session.

## Function Changes

- `facts_is_identity_session(text, text)` — new; identity row lookup over the
  given and registered CMS schemas.
- `facts_identity_attach(text)` — new; registers a CMS schema, backfills the
  mark, installs the cascade trigger (lock_timeout 2s; WARNING and FALSE on no
  privilege / lock timeout — reads still fail closed).
- `facts_read_facts` — 0013 rule plus: a marked fact without its CMS identity
  row (orphan) is hidden from everyone; with no identity CMS, marked facts are hidden.
- `facts_read_uncrawled` — `AND f.identity_protected = FALSE`.
- `facts_tombstone_stats`, `facts_get_shared_facts_stats` — exclude marked facts.
- `facts_delete_fact` — new trailing `p_cms_schema TEXT DEFAULT NULL`
  (5-arg overload dropped). Pattern scope `shared`/`all` and exact shared
  deletes skip identity facts; scope `session` is unchanged (the owner's path).
