import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
} from "../src/index.js";
import {
    validateCanvasArtifactFilename,
    sha256HexUtf8,
    sha256HexFallback,
    mapCanvasArtifactError,
    handleCanvasArtifactMessage,
} from "../../react/src/canvas-artifact-bridge.js";

const nodeSha = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

function makeController(transportOverrides = {}, selected = "other.md") {
    let state = createInitialState();
    state = appReducer(state, {
        type: "sessions/loaded",
        sessions: [{ sessionId: "s1", title: "Session 1", status: "running" }],
    });
    state = appReducer(state, {
        type: "files/sessionLoaded",
        sessionId: "s1",
        entries: [
            { filename: "doc.md", sizeBytes: 10 },
            { filename: "other.md", sizeBytes: 20 },
        ],
    });
    state = appReducer(state, {
        type: "files/previewLoaded",
        sessionId: "s1",
        filename: "doc.md",
        content: "old version",
        contentType: "text/markdown",
        renderMode: "markdown",
    });
    state = appReducer(state, {
        type: "files/previewLoaded",
        sessionId: "s1",
        filename: "other.md",
        content: "untouched",
        contentType: "text/markdown",
        renderMode: "markdown",
    });
    state = appReducer(state, { type: "files/select", sessionId: "s1", filename: selected });
    const store = createStore(appReducer, state);
    return new PilotSwarmUiController({
        store,
        transport: {
            listSessions: async () => [],
            subscribeSession: () => () => {},
            getCurrentUserProfile: async () => ({ provider: "t", subject: "u", profileSettings: {} }),
            stop: async () => {},
            ...transportOverrides,
        },
    });
}

test("PortalController.subscribeCanvasArtifacts ref-counts, deduplicates sha256, invalidates previews, and cleans up", async () => {
    let subCalls = 0;
    let unsubCalls = 0;
    let emit = null;
    const controller = makeController({
        subscribeArtifactUpdates: (sessionId, handler) => {
            assert.equal(sessionId, "s1");
            subCalls += 1;
            emit = handler;
            return () => {
                unsubCalls += 1;
            };
        },
    });

    const got1 = [];
    const got2 = [];
    const off1 = controller.subscribeCanvasArtifacts("s1", (c) => got1.push(c));
    const off2 = controller.subscribeCanvasArtifacts("s1", (c) => got2.push(c));
    assert.equal(subCalls, 1, "shared single transport subscription per session");

    emit({
        sessionId: "s1",
        kind: "snapshot",
        seq: 1,
        data: {
            "doc.md": "sha-v1",
            "canvas.html": "sha-canvas",
            "canvas10.html": "sha-canvas10",
            "base-instructions-0123456789abcdef.md": "sha-secret",
        },
    });
    assert.deepEqual(got1, [{ filename: "doc.md", sha256: "sha-v1" }]);
    assert.deepEqual(got2, [{ filename: "doc.md", sha256: "sha-v1" }]);

    // Cached preview for doc.md was invalidated, while other.md and entries remain intact.
    const filesState = controller.getState().files.bySessionId.s1;
    assert.equal(filesState.previews["doc.md"], undefined);
    assert.equal(filesState.previews["other.md"].content, "untouched");
    assert.equal(filesState.entries.length, 2);

    // Repeating same sha256 does not re-notify.
    emit({ sessionId: "s1", kind: "snapshot", seq: 2, data: { "doc.md": "sha-v1" } });
    assert.equal(got1.length, 1);

    // A listener that joins later hears the files already known, once, without a second transport subscription.
    const got3 = [];
    const off3 = controller.subscribeCanvasArtifacts("s1", (c) => got3.push(c));
    assert.equal(subCalls, 1);
    await Promise.resolve();
    assert.deepEqual(got3, [{ filename: "doc.md", sha256: "sha-v1" }]);
    off3();

    // Updated sha256 notifies again.
    emit({ sessionId: "s1", kind: "patch", seq: 3, data: { "doc.md": "sha-v2" } });
    assert.deepEqual(got1.at(-1), { filename: "doc.md", sha256: "sha-v2" });
    assert.deepEqual(got2.at(-1), { filename: "doc.md", sha256: "sha-v2" });

    // Ref-count teardown.
    off1();
    assert.equal(unsubCalls, 0);
    off1(); // idempotent
    assert.equal(unsubCalls, 0);
    off2();
    assert.equal(unsubCalls, 1);

    // stop() cleans up any active subscriptions.
    controller.subscribeCanvasArtifacts("s1", () => {});
    assert.equal(subCalls, 2);
    await controller.stop();
    assert.equal(unsubCalls, 2);
});

