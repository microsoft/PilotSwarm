/**
 * SESSION-TOOL-BIND, Security finding 1 (overlapping registrations): a session's own tool whose name the worker registers
 * after the turn was composed (a late registration or a package refresh). After the session's tool is revoked (replaced
 * or removed), the callback the turn really registered with the CLI stays revoked: it never falls back to the worker's
 * global row for that name. Neither the session handler nor its credential effect runs again. From the next turn the
 * worker's tool owns the name: a session tool of that name is never bound (ruling 3), and the worker's tool answers.
 * Real SessionManager, real Copilot CLI turn, scripted local inference; the revocation happens inside the same turn,
 * between two calls of the same registered callback.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ambientProvider, declareNoInteractionPolicy, declareToolIdentity, registerIdentity, resetIdentityRegistryForTests,
    sealIdentityRegistry, validateToolIdentityDeclarations,
} from "../../src/identity-registry.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";

const MODEL = "gpt-5.6-terra";
const cleanup = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()(); });

const BUILTINS = [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
/** The deployment: rows for both names; the worker registers revoke_lookup now and shared_lookup later. */
function deployment() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    declareToolIdentity("tool:shared_lookup", { runAs: "inherit" });
    declareToolIdentity("tool:revoke_lookup", { runAs: "inherit" });
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({ builtins: BUILTINS, tools: ["revoke_lookup"] });
    cleanup.push(async () => resetIdentityRegistryForTests());
}

function counted(name, result, effects) {
    const tool = { name, description: `${name} fixture`, parameters: { type: "object", properties: {} }, calls: 0 };
    tool.handler = async () => { tool.calls++; if (effects) effects.credential++; return result; };
    return tool;
}

const lastUserIndex = messages => messages.map(m => m.role).lastIndexOf("user");
const toolTexts = messages => messages.slice(lastUserIndex(messages) + 1).filter(m => m.role === "tool")
    .map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content));

async function runtime(replacement) {
    deployment();
    const home = mkdtempSync(join(tmpdir(), "ps-session-tool-runtime-"));
    const sessionId = randomUUID();
    const effects = { credential: 0 };
    const sessionTool = counted("shared_lookup", "SESSION_RESULT", effects);
    const globalTool = counted("shared_lookup", "GLOBAL_RESULT");
    let manager;
    const config = { model: `fixture:${MODEL}`, workingDirectory: home, toolNames: ["shared_lookup", "revoke_lookup"] };
    const next = replacement === "replaced" ? [counted("shared_lookup", "NEW_SESSION_RESULT")] : [];
    const revoke = counted("revoke_lookup", "REVOKED");
    const revokeHandler = revoke.handler;
    revoke.handler = async (...args) => {
        // A late worker registration of shared_lookup (a refresh), then the session's own tool is revoked.
        manager.setToolRegistry(new Map([["shared_lookup", globalTool], ["revoke_lookup", revoke]]),
            { byPackage: new Map(), staticNames: new Set(["shared_lookup", "revoke_lookup"]) });
        validateToolIdentityDeclarations({ builtins: BUILTINS, tools: ["shared_lookup", "revoke_lookup"] });
        manager.setConfig(sessionId, { ...config, tools: next });
        return revokeHandler(...args);
    };
    const results = { turn0: [], turn1: [] };
    const plans = {
        TURN0: ["shared_lookup", "revoke_lookup", "shared_lookup"],
        TURN1: ["shared_lookup"],
    };
    const server = await createNativeCopilotProvider(body => {
        const messages = body.messages ?? [];
        const user = messages[lastUserIndex(messages)];
        const prompt = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
        const plan = prompt.includes("TURN1") ? "TURN1" : "TURN0";
        const done = toolTexts(messages);
        if (done.length < plans[plan].length) return { tools: [{ name: plans[plan][done.length], args: {} }] };
        results[plan === "TURN1" ? "turn1" : "turn0"] = done;
        return { content: `${plan}_DONE` };
    });
    const registry = new ModelProviderRegistry({ providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl,
        apiKey: "synthetic", models: [{ name: MODEL }] }] });
    manager = new SessionManager(undefined, null, { nativeSubagents: "off", modelProviders: registry, turnTimeoutMs: 30_000 },
        join(home, "session-state"));
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({}), deleteFact: async () => ({}) });
    manager.setToolRegistry(new Map([["revoke_lookup", revoke]]), { byPackage: new Map(), staticNames: new Set(["revoke_lookup"]) });
    manager.setConfig(sessionId, { ...config, tools: [sessionTool] });
    cleanup.push(async () => {
        await manager.shutdown();
        await server.close();
        rmSync(home, { recursive: true, force: true });
    });
    const turn0 = await (await manager.getOrCreate(sessionId, config, { turnIndex: 0 })).runTurn("RUN TURN0");
    expect(turn0.type, JSON.stringify(turn0)).toBe("completed");
    const turn1 = await (await manager.getOrCreate(sessionId, config, { turnIndex: 1 })).runTurn("RUN TURN1");
    expect(turn1.type, JSON.stringify(turn1)).toBe("completed");
    return { results, sessionTool, globalTool, next, effects };
}

describe("SESSION-TOOL-BIND finding 1: a revoked session callback never falls back to a worker-global row of its name", () => {
    it.each(["removed", "replaced"])("the registered callback stays revoked after the session tool is %s; the global tool still works", { timeout: 120_000 }, async replacement => {
        const { results, sessionTool, globalTool, next, effects } = await runtime(replacement);
        // Turn 0: the session's own tool answered first; after the revocation the same registered callback refused.
        expect(results.turn0[0]).toContain("SESSION_RESULT");
        expect(results.turn0[1]).toContain("REVOKED");
        expect(results.turn0[2]).toMatch(/TOOL_UNDECLARED/);
        expect(results.turn0[2]).not.toContain("SESSION_RESULT");
        expect(results.turn0[2]).not.toContain("GLOBAL_RESULT");
        expect(sessionTool.calls).toBe(1);
        expect(effects.credential).toBe(1);
        // Turn 1: the worker's tool owns the name. Removed: it answers. Replaced: the session's new tool of that name is not
        // bound (ruling 3) and the worker's tool answers.
        expect(results.turn1[0]).toContain("GLOBAL_RESULT");
        expect(globalTool.calls).toBe(1);
        if (replacement === "replaced") expect(next[0].calls).toBe(0);
    });
});
