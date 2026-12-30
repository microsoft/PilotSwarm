/**
 * Real startup-path composition test for ToolsSandbox Unit 4 (Round 2):
 *
 * Uses ONLY real startup paths over PostgreSQL 16 — no stubbed fields, no
 * manual `toolsSandboxControl` injection, no fake in-memory authority/journal:
 *   - Real `PilotSwarmWorker` with a child-process `ToolsSandboxProvider`
 *     (wrapping `SupervisedProcessToolsSandboxProvider`) registered through
 *     `toolsSandboxProviders` and a real disk-backed `WorkspaceProvider`.
 *   - Real `PortalRuntime` -> `NodeSdkTransport` -> `PilotSwarmManagementClient`
 *     registered through the real `toolsSandboxProviders` startup path.
 *   - A second real `PilotSwarmManagementClient` WITHOUT `toolsSandboxProviders`
 *     to verify fail-closed `SANDBOX_BINDING_MISSING` (R2-B1).
 *
 * Proves in one end-to-end PostgreSQL 16 test:
 *   1. Dedicated session: model-style `bash` call runs in the sandbox child
 *      process (`sandboxPid !== workerPid`) with zero unadmitted built-ins.
 *   2. Dedicated session: portal save, portal Git status (takes no lease),
 *      portal Git write/commit (takes lease), and canvas command (takes lease)
 *      all execute through the auto-wired control channel with real PG writer
 *      leases.
 *   3. Unwired portal host fails closed with `SANDBOX_BINDING_MISSING` and
 *      never touches disk locally (R2-B1).
 *   4. Mistyped `read_artifact({ filename: "reprot.md", toFile: "work/report.md" })`
 *      returns a clean error without freezing the session or leaving `unknown`
 *      journal rows or writer leases (R2-B2).
 *   5. Worker (`{ kind: "null" }`) session beside it executes zero standalone
 *      sandbox/binding/lease/journal SQL queries on turn open, portal file
 *      save/read, portal Git status, canvas command, and child spawn (B9/R2-M7),
 *      and does not inject `turnIndex` into Worker tool invocations (m-a).
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-composition.test.js
 */

import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider, FIXTURE_PROVIDER, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { buildFixtureExecutorCapabilities } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import {
    FilesystemArtifactStore,
    MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    PilotSwarmManagementClient,
    PilotSwarmWorker,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    computeToolsSandboxCatalogDigest,
    isToolsSandboxError,
    isValidToolsSandboxIdentifier,
    runCoordinatedPortalFileCall,
    validateToolsSandboxCatalog,
    withCheckoutWriterReservation,
} from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";
import { PortalRuntime } from "../../../app/web/runtime.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;

const ANA_PRINCIPAL = { provider: "entra", subject: "ana-comp-1", displayName: "Ana" };
const ANA_AUTH = {
    principal: ANA_PRINCIPAL,
    authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
};

// R3-M2: Exhaustive set of every known native built-in tool name (not just 13).
// `bash` is admitted by the sandbox profile, and `task` is admitted solely for
// `swarm-task` whose tools are intersected to sandbox-proxied `bash` (M9).
const ALL_UNADMITTED_NATIVE_BUILTINS = [...new Set([
    ...MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    "str_replace_editor",
    "git_apply_patch",
    "session_store_sql",
    "powershell",
    "write_agent",
    "read_agent",
    "list_agents",
    "skill",
])].filter((name) => name !== "bash" && name !== "task");

