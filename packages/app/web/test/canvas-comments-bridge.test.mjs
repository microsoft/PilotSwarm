// Canvas comments at the page bridge (design "Generic store path"): the
// canvas page never reads, writes or hears about cm/ rows. The server hides
// cm/ from list and get and refuses cm/ writes; the bridge answers cm/ get,
// put and delete itself, and never forwards a cm/ change event to the page.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canvasKvBridgeLocalAnswer, isCanvasCommentKey } from "../../ui/react/src/canvas-comment-bridge.js";

const APP = readFileSync(fileURLToPath(new URL("../../ui/react/src/web-app.js", import.meta.url)), "utf8");

test("isCanvasCommentKey: exactly the cm/ prefix", () => {
    for (const key of ["cm/", "cm/mode", "cm/t/abc", "cm/b/x"]) assert.equal(isCanvasCommentKey(key), true, key);
    for (const key of ["cm", "CM/mode", "app/cm/x", " cm/x", "cmx/y", "", null, undefined, 7, { key: "cm/x" }]) {
        assert.equal(isCanvasCommentKey(key), false, String(key));
    }
});

test("the bridge answers cm/ get as not found and refuses cm/ put and delete", () => {
    assert.deepEqual(canvasKvBridgeLocalAnswer("get", "cm/t/t1"), { ok: true, entry: null });
    for (const op of ["put", "delete"]) {
        assert.deepEqual(canvasKvBridgeLocalAnswer(op, "cm/mode"),
            { ok: false, code: "FORBIDDEN", error: "cm/* is reserved for canvas comments" });
    }
});

test("list, ready and app keys pass through to the server", () => {
    assert.equal(canvasKvBridgeLocalAnswer("list", "cm/"), null);
    assert.equal(canvasKvBridgeLocalAnswer("ready", undefined), null);
    for (const op of ["get", "put", "delete"]) assert.equal(canvasKvBridgeLocalAnswer(op, "app/x"), null, op);
});

test("web-app's KV bridge consults the local answer before any transport call", () => {
    const start = APP.indexOf('if (payload.type === "canvas-kv") {');
    assert.ok(start >= 0);
    const block = APP.slice(start, APP.indexOf('if (payload.type === "canvas-ws")', start));
    const local = block.indexOf("canvasKvBridgeLocalAnswer(op, payload.key)");
    assert.ok(local >= 0, "the bridge asks for a local answer");
    assert.ok(local < block.indexOf("transport.readCanvasKv(sessionId, slot, { key"), "before the get read");
    assert.ok(local < block.indexOf("transport.writeCanvasKv("), "before the write");
});

test("web-app never forwards a cm/ change event to the page", () => {
    const start = APP.indexOf("controller.subscribeCanvasKv(sessionId, (change) => {");
    assert.ok(start >= 0);
    const body = APP.slice(start, APP.indexOf("postToCanvas(frameWindow", start));
    assert.match(body, /if \(isCanvasCommentKey\(change\.key\)\) return;/);
});
