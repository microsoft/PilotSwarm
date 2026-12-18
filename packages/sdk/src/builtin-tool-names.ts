/**
 * The Copilot CLI built-in tools a deployment may name in the worker's toolScopeOverrides. They are built-ins like
 * PilotSwarm's own tools: they run as the default identity, callable from it unless toolScopeOverrides replaces the
 * caller list (identity-registry.ts). This is the policy catalog for those overrides, not a collision list
 * (reserved-tool-names.ts).
 */
export const COPILOT_CLI_BUILTIN_TOOL_NAMES: readonly string[] = Object.freeze([
    "bash", "read_bash", "write_bash", "stop_bash", "list_bash",
    "view", "create", "edit", "grep", "rg", "glob", "apply_patch",
    "web_fetch", "task", "sql", "skill",
]);
