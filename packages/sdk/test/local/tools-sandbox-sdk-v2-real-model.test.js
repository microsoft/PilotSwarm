/**
 * Tool sandboxes with a real model on Copilot SDK 2.0: a shell command, a file, and a command in the background.
 *
 * Why it exists: a deployment can turn `copilot.sdk_v2` on for everybody while the default is still SDK 1.0. The other
 * tests of sandboxes run both SDKs only with a scripted model. The leg on SDK 1.0 makes the same checks, so a failure of
 * only one leg names the SDK.
 * Remove this test, or its SDK 1.0 leg, when SDK 2.0 is the default.
 *
 * The rows of managed_tool_calls, the stored events and the disk decide, never the words of the model. The sandbox is the
 * stand-in of the suite: a runtime process of its own that runs the real tools, without isolation. The file runs in the
 * suite's real-model step (test/real-model-files.json), one sample for each SDK.
 *
 * CI logs are public, and a tool output or an error of the model provider can hold a key. So a failure prints only names, states,
 * exit codes and lengths, never an argument, an output or a message.
 *
 * Run: npx vitest run --config vitest.suite.config.js --project real-model test/local/tools-sandbox-sdk-v2-real-model.test.js
 */

import { randomInt, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "../helpers/tools-sandbox-on.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { TEST_GPT_MODEL } from "../helpers/fixtures.js";
import { preflightChecks, useSuiteEnv } from "../helpers/local-env.js";
import { withClient } from "../helpers/local-workers.js";
import { createToolsSandboxProvider } from "../helpers/place/stand-in.mjs";
import { startCleanupDriver } from "../helpers/tools-sandbox-cleanup-driver.mjs";
import { successfulCalls } from "../helpers/tool-results.mjs";

const TIMEOUT = 300_000;
const TURN_TIMEOUT = 180_000;
const PROFILE = "proc-runtime24";
/** Every process of the stand-in has this variable with a value of its own. The Worker has none. */
const MARK = "PS_PLACE_RUNTIME";
/** What the runtime of the session says about itself, and whether its usage events have the fields of SDK 2.0. */
const SDKS = { v1: { protocolVersion: 3, hasLogicalRequest: false }, v2: { protocolVersion: 4, hasLogicalRequest: true } };
const OWNER = { provider: "test", subject: "alice", email: null, displayName: "Alice" };
const getEnv = useSuiteEnv(import.meta.url);
const provider = createToolsSandboxProvider({ profileId: PROFILE, folderOf: () => undefined });

const promptFor = ({ show, word, job }) => [
    "Do these five steps in this order. Make one tool call for each step, and no other tool call.",
    `1. Run this exact command with the bash tool, in the foreground: ${show}`,
    `2. Create the file note.txt in the current folder with your tool for editing files, not with bash. Its only line is: ${word}`,
    "3. Read note.txt with the view tool.",
    `4. Start this exact command with the bash tool in the background, with mode "async": ${job}`,
    "5. Wait with read_bash until the command of step 4 has ended, and read its output.",
    "Then reply with the word DONE.",
].join("\n");

/** A name of letters, or a short number. Anything else can be text of a tool, of the model or of its provider, or a key. */
const nameOf = (value) => (value === undefined || value === null ? "none" : /^([A-Za-z][A-Za-z_.-]{0,39}|-?\d{1,5})$/.test(String(value)) ? String(value) : `(${String(value).length} characters)`);
/** A check of a text that is not printed when it differs. */
const expectText = (what, text, isRight) => expect(isRight(text), `${what}: the text differs, ${text.length} characters`).toBe(true);
const parsed = (text) => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };

/** What the session did, for a failed run. It never throws, and it does not wait for a database that is gone. */
async function printEvents(catalog, sessionId) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("late")), 10_000); });
    try {
        for (const { eventType, data } of await Promise.race([catalog.getSessionEvents(sessionId, 0, 2_000), late])) {
            if (!/^(assistant\.(message|turn_end)|tool\.execution_(start|complete)|session\.(error|turn_completed))$/.test(eventType)) continue;
            console.log(`  ${eventType} tool=${nameOf(data?.toolName)} success=${nameOf(data?.success)} result=${nameOf(data?.resultType)} error=${nameOf(data?.error?.code ?? data?.errorType)}`);
        }
    } catch {
        console.log("  The events of the session could not be read.");
    } finally {
        clearTimeout(timer);
    }
}

