/**
 * A sandboxed session without any folder, end to end: real worker, portal runtime, repository service, the folder provider
 * of the example and the Copilot CLI on PostgreSQL 16, with the model scripted.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { registerActivities } from "../../src/session-proxy.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const bash = (command) => ({ name: "bash", args: { command, description: "Look" } });

describe("a sandboxed session without a folder", () => {
    it("a sub-agent with workspace none works in an empty folder, moves to a clone and back, and its own sub-agent has none either", { timeout: TIMEOUT }, async () => {
        const prompts = {};
        const spawn = (task) => ({ name: "spawn_agent", args: { task, workspace: "none" } });
        const plans = {
            parent: [spawn("RUN child")],
            child: [bash("pwd; ls -A | wc -l; echo made > note.txt")],
            where: [bash("pwd; ls -A")],
            deeper: [{ name: "spawn_agent", args: { task: "RUN grandchild" } }],
            grandchild: [bash("pwd; ls -A | wc -l")],
        };
        const stack = await startScenarioStack(getEnv(), {
            respond: (request, position) => {
                const name = /RUN (\w+)/.exec(String(position.lastUserText ?? ""))?.[1];
                if (request.tools?.length && name) prompts[name] ??= JSON.stringify(request.messages);
                const step = plans[name]?.[position.step];
                return step ? { tools: [step] } : { content: `SAID:${position.toolResults.join("|")}` };
            },
        });
        const seen = new Map();
        const turn = async (sessionId, prompt) => {
            if (prompt) await stack.call("sendMessage", { sessionId, prompt });
            const result = await stack.waitForTurn(sessionId, seen.get(sessionId) ?? 0, 60_000);
            expect(result.failed || result.timedOut, result.error).toBeFalsy();
            seen.set(sessionId, result.maxSeq);
            return result.content;
        };
        const childOf = async (sessionId) => {
            const { rows } = await stack.sqlPool.query(`SELECT session_id FROM "${getEnv().cmsSchema}".sessions WHERE parent_session_id = $1`, [sessionId]);
            expect(rows).toHaveLength(1);
            return rows[0].session_id;
        };
        const move = async (sessionId, workspace) => stack.call("setSessionWorkspace", {
            sessionId, workspace, expectedRevision: (await stack.call("getSessionWorkspace", { sessionId })).revision,
        });
        try {
            const { sessionId: parent } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
            await turn(parent, "RUN parent");
            const child = await childOf(parent);
            expect(await turn(child)).toMatch(/no-folder\\?n0/);
            expect(prompts.child).toContain("This session has no folders.");
            expect(prompts.child).not.toContain("copy what you still need from there to one of your folders");
            expect(prompts.child, "one text, that fits").not.toContain("in your working folder, not in a temporary");
            expect(prompts.parent).not.toContain("This session has no folders.");

            const view = await stack.call("getSessionWorkspace", { sessionId: child });
            expect(view.sandboxProjection ?? view).toMatchObject({ status: "none", workspace: null, defaults: null, lastError: null });

            const clone = await stack.createRepoClone(parent, "app");
            await move(child, clone.workspace);
            expect(await turn(child, "RUN where")).toContain(clone.path);
            await move(child, null);
            const back = await turn(child, "RUN where");
            expect(back).toContain("no-folder");
            expect(back, "the first empty folder is gone").not.toContain("note.txt");

            await turn(child, "RUN deeper");
            expect(await turn(await childOf(child))).toMatch(/no-folder\\?n0/);
        } finally {
            await stack.stop();
        }
    });

    it("a deployment whose folder provider gives no default folder: the session works in an empty folder", { timeout: TIMEOUT }, async () => {
        const stack = await startScenarioStack(getEnv(), {
            respond: (_request, position) => position.step === 0 ? { tools: [bash("pwd; ls -A | wc -l")] } : { content: `SAID:${position.toolResults.join("|")}` },
        });
        const { defaultFolders } = stack.workspaceProvider;
        try {
            stack.workspaceProvider.defaultFolders = async () => null;
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
            await stack.call("sendMessage", { sessionId, prompt: "look" });
            expect((await stack.waitForTurn(sessionId, 0, 60_000)).content).toMatch(/no-folder\\?n0/);
        } finally {
            stack.workspaceProvider.defaultFolders = defaultFolders;
            await stack.stop();
        }
    });

    it("default folders that cannot be read stay an error, and are never taken for no folders", { timeout: TIMEOUT }, async () => {
        const stack = await startScenarioStack(getEnv(), {
            respond: (_request, position) => position.step === 0 ? { tools: [bash("pwd")] } : { content: `SAID:${position.toolResults.join("|")}` },
        });
        const { client, mgmt } = stack.portal.transport;
        const { defaultFolders } = stack.workspaceProvider;
        try {
            // This server does not know the folders, so the first turn looks for them.
            client.config.workspaceProvider = undefined;
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
            stack.workspaceProvider.defaultFolders = async () => { throw new Error("the file server is down"); };
            await stack.call("sendMessage", { sessionId, prompt: "RUN look" });
            await expect.poll(async () => JSON.stringify(await mgmt.getSessionEvents(sessionId, 0, 200)), { timeout: 60_000 })
                .toContain("the file server is down");
            expect(stack.provider.observedAcquires).toHaveLength(0);
        } finally {
            stack.workspaceProvider.defaultFolders = defaultFolders;
            await stack.stop();
        }
    });

    it("the file tools never reach the Worker's own files", { timeout: TIMEOUT }, async () => {
        // The worker of this test runs in packages/sdk.
        const mine = "package.json";
        const paths = [mine, path.resolve(mine), `../${path.basename(process.cwd())}/${mine}`];
        const target = `no-folder-${process.pid}.txt`;
        const calls = [
            { name: "write_artifact", args: { filename: "text.txt", content: "text" } },
            ...paths.map((fromFile) => ({ name: "write_artifact", args: { filename: "stolen.txt", fromFile } })),
            ...[target, path.resolve(target), `../${path.basename(process.cwd())}/${target}`].map((toFile) => ({ name: "read_artifact", args: { filename: "text.txt", toFile } })),
        ];
        const stack = await startScenarioStack(getEnv(), {
            respond: (_request, position) => {
                const now = position.step === 0 ? calls.slice(0, 1) : position.step === 1 ? calls.slice(1) : null;
                return now ? { tools: now.map((call) => (call.name === "read_artifact" ? { ...call, args: { ...call.args, sessionId: current } } : call)) }
                    : { content: `SAID:${JSON.stringify(position.toolResults)}` };
            },
        });
        let current;
        const { client } = stack.portal.transport;
        const owner = stack.auth.principal;
        try {
            const cleared = async () => {
                const { sessionId } = await client.createSession({ model: FIXTURE_QUALIFIED_MODEL, owner, toolsSandbox: DEDICATED, workspaceDefaults: null });
                const { workspace } = await stack.createRepoClone(sessionId, "app");
                const move = async (next) => stack.call("setSessionWorkspace", { sessionId, workspace: next, expectedRevision: (await stack.call("getSessionWorkspace", { sessionId })).revision });
                current = sessionId;
                let after = 0;
                for (const step of ["without a folder", "in the clone"]) {
                    if (after > 0) await move(workspace);
                    await stack.call("sendMessage", { sessionId, prompt: step });
                    after = (await stack.waitForTurn(sessionId, after, 60_000)).maxSeq;
                }
                await move(null);
                return { sessionId, after };
            };
            const withDirectory = async () => ({ after: 0, sessionId: (await client.createSession({
                model: FIXTURE_QUALIFIED_MODEL, owner, toolsSandbox: DEDICATED, workspaceDefaults: null, workingDirectory: process.cwd() })).sessionId });
            for (const make of [cleared, withDirectory]) {
                const { sessionId, after } = await make();
                current = sessionId;
                await stack.call("sendMessage", { sessionId, prompt: "try" });
                const { content } = await stack.waitForTurn(sessionId, after, 60_000);
                const results = JSON.parse(content.slice("SAID:".length));
                expect(results).toHaveLength(calls.length - 1);
                expect(results.filter((result) => !result.includes("This session has no folder")), make.name).toEqual([]);
                expect(fs.existsSync(target)).toBe(false);
            }
        } finally {
            fs.rmSync(target, { force: true });
            await stack.stop();
        }
    });

    it("a provider that gives no folder to this kind of sandbox is asked for it, at the creation and in the turn", { timeout: TIMEOUT }, async () => {
        const stack = await startScenarioStack(getEnv(), {
            respond: (_request, position) => position.step === 0 ? { tools: [bash("pwd")] } : { content: `SAID:${position.toolResults.join("|")}` },
        });
        const { client } = stack.portal.transport;
        const { defaultFolders } = stack.workspaceProvider;
        try {
            let asked = 0;
            stack.workspaceProvider.defaultFolders = (context) => context.target ? (asked++, null) : defaultFolders(context);
            for (const known of [true, false]) {
                if (!known) client.config.workspaceProvider = undefined;
                const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
                asked = 0;
                await stack.call("sendMessage", { sessionId, prompt: "look" });
                expect((await stack.waitForTurn(sessionId, 0, 60_000)).content, `known at the creation: ${known}`).toContain("no-folder");
                expect(asked, "the turn asks once, and only if the creation did not").toBe(known ? 0 : 1);
            }
        } finally {
            client.config.workspaceProvider = stack.workspaceProvider;
            stack.workspaceProvider.defaultFolders = defaultFolders;
            await stack.stop();
        }
    });

    it("a required default folder that cannot be used refuses the session, and names it", { timeout: TIMEOUT }, async () => {
        const stack = await startScenarioStack(getEnv(), { respond: () => ({ content: "ran" }) });
        const { client, mgmt } = stack.portal.transport;
        const { defaultFolders } = stack.workspaceProvider;
        const create = () => stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
        try {
            stack.workspaceProvider.defaultFolders = async (context) => {
                const { home, ...rest } = await defaultFolders(context);
                return { ...rest, home: { ...home, name: "Home", required: true } };
            };
            await expect(create()).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE", message: expect.stringContaining('The required default folder "Home" cannot be used') });
            client.config.workspaceProvider = undefined;
            const { sessionId } = await create();
            await stack.call("sendMessage", { sessionId, prompt: "look" });
            await expect.poll(async () => JSON.stringify(await mgmt.getSessionEvents(sessionId, 0, 200)), { timeout: 60_000 }).toContain('The required default folder \\"Home\\" cannot be used');
            expect(stack.provider.observedAcquires).toHaveLength(0);
        } finally {
            client.config.workspaceProvider = stack.workspaceProvider;
            stack.workspaceProvider.defaultFolders = defaultFolders;
            await stack.stop();
        }
    });

    it("default folders that cannot be read hold a session with a repository too, until it gets all of them", { timeout: TIMEOUT }, async () => {
        const stack = await startScenarioStack(getEnv(), {
            respond: (_request, position) => position.step === 0 ? { tools: [bash("pwd")] } : { content: `SAID:${position.toolResults.join("|")}` },
        });
        const { client, mgmt } = stack.portal.transport;
        const { defaultFolders } = stack.workspaceProvider;
        try {
            client.config.workspaceProvider = undefined;
            const sessionId = randomUUID();
            const clone = await stack.createRepoClone(sessionId, "app");
            await client.createSession({ sessionId, model: FIXTURE_QUALIFIED_MODEL, owner: stack.auth.principal, toolsSandbox: DEDICATED, workspace: clone.workspace });
            let failures = 1;
            stack.workspaceProvider.defaultFolders = async (context) => {
                if (context.target && failures-- > 0) throw new Error("the file server is down");
                return defaultFolders(context);
            };
            await stack.call("sendMessage", { sessionId, prompt: "look" });
            await expect.poll(async () => JSON.stringify(await mgmt.getSessionEvents(sessionId, 0, 200)), { timeout: 30_000 }).toContain("the file server is down");
            expect(stack.provider.observedAcquires).toHaveLength(0);
            const turn = await stack.waitForTurn(sessionId, 0, 90_000);
            expect(turn.content, turn.error).toContain(clone.path);
            expect(stack.provider.observedAcquires[0].folders).toEqual(expect.arrayContaining(["work", "home", "shared"]));
        } finally {
            client.config.workspaceProvider = stack.workspaceProvider;
            stack.workspaceProvider.defaultFolders = defaultFolders;
            await stack.stop();
        }
    });

    it("a parent that is opened again to start a sub-agent has the folders of its turns", { timeout: TIMEOUT }, async () => {
        const stack = await startScenarioStack(getEnv(), { respond: () => ({ content: "done" }) });
        const { client } = stack.portal.transport;
        const { sessionManager, sessionStore, _catalog: catalog } = stack.worker;
        const { defaultFolders } = stack.workspaceProvider;
        const handlers = new Map();
        registerActivities({ registerActivity: (name, handler) => handlers.set(name, handler) }, sessionManager, sessionStore,
            undefined, catalog, undefined, undefined, getEnv().cmsSchema, undefined, [], null, [], []);
        const capture = async (sessionId) => {
            await sessionManager.dropWarmSession(sessionId);
            return handlers.get("captureSpawnToolsV1")({ traceInfo() {}, sessionId }, {
                parentSessionId: sessionId, childConfig: { model: FIXTURE_QUALIFIED_MODEL }, agent: null,
                parentContext: { transcriptEpoch: 0, workspaceRevision: 1, turnIndex: 1 },
            });
        };
        try {
            let answer = () => null;
            // Only the Worker has a home folder, and it cannot be used now.
            stack.workspaceProvider.defaultFolders = async (context) => context.target ? answer()
                : { home: { name: "home", root: "home", folder: "users/not-there", required: true } };
            for (const known of [true, false]) {
                if (!known) client.config.workspaceProvider = undefined;
                const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
                await stack.call("sendMessage", { sessionId, prompt: "look" });
                expect((await stack.waitForTurn(sessionId, 0, 60_000)).content).toBe("done");
                expect(await capture(sessionId), `saved at the creation: ${known}`).toMatchObject({ toolGrant: expect.anything() });
                if (known) continue;
                answer = () => { throw new Error("the file server is down"); };
                await expect(capture(sessionId)).rejects.toThrow(/the file server is down.*No child was created/);
            }
        } finally {
            client.config.workspaceProvider = stack.workspaceProvider;
            stack.workspaceProvider.defaultFolders = defaultFolders;
            await stack.stop();
        }
    });

    /** A session whose Worker asks `answer` for the default folders; `outages` counts the holds, `prompts` has what the model got. */
    async function withAnswer(body) {
        const prompts = [];
        const stack = await startScenarioStack(getEnv(), { respond: (request) => { if (request.tools?.length) prompts.push(JSON.stringify(request.messages)); return { content: "done" }; } });
        const { client, mgmt } = stack.portal.transport;
        const { defaultFolders } = stack.workspaceProvider;
        const down = () => { throw new Error("the file server is down"); };
        try {
            client.config.workspaceProvider = undefined;
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
            const box = { answer: down };
            stack.workspaceProvider.defaultFolders = (context) => context.target ? box.answer(context) : defaultFolders(context);
            const events = (type) => mgmt.getSessionEvents(sessionId, 0, 500).then((all) => all.filter((event) => event.eventType === type));
            const send = (prompt) => stack.call("sendMessage", { sessionId, prompt });
            const reached = (type, count, timeout) => expect.poll(async () => (await events(type)).length, { timeout }).toBe(count);
            await body({ box, down, works: defaultFolders, events, send, reached, prompts });
        } finally {
            client.config.workspaceProvider = stack.workspaceProvider;
            stack.workspaceProvider.defaultFolders = defaultFolders;
            await stack.stop();
        }
    }

    it("a request waits for the default folders however many messages come, and then all of them run", { timeout: TIMEOUT }, async () => {
        await withAnswer(async ({ box, works, events, send, reached, prompts }) => {
            for (let count = 1; count <= 5; count += 1) {
                await send(`message ${count}`);
                await reached("session.workspace_unavailable", count, 20_000);
            }
            expect(await events("assistant.message")).toEqual([]);
            box.answer = works;
            await send("message 6");
            await reached("assistant.message", 1, 30_000);
            for (let count = 1; count <= 6; count += 1) expect(prompts[0]).toContain(`message ${count}`);
        });
    });

    it("a request that is refused for good does not run later with another message", { timeout: TIMEOUT }, async () => {
        await withAnswer(async ({ box, works, events, send, reached, prompts }) => {
            await send("rename the file");
            await reached("session.workspace_unavailable", 1, 20_000);
            box.answer = () => ({ home: { name: "Home", root: "home", folder: "users/alice_dev.local", required: true } });
            await send("and say when it is done");
            await reached("assistant.message", 1, 30_000);
            expect((await events("assistant.message"))[0].data.content).toContain("Sandbox workspace refused");
            box.answer = works;
            await send("list the files");
            await reached("assistant.message", 2, 30_000);
            expect(prompts).toHaveLength(1);
            expect(prompts[0]).toContain("list the files");
            expect(prompts[0]).not.toMatch(/rename the file|say when it is done/);
        });
    });

    it("after the default folders are back, the next outage begins with the short wait again", { timeout: TIMEOUT }, async () => {
        await withAnswer(async ({ box, down, works, send, reached }) => {
            for (const outage of [1, 2]) {
                box.answer = down;
                await send(`during outage ${outage}`);
                await reached("session.workspace_unavailable", outage, 20_000);
                box.answer = works;
                // 30 seconds; the second step of the plan would be 2 minutes.
                await reached("assistant.message", outage, 60_000);
                await reached("session.workspace_available", outage, 5_000);
            }
        });
    });
});
