import { webhookText } from "./webhook-validation.js";

export const WEBHOOK_TABS = Object.freeze([
    { id: "connectors", label: "Connectors" },
    { id: "bindings", label: "Bindings" },
    { id: "templates", label: "Approved templates" },
    { id: "endpoints", label: "Session signals" },
    { id: "receipts", label: "Receipts" },
    { id: "health", label: "Health" },
]);
const listState = () => ({ rows: [], selectedId: null, loading: false, loaded: false, error: null, requestId: 0 });
export function createWebhookState(generation = 0) {
    return {
        generation, tab: "connectors", sessionId: null, detailOffset: 0, detailMaxOffset: null,
        ingressEnabled: null,
        publicOrigin: null,
        connectors: listState(), bindings: listState(), templates: listState(), endpoints: listState(),
        receipts: { ...listState(), query: { limit: 25 }, cursors: [], hasMore: false,
            detail: null, detailLoading: false, detailError: null, detailRequestId: 0 },
        health: { data: null, loading: false, loaded: false, error: null, requestId: 0 },
        signalState: { data: null, loading: false, loaded: false, error: null, requestId: 0 },
        editor: null, pending: null, activating: false, error: null, notice: null, testResult: null,
        // The capability itself is NEVER in the store, events or selectors.
        capabilityId: null, copyStatus: null,
    };
}

export function webhookIdentityKey(state) {
    const { auth, admin } = state;
    return JSON.stringify([auth?.principal?.provider, auth?.principal?.subject, auth?.authorization,
        admin?.profile?.provider, admin?.profile?.subject, admin?.profile?.isAdmin]);
}
export function webhookViewer(state) {
    const principal = state.auth?.principal || state.admin?.profile || null;
    const profile = state.admin?.profile;
    const role = state.auth?.authorization?.role;
    const sameIdentity = !state.auth?.principal || (profile?.provider === principal.provider && profile?.subject === principal.subject);
    return {
        principal,
        // Auth disabled is not an implicit admin grant. Only the server's
        // profile flag grants the privileged controls, including local mode.
        isAdmin: sameIdentity && profile?.isAdmin === true && (!role || role === "admin" || role === "anonymous"),
    };
}
export function webhookIsOpen(state) {
    return state.admin?.visible === true && state.admin?.section === "webhooks";
}
export function webhookResourceId(kind, resource) {
    return kind === "receipts" ? resource?.receiptId : kind === "endpoints" ? resource?.endpointId : resource?.id;
}
export function webhookCanManage(state, resource) {
    const viewer = webhookViewer(state);
    return viewer.isAdmin || Boolean(resource?.state !== "quarantined" && viewer.principal?.provider && viewer.principal?.subject
        && viewer.principal.provider === resource?.owner?.provider && viewer.principal.subject === resource?.owner?.subject);
}

function clearTransient(webhooks) {
    const next = { ...webhooks, generation: webhooks.generation + 1, editor: null, capabilityId: null,
        copyStatus: null, pending: null, activating: false, testResult: null, detailOffset: 0, detailMaxOffset: null };
    for (const name of ["connectors", "bindings", "templates", "endpoints", "receipts", "health", "signalState"]) {
        next[name] = { ...next[name], loading: false, detailLoading: false };
    }
    return next;
}

/** Reconcile even direct store navigation; hosts must not be the secret boundary. */
export function reduceWebhookUi(previous, next, action) {
    const old = previous.admin?.webhooks || createWebhookState();
    let value = next.admin?.webhooks || old;
    if (webhookIdentityKey(previous) !== webhookIdentityKey(next)) {
        value = createWebhookState(old.generation + 1);
        if (next.ui.modal?.action?.startsWith("webhook")) next = { ...next, ui: { ...next.ui, modal: null } };
    } else if (action.type === "admin/webhooks/patch") {
        if (action.generation !== undefined && action.generation !== old.generation) return next;
        value = { ...old, ...action.patch };
    } else if (action.type === "admin/webhooks/navigate") {
        value = clearTransient(old);
        value.error = null; value.notice = null;
        if (WEBHOOK_TABS.some(tab => tab.id === action.tab)) value.tab = action.tab;
        if (action.sessionId !== undefined && action.sessionId !== old.sessionId) {
            value.sessionId = action.sessionId;
            value.endpoints = listState();
            value.signalState = { data: null, loading: false, loaded: false, error: null, requestId: 0 };
        }
    } else if (action.type === "admin/webhooks/closeDialog") {
        if (!old.editor && !old.capabilityId && !old.pending) return next;
        value = clearTransient(old);
        if (old.pending) value.notice = "The request may still complete. Refresh to check its result; it will not be retried automatically.";
    } else if ((webhookIsOpen(previous) && !webhookIsOpen(next))
        || previous.sessions?.activeSessionId !== next.sessions?.activeSessionId
        || action.type === "sessions/navigationIntent"
        || action.type === "sessions/selected"
        || action.type === "admin/webhooks/dispose") {
        value = clearTransient(old);
        if (next.ui.modal?.action?.startsWith("webhook")) next = { ...next, ui: { ...next.ui, modal: null } };
    } else if (old.capabilityId && action.type === "ui/modal" && action.modal) {
        value = { ...old, capabilityId: null, copyStatus: null };
    }
    if (value.generation !== old.generation) {
        value = { ...value, activating: false };
        if (next.ui.modal?.action?.startsWith("webhook")) next = { ...next, ui: { ...next.ui, modal: null } };
    }
    return value === next.admin?.webhooks ? next : { ...next, admin: { ...next.admin, webhooks: value } };
}

