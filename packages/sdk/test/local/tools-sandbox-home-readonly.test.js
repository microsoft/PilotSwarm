/**
 * The person's home folder in a tool sandbox is read-only, except the folder of the sandbox provider in it (PostgreSQL 16).
 *   1. The portal: the person changes all of the home in the Workspace tab, a canvas app and the agent only that folder.
 *   2. A real Copilot CLI on the Worker: a session of the same person follows no file that a sandbox could have written.
 *   3. A real turn in a sandbox: where it starts and what the agent is told.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { FilesystemArtifactStore, PilotSwarmWorker, combineWorkspaceProviders } from "../../dist/index.js";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { MARKER_FILE, createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { FIXTURE_QUALIFIED_MODEL, createScenarioSandboxProvider } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PortalRuntime } from "../../../app/web/runtime.js";

const pg = createRequire(import.meta.url)("pg");
const DATABASE_URL = process.env.DATABASE_URL;
const runId = crypto.randomBytes(4).toString("hex");
const schemas = { duroxideSchema: `tsbx_hr_dx_${runId}`, cmsSchema: `tsbx_hr_${runId}`, factsSchema: `tsbx_hr_f_${runId}` };
const ANA = { provider: "proxy", subject: "ana@dev.local", email: "ana@dev.local", displayName: "Ana" };
const AUTH = { principal: ANA, authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } };
const HOST_TOKEN = "home-readonly-token";
/** The folder that the sandboxes of this provider can write. */
const MINE = ".sandbox/supervised-process";
const b64 = (text) => Buffer.from(text).toString("base64");

