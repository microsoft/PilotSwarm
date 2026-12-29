/**
 * A stopped sandbox takes a new revision of its profile, and the session goes on: PostgreSQL 16, the real Copilot CLI and a
 * scripted model. As the provider contract asks, the provider refuses a tool list that is not that of the image that runs.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
    CatalogToolsSandboxManagementStore,
    ModelProviderRegistry,
    SessionManager,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    canonicalizeJsonRfc8785,
} from "../../dist/index.js";
import { resolveToolsSandboxSessionOpenCapabilities } from "../../dist/worker.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { ToolsSandboxCleanupProcessor } from "../../dist/tools-sandbox-cleanup.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { STANDARD_LINUX_BUILTIN_FIXTURES, computeFixtureFamiliesDigest } from "../helpers/tools-sandbox-builtin-fixtures.mjs";

const MODEL = "gpt-5.6-terra";
const OWNER = { provider: "aad", subject: "new-revision-owner", displayName: "Ana" };
const PRINCIPAL = { provider: OWNER.provider, subject: OWNER.subject, role: "user" };
const getEnv = useSuiteEnv(import.meta.url);
const builtIn = (name, changes = {}) => ({ ...STANDARD_LINUX_BUILTIN_FIXTURES.find((tool) => tool.name === name), ...changes });
const image = (tools, profile = {}) => ({ tools, profile });
const R1 = image([builtIn("bash"), builtIn("view")]);
const toolOf = (body, name) => body.tools.map((tool) => tool.function ?? tool).find((tool) => tool.name === name);
const systemOf = (body) => JSON.stringify(body.messages.filter(({ role }) => role === "system"));
const seenByModel = (body) => JSON.stringify(body.messages);

/** One session with a sandbox. `images`: what each revision has. `state.listed`: the current one. */
async function withSession(sdkVersion, run, kind = "dedicated") {
    const env = getEnv();
    const catalog = await createCatalog(env);
    const home = mkdtempSync(join(tmpdir(), "ps-new-revision-"));
    const workDir = join(home, "work");
    mkdirSync(workDir);
    const id = randomUUID().slice(0, 8);
    const providerId = `image-${id}`;
    const images = { r1: R1 };
    const state = { listed: "r1" };
    const invoked = [], refusedLists = [], channels = new Map(), started = new Map();
    const refuse = (code, message) => { throw new ToolsSandboxProviderError({ code, retryable: false, message }); };
    const provider = {
        id: providerId,
        listProfiles: async () => [{ profileId: "p", revision: state.listed, label: "P", accessSummary: "Workspace only", modes: ["dedicated", "shared"],
            available: true, programs: ["git"], supportsBackground: false, ...images[state.listed].profile }],
        getExecutorCapabilities: async ({ profileRevision, allocationId, toolFamily }) => {
            await state.beforeAnswer?.({ profileRevision, allocationId, toolFamily });
            const { tools } = images[started.get(allocationId) ?? profileRevision];
            return { tools: tools.map(({ name }) => name), ...(toolFamily ? { builtInTools: tools } : {}), builtInToolsDigest: computeFixtureFamiliesDigest(tools, []),
                sandboxOs: "linux", mcpServers: [], supportsScripts: false };
        },
        async acquire({ binding: { allocationId, profileRevision }, member, catalog: list, intent, workspace }) {
            if (!started.has(allocationId) && profileRevision !== state.listed) refuse("PROFILE_UNAVAILABLE", `${profileRevision} is retired`);
            const channel = `${allocationId}:${member.lifetimeId}:${member.role}`;
            const open = channels.get(channel);
            if (intent === "invoke") {
                const wrong = list.tools.filter((tool) => {
                    const own = images[profileRevision].tools.find(({ name }) => name === tool.name);
                    return !own || canonicalizeJsonRfc8785(own.inputSchema) !== canonicalizeJsonRfc8785(tool.inputSchema);
                }).map(({ name }) => name);
                const busy = open && open.digest !== list.digest && member.leaseEpoch <= open.epoch;
                if (wrong.length || busy) {
                    refusedLists.push({ profileRevision, wrong });
                    refuse("CATALOG_MISMATCH", `wrong list: ${wrong}`);
                }
                channels.set(channel, { digest: list.digest, epoch: member.leaseEpoch });
                started.set(allocationId, profileRevision);
            }
            return {
                kind: "managed", startId: `start-${allocationId}`, workspaceRevision: workspace?.revision ?? null,
                catalogDigest: intent === "invoke" ? list.digest : open?.digest ?? null,
                sandbox: {
                    invoke: async (call) => {
                        invoked.push([profileRevision, call.name]);
                        return { callId: call.callId, ref: call.ref, result: `${call.name} ran in ${profileRevision}`, exitCode: 0, jobTreeState: "exited" };
                    },
                    lookup: async () => ({ status: "notStarted" }), cancel: async () => {}, readOutput: async () => new Uint8Array(),
                },
            };
        },
        releaseSession: async () => {}, stop: async ({ binding }) => { started.delete(binding.allocationId); }, release: async () => {},
    };

    const requests = [];
    let turn = {};
    const model = await createNativeCopilotProvider(async (body) => {
        requests.push(body);
        const { calls = [], whenModelAnswers } = turn;
        turn = {};
        await whenModelAnswers?.();
        return calls.length ? { tools: calls.map((name) => ({ name, args: { command: "true", description: "d", path: "note.txt", pattern: "x" } })) } : { content: "OK" };
    });
    const workspace = { workspaceRef: `ws-${id}`, revision: "w1", workingDirectory: { folder: "work", relativePath: "" },
        folders: [{ name: "work", sourceRef: `src-${id}`, checkoutRef: `chk-${id}`, readOnly: false, required: true }] };
    const attached = { ok: true, path: workDir, strictNoFollow: true, repo: { strictNoFollow: true, instructionText: [] }, homeIsWorkingFolder: false };
    const workspaceProvider = {
        roots: async () => [{ name: "work", path: workDir }], listRoots: async () => [{ name: "work", path: workDir }],
        retainForSandbox: async () => ({ ok: true, workspaceRef: workspace.workspaceRef, revision: "w1" }), releaseSandbox: async () => ({ ok: true, released: true }),
        describeForSandbox: async () => ({ ok: true, workspace, workingFolderName: "work",
            folderSpecs: [{ ...workspace.folders[0], root: "work", folder: "", isWorking: true }] }),
        ensureAttached: async () => attached, attach: async () => attached, release: async () => {},
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const manager = new SessionManager(undefined, null, { turnTimeoutMs: 30_000,
        modelProviders: new ModelProviderRegistry({ providers: [{ id: "fixture", type: "openai", baseUrl: model.baseUrl, apiKey: "synthetic", models: [MODEL] }] }) }, join(home, "state"));
    manager.setSessionCatalog(catalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({}), deleteFact: async () => ({}) });
    manager.setToolsSandboxRuntime({
        providers: providers.asReadOnlyView(), authority: createCmsToolsSandboxAuthorityStore(catalog), journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId: `worker-${id}`, describeWorkspace: async () => workspace,
        resolveSessionOpenCapabilities: (_sessionId, binding, options) => resolveToolsSandboxSessionOpenCapabilities(provider, binding, options),
    });
    manager.setWorkspaceProvider(workspaceProvider);
    const activities = new Map();
    registerActivities({ registerActivity: (name, run) => activities.set(name, run) }, manager, null, undefined,
        Object.create(catalog, { providers: { value: undefined } }), undefined, env.store, env.cmsSchema,
        { duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema, workspaceProvider });

    const management = new ToolsSandboxManagementService({ store: new CatalogToolsSandboxManagementStore(catalog), providerRegistry: providers.asReadOnlyView() });
    const cleanup = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => [providerId] });
    const resolvedToolsSandboxProfile = await management.resolveProfileForCreate?.({ profileId: "p", providerId }).catch(() => null)
        ?? { providerId, profileId: "p", profileRevision: "r1" };
    const newSession = async (toolsSandbox) => {
        const sessionId = randomUUID();
        await catalog.createSession(sessionId, { owner: OWNER, toolsSandbox, ...(toolsSandbox.kind === "dedicated" ? { resolvedToolsSandboxProfile } : {}) });
        return sessionId;
    };
    let sessionId, sandboxId;
    if (kind === "shared") {
        const { sandbox } = await catalog.reserveSharedToolsSandbox({ requestKey: id, owner: OWNER, name: `sb-${id}`, inputHash: id, providerId, profileId: "p", profileRevision: "r1" });
        ({ sandboxId } = await catalog.completeSharedToolsSandboxRetention({ sandboxId: sandbox.sandboxId, workspaceRef: workspace.workspaceRef, workspaceRevision: "w1" }));
        sessionId = await newSession({ kind, sandboxId });
    } else {
        sessionId = await newSession({ kind, profileId: "p" });
        ({ sandboxId } = await catalog.requireSessionSandboxBinding(sessionId));
    }
    let turnIndex = 0;
    const runTurn = async (next = {}, session = sessionId) => {
        turn = next;
        const first = requests.length;
        const result = await activities.get("runTurnV6")({ traceInfo() {}, isCancelled: () => false }, { sessionId: session, prompt: "go", turnIndex: turnIndex++,
            config: { model: `fixture:${MODEL}`, copilotSdkVersion: sdkVersion } });
        return { result, requests: requests.slice(first) };
    };
    const stop = async () => {
        const { version } = await catalog.getToolsSandbox(sandboxId);
        await management.stopToolsSandboxCompute(PRINCIPAL, { sandboxId, version });
        await cleanup.drain();
        expect((await catalog.getToolsSandbox(sandboxId)).computeState).toBe("stopped");
    };
    const publish = (revision, tools, profile) => { images[revision] = image(tools, profile); state.listed = revision; };
    try {
        await run({ runTurn, stop, cleanup, publish, images, state, refuse, invoked, refusedLists, newSession, sandboxId,
            calls: async () => (await catalog.pool.query(`SELECT tool_name, execution_class, pinned_context FROM "${env.cmsSchema}".managed_tool_calls ORDER BY created_at`)).rows,
            sandbox: () => catalog.getToolsSandbox(sandboxId), events: () => catalog.getSessionEvents(sessionId) });
    } finally {
        await manager.shutdown();
        await model.close();
        await catalog.close();
        rmSync(home, { recursive: true, force: true });
    }
}

