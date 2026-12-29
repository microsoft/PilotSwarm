/**
 * The edit and search tools of a session with a sandbox change and read real files. The model is scripted; the session and
 * the sandbox each have a real Copilot CLI (SDK v1 and v2). Each test looks at the files, not only at the call.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCopilotToolRuntime } from "../helpers/copilot-tool-runtime.mjs";
import { EXECUTOR_BUILTINS, createScriptedSandboxSessions } from "../helpers/tools-sandbox-scripted-session.mjs";
import { declaredBuiltInTool } from "../../src/tools-sandbox-text-tools.ts";
import { captureWorkflowTools } from "../../src/workflow/tool-policy.ts";
import { createWorkflowToolExecutor } from "../../src/workflow/tool-executor.ts";

const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const patch = (...lines) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const CHANGE = patch("*** Update File: note.txt", "@@", "-worker-original", "+patched");
const GPT = "gpt-5.6-terra", OTHER = "claude-sonnet-4.6";
const toolOf = (body, name) => body.tools.map((tool) => tool.function ?? tool).find((tool) => tool.name === name);

/** One turn: the model makes `calls`, one after the other. `answers`: what it reads after each call. */
async function turn(model, sdkVersion, calls, options = {}) {
    const ctx = await createScriptedSandboxSessions({ cleanups, models: [model], execute: createCopilotToolRuntime(cleanups).execute,
        next: (_body, index) => calls[index - 1] ?? null, ...options });
    const opened = await ctx.open({ sandbox: true, model, sdkVersion });
    const result = await opened.session.runTurn("Work on the files", { turnIndex: 0 });
    expect(result.type).toBe("completed");
    const answers = ctx.endpoint.requests.at(-1).body.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.stringify(content));
    const read = (name) => (existsSync(join(ctx.workDir, name)) ? readFileSync(join(ctx.workDir, name), "utf8") : null);
    return { ...ctx, ...opened, answers, read };
}
const applyPatch = (args) => ({ name: "apply_patch", args });

