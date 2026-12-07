// HTML from a Run as me session is never rendered: canvases and HTML previews show the page source as text (Security RB-1, F1).
import test from "node:test";
import assert from "node:assert/strict";
import * as identityCanvas from "../src/identity-canvas.js";

const { canvasFramePolicy, IDENTITY_HTML_SOURCE_NOTICE } = identityCanvas;

test("a Run as me session's HTML is not rendered: no frame, no sandbox, no bridges", () => {
    const policy = canvasFramePolicy({ sessionId: "s1", identityMode: "user" });
    assert.equal(policy.restricted, true);
    assert.equal(policy.rendered, false);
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

test("the policy objects are frozen and the source notice names Run as me", () => {
    assert.equal(Object.isFrozen(canvasFramePolicy(null)), true);
    assert.equal(Object.isFrozen(canvasFramePolicy({ identityMode: "managed" })), true);
    assert.match(IDENTITY_HTML_SOURCE_NOTICE, /Run as me/);
});

test("there is no still-render path: no sanitizer and no CSP document builder are exported (F1)", () => {
    assert.equal(identityCanvas.sanitizeIdentityCanvasHtml, undefined);
    assert.equal(identityCanvas.IDENTITY_CANVAS_CSP, undefined);
});
