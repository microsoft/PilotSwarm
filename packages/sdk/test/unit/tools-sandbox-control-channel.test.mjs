/**
 * Unit 4 Part C tests: Portal control channel — injective client operationId
 * call IDs & lost-reply retry idempotency (M1), control-role reconciliation,
 * read-only Git classification, single-flight + cross-process owner fence,
 * missing-workspace refusal (M6), and no host cwd or owner email (m10).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    ToolsSandboxDispatcher,
    canonicalizeJsonRfc8785,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import {
    createToolsSandboxControlChannel,
    derivePortalControlCallId,
    encodePortalSourceCallId,
    classifyWorkspaceGitExecution,
} from "../../dist/tools-sandbox-control.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const CATALOG = { ref: "fixture:1", digest: "b".repeat(64) };

describe("Unit 4C: Portal control channel (M1, M6, m10)", () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn().catch(() => {});
        }
    });

    function makeFixture(overrides = {}) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-u4c-ctrl-"));
        const cartDir = path.join(tmpDir, "cart");
        const docsDir = path.join(tmpDir, "docs");
        fs.mkdirSync(cartDir, { recursive: true });
        fs.mkdirSync(docsDir, { recursive: true });
        fs.writeFileSync(path.join(cartDir, "total.txt"), "29\n", "utf8");
        cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

        const workspace = {
            workspaceRef: "wsref:box-42",
            revision: "wrev-1",
            folders: [
                { name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart-9", readOnly: false, required: true },
                { name: "docs", sourceRef: "src:docs", checkoutRef: "chk:docs-1", readOnly: true, required: false },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cart": cartDir, "src:docs": docsDir },
        });

        const calls = [];
        const provider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const acq = await baseProvider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            calls.push(call);
                            if (overrides.onInvoke) {
                                const handled = await overrides.onInvoke(call, sig, inner);
                                if (handled !== undefined) return handled;
                            }
                            if (call.name === "workspace_git" || call.name === "canvas_command") {
                                return {
                                    callId: call.callId,
                                    ref: call.ref,
                                    exitCode: 0,
                                    jobTreeState: "exited",
                                    result: {
                                        exitCode: 0,
                                        stdout: `${call.name}:${JSON.stringify(call.arguments.args ?? [])}\n`,
                                        stderr: "",
                                        truncated: false,
                                        durationMs: 2,
                                    },
                                };
                            }
                            return inner.invoke(call, sig);
                        },
                        async lookup(ref, sig) {
                            if (overrides.onLookup) {
                                const handled = await overrides.onLookup(ref, sig, inner);
                                if (handled !== undefined) return handled;
                            }
                            return inner.lookup(ref, sig);
                        },
                    },
                };
            },
        };

        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        cleanups.push(async () => {
            const sb = await authority.getToolsSandbox("box-42");
            if (sb?.allocationId) {
                await baseProvider.stop({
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

        authority.registerSharedSandbox({
            sandboxId: "box-42",
            ownerId: "entra:ana",
            providerId: provider.id,
            profileId: "proc-runtime24",
            profileRevision: "r1",
            workspaceRef: workspace.workspaceRef,
            workspaceRevision: workspace.revision,
        });
        authority.bindSession({
            sessionId: "sess-1",
            lifetimeId: "life-1",
            kind: "shared",
            sandboxId: "box-42",
        });

        return { tmpDir, cartDir, workspace, registry, authority, journal, writerLeases, calls };
    }

    it("M1: derivePortalControlCallId matches unit4-callid scheme, is injective, and rejects blank/invalid input", () => {
        const expectedHash = crypto
            .createHash("sha256")
            .update(canonicalizeJsonRfc8785(["control", "op-42", 0]), "utf8")
            .digest("hex")
            .slice(0, 40);
        assert.equal(derivePortalControlCallId("op-42"), `ctrl:0:${expectedHash}`);
        assert.equal(derivePortalControlCallId("op-42", 0), `ctrl:0:${expectedHash}`);

        // Formerly-colliding pairs must produce distinct callIds.
        assert.notEqual(derivePortalControlCallId("Zm9v+/YmFy"), derivePortalControlCallId("Zm9v//YmFy"));
        assert.notEqual(derivePortalControlCallId("op a"), derivePortalControlCallId("op_a"));
        assert.notEqual(
            derivePortalControlCallId(`${"x".repeat(200)}A`),
            derivePortalControlCallId(`${"x".repeat(200)}B`),
        );
        assert.notEqual(derivePortalControlCallId("op-42", 0), derivePortalControlCallId("op-42", 1));

        // encodePortalSourceCallId preserves valid identifiers and hashes invalid ones injectively.
        assert.equal(encodePortalSourceCallId("op-valid_1.2:3"), "op-valid_1.2:3");
        assert.notEqual(encodePortalSourceCallId("Zm9v+/YmFy"), encodePortalSourceCallId("Zm9v//YmFy"));
        assert.match(encodePortalSourceCallId("Zm9v+/YmFy"), /^h:[0-9a-f]{40}$/);

        // Missing/blank operationId or invalid ordinal throws INVALID_INPUT.
        for (const bad of ["", "   ", null, undefined]) {
            assert.throws(
                () => derivePortalControlCallId(bad),
                (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
            );
        }
        for (const badOrd of [-1, 1.5, NaN]) {
            assert.throws(
                () => derivePortalControlCallId("op-1", badOrd),
                (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
            );
        }
    });

    it("M1 + M6: lost reply on portal git commit followed by retry reconciles control role and does not run commit twice", async () => {
        let commitExecutions = 0;
        const completedByCallId = new Map();

        const { workspace, registry, authority, journal, writerLeases } = makeFixture({
            onInvoke(call) {
                if (call.name === "workspace_git" && call.arguments?.args?.[0] === "commit") {
                    commitExecutions += 1;
                    const outcome = {
                        callId: call.callId,
                        ref: call.ref,
                        exitCode: 0,
                        jobTreeState: "exited",
                        result: {
                            exitCode: 0,
                            stdout: "[main abc1234] save total\n",
                            stderr: "",
                            truncated: false,
                            durationMs: 8,
                        },
                    };
                    completedByCallId.set(call.callId, outcome);
                    // Simulate portal-1 losing channel ownership (STALE_EPOCH) after commit ran in sandbox!
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "portal-1 superseded by portal-2 before reply arrived",
                    });
                }
                return undefined;
            },
            onLookup(ref) {
                const outcome = completedByCallId.get(ref.callId);
                if (outcome) return { status: "completed", outcome };
                return { status: "notStarted" };
            },
        });

        const portal1 = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-1",
        });

        // Attempt 1: commit runs once in sandbox, portal-1 loses channel ownership losing reply.
        await assert.rejects(
            () => portal1.runCommand({
                sessionId: "sess-1",
                operationId: "client-op-commit-1",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["commit", "-m", "save total"], directory: { folder: "work", relativePath: "" } },
                targetFolder: "work",
                catalog: CATALOG,
                workspace,
            }),
        );
        assert.equal(commitExecutions, 1);

        // Retry with the SAME client operationId (e.g. from portal replica 2 after portal-1 died):
        // must reconcile the pending control call and return the recorded commit outcome WITHOUT re-running!
        const portal2 = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-2",
        });

        await assert.rejects(portal2.reconcileControlCalls({ sessionId: "sess-1", catalog: CATALOG, workspace }), { code: "WORKSPACE_BUSY" });
        // The time limit of the command of the first portal is over, so the second one may take the channel.
        const callsOf = journal.listMemberCallsSync.bind(journal);
        journal.listMemberCallsSync = (filter) => callsOf(filter).map((call) => ({ ...call, createdAt: new Date(Date.now() - 86_000).toISOString() }));

        // Explicit reconcileControlCalls resolves the pending control call cleanly.
        const recon = await portal2.reconcileControlCalls({
            sessionId: "sess-1",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(recon.blocked, false);
        assert.equal(recon.resolved.length, 1);
        assert.equal(recon.resolved[0].status, "completed");

        const retried = await portal2.runCommand({
            sessionId: "sess-1",
            operationId: "client-op-commit-1",
            toolName: "workspace_git",
            arguments: { program: "git", args: ["commit", "-m", "save total"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(retried.stdout, "[main abc1234] save total\n");
        assert.equal(commitExecutions, 1, "retried portal git commit must not execute a second time");
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0);
    });

    it("M6: read-only Git takes NO write lease (succeeds while agent service holds checkout), mutating Git gets WORKSPACE_BUSY", async () => {
        assert.equal(classifyWorkspaceGitExecution("status"), "read");
        assert.equal(classifyWorkspaceGitExecution("log"), "read");
        assert.equal(classifyWorkspaceGitExecution("show"), "read");
        assert.equal(classifyWorkspaceGitExecution("file"), "read");
        assert.equal(classifyWorkspaceGitExecution("compare"), "read");
        assert.equal(classifyWorkspaceGitExecution("checkout"), "write");
        assert.equal(classifyWorkspaceGitExecution("restore"), "write");
        assert.equal(classifyWorkspaceGitExecution(undefined, ["status", "--porcelain=v2"]), "read");
        assert.equal(classifyWorkspaceGitExecution(undefined, ["diff", "--numstat"]), "read");
        assert.equal(classifyWorkspaceGitExecution(undefined, ["stash", "list"]), "read");
        assert.equal(classifyWorkspaceGitExecution(undefined, ["stash", "push"]), "write");
        assert.equal(classifyWorkspaceGitExecution(undefined, ["commit", "-m", "hi"]), "write");
        assert.equal(classifyWorkspaceGitExecution(undefined, ["unknown-subcmd"]), "write");

        const { workspace, registry, authority, journal, writerLeases } = makeFixture();

        // Simulate Fix holding chk:cart-9 with a running background service.
        const held = await writerLeases.reserve({
            checkoutRefs: ["chk:cart-9"],
            holder: {
                sandboxId: "box-42",
                sessionId: "sess-fix",
                lifetimeId: "life-fix",
                role: "agent",
                callId: "bg-service-1",
                allocationId: "alloc-1",
                startId: "start-1",
            },
        });
        assert.equal(held.ok, true);
        await writerLeases.transition({
            checkoutRefs: ["chk:cart-9"],
            holder: {
                sandboxId: "box-42",
                sessionId: "sess-fix",
                lifetimeId: "life-fix",
                role: "agent",
                callId: "bg-service-1",
            },
            state: "job_running",
        });

        const control = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-1",
        });

        // Read-only git status & diff succeed with zero writer leases!
        const statusRes = await control.runCommand({
            sessionId: "sess-1",
            operationId: "op-ro-status",
            toolName: "workspace_git",
            arguments: { program: "git", args: ["status", "--porcelain=v2"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(statusRes.exitCode, 0);

        const diffRes = await control.runCommand({
            sessionId: "sess-1",
            operationId: "op-ro-diff",
            toolName: "workspace_git",
            arguments: { program: "git", args: ["diff", "--numstat"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(diffRes.exitCode, 0);

        // Mutating git commit gets WORKSPACE_BUSY!
        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-mut-commit",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["commit", "-m", "blocked"], directory: { folder: "work", relativePath: "" } },
                targetFolder: "work",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );

        // Fix's lease is untouched!
        const leases = await writerLeases.list(["chk:cart-9"]);
        assert.equal(leases.length, 1);
        assert.equal(leases[0].state, "job_running");
    });

    it("M6: single-flight per process prevents cold-start self-takeover and never bumps epoch per request", async () => {
        const { workspace, registry, authority, journal, writerLeases } = makeFixture();
        let beginCalls = 0;
        const origBegin = authority.beginToolsSandboxAcquire.bind(authority);
        authority.beginToolsSandboxAcquire = async (req) => {
            beginCalls += 1;
            await new Promise((r) => setTimeout(r, 15));
            return origBegin(req);
        };

        const control = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-1",
        });

        // 4 parallel cold-start read-only calls on the same process must share ONE acquire!
        const results = await Promise.all([1, 2, 3, 4].map((i) => control.runCommand({
            sessionId: "sess-1",
            operationId: `op-par-${i}`,
            toolName: "workspace_git",
            arguments: { program: "git", args: ["status"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        })));
        assert.equal(results.length, 4);
        assert.equal(beginCalls, 1, "parallel cold-start control calls must single-flight acquire");

        const bindingAfter = await authority.requireSessionSandboxBinding("sess-1");
        assert.equal(bindingAfter.controlLeaseEpoch, 1);

        // Sequential call from same process does not bump epoch either.
        await control.runCommand({
            sessionId: "sess-1",
            operationId: "op-seq-5",
            toolName: "workspace_git",
            arguments: { program: "git", args: ["log"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(beginCalls, 1);
        assert.equal((await authority.requireSessionSandboxBinding("sess-1")).controlLeaseEpoch, 1);
    });

    it("M6: two portal replicas cannot steal control_lease_epoch mid-operation (owner fence)", async () => {
        let releaseCommit;
        let commitStarted;
        const commitStartedP = new Promise((r) => { commitStarted = r; });
        const commitGate = new Promise((r) => { releaseCommit = r; });

        const { workspace, registry, authority, journal, writerLeases } = makeFixture({
            async onInvoke(call) {
                if (call.name === "workspace_git" && call.arguments?.args?.[0] === "commit") {
                    commitStarted();
                    await commitGate;
                    return {
                        callId: call.callId,
                        ref: call.ref,
                        exitCode: 0,
                        jobTreeState: "exited",
                        result: { exitCode: 0, stdout: "committed\n", stderr: "", truncated: false, durationMs: 10 },
                    };
                }
                return undefined;
            },
        });

        const portal1 = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-replica-1",
        });
        const portal2 = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-replica-2",
        });

        // Replica 1 starts a git commit.
        const p1Commit = portal1.runCommand({
            sessionId: "sess-1",
            operationId: "op-p1-commit",
            toolName: "workspace_git",
            arguments: { program: "git", args: ["commit", "-m", "v1"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        await commitStartedP;
        const epochDuringCommit = (await authority.requireSessionSandboxBinding("sess-1")).controlLeaseEpoch;

        // While replica 1's commit is in flight, replica 2 tries git status:
        // MUST be fenced out (WORKSPACE_BUSY) without advancing controlLeaseEpoch!
        await assert.rejects(
            () => portal2.runCommand({
                sessionId: "sess-1",
                operationId: "op-p2-status",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["status"], directory: { folder: "work", relativePath: "" } },
                targetFolder: "work",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY" && err.retryable === true,
        );
        assert.equal(
            (await authority.requireSessionSandboxBinding("sess-1")).controlLeaseEpoch,
            epochDuringCommit,
            "replica 2 must not bump control_lease_epoch while replica 1 is mid-operation",
        );

        // Replica 1's commit finishes cleanly with ZERO STALE_EPOCH!
        releaseCommit();
        const commitRes = await p1Commit;
        assert.equal(commitRes.stdout, "committed\n");

        // Now that replica 1 is idle, replica 2 can run git status cleanly.
        const statusRes = await portal2.runCommand({
            sessionId: "sess-1",
            operationId: "op-p2-status-retry",
            toolName: "workspace_git",
            arguments: { program: "git", args: ["status"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(statusRes.exitCode, 0);
    });

    it("M6: missing workspace, read-only folder, or unknown folder is refused (no unguarded write)", async () => {
        const { workspace, registry, authority, journal, writerLeases, calls } = makeFixture();
        const control = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-1",
        });

        // Missing workspace on write -> WORKSPACE_UNAVAILABLE.
        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-no-ws",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["commit", "-m", "nope"], directory: { folder: "work", relativePath: "" } },
                targetFolder: "work",
                catalog: CATALOG,
                workspace: undefined,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_UNAVAILABLE",
        );

        // Missing workspace on canvas_command -> WORKSPACE_UNAVAILABLE.
        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-no-ws-canvas",
                toolName: "canvas_command",
                arguments: { program: "git", args: ["status"], directory: { folder: "work", relativePath: "" } },
                targetFolder: "work",
                catalog: CATALOG,
                workspace: undefined,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_UNAVAILABLE",
        );

        // Mutating Git on readOnly folder -> WORKSPACE_FORBIDDEN.
        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-ro-folder",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["checkout", "main"], directory: { folder: "docs", relativePath: "" } },
                targetFolder: "docs",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_FORBIDDEN",
        );

        // Unknown folder -> WORKSPACE_NOT_FOUND.
        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-unknown-folder",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["status"], directory: { folder: "ghost", relativePath: "" } },
                targetFolder: "ghost",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_NOT_FOUND",
        );

        assert.equal(calls.length, 0, "refused calls must never reach the sandbox provider");
    });

    it("m10: refuses host cwd and personal email addresses in managed control arguments", async () => {
        const { workspace, registry, authority, journal, writerLeases, calls } = makeFixture();
        const control = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-1",
        });

        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-host-cwd",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["status"], cwd: "/ws/git/sessions/secret/cart" },
                targetFolder: "work",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
        );

        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-owner-email",
                toolName: "workspace_git",
                arguments: {
                    program: "git",
                    args: ["checkout", "main"],
                    directory: { folder: "work", relativePath: "" },
                    author: { name: "Ana", email: "ana@example.com" },
                },
                targetFolder: "work",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
        );

        assert.equal(calls.length, 0);

        // Synthetic non-personal author + opaque directory is accepted.
        const ok = await control.runCommand({
            sessionId: "sess-1",
            operationId: "op-safe-args",
            toolName: "workspace_git",
            arguments: {
                program: "git",
                args: ["checkout", "main"],
                directory: { folder: "work", relativePath: "" },
                author: { name: "Ana", email: "workspace@pilotswarm.invalid" },
            },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(ok.exitCode, 0);
    });

    it("M6: worker move during a mutating portal Git command + concurrent agent file read completes both while competing shell gets WORKSPACE_BUSY", async () => {
        let releaseGit;
        let gitStarted;
        const gitStartedP = new Promise((r) => { gitStarted = r; });
        const gitGate = new Promise((r) => { releaseGit = r; });

        const { workspace, registry, authority, journal, writerLeases } = makeFixture({
            async onInvoke(call) {
                if (call.name === "workspace_git" && call.arguments?.args?.[0] === "checkout") {
                    gitStarted();
                    await gitGate;
                    return {
                        callId: call.callId,
                        ref: call.ref,
                        exitCode: 0,
                        jobTreeState: "exited",
                        result: { exitCode: 0, stdout: "Switched to branch 'main'\n", stderr: "", truncated: false, durationMs: 6 },
                    };
                }
                return undefined;
            },
        });

        const worker1 = new ToolsSandboxDispatcher({ providers: registry, authority, journal, writerLeases, ownerId: "worker-1" });
        const worker2 = new ToolsSandboxDispatcher({ providers: registry, authority, journal, writerLeases, ownerId: "worker-2" });
        const control = createToolsSandboxControlChannel({ providers: registry, authority, journal, writerLeases, ownerId: "portal-1" });

        // Start mutating portal Git checkout on control channel (reserves chk:cart-9).
        const gitPromise = control.runCommand({
            sessionId: "sess-1",
            operationId: "op-move-git-checkout",
            toolName: "workspace_git",
            gitWhat: "checkout",
            arguments: { program: "git", args: ["checkout", "main"], directory: { folder: "work", relativePath: "" } },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        await gitStartedP;

        // Competing agent write on worker-1 gets WORKSPACE_BUSY!
        await assert.rejects(
            () => worker1.invoke({
                sessionId: "sess-1",
                role: "agent",
                callId: "call-shell-during-git",
                turnId: "0.1",
                sourceCallId: "1",
                name: "append_counter",
                arguments: { tag: "shell" },
                executionClass: "write",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );

        // Worker moves to worker-2 (advances agent_lease_epoch ONLY) and executes an agent file read!
        const readRes = await worker2.invoke({
            sessionId: "sess-1",
            role: "agent",
            callId: "call-read-after-move",
            turnId: "0.2",
            sourceCallId: "2",
            name: "read_file",
            arguments: { sourceRef: "src:cart", relativePath: "total.txt" },
            executionClass: "read",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(readRes.result.content, "29\n");

        // Portal Git finishes cleanly with ZERO STALE_EPOCH!
        releaseGit();
        const gitOut = await gitPromise;
        assert.equal(gitOut.exitCode, 0);
        assert.match(gitOut.stdout, /Switched to branch/);
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0);
    });
});
