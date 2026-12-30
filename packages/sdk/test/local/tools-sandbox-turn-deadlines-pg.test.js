/**
 * Job 12c (PS-5 + Registry-level Probe Deadlines — Real PG16):
 *
 * Proves:
 *  1. Hung provider.listProfiles() (never resolves) times out at probeTimeoutMs (default 10 s) at
 *     the ToolsSandboxProviderRegistry level (covering turn path, journal acquire PS-7, create,
 *     resolveProfile, and sandbox view PS-8): runTurnV6 ends within the bound with a retryable
 *     PROVIDER_UNAVAILABLE refusal (no raw throw), and the session turn lock is free for the next turn.
 *  2. Hung provider.getExecutorCapabilities() (never resolves) times out at probeTimeoutMs at the
 *     registry level: runTurnV6 ends within the bound with retryable PROVIDER_UNAVAILABLE, and the
 *     session turn lock is free for the next turn.
 *  3. Hung workspaceProvider.describeForSandbox() (never resolves) times out at describeTimeoutMs
 *     (default 30 s) on BOTH Shared (session-proxy.ts) and Dedicated (worker.ts) turn paths, aborts
 *     the signal passed to describeForSandbox, returns retryable WORKSPACE_UNAVAILABLE (no raw throw),
 *     and leaves the session turn lock free for the next turn.
 *  4. Worker ({ kind: "null" }) session makes ZERO calls to listProfiles, getExecutorCapabilities,
 *     or describeForSandbox.
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    ModelProviderRegistry,
    PilotSwarmWorker,
    SessionManager,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxProfileSnapshot,
} from "../../dist/index.js";
import { resolveToolsSandboxExecutorCapabilities, resolveToolsSandboxSessionOpenCapabilities } from "../../dist/worker.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 45_000;
const MODEL = "gpt-5.6-terra";
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-job12c", displayName: "Job 12c User" };

function withDeadline(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`DEADLINE_EXCEEDED (${ms} ms): ${label}`)), ms);
        promise.then(
            (v) => { clearTimeout(t); resolve(v); },
            (e) => { clearTimeout(t); reject(e); },
        );
    });
}

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:j12c:${checkoutRef}`,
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

async function createTurnHarness({
    env,
    catalog,
    provider,
    workDir,
    sourceRef,
    checkoutRef,
    describeForSandbox,
    probeTimeoutMs = 180,
    describeTimeoutMs = 180,
    describeWorkspaceOverride,
}) {
    const ws = makeWorkspace(sourceRef, checkoutRef);
    const modelCalls = { count: 0 };
    const native = await createNativeCopilotProvider(() => {
        modelCalls.count += 1;
        return { content: "turn recovered ok" };
    });
    const modelReg = new ModelProviderRegistry({
        providers: [{ id: "fixture", type: "openai", baseUrl: native.baseUrl, apiKey: "synthetic", models: [MODEL] }],
    });
    const provReg = new ToolsSandboxProviderRegistry(undefined, { probeTimeoutMs });
    if (provider) provReg.register(provider);

    const sm = new SessionManager(undefined, null, { modelProviders: modelReg, turnTimeoutMs: 30_000 }, path.join(workDir, ".ps-state"));
    sm.setSessionCatalog(catalog);
    sm.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });

    const fakeWp = {
        roots: async () => [{ name: "work", path: workDir }],
        listRoots: async () => [{ name: "work", path: workDir }],
        retainForSandbox: async () => ({ ok: true, workspaceRef: ws.workspaceRef, revision: ws.revision }),
        releaseSandbox: async () => ({ ok: true, released: true }),
        describeForSandbox: describeForSandbox ?? (async () => ({
            ok: true,
            workspace: ws,
            folderSpecs: [{
                name: "work",
                root: "work",
                folder: "",
                sourceRef,
                checkoutRef,
                readOnly: false,
                required: true,
                isWorking: true,
            }],
            workingFolderName: "work",
        })),
        ensureAttached: async () => ({
            ok: true,
            path: workDir,
            strictNoFollow: true,
            repo: { strictNoFollow: true, instructionText: [] },
            homeIsWorkingFolder: false,
        }),
        attach: async () => ({
            ok: true,
            path: workDir,
            strictNoFollow: true,
            repo: { strictNoFollow: true, instructionText: [] },
            homeIsWorkingFolder: false,
        }),
        release: async () => {},
    };
    sm.setWorkspaceProvider(fakeWp);

    sm.setToolsSandboxRuntime({
        providers: provReg.asReadOnlyView(),
        authority: createCmsToolsSandboxAuthorityStore(catalog),
        journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
        ownerId: `worker-j12c-${crypto.randomUUID().slice(0, 6)}`,
        describeWorkspace: describeWorkspaceOverride ?? (async () => ws),
        resolveSessionOpenCapabilities: async (_sid, binding, openOpts) => {
            const p = binding.providerId ? provReg.get(binding.providerId) : undefined;
            if (!p) return { capabilities: { tools: [], mcpServers: [], supportsScripts: false }, listedProfiles: null };
            return await resolveToolsSandboxSessionOpenCapabilities(p, binding, openOpts);
        },
    });

    const activitiesCatalog = Object.create(catalog);
    Object.defineProperty(activitiesCatalog, "providers", { value: undefined, configurable: true });

    const activities = new Map();
    registerActivities(
        { registerActivity: (name, fn) => activities.set(name, fn) },
        sm,
        null,
        undefined,
        activitiesCatalog,
        undefined,
        env.store,
        env.cmsSchema,
        {
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            toolsSandboxDescribeTimeoutMs: describeTimeoutMs,
        },
    );
    const runTurn = activities.get("runTurnV6") ?? activities.get("runTurn");
    expect(typeof runTurn).toBe("function");

    const actCtx = {
        traceInfo() {},
        traceWarn() {},
        traceError() {},
    };

    const callTurn = (sessionId, turnIndex, prompt = "hello") => runTurn(actCtx, {
        sessionId,
        prompt,
        config: {
            model: `fixture:${MODEL}`,
            workspace: { schema: 1, root: "work" },
        },
        iteration: turnIndex,
        turnIndex,
        turnEpoch: 0,
    });

    return {
        provReg,
        sm,
        fakeWp,
        ws,
        modelCalls,
        callTurn,
        async cleanup() {
            await sm.shutdown().catch(() => {});
            await native.close().catch(() => {});
        },
    };
}

describe("Job 12c (PS-5 + Registry Bounds): turn-start describeForSandbox, listProfiles, and getExecutorCapabilities deadlines", () => {
    it("1. hung provider.listProfiles() times out at registry level (10 s default, 180 ms in test): turn ends retryable with free turn lock, next turn succeeds", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-j12c-lp-"));
        const sourceRef = `src:j12c-lp-${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk:j12c-lp-${crypto.randomUUID().slice(0, 6)}`;
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        let hangListProfiles = true;
        const provider = {
            id: baseProvider.id,
            listProfiles() {
                if (hangListProfiles) return new Promise(() => {});
                return baseProvider.listProfiles();
            },
            acquire: (req) => baseProvider.acquire(req),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        };
        const h = await createTurnHarness({ env, catalog, provider, workDir, sourceRef, checkoutRef, probeTimeoutMs: 180 });
        try {
            // Registry-level listProfiles() and resolveProfile() and get(id).listProfiles() are ALL bounded!
            await expect(
                withDeadline(h.provReg.listProfiles(), 5_000, "registry.listProfiles()"),
            ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
            await expect(
                withDeadline(h.provReg.resolveProfile("proc-runtime24"), 5_000, "registry.resolveProfile()"),
            ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
            await expect(
                withDeadline(h.provReg.get(provider.id).listProfiles(), 5_000, "registry.get(id).listProfiles()"),
            ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });

            // Seed a stopped Dedicated session on this provider.
            const sid = `sess-j12c-lp-${crypto.randomUUID().slice(0, 8)}`;
            const baseProfiles = await baseProvider.listProfiles();
            const snap = buildToolsSandboxProfileSnapshot(baseProfiles[0], null);
            await catalog.createSession(sid, {
                owner: OWNER,
                model: `fixture:${MODEL}`,
                toolsSandbox: { kind: "dedicated", profileId: baseProfiles[0].profileId },
                resolvedToolsSandboxProfile: {
                    providerId: provider.id,
                    profileId: baseProfiles[0].profileId,
                    profileRevision: baseProfiles[0].revision,
                    profileSnapshot: snap,
                },
            });

            // Turn 0 with hung listProfiles -> returns structured retryable error within bound (NO throw, NO lock leak)!
            const res1 = await withDeadline(h.callTurn(sid, 0, "first"), 8_000, "runTurnV6 with hung listProfiles");
            expect(res1.type).toBe("error");
            expect(res1.retryable).toBe(true);
            expect(String(res1.message ?? "")).toMatch(/listProfiles|timed out/i);
            expect(h.modelCalls.count).toBe(0);

            // Unblock listProfiles -> Turn 1 immediately acquires the session turn lock and succeeds!
            hangListProfiles = false;
            const res2 = await withDeadline(h.callTurn(sid, 1, "second"), 15_000, "second turn after listProfiles recovery");
            expect(res2.type).toBe("completed");
            expect(h.modelCalls.count).toBeGreaterThanOrEqual(1);
        } finally {
            await h.cleanup();
            await catalog.close();
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    });

    it("2. hung provider.getExecutorCapabilities() times out at registry level: turn ends retryable with free turn lock, next turn succeeds", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-j12c-caps-"));
        const sourceRef = `src:j12c-caps-${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk:j12c-caps-${crypto.randomUUID().slice(0, 6)}`;
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        let hangCaps = true;
        const provider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            getExecutorCapabilities() {
                if (hangCaps) return new Promise(() => {});
                return Promise.resolve({ tools: ["bash", "view"], mcpServers: [], supportsScripts: false });
            },
            acquire: (req) => baseProvider.acquire(req),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        };
        const h = await createTurnHarness({ env, catalog, provider, workDir, sourceRef, checkoutRef, probeTimeoutMs: 180 });
        try {
            // Direct registry.get(id).getExecutorCapabilities() is bounded too (PS-7 & PS-8)!
            await expect(
                withDeadline(
                    h.provReg.get(provider.id).getExecutorCapabilities({ providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" }),
                    2_000,
                    "registry.get(id).getExecutorCapabilities()",
                ),
            ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });

            const sid = `sess-j12c-caps-${crypto.randomUUID().slice(0, 8)}`;
            const baseProfiles = await baseProvider.listProfiles();
            const snap = buildToolsSandboxProfileSnapshot(baseProfiles[0], { tools: ["bash", "view"], supportsScripts: false });
            await catalog.createSession(sid, {
                owner: OWNER,
                model: `fixture:${MODEL}`,
                toolsSandbox: { kind: "dedicated", profileId: baseProfiles[0].profileId },
                resolvedToolsSandboxProfile: {
                    providerId: provider.id,
                    profileId: baseProfiles[0].profileId,
                    profileRevision: baseProfiles[0].revision,
                    profileSnapshot: snap,
                },
            });

            const res1 = await withDeadline(h.callTurn(sid, 0, "first"), 8_000, "runTurnV6 with hung getExecutorCapabilities");
            expect(res1.type).toBe("error");
            expect(res1.retryable).toBe(true);
            expect(String(res1.message ?? "")).toMatch(/getExecutorCapabilities|timed out/i);
            expect(h.modelCalls.count).toBe(0);

            hangCaps = false;
            const res2 = await withDeadline(h.callTurn(sid, 1, "second"), 15_000, "second turn after caps recovery");
            expect(res2.type).toBe("completed");
        } finally {
            await h.cleanup();
            await catalog.close();
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    });

    it("3. hung describeForSandbox() times out on BOTH Shared (session-proxy.ts) and Dedicated (worker.ts) paths, aborts signal, returns retryable WORKSPACE_UNAVAILABLE, and leaves turn lock free", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-j12c-desc-"));
        const sourceRef = `src:j12c-desc-${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk:j12c-desc-${crypto.randomUUID().slice(0, 6)}`;
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const ws = makeWorkspace(sourceRef, checkoutRef);

        // Part A: Shared sandbox path in session-proxy.ts
        let hangSharedDescribe = true;
        let sharedSignalAborted = false;
        const h = await createTurnHarness({
            env,
            catalog,
            provider: baseProvider,
            workDir,
            sourceRef,
            checkoutRef,
            describeTimeoutMs: 180,
            describeForSandbox(req) {
                if (hangSharedDescribe) {
                    req.signal?.addEventListener("abort", () => { sharedSignalAborted = true; }, { once: true });
                    // Ignore abort and never resolve: deadline MUST still fire!
                    return new Promise(() => {});
                }
                return Promise.resolve({
                    ok: true,
                    workspace: ws,
                    folderSpecs: [{
                        name: "work",
                        root: "work",
                        folder: "",
                        sourceRef,
                        checkoutRef,
                        readOnly: false,
                        required: true,
                        isWorking: true,
                    }],
                    workingFolderName: "work",
                });
            },
        });
        try {
            const baseProfiles = await baseProvider.listProfiles();
            const res = await catalog.reserveSharedToolsSandbox({
                owner: OWNER,
                requestKey: `j12c-sh-${crypto.randomUUID()}`,
                inputHash: `ih-${crypto.randomUUID()}`,
                name: `sh-j12c-${crypto.randomUUID().slice(0, 6)}`,
                providerId: baseProvider.id,
                profileId: baseProfiles[0].profileId,
                profileRevision: baseProfiles[0].revision,
                profileSnapshot: buildToolsSandboxProfileSnapshot(baseProfiles[0], null),
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: ws.workspaceRef,
                workspaceRevision: ws.revision,
            });
            const sharedSid = `sess-j12c-sh-${crypto.randomUUID().slice(0, 8)}`;
            await catalog.createSession(sharedSid, {
                owner: OWNER,
                model: `fixture:${MODEL}`,
                toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId },
            });

            const shRes1 = await withDeadline(h.callTurn(sharedSid, 0, "first-shared"), 8_000, "Shared runTurnV6 with hung describeForSandbox");
            expect(sharedSignalAborted).toBe(true);
            // Retryable refusal via refuseSandboxWorkspace (either a wait or a retryable error — NEVER raw hang/throw!).
            expect(["wait", "error"]).toContain(shRes1.type);
            expect(h.modelCalls.count).toBe(0);

            hangSharedDescribe = false;
            const shRes2 = await withDeadline(h.callTurn(sharedSid, 1, "second-shared"), 15_000, "Shared second turn after describe recovery");
            expect(shRes2.type).toBe("completed");

            // Part B: Dedicated describeWorkspace path wired by PilotSwarmWorker.start() (worker.ts:1347)
            let dedicatedSignalAborted = false;
            const dedHome = fs.mkdtempSync(path.join(os.tmpdir(), "ps-j12c-ded-w-"));
            const dedWorker = new PilotSwarmWorker({
                store: env.store,
                cmsSchema: env.cmsSchema,
                duroxideSchema: env.duroxideSchema,
                factsSchema: env.factsSchema,
                sessionStateDir: path.join(dedHome, "state"),
                disableManagementAgents: true,
                logLevel: "error",
                toolsSandboxProviders: [new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { [sourceRef]: workDir } })],
                toolsSandboxDescribeTimeoutMs: 180,
                workspaceProvider: {
                    roots: async () => [{ name: "work", path: workDir }],
                    listRoots: async () => [{ name: "work", path: workDir }],
                    describeForSandbox(req) {
                        req.signal?.addEventListener("abort", () => { dedicatedSignalAborted = true; }, { once: true });
                        return new Promise(() => {});
                    },
                    ensureAttached: async () => ({ ok: true, path: workDir }),
                    attach: async () => ({ ok: true, path: workDir }),
                    release: async () => {},
                },
            });
            try {
                await dedWorker.start();
                const dedSid = `sess-j12c-ded-${crypto.randomUUID().slice(0, 8)}`;
                await catalog.createSession(dedSid, {
                    owner: OWNER,
                    model: `fixture:${MODEL}`,
                    toolsSandbox: { kind: "dedicated", profileId: baseProfiles[0].profileId },
                    resolvedToolsSandboxProfile: {
                        providerId: baseProvider.id,
                        profileId: baseProfiles[0].profileId,
                        profileRevision: baseProfiles[0].revision,
                        profileSnapshot: buildToolsSandboxProfileSnapshot(baseProfiles[0], null),
                    },
                });
                const dedBind = await catalog.requireSessionSandboxBinding(dedSid);
                const runtime = dedWorker.sessionManager.getToolsSandboxRuntime();
                await expect(
                    withDeadline(
                        runtime.describeWorkspace(dedSid, {
                            kind: "dedicated",
                            sandboxId: dedBind.sandboxId,
                            allocationId: null,
                            providerId: baseProvider.id,
                            profileId: baseProfiles[0].profileId,
                            profileRevision: baseProfiles[0].revision,
                            ownerId: `aad:${OWNER.subject}`,
                            lifetime: "dedicated",
                            membershipState: "active",
                            workspaceRef: null,
                            workspaceRevision: null,
                        }, { schema: 1, root: "work" }, null),
                        2_500,
                        "worker.ts Dedicated describeWorkspace with hung describeForSandbox",
                    ),
                ).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE", retryable: true });
                expect(dedicatedSignalAborted).toBe(true);
            } finally {
                await dedWorker.stop().catch(() => {});
                fs.rmSync(dedHome, { recursive: true, force: true });
            }
        } finally {
            await h.cleanup();
            await catalog.close();
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    });

    it("4. Worker ({ kind: 'null' }) session makes ZERO calls to listProfiles, getExecutorCapabilities, or describeForSandbox", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-j12c-null-"));
        const sourceRef = `src:j12c-null-${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk:j12c-null-${crypto.randomUUID().slice(0, 6)}`;
        let listCalls = 0;
        let capCalls = 0;
        let describeCalls = 0;
        const provider = {
            id: "fake-spy-null",
            async listProfiles() { listCalls += 1; return []; },
            async getExecutorCapabilities() { capCalls += 1; return { tools: [], mcpServers: [], supportsScripts: false }; },
            async acquire() { throw new Error("must not be called"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const h = await createTurnHarness({
            env,
            catalog,
            provider,
            workDir,
            sourceRef,
            checkoutRef,
            describeForSandbox: async () => { describeCalls += 1; throw new Error("must not be called"); },
        });
        try {
            const nullSid = `sess-j12c-null-${crypto.randomUUID().slice(0, 8)}`;
            await catalog.createSession(nullSid, {
                owner: OWNER,
                model: `fixture:${MODEL}`,
                toolsSandbox: { kind: "null" },
            });
            const res = await withDeadline(h.callTurn(nullSid, 0, "worker-hello"), 15_000, "Worker session runTurnV6");
            expect(res.type).toBe("completed");
            expect(listCalls).toBe(0);
            expect(capCalls).toBe(0);
            expect(describeCalls).toBe(0);
        } finally {
            await h.cleanup();
            await catalog.close();
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    });

    it("5. (12c-m1) registry Proxy preserves #private-field getters on provider classes", async () => {
        class PrivateFieldProvider {
            #id;
            #profiles;
            #label;
            constructor(id, profiles, label) {
                this.#id = id;
                this.#profiles = profiles;
                this.#label = label;
            }
            get id() {
                return this.#id;
            }
            get label() {
                return this.#label;
            }
            async listProfiles() {
                return this.#profiles;
            }
            async acquire() {
                throw new Error("unused");
            }
            async releaseSession() {}
            async stop() {}
            async release() {}
        }

        const provider = new PrivateFieldProvider(
            "priv-prov",
            [{ profileId: "p-priv", displayName: "Private", revision: "rev-1", available: true, supportsDedicated: true, supportsShared: true, defaultDedicated: false, tools: ["bash"], supportsScripts: false }],
            "private-ok",
        );
        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);

        const wrapped = registry.get("priv-prov");
        expect(wrapped).toBeDefined();
        expect(wrapped.id).toBe("priv-prov");
        expect(wrapped.label).toBe("private-ok");
        const profiles = await wrapped.listProfiles();
        expect(profiles).toHaveLength(1);
        expect(profiles[0].profileId).toBe("p-priv");
    });
});
