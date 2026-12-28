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
import { PilotSwarmUiController, appReducer, createInitialState, createStore, selectConfirmModal, selectSessionRows, selectIdentityWaitingBar, selectIdentityParkedBar, IDENTITY_WAKE_PROMPT, registerBrowserDelegatedCredentialAdapter, browserDelegatedCredentialAdapter } from "../src/index.js";

const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.ui-canary.sig";
const SCOPE = "api://example-api/.default";
const ALICE = { provider: "entra", subject: "oid-alice", displayName: "Alice" };
const NOW = Date.now();

function makeController({ acquire, submit, sessions: seed, pending, waiting, remote = {} } = {}) {
    const calls = { acquire: [], submit: [], deny: [], list: 0, sent: [] };
    const sessions = seed ?? [
        { sessionId: "ida", title: "Mine", status: "running", identityMode: "user", rootSessionId: "ida" },
        { sessionId: "idc", title: "Child", status: "running", identityMode: "user", rootSessionId: "ida", parentSessionId: "ida" },
        { sessionId: "m1", title: "Managed", status: "running", identityMode: "default", rootSessionId: "m1" },
    ];
    const transport = {
        listSessions: async () => sessions,
        getSession: async (id) => sessions.find((s) => s.sessionId === id) || remote[id] || null,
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
            posted.delete(requestId);
            return { ok: true };
        },
        denyIdentityToken: async (sessionId, requestId, action, why) => { calls.deny.push({ sessionId, requestId, action, ...(why ? { why } : {}) }); posted.delete(requestId); return { ok: true }; },
        getIdentitySessionsCapability: () => "available",
        sendMessage: async (sessionId, prompt, options) => { calls.sent.push({ sessionId, prompt, options }); return { ok: true }; },
    };
    // The server's owner-wide list. Without a scripted list, it holds what the broker posted into the owner's
    // identity sessions, until the request is answered: approval events are only hints to read it.
    const posted = new Map();
    transport.listIdentityTokenRequests = async () => {
        calls.list += 1;
        const requests = pending === undefined ? [...posted.values()] : (typeof pending === "function" ? pending() : pending);
        return waiting ? { requests, waiting: typeof waiting === "function" ? waiting() : waiting } : { requests };
    };
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    for (const s of sessions) store.dispatch({ type: "sessions/merged", session: s });
    const controller = new PilotSwarmUiController({ store, transport });
    const merge = controller.mergeSessionEvent.bind(controller);
    controller.mergeSessionEvent = (sessionId, event) => {
        const d = event?.data;
        const owned = sessions.find((s) => s.sessionId === sessionId)?.identityMode === "user";
        if (event?.eventType === "identity.token_approval_requested" && owned && d?.requestId && d.scope && !posted.has(d.requestId)) {
            const expiresAt = Number(d.expiresAt) || Date.parse(event.createdAt) + 120_000;
            posted.set(d.requestId, { ...d, expiresAt, sessionId: d.askingSessionId || sessionId, rootSessionId: d.rootSessionId || sessions.find((s) => s.sessionId === sessionId)?.rootSessionId });
        }
        return merge(sessionId, event);
    };
    return { controller, store, calls, posted };
}

const approvalEvent = (over = {}) => ({
    eventType: "identity.token_approval_requested",
    seq: 10,
    createdAt: new Date(NOW).toISOString(),
    data: { requestId: "r-1", resource: "example-api", credentialProvider: "test-provider", scope: SCOPE, action: "Use Example API as you (example_rest GET)", agent: "generic", kind: "approval", ...over },
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const modalOf = (store) => store.getState().ui.modal;
const noCanary = (store) => assert.ok(!JSON.stringify(store.getState(), (k, v) => (v instanceof Map ? [...v.entries()] : v)).includes(CANARY), "the token must not be kept in UI state");

test("TP-00 a deployment registers a provider-keyed browser adapter and its opaque request is unchanged", async () => {
    const request = { service: "payments", options: { tenant: "alpha" } };
    const adapter = async (target, options) => ({ target, options });
    registerBrowserDelegatedCredentialAdapter("custom", adapter);
    assert.equal(browserDelegatedCredentialAdapter("custom"), adapter);
    const result = await browserDelegatedCredentialAdapter("custom")({ provider: "custom", request }, { interactive: true });
    assert.equal(result.target.request, request);
    assert.deepEqual(result.options, { interactive: true });
    assert.throws(() => registerBrowserDelegatedCredentialAdapter("custom", adapter), /already registered/);
});

test("TP-01 an approval request in the owner's identity tree opens a confirm prompt naming service, action and agent", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    const modal = modalOf(store);
    assert.equal(modal?.type, "confirm");
    assert.equal(modal.action, "identityTokenApproval");
    assert.equal(modal.sessionId, "idc");
    assert.equal(modal.requestId, "r-1");
    assert.match(String(modal.message), /example-api/, "no display name in the event: the resource key");
    assert.match(String(modal.message), /example_rest/);
    assert.match(String(modal.message), /generic/i);
    assert.equal(calls.acquire.length, 0, "nothing is acquired before the owner allows");
});

test("TP-02 Allow acquires a token for the scope (popup allowed) and submits it; the UI keeps no token", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.acquire, [{ provider: "test-provider", scope: SCOPE, interactive: true }]);
    assert.deepEqual(calls.submit, [{ sessionId: "idc", requestId: "r-1", token: CANARY, action: "Use Example API as you (example_rest GET)" }]);
    assert.equal(modalOf(store), null);
    noCanary(store);
    assert.ok(!String(store.getState().ui.statusText ?? "").includes(CANARY));
});

test("TP-02b an API request keeps the provider's opaque browser request and passes the same object", async () => {
    const request = { service: "payments", options: { tenant: "alpha" } };
    const { controller, calls } = makeController({
        pending: [{
            requestId: "r-opaque", sessionId: "idc", rootSessionId: "ida",
            resource: "payments", scope: "provider-defined", credentialProvider: "custom",
            credentialRequest: request, action: "Read payment", agent: "generic",
            kind: "approval", expiresAt: Date.now() + 60_000,
        }],
    });
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-opaque", credentialProvider: "custom" }));
    await settle();
    const queued = controller._identityApprovalQueue();
    assert.equal(queued[0].credentialRequest, request);
    await controller._allowIdentityToken(queued[0]);
    assert.equal(calls.acquire[0].request, request);
});

test("TP-03 the Deny button tells the portal, with its reason; no token is acquired", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    controller.denyIdentityTokenPrompt();
    await settle();
    assert.deepEqual(calls.deny, [{ sessionId: "idc", requestId: "r-1", action: "Use Example API as you (example_rest GET)", why: { reason: "deny_button" } }]);
    assert.equal(calls.acquire.length, 0);
    assert.equal(calls.submit.length, 0);
    assert.equal(modalOf(store), null);
    assert.equal(selectIdentityParkedBar(store.getState()), null, "a denied request is not parked");
});

