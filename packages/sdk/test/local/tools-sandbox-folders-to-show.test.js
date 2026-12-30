/**
 * Folders that only the Workspace tab shows (WorkspaceProvider.foldersToShow): the sandbox does not have them, nobody changes
 * them, and Git in them needs no pod. Real sessions: worker, portal runtime and Copilot CLI on PostgreSQL 16, with the model
 * scripted, and a real repository.
 */
import "../helpers/tools-sandbox-on.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { combineWorkspaceProviders } from "../../dist/index.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 180_000 };
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const respond = (_request, { step }) => (step === 0 ? { tools: [{ name: "bash", args: { command: "echo ran", description: "work" } }] } : { content: "done" });

/** A repository with `main`, and one commit more on `topic`. */
function savedBranch(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const git = (...args) => execFileSync("git", ["-c", "user.name=Ana", "-c", "user.email=ana@example.com", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "login.txt"), "old\n");
    git("add", "."); git("commit", "-qm", "Start");
    git("switch", "-qc", "topic");
    fs.writeFileSync(path.join(dir, "login.txt"), "fixed\n");
    git("commit", "-qam", "Fix the login");
}

async function withStack(body) {
    const stack = await startScenarioStack(getEnv(), { respond });
    const { mgmt } = stack.portal.transport;
    const asked = [];
    const answer = { now: () => [{ name: "app", root: "git", folder: "saved/app", note: "saved by the agent" }] };
    mgmt.config.workspaceProvider = combineWorkspaceProviders([stack.workspaceProvider, {
        listRoots: async () => [], ensureAttached: async () => ({ ok: false, code: "WORKSPACE_ROOT_UNKNOWN", message: "none" }),
        foldersToShow: async (request) => { asked.push(request); return answer.now(); },
    }]);
    savedBranch(path.join(stack.gitRoot, "saved/app"));
    const x = {
        stack, asked, answer, mgmt,
        open: async (toolsSandbox = DEDICATED) => {
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, ...(toolsSandbox ? { toolsSandbox } : {}) });
            await stack.call("sendMessage", { sessionId, prompt: "Work." });
            await stack.waitForTurn(sessionId, 0, 60_000);
            return sessionId;
        },
        tab: (sessionId) => stack.call("listSessionWorkspaceFolders", { sessionId }),
        file: (sessionId, call, auth) => stack.call("sessionWorkspaceFiles", { sessionId, call: { folder: "shown:app", operationId: crypto.randomUUID(), ...call } }, auth),
        /** The session is made again with the same ID: the row and its binding get another lifetime. */
        again: async (sessionId) => {
            const s = `"${getEnv().cmsSchema}"`, client = await stack.sqlPool.connect();
            try {
                await client.query("BEGIN");
                await client.query("SET LOCAL session_replication_role = replica");
                await client.query(`UPDATE ${s}.session_sandbox_bindings b SET lifetime_id = $2 FROM ${s}.sessions one WHERE one.session_id = $1 AND b.session_id = $1 AND b.lifetime_id = one.lifetime_id`, [sessionId, crypto.randomUUID()]);
                await client.query(`UPDATE ${s}.sessions one SET lifetime_id = b.lifetime_id FROM ${s}.session_sandbox_bindings b WHERE one.session_id = $1 AND b.session_id = $1`, [sessionId]);
                await client.query("COMMIT");
            } finally { client.release(); }
        },
        /** So many seconds pass for the kept answers. With 5 or more, the next call asks the provider again. */
        later: async (seconds = 6) => {
            for (const one of mgmt._foldersToShow.values()) { one.askedAt -= seconds * 1_000; const answer = await (one.answer ?? {}); if (answer.at) answer.at -= seconds * 1_000; }
        },
    };
    try { await body(x); } finally { await stack.stop(); }
}

