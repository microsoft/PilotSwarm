/**
 * Real-PG16 verification suite for the fix5b review, round 3 (`delta3`, D3-B1):
 *   ONE rule for the whole Dedicated projection (success path AND failure path):
 *   every folder path the pane opens comes from the PROVIDER'S answer (`folderSpecs`)
 *   or from a WORKER-reported event (`eventView.extraPaths`). Never from `resolveMountPath`
 *   on an unchecked record value, and never by matching an internal provider folder name.
 *
 *   - Test 1: Repo-only uncombined provider attack: Bob's Dedicated session has working
 *     folder `sessions/<bob-tree>/app` and an undescribed extra named `git-objects-app`
 *     pointing to Alice's checkout (`sessions/<alice-tree>/web`). Describe succeeds with
 *     `[work, git-objects-app]`. Assert `extra:git-objects-app` is NOT listed in pane,
 *     NOT readable/listable/zippable via file API, NOT listed/readable via canvas, and
 *     NOT stored in `lastGood` (still unavailable after later transient outage).
 *   - Test 2: Custom Dedicated provider WITHOUT `folderSpecs`: opens ONLY the described
 *     working folder plus worker-reported extras (`eventView.extraPaths`); an undescribed
 *     extra matching an internal provider folder name (`provider-internal`) is NEVER
 *     opened or stored in `lastGood`.
 *   - Test 3: Combined provider (`home` + `repo`): returns `folderSpecs` for Dedicated,
 *     opens legitimate extras cleanly, and refuses foreign-tree extras with WORKSPACE_FORBIDDEN.
 *   - Test 4: Reserved provider dependency extra names (`git-objects-*`) are refused with
 *     `INVALID_INPUT` at `validateWorkspaceText`, `createSession`, `setSessionWorkspace`,
 *     and `createToolsSandbox`.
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
    isToolsSandboxError,
    workspaceFileFolders,
    validateWorkspaceText,
    combineWorkspaceProviders,
} from "../../dist/index.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createRepoWorkspaceProvider, createPlainRootProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider, personFolderName } from "../../examples/repo-workspaces/home-provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;

const ALICE = { provider: "aad", subject: "alice-r3", email: "alice-r3@example.test", displayName: "Alice" };
const BOB = { provider: "aad", subject: "bob-r3", email: "bob-r3@example.test", displayName: "Bob" };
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

function makeFakeProvider(providerId = "rev3-prov") {
    return {
        id: providerId,
        async listProfiles() {
            return [{
                profileId: "prof-r3",
                revision: "rev1",
                label: "Review3 Profile",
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

function makeSeedRepo(tmpRoot, repoName, secretLine) {
    const bare = path.join(tmpRoot, `${repoName}.git`);
    const seed = path.join(tmpRoot, `seed-${repoName}`);
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(seed, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(seed, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(seed, "README.md"), `# ${repoName}\n`);
    fs.writeFileSync(path.join(seed, "secret.txt"), `${secretLine}\n`);
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "init"]);
    git(seed, ["remote", "add", "origin", bare]);
    git(seed, ["push", "-u", "origin", "main"]);
    return bare;
}

function buildMinimalControlHost(recorded) {
    return {
        channel: {
            async isManagedSession() { return true; },
            async runPortalFileCall(req) {
                recorded.push({ kind: "file", ...req });
                return { ok: true };
            },
            async runCommand(req) {
                recorded.push({ kind: "command", ...req });
                return { stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false, truncated: false };
            },
            async verifyCallJobTreeExited() { return { exited: true }; },
        },
        async resolveContext(sessionId, opts) {
            return {
                catalog: { ref: "prof-r3-rev1-control", digest: "sha256-ctrl" },
                workspace: opts?.preResolvedWorkspace ?? {
                    workspaceRef: "wsref-fallback",
                    revision: "rev-1",
                    folders: [{ name: "work", sourceRef: "src-work", checkoutRef: "chk-work", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
    };
}

describe("fix5b review round 3 (delta3) — D3-B1", () => {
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
        cmsSchema = `ps_test_cms_tsbx_r3_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-fix5b-r3-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        homeRoot = path.join(tmpDir, "roots", "home");
        for (const d of [gitRoot, sharedRoot, homeRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        fs.writeFileSync(path.join(sharedRoot, "shared.txt"), "LEGIT_SHARED_FILE\n");
        fs.mkdirSync(path.join(homeRoot, `users/${personFolderName(BOB, false)}`), { recursive: true });

        const appBare = makeSeedRepo(tmpDir, "app", "BOB_APP_CONTENT");
        const webBare = makeSeedRepo(tmpDir, "web", "ALICE_WEB_SECRET_TOKEN");
        serviceToken = `tok-${crypto.randomBytes(8).toString("hex")}`;
        repoService = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: serviceToken,
            repos: {
                app: { remote: appBare },
                web: { remote: webBare },
            },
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
                id: "r3-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "r3-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "r3-prov",
                typeId: "r3-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "r3-prov",
                model: "r3-prov:r3-model",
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

    async function cloneRepo(repo, rootSessionId) {
        const res = await fetch(`${serviceUrl}/v1/clones`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
            body: JSON.stringify({ repo, rootSessionId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(`clone failed: ${JSON.stringify(data)}`);
        return data.workspace?.folder ?? data.checkout ?? data.folder;
    }

    async function makeStack({ mode = "repo-only", describeWrapper, customWp } = {}) {
        const provider = makeFakeProvider();
        let catalogRef = null;
        const repoOnlyWp = createRepoWorkspaceProvider({
            roots: [{ name: "git", path: gitRoot }],
            serviceUrls: { git: serviceUrl },
            hostToken: serviceToken,
            requireMarker: true,
        });
        const baseWp = customWp ?? (mode === "combined"
            ? combineWorkspaceProviders([
                createHomeProvider({
                    root: { name: "home", path: homeRoot },
                    serviceUrl,
                    hostToken: serviceToken,
                    getCatalog: () => catalogRef,
                    defaultExtras: ["shared"],
                }),
                createPlainRootProvider({
                    roots: [{ name: "shared", path: sharedRoot, readOnly: true }],
                    serviceUrl,
                    hostToken: serviceToken,
                    requireMarker: true,
                }),
                repoOnlyWp,
            ])
            : repoOnlyWp);
        const wp = describeWrapper
            ? {
                ...baseWp,
                describeForSandbox: (req) => describeWrapper(req, (r) => baseWp.describeForSandbox(r)),
            }
            : baseWp;

        const recordedCommands = [];
        const controlHost = buildMinimalControlHost(recordedCommands);
        const workspaceFiles = {
            roots: [
                { name: "git", path: gitRoot },
                { name: "shared", path: sharedRoot },
                { name: "home", path: homeRoot },
            ],
            requireMarker: true,
        };
        const canvasCommands = { allow: ["git", "cat"] };

        const mgmt = new PilotSwarmManagementClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            workspaceProvider: wp,
            workspaceFiles,
            canvasCommands,
            toolsSandboxProviders: [provider],
            toolsSandboxControl: controlHost,
        });
        const client = new PilotSwarmClient({
            store: STORE,
            cmsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [provider],
        });
        await mgmt.start();
        await client.start();
        catalogRef = mgmt._catalog;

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
            canvasWorkspace: (sid, slot, call) => mgmt.canvasWorkspace(sid, slot, call),
            getSession: (sid) => mgmt.getSession(sid),
        };

        return {
            mgmt,
            client,
            runtime,
            wp,
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
            },
        };
    }

    it("D3-B1 (1): Repo-only Dedicated describe-success NEVER opens undescribed extra matching provider folder name (git-objects-app -> Alice checkout) via pane, read, zip, canvas, or last-good", { timeout: TIMEOUT }, async () => {
        let failTransient = false;
        const stack = await makeStack({
            mode: "repo-only",
            describeWrapper: async (req, next) => {
                if (failTransient) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "transient outage", retryable: true };
                }
                return next(req);
            },
        });
        try {
            const aliceSess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            const aliceWebCheckout = await cloneRepo("web", aliceSess.sessionId);

            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            const bobAppCheckout = await cloneRepo("app", bobSess.sessionId);

            // Simulate a pre-existing / injected workspace record whose optional extra collides with
            // the repo provider's internal `git-objects-app` dependency folder while pointing at
            // Alice's checkout. Worker skipped the optional extra (no extraPaths["git-objects-app"]).
            await stack.mgmt._catalog.recordEvents(bobSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: {
                        schema: 1,
                        root: "git",
                        folder: bobAppCheckout,
                        extra: {
                            "git-objects-app": { root: "git", folder: aliceWebCheckout, required: false },
                        },
                    },
                    path: path.join(gitRoot, bobAppCheckout),
                },
            }]);

            await stack.mgmt._catalog.recordEvents(bobSess.sessionId, [{
                eventType: "session.canvas_updated",
                data: {
                    slot: 1,
                    rev: 1,
                    workspace: {
                        read: ["work/**", "git-objects-app/**"],
                        write: [],
                        watch: false,
                        commands: {},
                    },
                },
            }]);

            // 1. Describe SUCCEEDS for Bob's working folder (`work`), but MUST NOT open `extra:git-objects-app`!
            const view = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(view.sandboxProjection?.status).toBe("ready");
            expect(view.sandboxProjection?.workspace?.extra?.["git-objects-app"]).toBeUndefined();
            expect(view.sandboxProjection?.extraPaths?.["git-objects-app"]).toBeUndefined();

            // Pane list: has working folder, does NOT have extra:git-objects-app
            const pane = await stack.runtime.call("listSessionWorkspaceFolders", { sessionId: bobSess.sessionId }, BOB_AUTH);
            const paneFolders = pane.folders ?? pane;
            expect(paneFolders.some((f) => f.id === "working" && f.available)).toBe(true);
            expect(paneFolders.some((f) => f.id === "extra:git-objects-app")).toBe(false);

            // File API: list, read, and zip on extra:git-objects-app ALL FAIL
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "list", folder: "extra:git-objects-app", path: "" },
                }, BOB_AUTH),
            ).rejects.toThrow();
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "read", folder: "extra:git-objects-app", path: "secret.txt" },
                }, BOB_AUTH),
            ).rejects.toThrow();
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "zip", folder: "extra:git-objects-app", path: "" },
                }, BOB_AUTH),
            ).rejects.toThrow();

            // File-backed canvas: info omits git-objects-app and read rejects
            const canvasInfo = await stack.runtime.call("canvasWorkspace", {
                sessionId: bobSess.sessionId,
                slot: 1,
                call: { op: "info" },
            }, BOB_AUTH);
            expect(canvasInfo.folders.some((f) => f.name === "git-objects-app")).toBe(false);
            await expect(
                stack.runtime.call("canvasWorkspace", {
                    sessionId: bobSess.sessionId,
                    slot: 1,
                    call: { op: "read", path: "git-objects-app/secret.txt" },
                }, BOB_AUTH),
            ).rejects.toThrow();

            // 2. Last-good check: expire TTL cache and trigger transient provider outage ->
            //    last-good MUST STILL omit extra:git-objects-app!
            stack.mgmt._sandboxDescribeCache.clear();
            failTransient = true;
            const staleView = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(staleView.sandboxProjection?.stale).toBe(true);
            expect(staleView.sandboxProjection?.workspace?.extra?.["git-objects-app"]).toBeUndefined();
            expect(workspaceFileFolders(staleView, stack.mgmt.config.workspaceFiles).some((f) => f.id === "extra:git-objects-app")).toBe(false);
            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "read", folder: "extra:git-objects-app", path: "secret.txt" },
                }, BOB_AUTH),
            ).rejects.toThrow();
        } finally {
            await stack.close();
        }
    });

    it("D3-B1 (2): Custom Dedicated provider WITHOUT folderSpecs opens only the described working folder + worker-reported extras, never an undescribed name-colliding extra", { timeout: TIMEOUT }, async () => {
        let failTransient = false;
        const customWp = {
            async listRoots() {
                return [
                    { name: "git", path: gitRoot },
                    { name: "shared", path: sharedRoot },
                ];
            },
            async ensureAttached() { return { ok: true, path: gitRoot }; },
            async describeForSandbox() {
                if (failTransient) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "down", retryable: true };
                }
                // Deliberately omits folderSpecs and pins an internal folder named "dep-cache"
                return {
                    ok: true,
                    workspace: {
                        workspaceRef: "wsref-custom-no-specs",
                        revision: "rev-custom-1",
                        folders: [
                            { name: "work", sourceRef: "src-work", checkoutRef: "chk-work", readOnly: false, required: true },
                            { name: "dep-cache", sourceRef: "src-dep", checkoutRef: null, readOnly: true, required: true },
                        ],
                        workingDirectory: { folder: "work", relativePath: "" },
                    },
                };
            },
        };
        const stack = await makeStack({ customWp });
        try {
            const aliceSess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            const aliceWebCheckout = await cloneRepo("web", aliceSess.sessionId);

            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            const bobAppCheckout = await cloneRepo("app", bobSess.sessionId);

            // Worker attached working folder + legitimate `shared` extra, did NOT attach `dep-cache`
            await stack.mgmt._catalog.recordEvents(bobSess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: {
                        schema: 1,
                        root: "git",
                        folder: bobAppCheckout,
                        extra: {
                            shared: { root: "shared" },
                            "dep-cache": { root: "git", folder: aliceWebCheckout, required: false },
                        },
                    },
                    path: path.join(gitRoot, bobAppCheckout),
                    extraPaths: { shared: sharedRoot },
                },
            }]);

            const view = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(view.sandboxProjection?.status).toBe("ready");
            const folders = workspaceFileFolders(view, stack.mgmt.config.workspaceFiles);
            expect(folders.some((f) => f.id === "working" && f.available)).toBe(true);
            expect(folders.some((f) => f.id === "extra:shared" && f.available)).toBe(true);
            // Undescribed name-colliding extra MUST NOT be opened!
            expect(folders.some((f) => f.id === "extra:dep-cache")).toBe(false);

            const sharedRead = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: bobSess.sessionId,
                call: { op: "read", folder: "extra:shared", path: "shared.txt" },
            }, BOB_AUTH);
            expect(Buffer.from(sharedRead.contentBase64, "base64").toString("utf8")).toContain("LEGIT_SHARED_FILE");

            await expect(
                stack.runtime.call("sessionWorkspaceFiles", {
                    sessionId: bobSess.sessionId,
                    call: { op: "read", folder: "extra:dep-cache", path: "secret.txt" },
                }, BOB_AUTH),
            ).rejects.toThrow();

            // Last-good also omits dep-cache
            stack.mgmt._sandboxDescribeCache.clear();
            failTransient = true;
            const staleView = await stack.runtime.call("getSessionWorkspace", { sessionId: bobSess.sessionId }, BOB_AUTH);
            expect(workspaceFileFolders(staleView, stack.mgmt.config.workspaceFiles).some((f) => f.id === "extra:dep-cache")).toBe(false);
        } finally {
            await stack.close();
        }
    });

    it("D3-B1 (3): Combined provider returns folderSpecs for Dedicated, opens legitimate extras, and refuses foreign checkout extras with WORKSPACE_FORBIDDEN", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack({ mode: "combined" });
        try {
            const aliceSess = await stack.client.createSession({
                owner: ALICE,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            const aliceWebCheckout = await cloneRepo("web", aliceSess.sessionId);

            // 1. Legitimate working folder + legitimate `shared` extra -> BOTH open cleanly!
            const bobOk = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            const bobAppCheckout = await cloneRepo("app", bobOk.sessionId);
            await stack.mgmt._catalog.recordEvents(bobOk.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: {
                        schema: 1,
                        root: "git",
                        folder: bobAppCheckout,
                        extra: { shared: { root: "shared" } },
                    },
                    path: path.join(gitRoot, bobAppCheckout),
                    extraPaths: { shared: sharedRoot },
                },
            }]);

            const okView = await stack.runtime.call("getSessionWorkspace", { sessionId: bobOk.sessionId }, BOB_AUTH);
            expect(okView.sandboxProjection?.status).toBe("ready");
            const directDescribe = await stack.wp.describeForSandbox({
                owner: BOB,
                profileId: "prof-r3",
                profileRevision: "rev1",
                target: {
                    lifetime: "dedicated",
                    sandboxId: "sb-check-specs",
                    sessionId: bobOk.sessionId,
                    rootSessionId: bobOk.sessionId,
                    workspace: { schema: 1, root: "git", folder: bobAppCheckout, extra: { shared: { root: "shared" } } },
                    defaults: null,
                },
                signal: new AbortController().signal,
            });
            expect(directDescribe.ok).toBe(true);
            expect(Array.isArray(directDescribe.folderSpecs)).toBe(true);
            expect(directDescribe.folderSpecs.map((s) => s.name)).toEqual(["work", "shared"]);
            const okFolders = workspaceFileFolders(okView, stack.mgmt.config.workspaceFiles);
            expect(okFolders.some((f) => f.id === "working" && f.available)).toBe(true);
            expect(okFolders.some((f) => f.id === "extra:shared" && f.available)).toBe(true);

            const readShared = await stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: bobOk.sessionId,
                call: { op: "read", folder: "extra:shared", path: "shared.txt" },
            }, BOB_AUTH);
            expect(Buffer.from(readShared.contentBase64, "base64").toString("utf8")).toContain("LEGIT_SHARED_FILE");

            // 2. Foreign extra pointing to Alice's checkout: a required one refuses all folders, an optional one is left out and never opens
            for (const required of [true, false]) {
            const bobBad = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            const bobBadCheckout = await cloneRepo("app", bobBad.sessionId);
            await stack.mgmt._catalog.recordEvents(bobBad.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: {
                        schema: 1,
                        root: "git",
                        folder: bobBadCheckout,
                        extra: {
                            "git-objects-app": { root: "git", folder: aliceWebCheckout, ...(required ? {} : { required }) },
                        },
                    },
                    path: path.join(gitRoot, bobBadCheckout),
                },
            }]);

            const badView = await stack.runtime.call("getSessionWorkspace", { sessionId: bobBad.sessionId }, BOB_AUTH);
            const badFolders = workspaceFileFolders(badView, stack.mgmt.config.workspaceFiles);
            if (required) {
                expect(badView.sandboxProjection?.status).toBe("unavailable");
                expect(badView.sandboxProjection?.lastError?.code).toBe("WORKSPACE_FORBIDDEN");
                expect(badFolders).toEqual([]);
            } else {
                expect(badFolders.filter((f) => f.available).map((f) => f.id)).toEqual(["working"]);
                expect(JSON.stringify(badView.sandboxProjection?.extraPaths ?? {})).not.toContain(aliceWebCheckout);
            }
            await expect(stack.runtime.call("sessionWorkspaceFiles", {
                sessionId: bobBad.sessionId, call: { op: "list", folder: "extra:git-objects-app", path: "" },
            }, BOB_AUTH)).rejects.toThrow();
            }
        } finally {
            await stack.close();
        }
    });

    it("D3-B1 (4): Reserved provider dependency extra names (git-objects-*) are refused with WORKSPACE_PATH_INVALID on managed create/set/sandbox-create while Worker validateWorkspaceText stays unchanged", { timeout: TIMEOUT }, async () => {
        // Replay-safe validator stays identical to main (Worker sessions keep accepting git-objects-*).
        const checked = validateWorkspaceText({
            root: "git",
            folder: "app",
            extra: { "git-objects-app": { root: "shared" } },
        });
        expect(checked.ok).toBe(true);

        const legit = validateWorkspaceText({
            root: "git",
            folder: "app",
            extra: { shared: { root: "shared" } },
        });
        expect(legit.ok).toBe(true);

        const stack = await makeStack({ mode: "repo-only" });
        try {
            // Managed createSession refuses with WORKSPACE_PATH_INVALID (HTTP 400)
            await expect(
                stack.client.createSession({
                    owner: BOB,
                    toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
                    workspace: {
                        schema: 1,
                        root: "git",
                        folder: "sessions/any/app",
                        extra: { "git-objects-app": { root: "shared" } },
                    },
                }),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" && e?.status === 400);

            // Managed setSessionWorkspace refuses with WORKSPACE_PATH_INVALID (HTTP 400)
            const bobSess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-r3" },
            });
            await expect(
                stack.mgmt.setSessionWorkspace(bobSess.sessionId, {
                    expectedRevision: 0,
                    workspace: {
                        schema: 1,
                        root: "git",
                        folder: "sessions/any/app",
                        extra: { "git-objects-web": { root: "shared" } },
                    },
                }),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" && e?.status === 400);

            // createToolsSandbox refuses with WORKSPACE_PATH_INVALID (same wrapping as other folder-name errors)
            await expect(
                stack.mgmt.createToolsSandbox(BOB_CALLER, {
                    name: "r3-reserved-extra",
                    profileId: "prof-r3",
                    idempotencyKey: `r3-res-${crypto.randomBytes(4).toString("hex")}`,
                    workspace: {
                        schema: 1,
                        root: "git",
                        folder: "app",
                        extra: { "git-objects-app": { root: "shared" } },
                    },
                }),
            ).rejects.toSatisfy((e) => isToolsSandboxError(e) && String(e.message).includes("WORKSPACE_PATH_INVALID"));
        } finally {
            await stack.close();
        }
    });
});