function runChildProcess(program, args, cwd, envExtra = {}) {
    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn(program, args, {
            cwd,
            env: {
                PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
                HOME: process.env.HOME ?? "/tmp",
                TMPDIR: process.env.TMPDIR ?? "/tmp",
                ...envExtra,
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        const out = [];
        const err = [];
        child.stdout.on("data", (d) => out.push(d));
        child.stderr.on("data", (d) => err.push(d));
        child.once("exit", (code) => {
            resolve({
                pid: child.pid,
                exitCode: code ?? 1,
                stdout: Buffer.concat(out).toString("utf8"),
                stderr: Buffer.concat(err).toString("utf8"),
                truncated: false,
                durationMs: Date.now() - started,
            });
        });
    });
}

/**
 * Wraps Unit 1's real `SupervisedProcessToolsSandboxProvider` so the real
 * child-process fixture handles allocation/epoch/scoping while also executing
 * real `bash`, `workspace_git`, and `canvas_command` calls in separate OS
 * child processes rooted in the session's authorized workspace folder.
 */
function createCompositionProcessProvider({ folderDirBySourceRef, agentCalls, controlCalls, observedCatalogs = [] }) {
    const base = new SupervisedProcessToolsSandboxProvider({
        workspaceDirs: folderDirBySourceRef,
    });
    const completedByRefKey = new Map();

    function refKey(ref) {
        return `${ref.allocationId}\0${ref.member.sessionId}\0${ref.member.lifetimeId}\0${ref.member.role}\0${ref.callId}`;
    }

    return {
        id: base.id,
        async listProfiles() {
            const profiles = await base.listProfiles();
            return profiles.map((p) => ({
                ...p,
                programs: ["bash", "git", "node", "echo"],
            }));
        },
        async getExecutorCapabilities(req) {
            return buildFixtureExecutorCapabilities({
                tools: ["bash"],
                toolFamily: req?.toolFamily,
            });
        },
        async acquire(req) {
            // E1 + catalog.tools: Strictly enforce catalog validation (ref, digest, and
            // tools vs digest) on EVERY incoming real catalog from SessionManager (agent)
            // and PilotSwarmManagementClient (control) — identical to the AKS provider.
            const validatedCatalog = validateToolsSandboxCatalog(req?.catalog);
            observedCatalogs.push({
                allocationId: req.binding?.allocationId,
                role: req.member?.role,
                leaseEpoch: req.member?.leaseEpoch,
                ref: validatedCatalog.ref,
                digest: validatedCatalog.digest,
                tools: validatedCatalog.tools,
            });
            const handle = await base.acquire({ ...req, catalog: validatedCatalog });
            const rawSandbox = handle.sandbox;
            const folderByName = new Map();
            if (req.workspace?.folders) {
                for (const f of req.workspace.folders) {
                    const dir = folderDirBySourceRef[f.sourceRef];
                    if (dir) folderByName.set(f.name, dir);
                }
            }
            const wrappedSandbox = {
                async invoke(call, signal) {
                    if (call.name === "bash" || call.name === "workspace_git" || call.name === "canvas_command") {
                        const key = refKey(call.ref);
                        if (completedByRefKey.has(key)) return completedByRefKey.get(key);

                        let execResult;
                        if (call.name === "bash") {
                            const workDir = folderByName.get("work") ?? Object.values(folderDirBySourceRef)[0];
                            const cmd = String(call.arguments?.command ?? "");
                            const res = await runChildProcess("bash", ["-lc", cmd], workDir);
                            agentCalls.push({
                                tool: "bash",
                                role: call.ref.member.role,
                                callId: call.ref.callId,
                                allocationId: call.ref.allocationId,
                                startId: call.ref.startId,
                                command: cmd,
                                pid: res.pid,
                            });
                            execResult = {
                                callId: call.ref.callId,
                                ref: call.ref,
                                result: { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode, pid: res.pid },
                                exitCode: res.exitCode,
                                jobTreeState: "exited",
                            };
                        } else if (call.name === "workspace_git") {
                            const dirSpec = call.arguments?.directory ?? { folder: "work", relativePath: "" };
                            const baseDir = folderByName.get(dirSpec.folder) ?? Object.values(folderDirBySourceRef)[0];
                            const cwd = dirSpec.relativePath ? path.join(baseDir, dirSpec.relativePath) : baseDir;
                            const args = Array.isArray(call.arguments?.args) ? call.arguments.args.map(String) : [];
                            const author = call.arguments?.author;
                            const envExtra = author ? {
                                GIT_AUTHOR_NAME: author.name,
                                GIT_AUTHOR_EMAIL: author.email,
                                GIT_COMMITTER_NAME: author.name,
                                GIT_COMMITTER_EMAIL: author.email,
                            } : {};
                            const res = await runChildProcess("git", args, cwd, envExtra);
                            controlCalls.push({
                                tool: "workspace_git",
                                role: call.ref.member.role,
                                callId: call.ref.callId,
                                args,
                                pid: res.pid,
                            });
                            execResult = {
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
                        } else {
                            // canvas_command
                            const dirSpec = call.arguments?.directory ?? { folder: "work", relativePath: "" };
                            const baseDir = folderByName.get(dirSpec.folder) ?? Object.values(folderDirBySourceRef)[0];
                            const cwd = dirSpec.relativePath ? path.join(baseDir, dirSpec.relativePath) : baseDir;
                            const program = String(call.arguments?.program ?? "");
                            const args = Array.isArray(call.arguments?.args) ? call.arguments.args.map(String) : [];
                            const envExtra = program === "git" ? {
                                GIT_AUTHOR_NAME: "Ana",
                                GIT_AUTHOR_EMAIL: "ana@example.invalid",
                                GIT_COMMITTER_NAME: "Ana",
                                GIT_COMMITTER_EMAIL: "ana@example.invalid",
                            } : {};
                            const res = await runChildProcess(program, args, cwd, envExtra);
                            controlCalls.push({
                                tool: "canvas_command",
                                role: call.ref.member.role,
                                callId: call.ref.callId,
                                program,
                                args,
                                pid: res.pid,
                            });
                            execResult = {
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
                        }
                        completedByRefKey.set(key, execResult);
                        return execResult;
                    }
                    return rawSandbox.invoke(call, signal);
                },
                async lookup(ref, signal) {
                    const key = refKey(ref);
                    if (completedByRefKey.has(key)) {
                        return { status: "completed", outcome: completedByRefKey.get(key) };
                    }
                    return rawSandbox.lookup(ref, signal);
                },
                cancel: (ref, signal) => rawSandbox.cancel(ref, signal),
                readOutput: (h, o, m, s) => rawSandbox.readOutput(h, o, m, s),
            };
            return { ...handle, catalogDigest: req.catalog.digest, sandbox: wrappedSandbox };
        },
        releaseSession: (req) => base.releaseSession(req), stop: (req) => base.stop(req), release: (req) => base.release(req),
        async disposeAll() {
            await base.disposeAll();
        },
    };
}

function makeRealDiskWorkspaceProvider(rootPath, sourceRefByFolder) {
    return {
        async listRoots() {
            return [{ name: "ws", path: rootPath }];
        },
        async ensureAttached({ workspace, revision }) {
            const targetDir = workspace?.folder ? path.join(rootPath, workspace.folder) : rootPath;
            fs.mkdirSync(targetDir, { recursive: true });
            return { ok: true, path: targetDir, revision: revision ?? 1 };
        },
        async describeForSandbox({ target }) {
            const folderKey = target.workspace?.folder || "repo-ded";
            const sourceRef = sourceRefByFolder[folderKey] ?? `ws:checkout:dedicated:${folderKey}`;
            return {
                ok: true,
                workspace: {
                    workspaceRef: `ws:ded:${target.sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [{
                        name: "work",
                        sourceRef,
                        checkoutRef: `chk:ded:${folderKey}`,
                        readOnly: false,
                        required: true,
                    }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
    };
}

describe("ToolsSandbox real startup-path composition over PG16 (R2-B1, R2-B2, B9, m-a)", () => {
    it("runs Dedicated model tools, portal save/Git/canvas through real control+leases, fails closed unwired, handles missing read_artifact, and keeps Worker DB queries identical to main", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-comp-")));
        const dedRepoDir = path.join(tmpRoot, "repo-ded");
        const workerRepoDir = path.join(tmpRoot, "repo-worker");
        const artifactDir = path.join(tmpRoot, "artifacts");
        fs.mkdirSync(dedRepoDir, { recursive: true });
        fs.mkdirSync(workerRepoDir, { recursive: true });
        fs.mkdirSync(artifactDir, { recursive: true });

        // Initialize real Git repos in both session folders (plus feature-r3 branch in dedRepoDir).
        for (const dir of [dedRepoDir, workerRepoDir]) {
            execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Ana"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "ana@example.invalid"], { cwd: dir, stdio: "ignore" });
            fs.writeFileSync(path.join(dir, "total.txt"), "10\n", "utf8");
            execFileSync("git", ["add", "total.txt"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
        }
        execFileSync("git", ["branch", "feature-r3"], { cwd: dedRepoDir, stdio: "ignore" });

        const sourceRefByFolder = {
            "repo-ded": "ws:checkout:dedicated:repo-ded",
            "repo-worker": "ws:checkout:dedicated:repo-worker",
        };
        const folderDirBySourceRef = {
            "ws:checkout:dedicated:repo-ded": dedRepoDir,
            "ws:checkout:dedicated:repo-worker": workerRepoDir,
        };
        const agentCalls = [];
        const controlCalls = [];
        const observedCatalogs = [];
        const provider = createCompositionProcessProvider({ folderDirBySourceRef, agentCalls, controlCalls, observedCatalogs });
        const workspaceProvider = makeRealDiskWorkspaceProvider(tmpRoot, sourceRefByFolder);
        const artifactStore = new FilesystemArtifactStore(artifactDir);

        // Scripted model captures wire-offered tools and drives:
        // - Dedicated turn 1: bash printing $$
        // - Dedicated turn 2: mistyped read_artifact({ filename: "reprot.md", toFile: "work/report.md" })
        // - Dedicated turn 3: simple follow-up proving session is NOT frozen after missing artifact
        // - Worker turn 1: custom probe tool checking invocation context has no `turnIndex`
        const offeredToolsByPrompt = new Map();
        const workerToolInvocations = [];
        const model = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latestUser = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                const toolNames = (body.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean);
                if (position.step === 0) {
                    if (latestUser.includes("DED_SHELL_PID")) offeredToolsByPrompt.set("DED_SHELL_PID", toolNames);
                    else offeredToolsByPrompt.set(latestUser, toolNames);
                }
                if (latestUser.includes("DED_SHELL_PID")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "echo SANDBOX_PID=$$", description: "check pid" } }] };
                    }
                    return { content: `SHELL_DONE:${position.toolResults.join("|")}` };
                }
                if (latestUser.includes("DED_MISSING_ARTIFACT")) {
                    const sid = latestUser.split("SID=")[1].trim();
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "read_artifact",
                                args: { sessionId: sid, filename: "reprot.md", toFile: path.join(dedRepoDir, "report.md") },
                            }],
                        };
                    }
                    return { content: `MISSING_ART_DONE:${position.toolResults.join("|")}` };
                }
                if (latestUser.includes("DED_AFTER_MISSING")) {
                    return { content: "STILL_HEALTHY_OK" };
                }
                if (latestUser.includes("WORKER_PROBE_TOOL")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "list_artifacts", args: {} }] };
                    }
                    return { content: `WORKER_DONE:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
        const workspaceFilesConfig = {
            roots: [{ name: "ws", path: tmpRoot }],
            maxBytes: 1024 * 1024,
        };
        const canvasCommandsConfig = {
            allow: ["git", "echo"],
        };

        // 1. Real worker started via real toolsSandboxProviders registration path.
        const worker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "comp-worker-1",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            blobStore: artifactStore,
            workspaceProvider,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
            toolsSandboxProviders: [provider],
        });
        await worker.start();
        const origListArtifacts = worker.toolRegistry.get("list_artifacts");
        if (origListArtifacts) {
            const origHandler = origListArtifacts.handler;
            worker.registerTools([{
                ...origListArtifacts,
                handler: async (args, inv) => {
                    workerToolInvocations.push({ hasTurnIndex: Object.prototype.hasOwnProperty.call(inv ?? {}, "turnIndex") });
                    return origHandler(args, inv);
                },
            }]);
        }

        // 2. Real PortalRuntime -> NodeSdkTransport -> PilotSwarmManagementClient via real startup path.
        const savedPortalEnv = {
            PORTAL_WORKSPACE_ROOTS: process.env.PORTAL_WORKSPACE_ROOTS,
            PORTAL_WORKSPACE_REQUIRE_MARKER: process.env.PORTAL_WORKSPACE_REQUIRE_MARKER,
            PORTAL_CANVAS_COMMANDS_RUNNER: process.env.PORTAL_CANVAS_COMMANDS_RUNNER,
            PORTAL_CANVAS_COMMANDS_ALLOW: process.env.PORTAL_CANVAS_COMMANDS_ALLOW,
        };
        process.env.PORTAL_WORKSPACE_ROOTS = `ws=${tmpRoot}`;
        process.env.PORTAL_WORKSPACE_REQUIRE_MARKER = "0";
        process.env.PORTAL_CANVAS_COMMANDS_RUNNER = "local";
        process.env.PORTAL_CANVAS_COMMANDS_ALLOW = "git,echo";
        const portal = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider,
            toolsSandboxProviders: [provider],
        });
        const transport = portal.transport;
        await portal.start();

        // 3. Second real PilotSwarmManagementClient WITHOUT toolsSandboxProviders (unwired portal host).
        const unwiredMgmt = new PilotSwarmManagementClient({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            workspaceFiles: workspaceFilesConfig,
            canvasCommands: canvasCommandsConfig,
        });
        await unwiredMgmt.start();

        const sqlPool = new pg.Pool({ connectionString: env.store });
        const schema = `"${env.cmsSchema}"`;

        const waitForAssistantTurn = async (sessionId, afterSeq = 0, timeoutMs = 60_000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const events = await transport.mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const assistant = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const sess = await transport.mgmt.getSession(sessionId);
                const st = sess?.status ?? sess?.state;
                if (assistant && (st === "idle" || st === "completed")) {
                    const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                    return { content: String(assistant.data?.content ?? ""), maxSeq };
                }
                if (st === "failed" || st === "error") {
                    throw new Error(`Session ${sessionId} failed: ${sess?.error ?? sess?.lastError ?? "unknown"}`);
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            const lastEvents = await transport.mgmt.getSessionEvents(sessionId, afterSeq, 50).catch(() => []);
            const lastSess = await transport.mgmt.getSession(sessionId).catch(() => null);
            throw new Error(`Timed out waiting for turn on ${sessionId}: status=${lastSess?.status}, events=${lastEvents.map((e) => e.eventType).join(",")}`);
        };

        try {
            // ── A. Create Dedicated session via real PortalRuntime ──
            const dedCreated = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "ws", folder: "repo-ded" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            const dedSessionId = dedCreated.sessionId;
            expect(dedSessionId).toBeTruthy();

            // A1. R3-M2: Model-style bash runs in sandbox provider process (observed directly on provider
            // AND persisted in PG16 managed_tool_calls), with ZERO unadmitted built-ins offered across the full catalog.
            await portal.call("sendMessage", { sessionId: dedSessionId, prompt: "DED_SHELL_PID" }, ANA_AUTH);
            const dedTurn1 = await waitForAssistantTurn(dedSessionId, 0);
            let dedSeq = dedTurn1.maxSeq;
            const dedOffered = offeredToolsByPrompt.get("DED_SHELL_PID") ?? [];
            const leakedBuiltIns = ALL_UNADMITTED_NATIVE_BUILTINS.filter((n) => dedOffered.includes(n));
            expect(leakedBuiltIns).toEqual([]);
            expect(dedOffered).toContain("bash");
            const pidMatch = String(dedTurn1?.content ?? "").match(/SANDBOX_PID=(\d+)/);
            expect(pidMatch).not.toBeNull();
            expect(agentCalls.length).toBeGreaterThanOrEqual(1);
            expect(agentCalls[0].role).toBe("agent");
            expect(agentCalls[0].pid).toBe(Number(pidMatch[1]));
            expect(agentCalls[0].pid).not.toBe(process.pid);

            // Assert real PG16 managed_tool_calls row for the agent bash call!
            const { rows: agentBashRows } = await sqlPool.query(
                `SELECT call_id, role, tool_name, execution_class, status, job_tree_state,
                        arguments_canonical, pinned_context_digest
                   FROM ${schema}.managed_tool_calls
                  WHERE session_id = $1 AND role = 'agent' AND tool_name = 'bash'`,
                [dedSessionId],
            );
            expect(agentBashRows.length).toBeGreaterThanOrEqual(1);
            expect(agentBashRows[0].call_id).toBe(agentCalls[0].callId);
            expect(agentBashRows[0].status).toBe("completed");
            expect(agentBashRows[0].job_tree_state).toBe("exited");
            expect(agentBashRows[0].arguments_canonical).toContain("SANDBOX_PID=$$");
            expect(typeof agentBashRows[0].pinned_context_digest).toBe("string");
            expect(agentBashRows[0].pinned_context_digest.length).toBe(64);

            // Seed a real `session.canvas_updated` event with declared workspace access + git commit / echo commands on slot 1.
            const canvasWorkspaceDecl = {
                read: ["work/**"],
                write: ["work/**"],
                commands: {
                    commit_all: { run: ["git", "commit", "-am", "portal commit"], in: "work" },
                    ping_sandbox: { run: ["echo", "SANDBOX_CANVAS_OK"], in: "work" },
                },
            };
            await transport.mgmt._catalog.recordEvents(dedSessionId, [{
                eventType: "session.canvas_updated",
                data: { slot: 1, rev: 1, name: "comp-test", workspace: canvasWorkspaceDecl },
            }]);

            // Resolve Dedicated sandbox binding row directly from PG16.
            const { rows: [dedBind] } = await sqlPool.query(
                `SELECT s.lifetime_id, b.sandbox_id, b.kind
                   FROM ${schema}.sessions s
                   JOIN ${schema}.session_sandbox_bindings b
                     ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
                  WHERE s.session_id = $1`,
                [dedSessionId],
            );
            expect(dedBind.kind).toBe("dedicated");
            const dedCheckoutRef = "chk:ded:repo-ded";

            // Helper to insert & clear a conflicting active writer lease in PG16.
            const insertBlockingLease = async () => {
                await sqlPool.query(
                    `INSERT INTO ${schema}.checkout_writer_leases
                        (checkout_ref, sandbox_id, session_id, lifetime_id, role, holder_id, call_id, lease_state)
                     VALUES ($1, $2, $3, $4, 'agent', 'external-busy-holder|busy-call-1', 'busy-call-1', 'active')`,
                    [dedCheckoutRef, dedBind.sandbox_id, dedSessionId, dedBind.lifetime_id],
                );
            };
            const clearBlockingLease = async () => {
                await sqlPool.query(
                    `DELETE FROM ${schema}.checkout_writer_leases WHERE checkout_ref = $1 AND call_id = 'busy-call-1'`,
                    [dedCheckoutRef],
                );
            };

            // A2. Portal save MUST take writer lease (refused WORKSPACE_BUSY while held; succeeds when free).
            await insertBlockingLease();
            await expect(
                portal.call("sessionWorkspaceFiles", {
                    sessionId: dedSessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "total.txt",
                        contentBase64: Buffer.from("25\n").toString("base64"),
                        operationId: "comp-save-busy-1",
                    },
                }, ANA_AUTH),
            ).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
            expect(fs.readFileSync(path.join(dedRepoDir, "total.txt"), "utf8")).toBe("10\n");

            // A3. Portal Git status (read-only) goes through control channel and takes NO writer lease
            // (must succeed EVEN while the blocking writer lease is held!).
            const statusWhileBusy = await portal.call("sessionWorkspaceFiles", {
                sessionId: dedSessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "comp-git-status-1" },
            }, ANA_AUTH);
            expect(statusWhileBusy.repo).toBe(true);
            expect(controlCalls.some((c) => c.tool === "workspace_git" && c.role === "control")).toBe(true);

            // A3b. R3-M2: Portal `workspace_git` WRITE (`checkout`) MUST take writer lease (refused WORKSPACE_BUSY while held).
            await expect(
                portal.call("sessionWorkspaceFiles", {
                    sessionId: dedSessionId,
                    call: { op: "git", folder: "working", what: "checkout", branch: "feature-r3", operationId: "comp-git-co-busy-1" },
                }, ANA_AUTH),
            ).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
            expect(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dedRepoDir, encoding: "utf8" }).trim()).toBe("main");

            // A4. Canvas command (`ping_sandbox`) MUST take writer lease (refused WORKSPACE_BUSY while held).
            await expect(
                portal.call("canvasWorkspace", {
                    sessionId: dedSessionId,
                    slot: 1,
                    call: { op: "run", command: "ping_sandbox", operationId: "comp-canvas-busy-1" },
                }, ANA_AUTH),
            ).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

            await clearBlockingLease();

            // A4b. R3-M2: Now portal `workspace_git` WRITE (`checkout` -> feature-r3) succeeds through control channel with writer lease!
            const coRes = await portal.call("sessionWorkspaceFiles", {
                sessionId: dedSessionId,
                call: { op: "git", folder: "working", what: "checkout", branch: "feature-r3", operationId: "comp-git-co-ok-1" },
            }, ANA_AUTH);
            expect(coRes.done).toBe(true);
            expect(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dedRepoDir, encoding: "utf8" }).trim()).toBe("feature-r3");
            // Switch back to main via control channel so subsequent assertions run on main cleanly.
            await portal.call("sessionWorkspaceFiles", {
                sessionId: dedSessionId,
                call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "comp-git-co-main-1" },
            }, ANA_AUTH);

            // Now portal save succeeds and releases its writer lease.
            await portal.call("sessionWorkspaceFiles", {
                sessionId: dedSessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("25\n").toString("base64"),
                    operationId: "comp-save-ok-1",
                },
            }, ANA_AUTH);
            expect(fs.readFileSync(path.join(dedRepoDir, "total.txt"), "utf8")).toBe("25\n");
            const { rows: leasesAfterSave } = await sqlPool.query(
                `SELECT * FROM ${schema}.checkout_writer_leases WHERE checkout_ref = $1`,
                [dedCheckoutRef],
            );
            expect(leasesAfterSave).toHaveLength(0);

            // A5. Portal Git commit (via canvas declared `git commit -am`) goes through control channel with writer lease.
            const commitRes = await portal.call("canvasWorkspace", {
                sessionId: dedSessionId,
                slot: 1,
                call: { op: "run", command: "commit_all", operationId: "comp-git-commit-1" },
            }, ANA_AUTH);
            expect(commitRes.exitCode).toBe(0);
            expect(controlCalls.some((c) => c.tool === "canvas_command" && c.program === "git" && c.role === "control")).toBe(true);
            const gitLog = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: dedRepoDir, encoding: "utf8" }).trim();
            expect(gitLog).toBe("portal commit");

            // Verify real PG16 managed_tool_calls recorded control-role entries.
            const { rows: controlJournalRows } = await sqlPool.query(
                `SELECT role, tool_name, execution_class, status FROM ${schema}.managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND role = 'control'`,
                [dedBind.sandbox_id, dedBind.lifetime_id],
            );
            expect(controlJournalRows.some((r) => r.tool_name === "workspace_git" && r.execution_class === "read" && r.status === "completed")).toBe(true);
            expect(controlJournalRows.some((r) => r.tool_name === "workspace_git" && r.execution_class === "write" && r.status === "completed")).toBe(true);
            expect(controlJournalRows.some((r) => r.tool_name === "canvas_command" && r.execution_class === "write" && r.status === "completed")).toBe(true);

            // A6. R2-B1: Unwired portal host MUST fail closed with SANDBOX_BINDING_MISSING and never modify disk!
            await expect(
                unwiredMgmt.sessionWorkspaceFiles(dedSessionId, {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("ESCAPED\n").toString("base64"),
                }),
            ).rejects.toMatchObject({ code: "SANDBOX_BINDING_MISSING" });
            expect(fs.readFileSync(path.join(dedRepoDir, "total.txt"), "utf8")).toBe("25\n");

            await expect(
                unwiredMgmt.sessionWorkspaceFiles(dedSessionId, {
                    op: "git",
                    folder: "working",
                    what: "status",
                    operationId: "comp-unwired-git-1",
                }),
            ).rejects.toMatchObject({ code: "SANDBOX_BINDING_MISSING" });

            await expect(
                unwiredMgmt.canvasWorkspace(dedSessionId, 1, {
                    op: "run",
                    command: "ping_sandbox",
                    operationId: "comp-unwired-canvas-1",
                }),
            ).rejects.toMatchObject({ code: "SANDBOX_BINDING_MISSING" });

            // A7. R2-B2: Mistyped read_artifact({ filename: "reprot.md", toFile }) must NOT freeze the session!
            await portal.call("sendMessage", {
                sessionId: dedSessionId,
                prompt: `DED_MISSING_ARTIFACT SID=${dedSessionId}`,
            }, ANA_AUTH);
            const dedTurn2 = await waitForAssistantTurn(dedSessionId, dedSeq);
            dedSeq = dedTurn2.maxSeq;

            const { rows: unknownRows } = await sqlPool.query(
                `SELECT call_id, tool_name, status FROM ${schema}.managed_tool_calls
                  WHERE sandbox_id = $1 AND lifetime_id = $2 AND status = 'unknown'`,
                [dedBind.sandbox_id, dedBind.lifetime_id],
            );
            expect(unknownRows).toEqual([]);
            const { rows: leftLeases } = await sqlPool.query(
                `SELECT * FROM ${schema}.checkout_writer_leases WHERE sandbox_id = $1`,
                [dedBind.sandbox_id],
            );
            expect(leftLeases).toEqual([]);

            // Very next turn succeeds normally (not blocked by CALL_OUTCOME_UNKNOWN).
            await portal.call("sendMessage", { sessionId: dedSessionId, prompt: "DED_AFTER_MISSING" }, ANA_AUTH);
            const afterMissing = await waitForAssistantTurn(dedSessionId, dedSeq);
            expect(String(afterMissing?.content ?? "")).toContain("STILL_HEALTHY_OK");

            // E1: Real SessionManager (agent) and PilotSwarmManagementClient (control) must have
            // sent valid TOOLS_SANDBOX_IDENTIFIER_RE catalog refs (never '@') and digests!
            expect(observedCatalogs.some((c) => c.role === "agent")).toBe(true);
            expect(observedCatalogs.some((c) => c.role === "control")).toBe(true);
            for (const c of observedCatalogs) {
                expect(isValidToolsSandboxIdentifier(c.ref)).toBe(true);
                expect(isValidToolsSandboxIdentifier(c.digest)).toBe(true);
                expect(c.ref.includes("@")).toBe(false);
            }

            // ── B. Worker ({ kind: "null" }) session beside it: same DB queries as main across send, turn, portal ops (B9/R3-M2/R3-M3) & no turnIndex (m-a) ──
            const workerCreated = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "ws", folder: "repo-worker" },
                toolsSandbox: { kind: "null" },
            }, ANA_AUTH);
            const workerSessionId = workerCreated.sessionId;
            await transport.mgmt._catalog.recordEvents(workerSessionId, [{
                eventType: "session.canvas_updated",
                data: { slot: 1, rev: 1, name: "comp-test", workspace: canvasWorkspaceDecl },
            }]);

            // Attach SQL query spy BEFORE sendMessage + turn open + portal save/Git/canvas (do NOT reset after turn!).
            const observedWorkerSql = [];
            const origPoolQuery = pg.Pool.prototype.query;
            const origClientQuery = pg.Client.prototype.query;
            const recordSql = (args) => {
                const text = typeof args[0] === "string" ? args[0] : (args[0]?.text ?? "");
                if (text) observedWorkerSql.push(String(text));
            };
            pg.Pool.prototype.query = function (...args) {
                recordSql(args);
                return origPoolQuery.apply(this, args);
            };
            pg.Client.prototype.query = function (...args) {
                recordSql(args);
                return origClientQuery.apply(this, args);
            };

            try {
                // B1. Worker sendMessage + turn open + tool call (R3-M3: 0 extra binding queries on sendMessage/send!).
                await portal.call("sendMessage", { sessionId: workerSessionId, prompt: "WORKER_PROBE_TOOL" }, ANA_AUTH);
                const wTurn = await waitForAssistantTurn(workerSessionId, 0);
                expect(String(wTurn?.content ?? "")).toContain("WORKER_DONE:");
                expect(workerToolInvocations.length).toBeGreaterThanOrEqual(1);
                expect(workerToolInvocations.every((x) => x.hasTurnIndex === false)).toBe(true);

                // B2. Portal save, portal Git status, and canvas command on the Worker session.
                await portal.call("sessionWorkspaceFiles", {
                    sessionId: workerSessionId,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "total.txt",
                        contentBase64: Buffer.from("99\n").toString("base64"),
                    },
                }, ANA_AUTH);
                await portal.call("sessionWorkspaceFiles", {
                    sessionId: workerSessionId,
                    call: { op: "git", folder: "working", what: "status" },
                }, ANA_AUTH);
                const wCanvas = await portal.call("canvasWorkspace", {
                    sessionId: workerSessionId,
                    slot: 1,
                    call: { op: "run", command: "ping_sandbox" },
                }, ANA_AUTH);
                expect(wCanvas.exitCode).toBe(0);

                // R3-M2 + R3-M3: Across sendMessage + turn open + tool execution + portal save/Git/canvas,
                // ZERO standalone queries may hit `session_sandbox_bindings`, `tools_sandboxes`,
                // `checkout_writer_leases`, or `managed_tool_calls` (only existing joined `cms_get_session*`
                // round-trips from main; Workers run no background cleanup poller, and this test has no
                // Sandbox Manager or Cleanup run).
                const standaloneSandboxQueries = observedWorkerSql.filter((sql) => {
                    const normalized = sql.replace(/\s+/g, " ").trim();
                    if (/tools_sandbox_cleanup/i.test(normalized)) return false;
                    if (/cms_get_session_access|cms_get_session\b|cms_list_sessions\b/i.test(normalized)) return false;
                    return /\b(session_sandbox_bindings|tools_sandboxes|checkout_writer_leases|managed_tool_calls)\b/i.test(normalized);
                });
                expect(standaloneSandboxQueries).toEqual([]);
            } finally {
                pg.Pool.prototype.query = origPoolQuery;
                pg.Client.prototype.query = origClientQuery;
            }
        } finally {
            await sqlPool.end().catch(() => {});
            await unwiredMgmt.stop().catch(() => {});
            await portal.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            for (const [k, v] of Object.entries(savedPortalEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("R2-M6 (PG16 real startup paths): a portal that died during a save holds no folder: Git reads, the next save and the agent's write pass; a live save beside an agent turn keeps its lock and frees it", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-r4-m6-")));
        const repoCrashDir = path.join(tmpRoot, "repo-crash");
        const repoOverlapDir = path.join(tmpRoot, "repo-overlap");
        fs.mkdirSync(repoCrashDir, { recursive: true });
        fs.mkdirSync(repoOverlapDir, { recursive: true });

        for (const dir of [repoCrashDir, repoOverlapDir]) {
            execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Ana"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "ana@example.invalid"], { cwd: dir, stdio: "ignore" });
            fs.writeFileSync(path.join(dir, "total.txt"), "10\n", "utf8");
            execFileSync("git", ["add", "total.txt"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
        }

        const sourceRefByFolder = {
            "repo-crash": "ws:checkout:dedicated:repo-crash",
            "repo-overlap": "ws:checkout:dedicated:repo-overlap",
        };
        const folderDirBySourceRef = {
            "ws:checkout:dedicated:repo-crash": repoCrashDir,
            "ws:checkout:dedicated:repo-overlap": repoOverlapDir,
        };
        const agentCalls = [];
        const controlCalls = [];
        const provider = createCompositionProcessProvider({ folderDirBySourceRef, agentCalls, controlCalls });
        const workspaceProvider = makeRealDiskWorkspaceProvider(tmpRoot, sourceRefByFolder);

        const model = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latestUser = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latestUser.includes("AGENT_WRITE_AFTER_CRASH")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "echo AGENT_AFTER_CRASH_OK >> total.txt && cat total.txt", description: "append" } }] };
                    }
                    return { content: `AGENT_WROTE:${position.toolResults.join("|")}` };
                }
                if (latestUser.includes("AGENT_TURN_OVERLAP")) {
                    return { content: "OVERLAP_TURN_OK" };
                }
                return { content: "INIT_OK" };
            },
        });
        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);

        const savedEnv = {
            PORTAL_WORKSPACE_ROOTS: process.env.PORTAL_WORKSPACE_ROOTS,
            PORTAL_WORKSPACE_REQUIRE_MARKER: process.env.PORTAL_WORKSPACE_REQUIRE_MARKER,
            PORTAL_CANVAS_COMMANDS_RUNNER: process.env.PORTAL_CANVAS_COMMANDS_RUNNER,
            PORTAL_CANVAS_COMMANDS_ALLOW: process.env.PORTAL_CANVAS_COMMANDS_ALLOW,
        };
        process.env.PORTAL_WORKSPACE_ROOTS = `ws=${tmpRoot}`;
        process.env.PORTAL_WORKSPACE_REQUIRE_MARKER = "0";
        process.env.PORTAL_CANVAS_COMMANDS_RUNNER = "local";
        process.env.PORTAL_CANVAS_COMMANDS_ALLOW = "git,echo";

        const worker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "r4-m6-worker",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
            toolsSandboxProviders: [provider],
        });
        await worker.start();

        const portal1 = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider,
            toolsSandboxProviders: [provider],
        });
        await portal1.start();

        let portal2 = null;
        const sqlPool = new pg.Pool({ connectionString: env.store });
        const schema = `"${env.cmsSchema}"`;

        const waitForAssistantTurn = async (mgmt, sessionId, afterSeq = 0, timeoutMs = 60_000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const events = await mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const assistant = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const sess = await mgmt.getSession(sessionId);
                const st = sess?.status ?? sess?.state;
                if (assistant && (st === "idle" || st === "completed")) {
                    const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                    return { content: String(assistant.data?.content ?? ""), maxSeq };
                }
                if (st === "failed" || st === "error") {
                    return { failed: true, error: String(sess?.error ?? sess?.lastError ?? "unknown") };
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        try {
            // ── Part 1: Kill P1 between reserve and release, then save through P2 ──
            const created = await portal1.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "ws", folder: "repo-crash" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            const crashSid = created.sessionId;
            await portal1.call("sendMessage", { sessionId: crashSid, prompt: "INIT" }, ANA_AUTH);
            const initTurn = await waitForAssistantTurn(portal1.transport.mgmt, crashSid, 0);
            let seq = initTurn.maxSeq;

            // On a stopped sandbox, Git status answers computeStopped with 0 acquires (ST-M1).
            const stoppedStatus = await portal1.call("sessionWorkspaceFiles", {
                sessionId: crashSid,
                call: { op: "git", folder: "working", what: "status", operationId: "p1-git-status-stopped" },
            }, ANA_AUTH);
            expect(stoppedStatus).toMatchObject({ repo: true, computeStopped: true });
            expect(controlCalls).toHaveLength(0);

            // Wake compute via explicit Git write so P1 becomes the control owner, then check Git status!
            await portal1.call("sessionWorkspaceFiles", {
                sessionId: crashSid,
                call: { op: "git", folder: "working", what: "checkout", branch: "main", operationId: "p1-git-wake-1" },
            }, ANA_AUTH);
            const p1Status = await portal1.call("sessionWorkspaceFiles", {
                sessionId: crashSid,
                call: { op: "git", folder: "working", what: "status", operationId: "p1-git-status-1" },
            }, ANA_AUTH);
            expect(p1Status.repo).toBe(true);

            const { rows: [p1Bind] } = await sqlPool.query(
                `SELECT s.lifetime_id, b.sandbox_id, b.control_owner_id
                   FROM ${schema}.sessions s
                   JOIN ${schema}.session_sandbox_bindings b
                     ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
                  WHERE s.session_id = $1`,
                [crashSid],
            );
            expect(p1Bind.control_owner_id).toBeTruthy();

            // Simulate P1 crashing (SIGKILL) between reserving the portal file-write lease and releasing it:
            // reserve via real PG lease store under P1's actual control_owner_id.
            await portal1.transport.mgmt._catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["chk:ded:repo-crash"],
                sandboxId: p1Bind.sandbox_id,
                sessionId: crashSid,
                lifetimeId: p1Bind.lifetime_id,
                role: "control",
                holderId: `${p1Bind.control_owner_id}|ctrl:0:p1-crashed-save`,
                callId: "ctrl:0:p1-crashed-save",
                leaseEpoch: 1,
            });
            // Longer ago than a file operation can take (45 s).
            await sqlPool.query(`UPDATE ${schema}.checkout_writer_leases SET updated_at = now() - interval '46 seconds'`);

            // Start real PortalRuntime P2 with its own fresh owner id!
            portal2 = new PortalRuntime({
                mode: "remote",
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
                workspaceProvider,
                toolsSandboxProviders: [provider],
            });
            await portal2.start();

            // 1a. Git status from P2 succeeds: P1 has the channel, but no command of it is open.
            const p2Status = await portal2.call("sessionWorkspaceFiles", {
                sessionId: crashSid,
                call: { op: "git", folder: "working", what: "status", operationId: "p2-git-status-1" },
            }, ANA_AUTH);
            expect(p2Status.repo).toBe(true);

            // 1b. The lock is older than a write can take, so it ends with the next write. Nobody confirms anything.
            await portal2.call("sessionWorkspaceFiles", {
                sessionId: crashSid,
                call: {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("P2_SAVED\n", "utf8").toString("base64"),
                    operationId: "p2-save-1",
                },
            }, ANA_AUTH);
            expect(fs.readFileSync(path.join(repoCrashDir, "total.txt"), "utf8")).toBe("P2_SAVED\n");
            const { rows: leasesAfterSave } = await sqlPool.query(
                `SELECT * FROM ${schema}.checkout_writer_leases WHERE checkout_ref = 'chk:ded:repo-crash'`,
            );
            expect(leasesAfterSave).toEqual([]);

            await portal2.call("sendMessage", { sessionId: crashSid, prompt: "AGENT_WRITE_AFTER_CRASH" }, ANA_AUTH);
            const agentTurn = await waitForAssistantTurn(portal2.transport.mgmt, crashSid, seq);
            expect(String(agentTurn.content)).toContain("AGENT_AFTER_CRASH_OK");

            // ── Part 2 (Inverse): Live portal save (NOT control owner) overlapping an agent turn start releases normally ──
            const ovCreated = await portal2.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "ws", folder: "repo-overlap" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            const ovSid = ovCreated.sessionId;
            await portal2.call("sendMessage", { sessionId: ovSid, prompt: "INIT" }, ANA_AUTH);
            const ovInit = await waitForAssistantTurn(portal2.transport.mgmt, ovSid, 0);
            const ovSeq = ovInit.maxSeq;

            // Note: controlOwnerId is NULL on ovSid (P2 is NOT the control owner yet).
            // Reserve a live P2 portal save lease and run an overlapping agent turn!
            const { rows: [ovBind] } = await sqlPool.query(
                `SELECT s.lifetime_id, b.sandbox_id, b.control_owner_id
                   FROM ${schema}.sessions s
                   JOIN ${schema}.session_sandbox_bindings b
                     ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
                  WHERE s.session_id = $1`,
                [ovSid],
            );
            expect(ovBind.control_owner_id).toBeNull();
            const p2OwnerId = portal2.transport.mgmt._getToolsSandboxPortalOwnerId?.();
            expect(p2OwnerId).toBeTruthy();

            const liveHolder = {
                sandboxId: ovBind.sandbox_id,
                sessionId: ovSid,
                lifetimeId: ovBind.lifetime_id,
                role: "control",
                holderId: `${p2OwnerId}|ctrl:0:live-overlap`,
                callId: "ctrl:0:live-overlap",
                leaseEpoch: 1,
            };
            await portal2.transport.mgmt._catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["chk:ded:repo-overlap"],
                ...liveHolder,
            });

            // Overlapping agent turn starts while P2's live save holds the lease!
            await portal2.call("sendMessage", { sessionId: ovSid, prompt: "AGENT_TURN_OVERLAP" }, ANA_AUTH);
            const ovTurn = await waitForAssistantTurn(portal2.transport.mgmt, ovSid, ovSeq);
            expect(String(ovTurn.content)).toContain("OVERLAP_TURN_OK");

            // Live P2's lease must STILL be there and release cleanly on portal_write_finished!
            const { rows: [ovLease] } = await sqlPool.query(
                `SELECT lease_state FROM ${schema}.checkout_writer_leases WHERE checkout_ref = 'chk:ded:repo-overlap'`,
            );
            expect(ovLease?.lease_state).toBe("active");
            const releasedCount = await portal2.transport.mgmt._catalog.releaseCheckoutWriterLeasesForCall({
                checkoutRefs: ["chk:ded:repo-overlap"],
                ...liveHolder,
                proof: "portal_write_finished",
            });
            expect(releasedCount).toBe(1);
        } finally {
            await sqlPool.end().catch(() => {});
            await portal2?.stop().catch(() => {});
            await portal1.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("R5-M1 (PG16 real startup paths): a save that runs keeps the folder locked for the next save; a save that stalled too long loses it, and never overwrites the agent's edit", async () => {
        const env = getEnv();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-r5-m1-"));
        const repoDir = path.join(tmpRoot, "repo-r5");
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, ".pilotswarm-export"), "ok\n", "utf8");
        fs.writeFileSync(path.join(repoDir, "total.txt"), "v0\n", "utf8");

        const folderDirBySourceRef = new Map([["src:repo-r5", repoDir]]);
        const sourceRefByFolder = new Map([["repo-r5", { sourceRef: "src:repo-r5", checkoutRef: "chk:ded:repo-r5" }]]);
        const agentCalls = [];
        const controlCalls = [];
        const provider = createCompositionProcessProvider({ folderDirBySourceRef, agentCalls, controlCalls });
        const workspaceProvider = makeRealDiskWorkspaceProvider(tmpRoot, sourceRefByFolder);

        const model = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latestUser = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latestUser.includes("AGENT_EDIT_TOTAL")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: `printf 'agent-authoritative-edit' > ${JSON.stringify(path.join(repoDir, "total.txt"))} && echo AGENT_EDITED_TOTAL`,
                                    description: "edit total.txt",
                                },
                            }],
                        };
                    }
                    return { content: `AGENT_EDIT_DONE:${position.toolResults.join("|")}` };
                }
                return { content: "TURN_ACK_OK" };
            },
        });
        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);

        const savedEnv = {
            PORTAL_WORKSPACE_ROOTS: process.env.PORTAL_WORKSPACE_ROOTS,
            PORTAL_WORKSPACE_REQUIRE_MARKER: process.env.PORTAL_WORKSPACE_REQUIRE_MARKER,
        };
        process.env.PORTAL_WORKSPACE_ROOTS = `ws=${tmpRoot}`;
        process.env.PORTAL_WORKSPACE_REQUIRE_MARKER = "0";

        const worker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "r5-m1-worker",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
            toolsSandboxProviders: [provider],
        });
        await worker.start();

        const portal1 = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider,
            toolsSandboxProviders: [provider],
        });
        await portal1.start();

        const portal2 = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider,
            toolsSandboxProviders: [provider],
        });
        await portal2.start();

        const sqlPool = new pg.Pool({ connectionString: env.store });
        const schema = `"${env.cmsSchema}"`;

        const waitForAssistantTurn = async (mgmt, sessionId, afterSeq = 0, timeoutMs = 60_000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const events = await mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const assistant = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const sess = await mgmt.getSession(sessionId);
                const st = sess?.status ?? sess?.state;
                if (assistant && (st === "idle" || st === "completed")) {
                    const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                    return { content: String(assistant.data?.content ?? ""), maxSeq };
                }
                if (st === "failed" || st === "error") {
                    return { failed: true, error: String(sess?.error ?? sess?.lastError ?? "unknown") };
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        try {
            const created = await portal1.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "ws", folder: "repo-r5" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            const sid = created.sessionId;
            await portal1.call("sendMessage", { sessionId: sid, prompt: "WARMUP" }, ANA_AUTH);
            const warmupTurn = await waitForAssistantTurn(portal1.transport.mgmt, sid, 0);
            let seq = warmupTurn.maxSeq;

            const { rows: [bind] } = await sqlPool.query(
                `SELECT sandbox_id, lifetime_id FROM ${schema}.session_sandbox_bindings WHERE session_id = $1`,
                [sid],
            );
            const p1OwnerId = portal1.transport.mgmt._getToolsSandboxPortalOwnerId();
            const catalog = portal1.transport.mgmt._catalog;

            // ── Part A: another save while P1's save runs. ────────
            const liveCallId = "ctrl:0:r5-live-save";
            const liveHolder = {
                sandboxId: bind.sandbox_id,
                sessionId: sid,
                lifetimeId: bind.lifetime_id,
                role: "control",
                holderId: `${p1OwnerId}|${liveCallId}`,
                callId: liveCallId,
                leaseEpoch: 1,
            };
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["chk:ded:repo-r5"],
                ...liveHolder,
            });

            await expect(portal2.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("second save", "utf8").toString("base64"),
                    operationId: "r5-second-save",
                },
            }, ANA_AUTH)).rejects.toMatchObject({ code: "WORKSPACE_BUSY", retryable: true, message: expect.stringContaining("An earlier save in this folder still runs. Try again when it has ended.") });

            const { rows: liveRows } = await sqlPool.query(
                `SELECT checkout_ref, lease_state, holder_id FROM ${schema}.checkout_writer_leases
                  WHERE sandbox_id = $1 AND lifetime_id = $2`,
                [bind.sandbox_id, bind.lifetime_id],
            );
            expect(liveRows.length).toBe(1);
            expect(liveRows[0].holder_id).toBe(liveHolder.holderId);

            await catalog.releaseCheckoutWriterLeasesForCall({ checkoutRefs: ["chk:ded:repo-r5"], ...liveHolder, proof: "portal_write_finished" });

            // ── Part B (R5-M1(b)): Exact parent repro over real PG16 ─────────────────────────
            let reachedFence;
            const reachedFencePromise = new Promise((resolve) => { reachedFence = resolve; });
            let releaseFence;
            const releaseFencePromise = new Promise((resolve) => { releaseFence = resolve; });

            const realStore = catalog.asCheckoutWriterLeaseStore();
            const pausedStore = {
                reserve: (req) => realStore.reserve(req),
                release: (req) => realStore.release(req),
                list: (checkoutRefs) => realStore.list(checkoutRefs),
                async transition(req) {
                    reachedFence();
                    await releaseFencePromise;
                    return realStore.transition(req);
                },
            };

            const p1SavePromise = runCoordinatedPortalFileCall({
                store: pausedStore,
                workspace: {
                    revision: "wrev-r5",
                    workingFolder: "working",
                    folders: [{
                        name: "working",
                        mountPath: "/work",
                        access: "read_write",
                        checkoutRef: "chk:ded:repo-r5",
                        kind: "working_folder",
                    }],
                },
                holder: {
                    sandboxId: bind.sandbox_id,
                    sessionId: sid,
                    lifetimeId: bind.lifetime_id,
                    role: "control",
                    holderId: `${p1OwnerId}|ctrl:0:r5-stalled-save`,
                    callId: "ctrl:0:r5-stalled-save",
                    leaseEpoch: 1,
                },
                filesConfig: { roots: { ws: tmpRoot }, requireMarker: false, timeoutMs: 30_000 },
                resolveFolder: () => ({ base: repoDir, rootPath: tmpRoot }),
                call: {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("p1-stalled-clobber", "utf8").toString("base64"),
                },
                bindingKind: "dedicated",
            });

            await reachedFencePromise;
            const tmpFilesWhileStalled = fs.readdirSync(repoDir).filter((n) => n.includes(".ps-") && n.endsWith(".tmp"));
            expect(tmpFilesWhileStalled.length).toBe(1);

            // P1 stands still. Its lock ends only when it is older than a file operation can take (45 s).
            const lockIsOld = (seconds) => sqlPool.query(`UPDATE ${schema}.checkout_writer_leases SET updated_at = now() - make_interval(secs => $1)`, [seconds]);
            await lockIsOld(40);
            await expect(portal2.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "write", folder: "working", path: "total.txt", contentBase64: Buffer.from("too early").toString("base64"), operationId: "r5-too-early" },
            }, ANA_AUTH)).rejects.toMatchObject({ code: "WORKSPACE_BUSY", retryable: true });
            await lockIsOld(46);

            // Agent writes authoritative edit to total.txt inside the Dedicated sandbox.
            await portal2.call("sendMessage", { sessionId: sid, prompt: "AGENT_EDIT_TOTAL" }, ANA_AUTH);
            // Wait until the new turn produces an assistant message after `seq`.
            let editTurn = null;
            const editDeadline = Date.now() + 60_000;
            while (Date.now() < editDeadline) {
                const events = await portal2.transport.mgmt.getSessionEvents(sid, seq, 200);
                const assistant = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const sess = await portal2.transport.mgmt.getSession(sid);
                const st = sess?.status ?? sess?.state;
                if (assistant && (st === "idle" || st === "completed")) {
                    editTurn = { content: String(assistant.data?.content ?? "") };
                    break;
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(editTurn).not.toBeNull();
            expect(String(editTurn.content)).toContain("AGENT_EDITED_TOTAL");
            expect(fs.readFileSync(path.join(repoDir, "total.txt"), "utf8")).toBe("agent-authoritative-edit");

            // P1 unblocks from its stall and executes the commit fence immediately before renameSync!
            releaseFence();
            await expect(p1SavePromise).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });

            // Agent's edit MUST survive untouched, and P1's temp file MUST be deleted!
            expect(fs.readFileSync(path.join(repoDir, "total.txt"), "utf8")).toBe("agent-authoritative-edit");
            const remainingTmp = fs.readdirSync(repoDir).filter((n) => n.includes(".ps-") && n.endsWith(".tmp"));
            expect(remainingTmp).toEqual([]);
        } finally {
            await sqlPool.end().catch(() => {});
            await portal2.stop().catch(() => {});
            await portal1.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }, TIMEOUT);

    it("R6-M1 (PG16 real startup paths): a save or an artifact that failed frees the folder at once; one that got no answer keeps it until its writer has ended", async () => {
        const env = getEnv();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-r6-m1-"));
        const repoDir = path.join(tmpRoot, "repo-r6");
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, ".pilotswarm-export"), "ok\n", "utf8");
        fs.writeFileSync(path.join(repoDir, "total.txt"), "v0\n", "utf8");

        const folderDirBySourceRef = new Map([["src:repo-r6", repoDir]]);
        const sourceRefByFolder = new Map([["repo-r6", { sourceRef: "src:repo-r6", checkoutRef: "chk:ded:repo-r6" }]]);
        const agentCalls = [];
        const controlCalls = [];
        const provider = createCompositionProcessProvider({ folderDirBySourceRef, agentCalls, controlCalls });
        const workspaceProvider = makeRealDiskWorkspaceProvider(tmpRoot, sourceRefByFolder);

        const model = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latestUser = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latestUser.includes("AGENT_WRITE_AFTER_ENOSPC")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: `printf 'agent-after-enospc-ok' > ${JSON.stringify(path.join(repoDir, "total.txt"))} && echo AGENT_R6_WRITE_OK`,
                                    description: "write after ENOSPC",
                                },
                            }],
                        };
                    }
                    return { content: `AGENT_R6_DONE:${position.toolResults.join("|")}` };
                }
                return { content: "R6_OK" };
            },
        });
        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);

        const savedEnv = {
            PORTAL_WORKSPACE_ROOTS: process.env.PORTAL_WORKSPACE_ROOTS,
            PORTAL_WORKSPACE_REQUIRE_MARKER: process.env.PORTAL_WORKSPACE_REQUIRE_MARKER,
        };
        process.env.PORTAL_WORKSPACE_ROOTS = `ws=${tmpRoot}`;
        process.env.PORTAL_WORKSPACE_REQUIRE_MARKER = "0";

        const worker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "r6-m1-worker",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
            toolsSandboxProviders: [provider],
        });
        await worker.start();

        const portal1 = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider,
            toolsSandboxProviders: [provider],
        });
        await portal1.start();

        const sqlPool = new pg.Pool({ connectionString: env.store });
        const schema = `"${env.cmsSchema}"`;

        const waitForAssistantTurn = async (mgmt, sessionId, afterSeq = 0, timeoutMs = 60_000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const events = await mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const assistant = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const sess = await mgmt.getSession(sessionId);
                const st = sess?.status ?? sess?.state;
                if (assistant && (st === "idle" || st === "completed")) {
                    const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                    return { content: String(assistant.data?.content ?? ""), maxSeq };
                }
                if (st === "failed" || st === "error") {
                    const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                    return { failed: true, error: String(sess?.error ?? sess?.lastError ?? "unknown"), maxSeq };
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        const wsDesc = {
            revision: "wrev-r6",
            workingFolder: "working",
            folders: [{
                name: "working",
                mountPath: "/work",
                access: "read_write",
                checkoutRef: "chk:ded:repo-r6",
                kind: "working_folder",
            }],
        };

        try {
            const created = await portal1.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "ws", folder: "repo-r6" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            const sid = created.sessionId;
            await portal1.call("sendMessage", { sessionId: sid, prompt: "WARMUP" }, ANA_AUTH);
            const warmup = await waitForAssistantTurn(portal1.transport.mgmt, sid, 0);
            let seq = warmup.maxSeq;

            const { rows: [bind] } = await sqlPool.query(
                `SELECT sandbox_id, lifetime_id FROM ${schema}.session_sandbox_bindings WHERE session_id = $1`,
                [sid],
            );
            const catalog = portal1.transport.mgmt._catalog;
            const p1OwnerId = portal1.transport.mgmt._getToolsSandboxPortalOwnerId();
            const pgLeaseStore = catalog.asCheckoutWriterLeaseStore();

            // ── Case (1): Live portal save fails ENOSPC: the folder is free at once ──
            await expect(withCheckoutWriterReservation({
                store: pgLeaseStore,
                workspace: wsDesc,
                operation: { kind: "portal_file_write", folder: "working" },
                holder: {
                    sandboxId: bind.sandbox_id,
                    sessionId: sid,
                    lifetimeId: bind.lifetime_id,
                    role: "control",
                    holderId: `${p1OwnerId}|ctrl:0:r6-enospc`,
                    callId: "ctrl:0:r6-enospc",
                    leaseEpoch: 1,
                },
                localFileOp: true,
                run: async () => {
                    const err = new Error("ENOSPC: no space left on device");
                    err.code = "WORKSPACE_FILES_IO";
                    err.writerEndedConfirmed = true;
                    throw err;
                },
            })).rejects.toMatchObject({ code: "WORKSPACE_FILES_IO" });

            // Next portal save AND an agent write both pass!
            await portal1.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("portal-after-enospc", "utf8").toString("base64"),
                    operationId: "r6-save-after-ack",
                },
            }, ANA_AUTH);
            expect(fs.readFileSync(path.join(repoDir, "total.txt"), "utf8")).toBe("portal-after-enospc");

            await portal1.call("sendMessage", { sessionId: sid, prompt: "AGENT_WRITE_AFTER_ENOSPC" }, ANA_AUTH);
            const agentTurn = await waitForAssistantTurn(portal1.transport.mgmt, sid, seq);
            seq = agentTurn.maxSeq;
            expect(String(agentTurn.content)).toContain("AGENT_R6_WRITE_OK");
            expect(fs.readFileSync(path.join(repoDir, "total.txt"), "utf8")).toBe("agent-after-enospc-ok");

            // ── Case (2): Live worker managed read_artifact(toFile) fails ENOSPC: the folder is free at once ──
            const artTools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        return {
                            filename: "r6.txt",
                            contentType: "text/plain",
                            sizeBytes: 4,
                            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                            body: Buffer.from("data", "utf8"),
                        };
                    },
                },
            });
            const readArtTool = artTools.find((t) => t.name === "read_artifact");
            const artRaw = await readArtTool.handler(
                { sessionId: sid, filename: "r6.txt", toFile: path.join(repoDir, "r6.txt") },
                {
                    durableSessionId: sid,
                    toolCallId: "tc-r6-art-enospc",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { working: repoDir },
                        workspace: wsDesc,
                        writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                        holder: {
                            sandboxId: bind.sandbox_id,
                            sessionId: sid,
                            lifetimeId: bind.lifetime_id,
                            role: "control",
                            ownerId: "r6-m1-worker",
                            leaseEpoch: 1,
                        },
                        async writeFile() {
                            const err = new Error("ENOSPC: no space left on device");
                            err.code = "ENOSPC";
                            throw err;
                        },
                    },
                },
            );
            const artParsed = typeof artRaw === "string" ? JSON.parse(artRaw) : artRaw;
            expect(artParsed?.error).toBeTruthy();

            const { rows: leasesAfterArtifact } = await sqlPool.query(
                `SELECT * FROM ${schema}.checkout_writer_leases WHERE checkout_ref = 'chk:ded:repo-r6'`,
            );
            expect(leasesAfterArtifact).toEqual([]);

            // ── Case (3): no answer in time, and the writer still runs: the folder is locked until the writer has ended. ──
            const liveChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
            const liveChildExit = new Promise((resolve) => {
                liveChild.once("exit", () => resolve());
                liveChild.once("close", () => resolve());
            });
            try {
                await expect(withCheckoutWriterReservation({
                    store: pgLeaseStore,
                    workspace: wsDesc,
                    operation: { kind: "portal_file_write", folder: "working" },
                    holder: {
                        sandboxId: bind.sandbox_id,
                        sessionId: sid,
                        lifetimeId: bind.lifetime_id,
                        role: "control",
                        holderId: `${p1OwnerId}|ctrl:0:r6-child-timeout`,
                        callId: "ctrl:0:r6-child-timeout",
                        leaseEpoch: 1,
                    },
                    localFileOp: true,
                    run: async () => {
                        const err = new Error("the folder did not answer within 1 s");
                        err.code = "WORKSPACE_FILES_TIMEOUT";
                        err.writerEndedConfirmed = false;
                        err.waitForChildExit = liveChildExit;
                        throw err;
                    },
                })).rejects.toMatchObject({ code: "WORKSPACE_FILES_TIMEOUT" });

                await expect(portal1.call("sessionWorkspaceFiles", {
                    sessionId: sid,
                    call: { op: "write", folder: "working", path: "total.txt", contentBase64: Buffer.from("too early").toString("base64"), operationId: "r6-too-early" },
                }, ANA_AUTH)).rejects.toMatchObject({ code: "WORKSPACE_BUSY", retryable: true });

                liveChild.kill("SIGKILL");
                await liveChildExit;
                await expect.poll(async () => (await sqlPool.query(
                    `SELECT 1 FROM ${schema}.checkout_writer_leases WHERE checkout_ref = 'chk:ded:repo-r6'`,
                )).rows.length, { timeout: 5_000 }).toBe(0);
            } finally {
                try { liveChild.kill("SIGKILL"); } catch {}
            }
        } finally {
            await sqlPool.end().catch(() => {});
            await portal1.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }, TIMEOUT);

    it("Formal Traps 2, 4 and 5 (PG16 real startup paths): a dead worker's artifact write holds no folder; a save makes its lock young when it looks at it; an artifact whose lock was taken over writes nothing", async () => {
        const env = getEnv();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-traps-"));
        const repoDir = path.join(tmpRoot, "repo-traps");
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, ".pilotswarm-export"), "ok\n", "utf8");
        fs.writeFileSync(path.join(repoDir, "total.txt"), "v0\n", "utf8");

        const folderDirBySourceRef = new Map([["src:repo-traps", repoDir]]);
        const sourceRefByFolder = new Map([["repo-traps", { sourceRef: "src:repo-traps", checkoutRef: "chk:ded:repo-traps" }]]);
        const agentCalls = [];
        const controlCalls = [];
        const provider = createCompositionProcessProvider({ folderDirBySourceRef, agentCalls, controlCalls });
        const workspaceProvider = makeRealDiskWorkspaceProvider(tmpRoot, sourceRefByFolder);

        const model = await startScriptedModel({
            respond: () => ({ content: "TRAPS_OK" }),
        });
        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);

        const savedEnv = {
            PORTAL_WORKSPACE_ROOTS: process.env.PORTAL_WORKSPACE_ROOTS,
            PORTAL_WORKSPACE_REQUIRE_MARKER: process.env.PORTAL_WORKSPACE_REQUIRE_MARKER,
        };
        process.env.PORTAL_WORKSPACE_ROOTS = `ws=${tmpRoot}`;
        process.env.PORTAL_WORKSPACE_REQUIRE_MARKER = "0";

        const worker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "traps-worker",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
            toolsSandboxProviders: [provider],
        });
        await worker.start();

        const portal1 = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider,
            toolsSandboxProviders: [provider],
        });
        await portal1.start();

        const portal2 = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider,
            toolsSandboxProviders: [provider],
        });
        await portal2.start();

        const sqlPool = new pg.Pool({ connectionString: env.store });
        const schema = `"${env.cmsSchema}"`;

        const waitForAssistantTurn = async (mgmt, sessionId, afterSeq = 0, timeoutMs = 60_000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const events = await mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const assistant = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const sess = await mgmt.getSession(sessionId);
                const st = sess?.status ?? sess?.state;
                if (assistant && (st === "idle" || st === "completed")) {
                    return { content: String(assistant.data?.content ?? "") };
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        try {
            const created = await portal1.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "ws", folder: "repo-traps" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            const sid = created.sessionId;
            await portal1.call("sendMessage", { sessionId: sid, prompt: "WARMUP" }, ANA_AUTH);
            await waitForAssistantTurn(portal1.transport.mgmt, sid, 0);

            const { rows: [bind] } = await sqlPool.query(
                `SELECT sandbox_id, lifetime_id FROM ${schema}.session_sandbox_bindings WHERE session_id = $1`,
                [sid],
            );
            const catalog = portal1.transport.mgmt._catalog;

            // ── Trap-2: a save meets the lock of a worker that died during an artifact write. ──
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["chk:ded:repo-traps"],
                sandboxId: bind.sandbox_id,
                sessionId: sid,
                lifetimeId: bind.lifetime_id,
                role: "agent",
                holderId: "dead-worker-art|art:crashed-worker:1:1234",
                callId: "art:crashed-worker",
                leaseEpoch: 1,
            });
            await sqlPool.query(`UPDATE ${schema}.checkout_writer_leases SET updated_at = now() - interval '46 seconds'`);
            await portal2.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: {
                    op: "write",
                    folder: "working",
                    path: "total.txt",
                    contentBase64: Buffer.from("after-dead-artifact", "utf8").toString("base64"),
                    operationId: "trap2-save-after-dead-art",
                },
            }, ANA_AUTH);
            expect(fs.readFileSync(path.join(repoDir, "total.txt"), "utf8")).toBe("after-dead-artifact");

            // ── Trap-5: Artifact write symmetry on real PG16 ──
            const wsDesc = {
                revision: "wrev-traps",
                workingFolder: "working",
                folders: [{
                    name: "working",
                    mountPath: "/work",
                    access: "read_write",
                    checkoutRef: "chk:ded:repo-traps",
                    kind: "working_folder",
                }],
            };
            const artTools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("trap5-art-data", "utf8");
                        return {
                            filename: "t5.txt",
                            contentType: "text/plain",
                            sizeBytes: body.length,
                            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                            body,
                        };
                    },
                },
            });
            const readArtTool = artTools.find((t) => t.name === "read_artifact");
            const cmsAuth = createCmsToolsSandboxAuthorityStore(catalog);
            const cmsJournal = createCmsManagedToolCallJournalStore(catalog);
            const cmsLeases = createCmsCheckoutWriterLeaseStore(catalog);

            // 5(a): the disk is full: the folder is free at once.
            await readArtTool.handler(
                { sessionId: sid, filename: "t5.txt", toFile: path.join(repoDir, "t5-fail.txt") },
                {
                    durableSessionId: sid,
                    toolCallId: "tc-trap5-pg-enospc",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { working: repoDir },
                        workspace: wsDesc,
                        writerLeases: cmsLeases,
                        journal: cmsJournal,
                        authority: cmsAuth,
                        holder: {
                            sandboxId: bind.sandbox_id,
                            sessionId: sid,
                            lifetimeId: bind.lifetime_id,
                            role: "agent",
                            ownerId: "traps-worker",
                            leaseEpoch: 1,
                        },
                        async writeFile() {
                            const err = new Error("ENOSPC");
                            err.code = "ENOSPC";
                            throw err;
                        },
                    },
                },
            );
            const lockOf = async () => (await sqlPool.query(
                `SELECT holder_id FROM ${schema}.checkout_writer_leases WHERE checkout_ref = 'chk:ded:repo-traps'`,
            )).rows.map((row) => row.holder_id);
            expect(await lockOf()).toEqual([]);

            // 5(b): another writer took the lock over before the commit: the artifact writes nothing, and the lock of the other stays.
            let pgReservedHolder = null;
            const spyPgLeases = {
                async reserve(req) {
                    pgReservedHolder = req.holder;
                    return cmsLeases.reserve(req);
                },
                release: (req) => cmsLeases.release(req),
                list: (f) => cmsLeases.list(f),
                async transition(req) {
                    await cmsLeases.release({ checkoutRefs: ["chk:ded:repo-traps"], holder: pgReservedHolder, proof: "call_exited" });
                    await sqlPool.query(
                        `INSERT INTO ${schema}.checkout_writer_leases
                            (checkout_ref, sandbox_id, session_id, lifetime_id, role, holder_id, call_id, lease_state)
                         VALUES ('chk:ded:repo-traps', $1, $2, $3, 'agent', 'the-other-writer', 'other-call', 'active')`,
                        [bind.sandbox_id, sid, bind.lifetime_id],
                    );
                    return cmsLeases.transition(req);
                },
            };
            const resArtOk = JSON.parse(await readArtTool.handler(
                { sessionId: sid, filename: "t5.txt", toFile: path.join(repoDir, "t5-ok.txt") },
                {
                    durableSessionId: sid,
                    toolCallId: "tc-trap5-pg-transient",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { working: repoDir },
                        workspace: wsDesc,
                        writerLeases: spyPgLeases,
                        journal: cmsJournal,
                        authority: cmsAuth,
                        holder: {
                            sandboxId: bind.sandbox_id,
                            sessionId: sid,
                            lifetimeId: bind.lifetime_id,
                            role: "control",
                            ownerId: "traps-worker",
                        },
                    },
                },
            ));
            expect(resArtOk.error).toBe("WORKSPACE_BUSY");
            expect(fs.existsSync(path.join(repoDir, "t5-ok.txt"))).toBe(false);
            expect(await lockOf()).toEqual(["the-other-writer"]);
        } finally {
            await sqlPool.end().catch(() => {});
            await portal2.stop().catch(() => {});
            await portal1.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }, TIMEOUT);

    it("Final Review M2 and M8 (PG16 real startup paths): Worker-only stamp with releaseSandbox workspace provider issues ZERO cleanup queries (with non-vacuity managed check + idle backoff); a call that starts while its session is deleted never deadlocks", async () => {
        const env = getEnv();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-m2m3-"));
        const repoDir = path.join(tmpRoot, "repo-m2m3");
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, ".pilotswarm-export"), "ok\n", "utf8");

        const folderDirBySourceRef = new Map([["src:repo-m2m3", repoDir]]);
        const sourceRefByFolder = new Map([["repo-m2m3", { sourceRef: "src:repo-m2m3", checkoutRef: "chk:ded:repo-m2m3" }]]);
        const provider = createCompositionProcessProvider({ folderDirBySourceRef, agentCalls: [], controlCalls: [] });
        // WorkspaceProvider WITH releaseSandbox (mirrors shipped examples/repo-workspaces/provider.mjs).
        const baseWp = makeRealDiskWorkspaceProvider(tmpRoot, sourceRefByFolder);
        const releaseCapableWp = {
            ...baseWp,
            async releaseSandbox() {
                return { released: true };
            },
        };

        const model = await startScriptedModel({
            respond: () => ({ content: "M2M3_TURN_OK" }),
        });
        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
        const sqlPool = new pg.Pool({ connectionString: env.store });
        const schema = `"${env.cmsSchema}"`;

        const spyCleanupSqlOnPool = (pool, bucket, opts = {}) => {
            const origQuery = pool.query.bind(pool);
            const origConnect = pool.connect.bind(pool);
            const inspect = (args) => {
                const sql = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
                if (!sql.includes("tools_sandbox_cleanup")) return;
                if (opts.claimOnly && !/UPDATE\s+[^]*tools_sandbox_cleanup/i.test(sql)) return;
                bucket.push(Date.now());
            };
            pool.query = (...args) => {
                inspect(args);
                return origQuery(...args);
            };
            pool.connect = async (...args) => {
                const client = await origConnect(...args);
                if (client && typeof client.query === "function" && !client.__psCleanupSpy) {
                    const cOrig = client.query.bind(client);
                    client.__psCleanupSpy = true;
                    client.query = (...cArgs) => {
                        inspect(cArgs);
                        return cOrig(...cArgs);
                    };
                }
                return client;
            };
            return () => {
                pool.query = origQuery;
                pool.connect = origConnect;
            };
        };

        // ── M2 Part 1: Worker-only stamp (no managed ToolsSandboxProvider) WITH releaseSandbox workspace provider -> ZERO cleanup queries! ──
        const workerOnly = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "m2-worker-only",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider: releaseCapableWp,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
        });
        const workerOnlyCleanupSql = [];
        let restoreWorkerOnlySpy = null;
        workerOnly.setWorkspaceProvider(releaseCapableWp);
        await workerOnly.start();
        try {
            restoreWorkerOnlySpy = spyCleanupSqlOnPool(workerOnly._catalog.pool, workerOnlyCleanupSql);
            await new Promise((r) => setTimeout(r, 400));
            const { rows: smSessions } = await sqlPool.query(
                `SELECT session_id FROM ${schema}.sessions WHERE agent_id = 'sandbox-manager' AND deleted_at IS NULL`,
            );
            expect(smSessions).toEqual([]);
            const { rows: cleanupRuns } = await sqlPool.query(
                `SELECT r.run_id
                   FROM ${schema}.workflow_runs r
                   JOIN ${schema}.workflow_revisions rev
                     ON rev.workflow_session_id = r.workflow_session_id AND rev.revision = r.revision
                  WHERE to_jsonb(r)->>'system_ref' = 'pilotswarm/tools-sandbox-cleanup'
                     OR rev.name IN ('tools-sandbox-cleanup', 'pilotswarm/tools-sandbox-cleanup')`,
            );
            expect(cleanupRuns).toEqual([]);
            expect(workerOnlyCleanupSql.length).toBe(0);
        } finally {
            restoreWorkerOnlySpy?.();
            await workerOnly.stop().catch(() => {});
        }

        // ── M2 Part 2 (Non-vacuity + idle backoff): Worker WITH local managed provider DOES poll cleanup AND backs off while idle! ──
        const managedWorker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "m2-managed-worker",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider: releaseCapableWp,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
            toolsSandboxProviders: [provider],
        });
        const portal = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider: releaseCapableWp,
            toolsSandboxProviders: [provider],
        });

        const managedCleanupSqlTimestamps = [];
        let restoreManagedSpy = null;
        await portal.start();
        await managedWorker.start();
        try {
            const { ToolsSandboxCleanupProcessor } = await import("../../dist/index.js");
            restoreManagedSpy = spyCleanupSqlOnPool(managedWorker._catalog.pool, managedCleanupSqlTimestamps, { claimOnly: true });
            const cleanupProcessor = new ToolsSandboxCleanupProcessor({
                catalog: managedWorker._catalog,
                getProvider: (id) => (id === provider.id ? provider : undefined),
                listLocalProviderIds: () => [provider.id],
                getWorkspaceProvider: () => releaseCapableWp,
                workerId: "worker:m2-managed-worker",
            });
            await cleanupProcessor.processOnce();
            expect(managedCleanupSqlTimestamps.length).toBeGreaterThanOrEqual(1);

            const catalog = portal.transport.mgmt._catalog;

            // ── M-8: 40-round PG16 concurrency test racing recordManagedToolCallAndReserveWriters against softDeleteSession -> ZERO 40P01 deadlocks! ──
            const deadlocks = [];
            const ROUNDS = 40;
            for (let r = 0; r < ROUNDS; r++) {
                const cRes = await portal.call("createSession", {
                    model: FIXTURE_QUALIFIED_MODEL,
                    workspace: { root: "ws", folder: "repo-m2m3" },
                    toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                }, ANA_AUTH);
                const rSid = cRes.sessionId;
                const { rows: [rBind] } = await sqlPool.query(
                    `SELECT sandbox_id, lifetime_id FROM ${schema}.session_sandbox_bindings WHERE session_id = $1`,
                    [rSid],
                );
                const rAcq = await catalog.beginToolsSandboxAcquire({
                    sessionId: rSid,
                    lifetimeId: rBind.lifetime_id,
                    role: "agent",
                    ownerId: `w-m8-${r}`,
                });
                const results = await Promise.allSettled([
                    catalog.recordManagedToolCallAndReserveWriters({
                        sandboxId: rBind.sandbox_id,
                        lifetimeId: rBind.lifetime_id,
                        role: "agent",
                        callId: `call-m8-${r}`,
                        sessionId: rSid,
                        turnId: `t-m8-${r}`,
                        sourceCallId: `sc-m8-${r}`,
                        toolName: "bash",
                        executionClass: "write",
                        inputHash: `ih-m8-${r}`,
                        argumentsCanonical: "{\"command\":\"echo hi\"}",
                        pinnedContext: { checkoutRefs: [`chk:ded:m8-${r}`] },
                        pinnedContextDigest: `pcd-m8-${r}`,
                        allocationId: rAcq.binding.allocationId,
                        startId: `start-m8-${r}`,
                        leaseEpoch: rAcq.member.leaseEpoch,
                        checkoutRefs: [`chk:ded:m8-${r}`],
                        holderId: `w-m8-${r}|call-m8-${r}`,
                    }),
                    catalog.softDeleteSession(rSid),
                ]);
                for (const res of results) {
                    if (res.status === "rejected" && String(res.reason?.code) === "40P01") {
                        deadlocks.push({ round: r, error: String(res.reason?.message ?? res.reason) });
                    }
                }
            }
            expect(deadlocks).toEqual([]);
        } finally {
            restoreManagedSpy?.();
            await sqlPool.end().catch(() => {});
            await portal.stop().catch(() => {});
            await managedWorker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }, TIMEOUT);

    it("Catalog Tools Contract (PG16 real startup paths): real SessionManager delivers model-specific catalog.tools for two models, re-acquires on model/grant change, control channel delivers control tools, and Worker builds no catalog with unchanged query/call counts", async () => {
        const env = getEnv();
        const {
            computeToolsSandboxCatalogDigest,
            validateToolsSandboxCatalog,
        } = await import("../../dist/index.js");

        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-cattools-"));
        const dedDir = path.join(tmpRoot, "repo-cat-ded");
        const workerDir = path.join(tmpRoot, "repo-cat-worker");
        fs.mkdirSync(dedDir, { recursive: true });
        fs.mkdirSync(workerDir, { recursive: true });
        for (const dir of [dedDir, workerDir]) {
            execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Ana"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "ana@example.invalid"], { cwd: dir, stdio: "ignore" });
            fs.writeFileSync(path.join(dir, "total.txt"), "10\n", "utf8");
            execFileSync("git", ["add", "total.txt"], { cwd: dir, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
        }

        const modelA = "gpt-5.3-codex";
        const modelB = "claude-sonnet-4.6";
        const qualifiedModelA = `${FIXTURE_PROVIDER}:${modelA}`;
        const qualifiedModelB = `${FIXTURE_PROVIDER}:${modelB}`;

        const model = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const promptText = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (position.step > 0) {
                    return { content: `CAT_DONE:${position.toolResults.join("|")}` };
                }
                if (promptText.includes("RUN_BASH_MODEL_A")) {
                    return { tools: [{ name: "bash", args: { command: "echo MODEL_A_OK", description: "model a" } }] };
                }
                if (promptText.includes("RUN_BASH_MODEL_B")) {
                    return { tools: [{ name: "bash", args: { command: "echo MODEL_B_OK", description: "model b" } }] };
                }
                if (promptText.includes("RUN_BASH_MODEL_SWITCH")) {
                    return { tools: [{ name: "bash", args: { command: "echo MODEL_SWITCH_OK", description: "model switch" } }] };
                }
                if (promptText.includes("RUN_WORKER_ECHO")) {
                    return { content: "WORKER_DIRECT_OK" };
                }
                return { content: "IDLE_OK" };
            },
        });

        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl, {
            extraModels: [modelA, modelB],
        });

        const savedEnv = {
            PORTAL_WORKSPACE_ROOTS: process.env.PORTAL_WORKSPACE_ROOTS,
            PORTAL_WORKSPACE_REQUIRE_MARKER: process.env.PORTAL_WORKSPACE_REQUIRE_MARKER,
            PORTAL_CANVAS_COMMANDS_RUNNER: process.env.PORTAL_CANVAS_COMMANDS_RUNNER,
            PORTAL_CANVAS_COMMANDS_ALLOW: process.env.PORTAL_CANVAS_COMMANDS_ALLOW,
        };
        process.env.PORTAL_WORKSPACE_ROOTS = `ws=${tmpRoot}`;
        process.env.PORTAL_WORKSPACE_REQUIRE_MARKER = "0";
        process.env.PORTAL_CANVAS_COMMANDS_RUNNER = "local";
        process.env.PORTAL_CANVAS_COMMANDS_ALLOW = "git,echo";

        const observedCatalogs = [];
        const agentCalls = [];
        const controlCalls = [];
        const wp = makeRealDiskWorkspaceProvider(tmpRoot, {
            "repo-cat-ded": "ws:checkout:dedicated:cat-ded",
            "repo-cat-worker": "ws:checkout:dedicated:cat-worker",
        });
        const baseProvider = createCompositionProcessProvider({
            folderDirBySourceRef: {
                "ws:checkout:dedicated:cat-ded": dedDir,
                "ws:checkout:dedicated:cat-worker": workerDir,
            },
            agentCalls,
            controlCalls,
            observedCatalogs,
        });
        const provider = {
            ...baseProvider,
            async getExecutorCapabilities(req) {
                return buildFixtureExecutorCapabilities({
                    tools: ["bash", "list_bash", "read_bash", "stop_bash", "view", "edit", "create", "glob", "grep", "apply_patch", "rg"],
                    toolFamily: req?.toolFamily,
                });
            },
        };

        const worker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId: "cattools-worker-1",
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider: wp,
            workspaceRoots: [{ name: "ws", path: tmpRoot }],
            toolsSandboxProviders: [provider],
        });
        const portal = new PortalRuntime({
            mode: "remote",
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            workspaceProvider: wp,
            toolsSandboxProviders: [provider],
        });
        const sqlPool = new pg.Pool({ connectionString: env.store, max: 4 });

        const waitForAssistantTurn = async (sessionId, afterSeq) => {
            const deadline = Date.now() + 45_000;
            while (Date.now() < deadline) {
                const events = await portal.transport.mgmt.getSessionEvents(sessionId, afterSeq, 100);
                const msg = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const sess = await portal.transport.mgmt.getSession(sessionId);
                const st = sess?.status ?? sess?.state;
                if (msg && (st === "idle" || st === "completed")) {
                    const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), afterSeq);
                    return { content: String(msg.data?.content ?? ""), maxSeq };
                }
                if (st === "failed" || st === "error") {
                    throw new Error(`Session ${sessionId} failed: ${String(sess?.error ?? sess?.lastError ?? "unknown")}`);
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            throw new Error(`Timed out waiting for assistant.message on ${sessionId} after seq ${afterSeq}`);
        };

        try {
            await worker.start();
            await portal.start();

            // 1. Dedicated session on model A (GPT family): real SessionManager builds catalog.tools and delivers it to provider.acquire.
            const dedA = await portal.call("createSession", {
                model: qualifiedModelA,
                workspace: { root: "ws", folder: "repo-cat-ded" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            await portal.call("sendMessage", { sessionId: dedA.sessionId, prompt: "RUN_BASH_MODEL_A" }, ANA_AUTH);
            const msgA = await waitForAssistantTurn(dedA.sessionId, 0);
            expect(msgA.content).toContain("MODEL_A_OK");

            const agentCatalogsAfterA = observedCatalogs.filter((c) => c.role === "agent");
            expect(agentCatalogsAfterA.length).toBeGreaterThanOrEqual(1);
            const catA = agentCatalogsAfterA.at(-1);
            expect(Array.isArray(catA.tools)).toBe(true);
            expect(catA.tools.length).toBeGreaterThan(0);
            expect(catA.tools.map((t) => t.name)).toContain("bash");
            expect(catA.tools.map((t) => t.name)).toContain("apply_patch");
            expect(catA.tools.map((t) => t.name)).toContain("rg");
            expect(computeToolsSandboxCatalogDigest(catA.tools)).toBe(catA.digest);
            expect(() => validateToolsSandboxCatalog({ ref: catA.ref, digest: catA.digest, tools: catA.tools })).not.toThrow();

            // 2. Same allocation as dedA: after the agent turn, run a portal save AND a workspace Git command
            //    so BOTH real catalogs (agent built-in catalog + control [canvas_command, workspace_git] catalog)
            //    are verified per-channel by SupervisedProcessToolsSandboxProvider with zero substitution!
            const portalSave = await portal.call("sessionWorkspaceFiles", {
                sessionId: dedA.sessionId,
                call: {
                    op: "write",
                    folder: "working",
                    path: "portal-saved.txt",
                    contentBase64: Buffer.from("SAVED_AFTER_AGENT_TURN\n").toString("base64"),
                    operationId: "cat-portal-save-1",
                },
            }, ANA_AUTH);
            expect(portalSave?.ok ?? true).toBeTruthy();
            expect(fs.readFileSync(path.join(dedDir, "portal-saved.txt"), "utf8")).toBe("SAVED_AFTER_AGENT_TURN\n");

            const gitStatus = await portal.call("sessionWorkspaceFiles", {
                sessionId: dedA.sessionId,
                call: { op: "git", folder: "working", what: "status", operationId: "cat-git-status-1" },
            }, ANA_AUTH);
            expect(gitStatus.repo).toBe(true);

            const ctrlCats = observedCatalogs.filter((c) => c.role === "control" && c.allocationId === catA.allocationId);
            expect(ctrlCats.length).toBeGreaterThanOrEqual(1);
            const ctrlCat = ctrlCats.at(-1);
            expect(Array.isArray(ctrlCat.tools)).toBe(true);
            expect(ctrlCat.tools.map((t) => t.name)).toEqual(["canvas_command", "workspace_git"]);
            expect(ctrlCat.digest).not.toBe(catA.digest);
            expect(computeToolsSandboxCatalogDigest(ctrlCat.tools)).toBe(ctrlCat.digest);
            expect(() => validateToolsSandboxCatalog({ ref: ctrlCat.ref, digest: ctrlCat.digest, tools: ctrlCat.tools })).not.toThrow();

            // 3. Second Dedicated session on model B (Claude family): real SessionManager delivers model B's catalog.tools to provider.acquire.
            const dedB = await portal.call("createSession", {
                model: qualifiedModelB,
                workspace: { root: "ws", folder: "repo-cat-ded" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ANA_AUTH);
            await portal.call("sendMessage", { sessionId: dedB.sessionId, prompt: "RUN_BASH_MODEL_B" }, ANA_AUTH);
            const msgB = await waitForAssistantTurn(dedB.sessionId, 0);
            expect(msgB.content).toContain("MODEL_B_OK");

            const agentCatalogsAfterB = observedCatalogs.filter((c) => c.role === "agent");
            expect(agentCatalogsAfterB.length).toBeGreaterThan(agentCatalogsAfterA.length);
            const catB = agentCatalogsAfterB.at(-1);
            expect(Array.isArray(catB.tools)).toBe(true);
            expect(catB.tools.map((t) => t.name)).toContain("bash");
            expect(catB.tools.map((t) => t.name)).toContain("edit");
            expect(catB.tools.map((t) => t.name)).toContain("grep");
            expect(computeToolsSandboxCatalogDigest(catB.tools)).toBe(catB.digest);
            expect(() => validateToolsSandboxCatalog({ ref: catB.ref, digest: catB.digest, tools: catB.tools })).not.toThrow();

            // 4. Live model switch on dedA (model A -> model B): wait for the durable set_model command
            //    to take effect, then run a turn so SessionManager re-acquires on the SAME allocation
            //    with the new model's catalog.tools, digest, and bumped leaseEpoch!
            const agentCountBeforeSwitch = observedCatalogs.filter((c) => c.role === "agent" && c.allocationId === catA.allocationId).length;
            await portal.transport.mgmt.setSessionModel(dedA.sessionId, qualifiedModelB);
            const switchDeadline = Date.now() + 15_000;
            while (Date.now() < switchDeadline) {
                const cur = await portal.transport.mgmt.getSession(dedA.sessionId);
                const curState = cur?.status ?? cur?.state;
                if (cur?.model === qualifiedModelB && (curState === "idle" || curState === "completed")) break;
                await new Promise((r) => setTimeout(r, 150));
            }
            expect((await portal.transport.mgmt.getSession(dedA.sessionId))?.model).toBe(qualifiedModelB);
            const eventsBeforeSwitch = await portal.transport.mgmt.getSessionEvents(dedA.sessionId, 0, 200);
            const seqBeforeSwitch = eventsBeforeSwitch.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), msgA.maxSeq);
            await portal.call("sendMessage", { sessionId: dedA.sessionId, prompt: "RUN_BASH_MODEL_SWITCH" }, ANA_AUTH);
            // set_model publishes idle and then starts its own turn ("Continue on <model>.",
            // orchestration/lifecycle.ts), so that turn's reply (IDLE_OK) can land after
            // seqBeforeSwitch. Wait for the reply to RUN_BASH_MODEL_SWITCH itself.
            let switchPromptSeq = null;
            const switchPromptDeadline = Date.now() + 60_000;
            while (switchPromptSeq === null && Date.now() < switchPromptDeadline) {
                const evs = await portal.transport.mgmt.getSessionEvents(dedA.sessionId, seqBeforeSwitch, 500);
                const prompt = evs.find((e) => e.eventType === "user.message" && String(e.data?.content ?? "").includes("RUN_BASH_MODEL_SWITCH"));
                if (prompt) switchPromptSeq = Number(prompt.seq);
                else await new Promise((r) => setTimeout(r, 150));
            }
            expect(switchPromptSeq).not.toBeNull();
            const msgSwitch = await waitForAssistantTurn(dedA.sessionId, switchPromptSeq);
            expect(msgSwitch.content).toContain("MODEL_SWITCH_OK");

            const dedACatsAfterSwitch = observedCatalogs.filter((c) => c.role === "agent" && c.allocationId === catA.allocationId);
            expect(catA.digest).not.toBe(catB.digest);
            expect(dedACatsAfterSwitch.length).toBeGreaterThan(agentCountBeforeSwitch);
            const catSwitch = dedACatsAfterSwitch.at(-1);
            expect(Array.isArray(catSwitch.tools)).toBe(true);
            expect(catSwitch.tools.map((t) => t.name)).toContain("bash");
            expect(computeToolsSandboxCatalogDigest(catSwitch.tools)).toBe(catSwitch.digest);
            expect(catSwitch.digest).toBe(catB.digest);
            expect(catSwitch.leaseEpoch).toBeGreaterThan(catA.leaseEpoch);

            // 5. Worker ({ kind: "null" }) session beside it: builds NO catalog, triggers 0 provider acquires, and 0 standalone sandbox SQL queries!
            const acquiresBeforeWorker = observedCatalogs.length;
            const workerCreated = await portal.call("createSession", {
                model: qualifiedModelA,
                workspace: { root: "ws", folder: "repo-cat-worker" },
                toolsSandbox: { kind: "null" },
            }, ANA_AUTH);

            const workerSql = [];
            const origPoolQuery = pg.Pool.prototype.query;
            const origClientQuery = pg.Client.prototype.query;
            const recordSql = (args) => {
                const txt = typeof args[0] === "string" ? args[0] : (args[0]?.text ?? "");
                if (txt) workerSql.push(String(txt));
            };
            pg.Pool.prototype.query = function (...args) { recordSql(args); return origPoolQuery.apply(this, args); };
            pg.Client.prototype.query = function (...args) { recordSql(args); return origClientQuery.apply(this, args); };
            try {
                await portal.call("sendMessage", { sessionId: workerCreated.sessionId, prompt: "RUN_WORKER_ECHO" }, ANA_AUTH);
                const wMsg = await waitForAssistantTurn(workerCreated.sessionId, 0);
                expect(wMsg.content).toContain("WORKER_DIRECT_OK");
            } finally {
                pg.Pool.prototype.query = origPoolQuery;
                pg.Client.prototype.query = origClientQuery;
            }
            expect(observedCatalogs.length).toBe(acquiresBeforeWorker);
            const standaloneSandboxQueries = workerSql.filter((q) => {
                const norm = q.replace(/\s+/g, " ").trim();
                if (/tools_sandbox_cleanup/i.test(norm)) return false;
                if (/LEFT JOIN.*session_sandbox_bindings/i.test(norm)) return false;
                if (/cms_turn_start/i.test(norm)) return false;
                return /\b(session_sandbox_bindings|tools_sandboxes|checkout_writer_leases|managed_tool_calls)\b/i.test(norm);
            });
            expect(standaloneSandboxQueries).toEqual([]);
        } finally {
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            await sqlPool.end().catch(() => {});
            await portal.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }, TIMEOUT);
});
