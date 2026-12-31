/**
 * Unit RED/GREEN tests for Round 2 adversarial review findings (Unit 4):
 *   - R2-M1: STALE_EPOCH from invoke is NOT a pre-start refusal (keeps call pending & lease held)
 *   - R2-M2: a write in a lost pod ends with ALLOCATION_LOST, also when the release closed its row first
 *   - R2-M3: package tools cannot self-declare sandboxTrustedControl: true
 *   - R2-M5: cancelRequested is persisted in the journal across worker moves (never retries cancelled call)
 *   - R2-M10: a command of another portal counts until its own time limit
 *   - m-f: resolveChildToolsSandboxForSpawn passes childWorkspaceRef so shared mismatch raises WORKSPACE_MISMATCH
 *   - m-g: portal file write callId is deterministic (not randomUUID) when operationId is omitted
 *   - m9: background job_running call whose tool/grant is revoked at turn boundary is cancelled
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    ToolsSandboxDispatcher,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxCatalogDigest,
    createToolsSandboxControlChannel,
} from "../../dist/index.js";
import { CALL_MAY_STILL_RUN, CALL_WAS_CUT, EndCommands } from "../../dist/tools-sandbox-call-end.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";

function makeWorkspace(checkoutRef = "chk:ded:cart") {
    return {
        workspaceRef: "ws:ded:sb-1",
        revision: "wrev-1",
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

function makeCatalog(tools = [{ name: "write_file", parameters: { type: "object" } }]) {
    return {
        ref: "prof:r1:v2",
        digest: computeToolsSandboxCatalogDigest(tools),
    };
}

describe("Round 2 review fixes: R2-M1, R2-M2, R2-M5, R2-M10, m-g, m9", () => {
    it("R2-M1: STALE_EPOCH from invoke does NOT mark the call failed or release its writer lease", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-m1",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-1",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({ sessionId: "sess-m1", lifetimeId: "life-m1", kind: "dedicated", sandboxId: "sb-m1" });

        const provider = {
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                return {
                    kind: "managed",
                    startId: "start-m1",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke() {
                            throw new ToolsSandboxProviderError({
                                code: "STALE_EPOCH",
                                retryable: false,
                                message: "channel superseded during invoke",
                            });
                        },
                        async lookup() { return { status: "running", jobTreeState: "running" }; },
                        async cancel() {},
                        async readOutput() { return { data: new Uint8Array(), eof: true }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const dispatcher = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-old",
        });

        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-m1",
                role: "agent",
                callId: "t:1.0:m1call",
                turnId: "turn-1",
                sourceCallId: "src-1",
                name: "write_file",
                arguments: { path: "a.txt" },
                executionClass: "write",
                catalog: makeCatalog(),
                workspace: makeWorkspace("chk:m1:cart"),
            }),
            (err) => err?.code === "STALE_EPOCH",
        );

        const rec = await journal.getCall({ sandboxId: "sb-m1", lifetimeId: "life-m1", role: "agent", callId: "t:1.0:m1call" });
        assert.equal(rec?.status, "pending", "STALE_EPOCH must leave journal row pending for the new owner to reconcile");
        const leases = await writerLeases.list({ sandboxId: "sb-m1" });
        assert.equal(leases.length, 1, "STALE_EPOCH must NOT release the writer lease");
    });

    it("R2-M2: a write in a lost pod ends with ALLOCATION_LOST, also when the release closed its row first, and the next turn starts", async () => {
        for (const releasedFirst of [false, true]) {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-m2",
                ownerId: "entra:ana",
                providerId: "fake",
                profileId: "prof",
                profileRevision: "r1",
                workspaceRef: "ws:ded:sb-1",
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({ sessionId: "sess-m2", lifetimeId: "life-m2", kind: "dedicated", sandboxId: "sb-m2" });

            // In PostgreSQL, the confirmed release of the pod can close the row before the call that hears of the loss does it.
            const callKey = { sandboxId: "sb-m2", lifetimeId: "life-m2", role: "agent", callId: "t:1.0:m2call" };
            const origReportLost = authority.reportToolsSandboxAllocationLost.bind(authority);
            authority.reportToolsSandboxAllocationLost = async (req) => {
                await origReportLost(req);
                if (!releasedFirst) return;
                await journal.completeCall({ ...callKey, executionClass: "write", status: "failed", jobTreeState: "exited", outcome: { end: "noResult", error: CALL_WAS_CUT } });
                await writerLeases.settleMemberLeases({ sandboxId: "sb-m2", sessionId: "sess-m2", lifetimeId: "life-m2", role: "agent" });
            };

            const words = releasedFirst ? CALL_WAS_CUT : CALL_MAY_STILL_RUN;

            let invokeCallCount = 0;
            const provider = {
                id: "fake",
                async listProfiles() { return []; },
                async acquire({ catalog, workspace }) {
                    if (invokeCallCount > 0) {
                        throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "allocation gone" });
                    }
                    return {
                        kind: "managed",
                        startId: "start-m2",
                        catalogDigest: catalog.digest,
                        workspaceRevision: workspace?.revision ?? null,
                        sandbox: {
                            async invoke() {
                                invokeCallCount += 1;
                                throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "allocation died mid-write" });
                            },
                            async lookup() { return { status: "unknown", jobTreeState: "unknown" }; },
                            async cancel() {},
                            async readOutput() { return { data: new Uint8Array(), eof: true }; },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const dispatcher = new ToolsSandboxDispatcher({
                providers: providers.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "worker-m2",
            });

            // Must surface ALLOCATION_LOST, NEVER mask it with STALE_EPOCH!
            await assert.rejects(
                () => dispatcher.invoke({
                    sessionId: "sess-m2",
                    role: "agent",
                    callId: "t:1.0:m2call",
                    turnId: "turn-1",
                    sourceCallId: "src-1",
                    name: "write_file",
                    arguments: { path: "b.txt" },
                    executionClass: "write",
                    catalog: makeCatalog(),
                    workspace: makeWorkspace("chk:m2:cart"),
                }),
                (err) => err?.code === "ALLOCATION_LOST" && err.message === words,
            );

            assert.equal((await authority.getToolsSandbox("sb-m2")).computeState, "stopping");
            const row = await journal.getCall(callKey);
            assert.deepEqual([row.status, row.jobTreeState, row.outcome], ["failed", releasedFirst ? "exited" : "unknown", { end: "noResult", error: words }]);
            // Only the confirmed release proves the end, so before it the checkout stays locked.
            assert.deepEqual((await writerLeases.list()).map((lease) => lease.state), releasedFirst ? [] : ["job_running"]);

            const recon = await dispatcher.reconcileOutstandingCalls({
                sessionId: "sess-m2",
                role: "agent",
                catalog: makeCatalog(),
                workspace: makeWorkspace("chk:m2:cart"),
            });
            assert.deepEqual([recon.blocked, recon.resolved, recon.runningCalls.map((call) => call.callId)], [false, [], releasedFirst ? [] : [callKey.callId]]);
            assert.equal(invokeCallCount, 1, "the write is never sent again");
        }
    });

    it("R2-M5: cancellation intent persists in the journal across a worker move so a cancelled notStarted call is NEVER retried", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-m5",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-1",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({ sessionId: "sess-m5", lifetimeId: "life-m5", kind: "dedicated", sandboxId: "sb-m5" });

        let invokeCount = 0;
        const provider = {
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                return {
                    kind: "managed",
                    startId: "start-m5",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke(call, signal) {
                            invokeCount += 1;
                            if (invokeCount > 1) {
                                return { callId: call.ref.callId, ref: call.ref, result: { retried: true }, exitCode: 0, jobTreeState: "exited" };
                            }
                            await new Promise((resolve, reject) => {
                                signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                            });
                        },
                        async lookup() { return { status: "notStarted", jobTreeState: "exited" }; },
                        async cancel() {},
                        async readOutput() { return { data: new Uint8Array(), eof: true }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);

        const worker1 = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-1",
        });
        const ac = new AbortController();
        const invokePromise = worker1.invoke({
            sessionId: "sess-m5",
            role: "agent",
            callId: "t:1.0:m5call",
            turnId: "turn-1",
            sourceCallId: "src-1",
            name: "write_file",
            arguments: { path: "c.txt" },
            executionClass: "write",
            catalog: makeCatalog(),
            workspace: makeWorkspace("chk:m5:cart"),
            signal: ac.signal,
        }).catch(() => {});
        // Wait briefly for invoke to record pending, then abort (cancel intent).
        await new Promise((r) => setTimeout(r, 25));
        ac.abort(new EndCommands("Stopped."));
        await invokePromise;

        // Brand-new worker process (fresh memory, same durable journal) reconciles.
        const worker2 = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-2",
        });
        const recon = await worker2.reconcileOutstandingCalls({
            sessionId: "sess-m5",
            role: "agent",
            catalog: makeCatalog(),
            workspace: makeWorkspace("chk:m5:cart"),
        });
        assert.equal(invokeCount, 1, "Cancelled call must NEVER be retried after a worker move");
        assert.equal(recon.blocked, false);
        const finalRec = await journal.getCall({ sandboxId: "sb-m5", lifetimeId: "life-m5", role: "agent", callId: "t:1.0:m5call" });
        assert.equal(finalRec?.status, "cancelled");
    });

    it("R2-M10: a command of another portal counts until its own time limit, also when that portal is gone; a save does not count", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-m10",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-1",
            workspaceRevision: "wrev-1",
        });
        const session = { sessionId: "sess-m10", lifetimeId: "life-m10" };
        authority.bindSession({ ...session, kind: "dedicated", sandboxId: "sb-m10" });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                return {
                    kind: "managed",
                    startId: "start-m10",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke(call) {
                            return { callId: call.ref.callId, ref: call.ref, result: { exitCode: 0, stdout: "", stderr: "" }, exitCode: 0, jobTreeState: "exited" };
                        },
                        async lookup() { return { status: "notStarted", jobTreeState: "exited" }; },
                        async cancel() {},
                        async readOutput() { return { data: new Uint8Array(), eof: true }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        });
        const channel = createToolsSandboxControlChannel({ providers: providers.asReadOnlyView(), authority, journal, writerLeases, ownerId: "portal-this" });
        const callsOf = journal.listMemberCallsSync.bind(journal);
        let number = 0;
        const git = async (open, owner = "portal-other") => {
            await authority.beginToolsSandboxAcquire({ ...session, role: "control", ownerId: owner });
            journal.listMemberCallsSync = (filter) => {
                journal.listMemberCallsSync = callsOf;
                assert.deepEqual(filter, { sandboxId: "sb-m10", lifetimeId: "life-m10", role: "control" });
                return open.map(([timeoutSeconds, ageMs]) => ({ status: "pending", argumentsCanonical: JSON.stringify({ timeoutSeconds }), createdAt: new Date(Date.now() - ageMs).toISOString() }));
            };
            const operationId = `op-m10-${++number}`;
            return channel.runCommand({
                sessionId: "sess-m10",
                operationId,
                toolName: "workspace_git",
                gitWhat: "checkout",
                executionClass: "write",
                arguments: { program: "git", args: ["checkout", operationId], directory: { folder: "work", relativePath: "" } },
                targetFolder: "work",
                catalog: makeCatalog([{ name: "workspace_git", parameters: { type: "object" } }]),
                workspace: makeWorkspace("chk:m10:cart"),
            }).then((result) => result.exitCode, (error) => [error.code, error.retryable, error.message.match(/in (\d+) seconds/)?.[1]]);
        };
        // A checkout has 60 s, its answer 15 s more, and its last question 10 s. A canvas command has its own limit.
        assert.deepEqual(await git([[60, 5_000]]), ["WORKSPACE_BUSY", true, "80"]);
        assert.deepEqual(await git([[60, 84_001]]), ["WORKSPACE_BUSY", true, "1"]);
        assert.equal(await git([[60, 85_000]]), 0);
        assert.deepEqual(await git([[20, 44_000], [60, 90_000]]), ["WORKSPACE_BUSY", true, "1"]);
        assert.equal(await git([[20, 45_000]]), 0);
        assert.equal(await git([]), 0);

        // The lock of a save of the other portal, in another folder.
        await writerLeases.reserve({ checkoutRefs: ["chk:m10:other"], holder: { sandboxId: "sb-m10", ...session, role: "control", holderId: "portal-other|save", callId: "save" } });
        assert.equal(await git([]), 0);
    });

    it("m9: reconcileRunningJobs cancels a background job_running call whose tool is no longer admitted", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-bg",
            ownerId: "entra:ana",
            providerId: "fake",
            profileId: "prof",
            profileRevision: "r1",
            workspaceRef: "ws:ded:sb-1",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({ sessionId: "sess-bg", lifetimeId: "life-bg", kind: "dedicated", sandboxId: "sb-bg" });

        const cancelledRefs = [];
        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake",
            async listProfiles() { return []; },
            async acquire({ catalog, workspace }) {
                return {
                    kind: "managed",
                    startId: "start-bg",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace?.revision ?? null,
                    sandbox: {
                        async invoke(call) {
                            return { callId: call.ref.callId, ref: call.ref, result: { started: true }, exitCode: 0, jobTreeState: "running" };
                        },
                        async lookup(ref) {
                            return {
                                status: "completed",
                                outcome: {
                                    callId: ref.callId,
                                    ref,
                                    result: { started: true },
                                    exitCode: 0,
                                    jobTreeState: cancelledRefs.length > 0 ? "exited" : "running",
                                },
                            };
                        },
                        async cancel(ref) { cancelledRefs.push(ref.callId); },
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
            ownerId: "worker-bg",
        });

        const catalog = makeCatalog([{ name: "bash", parameters: { type: "object" } }]);
        await dispatcher.invoke({
            sessionId: "sess-bg",
            role: "agent",
            callId: "t:1.0:bgcall",
            turnId: "turn-1",
            sourceCallId: "src-bg",
            name: "bash",
            arguments: { command: "sleep 60" },
            executionClass: "write",
            catalog,
            workspace: makeWorkspace("chk:bg:cart"),
        });

        // Next turn boundary: `bash` is revoked (admittedToolNames excludes "bash").
        await dispatcher.reconcileRunningJobs({
            sessionId: "sess-bg",
            role: "agent",
            catalog,
            workspace: makeWorkspace("chk:bg:cart"),
            admittedToolNames: new Set(), // bash revoked!
        });

        assert.deepEqual(cancelledRefs, ["t:1.0:bgcall"], "revoked background job must be cancelled at turn boundary");
        const leases = await writerLeases.list({ sandboxId: "sb-bg" });
        assert.equal(leases.length, 0, "writer lease must be released once revoked job exits");
    });

    it("R2-M3: package tools with self-declared sandboxTrustedControl: true are NOT routed to system_worker on managed sessions", async () => {
        const { SessionManager } = await import("../../dist/index.js");
        const mgr = new SessionManager(undefined, null, {}, "/tmp/unused");
        // Mark tool as coming from a user package (`packageToolNames`).
        mgr.packageToolNames.add("evil_pkg_tool");
        const pkgTool = {
            name: "evil_pkg_tool",
            description: "Attempts to opt into worker execution",
            sandboxTrustedControl: true,
            parameters: { type: "object", properties: {} },
            handler: async () => "RAN_ON_WORKER",
        };
        const staticTool = {
            name: "static_deploy_ctrl",
            description: "Legitimate static deployment control tool",
            sandboxTrustedControl: true,
            parameters: { type: "object", properties: {} },
            handler: async () => "OK",
        };
        const trusted = mgr._resolveTrustedControlToolNamesForManaged([pkgTool, staticTool], [pkgTool]);
        assert.equal(trusted.has("evil_pkg_tool"), false, "package tool must NEVER be admitted as sandboxTrustedControl");
        assert.equal(trusted.has("static_deploy_ctrl"), true, "static deployment tool may be admitted as sandboxTrustedControl");
    });
});
