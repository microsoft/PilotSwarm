// Session HTML renders in the scripted sandbox for any known identity mode (managed or Run as me); a session that is not
// loaded or has an unknown identity mode fails closed to the page source as text.
import test from "node:test";
import assert from "node:assert/strict";
import * as identityCanvas from "../src/identity-canvas.js";

const { canvasFramePolicy, IDENTITY_HTML_SOURCE_NOTICE } = identityCanvas;

test("managed sessions, and Run as me sessions with canvas scripts on, get the same scripted policy", () => {
    const managed = canvasFramePolicy({ sessionId: "s2", identityMode: "managed" });
    const user = canvasFramePolicy({ sessionId: "s1", identityMode: "user" }, { userSessionCanvasScripts: true });
    assert.equal(user, managed);
    assert.equal(managed.restricted, false);
    assert.equal(managed.rendered, true);
    assert.match(managed.sandbox, /allow-scripts/);
    assert.doesNotMatch(managed.sandbox, /allow-same-origin/);
    assert.equal(managed.allow, "autoplay *");
    assert.equal(managed.bridges, true);
    assert.equal(managed.liveData, true);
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

const RESTRICTED_SESSIONS = [
    ["no session", null],
    ["undefined session", undefined],
    ["missing identity mode", { sessionId: "s3" }],
    ["null identity mode", { sessionId: "s4", identityMode: null }],
    ["empty identity mode", { sessionId: "s5", identityMode: "" }],
    ["unknown identity mode", { sessionId: "s6", identityMode: "service" }],
    ["wrong-case identity mode", { sessionId: "s7", identityMode: "USER" }],
    ["non-string identity mode", { sessionId: "s8", identityMode: ["managed"] }],
];

for (const [label, session] of RESTRICTED_SESSIONS) {
    test(`fails closed to the restricted policy (no frame, sandbox, bridges or live data): ${label}`, () => {
        const policy = canvasFramePolicy(session);
        assert.equal(policy.restricted, true);
        assert.equal(policy.rendered, false);
        assert.equal(policy.sandbox, undefined);
        assert.equal(policy.allow, undefined);
        assert.equal(policy.bridges, false);
        assert.equal(policy.liveData, false);
    });
}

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
