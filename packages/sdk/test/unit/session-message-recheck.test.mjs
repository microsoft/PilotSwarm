/**
 * Identity model step A, Security finding 2 (queued session messages; orchestration 1.0.90):
 * - a session message carries its admission (operation, configuration fingerprint, sending session) and is sent only
 *   to a recipient whose session version rechecks queued messages; an older or unknown one gets nothing;
 * - the recheck refuses a changed configuration, a deleted or missing party, a refused pair, a malformed admission, a
 *   sender that is not the admission's, and a message without an admission unless an older execution carried it;
 * - a refusal records only its fixed reason, on the sending session, never on the recipient, never the text;
 * - round 5: the class of a queued item comes from its stamped sender and ids, never a header alone; carryover with no
 *   trusted origin is quarantined; a Workflow send's message or request is rechecked against its outbox row.
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla
 *
 * Run: node --test test/unit/session-message-recheck.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    parseSessionMessageAdmission, recheckQueuedSessionMessage, replyInternalSessionMessage, resetSessionMessageRateLimitsForTests,
    sendInternalSessionMessage, sessionMessageAdmissionId, SESSION_MESSAGE_REFUSALS as R, queuedMessageClassOf, recheckQueuedWorkflowMessage,
} from "../../dist/session-messages.js";
import { registerActivities } from "../../dist/session-proxy.js";
import {
    ambientProvider, registerIdentity, registerInteractionPolicy, resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../dist/identity-registry.js";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const managed = id => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" });

/** One configuration whose pair rule reads `policy.allow` each time it is applied. */
function configure(t, policy, version = "msg-1") {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerInteractionPolicy(() => (policy.allow ? "allow" : { refuse: "EXAMPLE_REFUSED" }), { refusalCodes: ["EXAMPLE_REFUSED"], version });
    sealIdentityRegistry();
    t.after(resetIdentityRegistryForTests);
}

function catalog(live = { [A]: managed(A), [B]: managed(B) }) {
    const events = [];
    return {
        events, live,
        getSessionIdentity: async id => live[id] ?? null,
        getSession: async id => (live[id] ? { sessionId: id, title: id.slice(0, 4), state: "running", sessionKind: "agent" } : null),
        recordEvents: async (sessionId, list) => { events.push({ sessionId, events: list }); },
    };
}

test("the sender attaches the admission and refuses a recipient whose version does not recheck queued messages", async (t) => {
    configure(t, { allow: true });
    for (const [label, info] of [["1.0.88", { orchestrationVersion: "1.0.88" }], ["1.0.89 (main's frozen signals tree, no recheck)", { orchestrationVersion: "1.0.89" }], ["unknown", null], ["no lookup", undefined]]) {
        resetSessionMessageRateLimitsForTests();
        const enqueued = [];
        const duroxideClient = {
            getStatus: async () => ({ status: "Running" }),
            ...(info === undefined ? {} : { getInstanceInfo: async () => info }),
            enqueueEvent: async (...args) => { enqueued.push(args); },
        };
        await assert.rejects(sendInternalSessionMessage({ catalog: catalog(), duroxideClient }, { fromSessionId: A, toSessionId: B, subject: "s", body: "b" }),
            /does not recheck queued messages/, label);
        await assert.rejects(replyInternalSessionMessage({ catalog: catalog(), duroxideClient }, { requestId: "r", fromSessionId: A, toSessionId: B, body: "b" }),
            /does not recheck queued messages/, label);
        assert.deepEqual(enqueued, [], `${label}: nothing queued`);
    }
    resetSessionMessageRateLimitsForTests();
    const enqueued = [];
    const duroxideClient = { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: "1.0.90" }),
        enqueueEvent: async (_id, _q, payload) => { enqueued.push(JSON.parse(payload)); } };
    await sendInternalSessionMessage({ catalog: catalog(), duroxideClient }, { fromSessionId: A, toSessionId: B, subject: "s", body: "b", expectsResponse: true });
    await replyInternalSessionMessage({ catalog: catalog(), duroxideClient }, { requestId: "r", fromSessionId: B, toSessionId: A, body: "b" });
    const [sent, replied] = enqueued.map(payload => parseSessionMessageAdmission(payload.clientMessageIds[0]));
    assert.deepEqual([sent.kind, sent.originSessionId], ["request", A]);
    assert.deepEqual([replied.kind, replied.originSessionId], ["response", B]);
    assert.notEqual(enqueued[0].clientMessageIds[0], enqueued[1].clientMessageIds[0]);
});

