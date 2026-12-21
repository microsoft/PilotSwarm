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
import { formatDisplayDateTime } from "../../core/src/index.js";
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
    return formatDisplayDateTime(iso) || String(iso);
}

function splitCsv(text) {
    return String(text || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}

function statusTone(status) {
    const s = String(status || "").toLowerCase();
    if (["enabled", "active", "consumed", "queued", "matched", "routed", "ok"].includes(s)) return "ok";
    if (["disabled", "duplicate", "unmatched", "dropped"].includes(s)) return "muted";
    if (["rate_limited", "routing_failed", "target_terminal"].includes(s)) return "warn";
    if (["revoked", "rejected", "dead_lettered", "expired", "failed"].includes(s)) return "danger";
    return "muted";
}

function StatusPill({ status }) {
    return h("span", { className: `ps-wh-pill is-${statusTone(status)}` }, status);
}

function PortalModal({ title, onClose, error = null, footer = null, children }) {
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
            className: "ps-modal-backdrop",
            onClick: () => onClose?.(),
        },
        h(
            ModalDialog,
            { className: "ps-modal ps-wh-modal", titleId },
            h(
                "div",
                { className: "ps-modal-header" },
                h("h3", { id: titleId, className: "ps-modal-title" }, title),
                h("button", { type: "button", className: "ps-modal-close", onClick: onClose, "aria-label": "Close" }, "×"),
            ),
            h("div", { className: "ps-wh-modal-body" }, children),
            error ? h("div", { className: "ps-admin-console__error", role: "alert" }, error) : null,
            footer ? h("div", { className: "ps-wh-modal-footer" }, footer) : null,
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
    const [retentionPolicy, setRetentionPolicy] = React.useState(null);
    const [selectedReceipt, setSelectedReceipt] = React.useState(null);
    const [endpointSessionId, setEndpointSessionId] = React.useState(activeSessionId || "");
    const [receiptStatusFilter, setReceiptStatusFilter] = React.useState("");

    // Dialog states
    const [dialog, setDialogState] = React.useState(null); // { kind, item? }
    const [dialogError, setDialogError] = React.useState(null);
    const [mintedCapability, setMintedCapability] = React.useState(null); // one-time URL/token (ephemeral)
    const [copiedUrl, setCopiedUrl] = React.useState(false);
    const [busy, setBusy] = React.useState(false);

    const setDialog = React.useCallback((next) => {
        setDialogError(null);
        setDialogState(next);
    }, []);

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
            const [cRes, bRes, tRes, rRes, mRes, pRes] = await Promise.allSettled([
                transport.listWebhookConnectors?.(),
                transport.listWebhookBindings?.(),
                transport.listWebhookSessionTemplates?.(),
                transport.listWebhookReceipts?.(receiptStatusFilter ? { status: receiptStatusFilter } : {}),
                isAdmin ? transport.getWebhookMetrics?.() : Promise.resolve(null),
                transport.getWebhookRetentionPolicy?.(),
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
            if (mRes.status === "fulfilled" && mRes.value) {
                setMetrics(mRes.value);
                if (mRes.value.retentionPolicy) setRetentionPolicy(mRes.value.retentionPolicy);
            } else if (mRes.status === "rejected") {
                const msg = mRes.reason?.message || String(mRes.reason);
                // Cluster-scoped admins are denied fleet:read metrics by design; do not surface as an error banner.
                if (mRes.reason?.status !== 403 && !/forbidden|403/i.test(msg)) {
                    errors.push(msg);
                }
            }
            if (pRes.status === "fulfilled" && pRes.value) setRetentionPolicy(pRes.value);
            else if (pRes.status === "rejected") errors.push(pRes.reason?.message || String(pRes.reason));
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
    }, [transport, isAdmin, endpointSessionId, receiptStatusFilter]);

    React.useEffect(() => {
        void refresh();
    }, [refresh]);

    const runAction = async (fn, successMsg, { inDialog = false } = {}) => {
        setBusy(true);
        if (inDialog) setDialogError(null);
        else setError(null);
        setNotice(null);
        try {
            const res = await fn();
            if (successMsg) setNotice(successMsg);
            await refresh();
            return res;
        } catch (err) {
            const msg = err?.message || String(err);
            if (inDialog) setDialogError(msg);
            else setError(msg);
            return null;
        } finally {
            setBusy(false);
        }
    };

    const renderConnectors = () => h(
        "section",
        { className: "ps-wh-card" },
        h(
            "div",
            { className: "ps-wh-card-head" },
            h(
                "div",
                { className: "ps-wh-card-title" },
                h("h4", null, "Provider connectors"),
                h("span", { className: "ps-admin-console__hint" }, "Authenticated GitHub and Azure DevOps ingress endpoints."),
            ),
            isAdmin ? h("button", { type: "button", className: "ps-mini-button is-primary", onClick: () => setDialog({ kind: "createConnector" }) }, "New connector") : null,
        ),
        connectors.length === 0
            ? h("div", { className: "ps-wh-empty" }, isAdmin
                ? "No webhook connectors configured yet. Create a GitHub or Azure DevOps connector to receive external events."
                : "No connectors are currently open for user bindings.")
            : h(
                "div",
                { className: "ps-wh-table-wrap" },
                h(
                    "table",
                    { className: "ps-wh-table" },
                    h("thead", null, h("tr", null, h("th", null, "Name"), h("th", null, "Provider"), h("th", null, "Status"), h("th", null, "Ingress path"), h("th", { className: "is-actions" }, "Actions"))),
                    h(
                        "tbody",
                        null,
                        connectors.map((c) => h(
                            "tr",
                            { key: c.connectorId },
                            h("td", { className: "ps-wh-cell-strong" }, c.name),
                            h("td", null, h("span", { className: "ps-wh-tag" }, c.provider === "ado" ? "Azure DevOps" : "GitHub")),
                            h("td", null, h(StatusPill, { status: c.revokedAt ? "revoked" : c.enabled ? "enabled" : "disabled" })),
                            h("td", null, h("code", { className: "ps-wh-code" }, `/hooks/c/${c.connectorId}`)),
                            h(
                                "td",
                                { className: "is-actions" },
                                isAdmin && !c.revokedAt
                                    ? h(
                                        "div",
                                        { className: "ps-wh-row-actions" },
                                        h("button", {
                                            type: "button",
                                            className: "ps-mini-button",
                                            disabled: busy,
                                            onClick: () => setDialog({ kind: "editConnector", item: c }),
                                        }, "Edit"),
                                        h("button", {
                                            type: "button",
                                            className: "ps-mini-button is-danger",
                                            disabled: busy,
                                            onClick: () => void runAction(() => transport.revokeWebhookConnector(c.connectorId), `Revoked connector ${c.name}.`),
                                        }, "Revoke"),
                                    )
                                    : h("span", { className: "ps-wh-muted" }, "—"),
                            ),
                        )),
                    ),
                ),
            ),
    );

    const renderBindings = () => h(
        "section",
        { className: "ps-wh-card" },
        h(
            "div",
            { className: "ps-wh-card-head" },
            h(
                "div",
                { className: "ps-wh-card-title" },
                h("h4", null, "Event bindings"),
                h("span", { className: "ps-admin-console__hint" }, "Filter normalized provider events into signals, prompts, or sessions."),
            ),
            h("button", { type: "button", className: "ps-mini-button is-primary", disabled: connectors.length === 0, onClick: () => setDialog({ kind: "createBinding" }) }, "New binding"),
        ),
        bindings.length === 0
            ? h("div", { className: "ps-wh-empty" }, connectors.length === 0
                ? "Create or enable a connector first before adding event bindings."
                : "No webhook event bindings configured yet.")
            : h(
                "div",
                { className: "ps-wh-table-wrap" },
                h(
                    "table",
                    { className: "ps-wh-table" },
                    h("thead", null, h("tr", null, h("th", null, "Name"), h("th", null, "Action"), h("th", null, "Events"), h("th", null, "Status"), h("th", { className: "is-actions" }, "Actions"))),
                    h(
                        "tbody",
                        null,
                        bindings.map((b) => h(
                            "tr",
                            { key: b.bindingId },
                            h("td", { className: "ps-wh-cell-strong" }, b.name),
                            h("td", null, h("code", { className: "ps-wh-code" }, b.actionKind)),
                            h("td", { className: "ps-wh-cell-wrap" }, (b.eventTypes || []).join(", ")),
                            h("td", null, h(StatusPill, { status: b.revokedAt ? "revoked" : b.enabled ? "enabled" : "disabled" })),
                            h(
                                "td",
                                { className: "is-actions" },
                                !b.revokedAt
                                    ? h(
                                        "div",
                                        { className: "ps-wh-row-actions" },
                                        (isAdmin || !b.createdByAdmin)
                                            ? h("button", {
                                                type: "button",
                                                className: "ps-mini-button",
                                                disabled: busy,
                                                onClick: () => setDialog({ kind: "editBinding", item: b }),
                                            }, "Edit")
                                            : null,
                                        h("button", {
                                            type: "button",
                                            className: "ps-mini-button",
                                            disabled: busy,
                                            onClick: () => setDialog({ kind: "testBinding", item: b }),
                                        }, "Test"),
                                        h("button", {
                                            type: "button",
                                            className: "ps-mini-button is-danger",
                                            disabled: busy,
                                            onClick: () => void runAction(() => transport.revokeWebhookBinding(b.bindingId), `Revoked binding ${b.name}.`),
                                        }, "Revoke"),
                                    )
                                    : h("span", { className: "ps-wh-muted" }, "—"),
                            ),
                        )),
                    ),
                ),
            ),
    );

    const renderTemplates = () => h(
        "section",
        { className: "ps-wh-card" },
        h(
            "div",
            { className: "ps-wh-card-head" },
            h(
                "div",
                { className: "ps-wh-card-title" },
                h("h4", null, "Approved session templates"),
                h(
                    "span",
                    { className: "ps-admin-console__hint" },
                    "Used only by ",
                    h("code", { className: "ps-wh-code" }, "create_session"),
                    " bindings to spawn new agent sessions on incoming events. Not needed for ",
                    h("code", { className: "ps-wh-code" }, "raise_signal"),
                    " or ",
                    h("code", { className: "ps-wh-code" }, "enqueue_prompt"),
                    " bindings.",
                ),
            ),
            isAdmin ? h("button", { type: "button", className: "ps-mini-button is-primary", onClick: () => setDialog({ kind: "createTemplate" }) }, "New template") : null,
        ),
        templates.length === 0
            ? h("div", { className: "ps-wh-empty" }, "No approved session templates configured. Create one when you want a create_session binding to spawn new sessions.")
            : h(
                "div",
                { className: "ps-wh-table-wrap" },
                h(
                    "table",
                    { className: "ps-wh-table" },
                    h("thead", null, h("tr", null, h("th", null, "Name"), h("th", null, "Agent"), h("th", null, "Namespace"), h("th", null, "Status"), h("th", { className: "is-actions" }, "Actions"))),
                    h(
                        "tbody",
                        null,
                        templates.map((t) => h(
                            "tr",
                            { key: t.templateId },
                            h("td", { className: "ps-wh-cell-strong" }, t.name),
                            h("td", null, h("code", { className: "ps-wh-code" }, t.config?.agentName || "—")),
                            h("td", null, h("span", { className: "ps-wh-tag" }, t.config?.namespace || "app")),
                            h("td", null, h(StatusPill, { status: t.revokedAt ? "revoked" : t.enabled ? "enabled" : "disabled" })),
                            h(
                                "td",
                                { className: "is-actions" },
                                isAdmin && !t.revokedAt
                                    ? h(
                                        "div",
                                        { className: "ps-wh-row-actions" },
                                        h("button", {
                                            type: "button",
                                            className: "ps-mini-button",
                                            disabled: busy,
                                            onClick: () => setDialog({ kind: "editTemplate", item: t }),
                                        }, "Edit"),
                                        h("button", {
                                            type: "button",
                                            className: "ps-mini-button is-danger",
                                            disabled: busy,
                                            onClick: () => void runAction(() => transport.revokeWebhookSessionTemplate(t.templateId), `Revoked template ${t.name}.`),
                                        }, "Revoke"),
                                    )
                                    : h("span", { className: "ps-wh-muted" }, "—"),
                            ),
                        )),
                    ),
                ),
            ),
    );

    const renderEndpoints = () => h(
        "section",
        { className: "ps-wh-card" },
        h(
            "div",
            { className: "ps-wh-card-head" },
            h(
                "div",
                { className: "ps-wh-card-title" },
                h("h4", null, "Session signal endpoints"),
                h("span", { className: "ps-admin-console__hint" }, "Inspect or mint capability URLs (/hooks/s/…) and raise direct typed signals."),
            ),
        ),
        h(
            "div",
            { className: "ps-wh-endpoint-bar" },
            h("input", {
                type: "text",
                className: "ps-wh-input",
                placeholder: "Target session ID (UUID)",
                "aria-label": "Target session ID",
                value: endpointSessionId,
                onChange: (e) => setEndpointSessionId(e.target.value),
            }),
            h(
                "div",
                { className: "ps-wh-row-actions" },
                h("button", { type: "button", className: "ps-mini-button", onClick: () => void refresh(), disabled: loading || !endpointSessionId.trim() }, "Load"),
                h("button", {
                    type: "button",
                    className: "ps-mini-button is-primary",
                    disabled: !endpointSessionId.trim(),
                    onClick: () => setDialog({ kind: "createEndpoint" }),
                }, "Mint endpoint"),
                h("button", {
                    type: "button",
                    className: "ps-mini-button",
                    disabled: !endpointSessionId.trim(),
                    onClick: () => setDialog({ kind: "raiseSignal" }),
                }, "Raise signal"),
            ),
        ),
        endpoints.length === 0
            ? h("div", { className: "ps-wh-empty" }, endpointSessionId.trim()
                ? "No signal endpoints minted for this session."
                : "Enter a session ID above to inspect existing endpoints, mint a one-time capability URL, or send a signal.")
            : h(
                "div",
                { className: "ps-wh-table-wrap" },
                h(
                    "table",
                    { className: "ps-wh-table" },
                    h("thead", null, h("tr", null, h("th", null, "Endpoint"), h("th", null, "Signal"), h("th", null, "Uses"), h("th", null, "Expires"), h("th", null, "Status"), h("th", { className: "is-actions" }, "Actions"))),
                    h(
                        "tbody",
                        null,
                        endpoints.map((ep) => h(
                            "tr",
                            { key: ep.endpointId },
                            h("td", null, h("code", { className: "ps-wh-code" }, ep.endpointId)),
                            h("td", { className: "ps-wh-cell-strong" }, ep.signalName),
                            h("td", null, ep.maxUses != null ? `${ep.useCount} / ${ep.maxUses}` : String(ep.useCount)),
                            h("td", { className: "ps-wh-nowrap" }, formatLocalTime(ep.expiresAt)),
                            h("td", null, h(StatusPill, { status: ep.revokedAt ? "revoked" : "active" })),
                            h(
                                "td",
                                { className: "is-actions" },
                                !ep.revokedAt
                                    ? h("button", {
                                        type: "button",
                                        className: "ps-mini-button is-danger",
                                        disabled: busy,
                                        onClick: () => void runAction(() => transport.revokeSignalEndpoint(ep.endpointId), `Revoked endpoint ${ep.endpointId}.`),
                                    }, "Revoke")
                                    : h("span", { className: "ps-wh-muted" }, "—"),
                            ),
                        )),
                    ),
                ),
            ),
    );

    const renderReceipts = () => h(
        "section",
        { className: "ps-wh-card" },
        h(
            "div",
            { className: "ps-wh-card-head" },
            h(
                "div",
                { className: "ps-wh-card-title" },
                h("h4", null, "Delivery receipts"),
                h("span", { className: "ps-admin-console__hint" }, "Redacted delivery history, routing outcomes, and dead-letter replay."),
            ),
            h(
                "select",
                {
                    className: "ps-wh-select",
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
            ? h("div", { className: "ps-wh-empty" }, "No webhook receipts recorded for the current filter.")
            : h(
                "div",
                { className: "ps-wh-table-wrap" },
                h(
                    "table",
                    { className: "ps-wh-table" },
                    h("thead", null, h("tr", null, h("th", null, "Receipt"), h("th", null, "Event / Signal"), h("th", null, "Status"), h("th", null, "Session"), h("th", null, "Created"), h("th", { className: "is-actions" }, "Actions"))),
                    h(
                        "tbody",
                        null,
                        receipts.map((r) => h(
                            "tr",
                            { key: r.receiptId, className: selectedReceipt?.receiptId === r.receiptId ? "is-selected" : undefined },
                            h("td", null, h("button", { type: "button", className: "ps-wh-link-btn", onClick: () => setSelectedReceipt(r) }, r.receiptId.slice(0, 14))),
                            h("td", null, r.eventType || r.summary?.signalName || "—"),
                            h("td", null, h(StatusPill, { status: r.status })),
                            h("td", null, r.sessionId ? h("code", { className: "ps-wh-code" }, r.sessionId.slice(0, 8)) : h("span", { className: "ps-wh-muted" }, "—")),
                            h("td", { className: "ps-wh-nowrap" }, formatLocalTime(r.createdAt)),
                            h(
                                "td",
                                { className: "is-actions" },
                                ["dead_lettered", "target_terminal"].includes(r.status)
                                    ? h("button", {
                                        type: "button",
                                        className: "ps-mini-button",
                                        disabled: busy,
                                        onClick: () => setDialog({ kind: "replayReceipt", item: r }),
                                    }, "Replay")
                                    : h("span", { className: "ps-wh-muted" }, "—"),
                            ),
                        )),
                    ),
                ),
            ),
        selectedReceipt
            ? h(
                "div",
                { className: "ps-wh-detail-box" },
                h(
                    "div",
                    { className: "ps-wh-card-head" },
                    h("strong", null, `Receipt ${selectedReceipt.receiptId}`),
                    h("button", { type: "button", className: "ps-mini-button", onClick: () => setSelectedReceipt(null) }, "Hide"),
                ),
                h(
                    "p",
                    { className: "ps-admin-console__hint" },
                    `Status: ${selectedReceipt.status}${selectedReceipt.errorCode ? ` (${selectedReceipt.errorCode}: ${selectedReceipt.errorMessage || ""})` : ""}`,
                ),
                h(
                    "ul",
                    { className: "ps-wh-timeline" },
                    (selectedReceipt.timeline || []).map((entry, idx) => h(
                        "li",
                        { key: `${entry.status}-${idx}` },
                        h("span", { className: "ps-wh-timeline-time" }, formatLocalTime(entry.at)),
                        h(StatusPill, { status: entry.status }),
                        entry.detail ? h("span", { className: "ps-wh-timeline-detail" }, entry.detail) : null,
                    )),
                ),
            )
            : null,
    );

    const renderHealth = () => h(
        "div",
        { className: "ps-wh-stack" },
        h(
            "section",
            { className: "ps-wh-card" },
            h(
                "div",
                { className: "ps-wh-card-head" },
                h(
                    "div",
                    { className: "ps-wh-card-title" },
                    h("h4", null, "Fleet webhook health"),
                    h("span", { className: "ps-admin-console__hint" }, "Live ingress inventory, outbox queue depth, and dead-letter backlog."),
                ),
            ),
            isAdmin
                ? (!metrics
                    ? h("div", { className: "ps-wh-empty" }, "Fleet metrics unavailable.")
                    : h(
                        "div",
                        { className: "ps-wh-stats" },
                        h("div", { className: "ps-wh-stat" }, h("span", { className: "ps-wh-stat-label" }, "Connectors"), h("strong", null, String(metrics.activeConnectors))),
                        h("div", { className: "ps-wh-stat" }, h("span", { className: "ps-wh-stat-label" }, "Bindings"), h("strong", null, String(metrics.activeBindings))),
                        h("div", { className: "ps-wh-stat" }, h("span", { className: "ps-wh-stat-label" }, "Templates"), h("strong", null, String(metrics.activeTemplates))),
                        h("div", { className: "ps-wh-stat" }, h("span", { className: "ps-wh-stat-label" }, "Signal endpoints"), h("strong", null, String(metrics.activeEndpoints))),
                        h("div", { className: "ps-wh-stat" }, h("span", { className: "ps-wh-stat-label" }, "Outbox pending / leased"), h("strong", null, `${metrics.outboxPending} / ${metrics.outboxLeased}`)),
                        h("div", { className: `ps-wh-stat${metrics.deadLetterCount > 0 ? " is-danger" : ""}` }, h("span", { className: "ps-wh-stat-label" }, "Dead-lettered"), h("strong", null, metrics.oldestDeadLetterAgeSeconds != null ? `${metrics.deadLetterCount} (${metrics.oldestDeadLetterAgeSeconds}s)` : String(metrics.deadLetterCount))),
                    ))
                : h("div", { className: "ps-wh-empty" }, "Fleet-wide webhook metrics require administrator access."),
        ),
        h(
            "section",
            { className: "ps-wh-card" },
            h(
                "div",
                { className: "ps-wh-card-head" },
                h(
                    "div",
                    { className: "ps-wh-card-title" },
                    h("h4", null, "Retention policy"),
                    h("span", { className: "ps-admin-console__hint" }, "Bounded purge windows for receipts, replay payloads, and delivery dedupe tombstones."),
                ),
                isAdmin && retentionPolicy
                    ? h("button", {
                        type: "button",
                        className: "ps-mini-button",
                        disabled: busy,
                        onClick: () => setDialog({ kind: "editRetention", item: retentionPolicy }),
                    }, "Edit policy")
                    : null,
            ),
            retentionPolicy
                ? h(
                    "dl",
                    { className: "ps-wh-kv" },
                    h("dt", null, "Revision"), h("dd", null, String(retentionPolicy.revision)),
                    h("dt", null, "Terminal receipts"), h("dd", null, `${retentionPolicy.terminalReceiptDays} days`),
                    h("dt", null, "Replay payload window"), h("dd", null, `${retentionPolicy.replayWindowDays} days`),
                    h("dt", null, "Delivery deduplication"), h("dd", null, `${retentionPolicy.dedupeRetentionDays} days`),
                    h("dt", null, "Sweep batch size"), h("dd", null, `${retentionPolicy.sweepBatchSize} rows`),
                )
                : h("div", { className: "ps-wh-empty" }, "Retention policy unavailable."),
        ),
    );

    const renderDialog = () => {
        if (mintedCapability) {
            const closeMinted = () => {
                setCopiedUrl(false);
                setMintedCapability(null);
            };
            const copyMinted = () => {
                if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                    void navigator.clipboard.writeText(mintedCapability.url).then(() => setCopiedUrl(true)).catch(() => {});
                }
            };
            return h(
                PortalModal,
                {
                    title: "One-time webhook capability URL",
                    onClose: closeMinted,
                    footer: h(
                        React.Fragment,
                        null,
                        h("button", { type: "button", className: "ps-mini-button", onClick: copyMinted }, copiedUrl ? "Copied" : "Copy URL"),
                        h("button", { type: "button", className: "ps-mini-button is-primary", onClick: closeMinted }, "Done (clear token)"),
                    ),
                },
                h("p", { className: "ps-admin-console__hint" }, "Copy this URL now. The raw capability token is shown once and is never stored in plaintext."),
                h("pre", { className: "ps-wh-codebox" }, mintedCapability.url),
                h(
                    "dl",
                    { className: "ps-wh-kv" },
                    h("dt", null, "Endpoint ID"), h("dd", null, h("code", { className: "ps-wh-code" }, mintedCapability.endpointId)),
                    h("dt", null, "Signal"), h("dd", null, mintedCapability.signalName),
                    h("dt", null, "Expires"), h("dd", null, formatLocalTime(mintedCapability.expiresAt)),
                ),
            );
        }
        if (!dialog) return null;
        if (dialog.kind === "raiseSignal") {
            return h(RaiseSignalDialog, {
                sessionId: endpointSessionId.trim(),
                busy,
                error: dialogError,
                onClose: () => setDialog(null),
                onSubmit: async (payload) => {
                    const res = await runAction(
                        () => transport.raiseSignal(endpointSessionId.trim(), payload.name, payload),
                        `Raised signal '${payload.name}'.`,
                        { inDialog: true },
                    );
                    if (res) setDialog(null);
                },
            });
        }
        if (dialog.kind === "createEndpoint") {
            return h(CreateEndpointDialog, {
                sessionId: endpointSessionId.trim(),
                busy,
                error: dialogError,
                onClose: () => { if (!busy) setDialog(null); },
                onSubmit: async (payload) => {
                    const minted = await runAction(
                        () => transport.createSignalEndpoint(endpointSessionId.trim(), payload.signalName, payload),
                        `Minted endpoint for signal '${payload.signalName}'.`,
                        { inDialog: true },
                    );
                    if (minted) {
                        setDialog(null);
                        setCopiedUrl(false);
                        setMintedCapability(minted);
                    }
                },
            });
        }
        if (dialog.kind === "replayReceipt" && dialog.item) {
            return h(
                PortalModal,
                {
                    title: `Confirm replay of ${dialog.item.receiptId.slice(0, 18)}`,
                    onClose: () => setDialog(null),
                    error: dialogError,
                    footer: h(
                        React.Fragment,
                        null,
                        h("button", { type: "button", className: "ps-mini-button", onClick: () => setDialog(null) }, "Cancel"),
                        h("button", {
                            type: "button",
                            className: "ps-mini-button is-primary",
                            disabled: busy,
                            onClick: async () => {
                                const res = await runAction(
                                    () => transport.replayWebhookReceipt(dialog.item.receiptId, { confirm: true }),
                                    `Queued replay of ${dialog.item.receiptId}.`,
                                    { inDialog: true },
                                );
                                if (res) setDialog(null);
                            },
                        }, "Confirm replay"),
                    ),
                },
                h("p", { className: "ps-admin-console__hint" }, "Replaying re-enqueues the stored sanitized event under a new receipt ID. Inspect the prior outcome before confirming."),
            );
        }
        if (dialog.kind === "createConnector" || dialog.kind === "editConnector") {
            return h(ConnectorDialog, {
                existing: dialog.item || null,
                busy,
                error: dialogError,
                onClose: () => setDialog(null),
                onSubmit: async (payload) => {
                    const res = dialog.item
                        ? await runAction(() => transport.updateWebhookConnector(dialog.item.connectorId, payload), `Updated connector ${payload.name}.`, { inDialog: true })
                        : await runAction(() => transport.createWebhookConnector(payload), `Created connector ${payload.name}.`, { inDialog: true });
                    if (res) setDialog(null);
                },
            });
        }
        if (dialog.kind === "createTemplate" || dialog.kind === "editTemplate") {
            return h(TemplateDialog, {
                existing: dialog.item || null,
                transport,
                busy,
                error: dialogError,
                onClose: () => setDialog(null),
                onSubmit: async (payload) => {
                    const res = dialog.item
                        ? await runAction(() => transport.updateWebhookSessionTemplate(dialog.item.templateId, payload), `Updated template ${payload.name}.`, { inDialog: true })
                        : await runAction(() => transport.createWebhookSessionTemplate(payload), `Created template ${payload.name}.`, { inDialog: true });
                    if (res) setDialog(null);
                },
            });
        }
        if (dialog.kind === "createBinding" || dialog.kind === "editBinding") {
            return h(BindingDialog, {
                existing: dialog.item || null,
                connectors,
                templates,
                defaultSessionId: endpointSessionId,
                isAdmin,
                busy,
                error: dialogError,
                onClose: () => setDialog(null),
                onSubmit: async (payload) => {
                    const res = dialog.item
                        ? await runAction(() => transport.updateWebhookBinding(dialog.item.bindingId, payload), `Updated binding ${payload.name}.`, { inDialog: true })
                        : await runAction(() => transport.createWebhookBinding(payload), `Created binding ${payload.name}.`, { inDialog: true });
                    if (res) setDialog(null);
                },
            });
        }
        if (dialog.kind === "testBinding" && dialog.item) {
            const boundConnector = connectors.find((c) => c.connectorId === dialog.item.connectorId) || null;
            return h(TestBindingDialog, {
                binding: dialog.item,
                provider: boundConnector?.provider || "github",
                transport,
                onClose: () => setDialog(null),
            });
        }
        if (dialog.kind === "editRetention" && dialog.item) {
            return h(RetentionPolicyDialog, {
                policy: dialog.item,
                busy,
                error: dialogError,
                onClose: () => setDialog(null),
                onSubmit: async (payload) => {
                    const res = await runAction(() => transport.updateWebhookRetentionPolicy(payload), "Updated retention policy.", { inDialog: true });
                    if (res) setDialog(null);
                },
            });
        }
        return null;
    };

    const tabCounts = {
        connectors: connectors.length,
        bindings: bindings.length,
        templates: templates.length,
        endpoints: endpoints.length,
        receipts: receipts.length,
        health: null,
    };

    return h(
        "div",
        { className: "ps-admin-detail ps-webhooks" },
        h(
            "header",
            { className: "ps-wh-header" },
            h(
                "div",
                { className: "ps-wh-header-copy" },
                h("h3", null, "Webhooks & Durable Signals"),
                h("p", { className: "ps-admin-console__hint" }, "Manage inbound provider connectors, event bindings, session capability URLs, and receipts."),
            ),
            h("button", { type: "button", className: "ps-mini-button", onClick: () => void refresh(), disabled: loading }, loading ? "Refreshing…" : "Refresh"),
        ),
        error ? h("div", { className: "ps-admin-console__error", role: "alert" }, error) : null,
        notice ? h("div", { className: "ps-wh-notice", role: "status" }, notice) : null,
        h(
            "nav",
            { className: "ps-wh-tabs", role: "tablist", "aria-label": "Webhook sections" },
            TABS.map((t) => h(
                "button",
                {
                    key: t.id,
                    type: "button",
                    role: "tab",
                    "aria-selected": tab === t.id,
                    className: `ps-wh-tab${tab === t.id ? " is-active" : ""}`,
                    onClick: () => setTab(t.id),
                },
                h("span", null, t.label),
                tabCounts[t.id] != null ? h("span", { className: "ps-wh-tab-count" }, String(tabCounts[t.id])) : null,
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

function RaiseSignalDialog({ sessionId, busy, error = null, onClose, onSubmit }) {
    const [name, setName] = React.useState("");
    const [jsonText, setJsonText] = React.useState("{}");
    const [wake, setWake] = React.useState(false);
    const [localError, setLocalError] = React.useState(null);

    const submit = () => {
        setLocalError(null);
        if (!name.trim()) {
            setLocalError("Signal name is required.");
            return;
        }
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
        {
            title: `Raise signal on ${sessionId.slice(0, 8)}`,
            onClose,
            error: localError || error,
            footer: h(
                React.Fragment,
                null,
                h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
                h("button", { type: "button", className: "ps-mini-button is-primary", disabled: busy || !name.trim(), onClick: submit }, "Raise signal"),
            ),
        },
        h("label", { className: "ps-wh-field" }, h("span", null, "Signal name"), h("input", { type: "text", className: "ps-wh-input", value: name, onChange: (e) => setName(e.target.value), placeholder: "deploy-finished" })),
        h("label", { className: "ps-wh-field" }, h("span", null, "JSON payload"), h("textarea", { className: "ps-wh-textarea", rows: 5, value: jsonText, onChange: (e) => setJsonText(e.target.value) })),
        h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: wake, onChange: (e) => setWake(e.target.checked) }), h("span", null, "Wake session if not waiting")),
    );
}

function CreateEndpointDialog({ sessionId, busy, error = null, onClose, onSubmit }) {
    const [signalName, setSignalName] = React.useState("");
    const [label, setLabel] = React.useState("");
    const [wake, setWake] = React.useState(false);
    return h(
        PortalModal,
        {
            title: `Mint signal endpoint for ${sessionId.slice(0, 8)}`,
            onClose,
            error,
            footer: h(
                React.Fragment,
                null,
                h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
                h("button", {
                    type: "button",
                    className: "ps-mini-button is-primary",
                    disabled: busy || !signalName.trim(),
                    onClick: () => void onSubmit({ signalName: signalName.trim(), label: label.trim() || undefined, wake }),
                }, "Mint URL"),
            ),
        },
        h("label", { className: "ps-wh-field" }, h("span", null, "Signal name"), h("input", { type: "text", className: "ps-wh-input", value: signalName, onChange: (e) => setSignalName(e.target.value), placeholder: "deploy-finished" })),
        h("label", { className: "ps-wh-field" }, h("span", null, "Label (optional)"), h("input", { type: "text", className: "ps-wh-input", value: label, onChange: (e) => setLabel(e.target.value), placeholder: "GitHub Actions deploy hook" })),
        h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: wake, onChange: (e) => setWake(e.target.checked) }), h("span", null, "Wake session on delivery")),
    );
}

function defaultEventsForProvider(provider) {
    return provider === "ado"
        ? ["git.pullrequest.created", "git.pullrequest.updated", "build.complete"]
        : ["pull_request", "workflow_run", "check_run"];
}

function ConnectorDialog({ existing, busy, error = null, onClose, onSubmit }) {
    const [provider, setProvider] = React.useState(existing?.provider || "github");
    const [name, setName] = React.useState(existing?.name || "");
    const [secretRef, setSecretRef] = React.useState(existing?.authConfig?.secretRef || "");
    const [usernameRef, setUsernameRef] = React.useState(existing?.authConfig?.usernameRef || "");
    const [passwordRef, setPasswordRef] = React.useState(existing?.authConfig?.passwordRef || "");
    const [allowedEvents, setAllowedEvents] = React.useState(
        (existing?.allowedEvents || defaultEventsForProvider(existing?.provider || "github")).join(", "),
    );
    const [allowedRepos, setAllowedRepos] = React.useState((existing?.allowedRepositories || []).join(", "));
    const [allowUserBindings, setAllowUserBindings] = React.useState(existing ? Boolean(existing.allowUserBindings) : true);
    const [rateLimitPerMin, setRateLimitPerMin] = React.useState(String(existing?.rateLimitPerMin ?? 120));
    const [enabled, setEnabled] = React.useState(existing ? Boolean(existing.enabled) : true);
    const [localError, setLocalError] = React.useState(null);

    const onProviderChange = (nextProvider) => {
        setProvider(nextProvider);
        if (!existing) {
            setAllowedEvents(defaultEventsForProvider(nextProvider).join(", "));
        }
    };

    const submit = () => {
        setLocalError(null);
        const events = splitCsv(allowedEvents);
        if (events.length === 0) {
            setLocalError("At least one allowed event is required.");
            return;
        }
        const authConfig = provider === "github"
            ? { secretRef: secretRef.trim() }
            : { usernameRef: usernameRef.trim(), passwordRef: passwordRef.trim() };
        const payload = {
            ...(existing ? { expectedRevision: existing.revision } : { provider }),
            name: name.trim(),
            enabled,
            authConfig,
            allowedEvents: events,
            allowedRepositories: splitCsv(allowedRepos),
            allowUserBindings,
            rateLimitPerMin: Number.parseInt(rateLimitPerMin, 10) || 120,
        };
        void onSubmit(payload);
    };

    const authReady = provider === "github"
        ? Boolean(secretRef.trim())
        : Boolean(usernameRef.trim() && passwordRef.trim());

    return h(
        PortalModal,
        {
            title: existing ? `Edit connector ${existing.name}` : "New webhook connector",
            onClose,
            error: localError || error,
            footer: h(
                React.Fragment,
                null,
                h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
                h("button", { type: "button", className: "ps-mini-button is-primary", disabled: busy || !name.trim() || !authReady, onClick: submit }, existing ? "Save changes" : "Create connector"),
            ),
        },
        !existing
            ? h("label", { className: "ps-wh-field" }, h("span", null, "Provider"), h(
                "select",
                { className: "ps-wh-select", value: provider, onChange: (e) => onProviderChange(e.target.value) },
                h("option", { value: "github" }, "GitHub"),
                h("option", { value: "ado" }, "Azure DevOps"),
            ))
            : null,
        h("label", { className: "ps-wh-field" }, h("span", null, "Name"), h("input", { type: "text", className: "ps-wh-input", value: name, onChange: (e) => setName(e.target.value), placeholder: provider === "ado" ? "ADO Pipelines" : "GitHub CI" })),
        provider === "github"
            ? h(
                "label",
                { className: "ps-wh-field" },
                h("span", null, "HMAC secret ref"),
                h("input", { type: "text", className: "ps-wh-input", value: secretRef, onChange: (e) => setSecretRef(e.target.value), placeholder: "e.g. GITHUB" }),
                h("small", { className: "ps-admin-console__hint" }, `Server reads env var PILOTSWARM_WEBHOOK_SECRET_${secretRef.trim() || "<REF>"}.`),
            )
            : h(
                "div",
                { className: "ps-wh-field-grid" },
                h(
                    "label",
                    { className: "ps-wh-field" },
                    h("span", null, "Basic username secret ref"),
                    h("input", { type: "text", className: "ps-wh-input", value: usernameRef, onChange: (e) => setUsernameRef(e.target.value), placeholder: "e.g. ADO_USER" }),
                    h("small", { className: "ps-admin-console__hint" }, `Env: PILOTSWARM_WEBHOOK_SECRET_${usernameRef.trim() || "<REF>"}`),
                ),
                h(
                    "label",
                    { className: "ps-wh-field" },
                    h("span", null, "Basic password secret ref"),
                    h("input", { type: "text", className: "ps-wh-input", value: passwordRef, onChange: (e) => setPasswordRef(e.target.value), placeholder: "e.g. ADO_PASS" }),
                    h("small", { className: "ps-admin-console__hint" }, `Env: PILOTSWARM_WEBHOOK_SECRET_${passwordRef.trim() || "<REF>"}`),
                ),
            ),
        h("label", { className: "ps-wh-field" }, h("span", null, "Allowed events (comma-separated)"), h("input", { type: "text", className: "ps-wh-input", value: allowedEvents, onChange: (e) => setAllowedEvents(e.target.value) })),
        h("label", { className: "ps-wh-field" }, h("span", null, "Allowed repositories (comma-separated, optional)"), h("input", { type: "text", className: "ps-wh-input", value: allowedRepos, onChange: (e) => setAllowedRepos(e.target.value), placeholder: "org/repo1, org/repo2" })),
        h("label", { className: "ps-wh-field" }, h("span", null, "Rate limit / min"), h("input", { type: "number", className: "ps-wh-input", value: rateLimitPerMin, onChange: (e) => setRateLimitPerMin(e.target.value) })),
        h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: allowUserBindings, onChange: (e) => setAllowUserBindings(e.target.checked) }), h("span", null, "Allow non-admin user bindings")),
        h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: enabled, onChange: (e) => setEnabled(e.target.checked) }), h("span", null, "Enabled")),
    );
}

