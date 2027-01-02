/**
 * Real-startup-path scenario harness for ToolsSandbox end-to-end walkthroughs.
 *
 * Zero stubs between components:
 *   - Real `createGitFixture()` + real `createRepoService()` (examples/repo-workspaces/repo-service.mjs)
 *   - Real `combineWorkspaceProviders([createRepoWorkspaceProvider, createPlainRootProvider, createHomeProvider])`
 *   - Real `SupervisedProcessToolsSandboxProvider` (with strict `validateToolsSandboxCatalog`)
 *     wrapped ONLY to resolve `sourceRef` via authenticated `POST /v1/refs/resolve` and run
 *     real OS child processes (including detached background HTTP servers for `bash`,
 *     `read_bash`, `stop_bash`, `view`, `workspace_git`, `canvas_command`, and optional
 *     read-class `read_http_probe`)
 *   - Real `PilotSwarmWorker` + `SessionManager`
 *   - Real `PortalRuntime` + `createApiRouter` HTTP server over PostgreSQL 16
 *   - Real `startScriptedModel` issuing genuine Copilot SDK tool calls
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import pg from "pg";

import {
    FilesystemArtifactStore,
    PilotSwarmWorker,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    assertCallRefMatchesHandle,
    combineWorkspaceProviders,
    sandboxHomeFolder,
    validateManagedCallEnvelope,
    validateToolsSandboxCatalog,
} from "../../dist/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider, personFolderName } from "../../examples/repo-workspaces/home-provider.mjs";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createApiRouter } from "../../../app/web/api/router.js";
import { createGitFixture, git } from "./git-fixture.mjs";
import { startScriptedModel } from "./scripted-model.mjs";
import { registerScriptedProvider, FIXTURE_QUALIFIED_MODEL } from "./scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "./supervised-process-tools-sandbox.mjs";
import { buildFixtureExecutorCapabilities } from "./tools-sandbox-builtin-fixtures.mjs";
import { startCleanupDriver } from "./tools-sandbox-cleanup-driver.mjs";

export { FIXTURE_QUALIFIED_MODEL, personFolderName };

export const ALICE_PRINCIPAL = {
    provider: "dev",
    subject: "alice",
    email: "alice@dev.local",
    displayName: "Alice",
};

export const BOB_PRINCIPAL = {
    provider: "dev",
    subject: "bob",
    email: "bob@dev.local",
    displayName: "Bob",
};

export function makeAuth(principal, role = "user") {
    return {
        principal,
        authorization: { allowed: true, role, reason: "scenario-http", matchedGroups: [] },
    };
}

export const ALICE_AUTH = {
    principal: ALICE_PRINCIPAL,
    authorization: { allowed: true, role: "user", reason: "scenario-test", matchedGroups: [] },
};

const HOST_TOKEN = "tsbx-scenario-host-token";
const ADMIN_TOKEN = "tsbx-scenario-admin-token";

function exitCodeFromClose(code, signal) {
    if (code != null) return code;
    if (signal) {
        const sigNum = os.constants.signals[signal];
        return 128 + (typeof sigNum === "number" ? sigNum : 0);
    }
    return 1;
}

function runProcess(cmd, args, cwd, envExtra = {}, timeoutMs = 15_000) {
    return new Promise((resolve) => {
        const start = Date.now();
        const child = spawn(cmd, args, {
            cwd,
            env: { ...process.env, ...envExtra },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let done = false;
        const finish = (exitCode) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({
                exitCode,
                stdout,
                stderr,
                pid: child.pid,
                durationMs: Date.now() - start,
            });
        };
        const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
            finish(124);
        }, timeoutMs);
        child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
        child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
        child.on("error", (err) => { stderr += String(err?.message ?? err); finish(127); });
        child.on("close", (code, signal) => finish(exitCodeFromClose(code, signal)));
    });
}

async function resolveWorkspaceFoldersViaRepoService(serviceUrl, hostToken, rootPathsByName, workspace, sandboxId) {
    const folderDirByName = new Map();
    if (!workspace || !Array.isArray(workspace.folders) || workspace.folders.length === 0) {
        return folderDirByName;
    }
    const refs = workspace.folders.map((f) => f.sourceRef).filter(Boolean);
    if (refs.length === 0) return folderDirByName;

    const resp = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${hostToken}`,
        },
        body: JSON.stringify({ refs, sandboxId }),
    });
    if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`POST /v1/refs/resolve failed (${resp.status}): ${text}`);
    }
    const data = await resp.json();
    const resolved = data?.resolved ?? {};
    for (const folder of workspace.folders) {
        const entry = resolved[folder.sourceRef];
        if (!entry) continue;
        const rootBase = rootPathsByName[entry.rootName];
        if (!rootBase) continue;
        const fullDir = entry.relativePath ? path.join(rootBase, entry.relativePath) : rootBase;
        folderDirByName.set(folder.name, fullDir);
    }
    return folderDirByName;
}

/**
 * Wraps `SupervisedProcessToolsSandboxProvider` with real OS command execution
 * rooted in folders resolved from the real repo service (`/v1/refs/resolve`),
 * including real detached background process groups (`bash` async / `&`,
 * `read_bash`, `stop_bash`, `cancel`, `lookup`, `view`, `workspace_git`,
 * `canvas_command`, and optional read-class `read_http_probe`).
 */
