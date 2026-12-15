import { selectSessionSignalWait } from "./session-signals.js";
import { formatLocalTime } from "./formatting.js";
import { WEBHOOK_CAPABILITY_WARNING, WEBHOOK_DRY_RUN_HELP, WEBHOOK_POLICY_HELP, webhookText } from "./webhook-validation.js";
import { createWebhookState, webhookViewer, webhookIsOpen, webhookResourceId, webhookCanManage, WEBHOOK_TABS } from "./webhook-state.js";

export function webhookReceiptMeaning(status) {
    if (status === "consumed") return "Consumed by the session";
    if (status === "queued") return "Queued durably; not yet confirmed consumed";
    if (status === "routed") return "Routing accepted; consumption is not confirmed";
    if (["received", "authenticated", "normalized", "matched"].includes(status)) return "Accepted for processing; not yet queued or consumed";
    if (status === "dead_lettered") return "Dead-lettered; inspect the error and timeline before explicit replay";
    if (status === "duplicate") return "Duplicate delivery; no additional successful consumption implied";
    if (status === "dropped") return "Dropped without consumption";
    return "No successful consumption confirmed; inspect status/error";
}
function safeJson(value) { return webhookText(JSON.stringify(value, null, 2)); }
function endpointState(row, now) {
    return row.revokedAt ? "revoked" : Date.parse(row.expiresAt) <= now ? "expired"
        : row.maxUses != null && row.useCount >= row.maxUses ? "exhausted" : "active";
}

