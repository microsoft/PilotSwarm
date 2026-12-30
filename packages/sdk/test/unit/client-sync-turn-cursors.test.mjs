/** Pre-send turn cursor sync tests for PilotSwarmClient (issue #435); no database or provider required. */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { PilotSwarmClient, PilotSwarmSession } from "../../dist/client.js";

const require = createRequire(import.meta.url);
const { SqliteProvider, Client: DuroxideClient } = require("duroxide");

function createHarness(opts = {}) {
    const sessionId = opts.sessionId ?? "sess-435";
    const orchestrationId = `session-${sessionId}`;
    const isNew = opts.isNew === true;

    let durable = isNew
        ? {
            status: "NotFound",
            customStatusVersion: 0,
            customStatus: undefined,
            latestResponse: null,
        }
        : {
            status: "Running",
            customStatusVersion: 9,
            customStatus: JSON.stringify({ status: "idle", iteration: 4, responseVersion: 4 }),
            latestResponse: {
                schemaVersion: 1,
                version: 4,
                emittedAt: 1,
                iteration: 4,
                type: "completed",
                content: "earlier reply",
            },
        };

    const listeners = new Set();
    const notify = () => {
        for (const fn of [...listeners]) fn();
    };

    const statusCalls = [];
    const starts = [];
    const enqueued = [];
    const row = isNew
        ? { sessionId, state: "pending", parentSessionId: null }
        : { sessionId, state: "idle", orchestrationId, parentSessionId: null };

    const client = new PilotSwarmClient({});
    client._catalog = {
        getSession: async (id) => (id === sessionId ? { ...row } : null),
        getSessionIdentity: async (id) => (id === sessionId ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" } : null),
        getSessionCreationConfig: async () => null,
        updateSession: async (_id, changes) => {
            Object.assign(row, changes);
        },
        requireSessionSandboxBinding: async (id) => ({ sessionId: id, lifetimeId: `lt-${id}`, kind: "null", sandboxId: null, membershipState: "active" }),
    };

    const getStatusImpl = opts.getStatus ?? (async () => ({
        status: durable.status,
        customStatusVersion: durable.customStatusVersion,
        ...(durable.customStatus !== undefined ? { customStatus: durable.customStatus } : {}),
    }));

    client.duroxideClient = {
        getInstanceInfo: opts.getInstanceInfo ?? (async () => {
            if (durable.status === "NotFound") {
                throw new Error(`get_instance_info: Instance ${orchestrationId} not found`);
            }
            return { status: durable.status };
        }),
        getStatus: async (id) => {
            statusCalls.push(id);
            return getStatusImpl(id, statusCalls.length, durable);
        },
        startOrchestrationVersioned: async (id, name, input, version) => {
            starts.push({ id, name, input, version });
            if (durable.status === "NotFound") {
                durable = {
                    status: "Running",
                    customStatusVersion: 0,
                    customStatus: undefined,
                    latestResponse: null,
                };
            }
        },
        enqueueEvent: async (id, queue, payload) => {
            enqueued.push({ id, queue, payload: JSON.parse(payload) });
            const nextVersion = isNew ? 1 : 10;
            const nextIteration = isNew ? 0 : 5;
            const nextResponseVersion = isNew ? 1 : 5;
            const nextContent = isNew ? "first reply" : "fresh reply";
            setTimeout(() => {
                durable = {
                    status: "Running",
                    customStatusVersion: nextVersion,
                    customStatus: JSON.stringify({
                        status: "idle",
                        iteration: nextIteration,
                        responseVersion: nextResponseVersion,
                    }),
                    latestResponse: {
                        schemaVersion: 1,
                        version: nextResponseVersion,
                        emittedAt: 2,
                        iteration: nextIteration,
                        type: "completed",
                        content: nextContent,
                    },
                };
                notify();
            }, 10);
        },
        waitForStatusChange: async (_id, afterVersion, _pollMs, timeoutMs) => {
            if (durable.customStatusVersion > afterVersion) {
                return {
                    status: durable.status,
                    customStatusVersion: durable.customStatusVersion,
                    customStatus: durable.customStatus,
                };
            }
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    listeners.delete(onChange);
                    reject(new Error("waitForStatusChange timeout"));
                }, Math.min(timeoutMs ?? 1_000, 1_000));
                const onChange = () => {
                    if (durable.customStatusVersion > afterVersion) {
                        clearTimeout(timer);
                        listeners.delete(onChange);
                        resolve({
                            status: durable.status,
                            customStatusVersion: durable.customStatusVersion,
                            customStatus: durable.customStatus,
                        });
                    }
                };
                listeners.add(onChange);
            });
        },
        getValue: async () => (durable.latestResponse ? JSON.stringify(durable.latestResponse) : null),
    };

    if (!isNew && opts.markActive !== false) {
        client.activeOrchestrations.set(sessionId, orchestrationId);
    }

    const session = new PilotSwarmSession(sessionId, client);
    return { client, session, sessionId, orchestrationId, statusCalls, starts, enqueued, getDurable: () => durable };
}

