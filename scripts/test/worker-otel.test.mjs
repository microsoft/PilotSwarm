import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { telemetryConfig } from "../otel/config.mjs";
import { createTelemetryShutdown } from "../otel/shutdown.mjs";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const execute = promisify(execFile);
const register = new URL("../otel/register.mjs", import.meta.url).href;
const helper = new URL("../../packages/sdk/dist/runtime-metrics.js", import.meta.url).href;
const endpoint = "http://127.0.0.1:4318";
const offScript = `
import { telemetryEnabled, shutdownTelemetry } from ${JSON.stringify(register)};
import { metrics, trace } from "@opentelemetry/api";
console.log(JSON.stringify({ enabled: telemetryEnabled, spanRecording: trace.getTracer("test").startSpan("test").isRecording() }));
metrics.getMeter("test").createCounter("test.counter").add(1);
await shutdownTelemetry();
`;
const run = (env, code = offScript) => execute(process.execPath, [
    "--import", register, "--input-type=module", "-e", code,
], { env: { PATH: process.env.PATH, ...env }, timeout: 15_000 });

test("no endpoint and SDK disabled leave providers unregistered, including invalid ignored settings", async () => {
    for (const env of [
        {},
        { OTEL_EXPORTER_OTLP_METRICS_HEADERS: "PRIVATE_VALUE" },
        {
            OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
            OTEL_SDK_DISABLED: "true",
            OTEL_METRICS_EXPORTER: "invalid",
            OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY: "PRIVATE_VALUE",
        },
    ]) {
        const { stdout, stderr } = await run(env);
        assert.match(stdout, /"enabled":false/);
        assert.match(stdout, /"spanRecording":false/);
        assert.equal(stderr, "");
    }
});

test("headers are optional; default signals are metrics only", () => {
    const config = telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });
    assert.deepEqual(config.headers, {});
    assert.equal(config.metrics, "otlp");
    assert.equal(config.traces, "none");
    assert.equal(config.interval, 30_000);
    assert.deepEqual(telemetryConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20example",
    }).headers, { authorization: "Bearer example" });
});

test("signal opt-outs leave telemetry off; trace-only is explicit", async () => {
    const { stdout } = await run({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_METRICS_EXPORTER: "none", OTEL_TRACES_EXPORTER: "none" });
    assert.match(stdout, /"enabled":false/);
    const config = telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_METRICS_EXPORTER: "none", OTEL_TRACES_EXPORTER: "otlp" });
    assert.equal(config.traces, "otlp");
});

test("invalid enums and numeric values warn by variable name and retain metrics defaults", async () => {
    for (const invalid of [
        { OTEL_METRICS_EXPORTER: "prometheus" },
        { OTEL_TRACES_EXPORTER: "console" },
        { OTEL_LOGS_EXPORTER: "otlp" },
        { OTEL_METRIC_EXPORT_INTERVAL: "not-a-number" },
        { OTEL_EXPORTER_OTLP_TIMEOUT: "0" },
    ]) {
        const key = Object.keys(invalid)[0];
        const { stdout, stderr } = await run({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, ...invalid });
        assert.match(stdout, /"enabled":true/);
        assert.match(stderr, new RegExp(`\\[otel\\] ${key}:`));
        assert.doesNotMatch(stderr, new RegExp(Object.values(invalid)[0]));
    }
});

