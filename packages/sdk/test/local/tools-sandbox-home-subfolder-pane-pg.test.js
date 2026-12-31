/**
 * Real PostgreSQL + portal management client: when the home sub-folder rule
 * cannot be checked (the home lookup throws), the Workspace pane of a
 * sandboxed session serves no folder. It serves no 5 s cache hit, no
 * last-good projection and no projection built from worker events.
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
    combineWorkspaceProviders,
} from "../../dist/index.js";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider, personFolderName } from "../../examples/repo-workspaces/home-provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const BOB = { provider: "aad", subject: "bob-hs", email: "bob@example.test", displayName: "Bob" };

function git(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test",
            GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test",
        },
    }).trim();
}

function makeSeedRepo(tmpRoot) {
    const bare = path.join(tmpRoot, "app.git");
    const seed = path.join(tmpRoot, "seed");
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

function makeFakeProvider() {
    return {
        id: "hs-prov",
        async listProfiles() {
            return [{
                profileId: "prof-hs", revision: "rev1", label: "Home sub-folder profile", accessSummary: "isolated",
                modes: ["dedicated", "shared"], available: true, programs: ["bash", "git"], supportsBackground: true,
            }];
        },
        async acquire() { throw new Error("not used"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function controlHost() {
    return {
        channel: {
            async isManagedSession() { return true; },
            async runPortalFileCall() { return { ok: true }; },
            async runCommand() { return { stdout: "", stderr: "", exitCode: 0, timedOut: false, truncated: false }; },
            async verifyCallJobTreeExited() { return { exited: true }; },
        },
        async resolveContext(_sessionId, opts) {
            return { catalog: { ref: "prof-hs-rev1-control", digest: "sha256-ctrl" }, workspace: opts?.preResolvedWorkspace ?? null };
        },
    };
}

describe("Workspace pane when the home sub-folder rule cannot be checked (PG16)", () => {
    let cmsSchema;
    let tmpDir;
    let gitRoot;
    let sharedRoot;
    let homeRoot;
    let repoService;
    let serviceUrl;
    let serviceToken;
    let modelProvidersPath;
    let prevModelProvidersPath;
    let prevPsModelProvidersPath;
    let bobHome;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        cmsSchema = `ps_test_cms_tsbx_hs_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-home-sub-pane-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        homeRoot = path.join(tmpDir, "roots", "home");
        for (const d of [gitRoot, sharedRoot, homeRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        bobHome = `users/${personFolderName(BOB, false)}`;
        fs.mkdirSync(path.join(homeRoot, bobHome, "real"), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, bobHome, "bob.txt"), "BOB_HOME\n");
        fs.writeFileSync(path.join(homeRoot, bobHome, "real", "sub.txt"), "BOB_SUB\n");
        serviceToken = `tok-${crypto.randomBytes(8).toString("hex")}`;
        repoService = createRepoService({
            root: gitRoot,
            rootName: "git",
            hostToken: serviceToken,
            repos: { app: { remote: makeSeedRepo(tmpDir) } },
            extraRoots: { home: { path: homeRoot, kind: "home" }, shared: { path: sharedRoot, kind: "shared" } },
            stateFile: path.join(tmpDir, "repo-service-state.json"),
            log: () => {},
        });
        await repoService.prepare();
        serviceUrl = await repoService.listen(0);
        modelProvidersPath = path.join(tmpDir, "model-providers.json");
        fs.writeFileSync(modelProvidersPath, JSON.stringify({
            providers: [{ id: "hs-openai-type", type: "openai", baseUrl: "https://fixture.local/v1", models: [{ name: "hs-model" }] }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "hs-prov", typeId: "hs-openai-type", class: "shared", secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({ provider: "hs-prov", model: "hs-prov:hs-model", reasoning: null, context: null }, true);
        } finally {
            await boot.close();
        }
        prevModelProvidersPath = process.env.MODEL_PROVIDERS_PATH;
        prevPsModelProvidersPath = process.env.PS_MODEL_PROVIDERS_PATH;
        process.env.MODEL_PROVIDERS_PATH = modelProvidersPath;
        process.env.PS_MODEL_PROVIDERS_PATH = modelProvidersPath;
    }, TIMEOUT);

    afterAll(async () => {
        if (prevModelProvidersPath === undefined) delete process.env.MODEL_PROVIDERS_PATH;
        else process.env.MODEL_PROVIDERS_PATH = prevModelProvidersPath;
        if (prevPsModelProvidersPath === undefined) delete process.env.PS_MODEL_PROVIDERS_PATH;
        else process.env.PS_MODEL_PROVIDERS_PATH = prevPsModelProvidersPath;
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

    async function makeStack() {
        let catalogRef = null;
        const lookup = { fail: false };
        const combined = combineWorkspaceProviders([
            createHomeProvider({
                root: { name: "home", path: homeRoot }, serviceUrl, hostToken: serviceToken,
                getCatalog: () => catalogRef, defaultExtras: ["shared"],
            }),
            createRepoWorkspaceProvider({
                roots: [{ name: "git", path: gitRoot }, { name: "shared", path: sharedRoot }],
                serviceUrls: { git: serviceUrl }, hostToken: serviceToken, requireMarker: true,
            }),
        ]);
        const wp = {
            ...combined,
            defaultFolders: (ctx) => {
                if (lookup.fail) throw new Error("home lookup down");
                return combined.defaultFolders(ctx);
            },
        };
        const workspaceFiles = {
            roots: [{ name: "git", path: gitRoot }, { name: "shared", path: sharedRoot }, { name: "home", path: homeRoot }],
            requireMarker: true,
        };
        const provider = makeFakeProvider();
        const mgmt = new PilotSwarmManagementClient({
            store: STORE, cmsSchema, modelProvidersPath, workspaceProvider: wp, workspaceFiles,
            toolsSandboxProviders: [provider], toolsSandboxControl: controlHost(),
        });
        // The session client has no workspace provider: it can make a legacy record.
        const client = new PilotSwarmClient({ store: STORE, cmsSchema, modelProvidersPath, toolsSandboxProviders: [provider] });
        await mgmt.start();
        await client.start();
        catalogRef = mgmt._catalog;
        const folders = async (sessionId) => workspaceFileFolders(await mgmt.getSessionWorkspace(sessionId), workspaceFiles)
            .filter((folder) => folder.available).map((folder) => folder.id);
        return {
            mgmt, client, lookup, folders,
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
            },
        };
    }

    it("a legacy Dedicated record with a worker-reported home sub-folder: no folder while the rule cannot be checked", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const sess = await stack.client.createSession({ owner: BOB, toolsSandbox: { kind: "dedicated", profileId: "prof-hs" } });
            await stack.mgmt._catalog.recordEvents(sess.sessionId, [{
                eventType: "session.workspace_changed",
                data: {
                    revision: 1,
                    workspace: { schema: 1, root: "home", folder: `${bobHome}/real` },
                    path: path.join(homeRoot, bobHome, "real"),
                },
            }]);
            stack.lookup.fail = true;
            const view = await stack.mgmt.getSessionWorkspace(sess.sessionId);
            expect(view.sandboxProjection?.status).toBe("unavailable");
            expect(await stack.folders(sess.sessionId)).toEqual([]);
            await expect(stack.mgmt.sessionWorkspaceFiles(sess.sessionId, { op: "read", folder: "working", path: "sub.txt" }))
                .rejects.toThrow();
        } finally {
            await stack.close();
        }
    });

    it("a Dedicated home session: neither the 5 s cache nor the last-good projection is served while the rule cannot be checked", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const sess = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-hs" },
                workspace: { schema: 1, root: "home", folder: bobHome },
            });
            // 1. A checked describe warms the cache and the last-good projection.
            expect(await stack.folders(sess.sessionId)).toContain("working");

            // 2. Cache hit while the home lookup fails: no folder.
            stack.lookup.fail = true;
            expect(await stack.folders(sess.sessionId)).toEqual([]);

            // 3. Warm again, then drop only the 5 s cache: the last-good projection is not served either.
            stack.lookup.fail = false;
            expect(await stack.folders(sess.sessionId)).toContain("working");
            stack.mgmt._sandboxDescribeCache.clear();
            stack.lookup.fail = true;
            const view = await stack.mgmt.getSessionWorkspace(sess.sessionId);
            expect(view.sandboxProjection?.status).toBe("unavailable");
            expect(workspaceFileFolders(view, stack.mgmt.config.workspaceFiles).filter((f) => f.available)).toEqual([]);

            // 4. Lookup back: the folder is served again.
            stack.lookup.fail = false;
            expect(await stack.folders(sess.sessionId)).toContain("working");
        } finally {
            await stack.close();
        }
    });
});
