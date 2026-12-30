/**
 * Job 6 RED -> GREEN Real PostgreSQL 16 test suite:
 *   - ST-M2 (major):
 *     * A running allocation whose profile revision disappears from provider.listProfiles()
 *       is NEVER repinned and keeps working on its pinned revision.
 *     * After compute stop (`stopped`), when the provider lists only a newer revision (`r2`),
 *       the next invoke acquire mints a new allocation with `r2`, updates
 *       `tools_sandboxes.profile_revision = 'r2'` under the sandbox lock, and records one
 *       `tools_sandbox.profile_repinned` session event naming old & new revisions (no owner id).
 *     * The same repin (`r2 -> r3`) works after confirmed `ALLOCATION_LOST` + the release of the lost pod.
 *     * When the profile id itself is removed from `listProfiles()`, minting refuses with
 *       non-retryable `PROFILE_UNAVAILABLE` stating the profile was removed and a new sandbox is needed.
 *   - st-m5 + ST-M1 (activity for idle timeout):
 *     * Reconcile acquires (`intent: "reconcile"`) NEVER refresh `last_activity_at`.
 *     * Control-role READ calls (`role: "control"`, `executionClass: "read"`, e.g. portal git status)
 *       NEVER refresh `last_activity_at` or block `sweepStoppableToolsSandboxes` via `MAX(updated_at)`.
 *     * Control-role WRITE calls and agent invoke calls DO refresh `last_activity_at`.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    SessionManager,
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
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
import { CatalogToolsSandboxManagementStore } from "../../dist/tools-sandbox-management.js";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);

const OWNER = { provider: "aad", subject: "user-job6" };
const OWNER_PRINCIPAL = { provider: "aad", subject: "user-job6", isAdmin: false };

const AGENT_TOOLS = [
    { name: "bash", parameters: { type: "object" } },
    { name: "view", parameters: { type: "object" } },
];
const CONTROL_TOOLS = [
    { name: "workspace_git", parameters: { type: "object" } },
];

function makeAgentCatalog(revision = "r1") {
    return {
        ref: buildToolsSandboxCatalogRef("prof-repin", revision, "agent"),
        digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
        tools: AGENT_TOOLS,
    };
}

function makeControlCatalog(revision = "r1") {
    return {
        ref: buildToolsSandboxCatalogRef("prof-repin", revision, "control"),
        digest: computeToolsSandboxCatalogDigest(CONTROL_TOOLS),
        tools: CONTROL_TOOLS,
    };
}

function makeWorkspace(checkoutRef) {
    return {
        workspaceRef: `ws:j6:${checkoutRef}`,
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

describe("Job 6: ST-M2 Profile Revision Repin + st-m5/ST-M1 Activity Rules (Real PG16)", () => {
    it("ST-M2 (PG16): running sandbox survives retired revision; stop & loss repin new allocation to current revision with audit event (no owner id); removed profile refuses non-retryable PROFILE_UNAVAILABLE", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let listedProfiles = [{
                profileId: "prof-repin",
                revision: "r1",
                label: "Repin Profile",
                accessSummary: "isolated",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash", "view", "workspace_git"],
                supportsBackground: true,
                idleTimeoutSeconds: 300,
            }];
            const acquiredBindings = [];
            const knownLiveAllocations = new Set();
            let loseNextInvoke = false;
            let startSeq = 0;

            const provider = {
                id: "fake-repin",
                async listProfiles() {
                    return listedProfiles.map((p) => ({ ...p }));
                },
                async acquire(req) {
                    const isExistingAlloc = knownLiveAllocations.has(req.binding.allocationId);
                    if (!isExistingAlloc) {
                        // Simulate AKS provider: NEW allocation strictly requires a currently listed revision!
                        const matched = listedProfiles.find(
                            (p) => p.profileId === req.binding.profileId && p.revision === req.binding.profileRevision && p.available,
                        );
                        if (!matched) {
                            throw new ToolsSandboxProviderError({
                                code: "PROFILE_UNAVAILABLE",
                                retryable: false,
                                message: `Provider does not list (${req.binding.profileId}, ${req.binding.profileRevision}).`,
                            });
                        }
                        knownLiveAllocations.add(req.binding.allocationId);
                    }
                    acquiredBindings.push({
                        allocationId: req.binding.allocationId,
                        profileRevision: req.binding.profileRevision,
                        intent: req.intent,
                    });
                    startSeq += 1;
                    const startId = `st-repin-${startSeq}`;
                    return {
                        kind: "managed",
                        startId,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                if (loseNextInvoke) {
                                    loseNextInvoke = false;
                                    throw new ToolsSandboxProviderError({
                                        code: "ALLOCATION_LOST",
                                        retryable: false,
                                        message: "Allocation lost mid-call",
                                    });
                                }
                                return { callId: call.callId, ref: call.ref, result: { ok: true, rev: req.binding.profileRevision }, exitCode: 0, jobTreeState: "exited" };
                            },
                            async lookup(ref) {
                                return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                            },
                            async cancel() {},
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async release() {},
                async stop(req) {
                    if (req.binding?.allocationId) knownLiveAllocations.delete(req.binding.allocationId);
                },
            };

            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-repin",
            });
            const mgmt = new ToolsSandboxManagementService({
                store: new CatalogToolsSandboxManagementStore(catalog),
                providerRegistry: reg.asReadOnlyView(),
            });
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "fake-repin" ? provider : null),
                listLocalProviderIds: () => ["fake-repin"],
            });

            const id = `repin-${crypto.randomUUID().slice(0, 8)}`;
            const checkoutRef = `chk-${id}`;
            const workspace = makeWorkspace(checkoutRef);
            const reserved = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`,
                owner: OWNER,
                name: `sb-${id}`,
                inputHash: `ih-${id}`,
                providerId: "fake-repin",
                profileId: "prof-repin",
                profileRevision: "r1",
            });
            const sandbox = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: reserved.sandbox.sandboxId,
                workspaceRef: workspace.workspaceRef,
                workspaceRevision: workspace.revision,
            });
            const sid = `sess-${id}`;
            await catalog.createSession(sid, {
                owner: OWNER,
                toolsSandbox: { kind: "shared", sandboxId: sandbox.sandboxId },
            });

            // 1. First call starts allocation A1 on r1.
            const r1 = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-r1", turnId: "t1", sourceCallId: "s1",
                name: "view", arguments: {}, executionClass: "read", catalog: makeAgentCatalog("r1"), workspace,
            });
            expect(r1.result.rev).toBe("r1");
            const sbA1 = await catalog.getToolsSandbox(sandbox.sandboxId);
            expect(sbA1.profileRevision).toBe("r1");

            // 2. Operator upgrades profile: provider now lists ONLY r2!
            //    Running allocation A1 MUST NOT be repinned and keeps working on r1!
            listedProfiles = [{ ...listedProfiles[0], revision: "r2" }];
            const r1StillRunning = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-r1-still-running", turnId: "t2", sourceCallId: "s2",
                name: "view", arguments: {}, executionClass: "read", catalog: makeAgentCatalog("r1"), workspace,
            });
            expect(r1StillRunning.result.rev).toBe("r1");
            expect((await catalog.getToolsSandbox(sandbox.sandboxId)).profileRevision, "ST-M2: running allocation must never be repinned").toBe("r1");

            // 3. Stop compute (`running -> stopping -> stopped`), then invoke -> MUST repin to r2 on new allocation A2!
            const sbBeforeStop = await catalog.getToolsSandbox(sandbox.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: sandbox.sandboxId, version: sbBeforeStop.version });
            await processor.drain();
            expect((await catalog.getToolsSandbox(sandbox.sandboxId)).computeState).toBe("stopped");

            const r2 = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-r2-after-stop", turnId: "t3", sourceCallId: "s3",
                name: "view", arguments: {}, executionClass: "read", catalog: makeAgentCatalog("r1"), workspace,
            });
            expect(r2.result.rev, "ST-M2: restart after stop must start on new revision r2").toBe("r2");
            const sbA2 = await catalog.getToolsSandbox(sandbox.sandboxId);
            expect(sbA2.profileRevision, "ST-M2: tools_sandboxes.profile_revision must update to r2").toBe("r2");
            expect(sbA2.allocationId).not.toBe(sbA1.allocationId);
            const describedA2 = await mgmt.getToolsSandbox(OWNER_PRINCIPAL, { sandboxId: sandbox.sandboxId });
            expect(describedA2.profileRevision).toBe("r2");

            // Verify ONE session event naming old & new revision and NO owner id!
            const eventsAfterR2 = await catalog.getSessionEvents(sid);
            const repinEventsR2 = eventsAfterR2.filter((e) => e.eventType === "tools_sandbox.profile_repinned");
            expect(repinEventsR2, "ST-M2: must record one profile_repinned session event").toHaveLength(1);
            expect(repinEventsR2[0].data.previousRevision).toBe("r1");
            expect(repinEventsR2[0].data.newRevision).toBe("r2");
            expect(JSON.stringify(repinEventsR2[0].data)).not.toContain("user-job6");

            // 4. Loss + release of the pod -> provider upgrades to ONLY r3 -> next invoke repins r2 -> r3!
            listedProfiles = [{ ...listedProfiles[0], revision: "r3" }];
            loseNextInvoke = true;
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-lose-a2", turnId: "t4", sourceCallId: "s4",
                name: "bash", arguments: { command: "echo write" }, executionClass: "write", catalog: makeAgentCatalog("r2"), workspace,
            })).rejects.toMatchObject({ code: "ALLOCATION_LOST" });
            await processor.drain();
            expect((await catalog.getToolsSandbox(sandbox.sandboxId)).computeState).toBe("stopped");

            const r3 = await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-r3-after-loss", turnId: "t5", sourceCallId: "s5",
                name: "view", arguments: {}, executionClass: "read", catalog: makeAgentCatalog("r2"), workspace,
            });
            expect(r3.result.rev, "ST-M2: restart after loss must start on new revision r3").toBe("r3");
            expect((await catalog.getToolsSandbox(sandbox.sandboxId)).profileRevision).toBe("r3");

            // 5. Profile id completely removed -> stop compute, next invoke MUST refuse non-retryable PROFILE_UNAVAILABLE naming removal & new sandbox!
            const sbBeforeRemove = await catalog.getToolsSandbox(sandbox.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: sandbox.sandboxId, version: sbBeforeRemove.version });
            await processor.drain();
            listedProfiles = [];

            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-profile-gone", turnId: "t6", sourceCallId: "s6",
                name: "view", arguments: {}, executionClass: "read", catalog: makeAgentCatalog("r3"), workspace,
            })).rejects.toSatisfy((e) =>
                e?.code === "PROFILE_UNAVAILABLE"
                && e?.retryable === false
                && /removed/i.test(String(e?.message ?? ""))
                && /new (named )?sandbox/i.test(String(e?.message ?? "")),
            );
        } finally {
            await catalog.close();
        }
    });

    it("ST-M2 compatibility gate & durable child inheritance (PG16): repin takes other tools, programs and scripts, and refuses another mode or isolation; durable child spawned after parent repin inherits new revision", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let supportsScripts = true;
            let listedProfiles = [{
                profileId: "prof-compat",
                revision: "r1",
                label: "Compat Profile",
                accessSummary: "kata-isolated-v1",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash", "view"],
                supportsBackground: true,
                idleTimeoutSeconds: 300,
            }];
            let startSeq = 0;
            const provider = {
                id: "fake-compat",
                async listProfiles() {
                    return listedProfiles.map((p) => ({ ...p }));
                },
                async getExecutorCapabilities() {
                    const p = listedProfiles[0];
                    if (!p) return { tools: [], mcpServers: [], supportsScripts: false };
                    return {
                        tools: p.programs.includes("bash")
                            ? (p.supportsBackground ? ["bash", "list_bash", "read_bash", "stop_bash"] : ["bash"])
                            : [],
                        builtInToolsDigest: "a".repeat(64),
                        mcpServers: [],
                        supportsScripts,
                    };
                },
                async acquire(req) {
                    const matched = listedProfiles.find(
                        (p) => p.profileId === req.binding.profileId && p.revision === req.binding.profileRevision && p.available,
                    );
                    if (!matched) {
                        throw new ToolsSandboxProviderError({
                            code: "PROFILE_UNAVAILABLE",
                            retryable: false,
                            message: `Provider does not list (${req.binding.profileId}, ${req.binding.profileRevision}).`,
                        });
                    }
                    startSeq += 1;
                    return {
                        kind: "managed",
                        startId: `st-compat-${startSeq}`,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                return { callId: call.callId, ref: call.ref, result: { ok: true, rev: req.binding.profileRevision }, exitCode: 0, jobTreeState: "exited" };
                            },
                            async lookup(ref) {
                                return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                            },
                            async cancel() {},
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
                ownerId: "w-compat",
            });
            const mgmt = new ToolsSandboxManagementService({
                store: new CatalogToolsSandboxManagementStore(catalog),
                providerRegistry: reg.asReadOnlyView(),
            });
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "fake-compat" ? provider : null),
                listLocalProviderIds: () => ["fake-compat"],
            });

            // Create a Dedicated parent session on prof-compat r1 so we can also test durable child inheritance!
            const id = `compat-${crypto.randomUUID().slice(0, 8)}`;
            const parentSid = `sess-parent-${id}`;
            const ws = makeWorkspace(`chk-${id}`);
            await catalog.createSession(parentSid, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: "prof-compat" },
                resolvedToolsSandboxProfile: { providerId: "fake-compat", profileId: "prof-compat", profileRevision: "r1" },
            });
            const parentBind = await catalog.requireSessionSandboxBinding(parentSid);
            const parentCatalog = {
                ref: buildToolsSandboxCatalogRef("prof-compat", "r1", "agent"),
                digest: computeToolsSandboxCatalogDigest(AGENT_TOOLS),
                tools: AGENT_TOOLS,
            };

            // 1. Start parent on r1 (captures r1 profile snapshot on tools_sandboxes).
            const r1 = await disp.invoke({
                sessionId: parentSid, role: "agent", callId: "c-compat-r1", turnId: "t1", sourceCallId: "s1",
                name: "view", arguments: {}, executionClass: "read", catalog: parentCatalog, workspace: ws,
            });
            expect(r1.result.rev).toBe("r1");

            // Stop parent compute.
            const sbStop1 = await catalog.getToolsSandbox(parentBind.sandboxId);
            await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: parentBind.sandboxId, version: sbStop1.version });
            await processor.drain();
            expect((await catalog.getToolsSandbox(parentBind.sandboxId)).computeState).toBe("stopped");

            // 2a. Other tools, programs and script support: takes the new revision, in both directions.
            const offerOfPin = async () => {
                const { profileRevision, profileSnapshot } = await catalog.getToolsSandbox(parentBind.sandboxId);
                return [profileRevision, profileSnapshot.tools, profileSnapshot.supportsScripts];
            };
            for (const [revision, programs, scripts, tools] of [
                ["r2-no-bash", ["view"], false, []],
                ["r1-again", ["bash", "view"], true, ["bash", "list_bash", "read_bash", "stop_bash"]],
            ]) {
                listedProfiles = [{ ...listedProfiles[0], revision, programs }];
                supportsScripts = scripts;
                const taken = await disp.invoke({
                    sessionId: parentSid, role: "agent", callId: `c-${revision}`, turnId: "t2", sourceCallId: "s2",
                    name: "view", arguments: {}, executionClass: "read", catalog: parentCatalog, workspace: ws,
                });
                expect(taken.result.rev).toBe(revision);
                expect(await offerOfPin()).toEqual([revision, tools, scripts]);
                const { version } = await catalog.getToolsSandbox(parentBind.sandboxId);
                await mgmt.stopToolsSandboxCompute(OWNER_PRINCIPAL, { sandboxId: parentBind.sandboxId, version });
                await processor.drain();
            }

            // 2c. Incompatible: mode 'dedicated' dropped -> MUST refuse!
            listedProfiles = [{ ...listedProfiles[0], revision: "r2-shared-only", modes: ["shared"] }];
            await expect(disp.invoke({
                sessionId: parentSid, role: "agent", callId: "c-incompat-mode", turnId: "t4", sourceCallId: "s4",
                name: "view", arguments: {}, executionClass: "read", catalog: parentCatalog, workspace: ws,
            })).rejects.toSatisfy((e) =>
                e?.code === "PROFILE_UNAVAILABLE" && e?.retryable === false && /cannot take over/i.test(String(e?.message ?? "")) && /new (named )?sandbox/i.test(String(e?.message ?? "")),
            );

            // 2d. Incompatible: isolation (accessSummary) changed -> MUST refuse!
            listedProfiles = [{ ...listedProfiles[0], revision: "r2-weaker-iso", modes: ["shared", "dedicated"], accessSummary: "standard-runc" }];
            await expect(disp.invoke({
                sessionId: parentSid, role: "agent", callId: "c-incompat-iso", turnId: "t5", sourceCallId: "s5",
                name: "view", arguments: {}, executionClass: "read", catalog: parentCatalog, workspace: ws,
            })).rejects.toSatisfy((e) =>
                e?.code === "PROFILE_UNAVAILABLE" && e?.retryable === false && /cannot take over/i.test(String(e?.message ?? "")) && /new (named )?sandbox/i.test(String(e?.message ?? "")),
            );

            // 3. Compatible update (image/resource revision bump ONLY: r1 -> r2-img): MUST succeed and repin!
            listedProfiles = [{
                ...listedProfiles[0],
                revision: "r2-img",
                label: "Compat Profile (new image)",
                accessSummary: "kata-isolated-v1",
                modes: ["shared", "dedicated"],
                programs: ["bash", "view"],
                supportsBackground: true,
            }];
            const r2 = await disp.invoke({
                sessionId: parentSid, role: "agent", callId: "c-compat-r2", turnId: "t6", sourceCallId: "s6",
                name: "view", arguments: {}, executionClass: "read", catalog: parentCatalog, workspace: ws,
            });
            expect(r2.result.rev).toBe("r2-img");
            expect((await catalog.getToolsSandbox(parentBind.sandboxId)).profileRevision).toBe("r2-img");

            // 4. Durable child spawned AFTER parent repinned to r2-img MUST inherit r2-img (not r1)!
            const childSid = `sess-child-${id}`;
            await catalog.createSession(childSid, {
                parentSessionId: parentSid,
                inheritParentToolsSandbox: true,
                owner: OWNER,
            });
            const childBind = await catalog.requireSessionSandboxBinding(childSid);
            expect(childBind.kind).toBe("dedicated");
            const childSb = await catalog.getToolsSandbox(childBind.sandboxId);
            expect(childSb.profileRevision, "ST-M2: durable child spawned after parent repin must inherit new revision r2-img").toBe("r2-img");
        } finally {
            await catalog.close();
        }
    });

    it("OB-M1 (PG16): after a restart a command that ended frees its lock; the answers notStarted and a non-transient refusal prove no end, so its tree is unknown and its lock stays", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let currentStartId = "st-ob-1";
            let lookupAnswer = { status: "unknown", jobTreeState: "exited" };
            let lookupError = null;
            const provider = {
                id: "fake-obm1",
                async listProfiles() {
                    return [{
                        profileId: "prof-repin",
                        revision: "r1",
                        label: "OB-M1",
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
                        startId: currentStartId,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                return { callId: call.callId, ref: call.ref, result: { shellId: call.callId }, exitCode: 0, jobTreeState: "running" };
                            },
                            async lookup() {
                                if (lookupError) throw lookupError;
                                return lookupAnswer;
                            },
                            async cancel() {},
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
                ownerId: "w-obm1",
            });

            async function seedMember(tag) {
                const id = `obm1-${tag}-${crypto.randomUUID().slice(0, 6)}`;
                const checkoutRef = `chk-${id}`;
                const ws = makeWorkspace(checkoutRef);
                const res = await catalog.reserveSharedToolsSandbox({
                    requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                    providerId: "fake-obm1", profileId: "prof-repin", profileRevision: "r1",
                });
                const sb = await catalog.completeSharedToolsSandboxRetention({
                    sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
                });
                const sid = `sess-${id}`;
                await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
                const bind = await catalog.requireSessionSandboxBinding(sid);
                return { sb, sid, lifetimeId: bind.lifetimeId, ws, checkoutRef };
            }

            /** What the row says, and the lock of its checkout. */
            const stateOf = async (m, callId) => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId: m.sb.sandboxId, lifetimeId: m.lifetimeId, role: "agent", callId });
                return [status, jobTreeState, ...(await catalog.listCheckoutWriterLeases({ checkoutRefs: [m.checkoutRef] })).map((lease) => lease.leaseState)];
            };

            // Case A: Earlier start (st-ob-1 -> st-ob-2), provider answers { unknown, exited } -> its lock is free.
            const mA = await seedMember("exited");
            currentStartId = "st-ob-1";
            await disp.invoke({
                sessionId: mA.sid, role: "agent", callId: "c-ob-exited", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: makeAgentCatalog("r1"), workspace: mA.ws,
            });
            disp.drainChannel(mA.sid, mA.lifetimeId, "agent");
            currentStartId = "st-ob-2";
            lookupError = null;
            lookupAnswer = { status: "unknown", jobTreeState: "exited" };
            const resA = await disp.reconcileRunningJobs({
                sessionId: mA.sid, role: "agent", catalog: makeAgentCatalog("r1"), workspace: mA.ws,
            });
            expect(resA.releasedCallIds, "OB-M1: earlier start answering exited must settle cleanly").toEqual(["c-ob-exited"]);
            expect(await stateOf(mA, "c-ob-exited")).toEqual(["completed", "exited"]);

            // Case B: Earlier start (st-ob-1 -> st-ob-2), provider answers notStarted -> NEVER an exit.
            const mB = await seedMember("notstarted");
            currentStartId = "st-ob-1";
            await disp.invoke({
                sessionId: mB.sid, role: "agent", callId: "c-ob-ns", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: makeAgentCatalog("r1"), workspace: mB.ws,
            });
            disp.drainChannel(mB.sid, mB.lifetimeId, "agent");
            currentStartId = "st-ob-2";
            lookupError = null;
            lookupAnswer = { status: "notStarted" };
            const resB = await disp.reconcileRunningJobs({
                sessionId: mB.sid, role: "agent", catalog: makeAgentCatalog("r1"), workspace: mB.ws,
            });
            expect(resB.releasedCallIds, "OB-M1: notStarted on a start-changed ref must NEVER be treated as exited").toEqual([]);
            expect(await stateOf(mB, "c-ob-ns")).toEqual(["completed", "unknown", "job_running"]);

            // Case C: Earlier start (st-ob-1 -> st-ob-2), provider throws non-transient refusal.
            const mC = await seedMember("refusal");
            currentStartId = "st-ob-1";
            await disp.invoke({
                sessionId: mC.sid, role: "agent", callId: "c-ob-refusal", turnId: "t1", sourceCallId: "s1",
                name: "bash", arguments: { command: "bg" }, executionClass: "write", catalog: makeAgentCatalog("r1"), workspace: mC.ws,
            });
            disp.drainChannel(mC.sid, mC.lifetimeId, "agent");
            currentStartId = "st-ob-2";
            lookupError = new ToolsSandboxProviderError({ code: "CATALOG_MISMATCH", retryable: false, message: "non-transient refusal" });
            const resC = await disp.reconcileRunningJobs({
                sessionId: mC.sid, role: "agent", catalog: makeAgentCatalog("r1"), workspace: mC.ws,
            });
            expect(resC.releasedCallIds).toEqual([]);
            expect(await stateOf(mC, "c-ob-refusal")).toEqual(["completed", "unknown", "job_running"]);
        } finally {
            await catalog.close();
        }
    });

    it("st-m5 + ST-M1 (PG16): reconcile acquire & control-role READ never refresh last_activity_at or prevent idle stop; control-role WRITE does refresh activity", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let startSeq = 0;
            const provider = {
                id: "fake-act",
                async listProfiles() {
                    return [{
                        profileId: "prof-repin",
                        revision: "r1",
                        label: "Activity Profile",
                        accessSummary: "isolated",
                        modes: ["shared", "dedicated"],
                        available: true,
                        programs: ["bash", "view", "workspace_git"],
                        supportsBackground: true,
                        idleTimeoutSeconds: 60,
                    }];
                },
                async acquire(req) {
                    startSeq += 1;
                    return {
                        kind: "managed",
                        startId: `st-act-${startSeq}`,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.catalog?.digest ?? null,
                        sandbox: {
                            async invoke(call) {
                                return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                            },
                            async lookup(ref) {
                                return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                            },
                            async cancel() {},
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
                ownerId: "w-act",
            });

            async function createRunningSandbox(tag) {
                const id = `act-${tag}-${crypto.randomUUID().slice(0, 6)}`;
                const ws = makeWorkspace(`chk-${id}`);
                const res = await catalog.reserveSharedToolsSandbox({
                    requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                    providerId: "fake-act", profileId: "prof-repin", profileRevision: "r1",
                });
                const sb = await catalog.completeSharedToolsSandboxRetention({
                    sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
                });
                const sid = `sess-${id}`;
                await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
                await disp.invoke({
                    sessionId: sid, role: "agent", callId: `c-init-${tag}`, turnId: "t1", sourceCallId: "s1",
                    name: "view", arguments: {}, executionClass: "read", catalog: makeAgentCatalog("r1"), workspace: ws,
                });
                // Age sandbox & initial call by 120 seconds (> 60 s idle timeout).
                await catalog.pool.query(
                    `UPDATE "${env.cmsSchema}".tools_sandboxes
                        SET last_activity_at = now() - interval '120 seconds',
                            updated_at = now() - interval '120 seconds'
                      WHERE sandbox_id = $1`,
                    [sb.sandboxId],
                );
                await catalog.pool.query(
                    `UPDATE "${env.cmsSchema}".managed_tool_calls
                        SET updated_at = now() - interval '120 seconds'
                      WHERE sandbox_id = $1`,
                    [sb.sandboxId],
                );
                return { sb, sid, ws };
            }

            // Case 1: Reconcile acquire + control-role READ (git status poll) MUST NOT refresh last_activity_at or prevent idle stop!
            const c1 = await createRunningSandbox("ctrlread");
            const beforeAct = (await catalog.getToolsSandbox(c1.sb.sandboxId)).lastActivityAt.getTime();
            const bind1 = await catalog.requireSessionSandboxBinding(c1.sid);

            // st-m5: reconcile acquire must NOT touch last_activity_at!
            await catalog.completeToolsSandboxAcquire({
                sandboxId: c1.sb.sandboxId, sessionId: c1.sid, lifetimeId: bind1.lifetimeId,
                role: "agent", leaseEpoch: bind1.agentLeaseEpoch,
                allocationId: (await catalog.getToolsSandbox(c1.sb.sandboxId)).allocationId,
                startId: bind1.agentStartId, workspaceRevision: c1.ws.revision,
                intent: "reconcile",
            });
            expect((await catalog.getToolsSandbox(c1.sb.sandboxId)).lastActivityAt.getTime(), "st-m5: reconcile acquire must not refresh last_activity_at").toBe(beforeAct);

            // ST-M1: control-role READ call (e.g. portal git status) must NOT refresh last_activity_at OR block idle sweep!
            await disp.invoke({
                sessionId: c1.sid, role: "control", callId: "c-ctrl-git-status", turnId: null, sourceCallId: "ctrl-1",
                name: "workspace_git", arguments: { op: "status" }, executionClass: "read",
                catalog: makeControlCatalog("r1"), workspace: c1.ws,
            });
            expect((await catalog.getToolsSandbox(c1.sb.sandboxId)).lastActivityAt.getTime(), "ST-M1: control-role READ must not refresh last_activity_at").toBe(beforeAct);

            const sweep1 = await catalog.sweepStoppableToolsSandboxes({
                providerIds: ["fake-act"],
                profileIdleTimeouts: [{ providerId: "fake-act", profileId: "prof-repin", idleTimeoutSeconds: 60 }],
            });
            expect(sweep1.stoppedSandboxIds, "ST-M1: sandbox with only recent control-role READ poll must STILL idle-stop").toContain(c1.sb.sandboxId);

            // Case 2: Control-role WRITE (e.g. explicit git checkout) DOES refresh last_activity_at and keeps sandbox running!
            const c2 = await createRunningSandbox("ctrlwrite");
            const beforeAct2 = (await catalog.getToolsSandbox(c2.sb.sandboxId)).lastActivityAt.getTime();
            await disp.invoke({
                sessionId: c2.sid, role: "control", callId: "c-ctrl-git-checkout", turnId: null, sourceCallId: "ctrl-2",
                name: "workspace_git", arguments: { op: "checkout", branch: "main" }, executionClass: "write",
                catalog: makeControlCatalog("r1"), workspace: c2.ws,
            });
            expect((await catalog.getToolsSandbox(c2.sb.sandboxId)).lastActivityAt.getTime(), "Control-role WRITE must refresh last_activity_at").toBeGreaterThan(beforeAct2);
            const sweep2 = await catalog.sweepStoppableToolsSandboxes({
                providerIds: ["fake-act"],
                profileIdleTimeouts: [{ providerId: "fake-act", profileId: "prof-repin", idleTimeoutSeconds: 60 }],
            });
            expect(sweep2.stoppedSandboxIds, "Control-role WRITE must keep sandbox alive past idle sweep").not.toContain(c2.sb.sandboxId);
        } finally {
            await catalog.close();
        }
    });

    it("P2-M1 (PG16): cold Workflow resolveWorkflowScriptSandbox passes profileSnapshot (compatible repin succeeds, other isolation & missing snapshot fail closed) and Dedicated child/restore preserve profile_snapshot", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            let supportsScripts = true;
            let listedProfiles = [{
                profileId: "prof-wf-script",
                revision: "r1",
                label: "WF Script Profile",
                accessSummary: "kata-isolated-v1",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash", "view"],
                supportsBackground: true,
                idleTimeoutSeconds: 300,
            }];
            const provider = {
                id: "fake-wf-script",
                async listProfiles() {
                    return listedProfiles.map((p) => ({ ...p }));
                },
                async getExecutorCapabilities() {
                    const p = listedProfiles[0];
                    if (!p) return { tools: [], mcpServers: [], supportsScripts: false };
                    return {
                        tools: p.programs.includes("bash") ? ["bash", "list_bash", "read_bash", "stop_bash"] : [],
                        builtInToolsDigest: "b".repeat(64),
                        mcpServers: [],
                        supportsScripts,
                    };
                },
                async acquire() {
                    throw new Error("acquire should not run during resolveWorkflowScriptSandbox");
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);

            const snapR1 = buildToolsSandboxProfileSnapshot(listedProfiles[0], {
                tools: ["bash", "list_bash", "read_bash", "stop_bash"],
                supportsScripts: true,
            });
            const id = `wfscript-${crypto.randomUUID().slice(0, 8)}`;
            const wfSid = `sess-wf-${id}`;
            await catalog.createSession(wfSid, {
                sessionKind: "workflow",
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: "prof-wf-script" },
                resolvedToolsSandboxProfile: {
                    providerId: "fake-wf-script",
                    profileId: "prof-wf-script",
                    profileRevision: "r1",
                    profileSnapshot: snapR1,
                },
            });
            const wfBind = await catalog.requireSessionSandboxBinding(wfSid);
            expect((await catalog.getToolsSandbox(wfBind.sandboxId)).computeState).toBe("stopped");
            expect((await catalog.getToolsSandbox(wfBind.sandboxId)).profileSnapshot).toEqual(snapR1);

            // Cold SessionManager (has never opened wfSid on this worker), wired with exact worker.ts callback!
            const manager = new SessionManager(undefined, null, { turnTimeoutMs: 30_000 });
            manager.setSessionCatalog(catalog);
            manager.setToolsSandboxRuntime({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-p2m1",
                resolveSessionOpenCapabilities: async (_sid, binding, openOpts) =>
                    resolveToolsSandboxSessionOpenCapabilities(provider, binding, openOpts),
            });

            // 1. Provider retires r1 and lists ONLY compatible r2 -> resolveWorkflowScriptSandbox MUST SUCCEED!
            listedProfiles = [{ ...listedProfiles[0], revision: "r2", label: "WF Script Profile (new image)" }];
            const compatRes = await manager.resolveWorkflowScriptSandbox(wfSid, { lifetimeId: wfBind.lifetimeId });
            expect(compatRes).toEqual({ kind: "dedicated", supportsScripts: true });

            // 2. r3 without scripts -> takes it, and says that it has no scripts. r3 with other isolation -> MUST REFUSE!
            supportsScripts = false;
            listedProfiles = [{ ...listedProfiles[0], revision: "r3" }];
            expect(await manager.resolveWorkflowScriptSandbox(wfSid, { lifetimeId: wfBind.lifetimeId })).toEqual({ kind: "dedicated", supportsScripts: false });
            listedProfiles = [{ ...listedProfiles[0], accessSummary: "standard-runc" }];
            await expect(
                manager.resolveWorkflowScriptSandbox(wfSid, { lifetimeId: wfBind.lifetimeId }),
            ).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE", retryable: false });

            // 3. Missing profile_snapshot in DB while r1 is retired and only compatible r2 is listed -> MUST FAIL CLOSED!
            supportsScripts = true;
            listedProfiles = [{ ...listedProfiles[0], revision: "r2", accessSummary: "kata-isolated-v1" }];
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET profile_snapshot = NULL WHERE sandbox_id = $1`,
                [wfBind.sandboxId],
            );
            await expect(
                manager.resolveWorkflowScriptSandbox(wfSid, { lifetimeId: wfBind.lifetimeId }),
            ).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE", retryable: false });

            // 4. Dedicated child inheritance & Dedicated restore BOTH preserve profile_snapshot in PG16!
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes SET profile_snapshot = $2::jsonb WHERE sandbox_id = $1`,
                [wfBind.sandboxId, JSON.stringify(snapR1)],
            );
            const childSid = `sess-wf-child-${id}`;
            await catalog.createSession(childSid, {
                parentSessionId: wfSid,
                inheritParentToolsSandbox: true,
                owner: OWNER,
            });
            const childBind = await catalog.requireSessionSandboxBinding(childSid);
            expect(
                (await catalog.getToolsSandbox(childBind.sandboxId)).profileSnapshot,
                "Dedicated child inherited from Dedicated parent must preserve profile_snapshot",
            ).toEqual(snapR1);

            // Soft-delete + restore child -> restored Dedicated lifetime also preserves profile_snapshot!
            await catalog.softDeleteSession(childSid);
            await catalog.createSession(childSid, { owner: OWNER });
            const restoredBind = await catalog.requireSessionSandboxBinding(childSid);
            expect(
                (await catalog.getToolsSandbox(restoredBind.sandboxId)).profileSnapshot,
                "Restored Dedicated session must preserve profile_snapshot",
            ).toEqual(snapR1);
        } finally {
            await catalog.close();
        }
    });
});