export function createScenarioSandboxProvider({
    serviceUrl,
    hostToken,
    rootPathsByName,
    scratchRoot,
    extraPrograms = [],
    useCustomExecutorCapabilities = false,
    abortInvokeOnSignal = false,
    keepRunningOnCancel = false,
    /** Awaited before the provider answers an acquire: a test holds or fails it. */
    beforeAcquire = null,
    /** true: the request of this call never reaches the sandbox, and its worker waits for the answer. */
    losesRequest = null,
    /** Awaited before each answer about an earlier call. */
    beforeLookup = null,
    /** true, or what happens before the waiting commands answer. false: a provider without the call. */
    moveToBackground = true,
    onToolExec,
    /** A second provider in one test: its own ID, and a profile with its own name. */
    second = null,
}) {
    const base = new SupervisedProcessToolsSandboxProvider({
        ...(second ? { id: second.id, profiles: new SupervisedProcessToolsSandboxProvider().profiles.map((one) => ({ ...one, profileId: second.profileId })) } : {}),
        extraSupportedTools: ["read_http_probe", ...extraPrograms],
    });
    const completedByRefKey = new Map();
    /** Map<refKey, { allocationId, child, pgid, call, exited, outcome, promise, rejectLost }> */
    const inFlightByRefKey = new Map();
    /** Map<allocationId, Map<jobId, { child, pgid, callRefKey, stdout, stderr, exited, exitCode, exitPromise }>> */
    const bgJobsByAlloc = new Map();
    /** Map<refKey, { jobId, allocationId }> */
    const jobByRefKey = new Map();
    const lostAllocations = new Set();
    /** Map<allocationId, the revision of its folders> */
    const mountsByAlloc = new Map();
    const observedCatalogs = [];
    const observedAcquires = [];
    const observedStops = [];
    const observedMoves = [];
    const invokeCountByCallId = new Map();
    const cancelCountByCallId = new Map();

    const refKey = (ref) =>
        `${ref.allocationId}\0${ref.member.sessionId}\0${ref.member.lifetimeId}\0${ref.member.role}\0${ref.callId}`;

    function ensureScratchDir(allocationId) {
        if (!scratchRoot) return os.tmpdir();
        const dir = path.join(scratchRoot, String(allocationId));
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }

    function ensureAllocJobs(allocationId) {
        let m = bgJobsByAlloc.get(allocationId);
        if (!m) {
            m = new Map();
            bgJobsByAlloc.set(allocationId, m);
        }
        return m;
    }

    async function killJobEntry(job) {
        if (!job || job.exited) return;
        try { process.kill(-job.pgid, "SIGKILL"); } catch {}
        try { job.child.kill("SIGKILL"); } catch {}
        await Promise.race([
            job.exitPromise,
            new Promise((r) => setTimeout(r, 2_000)),
        ]);
        job.exited = true;
    }

    async function killAllJobsForAlloc(allocationId) {
        const m = bgJobsByAlloc.get(allocationId);
        if (m) {
            for (const job of m.values()) {
                await killJobEntry(job);
            }
            bgJobsByAlloc.delete(allocationId);
        }
        for (const [, entry] of inFlightByRefKey) {
            if (entry.allocationId !== allocationId || entry.exited) continue;
            try { process.kill(-entry.pgid, "SIGKILL"); } catch {}
            try { entry.child.kill("SIGKILL"); } catch {}
        }
    }

    function makeLostError(allocationId) {
        return new ToolsSandboxProviderError({
            code: "ALLOCATION_LOST",
            retryable: false,
            message: `ToolsSandbox allocation "${allocationId}" was lost.`,
        });
    }

    return {
        id: base.id,
        observedCatalogs,
        observedAcquires,
        observedStops,
        observedMoves,
        invokeCountByCallId,
        cancelCountByCallId,
        async simulateAllocationLost(allocationId) {
            lostAllocations.add(allocationId);
            await killAllJobsForAlloc(allocationId);
            for (const [k, entry] of inFlightByRefKey) {
                if (entry.allocationId === allocationId) {
                    entry.exited = true;
                    entry.rejectLost?.(makeLostError(allocationId));
                    inFlightByRefKey.delete(k);
                }
            }
            if (scratchRoot) {
                fs.rmSync(path.join(scratchRoot, String(allocationId)), { recursive: true, force: true });
            }
        },
        async listProfiles() {
            const profiles = await base.listProfiles();
            return profiles.map((p) => ({
                ...p,
                supportsBackground: true,
                programs: [
                    "bash",
                    "git",
                    "node",
                    "python3",
                    "curl",
                    ...extraPrograms,
                ],
            }));
        },
        async getExecutorCapabilities(req) {
            const tools = useCustomExecutorCapabilities
                ? ["bash", "list_bash", "read_bash", "stop_bash", ...extraPrograms]
                : ["bash", "list_bash", "read_bash", "stop_bash"];
            return buildFixtureExecutorCapabilities({
                tools,
                toolFamily: req?.toolFamily,
            });
        },
        async acquire(req) {
            // Strict contract identifier check on EVERY real incoming catalog (E1);
            // NEVER substitute or rewrite req.catalog (blind spot a).
            // The cleanup pass only looks at old calls, and sends no catalog. All providers must accept that.
            if (req.intent !== "reconcile" || req.catalog?.ref) {
                validateToolsSandboxCatalog(req.catalog);
                observedCatalogs.push({
                    role: req.member?.role,
                    ref: req.catalog.ref,
                    digest: req.catalog.digest,
                });
            }
            observedAcquires.push({
                allocationId: req.binding?.allocationId,
                sandboxId: req.binding?.sandboxId,
                sessionId: req.member?.sessionId,
                lifetimeId: req.member?.lifetimeId,
                role: req.member?.role,
                leaseEpoch: req.member?.leaseEpoch,
                catalogRef: req.catalog.ref,
                catalogDigest: req.catalog.digest,
                folders: (req.workspace?.folders ?? []).map((folder) => folder.name),
            });
            await beforeAcquire?.(req);
            if (lostAllocations.has(req.binding?.allocationId)) {
                throw makeLostError(req.binding.allocationId);
            }
            // As a pod does, an allocation keeps the folders of its first start.
            const mounted = mountsByAlloc.get(req.binding?.allocationId);
            if (req.intent !== "reconcile" && mounted !== undefined && req.workspace && mounted !== req.workspace.revision) {
                throw new ToolsSandboxProviderError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: true,
                    message: "The folders of this session changed. The sandbox gets the new ones at its next start: with the next command of the agent, or after it stopped by itself.",
                });
            }
            const handle = await base.acquire(req);
            if (mounted === undefined && (req.workspace || req.member?.role === "agent")) mountsByAlloc.set(req.binding.allocationId, req.workspace?.revision ?? null);
            const rawSandbox = handle.sandbox;
            const allocScratchDir = ensureScratchDir(req.binding.allocationId);
            const handleMeta = { startId: handle.startId };
            const folderDirByName = await resolveWorkspaceFoldersViaRepoService(
                serviceUrl,
                hostToken,
                rootPathsByName,
                req.workspace,
                req.binding?.sandboxId,
            );
            const workingDir = (() => {
                // A session without folders starts in an empty folder of its pod.
                if (!req.workspace) {
                    const empty = path.join(allocScratchDir, "no-folder");
                    fs.mkdirSync(empty, { recursive: true });
                    return empty;
                }
                const wd = req.workspace.workingDirectory;
                if (!wd?.folder) return null;
                const baseDir = folderDirByName.get(wd.folder);
                if (!baseDir) return null;
                return wd.relativePath ? path.join(baseDir, wd.relativePath) : baseDir;
            })();

            const wrappedSandbox = {
                async invoke(call, signal) {
                    // Blind spot (b): validate EVERY managed call envelope & handle scope on real invoke path!
                    validateManagedCallEnvelope(call);
                    assertCallRefMatchesHandle(call.ref, req.binding, req.member, handleMeta, { mode: "invoke" });
                    if (losesRequest?.(call)) {
                        await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("The worker stopped.")), { once: true }));
                    }
                    if (lostAllocations.has(call.ref.allocationId)) {
                        throw makeLostError(call.ref.allocationId);
                    }
                    // The sandbox's own check comes first: it refuses the request of an old channel, and an attempt that a
                    // look has already declared as not started. It has no `bash` itself, and says so only after this check.
                    if (call.name === "bash") {
                        await rawSandbox.invoke(call, signal).catch((error) => {
                            if (error?.code !== "CATALOG_MISMATCH") throw error;
                        });
                    }
                    const key = refKey(call.ref);
                    if (completedByRefKey.has(key)) {
                        const prev = completedByRefKey.get(key);
                        const linked = jobByRefKey.get(key);
                        if (linked) {
                            const j = bgJobsByAlloc.get(linked.allocationId)?.get(linked.jobId);
                            return { ...prev, jobTreeState: j && !j.exited ? "running" : "exited" };
                        }
                        return prev;
                    }
                    if (inFlightByRefKey.has(key)) {
                        return inFlightByRefKey.get(key).promise;
                    }

                    invokeCountByCallId.set(call.ref.callId, (invokeCountByCallId.get(call.ref.callId) ?? 0) + 1);
                    const sandboxEnv = {
                        ...process.env,
                        SANDBOX_SCRATCH: allocScratchDir,
                        SANDBOX_ALLOC_ID: String(req.binding.allocationId),
                        TMPDIR: allocScratchDir,
                    };

                    onToolExec?.({
                        name: call.name,
                        role: call.ref.member.role,
                        sessionId: call.ref.member.sessionId,
                        lifetimeId: call.ref.member.lifetimeId,
                        sandboxId: req.binding.sandboxId,
                        allocationId: call.ref.allocationId,
                        leaseEpoch: call.ref.member.leaseEpoch,
                        callId: call.ref.callId,
                        workingDir,
                        scratchDir: allocScratchDir,
                        arguments: call.arguments,
                    });

                    if (call.name === "bash") {
                        if (!workingDir || !fs.existsSync(workingDir)) {
                            const errRes = {
                                callId: call.ref.callId,
                                ref: call.ref,
                                result: {
                                    stdout: "",
                                    stderr: "Working directory does not exist on mounted workspace.",
                                    exitCode: 1,
                                },
                                exitCode: 1,
                                jobTreeState: "exited",
                            };
                            completedByRefKey.set(key, errRes);
                            return errRes;
                        }
                        const cmd = String(call.arguments?.command ?? "");
                        const isAsync = call.arguments?.mode === "async";
                        if (isAsync) {
                            const jobId = String(call.arguments?.shellId || `bg-${crypto.randomUUID().slice(0, 8)}`);
                            const child = spawn("bash", ["-lc", cmd], {
                                cwd: workingDir,
                                detached: true,
                                stdio: ["ignore", "pipe", "pipe"],
                                env: sandboxEnv,
                            });
                            let resolveExit;
                            const exitPromise = new Promise((res) => { resolveExit = res; });
                            const job = {
                                jobId,
                                child,
                                pgid: child.pid,
                                callRefKey: key,
                                stdout: "",
                                stderr: "",
                                exited: false,
                                exitCode: null,
                                exitPromise,
                            };
                            child.stdout.on("data", (c) => { job.stdout += c.toString("utf8"); });
                            child.stderr.on("data", (c) => { job.stderr += c.toString("utf8"); });
                            child.once("close", (code, signal) => {
                                job.exited = true;
                                job.exitCode = exitCodeFromClose(code, signal);
                                resolveExit();
                            });
                            ensureAllocJobs(call.ref.allocationId).set(jobId, job);
                            jobByRefKey.set(key, { jobId, allocationId: call.ref.allocationId });
                            // Wait briefly so fast startup prints (e.g. READY port) flush to stdout.
                            await new Promise((r) => setTimeout(r, 250));
                            const outcome = {
                                callId: call.ref.callId,
                                ref: call.ref,
                                result: {
                                    shellId: jobId,
                                    pid: child.pid,
                                    callId: call.ref.callId,
                                    stdout: job.stdout,
                                    stderr: job.stderr,
                                    status: job.exited ? "exited" : "running",
                                },
                                exitCode: job.exited ? job.exitCode : 0,
                                jobTreeState: job.exited ? "exited" : "running",
                            };
                            completedByRefKey.set(key, outcome);
                            return outcome;
                        }

                        // Real detached OS process tracked in `inFlightByRefKey` so `lookup(ref)`
                        // accurately reports `running` while in flight across a worker restart and
                        // `completed` once exited, and `simulateAllocationLost` can abort it live.
                        const entry = {
                            allocationId: call.ref.allocationId,
                            child: null,
                            pgid: null,
                            call,
                            exited: false,
                            outcome: null,
                            promise: null,
                            rejectLost: null,
                        };
                        entry.promise = new Promise((resolve, reject) => {
                            entry.rejectLost = reject;
                            if (lostAllocations.has(call.ref.allocationId)) {
                                entry.exited = true;
                                reject(makeLostError(call.ref.allocationId));
                                return;
                            }
                            const child = spawn("bash", ["-lc", cmd], {
                                cwd: workingDir,
                                detached: true,
                                stdio: ["ignore", "pipe", "pipe"],
                                env: sandboxEnv,
                            });
                            entry.child = child;
                            entry.pgid = child.pid;
                            let stdout = "";
                            let stderr = "";
                            let settled = false;
                            const onInvokeAbort = () => {
                                if (settled) return;
                                const abortErr = new Error("ToolsSandbox invoke aborted by caller signal.");
                                abortErr.name = "AbortError";
                                reject(abortErr);
                            };
                            if (abortInvokeOnSignal && signal) {
                                if (signal.aborted) {
                                    onInvokeAbort();
                                } else {
                                    signal.addEventListener("abort", onInvokeAbort, { once: true });
                                }
                            }
                            const finish = (exitCode) => {
                                if (settled) return;
                                settled = true;
                                if (abortInvokeOnSignal && signal) {
                                    signal.removeEventListener("abort", onInvokeAbort);
                                }
                                entry.exited = true;
                                inFlightByRefKey.delete(key);
                                if (lostAllocations.has(call.ref.allocationId)) {
                                    reject(makeLostError(call.ref.allocationId));
                                    return;
                                }
                                const outcome = {
                                    callId: call.ref.callId,
                                    ref: call.ref,
                                    result: {
                                        stdout,
                                        stderr,
                                        exitCode,
                                        pid: child.pid,
                                        cwd: workingDir,
                                    },
                                    exitCode,
                                    jobTreeState: "exited",
                                };
                                entry.outcome = outcome;
                                completedByRefKey.set(key, outcome);
                                resolve(outcome);
                            };
                            // The command goes on as a background job, and its call answers now.
                            entry.toBackground = () => {
                                if (settled) return;
                                settled = true;
                                inFlightByRefKey.delete(key);
                                const jobId = `moved-${crypto.randomUUID().slice(0, 8)}`;
                                const job = { jobId, child, pgid: child.pid, callRefKey: key, stdout, stderr, exited: false, exitCode: null };
                                job.exitPromise = new Promise((done) => child.on("close", (code, signal) => {
                                    Object.assign(job, { stdout, stderr, exited: true, exitCode: exitCodeFromClose(code, signal) });
                                    done();
                                }));
                                ensureAllocJobs(call.ref.allocationId).set(jobId, job);
                                jobByRefKey.set(key, { jobId, allocationId: call.ref.allocationId });
                                const outcome = {
                                    callId: call.ref.callId, ref: call.ref, jobTreeState: "running",
                                    result: { shellId: jobId, stdout, stderr, status: "running" },
                                };
                                completedByRefKey.set(key, outcome);
                                resolve(outcome);
                            };
                            child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
                            child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
                            child.on("error", (err) => { stderr += String(err?.message ?? err); finish(127); });
                            child.on("close", (code, signal) => finish(exitCodeFromClose(code, signal)));
                        });
                        inFlightByRefKey.set(key, entry);
                        return entry.promise;
                    }

                    if (call.name === "read_bash") {
                        const jobId = String(call.arguments?.shellId ?? "");
                        const job = bgJobsByAlloc.get(call.ref.allocationId)?.get(jobId);
                        const outcome = {
                            callId: call.ref.callId,
                            ref: call.ref,
                            result: job
                                ? { shellId: jobId, stdout: job.stdout, stderr: job.stderr, status: job.exited ? "exited" : "running" }
                                : { shellId: jobId, error: "not_found" },
                            exitCode: job ? 0 : 1,
                            jobTreeState: "exited",
                        };
                        completedByRefKey.set(key, outcome);
                        return outcome;
                    }

                    if (call.name === "stop_bash") {
                        const jobId = String(call.arguments?.shellId ?? "");
                        const job = bgJobsByAlloc.get(call.ref.allocationId)?.get(jobId);
                        if (job) {
                            await killJobEntry(job);
                        }
                        const outcome = {
                            callId: call.ref.callId,
                            ref: call.ref,
                            result: { shellId: jobId, stopped: Boolean(job), status: "exited" },
                            exitCode: job ? 0 : 1,
                            jobTreeState: "exited",
                        };
                        completedByRefKey.set(key, outcome);
                        return outcome;
                    }

                    if (call.name === "view") {
                        if (!workingDir) {
                            return {
                                callId: call.ref.callId,
                                ref: call.ref,
                                result: { error: "Working directory does not exist on mounted workspace." },
                                exitCode: 1,
                                jobTreeState: "exited",
                            };
                        }
                        const rawPath = String(call.arguments?.path ?? "");
                        const fullPath = path.isAbsolute(rawPath) ? rawPath : path.join(workingDir, rawPath);
                        const content = fs.readFileSync(fullPath, "utf8");
                        const outcome = {
                            callId: call.ref.callId,
                            ref: call.ref,
                            result: { path: fullPath, content },
                            exitCode: 0,
                            jobTreeState: "exited",
                        };
                        completedByRefKey.set(key, outcome);
                        return outcome;
                    }

                    if (call.name === "read_http_probe") {
                        const targetUrl = String(call.arguments?.url ?? "");
                        const resp = await fetch(targetUrl);
                        const text = await resp.text();
                        const outcome = {
                            callId: call.ref.callId,
                            ref: call.ref,
                            result: { status: resp.status, body: text },
                            exitCode: resp.ok ? 0 : 1,
                            jobTreeState: "exited",
                        };
                        completedByRefKey.set(key, outcome);
                        return outcome;
                    }

                    if (call.name === "workspace_git" || call.name === "canvas_command") {
                        const dirSpec = call.arguments?.directory ?? { folder: "work", relativePath: "" };
                        const baseDir = folderDirByName.get(dirSpec.folder) ?? workingDir;
                        const cwd = dirSpec.relativePath ? path.join(baseDir, dirSpec.relativePath) : baseDir;
                        const program = call.name === "workspace_git" ? "git" : String(call.arguments?.program ?? "");
                        const args = Array.isArray(call.arguments?.args) ? call.arguments.args.map(String) : [];
                        const author = call.arguments?.author;
                        const envExtra = author ? {
                            GIT_AUTHOR_NAME: author.name,
                            GIT_AUTHOR_EMAIL: author.email,
                            GIT_COMMITTER_NAME: author.name,
                            GIT_COMMITTER_EMAIL: author.email,
                        } : {};
                        const res = await runProcess(program, args, cwd, envExtra);
                        const outcome = {
                            callId: call.ref.callId,
                            ref: call.ref,
                            result: {
                                exitCode: res.exitCode,
                                stdout: res.stdout,
                                stderr: res.stderr,
                                truncated: false,
                                durationMs: res.durationMs,
                            },
                            exitCode: res.exitCode,
                            jobTreeState: "exited",
                        };
                        completedByRefKey.set(key, outcome);
                        return outcome;
                    }

                    return rawSandbox.invoke(call, signal);
                },

                async lookup(ref, signal) {
                    await beforeLookup?.(ref);
                    assertCallRefMatchesHandle(ref, req.binding, req.member, handleMeta, { mode: "lookup" });
                    if (lostAllocations.has(ref.allocationId)) {
                        throw makeLostError(ref.allocationId);
                    }
                    const key = refKey(ref);
                    const prev = completedByRefKey.get(key);
                    if (prev) {
                        const linked = jobByRefKey.get(key);
                        if (linked) {
                            const j = bgJobsByAlloc.get(linked.allocationId)?.get(linked.jobId);
                            return {
                                status: "completed",
                                outcome: { ...prev, jobTreeState: j && !j.exited ? "running" : "exited" },
                            };
                        }
                        return { status: "completed", outcome: prev };
                    }
                    const inflight = inFlightByRefKey.get(key);
                    if (inflight && !inflight.exited) {
                        return { status: "running", jobTreeState: "running" };
                    }
                    return rawSandbox.lookup(ref, signal);
                },

                async cancel(ref, signal) {
                    assertCallRefMatchesHandle(ref, req.binding, req.member, handleMeta, { mode: "cancel" });
                    cancelCountByCallId.set(ref.callId, (cancelCountByCallId.get(ref.callId) ?? 0) + 1);
                    // As when a Worker dies: nobody stops the command.
                    if (typeof keepRunningOnCancel === "function" ? keepRunningOnCancel() : keepRunningOnCancel) return;
                    const key = refKey(ref);
                    const linked = jobByRefKey.get(key);
                    if (linked) {
                        const j = bgJobsByAlloc.get(linked.allocationId)?.get(linked.jobId);
                        if (j) await killJobEntry(j);
                        return;
                    }
                    const inflight = inFlightByRefKey.get(key);
                    if (inflight && !inflight.exited) {
                        try { process.kill(-inflight.pgid, "SIGKILL"); } catch {}
                        try { inflight.child.kill("SIGKILL"); } catch {}
                        return;
                    }
                    return rawSandbox.cancel(ref, signal);
                },

                readOutput: (h, o, m, s) => rawSandbox.readOutput(h, o, m, s),
                ...(moveToBackground ? { moveToBackground: async (callIds) => {
                    observedMoves.push(callIds);
                    if (typeof moveToBackground === "function") await moveToBackground();
                    for (const entry of [...inFlightByRefKey.values()]) {
                        if (entry.call?.ref.member.lifetimeId === req.member.lifetimeId && callIds.includes(entry.call.ref.callId)) entry.toBackground?.();
                    }
                } } : {}),
            };

            return {
                ...handle,
                catalogDigest: handle.catalogDigest,
                sandbox: wrappedSandbox,
            };
        },
        releaseSession: (req) => base.releaseSession(req),
        async stop(req) {
            const { sandboxId, allocationId } = req.binding;
            observedStops.push({ sandboxId, allocationId });
            await killAllJobsForAlloc(allocationId);
            if (scratchRoot) {
                fs.rmSync(path.join(scratchRoot, String(allocationId)), { recursive: true, force: true });
            }
            return base.stop(req);
        },
        release: (req) => base.release(req),
        async disposeAll() {
            const running = [...inFlightByRefKey.values()].map((entry) => entry.allocationId);
            for (const allocId of new Set([...bgJobsByAlloc.keys(), ...running])) {
                await killAllJobsForAlloc(allocId);
            }
            await base.shutdownAll();
        },
    };
}