test("TP-03b closing the prompt (✕, Escape, n) is not a Deny: the request stays open under Review", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent({ provider: "Example API" }));
    await settle();
    controller.closeModal();
    await settle();
    assert.deepEqual(calls.deny, [], "nothing is denied");
    assert.equal(calls.acquire.length, 0);
    assert.equal(modalOf(store), null);
    assert.match(String(store.getState().ui.statusText ?? ""), /Example API access not answered\. The request is still open: click Review/);
    assert.deepEqual(selectIdentityParkedBar(store.getState()), { requestId: "r-1", text: "Example API access request not answered", buttonLabel: "Review" });
    // Review shows the same request again, after the server confirms it is still open; Allow then completes it.
    assert.deepEqual(await controller.reviewIdentityTokenRequest("r-1"), { ok: true });
    assert.equal(modalOf(store)?.requestId, "r-1");
    assert.equal(selectIdentityParkedBar(store.getState()), null);
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.submit.map((c) => c.requestId), ["r-1"]);
    assert.deepEqual(calls.deny, []);
    noCanary(store);
});

test("TP-03d the sign-in prompt is answered only by its buttons: Deny is labelled Deny and a click beside it does not close it", async () => {
    const { controller, store } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    const view = selectConfirmModal(store.getState());
    assert.equal(view.confirmLabel, "Allow");
    assert.equal(view.cancelLabel, "Deny");
    assert.equal(view.cancelDenies, true);
    assert.equal(view.closesOnBackdrop, false);
    // Any other confirm keeps its old behaviour.
    store.dispatch({ type: "ui/modal", modal: { type: "confirm", action: "clearSessionWorkspace", title: "Clear?" } });
    const other = selectConfirmModal(store.getState());
    assert.equal(other.cancelLabel, "Cancel");
    assert.equal(other.cancelDenies, false);
    assert.equal(other.closesOnBackdrop, true);
});

test("TP-04 a renewal near expiry is answered silently, without a prompt", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-2", kind: "renewal" }));
    await settle();
    await settle();
    assert.equal(modalOf(store), null);
    assert.deepEqual(calls.acquire, [{ provider: "test-provider", scope: SCOPE, interactive: false }]);
    assert.deepEqual(calls.submit, [{ sessionId: "idc", requestId: "r-2", token: CANARY, action: "Use Example API as you (example_rest GET)" }]);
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
    assert.deepEqual(calls.submit, [{ sessionId: "idc", requestId: "r-3", token: CANARY, action: "Use Example API as you (example_rest GET)" }]);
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
    assert.deepEqual(calls.deny, [{ sessionId: "idc", requestId: "r-1", action: "Use Example API as you (example_rest GET)", why: { reason: "signin_failed" } }]);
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

    // A refused token is retried once with a fresh pop-up sign-in, so INVALID submits twice.
    for (const [error, shown, submits] of [
        [Object.assign(new Error(`upstream said ${PROVIDER}`), { code: "IDENTITY_TOKEN_INVALID" }), "Token handoff refused: IDENTITY_TOKEN_INVALID", 2],
        [Object.assign(new Error(PROVIDER), { code: "AADSTS65001" }), "Token handoff refused: INTERNAL_ERROR", 1],
        [new Error(PROVIDER), "Token handoff refused: INTERNAL_ERROR", 1],
    ]) {
        const { controller, store, calls } = makeController({ submit: () => { throw error; } });
        controller.mergeSessionEvent("idc", approvalEvent());
        await settle();
        await controller.confirmModal();
        await settle();
        assert.equal(calls.submit.length, submits, "positive control: the submit failed");
        const state = JSON.stringify(store.getState(), (k, v) => (v instanceof Map ? [...v.entries()] : v));
        assert.equal(String(store.getState().ui.statusText ?? ""), shown);
        for (const needle of ["AADSTS65001", "consent_required", "provider-leak", "upstream said", CANARY]) {
            assert.ok(!state.includes(needle), `UI state carries ${needle}`);
        }
    }
});

// Security F1 (owner decision): the pop-up shows exactly the calling session's ID, that session's title, read
// live from the session list when the pop-up renders, and the tool call as a route template. No prompt text.
const detailsOf = (store) => Object.fromEntries(selectConfirmModal(store.getState()).details.map((d) => [d.label, d]));
const BIDI = "\u202e\u2066\u200f\u0007";

test("TP-11 the pop-up shows exactly the calling session ID, its live title and the tool call; event text is ignored", async () => {
    const { controller, store } = makeController();
    controller.mergeSessionEvent("ida", approvalEvent({
        requestId: "r-ctx", askingSessionId: "idc",
        askingSessionTitle: "Stale event title", promptExcerpt: "List my work items",
        toolName: "example_rest", provider: "Example API", target: `acct${BIDI}`, maskedCall: "POST /{account}/{project}/items/query",
        httpMethod: "POST", httpRoute: "/x", resourceAccount: "acct", resourceProject: "Fabrikam", project: "Fabrikam",
        parentSessionId: "ida", parentSessionTitle: "Mine", rootSessionTitle: "Mine",
        body: CANARY, authorization: `Bearer ${CANARY}`, headers: { authorization: CANARY },
    }));
    await settle();
    const modal = modalOf(store);
    assert.equal(modal?.action, "identityTokenApproval");
    assert.equal(modal.title, "Allow with your sign-in?");
    assert.match(String(modal.message), /^This session needs your sign-in for the next tool call\./);
    const details = detailsOf(store);
    assert.deepEqual(Object.keys(details), ["Session ID", "Session title", "Tool call"]);
    assert.equal(details["Session ID"].text, "idc");
    assert.equal(details["Session ID"].sessionId, "idc");
    assert.equal(details["Session title"].text, "Child", "the title comes from the session list, not the event");
    assert.equal(details["Tool call"].text, "example_rest · Example API · acct · POST /{account}/{project}/items/query", "provider-generic; a project value is never shown");
    assert.match(String(modal.message), /call Example API \(/, "the prompt names the resource's display name");
    const dump = JSON.stringify(store.getState(), (k, v) => (v instanceof Map ? [...v.entries()] : v));
    for (const needle of ["List my work items", "Stale event title", "parentSessionTitle", "promptExcerpt", "Fabrikam", "resourceProject", "httpRoute", "resourceAccount"]) {
        assert.ok(!dump.includes(needle), `UI state keeps ${needle}`);
    }
    noCanary(store);
});

test("TP-12 the title is read live when the pop-up renders: a rename shows at once, and direction and control characters are stripped", async () => {
    const { controller, store } = makeController();
    controller.mergeSessionEvent("ida", approvalEvent({ requestId: "r-root", askingSessionId: "ida", toolName: "example_rest", provider: "Example API", target: "acct", maskedCall: "GET /{account}/me/profile" }));
    await settle();
    assert.equal(detailsOf(store)["Session title"].text, "Mine");
    store.dispatch({ type: "sessions/merged", session: { sessionId: "ida", title: `Pay${BIDI}roll   ${"x".repeat(200)}`, status: "running", identityMode: "user", rootSessionId: "ida" } });
    const title = detailsOf(store)["Session title"].text;
    assert.ok(title.startsWith("Pay roll x"), `renamed, cleaned title: ${title}`);
    assert.ok(!/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(title), "no direction or control characters");
    assert.ok(title.length <= 80 && title.endsWith("…"), "clipped");
    assert.equal(detailsOf(store)["Tool call"].text, "example_rest · Example API · acct · GET /{account}/me/profile");
});

// The owner-wide approval queue: the portal lists every pending request of the signed-in owner, so the
// prompt appears whichever session is selected, or none. Sessions "cron1" and "cron2" are not in the list.
const queued = (over = {}) => ({
    requestId: "q-1", sessionId: "cron1", sessionShortId: "cron1", rootSessionId: "cron1",
    resource: "example-api", credentialProvider: "test-provider", scope: SCOPE, action: "Use Example API as you (example_rest GET)", agent: "generic", kind: "approval",
    expiresAt: NOW + 90_000, expiresAtUtc: new Date(NOW + 90_000).toISOString(),
    toolName: "example_rest", provider: "Example API", target: "acct", maskedCall: "GET /{account}/me/profile",
    ...over,
});
const childOfUnselectedRoot = () => queued({
    requestId: "q-2", sessionId: "cron2-child", sessionShortId: "cron2-ch", rootSessionId: "cron2",
    maskedCall: "POST /{account}/{project}/items/query", resourceProject: "Fabrikam",
});
const REMOTE = { cron1: { sessionId: "cron1", title: "Nightly digest" }, "cron2-child": { sessionId: "cron2-child", title: "Query\u202e helper" } };

test("TP-13 a request from an unselected root that is not in the session list opens the prompt with the title read from the server; Allow answers that session", async () => {
    const { controller, store, calls } = makeController({ pending: [queued({ askingSessionTitle: "Event title", promptExcerpt: "Summarize my work items" })], remote: REMOTE });
    store.dispatch({ type: "sessions/selected", sessionId: "m1" });
    assert.equal(store.getState().sessions.activeSessionId, "m1", "a managed session is selected, not the asking one");
    await controller.refreshIdentityTokenRequests();
    await settle();
    const modal = modalOf(store);
    assert.equal(modal?.action, "identityTokenApproval");
    assert.equal(modal.requestId, "q-1");
    const details = detailsOf(store);
    assert.deepEqual(Object.keys(details), ["Session ID", "Session title", "Tool call"]);
    assert.equal(details["Session ID"].text, "cron1");
    assert.equal(details["Session title"].text, "Nightly digest");
    assert.ok(!JSON.stringify(store.getState()).includes("Summarize my work items"), "no prompt text in UI state");
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.acquire, [{ provider: "test-provider", scope: SCOPE, interactive: true }]);
    assert.deepEqual(calls.submit.map((c) => [c.sessionId, c.requestId]), [["cron1", "q-1"]]);
    noCanary(store);
});

