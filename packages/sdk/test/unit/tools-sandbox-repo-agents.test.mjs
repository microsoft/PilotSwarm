import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSkillFile } from "../../dist/workspace-loads.js";
import { resolveRepoAdoption } from "../../dist/workspace-repo-agents.js";

const STANDARD = ["bash", "read_bash", "stop_bash", "list_bash", "view", "create", "edit", "grep", "glob", "web_fetch"];
const GPT = ["bash", "read_bash", "stop_bash", "list_bash", "view", "apply_patch", "rg", "glob", "web_fetch"];

/** What an agent file with this tool list gets in a sandbox with these built-in tools; null without a sandbox. */
function adopt(tools, sandboxTools) {
    const list = tools === undefined ? "" : `tools: ${JSON.stringify(tools)}\n`;
    const { customAgents, report } = resolveRepoAdoption({
        scan: { agents: [{ file: "a.agent.md", content: `---\nname: a\n${list}---\nDo it.\n` }], skills: [], skipped: [] },
        adopt: { agents: true, skills: false, instructions: false }, attachPath: "/ws/a", nativeTasks: true, sessionModel: "m",
        pilotswarmToolNames: new Set(["store_fact", "task"]), reservedAgentNames: new Set(),
        ...(sandboxTools ? { sandboxBuiltInTools: new Set(sandboxTools) } : {}),
    });
    return { tools: customAgents[0]?.tools ?? null, why: report.skipped.map((one) => one.reason).join("; ") };
}

test("in a sandbox, the group names of the CLI become the tools that the session has", () => {
    const shell = ["bash", "read_bash", "stop_bash", "list_bash"];
    // What Copilot CLI 1.0.112 gave an agent with one such name on the Worker: [name, other models, GPT models].
    for (const [name, standard, gpt] of [
        ["execute", shell, shell], ["shell", shell, shell], ["Bash", shell, shell], ["EXECUTE", shell, shell], ["runCommands", shell, shell],
        ["read", ["view"], ["view"]], ["NotebookRead", ["view"], ["view"]], ["view", ["view"], ["view"]],
        ["edit", ["create", "edit"], ["apply_patch"]], ["Write", ["create", "edit"], ["apply_patch"]], ["create", ["create"], ["apply_patch"]],
        ["editFiles", ["edit"], ["apply_patch"]], ["search", ["grep", "glob"], ["rg", "glob"]], ["codebase", ["grep", "glob"], ["rg", "glob"]],
        ["Grep", ["grep"], ["rg"]], ["glob", ["glob"], ["glob"]], ["WebFetch", ["web_fetch"], ["web_fetch"]],
    ]) {
        assert.deepEqual(adopt([name], STANDARD).tools, standard, name);
        assert.deepEqual(adopt([name], GPT).tools, gpt, name);
    }
    assert.deepEqual(adopt(["*"], STANDARD).tools.sort(), [...STANDARD].sort());
    assert.deepEqual(adopt(undefined, GPT).tools.sort(), [...GPT].sort(), "no list: every tool, as on the Worker");
});

test("an agent never gets a tool that the session does not have, a PilotSwarm tool or task", () => {
    assert.deepEqual(adopt(["read", "edit", "store_fact", "task", "agent", "todo", "mcp/x"], ["view"]), {
        tools: ["view"],
        why: "adopted without: edit (not in this sandbox), store_fact (PilotSwarm tool), task (PilotSwarm tool), agent (not in this sandbox), todo (not in this sandbox), mcp/x (MCP tool)",
    });
    assert.deepEqual(adopt(["Task", "powershell"], STANDARD), { tools: null, why: "no usable tools: Task (not in this sandbox), powershell (not in this sandbox)" });
});

test("on the Worker, the CLI reads the names itself", () => {
    assert.deepEqual(adopt(["read", "Execute"]).tools, ["read", "Execute"]);
    assert.equal(adopt(undefined).tools, null);
});

test("a description over several lines ends at the next key or at a comment line, and an indented # is text", () => {
    const description = (lines) => parseSkillFile("f", `---\n${lines}\n---\nBody.\n`).description;
    for (const mark of [">", ">-", "|", "|-"]) {
        assert.equal(description(`description: ${mark}\n  Fix issue\n  # 42 first.\n# A comment.\nversion: 1`), mark[0] === ">" ? "Fix issue # 42 first." : "Fix issue\n# 42 first.", mark);
    }
    assert.equal(description("description: Short.\nmetadata:\n  description: Not this."), "Short.");
});
