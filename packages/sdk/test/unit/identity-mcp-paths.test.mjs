/**
 * runAsMeAdmittingPaths: which Run-as-me paths reach a deployment MCP server, and which guard closes each other path.
 * A named agent reaches a server, as a root or as a child, only when it may run as you, declares the server, and
 * allowedAgents admits it.
 *
 * Run: node --test test/unit/identity-mcp-paths.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { runAsMeAdmittingPaths } from "../../dist/identity-mcp-paths.js";
import { declareTestMcpMethods, registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";

registerRunAsMeIdentities();
const method = (visibleTo) => ({ read: { visibleTo, runAs: "inherit" } });
declareTestMcpMethods({ userapi: method(["user"]), wiki: method(["default", "user"]), rw: method(["default"]) });

const ME_ONLY_RESTRICTED = { allowedAgents: ["assistant"] };

test("an eligible admitted agent reaches a user-only server as a root and as a child; Generic says why not", () => {
    const out = runAsMeAdmittingPaths("userapi", { userapi: ME_ONLY_RESTRICTED }, [{ name: "assistant", eligible: true, mcpServers: ["userapi"] }], "user");
    assert.deepEqual(out.paths, [{ path: "root-named", agent: "assistant" }, { path: "child", agent: "assistant" }]);
    assert.ok(out.blocked.some((b) => b.startsWith("root-generic: no base agent declares it")));
});

test("the guards contradict: the only admitted agent cannot run as you, so no path reaches the server, and each guard is named", () => {
    const out = runAsMeAdmittingPaths("userapi", { userapi: ME_ONLY_RESTRICTED },
        [{ name: "assistant", mcpServers: ["userapi"] }, { name: "analyst", eligible: true, mcpServers: ["userapi"] },
            { name: "base", base: true, mcpServers: ["userapi"] }], "user");
    assert.deepEqual(out.paths, []);
    assert.deepEqual(out.blocked, [
        "root-generic: allowedAgents [assistant] admits no Generic session, which has no bound agent",
        "root-named, child: assistant cannot run with this identity",
        "root-named, child: allowedAgents [assistant] does not admit analyst",
    ]);
});

test("an unrestricted user server in the base map reaches a Generic root; a default server counts only when a base agent inherits it", () => {
    const declared = runAsMeAdmittingPaths("wiki", { wiki: {} }, [{ name: "base", base: true, mcpServers: ["wiki"] }], "user");
    assert.deepEqual(declared.paths, [{ path: "root-generic" }]);
    const def = { wiki: { default: true } };
    assert.deepEqual(runAsMeAdmittingPaths("wiki", def, [{ name: "base", base: true, inheritDefaultMcpServers: true }], "user").paths, [{ path: "root-generic" }]);
    assert.deepEqual(runAsMeAdmittingPaths("wiki", def, [{ name: "base", base: true }], "user").paths, []);
});

test("a cluster-only server and an unknown name have no Run-as-me path", () => {
    assert.deepEqual(runAsMeAdmittingPaths("rw", { rw: { allowedAgents: ["assistant"] } }, [{ name: "assistant", eligible: true, mcpServers: ["rw"] }], "user"),
        { server: "rw", paths: [], blocked: ['no method of it is visible to "user", so no session bound to it keeps it'] });
    assert.deepEqual(runAsMeAdmittingPaths("missing", {}, [], "user").blocked, ["not in the deployment catalog"]);
});

test("system agents never count, and a package agent needs its namespaced shared entry", () => {
    const pkg = { name: "assistant", namespace: "acme", packageId: "p1", packageScope: "shared", eligible: true, mcpServers: ["userapi"] };
    assert.deepEqual(runAsMeAdmittingPaths("userapi", { userapi: ME_ONLY_RESTRICTED },
        [{ name: "assistant", system: true, eligible: true, mcpServers: ["userapi"] }, pkg], "user").paths, []);
    const ns = { userapi: { allowedAgents: ["acme:assistant"] } };
    assert.deepEqual(runAsMeAdmittingPaths("userapi", ns, [pkg], "user").paths,
        [{ path: "root-named", agent: "acme:assistant" }, { path: "child", agent: "acme:assistant" }]);
    assert.deepEqual(runAsMeAdmittingPaths("userapi", ns, [{ ...pkg, packageScope: "user" }], "user").paths, []);
});
