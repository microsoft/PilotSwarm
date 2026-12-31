import { ValueType, type Attributes, type HrTime } from "@opentelemetry/api";
import type { Resource } from "@opentelemetry/resources";
import type { DataPoint, MetricProducer, SumMetricData } from "@opentelemetry/sdk-metrics";
import { performance } from "node:perf_hooks";
import type { Runtime } from "duroxide";

type NativeRuntime = Pick<Runtime, "metricsSnapshot">;
type Snapshot = NonNullable<ReturnType<NativeRuntime["metricsSnapshot"]>>;

const counters: Record<string, readonly [keyof Snapshot, Attributes?][]> = {
    "duroxide.orchestration.starts": [["orchStarts"]],
    "duroxide.orchestration.completions": [["orchCompletions"]],
    "duroxide.orchestration.failures": [["orchFailures"]],
    "duroxide.orchestration.errors": [
        ["orchApplicationErrors", { category: "application" }],
        ["orchInfrastructureErrors", { category: "infrastructure" }],
        ["orchConfigurationErrors", { category: "configuration" }],
        ["orchPoison", { category: "poison" }],
    ],
    "duroxide.orchestration.continued_as_new": [["orchContinueAsNew"]],
    "duroxide.suborchestration.calls": [["suborchestrationCalls"]],
    "duroxide.activity.successes": [["activitySuccess"]],
    "duroxide.activity.errors": [
        ["activityAppErrors", { category: "application" }],
        ["activityInfraErrors", { category: "infrastructure" }],
        ["activityConfigErrors", { category: "configuration" }],
        ["activityPoison", { category: "poison" }],
    ],
    "duroxide.dispatcher.items_fetched": [
        ["orchDispatcherItemsFetched", { dispatcher: "orchestrator" }],
        ["workerDispatcherItemsFetched", { dispatcher: "worker" }],
    ],
    "duroxide.provider.errors": [["providerErrors"]],
};

type Stream = { id: number; startTime: HrTime; warned?: boolean };
type Sample = { stream: Stream; endTime: HrTime; snapshot: Snapshot };

let bridge: { track(runtime: NativeRuntime): void; untrack(runtime: NativeRuntime): void } | undefined;

export function trackDuroxideRuntime(runtime: NativeRuntime): void {
    bridge?.track(runtime);
}

export function untrackDuroxideRuntime(runtime: NativeRuntime): void {
    bridge?.untrack(runtime);
}

function now(): HrTime {
    const millis = performance.timeOrigin + performance.now();
    return [Math.floor(millis / 1_000), Math.floor((millis % 1_000) * 1_000_000)];
}

function warnSnapshot(stream: Stream): void {
    if (stream.warned) return;
    stream.warned = true;
    console.warn("[otel] Duroxide runtime metrics snapshot failed.");
}

function sample(runtime: NativeRuntime, stream: Stream): Sample | undefined {
    try {
        const snapshot = runtime.metricsSnapshot();
        if (snapshot) return { stream, endTime: now(), snapshot };
    } catch {
        warnSnapshot(stream);
    }
}

export async function createDuroxideMetricsBridge(resource: Resource) {
    const { AggregationTemporality, DataPointType } = await import("@opentelemetry/sdk-metrics");
    const active = new Map<NativeRuntime, Stream>();
    const stopped: Sample[] = [];
    let nextId = 0;

    const producer: MetricProducer = {
        async collect() {
            const samples = stopped.splice(0);
            for (const [runtime, stream] of active) {
                const current = sample(runtime, stream);
                if (current) samples.push(current);
            }
            const metrics: SumMetricData[] = [];
            for (const [name, fields] of Object.entries(counters)) {
                const dataPoints: DataPoint<number>[] = [];
                for (const { stream, endTime, snapshot } of samples) {
                    for (const [field, labels] of fields) {
                        const value = snapshot[field];
                        if (!Number.isSafeInteger(value) || value < 0) {
                            warnSnapshot(stream);
                            continue;
                        }
                        dataPoints.push({
                            startTime: stream.startTime,
                            endTime,
                            attributes: { "duroxide.runtime.id": stream.id, ...labels },
                            value,
                        });
                    }
                }
                if (dataPoints.length) {
                    // Native snapshots already hold cumulative totals. Do not aggregate them again.
                    metrics.push({
                        descriptor: { name, description: "", unit: "1", valueType: ValueType.INT },
                        dataPointType: DataPointType.SUM,
                        aggregationTemporality: AggregationTemporality.CUMULATIVE,
                        isMonotonic: true,
                        dataPoints,
                    });
                }
            }
            return {
                resourceMetrics: { resource, scopeMetrics: metrics.length ? [{ scope: { name: "duroxide-runtime" }, metrics }] : [] },
                errors: [],
            };
        },
    };

    return {
        producer,
        activate() {
            bridge = {
                track(runtime) {
                    if (!active.has(runtime)) active.set(runtime, { id: ++nextId, startTime: now() });
                },
                untrack(runtime) {
                    const stream = active.get(runtime);
                    if (!stream) return;
                    active.delete(runtime);
                    // After native shutdown the snapshot is unavailable. Keep the last sample for the next export.
                    const last = sample(runtime, stream);
                    if (last) stopped.push(last);
                },
            };
        },
        close() {
            bridge = undefined;
            active.clear();
            stopped.length = 0;
        },
    };
}