function agentOptionKey(namespace, agentName, packageName) {
    return namespace === "package"
        ? `package:${packageName || ""}:${agentName || ""}`
        : `app::${agentName || ""}`;
}

function normalizeModelChoices(raw) {
    const top = Array.isArray(raw)
        ? raw
        : (Array.isArray(raw?.providers) ? raw.providers : (Array.isArray(raw?.models) ? raw.models : []));
    const flat = top.flatMap((entry) => (
        Array.isArray(entry?.models)
            ? entry.models.map((m) => ({
                ...m,
                providerId: m.providerId || entry.providerId || "",
            }))
            : [entry]
    ));
    const seen = new Set();
    const out = [];
    for (const m of flat) {
        if (!m) continue;
        const qualified = typeof m.qualifiedName === "string" && m.qualifiedName.trim()
            ? m.qualifiedName.trim()
            : (m.providerId && m.modelName ? `${m.providerId}:${m.modelName}` : (m.modelName || ""));
        if (!qualified || seen.has(qualified)) continue;
        seen.add(qualified);
        out.push({
            value: qualified,
            label: m.displayName && m.displayName !== qualified ? `${m.displayName} (${qualified})` : qualified,
        });
    }
    return out;
}

function TemplateDialog({ existing, transport, busy, error = null, onClose, onSubmit }) {
    const cfg = existing?.config || {};
    const [name, setName] = React.useState(existing?.name || "");
    const [agentName, setAgentName] = React.useState(cfg.agentName || "");
    const [namespace, setNamespace] = React.useState(cfg.namespace || "app");
    const [packageName, setPackageName] = React.useState(cfg.packageName || "");
    const [model, setModel] = React.useState(cfg.model || "");
    const [visibility, setVisibility] = React.useState(cfg.visibility || "private");
    const [maxConcurrentSessions, setMaxConcurrentSessions] = React.useState(cfg.maxConcurrentSessions != null ? String(cfg.maxConcurrentSessions) : "");
    const [promptTemplate, setPromptTemplate] = React.useState(cfg.promptTemplate || "");
    const [enabled, setEnabled] = React.useState(existing ? Boolean(existing.enabled) : true);
    const [localError, setLocalError] = React.useState(null);

    const [agentOptions, setAgentOptions] = React.useState([]);
    const [modelOptions, setModelOptions] = React.useState([]);
    const [catalogLoaded, setCatalogLoaded] = React.useState(false);

    React.useEffect(() => {
        let cancelled = false;
        (async () => {
            const [agentsRes, modelsRes] = await Promise.allSettled([
                typeof transport?.listCreatableAgents === "function" ? transport.listCreatableAgents() : Promise.resolve([]),
                typeof transport?.listModels === "function" ? transport.listModels() : Promise.resolve([]),
            ]);
            if (cancelled) return;
            const rawAgents = agentsRes.status === "fulfilled" && Array.isArray(agentsRes.value) ? agentsRes.value : [];
            const normalizedAgents = rawAgents
                .filter((a) => a && typeof a.name === "string" && a.name.trim())
                .map((a) => {
                    const ns = a.source === "package" ? "package" : "app";
                    const pkg = ns === "package" ? String(a.packageName || "").trim() : "";
                    const nm = a.name.trim();
                    const title = typeof a.title === "string" && a.title.trim() ? a.title.trim() : nm;
                    return {
                        key: agentOptionKey(ns, nm, pkg),
                        namespace: ns,
                        agentName: nm,
                        packageName: pkg,
                        title,
                        description: typeof a.description === "string" ? a.description.trim() : "",
                        label: ns === "package"
                            ? `${title}${title !== nm ? ` (${nm})` : ""} — ${pkg}`
                            : `${title}${title !== nm ? ` (${nm})` : ""}`,
                    };
                });
            setAgentOptions(normalizedAgents);
            setModelOptions(modelsRes.status === "fulfilled" ? normalizeModelChoices(modelsRes.value) : []);
            setCatalogLoaded(true);

            // Auto-select the first available agent for brand-new templates.
            if (!existing && normalizedAgents.length > 0) {
                setAgentName((prev) => {
                    if (prev) return prev;
                    const first = normalizedAgents[0];
                    setNamespace(first.namespace);
                    setPackageName(first.packageName);
                    return first.agentName;
                });
            }
        })();
        return () => { cancelled = true; };
    }, [transport, existing]);

    const appAgents = agentOptions.filter((a) => a.namespace === "app");
    const pkgAgents = agentOptions.filter((a) => a.namespace === "package");
    const selectedKey = agentName ? agentOptionKey(namespace, agentName, packageName) : "";
    const selectedAgent = agentOptions.find((a) => a.key === selectedKey) || null;
    const hasCustomSavedAgent = Boolean(agentName && catalogLoaded && !selectedAgent);
    const hasCustomSavedModel = Boolean(model && catalogLoaded && !modelOptions.some((m) => m.value === model));

    const onSelectAgent = (nextKey) => {
        const picked = agentOptions.find((a) => a.key === nextKey);
        if (!picked) return;
        setAgentName(picked.agentName);
        setNamespace(picked.namespace);
        setPackageName(picked.packageName);
    };

    const submit = () => {
        setLocalError(null);
        if (!agentName.trim()) {
            setLocalError("Select an agent for this template.");
            return;
        }
        if (namespace === "package" && !packageName.trim()) {
            setLocalError("Package name is required when namespace is 'package'.");
            return;
        }
        // Preserve unedited policy fields (allowedTools, workspace, reasoningEffort, contextTier).
        const config = {
            ...cfg,
            agentName: agentName.trim(),
            namespace,
            visibility,
        };
        if (namespace === "package" && packageName.trim()) config.packageName = packageName.trim();
        else delete config.packageName;
        if (model.trim()) config.model = model.trim();
        else delete config.model;
        if (maxConcurrentSessions.trim()) config.maxConcurrentSessions = Number.parseInt(maxConcurrentSessions, 10);
        else delete config.maxConcurrentSessions;
        if (promptTemplate.trim()) config.promptTemplate = promptTemplate.trim();
        else delete config.promptTemplate;

        void onSubmit({
            ...(existing ? { expectedRevision: existing.revision } : {}),
            name: name.trim(),
            enabled,
            config,
        });
    };

    return h(
        PortalModal,
        {
            title: existing ? `Edit template ${existing.name}` : "New approved session template",
            onClose,
            error: localError || error,
            footer: h(
                React.Fragment,
                null,
                h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
                h("button", { type: "button", className: "ps-mini-button is-primary", disabled: busy || !name.trim() || !agentName.trim(), onClick: submit }, existing ? "Save changes" : "Create template"),
            ),
        },
        h("label", { className: "ps-wh-field" }, h("span", null, "Template name"), h("input", { type: "text", className: "ps-wh-input", value: name, onChange: (e) => setName(e.target.value), placeholder: "PR Reviewer Template" })),
        agentOptions.length > 0
            ? h(
                "label",
                { className: "ps-wh-field" },
                h("span", null, "Agent"),
                h(
                    "select",
                    { className: "ps-wh-select", value: selectedKey, onChange: (e) => onSelectAgent(e.target.value) },
                    hasCustomSavedAgent
                        ? h("option", { value: selectedKey }, `${agentName} (${namespace === "package" ? `${packageName} · ` : ""}${namespace} — current)`)
                        : null,
                    appAgents.length > 0
                        ? h(
                            "optgroup",
                            { label: "App agents" },
                            appAgents.map((a) => h("option", { key: a.key, value: a.key }, a.label)),
                        )
                        : null,
                    pkgAgents.length > 0
                        ? h(
                            "optgroup",
                            { label: "Package agents" },
                            pkgAgents.map((a) => h("option", { key: a.key, value: a.key }, a.label)),
                        )
                        : null,
                ),
                h(
                    "small",
                    { className: "ps-admin-console__hint" },
                    selectedAgent
                        ? `${selectedAgent.namespace === "package" ? `Package: ${selectedAgent.packageName}` : "App agent"} · ${selectedAgent.agentName}${selectedAgent.description ? ` — ${selectedAgent.description}` : ""}`
                        : (agentName ? `${namespace}${packageName ? ` · ${packageName}` : ""} · ${agentName}` : "Loading available agents…"),
                ),
            )
            : h(
                React.Fragment,
                null,
                h(
                    "div",
                    { className: "ps-wh-field-grid" },
                    h("label", { className: "ps-wh-field" }, h("span", null, "Agent name"), h("input", { type: "text", className: "ps-wh-input", value: agentName, onChange: (e) => setAgentName(e.target.value), placeholder: catalogLoaded ? "pilotswarm" : "Loading agents…" })),
                    h("label", { className: "ps-wh-field" }, h("span", null, "Namespace"), h(
                        "select",
                        { className: "ps-wh-select", value: namespace, onChange: (e) => setNamespace(e.target.value) },
                        h("option", { value: "app" }, "App"),
                        h("option", { value: "package" }, "Package"),
                    )),
                ),
                namespace === "package"
                    ? h("label", { className: "ps-wh-field" }, h("span", null, "Package name"), h("input", { type: "text", className: "ps-wh-input", value: packageName, onChange: (e) => setPackageName(e.target.value) }))
                    : null,
            ),
        h(
            "div",
            { className: "ps-wh-field-grid" },
            modelOptions.length > 0
                ? h(
                    "label",
                    { className: "ps-wh-field" },
                    h("span", null, "Model (optional)"),
                    h(
                        "select",
                        { className: "ps-wh-select", value: model, onChange: (e) => setModel(e.target.value) },
                        h("option", { value: "" }, "Default model"),
                        hasCustomSavedModel ? h("option", { value: model }, `${model} (current)`) : null,
                        modelOptions.map((m) => h("option", { key: m.value, value: m.value }, m.label)),
                    ),
                )
                : h("label", { className: "ps-wh-field" }, h("span", null, "Model (optional)"), h("input", { type: "text", className: "ps-wh-input", value: model, onChange: (e) => setModel(e.target.value), placeholder: "provider:model" })),
            h("label", { className: "ps-wh-field" }, h("span", null, "Visibility"), h(
                "select",
                { className: "ps-wh-select", value: visibility, onChange: (e) => setVisibility(e.target.value) },
                h("option", { value: "private" }, "private"),
                h("option", { value: "shared_read" }, "shared_read"),
                h("option", { value: "shared_write" }, "shared_write"),
            )),
        ),
        h("label", { className: "ps-wh-field" }, h("span", null, "Max concurrent sessions (optional)"), h("input", { type: "number", className: "ps-wh-input", value: maxConcurrentSessions, onChange: (e) => setMaxConcurrentSessions(e.target.value) })),
        h("label", { className: "ps-wh-field" }, h("span", null, "Default prompt template (optional)"), h("textarea", { className: "ps-wh-textarea", rows: 3, value: promptTemplate, onChange: (e) => setPromptTemplate(e.target.value) })),
        h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: enabled, onChange: (e) => setEnabled(e.target.checked) }), h("span", null, "Enabled")),
    );
}

