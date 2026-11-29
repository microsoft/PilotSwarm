import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { EventEmitter } from "node:events";
import express from "express";
import { createCompressionMiddleware } from "../compression.js";
import { createLivePlane } from "../api/live-plane.js";

function requestRaw(baseUrl, urlPath, { method = "GET", headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlPath, baseUrl);
        const req = http.request(url, { method, headers }, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks),
                });
            });
        });
        req.on("error", reject);
        req.end();
    });
}

async function createTestServer({ cacheMaxBytes = 64 * 1024 * 1024, cacheMaxEntries = 256 } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-comp-test-"));
    const assetsDir = path.join(tmpDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const largeJs = `export const payload = "${"a".repeat(8192)}";\n`;
    const smallJs = `export const x = 1;\n`;
    const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(4096, 0x42)]);
    fs.writeFileSync(path.join(assetsDir, "app-1234.js"), largeJs);
    fs.writeFileSync(path.join(assetsDir, "tiny-1234.js"), smallJs);
    fs.writeFileSync(path.join(assetsDir, "logo-1234.png"), fakePng);
    fs.writeFileSync(path.join(tmpDir, "index.html"), `<!doctype html><html><body>${"<p>hello</p>".repeat(200)}</body></html>`);

    const app = express();
    const middleware = createCompressionMiddleware({
        staticCacheMaxBytes: cacheMaxBytes,
        staticCacheMaxEntries: cacheMaxEntries,
        staticAssetRoot: assetsDir,
    });
    app.use(middleware);

    const largeJson = { ok: true, items: Array.from({ length: 120 }, (_, i) => ({ id: `sess-${i}`, title: `Session number ${i} with descriptive text` })) };
    app.get("/api/v1/large", (_req, res) => {
        res.setHeader("ETag", '"strong-etag-1"');
        res.json(largeJson);
    });
    app.get("/api/v1/small", (_req, res) => {
        res.setHeader("ETag", '"small-etag"');
        res.json({ ok: true });
    });
    app.get("/api/v1/no-transform", (_req, res) => {
        res.setHeader("Cache-Control", "no-transform");
        res.json(largeJson);
    });
    app.get("/api/v1/pre-encoded", (_req, res) => {
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify(largeJson)));
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Type", "application/json");
        res.send(gz);
    });
    app.get("/api/v1/sse", (_req, res) => {
        res.setHeader("Content-Type", "text/event-stream");
        res.end(`data: ${"event-payload-".repeat(200)}\n\n`);
    });
    app.get("/api/v1/empty-204", (_req, res) => {
        res.status(204).end();
    });
    app.get("/api/v1/not-modified-304", (_req, res) => {
        res.status(304).end();
    });
    app.get("/api/v1/binary", (_req, res) => {
        res.setHeader("Content-Type", "application/octet-stream");
        res.send(Buffer.alloc(4096, 0x7a));
    });
    app.use("/assets", express.static(assetsDir, { immutable: true, maxAge: "1y" }));
    app.get("/", (_req, res) => {
        res.setHeader("Cache-Control", "no-store, max-age=0");
        res.sendFile(path.join(tmpDir, "index.html"));
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return {
        baseUrl,
        tmpDir,
        largeJson,
        largeJs,
        middleware,
        async close() {
            await new Promise((done) => server.close(done));
            fs.rmSync(tmpDir, { recursive: true, force: true });
        },
    };
}

test("negotiates brotli and gzip with quality weights and weak ETags", async () => {
    const srv = await createTestServer();
    try {
        // Prefers br over gzip when equal q
        const brRes = await requestRaw(srv.baseUrl, "/api/v1/large", {
            headers: { "accept-encoding": "gzip, deflate, br" },
        });
        assert.equal(brRes.status, 200);
        assert.equal(brRes.headers["content-encoding"], "br");
        assert.match(String(brRes.headers.vary || ""), /accept-encoding/i);
        assert.equal(brRes.headers.etag, 'W/"strong-etag-1"');
        const decodedBr = JSON.parse(zlib.brotliDecompressSync(brRes.body).toString("utf8"));
        assert.deepEqual(decodedBr, srv.largeJson);
        assert.ok(brRes.body.length < JSON.stringify(srv.largeJson).length / 4);

        // Honors q=0 rejection and explicit higher q for gzip
        const gzRes = await requestRaw(srv.baseUrl, "/api/v1/large", {
            headers: { "accept-encoding": "br;q=0, gzip;q=1" },
        });
        assert.equal(gzRes.headers["content-encoding"], "gzip");
        assert.equal(gzRes.headers.etag, 'W/"strong-etag-1"');
        assert.deepEqual(JSON.parse(zlib.gunzipSync(gzRes.body).toString("utf8")), srv.largeJson);

        const qPrefRes = await requestRaw(srv.baseUrl, "/api/v1/large", {
            headers: { "accept-encoding": "gzip;q=1.0, br;q=0.5" },
        });
        assert.equal(qPrefRes.headers["content-encoding"], "gzip");

        // Rejects all when q=0
        const noneRes = await requestRaw(srv.baseUrl, "/api/v1/large", {
            headers: { "accept-encoding": "br;q=0, gzip;q=0" },
        });
        assert.equal(noneRes.headers["content-encoding"], undefined);
        assert.equal(noneRes.headers.etag, '"strong-etag-1"');
        assert.match(String(noneRes.headers.vary || ""), /accept-encoding/i);
        assert.deepEqual(JSON.parse(noneRes.body.toString("utf8")), srv.largeJson);
    } finally {
        await srv.close();
    }
});

test("skips small payloads, HEAD bodies, 204/304, Range, no-transform, pre-encoded, SSE, and binary", async () => {
    const srv = await createTestServer();
    try {
        const small = await requestRaw(srv.baseUrl, "/api/v1/small", { headers: { "accept-encoding": "br, gzip" } });
        assert.equal(small.headers["content-encoding"], undefined);
        assert.equal(small.headers.vary, undefined, "sub-threshold payloads skip compression and Vary");
        assert.equal(small.headers.etag, '"small-etag"');

        const head = await requestRaw(srv.baseUrl, "/api/v1/large", { method: "HEAD", headers: { "accept-encoding": "br, gzip" } });
        assert.equal(head.status, 200);
        assert.equal(head.body.length, 0);
        assert.match(String(head.headers.vary || ""), /accept-encoding/i);

        const noTrans = await requestRaw(srv.baseUrl, "/api/v1/no-transform", { headers: { "accept-encoding": "br, gzip" } });
        assert.equal(noTrans.headers["content-encoding"], undefined);

        const preEnc = await requestRaw(srv.baseUrl, "/api/v1/pre-encoded", { headers: { "accept-encoding": "br, gzip" } });
        assert.equal(preEnc.headers["content-encoding"], "gzip");
        assert.deepEqual(JSON.parse(zlib.gunzipSync(preEnc.body).toString("utf8")), srv.largeJson);

        const sse = await requestRaw(srv.baseUrl, "/api/v1/sse", { headers: { "accept-encoding": "br, gzip" } });
        assert.equal(sse.headers["content-encoding"], undefined);

        const r204 = await requestRaw(srv.baseUrl, "/api/v1/empty-204", { headers: { "accept-encoding": "br, gzip" } });
        assert.equal(r204.status, 204);
        assert.equal(r204.headers["content-encoding"], undefined);

        const r304 = await requestRaw(srv.baseUrl, "/api/v1/not-modified-304", { headers: { "accept-encoding": "br, gzip" } });
        assert.equal(r304.status, 304);
        assert.equal(r304.headers["content-encoding"], undefined);

        const bin = await requestRaw(srv.baseUrl, "/api/v1/binary", { headers: { "accept-encoding": "br, gzip" } });
        assert.equal(bin.headers["content-encoding"], undefined);

        const range = await requestRaw(srv.baseUrl, "/assets/app-1234.js", {
            headers: { "accept-encoding": "br, gzip", range: "bytes=0-127" },
        });
        assert.equal(range.status, 206);
        assert.equal(range.headers["content-encoding"], undefined);
        assert.equal(range.body.length, 128);
    } finally {
        await srv.close();
    }
});

test("compresses static /assets/* with bounded cache and compresses SPA index.html", async () => {
    const srv = await createTestServer({ cacheMaxBytes: 1024, cacheMaxEntries: 2 });
    try {
        const assetBr1 = await requestRaw(srv.baseUrl, "/assets/app-1234.js", {
            headers: { "accept-encoding": "br, gzip" },
        });
        assert.equal(assetBr1.status, 200);
        assert.equal(assetBr1.headers["content-encoding"], "br");
        assert.match(String(assetBr1.headers.vary || ""), /accept-encoding/i);
        assert.equal(zlib.brotliDecompressSync(assetBr1.body).toString("utf8"), srv.largeJs);

        const assetBr2 = await requestRaw(srv.baseUrl, "/assets/app-1234.js", {
            headers: { "accept-encoding": "br" },
        });
        assert.equal(assetBr2.status, 200);
        assert.equal(assetBr2.headers["content-encoding"], "br");
        assert.equal(zlib.brotliDecompressSync(assetBr2.body).toString("utf8"), srv.largeJs);

        const png = await requestRaw(srv.baseUrl, "/assets/logo-1234.png", {
            headers: { "accept-encoding": "br, gzip" },
        });
        assert.equal(png.headers["content-encoding"], undefined);

        const spa = await requestRaw(srv.baseUrl, "/", {
            headers: { "accept-encoding": "gzip" },
        });
        assert.equal(spa.status, 200);
        assert.equal(spa.headers["content-encoding"], "gzip");
        assert.match(zlib.gunzipSync(spa.body).toString("utf8"), /<!doctype html>/i);

        const stats = srv.middleware.getCacheStats?.();
        assert.ok(stats, "middleware exposes bounded cache stats");
        assert.ok(stats.bytes <= 1024, `cache bytes ${stats.bytes} must stay <= 1024`);
        assert.ok(stats.entries <= 2, `cache entries ${stats.entries} must stay <= 2`);
    } finally {
        await srv.close();
    }
});

test("live-plane bridges session.events wakes, connection transitions, and drops stalled probes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const clients = [];
    const wakes = [];
    const states = [];
    let getLiveCalls = 0;

    const plane = createLivePlane({
        connectionString: "postgresql://test",
        schema: "wake_schema",
        onSessionEventWake: (wake) => wakes.push(wake),
        onConnectionStateChange: (connected) => states.push(connected),
        getLive: async () => {
            getLiveCalls += 1;
            return [];
        },
        createClient: () => {
            const client = new EventEmitter();
            client.ended = false;
            client.queries = [];
            client.connect = async () => {};
            client.query = (sql) => {
                client.queries.push(sql);
                if (sql === "SELECT 1" && clients.length === 1) {
                    // Simulate a half-open socket where SELECT 1 never resolves
                    return new Promise(() => {});
                }
                return Promise.resolve();
            };
            client.end = async () => {
                client.ended = true;
            };
            clients.push(client);
            return client;
        },
    });

    await plane.start();
    assert.equal(plane.isConnected(), true);
    assert.deepEqual(states, [true]);

    // Deliver a session.events wake signal
    clients[0].emit("notification", {
        payload: JSON.stringify({
            schema: "wake_schema",
            sessionId: "sess-wake-1",
            topic: "session.events",
            kind: "signal",
            data: { maxSeq: 77 },
        }),
    });
    assert.deepEqual(wakes, [{ sessionId: "sess-wake-1", maxSeq: 77 }]);

    // First 30s probe sends SELECT 1 which stalls; second 30s tick must force-drop and reconnect!
    t.mock.timers.tick(30_000);
    assert.equal(clients[0].queries.filter((q) => q === "SELECT 1").length, 1);
    t.mock.timers.tick(30_000);
    assert.equal(clients[0].ended, true, "stalled probe must force-drop the half-open socket");
    assert.equal(clients[0].queries.filter((q) => q === "SELECT 1").length, 1, "must not queue a second SELECT 1 on stalled client");
    assert.equal(plane.isConnected(), false);
    assert.deepEqual(states, [true, false]);

    // Reconnect timer fires after 1s
    t.mock.timers.tick(1_000);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(clients.length, 2);
    assert.equal(plane.isConnected(), true);
    assert.deepEqual(states, [true, false, true]);
    assert.equal(getLiveCalls, 0, "session.events must not invoke getLive on reconnect");

    await plane.stop();
    assert.equal(plane.isConnected(), false);
});
