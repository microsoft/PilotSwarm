/**
 * Regression: PilotSwarm-registered tools must not collide with
 * Copilot SDK built-in tools. The SDK validator (`validateExternalToolOverrides`
 * in @github/copilot/app.js) throws
 *
 *     External tool "<name>" conflicts with a built-in tool of the same name.
 *     Set overridesBuiltInTool: true to explicitly override it.
 *
 * for any external tool whose name shadows a built-in unless `overridesBuiltInTool`
 * is set on that tool. PilotSwarm intentionally avoids overrides except where the
 * semantics genuinely overlap (currently none).
 *
 * The known SDK 1.0.34 / runtime 1.0.112 built-in tool names are listed below.
 * Keep this list aligned with the real runtime metadata regression. It covers the
 * default tool-initialization surface and the three 1.0.112 additions that
 * PilotSwarm intentionally excludes until they have an explicit product design.
 *
 * The model is scripted: the validator runs in the real Copilot CLI before the
 * first model request, and the scripted endpoint records the tools of that request.
 */

import { describe, it, beforeAll } from "vitest";
import { createTestEnv, preflightChecks } from "../helpers/local-env.js";
import { withClient } from "../helpers/local-workers.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";

const TIMEOUT = 60_000;
const model = useScriptedModel(import.meta.url, { respond: answersFor({ "single word: hello": [{ content: "hello" }] }) });

const SDK_BUILT_IN_TOOL_NAMES = [
    "bash",
    "create",
    "edit",
    "str_replace_editor",
    "apply_patch",
    "git_apply_patch",
    "task",
    "search_code_subagent",
    "multi_tool_use.parallel",
    "extensions_manage",
    "extensions_reload",
    "reindex",
    "list_agents",
    "session_store_sql",
    // Runtime 1.0.112 metadata, materialized after the first model turn.
    "web_search",
    "semantic_code_search",
    "skill",
    "run_dynamic_workflow",
    "dynamic_workflows_manage",
];

describe.concurrent("Tool name collisions with Copilot SDK built-ins", () => {
    beforeAll(async () => {
        await preflightChecks();
    });

    it(
        "worker tool registry contains no Copilot SDK built-in tool names",
        { timeout: TIMEOUT },
        async () => {
            const env = createTestEnv("tool-collision-registry");
            await env.ready();
            try {
                await withClient(env, async (_client, worker) => {
                    // Reach into the private registry — this is an internal
                    // invariant test. No public accessor needed.
                    const registry = /** @type {Map<string, any>} */ (worker.toolRegistry);
                    const registeredNames = [...registry.keys()];
                    console.log(`  Worker registered tools: ${registeredNames.join(", ")}`);

                    const collisions = registeredNames.filter((n) =>
                        SDK_BUILT_IN_TOOL_NAMES.includes(n),
                    );
                    assertEqual(
                        collisions.length,
                        0,
                        `PilotSwarm worker tools collide with Copilot SDK built-ins: ${collisions.join(", ")}`,
                    );
                });
            } finally {
                await env.cleanup();
            }
        },
    );

    it(
        "session with all worker tools attached does not trigger SDK collision validator",
        { timeout: TIMEOUT },
        async () => {
            const env = createTestEnv("tool-collision-session");
            await env.ready();
            try {
                await withClient(env, async (client, worker) => {
                    const registry = /** @type {Map<string, any>} */ (worker.toolRegistry);
                    const toolNames = [...registry.keys()];

                    // Create a session that explicitly attaches every worker
                    // tool. The SDK validator runs as part of the first send().
                    // If any registered name shadows a built-in without the
                    // override flag, send() throws synchronously with
                    // `External tool "<name>" conflicts with a built-in tool`.
                    const session = await client.createSession({ toolNames });

                    console.log(`  Sending hello with ${toolNames.length} attached tools`);
                    const response = await session.sendAndWait(
                        "Reply with the single word: hello",
                        TIMEOUT,
                    );

                    console.log(`  Response: "${response}"`);
                    assertEqual(response, "hello", "Send must not surface SDK collision error");
                    const [request] = model().sessionRequests("single word: hello");
                    const offered = new Set(request.body.tools.map((tool) => tool.function.name));
                    const missing = toolNames.filter((name) => !offered.has(name));
                    assertEqual(missing.join(", "), "", "the model request carries every worker tool");
                });
            } finally {
                await env.cleanup();
            }
        },
    );
});
