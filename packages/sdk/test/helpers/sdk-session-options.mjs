/**
 * SDK 2 nests session options by area (`tools.definitions`,
 * `permissions.onRequest`, `inference.providers`, ...). Fakes of the Copilot
 * client that record what SessionManager sends read them through this view,
 * under the SDK 1 names their assertions already use, so the assertions keep
 * checking the same values at the paths the real SDK reads.
 */
const PATHS = {
    tools: ["tools", "definitions"],
    availableTools: ["tools", "availableTools"],
    excludedTools: ["tools", "excludedTools"],
    largeOutput: ["tools", "largeOutput"],
    reasoningEffort: ["inference", "reasoningEffort"],
    contextTier: ["inference", "contextTier"],
    onPermissionRequest: ["permissions", "onRequest"],
    onUserInputRequest: ["interaction", "onUserInputRequest"],
    streaming: ["events", "streaming"],
    includeSubAgentStreamingEvents: ["events", "includeSubAgentStreamingEvents"],
    customAgents: ["agents", "definitions"],
    customAgentsLocalOnly: ["agents", "localDiscoveryOnly"],
    excludedBuiltinAgents: ["agents", "excludedBuiltinAgents"],
    skillDirectories: ["skills", "directories"],
    mcpServers: ["mcp", "servers"],
    additionalDirectories: ["filesystem", "additionalDirectories"],
    enableFileHooks: ["hooks", "enableRepositoryHooks"],
    skipCustomInstructions: ["instructions", "skipCustomInstructions"],
    infiniteSessions: ["state", "infiniteSessions"],
};

export function flatSessionOptions(options, resumedSessionId) {
    if (!options || typeof options !== "object") return options;
    // SDK 2 resume options carry no sessionId; it is the resume argument.
    const flat = resumedSessionId === undefined ? { ...options } : { sessionId: resumedSessionId, ...options };
    for (const group of new Set(Object.values(PATHS).map(([group]) => group))) delete flat[group];
    delete flat.inference;
    delete flat.github;
    for (const [name, [group, key]] of Object.entries(PATHS)) {
        const value = options[group]?.[key];
        if (value !== undefined) flat[name] = value;
    }
    if (options.hooks?.handlers !== undefined) flat.hooks = options.hooks.handlers;
    // One BYOK connection per session (byokSessionOptions): its registered
    // model carries the catalog's capability overrides.
    const connection = options.inference?.providers?.[0];
    if (connection) {
        const { name: _name, ...provider } = connection;
        flat.provider = provider;
        const model = options.inference.models?.find(entry => entry.provider === connection.name);
        if (model?.capabilities) flat.modelCapabilities = model.capabilities;
    }
    return flat;
}
