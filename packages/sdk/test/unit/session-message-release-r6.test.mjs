/**
 * Identity model step A, Security round 6 (finding 2; orchestration 1.0.90):
 * - R6-TOGETHER: every protected input of one dispatch is decided together at one release boundary, each with its own
 *   allow or deny; a party that loses permission, or is deleted, while a later item is checked is refused, and an
 *   unsettled boundary refuses every checked item, never the turn;
 * - R6-ONECALL: the final release asks once for the dispatch's own prompt and every held prompt, and applies each answer
 *   to its own item;
 * - R6-NOTE: a refused item leaves nothing of itself (its text, a note derived from it) in the dispatch, the
 *   transcript or the trace, while separately attributed work still runs once;
 * - R6-DRAIN: nothing is added to a queued message's text on arrival (timer note, resume note, child digest);
 * - R6-OLDER: a queued message an older execution carried (pending or held) is quarantined, never released, and one
 *   fixed wake runs in place of a pending one.
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla
 * Run: node --test test/unit/session-message-release-r6.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { decideQueuedRelease, sessionMessageAdmissionId, SESSION_MESSAGE_REFUSALS as R } from "../../dist/session-messages.js";
import {
    ambientProvider, registerIdentity, registerInteractionPolicy, resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../dist/identity-registry.js";
import { createInitialState, deriveOptions, OLDER_CARRY_WAKE_PROMPT } from "../../dist/orchestration/state.js";
import { decide, drain } from "../../dist/orchestration/queue.js";
import { processPrompt } from "../../dist/orchestration/turn.js";
import { buildContinueInput } from "../../dist/orchestration/lifecycle.js";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const C = "44444444-4444-4444-4444-444444444444";
const WF = "33333333-3333-3333-3333-333333333333";
const SELF = B;
const managed = id => ({ mode: "default", provider: null, subject: null, rootSessionId: id, incarnation: null, identity: "default", binding: "ambient" });
const header = (from, body) => `[SESSION_MESSAGE request_id=${"a".repeat(8)}-bbbb-cccc-dddd-${"e".repeat(12)} from=${from} subject=x]\nRequest body:\n${body}`;
const agent = id => ({ kind: "agent", sessionId: id, display: id.slice(0, 4) });
const WF_ID = `workflow:${WF}:run-1:send:node-1`;
const WF_SENDER = { kind: "system", display: "workflow message" };

/** A configuration whose pair rule refuses every pair from a tree root in `policy.deny`, read each time it is applied. */
function configure(t, policy) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerInteractionPolicy((from) => (policy.deny.has(from?.rootSessionId) ? { refuse: "EXAMPLE_REFUSED" } : "allow"),
        { refusalCodes: ["EXAMPLE_REFUSED"], version: "r6" });
    sealIdentityRegistry();
    t.after(resetIdentityRegistryForTests);
}

function catalogOf(live) {
    return {
        live,
        getSessionIdentity: async id => live[id] ?? null,
        getSessionIdentities: async ids => new Map(ids.filter(id => live[id]).map(id => [id, live[id]])),
    };
}

const workflowStore = (onRelease = async () => null) => ({
    readOutboxMessage: async () => ({ workflowSessionId: WF, runId: "run-1", mode: "send", recipientSessionId: SELF }),
    deliveryReleaseRefusal: onRelease,
});

const fromA = () => ({ clientMessageIds: [sessionMessageAdmissionId("send", A)], sender: agent(A), prompt: header(A, "a"), provenOlder: false });
const fromC = () => ({ clientMessageIds: [sessionMessageAdmissionId("send", C)], sender: agent(C), prompt: header(C, "c"), provenOlder: false });
const fromWf = () => ({ clientMessageIds: [WF_ID], sender: WF_SENDER, prompt: "workflow text", provenOlder: false });

