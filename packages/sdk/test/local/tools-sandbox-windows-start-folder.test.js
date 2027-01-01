/**
 * A new session with a Windows sandbox starts in its owner's authorized
 * Windows folder: before any message, without compute, and without a model
 * calling set_session_workspace. Real PostgreSQL, repo service, composed
 * workspace provider, portal runtime and worker. The Windows sandbox
 * provider is a fake that answers `powershell` with its working directory.
 */
import "../helpers/tools-sandbox-on.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { buildFixtureExecutorCapabilities } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import {
    FilesystemArtifactStore,
    PilotSwarmClient,
    PilotSwarmWorker,
} from "../../dist/index.js";
import {
    MARKER_FILE,
    OWNER_BOUND_MARKER_FILE,
    createRepoService,
    extraRootsFromEnv,
} from "../../examples/repo-workspaces/repo-service.mjs";
import { createWorkspaceProvider } from "../../examples/repo-workspaces/index.mjs";
import { personFolderName } from "../../examples/repo-workspaces/home-provider.mjs";
import { PortalRuntime } from "../../../app/web/runtime.js";

const TIMEOUT = 180_000;
const HOST_TOKEN = "win-start-host-token";
const MINT_TOKEN = "win-start-mint-token";
const MARKER_UID = typeof process.getuid === "function" ? process.getuid() : 0;

const ALICE = { provider: "dev", subject: "alice", displayName: "Alice" };
const BOB = { provider: "dev", subject: "bob", displayName: "Bob" };
const auth = (principal) => ({ principal, authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } });
const OWNERS = { "dev:alice": "alice/trial1", "dev:carol": "carol/trial1" };
const WINDOWS = { kind: "dedicated", profileId: "win-profile" };
const LINUX = { kind: "dedicated", profileId: "linux-profile" };

const POWERSHELL = {
    name: "powershell",
    description: "Run a PowerShell command.",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};

const windowsPath = (posixPath) => `C:${posixPath.replaceAll("/", "\\")}`;