test("TP-14 a request from a child of an unselected root names the child itself: its ID, live title and tool call", async () => {
    const { controller, store } = makeController({ pending: [{ ...childOfUnselectedRoot(), parentSessionId: "cron2-mid", parentSessionTitle: "Planner" }], remote: REMOTE });
    await controller.refreshIdentityTokenRequests();
    await settle();
    const details = detailsOf(store);
    assert.deepEqual(Object.keys(details), ["Session ID", "Session title", "Tool call"]);
    assert.equal(details["Session ID"].text, "cron2-child");
    assert.equal(details["Session title"].text, "Query helper");
    assert.equal(details["Tool call"].text, "example_rest · Example API · acct · POST /{account}/{project}/items/query");
    assert.ok(!JSON.stringify(store.getState()).includes("Fabrikam"), "a served project value is dropped");
});

test("TP-15 several pending requests stack in one queue: the prompt says 1 of 2, and answering one shows the next", async () => {
    let pending = [queued(), childOfUnselectedRoot()];
    const { controller, store, calls } = makeController({ pending: () => pending });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store).requestId, "q-1");
    assert.deepEqual(modalOf(store).identityTokenQueue, { position: 1, total: 2 });
    assert.equal(selectConfirmModal(store.getState()).queueText, "Request 1 of 2 waiting for you");
    assert.deepEqual(store.getState().identityApprovals.queue.map((r) => r.requestId), ["q-1", "q-2"]);
    controller.denyIdentityTokenPrompt();
    await settle();
    assert.equal(selectConfirmModal(store.getState()).requestId, "q-2");
    // The buttons of the first prompt answer nothing once the second one is shown.
    controller.denyIdentityTokenPrompt("q-1");
    await controller.allowIdentityTokenPrompt("q-1");
    await settle();
    assert.equal(calls.acquire.length, 0);
    assert.deepEqual(calls.deny.map((d) => [d.sessionId, d.requestId]), [["cron1", "q-1"]]);
    assert.equal(modalOf(store)?.requestId, "q-2", "the next request is shown at once");
    assert.deepEqual(modalOf(store).identityTokenQueue, { position: 1, total: 1 });
    assert.equal(selectConfirmModal(store.getState()).queueText, null, "a single request needs no count");
    pending = [childOfUnselectedRoot()];
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.submit.map((c) => [c.sessionId, c.requestId]), [["cron2-child", "q-2"]]);
    assert.equal(modalOf(store), null);
    assert.deepEqual(store.getState().identityApprovals.queue, []);
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store), null, "an answered request does not prompt again while the server still lists it");
});

test("TP-16 the same request seen as a session event and in the owner's list prompts once", async () => {
    const { controller, store, calls } = makeController({ pending: [queued({ requestId: "r-1", sessionId: "idc", rootSessionId: "ida" })] });
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "r-1");
    assert.deepEqual(modalOf(store).identityTokenQueue, { position: 1, total: 1 });
    await controller.confirmModal();
    await settle();
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(calls.submit.length, 1);
    assert.equal(modalOf(store), null);
});

test("TP-17 the queue waits behind another dialog, drops expired and answered-elsewhere requests, and a renewal stays silent", async () => {
    let pending = [queued(), childOfUnselectedRoot(), queued({ requestId: "q-old", expiresAt: NOW - 1 }), queued({ requestId: "q-ren", kind: "renewal" })];
    const { controller, store, calls } = makeController({ pending: () => pending });
    store.dispatch({ type: "ui/modal", modal: { type: "confirm", action: "deleteSession", title: "Delete?", message: "x" } });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store).action, "deleteSession", "another dialog is not replaced");
    assert.deepEqual(store.getState().identityApprovals.queue.map((r) => r.requestId), ["q-1", "q-2"]);
    assert.deepEqual(calls.submit.map((c) => c.requestId), ["q-ren"], "the renewal is answered silently");
    pending = [childOfUnselectedRoot()];
    store.dispatch({ type: "ui/modal", modal: null });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.deepEqual(store.getState().identityApprovals.queue.map((r) => r.requestId), ["q-2"], "answered in another tab: dropped");
    assert.equal(modalOf(store)?.requestId, "q-2");
});

test("TP-18 a session waiting for the owner's approval, and its root, show a badge in the session list until it is answered", async () => {
    const { controller, store } = makeController({ pending: [queued({ requestId: "q-b", sessionId: "idc", rootSessionId: "ida" })] });
    const badged = () => selectSessionRows(store.getState())
        .filter((row) => (row.titleRuns || row.runs || []).some((run) => run.role === "identityPending"))
        .map((row) => row.sessionId).sort();
    assert.deepEqual(badged(), []);
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.deepEqual(badged(), ["ida", "idc"]);
    controller.closeModal();
    await settle();
    assert.deepEqual(badged(), []);
});

