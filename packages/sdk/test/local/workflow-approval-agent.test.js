/**
 * An approval answered by the session that controls the Workflow, on the real durable runtime (duroxide PostgreSQL
 * provider) and the real PostgreSQL store: the session gets a type=approval notice when the approval opens, answers it
 * for its owner with update_workflow approval_respond (the run takes the approved or rejected route), a replay of its
 * operation_id returns the same receipt, and the receipt names the session (viaSessionId). A person's answer through
 * the management client (with or without an originating session) is the same respond(): the first answer wins.
 */
import { describe, it, expect, vi } from "vitest";
import pg from "pg";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmManagementClient } from "../helpers/local-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createWorkflow } from "../../src/workflow/service.ts";
import { WorkflowStore } from "../../src/workflow/store.ts";
import { WorkflowApprovalStore } from "../../src/workflow/approval.ts";
import { childWorkflowsFromTool, readWorkflowFromTool, updateWorkflowFromTool, workflowApprovalAnswers, workflowApprovalState } from "../../src/workflow/tools.ts";
import { registerWorkflow } from "../../src/workflow/runtime.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store-primitives.ts";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ACTOR = { kind: "system", name: "workflow-approval-agent-test" };
const OWNER = { provider: "test", subject: "approval-agent-owner" };

const CONSENT = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: agent-consent, version: "1.0.0" }
initial: consent
states:
  consent:
    type: approval
    question: Release this exact build?
    input: "\${inputs}"
    timeoutSeconds: 172800
    transition:
      next: { approved: release, rejected: hold, timed_out: hold, failure: hold }
  release: { type: terminal, outcome: succeeded }
  hold: { type: terminal, outcome: failed }
`;

// An approval in a branch whose sibling enters a newer row, so a page of older rows holds the approval.
const BRANCHED = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: agent-branched-consent, version: "1.0.0" }
initial: fan
states:
  fan:
    type: parallel
    concurrency: 2
    branches:
      b_consent:
        initial: consent
        states:
          consent:
            type: approval
            question: Release this exact build?
            timeoutSeconds: 172800
            transition: { next: { approved: c_done, rejected: c_done, timed_out: c_done, failure: c_done } }
          c_done: { type: terminal, outcome: succeeded }
      b_tick:
        initial: tick
        states:
          tick: { type: wait, seconds: 1, transition: { next: { elapsed: hold } } }
          hold: { type: wait, seconds: 600, transition: { next: { elapsed: t_done } } }
          t_done: { type: terminal, outcome: succeeded }
    transition: { next: { joined: done, blocked: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

// A second approval whose context is the first's output (its decision and who decided).
const TWO_GATES = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: agent-two-gates, version: "1.0.0" }
initial: consent
states:
  consent:
    type: approval
    question: Release this exact build?
    input: "\${inputs}"
    timeoutSeconds: 172800
    transition:
      next: { approved: confirm, rejected: hold, timed_out: hold, failure: hold }
  confirm:
    type: approval
    question: Confirm the release?
    input: "\${states.consent.output}"
    timeoutSeconds: 172800
    transition:
      next: { approved: release, rejected: hold, timed_out: hold, failure: hold }
  release: { type: terminal, outcome: succeeded }
  hold: { type: terminal, outcome: failed }
`;

async function until(check, label, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

/** A worker-equivalent registration whose parent notices are authorized and recorded with their text. */
async function harness(env) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const store = catalog.workflowStore();
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
    const client = new Client(provider);
    const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: "error", workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] } });
    const notified = [];
    registerWorkflow({
        registerActivity: (name, fn) => runtime.registerActivity(name, fn),
        registerOrchestrationVersioned: (name, version, fn) => runtime.registerOrchestrationVersioned(name, version, fn),
    }, {
        store, catalog,
        enabled: () => true,
        resolveToolBinding: async () => null,
        openToolExecutor: async () => { throw new Error("These workflows call no tools."); },
        authorizeParentNotification: async () => true,
        notifyParent: async (parentSessionId, text, meta, clientMessageId) => { notified.push({ parentSessionId, text, clientMessageId }); },
        deleteSession: async (sessionId) => catalog.softDeleteSession(sessionId),
        wakeBackstopMs: 500,
    });
    await runtime.start();
    return {
        store, notified,
        host: { catalog, store, duroxideClient: client },
        async stop() { await runtime.shutdown(100); await catalog.close(); },
    };
}