function BindingDialog({ existing, connectors, templates, defaultSessionId, isAdmin, busy, error = null, onClose, onSubmit }) {
    const initialConnectorId = existing?.connectorId || connectors[0]?.connectorId || "";
    const initialConnector = connectors.find((c) => c.connectorId === initialConnectorId) || null;
    const defaultEv = initialConnector?.allowedEvents?.[0]
        || (initialConnector?.provider === "ado" ? "git.pullrequest.created" : "pull_request");

    const [connectorId, setConnectorId] = React.useState(initialConnectorId);
    const [name, setName] = React.useState(existing?.name || "");
    const [eventTypes, setEventTypes] = React.useState((existing?.eventTypes || [defaultEv]).join(", "));
    const [filterRepo, setFilterRepo] = React.useState(Array.isArray(existing?.filters?.repository) ? existing.filters.repository.join(", ") : (existing?.filters?.repository || ""));
    const [filterBranch, setFilterBranch] = React.useState(Array.isArray(existing?.filters?.branch) ? existing.filters.branch.join(", ") : (existing?.filters?.branch || ""));
    const [filterAction, setFilterAction] = React.useState(Array.isArray(existing?.filters?.action) ? existing.filters.action.join(", ") : (existing?.filters?.action || ""));
    const [repoDirty, setRepoDirty] = React.useState(false);
    const [branchDirty, setBranchDirty] = React.useState(false);
    const [actionDirty, setActionDirty] = React.useState(false);
    const [actionKind, setActionKind] = React.useState(existing?.actionKind || "raise_signal");
    const [targetSessionId, setTargetSessionId] = React.useState(existing?.actionConfig?.targetSessionId || defaultSessionId || "");
    const [signalName, setSignalName] = React.useState(existing?.actionConfig?.signalName || "pr_opened");
    const [wake, setWake] = React.useState(Boolean(existing?.actionConfig?.wake));
    const [templateId, setTemplateId] = React.useState(existing?.actionConfig?.templateId || templates[0]?.templateId || "");
    const [promptTemplate, setPromptTemplate] = React.useState(existing?.actionConfig?.promptTemplate || "");
    const [coalesceEnabled, setCoalesceEnabled] = React.useState(Boolean(existing?.coalescing));
    const [coalesceKey, setCoalesceKey] = React.useState(existing?.coalescing?.key || "repository_pull_request");
    const [coalesceOnMatch, setCoalesceOnMatch] = React.useState(existing?.coalescing?.onMatch || "enqueue_prompt");
    const [coalesceSignal, setCoalesceSignal] = React.useState(existing?.coalescing?.signalName || "pr_updated");
    const [coalesceWake, setCoalesceWake] = React.useState(existing?.coalescing ? Boolean(existing.coalescing.wake) : true);
    const [coalescePrompt, setCoalescePrompt] = React.useState(existing?.coalescing?.promptTemplate || "");
    const [rateLimitPerMin, setRateLimitPerMin] = React.useState(String(existing?.rateLimitPerMin ?? 60));
    const [enabled, setEnabled] = React.useState(existing ? Boolean(existing.enabled) : true);
    const [localError, setLocalError] = React.useState(null);

    const onConnectorChange = (nextId) => {
        setConnectorId(nextId);
        if (!existing) {
            const conn = connectors.find((c) => c.connectorId === nextId);
            if (conn?.allowedEvents?.length) {
                setEventTypes(conn.allowedEvents[0]);
            }
        }
    };

    const submit = () => {
        setLocalError(null);
        const events = splitCsv(eventTypes);
        if (events.length === 0) {
            setLocalError("At least one event type is required.");
            return;
        }
        if (actionKind === "create_session") {
            if (!templateId.trim()) {
                setLocalError("Select an approved session template (create one in the Templates tab first).");
                return;
            }
            if (coalesceEnabled && coalesceOnMatch === "raise_signal" && !coalesceSignal.trim()) {
                setLocalError("Coalesced signal name is required when onMatch is raise_signal.");
                return;
            }
        } else {
            if (!targetSessionId.trim()) {
                setLocalError(`Target session ID is required for ${actionKind} bindings.`);
                return;
            }
            if (actionKind === "raise_signal" && !signalName.trim()) {
                setLocalError("Signal name is required for raise_signal bindings.");
                return;
            }
        }

        // Preserve untouched filter fields verbatim (including comma-bearing or empty-string literals).
        const filters = { ...(existing?.filters || {}) };
        if (!existing || repoDirty) {
            const repos = splitCsv(filterRepo);
            if (repos.length === 1) filters.repository = repos[0];
            else if (repos.length > 1) filters.repository = repos;
            else delete filters.repository;
        }
        if (!existing || branchDirty) {
            const branches = splitCsv(filterBranch);
            if (branches.length === 1) filters.branch = branches[0];
            else if (branches.length > 1) filters.branch = branches;
            else delete filters.branch;
        }
        if (!existing || actionDirty) {
            const actions = splitCsv(filterAction);
            if (actions.length === 1) filters.action = actions[0];
            else if (actions.length > 1) filters.action = actions;
            else delete filters.action;
        }

        // Preserve unedited actionConfig fields (such as titleTemplate).
        const baseActionConfig = existing?.actionConfig ? { ...existing.actionConfig } : {};
        let actionConfig;
        if (actionKind === "create_session") {
            actionConfig = { ...baseActionConfig, templateId: templateId.trim() };
            if (isAdmin) {
                if (promptTemplate.trim()) actionConfig.promptTemplate = promptTemplate.trim();
                else delete actionConfig.promptTemplate;
            } else {
                delete actionConfig.promptTemplate;
            }
        } else if (actionKind === "raise_signal") {
            actionConfig = { targetSessionId: targetSessionId.trim(), signalName: signalName.trim(), wake };
        } else {
            actionConfig = {
                targetSessionId: targetSessionId.trim(),
                ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
            };
        }

        const coalescing = actionKind === "create_session" && coalesceEnabled
            ? {
                key: coalesceKey,
                onMatch: coalesceOnMatch,
                ...(coalesceOnMatch === "raise_signal" ? { signalName: coalesceSignal.trim(), wake: coalesceWake } : {}),
                ...(isAdmin && coalescePrompt.trim() ? { promptTemplate: coalescePrompt.trim() } : {}),
            }
            : null;

        const filtersChanged = !existing || repoDirty || branchDirty || actionDirty;
        void onSubmit({
            ...(existing ? { expectedRevision: existing.revision } : { connectorId, actionKind }),
            name: name.trim(),
            enabled,
            eventTypes: events,
            ...(filtersChanged ? { filters } : {}),
            actionConfig,
            ...(actionKind === "create_session" ? { coalescing } : {}),
            rateLimitPerMin: Number.parseInt(rateLimitPerMin, 10) || 60,
        });
    };

    return h(
        PortalModal,
        {
            title: existing ? `Edit binding ${existing.name}` : "New webhook binding",
            onClose,
            error: localError || error,
            footer: h(
                React.Fragment,
                null,
                h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
                h("button", { type: "button", className: "ps-mini-button is-primary", disabled: busy || !name.trim(), onClick: submit }, existing ? "Save changes" : "Create binding"),
            ),
        },
        !existing
            ? h("label", { className: "ps-wh-field" }, h("span", null, "Connector"), h(
                "select",
                { className: "ps-wh-select", value: connectorId, onChange: (e) => onConnectorChange(e.target.value) },
                connectors.map((c) => h("option", { key: c.connectorId, value: c.connectorId }, `${c.name} (${c.provider})`)),
            ))
            : null,
        h("label", { className: "ps-wh-field" }, h("span", null, "Binding name"), h("input", { type: "text", className: "ps-wh-input", value: name, onChange: (e) => setName(e.target.value), placeholder: "PR Signal Binding" })),
        h("label", { className: "ps-wh-field" }, h("span", null, "Events (comma-separated)"), h("input", { type: "text", className: "ps-wh-input", value: eventTypes, onChange: (e) => setEventTypes(e.target.value) })),
        h(
            "div",
            { className: "ps-wh-field-grid" },
            h("label", { className: "ps-wh-field" }, h("span", null, "Filter: repositories (optional)"), h("input", { type: "text", className: "ps-wh-input", value: filterRepo, onChange: (e) => { setFilterRepo(e.target.value); setRepoDirty(true); }, placeholder: "org/repo" })),
            h("label", { className: "ps-wh-field" }, h("span", null, "Filter: branches (optional)"), h("input", { type: "text", className: "ps-wh-input", value: filterBranch, onChange: (e) => { setFilterBranch(e.target.value); setBranchDirty(true); }, placeholder: "main" })),
        ),
        h("label", { className: "ps-wh-field" }, h("span", null, "Filter: actions (optional)"), h("input", { type: "text", className: "ps-wh-input", value: filterAction, onChange: (e) => { setFilterAction(e.target.value); setActionDirty(true); }, placeholder: "opened, synchronize" })),
        !existing
            ? h("label", { className: "ps-wh-field" }, h("span", null, "Action kind"), h(
                "select",
                { className: "ps-wh-select", value: actionKind, onChange: (e) => setActionKind(e.target.value) },
                h("option", { value: "raise_signal" }, "raise_signal"),
                h("option", { value: "enqueue_prompt" }, "enqueue_prompt"),
                h("option", { value: "create_session" }, "create_session"),
            ))
            : null,
        actionKind === "create_session"
            ? h(
                React.Fragment,
                null,
                h("label", { className: "ps-wh-field" }, h("span", null, "Approved template"), h(
                    "select",
                    { className: "ps-wh-select", value: templateId, onChange: (e) => setTemplateId(e.target.value) },
                    templates.map((t) => h("option", { key: t.templateId, value: t.templateId }, t.name)),
                )),
                isAdmin
                    ? h("label", { className: "ps-wh-field" }, h("span", null, "Prompt template override (admin, optional)"), h("textarea", { className: "ps-wh-textarea", rows: 2, value: promptTemplate, onChange: (e) => setPromptTemplate(e.target.value) }))
                    : null,
                h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: coalesceEnabled, onChange: (e) => setCoalesceEnabled(e.target.checked) }), h("span", null, "Coalesce active sessions by PR")),
                coalesceEnabled
                    ? h(
                        "div",
                        { className: "ps-wh-subpanel" },
                        h(
                            "div",
                            { className: "ps-wh-field-grid" },
                            h("label", { className: "ps-wh-field" }, h("span", null, "Coalesce key"), h(
                                "select",
                                { className: "ps-wh-select", value: coalesceKey, onChange: (e) => setCoalesceKey(e.target.value) },
                                h("option", { value: "repository_pull_request" }, "repository_pull_request"),
                            )),
                            h("label", { className: "ps-wh-field" }, h("span", null, "On active session match"), h(
                                "select",
                                { className: "ps-wh-select", value: coalesceOnMatch, onChange: (e) => setCoalesceOnMatch(e.target.value) },
                                h("option", { value: "enqueue_prompt" }, "enqueue_prompt"),
                                h("option", { value: "raise_signal" }, "raise_signal"),
                                h("option", { value: "noop" }, "noop"),
                            )),
                        ),
                        coalesceOnMatch === "raise_signal"
                            ? h(
                                React.Fragment,
                                null,
                                h("label", { className: "ps-wh-field" }, h("span", null, "Coalesced signal name"), h("input", { type: "text", className: "ps-wh-input", value: coalesceSignal, onChange: (e) => setCoalesceSignal(e.target.value) })),
                                h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: coalesceWake, onChange: (e) => setCoalesceWake(e.target.checked) }), h("span", null, "Wake coalesced session")),
                            )
                            : null,
                        isAdmin && coalesceOnMatch === "enqueue_prompt"
                            ? h("label", { className: "ps-wh-field" }, h("span", null, "Coalesced prompt template (admin, optional)"), h("textarea", { className: "ps-wh-textarea", rows: 2, value: coalescePrompt, onChange: (e) => setCoalescePrompt(e.target.value) }))
                            : null,
                    )
                    : null,
            )
            : h(
                React.Fragment,
                null,
                h("label", { className: "ps-wh-field" }, h("span", null, "Target session ID"), h("input", { type: "text", className: "ps-wh-input", value: targetSessionId, onChange: (e) => setTargetSessionId(e.target.value), placeholder: "Session UUID (required)" })),
                actionKind === "raise_signal"
                    ? h(
                        React.Fragment,
                        null,
                        h("label", { className: "ps-wh-field" }, h("span", null, "Signal name"), h("input", { type: "text", className: "ps-wh-input", value: signalName, onChange: (e) => setSignalName(e.target.value) })),
                        h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: wake, onChange: (e) => setWake(e.target.checked) }), h("span", null, "Wake session")),
                    )
                    : h("label", { className: "ps-wh-field" }, h("span", null, "Prompt template (optional)"), h("textarea", { className: "ps-wh-textarea", rows: 2, value: promptTemplate, onChange: (e) => setPromptTemplate(e.target.value) })),
            ),
        h("label", { className: "ps-wh-field" }, h("span", null, "Rate limit / min"), h("input", { type: "number", className: "ps-wh-input", value: rateLimitPerMin, onChange: (e) => setRateLimitPerMin(e.target.value) })),
        h("label", { className: "ps-wh-check" }, h("input", { type: "checkbox", checked: enabled, onChange: (e) => setEnabled(e.target.checked) }), h("span", null, "Enabled")),
    );
}

