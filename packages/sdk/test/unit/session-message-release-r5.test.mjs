/**
 * Identity model step A, Security round 5 (finding 2 and residuals 3, 4; orchestration 1.0.89). Every release of a
 * queued session or Workflow message rechecks it with a fresh call, and a refusal leaves the recipient nothing:
 * - the budget or workspace stash: each held message is rechecked before the dispatch that would fold it in;
 * - a Workflow send's message and a request state's request: rechecked on arrival and at release;
 * - carryover with no trusted origin (no sender, a merged older retry): quarantined, never ordinary input;
 * - a refused message (a redelivery too) enters no duplicate window and records nothing on the recipient;
 * - the final recheck runs after the last wait of the turn's preparation, immediately before the dispatch;
 * - a follow-up queued behind a carried message is kept apart, so a refusal drops only the message's own text.
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla
 * Run: node --test test/unit/session-message-release-r5.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createInitialState, deriveOptions } from "../../dist/orchestration/state.js";
import { decide, drain } from "../../dist/orchestration/queue.js";
import { processPrompt } from "../../dist/orchestration/turn.js";
import { queueFollowup } from "../../dist/orchestration/lifecycle.js";
import { sessionMessageAdmissionId } from "../../dist/session-messages.js";

const SELF = "recipient-session";
const PEER = "11111111-2222-3333-4444-555555555555";
const WF = "33333333-3333-3333-3333-333333333333";
const REQUEST = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SECRET = "the secret plan";
const HEADER = `[SESSION_MESSAGE request_id=${REQUEST} from=${PEER} subject=hello]\nRequest body:\n${SECRET}`;
const SENDER = { kind: "agent", sessionId: PEER, display: "peer" };
const WF_ID = `workflow:${WF}:run-1:send:node-1`;
const WF_SENDER = { kind: "system", display: "workflow message" };
const REFUSED = { allow: false, reason: "SESSION_MESSAGE_REFUSED" };

/** A runtime on a fake context: every durable call is yielded as { kind, args } and answered by `answer`. */
function fakeRuntime(setup = () => {}) {
    const input = { sessionId: SELF, config: {}, iteration: 0 };
    const options = deriveOptions(input);
    const state = createInitialState(input, options);
    const values = new Map();
    const token = kind => (...args) => ({ kind, args });
    const ctx = new Proxy({
        traceInfo() {}, traceWarn() {}, traceError() {}, setCustomStatus() {},
        getValue: key => values.get(key) ?? null,
        setValue: (key, value) => values.set(key, value),
        clearValue: key => values.delete(key),
        utcNow: token("utcNow"), newGuid: token("newGuid"), race: token("race"),
        dequeueEvent: token("dequeueEvent"), scheduleTimer: token("scheduleTimer"),
    }, { get: (target, name) => (name in target ? target[name] : token(`ctx.${String(name)}`)) });
    const proxy = prefix => new Proxy({}, { get: (_, name) => (...args) => ({ kind: `${prefix}${String(name)}`, input: args[0], args }) });
    const runtime = { input, options, state, ctx, manager: proxy(""), session: proxy("session."), turnsStarted: 0 };
    setup(runtime, values);
    return { runtime, values };
}

/** Drive a step; `recheck(input, n)` answers the n-th recheck. A turn completes with a plain answer. */
function drive(generator, recheck) {
    const calls = [];
    let n = 0;
    let next = generator.next();
    for (let step = 0; !next.done && step < 600; step++) {
        const call = next.value;
        calls.push(call);
        let answer;
        if (call?.kind === "race") answer = { index: 1, value: null };
        else if (call?.kind === "utcNow") answer = 1_000;
        else if (call?.kind === "newGuid") answer = "00000000-0000-0000-0000-000000000000";
        else if (call?.kind === "recheckSessionMessage") answer = recheck(call.input, n++);
        // Round 6: the final release decides every protected input of the dispatch in one call, item by item.
        else if (call?.kind === "releaseSessionMessages") {
            answer = { decisions: call.input.items.map(item => recheck({ ...item, stage: "release", recipientSessionId: call.input.recipientSessionId }, n++)) };
        }
        else if (call?.kind === "session.runTurn") answer = { type: "completed", content: "ok" };
        next = generator.next(answer);
    }
    assert.equal(next.done, true, "the step must settle");
    return calls;
}

const rechecks = calls => calls.flatMap(call => (call?.kind === "recheckSessionMessage" ? [call.input]
    : call?.kind === "releaseSessionMessages" ? call.input.items.map(item => ({ ...item, stage: "release" })) : []));
const turns = calls => calls.filter(call => call?.kind === "session.runTurn");
const recipientEvents = calls => calls.filter(call => call?.kind === "recordSessionEvent");
const fifoItems = values => [...values.entries()].filter(([key]) => key.startsWith("fifo.")).flatMap(([, raw]) => JSON.parse(raw));
const sent = call => JSON.stringify(call.args);

