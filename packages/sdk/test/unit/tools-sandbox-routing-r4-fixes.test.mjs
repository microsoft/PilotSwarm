/**
 * Unit RED/GREEN tests for Round 4 adversarial review findings (Unit 4):
 *   - R4-B1 (negative): changed startId or START_CHANGED from lookup is NEVER proof of exit;
 *     after unknown/unknown the checkout stays locked.
 *   - R4-B1 (positive): on START_CHANGED from lookup, dispatcher re-acquires and looks up
 *     again on the new handle; provider-confirmed unknown/exited updates jobTreeState='exited'.
 *   - R4-B1 (Unit 1 fixture): SupervisedProcessToolsSandboxProvider additive restart mode
 *     `simulateChannelRestart(allocId, { confirmPriorStartsExited: true })` kills + verifies
 *     job groups and answers unknown/exited for old starts, while default mode stays unknown/unknown.
 *   - R2-M6: a lease of a writer outside the pod does not hold a turn back, and the turn does not change it.
 *     A read-only git status from P2 is not fenced by an unknown P1.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxCatalogDigest,
    createToolsSandboxControlChannel,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

function makeWorkspace(checkoutRef = "chk:r4:cart") {
    return {
        workspaceRef: "ws:ded:sb-r4",
        revision: "wrev-r4",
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

describe("Round 4 review fixes: R4-B1, R2-M6", () => {
    it("R4-B1 (negative): changed startId + unknown/unknown from new-handle lookup NEVER marks exited: the checkout stays locked, and the next turn starts", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-r4-neg",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-r4",
            workspaceRevision: "wrev-r4",
        });
        authority.bindSession({ sessionId: "sess-r4-neg", lifetimeId: "life-r4-neg", kind: "dedicated", sandboxId: "sb-r4-neg" });

        let startSeq = 1;
        let newHandleLookups = 0;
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
                            startSeq = 2;
                            throw new ToolsSandboxError({
                                code: "PROVIDER_UNAVAILABLE",
                                retryable: false,
                                message: "Executor faulted after dispatch; call outcome is unknown. Do not replay.",
                            });
                        },
                        async lookup() {
                            if (startId === "start-2") {
                                newHandleLookups += 1;
                                return { status: "unknown", jobTreeState: "unknown" };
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
            ownerId: "worker-r4-neg",
        });

        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-r4-neg",
                role: "agent",
                callId: "t:1.0:npmbuild",
                turnId: "turn-1",
                sourceCallId: "src-1",
                name: "bash",
                arguments: { command: "npm ci && npm run build" },
                executionClass: "write",
                catalog: makeCatalog(),
                workspace: makeWorkspace("chk:r4:neg"),
            }),
            (err) => err?.code === "CALL_OUTCOME_UNKNOWN" && err.message === CALL_MAY_STILL_RUN,
        );

        const recon = await dispatcher.reconcileOutstandingCalls({
            sessionId: "sess-r4-neg",
            role: "agent",
            catalog: makeCatalog(),
            workspace: makeWorkspace("chk:r4:neg"),
        });
        assert.deepEqual([recon.blocked, recon.resolved, recon.runningCalls.map((call) => call.callId)], [false, [], ["t:1.0:npmbuild"]]);
        assert.ok(newHandleLookups >= 1, "must actually query lookup on the new handle instead of short-circuiting on startId");

        const rec = await journal.getCall({
            sandboxId: "sb-r4-neg",
            lifetimeId: "life-r4-neg",
            role: "agent",
            callId: "t:1.0:npmbuild",
        });
        assert.equal(rec?.status, "failed");
        assert.deepEqual(rec?.outcome, { end: "noResult", error: CALL_MAY_STILL_RUN });
        assert.equal(rec?.jobTreeState, "unknown", "changed startId + unknown/unknown MUST NOT infer exited");
        assert.deepEqual((await writerLeases.list({ sandboxId: "sb-r4-neg" })).map((lease) => lease.state), ["job_running"], "lease must remain held");
    });

    it("R4-B1 (positive): START_CHANGED from lookup re-acquires and looks up again; provider-confirmed unknown/exited closes the call and frees its checkout", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-r4-pos",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-r4",
            workspaceRevision: "wrev-r4",
        });
        authority.bindSession({ sessionId: "sess-r4-pos", lifetimeId: "life-r4-pos", kind: "dedicated", sandboxId: "sb-r4-pos" });

        let acquireCount = 0;
        let lookupCalls = [];
        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                acquireCount += 1;
                const handleStartId = `start-${acquireCount}`;
                return {
                    kind: "managed",
                    startId: handleStartId,
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke() {
                            throw new Error("lost reply");
                        },
                        async lookup(ref) {
                            lookupCalls.push({ handleStartId, refStartId: ref.startId });
                            // First lookup on start-2 throws START_CHANGED (mid-reconcile restart -> start-3).
                            if (handleStartId === "start-2") {
                                throw new ToolsSandboxProviderError({
                                    code: "START_CHANGED",
                                    retryable: false,
                                    message: "executor restarted again before lookup",
                                });
                            }
                            return { status: "unknown", jobTreeState: "exited" };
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
            ownerId: "worker-r4-pos",
        });

        // The reply of a write on start-1 is lost. The call asks by itself: start-2 -> lookup throws START_CHANGED -> a fresh channel to
        // start-3 -> lookup returns unknown/exited.
        await assert.rejects(() => dispatcher.invoke({
            sessionId: "sess-r4-pos",
            role: "agent",
            callId: "t:1.0:reacq",
            turnId: "turn-1",
            sourceCallId: "src-1",
            name: "bash",
            arguments: { command: "make" },
            executionClass: "write",
            catalog: makeCatalog(),
            workspace: makeWorkspace("chk:r4:pos"),
        }));
        const afterInv = await journal.getCall({
            sandboxId: "sb-r4-pos",
            lifetimeId: "life-r4-pos",
            role: "agent",
            callId: "t:1.0:reacq",
        });
        assert.equal(afterInv?.status, "failed");
        assert.equal(afterInv?.jobTreeState, "exited");
        assert.deepEqual(await writerLeases.list({ sandboxId: "sb-r4-pos" }), []);
        assert.equal(acquireCount, 3, "must re-acquire on START_CHANGED from lookup");
        assert.deepEqual(lookupCalls.map((c) => c.handleStartId), ["start-2", "start-3"]);

        // Nothing holds the next turn back.
        const recon = await dispatcher.reconcileOutstandingCalls({
            sessionId: "sess-r4-pos",
            role: "agent",
            catalog: makeCatalog(),
            workspace: makeWorkspace("chk:r4:pos"),
        });
        assert.deepEqual(recon, { blocked: false, resolved: [], runningCalls: [] });
    });

    it("R4-B1 (Unit 1 fixture): SupervisedProcessToolsSandboxProvider default restart returns unknown/unknown, additive confirmPriorStartsExited returns unknown/exited", async () => {
        const provider = new SupervisedProcessToolsSandboxProvider();
        const catalog = makeCatalog([{ name: "echo", parameters: { type: "object" } }]);
        const [profile] = await provider.listProfiles();
        const binding = {
            sandboxId: "sb-fix-1",
            allocationId: "alloc-fix-1",
            providerId: provider.id,
            profileId: profile.profileId,
            profileRevision: profile.revision,
            ownerId: "entra:ana",
            lifetime: "dedicated",
        };
        const member = { sessionId: "sess-fix-1", lifetimeId: "life-fix-1", role: "agent", leaseEpoch: 1 };
        const sig = new AbortController().signal;

        try {
            const h1 = await provider.acquire({ binding, member, catalog, signal: sig });
            const oldRef = {
                allocationId: binding.allocationId,
                startId: h1.startId,
                member,
                callId: "call-old-1",
                inputHash: "a".repeat(64),
            };

            // 1. Default restart: provider does NOT confirm old start exited -> unknown/unknown.
            await provider.simulateChannelRestart(binding.allocationId);
            const h2 = await provider.acquire({ binding, member: { ...member, leaseEpoch: 2 }, catalog, signal: sig });
            const lookupUnconfirmed = await h2.sandbox.lookup(oldRef, sig);
            assert.deepEqual(lookupUnconfirmed, { status: "unknown", jobTreeState: "unknown" });

            // 2. Additive restart mode: kills and verifies process groups -> old start from h2 reports unknown/exited.
            const refFromH2 = { ...oldRef, startId: h2.startId, member: { ...member, leaseEpoch: 2 } };
            await provider.simulateChannelRestart(binding.allocationId, { confirmPriorStartsExited: true });
            const h3 = await provider.acquire({ binding, member: { ...member, leaseEpoch: 3 }, catalog, signal: sig });
            const lookupConfirmed = await h3.sandbox.lookup(refFromH2, sig);
            assert.deepEqual(lookupConfirmed, { status: "unknown", jobTreeState: "exited" });
        } finally {
            await provider.shutdownAll();
        }
    });

    it("R2-M6: a portal save and an artifact write do not hold an agent turn back, and the turn does not change their leases; read-only git from P2 is not refused because of P1, which has only a save", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-r4-m6",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-r4",
            workspaceRevision: "wrev-r4",
        });
        authority.bindSession({ sessionId: "sess-r4-m6", lifetimeId: "life-r4-m6", kind: "dedicated", sandboxId: "sb-r4-m6" });

        // Portal P1 was the control owner before.
        await authority.beginToolsSandboxAcquire({
            sessionId: "sess-r4-m6",
            lifetimeId: "life-r4-m6",
            role: "control",
            ownerId: "portal-p1",
        });

        // 1. The live P2 and the killed P1 each hold the lease of a save, and a killed worker holds that of an artifact write.
        const outside = [
            ["chk:r4:live-p2", "control", "portal-p2", "ctrl:0:savep2"],
            ["chk:r4:dead-p1", "control", "portal-p1", "ctrl:0:savep1"],
            ["chk:r4:dead-worker", "agent", "worker-old", "art:enospc1"],
        ];
        for (const [checkoutRef, role, instanceId, callId] of outside) {
            await writerLeases.reserve({
                checkoutRefs: [checkoutRef],
                holder: { sandboxId: "sb-r4-m6", sessionId: "sess-r4-m6", lifetimeId: "life-r4-m6", role, holderId: `${instanceId}|${callId}`, callId, leaseEpoch: 1 },
            });
        }
        const before = await writerLeases.list();

        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                return {
                    kind: "managed",
                    startId: "start-m6-1",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke(call) {
                            return { callId: call.ref.callId, ref: call.ref, result: { exitCode: 0, stdout: "", stderr: "" }, exitCode: 0, jobTreeState: "exited" };
                        },
                        async lookup() { return { status: "notStarted" }; },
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
            ownerId: "worker-r4-m6",
        });

        // 2. The start of an agent turn leaves all three as they are, and goes on.
        for (const [checkoutRef] of outside) {
            const recon = await dispatcher.reconcileOutstandingCalls({
                sessionId: "sess-r4-m6",
                role: "agent",
                catalog: makeCatalog(),
                workspace: makeWorkspace(checkoutRef),
            });
            assert.deepEqual(recon, { blocked: false, resolved: [], runningCalls: [] });
        }
        assert.deepEqual(await writerLeases.list(), before);

        // 3. Read-only git status from live P2 succeeds, because P1 runs no command.
        const p2Channel = createToolsSandboxControlChannel({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "portal-p2",
        });
        const gitRead = await p2Channel.runCommand({
            sessionId: "sess-r4-m6",
            operationId: "op-git-read-p2",
            toolName: "workspace_git",
            gitWhat: "status",
            executionClass: "read",
            arguments: { program: "git", args: ["status"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: makeCatalog([{ name: "workspace_git", parameters: { type: "object" } }]),
            workspace: makeWorkspace("chk:r4:dead-p1"),
        });
        assert.equal(gitRead.exitCode, 0);
    });
});
