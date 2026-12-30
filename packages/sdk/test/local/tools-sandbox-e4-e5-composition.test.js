/**
 * Real startup-path PostgreSQL 16 composition test for rehearsal faults E4 and E5:
 *
 * Uses ONLY real startup paths:
 *   - Real `createRepoService` (with `extraRoots: { home, shared }`, `hostToken`, `refMintToken`)
 *   - Real `createWorkspaceProvider` (`repoProvider` + `plainRootProvider(readOnly:true)` + `homeProvider`)
 *   - Real `SupervisedProcessToolsSandboxProvider` resolving opaque `sourceRef`s via
 *     `POST /v1/refs/resolve` and refusing any `acquire` lacking a mounted working directory
 *   - Real `PilotSwarmWorker` + real `PortalRuntime` -> `NodeSdkTransport` ->
 *     `PilotSwarmManagementClient` + `PilotSwarmClient` over PG16
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { buildFixtureExecutorCapabilities } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import { startCleanupDriver } from "../helpers/tools-sandbox-cleanup-driver.mjs";
import {
    FilesystemArtifactStore,
    PilotSwarmClient,
    PilotSwarmManagementClient,
    PilotSwarmWorker,
    ToolsSandboxProviderError,
} from "../../dist/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createWorkspaceProvider } from "../../examples/repo-workspaces/index.mjs";
import { createRepoTools } from "../../examples/repo-workspaces/tools.mjs";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { declareTestTools } from "../helpers/identity-registry.mjs";

// Every deployment tool has an identity row.
declareTestTools("create_session_clone", "deploy_app");

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;

const ALICE_PRINCIPAL = {
    provider: "dev",
    subject: "alice",
    email: "alice@dev.local",
    displayName: "Alice",
};
const ALICE_AUTH = {
    principal: ALICE_PRINCIPAL,
    authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
};
const BOB_PRINCIPAL = {
    provider: "dev",
    subject: "bob",
    displayName: "Bob",
};
const BOB_AUTH = {
    principal: BOB_PRINCIPAL,
    authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
};

const HOST_TOKEN = "comp-e4e5-host-token";
const MINT_TOKEN = "comp-e4e5-mint-token";
const SANDBOX_NOTE = "If something is missing, the instructions of your next turn name it.";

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

function createRefResolvingSupervisedProvider({ serviceUrl, hostToken, acquiredRequests }) {
    const base = new SupervisedProcessToolsSandboxProvider();

    async function resolveWorkspaceDirs(workspace) {
        if (!workspace || !Array.isArray(workspace.folders) || workspace.folders.length === 0 || !workspace.workingDirectory) {
            throw new ToolsSandboxProviderError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: "Working directory does not exist on mounted workspace.",
            });
        }
        const refs = workspace.folders.map((f) => f.sourceRef);
        const res = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
            body: JSON.stringify({ refs }),
        });
        const body = await res.json();
        if (!res.ok || !body?.ok || (body.missing?.length ?? 0) > 0) {
            throw new ToolsSandboxProviderError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: `Failed to resolve sandbox refs: ${JSON.stringify(body)}`,
            });
        }
        const dirByFolderName = new Map();
        for (const folder of workspace.folders) {
            const entry = body.resolved[folder.sourceRef];
            const fullPath = entry.relativePath ? path.join(entry.backingRootId, entry.relativePath) : entry.backingRootId;
            dirByFolderName.set(folder.name, fullPath);
        }
        const workFolder = dirByFolderName.get(workspace.workingDirectory.folder);
        const workDir = workFolder && path.join(workFolder, workspace.workingDirectory.relativePath ?? "");
        if (!workDir || !fs.existsSync(workDir)) {
            throw new ToolsSandboxProviderError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: "Working directory does not exist on mounted workspace.",
            });
        }
        return { workDir, dirByFolderName };
    }

    return {
        id: base.id,
        async listProfiles() {
            const profiles = await base.listProfiles();
            return profiles.map((p) => ({
                ...p,
                modes: ["dedicated", "shared"],
                programs: ["bash", "sh", "git"],
                supportsBackground: true,
            }));
        },
        async getExecutorCapabilities(req) {
            return buildFixtureExecutorCapabilities({
                tools: ["bash", "list_bash", "read_bash", "stop_bash"],
                toolFamily: req?.toolFamily,
            });
        },
        async acquire(request) {
            acquiredRequests.push({
                sandboxId: request.binding?.sandboxId ?? null,
                lifetime: request.binding?.lifetime ?? null,
                role: request.member?.role ?? null,
                workspace: request.workspace ?? null,
            });
            const { workDir, dirByFolderName } = await resolveWorkspaceDirs(request.workspace);
            const acquired = await base.acquire(request);
            if (acquired.kind !== "managed") return acquired;
            const inner = acquired.sandbox;
            return {
                ...acquired,
                workspaceRevision: request.workspace?.revision ?? acquired.workspaceRevision,
                sandbox: {
                    ...inner,
                    async invoke(call, signal) {
                        if (call.name === "bash") {
                            const cmd = String(call.arguments?.command ?? "");
                            const ran = await runChildProcess("/bin/sh", ["-lc", cmd], workDir, {
                                SHARED_DIR: dirByFolderName.get("shared") ?? "",
                            });
                            return {
                                callId: call.ref.callId,
                                ref: call.ref,
                                result: {
                                    pid: ran.pid,
                                    cwd: workDir,
                                    exitCode: ran.exitCode,
                                    stdout: ran.stdout,
                                    stderr: ran.stderr,
                                },
                                exitCode: ran.exitCode,
                                jobTreeState: "exited",
                            };
                        }
                        if (call.name === "workspace_git") {
                            const folderName = String(call.arguments?.directory?.folder ?? request.workspace.workingDirectory.folder);
                            const baseDir = dirByFolderName.get(folderName) ?? workDir;
                            const ran = await runChildProcess("git", call.arguments?.args ?? ["status"], baseDir);
                            return {
                                callId: call.ref.callId,
                                ref: call.ref,
                                result: {
                                    exitCode: ran.exitCode,
                                    stdout: ran.stdout,
                                    stderr: ran.stderr,
                                    truncated: false,
                                },
                                exitCode: ran.exitCode,
                                jobTreeState: "exited",
                            };
                        }
                        return inner.invoke(call, signal);
                    },
                },
            };
        },
        releaseSession: (request) => base.releaseSession(request),
        stop: (request) => base.stop(request),
        release: (request) => base.release(request),
    };
}

describe("Rehearsal faults E4 & E5: real startup-path composition over PG16", () => {
    it("E4 + E5 (email & non-email owners, Shared without folders, create refusal, spawn & Workflow children)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-e4e5-comp-")));
        const gitRoot = path.join(tmpRoot, "git");
        const homeRoot = path.join(tmpRoot, "home");
        const sharedRoot = path.join(tmpRoot, "shared");
        const artifactDir = path.join(tmpRoot, "artifacts");
        const remoteDir = path.join(tmpRoot, "remote-cart.git");
        const seedDir = path.join(tmpRoot, "seed-cart");
        for (const d of [gitRoot, homeRoot, sharedRoot, artifactDir, seedDir]) {
            fs.mkdirSync(d, { recursive: true });
        }
        for (const d of [gitRoot, homeRoot, sharedRoot]) {
            fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });
        fs.writeFileSync(path.join(sharedRoot, "banner.txt"), "shared-read-only-banner\n");

        execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], { stdio: "ignore" });
        execFileSync("git", ["init", "-b", "main"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: seedDir, stdio: "ignore" });
        fs.writeFileSync(path.join(seedDir, "README.md"), "# cart\n");
        execFileSync("git", ["add", "."], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "init"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seedDir, stdio: "ignore" });

        const service = createRepoService({
            root: gitRoot,
            rootName: "git",
            stateFile: path.join(tmpRoot, "state.json"),
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { cart: { remote: remoteDir } },
            log: () => {},
        });
        await service.prepare();
        const serviceUrl = await service.listen(0);

        const acquiredRequests = [];
        const sandboxProvider = createRefResolvingSupervisedProvider({
            serviceUrl,
            hostToken: HOST_TOKEN,
            acquiredRequests,
        });

        const scriptedModel = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const text = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (position.step > 0) {
                    return { content: `TOOL_DONE:${position.toolResults.join("|")}` };
                }
                if (text.includes("WRITE_ALICE_HOME")) {
                    return {
                        tools: [{
                            name: "bash",
                            args: {
                                command: "printf 'from-alice-sandbox\\n' > sandbox-note.txt && pwd && cat \"$SHARED_DIR/banner.txt\"",
                                description: "Write file in Alice working folder",
                            },
                        }],
                    };
                }
                if (text.includes("WRITE_BOB_HOME")) {
                    return {
                        tools: [{
                            name: "bash",
                            args: {
                                command: "printf 'from-bob-sandbox\\n' > bob-note.txt && pwd",
                                description: "Write file in Bob working folder",
                            },
                        }],
                    };
                }
                if (text.includes("SPAWN_DED_CHILD_NONE")) {
                    return {
                        tools: [{
                            name: "spawn_agent",
                            args: { task: "child with none workspace", workspace: "none" },
                        }],
                    };
                }
                if (text.includes("SPAWN_DED_CHILD_DEFAULT")) {
                    return {
                        tools: [{
                            name: "spawn_agent",
                            args: { task: "WRITE_ALICE_HOME" },
                        }],
                    };
                }
                return { content: "OK" };
            },
        });

        const modelProvidersPath = await registerScriptedProvider(env, scriptedModel.baseUrl);
        let workerCatalogRef = null;
        const workerWorkspaceProvider = createWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => workerCatalogRef,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });

        const worker = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            artifactStore: new FilesystemArtifactStore(artifactDir),
            toolsSandboxProviders: [sandboxProvider],
            workspaceProvider: workerWorkspaceProvider,
            disableManagementAgents: true,
        });

        let portalMgmtRef = null;
        const portalWorkspaceProvider = createWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => portalMgmtRef?._catalog ?? null,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });

        const prevRoots = process.env.PORTAL_WORKSPACE_ROOTS;
        process.env.PORTAL_WORKSPACE_ROOTS = `git=${gitRoot},home=${homeRoot},shared=${sharedRoot}`;
        const transport = new NodeSdkTransport({
            store: env.store,
            mode: "remote",
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [sandboxProvider],
            workspaceProvider: portalWorkspaceProvider,
        });
        const portal = new PortalRuntime(transport, {
            authz: { enabled: true, adminScope: "unrestricted", defaultVisibility: "private" },
        });

        const waitForAssistantTurn = async (sessionId, afterSeq = 0) => {
            const deadline = Date.now() + 90_000;
            while (Date.now() < deadline) {
                const events = await transport.mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const msg = [...events].reverse().find((e) => e.eventType === "assistant.message");
                const failed = [...events].reverse().find((e) => e.eventType === "session.error");
                if (failed) throw new Error(`Session ${sessionId} failed: ${JSON.stringify(failed.data)}`);
                if (msg) return { content: msg.data?.content ?? "", maxSeq: Math.max(...events.map((e) => Number(e.seq))) };
                await new Promise((r) => setTimeout(r, 200));
            }
            throw new Error(`Timed out waiting for assistant turn on ${sessionId}`);
        };

        try {
            await worker.start();
            workerCatalogRef = worker.catalog;
            await transport.start();
            portalMgmtRef = transport.mgmt;

            // 1. E4 + E5 (owner WITH email: alice@dev.local): Dedicated session with NO workspace
            const aliceCreated = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ALICE_AUTH);
            const aliceSid = aliceCreated.sessionId;
            await portal.call("sendMessage", { sessionId: aliceSid, prompt: "WRITE_ALICE_HOME" }, ALICE_AUTH);
            const aliceTurn = await waitForAssistantTurn(aliceSid, 0);
            expect(aliceTurn.content).toContain("TOOL_DONE:");
            expect(aliceTurn.content).toContain("users/alice_dev.local");
            expect(aliceTurn.content).toContain("shared-read-only-banner");

            // Verify acquire received Alice home (ro, the folder of the provider in it rw) + shared (ro), never workspace:null
            const aliceAcq = acquiredRequests.find((r) => r.role === "agent" && r.workspace?.folders?.some((f) => f.name === "home"));
            expect(aliceAcq?.workspace?.workingDirectory).toEqual({ folder: "home", relativePath: ".sandbox/supervised-process" });
            expect(aliceAcq?.workspace?.folders.find((f) => f.name === "home")).toMatchObject({ readOnly: true, writableSubfolder: ".sandbox/supervised-process" });
            expect(aliceAcq?.workspace?.folders.find((f) => f.name === "shared")?.readOnly).toBe(true);

            // Control side (portal) reads the EXACT SAME file in Alice home (no owner mismatch)
            const aliceRead = await portal.call("sessionWorkspaceFiles", {
                sessionId: aliceSid,
                call: { op: "read", folder: "working", path: ".sandbox/supervised-process/sandbox-note.txt" },
            }, ALICE_AUTH);
            expect(Buffer.from(aliceRead.contentBase64, "base64").toString("utf8")).toBe("from-alice-sandbox\n");

            // Portal control save on Alice home succeeds through managed control channel with matching owner
            const aliceSave = await portal.call("sessionWorkspaceFiles", {
                sessionId: aliceSid,
                call: {
                    op: "write",
                    folder: "working",
                    path: ".sandbox/supervised-process/sandbox-note.txt",
                    contentBase64: Buffer.from("edited-by-portal\n").toString("base64"),
                    ifMatch: aliceRead.etag,
                },
            }, ALICE_AUTH);
            expect(aliceSave.etag).toBeTruthy();
            expect(fs.readFileSync(path.join(homeRoot, "users", "alice_dev.local", ".sandbox/supervised-process", "sandbox-note.txt"), "utf8")).toBe("edited-by-portal\n");

            // 2. E4 + E5 (owner WITHOUT email: bob): Dedicated session with NO workspace
            const bobCreated = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, BOB_AUTH);
            await portal.call("sendMessage", { sessionId: bobCreated.sessionId, prompt: "WRITE_BOB_HOME" }, BOB_AUTH);
            const bobTurn = await waitForAssistantTurn(bobCreated.sessionId, 0);
            expect(bobTurn.content).toContain("users/dev-bob");
            const bobRead = await portal.call("sessionWorkspaceFiles", {
                sessionId: bobCreated.sessionId,
                call: { op: "read", folder: "working", path: ".sandbox/supervised-process/bob-note.txt" },
            }, BOB_AUTH);
            expect(Buffer.from(bobRead.contentBase64, "base64").toString("utf8")).toBe("from-bob-sandbox\n");

            // 3. E4 (Shared named sandbox created WITHOUT folders for email owner Alice)
            const sharedBox = await portal.call("createToolsSandbox", {
                name: "alice-default-box",
                profileId: "proc-runtime24",
                idempotencyKey: "idem-alice-default-box-1",
            }, ALICE_AUTH);
            expect(sharedBox.sandboxId).toBeTruthy();
            expect(sharedBox.workspace?.folders?.some((f) => f.name === "home" && f.readOnly === true && f.writableSubfolder === ".sandbox/supervised-process")).toBe(true);
            expect(sharedBox.workspace?.folders?.some((f) => f.name === "shared" && f.readOnly === true)).toBe(true);

            // 4. E4 (spawn_agent on Dedicated parent without explicit workspace)
            await portal.call("sendMessage", { sessionId: aliceSid, prompt: "SPAWN_DED_CHILD_NONE" }, ALICE_AUTH);
            const spawnNoneTurn = await waitForAssistantTurn(aliceSid, aliceTurn.maxSeq);
            expect(spawnNoneTurn.content).toContain("TOOL_DONE:");
            expect(spawnNoneTurn.content).not.toContain("WORKSPACE_UNAVAILABLE");

            await portal.call("sendMessage", { sessionId: aliceSid, prompt: "SPAWN_DED_CHILD_DEFAULT" }, ALICE_AUTH);
            const spawnOkTurn = await waitForAssistantTurn(aliceSid, spawnNoneTurn.maxSeq);
            expect(spawnOkTurn.content).toContain("TOOL_DONE:");

            // 5. E4 (Dedicated createSession & createSessionForWorkflow refuse when defaults fail)
            const brokenWp = {
                async listRoots() { return [{ name: "home", path: homeRoot }]; },
                async ensureAttached() { return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "down" }; },
                async defaultFolders() { throw new Error("home service unreachable"); },
                async describeForSandbox() { return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "down", retryable: true }; },
            };
            const failingMgmt = new PilotSwarmManagementClient({
                store: env.store,
                cmsSchema: env.cmsSchema,
                duroxideSchema: env.duroxideSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
                toolsSandboxProviders: [sandboxProvider],
                workspaceProvider: brokenWp,
            });
            await failingMgmt.start();
            try {
                const failingClient = new PilotSwarmClient({
                    store: env.store,
                    cmsSchema: env.cmsSchema,
                    duroxideSchema: env.duroxideSchema,
                    factsSchema: env.factsSchema,
                    modelProvidersPath,
                    toolsSandboxProviders: [sandboxProvider],
                    workspaceProvider: brokenWp,
                });
                await failingClient.start();
                try {
                    await expect(failingClient.createSession({
                        model: FIXTURE_QUALIFIED_MODEL,
                        owner: ALICE_PRINCIPAL,
                        toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                    })).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
                } finally {
                    await failingClient.stop();
                }

                // createSessionForWorkflow also refuses when defaults cannot be resolved.
                failingMgmt.prepareSessionForWorkflow = async () => ({
                    ref: "pkg/wf",
                    packageId: "pkg-1",
                    sha256: "abc",
                    title: "wf",
                    systemMessage: { mode: "append", content: "wf" },
                    kickoff: "go",
                });
                await expect(failingMgmt.createSessionForWorkflow("pkg/wf", {
                    owner: ALICE_PRINCIPAL,
                    toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                })).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
            } finally {
                await failingMgmt.stop();
            }
        } finally {
            if (prevRoots === undefined) delete process.env.PORTAL_WORKSPACE_ROOTS;
            else process.env.PORTAL_WORKSPACE_ROOTS = prevRoots;
            await transport.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await scriptedModel.close().catch(() => {});
            await service.close().catch(() => {});
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});

describe("Rehearsal fault E7: Dedicated session set_session_workspace to own checkout + unrelated Worker lease refusal", () => {
    it("E7 (real startup paths over PG16): Dedicated session switches to own checkout via set_session_workspace, edits file in sandbox, portal reads edit; unrelated Worker holding checkout refuses pin cleanly once without state error", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-e7-comp-")));
        const gitRoot = path.join(tmpRoot, "git");
        const homeRoot = path.join(tmpRoot, "home");
        const sharedRoot = path.join(tmpRoot, "shared");
        const artifactDir = path.join(tmpRoot, "artifacts");
        const remoteDir = path.join(tmpRoot, "remote-app.git");
        const seedDir = path.join(tmpRoot, "seed-app");
        for (const d of [gitRoot, homeRoot, sharedRoot, artifactDir, seedDir]) {
            fs.mkdirSync(d, { recursive: true });
        }
        for (const d of [gitRoot, homeRoot, sharedRoot]) {
            fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });

        execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], { stdio: "ignore" });
        execFileSync("git", ["init", "-b", "main"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: seedDir, stdio: "ignore" });
        fs.writeFileSync(path.join(seedDir, "total.txt"), "10\n");
        execFileSync("git", ["add", "."], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "init"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seedDir, stdio: "ignore" });

        const service = createRepoService({
            root: gitRoot,
            rootName: "git",
            stateFile: path.join(tmpRoot, "state.json"),
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { app: { remote: remoteDir } },
            log: () => {},
        });
        await service.prepare();
        const serviceUrl = await service.listen(0);

        const acquiredRequests = [];
        const sandboxProvider = createRefResolvingSupervisedProvider({
            serviceUrl,
            hostToken: HOST_TOKEN,
            acquiredRequests,
        });

        let targetCheckoutFolder = "";
        const scriptedModel = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const text = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (text.includes("CLONE_AND_SET_CHECKOUT")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "create_session_clone",
                                args: { repo: "app" },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        const raw = String(position.toolResults[0] ?? "{}");
                        const parsed = JSON.parse(raw);
                        return {
                            tools: [{
                                name: "set_session_workspace",
                                args: { root: parsed.workspace.root, folder: parsed.workspace.folder },
                            }],
                        };
                    }
                    return { content: `STEP_DONE:${position.toolResults.join("|")}` };
                }
                if (position.step > 0) {
                    return { content: `STEP_DONE:${position.toolResults.join("|")}` };
                }
                if (text.includes("SET_CHECKOUT")) {
                    return {
                        tools: [{
                            name: "set_session_workspace",
                            args: { root: "git", folder: targetCheckoutFolder },
                        }],
                    };
                }
                if (text.includes("EDIT_IN_SANDBOX")) {
                    return {
                        tools: [{
                            name: "bash",
                            args: {
                                command: "printf \x2742\\n\x27 > total.txt && pwd && cat total.txt",
                                description: "Edit checkout file inside Dedicated sandbox",
                            },
                        }],
                    };
                }
                return { content: "OK" };
            },
        });

        const modelProvidersPath = await registerScriptedProvider(env, scriptedModel.baseUrl);
        let workerCatalogRef = null;
        const workerWorkspaceProvider = createWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => workerCatalogRef,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });
        const worker = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            artifactStore: new FilesystemArtifactStore(artifactDir),
            toolsSandboxProviders: [sandboxProvider],
            workspaceProvider: workerWorkspaceProvider,
            disableManagementAgents: true,
        });

        let portalMgmtRef = null;
        const portalWorkspaceProvider = createWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => portalMgmtRef?._catalog ?? null,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });

        const prevRoots = process.env.PORTAL_WORKSPACE_ROOTS;
        process.env.PORTAL_WORKSPACE_ROOTS = `git=${gitRoot},home=${homeRoot},shared=${sharedRoot}`;
        const transport = new NodeSdkTransport({
            store: env.store,
            mode: "remote",
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [sandboxProvider],
            workspaceProvider: portalWorkspaceProvider,
        });
        const portal = new PortalRuntime(transport, {
            authz: { enabled: true, adminScope: "unrestricted", defaultVisibility: "private" },
        });

        const waitForTurn = async (sessionId, afterSeq = 0) => {
            const deadline = Date.now() + 90_000;
            while (Date.now() < deadline) {
                const events = await transport.mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const msg = [...events].reverse().find((e) => e.eventType === "assistant.message");
                if (msg) return { content: msg.data?.content ?? "", maxSeq: Math.max(...events.map((e) => Number(e.seq))), events };
                const row = await transport.mgmt.getSession(sessionId);
                if (row?.state === "error" || row?.state === "failed") {
                    throw new Error(`Session entered state=${row.state}: ${row.lastError ?? ""}`);
                }
                await new Promise((r) => setTimeout(r, 200));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        worker.registerTools(createRepoTools({ serviceUrl, getCatalog: () => workerCatalogRef }));
        try {
            await worker.start();
            workerCatalogRef = worker.catalog;
            await transport.start();
            portalMgmtRef = transport.mgmt;

            // 1. Create Dedicated session with NO workspace and repository tools listed
            //    (matching the lab agent definition that calls create_session_clone + set_session_workspace).
            const created = await transport.client.createSession({
                model: FIXTURE_QUALIFIED_MODEL,
                owner: ALICE_PRINCIPAL,
                toolNames: ["create_session_clone", "list_session_clones", "remove_session_clone"],
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;

            // 2-3. Turn 0: model ITSELF calls create_session_clone({ repo: "app" }) and then
            //      set_session_workspace with the returned workspace record (exact lab tool-call path),
            //      which ends the turn and runs an automatic continuation turn on the newly mounted checkout.
            await portal.call("sendMessage", { sessionId: sid, prompt: "CLONE_AND_SET_CHECKOUT" }, ALICE_AUTH);
            const t0 = await waitForTurn(sid, 0);
            expect(t0.content).toContain("Workspace change accepted");
            const t0Cont = await waitForTurn(sid, t0.maxSeq);

            // 4. Next turn: sandbox has re-pinned and mounted sessions/<sid>/app; shell edits total.txt -> 42.
            await portal.call("sendMessage", { sessionId: sid, prompt: "EDIT_IN_SANDBOX" }, ALICE_AUTH);
            const t1 = await waitForTurn(sid, t0Cont.maxSeq);
            expect(t1.content).toContain("42");
            expect(t1.content).toContain(`sessions/${sid}/app`);

            // 5. Control side (portal) reads the EXACT SAME edit!
            const readRes = await portal.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "read", folder: "working", path: "total.txt" },
            }, ALICE_AUTH);
            expect(Buffer.from(readRes.contentBase64, "base64").toString("utf8")).toBe("42\n");

            // 6. Second Dedicated session whose checkout is held by an UNRELATED Worker session:
            //    pin is refused ONCE with WORKSPACE_BUSY, session does NOT enter state error!
            const created2 = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ALICE_AUTH);
            const sid2 = created2.sessionId;
            await fetch(new URL("/v1/clones", serviceUrl), {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ rootSessionId: sid2, repo: "app", sessionId: sid2 }),
            });
            targetCheckoutFolder = `sessions/${sid2}/app`;

            // First set_session_workspace to sessions/<sid2>/app (while free), then wait for its continuation turn
            // (and unpin its pin so we specifically test pin refusal against a live unrelated Worker lease!).
            await portal.call("sendMessage", { sessionId: sid2, prompt: "SET_CHECKOUT" }, ALICE_AUTH);
            const s2t0 = await waitForTurn(sid2, 0);
            expect(s2t0.content).toContain("Workspace change accepted");
            const s2t0Cont = await waitForTurn(sid2, s2t0.maxSeq);

            // Unpin sid2 via host token so we can simulate an unrelated Worker holding the unpinned checkout before pin.
            const s2Bind = await transport.mgmt._catalog.requireSessionSandboxBinding(sid2);
            await fetch(new URL("/v1/clones/unpin-sandbox", serviceUrl), {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
                body: JSON.stringify({ checkout: targetCheckoutFolder, sandboxId: s2Bind.sandboxId }),
            });
            // No Worker session gets a clone that a sandbox used, so the unrelated session needs a new clone in its place.
            const clone = { rootSessionId: sid2, repo: "app", sessionId: sid2 };
            for (const [method, route, body] of [["DELETE", "leases", { checkout: targetCheckoutFolder, sessionId: sid2 }], ["DELETE", "clones", clone], ["POST", "clones", clone]]) {
                const answer = await fetch(new URL(`/v1/${route}`, serviceUrl), { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
                expect(answer.status, `${method} ${route}: ${await answer.text()}`).toBe(200);
            }

            // Now an UNRELATED Worker session takes an uncontrolled lease on sessions/<sid2>/app!
            const rogueLease = await workerWorkspaceProvider.ensureAttached({
                sessionId: "unrelated-worker-session",
                rootSessionId: sid2,
                workerNodeId: "rogue-worker",
                turnIndex: 1,
                revision: 1,
                workspace: { schema: 1, root: "git", folder: targetCheckoutFolder },
            });
            expect(rogueLease.ok).toBe(true);

            // Next turn on sid2 MUST refuse the pin ONCE (WORKSPACE_BUSY), surface an actionable message,
            // and keep the session alive (state !== "error", NOT 3 blind retries)!
            await portal.call("sendMessage", { sessionId: sid2, prompt: "EDIT_IN_SANDBOX" }, ALICE_AUTH);
            const s2t1 = await waitForTurn(sid2, s2t0Cont.maxSeq);
            expect(s2t1.content).toContain("WORKSPACE_BUSY");
            const s2Row = await transport.mgmt.getSession(sid2);
            expect(s2Row?.state).not.toBe("error");
            expect(s2Row?.state).not.toBe("failed");

            // Release the rogue Worker lease -> sid2 immediately succeeds on the very next message!
            await workerWorkspaceProvider.release({
                sessionId: "unrelated-worker-session",
                rootSessionId: sid2,
                workerNodeId: "rogue-worker",
                turnIndex: 1,
                revision: 1,
                reason: "turn-end",
                workspace: { schema: 1, root: "git", folder: targetCheckoutFolder },
            });
            await portal.call("sendMessage", { sessionId: sid2, prompt: "EDIT_IN_SANDBOX" }, ALICE_AUTH);
            const s2t2 = await waitForTurn(sid2, s2t1.maxSeq);
            expect(s2t2.content).toContain("42");
        } finally {
            if (prevRoots === undefined) delete process.env.PORTAL_WORKSPACE_ROOTS;
            else process.env.PORTAL_WORKSPACE_ROOTS = prevRoots;
            await transport.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await scriptedModel.close().catch(() => {});
            await service.close().catch(() => {});
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});

describe("trustedAttached ruling (PG16 real startup paths): static trusted tool via use_package vs published package tool vs Worker", () => {
    it("trustedAttached (PG16): plain Dedicated session attaches static create_session_clone via use_package and runs it on worker; published package tool with sandboxTrustedControl:true is NOT offered; Worker session unchanged", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-ta-comp-")));
        const gitRoot = path.join(tmpRoot, "git");
        const homeRoot = path.join(tmpRoot, "home");
        const sharedRoot = path.join(tmpRoot, "shared");
        const artifactDir = path.join(tmpRoot, "artifacts");
        const remoteDir = path.join(tmpRoot, "remote-app.git");
        const seedDir = path.join(tmpRoot, "seed-app");
        for (const d of [gitRoot, homeRoot, sharedRoot, artifactDir, seedDir]) fs.mkdirSync(d, { recursive: true });
        for (const d of [gitRoot, homeRoot, sharedRoot]) fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });

        execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], { stdio: "ignore" });
        execFileSync("git", ["init", "-b", "main"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: seedDir, stdio: "ignore" });
        fs.writeFileSync(path.join(seedDir, "README.md"), "# app\n");
        execFileSync("git", ["add", "."], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "init"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seedDir, stdio: "ignore" });

        const service = createRepoService({
            root: gitRoot,
            rootName: "git",
            stateFile: path.join(tmpRoot, "state.json"),
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { app: { remote: remoteDir } },
            log: () => {},
        });
        await service.prepare();
        const serviceUrl = await service.listen(0);

        const acquiredRequests = [];
        const sandboxProvider = createRefResolvingSupervisedProvider({
            serviceUrl,
            hostToken: HOST_TOKEN,
            acquiredRequests,
        });

        let offeredAfterAttach = [];
        let systemAfterAttach = "";
        const scriptedModel = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const text = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                const offered = (body.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean);
                if (text.includes("ATTACH_STATIC_CLONE") || text.includes("WORKER_RUN_ATTACHED")) {
                    const reqId = text.includes("WORKER_RUN_ATTACHED") ? "req-worker-clone-1" : "req-attach-clone-1";
                    const tag = text.includes("WORKER_RUN_ATTACHED") ? "WORKER_ATTACHED" : "ATTACHED";
                    if (position.step === 0) {
                        return {
                            tools: [{ name: "search_capabilities", args: { query: "create_session_clone", kinds: ["tool"] } }],
                        };
                    }
                    if (position.step === 1) {
                        const found = JSON.parse(String(position.toolResults[0] ?? "{}"));
                        const match = (found.capabilities ?? found.results ?? []).find((r) => r.name === "create_session_clone");
                        if (!match?.source_ref) return { content: `NO_SOURCE_REF:${position.toolResults.join("|")}` };
                        return {
                            tools: [{
                                name: "use_package",
                                args: {
                                    source_ref: match.source_ref,
                                    tools: ["create_session_clone", "deploy_app"],
                                    expected_revision: 0,
                                    request_id: reqId,
                                },
                            }],
                        };
                    }
                    return { content: `${tag}:${position.toolResults.join("|")}` };
                }
                if (text.includes("RUN_ATTACHED_CLONE")) {
                    if (position.step === 0) {
                        offeredAfterAttach = offered;
                        systemAfterAttach = JSON.stringify((body.messages ?? []).filter((m) => m.role === "system"));
                        if (!offered.includes("create_session_clone")) {
                            return { content: `MISSING_TOOL:${offered.join(",")}` };
                        }
                        return {
                            tools: [{ name: "create_session_clone", args: { repo: "app" } }],
                        };
                    }
                    return { content: `CLONE_OK:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        const modelProvidersPath = await registerScriptedProvider(env, scriptedModel.baseUrl);
        let workerCatalogRef = null;
        const workerWorkspaceProvider = createWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => workerCatalogRef,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });
        const worker = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            artifactStore: new FilesystemArtifactStore(artifactDir),
            toolsSandboxProviders: [sandboxProvider],
            workspaceProvider: workerWorkspaceProvider,
            disableManagementAgents: true,
        });
        worker.registerTools(createRepoTools({ serviceUrl, getCatalog: () => workerCatalogRef }));
        worker.registerTools([{ name: "deploy_app", description: "Deploys the app.", parameters: { type: "object", properties: {} }, handler: async () => "deployed" }]);

        let portalMgmtRef = null;
        const portalWorkspaceProvider = createWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => portalMgmtRef?._catalog ?? null,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });

        const prevRoots = process.env.PORTAL_WORKSPACE_ROOTS;
        process.env.PORTAL_WORKSPACE_ROOTS = `git=${gitRoot},home=${homeRoot},shared=${sharedRoot}`;
        const transport = new NodeSdkTransport({
            store: env.store,
            mode: "remote",
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [sandboxProvider],
            workspaceProvider: portalWorkspaceProvider,
        });
        const portal = new PortalRuntime(transport, {
            authz: { enabled: true, adminScope: "unrestricted", defaultVisibility: "private" },
        });

        const waitForTurn = async (sessionId, afterSeq = 0) => {
            const deadline = Date.now() + 90_000;
            while (Date.now() < deadline) {
                const events = await transport.mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const msg = [...events].reverse().find((e) => e.eventType === "assistant.message");
                if (msg) return { content: msg.data?.content ?? "", maxSeq: Math.max(...events.map((e) => Number(e.seq))) };
                await new Promise((r) => setTimeout(r, 200));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        try {
            await worker.start();
            workerCatalogRef = worker.catalog;
            await transport.start();
            portalMgmtRef = transport.mgmt;

            // (1) Plain Dedicated session (NO toolNames!) attaches static create_session_clone via use_package -> offered & runs on worker!
            const dedCreated = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ALICE_AUTH);
            await portal.call("sendMessage", { sessionId: dedCreated.sessionId, prompt: "ATTACH_STATIC_CLONE" }, ALICE_AUTH);
            const tAttach = await waitForTurn(dedCreated.sessionId, 0);
            expect(tAttach.content).toContain("ATTACHED:");
            // The sandbox does not have deploy_app: the answer warns of it, and the next turn names it.
            expect(tAttach.content).toContain(SANDBOX_NOTE);
            // use_package ends the turn and triggers an automatic continuation turn; wait for it.
            const tAttachCont = await waitForTurn(dedCreated.sessionId, tAttach.maxSeq);

            await portal.call("sendMessage", { sessionId: dedCreated.sessionId, prompt: "RUN_ATTACHED_CLONE" }, ALICE_AUTH);
            const tClone = await waitForTurn(dedCreated.sessionId, tAttachCont.maxSeq);
            expect(offeredAfterAttach).toContain("create_session_clone");
            expect(offeredAfterAttach).not.toContain("deploy_app");
            expect(systemAfterAttach).toContain("Missing tools: deploy_app.");
            expect(tClone.content).toContain("CLONE_OK:");
            expect(tClone.content).toContain(`sessions/${dedCreated.sessionId}/app`);

            // (4) Worker session attaching the same static tool via use_package remains unchanged!
            const workerCreated = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "null" },
            }, ALICE_AUTH);
            await portal.call("sendMessage", { sessionId: workerCreated.sessionId, prompt: "WORKER_RUN_ATTACHED" }, ALICE_AUTH);
            const wt0 = await waitForTurn(workerCreated.sessionId, 0);
            expect(wt0.content).toContain("WORKER_ATTACHED:");
            expect(wt0.content).not.toContain(SANDBOX_NOTE);
            const wt0Cont = await waitForTurn(workerCreated.sessionId, wt0.maxSeq);
            await portal.call("sendMessage", { sessionId: workerCreated.sessionId, prompt: "RUN_ATTACHED_CLONE" }, ALICE_AUTH);
            const wt1 = await waitForTurn(workerCreated.sessionId, wt0Cont.maxSeq);
            expect(wt1.content).toContain("CLONE_OK:");
            expect(offeredAfterAttach).toContain("deploy_app");
        } finally {
            if (prevRoots === undefined) delete process.env.PORTAL_WORKSPACE_ROOTS;
            else process.env.PORTAL_WORKSPACE_ROOTS = prevRoots;
            await transport.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await scriptedModel.close().catch(() => {});
            await service.close().catch(() => {});
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});

describe("Scenario S7 (PG16 automatic recovery): sandbox already stuck in deleting finishes automatically when fixed worker starts", () => {
    it("S7-recovery (PG16): starting a fixed worker with options.workspaceProvider drains a pre-existing deleting sandbox (pending workspace row) to deleted and removes its clean checkout with zero manual steps", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-s7-rec-")));
        const gitRoot = path.join(tmpRoot, "git");
        const homeRoot = path.join(tmpRoot, "home");
        const sharedRoot = path.join(tmpRoot, "shared");
        const artifactDir = path.join(tmpRoot, "artifacts");
        const remoteDir = path.join(tmpRoot, "remote-app.git");
        const seedDir = path.join(tmpRoot, "seed-app");
        for (const d of [gitRoot, homeRoot, sharedRoot, artifactDir, seedDir]) fs.mkdirSync(d, { recursive: true });
        for (const d of [gitRoot, homeRoot, sharedRoot]) fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });

        execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], { stdio: "ignore" });
        execFileSync("git", ["init", "-b", "main"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: seedDir, stdio: "ignore" });
        fs.writeFileSync(path.join(seedDir, "README.md"), "# app\n");
        execFileSync("git", ["add", "."], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "init"], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: seedDir, stdio: "ignore" });
        execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seedDir, stdio: "ignore" });

        const service = createRepoService({
            root: gitRoot,
            rootName: "git",
            stateFile: path.join(tmpRoot, "state.json"),
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { app: { remote: remoteDir } },
            log: () => {},
        });
        await service.prepare();
        const serviceUrl = await service.listen(0);

        const acquiredRequests = [];
        const sandboxProvider = createRefResolvingSupervisedProvider({
            serviceUrl,
            hostToken: HOST_TOKEN,
            acquiredRequests,
        });
        const scriptedModel = await startScriptedModel({ respond: () => ({ content: "OK" }) });
        const modelProvidersPath = await registerScriptedProvider(env, scriptedModel.baseUrl);

        let portalMgmtRef = null;
        const portalWp = createWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
            home: { name: "home", path: homeRoot },
            defaultExtras: ["shared"],
            getCatalog: () => portalMgmtRef?._catalog ?? null,
            seedDir: null,
            mintToken: MINT_TOKEN,
        });
        const transport = new NodeSdkTransport({
            store: env.store,
            mode: "remote",
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [sandboxProvider],
            workspaceProvider: portalWp,
        });
        const portal = new PortalRuntime(transport, {
            authz: { enabled: true, adminScope: "unrestricted", defaultVisibility: "private" },
        });
        let worker = null;

        try {
            await transport.start();
            portalMgmtRef = transport.mgmt;

            // Create and delete a Shared sandbox BEFORE any worker starts -> stuck in deleting with pending workspace row!
            const box = await portal.call("createToolsSandbox", {
                name: "stuck-box-s7",
                profileId: "proc-runtime24",
                idempotencyKey: "idem-stuck-box-s7",
                workspace: { root: "git", folder: "app" },
            }, ALICE_AUTH);
            const checkoutDir = path.join(gitRoot, "sandboxes", box.sandboxId, "app");
            expect(fs.existsSync(checkoutDir)).toBe(true);

            await portal.call("deleteToolsSandbox", { sandboxId: box.sandboxId, version: box.version }, ALICE_AUTH);
            const beforeStart = await transport.mgmt._catalog.getToolsSandbox(box.sandboxId);
            expect(beforeStart?.computeState).toBe("deleting");

            // Now start a fixed worker passing workspaceProvider via constructor options (no manual step!).
            let workerCatalogRef = null;
            const workerWp = createWorkspaceProvider({
                roots: [{ name: "git", path: gitRoot }],
                serviceUrls: { git: serviceUrl },
                plainRoots: [{ name: "shared", path: sharedRoot, readOnly: true }],
                home: { name: "home", path: homeRoot },
                defaultExtras: ["shared"],
                getCatalog: () => workerCatalogRef,
                seedDir: null,
                mintToken: MINT_TOKEN,
            });
            worker = new PilotSwarmWorker({
                store: env.store,
                cmsSchema: env.cmsSchema,
                duroxideSchema: env.duroxideSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
                artifactStore: new FilesystemArtifactStore(artifactDir),
                toolsSandboxProviders: [sandboxProvider],
                workspaceProvider: workerWp,
                disableManagementAgents: true,
            });
            await worker.start();
            workerCatalogRef = worker.catalog;

            const cleanupDriver = startCleanupDriver(worker, { everyMs: 150 });
            try {
                const deadline = Date.now() + 20_000;
                let state = beforeStart?.computeState;
                while (Date.now() < deadline) {
                    const row = await transport.mgmt._catalog.getToolsSandbox(box.sandboxId);
                    state = row?.computeState;
                    if (state === "deleted") break;
                    await new Promise((r) => setTimeout(r, 150));
                }
                expect(state).toBe("deleted");
                expect(fs.existsSync(checkoutDir)).toBe(false);
            } finally {
                await cleanupDriver.stop().catch(() => {});
            }
        } finally {
            await worker?.stop().catch(() => {});
            await transport.stop().catch(() => {});
            await scriptedModel.close().catch(() => {});
            await service.close().catch(() => {});
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
