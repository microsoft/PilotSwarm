// Session HTML renders in the scripted sandbox for any known identity mode (managed or Run as me); a session that is not
// loaded or has an unknown identity mode fails closed to the page source as text.
import test from "node:test";
import assert from "node:assert/strict";
import * as identityCanvas from "../src/identity-canvas.js";

const { canvasFramePolicy, IDENTITY_HTML_SOURCE_NOTICE } = identityCanvas;

test("a Run as me session's HTML renders the same way a managed session's does when canvas scripts are on", () => {
    const policy = canvasFramePolicy({ sessionId: "s1", identityMode: "user" }, { userSessionCanvasScripts: true });
    assert.equal(policy, canvasFramePolicy({ sessionId: "s2", identityMode: "managed" }));
    assert.equal(policy.restricted, false);
    assert.equal(policy.rendered, true);
    assert.match(policy.sandbox, /allow-scripts/);
    assert.doesNotMatch(policy.sandbox, /allow-same-origin/);
    assert.equal(policy.bridges, true);
    assert.equal(policy.liveData, true);
});

test("a Run as me session's HTML renders static when canvas scripts are off or not yet known", () => {
    for (const ui of [{ userSessionCanvasScripts: false }, {}, undefined]) {
        const policy = canvasFramePolicy({ sessionId: "s1", identityMode: "user" }, ui);
        assert.equal(policy.rendered, true);
        assert.equal(policy.sandbox, "");
        assert.equal(policy.bridges, false);
        assert.equal(policy.liveData, false);
    }
});

test("the restricted policy has no frame, no sandbox and no bridges", () => {
    const policy = canvasFramePolicy(null);
    assert.equal(policy.sandbox, undefined);
    assert.equal(policy.allow, undefined);
    assert.equal(policy.bridges, false);
    assert.equal(policy.liveData, false);
});

test("an unknown session fails closed to the restricted policy", () => {
    for (const session of [null, undefined]) {
        assert.equal(canvasFramePolicy(session).restricted, true);
        assert.equal(canvasFramePolicy(session).rendered, false);
    }
});

test("an ordinary (managed) session keeps the scripted canvas", () => {
    const policy = canvasFramePolicy({ sessionId: "s2", identityMode: "managed" });
    assert.equal(policy.restricted, false);
    assert.equal(policy.rendered, true);
    assert.match(policy.sandbox, /allow-scripts/);
    assert.equal(policy.bridges, true);
    assert.equal(policy.liveData, true);
});

test("a loaded session with a missing or unknown identity mode is restricted, not scripted (F1)", () => {
    for (const session of [{ sessionId: "s3" }, { sessionId: "s4", identityMode: null }, { sessionId: "s5", identityMode: "" },
        { sessionId: "s6", identityMode: "service" }, { sessionId: "s7", identityMode: "USER" }, { sessionId: "s8", identityMode: ["managed"] }]) {
        const policy = canvasFramePolicy(session);
        assert.equal(policy.restricted, true, JSON.stringify(session));
        assert.equal(policy.rendered, false, JSON.stringify(session));
        assert.equal(policy.bridges, false, JSON.stringify(session));
    }
});

test("the policy objects are frozen and the source notice does not blame Run as me", () => {
    assert.equal(Object.isFrozen(canvasFramePolicy(null)), true);
    assert.equal(Object.isFrozen(canvasFramePolicy({ identityMode: "managed" })), true);
    assert.equal(Object.isFrozen(canvasFramePolicy({ identityMode: "user" })), true);
    assert.match(IDENTITY_HTML_SOURCE_NOTICE, /page source/);
    assert.doesNotMatch(IDENTITY_HTML_SOURCE_NOTICE, /Run as me/);
});

test("there is no still-render path: no sanitizer and no CSP document builder are exported (F1)", () => {
    assert.equal(identityCanvas.sanitizeIdentityCanvasHtml, undefined);
    assert.equal(identityCanvas.IDENTITY_CANVAS_CSP, undefined);
});
