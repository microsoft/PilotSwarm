/**
 * Real-PG16 + process-safety verification suite for Job 12b:
 *   - PS-6: Control-channel Git, canvas, and file calls combine caller AbortSignal +
 *     SDK deadline (`timeoutSeconds + margin`, or fixed default) and route through the
 *     journal's normal abort/settlement path when a wedged provider never answers or a
 *     client disconnects.
 *   - PS-2: `AdminContributionRegistry.invoke` checks `effectiveSignal.aborted` right
 *     after `authorize()` and answers 504 without ever invoking the host handler.
 *   - A save that its time limit cuts off frees its folder as soon as it has ended, also when the database refuses that at first.
 *
 * Every test runs under process-level `uncaughtException` and `unhandledRejection`
 * traps so any leaked rejection or synchronous listener throw fails the suite.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    PgSessionCatalog,
    ToolsSandboxProviderRegistry,
    AdminContributionRegistry,
    createCmsToolsSandboxAuthorityStore,
    createCmsManagedToolCallJournalStore,
    createCmsCheckoutWriterLeaseStore,
} from "../../dist/index.js";
import * as controlMod from "../../dist/tools-sandbox-control.js";
const { createToolsSandboxControlChannel } = controlMod;
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 60_000;

const ALICE = { provider: "aad", subject: "alice-ps12b", displayName: "Alice" };
const ALICE_CALLER = { ...ALICE, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
const ADMIN_PRINCIPAL = { provider: "aad", subject: "admin-ps12b", displayName: "Admin", isAdmin: true, adminScope: "unrestricted", roles: ["admin"] };

function git(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.test",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.test",
        },
    }).trim();
}

function makeSeedRepo(tmpRoot) {
    const bare = path.join(tmpRoot, "app.git");
    const seed = path.join(tmpRoot, "seed-app");
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(seed, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(seed, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(seed, "README.md"), "# ps12b\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    return bare;
}

describe("Job 12b: Control deadlines (PS-6) and Admin pre-aborted signal (PS-2)", () => {
    let cmsSchema;
    let tmpDir;
    let gitRoot;
    let sharedRoot;
    let repoService;
    let serviceUrl;
    let serviceToken;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;

    const processFaults = [];
    const onUncaughtException = (err) => { processFaults.push(`uncaughtException: ${err?.stack || err}`); };
    const onUnhandledRejection = (reason) => { processFaults.push(`unhandledRejection: ${reason?.stack || reason}`); };

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        process.on("uncaughtException", onUncaughtException);
        process.on("unhandledRejection", onUnhandledRejection);

        cmsSchema = `ps_test_cms_ps12b_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-ps12b-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        for (const d of [gitRoot, sharedRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        const bareRepo = makeSeedRepo(tmpDir);
        serviceToken = `tok-${crypto.randomBytes(8).toString("hex")}`;
        repoService = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: serviceToken,
            repos: { app: { remote: bareRepo } },
            extraRoots: { shared: { path: sharedRoot, kind: "shared" } },
            stateFile: path.join(tmpDir, "repo-service-state.json"),
            log: () => {},
        });
        await repoService.prepare();
        serviceUrl = await repoService.listen(0);

        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "ps12b-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "ps12b-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "ps12b-prov",
                typeId: "ps12b-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "ps12b-prov",
                model: "ps12b-prov:ps12b-model",
                reasoning: null,
                context: null,
            }, true);
        } finally {
            await boot.close();
        }
        prevModelProvidersPath = process.env.MODEL_PROVIDERS_PATH;
        prevPsModelProvidersPath = process.env.PS_MODEL_PROVIDERS_PATH;
        process.env.MODEL_PROVIDERS_PATH = modelProvidersPath;
        process.env.PS_MODEL_PROVIDERS_PATH = modelProvidersPath;
    }, TIMEOUT);

    afterAll(async () => {
        // Give any abandoned microtasks a moment to settle so unhandledRejection traps catch leaks.
        await new Promise((r) => setTimeout(r, 80));
        process.off("uncaughtException", onUncaughtException);
        process.off("unhandledRejection", onUnhandledRejection);

        if (prevModelProvidersPath === undefined) delete process.env.MODEL_PROVIDERS_PATH;
        else process.env.MODEL_PROVIDERS_PATH = prevModelProvidersPath;
        if (prevPsModelProvidersPath === undefined) delete process.env.PS_MODEL_PROVIDERS_PATH;
        else process.env.PS_MODEL_PROVIDERS_PATH = prevPsModelProvidersPath;
        if (repoService) await repoService.close().catch(() => {});
        if (STORE && cmsSchema) {
            const c = await PgSessionCatalog.create(STORE, cmsSchema).catch(() => null);
            if (c) {
                await c.pool.query(`DROP SCHEMA IF EXISTS "${cmsSchema}" CASCADE`).catch(() => {});
                await c.close().catch(() => {});
            }
        }
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
        expect(processFaults).toEqual([]);
    });

    function makeWedgedProvider({
        hangInvoke = true,
        lookupResult = { status: "notStarted" },
        rejectInvokeLaterMs = 0,
    } = {}) {
        let cancelCalls = 0;
        let acquireCalls = 0;
        let invokeCalls = 0;
        let lookupCalls = 0;
        let isSent;
        const sent = new Promise((resolve) => { isSent = resolve; });
        const provider = {
            id: "wedged-proc",
            async listProfiles() {
                return [{
                    profileId: "proc-wedged",
                    revision: "r1",
                    label: "Wedged Test Profile",
                    accessSummary: "Authorized workspace folders",
                    modes: ["dedicated", "shared"],
                    available: true,
                    programs: ["git", "cat"],
                    supportsBackground: true,
                }];
            },
            async acquire(req) {
                acquireCalls += 1;
                const startId = `start-${req.binding.allocationId}`;
                return {
                    kind: "managed",
                    startId,
                    workspaceRevision: req.workspace?.revision ?? "rev-1",
                    catalogDigest: req.catalog.digest,
                    sandbox: {
                        async invoke(call) {
                            invokeCalls += 1;
                            isSent();
                            if (hangInvoke) {
                                return new Promise((_resolve, reject) => {
                                    if (rejectInvokeLaterMs > 0) {
                                        const t = setTimeout(() => reject(new Error("late wedged invoke rejection")), rejectInvokeLaterMs);
                                        t.unref?.();
                                    }
                                });
                            }
                            return {
                                callId: call.callId,
                                ref: call.ref,
                                result: { exitCode: 0, stdout: "ok\n", stderr: "", truncated: false },
                                exitCode: 0,
                                jobTreeState: "exited",
                            };
                        },
                        async lookup() {
                            lookupCalls += 1;
                            return lookupResult;
                        },
                        async cancel() {
                            cancelCalls += 1;
                        },
                        async readOutput() {
                            return { data: "", eof: true, nextOffset: 0 };
                        },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        return {
            provider,
            sent,
            stats: () => ({ acquireCalls, invokeCalls, lookupCalls, cancelCalls }),
        };
    }

    /** The time limit of the next call starts when the call reaches the provider, however long the database takes before that. */
    function limitFromSend(wedged, limitMs) {
        const { setTimeout } = globalThis;
        globalThis.setTimeout = (run, ms, ...args) => {
            if (ms !== limitMs) return setTimeout(run, ms, ...args);
            globalThis.setTimeout = setTimeout;
            void wedged.sent.then(() => setTimeout(run, ms));
            return { unref() {} };
        };
        return limitMs;
    }

    async function makePgHarness(providerOpts = {}, channelOpts = {}) {
        const wedged = makeWedgedProvider(providerOpts);
        const registry = new ToolsSandboxProviderRegistry();
        registry.register(wedged.provider);

        const wp = createRepoWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            hostToken: serviceToken,
            requireMarker: true,
            oneWriterPerClone: true,
        });
        const workspaceFiles = {
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
            ],
            requireMarker: true,
        };
        const canvasCommands = { allow: ["git", "cat"] };

        const mgmt = new PilotSwarmManagementClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            workspaceProvider: wp,
            workspaceFiles,
            canvasCommands,
            toolsSandboxProviders: [wedged.provider],
        });
        const client = new PilotSwarmClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [wedged.provider],
        });
        await mgmt.start();
        await client.start();

        const box = await mgmt.createToolsSandbox(ALICE_CALLER, {
            name: `ps12b-${crypto.randomBytes(4).toString("hex")}`,
            profileId: "proc-wedged",
            workspace: { root: "git", folder: "app" },
            idempotencyKey: `ik-${crypto.randomBytes(6).toString("hex")}`,
        });
        const sess = await client.createSession({
            owner: ALICE,
            toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
        });
        const bind = await mgmt._catalog.requireSessionSandboxBinding(sess.sessionId);
        const ctx = await mgmt._toolsSandboxControl.resolveContext(sess.sessionId);

        // The cancel mark takes a moment. The call must wait for it, or it closes as failed.
        const mark = mgmt._catalog.markManagedToolCallCancelRequested.bind(mgmt._catalog);
        mgmt._catalog.markManagedToolCallCancelRequested = async key => {
            await new Promise(resolve => setTimeout(resolve, 300));
            return await mark(key);
        };
        const channel = createToolsSandboxControlChannel({
            providers: registry.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(mgmt._catalog),
            journal: createCmsManagedToolCallJournalStore(mgmt._catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(mgmt._catalog),
            ownerId: `portal-ps12b-${crypto.randomBytes(4).toString("hex")}`,
            ...channelOpts,
        });

        return {
            mgmt,
            client,
            box,
            sess,
            bind,
            ctx,
            channel,
            wedged,
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
            },
        };
    }

    it("Named deadline constants are exported with documented values", () => {
        expect(controlMod.CONTROL_COMMAND_DEADLINE_MARGIN_MS).toBe(15_000);
        expect(controlMod.CONTROL_GIT_READ_TIMEOUT_SECONDS).toBe(15);
        expect(controlMod.CONTROL_GIT_WRITE_TIMEOUT_SECONDS).toBe(60);
        expect(controlMod.CONTROL_CANVAS_COMMAND_DEFAULT_TIMEOUT_SECONDS).toBe(20);
        expect(controlMod.CONTROL_COMMAND_DEFAULT_DEADLINE_MS).toBe(35_000);
        expect(controlMod.CONTROL_FILE_CALL_DEADLINE_MS).toBe(45_000);
    });

    it("PS-6 (1a): wedged control Git write (invoke never answers, lookup proves notStarted) ends at SDK deadline with clear retryable PROVIDER_UNAVAILABLE, settles journal row cancelled/exited, and releases checkout lease", { timeout: TIMEOUT }, async () => {
        // One answered call first: on HorizonDB the first read of this new schema's tables alone takes longer than the
        // 250 ms deadline below, which must end a call that reached the provider.
        const warm = await makePgHarness({ hangInvoke: false });
        try {
            await warm.channel.runCommand({
                sessionId: warm.sess.sessionId,
                operationId: "op-ps6-warm",
                subCommandOrdinal: 0,
                toolName: "workspace_git",
                gitWhat: "checkout",
                executionClass: "write",
                arguments: { program: "git", args: ["checkout", "main"], directory: { folder: "work", relativePath: "" } },
                targetFolder: "work",
                catalog: warm.ctx.catalog,
                workspace: warm.ctx.workspace,
            });
        } finally {
            await warm.close();
        }
        const h = await makePgHarness(
            { hangInvoke: true, lookupResult: { status: "notStarted" }, rejectInvokeLaterMs: 1200 },
        );
        try {
            const t0 = Date.now();
            await expect(
                h.channel.runCommand({
                    sessionId: h.sess.sessionId,
                    operationId: "op-ps6-notstarted",
                    subCommandOrdinal: 0,
                    toolName: "workspace_git",
                    gitWhat: "checkout",
                    executionClass: "write",
                    arguments: {
                        program: "git",
                        args: ["checkout", "main"],
                        directory: { folder: "work", relativePath: "" },
                    },
                    targetFolder: "work",
                    catalog: h.ctx.catalog,
                    workspace: h.ctx.workspace,
                    deadlineMs: limitFromSend(h.wedged, 251),
                }),
            ).rejects.toMatchObject({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
            });
            const elapsed = Date.now() - t0;
            expect(elapsed).toBeGreaterThanOrEqual(200);
            expect(elapsed).toBeLessThan(10_000);

            // Journal row MUST NOT be left pending: lookup proved notStarted + signal aborted -> cancelled/exited!
            const { rows: callRows } = await h.mgmt._catalog.pool.query(
                `SELECT status, job_tree_state FROM "${cmsSchema}".managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = 'control'`,
                [h.box.sandboxId, h.bind.lifetimeId],
            );
            expect(callRows).toHaveLength(1);
            expect(callRows[0].status).toBe("cancelled");
            expect(callRows[0].job_tree_state).toBe("exited");

            // Checkout writer lease MUST be released (0 rows) because lookup proved the write never started!
            const { rows: leaseRows } = await h.mgmt._catalog.pool.query(
                `SELECT checkout_ref, lease_state FROM "${cmsSchema}".checkout_writer_leases
                  WHERE sandbox_id = $1 AND lifetime_id = $2`,
                [h.box.sandboxId, h.bind.lifetimeId],
            );
            expect(leaseRows).toHaveLength(0);
            expect(h.wedged.stats().cancelCalls).toBeGreaterThanOrEqual(1);
        } finally {
            await h.close();
        }
    });

    it("PS-6 (1b): wedged control Git write (invoke never answers, lookup returns unknown) ends at SDK deadline, closes its row as cancelled (never pending), and keeps its checkout locked", { timeout: TIMEOUT }, async () => {
        const h = await makePgHarness(
            { hangInvoke: true, lookupResult: { status: "unknown", jobTreeState: "unknown" } },
        );
        try {
            const t0 = Date.now();
            await expect(
                h.channel.runCommand({
                    sessionId: h.sess.sessionId,
                    operationId: "op-ps6-unknown",
                    subCommandOrdinal: 0,
                    toolName: "workspace_git",
                    gitWhat: "checkout",
                    executionClass: "write",
                    arguments: {
                        program: "git",
                        args: ["checkout", "main"],
                        directory: { folder: "work", relativePath: "" },
                    },
                    targetFolder: "work",
                    catalog: h.ctx.catalog,
                    workspace: h.ctx.workspace,
                    deadlineMs: limitFromSend(h.wedged, 251),
                }),
            ).rejects.toMatchObject({
                code: "CALL_OUTCOME_UNKNOWN",
                retryable: false,
            });
            const elapsed = Date.now() - t0;
            expect(elapsed).toBeLessThan(10_000);

            const { rows: callRows } = await h.mgmt._catalog.pool.query(
                `SELECT status, job_tree_state FROM "${cmsSchema}".managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = 'control'`,
                [h.box.sandboxId, h.bind.lifetimeId],
            );
            expect(callRows).toHaveLength(1);
            expect(callRows[0].status).toBe("cancelled");
            expect(callRows[0].job_tree_state).toBe("unknown");

            // Nobody can say if it still writes, so its checkout stays locked.
            const { rows: leaseRows } = await h.mgmt._catalog.pool.query(
                `SELECT checkout_ref, lease_state FROM "${cmsSchema}".checkout_writer_leases
                  WHERE sandbox_id = $1 AND lifetime_id = $2`,
                [h.box.sandboxId, h.bind.lifetimeId],
            );
            expect(leaseRows).toHaveLength(1);
            expect(leaseRows[0].lease_state).toBe("job_running");
        } finally {
            await h.close();
        }
    });

    it("a portal request that is cancelled gets the same retryable answer, whichever look of its start it is at", { timeout: TIMEOUT }, async () => {
        const h = await makePgHarness({ hangInvoke: true, lookupResult: { status: "notStarted" } });
        try {
            await h.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'running', allocation_id = 'alloc-cancelled' WHERE sandbox_id = $1`,
                [h.box.sandboxId],
            );
            const real = h.mgmt._catalog.requireSessionSandboxBinding;
            for (let at = 1; at <= 5; at += 1) {
                const request = new AbortController();
                let looks = 0;
                h.mgmt._catalog.requireSessionSandboxBinding = async function (...args) {
                    const row = await real.apply(this, args);
                    if (++looks === at) request.abort(new Error("client closed connection"));
                    return row;
                };
                await expect(h.mgmt.sessionWorkspaceFiles(h.sess.sessionId, { op: "git", folder: "working", what: "status", operationId: `op-look-${at}` }, { signal: request.signal }), `look ${at}`)
                    .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
                expect(looks).toBeGreaterThanOrEqual(at);
            }
        } finally {
            await h.close();
        }
    });

    it("PS-6 (2): client disconnect (AbortSignal) ends management-client Git read & canvas command waits immediately without waiting for default deadline, settling journal rows cleanly", { timeout: TIMEOUT }, async () => {
        const h = await makePgHarness({ hangInvoke: true, lookupResult: { status: "notStarted" } });
        try {
            // Put sandbox into running state so Git status & canvas run reach the control channel.
            await h.mgmt._catalog.pool.query(
                `UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = 'running', allocation_id = 'alloc-running-disc' WHERE sandbox_id = $1`,
                [h.box.sandboxId],
            );
            await h.mgmt._catalog.recordEvents(h.sess.sessionId, [{
                eventType: "session.canvas_updated",
                data: {
                    slot: 1,
                    rev: 1,
                    workspace: {
                        read: ["work/**"],
                        write: ["work/**"],
                        commands: {
                            show: { in: "work", run: ["cat", "{file}"], params: { file: { type: "path" } } },
                        },
                    },
                },
            }]);

            // 1. Git read aborted by client disconnect at 150 ms (default deadline is 30 s)
            const gitAbort = new AbortController();
            const gitTimer = setTimeout(() => gitAbort.abort(new Error("client closed connection")), 150);
            const t0 = Date.now();
            try {
                await expect(
                    h.mgmt.sessionWorkspaceFiles(
                        h.sess.sessionId,
                        { op: "git", folder: "working", what: "status", operationId: "op-disc-git-1" },
                        { signal: gitAbort.signal },
                    ),
                ).rejects.toMatchObject({
                    code: "PROVIDER_UNAVAILABLE",
                    retryable: true,
                });
            } finally {
                clearTimeout(gitTimer);
            }
            expect(Date.now() - t0).toBeLessThan(10_000);

            // 2. Canvas command aborted by client disconnect at 150 ms (default deadline is 35 s)
            const cvAbort = new AbortController();
            const cvTimer = setTimeout(() => cvAbort.abort(new Error("client closed connection")), 150);
            const t1 = Date.now();
            try {
                await expect(
                    h.mgmt.canvasWorkspace(
                        h.sess.sessionId,
                        1,
                        { op: "run", command: "show", params: { file: "work/README.md" }, operationId: "op-disc-cv-1" },
                        { signal: cvAbort.signal },
                    ),
                ).rejects.toMatchObject({
                    code: "PROVIDER_UNAVAILABLE",
                    retryable: true,
                });
            } finally {
                clearTimeout(cvTimer);
            }
            expect(Date.now() - t1).toBeLessThan(10_000);

            // 3. Portal file write with an already-aborted signal rejects cleanly without reserving a lease!
            const fileAbort = new AbortController();
            fileAbort.abort(new Error("client already disconnected"));
            await expect(
                h.mgmt.sessionWorkspaceFiles(
                    h.sess.sessionId,
                    {
                        op: "write",
                        folder: "working",
                        path: "never-written.txt",
                        contentBase64: Buffer.from("NOPE\n").toString("base64"),
                    },
                    { signal: fileAbort.signal },
                ),
            ).rejects.toMatchObject({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
            });

            // Zero pending control calls left behind!
            const { rows: pendingRows } = await h.mgmt._catalog.pool.query(
                `SELECT status FROM "${cmsSchema}".managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND status = 'pending'`,
                [h.box.sandboxId, h.bind.lifetimeId],
            );
            expect(pendingRows).toHaveLength(0);
        } finally {
            await h.close();
        }
    });

    it("PS-2: AdminContributionRegistry.invoke with already-aborted signal (before start or aborted during authorize) answers 504 without EVER calling the host handler", async () => {
        let handlerCalls = 0;
        const registry = new AdminContributionRegistry([{
            id: "ps2-ext",
            view: { sectionId: "ps2", parentSection: "sandboxes", title: "PS2", tables: [], actions: [] },
            operations: [{
                name: "ps2Op",
                method: "POST",
                path: "/ps2",
                summary: "Test PS-2 abort guard.",
                access: "fleet:admin",
                mutates: true,
                inputSchema: { type: "object", additionalProperties: false, properties: { abortInAuthorize: { type: "boolean" } } },
                outputSchema: { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" } }, required: ["ok"] },
                authorize: async (_principal, input) => {
                    if (input.abortInAuthorize && authorizeAbortRef) {
                        authorizeAbortRef.abort(new Error("tab closed during authorize"));
                    }
                    return true;
                },
                handler: async () => {
                    handlerCalls += 1;
                    return { ok: true };
                },
            }],
        }]);

        // Case A: signal already aborted before invoke() is entered
        let authorizeAbortRef = null;
        const preAborted = new AbortController();
        preAborted.abort(new Error("tab closed during start"));
        await expect(
            registry.invoke(ADMIN_PRINCIPAL, "ps2Op", { abortInAuthorize: false }, preAborted.signal),
        ).rejects.toMatchObject({ code: "INTERNAL_ERROR", status: 504 });
        // Yield a microtask tick to prove a queued Promise.resolve().then(...) did NOT call handler!
        await new Promise((r) => setTimeout(r, 30));
        expect(handlerCalls).toBe(0);

        // Case B: signal aborts DURING authorize()
        const midAbort = new AbortController();
        authorizeAbortRef = midAbort;
        await expect(
            registry.invoke(ADMIN_PRINCIPAL, "ps2Op", { abortInAuthorize: true }, midAbort.signal),
        ).rejects.toMatchObject({ code: "INTERNAL_ERROR", status: 504 });
        await new Promise((r) => setTimeout(r, 30));
        expect(handlerCalls).toBe(0);
    });

    it("CD-m3: runPortalFileCall deadline BEFORE writer reservation answers retryable PROVIDER_UNAVAILABLE (no lease taken); AFTER reservation answers non-retryable CALL_OUTCOME_UNKNOWN while background cleanup releases the lease", { timeout: TIMEOUT }, async () => {
        const h = await makePgHarness({ hangInvoke: false });
        try {
            const workBase = path.join(gitRoot, "sandboxes", h.box.sandboxId, "app");
            const filesConfig = {
                roots: [
                    { name: "git", path: gitRoot },
                    { name: "shared", path: sharedRoot },
                ],
                requireMarker: true,
            };

            // ── Side 1: Deadline fires BEFORE checkout writer reservation (stalled authority lookup) ──
            let releasePreReserveStall;
            const preReserveDone = new Promise((resolve) => { releasePreReserveStall = resolve; });
            const rawAuthority = createCmsToolsSandboxAuthorityStore(h.mgmt._catalog);
            const stalledAuthority = {
                ...rawAuthority,
                async requireSessionSandboxBinding(sid) {
                    const row = await rawAuthority.requireSessionSandboxBinding(sid);
                    await preReserveDone;
                    return row;
                },
            };
            const preChannel = createToolsSandboxControlChannel({
                providers: new ToolsSandboxProviderRegistry().asReadOnlyView(),
                authority: stalledAuthority,
                journal: createCmsManagedToolCallJournalStore(h.mgmt._catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(h.mgmt._catalog),
                ownerId: `portal-cdm3-pre-${crypto.randomBytes(4).toString("hex")}`,
            });

            await expect(
                preChannel.runPortalFileCall({
                    sessionId: h.sess.sessionId,
                    surface: "portal",
                    workspace: h.ctx.workspace,
                    filesConfig,
                    op: "write",
                    folderName: "work",
                    request: {
                        op: "write",
                        base: workBase,
                        rootPath: gitRoot,
                        path: "cdm3-pre.txt",
                        contentBase64: Buffer.from("NEVER_WRITTEN\n").toString("base64"),
                    },
                    operationId: "op-cdm3-pre",
                    deadlineMs: 150,
                }),
            ).rejects.toMatchObject({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
            });
            // Unblock the stalled pre-reserve call and verify it NEVER reserved a lease or wrote the file!
            releasePreReserveStall();
            await new Promise((r) => setTimeout(r, 120));
            expect(fs.existsSync(path.join(workBase, "cdm3-pre.txt"))).toBe(false);
            const { rows: preLeases } = await h.mgmt._catalog.pool.query(
                `SELECT checkout_ref FROM "${cmsSchema}".checkout_writer_leases
                  WHERE sandbox_id = $1 AND lifetime_id = $2`,
                [h.box.sandboxId, h.bind.lifetimeId],
            );
            expect(preLeases).toHaveLength(0);

            // ── Side 2: Deadline fires AFTER checkout writer reservation (stalled look at the lock) ──
            let releasePostReserveStall;
            const postReserveDone = new Promise((resolve) => { releasePostReserveStall = resolve; });
            let lookReached;
            const lookEntered = new Promise((resolve) => { lookReached = resolve; });
            // The file writer gets the call's time limit too, counted from its own start. A slow reservation
            // starts it 2 s later, so the save has 2 s left after the caller's deadline.
            const realLeases = createCmsCheckoutWriterLeaseStore(h.mgmt._catalog);
            const postChannel = createToolsSandboxControlChannel({
                providers: new ToolsSandboxProviderRegistry().asReadOnlyView(),
                authority: rawAuthority,
                journal: createCmsManagedToolCallJournalStore(h.mgmt._catalog),
                writerLeases: {
                    ...realLeases,
                    async reserve(req) {
                        const reserved = await realLeases.reserve(req);
                        await new Promise((r) => setTimeout(r, 2000));
                        return reserved;
                    },
                    async transition(req) {
                        lookReached();
                        await postReserveDone;
                        return realLeases.transition(req);
                    },
                },
                ownerId: `portal-cdm3-post-${crypto.randomBytes(4).toString("hex")}`,
            });

            const savePromise = postChannel.runPortalFileCall({
                sessionId: h.sess.sessionId,
                surface: "portal",
                workspace: h.ctx.workspace,
                filesConfig,
                op: "write",
                folderName: "work",
                request: {
                    op: "write",
                    base: workBase,
                    rootPath: gitRoot,
                    path: "cdm3-post.txt",
                    contentBase64: Buffer.from("MAY_STILL_COMPLETE\n").toString("base64"),
                },
                operationId: "op-cdm3-post",
                deadlineMs: 4000,
            });
            const settled = savePromise.then(() => "settled", () => "settled");
            // Confirm reservation was taken BEFORE the deadline fires!
            expect(await Promise.race([lookEntered.then(() => "reserved"), settled])).toBe("reserved");
            const { rows: midLeases } = await h.mgmt._catalog.pool.query(
                `SELECT checkout_ref, lease_state FROM "${cmsSchema}".checkout_writer_leases
                  WHERE sandbox_id = $1 AND lifetime_id = $2`,
                [h.box.sandboxId, h.bind.lifetimeId],
            );
            expect(midLeases).toHaveLength(1);
            expect(midLeases[0].lease_state).toBe("active");

            await expect(savePromise).rejects.toMatchObject({
                code: "CALL_OUTCOME_UNKNOWN",
                retryable: false,
                message: "The save got no answer in time. It may still be written. Check the file before you save again.",
            });

            // Unblock the background write -> completes and releases its checkout writer lease in finally!
            releasePostReserveStall();
            const deadlineWait = Date.now() + 5000;
            let remainingLeases = 1;
            while (Date.now() < deadlineWait) {
                const { rows } = await h.mgmt._catalog.pool.query(
                    `SELECT checkout_ref FROM "${cmsSchema}".checkout_writer_leases
                      WHERE sandbox_id = $1 AND lifetime_id = $2`,
                    [h.box.sandboxId, h.bind.lifetimeId],
                );
                remainingLeases = rows.length;
                if (remainingLeases === 0) break;
                await new Promise((r) => setTimeout(r, 40));
            }
            expect(remainingLeases).toBe(0);
            expect(fs.readFileSync(path.join(workBase, "cdm3-post.txt"), "utf8")).toBe("MAY_STILL_COMPLETE\n");
        } finally {
            await h.close();
        }
    });

    /** The locks of the saves of this session. */
    async function locksOf(h) {
        const { rows } = await h.mgmt._catalog.pool.query(
            `SELECT lease_state FROM "${cmsSchema}".checkout_writer_leases
              WHERE sandbox_id = $1 AND lifetime_id = $2`,
            [h.box.sandboxId, h.bind.lifetimeId],
        );
        return rows.map((row) => row.lease_state);
    }

    function saveFile(channel, h, name, { timeoutMs, surface = "portal" } = {}) {
        return channel.runPortalFileCall({
            sessionId: h.sess.sessionId,
            surface,
            workspace: h.ctx.workspace,
            filesConfig: {
                roots: [
                    { name: "git", path: gitRoot },
                    { name: "shared", path: sharedRoot },
                ],
                requireMarker: true,
                ...(timeoutMs ? { timeoutMs } : {}),
            },
            op: "write",
            folderName: "work",
            request: {
                op: "write",
                base: path.join(gitRoot, "sandboxes", h.box.sandboxId, "app"),
                rootPath: gitRoot,
                path: name,
                contentBase64: Buffer.from(`${name}\n`).toString("base64"),
            },
            operationId: `op-${name}`,
        });
    }

    for (const surface of ["portal", "canvas"]) {
        it(`a ${surface} save that its own time limit cuts off frees its folder at once, and the next save works`, { timeout: TIMEOUT }, async () => {
            const h = await makePgHarness({ hangInvoke: false });
            try {
                await expect(saveFile(h.channel, h, `cut-${surface}.txt`, { timeoutMs: 1, surface }))
                    .rejects.toMatchObject({ code: "WORKSPACE_FILES_TIMEOUT" });
                expect(await locksOf(h)).toEqual([]);
                await saveFile(h.channel, h, `after-${surface}.txt`, { surface });
                expect(await locksOf(h)).toEqual([]);
            } finally {
                await h.close();
            }
        });
    }

    /** The database refuses `event` on `table` until the returned function runs. */
    async function refuse(h, table, event) {
        const { pool } = h.mgmt._catalog;
        const name = `refuse_${crypto.randomBytes(4).toString("hex")}`;
        await pool.query(`CREATE FUNCTION "${cmsSchema}".${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
        await pool.query(`CREATE TRIGGER ${name} BEFORE ${event} ON "${cmsSchema}".${table} FOR EACH ROW EXECUTE FUNCTION "${cmsSchema}".${name}()`);
        return () => pool.query(`DROP FUNCTION "${cmsSchema}".${name}() CASCADE`);
    }

    it.each([["a finished", {}, "refused by the test"], ["a cut-off", { timeoutMs: 1 }, "WORKSPACE_FILES_TIMEOUT"]])("a lock that the database did not take back from %s save ends by itself", { timeout: TIMEOUT }, async (_name, limit, says) => {
        const h = await makePgHarness({ hangInvoke: false });
        try {
            const accept = await refuse(h, "checkout_writer_leases", "DELETE");
            try {
                const error = await saveFile(h.channel, h, "first.txt", limit).then(() => null, (err) => err);
                expect(`${error?.code} ${error?.message}`).toContain(says);
                expect(await locksOf(h)).toEqual(["active"]);
            } finally {
                await accept();
            }
            await expect(saveFile(h.channel, h, "second.txt")).rejects.toMatchObject({ code: "WORKSPACE_BUSY", retryable: true });
            await h.mgmt._catalog.pool.query(`UPDATE "${cmsSchema}".checkout_writer_leases SET updated_at = now() - interval '46 seconds'`);
            await saveFile(h.channel, h, "second.txt");
            expect(await locksOf(h)).toEqual([]);
        } finally {
            await h.close();
        }
    });

    it("a lock write ends when its connection no longer answers, and the next one uses a new connection", { timeout: TIMEOUT }, async () => {
        const catalog = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            const client = await catalog.pool.connect();
            client.connection.stream.pause();
            client.release();
            const holder = { sandboxId: "none", sessionId: "none", lifetimeId: "none", role: "control", callId: "none" };
            await expect(catalog.releaseCheckoutWriterLeasesForCall(holder)).rejects.toThrow();
            expect(await catalog.releaseCheckoutWriterLeasesForCall(holder)).toBe(0);
        } finally {
            await catalog.close();
        }
    });
});
