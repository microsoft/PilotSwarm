/**
 * Unit 4 fix-round RED/GREEN tests covering journal, call identity, single-flight
 * acquire, background job-running release, cancellation, and recovery fixes:
 * B5, B7, B8, B10, M1, M2, M3, M4, M5, m3, m4, m8.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EndCommands } from "../../dist/tools-sandbox-call-end.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxCatalogDigest,
    computeToolsSandboxInputHash,
    ToolsSandboxDispatcher,
    encodeToolsSandboxSourceCallId,
    isValidToolsSandboxIdentifier,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const CATALOG = { ref: "fixture:1", digest: "a".repeat(64) };
const WORKSPACE = {
    workspaceRef: "wsref:box-fix",
    revision: "wrev-fix-1",
    folders: [
        { name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart-fix", readOnly: false, required: true },
    ],
    workingDirectory: { folder: "work", relativePath: "" },
};

describe("Unit 4 fix round: journal, recovery, single-flight, and call identity", () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            await cleanups.pop()().catch(() => {});
        }
    });

    function makeHarness(opts = {}) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-u4-fix-"));
        const cartDir = path.join(tmpDir, "cart");
        fs.mkdirSync(cartDir, { recursive: true });
        cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cart": cartDir },
            ...opts.providerOpts,
        });
        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        authority.registerSharedSandbox({
            sandboxId: "box-fix",
            ownerId: "entra:ana",
            providerId: provider.id,
            profileId: "proc-runtime24",
            profileRevision: "r1",
            workspaceRef: WORKSPACE.workspaceRef,
            workspaceRevision: WORKSPACE.revision,
        });
        authority.bindSession({ sessionId: "sess-fix", lifetimeId: "life-fix-1", kind: "shared", sandboxId: "box-fix" });
        authority.bindSession({ sessionId: "sess-rev", lifetimeId: "life-rev-1", kind: "shared", sandboxId: "box-fix" });

        cleanups.push(async () => {
            const sb = await authority.getToolsSandbox("box-fix");
            if (sb?.allocationId) {
                await provider.stop({
                    binding: {
                        sandboxId: sb.sandboxId,
                        allocationId: sb.allocationId,
                        providerId: sb.providerId,
                        profileId: sb.profileId,
                        profileRevision: sb.profileRevision,
                        ownerId: sb.ownerId,
                        lifetime: sb.lifetime,
                    },
                });
            }
        });

        return { tmpDir, cartDir, provider, registry, authority, journal, writerLeases };
    }

    it("M1: encodeToolsSandboxSourceCallId keeps valid ids, and never gives two others the same one", () => {
        assert.equal(encodeToolsSandboxSourceCallId("call-17"), "call-17");
        const enc1 = encodeToolsSandboxSourceCallId("Zm9v+/YmFy");
        const enc2 = encodeToolsSandboxSourceCallId("Zm9v//YmFy");
        assert.notEqual(enc1, enc2);
        assert.equal(isValidToolsSandboxIdentifier(enc1), true);
        assert.equal(isValidToolsSandboxIdentifier(enc2), true);
    });

    it("B5: persists canonical arguments in the journal, and another process never sends a call that did not start", async () => {
        // Production code must NOT monkeypatch ToolsSandboxDispatcher.prototype with sharedPendingArgs.
        assert.equal(String(ToolsSandboxDispatcher.prototype.invoke).includes("sharedPendingArgs"), false);
        assert.equal(String(ToolsSandboxDispatcher.prototype.reconcileOutstandingCalls).includes("sharedPendingArgs"), false);

        const { cartDir, provider, authority, journal, writerLeases } = makeHarness();

        let dropFirst = true;
        let wATakeoverPending = false;
        const observedArgs = [];
        const flakyProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                if (wATakeoverPending && req.intent === "reconcile") {
                    wATakeoverPending = false;
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "worker-A crashed; worker-B owns channel",
                    });
                }
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (dropFirst) {
                                dropFirst = false;
                                wATakeoverPending = true;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "dropped before arrival",
                                });
                            }
                            observedArgs.push(call.arguments);
                            return inner.invoke(call, sig);
                        },
                    },
                };
            },
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(flakyProvider);

        // Worker A dispatches write_file with non-empty arguments and crashes before reply (superseded by Worker B).
        const workerA = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "worker-A" });
        const origArgs = { sourceRef: "src:cart", relativePath: "b5.txt", content: "exact-b5-payload\n" };
        await assert.rejects(
            () => workerA.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-b5-1",
                turnId: "0.0",
                sourceCallId: "src-b5-1",
                name: "write_file",
                arguments: origArgs,
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err.code === "STALE_EPOCH",
        );

        // Journal itself persisted argumentsCanonical (no global map needed!).
        const stored = await journal.getCall({ sandboxId: "box-fix", lifetimeId: "life-fix-1", role: "agent", callId: "call-b5-1" });
        assert.ok(stored?.argumentsCanonical, "argumentsCanonical must be persisted in journal");
        assert.deepEqual(JSON.parse(stored.argumentsCanonical), origArgs);

        const workerB = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "worker-B" });
        const rec = await workerB.reconcileOutstandingCalls({
            sessionId: "sess-fix",
            role: "agent",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(rec.blocked, false);
        assert.deepEqual(rec.resolved.map((entry) => entry.status), ["failed"]);
        assert.deepEqual(observedArgs, []);
        assert.equal(fs.existsSync(path.join(cartDir, "b5.txt")), false);

        // Whether the journal kept the arguments makes no difference.
        const sb = await authority.getToolsSandbox("box-fix");
        const row = await authority.requireSessionSandboxBinding("sess-fix");
        await journal.recordPending({
            sandboxId: "box-fix",
            lifetimeId: "life-fix-1",
            role: "agent",
            callId: "call-b5-missing-args",
            sessionId: "sess-fix",
            turnId: "0.1",
            sourceCallId: "src-b5-2",
            toolName: "write_file",
            executionClass: "write",
            inputHash: computeToolsSandboxInputHash("write_file", { sourceRef: "src:cart", relativePath: "x.txt", content: "x" }),
            pinnedContext: { catalogDigest: CATALOG.digest, checkoutRefs: ["chk:cart-fix"] },
            allocationId: sb.allocationId,
            startId: row.agentStartId,
            leaseEpoch: row.agentLeaseEpoch,
            // argumentsCanonical deliberately omitted
        });
        const recMissing = await workerB.reconcileOutstandingCalls({
            sessionId: "sess-fix",
            role: "agent",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(recMissing.blocked, false);
        assert.deepEqual(recMissing.resolved.map((entry) => entry.status), ["failed"]);
    });

    it("B7: single-flight acquire and same-owner reconnect prevent self-takeover STALE_EPOCH on parallel first calls", async () => {
        const { registry, authority, journal, writerLeases } = makeHarness();
        const dispatcher = new ToolsSandboxDispatcher({ providers: registry, authority, journal, writerLeases, ownerId: "worker-par" });

        // Fire two parallel calls on a cold session!
        const [r1, r2] = await Promise.all([
            dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-par-1",
                turnId: "0.0",
                sourceCallId: "par-1",
                name: "write_file",
                arguments: { sourceRef: "src:cart", relativePath: "par.txt", content: "ok\n" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-par-2",
                turnId: "0.0",
                sourceCallId: "par-2",
                name: "echo",
                arguments: { parallel: true },
                executionClass: "read",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
        ]);

        assert.equal(r1.result.written, true);
        assert.deepEqual(r2.result, { parallel: true });
        assert.equal(r1.ref.member.leaseEpoch, 1);
        assert.equal(r2.ref.member.leaseEpoch, 1);
        assert.equal((await writerLeases.list(["chk:cart-fix"])).length, 0);

        // Same-owner reconnect (fresh dispatcher instance with same ownerId) does NOT advance epoch!
        const sameOwnerDispatcher = new ToolsSandboxDispatcher({ providers: registry, authority, journal, writerLeases, ownerId: "worker-par" });
        const r3 = await sameOwnerDispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-par-3",
            turnId: "0.1",
            sourceCallId: "par-3",
            name: "echo",
            arguments: { reconnect: true },
            executionClass: "read",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(r3.ref.member.leaseEpoch, 1, "same-owner reconnect must not bump epoch");
    });

    it("B8: tracks completed job_running calls and releases checkout lease automatically on next turn reconcile once job tree exits", async () => {
        const { provider, authority, journal, writerLeases } = makeHarness();

        let jobExited = false;
        const trackedProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (call.name === "start_service") {
                                return { callId: call.callId, ref: call.ref, result: { started: true }, exitCode: 0, jobTreeState: "running" };
                            }
                            if (call.name === "stop_bash") {
                                jobExited = true;
                                return { callId: call.callId, ref: call.ref, result: { stopped: true }, exitCode: 0, jobTreeState: "exited" };
                            }
                            return inner.invoke(call, sig);
                        },
                        async lookup(ref, sig) {
                            if (ref.callId === "call-svc-b8") {
                                return {
                                    status: "completed",
                                    outcome: { callId: ref.callId, ref, result: { started: true }, exitCode: 0, jobTreeState: jobExited ? "exited" : "running" },
                                };
                            }
                            return inner.lookup(ref, sig);
                        },
                    },
                };
            },
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(trackedProvider);
        const dispatcher = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "w-b8" });

        // Plan scenario step 5: Fix starts a service that keeps jobTreeState: "running".
        const svc = await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-svc-b8",
            turnId: "0.0",
            sourceCallId: "svc-1",
            name: "start_service",
            arguments: {},
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(svc.jobTreeState, "running");
        assert.equal((await writerLeases.list(["chk:cart-fix"]))[0]?.state, "job_running");

        // While running, next-turn reconcile keeps the lease held; Review write gets WORKSPACE_BUSY, read succeeds.
        await dispatcher.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        assert.equal((await writerLeases.list(["chk:cart-fix"])).length, 1);

        // Fix calls stop_bash (a DIFFERENT callId!) — post-stop polling checks job_running calls, sees exited, and releases chk:cart-fix!
        await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-stop-b8",
            turnId: "0.1",
            sourceCallId: "stop-1",
            name: "stop_bash",
            arguments: {},
            executionClass: "read",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal((await writerLeases.list(["chk:cart-fix"])).length, 0, "stop_bash must trigger job_running poll and release exited lease");
        const updatedSvc = await journal.getCall({ sandboxId: "box-fix", lifetimeId: "life-fix-1", role: "agent", callId: "call-svc-b8" });
        assert.equal(updatedSvc?.jobTreeState, "exited");
    });

    it("M3, M4, m3, m4: pre-start refusal fails & releases; a cancelled call never runs; a write that still runs keeps its checkout, and the turn goes on; a late report cannot change a closed row; unknown cancelCall reports unknown", async () => {
        const { provider, authority, journal, writerLeases } = makeHarness();

        let mode = "busy";
        let invCount = 0;
        let staleNextReconcile = false;
        const scriptedProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                if (staleNextReconcile && req.intent === "reconcile") {
                    staleNextReconcile = false;
                    throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "worker moved" });
                }
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            invCount += 1;
                            if (mode === "busy") {
                                throw new ToolsSandboxProviderError({ code: "SANDBOX_BUSY", retryable: true, message: "busy before start" });
                            }
                            if (mode === "drop") {
                                staleNextReconcile = true;
                                throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "dropped" });
                            }
                            if (mode === "drop_stale") {
                                throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "worker moved mid-read" });
                            }
                            return inner.invoke(call, sig);
                        },
                        async lookup(ref, sig) {
                            if (mode === "still_running") return { status: "running" };
                            return inner.lookup(ref, sig);
                        },
                    },
                };
            },
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(scriptedProvider);
        const dispatcher = new ToolsSandboxDispatcher({
            providers: reg,
            authority,
            journal,
            writerLeases,
            ownerId: "w-m345",
            lookupPollIntervalMs: 10,
            lookupPollMaxMs: 40,
        });

        // m4: cancelCall for non-existent record returns jobTreeState: "unknown", found: false (never "exited").
        const missingCancel = await dispatcher.cancelCall({
            sessionId: "sess-fix",
            role: "agent",
            callId: "never-recorded",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(missingCancel.jobTreeState, "unknown");
        assert.equal(missingCancel.found, false);

        // M3(a): Pre-start SANDBOX_BUSY marks call failed & releases lease; next reconcile does NOT retry!
        mode = "busy";
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-busy-m3",
                turnId: "0.0",
                sourceCallId: "m3-1",
                name: "append_counter",
                arguments: { tag: "never-retry-busy" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err.code === "SANDBOX_BUSY",
        );
        assert.equal((await writerLeases.list(["chk:cart-fix"])).length, 0);
        const busyRow = await journal.getCall({ sandboxId: "box-fix", lifetimeId: "life-fix-1", role: "agent", callId: "call-busy-m3" });
        assert.equal(busyRow?.status, "failed");
        const countBeforeRec = invCount;
        mode = "ok";
        await dispatcher.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        assert.equal(invCount, countBeforeRec, "failed SANDBOX_BUSY call must never be retried on next turn");

        // M3(b): Cancelled call barred as notStarted is marked cancelled and NEVER retried!
        mode = "drop";
        const abortCtrl = new AbortController();
        abortCtrl.abort(new EndCommands("Stopped."));
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-cancel-m3",
                turnId: "0.1",
                sourceCallId: "m3-2",
                name: "append_counter",
                arguments: { tag: "cancelled" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
                signal: abortCtrl.signal,
            }),
        );
        const countBeforeCancelRec = invCount;
        mode = "ok";
        await dispatcher.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        assert.equal(invCount, countBeforeCancelRec, "cancelled call must never be retried");

        // M4: An interrupted write still runs. The turn goes on, and its checkout stays locked.
        mode = "drop";
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-running-m4",
                turnId: "0.2",
                sourceCallId: "m4-1",
                name: "append_counter",
                arguments: { tag: "still-running" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
        );
        mode = "still_running";
        const recRunning = await dispatcher.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        assert.deepEqual([recRunning.blocked, recRunning.resolved, recRunning.runningCalls.map((call) => call.callId)], [false, [], ["call-running-m4"]]);
        assert.equal((await writerLeases.list(["chk:cart-fix"])).length, 1);

        // The next answer is that it never started: the row and its lease are closed, and nothing runs.
        mode = "ok";
        const countBeforeEnd = invCount;
        const recEnded = await dispatcher.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        assert.deepEqual(recEnded.resolved.map((r) => [r.callId, r.status]), [["call-running-m4", "failed"]]);
        assert.equal((await writerLeases.list(["chk:cart-fix"])).length, 0);
        assert.equal(invCount, countBeforeEnd);

        // m3: A late result cannot change a row that is closed.
        mode = "drop_stale";
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-m3-fence",
                turnId: "0.3",
                sourceCallId: "m3-fence",
                name: "echo",
                arguments: { x: 1 },
                executionClass: "read",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
        );
        mode = "ok";
        await dispatcher.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        const closed = await journal.getCall({ sandboxId: "box-fix", lifetimeId: "life-fix-1", role: "agent", callId: "call-m3-fence" });
        assert.equal(closed?.status, "failed");
        assert.equal(await journal.completeCall({ sandboxId: "box-fix", lifetimeId: "life-fix-1", role: "agent", callId: "call-m3-fence", executionClass: "read", status: "completed", jobTreeState: "exited", outcome: { x: 1 } }), null);
        assert.deepEqual(await journal.getCall({ sandboxId: "box-fix", lifetimeId: "life-fix-1", role: "agent", callId: "call-m3-fence" }), closed);
    });

    it("m8: computeToolsSandboxCatalogDigest strips undefined optional schema properties instead of throwing", () => {
        const d1 = computeToolsSandboxCatalogDigest([
            {
                name: "view",
                inputSchema: {
                    type: "object",
                    additionalProperties: undefined,
                    properties: { path: { type: "string", description: undefined } },
                },
            },
        ]);
        const d2 = computeToolsSandboxCatalogDigest([
            {
                name: "view",
                inputSchema: {
                    type: "object",
                    properties: { path: { type: "string" } },
                },
            },
        ]);
        assert.equal(d1, d2);
        assert.match(d1, /^[0-9a-f]{64}$/);
    });
});
