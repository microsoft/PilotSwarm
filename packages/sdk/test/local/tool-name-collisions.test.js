/**
 * Regression: PilotSwarm-registered tools must not collide with
 * Copilot SDK built-in tools. The runtime validator (`validateExternalToolOverrides`)
 * throws
 *
 *     External tool "<name>" conflicts with a built-in tool of the same name.
 *     Set overridesBuiltInTool: true to explicitly override it.
 *
 * for any external tool whose name shadows a built-in unless `overridesBuiltInTool`
 * is set on that tool. PilotSwarm intentionally avoids overrides except where the
 * semantics genuinely overlap (currently none).
 *
 * The known SDK 2.0.3 / runtime 1.0.116 built-in tool names are listed below.
 * Keep this list aligned with the real runtime metadata regression. It covers the
 * default tool-initialization surface, the three 1.0.112 additions that
 * PilotSwarm intentionally excludes until they have an explicit product design,
 * and the session-isolated built-ins SDK 2 names in `BuiltInTools.Isolated`.
 * `ask_user` is not listed: PilotSwarm's durable ask_user deliberately
 * overrides it (`overridesBuiltInTool`) and is attached per session.
 */

import { describe, it, beforeAll } from "vitest";
import { createTestEnv, preflightChecks } from "../helpers/local-env.js";
import { withClient } from "../helpers/local-workers.js";
import { assert, assertEqual } from "../helpers/assertions.js";

const TIMEOUT = 60_000;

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
    // SDK 2.0.3 BuiltInTools.Isolated names not listed above.
    "task_complete",
    "exit_plan_mode",
    "send_inbox",
    "context_board",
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
                    assert(
                        response && !/conflicts with a built-in tool/i.test(response),
                        "Send must not surface SDK collision error",
                    );
                });
            } finally {
                await env.cleanup();
            }
        },
    );
});
