import React from "react";
import { createPortal } from "react-dom";
import { dialogKey, useControllerSelector } from "pilotswarm/ui-react";
import { selectWorkflowInputNote } from "pilotswarm/ui-core";
import { connectSemanticModel, discoverSemanticModels, modelFromPreset, parseSemanticModelInput, saveSemanticModel, semanticModelPreset } from "./powerbi.js";
import "./semantic-models.css";

const EMPTY_DRAFT = { name: "", url: "", mode: "link", serverName: "powerbi-modeling-mcp", enabledByDefault: true,
    workspaceId: "", semanticModelId: "", workspaceName: "", semanticModelName: "", tenantName: "" };
const TERMINAL = new Set(["completed", "cancelled", "failed", "deleted"]);
const isModel = preset => preset.metadata?.kind === "powerbi-semantic-model";
const scopeLabel = scope => scope === "shared" ? "Everyone" : "Only me";
function checkCatalog(catalog) {
    for (const scope of ["shared", "user"]) {
        if (!Array.isArray(catalog?.[scope]?.presets) || typeof catalog[scope].revision !== "string") throw new Error("Invalid MCP catalog response.");
        catalog[scope].presets.filter(isModel).forEach(modelFromPreset);
    }
    return catalog;
}

export function SemanticModelsDialog({ controller, onClose }) {
    const state = useControllerSelector(controller, value => value);
    const [catalog, setCatalog] = React.useState(null);
    const [draft, setDraft] = React.useState(EMPTY_DRAFT);
    const [scope, setScope] = React.useState("user");
    const [viewScope, setViewScope] = React.useState("all");
    const [search, setSearch] = React.useState("");
    const [editing, setEditing] = React.useState(null);
    const [removing, setRemoving] = React.useState(null);
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const busyRef = React.useRef(false);
    const [sessionId, setSessionId] = React.useState(state.sessions.activeSessionId || "");
    const [discovery, setDiscovery] = React.useState({ workspaceName: "", tenantName: "" });
    const ref = React.useRef(null);
    const titleId = React.useId();
    const helpId = React.useId();
    React.useEffect(() => {
        const dialog = ref.current, previous = document.activeElement;
        dialog.showModal();
        let active = true;
        controller.transport.listMcpPresets().then(checkCatalog).then(value => {
            if (active) setCatalog(value);
        }).catch(cause => { if (active) setError(`Could not load models: ${cause.message}`); });
        return () => { active = false; dialog.close(); if (previous?.isConnected) previous.focus(); };
    }, [controller]);

    const run = async action => {
        if (busyRef.current) return false;
        busyRef.current = true; setBusy(true); setError(""); setNotice("");
        try { await action(); return true; }
        catch (cause) { setError(cause.message || String(cause)); return false; }
        finally { busyRef.current = false; setBusy(false); }
    };
    const reload = () => run(async () => setCatalog(checkCatalog(await controller.transport.listMcpPresets())));
    const write = async (targetScope, presets) => {
        const result = await controller.transport.setMcpPresets({ scope: targetScope, presets, expectedRevision: catalog[targetScope].revision });
        setCatalog(previous => ({ ...previous, [targetScope]: result }));
        setNotice(`Models saved for ${scopeLabel(targetScope).toLowerCase()}.`);
    };
    const resetDraft = () => { setDraft(EMPTY_DRAFT); setEditing(null); };
    const change = (key, value) => { setDraft(previous => ({ ...previous, [key]: value })); setError(""); setNotice(""); };
    const writable = targetScope => targetScope === "user" || catalog?.canManageShared === true;
    const entries = catalog ? ["shared", "user"].flatMap(entryScope => catalog[entryScope].presets.filter(isModel)
        .map(preset => ({ model: modelFromPreset(preset), scope: entryScope, key: `${entryScope}:${preset.id}` }))) : [];
    const visible = entries.filter(entry => (viewScope === "all" || entry.scope === viewScope)
        && JSON.stringify(entry.model).toLowerCase().includes(search.trim().toLowerCase()));
    let parsed = null, linkError = "";
    if (draft.url || draft.workspaceId || draft.semanticModelId || draft.workspaceName || draft.semanticModelName) {
        try { parsed = parseSemanticModelInput(draft); } catch (cause) { linkError = cause.message; }
    }
    const sessions = Object.values(state.sessions.byId).filter(session => !session.isGroup && !session.isSystem
        && session.sessionKind !== "workflow" && !TERMINAL.has(session.status) && !selectWorkflowInputNote(state, session.sessionId));
    const target = sessions.find(session => session.sessionId === sessionId);
    const save = event => {
        event.preventDefault();
        run(async () => {
            if (!writable(scope)) throw new Error("Only administrators can change everyone's models.");
            const next = saveSemanticModel(entries.filter(entry => entry.scope === scope).map(entry => entry.model), draft, editing?.id);
            await write(scope, [...catalog[scope].presets.filter(preset => !isModel(preset)), ...next.map(semanticModelPreset)]);
            resetDraft();
        });
    };
    const connect = model => run(async () => {
        const selected = { id: target.sessionId, title: target.title || target.sessionId };
        await connectSemanticModel(controller.transport, selected.id, model);
        setNotice(`Connection request queued for ${selected.title}. Check that session for the MCP result; queued does not mean connected.`);
    });

    return createPortal(<dialog ref={ref} className="ps-semantic-models" aria-labelledby={titleId} aria-describedby={helpId}
        onCancel={event => { event.preventDefault(); if (!busyRef.current) onClose(); }}
        onKeyDown={event => { dialogKey(event, ref.current); event.stopPropagation(); }}>
        <header><h2 id={titleId}>Semantic models</h2>
            <button type="button" className="ps-mini-button" onClick={onClose} disabled={busy} aria-label="Close semantic models">Close</button>
        </header>
        <p id={helpId}>Add any accessible Power BI/Fabric semantic model to your personal or shared MCP catalog.
            Enabled entries are available to agents through <code>list_mcp_presets</code> by default.
            No credentials, server installation, new permissions, or automatic connection.</p>
        {!catalog && !error && <p role="status">Loading saved models...</p>}
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        <button type="button" className="ps-mini-button" disabled={busy} onClick={reload}>Reload models</button>
        {catalog && !catalog.user.presets.length && state.ui.semanticModels?.length > 0 && <button type="button"
            className="ps-mini-button" disabled={busy} onClick={() => run(() => write("user", state.ui.semanticModels.map(semanticModelPreset)))}>
            Import existing profile models</button>}
        <form onSubmit={save}>
            <fieldset disabled={!catalog || busy}>
                <legend>{editing ? "Edit saved model" : "Add semantic model"}</legend>
                <div className="ps-semantic-model-grid">
                    <label>Available to<select className="ps-modal-input" aria-label="Available to" value={scope} disabled={Boolean(editing)}
                        onChange={event => setScope(event.target.value)}>
                        <option value="user">Only me (personal)</option>
                        <option value="shared" disabled={!catalog?.canManageShared}>Everyone (admin-managed)</option>
                    </select></label>
                    <label>Add using<select className="ps-modal-input" aria-label="Add using" value={draft.mode} onChange={event => change("mode", event.target.value)}>
                        <option value="link">Power BI / Fabric link</option><option value="ids">Workspace and model IDs</option>
                        <option value="names">Workspace and model names</option>
                    </select></label>
                </div>
                {scope === "shared" && <p>Everyone in this deployment can see these identifiers and use this preset. This does not grant Power BI access.</p>}
                <label>Display name<input className="ps-modal-input" value={draft.name} maxLength={100} required onChange={event => change("name", event.target.value)} /></label>
                {draft.mode === "link" ? <label>Semantic model link<input className="ps-modal-input" type="url" required value={draft.url}
                    placeholder="https://app.powerbi.com/groups/.../datasets/.../details"
                    onChange={event => change("url", event.target.value)} onDragOver={event => event.preventDefault()}
                    onDrop={event => {
                        event.preventDefault();
                        const text = event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
                        change("url", text.split(/\r?\n/).find(line => line.trim() && !line.startsWith("#")) || "");
                    }} /></label> : <>
                    <div className="ps-semantic-model-grid">
                        {(draft.mode === "ids" ? [["workspaceId", "Workspace ID"], ["semanticModelId", "Semantic model ID"]]
                            : [["workspaceName", "Workspace name"], ["semanticModelName", "Semantic model name"]]).map(([key, label]) =>
                            <label key={key}>{label}<input className="ps-modal-input" required value={draft[key] || ""} maxLength={100}
                                onChange={event => change(key, event.target.value)} /></label>)}
                    </div>
                    <label>Tenant ID (optional)<input className="ps-modal-input" value={draft.tenantName || ""} placeholder="Default: myorg"
                        onChange={event => change("tenantName", event.target.value)} /></label>
                </>}
                <label>MCP server name<input className="ps-modal-input" required value={draft.serverName} maxLength={100}
                    onChange={event => change("serverName", event.target.value)} /></label>
                <label className="ps-semantic-model-check"><input type="checkbox" checked={draft.enabledByDefault}
                    onChange={event => change("enabledByDefault", event.target.checked)} />Include in agent's default MCP model list</label>
                {linkError && <p role="alert">{linkError}</p>}
                {parsed && <details><summary>Extracted MCP parameters</summary><pre>{JSON.stringify({ request: parsed.request }, null, 2)}</pre></details>}
                <div className="ps-semantic-model-actions">
                    <button className="ps-mini-button" type="submit" disabled={!parsed || !writable(scope)}>{editing ? "Save model changes" : "Add model"}</button>
                    {editing && <button className="ps-mini-button" type="button" onClick={resetDraft}>Cancel editing</button>}
                </div>
            </fieldset>
        </form>
        <label>Connection target session<select className="ps-modal-input" aria-label="Connection target session" value={target ? sessionId : ""} disabled={busy}
            onChange={event => { setSessionId(event.target.value); setNotice(""); }}>
            <option value="">Choose an agent session</option>
            {sessions.map(session => <option key={session.sessionId} value={session.sessionId}>{session.title || session.sessionId}</option>)}
        </select></label>
        <p>Requests and model identifiers are visible to readers of the selected session.
            Its worker needs the configured Power BI MCP server, an admitted agent, and Power BI access.</p>
        <details><summary>Discover Power BI models through an agent</summary>
            <p>List models in an accessible XMLA-enabled workspace. Results appear in the selected session; copy a model's ID or exact name here to add it.</p>
            <label>Discovery workspace name<input className="ps-modal-input" value={discovery.workspaceName} maxLength={100}
                onChange={event => setDiscovery(previous => ({ ...previous, workspaceName: event.target.value }))} /></label>
            <label>Discovery tenant ID (optional)<input className="ps-modal-input" value={discovery.tenantName}
                onChange={event => setDiscovery(previous => ({ ...previous, tenantName: event.target.value }))} /></label>
            <button className="ps-mini-button" type="button" disabled={busy || !target || !discovery.workspaceName.trim()} onClick={() => run(async () => {
                await discoverSemanticModels(controller.transport, target.sessionId, { ...discovery, serverName: draft.serverName });
                setNotice("Model discovery request queued. Open the selected session for results; no models have been added automatically.");
            })}>List Power BI models</button>
        </details>
        <div className="ps-semantic-model-grid">
            <label>Show models<select className="ps-modal-input" aria-label="Show models" value={viewScope} onChange={event => setViewScope(event.target.value)}>
                <option value="all">Everyone and personal</option><option value="user">Only me</option><option value="shared">Everyone</option>
            </select></label>
            <label>Find a model<input className="ps-modal-input" type="search" value={search} onChange={event => setSearch(event.target.value)} /></label>
        </div>
        {catalog && !visible.length && <p>No saved semantic models{search || viewScope !== "all" ? " match this filter" : ""}.</p>}
        <ul className="ps-semantic-model-list">
            {visible.map(({ model, scope: entryScope, key }) => <li key={key}>
                <strong>{model.name}</strong>
                <span>{scopeLabel(entryScope)} | {model.enabledByDefault ? "In agent default list" : "Manual connection only"}</span>
                <span>{model.url || `${model.workspaceName} / ${model.semanticModelName}`}</span><span>MCP: {model.serverName}</span>
                <div className="ps-semantic-model-actions">
                    <button className="ps-mini-button" type="button" disabled={!target || busy} onClick={() => connect(model)}>Connect in session</button>
                    {writable(entryScope) ? <>
                        <button className="ps-mini-button" type="button" disabled={busy} onClick={() => {
                            setDraft({ ...EMPTY_DRAFT, ...model }); setScope(entryScope); setEditing({ id: model.id, scope: entryScope }); setError(""); setNotice("");
                        }}>Edit</button>
                        <button className="ps-mini-button" type="button" disabled={busy} onClick={() => setRemoving(key)}>Remove</button>
                    </> : <span>Managed by an administrator</span>}
                </div>
                {removing === key && <div>
                    <p>Remove this {scopeLabel(entryScope).toLowerCase()} preset? The Power BI model and any active MCP connection are untouched.</p>
                    <button className="ps-mini-button" type="button" disabled={busy} onClick={() => run(async () => {
                        await write(entryScope, catalog[entryScope].presets.filter(preset => preset.id !== `powerbi:${model.id}`));
                        if (editing?.id === model.id && editing.scope === entryScope) resetDraft();
                        setRemoving(null);
                    })}>Confirm remove</button>
                    <button className="ps-mini-button" type="button" disabled={busy} onClick={() => setRemoving(null)}>Keep model</button>
                </div>}
            </li>)}
        </ul>
    </dialog>, document.body);
}
