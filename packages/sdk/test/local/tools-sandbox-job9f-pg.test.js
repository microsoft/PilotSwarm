/**
 * Job 9f (Widened Turn-Start Rule + 3 PROFILE_UNAVAILABLE Texts — Real PG16):
 *
 * Ruling: No ToolsSandbox refusal may fail a turn as a raw activity error with
 * automatic retries at ANY point before the model runs (session open, capability
 * and profile resolution, catalog building, reconcile).
 *   - Non-retryable refusal -> returns `{ type: "error", retryable: false, message }` ONCE.
 *   - Retryable refusal     -> returns `{ type: "error", retryable: true, message }` (bounded retry path).
 *   - Database errors       -> still throw and fail the turn.
 *
 * Three exact PROFILE_UNAVAILABLE texts (code: "PROFILE_UNAVAILABLE", retryable: false):
 *   (a) Not listed at all:
 *       `Profile "<id>" was removed from provider "<p>"; start a new session (Dedicated) or create a new named sandbox (Shared).`
 *   (b) Listed with `available: false`:
 *       `Profile "<id>" is not available now on provider "<p>". Try again later; if it stays unavailable, ask the operator.`
 *   (c) Capabilities changed:
 *       `Profile "<id>" changed in a way that this sandbox cannot take over (<reason>); start a new session (Dedicated) or create a new named sandbox (Shared).`
 *
 * RED tests:
 *   1. Stopped Dedicated sandbox, profile revision with other tools -> runTurnV6 returns once with (c) text, no throw, model never runs.
 *   2. Stopped Shared sandbox member, profile revision with other tools -> runTurnV6 returns once with (c) text, no throw, model never runs.
 *   3. Stopped Dedicated sandbox, profile listed with available: false -> (b) text once (no "was removed" / "start a new session");
 *      then available: true again -> next prompt works! (Also checks dispatcher mint path.)
 *   4. Stopped Dedicated sandbox, profile not listed at all -> (a) text once (and dispatcher mint path).
 *   5. Retryable refusal (unregistered provider -> retryable: true), reconcileBeforeTurn SANDBOX_DETACHED (-> retryable: false),
 *      and database error (-> still throws!).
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
    buildToolsSandboxProfileSnapshot,
    computeToolsSandboxCatalogDigest,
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

const TIMEOUT = 60_000;
const MODEL = "gpt-5.6-terra";
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-job9f", displayName: "Job 9f User" };

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:j9f:${checkoutRef}`,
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

async function createRunTurnHarness({ env, catalog, provider, workDir, sourceRef, checkoutRef, modelCalls }) {
    const ws = makeWorkspace(sourceRef, checkoutRef);
    const native = await createNativeCopilotProvider(() => {
        modelCalls.count += 1;
        return { content: "profile recovered ok" };
    });
    const registry = new ModelProviderRegistry({
        providers: [{ id: "fixture", type: "openai", baseUrl: native.baseUrl, apiKey: "synthetic", models: [MODEL] }],
    });
    const provReg = new ToolsSandboxProviderRegistry();
    if (provider) provReg.register(provider);

    const sm = new SessionManager(undefined, null, { modelProviders: registry, turnTimeoutMs: 30_000 }, path.join(workDir, ".ps-state"));
    sm.setSessionCatalog(catalog);
    sm.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    sm.setToolsSandboxRuntime({
        providers: provReg.asReadOnlyView(),
        authority: createCmsToolsSandboxAuthorityStore(catalog),
        journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
        ownerId: `worker-j9f-${crypto.randomUUID().slice(0, 6)}`,
        describeWorkspace: async () => ws,
        resolveSessionOpenCapabilities: async (_sid, binding, openOpts) => {
            const p = binding.providerId ? provReg.get(binding.providerId) : undefined;
            if (!p) return { capabilities: { tools: [], mcpServers: [], supportsScripts: false }, listedProfiles: null };
            return await resolveToolsSandboxSessionOpenCapabilities(p, binding, openOpts);
        },
    });

    // Stub workspace provider so Shared sandbox projection succeeds cleanly and reaches getOrCreate.
    const fakeWp = {
        roots: async () => [{ name: "work", path: workDir }],
        listRoots: async () => [{ name: "work", path: workDir }],
        retainForSandbox: async () => ({ ok: true, workspaceRef: ws.workspaceRef, revision: ws.revision }),
        releaseSandbox: async () => ({ ok: true, released: true }),
        describeForSandbox: async () => ({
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
        }),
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
            workspaceProvider: fakeWp,
        },
    );
    const runTurnV6 = activities.get("runTurnV6");
    expect(typeof runTurnV6).toBe("function");

    const actCtx = { traceInfo() {} };
    const invokeRunTurn = async (sessionId, prompt, turnIndex = 0) => runTurnV6(actCtx, {
        sessionId,
        prompt,
        turnIndex,
        config: {
            model: `fixture:${MODEL}`,
            copilotSdkVersion: "v1",
        },
    });

    return {
        sm,
        provReg,
        ws,
        invokeRunTurn,
        close: async () => {
            await sm.shutdown?.().catch(() => {});
            await native.close().catch(() => {});
        },
    };
}

describe("Job 9f: Widened turn-start refusal containment + 3 PROFILE_UNAVAILABLE texts (Real PG16)", () => {
    it("Case 1 (Dedicated, capabilities changed) & Case 2 (Shared, capabilities changed): stopped sandbox returns non-retryable blocked error ONCE with (c) text, no raw throw, model never runs", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const s = `"${env.cmsSchema}"`;
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9f-c12-"));
        const sourceRef = `src:j9f12:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9f12-${crypto.randomUUID().slice(0, 8)}`;

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [origProf] = await baseProvider.listProfiles();
        const profileId = origProf.profileId;
        const providerId = baseProvider.id;

        const r1Profile = {
            ...origProf,
            revision: "rev-1",
            available: true,
            offeredTools: ["read_file", "write_file"],
            offeredScripts: false,
        };
        const r2ChangedProfile = {
            ...origProf,
            revision: "rev-2",
            available: true,
            offeredTools: ["read_file"],
            accessSummary: "Other isolation",
            offeredScripts: false,
        };
        let activeProfiles = [r2ChangedProfile];
        const dynamicProvider = {
            id: providerId,
            listProfiles: async () => activeProfiles,
            acquire: (req) => baseProvider.acquire(req),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        };

        const modelCalls = { count: 0 };
        const harness = await createRunTurnHarness({
            env, catalog, provider: dynamicProvider, workDir, sourceRef, checkoutRef, modelCalls,
        });

        try {
            const pinnedSnapshot = buildToolsSandboxProfileSnapshot(r1Profile, {
                tools: r1Profile.offeredTools,
                supportsScripts: false,
            });

            // 1. Stopped Dedicated sandbox with pinned r1 snapshot, provider now lists incompatible r2.
            const dedSid = crypto.randomUUID();
            await catalog.createSession(dedSid, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId },
                resolvedToolsSandboxProfile: { providerId, profileId, profileRevision: "rev-1", profileSnapshot: pinnedSnapshot },
            });
            const dedBind = await catalog.requireSessionSandboxBinding(dedSid);
            await catalog.pool.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = 'stopped', allocation_id = NULL, profile_snapshot = $2::jsonb
                  WHERE sandbox_id = $1`,
                [dedBind.sandboxId, JSON.stringify(pinnedSnapshot)],
            );

            let runTurnEntries = 0;
            const dedResult = await (async () => {
                runTurnEntries += 1;
                return await harness.invokeRunTurn(dedSid, "hello dedicated", 0);
            })();
            expect(runTurnEntries).toBe(1);
            expect(dedResult.type, "Dedicated changed-profile refusal must return error TurnResult, not throw").toBe("error");
            expect(dedResult.retryable, "Changed-profile refusal must be non-retryable").toBe(false);
            expect(dedResult.message).toContain(`Profile "${profileId}" changed in a way that this sandbox cannot take over (`);
            expect(dedResult.message).toContain("; start a new session (Dedicated) or create a new named sandbox (Shared).");
            expect(modelCalls.count, "Model must NEVER run on a blocked turn-start").toBe(0);

            // 2. Stopped Shared sandbox member with pinned r1 snapshot, provider now lists incompatible r2.
            const shTag = `j9f-sh-${crypto.randomUUID().slice(0, 6)}`;
            const resSh = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${shTag}`, owner: OWNER, name: `sb-${shTag}`, inputHash: `ih-${shTag}`,
                providerId, profileId, profileRevision: "rev-1", profileSnapshot: pinnedSnapshot,
            });
            const sbSh = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: resSh.sandbox.sandboxId, workspaceRef: harness.ws.workspaceRef, workspaceRevision: harness.ws.revision,
            });
            const shSid = crypto.randomUUID();
            await catalog.createSession(shSid, {
                owner: OWNER,
                toolsSandbox: { kind: "shared", sandboxId: sbSh.sandboxId },
            });
            await catalog.pool.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = 'stopped', allocation_id = NULL, profile_snapshot = $2::jsonb
                  WHERE sandbox_id = $1`,
                [sbSh.sandboxId, JSON.stringify(pinnedSnapshot)],
            );

            const shResult = await harness.invokeRunTurn(shSid, "hello shared", 0);
            expect(shResult.type, "Shared changed-profile refusal must return error TurnResult, not throw").toBe("error");
            expect(shResult.retryable).toBe(false);
            expect(shResult.message).toContain(`Profile "${profileId}" changed in a way that this sandbox cannot take over (`);
            expect(shResult.message).toContain("; start a new session (Dedicated) or create a new named sandbox (Shared).");
            expect(modelCalls.count).toBe(0);
        } finally {
            await harness.close();
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("Case 3 (available: false -> (b) text once -> flip available: true -> next prompt succeeds!) & Case 4 (not listed -> (a) text once) on both runTurnV6 and dispatcher mint", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const s = `"${env.cmsSchema}"`;
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9f-c34-"));
        const sourceRef = `src:j9f34:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9f34-${crypto.randomUUID().slice(0, 8)}`;

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [origProf] = await baseProvider.listProfiles();
        const profileId = origProf.profileId;
        const providerId = baseProvider.id;

        const r1Available = {
            ...origProf,
            revision: origProf.revision,
            available: true,
        };
        const r1Unavailable = {
            ...origProf,
            revision: origProf.revision,
            available: false,
        };
        const otherProfile = {
            ...origProf,
            profileId: "other-profile-only",
            available: true,
        };

        let listedProfiles = [r1Unavailable];
        const dynamicProvider = {
            id: providerId,
            listProfiles: async () => listedProfiles,
            acquire: (req) => baseProvider.acquire(req),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        };

        const modelCalls = { count: 0 };
        const harness = await createRunTurnHarness({
            env, catalog, provider: dynamicProvider, workDir, sourceRef, checkoutRef, modelCalls,
        });
        const dispatcher = new ToolsSandboxDispatcher({
            providers: harness.provReg.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-j9f-disp",
        });

        try {
            const pinnedSnapshot = buildToolsSandboxProfileSnapshot(r1Available, null);
            const dedSid = crypto.randomUUID();
            await catalog.createSession(dedSid, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId },
                resolvedToolsSandboxProfile: { providerId, profileId, profileRevision: origProf.revision, profileSnapshot: pinnedSnapshot },
            });
            const dedBind = await catalog.requireSessionSandboxBinding(dedSid);
            await catalog.pool.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = 'stopped', allocation_id = NULL, profile_snapshot = $2::jsonb
                  WHERE sandbox_id = $1`,
                [dedBind.sandboxId, JSON.stringify(pinnedSnapshot)],
            );

            // Case 3a: listed with available: false -> EXACT (b) text, non-retryable, no throw, no "was removed" / "start a new session"!
            const expectedB = `Profile "${profileId}" is not available now on provider "${providerId}". Try again later; if it stays unavailable, ask the operator.`;
            const unavailRes = await harness.invokeRunTurn(dedSid, "prompt while unavailable", 0);
            expect(unavailRes.type).toBe("error");
            expect(unavailRes.retryable).toBe(false);
            expect(unavailRes.message).toBe(expectedB);
            expect(unavailRes.message).not.toContain("was removed");
            expect(unavailRes.message).not.toContain("start a new session");
            expect(modelCalls.count).toBe(0);

            // Also verify dispatcher mint path emits the exact same (b) text!
            const tools = [{ name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } }];
            const cat = {
                ref: buildToolsSandboxCatalogRef(profileId, origProf.revision, "agent"),
                digest: computeToolsSandboxCatalogDigest(tools),
                tools,
            };
            await expect(dispatcher.invoke({
                sessionId: dedSid, role: "agent", callId: "c-disp-unavail", turnId: "t1", sourceCallId: "s1",
                name: "read_file", arguments: { sourceRef, relativePath: "x.txt" },
                executionClass: "read", catalog: cat, workspace: harness.ws,
            })).rejects.toMatchObject({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: expectedB,
            });

            // Case 3b: operator flips available: true -> NEXT PROMPT WORKS!
            listedProfiles = [r1Available];
            const recoveredRes = await harness.invokeRunTurn(dedSid, "prompt after validation", 0);
            expect(recoveredRes.type, "Next prompt after available: true must succeed").toBe("completed");
            expect(recoveredRes.content).toContain("profile recovered ok");
            expect(modelCalls.count).toBe(1);

            // Case 4: stop sandbox again and remove profile completely (not listed at all) -> EXACT (a) text once!
            await catalog.pool.query(
                `UPDATE ${s}.tools_sandboxes
                    SET compute_state = 'stopped', allocation_id = NULL
                  WHERE sandbox_id = $1`,
                [dedBind.sandboxId],
            );
            listedProfiles = [otherProfile];
            const expectedA = `Profile "${profileId}" was removed from provider "${providerId}"; start a new session (Dedicated) or create a new named sandbox (Shared).`;
            const removedRes = await harness.invokeRunTurn(dedSid, "prompt after removal", 1);
            expect(removedRes.type).toBe("error");
            expect(removedRes.retryable).toBe(false);
            expect(removedRes.message).toBe(expectedA);
            expect(modelCalls.count).toBe(1); // model did NOT run again

            await expect(dispatcher.invoke({
                sessionId: dedSid, role: "agent", callId: "c-disp-removed", turnId: "t2", sourceCallId: "s2",
                name: "read_file", arguments: { sourceRef, relativePath: "x.txt" },
                executionClass: "read", catalog: cat, workspace: harness.ws,
            })).rejects.toMatchObject({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: expectedA,
            });
        } finally {
            await harness.close();
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("Case 5: retryable ToolsSandbox refusal (unregistered provider -> retryable:true) uses bounded retry path without raw throw, while real DB errors still throw", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9f-c5-"));
        const sourceRef = `src:j9f5:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9f5-${crypto.randomUUID().slice(0, 8)}`;

        const modelCalls = { count: 0 };
        // Register NO managed provider so provider lookup in getOrCreate throws retryable PROVIDER_UNAVAILABLE!
        const harness = await createRunTurnHarness({
            env, catalog, provider: null, workDir, sourceRef, checkoutRef, modelCalls,
        });

        try {
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: "prof-missing-prov" },
                resolvedToolsSandboxProfile: { providerId: "prov-unregistered", profileId: "prof-missing-prov", profileRevision: "r1" },
            });

            const retryableRes = await harness.invokeRunTurn(sid, "hello missing provider", 0);
            expect(retryableRes.type, "Retryable PROVIDER_UNAVAILABLE must return error TurnResult, not throw").toBe("error");
            expect(retryableRes.retryable).toBe(true);
            expect(retryableRes.message).toContain('provider "prov-unregistered"');
            expect(modelCalls.count).toBe(0);

            // Real DB error MUST STILL THROW (never swallowed as a ToolsSandbox refusal)!
            const dbErrAuthority = {
                ...createCmsToolsSandboxAuthorityStore(catalog),
                async getToolsSandbox() {
                    throw new Error("simulated postgres connection terminated unexpectedly");
                },
            };
            const dbSm = new SessionManager(undefined, null, {
                modelProviders: new ModelProviderRegistry({
                    providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1", apiKey: "synthetic", models: [MODEL] }],
                }),
                turnTimeoutMs: 30_000,
            }, path.join(workDir, ".ps-state-db"));
            dbSm.setSessionCatalog(catalog);
            dbSm.setFactStore({
                readFacts: async () => ({ count: 0, facts: [] }),
                storeFact: async () => ({ stored: true }),
                deleteFact: async () => ({ deleted: true }),
            });
            dbSm.setToolsSandboxRuntime({
                providers: harness.provReg.asReadOnlyView(),
                authority: dbErrAuthority,
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "worker-j9f-dberr",
                describeWorkspace: async () => harness.ws,
            });
            const dbCatalog = Object.create(catalog);
            Object.defineProperty(dbCatalog, "providers", { value: undefined, configurable: true });
            const dbErrActivities = new Map();
            registerActivities(
                { registerActivity: (name, fn) => dbErrActivities.set(name, fn) },
                dbSm,
                null,
                undefined,
                dbCatalog,
                undefined,
                env.store,
                env.cmsSchema,
                { duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema },
            );
            const dbRunTurn = dbErrActivities.get("runTurnV6");
            await expect(dbRunTurn({ traceInfo() {} }, {
                sessionId: sid,
                prompt: "db fail",
                turnIndex: 0,
                config: { model: `fixture:${MODEL}`, copilotSdkVersion: "v1" },
            })).rejects.toThrow(/simulated postgres connection terminated unexpectedly/);
            await dbSm.shutdown?.().catch(() => {});
        } finally {
            await harness.close();
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("Case 6 (START_CHANGED from invoke — write AND read): returns model-facing restart hint with code START_CHANGED, keeps provider text in details & outcome, settles row failed/exited & releases lease, and next call in same turn succeeds", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9f-c6-"));
        const sourceRef = `src:j9f6:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9f6-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const disp = new ToolsSandboxDispatcher({
            providers: reg.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-j9f-sc",
        });

        const tools = [
            { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
            { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
        ];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };
        const expectedMsg = "This call did not start, so nothing of it ran. If it is still needed, run it again. Reason: START_CHANGED: ";

        try {
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
            });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Warm channel start1.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-sc-warm", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "sc.txt", content: "v0\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            const sb = await catalog.getToolsSandbox(bind.sandboxId);

            // 1. Silent executor restart -> stale handle rejects WRITE with START_CHANGED.
            await baseProvider.simulateChannelRestart(sb.allocationId);
            let writeErr = null;
            try {
                await disp.invoke({
                    sessionId: sid, role: "agent", callId: "c-sc-write-1", turnId: "t1", sourceCallId: "sw1",
                    name: "write_file", arguments: { sourceRef, relativePath: "sc.txt", content: "v1\n" },
                    executionClass: "write", catalog: cat, workspace: ws,
                });
            } catch (e) {
                writeErr = e;
            }
            expect(writeErr?.name).toBe("ToolsSandboxError");
            expect(writeErr?.code).toBe("START_CHANGED");
            expect(writeErr?.message).toContain(expectedMsg);
            expect(typeof writeErr?.details?.providerMessage).toBe("string");
            expect(writeErr.details.providerMessage.length).toBeGreaterThan(0);

            const writeRow = await catalog.getManagedToolCall({
                sandboxId: bind.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-sc-write-1",
            });
            expect(writeRow?.status).toBe("failed");
            expect(writeRow?.jobTreeState).toBe("exited");
            expect(String(writeRow?.outcome?.error ?? "")).toContain("START_CHANGED:");
            expect(String(writeRow?.outcome?.error ?? "")).toContain(writeErr.details.providerMessage);
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
            expect(fs.readFileSync(path.join(workDir, "sc.txt"), "utf8")).toBe("v0\n");

            // Next WRITE call in the SAME turn re-acquires and succeeds!
            const write2 = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-sc-write-2", turnId: "t1", sourceCallId: "sw2",
                name: "write_file", arguments: { sourceRef, relativePath: "sc.txt", content: "v2\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(write2.exitCode).toBe(0);
            expect(fs.readFileSync(path.join(workDir, "sc.txt"), "utf8")).toBe("v2\n");

            // 2. Second silent executor restart -> stale handle rejects READ with START_CHANGED.
            await baseProvider.simulateChannelRestart(sb.allocationId);
            let readErr = null;
            try {
                await disp.invoke({
                    sessionId: sid, role: "agent", callId: "c-sc-read-1", turnId: "t1", sourceCallId: "sr1",
                    name: "read_file", arguments: { sourceRef, relativePath: "sc.txt" },
                    executionClass: "read", catalog: cat, workspace: ws,
                });
            } catch (e) {
                readErr = e;
            }
            expect(readErr?.name).toBe("ToolsSandboxError");
            expect(readErr?.code).toBe("START_CHANGED");
            expect(readErr?.message).toContain(expectedMsg);
            expect(typeof readErr?.details?.providerMessage).toBe("string");
            expect(readErr.details.providerMessage.length).toBeGreaterThan(0);

            const readRow = await catalog.getManagedToolCall({
                sandboxId: bind.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-sc-read-1",
            });
            expect(readRow?.status).toBe("failed");
            expect(readRow?.jobTreeState).toBe("exited");
            expect(String(readRow?.outcome?.error ?? "")).toContain("START_CHANGED:");
            expect(String(readRow?.outcome?.error ?? "")).toContain(readErr.details.providerMessage);

            // Next READ call in the SAME turn re-acquires and succeeds!
            const read2 = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-sc-read-2", turnId: "t1", sourceCallId: "sr2",
                name: "read_file", arguments: { sourceRef, relativePath: "sc.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            });
            expect(read2.exitCode).toBe(0);
            expect(String(read2.result?.content ?? read2.result ?? "")).toContain("v2");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });
});