test("validateCanvasArtifactFilename enforces flat basename, reserved canvas shells, and owner-only blocks", () => {
    assert.deepEqual(validateCanvasArtifactFilename("report.md"), { ok: true, filename: "report.md" });
    assert.deepEqual(validateCanvasArtifactFilename("  mdv-01-overview.md  "), { ok: true, filename: "mdv-01-overview.md" });

    assert.deepEqual(validateCanvasArtifactFilename("v1..2.md"), { ok: true, filename: "v1..2.md" });
    for (const invalid of ["", "   ", null, 123, "a/b.md", "a\\b.md", "../b.md", "..", ".", "a\0b.md"]) {
        const res = validateCanvasArtifactFilename(invalid);
        assert.equal(res.ok, false, `expected invalid: ${String(invalid)}`);
        assert.equal(res.code, "INVALID_REQUEST");
    }

    for (const forbidden of [
        "canvas.html",
        "canvas2.html",
        "canvas10.html",
        "CANVAS.HTML",
        "base-instructions-0123456789abcdef.md",
        "BASE-INSTRUCTIONS-0123456789ABCDEF0123456789ABCDEF.MD",
    ]) {
        const res = validateCanvasArtifactFilename(forbidden);
        assert.equal(res.ok, false, `expected forbidden: ${forbidden}`);
        assert.equal(res.code, "FORBIDDEN");
    }
});

test("sha256HexUtf8 and pure-JS fallback match Node crypto across empty, ASCII, UTF-8, and multi-block inputs", async () => {
    for (const sample of [
        "",
        "hello world",
        "日本語と絵文字 🚀 — UTF-8 multibyte",
        "a".repeat(55),
        "a".repeat(56),
        "a".repeat(64),
        "x".repeat(500),
    ]) {
        const expected = nodeSha(sample);
        assert.equal(await sha256HexUtf8(sample), expected);
        assert.equal(sha256HexFallback(new TextEncoder().encode(sample)), expected);
    }
});

