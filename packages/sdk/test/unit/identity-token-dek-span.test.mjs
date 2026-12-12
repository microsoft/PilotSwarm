/**
 * Identity token regressions: retired data keys and span projection, SDK side.
 *
 * error-and-observability:
 * - A retired data key stays redactable after seal/open return: it is hashed BEFORE it is zeroed.
 * - The span processor and exporter forward only a sanitized projection, never the original span (nor an
 *   object whose prototype chain reaches it), and drop a span they cannot project.
 *
 * Synthetic canaries only; the vault is the test-only in-process fixture.
 * Run (after npm run build): node --test test/unit/identity-token-dek-span.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createFixtureKeyProvider, fixtureVault, resetFixtureVault } from "../support/identity-token-fixture.mjs";

const load = async (m) => {
    try { return await import(`../../dist/${m}.js`); }
    catch (e) { if (e?.code === "ERR_MODULE_NOT_FOUND") assert.fail(`dist/${m}.js is missing`); throw e; }
};
const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJ0MjIiOiJjYW5hcnkifQ.t22-canary-signature";
const BINDING = { purpose: "cache", rootSessionId: "root-22", resource: "example-api", ownerProvider: "entra", ownerSubject: "oid-owner" };
const dekForms = (dek) => [dek.toString("base64"), dek.toString("base64url"), dek.toString("hex")];

function assertRedacted(redact, dek, label) {
    for (const form of dekForms(dek)) {
        const out = redact(`dek=${form};`);
        assert.equal(out.includes(form), false, `${label}: a ${form.length}-char DEK form is not redactable after cleanup`);
    }
}

function assertNotRedacted(redact, key, label) {
    for (const form of dekForms(key)) assert.ok(redact(`k=${form};`).includes(form), `${label}: control`);
}

// ── retired DEK: hash before zeroing ────────────────────────────────────

test("DEK-01 seal: the data key is still redactable after sealIdentityToken returns (hashed before zeroing)", async () => {
    const { sealIdentityToken } = await load("identity-token-crypto");
    const { redactIdentitySecrets } = await load("identity-secret-redaction");
    assertNotRedacted(redactIdentitySecrets, crypto.randomBytes(32), "positive control: a never-registered key");
    resetFixtureVault();
    const deks = [];
    fixtureVault.onDek = (dek) => deks.push(Buffer.from(dek));
    await sealIdentityToken(createFixtureKeyProvider(), BINDING, CANARY);
    resetFixtureVault();
    assert.equal(deks.length, 1, "the DEK was captured");
    assert.notDeepEqual(deks[0], Buffer.alloc(32), "the captured DEK is the real key");
    assertRedacted(redactIdentitySecrets, deks[0], "seal");
});

test("DEK-02 open: an unwrapped data key is still redactable after openIdentityToken returns or fails", async () => {
    const { openIdentityToken, sealIdentityToken } = await load("identity-token-crypto");
    const { redactIdentitySecrets } = await load("identity-secret-redaction");
    const kp = createFixtureKeyProvider();
    const { alg } = await sealIdentityToken(kp, BINDING, "synthetic");
    const dek = crypto.randomBytes(32);
    const { kid, wrapped } = await kp.wrapKey(dek);
    assertNotRedacted(redactIdentitySecrets, dek, "positive control: not registered before open");
    const envelope = { alg, kid, wk: wrapped, iv: crypto.randomBytes(12).toString("base64"), ct: "AAAA", tag: crypto.randomBytes(16).toString("base64") };
    await assert.rejects(openIdentityToken(kp, BINDING, envelope), (e) => e?.code === "IDENTITY_TOKEN_DECRYPT_FAILED");
    resetFixtureVault();
    assertRedacted(redactIdentitySecrets, dek, "open");
});

// ── span projection ──────────────────────────────────────────────────────

function deepFreeze(o) {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
        Object.freeze(o);
        for (const v of Object.values(o)) deepFreeze(v);
    }
    return o;
}

function frozenSpan() {
    const ctx = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1 };
    return deepFreeze({
        name: `call ${CANARY}`,
        kind: 2,
        spanContext: () => ({ ...ctx }),
        parentSpanContext: undefined,
        startTime: [1, 0], endTime: [2, 0], duration: [1, 0], ended: true,
        attributes: { auth: `Bearer ${CANARY}`, ok: "t22-visible" },
        events: [{ name: `e ${CANARY}`, attributes: { t: CANARY }, time: [1, 5] }],
        links: [{ context: { ...ctx }, attributes: { l: CANARY } }],
        status: { code: 2, message: CANARY },
        resource: { attributes: { "service.name": "pilotswarm" }, asyncAttributesPending: false },
        instrumentationScope: { name: "t22" },
        droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0,
        secretField: CANARY,
    });
}

function chainReaches(obj, target) {
    for (let p = obj; p; p = Object.getPrototypeOf(p)) if (p === target) return true;
    return false;
}

function assertProjection(got, original, label) {
    assert.ok(got && typeof got === "object", `${label}: forwarded`);
    assert.notEqual(got, original, `${label}: the original span was forwarded`);
    assert.equal(chainReaches(got, original), false, `${label}: the projection's prototype chain reaches the original`);
    assert.equal(got.secretField, undefined, `${label}: an unknown original field is reachable`);
    const text = JSON.stringify({ name: got.name, attributes: got.attributes, events: got.events, links: got.links, status: got.status });
    assert.equal(text.includes(CANARY), false, `${label}: a canary survived`);
    assert.ok(text.includes("t22-visible"), `${label}: positive control`);
    assert.equal(got.spanContext().traceId, "0af7651916cd43dd8448eb211c80319c", `${label}: spanContext() works`);
    assert.equal(got.resource.attributes["service.name"], "pilotswarm");
}

test("DEK-03 the span processor forwards a sanitized projection, never the original span", async () => {
    const { createRedactingSpanProcessor } = await load("identity-secret-redaction");
    const queued = [];
    const p = createRedactingSpanProcessor({ onStart() {}, onEnd(s) { queued.push(s); }, shutdown: async () => {}, forceFlush: async () => {} });
    const span = frozenSpan();
    p.onEnd(span);
    assert.equal(queued.length, 1);
    assertProjection(queued[0], span, "processor");
});

test("DEK-04 a span the processor cannot project is dropped, not forwarded", async () => {
    const { createRedactingSpanProcessor } = await load("identity-secret-redaction");
    const queued = [];
    const p = createRedactingSpanProcessor({ onStart() {}, onEnd(s) { queued.push(s); }, shutdown: async () => {}, forceFlush: async () => {} });
    const hostile = { name: "x", get attributes() { throw new Error(CANARY); }, spanContext: () => ({ traceId: "1", spanId: "2", traceFlags: 1 }) };
    assert.doesNotThrow(() => p.onEnd(hostile));
    assert.equal(queued.length, 0, "an unprojectable span was forwarded");
    p.onEnd(frozenSpan());
    assert.equal(queued.length, 1, "positive control");
});

test("DEK-05 the span exporter exports projections with no link to the original span", async () => {
    const { createRedactingSpanExporter } = await load("identity-secret-redaction");
    let exported = null;
    const e = createRedactingSpanExporter({ export(spans, cb) { exported = spans; cb({ code: 0 }); } });
    const span = frozenSpan();
    e.export([span], () => {});
    assert.equal(exported.length, 1);
    assertProjection(exported[0], span, "exporter");
});

test("DEK-06 the projection works through real OTel span processors (positive control)", async () => {
    const { createRedactingSpanProcessor, createRedactingSpanExporter } = await load("identity-secret-redaction");
    const { BasicTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [createRedactingSpanProcessor(new SimpleSpanProcessor(createRedactingSpanExporter(memory)))] });
    const span = provider.getTracer("t22").startSpan(`op ${CANARY}`);
    span.setAttribute("auth", `Bearer ${CANARY}`);
    span.setAttribute("ok", "t22-visible");
    span.addEvent("ev", { t: CANARY });
    span.setStatus({ code: 2, message: CANARY });
    span.end();
    await provider.forceFlush();
    const out = memory.getFinishedSpans();
    assert.equal(out.length, 1, "the span reached the exporter");
    const text = JSON.stringify({ name: out[0].name, attributes: out[0].attributes, events: out[0].events, status: out[0].status });
    assert.equal(text.includes(CANARY), false);
    assert.ok(text.includes("t22-visible"));
    assert.equal(out[0].spanContext().traceId, span.spanContext().traceId);
    await provider.shutdown();
});
