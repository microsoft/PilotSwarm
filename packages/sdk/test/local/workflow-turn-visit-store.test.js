/**
 * Issue 584: the visit that a continued Workflow agent session's turns work for is a stored fact (migration 0113).
 * Turn start writes it in its own transaction, forward only, in the Workflow store's order; a turn without a visit id reads it.
 */
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { reportWorkflowAgentTurnFailure } from "../../src/workflow/agent-turn-failure.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import { WORKFLOW_CONTROLLER_VERSION, workflowAgentSessionId, workflowLiveControllerInstanceId } from "../../src/workflow/runtime.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ACTOR = { kind: "system", name: "workflow-turn-visit-store-test" };

const ROOT_LOOP_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: root-loop-store, version: "1.0.0" }
initial: talk
states:
  talk:
    type: agent
    session: continue
    invoke: { prompt: "Work at root." }
    timeoutSeconds: 300
    outcomes: [again, done]
    transition: { next: { again: talk, done: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

/** A live run of a continued agent state: `visit(n)` admits visit n; `end(nx)` completes it. */
async function continuedRun(catalog) {
    const store = catalog.workflowStore();
    const compiled = compileWorkflow(ROOT_LOOP_YAML);
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    const [parent, workflowSessionId, runId] = [randomUUID(), randomUUID(), randomUUID()];
    await catalog.createSession(parent, {});
    await catalog.createWorkflowSession(workflowSessionId, {
        parentSessionId: parent, owner: null, creationConfig: { workflow: { requestSha256: runId } },
    });
    await store.createDefinition({
        workflowSessionId, parentSessionId: parent, notifyParent: false, yaml: ROOT_LOOP_YAML, compiled,
        actor: ACTOR, operationId: `create-${runId}`, requestSha256: runId, publish: true, title: "Workflow: turn-visit",
        start: {
            runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId),
            inputsText: "{}", kvText: "{}", testAgentMode: null, controllerVersion: WORKFLOW_CONTROLLER_VERSION,
        },
    });
    const session = workflowAgentSessionId(runId, "talk");
    await catalog.createSession(session, { parentSessionId: workflowSessionId });
    let last = null;
    const visit = async (ordinal) => {
        const nx = nodeExecutionIdFor(runId, "root", "talk", ordinal);
        expect(await store.enterNode({
            runId, nodeExecutionId: nx, scopeId: "root", nodeId: "talk", ordinal, nodeType: "agent",
            predecessorId: last, arrivalRoute: last ? "again" : null, inputText: canonicalJson({ ordinal }), kvRevision: 1, waitSeconds: null, immediate: null,
            agent: { childSessionId: session, controllingSessionId: parent, task: { source: "prompt", prompt: "Work." },
                outcomes: ["again", "done"], outputSchema: null, timeoutSeconds: 300 },
        })).toMatchObject({ admitted: true });
        last = nx;
        return nx;
    };
    const end = nx => store.completeAgentNode({ childSessionId: session, operationId: `op-${nx}`, nodeExecutionId: nx, call: { outcome: "again", output: null } });
    return { store, session, visit, end, pid: nx => `workflow:${workflowSessionId}:${runId}:agent:${nx}` };
}
const record = (content, ids) => ({ eventType: "user.message", data: { content, ...(ids ? { clientMessageIds: ids } : {}) } });

describe("issue 584: the stored turn visit", () => {
    const withCatalog = async (body) => {
        const env = getEnv();
        const pool = new pg.Pool({ connectionString: env.store, max: 2 });
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        try {
            await catalog.initialize();
            await body({ catalog, pool, schema: env.cmsSchema });
        } finally {
            await catalog.close();
            await pool.end();
        }
    };

    for (const order of ["ended first", "pending first"]) {
        it(`a turn that merges an ended visit's prompt, already recorded, with the pending visit's (${order}): the next turn without ids works for the pending visit`, { timeout: TIMEOUT }, () => withCatalog(async ({ catalog }) => {
            const run = await continuedRun(catalog);
            const a = await run.visit(1);
            await catalog.turnStart(run.session, 0, [record("A", [run.pid(a)])], "w", "t0", [run.pid(a)]);
            await run.end(a);
            const b = await run.visit(2);
            const ids = order === "ended first" ? [run.pid(a), run.pid(b)] : [run.pid(b), run.pid(a)];
            await catalog.turnStart(run.session, 1, [record("A and B", ids)], "w", "t1", ids);
            await catalog.turnStart(run.session, 2, [], "w", "t2", []);
            expect(await run.store.readTurnVisit(run.session, [])).toEqual({ nodeExecutionId: b, open: true, inherited: true });
        }));
    }

    it("a turn that records no prompt (its text starts with a wait completion) still stores the visit its ids name", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog }) => {
        const run = await continuedRun(catalog);
        const a = await run.visit(1);
        expect(await run.store.readTurnVisit(run.session, [])).toEqual({ nodeExecutionId: null, open: false, inherited: true });
        await catalog.turnStart(run.session, 0, [], "w", "t0", [run.pid(a)]);
        expect(await run.store.readTurnVisit(run.session, [])).toEqual({ nodeExecutionId: a, open: true, inherited: true });
    }));

    it("an ended visit's first delivery after the next visit started does not move the stored visit back", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog }) => {
        const run = await continuedRun(catalog);
        const a = await run.visit(1);
        await run.end(a);
        const b = await run.visit(2);
        await catalog.turnStart(run.session, 0, [record("B", [run.pid(b)])], "w", "t0", [run.pid(b)]);
        await catalog.turnStart(run.session, 1, [record("A", [run.pid(a)])], "w", "t1", [run.pid(a)]);
        expect(await run.store.readTurnVisit(run.session, [run.pid(a)])).toEqual({ nodeExecutionId: a, open: false, inherited: false });
        expect(await run.store.readTurnVisit(run.session, [])).toEqual({ nodeExecutionId: b, open: true, inherited: true });
    }));

    it("a prompt id that names no visit of this session stores nothing", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog }) => {
        const [one, two] = [await continuedRun(catalog), await continuedRun(catalog)];
        const a = await one.visit(1);
        const foreign = await two.visit(1);
        await catalog.turnStart(one.session, 0, [], "w", "t0", [one.pid(a)]);
        await catalog.turnStart(one.session, 1, [], "w", "t1", [two.pid(foreign), "cm-1"]);
        expect(await one.store.readTurnVisit(one.session, [])).toEqual({ nodeExecutionId: a, open: true, inherited: true });
    }));

    it("a worker older than the migration (five arguments, no prompt ids) stores the visit its own prompt record names", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog, pool, schema }) => {
        const run = await continuedRun(catalog);
        const stored = async () => (await pool.query(`SELECT workflow_turn_visit AS v FROM "${schema}".sessions WHERE session_id = $1`, [run.session])).rows[0].v;
        const a = await run.visit(1);
        const start = (turn, records) => pool.query(`SELECT "${schema}".cms_turn_start($1, $2, $3::jsonb, $4::text, $5::text) AS r`,
            [run.session, turn, JSON.stringify(records), "old", `old-${turn}`]);
        await start(0, [record("A", [run.pid(a)])]);
        expect(await stored()).toBe(a);
        await run.end(a);
        const b = await run.visit(2);
        // One turn with both prompts: the record is not written again, because A's id is known. The transcript never names B.
        await start(1, [record("A and B", [run.pid(a), run.pid(b)])]);
        expect((await catalog.getSessionEventsBefore(run.session, Number.MAX_SAFE_INTEGER, 50, ["user.message"])).map((event) => event.data.content)).toEqual(["A"]);
        expect(await stored()).toBe(b);
        await start(2, [record("a sub-agent's update")]);
        expect(await stored()).toBe(b);
        expect(await run.store.readTurnVisit(run.session, [])).toEqual({ nodeExecutionId: b, open: true, inherited: true });
    }));

    it("the migration backfills live continued sessions once, in the store's order, and leaves other sessions alone", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog, pool, schema }) => {
        const [run, untouched, plain] = [await continuedRun(catalog), await continuedRun(catalog), randomUUID()];
        await catalog.createSession(plain, {});
        const a = await run.visit(1);
        await run.end(a);
        const b = await run.visit(2);
        await untouched.visit(1);
        // B's prompt was recorded before A's late one: the order of the records does not decide.
        await catalog.recordEvents(run.session, [record("B", [run.pid(b)])]);
        await catalog.recordEvents(run.session, [record("A", [run.pid(a)])]);
        const sql = CMS_MIGRATIONS(schema).find(m => m.version === "0113").sql;
        const stored = async id => (await pool.query(`SELECT workflow_turn_visit AS v FROM "${schema}".sessions WHERE session_id = $1`, [id])).rows[0].v;
        await pool.query(sql);
        expect([await stored(run.session), await stored(untouched.session), await stored(plain)]).toEqual([b, null, null]);
        // A second run keeps a stored value: the transcript now names a later visit, and the value stays.
        await run.end(b);
        const c = await run.visit(3);
        await catalog.recordEvents(run.session, [record("C", [run.pid(c)])]);
        await pool.query(sql);
        expect(await stored(run.session)).toBe(b);
        await pool.query(`UPDATE "${schema}".sessions SET workflow_turn_visit = NULL WHERE session_id = $1`, [run.session]);
        await pool.query(sql);
        expect(await stored(run.session)).toBe(c);
        // The sessions keep working: the next turn without ids works for C.
        await catalog.turnStart(run.session, 5, [], "w", "t5", []);
        expect(await run.store.readTurnVisit(run.session, [])).toEqual({ nodeExecutionId: c, open: true, inherited: true });
    }));

    it("a stale, an overlapping and a repeated turn start: only the turn that is not stale moves the stored visit, and only forward", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog }) => {
        const run = await continuedRun(catalog);
        const a = await run.visit(1);
        await run.end(a);
        const b = await run.visit(2);
        const start = (turn, attempt, visit) => catalog.turnStart(run.session, turn, [record(visit, [run.pid(visit)])], "w", attempt, [run.pid(visit)]);
        await start(3, "t3", a);
        // Turn 2 is stale: it names a later visit, and stores nothing.
        expect(await start(2, "t2", b)).toHaveProperty("stale");
        expect((await run.store.readTurnVisit(run.session, [])).nodeExecutionId).toBe(a);
        // The commit's answer is lost, so the attempt starts its turn again, beside another attempt of the same turn.
        await Promise.all([start(4, "t4", b), start(4, "t4", b), start(4, "t4-again", b)]);
        expect((await run.store.readTurnVisit(run.session, [])).nodeExecutionId).toBe(b);
        await start(5, "t5", a);
        expect((await run.store.readTurnVisit(run.session, [])).nodeExecutionId).toBe(b);
    }));

    it("the report of a lost prompt fails the visit that the prompt names, and none that a turn has started for", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog }) => {
        const [run, other] = [await continuedRun(catalog), await continuedRun(catalog)];
        const report = (...clientMessageIds) => reportWorkflowAgentTurnFailure({ store: run.store, client: null },
            { sessionId: run.session, clientMessageIds, cause: "The step's prompt was not delivered.", undelivered: true });
        const a = await run.visit(1);
        await catalog.turnStart(run.session, 0, [], "w", "t0", [run.pid(a)]);
        // A second copy of a running visit's prompt, a message, and another session's visit: nothing was lost for this session's visits.
        expect(await report(run.pid(a), "m-1", other.pid(await other.visit(1)))).toEqual({ decided: [], reason: "already_decided" });
        await run.end(a);
        const b = await run.visit(2);
        expect(await report("m-2", run.pid(b))).toEqual({ decided: [b], reason: "decided" });
        expect(await report(run.pid(b))).toEqual({ decided: [], reason: "already_decided" });
        // A turn that starts for the visit after the report finds it over.
        await catalog.turnStart(run.session, 1, [], "w", "t1", [run.pid(b)]);
        expect(await run.store.readTurnVisit(run.session, [run.pid(b)])).toEqual({ nodeExecutionId: b, open: false, inherited: false });
    }));

    it("a report of a lost prompt that was delayed past the visit's turn start fails nothing, also when the two overlap", { timeout: TIMEOUT }, () => withCatalog(async ({ catalog, pool, schema }) => {
        const run = await continuedRun(catalog);
        const input = (visit) => ({ sessionId: run.session, clientMessageIds: [run.pid(visit)], cause: "The step's prompt was not delivered.", undelivered: true });
        const stateOf = async (visit) => (await run.store.readNodeExecution(visit)).state;
        const a = await run.visit(1);
        // The report has read everything; then the prompt is delivered again and its turn starts; then the report decides.
        const delayed = Object.create(run.store, { completeNode: { value: async (...args) => {
            await catalog.turnStart(run.session, 0, [], "w", "t0", [run.pid(a)]);
            return run.store.completeNode(...args);
        } } });
        expect(await reportWorkflowAgentTurnFailure({ store: delayed, client: null }, input(a))).toEqual({ decided: [], reason: "already_decided" });
        expect(await stateOf(a)).toBe("pending");
        await run.end(a);
        // The start's transaction is still open when the report decides: the report waits for it.
        const b = await run.visit(2);
        const starting = await pool.connect();
        let report = null;
        let open = false;
        try {
            await starting.query("BEGIN");
            open = true;
            await starting.query(`SELECT "${schema}".cms_turn_start($1, 1, '[]'::jsonb, 'w', 't1', $2::jsonb)`, [run.session, JSON.stringify([run.pid(b)])]);
            let settled = false;
            report = reportWorkflowAgentTurnFailure({ store: run.store, client: null }, input(b)).finally(() => { settled = true; });
            // PostgreSQL's own lock graph: the statement of this schema that waits for the start's backend is the report's read of
            // the stored visit. Another suite's CREATE INDEX CONCURRENTLY waits for every open transaction, so for this one too.
            await vi.waitFor(async () => {
                const { rows } = await pool.query("SELECT query FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [starting.processID]);
                expect(rows.map(({ query }) => query).filter((query) => query.includes(`"${schema}".`))).toEqual([expect.stringMatching(/^SELECT workflow_turn_visit .* FOR UPDATE$/)]);
            }, { timeout: 10_000 });
            expect(settled).toBe(false);
            await starting.query("COMMIT");
            open = false;
            expect(await report).toEqual({ decided: [], reason: "already_decided" });
        } finally {
            // A failed check leaves no lock behind, so the report and the catalog can end.
            if (open) await starting.query("ROLLBACK");
            await report?.catch(() => {});
            starting.release();
        }
        expect(await stateOf(b)).toBe("pending");
    }));
});