test("handleCanvasArtifactMessage pins sessionId, supports staging reads, gates watch on live, and maps errors", async () => {
    const replies = [];
    const downloaded = [];
    let watched = 0;
    const text = "# Shared Report — café";
    const transport = {
        downloadArtifact: async (sessionId, filename) => {
            downloaded.push({ sessionId, filename });
            if (filename === "bin.png") throw Object.assign(new Error("binary"), { code: "ARTIFACT_IS_BINARY" });
            if (filename === "missing.md") throw Object.assign(new Error("Artifact not found"), { status: 404 });
            if (filename === "denied.md") throw Object.assign(new Error("Forbidden"), { status: 403 });
            return text;
        },
    };
    const controller = {
        transport: { ...transport, subscribeArtifactUpdates: () => () => {} },
        subscribeCanvasArtifacts: () => () => {},
    };

    // Read from staging frame ignores caller-supplied sessionId and pins bound sessionId.
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 1, op: "read", sessionId: "evil-other-session", filename: "report.md" },
        sessionId: "bound-session",
        fromLive: false,
        controller,
        post: (msg) => replies.push(msg),
        onWatch: () => { watched += 1; },
    });
    assert.deepEqual(downloaded, [{ sessionId: "bound-session", filename: "report.md" }]);
    assert.deepEqual(replies.at(-1), {
        type: "canvas-artifact-result",
        id: 1,
        ok: true,
        result: {
            filename: "report.md",
            text,
            sha256: nodeSha(text),
            sizeBytes: Buffer.byteLength(text, "utf8"),
        },
    });

    // Watch from staging frame returns NOT_READY.
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 2, op: "watch" },
        sessionId: "bound-session",
        fromLive: false,
        controller,
        post: (msg) => replies.push(msg),
        onWatch: () => { watched += 1; },
    });
    assert.equal(watched, 0);
    assert.equal(replies.at(-1).ok, false);
    assert.equal(replies.at(-1).code, "NOT_READY");

    // Watch from live frame succeeds.
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 3, op: "watch" },
        sessionId: "bound-session",
        fromLive: true,
        controller,
        post: (msg) => replies.push(msg),
        onWatch: () => { watched += 1; },
    });
    assert.equal(watched, 1);
    assert.deepEqual(replies.at(-1), {
        type: "canvas-artifact-result",
        id: 3,
        ok: true,
        result: { watching: true },
    });

    // Error code mapping: binary, 404, 403, forbidden filename, unknown op.
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 4, op: "read", filename: "bin.png" },
        sessionId: "bound-session",
        fromLive: true,
        controller,
        post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "ARTIFACT_IS_BINARY");

    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 5, op: "read", filename: "missing.md" },
        sessionId: "bound-session",
        fromLive: true,
        controller,
        post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "NOT_FOUND");

    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 6, op: "read", filename: "denied.md" },
        sessionId: "bound-session",
        fromLive: true,
        controller,
        post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "FORBIDDEN");

    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 7, op: "read", filename: "canvas.html" },
        sessionId: "bound-session",
        fromLive: true,
        controller,
        post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "FORBIDDEN");

    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 8, op: "list" },
        sessionId: "bound-session",
        fromLive: true,
        controller,
        post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "INVALID_REQUEST");

    // Traversal never reaches the transport.
    const before = downloaded.length;
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 10, op: "read", filename: "../other-session/secret.md" },
        sessionId: "bound-session",
        fromLive: true,
        controller,
        post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "INVALID_REQUEST");
    assert.equal(downloaded.length, before);

    // Watch on a deployment without the live topic.
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 11, op: "watch" },
        sessionId: "bound-session",
        fromLive: true,
        controller: { transport, subscribeCanvasArtifacts: () => () => {} },
        post: (msg) => replies.push(msg),
        onWatch: () => { watched += 1; },
    });
    assert.equal(replies.at(-1).code, "UNAVAILABLE");
    assert.equal(watched, 1);

    // Unavailable transport.
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 9, op: "read", filename: "report.md" },
        sessionId: "bound-session",
        fromLive: true,
        controller: { transport: {} },
        post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "UNAVAILABLE");

    assert.equal(mapCanvasArtifactError({ code: "ARTIFACT_IS_BINARY" }), "ARTIFACT_IS_BINARY");
    assert.equal(mapCanvasArtifactError({ status: 403 }), "FORBIDDEN");
    assert.equal(mapCanvasArtifactError({ status: 404 }), "NOT_FOUND");
    assert.equal(mapCanvasArtifactError(new Error("boom")), "ERROR");
});

test("PortalController.subscribeCanvasArtifacts reads the shown file again instead of dropping its preview", async () => {
    let emit = null;
    const reads = [];
    const controller = makeController({
        subscribeArtifactUpdates: (_sessionId, handler) => { emit = handler; return () => {}; },
        downloadArtifact: async (sessionId, filename) => { reads.push({ sessionId, filename }); return "new version"; },
    }, "doc.md");
    const off = controller.subscribeCanvasArtifacts("s1", () => {});
    emit({ sessionId: "s1", kind: "patch", seq: 1, data: { "doc.md": "sha-v2", "gone.md": null } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(reads, [{ sessionId: "s1", filename: "doc.md" }]);
    const preview = controller.getState().files.bySessionId.s1.previews["doc.md"];
    assert.equal(preview.content, "new version");
    off();
});

test("files/invalidatePreview drops only the named preview and keeps state when nothing is cached", () => {
    let state = createInitialState();
    state = appReducer(state, { type: "files/sessionLoaded", sessionId: "s1", entries: [{ filename: "a.md" }, { filename: "b.md" }] });
    state = appReducer(state, { type: "files/previewLoaded", sessionId: "s1", filename: "a.md", content: "A" });
    state = appReducer(state, { type: "files/previewLoaded", sessionId: "s1", filename: "b.md", content: "B" });
    const next = appReducer(state, { type: "files/invalidatePreview", sessionId: "s1", filename: "a.md" });
    assert.equal(next.files.bySessionId.s1.previews["a.md"], undefined);
    assert.equal(next.files.bySessionId.s1.previews["b.md"].content, "B");
    assert.equal(next.files.bySessionId.s1.entries.length, 2);
    assert.equal(appReducer(next, { type: "files/invalidatePreview", sessionId: "s1", filename: "a.md" }), next);
    assert.equal(appReducer(next, { type: "files/invalidatePreview", sessionId: "missing", filename: "a.md" }), next);
});
