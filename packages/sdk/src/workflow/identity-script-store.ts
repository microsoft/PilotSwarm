/**
 * WF-SCRIPT-TOOLS (migration 0120): the audit of each Workflow script owner-tool call in a Run-as-me tree. Consent is the
 * session's one Allow prompt (the token broker), so nothing here is an approval. No row holds a token, header, argument or result.
 */

export interface IdentityScriptCallRecord {
    /** Null only on a refusal where the owner could not be established. */
    owner: { provider: string; subject: string } | null;
    rootSessionId: string | null;
    workflowSessionId: string;
    runId: string;
    nodeExecutionId: string;
    step: number;
    tool: string;
    resource: string;
    /** "attempt" before dispatch (settled later), or the refusal's code. */
    outcome: string;
}

export interface IdentityScriptCallRow extends IdentityScriptCallRecord {
    callId: string;
}

export interface IdentityScriptToolStore {
    /** Written before the call is sent (a failure here means nothing is sent), and for each refusal. Answers the row's id. */
    recordAttempt(record: IdentityScriptCallRecord): Promise<string>;
    /** Best effort after the call: "ok", an error code, or "unknown". Only an "attempt" row is settled. */
    settle(callId: string, outcome: string): Promise<void>;
    listCalls?(runId: string): Promise<IdentityScriptCallRow[]>;
}

const OUTCOME = /^(ok|unknown|attempt|[A-Z][A-Z0-9_]{0,63})$/;
export function identityScriptOutcome(value: unknown): string {
    return typeof value === "string" && OUTCOME.test(value) ? value : "unknown";
}

/** In memory, for tests. */
export function createMemoryIdentityScriptToolStore(): IdentityScriptToolStore & { calls: IdentityScriptCallRow[] } {
    const calls: IdentityScriptCallRow[] = [];
    return {
        calls,
        async recordAttempt(record) {
            const callId = String(calls.length + 1);
            calls.push({ ...record, owner: record.owner ? { ...record.owner } : null, outcome: identityScriptOutcome(record.outcome), callId });
            return callId;
        },
        async settle(callId, outcome) {
            const row = calls.find(c => c.callId === callId);
            if (row && row.outcome === "attempt") row.outcome = identityScriptOutcome(outcome);
        },
        async listCalls(runId) { return calls.filter(c => c.runId === runId).map(c => ({ ...c })); },
    };
}

export function createPgIdentityScriptToolStore(options: { pool: any; schema: string }): IdentityScriptToolStore {
    const s = `"${options.schema.replace(/"/g, '""')}"`;
    return {
        async recordAttempt(c) {
            const outcome = identityScriptOutcome(c.outcome);
            const r = await options.pool.query(
                `INSERT INTO ${s}.workflow_identity_tool_calls
                    (owner_provider, owner_subject, root_session_id, workflow_session_id, run_id, node_execution_id, step, tool, resource, outcome, ended_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $10 = 'attempt' THEN NULL ELSE now() END) RETURNING call_id`,
                [c.owner?.provider ?? null, c.owner?.subject ?? null, c.rootSessionId, c.workflowSessionId, c.runId, c.nodeExecutionId,
                    c.step, c.tool, c.resource, outcome]);
            const id = r.rows?.[0]?.call_id;
            if (id === undefined || id === null) throw new Error("The script tool call audit row was not written.");
            return String(id);
        },
        async settle(callId, outcome) {
            await options.pool.query(
                `UPDATE ${s}.workflow_identity_tool_calls SET outcome = $2, ended_at = now() WHERE call_id = $1 AND outcome = 'attempt'`,
                [callId, identityScriptOutcome(outcome)]);
        },
        async listCalls(runId) {
            const r = await options.pool.query(
                `SELECT call_id, owner_provider, owner_subject, root_session_id, workflow_session_id, run_id, node_execution_id, step, tool,
                        resource, outcome
                 FROM ${s}.workflow_identity_tool_calls WHERE run_id = $1 ORDER BY call_id`, [runId]);
            return r.rows.map((row: any) => ({
                callId: String(row.call_id),
                owner: row.owner_provider !== null && row.owner_subject !== null ? { provider: row.owner_provider, subject: row.owner_subject } : null,
                rootSessionId: row.root_session_id, workflowSessionId: row.workflow_session_id, runId: row.run_id,
                nodeExecutionId: row.node_execution_id, step: row.step, tool: row.tool, resource: row.resource,
                outcome: row.outcome,
            }));
        },
    };
}