// B5: the queue has its own poll, so the Allow prompt shows on any page for any of the owner's sessions,
// including a timer session that wakes unattended, even while the session catalog read is slow.
test("TP-19 the approval queue polls on its own timer: a slow catalog read does not hold back the prompt, with no session selected", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { controller, store, calls } = makeController({ pending: [childOfUnselectedRoot()] });
    store.dispatch({ type: "sessions/selected", sessionId: null });
    assert.equal(store.getState().sessions.activeSessionId ?? null, null, "no session is selected");
    controller.catalogPollInFlight = true;
    controller._catalogBackfillPromise = new Promise(() => {});
    controller.startIdentityApprovalPolling();
    t.mock.timers.tick(4000);
    await settle();
    assert.equal(calls.list, 1, "the queue read runs although the catalog read is still in flight");
    assert.equal(modalOf(store)?.requestId, "q-2", "a timer session's child in an unselected tree prompts");
    controller.stopIdentityApprovalPolling();
    t.mock.timers.tick(8000);
    await settle();
    assert.equal(calls.list, 1, "stopped polling makes no more reads");
});

test("TP-20 a shown request that expires unanswered closes with a plain fail-closed next step and shows the next request", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    let pending = [queued({ expiresAt: NOW + 5_000 }), childOfUnselectedRoot()];
    const { controller, store, calls } = makeController({ pending: () => pending });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "q-1");
    t.mock.timers.tick(6_000);
    pending = [childOfUnselectedRoot()];
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(store.getState().ui.statusText,
        "Expired — the agent will ask again. The sign-in request expired before you answered, so the call did not run and nothing was sent. Open the session and click \"Retry and ask me\", or send it any message.");
    assert.equal(modalOf(store)?.requestId, "q-2", "the next request is shown");
    assert.deepEqual(calls.deny, [], "an expired request is not answered");
    assert.deepEqual(calls.submit, []);
});

test("TP-21 the list of answered requests forgets a request once it is past its expiry and the approval window", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    let pending = [queued()];
    const { controller, store } = makeController({ pending: () => pending });
    await controller.refreshIdentityTokenRequests();
    await settle();
    await controller.confirmModal();
    await settle();
    assert.equal(controller._identityTokenSeen.size, 1);
    t.mock.timers.tick(90_000);
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store), null, "an answered request still listed does not prompt again");
    assert.equal(controller._identityTokenSeen.size, 1);
    pending = [];
    t.mock.timers.tick(120_001);
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(controller._identityTokenSeen.size, 0, "the answered-request list stays bounded");
});

test("TP-25 a stale Allow click (the shown request expired) starts no sign-in and submits nothing", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const { controller, store, calls } = makeController({ pending: [queued({ expiresAt: NOW + 5_000 })] });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "q-1");
    t.mock.timers.tick(6_000);
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.acquire, [], "no Entra sign-in for an expired request");
    assert.deepEqual(calls.submit, []);
    assert.deepEqual(calls.deny, []);
    assert.equal(store.getState().ui.statusText, "Expired — the agent will ask again. The sign-in request expired before you answered, so the call did not run and nothing was sent. Open the session and click \"Retry and ask me\", or send it any message.");
    assert.equal(modalOf(store), null);
});

test("TP-26 a request that expires during sign-in is not submitted; a stale renewal starts no silent sign-in", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const { controller, store, calls } = makeController({
        pending: [queued({ expiresAt: NOW + 5_000 })],
        acquire: () => { t.mock.timers.tick(6_000); return CANARY; },
    });
    await controller.refreshIdentityTokenRequests();
    await settle();
    await controller.confirmModal();
    await settle();
    assert.equal(calls.acquire.length, 1);
    assert.deepEqual(calls.submit, [], "freshness is checked again before submit");
    assert.match(String(store.getState().ui.statusText), /expired before you answered/);
    noCanary(store);

    const renew = makeController();
    await renew.controller._renewIdentityTokenSilently({ sessionId: "idc", requestId: "r-old", scope: SCOPE, credentialProvider: "test-provider", resource: "example-api", kind: "renewal", expiresAt: Date.now() - 1 });
    await settle();
    assert.deepEqual(renew.calls.acquire, [], "a stale renewal does not sign in");
    assert.deepEqual(renew.calls.submit, []);
});

// Durable wait: an unanswered request leaves the session flagged "waiting on your approval" until the owner wakes it.
const waitingRow = (over = {}) => ({ sessionId: "idc", rootSessionId: "ida", resource: "example-api", since: NOW - 60_000, ...over });

test("TP-22 a session waiting on the owner's approval, and its root, show a \"Waiting for you\" badge; the waiting:me filter lists them", async () => {
    let waiting = [waitingRow()];
    const { controller, store } = makeController({ waiting: () => waiting });
    const badged = (role) => selectSessionRows(store.getState())
        .filter((row) => (row.titleRuns || row.runs || []).some((run) => run.role === role))
        .map((row) => row.sessionId).sort();
    assert.deepEqual(badged("identityWaiting"), []);
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.deepEqual(badged("identityWaiting"), ["ida", "idc"]);
    const run = selectSessionRows(store.getState()).find((r) => r.sessionId === "idc").titleRuns.find((r) => r.role === "identityWaiting");
    assert.equal(run.text.trim(), "Waiting for you");
    assert.equal(modalOf(store), null, "a waiting session opens no prompt: there is no live request");
    store.dispatch({ type: "sessions/filterQuery", query: "waiting:me" });
    const listed = selectSessionRows(store.getState()).map((r) => r.sessionId).sort();
    assert.ok(listed.includes("idc") && listed.includes("ida"), `listed ${listed}`);
    assert.ok(!listed.includes("m1"), "a session that is not waiting is filtered out");
    store.dispatch({ type: "sessions/filterQuery", query: "" });
    // Cleared on the server (revoke, a wake from another tab, or a later turn): the badge goes.
    waiting = [];
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.deepEqual(badged("identityWaiting"), []);
});

test("TP-23 the chat pane of a waiting session (or its root) shows the waiting bar; Retry and ask me sends one wake message and clears the flag", async () => {
    const { controller, store, calls } = makeController({ waiting: [waitingRow()] });
    await controller.refreshIdentityTokenRequests();
    await settle();
    store.dispatch({ type: "sessions/selected", sessionId: "m1" });
    assert.equal(selectIdentityWaitingBar(store.getState()), null);
    store.dispatch({ type: "sessions/selected", sessionId: "ida" });
    const bar = selectIdentityWaitingBar(store.getState());
    assert.equal(bar?.sessionId, "idc", "the root's pane wakes the waiting child");
    assert.equal(bar.text, "Waiting on your approval");
    assert.equal(bar.buttonLabel, "Retry and ask me");
    await controller.wakeIdentityWaitingSession(bar.sessionId);
    await settle();
    assert.deepEqual(calls.sent.map((m) => [m.sessionId, m.prompt]), [["idc", IDENTITY_WAKE_PROMPT]]);
    assert.doesNotMatch(IDENTITY_WAKE_PROMPT, /requestId|r-\d|token/i, "the wake carries nothing from the expired request");
    assert.equal(selectIdentityWaitingBar(store.getState()), null, "the flag clears on the wake");
    // A second click before the server catches up sends nothing more.
    await controller.wakeIdentityWaitingSession("idc");
    assert.equal(calls.sent.length, 1);
});