test("the recheck decides from the admission and the catalog as they are now; nothing is reused", async (t) => {
    const policy = { allow: true };
    configure(t, policy);
    const admitted = parseSessionMessageAdmission(sessionMessageAdmissionId("send", A));
    const base = { recipientSessionId: B, senderSessionId: A, admission: admitted, legacy: null };
    const cat = catalog();
    assert.equal(await recheckQueuedSessionMessage(cat, base), null, "unchanged policy: released");
    policy.allow = false;
    assert.equal(await recheckQueuedSessionMessage(cat, base), R.REFUSED, "the policy changed since the send");
    policy.allow = true;
    assert.equal(await recheckQueuedSessionMessage(cat, base), null, "every call decides anew");
    // Deleted or missing parties (the catalog answers null for both).
    assert.equal(await recheckQueuedSessionMessage(catalog({ [B]: managed(B) }), base), R.PARTY_UNAVAILABLE);
    assert.equal(await recheckQueuedSessionMessage(catalog({ [A]: managed(A) }), base), R.PARTY_UNAVAILABLE);
    // The sender, the operation and the admission must be the trusted ones.
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, senderSessionId: B }), R.ADMISSION_INVALID, "another sender");
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, senderSessionId: null }), R.ADMISSION_INVALID, "no sender");
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, admission: parseSessionMessageAdmission(`ps-session-message:v1:teleport:${"0".repeat(64)}:${A}:${B}`) }),
        R.ADMISSION_INVALID, "an unknown operation");
    // Another configuration than the one that admitted it.
    configure(t, policy, "msg-2");
    assert.equal(await recheckQueuedSessionMessage(cat, base), R.CONFIGURATION_CHANGED);
    // Without an admission: refused, unless an older execution carried it; then its operation must be known.
    const legacy = { originSessionId: A, kinds: ["send", "request"] };
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, admission: null, legacy: { ...legacy, provenOlder: false } }), R.ADMISSION_MISSING);
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, admission: null, legacy: { ...legacy, provenOlder: true } }), null);
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, admission: null, legacy: { ...legacy, kinds: [], provenOlder: true } }), R.PARTY_UNAVAILABLE);
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, admission: null, legacy: { ...legacy, originSessionId: "", provenOlder: true } }), R.PARTY_UNAVAILABLE);
    assert.equal(await recheckQueuedSessionMessage(cat, { ...base, admission: null, legacy: null }), R.ADMISSION_MISSING);
    assert.equal(await recheckQueuedSessionMessage(null, { ...base, admission: null, legacy: { ...legacy, provenOlder: true } }), R.CHECK_UNAVAILABLE);
});

test("the activity records only the fixed reason, on the sending session, never on the recipient or with the text", async (t) => {
    const policy = { allow: false };
    configure(t, policy);
    const cat = catalog();
    const handlers = {};
    registerActivities({ registerActivity: (name, fn) => { handlers[name] = fn; } }, {}, null, undefined, cat);
    const ctx = { traceInfo() {}, traceWarn() {} };
    const prompt = `[SESSION_MESSAGE request_id=${B} from=${A} subject=x]\nRequest body:\nTOP-SECRET-TEXT`;
    const input = { recipientSessionId: B, stage: "release", clientMessageIds: [sessionMessageAdmissionId("send", A)],
        sender: { kind: "agent", sessionId: A }, prompt, provenOlder: false };
    assert.deepEqual(await handlers.recheckSessionMessage(ctx, input), { allow: false, reason: R.REFUSED });
    assert.deepEqual(cat.events, [{ sessionId: A, events: [{ eventType: "session.message_undelivered", data: { reason: R.REFUSED, stage: "release" } }] }]);
    assert.equal(JSON.stringify(cat.events).includes("TOP-SECRET-TEXT"), false);
    // A deleted sender gets nothing recorded; the recipient never does.
    cat.events.length = 0;
    delete cat.live[A];
    assert.deepEqual(await handlers.recheckSessionMessage(ctx, input), { allow: false, reason: R.PARTY_UNAVAILABLE });
    assert.deepEqual(cat.events, []);
    // Allowed: released, nothing recorded.
    cat.live[A] = managed(A);
    policy.allow = true;
    assert.deepEqual(await handlers.recheckSessionMessage(ctx, input), { allow: true });
    assert.deepEqual(cat.events, []);
    // A catalog failure refuses (fail closed) with its fixed reason, never the error's text.
    cat.getSessionIdentity = async () => { throw new Error("lookup failed: CALLER-SUPPLIED-DETAIL"); };
    const failed = await handlers.recheckSessionMessage(ctx, input);
    assert.deepEqual(failed, { allow: false, reason: R.CHECK_UNAVAILABLE });
    assert.equal(JSON.stringify([failed, cat.events]).includes("CALLER-SUPPLIED-DETAIL"), false);
});

