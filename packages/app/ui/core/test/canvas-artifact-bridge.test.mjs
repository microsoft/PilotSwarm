import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
} from "../src/index.js";
import {
    validateCanvasArtifactFilename,
    validateCanvasArtifactWatchFilter,
    sha256HexUtf8,
    mapCanvasArtifactError,
    handleCanvasArtifactMessage,
    createCanvasArtifactWatches,
} from "../../react/src/canvas-artifact-bridge.js";
import { sha256Hex } from "../src/sha256.js";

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

    for (const invalid of ["", "   ", null, 123, "a/b.md", "a\\b.md", "../b.md", "..", ".", "v1..2.md", "a\0b.md"]) {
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

test("sha256HexUtf8 and the portal's plain JavaScript digest match Node crypto across empty, ASCII, UTF-8, and multi-block inputs", async () => {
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
        assert.equal(sha256Hex(sample), expected);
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

    // An untyped store error is NOT_FOUND only when the metadata route says the file is not there.
    const untyped = (meta) => ({
        transport: {
            downloadArtifact: async () => { throw Object.assign(new Error("Artifact not found: gone.md"), { status: 400, code: "INVALID_REQUEST" }); },
            getArtifactMetadata: async () => meta,
            subscribeArtifactUpdates: () => () => {},
        },
        subscribeCanvasArtifacts: () => () => {},
    });
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 12, op: "read", filename: "gone.md" },
        sessionId: "bound-session", fromLive: true, controller: untyped(null), post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "NOT_FOUND");
    await handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id: 13, op: "read", filename: "gone.md" },
        sessionId: "bound-session", fromLive: true, controller: untyped({ filename: "gone.md" }), post: (msg) => replies.push(msg),
    });
    assert.equal(replies.at(-1).code, "ERROR");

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

function makeLiveTransport() {
    const live = { subscribes: 0, unsubscribes: 0, emit: null };
    return {
        live,
        transport: {
            subscribeArtifactUpdates: (_sessionId, handler) => {
                live.subscribes += 1;
                live.emit = handler;
                return () => { live.unsubscribes += 1; };
            },
            downloadArtifact: async () => "text",
        },
    };
}

test("a watch registers before it answers, and a failing registration answers an error and can be retried", async () => {
    const replies = [];
    let fail = true;
    const controller = {
        transport: { subscribeArtifactUpdates: () => () => {} },
        subscribeCanvasArtifacts: () => {
            if (fail) throw new Error("At most 16 live topics per session are supported");
            return () => {};
        },
    };
    const page = {};
    const watches = createCanvasArtifactWatches({ controller, sessionId: "s1", post: () => {}, isCurrent: () => true });
    const ask = (id) => handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id, op: "watch" },
        sessionId: "s1", fromLive: true, controller,
        post: (msg) => replies.push(msg),
        onWatch: () => watches.watch(page),
    });
    await ask(1);
    assert.equal(replies.at(-1).ok, false);
    assert.equal(replies.at(-1).code, "ERROR");
    assert.equal(watches.has(page), false, "a failed watch leaves nothing registered");
    fail = false;
    await ask(2);
    assert.deepEqual(replies.at(-1), { type: "canvas-artifact-result", id: 2, ok: true, result: { watching: true } });
    assert.equal(watches.has(page), true);
});

test("an unavailable live plane ends the watch with canvas-artifact-error, and a new watch subscribes again", async () => {
    const { live, transport } = makeLiveTransport();
    const controller = makeController(transport);
    const page = {};
    const posted = [];
    const watches = createCanvasArtifactWatches({ controller, sessionId: "s1", post: (w, m) => posted.push(m), isCurrent: () => true });
    watches.watch(page);
    assert.equal(live.subscribes, 1);
    live.emit({ sessionId: "s1", kind: "unavailable", seq: 0, data: null });
    assert.deepEqual(posted, [{ type: "canvas-artifact-error", code: "UNAVAILABLE", error: "artifact changes are not available right now; watch again later" }]);
    assert.equal(watches.has(page), false);
    assert.equal(live.unsubscribes, 1, "the last watcher released the live topic");
    watches.watch(page);
    assert.equal(live.subscribes, 2);
    live.emit({ sessionId: "s1", kind: "patch", seq: 1, data: { "doc.md": "sha-x" } });
    assert.deepEqual(posted.at(-1), { type: "canvas-artifact-change", filename: "doc.md", sha256: "sha-x" });
});

