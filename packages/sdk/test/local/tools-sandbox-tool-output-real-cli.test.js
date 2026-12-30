/**
 * Tool output in a sandbox session, with the real Copilot CLI (SDK v1 and v2) and a scripted model.
 *
 * The Worker's CLI saves a tool result above 20,480 bytes to a file on the Worker. The tools of a
 * sandbox session run in the sandbox and cannot read that file. So these tests check two things at
 * every model call: the model has the text, once, and no such file exists on the Worker.
 */
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { ToolsSandboxProviderRegistry } from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { recoveredToolEvent } from "../../src/tools-sandbox-call-end.ts";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { selectFixtureBuiltIns } from "../helpers/tools-sandbox-builtin-fixtures.mjs";

const TIMEOUT = 120_000;
const LIMIT = 20_480;
const MODEL = "gpt-5.6-terra";
const bytes = (text) => Buffer.byteLength(text, "utf8");
const count = (text, part) => text.split(part).length - 1;

/** The result object that a sandbox executor gets from its own Copilot CLI. */
function cliShellResult(output, exitCode = 0) {
    const text = `${output}\n<shellId: 0 completed with exit code ${exitCode}>`;
    return {
        textResultForLlm: text,
        resultType: "success",
        sessionLog: text,
        toolTelemetry: { properties: { executionMode: "sync" }, metrics: { commandTimeout: 30_000 } },
        structuredContent: { shellId: "0" },
        contents: [{ type: "shell_exit", shellId: "0", exitCode, cwd: "/work", outputPreview: output }],
    };
}

const cleanups = [];
afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()();
});

