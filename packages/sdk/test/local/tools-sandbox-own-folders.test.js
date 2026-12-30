/**
 * The folders that are only in a sandbox (ToolsSandboxProfile.ownFolders) in the Workspace tab. Real sessions: worker, portal
 * runtime and Copilot CLI on PostgreSQL 16, with the model scripted. The provider reads a real folder with a real repository.
 */
import "../helpers/tools-sandbox-on.js";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { acquireFileCallSlot } from "../../dist/workspace-files.js";
import { ToolsSandboxProviderError, combineWorkspaceProviders } from "../../dist/index.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 180_000 };
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const respond = (_request, { step }) => (step === 0 ? { tools: [{ name: "bash", args: { command: "echo ran", description: "work" } }] } : { content: "done" });

function clone(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const git = (...args) => execFileSync("git", ["-c", "user.name=Ana", "-c", "user.email=ana@example.com", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "login.txt"), "old\n");
    git("add", "."); git("commit", "-qm", "Start");
    fs.writeFileSync(path.join(dir, "login.txt"), "new\n");
}

/** What a provider does, for a folder of this machine. `asked` has each call. */
function filesOf(asked, state) {
    const at = (name, act) => async (place) => {
        asked.push([name, place.path, place.binding]);
        if (state.fails) throw state.fails;
        const full = path.join(place.folder.path, place.path);
        const info = fs.lstatSync(full, { throwIfNoEntry: false });
        return info ? act(full, info, place) : { problem: "not_found" };
    };
    const entry = (info) => ({ kind: info.isDirectory() ? "folder" : info.isSymbolicLink() ? "link" : "file", size: info.size, modifiedAt: info.mtimeMs });
    return {
        list: at("list", (full) => ({ entries: fs.readdirSync(full).map((name) => ({ name, ...entry(fs.lstatSync(path.join(full, name))) })) })),
        stat: at("stat", (_full, info) => entry(info)),
        read: at("read", (full, info) => (info.isFile() ? { bytes: fs.readFileSync(full), modifiedAt: info.mtimeMs } : { problem: info.isSymbolicLink() ? "link" : "not_a_file" })),
        git: at("git", (full, _info, { args }) => { const { status, stdout, stderr } = spawnSync("git", args, { cwd: full, encoding: "utf8" }); return { exitCode: status, stdout, stderr, truncated: false }; }),
    };
}

async function withStack(body) {
    const stack = await startScenarioStack(getEnv(), { respond });
    const { mgmt } = stack.portal.transport, { provider } = stack, s = `"${getEnv().cmsSchema}"`;
    const work = path.join(stack.gitRoot, "only-in-the-sandbox"), asked = [], places = [], state = { fails: null };
    clone(path.join(work, "app"));
    fs.symlinkSync("/etc/hostname", path.join(work, "out"));
    const listProfiles = provider.listProfiles.bind(provider);
    provider.listProfiles = async () => (await listProfiles()).map((one) => ({ ...one, ownFolders: [{ name: "work", path: work }] }));
    provider.files = filesOf(asked, state);
    const box = async (sessionId) => (await stack.sqlPool.query(`SELECT t.*, (SELECT count(*)::int FROM ${s}.managed_tool_calls) AS calls FROM ${s}.tools_sandboxes t JOIN ${s}.session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1`, [sessionId])).rows[0];
    const x = {
        stack, asked, places, state, mgmt, work, box, s,
        open: async (toolsSandbox = DEDICATED) => {
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, ...(toolsSandbox ? { toolsSandbox } : {}) });
            await stack.call("sendMessage", { sessionId, prompt: "Work." });
            await stack.waitForTurn(sessionId, 0, 60_000);
            return sessionId;
        },
        tab: (sessionId, auth) => stack.call("listSessionWorkspaceFolders", { sessionId }, auth),
        own: async (sessionId) => (await x.tab(sessionId)).folders.find((one) => one.id === "sandbox:work"),
        look: (sessionId, call, auth) => stack.call("sessionWorkspaceFiles", { sessionId, call: { folder: "sandbox:work", ...call } }, auth),
        /** The session is made again with the same ID: the row and its binding get another lifetime. */
        again: async (sessionId) => {
            const client = await stack.sqlPool.connect();
            try {
                await client.query("BEGIN");
                await client.query("SET LOCAL session_replication_role = replica");
                await client.query(`UPDATE ${s}.session_sandbox_bindings b SET lifetime_id = $2 FROM ${s}.sessions one WHERE one.session_id = $1 AND b.session_id = $1 AND b.lifetime_id = one.lifetime_id`, [sessionId, crypto.randomUUID()]);
                await client.query(`UPDATE ${s}.sessions one SET lifetime_id = b.lifetime_id FROM ${s}.session_sandbox_bindings b WHERE one.session_id = $1 AND b.session_id = $1`, [sessionId]);
                await client.query("COMMIT");
            } finally { client.release(); }
        },
        /** `act` runs after the provider has read the true answer, and before PilotSwarm gets it. */
        late: (name, act) => { const before = provider.files[name]; provider.files[name] = async (place) => { const answer = await before(place); provider.files[name] = before; await act(); return answer; }; },
        lifetime: async (sessionId) => (await stack.sqlPool.query(`SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`, [sessionId])).rows[0].lifetime_id,
        /** A call whose access was checked for this lifetime of the session, as the web server hands it on. */
        allowedFor: (sessionId, lifetimeId, call) => mgmt._runWithPortalAccessHint(sessionId, { lifetimeId, toolsSandboxKind: "dedicated", toolsSandboxMembershipState: "active", canReadFiles: true }, call),
        sleep: async (sessionId) => {
            const { sandbox_id: sandboxId, version } = await box(sessionId);
            await stack.call("stopToolsSandboxCompute", { sandboxId, version: Number(version) });
            await expect.poll(async () => (await box(sessionId)).compute_state, { timeout: 20_000 }).toBe("stopped");
        },
    };
    try { await body(x); } finally { await stack.stop(); }
}