test("R6-TOGETHER: a party that loses permission while a later item is checked is refused; each item keeps its own decision", async (t) => {
    const policy = { deny: new Set() };
    configure(t, policy);
    const live = { [A]: managed(A), [B]: managed(B), [C]: managed(C), [WF]: managed(WF) };
    // A loses permission during the Workflow item's check, which comes after A's item in the dispatch.
    const flipped = await decideQueuedRelease(catalogOf(live), workflowStore(async () => { policy.deny.add(A); return null; }), SELF,
        [fromA(), fromWf(), fromC()]);
    assert.deepEqual(flipped.map(d => d.reason), [R.REFUSED, null, null], "only A's item is refused");
    assert.deepEqual(flipped.map(d => d.origin), [A, WF, C]);
    // A is deleted during the Workflow item's check: the boundary sees the change, decides again, and refuses only A.
    policy.deny.clear();
    const deleting = { ...live };
    const deleted = await decideQueuedRelease(catalogOf(deleting), workflowStore(async () => { delete deleting[A]; return null; }), SELF,
        [fromA(), fromWf(), fromC()]);
    assert.deepEqual(deleted.map(d => d.reason), [R.PARTY_UNAVAILABLE, null, null]);
    // The Workflow's own pair is applied at the same boundary as the others.
    policy.deny.add(WF);
    assert.deepEqual((await decideQueuedRelease(catalogOf(live), workflowStore(), SELF, [fromWf(), fromC()])).map(d => d.reason), [R.REFUSED, null]);
    // A boundary that never settles refuses every checked item, and leaves a quarantined one quarantined.
    policy.deny.clear();
    let flip = 0;
    const unsettled = { getSessionIdentities: async ids => new Map(ids.map(id => [id, { ...managed(id), incarnation: String(flip++) }])) };
    assert.deepEqual((await decideQueuedRelease(unsettled, workflowStore(), SELF, [fromA(), { clientMessageIds: [], sender: null, prompt: header(A, "q"), provenOlder: true }]))
        .map(d => d.reason), [R.CHECK_UNAVAILABLE, R.QUARANTINED]);
});

test("R6-DEFAULT: at an upgrade, a message of the earlier release is released only between two sessions of the ambient default identity", async (t) => {
    const policy = { deny: new Set() };
    configure(t, policy);
    const fresh = { clientMessageIds: [], sender: agent(A), prompt: header(A, "a"), provenOlder: false };
    const items = [fresh, { ...fresh, provenOlder: true, olderCarry: true }, { ...fromWf(), olderCarry: true }];
    const decided = async (live) => (await decideQueuedRelease(catalogOf(live), workflowStore(), SELF, items)).map(d => d.reason);
    const live = { [A]: managed(A), [B]: managed(B), [WF]: managed(WF) };
    const closed = [R.ADMISSION_MISSING, R.QUARANTINED, R.QUARANTINED];
    assert.deepEqual(await decided(live), [null, null, null]);
    for (const party of [{ mode: "user", binding: "owner-token-broker", identity: "user" }, { identity: "another" }, { binding: null }]) {
        assert.deepEqual(await decided({ ...live, [SELF]: { ...managed(SELF), ...party } }), closed, JSON.stringify(party));
    }
    assert.deepEqual((await decided({ ...live, [A]: { ...managed(A), mode: "user", binding: "owner-token-broker" } })).slice(0, 2), closed.slice(0, 2));
    // Two sessions of one other ambient identity are not default sessions.
    const other = (id) => ({ ...managed(id), identity: "another" });
    assert.deepEqual(await decided({ [A]: other(A), [WF]: other(WF), [SELF]: other(SELF) }), closed);
    // The ordinary pair rule still applies.
    policy.deny.add(A);
    assert.deepEqual((await decided(live)).slice(0, 2), [R.REFUSED, R.REFUSED]);
    // Two messages merged into one have no single origin: still quarantined.
    assert.equal((await decideQueuedRelease(catalogOf(live), workflowStore(), SELF, [{ ...items[1], prompt: `${header(A, "a")}\n${header(C, "c")}` }]))[0].reason, R.QUARANTINED);
});

// ─── The orchestration's side ───────────────────────────────────────────────

function fakeRuntime(input = { sessionId: SELF, config: {}, iteration: 0 }, setup = () => {}) {
    const options = deriveOptions(input);
    const state = createInitialState(input, options);
    const values = new Map();
    const traces = [];
    const token = kind => (...args) => ({ kind, args });
    const ctx = new Proxy({
        traceInfo: m => traces.push(String(m)), traceWarn: m => traces.push(String(m)), traceError: m => traces.push(String(m)), setCustomStatus() {},
        getValue: key => values.get(key) ?? null,
        setValue: (key, value) => values.set(key, value),
        clearValue: key => values.delete(key),
        utcNow: token("utcNow"), newGuid: token("newGuid"), race: token("race"),
        dequeueEvent: token("dequeueEvent"), scheduleTimer: token("scheduleTimer"),
    }, { get: (target, name) => (name in target ? target[name] : token(`ctx.${String(name)}`)) });
    const proxy = prefix => new Proxy({}, { get: (_, name) => (...args) => ({ kind: `${prefix}${String(name)}`, input: args[0], args }) });
    const runtime = { input, options, state, ctx, manager: proxy(""), session: proxy("session."), turnsStarted: 0 };
    setup(runtime, values);
    return { runtime, values, traces };
}

