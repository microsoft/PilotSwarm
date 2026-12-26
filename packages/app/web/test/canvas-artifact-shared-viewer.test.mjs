// canvas-artifact end to end, with no part of the path faked except the database: a session owner writes an artifact
// and a person the session is shared with reads and watches it from a canvas page.
//
// Real: the dev auth provider, PortalRuntime's authorization, the /api/v1 artifact routes, the NodeSdkTransport and
// its FilesystemArtifactStore, the live-plane relay, the WebSocket server (api/ws.js), and on the viewer's side
// ApiClient, HttpApiTransport, the portal controller and the canvas-artifact bridge. Stand-ins: the session catalog's
// access row, and cms_publish_live / getLive (an in-memory RFC 7386 map with the same NOTIFY payload).
//
//   Alice (owner) writes v1 -> Bob (session:read) reads it and watches -> Alice writes v2 -> Bob hears and reloads
//   Bob's socket drops (1006) while Alice writes v3 -> Bob reconnects without a new watch and hears v3
//   Alice deletes the file -> Bob's portal forgets it -> Alice writes v3 again -> Bob hears it again
//   Carol (no access) reads FORBIDDEN, and her watch ends UNAVAILABLE
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";

const SESSION = "5e55a1a0-1111-4222-8333-444455556666";
const SCHEMA = "canvas_artifact_shared_viewer";
const sha = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