describe.each(["v1", "v2"])("edit and search tools change real files in a sandbox (SDK %s)", { timeout: 120_000 }, (sdkVersion) => {
    it("apply_patch changes, adds and deletes a file, and the model reads one text field", async () => {
        const { endpoint, calls, read, answers } = await turn(GPT, sdkVersion, [
            applyPatch({ input: CHANGE }),
            applyPatch({ input: patch("*** Add File: new.txt", "+first", "+second") }),
            applyPatch({ input: patch("*** Delete File: note.txt") }),
        ]);
        expect(answers).toHaveLength(3);
        expect([read("new.txt"), read("note.txt")], answers.join("\n")).toEqual(["first\nsecond\n", null]);
        expect(calls.map((call) => typeof call.arguments)).toEqual(["string", "string", "string"]);
        const offered = toolOf(endpoint.requests[0].body, "apply_patch");
        expect(offered.parameters).toEqual({ type: "object", required: ["input"],
            properties: { input: { type: "string", description: "The whole patch, from *** Begin Patch to *** End Patch." } } });
        expect(offered.description).toMatch(/^Use the `apply_patch` tool to edit files\. For each file, the patch has a line/);
        expect(offered.description).not.toMatch(/JSON/i);
    });

    it("a patch that does not fit is a plain failure, and the next patch works", async () => {
        const { answers, read, journal } = await turn(GPT, sdkVersion, [
            applyPatch({ input: patch("*** Update File: note.txt", "@@", "-not in the file", "+patched") }), applyPatch({ input: CHANGE })]);
        expect(answers[0]).not.toContain("CALL_OUTCOME_UNKNOWN");
        expect(answers[0]).toContain("not in the file");
        expect(read("note.txt")).toBe("patched\n");
        expect((await journal.listAll()).map(({ status }) => status)).toEqual(["completed", "completed"]);
    });

    it("apply_patch in a wrong form never reaches the sandbox, says what is expected, and does not stop the next patch", async () => {
        const wrong = [{}, { patch: CHANGE }, { input: "  " }, { input: { text: CHANGE } }];
        const { answers, calls, read, journal } = await turn(GPT, sdkVersion, [...wrong.map(applyPatch), applyPatch({ input: CHANGE })]);
        expect(answers).toHaveLength(5);
        // SDK v2 itself refuses a call without the required field, and names the field.
        for (const answer of answers.slice(0, 4)) expect(answer).toMatch(/apply_patch takes one text field, .+input.+did not run, and no file was changed|missing required arguments for tool 'apply_patch': input/);
        for (const answer of answers.slice(2, 4)) expect(answer).toContain("apply_patch takes one text field");
        expect(calls.map((call) => call.arguments)).toEqual([CHANGE]);
        expect(await journal.listAll()).toHaveLength(1);
        expect(read("note.txt")).toBe("patched\n");
    });

    it("the script of a Workflow changes a file with apply_patch, with the same check", async () => {
        const { session, sessionId, manager, calls, read } = await turn(GPT, sdkVersion, []);
        const copilotSession = session.copilotSession;
        const { tools } = await copilotSession.rpc.tools.getCurrentMetadata();
        const { catalog, workspace, routingTable } = manager.sessionManagedContexts.get(sessionId);
        const script = await createWorkflowToolExecutor({
            session: copilotSession, grants: captureWorkflowTools(tools), excludedTools: [], authorize: async () => {}, dispose: async () => {}, invocationPrefix: "script",
            managedSandbox: { sessionId, dispatcher: manager.toolsSandboxDispatcher, catalog, workspace, workflowRunId: "run", nodeExecutionId: "node", attempt: 1,
                classifyExecution: (name) => (routingTable.routeFor(name).route === "managed_write" ? "write" : "read") },
        });
        await expect(script.call("apply_patch", { patch: CHANGE })).rejects.toThrow('apply_patch takes one text field, "input"');
        expect(read("note.txt")).toBe("worker-original\n");
        await script.call("apply_patch", { input: CHANGE });
        expect(read("note.txt")).toBe("patched\n");
        expect(calls.map((call) => call.arguments)).toEqual([CHANGE]);
        await script.close();
    });

    it("rg finds text for a GPT model; edit, create and grep work for another model", async () => {
        const gpt = await turn(GPT, sdkVersion, [{ name: "rg", args: { pattern: "worker-orig", output_mode: "content" } }]);
        expect(gpt.answers[0]).toContain("worker-original");
        // A path of these tools is absolute, so the test knows it only after the folder exists.
        let folder;
        const calls = [["create", { path: "new.txt", file_text: "first\n" }], ["edit", { path: "note.txt", old_str: "worker-original", new_str: "edited" }],
            ["edit", { path: "note.txt", old_str: "is not there", new_str: "x" }], ["grep", { pattern: "edit", output_mode: "content" }], ["edit", { path: "note.txt" }]];
        const runtime = createCopilotToolRuntime(cleanups);
        const other = await turn(OTHER, sdkVersion, calls.map(([name, args]) => ({ name, args })), {
            execute: (call, workDir) => { folder = workDir; return runtime.execute({ ...call, arguments: call.arguments.path ? { ...call.arguments, path: join(workDir, call.arguments.path) } : call.arguments }, workDir); },
        });
        expect(readdirSync(folder).sort()).toEqual(["new.txt", "note.txt"]);
        expect([other.read("new.txt"), other.read("note.txt")]).toEqual(["first\n", "edited\n"]);
        expect(other.answers[3]).toContain("edited");
        for (const refused of [other.answers[2], other.answers[4]]) expect(refused).not.toContain("CALL_OUTCOME_UNKNOWN");
    });
});

it("every built-in tool that the CLI lists without fields has a field for the model, except list_bash, which takes nothing", { timeout: 120_000 }, async () => {
    const { workDir } = await createScriptedSandboxSessions({ cleanups, models: [GPT] });
    writeFileSync(join(workDir, "a.txt"), "a\n");
    const runtime = createCopilotToolRuntime(cleanups);
    const listed = new Map([...await runtime.tools(workDir, "apply_patch"), ...await runtime.tools(workDir, "edit")].map((tool) => [tool.name, tool]));
    expect([...EXECUTOR_BUILTINS].filter((name) => !listed.has(name))).toEqual([]);
    const without = EXECUTOR_BUILTINS.filter((name) => !Object.keys(listed.get(name).input_schema?.properties ?? {}).length);
    expect(without.sort()).toEqual(["apply_patch", "list_bash"]);
    expect(Object.keys(declaredBuiltInTool({ name: "apply_patch" }).inputSchema.properties)).toEqual(["input"]);
});
