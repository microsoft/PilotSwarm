/**
 * Real PostgreSQL 16 test for lab fault E14 (Shared sandbox control-side artifact paths):
 *
 * Proves end-to-end over real startup paths (createRepoService, createWorkspaceProvider,
 * SupervisedProcessToolsSandboxProvider, PilotSwarmWorker, PortalRuntime, PG16):
 *   1. Shared sandbox on its own checkout (`sandboxes/<sandboxId>/app`) + `home` (rw) + `shared` (ro).
 *   2. Shell writes `art-src.txt` inside the sandbox checkout; `get_session_workspace` matches
 *      the exact checkout directory where the shell runs.
 *   3. `write_artifact({ fromFile })` reads the file from `/ws/git/sandboxes/<sandboxId>/app/art-src.txt`
 *      and uploads it with matching SHA-256 (previously refused with PATH_OUTSIDE_WORKDIR).
 *   4. While another member holds the checkout's writer lease:
 *      - `read_artifact({ toFile })` into the sandbox checkout is REFUSED with `WORKSPACE_BUSY`.
 *      - `read_artifact({ toFile })` into the person's `home` folder SUCCEEDS and takes NO checkout
 *        writer reservation (proving home is never mapped to the sandbox checkout's `checkoutRef`).
 *   5. `read_artifact({ toFile })` into the read-only pinned `shared` folder is REFUSED
 *      (`WORKSPACE_FORBIDDEN`) and creates no file.
 *   6. Once the other member releases the checkout lease, `read_artifact({ toFile })` writes
 *      back into the sandbox checkout under reservation, leaves 0 leases held, and bytes match.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { buildFixtureExecutorCapabilities } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import {
    FilesystemArtifactStore,
    PilotSwarmWorker,
    ToolsSandboxProviderError,
} from "../../dist/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createWorkspaceProvider } from "../../examples/repo-workspaces/index.mjs";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";
import { PortalRuntime } from "../../../app/web/runtime.js";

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
const HOST_TOKEN = "e14-host-token";
const MINT_TOKEN = "e14-mint-token";

function runChildProcess(program, args, cwd) {
    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn(program, args, {
            cwd,
            env: {
                PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
                HOME: process.env.HOME ?? "/tmp",
                TMPDIR: process.env.TMPDIR ?? "/tmp",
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
                durationMs: Date.now() - started,
            });
        });
    });
}

function createRefResolvingSupervisedProvider({ serviceUrl, hostToken }) {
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
        const workDir = dirByFolderName.get(workspace.workingDirectory.folder);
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
            const { workDir } = await resolveWorkspaceDirs(request.workspace);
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
                            const ran = await runChildProcess("/bin/sh", ["-lc", cmd], workDir);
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

describe("Lab fault E14 (PG16): Shared sandbox worker control-side artifact fromFile/toFile & pinned folder parity", () => {
    it("E14: Shared sandbox shell writes checkout file; write_artifact fromFile & read_artifact toFile honor pinned checkout reservation, unleased home write, read-only shared refusal, and get_session_workspace parity", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-e14-")));
        const gitRoot = path.join(tmpRoot, "git");
        const homeRoot = path.join(tmpRoot, "home");
        const sharedRoot = path.join(tmpRoot, "shared");
        const artifactDir = path.join(tmpRoot, "artifacts");
        const remoteDir = path.join(tmpRoot, "remote-app.git");
        const seedDir = path.join(tmpRoot, "seed-app");
        for (const d of [gitRoot, homeRoot, sharedRoot, artifactDir, seedDir]) fs.mkdirSync(d, { recursive: true });
        for (const d of [gitRoot, homeRoot, sharedRoot]) fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });
        fs.writeFileSync(path.join(sharedRoot, "info.txt"), "read-only\n");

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

        const sandboxProvider = createRefResolvingSupervisedProvider({
            serviceUrl,
            hostToken: HOST_TOKEN,
        });

        let checkoutDir = "";
        let aliceHomeDir = path.join(homeRoot, "users", "alice_dev.local");
        let activeSessionId = "";
        let step0ToolResults = [];

        const scriptedModel = await startScriptedModel({
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const text = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (text.includes("E14_SHELL_AND_UPLOAD")) {
                    if (position.step === 0) {
                        return {
                            tools: [
                                { name: "get_session_workspace", args: {} },
                                {
                                    name: "bash",
                                    args: {
                                        command: "printf 'e14-shared-payload\\n' > art-src.txt && pwd",
                                        description: "write file in shared sandbox checkout",
                                    },
                                },
                            ],
                        };
                    }
                    if (position.step === 1) {
                        step0ToolResults = [...position.toolResults];
                        return {
                            tools: [{
                                name: "write_artifact",
                                args: {
                                    filename: "e14-out.txt",
                                    fromFile: path.join(checkoutDir, "art-src.txt"),
                                },
                            }],
                        };
                    }
                    return { content: `E14_UPLOAD_DONE:${[...step0ToolResults, ...position.toolResults].join("||")}` };
                }
                if (text.includes("E14_TOFILE_CHECKOUT")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "read_artifact",
                                args: {
                                    sessionId: activeSessionId,
                                    filename: "e14-out.txt",
                                    toFile: path.join(checkoutDir, "art-back.txt"),
                                },
                            }],
                        };
                    }
                    return { content: `E14_TOFILE_CHECKOUT:${position.toolResults.join("||")}` };
                }
                if (text.includes("E14_TOFILE_HOME")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "read_artifact",
                                args: {
                                    sessionId: activeSessionId,
                                    filename: "e14-out.txt",
                                    toFile: path.join(aliceHomeDir, ".sandbox/supervised-process", "home-copy.txt"),
                                },
                            }],
                        };
                    }
                    return { content: `E14_TOFILE_HOME:${position.toolResults.join("||")}` };
                }
                if (text.includes("E14_TOFILE_SHARED_RO")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "read_artifact",
                                args: {
                                    sessionId: activeSessionId,
                                    filename: "e14-out.txt",
                                    toFile: path.join(sharedRoot, "ro-attempt.txt"),
                                },
                            }],
                        };
                    }
                    return { content: `E14_TOFILE_SHARED_RO:${position.toolResults.join("||")}` };
                }
                return { content: "OK" };
            },
        });

        const modelProvidersPath = await registerScriptedProvider(env, scriptedModel.baseUrl);
        let workerCatalogRef = null;
        const workerWp = createWorkspaceProvider({
            oneWriterPerClone: true,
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
            workspaceProvider: workerWp,
            disableManagementAgents: true,
        });

        let portalMgmtRef = null;
        const portalWp = createWorkspaceProvider({
            oneWriterPerClone: true,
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
            workspaceProvider: portalWp,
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

            // 1. Create Shared sandbox on its own checkout (`git/app` + default `home` rw + `shared` ro).
            const box = await portal.call("createToolsSandbox", {
                name: "e14-shared-box",
                profileId: "proc-runtime24",
                idempotencyKey: "idem-e14-shared-box-1",
                workspace: { root: "git", folder: "app" },
            }, ALICE_AUTH);
            checkoutDir = path.join(gitRoot, "sandboxes", box.sandboxId, "app");

            // 2. Two sessions (A and B) join the Shared sandbox with NO session-level workspace record.
            const sessA = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            }, ALICE_AUTH);
            const sessB = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            }, ALICE_AUTH);
            activeSessionId = sessA.sessionId;

            // 3. Session A: shell writes art-src.txt in sandbox checkout, get_session_workspace matches
            //    checkoutDir, and write_artifact({ fromFile }) uploads it with exact SHA-256!
            await portal.call("sendMessage", { sessionId: sessA.sessionId, prompt: "E14_SHELL_AND_UPLOAD" }, ALICE_AUTH);
            const t1 = await waitForTurn(sessA.sessionId, 0);
            expect(t1.content).not.toContain("PATH_OUTSIDE_WORKDIR");
            expect(t1.content).toContain(checkoutDir);
            const expectedSha = crypto.createHash("sha256").update("e14-shared-payload\n").digest("hex");
            expect(t1.content).toContain(expectedSha);

            // Look up the checkoutRef for this Shared sandbox so Member B can hold a real PG writer lease.
            const catalog = transport.mgmt._catalog;
            const sbRow = await catalog.getToolsSandbox(box.sandboxId);
            const descRes = await portalWp.describeForSandbox({
                owner: ALICE_PRINCIPAL,
                profileId: sbRow.profileId,
                profileRevision: sbRow.profileRevision,
                target: { lifetime: "shared", sandboxId: box.sandboxId, workspaceRef: sbRow.workspaceRef },
                signal: new AbortController().signal,
            });
            expect(descRes.ok).toBe(true);
            const checkoutRef = descRes.workspace.folders.find((f) => f.checkoutRef)?.checkoutRef;
            expect(checkoutRef).toBeTruthy();

            const bindB = await catalog.requireSessionSandboxBinding(sessB.sessionId);
            const holderB = {
                sandboxId: box.sandboxId,
                sessionId: sessB.sessionId,
                lifetimeId: bindB.lifetimeId,
                role: "agent",
                holderId: "member-b-live-writer",
                callId: "call-b-1",
                allocationId: "alloc-b-1",
                startId: "start-b-1",
                leaseEpoch: 1,
            };
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [checkoutRef],
                ...holderB,
            });

            // 4a. While Member B holds checkoutRef: read_artifact toFile into checkout MUST fail WORKSPACE_BUSY!
            await portal.call("sendMessage", { sessionId: sessA.sessionId, prompt: "E14_TOFILE_CHECKOUT" }, ALICE_AUTH);
            const tBusy = await waitForTurn(sessA.sessionId, t1.maxSeq);
            expect(tBusy.content).toContain("WORKSPACE_BUSY");
            expect(fs.existsSync(path.join(checkoutDir, "art-back.txt"))).toBe(false);

            // 4b. While Member B STILL holds checkoutRef: read_artifact toFile into the writable part of Alice's HOME
            //     MUST SUCCEED and take ZERO checkout reservation!
            await portal.call("sendMessage", { sessionId: sessA.sessionId, prompt: "E14_TOFILE_HOME" }, ALICE_AUTH);
            const tHome = await waitForTurn(sessA.sessionId, tBusy.maxSeq);
            expect(tHome.content).not.toContain("WORKSPACE_BUSY");
            expect(tHome.content).not.toContain("PATH_OUTSIDE_WORKDIR");
            expect(fs.readFileSync(path.join(aliceHomeDir, ".sandbox/supervised-process", "home-copy.txt"), "utf8")).toBe("e14-shared-payload\n");

            // 5. read_artifact toFile into read-only pinned `shared` folder MUST be refused (WORKSPACE_FORBIDDEN)!
            await portal.call("sendMessage", { sessionId: sessA.sessionId, prompt: "E14_TOFILE_SHARED_RO" }, ALICE_AUTH);
            const tRo = await waitForTurn(sessA.sessionId, tHome.maxSeq);
            expect(tRo.content).toContain("WORKSPACE_FORBIDDEN");
            expect(fs.existsSync(path.join(sharedRoot, "ro-attempt.txt"))).toBe(false);

            // 6. Release Member B's lease -> read_artifact toFile into sandbox checkout succeeds under reservation!
            await catalog.releaseCheckoutWriterLeasesForCall({
                checkoutRefs: [checkoutRef],
                sandboxId: holderB.sandboxId,
                sessionId: holderB.sessionId,
                lifetimeId: holderB.lifetimeId,
                role: holderB.role,
                holderId: holderB.holderId,
                callId: holderB.callId,
                proof: "call_exited",
            });

            await portal.call("sendMessage", { sessionId: sessA.sessionId, prompt: "E14_TOFILE_CHECKOUT" }, ALICE_AUTH);
            const tOk = await waitForTurn(sessA.sessionId, tRo.maxSeq);
            expect(tOk.content).not.toContain("WORKSPACE_BUSY");
            expect(tOk.content).not.toContain("PATH_OUTSIDE_WORKDIR");
            expect(fs.readFileSync(path.join(checkoutDir, "art-back.txt"), "utf8")).toBe("e14-shared-payload\n");
            const remainingLeases = await catalog.listCheckoutWriterLeases([checkoutRef]);
            expect(remainingLeases).toEqual([]);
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
