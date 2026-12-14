/**
 * Migration 0111: deleting a provider moves its sessions to their default model.
 * See migrations/0111_diff.md and docs/proposals/providers-and-budgets.md.
 *
 * Until now a deleted provider left every session that named it waiting on a
 * name that no longer resolved, until somebody created that name again or
 * switched each session by hand. Now the delete itself moves each of those
 * sessions, in the same transaction, to the first usable default, in this
 * order (the defaults a new session gets; the cluster default always names a
 * shared provider, so it is the last candidate for every session):
 *
 *   ordinary session  the owner's personal default, then the cluster default
 *   system session    its agent's override, the system default, the cluster default
 *
 * A candidate is usable when all of these hold:
 *
 *   - its model is "<provider>:<model>" with a model name, and <provider> is
 *     the provider stored beside it;
 *   - that provider exists and the session may run it: a shared provider, the
 *     owner's own provider, or (for a system session) a provider enabled for
 *     system sessions;
 *   - the caller's catalog (p_runnable, {type id: [model names]}) lists the
 *     model for the provider's type. The caller passes its own catalog, so a
 *     portal and workers that load different catalogs can disagree until both
 *     reload; a NULL catalog skips only this check.
 *
 * The candidate's reasoning effort and context tier go with it. The delete
 * chooses each session's first usable candidate from one read of the
 * defaults (cms_provider_delete_plan), locks the chosen providers FOR SHARE,
 * then reads the defaults again. If the second read chooses differently, a
 * provider went or a default or an eligibility changed between the reads, and
 * the attempt starts again. So a session moves only to a provider that is
 * still its first usable choice, and that provider cannot change or go before
 * the delete commits. Each moved session gets a `session.model_changed` event
 * with source `provider_removed`, so its transcript says what happened. Its
 * next turn adopts the new model because the catalog row is authoritative for
 * every turn. A session with no usable candidate keeps the old name and waits
 * as before; only those count as waiting.
 *
 * Only live sessions move. A session that is completed, failed, in error or
 * cancelled keeps its model, its transcript and its updated_at, and counts in
 * neither answer. This is the test that the waiting count and the paused-session
 * list already use for the sessions of a provider.
 *
 * The delete is still refused while any default names the provider
 * (PROVIDER_IN_USE), so a candidate never names the provider being deleted.
 *
 * Instance binding. The caller is authorized against one provider instance,
 * and every later step names that instance by id. If it is deleted and its
 * name reused while this call waits, this call deletes nothing and moves
 * nothing (PROVIDER_NOT_FOUND).
 *
 * Lock protocol. An attempt waits for one lock only: the provider's row FOR
 * UPDATE, taken while the attempt holds nothing else. Every later lock is
 * taken without waiting: the rows that the DELETE removes or changes through
 * foreign keys (budget rules, meters and the legacy key record; FOR UPDATE
 * NOWAIT), the sessions' rows (FOR NO KEY UPDATE NOWAIT), the chosen
 * providers (FOR SHARE NOWAIT) and the 0105 event locks of the sessions that
 * move (pg_try_advisory_xact_lock). If one is busy, or the second read of the
 * defaults differs, the attempt rolls back to its savepoint, which releases
 * everything it took, and tries again after a short pause. So the delete never
 * waits on a row or advisory lock while it holds one, and it cannot deadlock
 * with a session create, an admission, a limit write or another delete. Only
 * a chosen provider is locked, so a busy fallback that no session needs does
 * not hold the delete up. A concurrent delete of a chosen provider waits for
 * this one to commit, then moves the sessions this one moved onto it. After 30
 * busy attempts (about 8.5 seconds of pauses on average) the call gives up
 * with PROVIDER_CONFLICT, names what stayed busy, and changes nothing.
 *
 * Call it as a statement of its own, at READ COMMITTED, not inside a
 * transaction that already holds locks: the proof above counts only the locks
 * this function takes. Table locks are outside it: concurrent DDL, or an
 * explicit LOCK TABLE, on a table that the delete touches can still make it
 * wait.
 *
 * `cms_provider_delete` keeps its signature and its BIGINT answer (the waiting
 * count) and now does the same work without the catalog check, so an older
 * caller gets the new behavior.
 */
export function providerDeleteMovesSessionsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    // The key 0105's trg_session_events_seq_order locks before it numbers an event.
    const eventLockKey = `hashtext('${schema.replace(/'/g, "''")}:session_events_seq')`;
    return `
-- Each session's first usable default, as a JSONB array ordered by session id:
-- [{session_id, instance_id, model, reasoning, context}]. A session with no
-- usable default is absent. Read-only; the delete below calls it twice.
CREATE OR REPLACE FUNCTION ${s}.cms_provider_delete_plan(
    p_name TEXT, p_sessions TEXT[], p_runnable JSONB
) RETURNS JSONB AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(w) ORDER BY w.session_id), '[]'::jsonb)
      FROM (SELECT DISTINCT ON (c.session_id)
                   c.session_id, pi.provider_instance_id AS instance_id, c.model, c.reasoning, c.context
              FROM (SELECT ss.session_id, v.rank, v.provider, v.model, v.reasoning, v.context,
                           ss.is_system IS TRUE AS is_system,
                           so.user_id AS owner_id
                      FROM ${s}.sessions ss
                      LEFT JOIN ${s}.session_owners so ON so.session_id = ss.session_id
                      LEFT JOIN ${s}.users u ON u.user_id = so.user_id
                      LEFT JOIN ${s}.system_agent_model_overrides o ON o.agent_id = ss.agent_id
                      LEFT JOIN ${s}.provider_cluster_settings cs ON cs.singleton
                     CROSS JOIN LATERAL (VALUES
                         (1, CASE WHEN ss.is_system IS TRUE THEN o.provider_name END,
                             CASE WHEN ss.is_system IS TRUE THEN o.model_qualified END,
                             CASE WHEN ss.is_system IS TRUE THEN o.reasoning_effort END,
                             CASE WHEN ss.is_system IS TRUE THEN o.context_tier END),
                         (2, CASE WHEN ss.is_system IS TRUE THEN cs.system_default_provider ELSE u.default_provider END,
                             CASE WHEN ss.is_system IS TRUE THEN cs.system_default_model ELSE u.default_model END,
                             CASE WHEN ss.is_system IS TRUE THEN cs.system_default_reasoning ELSE u.default_reasoning END,
                             CASE WHEN ss.is_system IS TRUE THEN cs.system_default_context ELSE u.default_context END),
                         (3, cs.default_provider, cs.default_model, cs.default_reasoning, cs.default_context)
                     ) AS v(rank, provider, model, reasoning, context)
                     WHERE ss.session_id = ANY(p_sessions)) c
             CROSS JOIN LATERAL ${s}.cms_provider_split_ref(c.model) fp
              JOIN ${s}.provider_instances pi ON pi.name = c.provider
             WHERE fp.provider_name = c.provider
               AND NULLIF(BTRIM(fp.model_name), '') IS NOT NULL
               AND pi.name <> p_name
               AND (pi.class = 'shared'
                    OR (c.is_system AND COALESCE(pi.system_use_enabled, FALSE))
                    OR (NOT c.is_system AND pi.owner_user_id = c.owner_id))
               AND (p_runnable IS NULL
                    OR COALESCE((p_runnable -> pi.type_id) @> to_jsonb(fp.model_name), FALSE))
             ORDER BY c.session_id, c.rank) w;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION ${s}.cms_provider_delete_moving_sessions(
    p_name TEXT, p_actor BIGINT, p_is_admin BOOLEAN, p_runnable JSONB DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_row ${s}.provider_instances;
    v_attempt INTEGER := 0;
    v_busy TEXT;
    v_sessions TEXT[];
    v_plan JSONB;
    v_moved BIGINT;
    v_waiting BIGINT;
BEGIN
    v_row := ${s}.cms_provider_assert_manage(p_name, p_actor, p_is_admin);
    LOOP
        BEGIN
            PERFORM 1 FROM ${s}.provider_instances pi
             WHERE pi.provider_instance_id = v_row.provider_instance_id
               FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'PROVIDER_NOT_FOUND: there is no provider named "%"', p_name;
            END IF;
            -- Authority again, on the row this attempt now holds.
            IF (${s}.cms_provider_assert_manage(p_name, p_actor, p_is_admin)).provider_instance_id
               IS DISTINCT FROM v_row.provider_instance_id THEN
                RAISE EXCEPTION 'PROVIDER_NOT_FOUND: there is no provider named "%"', p_name;
            END IF;
            IF EXISTS (
                SELECT 1 FROM ${s}.provider_cluster_settings cs
                 WHERE cs.singleton
                   AND (cs.default_provider = p_name OR cs.system_default_provider = p_name
                        OR cs.decision_default_provider = p_name)
            ) OR EXISTS (
                SELECT 1 FROM ${s}.users u WHERE u.default_provider = p_name
            ) OR EXISTS (
                SELECT 1 FROM ${s}.system_agent_model_overrides o WHERE o.provider_name = p_name
            ) THEN
                RAISE EXCEPTION 'PROVIDER_IN_USE: "%" is selected by a default or system-agent override; clear that routing first', p_name;
            END IF;

            -- The rows that the DELETE below removes or changes through foreign
            -- keys. A limit write locks a rule row without the provider's row,
            -- so the DELETE must find these rows locked already, or it waits.
            v_busy := 'its limits or meters';
            PERFORM 1 FROM ${s}.provider_budget_rules r
             WHERE r.provider_name = p_name
               FOR UPDATE NOWAIT;
            PERFORM 1 FROM ${s}.provider_meters m
             WHERE m.provider_name = p_name
               FOR UPDATE NOWAIT;
            PERFORM 1 FROM ${s}.provider_meters_user m
             WHERE m.provider_name = p_name
               FOR UPDATE NOWAIT;
            PERFORM 1 FROM ${s}.provider_legacy_key_migrations k
             WHERE k.provider_name = p_name
               FOR UPDATE NOWAIT;

            -- Live sessions only, by the same test as the waiting count below.
            v_busy := 'its sessions';
            SELECT COALESCE(array_agg(x.session_id), '{}') INTO v_sessions
              FROM (SELECT ss.session_id
                      FROM ${s}.sessions ss
                      CROSS JOIN LATERAL ${s}.cms_provider_split_ref(ss.model) sp
                     WHERE ss.deleted_at IS NULL
                       AND ss.state NOT IN ('completed', 'failed', 'error', 'cancelled')
                       AND sp.provider_name = p_name
                       FOR NO KEY UPDATE OF ss NOWAIT) x;

            v_moved := 0;
            IF cardinality(v_sessions) > 0 THEN
                -- Each session's first usable default, from one read of the defaults.
                v_busy := 'the providers its sessions would move to';
                v_plan := ${s}.cms_provider_delete_plan(p_name, v_sessions, p_runnable);

                -- Lock the chosen providers FOR SHARE, so that none of them can change
                -- or go before this commits. Then read the defaults again: a different
                -- choice means something changed between the two reads (a provider
                -- went, or a default or an eligibility changed), so start the attempt
                -- again.
                PERFORM 1 FROM ${s}.provider_instances pi
                 WHERE pi.provider_instance_id IN (
                           SELECT (p.value->>'instance_id')::uuid FROM jsonb_array_elements(v_plan) p)
                   FOR SHARE NOWAIT;
                IF ${s}.cms_provider_delete_plan(p_name, v_sessions, p_runnable) IS DISTINCT FROM v_plan THEN
                    RAISE EXCEPTION 'a default changed during the delete' USING ERRCODE = 'lock_not_available';
                END IF;

                IF jsonb_array_length(v_plan) > 0 THEN
                    v_busy := 'the event log of a session that would move';
                    IF EXISTS (
                        SELECT 1 FROM jsonb_to_recordset(v_plan) AS p(session_id TEXT)
                         WHERE NOT pg_try_advisory_xact_lock(${eventLockKey}, hashtext(p.session_id))
                    ) THEN
                        RAISE EXCEPTION 'a session event lock is busy' USING ERRCODE = 'lock_not_available';
                    END IF;

                    WITH chosen AS (
                        SELECT p.session_id, p.model, p.reasoning, p.context
                          FROM jsonb_to_recordset(v_plan)
                               AS p(session_id TEXT, model TEXT, reasoning TEXT, context TEXT)
                    ), sess AS (
                        SELECT ss.session_id,
                               ss.model AS old_model,
                               ss.reasoning_effort AS old_reasoning,
                               ss.context_tier AS old_context
                          FROM ${s}.sessions ss
                         WHERE ss.session_id IN (SELECT ch.session_id FROM chosen ch)
                    ), moved AS (
                        UPDATE ${s}.sessions ss
                           SET model = ch.model,
                               reasoning_effort = ch.reasoning,
                               context_tier = ch.context,
                               model_resolution_source = 'provider_removed',
                               updated_at = now()
                          FROM chosen ch
                          JOIN sess t ON t.session_id = ch.session_id
                         WHERE ss.session_id = ch.session_id
                        RETURNING ss.session_id, t.old_model, ch.model AS new_model,
                                  t.old_reasoning, ch.reasoning AS new_reasoning,
                                  t.old_context, ch.context AS new_context
                    )
                    INSERT INTO ${s}.session_events (session_id, event_type, data)
                    SELECT mv.session_id, 'session.model_changed',
                           jsonb_build_object(
                               'oldModel', mv.old_model,
                               'newModel', mv.new_model,
                               'oldReasoningEffort', mv.old_reasoning,
                               'newReasoningEffort', mv.new_reasoning,
                               'oldContextTier', mv.old_context,
                               'newContextTier', mv.new_context,
                               'source', 'provider_removed',
                               'provider', p_name)
                      FROM moved mv
                     ORDER BY mv.session_id;
                    GET DIAGNOSTICS v_moved = ROW_COUNT;
                END IF;
            END IF;

            SELECT count(*) INTO v_waiting
              FROM ${s}.sessions ss
              CROSS JOIN LATERAL ${s}.cms_provider_split_ref(ss.model) sp
             WHERE ss.deleted_at IS NULL
               AND ss.state NOT IN ('completed', 'failed', 'error', 'cancelled')
               AND sp.provider_name = p_name;

            DELETE FROM ${s}.provider_instances pi
             WHERE pi.provider_instance_id = v_row.provider_instance_id;
            RETURN jsonb_build_object('moved', v_moved, 'waiting', v_waiting);
        EXCEPTION WHEN lock_not_available THEN
            v_attempt := v_attempt + 1;
            IF v_attempt >= 30 THEN
                RAISE EXCEPTION 'PROVIDER_CONFLICT: "%" was not deleted because % stayed busy; nothing changed, try again', p_name, v_busy;
            END IF;
            PERFORM pg_sleep(LEAST(0.5, 0.02 * v_attempt) * (0.5 + random()));
        END;
    END LOOP;
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION ${s}.cms_provider_delete(
    p_name TEXT, p_actor BIGINT, p_is_admin BOOLEAN
) RETURNS BIGINT AS $$
BEGIN
    RETURN COALESCE((${s}.cms_provider_delete_moving_sessions(p_name, p_actor, p_is_admin, NULL)->>'waiting')::BIGINT, 0);
END;
$$ LANGUAGE plpgsql VOLATILE;
`;
}