function drive(generator, decideItem) {
    const calls = [];
    let next = generator.next();
    for (let step = 0; !next.done && step < 600; step++) {
        const call = next.value;
        calls.push(call);
        let answer;
        if (call?.kind === "race") answer = { index: 1, value: null };
        else if (call?.kind === "utcNow") answer = 1_000;
        else if (call?.kind === "newGuid") answer = "00000000-0000-0000-0000-000000000000";
        else if (call?.kind === "recheckSessionMessage") answer = decideItem(call.input, 0);
        else if (call?.kind === "releaseSessionMessages") answer = { decisions: call.input.items.map((item, index) => decideItem(item, index)) };
        else if (call?.kind === "session.runTurn") answer = { type: "completed", content: "ok" };
        next = generator.next(answer);
    }
    assert.equal(next.done, true, "the step must settle");
    return calls;
}
const turns = calls => calls.filter(call => call?.kind === "session.runTurn");
const releases = calls => calls.filter(call => call?.kind === "releaseSessionMessages");
const sent = value => JSON.stringify(value);
const ALLOW = { allow: true };
const DENY = { allow: false, reason: "SESSION_MESSAGE_REFUSED" };

test("R6-ONECALL: the final release asks once for the dispatch's own prompt and every held prompt, and applies each answer to its item", () => {
    const own = { prompt: header(A, "own-text"), sender: agent(A), clientMessageIds: [sessionMessageAdmissionId("send", A)] };
    const held = ["held-one", "held-two", "held-three"].map(body => ({ prompt: header(C, body), sender: agent(C), clientMessageIds: [sessionMessageAdmissionId("send", C)] }));
    const { runtime } = fakeRuntime(undefined, rt => { rt.state.budgetStash = held.map(entry => ({ ...entry })); });
    const calls = drive(processPrompt(runtime, own.prompt, false, undefined, own.clientMessageIds, undefined, own.sender),
        (_item, index) => (index === 2 ? DENY : ALLOW));
    const [release] = releases(calls);
    assert.equal(releases(calls).length, 1, "one release boundary for the dispatch");
    assert.deepEqual(release.input.items.map(item => item.prompt), [own.prompt, ...held.map(entry => entry.prompt)]);
    assert.equal(calls.some(call => call?.kind === "recheckSessionMessage"), false, "no item is decided apart from the others");
    const [turn] = turns(calls);
    assert.deepEqual(turn.args[3].stashedPrompts, [held[0].prompt, held[2].prompt], "only the second held prompt is refused");
    assert.match(sent(turn.args[0]), /own-text/);
});

test("R6-NOTE: a refused item leaves nothing of itself in the dispatch, the note, the transcript or the trace; a separate wake runs once", () => {
    const body = "SECRET-BODY\n\n[SYSTEM: SECRET-NOTE derived from the message]";
    const own = { prompt: header(A, body), sender: agent(A), clientMessageIds: [sessionMessageAdmissionId("send", A)] };
    const { runtime, traces } = fakeRuntime(undefined, rt => {
        rt.state.pendingSystemPrompt = "INDEPENDENT-WAKE: a sub-agent finished";
        rt.state.needsHydration = false;
    });
    const calls = drive(processPrompt(runtime, own.prompt, false, undefined, own.clientMessageIds, undefined, own.sender), () => DENY);
    const ran = turns(calls);
    assert.equal(ran.length, 1, "the separate wake runs once");
    assert.match(sent(ran[0].args), /INDEPENDENT-WAKE/);
    for (const secret of ["SECRET-BODY", "SECRET-NOTE"]) {
        assert.equal(sent(ran[0].args).includes(secret), false, `${secret}: not in the dispatch or its note`);
        assert.equal(sent(calls.filter(call => call?.kind === "recordSessionEvent")).includes(secret), false, `${secret}: not in the transcript`);
        assert.equal(traces.some(line => line.includes(secret)), false, `${secret}: not in the trace`);
    }
    assert.equal(sent(runtime.state.config.turnSystemPrompt ?? "").includes("SECRET-NOTE"), false);
    // Allowed: the message and its own note reach the model together.
    const allowed = fakeRuntime();
    const [both] = turns(drive(processPrompt(allowed.runtime, own.prompt, false, undefined, own.clientMessageIds, undefined, own.sender), () => ALLOW));
    assert.match(sent(both.args), /SECRET-BODY/);
    assert.match(sent(both.args), /SECRET-NOTE/);
    assert.equal(allowed.traces.some(line => line.includes("SECRET")), false, "never traced, even when allowed");
});

