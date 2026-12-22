/**
 * On the real PostgreSQL store: Workflow session-to-session messaging never crosses a
 * Run-as-me tree. With synthetic identities (two Run-as-me trees of one principal, and managed sessions of the same
 * owner), a send is refused at entry (no outbox row, so no delivery and no wake), a pending delivery to a session of
 * another tree is refused on every attempt (a retry included), a durable intake claim across trees writes nothing,
 * and typed input is refused in both directions. Inside one tree, and between managed sessions, nothing changes.
 *
 * No worker, model or cluster credential is used.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson, sha256Hex } from "../../src/workflow/json.ts";
import { intakeEnvelopeSha256 } from "../../src/workflow/intake.ts";
import { runWorkflowIntakeClaim } from "../../src/workflow/intake-activities.ts";
import { workflowLiveControllerInstanceId } from "../../src/workflow/runtime.ts";
import { WORKFLOW_INBOX_LIMITS, WorkflowStore, nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { configureUserSessionSettings, parseUserSessionSettings } from "../../src/user-session-settings.ts";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { admittedUserRoot, registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { rootBinding } from "../helpers/identity-root-src.js";

// These cases cover the isolated interaction setting; the unconfigured default is open.
configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_INTERACTION: "isolated" }));

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ACTOR = { kind: "system", name: "identity-workflow-messaging-test" };
const SENDS = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: identity-sends, version: "1.0.0" }
initial: tell
contracts:
  Note@1: { schema: true }
states:
  tell:
    type: messaging
    mode: send
    recipient: { parent: true }
    contract: Note@1
    input: { note: "hello" }
    transition: { next: { sent: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

// The deployment registers user (Run-as-me). This suite runs the SDK from src, so it sets src's registry (the shared
// helper in ../helpers/identity-registry.mjs drives dist's): { default, user } when on, { default } otherwise.
function useRunAsMeRegistry(on = true) { resetIdentityRegistryForTests(); if (on) registerRunAsMeIdentities(); }
beforeAll(() => useRunAsMeRegistry());
afterAll(() => useRunAsMeRegistry(false));

async function fixture(env) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    const pool = new pg.Pool({ connectionString: env.store, max: 4, connectionTimeoutMillis: 10_000, statement_timeout: 15_000, lock_timeout: 10_000 });
    const store = new WorkflowStore(pool, env.cmsSchema);
    const q = async (sql, params = []) => (await pool.query(sql.replaceAll("SCHEMA.", `"${env.cmsSchema}".`), params)).rows;
    const close = async () => { try { await catalog.close(); } finally { await pool.end(); } };
    await catalog.initialize();
    const ALICE = { provider: "test", subject: `alice-${randomUUID()}` };
    const id = () => randomUUID();
    const s = { rootA: id(), childA: id(), rootA2: id(), childA2: id(), managedA: id(), managedA2: id() };
    await catalog.createSession(s.rootA, admittedUserRoot(s.rootA, { owner: ALICE }));
    await catalog.createSession(s.childA, { parentSessionId: s.rootA, owner: ALICE });
    await catalog.createSession(s.rootA2, admittedUserRoot(s.rootA2, { owner: ALICE }));
    await catalog.createSession(s.childA2, { parentSessionId: s.rootA2, owner: ALICE });
    await catalog.createSession(s.managedA, { owner: ALICE, ...rootBinding() });
    await catalog.createSession(s.managedA2, { owner: ALICE, ...rootBinding() });
    const compiled = compileWorkflow(SENDS);
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    const workflow = async parentSessionId => {
        const workflowSessionId = id();
        const runId = id();
        expect(await catalog.createWorkflowSession(workflowSessionId, { parentSessionId, owner: ALICE,
            creationConfig: { workflow: { requestSha256: "identity-messaging" } } })).toEqual({ created: true });
        await store.createDefinition({
            workflowSessionId, parentSessionId, notifyParent: false, yaml: SENDS, compiled, actor: ACTOR,
            operationId: "create", requestSha256: "identity-messaging", publish: true, title: "Workflow: identity messaging",
            start: { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId),
                inputsText: "{}", kvText: "{}", testAgentMode: null },
        });
        return { workflowSessionId, runId };
    };
    const wfA = await workflow(s.rootA);
    const wfM = await workflow(s.managedA);
    const identity = async sessionId => (await q("SELECT identity_mode, COALESCE(root_session_id, session_id) AS root FROM SCHEMA.sessions WHERE session_id = $1", [sessionId]))[0];
    // The synthetic identities are what the test claims they are.
    expect(await identity(wfA.workflowSessionId)).toEqual({ identity_mode: "user", root: s.rootA });
    expect(await identity(s.childA2)).toEqual({ identity_mode: "user", root: s.rootA2 });
    expect(await identity(wfM.workflowSessionId)).toEqual({ identity_mode: "default", root: s.managedA });
    const refusal = (code, winner) => ({ result: { outcome: code, resultKind: "runtime_error",
        valueText: canonicalJson({ code, message: code }), winner } });
    let ordinal = 0;
    const enter = async (wf, recipient) => {
        ordinal += 1;
        const exchangeId = nodeExecutionIdFor(wf.runId, "root", "tell", ordinal);
        const payloadText = canonicalJson({ note: `item ${ordinal}` });
        const entered = await store.enterNode({ runId: wf.runId, nodeExecutionId: exchangeId, scopeId: "root", nodeId: "tell", ordinal,
            nodeType: "messaging", predecessorId: null, arrivalRoute: null, inputText: payloadText, kvRevision: 1,
            waitSeconds: null, immediate: null, send: { recipient, contract: "Note@1", payloadText, correlationText: "{}",
                refused: { unavailable: refusal("unavailable", "controller"), forbidden: refusal("forbidden", "controller") } } });
        return { exchangeId, payloadText, entered };
    };
    const outbox = async exchangeId => q("SELECT recipient_session_id, attempts, state FROM SCHEMA.workflow_outbox WHERE exchange_id = $1", [exchangeId]);
    const node = async exchangeId => (await q("SELECT outcome FROM SCHEMA.workflow_node_executions WHERE node_execution_id = $1", [exchangeId]))[0];
    /** A message written while its recipient was allowed, then pointed at another session (a row from before this rule). */
    const retarget = async (exchangeId, recipient) => {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SET LOCAL session_replication_role = replica");
            await client.query(`UPDATE "${env.cmsSchema}".workflow_outbox SET recipient_session_id = $2 WHERE exchange_id = $1`, [exchangeId, recipient]);
            await client.query("COMMIT");
        } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    };
    const delivery = wf => ({
        refused: { unavailable: refusal("unavailable", "delivery"), forbidden: refusal("forbidden", "delivery") }, ended: null,
        delivered: { stateId: "tell", projection: () => ({ sessionId: wf.workflowSessionId }) },
    });
    const input = (wf, senderSessionId) => store.acceptInput({
        workflowSessionId: wf.workflowSessionId, runId: wf.runId, messageId: id(), senderSessionId, operationId: id(),
        requestSha256: sha256Hex(id()), contract: "Note@1", correlationText: canonicalJson({}), payloadText: canonicalJson({ note: "in" }),
        ttlSeconds: 60, limits: WORKFLOW_INBOX_LIMITS,
    });
    const inbox = async wf => q("SELECT message_id FROM SCHEMA.workflow_inbox WHERE run_id = $1", [wf.runId]);
    return { catalog, store, q, s, wfA, wfM, enter, outbox, node, retarget, delivery, input, inbox, close };
}

