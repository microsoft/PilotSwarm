// Row 9b in the portal UI: why a session cannot be shared. The decision is the server's `sharing` on the session view;
// the UI never infers it from an identity's id, label or mode. Real controller, reducer, selectors and React components;
// the transport is a spy (the external edge).
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStore } from "../src/store.js";
import { appReducer } from "../src/reducer.js";
import { createInitialState } from "../src/state.js";
import { PilotSwarmUiController } from "../src/controller.js";
import { UI_COMMANDS } from "../src/commands.js";
import { sessionSharingState, SHARING_UNKNOWN_TEXT } from "../src/index.js";

// The component module reads window at module and render time. Stub the few
// APIs it touches BEFORE importing it — deliberately minimal, so the test keeps
// exercising real component code rather than a simulated browser.
globalThis.window = globalThis.window || {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    matchMedia: (query) => ({
        matches: /max-width:\s*920px/.test(String(query)) ? false : false,
        media: String(query),
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => { fn(); return 0; },
    cancelAnimationFrame() {},
    getComputedStyle: () => ({ font: "13px monospace", getPropertyValue: () => "" }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
};
globalThis.document = globalThis.document || {
    documentElement: { style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} } },
    body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, removeChild() {} },
    createElement: () => ({ style: {}, classList: { add() {} }, appendChild() {}, remove() {}, getBoundingClientRect: () => ({ width: 0, height: 0 }) }),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
};
if (!globalThis.navigator?.clipboard) {
    // navigator is a read-only getter in Node; define over it instead.
    Object.defineProperty(globalThis, "navigator", {
        value: { userAgent: "node", clipboard: { writeText: async () => {} } },
        configurable: true,
    });
}

globalThis.window.location = globalThis.window.location || { origin: "https://portal.example" };
const { SessionModifyModal, CanvasShareDialog, SessionDetailBox } = await import("../../react/src/web-app.js");

/** Server-render a dialog: without a document body the dialogs render in place instead of through a portal. */
function renderInPlace(element) {
    const body = globalThis.document.body;
    globalThis.document.body = null;
    try { return renderToStaticMarkup(element); } finally { globalThis.document.body = body; }
}

const ALICE = { provider: "dev", subject: "alice", displayName: "Alice" };
const CODE = "SHARING_DISABLED_BY_IDENTITY_POLICY";
const REASON = "Sharing is off for chats that run as you.";
const DISABLED = Object.freeze({ allowed: false, reasonCode: CODE, reason: REASON });
const MUTATIONS = ["setSessionVisibility", "grantSessionShare", "revokeSessionShare", "resetCanvasShareLink", "removeCanvasShareLink"];

function harness(sessions, overrides = {}) {
    const calls = [];
    const spy = (name, impl = async () => ({})) => async (...args) => { calls.push([name, ...args]); return impl(...args); };
    const byId = new Map(sessions.map((s) => [s.sessionId, { ...s }]));
    const transport = {
        listSessions: async () => [...byId.values()],
        getSession: spy("getSession", async (id) => byId.get(id) || null),
        subscribeSession: () => () => {},
        getSessionEvents: async () => [],
        getSessionAccess: spy("getSessionAccess", async () => ({ isSystem: false, visibility: "private", canManage: true })),
        listSessionShares: spy("listSessionShares", async () => []),
        setSessionVisibility: spy("setSessionVisibility"),
        grantSessionShare: spy("grantSessionShare"),
        revokeSessionShare: spy("revokeSessionShare"),
        resetCanvasShareLink: spy("resetCanvasShareLink", async () => ({ token: "t" })),
        removeCanvasShareLink: spy("removeCanvasShareLink"),
        ...overrides,
    };
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    const controller = new PilotSwarmUiController({ store, transport });
    return { controller, store, calls, byId, mutations: () => calls.filter(([name]) => MUTATIONS.includes(name)) };
}

const session = (sharing, extra = {}) => ({ sessionId: "s1", title: "Mine", status: "idle", owner: ALICE, visibility: "private", ...(sharing === undefined ? {} : { sharing }), ...extra });

test("row 9b: the state comes from the server decision only; missing or malformed is unknown (generic text, disabled)", () => {
    assert.deepEqual(sessionSharingState(session({ allowed: true })), { state: "allowed", reason: null });
    assert.deepEqual(sessionSharingState(session(DISABLED)), { state: "disabled", reason: REASON });
    // A Run as me mode or label with an allowed decision is allowed: no label or mode heuristic.
    assert.equal(sessionSharingState(session({ allowed: true }, { identityMode: "user", identityLabel: "As Me", identityId: "as-me" })).state, "allowed");
    for (const bad of [undefined, null, {}, { allowed: "yes" }, { allowed: false }, { ...DISABLED, reasonCode: "OTHER" }, { ...DISABLED, reason: "" },
        { ...DISABLED, reason: 7 }, { ...DISABLED, reason: "x".repeat(241) }, "allowed"]) {
        assert.deepEqual(sessionSharingState(session(bad)), { state: "unknown", reason: SHARING_UNKNOWN_TEXT }, JSON.stringify(bad));
    }
    // An old Run as me row without a decision is not inferred allowed or disabled from its mode.
    assert.equal(sessionSharingState(session(undefined, { identityMode: "user" })).state, "unknown");
});

