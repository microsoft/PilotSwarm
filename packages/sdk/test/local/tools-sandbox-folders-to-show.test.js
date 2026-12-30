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
        /** The next call asks the provider again. */
        later: () => { for (const one of mgmt._foldersToShow.values()) one.askedAt = 0; },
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
        x.later(); x.answer.now = () => { throw new Error("the service is away"); };
        expect(await names()).toEqual(before);
        x.later(); x.answer.now = () => [{ name: "app", root: "git", folder: "saved/app", unavailable: "The files are being prepared." }];
        expect((await x.tab(sessionId)).folders.find((one) => one.id === "shown:app")).toMatchObject({ available: false, unavailable: "The files are being prepared." });
        await expect(x.file(sessionId, { op: "list" })).rejects.toMatchObject({ code: "WORKSPACE_FILES_NOT_OPENED" });
        x.later(); x.answer.now = () => [{ name: "up", root: "git", folder: "../home" }, { name: "root", root: "git", folder: "" }, { name: "a/b", root: "git", folder: "saved/app" }, null];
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

    it("stays when the sandbox of the session is over", TIMEOUT, () => withStack(async (x) => {
        const made = await x.stack.call("createToolsSandbox", { name: "team", profileId: DEDICATED.profileId, idempotencyKey: crypto.randomUUID() });
        const sandboxId = made.sandboxId ?? made.sandbox.sandboxId;
        const sessionId = await x.open({ kind: "shared", sandboxId });
        expect((await x.tab(sessionId)).folders.length).toBeGreaterThan(1);
        const { rows: [{ version }] } = await x.stack.sqlPool.query(`SELECT version FROM "${getEnv().cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`, [sandboxId]);
        await x.mgmt.retireToolsSandbox({ provider: "test", subject: "admin", isAdmin: true, adminScope: "unrestricted", roles: ["admin"] }, { sandboxId, version: Number(version), reason: "over" });
        await expect.poll(async () => (await x.stack.call("getSessionWorkspace", { sessionId })).sandboxProjection.status, { timeout: 20_000 }).toBe("unavailable");
        x.later();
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