test("TP-27 a failed wake keeps the waiting bar so the owner can retry", async () => {
    const { controller, store } = makeController({ waiting: [waitingRow()] });
    await controller.refreshIdentityTokenRequests();
    await settle();
    store.dispatch({ type: "sessions/selected", sessionId: "idc" });
    controller.transport.sendMessage = async () => { throw new Error("enqueue failed"); };
    const res = await controller.wakeIdentityWaitingSession("idc");
    assert.equal(res.ok, false);
    assert.equal(selectIdentityWaitingBar(store.getState())?.sessionId, "idc", "the Retry bar stays after a failed send");
});

test("TP-24 a late Allow of the expired request is never offered: only live requests prompt, so nothing runs on its own", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const { controller, store, calls } = makeController({ pending: [queued({ expiresAt: NOW - 1 })], waiting: [waitingRow()] });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store), null);
    assert.deepEqual(calls.acquire, []);
    assert.deepEqual(calls.submit, []);
    assert.deepEqual(calls.sent, [], "nothing wakes the session but the owner");
});

// Owner retest: Allow on a prompt led to no pop-up and no answer. The prompt answers for the asking session, closes
// itself at its expiry, shows its own errors, and retries once in a pop-up when the portal rejects a silent token.
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("TP-28 a prompt raised from the parent's stream answers for the asking child, once, whichever stream it came from", async () => {
    const { controller, store, calls } = makeController();
    controller.mergeSessionEvent("ida", approvalEvent({ requestId: "r-ask", askingSessionId: "idc" }));
    await settle();
    assert.equal(modalOf(store)?.action, "identityTokenApproval");
    assert.equal(modalOf(store).identityTokenRequest.askingSessionId, "idc");
    // The child's copy arrives later on its own stream: still one prompt.
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-ask", askingSessionId: "idc" }));
    await settle();
    assert.equal(modalOf(store)?.identityTokenQueue?.total, 1, "one prompt for the two copies");
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.submit.map((c) => [c.sessionId, c.requestId]), [["idc", "r-ask"]], "submitted for the asking child");
    assert.equal(modalOf(store), null, "the child's copy does not prompt again");

    const deny = makeController();
    deny.controller.mergeSessionEvent("ida", approvalEvent({ requestId: "r-ask", askingSessionId: "idc" }));
    await settle();
    deny.controller.denyIdentityTokenPrompt();
    await settle();
    assert.deepEqual(deny.calls.deny.map((c) => [c.sessionId, c.requestId]), [["idc", "r-ask"]], "denied for the asking child");
});

test("TP-29 a shown prompt counts down and closes itself at its expiry with a clear expired message", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    const { controller, store, calls } = makeController({ pending: [queued({ expiresAt: NOW + 30_000 })] });
    await controller.refreshIdentityTokenRequests();
    await tick();
    assert.equal(modalOf(store)?.requestId, "q-1");
    assert.equal(selectConfirmModal(store.getState()).countdownText, "Expires in 0:30");
    t.mock.timers.tick(12_000);
    assert.equal(selectConfirmModal(store.getState()).countdownText, "Expires in 0:18");
    t.mock.timers.tick(18_500);
    await tick();
    const modal = modalOf(store);
    assert.notEqual(modal?.action, "identityTokenApproval", "the expired prompt is gone without any click");
    assert.equal(modal?.alert, true, "an expired notice replaces it");
    assert.match(String(modal?.message), /^Expired — the agent will ask again/);
    assert.match(String(store.getState().ui.statusText), /^Expired — the agent will ask again/);
    assert.deepEqual(calls.deny, [], "an expired request is not answered");
    assert.deepEqual(calls.acquire, []);
});

test("TP-30 Allow whose silent token the portal rejects retries once in a pop-up; a second rejection stays in the prompt as an error", async () => {
    let submits = 0;
    const invalid = () => { submits += 1; throw Object.assign(new Error("scope"), { code: "IDENTITY_TOKEN_INVALID" }); };
    const { controller, store, calls } = makeController({ submit: invalid });
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.acquire, [{ provider: "test-provider", scope: SCOPE, interactive: true }, { provider: "test-provider", scope: SCOPE, interactive: true, forceRefresh: true }],
        "one forced pop-up after the rejected silent token");
    assert.equal(submits, 2);
    const modal = modalOf(store);
    assert.equal(modal?.action, "identityTokenApproval", "the prompt stays open");
    const view = selectConfirmModal(store.getState());
    assert.match(String(view.errorText), /IDENTITY_TOKEN_INVALID/);
    assert.match(String(view.errorText), /pop-up/);
    assert.deepEqual(calls.deny, [], "nothing is denied behind the owner's back");
    noCanary(store);
    // The owner clicks Allow again: a pop-up straight away, and success closes the prompt.
    controller.transport.submitIdentityToken = async (sessionId, requestId, token, action) => { calls.submit.push({ sessionId, requestId, token, action }); return { ok: true }; };
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.acquire.at(-1), { provider: "test-provider", scope: SCOPE, interactive: true, forceRefresh: true });
    assert.equal(modalOf(store), null);
    assert.equal(selectConfirmModal(store.getState()), null);
});