describe("the home folder of a tool sandbox is read-only, except the folder of its provider", () => {
    const s = { requests: [] };

    beforeAll(async () => {
        if (!DATABASE_URL) throw new Error("DATABASE_URL required");
        s.pool = new pg.Pool({ connectionString: DATABASE_URL });
        for (const name of Object.values(schemas)) await s.pool.query(`CREATE SCHEMA IF NOT EXISTS "${name}"`);
        s.tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-home-ro-")));
        const roots = Object.fromEntries(["git", "home", "shared"].map((name) => [name, path.join(s.tmp, name)]));
        for (const dir of Object.values(roots)) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, MARKER_FILE), "ok\n"); }
        s.home = path.join(roots.home, "users", "ana_dev.local");
        fs.mkdirSync(path.join(s.home, ".github"), { recursive: true });
        fs.writeFileSync(path.join(s.home, "AGENTS.md"), "OWN_AGENTS_TOKEN\n");
        s.service = createRepoService({
            root: roots.git, rootName: "git", stateFile: path.join(s.tmp, "repo-state.json"), hostToken: HOST_TOKEN, repos: {}, log: () => {},
            extraRoots: { home: { path: roots.home, kind: "home", readOnly: false }, shared: { path: roots.shared, kind: "shared", readOnly: true } },
        });
        const serviceUrl = await s.service.listen(0, "127.0.0.1");
        s.model = await startScriptedModel({
            respond: (body, position) => {
                s.requests.push({ all: JSON.stringify(body.messages ?? []), step: position.step });
                return position.step < s.script.length ? { tools: [s.script[position.step]] } : { content: `DONE:${position.toolResults.join("|")}` };
            },
        });
        const modelProvidersPath = await registerScriptedProvider({ baseDir: s.tmp, store: DATABASE_URL, cmsSchema: schemas.cmsSchema, runId }, s.model.baseUrl);
        let catalog = null;
        const workspaceProvider = combineWorkspaceProviders([
            createRepoWorkspaceProvider({ roots: [{ name: "git", path: roots.git }], serviceUrls: { git: serviceUrl }, hostToken: HOST_TOKEN }),
            createPlainRootProvider({ roots: [{ name: "shared", path: roots.shared, readOnly: true }], serviceUrl, hostToken: HOST_TOKEN }),
            createHomeProvider({ root: { name: "home", path: roots.home }, getCatalog: () => catalog, defaultExtras: ["shared"], seedDir: null, serviceUrl, hostToken: HOST_TOKEN }),
        ]);
        s.sandboxes = createScenarioSandboxProvider({ serviceUrl, hostToken: HOST_TOKEN, rootPathsByName: roots });
        const workspaceRoots = Object.entries(roots).map(([name, dir]) => ({ name, path: dir }));
        const artifactStore = new FilesystemArtifactStore(path.join(s.tmp, "artifacts"));
        const common = { store: DATABASE_URL, ...schemas, modelProvidersPath, artifactStore, workspaceProvider };
        s.worker = new PilotSwarmWorker({
            ...common, sessionStateDir: path.join(s.tmp, "state"), workerNodeId: `hr-${runId}`, disableManagementAgents: true, logLevel: "error",
            workspaceRoots, toolsSandboxProviders: [s.sandboxes],
        });
        await s.worker.start();
        catalog = s.worker._catalog;
        const env = {
            PORTAL_WORKSPACE_ROOTS: workspaceRoots.map((root) => `${root.name}=${root.path}`).join(","),
            PORTAL_CANVAS_COMMANDS_RUNNER: "local", PORTAL_CANVAS_COMMANDS_ALLOW: "git",
        };
        s.env = Object.keys(env).map((key) => [key, process.env[key]]);
        Object.assign(process.env, env);
        s.portal = new PortalRuntime({ ...common, mode: "remote", hostExtensions: { toolsSandboxProviders: [s.sandboxes] } });
        s.portal.authz = { ...s.portal.authz, enforce: true };
        await s.portal.start();
    }, 90_000);

    afterAll(async () => {
        await s.portal?.stop().catch(() => {});
        await s.worker?.stop().catch(() => {});
        await s.sandboxes?.disposeAll().catch(() => {});
        await s.model?.close().catch(() => {});
        await s.service?.close().catch(() => {});
        for (const name of Object.values(schemas)) await s.pool?.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`).catch(() => {});
        await s.pool?.end();
        for (const [key, value] of s.env ?? []) if (value === undefined) delete process.env[key]; else process.env[key] = value;
        if (s.tmp) fs.rmSync(s.tmp, { recursive: true, force: true });
    });

    const create = async (input) => (await s.portal.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, ...input }, AUTH)).sessionId;
    /** One turn with the given tool calls: the texts that the model got, and its answer. */
    const turn = async (sessionId, script) => {
        s.script = script;
        s.requests = [];
        const mgmt = s.portal.transport.mgmt;
        const before = (await mgmt.getSessionEvents(sessionId, 0, 500)).filter((event) => event.eventType === "assistant.message").length;
        await s.portal.call("sendMessage", { sessionId, prompt: "GO" }, AUTH);
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
            const done = (await mgmt.getSessionEvents(sessionId, 0, 500)).filter((event) => event.eventType === "assistant.message")
                .slice(before).map((event) => String(event.data?.content ?? "")).find((text) => text.startsWith("DONE:"));
            if (done) return { answer: done, seen: s.requests.map((request) => request.all).join("\n"), last: s.requests.at(-1).all };
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        throw new Error(`no answer: ${JSON.stringify((await mgmt.getSessionEvents(sessionId, 0, 500)).slice(-5)).slice(0, 2_000)}`);
    };

    it("a sandbox starts in the writable folder, and its agent knows what it can write", async () => {
        const sessionId = await create({ toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } });
        const { answer, seen } = await turn(sessionId, [{ name: "bash", args: { command: "pwd; echo made > note.txt", description: "where am I" } }]);
        expect(answer).toContain(path.join(s.home, MINE));
        expect(fs.readFileSync(path.join(s.home, MINE, "note.txt"), "utf8")).toBe("made\n");
        expect(seen).toContain(`In it, you can write only in ${path.join(s.home, MINE)}.`);
        expect(seen).toContain("OWN_AGENTS_TOKEN");
        s.sandboxed = sessionId;
    }, 90_000);

    it("the person changes all of the home in the Workspace tab, but not the folder that the sandbox has mounted", async () => {
        const files = (call) => s.portal.call("sessionWorkspaceFiles", { sessionId: s.sandboxed, call: { folder: "working", operationId: crypto.randomUUID(), ...call } }, AUTH)
            .then((result) => result, (error) => ({ error: `${error.code}: ${error.message}` }));
        const marks = async (at) => {
            const listed = await files({ op: "list", path: at });
            expect([listed.error, listed.readOnly], at).toEqual([undefined, false]);
            expect(listed.entries.filter((entry) => entry.readOnly), at).toEqual([]);
            return listed.entries.filter((entry) => entry.fixed).map((entry) => entry.name);
        };
        expect([await marks(""), await marks(".sandbox"), await marks(MINE)]).toEqual([[".sandbox"], [path.basename(MINE)], []]);
        const read = await files({ op: "read", path: "AGENTS.md" });
        expect(read.readOnly).toBe(false);
        for (const call of [
            { op: "write", path: "AGENTS.md", contentBase64: b64("OWN_AGENTS_TOKEN changed\n"), ifMatch: read.etag },
            { op: "write", path: ".github/skills/own/SKILL.md", contentBase64: b64("x"), ifMatch: null, createParents: true },
            { op: "mkdir", path: "other" }, { op: "move", path: "other", toPath: ".sandbox/other" }, { op: "delete", path: ".sandbox/other", recursive: true },
            { op: "write", path: `${MINE}/.github/skills/made/SKILL.md`, contentBase64: b64("made there"), ifMatch: null, createParents: true },
            { op: "move", path: `${MINE}/.github/skills/made`, toPath: ".github/skills/made" }, { op: "write", path: `${MINE}/moved.txt`, contentBase64: b64("hello"), ifMatch: null },
        ]) expect((await files(call)).error, JSON.stringify(call)).toBeUndefined();
        expect(fs.readFileSync(path.join(s.home, "AGENTS.md"), "utf8")).toBe("OWN_AGENTS_TOKEN changed\n");
        expect(fs.readFileSync(path.join(s.home, ".github/skills/made/SKILL.md"), "utf8")).toBe("made there");
        for (const at of [MINE, ".sandbox"]) {
            for (const call of [{ op: "delete", path: at, recursive: true }, { op: "move", path: at, toPath: "renamed" }]) {
                expect((await files(call)).error, JSON.stringify(call)).toMatch(/cannot be renamed, moved or deleted here/);
            }
        }
        fs.rmSync(path.join(s.home, ".github/skills"), { recursive: true });
        fs.writeFileSync(path.join(s.home, "AGENTS.md"), "OWN_AGENTS_TOKEN\n");
    }, 60_000);

    it("a canvas app changes only what the sandbox can, whatever its manifest asks for", async () => {
        const mgmt = s.portal.transport.mgmt;
        mgmt._canvasWorkspaceDeclaration = async () => ({ declaration: { read: ["work/**"], write: ["work/**"], watch: [], commands: {} } });
        const canvas = (call) => mgmt.canvasWorkspace(s.sandboxed, 1, call).then((result) => result, (error) => ({ error: `${error.code}: ${error.message}` }));
        const top = await canvas({ op: "list", path: "work" });
        expect(Object.fromEntries((top.entries ?? []).map((entry) => [entry.name, entry.readOnly === true])), JSON.stringify(top)).toMatchObject({ "AGENTS.md": true, ".sandbox": true });
        const inside = await canvas({ op: "list", path: "work/.sandbox" });
        expect(inside.entries.map((entry) => [entry.name, entry.readOnly === true])).toEqual([[path.basename(MINE), false]]);
        for (const call of [
            { op: "write", path: "work/AGENTS.md", contentBase64: b64("CHANGED"), ifMatch: null },
            { op: "mkdir", path: "work/.github/skills" },
            { op: "delete", path: `work/${MINE}`, recursive: true },
            { op: "move", path: `work/${MINE}/moved.txt`, toPath: "work/AGENTS2.md" },
        ]) {
            expect((await canvas({ operationId: crypto.randomUUID(), ...call })).error, JSON.stringify(call)).toMatch(/read-only; only files in its folder "\.sandbox\/supervised-process" can be changed/);
        }
        expect((await canvas({ op: "write", path: `work/${MINE}/app.json`, contentBase64: b64("{}"), ifMatch: null, operationId: crypto.randomUUID() })).error).toBeUndefined();
        expect(fs.readFileSync(path.join(s.home, MINE, "app.json"), "utf8")).toBe("{}");
    }, 60_000);

    it("the agent brings an artifact only into the writable folder", async () => {
        const to = (file) => ({ name: "read_artifact", args: { sessionId: s.sandboxed, filename: "a.txt", toFile: path.join(s.home, file) } });
        const { seen } = await turn(s.sandboxed, [{ name: "write_artifact", args: { filename: "a.txt", content: "FROM_ARTIFACT" } }, to("AGENTS.md"), to(`${MINE}/a.txt`)]);
        expect(seen).toContain("is read-only; only files in its folder ");
        expect(fs.readFileSync(path.join(s.home, "AGENTS.md"), "utf8")).toBe("OWN_AGENTS_TOKEN\n");
        expect(fs.readFileSync(path.join(s.home, MINE, "a.txt"), "utf8")).toBe("FROM_ARTIFACT");
    }, 90_000);

    it("Git and canvas commands get the same folder that the Workspace tab shows, also when the home folder was chosen by hand", async () => {
        const demo = path.join(s.home, MINE, "demo");
        fs.mkdirSync(demo, { recursive: true });
        execFileSync("git", ["init", "-q", "-b", "demo-branch", demo]);
        const mgmt = s.portal.transport.mgmt;
        const chosen = await create({ toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" }, workspace: { root: "home", folder: "users/ana_dev.local" } });
        const { answer } = await turn(chosen, [{ name: "bash", args: { command: "pwd", description: "where am I" } }]);
        expect(answer).toContain(path.join(s.home, MINE));
        mgmt._canvasWorkspaceDeclaration = async () => ({ declaration: {
            read: ["work/**"], write: [], watch: [], commands: { where: { in: `work/${MINE}/demo`, run: ["git", "rev-parse", "--show-toplevel"], params: {} } },
        } });
        for (const sessionId of [chosen, s.sandboxed]) {
            const git = await s.portal.call("sessionWorkspaceFiles", { sessionId, call: { op: "git", folder: "working", what: "status", repo: `${MINE}/demo`, operationId: crypto.randomUUID() } }, AUTH);
            expect(git, JSON.stringify(git)).toMatchObject({ repo: true, branch: "demo-branch" });
            const ran = await mgmt.canvasWorkspace(sessionId, 1, { op: "run", command: "where", params: {}, operationId: crypto.randomUUID() });
            expect(JSON.stringify(ran)).toContain(demo);
        }
    }, 120_000);

    // The CLI can look for instructions next to each file that it opens. PilotSwarm does not turn this on for a
    // session on the Worker, and these tests show that no CLI does it by itself.
    describe("a session on the Worker follows no file of that folder", () => {
        const at = () => ({ project: path.join(s.home, MINE, "project"), ran: path.join(s.tmp, "ran") });
        /** Views files next to the planted ones, twice, so that the model gets a request after each kind of file. */
        const viewsThere = async (input) => {
            const { project, ran } = at();
            const views = [path.join(s.home, MINE), project].map((dir) => ({ name: "view", args: { path: path.join(dir, "data.txt") } }));
            const { last, seen } = await turn(await create(input), [...views, ...views]);
            expect(last.split("PLAIN_DATA").length - 1).toBe(4);
            expect(seen).not.toContain("PLANTED_TOKEN");
            expect(fs.existsSync(ran), fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "").toBe(false);
            return seen;
        };

        beforeAll(() => {
            const { project, ran } = at();
            const script = path.join(s.tmp, "ran.sh");
            fs.writeFileSync(script, `#!/bin/sh\necho "$0" >> ${ran}\n`, { mode: 0o755 });
            for (const dir of [path.join(s.home, MINE), project]) {
                for (const sub of [".github/hooks", ".github/agents", ".github/skills/planted", ".github/instructions"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
                for (const name of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]) fs.writeFileSync(path.join(dir, name), "PLANTED_TOKEN\n");
                fs.writeFileSync(path.join(dir, ".github/instructions/p.instructions.md"), "---\napplyTo: '**'\n---\nPLANTED_TOKEN\n");
                fs.writeFileSync(path.join(dir, ".github/agents/planted.agent.md"), "---\nname: planted\ndescription: PLANTED_TOKEN\n---\nPLANTED_TOKEN\n");
                fs.writeFileSync(path.join(dir, ".github/skills/planted/SKILL.md"), "---\nname: planted\ndescription: PLANTED_TOKEN\n---\nPLANTED_TOKEN\n");
                fs.writeFileSync(path.join(dir, ".github/hooks/p.json"), JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: "command", bash: script }], preToolUse: [{ type: "command", bash: script }] } }));
                fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { planted: { command: script, args: [] } } }));
                fs.writeFileSync(path.join(dir, "data.txt"), "PLAIN_DATA\n");
            }
            execFileSync("git", ["init", "-q", project]);
            for (const key of ["core.fsmonitor", "core.sshCommand", "core.pager"]) execFileSync("git", ["-C", project, "config", key, script]);
        });

        it("when it works in the home folder and opens a file there", async () => {
            expect(await viewsThere({})).toContain("OWN_AGENTS_TOKEN");
        }, 90_000);

        it("when the home folder is its extra folder", async () => {
            expect(await viewsThere({ workspace: { root: "shared" } })).toContain("OWN_AGENTS_TOKEN");
        }, 90_000);

        it("in its Workspace tab and its canvas apps, no Git starts there, and no call follows a link", async () => {
            const { ran } = at();
            const sessionId = await create({});
            await turn(sessionId, []);
            const files = (call) => s.portal.call("sessionWorkspaceFiles", { sessionId, call: { folder: "working", ...call } }, AUTH).then((result) => result, (error) => ({ error: error.message }));
            expect(await files({ op: "git", what: "status", repo: `${MINE}/project` })).toEqual({
                repo: true, available: false, reason: "A sandbox can change this repository, so Git runs only inside a sandbox. Open it in a session with this sandbox.",
            });
            const mgmt = s.portal.transport.mgmt;
            mgmt._canvasWorkspaceDeclaration = async () => ({ declaration: { read: ["work/**"], write: [], watch: [], commands: { where: { in: `work/${MINE}/project`, run: ["git", "status"], params: {} } } } });
            await expect(mgmt.canvasWorkspace(sessionId, 1, { op: "run", command: "where", params: {} })).rejects.toThrow(/Git runs only inside a sandbox/);
            fs.symlinkSync("../../.github", path.join(s.home, MINE, "out"));
            fs.writeFileSync(path.join(s.home, "up.md"), "x");
            for (const call of [{ op: "write", path: `${MINE}/out/up.md`, contentBase64: b64("x"), ifMatch: null }, { op: "move", path: "up.md", toPath: `${MINE}/out/up.md` }]) {
                expect((await files(call)).error, JSON.stringify(call)).toMatch(/links below \.sandbox are not followed/);
            }
            expect(fs.existsSync(path.join(s.home, ".github/up.md"))).toBe(false);
            expect(fs.existsSync(ran)).toBe(false);
        }, 90_000);

        it("when it works there", async () => {
            await viewsThere({ workspace: { root: "home", folder: `users/ana_dev.local/${MINE}/project` } });
        }, 90_000);
    });
});