describe.each(["v1", "v2"])("a new revision of a stopped sandbox (SDK %s, PG16)", { timeout: 120_000 }, (sdkVersion) => {
    it("the session goes on with the tools, texts and notes of the new revision", async () => {
        await withSession(sdkVersion, async ({ runTurn, stop, publish, invoked, refusedLists, sandbox, events }) => {
            const first = await runTurn({ calls: ["bash"] });
            expect(first.result.type).toBe("completed");
            expect(toolOf(first.requests[0], "glob")).toBeUndefined();

            // A running sandbox keeps its version. The new one has one more tool, one other text, one more program, and no `view`.
            publish("r2", [builtIn("bash", { description: "Bash 6" }), builtIn("glob")], { programs: ["git", "gh"], supportsBackground: true, agentInstructions: "gh is installed" });
            expect((await runTurn({ calls: ["view"] })).result.type).toBe("completed");
            expect(invoked).toEqual([["r1", "bash"], ["r1", "view"]]);
            await stop();

            const { result, requests } = await runTurn({ calls: ["glob"] });
            expect(result.type).toBe("completed");
            expect(toolOf(requests[0], "bash").description).toBe("Bash 6");
            expect([toolOf(requests[0], "glob")?.name, toolOf(requests[0], "view")]).toEqual(["glob", undefined]);
            expect(systemOf(requests[0])).toContain("gh is installed");
            expect(invoked.at(-1)).toEqual(["r2", "glob"]);
            expect(seenByModel(requests.at(-1))).toContain("It now runs a new version of its profile, so its tools and programs can differ. These tools are gone: view.");
            expect(await sandbox()).toMatchObject({ profileRevision: "r2", profileSnapshot: { revision: "r2", tools: ["bash", "glob"], programs: ["gh", "git"], supportsBackground: true } });
            expect((await events()).filter(({ eventType }) => eventType === "tools_sandbox.profile_repinned").map(({ data }) => [data.profileId, data.previousRevision, data.newRevision]))
                .toEqual([["p", "r1", "r2"]]);

            // The next turn has the same tools, and says nothing about a new version any more.
            const next = await runTurn({ calls: ["bash"] });
            expect(next.requests[0].tools).toEqual(requests[0].tools);
            expect(invoked.at(-1)).toEqual(["r2", "bash"]);
            expect(refusedLists).toEqual([]);
        });
    });

    it("a revision that comes between the opening of the session and the start: the call runs with the new tool list", async () => {
        await withSession(sdkVersion, async ({ runTurn, stop, publish, invoked, refusedLists }) => {
            await runTurn({ calls: ["bash"] });
            await stop();
            publish("r2", [builtIn("bash"), builtIn("view")]);
            const { requests } = await runTurn({ calls: ["bash", "view", "bash"], whenModelAnswers: () => publish("r3", [builtIn("bash", { description: "Bash 6" }), builtIn("glob")]) });
            // `view` is gone in r3. The other two calls run, also those at the same time.
            expect(invoked.slice(1)).toEqual([["r3", "bash"], ["r3", "bash"]]);
            expect(seenByModel(requests.at(-1))).toContain('the tool \\"view\\" is gone or takes other input there');
            const next = await runTurn({ calls: ["glob"] });
            expect(toolOf(next.requests[0], "glob").name).toBe("glob");
            expect(invoked.at(-1)).toEqual(["r3", "glob"]);
            expect(refusedLists).toEqual([]);
        });
    });

    it("a reader becomes a writer under the same new revision during a turn: the call takes the checkout", async () => {
        await withSession(sdkVersion, async ({ runTurn, stop, publish, invoked, refusedLists, calls }) => {
            await runTurn({ calls: ["view"] });
            await stop();
            publish("r2", [builtIn("bash"), builtIn("view"), builtIn("glob")]);
            await runTurn({ calls: ["view"], whenModelAnswers: () => publish("r2", [builtIn("bash"), builtIn("view", { executionClass: "write" }), builtIn("glob")]) });
            await runTurn({ calls: ["view"] });
            expect(invoked).toEqual([["r1", "view"], ["r2", "view"], ["r2", "view"]]);
            const [first, changed, next] = await calls();
            expect([first, changed, next].map((call) => [call.execution_class, call.pinned_context.checkoutRefs.length])).toEqual([["read", 0], ["write", 1], ["write", 1]]);
            // Both pins are those of what ran, so a Worker that restarts can try a call again that never started.
            expect(changed.pinned_context).toEqual(next.pinned_context);
            expect(changed.pinned_context.effectiveGrantsHash).not.toBe(first.pinned_context.effectiveGrantsHash);
            expect(refusedLists).toEqual([]);
        });
    });

    it.each([false, true])("the new revision is gone before its tools are read: nothing stays half started (retryable: %s)", async (retryable) => {
        await withSession(sdkVersion, async ({ runTurn, stop, cleanup, publish, state, invoked, sandbox }) => {
            await runTurn({ calls: ["bash"] });
            await stop();
            await runTurn({ calls: ["bash"], whenModelAnswers: () => {
                publish("r2", [builtIn("bash"), builtIn("glob")]);
                state.beforeAnswer = ({ allocationId }) => {
                    if (!allocationId) return;
                    publish("r3", [builtIn("bash", { description: "Bash 6" })]);
                    state.beforeAnswer = null;
                    throw new ToolsSandboxProviderError({ code: retryable ? "PROVIDER_UNAVAILABLE" : "PROFILE_UNAVAILABLE", retryable, message: "r2 is retired" });
                };
            } });
            expect(state.beforeAnswer).toBeNull();
            expect((await sandbox()).computeState).toBe("stopping");
            await cleanup.drain();
            expect(await sandbox()).toMatchObject({ computeState: "stopped", allocationId: null });
            const { requests } = await runTurn({ calls: ["bash"] });
            expect(toolOf(requests[0], "bash").description).toBe("Bash 6");
            expect(invoked).toEqual([["r1", "bash"], ["r3", "bash"]]);
        });
    });

    it("another session of a Shared sandbox starts the new revision during a turn: the turn goes on", async () => {
        await withSession(sdkVersion, async ({ runTurn, stop, publish, invoked, refusedLists, newSession, sandboxId }) => {
            const other = await newSession({ kind: "shared", sandboxId });
            await runTurn({ calls: ["bash"] });
            await stop();
            let starter;
            const { requests } = await runTurn({ calls: ["bash", "bash"], whenModelAnswers: async () => {
                publish("r2", [builtIn("bash", { description: "Bash 6" }), builtIn("glob")]);
                starter = await runTurn({ calls: ["glob"] }, other);
                expect(starter.result.type).toBe("completed");
            } });
            // Only the session that starts the sandbox is told what is new. The other one is told that it restarted.
            expect(seenByModel(starter.requests.at(-1))).toContain("These tools are gone: view.");
            expect(seenByModel(requests.at(-1))).toContain("Sandbox compute restarted");
            expect(seenByModel(requests.at(-1))).not.toContain("These tools are gone");
            expect(toolOf(requests[0], "bash").description).not.toBe("Bash 6");
            expect((await runTurn({ calls: ["glob"] })).result.type).toBe("completed");
            expect(invoked.slice(1)).toEqual([["r2", "glob"], ["r2", "bash"], ["r2", "bash"], ["r2", "glob"]]);
            expect(refusedLists).toEqual([]);
        }, "shared");
    });

    it("a changed text for people needs no new revision: a running sandbox goes on, and a stopped one starts", async () => {
        const texts = (word) => ({ whenToChoose: `${word}: for builds.`, whatToExpect: [`${word}: your folders stay.`] });
        await withSession(sdkVersion, async ({ runTurn, stop, publish, invoked, sandbox }) => {
            publish("r1", R1.tools, texts("Before"));
            await runTurn({ calls: ["bash"] });
            const running = await sandbox();
            publish("r1", R1.tools, texts("After"));
            const { result, requests } = await runTurn({ calls: ["bash"] });
            expect(result.type).toBe("completed");
            expect(JSON.stringify(requests)).not.toMatch(/for builds\.|your folders stay\./);
            const same = ({ allocationId, profileRevision, profileSnapshot }) => ({ allocationId, profileRevision, profileSnapshot });
            expect(same(await sandbox())).toEqual(same(running));

            await stop();
            publish("r1", R1.tools, texts("Later"));
            expect((await runTurn({ calls: ["bash"] })).result.type).toBe("completed");
            const next = await sandbox();
            expect(next.allocationId).not.toBe(running.allocationId);
            expect([next.profileRevision, next.profileSnapshot]).toEqual(["r1", running.profileSnapshot]);
            expect(JSON.stringify(next.profileSnapshot)).not.toMatch(/builds|folders stay/);
            expect(invoked).toEqual([["r1", "bash"], ["r1", "bash"], ["r1", "bash"]]);
        });
    });

    it("other walls refuse under the same revision too, and they can come back", async () => {
        await withSession(sdkVersion, async ({ runTurn, stop, publish, invoked }) => {
            await runTurn({ calls: ["bash"] });
            await stop();
            publish("r1", R1.tools, { accessSummary: "Open network" });
            expect((await runTurn({ calls: ["bash"] })).result.message).toMatch(/cannot take over \(declared isolation changed/);
            publish("r1", R1.tools);
            await runTurn({ calls: ["bash"], whenModelAnswers: () => publish("r1", R1.tools, { modes: ["shared"] }) });
            expect(invoked).toEqual([["r1", "bash"]]);
            publish("r1", R1.tools);
            await runTurn({ calls: ["bash"] });
            expect(invoked).toHaveLength(2);
        });
    });

    it("other walls refuse, and a change without a new revision names the operator", async () => {
        await withSession(sdkVersion, async ({ runTurn, stop, publish, images, invoked, sandbox }) => {
            await runTurn({ calls: ["bash"] });
            await stop();
            publish("r2", R1.tools, { accessSummary: "Open network" });
            const refused = await runTurn({ calls: ["bash"] });
            expect(refused.result).toMatchObject({ type: "error", retryable: false });
            expect(refused.result.message).toMatch(/cannot take over \(declared isolation changed.*start a new session/);

            publish("r1", [builtIn("bash", { description: "Changed under the same revision" }), builtIn("view")]);
            const fault = await runTurn({ calls: ["bash"] });
            expect(fault.result).toMatchObject({ type: "error", retryable: false });
            expect(fault.result.message).toContain('changed, but its revision "r1" stayed the same');
            expect(fault.result.message).toContain("Ask the operator to give the profile a new revision");
            expect([fault.requests, invoked.length, (await sandbox()).computeState]).toEqual([[], 1, "stopped"]);

            // What the message says works.
            publish("r3", images.r1.tools);
            expect((await runTurn({ calls: ["bash"] })).result.type).toBe("completed");
            expect(invoked.at(-1)).toEqual(["r3", "bash"]);
        });
    });
});
