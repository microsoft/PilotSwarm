/**
 * Row 10 on the real PostgreSQL store: messages between session trees follow the deployment's cross-tree rule
 * (canMessage; without one only default -> default crosses), at entry (enqueue and wake) and again at release after a
 * resume. Canvas ancestor access is decided by verified ancestry, root and identity, never by messaging permission.
 *
 * Only the duroxide client is a stand-in (the queue edge): it counts enqueues, which are the wakes. Identities, rows,
 * roots, the interaction decision and the release activity are the real code against the real store.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    registerIdentity, registerInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
    ownerTokenBrokerProvider, admitIdentityRoot,
} from "../../src/identity-registry.ts";
import {
    sendInternalSessionMessage, replyInternalSessionMessage, resetSessionMessageRateLimitsForTests,
} from "../../src/session-messages.ts";
import { checkSessionInteraction } from "../../src/identity-sessions.ts";
import { registerActivities } from "../../src/session-proxy.ts";
import { createCanvasOperations } from "../../src/canvas-operations.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import { WORKFLOW_ACTIVITIES, registerWorkflow, workflowLiveControllerInstanceId } from "../../src/workflow/runtime.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { sendWorkflowInputFromTool } from "../../src/workflow/tools.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const ACTOR = { kind: "system", name: "identity-req-messaging-test" };
const SIGNALS = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: identity-req-signals, version: "1.0.0" }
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
    transition: { next: { sent: hear, failure: failed } }
  hear:
    type: messaging
    mode: receive
    contract: Note@1
    transition: { next: { received: done } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;
const TIMEOUT = 120_000;
const OWNED = "personal";
/** The predicate reads this each call (its source, and so the fingerprint, never changes). */
const policy = { cross: "default-only" };

function configure() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: OWNED, label: "Personal", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "req-messaging-1", canMessage: ({ senderIdentityId, targetIdentityId }) => {
        if (policy.cross === "all") return true;
        if (policy.cross === "none") return false;
        return senderIdentityId === "default" && targetIdentityId === "default";
    } });
    sealIdentityRegistry({ env: {} });
}
beforeEach(() => { policy.cross = "default-only"; configure(); });
afterAll(() => resetIdentityRegistryForTests());

async function fixture(env) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const alice = { provider: "test", subject: `alice-${randomUUID()}` };
    const ids = {};
    const root = async (name, identityId) => {
        const id = randomUUID();
        ids[name] = id;
        await catalog.createSession(id, identityId === OWNED
            ? { owner: alice, identityMode: "user", ...rootBinding(OWNED), identityAdmission: admitIdentityRoot(id, OWNED) }
            : { owner: alice, ...rootBinding() });
        return id;
    };
    const child = async (name, parent) => { const id = randomUUID(); ids[name] = id; await catalog.createSession(id, { parentSessionId: parent, owner: alice }); return id; };
    await root("me1", OWNED);
    await root("me2", OWNED);
    await child("me1child", ids.me1);
    await root("d1", "default");
    await root("d2", "default");
    const wf = randomUUID();
    ids.me1wf = wf;
    expect(await catalog.createWorkflowSession(wf, { parentSessionId: ids.me1, owner: alice, creationConfig: { workflow: { requestSha256: "x" } } })).toEqual({ created: true });
    const enqueued = [];
    const duroxideClient = {
        getStatus: async () => ({ status: "Running" }),
        getInstanceInfo: async () => ({ orchestrationVersion: "1.0.90" }),
        enqueueEvent: async (instance, queue, payload) => { enqueued.push({ instance, queue, ...JSON.parse(payload) }); },
    };
    const handlers = {};
    registerActivities({ registerActivity: (name, fn) => { handlers[name] = fn; } }, {}, null, undefined, catalog);
    const ctx = { traceInfo() {}, traceWarn() {} };
    const release = async (recipientSessionId, item) => (await handlers.releaseSessionMessages(ctx,
        { recipientSessionId, items: [{ clientMessageIds: item.clientMessageIds, sender: item.sender, prompt: item.prompt, provenOlder: false }] })).decisions[0];
    const runtime = { catalog, duroxideClient };
    const send = async (from, to, extra = {}) => {
        resetSessionMessageRateLimitsForTests();
        const before = enqueued.length;
        try {
            await sendInternalSessionMessage(runtime, { fromSessionId: ids[from], toSessionId: ids[to], subject: "s", body: "same payload", ...extra });
        } catch (error) {
            return { refused: error, wakes: enqueued.length - before };
        }
        return { item: enqueued.at(-1), wakes: enqueued.length - before };
    };
    const reply = async (from, to) => {
        resetSessionMessageRateLimitsForTests();
        const before = enqueued.length;
        try {
            await replyInternalSessionMessage(runtime, { requestId: "r1", fromSessionId: ids[from], toSessionId: ids[to], body: "answer" });
        } catch (error) {
            return { refused: error, wakes: enqueued.length - before };
        }
        return { item: enqueued.at(-1), wakes: enqueued.length - before };
    };
    const pool = new pg.Pool({ connectionString: env.store, max: 2, connectionTimeoutMillis: 10_000 });
    const close = async () => { try { await catalog.close(); } finally { await pool.end(); } };
    return { catalog, ids, enqueued, send, reply, release, owner: alice, cmsSchema: env.cmsSchema, duroxideClient, pool, close };
}

