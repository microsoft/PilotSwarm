/**
 * A platform tool belongs to every agent, so no grant carries it. Here each sub-agent and each agent step of a
 * Workflow has the artifact tools and uses them, with and without a sandbox, also after an update of the worker changed one.
 * End to end on PostgreSQL 16: real worker, portal runtime and Copilot CLI, with the model scripted.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptHost } from "../helpers/script-sandbox.mjs";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 300_000;
const THREE = ["write_artifact", "read_artifact", "list_artifacts"], DEPLOYMENT = "deployment_control", OTHER = "graph_stats", OF_SESSION = "read_session_retrieval_usage";
const ALL = { write_artifact: "works", read_artifact: "works", list_artifacts: "works" };
const OWNER = { provider: "dev", subject: "alice", email: null, displayName: null };
const ENDS = { done: { type: "terminal", outcome: "succeeded" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } };

/**
 * A worker with two named agents and one tool of the deployment. Who reads "I_AM_<name>" calls each artifact tool that it is
 * offered, in turn, and `seen[name]` keeps what it was offered and what came back. "DO_<key>" makes an agent take the steps of `orders`.
 */
async function start(toolsSandbox, withOther = false) {
    const env = getEnv(), plugin = path.join(env.baseDir, `plugin-${randomUUID()}`);
    fs.mkdirSync(path.join(plugin, "agents"), { recursive: true });
    fs.writeFileSync(path.join(plugin, "plugin.json"), JSON.stringify({ name: "platform-tools-fixture", version: "1.0.0" }));
    for (const [name, tools] of [["lists-them", THREE], ["short-list", [DEPLOYMENT]], ["lists-other", [DEPLOYMENT, OTHER]], ["lists-session-tool", [OF_SESSION]]]) {
        fs.writeFileSync(path.join(plugin, "agents", `${name}.agent.md`),
            `---\nschemaVersion: 2\nversion: 1.0.0\nname: ${name}\ndescription: Fixture\ntools:\n${tools.map(tool => `  - ${tool}\n`).join("")}---\nA fixture agent.\n`);
    }
    const seen = {}, orders = new Map(), hooks = {}, failures = [];
    let completions = 0;
    const deployment = { name: DEPLOYMENT, description: "A tool of the deployment", parameters: { type: "object", properties: {} }, sandboxTrustedControl: true, handler: async () => "RAN" };
    const extraTools = [deployment, ...(withOther ? [{ ...deployment, name: OTHER }] : [])];
    const stack = await startScenarioStack(env, { extraTools, workerOptions: { pluginDirs: [plugin] }, wrapProvider: provider => withScriptHost(provider), respond: async (request, position) => {
        const offered = (request.tools ?? []).map(tool => tool.function?.name), last = String(position.lastUserText ?? "");
        const order = orders.get(/DO_(\w+)/.exec(last)?.[1]);
        if (order && offered.length) {
            order.offered = offered;
            order.answers = position.toolResults.map(String);
            return order.steps[position.step] ? { tools: [order.steps[position.step]] } : { content: "done" };
        }
        const step = offered.includes("complete_workflow_node"), all = JSON.stringify(request.messages);
        const who = [...(step ? all : last).matchAll(/I_AM_([a-z_]+)/g)].at(-1)?.[1];
        if (!who || !offered.length) return { content: "ok" };
        try { await hooks[who]?.(); } catch (error) { failures.push(error); }
        const me = seen[who] ??= { offered, answers: {} }, todo = who.startsWith("first") ? [] : THREE.filter(name => offered.includes(name));
        if (todo[position.step - 1]) me.answers[todo[position.step - 1]] ??= String(position.toolResults.at(-1));
        const next = todo[position.step];
        if (next) {
            const sessionId = /"sessionId":"([0-9a-f-]+)"/.exec(me.answers.write_artifact ?? "")?.[1] ?? "none";
            return { tools: [{ name: next, args: { write_artifact: { filename: `${who}.md`, content: "# Work" }, read_artifact: { filename: `${who}.md`, sessionId }, list_artifacts: {} }[next] }] };
        }
        me.done = true;
        if (!step || position.step !== todo.length) return { content: "done" };
        const visit = me.visit = [...all.matchAll(/nodeExecutionId[\\]*":[\\]*"(nx-[0-9a-f]+)/g)].at(-1)?.[1];
        return { tools: [{ name: "complete_workflow_node", args: { outcome: "next", output: null, operation_id: `op-${visit}-${++completions}`, node_execution_id: visit } }] };
    } });
    const { client, mgmt } = stack.portal.transport;
    const { sessionId } = await client.createSession({ model: FIXTURE_QUALIFIED_MODEL, toolsSandbox, owner: OWNER, toolNames: [DEPLOYMENT, ...(withOther ? [OTHER] : [])] });
    const store = stack.worker._catalog.workflowStore();
    /** The parent, or the session `to`, takes these steps in one turn. */
    const tellTo = async (to, ...steps) => {
        const key = randomUUID().replaceAll("-", ""), order = { steps };
        orders.set(key, order);
        await stack.call("sendMessage", { sessionId: to, prompt: `DO_${key}` });
        await expect.poll(() => order.answers?.length, { timeout: 60_000, interval: 200 }).toBe(steps.length ? 1 : 0);
        return order;
    };
    const tell = (...steps) => tellTo(sessionId, ...steps);
    const spawn = async (who, args = {}) => {
        await tell({ name: "spawn_agent", args: { task: `I_AM_${who}`, ...args } });
        // An agent without any tool never comes here, so its entry stays empty.
        await expect.poll(() => seen[who]?.done, { timeout: 20_000, interval: 200 }).toBe(true).catch(() => {});
    };
    const agentStep = (who, next = "done", more = {}) => ({ type: "agent", invoke: { prompt: `I_AM_${who}` }, timeoutSeconds: 90, transition: { next: { next, failure: "failed" } }, ...more });
    /** The step of the named agent "lists-other", with the grant of its starter on top. */
    const namedStep = who => agentStep(who, "done", { invoke: { agent: { name: "lists-other" } }, grant: "all", input: { task: `I_AM_${who}` } });
    const workflowsOn = new Set();
    /** Runs a Workflow with these states, started by the agent or by the person, until it ends or pauses. */
    const run = async (name, by, states, rerunFrom, starter = sessionId) => {
        if (!rerunFrom) await stack.call("saveSessionWorkflowDefinition", { sessionId: starter, name, operationId: randomUUID(), yaml: JSON.stringify({
            apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name, version: "1.0.0" }, initial: Object.keys(states)[0], states: { ...states, ...ENDS } }) });
        if (by === "agent" && !workflowsOn.has(starter)) {
            await tellTo(starter, { name: "enable_workflows", args: {} });
            await expect.poll(async () => (await tellTo(starter)).offered, { timeout: 60_000, interval: 1_000 }).toContain("workflow_definition");
            workflowsOn.add(starter);
        }
        const said = by === "agent" ? (await tellTo(starter, { name: "workflow_definition", args: { operation: "start", name } })).answers[0]
            : JSON.stringify(await mgmt.startSessionWorkflowDefinition(starter, { name, operationId: randomUUID(), ...(rerunFrom ? { rerunFrom } : {}) }, { principal: OWNER }));
        seen[`start ${name}`] = said;
        const runId = /"runId":\s*"([^"]+)"/.exec(said)?.[1];
        expect(runId, said).toBeDefined();
        await expect.poll(async () => (await store.readRun(runId)).status, { timeout: 100_000, interval: 300 }).toMatch(/completed|failed|paused/);
        if (failures.length) throw failures[0];
        return await store.readRun(runId);
    };
    /** What each one has of the three, and whether the calls worked. */
    const report = (...names) => Object.fromEntries(names.map(who => [who, Object.fromEntries(THREE.filter(name => seen[who]?.offered.includes(name))
        .map(name => [name, /"success":true/.test(seen[who].answers[name] ?? "") || (name === "read_artifact" && /# Work/.test(seen[who].answers[name] ?? "")) ? "works" : seen[who].answers[name] ?? "not called"]))]));
    /** Starts a named sub-agent and gives its session id. */
    const spawnNamed = async name => {
        const { answers } = await tell({ name: "spawn_agent", args: { agent_name: name, task: "Wait" } });
        return /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(answers[0])[0];
    };
    return { env, stack, sessionId, namedStep, spawnNamed, seen, hooks, tell, spawn, agentStep, run, report };
}

/** The worker no longer has these tools, as after a deployment without an artifact store. */
function remove({ stack: { worker } }, ...names) {
    const gone = names.map(name => worker.toolRegistry.get(name));
    for (const name of names) worker.toolRegistry.delete(name);
    worker._pushMergedToolRegistry();
    return () => worker.registerTools(gone);
}

/** What version 0.8.30 saved for the same scenes. `<parent>` stands for the id of the session that gave the grant. */
const RECORDED = JSON.parse(fs.readFileSync(new URL("../fixtures/platform-tools-grants-0.8.30.json", import.meta.url), "utf8"));

/** Gives the newest Workflow the grants of its agent steps as 0.8.30 saved them. */
async function saveAsEarlierVersion({ env }, place, steps = "steps") {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        const { rowCount } = await client.query(`UPDATE "${env.cmsSchema}".sessions SET creation_config = jsonb_set(creation_config, '{workflowToolBinding,agentStepBindings}', $1::jsonb)
            WHERE session_id = (SELECT session_id FROM "${env.cmsSchema}".sessions WHERE creation_config #> '{workflowToolBinding,agentStepBindings,second}' IS NOT NULL ORDER BY created_at DESC LIMIT 1)`,
        [JSON.stringify(RECORDED[place][steps])]);
        expect(rowCount).toBe(1);
    } finally {
        await client.end();
    }
}

/** Takes the grants of its agent steps out of the newest Workflow, as in a record that has none, and selects these tools. */
async function saveWithoutStepGrants({ env }, tools) {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        const { rowCount } = await client.query(`UPDATE "${env.cmsSchema}".sessions SET creation_config = jsonb_set(creation_config #- '{workflowToolBinding,agentStepBindings}', '{workflowToolBinding,capabilities,selections}', $1::jsonb)
            WHERE session_id = (SELECT session_id FROM "${env.cmsSchema}".sessions WHERE creation_config #> '{workflowToolBinding,agentStepBindings,second}' IS NOT NULL ORDER BY created_at DESC LIMIT 1)`,
        [JSON.stringify([{ sourceId: "static:registered-tools", tools, mcpServers: [] }])]);
        expect(rowCount).toBe(1);
    } finally {
        await client.end();
    }
}

/** Changes the tools that the definition of a named agent lists, as a deployment does. */
function declarationOf({ worker }, agent) {
    const copies = Object.entries(worker.sessionManager.workerDefaults.agentPromptLookup).filter(([name]) => name.endsWith(agent))
        .flatMap(([, entry]) => [entry, ...(entry.copies ?? [])]);
    return (...names) => { for (const copy of copies) copy.toolNames = names; };
}

/** Where the grant of a person's re-run comes from, as its start saved it. */
async function grantOfRerun({ cmsSchema }, { workflowSessionId }) {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        const { rows } = await client.query(`SELECT creation_config #>> '{workflow,rerunPin,grant}' AS "grant" FROM "${cmsSchema}".sessions WHERE session_id = $1`, [workflowSessionId]);
        return rows[0].grant;
    } finally {
        await client.end();
    }
}

/** A new version of write_artifact that needs one more argument: no old call fits it. */
function changeWriteArtifact({ stack }) {
    const old = stack.worker.toolRegistry.get("write_artifact"), { parameters } = old;
    stack.worker.registerTools([{ ...old, parameters: { ...parameters, properties: { ...parameters.properties, later: { type: "string" } }, required: [...(parameters.required ?? []), "later"] } }]);
    return () => stack.worker.registerTools([old]);
}

for (const [place, toolsSandbox] of [["a Dedicated sandbox", { kind: "dedicated", profileId: "proc-runtime24" }], ["no sandbox", { kind: "null" }]]) {
    describe(`platform tools: ${place}`, () => {
        it("every sub-agent has and uses them, as its limit allows", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox), { stack, seen, spawn, tell, report } = scene;
            try {
                const parent = (await tell()).offered;
                await spawn("unnamed");
                await spawn("grant_none", { grant: "none" });
                await spawn("limited_to_one", { tools: ["write_artifact"] });
                await spawn("limited_to_another", { tools: [DEPLOYMENT] });
                await spawn("named", { agent_name: "lists-them" });
                await spawn("short_list", { agent_name: "short-list" });
                expect(report("unnamed", "grant_none", "limited_to_one", "limited_to_another", "named", "short_list")).toEqual({
                    unnamed: ALL, grant_none: ALL, limited_to_one: { write_artifact: "works" }, limited_to_another: {}, named: ALL, short_list: ALL });
                expect(seen.limited_to_one.offered).toEqual(["write_artifact"]);
                expect(seen.limited_to_another.offered).toEqual([DEPLOYMENT]);
                for (const who of ["unnamed", "grant_none", "named", "short_list"]) {
                    expect(seen[who].offered.filter(name => !parent.includes(name)), `${who} has nothing that its parent does not have`).toEqual([]);
                    expect(new Set(seen[who].offered).size, `${who} has each tool once`).toBe(seen[who].offered.length);
                }
                expect(seen.named.offered).not.toContain(DEPLOYMENT);
            } finally {
                await stack.stop();
            }
        });

        it("every agent step of a Workflow has and uses them, whoever started it", { timeout: TIMEOUT }, async () => {
            const { env, stack, seen, run, agentStep, report } = await start(toolsSandbox);
            try {
                const runs = [
                    await run("by-agent", "agent", { work: agentStep("by_agent") }),
                    await run("by-agent-named", "agent", { work: agentStep("unused", "done", { invoke: { agent: { name: "lists-them" } }, input: { task: "I_AM_by_agent_named" } }) }),
                    await run("by-agent-limited", "agent", { work: agentStep("by_agent_limited", "done", { tools: ["write_artifact"] }) }),
                    await run("by-person", "person", { work: agentStep("by_person") }),
                ];
                expect(report("by_agent", "by_agent_named", "by_agent_limited", "by_person")).toEqual({
                    by_agent: ALL, by_agent_named: ALL, by_agent_limited: { write_artifact: "works" }, by_person: ALL });
                expect(runs.map(({ status }) => status)).toEqual(["completed", "completed", "completed", "completed"]);
                // The person repeats the second step of a run that the agent started. The new run takes its grant over.
                const first = await run("again", "agent", { work: agentStep("first_again", "second"), second: agentStep("again") }), { visit } = seen.again;
                expect([first.status, report("again")]).toEqual(["completed", { again: ALL }]);
                delete seen.again;
                const again = await run("again", "person", null, { workflowId: first.workflowSessionId, executionId: visit, mode: "run_again" });
                expect([again.status, report("again"), await grantOfRerun(env, again)]).toEqual(["completed", { again: ALL }, "inherited"]);
                expect(new Set(seen.by_agent.offered).size, "each tool once").toBe(seen.by_agent.offered.length);
                const { delegated } = JSON.parse(seen["start by-agent"]);
                expect(JSON.stringify(delegated), "what Start reports as delegated").toContain(DEPLOYMENT);
                expect(JSON.stringify(delegated)).not.toContain("_artifact");
            } finally {
                await stack.stop();
            }
        });

        it("after an incompatible update a sub-agent and an agent step go on, and a script still pauses its run", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox), { stack, seen, hooks, tell, spawn, run, agentStep, report } = scene;
            try {
                await spawn("before");
                const child = /"sessionId":"([0-9a-f-]+)"/.exec(seen.before.answers.write_artifact ?? "")?.[1];
                expect(child, "the sub-agent had the tool before the update").toBeDefined();
                let restore = changeWriteArtifact(scene);
                await tell({ name: "message_agent", args: { agent_id: child, message: "I_AM_after" } });
                await expect.poll(() => seen.after?.done, { timeout: 60_000, interval: 200 }).toBe(true);
                restore();

                const statuses = {}, runs = {};
                for (const [key, by, second] of [["step_of_agent", "agent", agentStep("step_of_agent")], ["step_of_person", "person", agentStep("step_of_person")],
                    ["script_of_agent", "agent", { type: "script", timeoutSeconds: 60, transition: { next: { next: "done", failure: "failed" } },
                        source: 'await setResult("next", { said: await callTool("write_artifact", { filename: "script.md", content: "x" }) });' }]]) {
                    hooks[`first_${key}`] = () => { hooks[`first_${key}`] = null; restore = changeWriteArtifact(scene); };
                    const { status, toolPause, workflowSessionId } = await run(key.replaceAll("_", "-"), by, { work: agentStep(`first_${key}`, "second"), second });
                    statuses[key] = toolPause ? `${status}: ${toolPause.reason} ${toolPause.tools.map(({ tool }) => tool)}` : status;
                    runs[key] = workflowSessionId;
                    restore();
                }
                expect(report("after", "step_of_agent", "step_of_person")).toEqual({ after: ALL, step_of_agent: ALL, step_of_person: ALL });
                const { visit } = seen.step_of_agent;
                delete seen.step_of_agent;
                changeWriteArtifact(scene);
                const again = await run("step-of-agent", "person", null, { workflowId: runs.step_of_agent, executionId: visit, mode: "run_again" });
                expect([again.status, report("step_of_agent")], "a person's re-run").toEqual(["completed", { step_of_agent: ALL }]);
                expect(statuses).toEqual({ step_of_agent: "completed", step_of_person: "completed", script_of_agent: "paused: tool_changed write_artifact" });
            } finally {
                await stack.stop();
            }
        });

        it("a sub-agent that 0.8.30 saved has them, and a script of its own Workflow writes an artifact", { timeout: TIMEOUT }, async () => {
            const { stack, sessionId, seen, spawn, run, report } = await start(toolsSandbox);
            try {
                const manager = stack.worker.sessionManager, capture = manager.captureSpawnTools.bind(manager);
                let recorded;
                manager.captureSpawnTools = async (...args) => ({ ...await capture(...args), toolGrant: JSON.parse(JSON.stringify(recorded).replaceAll("<parent>", sessionId)) });
                for (const [who, args] of [["unnamed", {}], ["named", { agent_name: "lists-them" }], ["program", {}]]) {
                    recorded = RECORDED[toolsSandbox.kind][who];
                    await spawn(who, args);
                    expect(report(who), who).toEqual({ [who]: ALL });
                    const child = /"sessionId":"([0-9a-f-]+)"/.exec(seen[who].answers.write_artifact)[1];
                    const { status, terminalOutput, workflowSessionId } = await run(`of-${who}`, "agent", { work: { type: "script", timeoutSeconds: 60, transition: { next: { next: "done", failure: "failed" } },
                        source: `await setResult("next", { said: await callTool("write_artifact", { filename: "${who}-script.md", content: "# Script" }) });` } }, null, child);
                    expect([status, terminalOutput ?? null], who).toEqual(["completed", null]);
                    expect(JSON.stringify(await stack.worker.artifactStore.listArtifacts(workflowSessionId))).toContain(`${who}-script.md`);
                }
            } finally {
                await stack.stop();
            }
        });

        it("a person's re-run goes on when the worker has them no more", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox), { stack, seen, run, agentStep } = scene;
            try {
                const first = await run("again", "agent", { work: agentStep("first_again", "second"), second: agentStep("again") }), { visit } = seen.again;
                delete seen.again;
                remove(scene, ...THREE);
                const again = await run("again", "person", null, { workflowId: first.workflowSessionId, executionId: visit, mode: "run_again" });
                expect([again.status, again.toolPause ?? null, await grantOfRerun(scene.env, again)]).toEqual(["completed", null, "inherited"]);
            } finally {
                await stack.stop();
            }
        });

        it("when a named sub-agent lists a tool no more, the agent step of its Workflow pauses for the deployment's tool only", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox, true), { stack, hooks, run, agentStep, namedStep } = scene;
            try {
                const starter = await scene.spawnNamed("lists-other");
                const list = declarationOf(stack, "lists-other"), statuses = {};
                for (const gone of [OTHER, DEPLOYMENT]) {
                    list(DEPLOYMENT, OTHER);
                    hooks[`first_${gone}`] = async () => {
                        hooks[`first_${gone}`] = null;
                        await saveAsEarlierVersion(scene, toolsSandbox.kind, "stepsOfNamedParent");
                        list(gone === OTHER ? DEPLOYMENT : OTHER);
                        if (gone === DEPLOYMENT) changeWriteArtifact(scene);
                    };
                    const result = await run(`without-${gone}`.replaceAll("_", "-"), "agent", { work: agentStep(`first_${gone}`, "second"), second: namedStep(gone) }, null, starter);
                    statuses[gone] = result.toolPause ? `${result.status}: ${result.toolPause.tools.map(({ tool }) => tool)}` : result.status;
                }
                expect(statuses).toEqual({ [OTHER]: "completed", [DEPLOYMENT]: `paused: ${DEPLOYMENT}` });
            } finally {
                await stack.stop();
            }
        });

        it("when a named sub-agent lists a platform tool no more, a person's re-run of its Workflow goes on, and a script in it still pauses", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox), { env, stack, seen, run, agentStep } = scene;
            try {
                const starter = await scene.spawnNamed("lists-session-tool"), list = declarationOf(stack, "lists-session-tool"), results = {};
                const script = { type: "script", timeoutSeconds: 60, transition: { next: { next: "done", failure: "failed" } }, source: `await callTool("${OF_SESSION}", { session_id: "${starter}" }); await setResult("next", null);` };
                for (const [name, second] of [["agent", agentStep("of_agent")], ["script", script]]) {
                    list(OF_SESSION);
                    const first = await run(`of-${name}`, "agent", { work: agentStep(`first_of_${name}`, "second"), second }, null, starter);
                    expect(first.status, `${name}, first run`).toBe("completed");
                    const nodes = await stack.worker._catalog.workflowStore().listNodeExecutions(first.runId);
                    list();
                    const again = await run(`of-${name}`, "person", null, { workflowId: first.workflowSessionId, executionId: nodes.find(({ nodeId }) => nodeId === "second").nodeExecutionId, mode: "run_again" }, starter);
                    results[name] = [again.toolPause ? `${again.status}: ${again.toolPause.tools.map(({ tool }) => tool)}` : again.status, await grantOfRerun(env, again)];
                }
                expect(results).toEqual({ agent: ["completed", "inherited"], script: [`paused: ${OF_SESSION}`, "inherited"] });
                expect(seen.of_agent.offered).toContain(OF_SESSION);
            } finally {
                await stack.stop();
            }
        });

        it("a step without a saved grant may name write_artifact in its list if the record holds it, and is refused if not", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox), { stack, hooks, run, agentStep, report } = scene, results = {};
            try {
                for (const [who, held] of [["held", ["write_artifact", DEPLOYMENT]], ["unheld", [DEPLOYMENT]]]) {
                    hooks[`first_${who}`] = async () => { hooks[`first_${who}`] = null; await saveWithoutStepGrants(scene, held); };
                    const { status, terminalOutput } = await run(who, "agent", { work: agentStep(`first_${who}`, "second"), second: agentStep(who, "done", { grant: ["write_artifact"] }) });
                    results[who] = [status, terminalOutput?.message ?? null];
                }
                expect(results.held).toEqual(["completed", null]);
                expect(report("held")).toEqual({ held: ALL });
                expect(results.unheld).toEqual(["failed", expect.stringContaining("grant 'write_artifact' was refused")]);
            } finally {
                await stack.stop();
            }
        });

        it("an agent step can require write_artifact; when the worker has it no more, the step fails and says why", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox), { stack, hooks, run, agentStep, report } = scene;
            try {
                const requires = { requiredTools: ["write_artifact"] };
                const { status } = await run("requires-it", "agent", { work: agentStep("requires_it", "done", requires) });
                expect([status, report("requires_it")]).toEqual(["completed", { requires_it: ALL }]);
                hooks.first_loses_it = () => { hooks.first_loses_it = null; remove(scene, ...THREE); };
                const lost = await run("loses-it", "agent", { work: agentStep("first_loses_it", "second"), second: agentStep("loses_it", "done", requires) });
                expect([lost.status, lost.terminalOutput?.code]).toEqual(["failed", "execution_failed"]);
                expect(lost.terminalOutput.message).toContain('Required tool "write_artifact" is not available in this session.');
            } finally {
                await stack.stop();
            }
        });

        it("an agent step goes on when the worker has them no more; without a deployment's tool it still pauses", { timeout: TIMEOUT }, async () => {
            const scene = await start(toolsSandbox), { stack, seen, hooks, run, agentStep } = scene;
            try {
                const statuses = {};
                for (const [key, names, earlier] of [["without_them", THREE], ["with_an_earlier_grant", THREE, true], ["without_deployment_tool", [DEPLOYMENT]]]) {
                    let restore;
                    hooks[`first_${key}`] = async () => {
                        hooks[`first_${key}`] = null;
                        if (earlier) await saveAsEarlierVersion(scene, toolsSandbox.kind);
                        restore = remove(scene, ...names);
                    };
                    const { status, toolPause } = await run(key.replaceAll("_", "-"), "agent", { work: agentStep(`first_${key}`, "second"), second: agentStep(key) });
                    statuses[key] = toolPause ? `${status}: ${toolPause.tools.map(({ tool }) => tool)}` : status;
                    restore();
                }
                expect(statuses).toEqual({ without_them: "completed", with_an_earlier_grant: "completed", without_deployment_tool: `paused: ${DEPLOYMENT}` });
                for (const key of ["without_them", "with_an_earlier_grant"]) {
                    expect(seen[key].offered.filter(name => THREE.includes(name)), key).toEqual([]);
                    expect(seen[key].offered, `${key}: the rest of the grant stays`).toContain(DEPLOYMENT);
                }
            } finally {
                await stack.stop();
            }
        });
    });
}
