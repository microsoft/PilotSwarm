/**
 * Job 9g (Aborted Signals + Never Silently Consume a Prompt — Real PG16):
 *
 * Proves:
 *   - Part 3a: Choke points (`ToolsSandboxProviderRegistry.acquire` and frozen handle
 *     wrappers from `validateToolsSandboxAcquired`) refuse already-aborted signals with
 *     transient `ToolsSandboxProviderError("PROVIDER_UNAVAILABLE", retryable: true, "aborted before the call")`
 *     and NEVER enter the underlying provider.
 *   - Part 3b: After a Stop, a write whose answer did not arrive changes nothing. The row stays `pending` for the one who ends
 *     the turn.
 *   - Part 4a (NEW prompt after stopped/interrupted earlier turn): when turn-start reconcile
 *     resolves a write from an EARLIER turnId (`0.0` != current `0.1`), the model RUNS with
 *     the exact `[RECOVERED_MANAGED_TOOL_OUTCOMES] A tool call from an earlier interrupted turn...`
 *     prefix + user prompt, answers the prompt, and never re-issues the write.
 *   - Part 4b (REPLAYED turn, tried again with the same turnId): the model runs with the list of
 *     the turn's calls, and `tool.execution_complete` reaches CMS `session_events`.
 *   - Part 4b2 (NEW prompt at the index of a turn that failed for good): the text of Part 4a.
 *   - Part 4c: A write that was cut blocks no prompt. The model reads that it may still run, until its end is proven.
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    ModelProviderRegistry,
    NULL_TOOLS_SANDBOX_PROVIDER_ID,
    SessionManager,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
    validateToolsSandboxAcquired,
} from "../../dist/index.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { CALL_MAY_STILL_RUN, EndCommands } from "../../dist/tools-sandbox-call-end.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { declareTestTools } from "../helpers/identity-registry.mjs";

// Every deployment tool has an identity row.
declareTestTools("append_counter");

const TIMEOUT = 60_000;
const MODEL = "gpt-5.6-terra";
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-job9g", displayName: "Job 9g User" };

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:j9g:${checkoutRef}`,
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

describe("Job 9g: Aborted-signal choke points & never silently consuming a prompt (Real PG16)", () => {
    it("Part 3a: ToolsSandboxProviderRegistry.acquire and validateToolsSandboxAcquired wrappers refuse already-aborted signals with transient PROVIDER_UNAVAILABLE and NEVER call the provider", { timeout: TIMEOUT }, async () => {
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9g-3a-"));
        const sourceRef = `src:j9g3a:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9g3a-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);
        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        const counts = { acquire: 0, invoke: 0, lookup: 0, cancel: 0, readOutput: 0 };
        const spyProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                counts.acquire += 1;
                const h = await baseProvider.acquire(req);
                const inner = h.sandbox;
                return {
                    ...h,
                    sandbox: {
                        invoke: (c, s) => { counts.invoke += 1; return inner.invoke(c, s); },
                        lookup: (r, s) => { counts.lookup += 1; return inner.lookup(r, s); },
                        cancel: (r, s) => { counts.cancel += 1; return inner.cancel(r, s); },
                        readOutput: (o, off, lim, s) => { counts.readOutput += 1; return inner.readOutput(o, off, lim, s); },
                    },
                };
            },
        };

        const reg = new ToolsSandboxProviderRegistry();
        reg.register(spyProvider);
        const tools = [{
            name: "read_file",
            parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } },
        }];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };
        const binding = {
            sandboxId: `sb-3a-${crypto.randomUUID().slice(0, 6)}`,
            allocationId: `alloc-3a-${crypto.randomUUID().slice(0, 6)}`,
            providerId: baseProvider.id,
            profileId: profile.profileId,
            profileRevision: profile.revision,
            ownerId: "aad:user-job9g",
            lifetime: "dedicated",
        };
        const member = {
            sessionId: crypto.randomUUID(),
            lifetimeId: crypto.randomUUID(),
            role: "agent",
            leaseEpoch: 1,
        };
        const aborted = AbortSignal.abort(new Error("already aborted"));

        try {
            // 1. Registry.acquire with already-aborted signal MUST NOT enter provider.acquire!
            await expect(reg.acquire({
                binding, member, workspace: ws, catalog: cat, intent: "invoke", signal: aborted,
            })).rejects.toMatchObject({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: expect.stringMatching(/aborted before the call/i),
            });
            expect(counts.acquire, "provider.acquire must never be entered with an aborted signal").toBe(0);

            // 2. Acquire healthy managed and reconcile handles, then call EVERY wrapper method with aborted signal.
            const live = new AbortController().signal;
            const hManaged = await reg.acquire({
                binding, member, workspace: ws, catalog: cat, intent: "invoke", signal: live,
            });
            const hReconcile = await reg.acquire({
                binding, member, catalog: { ref: "", digest: "" }, intent: "reconcile", signal: live,
            });
            expect(counts.acquire).toBe(2);

            const dummyRef = {
                callId: "c-aborted",
                turnId: "0.0",
                sourceCallId: "sc-1",
                member,
                allocationId: binding.allocationId,
                startId: hManaged.startId,
                inputHash: "ih",
            };
            const dummyCall = {
                ref: dummyRef,
                name: "read_file",
                arguments: {},
                executionClass: "read",
                workspace: ws,
            };

            for (const fn of [
                () => hManaged.sandbox.invoke(dummyCall, aborted),
                () => hManaged.sandbox.lookup(dummyRef, aborted),
                () => hManaged.sandbox.cancel(dummyRef, aborted),
                () => hManaged.sandbox.readOutput("out-1", 0, 1024, aborted),
                () => hReconcile.sandbox.lookup(dummyRef, aborted),
                () => hReconcile.sandbox.cancel(dummyRef, aborted),
                () => hReconcile.sandbox.readOutput("out-1", 0, 1024, aborted),
            ]) {
                await expect(fn()).rejects.toMatchObject({
                    code: "PROVIDER_UNAVAILABLE",
                    retryable: true,
                    message: expect.stringMatching(/aborted before the call/i),
                });
            }
            expect(counts.invoke, "provider invoke must never run on aborted signal").toBe(0);
            expect(counts.lookup, "provider lookup must never run on aborted signal").toBe(0);
            expect(counts.cancel, "provider cancel must never run on aborted signal").toBe(0);
            expect(counts.readOutput, "provider readOutput must never run on aborted signal").toBe(0);

            // 3. Direct handle from validateToolsSandboxAcquired also guards aborted signal!
            let directInvokes = 0;
            const hDirect = validateToolsSandboxAcquired(
                NULL_TOOLS_SANDBOX_PROVIDER_ID,
                { binding: null, member, catalog: cat, signal: live },
                {
                    kind: "direct",
                    sandbox: {
                        invoke: async () => { directInvokes += 1; return { result: "ok" }; },
                    },
                },
            );
            await expect(hDirect.sandbox.invoke({ name: "x", arguments: {} }, aborted)).rejects.toMatchObject({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: expect.stringMatching(/aborted before the call/i),
            });
            expect(directInvokes).toBe(0);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    });

    it("Part 3b (PG16): after a Stop a write whose answer did not arrive asks no more, and says that it may still run", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9g-3b-"));
        const sourceRef = `src:j9g3b:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9g3b-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let reconciles = 0;
        let failFirstWriteTransport = true;
        const turnAbort = new AbortController();

        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                if (req.intent === "reconcile") {
                    reconciles += 1;
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "the sandbox does not answer" });
                }
                const h = await baseProvider.acquire(req);
                const inner = h.sandbox;
                return {
                    ...h,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (failFirstWriteTransport && call.callId === "c-stop-bound") {
                                failFirstWriteTransport = false;
                                // The person's Stop arrives while the write is in flight.
                                turnAbort.abort(new EndCommands("user stopped turn"));
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "write interrupted by turn stop",
                                });
                            }
                            return inner.invoke(call, sig);
                        },
                    },
                };
            },
        };

        const reg = new ToolsSandboxProviderRegistry();
        reg.register(wrappedProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const disp = new ToolsSandboxDispatcher({
            providers: reg.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-j9g-3b",
        });

        const tools = [
            { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
        ];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };

        try {
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
            });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Warm allocation.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-3b-warm", turnId: "0.0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "x.txt", content: "v0\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });

            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-stop-bound", turnId: "0.1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "x.txt", content: "v1\n" },
                executionClass: "write", catalog: cat, workspace: ws, signal: turnAbort.signal,
            })).rejects.toThrow(CALL_MAY_STILL_RUN);
            expect(reconciles).toBe(0);

            const row = await catalog.getManagedToolCall({
                sandboxId: bind.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-stop-bound",
            });
            expect(row).toMatchObject({ status: "cancelled", jobTreeState: "unknown" });
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] }))[0]?.leaseState).toBe("job_running");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("Part 4a (NEW prompt after earlier interrupted write) & Part 4b (REPLAYED turn emits visible text + CMS events) & Part 4c (after a write that was cut, every prompt runs, and the model reads that it may still run, until it ended) on Real PG16", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9g-4-"));
        const sourceRef = `src:j9g4:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9g4-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        // Capture prompts sent to model + count model requests!
        const seenUserMessages = [];
        let modelRequests = 0;
        let modelShouldCallTool = false;
        const server = await createNativeCopilotProvider((reqBody) => {
            modelRequests += 1;
            const msgs = Array.isArray(reqBody?.messages) ? reqBody.messages : [];
            const lastUser = [...msgs].reverse().find((m) => m.role === "user");
            const txt = typeof lastUser?.content === "string"
                ? lastUser.content
                : JSON.stringify(lastUser?.content ?? "");
            seenUserMessages.push(txt);
            if (modelShouldCallTool) {
                modelShouldCallTool = false;
                return {
                    tools: [{ name: "append_counter", args: { tag: "once" } }],
                };
            }
            return { content: `model answered with recovered context (req=${modelRequests})` };
        });

        const modelReg = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });

        let crashFirstReply = false;
        let worker1Killed = false;
        const flakyProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                if (worker1Killed && req.intent === "reconcile") {
                    worker1Killed = false;
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "worker-1 died before same-turn reconcile",
                    });
                }
                const h = await baseProvider.acquire(req);
                const inner = h.sandbox;
                return {
                    ...h,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            const res = await inner.invoke(call, sig);
                            if (crashFirstReply && call.name === "append_counter") {
                                crashFirstReply = false;
                                worker1Killed = true;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "worker-1 crashed after append_counter",
                                });
                            }
                            return res;
                        },
                    },
                };
            },
        };

        const provReg = new ToolsSandboxProviderRegistry();
        provReg.register(flakyProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const policy = await createFeaturePolicy();

        const makeWorkerHarness = (ownerId) => {
            const sm = new SessionManager(undefined, null, { modelProviders: modelReg, turnTimeoutMs: 30_000 }, path.join(workDir, `state-${ownerId}`));
            sm.setFeatureFlagCache(policy.cache);
            sm.setSessionCatalog(catalog);
            sm.setFactStore({
                readFacts: async () => ({ count: 0, facts: [] }),
                storeFact: async () => ({ stored: true }),
                deleteFact: async () => ({ deleted: true }),
            });
            sm.setToolsSandboxRuntime({
                providers: provReg.asReadOnlyView(),
                authority, journal, writerLeases,
                ownerId,
                describeWorkspace: async () => ws,
                resolveSessionOpenCapabilities: async () => ({ capabilities: { tools: ["append_counter"], mcpServers: [], supportsScripts: false } }),
            });
            const appendTool = {
                name: "append_counter",
                description: "Append once in sandbox",
                parameters: { type: "object", properties: { tag: { type: "string" } } },
                sandboxExecutionClass: "write",
                handler: async () => { throw new Error("must not run on worker"); },
            };
            const activitiesCatalog = Object.create(catalog);
            Object.defineProperty(activitiesCatalog, "providers", { value: undefined, configurable: true });
            const activities = new Map();
            registerActivities(
                { registerActivity: (name, fn) => activities.set(name, fn) },
                sm, null, undefined, activitiesCatalog, undefined, env.store, env.cmsSchema,
                { duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema },
            );
            return {
                sm,
                appendTool,
                runTurnV6: activities.get("runTurnV6"),
            };
        };

        const w1 = makeWorkerHarness("w1-j9g4");
        const w2 = makeWorkerHarness("w2-j9g4");

        try {
            // ── Part 4a: NEW prompt (turnIndex 1) after interrupted earlier turn (turnIndex 0) ──
            const sidNew = crypto.randomUUID();
            await catalog.createSession(sidNew, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
            });
            w1.sm.setConfig(sidNew, { model: `fixture:${MODEL}`, workingDirectory: workDir, tools: [w1.appendTool] });
            w2.sm.setConfig(sidNew, { model: `fixture:${MODEL}`, workingDirectory: workDir, tools: [w2.appendTool] });

            // Turn 0 on w1 executes append_counter (count -> 1) then crashes losing reply.
            modelShouldCallTool = true;
            crashFirstReply = true;
            const s1 = await w1.sm.getOrCreate(sidNew, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            await s1.runTurn("run append_counter", { turnIndex: 0 });
            const reqsAfterTurn0 = modelRequests;

            // NEW prompt arrives at turnIndex 1 on w2!
            const newPromptRes = await w2.runTurnV6({ traceInfo() {} }, {
                sessionId: sidNew,
                prompt: "Did the append finish? Summarize it.",
                turnIndex: 1,
                config: { model: `fixture:${MODEL}`, copilotSdkVersion: "v1" },
            });
            expect(newPromptRes.type).toBe("completed");
            expect(modelRequests, "Part 4a: NEW prompt MUST run the model (never consume prompt silently)").toBe(reqsAfterTurn0 + 1);
            expect(newPromptRes.content).toContain("model answered with recovered context");
            const lastPromptSeen = seenUserMessages[seenUserMessages.length - 1] ?? "";
            expect(lastPromptSeen).toContain("[RECOVERED_MANAGED_TOOL_OUTCOMES] A tool call from an earlier interrupted turn finished while you were away. It already ran; do not run it again. Use its result:");
            expect(lastPromptSeen).toContain("append_counter(");
            expect(lastPromptSeen).toContain("exit code 0");
            expect(lastPromptSeen).toContain("Did the append finish? Summarize it.");
            expect((await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] }))).toEqual([]);

            // ── Part 4b: REPLAYED turn (the same name) runs the model with the list of its calls ──
            const sidReplay = crypto.randomUUID();
            await catalog.createSession(sidReplay, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
            });
            w1.sm.setConfig(sidReplay, { model: `fixture:${MODEL}`, workingDirectory: workDir, tools: [w1.appendTool] });
            w2.sm.setConfig(sidReplay, { model: `fixture:${MODEL}`, workingDirectory: workDir, tools: [w2.appendTool] });

            modelShouldCallTool = true;
            crashFirstReply = true;
            const sr1 = await w1.sm.getOrCreate(sidReplay, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            await sr1.runTurn("append once on replay", { turnIndex: 0, turnName: "replayed" });
            const reqsBeforeReplay = modelRequests;

            // Replay SAME turn (turnIndex: 0) via runTurnV6 -> the model goes on, and the call's end reaches CMS.
            const replayRes = await w2.runTurnV6({ traceInfo() {} }, {
                sessionId: sidReplay,
                prompt: "append once on replay",
                turnIndex: 0,
                turnName: "replayed",
                config: { model: `fixture:${MODEL}`, copilotSdkVersion: "v1" },
            });
            expect(replayRes.type).toBe("completed");
            expect(modelRequests, "Part 4b: REPLAYED turn runs the model once").toBe(reqsBeforeReplay + 1);
            expect(replayRes.content).toContain("model answered with recovered context");
            expect(seenUserMessages.at(-1)).toContain("[RECOVERED_MANAGED_TOOL_OUTCOMES] Work in this session was interrupted.");
            expect(seenUserMessages.at(-1)).toContain("- append_counter, completed, exit code 0\n");
            expect(seenUserMessages.at(-1)).not.toContain("from an earlier interrupted turn");

            const cmsEvents = await catalog.getSessionEvents(sidReplay);
            const hasRecoveredToolEv = cmsEvents.some(
                (e) => e.eventType === "tool.execution_complete" && e.data?.recovered === true && e.data?.toolName === "append_counter",
            );
            expect(hasRecoveredToolEv, "Part 4b: recovered tool.execution_complete MUST reach CMS session_events").toBe(true);

            // ── Part 4b2: a NEW prompt at the same index, after a turn that failed for good, keeps the text of a new prompt ──
            const sidFailed = crypto.randomUUID();
            await catalog.createSession(sidFailed, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
            });
            w1.sm.setConfig(sidFailed, { model: `fixture:${MODEL}`, workingDirectory: workDir, tools: [w1.appendTool] });
            w2.sm.setConfig(sidFailed, { model: `fixture:${MODEL}`, workingDirectory: workDir, tools: [w2.appendTool] });
            modelShouldCallTool = true;
            crashFirstReply = true;
            const sf1 = await w1.sm.getOrCreate(sidFailed, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            await sf1.runTurn("append once, then fail", { turnIndex: 0, turnName: "failed" });
            await w2.runTurnV6({ traceInfo() {} }, {
                sessionId: sidFailed,
                prompt: "Please try again.",
                turnIndex: 0,
                turnName: "next",
                config: { model: `fixture:${MODEL}`, copilotSdkVersion: "v1" },
            });
            expect(seenUserMessages.at(-1)).toContain("[RECOVERED_MANAGED_TOOL_OUTCOMES] A tool call from an earlier interrupted turn finished while you were away.");
            expect(seenUserMessages.at(-1)).toContain("Please try again.");
            expect(seenUserMessages.at(-1)).not.toContain("Work in this session was interrupted");

            // ── Part 4b3: the live conversation is lost in the middle of a turn of epoch 1: the run that follows in the
            //    same attempt gets the finished write, and its own calls are recorded under epoch 1 ──
            const sidEpoch = crypto.randomUUID();
            await catalog.createSession(sidEpoch, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: profile.profileId },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision },
            });
            w2.sm.setConfig(sidEpoch, { model: `fixture:${MODEL}`, workingDirectory: workDir, tools: [w2.appendTool] });
            const open = w2.sm.getOrCreate;
            let losses = 0;
            w2.sm.getOrCreate = async function openAndLoseOnce(...args) {
                const session = await open.apply(this, args);
                if (args[0] !== sidEpoch || losses > 0) return session;
                losses += 1;
                const run = session.runTurn;
                session.runTurn = async function runAndLose(...turn) {
                    await run.apply(this, turn);
                    // The sandbox pinned its tools with its first command. This stand-in does not name its counter among them.
                    await catalog.pool.query(`UPDATE "${env.cmsSchema}".tools_sandboxes t SET profile_snapshot = jsonb_set(profile_snapshot, '{tools}', profile_snapshot->'tools' || '["append_counter"]')
                        FROM "${env.cmsSchema}".session_sandbox_bindings b WHERE b.sandbox_id = t.sandbox_id AND b.session_id = $1`, [sidEpoch]);
                    modelShouldCallTool = true;
                    return { type: "error", message: "Session not found: lost" };
                };
                return session;
            };
            modelShouldCallTool = true;
            try {
                expect((await w2.runTurnV6({ traceInfo() {} }, {
                    sessionId: sidEpoch,
                    prompt: "append in epoch 1",
                    turnIndex: 0,
                    turnName: "in-epoch-1",
                    transcriptEpoch: 1,
                    config: { model: `fixture:${MODEL}`, copilotSdkVersion: "v1" },
                })).type).toBe("completed");
            } finally {
                delete w2.sm.getOrCreate;
            }
            expect(losses).toBe(1);
            const listed = seenUserMessages.filter((text) => text.includes("append in epoch 1") && text.includes("Work in this session was interrupted"));
            expect(listed.length).toBeGreaterThan(0);
            expect(listed[0].match(/^- append_counter, completed/gm)).toHaveLength(1);
            const epochBinding = await catalog.requireSessionSandboxBinding(sidEpoch);
            const { calls } = await catalog.listManagedToolCallsOfTurns({ sandboxId: epochBinding.sandboxId, lifetimeId: epochBinding.lifetimeId, turnIds: ["in-epoch-1"], limit: 20 });
            expect(calls.map((call) => call.callId.split(":")[1])).toEqual(["1.0", "1.0"]);
            const reqsBeforeCut = modelRequests;

            // ── Part 4c: the program in the pod started again and does not know an open write: the turns go on ──
            const bindR = await catalog.requireSessionSandboxBinding(sidReplay);
            const sbR = await catalog.getToolsSandbox(bindR.sandboxId);
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: bindR.sandboxId, lifetimeId: bindR.lifetimeId, role: "agent",
                callId: "c-4c-cut", sessionId: sidReplay, turnId: "0.0", sourceCallId: "sc-4c",
                toolName: "append_counter", executionClass: "write",
                inputHash: "ih-4c", argumentsCanonical: "{}",
                pinnedContext: { checkoutRefs: [checkoutRef] }, pinnedContextDigest: "pcd-4c",
                allocationId: sbR.allocationId, startId: "an-earlier-start", leaseEpoch: bindR.agentLeaseEpoch,
                checkoutRefs: [checkoutRef],
            });
            const cutCall = { sandboxId: bindR.sandboxId, lifetimeId: bindR.lifetimeId, role: "agent", callId: "c-4c-cut" };
            const ask = async (turnIndex, prompt) => {
                const res = await w2.runTurnV6({ traceInfo() {} }, {
                    sessionId: sidReplay, prompt, turnIndex,
                    config: { model: `fixture:${MODEL}`, copilotSdkVersion: "v1" },
                });
                expect(res.type).toBe("completed");
                expect(seenUserMessages.at(-1)).toContain(prompt);
                return seenUserMessages.at(-1).includes("An earlier command may still run and change files: append_counter {}.");
            };
            expect([await ask(1, "new prompt after the cut"), await ask(2, "and one more")]).toEqual([true, true]);
            // Nobody can prove that it ended, so its checkout stays locked. Its end frees it, and the model reads no more about it.
            expect(await catalog.getManagedToolCall(cutCall)).toMatchObject({ status: "failed", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN } });
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toMatchObject([{ leaseState: "job_running" }]);
            await catalog.updateManagedToolCallJobTreeState(cutCall, "exited");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
            expect(await ask(3, "and after its end")).toBe(false);
            expect(modelRequests).toBe(reqsBeforeCut + 3);
        } finally {
            await w1.sm.shutdown?.().catch(() => {});
            await w2.sm.shutdown?.().catch(() => {});
            await server.close().catch(() => {});
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });
});