test("a replaced or navigated canvas document releases its watch; a read-only replacement opens no subscription", () => {
    const { live, transport } = makeLiveTransport();
    const controller = makeController(transport);
    const oldPage = {};
    const newPage = {};
    let current = oldPage;
    const posted = [];
    const watches = createCanvasArtifactWatches({ controller, sessionId: "s1", post: (w, m) => posted.push({ w, m }), isCurrent: (w) => w === current });
    watches.watch(oldPage);
    assert.equal(live.subscribes, 1);
    // Revision 2 replaces the page and never watches: the old watch ends and the live topic is released.
    current = newPage;
    watches.releaseExcept(newPage);
    assert.equal(watches.size, 0);
    assert.equal(live.unsubscribes, 1);
    live.emit?.({ sessionId: "s1", kind: "patch", seq: 2, data: { "doc.md": "sha-late" } });
    assert.deepEqual(posted, [], "nothing reaches a replaced document");
    // The new page watches, then navigates away: releaseExcept(null) ends it.
    watches.watch(newPage);
    assert.equal(live.subscribes, 2);
    watches.releaseExcept(null);
    assert.equal(live.unsubscribes, 2);
    // Unmount with nothing watching is harmless.
    watches.releaseAll();
    assert.equal(live.unsubscribes, 2);
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

test("a preview read started before a change never overwrites the newer read or a dropped preview", async () => {
    const pending = [];
    const { live, transport } = makeLiveTransport();
    transport.downloadArtifact = () => { const d = deferred(); pending.push(d); return d.promise; };
    const controller = makeController(transport, "doc.md");
    controller.subscribeCanvasArtifacts("s1", () => {});

    // Shown file: change A starts read A, change B starts read B; B finishes first, then A.
    live.emit({ sessionId: "s1", kind: "patch", seq: 1, data: { "doc.md": "sha-a" } });
    await new Promise((r) => setTimeout(r, 0));
    live.emit({ sessionId: "s1", kind: "patch", seq: 2, data: { "doc.md": "sha-b" } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(pending.length, 2);
    pending[1].resolve("version B");
    await new Promise((r) => setTimeout(r, 0));
    pending[0].resolve("version A");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(controller.getState().files.bySessionId.s1.previews["doc.md"].content, "version B");

    // A stale failure is ignored too.
    live.emit({ sessionId: "s1", kind: "patch", seq: 3, data: { "doc.md": "sha-c" } });
    await new Promise((r) => setTimeout(r, 0));
    live.emit({ sessionId: "s1", kind: "patch", seq: 4, data: { "doc.md": "sha-d" } });
    await new Promise((r) => setTimeout(r, 0));
    pending[3].resolve("version D");
    await new Promise((r) => setTimeout(r, 0));
    pending[2].reject(new Error("late failure"));
    await new Promise((r) => setTimeout(r, 0));
    const shown = controller.getState().files.bySessionId.s1.previews["doc.md"];
    assert.equal(shown.content, "version D");
    assert.equal(shown.error, null);

    // Unshown file: a read in flight when the file changes does not bring the dropped preview back.
    const unshown = controller.ensureFilePreview("s1", "other.md", { force: true });
    await new Promise((r) => setTimeout(r, 0));
    live.emit({ sessionId: "s1", kind: "patch", seq: 5, data: { "other.md": "sha-o2" } });
    pending.at(-1).resolve("stale other");
    assert.equal(await unshown, null);
    assert.equal(controller.getState().files.bySessionId.s1.previews["other.md"], undefined);
});

test("a changed file is read with fresh metadata, so a binary replaced by text under the same name shows the text", async () => {
    const { live, transport } = makeLiveTransport();
    const downloads = [];
    transport.downloadArtifact = async (sessionId, filename) => { downloads.push(filename); return "# Now text"; };
    transport.getArtifactMetadata = async (sessionId, filename) => ({
        filename, sizeBytes: 10, contentType: "text/markdown", isBinary: false, uploadedAt: "2026-12-17T20:00:00.000Z",
    });
    let state = createInitialState();
    state = appReducer(state, { type: "sessions/loaded", sessions: [{ sessionId: "s1", title: "S", status: "running" }] });
    state = appReducer(state, {
        type: "files/sessionLoaded", sessionId: "s1",
        entries: [{ filename: "pic.md", sizeBytes: 5000, contentType: "image/png", isBinary: true, uploadedAt: "2026-12-01T00:00:00.000Z" }],
    });
    const controller = new PilotSwarmUiController({
        store: createStore(appReducer, state),
        transport: { listSessions: async () => [], subscribeSession: () => () => {}, stop: async () => {}, ...transport },
    });
    await controller.ensureFilePreview("s1", "pic.md");
    assert.equal(controller.getState().files.bySessionId.s1.previews["pic.md"].isBinary, true);
    assert.deepEqual(downloads, [], "a binary entry is not downloaded");

    controller.subscribeCanvasArtifacts("s1", () => {});
    live.emit({ sessionId: "s1", kind: "patch", seq: 1, data: { "pic.md": "sha-text" } });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const files = controller.getState().files.bySessionId.s1;
    assert.deepEqual(downloads, ["pic.md"]);
    assert.equal(files.previews["pic.md"].content, "# Now text");
    assert.equal(files.previews["pic.md"].isBinary, false);
    const entry = files.entries.find((item) => item.filename === "pic.md");
    assert.equal(entry.sizeBytes, 10);
    assert.equal(entry.isBinary, false);
    assert.equal(entry.uploadedAt, "2026-12-17T20:00:00.000Z");
});

test("a change during the first metadata read of a shown file still ends with the new content shown", async () => {
    const { live, transport } = makeLiveTransport();
    const metadataReads = [];
    let version = "v1";
    transport.getArtifactMetadata = (sessionId, filename) => {
        const d = deferred();
        metadataReads.push(d);
        return d.promise.then(() => ({ filename, sizeBytes: version.length, contentType: "text/markdown", isBinary: false }));
    };
    transport.downloadArtifact = async () => `content ${version}`;
    let state = createInitialState();
    state = appReducer(state, { type: "sessions/loaded", sessions: [{ sessionId: "s1", title: "S", status: "running" }] });
    state = appReducer(state, { type: "files/sessionLoaded", sessionId: "s1", entries: [{ filename: "a.md" }, { filename: "fresh.md" }] });
    const controller = new PilotSwarmUiController({
        store: createStore(appReducer, state),
        transport: { listSessions: async () => [], subscribeSession: () => () => {}, stop: async () => {}, ...transport },
    });
    controller.subscribeCanvasArtifacts("s1", () => {});
    // The snapshot names fresh.md, which has no cached preview: only its metadata becomes stale.
    live.emit({ sessionId: "s1", kind: "snapshot", seq: 1, data: { "fresh.md": "sha-1" } });
    controller.dispatch({ type: "files/select", sessionId: "s1", filename: "fresh.md" });
    const first = controller.ensureFilePreview("s1", "fresh.md");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(metadataReads.length, 1, "the first read waits on metadata");
    // A second change lands while that metadata read is in flight.
    version = "v2";
    live.emit({ sessionId: "s1", kind: "patch", seq: 2, data: { "fresh.md": "sha-2" } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(metadataReads.length, 2, "the change starts a replacement read");
    metadataReads[0].resolve();
    assert.equal(await first, null, "the superseded read gives up");
    metadataReads[1].resolve();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(controller.getState().files.bySessionId.s1.previews["fresh.md"].content, "content v2");
});

test("in the All sessions view, a change to the globally selected file reads it again instead of dropping it", async () => {
    const { live, transport } = makeLiveTransport();
    const downloads = [];
    let version = "v1";
    transport.downloadArtifact = async (sessionId, filename) => { downloads.push(filename); return `${filename} ${version}`; };
    let state = createInitialState();
    state = appReducer(state, { type: "sessions/loaded", sessions: [{ sessionId: "s1", title: "S", status: "running" }] });
    state = appReducer(state, { type: "files/sessionLoaded", sessionId: "s1", entries: [{ filename: "a.md" }, { filename: "b.md" }] });
    state = appReducer(state, { type: "files/select", sessionId: "s1", filename: "a.md" });
    state = { ...state, files: { ...state.files, filter: { ...(state.files.filter || {}), scope: "allSessions" } } };
    const controller = new PilotSwarmUiController({
        store: createStore(appReducer, state),
        transport: { listSessions: async () => [], subscribeSession: () => () => {}, stop: async () => {}, ...transport },
    });
    await controller.selectFileBrowserItem({ id: "s1/b.md", sessionId: "s1", filename: "b.md" });
    assert.equal(controller.getState().files.bySessionId.s1.selectedFilename, "a.md", "the session keeps its own selection");
    assert.equal(controller.getState().files.bySessionId.s1.previews["b.md"].content, "b.md v1");
    controller.subscribeCanvasArtifacts("s1", () => {});
    version = "v2";
    live.emit({ sessionId: "s1", kind: "patch", seq: 1, data: { "b.md": "sha-b2" } });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(controller.getState().files.bySessionId.s1.previews["b.md"].content, "b.md v2");
    assert.deepEqual(downloads, ["b.md", "b.md"]);
});

test("preview bookkeeping holds only files the portal caches and is released on stop", async () => {
    const { live, transport } = makeLiveTransport();
    const controller = makeController(transport, "other.md");
    controller.subscribeCanvasArtifacts("s1", () => {});
    const names = Array.from({ length: 50 }, (_, i) => [`unknown-${i}.md`, `sha-${i}`]);
    live.emit({ sessionId: "s1", kind: "snapshot", seq: 1, data: Object.fromEntries([...names, ["doc.md", "sha-doc"]]) });
    assert.deepEqual([...(controller._staleArtifactEntries?.get("s1") || [])], ["doc.md"]);
    assert.equal(controller._previewReads?.size || 0, 0);
    await controller.stop();
    assert.equal(controller._staleArtifactEntries.size, 0);
});

test("handleSessionGone and delta deletion supersede pending preview reads without affecting other sessions", async () => {
    const byCall = new Map();
    let seq = 0;
    let state = createInitialState();
    const s1Row = { sessionId: "s1", title: "S1", status: "running", updatedAt: "2026-12-17T20:00:00.000Z" };
    const s2Row = { sessionId: "s2", title: "S2", status: "running", updatedAt: "2026-12-17T20:00:00.000Z" };
    const s3Row = { sessionId: "s3", title: "S3", status: "running", updatedAt: "2026-12-17T20:00:00.000Z" };
    state = appReducer(state, { type: "sessions/loaded", sessions: [s1Row, s2Row, s3Row] });
    state = appReducer(state, { type: "sessions/selected", sessionId: "s2" });
    state = appReducer(state, { type: "files/sessionLoaded", sessionId: "s1", entries: [{ filename: "doc.md" }] });
    state = appReducer(state, { type: "files/sessionLoaded", sessionId: "s2", entries: [{ filename: "keep.md" }] });
    state = appReducer(state, { type: "files/sessionLoaded", sessionId: "s3", entries: [{ filename: "delta.md" }] });

    let deltaBatch = [];
    const controller = new PilotSwarmUiController({
        store: createStore(appReducer, state),
        transport: {
            listSessions: async () => [s1Row, s2Row, s3Row],
            listSessionsPage: async () => ({ sessions: deltaBatch, nextCursor: null }),
            subscribeSession: () => () => {},
            stop: async () => {},
            downloadArtifact: (sessionId, filename) => {
                const id = `${sessionId}/${filename}#${++seq}`;
                const d = deferred();
                byCall.set(id, d);
                return d.promise;
            },
        },
    });
    controller.recordCatalogHighWater([s1Row, s2Row, s3Row]);

    const s1Old = controller.ensureFilePreview("s1", "doc.md");
    const s2Pending = controller.ensureFilePreview("s2", "keep.md");
    const s3Old = controller.ensureFilePreview("s3", "delta.md");
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual([...byCall.keys()], ["s1/doc.md#1", "s2/keep.md#2", "s3/delta.md#3"]);

    // Remove s1 via handleSessionGone, then re-list s1 and start a fresh preview read B.
    controller.handleSessionGone("s1");
    controller.dispatch({ type: "sessions/loaded", sessions: [s1Row, s2Row, s3Row] });
    controller.dispatch({ type: "files/sessionLoaded", sessionId: "s1", entries: [{ filename: "doc.md" }] });
    const s1Fresh = controller.ensureFilePreview("s1", "doc.md");
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(byCall.has("s1/doc.md#4"));

    // Complete B first, then the pre-removal read A in reverse order; also finish unrelated s2.
    byCall.get("s1/doc.md#4").resolve("fresh B");
    assert.equal((await s1Fresh)?.content, "fresh B");
    byCall.get("s1/doc.md#1").resolve("stale A");
    assert.equal(await s1Old, null, "read started before handleSessionGone must be superseded");
    assert.equal(controller.getState().files.bySessionId.s1.previews["doc.md"].content, "fresh B");

    byCall.get("s2/keep.md#2").resolve("unrelated s2");
    assert.equal((await s2Pending)?.content, "unrelated s2");
    assert.equal(controller.getState().files.bySessionId.s2.previews["keep.md"].content, "unrelated s2");

    // Non-active s3 deleted via delta sync, then re-listed and completed in reverse order.
    deltaBatch = [{ sessionId: "s3", deleted: true, deletedAt: "2026-12-17T20:05:00.000Z", updatedAt: "2026-12-17T20:05:00.000Z" }];
    await controller.refreshSessions({ mode: "delta" });
    controller.dispatch({ type: "sessions/loaded", sessions: [s1Row, s2Row, s3Row] });
    controller.dispatch({ type: "files/sessionLoaded", sessionId: "s3", entries: [{ filename: "delta.md" }] });
    const s3Fresh = controller.ensureFilePreview("s3", "delta.md");
    await new Promise((r) => setTimeout(r, 0));
    byCall.get("s3/delta.md#5").resolve("fresh D");
    await s3Fresh;
    byCall.get("s3/delta.md#3").resolve("stale C");
    assert.equal(await s3Old, null, "read started before delta deletion must be superseded");
    assert.equal(controller.getState().files.bySessionId.s3.previews["delta.md"].content, "fresh D");

    // Evicting s3 previews or deleting a file also supersedes an in-flight read.
    const evictedOld = controller.ensureFilePreview("s3", "delta.md", { force: true });
    await new Promise((r) => setTimeout(r, 0));
    controller.dispatch({ type: "files/evictPreviews", sessionIds: ["s3"] });
    byCall.get("s3/delta.md#6").resolve("stale after evict");
    assert.equal(await evictedOld, null);
    assert.equal(controller.getState().files.bySessionId.s3.previews["delta.md"], undefined);

    const deletedOld = controller.ensureFilePreview("s2", "keep.md", { force: true });
    await new Promise((r) => setTimeout(r, 0));
    controller.dispatch({ type: "files/deleted", sessionId: "s2", filename: "keep.md" });
    byCall.get("s2/keep.md#7").resolve("stale after delete");
    assert.equal(await deletedOld, null);
    assert.equal(controller.getState().files.bySessionId.s2.previews["keep.md"], undefined);
});

test("stop() supersedes in-flight preview reads so late completions dispatch nothing", async () => {
    const pending = [];
    const controller = makeController({
        downloadArtifact: () => { const d = deferred(); pending.push(d); return d.promise; },
    });
    const okRead = controller.ensureFilePreview("s1", "doc.md", { force: true });
    const errRead = controller.ensureFilePreview("s1", "other.md", { force: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(pending.length, 2);

    await controller.stop();
    const stateAfterStop = controller.getState();

    pending[0].resolve("late success");
    pending[1].reject(new Error("late failure"));
    assert.equal(await okRead, null);
    assert.equal(await errRead, null);
    assert.equal(controller.getState(), stateAfterStop, "no reducer state mutation after stop()");
});

test("applyCanvasArtifactUpdate indexes cached artifact filenames once per batch update", () => {
    const { live, transport } = makeLiveTransport();
    let state = createInitialState();
    state = appReducer(state, { type: "sessions/loaded", sessions: [{ sessionId: "s1", title: "S", status: "running" }] });
    state = appReducer(state, { type: "sessions/selected", sessionId: "s1" });
    const entries = Array.from({ length: 25 }, (_, i) => ({ filename: `f-${i}.md`, sizeBytes: i + 1 }));
    state = appReducer(state, { type: "files/sessionLoaded", sessionId: "s1", entries });
    state = appReducer(state, { type: "files/select", sessionId: "s1", filename: "f-0.md" });
    for (let i = 1; i <= 10; i++) {
        state = appReducer(state, {
            type: "files/previewLoaded",
            sessionId: "s1",
            filename: `f-${i}.md`,
            content: `old ${i}`,
            contentType: "text/markdown",
            renderMode: "markdown",
        });
    }

    let firstEntryReads = 0;
    const storedFirst = state.files.bySessionId.s1.entries[0];
    const firstName = storedFirst.filename;
    Object.defineProperty(storedFirst, "filename", {
        enumerable: true,
        configurable: true,
        get() {
            firstEntryReads += 1;
            return firstName;
        },
    });

    const controller = new PilotSwarmUiController({
        store: createStore(appReducer, state),
        transport: { listSessions: async () => [], subscribeSession: () => () => {}, stop: async () => {}, ...transport },
    });
    controller.subscribeCanvasArtifacts("s1", () => {});
    firstEntryReads = 0;

    const snapshot = Object.fromEntries([
        ...Array.from({ length: 25 }, (_, i) => [`f-${i}.md`, `sha-${i}`]),
        ...Array.from({ length: 10 }, (_, i) => [`uncached-${i}.md`, `sha-u-${i}`]),
    ]);
    live.emit({ sessionId: "s1", kind: "snapshot", seq: 1, data: snapshot });

    assert.equal(firstEntryReads, 2, "1 pass for entry-name index + 1 pass for fallback selection across all 10 hidden previews");
    assert.equal(controller._staleArtifactEntries?.get("s1")?.size, 25);
    for (let i = 1; i <= 10; i++) {
        assert.equal(controller.getState().files.bySessionId.s1.previews[`f-${i}.md`], undefined);
    }
});


test("pre-dispatch cleanup supersedes old reads without cancelling synchronous subscriber replacement reads", async () => {
    const pending = [];
    const controller = makeController({
        downloadArtifact: () => { const d = deferred(); pending.push(d); return d.promise; },
    }, "doc.md");

    const oldRead = controller.ensureFilePreview("s1", "doc.md", { force: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(pending.length, 1);

    let replacementRead = null;
    let triggered = false;
    const unsub = controller.subscribe(() => {
        if (triggered) return;
        const previews = controller.getState().files.bySessionId.s1?.previews || {};
        if (!("doc.md" in previews)) {
            triggered = true;
            replacementRead = controller.ensureFilePreview("s1", "doc.md");
        }
    });

    controller.dispatch({ type: "files/evictPreviews", sessionIds: ["s1"] });
    unsub();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(triggered, "synchronous subscriber triggered during dispatch");
    assert.equal(pending.length, 2, "replacement read started its download");

    pending[1].resolve("replacement content");
    assert.equal((await replacementRead)?.content, "replacement content");
    pending[0].resolve("stale pre-eviction content");
    assert.equal(await oldRead, null);

    const preview = controller.getState().files.bySessionId.s1.previews["doc.md"];
    assert.equal(preview.loading, false);
    assert.equal(preview.content, "replacement content");
});

test("evictStaleSessionState spares the displayed All sessions file preview when over 20 sessions are cached", async () => {
    const pending = [];
    let state = createInitialState();
    const sessions = Array.from({ length: 21 }, (_, i) => ({
        sessionId: `s-${i}`,
        title: `Session ${i}`,
        status: "running",
    }));
    state = appReducer(state, { type: "sessions/loaded", sessions });
    state = appReducer(state, { type: "sessions/selected", sessionId: "s-20" });
    for (let i = 0; i < 21; i++) {
        const sid = `s-${i}`;
        state = appReducer(state, {
            type: "files/sessionLoaded",
            sessionId: sid,
            entries: [{ filename: "local.md" }, { filename: "global.md" }],
        });
        state = appReducer(state, { type: "files/select", sessionId: sid, filename: "local.md" });
        state = appReducer(state, {
            type: "files/previewLoaded",
            sessionId: sid,
            filename: "local.md",
            content: `cached ${i}`,
            contentType: "text/markdown",
            renderMode: "markdown",
        });
    }
    state = {
        ...state,
        files: {
            ...state.files,
            selectedArtifactId: "s-0/global.md",
            filter: { ...(state.files.filter || {}), scope: "allSessions" },
        },
    };

    const controller = new PilotSwarmUiController({
        store: createStore(appReducer, state),
        transport: {
            listSessions: async () => sessions,
            subscribeSession: () => () => {},
            stop: async () => {},
            downloadArtifact: () => { const d = deferred(); pending.push(d); return d.promise; },
        },
    });

    const activeGlobalRead = controller.ensureFilePreview("s-0", "global.md", { force: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(pending.length, 1);

    controller.evictStaleSessionState();
    pending[0].resolve("global file content");
    assert.equal((await activeGlobalRead)?.content, "global file content");
    assert.equal(controller.getState().files.bySessionId["s-0"].previews["global.md"].content, "global file content");
    assert.deepEqual(controller.getState().files.bySessionId["s-1"].previews, {});
});

test("a deleted file (a live null) is forgotten without a change, so the same bytes written again are announced", async () => {
    const { live, transport } = makeLiveTransport();
    const controller = makeController(transport);
    const invalidated = [];
    const offInvalidation = controller.registerArtifactInvalidationListener((sessionId, filename) => invalidated.push(`${sessionId}/${filename}`));
    const heard = [];
    const off = controller.subscribeCanvasArtifacts("s1", (change) => heard.push(change));
    live.emit({ sessionId: "s1", kind: "snapshot", seq: 1, data: { "a.md": "sha-a" } });
    assert.deepEqual(heard, [{ filename: "a.md", sha256: "sha-a" }]);
    assert.deepEqual(invalidated, ["s1/a.md"]);

    // doc.md has a cached preview: its deletion drops it, and no watcher hears a change.
    live.emit({ sessionId: "s1", kind: "patch", seq: 2, data: { "doc.md": null, "a.md": null } });
    assert.equal(heard.length, 1, "a deletion is not a change");
    assert.equal(controller.getState().files.bySessionId.s1.previews["doc.md"], undefined);
    assert.equal(controller.getState().files.bySessionId.s1.previews["other.md"].content, "untouched");
    assert.deepEqual(invalidated, ["s1/a.md", "s1/doc.md", "s1/a.md"]);

    // The same bytes uploaded again under the same name are a change.
    live.emit({ sessionId: "s1", kind: "patch", seq: 3, data: { "a.md": "sha-a" } });
    assert.deepEqual(heard.at(-1), { filename: "a.md", sha256: "sha-a" });
    assert.equal(heard.length, 2);

    // A late listener hears only files that still exist.
    live.emit({ sessionId: "s1", kind: "patch", seq: 4, data: { "a.md": null } });
    const late = [];
    const offLate = controller.subscribeCanvasArtifacts("s1", (change) => late.push(change));
    await Promise.resolve();
    assert.deepEqual(late, []);

    // Owner-only and canvas slot names stay invisible, deleted or not.
    live.emit({ sessionId: "s1", kind: "patch", seq: 5, data: { "canvas.html": null, "base-instructions-0123456789abcdef.md": null } });
    assert.deepEqual(invalidated.slice(-1), ["s1/a.md"]);

    offInvalidation();
    live.emit({ sessionId: "s1", kind: "patch", seq: 6, data: { "z.md": "sha-z" } });
    assert.equal(invalidated.includes("s1/z.md"), false, "an unregistered invalidation listener hears nothing");
    offLate();
    off();
});

test("a reconnect snapshot prunes names deleted while disconnected and announces only files that changed", () => {
    const { live, transport } = makeLiveTransport();
    const controller = makeController(transport);
    const invalidated = [];
    controller.registerArtifactInvalidationListener((sessionId, filename) => invalidated.push(filename));
    const heard = [];
    const off = controller.subscribeCanvasArtifacts("s1", (change) => heard.push(change));
    live.emit({ sessionId: "s1", kind: "snapshot", seq: 7, data: { "a.md": "sha-a1", "b.md": "sha-b1", "doc.md": "sha-d1" } });
    assert.equal(heard.length, 3);
    invalidated.length = 0;

    // The socket dropped and came back: no unavailable reached the controller, so it still knows the three digests.
    // While it was away, a.md is unchanged, b.md was rewritten and doc.md was deleted.
    live.emit({ sessionId: "s1", kind: "snapshot", seq: 1, data: { "a.md": "sha-a1", "b.md": "sha-b2" } });
    assert.deepEqual(heard.slice(3), [{ filename: "b.md", sha256: "sha-b2" }], "only the changed file is announced");
    assert.deepEqual(invalidated.sort(), ["b.md", "doc.md"]);
    assert.equal(live.subscribes, 1, "the subscription was never dropped");

    // doc.md written again with the bytes it had before the deletion: a change.
    live.emit({ sessionId: "s1", kind: "patch", seq: 2, data: { "doc.md": "sha-d1" } });
    assert.deepEqual(heard.at(-1), { filename: "doc.md", sha256: "sha-d1" });
    off();
});

test("a scoped watch hears only its files; a wider watch from the same page replaces its subscription cleanly", async () => {
    const { live, transport } = makeLiveTransport();
    const controller = makeController(transport);
    const page = {};
    const posted = [];
    const watches = createCanvasArtifactWatches({ controller, sessionId: "s1", post: (w, m) => posted.push(m), isCurrent: () => true });
    const changes = () => posted.filter((m) => m.type === "canvas-artifact-change").map((m) => m.filename);

    watches.watch(page, new Set(["a.md"]));
    live.emit({ sessionId: "s1", kind: "snapshot", seq: 1, data: { "a.md": "sha-a", "b.md": "sha-b" } });
    assert.deepEqual(changes(), ["a.md"]);

    // The same or a narrower set changes nothing.
    watches.watch(page, new Set(["a.md"]));
    assert.equal(live.subscribes, 1);

    // Widening replays the known files once through the new subscription; the old one ends without dropping the topic.
    posted.length = 0;
    watches.watch(page, new Set(["b.md"]));
    await Promise.resolve();
    assert.deepEqual(changes().sort(), ["a.md", "b.md"]);
    assert.equal(live.subscribes, 1, "the session's live topic stays subscribed");
    assert.equal(live.unsubscribes, 0);
    assert.equal(watches.size, 1);

    posted.length = 0;
    live.emit({ sessionId: "s1", kind: "patch", seq: 2, data: { "b.md": "sha-b2", "c.md": "sha-c" } });
    assert.deepEqual(changes(), ["b.md"], "c.md is outside the filter");

    // An unscoped watch hears every announced file, and a later scoped watch cannot narrow it.
    posted.length = 0;
    watches.watch(page, null);
    await Promise.resolve();
    assert.deepEqual(changes().sort(), ["a.md", "b.md", "c.md"]);
    watches.watch(page, new Set(["a.md"]));
    posted.length = 0;
    live.emit({ sessionId: "s1", kind: "patch", seq: 3, data: { "c.md": "sha-c2" } });
    assert.deepEqual(changes(), ["c.md"]);

    watches.releaseAll();
    assert.equal(live.unsubscribes, 1, "the last watch released the live topic once");
});

test("a watch names files with filename or filenames; a reserved, owner-only or malformed name refuses the watch", async () => {
    const replies = [];
    const registered = [];
    const controller = {
        transport: { subscribeArtifactUpdates: () => () => {} },
        subscribeCanvasArtifacts: () => () => {},
    };
    const ask = (id, extra) => handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id, op: "watch", ...extra },
        sessionId: "s1", fromLive: true, controller,
        post: (msg) => replies.push(msg),
        onWatch: (filenames) => registered.push(filenames === null ? null : [...filenames].sort()),
    });
    await ask(1, {});
    await ask(2, { filenames: ["b.md", " a.md "] });
    await ask(3, { filename: "c.md" });
    await ask(4, { filename: "c.md", filenames: ["d.md"] });
    assert.deepEqual(registered, [null, ["a.md", "b.md"], ["c.md"], ["c.md", "d.md"]]);
    assert.deepEqual(replies.map((r) => r.ok), [true, true, true, true]);

    for (const [id, extra, code] of [
        [5, { filenames: ["a.md", "canvas.html"] }, "FORBIDDEN"],
        [6, { filename: "base-instructions-0123456789abcdef.md" }, "FORBIDDEN"],
        [7, { filenames: [] }, "INVALID_REQUEST"],
        [8, { filenames: "a.md" }, "INVALID_REQUEST"],
        [9, { filenames: ["../x.md"] }, "INVALID_REQUEST"],
        [10, { filename: 42 }, "INVALID_REQUEST"],
    ]) {
        await ask(id, extra);
        assert.equal(replies.at(-1).ok, false, `watch ${id}`);
        assert.equal(replies.at(-1).code, code, `watch ${id}`);
    }
    assert.equal(registered.length, 4, "a refused filter registers nothing");
    assert.deepEqual(validateCanvasArtifactWatchFilter(undefined), { ok: true, filenames: null });
});

test("a read refused because the session is not readable answers FORBIDDEN; a missing file stays NOT_FOUND", async () => {
    const replies = [];
    const sessionGone = Object.assign(new Error("Session not found."), { code: "NOT_FOUND", status: 404 });
    const controller = (meta) => ({
        transport: {
            downloadArtifact: async () => { throw sessionGone; },
            getArtifactMetadata: meta,
        },
    });
    const read = (id, meta) => handleCanvasArtifactMessage({
        payload: { type: "canvas-artifact", id, op: "read", filename: "doc.md" },
        sessionId: "s1", fromLive: true, controller: controller(meta), post: (msg) => replies.push(msg),
    });
    await read(1, async () => { throw sessionGone; });
    assert.equal(replies.at(-1).code, "FORBIDDEN");
    await read(2, async () => null);
    assert.equal(replies.at(-1).code, "NOT_FOUND");
    await read(3, async () => { throw Object.assign(new Error("Forbidden"), { status: 403 }); });
    assert.equal(replies.at(-1).code, "FORBIDDEN");
    await read(4, async () => { throw new Error("network down"); });
    assert.equal(replies.at(-1).code, "NOT_FOUND", "an unanswered probe keeps the read's own code");
});

// The CanvasArtifact() helper agents paste, from the skill itself, run against a stand-in page.
const SKILL_TEXT = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../sdk/plugins/system/skills/canvas-apps/SKILL.md"), "utf8");
const HELPER_SOURCE = /```js\n(function CanvasArtifact\(\)[\s\S]*?)```/.exec(SKILL_TEXT)[1];

function makeHelperPage() {
    const listeners = [];
    const sent = [];
    const window = { addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); } };
    const parent = { postMessage: (message) => sent.push(message) };
    const CanvasArtifact = new Function("window", "parent", "setTimeout", `${HELPER_SOURCE}\nreturn CanvasArtifact;`)(window, parent, setTimeout);
    const deliver = (data) => { for (const fn of listeners) fn({ data }); };
    const answer = (request, result) => deliver({ type: "canvas-artifact-result", id: request.id, ok: true, result });
    return { CanvasArtifact, sent, deliver, answer };
}

test("two CanvasArtifact() helpers on one page never share a request id or each other's answers", async () => {
    const page = makeHelperPage();
    const one = page.CanvasArtifact();
    const two = page.CanvasArtifact();
    const first = one.readText("a.md");
    const second = two.readText("a.md");
    const [askOne, askTwo] = page.sent;
    assert.notEqual(askOne.id, askTwo.id);
    let firstSettled = false;
    first.then(() => { firstSettled = true; });
    page.answer(askTwo, { filename: "a.md", text: "two", sha256: "s2" });
    assert.equal((await second).text, "two");
    await Promise.resolve();
    assert.equal(firstSettled, false, "the other helper's answer does not settle this one");
    page.answer(askOne, { filename: "a.md", text: "one", sha256: "s1" });
    assert.equal((await first).text, "one");
});

test("readLatest never lets a slow earlier read replace a newer one, and a scoped helper hears only its files", async () => {
    const page = makeHelperPage();
    const art = page.CanvasArtifact();
    const slow = art.readLatest("doc.md");
    const fast = art.readLatest("doc.md");
    const [slowAsk, fastAsk] = page.sent;
    page.answer(fastAsk, { filename: "doc.md", text: "v2", sha256: "s2" });
    assert.equal((await fast).text, "v2");
    page.answer(slowAsk, { filename: "doc.md", text: "v1", sha256: "s1" });
    assert.equal((await slow).text, "v2", "the late answer gives the newest text");

    // A failed newest read is the answer for the older one too.
    const older = art.readLatest("x.md");
    const newest = art.readLatest("x.md");
    const [olderAsk, newestAsk] = page.sent.slice(-2);
    const outcomes = Promise.all([assert.rejects(newest, { code: "NOT_FOUND" }), assert.rejects(older, { code: "NOT_FOUND" })]);
    page.deliver({ type: "canvas-artifact-result", id: newestAsk.id, ok: false, code: "NOT_FOUND", error: "gone" });
    page.answer(olderAsk, { filename: "x.md", text: "stale", sha256: "s" });
    await outcomes;

    // watch(f, filenames) asks the portal for those names and passes on only them.
    const heardScoped = [];
    const heardAll = [];
    const watching = art.watch((m) => heardScoped.push(m.filename), ["doc.md"]);
    assert.deepEqual(page.sent.at(-1), { type: "canvas-artifact", id: page.sent.at(-1).id, op: "watch", filenames: ["doc.md"] });
    page.answer(page.sent.at(-1), { watching: true });
    assert.deepEqual(await watching, { watching: true });
    const other = page.CanvasArtifact();
    other.watch((m) => heardAll.push(m.filename));
    assert.equal("filenames" in page.sent.at(-1), false, "an unscoped watch names no files");
    page.deliver({ type: "canvas-artifact-change", filename: "doc.md", sha256: "s3" });
    page.deliver({ type: "canvas-artifact-change", filename: "notes.md", sha256: "n1" });
    page.deliver({ type: "canvas-artifact-error", code: "UNAVAILABLE", error: "later" });
    assert.deepEqual(heardScoped, ["doc.md", undefined]);
    assert.deepEqual(heardAll, ["doc.md", "notes.md", undefined]);
});

test("two watches on one helper each hear only the files they name; an error reaches both", async () => {
    const page = makeHelperPage();
    const art = page.CanvasArtifact();
    const heardA = [];
    const heardB = [];
    const heardAny = [];
    art.watch((m) => heardA.push(m.filename ?? m.code), ["a.md"]);
    art.watch((m) => heardB.push(m.filename ?? m.code), ["b.md"]);
    art.onChange((m) => heardAny.push(m.filename ?? m.code));
    page.deliver({ type: "canvas-artifact-change", filename: "a.md", sha256: "a1" });
    page.deliver({ type: "canvas-artifact-change", filename: "b.md", sha256: "b1" });
    page.deliver({ type: "canvas-artifact-change", filename: "c.md", sha256: "c1" });
    page.deliver({ type: "canvas-artifact-error", code: "UNAVAILABLE", error: "later" });
    assert.deepEqual(heardA, ["a.md", "UNAVAILABLE"]);
    assert.deepEqual(heardB, ["b.md", "UNAVAILABLE"]);
    assert.deepEqual(heardAny, ["a.md", "b.md", "UNAVAILABLE"], "onChange hears every file the helper's watches name");
});

/** A page running the skill's helper, wired to the real bridge and `controller` (each answer arrives as a later task, like postMessage). */
function makeWiredHelperPage(controller, sessionId = "s1") {
    const listeners = [];
    const frameWindow = { addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); } };
    const deliver = (data) => setImmediate(() => { for (const fn of listeners) fn({ data }); });
    const watches = createCanvasArtifactWatches({ controller, sessionId, post: (_window, message) => deliver(message), isCurrent: () => true });
    const parent = {
        postMessage: (payload) => {
            if (payload?.type !== "canvas-artifact") return;
            void handleCanvasArtifactMessage({
                payload, sessionId, fromLive: true, controller, post: deliver,
                onWatch: (filenames) => watches.watch(frameWindow, filenames),
            });
        },
    };
    const CanvasArtifact = new Function("window", "parent", "setTimeout", `${HELPER_SOURCE}\nreturn CanvasArtifact;`)(frameWindow, parent, setTimeout);
    return { CanvasArtifact, watches };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a second helper whose watch an earlier helper's watch already covers still hears the current digest", async () => {
    for (const firstFilter of [null, ["doc.md"]]) {
        const { live, transport } = makeLiveTransport();
        let doc = "# v1";
        transport.downloadArtifact = async () => doc;
        const controller = makeController(transport);
        const page = makeWiredHelperPage(controller);
        const helperA = page.CanvasArtifact();
        const helperB = page.CanvasArtifact();

        await helperA.watch(() => {}, firstFilter ?? undefined);
        live.emit({ sessionId: "s1", kind: "snapshot", seq: 1, data: { "doc.md": nodeSha("# v1") } });
        const v1 = await helperB.readText("doc.md");
        assert.equal(v1.sha256, nodeSha("# v1"));

        // v2 is written in helper B's gap between its read and its watch: helper A hears it, helper B does not yet.
        doc = "# v2";
        live.emit({ sessionId: "s1", kind: "patch", seq: 2, data: { "doc.md": nodeSha("# v2") } });
        await settle();

        const log = [];
        const watching = helperB.watch((m) => log.push(m), ["doc.md"]).then((result) => { log.push(result); return result; });
        assert.deepEqual(await watching, { watching: true });
        await settle();
        assert.deepEqual(log, [
            { watching: true },
            { type: "canvas-artifact-change", filename: "doc.md", sha256: nodeSha("# v2") },
        ], `first watch ${JSON.stringify(firstFilter)}`);
        assert.equal(live.subscribes, 1, "the session keeps one live subscription");
        assert.equal(controller._canvasArtifactSubscriptions.get("s1").listeners.size, 1, "no second controller listener for the window");
        page.watches.releaseAll();
    }
});

test("follow keeps A when the file changes to B and back to A before B's slow read answers", async () => {
    const page = makeHelperPage();
    const art = page.CanvasArtifact();
    const rendered = [];
    const errors = [];
    const docA = { filename: "doc.md", text: "A", sha256: "sha-a", sizeBytes: 1 };
    const docB = { filename: "doc.md", text: "B", sha256: "sha-b", sizeBytes: 1 };
    const reads = () => page.sent.filter((m) => m.op === "read");

    const first = art.follow("doc.md", (doc) => rendered.push(doc.text), (err) => errors.push(err.code));
    const watchAsk = page.sent.find((m) => m.op === "watch");
    assert.deepEqual(watchAsk.filenames, ["doc.md"]);
    page.answer(watchAsk, { watching: true });
    page.answer(reads()[0], docA);
    assert.equal((await first).text, "A");
    assert.deepEqual(rendered, ["A"]);

    // The shown digest heard again (a replay) reads nothing.
    page.deliver({ type: "canvas-artifact-change", filename: "doc.md", sha256: "sha-a" });
    assert.equal(reads().length, 1);

    // B is written: a read starts and is held. A is written back before it answers: no read, and B is dropped.
    page.deliver({ type: "canvas-artifact-change", filename: "doc.md", sha256: "sha-b" });
    assert.equal(reads().length, 2);
    page.deliver({ type: "canvas-artifact-change", filename: "doc.md", sha256: "sha-a" });
    assert.equal(reads().length, 2, "a change back to the shown digest needs no read");
    page.answer(reads()[1], docB);
    await settle();
    assert.deepEqual(rendered, ["A"], "the slow B read never replaces A");

    // A later real change still renders.
    page.deliver({ type: "canvas-artifact-change", filename: "doc.md", sha256: "sha-c" });
    page.answer(reads()[2], { filename: "doc.md", text: "C", sha256: "sha-c", sizeBytes: 1 });
    await settle();
    assert.deepEqual(rendered, ["A", "C"]);

    // Another file's change and an ended watch: the first is ignored, the second reaches onError.
    page.deliver({ type: "canvas-artifact-change", filename: "other.md", sha256: "o1" });
    page.deliver({ type: "canvas-artifact-error", code: "UNAVAILABLE", error: "later" });
    assert.equal(reads().length, 3);
    assert.deepEqual(errors, ["UNAVAILABLE"]);
});

test("follow reads a digest again after its read failed, and a re-upload heard during a failing read retries it at once", async () => {
    const page = makeHelperPage();
    const art = page.CanvasArtifact();
    const rendered = [];
    const errors = [];
    const doc = (text) => ({ filename: "doc.md", text, sha256: `sha-${text.toLowerCase()}`, sizeBytes: 1 });
    const reads = () => page.sent.filter((m) => m.op === "read");
    const change = (sha256) => page.deliver({ type: "canvas-artifact-change", filename: "doc.md", sha256 });
    const fail = (request) => page.deliver({ type: "canvas-artifact-result", id: request.id, ok: false, code: "NOT_FOUND", error: "gone" });

    const first = art.follow("doc.md", (shown) => rendered.push(shown.text), (err) => errors.push(err.code));
    page.answer(page.sent.find((m) => m.op === "watch"), { watching: true });
    page.answer(reads()[0], doc("A"));
    assert.equal((await first).text, "A");

    // (a) B is announced, and its read fails: the file was deleted just then. A stays.
    change("sha-b");
    assert.equal(reads().length, 2);
    fail(reads()[1]);
    await settle();
    assert.deepEqual(errors, ["NOT_FOUND"]);
    assert.deepEqual(rendered, ["A"]);
    // The same B is uploaded again: the failed read left nothing behind, so B is read and shown.
    change("sha-b");
    assert.equal(reads().length, 3, "the digest of a failed read is read again");
    page.answer(reads()[2], doc("B"));
    await settle();
    assert.deepEqual(rendered, ["A", "B"]);

    // (b) C is announced and its read fails, but C is deleted and uploaded again while that read runs.
    change("sha-c");
    assert.equal(reads().length, 4);
    change("sha-c");
    assert.equal(reads().length, 4, "the digest being read, heard again, waits for that read");
    fail(reads()[3]);
    await settle();
    assert.deepEqual(errors, ["NOT_FOUND", "NOT_FOUND"]);
    assert.equal(reads().length, 5, "the failed read is retried as soon as it fails");
    page.answer(reads()[4], doc("C"));
    await settle();
    assert.deepEqual(rendered, ["A", "B", "C"]);
    // A read that succeeds with the waiting digest reads nothing more.
    change("sha-d");
    change("sha-d");
    page.answer(reads()[5], doc("D"));
    await settle();
    assert.equal(reads().length, 6);
    assert.deepEqual(rendered, ["A", "B", "C", "D"]);

    // D -> E (held, heard twice) -> D: the page stays on D, and E's failing read neither reports nor retries.
    change("sha-e");
    change("sha-e");
    change("sha-d");
    assert.equal(reads().length, 7);
    fail(reads()[6]);
    await settle();
    assert.equal(reads().length, 7, "a dropped read is not retried");
    assert.deepEqual(errors, ["NOT_FOUND", "NOT_FOUND"], "a dropped read reports nothing");
    assert.deepEqual(rendered, ["A", "B", "C", "D"]);
});

// The portal's thumbnail cache, from web-app.js itself, with a URL stand-in that names each object URL by its file and
// download number and records the URLs it frees.
const WEB_APP_TEXT = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../react/src/web-app.js"), "utf8");
const THUMB_CACHE_SOURCE = /\nconst ARTIFACT_THUMB_CACHE = new Map\(\);[\s\S]*?(?=\nfunction ArtifactImageStrip\()/.exec(WEB_APP_TEXT)[0];

function loadThumbCache({ hold = () => false } = {}) {
    const names = new WeakMap();
    const downloads = new Map();
    const revoked = new Set();
    const releases = [];
    const fakeUrl = { createObjectURL: (blob) => `blob:${names.get(blob)}`, revokeObjectURL: (url) => revoked.add(url) };
    const cache = new Function("URL", "React", "Blob", "btoa", "imageMimeFromFilename", "IMAGE_CONTENT_TYPE_RE",
        `${THUMB_CACHE_SOURCE}\nreturn { fetchArtifactObjectUrl, evictArtifactThumbCache, ARTIFACT_THUMB_CACHE };`,
    )(fakeUrl, null, Blob, btoa, () => "image/png", /^image\//i);
    const controller = {
        transport: {
            api: {
                async downloadArtifactResponse(_sessionId, filename) {
                    const n = (downloads.get(filename) || 0) + 1;
                    downloads.set(filename, n);
                    if (hold(filename, n)) await new Promise((resolve) => { releases.push(resolve); });
                    const blob = new Blob([filename], { type: "image/png" });
                    names.set(blob, `${filename}#${n}`);
                    return { ok: true, status: 200, blob: async () => blob };
                },
            },
        },
    };
    const fetchUrl = (filename) => cache.fetchArtifactObjectUrl(controller, "s1", filename);
    const fillCache = async () => { for (let i = 0; i < 60; i += 1) await fetchUrl(`other-${i}.png`); };
    return { ...cache, fetchUrl, fillCache, revoked, release: () => releases.shift()() };
}

test("a thumbnail evicted while it downloads, then invalidated, never frees the newer download's URL", async () => {
    const thumbs = loadThumbCache({ hold: (filename, n) => filename === "slow.png" && n === 1 });
    const first = thumbs.fetchUrl("slow.png");
    await thumbs.fillCache();
    assert.equal(thumbs.ARTIFACT_THUMB_CACHE.has("s1/slow.png"), false, "60 newer files pushed the slow download out");

    thumbs.evictArtifactThumbCache("s1", "slow.png");
    const fresh = await thumbs.fetchUrl("slow.png");
    assert.equal(fresh, "blob:slow.png#2");
    thumbs.release();
    assert.equal(await first, fresh, "the stale download hands out the newer URL");
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(thumbs.revoked.has("blob:slow.png#1"), true, "the stale download's own URL is freed");
    assert.equal(thumbs.revoked.has(fresh), false, "the newer download's URL stays live");
    assert.equal(await thumbs.fetchUrl("slow.png"), fresh, "a cached read again gets the live URL");
});

test("a thumbnail evicted while it downloads, and not invalidated, still frees its own URL when it settles", async () => {
    const thumbs = loadThumbCache({ hold: (filename) => filename === "slow.png" });
    const first = thumbs.fetchUrl("slow.png");
    await thumbs.fillCache();
    thumbs.release();
    assert.equal(await first, "blob:slow.png#1");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...thumbs.revoked], ["blob:slow.png#1"], "only the evicted download's URL is freed");

    // A settled entry pushed out of the cache frees its URL too.
    await thumbs.fetchUrl("one-more.png");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...thumbs.revoked], ["blob:slow.png#1", "blob:other-0.png#1"]);
});