/** The model after the start of a background server: it reads the output until the server names its port. Programs start slowly in some sandboxes. */
export const untilPort = async (shellId, { step, toolResults }, done) => {
    if (step >= 20 || toolResults.some((result) => /PORT=\d+/.test(result))) return { content: `${done}:${toolResults.join("|")}` };
    // This sandbox answers a read at once, whatever its delay says.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return { tools: [{ name: "read_bash", args: { shellId, delay: 1 } }] };
};

/**
 * Boot a complete real-startup-path stack over PostgreSQL 16:
 *   - real Git remote + real example repo-service (`git`, `home`, `shared`)
 *   - real combined workspace provider (`repo` + `plain` + `home`)
 *   - real `SupervisedProcessToolsSandboxProvider` (unless `workerOnly: true`)
 *   - real `PilotSwarmWorker`
 *   - real `PortalRuntime` + real `createApiRouter` HTTP server
 *   - real `startScriptedModel`
 */
export async function startScenarioStack(env, {
    respond,
    wrapProvider = (provider) => provider,
    workerOnly = false,
    extraTools = [],
    /** More options of the Worker, for example pluginDirs. The harness sets the rest itself. */
    workerOptions = {},
    extraPrograms = [],
    extraModels = [],
    waitThreshold,
    turnTimeoutMs,
    useCustomExecutorCapabilities = false,
    abortInvokeOnSignal = false,
    keepRunningOnCancel = false,
    /** Awaited before the provider answers an acquire: a test holds or fails it. */
    beforeAcquire = null,
    /** true: the request of this call never reaches the sandbox, and its worker waits for the answer. */
    losesRequest = null,
    /** Awaited before each answer about an earlier call. */
    beforeLookup = null,
    /** true, or what happens before the waiting commands answer. false: a provider without the call. */
    moveToBackground = true,
    onToolExec,
    /** { id, profileId }: the deployment has a second sandbox provider. */
    secondProvider = null,
    principal = ALICE_PRINCIPAL,
    /** true: only one command or save at a time writes in a clone. A function is asked for each description. */
    oneWriterPerClone = false,
} = {}) {
    const fixture = await createGitFixture();
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-scen-")));
    const gitRoot = path.join(tmpRoot, "git");
    const homeRoot = path.join(tmpRoot, "home");
    const sharedRoot = path.join(tmpRoot, "shared");
    const artifactDir = path.join(tmpRoot, "artifacts");
    const scratchRoot = path.join(tmpRoot, "sandbox-scratch");
    for (const dir of [gitRoot, homeRoot, sharedRoot, artifactDir, scratchRoot]) {
        fs.mkdirSync(dir, { recursive: true });
        if (dir !== artifactDir && dir !== scratchRoot) {
            fs.writeFileSync(path.join(dir, MARKER_FILE), "ok\n", "utf8");
        }
    }
    const aliceHomeFolder = `users/${personFolderName(principal, false)}`;
    fs.mkdirSync(path.join(homeRoot, aliceHomeFolder), { recursive: true });
    fs.writeFileSync(path.join(homeRoot, aliceHomeFolder, "README.txt"), "alice-home-seed\n", "utf8");
    fs.writeFileSync(path.join(sharedRoot, "shared-seed.txt"), "shared-seed\n", "utf8");

    const service = createRepoService({
        root: gitRoot,
        rootName: "git",
        stateFile: path.join(tmpRoot, "repo-service-state.json"),
        hostToken: HOST_TOKEN,
        adminToken: ADMIN_TOKEN,
        extraRoots: {
            home: { path: homeRoot, kind: "home", readOnly: false },
            shared: { path: sharedRoot, kind: "shared", readOnly: false },
        },
        repos: { app: { remote: fixture.remote } },
        runGit: (args) => git(args),
        log: () => {},
    });
    await service.prepare();
    const serviceUrl = await service.listen(0);

    const rootPathsByName = { git: gitRoot, home: homeRoot, shared: sharedRoot };
    let workerCatalogRef = null;
    const workspaceProvider = combineWorkspaceProviders([
        createRepoWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            hostToken: HOST_TOKEN,
            get oneWriterPerClone() { return typeof oneWriterPerClone === "function" ? oneWriterPerClone() : oneWriterPerClone; },
        }),
        createPlainRootProvider({
            roots: [{ name: "shared", path: sharedRoot, readOnly: false }],
            serviceUrl,
            hostToken: HOST_TOKEN,
        }),
        createHomeProvider({
            root: { name: "home", path: homeRoot },
            getCatalog: () => workerCatalogRef,
            defaultExtras: ["shared"],
            seedDir: null,
            serviceUrl,
            hostToken: HOST_TOKEN,
        }),
    ]);

    const provider = workerOnly
        ? null
        : wrapProvider(createScenarioSandboxProvider({
            serviceUrl,
            hostToken: HOST_TOKEN,
            rootPathsByName,
            scratchRoot,
            extraPrograms,
            useCustomExecutorCapabilities,
            abortInvokeOnSignal,
            keepRunningOnCancel,
            beforeAcquire,
            losesRequest,
            beforeLookup,
            moveToBackground,
            onToolExec,
        }));
    const providers = provider ? [provider] : [];
    if (secondProvider) providers.push(createScenarioSandboxProvider({ serviceUrl, hostToken: HOST_TOKEN, rootPathsByName, scratchRoot, second: secondProvider }));

    const model = await startScriptedModel({ respond });
    const closeServices = async () => {
        await model.close().catch(() => {});
        await service.close().catch(() => {});
        await fixture.cleanup().catch(() => {});
    };
    const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl, { extraModels })
        .catch(async (error) => { await closeServices(); throw error; });

    const savedEnv = {
        PORTAL_WORKSPACE_ROOTS: process.env.PORTAL_WORKSPACE_ROOTS,
        PORTAL_WORKSPACE_REQUIRE_MARKER: process.env.PORTAL_WORKSPACE_REQUIRE_MARKER,
        PORTAL_CANVAS_COMMANDS_RUNNER: process.env.PORTAL_CANVAS_COMMANDS_RUNNER,
        PORTAL_CANVAS_COMMANDS_ALLOW: process.env.PORTAL_CANVAS_COMMANDS_ALLOW,
    };
    process.env.PORTAL_WORKSPACE_ROOTS = `git=${gitRoot},home=${homeRoot},shared=${sharedRoot}`;
    process.env.PORTAL_WORKSPACE_REQUIRE_MARKER = "1";
    process.env.PORTAL_CANVAS_COMMANDS_RUNNER = "local";
    process.env.PORTAL_CANVAS_COMMANDS_ALLOW = "git,echo";

    const artifactStore = new FilesystemArtifactStore(artifactDir);
    function buildWorkerInstance() {
        const w = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: `scen-worker-${crypto.randomUUID().slice(0, 6)}`,
            disableManagementAgents: true,
            logLevel: "error",
            ...workerOptions,
            modelProvidersPath,
            artifactStore,
            workspaceProvider,
            workspaceRoots: [
                { name: "git", path: gitRoot },
                { name: "home", path: homeRoot },
                { name: "shared", path: sharedRoot },
            ],
            ...(waitThreshold !== undefined ? { waitThreshold } : {}),
            ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}),
            ...(provider ? { toolsSandboxProviders: providers } : {}),
        });
        if (extraTools.length > 0) {
            w.registerTools(extraTools);
        }
        return w;
    }

    let worker = buildWorkerInstance();
    const authObj = makeAuth(principal);
    const bobAuthObj = makeAuth(BOB_PRINCIPAL);
    let cleanupDriver = null;
    let portal = null;
    let httpServer = null;
    let sqlPool = null;

    async function restartWorker({ whileDown } = {}) {
        await cleanupDriver?.stop().catch(() => {});
        cleanupDriver = null;
        const oldWorker = worker;
        await oldWorker.stop().catch(() => {});
        await whileDown?.();
        worker = buildWorkerInstance();
        await worker.start();
        workerCatalogRef = worker._catalog;
        cleanupDriver = provider ? startCleanupDriver(worker, { everyMs: 100 }) : null;
        return worker;
    }

    // A start that fails gives the test no stack to stop: it stops here what it started.
    try {
        await worker.start();
        workerCatalogRef = worker._catalog;
        cleanupDriver = provider ? startCleanupDriver(worker, { everyMs: 100 }) : null;
        await startPortal();
    } catch (error) {
        await stop();
        throw error;
    }
    const { port } = httpServer.address();
    const apiBaseUrl = `http://127.0.0.1:${port}/api/v1`;

    async function startPortal() {
        portal = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            artifactStore,
            workspaceProvider,
            ...(provider ? { hostExtensions: { toolsSandboxProviders: providers } } : {}),
        });
        portal.authz = { ...portal.authz, enforce: true };
        await portal.start();

        // Real HTTP Web API router over PortalRuntime
        const app = express();
        app.use(express.json({ limit: "4mb" }));
        const requireAuth = (req, _res, next) => {
            const who = String(req.headers["x-test-principal"] ?? "").toLowerCase();
            req.auth = who === "bob" ? bobAuthObj : authObj;
            next();
        };
        app.use("/api/v1", createApiRouter({ runtime: portal, requireAuth }));
        httpServer = http.createServer(app);
        await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
        sqlPool = new pg.Pool({ connectionString: env.store });
    }

    async function waitForTurn(sessionId, afterSeq = 0, timeoutMs = 45_000) {
        const mgmt = portal.transport.mgmt;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const events = await mgmt.getSessionEvents(sessionId, afterSeq, 200);
            const assistant = [...events].reverse().find((e) => e.eventType === "assistant.message");
            const sess = await mgmt.getSession(sessionId);
            const st = sess?.status ?? sess?.state;
            if (assistant && (st === "idle" || st === "completed")) {
                const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                return { status: st, content: String(assistant.data?.content ?? ""), maxSeq, events };
            }
            if (st === "failed" || st === "error") {
                const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                return { status: st, failed: true, error: String(sess?.error ?? sess?.lastError ?? "unknown"), maxSeq, events };
            }
            await new Promise((r) => setTimeout(r, 100));
        }
        const sess = await mgmt.getSession(sessionId).catch(() => null);
        return { status: sess?.status ?? sess?.state ?? "timeout", timedOut: true, error: "turn timed out" };
    }

    async function createRepoClone(rootSessionId, repo = "app") {
        const resp = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId, repo, sessionId: rootSessionId }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(`POST /v1/clones failed (${resp.status}): ${JSON.stringify(data)}`);
        return data;
    }

    async function stop() {
        await cleanupDriver?.stop().catch(() => {});
        cleanupDriver = null;
        if (httpServer) await new Promise((r) => httpServer.close(() => r()));
        await sqlPool?.end().catch(() => {});
        // A portal whose start failed does not stop what it had opened by then.
        await (portal?.started ? portal.stop() : portal?.transport.stop())?.catch(() => {});
        await worker.stop().catch(() => {});
        for (const one of providers) await one.disposeAll().catch(() => {});
        await closeServices();
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    return {
        tmpRoot,
        gitRoot,
        homeRoot,
        sharedRoot,
        aliceHomeDir: path.join(homeRoot, aliceHomeFolder),
        aliceHomeFolder,
        /** The folder in it that the sandboxes of this provider can write. */
        aliceSandboxDir: provider && path.join(homeRoot, aliceHomeFolder, sandboxHomeFolder(provider.id)),
        serviceUrl,
        apiBaseUrl,
        provider,
        workspaceProvider,
        get worker() { return worker; },
        restartWorker,
        portal,
        sqlPool,
        auth: authObj,
        bobAuth: bobAuthObj,
        call: (op, params = {}, auth = authObj) => portal.call(op, params, auth),
        waitForTurn,
        createRepoClone,
        stop,
    };
}
