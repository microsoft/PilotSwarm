/** Agent tools that the sandbox itself has: whose definition counts, who gets them, and what is missing. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    TOOLS_SANDBOX_MAX_ALL_TOOL_DEFINITIONS_BYTES, TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS, buildToolsSandboxRoutingTable, checkToolsSandboxToolOffer,
} from "../../dist/index.js";
import { buildBindingFingerprintInput } from "../../dist/session-manager.js";

const schema = (field) => ({ type: "object", properties: { [field]: { type: "string" } } });
const LOOKUP = { name: "ticket_lookup", description: "Sandbox text", inputSchema: schema("fromSandbox"), executionClass: "read" };
const route = ({ registeredTools = [], capabilities = {}, ...rest } = {}) => buildToolsSandboxRoutingTable({
    binding: { kind: "dedicated", sandboxId: "box", providerId: "p", profileId: "p1", profileRevision: "r1", membershipState: "active" },
    registeredTools,
    systemToolNames: ["store_fact"],
    mcpServers: {},
    grants: { allowedTools: null },
    executorCapabilities: { tools: [], agentTools: [LOOKUP], ...capabilities },
    ...rest,
});
const onWorker = (extra = {}) => ({ name: "ticket_lookup", source: "registered", parameters: schema("fromWorker"), ...extra });

describe("agent tools of the sandbox", () => {
    it("takes the text and the input fields from the sandbox, not from the worker", () => {
        const table = route({ registeredTools: [onWorker()] });
        assert.deepEqual(table.admittedManagedRegisteredTools, [{ name: "ticket_lookup", source: "registered",
            description: "Sandbox text", inputSchema: schema("fromSandbox"), sandboxExecutionClass: "read" }]);
        assert.deepEqual(table.managedCatalogTools, [{ name: "ticket_lookup", inputSchema: schema("fromSandbox") }]);
        assert.deepEqual(table.routeFor("ticket_lookup"), { route: "managed_read", executionClass: "read" });
        assert.deepEqual(table.missingAgentTools, []);
    });

    it("offers a tool only to an agent that lists it", () => {
        assert.deepEqual(route().managedCatalogTools, []);
        assert.equal(route().routeFor("ticket_lookup").route, "refuse");
        // The worker does not have the tool, but the agent lists it.
        assert.equal(route({ registeredTools: [{ name: "ticket_lookup", source: "sandbox" }] }).routeFor("ticket_lookup").route, "managed_read");
    });

    it("runs a tool as a writer if the sandbox or the worker says so, or if nobody says anything", () => {
        const unmarked = { name: LOOKUP.name, inputSchema: LOOKUP.inputSchema };
        for (const [worker, agentTool, expected] of [
            [undefined, LOOKUP, "read"], ["read", LOOKUP, "read"], ["write", LOOKUP, "write"],
            ["read", { ...LOOKUP, executionClass: "write" }, "write"], [undefined, unmarked, "write"], ["read", unmarked, "write"],
        ]) {
            const table = route({ registeredTools: [onWorker({ sandboxExecutionClass: worker })], capabilities: { agentTools: [agentTool] } });
            assert.equal(table.routeFor("ticket_lookup").executionClass, expected);
        }
    });

    it("names the tools of the agent that the sandbox does not have", () => {
        const table = route({
            registeredTools: [onWorker(), { name: "deploy_app", source: "registered" }, { name: "excluded", source: "registered" },
                { name: "only_in_the_old_image", source: "sandbox" }, { name: "excluded_too", source: "sandbox" }, { name: "grep", source: "sandbox" }],
            grants: { allowedTools: null, excludedTools: new Set(["excluded", "custom:excluded_too"]) },
        });
        assert.deepEqual(table.missingAgentTools, [{ name: "deploy_app", reason: "absent", onWorker: true },
            { name: "only_in_the_old_image", reason: "absent", onWorker: false }]);
        assert.deepEqual(table.refusedTools.map(({ name }) => name), ["deploy_app", "excluded"]);
    });

    it("never runs the tool of the image instead of a package tool with the same name", () => {
        const table = route({ registeredTools: [onWorker({ source: "package" })] });
        assert.equal(table.routeFor("ticket_lookup").route, "refuse");
        assert.deepEqual(table.missingAgentTools, [{ name: "ticket_lookup", reason: "absent", onWorker: true }]);
    });

    it("keeps a platform tool of the same name on the worker", () => {
        const table = route({ registeredTools: [{ name: "store_fact", source: "registered" }],
            capabilities: { agentTools: [{ ...LOOKUP, name: "store_fact" }] } });
        assert.equal(table.routeFor("store_fact").route, "system_worker");
        assert.deepEqual(table.managedCatalogTools, []);
    });

    it("a new profile revision can add an agent tool to a sandbox with a pinned tool list", () => {
        const binding = { kind: "dedicated", sandboxId: "box", membershipState: "active", profileSnapshot: { tools: ["bash"] } };
        assert.equal(route({ binding, registeredTools: [onWorker()] }).routeFor("ticket_lookup").route, "managed_read");
    });

    it("never takes the name of a platform tool from an image, also when the turn does not have that tool", () => {
        // Workflows are off: read_workflow is not among the tools of the turn.
        for (const [name, reservedToolNames] of [["read_workflow", []], ["decide", ["decide"]]]) {
            const table = route({ registeredTools: [{ name, source: "sandbox" }], reservedToolNames,
                capabilities: { agentTools: [{ ...LOOKUP, name }], mcpServers: ["wf"], mcpTools: { wf: [{ ...LOOKUP, name }] } }, mcpServers: { wf: {} } });
            assert.equal(table.routeFor(name).route, "refuse", name);
            // The agent has the platform's own tool of this name, so the note names only the one of the MCP server, in full.
            assert.deepEqual([table.managedCatalogTools, table.missingAgentTools], [[], [{ name: `wf/${name}`, reason: "wrong_definition", onWorker: false }]], name);
        }
    });

    it("never takes the name of a built-in tool from an MCP server, and does not count its size", () => {
        const large = { inputSchema: { type: "object", description: "x".repeat(12_300) } };
        for (const name of ["bash", "powershell", "list_powershell", "manage_schedule", "new_built_in"]) {
            const capabilities = { mcpServers: ["m"], mcpTools: { m: [{ name, ...large }, { ...LOOKUP, name: "m-good" }] },
                tools: ["new_built_in"], builtInTools: [{ name: "new_built_in", inputSchema: schema("a") }] };
            const table = route({ mcpServers: { m: {} }, capabilities });
            assert.deepEqual(table.managedCatalogTools.map((tool) => tool.name), ["m-good", "new_built_in"], name);
            assert.deepEqual(table.missingAgentTools, [{ name: `m/${name}`, reason: "wrong_definition", onWorker: false }]);
            assert.deepEqual(route({ mcpServers: { m: { tools: ["good"] } }, capabilities }).missingAgentTools, [], "the agent does not ask for it");
        }
    });

    it("measures the depth of a schema as the catalog does", () => {
        const deep = (levels) => ({ ...LOOKUP, inputSchema: { type: "object", default: JSON.parse(`${"[".repeat(levels)}0${"]".repeat(levels)}`) } });
        for (const [levels, offered] of [[125, ["good", "ticket_lookup"]], [126, ["good"]], [127, ["good"]], [128, ["good"]]]) {
            const table = route({ registeredTools: [onWorker(), { name: "good", source: "sandbox" }], capabilities: { agentTools: [deep(levels), { ...LOOKUP, name: "good" }] } });
            assert.deepEqual(table.managedCatalogTools.map(({ name }) => name), offered, String(levels));
        }
    });

    it("checks the size of an MCP definition that has no input schema", () => {
        const { problems } = checkToolsSandboxToolOffer({ mcpTools: { m: [{ name: "m-a" }, { name: "m-b", annotations: "x".repeat(16 * 1024) }] } });
        assert.deepEqual(problems.map(({ name }) => name), ["m-b"]);
    });

    it("a server is missing only if the sandbox does not have it, not if the session must not use its tools", () => {
        const tickets = { mcpServers: ["tickets"], mcpTools: { tickets: [{ ...LOOKUP, name: "tickets-lookup" }] } };
        const missing = (grants, capabilities = tickets, tools = ["*"]) => route({ mcpServers: { tickets: { tools } }, capabilities, grants: { allowedTools: null, ...grants } }).missingMcpServers;
        const limit = (...names) => ({ sandboxToolLimit: new Set(names) });
        const exclude = (...names) => ({ excludedTools: new Set(names) });
        assert.deepEqual(missing({}), []);
        assert.deepEqual(missing(limit("other")), []);
        assert.deepEqual(missing(exclude("custom:tickets-lookup")), []);
        assert.deepEqual(missing({}, { ...tickets, mcpTools: {} }), ["tickets"], "a server without tools");
        for (const [grants, tools, expected] of [
            [{}, ["*"], ["tickets"]], [limit("tickets/lookup"), ["*"], ["tickets"]], [limit("other"), ["*"], []],
            [{}, ["lookup"], ["tickets"]], [limit("tickets/lookup"), ["lookup"], ["tickets"]], [limit("tickets-close"), ["lookup"], []], [exclude("tickets/lookup"), ["lookup"], []],
        ]) assert.deepEqual(missing(grants, {}, tools), expected, JSON.stringify([[...(grants.sandboxToolLimit ?? grants.excludedTools ?? [])], tools]));
    });

    const wrong = {
        "a schema that is not one": { ...LOOKUP, inputSchema: { type: "object", required: 42 } },
        "no schema": { name: "ticket_lookup" },
        "a schema that is no object": { ...LOOKUP, inputSchema: { type: "string" } },
        "a schema that is too deep": { ...LOOKUP, inputSchema: { type: "object", default: JSON.parse("[".repeat(300) + "]".repeat(300)) } },
        "a long description": { ...LOOKUP, description: "x".repeat(8 * 1024 + 1) },
        "a large schema": { ...LOOKUP, inputSchema: { type: "object", description: "x".repeat(16 * 1024) } },
        "a wrong class": { ...LOOKUP, executionClass: "maybe" },
    };
    for (const [label, definition] of Object.entries(wrong)) {
        it(`ignores ${label} if the agent does not list the tool, and names the tool if it does`, () => {
            const capabilities = { agentTools: [definition, { ...LOOKUP, name: "good" }] };
            const good = { name: "good", source: "sandbox" };
            const unlisted = route({ registeredTools: [good], capabilities });
            assert.deepEqual([unlisted.managedCatalogTools.map(({ name }) => name), unlisted.missingAgentTools], [["good"], []]);
            const listed = route({ registeredTools: [good, onWorker({ sandboxExecutionClass: "read" })], capabilities });
            assert.deepEqual(listed.managedCatalogTools.map(({ name }) => name), ["good"]);
            assert.deepEqual(listed.missingAgentTools, [{ name: "ticket_lookup", reason: "wrong_definition", onWorker: true }]);
        });
    }

    it("counts a tool that is defined twice as wrong, and accepts a schema of an older draft", () => {
        const older = { ...LOOKUP, inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { a: { type: "array", items: [{ type: "string" }] } } } };
        assert.deepEqual(checkToolsSandboxToolOffer({ agentTools: [older] }).problems, []);
        assert.deepEqual(checkToolsSandboxToolOffer({ agentTools: [LOOKUP, LOOKUP] }),
            { agentTools: [], mcpTools: {}, problems: [{ name: "ticket_lookup", reason: "is defined more than once" }] });
    });

    it("leaves out one wrong tool of an MCP server, also if the agent names its tools", () => {
        for (const tools of [["*"], ["lookup", "close"]]) {
            const table = route({ mcpServers: { tickets: { tools } }, capabilities: { mcpServers: ["tickets"],
                mcpTools: { tickets: [{ ...LOOKUP, name: "tickets-lookup" }, { ...LOOKUP, name: "tickets-close", inputSchema: { type: "object", required: 42 } }] } } });
            assert.deepEqual(table.managedCatalogTools.map(({ name }) => name), ["tickets-lookup"]);
            assert.deepEqual(table.missingAgentTools, [{ name: "tickets-close", reason: "wrong_definition", onWorker: false }]);
        }
        const none = route({ mcpServers: { tickets: { tools: ["close"] } }, capabilities: { mcpServers: ["tickets"],
            mcpTools: { tickets: [{ name: "tickets-close", inputSchema: { type: "object", required: 42 } }] } } });
        assert.deepEqual(none.managedCatalogTools, []);
    });

    it("refuses only an offer that is too large as a whole", () => {
        const many = (count, description = "") => Array.from({ length: count }, (_, index) => ({ ...LOOKUP, name: `t${index}`, description }));
        for (const [capabilities, message] of [
            [{ agentTools: many(TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS + 1) }, /offers 257 agent and MCP tools; at most 256/],
            [{ agentTools: many(200), mcpServers: ["m"], mcpTools: { m: many(57) } }, /offers 257 agent and MCP tools; at most 256/],
            [{ agentTools: many(100, "x".repeat(15_000)) }, new RegExp(`at most ${TOOLS_SANDBOX_MAX_ALL_TOOL_DEFINITIONS_BYTES} are allowed`)],
        ]) {
            assert.throws(() => route({ capabilities }), (error) => error.code === "INVALID_INPUT" && message.test(error.message));
        }
        assert.equal(route({ capabilities: { agentTools: many(TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS) } }).mode, "managed");
    });

    it("counts only the tools that the session may use against the size of the catalog", () => {
        const large = { ...LOOKUP, inputSchema: { type: "object", description: "x".repeat(12_300) } };
        const offer = { registeredTools: [onWorker(), { name: "good", source: "sandbox" }],
            mcpServers: { m: {} }, capabilities: { agentTools: [large, { ...LOOKUP, name: "good" }], mcpServers: ["m"], mcpTools: { m: [{ ...large, name: "m-large" }] },
                tools: ["bash"], builtInTools: [{ ...large, name: "bash" }] } };
        assert.throws(() => route(offer), /exceeds executor maxCatalogBytes budget/);
        for (const grants of [
            { allowedTools: null, excludedTools: new Set(["custom:ticket_lookup", "custom:m-large", "custom:bash"]) },
            { allowedTools: null, excludedTools: new Set(["ticket_lookup", "m-large", "bash"]) },
            { allowedTools: null, sandboxToolLimit: new Set(["read_facts", "good"]) },
            { allowedTools: null, sandboxToolLimit: new Set(["custom:good"]) },
        ]) {
            const table = route({ ...offer, grants });
            assert.deepEqual(table.managedCatalogTools.map(({ name }) => name), ["good"]);
            assert.equal(table.routeFor("store_fact").route, "system_worker", "a limit of sandbox tools leaves platform tools alone");
        }
    });

    it("makes the prompt again when the routing or the note changes", () => {
        const input = (extra) => JSON.stringify(buildBindingFingerprintInput({ tools: [], ...extra }));
        assert.notEqual(input({ toolsSandboxRouting: "a" }), input({ toolsSandboxRouting: "b" }));
        assert.equal(input({}), input({ toolsSandboxRouting: undefined }));
        const classes = (executionClass) => route({ registeredTools: [onWorker()], capabilities: { agentTools: [{ ...LOOKUP, executionClass }] } });
        assert.equal(classes("read").catalogDigest, classes("write").catalogDigest);
        assert.notEqual(classes("read").fingerprint, classes("write").fingerprint);
    });
});
