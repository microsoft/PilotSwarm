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

export function parseSemanticModelInput(input) {
    const mode = input.mode || "link";
    if (mode === "link") return parsePowerBiModelLink(input.url);
    if (!["ids", "names"].includes(mode)) throw new Error("Choose a model link, IDs, or workspace and model names.");
    const tenantName = String(input.tenantName || "").trim();
    if (tenantName && !TENANT_ID.test(tenantName)) throw new Error("Enter a tenant GUID, or leave it empty for myorg.");
    const fields = mode === "ids" ? ["workspaceId", "semanticModelId"] : ["workspaceName", "semanticModelName"];
    const values = fields.map(key => String(input[key] || "").trim());
    if (values.some(value => mode === "ids" ? !TENANT_ID.test(value) : !value || value.length > 100 || /[\u0000-\u001f\u007f]/.test(value))) {
        throw new Error(mode === "ids" ? "Enter workspace and semantic model GUIDs." : "Enter exact workspace and semantic model names (1-100 characters each).");
    }
    if (mode === "ids") {
        return parsePowerBiModelLink(`https://app.powerbi.com/groups/${values[0]}/datasets/${values[1]}/details${tenantName ? `?ctid=${tenantName}` : ""}`);
    }
    const request = { operation: "ConnectFabric", workspaceName: values[0], semanticModelName: values[1],
        ...(tenantName ? { tenantName: tenantName.toLowerCase() } : {}) };
    return { id: JSON.stringify([tenantName.toLowerCase() || "myorg", ...values]), url: "", request };
}

export function createSemanticModel(input) {
    const { name, serverName = "powerbi-modeling-mcp" } = input;
    const parsed = parseSemanticModelInput(input);
    const label = String(name || "").trim();
    const server = String(serverName).trim();
    if (!label || label.length > 100 || /[\u0000-\u001f\u007f]/.test(label)) {
        throw new Error("Enter a display name of 1-100 characters without control characters.");
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(server)) {
        throw new Error("Enter the configured MCP server name (letters, numbers, dots, underscores or hyphens).");
    }
    const mode = input.mode || "link";
    return { id: parsed.id, name: label, url: parsed.url, serverName: server,
        mode, enabledByDefault: input.enabledByDefault !== false,
        ...(mode !== "link" ? Object.fromEntries(Object.entries(parsed.request).filter(([key]) => key !== "operation")) : {}) };
}

export function semanticModelPreset(input) {
    const model = createSemanticModel(input);
    return { id: `powerbi:${model.id}`, name: model.name, serverName: model.serverName,
        toolName: "connection_operations", arguments: { request: parseSemanticModelInput(model).request },
        enabledByDefault: model.enabledByDefault, metadata: { kind: "powerbi-semantic-model", model } };
}

export function modelFromPreset(preset) {
    const model = createSemanticModel({ ...preset.metadata.model, name: preset.name,
        serverName: preset.serverName, enabledByDefault: preset.enabledByDefault });
    const expected = parseSemanticModelInput(model).request;
    const actual = preset.arguments?.request;
    if (preset.id !== `powerbi:${model.id}` || preset.toolName !== "connection_operations"
        || Object.keys(preset.arguments || {}).length !== 1 || !actual || typeof actual !== "object"
        || Object.keys(actual).length !== Object.keys(expected).length
        || Object.entries(expected).some(([key, value]) => actual[key] !== value)) {
        throw new Error("A saved semantic-model preset is inconsistent. Correct it through the MCP preset API before editing this catalog.");
    }
    return model;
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
    const { request } = parseSemanticModelInput(saved);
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

export async function discoverSemanticModels(transport, sessionId, { workspaceName, tenantName, serverName }) {
    if (!sessionId) throw new Error("Choose an agent session for model discovery.");
    const model = createSemanticModel({ mode: "names", name: "Discovery", workspaceName,
        semanticModelName: "Discovery", tenantName, serverName });
    const dataSource = `powerbi://api.powerbi.com/v1.0/${model.tenantName || "myorg"}/${encodeURIComponent(model.workspaceName)}`;
    return transport.sendMessage(sessionId, [
        `List accessible semantic models in this workspace using the configured ${model.serverName} MCP server.`,
        "Call connection_operations with these arguments:",
        JSON.stringify({ request: { operation: "Connect", connectionString: `Data Source=${dataSource};` } }),
        'Use the returned explicit connectionName in database_operations with operation "List". Never use an unrelated last-used connection.',
        "Return model names and IDs in chat so I can add selected models to my catalog. Enumerate only; do not query data, refresh, modify, or delete anything.",
        "Do not install servers, accept an EULA, or change authentication. Report missing permissions, XMLA support, server setup, or consent requirements.",
    ].join("\n"), { enqueueOnly: true });
}
