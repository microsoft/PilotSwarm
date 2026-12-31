/**
 * "Tool sandboxes" (feature flag sessions.tools_sandbox) and the tools of a management agent: without the owner's
 * flag it gets no sandbox tools, and a change reaches its warm session at the next turn. An ordinary agent never has them.
 * Real SessionManager and real FeatureFlagCache; the catalog rows and the Copilot client are fakes.
 * That a sandboxed session keeps the tools without the flag: tools-sandbox-worker-parity.test.js (iv).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { TOOLS_SANDBOX_TOOL_NAMES, ToolsSandboxProviderRegistry } from "../../src/index.ts";
import { FeatureFlagCache } from "../../src/feature-flag-cache.ts";
import { FEATURE_FLAGS } from "../../src/feature-flags.ts";

const FLAG = "sessions.tools_sandbox";
const ALICE = { provider: "entra", subject: "alice" };
const BOB = { provider: "entra", subject: "bob" };

describe("sandbox tools of a management agent follow the owner's flag", () => {
    let home, manager, cache, declared;
    let revision = 1;
    const settings = new Map([["cluster", { scope: "cluster", userId: null, enabled: false, allowUserOverride: true }]]);
    const setFlag = async (key, setting) => {
        revision += 1;
        settings.set(key, setting);
        await cache.pollRevisionsAndRefresh();
    };

    beforeAll(async () => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), "ps-opt-in-agent-"));
        cache = new FeatureFlagCache({
            revisions: async () => [{ featureKey: FLAG, revision: String(revision) }],
            snapshot: async () => ({
                definitions: [{ featureKey: FLAG, ...FEATURE_FLAGS[FLAG], revision: String(revision) }],
                settings: [...settings.values()].map((setting) => ({ featureKey: FLAG, revision: String(revision), ...setting })),
            }),
        });
        await cache.pollRevisionsAndRefresh();
        manager = new SessionManager(undefined, null, {}, home);
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({}), deleteFact: async () => ({}) });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register({ id: "some-provider", async listProfiles() { return []; }, async acquire() { throw new Error("unused"); }, async releaseSession() {}, async stop() {}, async release() {} });
        providers.freeze();
        manager.setToolsSandboxExtensions(providers);
        manager.setFeatureFlagCache(cache);
        const row = (sessionId, owner, extra = {}) => [sessionId, { sessionId, owner, isSystem: false, state: "idle", toolsSandboxKind: "null", ...extra }];
        const rows = new Map([
            row("alice", ALICE), row("bob", BOB),
            row("alice-manager", ALICE, { agentId: "agent-manager" }), row("bob-manager", BOB, { agentId: "agent-manager" }), row("nobody-manager", null, { agentId: "agent-manager" }),
        ]);
        manager.setSessionCatalog({
            getSession: async (id) => rows.get(id) ?? null,
            getUserRole: async () => ({ role: "user", seenAt: new Date() }),
            getToolsSandbox: async () => null,
        });
        const open = (config) => {
            fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
            declared = Array.isArray(config.tools) ? config.tools : config.tools?.definitions ?? [];
            const tools = declared.map((tool) => ({ name: tool.name, input_schema: tool.parameters ?? { type: "object", properties: {} } }));
            return {
                disconnect: async () => {},
                rpc: {
                    tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) },
                    tools: { initializeAndValidate: async () => {}, getCurrentMetadata: async () => ({ tools }) },
                },
            };
        };
        manager.ensureClient = async () => ({
            rpc: { tools: { list: async () => ({ tools: [{ name: "bash" }] }) } },
            createSession: async (config) => open(config), resumeSession: async (_id, config) => open(config), deleteSession: async () => {},
        });
    });
    afterAll(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        await cache.stop();
        fs.rmSync(home, { recursive: true, force: true });
    });

    /** Open the session for one turn. Null: the warm session was used as it is, with the tools it had. */
    async function toolsOfTurn(sessionId, turnIndex) {
        declared = null;
        await manager.getOrCreate(sessionId, { toolNames: [], ...(sessionId.endsWith("-manager") ? { agentIdentity: "agent-manager" } : {}) }, { turnIndex });
        return declared;
    }
    const sandboxTools = (tools) => tools.map((tool) => tool.name).filter((name) => TOOLS_SANDBOX_TOOL_NAMES.includes(name));
    const createTakesSandbox = (tools) =>
        Object.hasOwn(tools.find((tool) => tool.name === "create_agent_session").parameters.properties, "toolsSandbox");

    it("off: no sandbox tool, and create_agent_session takes no sandbox", async () => {
        expect(sandboxTools(await toolsOfTurn("alice", 0))).toEqual([]);
        expect(sandboxTools(await toolsOfTurn("bob", 0))).toEqual([]);
        for (const id of ["alice-manager", "bob-manager"]) {
            const managerTools = await toolsOfTurn(id, 0);
            expect(sandboxTools(managerTools)).toEqual([]);
            expect(createTakesSandbox(managerTools)).toBe(false);
        }
        expect(createTakesSandbox(await toolsOfTurn("nobody-manager", 0))).toBe(false);
    });

    it("a change reaches a warm session at its next turn, for that person only", async () => {
        expect(await toolsOfTurn("alice-manager", 1)).toBeNull();
        await setFlag("alice", { scope: "user", userId: 1, enabled: true, allowUserOverride: null, owner: ALICE });
        const managerTools = await toolsOfTurn("alice-manager", 2);
        expect(sandboxTools(managerTools)).toContain("create_tools_sandbox");
        expect(createTakesSandbox(managerTools)).toBe(true);
        expect(await toolsOfTurn("alice", 1)).toBeNull();
        expect(await toolsOfTurn("bob-manager", 1)).toBeNull();
        expect(await toolsOfTurn("nobody-manager", 1)).toBeNull();

        await setFlag("alice", { scope: "user", userId: 1, enabled: false, allowUserOverride: null, owner: ALICE });
        expect(sandboxTools(await toolsOfTurn("alice-manager", 3))).toEqual([]);
    });

    it("the cluster setting reaches a warm session without an owner too", async () => {
        await setFlag("cluster", { scope: "cluster", userId: null, enabled: true, allowUserOverride: true });
        expect(createTakesSandbox(await toolsOfTurn("nobody-manager", 2))).toBe(true);
        expect(sandboxTools(await toolsOfTurn("bob-manager", 2))).toContain("create_tools_sandbox");
        expect(await toolsOfTurn("bob", 1)).toBeNull();
    });
});
