import React from "react";
import { createPortal } from "react-dom";
import { dialogKey, useControllerSelector } from "pilotswarm/ui-react";
import { selectWorkflowInputNote } from "pilotswarm/ui-core";
import { connectSemanticModel, parsePowerBiModelLink, saveSemanticModel } from "./powerbi.js";
import "./semantic-models.css";

const EMPTY_DRAFT = { name: "", url: "", serverName: "powerbi-modeling-mcp" };
const TERMINAL = new Set(["completed", "cancelled", "failed", "deleted"]);

export function SemanticModelsDialog({ controller, onClose }) {
    const state = useControllerSelector(controller, value => value);
    const models = state.ui.semanticModels;
    const [draft, setDraft] = React.useState(EMPTY_DRAFT);
    const [editingId, setEditingId] = React.useState(null);
    const [removingId, setRemovingId] = React.useState(null);
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const [sending, setSending] = React.useState(false);
    const sendingRef = React.useRef(false);
    const [sessionId, setSessionId] = React.useState(state.sessions.activeSessionId || "");
    const ref = React.useRef(null);
    const titleId = React.useId();
    const helpId = React.useId();
    React.useEffect(() => {
        const dialog = ref.current;
        const previous = document.activeElement;
        dialog.showModal();
        return () => {
            dialog.close();
            if (previous?.isConnected) previous.focus();
        };
    }, []);

    let parsed = null, linkError = "";
    if (draft.url.trim()) {
        try { parsed = parsePowerBiModelLink(draft.url); }
        catch (cause) { linkError = cause.message; }
    }
    const sessions = Object.values(state.sessions.byId).filter(session =>
        !session.isGroup && !session.isSystem && session.sessionKind !== "workflow"
        && !TERMINAL.has(session.status) && !selectWorkflowInputNote(state, session.sessionId));
    const target = sessions.find(session => session.sessionId === sessionId);
    const loading = !Array.isArray(models);
    const saveStatus = state.ui.semanticModelsSaveStatus;
    const resetDraft = () => { setDraft(EMPTY_DRAFT); setEditingId(null); setError(""); };
    const change = (key, value) => { setDraft(previous => ({ ...previous, [key]: value })); setError(""); setNotice(""); };
    const save = event => {
        event.preventDefault();
        try {
            const next = saveSemanticModel(controller.getState().ui.semanticModels, draft, editingId);
            controller.dispatch({ type: "ui/semanticModels", models: next });
            resetDraft();
            setNotice("");
        } catch (cause) { setError(cause.message); }
    };
    const connect = async model => {
        if (sendingRef.current || !target) return;
        sendingRef.current = true;
        setSending(true); setError(""); setNotice("");
        // Capture the chosen session before awaiting; a navigation must not redirect this request.
        const selected = { id: target.sessionId, title: target.title || target.sessionId };
        try {
            await connectSemanticModel(controller.transport, selected.id, model);
            setNotice(`Connection request queued for ${selected.title}. Check that session for the MCP result; this is not confirmation of a connection.`);
        } catch (cause) { setError(cause.message || String(cause)); }
        finally { sendingRef.current = false; setSending(false); }
    };

    return createPortal(<dialog ref={ref} className="ps-semantic-models" aria-labelledby={titleId} aria-describedby={helpId}
        onCancel={event => { event.preventDefault(); if (!sendingRef.current) onClose(); }}
        onKeyDown={event => { dialogKey(event, ref.current); event.stopPropagation(); }}>
        <header><h2 id={titleId}>Semantic models</h2>
            <button type="button" className="ps-mini-button" onClick={onClose} disabled={sending} aria-label="Close semantic models">Close</button>
        </header>
        <p id={helpId}>Save Power BI model links in your profile, then ask an agent session to connect through its configured MCP server.
            No credentials are stored here. Saving or removing a link does not change the model.</p>
        {loading && <p role={saveStatus === "error" ? "alert" : "status"}>{saveStatus === "error"
            ? `Could not load your profile: ${state.ui.semanticModelsError}. The portal will retry loading it.`
            : "Loading saved models..."}</p>}
        {!loading && <p role={saveStatus === "error" ? "alert" : "status"}>{saveStatus === "error"
            ? `Changes are not saved: ${state.ui.semanticModelsError}`
            : saveStatus === "saving" ? "Saving models..." : "Models saved to your profile."}
            {saveStatus === "error" && <button type="button" className="ps-mini-button" onClick={() =>
                controller.dispatch({ type: "ui/semanticModels", models: [...models] })}>Retry save</button>}
        </p>}
        <form onSubmit={save}>
            <fieldset disabled={loading || sending}>
                <legend>{editingId ? "Edit saved model" : "Add semantic model"}</legend>
                <label>Display name<input className="ps-modal-input" value={draft.name} maxLength={100} required
                    onChange={event => change("name", event.target.value)} /></label>
                <label>Semantic model link<input className="ps-modal-input" type="url" required value={draft.url}
                    placeholder="https://app.powerbi.com/groups/.../datasets/.../details"
                    onChange={event => change("url", event.target.value)}
                    onDragOver={event => event.preventDefault()}
                    onDrop={event => {
                        event.preventDefault();
                        const text = event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
                        change("url", text.split(/\r?\n/).find(line => line.trim() && !line.startsWith("#")) || "");
                    }} /></label>
                <label>MCP server name<input className="ps-modal-input" required value={draft.serverName} maxLength={100}
                    onChange={event => change("serverName", event.target.value)} /></label>
                {linkError && <p role="alert">{linkError}</p>}
                {parsed && <details open><summary>Extracted MCP parameters</summary>
                    <pre>{JSON.stringify({ request: parsed.request }, null, 2)}</pre>
                </details>}
                <div className="ps-semantic-model-actions">
                    <button className="ps-mini-button" type="submit" disabled={!parsed}>{editingId ? "Save model changes" : "Add model"}</button>
                    {editingId && <button className="ps-mini-button" type="button" onClick={resetDraft}>Cancel editing</button>}
                </div>
            </fieldset>
        </form>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        <label>Connection target session<select className="ps-modal-input" aria-label="Connection target session" value={target ? sessionId : ""} disabled={sending}
            onChange={event => { setSessionId(event.target.value); setNotice(""); }}>
            <option value="">Choose an agent session</option>
            {sessions.map(session => <option key={session.sessionId} value={session.sessionId}>{session.title || session.sessionId}</option>)}
        </select></label>
        <p>The connection request and model IDs are visible to readers of the selected session.
            The worker needs Power BI MCP and its own Power BI access. This dialog cannot install it or grant access.</p>
        {!loading && models.length === 0 && <p>No saved semantic models.</p>}
        <ul className="ps-semantic-model-list">
            {(models || []).map(model => <li key={model.id}>
                <strong>{model.name}</strong>
                <span>{model.url}</span>
                <span>MCP: {model.serverName}</span>
                <div className="ps-semantic-model-actions">
                    <button className="ps-mini-button" type="button" disabled={!target || sending || state.ui.semanticModelsDirty}
                        onClick={() => connect(model)}>Connect in session</button>
                    <button className="ps-mini-button" type="button" disabled={sending}
                        onClick={() => { setDraft({ name: model.name, url: model.url, serverName: model.serverName }); setEditingId(model.id); setError(""); setNotice(""); }}>Edit</button>
                    <button className="ps-mini-button" type="button" disabled={sending} onClick={() => setRemovingId(model.id)}>Remove</button>
                </div>
                {removingId === model.id && <div>
                    <p>Remove this saved link? The Power BI model and any active MCP connection are untouched.</p>
                    <button className="ps-mini-button" type="button" disabled={sending} onClick={() => {
                        controller.dispatch({ type: "ui/semanticModels", models: controller.getState().ui.semanticModels.filter(item => item.id !== model.id) });
                        if (editingId === model.id) resetDraft();
                        setRemovingId(null); setNotice("");
                    }}>Confirm remove</button>
                    <button className="ps-mini-button" type="button" onClick={() => setRemovingId(null)}>Keep model</button>
                </div>}
            </li>)}
        </ul>
    </dialog>, document.body);
}
