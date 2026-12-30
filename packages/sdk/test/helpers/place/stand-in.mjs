/**
 * The sandbox of the place pass when no other module is named. supervised-process-tools-sandbox.mjs keeps the contract
 * (allocations, epochs, catalogs); the built-in tools run in real life: each member has a Copilot runtime of its own that
 * only executes tools. Workflow scripts are processes too (script-sandbox.mjs). No isolation: a sandbox is a process and a folder on this machine.
 * Everything is loaded with the first session that needs it, because it loads the built SDK.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ID = "supervised-process";
let real;
const load = (folderOf) => (real ??= create(folderOf));

async function create(folderOf) {
    const [{ SupervisedProcessToolsSandboxProvider }, { withScriptHost }, sdk, { computeFixtureFamiliesDigest }, cliTools] = await Promise.all([
        import("../supervised-process-tools-sandbox.mjs"), import("../script-sandbox.mjs"), import("../../../dist/index.js"),
        import("../tools-sandbox-builtin-fixtures.mjs"), readCliTools()]);
    const base = new SupervisedProcessToolsSandboxProvider({ id: ID });
    const folder = mkdtempSync(join(tmpdir(), "ps-place-"));
    /** `${allocationId}/${sessionId}/${lifetimeId}` -> the member's runtime. */
    const members = new Map();
    const memberKey = (allocationId, member) => [allocationId, member.sessionId, member.lifetimeId].join("/");
    /** `${memberKey}/${callId}` of each call that a lookup did not find: it stays refused, also when it arrives later. */
    const barred = new Set();

    /** allocationId -> the revision of its folders: a sandbox keeps the folders of its start. */
    const mounted = new Map();
    /** allocationId -> [{ name, path, fd }]: the folders as a mount keeps them. An open folder keeps its number, also when it is deleted. */
    const opened = new Map();
    function unmount(allocationId) {
        for (const { fd } of opened.get(allocationId) ?? []) closeSync(fd);
        opened.delete(allocationId);
        mounted.delete(allocationId);
    }
    /** As in a pod: a folder that somebody deleted, also if there is a new one at its path, does not come back before a new start. */
    function replacedFolder(allocationId) {
        for (const { name, path, fd } of opened.get(allocationId) ?? []) {
            if (statSync(path, { throwIfNoEntry: false })?.ino === fstatSync(fd).ino) continue;
            return `Folder "${name}": ${path} was deleted while this sandbox was running, so the command did not run. Stop the sandbox; the next command starts a new one.`;
        }
        return null;
    }

    const startMs = Number(process.env.PS_TEST_PLACE_START_MS) || 0;
    const started = new Set();

    /** A runtime of the member in its working folder. A new working folder gives a new runtime. */
    function runtimeOf(allocationId, member, workingDirectory, model) {
        const key = memberKey(allocationId, member);
        const known = members.get(key);
        if (known?.workingDirectory === workingDirectory) return known;
        known?.started.then(({ client }) => client.stop()).catch(() => {});
        members.set(key, { calls: known?.calls ?? new Map(), workingDirectory, started: startRuntime(join(folder, allocationId), member.sessionId, workingDirectory, model) });
        return members.get(key);
    }
    /** The path of the session's working folder, or null for a session without folders. */
    function workingDirectoryOf({ workspace, binding }) {
        if (!workspace) return null;
        const { folder: name, relativePath } = workspace.workingDirectory;
        const { sourceRef } = workspace.folders.find((entry) => entry.name === name);
        const path = folderOf?.(sourceRef)?.path;
        const refuse = (message) => { throw new sdk.ToolsSandboxProviderError({ code: "WORKSPACE_UNAVAILABLE", retryable: true, message }); };
        // It sees the whole disk, but a pod gets only the folders with a path. So a folder without one must not pass here.
        const unknown = workspace.folders.find((entry) => (entry.required || entry.name === name) && !folderOf?.(entry.sourceRef)?.path);
        if (unknown) refuse(`The stand-in does not know the folder "${unknown.name}".`);
        const before = mounted.get(binding.allocationId);
        if (before && before !== workspace.revision) refuse("The folders of this session changed. Stop the sandbox: at its next start it gets the new folders.");
        if (!before) {
            const found = workspace.folders.map((entry) => ({ name: entry.name, path: folderOf?.(entry.sourceRef)?.path })).filter((entry) => entry.path && existsSync(entry.path));
            opened.set(binding.allocationId, found.map((entry) => ({ ...entry, fd: openSync(entry.path, "r") })));
        }
        mounted.set(binding.allocationId, workspace.revision);
        return join(path, relativePath);
    }
    async function closeMembers(prefix) {
        const closing = [...members].filter(([key]) => key.startsWith(prefix));
        for (const [key] of closing) members.delete(key);
        await Promise.all(closing.map(([, { started }]) => started.then(endRuntime).catch(() => {})));
    }

    function wrap(sandbox, { binding, member, catalog }, startId, workingDirectory) {
        // The runtime has the file tools of its model: apply_patch and rg, or create, edit and grep.
        const model = catalog?.tools?.some(({ name }) => name === "apply_patch") ? "gpt-5.4" : "gpt-4.1";
        const runtime = () => runtimeOf(binding.allocationId, member, workingDirectory, model);
        const own = memberKey(binding.allocationId, member);
        const conflict = (message) => new sdk.ToolsSandboxProviderError({ code: "CALL_CONFLICT", retryable: false, message });
        const mine = (ref, mode) => {
            sdk.assertCallRefMatchesHandle(ref, binding, member, { startId }, { mode });
            return members.get(own)?.calls.get(ref.callId);
        };
        return {
            ...sandbox,
            readOutput: (...args) => sandbox.readOutput(...args),
            async invoke(call, signal) {
                const run = CONTROL[call.name] ?? (BUILT_IN.has(call.name) ? runBuiltIn : null);
                if (!run) return sandbox.invoke(call, signal);
                sdk.validateManagedCallEnvelope(call);
                const known = mine(call.ref, "invoke");
                if (known && known.call.ref.inputHash !== call.ref.inputHash) throw conflict(`Call "${call.callId}" ran with another input.`);
                if (known) return known.promise;
                if (barred.has(`${own}/${call.callId}`)) throw conflict(`Call "${call.callId}" was reported as not started.`);
                // The commands that run already can still be read and ended.
                const refusal = ENDS_COMMANDS.has(call.name) ? null : replacedFolder(binding.allocationId);
                const { started, calls } = runtime();
                const entry = { state: "running", call };
                calls.set(call.callId, entry);
                entry.promise = new Promise((resolve, reject) => {
                    // The first answer counts: the end of the call, or moveToBackground().
                    entry.answer = (result) => {
                        if (entry.state === "done") return;
                        entry.state = "done";
                        resolve(entry.outcome = { callId: call.ref.callId, ref: call.ref, ...result });
                    };
                    started.then((runtime) => (refusal ? { result: { resultType: "failure", textResultForLlm: refusal, error: refusal }, jobTreeState: "exited" } : run(runtime, call))).then(entry.answer, (error) => { entry.state = "done"; reject(error); });
                });
                return entry.promise;
            },
            /** The commands of these calls answer now, and go on. No other call is touched. */
            async moveToBackground(callIds) {
                const known = members.get(own);
                for (const entry of known?.calls.values() ?? []) {
                    if (!callIds.includes(entry.call.ref.callId) || entry.state !== "running" || entry.call.name !== "bash") continue;
                    const runner = await known.started;
                    const shellId = await waitingShell(runner, entry.call);
                    if (!shellId) continue;
                    const result = await execute(runner, "read_bash", { shellId, delay: 0 });
                    if (result?.contents?.some((content) => content.type === "shell_exit")) continue;
                    entry.answer({ result: { ...result, structuredContent: { ...result.structuredContent, shellId } }, jobTreeState: "running" });
                }
            },
            async lookup(ref, signal) {
                const entry = mine(ref, "lookup");
                if (!entry) {
                    // Before the answer, so that the call cannot start in between.
                    barred.add(`${own}/${ref.callId}`);
                    return sandbox.lookup(ref, signal);
                }
                if (entry.state === "running") return { status: "running" };
                if (!entry.outcome) return { status: "unknown", jobTreeState: "exited" };
                if (entry.outcome.jobTreeState === "running") entry.outcome = { ...entry.outcome, jobTreeState: await shellState(await runtime().started, entry.outcome) };
                return { status: "completed", outcome: entry.outcome };
            },
            async cancel(ref, signal) {
                const entry = mine(ref, "cancel");
                if (!entry) return sandbox.cancel(ref, signal);
                if (entry.outcome) {
                    const shellId = shellOf(entry.outcome);
                    if (shellId) await execute(await runtime().started, "stop_bash", { shellId });
                } else if (entry.state === "running") {
                    // Only this command ends, and no other one.
                    const runner = await runtime().started;
                    const shellId = await waitingShell(runner, entry.call);
                    if (shellId) await execute(runner, "stop_bash", { shellId });
                }
            },
        };
    }

    // Scripts of Workflows run beside the tools, one host for each session.
    const withScripts = withScriptHost({
        id: ID,
        async getExecutorCapabilities(request) {
            const families = {};
            for (const toolFamily of ["standard", "codex"]) {
                const { builtInTools } = await base.getExecutorCapabilities({ ...request, toolFamily });
                families[toolFamily] = builtInTools.map((tool) => ({ ...tool, ...cliTools[toolFamily].get(tool.name) }));
            }
            return { ...await base.getExecutorCapabilities(request), ...(request?.toolFamily ? { builtInTools: families[request.toolFamily] } : {}),
                builtInToolsDigest: computeFixtureFamiliesDigest(families.standard, families.codex) };
        },
        async acquire(request) {
            const workingDirectory = request.intent === "reconcile"
                ? members.get(memberKey(request.binding.allocationId, request.member))?.workingDirectory ?? null : workingDirectoryOf(request);
            // A real sandbox needs seconds for its first start.
            if (startMs && request.intent !== "reconcile" && !started.has(request.binding.allocationId)) await new Promise((done) => setTimeout(done, startMs));
            started.add(request.binding.allocationId);
            const handle = await base.acquire(request);
            return { ...handle, sandbox: wrap(handle.sandbox, request, handle.startId, workingDirectory) };
        },
    });

    return {
        base,
        getExecutorCapabilities: (...args) => withScripts.getExecutorCapabilities(...args),
        acquire: (request) => withScripts.acquire(request),
        async releaseSession(request) {
            const { binding, member } = request;
            if (binding) await closeMembers(memberKey(binding.allocationId, member));
            await withScripts.hosts.get(member.sessionId)?.close();
            return base.releaseSession(request);
        },
        async stop(request) {
            await closeMembers(`${request.binding.allocationId}/`);
            unmount(request.binding.allocationId);
            return base.stop(request);
        },
        release: (request) => base.release(request),
        async shutdownAll() {
            await Promise.all([...withScripts.hosts.values()].map((host) => host.close()));
            await closeMembers("");
            for (const allocationId of [...opened.keys()]) unmount(allocationId);
            await base.shutdownAll();
            rmSync(folder, { recursive: true, force: true });
        },
    };
}