const savedEnv = { ...process.env };
for (const key of Object.keys(process.env)) {
    if (/^(PORTAL_|AUTHZ_|SESSIONS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|PG[A-Z]*$|AZURE_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, { PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true", AUTHZ_ENFORCE_OWNERSHIP: "true" });

const { PortalRuntime } = await import("../runtime.js");
const { createApiRouter } = await import("../api/router.js");
const { attachWebSockets } = await import("../api/ws.js");
const { createLivePlane } = await import("../api/live-plane.js");
const { authenticateRequest } = await import("../auth.js");
const { FilesystemArtifactStore } = await import("pilotswarm-sdk");
const { HttpApiTransport, WS_PATH, jsonMergePatch } = await import("pilotswarm-sdk/api");
const { PilotSwarmUiController, appReducer, createInitialState, createStore } = await import("../../ui/core/src/index.js");
const { handleCanvasArtifactMessage, createCanvasArtifactWatches } = await import("../../ui/react/src/canvas-artifact-bridge.js");

let dir;
let server;
let plane;
let base;
let liveCatalog;
const serverSockets = [];
const clients = [];

/** The session catalog's part: Alice's private session, shared read-only with Bob; Carol has no grant. */
function createCatalog() {
    const rows = new Map();
    let listener = null;
    const catalog = {
        async publishLive(sessionId, topic, input, updatedBy, maxBytes = 262_144) {
            const key = `${sessionId}\u0000${topic}`;
            const current = rows.get(key);
            const payload = jsonMergePatch(current?.payload || {}, input.patch);
            const sizeBytes = Buffer.byteLength(JSON.stringify(payload));
            if (sizeBytes > maxBytes) {
                return { refused: true, currentSizeBytes: current ? Buffer.byteLength(JSON.stringify(current.payload)) : null };
            }
            const seq = (current?.seq || 0) + 1;
            rows.set(key, { seq, payload, updatedBy, updatedAt: new Date().toISOString() });
            // cms_publish_live's NOTIFY: the patch itself, as sent.
            listener?.emit("notification", {
                channel: "pilotswarm_live",
                payload: JSON.stringify({ schema: SCHEMA, sessionId, topic, seq, kind: "patch", data: input.patch }),
            });
            return { seq, sizeBytes, payload };
        },
    };
    return {
        catalog,
        attachListener(client) { listener = client; },
        mgmt: {
            _sharedClientStorage: () => ({ catalog }),
            getSessionAccess: async (sessionId, viewer) => (sessionId !== SESSION ? null : {
                // An identity-compatible transport: this is an ordinary (default identity) session.
                identityMode: "default",
                rootSessionId: SESSION,
                isSystem: false,
                visibility: "private",
                owner: { provider: "dev", subject: "alice", displayName: "Alice" },
                viewerIsOwner: viewer?.subject === "alice",
                viewerShareAccess: viewer?.subject === "bob" ? "read" : null,
            }),
            getSessionIdentities: async (ids) => new Map(ids.map((id) => [id, { mode: "default", provider: null, subject: null, rootSessionId: id }])),
            getLive: async (sessionId, topics) => [...rows.entries()]
                .filter(([key]) => key.startsWith(`${sessionId}\u0000`))
                .map(([key, row]) => ({ topic: key.split("\u0000")[1], seq: row.seq, payload: row.payload, updatedBy: row.updatedBy, updatedAt: row.updatedAt }))
                .filter((row) => !topics || topics.includes(row.topic)),
            recordAuthzAudit: async () => {},
            recordUserRole: async () => {},
        },
    };
}

before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-canvas-artifact-shared-"));
    const store = createCatalog();
    liveCatalog = store.catalog;
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    // No embedded workers or database: everything the artifact path needs is set below.
    runtime.start = async function start() { this.started = true; };
    runtime.transport.artifactStore = new FilesystemArtifactStore(path.join(dir, "artifacts"));
    runtime.transport.mgmt = store.mgmt;
    runtime.canvasPlane = { available: false };
    plane = createLivePlane({
        connection: { host: "in-memory" },
        schema: SCHEMA,
        getLive: (sessionId, topics) => runtime.getLive(sessionId, topics),
        createClient: () => {
            const client = new EventEmitter();
            client.connect = async () => {};
            client.query = async () => {};
            client.end = async () => {};
            store.attachListener(client);
            return client;
        },
    });
    await plane.start();
    runtime.livePlane = plane;

    const app = express();
    app.use(express.json({ limit: "4mb" }));
    // server.js's requireAuth, as is.
    const requireAuth = async (req, res, next) => {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
            res.status(auth.status).json({ ok: false, error: auth.error || "Unauthorized" });
            return;
        }
        req.auth = auth;
        runtime.noteSignInRole?.(auth);
        next();
    };
    app.use("/api/v1", createApiRouter({ runtime, requireAuth }));
    server = http.createServer(app);
    const [wss] = attachWebSockets(server, runtime, [{ path: WS_PATH }]);
    wss.on("connection", (ws, req) => {
        const offered = String(req.headers["sec-websocket-protocol"] || "").split(",").map((part) => part.trim());
        serverSockets.push({ persona: decodeURIComponent(offered[1] || "").replace(/^dev:/, ""), ws });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    for (const client of clients) await client.transport.stop().catch(() => {});
    for (const { ws } of serverSockets) ws.terminate();
    await plane?.stop();
    server?.closeAllConnections?.();
    await new Promise((resolve) => server ? server.close(resolve) : resolve());
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
});

/** One signed-in portal: its transport, its controller, and a canvas page that watches through the bridge. */
function signIn(persona) {
    const transport = new HttpApiTransport({ apiUrl: base, getAccessToken: async () => `dev:${persona}` });
    let state = createInitialState();
    state = appReducer(state, { type: "sessions/loaded", sessions: [{ sessionId: SESSION, title: "Shared report", status: "running" }] });
    const controller = new PilotSwarmUiController({ store: createStore(appReducer, state), transport });
    const page = { posted: [], watchCalls: 0 };
    const watches = createCanvasArtifactWatches({ controller, sessionId: SESSION, post: (_window, message) => page.posted.push(message), isCurrent: () => true });
    let nextId = 0;
    const ask = (payload) => new Promise((resolve) => {
        const id = ++nextId;
        void handleCanvasArtifactMessage({
            payload: { type: "canvas-artifact", id, ...payload },
            sessionId: SESSION,
            fromLive: true,
            controller,
            post: resolve,
            onWatch: (filenames) => { page.watchCalls += 1; watches.watch(page, filenames); },
        });
    });
    const client = {
        transport,
        controller,
        page,
        watches,
        read: (filename) => ask({ op: "read", filename }),
        watch: (extra = {}) => ask({ op: "watch", ...extra }),
        changes: () => page.posted.filter((message) => message.type === "canvas-artifact-change"),
        errors: () => page.posted.filter((message) => message.type === "canvas-artifact-error"),
    };
    clients.push(client);
    return client;
}

async function waitFor(check, label, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

const write = (client, text) => client.transport.uploadArtifactContent(SESSION, "report.md", text, "text/markdown");
const heard = (client, text) => waitFor(() => client.changes().some((change) => change.filename === "report.md" && change.sha256 === sha(text)), `the change to ${JSON.stringify(text)}`);

test("a shared viewer reads and watches the owner's artifact through reconnects, deletion and an identical re-upload", async () => {
    const alice = signIn("alice");
    const bob = signIn("bob");
    const bobInvalidated = [];
    bob.controller.registerArtifactInvalidationListener((sessionId, filename) => bobInvalidated.push(`${sessionId}/${filename}`));

    await write(alice, "# Report v1\n");
    const v1 = await bob.read("report.md");
    assert.equal(v1.ok, true, JSON.stringify(v1));
    assert.deepEqual(v1.result, { filename: "report.md", text: "# Report v1\n", sha256: sha("# Report v1\n"), sizeBytes: 12 });

    // An unrelated file is announced too, but a scoped watch never passes it on.
    await alice.transport.uploadArtifactContent(SESSION, "notes.md", "private scratch", "text/markdown");
    const watching = await bob.watch({ filenames: ["report.md"] });
    assert.deepEqual(watching.result, { watching: true });
    await heard(bob, "# Report v1\n");

    // The owner overwrites: the live push reaches the viewer, who reads the new text.
    await write(alice, "# Report v2\n");
    await heard(bob, "# Report v2\n");
    assert.equal((await bob.read("report.md")).result.text, "# Report v2\n");

    // Bob's socket drops abnormally (1006). Alice writes v3 while he is away: no push can reach him.
    const bobSockets = () => serverSockets.filter((socket) => socket.persona === "bob");
    assert.equal(bobSockets().length, 1);
    bobSockets()[0].ws.terminate();
    await waitFor(() => bob.transport.api.socket === null, "Bob's client to see the close");
    await write(alice, "# Report v3\n");
    // The client reconnects on its own and resubscribes; the reconnect snapshot carries v3. The page never watched again.
    await heard(bob, "# Report v3\n");
    assert.equal(bobSockets().length, 2, "the client reconnected");
    assert.equal(bob.page.watchCalls, 1, "the page did not call watch again");
    assert.deepEqual(bob.errors(), [], "a recoverable drop is not an error for the page");
    assert.equal((await bob.read("report.md")).result.text, "# Report v3\n");
    assert.deepEqual(bob.changes().map((change) => change.filename), ["report.md", "report.md", "report.md"],
        "each version was heard once, and notes.md never");

    // The owner deletes the file: the null member removes it from the live map, and Bob's portal forgets its digest.
    bobInvalidated.length = 0;
    assert.equal(await alice.transport.deleteArtifact(SESSION, "report.md"), true);
    await waitFor(() => bobInvalidated.includes(`${SESSION}/report.md`), "Bob's portal to forget report.md");
    assert.equal(bob.changes().length, 3, "a deletion is not a change");
    assert.equal((await bob.read("report.md")).code, "NOT_FOUND");

    // The same bytes uploaded again are a change for Bob.
    await write(alice, "# Report v3\n");
    await waitFor(() => bob.changes().length === 4, "the re-upload to be heard");
    assert.deepEqual(bob.changes().at(-1), { type: "canvas-artifact-change", filename: "report.md", sha256: sha("# Report v3\n") });
    assert.deepEqual(bob.errors(), []);
});

test("a copy refused for its expected digest leaves the destination as it was and announces nothing", async () => {
    const alice = signIn("alice");
    const bob = signIn("bob");
    await alice.transport.uploadArtifactContent(SESSION, "published.md", "# Published v1\n", "text/markdown");
    await alice.transport.uploadArtifactContent(SESSION, "draft.md", "# Draft v2\n", "text/markdown");
    assert.deepEqual((await bob.watch({ filenames: ["published.md"] })).result, { watching: true });
    await waitFor(() => bob.changes().some((change) => change.filename === "published.md"), "Bob to hear published.md");
    const announced = [];
    const publishLive = liveCatalog.publishLive;
    liveCatalog.publishLive = async (...args) => { announced.push(args[2]?.patch); return publishLive(...args); };
    try {
        await assert.rejects(
            alice.transport.copyArtifact(SESSION, "draft.md", SESSION, "published.md", { expectedSha256: sha("# Draft v1\n") }),
            (error) => error.code === "SHA_MISMATCH" && error.status === 409 && /Nothing was copied/.test(error.message),
        );
        assert.equal((await bob.read("published.md")).result.text, "# Published v1\n", "the destination keeps its bytes");
        assert.deepEqual(announced, [], "a refused copy is never announced");
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(bob.changes().map((change) => change.sha256), [sha("# Published v1\n")], "Bob hears nothing new");

        // The right digest copies, and Bob hears the copy.
        const copied = await alice.transport.copyArtifact(SESSION, "draft.md", SESSION, "published.md", { expectedSha256: sha("# Draft v2\n") });
        assert.equal(copied.sha256, sha("# Draft v2\n"));
        await waitFor(() => bob.changes().some((change) => change.sha256 === sha("# Draft v2\n")), "Bob to hear the copy");
        assert.deepEqual(announced, [{ "published.md": sha("# Draft v2\n") }]);
    } finally {
        liveCatalog.publishLive = publishLive;
    }
});

test("a padded or blank expectedSha256 over HTTP is refused exactly: the destination stays and nothing is announced", async () => {
    const alice = signIn("alice");
    await alice.transport.uploadArtifactContent(SESSION, "kept.md", "# Kept\n", "text/markdown");
    await alice.transport.uploadArtifactContent(SESSION, "source.md", "# Source\n", "text/markdown");
    const valid = sha("# Source\n");
    const announced = [];
    const publishLive = liveCatalog.publishLive;
    liveCatalog.publishLive = async (...args) => { announced.push(args[2]?.patch); return publishLive(...args); };
    try {
        for (const expectedSha256 of [`${valid} `, "   ", ""]) {
            await assert.rejects(
                alice.transport.copyArtifact(SESSION, "source.md", SESSION, "kept.md", { expectedSha256 }),
                (error) => error.code === "SHA_MISMATCH" && error.status === 409 && /Nothing was copied/.test(error.message),
                JSON.stringify(expectedSha256),
            );
            assert.equal(await alice.transport.downloadArtifact(SESSION, "kept.md"), "# Kept\n", "the destination keeps its bytes");
            assert.deepEqual(announced, [], "a refused copy is never announced");
        }
    } finally {
        liveCatalog.publishLive = publishLive;
    }
});

test("a person the session is not shared with reads FORBIDDEN and the watch ends UNAVAILABLE", async () => {
    const carol = signIn("carol");
    const denied = await carol.read("report.md");
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "FORBIDDEN");
    assert.doesNotMatch(denied.error, /Report/);

    const watching = await carol.watch();
    assert.equal(watching.ok, true, "the watch is registered before the server answers");
    await waitFor(() => carol.errors().length === 1, "Carol's watch to end");
    assert.equal(carol.errors()[0].code, "UNAVAILABLE");
    assert.deepEqual(carol.changes(), []);
    assert.equal(carol.watches.size, 0, "the watch ended");
});
