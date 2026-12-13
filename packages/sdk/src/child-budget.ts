/**
 * One budget of non-ended children per session (Workflow Simplified stage 2.4; stage 2 review S2RT-F3; issue 515): a
 * session's sub-agents that have not ended (idle ones included) and its active Workflows share WORKFLOW_CHILD_BUDGET_MAX.
 * spawn_agent (both its inline and its orchestrated path) and a Workflow's Start count the same children, with the same
 * rule, under an exclusive lock on the session's row and in the same transaction as the child's creation, so two
 * creations at the same moment cannot both pass at 99.
 *
 * Counted, among the session's direct children that are not deleted, system or service sessions (a test bench is a service
 * session):
 * - a sub-agent (any session that is not a Workflow) whose state has not ended (pending, running, waiting, idle,
 *   input_required or error); ended states (completed, cancelled, failed) do not count;
 * - a Workflow whose live run is admitted, running or paused;
 * - a Workflow a Start claimed and has not admitted yet (its creation records the session's pin and it has no run): the claim
 *   is its reservation, kept across an interrupted creation, and reused when the same operation goes on. A claim whose pinned
 *   definition was deleted is not counted (issue 409): no Start can admit it any more, as a deletion is permanent.
 */
export const WORKFLOW_CHILD_BUDGET_MAX = 100;

/** The active statuses of a Workflow's live run that count (the same everywhere). */
export const CHILD_BUDGET_RUN_STATUSES: readonly string[] = ["admitted", "running", "paused"];

/** The sub-agent states that count: every state that has not ended (idle ones included). */
export const CHILD_BUDGET_AGENT_STATES: readonly string[] = [
    "pending",
    "running",
    "waiting",
    "idle",
    "input_required",
    "error",
];

/**
 * The count, as SQL over the quoted schema `s` (`"schema"`): $1 the session, $2 a child to leave out (the one being made; ''
 * for none). Returns one row `{ n }`.
 */
export function childBudgetCountSql(s: string): string {
    return `SELECT count(*)::int AS n FROM ${s}.sessions c
     WHERE c.parent_session_id = $1 AND c.session_id <> $2 AND c.deleted_at IS NULL AND c.is_system IS NOT TRUE AND c.service_kind IS NULL
       AND ((c.session_kind IS DISTINCT FROM 'workflow' AND c.state IN (${CHILD_BUDGET_AGENT_STATES.map(state => `'${state}'`).join(", ")}))
         OR (c.session_kind = 'workflow' AND (
              EXISTS (SELECT 1 FROM ${s}.workflow_runs r WHERE r.workflow_session_id = c.session_id AND r.mode = 'live'
                        AND r.status IN (${CHILD_BUDGET_RUN_STATUSES.map(status => `'${status}'`).join(", ")}))
           OR (c.creation_config -> 'workflow' ? 'sessionPin'
               AND NOT EXISTS (SELECT 1 FROM ${s}.workflow_runs r WHERE r.workflow_session_id = c.session_id)
               AND NOT EXISTS (SELECT 1 FROM ${s}.session_workflow_definitions sd
                                WHERE sd.definition_id = c.creation_config -> 'workflow' -> 'sessionPin' ->> 'definitionId'
                                  AND sd.deleted_at IS NOT NULL)))))`;
}

/** The refusal's words, the same for spawn_agent (in-turn and orchestrated) and Workflow Start. */
export function childBudgetWords(count: number, max: number = WORKFLOW_CHILD_BUDGET_MAX): string {
    return `This session already has ${count} sub-agents and active Workflows that have not ended, idle ones included (max ${max}). Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.`;
}

/** The refusal's words for spawn_agent, shared by spawnAgentAdmission and handleSubAgentAction. */
export function spawnAgentBudgetRefusal(count: number, max: number = WORKFLOW_CHILD_BUDGET_MAX): string {
    return `[SYSTEM: spawn_agent failed — ${childBudgetWords(count, max)}]`;
}

/**
 * spawn_agent's admission (S2RT-F3; issue 515): the shared budget, counted first (`countBudgetChildren`) and counted again
 * atomically when the child is made (the creation's `childBudget`). Workflows are always on (owner 2026-11-08T08:03Z), so
 * the budget is always shared. A host without the catalog's count (`countBudgetChildren` absent) counts every direct
 * non-system child that has not ended (`directChildren`).
 */
export interface SpawnAgentAdmission {
    /** The children counted against the budget now. */
    count: number;
    /** The refusal's words when `count` reached `max`, else null. */
    refusal: string | null;
    /** The creation's options: the atomic budget (none when the child is a system agent; the caller is counted either way). */
    creation: { childBudget?: { max: number } };
}

export async function spawnAgentAdmission(input: {
    parentSessionId: string;
    max: number;
    isSystem?: boolean;
    countBudgetChildren?: ((parentSessionId: string) => Promise<number>) | null;
    directChildren: () => Promise<ReadonlyArray<{ isSystem?: boolean; status?: string }>>;
}): Promise<SpawnAgentAdmission> {
    const budgeted = typeof input.countBudgetChildren === "function";
    const count = budgeted
        ? await input.countBudgetChildren!(input.parentSessionId)
        : (await input.directChildren())
            .filter(child => !child.isSystem)
            .filter(child => child.status === undefined || CHILD_BUDGET_AGENT_STATES.includes(child.status))
            .length;
    const refusal = count < input.max ? null : spawnAgentBudgetRefusal(count, input.max);
    return { count, refusal, creation: spawnAgentCreationBudget(input.isSystem === true, input.max) };
}

/** The creation's budget option for a sub-agent: the atomic budget, never when the child is a system agent. */
export function spawnAgentCreationBudget(isSystem: boolean, max: number): { childBudget?: { max: number } } {
    return isSystem ? {} : { childBudget: { max } };
}
