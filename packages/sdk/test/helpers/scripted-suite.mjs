/**
 * A scripted model for a whole test file.
 *
 * Use it when the test proves how the runtime works (recovery, timers, turn
 * control, event order) and the model only has to take the next step. The
 * worker, PostgreSQL, Duroxide and the Copilot CLI stay real. The model's
 * answers come from the test (see scripted-model.mjs), so a rate limit or an
 * unexpected answer of a real model cannot change the result.
 *
 *   const model = useScriptedModel(import.meta.url);
 *   it("...", async () => {
 *       model().setResponder(scriptTurns([[{ content: "4" }]]));
 *       ...
 *   });
 *
 * The file's workers and clients need no option for it: the catalog that
 * PS_MODEL_PROVIDERS_PATH names is replaced while the file runs, and a worker
 * process that the file forks inherits it. For a test that needs an explicit
 * provider registration in CMS, use withScriptedModel (scripted-workers.js).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll } from "vitest";
import { messageText, requestPosition, startScriptedModel } from "./scripted-model.mjs";

export const SCRIPTED_PROVIDER = "scripted";
export const SCRIPTED_MODEL = "scripted-model";
export const SCRIPTED_MODEL_REF = `${SCRIPTED_PROVIDER}:${SCRIPTED_MODEL}`;

/** An answer the test did not script fails the turn with this text; it never passes as a model answer. */
const unscripted = (_body, position) => ({
    httpStatus: 400,
    message: `the test scripted no answer for turn ${position.turn}, step ${position.step}: ${JSON.stringify(position.lastUserText.slice(0, 200))}`,
});

const CATALOG_ENV = ["PS_MODEL_PROVIDERS_PATH", "MODEL_PROVIDERS_PATH"];

const credentialOf = (providerId) => `synthetic-${providerId}`;

/** The id of the catalog provider whose credential a recorded request carried. */
export function providerOfRequest(record) {
    return record.authorization?.replace(`Bearer ${credentialOf("")}`, "");
}

/**
 * Start a scripted model and make its catalog the process's model catalog,
 * until `close()` puts the earlier one back.
 *
 * @param {string} label  names the temporary folder
 * @param {object} [opts]
 * @param {Function} [opts.respond]           answers session requests; without it, every request fails the turn
 * @param {Function} [opts.respondAuxiliary]  answers requests without tools (titles, summaries)
 * @param {string[]} [opts.extraModels]       more model names on every provider
 * @param {string[]} [opts.providers]         more provider ids that serve the same models from the same endpoint, each with
 *   its own credential: `providerOfRequest(record)` says which one a request used
 */
export async function startScriptedCatalog(label, { respond = unscripted, respondAuxiliary, extraModels = [], providers = [] } = {}) {
    const model = await startScriptedModel({ respond, respondAuxiliary });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ps-scripted-${label}-`));
    const modelProvidersPath = path.join(dir, "model-providers.json");
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [SCRIPTED_PROVIDER, ...providers].map(id => ({
            id, type: "openai", baseUrl: model.baseUrl, apiKey: credentialOf(id),
            models: [SCRIPTED_MODEL, ...extraModels].map(name => ({ name, description: "Scripted test model." })),
        })),
        defaultModel: SCRIPTED_MODEL_REF,
    }, null, 2));
    const saved = CATALOG_ENV.map(key => [key, process.env[key]]);
    for (const key of CATALOG_ENV) process.env[key] = modelProvidersPath;
    return {
        model,
        modelProvidersPath,
        async close() {
            for (const [key, value] of saved) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            await model.close();
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

/**
 * What useScriptedModel does before, between and after the tests of a file. The
 * requests stay recorded between tests: only the responder starts again.
 */
export function scriptedModelOfFile(label, opts = {}) {
    let scripted = null;
    return {
        async start() { scripted = await startScriptedCatalog(label, opts); },
        afterTest() { scripted?.model.setResponder(opts.respond ?? unscripted); },
        async stop() { await scripted?.close(); },
        model() {
            if (!scripted) throw new Error(`Scripted model not started for ${label}`);
            return scripted.model;
        },
    };
}

/**
 * startScriptedCatalog for every test of a file. Call it at the top level,
 * before any other hook, so that a preflight check already sees the catalog.
 *
 * Each test starts with `opts.respond`. A `describe.concurrent` file sets only
 * `opts.respond`: its tests share the endpoint. The requests of the whole file
 * stay recorded, because another test may still read them: select by prompt.
 *
 * @param {string} moduleUrl  import.meta.url of the test file
 * @param {object} [opts]     see startScriptedCatalog
 * @returns {() => Awaited<ReturnType<typeof startScriptedModel>>}
 */
export function useScriptedModel(moduleUrl, opts = {}) {
    const file = scriptedModelOfFile(path.basename(fileURLToPath(moduleUrl)).replace(/\.test\.js$/, ""), opts);
    beforeAll(file.start);
    afterEach(file.afterTest);
    afterAll(file.stop);
    return file.model;
}

/**
 * The request as the scripted model should read it: without what the Copilot
 * CLI adds by itself. When a background shell ends, the CLI writes a notice and
 * a call of its own that reads the shell. They can come after a person's prompt,
 * at any time, and the model still has to answer that prompt.
 */
export function withoutCliNotices(body) {
    const isNotice = (message) => message?.role === "user" && /^\s*<system_notification>[\s\S]*<\/system_notification>\s*$/.test(messageText(message));
    // The ids of the scripted model's own calls start with "fixture-".
    const ownCalls = new Set((body?.messages ?? []).flatMap((message) => message?.tool_calls ?? []).map((call) => call.id).filter((id) => !String(id).startsWith("fixture-")));
    const isOwn = (message) => message?.tool_calls?.length > 0 && message.tool_calls.every((call) => ownCalls.has(call.id));
    return {
        ...body,
        messages: (body?.messages ?? []).filter((message) => !isNotice(message) && !isOwn(message) && !(message?.role === "tool" && ownCalls.has(message.tool_call_id))),
    };
}

/**
 * A responder keyed by the prompt that opened the turn: `script` maps a part of
 * that prompt to the turn's steps, in the order the model takes them. The first
 * entry whose text the prompt contains answers. A step is a scripted-model.mjs
 * step ({ content }, { tools: [{ name, args }] } or a function of the request).
 * A prompt or a step without an entry fails the turn. Notices of the Copilot CLI
 * are no prompts (withoutCliNotices).
 *
 *   answersFor({ "What is 2+2?": [{ content: "4" }] })
 *
 * @param {Record<string, Array<object|Function>>} script
 */
export function answersFor(script) {
    const entries = Object.entries(script);
    return (body) => {
        const position = requestPosition(withoutCliNotices(body));
        const steps = entries.find(([text]) => position.lastUserText.includes(text))?.[1];
        const step = steps?.[position.step];
        if (!step) return unscripted(body, position);
        return typeof step === "function" ? step(body, position) : step;
    };
}
