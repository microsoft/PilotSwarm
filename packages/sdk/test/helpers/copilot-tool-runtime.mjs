/**
 * The built-in tools of the real Copilot CLI, run in a folder the way a sandbox runs them: a second CLI process with
 * `rpc.tools.execute`, and no model. For the option `execute` of createScriptedSandboxSessions.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotClient, approveAll } from "@github/copilot-sdk";

const GPT_TOOLS = new Set(["apply_patch", "rg"]);
const CLI_ANSWERED = -32603;

export function createCopilotToolRuntime(cleanups) {
    const started = new Map();
    const start = async (workingDirectory, model) => {
        const baseDirectory = mkdtempSync(join(tmpdir(), "ps-tool-runtime-"));
        const client = new CopilotClient({ logLevel: "error", workingDirectory, baseDirectory });
        cleanups.push(async () => { await client.stop(); rmSync(baseDirectory, { recursive: true, force: true }); });
        await client.start();
        const session = await client.createSession({
            model, provider: { type: "openai", wireApi: "completions", baseUrl: "http://127.0.0.1:1" }, streaming: false,
            workingDirectory, skipCustomInstructions: true, toolSearch: { enabled: false }, onPermissionRequest: approveAll,
        });
        await session.rpc.tools.initializeAndValidate();
        return session;
    };
    // The model decides which edit and search tools a CLI session has.
    const sessionFor = (folder, name) => {
        const model = GPT_TOOLS.has(name) ? "gpt-5.4" : "gpt-4.1";
        const key = `${model}:${folder}`;
        if (!started.has(key)) started.set(key, start(folder, model));
        return started.get(key);
    };
    return {
        tools: async (folder, name) => (await (await sessionFor(folder, name)).rpc.tools.getCurrentMetadata()).tools,
        async execute(call, folder) {
            const session = await sessionFor(folder, call.name);
            try {
                return { result: await session.rpc.tools.execute({ name: call.name, arguments: call.arguments }) };
            } catch (error) {
                // The CLI answered with an error, so the call has ended. A closed connection has a number too, but another one.
                if (error?.code !== CLI_ANSWERED) throw error;
                return { result: { resultType: "failure", textResultForLlm: error.message, error: error.message } };
            }
        },
    };
}
