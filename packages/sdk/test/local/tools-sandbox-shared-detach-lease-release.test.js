/**
 * Real-PostgreSQL test for delta2 follow-up:
 * After a Shared sandbox member detaches (with OR without having run a tool call)
 * or is deleted, its held worker checkout lease is released immediately so
 * deleteToolsSandbox completes cleanly to compute_state="deleted" without waiting
 * up to 40 minutes for lease TTL expiry.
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
import { startCleanupDriver } from "../helpers/tools-sandbox-cleanup-driver.mjs";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PortalRuntime } from "../../../app/web/runtime.js";

const require = createRequire(import.meta.url);
const pg = require("pg");

const DATABASE_URL = process.env.DATABASE_URL;
const runId = crypto.randomBytes(4).toString("hex");
const getEnv = useSuiteEnv(import.meta.url, "tsbx_detrel");   // drops its schemas at the end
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
    authorization: { allowed: true, role: "user", reason: "detach-release-test", matchedGroups: [] },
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

describe("Shared member detach releases worker checkout lease immediately (no 40-minute delete stall)", () => {
    it("detaching both a tool-running member and a text-only member releases their worker leases so deleteToolsSandbox reaches deleted and removes the clean checkout immediately", async () => {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-detrel-")));
        const upstream = path.join(tmp, "upstream.git");
        const seedWork = path.join(tmp, "seed-work");
        const gitRoot = path.join(tmp, "git");
        const homeRoot = path.join(tmp, "home");
        const sharedRoot = path.join(tmp, "shared");
        const artifactDir = path.join(tmp, "artifacts");
        const stateDir = path.join(tmp, "session-state");
        for (const d of [gitRoot, path.join(homeRoot, "users", "alice_dev.local"), sharedRoot, artifactDir, stateDir]) {
            fs.mkdirSync(d, { recursive: true });
        }
        for (const d of [gitRoot, homeRoot, sharedRoot]) {
            fs.writeFileSync(path.join(d, MARKER_FILE), "ok\n");
        }

        execFileSync("git", ["init", "--bare", "-b", "main", upstream], { stdio: "ignore" });
        execFileSync("git", ["clone", upstream, seedWork], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "config", "user.email", "test@example.com"], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "config", "user.name", "Test"], { stdio: "ignore" });
        fs.writeFileSync(path.join(seedWork, "README.md"), "clean\n");
        execFileSync("git", ["-C", seedWork, "add", "README.md"], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "commit", "-m", "init"], { stdio: "ignore" });
        execFileSync("git", ["-C", seedWork, "push", "origin", "HEAD:refs/heads/main"], { stdio: "ignore" });

        const HOST_TOKEN = "detrel-host-tok";
        const svc = createRepoService({
            root: gitRoot,
            rootName: "git",
            stateFile: path.join(tmp, "repo-state.json"),
            hostToken: HOST_TOKEN,
            isWorkerAlive: async () => true,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { app: { remote: upstream } },
            log: () => {},
        });
        await svc.prepare();
        const serviceUrl = await svc.listen(0, "127.0.0.1");

        const model = await startScriptedModel({
            respond: (body, pos) => {
                const text = String((body.messages ?? []).filter((m) => m.role === "user").at(-1)?.content ?? "");
                if (text.includes("RUN_TOOL") && pos.step === 0) {
                    return { tools: [{ name: "bash", args: { command: "echo TOOL_OK", description: "read-only echo" } }] };
                }
                return { content: text.includes("RUN_TOOL") ? "TOOL_DONE" : "TEXT_ONLY_DONE" };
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
            workerNodeId: `detrel-worker-${runId}`,
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            artifactStore,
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

        const sqlPool = new pg.Pool({ connectionString: DATABASE_URL });
        const waitForIdle = async (sessionId) => {
            const deadline = Date.now() + 30_000;
            while (Date.now() < deadline) {
                const evs = await portal.transport.mgmt.getSessionEvents(sessionId, 0, 100);
                const row = await portal.transport.mgmt.getSession(sessionId);
                const st = row?.status ?? row?.state;
                if (evs.some((e) => e.eventType === "assistant.message") && (st === "idle" || st === "completed")) {
                    return;
                }
                await new Promise((r) => setTimeout(r, 100));
            }
            throw new Error(`Timed out waiting for turn on ${sessionId}`);
        };

        let cleanupDriver = null;
        try {
            const box = await portal.call("createToolsSandbox", {
                name: "detach-release-box",
                profileId: "proc-runtime24",
                idempotencyKey: `detrel-box-${runId}`,
                workspace: { root: "git", folder: "app" },
            }, ALICE_AUTH);
            const checkoutDir = path.join(gitRoot, "sandboxes", box.sandboxId, "app");
            expect(fs.existsSync(checkoutDir)).toBe(true);

            // Member A runs a sandbox tool call (acquires compute -> detach creates scope=session cleanup)
            const sessA = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            }, ALICE_AUTH);
            await portal.call("sendMessage", { sessionId: sessA.sessionId, prompt: "RUN_TOOL" }, ALICE_AUTH);
            await waitForIdle(sessA.sessionId);

            // Member B runs a text-only turn (attaches sandbox checkout on worker, NO compute acquire -> detach skips scope=session cleanup)
            const sessB = await portal.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            }, ALICE_AUTH);
            await portal.call("sendMessage", { sessionId: sessB.sessionId, prompt: "TEXT_ONLY" }, ALICE_AUTH);
            await waitForIdle(sessB.sessionId);

            // Detach both members (neither session is deleted!)
            let detail = await portal.call("getToolsSandbox", { sandboxId: box.sandboxId }, ALICE_AUTH);
            await portal.call("detachToolsSandboxSession", {
                sandboxId: box.sandboxId,
                sessionId: sessA.sessionId,
                version: detail.version,
            }, ALICE_AUTH);
            detail = await portal.call("getToolsSandbox", { sandboxId: box.sandboxId }, ALICE_AUTH);
            await portal.call("detachToolsSandboxSession", {
                sandboxId: box.sandboxId,
                sessionId: sessB.sessionId,
                version: detail.version,
            }, ALICE_AUTH);

            // Wait until both members are no longer active/detaching
            cleanupDriver = startCleanupDriver(worker, { everyMs: 200 });
            const detachDeadline = Date.now() + 15_000;
            while (Date.now() < detachDeadline) {
                detail = await portal.call("getToolsSandbox", { sandboxId: box.sandboxId }, ALICE_AUTH);
                const live = (detail.members ?? []).filter((m) => m.membershipState === "active" || m.membershipState === "detaching");
                if (live.length === 0) break;
                await new Promise((r) => setTimeout(r, 100));
            }
            expect((detail.members ?? []).filter((m) => m.membershipState === "active" || m.membershipState === "detaching")).toEqual([]);

            // Delete the now-empty Shared sandbox -> MUST reach deleted promptly (not stall on active worker leases!)
            await portal.call("deleteToolsSandbox", {
                sandboxId: box.sandboxId,
                version: detail.version,
            }, ALICE_AUTH);

            const delDeadline = Date.now() + 12_000;
            let state = null;
            while (Date.now() < delDeadline) {
                const { rows: [r] } = await sqlPool.query(
                    `SELECT compute_state FROM "${SCHEMA}".tools_sandboxes WHERE sandbox_id = $1`,
                    [box.sandboxId],
                );
                state = r?.compute_state ?? null;
                if (state === "deleted") break;
                await new Promise((r) => setTimeout(r, 150));
            }
            const { rows: cleanupRows } = await sqlPool.query(
                `SELECT scope, status, attempts, last_error_code, last_error_message
                   FROM "${SCHEMA}".tools_sandbox_cleanup WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            expect(state, `Sandbox stuck in ${state}; cleanup=${JSON.stringify(cleanupRows)}`).toBe("deleted");
            expect(fs.existsSync(checkoutDir)).toBe(false);
        } finally {
            await cleanupDriver?.stop().catch(() => {});
            await sqlPool.end().catch(() => {});
            await portal.stop().catch(() => {});
            await worker.stop().catch(() => {});
            await provider.disposeAll().catch(() => {});
            await model.close().catch(() => {});
            await svc.close().catch(() => {});
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }, 90_000);
});