test("sendAndWait retries a transient pre-send getStatus error and returns the fresh reply instead of the earlier reply", async () => {
    let failedOnce = false;
    const h = createHarness({
        getStatus: async (_id, _call, durable) => {
            if (!failedOnce) {
                failedOnce = true;
                throw new Error("connection lost");
            }
            return {
                status: durable.status,
                customStatusVersion: durable.customStatusVersion,
                customStatus: durable.customStatus,
            };
        },
    });

    const reply = await h.session.sendAndWait("new prompt", 2_000);
    assert.equal(reply, "fresh reply", "must not return the earlier turn reply after a transient status read error");
    assert.equal(h.enqueued.length, 1, "prompt should be enqueued once after cursor sync succeeds");
    assert.ok(h.statusCalls.length >= 2, "pre-send sync should have retried after the first getStatus error");
});

test("sendAndWait throws before enqueueing on persistent getStatus failure and succeeds when caller retries after recovery", async () => {
    let outage = true;
    const h = createHarness({
        getStatus: async (_id, _call, durable) => {
            if (outage) throw new Error("db connection lost");
            return {
                status: durable.status,
                customStatusVersion: durable.customStatusVersion,
                customStatus: durable.customStatus,
            };
        },
    });

    await assert.rejects(
        () => h.session.sendAndWait("new prompt", 2_000),
        /db connection lost/,
    );
    assert.equal(h.statusCalls.length, 3, "should attempt initial read plus two brief retries");
    assert.equal(h.enqueued.length, 0, "must not enqueue the prompt when cursor sync fails");
    assert.equal(h.starts.length, 0, "must not start an orchestration when cursor sync fails");
    assert.equal(h.client.lastSeenResponseVersion.has(h.orchestrationId), false, "must not record bogus cursors on failure");

    outage = false;
    const reply = await h.session.sendAndWait("new prompt", 2_000);
    assert.equal(reply, "fresh reply", "caller retry after recovery should receive the fresh reply");
    assert.equal(h.enqueued.length, 1, "retry should enqueue the prompt once");
});

test("session.send (_startTurn) throws before enqueueing on persistent getStatus failure and leaves lastOrchestrationId unset", async () => {
    const h = createHarness({
        getStatus: async () => {
            throw new Error("db connection lost");
        },
    });

    await assert.rejects(
        () => h.session.send("fire and forget"),
        /db connection lost/,
    );
    assert.equal(h.statusCalls.length, 3, "should attempt initial read plus two brief retries");
    assert.equal(h.enqueued.length, 0, "must not enqueue the prompt when cursor sync fails");
    assert.equal(h.session.lastOrchestrationId, undefined, "lastOrchestrationId must stay unset when send fails");
    await assert.rejects(
        () => h.session.wait(1_000),
        /No pending turn\. Call send\(\) first\./,
    );
});