const ENDS_COMMANDS = new Set(["read_bash", "stop_bash", "list_bash"]);
const BUILT_IN = new Set(["bash", "list_bash", "read_bash", "stop_bash", "view", "edit", "create", "glob", "grep", "rg", "apply_patch",
    "git_apply_patch", "str_replace_editor", "sql", "session_store_sql"]);

/** What the CLI itself says about its tools, for each tool family. A real sandbox gives the model these words, too. */
async function readCliTools() {
    const { CopilotClient } = await import("@github/copilot-sdk");
    const client = new CopilotClient({ logLevel: "error" });
    await client.start();
    try {
        const read = async (model) => new Map((await client.rpc.tools.list({ model })).tools.filter((tool) => tool.parameters)
            .map(({ name, description, parameters }) => [name, { description, inputSchema: parameters }]));
        return { standard: await read("gpt-5.4"), codex: await read("gpt-5.3-codex") };
    } finally {
        await client.stop().catch(() => {});
    }
}

async function startRuntime(allocationFolder, sessionId, workingFolder, model) {
    const { CopilotClient, approveAll } = await import("@github/copilot-sdk");
    const workingDirectory = workingFolder ?? join(allocationFolder, "work");
    const baseDirectory = join(allocationFolder, `home-${sessionId.replaceAll(/[^\w-]/g, "_")}`);
    mkdirSync(workingDirectory, { recursive: true });
    mkdirSync(baseDirectory, { recursive: true });
    // Every process that a command starts inherits this name, also one that leaves its shell.
    const mark = `PS_PLACE_RUNTIME=${randomUUID()}`;
    const [name, value] = mark.split("=");
    const client = new CopilotClient({ logLevel: "error", workingDirectory, baseDirectory, env: { ...process.env, [name]: value } });
    await client.start();
    // The address is never called: this runtime executes tools and asks no model.
    const session = await client.createSession({
        model, provider: { type: "openai", wireApi: "completions", baseUrl: "http://127.0.0.1:1" }, streaming: false,
        workingDirectory, skipCustomInstructions: true, toolSearch: { enabled: false }, onPermissionRequest: approveAll,
    });
    await session.rpc.tools.initializeAndValidate();
    return { client, session, workingDirectory, mark };
}

