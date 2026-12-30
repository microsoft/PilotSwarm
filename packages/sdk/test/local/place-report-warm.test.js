/**
 * A Workflow step orders a command in the background together with its report, in a sandbox that already runs. The command
 * and the report race: the command may start, but then it ends, and nothing of it runs beside the next cycle. For the place
 * pass (test/helpers/place). tools-sandbox-step-report.test.js has the slow start, where the command never starts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { createWorkflow } from "../../src/workflow/service.ts";

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);
const REPLY = "MEMO: the secret word is zebra-42.";
const yaml = JSON.stringify({
    apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "report-warm", version: "1.0.0" }, initial: "work",
    states: {
        work: { type: "agent", invoke: { prompt: "Do the task." }, session: "continue", timeoutSeconds: 150,
            transition: { next: { again: "work", finish: "done", failure: "failed" } } },
        done: { type: "terminal", outcome: "succeeded", output: "${input}" },
        failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" },
    },
});
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const sizeOf = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const textOf = ({ content }) => (typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join(""));

describe.runIf(process.env.PS_TEST_PLACE)("a command that a step orders together with its report, in a warm sandbox", () => {
    it.each([["after the report", false], ["before the report", true]])("ordered %s: it does not run beside the next cycle, which knows the reply", { timeout: TIMEOUT }, async (_name, commandFirst) => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-report-")));
        const folder = path.join(root, "work");
        const heartbeat = path.join(folder, "heartbeat.txt");
        fs.mkdirSync(folder);
        const visits = [];
        const seen = {};
        const respond = async ({ tools = [], messages }, { step, toolResults }) => {
            if (!tools.some((tool) => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
            const visit = [...messages.map(textOf).join("\n").matchAll(/WORKFLOW NODE INVOCATION[\s\S]*?"nodeExecutionId":"(nx-[0-9a-f]+)"/g)].at(-1)[1];
            if (visits.at(-1) !== visit) visits.push(visit);
            const report = (outcome) => ({ name: "complete_workflow_node", args: { outcome, output: null, operation_id: `op-${visits.length}`, node_execution_id: visit } });
            if (visits.length === 1) {
                if (step === 0) return { tools: [{ name: "bash", args: { command: "pwd", description: "starts the sandbox" } }] };
                if (step > 1) return { content: REPLY };
                seen.warm = toolResults.join("");
                const command = { name: "bash", args: { command: "while true; do date +%s%N >> heartbeat.txt; sleep 0.2; done", description: "heartbeat", mode: "async" } };
                return { tools: commandFirst ? [command, report("again")] : [report("again"), command] };
            }
            if (step > 0) return { content: "done" };
            seen.reply = messages.some((message) => message.role === "assistant" && textOf(message).includes(REPLY));
            seen.size = sizeOf(heartbeat);
            await pause(4_000);
            seen.later = sizeOf(heartbeat);
            return { tools: [report("finish")] };
        };
        try {
            await withScriptedModel(getEnv(), { respond, worker: { workspaceRoots: [{ name: "a", path: root }], turnTimeoutMs: 0 } }, async ({ client, worker, qualifiedModel }) => {
                const workspace = { root: "a", folder: "work" };
                const parentSessionId = randomUUID();
                const parent = await client.createSession({ sessionId: parentSessionId, model: qualifiedModel, workspace });
                expect(await parent.sendAndWait("get ready", TIMEOUT)).toBe("ok");
                const catalog = worker._catalog;
                const store = catalog.workflowStore();
                const { receipt } = await createWorkflow({ catalog, store, duroxideClient: client._getDuroxideClient() }, { workflowSessionId: randomUUID(), parentSessionId, yaml,
                    actor: { kind: "system", name: "place-report-warm-test" }, operationId: "create", publish: true, start: { inputs: {} }, notifyParent: false, workspace: { workspace, defaults: null } });
                await expect.poll(async () => (await store.readRun(receipt.run.runId)).status, { timeout: 120_000, interval: 250 }).toBe("completed");

                const calls = async () => (await catalog.pool.query(`SELECT arguments_canonical AS arguments, status, job_tree_state FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE tool_name = 'bash'`)).rows;
                const evidence = JSON.stringify({ seen, calls: await calls() });
                expect(seen.warm, "the sandbox ran before the report").toContain(folder);
                expect(seen.reply, evidence).toBe(true);
                expect(seen.later, `the command wrote beside the next cycle: ${evidence}`).toBe(seen.size);
                expect(sizeOf(heartbeat), `the command wrote after the next cycle: ${evidence}`).toBe(seen.size);
                expect((await calls()).filter((call) => call.status === "pending" || call.job_tree_state !== "exited")).toEqual([]);
                expect((await calls()).some((call) => call.arguments.includes("pwd")), "the commands ran in a sandbox").toBe(true);
            });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
