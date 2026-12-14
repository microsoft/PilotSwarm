/**
 * runAsMeAdmittingPaths: which Run-as-me paths reach a deployment MCP server, and which guard closes each other path.
 *
 * Run: node --test test/unit/identity-mcp-paths.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { runAsMeAdmittingPaths } from "../../dist/identity-mcp-paths.js";

const ME_ONLY_RESTRICTED = { identityContexts: ["me"], allowedAgents: ["assistant"] };
const AGENTS = [
    { name: "assistant", mcpServers: ["userapi", "open"] },
    { name: "analyst", mcpServers: ["open"] },
];

test("a user-only server limited to a named agent is reached only by that agent's child; both root paths say why not", () => {
    const out = runAsMeAdmittingPaths("userapi", { userapi: ME_ONLY_RESTRICTED }, AGENTS);
    assert.deepEqual(out.paths, [{ path: "child", agent: "assistant" }]);
    assert.ok(out.blocked.some((b) => b.startsWith("root-generic: no base agent declares it")));
    assert.ok(out.blocked.some((b) => b.startsWith("root-named: Run-as-me roots are Generic-only")));
});

test("a user-only server no admitted agent declares has no path, and every guard is named", () => {
    const out = runAsMeAdmittingPaths("userapi", { userapi: ME_ONLY_RESTRICTED },
        [{ name: "analyst", mcpServers: ["userapi"] }, { name: "base", base: true, mcpServers: ["userapi"] }]);
    assert.deepEqual(out.paths, []);
    assert.ok(out.blocked.includes("root-generic: allowedAgents [assistant] admits no Generic session, which has no bound agent"));
    assert.ok(out.blocked.includes("child: allowedAgents [assistant] does not admit analyst"));
});

test("an unrestricted user server in the base map reaches a Generic root; a default server counts only when a base agent inherits it", () => {
    const declared = runAsMeAdmittingPaths("wiki", { wiki: { identityContexts: ["cluster", "me"] } }, [{ name: "base", base: true, mcpServers: ["wiki"] }]);
    assert.deepEqual(declared.paths, [{ path: "root-generic" }]);
    const def = { wiki: { identityContexts: ["me"], default: true } };
    assert.deepEqual(runAsMeAdmittingPaths("wiki", def, [{ name: "base", base: true, inheritDefaultMcpServers: true }]).paths, [{ path: "root-generic" }]);
    assert.deepEqual(runAsMeAdmittingPaths("wiki", def, [{ name: "base", base: true }]).paths, []);
});

test("a cluster-only server and an unknown name have no Run-as-me path", () => {
    assert.deepEqual(runAsMeAdmittingPaths("rw", { rw: { allowedAgents: ["assistant"] } }, AGENTS),
        { server: "rw", paths: [], blocked: ['identityContexts has no "me", so no Run-as-me session keeps it'] });
    assert.deepEqual(runAsMeAdmittingPaths("missing", {}, AGENTS).blocked, ["not in the deployment catalog"]);
});

test("a named root path opens only for an agent the deployment allows as a Run-as-me root", () => {
    const out = runAsMeAdmittingPaths("userapi", { userapi: ME_ONLY_RESTRICTED }, AGENTS, { namedRootAgents: ["assistant"] });
    assert.deepEqual(out.paths, [{ path: "root-named", agent: "assistant" }, { path: "child", agent: "assistant" }]);
});

test("system agents never count, and a package agent needs its namespaced shared entry", () => {
    const pkg = { name: "assistant", namespace: "acme", packageId: "p1", packageScope: "shared", mcpServers: ["userapi"] };
    assert.deepEqual(runAsMeAdmittingPaths("userapi", { userapi: ME_ONLY_RESTRICTED },
        [{ name: "assistant", system: true, mcpServers: ["userapi"] }, pkg]).paths, []);
    assert.deepEqual(runAsMeAdmittingPaths("userapi", { userapi: { identityContexts: ["me"], allowedAgents: ["acme:assistant"] } }, [pkg]).paths,
        [{ path: "child", agent: "acme:assistant" }]);
    assert.deepEqual(runAsMeAdmittingPaths("userapi", { userapi: { identityContexts: ["me"], allowedAgents: ["acme:assistant"] } },
        [{ ...pkg, packageScope: "user" }]).paths, []);
});