const pick = (source, keys) => Object.fromEntries(keys.filter(key => source?.[key] !== undefined).map(key => [key, source[key]]));
const principal = owner => owner ? pick(owner, ["provider", "subject"]) : null;
const prompt = value => value ? pick(value, ["instruction", "fields"]) : undefined;
const source = value => value ? pick(value, ["repositoryId", "projectId", "buildDefinitionId"]) : undefined;
function actionMetadata(value) {
    if (!value) return undefined;
    const result = pick(value, ["type", "templateId", "sessionId", "signalName", "wake"]);
    if (value.prompt) result.prompt = prompt(value.prompt);
    if (value.coalescing) result.coalescing = { key: value.coalescing.key, onMatch: actionMetadata(value.coalescing.onMatch) };
    return result;
}

/** Strict public projections: accidentally returned secrets never reach state. */
export function projectWebhookResource(kind, row) {
    if (!row || typeof row !== "object") throw new Error("The server returned invalid webhook metadata.");
    if (kind === "receipts") {
        const projected = pick(row, ["receiptId", "connectorId", "endpointId", "bindingId", "deliveryId", "status",
            "eventType", "action", "sessionId", "signalId", "attempts", "duplicateCount", "replayCount",
            "lastErrorCode", "receivedAt", "updatedAt", "nextAttemptAt",
            "settledAt", "receiptExpiresAt", "replayExpiresAt", "replayAvailable", "payloadRetained"]);
        projected.timeline = (Array.isArray(row.timeline) ? row.timeline : [])
            .map(entry => pick(entry, ["status", "at", "code"]))
            .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
        return projected;
    }
    if (kind === "endpoints") return { ...pick(row, ["endpointId", "sessionId", "signalName", "label", "wake",
        "hmacConfigured", "expiresAt", "maxUses", "useCount", "revokedAt", "createdAt", "rateLimitPerMinute"]), owner: principal(row.owner) };
    const result = { ...pick(row, ["id", "label", "state", "revision", "createdAt", "updatedAt", "rateLimitPerMinute"]), owner: principal(row.owner) };
    if (kind === "connectors") Object.assign(result, { provider: row.provider, source: source(row.source),
        auth: { mode: row.auth?.mode, configured: row.auth?.configured === true } });
    if (kind === "bindings") Object.assign(result, { connectorId: row.connectorId, filters: row.filters, action: actionMetadata(row.action) });
    if (kind === "templates") Object.assign(result, { source: source(row.source), approvedBy: principal(row.approvedBy),
        config: pick(row.config, ["agentName", "namespace", "model", "reasoningEffort", "contextTier", "visibility"]), prompt: prompt(row.prompt) });
    return result;
}
export function projectWebhookMetrics(value) {
    if (!value || !Array.isArray(value.receipts)) throw new Error("The server returned invalid webhook health metadata.");
    const policy = value.retention?.policy;
    if (value.retention && (!Number.isInteger(policy?.revision) || policy.revision < 1
        || !Number.isInteger(policy.receiptRetentionDays) || policy.receiptRetentionDays < 1 || policy.receiptRetentionDays > 3650
        || !Number.isInteger(policy.replayRetentionDays) || policy.replayRetentionDays < 1 || policy.replayRetentionDays > policy.receiptRetentionDays)) {
        throw new Error("The server returned invalid retention policy metadata.");
    }
    return { ...pick(value, ["pending", "deadLettered", "oldestPendingAgeSeconds", "oldestDeadLetterAgeSeconds"]),
        receipts: value.receipts.map(row => pick(row, ["provider", "status", "count"])),
        retention: value.retention ? {
            ...pick(value.retention, ["lastSweepAt", "nextSweepAt", "receiptsDeleted", "payloadsDeleted"]),
            policy: pick(value.retention.policy, ["revision", "receiptRetentionDays", "replayRetentionDays", "updatedAt"]),
        } : null };
}
export function projectWebhookSignalState(value) {
    if (!value || !Array.isArray(value.buffered)) throw new Error("The server returned invalid signal state.");
    return {
        pendingWait: value.pendingWait ? pick(value.pendingWait, ["waitId", "names", "reason", "startedAt", "deadline", "mode"]) : null,
        interrupted: value.interrupted === true,
        buffered: value.buffered.map(row => pick(row, ["signalId", "name", "raisedAt", "wake", "payloadRef", "dataBytes"])),
    };
}
export function projectWebhookTest(value) {
    if (!value || typeof value.matches !== "boolean" || typeof value.authorized !== "boolean") throw new Error("The server returned invalid dry-run metadata.");
    return pick(value, ["matches", "authorized", "authorizationScope", "action"]);
}

export { webhookReceiptMeaning, selectWebhookConsole, buildWebhookConsoleLines } from "./webhook-view.js";