test("failed resumeSession status read cannot return an earlier reply because sendAndWait resyncs strictly and wait requires send", async () => {
    let syncAttempt = 0;
    const h = createHarness({
        markActive: false,
        getInstanceInfo: async () => {
            throw new Error("resume status outage");
        },
        getStatus: async (_id, _call, durable) => {
            syncAttempt += 1;
            // Call 1: resumeSession fails. Call 2: first pre-send sync attempt fails transiently.
            if (syncAttempt <= 2) throw new Error("resume status outage");
            return {
                status: durable.status,
                customStatusVersion: durable.customStatusVersion,
                customStatus: durable.customStatus,
            };
        },
    });

    const resumed = await h.client.resumeSession(h.sessionId);
    assert.equal(resumed.lastOrchestrationId, undefined, "resumed session starts with no pending turn");
    await assert.rejects(
        () => resumed.wait(1_000),
        /No pending turn\. Call send\(\) first\./,
    );

    const reply = await resumed.sendAndWait("after resume", 2_000);
    assert.equal(reply, "fresh reply", "strict pre-send sync must prevent returning the earlier reply after failed resumeSession");
    assert.equal(h.enqueued.length, 1);
});

test("sendAndWait aborts during _syncTurnCursors retry without enqueueing", async () => {
    const controller = new AbortController();
    const h = createHarness({
        getStatus: async () => {
            setTimeout(() => controller.abort(new Error("caller cancelled")), 5);
            throw new Error("transient outage");
        },
    });

    await assert.rejects(
        () => h.session.sendAndWait("new prompt", 2_000, undefined, { signal: controller.signal }),
        /caller cancelled/,
    );
    assert.equal(h.statusCalls.length, 1, "abort during retry sleep must stop further retries");
    assert.equal(h.enqueued.length, 0, "aborted sync must not enqueue the prompt");
});

test("corrupt customStatus JSON fails immediately without retrying, mutating cursors, or enqueueing", async () => {
    const h = createHarness({
        getStatus: async () => ({
            status: "Running",
            customStatusVersion: 9,
            customStatus: "{not-valid-json",
        }),
    });

    await assert.rejects(
        () => h.session.sendAndWait("new prompt", 2_000),
        SyntaxError,
    );
    assert.equal(h.statusCalls.length, 1, "non-transient JSON parse error should not retry getStatus");
    assert.equal(h.client.lastSeenStatusVersion.has(h.orchestrationId), false, "status cursor must not partially update");
    assert.equal(h.enqueued.length, 0, "must not enqueue on corrupt customStatus");
});

test("new session (NotFound) starts with zero counters without throwing or retrying and returns its first reply", async () => {
    // Confirm real duroxide getStatus() returns NotFound with zero customStatusVersion rather than throwing.
    const provider = await SqliteProvider.inMemory();
    const realDuroxide = new DuroxideClient(provider);
    const missing = await realDuroxide.getStatus("session-missing-435");
    assert.equal(missing.status, "NotFound");
    assert.equal(missing.customStatusVersion, 0);

    const h = createHarness({ isNew: true });
    let observedBeforeStart = null;
    const origStart = h.client.duroxideClient.startOrchestrationVersioned;
    h.client.duroxideClient.startOrchestrationVersioned = async (...args) => {
        observedBeforeStart = {
            statusVersion: h.client.lastSeenStatusVersion.get(h.orchestrationId),
            iteration: h.client.lastSeenIteration.get(h.orchestrationId),
            responseVersion: h.client.lastSeenResponseVersion.get(h.orchestrationId),
        };
        return origStart(...args);
    };

    const reply = await h.session.sendAndWait("hello", 2_000);
    assert.deepEqual(observedBeforeStart, { statusVersion: 0, iteration: -1, responseVersion: 0 });
    assert.equal(reply, "first reply");
    assert.equal(h.starts.length, 1);
    assert.equal(h.enqueued.length, 1);
    assert.equal(h.statusCalls.length, 2, "one pre-send sync getStatus plus one pre-start terminal-check getStatus");
});