test("R5-STASH: each held message is rechecked before the dispatch that folds it in; a refused one never reaches the model", () => {
    const held = { prompt: HEADER, sender: SENDER, clientMessageIds: [sessionMessageAdmissionId("send", PEER)] };
    for (const [label, answer] of [["policy changed", REFUSED], ["party deleted", { allow: false, reason: "SESSION_MESSAGE_PARTY_UNAVAILABLE" }]]) {
        const { runtime } = fakeRuntime(rt => { rt.state.budgetStash = [{ ...held }, { prompt: "a person's held words" }]; });
        const calls = drive(processPrompt(runtime, "[SYSTEM: The provider budget is available again.]", true), () => answer);
        assert.deepEqual(rechecks(calls).map(input => [input.stage, input.clientMessageIds]), [["release", held.clientMessageIds]], label);
        const [turn] = turns(calls);
        assert.ok(turn, `${label}: the turn runs for what remains`);
        assert.deepEqual(turn.args[3].stashedPrompts, ["a person's held words"], `${label}: only the person's held words are folded in`);
        assert.equal(sent(turn).includes(SECRET), false, `${label}: the refused text is not sent`);
        assert.deepEqual(recipientEvents(calls).filter(e => sent(e).includes(SECRET)), [], label);
    }
    // Allowed now: folded in. Every dispatch rechecks again (an earlier allow is never reused).
    const { runtime } = fakeRuntime(rt => { rt.state.budgetStash = [{ ...held }]; });
    const first = drive(processPrompt(runtime, "[SYSTEM: wake]", true), () => ({ allow: true }));
    assert.deepEqual(turns(first)[0].args[3].stashedPrompts, [HEADER]);
    runtime.state.budgetStash = [{ ...held }];
    const second = drive(processPrompt(runtime, "[SYSTEM: wake]", true), () => REFUSED);
    assert.equal(rechecks(second).length, 1, "a fresh recheck at the next dispatch");
    assert.equal(turns(second)[0].args[3].stashedPrompts, undefined);
});

test("R5-WORKFLOW: a Workflow send's message is rechecked on arrival and at its release; refused at release, no turn runs", () => {
    const message = { prompt: "[WORKFLOW_MESSAGE ...]\n" + SECRET, sender: WF_SENDER, clientMessageIds: [WF_ID] };
    const { runtime, values } = fakeRuntime(rt => { rt.state.legacyPendingMessage = message; });
    const arrival = drive(drain(runtime), () => ({ allow: true }));
    assert.deepEqual(rechecks(arrival).map(input => input.stage), ["arrival"]);
    assert.equal(fifoItems(values).length, 1);
    // The recipient's release, after a policy change or a deletion since the enqueue.
    const release = drive(decide(runtime), () => REFUSED);
    assert.deepEqual(rechecks(release).map(input => [input.stage, input.clientMessageIds]), [["release", [WF_ID]]]);
    assert.deepEqual(turns(release), []);
    assert.deepEqual(recipientEvents(release), []);
    assert.deepEqual(fifoItems(values), []);
    // Released while allowed: rechecked at the queue's release and again at the final release before the dispatch.
    const again = fakeRuntime((rt, vals) => vals.set("fifo.0", JSON.stringify([{ kind: "prompt", ...message, bootstrap: false }])));
    const ran = drive(decide(again.runtime), () => ({ allow: true }));
    assert.equal(rechecks(ran).length, 2);
    assert.equal(turns(ran).length, 1);
});

test("R5-QUARANTINE: carryover with no trusted origin is rechecked (and refused) on the FIFO and the owed retry, never run as ordinary input", () => {
    const merged = `${HEADER}\n\n[SESSION_MESSAGE request_id=${REQUEST} from=${WF} subject=other]\nRequest body:\nmore`;
    for (const prompt of [HEADER, merged]) {
        const fifo = fakeRuntime((rt, values) => values.set("fifo.0", JSON.stringify([{ kind: "prompt", prompt, bootstrap: false }])));
        const run = drive(decide(fifo.runtime), () => ({ allow: false, reason: "SESSION_MESSAGE_QUARANTINED" }));
        assert.deepEqual(rechecks(run).map(input => [input.stage, input.sender]), [["release", null]]);
        assert.deepEqual(turns(run), []);
        // An older execution's owed retry whose merge dropped the sender.
        const retry = fakeRuntime(rt => {
            rt.state.ownedRetry = { prompt, bootstrap: false, requiredTool: null, clientMessageIds: [], cycleOrigin: null,
                sender: null, attachments: [], promptRecorded: false, retryCount: 1, thrownTurnKey: null };
        });
        const retried = drive(decide(retry.runtime), () => ({ allow: false, reason: "SESSION_MESSAGE_QUARANTINED" }));
        assert.equal(rechecks(retried).length, 1);
        assert.deepEqual(turns(retried), []);
        assert.equal(retry.runtime.state.ownedRetry, null);
    }
});

