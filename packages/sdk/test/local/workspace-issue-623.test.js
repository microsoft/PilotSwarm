/**
 * Issue #623 local integration tests on real PostgreSQL 16, real Copilot CLI,
 * real PilotSwarmWorker, and the scripted model:
 *   L1   cold reopen on a second worker with own agents: no new record, no note
 *   L2   cold reopen on a second worker with a skill loaded by path: no new record, no note
 *   L3   person adds an own agent, then removes an own agent: one record and one note each
 *   L4   E.1: session with only a personal agent (no repo items) records its first event and note,
 *        stays quiet on cold reopen, and records removal
 *   L4b  E.1: session with only a path-loaded skill (no repo or personal items, no skips) records
 *        its first event under loaded.skills and first note, then stays quiet on cold reopen
 *   L5   real PostgreSQL getSessionWorkspace with 250 workspace_adopted rows after folder events
 *   L6   noteWorkspaceAdoption catalog lookup failure and pre-write failure do not fabricate or
 *        cache adoption; recovery on the same handle writes exactly one record and one note
 *
 * Run: npx vitest run test/local/workspace-issue-623.test.js
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { deepStrictEqual } from "node:assert";
import { describe, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { scriptTurns, startScriptedModel } from "../helpers/scripted-model.mjs";
import { registerScriptedProvider, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { createManagementClient } from "../helpers/local-workers.js";
import { createFakeWorkspaceProvider } from "../helpers/fake-workspace-provider.mjs";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { createBuiltInWorkspaceProvider, PilotSwarmClient, PilotSwarmWorker } from "../../src/index.ts";

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "issue-623-owner", displayName: "Owner" };

const agentMd = (name) => `---\nname: ${name}\ndescription: The ${name} agent.\ntools: ["read"]\n---\n\nYou are ${name}.\n`;
const skillMd = (name) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\nUse ${name}.\n`;

function writeFile(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function makeFixture({ withRepoAgent = true, withPersonalAgent = true } = {}) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-issue-623-local-")));
    const me = path.join(base, "home", "users", OWNER.subject);
    const repo = path.join(base, "repo", "app");
    fs.mkdirSync(me, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.join(base, "shared"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    if (withRepoAgent) {
        writeFile(path.join(repo, ".github", "agents", "reviewer.agent.md"), agentMd("reviewer"));
    }
    if (withPersonalAgent) {
        writeFile(path.join(me, ".github", "agents", "summarizer.agent.md"), agentMd("summarizer"));
    }
    writeFile(path.join(me, "stash", "custom-skill", "SKILL.md"), skillMd("custom-skill"));

    const roots = ["home", "shared", "repo"].map((name) => ({ name, path: path.join(base, name) }));
    const inner = createBuiltInWorkspaceProvider(roots);
    const adopt = {
        home: { agents: true, skills: true, instructions: true, folder: true },
        repo: { agents: true, skills: true, instructions: true },
    };
    const provider = {
        listRoots: () => inner.listRoots(),
        async ensureAttached(req) {
            const result = await inner.ensureAttached(req);
            return result.ok && adopt[req.workspace.root] ? { ...result, adopt: adopt[req.workspace.root] } : result;
        },
        defaultFolders: (ctx) => ({
            home: { name: "home", root: "home", folder: `users/${ctx.owner?.subject ?? "_anon"}` },
            extra: { shared: { root: "shared" } },
        }),
    };
    return { base, me, repo, provider, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

async function getEvents(env, sessionId, type) {
    const catalog = await createCatalog(env);
    try {
        const all = await catalog.getSessionEvents(sessionId);
        return type ? all.filter((e) => e.eventType === type) : all;
    } finally {
        await catalog.close?.();
    }
}

async function adoptionNotes(env, sessionId) {
    const all = await getEvents(env, sessionId, "system.message");
    return all.filter((e) => e.data?.workspaceAdoption === true).map((e) => String(e.data?.content ?? ""));
}

async function runWorkers(env, provider, respond, fn) {
    const model = await startScriptedModel({ respond });
    const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
    const client = new PilotSwarmClient({
        store: env.store,
        duroxideSchema: env.duroxideSchema,
        cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema,
        modelProvidersPath,
        dehydrateOnIdle: 1800,
    });
    await client.start();
    const startWorker = async (workerNodeId) => {
        const worker = new PilotSwarmWorker({
            store: env.store,
            githubToken: process.env.GITHUB_TOKEN,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: env.sessionStateDir,
            workerNodeId,
            disableManagementAgents: true,
            logLevel: "error",
            modelProvidersPath,
            workspaceProvider: provider,
            nativeSubagents: "sync",
        });
        await worker.start();
        return worker;
    };
    try {
        await fn({ client, model, startWorker, qualifiedModel: FIXTURE_QUALIFIED_MODEL });
    } finally {
        await client.stop();
        await model.close();
    }
}

describe("issue #623: cross-worker workspace adoption and PostgreSQL getSessionWorkspace", () => {
    it("L1 and L3: cold reopen with own agent emits no duplicate; adding and removing an own agent emits one record and one note each", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const fx = makeFixture({ withRepoAgent: true });
        try {
            await runWorkers(env, fx.provider, scriptTurns([
                [{ content: "turn-1" }],
                [{ content: "turn-2" }],
                [{ content: "turn-3" }],
                [{ content: "turn-4" }],
            ]), async ({ client, startWorker, qualifiedModel }) => {
                const sessionId = randomUUID();

                const workerA = await startWorker("i623-worker-a");
                try {
                    const session = await client.createSession({
                        sessionId,
                        model: qualifiedModel,
                        owner: OWNER,
                        workspace: { root: "repo", folder: "app" },
                    });
                    assertEqual(await session.sendAndWait("i623 l1 turn 1", TIMEOUT), "turn-1");
                } finally {
                    await workerA.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 1, "turn 1 records initial adoption");
                assertEqual((await adoptionNotes(env, sessionId)).length, 1, "turn 1 records initial note");

                const workerB = await startWorker("i623-worker-b");
                try {
                    const session = await client.resumeSession(sessionId);
                    assertEqual(await session.sendAndWait("i623 l1 turn 2", TIMEOUT), "turn-2");
                } finally {
                    await workerB.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 1, "cold reopen writes no duplicate adopted event");
                assertEqual((await adoptionNotes(env, sessionId)).length, 1, "cold reopen writes no duplicate note");

                writeFile(path.join(fx.me, ".github", "agents", "helper.agent.md"), agentMd("helper"));
                const workerC = await startWorker("i623-worker-c");
                try {
                    const session = await client.resumeSession(sessionId);
                    assertEqual(await session.sendAndWait("i623 l3 add helper", TIMEOUT), "turn-3");
                } finally {
                    await workerC.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 2, "adding helper writes one new event");
                const notesAfterAdd = await adoptionNotes(env, sessionId);
                assertEqual(notesAfterAdd.length, 2, "adding helper writes one new note");
                assertEqual(notesAfterAdd[1], "Your own agents changed: added helper, removed none.");

                fs.rmSync(path.join(fx.me, ".github", "agents", "summarizer.agent.md"));
                const workerD = await startWorker("i623-worker-d");
                try {
                    const session = await client.resumeSession(sessionId);
                    assertEqual(await session.sendAndWait("i623 l3 remove summarizer", TIMEOUT), "turn-4");
                } finally {
                    await workerD.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 3, "removing summarizer writes one new event");
                const notesAfterRemove = await adoptionNotes(env, sessionId);
                assertEqual(notesAfterRemove.length, 3, "removing summarizer writes one new note");
                assertEqual(notesAfterRemove[2], "Your own agents changed: added none, removed summarizer.");
            });
        } finally {
            fx.cleanup();
        }
    });

    it("L2: cold reopen on a second worker with a skill loaded by path writes no new record and no note", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const fx = makeFixture({ withRepoAgent: true });
        try {
            await runWorkers(env, fx.provider, scriptTurns([
                [
                    { tools: [{ name: "load_skill", args: { path: path.join(fx.me, "stash", "custom-skill", "SKILL.md") } }] },
                    { content: "loaded" },
                ],
                [{ content: "applied" }],
                [{ content: "reopened" }],
            ]), async ({ client, startWorker, qualifiedModel }) => {
                const sessionId = randomUUID();

                const workerA = await startWorker("i623-l2-a");
                try {
                    const session = await client.createSession({
                        sessionId,
                        model: qualifiedModel,
                        owner: OWNER,
                        workspace: { root: "repo", folder: "app" },
                    });
                    assertEqual(await session.sendAndWait("i623 l2 load skill", TIMEOUT), "loaded");
                    assertEqual(await session.sendAndWait("i623 l2 apply skill", TIMEOUT), "applied");
                } finally {
                    await workerA.stop();
                }

                const eventsBeforeReopen = (await getEvents(env, sessionId, "session.workspace_adopted")).length;
                const notesBeforeReopen = (await adoptionNotes(env, sessionId)).length;
                assertEqual(eventsBeforeReopen, 2, "initial adoption plus loaded-skill adoption");
                assertEqual(notesBeforeReopen, 2, "initial note plus loaded-skill note");

                const workerB = await startWorker("i623-l2-b");
                try {
                    const session = await client.resumeSession(sessionId);
                    assertEqual(await session.sendAndWait("i623 l2 cold reopen", TIMEOUT), "reopened");
                } finally {
                    await workerB.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, eventsBeforeReopen, "cold reopen writes no duplicate adopted event for loaded skill");
                assertEqual((await adoptionNotes(env, sessionId)).length, notesBeforeReopen, "cold reopen writes no duplicate note for loaded skill");
            });
        } finally {
            fx.cleanup();
        }
    });

    it("L4 (E.1): session with only a personal agent records its first event and note, stays quiet on reopen, and notes removal", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const fx = makeFixture({ withRepoAgent: false, withPersonalAgent: true });
        try {
            await runWorkers(env, fx.provider, scriptTurns([
                [{ content: "home-1" }],
                [{ content: "home-2" }],
                [{ content: "home-3" }],
            ]), async ({ client, startWorker, qualifiedModel }) => {
                const sessionId = randomUUID();

                const workerA = await startWorker("i623-l4-a");
                try {
                    const session = await client.createSession({
                        sessionId,
                        model: qualifiedModel,
                        owner: OWNER,
                    });
                    assertEqual(await session.sendAndWait("i623 l4 turn 1", TIMEOUT), "home-1");
                } finally {
                    await workerA.stop();
                }

                const adoptedAfter1 = await getEvents(env, sessionId, "session.workspace_adopted");
                const notesAfter1 = await adoptionNotes(env, sessionId);
                assertEqual(adoptedAfter1.length, 1, "personal-only session records its first workspace_adopted event");
                deepStrictEqual(adoptedAfter1[0].data.personal, { agents: ["summarizer"], skills: [] });
                assertEqual(notesAfter1.length, 1, "personal-only session records its first adoption note");
                assertEqual(notesAfter1[0], "Your own agents available through the task tool: summarizer.");

                const workerB = await startWorker("i623-l4-b");
                try {
                    const session = await client.resumeSession(sessionId);
                    assertEqual(await session.sendAndWait("i623 l4 turn 2", TIMEOUT), "home-2");
                } finally {
                    await workerB.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 1, "cold reopen writes no duplicate event");
                assertEqual((await adoptionNotes(env, sessionId)).length, 1, "cold reopen writes no duplicate note");

                fs.rmSync(path.join(fx.me, ".github", "agents", "summarizer.agent.md"));
                const workerC = await startWorker("i623-l4-c");
                try {
                    const session = await client.resumeSession(sessionId);
                    assertEqual(await session.sendAndWait("i623 l4 turn 3", TIMEOUT), "home-3");
                } finally {
                    await workerC.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 2, "removing only personal agent writes one event");
                const notesAfter3 = await adoptionNotes(env, sessionId);
                assertEqual(notesAfter3.length, 2, "removing only personal agent writes one note");
                assertEqual(notesAfter3[1], "Your own agents changed: added none, removed summarizer.");
            });
        } finally {
            fx.cleanup();
        }
    });

    it("L4b (E.1): session with only a path-loaded skill records its first event and note, then stays quiet on cold reopen", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const fx = makeFixture({ withRepoAgent: false, withPersonalAgent: false });
        try {
            await runWorkers(env, fx.provider, scriptTurns([
                [
                    { tools: [{ name: "load_skill", args: { path: path.join(fx.me, "stash", "custom-skill", "SKILL.md") } }] },
                    { content: "loaded-only" },
                ],
                [{ content: "applied-only" }],
                [{ content: "reopened-only" }],
            ]), async ({ client, startWorker, qualifiedModel }) => {
                const sessionId = randomUUID();

                const workerA = await startWorker("i623-l4b-a");
                try {
                    const session = await client.createSession({
                        sessionId,
                        model: qualifiedModel,
                        owner: OWNER,
                        workspace: { root: "repo", folder: "app" },
                    });
                    assertEqual(await session.sendAndWait("i623 l4b load skill", TIMEOUT), "loaded-only");
                    assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 0, "before loaded skill applies, nothing adopted");
                    assertEqual(await session.sendAndWait("i623 l4b apply skill", TIMEOUT), "applied-only");
                } finally {
                    await workerA.stop();
                }

                const adoptedAfterApply = await getEvents(env, sessionId, "session.workspace_adopted");
                const notesAfterApply = await adoptionNotes(env, sessionId);
                assertEqual(adoptedAfterApply.length, 1, "loaded-only session records its first workspace_adopted event");
                deepStrictEqual(adoptedAfterApply[0].data.agents, []);
                deepStrictEqual(adoptedAfterApply[0].data.skills, []);
                deepStrictEqual(adoptedAfterApply[0].data.skipped, []);
                deepStrictEqual(adoptedAfterApply[0].data.loaded, { agents: [], skills: ["custom-skill"] });
                assertEqual(notesAfterApply.length, 1, "loaded-only session records its first adoption note");
                assertEqual(notesAfterApply[0], "Loaded skills available: custom-skill.");

                const workerB = await startWorker("i623-l4b-b");
                try {
                    const session = await client.resumeSession(sessionId);
                    assertEqual(await session.sendAndWait("i623 l4b cold reopen", TIMEOUT), "reopened-only");
                } finally {
                    await workerB.stop();
                }

                assertEqual((await getEvents(env, sessionId, "session.workspace_adopted")).length, 1, "cold reopen writes no duplicate event");
                assertEqual((await adoptionNotes(env, sessionId)).length, 1, "cold reopen writes no duplicate note");
            });
        } finally {
            fx.cleanup();
        }
    });

    it("L5: real PostgreSQL 16 getSessionWorkspace preserves folders after 250 persisted workspace_adopted rows", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const mgmt = await createManagementClient(env);
        const sessionId = randomUUID();
        const W = { schema: 1, root: "repo", folder: "app" };
        const DEFAULTS = { workingFolder: null, extra: [{ name: "home", root: "home", folder: "users/u", home: true }] };
        try {
            await catalog.createSession(sessionId, FIXTURE_QUALIFIED_MODEL);
            await catalog.recordEvents(sessionId, [
                { eventType: "session.workspace_changed", data: { workspace: W, revision: 1, path: null, source: "create" } },
                { eventType: "session.workspace_opened", data: { revision: 1, path: "/ws/repo/app" } },
                { eventType: "session.workspace_defaults", data: DEFAULTS },
                { eventType: "session.turn_started", data: {} },
                ...Array.from({ length: 250 }, () => ({
                    eventType: "session.workspace_adopted",
                    data: { revision: 1, agents: ["reviewer"], skills: [], skipped: [], personal: { agents: ["summarizer"], skills: [] } },
                })),
            ]);
            const view = await mgmt.getSessionWorkspace(sessionId);
            deepStrictEqual(view.workspace, W);
            assertEqual(view.path, "/ws/repo/app");
            assertEqual(view.revision, 1);
            assertEqual(view.turnRevision, 1);
            assertEqual(view.status, "ready");
            deepStrictEqual(view.defaults, DEFAULTS);
        } finally {
            await mgmt.stop();
            await catalog.close?.();
        }
    });

    it("L6: adoption lookup failure and pre-write failure never fabricate or cache adoption, and recover cleanly on the next turn", { timeout: TIMEOUT }, async () => {
        const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-issue-623-l6-")));
        const appDir = path.join(rootDir, "app");
        fs.mkdirSync(appDir, { recursive: true });
        try {
            const provider = createFakeWorkspaceProvider({ roots: [{ name: "r", path: rootDir }] });
            const report = { agents: ["reviewer"], skills: [], skipped: [], personal: { agents: ["summarizer"], skills: [] } };
            const wsInput = { config: { workspace: { schema: 1, root: "r", folder: "app" } }, workspaceRevision: 1 };

            // Part A: failed latest-event lookup on an unchanged cold reopen must not write a false
            // initial event/note or cache recordedAdoption; when the lookup recovers, reopen stays silent.
            let recordedA = undefined;
            let lookupShouldFail = true;
            const promptsA = [];
            const hA = makeRunTurnHarness({
                workspaceProvider: provider,
                sessionExtras: {
                    getWorkspaceState: () => ({ workspace: wsInput.config.workspace, adoption: report }),
                    getRecordedAdoption: () => recordedA,
                    setRecordedAdoption: (val) => { recordedA = val; },
                    runTurn: vi.fn(async (prompt) => { promptsA.push(prompt); return { type: "completed", content: "ok", events: [] }; }),
                },
                catalogExtras: {
                    getSessionEventsBefore: vi.fn(async (_id, _before, _limit, types) => {
                        if (Array.isArray(types) && types.includes("session.workspace_adopted")) {
                            if (lookupShouldFail) throw new Error("transient catalog read failure");
                            return [{ seq: 1, eventType: "session.workspace_adopted", data: { revision: 1, ...report } }];
                        }
                        return [];
                    }),
                },
            });

            await hA.runTurn("s-l6-a", { ...wsInput, prompt: "cold turn with failed read", turnIndex: 1 });
            assertEqual(hA.recordedEvents.filter((e) => e.eventType === "session.workspace_adopted").length, 0, "failed lookup must not write a false adoption event");
            assertEqual(hA.recordedEvents.filter((e) => e.eventType === "system.message" && e.data?.workspaceAdoption).length, 0, "failed lookup must not write a false adoption note");
            assertEqual(recordedA, undefined, "failed lookup must leave recordedAdoption undefined");
            assert(!/available through the task tool|changed:/i.test(promptsA[0] ?? ""), `failed lookup must not inject note into prompt: ${promptsA[0]}`);

            lookupShouldFail = false;
            await hA.runTurn("s-l6-a", { ...wsInput, prompt: "cold turn after read recovers", turnIndex: 2 });
            assertEqual(hA.recordedEvents.filter((e) => e.eventType === "session.workspace_adopted").length, 0, "recovered lookup matches stored event: still 0 writes");
            assertEqual(hA.recordedEvents.filter((e) => e.eventType === "system.message" && e.data?.workspaceAdoption).length, 0, "recovered lookup matches stored event: still 0 notes");
            deepStrictEqual(recordedA, report);

            // Part B: definite pre-write failure on first adoption must not cache or emit a note;
            // the next turn on the same warm handle retries and writes exactly one record and one note.
            let recordedB = undefined;
            let writeShouldFail = true;
            const promptsB = [];
            const persistedB = [];
            const hB = makeRunTurnHarness({
                workspaceProvider: provider,
                sessionExtras: {
                    getWorkspaceState: () => ({ workspace: wsInput.config.workspace, adoption: report }),
                    getRecordedAdoption: () => recordedB,
                    setRecordedAdoption: (val) => { recordedB = val; },
                    runTurn: vi.fn(async (prompt) => { promptsB.push(prompt); return { type: "completed", content: "ok", events: [] }; }),
                },
                catalogExtras: {
                    getSessionEventsBefore: vi.fn(async () => []),
                    recordEvents: vi.fn(async (_id, evs) => {
                        if (writeShouldFail && evs.some((e) => e.eventType === "session.workspace_adopted")) {
                            throw new Error("definite pre-write catalog failure");
                        }
                        persistedB.push(...evs);
                    }),
                },
            });

            await hB.runTurn("s-l6-b", { ...wsInput, prompt: "first turn with failed write", turnIndex: 0 });
            assertEqual(persistedB.filter((e) => e.eventType === "session.workspace_adopted").length, 0, "failed write persisted no adoption event");
            assertEqual(persistedB.filter((e) => e.eventType === "system.message" && e.data?.workspaceAdoption).length, 0, "failed write must not emit an unbacked adoption note");
            assertEqual(recordedB, undefined, "failed write must not advance handle cache");
            assert(!/available through the task tool|changed:/i.test(promptsB[0] ?? ""), `failed write must not inject unbacked note: ${promptsB[0]}`);

            writeShouldFail = false;
            await hB.runTurn("s-l6-b", { ...wsInput, prompt: "second turn after write recovers", turnIndex: 1 });
            assertEqual(persistedB.filter((e) => e.eventType === "session.workspace_adopted").length, 1, "recovery turn writes exactly one adoption event");
            const notesB = persistedB.filter((e) => e.eventType === "system.message" && e.data?.workspaceAdoption);
            assertEqual(notesB.length, 1, "recovery turn writes exactly one adoption note");
            assert(String(notesB[0].data.content).includes("reviewer") && String(notesB[0].data.content).includes("summarizer"), `recovery note names adopted agents: ${notesB[0].data.content}`);
            deepStrictEqual(recordedB, report);

            await hB.runTurn("s-l6-b", { ...wsInput, prompt: "third turn steady state", turnIndex: 2 });
            assertEqual(persistedB.filter((e) => e.eventType === "session.workspace_adopted").length, 1, "steady-state turn writes no duplicate event");
            assertEqual(persistedB.filter((e) => e.eventType === "system.message" && e.data?.workspaceAdoption).length, 1, "steady-state turn writes no duplicate note");
        } finally {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });
});
