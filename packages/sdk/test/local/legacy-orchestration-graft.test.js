/**
 * End-to-end verification of scripts/enable-legacy-orchestrations.mjs:
 *   1. Copies the current repository working tree into an isolated temp folder
 *      (leaving the checkout untouched).
 *   2. Runs `node scripts/enable-legacy-orchestrations.mjs --ref waldemort/archive-tui-and-legacy-orchestrations --min 1.0.47`.
 *   3. Compiles `pilotswarm-sdk` (`npm run build --workspace=pilotswarm-sdk`).
 *   4. Imports the compiled legacy-enabled SDK and proves real 1.0.47 (using
 *      restored legacy lifecycle activities) and 1.0.64 sessions execute turns
 *      and upgrade cleanly onto 1.0.86 via versionedContinueAsNew on real PG/Duroxide.
 *
 * Run: npx vitest run test/local/legacy-orchestration-graft.test.js
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { FIXTURE_MODEL, FIXTURE_PROVIDER, FIXTURE_QUALIFIED_MODEL, registerScriptedProvider } from "../helpers/scripted-workers.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";

const TIMEOUT = 300_000;
const TURN_TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ARCHIVE_REF = "waldemort/archive-tui-and-legacy-orchestrations";
const UPGRADED_MODEL_NAME = "fixture-model-v2";
const UPGRADED_QUALIFIED_MODEL = `${FIXTURE_PROVIDER}:${UPGRADED_MODEL_NAME}`;

function resolveLocalArchiveSha() {
    for (const ref of [ARCHIVE_REF, `refs/heads/${ARCHIVE_REF}`, `refs/remotes/origin/${ARCHIVE_REF}`]) {
        try {
            const sha = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
                cwd: REPO_ROOT,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
            }).trim();
            if (sha) return sha;
        } catch {
            // Try next ref
        }
    }
    return null;
}

function createTempRepoCopy() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-legacy-graft-"));
    // I5: build a completely isolated scratch copy in /tmp without ever running
    // `git worktree add` against REPO_ROOT or mutating the checkout's git metadata.
    for (const rel of ["package.json", "tsconfig.json", "scripts/enable-legacy-orchestrations.mjs"]) {
        const src = path.join(REPO_ROOT, rel);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst);
    }
    const sdkSrc = path.join(REPO_ROOT, "packages/sdk");
    const sdkDst = path.join(tmpDir, "packages/sdk");
    fs.mkdirSync(sdkDst, { recursive: true });
    for (const entry of ["package.json", "tsconfig.json", "src", "api", "plugins"]) {
        const src = path.join(sdkSrc, entry);
        if (!fs.existsSync(src)) continue;
        fs.cpSync(src, path.join(sdkDst, entry), { recursive: true });
    }

    // Initialize an isolated git repository inside tmpDir and import ONLY the
    // archive commit (from local objects if present, or fetched depth=1 from origin
    // in shallow CI checkouts).
    execFileSync("git", ["init", "-q"], { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"] });
    const localSha = resolveLocalArchiveSha();
    if (localSha) {
        execFileSync(
            "git",
            ["fetch", "--no-tags", "--depth=1", REPO_ROOT, `${localSha}:refs/remotes/origin/${ARCHIVE_REF}`],
            { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"] },
        );
    } else {
        const originUrl = execFileSync("git", ["remote", "get-url", "origin"], {
            cwd: REPO_ROOT,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        execFileSync(
            "git",
            ["fetch", "--no-tags", "--depth=1", originUrl, `refs/heads/${ARCHIVE_REF}:refs/remotes/origin/${ARCHIVE_REF}`],
            { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"] },
        );
    }

    // Reuse installed node_modules from the repo root for fast offline tsc compilation.
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");
    return tmpDir;
}

function removeTempRepoCopy(tmpDir) {
    if (!tmpDir) return;
    fs.rmSync(tmpDir, { recursive: true, force: true });
}

async function waitForCondition(check, timeoutMs = 60_000, intervalMs = 250) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await check();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Condition did not become truthy within ${timeoutMs}ms`);
}

describe("legacy-enabled orchestration graft build (scripts/enable-legacy-orchestrations.mjs)", () => {
    it("grafts 1.0.47..1.0.81, compiles pilotswarm-sdk, and replays + upgrades 1.0.47 and 1.0.64 onto 1.0.86", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        let tmpDir;
        let model;
        let worker;
        let client;
        let mgmt;
        let catalog;
        try {
            tmpDir = createTempRepoCopy();

            // 1. Run the graft script against the isolated copy
            const graftOut = execFileSync(
                process.execPath,
                [
                    path.join(tmpDir, "scripts/enable-legacy-orchestrations.mjs"),
                    "--ref", ARCHIVE_REF,
                    "--min", "1.0.47",
                    "--repo-root", tmpDir,
                ],
                { cwd: tmpDir, encoding: "utf8" },
            );
            expect(graftOut).toContain("Restored range:      1.0.47..1.0.81");
            expect(graftOut).toContain("Compatibility floor: 1.0.47");
            expect(graftOut).toContain("restored dehydrateSession, needsHydrationSession, checkpointSession");

            // 2. Compile pilotswarm-sdk in the grafted copy
            execFileSync("npm", ["run", "build", "--workspace=pilotswarm-sdk"], {
                cwd: tmpDir,
                stdio: ["ignore", "pipe", "pipe"],
                encoding: "utf8",
            });

            // 3. Load the freshly compiled grafted SDK
            const graftedDistUrl = pathToFileURL(path.join(tmpDir, "packages/sdk/dist/index.js")).href;
            const grafted = await import(graftedDistUrl);

            expect(grafted.DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION).toBe("1.0.47");
            expect(grafted.DURABLE_SESSION_ORCHESTRATION_REGISTRY.map((r) => r.version)).toContain("1.0.47");
            expect(grafted.DURABLE_SESSION_ORCHESTRATION_REGISTRY.map((r) => r.version)).toContain("1.0.64");
            expect(grafted.DURABLE_SESSION_ORCHESTRATION_REGISTRY.map((r) => r.version)).toContain("1.0.86");
            expect(grafted.DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS.map((r) => r.version)).toEqual(
                Array.from({ length: 21 }, (_, idx) => `1.0.${26 + idx}`),
            );
            expect(grafted.isRetiredSessionOrchestrationVersion("1.0.47")).toBe(false);
            expect(grafted.isRetiredSessionOrchestrationVersion("1.0.64")).toBe(false);
            expect(grafted.isRetiredSessionOrchestrationVersion("1.0.46")).toBe(true);

            // 4. Boot a real grafted worker + client + scripted model and replay + upgrade 1.0.47 & 1.0.64
            model = await startScriptedModel({
                respond: (body, position) => {
                    const text = position.lastUserText || "";
                    if (text.includes("GRAFT_TURN1")) {
                        const v = text.match(/V=(1\.0\.\d+)/)?.[1] ?? "unknown";
                        return { content: `GRAFT_OK:${v}` };
                    }
                    if (text.includes(`Continue on ${UPGRADED_QUALIFIED_MODEL}`)) {
                        return { content: `GRAFT_SWITCH_ACK:${body.model}` };
                    }
                    if (text.includes("GRAFT_TURN2_UPGRADED")) {
                        const v = text.match(/V=(1\.0\.\d+)/)?.[1] ?? "unknown";
                        return { content: `GRAFT_UPGRADED:${v}:model=${body.model}` };
                    }
                    return { content: "GRAFT_FALLBACK" };
                },
            });

            const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl, {
                extraModels: [UPGRADED_MODEL_NAME],
            });
            catalog = await createCatalog(env);

            worker = new grafted.PilotSwarmWorker({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                sessionStateDir: env.sessionStateDir,
                workerNodeId: "grafted-legacy-worker",
                disableManagementAgents: true,
                logLevel: "error",
                modelProvidersPath,
            });
            await worker.start();

            client = new grafted.PilotSwarmClient({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
            });
            await client.start();

            mgmt = new grafted.PilotSwarmManagementClient({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
            });
            await mgmt.start();

            const duroxideClient = client._getDuroxideClient();

            for (const version of ["1.0.47", "1.0.64"]) {
                client._startSessionsAt(version);
                const session = await client.createSession({ model: FIXTURE_QUALIFIED_MODEL });
                const orchId = `session-${session.sessionId}`;

                const turn1 = await session.sendAndWait(`GRAFT_TURN1 V=${version}`, TURN_TIMEOUT);
                expect(turn1, `grafted ${version} turn 1`).toBe(`GRAFT_OK:${version}`);

                const beforeInfo = await duroxideClient.getInstanceInfo(orchId);
                expect(beforeInfo?.orchestrationVersion, `grafted ${version} running version`).toBe(version);

                // M4: confirm 1.0.47 actually scheduled the restored legacy <=1.0.57 lifecycle activity.
                if (version === "1.0.47") {
                    const exec1History = await duroxideClient.readExecutionHistory(orchId, 1);
                    const scheduledLegacyActivities = exec1History.filter(
                        (event) => event.kind === "ActivityScheduled"
                            && /needsHydrationSession|dehydrateSession|checkpointSession/.test(String(event.data ?? "")),
                    );
                    expect(
                        scheduledLegacyActivities.length,
                        "1.0.47 must schedule restored legacy lifecycle activity (needsHydrationSession/dehydrateSession/checkpointSession)",
                    ).toBeGreaterThan(0);
                }

                // Trigger continue-as-new upgrade onto 1.0.86 and wait until the upgraded
                // execution has settled back to idle (1.0.64 runs a forceContinuePrompt
                // model-switch turn `GRAFT_SWITCH_ACK:...` on 1.0.86 before idling).
                await mgmt.setSessionModel(session.sessionId, UPGRADED_QUALIFIED_MODEL);

                await waitForCondition(async () => {
                    const info = await duroxideClient.getInstanceInfo(orchId);
                    const execs = await duroxideClient.listExecutions(orchId);
                    if (info?.orchestrationVersion !== grafted.DURABLE_SESSION_LATEST_VERSION || execs.length < 2) {
                        return false;
                    }
                    const row = await catalog.getSession(session.sessionId);
                    const sInfo = await session.getInfo();
                    if (row?.state !== "idle" || sInfo?.status !== "idle") {
                        return false;
                    }
                    if (version === "1.0.64") {
                        if (row?.model !== UPGRADED_QUALIFIED_MODEL) return false;
                        const events = await catalog.getSessionEvents(session.sessionId);
                        return events.some(
                            (ev) => ev.eventType === "assistant.message"
                                && String(ev.data?.content ?? "").includes(`GRAFT_SWITCH_ACK:${UPGRADED_MODEL_NAME}`),
                        );
                    }
                    return true;
                }, 90_000, 300);

                const executions = await duroxideClient.listExecutions(orchId);
                expect(executions.length, `grafted ${version} continue-as-new executions`).toBeGreaterThanOrEqual(2);

                const turn2 = await session.sendAndWait(`GRAFT_TURN2_UPGRADED V=${version}`, TURN_TIMEOUT);
                // 1.0.47 pre-dated CMS updateSessionModel on set_model, whereas 1.0.64 persists the new model.
                const expectedModel = version === "1.0.47" ? FIXTURE_MODEL : UPGRADED_MODEL_NAME;
                expect(turn2, `grafted ${version} turn 2 on 1.0.86`).toBe(
                    `GRAFT_UPGRADED:${version}:model=${expectedModel}`,
                );
                const afterInfo = await duroxideClient.getInstanceInfo(orchId);
                expect(afterInfo?.orchestrationVersion).toBe(grafted.DURABLE_SESSION_LATEST_VERSION);
            }
        } finally {
            await mgmt?.stop?.();
            await client?.stop?.();
            await worker?.stop?.();
            await catalog?.close?.();
            await model?.close?.();
            removeTempRepoCopy(tmpDir);
        }
    });
});
