// Session HTML renders in the scripted sandbox for a managed session, and for a user session only when its own identity
// declares canvas scripts (state.ui.canvasScriptIdentities lists its identityId). Anything else (the list absent, empty or
// malformed, another identity listed, a session with no identity id, a session that is not loaded or has an unknown
// identity mode) fails closed to the page source as text.
import test from "node:test";
import assert from "node:assert/strict";
import * as identityCanvas from "../src/identity-canvas.js";

const { canvasFramePolicy, IDENTITY_HTML_SOURCE_NOTICE, HTML_SOURCE_NO_FRAME_NOTICE } = identityCanvas;

const AS_ME = { sessionId: "s1", identityMode: "user", identityId: "as-me" };

test("managed sessions, and Run as me sessions whose identity declares canvas scripts, get the same scripted policy", () => {
    const managed = canvasFramePolicy({ sessionId: "s2", identityMode: "default" });
    const user = canvasFramePolicy(AS_ME, { canvasScriptIdentities: ["as-me"] });
    assert.equal(user, managed);
    assert.equal(canvasFramePolicy(AS_ME, { canvasScriptIdentities: ["helper", "as-me"] }), managed);
    assert.equal(managed.restricted, false);
    assert.equal(managed.rendered, true);
    assert.match(managed.sandbox, /allow-scripts/);
    assert.doesNotMatch(managed.sandbox, /allow-same-origin/);
    assert.equal(managed.allow, "autoplay *");
    assert.equal(managed.bridges, true);
    assert.equal(managed.liveData, true);
});

const SOURCE_ONLY_UI = [
    ["list empty", { canvasScriptIdentities: [] }],
    ["list missing", {}],
    ["ui not loaded", undefined],
    ["ui null", null],
    ["another identity listed", { canvasScriptIdentities: ["helper"] }],
    ["list a string", { canvasScriptIdentities: "as-me" }],
    ["list true", { canvasScriptIdentities: true }],
    ["the retired boolean true", { userSessionCanvasScripts: true }],
    ["list of a non-string", { canvasScriptIdentities: [1, null, { id: "as-me" }] }],
];

for (const [label, ui] of SOURCE_ONLY_UI) {
    test(`a user session's HTML is source text, never a frame, unless its own identity declares canvas scripts: ${label}`, () => {
        const policy = canvasFramePolicy(AS_ME, ui);
        assert.equal(policy.restricted, true);
        assert.equal(policy.rendered, false);
        assert.equal(policy.sandbox, undefined);
        assert.equal(policy.allow, undefined);
        assert.equal(policy.bridges, false);
        assert.equal(policy.liveData, false);
        assert.equal(policy.notice, HTML_SOURCE_NO_FRAME_NOTICE);
    });
}

for (const [label, session] of [["no identity id", { sessionId: "s1", identityMode: "user" }], ["empty identity id", { ...AS_ME, identityId: "" }],
    ["non-string identity id", { ...AS_ME, identityId: ["as-me"] }]]) {
    test(`a user session without a usable identity id is source text even when some identity declares canvas scripts: ${label}`, () => {
        const policy = canvasFramePolicy(session, { canvasScriptIdentities: ["as-me", ""] });
        assert.equal(policy.rendered, false);
        assert.equal(policy.bridges, false);
        assert.equal(policy.notice, HTML_SOURCE_NO_FRAME_NOTICE);
    });
}

test("every rendered policy is the scripted sandbox; no policy frames a page in an empty sandbox", () => {
    const sessions = [null, { identityMode: "default" }, { identityMode: "user" }, AS_ME, { identityMode: "service" }];
    const uis = [undefined, null, {}, { canvasScriptIdentities: [] }, { canvasScriptIdentities: ["as-me"] }, { userSessionCanvasScripts: true }];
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
