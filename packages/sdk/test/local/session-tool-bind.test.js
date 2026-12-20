/**
 * SESSION-TOOL-BIND: a per-session application tool (worker.setSessionConfig / SessionManager.setConfig, documented in
 * docs/developer/reference/configuration.md) is bound to its declared "tool:<name>" row for that session only.
 * - The exact handler object is bound to one session and one configuration version; global bindings never change.
 * - Every offer and every call rechecks the live binding, the trusted caller, visibleTo and runAs (cached handlers too).
 * - Replacing or removing the session's tools, or ending the session, invalidates the old binding; a stale call reaches
 *   no handler. A child session does not inherit the binding. A package or built-in tool of the same name is never bound
 *   through it. An undeclared name stays TOOL_UNDECLARED.
 * The worker-like set-up validates an inventory that lists no session tool, as PilotSwarmWorker does at construction.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolBindingHarness } from "../helpers/tool-binding-harness.mjs";
import {
    ambientProvider, declareNoInteractionPolicy, declareToolIdentity, markPackageTool, registerIdentity,
    resetIdentityRegistryForTests, sealIdentityRegistry, validateToolIdentityDeclarations,
} from "../../src/identity-registry.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";
import { toolIdentityBinding } from "../../src/tool-identity-check.ts";
import { toolIdentityDeclaration } from "../../src/identity-registry.ts";

const fixtures = [];
afterEach(async () => {
    while (fixtures.length) await fixtures.pop().close();
    resetIdentityRegistryForTests();
});

/** The registry a deployment seals: default and reader; rows for the session tools it means to offer; inventory []. */
function deployment(rows) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    for (const [name, row] of Object.entries(rows)) declareToolIdentity(`tool:${name}`, row);
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({ builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
        tools: [] });
}

function fixture(identities = {}) {
    const h = toolBindingHarness();
    fixtures.push(h);
    h.catalog.getSessionIdentity = async id => ({ mode: "default", ...(identities[id] ? { identity: identities[id] } : {}) });
    return h;
}

function sessionTool(name = "memory_note") {
    const tool = { name, description: "Harmless in-memory fixture.", parameters: { type: "object", properties: {} },
        invocations: [] };
    tool.handler = vi.fn(async (_args, invocation) => { tool.invocations.push(invocation); return `${name}-ran`; });
    return tool;
}

/** Whether the CLI was given the tool: the tools of the session's latest create or resume config. */
const offered = (managed, name) => managed.fixtureOpened.config.tools.some(tool => tool.name === name);
/** The handler the session registers with the CLI for a turn: the identity guard is the outermost wrapper. */
const dispatched = (managed, name) => managed["guardToolIdentity"](managed.config.tools.filter(tool => tool.name === name))[0];
const resultText = result => typeof result === "string" ? result : result?.textResultForLlm ?? JSON.stringify(result);

async function session(h, id, tools, parent = null) {
    if (!h.rows.has(id)) h.addSession(id, parent);
    if (tools) h.worker.setSessionConfig(id, { tools });
    return turn(h, id);
}

async function turn(h, id, index = 0) {
    const managed = await h.turn(id, index);
    managed.fixtureOpened = h.opened.filter(open => open.config.sessionId === id).at(-1);
    return managed;
}