const WF = "33333333-3333-3333-3333-333333333333";
const WF_SEND_ID = `workflow:${WF}:run-1:send:node-1`;
const WF_SENDER = { kind: "system", display: "workflow message" };
const HEADER_FROM = origin => `[SESSION_MESSAGE request_id=${B} from=${origin} subject=x]\nRequest body:\nTOP-SECRET-TEXT`;

test("round 5: a queued item's class comes from its stamped sender and ids; a header alone grants nothing", () => {
    const agentA = { kind: "agent", sessionId: A };
    const cls = (item) => queuedMessageClassOf(item, B)?.class ?? null;
    assert.equal(cls({ prompt: "x", sender: agentA, clientMessageIds: [sessionMessageAdmissionId("send", A)] }), "admitted");
    assert.equal(cls({ prompt: HEADER_FROM(A), sender: agentA }), "legacy");
    assert.deepEqual(queuedMessageClassOf({ prompt: "x", sender: WF_SENDER, clientMessageIds: [WF_SEND_ID] }, B),
        { class: "workflow", mode: "send", workflowSessionId: WF, runId: "run-1", nodeExecutionId: "node-1" });
    // Quarantined: no trusted origin, or a trait that does not fit its sender.
    assert.equal(cls({ prompt: HEADER_FROM(A) }), "quarantine", "a header with no sender (an older merged retry)");
    assert.equal(cls({ prompt: HEADER_FROM(A), sender: { kind: "agent", sessionId: WF } }), "quarantine", "a sender the header does not name");
    assert.equal(cls({ prompt: `${HEADER_FROM(A)}\n\n${HEADER_FROM(WF)}`, sender: agentA }), "quarantine", "two messages in one item");
    assert.equal(cls({ prompt: HEADER_FROM(A), sender: { kind: "system", display: "x" } }), "quarantine");
    assert.equal(cls({ prompt: "x", clientMessageIds: [WF_SEND_ID] }), "quarantine", "a Workflow id without its sender");
    assert.equal(cls({ prompt: "x", sender: { kind: "system", display: "workflow request" }, clientMessageIds: [WF_SEND_ID] }), "quarantine");
    assert.equal(cls({ prompt: "x", sender: agentA, clientMessageIds: [sessionMessageAdmissionId("send", A), sessionMessageAdmissionId("send", A)] }), "quarantine");
    // Ordinary input: a person's words (whatever they quote), or no session-message trait at all.
    assert.equal(cls({ prompt: HEADER_FROM(A), sender: { kind: "user", provider: "p", subject: "s" } }), null);
    assert.equal(cls({ prompt: "do the work", sender: agentA }), null);
    assert.equal(cls({ prompt: "do the work" }), null);
});

function workflowStore({ outbox = { workflowSessionId: WF, runId: "run-1", mode: "send", recipientSessionId: B }, refusal = null } = {}) {
    return {
        readOutboxMessage: async () => outbox,
        deliveryReleaseRefusal: async () => refusal,
    };
}

test("round 5: a Workflow message is rechecked at the recipient against its outbox row, as it is now", async (t) => {
    configure(t, { allow: true });
    const input = { recipientSessionId: B, mode: "send", workflowSessionId: WF, runId: "run-1", nodeExecutionId: "node-1" };
    assert.equal(await recheckQueuedWorkflowMessage(workflowStore(), input), null, "allowed now: released");
    assert.equal(await recheckQueuedWorkflowMessage(workflowStore({ refusal: "forbidden" }), input), R.REFUSED, "the policy changed since enqueue");
    assert.equal(await recheckQueuedWorkflowMessage(workflowStore({ refusal: "unavailable" }), input), R.PARTY_UNAVAILABLE, "a party was deleted");
    const changed = workflowStore();
    changed.deliveryReleaseRefusal = async () => { const e = new Error("IDENTITY_REGISTRY_MISMATCH: x"); e.code = "IDENTITY_REGISTRY_MISMATCH"; throw e; };
    assert.equal(await recheckQueuedWorkflowMessage(changed, input), R.CONFIGURATION_CHANGED);
    for (const outbox of [null, { workflowSessionId: A, runId: "run-1", mode: "send", recipientSessionId: B },
        { workflowSessionId: WF, runId: "run-2", mode: "send", recipientSessionId: B }, { workflowSessionId: WF, runId: "run-1", mode: "request", recipientSessionId: B },
        { workflowSessionId: WF, runId: "run-1", mode: "send", recipientSessionId: A }]) {
        assert.equal(await recheckQueuedWorkflowMessage(workflowStore({ outbox }), input), R.ADMISSION_INVALID, JSON.stringify(outbox));
    }
    const failing = workflowStore();
    failing.readOutboxMessage = async () => { throw new Error("db down: CALLER-SUPPLIED-DETAIL"); };
    assert.equal(await recheckQueuedWorkflowMessage(failing, input), R.CHECK_UNAVAILABLE);
    assert.equal(await recheckQueuedWorkflowMessage(null, input), R.CHECK_UNAVAILABLE);
});

