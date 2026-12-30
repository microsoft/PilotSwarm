/**
 * The CLI refuses some commands, such as pkill, before they start. The answer names a shell, but no command runs in it. For the
 * place pass (test/helpers/place): a refused command leaves nothing behind that still runs.
 */
import pg from "pg";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { scriptTurns } from "../helpers/scripted-model.mjs";
import { withScriptedModel } from "../helpers/scripted-workers.js";

const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);

describe.runIf(process.env.PS_TEST_PLACE)("a command that the CLI refuses in the default place", () => {
    it("has ended when the model gets the answer", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const db = new pg.Client({ connectionString: env.store });
        const sessionId = randomUUID();
        const answers = [];
        const respond = scriptTurns([[
            { tools: [{ name: "bash", args: { command: "pkill no-such-program", description: "refused" } }] },
            async (_body, position) => {
                const { rows } = await db.query(`SELECT job_tree_state FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1`, [sessionId]);
                answers.push({ text: position.toolResults.join(""), states: rows.map((row) => row.job_tree_state) });
                return { content: "done" };
            },
        ]]);
        await db.connect();
        try {
            await withScriptedModel(env, { respond }, async ({ client, qualifiedModel }) => {
                const session = await client.createSession({ sessionId, model: qualifiedModel });
                expect(await session.sendAndWait("run it", TIMEOUT)).toBe("done");
                expect(answers).toEqual([{ text: expect.stringContaining("not allowed"), states: ["exited"] }]);
            });
        } finally {
            await db.end();
        }
    });
});
