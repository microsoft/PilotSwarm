/**
 * Unit 4 RED/GREEN tests: Separate execution paths — workflow/tool-executor,
 * workflow/runner (managed script refusal before launching worker Node process),
 * artifact-tools (authorized roots + checkout writer reservation), and portal
 * control channel (workspace-git, canvas-workspace, worker move during portal
 * Git + agent file read, shell contention, detached/no-member refusal).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    ToolsSandboxError,
    ToolsSandboxProviderRegistry,
    ToolsSandboxDispatcher,
    createToolsSandboxControlChannel,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { createWorkflowToolExecutor } from "../../dist/workflow/tool-executor.js";
import { captureWorkflowTools } from "../../dist/workflow/tool-policy.js";
import { runScriptNode } from "../../dist/workflow/runner.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const linuxOnly = process.platform !== "linux" && "managed artifact file access needs Linux";

const CATALOG = { ref: "fixture:1", digest: "b".repeat(64) };

describe("Unit 4: Separate execution paths (workflow, artifacts, portal control channel)", () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn().catch(() => {});
        }
    });

    function makeSharedSetup() {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-u4-paths-"));
        const cartDir = path.join(tmpDir, "cart");
        const outsideDir = path.join(tmpDir, "outside");
        fs.mkdirSync(cartDir, { recursive: true });
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.writeFileSync(path.join(cartDir, "total.txt"), "29\n", "utf8");
        fs.writeFileSync(path.join(outsideDir, "secret.txt"), "nope\n", "utf8");
        cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

        const workspace = {
            workspaceRef: "wsref:box-42",
            revision: "wrev-1",
            folders: [
                { name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart-9", readOnly: false, required: true },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cart": cartDir },
        });

        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        cleanups.push(async () => {
            const sb = await authority.getToolsSandbox("box-42");
            if (sb?.allocationId) {
                await provider.stop({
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

        const dispatcher = new ToolsSandboxDispatcher({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "worker-1",
        });

        return { tmpDir, cartDir, outsideDir, workspace, provider, registry, authority, journal, writerLeases, dispatcher };
    }

    it("workflow/tool-executor routes managed calls through ToolsSandboxManaged without calling local RPC", async () => {
        const { dispatcher, workspace } = makeSharedSetup();
        let localRpcCalled = 0;
        const metadata = [
            { name: "echo", description: "echo", input_schema: { type: "object" } },
            { name: "append_counter", description: "write", input_schema: { type: "object" } },
        ];
        const session = {
            rpc: {
                tools: {
                    initializeAndValidate: async () => ({}),
                    getCurrentMetadata: async () => ({ tools: metadata }),
                    execute: async () => {
                        localRpcCalled += 1;
                        return { resultType: "success", textResultForLlm: "SHOULD_NOT_RUN_LOCALLY" };
                    },
                },
            },
            abort: async () => undefined,
        };

        let mayCall = true;
        const executor = await createWorkflowToolExecutor({
            session,
            grants: captureWorkflowTools(metadata),
            invocationPrefix: "wf-run-1/step-1",
            authorize: async () => {},
            dispose: async () => {},
            managedSandbox: {
                sessionId: "sess-1",
                dispatcher,
                catalog: CATALOG,
                workspace,
                workflowRunId: "wf-run-1",
                nodeExecutionId: "step-1",
                attempt: 1,
                classifyExecution: (toolName) => (toolName === "echo" ? "read" : "write"),
                checkIdentity: async (toolName) => { if (!mayCall) throw new Error(`TOOL_CALLER_DENIED: ${toolName}`); },
            },
        });

        const readOut = await executor.call("echo", { hello: "sandbox" });
        assert.deepEqual(readOut?.result ?? readOut, { hello: "sandbox" });
        const writeOut = await executor.call("append_counter", { tag: "wf" });
        assert.equal((writeOut?.result ?? writeOut).count, 1);
        // The identity's permission is read again at each call: revoked while the script runs, the sandbox gets no call.
        mayCall = false;
        await assert.rejects(executor.call("append_counter", { tag: "wf" }), /TOOL_CALLER_DENIED: append_counter/);
        mayCall = true;
        const afterRefusal = await executor.call("append_counter", { tag: "wf" });
        assert.equal((afterRefusal?.result ?? afterRefusal).count, 2);
        assert.equal(localRpcCalled, 0, "managed workflow tool calls must never fall back to local worker RPC");
        await executor.close();
    });

    it("workflow/runner refuses unsupported managed scripts before starting any worker Node process", async () => {
        let entered = false;
        await assert.rejects(
            () => runScriptNode({
                sessionId: "sess-1",
                node: { id: "s1", source: "setResult('ok', {});", timeoutSeconds: 5 },
                toolsSandbox: { kind: "dedicated", supportsScripts: false },
                enter: async () => {
                    entered = true;
                    return true;
                },
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
        );
        assert.equal(entered, false, "entry boundary and worker Node process must never start for unsupported managed scripts");
    });

    it("artifact-tools enforces authorized roots at open time (rejecting symlink escapes) and reserves checkout on managed toFile writes", { skip: linuxOnly }, async () => {
        const { cartDir, outsideDir, writerLeases } = makeSharedSetup();
        const escapeLink = path.join(cartDir, "escape.txt");
        fs.symlinkSync(path.join(outsideDir, "secret.txt"), escapeLink);

        const stored = new Map();
        const blobStore = {
            uploadArtifactFromFile: async (sid, filename, filePath) => {
                const body = fs.readFileSync(filePath);
                stored.set(`${sid}/${filename}`, body);
                return { filename, sha256: "deadbeef", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
            downloadArtifact: async (sid, filename) => {
                const body = stored.get(`${sid}/${filename}`) ?? Buffer.from("artifact-bytes");
                return { filename, body, sha256: "deadbeef", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
        };

        const tools = createArtifactTools({ blobStore });
        const writeArtifact = tools.find((t) => t.name === "write_artifact");
        const readArtifact = tools.find((t) => t.name === "read_artifact");

        const managedContext = {
            durableSessionId: "sess-1",
            toolsSandboxArtifacts: {
                bindingKind: "shared",
                authorizedRoots: [cartDir],
                resolveCheckoutForPath: (resolvedPath) => (resolvedPath.startsWith(cartDir) ? "chk:cart-9" : null),
                writerLeases,
                holder: {
                    sandboxId: "box-42",
                    sessionId: "sess-1",
                    lifetimeId: "life-1",
                    role: "agent",
                    allocationId: "alloc-1",
                    startId: "start-1",
                },
            },
        };

        // Symlink escaping authorized root is rejected at open time.
        const escapedRes = JSON.parse(await writeArtifact.handler({ fromFile: escapeLink, filename: "stolen.txt" }, managedContext));
        assert.equal(escapedRes.error, "PATH_OUTSIDE_WORKDIR");

        // Authorized file inside cartDir uploads cleanly.
        const okUpload = JSON.parse(await writeArtifact.handler({ fromFile: path.join(cartDir, "total.txt"), filename: "total.txt" }, managedContext));
        assert.equal(okUpload.success, true);

        // While another writer holds chk:cart-9, read_artifact({ toFile }) refuses with WORKSPACE_BUSY.
        const holdRes = await writerLeases.reserve({
            checkoutRefs: ["chk:cart-9"],
            holder: {
                sandboxId: "box-42",
                sessionId: "other-sess",
                lifetimeId: "other-life",
                role: "agent",
                callId: "other-call",
                allocationId: "alloc-1",
                startId: "start-1",
            },
        });
        assert.equal(holdRes.ok, true);

        const busyDest = path.join(cartDir, "downloaded.txt");
        const busyRes = JSON.parse(await readArtifact.handler({
            sessionId: "sess-1",
            filename: "total.txt",
            toFile: busyDest,
        }, managedContext));
        assert.equal(busyRes.error, "WORKSPACE_BUSY");
        assert.equal(fs.existsSync(busyDest), false);

        // Once released, read_artifact({ toFile }) writes and releases its reservation cleanly.
        await writerLeases.release({
            checkoutRefs: ["chk:cart-9"],
            holder: {
                sandboxId: "box-42",
                sessionId: "other-sess",
                lifetimeId: "other-life",
                role: "agent",
                callId: "other-call",
            },
            proof: "call_exited",
        });
        const okDownload = JSON.parse(await readArtifact.handler({
            sessionId: "sess-1",
            filename: "total.txt",
            toFile: busyDest,
        }, managedContext));
        assert.equal(okDownload.success, true);
        assert.equal(fs.readFileSync(busyDest, "utf8"), "29\n");
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0);
    });

    it("portal control channel survives worker move during portal Git + agent file read, competes with agent shell, and refuses detached/no-member sessions", async () => {
        const { provider, registry, authority, journal, writerLeases, workspace } = makeSharedSetup();

        // Add a slow controllable git_command tool via a thin wrapper over the supervised process provider.
        let releasePortalGit;
        let portalGitStarted;
        const portalGitStartedP = new Promise((r) => { portalGitStarted = r; });
        const portalGitGate = new Promise((r) => { releasePortalGit = r; });

        const gitProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (call.name === "workspace_git") {
                                portalGitStarted();
                                await portalGitGate;
                                return {
                                    callId: call.callId,
                                    ref: call.ref,
                                    exitCode: 0,
                                    jobTreeState: "exited",
                                    result: { exitCode: 0, stdout: "git-ok\n", stderr: "", truncated: false, durationMs: 5 },
                                };
                            }
                            return inner.invoke(call, sig);
                        },
                    },
                };
            },
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(gitProvider);

        const worker1 = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "worker-1" });
        const worker2 = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "worker-2" });
        const control = createToolsSandboxControlChannel({
            providers: reg,
            authority,
            journal,
            writerLeases,
            ownerId: "portal-1",
        });

        // Start mutating portal Git command on role="control" (reserves chk:cart-9).
        const portalGitPromise = control.runCommand({
            sessionId: "sess-1",
            operationId: "op-git-1",
            toolName: "workspace_git",
            arguments: { program: "git", args: ["checkout", "main"] },
            targetFolder: "work",
            catalog: CATALOG,
            workspace,
        });
        await portalGitStartedP;

        // While portal Git is running:
        // 1. An unrestricted agent shell on worker-1 competes for chk:cart-9 -> WORKSPACE_BUSY!
        await assert.rejects(
            () => worker1.invoke({
                sessionId: "sess-1",
                role: "agent",
                callId: "call-shell-competes",
                turnId: "t1",
                sourceCallId: "1",
                name: "append_counter",
                arguments: { tag: "shell" },
                executionClass: "write",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );

        // 2. Worker moves from worker-1 to worker-2 (advances agent_lease_epoch ONLY),
        //    and worker-2 runs an agent file read concurrently with the in-flight portal Git!
        const agentRead = await worker2.invoke({
            sessionId: "sess-1",
            role: "agent",
            callId: "call-agent-read",
            turnId: "t2",
            sourceCallId: "2",
            name: "read_file",
            arguments: { sourceRef: "src:cart", relativePath: "total.txt" },
            executionClass: "read",
            catalog: CATALOG,
            workspace,
        });
        assert.equal(agentRead.result.content, "29\n");

        // 3. Portal Git finishes cleanly despite the agent worker move!
        releasePortalGit();
        const gitRes = await portalGitPromise;
        assert.equal(gitRes.stdout, "git-ok\n");
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0);

        // 4. Detached session refuses portal control commands with SANDBOX_DETACHED.
        authority.setMembershipState("sess-1", "life-1", "detached");
        await assert.rejects(
            () => control.runCommand({
                sessionId: "sess-1",
                operationId: "op-git-detached",
                toolName: "workspace_git",
                arguments: { program: "git", args: ["status"] },
                targetFolder: "work",
                catalog: CATALOG,
                workspace,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_DETACHED",
        );

        // 5. Shared sandbox with zero active members refuses with SANDBOX_NO_MEMBER when queried by sandboxId.
        await assert.rejects(
            () => control.assertActiveMemberForSandbox("box-42"),
            (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_NO_MEMBER",
        );
    });
});