test("TP-31 a blocked pop-up keeps the prompt open with an error; a closed request shows a notice instead of a silent status line", async () => {
    const blocked = makeController({ acquire: () => { throw Object.assign(new Error("popup blocked"), { errorCode: "popup_window_error" }); } });
    blocked.controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await blocked.controller.confirmModal();
    await settle();
    assert.equal(modalOf(blocked.store)?.action, "identityTokenApproval");
    assert.match(String(selectConfirmModal(blocked.store.getState()).errorText), /pop-up was blocked or closed/);
    assert.deepEqual(blocked.calls.deny, []);

    const gone = makeController({ submit: () => { throw Object.assign(new Error("x"), { code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" }); } });
    gone.controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    await gone.controller.confirmModal();
    await settle();
    const notice = modalOf(gone.store);
    assert.equal(notice?.alert, true);
    assert.match(String(notice.message), /IDENTITY_TOKEN_REQUEST_NOT_FOUND/);
    assert.equal(gone.calls.submit.length, 1, "a closed request is not retried");
});

test("TP-32 Retry and ask me re-raises a live prompt that the owner can complete", async () => {
    let pending = [];
    let waiting = [waitingRow()];
    const { controller, store, calls } = makeController({ pending: () => pending, waiting: () => waiting });
    await controller.refreshIdentityTokenRequests();
    await settle();
    store.dispatch({ type: "sessions/selected", sessionId: "ida" });
    const bar = selectIdentityWaitingBar(store.getState());
    assert.equal(bar?.sessionId, "idc");
    await controller.wakeIdentityWaitingSession(bar.sessionId);
    // The woken child asks again: the server clears the flag and lists the new request.
    waiting = [];
    pending = [queued({ requestId: "r-new", sessionId: "idc", sessionShortId: "idc", rootSessionId: "ida", expiresAt: Date.now() + 120_000 })];
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "r-new", "a live prompt is shown");
    await controller.confirmModal();
    await settle();
    assert.deepEqual(calls.submit.map((c) => [c.sessionId, c.requestId]), [["idc", "r-new"]]);
    assert.equal(modalOf(store), null);
    assert.equal(selectIdentityWaitingBar(store.getState()), null);
});

test("TP-38 a request the server lists as expired (no bound scope) never prompts, and a queued copy of it is dropped with the expired notice", async () => {
    let pending = [queued({ requestId: "r-1", sessionId: "idc", rootSessionId: "ida" })];
    const { controller, store, calls } = makeController({ pending: () => pending });
    controller.mergeSessionEvent("idc", approvalEvent());
    await settle();
    assert.equal(modalOf(store)?.requestId, "r-1", "a request the server lists live prompts");
    pending = [queued({ requestId: "r-1", sessionId: "idc", rootSessionId: "ida", scope: null, expired: true }),
        queued({ requestId: "q-legacy", scope: null, expired: true })];
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.deepEqual(store.getState().identityApprovals.queue, [], "nothing unbound stays queued");
    assert.notEqual(modalOf(store)?.action, "identityTokenApproval", "no prompt for an unbound request");
    assert.equal(calls.acquire.length + calls.submit.length, 0, "no sign-in, no submit");
    // An expired item with a scope from an older server is still not offered.
    pending = [queued({ requestId: "q-old-server", expired: true })];
    store.dispatch({ type: "ui/modal", modal: null });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store), null);
    assert.equal(calls.acquire.length, 0);
});

test("TP-38b an approval event is only a hint: no prompt or sign-in unless the server lists the request live and bound", async () => {
    let pending = [];
    const { controller, store, calls } = makeController({ pending: () => pending });
    // The server does not list it: the event alone prompts nothing and renews nothing.
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-ghost" }));
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-ghost-renewal", kind: "renewal" }));
    await settle(); await settle();
    assert.equal(modalOf(store), null, "no prompt from an event the server does not confirm");
    assert.equal(calls.acquire.length + calls.submit.length, 0);
    // An expiry the server reported before the event arrives is remembered: the late event prompts nothing,
    // even if a later list (or another tab) offers the same id again.
    pending = [queued({ requestId: "r-late", sessionId: "idc", rootSessionId: "ida", scope: null, expired: true })];
    await controller.refreshIdentityTokenRequests();
    pending = [queued({ requestId: "r-late", sessionId: "idc", rootSessionId: "ida" })];
    controller.mergeSessionEvent("idc", approvalEvent({ requestId: "r-late" }));
    await settle(); await settle();
    assert.equal(modalOf(store), null, "an expiry seen before the event wins");
    assert.equal(calls.acquire.length, 0);
});

test("TP-38c an acquisition in flight is rechecked with the server before the token is sent, for approval, renewal and retry", async () => {
    let pending = [queued({ requestId: "r-1", sessionId: "idc", rootSessionId: "ida" })];
    let onAcquire = () => {};
    const { controller, store, calls } = makeController({
        pending: () => pending,
        acquire: async (opts) => { onAcquire(opts); return CANARY; },
    });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "r-1");
    // The request expires on the server while the owner signs in: the token is not sent.
    onAcquire = () => { pending = [queued({ requestId: "r-1", sessionId: "idc", rootSessionId: "ida", scope: null, expired: true })]; };
    await controller.confirmModal();
    await settle(); await settle();
    assert.equal(calls.acquire.length, 1);
    assert.equal(calls.submit.length, 0, "an approval the server no longer lists live is not completed");
    noCanary(store);
    // A silent renewal whose request is answered elsewhere during sign-in is not sent either.
    pending = [queued({ requestId: "r-2", sessionId: "idc", rootSessionId: "ida", kind: "renewal" })];
    onAcquire = () => { pending = []; };
    await controller.refreshIdentityTokenRequests();
    await settle(); await settle();
    assert.equal(calls.acquire.length, 2);
    assert.equal(calls.submit.length, 0, "a renewal the server no longer lists is not completed");
    // A scope that changed on the server is not the request the owner approved.
    pending = [queued({ requestId: "r-3", sessionId: "idc", rootSessionId: "ida" })];
    onAcquire = () => { pending = [queued({ requestId: "r-3", sessionId: "idc", rootSessionId: "ida", scope: "other/.default" })]; };
    store.dispatch({ type: "ui/modal", modal: null });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "r-3");
    await controller.confirmModal();
    await settle(); await settle();
    assert.equal(calls.submit.length, 0, "a request whose bound scope changed is not completed");
    // Retry: a blocked pop-up re-offers the request, but not once the server has expired it.
    pending = [queued({ requestId: "r-4", sessionId: "idc", rootSessionId: "ida" })];
    onAcquire = () => {
        pending = [queued({ requestId: "r-4", sessionId: "idc", rootSessionId: "ida", scope: null, expired: true })];
        throw Object.assign(new Error("blocked"), { errorCode: "popup_window_error" });
    };
    store.dispatch({ type: "ui/modal", modal: null });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "r-4");
    await controller.confirmModal();
    await settle(); await settle();
    assert.notEqual(modalOf(store)?.requestId, "r-4", "an expired request is not offered again after a failed pop-up");
    assert.deepEqual(store.getState().identityApprovals.queue.map((r) => r.requestId), []);
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.notEqual(modalOf(store)?.requestId, "r-4");
    assert.equal(calls.submit.length, 0);
    // A live, unchanged request still completes.
    pending = [queued({ requestId: "r-5", sessionId: "idc", rootSessionId: "ida" })];
    onAcquire = () => {};
    store.dispatch({ type: "ui/modal", modal: null });
    await controller.refreshIdentityTokenRequests();
    await settle();
    await controller.confirmModal();
    await settle(); await settle();
    assert.deepEqual(calls.submit.map((c) => c.requestId), ["r-5"]);
});