test("row 9b: disabled or unknown sharing sends no request: the status shows the server reason or the generic text", async () => {
    for (const [sharing, text] of [[DISABLED, REASON], [undefined, SHARING_UNKNOWN_TEXT], [{ allowed: false }, SHARING_UNKNOWN_TEXT]]) {
        const { controller, store, calls } = harness([session(sharing)]);
        await controller.refreshSessions();
        store.dispatch({ type: "sessions/selected", sessionId: "s1" });
        const before = calls.length;
        for (const command of [UI_COMMANDS.CYCLE_SESSION_VISIBILITY, UI_COMMANDS.OPEN_SHARE_SESSION]) {
            store.dispatch({ type: "ui/status", text: "" });
            await controller.handleCommand(command);
            assert.equal(store.getState().ui.statusText, text, `${command} ${JSON.stringify(sharing)}`);
        }
        assert.deepEqual(calls.slice(before), [], "no transport call at all");
        assert.notEqual(store.getState().ui.modal?.type, "shareSession");
    }
});

test("row 9b: a stale allowed read refused by the server: the cached decision is replaced, read again once, never retried", async () => {
    const refusal = () => Object.assign(new Error(REASON), { code: CODE, status: 403, sharing: { ...DISABLED }, identityId: "as-me", identityLabel: "As Me" });
    const { controller, store, calls, byId } = harness([session({ allowed: true }, { visibility: "private" })], {
        setSessionVisibility: async (...args) => { calls.push(["setSessionVisibility", ...args]); byId.set("s1", session(DISABLED)); throw refusal(); },
    });
    await controller.refreshSessions();
    store.dispatch({ type: "sessions/selected", sessionId: "s1" });
    calls.length = 0;
    await controller.handleCommand(UI_COMMANDS.CYCLE_SESSION_VISIBILITY);
    assert.equal(calls.filter(([n]) => n === "setSessionVisibility").length, 1, "the mutation ran exactly once");
    assert.equal(calls.filter(([n]) => n === "getSession").length, 1, "one refresh of the session");
    assert.deepEqual(store.getState().sessions.byId.s1.sharing, DISABLED);
    assert.equal(store.getState().ui.statusText, REASON);
    // The next click is refused locally: still exactly one mutation.
    await controller.handleCommand(UI_COMMANDS.CYCLE_SESSION_VISIBILITY);
    assert.equal(calls.filter(([n]) => n === "setSessionVisibility").length, 1);

    // A refusal carrying a malformed decision: unknown (generic text), still one call, still one refresh. The refreshed
    // view (an older server here) carries no decision either, so the session stays unknown, never allowed.
    const second = harness([session({ allowed: true })], {
        setSessionVisibility: async (...args) => {
            second.calls.push(["setSessionVisibility", ...args]);
            second.byId.set("s1", session(undefined));
            throw Object.assign(new Error("refused"), { code: CODE, status: 403, sharing: { allowed: true } });
        },
    });
    await second.controller.refreshSessions();
    second.store.dispatch({ type: "sessions/selected", sessionId: "s1" });
    second.calls.length = 0;
    await second.controller.handleCommand(UI_COMMANDS.CYCLE_SESSION_VISIBILITY);
    assert.equal(second.calls.filter(([n]) => n === "setSessionVisibility").length, 1);
    assert.equal(second.calls.filter(([n]) => n === "getSession").length, 1);
    assert.equal(second.store.getState().sessions.byId.s1.sharing, null);
    assert.equal(second.store.getState().ui.statusText, SHARING_UNKNOWN_TEXT);
});

test("row 9b: any other error is not a sharing refusal: no decision change, no refresh", async () => {
    const { controller, store, calls } = harness([session({ allowed: true })], {
        setSessionVisibility: async () => { throw Object.assign(new Error("Only the session owner can do this."), { code: "FORBIDDEN", status: 403 }); },
    });
    await controller.refreshSessions();
    store.dispatch({ type: "sessions/selected", sessionId: "s1" });
    calls.length = 0;
    await controller.handleCommand(UI_COMMANDS.CYCLE_SESSION_VISIBILITY);
    assert.deepEqual(store.getState().sessions.byId.s1.sharing, { allowed: true });
    assert.equal(store.getState().ui.statusText, "Only the session owner can do this.");
    assert.equal(calls.filter(([n]) => n === "getSession").length, 0);
});

// ── Rendering ────────────────────────────────────────────────────────

