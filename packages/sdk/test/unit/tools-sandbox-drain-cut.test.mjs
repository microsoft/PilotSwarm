/**
 * Who aborts says why: a run that ends without an order, for example in a shutdown of the Worker, leaves the row of its write open and
 * sends no cancel. A person's Stop closes it, also while the Worker drains.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { EndCommands } from "../../dist/tools-sandbox-call-end.js";
import {
    SessionManager,
    ToolsSandboxProviderRegistry,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";

const CATALOG = { ref: "fixture:drain-cut:1", digest: "a".repeat(64) };
const WORKSPACE = {
    workspaceRef: "wsref:drain-cut-1",
    revision: "wrev-1",
    folders: [
        { name: "work", sourceRef: "src:work", checkoutRef: "chk:drain-cut-1", readOnly: false, required: true },
    ],
    workingDirectory: { folder: "work", relativePath: "" },
};

function createDrainCutHarness({ sessionId }) {
    let lookupCount = 0;
    let cancelCount = 0;
    let invokeStartedResolve;
    const invokeStarted = new Promise((res) => { invokeStartedResolve = res; });

    const provider = {
        id: "drain-cut-fixture",
        async listProfiles() {
            return [{
                profileId: "proc-runtime24",
                revision: "r1",
                displayName: "Drain Cut Fixture",
                programs: ["bash"],
                supportsBackground: true,
                limits: { maxConcurrentCalls: 4 },
            }];
        },
        async getExecutorCapabilities() {
            return { tools: ["bash"], mcpServers: [], supportsScripts: false };
        },
        async acquire(req) {
            return {
                kind: "managed",
                startId: "start-drain-1",
                catalogDigest: req.catalog.digest,
                workspaceRevision: req.workspace.revision,
                sandbox: {
                    invoke(call, signal) {
                        invokeStartedResolve();
                        return new Promise((_resolve, reject) => {
                            const onAbort = () => {
                                const err = new Error("ToolsSandbox invoke aborted by caller signal.");
                                err.name = "AbortError";
                                reject(err);
                            };
                            if (signal?.aborted) {
                                onAbort();
                            } else {
                                signal?.addEventListener("abort", onAbort, { once: true });
                            }
                        });
                    },
                    async lookup(ref) {
                        lookupCount += 1;
                        return {
                            status: "completed",
                            outcome: {
                                callId: ref.callId,
                                ref,
                                result: { stdout: "", stderr: "", exitCode: 137 },
                                exitCode: 137,
                                jobTreeState: "exited",
                            },
                        };
                    },
                    async cancel() {
                        cancelCount += 1;
                    },
                    async readOutput() {
                        return { data: "", nextOffset: 0, eof: true };
                    },
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };

    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);

    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

    authority.registerSharedSandbox({
        sandboxId: "sb-drain-1",
        ownerId: "dev:alice",
        providerId: provider.id,
        profileId: "proc-runtime24",
        profileRevision: "r1",
        workspaceRef: WORKSPACE.workspaceRef,
        workspaceRevision: WORKSPACE.revision,
    });
    authority.bindSession({
        sessionId,
        lifetimeId: "life-drain-1",
        kind: "shared",
        sandboxId: "sb-drain-1",
    });

    const sessionManager = new SessionManager(undefined, null, {}, "/tmp/ps-drain-cut-unit");
    sessionManager.setToolsSandboxRuntime({
        providers,
        authority,
        journal,
        writerLeases,
        ownerId: "worker-drain-1",
    });
    const dispatcher = sessionManager.toolsSandboxDispatcher;
    assert.ok(dispatcher, "SessionManager must wire toolsSandboxDispatcher");

    return {
        sessionManager,
        dispatcher,
        journal,
        invokeStarted,
        getLookupCount: () => lookupCount,
        getCancelCount: () => cancelCount,
    };
}

describe("the end of a run with and without an order", () => {
    it("without an order an aborted write keeps its row open, and nobody asks or cancels", async () => {
        const sessionId = "sess-drain-shutdown";
        const h = createDrainCutHarness({ sessionId });
        const ac = new AbortController();

        const callPromise = h.dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "t:0.0:drain-cut-call-1",
            turnId: "0.0",
            sourceCallId: "src-drain-1",
            name: "bash",
            arguments: { command: "sleep 30" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
            effectiveGrantsHash: "grants-1",
            signal: ac.signal,
        });

        await h.invokeStarted;

        h.sessionManager.beginDrain();
        await h.sessionManager.shutdown();

        ac.abort(new DOMException("The turn ended.", "AbortError"));
        await assert.rejects(() => callPromise, /aborted/i);

        const row = await h.journal.getCall({
            sandboxId: "sb-drain-1",
            lifetimeId: "life-drain-1",
            role: "agent",
            callId: "t:0.0:drain-cut-call-1",
        });
        assert.ok(row, "journal row must exist");
        assert.equal(row.status, "pending", "the next attempt of the turn takes its result");
        assert.equal(row.cancelRequested ?? false, false);
        assert.equal(h.getCancelCount(), 0);
        assert.equal(h.getLookupCount(), 0, "nobody asks");
    });

    it("a person's Stop during a drain ends the turn, and that closes the call with its result", async () => {
        const sessionId = "sess-person-stop";
        const h = createDrainCutHarness({ sessionId });
        const ac = new AbortController();

        const callPromise = h.dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "t:0.0:person-stop-call-1",
            turnId: "0.0",
            sourceCallId: "src-stop-1",
            name: "bash",
            arguments: { command: "sleep 30" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
            effectiveGrantsHash: "grants-1",
            signal: ac.signal,
        });

        await h.invokeStarted;

        h.sessionManager.beginDrain();

        const ended = callPromise.catch(() => {});
        ac.abort(new EndCommands("Stopped by user."));
        const { left } = await h.dispatcher.endCalls({ sessionId, which: (call) => call.turnId === "0.0", catalog: CATALOG, workspace: WORKSPACE, own: h.dispatcher.channelOfTurn(ac.signal) });
        await ended;
        assert.deepEqual(left, []);

        const row = await h.journal.getCall({
            sandboxId: "sb-drain-1",
            lifetimeId: "life-drain-1",
            role: "agent",
            callId: "t:0.0:person-stop-call-1",
        });
        assert.ok(row, "journal row must exist");
        assert.equal(row.status, "completed", "person's Stop before shutdown must settle the journal row");
        assert.equal(row.jobTreeState, "exited");
        assert.equal(row.exitCode, 137);
        assert.ok(h.getLookupCount() >= 1, "re-check must run lookup when shutdown has not begun");
    });
});