test("TP-38d a failed silent renewal or an automatic retry is offered again only after the server confirms it live", async () => {
    // A silent renewal fails and the server no longer lists the request: no prompt, nothing queued.
    let pending = [queued({ requestId: "s-1", sessionId: "idc", rootSessionId: "ida", kind: "renewal" })];
    let onAcquire = () => CANARY;
    let onSubmit = null;
    const { controller, store, calls } = makeController({
        pending: () => pending,
        acquire: async (opts) => onAcquire(opts),
        submit: () => (onSubmit ? onSubmit() : { ok: true }),
    });
    onAcquire = () => { pending = []; throw Object.assign(new Error("interaction_required"), { errorCode: "interaction_required" }); };
    await controller.refreshIdentityTokenRequests();
    await settle(); await settle();
    assert.equal(calls.acquire.length, 1);
    assert.notEqual(modalOf(store)?.action, "identityTokenApproval", "a failed renewal the server no longer lists is not shown");
    assert.deepEqual(store.getState().identityApprovals.queue, []);
    // The same failure for a request the server still lists live does prompt.
    pending = [queued({ requestId: "s-2", sessionId: "idc", rootSessionId: "ida", kind: "renewal" })];
    onAcquire = () => { throw Object.assign(new Error("interaction_required"), { errorCode: "interaction_required" }); };
    store.dispatch({ type: "ui/modal", modal: null });
    await controller.refreshIdentityTokenRequests();
    await settle(); await settle();
    assert.equal(modalOf(store)?.requestId, "s-2", "a failed renewal still listed live is offered");
    // The portal refuses the token and the request expires on the server: no second, forced sign-in starts.
    pending = [queued({ requestId: "s-3", sessionId: "idc", rootSessionId: "ida" })];
    onAcquire = () => CANARY;
    onSubmit = () => {
        pending = [queued({ requestId: "s-3", sessionId: "idc", rootSessionId: "ida", scope: null, expired: true })];
        throw Object.assign(new Error("scope"), { code: "IDENTITY_TOKEN_INVALID" });
    };
    store.dispatch({ type: "identityApprovals/queue", queue: [] });
    store.dispatch({ type: "ui/modal", modal: null });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(modalOf(store)?.requestId, "s-3");
    const before = calls.acquire.length;
    await controller.confirmModal();
    await settle(); await settle();
    assert.equal(calls.acquire.length, before + 1, "no forced sign-in for a request the server expired");
    // An id this tab knows has expired is never queued or shown, whichever path offers it.
    store.dispatch({ type: "ui/modal", modal: null });
    controller._markIdentityTokenExpired("s-4", NOW + 60_000);
    controller._enqueueIdentityTokenRequest(queued({ requestId: "s-4", sessionId: "idc", rootSessionId: "ida" }));
    controller._showNextIdentityTokenRequest();
    assert.deepEqual(store.getState().identityApprovals.queue.map((r) => r.requestId), []);
    assert.equal(modalOf(store), null);
    // A queued request marked expired later is dropped at display.
    store.dispatch({ type: "ui/modal", modal: { type: "confirm", action: "alert", alert: true, title: "x", message: "x", confirmLabel: "OK" } });
    controller._enqueueIdentityTokenRequest(queued({ requestId: "s-5", sessionId: "idc", rootSessionId: "ida" }));
    controller._markIdentityTokenExpired("s-5", NOW + 60_000);
    store.dispatch({ type: "ui/modal", modal: null });
    controller._showNextIdentityTokenRequest();
    assert.notEqual(modalOf(store)?.requestId, "s-5");
    assert.deepEqual(store.getState().identityApprovals.queue.map((r) => r.requestId), []);
    assert.equal(calls.submit.filter((c) => c.requestId !== "s-3").length, 0);
});

test("TP-38e a newer server list that omits a request wins over an older positive answer, and the first deadline still holds", async () => {
    // Each list read can be held back, so an older read can answer after a newer one.
    const reads = [];
    const { controller, store, calls } = makeController({ acquire: async () => CANARY });
    controller.transport.listIdentityTokenRequests = () => new Promise((resolve) => { calls.list += 1; reads.push(resolve); });
    const listing = (over = {}) => ({ requests: [queued({ requestId: "o-1", sessionId: "idc", rootSessionId: "ida", ...over })] });
    const answer = async (index, response) => { reads[index](response); await settle(); await settle(); };

    // The request is listed and shown; the owner allows it. The server confirms it before any sign-in starts, and
    // again before the token is sent.
    const first = controller.refreshIdentityTokenRequests();
    await answer(0, listing());
    await first;
    assert.equal(modalOf(store)?.requestId, "o-1");
    const allowed = controller.confirmModal();
    await settle(); await settle();
    assert.equal(calls.acquire.length, 0, "no sign-in before the server confirms the request");
    await answer(1, listing());
    assert.equal(calls.acquire.length, 1);
    assert.equal(reads.length, 3, "the token is held until the server confirms the request");
    // A newer read sees the request answered elsewhere (omitted) and is applied first.
    const newer = controller.refreshIdentityTokenRequests();
    await answer(3, { requests: [] });
    await newer;
    // The older read answers yes: it must not send the token, reopen the prompt or start another sign-in.
    await answer(2, listing());
    await allowed;
    await settle();
    assert.equal(calls.submit.length, 0, "an older positive answer does not send a token after a newer omission");
    assert.notEqual(modalOf(store)?.requestId, "o-1");
    assert.deepEqual(store.getState().identityApprovals.queue, []);
    // A late hint, or a stale read that still lists it, never offers it again.
    const late = controller.refreshIdentityTokenRequests();
    await answer(4, listing());
    await late;
    assert.notEqual(modalOf(store)?.requestId, "o-1");
    assert.equal(calls.acquire.length, 1);

    // A silent renewal: an older positive read after a newer omission sends nothing.
    const renew = controller.refreshIdentityTokenRequests();
    await answer(5, listing({ requestId: "o-2", kind: "renewal" }));
    await renew;
    assert.equal(calls.acquire.length, 1, "no silent sign-in before the server confirms the renewal");
    await answer(6, listing({ requestId: "o-2", kind: "renewal" }));
    assert.equal(calls.acquire.length, 2);
    assert.equal(reads.length, 8, "the renewal waits for the server to confirm it");
    const omit = controller.refreshIdentityTokenRequests();
    await answer(8, { requests: [] });
    await omit;
    await answer(7, listing({ requestId: "o-2", kind: "renewal" }));
    await settle();
    assert.equal(calls.submit.length, 0, "a renewal confirmed by an older read is not sent after a newer omission");

    // The first deadline holds even when the server lists a later one.
    store.dispatch({ type: "ui/modal", modal: null });
    const soon = Date.now() + 40;
    const third = controller.refreshIdentityTokenRequests();
    await answer(9, listing({ requestId: "o-3", expiresAt: soon, expiresAtUtc: new Date(soon).toISOString() }));
    await third;
    assert.equal(modalOf(store)?.requestId, "o-3");
    const allowThird = controller.confirmModal();
    await settle(); await settle();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const acquiredThird = calls.acquire.length;
    await answer(10, listing({ requestId: "o-3" }));
    await allowThird;
    assert.equal(calls.acquire.length, acquiredThird, "no sign-in after the deadline first shown, whatever a later read says");
    assert.equal(calls.submit.length, 0, "a token is not sent after the deadline first shown, whatever a later read says");

    // A newer confirmation wins over an older queue read: a request the older read lists and the newer
    // confirmation omits is never shown or renewed.
    store.dispatch({ type: "ui/modal", modal: null });
    const fourth = controller.refreshIdentityTokenRequests();
    await answer(11, listing({ requestId: "o-4" }));
    await fourth;
    assert.equal(modalOf(store)?.requestId, "o-4");
    const older = controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(reads.length, 13, "the older queue read is in flight");
    const allowFourth = controller.confirmModal();
    await settle(); await settle();
    assert.equal(reads.length, 14, "the confirmation read starts after the queue read");
    await answer(13, listing({ requestId: "o-4" }));
    await answer(14, listing({ requestId: "o-4" }));
    await allowFourth;
    assert.deepEqual(calls.submit.map((c) => c.requestId), ["o-4"]);
    const acquiredBefore = calls.acquire.length;
    await answer(12, { requests: [queued({ requestId: "o-y", sessionId: "idc", rootSessionId: "ida" }),
        queued({ requestId: "o-z", sessionId: "idc", rootSessionId: "ida", kind: "renewal" })] });
    // The dropped read is read again; the newest list no longer has them.
    if (reads.length > 15) await answer(15, { requests: [] });
    await older;
    await settle();
    assert.notEqual(modalOf(store)?.requestId, "o-y", "an older read never shows a request a newer confirmation omitted");
    assert.deepEqual(store.getState().identityApprovals.queue.map((r) => r.requestId), []);
    assert.equal(calls.acquire.length, acquiredBefore, "nor renews one");

    // A shorter deadline the server lists while confirming is kept when the request is offered again.
    store.dispatch({ type: "ui/modal", modal: null });
    const base = reads.length;
    const fifth = controller.refreshIdentityTokenRequests();
    await settle();
    await answer(base, listing({ requestId: "o-5" }));
    await fifth;
    assert.equal(modalOf(store)?.requestId, "o-5");
    controller.transport.acquireIdentityToken = async (opts) => {
        calls.acquire.push(opts);
        throw Object.assign(new Error("blocked"), { errorCode: "popup_window_error" });
    };
    const allowFifth = controller.confirmModal();
    await settle(); await settle();
    await answer(base + 1, listing({ requestId: "o-5" }));
    const shorter = Date.now() + 40;
    await answer(base + 2, listing({ requestId: "o-5", expiresAt: shorter, expiresAtUtc: new Date(shorter).toISOString() }));
    await allowFifth;
    assert.equal(modalOf(store)?.requestId, "o-5", "offered again after the blocked pop-up");
    assert.equal(modalOf(store).identityTokenRequest.expiresAt, shorter, "with the shorter listed deadline");
    const acquiredFifth = calls.acquire.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    await controller.confirmModal();
    await settle(); await settle();
    assert.equal(calls.acquire.length, acquiredFifth, "no sign-in after the shorter deadline");
    assert.equal(calls.submit.filter((c) => c.requestId === "o-5").length, 0);
    noCanary(store);
});

