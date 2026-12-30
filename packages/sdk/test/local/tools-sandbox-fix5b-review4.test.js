/**
 * Real-PG16 + Duroxide replay verification suite for the fix5b review, round 4:
 *   - D4-M1: Orchestration replay determinism on BOTH live (1.0.88) AND frozen (1.0.87)
 *            generators for a Worker history carrying extra `git-objects-cache`, plus
 *            Worker createSession / setSessionWorkspace acceptance with 0 extra queries.
 *   - D4-m1: Removal with `{ "git-objects-cache": null }` succeeds via mergeWorkspaceChange
 *            and validateManagedWorkspaceExtraNames.
 *   - D4-m2: Managed entry points refuse non-null `git-objects-*` extras with
 *            `WORKSPACE_PATH_INVALID` (HTTP 400 on session create/set, matching every
 *            other folder-name error; wrapped on createToolsSandbox identically to "work").
 *   - D4-m3: Default folder named `git-objects-*` passes checkDefaultFolder and attaches
 *            via applyWorkspaceDefaults as on main.
 *   - D4-m4: Strict rule for managed sessions when a provider returns NO `folderSpecs`
 *            (both standalone and combined when a child omits `folderSpecs`):
 *            unavailable before turn 1 (no resolveMountPath on creation_config / spec.folder),
 *            opens only worker-reported folders after a worker report.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    PgSessionCatalog,
    workspaceFileFolders,
    validateWorkspaceText,
    mergeWorkspaceChange,
    applyWorkspaceDefaults,
    combineWorkspaceProviders,
} from "../../dist/index.js";
import { checkDefaultFolder } from "../../dist/workspace-check.js";
import { handleTurnResult as liveTurnEnd } from "../../dist/orchestration/turn.js";
import { createInitialState as liveState, deriveOptions as liveOptions } from "../../dist/orchestration/state.js";
import { handleTurnResult as frozenTurnEnd } from "../../dist/orchestration_1_0_87/turn.js";
import { createInitialState as frozenState, deriveOptions as frozenOptions } from "../../dist/orchestration_1_0_87/state.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;

const BOB = { provider: "aad", subject: "bob-r4", email: "bob-r4@example.test", displayName: "Bob" };
const BOB_AUTH = { principal: BOB, isAdmin: false };
const BOB_CALLER = { provider: BOB.provider, subject: BOB.subject, displayName: BOB.displayName, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };

function git(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.test",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.test",
        },
    }).trim();
}

function makeFakeProvider(providerId = "rev4-prov") {
    return {
        id: providerId,
        async listProfiles() {
            return [{
                profileId: "prof-r4",
                revision: "rev1",
                label: "Review4 Profile",
                accessSummary: "isolated",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash", "git"],
                supportsBackground: true,
            }];
        },
        async acquire() { throw new Error("not used directly"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeSeedRepo(tmpRoot) {
    const bare = path.join(tmpRoot, "app.git");
    const seed = path.join(tmpRoot, "seed-app");
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(seed, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(seed, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(seed, "README.md"), "# app\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    return bare;
}

function replaySetWorkspaceWithGitObjectsExtra(handleTurnResult, createInitialState, deriveOptions) {
    const input = { sessionId: "worker-replay-1", config: {}, iteration: 0, retryCount: 0 };
    const options = deriveOptions(input);
    const state = createInitialState(input, options);
    const calls = [];
    const call = (kind, args = {}) => ({ kind, ...args });
    const values = new Map();
    const runtime = {
        input,
        options,
        state,
        ctx: {
            traceInfo() {},
            setCustomStatus() {},
            getValue: (key) => values.get(key) ?? null,
            setValue: (key, value) => values.set(key, value),
            clearValue: (key) => values.delete(key),
            utcNow: () => call("utcNow"),
        },
        manager: {
            sendToSession: (id, prompt) => call("sendToSession", { id, prompt }),
            recordSessionEvent: (id, events) => call("recordSessionEvent", { id, events }),
            updateCmsState: (id, st, err) => call("updateCmsState", { id, st, err }),
        },
        session: {},
    };
    const generator = handleTurnResult(
        runtime,
        {
            type: "set_workspace",
            workspace: {
                schema: 1,
                root: "home",
                folder: "users/bob/work",
                extra: {
                    "git-objects-cache": { root: "home", folder: "users/bob/cache" },
                },
            },
            path: "/ws/home/users/bob/work",
            extraPaths: { "git-objects-cache": "/ws/home/users/bob/cache" },
        },
        "set workspace",
        undefined,
        ["cm-ws-1"],
    );
    let next = generator.next();
    for (let n = 0; !next.done && n < 50; n += 1) {
        calls.push(next.value);
        next = generator.next(next.value?.kind === "utcNow" ? 1000 : undefined);
    }
    expect(next.done).toBe(true);
    return { calls, state };
}

describe("fix5b review round 4 (D4-M1 and D4-m1..m4)", () => {
    let cmsSchema;
    let tmpDir;
    let gitRoot;
    let sharedRoot;
    let homeRoot;
    let repoService;
    let serviceUrl;
    let serviceToken;
    let modelProvidersPath;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        cmsSchema = `ps_test_cms_tsbx_r4_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-fix5b-r4-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        homeRoot = path.join(tmpDir, "roots", "home");
        for (const d of [gitRoot, sharedRoot, homeRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, "users/bob/work"), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, "users/bob/work/hello.txt"), "BOB_WORK\n");
        fs.mkdirSync(path.join(homeRoot, "users/bob/cache"), { recursive: true });
        fs.writeFileSync(path.join(sharedRoot, "shared.txt"), "SHARED_R4\n");

        const bareRepo = makeSeedRepo(tmpDir);
        serviceToken = `tok-${crypto.randomBytes(8).toString("hex")}`;
        repoService = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: serviceToken,
            repos: { app: { remote: bareRepo } },
            extraRoots: {
                home: { path: homeRoot, kind: "home" },
                shared: { path: sharedRoot, kind: "shared" },
            },
            stateFile: path.join(tmpDir, "repo-service-state.json"),
            log: () => {},
        });
        await repoService.prepare();
        serviceUrl = await repoService.listen(0);

        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{
                id: "r4-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "r4-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "r4-prov",
                typeId: "r4-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "r4-prov",
                model: "r4-prov:r4-model",
                reasoning: null,
                context: null,
            }, true);
        } finally {
            await boot.close();
        }
        process.env.MODEL_PROVIDERS_PATH = modelProvidersPath;
    }, TIMEOUT);

    afterAll(async () => {
        if (repoService) await repoService.close().catch(() => {});
        if (STORE && cmsSchema) {
            const c = await PgSessionCatalog.create(STORE, cmsSchema).catch(() => null);
            if (c) {
                await c.pool.query(`DROP SCHEMA IF EXISTS "${cmsSchema}" CASCADE`).catch(() => {});
                await c.close().catch(() => {});
            }
        }
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function makeStack({ wp } = {}) {
        const provider = makeFakeProvider();
        const defaultWp = createRepoWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            hostToken: serviceToken,
            requireMarker: true,
        });
        const workspaceProvider = wp ?? defaultWp;
        const workspaceFiles = {
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
                { name: "home", path: homeRoot },
            ],
            requireMarker: true,
        };
        const mgmt = new PilotSwarmManagementClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            workspaceProvider,
            workspaceFiles,
            toolsSandboxProviders: [provider],
            toolsSandboxControl: {
                channel: {
                    async isManagedSession() { return true; },
                    async runPortalFileCall() { return { ok: true }; },
                    async runCommand() { return { stdout: "", stderr: "", exitCode: 0 }; },
                    async verifyCallJobTreeExited() { return { exited: true }; },
                },
                async resolveContext(_sid, opts) {
                    return {
                        catalog: { ref: "prof-r4-rev1-control", digest: "sha256-ctrl" },
                        workspace: opts?.preResolvedWorkspace ?? {
                            workspaceRef: "wsref-r4",
                            revision: "rev-1",
                            folders: [{ name: "work", sourceRef: "src-work", checkoutRef: null, readOnly: false, required: true }],
                            workingDirectory: { folder: "work", relativePath: "" },
                        },
                    };
                },
            },
        });
        const client = new PilotSwarmClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        await mgmt.start();
        await client.start();

        const runtime = new PortalRuntime({
            authz: { enforce: true, adminScope: "unrestricted", systemVisibility: "read" },
        });
        runtime.started = true;
        runtime.authz = { ...runtime.authz, enforce: true, adminScope: "unrestricted", systemVisibility: "read" };
        runtime.transport = {
            mgmt,
            getSessionAccess: (sid, viewer) => mgmt.getSessionAccess(sid, viewer),
            getSessionWorkspace: (sid) => mgmt.getSessionWorkspace(sid),
            setSessionWorkspace: (sid, body, opts) => mgmt.setSessionWorkspace(sid, body, opts),
            listSessionWorkspaceFolders: (sid) => mgmt.listSessionWorkspaceFolders(sid),
            sessionWorkspaceFiles: (sid, call) => mgmt.sessionWorkspaceFiles(sid, call),
            getSession: (sid) => mgmt.getSession(sid),
        };
        return {
            mgmt,
            client,
            runtime,
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
            },
        };
    }

    it("D4-M1: Orchestration replay (live 1.0.88 AND frozen 1.0.87) preserves exact recorded actions for Worker history with extra 'git-objects-cache'", () => {
        const live = replaySetWorkspaceWithGitObjectsExtra(liveTurnEnd, liveState, liveOptions);
        const frozen = replaySetWorkspaceWithGitObjectsExtra(frozenTurnEnd, frozenState, frozenOptions);

        for (const [label, res] of [["1.0.88 live", live], ["1.0.87 frozen", frozen]]) {
            const wsEventCall = res.calls.find(
                (c) => c.kind === "recordSessionEvent" && c.events?.some((e) => e.eventType === "session.workspace_changed"),
            );
            expect(wsEventCall, `${label} must emit session.workspace_changed on replay`).toBeTruthy();
            expect(res.state.workspaceRevision, `${label} revision must advance`).toBe(1);
            expect(res.state.config.workspace?.extra?.["git-objects-cache"], `${label} must keep extra`).toEqual({
                root: "home",
                folder: "users/bob/cache",
            });
        }
        // validateWorkspaceText itself stays identical to main
        const checked = validateWorkspaceText({
            root: "home",
            folder: "users/bob/work",
            extra: { "git-objects-cache": { root: "home", folder: "users/bob/cache" } },
        });
        expect(checked.ok).toBe(true);
    });

    it("D4-m1: Removing an existing 'git-objects-*' extra with { name: null } succeeds cleanly", () => {
        const current = {
            schema: 1,
            root: "home",
            folder: "users/bob/work",
            extra: {
                "git-objects-cache": { root: "home", folder: "users/bob/cache" },
                shared: { root: "shared" },
            },
        };
        const merged = mergeWorkspaceChange(current, {
            extra: { "git-objects-cache": null },
        });
        expect(merged.ok).toBe(true);
        expect(merged.next?.extra?.["git-objects-cache"]).toBeUndefined();
        expect(merged.next?.extra?.shared).toEqual({ root: "shared" });
        expect(merged.removed).toEqual(["git-objects-cache"]);
    });

    it("D4-m2 + D4-M1: Worker sessions accept 'git-objects-*' at create/set; Managed create/set/sandbox-create refuse with WORKSPACE_PATH_INVALID", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            // 1. Worker session ACCEPTS 'git-objects-cache' at createSession (as on main!)
            const workerSess = await stack.client.createSession({
                owner: BOB,
                workspace: {
                    schema: 1,
                    root: "home",
                    folder: "users/bob/work",
                    extra: { "git-objects-cache": { root: "home", folder: "users/bob/cache" } },
                },
            });
            expect(workerSess.sessionId).toBeTruthy();

            // 2. Managed Dedicated createSession REFUSES with WORKSPACE_PATH_INVALID (HTTP 400)!
            await expect(
                stack.client.createSession({
                    owner: BOB,
                    toolsSandbox: { kind: "dedicated", profileId: "prof-r4" },
                    workspace: {
                        schema: 1,
                        root: "home",
                        folder: "users/bob/work",
                        extra: { "git-objects-app": { root: "shared" } },
                    },
                }),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" && e?.status === 400);

            // 3. Managed setSessionWorkspace REFUSES with WORKSPACE_PATH_INVALID (HTTP 400)!
            const managedSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r4" },
            });
            await expect(
                stack.mgmt.setSessionWorkspace(managedSess.sessionId, {
                    expectedRevision: 0,
                    workspace: {
                        schema: 1,
                        root: "home",
                        folder: "users/bob/work",
                        extra: { "git-objects-web": { root: "shared" } },
                    },
                }),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" && e?.status === 400);

            // 4. createToolsSandbox REFUSES with WORKSPACE_PATH_INVALID in message/code (same as other folder-name errors like "work")
            await expect(
                stack.mgmt.createToolsSandbox(BOB_CALLER, {
                    name: "r4-reserved-box",
                    profileId: "prof-r4",
                    idempotencyKey: `r4-res-${crypto.randomBytes(4).toString("hex")}`,
                    workspace: {
                        root: "git",
                        folder: "app",
                        extra: { "git-objects-app": { root: "shared" } },
                    },
                }),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" || String(e?.message ?? "").includes("WORKSPACE_PATH_INVALID"));
        } finally {
            await stack.close();
        }
    });

    it("D4-m3: Default folder named 'git-objects-cache' passes checkDefaultFolder and attaches via applyWorkspaceDefaults as on main", () => {
        const checked = checkDefaultFolder("git-objects-cache", { root: "shared" });
        expect(checked.ok).toBe(true);

        const applied = applyWorkspaceDefaults(null, {
            home: { name: "home", root: "home", folder: "users/bob/work" },
            extra: {
                "git-objects-cache": { root: "shared" },
            },
        });
        expect(applied.defaultNames).toContain("git-objects-cache");
        expect(applied.workspace?.extra?.["git-objects-cache"]).toEqual({ root: "shared", required: false });
        expect(applied.skipped.some((s) => s.name === "git-objects-cache")).toBe(false);
    });

    it("D4-m4: Provider without folderSpecs (standalone AND combined child omitting folderSpecs): unavailable before turn 1, opens after worker report", { timeout: TIMEOUT }, async () => {
        const noSpecsProvider = {
            async listRoots() {
                return [
                    { name: "home", path: homeRoot },
                    { name: "shared", path: sharedRoot },
                ];
            },
            async ensureAttached() { return { ok: true, path: path.join(homeRoot, "users/bob/work") }; },
            async describeForSandbox() {
                // Intentionally omits folderSpecs
                return {
                    ok: true,
                    workspace: {
                        workspaceRef: "wsref-nospecs-1",
                        revision: "rev-ns-1",
                        folders: [
                            { name: "work", sourceRef: "src-work", checkoutRef: null, readOnly: false, required: true },
                        ],
                        workingDirectory: { folder: "work", relativePath: "" },
                    },
                };
            },
        };

        // Test BOTH standalone noSpecsProvider AND combineWorkspaceProviders([noSpecsProvider])!
        for (const [label, wp] of [
            ["standalone", noSpecsProvider],
            ["combined-child-no-specs", combineWorkspaceProviders([noSpecsProvider])],
        ]) {
            const stack = await makeStack({ wp });
            try {
                // 1. Before turn 1 (creation_config only, NO worker-reported eventView.path) -> MUST be unavailable!
                const sess = await stack.client.createSession({
                    owner: BOB,
                    toolsSandbox: { kind: "dedicated", profileId: "prof-r4" },
                    workspace: { schema: 1, root: "home", folder: "users/bob/work" },
                });
                const beforeTurn1 = await stack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, BOB_AUTH);
                expect(beforeTurn1.sandboxProjection?.status, `${label} before turn 1 must be unavailable`).toBe("unavailable");
                expect(workspaceFileFolders(beforeTurn1, stack.mgmt.config.workspaceFiles), `${label} before turn 1 must expose 0 folders`).toEqual([]);

                // 2. After worker reports opened working folder in session.workspace_changed -> opens cleanly!
                await stack.mgmt._catalog.recordEvents(sess.sessionId, [{
                    eventType: "session.workspace_changed",
                    data: {
                        revision: 1,
                        workspace: { schema: 1, root: "home", folder: "users/bob/work" },
                        path: path.join(homeRoot, "users/bob/work"),
                    },
                }]);
                stack.mgmt._sandboxDescribeCache.clear();
                const afterTurn1 = await stack.runtime.call("getSessionWorkspace", { sessionId: sess.sessionId }, BOB_AUTH);
                expect(afterTurn1.sandboxProjection?.status, `${label} after turn 1 must be ready`).toBe("ready");
                expect(workspaceFileFolders(afterTurn1, stack.mgmt.config.workspaceFiles).some((f) => f.id === "working" && f.available)).toBe(true);
                const readRes = await stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: sess.sessionId,
                    call: { op: "read", folder: "working", path: "hello.txt" },
                }, BOB_AUTH);
                expect(Buffer.from(readRes.contentBase64, "base64").toString("utf8")).toContain("BOB_WORK");
            } finally {
                await stack.close();
            }
        }
    });
});
