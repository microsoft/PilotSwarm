/**
 * ToolsSandbox Unit 1: run the portable `pilotswarm-sdk/testing` contract
 * conformance suite against both the built-in NullToolsSandboxProvider and the
 * local SupervisedProcessToolsSandboxProvider test fixture, plus direct checks
 * for missing-capability refusal (B1), unproven-exit RELEASE_UNCONFIRMED (B4),
 * detached-descendant supervision honesty (B4), and holder stdin-EOF / minimal
 * env hygiene (m14).
 */
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    NullToolsSandbox,
    NullToolsSandboxProvider,
    computeToolsSandboxInputHash,
    isToolsSandboxProviderError,
} from "../../dist/index.js";
import {
    runToolsSandboxProviderContractSuite,
    validateContractSuiteContext,
} from "../../dist/testing/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const linuxOnly = process.platform !== "linux" && "the process fixture tracks jobs by POSIX process group";

runToolsSandboxProviderContractSuite("NullToolsSandboxProvider", {
    mode: "direct",
    async createContext() {
        let executions = 0;
        const direct = new NullToolsSandbox(async (call, signal) => {
            if (signal.aborted) throw new Error("aborted");
            executions += 1;
            return {
                callId: call.callId,
                result: { echoed: call.arguments, execution: executions },
            };
        });
        return {
            mode: "direct",
            provider: new NullToolsSandboxProvider(direct),
            catalog: { ref: "cat-null", digest: "sha256-cat-null" },
            makeDirectCall: (callId, payload) => ({ callId, name: "echo", arguments: payload }),
            getExecutionCount: () => executions,
            async cleanup() {},
        };
    },
});