test("R6-DRAIN: nothing is added to a queued message's text on arrival; the timer note and the child digest stay out", () => {
    const message = { prompt: header(A, "body"), sender: agent(A), clientMessageIds: [sessionMessageAdmissionId("send", A)] };
    const { runtime, values } = fakeRuntime(undefined, rt => {
        rt.state.legacyPendingMessage = message;
        rt.state.activeTimer = { type: "wait", deadlineMs: 61_000, originalDurationMs: 60_000, reason: "poll", shouldRehydrate: false };
        rt.state.pendingChildDigest = { updates: [{ sessionId: C, updateType: "completed", text: "child done" }], firstAtMs: 0 };
    });
    drive(drain(runtime), () => ALLOW);
    const [queued] = [...values.entries()].filter(([key]) => key.startsWith("fifo.")).flatMap(([, raw]) => JSON.parse(raw));
    assert.equal(queued.prompt, message.prompt, "queued exactly as sent");
    assert.equal(queued.carriedChildDigest, undefined);
    assert.ok(runtime.state.pendingChildDigest?.updates.length, "the digest stays buffered for a later turn");
    assert.ok(runtime.state.interruptedWaitTimer, "the interrupted timer is still kept for its auto-resume");
});

test("R6-OLDER: a queued message an older execution carried is quarantined unless both sessions are default; one fixed wake runs in place of a pending one", () => {
    const message = { prompt: header(A, "OLDER-TEXT\n\nmerged follow-up"), sender: agent(A), clientMessageIds: [] };
    // An older execution's continue-as-new input: no queuedMessagesSeparated.
    const older = fakeRuntime({ sessionId: SELF, config: {}, iteration: 3, prompt: message.prompt, sender: message.sender });
    assert.equal(older.runtime.state.pendingPromptOlderCarry, true);
    const QUARANTINED = { allow: false, reason: R.QUARANTINED };
    const calls = drive(decide(older.runtime), () => QUARANTINED);
    assert.deepEqual(releases(calls).map(call => call.input.items.map(item => [item.olderCarry, item.provenOlder])), [[[true, true]]], "offered once, as an older composite");
    const ran = turns(calls);
    assert.equal(ran.length, 1);
    assert.match(sent(ran[0].args[0]), new RegExp(OLDER_CARRY_WAKE_PROMPT.slice(9, 40)));
    assert.equal(sent(ran[0].args).includes("OLDER-TEXT"), false);
    // A 1.0.90 continue-as-new marks its carry, so the same prompt is rechecked as usual.
    const current = fakeRuntime({ sessionId: SELF, config: {}, iteration: 3, prompt: message.prompt, sender: message.sender, queuedMessagesSeparated: true });
    assert.equal(current.runtime.state.pendingPromptOlderCarry, false);
    assert.equal(releases(drive(decide(current.runtime), () => ALLOW)).length, 1);
    assert.equal(buildContinueInput(current.runtime, { prompt: "next" }).queuedMessagesSeparated, true);
    // Between two default sessions it is released whole: the message is delivered, not lost.
    const kept = fakeRuntime({ sessionId: SELF, config: {}, iteration: 3, prompt: message.prompt, sender: message.sender });
    const keptTurns = turns(drive(decide(kept.runtime), () => ALLOW));
    assert.equal(keptTurns.length, 1);
    assert.ok(sent(keptTurns[0].args[0]).includes("OLDER-TEXT"));
    // Held by an older execution: refused, not folded in.
    const held = fakeRuntime({ sessionId: SELF, config: {}, iteration: 3, budgetStash: [{ prompt: message.prompt, sender: message.sender }, { prompt: "a person's held words" }] });
    const heldCalls = drive(processPrompt(held.runtime, "[SYSTEM: The provider budget is available again.]", true), item => (item.olderCarry ? QUARANTINED : ALLOW));
    assert.equal(releases(heldCalls).length, 1);
    assert.deepEqual(turns(heldCalls)[0].args[3].stashedPrompts, ["a person's held words"]);
});
