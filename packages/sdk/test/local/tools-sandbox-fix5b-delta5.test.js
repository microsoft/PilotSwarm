/**
 * Real-PG16 verification suite for the fix5b review, micro-delta (`delta5`):
 *   - A session whose sandbox is stopped, or stops, keeps its folders in the Workspace pane: list, read and save work.
 *     A sandbox that is deleted has none.
 *   - D5-m1: Starting a Workflow from a Dedicated or Shared session with an extra
 *     named `git-objects-*` is refused inside the claim transaction with
 *     WORKSPACE_PATH_INVALID (HTTP 400, claim rolled back); Worker Workflow Start
 *     accepts it unchanged with 0 extra SQL statements.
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
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createRepoWorkspaceProvider, createPlainRootProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider, personFolderName } from "../../examples/repo-workspaces/home-provider.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";

const STORE = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;

const BOB = { provider: "aad", subject: "bob-d5", email: "bob-d5@example.test", displayName: "Bob" };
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

function makeFakeProvider(providerId = "d5-prov") {
    return {
        id: providerId,
        async listProfiles() {
            return [{
                profileId: "prof-d5",
                revision: "rev1",
                label: "Delta5 Profile",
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

describe("fix5b delta5 micro-delta — lostPane & D5-m1", () => {
    let cmsSchema;
    let tmpDir;
    let gitRoot;
    let sharedRoot;
    let homeRoot;
    let bobWorkFolder;
    let repoService;
    let serviceUrl;
    let serviceToken;
    let modelProvidersPath;

    beforeAll(async () => {
        if (!STORE) throw new Error("DATABASE_URL is required");
        cmsSchema = `ps_test_cms_tsbx_d5_${crypto.randomBytes(4).toString("hex")}`;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-fix5b-d5-"));
        gitRoot = path.join(tmpDir, "roots", "git");
        sharedRoot = path.join(tmpDir, "roots", "shared");
        homeRoot = path.join(tmpDir, "roots", "home");
        for (const d of [gitRoot, sharedRoot, homeRoot]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, ".pilotswarm-export"), "ok\n");
        }
        bobWorkFolder = `users/${personFolderName(BOB, false)}`;
        fs.mkdirSync(path.join(homeRoot, bobWorkFolder), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, bobWorkFolder, "hello.txt"), "PANE_HELLO\n");
        fs.writeFileSync(path.join(sharedRoot, "shared.txt"), "SHARED_D5\n");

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
                id: "d5-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                models: [{ name: "d5-model" }],
            }],
        }));
        const boot = await PgSessionCatalog.create(STORE, cmsSchema);
        try {
            await boot.initialize();
            await boot.providers.createProvider({
                name: "d5-prov",
                typeId: "d5-openai-type",
                class: "shared",
                secretRef: { apiKey: "fixture-key" },
            }, null, true).catch(() => {});
            await boot.providers.setClusterDefault({
                provider: "d5-prov",
                model: "d5-prov:d5-model",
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

    async function makeStack() {
        const provider = makeFakeProvider();
        let catalogRef = null;
        const wp = combineWorkspaceProviders([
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
            createRepoWorkspaceProvider({
                roots: [{ name: "git", path: gitRoot }],
                serviceUrls: { git: serviceUrl },
                hostToken: serviceToken,
                requireMarker: true,
            }),
        ]);
        const recordedCalls = [];
        const controlHost = {
            channel: {
                async isManagedSession() { return true; },
                async runPortalFileCall(req) {
                    recordedCalls.push({ kind: "file", ...req });
                    return { ok: true };
                },
                async runCommand(req) {
                    recordedCalls.push({ kind: "command", ...req });
                    return { stdout: "", stderr: "", exitCode: 0 };
                },
                async verifyCallJobTreeExited() { return { exited: true }; },
            },
            async resolveContext(_sid, opts) {
                return {
                    catalog: { ref: "prof-d5-rev1-control", digest: "sha256-ctrl" },
                    workspace: opts?.preResolvedWorkspace ?? {
                        workspaceRef: "wsref-d5",
                        revision: "rev-1",
                        folders: [{ name: "work", sourceRef: "src-work", checkoutRef: null, readOnly: false, required: true }],
                        workingDirectory: { folder: "work", relativePath: "" },
                    },
                };
            },
        };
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
            workspaceProvider: wp,
            workspaceFiles,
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
            getSession: (sid) => mgmt.getSession(sid),
        };
        return {
            mgmt,
            client,
            runtime,
            recordedCalls,
            close: async () => {
                await client.stop().catch(() => {});
                await mgmt.stop().catch(() => {});
            },
        };
    }

    it("a sandbox that stops keeps its folders: list, read and save work; a deleted one has none", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const { sessionId } = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-d5" },
                workspace: { schema: 1, root: "home", folder: bobWorkFolder },
            });
            const { sandboxId } = await stack.mgmt._catalog.requireSessionSandboxBinding(sessionId);
            const setState = state => stack.mgmt._catalog.pool.query(`UPDATE "${cmsSchema}".tools_sandboxes SET compute_state = $2 WHERE sandbox_id = $1`, [sandboxId, state]);
            const files = call => stack.runtime.call("sessionWorkspaceFiles", { sessionId, call: { folder: "working", ...call } }, BOB_AUTH);
            for (const state of ["stopped", "stopping"]) {
                await setState(state);
                const pane = await stack.runtime.call("listSessionWorkspaceFolders", { sessionId }, BOB_AUTH);
                expect((pane.folders ?? pane).some(folder => folder.id === "working" && folder.available), state).toBe(true);
                expect((await files({ op: "list", path: "" })).entries.some(entry => entry.name === "hello.txt"), state).toBe(true);
                expect(Buffer.from((await files({ op: "read", path: "hello.txt" })).contentBase64, "base64").toString("utf8"), state).toContain("PANE_HELLO");
                stack.recordedCalls.length = 0;
                await files({ op: "write", path: `.sandbox/d5-prov/${state}.txt`, contentBase64: Buffer.from("saved\n").toString("base64") });
                expect(stack.recordedCalls.some(call => call.kind === "file"), state).toBe(true);
            }
            await setState("deleting");
            const deleted = await stack.runtime.call("getSessionWorkspace", { sessionId }, BOB_AUTH);
            expect(deleted.sandboxProjection?.status).toBe("unavailable");
            expect(workspaceFileFolders(deleted, stack.mgmt.config.workspaceFiles)).toEqual([]);
        } finally {
            await stack.close();
        }
    });

    it("D5-m1: Workflow Start / createWorkflowSession from Dedicated or Shared parent with git-objects-* extra refuses WORKSPACE_PATH_INVALID; Worker parent accepts", { timeout: TIMEOUT }, async () => {
        const stack = await makeStack();
        try {
            const badWorkspace = {
                schema: 1,
                root: "home",
                folder: bobWorkFolder,
                extra: { "git-objects-cache": { root: "shared" } },
            };

            // 1. Dedicated parent: createWorkflowSession refuses WORKSPACE_PATH_INVALID (HTTP 400) & leaves no row!
            const dedParent = await stack.client.createSession({
                owner: BOB,
                toolsSandbox: { kind: "dedicated", profileId: "prof-d5" },
            });
            const dedWfId = `wf-ded-${crypto.randomBytes(4).toString("hex")}`;
            await expect(
                stack.mgmt._catalog.createWorkflowSession(dedWfId, {
                    parentSessionId: dedParent.sessionId,
                    owner: BOB,
                    creationConfig: {
                        workflowWorkspace: { workspace: badWorkspace, defaults: null },
                    },
                }),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" && e?.status === 400);
            expect(await stack.mgmt._catalog.getSession(dedWfId)).toBeNull();

            // Also verify end-to-end through startSessionWorkflowDefinition on Dedicated parent!
            await stack.mgmt._catalog.recordEvents(dedParent.sessionId, [{
                eventType: "session.workspace_defaults",
                data: { workingFolder: { root: "home", folder: bobWorkFolder }, extra: [] },
            }]);
            const saved = await stack.mgmt.saveSessionWorkflowDefinition(
                dedParent.sessionId,
                {
                    name: "d5-m1-wf",
                    yaml: [
                        "apiVersion: pilotswarm.dev/v1",
                        "kind: Workflow",
                        "metadata: { name: d5-m1-wf, version: \"1.0.0\" }",
                        "initial: hold",
                        "states:",
                        "  hold: { type: wait, seconds: 30, transition: { next: { elapsed: done } } }",
                        "  done: { type: terminal, outcome: succeeded }",
                    ].join("\n"),
                    operationId: "d5-m1-save-1",
                },
                { principal: BOB },
            );
            await expect(
                stack.mgmt.startSessionWorkflowDefinition(
                    dedParent.sessionId,
                    {
                        definitionId: saved.definitionId,
                        operationId: "d5-m1-start-1",
                        workspace: badWorkspace,
                    },
                    { principal: BOB },
                ),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" && e?.status === 400);

            // 2. Shared parent: createWorkflowSession refuses WORKSPACE_PATH_INVALID (HTTP 400) & leaves no row!
            const SHARED_OWNER = { provider: "aad", subject: "bob-sh-d5", displayName: "Bob" };
            const SHARED_CALLER = { ...SHARED_OWNER, isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
            const sharedSb = await stack.mgmt.createToolsSandbox(SHARED_CALLER, {
                name: "d5-m1-shared",
                profileId: "prof-d5",
                workspace: { root: "git", folder: "app" },
                idempotencyKey: `d5-sh-${crypto.randomBytes(4).toString("hex")}`,
            });
            const shParent = await stack.client.createSession({
                owner: SHARED_OWNER,
                toolsSandbox: { kind: "shared", sandboxId: sharedSb.sandboxId },
            });
            const shWfId = `wf-sh-${crypto.randomBytes(4).toString("hex")}`;
            await expect(
                stack.mgmt._catalog.createWorkflowSession(shWfId, {
                    parentSessionId: shParent.sessionId,
                    owner: SHARED_OWNER,
                    creationConfig: {
                        workflowWorkspace: { workspace: badWorkspace, defaults: null },
                    },
                }),
            ).rejects.toSatisfy((e) => e?.code === "WORKSPACE_PATH_INVALID" && e?.status === 400);
            expect(await stack.mgmt._catalog.getSession(shWfId)).toBeNull();

            // 3. Worker parent: createWorkflowSession ACCEPTS git-objects-* as on main!
            const workerParent = await stack.client.createSession({ owner: BOB });
            const workerWfId = `wf-wk-${crypto.randomBytes(4).toString("hex")}`;
            const claimed = await stack.mgmt._catalog.createWorkflowSession(workerWfId, {
                parentSessionId: workerParent.sessionId,
                owner: BOB,
                creationConfig: {
                    workflowWorkspace: { workspace: badWorkspace, defaults: null },
                },
            });
            expect(claimed).toEqual({ created: true });
            expect(await stack.mgmt._catalog.getSession(workerWfId)).not.toBeNull();
        } finally {
            await stack.close();
        }
    });
});
