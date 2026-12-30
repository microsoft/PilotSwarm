/**
 * Unit 4 Part C tests: Management-client portal file saves/moves/deletes,
 * canvas file & command operations, management Git, Scenario Steps 4 & 5,
 * null-path zero overhead (B9c), fail-closed unwired runtime (B4), m10
 * and sanitization.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    PilotSwarmManagementClient,
    ToolsSandboxError,
    ToolsSandboxProviderRegistry,
    WORKSPACE_FILE_ERROR_CODES,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { createToolsSandboxControlChannel } from "../../dist/tools-sandbox-control.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { FilesystemArtifactStore } from "../../dist/session-store.js";

const linuxOnly = process.platform !== "linux" && "sandboxed sessions need a Linux host";

const CATALOG = { ref: "fixture:1", digest: "c".repeat(64) };
const ANA = {
    provider: "entra",
    subject: "ana-sub-1",
    displayName: "Ana",
    email: "ana@example.com",
};
describe("Unit 4C: Portal files, Git, canvas, and null-path preservation", () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn().catch(() => {});
        }
    });

    function makePortalHarness({
        bindingKind = "shared",
        wireControl = true,
        returnWorkspace = true,
        onInvoke = null,
        onLookup = null,
    } = {}) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-u4c-portal-"));
        const rootDir = path.join(tmpDir, "root");
        const cartDir = path.join(rootDir, "cart");
        const secondDir = path.join(rootDir, "second");
        fs.mkdirSync(path.join(cartDir, "src"), { recursive: true });
        fs.mkdirSync(path.join(cartDir, ".git"), { recursive: true });
        fs.mkdirSync(secondDir, { recursive: true });
        fs.writeFileSync(path.join(rootDir, ".pilotswarm-export"), "ok\n", "utf8");
        fs.writeFileSync(path.join(cartDir, "src", "total.txt"), "29\n", "utf8");
        fs.writeFileSync(path.join(secondDir, "notes.txt"), "second\n", "utf8");
        cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

        const workspace = {
            workspaceRef: "wsref:box-42",
            revision: "wrev-1",
            folders: [
                { name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart-9", readOnly: false, required: true },
                { name: "second", sourceRef: "src:second", checkoutRef: "chk:second-2", readOnly: false, required: false },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cart": cartDir, "src:second": secondDir },
        });
        const capturedCalls = [];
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
                            capturedCalls.push(call);
                            if (onInvoke) {
                                const handled = await onInvoke(call, sig, inner);
                                if (handled !== undefined) return handled;
                            }
                            if (call.name === "workspace_git") {
                                const args = call.arguments?.args ?? [];
                                if (args[0] === "status") {
                                    return {
                                        callId: call.callId,
                                        ref: call.ref,
                                        exitCode: 0,
                                        jobTreeState: "exited",
                                        result: { exitCode: 0, stdout: "# branch.oid 0123456789abcdef\0# branch.head main\0", stderr: "", truncated: false, durationMs: 2 },
                                    };
                                }
                                if (args[0] === "stash" && args[1] === "list") {
                                    return {
                                        callId: call.callId,
                                        ref: call.ref,
                                        exitCode: 0,
                                        jobTreeState: "exited",
                                        result: { exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 2 },
                                    };
                                }
                                if (args[0] === "diff") {
                                    return {
                                        callId: call.callId,
                                        ref: call.ref,
                                        exitCode: 0,
                                        jobTreeState: "exited",
                                        result: { exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 2 },
                                    };
                                }
                                return {
                                    callId: call.callId,
                                    ref: call.ref,
                                    exitCode: 0,
                                    jobTreeState: "exited",
                                    result: { exitCode: 0, stdout: "ok\n", stderr: "", truncated: false, durationMs: 2 },
                                };
                            }
                            if (call.name === "canvas_command") {
                                return {
                                    callId: call.callId,
                                    ref: call.ref,
                                    exitCode: 0,
                                    jobTreeState: "exited",
                                    result: { exitCode: 0, stdout: "canvas-ok\n", stderr: "", truncated: false, durationMs: 2 },
                                };
                            }
                            return inner.invoke(call, sig);
                        },
                        async lookup(ref, sig) {
                            if (onLookup) {
                                const handled = await onLookup(ref, sig, inner);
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

        let bindingReads = 0;
        const origRequireBinding = authority.requireSessionSandboxBinding.bind(authority);
        authority.requireSessionSandboxBinding = async (sid) => {
            bindingReads += 1;
            return origRequireBinding(sid);
        };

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

        if (bindingKind !== "null") {
            authority.registerSharedSandbox({
                sandboxId: "box-42",
                ownerId: `${ANA.provider}:${ANA.subject}`,
                providerId: provider.id,
                profileId: "proc-runtime24",
                profileRevision: "r1",
                workspaceRef: workspace.workspaceRef,
                workspaceRevision: workspace.revision,
            });
            authority.bindSession({
                sessionId: "sess-1",
                lifetimeId: "life-1",
                kind: bindingKind,
                sandboxId: "box-42",
            });
        } else {
            authority.bindSession({
                sessionId: "sess-1",
                lifetimeId: "life-1",
                kind: "null",
                sandboxId: null,
            });
        }

        const controlChannel = createToolsSandboxControlChannel({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-1",
        });

        const client = new PilotSwarmManagementClient({
            store: "postgres://unused",
            workspaceFiles: {
                roots: [{ name: "git", path: rootDir }],
                requireMarker: true,
            },
            canvasCommands: { allow: ["git", "echo"] },
            ...(wireControl
                ? {
                    toolsSandboxControl: {
                        channel: controlChannel,
                        resolveContext: async () => ({
                            catalog: CATALOG,
                            workspace: returnWorkspace ? workspace : undefined,
                        }),
                    },
                }
                : {}),
        });

        // Stub started state & catalog + workspace view directly for deterministic unit testing.
        const recordedEvents = [];
        const canvasDeclaration = {
            read: ["work/**", "second/**"],
            write: ["work/**", "second/**"],
            watch: false,
            commands: {
                check: { in: "work", run: ["echo", "hi"], params: {}, timeoutSeconds: 10, maxOutputBytes: 4096 },
            },
        };
        const sessionRow = {
            sessionId: "sess-1",
            state: "idle",
            owner: ANA,
            toolsSandboxKind: bindingKind,
        };
        client._started = true;
        client._catalog = {
            getSession: async (sid) => (sid === "sess-1" ? sessionRow : null),
            recordEvents: async (sid, evts) => { recordedEvents.push(...evts); },
            getSessionEventsBefore: async () => [],
        };
        client.getSessionWorkspace = async () => ({
            workspace: {
                root: "git",
                folder: "cart",
                extra: { second: { root: "git", folder: "second" } },
            },
            defaults: null,
            revision: 1,
            turnRevision: 1,
            held: false,
            heldPrompts: 0,
            path: cartDir,
            extraPaths: { second: secondDir },
            adopted: null,
            toolsSandboxKind: bindingKind,
        });
        client._canvasWorkspaceDeclaration = async () => ({ declaration: canvasDeclaration });

        return {
            tmpDir,
            rootDir,
            cartDir,
            secondDir,
            workspace,
            authority,
            journal,
            writerLeases,
            controlChannel,
            client,
            sessionRow,
            capturedCalls,
            recordedEvents,
            getBindingReads: () => bindingReads,
        };
    }

    it("B9c: null (Worker) session makes ZERO sandbox binding queries or writer leases on portal files, Git, and canvas", async () => {
        const { client, cartDir, writerLeases, getBindingReads } = makePortalHarness({
            bindingKind: "null",
            wireControl: true,
        });

        const readRes = await client.sessionWorkspaceFiles("sess-1", { op: "read", folder: "working", path: "src/total.txt" });
        assert.equal(Buffer.from(readRes.contentBase64, "base64").toString("utf8"), "29\n");

        const writeRes = await client.sessionWorkspaceFiles("sess-1", {
            op: "write",
            folder: "working",
            path: "src/total.txt",
            contentBase64: Buffer.from("31\n").toString("base64"),
            ifMatch: readRes.etag,
        });
        assert.equal(writeRes.ok !== false, true);
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "31\n");

        const canvasWrite = await client.canvasWorkspace("sess-1", 1, {
            op: "write",
            path: "work/src/canvas.txt",
            contentBase64: Buffer.from("cv\n").toString("base64"),
        });
        assert.equal(canvasWrite.path, "work/src/canvas.txt");

        assert.equal(getBindingReads(), 0, "null session must perform zero sandbox binding queries");
        assert.equal((await writerLeases.list()).length, 0);
    });

    it("B4: managed session fails closed with SANDBOX_BINDING_MISSING when toolsSandboxControl is unwired (no silent local fallback)", { skip: linuxOnly }, async () => {
        const { client, cartDir } = makePortalHarness({
            bindingKind: "shared",
            wireControl: false,
        });

        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", {
                op: "write",
                folder: "working",
                path: "src/total.txt",
                contentBase64: Buffer.from("99\n").toString("base64"),
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_BINDING_MISSING",
        );
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "29\n");

        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", {
                op: "git",
                folder: "working",
                what: "status",
                operationId: "op-unwired-git",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_BINDING_MISSING",
        );

        await assert.rejects(
            () => client.canvasWorkspace("sess-1", 1, {
                op: "run",
                command: "check",
                operationId: "op-unwired-canvas",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_BINDING_MISSING",
        );

        await assert.rejects(
            () => client.canvasWorkspace("sess-1", 1, {
                op: "write",
                path: "work/src/total.txt",
                contentBase64: Buffer.from("99\n").toString("base64"),
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_BINDING_MISSING",
        );
    });

    it("Scenario Step 4 + M6: portal save reserves checkout, stale tag returns WORKSPACE_FILES_CONFLICT leaving 31, move reserves both checkouts", { skip: linuxOnly }, async () => {
        const { client, cartDir, secondDir, writerLeases } = makePortalHarness({
            bindingKind: "shared",
            wireControl: true,
        });

        // Read 29 (pure read -> no lease).
        const read29 = await client.sessionWorkspaceFiles("sess-1", { op: "read", folder: "working", path: "src/total.txt" });
        assert.equal(Buffer.from(read29.contentBase64, "base64").toString("utf8"), "29\n");

        // Save 31 using etag for 29.
        const save31 = await client.sessionWorkspaceFiles("sess-1", {
            op: "write",
            folder: "working",
            path: "src/total.txt",
            contentBase64: Buffer.from("31\n").toString("base64"),
            ifMatch: read29.etag,
        });
        assert.ok(save31.etag && save31.etag !== read29.etag);
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "31\n");
        assert.equal((await writerLeases.list()).length, 0);

        // Second save using old etag for 29 -> WORKSPACE_FILES_CONFLICT with current etag; file still 31.
        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", {
                op: "write",
                folder: "working",
                path: "src/total.txt",
                contentBase64: Buffer.from("99\n").toString("base64"),
                ifMatch: read29.etag,
            }),
            (err) => err?.code === WORKSPACE_FILE_ERROR_CODES.CONFLICT && err?.etag === save31.etag,
        );
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "31\n");
        assert.equal((await writerLeases.list()).length, 0, "deterministic conflict must release reservation");

        // Cross-checkout move reserves both chk:cart-9 and chk:second-2: hold chk:second-2 -> WORKSPACE_BUSY!
        await writerLeases.reserve({
            checkoutRefs: ["chk:second-2"],
            holder: {
                sandboxId: "box-42",
                sessionId: "sess-other",
                lifetimeId: "life-other",
                role: "agent",
                callId: "other-w",
            },
        });
        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", {
                op: "move",
                folder: "working",
                path: "src/total.txt",
                toFolder: "extra:second",
                toPath: "moved.txt",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );
        assert.equal(fs.existsSync(path.join(secondDir, "moved.txt")), false);
        assert.equal(fs.existsSync(path.join(cartDir, "src", "total.txt")), true);
    });

    it("Scenario Step 5 + M6 + m10: running agent service blocks portal/canvas/mutating-Git writes with WORKSPACE_BUSY while reads & read-only Git succeed; no host cwd or email sent", { skip: linuxOnly }, async () => {
        const { client, cartDir, writerLeases, capturedCalls } = makePortalHarness({
            bindingKind: "shared",
            wireControl: true,
        });

        // Hold chk:cart-9 as Fix's running background service.
        await writerLeases.reserve({
            checkoutRefs: ["chk:cart-9"],
            holder: {
                sandboxId: "box-42",
                sessionId: "sess-fix",
                lifetimeId: "life-fix",
                role: "agent",
                callId: "fix-service",
            },
        });
        await writerLeases.transition({
            checkoutRefs: ["chk:cart-9"],
            holder: {
                sandboxId: "box-42",
                sessionId: "sess-fix",
                lifetimeId: "life-fix",
                role: "agent",
                callId: "fix-service",
            },
            state: "job_running",
        });

        // Reads succeed.
        const r = await client.sessionWorkspaceFiles("sess-1", { op: "read", folder: "working", path: "src/total.txt" });
        assert.equal(Buffer.from(r.contentBase64, "base64").toString("utf8"), "29\n");
        const cr = await client.canvasWorkspace("sess-1", 1, { op: "read", path: "work/src/total.txt" });
        assert.equal(Buffer.from(cr.contentBase64, "base64").toString("utf8"), "29\n");

        // Read-only Git succeeds on control channel with NO host cwd and NO owner email!
        const gitStatus = await client.sessionWorkspaceFiles("sess-1", {
            op: "git",
            folder: "working",
            what: "status",
            operationId: "op-git-status-1",
        });
        assert.equal(gitStatus.available, true);
        assert.ok(capturedCalls.length >= 1);
        for (const call of capturedCalls) {
            assert.equal("cwd" in (call.arguments ?? {}), false, "m10: host cwd must never be sent to sandbox");
            assert.deepEqual(call.arguments.directory, { folder: "work", relativePath: "" });
            assert.equal(JSON.stringify(call.arguments).includes(ANA.email), false, "m10: owner email must never be sent to sandbox");
        }

        // Portal save, delete, canvas write, canvas run, and mutating Git all get WORKSPACE_BUSY!
        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", {
                op: "write",
                folder: "working",
                path: "src/total.txt",
                contentBase64: Buffer.from("31\n").toString("base64"),
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );
        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", { op: "delete", folder: "working", path: "src/total.txt" }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );
        await assert.rejects(
            () => client.canvasWorkspace("sess-1", 1, {
                op: "write",
                path: "work/src/total.txt",
                contentBase64: Buffer.from("31\n").toString("base64"),
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );
        await assert.rejects(
            () => client.canvasWorkspace("sess-1", 1, {
                op: "run",
                command: "check",
                operationId: "op-canvas-run-busy",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );
        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", {
                op: "git",
                folder: "working",
                what: "restore",
                operationId: "op-git-restore-busy",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "29\n");

        // Missing operationId on managed Git or canvas run is refused with INVALID_INPUT.
        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", { op: "git", folder: "working", what: "status" }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
        );
        await assert.rejects(
            () => client.canvasWorkspace("sess-1", 1, { op: "run", command: "check" }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
        );

        // Once Fix stops its service and releases chk:cart-9, canvas run & portal save succeed and carry no host cwd or email!
        await writerLeases.release({
            checkoutRefs: ["chk:cart-9"],
            holder: {
                sandboxId: "box-42",
                sessionId: "sess-fix",
                lifetimeId: "life-fix",
                role: "agent",
                callId: "fix-service",
            },
            proof: "job_tree_exited",
        });
        const ran = await client.canvasWorkspace("sess-1", 1, {
            op: "run",
            command: "check",
            operationId: "op-canvas-run-ok",
        });
        assert.equal(ran.stdout, "canvas-ok\n");
        const lastCall = capturedCalls[capturedCalls.length - 1];
        assert.equal("cwd" in (lastCall.arguments ?? {}), false);
        assert.deepEqual(lastCall.arguments.directory, { folder: "work", relativePath: "" });
        assert.equal(JSON.stringify(lastCall.arguments).includes(ANA.email), false);
    });

    it("M6: missing workspace descriptor refuses managed portal & canvas writes with WORKSPACE_UNAVAILABLE", { skip: linuxOnly }, async () => {
        const { client, cartDir } = makePortalHarness({
            bindingKind: "shared",
            wireControl: true,
            returnWorkspace: false,
        });

        await assert.rejects(
            () => client.sessionWorkspaceFiles("sess-1", {
                op: "write",
                folder: "working",
                path: "src/total.txt",
                contentBase64: Buffer.from("bad\n").toString("base64"),
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_UNAVAILABLE",
        );
        await assert.rejects(
            () => client.canvasWorkspace("sess-1", 1, {
                op: "write",
                path: "work/src/total.txt",
                contentBase64: Buffer.from("bad\n").toString("base64"),
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_UNAVAILABLE",
        );
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "29\n");
    });

    it("M1: multi-subcommand portal Git checkout lost reply + retry replays completed subcommands without duplicating stash push", { skip: linuxOnly }, async () => {
        let stashPushCount = 0;
        let switchCount = 0;
        let droppedOnce = false;
        const completed = new Map();

        const { client } = makePortalHarness({
            bindingKind: "shared",
            wireControl: true,
            onInvoke(call) {
                if (call.name !== "workspace_git") return undefined;
                const args = call.arguments?.args ?? [];
                const ok = (stdout) => ({
                    callId: call.callId,
                    ref: call.ref,
                    exitCode: 0,
                    jobTreeState: "exited",
                    result: { exitCode: 0, stdout, stderr: "", truncated: false, durationMs: 2 },
                });
                if (args[0] === "rev-parse" && args[1] === "--verify") {
                    const out = ok("0123456789abcdef0123456789abcdef01234567\n");
                    completed.set(call.callId, out);
                    return out;
                }
                if (args[0] === "status") {
                    const out = ok("1 .M N... 100644 100644 100644 aaa bbb src/total.txt\0");
                    completed.set(call.callId, out);
                    return out;
                }
                if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
                    const out = ok("main\n");
                    completed.set(call.callId, out);
                    return out;
                }
                if (args[0] === "stash" && args[1] === "push") {
                    stashPushCount += 1;
                    const out = ok("Saved working directory\n");
                    completed.set(call.callId, out);
                    if (!droppedOnce) {
                        droppedOnce = true;
                        const err = new Error("lost reply after stash push");
                        err.code = "PROVIDER_UNAVAILABLE";
                        throw err;
                    }
                    return out;
                }
                if (args[0] === "switch") {
                    switchCount += 1;
                    const out = ok("");
                    completed.set(call.callId, out);
                    return out;
                }
                const out = ok("");
                completed.set(call.callId, out);
                return out;
            },
            onLookup(ref) {
                const hit = completed.get(ref.callId);
                return hit ? { status: "completed", outcome: hit } : { status: "notStarted" };
            },
        });

        // First attempt drops reply after stash push executed in sandbox; delta8 same-turn recovery
        // recovers the completed stash push outcome without duplicating it and completes checkout.
        const first = await client.sessionWorkspaceFiles("sess-1", {
            op: "git",
            folder: "working",
            what: "checkout",
            sha: "0123456789abcdef",
            stash: true,
            operationId: "op-checkout-retry-1",
        });
        assert.equal(first.done, true);
        assert.equal(stashPushCount, 1);
        assert.equal(switchCount, 1);

        // Retry with SAME operationId: replays completed subcommands from journal without duplicating stash push or switch!
        const retried = await client.sessionWorkspaceFiles("sess-1", {
            op: "git",
            folder: "working",
            what: "checkout",
            sha: "0123456789abcdef",
            stash: true,
            operationId: "op-checkout-retry-1",
        });
        assert.equal(retried.done, true);
        assert.equal(retried.stashed, true);
        assert.equal(stashPushCount, 1, "retried checkout must not run git stash push twice");
        assert.equal(switchCount, 1);
    });

    it("off Linux, every file call of a sandboxed session fails with WORKSPACE_UNSUPPORTED, and a session without a sandbox still reads", async () => {
        const managed = makePortalHarness({ bindingKind: "shared" });
        const worker = makePortalHarness({ bindingKind: "null" });
        const tools = createArtifactTools({ blobStore: new FilesystemArtifactStore(path.join(managed.tmpDir, "artifacts")) });
        const artifactTool = (name) => tools.find((tool) => tool.name === name);
        const artifactContext = {
            durableSessionId: "sess-1",
            isManagedToolsSandbox: true,
            toolsSandboxArtifacts: { bindingKind: "shared", authorizedRoots: [], readFile: async () => Buffer.from("x\n") },
        };
        const refused = (err) => err instanceof ToolsSandboxError
            && err.code === "WORKSPACE_UNSUPPORTED"
            && err.message === "Sandboxed sessions need a Linux host.";
        const platform = Object.getOwnPropertyDescriptor(process, "platform");
        Object.defineProperty(process, "platform", { value: "win32", configurable: true, enumerable: true, writable: false });
        try {
            await assert.rejects(() => managed.client.sessionWorkspaceFiles("sess-1", { op: "read", folder: "working", path: "src/total.txt" }), refused);
            await assert.rejects(() => managed.client.sessionWorkspaceFiles("sess-1", {
                op: "write",
                folder: "working",
                path: "src/total.txt",
                contentBase64: Buffer.from("99\n").toString("base64"),
            }), refused);
            await assert.rejects(() => managed.client.sessionWorkspaceFiles("sess-1", {
                op: "git",
                folder: "working",
                what: "status",
                operationId: "op-host-git",
            }), refused);
            await assert.rejects(() => managed.client.canvasWorkspace("sess-1", 1, { op: "read", path: "work/src/total.txt" }), refused);
            await assert.rejects(() => managed.controlChannel.runPortalFileCall({
                sessionId: "sess-1",
                surface: "portal",
                workspace: managed.workspace,
                filesConfig: { roots: [{ name: "git", path: managed.rootDir }], requireMarker: true },
                op: "read",
                folderName: "work",
                request: { op: "read", base: managed.cartDir, rootPath: managed.rootDir, path: "src/total.txt" },
            }), refused);
            const written = JSON.parse(String(await artifactTool("write_artifact").handler(
                { fromFile: "/sandbox-only/notes.md", filename: "notes.md" },
                artifactContext,
            )));
            assert.deepEqual([written.error, written.message], ["WORKSPACE_UNSUPPORTED", "Sandboxed sessions need a Linux host."]);
            const materialized = JSON.parse(String(await artifactTool("read_artifact").handler(
                { sessionId: "sess-1", filename: "notes.md", toFile: path.join(managed.cartDir, "notes.md") },
                artifactContext,
            )));
            assert.deepEqual([materialized.error, materialized.message], ["WORKSPACE_UNSUPPORTED", "Sandboxed sessions need a Linux host."]);
            assert.equal(fs.readFileSync(path.join(managed.cartDir, "src", "total.txt"), "utf8"), "29\n");
            assert.equal(fs.existsSync(path.join(managed.cartDir, "notes.md")), false);
            assert.equal((await managed.writerLeases.list()).length, 0);
            assert.equal(managed.capturedCalls.length, 0, "nothing reached the sandbox");

            const read = await worker.client.sessionWorkspaceFiles("sess-1", { op: "read", folder: "working", path: "src/total.txt" });
            assert.equal(Buffer.from(read.contentBase64, "base64").toString("utf8"), "29\n");
        } finally {
            Object.defineProperty(process, "platform", platform);
        }
    });
});