describe("a tool sandbox with a real model", () => {
    beforeAll(async () => { await preflightChecks(); await provider.ready(); });
    afterAll(() => provider.shutdownAll());

    it.each(Object.keys(SDKS))("runs a command, writes and reads a file, and waits for a background command (Copilot SDK %s)", { timeout: TIMEOUT }, async (sdkVersion) => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const sandboxes = { toolsSandboxProviders: [provider] };
        let sessionId = null;
        /** The first failure is the one that counts. A database that is gone also breaks each step of the end. */
        let first = null;
        try {
            await withClient(env, { worker: sandboxes, client: sandboxes }, async (client, worker) => {
                const cleanup = startCleanupDriver(worker, { everyMs: 1_000 });
                try {
                    // The product is only in the output, so the model cannot know it without a read.
                    const [a, b] = [randomInt(1_000, 9_999), randomInt(1_000, 9_999)];
                    const show = `echo "mark=$${MARK}"; pwd`;
                    const word = `pear-${randomUUID().slice(0, 8)}`;
                    const job = `sleep 4; echo "job=$((${a} * ${b}))"`;
                    const session = await client.createSession({
                        sessionId: randomUUID(), model: TEST_GPT_MODEL, owner: OWNER, toolsSandbox: { kind: "dedicated", profileId: PROFILE },
                        copilotSdkVersion: sdkVersion, ignoreCopilotSdkEnvOverride: true,
                    });
                    sessionId = session.sessionId;
                    await session.sendAndWait(promptFor({ show, word, job }), TURN_TIMEOUT).catch((error) => {
                        const text = String(error?.message);
                        throw new Error(`the turn failed: ${/rate.?limit|too many requests|\b429\b/i.test(text) ? "the provider's token limit" : /timed? ?out/i.test(text) ? "no end in time" : nameOf(error?.code ?? error?.name)}`);
                    });

                    const events = await catalog.getSessionEvents(session.sessionId, 0, 2_000);
                    const { rows } = await catalog.pool.query(
                        `SELECT tool_name, arguments_canonical, original_allocation_id, status, job_tree_state, exit_code, outcome
                           FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1 AND role = 'agent' ORDER BY created_at`, [session.sessionId]);
                    const calls = rows.map((row, at) => ({ ...row, at, args: parsed(row.arguments_canonical), text: String(row.outcome?.result?.textResultForLlm ?? "") }));
                    /** The first call after `earlier` that matches. It ended well, in the sandbox and for the model. */
                    const callOf = (step, names, matches, earlier) => {
                        const call = calls.find((one) => names.includes(one.tool_name) && one.at > (earlier?.at ?? -1) && matches(one));
                        expect(call, `${step}; the session called: ${calls.map((one) => `${nameOf(one.tool_name)} (${nameOf(one.status)}, exit code ${nameOf(one.exit_code)})`).join(", ") || "nothing in the sandbox"}`).toBeDefined();
                        expect({ status: call.status, resultType: call.outcome?.result?.resultType }, step).toEqual({ status: "completed", resultType: "success" });
                        expect(successfulCalls(events, call.tool_name).some(({ text }) => text.includes(call.text)), `${step}: the model got the result`).toBe(true);
                        return call;
                    };

                    // The SDK of this leg, by the runtime of the session and by every request that it made.
                    const status = await worker.sessionManager.warmSessionClients.get(session.sessionId).getStatus();
                    expect(status.protocolVersion).toBe(SDKS[sdkVersion].protocolVersion);
                    const usage = events.filter(({ eventType }) => eventType === "assistant.usage").map(({ data }) => data);
                    expect(usage.length).toBeGreaterThan(0);
                    expect(usage.map((data) => "logicalRequestId" in data), "the usage events").toEqual(usage.map(() => SDKS[sdkVersion].hasLogicalRequest));

                    // A command in the foreground, in the sandbox and not on the Worker.
                    const shown = callOf("the command", ["bash"], ({ args }) => args.command === show);
                    expect(shown.exit_code).toBe(0);
                    const [, mark, folder] = /^mark=([0-9a-f-]{36})\n(\/.+)$/m.exec(shown.text) ?? [];
                    expectText(`the command shows ${MARK}, which only a process of the sandbox has`, shown.text, () => mark !== undefined);
                    expect(MARK in process.env, `the Worker has ${MARK}`).toBe(false);
                    expectText("its folder is the one of this sandbox", folder, (path) => basename(dirname(path)) === shown.original_allocation_id);

                    // A file: written, on the disk of the sandbox, and read back.
                    const written = callOf("the new file", ["apply_patch", "create"], ({ arguments_canonical: text }) => text.includes("note.txt") && text.includes(word), shown);
                    const note = join(folder, "note.txt");
                    expectText("the file on the disk of the sandbox", existsSync(note) ? readFileSync(note, "utf8") : "", (text) => text.trimEnd() === word);
                    const read = callOf("the read of the file", ["view"], ({ args }) => basename(String(args.path)) === "note.txt", written);
                    expectText("what the read returned", read.text, (text) => text.includes(word));

                    // A command in the background: it went on after its call, and a later read saw its end and its output.
                    const started = callOf("the background command", ["bash"], ({ args }) => args.command === job && args.mode === "async", read);
                    expect(nameOf(started.outcome.jobTreeState), "it still ran when its call ended").toBe("running");
                    const shellId = started.outcome.result.structuredContent?.shellId;
                    expect(typeof shellId, "the ID of its shell").toBe("string");
                    const ended = callOf("the read of its end", ["read_bash"], (one) => one.args.shellId === shellId && one.exit_code !== null, started);
                    expect(ended.exit_code).toBe(0);
                    expectText("the output of the background command", ended.text, (text) => text.includes(`job=${a * b}`));

                    const total = (field) => usage.reduce((sum, data) => sum + (data[field] ?? 0), 0);
                    console.log(`  Copilot SDK ${sdkVersion} (runtime ${status.version}): ${calls.length} calls, ${total("inputTokens")} input and ${total("outputTokens")} output tokens`);
                } catch (error) {
                    first = error;
                    throw error;
                } finally {
                    await cleanup.stop();
                }
            });
        } catch (error) {
            first ??= error;
        }
        try {
            if (first && sessionId) await printEvents(catalog, sessionId);
        } finally {
            await catalog.close().catch((error) => { first ??= error; });
        }
        if (first) throw first;
    });
});