/** Workflows with a run each, a recording session queue for the script path's deliver activity, and the agent tool. */
async function signalHarness(fx) {
    const store = fx.catalog.workflowStore();
    const compiled = compileWorkflow(SIGNALS);
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    const workflowUnder = async (parentSessionId) => {
        const workflowSessionId = randomUUID();
        const runId = randomUUID();
        expect(await fx.catalog.createWorkflowSession(workflowSessionId, { parentSessionId, owner: fx.owner,
            creationConfig: { workflow: { requestSha256: "req-signals" } } })).toEqual({ created: true });
        await store.createDefinition({
            workflowSessionId, parentSessionId, notifyParent: false, yaml: SIGNALS, compiled, actor: ACTOR,
            operationId: "create", requestSha256: "req-signals", publish: true, title: "Workflow: req signals",
            start: { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId),
                inputsText: "{}", kvText: "{}", testAgentMode: null },
        });
        return { workflowSessionId, runId };
    };
    const refusal = (code, winner) => ({ result: { outcome: code, resultKind: "runtime_error", valueText: canonicalJson({ code, message: code }), winner } });
    let ordinal = 0;
    const enterSend = async (wf, recipient) => {
        ordinal += 1;
        const exchangeId = nodeExecutionIdFor(wf.runId, "root", "tell", ordinal);
        const payloadText = canonicalJson({ note: `item ${ordinal}` });
        await store.enterNode({ runId: wf.runId, nodeExecutionId: exchangeId, scopeId: "root", nodeId: "tell", ordinal,
            nodeType: "messaging", predecessorId: null, arrivalRoute: null, inputText: payloadText, kvRevision: 1,
            waitSeconds: null, immediate: null, send: { recipient, contract: "Note@1", payloadText, correlationText: "{}",
                refused: { unavailable: refusal("unavailable", "controller"), forbidden: refusal("forbidden", "controller") } } });
        return exchangeId;
    };
    const enterReceive = async (wf) => {
        ordinal += 1;
        await store.enterNode({ runId: wf.runId, nodeExecutionId: nodeExecutionIdFor(wf.runId, "root", "hear", ordinal), scopeId: "root",
            nodeId: "hear", ordinal, nodeType: "messaging", predecessorId: null, arrivalRoute: null, inputText: "null", kvRevision: 1,
            waitSeconds: null, immediate: null, receive: { contract: "Note@1", from: null, refused: null, correlationText: "{}" } });
    };
    const q = async (sql, params) => (await fx.pool.query(sql.replaceAll("SCHEMA.", `"${fx.cmsSchema}".`), params)).rows;
    const outbox = (exchangeId) => q("SELECT recipient_session_id FROM SCHEMA.workflow_outbox WHERE exchange_id = $1", [exchangeId]);
    const outcome = async (exchangeId) => (await q("SELECT outcome FROM SCHEMA.workflow_node_executions WHERE node_execution_id = $1", [exchangeId]))[0]?.outcome;
    const inbox = (wf) => q("SELECT message_id FROM SCHEMA.workflow_inbox WHERE run_id = $1", [wf.runId]);
    // Script path: the runtime's deliver activity with a recording session queue (every recipient wake goes through it).
    const recipientWakes = [];
    const activities = {};
    const view = Object.create(store);
    let afterBegin = null;
    view.beginDelivery = async (...args) => { const out = await store.beginDelivery(...args); afterBegin?.(); return out; };
    registerWorkflow({ registerActivity: (name, fn) => { activities[name] = fn; }, registerOrchestrationVersioned: () => {} }, {
        store: view, catalog: fx.catalog, enabled: () => true,
        resolveToolBinding: async () => null, openToolExecutor: async () => { throw new Error("no tool runs here"); },
        authorizeParentNotification: async () => false, notifyParent: async () => {}, deleteSession: async () => {},
        sessionQueue: { status: async () => "Running", version: async () => "1.0.90",
            enqueue: async (sessionId, message) => { recipientWakes.push({ sessionId, message }); } },
    });
    const deliver = (wf, exchangeId) => activities[WORKFLOW_ACTIVITIES.deliver]({ getClient: () => ({}) },
        { runId: wf.runId, nodeExecutionId: exchangeId, controllerInstanceId: workflowLiveControllerInstanceId(wf.workflowSessionId) });
    // Agent path: send_workflow_input's handler; its wake is an enqueue on the duroxide client.
    const sendInput = async (from, wf) => JSON.parse(await sendWorkflowInputFromTool(
        { workflow_id: wf.workflowSessionId, contract: "Note@1", operation_id: randomUUID(), payload: { note: "in" } },
        { callerSessionId: fx.ids[from], host: { catalog: fx.catalog, store, duroxideClient: fx.duroxideClient } }));
    return { workflowUnder, enterSend, enterReceive, outbox, outcome, inbox, deliver, recipientWakes, sendInput,
        setAfterBegin: (fn) => { afterBegin = fn; } };
}