describe("SupervisedProcessToolsSandboxProvider contract", { skip: linuxOnly }, () => runToolsSandboxProviderContractSuite("SupervisedProcessToolsSandboxProvider", {
    mode: "managed",
    async createContext() {
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-proc-"));
        const caps = { maxConcurrentPerChannel: 2, inlineMaxBytes: 128 };
        const exactAgentTools = [
            { name: "echo", inputSchema: { type: "object", properties: { probe: { type: "boolean" } } } },
        ];
        const exactControlTools = [
            { name: "canvas_command", inputSchema: { type: "object" } },
            { name: "workspace_git", inputSchema: { type: "object" } },
        ];
        const provider = new SupervisedProcessToolsSandboxProvider({
            id: "supervised-process",
            inlineMaxBytes: caps.inlineMaxBytes,
            maxConcurrentPerChannel: caps.maxConcurrentPerChannel,
            workspaceDirs: { "folder-51": workDir },
            supportedToolsByRole: { agent: exactAgentTools, control: exactControlTools },
        });
        return {
            mode: "managed",
            provider,
            catalog: { ref: "cat-proc-v1", digest: "sha256-cat-proc-v1" },
            mismatchedCatalog: { ref: "cat-proc-v1", digest: "sha256-cat-proc-wrong" },
            catalogTools: {
                agent: exactAgentTools,
                control: exactControlTools,
            },
            caps,
            workspace: {
                descriptor: {
                    workspaceRef: "ws-proc-1",
                    revision: "ws-rev-1",
                    folders: [
                        { name: "work", sourceRef: "folder-51", checkoutRef: "cart-9", readOnly: false, required: true },
                    ],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
                async writeFromControl(relativePath, content) {
                    const target = path.join(workDir, relativePath);
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    fs.writeFileSync(target, content, "utf8");
                },
                async readFromControl(relativePath) {
                    return fs.readFileSync(path.join(workDir, relativePath), "utf8");
                },
            },
            tools: {
                echo: (payload) => ({ name: "echo", arguments: payload, executionClass: "read" }),
                countedWrite: (tag) => ({
                    name: "append_counter",
                    arguments: { tag },
                    executionClass: "write",
                    readCount: (result) => Number(result.count),
                }),
                exitCode: (code) => ({ name: "exit_code", arguments: { code }, executionClass: "read" }),
                largeOutput: (bytes, fill) => ({
                    name: "large_output",
                    arguments: { bytes, fill },
                    executionClass: "read",
                    readPreview: (result) => String(result.preview),
                }),
                readWorkspaceFile: (relativePath) => ({
                    name: "read_file",
                    arguments: { sourceRef: "folder-51", relativePath },
                    executionClass: "read",
                    readContent: (result) => String(result.content),
                }),
                writeWorkspaceFile: (relativePath, content) => ({
                    name: "write_file",
                    arguments: { sourceRef: "folder-51", relativePath, content },
                    executionClass: "write",
                }),
                blockingJob: (jobTag) => ({
                    name: "spawn_tree",
                    arguments: { mode: "block", jobTag },
                    executionClass: "write",
                }),
                leaderExitsWithLiveDescendant: (jobTag) => ({
                    name: "spawn_tree",
                    arguments: { mode: "leader_exit", jobTag },
                    executionClass: "write",
                }),
                failingTool: (tag) => ({
                    name: "fail_after_start",
                    arguments: { tag },
                    executionClass: "write",
                }),
                unknownTool: () => ({ name: "absent_tool_v99", arguments: {}, executionClass: "read" }),
            },
            observe: {
                jobStarted: (jobTag) => provider.observeJobStarted(jobTag),
                jobTreeAlive: (jobTag) => provider.observeJobTreeAlive(jobTag),
            },
            faults: {
                restartExecutor: (allocationId) => provider.simulateChannelRestart(allocationId),
                loseAllocation: (allocationId) => provider.simulateAllocationLoss(allocationId),
                async mismatchWorkspace(workspaceRef) {
                    provider.setExpectedWorkspaceRevision(workspaceRef, "ws-rev-different");
                    return () => {
                        provider.setExpectedWorkspaceRevision(workspaceRef, null);
                    };
                },
                async blockTermination(allocationId) {
                    await provider.setBlockTermination(allocationId, true);
                    return async () => {
                        await provider.setBlockTermination(allocationId, false);
                    };
                },
            },
            async cleanup() {
                await provider.shutdownAll();
                fs.rmSync(workDir, { recursive: true, force: true });
            },
        };
    },
}));

// ── B1: Missing required suite capabilities fail loudly with named messages ──

test("validateContractSuiteContext fails loudly naming missing fault or workspace capabilities (B1)", () => {
    assert.throws(
        () => validateContractSuiteContext("managed", {
            mode: "managed",
            provider: { id: "p" },
            catalog: { ref: "c", digest: "d" },
            mismatchedCatalog: { ref: "c", digest: "x" },
        }),
        /missing required capability: ctx\.workspace/,
    );
    assert.throws(
        () => validateContractSuiteContext("managed", {
            mode: "managed",
            provider: { id: "p" },
            catalog: { ref: "c", digest: "d" },
            mismatchedCatalog: { ref: "c", digest: "x" },
            workspace: {
                descriptor: { workspaceRef: "w1", revision: "r1", folders: [], workingDirectory: null },
                writeFromControl: async () => {},
                readFromControl: async () => "",
            },
            caps: { maxConcurrentPerChannel: 2, inlineMaxBytes: 128 },
            tools: {
                echo: () => ({}),
                countedWrite: () => ({}),
                exitCode: () => ({}),
                largeOutput: () => ({}),
                readWorkspaceFile: () => ({}),
                writeWorkspaceFile: () => ({}),
                blockingJob: () => ({}),
                leaderExitsWithLiveDescendant: () => ({}),
                failingTool: () => ({}),
                unknownTool: () => ({}),
            },
            observe: { jobStarted: async () => true, jobTreeAlive: async () => false },
            faults: { restartExecutor: async () => {} },
        }),
        /missing required capability: ctx\.faults\.loseAllocation/,
    );
});

// ── NM2: Two consecutive suite runs against ONE durable-closure provider instance must both pass ──

{
    const sharedWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-durable-rerun-"));
    const sharedAgentTools = [
        { name: "echo", inputSchema: { type: "object", properties: { probe: { type: "boolean" } } } },
    ];
    const sharedControlTools = [
        { name: "canvas_command", inputSchema: { type: "object" } },
        { name: "workspace_git", inputSchema: { type: "object" } },
    ];
    const sharedProvider = new SupervisedProcessToolsSandboxProvider({
        id: "supervised-durable-rerun",
        inlineMaxBytes: 128,
        maxConcurrentPerChannel: 2,
        workspaceDirs: { "folder-51": sharedWorkDir },
        supportedToolsByRole: { agent: sharedAgentTools, control: sharedControlTools },
    });
    const makeSharedContext = () => ({
        mode: "managed",
        provider: sharedProvider,
        catalog: { ref: "cat-rerun-v1", digest: "sha256-cat-rerun-v1" },
        mismatchedCatalog: { ref: "cat-rerun-v1", digest: "sha256-cat-rerun-wrong" },
        catalogTools: {
            agent: sharedAgentTools,
            control: sharedControlTools,
        },
        caps: { maxConcurrentPerChannel: 2, inlineMaxBytes: 128 },
        workspace: {
            descriptor: {
                workspaceRef: "ws-rerun-1",
                revision: "ws-rev-1",
                folders: [
                    { name: "work", sourceRef: "folder-51", checkoutRef: "cart-9", readOnly: false, required: true },
                ],
                workingDirectory: { folder: "work", relativePath: "" },
            },
            async writeFromControl(relativePath, content) {
                const target = path.join(sharedWorkDir, relativePath);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, content, "utf8");
            },
            async readFromControl(relativePath) {
                return fs.readFileSync(path.join(sharedWorkDir, relativePath), "utf8");
            },
        },
        tools: {
            echo: (payload) => ({ name: "echo", arguments: payload, executionClass: "read" }),
            countedWrite: (tag) => ({
                name: "append_counter",
                arguments: { tag },
                executionClass: "write",
                readCount: (result) => Number(result.count),
            }),
            exitCode: (code) => ({ name: "exit_code", arguments: { code }, executionClass: "read" }),
            largeOutput: (bytes, fill) => ({
                name: "large_output",
                arguments: { bytes, fill },
                executionClass: "read",
                readPreview: (result) => String(result.preview),
            }),
            readWorkspaceFile: (relativePath) => ({
                name: "read_file",
                arguments: { sourceRef: "folder-51", relativePath },
                executionClass: "read",
                readContent: (result) => String(result.content),
            }),
            writeWorkspaceFile: (relativePath, content) => ({
                name: "write_file",
                arguments: { sourceRef: "folder-51", relativePath, content },
                executionClass: "write",
            }),
            blockingJob: (jobTag) => ({ name: "spawn_tree", arguments: { mode: "block", jobTag }, executionClass: "write" }),
            leaderExitsWithLiveDescendant: (jobTag) => ({ name: "spawn_tree", arguments: { mode: "leader_exit", jobTag }, executionClass: "write" }),
            failingTool: (tag) => ({ name: "fail_after_start", arguments: { tag }, executionClass: "write" }),
            unknownTool: () => ({ name: "absent_tool_v99", arguments: {}, executionClass: "read" }),
        },
        observe: {
            jobStarted: (jobTag) => sharedProvider.observeJobStarted(jobTag),
            jobTreeAlive: (jobTag) => sharedProvider.observeJobTreeAlive(jobTag),
        },
        faults: {
            restartExecutor: (allocationId) => sharedProvider.simulateChannelRestart(allocationId),
            loseAllocation: (allocationId) => sharedProvider.simulateAllocationLoss(allocationId),
            async mismatchWorkspace(workspaceRef) {
                sharedProvider.setExpectedWorkspaceRevision(workspaceRef, "ws-rev-different");
                return () => { sharedProvider.setExpectedWorkspaceRevision(workspaceRef, null); };
            },
            async blockTermination(allocationId) {
                await sharedProvider.setBlockTermination(allocationId, true);
                return async () => { await sharedProvider.setBlockTermination(allocationId, false); };
            },
        },
    });
    describe("DurableClosureRerun", { skip: linuxOnly }, () => {
        runToolsSandboxProviderContractSuite("DurableClosureRerun #1", { mode: "managed", createContext: makeSharedContext });
        runToolsSandboxProviderContractSuite("DurableClosureRerun #2", { mode: "managed", createContext: makeSharedContext });
    });
    after(async () => {
        await sharedProvider.shutdownAll();
        fs.rmSync(sharedWorkDir, { recursive: true, force: true });
    });
}

