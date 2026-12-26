// Server-render checks for the Run as me picker footer and the
// sharing controls of an identity session.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStore } from "../src/store.js";
import { appReducer } from "../src/reducer.js";
import { createInitialState } from "../src/state.js";
import { PilotSwarmUiController } from "../src/controller.js";
import { INSPECTOR_TABS } from "../src/commands.js";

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

const { PilotSwarmWebApp } = await import("../../react/src/web-app.js");

function makeController(overrides = {}, transportOverrides = {}) {
    const store = createStore(appReducer, { ...createInitialState({ mode: "remote" }), ...overrides });
    // A transport stub: every method resolves empty. Render must not depend on
    // any of them, but the controller reads capability probes during render.
    const transport = new Proxy(transportOverrides, {
        get: (target, key) => (key in target ? target[key] : async () => ({})),
        has: () => true,
    });
    return new PilotSwarmUiController({ store, transport });
}

const render = (controller) => renderToStaticMarkup(
    React.createElement(PilotSwarmWebApp, { controller }),
);

const ALICE = { provider: "dev", subject: "alice", displayName: "Alice" };

const IDS = [
    { id: "id-personal", label: "Personal sign-in", default: false, description: "Tools use your own sign-in." },
    { id: "id-base", label: "Base identity", default: true },
    { id: "id-team", label: "Team robot", default: false, available: false, unavailableReason: "BIND_SETUP_REQUIRED", fix: "Contact your administrator, then refresh." },
];
const pickerTransport = (listBindableIdentities) => ({
    listBindableIdentities,
    listCreatableAgents: async () => [{ name: "alpha", title: "Alpha" }],
    getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
});
const openPicker = async (listBindableIdentities) => {
    const controller = makeController({}, pickerTransport(listBindableIdentities));
    // An ordinary signed-in user, not an admin.
    controller.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    await controller.openSessionAgentPicker({});
    return controller;
};
const section = (html) => html.match(/<section[^>]*ps-identity-section[\s\S]*?<\/section>/)?.[0] ?? "";
const createButton = (html) => html.match(/<button[^>]*>Create Session<\/button>/)?.[0] ?? "";
const radios = (html) => [...html.matchAll(/<input([^>]*type="radio"[^>]*)>/g)].map((m) => m[1]);

test("RR01 the picker has an Identity section of radio rows, one per API identity, the default checked, above Create", async () => {
    const controller = await openPicker(async () => ({ identities: IDS }));
    assert.equal(controller.getState().ui.modal?.type, "sessionAgentPicker");
    const html = render(controller);
    assert.ok(!html.includes("Run as me (beta)"), "the checkbox is gone");
    assert.doesNotMatch(html, /ps-modal-footer[^"]*"[^>]*>[\s\S]*?ps-identity-section/, "not in the footer");
    const body = section(html);
    assert.ok(body, "an Identity section");
    assert.ok(html.indexOf("ps-modal-details") < html.indexOf("ps-identity-section"), "below the agent details");
    assert.ok(html.indexOf("ps-identity-section") < html.indexOf(">Create Session<"), "above Create");
    assert.match(body, /Identity/);
    const rows = radios(body);
    assert.equal(rows.length, 3, "one native radio per identity");
    assert.ok(rows.every((attrs) => /name="ps-new-session-identity"/.test(attrs)), "one group name");
    assert.deepEqual(rows.map((attrs) => attrs.match(/value="([^"]*)"/)[1]), ["id-base", "id-personal", "id-team"]);
    assert.match(rows[0], /checked/, "the default is checked");
    assert.doesNotMatch(rows[1], /disabled/, "a non-default identity is offered to a non-admin");
    assert.match(rows[2], /disabled/, "an unavailable identity is disabled");
    for (const label of ["Base identity", "Personal sign-in", "Team robot"]) assert.ok(body.includes(label), label);
    assert.ok(body.includes("BIND_SETUP_REQUIRED") && body.includes("Contact your administrator, then refresh."), "the API's reason and fix");
    assert.doesNotMatch(createButton(html), /disabled/, "Create is on");
});

test("RR02 a failed list shows 'Could not load identities.' with Retry, and Create is off", async () => {
    const controller = await openPicker(async () => { throw new Error("identities offline"); });
    const html = render(controller);
    const body = section(html);
    assert.ok(body.includes("Could not load identities."));
    assert.match(body, /<button[^>]*>Retry<\/button>/);
    assert.equal(radios(body).length, 0);
    assert.match(createButton(html), /disabled/);
});

test("RR04 while the list loads: 'Loading identities…' in place of the radios, Create off", async () => {
    const controller = makeController({}, pickerTransport(() => new Promise(() => {})));
    controller.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    void controller.openSessionAgentPicker({});
    for (let i = 0; i < 100 && controller.getState().ui.modal?.type !== "sessionAgentPicker"; i += 1) await new Promise((r) => setImmediate(r));
    const html = render(controller);
    const body = section(html);
    assert.ok(body.includes("Loading identities…"));
    assert.equal(radios(body).length, 0);
    assert.match(createButton(html), /disabled/);
});

test("RR05 an empty list: 'No identities are available.', Create off", async () => {
    const controller = await openPicker(async () => ({ identities: [] }));
    const html = render(controller);
    assert.ok(section(html).includes("No identities are available."));
    assert.equal(radios(section(html)).length, 0);
    assert.match(createButton(html), /disabled/);
});

test("RR06 a single identity renders as a read-only row, preselected, Create on", async () => {
    const controller = await openPicker(async () => ({ identities: [{ id: "id-only", label: "Only identity", default: true }] }));
    const html = render(controller);
    const body = section(html);
    assert.ok(body.includes("Only identity"));
    assert.equal(radios(body).length, 0, "no choice to make");
    assert.match(body, /ps-identity-readonly/);
    assert.doesNotMatch(createButton(html), /disabled/);
});

test("RR07 the description is the row's helper line when the API gives one, and absent otherwise", async () => {
    const controller = await openPicker(async () => ({ identities: IDS }));
    const body = section(render(controller));
    const helpers = [...body.matchAll(/class="ps-identity-helper"[^>]*>([^<]*)</g)].map((m) => m[1]);
    assert.deepEqual(helpers, ["Tools use your own sign-in."], "only the row with a description has a helper line");
});

test("RR03 the session list renders the identity badge only for identity sessions; sharing follows the server decision, not the mode", async () => {
    const { sessionAllowsSharing } = await import("../src/index.js");
    const disabled = { allowed: false, reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason: "Sharing is off for chats that run as you." };
    for (const [identityMode, sharing] of [["user", disabled], ["default", { allowed: true }]]) {
        const controller = makeController();
        controller.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "id-1", title: "Mine", status: "idle", createdAt: 1, updatedAt: 1, identityMode, owner: ALICE, sharing }] });
        controller.dispatch({ type: "sessions/selected", sessionId: "id-1" });
        const html = render(controller);
        assert.equal(html.includes("Not default"), identityMode === "user", `badge for ${identityMode}`);
        assert.equal(sessionAllowsSharing({ identityMode, sharing }), sharing.allowed, `sharing for ${identityMode}`);
    }
    // Row 9b: no decision is no permission, whatever the mode (row 9b P10 covers the rest).
    assert.equal(sessionAllowsSharing({ identityMode: "default" }), false);
    assert.equal(sessionAllowsSharing({ identityMode: "user", sharing: { allowed: true } }), true);
    assert.equal(sessionAllowsSharing(null), false);
});