export function selectWebhookConsole(state) {
    const value = state.admin?.webhooks || createWebhookState();
    const viewer = webhookViewer(state);
    const now = Date.now();
    const bucket = value[value.tab] || {};
    const rows = (bucket.rows || []).map(row => ({
        ...row,
        rowId: webhookResourceId(value.tab, row),
        selected: webhookResourceId(value.tab, row) === bucket.selectedId,
        title: webhookText(row.label || row.receiptId || row.endpointId || row.id),
        stateLabel: webhookText(row.status || row.state || endpointState(row, now)),
    }));
    const resource = (bucket.rows || []).find(row => webhookResourceId(value.tab, row) === bucket.selectedId) || null;
    const selected = value.tab === "receipts" && bucket.detail?.receiptId === bucket.selectedId ? bucket.detail : resource;
    const revoked = selected?.state === "revoked" || Boolean(selected?.revokedAt);
    const canManage = selected && webhookCanManage(state, selected);
    const sessionRows = Object.values(state.sessions?.byId || {})
        .filter(row => !row.isGroup && !row.isSystem && !row.isService
            && !["completed", "failed", "cancelled", "terminated"].includes(row.status))
        .map(row => ({ id: row.sessionId, label: webhookText(!row.title || row.title === row.sessionId
            ? row.sessionId : `${row.title} · ${row.sessionId}`) }));
    const session = state.sessions?.byId?.[value.sessionId];
    const signalData = value.signalState.data;
    const wait = signalData?.pendingWait;
    const activeWait = signalData ? wait : !value.signalState.error ? session?.signalWait : null;
    const endpointWarnings = activeWait && value.endpoints.loaded && !value.endpoints.loading && !value.endpoints.error
        ? value.endpoints.rows.filter(row => activeWait.names?.includes(row.signalName) && endpointState(row, now) !== "active")
            .map(row => `Endpoint "${webhookText(row.label || row.endpointId)}" for ${webhookText(row.signalName)} is ${endpointState(row, now)}. The wait remains active; other authorized producers can still raise this signal.`)
        : [];
    const waitText = signalData
        ? (wait ? selectSessionSignalWait({ status: signalData.interrupted ? "running" : "waiting",
            signalWait: wait, signalWaitInterrupted: signalData.interrupted })?.text || "No active signal wait" : "No active signal wait")
        : selectSessionSignalWait(session)?.text || "Refresh signal state to inspect the current wait.";
    const detailLines = selected ? safeJson(selected).split("\n") : ["Select a row to inspect its redacted metadata."];
    if (value.tab === "connectors" && selected) detailLines.unshift("Authentication configured is not proof that credentials resolve or deliveries succeed.", "");
    if (value.tab === "templates") detailLines.unshift(WEBHOOK_POLICY_HELP, "");
    if (value.tab === "receipts" && selected) detailLines.unshift(webhookReceiptMeaning(selected.status), "");
    const replayDeadline = selected?.replayExpiresAt ? Date.parse(selected.replayExpiresAt) : null;
    const replayExpired = replayDeadline !== null && (!Number.isFinite(replayDeadline) || replayDeadline <= now);
    const replayUnavailable = !selected ? null : replayExpired ? "The replay window has expired. No new replay can be requested."
        : selected.payloadRetained === false ? "Routing data is no longer retained. This receipt cannot be replayed."
            : selected.replayAvailable !== true ? "Replay is not currently available. Refresh to check status, retained data and replay limits." : null;
    if (value.tab === "receipts" && selected) {
        if (selected.replayExpiresAt) detailLines.unshift(`Replay deadline: ${formatLocalTime(selected.replayExpiresAt) || webhookText(selected.replayExpiresAt)}`);
        if (selected.receiptExpiresAt) detailLines.unshift(`History expires: ${formatLocalTime(selected.receiptExpiresAt) || webhookText(selected.receiptExpiresAt)}`);
        if (replayUnavailable) detailLines.unshift(replayUnavailable);
    }
    const busy = Boolean(value.pending || value.activating);
    const editor = value.editor ? {
        ...value.editor,
        // Drafts are user-authored JSON/config only; saved auth refs are never
        // fetched or repopulated. Native text rendering is always plain text.
        activeField: value.editor.fields[value.editor.fieldIndex || 0],
    } : null;
    const connectorPath = value.tab === "connectors" && typeof selected?.id === "string" && selected.id
        ? `/hooks/c/${encodeURIComponent(selected.id)}` : null;
    const connectorDelivery = connectorPath ? {
        url: `${value.publicOrigin || ""}${connectorPath}`,
        relative: !value.publicOrigin,
        label: value.publicOrigin ? "Delivery URL" : "Relative delivery path",
    } : null;
    return {
        visible: webhookIsOpen(state), tab: value.tab, tabs: WEBHOOK_TABS, isAdmin: viewer.isAdmin,
        ingressEnabled: value.ingressEnabled,
        ingressText: value.ingressEnabled === true
            ? "Bootstrap reports webhook ingress enabled on this host. Authentication and delivery are not verified."
            : value.ingressEnabled === false
                ? "Bootstrap reports webhook ingress disabled on this host. Management policies can still be configured, subject to authorization."
                : "Webhook ingress status is unavailable on this connection. Management operations remain subject to server authorization.",
        scopeNote: "Only server-visible resources and bounded viewer-scoped receipt aggregates are shown. Mutations are authorized again by the server.",
        rows, selected, selectedId: bucket.selectedId, loading: bucket.loading === true || value.activating === true,
        loaded: bucket.loaded === true, loadError: bucket.error || null,
        connectionError: state.connection?.error ? "Connection is unavailable. Refresh to check the current server state." : null,
        error: value.error, notice: value.notice, busy, pending: value.pending,
        canCreate: !busy && (["bindings"].includes(value.tab)
            || value.tab === "endpoints" && Boolean(value.sessionId)
            || ["connectors", "templates"].includes(value.tab) && viewer.isAdmin),
        canEdit: !busy && !bucket.loading && !bucket.error && canManage && !revoked && ["connectors", "bindings", "templates"].includes(value.tab),
        canRevoke: !busy && !bucket.loading && !bucket.error && canManage && !revoked && value.tab !== "receipts",
        canTest: !busy && !bucket.loading && !bucket.error && canManage && !revoked && value.tab === "bindings",
        canReplay: !busy && !bucket.loading && !bucket.detailLoading && !bucket.detailError && !bucket.error
            && selected?.replayAvailable === true && !replayUnavailable && value.tab === "receipts",
        replayUnavailable,
        canEditRetention: !busy && viewer.isAdmin && value.tab === "health" && value.health.loaded
            && !value.health.loading && !value.health.error && Number.isInteger(value.health.data?.retention?.policy?.revision),
        canRaise: !busy && Boolean(value.sessionId),
        connectorDelivery,
        canCopyConnector: Boolean(connectorDelivery) && !busy && !bucket.loading && !bucket.error && !editor && !value.capabilityId && !state.ui.modal,
        sessionId: value.sessionId, sessionRows, signalState: value.signalState, waitText: webhookText(waitText), endpointWarnings,
        detailLines, detailOffset: value.detailOffset,
        editor, capabilityId: value.capabilityId, capabilityWarning: WEBHOOK_CAPABILITY_WARNING, copyStatus: value.copyStatus,
        testResult: value.testResult, testHelp: WEBHOOK_DRY_RUN_HELP,
        receipts: value.receipts, health: value.health,
        help: editor ? "Tab/Shift+Tab field · ↑/↓ choice · Enter submit · Ctrl+J JSON newline · Esc cancel"
            : value.capabilityId ? "c copy capability URL · Ctrl+U/D scroll · Esc close and erase"
                : `${value.tab === "connectors" ? "c copy delivery URL/path · " : ""}1–6/Tab page · j/k select · n create · e edit${value.tab === "health" ? " retention policy" : ""} · d revoke · t dry-run · s target session · u raise · f filters · p replay · o open receipt session · v related receipts · [/] receipts · r refresh · Ctrl+U/D scroll · m providers · Esc close`,
    };
}