function TestBindingDialog({ binding, provider = "github", transport, onClose }) {
    const isAdo = provider === "ado";
    const defaultEvent = binding.eventTypes?.[0] || (isAdo ? "git.pullrequest.created" : "pull_request");
    const defaultPayload = isAdo
        ? {
            id: "dry-run-delivery-1",
            eventType: defaultEvent,
            resource: {
                pullRequestId: 42,
                status: "active",
                sourceRefName: "refs/heads/feature/test",
                repository: { name: "repo", project: { name: "Project" } },
            },
        }
        : { action: "opened", repository: { full_name: "org/repo" } };

    const [sampleText, setSampleText] = React.useState(JSON.stringify(defaultPayload, null, 2));
    const [eventHeader, setEventHeader] = React.useState(defaultEvent);
    const [result, setResult] = React.useState(null);
    const [localError, setLocalError] = React.useState(null);
    const [running, setRunning] = React.useState(false);

    const runTest = async () => {
        setLocalError(null);
        setResult(null);
        let parsed;
        try {
            parsed = JSON.parse(sampleText);
        } catch {
            setLocalError("Sample payload must be valid JSON.");
            return;
        }
        setRunning(true);
        try {
            const sampleHeaders = isAdo ? {} : { "x-github-event": eventHeader, "x-github-delivery": "dry-run-delivery-1" };
            const res = await transport.testWebhookBinding(binding.bindingId, parsed, { sampleHeaders });
            setResult(res);
        } catch (err) {
            setLocalError(err?.message || String(err));
        } finally {
            setRunning(false);
        }
    };

    return h(
        PortalModal,
        {
            title: `Dry-run test (${provider}): ${binding.name}`,
            onClose,
            error: localError,
            footer: h(
                React.Fragment,
                null,
                h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Close"),
                h("button", { type: "button", className: "ps-mini-button is-primary", disabled: running, onClick: () => void runTest() }, running ? "Testing…" : "Run dry-run"),
            ),
        },
        !isAdo
            ? h("label", { className: "ps-wh-field" }, h("span", null, "Event type header (x-github-event)"), h("input", { type: "text", className: "ps-wh-input", value: eventHeader, onChange: (e) => setEventHeader(e.target.value) }))
            : null,
        h("label", { className: "ps-wh-field" }, h("span", null, "Sample JSON payload"), h("textarea", { className: "ps-wh-textarea", rows: 6, value: sampleText, onChange: (e) => setSampleText(e.target.value) })),
        result
            ? h("pre", { className: "ps-wh-codebox" }, JSON.stringify(result, null, 2))
            : null,
    );
}

