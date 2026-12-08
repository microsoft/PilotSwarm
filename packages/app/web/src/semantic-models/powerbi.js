const GUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MODEL_PATH = new RegExp(`^/groups/(${GUID})/(?:datasets|semanticmodels)/(${GUID})(?:/details)?/?$`, "i");
const TENANT_ID = new RegExp(`^${GUID}$`, "i");
const HOSTS = new Set(["app.powerbi.com", "app.fabric.microsoft.com"]);
export const MAX_SEMANTIC_MODELS = 50;

export function parsePowerBiModelLink(link) {
    let url;
    try { url = new URL(String(link).trim()); }
    catch { throw new Error("Paste a full Power BI or Fabric semantic model URL."); }
    if (url.protocol !== "https:" || !HOSTS.has(url.hostname) || url.username || url.password || url.port || url.hash) {
        throw new Error("Use an HTTPS semantic model link from app.powerbi.com or app.fabric.microsoft.com.");
    }
    const match = MODEL_PATH.exec(url.pathname);
    if (!match) {
        throw new Error("Open the semantic model and copy its /groups/<workspace-id>/datasets/<model-id> link. Report, sharing and My workspace links cannot identify a model.");
    }
    const tenants = url.searchParams.getAll("ctid");
    if (tenants.length > 1 || (tenants.length === 1 && !TENANT_ID.test(tenants[0]))) {
        throw new Error("The link's ctid must be a single tenant GUID.");
    }
    const workspaceId = match[1].toLowerCase();
    const semanticModelId = match[2].toLowerCase();
    const tenantName = tenants[0]?.toLowerCase();
    const canonical = new URL(`https://${url.hostname}/groups/${workspaceId}/datasets/${semanticModelId}/details`);
    if (tenantName) canonical.searchParams.set("ctid", tenantName);
    return {
        id: `${tenantName || "myorg"}:${workspaceId}:${semanticModelId}`,
        url: canonical.href,
        request: { operation: "ConnectFabric", workspaceId, semanticModelId, ...(tenantName ? { tenantName } : {}) },
    };
}

export function createSemanticModel({ name, url, serverName = "powerbi-modeling-mcp" }) {
    const parsed = parsePowerBiModelLink(url);
    const label = String(name || "").trim();
    const server = String(serverName).trim();
    if (!label || label.length > 100 || /[\u0000-\u001f\u007f]/.test(label)) {
        throw new Error("Enter a display name of 1-100 characters without control characters.");
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(server)) {
        throw new Error("Enter the configured MCP server name (letters, numbers, dots, underscores or hyphens).");
    }
    return { id: parsed.id, name: label, url: parsed.url, serverName: server };
}

export function saveSemanticModel(models, draft, editingId = null) {
    const model = createSemanticModel(draft);
    if (editingId && !models.some(item => item.id === editingId)) {
        throw new Error("This saved model was removed. Cancel editing and add it again.");
    }
    if (models.some(item => item.id === model.id && item.id !== editingId)) {
        throw new Error("This semantic model is already saved. Edit the existing entry instead.");
    }
    if (!editingId && models.length >= MAX_SEMANTIC_MODELS) {
        throw new Error(`You can save up to ${MAX_SEMANTIC_MODELS} semantic models.`);
    }
    return editingId ? models.map(item => item.id === editingId ? model : item) : [...models, model];
}

export function semanticModelConnectionPrompt(model) {
    const saved = createSemanticModel(model);
    const { request } = parsePowerBiModelLink(saved.url);
    return [
        `Connect to this semantic model using the configured ${saved.serverName} MCP server's connection_operations tool.`,
        "Use these exact arguments:",
        JSON.stringify({ request }, null, 2),
        "Only connect; do not query, refresh, modify or delete model data or metadata.",
        "If the configured server is not available, report that prerequisite; do not install a server or change MCP configuration.",
        "Do not accept an EULA or change authentication on my behalf. Report any required consent or sign-in.",
        "Report the actual tool result, including the returned connectionName or the error. Use that explicit connectionName for subsequent requests, not the last-used connection.",
    ].join("\n");
}

export async function connectSemanticModel(transport, sessionId, model) {
    if (!sessionId) throw new Error("Choose an agent session for the connection request.");
    return transport.sendMessage(sessionId, semanticModelConnectionPrompt(model), { enqueueOnly: true });
}