export function buildWebhookConsoleLines(view) {
    const line = (text, color = "white") => [{ text: webhookText(text), color }];
    const lines = [
        line(view.tabs.map((tab, index) => `${index + 1} ${tab.label}${tab.id === view.tab ? " *" : ""}`).join(" · "), "cyan"),
        line(view.ingressText, view.ingressEnabled === false ? "yellow" : "gray"),
        line(view.scopeNote, "gray"),
    ];
    if (view.loading) lines.push(line("Loading…", "yellow"));
    if (view.connectionError) lines.push(line(view.connectionError, "red"));
    if (view.loadError) lines.push(line(`Read failed: ${view.loadError}`, "red"));
    if (view.pending) lines.push(line(`Pending: ${view.pending}. No automatic retries.`, "yellow"));
    if (view.error) lines.push(line(view.error, "red"));
    if (view.notice) lines.push(line(view.notice, "green"));
    if (view.tab === "health") {
        if (view.health.data) {
            lines.push(line(`Pending: ${view.health.data.pending} · oldest ${view.health.data.oldestPendingAgeSeconds}s`));
            lines.push(line(`Dead-lettered: ${view.health.data.deadLettered} · oldest ${view.health.data.oldestDeadLetterAgeSeconds}s`, "yellow"));
            for (const row of view.health.data.receipts) lines.push(line(`${row.provider} · ${row.status}: ${row.count}`));
            const retention = view.health.data.retention;
            if (retention) {
                lines.push(line(`Retention: history ${retention.policy.receiptRetentionDays} days · replay ${retention.policy.replayRetentionDays} days`),
                    line(`Cleaned: ${retention.receiptsDeleted} receipts · ${retention.payloadsDeleted} payloads`),
                    line(`Last cleanup: ${retention.lastSweepAt ? formatLocalTime(retention.lastSweepAt) || webhookText(retention.lastSweepAt) : "Not yet run"}`),
                    line("Active work and delivery/creation identities are never aged out.", "gray"));
            } else lines.push(line("Retention policy is unavailable on this server.", "yellow"));
        } else if (!view.loading && !view.loadError) lines.push(line("No health snapshot loaded.", "gray"));
        lines.push(line("Receipt/error facts only. Configured authentication is not verified health.", "gray"));
    } else {
        if (view.tab === "endpoints") {
            lines.push(line(`Session: ${view.sessionId || "choose with s"}`, "cyan"), line(view.waitText, "yellow"));
            lines.push(...view.endpointWarnings.map(text => line(text, "yellow")));
            if (view.signalState.loading) lines.push(line("Loading signal state…", "gray"));
            if (view.signalState.error) lines.push(line(`Signal state: ${view.signalState.error}`, "red"));
            if (view.signalState.data) lines.push(line(`Buffered signals: ${view.signalState.data.buffered.length}`));
        }
        const index = Math.max(0, view.rows.findIndex(row => row.selected));
        const start = Math.max(0, index - 2);
        if (start) lines.push(line(`… ${start} earlier rows`, "gray"));
        for (const row of view.rows.slice(start, start + 6)) lines.push(line(`${row.selected ? "›" : " "} ${row.title} · ${row.stateLabel}`, row.selected ? "cyan" : "white"));
        if (view.rows.length > start + 6) lines.push(line(`… ${view.rows.length - start - 6} later rows`, "gray"));
        if (!view.rows.length && view.loaded && !view.loading && !view.loadError) lines.push(line("No visible resources match this view.", "gray"));
        if (view.connectorDelivery) {
            lines.push(line(`${view.connectorDelivery.label}: ${view.connectorDelivery.url}`, "cyan"),
                line(`${view.connectorDelivery.relative ? "No public origin supplied. " : ""}Public connector ID, not a capability; provider authentication is still required. c copies; no request is sent.`, "gray"));
            if (view.copyStatus) lines.push(line(view.copyStatus));
        }
        if (view.tab === "receipts") {
            lines.push(line(`Filter: ${JSON.stringify(view.receipts.query)}`, "gray"));
            if (view.receipts.detailLoading) lines.push(line("Loading receipt timeline…", "yellow"));
            if (view.receipts.detailError) lines.push(line(view.receipts.detailError, "red"));
        }
        if (view.testResult) lines.push(line(`Dry run: matches=${view.testResult.matches}, authorized=${view.testResult.authorized}, scope=${view.testResult.authorizationScope}`), line(view.testHelp, "yellow"));
        lines.push(line(""), ...view.detailLines.map(text => line(text)));
        if (view.tab === "endpoints" && view.signalState.data) {
            lines.push(line("Buffered signal metadata (payloads are not opened):", "cyan"),
                ...safeJson(view.signalState.data).split("\n").map(text => line(text)));
        }
    }
    return lines;
}
