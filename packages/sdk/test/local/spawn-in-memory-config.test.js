import { afterEach, describe, expect, it, vi } from "vitest";
import { toolBindingHarness } from "../helpers/tool-binding-harness.mjs";
import { readWorkflowToolBinding } from "../../src/workflow/tool-policy.ts";
import { beforeEach } from "vitest";
import { declareToolIdentity, resetIdentityRegistryForTests, sealIdentityRegistry, validateToolIdentityDeclarations } from "../../src/identity-registry.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";

// IDENT-MANIFEST: the rows a deployment declares, validated as a real worker does: its registered inventory lists no
// per-session tool, so memory_lookup is offered only through a session's own binding (SESSION-TOOL-BIND, 1e7d447c9).
const BUILTINS = [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
beforeEach(() => {
    resetIdentityRegistryForTests();
    declareToolIdentity("tool:memory_lookup", { runAs: "inherit" });
    declareToolIdentity("tool:registered_lookup", { runAs: "inherit" });
    sealIdentityRegistry();
    validateToolIdentityDeclarations({ builtins: BUILTINS, tools: [] });
});
afterEach(() => resetIdentityRegistryForTests());
/** Whether the CLI was given memory_lookup in the session's latest create or resume config. */
const cliOffered = (h, id) => h.opened.filter(open => open.config.sessionId === id).at(-1)?.config.tools
    .some(tool => tool.name === "memory_lookup") ?? false;
/** The guarded handler a turn registers with the CLI for memory_lookup, or null when the turn has none. */
const guardedCall = managed => {
    const composed = managed.config.tools.filter(tool => tool.name === "memory_lookup");
    return composed.length ? managed["guardToolIdentity"](composed)[0].handler : null;
};
const resultText = result => typeof result === "string" ? result : result?.textResultForLlm ?? JSON.stringify(result);

const fixtures = [];
afterEach(async () => { while (fixtures.length) await fixtures.pop().close(); });
const fixture = () => { const h = toolBindingHarness(); fixtures.push(h); return h; };
const memoryTool = () => ({
    name: "memory_lookup", description: "Read a harmless in-memory fixture.",
    parameters: { type: "object", properties: { key: { type: "string" } } },
    handler: vi.fn(async args => `memory:${args.key}`),
});
const offered = managed => managed.config.tools.find(tool => tool.name === "memory_lookup");

describe("spawn inherits session-attached config by ancestor reference", () => {
    it.each([
        null,
        { ancestorSessionId: "", tools: [] },
        { ancestorSessionId: "parent", tools: null },
        { ancestorSessionId: "parent", tools: [{ name: "memory_lookup" }] },
        { ancestorSessionId: "parent", tools: [], policy: false },
        { ancestorSessionId: "parent", tools: [], policyComponents: { permission: true, hooks: [] } },
        { ancestorSessionId: "parent", tools: [], policy: true, policyComponents: { permission: "true", hooks: [] } },
        { ancestorSessionId: "parent", tools: [], policy: true, policyComponents: { permission: false, hooks: [] } },
        { ancestorSessionId: "parent", tools: [], policy: true, policyComponents: { permission: true, hooks: ["deny", "deny"] } },
        { ancestorSessionId: "parent", tools: [], policy: true, policyComponents: { permission: true, hooks: [undefined] } },
    ])("validates in-memory references without an unrelated MCP field: %j", async inMemory => {
        const h = fixture();
        await h.turn("parent");
        const { toolGrant } = await h.spawn();
        delete toolGrant.mcpSources;
        expect(() => readWorkflowToolBinding({ ...toolGrant, inMemory }))
            .toThrow("Invalid persisted in-memory tool binding.");
        expect(readWorkflowToolBinding({ ...toolGrant, inMemory: { ancestorSessionId: "parent", tools: [] } }))
            .toBeDefined();
    });

    it("an owned parent's tool is not transferred to its child or grandchild; both spawns succeed", async () => {
        const h = fixture(), tool = memoryTool();
        h.worker.setSessionConfig("parent", { tools: [tool] });
        await h.turn("parent");
        const childConfig = await h.spawn();
        expect(childConfig.toolGrant.inMemory).toMatchObject({
            ancestorSessionId: "parent", tools: [{ name: tool.name, schemaHash: expect.any(String) }],
        });
        const child = await h.turn("child");
        expect(cliOffered(h, "child")).toBe(false);
        expect(resultText(await guardedCall(child)({ key: "child" }, {}))).toMatch(/TOOL_UNDECLARED/);
        await expect(h.manager.captureWorkflowToolBinding("child")).rejects.toThrow(/in-memory/i);
        const grandchildConfig = await h.spawn("child", "grandchild");
        expect(grandchildConfig.toolGrant?.inMemory).toBeUndefined();
        const grandchild = await h.turn("grandchild");
        expect(cliOffered(h, "grandchild")).toBe(false);
        expect(guardedCall(grandchild)).toBeNull();
        expect(tool.handler).not.toHaveBeenCalled();
    });

    it.each([{ tools: [] }, { tools: ["memory_lookup"] }])("a named agent receives only its declared tools: $tools", async ({ tools }) => {
        const h = fixture(), tool = memoryTool();
        const agent = { name: "reader", tools };
        h.lookup.reader = { prompt: "Fixture reader", toolNames: tools };
        h.worker.setSessionConfig("parent", { tools: [tool] });
        await h.turn("parent");
        const config = await h.spawn("parent", "child", { agent });
        const child = await h.turn("child");
        expect(cliOffered(h, "child")).toBe(false);
        expect(config.toolGrant.inMemory?.tools ?? []).toHaveLength(tools.length);
    });

    it.each([{ grant: "none" }, { ceiling: "none" }])("grant and ceiling narrow memory tools: %j", async options => {
        const h = fixture();
        h.worker.setSessionConfig("parent", { tools: [memoryTool()] });
        await h.turn("parent");
        await h.spawn("parent", "child", options);
        expect(offered(await h.turn("child"))).toBeUndefined();
    });

    it("passes the original permission handler and hooks into the child handle", async () => {
        const h = fixture();
        const permission = vi.fn(async () => ({ kind: "reject", feedback: "ancestor policy" }));
        const hook = vi.fn(async () => ({ permissionDecision: "deny", permissionDecisionReason: "ancestor hook" }));
        h.worker.setSessionConfig("parent", { tools: [memoryTool()],
            hooks: { onPreToolUse: hook }, onPermissionRequest: permission });
        await h.turn("parent");
        const config = await h.spawn();
        expect(config.toolGrant.inMemory.policy).toBe(true);
        await h.turn("child");
        const sdkConfig = h.opened.at(-1).config;
        const request = { kind: "read", path: "/fixture" };
        const invocation = { sessionId: "child" };
        await expect(sdkConfig.onPermissionRequest(request, invocation)).resolves.toMatchObject({ kind: "reject", feedback: "ancestor policy" });
        await expect(sdkConfig.hooks.onPreToolUse({ toolName: "memory_lookup", toolArgs: {} }, {}))
            .resolves.toMatchObject({ permissionDecision: "deny" });
        expect(permission).toHaveBeenCalledWith(request, invocation);
        expect(hook).toHaveBeenCalledTimes(1);
    });

    it.each(["hooks", "permission", "both"])("missing ancestor %s refuses the child turn", async policy => {
        const h = fixture();
        h.worker.setSessionConfig("parent", {
            ...(policy !== "permission" ? { hooks: { onPreToolUse: async () => ({}) } } : {}),
            ...(policy !== "hooks" ? { onPermissionRequest: async () => ({ kind: "approve-once" }) } : {}),
        });
        await h.turn("parent");
        await h.spawn();
        h.worker.setSessionConfig("parent", {});
        await expect(h.turn("child")).rejects.toThrow(/in-memory.*policy.*parent.*unavailable/i);
        expect(h.opened).toHaveLength(1);
    });

    it("a warm child uses a replaced ancestor policy on its next turn", async () => {
        const h = fixture();
        h.worker.setSessionConfig("parent", { onPermissionRequest: async () => ({ kind: "approve-once" }) });
        await h.turn("parent");
        await h.spawn();
        const child = await h.turn("child");
        const hook = vi.fn(async () => ({ permissionDecision: "deny" }));
        h.worker.setSessionConfig("parent", { hooks: { onPreToolUse: hook },
            onPermissionRequest: async () => ({ kind: "reject", feedback: "replacement policy" }) });
        expect(await h.turn("child", 1)).not.toBe(child);
        const sdkConfig = h.opened.at(-1).config;
        await expect(sdkConfig.onPermissionRequest({ kind: "read", path: "/fixture" }))
            .resolves.toMatchObject({ kind: "reject", feedback: "replacement policy" });
        await expect(sdkConfig.hooks.onPreToolUse({ toolName: "memory_lookup", toolArgs: {} }, {}))
            .resolves.toMatchObject({ permissionDecision: "deny" });
    });

    it.each(["permission", "hook"])("partial inherited %s loss refuses admission and existing callbacks", async component => {
        const h = fixture();
        const permission = vi.fn(async () => ({ kind: "reject", feedback: "required permission" }));
        const deny = vi.fn(async () => ({ permissionDecision: "deny" }));
        const other = vi.fn(async () => ({}));
        const config = { onPermissionRequest: permission, hooks: { onPreToolUse: deny, onPostToolUse: other } };
        h.worker.setSessionConfig("parent", config);
        await h.turn("parent");
        const captured = await h.spawn();
        await h.turn("child");
        const sdk = h.opened.at(-1).config;
        h.worker.setSessionConfig("parent", component === "permission"
            ? { hooks: config.hooks }
            : { onPermissionRequest: permission, hooks: { onPostToolUse: other } });
        const message = "Inherited in-memory policy from session 'parent' is unavailable on this worker.";
        await expect(sdk.onPermissionRequest({ kind: "read", path: "/fixture" })).rejects.toThrow(message);
        await expect(sdk.hooks.onPreToolUse({ toolName: "fixture", toolArgs: {} }, {})).rejects.toThrow(message);
        await expect(h.turn("child", 1)).rejects.toThrow(message);
        expect(h.manager.sessions.has("child")).toBe(false);
        expect(permission).not.toHaveBeenCalled();
        expect(deny).not.toHaveBeenCalled();
        expect(other).not.toHaveBeenCalled();
        expect(captured.toolGrant.inMemory.policyComponents).toEqual({
            permission: true, hooks: ["onPostToolUse", "onPreToolUse"],
        });
    });

    it("a grandchild retains the original required policy components and accepts live replacements", async () => {
        const h = fixture();
        h.worker.setSessionConfig("parent", {
            onPermissionRequest: async () => ({ kind: "reject", feedback: "old" }),
            hooks: { onPreToolUse: async () => ({ permissionDecision: "deny" }) },
        });
        await h.turn("parent");
        const first = await h.spawn();
        await h.turn("child");
        const next = await h.spawn("child", "grandchild");
        expect(next.toolGrant.inMemory).toEqual(first.toolGrant.inMemory);
        await h.turn("grandchild");
        const sdk = h.opened.at(-1).config;
        h.worker.setSessionConfig("parent", {
            onPermissionRequest: async () => ({ kind: "reject", feedback: "replacement" }),
            hooks: { onPreToolUse: async () => ({ permissionDecision: "deny", permissionDecisionReason: "replacement" }) },
        });
        await expect(sdk.onPermissionRequest({ kind: "read", path: "/fixture" }))
            .resolves.toMatchObject({ kind: "reject", feedback: "replacement" });
        await expect(sdk.hooks.onPreToolUse({ toolName: "fixture", toolArgs: {} }, {}))
            .resolves.toMatchObject({ permissionDecisionReason: "replacement" });
        h.worker.setSessionConfig("parent", { hooks: { onPreToolUse: async () => ({}) } });
        await expect(h.turn("grandchild", 1)).rejects.toThrow(/policy.*parent.*unavailable/);
    });

    it("a policy marker without a captured component set cannot infer a weaker policy", async () => {
        const h = fixture();
        h.worker.setSessionConfig("parent", { onPermissionRequest: async () => ({ kind: "reject" }) });
        await h.turn("parent");
        const config = await h.spawn();
        delete config.toolGrant.inMemory.policyComponents;
        await expect(h.turn("child")).rejects.toThrow("Inherited in-memory policy from session 'parent' is unavailable on this worker.");
    });

    it("a hooks-only policy keeps its original permission behavior but requires its hook", async () => {
        const h = fixture();
        h.worker.setSessionConfig("parent", { hooks: { onPreToolUse: async () => ({ permissionDecision: "deny" }) } });
        await h.turn("parent");
        const config = await h.spawn();
        expect(config.toolGrant.inMemory.policyComponents).toEqual({ permission: false, hooks: ["onPreToolUse"] });
        await h.turn("child");
        const sdk = h.opened.at(-1).config;
        await expect(sdk.onPermissionRequest({ kind: "read", path: "/fixture" })).resolves.toMatchObject({ kind: "approve-for-session" });
        h.worker.setSessionConfig("parent", { onPermissionRequest: async () => ({ kind: "approve-for-session" }) });
        await expect(sdk.onPermissionRequest({ kind: "read", path: "/fixture" }))
            .rejects.toThrow("Inherited in-memory policy from session 'parent' is unavailable on this worker.");
    });

    it.each(["removed", "changed"])("a %s memory tool is not offered to the child and its inherited handler refuses", async change => {
        const h = fixture(), tool = memoryTool();
        h.worker.setSessionConfig("parent", { tools: [tool] });
        await h.turn("parent");
        await h.spawn();
        if (change === "removed") h.worker.setSessionConfig("parent", {});
        else tool.parameters = { type: "object", properties: { other: { type: "number" } } };
        const child = await h.turn("child");
        expect(cliOffered(h, "child")).toBe(false);
        await expect(offered(child).handler({ key: "child" }, {}))
            .rejects.toThrow(change === "removed" ? /memory_lookup.*unavailable/i : /memory_lookup.*contract changed/i);
        expect(tool.handler).not.toHaveBeenCalled();
    });

    it("dropping the parent's warm handle preserves app config, but ending it revokes inherited tools", async () => {
        const h = fixture(), tool = memoryTool();
        h.worker.setSessionConfig("parent", { tools: [tool] });
        await h.turn("parent");
        await h.spawn();
        await h.manager.dropWarmSession("parent");
        const child = await h.turn("child");
        expect(resultText(await guardedCall(child)({ key: "warm" }, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(tool.handler).not.toHaveBeenCalled();
        h.worker.setSessionConfig("parent", {});
        await expect(offered(child).handler({ key: "gone" }, {})).rejects.toThrow(/memory_lookup.*unavailable/i);
    });

    it("children hold declaration copies and policy references, not the ancestor's objects", async () => {
        const h = fixture(), tool = memoryTool();
        const permission = vi.fn(async () => ({ kind: "approve-once" }));
        const hook = vi.fn(async () => ({}));
        h.worker.setSessionConfig("parent", { tools: [tool], hooks: { onPreToolUse: hook }, onPermissionRequest: permission });
        await h.turn("parent");
        await h.spawn();
        const child = await h.turn("child"), sdkConfig = h.opened.at(-1).config;
        expect(offered(child)).not.toBe(tool);
        expect(offered(child).parameters).not.toBe(tool.parameters);
        expect(child.config.hooks.onPreToolUse).not.toBe(hook);
        expect(child.config.onPermissionRequest).not.toBe(permission);
        await h.manager.destroySession("parent");
        expect(h.manager.clientSessionConfigs.has("parent")).toBe(false);
        expect(h.manager.sessionApplicationTools.has("parent")).toBe(false);
        await expect(offered(child).handler({ key: "ended" }, {})).rejects.toThrow(/memory_lookup.*unavailable/);
        await expect(sdkConfig.onPermissionRequest({ kind: "read", path: "/fixture" })).rejects.toThrow(/policy.*parent.*unavailable/);
        await expect(sdkConfig.hooks.onPreToolUse({ toolName: tool.name, toolArgs: {} }, {})).rejects.toThrow(/policy.*parent.*unavailable/);
        expect(permission).not.toHaveBeenCalled();
        expect(hook).not.toHaveBeenCalled();
    });

    it.each(["destroy", "dehydrate", "drop", "stop"])("inherited turn references are released on %s", async operation => {
        const h = fixture();
        h.worker.setSessionConfig("parent", { tools: [memoryTool()], onPermissionRequest: async () => ({ kind: "approve-once" }) });
        await h.turn("parent");
        await h.spawn();
        await h.turn("child");
        expect(h.manager.sessionConfigs.has("child")).toBe(true);
        expect(h.manager.clientSessionConfigs.has("child")).toBe(false);
        expect(h.manager.sessionApplicationTools.has("child")).toBe(false);
        if (operation === "destroy") await h.manager.destroySession("child");
        if (operation === "dehydrate") await h.manager.dehydrate("child", "fixture");
        if (operation === "drop") await h.manager.dropWarmSession("child");
        if (operation === "stop") await h.manager.shutdown();
        expect(h.manager.sessionConfigs.has("child")).toBe(false);
        if (operation === "stop") {
            expect(h.manager.clientSessionConfigs.size).toBe(0);
            expect(h.manager.sessionApplicationTools.size).toBe(0);
        } else {
            expect(h.manager.clientSessionConfigs.has("parent")).toBe(true);
            expect(h.manager.sessionApplicationTools.has("parent")).toBe(true);
        }
    });

    it.each([{}, { hooks: {} }, { onPermissionRequest: undefined }, { hooks: { onPreToolUse: undefined } }])
        ("empty or undefined policy keys do not block spawning: %j", async config => {
            const h = fixture();
            h.worker.setSessionConfig("parent", config);
            await h.turn("parent");
            const childConfig = await h.spawn();
            expect(childConfig.toolGrant.inMemory).toBeUndefined();
            await expect(h.turn("child")).resolves.toBeDefined();
        });

    it("Workflow delegation still refuses process-local tools and policy", async () => {
        for (const config of [{ tools: [memoryTool()] }, { onPermissionRequest: async () => ({ kind: "approve-once" }) }]) {
            const h = fixture();
            h.worker.setSessionConfig("parent", config);
            await h.turn("parent");
            await expect(h.manager.captureWorkflowToolBinding("parent")).rejects.toThrow(/in-memory/i);
        }
    });

    it("ruling 3: a parent's in-memory tool named like a registered tool is never bound; a named child gets the worker's tool", async () => {
        const h = fixture(), tool = memoryTool();
        const registered = { ...tool, handler: vi.fn(async () => "wrong registry handler") };
        h.sources.push({ id: "static:registered-tools", name: "Worker tools", source: "static", scope: "shared",
            revision: "one", tools: new Map([[tool.name, registered]]), mcpServers: {}, artifacts: [] });
        h.manager.setToolRegistry(new Map([[tool.name, registered]]), {
            byPackage: new Map(), staticNames: new Set([tool.name]),
        });
        // A real worker's inventory lists its registered tool.
        validateToolIdentityDeclarations({ builtins: BUILTINS, tools: [tool.name] });
        h.lookup.reader = { prompt: "Fixture reader", toolNames: [tool.name] };
        h.worker.setSessionConfig("parent", { tools: [tool] });
        await h.turn("parent");
        await h.spawn("parent", "child", { agent: { name: "reader", tools: [tool.name] } });
        const child = await h.turn("child");
        expect(await guardedCall(child)({ key: "child" }, {})).toBe("wrong registry handler");
        expect(registered.handler).toHaveBeenCalledOnce();
        expect(tool.handler).not.toHaveBeenCalled();
    });

    it("a child's inherited copy never falls back to a global row the worker registers after the child's turn was composed", async () => {
        const h = fixture(), tool = memoryTool();
        h.worker.setSessionConfig("parent", { tools: [tool] });
        await h.turn("parent");
        await h.spawn();
        const child = await h.turn("child");
        const cached = guardedCall(child);
        const registered = { ...memoryTool(), handler: vi.fn(async () => "registered") };
        h.manager.setToolRegistry(new Map([[registered.name, registered]]), { byPackage: new Map(), staticNames: new Set([registered.name]) });
        validateToolIdentityDeclarations({ builtins: BUILTINS, tools: [registered.name] });
        expect(resultText(await cached({ key: "late" }, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(tool.handler).not.toHaveBeenCalled();
        expect(registered.handler).not.toHaveBeenCalled();
    });

    it("positive controls: the parent, a child configured with its own tool, and a granted worker-registered tool all work", async () => {
        const h = fixture(), tool = memoryTool();
        const registered = { name: "registered_lookup", description: "Registered fixture.", parameters: { type: "object", properties: {} },
            handler: vi.fn(async () => "registered") };
        h.sources.push({ id: "static:registered-tools", name: "Worker tools", source: "static", scope: "shared", revision: "one",
            tools: new Map([[registered.name, registered]]), mcpServers: {}, artifacts: [] });
        h.manager.setToolRegistry(new Map([[registered.name, registered]]), { byPackage: new Map(), staticNames: new Set([registered.name]) });
        validateToolIdentityDeclarations({ builtins: BUILTINS, tools: [registered.name] });
        h.configs.set("parent", { model: "fixture-model", toolNames: [registered.name] });
        h.worker.setSessionConfig("parent", { tools: [tool] });
        const parent = await h.turn("parent");
        expect(cliOffered(h, "parent")).toBe(true);
        expect(await guardedCall(parent)({ key: "parent" }, {})).toBe("memory:parent");
        await h.spawn();
        const own = memoryTool();
        h.worker.setSessionConfig("child", { tools: [own] });
        const child = await h.turn("child");
        expect(cliOffered(h, "child")).toBe(true);
        expect(await guardedCall(child)({ key: "own" }, {})).toBe("memory:own");
        const granted = child.config.tools.filter(candidate => candidate.name === registered.name);
        expect(granted).toHaveLength(1);
        expect(await child["guardToolIdentity"](granted)[0].handler({}, {})).toBe("registered");
        expect(tool.handler).toHaveBeenCalledOnce();
        expect(own.handler).toHaveBeenCalledOnce();
    });
});