/** A controlling session owned by OWNER, its Workflow started with `input`, and the approval once it is open. */
async function openApproval(h, input = { build: "1.2.3" }, yaml = CONSENT) {
    const parentId = randomUUID();
    await h.host.catalog.createSession(parentId, { owner: OWNER, ...rootBinding() });
    const context = { callerSessionId: parentId, host: h.host };
    const workflowId = randomUUID();
    const created = await createWorkflow(h.host, { workflowSessionId: workflowId, parentSessionId: parentId, yaml,
        actor: ACTOR, operationId: "start", start: { inputs: input } });
    const { runId } = created.receipt.run;
    const approvalId = nodeExecutionIdFor(runId, "root", "consent", 1);
    const approval = await until(async () => {
        const read = (await h.store.approvals.readMany([approvalId])).get(approvalId);
        return read?.status === "pending" ? read : null;
    }, "the approval to open");
    return {
        parentId, workflowId, runId, approvalId, contextSha256: approval.contextSha256,
        update: async (args) => JSON.parse(await updateWorkflowFromTool({ workflow_id: workflowId, ...args }, context)),
        read: async () => JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId }, context)),
    };
}

async function finished(h, runId) {
    return until(async () => {
        const run = await h.store.readRun(runId);
        return run && ["completed", "failed", "cancelled"].includes(run.status) ? run : null;
    }, `run ${runId} to finish`);
}

const row = (view, s) => view.run.nodeExecutions.find(execution => execution.approval?.approvalId === s.approvalId);

const answer = (s, decision, operationId, reason) => ({ operation: "approval_respond", operation_id: operationId, run_id: s.runId,
    approval_id: s.approvalId, context_sha256: s.contextSha256, decision, ...(reason ? { reason } : {}) });

/** The controlling session approves one open approval row. */
async function s_answer(h, context, workflowId, runId, approval) {
    const receipt = JSON.parse(await updateWorkflowFromTool({ workflow_id: workflowId, operation: "approval_respond", operation_id: "branch-approve",
        run_id: runId, approval_id: approval.approvalId, context_sha256: approval.contextSha256, decision: "approved" }, context));
    expect(receipt).toMatchObject({ ok: true, decision: "approved" });
}

