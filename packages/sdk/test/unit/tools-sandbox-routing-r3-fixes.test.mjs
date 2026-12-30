/**
 * Unit RED/GREEN tests for Round 3 adversarial review findings (Unit 4):
 *   - R3-M1 (START_CHANGED): the program in the pod starts again during a write. The call asks the new
 *     start, closes with its answer, and frees its checkout. It is never sent again.
 *   - R3-M1 (same start): a write whose processes may still run closes too. It keeps its checkout until
 *     the sandbox says that they ended.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { CALL_MAY_STILL_RUN, CALL_WAS_CUT } from "../../dist/tools-sandbox-call-end.js";

function makeWorkspace(checkoutRef = "chk:r3:cart") {
    return {
        workspaceRef: "ws:ded:sb-r3",
        revision: "wrev-r3",
        folders: [{
            name: "work",
            sourceRef: "src:cart",
            checkoutRef,
            readOnly: false,
            required: true,
        }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

function makeCatalog(tools = [{ name: "bash", parameters: { type: "object" } }]) {
    return {
        ref: "prof:r1:v2",
        digest: computeToolsSandboxCatalogDigest(tools),
    };
}

describe("Round 3 review fixes: R3-M1", () => {
    it("R3-M1: executor restart (START_CHANGED) during write: the new start proves the end of its processes, so the call closes, its checkout is free and the next turn starts", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-r3-start",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-r3",
            workspaceRevision: "wrev-r3",
        });
        authority.bindSession({ sessionId: "sess-r3-start", lifetimeId: "life-r3-1", kind: "dedicated", sandboxId: "sb-r3-start" });

        let invokeCount = 0;
        let lookupCount = 0;
        let startSeq = 1;
        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                const startId = `start-${startSeq}`;
                return {
                    kind: "managed",
                    startId,
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke() {
                            invokeCount += 1;
                            startSeq = 2;
                            throw new ToolsSandboxError({
                                code: "PROVIDER_UNAVAILABLE",
                                retryable: false,
                                message: "Executor faulted after dispatch; call outcome is unknown. Do not replay.",
                            });
                        },
                        async lookup() {
                            lookupCount += 1;
                            // R4-B1: Provider itself confirms old job groups exited on restart!
                            if (startId === "start-2") {
                                return { status: "unknown", jobTreeState: "exited" };
                            }
                            throw new ToolsSandboxProviderError({
                                code: "START_CHANGED",
                                retryable: false,
                                message: "stale handle",
                            });
                        },
                        async cancel() {},
                        async readOutput() { return { data: new Uint8Array(), eof: true }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        });

        const dispatcher = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-r3-1",
        });

        // The write hits a post-dispatch executor fault. The call asks (lookup only) until the new start answers.
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-r3-start",
                role: "agent",
                callId: "t:1.0:makeinstall",
                turnId: "turn-1",
                sourceCallId: "src-1",
                name: "bash",
                arguments: { command: "make install" },
                executionClass: "write",
                catalog: makeCatalog(),
                workspace: makeWorkspace("chk:r3:start"),
            }),
            (err) => err?.code === "CALL_OUTCOME_UNKNOWN" && err.message === CALL_WAS_CUT,
        );

        const row = await journal.getCall({
            sandboxId: "sb-r3-start",
            lifetimeId: "life-r3-1",
            role: "agent",
            callId: "t:1.0:makeinstall",
        });
        assert.deepEqual([row?.status, row?.jobTreeState, row?.outcome], ["failed", "exited", { end: "noResult", error: CALL_WAS_CUT }]);
        assert.deepEqual(await writerLeases.list({ sandboxId: "sb-r3-start" }), []);
        assert.ok(lookupCount >= 1);

        const recon = await dispatcher.reconcileOutstandingCalls({
            sessionId: "sess-r3-start",
            role: "agent",
            catalog: makeCatalog(),
            workspace: makeWorkspace("chk:r3:start"),
        });
        assert.deepEqual(recon, { blocked: false, resolved: [], runningCalls: [] });
        assert.equal(invokeCount, 1, "a write without a result must NEVER be sent again");
    });

    it("R3-M1: a write that closed without a result keeps its checkout until a later turn hears that its processes ended (never retried)", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-r3-live",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-r3",
            workspaceRevision: "wrev-r3",
        });
        authority.bindSession({ sessionId: "sess-r3-live", lifetimeId: "life-r3-live", kind: "dedicated", sandboxId: "sb-r3-live" });

        let lookupRepliesExited = false;
        let invokeCount = 0;
        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                return {
                    kind: "managed",
                    startId: "start-live-1",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke() {
                            invokeCount += 1;
                            throw new Error("network drop");
                        },
                        async lookup() {
                            return { status: "unknown", jobTreeState: lookupRepliesExited ? "exited" : "unknown" };
                        },
                        async cancel() {},
                        async readOutput() { return { data: new Uint8Array(), eof: true }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        });

        const dispatcher = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-r3-live",
        });

        const callKey = { sandboxId: "sb-r3-live", lifetimeId: "life-r3-live", role: "agent", callId: "t:1.0:livecall" };
        const startTurn = async () => {
            const { blocked, resolved, runningCalls } = await dispatcher.reconcileOutstandingCalls({
                sessionId: "sess-r3-live",
                role: "agent",
                catalog: makeCatalog(),
                workspace: makeWorkspace("chk:r3:live"),
            });
            const { status, jobTreeState, outcome } = await journal.getCall(callKey);
            const locks = (await writerLeases.list()).map((lease) => lease.state);
            return { blocked, resolved, running: runningCalls.map((call) => call.callId), status, jobTreeState, outcome, locks };
        };

        await assert.rejects(() => dispatcher.invoke({
            sessionId: "sess-r3-live",
            role: "agent",
            callId: "t:1.0:livecall",
            turnId: "turn-1",
            sourceCallId: "src-1",
            name: "bash",
            arguments: { command: "echo hi" },
            executionClass: "write",
            catalog: makeCatalog(),
            workspace: makeWorkspace("chk:r3:live"),
        }), (err) => err?.message === CALL_MAY_STILL_RUN);
        const words = { status: "failed", outcome: { end: "noResult", error: CALL_MAY_STILL_RUN } };
        assert.deepEqual(await startTurn(), { blocked: false, resolved: [], running: ["t:1.0:livecall"], ...words, jobTreeState: "unknown", locks: ["job_running"] });

        lookupRepliesExited = true;
        assert.deepEqual(await startTurn(), { blocked: false, resolved: [], running: [], ...words, jobTreeState: "exited", locks: [] });
        assert.equal(invokeCount, 1, "a write without a result must never be sent again");
    });
});