// ── B4 & m14: supportsBackground honesty, RELEASE_UNCONFIRMED, detached check, stdin EOF, minimal env ──

test("SupervisedProcessToolsSandboxProvider advertises supportsBackground:false, throws RELEASE_UNCONFIRMED on unproven exit, strips env, and cleans up on stdin EOF", { skip: linuxOnly }, async (t) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-b4-"));
    const secretKey = "TSBX_AMBIENT_SECRET_SHOULD_NOT_LEAK";
    const prevSecret = process.env[secretKey];
    process.env[secretKey] = "top-secret-value";

    const provider = new SupervisedProcessToolsSandboxProvider({
        id: "supervised-b4",
        workspaceDirs: { "folder-51": workDir },
    });
    t.after(async () => {
        if (prevSecret === undefined) delete process.env[secretKey];
        else process.env[secretKey] = prevSecret;
        await provider.shutdownAll();
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    const [profile] = await provider.listProfiles();
    assert.equal(profile.supportsBackground, false, "unprivileged process fixture without detached-session confinement must advertise supportsBackground:false");

    const binding = {
        sandboxId: "box-b4",
        allocationId: "alloc-b4",
        providerId: provider.id,
        profileId: profile.profileId,
        profileRevision: profile.revision,
        ownerId: "dev:ana",
        lifetime: "dedicated",
    };
    const member = { sessionId: "sess-b4", lifetimeId: "life-b4", role: "agent", leaseEpoch: 1 };
    const catalog = { ref: "cat-b4", digest: "sha256-b4" };
    const signal = new AbortController().signal;

    const handle = await provider.acquire({ binding, member, catalog, signal });
    assert.equal(handle.kind, "managed");

    // m14: minimal env — ambient secret from parent process.env must NOT reach the holder.
    const envCallArgs = { key: secretKey };
    const envRes = await handle.sandbox.invoke({
        callId: "call-env-check",
        name: "read_env",
        arguments: envCallArgs,
        executionClass: "read",
        ref: {
            callId: "call-env-check",
            turnId: "turn-1",
            sourceCallId: "call-env-check",
            inputHash: computeToolsSandboxInputHash("read_env", envCallArgs),
            member,
            allocationId: binding.allocationId,
            startId: handle.startId,
        },
    }, signal);
    assert.equal(envRes.result.present, false, "holder must not inherit ambient parent secrets");

    // NM1: post-start missing-file failure returns a completed failure result (never raw ENOENT, never retryable WORKSPACE_UNAVAILABLE, and lookup is never notStarted).
    const missingFileArgs = { sourceRef: "folder-51", relativePath: "does-not-exist.txt" };
    const missingFileRef = {
        callId: "call-missing-file",
        turnId: "turn-1",
        sourceCallId: "call-missing-file",
        inputHash: computeToolsSandboxInputHash("read_file", missingFileArgs),
        member,
        allocationId: binding.allocationId,
        startId: handle.startId,
    };
    const missingRes = await handle.sandbox.invoke({
        callId: "call-missing-file",
        name: "read_file",
        arguments: missingFileArgs,
        executionClass: "read",
        ref: missingFileRef,
    }, signal);
    assert.notEqual(missingRes.exitCode, 0);
    assert.equal(missingRes.jobTreeState, "exited");
    const missingLookup = await handle.sandbox.lookup(missingFileRef, signal);
    assert.equal(missingLookup.status, "completed");
    assert.notEqual(missingLookup.status, "notStarted");

    // B4: detached-descendant (setsid) tool is refused rather than falsely reporting exited.
    const detachedArgs = { mode: "detached", jobTag: "detached-1" };
    await assert.rejects(
        () => handle.sandbox.invoke({
            callId: "call-detached-1",
            name: "spawn_tree",
            arguments: detachedArgs,
            executionClass: "write",
            ref: {
                callId: "call-detached-1",
                turnId: "turn-1",
                sourceCallId: "call-detached-1",
                inputHash: computeToolsSandboxInputHash("spawn_tree", detachedArgs),
                member,
                allocationId: binding.allocationId,
                startId: handle.startId,
            },
        }, signal),
        (err) => isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH" && err.retryable === false,
    );

    // B4: unproven exit throws RELEASE_UNCONFIRMED (retryable: true) instead of silently confirming.
    const unconfirmedProvider = new SupervisedProcessToolsSandboxProvider({
        id: "supervised-unconfirmed",
        killTimeoutMs: 1,
        simulateUnconfirmedExit: true,
        workspaceDirs: { "folder-51": workDir },
    });
    t.after(() => unconfirmedProvider.shutdownAll());
    const uBinding = { ...binding, allocationId: "alloc-unconfirmed", providerId: unconfirmedProvider.id };
    const uHandle = await unconfirmedProvider.acquire({ binding: uBinding, member, catalog, signal });
    const uArgs = { mode: "leader_exit", jobTag: "unconfirmed-job" };
    const uCall = {
        callId: "call-unconfirmed-1",
        name: "spawn_tree",
        arguments: uArgs,
        executionClass: "write",
        ref: {
            callId: "call-unconfirmed-1",
            turnId: "turn-1",
            sourceCallId: "call-unconfirmed-1",
            inputHash: computeToolsSandboxInputHash("spawn_tree", uArgs),
            member,
            allocationId: uBinding.allocationId,
            startId: uHandle.startId,
        },
    };
    await uHandle.sandbox.invoke(uCall, signal);
    const uPgid = await unconfirmedProvider.observeJobPgidForTest("unconfirmed-job");
    assert.ok(typeof uPgid === "number" && uPgid > 0);
    await assert.rejects(
        () => uHandle.sandbox.cancel(uCall.ref, signal),
        (err) => isToolsSandboxProviderError(err) && err.code === "RELEASE_UNCONFIRMED" && err.retryable === true,
    );
    // B4 residual: resource release #1 AND retry #2 must both throw RELEASE_UNCONFIRMED while exit is unproven!
    await assert.rejects(
        () => unconfirmedProvider.stop({ binding: uBinding }),
        (err) => isToolsSandboxProviderError(err) && err.code === "RELEASE_UNCONFIRMED" && err.retryable === true,
    );
    await assert.rejects(
        () => unconfirmedProvider.stop({ binding: uBinding }),
        (err) => isToolsSandboxProviderError(err) && err.code === "RELEASE_UNCONFIRMED" && err.retryable === true,
    );
    assert.equal(await unconfirmedProvider.observeJobTreeAlive("unconfirmed-job"), true);
    // NM3: shutdownAll() must terminate all spawned job groups before killing the holder (zero leaked processes).
    await unconfirmedProvider.shutdownAll();
    let leakedAlive = true;
    const leakDeadline = Date.now() + 2_000;
    while (Date.now() < leakDeadline && leakedAlive) {
        try {
            process.kill(-uPgid, 0);
            await new Promise((r) => setTimeout(r, 25));
        } catch (err) {
            leakedAlive = err?.code === "EPERM";
        }
    }
    assert.equal(leakedAlive, false, "shutdownAll() must not leak descendant process groups");

    // m14: closing holder stdin causes holder and its active job groups to exit cleanly.
    const eofArgs = { mode: "leader_exit", jobTag: "eof-job" };
    const eofCall = {
        callId: "call-eof-1",
        name: "spawn_tree",
        arguments: eofArgs,
        executionClass: "write",
        ref: {
            callId: "call-eof-1",
            turnId: "turn-1",
            sourceCallId: "call-eof-1",
            inputHash: computeToolsSandboxInputHash("spawn_tree", eofArgs),
            member,
            allocationId: binding.allocationId,
            startId: handle.startId,
        },
    };
    await handle.sandbox.invoke(eofCall, signal);
    assert.equal(await provider.observeJobTreeAlive("eof-job"), true);
    const eofPgid = await provider.observeJobPgidForTest("eof-job");
    assert.ok(typeof eofPgid === "number" && eofPgid > 0);
    await provider.closeHolderStdinForTest(binding.allocationId);
    const deadline = Date.now() + 3_000;
    let groupStillAlive = true;
    while (Date.now() < deadline && groupStillAlive) {
        try {
            process.kill(-eofPgid, 0);
            groupStillAlive = true;
            await new Promise((r) => setTimeout(r, 25));
        } catch (err) {
            groupStillAlive = err?.code === "EPERM";
        }
    }
    assert.equal(groupStillAlive, false, "holder stdin EOF must kill all job groups at the OS level and exit");
});