/** A detached command and a daemon outlive their runtime, but not a sandbox. The daemon is found only where /proc exists. */
async function endRuntime(runtime) {
    const { textResultForLlm = "" } = await execute(runtime, "list_bash", {}).catch(() => ({}));
    for (const [, shellId] of textResultForLlm.matchAll(/shellId: (\S+), .*status: running/g)) await execute(runtime, "stop_bash", { shellId }).catch(() => {});
    await runtime.client.stop();
    for (const pid of existsSync("/proc/self/environ") ? readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)) : []) {
        try { if (readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(runtime.mark)) process.kill(Number(pid), "SIGKILL"); } catch { /* It ended, or it is not ours. */ }
    }
}

/** The shell of a command that the runtime still waits for: it lists the shell while the command runs. */
async function waitingShell(runtime, { arguments: { command = "" } = {} }) {
    const { textResultForLlm = "" } = await execute(runtime, "list_bash", {});
    const waiting = textResultForLlm.split(/\n(?=  shellId: )/).filter((text) => /mode: sync, status: running/.test(text));
    const own = waiting.find((text) => text.includes(command.split("\n")[0].slice(0, 60))) ?? waiting[0];
    return own?.match(/shellId: (\S+),/)?.[1] ?? null;
}

const execute = ({ session }, name, args, toolCallId) => session.rpc.tools.execute({ name, arguments: args, ...(toolCallId ? { toolCallId } : {}) });
const shellOf = ({ result, jobTreeState }) => (jobTreeState === "running" ? result?.structuredContent?.shellId : null);

