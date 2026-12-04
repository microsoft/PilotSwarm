/**
 * Identity sessions — the owner's tab answers token approval requests.
 *
 * The broker posts "identity.token_approval_requested" (no token) into the
 * identity session. The owner's open tab shows a confirm prompt naming the
 * service, the action and the agent. Allow gets a token from the sign-in
 * library for the configured scope (silent, popup fallback) and hands it to the
 * portal; Deny tells the portal so the tool fails at once. A renewal near
 * expiry is answered silently without a prompt. The token is never kept in the
 * UI state.
 *
 * Run: node --test test/identity-token-prompt.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmUiController, appReducer, createInitialState, createStore } from "../src/index.js";

const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.ui-canary.sig";
const SCOPE = "499b84ac-1321-427f-aa17-267ca6975798/vso.code";
const ALICE = { provider: "entra", subject: "oid-alice", displayName: "Alice" };
const NOW = Date.now();

function makeController({ acquire, submit, sessions: seed } = {}) {
    const calls = { acquire: [], submit: [], deny: [] };
    const sessions = seed ?? [
        { sessionId: "ida", title: "Mine", status: "running", identityMode: "user", rootSessionId: "ida" },
        { sessionId: "idc", title: "Child", status: "running", identityMode: "user", rootSessionId: "ida", parentSessionId: "ida" },
        { sessionId: "m1", title: "Managed", status: "running", identityMode: "managed", rootSessionId: "m1" },
    ];
    const transport = {
        listSessions: async () => sessions,
        getSession: async (id) => sessions.find((s) => s.sessionId === id) || null,
        subscribeSession: () => () => {},
        getSessionEvents: async () => [],
        acquireIdentityToken: async (opts) => {
            calls.acquire.push(opts);
            if (acquire) return acquire(opts);
            return CANARY;
        },
        submitIdentityToken: async (sessionId, requestId, token, action) => {
            calls.submit.push({ sessionId, requestId, token, action });
            if (submit) return submit();
            return { ok: true };
        },
        denyIdentityToken: async (sessionId, requestId, action) => { calls.deny.push({ sessionId, requestId, action }); return { ok: true }; },
    };
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    for (const s of sessions) store.dispatch({ type: "sessions/merged", session: s });
    const controller = new PilotSwarmUiController({ store, transport });
    return { controller, store, calls };
}

const approvalEvent = (over = {}) => ({
    eventType: "identity.token_approval_requested",
    seq: 10,
    createdAt: new Date(NOW).toISOString(),
    data: { requestId: "r-1", resource: "ado", scope: SCOPE, action: "Read Azure DevOps as you (ado_rest GET)", agent: "generic", kind: "approval", ...over },
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const modalOf = (store) => store.getState().ui.modal;
const noCanary = (store) => assert.ok(!JSON.stringify(store.getState(), (k, v) => (v instanceof Map ? [...v.entries()] : v)).includes(CANARY), "the token must not be kept in UI state");

test("TP-01 an approval request in the owner's identity tree opens a confirm prompt naming service, action and agent", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    const modal = modalOf(store);
    assert.equal(modal?.type, "confirm");
    assert.equal(modal.action, "identityTokenApproval");
    assert.equal(modal.sessionId, "idc");
    assert.equal(modal.requestId, "r-1");
    assert.match(String(modal.message), /Azure DevOps|ADO/);
    assert.match(String(modal.message), /ado_rest/);
    assert.match(String(modal.message), /generic/i);
    assert.equal(calls.acquire.length, 0, "nothing is acquired before the owner allows");
});

test("TP-02 Allow acquires a token for the scope (popup allowed) and submits it; the UI keeps no token", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.acquire, [{ scope: SCOPE, interactive: true }]);
    assert.deepEqual(calls.submit, [{ sessionId: "idc", requestId: "r-1", token: CANARY, action: "Read Azure DevOps as you (ado_rest GET)" }]);
    assert.equal(modalOf(store), null);
    noCanary(store);
    assert.ok(!String(store.getState().ui.statusText ?? "").includes(CANARY));
});

test("TP-03 Deny (closing the prompt) tells the portal; no token is acquired", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    controller.closeModal();
    await settle();
    assert.deepEqual(calls.deny, [{ sessionId: "idc", requestId: "r-1", action: "Read Azure DevOps as you (ado_rest GET)" }]);
    assert.equal(calls.acquire.length, 0);
    assert.equal(calls.submit.length, 0);
    assert.equal(modalOf(store), null);
});

test("TP-04 a renewal near expiry is answered silently, without a prompt", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-2", kind: "renewal" }));
    await settle();
    await settle();
    assert.equal(modalOf(store), null);
    assert.deepEqual(calls.acquire, [{ scope: SCOPE, interactive: false }]);
    assert.deepEqual(calls.submit, [{ sessionId: "idc", requestId: "r-2", token: CANARY, action: "Read Azure DevOps as you (ado_rest GET)" }]);
    noCanary(store);
});

test("TP-05 a renewal whose silent sign-in fails falls back to the prompt", async () => {
    const { controller, store, calls } = makeController({
        acquire: ({ interactive }) => { if (!interactive) throw Object.assign(new Error("interaction_required"), { errorCode: "interaction_required" }); return CANARY; },
    });
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-3", kind: "renewal" }));
    await settle();
    await settle();
    assert.equal(modalOf(store)?.action, "identityTokenApproval");
    assert.equal(calls.submit.length, 0);
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.submit, [{ sessionId: "idc", requestId: "r-3", token: CANARY, action: "Read Azure DevOps as you (ado_rest GET)" }]);
});

test("TP-06 a sign-in failure after Allow denies the request and reaches the status line without a token", async () => {
    const { controller, store, calls } = makeController({
        acquire: () => { throw Object.assign(new Error("AADSTS65001: consent required"), { errorCode: "consent_required" }); },
    });
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await controller.confirmModal();
    await settle();
    assert.equal(calls.submit.length, 0);
    assert.deepEqual(calls.deny, [{ sessionId: "idc", requestId: "r-1", action: "Read Azure DevOps as you (ado_rest GET)" }]);
    assert.match(String(store.getState().ui.statusText ?? ""), /sign-in|consent/i);
});

test("TP-07 managed sessions, duplicate and stale requests do not prompt", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("m1", approvalEvent({ requestId: "r-m" }));
    await settle();
    assert.equal(modalOf(store), null, "a managed session never prompts");

    controller.mergeSessionEvent("idc", { ...approvalEvent({ requestId: "r-old" }), createdAt: new Date(NOW - 10 * 60 * 1000).toISOString() });
    await settle();
    assert.equal(modalOf(store), null, "a request older than its 2-minute window never prompts");

    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-1" }));
    await settle();
    await controller.confirmModal();
    await settle();
    controller.mergeSessionEvent("idc", { ...approvalEvent({ requestId: "r-1" }), seq: 11 });
    await settle();
    assert.equal(modalOf(store), null, "an answered request never prompts again");
    assert.equal(calls.submit.length, 1);
});

test("TP-10 a sub-agent's request shown in the root view opens one prompt and is answered for the tree", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("ida", approvalEvent({ requestId: "r-sub", askingSessionId: "idc" }));
    await settle();
    const modal = modalOf(store);
    assert.equal(modal?.action, "identityTokenApproval");
    assert.equal(modal.identityTokenRequest.askingSessionId, "idc");
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-sub", askingSessionId: "idc" }));
    await settle();
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.submit.map((c) => [c.sessionId, c.requestId]), [["ida", "r-sub"]], "one answer, from the root view");
    assert.equal(modalOf(store), null, "the child's copy does not prompt again");
});

test("TP-08 the approval event never carries a token into the transcript", async () => {
    const { controller, store } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent({ token: CANARY }));
    await settle();
    noCanary(store);
});

test("TP-09 Provider and portal error text never reaches the status line; only fixed text and allowlisted codes", async () => {
    const PROVIDER = "AADSTS65001: consent_required for oid-alice; hint eyJ0eXAiOiJKV1Qi.provider-leak.sig";
    const signIn = makeController({ acquire: () => { throw Object.assign(new Error(PROVIDER), { errorCode: "AADSTS65001" }); } });
    signIn.controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await signIn.controller.confirmModal();
    await settle();
    const signInText = String(signIn.store.getState().ui.statusText ?? "");
    assert.equal(signInText, "Sign-in failed. The tool call was denied.");
    assert.deepEqual(signIn.calls.deny.map((d) => d.requestId), ["r-1"], "positive control: the failure path ran");

    for (const [error, shown] of [
        [Object.assign(new Error(`upstream said ${PROVIDER}`), { code: "IDENTITY_TOKEN_INVALID" }), "Token handoff refused: IDENTITY_TOKEN_INVALID"],
        [Object.assign(new Error(PROVIDER), { code: "AADSTS65001" }), "Token handoff refused: INTERNAL_ERROR"],
        [new Error(PROVIDER), "Token handoff refused: INTERNAL_ERROR"],
    ]) {
        const { controller, store, calls } = makeController({ submit: () => { throw error; } });
        controller.mergeSessionEvent("idc", approvalEvent());
        await settle();
        await controller.confirmModal();
        await settle();
        assert.equal(calls.submit.length, 1, "positive control: the submit failed");
        const state = JSON.stringify(store.getState(), (k, v) => (v instanceof Map ? [...v.entries()] : v));
        assert.equal(String(store.getState().ui.statusText ?? ""), shown);
        for (const needle of ["AADSTS65001", "consent_required", "provider-leak", "upstream said", CANARY]) {
            assert.ok(!state.includes(needle), `UI state carries ${needle}`);
        }
    }
});

test("TP-11 the prompt shows the session, the prompt that started it, the tool call and the parent session; never a body, header or token", async () => {
    const { controller, store } = makeController();
    controller.mergeSessionEvent("ida", approvalEvent({
        requestId: "r-ctx", askingSessionId: "idc",
        askingSessionTitle: "Child helper", promptExcerpt: "List my work items",
        toolName: "ado_rest", httpMethod: "GET", httpPath: "/contoso/_apis/connectionData", resourceOrganization: "contoso",
        parentSessionId: "ida", parentSessionTitle: "Mine",
        body: CANARY, authorization: `Bearer ${CANARY}`, headers: { authorization: CANARY },
    }));
    await settle();
    const modal = modalOf(store);
    assert.equal(modal?.action, "identityTokenApproval");
    assert.equal(modal.title, "Allow as you?");
    assert.match(String(modal.message), /^This session needs your sign-in for the next tool call\./);
    const details = Object.fromEntries(modal.identityTokenDetails.map((d) => [d.label, d]));
    assert.deepEqual(Object.keys(details), ["Session", "Prompt that started it", "Tool call", "Parent session"]);
    assert.equal(details.Session.text, "Child helper (idc)");
    assert.equal(details.Session.sessionId, "idc");
    assert.equal(details["Prompt that started it"].text, "List my work items");
    assert.equal(details["Tool call"].text, "ado_rest GET /contoso/_apis/connectionData (contoso)");
    assert.equal(details["Parent session"].text, "Mine (ida)");
    assert.equal(details["Parent session"].sessionId, "ida");
    noCanary(store);
});

test("TP-12 a root session's prompt has no parent section, and missing details are left out", async () => {
    const { controller, store } = makeController();
    controller.mergeSessionEvent("ida", approvalEvent({ requestId: "r-root", askingSessionId: "ida", toolName: "ado_rest", httpMethod: "GET", httpPath: "/contoso/_apis/wit/wiql" }));
    await settle();
    const labels = modalOf(store).identityTokenDetails.map((d) => d.label);
    assert.deepEqual(labels, ["Session", "Tool call"]);
    assert.equal(modalOf(store).identityTokenDetails[0].text, "Mine (ida)", "the title falls back to the session list");
});