function RetentionPolicyDialog({ policy, busy, error = null, onClose, onSubmit }) {
    const [terminalDays, setTerminalDays] = React.useState(String(policy.terminalReceiptDays ?? 30));
    const [replayDays, setReplayDays] = React.useState(String(policy.replayWindowDays ?? 30));
    const [dedupeDays, setDedupeDays] = React.useState(String(policy.dedupeRetentionDays ?? 30));
    const [batchSize, setBatchSize] = React.useState(String(policy.sweepBatchSize ?? 500));

    return h(
        PortalModal,
        {
            title: "Edit webhook retention policy",
            onClose,
            error,
            footer: h(
                React.Fragment,
                null,
                h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
                h("button", {
                    type: "button",
                    className: "ps-mini-button is-primary",
                    disabled: busy,
                    onClick: () => void onSubmit({
                        terminalReceiptDays: Number.parseInt(terminalDays, 10),
                        replayWindowDays: Number.parseInt(replayDays, 10),
                        dedupeRetentionDays: Number.parseInt(dedupeDays, 10),
                        sweepBatchSize: Number.parseInt(batchSize, 10),
                        expectedRevision: policy.revision,
                    }),
                }, "Save policy"),
            ),
        },
        h(
            "div",
            { className: "ps-wh-field-grid" },
            h("label", { className: "ps-wh-field" }, h("span", null, "Terminal receipts (days, 1–365)"), h("input", { type: "number", className: "ps-wh-input", value: terminalDays, onChange: (e) => setTerminalDays(e.target.value) })),
            h("label", { className: "ps-wh-field" }, h("span", null, "Replay window (days, 1–365)"), h("input", { type: "number", className: "ps-wh-input", value: replayDays, onChange: (e) => setReplayDays(e.target.value) })),
            h("label", { className: "ps-wh-field" }, h("span", null, "Delivery dedupe (days, 1–3650)"), h("input", { type: "number", className: "ps-wh-input", value: dedupeDays, onChange: (e) => setDedupeDays(e.target.value) })),
            h("label", { className: "ps-wh-field" }, h("span", null, "Sweep batch size (10–5000)"), h("input", { type: "number", className: "ps-wh-input", value: batchSize, onChange: (e) => setBatchSize(e.target.value) })),
        ),
    );
}
