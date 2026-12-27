import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { EmbeddingClient } from "../dist/src/embedding-client.js";

const originalFetch = globalThis.fetch;
const encoder = new TextEncoder();
const ONE_MIB = 1024 * 1024;

afterEach(() => { globalThis.fetch = originalFetch; });
function makeClient(dim = 4) { return new EmbeddingClient({ url: "https://embed.example/embeddings", model: "test-model", dim }); }
function trackedStream(chunks, state) {
    let index = 0;
    return new ReadableStream({
        pull(controller) {
            if (index >= chunks.length) { controller.close(); return; }
            state.reads += 1;
            controller.enqueue(chunks[index++]);
        },
        cancel() { state.cancelled = true; },
    }, { highWaterMark: 0 });
}

test("returns embeddings for a normal response within the cap", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] }), { status: 200 });
    assert.deepEqual(await makeClient().embed("hello"), [0.1, 0.2, 0.3, 0.4]);
});

test("accepts a response whose byte length equals the cap", async () => {
    const payload = JSON.stringify({ data: [{ embedding: [1, 2, 3, 4] }] });
    const padded = payload + " ".repeat(ONE_MIB - encoder.encode(payload).byteLength);
    globalThis.fetch = async () => new Response(padded, { status: 200, headers: { "content-length": String(ONE_MIB) } });
    assert.deepEqual(await makeClient().embed("hello"), [1, 2, 3, 4]);
});

test("rejects content-length above the cap without reading the body", async () => {
    const state = { reads: 0, cancelled: false };
    globalThis.fetch = async () => new Response(trackedStream([new Uint8Array(64)], state), { status: 200, headers: { "content-length": String(ONE_MIB + 1) } });
    await assert.rejects(() => makeClient().embed("hello"), /response too large: 1048577 bytes exceeds 1048576 byte limit/);
    assert.equal(state.reads, 0);
    assert.equal(state.cancelled, true);
});

test("stops reading and cancels a streamed response that exceeds the cap without content-length", async () => {
    const state = { reads: 0, cancelled: false };
    const chunk = new Uint8Array(300_000).fill(32);
    globalThis.fetch = async () => new Response(trackedStream([chunk, chunk, chunk, chunk, chunk], state), { status: 200 });
    await assert.rejects(() => makeClient().embed("hello"), /response too large: exceeds 1048576 byte limit/);
    assert.equal(state.cancelled, true);
    assert.equal(state.reads, 4);
});

test("keeps streaming when content-length is non-numeric", async () => {
    const body = JSON.stringify({ data: [{ embedding: [1, 2, 3, 4] }] });
    globalThis.fetch = async () => new Response(body, { status: 200, headers: { "content-length": "invalid" } });
    assert.deepEqual(await makeClient().embed("hello"), [1, 2, 3, 4]);
});

test("scales the cap with batch size and embedding dimension", async () => {
    const dim = 2048, count = 10;
    const vec = Array.from({ length: dim }, () => 0);
    const payload = JSON.stringify({ data: Array.from({ length: count }, () => ({ embedding: vec })) });
    const padded = payload + " ".repeat(1_100_000 - encoder.encode(payload).byteLength);
    globalThis.fetch = async () => new Response(padded, { status: 200, headers: { "content-length": "1100000" } });
    const out = await makeClient(dim).embedBatch(Array.from({ length: count }, (_, i) => `t${i}`));
    assert.equal(out.length, count);
    assert.equal(out[0].length, dim);
});

test("reads only a short prefix from oversized error bodies and preserves the status", async () => {
    const state = { reads: 0, cancelled: false };
    const first = encoder.encode("E".repeat(1024)), filler = encoder.encode("X".repeat(2048));
    globalThis.fetch = async () => new Response(trackedStream([first, filler, filler, filler], state), { status: 502, headers: { "content-length": "99999999" } });
    await assert.rejects(() => makeClient().embed("hello"), (err) => { assert.equal(err.message, `embedding endpoint 502: ${"E".repeat(200)}`); return true; });
    assert.equal(state.cancelled, true);
    assert.equal(state.reads, 2);
});