describe("workflow approval answered by the controlling session", () => {
    it("is noticed to the session, answered approved for its owner, replayed by operation_id, and routes approved", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            // A large context: the notice carries a short preview, never the whole context.
            const s = await openApproval(h, { build: "1.2.3", notes: "x".repeat(20_000) });
            const notice = await until(async () => h.notified.find(n => n.clientMessageId === `workflow-approval:${s.approvalId}`), "the approval notice");
            expect(notice.parentSessionId).toBe(s.parentId);
            expect(notice.text).toContain("type=approval");
            expect(notice.text).toContain(s.approvalId);
            expect(notice.text).toContain("approval_respond");
            expect(notice.text).toContain(s.contextSha256);
            expect(notice.text).toContain("Release this exact build?");
            expect(notice.text.length).toBeLessThan(6_000);
            expect(notice.text).not.toContain(OWNER.subject);

            const before = await s.read();
            expect(before.approvals).toBeUndefined();
            expect(row(before, s).approval).toMatchObject({ mayAnswer: true, answerReason: null });
            expect(JSON.stringify(before)).not.toContain(OWNER.subject);

            const receipt = await s.update(answer(s, "approved", "agent-approve"));
            expect(receipt).toMatchObject({ ok: true, operation: "approval_respond", approvalId: s.approvalId, runId: s.runId,
                decision: "approved", decidedBy: { by: "a person" }, viaSessionId: s.parentId, replayed: false });
            // A session sees the owner as a person, as pause and resume show it: never the provider or subject.
            expect(JSON.stringify(receipt)).not.toContain(OWNER.subject);
            expect(receipt.decidedBy).not.toHaveProperty("provider");
            const replay = await s.update(answer(s, "approved", "agent-approve"));
            expect(replay).toEqual({ ...receipt, replayed: true });

            const run = await finished(h, s.runId);
            expect(run).toMatchObject({ status: "completed", terminalNodeId: "release", terminalOutcome: "succeeded" });
            const after = await s.read();
            expect(after.approvals).toBeUndefined();
            expect(row(after, s).approval).toMatchObject({ mayAnswer: false, answerReason: "This approval no longer accepts a new answer." });
        } finally {
            await h.stop();
        }
    });

    it("a later approval's notice shows the earlier approval's decider as a person", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const s = await openApproval(h, { build: "1.2.3" }, TWO_GATES);
            const first = await s.update(answer(s, "approved", "approve-first"));
            expect(first).toMatchObject({ ok: true, decision: "approved" });
            const confirmId = nodeExecutionIdFor(s.runId, "root", "confirm", 1);
            const notice = await until(async () => h.notified.find(n => n.clientMessageId === `workflow-approval:${confirmId}`), "the second notice");
            const { context } = JSON.parse(notice.text.trim().split("\n").at(-1));
            expect(context).toContain('"decision":"approved"');
            expect(context).toContain('"by":"a person"');
            expect(notice.text).not.toContain(OWNER.subject);
            expect(context).not.toContain('"provider"');
        } finally {
            await h.stop();
        }
    });

    it("the session's receipt and a person's receipt have one masked shape", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {} });
        await mgmt.start();
        try {
            const s = await openApproval(h, { build: "1.2.3" }, TWO_GATES);
            const { ok, ...agent } = await s.update(answer(s, "approved", "agent-first"));
            expect(ok).toBe(true);
            const confirmId = nodeExecutionIdFor(s.runId, "root", "confirm", 1);
            const confirm = await until(async () => {
                const read = (await h.store.approvals.readMany([confirmId])).get(confirmId);
                return read?.status === "pending" ? read : null;
            }, "the second approval to open");
            const second = { ...s, approvalId: confirmId, contextSha256: confirm.contextSha256 };
            const person = await mgmt.updateWorkflow(s.workflowId, answer(second, "approved", "person-second"), { principal: OWNER });
            expect(Object.keys(person).sort()).toEqual(Object.keys(agent).sort());
            expect(agent.decidedBy).toEqual({ by: "a person" });
            expect(person.decidedBy).toEqual(agent.decidedBy);
            expect(agent.viaSessionId).toBe(s.parentId);
            expect(person.viaSessionId).toBeNull();
            for (const receipt of [agent, person]) {
                expect(JSON.stringify(receipt)).not.toContain(OWNER.subject);
                expect(JSON.stringify(receipt)).not.toMatch(/"(provider|subject)"/);
            }
            const run = await finished(h, s.runId);
            expect(run).toMatchObject({ terminalNodeId: "release", terminalOutcome: "succeeded" });
        } finally {
            await mgmt.stop();
            await h.stop();
        }
    });

    it("answered rejected with a reason routes rejected", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const s = await openApproval(h);
            const receipt = await s.update(answer(s, "rejected", "agent-reject", "The build has not passed its tests."));
            expect(receipt).toMatchObject({ ok: true, decision: "rejected", reason: "The build has not passed its tests.", viaSessionId: s.parentId });
            const run = await finished(h, s.runId);
            expect(run).toMatchObject({ terminalNodeId: "hold", terminalOutcome: "failed" });
        } finally {
            await h.stop();
        }
    });

    it("a person's answer through the management client, with an originating session, is taken; the session's later answer is closed", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {} });
        await mgmt.start();
        try {
            const s = await openApproval(h);
            // One read field on every surface: the approval row's mayAnswer.
            const view = await mgmt.readWorkflow(s.workflowId, {}, { principal: OWNER, originatingSessionId: s.parentId });
            expect(view.personCommands.approvals).toBeUndefined();
            expect(row(view, s).approval).toMatchObject({ mayAnswer: true, answerReason: null });
            const notOwner = "Only the pinned owner, while still the Workflow's owner, can answer.";
            const other = await mgmt.readWorkflow(s.workflowId, {}, { principal: { provider: "test", subject: "someone-else" } });
            expect(other.personCommands.approvals).toBeUndefined();
            expect(row(other, s).approval).toMatchObject({ mayAnswer: false, answerReason: notOwner });
            await expect(mgmt.updateWorkflow(s.workflowId, answer(s, "approved", "other-approve"), { principal: { provider: "test", subject: "someone-else" } }))
                .rejects.toMatchObject({ code: "FORBIDDEN" });

            // A caller-supplied originating session is not verified, so it is not recorded: viaSessionId is null.
            const person = await mgmt.updateWorkflow(s.workflowId, answer(s, "approved", "person-approve"),
                { principal: OWNER, originatingSessionId: s.parentId });
            expect(person).toMatchObject({ decision: "approved", viaSessionId: null, replayed: false });

            const late = await s.update(answer(s, "rejected", "agent-late", "Too late."));
            expect(late).toMatchObject({ ok: false, error: { code: "APPROVAL_CLOSED" } });
            const run = await finished(h, s.runId);
            expect(run).toMatchObject({ terminalNodeId: "release", terminalOutcome: "succeeded" });
        } finally {
            await mgmt.stop();
            await h.stop();
        }
    });

    it("a page of older rows and one execution carry the approval row's answer, as the overview does", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {} });
        await mgmt.start();
        try {
            const parentId = randomUUID();
            await h.host.catalog.createSession(parentId, { owner: OWNER, ...rootBinding() });
            const context = { callerSessionId: parentId, host: h.host };
            const workflowId = randomUUID();
            await createWorkflow(h.host, { workflowSessionId: workflowId, parentSessionId: parentId, yaml: BRANCHED,
                actor: ACTOR, operationId: "start", start: { inputs: {} } });
            const read = async args => JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId, ...args }, context));
            const overview = await until(async () => {
                const view = await read({ limit: 1 });
                return view.run?.nodeExecutions?.[0]?.stateId === "hold" ? view : null;
            }, "the sibling branch to enter a newer row");
            const open = overview.run.openExecutions.find(execution => execution.approval);
            expect(open.approval).toMatchObject({ status: "pending", mayAnswer: true, answerReason: null });
            const approvalId = open.approval.approvalId;
            const cursor = overview.run.pages.executions.nextCursor;
            const notOwner = "Only the pinned owner, while still the Workflow's owner, can answer.";

            const page = await read({ cursor, limit: 50 });
            expect(page.approvals).toBeUndefined();
            expect(page.items.find(item => item.approval?.approvalId === approvalId).approval)
                .toMatchObject({ mayAnswer: true, answerReason: null });
            const single = await read({ execution_id: approvalId });
            expect(single.execution.approval).toMatchObject({ approvalId, mayAnswer: true, answerReason: null });

            for (const [principal, mayAnswer] of [[OWNER, true], [{ provider: "test", subject: "someone-else" }, false]]) {
                const one = await mgmt.readWorkflow(workflowId, { executionId: approvalId }, { principal });
                expect(one.execution.approval).toMatchObject({ mayAnswer, answerReason: mayAnswer ? null : notOwner });
                const older = await mgmt.readWorkflow(workflowId, { cursor, limit: 50 }, { principal });
                expect(older.items.find(item => item.approval?.approvalId === approvalId).approval)
                    .toMatchObject({ mayAnswer, answerReason: mayAnswer ? null : notOwner });
            }

            await s_answer(h, context, workflowId, overview.run.runId, open.approval);
            const closed = await read({ execution_id: approvalId });
            expect(closed.execution.approval).toMatchObject({ status: "approved", mayAnswer: false,
                answerReason: "This approval no longer accepts a new answer." });
        } finally {
            await mgmt.stop();
            await h.stop();
        }
    });

    // Build 4 guard: with no approval_respond, the server stamps the row false on the overview and on a slice alike.
    it("with no approval_respond the row says mayAnswer false on the overview, a page and one execution", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const options = { store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema };
        const on = new PilotSwarmManagementClient({ ...options, workflowCommands: {} });
        const off = new PilotSwarmManagementClient({ ...options, workflowCommands: null });
        await on.start();
        await off.start();
        try {
            const parentId = randomUUID();
            await h.host.catalog.createSession(parentId, { owner: OWNER, ...rootBinding() });
            const context = { callerSessionId: parentId, host: h.host };
            const workflowId = randomUUID();
            await createWorkflow(h.host, { workflowSessionId: workflowId, parentSessionId: parentId, yaml: BRANCHED,
                actor: ACTOR, operationId: "start", start: { inputs: {} } });
            const overview = await until(async () => {
                const view = JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId, limit: 1 }, context));
                return view.run?.nodeExecutions?.[0]?.stateId === "hold" ? view : null;
            }, "the sibling branch to enter a newer row");
            const approvalId = overview.run.openExecutions.find(execution => execution.approval).approval.approvalId;
            const cursor = overview.run.pages.executions.nextCursor;
            const rows = view => [...(view.run?.nodeExecutions ?? []), ...(view.run?.openExecutions ?? []), ...(view.items ?? []),
                ...(view.execution ? [view.execution] : [])].filter(row => row.approval?.approvalId === approvalId).map(row => row.approval);
            const refused = { mayAnswer: false, answerReason: "This Workflow does not accept a person's approval answer." };
            for (const [client, expected] of [[on, { mayAnswer: true, answerReason: null }], [off, refused]]) {
                const top = await client.readWorkflow(workflowId, { limit: 1 }, { principal: OWNER });
                expect((top.personCommands?.operations ?? []).includes("approval_respond")).toBe(expected.mayAnswer);
                for (const read of [top, await client.readWorkflow(workflowId, { cursor, limit: 50 }, { principal: OWNER }),
                    await client.readWorkflow(workflowId, { executionId: approvalId }, { principal: OWNER })]) {
                    expect(rows(read).length).toBeGreaterThan(0);
                    for (const approval of rows(read)) expect(approval).toMatchObject({ status: "pending", ...expected });
                }
            }
        } finally {
            await off.stop();
            await on.stop();
            await h.stop();
        }
    });

    it("one operation_id retried through another surface replays the first receipt; a changed answer conflicts", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {} });
        await mgmt.start();
        const sql = new pg.Pool({ connectionString: env.store, max: 1 });
        try {
            const s = await openApproval(h);
            const { ok, ...first } = await s.update(answer(s, "approved", "shared-op"));
            expect(first).toMatchObject({ decision: "approved", viaSessionId: s.parentId, replayed: false });
            // viaSessionId is not in the request digest: the person's retry of the same command replays the session's receipt.
            const retried = await mgmt.updateWorkflow(s.workflowId, answer(s, "approved", "shared-op"), { principal: OWNER });
            expect(retried).toEqual({ ...first, replayed: true });
            await expect(mgmt.updateWorkflow(s.workflowId, answer(s, "rejected", "shared-op", "Changed."), { principal: OWNER }))
                .rejects.toMatchObject({ code: "OPERATION_CONFLICT" });
            // A receipt stored before viaSessionId existed replays with viaSessionId null.
            const schema = `"${env.cmsSchema.replace(/"/g, '""')}"`;
            const { rows } = await sql.query(`SELECT receipt FROM ${schema}.workflow_operations WHERE workflow_session_id=$1 AND operation_id='shared-op'`,
                [s.workflowId]);
            // It also carries the owner's identity as it was stored; every replay shows a person (approvalReceiptView).
            const { viaSessionId, ...legacy } = JSON.parse(rows[0].receipt);
            await sql.query(`UPDATE ${schema}.workflow_operations SET receipt=$3 WHERE workflow_session_id=$1 AND operation_id=$2`,
                [s.workflowId, "shared-op", JSON.stringify({ ...legacy, decidedBy: { ...OWNER, displayName: null } })]);
            const replayed = await mgmt.updateWorkflow(s.workflowId, answer(s, "approved", "shared-op"), { principal: OWNER });
            expect(replayed).toEqual({ ...first, viaSessionId: null, replayed: true });
            expect(JSON.stringify(replayed)).not.toContain(OWNER.subject);
        } finally {
            await sql.end();
            await mgmt.stop();
            await h.stop();
        }
    });

    it("every read judges the deadline and the branch by PostgreSQL's clock, as the answer does; a Workflow's read says it cannot answer", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, workflowCommands: {} });
        await mgmt.start();
        const sql = new pg.Pool({ connectionString: env.store, max: 1 });
        const schema = `"${env.cmsSchema.replace(/"/g, '""')}"`;
        const readDeadlines = WorkflowStore.prototype.readNodeDeadlines;
        try {
            const parentId = randomUUID();
            await h.host.catalog.createSession(parentId, { owner: OWNER, ...rootBinding() });
            const context = { callerSessionId: parentId, host: h.host };
            const workflowId = randomUUID();
            await createWorkflow(h.host, { workflowSessionId: workflowId, parentSessionId: parentId, yaml: BRANCHED,
                actor: ACTOR, operationId: "start", start: { inputs: {} } });
            const read = async args => JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId, ...args }, context));
            const overview = await until(async () => {
                const view = await read({ limit: 1 });
                return view.run?.nodeExecutions?.[0]?.stateId === "hold" ? view : null;
            }, "the sibling branch to enter a newer row");
            const open = overview.run.openExecutions.find(execution => execution.approval);
            const { approvalId, contextSha256 } = open.approval;
            const parallelId = open.branch?.parallelNodeExecutionId;
            expect(typeof parallelId).toBe("string");
            const cursor = overview.run.pages.executions.nextCursor;
            const at = expr => `to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
            const { rows: [deadline] } = await sql.query(`SELECT ${at("deadline_at")} AS d, ${at("deadline_at - interval '1 microsecond'")} AS before
                FROM ${schema}.workflow_node_executions WHERE node_execution_id=$1`, [approvalId]);

            // A Workflow (the child_workflows tool) reads the approval row as one it cannot answer.
            const child = JSON.parse(await childWorkflowsFromTool({ operation: "read", workflow_id: workflowId },
                { callerWorkflowSessionId: parentId, host: h.host }));
            expect([...child.run.nodeExecutions, ...child.run.openExecutions].find(execution => execution.approval?.approvalId === approvalId).approval)
                .toMatchObject({ mayAnswer: false, answerReason: "Only the pinned owner, while still the Workflow's owner, can answer." });

            const approvalsIn = view => (view.run ? [...view.run.nodeExecutions, ...view.run.openExecutions] : [...(view.items ?? []), view.execution])
                .filter(execution => execution?.approval?.approvalId === approvalId).map(execution => execution.approval);
            // The approval as the six reads show it (the session's and the owner's overview, page and execution), with PostgreSQL's
            // clock frozen at `instant` and this host's clock reading `hostNow`, which no read may use.
            const shown = async (instant, hostNow) => {
                const judged = vi.spyOn(WorkflowStore.prototype, "readNodeDeadlines")
                    .mockImplementation(function (ids) { return readDeadlines.call(this, ids, instant); });
                vi.spyOn(Date, "now").mockReturnValue(hostNow);
                try {
                    const views = [await read({ limit: 1 }), await read({ cursor, limit: 50 }), await read({ execution_id: approvalId }),
                        await mgmt.readWorkflow(workflowId, {}, { principal: OWNER }),
                        await mgmt.readWorkflow(workflowId, { cursor, limit: 50 }, { principal: OWNER }),
                        await mgmt.readWorkflow(workflowId, { executionId: approvalId }, { principal: OWNER })];
                    expect(judged.mock.calls.length).toBe(6);
                    return views.map(view => {
                        const rows = approvalsIn(view);
                        expect(rows.length).toBeGreaterThan(0);
                        return rows;
                    }).flat();
                } finally {
                    vi.restoreAllMocks();
                }
            };
            const hour = 3_600_000;
            const dMs = Date.parse(deadline.d);
            // One microsecond before the deadline every read takes an answer, though this host's clock is an hour past it.
            for (const approval of await shown(deadline.before, dMs + hour)) expect(approval).toMatchObject({ mayAnswer: true, answerReason: null });
            // At the deadline instant every read refuses, as respond() does (deadline_at <= now), though this host's clock is an hour before it.
            for (const approval of await shown(deadline.d, dMs - hour)) {
                expect(approval).toMatchObject({ mayAnswer: false, answerReason: "The approval deadline has passed." });
            }

            const answerAt = async (instant, operationId) => {
                vi.spyOn(WorkflowApprovalStore.prototype, "clock").mockResolvedValue(instant);
                try {
                    return JSON.parse(await updateWorkflowFromTool({ workflow_id: workflowId, operation: "approval_respond", operation_id: operationId,
                        run_id: overview.run.runId, approval_id: approvalId, context_sha256: contextSha256, decision: "approved" }, context));
                } finally {
                    vi.restoreAllMocks();
                }
            };
            // The branch's parallel row past its own deadline (still days away, so the run never acts on it): the branch is closed.
            const { rows: [parallel] } = await sql.query(`SELECT deadline_at::text AS d FROM ${schema}.workflow_node_executions WHERE node_execution_id=$1`, [parallelId]);
            await sql.query(`UPDATE ${schema}.workflow_node_executions SET deadline_at=$2::timestamptz - interval '1 second' WHERE node_execution_id=$1`,
                [parallelId, deadline.d]);
            for (const approval of await shown(deadline.before, dMs - hour)) {
                expect(approval).toMatchObject({ mayAnswer: false, answerReason: "This approval no longer accepts a new answer." });
            }
            expect(await answerAt(deadline.before, "branch-closed")).toMatchObject({ ok: false, error: { code: "APPROVAL_CLOSED" } });
            await sql.query(`UPDATE ${schema}.workflow_node_executions SET deadline_at=$2::timestamptz WHERE node_execution_id=$1`, [parallelId, parallel.d]);

            expect(await answerAt(deadline.d, "at-deadline")).toMatchObject({ ok: false, error: { code: "APPROVAL_EXPIRED" } });
        } finally {
            vi.restoreAllMocks();
            await sql.end();
            await mgmt.stop();
            await h.stop();
        }
    });

    it("an approval whose branch parent row is missing is closed", async () => {
        const view = { run: { runId: "r1", nodeExecutions: [{ nodeExecutionId: "a1", branch: { parallelNodeExecutionId: "p1" },
            approval: { approvalId: "a1", status: "pending", viewerIsPinnedOwner: true } }], openExecutions: [] } };
        const store = { readRun: async () => ({ runId: "r1", mode: "live", status: "running", stop: null }),
            readNodeDeadlines: async () => new Map([["a1", { state: "pending", due: false }]]) };
        const state = await workflowApprovalState(store, view);
        expect(state).toMatchObject({ due: { a1: false }, parents: { p1: false } });
        workflowApprovalAnswers(view, { callerIsOwner: true, state });
        expect(view.run.nodeExecutions[0].approval).toMatchObject({ mayAnswer: false, answerReason: "This approval no longer accepts a new answer." });
    });
});