test("unsafe shared routing disables telemetry and reports only configuration keys", async () => {
    for (const invalid of [
        { OTEL_EXPORTER_OTLP_ENDPOINT: "file:///not-http" },
        { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1/?private=value" },
        { OTEL_EXPORTER_OTLP_HEADERS: "malformed-header" },
        { OTEL_EXPORTER_OTLP_METRICS_HEADERS: "secret=value" },
    ]) {
        const key = Object.keys(invalid)[0];
        const { stdout, stderr } = await run({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, ...invalid });
        assert.match(stdout, /"enabled":false/);
        assert.match(stderr, new RegExp(`\\[otel\\] ${key}:`));
        assert.doesNotMatch(stderr, /not-http|private=value|malformed-header|secret=value/);
    }
});

test("unsafe signal routing does not suppress independent configuration warnings", async () => {
    const { stdout, stderr } = await run({
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_METRICS_HEADERS: "secret=value",
        OTEL_METRIC_EXPORT_INTERVAL: "not-a-number",
    });

    test("invalid telemetry routing is removed before later dependencies can export", async () => {
        const { stdout } = await run({
            OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
            OTEL_EXPORTER_OTLP_METRICS_HEADERS: "secret=value",
        }, `
            import { telemetryEnabled } from ${JSON.stringify(register)};
            console.log(JSON.stringify({ enabled: telemetryEnabled, endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT }));
        `);
        assert.deepEqual(JSON.parse(stdout.split("\n").at(-2)), { enabled: false });
    });
    assert.match(stdout, /"enabled":false/);
    assert.match(stderr, /\[otel\] OTEL_EXPORTER_OTLP_METRICS_HEADERS:/);
    assert.match(stderr, /\[otel\] OTEL_METRIC_EXPORT_INTERVAL:/);
    assert.doesNotMatch(stderr, /secret=value|not-a-number/);
});

async function collector(t, status = 200) {
    const requests = [];
    const server = http.createServer((request, response) => {
        const chunks = [];
        request.on("data", chunk => chunks.push(chunk));
        request.on("end", () => {
            requests.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
            response.writeHead(status, { "content-type": "application/json" });
            response.end("{}");
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

test("the loopback receiver receives only configured shared headers", async t => {
    const { requests, url } = await collector(t);
    await run({
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_EXPORTER_OTLP_HEADERS: "authorization=Shared%20credential",
        OTEL_METRIC_EXPORT_INTERVAL: "1000000",
    }, `
        import { shutdownTelemetry } from ${JSON.stringify(register)};
        import { metrics } from "@opentelemetry/api";
        metrics.getMeter("test").createCounter("test.counter").add(1);
        await shutdownTelemetry();
    `);
    const metricRequests = requests.filter(request => request.path === "/v1/metrics");
    assert.ok(metricRequests.length > 0);
    assert.ok(metricRequests.every(request => request.headers.authorization === "Shared credential"));
    assert.ok(metricRequests.every(request => request.headers["x-signal-secret"] === undefined));
});

test("shutdown flushes real OTLP metrics without traces, logs, broad instrumentation or private labels", async t => {
    const { requests, url } = await collector(t);
    await run({
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_METRIC_EXPORT_INTERVAL: "1000000",
        OTEL_SERVICE_NAME: "test-worker",
        OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=test,service.instance.id=configured-instance",
        POD_NAME: "test-pod",
    }, `
        import { shutdownTelemetry } from ${JSON.stringify(register)};
        import { createRuntimeMetrics } from ${JSON.stringify(helper)};
        import { trace } from "@opentelemetry/api";
        const metric = createRuntimeMetrics();
        metric.startTurn()({ type: "completed", content: "PRIVATE_PAYLOAD", sessionId: "PRIVATE_ID" },
            { tokensInput: 11, tokensOutput: 7, tokensCacheRead: 3, tokensCacheWrite: 2 });
        metric.toolCall("success");
        metric.startLifecycle("hydration")("completed");
        metric.startInferenceCall({ provider: "private-provider", model: "private-model", operationId: "PRIVATE_OPERATION",
            attempt: 1, purpose: "private-purpose", workflowRunId: "PRIVATE_RUN", nodeExecutionId: "PRIVATE_NODE" })({
            result: "success", usage: { inputTokens: 5, outputTokens: 2 }, httpStatusClass: "2xx",
        });
        const span = trace.getTracer("test").startSpan("private-span", { attributes: { secret: "PRIVATE_PAYLOAD" } });
        if (span.isRecording()) throw new Error("Trace provider must be disabled");
        span.end();
        await Promise.all([shutdownTelemetry(), shutdownTelemetry()]);
    `);
    assert.ok(requests.length > 0, "shutdown must export before the long interval fires");
    assert.ok(requests.every(request => request.path === "/v1/metrics"));
    const text = JSON.stringify(requests);
    assert.doesNotMatch(text, /PRIVATE_PAYLOAD|PRIVATE_ID|PRIVATE_OPERATION|PRIVATE_RUN|PRIVATE_NODE|private-provider|private-model|private-purpose|session_id|owner|tool_name|pilotswarm\.turn\.duration|process\.pid|host\.name/);
    const resourceMetrics = requests.flatMap(request => request.body.resourceMetrics);
    const resource = Object.fromEntries(resourceMetrics[0].resource.attributes.map(({ key, value }) => [key, value.stringValue]));
    assert.equal(resource["service.name"], "test-worker");
    assert.equal(resource["service.instance.id"], "configured-instance");
    const exported = resourceMetrics.flatMap(r => r.scopeMetrics.flatMap(s => s.metrics));
    assert.deepEqual([...new Set(exported.map(m => m.name))].sort(), [
        "pilotswarm.inference.calls", "pilotswarm.lifecycle.operations", "pilotswarm.tokens", "pilotswarm.tool.calls", "pilotswarm.turns",
    ]);
    const tokenMetric = exported.find(m => m.name === "pilotswarm.tokens");
    const counts = Object.fromEntries(tokenMetric.sum.dataPoints.map(p => [
        p.attributes.find(a => a.key === "direction").value.stringValue, Number(p.asDouble ?? p.asInt),
    ]));
    assert.deepEqual(counts, { input: 16, output: 9, cache_read: 3, cache_write: 2 });
});

test("Duroxide snapshots are opt-in cumulative sums on the existing OTLP receiver", async t => {
    const program = `
        import assert from "node:assert/strict";
        import { mkdtemp, rm } from "node:fs/promises";
        import { tmpdir } from "node:os";
        import { join } from "node:path";
        import { createRequire } from "node:module";
        import { metrics } from "@opentelemetry/api";
        import { PilotSwarmWorker, runtimeStorageProviders } from "pilotswarm-sdk";
        import { shutdownTelemetry } from ${JSON.stringify(register)};
        import { createRuntimeMetrics } from ${JSON.stringify(helper)};

        const { Client, Runtime } = createRequire(import.meta.url)("duroxide");
        const start = Runtime.prototype.start;
        Runtime.prototype.start = function () {
            this.registerActivity("MetricProbe", async (_ctx, input) => input);
            this.registerOrchestration("MetricProbe", function* (ctx, input) {
                return yield ctx.scheduleActivity("MetricProbe", input);
            });
            return start.call(this);
        };

        let reads = 0;
        const snapshot = Runtime.prototype.metricsSnapshot;
        Runtime.prototype.metricsSnapshot = function () {
            reads++;
            return snapshot.call(this);
        };
        const store = async () => ({ initialize: async () => {}, close: async () => {} });
        runtimeStorageProviders.postgres.createSessionCatalog = store;
        runtimeStorageProviders.postgres.createFactStore = store;
        const dir = await mkdtemp(join(tmpdir(), "ps-otel-native-"));
        const worker = new PilotSwarmWorker({
            store: "sqlite::memory:", sessionStateDir: join(dir, "sessions"),
            workerNodeId: "PRIVATE_METRICS_NODE", disableManagementAgents: true,
        });
        const otel = metrics.getMeterProvider();
        const sdk = createRuntimeMetrics();
        const counts = [];
        const complete = async suffix => {
            const client = new Client(worker._provider);
            const id = "PRIVATE_METRICS_ORCHESTRATION_" + suffix;
            await client.startOrchestration(id, "MetricProbe", "done");
            assert.equal((await client.waitForOrchestration(id, 5_000)).status, "Completed");
            const sample = snapshot.call(worker.runtime);
            counts.push({ completions: sample.orchCompletions, activitySuccess: sample.activitySuccess });
            sdk.toolCall("success");
        };
        try {
            await worker.start();
            await complete(1);
            await otel.forceFlush();
            sdk.toolCall("success");
            await otel.forceFlush();
            await complete(2);
            await worker.gracefulShutdown();
            await otel.forceFlush();
            await worker.start();
            await complete(3);
            await worker.stop();
            await shutdownTelemetry();
        } finally {
            await worker.stop();
            await rm(dir, { recursive: true, force: true });
        }
        console.log("METRIC_PROBE " + JSON.stringify({ reads, counts }));
    `;

    for (const optIn of [false, true]) {
        await t.test(optIn ? "enabled" : "disabled by default", async sub => {
            const { requests, url } = await collector(sub);
            const { stdout } = await run({
                OTEL_EXPORTER_OTLP_ENDPOINT: url,
                OTEL_METRIC_EXPORT_INTERVAL: "1000000",
                OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
                PILOTSWARM_ORCHESTRATION_CONCURRENCY: "1",
                PILOTSWARM_WORKER_CONCURRENCY: "1",
                ...(optIn ? { PILOTSWARM_OTEL_DUROXIDE_METRICS: "true" } : {}),
            }, program);
            const { reads, counts } = JSON.parse(stdout.match(/^METRIC_PROBE (.*)$/m)[1]);
            const exports = requests.map(({ path, body, headers }) => {
                assert.equal(path, "/v1/metrics");
                assert.equal(headers["content-type"], "application/json");
                return body.resourceMetrics.flatMap(resource => resource.scopeMetrics.flatMap(scope => scope.metrics));
            });
            const sdkSums = exports.map(metrics => metrics.find(metric => metric.name === "pilotswarm.tool.calls").sum);
            assert.deepEqual(sdkSums.map(sum => sum.aggregationTemporality), [1, 1, 1, 1]);
            assert.deepEqual(sdkSums.map(sum => Number(sum.dataPoints[0].asDouble ?? sum.dataPoints[0].asInt)), [1, 1, 1, 1]);
            const native = exports.map(metrics => metrics.filter(metric => metric.name.startsWith("duroxide.")));
            if (!optIn) {
                assert.equal(reads, 0, "the worker must not poll native metrics by default");
                assert.ok(native.every(metrics => metrics.length === 0));
                return;
            }
            assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_METRICS_/);
            for (const name of ["duroxide.orchestration.errors", "duroxide.activity.errors"]) {
                const { sum } = native[0].find(metric => metric.name === name);
                assert.equal(sum.aggregationTemporality, 2, name);
                assert.equal(sum.isMonotonic, true, name);
                const categories = sum.dataPoints.map(point => point.attributes.find(a => a.key === "category")?.value.stringValue);
                assert.deepEqual(categories.sort(), ["application", "configuration", "infrastructure", "poison"], name);
            }
            for (const [name, field] of [
                ["duroxide.orchestration.completions", "completions"],
                ["duroxide.activity.successes", "activitySuccess"],
            ]) {
                assert.ok(counts[1][field] > counts[0][field] && counts[0][field] > 0);
                const sums = native.map(metrics => metrics.find(metric => metric.name === name)?.sum);
                assert.ok(sums.every(Boolean), name);
                assert.ok(sums.every(sum => sum.isMonotonic && sum.aggregationTemporality === 2), name);
                const points = sums.map(sum => {
                    assert.equal(sum.dataPoints.length, 1, "the previous runtime must not keep exporting after its final sample");
                    return sum.dataPoints[0];
                });
                assert.deepEqual(points.map(point => Number(point.asInt)), [
                    counts[0][field], counts[0][field], counts[1][field], counts[2][field],
                ]);
                assert.ok(points.every(point => BigInt(point.startTimeUnixNano) <= BigInt(point.timeUnixNano)));
                assert.ok(points.slice(0, 3).every(point => point.startTimeUnixNano === points[0].startTimeUnixNano));
                const runtimeId = point => point.attributes.find(a => a.key === "duroxide.runtime.id").value.intValue;
                assert.ok(points.slice(0, 3).every(point => runtimeId(point) === runtimeId(points[0])));
                assert.notEqual(runtimeId(points[3]), runtimeId(points[0]), "a native restart must start a distinct counter series");
            }
        });
    }
});

test("Duroxide snapshot failures do not interrupt existing OTLP export", async t => {
    const { requests, url } = await collector(t);
    const bridge = new URL("../../packages/sdk/dist/duroxide-metrics.js", import.meta.url).href;
    const { stderr } = await run({
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_METRIC_EXPORT_INTERVAL: "1000000",
        PILOTSWARM_OTEL_DUROXIDE_METRICS: "true",
    }, `
        import { trackDuroxideRuntime } from ${JSON.stringify(bridge)};
        import { createRuntimeMetrics } from ${JSON.stringify(helper)};
        import { shutdownTelemetry } from ${JSON.stringify(register)};
        trackDuroxideRuntime({ metricsSnapshot() { throw new Error("PRIVATE_SNAPSHOT_ERROR"); } });
        createRuntimeMetrics().toolCall("success");
        await shutdownTelemetry();
    `);
    assert.match(stderr, /\[otel\] Duroxide runtime metrics snapshot failed/);
    assert.doesNotMatch(stderr, /PRIVATE_SNAPSHOT_ERROR/);
    const metrics = requests.flatMap(r => r.body.resourceMetrics).flatMap(r => r.scopeMetrics).flatMap(s => s.metrics);
    assert.deepEqual(metrics.map(metric => metric.name), ["pilotswarm.tool.calls"]);
});

test("explicit trace opt-in exports existing manual spans without library instrumentation", async t => {
    const { requests, url } = await collector(t);
    await run({
        OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_METRICS_EXPORTER: "none", OTEL_TRACES_EXPORTER: "otlp",
    }, `
        import { shutdownTelemetry } from ${JSON.stringify(register)};
        import { trace } from "@opentelemetry/api";
        import { createRuntimeMetrics } from ${JSON.stringify(helper)};
        trace.getTracer("test").startSpan("explicit-test").end();
        createRuntimeMetrics().startInferenceCall({
            provider: "test-provider", model: "test-model", operationId: "operation-1", attempt: 1,
            purpose: "workflow-decision", workflowRunId: "run-1", nodeExecutionId: "node-1",
            endpoint: "PRIVATE_ENDPOINT", requestId: "PRIVATE_REQUEST_ID", token: "PRIVATE_TOKEN",
        })({
            result: "error", errorCode: "unavailable", httpStatusClass: "5xx",
            usage: { inputTokens: 9, outputTokens: 1 }, rawError: "PRIVATE_ERROR", requestBody: "PRIVATE_BODY",
        });
        await shutdownTelemetry();
    `);
    assert.ok(requests.some(request => request.path === "/v1/traces"));
    assert.ok(requests.every(request => request.path === "/v1/traces"));
    const exported = JSON.stringify(requests);
    assert.match(exported, /pilotswarm\.inference\.call/);
    assert.match(exported, /http\.response\.status_class/);
    assert.doesNotMatch(exported, /PRIVATE_ENDPOINT|PRIVATE_REQUEST_ID|PRIVATE_TOKEN|PRIVATE_ERROR|PRIVATE_BODY/);
});

test("shutdown reports a sanitized warning and resolves when a provider flush fails", async () => {
    const warnings = [];
    const shutdown = createTelemetryShutdown(
        [{ shutdown: () => Promise.reject(new Error("private exporter error")) }],
        () => false,
        () => warnings.push("[otel] Telemetry shutdown failed."),
    );
    await shutdown();
    assert.deepEqual(warnings, ["[otel] Telemetry shutdown failed."]);
});

test("a fast trace shutdown failure waits for slower metrics flush before resolving", async () => {
    const metricsFlushed = Promise.withResolvers();
    const traceFailed = Promise.withResolvers();
    const order = [];
    const shutdown = createTelemetryShutdown([
        { shutdown: async () => { await metricsFlushed.promise; order.push("metrics flushed"); } },
        { shutdown: () => {
            order.push("trace failed");
            traceFailed.resolve();
            return Promise.reject(new Error("PRIVATE_TRACE_ERROR"));
        } },
    ]);
    const pending = shutdown();
    assert.equal(shutdown(), pending, "repeated shutdown must share every provider flush");
    let settled = false;
    const outcome = pending.then(() => { settled = true; });
    await traceFailed.promise;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(settled, false, "trace rejection must not complete shutdown before metrics");
    metricsFlushed.resolve();
    await outcome;
    assert.deepEqual(order, ["trace failed", "metrics flushed"]);
});

test("worker signals flush telemetry after drain and exit successfully when telemetry flush fails", async () => {
    const metricsFlushed = Promise.withResolvers();
    const traceFailed = Promise.withResolvers();
    const handlers = {};
    const logs = [];
    const order = [];
    const fakeProcess = { on: (signal, handler) => { handlers[signal] = handler; },
        exit: code => { order.push(`exit ${code}`); }, exitCode: undefined };
    const flush = createTelemetryShutdown([
        { shutdown: async () => { await metricsFlushed.promise; order.push("metrics flushed"); } },
        { shutdown: () => { traceFailed.resolve(); throw new Error("PRIVATE_TRACE_ERROR"); } },
    ], () => false, () => logs.push("[otel] Telemetry shutdown failed."));
    const source = readFileSync(new URL("../../packages/sdk/examples/worker.js", import.meta.url), "utf8");
    const block = source.slice(source.indexOf("async function shutdown(signal)"), source.indexOf("// Block forever"));
    runInNewContext(block, {
        worker: { gracefulShutdown: async () => { order.push("drained"); } },
        shutdownTelemetry: flush, process: fakeProcess,
        console: { log() {}, error: message => logs.push(message) },
    });
    assert.deepEqual(Object.keys(handlers).sort(), ["SIGINT", "SIGTERM"]);
    const signalPromise = handlers.SIGTERM();
    await traceFailed.promise;
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(order, ["drained"]);
    metricsFlushed.resolve();
    await signalPromise;
    assert.deepEqual(order, ["drained", "metrics flushed", "exit 0"]);
    assert.equal(fakeProcess.exitCode, undefined);
    assert.deepEqual(logs, ["[otel] Telemetry shutdown failed."]);
});

test("a failed worker drain still flushes telemetry and keeps the drain failure", async () => {
    const handlers = {};
    const order = [];
    const fakeProcess = { on: (signal, handler) => { handlers[signal] = handler; }, exit: code => { order.push(`exit ${code}`); } };
    const source = readFileSync(new URL("../../packages/sdk/examples/worker.js", import.meta.url), "utf8");
    const block = source.slice(source.indexOf("async function shutdown(signal)"), source.indexOf("// Block forever"));
    runInNewContext(block, {
        worker: { gracefulShutdown: async () => { order.push("drain failed"); throw new Error("test drain failure"); } },
        shutdownTelemetry: async () => { order.push("telemetry flushed"); },
        process: fakeProcess, console: { log() {} },
    });
    await assert.rejects(handlers.SIGTERM(), /test drain failure/);
    assert.deepEqual(order, ["drain failed", "telemetry flushed"]);
});

test("an initialization failure warns, keeps an existing provider and leaves the process running", async () => {
    const code = `
        import { createNoopMeter, metrics } from "@opentelemetry/api";
        const existing = { getMeter: () => createNoopMeter() };
        metrics.setGlobalMeterProvider(existing);
        const telemetry = await import(${JSON.stringify(register)});
        await telemetry.shutdownTelemetry();
        console.log(JSON.stringify({ enabled: telemetry.telemetryEnabled, existing: metrics.getMeterProvider() === existing }));
    `;
    const { stdout, stderr } = await execute(process.execPath, ["--input-type=module", "-e", code], {
        env: { PATH: process.env.PATH, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, timeout: 15_000,
    });
    assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)), { enabled: false, existing: true });
    assert.match(stderr, /\[otel\] Worker telemetry initialization failed; telemetry is disabled\./);
    assert.doesNotMatch(stdout + stderr, /127\.0\.0\.1|Worker telemetry enabled/);
});
