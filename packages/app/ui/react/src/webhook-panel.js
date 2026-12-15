/**
 * Lazy-loaded Webhook & Durable Signal Management panel for Settings / Admin Console.
 *
 * Kept 100% outside the eager portal bundle via `lazy-surfaces.browser.js`.
 * Uses shared `ModalDialog` portaled to `document.body` (accessible focus trap,
 * Escape handling, visual-viewport safe) and keeps one-time minted capability
 * tokens strictly in local React state (cleared on close, never stored in Redux).
 *
 * @module
 */
import React from "react";
import ReactDOM from "react-dom";
import { ModalDialog } from "./modal-dialog.js";

const h = React.createElement;

const TABS = [
    { id: "connectors", label: "Connectors" },
    { id: "bindings", label: "Bindings" },
    { id: "templates", label: "Templates" },
    { id: "endpoints", label: "Signal endpoints" },
    { id: "receipts", label: "Receipts" },
    { id: "health", label: "Health & retention" },
];

function formatLocalTime(iso) {
    if (!iso) return "—";
    try {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return String(iso);
        return d.toLocaleString();
    } catch {
        return String(iso);
    }
}

function PortalModal({ title, onClose, children }) {
    const titleId = React.useId();
    React.useEffect(() => {
        const onKey = (ev) => {
            if (ev.key === "Escape") onClose?.();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);

    const body = h(
        "div",
        {
            className: "ps-modal-backdrop ps-share-overlay",
            onClick: () => onClose?.(),
        },
        h(
            ModalDialog,
            { className: "ps-modal-card", titleId },
            h(
                "div",
                { className: "ps-modal-header" },
                h("h3", { id: titleId }, title),
                h("button", { type: "button", className: "ps-btn ps-btn--ghost", onClick: onClose, "aria-label": "Close" }, "×"),
            ),
            h("div", { className: "ps-modal-body" }, children),
        ),
    );
    if (typeof document !== "undefined" && document.body) {
        return ReactDOM.createPortal(body, document.body);
    }
    return body;
}

export function WebhookPanel({ controller, isAdmin = false, activeSessionId = null }) {
    const transport = controller?.transport;
    const [tab, setTab] = React.useState("connectors");
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [notice, setNotice] = React.useState(null);

    const [connectors, setConnectors] = React.useState([]);
    const [bindings, setBindings] = React.useState([]);
    const [templates, setTemplates] = React.useState([]);
    const [endpoints, setEndpoints] = React.useState([]);
    const [receipts, setReceipts] = React.useState([]);
    const [metrics, setMetrics] = React.useState(null);
    const [selectedReceipt, setSelectedReceipt] = React.useState(null);
    const [endpointSessionId, setEndpointSessionId] = React.useState(activeSessionId || "");
    const [receiptStatusFilter, setReceiptStatusFilter] = React.useState("");

    // Dialog states
    const [dialog, setDialog] = React.useState(null); // { kind, item? }
    const [mintedCapability, setMintedCapability] = React.useState(null); // one-time URL/token (ephemeral)
    const [busy, setBusy] = React.useState(false);

    React.useEffect(() => {
        if (activeSessionId && !endpointSessionId) {
            setEndpointSessionId(activeSessionId);
        }
    }, [activeSessionId, endpointSessionId]);

    const refreshSeqRef = React.useRef(0);
    const refresh = React.useCallback(async () => {
        if (!transport) return;
        const seq = ++refreshSeqRef.current;
        setLoading(true);
        setError(null);
        try {
            const [cRes, bRes, tRes, rRes, mRes] = await Promise.allSettled([
                transport.listWebhookConnectors?.(),
                transport.listWebhookBindings?.(),
                transport.listWebhookSessionTemplates?.(),
                transport.listWebhookReceipts?.(receiptStatusFilter ? { status: receiptStatusFilter } : {}),
                transport.getWebhookMetrics?.(),
            ]);
            if (seq !== refreshSeqRef.current) return;
            const errors = [];
            if (cRes.status === "fulfilled" && Array.isArray(cRes.value)) setConnectors(cRes.value);
            else if (cRes.status === "rejected") errors.push(cRes.reason?.message || String(cRes.reason));
            if (bRes.status === "fulfilled" && Array.isArray(bRes.value)) setBindings(bRes.value);
            else if (bRes.status === "rejected") errors.push(bRes.reason?.message || String(bRes.reason));
            if (tRes.status === "fulfilled" && Array.isArray(tRes.value)) setTemplates(tRes.value);
            else if (tRes.status === "rejected") errors.push(tRes.reason?.message || String(tRes.reason));
            if (rRes.status === "fulfilled" && Array.isArray(rRes.value)) setReceipts(rRes.value);
            else if (rRes.status === "rejected") errors.push(rRes.reason?.message || String(rRes.reason));
            if (mRes.status === "fulfilled" && mRes.value) setMetrics(mRes.value);
            else if (mRes.status === "rejected") errors.push(mRes.reason?.message || String(mRes.reason));
            if (endpointSessionId && typeof transport.listSignalEndpoints === "function") {
                try {
                    const eps = await transport.listSignalEndpoints(endpointSessionId);
                    if (seq === refreshSeqRef.current && Array.isArray(eps)) setEndpoints(eps);
                } catch (epErr) {
                    if (seq === refreshSeqRef.current) errors.push(epErr?.message || String(epErr));
                }
            }
            if (seq === refreshSeqRef.current && errors.length > 0) {
                setError(errors[0]);
            }
        } catch (err) {
            if (seq === refreshSeqRef.current) setError(err?.message || String(err));
        } finally {
            if (seq === refreshSeqRef.current) setLoading(false);
        }
    }, [transport, endpointSessionId, receiptStatusFilter]);

    React.useEffect(() => {
        void refresh();
    }, [refresh]);

    const runAction = async (fn, successMsg) => {
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            const res = await fn();
            if (successMsg) setNotice(successMsg);
            await refresh();
            return res;
        } catch (err) {
            setError(err?.message || String(err));
            return null;
        } finally {
            setBusy(false);
        }
    };

    const renderConnectors = () => h(
        "div",
        { className: "ps-admin-section" },
        h(
            "div",
            { className: "ps-admin-toolbar" },
            h("strong", null, `Connectors (${connectors.length})`),
            isAdmin ? h("button", { type: "button", className: "ps-btn ps-btn--primary", onClick: () => setDialog({ kind: "createConnector" }) }, "New connector") : null,
        ),
        connectors.length === 0
            ? h("p", { className: "ps-muted" }, "No webhook connectors configured.")
            : h(
                "table",
                { className: "ps-table" },
                h("thead", null, h("tr", null, h("th", null, "Name"), h("th", null, "Provider"), h("th", null, "Status"), h("th", null, "Ingress path"), h("th", null, "Actions"))),
                h(
                    "tbody",
                    null,
                    connectors.map((c) => h(
                        "tr",
                        { key: c.connectorId },
                        h("td", null, c.name),
                        h("td", null, c.provider),
                        h("td", null, c.revokedAt ? "revoked" : c.enabled ? "enabled" : "disabled"),
                        h("td", null, h("code", null, `/hooks/c/${c.connectorId}`)),
                        h(
                            "td",
                            null,
                            isAdmin && !c.revokedAt
                                ? h("button", {
                                    type: "button",
                                    className: "ps-btn ps-btn--danger",
                                    disabled: busy,
                                    onClick: () => void runAction(() => transport.revokeWebhookConnector(c.connectorId), `Revoked connector ${c.name}.`),
                                }, "Revoke")
                                : "—",
                        ),
                    )),
                ),
            ),
    );

    const renderBindings = () => h(
        "div",
        { className: "ps-admin-section" },
        h(
            "div",
            { className: "ps-admin-toolbar" },
            h("strong", null, `Event bindings (${bindings.length})`),
            h("button", { type: "button", className: "ps-btn ps-btn--primary", onClick: () => setDialog({ kind: "createBinding" }) }, "New binding"),
        ),
        bindings.length === 0
            ? h("p", { className: "ps-muted" }, "No webhook event bindings configured.")
            : h(
                "table",
                { className: "ps-table" },
                h("thead", null, h("tr", null, h("th", null, "Name"), h("th", null, "Action"), h("th", null, "Events"), h("th", null, "Status"), h("th", null, "Actions"))),
                h(
                    "tbody",
                    null,
                    bindings.map((b) => h(
                        "tr",
                        { key: b.bindingId },
                        h("td", null, b.name),
                        h("td", null, b.actionKind),
                        h("td", null, (b.eventTypes || []).join(", ")),
                        h("td", null, b.revokedAt ? "revoked" : b.enabled ? "enabled" : "disabled"),
                        h(
                            "td",
                            null,
                            !b.revokedAt
                                ? h("button", {
                                    type: "button",
                                    className: "ps-btn ps-btn--danger",
                                    disabled: busy,
                                    onClick: () => void runAction(() => transport.revokeWebhookBinding(b.bindingId), `Revoked binding ${b.name}.`),
                                }, "Revoke")
                                : "—",
                        ),
                    )),
                ),
            ),
    );

    const renderTemplates = () => h(
        "div",
        { className: "ps-admin-section" },
        h(
            "div",
            { className: "ps-admin-toolbar" },
            h("strong", null, `Approved session templates (${templates.length})`),
            isAdmin ? h("button", { type: "button", className: "ps-btn ps-btn--primary", onClick: () => setDialog({ kind: "createTemplate" }) }, "New template") : null,
        ),
        templates.length === 0
            ? h("p", { className: "ps-muted" }, "No approved webhook session templates.")
            : h(
                "table",
                { className: "ps-table" },
                h("thead", null, h("tr", null, h("th", null, "Name"), h("th", null, "Agent"), h("th", null, "Namespace"), h("th", null, "Status"), h("th", null, "Actions"))),
                h(
                    "tbody",
                    null,
                    templates.map((t) => h(
                        "tr",
                        { key: t.templateId },
                        h("td", null, t.name),
                        h("td", null, t.config?.agentName || "—"),
                        h("td", null, t.config?.namespace || "app"),
                        h("td", null, t.revokedAt ? "revoked" : t.enabled ? "enabled" : "disabled"),
                        h(
                            "td",
                            null,
                            isAdmin && !t.revokedAt
                                ? h("button", {
                                    type: "button",
                                    className: "ps-btn ps-btn--danger",
                                    disabled: busy,
                                    onClick: () => void runAction(() => transport.revokeWebhookSessionTemplate(t.templateId), `Revoked template ${t.name}.`),
                                }, "Revoke")
                                : "—",
                        ),
                    )),
                ),
            ),
    );

    const renderEndpoints = () => h(
        "div",
        { className: "ps-admin-section" },
        h(
            "div",
            { className: "ps-admin-toolbar" },
            h("input", {
                type: "text",
                className: "ps-input",
                placeholder: "Session ID",
                value: endpointSessionId,
                onChange: (e) => setEndpointSessionId(e.target.value),
            }),
            h("button", { type: "button", className: "ps-btn", onClick: () => void refresh(), disabled: loading }, "Load"),
            h("button", {
                type: "button",
                className: "ps-btn ps-btn--primary",
                disabled: !endpointSessionId.trim(),
                onClick: () => setDialog({ kind: "createEndpoint" }),
            }, "Mint endpoint"),
            h("button", {
                type: "button",
                className: "ps-btn",
                disabled: !endpointSessionId.trim(),
                onClick: () => setDialog({ kind: "raiseSignal" }),
            }, "Raise signal"),
        ),
        endpoints.length === 0
            ? h("p", { className: "ps-muted" }, endpointSessionId ? "No signal endpoints for this session." : "Enter a session ID to inspect or mint signal endpoints.")
            : h(
                "table",
                { className: "ps-table" },
                h("thead", null, h("tr", null, h("th", null, "ID"), h("th", null, "Signal"), h("th", null, "Uses"), h("th", null, "Expires"), h("th", null, "Status"), h("th", null, "Actions"))),
                h(
                    "tbody",
                    null,
                    endpoints.map((ep) => h(
                        "tr",
                        { key: ep.endpointId },
                        h("td", null, h("code", null, ep.endpointId)),
                        h("td", null, ep.signalName),
                        h("td", null, ep.maxUses != null ? `${ep.useCount}/${ep.maxUses}` : String(ep.useCount)),
                        h("td", null, formatLocalTime(ep.expiresAt)),
                        h("td", null, ep.revokedAt ? "revoked" : "active"),
                        h(
                            "td",
                            null,
                            !ep.revokedAt
                                ? h("button", {
                                    type: "button",
                                    className: "ps-btn ps-btn--danger",
                                    disabled: busy,
                                    onClick: () => void runAction(() => transport.revokeSignalEndpoint(ep.endpointId), `Revoked endpoint ${ep.endpointId}.`),
                                }, "Revoke")
                                : "—",
                        ),
                    )),
                ),
            ),
    );

    const renderReceipts = () => h(
        "div",
        { className: "ps-admin-section" },
        h(
            "div",
            { className: "ps-admin-toolbar" },
            h("strong", null, `Delivery receipts (${receipts.length})`),
            h(
                "select",
                {
                    className: "ps-input",
                    value: receiptStatusFilter,
                    onChange: (e) => setReceiptStatusFilter(e.target.value),
                    "aria-label": "Filter receipt status",
                },
                h("option", { value: "" }, "All statuses"),
                ["matched", "queued", "consumed", "dropped", "rejected", "duplicate", "unmatched", "rate_limited", "target_terminal", "dead_lettered"].map((s) =>
                    h("option", { key: s, value: s }, s)),
            ),
        ),
        receipts.length === 0
            ? h("p", { className: "ps-muted" }, "No webhook receipts recorded.")
            : h(
                "table",
                { className: "ps-table" },
                h("thead", null, h("tr", null, h("th", null, "Receipt"), h("th", null, "Event / Signal"), h("th", null, "Status"), h("th", null, "Session"), h("th", null, "Created"), h("th", null, "Actions"))),
                h(
                    "tbody",
                    null,
                    receipts.map((r) => h(
                        "tr",
                        { key: r.receiptId },
                        h("td", null, h("button", { type: "button", className: "ps-btn ps-btn--ghost", onClick: () => setSelectedReceipt(r) }, r.receiptId.slice(0, 14))),
                        h("td", null, r.eventType || r.summary?.signalName || "—"),
                        h("td", null, r.status),
                        h("td", null, r.sessionId ? h("code", null, r.sessionId.slice(0, 8)) : "—"),
                        h("td", null, formatLocalTime(r.createdAt)),
                        h(
                            "td",
                            null,
                            ["dead_lettered", "routing_failed", "target_terminal"].includes(r.status)
                                ? h("button", {
                                    type: "button",
                                    className: "ps-btn",
                                    disabled: busy,
                                    onClick: () => setDialog({ kind: "replayReceipt", item: r }),
                                }, "Replay")
                                : "—",
                        ),
                    )),
                ),
            ),
        selectedReceipt
            ? h(
                "div",
                { className: "ps-admin-card" },
                h("h4", null, `Receipt ${selectedReceipt.receiptId}`),
                h("p", null, `Status: ${selectedReceipt.status}${selectedReceipt.errorCode ? ` (${selectedReceipt.errorCode}: ${selectedReceipt.errorMessage || ""})` : ""}`),
                h(
                    "ul",
                    null,
                    (selectedReceipt.timeline || []).map((entry, idx) => h(
                        "li",
                        { key: `${entry.status}-${idx}` },
                        `${formatLocalTime(entry.at)} · ${entry.status}${entry.detail ? ` — ${entry.detail}` : ""}`,
                    )),
                ),
            )
            : null,
    );

    const renderHealth = () => h(
        "div",
        { className: "ps-admin-section" },
        h("h4", null, "Health & Retention"),
        !metrics
            ? h("p", { className: "ps-muted" }, "Metrics unavailable.")
            : h(
                "div",
                null,
                h("p", null, `Active: ${metrics.activeConnectors} connectors · ${metrics.activeBindings} bindings · ${metrics.activeTemplates} templates · ${metrics.activeEndpoints} signal endpoints`),
                h("p", null, `Outbox: ${metrics.outboxPending} pending · ${metrics.outboxLeased} leased · Dead-lettered: ${metrics.deadLetterCount}${metrics.oldestDeadLetterAgeSeconds != null ? ` (oldest ${metrics.oldestDeadLetterAgeSeconds}s)` : ""}`),
                metrics.retentionPolicy
                    ? h("p", null, `Retention policy (rev ${metrics.retentionPolicy.revision}): terminal receipts ${metrics.retentionPolicy.terminalReceiptDays}d · replay window ${metrics.retentionPolicy.replayWindowDays}d · dedupe ${metrics.retentionPolicy.dedupeRetentionDays}d · batch ${metrics.retentionPolicy.sweepBatchSize}`)
                    : null,
            ),
    );

    const renderDialog = () => {
        if (mintedCapability) {
            return h(
                PortalModal,
                { title: "One-time webhook capability URL", onClose: () => setMintedCapability(null) },
                h("p", null, "Copy this URL now. The raw capability token is shown once and is never stored in plaintext."),
                h("pre", null, mintedCapability.url),
                h("p", null, `Endpoint ID: ${mintedCapability.endpointId} · Signal: ${mintedCapability.signalName} · Expires: ${formatLocalTime(mintedCapability.expiresAt)}`),
                h("button", { type: "button", className: "ps-btn ps-btn--primary", onClick: () => setMintedCapability(null) }, "Done (clear token)"),
            );
        }
        if (!dialog) return null;
        if (dialog.kind === "raiseSignal") {
            return h(RaiseSignalDialog, {
                sessionId: endpointSessionId.trim(),
                busy,
                onClose: () => setDialog(null),
                onSubmit: async (payload) => {
                    const res = await runAction(
                        () => transport.raiseSignal(endpointSessionId.trim(), payload.name, payload),
                        `Raised signal '${payload.name}'.`,
                    );
                    if (res) setDialog(null);
                },
            });
        }
        if (dialog.kind === "createEndpoint") {
            return h(CreateEndpointDialog, {
                sessionId: endpointSessionId.trim(),
                busy,
                onClose: () => { if (!busy) setDialog(null); },
                onSubmit: async (payload) => {
                    const minted = await runAction(
                        () => transport.createSignalEndpoint(endpointSessionId.trim(), payload.signalName, payload),
                        `Minted endpoint for signal '${payload.signalName}'.`,
                    );
                    if (minted) {
                        setDialog(null);
                        setMintedCapability(minted);
                    }
                },
            });
        }
        if (dialog.kind === "replayReceipt" && dialog.item) {
            return h(
                PortalModal,
                { title: `Confirm replay of ${dialog.item.receiptId}`, onClose: () => setDialog(null) },
                h("p", null, "Replaying re-enqueues the stored sanitized event under a new receipt ID. Inspect the prior outcome before confirming."),
                h(
                    "div",
                    { className: "ps-modal-actions" },
                    h("button", { type: "button", className: "ps-btn", onClick: () => setDialog(null) }, "Cancel"),
                    h("button", {
                        type: "button",
                        className: "ps-btn ps-btn--primary",
                        disabled: busy,
                        onClick: async () => {
                            const res = await runAction(
                                () => transport.replayWebhookReceipt(dialog.item.receiptId, { confirm: true }),
                                `Queued replay of ${dialog.item.receiptId}.`,
                            );
                            if (res) setDialog(null);
                        },
                    }, "Confirm replay"),
                ),
            );
        }
        if (dialog.kind === "createConnector") {
            return h(SimpleJsonDialog, {
                title: "New webhook connector",
                initialValue: JSON.stringify({
                    provider: "github",
                    name: "GitHub CI",
                    authConfig: { secretRef: "GITHUB_CI" },
                    allowedEvents: ["workflow_run", "pull_request", "check_run"],
                }, null, 2),
                busy,
                onClose: () => setDialog(null),
                onSubmit: async (parsed) => {
                    const res = await runAction(() => transport.createWebhookConnector(parsed), "Created connector.");
                    if (res) setDialog(null);
                },
            });
        }
        if (dialog.kind === "createTemplate") {
            return h(SimpleJsonDialog, {
                title: "New approved session template",
                initialValue: JSON.stringify({
                    name: "PR Reviewer Template",
                    config: { agentName: "pilotswarm", namespace: "app", visibility: "private" },
                }, null, 2),
                busy,
                onClose: () => setDialog(null),
                onSubmit: async (parsed) => {
                    const res = await runAction(() => transport.createWebhookSessionTemplate(parsed), "Created template.");
                    if (res) setDialog(null);
                },
            });
        }
        if (dialog.kind === "createBinding") {
            return h(SimpleJsonDialog, {
                title: "New webhook binding",
                initialValue: JSON.stringify({
                    connectorId: connectors[0]?.connectorId || "",
                    name: "PR Signal Binding",
                    eventTypes: ["pull_request"],
                    filters: { action: "opened" },
                    actionKind: "raise_signal",
                    actionConfig: { targetSessionId: endpointSessionId || "", signalName: "pr_opened", wake: true },
                }, null, 2),
                busy,
                onClose: () => setDialog(null),
                onSubmit: async (parsed) => {
                    const res = await runAction(() => transport.createWebhookBinding(parsed), "Created binding.");
                    if (res) setDialog(null);
                },
            });
        }
        return null;
    };

    return h(
        "div",
        { className: "ps-admin-detail ps-webhooks" },
        h(
            "div",
            { className: "ps-admin-toolbar" },
            h("h3", null, "Webhooks & Durable Signals"),
            h("button", { type: "button", className: "ps-btn", onClick: () => void refresh(), disabled: loading }, loading ? "Refreshing…" : "Refresh"),
        ),
        error ? h("div", { className: "ps-admin-console__error", role: "alert" }, error) : null,
        notice ? h("div", { className: "ps-admin-console__notice", role: "status" }, notice) : null,
        h(
            "div",
            { className: "ps-admin-tabs", role: "tablist" },
            TABS.map((t) => h(
                "button",
                {
                    key: t.id,
                    type: "button",
                    role: "tab",
                    "aria-selected": tab === t.id,
                    className: `ps-btn${tab === t.id ? " is-active" : ""}`,
                    onClick: () => setTab(t.id),
                },
                t.label,
            )),
        ),
        tab === "connectors" ? renderConnectors()
            : tab === "bindings" ? renderBindings()
                : tab === "templates" ? renderTemplates()
                    : tab === "endpoints" ? renderEndpoints()
                        : tab === "receipts" ? renderReceipts()
                            : renderHealth(),
        renderDialog(),
    );
}

function RaiseSignalDialog({ sessionId, busy, onClose, onSubmit }) {
    const [name, setName] = React.useState("");
    const [jsonText, setJsonText] = React.useState("{}");
    const [wake, setWake] = React.useState(false);
    const [localError, setLocalError] = React.useState(null);

    const submit = () => {
        setLocalError(null);
        let data;
        try {
            data = jsonText.trim() ? JSON.parse(jsonText) : undefined;
        } catch {
            setLocalError("Payload must be valid JSON.");
            return;
        }
        void onSubmit({ name: name.trim(), data, wake });
    };

    return h(
        PortalModal,
        { title: `Raise signal on ${sessionId.slice(0, 8)}`, onClose },
        localError ? h("div", { className: "ps-admin-console__error", role: "alert" }, localError) : null,
        h("label", null, "Signal name", h("input", { type: "text", className: "ps-input", value: name, onChange: (e) => setName(e.target.value), placeholder: "deploy-finished" })),
        h("label", null, "JSON payload", h("textarea", { className: "ps-input", rows: 5, value: jsonText, onChange: (e) => setJsonText(e.target.value) })),
        h("label", null, h("input", { type: "checkbox", checked: wake, onChange: (e) => setWake(e.target.checked) }), " Wake session if not waiting"),
        h(
            "div",
            { className: "ps-modal-actions" },
            h("button", { type: "button", className: "ps-btn", onClick: onClose }, "Cancel"),
            h("button", { type: "button", className: "ps-btn ps-btn--primary", disabled: busy || !name.trim(), onClick: submit }, "Raise signal"),
        ),
    );
}

function CreateEndpointDialog({ sessionId, busy, onClose, onSubmit }) {
    const [signalName, setSignalName] = React.useState("");
    const [label, setLabel] = React.useState("");
    const [wake, setWake] = React.useState(false);
    return h(
        PortalModal,
        { title: `Mint signal endpoint for ${sessionId.slice(0, 8)}`, onClose },
        h("label", null, "Signal name", h("input", { type: "text", className: "ps-input", value: signalName, onChange: (e) => setSignalName(e.target.value), placeholder: "deploy-finished" })),
        h("label", null, "Label (optional)", h("input", { type: "text", className: "ps-input", value: label, onChange: (e) => setLabel(e.target.value), placeholder: "GitHub Actions deploy hook" })),
        h("label", null, h("input", { type: "checkbox", checked: wake, onChange: (e) => setWake(e.target.checked) }), " Wake session on delivery"),
        h(
            "div",
            { className: "ps-modal-actions" },
            h("button", { type: "button", className: "ps-btn", onClick: onClose }, "Cancel"),
            h("button", {
                type: "button",
                className: "ps-btn ps-btn--primary",
                disabled: busy || !signalName.trim(),
                onClick: () => void onSubmit({ signalName: signalName.trim(), label: label.trim() || undefined, wake }),
            }, "Mint URL"),
        ),
    );
}

function SimpleJsonDialog({ title, initialValue, busy, onClose, onSubmit }) {
    const [text, setText] = React.useState(initialValue);
    const [localError, setLocalError] = React.useState(null);
    return h(
        PortalModal,
        { title, onClose },
        localError ? h("div", { className: "ps-admin-console__error", role: "alert" }, localError) : null,
        h("textarea", { className: "ps-input", rows: 10, value: text, onChange: (e) => setText(e.target.value) }),
        h(
            "div",
            { className: "ps-modal-actions" },
            h("button", { type: "button", className: "ps-btn", onClick: onClose }, "Cancel"),
            h("button", {
                type: "button",
                className: "ps-btn ps-btn--primary",
                disabled: busy,
                onClick: () => {
                    setLocalError(null);
                    try {
                        void onSubmit(JSON.parse(text));
                    } catch {
                        setLocalError("Invalid JSON.");
                    }
                },
            }, "Save"),
        ),
    );
}
