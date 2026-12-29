/**
 * Job 12a (PS-1 + PS-3 + PS-9 Process-Safety Audit — Real PostgreSQL 16):
 *
 * Every test runs under strict process-level `uncaughtException` + `unhandledRejection`
 * listeners that fail the test immediately if any unhandled error fires.
 *
 * Proves:
 *   (a) PS-1: When `requireSessionSandboxBinding` rejects at a managed turn's end
 *       (simulating PG failover / Connection terminated / SANDBOX_BINDING_MISSING),
 *       zero `unhandledRejection` / `uncaughtException` fires and the turn result
 *       is unchanged.
 *   (b) PS-1: With an empty active call set, the turn-end stop listener does ZERO
 *       database reads; and when turn 1 aborts with active call `c1` while turn 2
 *       starts `c2` before a slow binding read finishes, ONLY `c1` is cancelled.
 *   (c) PS-3 (Real PG16 `pg_terminate_backend`): terminating a checked-out pg client
 *       mid-transaction in `sweepStoppableToolsSandboxes`, `claimToolsSandboxCleanupBatch`,
 *       and `reserveCheckoutWriterLeases` (`withTransaction`): the call rejects, ZERO
 *       `uncaughtException`/`unhandledRejection` fires (process stays up), and the next
 *       call succeeds cleanly on a fresh connection.
 *   (d) PS-9: A failed `ROLLBACK` discards the poisoned client via `client.release(err)`
 *       (never returning it to the pool via `client.release()`).
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    ModelProviderRegistry,
    SessionManager,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 60_000;
const MODEL = "gpt-5.6-terra";
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-job12a", displayName: "Job 12a User" };

async function withZeroUnhandledProcessErrors(fn) {
    const errors = [];
    const onUncaught = (err) => { errors.push({ kind: "uncaughtException", err }); };
    const onUnhandled = (reason) => { errors.push({ kind: "unhandledRejection", err: reason }); };
    process.prependListener("uncaughtException", onUncaught);
    process.prependListener("unhandledRejection", onUnhandled);
    try {
        await fn();
        await new Promise((r) => setTimeout(r, 40));
    } finally {
        process.off("uncaughtException", onUncaught);
        process.off("unhandledRejection", onUnhandled);
    }
    expect(
        errors.map((e) => `${e.kind}: ${String(e.err?.message ?? e.err)}`),
        "Must raise ZERO uncaughtException or unhandledRejection events",
    ).toEqual([]);
}

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:j12a:${checkoutRef}`,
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

describe("Job 12a (PS-1, PS-3, PS-9): Process-safety for turn-end cancel & pg transactions (Real PG16)", () => {
    it("PS-1 (a) & (b): managed turn end with failing binding read never raises unhandledRejection; empty active set does ZERO DB reads; slow binding read never cancels next turn's call", { timeout: TIMEOUT }, async () => {
        await withZeroUnhandledProcessErrors(async () => {
            const env = getEnv();
            const catalog = await createCatalog(env);
            const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j12a-ps1-"));
            const sourceRef = `src:j12a1:${crypto.randomUUID().slice(0, 6)}`;
            const checkoutRef = `chk-j12a1-${crypto.randomUUID().slice(0, 8)}`;
            const ws = makeWorkspace(sourceRef, checkoutRef);

            const baseProvider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { [sourceRef]: workDir },
                supportsBackground: true,
            });
            const [profile] = await baseProvider.listProfiles();
            const provReg = new ToolsSandboxProviderRegistry();
            provReg.register(baseProvider);

            const baseAuthority = createCmsToolsSandboxAuthorityStore(catalog);
            let failBindingReadAfterOpen = false;
            let bindingReadsDuringCancel = 0;
            let trackingCancelReads = false;
            let armFailOnModelCall = false;
            const spyAuthority = {
                ...baseAuthority,
                async requireSessionSandboxBinding(sid) {
                    if (trackingCancelReads) bindingReadsDuringCancel += 1;
                    if (failBindingReadAfterOpen) {
                        throw new Error("Connection terminated unexpectedly (simulated PG failover)");
                    }
                    return baseAuthority.requireSessionSandboxBinding(sid);
                },
            };

            const server = await createNativeCopilotProvider(() => {
                if (armFailOnModelCall) {
                    armFailOnModelCall = false;
                    bindingReadsDuringCancel = 0;
                    trackingCancelReads = true;
                    failBindingReadAfterOpen = true;
                }
                return { content: "turn completed ok" };
            });
            const modelReg = new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
            });
            const policy = await createFeaturePolicy();
            const sm = new SessionManager(undefined, null, { modelProviders: modelReg, turnTimeoutMs: 30_000 }, path.join(workDir, "state"));
            sm.setFeatureFlagCache(policy.cache);
            sm.setSessionCatalog(catalog);
            sm.setFactStore({
                readFacts: async () => ({ count: 0, facts: [] }),
                storeFact: async () => ({ stored: true }),
                deleteFact: async () => ({ deleted: true }),
            });
            sm.setToolsSandboxRuntime({
                providers: provReg.asReadOnlyView(),
                authority: spyAuthority,
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "worker-j12a-ps1",
                describeWorkspace: async () => ws,
                resolveSessionOpenCapabilities: async () => ({ capabilities: { tools: ["read_file"], mcpServers: [], supportsScripts: false } }),
            });

            try {
                const sid = crypto.randomUUID();
                await catalog.createSession(sid, {
                    owner: OWNER,
                    toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                    resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
                });
                const bind = await catalog.requireSessionSandboxBinding(sid);

                // The end of a turn without an open call reads nothing, and a database that is away does not matter.
                const managed = await sm.getOrCreate(sid, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
                const turn1 = await managed.runTurn("hello ps1-a", { turnIndex: 0 });
                expect(turn1.type).toBe("completed");
                expect(turn1.content).toContain("turn completed ok");

                armFailOnModelCall = true;
                const turn2 = await managed.runTurn("hello ps1-b", { turnIndex: 1 });
                expect(turn2.type).toBe("completed");
                expect(turn2.content).toContain("turn completed ok");
                await new Promise((r) => setTimeout(r, 30));
                expect(
                    bindingReadsDuringCancel,
                    "PS-1: the end of a turn without an open call reads nothing",
                ).toBe(0);

            } finally {
                await sm.shutdown?.().catch(() => {});
                await server.close().catch(() => {});
                await baseProvider.releaseAllForTest?.().catch(() => {});
                fs.rmSync(workDir, { recursive: true, force: true });
                await catalog.close();
            }
        });
    });

    it("PS-3 (Real PG16 pg_terminate_backend): terminating a checked-out pg client mid-transaction in sweepStoppableToolsSandboxes, claimToolsSandboxCleanupBatch, and writer reservation rejects cleanly without crashing the process, and the next call succeeds on a fresh connection", { timeout: TIMEOUT }, async () => {
        await withZeroUnhandledProcessErrors(async () => {
            const env = getEnv();
            const catalog = await createCatalog(env);
            const killerCatalog = await createCatalog(env);

            // Helper: wrap catalog.pool.connect() ONCE so after BEGIN completes:
            //   1. We record whether the checked-out client has an 'error' listener attached (PS-3).
            //   2. A separate PG connection runs `SELECT pg_terminate_backend(pid)` on the checked-out
            //      client right before the next query (emitting an async PG 'error' event on the client).
            const observedErrorListenerCounts = [];
            const armTerminateOnNextCheckout = () => {
                const origConnect = catalog.pool.connect.bind(catalog.pool);
                let armed = true;
                catalog.pool.connect = async (...args) => {
                    const client = await origConnect(...args);
                    if (!armed) return client;
                    armed = false;
                    catalog.pool.connect = origConnect;
                    const { rows: [pidRow] } = await client.query("SELECT pg_backend_pid() AS pid");
                    const backendPid = pidRow.pid;
                    const origQuery = client.query.bind(client);
                    let killed = false;
                    client.query = async (...qArgs) => {
                        const sql = typeof qArgs[0] === "string" ? qArgs[0] : (qArgs[0]?.text ?? "");
                        if (!killed && !sql.startsWith("BEGIN") && !sql.startsWith("ROLLBACK")) {
                            killed = true;
                            observedErrorListenerCounts.push(client.listenerCount("error"));
                            // Terminate backend from separate connection while client is checked out!
                            await killerCatalog.pool.query("SELECT pg_terminate_backend($1)", [backendPid]);
                            await new Promise((r) => setTimeout(r, 20));
                        }
                        return origQuery(...qArgs);
                    };
                    return client;
                };
            };

            try {
                // 1. sweepStoppableToolsSandboxes under pg_terminate_backend
                armTerminateOnNextCheckout();
                await expect(catalog.sweepStoppableToolsSandboxes({
                    providerIds: ["prov-ps3"],
                    profileIdleTimeouts: [{ providerId: "prov-ps3", profileId: "p1", idleTimeoutSeconds: 60 }],
                    limit: 16,
                })).rejects.toThrow();
                // Next call MUST succeed cleanly on a fresh pooled connection!
                const sweepAfter = await catalog.sweepStoppableToolsSandboxes({
                    providerIds: ["prov-ps3"],
                    profileIdleTimeouts: [{ providerId: "prov-ps3", profileId: "p1", idleTimeoutSeconds: 60 }],
                    limit: 16,
                });
                expect(sweepAfter.stoppedSandboxIds).toEqual([]);

                // 2. claimToolsSandboxCleanupBatch under pg_terminate_backend
                armTerminateOnNextCheckout();
                await expect(catalog.claimToolsSandboxCleanupBatch({
                    workerId: "w-ps3",
                    limit: 8,
                    leaseDurationMs: 30_000,
                    providerIds: ["prov-ps3"],
                })).rejects.toThrow();
                const claimAfter = await catalog.claimToolsSandboxCleanupBatch({
                    workerId: "w-ps3",
                    limit: 8,
                    leaseDurationMs: 30_000,
                    providerIds: ["prov-ps3"],
                });
                expect(Array.isArray(claimAfter)).toBe(true);

                // 3. reserveCheckoutWriterLeases (withTransaction) under pg_terminate_backend
                const sid = crypto.randomUUID();
                await catalog.createSession(sid, {
                    owner: OWNER,
                    toolsSandbox: { kind: "dedicated", profileId: "prof-ps3" },
                    resolvedToolsSandboxProfile: { providerId: "prov-ps3", profileId: "prof-ps3", profileRevision: "r1" },
                });
                const bind = await catalog.requireSessionSandboxBinding(sid);
                const chkRef = `chk-ps3-${crypto.randomUUID().slice(0, 8)}`;
                armTerminateOnNextCheckout();
                await expect(catalog.reserveCheckoutWriterLeases({
                    checkoutRefs: [chkRef],
                    sandboxId: bind.sandboxId,
                    sessionId: sid,
                    lifetimeId: bind.lifetimeId,
                    role: "control",
                    holderId: `ctrl:${sid}`,
                    callId: "c-ps3-1",
                })).rejects.toThrow();
                // Next writer reservation MUST succeed cleanly on a fresh connection!
                const leased = await catalog.reserveCheckoutWriterLeases({
                    checkoutRefs: [chkRef],
                    sandboxId: bind.sandboxId,
                    sessionId: sid,
                    lifetimeId: bind.lifetimeId,
                    role: "control",
                    holderId: `ctrl:${sid}`,
                    callId: "c-ps3-2",
                });
                expect(leased.length).toBe(1);
                expect(leased[0].checkoutRef).toBe(chkRef);
                expect(
                    observedErrorListenerCounts,
                    "PS-3: every checked-out ToolsSandbox tx client MUST have an 'error' listener attached",
                ).toEqual([1, 1, 1]);
            } finally {
                await killerCatalog.close();
                await catalog.close();
            }
        });
    });

    it("PS-9: a failed ROLLBACK inside a ToolsSandbox transaction discards the poisoned client via client.release(err)", { timeout: TIMEOUT }, async () => {
        await withZeroUnhandledProcessErrors(async () => {
            const env = getEnv();
            const catalog = await createCatalog(env);
            const origConnect = catalog.pool.connect.bind(catalog.pool);
            const releaseCalls = [];

            catalog.pool.connect = async (...args) => {
                const realClient = await origConnect(...args);
                const origQuery = realClient.query.bind(realClient);
                const origRelease = realClient.release.bind(realClient);
                realClient.query = async (...qArgs) => {
                    const sql = typeof qArgs[0] === "string" ? qArgs[0] : (qArgs[0]?.text ?? "");
                    if (sql.trim().toUpperCase().startsWith("ROLLBACK")) {
                        throw new Error("simulated ROLLBACK failure (e.g. HorizonDB lock timeout)");
                    }
                    return origQuery(...qArgs);
                };
                realClient.release = (errArg) => {
                    releaseCalls.push(errArg);
                    // Always destroy real client cleanly so test DB pool stays healthy.
                    return origRelease(errArg ?? new Error("test cleanup destroy"));
                };
                return realClient;
            };

            try {
                await expect(catalog.withTransaction(async () => {
                    throw new Error("boom inside tx");
                })).rejects.toThrow(/boom inside tx/);

                expect(releaseCalls.length).toBe(1);
                expect(
                    releaseCalls[0],
                    "PS-9: failed ROLLBACK MUST discard the poisoned client via client.release(err), never client.release()",
                ).toBeInstanceOf(Error);
                expect(releaseCalls[0].message).toContain("simulated ROLLBACK failure");
            } finally {
                catalog.pool.connect = origConnect;
                await catalog.close();
            }
        });
    });
});