describe("Workflow messaging stays inside its Run-as-me tree (store)", () => {
    it("a send to a session outside the tree, or across identity modes, is refused at entry: no outbox row, no delivery", { timeout: TIMEOUT }, async () => {
        const h = await fixture(getEnv());
        try {
            for (const [wf, recipient, what] of [
                [h.wfA, h.s.managedA, "Run-as-me Workflow -> managed session of the same owner"],
                [h.wfA, h.s.childA2, "Run-as-me Workflow -> another Run-as-me tree of the same principal"],
                [h.wfA, h.s.rootA2, "Run-as-me Workflow -> another Run-as-me root"],
                [h.wfM, h.s.rootA, "managed Workflow -> Run-as-me session of the same owner"],
            ]) {
                const sent = await h.enter(wf, recipient);
                expect(await h.outbox(sent.exchangeId), what).toEqual([]);
                expect((await h.node(sent.exchangeId))?.outcome, what).toBe("forbidden");
            }
        } finally { await h.close(); }
    });

    it("a send inside the tree, and between managed sessions, is delivered as before", { timeout: TIMEOUT }, async () => {
        const h = await fixture(getEnv());
        try {
            for (const [wf, recipient] of [[h.wfA, h.s.childA], [h.wfA, h.s.rootA], [h.wfM, h.s.managedA2], [h.wfM, h.s.managedA]]) {
                const sent = await h.enter(wf, recipient);
                expect(sent.entered).toMatchObject({ admitted: true, inserted: true });
                expect(await h.outbox(sent.exchangeId)).toHaveLength(1);
                expect(await h.store.beginDelivery(sent.exchangeId, h.delivery(wf))).toMatchObject({ kind: "deliver", message: { attempts: 1 } });
            }
        } finally { await h.close(); }
    });

    it("a pending delivery to another tree is refused on its attempt and on a retry; nothing is delivered", { timeout: TIMEOUT }, async () => {
        const h = await fixture(getEnv());
        try {
            for (const target of [h.s.managedA, h.s.childA2]) {
                const sent = await h.enter(h.wfA, h.s.childA);
                await h.retarget(sent.exchangeId, target);
                const first = await h.store.beginDelivery(sent.exchangeId, h.delivery(h.wfA));
                expect(first.kind).not.toBe("deliver");
                const retry = await h.store.beginDelivery(sent.exchangeId, h.delivery(h.wfA));
                expect(retry.kind).not.toBe("deliver");
                expect((await h.outbox(sent.exchangeId))[0]?.attempts ?? 0).toBe(0);
                expect((await h.node(sent.exchangeId))?.outcome).toBe("forbidden");
            }
        } finally { await h.close(); }
    });

    it("a durable intake claim by a session of another tree is not accepted and writes nothing", { timeout: TIMEOUT }, async () => {
        const h = await fixture(getEnv());
        try {
            const sent = await h.enter(h.wfA, h.s.childA);
            expect(await h.q(`UPDATE SCHEMA.workflow_outbox SET attempts = attempts + 1, last_attempt_at = clock_timestamp(),
                intake_mode = 'durable', attempt_token = $2 WHERE exchange_id = $1 AND attempts = 0 RETURNING attempts`, [sent.exchangeId, randomUUID()]))
                .toEqual([{ attempts: 1 }]);
            await h.retarget(sent.exchangeId, h.s.managedA);
            const fields = { v: 1, exchangeId: sent.exchangeId, workflowSessionId: h.wfA.workflowSessionId, runId: h.wfA.runId,
                recipientSessionId: h.s.managedA, contract: "Note@1", payloadSha256: sha256Hex(sent.payloadText) };
            const result = await runWorkflowIntakeClaim({ store: h.store, sleep: async () => {} }, {
                recipientSessionId: h.s.managedA, envelope: { ...fields, envelopeSha256: intakeEnvelopeSha256(fields) },
                claimId: "claim-1", mode: "accept" }, () => {});
            expect(result).toMatchObject({ ok: true, result: { result: "unverified" } });
            expect(await h.q("SELECT exchange_id FROM SCHEMA.workflow_intake WHERE exchange_id = $1", [sent.exchangeId])).toEqual([]);
        } finally { await h.close(); }
    });

    it("typed input across trees or identity modes is refused in both directions; inside the tree it is accepted", { timeout: TIMEOUT }, async () => {
        const h = await fixture(getEnv());
        try {
            for (const [wf, sender] of [[h.wfA, h.s.managedA], [h.wfA, h.s.childA2], [h.wfA, h.s.rootA2], [h.wfM, h.s.rootA], [h.wfM, h.s.childA]]) {
                await expect(h.input(wf, sender)).rejects.toMatchObject({ code: "FORBIDDEN" });
            }
            expect(await h.inbox(h.wfA)).toEqual([]);
            expect(await h.inbox(h.wfM)).toEqual([]);
            await expect(h.input(h.wfA, h.s.childA)).resolves.toMatchObject({ replayed: false });
            await expect(h.input(h.wfM, h.s.managedA2)).resolves.toMatchObject({ replayed: false });
        } finally { await h.close(); }
    });
});