test("round 5: the activity quarantines carryover with no trusted origin, recording nothing on any session, and rechecks Workflow messages", async (t) => {
    const policy = { allow: true };
    configure(t, policy);
    const cat = catalog({ [A]: managed(A), [B]: managed(B), [WF]: managed(WF) });
    let refusal = null;
    cat.workflowStore = () => ({
        readOutboxMessage: async () => ({ workflowSessionId: WF, runId: "run-1", mode: "send", recipientSessionId: B }),
        deliveryReleaseRefusal: async () => refusal,
    });
    const handlers = {};
    registerActivities({ registerActivity: (name, fn) => { handlers[name] = fn; } }, {}, null, undefined, cat);
    const ctx = { traceInfo() {}, traceWarn() {} };
    // A header with no sender, even proven older: quarantined. The header's from= is never trusted, so nobody is told.
    for (const provenOlder of [false, true]) {
        const quarantined = await handlers.recheckSessionMessage(ctx, { recipientSessionId: B, stage: "release", clientMessageIds: [],
            sender: null, prompt: HEADER_FROM(A), provenOlder });
        assert.deepEqual(quarantined, { allow: false, reason: R.QUARANTINED });
    }
    assert.deepEqual(cat.events, [], "nothing recorded on the named origin, the recipient or anyone");
    // A Workflow send's message: released while allowed; refused after a change, with the fixed reason on the Workflow session only.
    const wf = { recipientSessionId: B, stage: "release", clientMessageIds: [WF_SEND_ID], sender: WF_SENDER, prompt: "TOP-SECRET-TEXT", provenOlder: false };
    assert.deepEqual(await handlers.recheckSessionMessage(ctx, wf), { allow: true });
    refusal = "forbidden";
    assert.deepEqual(await handlers.recheckSessionMessage(ctx, wf), { allow: false, reason: R.REFUSED });
    refusal = "unavailable";
    assert.deepEqual(await handlers.recheckSessionMessage(ctx, wf), { allow: false, reason: R.PARTY_UNAVAILABLE });
    assert.deepEqual(cat.events, [
        { sessionId: WF, events: [{ eventType: "session.message_undelivered", data: { reason: R.REFUSED, stage: "release" } }] },
        { sessionId: WF, events: [{ eventType: "session.message_undelivered", data: { reason: R.PARTY_UNAVAILABLE, stage: "release" } }] },
    ]);
    assert.equal(JSON.stringify(cat.events).includes("TOP-SECRET-TEXT"), false);
    // An admission naming another session than its stamped sender: refused, and the named session is not told.
    cat.events.length = 0;
    const forged = await handlers.recheckSessionMessage(ctx, { recipientSessionId: B, stage: "arrival", clientMessageIds: [sessionMessageAdmissionId("send", A)],
        sender: { kind: "agent", sessionId: WF }, prompt: "x", provenOlder: false });
    assert.deepEqual(forged, { allow: false, reason: R.ADMISSION_INVALID });
    assert.deepEqual(cat.events, []);
});

