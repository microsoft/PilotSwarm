// Session HTML renders in the scripted sandbox for a managed session, and for a user session only when the deployment
// allows its canvas scripts. Anything else (that setting absent, false or malformed, a session that is not loaded or
// has an unknown identity mode) fails closed to the page source as text.
import test from "node:test";
import assert from "node:assert/strict";
import * as identityCanvas from "../src/identity-canvas.js";

const { canvasFramePolicy, IDENTITY_HTML_SOURCE_NOTICE, HTML_SOURCE_NO_FRAME_NOTICE } = identityCanvas;

test("managed sessions, and Run as me sessions with canvas scripts on, get the same scripted policy", () => {
    const managed = canvasFramePolicy({ sessionId: "s2", identityMode: "default" });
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

const SOURCE_ONLY_UI = [
    ["setting false", { userSessionCanvasScripts: false }],
    ["setting missing", {}],
    ["ui not loaded", undefined],
    ["ui null", null],
    ["setting the string true", { userSessionCanvasScripts: "true" }],
    ["setting 1", { userSessionCanvasScripts: 1 }],
];

for (const [label, ui] of SOURCE_ONLY_UI) {
    test(`a user session's HTML is source text, never a frame, unless canvas scripts are exactly true: ${label}`, () => {
        const policy = canvasFramePolicy({ sessionId: "s1", identityMode: "user" }, ui);
        assert.equal(policy.restricted, true);
        assert.equal(policy.rendered, false);
        assert.equal(policy.sandbox, undefined);
        assert.equal(policy.allow, undefined);
        assert.equal(policy.bridges, false);
        assert.equal(policy.liveData, false);
        assert.equal(policy.notice, HTML_SOURCE_NO_FRAME_NOTICE);
    });
}

test("every rendered policy is the scripted sandbox; no policy frames a page in an empty sandbox", () => {
    const sessions = [null, { identityMode: "default" }, { identityMode: "user" }, { identityMode: "service" }];
    const uis = [undefined, null, {}, { userSessionCanvasScripts: false }, { userSessionCanvasScripts: true }];
    for (const session of sessions) {
        for (const ui of uis) {
            const policy = canvasFramePolicy(session, ui);
            if (policy.rendered) assert.equal(policy, canvasFramePolicy({ identityMode: "default" }));
            else assert.equal(typeof policy.notice, "string");
            assert.notEqual(policy.sandbox, "");
        }
    }
});

test("the two source notices: not loaded, and loaded without frame permission", () => {
    assert.equal(canvasFramePolicy(null).notice, IDENTITY_HTML_SOURCE_NOTICE);
    assert.equal(canvasFramePolicy({ identityMode: "service" }).notice, IDENTITY_HTML_SOURCE_NOTICE);
    assert.match(HTML_SOURCE_NO_FRAME_NOTICE, /page source/);
    assert.doesNotMatch(HTML_SOURCE_NO_FRAME_NOTICE, /until this session is loaded/);
    assert.doesNotMatch(HTML_SOURCE_NO_FRAME_NOTICE, /run.as.me|as\s?me|entra|identity|user/i);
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
    assert.equal(Object.isFrozen(canvasFramePolicy({ identityMode: "default" })), true);
    assert.equal(Object.isFrozen(canvasFramePolicy({ identityMode: "user" })), true);
    assert.match(IDENTITY_HTML_SOURCE_NOTICE, /page source/);
    assert.doesNotMatch(IDENTITY_HTML_SOURCE_NOTICE, /Run as me/);
});

test("there is no still-render path: no sanitizer and no CSP document builder are exported (F1)", () => {
    assert.equal(identityCanvas.sanitizeIdentityCanvasHtml, undefined);
    assert.equal(identityCanvas.IDENTITY_CANVAS_CSP, undefined);
});