async function runBuiltIn(runtime, call) {
    // An error that the CLI answers is the end of a file or search tool. A command can have started before it.
    const result = await execute(runtime, call.name, call.arguments, call.ref.callId).catch((error) => {
        if (call.name === "bash" || error?.code !== -32603) throw error;
        return { resultType: "failure", textResultForLlm: error.message, error: error.message };
    });
    const exitCode = result?.contents?.find((content) => content.type === "shell_exit")?.exitCode;
    // A command that the CLI refuses, such as pkill, has a shellId and no exit code. It never started.
    const running = call.name === "bash" && exitCode === undefined && result?.resultType !== "failure" && Boolean(result?.structuredContent?.shellId);
    return { result, ...(exitCode === undefined ? {} : { exitCode }), jobTreeState: running ? "running" : "exited" };
}

async function shellState(runtime, outcome) {
    const { textResultForLlm = "" } = await execute(runtime, "list_bash", {});
    const line = textResultForLlm.split("\n").find((text) => text.includes(`shellId: ${shellOf(outcome)},`));
    return line?.includes("status: running") ? "running" : "exited";
}

const program = (file) => async ({ workingDirectory }, { arguments: args }) => {
    const startedAt = Date.now();
    const result = await new Promise((done) => execFile(file ?? String(args?.program), (args?.args ?? []).map(String), { cwd: workingDirectory, maxBuffer: 16 << 20 },
        (error, stdout, stderr) => done({ exitCode: error ? (Number.isInteger(error.code) ? error.code : 127) : 0, stdout, stderr })));
    return { result: { ...result, truncated: false, durationMs: Date.now() - startedAt }, exitCode: result.exitCode, jobTreeState: "exited" };
};
const CONTROL = { workspace_git: program("git"), canvas_command: program(null) };

export function createToolsSandboxProvider({ profileId, folderOf }) {
    const base = (name) => async (...args) => (await load(folderOf)).base[name](...args);
    const own = (name) => async (...args) => (await load(folderOf))[name](...args);
    return {
        id: ID,
        async listProfiles() {
            const profiles = await base("listProfiles")();
            if (!profiles.some((profile) => profile.profileId === profileId)) throw new Error(`PS_TEST_PLACE names the profile "${profileId}". The stand-in has: ${profiles.map((profile) => profile.profileId).join(", ")}.`);
            return profiles.map((profile) => ({ ...profile, supportsBackground: true, programs: ["bash", "git", "node"] }));
        },
        getExecutorCapabilities: own("getExecutorCapabilities"),
        sessionDehydrated: base("sessionDehydrated"),
        sessionRehydrated: base("sessionRehydrated"),
        acquire: own("acquire"),
        releaseSession: own("releaseSession"),
        stop: own("stop"),
        release: own("release"),
        ready: async () => { await load(folderOf); },
        shutdownAll: async () => { if (real) await (await real).shutdownAll(); },
    };
}