// Identity model step A, Security round 7 (finding 2): the release activity holds no allow across another item's
// refusal report. Reporting reads and writes the sending session; a permission that ends during that report refuses
// the item it covers, and unrelated authorized work in the same batch is still released.
// TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla ReportRefusal, Redecide
test("R7-MIXED: a permission that ends during another item's refusal report refuses the protected item; unrelated work is released", async (t) => {
    const C = "44444444-4444-4444-4444-444444444444";
    const D = "55555555-5555-5555-5555-555555555555";
    const denied = new Set([C]);
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerInteractionPolicy(caller => (denied.has(caller.rootSessionId) ? { refuse: "EXAMPLE_REFUSED" } : "allow"),
        { refusalCodes: ["EXAMPLE_REFUSED"], version: "msg-r7" });
    sealIdentityRegistry();
    t.after(resetIdentityRegistryForTests);
    const cat = catalog({ [A]: managed(A), [B]: managed(B), [C]: managed(C), [D]: managed(D) });
    const log = [];
    const read = cat.getSessionIdentity;
    cat.getSessionIdentity = async id => { log.push(`read:${id}`); return read(id); };
    cat.recordEvents = async (sessionId, list) => {
        log.push(`record:${sessionId}`);
        cat.events.push({ sessionId, events: list });
        // A's permission ends while C's refusal is being reported.
        if (sessionId === C) denied.add(A);
    };
    const handlers = {};
    registerActivities({ registerActivity: (name, fn) => { handlers[name] = fn; } }, {}, null, undefined, cat);
    const ctx = { traceInfo() {}, traceWarn() {} };
    const item = (origin, text) => ({ clientMessageIds: [sessionMessageAdmissionId("send", origin)], sender: { kind: "agent", sessionId: origin },
        prompt: `[SESSION_MESSAGE request_id=${B} from=${origin} subject=x]\nRequest body:\n${text}`, provenOlder: false });
    const answer = await handlers.releaseSessionMessages(ctx, { recipientSessionId: B,
        items: [item(C, "REFUSED-TEXT"), item(A, "PROTECTED-TEXT"), item(D, "UNRELATED-TEXT")] });
    assert.deepEqual(answer, { decisions: [
        { allow: false, reason: R.REFUSED },
        { allow: false, reason: R.REFUSED },
        { allow: true },
    ] }, "the protected item is not released; the unrelated one is");
    assert.deepEqual(cat.events.map(entry => entry.sessionId), [C, A], "each refusal reported once, on its sender only");
    assert.equal(JSON.stringify(cat.events).includes("TEXT"), false);
    // The release returned on a decision made after the last report, and nothing waited between it and the return.
    const lastRecord = log.lastIndexOf(`record:${A}`);
    const after = log.slice(lastRecord + 1);
    assert.ok(after.includes(`read:${B}`) && after.includes(`read:${D}`), `decided again after the last report (${log.join(",")})`);
    assert.equal(after.some(entry => entry.startsWith("record:")), false);
    assert.equal(after[after.length - 1].startsWith("read:"), true);
});

test("row 10: a cross-tree message is decided at send and again at release after a resume, by the trusted identities", async (t) => {
    const policy = { cross: "allow" };
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "msg-x", canMessage: ({ senderIdentityId }) => {
        if (policy.cross === "throw") throw new Error("policy store down");
        return policy.cross === "allow" && senderIdentityId === "x";
    } });
    sealIdentityRegistry();
    t.after(resetIdentityRegistryForTests);
    const asX = id => ({ ...managed(id), identity: "x" });
    const live = { [A]: asX(A), [B]: asX(B) };
    const enqueued = [];
    const duroxideClient = { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: "1.0.90" }),
        enqueueEvent: async (_id, _q, payload) => { enqueued.push(JSON.parse(payload)); } };
    resetSessionMessageRateLimitsForTests();
    await sendInternalSessionMessage({ catalog: catalog(live), duroxideClient }, { fromSessionId: A, toSessionId: B, subject: "s", body: "b" });
    assert.equal(enqueued.length, 1, "allowed across trees: queued (and the recipient woken)");
    const queued = { recipientSessionId: B, senderSessionId: A, admission: parseSessionMessageAdmission(enqueued[0].clientMessageIds[0]), legacy: null };
    assert.equal(await recheckQueuedSessionMessage(catalog(live), queued), null, "released while still allowed");
    for (const cross of ["deny", "throw"]) {
        policy.cross = cross;
        assert.notEqual(await recheckQueuedSessionMessage(catalog(live), queued), null, `${cross}: not released after a resume`);
        resetSessionMessageRateLimitsForTests();
        await assert.rejects(sendInternalSessionMessage({ catalog: catalog(live), duroxideClient }, { fromSessionId: A, toSessionId: B, subject: "s", body: "b" }), undefined, cross);
        assert.equal(enqueued.length, 1, `${cross}: nothing more queued, no wake`);
    }
    // The reply goes back B -> A, decided like any message: the predicate allows x senders only while "allow".
    policy.cross = "allow";
    resetSessionMessageRateLimitsForTests();
    await replyInternalSessionMessage({ catalog: catalog(live), duroxideClient }, { requestId: "r", fromSessionId: B, toSessionId: A, body: "b" });
    assert.equal(enqueued.length, 2);
    // A missing identity row on either side: refused at release.
    assert.notEqual(await recheckQueuedSessionMessage(catalog({ [B]: asX(B) }), queued), null);
});