describe("identity-req-messaging (row 10, real store)", () => {
    it("Recheck every delivery", async () => {
        const env = getEnv();
        const fx = await fixture(env);
        try {
            // Same tree: the As Me root reaches its child once, and the release delivers it.
            const inTree = await fx.send("me1", "me1child");
            expect(inTree.wakes).toBe(1);
            expect(await fx.release(fx.ids.me1child, inTree.item)).toEqual({ allow: true });
            // The same payload to the owner's other As Me root: refused before enqueue; no wake, nothing to deliver.
            const other = await fx.send("me1", "me2");
            expect(other.refused).toBeTruthy();
            expect(other.wakes).toBe(0);
            // Replies take the reversed endpoints: inside the tree yes, from the other root no.
            expect((await fx.reply("me1child", "me1")).wakes).toBe(1);
            const otherReply = await fx.reply("me2", "me1");
            expect(otherReply.refused).toBeTruthy();
            expect(otherReply.wakes).toBe(0);
            // Workflow input at the worker boundary: from its own tree yes, from the other root no.
            await checkSessionInteraction(fx.catalog, fx.ids.me1child, fx.ids.me1wf, { action: "Workflow access", workflow: true, kind: "input" });
            await expect(checkSessionInteraction(fx.catalog, fx.ids.me2, fx.ids.me1wf, { action: "Workflow access", workflow: true, kind: "input" }))
                .rejects.toThrow(/another session tree/);
            // Default to default across trees: queued; released while the rule allows it.
            const dd = await fx.send("d1", "d2");
            expect(dd.wakes).toBe(1);
            expect(await fx.release(fx.ids.d2, dd.item)).toEqual({ allow: true });
            // After a resume under a rule that no longer allows it: the queued message is not delivered, and the sender
            // (only) is told.
            const queued = await fx.send("d1", "d2");
            policy.cross = "none";
            const decision = await fx.release(fx.ids.d2, queued.item);
            expect(decision.allow).toBe(false);
            const senderEvents = await fx.catalog.getSessionEvents(fx.ids.d1);
            expect(senderEvents.some((e) => e.eventType === "session.message_undelivered")).toBe(true);
            const recipientEvents = await fx.catalog.getSessionEvents(fx.ids.d2);
            expect(recipientEvents.some((e) => e.eventType === "session.message_undelivered")).toBe(false);
            // And a fresh send is refused at entry with no wake.
            const blocked = await fx.send("d1", "d2");
            expect(blocked.refused).toBeTruthy();
            expect(blocked.wakes).toBe(0);
        } finally {
            await fx.close();
        }
    }, TIMEOUT);

    it("Ancestry is independent of messaging", async () => {
        const env = getEnv();
        const fx = await fixture(env);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-req-canvas-"));
        try {
            policy.cross = "all";
            // Messaging across trees is now allowed for every pair ...
            expect((await fx.send("me1", "me2")).wakes).toBe(1);
            expect((await fx.send("d1", "d2")).wakes).toBe(1);
            // ... but a canvas reaches only a verified ancestor of the same tree and identity.
            const ops = (writer) => createCanvasOperations({ catalog: fx.catalog, artifactStore: null, factStore: null, writerSessionId: fx.ids[writer],
                workerNodeId: undefined, agentIdentity: null, mode: "agent" });
            const parent = await ops("me1child").showCanvas({ session_id: "parent" });
            expect(parent.error).toMatch(/nothing has been drawn in slot 1/);
            for (const [writer, target] of [["me1child", "me2"], ["d1", "d2"], ["me1", "d1"], ["d2", "me1"]]) {
                const out = await ops(writer).showCanvas({ session_id: fx.ids[target] });
                expect(out.error, `${writer} -> ${target}`).toMatch(/is not an ancestor of this session/);
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            await fx.close();
        }
    }, TIMEOUT);

    it("Denied Workflow signals: zero enqueue and zero wake (agent and script paths)", async () => {
        const env = getEnv();
        const fx = await fixture(env);
        try {
            const h = await signalHarness(fx);
            const wf1 = await h.workflowUnder(fx.ids.me1);
            const wfD = await h.workflowUnder(fx.ids.d1);
            await h.enterReceive(wf1);
            const wakesTo = (sessionId) => fx.enqueued.filter((e) => e.instance === `session-${sessionId}`).length;

            // Agent path, refused: the owner's other As Me root, and a default session, give the Workflow input.
            for (const from of ["me2", "d1"]) {
                const out = await h.sendInput(from, wf1);
                expect(out.ok, from).toBe(false);
                expect(out.error?.code, from).toBe("FORBIDDEN");
            }
            expect(await h.inbox(wf1)).toEqual([]);
            expect(wakesTo(wf1.workflowSessionId)).toBe(0);
            // Agent path, allowed control: a session of its own tree; one input, one wake of the waiting run.
            const ok = await h.sendInput("me1child", wf1);
            expect(ok.ok, JSON.stringify(ok)).toBe(true);
            expect(await h.inbox(wf1)).toHaveLength(1);
            expect(wakesTo(wf1.workflowSessionId)).toBe(1);

            // Script path, refused at entry: a send state to another tree writes no outbox row; deliver has nothing to send.
            for (const target of ["me2", "d2"]) {
                const x = await h.enterSend(wf1, fx.ids[target]);
                expect(await h.outbox(x), target).toEqual([]);
                expect(await h.outcome(x), target).toBe("forbidden");
            }
            // Script path, refused on a later attempt: entered while allowed, refused when the attempt is decided.
            policy.cross = "all";
            const later = await h.enterSend(wfD, fx.ids.d2);
            expect(await h.outbox(later)).toHaveLength(1);
            policy.cross = "none";
            await h.deliver(wfD, later);
            // Script path, refused at the last check before the enqueue (the rule changes after the attempt began).
            policy.cross = "all";
            const last = await h.enterSend(wfD, fx.ids.d2);
            h.setAfterBegin(() => { policy.cross = "none"; });
            await h.deliver(wfD, last);
            h.setAfterBegin(null);
            expect(h.recipientWakes).toEqual([]);
            // Script path, allowed control: inside the tree, one delivery and one recipient wake.
            policy.cross = "default-only";
            const inTree = await h.enterSend(wf1, fx.ids.me1child);
            await h.deliver(wf1, inTree);
            expect(h.recipientWakes.map((w) => w.sessionId)).toEqual([fx.ids.me1child]);
        } finally {
            await fx.close();
        }
    }, TIMEOUT);
});

describe("identity-req-messaging High 2: both parties resolve before enqueue or wake (real store)", () => {
    it("refuses send, request and reply with a missing or unreadable binding on either side; zero queue writes and wakes", async () => {
        const env = getEnv();
        const fx = await fixture(env);
        policy.cross = "all"; // permissive: only identity resolution can refuse
        const S = `"${fx.cmsSchema}".sessions`;
        // The identity columns are immutable by trigger; an older or damaged row is simulated with triggers off.
        const raw = async (sql, params = []) => {
            const client = await fx.pool.connect();
            try { await client.query("SET session_replication_role = replica"); await client.query(sql, params); }
            finally { await client.query("SET session_replication_role = DEFAULT").catch(() => {}); client.release(); }
        };
        // The message path writes nothing to the session catalog: its one write is the queue (the counting client).
        // So the no-write proof is a content fingerprint of every catalog table, not a row count of one table.
        // A failed read fails the test; it is never read as "unchanged".
        let tables = [];
        const fingerprint = async () => {
            const parts = [];
            for (const t of tables) {
                const { rows } = await fx.pool.query(
                    `SELECT count(*)::int AS n, coalesce(md5(string_agg(md5(x::text), ',' ORDER BY md5(x::text))), '') AS h FROM "${fx.cmsSchema}"."${t}" x`);
                parts.push(`${t}:${rows[0].n}:${rows[0].h}`);
            }
            return parts.join("|");
        };
        const attempt = async (op, from, to) => {
            const before = await fingerprint();
            const out = op === "reply" ? await fx.reply(from, to) : await fx.send(from, to, op === "request" ? { expectsResponse: true } : {});
            return { ...out, catalogChanged: (await fingerprint()) !== before };
        };
        const expectRefused = async (label, from, to) => {
            for (const op of ["send", "request", "reply"]) {
                const out = await attempt(op, from, to);
                expect(out.refused, `${label}: ${op}`).toBeTruthy();
                expect(String(out.refused?.message), `${label}: ${op}`).toMatch(/refused/);
                expect(out.wakes, `${label}: ${op}: zero enqueues/wakes`).toBe(0);
                expect(out.catalogChanged, `${label}: ${op}: no catalog write`).toBe(false);
            }
        };
        const expectAdmitted = async (label, from, to) => {
            for (const op of ["send", "request", "reply"]) {
                const out = await attempt(op, from, to);
                expect(out.refused?.message ?? null, `${label}: ${op}`).toBeNull();
                expect(out.wakes, `${label}: ${op}`).toBe(1);
            }
        };
        try {
            tables = (await fx.pool.query(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
                [fx.cmsSchema])).rows.map((r) => r.table_name);
            expect(tables).toContain("sessions");
            // The fingerprint sees a real catalog write: one changed column on one row moves it.
            {
                const before = await fingerprint();
                await raw(`UPDATE ${S} SET updated_at = updated_at + interval '1 second' WHERE session_id = $1`, [fx.ids.d1]);
                expect(await fingerprint(), "fingerprint detects a one-row catalog write").not.toBe(before);
            }
            // Positive controls on the real rows.
            await expectAdmitted("valid default -> default across trees", "d1", "d2");
            await expectAdmitted("valid same tree", "me1", "me1child");
            // A genuinely sessionless (trusted host/system) caller keeps its access.
            await expect(checkSessionInteraction(fx.catalog, null, fx.ids.d1, { kind: "send" })).resolves.toBeUndefined();

            // Unreadable target binding: a name no registered identity has.
            await raw(`UPDATE ${S} SET identity = 'removed-identity' WHERE session_id = $1`, [fx.ids.d2]);
            await expectRefused("unreadable target identity", "d1", "d2");
            // Unreadable sender/replier binding.
            await expectRefused("unreadable sender identity", "d2", "d1");
            // 3a-1: a legacy sentinel name is no registered identity, whatever its pin (the built-in one it was created
            // with, or the legacy key migration 0121 backfills): unresolved, so the message is refused both ways.
            await raw(`UPDATE ${S} SET identity = '@legacy-default' WHERE session_id = $1`, [fx.ids.d2]);
            await expectRefused("legacy sentinel name (built-in pin)", "d1", "d2");
            await raw(`UPDATE ${S} SET identity_binding = 'legacy:ambient' WHERE session_id = $1`, [fx.ids.d2]);
            await expectRefused("legacy sentinel name (legacy pin)", "d1", "d2");
            await expectRefused("legacy sentinel sender/replier", "d2", "d1");

            // Missing binding: an older catalog row with no identity mode (the column constraint is lifted for the test).
            await raw(`ALTER TABLE ${S} ALTER COLUMN identity_mode DROP NOT NULL`);
            await raw(`UPDATE ${S} SET identity_mode = NULL WHERE session_id = $1`, [fx.ids.d2]);
            expect(await fx.catalog.getSessionIdentity(fx.ids.d2)).toBeNull();
            expect(await fx.catalog.getSession(fx.ids.d2)).toBeTruthy();
            await expectRefused("missing target identity", "d1", "d2");
            await expectRefused("missing sender/replier identity", "d2", "d1");

            // Lookup support unavailable: the same real catalog without its identity lookup.
            const noLookup = new Proxy(fx.catalog, { get: (target, prop) => (prop === "getSessionIdentity" || prop === "getSessionIdentities" ? undefined : Reflect.get(target, prop, target)) });
            const before = fx.enqueued.length;
            resetSessionMessageRateLimitsForTests();
            await expect(sendInternalSessionMessage({ catalog: noLookup, duroxideClient: fx.duroxideClient },
                { fromSessionId: fx.ids.d1, toSessionId: fx.ids.me1, subject: "s", body: "b" })).rejects.toMatchObject({ code: "IDENTITY_LOOKUP_UNAVAILABLE" });
            resetSessionMessageRateLimitsForTests();
            await expect(replyInternalSessionMessage({ catalog: noLookup, duroxideClient: fx.duroxideClient },
                { requestId: "r1", fromSessionId: fx.ids.d1, toSessionId: fx.ids.me1, body: "b" })).rejects.toMatchObject({ code: "IDENTITY_LOOKUP_UNAVAILABLE" });
            expect(fx.enqueued.length - before, "lookup unavailable: zero enqueues/wakes").toBe(0);
        } finally {
            await raw(`DELETE FROM ${S} WHERE identity_mode IS NULL`).catch(() => {});
            await raw(`ALTER TABLE ${S} ALTER COLUMN identity_mode SET NOT NULL`).catch(() => {});
            await fx.close();
        }
    }, TIMEOUT);
});