describe("Folders that only the Workspace tab shows", () => {
    it("shows the files, the changes since main and the history, also while the sandbox is stopped, and changes nothing", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        const { folders } = await x.tab(sessionId);
        expect(folders.find((one) => one.id === "shown:app")).toMatchObject({ name: "app", available: true, readOnly: true, shown: true, git: true, note: "saved by the agent" });
        expect(x.asked[0]).toMatchObject({ sessionId, rootSessionId: sessionId, providerId: x.stack.provider.id, owner: { provider: x.stack.auth.principal.provider, subject: x.stack.auth.principal.subject } });

        const look = async () => {
            expect((await x.file(sessionId, { op: "list" })).entries.map((one) => one.name)).toContain("login.txt");
            expect(Buffer.from((await x.file(sessionId, { op: "read", path: "login.txt" })).contentBase64, "base64").toString()).toBe("fixed\n");
            expect(await x.file(sessionId, { op: "git", what: "repos" })).toMatchObject({ top: true });
            expect(await x.file(sessionId, { op: "git", what: "status", since: "main" })).toMatchObject({ available: true, branch: "topic", files: [{ path: "login.txt" }] });
            expect((await x.file(sessionId, { op: "git", what: "log" })).commits.map((one) => one.subject)).toEqual(["Fix the login", "Start"]);
        };
        await look();
        const { rows: [box] } = await x.stack.sqlPool.query(`SELECT s.sandbox_id, s.version FROM "${getEnv().cmsSchema}".tools_sandboxes s JOIN "${getEnv().cmsSchema}".session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1`, [sessionId]);
        await x.stack.call("stopToolsSandboxCompute", { sandboxId: box.sandbox_id, version: Number(box.version) });
        await expect.poll(async () => (await x.tab(sessionId)).computeState, { timeout: 20_000 }).toBe("stopped");
        const starts = x.stack.provider.observedAcquires.length;
        await look();
        expect((await x.tab(sessionId)).computeState, "nothing started the sandbox").toBe("stopped");
        expect(x.stack.provider.observedAcquires.length).toBe(starts);

        for (const change of [
            { op: "write", path: "login.txt", contentBase64: "eA==" }, { op: "mkdir", path: "new" }, { op: "delete", path: "login.txt" },
            { op: "move", path: "login.txt", toPath: "other.txt" }, { op: "git", what: "checkout", rev: "main", to: "main" }, { op: "git", what: "restore", path: "login.txt" },
        ]) await expect(x.file(sessionId, change), JSON.stringify(change)).rejects.toMatchObject({ code: "WORKSPACE_FILES_READ_ONLY" });
        // The sandbox never had it.
        expect(JSON.stringify(x.stack.provider.observedAcquires)).not.toContain("saved/app");
        expect(x.stack.provider.observedAcquires.flatMap((one) => one.folders)).not.toContain("app");
    }));

    it("a provider that fails takes no folder away, one that answers nonsense adds none, and its text says why a folder is not there", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        const names = async () => (await x.tab(sessionId)).folders.map((one) => one.id);
        const before = await names();
        expect(before).toContain("shown:app");
        await x.later(); x.answer.now = () => { throw new Error("the service is away"); };
        expect(await names()).toEqual(before);
        // A service that stays away: the last answer counts for a minute, and each new failure does not make it younger.
        for (let time = 0; time < 5; time += 1) { await x.later(10); expect(await names()).toEqual(before); }
        await x.later(10);
        expect(await names()).toEqual(before.filter((id) => id !== "shown:app"));
        await x.later(); x.answer.now = () => [{ name: "app", root: "git", folder: "saved/app", unavailable: "The files are being prepared." }];
        expect((await x.tab(sessionId)).folders.find((one) => one.id === "shown:app")).toMatchObject({ available: false, unavailable: "The files are being prepared." });
        await expect(x.file(sessionId, { op: "list" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_NOT_OPENED" });
        await x.later(); x.answer.now = () => [{ name: "up", root: "git", folder: "../home" }, { name: "root", root: "git", folder: "" }, { name: "a/b", root: "git", folder: "saved/app" }, null];
        expect(await names()).toEqual(before.filter((id) => id !== "shown:app"));
    }));

    it("another person sees nothing of it, also not one who may read the chat; the provider hears only the tree of the session", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open();
        const { bobAuth } = x.stack;
        const calls = [["listSessionWorkspaceFolders", {}], ["sessionWorkspaceFiles", { call: { op: "read", folder: "shown:app", path: "login.txt" } }], ["sessionWorkspaceFiles", { call: { op: "git", folder: "shown:app", what: "log" } }]];
        const refused = async () => { for (const [name, more] of calls) await expect(x.stack.call(name, { sessionId, ...more }, bobAuth), name).rejects.toThrow(); };
        await refused();
        await expect(x.stack.call("getSessionWorkspace", { sessionId }, bobAuth)).rejects.toThrow();
        await x.mgmt.grantSessionShare(sessionId, bobAuth.principal, "read");
        await refused();
        expect(JSON.stringify(await x.stack.call("getSessionWorkspace", { sessionId }, bobAuth))).not.toContain("saved/app");
        expect(x.asked, "nobody asked for a person without the right").toEqual([]);
        expect((await x.tab(sessionId)).folders.map((one) => one.id)).toContain("shown:app");
        expect(x.asked.map((one) => one.rootSessionId)).toEqual([sessionId]);
    }));

    it("a person who may read only the chat gets no name and no path, also when the binding of the sandbox is missing and the owner looked a moment ago", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(), look = async (auth) => JSON.stringify(await x.stack.call("getSessionWorkspace", { sessionId }, auth));
        await x.mgmt.grantSessionShare(sessionId, x.stack.bobAuth.principal, "read");
        expect(await look()).toContain("saved/app");
        const catalog = x.mgmt._catalog, read = catalog.getSessionWorkspaceEventsWithSandboxHint;
        // The view finds no binding, and says so in a projection.
        catalog.getSessionWorkspaceEventsWithSandboxHint = async (...args) => { const got = await read.apply(catalog, args); return { ...got, sandboxHint: { ...got.sandboxHint, sandboxId: null } }; };
        try {
            expect(await look(), "the owner still has them").toContain("SANDBOX_BINDING_MISSING");
            expect(await look(x.stack.bobAuth)).not.toMatch(/saved\/app|"shown"|sandboxProjection/);
        } finally { catalog.getSessionWorkspaceEventsWithSandboxHint = read; }
    }));

    it("Git runs only when all of the repository is proven to be in the folder. The files are there also without Git", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(), saved = path.join(x.stack.gitRoot, "saved"), outside = path.join(saved, "outside");
        savedBranch(outside);
        const broken = { name: "app", root: "git" };
        const cases = {
            "a .git file that names a repository outside": (dir) => fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${outside}/.git\n`),
            "common data outside": (dir) => {
                fs.cpSync(path.join(outside, ".git"), path.join(dir, ".git"), { recursive: true });
                fs.writeFileSync(path.join(dir, ".git", "commondir"), `${outside}/.git\n`);
            },
            "common data that is not there": (dir) => {
                fs.cpSync(path.join(outside, ".git"), path.join(dir, ".git"), { recursive: true });
                fs.writeFileSync(path.join(dir, ".git", "commondir"), "/nowhere\n");
            },
            "a .git file that names nothing": (dir) => fs.writeFileSync(path.join(dir, ".git"), "gitdir: /nowhere\n"),
        };
        for (const [n, [what, make]] of Object.entries(cases).entries()) {
            const dir = path.join(saved, `case-${n}`);
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "login.txt"), "fixed\n");
            make(dir);
            await x.later(); x.answer.now = () => [{ ...broken, folder: `saved/case-${n}` }];
            expect((await x.file(sessionId, { op: "list" })).entries.map((one) => one.name), what).toContain("login.txt");
            for (const call of [{ what: "status", since: "main" }, { what: "log" }]) {
                const answer = await x.file(sessionId, { op: "git", ...call }).catch((error) => ({ available: false, reason: error.message }));
                expect(answer, `${what}: ${call.what}`).toMatchObject({ available: false, reason: expect.stringMatching(/outside the session folder|could not/) });
            }
        }
    }));

    it("an answer counts only for its lifetime of the session and its sandbox", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(), look = async () => JSON.stringify(await x.stack.call("getSessionWorkspace", { sessionId }));
        expect(await look()).toContain("saved/app");
        x.answer.now = () => { throw new Error("the service is away"); };
        const catalog = x.mgmt._catalog, read = catalog.getSessionSandboxBinding;
        catalog.getSessionSandboxBinding = async (...args) => ({ ...await read.apply(catalog, args), sandboxId: `sbx-${crypto.randomUUID()}` });
        try { expect(await look(), "another sandbox").not.toContain("saved/app"); } finally { catalog.getSessionSandboxBinding = read; }
        expect(await look()).toContain("saved/app");
        await x.again(sessionId);
        expect(await look(), "another lifetime").not.toContain("saved/app");
    }));

    it("a session that is made again with the same ID while the view is read gives nothing to the old view", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(), catalog = x.mgmt._catalog, again = () => x.again(sessionId);
        const during = (name, when) => {
            const real = catalog[name];
            let isDone = false;
            catalog[name] = async (...args) => {
                if (when === "before" && !isDone) { isDone = true; await again(); }
                const got = await real.apply(catalog, args);
                if (when === "after" && !isDone) { isDone = true; await again(); }
                return got;
            };
            return () => { catalog[name] = real; return isDone; };
        };
        const views = { getSessionWorkspace: () => x.stack.call("getSessionWorkspace", { sessionId }), direct: () => x.mgmt.getSessionWorkspace(sessionId), listSessionWorkspaceFolders: () => x.tab(sessionId) };
        for (const [what, view] of Object.entries(views)) {
            for (const [name, when] of [["getSessionWorkspaceEventsWithSandboxHint", "after"], ["getSessionSandboxBinding", "before"], ["getSessionSandboxBinding", "after"]]) {
                await x.later(60);
                const end = during(name, when);
                let answer;
                try { answer = await view().catch((error) => ({ refused: error.message })); } finally { expect(end(), `${what}, ${name}`).toBe(true); }
                expect(JSON.stringify(answer), `${what}, ${when} ${name}`).not.toMatch(/saved\/app|shown:app/);
                expect(JSON.stringify(await view()), "the new session has its own").toMatch(/saved\/app|shown:app/);
            }
            // The provider knows only the ID, and it answers for the new session.
            await x.later(60);
            const usual = x.answer.now;
            x.answer.now = async () => { x.answer.now = usual; await again(); return usual(); };
            expect(JSON.stringify(await view().catch((error) => ({ refused: error.message }))), `${what}, during the question`).not.toMatch(/saved\/app|shown:app/);
        }
    }));

    it("stays when the sandbox of the session is over", TIMEOUT, () => withStack(async (x) => {
        const made = await x.stack.call("createToolsSandbox", { name: "team", profileId: DEDICATED.profileId, idempotencyKey: crypto.randomUUID() });
        const sandboxId = made.sandboxId ?? made.sandbox.sandboxId;
        const sessionId = await x.open({ kind: "shared", sandboxId });
        expect((await x.tab(sessionId)).folders.length).toBeGreaterThan(1);
        const { rows: [{ version }] } = await x.stack.sqlPool.query(`SELECT version FROM "${getEnv().cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`, [sandboxId]);
        await x.mgmt.retireToolsSandbox({ provider: "test", subject: "admin", isAdmin: true, adminScope: "unrestricted", roles: ["admin"] }, { sandboxId, version: Number(version), reason: "over" });
        await expect.poll(async () => (await x.stack.call("getSessionWorkspace", { sessionId })).sandboxProjection.status, { timeout: 20_000 }).toBe("unavailable");
        await x.later();
        expect((await x.tab(sessionId)).folders.map((one) => [one.id, one.available, one.git])).toEqual([["shown:app", true, true]]);
        expect(Buffer.from((await x.file(sessionId, { op: "read", path: "login.txt" })).contentBase64, "base64").toString()).toBe("fixed\n");
        expect(await x.file(sessionId, { op: "git", what: "status", since: "main" })).toMatchObject({ available: true, branch: "topic" });
        await expect(x.file(sessionId, { op: "git", what: "log" }, x.stack.bobAuth)).rejects.toThrow();
        await expect(x.file(sessionId, { op: "git", folder: "working", what: "log" })).rejects.toThrow();
        await expect(x.file(sessionId, { op: "write", path: "login.txt", contentBase64: "eA==" })).rejects.toThrow();
        await expect(x.file(sessionId, { op: "git", what: "checkout", rev: "main", to: "main" })).rejects.toThrow();
    }));

    it("a provider without this method changes nothing in the tab", TIMEOUT, () => withStack(async (x) => {
        expect(x.stack.workspaceProvider.foldersToShow).toBeUndefined();
        x.mgmt.config.workspaceProvider = x.stack.workspaceProvider;
        const { folders } = await x.tab(await x.open());
        expect(folders.map((one) => one.id)).toEqual(["working", "extra:shared"]);
        expect(folders.some((one) => "git" in one || "shown" in one)).toBe(false);
    }));

    it("a session on the Worker gets none, and the provider is not asked", TIMEOUT, () => withStack(async (x) => {
        const sessionId = await x.open(null);
        expect((await x.tab(sessionId)).folders.filter((one) => one.shown)).toEqual([]);
        expect(x.asked).toEqual([]);
    }));
});
