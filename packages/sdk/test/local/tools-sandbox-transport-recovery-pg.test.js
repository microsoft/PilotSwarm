/**
 * Job 8 Part B (`delta8`) RED -> GREEN Real PostgreSQL 16 + Reference Provider suite
 * for fault 2, found in a deployment test:
 *
 * When a managed `invoke` ends with a post-dispatch transport failure (outcome unknown,
 * e.g. `"Sandbox channel disconnected."` / `PROVIDER_UNAVAILABLE`), the dispatcher runs
 * same-turn reconcile (`intent: "reconcile"` + `lookup`) until the turn ends:
 *   1. Exact fault 2 (Shared sandbox, 2 members A & B, holder killed mid-write on A,
 *      NO further prompt to A): within the bound the sandbox stops, A's call closes as cut (not `pending`), and its
 *      lock stays until the release of the pod. Then B writes, and nobody confirms anything. A's write never runs twice.
 *   2. Same-turn recovered `completed` outcome: blipped reply after execution recovers and
 *      returns the exact completed outcome in the same turn, freeing the checkout with 1 execution.
 *   3. No answer until the turn ends: the row stays `pending`. A manual stop ends the call, and B is free with NO prompt to A.
 *   4. `STALE_EPOCH` and worker-aborted `signal` preserve `pending` for Worker 2 (L5 safety).
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { CALL_MAY_STILL_RUN, EndCommands } from "../../dist/tools-sandbox-call-end.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";

// The first case waits about 50 seconds for a lost holder.
const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);

const OWNER = { provider: "aad", subject: "user-delta8" };
const OWNER_PRINCIPAL = { subject: "user-delta8", provider: "aad", email: "user-delta8@example.invalid" };

const TOOLS = [
    { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
    { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
    { name: "spawn_tree", parameters: { type: "object" } },
];

function makeCatalog(profileId, revision) {
    return {
        ref: buildToolsSandboxCatalogRef(profileId, revision, "agent"),
        digest: computeToolsSandboxCatalogDigest(TOOLS),
        tools: TOOLS,
    };
}

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:d8:${checkoutRef}`,
        revision: `wrev-${checkoutRef}`,
        folders: [{
            name: "work",
            sourceRef,
            checkoutRef,
            readOnly: false,
            required: true,
        }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

describe("Job 8 Part B (delta8): Same-turn post-dispatch transport recovery (Real PG16 + SupervisedProcessToolsSandboxProvider)", () => {
    it("1 (fault-2): Shared sandbox, holder killed mid-write on A with transport disconnect, NO prompt to A -> the call asks on until it hears of the loss, then it closes as cut; the release of the pod frees B, A ran once", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-f2-"));
        const sourceRef = `src:d8:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        // Wrap reference provider to reproduce the exact fault 2 wire sequence:
        //   - When holder is killed mid-write, the open invoke RPC fails immediately with
        //     PROVIDER_UNAVAILABLE ("Sandbox channel disconnected."), BEFORE kubelet reports ALLOCATION_LOST.
        //   - First reconcile acquire hits 1 transient PROVIDER_UNAVAILABLE (simulating the 9 s pod_not_found delay),
        //     then delegates to the real dead SupervisedProcessToolsSandboxProvider which throws ALLOCATION_LOST!
        let simulateDisconnectOnInvoke = false;
        let transientReconcileAcquiresLeft = 0;
        let invokeAttempts = 0;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                if (req.intent === "reconcile" && transientReconcileAcquiresLeft > 0) {
                    transientReconcileAcquiresLeft -= 1;
                    throw new ToolsSandboxProviderError({
                        code: "PROVIDER_UNAVAILABLE",
                        retryable: true,
                        message: "Sandbox channel temporarily unavailable while pod terminates.",
                    });
                }
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            invokeAttempts += 1;
                            if (simulateDisconnectOnInvoke && call.callId === "c-a-midwrite") {
                                // Start real invoke on the supervised holder so it writes its marker line once,
                                // then kill the holder mid-call and surface the exact transport disconnect error!
                                const realP = h.sandbox.invoke(call, sig).catch(() => {});
                                await new Promise((r) => setTimeout(r, 150));
                                await baseProvider.closeHolderStdinForTest(req.binding.allocationId);
                                await realP;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox channel disconnected.",
                                });
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (id) => (id === baseProvider.id ? baseProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
        });

        const dispA = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-A",
        });
        const dispB = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-B",
            acquireStoppingMaxWaitMs: 200,
            acquireStoppingPollMs: 50,
        });

        const cat = makeCatalog(profile.profileId, profile.revision);
        let sandboxId = null;

        try {
            const id = `d8f2-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`,
                owner: OWNER,
                name: `sb-${id}`,
                inputHash: `ih-${id}`,
                providerId: baseProvider.id,
                profileId: profile.profileId,
                profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: ws.workspaceRef,
                workspaceRevision: ws.revision,
            });
            sandboxId = sb.sandboxId;

            const sidA = `sess-a-${id}`;
            const sidB = `sess-b-${id}`;
            await catalog.createSession(sidA, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId } });
            await catalog.createSession(sidB, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId } });
            const bindA = await catalog.requireSessionSandboxBinding(sidA);

            // Both A and B run an initial call so BOTH hold warm cached handles on allocation 1 (the exact setup of that fault).
            await dispA.invoke({
                sessionId: sidA, role: "agent", callId: "c-a-init", turnId: "t0", sourceCallId: "sa0",
                name: "write_file", arguments: { sourceRef, relativePath: "a-init.txt", content: "init-a\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            await dispB.invoke({
                sessionId: sidB, role: "agent", callId: "c-b-init", turnId: "t0", sourceCallId: "sb0",
                name: "write_file", arguments: { sourceRef, relativePath: "b-init.txt", content: "init-b\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });

            // Now A runs a long write, holder dies mid-write, invoke throws "Sandbox channel disconnected.",
            // and 1 transient reconcile acquire fires before ALLOCATION_LOST.
            simulateDisconnectOnInvoke = true;
            transientReconcileAcquiresLeft = 1;
            const invokeAttemptsBefore = invokeAttempts;
            const cut = await dispA.invoke({
                sessionId: sidA, role: "agent", callId: "c-a-midwrite", turnId: "t1", sourceCallId: "sa1",
                name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: `d8-${id}`, durationMs: 2000 },
                executionClass: "write", catalog: cat, workspace: ws, signal: new AbortController().signal,
            }).then(() => null, (error) => error);
            expect(cut?.message).toBe(CALL_MAY_STILL_RUN);

            // A gets NO further prompt! Immediately verify durable state:
            const stateNow = async () => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-a-midwrite" });
                return [(await catalog.getToolsSandbox(sandboxId)).computeState, status, jobTreeState,
                    ...(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).map((lease) => lease.leaseState)];
            };
            expect(await stateNow()).toEqual(["stopping", "failed", "unknown", "job_running"]);
            expect(invokeAttempts - invokeAttemptsBefore, "fault-2: A's write must NEVER be sent twice").toBe(1);

            // B tries a write on the SAME checkout while the pod stops (still NO prompt to A!): it may try again later.
            await expect(dispB.invoke({
                sessionId: sidB, role: "agent", callId: "c-b-after-loss", turnId: "t1", sourceCallId: "sb1",
                name: "write_file", arguments: { sourceRef, relativePath: "b-after.txt", content: "b-after\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "SANDBOX_BUSY", retryable: true });

            // The release of the lost pod proves the end of A's command and frees its lock (NO prompt to A, no click!).
            await cleanup.drain();
            expect(await stateNow()).toEqual(["stopped", "failed", "exited"]);

            // Now B writes cleanly on the freshly minted replacement allocation!
            simulateDisconnectOnInvoke = false;
            const resB = await dispB.invoke({
                sessionId: sidB, role: "agent", callId: "c-b-after-release", turnId: "t2", sourceCallId: "sb2",
                name: "write_file", arguments: { sourceRef, relativePath: "b-after-release.txt", content: "b-free\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(resB.exitCode).toBe(0);
            expect(fs.readFileSync(path.join(workDir, "b-after-release.txt"), "utf8")).toContain("b-free");
            expect(cut.code, "the call heard of the loss").toBe("ALLOCATION_LOST");
        } finally {
            if (sandboxId) {
                await baseProvider.releaseAllForTest?.().catch(() => {});
            }
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("2 (same-turn completed recovery): transport disconnect after execution recovers completed outcome in the same turn with 1 execution and frees checkout", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-rec-"));
        const sourceRef = `src:d8r:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8r-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let invokeCount = 0;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            invokeCount += 1;
                            // Execute for real in the supervised holder, then drop the reply on the wire!
                            await h.sandbox.invoke(call, sig);
                            throw new ToolsSandboxProviderError({
                                code: "PROVIDER_UNAVAILABLE",
                                retryable: true,
                                message: "Sandbox channel disconnected right after execution.",
                            });
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-rec",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8rec-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Must recover the completed outcome in the SAME turn without throwing or running twice!
            const outcome = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-blip-1", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "blip.txt", content: "once-only\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(outcome.exitCode).toBe(0);
            expect(invokeCount).toBe(1);
            expect(fs.readFileSync(path.join(workDir, "blip.txt"), "utf8").trim().split("\n")).toEqual(["once-only"]);
            const stored = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-blip-1",
            });
            expect(stored?.status).toBe("completed");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("3 (no answer until the turn ends): the call asks on, and then says that it may still run; a manual stop frees B without a prompt to A", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-unk-"));
        const sourceRef = `src:d8u:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8u-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let failReconcile = false;
        let reconcileTries = 0;
        const turn = new AbortController();
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                if (req.intent === "reconcile" && failReconcile) {
                    reconcileTries += 1;
                    if (reconcileTries === 2) turn.abort(new EndCommands("Stopped."));
                    throw new ToolsSandboxProviderError({
                        code: "PROVIDER_UNAVAILABLE",
                        retryable: true,
                        message: "still unreachable",
                    });
                }
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            if (failReconcile && call.callId === "c-undecided") {
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox channel disconnected.",
                                });
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: providers.asReadOnlyView() });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (id) => (id === baseProvider.id ? baseProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
        });
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-unk",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8unk-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sidA = `sess-ua-${id}`;
            const sidB = `sess-ub-${id}`;
            await catalog.createSession(sidA, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            await catalog.createSession(sidB, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bindA = await catalog.requireSessionSandboxBinding(sidA);

            failReconcile = true;
            await expect(disp.invoke({
                sessionId: sidA, role: "agent", callId: "c-undecided", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "u.txt", content: "u\n" },
                executionClass: "write", catalog: cat, workspace: ws, signal: turn.signal,
            })).rejects.toMatchObject({ code: "CALL_OUTCOME_UNKNOWN", message: CALL_MAY_STILL_RUN });

            expect(reconcileTries).toBe(2);
            const rowA = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-undecided",
            });
            expect(rowA).toMatchObject({ status: "cancelled", jobTreeState: "unknown" });
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] }))[0]?.leaseState).toBe("job_running");

            // Manual stop + release of the pod (NO prompt to A!) frees B!
            failReconcile = false;
            const sbBeforeStop = await catalog.getToolsSandbox(sb.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, {
                sandboxId: sb.sandboxId,
                version: sbBeforeStop.version,
            });
            await cleanup.drain();
            expect(await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-undecided" }))
                .toMatchObject({ status: "cancelled", jobTreeState: "exited", outcome: { error: CALL_MAY_STILL_RUN } });
            const resB = await disp.invoke({
                sessionId: sidB, role: "agent", callId: "c-ub-free", turnId: "t2", sourceCallId: "s2",
                name: "write_file", arguments: { sourceRef, relativePath: "ub.txt", content: "free-after-stop\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(resB.exitCode).toBe(0);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("4 (L5 safety): STALE_EPOCH during post-dispatch reconcile or aborted worker signal leaves call pending so Worker 2 recovers it", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-l5-"));
        const sourceRef = `src:d8l5:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8l5-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let throwStaleOnReconcile = false;
        let dropReplyOnce = true;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                if (req.intent === "reconcile" && throwStaleOnReconcile) {
                    throwStaleOnReconcile = false;
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "superseded by Worker 2",
                    });
                }
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            const out = await h.sandbox.invoke(call, sig);
                            if (dropReplyOnce && call.callId === "c-stale-l5") {
                                dropReplyOnce = false;
                                throwStaleOnReconcile = true;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "channel disconnected during takeover",
                                });
                            }
                            return out;
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const w1 = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-l5-1",
        });
        const w2 = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-l5-2",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8l5-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            await expect(w1.invoke({
                sessionId: sid, role: "agent", callId: "c-stale-l5", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "l5.txt", content: "once\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "STALE_EPOCH" });

            // Call stays pending (NOT prematurely marked unknown) so Worker 2 recovers it cleanly!
            const pending = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-stale-l5",
            });
            expect(pending?.status).toBe("pending");

            const rec = await w2.reconcileOutstandingCalls({ sessionId: sid, role: "agent", catalog: cat, workspace: ws });
            expect(rec.blocked).toBe(false);
            expect(rec.resolved).toHaveLength(1);
            expect(rec.resolved[0]?.status).toBe("completed");
            expect(fs.readFileSync(path.join(workDir, "l5.txt"), "utf8")).toBe("once\n");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("5 (fault 1, exact repro on PG16): dead CLI process -> list_bash ('Executor faulted after dispatch') and read_bash ('Channel executor is not active') settle as failed/exited immediately; activeCallCount=0 and manual stop succeeds (no 409 WORKSPACE_BUSY)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-f1-"));
        const sourceRef = `src:d8f1:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8f1-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let nextFault = null;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            if (nextFault === "executor_faulted_after_dispatch") {
                                nextFault = null;
                                throw new ToolsSandboxError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: false,
                                    message: "Executor faulted after dispatch; call outcome is unknown. Do not replay.",
                                });
                            }
                            if (nextFault === "channel_executor_inactive") {
                                nextFault = null;
                                throw new ToolsSandboxProviderError({
                                    code: "START_CHANGED",
                                    retryable: false,
                                    message: "Channel executor is not active; re-acquire required.",
                                });
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: providers.asReadOnlyView() });
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-f1",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8f1-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Warm up channel on allocation 1.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-f1-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "w.txt", content: "ok\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });

            // 1. Exact fault-1 read #1: "Executor faulted after dispatch; call outcome is unknown. Do not replay."
            nextFault = "executor_faulted_after_dispatch";
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-f1-list-bash", turnId: "t1", sourceCallId: "s1",
                name: "read_file", arguments: { sourceRef, relativePath: "w.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            })).rejects.toThrow(/Executor faulted after dispatch/);

            // 2. Exact fault-1 read #2: "Channel executor is not active; re-acquire required."
            nextFault = "channel_executor_inactive";
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-f1-read-bash", turnId: "t1", sourceCallId: "s2",
                name: "read_file", arguments: { sourceRef, relativePath: "w.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({
                code: "START_CHANGED",
                message: expect.stringMatching(/^This call did not start, so nothing of it ran\. If it is still needed, run it again\. Reason: START_CHANGED: /),
                details: expect.objectContaining({
                    providerMessage: expect.stringMatching(/Channel executor is not active/),
                }),
            });

            // NO further prompt to S1! Both read rows MUST be failed/exited, activeCallCount=0, and manual stop MUST succeed!
            for (const cid of ["c-f1-list-bash", "c-f1-read-bash"]) {
                const row = await catalog.getManagedToolCall({
                    sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: cid,
                });
                expect(row?.status, `fault-1: ${cid} must be settled as failed, NEVER pending`).toBe("failed");
                expect(row?.jobTreeState, `fault-1: ${cid} must have job_tree_state=exited so stop guard is clear`).toBe("exited");
            }
            const members = await catalog.listToolsSandboxMembers(sb.sandboxId);
            const mS1 = members.find((m) => m.sessionId === sid);
            expect(mS1?.activeCallCount, "fault-1: activeCallCount must be 0").toBe(0);

            // Manual stop MUST succeed (NEVER 409 WORKSPACE_BUSY 'has active tool calls or running background jobs')!
            const sbCur = await catalog.getToolsSandbox(sb.sandboxId);
            const stopRes = await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, {
                sandboxId: sb.sandboxId,
                version: sbCur.version,
            });
            expect(["stopping", "stopped"]).toContain(stopRes.state);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("6 (Exhaustive invoke error-class matrix + unconditional finally guard on PG16): EVERY AKS & reference provider error settles reads (failed/exited, stop guard clear) and writes (failed/exited pre-dispatch; post-dispatch cut, with its lock), leaving ZERO pending rows; STALE_EPOCH is the sole exemption", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-mat-"));
        const sourceRef = `src:d8m:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8m-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let injectedAction = null;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            if (injectedAction) {
                                const act = injectedAction;
                                injectedAction = null;
                                return act(call, h);
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                        async lookup() {
                            return { status: "unknown", jobTreeState: "unknown" };
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: providers.asReadOnlyView() });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (id) => (id === baseProvider.id ? baseProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
        });
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-matrix",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8m-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Warm allocation.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-m-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "m.txt", content: "ok\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });

            // A. Pre-dispatch refusal classes (BOTH read AND write -> failed/exited, leases released, zero pending).
            const preDispatchCases = [
                ["start_changed_inactive", () => { throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "Channel executor is not active; re-acquire required." }); }],
                ["start_changed_mismatch", () => { throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "Call ref startId does not match active executor." }); }],
                ["start_changed_identity", () => { throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "Channel executor start identity changed." }); }],
                ["sandbox_busy", () => { throw new ToolsSandboxProviderError({ code: "SANDBOX_BUSY", retryable: true, message: "Channel reached max concurrent invocations." }); }],
                ["catalog_mismatch", () => { throw new ToolsSandboxProviderError({ code: "CATALOG_MISMATCH", retryable: false, message: "Sandbox executor did not produce a valid catalog digest." }); }],
                ["profile_unavailable", () => { throw new ToolsSandboxProviderError({ code: "PROFILE_UNAVAILABLE", retryable: false, message: "Profile unavailable." }); }],
                ["workspace_unavailable", () => { throw new ToolsSandboxProviderError({ code: "WORKSPACE_UNAVAILABLE", retryable: true, message: "Workspace unavailable." }); }],
                ["call_conflict", () => { throw new ToolsSandboxProviderError({ code: "CALL_CONFLICT", retryable: false, message: "Call attempt was previously barred as notStarted." }); }],
                ["invalid_input_service", () => { throw new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message: "Invalid input from invoke." }); }],
            ];

            for (const [label, fn] of preDispatchCases) {
                for (const cls of ["read", "write"]) {
                    const callId = `c-pre-${label}-${cls}`;
                    injectedAction = fn;
                    await expect(disp.invoke({
                        sessionId: sid, role: "agent", callId, turnId: "t1", sourceCallId: `s-${callId}`,
                        name: cls === "read" ? "read_file" : "write_file",
                        arguments: cls === "read"
                            ? { sourceRef, relativePath: "m.txt" }
                            : { sourceRef, relativePath: "m.txt", content: `${label}\n` },
                        executionClass: cls, catalog: cat, workspace: ws,
                    })).rejects.toThrow();
                    const row = await catalog.getManagedToolCall({
                        sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId,
                    });
                    expect(row?.status, `pre-dispatch ${label} (${cls}) must settle failed, never pending`).toBe("failed");
                    expect(row?.jobTreeState, `pre-dispatch ${label} (${cls}) must have jobTreeState=exited`).toBe("exited");
                    expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] }), `pre-dispatch ${label} (${cls}) must release checkout lease`).toEqual([]);
                }
            }

            // B. Post-dispatch failures & malformed return on READS -> ALL settle failed/exited immediately, stop guard clear!
            const postDispatchReadCases = [
                ["executor_faulted", () => { throw new ToolsSandboxError({ code: "PROVIDER_UNAVAILABLE", retryable: false, message: "Executor faulted after dispatch; call outcome is unknown. Do not replay." }); }],
                ["channel_disconnected", () => { throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "Sandbox channel disconnected." }); }],
                ["request_timed_out", () => { throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "Sandbox request \"invoke\" timed out after 30000ms." }); }],
                ["request_aborted", () => { throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "Sandbox request \"invoke\" aborted." }); }],
                ["output_expired", () => { throw new ToolsSandboxProviderError({ code: "OUTPUT_EXPIRED", retryable: false, message: "Output expired." }); }],
                ["release_unconfirmed", () => { throw new ToolsSandboxProviderError({ code: "RELEASE_UNCONFIRMED", retryable: true, message: "Release unconfirmed." }); }],
                ["untyped_error", () => { throw new Error("unexpected socket reset"); }],
                ["malformed_result_ref", (call) => ({ callId: "wrong-id", ref: { ...call.ref, callId: "wrong-id" }, exitCode: 0, jobTreeState: "exited", result: {} })],
            ];

            for (const [label, fn] of postDispatchReadCases) {
                const callId = `c-post-read-${label}`;
                injectedAction = fn;
                await expect(disp.invoke({
                    sessionId: sid, role: "agent", callId, turnId: "t2", sourceCallId: `s-${callId}`,
                    name: "read_file", arguments: { sourceRef, relativePath: "m.txt" },
                    executionClass: "read", catalog: cat, workspace: ws,
                })).rejects.toThrow();
                const row = await catalog.getManagedToolCall({
                    sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId,
                });
                expect(row?.status, `post-dispatch read ${label} must settle failed immediately`).toBe("failed");
                expect(row?.jobTreeState, `post-dispatch read ${label} must set jobTreeState=exited`).toBe("exited");
            }

            // Verify stop guard is 100% clear after ALL read failures + pre-dispatch write refusals!
            const membersAfterReads = await catalog.listToolsSandboxMembers(sb.sandboxId);
            expect(membersAfterReads.find((m) => m.sessionId === sid)?.activeCallCount).toBe(0);

            // C. Post-dispatch executor fault + untyped error + malformed return on WRITES -> cut (NEVER pending). Each one keeps
            //    the lock, and a manual stop ends them all!
            const postDispatchWriteCases = [
                ["executor_faulted", () => { throw new ToolsSandboxError({ code: "PROVIDER_UNAVAILABLE", retryable: false, message: "Executor faulted after dispatch; call outcome is unknown. Do not replay." }); }],
                ["untyped_error", () => { throw new Error("unexpected socket reset"); }],
                ["malformed_result_ref", (call) => ({ callId: "wrong-id", ref: { ...call.ref, callId: "wrong-id" }, exitCode: 0, jobTreeState: "exited", result: {} })],
            ];
            const writes = async () => await Promise.all(postDispatchWriteCases.map(async ([label]) => {
                const row = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: `c-post-write-${label}` });
                return row && `${row.status}, ${row.jobTreeState}`;
            }));
            const locks = async () => (await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).map((lease) => lease.leaseState);
            for (const [label, fn] of postDispatchWriteCases) {
                const callId = `c-post-write-${label}`;
                injectedAction = fn;
                await expect(disp.invoke({
                    sessionId: sid, role: "agent", callId, turnId: "t3", sourceCallId: `s-${callId}`,
                    name: "write_file", arguments: { sourceRef, relativePath: "m.txt", content: `${label}\n` },
                    executionClass: "write", catalog: cat, workspace: ws,
                })).rejects.toMatchObject({ code: "CALL_OUTCOME_UNKNOWN", message: CALL_MAY_STILL_RUN });
                expect(await locks()).toEqual(["job_running"]);
            }
            expect(await writes()).toEqual(["failed, unknown", "failed, unknown", "failed, unknown"]);
            const sbCur = await catalog.getToolsSandbox(sb.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: sb.sandboxId, version: sbCur.version });
            await cleanup.drain();
            expect([await writes(), await locks()]).toEqual([["failed, exited", "failed, exited", "failed, exited"], []]);

            // D. THE SOLE EXEMPTION: STALE_EPOCH leaves the row `pending` so the new owning worker reconciles!
            injectedAction = () => {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: false,
                    message: "Lease epoch was superseded while call was executing.",
                });
            };
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-stale-exempt-read", turnId: "t4", sourceCallId: "s-se",
                name: "read_file", arguments: { sourceRef, relativePath: "m.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "STALE_EPOCH" });
            const staleRow = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-stale-exempt-read",
            });
            expect(staleRow?.status, "STALE_EPOCH is the sole exemption that leaves a call pending for the new owner").toBe("pending");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("7 (PD-B1 modeler trace on PG16): two dispatchers on one member — W1 transport disconnect while W2 takes over epoch 2; W1 re-check MUST NOT steal epoch or fence active W2", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-pdb1-"));
        const sourceRef = `src:d8pb1:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8pb1-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let w1DisconnectedResolve;
        const w1Disconnected = new Promise((r) => { w1DisconnectedResolve = r; });
        let w2TookOverResolve;
        const w2TookOver = new Promise((r) => { w2TookOverResolve = r; });

        const w1Provider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            if (call.callId === "c-pdb1-w1") {
                                // Execute once in holder, then drop reply and wait for W2 to take over before re-check runs!
                                await h.sandbox.invoke(call, sig);
                                w1DisconnectedResolve();
                                await w2TookOver;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox channel disconnected.",
                                });
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                    },
                };
            },
        };

        const regW1 = new ToolsSandboxProviderRegistry();
        regW1.register(w1Provider);
        const regW2 = new ToolsSandboxProviderRegistry();
        regW2.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const dispW1 = new ToolsSandboxDispatcher({
            providers: regW1.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-1",
        });
        const dispW2 = new ToolsSandboxDispatcher({
            providers: regW2.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-2",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8pb1-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind0 = await catalog.requireSessionSandboxBinding(sid);

            // 1. W1 dispatches write on epoch 1 -> hangs at disconnect boundary.
            const w1Promise = dispW1.invoke({
                sessionId: sid, role: "agent", callId: "c-pdb1-w1", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "pdb1.txt", content: "w1-once\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            await w1Disconnected;

            // 2. W2 takes over the session's agent channel (owner=worker-2, epoch=2) and acquires invoke handle!
            await dispW2.invoke({
                sessionId: sid, role: "agent", callId: "c-pdb1-w2-read", turnId: "t2", sourceCallId: "s2",
                name: "read_file", arguments: { sourceRef, relativePath: "pdb1.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            });
            const bindAfterW2 = await catalog.requireSessionSandboxBinding(sid);
            expect(bindAfterW2.agentOwnerId).toBe("worker-2");
            expect(bindAfterW2.agentLeaseEpoch).toBe(2);

            // 3. Release W1 so its post-dispatch re-check executes NOW!
            //    W1 MUST stop with STALE_EPOCH and MUST NEVER steal epoch 3 or overwrite worker-2!
            w2TookOverResolve();
            await expect(w1Promise).rejects.toMatchObject({ code: "STALE_EPOCH" });

            const bindAfterW1Recheck = await catalog.requireSessionSandboxBinding(sid);
            expect(bindAfterW1Recheck.agentOwnerId, "PD-B1: stale W1 re-check must NOT steal ownership from active W2").toBe("worker-2");
            expect(bindAfterW1Recheck.agentLeaseEpoch, "PD-B1: stale W1 re-check must NOT advance epoch past W2's epoch 2").toBe(2);

            // 4. Active W2's cached handle is NOT fenced and W2 cleanly reconciles W1's pending call!
            const w2StillWorks = await dispW2.invoke({
                sessionId: sid, role: "agent", callId: "c-pdb1-w2-read2", turnId: "t2", sourceCallId: "s3",
                name: "read_file", arguments: { sourceRef, relativePath: "pdb1.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            });
            expect(w2StillWorks.exitCode).toBe(0);

            const w2Recon = await dispW2.reconcileOutstandingCalls({
                sessionId: sid, role: "agent", catalog: cat, workspace: ws,
            });
            expect(w2Recon.blocked).toBe(false);
            expect(w2Recon.resolved.some((r) => r.callId === "c-pdb1-w1" && r.status === "completed")).toBe(true);
            const finalRow = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bind0.lifetimeId, role: "agent", callId: "c-pdb1-w1",
            });
            expect(finalRow?.status).toBe("completed");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("8 (Stopping wait on PG16): tool call arriving while sandbox is 'stopping' waits within bound until 'stopped', mints fresh allocation, and succeeds; expires cleanly if stop exceeds bound", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-sw-"));
        const sourceRef = `src:d8sw:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8sw-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(baseProvider);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: providers.asReadOnlyView() });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (id) => (id === baseProvider.id ? baseProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
        });
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-sw",
            acquireStoppingMaxWaitMs: 3_000,
            acquireStoppingPollMs: 40,
        });
        const dispShort = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-sw-short",
            acquireStoppingMaxWaitMs: 100,
            acquireStoppingPollMs: 25,
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8sw-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });

            // 1. Warm up allocation 1, then request manual stop so sandbox enters `compute_state = 'stopping'`.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-sw-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "sw.txt", content: "v1\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            const sbBefore = await catalog.getToolsSandbox(sb.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: sb.sandboxId, version: sbBefore.version });
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState).toBe("stopping");

            // 2. Start a tool call WHILE compute_state === 'stopping', then finish cleanup 150 ms later!
            //    Must wait for 'stopped', mint allocation 2, and SUCCEED on the first try!
            const drainTimer = setTimeout(() => { void cleanup.drain(); }, 150);
            try {
                const outcome = await disp.invoke({
                    sessionId: sid, role: "agent", callId: "c-sw-wait-ok", turnId: "t1", sourceCallId: "s1",
                    name: "write_file", arguments: { sourceRef, relativePath: "sw.txt", content: "v2-after-stop\n" },
                    executionClass: "write", catalog: cat, workspace: ws,
                });
                expect(outcome.exitCode).toBe(0);
                expect(fs.readFileSync(path.join(workDir, "sw.txt"), "utf8")).toBe("v2-after-stop\n");
            } finally {
                clearTimeout(drainTimer);
            }

            // 3. Bounded wait check: stop again without draining -> dispShort (100 ms bound) fails cleanly with SANDBOX_BUSY.
            const sbBefore2 = await catalog.getToolsSandbox(sb.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: sb.sandboxId, version: sbBefore2.version });
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState).toBe("stopping");
            await expect(dispShort.invoke({
                sessionId: sid, role: "agent", callId: "c-sw-timeout", turnId: "t2", sourceCallId: "s2",
                name: "read_file", arguments: { sourceRef, relativePath: "sw.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "SANDBOX_BUSY", retryable: true });
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("9 (D8b-M1 detached-abort & worker-draining exemption + cb-m3 pinned revision preference + cb-m7 optional stop method on PG16)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d8-m1-"));
        const sourceRef = `src:d8m1:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-d8m1-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let lookupMode = "unknown";
        let abortInInvoke = false;
        let activeAbortCtrl = null;
        let isOrder = true;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            if (abortInInvoke) {
                                abortInInvoke = false;
                                activeAbortCtrl?.abort(isOrder ? new EndCommands("Stopped.") : undefined);
                                activeAbortCtrl = null;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox request \"invoke\" aborted.",
                                });
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                        async lookup() {
                            if (lookupMode === "notStarted") return { status: "notStarted" };
                            return { status: "unknown", jobTreeState: "unknown" };
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-d8m1",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `d8m1-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Warm allocation.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-d8m1-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "m1.txt", content: "ok\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });

            /** What the turn does at a Stop, while its call unwinds. */
            const endTurn = (turnId, signal) => new Promise((resolve, reject) => {
                signal.addEventListener("abort", () => disp.endCalls({ sessionId: sid, which: (call) => call.turnId === turnId, catalog: cat, workspace: ws, own: disp.channelOfTurn(signal) }).then(resolve, reject), { once: true });
            });

            // 1. Person aborts a READ mid-invoke (worker NOT draining).
            const acRead = new AbortController();
            const acReadEnded = endTurn("t1", acRead.signal);
            activeAbortCtrl = acRead;
            abortInInvoke = true;
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-abort-read", turnId: "t1", sourceCallId: "s1",
                name: "read_file", arguments: { sourceRef, relativePath: "m1.txt" },
                executionClass: "read", catalog: cat, workspace: ws, signal: acRead.signal,
            })).rejects.toThrow();
            expect(await acReadEnded).toMatchObject({ left: ["c-abort-read"] });
            const rRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-abort-read" });
            expect(rRow?.status, "D8b-M1: aborted read must settle").toBe("cancelled");
            expect(rRow?.jobTreeState, "the sandbox does not say that its process ended").toBe("unknown");

            // 2. Person aborts a WRITE mid-invoke (lookup returns notStarted on same start) -> cancelled/exited!
            const acWriteNs = new AbortController();
            const acWriteNsEnded = endTurn("t2", acWriteNs.signal);
            activeAbortCtrl = acWriteNs;
            lookupMode = "notStarted";
            abortInInvoke = true;
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-abort-write-ns", turnId: "t2", sourceCallId: "s2",
                name: "write_file", arguments: { sourceRef, relativePath: "m1.txt", content: "ns\n" },
                executionClass: "write", catalog: cat, workspace: ws, signal: acWriteNs.signal,
            })).rejects.toThrow();
            expect(await acWriteNsEnded).toMatchObject({ left: [] });
            const wNsRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-abort-write-ns" });
            expect(wNsRow?.status, "D8b-M1: aborted notStarted write settles cancelled, never pending").toBe("cancelled");
            expect(wNsRow?.jobTreeState).toBe("exited");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // 2b. Person aborts a WRITE mid-invoke while lookup stays unknown -> cancelled (NEVER pending), and its lock stays!
            const acWriteUnk = new AbortController();
            const acWriteUnkEnded = endTurn("t2b", acWriteUnk.signal);
            activeAbortCtrl = acWriteUnk;
            lookupMode = "unknown";
            abortInInvoke = true;
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-abort-write-unk", turnId: "t2b", sourceCallId: "s2b",
                name: "write_file", arguments: { sourceRef, relativePath: "m1.txt", content: "unk\n" },
                executionClass: "write", catalog: cat, workspace: ws, signal: acWriteUnk.signal,
            })).rejects.toThrow();
            expect(await acWriteUnkEnded).toMatchObject({ left: ["c-abort-write-unk"] });
            const wUnkRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-abort-write-unk" });
            expect(wUnkRow).toMatchObject({ status: "cancelled", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN } });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toMatchObject([{ leaseState: "job_running" }]);
            // A stop of the sandbox ends it.
            const sbBeforeClear = await catalog.getToolsSandbox(sb.sandboxId);
            const mgmt9 = new ToolsSandboxManagementService({ store: catalog, providers: providers.asReadOnlyView() });
            const cleanup9 = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (pid) => (pid === baseProvider.id ? baseProvider : null),
                listLocalProviderIds: () => [baseProvider.id],
            });
            await mgmt9.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: sb.sandboxId, version: sbBeforeClear.version });
            await cleanup9.drain();
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // 3. A run that is cut gives no order: its row stays pending for the replacement Worker 2!
            isOrder = false;
            const cut = new AbortController();
            activeAbortCtrl = cut;
            abortInInvoke = true;
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-draining-write", turnId: "t3", sourceCallId: "s3",
                name: "write_file", arguments: { sourceRef, relativePath: "m1.txt", content: "drain\n" },
                executionClass: "write", catalog: cat, workspace: ws, signal: cut.signal,
            })).rejects.toThrow();
            const dRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-draining-write" });
            expect(dRow?.status, "a cut leaves the call open for the replacement worker").toBe("pending");

            // 4. cb-m3: provider listing 2 revisions [r2, r1] for a sandbox pinned to r1 prefers pinned r1 when minting!
            const dualProv = {
                id: "fake-cbm3",
                async listProfiles() {
                    return [
                        { profileId: "prof-dual", revision: "r2", label: "Dual r2", accessSummary: "isolated", modes: ["shared"], available: true, programs: ["bash"], supportsBackground: true, idleTimeoutSeconds: 300 },
                        { profileId: "prof-dual", revision: "r1", label: "Dual r1", accessSummary: "isolated", modes: ["shared"], available: true, programs: ["bash"], supportsBackground: true, idleTimeoutSeconds: 300 },
                    ];
                },
                async acquire(req) {
                    return {
                        kind: "managed", startId: "st-dual-1",
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) { return { callId: call.callId, ref: call.ref, result: { rev: req.binding.profileRevision }, exitCode: 0, jobTreeState: "exited" }; },
                            async lookup() { return { status: "notStarted" }; },
                            async cancel() {},
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const dualReg = new ToolsSandboxProviderRegistry();
            dualReg.register(dualProv);
            const dualDisp = new ToolsSandboxDispatcher({
                providers: dualReg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "worker-cbm3",
            });
            const idDual = `cbm3-${crypto.randomUUID().slice(0, 6)}`;
            const wsDual = makeWorkspace(`src:${idDual}`, `chk:${idDual}`);
            const rDual = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${idDual}`, owner: OWNER, name: `sb-${idDual}`, inputHash: `ih-${idDual}`,
                providerId: "fake-cbm3", profileId: "prof-dual", profileRevision: "r1",
            });
            const sbDual = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: rDual.sandbox.sandboxId, workspaceRef: wsDual.workspaceRef, workspaceRevision: wsDual.revision,
            });
            const sidDual = `sess-${idDual}`;
            await catalog.createSession(sidDual, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sbDual.sandboxId } });
            const dualCat = makeCatalog("prof-dual", "r1");
            const dualRes = await dualDisp.invoke({
                sessionId: sidDual, role: "agent", callId: "c-dual-1", turnId: "t1", sourceCallId: "s1",
                name: "read_file", arguments: { sourceRef: `src:${idDual}`, relativePath: "x" },
                executionClass: "read", catalog: dualCat, workspace: wsDual,
            });
            expect(dualRes.result.rev, "cb-m3: mint must prefer pinned revision r1 when still listed alongside r2").toBe("r1");

            // 5. cb-m7: custom ToolsSandboxManagementStore without optional requestToolsSandboxComputeStop refuses clearly with INVALID_INPUT.
            const storeWithoutStop = {
                async getToolsSandbox() {
                    return {
                        sandboxId: "sb-no-stop", ownerId: "aad:user-delta8", lifetime: "shared",
                        name: "no-stop", providerId: baseProvider.id, profileId: profile.profileId,
                        profileRevision: profile.revision, workspaceRef: null, workspaceRevision: null,
                        computeState: "running", allocationId: "alloc-1", version: 1,
                        retiredAt: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
                    };
                },
            };
            const mgmtNoStop = new ToolsSandboxManagementService({
                store: storeWithoutStop,
                providers: providers.asReadOnlyView(),
            });
            await expect(mgmtNoStop.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: "sb-no-stop", version: 1 }))
                .rejects.toMatchObject({ code: "INVALID_INPUT" });
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });
});
