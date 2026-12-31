/**
 * The edit tools of a session with a sandbox, with the real Copilot CLI
 * (SDK v1 and v2) and a scripted model endpoint.
 *
 * For several GPT models, the CLI lists the standard file tools
 * (`rpc.tools.list`) but gives a session `apply_patch` and `rg`. A session with
 * a sandbox must offer the same family as a Worker session with that model:
 *   1. for each model and both OpenAI request formats, both sessions offer the
 *      same edit and search tools, and a call of the edit tool changes the file;
 *   2. the question is asked once per model, starts no model call, and leaves
 *      no session behind;
 *   3. when the CLI does not answer it in time or answers nothing useful, the
 *      open uses the listed tools, and the next open asks again;
 *   4. when the sandbox has only the edit tool of the other family, the session
 *      gets that one;
 *   5. a Workflow with a limit, and a session that an older version opened,
 *      have the right tools with a GPT model.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCopilotToolRuntime } from "../helpers/copilot-tool-runtime.mjs";
import { createScriptedSandboxSessions } from "../helpers/tools-sandbox-scripted-session.mjs";

const TIMEOUT = 120_000;
const FAMILY_TOOLS = new Set(["edit", "create", "grep", "apply_patch", "rg"]);
const familyOf = ({ toolNames }) => toolNames.filter((name) => FAMILY_TOOLS.has(name)).sort();
const PATCH = "*** Begin Patch\n*** Update File: note.txt\n@@\n-worker-original\n+patched\n*** End Patch";

const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); vi.unstubAllEnvs(); });

/** Long enough for a loaded machine. No check here depends on how fast something is. */
const SOON = { timeout: 60_000 };
const isQuestion = (id) => id.startsWith("pilotswarm-tool-names-");
/** A temporary folder of this test alone: other test files ask the CLI at the same time. */
function ownTmpdir() {
    const folder = mkdtempSync(join(tmpdir(), "ps-gpt-edit-"));
    cleanups.push(async () => rmSync(folder, { recursive: true, force: true }));
    vi.stubEnv("TMPDIR", folder);
}
const leftOver = (ctx) => [...(existsSync(ctx.stateDir) ? readdirSync(ctx.stateDir) : []), ...readdirSync(tmpdir())].filter(isQuestion);