describe("The folders that are only in a sandbox", () => {
    it("the owner sees files, changes and history while it runs, and a look records nothing and keeps nothing awake", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        const before = await x.box(sessionId), starts = x.stack.provider.observedAcquires.length;
        expect(await x.own(sessionId)).toEqual({
            id: "sandbox:work", name: "work", role: "extra", home: false, root: "", folder: "", opened: true, available: true, readOnly: true, inSandbox: true,
            git: true, base: x.work, note: "in the sandbox, read-only", instance: expect.any(String),
        });
        expect(x.asked, "a folder in the list asks the sandbox nothing").toEqual([]);
        expect((await x.look(sessionId, { op: "list" })).entries.map(({ name, kind }) => [name, kind])).toEqual([["app", "dir"], ["out", "link"]]);
        const file = await x.look(sessionId, { op: "read", path: "app/login.txt" });
        expect(Buffer.from(file.contentBase64, "base64").toString()).toBe("new\n");
        expect((await x.look(sessionId, { op: "stat", path: "app/login.txt" })).etag).toBe(file.etag);
        await expect(x.look(sessionId, { op: "read", path: "out" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_OUTSIDE" });
        expect(await x.look(sessionId, { op: "git", what: "repos" })).toEqual({ top: false, repos: ["app"], truncated: false });
        expect(await x.look(sessionId, { op: "git", what: "status", repo: "app" })).toMatchObject({ available: true, branch: "main", files: [{ path: "login.txt" }] });
        expect((await x.look(sessionId, { op: "git", what: "log", repo: "app" })).commits.map((one) => one.subject)).toEqual(["Start"]);
        expect(x.asked[0][2]).toMatchObject({ sandboxId: before.sandbox_id, allocationId: before.allocation_id });
        for (const change of [{ op: "write", path: "a", contentBase64: "" }, { op: "delete", path: "app" }, { op: "git", what: "checkout", repo: "app", to: "x" }, { op: "git", what: "restore", repo: "app" }]) {
            await expect(x.look(sessionId, change), JSON.stringify(change)).rejects.toMatchObject({ code: "WORKSPACE_FILES_READ_ONLY" });
        }
        const after = await x.box(sessionId);
        expect([after.calls, after.last_activity_at, after.version, x.stack.provider.observedAcquires.length]).toEqual([before.calls, before.last_activity_at, before.version, starts]);
    }));

    it("asleep: the folder says so, no look wakes it, and the button does, once also for two at the same time", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        await x.sleep(sessionId);
        const starts = x.stack.provider.observedAcquires.length;
        expect(await x.own(sessionId)).toMatchObject({ available: false, opened: false, asleep: true, unavailable: expect.stringMatching(/sleeps/) });
        for (const op of ["list", "stat", "read"]) await expect(x.look(sessionId, { op, path: "app/login.txt" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_ASLEEP", status: 409 });
        expect(await x.look(sessionId, { op: "git", what: "status", repo: "app" })).toMatchObject({ repo: true, computeStopped: true, available: false });
        expect(await x.look(sessionId, { op: "git", what: "repos" })).toMatchObject({ unavailable: true });
        expect([x.asked, x.stack.provider.observedAcquires.length, (await x.box(sessionId)).compute_state]).toEqual([[], starts, "stopped"]);

        const [one, other] = await Promise.all([1, 2].map(() => x.stack.call("restartToolsSandbox", { sessionId, onlyIfStopped: true })));
        expect([one.state, other.state, one.endedCalls]).toEqual(["running", "running", []]);
        const awake = await x.box(sessionId);
        expect((await x.look(sessionId, { op: "list" })).entries).toHaveLength(2);
        await x.stack.call("restartToolsSandbox", { sessionId, onlyIfStopped: true });
        expect((await x.box(sessionId)).allocation_id, "one that runs stays").toBe(awake.allocation_id);
    }));

    it("it stops in the middle: the answer is that it sleeps, and an outage of the provider is no sleep", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        x.state.fails = new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", message: "secret detail", retryable: true });
        await expect(x.look(sessionId, { op: "list" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_BUSY", message: expect.not.stringContaining("secret") });
        const list = x.stack.provider.files.list;
        x.state.fails = null;
        x.stack.provider.files.list = async () => ({ problem: "not_running" });
        await expect(x.look(sessionId, { op: "list" }), "PilotSwarm does not know of a sleep, so there is no button").rejects.toMatchObject({ code: "WORKSPACE_FILES_BUSY", message: expect.stringMatching(/[Rr]estart/) });
        x.stack.provider.files.list = async (place) => { await x.sleep(sessionId); x.state.fails = new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", message: "gone", retryable: false }); return list(place); };
        await expect(x.look(sessionId, { op: "list" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_ASLEEP" });
        expect((await x.box(sessionId)).compute_state).toBe("stopped");
    }));

    it("a late answer of an older session, or of a sandbox that stopped, never goes out", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        const looks = [["list", { op: "list" }], ["stat", { op: "stat", path: "app/login.txt" }], ["read", { op: "read", path: "app/login.txt" }], ["git", { op: "git", what: "log", repo: "app" }], ["list", { op: "git", what: "repos" }]];
        for (const [name, call] of looks) {
            x.late(name, () => x.again(sessionId));
            await expect(x.look(sessionId, call), JSON.stringify(call)).rejects.toMatchObject({ code: "WORKSPACE_FILES_FOLDER_UNKNOWN" });
            expect(await x.look(sessionId, { op: "list" }), "the next look is good").toMatchObject({ ok: true });
        }
        x.late("read", () => x.sleep(sessionId));
        await expect(x.look(sessionId, { op: "read", path: "app/login.txt" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_ASLEEP" });
        await x.stack.call("restartToolsSandbox", { sessionId, onlyIfStopped: true });
        // It slept and runs again while the answer was on its way: that was another start.
        x.late("read", async () => { await x.sleep(sessionId); await x.stack.call("restartToolsSandbox", { sessionId, onlyIfStopped: true }); });
        await expect(x.look(sessionId, { op: "read", path: "app/login.txt" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_BUSY" });
    }));

    it("an access that was checked for an older session reads, shows and starts nothing", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(), old = await x.lifetime(sessionId);
        const { instance } = await x.own(sessionId);
        expect(instance).toMatch(/^[0-9a-f]{16}$/);
        await x.again(sessionId);
        expect((await x.own(sessionId)).instance, "another session is another folder").not.toBe(instance);
        x.asked.length = 0;
        for (const call of [{ op: "list" }, { op: "read", path: "app/login.txt" }, { op: "git", what: "repos" }]) {
            await expect(x.allowedFor(sessionId, old, () => x.mgmt.sessionWorkspaceFiles(sessionId, { folder: "sandbox:work", ...call }))).rejects.toMatchObject({ code: "WORKSPACE_FILES_FOLDER_UNKNOWN" });
        }
        const view = await x.allowedFor(sessionId, old, () => x.mgmt.getSessionWorkspace(sessionId));
        expect(view.sandboxProjection?.own).toBeUndefined();
        expect(x.asked).toEqual([]);

        const now = await x.own(sessionId);
        await x.sleep(sessionId);
        expect((await x.own(sessionId)).instance, "the same folder while it sleeps").toBe(now.instance);
        const starts = x.stack.provider.observedAcquires.length;
        const owner = (await x.box(sessionId)).owner_id, [provider, ...subject] = owner.split(":");
        const caller = { provider, subject: subject.join(":"), isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
        await expect(x.allowedFor(sessionId, old, () => x.mgmt.restartToolsSandbox(caller, { sessionId, onlyIfStopped: true }))).rejects.toMatchObject({ status: 404 });
        // The session is made again after the check, while its folders are prepared.
        const host = x.mgmt._toolsSandboxService._controlHost, resolve = host.resolveContext;
        host.resolveContext = async (...args) => { const context = await resolve.call(host, ...args); host.resolveContext = resolve; await x.again(sessionId); return context; };
        await expect(x.mgmt.restartToolsSandbox(caller, { sessionId, onlyIfStopped: true })).rejects.toMatchObject({ code: "SANDBOX_DETACHED" });
        expect([x.stack.provider.observedAcquires.length, (await x.box(sessionId)).compute_state]).toEqual([starts, "stopped"]);
        expect((await x.mgmt.restartToolsSandbox(caller, { sessionId, onlyIfStopped: true })).state).toBe("running");
    }));

    it("a look that hangs before or after the read ends in time, and gives its place back", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        await x.look(sessionId, { op: "list" });
        const { workspaceFiles } = x.mgmt.config, { provider } = x.stack, catalog = x.mgmt._catalog;
        x.mgmt.config.workspaceFiles = { ...workspaceFiles, timeoutMs: 400 };
        const { listProfiles } = provider, { getToolsSandbox } = catalog, never = () => new Promise(() => {});
        let left = 0;
        const hangs = {
            "the profiles": [() => { x.mgmt._ownFolders.clear(); provider.listProfiles = never; }, () => { provider.listProfiles = listProfiles; x.mgmt._ownFolders.clear(); }],
            "the check before the read": [() => { catalog.getToolsSandbox = never; }, () => { delete catalog.getToolsSandbox; }],
            "the check after the read": [() => { left = 1; catalog.getToolsSandbox = (...args) => (left-- > 0 ? getToolsSandbox.apply(catalog, args) : never()); }, () => { delete catalog.getToolsSandbox; }],
        };
        for (const [name, [hang, heal]] of Object.entries(hangs)) {
            hang();
            const began = Date.now();
            const looks = await Promise.allSettled([1, 2].map(() => x.mgmt.sessionWorkspaceFiles(sessionId, { folder: "sandbox:work", op: "read", path: "app/login.txt" })));
            expect(looks.map(({ reason }) => reason?.code), name).toEqual(["WORKSPACE_FILES_TIMEOUT", "WORKSPACE_FILES_TIMEOUT"]);
            expect(Date.now() - began, name).toBeLessThan(2_000);
            const places = [await acquireFileCallSlot("read", 50), await acquireFileCallSlot("read", 50)];
            for (const release of places) release();
            heal();
        }
        expect((await x.look(sessionId, { op: "read", path: "app/login.txt" })).ok).toBe(true);
    }));

    it("settings from before an outage are used for a minute at most, and a detach during the list of folders counts", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(), { provider } = x.stack, { listProfiles } = provider;
        expect(await x.own(sessionId)).toBeTruthy();
        const later = async (seconds) => { for (const one of x.mgmt._ownFolders.values()) { one.askedAt -= seconds * 1_000; (await one.answer).at -= seconds * 1_000; } };
        provider.listProfiles = async () => { throw new Error("away"); };
        await later(40);
        expect(await x.own(sessionId), "the last good answer").toBeTruthy();
        await later(21);
        expect(await x.own(sessionId), "61 seconds old, and nobody asked again since").toBeUndefined();
        await expect(x.look(sessionId, { op: "list" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_FOLDER_UNKNOWN" });
        x.mgmt._ownFolders.clear();
        provider.listProfiles = async (...args) => { provider.listProfiles = listProfiles; const all = await listProfiles(...args); await x.again(sessionId); return all; };
        expect(await x.own(sessionId), "the session was made again while the profiles were on their way").toBeUndefined();
        expect(await x.own(sessionId)).toBeTruthy();
    }));

    it("a host says \"not shown yet\" about the same folder: its hint goes away when the folder is there, awake and asleep", TIMEOUT, () => withStack(async (x) => {
        const hint = { name: "work", root: "", folder: "work", note: "not shown yet", unavailable: "Nobody can see this disk." };
        const other = { name: "docs", root: "", folder: "docs", unavailable: "It is being prepared." };
        x.mgmt.config.workspaceProvider = combineWorkspaceProviders([x.stack.workspaceProvider, {
            listRoots: async () => [], ensureAttached: async () => ({ ok: false, code: "WORKSPACE_ROOT_UNKNOWN", message: "none" }), foldersToShow: async () => x.hints ?? [hint, other],
        }]);
        const sessionId = await x.open();
        const ids = async () => (await x.tab(sessionId)).folders.map((one) => one.id).filter((id) => /^(shown|sandbox):/.test(id)).sort();
        expect(await ids()).toEqual(["sandbox:work", "shown:docs"]);
        await x.sleep(sessionId);
        expect(await ids()).toEqual(["sandbox:work", "shown:docs"]);
        const saved = { name: "work", root: "git", folder: "saved/work", unavailable: "Its files are being prepared." };
        x.hints = [saved];
        x.mgmt._foldersToShow.clear();
        expect(await ids(), "a saved repository with the name work is another folder").toEqual(["sandbox:work", "shown:work"]);
        x.hints = null;
        x.mgmt._foldersToShow.clear();
        x.stack.provider.files = undefined;
        expect(await ids(), "without the live folder, the hint is right").toEqual(["shown:docs", "shown:work"]);
    }));

    it("nobody else sees it, a session on the Worker has none, and a provider without the calls has none", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(), { bobAuth } = x.stack;
        await x.mgmt.grantSessionShare(sessionId, bobAuth.principal, "read");
        await expect(x.tab(sessionId, bobAuth)).rejects.toThrow();
        for (const call of [{ op: "list" }, { op: "read", path: "app/login.txt" }, { op: "git", what: "log", repo: "app" }]) await expect(x.look(sessionId, call, bobAuth)).rejects.toThrow();
        await expect(x.stack.call("restartToolsSandbox", { sessionId, onlyIfStopped: true }, bobAuth)).rejects.toThrow();
        expect(JSON.stringify(await x.stack.call("getSessionWorkspace", { sessionId }, bobAuth))).not.toContain("only-in-the-sandbox");
        const plain = await x.open(null);
        expect(await x.own(plain)).toBeUndefined();
        await expect(x.look(plain, { op: "list" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_FOLDER_UNKNOWN" });
        await expect(x.look(sessionId, { op: "list", folder: "sandbox:other" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_FOLDER_UNKNOWN" });
        expect(x.asked).toEqual([]);
        x.stack.provider.files = undefined;
        expect(await x.own(sessionId)).toBeUndefined();
        await expect(x.look(sessionId, { op: "list" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_FOLDER_UNKNOWN" });
    }));

    describe("a clone whose files are on the disk of the sandbox", () => {
        /** The session is in the clone "app". In the sandbox, the same path shows other files: those of its own disk. */
        const withClone = (body, workspaceRoots = ["git"], below = "") => withStack(async (x) => {
            const { stack } = x, { provider } = stack, sessionId = crypto.randomUUID(), { workspace } = await stack.createRepoClone(sessionId);
            const usual = path.join(stack.gitRoot, workspace.folder), disk = path.join(stack.gitRoot, "disk-of-the-sandbox");
            execFileSync("git", ["worktree", "add", "-q", "-b", "agent", disk], { cwd: usual });
            fs.writeFileSync(path.join(disk, "notes.txt"), "only in the sandbox\n");
            for (const at of [usual, disk]) fs.mkdirSync(path.join(at, "docs"), { recursive: true });
            fs.writeFileSync(path.join(disk, "docs/guide.txt"), "guide\n");
            execFileSync("git", ["add", "notes.txt", "docs"], { cwd: disk });
            execFileSync("git", ["-c", "user.name=Ana", "-c", "user.email=ana@example.com", "commit", "-qm", "Notes of the agent"], { cwd: disk });
            fs.writeFileSync(path.join(disk, "open.txt"), "no commit yet\n");
            const listProfiles = provider.listProfiles.bind(provider);
            provider.listProfiles = async () => (await listProfiles()).map(({ ownFolders, ...one }) => one);
            for (const [name, ask] of Object.entries(provider.files)) provider.files[name] = (place) => { x.places.push(place.folder); return ask(place.folder.path.startsWith(usual) ? { ...place, folder: { ...place.folder, path: disk + place.folder.path.slice(usual.length) } } : place); };
            provider.files.workspaceRoots = workspaceRoots;
            await stack.portal.transport.client.createSession({ model: FIXTURE_QUALIFIED_MODEL, owner: stack.auth.principal, workspace: { schema: 1, ...workspace, folder: workspace.folder + below }, sessionId, toolsSandbox: DEDICATED });
            await stack.call("sendMessage", { sessionId, prompt: "Work." });
            await stack.waitForTurn(sessionId, 0, 60_000);
            const working = async () => (await x.tab(sessionId)).folders.find((one) => one.id === "working");
            await body({ ...x, sessionId, folder: workspace.folder, usual, disk, working, ask: (call) => x.look(sessionId, { folder: "working", ...call }) });
        });

        it("the working folder shows the files, the changes and the history of the sandbox", TIMEOUT, () => withClone(async ({ sessionId, folder, usual, working, ask, places, box, tab, stack }) => {
            const before = await box(sessionId), starts = stack.provider.observedAcquires.length;
            expect(await working()).toEqual({
                id: "working", name: path.basename(folder), role: "working", home: false, root: "git", folder, opened: true, available: true, readOnly: true, inSandbox: true,
                git: true, base: usual, note: "the agent works here, read-only", instance: expect.stringMatching(/^[0-9a-f]{16}$/),
            });
            const { folders } = await tab(sessionId);
            expect(folders.filter((one) => one.inSandbox).map((one) => one.id), "no second folder for the same clone, and the home stays").toEqual(["working"]);
            expect(folders.some((one) => one.home && one.available)).toBe(true);
            expect((await ask({ op: "list" })).entries.map((one) => one.name)).toEqual(expect.arrayContaining([".git", "notes.txt", "open.txt"]));
            expect(Buffer.from((await ask({ op: "read", path: "notes.txt" })).contentBase64, "base64").toString()).toBe("only in the sandbox\n");
            expect(await ask({ op: "git", what: "repos" })).toEqual({ top: true, repos: [], truncated: false });
            expect(await ask({ op: "git", what: "status" })).toMatchObject({ available: true, branch: "agent", files: [{ path: "open.txt" }] });
            expect((await ask({ op: "git", what: "log" })).commits[0].subject).toBe("Notes of the agent");
            expect(execFileSync("git", ["log", "-1", "--format=%s", "agent"], { cwd: usual }).toString().trim(), "the commit is in the clone at once").toBe("Notes of the agent");
            expect(places.every(({ name, path: at }) => name === "working" && at === usual), "the provider gets the usual path").toBe(true);
            const after = await box(sessionId);
            expect([after.calls, after.last_activity_at, after.version, stack.provider.observedAcquires.length]).toEqual([before.calls, before.last_activity_at, before.version, starts]);
        }));

        it("nobody changes it there: no write, no move into it, no checkout", TIMEOUT, () => withClone(async ({ sessionId, ask, look, usual, disk }) => {
            for (const change of [{ op: "write", path: "a.txt", contentBase64: "" }, { op: "mkdir", path: "a" }, { op: "delete", path: "notes.txt" }, { op: "git", what: "checkout", branch: "main" }, { op: "git", what: "restore" }]) {
                await expect(ask(change), JSON.stringify(change)).rejects.toMatchObject({ code: "WORKSPACE_FILES_READ_ONLY" });
            }
            const home = (await look(sessionId, { op: "list", folder: "extra:home" }).catch(() => null)) ? "extra:home" : "working";
            await expect(look(sessionId, { op: "move", folder: home, path: "README.txt", toFolder: "working", toPath: "README.txt" })).rejects.toMatchObject({ code: expect.stringMatching(/READ_ONLY|FOLDER_UNKNOWN/) });
            expect([fs.existsSync(path.join(usual, "a.txt")), fs.existsSync(path.join(disk, "notes.txt"))]).toEqual([false, true]);
        }));

        it("asleep, it says so and wakes nothing", TIMEOUT, () => withClone(async ({ sessionId, working, ask, sleep, places, stack }) => {
            const awake = await working();
            await sleep(sessionId);
            const starts = stack.provider.observedAcquires.length;
            places.length = 0;
            expect(await working()).toMatchObject({ available: false, opened: false, asleep: true, unavailable: expect.stringMatching(/sleeps/), base: awake.base, instance: awake.instance });
            for (const op of ["list", "stat", "read"]) await expect(ask({ op, path: "notes.txt" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_ASLEEP" });
            expect(await ask({ op: "git", what: "log" })).toMatchObject({ repo: true, computeStopped: true, available: false });
            expect([places, stack.provider.observedAcquires.length]).toEqual([[], starts]);
        }));

        it("the session is another one before the answer: no file of this host goes out", TIMEOUT, () => withClone(async ({ sessionId, ask, tab, again, mgmt }) => {
            const { _ownFoldersOf: profile, _sandboxToLookInto: binding } = mgmt;
            // Before the first look at the sandbox, and between the two.
            for (const [name, isFirst] of [["_sandboxToLookInto", true], ["_ownFoldersOf", false]]) for (const look of [() => tab(sessionId), () => ask({ op: "list" }), () => ask({ op: "read", path: "README.md" }), () => ask({ op: "git", what: "log" })]) {
                let isOver = false;
                const go = async () => { if (!isOver) { isOver = true; await again(sessionId); } };
                Object.assign(mgmt, { _ownFoldersOf: profile, _sandboxToLookInto: binding });
                const real = mgmt[name];
                mgmt[name] = async function (...args) { if (isFirst) await go(); const answer = await real.apply(this, args); await go(); return answer; };
                const answer = await look().catch((error) => error);
                expect(isOver).toBe(true);
                if (answer.folders) expect(answer.folders.find(({ id }) => id === "working")).toMatchObject({ available: false, inSandbox: true, readOnly: true, unavailable: expect.stringMatching(/changes now/) });
                else expect(answer.code).toMatch(/FOLDER_UNKNOWN|NOT_OPENED|BUSY/);
            }
        }));

        it("a session that stands in a folder of the clone has its files, changes and history too", TIMEOUT, () => withClone(async ({ ask, usual, working, places }) => {
            expect(await working()).toMatchObject({ inSandbox: true, base: `${usual}/docs` });
            expect((await ask({ op: "list" })).entries.map(({ name }) => name)).toEqual(["guide.txt"]);
            expect(await ask({ op: "git", what: "repos" })).toEqual({ top: true, repos: [], truncated: false });
            expect((await ask({ op: "git", what: "log" })).commits[0].subject).toBe("Notes of the agent");
            expect(await ask({ op: "git", what: "status" })).toMatchObject({ available: true, branch: "agent" });
            expect([...new Set(places.map(({ path: at }) => at))].sort()).toEqual([usual, `${usual}/docs`]);
        }, ["git"], "/docs"));

        it("another root, and a provider without the field: the folder is served from here, as before", TIMEOUT, () => withClone(async ({ working, ask, places }) => {
            const one = await working();
            expect([one.inSandbox, one.available]).toEqual([undefined, true]);
            expect((await ask({ op: "list" })).entries.map(({ name }) => name)).not.toContain("notes.txt");
            expect(places).toEqual([]);
        }, ["shared"]));

        it("a provider that says nothing about its profiles any more: the folder of this host never takes its place", TIMEOUT, () => withClone(async ({ working, ask, stack, mgmt }) => {
            stack.provider.listProfiles = async () => { throw new Error("no answer"); };
            mgmt._ownFolders.clear();
            expect(await working()).toMatchObject({ inSandbox: true, readOnly: true });
            expect((await ask({ op: "list" })).entries.map(({ name }) => name)).toContain("notes.txt");
            await expect(ask({ op: "write", path: "a.txt", contentBase64: "" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_READ_ONLY" });
        }));
    });
});
