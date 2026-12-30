/**
 * Job 8 Part A RED -> GREEN Real PostgreSQL 16 test suite:
 *   - D7-M1: a cancel does not reach the command through a channel of a newer start (`U1 !== B0`), and one that the old start
 *     accepted proves nothing. While the sandbox says that the command runs, its tree stays "running" and its checkout locked. A refusal that no retry can change leaves
 *     the tree "unknown", with the same lock.
 *   - The observer: `STALE_EPOCH` does nothing; `START_CHANGED` that recovers after 1 fresh re-acquire settles cleanly;
 *     `START_CHANGED` that persists leaves the tree "unknown", and the lock. (tools-sandbox-job9-pg.test.js checks that nobody asks in another way.)
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);

const OWNER = { provider: "aad", subject: "user-job8" };
const AGENT_TOOLS = [
    { name: "bash", parameters: { type: "object" } },
    { name: "view", parameters: { type: "object" } },
];

function makeWorkspace(checkoutRef) {
    return {
        workspaceRef: `ws:j8:${checkoutRef}`,
        revision: `wrev-${checkoutRef}`,
        folders: [{
            name: "work",
            sourceRef: `src:${checkoutRef}`,
            checkoutRef,
            readOnly: false,
            required: true,
        }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

describe("a command of an earlier start of the program (Real PG16)", () => {
    it("D7-M1 (PG16): while a command of an earlier start may still run, no cancel proves its end: it keeps its tree and its lock", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let currentStartId = "start-B0";
            let cancelCalls = 0;
            const provider = {
                id: "fake-d7m1",
                async listProfiles() {
                    return [{
                        profileId: "prof-d7",
                        revision: "r1",
                        label: "D7-M1",
                        accessSummary: "isolated",
                        modes: ["shared", "dedicated"],
                        available: true,
                        programs: ["bash", "view"],
                        supportsBackground: true,
                        idleTimeoutSeconds: 300,
                    }];
                },
                async acquire(req) {
                    const startId = currentStartId;
                    return {
                        kind: "managed",
                        startId,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                if (call.callId === "c-d7-bg") {
                                    return { callId: call.callId, ref: call.ref, result: { shellId: "srv-1" }, exitCode: 0, jobTreeState: "running" };
                                }
                                return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                            },
                            async lookup() {
                                // Registry answers unknown/running for surviving B0 orphan job!
                                return { status: "unknown", jobTreeState: "running" };
                            },
                            async cancel() {
                                cancelCalls += 1;
                                // Provider no-op cancel returns success without throwing START_CHANGED!
                                return { cancelled: true };
                            },
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-d7m1",
                stopPollMaxMs: 60,
                lookupPollIntervalMs: 20,
            });

            /** What the row says, and the lock of its checkout. */
            const stateOf = async (sandboxId, lifetimeId, callId, ref) => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId, lifetimeId, role: "agent", callId });
                return [status, jobTreeState, ...(await catalog.listCheckoutWriterLeases({ checkoutRefs: [ref] })).map((lease) => lease.leaseState)];
            };

            const id = `d7m1-${crypto.randomUUID().slice(0, 6)}`;
            const checkoutRef = `chk-${id}`;
            const ws = makeWorkspace(checkoutRef);
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: "fake-d7m1", profileId: "prof-d7", profileRevision: "r1",
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);
            const cat = {
                ref: buildToolsSandboxCatalogRef("prof-d7", "r1", "agent"),
                digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
                tools: AGENT_TOOLS,
            };

            // 1. Start background write on start-B0 -> completed/running, checkout lease job_running.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-d7-bg", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "dev-server &" }, executionClass: "write", catalog: cat, workspace: ws,
            });

            // 2. Simulate channel recreation to newer start U1, AND a subsequent read call on U1 so
            //    the dispatcher holds a LIVE CACHED invoke handle on start-U1!
            disp.drainChannel(sid, bind.lifetimeId, "agent");
            currentStartId = "start-U1";
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-d7-read-u1", turnId: "t2", sourceCallId: "s2",
                name: "view", arguments: {}, executionClass: "read", catalog: cat, workspace: ws,
            });

            // 3. Explicit cancelCall(c-d7-bg) with live cached handle on start-U1 (U1 !== B0)!
            //    Cancel cannot reach B0's job and the look says that it runs.
            const cRes = await disp.cancelCall({
                sessionId: sid, role: "agent", callId: "c-d7-bg", catalog: cat, workspace: ws,
            });
            expect(cRes.jobTreeState).toBe("running");
            expect(cancelCalls, "no cancel goes to a start that never got the call").toBe(0);
            expect(await stateOf(sb.sandboxId, bind.lifetimeId, "c-d7-bg", checkoutRef)).toEqual(["completed", "running", "job_running"]);

            // 4. D7-M1 second shape: stale cached handle on B0 where cancel() returns { cancelled: true }
            //    without throwing, then 1st lookup() throws START_CHANGED -> re-acquire U1 -> lookup() says that it runs.
            const id2 = `d7m1b-${crypto.randomUUID().slice(0, 6)}`;
            const chk2 = `chk-${id2}`;
            const ws2 = makeWorkspace(chk2);
            let st2 = "start-B0";
            let threwOnce = false;
            const prov2 = {
                id: "fake-d7m1b",
                async listProfiles() {
                    return [{
                        profileId: "prof-d7", revision: "r1", label: "D7-M1b", accessSummary: "isolated",
                        modes: ["shared", "dedicated"], available: true, programs: ["bash"],
                        supportsBackground: true, idleTimeoutSeconds: 300,
                    }];
                },
                async acquire(req) {
                    const s = st2;
                    return {
                        kind: "managed", startId: s,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) { return { callId: call.callId, ref: call.ref, result: { shellId: "srv-2" }, exitCode: 0, jobTreeState: "running" }; },
                            async cancel() { return { cancelled: true }; },
                            async lookup() {
                                if (!threwOnce) {
                                    threwOnce = true;
                                    st2 = "start-U1";
                                    throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "restarted during cancel" });
                                }
                                return { status: "unknown", jobTreeState: "running" };
                            },
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const reg2 = new ToolsSandboxProviderRegistry();
            reg2.register(prov2);
            const disp2 = new ToolsSandboxDispatcher({
                providers: reg2.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-d7m1b",
                stopPollMaxMs: 60,
                lookupPollIntervalMs: 20,
            });
            const r2 = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id2}`, owner: OWNER, name: `sb-${id2}`, inputHash: `ih-${id2}`,
                providerId: "fake-d7m1b", profileId: "prof-d7", profileRevision: "r1",
            });
            const sb2 = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: r2.sandbox.sandboxId, workspaceRef: ws2.workspaceRef, workspaceRevision: ws2.revision,
            });
            const sid2 = `sess-${id2}`;
            await catalog.createSession(sid2, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb2.sandboxId } });
            const bind2 = await catalog.requireSessionSandboxBinding(sid2);
            await disp2.invoke({
                sessionId: sid2, role: "agent", callId: "c-d7-bg2", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg2" }, executionClass: "write", catalog: cat, workspace: ws2,
            });
            await disp2.cancelCall({ sessionId: sid2, role: "agent", callId: "c-d7-bg2", catalog: cat, workspace: ws2 });
            expect(await stateOf(sb2.sandboxId, bind2.lifetimeId, "c-d7-bg2", chk2)).toEqual(["completed", "running", "job_running"]);

            // 5. OBM1-B1b: cached handle on newer start U1 != B0 where BOTH initial poll lookup AND
            //    fresh re-acquire confirmation lookup throw a refusal that no retry changes: nobody can say what became of it.
            const id3 = `obm1b1b-${crypto.randomUUID().slice(0, 6)}`;
            const chk3 = `chk-${id3}`;
            const ws3 = makeWorkspace(chk3);
            let st3 = "start-B0";
            const prov3 = {
                id: "fake-obm1b1b",
                async listProfiles() {
                    return [{
                        profileId: "prof-d7", revision: "r1", label: "OBM1-B1b", accessSummary: "isolated",
                        modes: ["shared", "dedicated"], available: true, programs: ["bash", "view"],
                        supportsBackground: true, idleTimeoutSeconds: 300,
                    }];
                },
                async acquire(req) {
                    const s = st3;
                    return {
                        kind: "managed", startId: s,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                if (call.callId === "c-b1b-bg") {
                                    return { callId: call.callId, ref: call.ref, result: { shellId: "srv-3" }, exitCode: 0, jobTreeState: "running" };
                                }
                                return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                            },
                            async cancel() { return { cancelled: true }; },
                            async lookup() {
                                throw new ToolsSandboxProviderError({ code: "CATALOG_MISMATCH", retryable: false, message: "unrecoverable refusal on U1" });
                            },
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const reg3 = new ToolsSandboxProviderRegistry();
            reg3.register(prov3);
            const disp3 = new ToolsSandboxDispatcher({
                providers: reg3.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-obm1b1b",
                stopPollMaxMs: 60,
                lookupPollIntervalMs: 20,
            });
            const r3 = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id3}`, owner: OWNER, name: `sb-${id3}`, inputHash: `ih-${id3}`,
                providerId: "fake-obm1b1b", profileId: "prof-d7", profileRevision: "r1",
            });
            const sb3 = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: r3.sandbox.sandboxId, workspaceRef: ws3.workspaceRef, workspaceRevision: ws3.revision,
            });
            const sid3 = `sess-${id3}`;
            await catalog.createSession(sid3, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb3.sandboxId } });
            const bind3 = await catalog.requireSessionSandboxBinding(sid3);
            await disp3.invoke({
                sessionId: sid3, role: "agent", callId: "c-b1b-bg", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg3" }, executionClass: "write", catalog: cat, workspace: ws3,
            });
            // Warm cached handle on newer start U1 without re-acquiring inside cancelCall yet!
            disp3.drainChannel(sid3, bind3.lifetimeId, "agent");
            st3 = "start-U1";
            await disp3.invoke({
                sessionId: sid3, role: "agent", callId: "c-b1b-read-u1", turnId: "t2", sourceCallId: "s2",
                name: "view", arguments: {}, executionClass: "read", catalog: cat, workspace: ws3,
            });
            await disp3.cancelCall({ sessionId: sid3, role: "agent", callId: "c-b1b-bg", catalog: cat, workspace: ws3 });
            expect(await stateOf(sb3.sandboxId, bind3.lifetimeId, "c-b1b-bg", chk3)).toEqual(["completed", "unknown", "job_running"]);
        } finally {
            await catalog.close();
        }
    });

    it("The observer on START_CHANGED once, START_CHANGED again, and STALE_EPOCH (PG16)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // The observer on PG16:
            //    - START_CHANGED once -> re-acquires fresh handle -> 2nd lookup answers exited -> the command ended, and its lock is free.
            //    - Persistent START_CHANGED on BOTH lookups -> nobody can say what became of the command, so its lock stays.
            //    - STALE_EPOCH -> does nothing!
            let obsMode = "start_changed_once_then_exited";
            let obsStartId = "st-obs-2";
            let lookupAttempt = 0;
            const obsProvider = {
                id: "fake-obs8",
                async listProfiles() {
                    return [{
                        profileId: "prof-obs8",
                        revision: "r1",
                        label: "Obs8",
                        accessSummary: "isolated",
                        modes: ["shared", "dedicated"],
                        available: true,
                        programs: ["bash", "view"],
                        supportsBackground: true,
                        idleTimeoutSeconds: 300,
                    }];
                },
                async acquire(req) {
                    return {
                        kind: "managed",
                        startId: obsStartId,
                        workspaceRevision: req.workspace?.revision ? req.workspace.revision : null,
                        catalogDigest: req.catalog?.digest ? req.catalog.digest : null,
                        sandbox: {
                            async invoke(call) {
                                return { callId: call.callId, ref: call.ref, result: { shellId: call.callId }, exitCode: 0, jobTreeState: "running" };
                            },
                            async lookup() {
                                lookupAttempt += 1;
                                if (obsMode === "start_changed_once_then_exited") {
                                    if (lookupAttempt === 1) {
                                        throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "first start changed" });
                                    }
                                    return { status: "unknown", jobTreeState: "exited" };
                                }
                                if (obsMode === "persistent_start_changed") {
                                    throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "persistent start changed" });
                                }
                                throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "stale epoch" });
                            },
                            async cancel() {},
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(obsProvider);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-obs8",
            });
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "fake-obs8" ? obsProvider : null),
                listLocalProviderIds: () => ["fake-obs8"],
                observeIntervalMs: 1_000,
            });
            const cat = {
                ref: buildToolsSandboxCatalogRef("prof-obs8", "r1", "agent"),
                digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
                tools: AGENT_TOOLS,
            };

            async function seedObs(tag) {
                const id = `obs8-${tag}-${crypto.randomUUID().slice(0, 6)}`;
                const checkoutRef = `chk-${id}`;
                const ws = makeWorkspace(checkoutRef);
                const res = await catalog.reserveSharedToolsSandbox({
                    requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                    providerId: "fake-obs8", profileId: "prof-obs8", profileRevision: "r1",
                });
                const sb = await catalog.completeSharedToolsSandboxRetention({
                    sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
                });
                const sid = `sess-${id}`;
                await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
                const bind = await catalog.requireSessionSandboxBinding(sid);
                obsStartId = "st-obs-1";
                await disp.invoke({
                    sessionId: sid, role: "agent", callId: `c-${tag}`, turnId: "t1", sourceCallId: `s-${tag}`,
                    name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: cat, workspace: ws,
                });
                obsStartId = "st-obs-2";
                return { sb, sid, lifetimeId: bind.lifetimeId, checkoutRef };
            }

            const stateOf = async (m, callId) => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId: m.sb.sandboxId, lifetimeId: m.lifetimeId, role: "agent", callId });
                return [status, jobTreeState, ...(await catalog.listCheckoutWriterLeases({ checkoutRefs: [m.checkoutRef] })).map((lease) => lease.leaseState)];
            };

            // (a) Single START_CHANGED recovered on fresh re-acquire -> settles exited cleanly!
            const a = await seedObs("sc1");
            lookupAttempt = 0;
            obsMode = "start_changed_once_then_exited";
            await processor.observeRunningJobs();
            expect(await stateOf(a, "c-sc1")).toEqual(["completed", "exited"]);

            // (b) Persistent START_CHANGED after 1 fresh re-acquire.
            const b = await seedObs("sc2");
            lookupAttempt = 0;
            obsMode = "persistent_start_changed";
            await processor.observeRunningJobs();
            expect(await stateOf(b, "c-sc2")).toEqual(["completed", "unknown", "job_running"]);

            // (c) STALE_EPOCH -> does nothing!
            const c = await seedObs("se");
            lookupAttempt = 0;
            obsMode = "stale_epoch";
            await processor.observeRunningJobs();
            expect(await stateOf(c, "c-se")).toEqual(["completed", "running", "job_running"]);
        } finally {
            await catalog.close();
        }
    });
});
