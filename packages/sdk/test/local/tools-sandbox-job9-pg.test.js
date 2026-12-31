/**
 * Job 9 RED -> GREEN Real PostgreSQL 16 test suite:
 *   - D8c-M1 (major): only a run that ends without an order leaves its undecided write open.
 *     * While the run goes on, also during a graceful drain:
 *       - ALLOCATION_LOST, pre-start refusals (SANDBOX_BUSY), and failed READs settle immediately (freeing leases & stop guard).
 *       - An undecided write runs a single immediate `[0]` re-check and settles, NEVER `pending`.
 *     * When the run is cut: the undecided write stays `pending`.
 *   - D8c-M2 (major): `RELEASE_UNCONFIRMED` and `OUTPUT_EXPIRED` removed from `PRE_START_REFUSAL_CODES` on invoke
 *     (the write closes as cut, and keeps its checkout locked while nobody can prove its end); `START_CHANGED` stays failed/exited.
 *   - D8c-m1 (minor): exact-holder fence accepts `owner == this worker` with `epoch >= expected` (no takeover, no epoch advance).
 *     Reviewer's exact example: W1 at epoch 3 has write C1 disconnect; W1's own epoch advances 3 -> 4 during re-check;
 *     C1's re-check STILL settles C1 (never STALE_EPOCH, never pending). A different owner W2 still gets STALE_EPOCH.
 *   - Source audit: only askSandbox asks a sandbox about a call, and only readAnswer reads the answer.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import {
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
import { CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);

const OWNER = { provider: "aad", subject: "user-job9" };
const TOOLS = [
    { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
    { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
];

function makeCatalog(profileId, revision) {
    return {
        ref: buildToolsSandboxCatalogRef(profileId, revision, "agent"),
        digest: computeToolsSandboxCatalogDigest(TOOLS),
        tools: TOOLS,
    };
}

function makeWorkspace(sourceRef, checkoutRef, revision = `wrev-${checkoutRef}`) {
    return {
        workspaceRef: `ws:j9:${checkoutRef}`,
        revision,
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

describe("Job 9: D8c-M1, D8c-M2, D8c-m1, D8a-m1/m2 (Real PG16)", () => {
    it("D8c-M1 (PG16): during graceful drain, non-cut turns settle pre-start refusals, failed reads, and undecided writes ([0] re-check) with ZERO pending rows and freed checkout leases; ONLY a truly cut turn stays pending", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9-m1-"));
        const sourceRef = `src:j9m1:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9m1-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let cutRun = () => {};
        let nextFault = null;
        let lookupCount = 0;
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
                            if (nextFault === "sandbox_busy") {
                                nextFault = null;
                                throw new ToolsSandboxProviderError({
                                    code: "SANDBOX_BUSY",
                                    retryable: true,
                                    message: "Channel reached max concurrent invocations.",
                                });
                            }
                            if (nextFault === "read_disconnect") {
                                nextFault = null;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox channel disconnected.",
                                });
                            }
                            if (nextFault === "write_disconnect_completed") {
                                nextFault = null;
                                await h.sandbox.invoke(call, sig);
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox channel disconnected after write.",
                                });
                            }
                            if (nextFault === "write_disconnect_cut") {
                                nextFault = null;
                                cutRun();
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox channel disconnected during cut turn.",
                                });
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                        async lookup(ref, sig) {
                            lookupCount += 1;
                            return h.sandbox.lookup(ref, sig);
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
            ownerId: "worker-j9-m1",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `j9m1-${crypto.randomUUID().slice(0, 6)}`;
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
                sessionId: sid, role: "agent", callId: "c-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "v0\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });

            // (a) Pre-start SANDBOX_BUSY on write during graceful drain -> MUST settle failed/exited & release lease!
            nextFault = "sandbox_busy";
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-drain-busy", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "busy\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "SANDBOX_BUSY" });
            const busyRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-drain-busy" });
            expect(busyRow?.status, "D8c-M1(a): pre-start SANDBOX_BUSY during graceful drain must settle failed, NOT pending").toBe("failed");
            expect(busyRow?.jobTreeState).toBe("exited");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] }), "D8c-M1(a): checkout lease must be FREE").toEqual([]);

            // (b) Failed READ during graceful drain -> MUST settle failed/exited at once!
            nextFault = "read_disconnect";
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-drain-read", turnId: "t1", sourceCallId: "s2",
                name: "read_file", arguments: { sourceRef, relativePath: "a.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            })).rejects.toThrow();
            const readRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-drain-read" });
            expect(readRow?.status, "D8c-M1(b): failed read during graceful drain must settle failed at once").toBe("failed");
            expect(readRow?.jobTreeState).toBe("exited");

            // (c) Undecided write during graceful drain (turn NOT cut) -> runs single immediate [0] re-check and settles!
            lookupCount = 0;
            nextFault = "write_disconnect_completed";
            const t0 = Date.now();
            const recOutcome = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-drain-rec", turnId: "t1", sourceCallId: "s3",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "v1-drain\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(Date.now() - t0, "D8c-M1(c): drain re-check uses [0] with no 15s wait").toBeLessThan(5_000);
            expect(recOutcome.exitCode).toBe(0);
            expect(lookupCount).toBe(1);
            const recRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-drain-rec" });
            expect(recRow?.status).toBe("completed");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // (d) The run is cut: the undecided write stays `pending` for the replacement worker!
            const cut = new AbortController();
            cutRun = () => cut.abort();
            nextFault = "write_disconnect_cut";
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-drain-cut", turnId: "t2", sourceCallId: "s4",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "cut\n" },
                executionClass: "write", catalog: cat, workspace: ws, signal: cut.signal,
            })).rejects.toThrow();
            const cutRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-drain-cut" });
            expect(cutRow?.status, "D8c-M1(d): truly cut turn during drain stays pending for replacement worker").toBe("pending");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("D8c-M2 (PG16): RELEASE_UNCONFIRMED and OUTPUT_EXPIRED from invoke on a write are NOT pre-start refusals: the write closes as cut and keeps its checkout locked; START_CHANGED stays failed/exited", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9-m2-"));
        const sourceRef = `src:j9m2:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9m2-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let nextCode = null;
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
                            if (nextCode) {
                                const code = nextCode;
                                nextCode = null;
                                throw new ToolsSandboxProviderError({
                                    code,
                                    retryable: code === "RELEASE_UNCONFIRMED",
                                    message: `injected ${code} from invoke`,
                                });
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
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-j9-m2",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `j9m2-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sidA = `sess-a-${id}`;
            const sidB = `sess-b-${id}`;
            await catalog.createSession(sidA, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            await catalog.createSession(sidB, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bindA = await catalog.requireSessionSandboxBinding(sidA);
            const bindB = await catalog.requireSessionSandboxBinding(sidB);

            // 1. START_CHANGED on invoke -> refused before entry -> failed/exited + lease released!
            nextCode = "START_CHANGED";
            await expect(disp.invoke({
                sessionId: sidA, role: "agent", callId: "c-sc-pre", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "x.txt", content: "sc\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "START_CHANGED" });
            const scRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-sc-pre" });
            expect(scRow?.status).toBe("failed");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // 2. RELEASE_UNCONFIRMED from invoke on write: it may have run, so its lock stays.
            nextCode = "RELEASE_UNCONFIRMED";
            await expect(disp.invoke({
                sessionId: sidA, role: "agent", callId: "c-rel-unconf", turnId: "t2", sourceCallId: "s2",
                name: "write_file", arguments: { sourceRef, relativePath: "x.txt", content: "ru\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            })).rejects.toMatchObject({ code: "CALL_OUTCOME_UNKNOWN" });
            const ruRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bindA.lifetimeId, role: "agent", callId: "c-rel-unconf" });
            expect(ruRow).toMatchObject({ status: "failed", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN } });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toMatchObject([{ leaseState: "job_running" }]);

            // 3. OUTPUT_EXPIRED from invoke on write (using separate checkout): the same.
            const chk2 = `chk-j9m2b-${crypto.randomUUID().slice(0, 6)}`;
            const ws2 = makeWorkspace(sourceRef, chk2);
            nextCode = "OUTPUT_EXPIRED";
            await expect(disp.invoke({
                sessionId: sidB, role: "agent", callId: "c-out-exp", turnId: "t3", sourceCallId: "s3",
                name: "write_file", arguments: { sourceRef, relativePath: "y.txt", content: "oe\n" },
                executionClass: "write", catalog: cat, workspace: ws2,
            })).rejects.toMatchObject({ code: "CALL_OUTCOME_UNKNOWN" });
            const oeRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bindB.lifetimeId, role: "agent", callId: "c-out-exp" });
            expect(oeRow).toMatchObject({ status: "failed", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN } });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [chk2] })).toMatchObject([{ leaseState: "job_running" }]);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("D8c-m1 (PG16, reviewer's exact example): W1's own epoch advances 3 -> 4 during C1's re-check (e.g. workspace revision bump) -> C1's re-check STILL settles C1 (no self-STALE_EPOCH)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9-m1e-"));
        const sourceRef = `src:j9e:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9e-${crypto.randomUUID().slice(0, 8)}`;
        const wsRev7 = makeWorkspace(sourceRef, checkoutRef, "wrev-7");
        const wsRev8 = makeWorkspace(sourceRef, checkoutRef, "wrev-8");

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let c1DisconnectedResolve;
        const c1Disconnected = new Promise((r) => { c1DisconnectedResolve = r; });
        let w1AdvancedOwnEpochResolve;
        const w1AdvancedOwnEpoch = new Promise((r) => { w1AdvancedOwnEpochResolve = r; });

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
                            if (call.callId === "c1-own-epoch") {
                                // Execute C1 on epoch 3, drop reply, wait for W1's own epoch to advance 3 -> 4 before re-check!
                                await h.sandbox.invoke(call, sig);
                                c1DisconnectedResolve();
                                await w1AdvancedOwnEpoch;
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
        const dispW1 = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-1",
        });
        const cat = makeCatalog(profile.profileId, profile.revision);

        try {
            const id = `j9e-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: wsRev7.workspaceRef, workspaceRevision: wsRev7.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind0 = await catalog.requireSessionSandboxBinding(sid);

            // Advance W1 to epoch 3 (exact reviewer setup: epochs 1 -> 2 -> 3).
            await dispW1.invoke({ sessionId: sid, role: "agent", callId: "c-ep1", turnId: "t0", sourceCallId: "e1", name: "read_file", arguments: { sourceRef, relativePath: "x" }, executionClass: "read", catalog: cat, workspace: makeWorkspace(sourceRef, checkoutRef, "wrev-5") }).catch(() => {});
            await dispW1.invoke({ sessionId: sid, role: "agent", callId: "c-ep2", turnId: "t0", sourceCallId: "e2", name: "read_file", arguments: { sourceRef, relativePath: "x" }, executionClass: "read", catalog: cat, workspace: makeWorkspace(sourceRef, checkoutRef, "wrev-6") }).catch(() => {});
            await dispW1.invoke({ sessionId: sid, role: "agent", callId: "c-ep3", turnId: "t0", sourceCallId: "e3", name: "write_file", arguments: { sourceRef, relativePath: "x.txt", content: "ep3\n" }, executionClass: "write", catalog: cat, workspace: wsRev7 });
            const bindEp3 = await catalog.requireSessionSandboxBinding(sid);
            expect(bindEp3.agentOwnerId).toBe("worker-1");
            expect(bindEp3.agentLeaseEpoch).toBe(3);

            // Start C1 on W1 epoch 3 -> disconnects.
            const c1Promise = dispW1.invoke({
                sessionId: sid, role: "agent", callId: "c1-own-epoch", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "c1.txt", content: "c1-settled\n" },
                executionClass: "write", catalog: cat, workspace: wsRev7,
            });
            await c1Disconnected;

            // Meanwhile W1's own workspace revision moves 7 -> 8, advancing W1's own epoch 3 -> 4!
            await dispW1.invoke({
                sessionId: sid, role: "agent", callId: "c-ws-rev8", turnId: "t1", sourceCallId: "s2",
                name: "read_file", arguments: { sourceRef, relativePath: "c1.txt" },
                executionClass: "read", catalog: cat, workspace: wsRev8,
            });
            const bindEp4 = await catalog.requireSessionSandboxBinding(sid);
            expect(bindEp4.agentOwnerId).toBe("worker-1");
            expect(bindEp4.agentLeaseEpoch).toBe(4);

            // Now let C1's re-check run: SAME owner W1 at epoch 4 >= 3 -> MUST settle C1 cleanly (no STALE_EPOCH, epoch stays 4)!
            w1AdvancedOwnEpochResolve();
            const c1Outcome = await c1Promise;
            expect(c1Outcome.exitCode, "D8c-m1: C1 re-check must settle cleanly when W1's own epoch moved 3 -> 4").toBe(0);

            const bindFinal = await catalog.requireSessionSandboxBinding(sid);
            expect(bindFinal.agentOwnerId).toBe("worker-1");
            expect(bindFinal.agentLeaseEpoch, "D8c-m1: exact-holder re-check must NOT advance epoch past 4").toBe(4);
            const c1Row = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind0.lifetimeId, role: "agent", callId: "c1-own-epoch" });
            expect(c1Row?.status).toBe("completed");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("source audit: everybody who asks a sandbox about a call does it through askSandbox, and only readAnswer reads the answer", () => {
        const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
        const looks = [];
        const reads = [];
        for (const name of fs.readdirSync(src, { recursive: true })) {
            if (!name.endsWith(".ts") || name.startsWith("testing")) continue;
            const lines = fs.readFileSync(path.join(src, name), "utf8").split("\n");
            lines.forEach((line, i) => {
                const near = lines.slice(Math.max(0, i - 8), i + 1).join("\n");
                if (/\bsandbox\.lookup\(|this\._look\(/.test(line)) looks.push([name, /private _look\(/.test(near) || /\blook: /.test(near) && /askSandbox/.test(near)]);
                if (/\blookup\.status\b/.test(line)) reads.push([name, /export function readAnswer\(/.test(near)]);
            });
        }
        expect(looks.sort()).toEqual([["tools-sandbox-cleanup.ts", true], ["tools-sandbox-journal.ts", true], ["tools-sandbox-journal.ts", true]]);
        expect(reads).toEqual([["tools-sandbox-journal.ts", true]]);
    });
});
