import test from "node:test";
import assert from "node:assert/strict";
import { DURABLE_SESSION_LATEST_VERSION } from "pilotswarm-sdk";
import { NodeSdkTransport } from "../src/node-sdk-transport.js";

test("NodeSdkTransport shares management storage pools with client and stops client before mgmt", async () => {
    const order = [];
    const sharedStorage = {
        provider: { kind: "fake-duroxide-provider" },
        catalog: { kind: "fake-catalog" },
        factStore: { kind: "fake-fact-store" },
    };

    const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode: "remote" });
    transport.mgmt = {
        async start() {
            order.push("mgmt.start");
        },
        _sharedClientStorage() {
            order.push("mgmt._sharedClientStorage");
            return sharedStorage;
        },
        async stop() {
            order.push("mgmt.stop");
        },
    };

    // Intercept client creation via _createClient hook or stubbed start
    const fakeClientCalls = [];
    const fakeClient = {
        async start() {
            fakeClientCalls.push("client.start");
            order.push("client.start");
        },
        async _startOnShared(shared) {
            fakeClientCalls.push(["client._startOnShared", shared]);
            order.push("client._startOnShared");
        },
        _notifySessionEvent(sessionId, maxSeq) {
            fakeClientCalls.push(["_notifySessionEvent", sessionId, maxSeq]);
        },
        _setLiveEventWakeConnected(connected) {
            fakeClientCalls.push(["_setLiveEventWakeConnected", connected]);
        },
        async stop() {
            // Simulate async drain so stop order is strictly awaited
            await new Promise((resolve) => setTimeout(resolve, 20));
            order.push("client.stop");
        },
    };
    transport._createClientInstance = () => fakeClient;

    // Pre-start live wake state must carry into client once start() finishes
    transport.setLiveEventWakeConnected(true);
    await transport.start();

    assert.deepEqual(order.slice(0, 3), [
        "mgmt.start",
        "mgmt._sharedClientStorage",
        "client._startOnShared",
    ], "mgmt must start first and share storage with client via _startOnShared");
    assert.ok(!fakeClientCalls.includes("client.start"), "client.start() must not open duplicate pools");
    assert.deepEqual(fakeClientCalls[0], ["client._startOnShared", sharedStorage]);
    assert.deepEqual(fakeClientCalls[1], ["_setLiveEventWakeConnected", true]);

    transport.notifySessionEventWake("sess-123", 42);
    assert.deepEqual(fakeClientCalls[2], ["_notifySessionEvent", "sess-123", 42]);

    await transport.stop();
    const clientStopIdx = order.indexOf("client.stop");
    const mgmtStopIdx = order.indexOf("mgmt.stop");
    assert.ok(clientStopIdx !== -1 && mgmtStopIdx !== -1, "both client.stop and mgmt.stop must run");
    assert.ok(clientStopIdx < mgmtStopIdx, `client.stop (${clientStopIdx}) must finish before mgmt.stop (${mgmtStopIdx})`);
});

test("NodeSdkTransport.sendMessage rejects failed retired 1.0.80 session with 409 ORCHESTRATION_VERSION_RETIRED", async () => {
    for (const mode of ["local", "remote"]) {
        const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode });
        transport.mgmt = {
            async getSession(sessionId) {
                return {
                    sessionId,
                    status: "failed",
                    orchestrationStatus: "Failed",
                    orchestrationVersion: "1.0.80",
                    error: "orchestration version 1.0.80 is retired",
                };
            },
        };
        await assert.rejects(
            () => transport.sendMessage("sess-retired-1", "hello"),
            (err) => {
                assert.equal(err?.code, "ORCHESTRATION_VERSION_RETIRED", `mode=${mode}: expected ORCHESTRATION_VERSION_RETIRED, got ${err?.code} (${err?.message})`);
                assert.equal(err?.status, 409, `mode=${mode}: expected status 409`);
                assert.ok(err?.details && typeof err.details === "object", `mode=${mode}: expected structured archive details`);
                return true;
            },
        );
    }
});

test("NodeSdkTransport.sendMessage preserves generic terminal error on failed current-version session", async () => {
    const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode: "remote" });
    transport.mgmt = {
        async getSession(sessionId) {
            return {
                sessionId,
                status: "failed",
                orchestrationStatus: "Failed",
                orchestrationVersion: DURABLE_SESSION_LATEST_VERSION,
                error: "some runtime crash",
            };
        },
    };
    await assert.rejects(
        () => transport.sendMessage("sess-current-1", "hello"),
        (err) => {
            assert.notEqual(err?.code, "ORCHESTRATION_VERSION_RETIRED");
            assert.match(String(err?.message || ""), /failed|cannot accept new messages/i);
            return true;
        },
    );
});