test("R5-SILENT: a refused message and its redelivery enter no duplicate window and leave nothing on the recipient", () => {
    const message = { prompt: HEADER, sender: SENDER, clientMessageIds: [sessionMessageAdmissionId("send", PEER)] };
    const { runtime, values } = fakeRuntime(rt => { rt.state.legacyPendingMessage = message; });
    const first = drive(drain(runtime), () => REFUSED);
    runtime.state.legacyPendingMessage = message;
    const redelivered = drive(drain(runtime), () => REFUSED);
    assert.equal(rechecks(first).length + rechecks(redelivered).length, 2, "each delivery is rechecked anew");
    assert.deepEqual([...recipientEvents(first), ...recipientEvents(redelivered)], [], "no duplicate or refusal event on the recipient");
    assert.equal((runtime.state.recentClientMessageIds ?? []).includes(message.clientMessageIds[0]), false);
    assert.deepEqual(fifoItems(values), []);
    assert.equal(JSON.stringify(runtime.state).includes(SECRET), false);
    // An allowed one later is not taken for a duplicate of the refused delivery.
    runtime.state.legacyPendingMessage = message;
    drive(drain(runtime), () => ({ allow: true }));
    assert.equal(fifoItems(values).length, 1);
});

test("R5-FINAL: the final recheck runs after the last wait of the preparation, immediately before the dispatch", () => {
    const ids = [sessionMessageAdmissionId("send", PEER)];
    const { runtime } = fakeRuntime();
    const calls = drive(processPrompt(runtime, HEADER, false, undefined, ids, undefined, SENDER), () => ({ allow: true }));
    const kinds = calls.map(call => call?.kind);
    const recheckAt = kinds.indexOf("releaseSessionMessages");
    const dispatchAt = kinds.indexOf("session.runTurn");
    assert.ok(kinds.indexOf("loadKnowledgeIndex") >= 0 && recheckAt > kinds.lastIndexOf("loadKnowledgeIndex"), `recheck after the preparation (${kinds.join(",")})`);
    // Between the recheck and the dispatch: no activity, timer or event (with a store, only the recorded turn key).
    assert.deepEqual(kinds.slice(recheckAt + 1, dispatchAt), []);
    // Refused there, with nothing else to run: no turn.
    const refused = fakeRuntime();
    const none = drive(processPrompt(refused.runtime, HEADER, false, undefined, ids, undefined, SENDER), () => REFUSED);
    assert.deepEqual(turns(none), []);
    // The one authorized checker on this path: exactly one final release decision, for this item only. Every other
    // call, a recheckSessionMessage included, carries no text of the refused message.
    const releases = none.filter(call => call?.kind === "releaseSessionMessages");
    assert.equal(releases.length, 1, "one final release decision");
    const [release] = releases;
    assert.equal(release.input.recipientSessionId, SELF);
    assert.deepEqual(release.input.items.map(item => ({ clientMessageIds: item.clientMessageIds, sender: item.sender })),
        [{ clientMessageIds: ids, sender: SENDER }]);
    assert.equal(none.some(call => call !== release && sent(call).includes(SECRET)), false);
});

test("R5-WAKE: a follow-up queued behind a carried message survives its refusal, once, without the refused text", () => {
    const ids = [sessionMessageAdmissionId("send", PEER)];
    const carried = rt => {
        rt.state.pendingPrompt = HEADER; rt.state.pendingSender = SENDER; rt.state.pendingClientMessageIds = ids;
        queueFollowup(rt, "[SYSTEM: Sub-agent status report (1 agents): done]");
    };
    const refused = fakeRuntime(carried);
    assert.equal(refused.runtime.state.pendingPrompt, HEADER, "the follow-up is not merged into the message");
    const run = drive(decide(refused.runtime), () => REFUSED);
    const [turn] = turns(run);
    assert.ok(turn, "the follow-up's turn runs");
    assert.equal(sent(turn).includes(SECRET), false);
    assert.match(sent(turn), /Sub-agent status report/);
    assert.equal(turn.args[1], true, "a system-only turn");
    assert.equal(refused.runtime.state.pendingSystemPrompt, undefined, "used once");
    // Allowed: one turn with the message and the follow-up as its note.
    const allowed = fakeRuntime(carried);
    const [both] = turns(drive(decide(allowed.runtime), () => ({ allow: true })));
    assert.match(sent(both), /the secret plan/);
    assert.match(sent(both), /Sub-agent status report/);
});