describe("SESSION-TOOL-BIND: per-session application tools", () => {
    it("binds a declared session tool for its session: offered and callable, as its caller", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const tool = sessionTool();
        const managed = await session(h, "a", [tool]);
        expect(offered(managed, "memory_note")).toBe(true);
        expect(await dispatched(managed, "memory_note").handler({}, {})).toBe("memory_note-ran");
        expect(tool.invocations[0]).toMatchObject({ callerIdentityId: "default", runAsIdentityId: "default" });
    });

    it("an undeclared session tool stays TOOL_UNDECLARED: hidden, refused, never run", async () => {
        deployment({});
        const h = fixture();
        const tool = sessionTool("undeclared_note");
        const managed = await session(h, "a", [tool]);
        expect(offered(managed, "undeclared_note")).toBe(false);
        const guarded = managed["guardToolIdentity"]([tool])[0];
        expect(resultText(await guarded.handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(tool.handler).not.toHaveBeenCalled();
    });

    it("two sessions with the same identity sharing one tool object: each binding is its own", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const shared = sessionTool();
        const a = await session(h, "a", [shared]);
        const b = await session(h, "b", [shared]);
        const callA = dispatched(a, "memory_note"), callB = dispatched(b, "memory_note");
        expect(await callA.handler({}, {})).toBe("memory_note-ran");
        expect(await callB.handler({}, {})).toBe("memory_note-ran");
        h.worker.setSessionConfig("a", { tools: [] });
        expect(resultText(await callA.handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(await callB.handler({}, {})).toBe("memory_note-ran");
        expect(shared.handler).toHaveBeenCalledTimes(3);
    });

    it("two sessions with different identities sharing one tool object: each call is decided for its own caller", async () => {
        deployment({ memory_note: { visibleTo: ["default"], runAs: "inherit" }, both_note: { runAs: "inherit" } });
        const h = fixture({ b: "reader" });
        const shared = sessionTool(), both = sessionTool("both_note");
        const a = await session(h, "a", [shared, both]);
        const b = await session(h, "b", [shared, both]);
        expect(offered(a, "memory_note")).toBe(true);
        expect(offered(b, "memory_note")).toBe(false);
        const deniedForB = b["guardToolIdentity"]([shared])[0];
        expect(resultText(await deniedForB.handler({}, {}))).toMatch(/TOOL_CALLER_DENIED/);
        expect(shared.handler).not.toHaveBeenCalled();
        expect(await dispatched(a, "memory_note").handler({}, {})).toBe("memory_note-ran");
        await dispatched(a, "both_note").handler({}, {});
        await dispatched(b, "both_note").handler({}, {});
        expect(both.invocations.map(invocation => invocation.runAsIdentityId)).toEqual(["default", "reader"]);
    });

    it("replacing the session's tools invalidates the old binding, cached handlers included", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const first = sessionTool(), second = sessionTool();
        const before = await session(h, "a", [first]);
        const stale = dispatched(before, "memory_note");
        h.worker.setSessionConfig("a", { tools: [second] });
        expect(resultText(await stale.handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(first.handler).not.toHaveBeenCalled();
        const after = await turn(h, "a", 1);
        expect(await dispatched(after, "memory_note").handler({}, {})).toBe("memory_note-ran");
        expect(second.handler).toHaveBeenCalledOnce();
    });

    it("removing the session's tools invalidates the binding: hidden next turn, refused on the cached handler", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const tool = sessionTool();
        const before = await session(h, "a", [tool]);
        const stale = dispatched(before, "memory_note");
        h.worker.setSessionConfig("a", { tools: [] });
        expect(resultText(await stale.handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(offered(await turn(h, "a", 1), "memory_note")).toBe(false);
        expect(tool.handler).not.toHaveBeenCalled();
    });

    it("ending the session drops its binding; another session with the same name binds only its own", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const tool = sessionTool(), other = sessionTool();
        const a = await session(h, "a", [tool]);
        const stale = dispatched(a, "memory_note");
        await h.manager.destroySession("a");
        expect(resultText(await stale.handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(tool.handler).not.toHaveBeenCalled();
        const c = await session(h, "c", null);
        expect(offered(c, "memory_note")).toBe(false);
        expect(resultText(await c["guardToolIdentity"]([tool])[0].handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        const b = await session(h, "b", [other]);
        expect(await dispatched(b, "memory_note").handler({}, {})).toBe("memory_note-ran");
        expect(tool.handler).not.toHaveBeenCalled();
    });

    it("a child session does not inherit its parent's binding", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const tool = sessionTool();
        const parentManaged = await session(h, "parent", [tool]);
        expect(offered(parentManaged, "memory_note")).toBe(true);
        // A real spawn: the child's config references the parent's in-memory tool (spawn-in-memory-config).
        const childConfig = await h.spawn("parent", "child");
        expect(childConfig.toolGrant?.inMemory?.tools.map(grant => grant.name) ?? []).toContain("memory_note");
        const child = await turn(h, "child");
        expect(offered(child, "memory_note")).toBe(false);
        expect(resultText(await child["guardToolIdentity"]([tool])[0].handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(tool.handler).not.toHaveBeenCalled();
    });

    it("an offer binds only the exact object the session's config gave, never another object of that name", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const tool = sessionTool(), lookalike = sessionTool();
        await session(h, "a", [tool]);
        const view = h.manager["_sessionToolView"]("a");
        expect(toolIdentityBinding(tool, view)?.binding).toBe("tool:memory_note");
        expect(toolIdentityBinding(lookalike, view)).toBeNull();
        expect(toolIdentityBinding(tool, h.manager["_sessionToolView"]("b"))).toBeNull();
    });

    it("a name given twice in one config binds neither copy; global rows and the worker inventory never change", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const one = sessionTool(), two = sessionTool();
        const managed = await session(h, "a", [one, two]);
        expect(offered(managed, "memory_note")).toBe(false);
        for (const tool of [one, two]) {
            expect(resultText(await managed["guardToolIdentity"]([tool])[0].handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        }
        await session(h, "b", [sessionTool()]);
        expect(toolIdentityDeclaration("tool:memory_note")).toBeNull();
        expect(one.handler).not.toHaveBeenCalled();
        expect(two.handler).not.toHaveBeenCalled();
    });

    it("a policy change applies to a bound tool at once: a cached handler is refused when its row is gone", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const tool = sessionTool();
        const managed = await session(h, "a", [tool]);
        const cached = dispatched(managed, "memory_note");
        expect(await cached.handler({}, {})).toBe("memory_note-ran");
        deployment({});
        expect(resultText(await cached.handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        deployment({ memory_note: { visibleTo: ["reader"], runAs: "inherit" } });
        expect(resultText(await cached.handler({}, {}))).toMatch(/TOOL_CALLER_DENIED/);
        expect(tool.handler).toHaveBeenCalledOnce();
    });

    it("a package tool of the same name in the session config is never bound through the session row", async () => {
        deployment({ memory_note: { runAs: "inherit" } });
        const h = fixture();
        const packaged = markPackageTool(sessionTool(), "pkg-x");
        const managed = await session(h, "a", [packaged]);
        expect(offered(managed, "memory_note")).toBe(false);
        expect(resultText(await managed["guardToolIdentity"]([packaged])[0].handler({}, {}))).toMatch(/TOOL_UNDECLARED/);
        expect(packaged.handler).not.toHaveBeenCalled();
    });
});