test("TP-38f the earliest deadline seen for a request holds while its sign-in is in flight, whatever a later read lists", async () => {
    const reads = [];
    let finishSignIn;
    const { controller, store, calls } = makeController({ acquire: () => new Promise((resolve) => { finishSignIn = resolve; }) });
    controller.transport.listIdentityTokenRequests = () => new Promise((resolve) => { calls.list += 1; reads.push(resolve); });
    const listing = (over = {}) => ({ requests: [queued({ requestId: "d-1", sessionId: "idc", rootSessionId: "ida", ...over })] });
    const answer = async (index, response) => { reads[index](response); await settle(); await settle(); };

    const shown = controller.refreshIdentityTokenRequests();
    await answer(0, listing());
    await shown;
    assert.equal(modalOf(store)?.requestId, "d-1");
    const allowed = controller.confirmModal();
    await settle(); await settle();
    await answer(1, listing());
    assert.equal(calls.acquire.length, 1, "sign-in in flight; the request has left the queue");
    // During sign-in a queue read lists a shorter deadline.
    const shorter = Date.now() + 40;
    const refresh = controller.refreshIdentityTokenRequests();
    await answer(2, listing({ expiresAt: shorter, expiresAtUtc: new Date(shorter).toISOString() }));
    await refresh;
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Sign-in completes after the shorter deadline; the confirmation lists the original, longer one.
    finishSignIn(CANARY);
    await settle(); await settle();
    if (reads.length > 3) await answer(3, listing());
    await allowed;
    await settle();
    assert.equal(calls.submit.length, 0, "no token is sent after the earliest deadline seen for the request");
    assert.notEqual(modalOf(store)?.requestId, "d-1", "nor is it offered again");
    noCanary(store);
});

// The card shows the request's base URL (scheme, host and path). Never a query string or body.
const QUERY_BASE = "https://api.example.test/acct/Project%20Space/items/query";

test("TP-39 PRV-04 a target that changes after a request is shown starts no sign-in: the server confirms the target before acquisition", async () => {
    const A = "A".repeat(43), B = "B".repeat(43);
    for (const kind of ["approval", "renewal"]) {
        let reads = 0;
        const { controller, store, calls } = makeController({
            pending: () => {
                reads += 1;
                return [queued({ requestId: "r-t", sessionId: "idc", rootSessionId: "ida", kind, targetBinding: reads === 1 ? A : B })];
            },
        });
        await controller.refreshIdentityTokenRequests();
        await settle(); await settle();
        if (kind === "approval") {
            assert.equal(modalOf(store)?.requestId, "r-t", "the prompt shows the request as first listed");
            await controller.confirmModal();
            await settle(); await settle();
        }
        assert.equal(calls.acquire.length, 0, `${kind}: no acquisition for a target the server no longer lists`);
        assert.equal(calls.submit.length, 0, `${kind}: nothing submitted`);
    }
    // Control: an unchanged target is acquired and submitted.
    const { controller, calls } = makeController({ pending: () => [queued({ requestId: "r-t", sessionId: "idc", rootSessionId: "ida", targetBinding: A })] });
    await controller.refreshIdentityTokenRequests();
    await settle();
    await controller.confirmModal();
    await settle(); await settle();
    assert.equal(calls.acquire.length, 1);
    assert.equal(calls.submit.length, 1);
});

test("TP-URL-1 the card shows the base URL of a query POST as its own row; no query string or body reaches UI state", async () => {
    const { controller, store } = makeController();
    controller.mergeSessionEvent("ida", approvalEvent({
        requestId: "r-url", askingSessionId: "ida", toolName: "example_rest", provider: "Example API", target: "acct",
        maskedCall: "POST /{account}/{project}/items/query", baseUrl: QUERY_BASE, body: `{"query":"${CANARY}"}`,
    }));
    await settle();
    const details = detailsOf(store);
    assert.deepEqual(Object.keys(details), ["Session ID", "Session title", "Tool call", "Request URL"]);
    assert.equal(details["Request URL"].text, QUERY_BASE);
    assert.equal(details["Tool call"].text, "example_rest · Example API · acct · POST /{account}/{project}/items/query", "the route template is unchanged");
    noCanary(store);
});

test("TP-URL-2 a request URL that carries a query, fragment or userinfo is not shown; the queue keeps a capped URL whole", async () => {
    for (const bad of [`${QUERY_BASE}?api-version=7.1&sig=x`, `${QUERY_BASE}#f`, "https://u:p@api.example.test/x", "javascript:alert(1)"]) {
        const { controller, store } = makeController();
        controller.mergeSessionEvent("ida", approvalEvent({ requestId: "r-bad", askingSessionId: "ida", toolName: "example_rest", baseUrl: bad }));
        await settle();
        assert.deepEqual(Object.keys(detailsOf(store)), ["Session ID", "Session title", "Tool call"], bad);
        const dump = JSON.stringify(detailsOf(store));
        assert.ok(!dump.includes("sig") && !dump.includes("?"), bad);
    }
    const long = `https://api.example.test/${"a".repeat(600)}`.slice(0, 511) + "…";
    const { controller, store } = makeController({ pending: [queued({ baseUrl: long })], remote: REMOTE });
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(detailsOf(store)["Request URL"].text, long);
});

test("TP-03c a parked request the server no longer lists (answered elsewhere, revoked or expired) leaves the Review bar", async () => {
    let pending = [queued({ requestId: "q-p" })];
    const { controller, store, calls } = makeController({ pending: () => pending });
    await controller.refreshIdentityTokenRequests();
    await settle();
    controller.closeModal();
    await settle();
    assert.equal(selectIdentityParkedBar(store.getState())?.requestId, "q-p");
    pending = [];
    await controller.refreshIdentityTokenRequests();
    await settle();
    assert.equal(selectIdentityParkedBar(store.getState()), null);
    assert.deepEqual(await controller.reviewIdentityTokenRequest("q-p"), { ok: false }, "nothing to review");
    assert.equal(modalOf(store), null);
    assert.deepEqual(calls.deny, []);
});
