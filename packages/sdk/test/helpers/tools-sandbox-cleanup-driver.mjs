/**
 * Test helper that drives `ToolsSandboxCleanupProcessor.processOnce()` passes
 * on a started `PilotSwarmWorker` without relying on any per-Worker background
 * cleanup timer.
 */
import { randomUUID } from "node:crypto";
import { Client } from "duroxide";
import { ToolsSandboxCleanupProcessor } from "../../dist/index.js";
import { askForEndOfProgram } from "../../dist/tools-sandbox-cleanup.js";

const DEFAULT_STOP_WAIT_MS = 5_000;

/**
 * Start a non-overlapping cleanup pass driver for `worker`.
 *
 * Each tick passes a fresh `ownerToken` and an `AbortSignal` to `processOnce`.
 * `stop()` cancels any pending timer, aborts the active pass via its signal,
 * and awaits the in-flight pass up to `stopWaitMs` (default 5 s) before resolving.
 *
 * @param {object} worker - Started `PilotSwarmWorker` instance.
 * @param {{
 *   everyMs?: number,
 *   stopWaitMs?: number,
 *   onError?: (err: unknown) => void,
 *   onPoisonItem?: (item: any, err: { code: string, message: string }) => void,
 * }} [opts]
 * @returns {{ processor: ToolsSandboxCleanupProcessor, stop: () => Promise<void> }}
 */
export function startCleanupDriver(worker, opts = {}) {
    const rawEveryMs = opts?.everyMs ?? 100;
    if (typeof rawEveryMs !== "number" || !Number.isFinite(rawEveryMs) || rawEveryMs <= 0) {
        throw new RangeError(`startCleanupDriver: everyMs must be a positive finite number, got ${String(rawEveryMs)}`);
    }
    const intervalMs = Math.max(10, Math.round(rawEveryMs));
    const rawStopWaitMs = opts?.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
    const stopWaitMs = typeof rawStopWaitMs === "number" && Number.isFinite(rawStopWaitMs) && rawStopWaitMs > 0
        ? Math.max(20, Math.round(rawStopWaitMs))
        : DEFAULT_STOP_WAIT_MS;

    const catalog = worker?.catalog ?? worker?._catalog;
    if (!catalog || typeof catalog.claimToolsSandboxCleanupBatch !== "function") {
        throw new Error("startCleanupDriver: worker must be started with a catalog supporting ToolsSandbox cleanup.");
    }
    const registry = worker?.toolsSandboxRegistry ?? worker?._toolsSandboxProviders;
    if (!registry || typeof registry.listProviders !== "function" || typeof registry.get !== "function") {
        throw new Error("startCleanupDriver: worker is missing toolsSandboxRegistry.");
    }

    const nodeId = typeof worker?.config?.workerNodeId === "string" && worker.config.workerNodeId.length > 0
        ? worker.config.workerNodeId
        : "test-worker";

    const handleError = opts?.onError ?? ((err) => {
        console.warn(`[ToolsSandboxCleanupDriver] cleanup pass error: ${String(err?.message ?? err)}`);
    });
    const handlePoisonItem = opts?.onPoisonItem ?? ((item, err) => {
        console.warn(
            `[ToolsSandboxCleanupDriver] cleanup item ${item.cleanupId} (${item.scope}, sandbox=${item.sandboxId}) ` +
            `failed ${item.attempts} times: [${err.code}] ${err.message}`,
        );
    });

    let stopped = false;
    let timer = null;
    let inFlight = null;
    let currentAbort = null;

    const processor = new ToolsSandboxCleanupProcessor({
        catalog,
        getProvider: (id) => registry.get(id),
        listLocalProviderIds: () => registry
            .listProviders()
            .map((p) => p.id)
            .filter((id) => id && id !== "null"),
        getWorkspaceProvider: () => worker._workspaceProvider ?? null,
        endOfProgram: worker.provider ? askForEndOfProgram(new Client(worker.provider)) : undefined,
        onSessionReleased: typeof worker._handleToolsSandboxSessionReleased === "function"
            ? (item) => worker._handleToolsSandboxSessionReleased(item)
            : undefined,
        onPoisonItem: (item, err) => {
            if (!stopped) {
                handlePoisonItem(item, err);
            }
        },
        onError: (err) => {
            if (!stopped) {
                handleError(err);
            }
        },
    });

    const schedule = () => {
        if (stopped) return;
        timer = setTimeout(() => {
            timer = null;
            runTick();
        }, intervalMs);
        timer.unref?.();
    };

    const runTick = () => {
        if (stopped || inFlight) return;
        const abort = new AbortController();
        currentAbort = abort;
        const ownerToken = `driver:${nodeId}:${randomUUID()}`;
        const tickPromise = Promise.resolve()
            .then(() => {
                if (stopped || abort.signal.aborted) return;
                return processor.processOnce({ signal: abort.signal, ownerToken });
            })
            .catch((err) => {
                if (!stopped && !abort.signal.aborted) {
                    handleError(err);
                }
            })
            .finally(() => {
                if (inFlight === tickPromise) {
                    inFlight = null;
                }
                if (currentAbort === abort) {
                    currentAbort = null;
                }
                schedule();
            });
        inFlight = tickPromise;
    };

    const awaitInFlight = async () => {
        const pending = inFlight;
        if (!pending) return;
        let stopTimer = null;
        await Promise.race([
            pending.catch(() => {}),
            new Promise((resolve) => {
                stopTimer = setTimeout(resolve, stopWaitMs);
            }),
        ]);
        if (stopTimer !== null) {
            clearTimeout(stopTimer);
            stopTimer = null;
        }
        if (inFlight === pending) {
            inFlight = null;
        }
    };

    runTick();

    return {
        processor,
        async stop() {
            if (stopped) {
                await awaitInFlight();
                return;
            }
            stopped = true;
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            if (currentAbort && !currentAbort.signal.aborted) {
                currentAbort.abort(new Error("ToolsSandbox cleanup driver stopped."));
            }
            await awaitInFlight();
        },
    };
}
