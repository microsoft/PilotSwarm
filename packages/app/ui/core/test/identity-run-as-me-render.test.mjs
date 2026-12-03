// WO-DEV-19 — server-render checks for the Run as me picker footer and the
// sharing controls of an identity session (identity-portal-ux.md).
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

test("RR01 the agent picker footer renders the Run as me (beta) toggle with its tooltip", async () => {
    const controller = makeController({}, {
        getIdentitySessionsCapability: () => "available",
        listCreatableAgents: async () => [{ name: "alpha", title: "Alpha" }],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
    });
    controller.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    await controller.openSessionAgentPicker({});
    assert.equal(controller.getState().ui.modal?.type, "sessionAgentPicker");
    const html = render(controller);
    assert.ok(html.includes("Run as me (beta)"), "the footer shows the toggle label");
    assert.ok(html.includes("You cannot change this later."), "the toggle carries its tooltip");
    assert.ok(html.includes("ps-modal-toggle"), "it uses the shared modal toggle style");
});

test("RR02 a disabled Run as me toggle renders its short reason", async () => {
    const controller = makeController({}, {
        getIdentitySessionsCapability: () => "unavailable",
        listCreatableAgents: async () => [{ name: "alpha", title: "Alpha" }],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
    });
    controller.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    await controller.openSessionAgentPicker({});
    const html = render(controller);
    assert.ok(html.includes("Unavailable on this deployment"), "the reason is shown next to the disabled toggle");
});

test("RR03 the session list renders the Run as me badge only for identity sessions; sharing is hidden for them", async () => {
    const { sessionAllowsSharing } = await import("../src/index.js");
    assert.equal(typeof sessionAllowsSharing, "function", "sessionAllowsSharing is exported");
    for (const identityMode of ["user", "managed"]) {
        const controller = makeController();
        controller.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "id-1", title: "Mine", status: "idle", createdAt: 1, updatedAt: 1, identityMode, owner: ALICE }] });
        controller.dispatch({ type: "sessions/selected", sessionId: "id-1" });
        const html = render(controller);
        assert.equal(html.includes("Run as me"), identityMode === "user", `badge for ${identityMode}`);
        assert.equal(sessionAllowsSharing({ identityMode }), identityMode !== "user", `sharing for ${identityMode}`);
    }
    assert.equal(sessionAllowsSharing(null), true);
});