/** A sandbox provider with one Windows and one Linux profile. Every allocation is counted in `acquired`. */
function createFakeSandboxProvider({ serviceUrl, acquired }) {
    const profile = (profileId, label) => ({
        profileId, revision: "r1", label, accessSummary: "Authorized folders",
        modes: ["dedicated", "shared"], available: true, programs: [], supportsBackground: false,
    });
    const folderPath = async (workspace) => {
        const folder = workspace?.folders?.find((one) => one.name === workspace.workingDirectory?.folder);
        if (!folder) return null;
        const res = await fetch(new URL("/v1/refs/resolve", serviceUrl()), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ refs: [folder.sourceRef] }),
        });
        const entry = (await res.json()).resolved?.[folder.sourceRef];
        return entry ? path.join(entry.backingRootId, entry.relativePath ?? "", workspace.workingDirectory.relativePath ?? "") : null;
    };
    return {
        id: "fake-sandboxes",
        async listProfiles() {
            return [profile("win-profile", "Windows"), profile("win-other", "Other Windows"), profile("linux-profile", "Linux")];
        },
        async getExecutorCapabilities(req) {
            return req.profileId.startsWith("win-")
                ? buildFixtureExecutorCapabilities({ tools: ["powershell"], toolFamily: req.toolFamily, extraBuiltIns: [POWERSHELL], sandboxOs: "windows" })
                : buildFixtureExecutorCapabilities({ tools: ["bash"], toolFamily: req.toolFamily });
        },
        async acquire(req) {
            acquired.push({ sessionId: req.member?.sessionId, folders: (req.workspace?.folders ?? []).map((one) => one.name) });
            const cwd = await folderPath(req.workspace);
            return {
                kind: "managed",
                startId: `start-${req.binding.allocationId}`,
                workspaceRevision: req.workspace?.revision ?? null,
                catalogDigest: req.catalog.digest,
                sandbox: {
                    async invoke(call) {
                        const windows = req.binding.profileId.startsWith("win-");
                        return {
                            callId: call.ref.callId, ref: call.ref, exitCode: 0, jobTreeState: "exited",
                            result: { exitCode: 0, stdout: cwd && windows ? windowsPath(cwd) : String(cwd), stderr: "" },
                        };
                    },
                    async lookup() { return { state: "unknown" }; },
                    async cancel() {},
                    async readOutput() { return { data: "", eof: true, nextOffset: 0 }; },
                },
            };
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

describe("a new Windows session starts in its owner's Windows folder", () => {
    const saved = {};
    const acquired = [];
    const attached = [];
    let env, tmp, roots, service, serviceUrl, model, worker, transport, portal, clientOptions;

    const providerFor = (getCatalog, owners = OWNERS, windowsRoot = "wintrial") => createWorkspaceProvider({
        roots: [{ name: "git", path: roots.git }],
        serviceUrls: { git: serviceUrl },
        plainRoots: [{ name: "shared", path: roots.shared }, { name: "wintrial", path: roots.wintrial }],
        plainRootOwners: { wintrial: owners },
        windowsRoot,
        home: { name: "home", path: roots.home },
        defaultExtras: ["shared"],
        getCatalog,
        seedDir: null,
        mintToken: MINT_TOKEN,
        ownerBoundMarkerUid: MARKER_UID,
    });

    beforeAll(async () => {
        env = createTestEnv("tsbx-win-start");
        await env.ready();
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-start-")));
        roots = Object.fromEntries(["git", "home", "shared", "wintrial"].map((name) => [name, path.join(tmp, name)]));
        for (const root of Object.values(roots)) {
            fs.mkdirSync(root, { recursive: true });
            fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n");
        }
        fs.writeFileSync(path.join(roots.wintrial, OWNER_BOUND_MARKER_FILE), "", { mode: 0o644 });
        for (const folder of Object.values(OWNERS)) fs.mkdirSync(path.join(roots.wintrial, folder), { recursive: true });
        fs.writeFileSync(path.join(roots.wintrial, "alice/trial1/hello.ps1"), "Get-Location\n");
        const aliceHome = path.join(roots.home, "users", personFolderName(ALICE, false));
        fs.mkdirSync(path.join(aliceHome, "linux-app", ".git"), { recursive: true });

        service = createRepoService({
            root: roots.git, rootName: "git", repos: {}, stateFile: path.join(tmp, "state.json"),
            hostToken: HOST_TOKEN, refMintToken: MINT_TOKEN, ownerBoundMarkerUid: MARKER_UID, log: () => {},
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `home=${roots.home},shared=${roots.shared},wintrial=${roots.wintrial}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: OWNERS }),
            }),
        });
        await service.prepare();
        serviceUrl = await service.listen(0, "127.0.0.1");

        model = await startScriptedModel({
            respond: (body, position) => {
                const last = String((body.messages ?? []).filter((one) => one.role === "user").at(-1)?.content ?? "");
                if (position.step > 0) return { content: `RAN:${position.toolResults.join("|")}` };
                if (last.includes("SPAWN_CHILD")) return { tools: [{ name: "spawn_agent", args: { task: "RUN_FIRST_COMMAND" } }] };
                if (last.includes("RUN_FIRST_COMMAND")) return { tools: [{ name: "powershell", args: { command: "Get-Location" } }] };
                if (last.includes("LIST_PROFILES")) return { tools: [{ name: "list_tools_sandbox_profiles", args: {} }] };
                return { content: "hello" };
            },
        });
        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
        for (const [name, value] of Object.entries({
            PORTAL_WORKSPACE_ROOTS: Object.entries(roots).map(([name, root]) => `${name}=${root}`).join(","),
            PORTAL_CANVAS_COMMANDS_RUNNER: "local",
        })) {
            saved[name] = process.env[name];
            process.env[name] = value;
        }
        const sandboxes = createFakeSandboxProvider({ serviceUrl: () => serviceUrl, acquired });
        const shared = {
            store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema,
            modelProvidersPath, toolsSandboxProviders: [sandboxes],
        };
        const workerFolders = providerFor(() => worker?.catalog ?? null);
        worker = new PilotSwarmWorker({
            ...shared,
            artifactStore: new FilesystemArtifactStore(path.join(tmp, "artifacts")),
            workspaceProvider: {
                ...workerFolders,
                async ensureAttached(req) {
                    attached.push({ sessionId: req.sessionId, root: req.workspace.root });
                    return workerFolders.ensureAttached(req);
                },
            },
            disableManagementAgents: true,
        });
        await worker.start();
        clientOptions = shared;
        portal = new PortalRuntime({ ...shared, mode: "remote", workspaceProvider: providerFor(() => transport?.mgmt?._catalog ?? null) });
        await portal.start();
        transport = portal.transport;
    }, TIMEOUT);

    afterAll(async () => {
        await portal?.stop().catch(() => {});
        await worker?.stop().catch(() => {});
        await model?.close().catch(() => {});
        await service?.close().catch(() => {});
        await env?.cleanup?.();
        for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }, TIMEOUT);

    const create = (toolsSandbox = WINDOWS, principal = ALICE, extra = {}) => portal.call("createSession", {
        model: FIXTURE_QUALIFIED_MODEL, ...(toolsSandbox ? { toolsSandbox } : {}), ...extra,
    }, auth(principal));
    const folderList = (sessionId, principal = ALICE) => portal.call("listSessionWorkspaceFolders", { sessionId }, auth(principal));
    const places = (list) => list.folders.map((one) => ({ role: one.role, root: one.root, folder: one.folder, available: one.available }));
    const aliceFolder = [{ role: "working", root: "wintrial", folder: "alice/trial1", available: true }];
    const events = (sessionId, type) => transport.mgmt.getSessionEvents(sessionId, 0, 500)
        .then((all) => all.filter((one) => one.eventType === type));
    const turn = async (sessionId, prompt, principal = ALICE) => {
        const before = (await events(sessionId, "assistant.message")).length;
        await portal.call("sendMessage", { sessionId, prompt }, auth(principal));
        await expect.poll(async () => {
            const [failed] = await events(sessionId, "session.error");
            if (failed) throw new Error(JSON.stringify(failed.data));
            return (await events(sessionId, "assistant.message")).length;
        }, { timeout: 90_000, interval: 200 }).toBeGreaterThan(before);
        return (await events(sessionId, "assistant.message")).at(-1).data.content;
    };
    const acquiredBy = (sessionId) => acquired.filter((one) => one.sessionId === sessionId);

    it("lists the folder before any message, with no compute and no Git", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create();
        const list = await folderList(sessionId);
        expect(places(list)).toEqual(aliceFolder);
        expect(list.folders[0].displayPath).toBe(windowsPath(path.join(roots.wintrial, "alice/trial1")));
        expect(list.git).toBe(false);
        const files = await portal.call("sessionWorkspaceFiles", { sessionId, call: { op: "list", folder: "working", path: "" } }, auth(ALICE));
        expect(files.entries.map((one) => one.name)).toContain("hello.ps1");
        expect(acquiredBy(sessionId)).toEqual([]);
    });

    it("keeps the folder after a chat-only turn and a reload", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create();
        expect(await turn(sessionId, "hi")).toBe("hello");
        transport.mgmt._sandboxDescribeCache.clear();
        expect(places(await folderList(sessionId))).toEqual(aliceFolder);
        expect(await events(sessionId, "session.workspace_changed")).toEqual([]);
        expect(acquiredBy(sessionId)).toEqual([]);
    });

    it("runs the first command in the folder that the pane shows", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create();
        const answer = await turn(sessionId, "RUN_FIRST_COMMAND");
        expect(answer).toContain(JSON.stringify(windowsPath(path.join(roots.wintrial, "alice/trial1"))).slice(1, -1));
        const list = await folderList(sessionId);
        expect(places(list)).toEqual(aliceFolder);
        expect(acquiredBy(sessionId)[0].folders).toHaveLength(1);
        expect(await events(sessionId, "session.workspace_changed")).toEqual([]);
    });

    it("starts a child in the same folder, and opens no Linux folder for either", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create();
        await turn(sessionId, "SPAWN_CHILD");
        let child;
        await expect.poll(async () => {
            child = (await transport.mgmt._catalog.listSessions()).find((one) => one.parentSessionId === sessionId)?.sessionId;
            return child ? (await events(child, "assistant.message")).at(-1)?.data.content : null;
        }, { timeout: 90_000, interval: 200 }).toContain("trial1");
        expect(places(await folderList(child))).toEqual(aliceFolder);
        expect(new Set(attached.filter((one) => [sessionId, child].includes(one.sessionId)).map((one) => one.root))).toEqual(new Set(["wintrial"]));
    });

    it("a signal that starts the session opens the same folder", { timeout: TIMEOUT }, async () => {
        for (const raise of [
            (id) => transport.mgmt.raiseSignal(id, "ready", { wake: true }),
            (id) => withClient({}, async (client) => (await client.resumeSession(id, { workspaceDefaults: undefined })).raiseSignal("ready", { wake: true })),
        ]) {
            const { sessionId } = await create();
            await raise(sessionId);
            await expect.poll(async () => (await events(sessionId, "assistant.message")).length, { timeout: 90_000, interval: 200 }).toBeGreaterThan(0);
            expect(places(await folderList(sessionId))).toEqual(aliceFolder);
            expect(new Set(attached.filter((one) => one.sessionId === sessionId).map((one) => one.root))).toEqual(new Set(["wintrial"]));
        }
    });

    // ── Who gets a folder ──

    /** No text in `value` names a Windows folder or its owner. */
    const expectNoPath = (value) => expect(JSON.stringify(value)).not.toMatch(/trial1|alice|carol|\/ws\/|C:\\/);
    const refusal = async (promise) => promise.then(() => { throw new Error("expected a refusal"); }, (error) => error);

    it("refuses an owner without a mapping, and creates nothing", { timeout: TIMEOUT }, async () => {
        const before = await transport.mgmt._catalog.listSessions();
        for (const extra of [{}, { workspace: { root: "wintrial", folder: "alice/trial1" } }]) {
            const error = await refusal(create(WINDOWS, BOB, extra));
            expect(error.code).toBe("WORKSPACE_FORBIDDEN");
            expectNoPath(error.message);
        }
        expect(await transport.mgmt._catalog.listSessions()).toHaveLength(before.length);
    });

    it("the profile list tells an owner without a mapping before anything is created; other people see no difference", { timeout: TIMEOUT }, async () => {
        const profiles = async (principal) => (await portal.call("listToolsSandboxProfiles", {}, auth(principal))).profiles;
        const forAlice = await profiles(ALICE);
        expect(forAlice.map((one) => [one.profileId, one.available, "unavailableReason" in one])).toEqual([
            ["win-profile", true, false], ["win-other", true, false], ["linux-profile", true, false],
        ]);
        const unavailableReason = "No Windows folder is set up for this account. Ask the operator.";
        const forBob = forAlice.map((one) => (one.profileId === "linux-profile" ? one : { ...one, available: false, unavailableReason }));
        expect(await profiles(BOB)).toEqual(forBob);
        // The tool of a management agent on the worker gives the same answer, and creation keeps its own check with the same text.
        const { sessionId } = await withClient({}, (client) => client.createSession({ owner: BOB, model: FIXTURE_QUALIFIED_MODEL, agentId: "agent-manager" }));
        expect(JSON.parse((await turn(sessionId, "LIST_PROFILES", BOB)).slice("RAN:".length)).profiles).toEqual(forBob);
        expect(await refusal(create(WINDOWS, BOB))).toMatchObject({ code: "WORKSPACE_FORBIDDEN", message: unavailableReason });
    });

    it("another owner's folder is never listed, and its path is in no error", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create(WINDOWS, ALICE, { workspace: { root: "wintrial", folder: "carol/trial1" } });
        expect((await folderList(sessionId)).folders).toEqual([]);
        const view = await transport.mgmt.getSessionWorkspace(sessionId);
        expect(view.sandboxProjection.lastError.code).toBe("WORKSPACE_FORBIDDEN");
        expectNoPath(view.sandboxProjection);
        await portal.call("sendMessage", { sessionId, prompt: "RUN_FIRST_COMMAND" }, auth(ALICE));
        await expect.poll(async () => (await transport.mgmt.getSessionEvents(sessionId, 0, 500))
            .filter((one) => /error|unavailable/.test(one.eventType)).length, { timeout: 60_000 }).toBeGreaterThan(0);
        const all = await transport.mgmt.getSessionEvents(sessionId, 0, 500);
        expectNoPath(all.filter((one) => /error|unavailable/.test(one.eventType)).map((one) => one.data));
        expect(acquiredBy(sessionId)).toEqual([]);
    });

    it("a revoked mapping or an unavailable root shows no folder, never a Linux one", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create();
        const config = transport.mgmt.config;
        const provider = config.workspaceProvider;
        const { "dev:alice": _alice, ...others } = OWNERS;
        const look = async () => {
            transport.mgmt._sandboxDescribeCache.clear();
            const list = await folderList(sessionId);
            const { sandboxProjection } = await transport.mgmt.getSessionWorkspace(sessionId);
            expectNoPath(sandboxProjection.lastError);
            return { folders: list.folders, code: sandboxProjection.lastError?.code };
        };
        try {
            config.workspaceProvider = providerFor(() => transport.mgmt._catalog, others);
            expect(await look()).toEqual({ folders: [], code: "WORKSPACE_FORBIDDEN" });
        } finally {
            config.workspaceProvider = provider;
        }
        const marker = path.join(roots.wintrial, MARKER_FILE);
        fs.renameSync(marker, `${marker}.off`);
        try {
            expect(await look()).toEqual({ folders: [], code: "WORKSPACE_UNAVAILABLE" });
        } finally {
            fs.renameSync(`${marker}.off`, marker);
        }
        transport.mgmt._sandboxDescribeCache.clear();
        expect(places(await folderList(sessionId))).toEqual(aliceFolder);
    });

    it("never lists the saved folder when the provider does not verify it", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create();
        const config = transport.mgmt.config;
        const provider = config.workspaceProvider;
        try {
            config.workspaceProvider = {
                ...provider,
                async describeForSandbox(req) {
                    const { folderSpecs: _specs, ...rest } = await provider.describeForSandbox(req);
                    return rest;
                },
            };
            expect((await folderList(sessionId)).folders).toEqual([]);
        } finally {
            config.workspaceProvider = provider;
        }
    });

    it("does not bring back a folder that the user cleared", { timeout: TIMEOUT }, async () => {
        const { sessionId } = await create();
        await transport.mgmt._catalog.recordEvents(sessionId, [{
            eventType: "session.workspace_changed", data: { revision: 1, workspace: null },
        }]);
        expect((await folderList(sessionId)).folders).toEqual([]);
    });

    it("leaves a Linux sandbox and a Worker session as they are", { timeout: TIMEOUT }, async () => {
        const linuxFolders = [
            { role: "working", root: "home", folder: `users/${personFolderName(ALICE, false)}`, available: true },
            { role: "extra", root: "shared", folder: "", available: true },
        ];
        for (const kind of [LINUX, { kind: "null" }]) {
            const { sessionId } = await create(kind);
            expect((await folderList(sessionId)).folders).toEqual([]);
            await turn(sessionId, "hi");
            const list = await folderList(sessionId);
            expect(places(list)).toEqual(linuxFolders);
            expect(list.git).toBe(true);
            expect(list.folders.some((one) => "displayPath" in one)).toBe(false);
        }
    });

    // ── One saved choice ──

    const withClient = async (options, run) => {
        const client = new PilotSwarmClient({ ...clientOptions, workspaceProvider: providerFor(() => transport.mgmt._catalog), ...options });
        await client.start();
        try { return await run(client); } finally {
            await transport.mgmt._catalog.clearUserToolsSandboxDefault("dev:alice");
            await client.stop();
        }
    };
    const setDefault = (selection) => transport.mgmt._catalog.setToolsSandboxDefault({ scope: "user", ownerId: "dev:alice", selection });
    const savedDefaults = async (sessionId) => (await transport.mgmt._catalog.getSessionCreationConfig(sessionId))?.workspaceDefaults;
    const sandboxOf = async (sessionId) => {
        const binding = await transport.mgmt._catalog.getSessionSandboxBinding(sessionId);
        return binding?.sandboxId ? transport.mgmt._catalog.getToolsSandbox(binding.sandboxId) : null;
    };
    const saved1 = { workingFolder: { name: "home", root: "wintrial", folder: "alice/trial1", required: true }, extra: [] };
    /** The composed provider, with `before` run each time it is asked for a Windows folder. */
    const askedProvider = (before) => {
        const provider = providerFor(() => transport.mgmt._catalog);
        return {
            ...provider,
            async defaultFolders(ctx) {
                if (ctx.target?.sandboxOs === "windows") await before(ctx);
                return provider.defaultFolders(ctx);
            },
        };
    };
    const ownSession = { model: FIXTURE_QUALIFIED_MODEL, owner: ALICE };

    it("a Windows default starts in the folder too, from the first command", { timeout: TIMEOUT }, async () => {
        await setDefault(WINDOWS);
        try {
            const { sessionId } = await create(null);
            expect(places(await folderList(sessionId))).toEqual(aliceFolder);
            expect(await savedDefaults(sessionId)).toEqual(saved1);
            expect(await turn(sessionId, "RUN_FIRST_COMMAND")).toContain("trial1");
        } finally {
            await transport.mgmt._catalog.clearUserToolsSandboxDefault("dev:alice");
        }
    });

    it("a default that changes during creation: the sandbox and the folder are always of the same choice", { timeout: TIMEOUT }, async () => {
        await withClient({ workspaceProvider: askedProvider(() => setDefault(LINUX)) }, async (client) => {
            await setDefault(WINDOWS);
            const changed = await client.createSession(ownSession);
            expect((await sandboxOf(changed.sessionId)).profileId).toBe("linux-profile");
            expect(await savedDefaults(changed.sessionId)).toBeUndefined();
            // An explicit choice does not follow the default.
            const explicit = await client.createSession({ ...ownSession, toolsSandbox: WINDOWS });
            expect((await sandboxOf(explicit.sessionId)).profileId).toBe("win-profile");
            expect(await savedDefaults(explicit.sessionId)).toEqual(saved1);
        });
        let asked = 0;
        const flip = (ctx) => { asked += 1; return setDefault({ kind: "dedicated", profileId: ctx.target.profileId === "win-profile" ? "win-other" : "win-profile" }); };
        await withClient({ workspaceProvider: askedProvider(flip) }, async (client) => {
            await setDefault(WINDOWS);
            const error = await refusal(client.createSession({ ...ownSession, sessionId: "win-start-flip" }));
            expect(error).toMatchObject({ code: "SANDBOX_BUSY", retryable: true });
            expect(asked).toBe(2);
            expect(await transport.mgmt._catalog.getSession("win-start-flip")).toBeNull();
        });
    });

    it("without a Windows root: an explicit folder works alone, and no folder is a refusal", { timeout: TIMEOUT }, async () => {
        await withClient({ workspaceProvider: providerFor(() => transport.mgmt._catalog, OWNERS, null) }, async (client) => {
            const error = await refusal(client.createSession({ ...ownSession, toolsSandbox: WINDOWS }));
            expect(error).toMatchObject({ code: "WORKSPACE_UNAVAILABLE", retryable: false });
            const { sessionId } = await client.createSession({ ...ownSession, toolsSandbox: WINDOWS, workspace: { root: "wintrial", folder: "alice/trial1" } });
            expect(await savedDefaults(sessionId)).toBeNull();
            expect(places(await folderList(sessionId))).toEqual(aliceFolder);
        });
    });

    it("an unavailable folder check refuses the creation as retryable, and creates nothing", { timeout: TIMEOUT }, async () => {
        await withClient({ workspaceProvider: askedProvider(() => { throw new Error("lookup down"); }) }, async (client) => {
            await setDefault(WINDOWS);
            for (const extra of [{}, { toolsSandbox: WINDOWS }]) {
                const error = await refusal(client.createSession({ ...ownSession, sessionId: "win-start-down", ...extra }));
                expect(error).toMatchObject({ code: "WORKSPACE_UNAVAILABLE", retryable: true });
            }
            expect(await transport.mgmt._catalog.getSession("win-start-down")).toBeNull();
        });
    });

    it("a repeated creation, a lost reply and a restore keep the saved folder and sandbox", { timeout: TIMEOUT }, async () => {
        const otherFolder = { ...providerFor(() => transport.mgmt._catalog), async defaultFolders() { return { home: { name: "home", root: "home", folder: "users/dev-alice" } }; } };
        const sessionId = "win-start-repeat";
        let first;
        await withClient({}, async (client) => {
            await setDefault(WINDOWS);
            // The creation commits, and its reply is lost.
            const create = client._catalog.createSession.bind(client._catalog);
            client._catalog.createSession = async (...args) => { await create(...args); throw new Error("connection lost"); };
            expect((await refusal(client.createSession({ ...ownSession, sessionId }))).message).toBe("connection lost");
            first = (await sandboxOf(sessionId)).sandboxId;
        });
        await withClient({ workspaceProvider: otherFolder }, async (client) => {
            for (const toolsSandbox of [undefined, LINUX, WINDOWS]) {
                await client.createSession({ ...ownSession, sessionId, ...(toolsSandbox ? { toolsSandbox } : {}) });
                expect(await savedDefaults(sessionId)).toEqual(saved1);
                expect((await sandboxOf(sessionId)).sandboxId).toBe(first);
                expect(client.sessionConfigs.get(sessionId).workspaceDefaults).toEqual(saved1);
            }
            await client._catalog.softDeleteSession(sessionId);
            await client.createSession({ ...ownSession, sessionId });
            expect(await savedDefaults(sessionId)).toEqual(saved1);
            const restored = await sandboxOf(sessionId);
            expect(restored.sandboxId).not.toBe(first);
            expect(restored.profileSnapshot.sandboxOs).toBe("windows");
            expect(places(await folderList(sessionId))).toEqual(aliceFolder);
            // A child whose sandbox the catalog takes from its parent gets the parent's folder with it.
            const child = await client.createSession({ ...ownSession, parentSessionId: sessionId, nestingLevel: 1 });
            expect(await savedDefaults(child.sessionId)).toEqual(saved1);
        });
    });

    it("a repeated creation never gives a Windows folder to a session of another kind", { timeout: TIMEOUT }, async () => {
        await withClient({}, async (client) => {
            for (const [sessionId, toolsSandbox] of [["win-start-linux", LINUX], ["win-start-worker", { kind: "null" }]]) {
                await client.createSession({ ...ownSession, sessionId, toolsSandbox });
                const before = await savedDefaults(sessionId);
                await client.createSession({ ...ownSession, sessionId, toolsSandbox: WINDOWS });
                expect(await savedDefaults(sessionId)).toEqual(before);
                expect(client.sessionConfigs.get(sessionId).workspaceDefaults).toEqual(before);
            }
        });
    });

    it("a failed repeat leaves the first handle's folder alone", { timeout: TIMEOUT }, async () => {
        await withClient({}, async (client) => {
            const { sessionId } = await client.createSession({ ...ownSession, toolsSandbox: WINDOWS });
            const create = client._catalog.createSession.bind(client._catalog);
            client._catalog.createSession = async (...args) => { await create(...args); throw new Error("connection lost"); };
            await refusal(client.createSession({ ...ownSession, sessionId, toolsSandbox: LINUX }));
            expect(client.sessionConfigs.get(sessionId).workspaceDefaults).toEqual(saved1);
            expect(await savedDefaults(sessionId)).toEqual(saved1);
        });
    });

    it("a child or a restore that names the Windows folder gets no Linux extras", { timeout: TIMEOUT }, async () => {
        await withClient({}, async (client) => {
            const workspace = { root: "wintrial", folder: "alice/trial1" };
            const parent = await client.createSession({ ...ownSession, toolsSandbox: WINDOWS });
            const child = await client.createSession({ ...ownSession, parentSessionId: parent.sessionId, nestingLevel: 1, workspace });
            expect(await savedDefaults(child.sessionId)).toEqual(saved1);
            await client._catalog.softDeleteSession(parent.sessionId);
            await client.createSession({ ...ownSession, sessionId: parent.sessionId, workspace });
            const restored = await client._catalog.getSessionCreationConfig(parent.sessionId);
            expect(restored.workspace).toMatchObject(workspace);
            expect(restored.workspaceDefaults).toEqual(saved1);
        });
    });

    it("a named Windows sandbox takes its owner's folder; a refusal reserves nothing, also when it is repeated", { timeout: TIMEOUT }, async () => {
        const make = (principal) => portal.call("createToolsSandbox", {
            name: "win-box", profileId: "win-profile", idempotencyKey: `key-${principal.subject}`,
        }, auth(principal));
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const error = await refusal(make(BOB));
            expect(error.code).toBe("WORKSPACE_FORBIDDEN");
            expectNoPath(error.message);
        }
        const { rows } = await transport.mgmt._catalog.pool.query(
            `SELECT compute_state FROM "${env.cmsSchema}".tools_sandboxes WHERE owner_id = 'dev:bob'`);
        expect(rows).toEqual([]);
        const box = await make(ALICE);
        const { sessionId } = await create({ kind: "shared", sandboxId: box.sandboxId });
        const list = await folderList(sessionId);
        expect(places(list)).toEqual(aliceFolder);
        expect(list.git).toBe(false);
    });

    it("a named sandbox whose folder was refused is never reported as created", { timeout: TIMEOUT }, async () => {
        const make = () => portal.call("createToolsSandbox", {
            name: "other-folder", profileId: "win-profile", idempotencyKey: "key-other", workspace: { root: "wintrial", folder: "carol/trial1" },
        }, auth(ALICE));
        expect((await refusal(make())).code).toBe("WORKSPACE_FORBIDDEN");
        const catalog = transport.mgmt._catalog;
        const readReceipt = catalog.getToolsSandboxCreationReceipt;
        // Again, and as a request that began before the first one was refused.
        for (const overlapping of [false, true]) {
            if (overlapping) catalog.getToolsSandboxCreationReceipt = async () => null;
            try {
                const repeated = await refusal(make());
                expect(repeated.code).toBe("WORKSPACE_UNAVAILABLE");
                expect(repeated.message).toContain("was not created");
                expectNoPath(repeated.message);
            } finally {
                catalog.getToolsSandboxCreationReceipt = readReceipt;
            }
        }
    });
});
