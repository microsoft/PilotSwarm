/**
 * Migration 0113: the visit that a continued Workflow agent session's turns work for is a stored fact.
 * See migrations/0113_diff.md and docs/botdocs/issue-584/design-spec.md.
 *
 * - Adds nullable `sessions.workflow_turn_visit TEXT`: the node execution id of the newest visit a turn of this session
 *   was started for. NULL for every session that is not a Workflow agent state's.
 * - Adds `cms_turn_start` with a 6th parameter `p_prompt_ids JSONB` (the turn's prompt ids). In the transaction that
 *   starts the turn it stores the newest of the stored visit and the visits those ids name, in the Workflow store's
 *   order, so the stored visit never moves back. The 5-parameter form, which older workers call, calls it with the ids
 *   of the prompt records passed for this turn.
 * - Backfills the column once, for the sessions of runs that have not ended.
 */
export function workflowTurnVisitMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
-- 0113_workflow_turn_visit

SET LOCAL lock_timeout = '5s';

ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS workflow_turn_visit TEXT;

-- The newest visit of session p_session among p_visits, in the Workflow store's order (the outer parallel state's ordinal,
-- then the visit's own; WorkflowStore.readTurnVisit reads the same order). NULL when none of them is a visit of the session.
CREATE OR REPLACE FUNCTION ${s}.cms_workflow_newest_visit(p_session TEXT, p_visits TEXT[])
RETURNS TEXT LANGUAGE sql STABLE AS $$
    SELECT i.node_execution_id
      FROM ${s}.workflow_agent_invocations i
      JOIN ${s}.workflow_node_executions n ON n.node_execution_id = i.node_execution_id
      LEFT JOIN ${s}.workflow_node_executions p ON p.run_id = n.run_id
            AND p.node_execution_id = CASE WHEN strpos(n.scope_id, '#') > 1 THEN split_part(n.scope_id, '#', 1) ELSE NULL END
     WHERE i.child_session_id = p_session AND i.node_execution_id = ANY(p_visits)
     ORDER BY COALESCE(p.ordinal, 0) DESC, n.ordinal DESC, i.created_at DESC, i.node_execution_id DESC
     LIMIT 1;
$$;

-- TLA+: docs/formal/workflow/continued-session/WfTurnVisit.tla Start
CREATE OR REPLACE FUNCTION ${s}.cms_turn_start(
    p_session    TEXT,
    p_turn       INT,
    p_records    JSONB,
    p_worker     TEXT,
    p_attempt    TEXT,
    p_prompt_ids JSONB
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
    v_high INT;
    v_attempt TEXT := NULLIF(BTRIM(p_attempt), '');
    v_visit TEXT;
    v_named TEXT[];
BEGIN
    SELECT x.turn_high, x.workflow_turn_visit INTO v_high, v_visit FROM ${s}.sessions x WHERE x.session_id = p_session FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('stopped', false, 'controls', '[]'::jsonb);
    END IF;
    IF p_turn < v_high THEN
        RETURN '{"stale":true}'::jsonb;    -- a newer turn already started
    END IF;
    INSERT INTO ${s}.session_events (session_id, event_type, data, worker_node_id)
    SELECT p_session, r.rec->>'eventType', r.rec->'data', p_worker
      FROM jsonb_array_elements(COALESCE(p_records, '[]'::jsonb)) WITH ORDINALITY AS r(rec, ord)
     WHERE CASE WHEN jsonb_typeof(r.rec->'data'->'clientMessageIds') = 'array'
                     AND jsonb_array_length(r.rec->'data'->'clientMessageIds') > 0
                THEN NOT ${s}.cms_prompt_holds_any(p_session, r.rec->'data'->'clientMessageIds')
                ELSE p_turn > v_high
           END
     ORDER BY r.ord;
    -- The visits this turn's prompt ids name (workflow:<workflow>:<run>:agent:<visit>).
    SELECT array_agg(substring(t.id FROM '^workflow:.*:agent:(nx-[0-9a-f]{1,64})$')) INTO v_named
      FROM jsonb_array_elements_text(COALESCE(p_prompt_ids, '[]'::jsonb)) AS t(id)
     WHERE t.id LIKE 'workflow:%:agent:nx-%';
    IF v_named IS NOT NULL THEN
        v_visit := COALESCE(${s}.cms_workflow_newest_visit(p_session, array_append(v_named, v_visit)), v_visit);
    END IF;
    UPDATE ${s}.sessions x
       SET active_turn_index   = p_turn,
           turn_high           = p_turn,
           active_turn_attempt = v_attempt,
           workflow_turn_visit = v_visit,
           updated_at          = now()
     WHERE x.session_id = p_session;
    RETURN jsonb_build_object(
        'stopped', ${s}.cms_turn_is_stopped(p_session, p_turn),
        'controls', ${s}.cms_turn_open_controls_json(p_session, p_turn, 0));
END $$;

-- A worker older than this migration calls the five-argument form: the turn's prompt ids are those of the prompt records
-- it passes for this turn.
CREATE OR REPLACE FUNCTION ${s}.cms_turn_start(
    p_session TEXT,
    p_turn    INT,
    p_records JSONB,
    p_worker  TEXT,
    p_attempt TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE sql AS $$
    SELECT ${s}.cms_turn_start(p_session, p_turn, p_records, p_worker, p_attempt,
        (SELECT COALESCE(jsonb_agg(x.id), '[]'::jsonb)
           FROM jsonb_array_elements(COALESCE(p_records, '[]'::jsonb)) AS r(rec),
                jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.rec->'data'->'clientMessageIds') = 'array'
                                               THEN r.rec->'data'->'clientMessageIds' ELSE '[]'::jsonb END) AS x(id)));
$$;

-- One backfill for the sessions that are live now: the newest visit whose prompt the session's transcript holds.
UPDATE ${s}.sessions x
   SET workflow_turn_visit = b.visit
  FROM (SELECT c.child_session_id, ${s}.cms_workflow_newest_visit(c.child_session_id, c.visits) AS visit
          FROM (SELECT i.child_session_id, array_agg(i.node_execution_id) AS visits
                  FROM ${s}.workflow_agent_invocations i
                  JOIN ${s}.workflow_runs r ON r.run_id = i.run_id AND r.finished_at IS NULL
                 WHERE EXISTS (SELECT 1 FROM ${s}.session_events e
                                WHERE e.session_id = i.child_session_id
                                  AND e.event_type IN ('user.message', 'system.message')
                                  AND jsonb_typeof(e.data->'clientMessageIds') = 'array'
                                  AND e.data->'clientMessageIds' ? ('workflow:' || i.workflow_session_id || ':' || i.run_id || ':agent:' || i.node_execution_id))
                 GROUP BY i.child_session_id) c) b
 WHERE x.session_id = b.child_session_id AND x.workflow_turn_visit IS NULL AND b.visit IS NOT NULL;
`;
}