/** One session whose sandbox answers `bash` and `view` from `results`, by command or path. */
async function openSession({ sdkVersion, kind = "dedicated", results = {}, facts = null, skills = [], hooks, respond }) {
    const home = mkdtempSync(join(tmpdir(), "ps-tool-output-"));
    const workDir = join(home, "work");
    const workerTmp = join(home, "worker-tmp");
    mkdirSync(workDir);
    mkdirSync(workerTmp);
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = workerTmp;

    const sessionId = randomUUID();
    const sandboxId = `sb-${sessionId.slice(0, 8)}`;
    const base = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:work": workDir } });
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: base.id,
        listProfiles: () => base.listProfiles(),
        releaseSession: (request) => base.releaseSession(request), stop: (request) => base.stop(request), release: (request) => base.release(request),
        acquire: async (request) => {
            const acquired = await base.acquire(request);
            return {
                ...acquired,
                sandbox: {
                    ...acquired.sandbox,
                    invoke: async (call) => ({
                        callId: call.callId,
                        ref: call.ref,
                        jobTreeState: "exited",
                        ...results[call.arguments.command ?? call.arguments.path],
                    }),
                },
            };
        },
    });
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({
        sandboxId, ownerId: "entra:ana", providerId: base.id, profileId: "proc-runtime24", profileRevision: "r1",
        workspaceRef: `wsref:${sandboxId}`, workspaceRevision: "w1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-1", kind, sandboxId: kind === "null" ? null : sandboxId });

    const requests = [];
    const savedFiles = new Set();
    const server = await createNativeCopilotProvider((body) => {
        for (const name of readdirSync(workerTmp)) if (name.includes("copilot-tool-output")) savedFiles.add(name);
        requests.push(body);
        return respond(body);
    });
    const policy = await createFeaturePolicy();
    const manager = new SessionManager(undefined, null, {
        modelProviders: new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        }),
        turnTimeoutMs: 60_000,
        nativeSubagents: "sync",
        getCapabilitySources: () => [{
            id: "static:test", name: "test", source: "static", revision: "1", scope: "shared", tools: new Map(), mcpServers: {},
            artifacts: skills.map((skill) => ({ kind: "skill", ...skill })),
        }],
    }, join(home, "session-state"));
    manager.setFeatureFlagCache(policy.cache);
    manager.setFactStore({
        readFacts: async () => facts ?? { count: 0, facts: [] },
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    manager.setToolsSandboxRuntime({
        providers,
        authority,
        journal,
        writerLeases,
        describeWorkspace: async () => ({
            workspaceRef: `wsref:${sandboxId}`,
            revision: "w1",
            folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-1", readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        }),
        resolveSessionOpenCapabilities: async (_sessionId, _binding, options) => ({
            capabilities: {
                tools: ["bash", "view"],
                builtInTools: selectFixtureBuiltIns(["bash", "view"], options?.toolFamily ?? "standard"),
                mcpServers: [],
                supportsScripts: false,
            },
        }),
    });
    cleanups.push(async () => {
        await manager.shutdown();
        await policy.cache.stop();
        await server.close();
        await base.releaseAllForTest?.();
        if (savedTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = savedTmp;
        rmSync(home, { recursive: true, force: true });
    });
    const options = {
        model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: sdkVersion, ignoreCopilotSdkEnvOverride: true, hooks,
    };
    manager.setConfig(sessionId, options);
    const session = await manager.getOrCreate(sessionId, options, { turnIndex: 0 });
    const events = [];
    return {
        session, requests, savedFiles, events,
        /** Opens the session for its next turn, now that its sandbox runs. */
        openAgain: async () => await manager.getOrCreate(sessionId, options, { turnIndex: 1 }),
        run: (prompt, turnIndex = 0, options = {}) => session.runTurn(prompt, { ...options, turnIndex, onEvent: (event) => events.push(event) }),
    };
}

/** A model that makes the listed tool calls one after the other, then answers. */
function callInOrder(calls) {
    return (body) => {
        const done = body.messages.filter((message) => message.role === "tool").length;
        return calls[done] ? { tools: [calls[done]] } : { content: "DONE" };
    };
}
const toolTexts = (body) => body.messages.filter((message) => message.role === "tool").map((message) => message.content);
const bash = (command) => ({ name: "bash", args: { command, description: command } });

describe.each(["v1", "v2"])("tool output in a sandbox session (Copilot SDK %s)", (sdkVersion) => {
    it("gives the model each sandbox result once and leaves no file on the Worker", { timeout: TIMEOUT }, async () => {
        const text13k = `MARK13K\n${"line of output\n".repeat(890)}`;
        const text20470 = "MARKBORDER é".padEnd(LIMIT - 11, "x");
        const message60k = "Output too large to read at once (58.6 KB). Saved to: /tmp/1-copilot-tool-output-22-MARK60K.txt\n\nPreview (first 500 chars):\nabc";
        const rows = { rows: `MARKROWS${"r".repeat(30_000)}` };
        const results = {
            "print 13k": { result: cliShellResult(text13k), exitCode: 0 },
            "print 60k": { result: { ...cliShellResult(message60k), skipLargeOutputProcessing: true }, exitCode: 0, outputHandle: "out-60k" },
            "exit 2": { result: cliShellResult("MARKEXIT2", 2), exitCode: 2 },
            missing: { result: { textResultForLlm: "Path MARKMISSING does not exist.", resultType: "failure", error: "Path does not exist" } },
            "other shape": { result: rows, exitCode: 0 },
            "print 20470": { result: { textResultForLlm: text20470, resultType: "success" }, exitCode: 2, jobTreeState: "running" },
        };
        expect(bytes(text20470)).toBe(20_470);
        const h = await openSession({
            sdkVersion, results,
            respond: callInOrder([
                bash("print 13k"), bash("print 60k"), bash("exit 2"), { name: "view", args: { path: "missing" } }, bash("other shape"), bash("print 20470"),
            ]),
        });
        const turn = await h.run("run the commands");
        expect(turn.type).toBe("completed");
        expect(turn.content).toBe("DONE");

        const seen = toolTexts(h.requests.at(-1));
        expect(seen[0]).toBe(cliShellResult(text13k).textResultForLlm);
        expect(seen[1]).toBe(`${cliShellResult(message60k).textResultForLlm}\n[sandbox] outputHandle: out-60k`);
        expect(seen[2]).toBe("MARKEXIT2\n<shellId: 0 completed with exit code 2>");
        expect(seen[3]).toBe("Path MARKMISSING does not exist.\n[sandbox] failed: Path does not exist");
        expect(seen[4]).toBe(JSON.stringify({ result: rows, exitCode: 0 }));
        expect(seen[5].slice(0, text20470.length)).toBe(text20470);
        expect(seen[5].slice(text20470.length)).toMatch(/^\n\[sandbox\] exitCode: 2; callId: t:0\.0:[0-9a-f]{40}; jobTreeState: running$/);
        expect(bytes(seen[5])).toBeGreaterThan(LIMIT);
        const wholeInput = JSON.stringify(h.requests.at(-1));
        for (const mark of ["MARK13K", "MARK60K", "MARKEXIT2", "MARKMISSING", "MARKROWS", "MARKBORDER"]) {
            expect(count(wholeInput, mark), `${mark} in the model input`).toBe(1);
        }
        expect([...h.savedFiles]).toEqual([]);

        // The portal reads the same events as for a Worker session: plain content, and a failed call is failed.
        const completed = h.events.filter((event) => event.eventType === "tool.execution_complete").map((event) => event.data);
        expect(completed.map((data) => data.success)).toEqual([true, true, true, false, true, true]);
        expect(completed[0].result.content).toBe(seen[0]);
        expect(completed[3].error.message).toBe("Path does not exist");
    });

    it("cuts a long result of a tool that runs on the Worker and says how to get less", { timeout: TIMEOUT }, async () => {
        const facts = { count: 1, facts: [{ key: "notes/long", value: `MARKFACT${"🙂é".repeat(20_000)}` }] };
        const text13k = `MARK13K\n${"line of output\n".repeat(890)}`;
        let helperSaw = null;
        const skill = { name: "long-skill", description: "A long skill.", body: `MARKSKILL${"s".repeat(60_000)}SKILLEND` };
        const h = await openSession({
            sdkVersion, facts, skills: [skill], results: { "print 13k": { result: cliShellResult(text13k), exitCode: 0 } },
            respond: (body) => {
                const names = (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name);
                if (!names.includes("task")) {
                    helperSaw = toolTexts(body);
                    return helperSaw.length === 0 ? { tools: [bash("print 13k")] } : { content: `MARKANSWER${"z".repeat(30_000)}` };
                }
                return callInOrder([
                    { name: "read_facts", args: { key_pattern: "notes/%" } },
                    { name: "task", args: { agent_type: "swarm-task", name: "long-answer", description: "d", prompt: "answer at length", mode: "sync" } },
                    { name: "load_skill", args: { name: "long-skill" } },
                ])(body);
            },
        });
        expect((await h.run("read the facts, then ask the helper")).content).toBe("DONE");
        expect(helperSaw, "a native task gets sandbox output in the same way").toEqual([cliShellResult(text13k).textResultForLlm]);
        const seen = toolTexts(h.requests.at(-1));
        expect(seen).toHaveLength(3);
        // The agent cannot ask load_skill for the rest, so a skill of 60 KB arrives complete.
        expect(seen[2]).toBe(`[SKILL: long-skill]\nA long skill.\n\n${skill.body}`);
        for (const [text, mark] of [[seen[0], "MARKFACT"], [seen[1], "MARKANSWER"]]) {
            expect(text).toContain(mark);
            expect(bytes(text)).toBeLessThanOrEqual(LIMIT);
            expect(text).toMatch(/\n\[Cut: this is the first [\d.]+ KB of [\d.]+ KB; [\d.]+ KB is missing\. .*ask for less.*\]$/);
            expect(text).not.toMatch(/Saved to|\uFFFD/);
        }
        expect([...h.savedFiles]).toEqual([]);
    });

    it("cuts the longer text that a host hook puts in place of a Worker result", { timeout: TIMEOUT }, async () => {
        const h = await openSession({
            sdkVersion,
            hooks: {
                onPostToolUse: async (input) => (input.toolName === "read_facts"
                    ? { modifiedResult: { ...input.toolResult, textResultForLlm: `MARKHOOK${"h".repeat(50_000)}` } }
                    : undefined),
            },
            respond: callInOrder([{ name: "read_facts", args: {} }]),
        });
        expect((await h.run("read the facts")).content).toBe("DONE");
        const [text] = toolTexts(h.requests.at(-1));
        expect(text).toMatch(/^MARKHOOK/);
        expect(bytes(text)).toBeLessThanOrEqual(LIMIT);
        expect(text).toContain("KB is missing.");
        expect([...h.savedFiles]).toEqual([]);
    });

    it("an artifact that the Worker writes is a write outside the pod, also when the pod runs already", { timeout: TIMEOUT }, async () => {
        const h = await openSession({ sdkVersion, results: { look: { result: cliShellResult("ok"), exitCode: 0 } }, respond: callInOrder([bash("look")]) });
        await h.run("look");
        const { config } = await h.openAgain();
        expect(config.toolsSandboxManaged.artifacts.holder).toMatchObject({ role: "control", allocationId: null });
    });

    it("keeps the CLI's own file for a long result in a Worker session", { timeout: TIMEOUT }, async () => {
        const h = await openSession({
            sdkVersion, kind: "null", facts: { count: 1, facts: [{ key: "k", value: "w".repeat(30_000) }] },
            respond: callInOrder([{ name: "read_facts", args: {} }]),
        });
        expect((await h.run("read the facts")).content).toBe("DONE");
        expect(toolTexts(h.requests.at(-1))[0]).toMatch(/^Output too large to read at once \([\d.]+ KB\)\. Saved to: /);
        expect(h.savedFiles.size).toBe(1);
    });

    it("gives a recovered call as its direct answer would, with nothing left out", { timeout: TIMEOUT }, async () => {
        const h = await openSession({ sdkVersion, respond: () => ({ content: "ANSWER" }) });
        const reconcileAs = (found) => { h.session.config.toolsSandboxManaged.reconcileBeforeTurn = async () => ({ blocked: false, runningCalls: [], ...found }); };
        let entry;
        const recovered = (executionClass, turnId, outcome) => {
            entry = {
                callId: "t:0.0:abc", sourceCallId: "call-1", turnId, toolName: "bash", executionClass, status: "completed",
                outcome: { callId: "t:0.0:abc", ref: {}, jobTreeState: "exited", ...outcome },
            };
            reconcileAs({ resolved: [entry] });
        };
        const lastPrompt = () => h.requests.at(-1).messages.filter((message) => message.role === "user").at(-1).content;
        /** What the store writes for the portal when it closes the call. */
        const recoveredEvent = () => recoveredToolEvent(entry).data;
        const text = "MARKRECOVERED\n<shellId: 0 completed with exit code 3>";
        const running = { result: cliShellResult("MARKRECOVERED", 3), exitCode: 3, outputHandle: "out-1", jobTreeState: "running" };
        const runningText = `${text}\n[sandbox] outputHandle: out-1; callId: t:0.0:abc; jobTreeState: running`;

        recovered("write", "0.0", running);
        expect((await h.run("what happened?", 1)).content).toBe("ANSWER");
        expect(lastPrompt()).toContain(`bash(t:0.0:abc): completed, exit code 3: ${runningText}\n[/RECOVERED_MANAGED_TOOL_OUTCOMES]\n`);
        expect(count(lastPrompt(), "MARKRECOVERED")).toBe(1);
        expect(recoveredEvent()).toMatchObject({ status: "completed", success: true, result: { content: runningText } });

        recovered("read", "0.1", running);
        await h.run("and now?", 2);
        expect(lastPrompt()).toContain(`bash(t:0.0:abc): completed — use the recovered result directly.\n${runningText}\n`);
        expect(count(lastPrompt(), "MARKRECOVERED")).toBe(1);

        // The same turn starts again: the list of its calls names the rest apart from the text.
        const again = (turnId, outcome) => {
            recovered("write", turnId, outcome);
            h.session.config.toolsSandboxManaged.callsOfTurns = async () => ({ total: 1, calls: [{
                callId: "t:0.0:abc", turnId, toolName: "bash", status: "completed", argumentsCanonical: '{"command":"make"}', inputHash: "x", updatedAt: "2026-01-02T03:04:05.000Z",
                jobTreeState: outcome.jobTreeState ?? "exited", exitCode: outcome.exitCode ?? null, outputHandle: outcome.outputHandle ?? null,
                outcome: { callId: "t:0.0:abc", ref: {}, jobTreeState: "exited", ...outcome },
            }] });
            return { turnName: turnId };
        };
        expect((await h.run("same turn again", 3, again("0.3", running))).content).toBe("ANSWER");
        expect(lastPrompt()).toContain("- bash, completed, exit code 3, its command was last seen running in the background at 2026-01-02T03:04:05.000Z, shellId: \"0\", outputHandle: out-1\n"
            + `  arguments: {"command":"make"}\n  result: ${JSON.stringify(text)}\n[/RECOVERED_MANAGED_TOOL_OUTCOMES]\n\nsame turn again`);
        expect(count(lastPrompt(), "MARKRECOVERED")).toBe(1);
        expect(recoveredEvent()).toMatchObject({ toolCallId: "call-1", success: true, result: { content: runningText } });

        // The call completed, the tool did not do its work: the model and the portal learn both.
        const diskFull = { result: { textResultForLlm: "", resultType: "failure", error: "disk full" } };
        recovered("write", "0.4", diskFull);
        await h.run("one more", 5);
        expect(lastPrompt()).toContain("bash(t:0.0:abc): completed, tool failed: [sandbox] failed: disk full\n");
        expect(recoveredEvent()).toMatchObject({ status: "completed", success: false, error: "disk full" });
        await h.run("same turn once more", 6, again("0.6", diskFull));
        expect(lastPrompt()).toContain('- bash, completed, tool failed\n  arguments: {"command":"make"}\n  result: "[sandbox] failed: disk full"\n');
        expect(recoveredEvent()).toMatchObject({ status: "completed", success: false, error: "disk full" });

        // An error that is also the whole text could pass for the content of a file.
        const notFound = { result: { textResultForLlm: "Not found", resultType: "failure", error: "Not found" } };
        recovered("read", "0.7", notFound);
        await h.run("read it", 8);
        expect(lastPrompt()).toContain("bash(t:0.0:abc): completed, tool failed. Its answer:\nNot found\n");
        recovered("write", "0.8", notFound);
        await h.run("write it", 9);
        expect(lastPrompt()).toContain("bash(t:0.0:abc): completed, tool failed: Not found\n");

        // A command that may still run is always named, also when the list of the turn has no room for it.
        const listed = again("1.0", diskFull);
        reconcileAs({ resolved: [], runningCalls: [{ callId: "t:1.0:hangs", turnId: "1.0", toolName: "bash", executionClass: "write", status: "pending", jobTreeState: "running", argumentsCanonical: '{"command":"deploy"}', inputHash: "y" }] });
        await h.run("and the one that hangs?", 10, listed);
        expect(lastPrompt()).toContain('An earlier command may still run and change files: bash {"command":"deploy"}.');

        // A call of an earlier turn that did not start: the agent does not read that it ran.
        reconcileAs({ resolved: [{ callId: "t:0.0:abc", sourceCallId: "call-1", turnId: "0.9", toolName: "bash", executionClass: "write", status: "failed", error: "did not start", didNotStart: true }] });
        await h.run("and this one?", 11);
        expect(lastPrompt()).toContain("An earlier turn was interrupted before it could run bash(t:0.0:abc). Nothing of it ran, and nothing of it will.\n[/RECOVERED_MANAGED_TOOL_OUTCOMES]\n");
        expect(lastPrompt()).not.toContain("It already ran");

        // The portal never saw the start of a call that copies the files of a skill.
        expect(recoveredToolEvent({ ...entry, sourceCallId: "s1:skill-files:0" })).toBeNull();

        // Another worker has the channel: this one runs no turn, and the turn is tried again.
        const asked = h.requests.length;
        reconcileAs({ blocked: true, code: "STALE_EPOCH", resolved: [] });
        expect(await h.run("refused", 12)).toMatchObject({ type: "error", retryable: true });
        expect(h.requests).toHaveLength(asked);

        await h.run("the same turn", 10, again("0.10", notFound));
        expect(lastPrompt()).toContain('- bash, completed, tool failed\n  arguments: {"command":"make"}\n  result: "Not found"\n');
    });
});
