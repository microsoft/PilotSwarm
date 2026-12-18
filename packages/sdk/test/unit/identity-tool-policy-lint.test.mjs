// Structural lint. Identity code may only swap credentials or apply the deny list; the tool policy module is
// the one place that decides which tools a Run-as-me session gets. This test fails when any other source line filters
// or lists tools on an identity condition, or when an identity source file carries its own list of tool names.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const POLICY = "identity-tool-policy.ts";

// A line is identity-conditional when it branches on the Run-as-me state.
const IDENTITY_CONDITION = /identityRestricted|identityTree(Canvas|Facts|Workflows)\b|isIdentity\w*Session|_identityRestrictedSession|mode\s*===\s*["']user["']/;
// A line shapes a tool set when it names a tool list, a limit, a ceiling or an allowlist.
const TOOL_SHAPING = /\btools\b|toolNames|ToolNames|ToolLimit|toolLimit|toolCeiling|ToolCeiling|[Aa]llowlist|excludedTools|staticTool/;

// The only identity-conditional lines that touch tools outside the policy module. Each is a credential swap, a
// deny-list or policy application, or the removal of a whole channel that holds no tool list of its own.
const ALLOWED = [
    ["session-manager.ts", "identityOwnerTokenToolNames()", "credential swap: offer the delegated tools this worker registered"],
    ["session-manager.ts", "const attached = isServiceSession || isTunerSession || (identityRestricted && !identityOwnSelections)",
        "capability attachment: only the session's own selections, narrowed to deployment MCP servers of the me context (identityMcpSelections); no tool"],
    ["session-manager.ts", "const sessionToolAllowlist = identityRestricted", "applies identityToolPolicy"],
    ["managed-session.ts", "return guardToolIdentityHandlers(tools,",
        "tool identity check (tool-identity-check.ts) for every session; in a Run-as-me session an undeclared binding is left to identityToolPolicy"],
];

function sourceFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
    });
}

function codeLines(file) {
    return fs.readFileSync(file, "utf8").split("\n").map((text, index) => ({ text, line: index + 1 }))
        .filter(({ text }) => !/^\s*(\/\/|\*|\/\*)/.test(text));
}

test("LINT no identity-conditional tool filtering outside the identity tool policy", () => {
    const offenders = [];
    const used = new Set();
    for (const file of sourceFiles(SRC)) {
        const rel = path.relative(SRC, file);
        if (path.basename(file) === POLICY) continue;
        for (const { text, line } of codeLines(file)) {
            if (!IDENTITY_CONDITION.test(text) || !TOOL_SHAPING.test(text)) continue;
            const allowed = ALLOWED.find(([name, snippet]) => path.basename(file) === name && text.includes(snippet));
            if (allowed) { used.add(allowed[1]); continue; }
            offenders.push(`${rel}:${line}: ${text.trim().slice(0, 160)}`);
        }
    }
    assert.deepEqual(offenders, [], "identity-conditional tool filtering belongs in identityToolPolicy / toolCredentialClass");
    assert.deepEqual(ALLOWED.map(([, snippet]) => snippet).filter(snippet => !used.has(snippet)), [],
        "every allowed site still exists (remove stale entries)");
});

test("LINT no identity source file keeps its own list of tool names", () => {
    const offenders = [];
    const identityFiles = sourceFiles(SRC).filter(file => /(^|\/)identity-[^/]+\.ts$/.test(file) && !file.includes(`${path.sep}migrations${path.sep}`) && path.basename(file) !== POLICY);
    // A literal array or Set with two or more snake_case strings is a tool list.
    const LIST = /(\[|new Set\(\[)\s*"[a-z][a-z0-9]*_[a-z0-9_]+"\s*,\s*"[a-z][a-z0-9]*_[a-z0-9_]+"/;
    for (const file of identityFiles) {
        for (const { text, line } of codeLines(file)) {
            if (LIST.test(text)) offenders.push(`${path.relative(SRC, file)}:${line}: ${text.trim().slice(0, 160)}`);
        }
    }
    assert.deepEqual(offenders, [], "tool lists belong in identity-tool-policy.ts");
});

test("LINT the removed per-path identity lists stay removed", () => {
    const all = sourceFiles(SRC).map(file => fs.readFileSync(file, "utf8")).join("\n");
    for (const name of ["IDENTITY_WORKFLOW_TOOLS", "IDENTITY_CANVAS_TREE_TOOLS", "IDENTITY_SCRIPT_BROKERED_TOOLS",
        "isIdentityScriptBrokeredTool", "IDENTITY_CANVAS_UNSUPPORTED_TOOLS", "IDENTITY_FACTS_DISABLED_TOOLS",
        "IDENTITY_FACTS_TREE_TOOLS", "IDENTITY_SESSION_CREDENTIAL_TOOLS", "IDENTITY_WORKFLOW_TREE_TOOLS", "isIdentityFactsDisabledTool",
        "isIdentitySessionToolAllowed", "isIdentityWorkflowTool",
        // The inert identityScope metadata, replaced by binding-keyed tool identity declarations.
        "IdentityScope", "declareToolIdentityScopes", "toolIdentityScope", "declaredToolIdentityScopes", "AMBIENT_DIRECT_TOOLS"]) {
        assert.equal(new RegExp(`\\b${name}\\b`).test(all), false, `${name} is back`);
    }
});
