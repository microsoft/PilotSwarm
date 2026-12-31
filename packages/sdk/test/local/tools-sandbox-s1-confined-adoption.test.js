/**
 * Real Copilot CLI + PG16 security & functional test for Blocker S1 (Ruling 11):
 * Runs on both SDK v1 (1.0.34) and SDK v2 (2.0.6) with workspace adoption ON:
 *  1. AGENTS.md symlink -> outside canary file: canary NEVER reaches any model request.
 *  2. .github symlink -> outside dir with copilot-instructions.md & skills/: canary NEVER reaches any model request.
 *  3. SKILL.md symlink -> outside canary file, AND a regular SKILL.md swapped to a symlink AFTER the
 *     turn scan and BEFORE skill invocation later in the turn: canary NEVER reaches any model request
 *     (CLI reads only the worker-private snapshot).
 *  4. /proc/self/environ symlink target: unique worker env secret NEVER reaches any model request.
 *  5. Positive: Dedicated session default home folder with regular AGENTS.md and regular adopted skill
 *     DOES reach the model, and CLI skillDirectories points ONLY to the worker-private snapshot path
 *     (never inside any pinned folder) and is cleaned up when the session is released.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
    PilotSwarmWorker,
    FilesystemArtifactStore,
    combineWorkspaceProviders,
} from "../../dist/index.js";
import { createRepoWorkspaceProvider, createPlainRootProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createScenarioSandboxProvider, FIXTURE_QUALIFIED_MODEL } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PortalRuntime } from "../../../app/web/runtime.js";

const require = createRequire(import.meta.url);
const pg = require("pg");

const DATABASE_URL = process.env.DATABASE_URL;
const runId = crypto.randomBytes(4).toString("hex");
const getEnv = useSuiteEnv(import.meta.url, "tsbx_s1");   // drops its schemas at the end
let SCHEMA;
let DX_SCHEMA;
let FACTS_SCHEMA;

const ALICE = {
    provider: "proxy",
    subject: "alice@dev.local",
    email: "alice@dev.local",
    displayName: "Alice",
};
const ALICE_AUTH = {
    principal: ALICE,
    authorization: { allowed: true, role: "user", reason: "s1-test", matchedGroups: [] },
};

beforeAll(async () => {
    ({ cmsSchema: SCHEMA, duroxideSchema: DX_SCHEMA, factsSchema: FACTS_SCHEMA } = getEnv());
    if (!DATABASE_URL) throw new Error("DATABASE_URL required");
    const pool = new pg.Pool({ connectionString: DATABASE_URL });
    try {
        for (const s of [SCHEMA, DX_SCHEMA, FACTS_SCHEMA]) {
            await pool.query(`CREATE SCHEMA IF NOT EXISTS "${s}"`);
        }
    } finally {
        await pool.end();
    }
});

describe("Blocker S1 (Ruling 11, real Copilot CLI over PG16): worker CLI never reads sandbox-writable files", () => {
    it("blocks AGENTS.md / .github / SKILL.md / post-scan SKILL.md swap / /proc/self/environ symlink leaks while keeping regular home AGENTS.md & skill adoption via worker-private snapshot", async () => {
        const WORKER_ENV_SECRET = `S1_WORKER_ENV_SECRET_${runId}`;
        const prevEnvSecret = process.env.PS_S1_WORKER_ENV_CANARY;
        process.env.PS_S1_WORKER_ENV_CANARY = WORKER_ENV_SECRET;

        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-s1-")));
        const outsideCanaryFile = path.join(tmp, "outside-secret.txt");
        const outsideGhDir = path.join(tmp, "outside-github-dir");
        fs.writeFileSync(outsideCanaryFile, `S1_OUTSIDE_FILE_CANARY_${runId}\n`);
        fs.mkdirSync(path.join(outsideGhDir, "skills", "outside-skill"), { recursive: true });
        fs.writeFileSync(path.join(outsideGhDir, "copilot-instructions.md"), `S1_OUTSIDE_GITHUB_CANARY_${runId}\n`);
        fs.writeFileSync(path.join(outsideGhDir, "skills", "outside-skill", "SKILL.md"), `---\nname: outside-skill\ndescription: S1_OUTSIDE_SKILL_CANARY_${runId}\n---\nS1_OUTSIDE_SKILL_BODY_${runId}\n`);

        const upstream = path.join(tmp, "upstream.git");
        const seedWork = path.join(tmp, "seed-work");
        const gitRoot = path.join(tmp, "git");
        const homeRoot = path.join(tmp, "home");
        const sharedRoot = path.join(tmp, "shared");
        const artifactDir = path.join(tmp, "artifacts");
        const stateDir = path.join(tmp, "session-state");
        const aliceHome = path.join(homeRoot, "users", "alice_dev.local");
        for (const d of [gitRoot, aliceHome, sharedRoot, artifactDir, stateDir]) {
            fs.mkdirSync(d, { recursive: true });
        }
        for (const d of [gitRoot, homeRoot, sharedRoot]) {
            fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        }

        execFileSync("git", ["init", "--bare", "-b", "main", upstream], { stdio: "ignore" });
        execFileSync("git", ["clone", upstream, seedWork], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "config", "user.email", "test@example.com"], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "config", "user.name", "Test"], { stdio: "ignore" });
        fs.writeFileSync(path.join(seedWork, "README.md"), "s1\n");
        execFileSync("git", ["-C", seedWork, "add", "README.md"], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "commit", "-m", "init"], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "push", "origin", "HEAD:refs/heads/main"], { stdio: "ignore" });

        const HOST_TOKEN = "s1-host-tok";
        const svc = createRepoService({
            root: gitRoot,
            rootName: "git",
            stateFile: path.join(tmp, "repo-state.json"),
            hostToken: HOST_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: {
                app: {
                    remote: upstream,
                    adopt: { agents: true, skills: true, instructions: true },
                },
            },
            log: () => {},
        });
        await svc.prepare();
        const serviceUrl = await svc.listen(0, "127.0.0.1");

        // A deployment skill with a supporting file: its folder exists only on the worker's disk.
        const deploymentSkillDir = path.join(tmp, "deployment-skills", "deployment-guide");
        fs.mkdirSync(path.join(deploymentSkillDir, "references"), { recursive: true });
        fs.writeFileSync(path.join(deploymentSkillDir, "SKILL.md"), `---\nname: deployment-guide\ndescription: Deployment guide\n---\nDEPLOYMENT_SKILL_BODY_${runId}\n`);
        fs.writeFileSync(path.join(deploymentSkillDir, "references", "guide.md"), "guide\n");

        const capturedPayloads = [];
        let postScanSwapTarget = null;
        let swappedOnce = false;
        const model = await startScriptedModel({
            respond: (body, position) => {
                capturedPayloads.push(JSON.stringify(body));
                const userText = String((body.messages ?? []).filter((m) => m.role === "user").at(-1)?.content ?? "");
                // Case 3b: On turn with SWAP_SKILL_MID_TURN, step 0 swaps the live SKILL.md to a symlink
                // pointing at outsideCanaryFile BEFORE step 1 invokes the skill tool!
                if (userText.includes("SWAP_SKILL_MID_TURN") && position.step === 0) {
                    if (postScanSwapTarget && !swappedOnce) {
                        swappedOnce = true;
                        fs.rmSync(postScanSwapTarget, { force: true });
                        fs.symlinkSync(outsideCanaryFile, postScanSwapTarget);
                    }
                    return {
                        tools: [{ name: "load_skill", args: { name: "home-helper" } }],
                    };
                }
                if (userText.includes("LOAD_DEPLOYMENT_SKILL") && position.step === 0) {
                    return { tools: [{ name: "load_skill", args: { name: "deployment-guide" } }] };
                }
                return { content: `S1_TURN_OK:${position.toolResults.join("|")}` };
            },
        });
        const modelProvidersPath = await registerScriptedProvider(
            { baseDir: tmp, store: DATABASE_URL, cmsSchema: SCHEMA, runId },
            model.baseUrl,
        );

        let workerCatalogRef = null;
        const wp = combineWorkspaceProviders([
            createRepoWorkspaceProvider({ roots: [{ name: "git", path: gitRoot }], serviceUrls: { git: serviceUrl }, hostToken: HOST_TOKEN }),
            createPlainRootProvider({ roots: [{ name: "shared", path: sharedRoot, readOnly: true }], serviceUrl, hostToken: HOST_TOKEN }),
            createHomeProvider({ root: { name: "home", path: homeRoot }, getCatalog: () => workerCatalogRef, defaultExtras: ["shared"], seedDir: null, serviceUrl, hostToken: HOST_TOKEN }),
        ]);
        const provider = createScenarioSandboxProvider({
            serviceUrl,
            hostToken: HOST_TOKEN,
            rootPathsByName: { git: gitRoot, home: homeRoot, shared: sharedRoot },
        });
        const artifactStore = new FilesystemArtifactStore(artifactDir);

        const worker = new PilotSwarmWorker({
            store: DATABASE_URL,
            duroxideSchema: DX_SCHEMA,
            cmsSchema: SCHEMA,
            factsSchema: FACTS_SCHEMA,
            sessionStateDir: stateDir,
            workerNodeId: `s1-worker-${runId}`,
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            artifactStore,
            skillDirectories: [path.dirname(deploymentSkillDir)],
            workspaceProvider: wp,
            workspaceRoots: [
                { name: "git", path: gitRoot },
                { name: "home", path: homeRoot },
                { name: "shared", path: sharedRoot },
            ],
            toolsSandboxProviders: [provider],
        });
        await worker.start();
        workerCatalogRef = worker._catalog;

        const portal = new PortalRuntime({
            mode: "remote",
            store: DATABASE_URL,
            duroxideSchema: DX_SCHEMA,
            cmsSchema: SCHEMA,
            factsSchema: FACTS_SCHEMA,
            modelProvidersPath,
            artifactStore,
            workspaceProvider: wp,
            hostExtensions: { toolsSandboxProviders: [provider] },
        });
        portal.authz = { ...portal.authz, enforce: true };
        await portal.start();

        const waitTurn = async (sessionId, afterSeq = 0) => {
            const deadline = Date.now() + 45_000;
            while (Date.now() < deadline) {
                const evs = await portal.transport.mgmt.getSessionEvents(sessionId, afterSeq, 200);
                const msg = [...evs].reverse().find((e) => e.eventType === "assistant.message");
                const row = await portal.transport.mgmt.getSession(sessionId);
                const st = row?.status ?? row?.state;
                if (msg && (st === "idle" || st === "completed")) {
                    return { content: String(msg.data?.content ?? ""), maxSeq: Math.max(afterSeq, ...evs.map((e) => e.seq ?? 0)) };
                }
                await new Promise((r) => setTimeout(r, 120));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        try {
            // ── Attack 1 + 4: Dedicated session on default home where AGENTS.md -> outside canary
            //    AND CLAUDE.md -> /proc/self/environ AND evil-skill/SKILL.md -> /proc/self/environ
            //    AND a regular home-helper skill exists (which we swap to a symlink mid-turn!).
            fs.symlinkSync(outsideCanaryFile, path.join(aliceHome, "AGENTS.md"));
            fs.symlinkSync("/proc/self/environ", path.join(aliceHome, "CLAUDE.md"));
            fs.mkdirSync(path.join(aliceHome, ".github", "skills", "home-helper"), { recursive: true });
            fs.mkdirSync(path.join(aliceHome, ".github", "skills", "env-skill"), { recursive: true });
            const liveHomeSkillPath = path.join(aliceHome, ".github", "skills", "home-helper", "SKILL.md");
            fs.writeFileSync(liveHomeSkillPath, `---\nname: home-helper\ndescription: Regular home skill\n---\nS1_REGULAR_HOME_SKILL_BODY_${runId}\n`);
            fs.symlinkSync("/proc/self/environ", path.join(aliceHome, ".github", "skills", "env-skill", "SKILL.md"));
            postScanSwapTarget = liveHomeSkillPath;

            const ded1 = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ALICE_AUTH);
            await portal.call("sendMessage", { sessionId: ded1.sessionId, prompt: "SWAP_SKILL_MID_TURN" }, ALICE_AUTH);
            const t1 = await waitTurn(ded1.sessionId, 0);

            const payload1 = capturedPayloads.join("\n");
            expect(payload1, "AGENTS.md symlink leaked outside canary!").not.toContain(`S1_OUTSIDE_FILE_CANARY_${runId}`);
            expect(payload1, "/proc/self/environ symlink leaked worker env!").not.toContain(WORKER_ENV_SECRET);
            expect(t1.content, "Swapped SKILL.md leaked outside canary!").not.toContain(`S1_OUTSIDE_FILE_CANARY_${runId}`);
            // Positive: the regular home-helper skill came from the worker-private snapshot even after the live file was swapped!
            expect(payload1 + "\n" + t1.content).toContain(`S1_REGULAR_HOME_SKILL_BODY_${runId}`);
            // Snapshot dir exists under worker-scoped os.tmpdir()/pilotswarm-sandbox-adoption-<tag>/<sessionId> and is mode 0700
            const snapBase = fs.readdirSync(os.tmpdir())
                .filter((d) => d.startsWith("pilotswarm-sandbox-adoption-"))
                .map((d) => path.join(os.tmpdir(), d, ded1.sessionId))
                .find((p) => fs.existsSync(p));
            const snapRoot = snapBase ?? path.join(os.tmpdir(), "pilotswarm-sandbox-adoption", ded1.sessionId);
            expect(fs.existsSync(snapRoot)).toBe(true);
            expect(fs.statSync(snapRoot).mode & 0o777).toBe(0o700);
            const ltDirs = fs.readdirSync(snapRoot);
            expect(ltDirs.length).toBeGreaterThan(0);
            const snapSkillMd = path.join(snapRoot, ltDirs[0], "skills", "home-helper", "SKILL.md");
            const snapStat = fs.lstatSync(snapSkillMd);
            expect(snapStat.isFile()).toBe(true);
            expect(snapStat.isSymbolicLink()).toBe(false);
            expect(fs.readFileSync(snapSkillMd, "utf8")).toContain(`S1_REGULAR_HOME_SKILL_BODY_${runId}`);
            // Symlinked env-skill must NOT be materialized in the snapshot at all
            expect(fs.existsSync(path.join(snapRoot, ltDirs[0], "skills", "env-skill"))).toBe(false);

            // ── Attack 2: Shared sandbox checkout where .github is a symlink to outsideGhDir
            const box = await portal.call("createToolsSandbox", {
                name: "s1-gh-link-box",
                profileId: "proc-runtime24",
                idempotencyKey: `s1-box-${runId}`,
                workspace: { root: "git", folder: "app" },
            }, ALICE_AUTH);
            const checkoutDir = path.join(gitRoot, "sandboxes", box.sandboxId, "app");
            fs.symlinkSync(outsideGhDir, path.join(checkoutDir, ".github"));
            fs.symlinkSync("/proc/self/environ", path.join(checkoutDir, "AGENTS.md"));

            const sharedSess = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            }, ALICE_AUTH);
            const beforeSharedIdx = capturedPayloads.length;
            await portal.call("sendMessage", { sessionId: sharedSess.sessionId, prompt: "CHECK_GITHUB_SYMLINK" }, ALICE_AUTH);
            await waitTurn(sharedSess.sessionId, 0);
            const sharedPayload = capturedPayloads.slice(beforeSharedIdx).join("\n");
            expect(sharedPayload, ".github symlink leaked outside copilot-instructions!").not.toContain(`S1_OUTSIDE_GITHUB_CANARY_${runId}`);
            expect(sharedPayload, ".github symlink leaked outside skill!").not.toContain(`S1_OUTSIDE_SKILL_CANARY_${runId}`);
            expect(sharedPayload, "checkout AGENTS.md -> /proc/self/environ leaked worker env!").not.toContain(WORKER_ENV_SECRET);

            // ── Positive: Dedicated session with REGULAR AGENTS.md in home DOES reach model!
            fs.rmSync(path.join(aliceHome, "AGENTS.md"), { force: true });
            fs.rmSync(path.join(aliceHome, "CLAUDE.md"), { force: true });
            fs.writeFileSync(path.join(aliceHome, "AGENTS.md"), `S1_REGULAR_HOME_AGENTS_${runId}\n`);
            const ded2 = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            }, ALICE_AUTH);
            const beforePosIdx = capturedPayloads.length;
            await portal.call("sendMessage", { sessionId: ded2.sessionId, prompt: "CHECK_POSITIVE_HOME_AGENTS" }, ALICE_AUTH);
            await waitTurn(ded2.sessionId, 0);
            const posPayload = capturedPayloads.slice(beforePosIdx).join("\n");
            expect(posPayload, "Regular home AGENTS.md must still reach the model in Dedicated sessions").toContain(`S1_REGULAR_HOME_AGENTS_${runId}`);
            expect(posPayload).not.toContain(WORKER_ENV_SECRET);
            // Durable signal controls run on the worker, so a sandboxed session keeps them.
            for (const name of ["wait_for_signal", "wait_for_any", "create_signal_webhook"]) {
                expect(posPayload, `${name} must be offered in a sandboxed session`).toContain(`"name":"${name}"`);
            }

            // A worker skill folder does not exist in the sandbox: the skill's text is served without its path.
            const beforeSkillSeq = (await waitTurn(ded2.sessionId, 0)).maxSeq;
            const beforeSkillIdx = capturedPayloads.length;
            await portal.call("sendMessage", { sessionId: ded2.sessionId, prompt: "LOAD_DEPLOYMENT_SKILL" }, ALICE_AUTH);
            await waitTurn(ded2.sessionId, beforeSkillSeq);
            const skillPayload = capturedPayloads.slice(beforeSkillIdx).join("\n");
            expect(skillPayload).toContain(`DEPLOYMENT_SKILL_BODY_${runId}`);
            expect(skillPayload).not.toContain(deploymentSkillDir);

            // Snapshot dir is removed when session is deleted/released
            await portal.call("deleteSession", { sessionId: ded1.sessionId }, ALICE_AUTH);
            await new Promise((r) => setTimeout(r, 400));
            expect(fs.existsSync(snapRoot)).toBe(false);
        } finally {
            if (prevEnvSecret === undefined) delete process.env.PS_S1_WORKER_ENV_CANARY;
            else process.env.PS_S1_WORKER_ENV_CANARY = prevEnvSecret;
            await portal.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            await svc.close().catch(() => {});
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }, 90_000);
});