describe("a session with a sandbox gets the edit tools of a Worker session", () => {
    for (const sdkVersion of ["v1", "v2"]) {
        for (const wireApi of ["completions", "responses"]) {
            for (const [model, family] of [
                ["gpt-5.6-terra", ["apply_patch", "rg"]],
                ["gpt-6.1-sol", ["apply_patch", "rg"]],
                ["gpt-5.3-codex", ["apply_patch", "rg"]],
                ["gpt-4.1", ["create", "edit", "grep"]],
                ["claude-sonnet-4.6", ["create", "edit", "grep"]],
                ["a-model-of-our-own", ["create", "edit", "grep"]],
            ]) {
                it(`SDK ${sdkVersion}, ${wireApi}, ${model}: ${family.join(", ")}`, { timeout: TIMEOUT }, async () => {
                    const codex = family.includes("apply_patch");
                    const edit = codex
                        ? { name: "apply_patch", args: { input: PATCH } }
                        : { name: "edit", args: { path: "note.txt", old_str: "worker-original", new_str: "patched" } };
                    const ctx = await createScriptedSandboxSessions({ cleanups, models: [model], wireApi, execute: createCopilotToolRuntime(cleanups).execute, next: (body, index) => {
                        if (index > 1) return null;
                        expect(body.tools.map((tool) => tool.function?.name ?? tool.name)).toContain(edit.name);
                        return edit;
                    } });
                    const worker = await ctx.open({ sandbox: false, model, sdkVersion });
                    expect(familyOf(worker)).toEqual(family);
                    const sandboxed = await ctx.open({ sandbox: true, model, sdkVersion });
                    expect(familyOf(sandboxed)).toEqual(family);
                    expect(ctx.families).toEqual([codex ? "codex" : "standard"]);

                    expect(ctx.endpoint.requests).toEqual([]);
                    const result = await sandboxed.session.runTurn("Edit note.txt", { turnIndex: 0 });
                    expect(result.type).toBe("completed");
                    expect(ctx.calls).toEqual([{ name: edit.name, arguments: codex ? PATCH : edit.args }]);
                    expect(readFileSync(join(ctx.workDir, "note.txt"), "utf8")).toBe("patched\n");
                });
            }
        }

        it(`SDK ${sdkVersion}: the CLI is asked once per model, without a model call, and keeps no session of the question`, { timeout: TIMEOUT }, async () => {
            ownTmpdir();
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra", "claude-sonnet-4.6"] });
            await ctx.open({ sandbox: false, model: "gpt-5.6-terra", sdkVersion });
            expect(ctx.created.filter(isQuestion)).toEqual([]);
            await Promise.all([ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion }), ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion })]);
            await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion });
            expect(ctx.created.filter(isQuestion)).toHaveLength(1);
            await ctx.open({ sandbox: true, model: "claude-sonnet-4.6", sdkVersion });
            expect(ctx.created.filter(isQuestion)).toHaveLength(2);
            expect(ctx.families).toEqual(["codex", "codex", "codex", "standard"]);
            expect(ctx.endpoint.requests).toEqual([]);
            expect(leftOver(ctx)).toEqual([]);
        });

        it(`SDK ${sdkVersion}: without a useful answer in time, this open uses the listed tools and the next one asks again`, { timeout: TIMEOUT }, async () => {
            ownTmpdir();
            const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
            cleanups.push(async () => warnings.mockRestore());
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra"] });
            const create = ctx.manager._createCopilotSession;
            const never = () => new Promise(() => {});
            let fault = null;
            ctx.manager._createCopilotSession = async (client, config) => {
                const session = await create(client, config);
                if (isQuestion(config.sessionId)) await fault?.(session, client);
                return session;
            };
            const answer = (tools) => (session) => { session.rpc.tools.getCurrentMetadata = async () => ({ tools }); };
            const cases = [
                [(session) => { session.rpc.tools.initializeAndValidate = async () => { throw new Error("Request timed out"); }; }, /Request timed out/],
                [(session) => { session.rpc.tools.getCurrentMetadata = undefined; }, /getCurrentMetadata/],
                ...[undefined, null, [], [{}], [{ name: "view" }]].map((tools) => [answer(tools), /names no edit or search tool/]),
                // The limit is short only for the step that never ends: the steps before it are real, and can be slow.
                [({ rpc: { tools } }) => {
                    const prepare = tools.initializeAndValidate.bind(tools);
                    tools.initializeAndValidate = async () => { await prepare(); ctx.manager.toolNamesStepTimeoutMs = 500; };
                    tools.getCurrentMetadata = never;
                }, /reading its tools took longer than 500 ms/],
                [(session) => { session.rpc.tools.initializeAndValidate = never; ctx.manager.toolNamesStepTimeoutMs = 500; }, /preparing its tools took longer than 500 ms/],
                [() => vi.waitFor(() => expect(warnings).toHaveBeenCalled(), SOON), /opening an empty session took longer than 500 ms/, 500],
            ];
            for (const [broken, message, limit = 60_000] of cases) {
                ctx.manager.toolNamesStepTimeoutMs = limit;
                fault = broken;
                warnings.mockClear();
                expect(familyOf(await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion }))).toEqual(["create", "edit", "grep"]);
                expect(warnings.mock.calls.flat().filter((text) => message.test(text)), String(message)).toHaveLength(1);
            }
            expect(ctx.families).toEqual(cases.map(() => "standard"));
            // Also a session that opened too late is gone. Its files go first. When the CLI has confirmed it, an open asks again.
            await vi.waitFor(() => expect(leftOver(ctx)).toEqual([]), SOON);

            fault = null;
            ctx.manager.toolNamesStepTimeoutMs = 60_000;
            await vi.waitFor(async () => expect(familyOf(await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion }))).toEqual(["apply_patch", "rg"]), SOON);
        });

        it(`SDK ${sdkVersion}: while the CLI does not open the empty session, no open starts another one`, { timeout: TIMEOUT }, async () => {
            ownTmpdir();
            const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
            cleanups.push(async () => warnings.mockRestore());
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra", "gpt-6.1-sol"] });
            const create = ctx.manager._createCopilotSession;
            const stateDir = ctx.manager.getSessionStateDir;
            const questions = () => ctx.created.filter(isQuestion).length;
            const open = (model = "gpt-5.6-terra") => ctx.open({ sandbox: true, model, sdkVersion });
            const warned = (text) => warnings.mock.calls.flat().filter((line) => line.includes(text)).length;
            for (const cleanUpFails of [false, true]) {
                ctx.manager.toolNamesStepTimeoutMs = 500;
                let letGo;
                const hang = new Promise((resolve) => { letGo = resolve; });
                ctx.manager._createCopilotSession = async (client, config) => {
                    const session = await create(client, config);
                    if (!isQuestion(config.sessionId)) return session;
                    await hang;
                    if (cleanUpFails) client.deleteSession = async () => { throw new Error("cannot delete"); };
                    return session;
                };
                const before = questions();
                warnings.mockClear();
                const opened = [...await Promise.all([open(), open()]), await open(), await open()];
                for (const one of opened) expect(familyOf(one)).toEqual(["create", "edit", "grep"]);
                expect(questions()).toBe(before + 1);
                expect(warned("opening an empty session took longer than 500 ms")).toBe(4);
                expect(leftOver(ctx).filter((name) => existsSync(join(tmpdir(), name)))).toHaveLength(1);
                // Another model has a question of its own.
                await open("gpt-6.1-sol");
                expect(questions()).toBe(before + 2);

                // The CLI opens it after all: it is closed, and the next open asks again.
                if (cleanUpFails) ctx.manager.getSessionStateDir = () => { throw new Error("no folder"); };
                letGo();
                ctx.manager._createCopilotSession = create;
                ctx.manager.toolNamesStepTimeoutMs = 60_000;
                if (cleanUpFails) await vi.waitFor(() => expect(warned("Cannot remove the files of the empty session")).toBe(2), SOON);
                else await vi.waitFor(() => expect(leftOver(ctx)).toEqual([]), SOON);
                ctx.manager.getSessionStateDir = stateDir;
                await vi.waitFor(async () => expect(familyOf(await open())).toEqual(["apply_patch", "rg"]), SOON);
                // Ask again in the second round.
                ctx.manager.sessionBuiltInToolNamesCache = new WeakMap();
            }
        });

        it(`SDK ${sdkVersion}: an empty session that the CLI does not close or delete in time does not hold the open, and its files go`, { timeout: TIMEOUT }, async () => {
            ownTmpdir();
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra"] });
            const create = ctx.manager._createCopilotSession;
            ctx.manager.toolNamesStepTimeoutMs = 60_000;
            ctx.manager._createCopilotSession = async (client, config) => {
                const session = await create(client, config);
                if (!isQuestion(config.sessionId)) return session;
                // The limit is short only for the steps that never end: the steps before them are real, and can be slow.
                const { tools } = session.rpc;
                const read = tools.getCurrentMetadata.bind(tools);
                tools.getCurrentMetadata = async () => { const answer = await read(); ctx.manager.toolNamesStepTimeoutMs = 500; return answer; };
                session.disconnect = () => new Promise(() => {});
                client.deleteSession = () => new Promise(() => {});
                return session;
            };
            expect(familyOf(await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion }))).toEqual(["apply_patch", "rg"]);
            expect(leftOver(ctx)).toEqual([]);
        });

        for (const [model, has, wants, call] of [
            ["gpt-5.6-terra", "edit", "apply_patch", { path: "note.txt", old_str: "worker-original", new_str: "patched" }],
            ["claude-sonnet-4.6", "apply_patch", "edit", { input: PATCH }],
        ]) {
            it(`SDK ${sdkVersion}, ${model}: a sandbox that has only ${has} gives the session that tool, with a warning`, { timeout: TIMEOUT }, async () => {
                const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
                cleanups.push(async () => warnings.mockRestore());
                const ctx = await createScriptedSandboxSessions({ cleanups, models: [model], tools: ["view", has],
                    next: (_body, index) => (index === 1 ? { name: has, args: call } : null) });
                const opened = await ctx.open({ sandbox: true, model, sdkVersion });
                expect(familyOf(opened)).toEqual([has]);
                expect(warnings.mock.calls.flat().filter((text) => text.includes(`permits "${has}" and not "${wants}"`))).toHaveLength(1);
                await opened.session.runTurn("Edit note.txt", { turnIndex: 0 });
                expect(ctx.calls).toEqual([{ name: has, arguments: has === "apply_patch" ? PATCH : call }]);
            });
        }

        it(`SDK ${sdkVersion}: a sandbox that started with a list without apply_patch gives a GPT model edit`, { timeout: TIMEOUT }, async () => {
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra"] });
            const read = ctx.authority.getToolsSandbox.bind(ctx.authority);
            ctx.authority.getToolsSandbox = async (id) => ({ ...await read(id), profileSnapshot: { tools: ["view", "edit", "create", "grep"] } });
            expect(familyOf(await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion }))).toEqual(["create", "edit", "grep"]);
        });

        it(`SDK ${sdkVersion}: a sandbox without an edit tool is asked once and gives none`, { timeout: TIMEOUT }, async () => {
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra"], tools: ["view", "rg", "grep"] });
            expect(familyOf(await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion }))).toEqual(["rg"]);
            expect(ctx.families).toEqual(["codex"]);
        });

        it(`SDK ${sdkVersion}: a Workflow with a limit gives a GPT model no tool of the CLI itself`, { timeout: TIMEOUT }, async () => {
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra"] });
            ctx.manager.authorizeWorkflowTools = async () => null;
            // This model has apply_patch and rg of the CLI: what the Workflow does not name must not come from there.
            for (const names of [["view", "glob"], ["view", "rg"]]) {
                const { toolNames } = await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion, options: { workflowTools: {
                    tools: names.map((name) => ({ name, source: "custom", description: name })), excludedTools: [], capabilities: { revision: 0, selections: [] },
                } } });
                expect(toolNames.sort()).toEqual([...names].sort());
            }
        });

        it(`SDK ${sdkVersion}: a session that an older version opened with edit gets apply_patch and keeps its conversation`, { timeout: TIMEOUT }, async () => {
            const steps = [
                { name: "edit", args: { path: "note.txt", old_str: "worker-original", new_str: "patched" } }, null,
                { name: "apply_patch", args: { input: PATCH } }, null,
            ];
            const ctx = await createScriptedSandboxSessions({ cleanups, models: ["gpt-5.6-terra"], next: (_body, index) => steps[index - 1] });
            // Before this change, PilotSwarm did not ask: it used the listed names.
            const ask = ctx.manager._listSessionBuiltInNames;
            ctx.manager._listSessionBuiltInNames = async () => null;
            const old = await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion });
            expect(familyOf(old)).toEqual(["create", "edit", "grep"]);
            expect((await old.session.runTurn("the first question", { turnIndex: 0 })).type).toBe("completed");

            ctx.manager._listSessionBuiltInNames = ask;
            const now = await ctx.open({ sandbox: true, model: "gpt-5.6-terra", sdkVersion, sessionId: old.sessionId, turnIndex: 1 });
            expect(familyOf(now)).toEqual(["apply_patch", "rg"]);
            expect((await now.session.runTurn("the second question", { turnIndex: 1 })).type).toBe("completed");
            expect(ctx.calls.map((made) => made.name)).toEqual(["edit", "apply_patch"]);
            expect(JSON.stringify(ctx.endpoint.requests.at(-1).body)).toContain("the first question");
        });
    }
});