const GRANT = { provider: "dev", subject: "bob", displayName: "Bob", access: "read" };
const modal = (sharingState, controller) => renderInPlace(React.createElement(SessionModifyModal, {
    controller, sessionId: "s1", initialTitle: "Mine", currentModel: "m", principal: ALICE, onClose() {}, sharingState,
    initialTab: "access", initialAccess: { canManage: true, visibility: "shared_read", isSystem: false }, initialShares: [GRANT],
}));
const tagsOf = (html, re) => [...html.matchAll(re)].map((m) => m[0]);
const VIS_LABEL = { private: "only you and admins", shared_read: "everyone here can view", shared_write: "everyone here can view and send" };
const radioOf = (html, value) => tagsOf(html, /<label[^>]*ps-share-radio[^>]*>[\s\S]*?<\/label>/g).find((t) => t.includes(VIS_LABEL[value])).match(/<input[^>]*>/)[0];

test("row 9b: Manage dialog: Access stays; widening controls disabled and described by the inline server reason; cleanup stays open", () => {
    const { controller } = harness([session(DISABLED)]);
    const html = modal(sessionSharingState(session(DISABLED)), controller);
    assert.match(html, />Access</, "the Access tab is present");
    const note = html.match(/<p id="ps-share-policy-s1" role="note"[^>]*>([^<]*)<\/p>/);
    assert.ok(note, "an inline note with an id");
    assert.equal(note[1], REASON);
    for (const value of ["shared_read", "shared_write"]) {
        const input = radioOf(html, value);
        assert.match(input, /disabled=""/, value);
        assert.match(input, /aria-describedby="ps-share-policy-s1"/, value);
    }
    assert.doesNotMatch(radioOf(html, "private"), /disabled/, "narrowing to private stays open");
    for (const re of [/<input[^>]*ps-share-add-input[^>]*>/, /<select[^>]*ps-share-add-select[^>]*>/, /<button[^>]*>Add<\/button>/]) {
        const tag = html.match(re)?.[0] ?? "";
        assert.match(tag, /disabled=""/, String(re));
        assert.match(tag, /aria-describedby="ps-share-policy-s1"/, String(re));
    }
    // Removing a retained grant stays open.
    const remove = html.match(/<button[^>]*>Remove<\/button>/)?.[0] ?? "";
    assert.ok(remove, "the retained grant can be removed");
    assert.doesNotMatch(remove, /disabled/);
    assert.doesNotMatch(html, /title="[^"]*Sharing is off/, "the reason is never only a tooltip");
});

test("row 9b: Manage dialog: unknown shows the generic text and keeps widening disabled; allowed shows no note", () => {
    const { controller } = harness([session(undefined)]);
    const unknown = modal(sessionSharingState(session(undefined)), controller);
    assert.equal(unknown.match(/<p id="ps-share-policy-s1" role="note"[^>]*>([^<]*)<\/p>/)?.[1], SHARING_UNKNOWN_TEXT);
    assert.match(radioOf(unknown, "shared_read"), /disabled=""/);
    const allowed = modal(sessionSharingState(session({ allowed: true })), controller);
    assert.doesNotMatch(allowed, /ps-share-policy-s1/);
    assert.doesNotMatch(radioOf(allowed, "shared_read"), /disabled/);
    assert.doesNotMatch(allowed.match(/<input[^>]*ps-share-add-input[^>]*>/)[0], /disabled/);
});

test("row 9b: canvas share dialog: a new or renewed public link is disabled with the inline reason; allowed is unchanged", () => {
    const { controller } = harness([session(DISABLED)]);
    const render = (sharingState) => renderInPlace(React.createElement(CanvasShareDialog, { controller, sessionId: "s1", slot: 1, onClose() {}, sharingState }));
    const blocked = render(sessionSharingState(session(DISABLED)));
    assert.equal(blocked.match(/<p id="ps-canvas-share-policy-s1" role="note"[^>]*>([^<]*)<\/p>/)?.[1], REASON);
    const create = blocked.match(/<button[^>]*>(?:Create|Reset) link<\/button>/)?.[0] ?? "";
    assert.match(create, /disabled=""/);
    assert.match(create, /aria-describedby="ps-canvas-share-policy-s1"/);
    const unknown = render(sessionSharingState(session(undefined)));
    assert.equal(unknown.match(/<p id="ps-canvas-share-policy-s1" role="note"[^>]*>([^<]*)<\/p>/)?.[1], SHARING_UNKNOWN_TEXT);
    const open = render(sessionSharingState(session({ allowed: true })));
    assert.doesNotMatch(open, /ps-canvas-share-policy/);
    assert.doesNotMatch(open.match(/<button[^>]*>(?:Create|Reset) link<\/button>/)[0], /disabled/);
});

test("row 9b: the session details show the reason beside its access in visible text; a shareable session shows none", () => {
    const render = (s) => renderToStaticMarkup(React.createElement(SessionDetailBox, { session: s }));
    const off = render(session(DISABLED, { visibility: "private" }));
    assert.match(off, /ps-session-detail-field is-sharing-off/);
    assert.equal(off.match(/<span class="ps-sharing-off-mark" role="note">([^<]*)<\/span>/)?.[1], REASON);
    const on = render(session({ allowed: true }));
    assert.doesNotMatch(on, /ps-sharing-off-mark/);
});
