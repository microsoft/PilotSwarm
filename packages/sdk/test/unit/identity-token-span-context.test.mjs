/**
 * Identity token span projection regressions, SDK side.
 *
 * - traceState on the active, parent and linked span contexts never reaches the batch queue or the exporter.
 * - The resource and instrumentation scope on a forwarded span are static, allowlisted copies: no arbitrary
 *   resource attribute, no secret in an allowlisted attribute, no unknown scope name, version or schema URL.
 *
 * Synthetic canaries only. Run (after npm run build): node --test test/unit/identity-token-span-context.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

const load = async (m) => {
    try { return await import(`../../dist/${m}.js`); }
    catch (e) { if (e?.code === "ERR_MODULE_NOT_FOUND") assert.fail(`dist/${m}.js is missing`); throw e; }
};
const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJ0MjMiOiJjYW5hcnkifQ.t23-canary-signature";
const PLAIN = "t23-plain-canary";

function fakeTraceState(label) {
    return { serialize: () => `vendor=${label}-${PLAIN},tok=${CANARY}`, get: () => CANARY, set() { return this; }, unset() { return this; } };
}

function fakeResource() {
    const attributes = {
        "service.name": "pilotswarm",
        "service.instance.id": `Bearer ${CANARY}`,
        "custom.secret": PLAIN,
        [`key.${PLAIN}`]: "x",
    };
    return {
        attributes, asyncAttributesPending: false, schemaUrl: `https://schema.example/${PLAIN}`,
        getRawAttributes: () => Object.entries(attributes), merge() { return this; }, waitForAsyncAttributes: async () => {},
    };
}

function hostileSpan() {
    const ctx = (label) => ({ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1, traceState: fakeTraceState(label) });
    return {
        name: "op",
        kind: 1,
        spanContext: () => ctx("active"),
        parentSpanContext: ctx("parent"),
        startTime: [1, 0], endTime: [2, 0], duration: [1, 0], ended: true,
        attributes: { ok: "t23-visible" },
        events: [],
        links: [{ context: ctx("link"), attributes: {} }],
        status: { code: 0 },
        resource: fakeResource(),
        instrumentationScope: { name: `scope-${PLAIN}`, version: `1.0.0-${PLAIN}`, schemaUrl: `https://scope.example/${PLAIN}` },
        instrumentationLibrary: { name: `lib-${PLAIN}`, version: "1.0.0" },
        droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0,
    };
}

// Serialize everything an OTLP exporter reads from a span, including traceState.serialize().
function exportView(span) {
    const ts = (c) => (c?.traceState && typeof c.traceState.serialize === "function" ? c.traceState.serialize() : c?.traceState);
    const ctx = span.spanContext();
    return JSON.stringify({
        active: ts(ctx), parent: ts(span.parentSpanContext), links: (span.links ?? []).map((l) => ts(l.context)),
        resource: { attributes: span.resource?.attributes, raw: span.resource?.getRawAttributes?.(), schemaUrl: span.resource?.schemaUrl },
        scope: span.instrumentationScope, library: span.instrumentationLibrary,
    });
}

function assertClean(got, label) {
    const text = exportView(got);
    assert.equal(text.includes(CANARY), false, `${label}: a token canary survived`);
    assert.equal(text.includes(PLAIN), false, `${label}: a plain canary survived`);
    assert.equal(got.spanContext().traceId, "0af7651916cd43dd8448eb211c80319c", `${label}: positive control (trace id)`);
    assert.equal(got.resource.attributes["service.name"], "pilotswarm", `${label}: positive control (service.name)`);
    assert.equal(got.attributes.ok, "t23-visible", `${label}: positive control (attribute)`);
}

test("SPAN-01 the batch path receives no traceState and only an allowlisted resource and scope", async () => {
    const { createRedactingSpanProcessor } = await load("identity-secret-redaction");
    const queued = [];
    const p = createRedactingSpanProcessor({ onStart() {}, onEnd(s) { queued.push(s); }, shutdown: async () => {}, forceFlush: async () => {} });
    const span = hostileSpan();
    // Positive control: the fixture really carries every canary.
    assert.ok(exportView(span).includes(CANARY) && exportView(span).includes(PLAIN));
    p.onEnd(span);
    assert.equal(queued.length, 1);
    assertClean(queued[0], "processor");
    assert.notEqual(queued[0].resource, span.resource, "processor: the original resource object was forwarded");
});

test("SPAN-02 the exporter receives no traceState and only an allowlisted resource and scope", async () => {
    const { createRedactingSpanExporter } = await load("identity-secret-redaction");
    let exported = null;
    const e = createRedactingSpanExporter({ export(spans, cb) { exported = spans; cb({ code: 0 }); } });
    e.export([hostileSpan()], () => {});
    assert.equal(exported.length, 1);
    assertClean(exported[0], "exporter");
});

test("SPAN-03 spans that share a resource share one sanitized resource (OTLP groups by resource)", async () => {
    const { createRedactingSpanExporter } = await load("identity-secret-redaction");
    let exported = null;
    const e = createRedactingSpanExporter({ export(spans, cb) { exported = spans; cb({ code: 0 }); } });
    const a = hostileSpan();
    const b = { ...hostileSpan(), resource: a.resource, instrumentationScope: a.instrumentationScope };
    e.export([a, b], () => {});
    assert.equal(exported.length, 2);
    assert.equal(exported[0].resource, exported[1].resource, "one sanitized resource per original resource");
});

test("SPAN-04 an allowlisted tracer name and semver version survive (positive control)", async () => {
    const { createRedactingSpanExporter } = await load("identity-secret-redaction");
    let exported = null;
    const e = createRedactingSpanExporter({ export(spans, cb) { exported = spans; cb({ code: 0 }); } });
    e.export([{ ...hostileSpan(), instrumentationScope: { name: "pilotswarm-turns", version: "1.2.3" } }], () => {});
    assert.equal(exported[0].instrumentationScope.name, "pilotswarm-turns");
    assert.equal(exported[0].instrumentationScope.version, "1.2.3");
});

test("SPAN-05 real OTel: traceState, resource and scope canaries never reach the exporter", async () => {
    const { createRedactingSpanProcessor, createRedactingSpanExporter } = await load("identity-secret-redaction");
    const { BasicTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
    const { resourceFromAttributes } = await import("@opentelemetry/resources");
    const api = await import("@opentelemetry/api");
    const { TraceState } = await import("@opentelemetry/core");
    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
        resource: resourceFromAttributes({ "service.name": "pilotswarm", "custom.secret": PLAIN, "service.instance.id": `Bearer ${CANARY}` }),
        spanProcessors: [createRedactingSpanProcessor(new SimpleSpanProcessor(createRedactingSpanExporter(memory)))],
    });
    const state = new TraceState(`vendor=${PLAIN}`);
    const parentCtx = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1, isRemote: true, traceState: state };
    const ctx = api.trace.setSpanContext(api.ROOT_CONTEXT, parentCtx);
    const span = provider.getTracer(`tracer-${PLAIN}`, `9.9.9-${PLAIN}`).startSpan("op", { links: [{ context: parentCtx }] }, ctx);
    span.setAttribute("ok", "t23-visible");
    // Positive control: the live span carries the canaries before the processor runs.
    assert.ok(span.spanContext().traceState?.serialize().includes(PLAIN));
    span.end();
    await provider.forceFlush();
    const out = memory.getFinishedSpans();
    assert.equal(out.length, 1, "the span reached the exporter");
    assertClean(out[0], "real otel");
    await provider.shutdown();
});
