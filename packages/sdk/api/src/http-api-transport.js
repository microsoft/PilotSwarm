import { sendCreate } from "./named-create.js";
import { ApiClient } from "./api-client.js";
import { createCanvasLiveMirror } from "./canvas-live-mirror.js";
import { requireWorkflowRerun, sendsWorkflowRerun } from "./workflow-rerun-guard.js";

/**
 * Flatten an agent-package copy selector into wire params.
 * `scopeless` skips the scope field for ops whose `scope` param already
 * means something else (setAgentPackageScope's TARGET scope).
 */
function selectorParams(selector, opts = {}) {
    if (!selector || typeof selector !== "object") return {};
    return {
        ...(!opts.scopeless && selector.scope ? { scope: selector.scope } : {}),
        ...(selector.owner?.provider ? { ownerProvider: selector.owner.provider } : {}),
        ...(selector.owner?.subject ? { ownerSubject: selector.owner.subject } : {}),
    };
}

function toIso(value) {
    return value instanceof Date ? value.toISOString() : value;
}

/**
 * `getProviderStatus` takes its names as one comma-separated query value,
 * and no names at all means every provider in the caller's namespace.
 *
 * There is no way to ask for NOTHING: the server drops empty names and then
 * reads an empty list as "all of them". So an empty array is sent as no
 * parameter rather than as `names=`, which would read in a log like a filter
 * that matched nothing when the answer coming back is everything.
 */
function providerNamesParam(names) {
    if (names === undefined || names === null) return undefined;
    if (Array.isArray(names)) return names.length ? names.join(",") : undefined;
    return String(names) || undefined;
}

/**
 * A default is one tuple: provider + model + reasoning + context. A null
 * tuple clears it, and clearing has to reach the server as explicit nulls —
 * an omitted body field is dropped before it gets there, which would read as
 * "leave it alone" instead of "I want no default".
 */
function defaultTupleParams(tuple) {
    return {
        provider: tuple?.provider ?? null,
        model: tuple?.model ?? null,
        reasoning: tuple?.reasoning ?? null,
        context: tuple?.context ?? null,
    };
}

function unsupported(name, hint) {
    return () => {
        throw new Error(`${name} is not available on this client${hint ? ` (${hint})` : ""}`);
    };
}

/**
 * The shared-UI transport surface (what `pilotswarm/ui-core` consumes) over
 * the PilotSwarm Web API. Used by the browser portal and by the host's API
 * mode; both inject their environment-specific conveniences (artifact
 * save-to-disk / browser download, open-in-app) via `options.host`.
 */
export class HttpApiTransport {
    constructor(options = {}) {
        this.api = options.api instanceof ApiClient ? options.api : new ApiClient(options);
        this.bootstrap = null;
        const host = options.host || {};
        if (host.saveArtifactDownload) this.saveArtifactDownload = host.saveArtifactDownload.bind(null, this);
        else this.saveArtifactDownload = unsupported("saveArtifactDownload", "no host download handler");
        // Optional: a host that can write a file offers package download too.
        // Absent on hosts with nowhere to put it, so callers feature-detect.
        if (host.saveAgentPackageDownload) this.saveAgentPackageDownload = host.saveAgentPackageDownload.bind(null, this);
        if (host.uploadArtifactFromPath) this.uploadArtifactFromPath = host.uploadArtifactFromPath.bind(null, this);
        if (host.openPathInDefaultApp) this.openPathInDefaultApp = host.openPathInDefaultApp;
        if (host.openUrlInDefaultBrowser) this.openUrlInDefaultBrowser = host.openUrlInDefaultBrowser;
        this.artifactExportDirectory = host.artifactExportDirectory || null;
    }

    async start() {
        await this.api.start();
        this.bootstrap = await this.api.getBootstrap();
    }

    async stop() {
        await this.api.stop();
    }

    // ── Bootstrap-backed getters ────────────────────────────────────────

    getWorkerCount() {
        return this.bootstrap?.workerCount ?? null;
    }

    getLogConfig() {
        return this.bootstrap?.logConfig || null;
    }

    getModelsByProvider() {
        return this.bootstrap?.modelsByProvider || [];
    }

    getDefaultModel() {
        return this.bootstrap?.defaultModel || null;
    }

    /**
     * Workflow support as the server advertised it in its bootstrap (design
     * 04, D11): its `workflows` field from the snapshot taken at start, or
     * null from a server that advertises none (no field, or null). A
     * `workflows` that is not an object rejects
     * WORKFLOW_CAPABILITIES_MALFORMED rather than reading as an older server.
     */
    async getWorkflowCapabilities() {
        const workflows = this.bootstrap?.workflows;
        if (workflows === undefined || workflows === null) return null;
        if (typeof workflows === "object" && !Array.isArray(workflows)) return workflows;
        throw Object.assign(new Error(`The server's bootstrap advertises workflows as ${Array.isArray(workflows) ? "a list" : `a ${typeof workflows}`}, `
            + "not an object, so its workflow support is unknown."), { code: "WORKFLOW_CAPABILITIES_MALFORMED" });
    }

    /**
     * Workflow support read from the server again: the `workflows` field of a new bootstrap, kept as this
     * transport's copy. An admin change (the Cluster Decision Default, a provider) changes what the server
     * advertises after the page started; the start-time copy does not show it.
     */
    async refreshWorkflowCapabilities() {
        const fresh = await this.api.getBootstrap();
        this.bootstrap = { ...(this.bootstrap || {}), workflows: fresh?.workflows ?? null };
        return this.getWorkflowCapabilities();
    }

    /** What owner-bound sessions may use, as the server advertised it in its bootstrap (`userSessions`), or null. */
    getUserSessionCapabilities() {
        const value = this.bootstrap?.userSessions;
        return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    }

    getAuthContext() {
        if (this.bootstrap?.auth) return { ...this.bootstrap.auth, adminScope: this.bootstrap.authz?.adminScope ?? "unrestricted" };
        return {
            principal: null,
            authorization: { allowed: false, role: null, reason: "Auth context unavailable", matchedGroups: [] },
        };
    }

    async listCreatableAgents() {
        // Always fetch: the server unions baked agents with viewer-scoped
        // registry packages, so the bootstrap snapshot (baked-only, captured
        // at page load) would hide packages and go stale across publishes.
        try {
            return await this.api.call("listCreatableAgents");
        } catch {
            return this.bootstrap?.creatableAgents || [];
        }
    }

    // ── Agent packages (docs/proposals/agent-packages.md) ────────
    // `selector` = { scope, owner: {provider, subject} } — which same-named
    // copy the op targets (scope shadowing allows several). Optional
    // everywhere for backward compatibility; name-only falls back to the
    // registry's own-copy-then-shared walk.
    listAgentPackages() { return this.api.call("listAgentPackages"); }
    getAgentPackage(name, selector) { return this.api.call("getAgentPackage", { name, ...selectorParams(selector) }); }
    getAgentPackageTree(name, semver, selector) { return this.api.call("getAgentPackageTree", { name, ...(semver ? { semver } : {}), ...selectorParams(selector) }); }
    getAgentPackageFile(name, semver, filePath, selector) { return this.api.call("getAgentPackageFile", { name, filePath, ...(semver ? { semver } : {}), ...selectorParams(selector) }); }
    uploadAgentPackage(files, scope) { return this.api.call("uploadAgentPackage", { files, scope }); }
    listAgentWorkerState() { return this.api.call("listAgentWorkerState"); }
    listWorkers() { return this.api.call("listWorkers"); }
    setAgentPackageScope(name, scope, selector) { return this.api.call("setAgentPackageScope", { name, scope, ...selectorParams(selector, { scopeless: true }) }); }
    setAgentPackageEnabled(name, enabled, selector) { return this.api.call("setAgentPackageEnabled", { name, enabled, ...selectorParams(selector) }); }
    pinAgentPackageVersion(name, semver, selector) { return this.api.call("pinAgentPackageVersion", { name, semver, ...selectorParams(selector) }); }
    // Editors live on the shared copy only — no selector.
    grantAgentPackageEditor(name, user) { return this.api.call("grantAgentPackageEditor", { name, user }); }
    revokeAgentPackageEditor(name, user) { return this.api.call("revokeAgentPackageEditor", { name, user }); }
    listAgentPackageEditors(name) { return this.api.call("listAgentPackageEditors", { name }); }
    deleteAgentPackage(name, selector) { return this.api.call("deleteAgentPackage", { name, ...selectorParams(selector) }); }
    republishAgentPackageVersion(name, semver, targetScope, selector) { return this.api.call("republishAgentPackageVersion", { name, semver, targetScope, ...selectorParams(selector) }); }
    downloadAgentPackage(name, semver, selector) {
        return this.api.downloadAgentPackageResponse(name, {
            ...(semver ? { semver } : {}),
            ...selectorParams(selector),
        });
    }

    getSessionCreationPolicy() {
        return this.bootstrap?.sessionCreationPolicy || null;
    }

    // "available" | "unavailable" from the portal bootstrap; null when the server did not say.
    getIdentitySessionsCapability() {
        return this.bootstrap?.identitySessions ?? null;
    }

    // ── Sessions ────────────────────────────────────────────────────────

    async listSessions() {
        return this.api.call("listSessions");
    }

    async listSessionsPage(opts = {}) {
        return this.api.call("listSessionsPage", {
            limit: opts?.limit,
            cursor: opts?.cursor ?? undefined,
            includeDeleted: opts?.includeDeleted,
            systemFilter: opts?.systemFilter,
            viewerOnly: opts?.viewerOnly,
            updatedAfter: opts?.updatedAfter,
        });
    }

    async getSession(sessionId) {
        return this.api.call("getSession", { sessionId });
    }

    // ── Session sharing / access (security model) ────────────────────────
    async getSessionAccess(sessionId) {
        return this.api.call("getSessionAccess", { sessionId });
    }

    async setSessionVisibility(sessionId, visibility) {
        return this.api.call("setSessionVisibility", { sessionId, visibility });
    }

    async grantSessionShare(sessionId, user, access) {
        return this.api.call("grantSessionShare", { sessionId, user, access });
    }

    async revokeSessionShare(sessionId, user) {
        return this.api.call("revokeSessionShare", { sessionId, user });
    }

    async listSessionShares(sessionId) {
        return this.api.call("listSessionShares", { sessionId });
    }

    async listKnownUsers(opts = {}) {
        return this.api.call("listKnownUsers", { limit: opts?.limit });
    }

    async listAuthzAudit(opts = {}) {
        return this.api.call("listAuthzAudit", { limit: opts?.limit, sessionId: opts?.sessionId });
    }

    async createSession(options = {}) {
        // START-ID: a named identity only on the named create operation (typed outcomes, echo checked).
        return sendCreate(this.api, "createSession", options);
    }

    async createSessionForAgent(agentName, options = {}) {
        return sendCreate(this.api, "createSessionForAgent", { agentName, ...options });
    }

    /** The identities the caller may bind a new session to: { identities: [{ id, label, default, available?, unavailableReason?, fix? }] }. */
    async listBindableIdentities() {
        return this.api.call("listBindableIdentities", {});
    }

    async deleteSession(sessionId) {
        return this.api.call("deleteSession", { sessionId });
    }

    async renameSession(sessionId, title) {
        return this.api.call("renameSession", { sessionId, title });
    }

    async cancelSession(sessionId) {
        return this.api.call("cancelSession", { sessionId });
    }

    async completeSession(sessionId, reason) {
        return this.api.call("completeSession", { sessionId, reason });
    }

    async restartSystemSession(agentIdOrSessionId, options = {}) {
        return this.api.call("restartSystemSession", { agentIdOrSessionId, options });
    }

    async setSessionModel(sessionId, options = {}) {
        return this.api.call("setSessionModel", { sessionId, options });
    }

    async getSessionWorkspace(sessionId) {
        return this.api.call("getSessionWorkspace", { sessionId });
    }

    /**
     * Workflow: the read-only view of a workflow session (readWorkflow, session:read), a section's next page
     * (`cursor`, a nextCursor a read returned) or one execution's whole value (`executionId`); `limit` sets the rows per
     * page. The options are the operation's declared parameters: the request builder leaves out an absent (or null) one,
     * and any other value is sent for the server to check. The session id is always the argument's.
     */
    async readWorkflow(sessionId, options = {}) {
        return this._callWorkflow("readWorkflow", { ...options, sessionId });
    }

    /**
     * Phase 3 I7 (M1): a Workflow call that sends a re-run (rerunFrom, rerunPlan) goes only to a server whose bootstrap, read
     * again now, advertises workflows.rerun: true (501 WORKFLOW_API_UNAVAILABLE, nothing sent, otherwise); any other is sent as it is.
     */
    async _callWorkflow(name, params) {
        if (sendsWorkflowRerun(name, params)) await requireWorkflowRerun(() => this.refreshWorkflowCapabilities());
        return this.api.call(name, params);
    }

    /** Workflow: a person's command to a workflow session (updateWorkflow, session:manage; inactive unless the deployment enables it). */
    async updateWorkflow(sessionId, command) {
        return this.api.call("updateWorkflow", { sessionId, command });
    }

    /** Workflow: deliver a typed message to a workflow session waiting at an open receive step (sendWorkflowInput, session:manage). */
    async sendWorkflowInput(sessionId, input = {}, options = {}) {
        return this.api.call("sendWorkflowInput", {
            ...(input && typeof input === "object" ? input : {}),
            sessionId,
            ...(typeof options?.originatingSessionId === "string" ? { originatingSessionId: options.originatingSessionId } : {}),
        });
    }

    /** Stage 2.1: a session's Workflow Definitions (listSessionWorkflowDefinitions, session:read). */
    async listSessionWorkflowDefinitions(sessionId, options = {}) {
        return this.api.call("listSessionWorkflowDefinitions", { sessionId, ...(options.includeDeleted === true ? { includeDeleted: true } : {}) });
    }

    /** Stage 2.1: one definition with a revision's YAML, diagnostics and graph (readSessionWorkflowDefinition, session:read). */
    async readSessionWorkflowDefinition(sessionId, ref = {}) {
        return this.api.call("readSessionWorkflowDefinition", { sessionId,
            ...(ref.definitionId ? { definitionId: ref.definitionId } : {}), ...(ref.name ? { name: ref.name } : {}),
            ...(Number.isSafeInteger(ref.revision) ? { revision: ref.revision } : {}) });
    }

    /** Stage 2.1: a person saves a revision (saveSessionWorkflowDefinition, session:manage); the server stamps the caller. */
    async saveSessionWorkflowDefinition(sessionId, request) {
        return this.api.call("saveSessionWorkflowDefinition", { sessionId, ...request });
    }

    /** Stage 2.1: a person starts a Workflow from a revision (startSessionWorkflowDefinition, session:manage). */
    async startSessionWorkflowDefinition(sessionId, request) {
        return this._callWorkflow("startSessionWorkflowDefinition", { sessionId, ...request });
    }

    /** Stage 2.1: a person deletes a definition (deleteSessionWorkflowDefinition, session:manage). */
    async deleteSessionWorkflowDefinition(sessionId, request) {
        return this.api.call("deleteSessionWorkflowDefinition", { sessionId, ...request });
    }

    /** Stage 2.3: a person's Make a copy of a package's locked definition (copySessionWorkflowDefinition, session:manage). */
    async copySessionWorkflowDefinition(sessionId, request) {
        return this.api.call("copySessionWorkflowDefinition", { sessionId, ...request });
    }

    /** Stage 2.3: a person takes a package's newer version for the next Workflow (updateSessionWorkflowPackage, session:manage). */
    async updateSessionWorkflowPackage(sessionId, request) {
        return this.api.call("updateSessionWorkflowPackage", { sessionId, ...request });
    }

    /** Stage 2.3: the package Workflow Definitions the caller can make a session for (listCreatableWorkflows). */
    async listCreatableWorkflows() {
        return this.api.call("listCreatableWorkflows");
    }

    /** Stage 2.3: a session made for a package's Workflow Definition (createSessionForWorkflow, session:create). */
    async createSessionForWorkflow(ref, options = {}) {
        return sendCreate(this.api, "createSessionForWorkflow", { ref, ...options });
    }

    async setSessionWorkspace(sessionId, input = {}, options = {}) {
        return this.api.call("setSessionWorkspace", { sessionId, expectedRevision: input.expectedRevision, workspace: input.workspace ?? null, options });
    }

    async listSessionWorkspaceFolders(sessionId) {
        return this.api.call("listSessionWorkspaceFolders", { sessionId });
    }

    async sessionWorkspaceFiles(sessionId, call = {}) {
        return this.api.call("sessionWorkspaceFiles", { sessionId, call });
    }

    async canvasWorkspace(sessionId, slot, call = {}) {
        return this.api.call("canvasWorkspace", { sessionId, slot, call });
    }

    async retrySessionWorkspace(sessionId, options = {}) {
        return this.api.call("retrySessionWorkspace", { sessionId, options });
    }

    async regenerateSession(sessionId, options = {}) {
        return this.api.call("regenerateSession", { sessionId, options });
    }

    async stopSessionTurn(sessionId, options = {}) {
        return this.api.call("stopSessionTurn", { sessionId, options });
    }

    async steerSessionTurn(sessionId, options = {}) {
        return this.api.call("steerSessionTurn", { sessionId, options });
    }

    // ── Messaging ───────────────────────────────────────────────────────

    async sendMessage(sessionId, prompt, options = {}) {
        return this.api.call("sendMessage", { sessionId, prompt, options });
    }

    async sendAnswer(sessionId, answer, options) {
        return this.api.call("sendAnswer", { sessionId, answer, options });
    }

    async cancelPendingMessage(sessionId, clientMessageIds) {
        return this.api.call("cancelPendingMessage", { sessionId, clientMessageIds });
    }

    /** Identity sessions: hand the owner's access token for a pending approval request to the portal. */
    async submitIdentityToken(sessionId, requestId, token, action) {
        return this.api.call("submitIdentityToken", { sessionId, requestId, action, token });
    }

    /** why: { reason } for the portal's denial log, deny_button or signin_failed. */
    async denyIdentityToken(sessionId, requestId, action, why = {}) {
        const reason = typeof why?.reason === "string" ? why.reason : undefined;
        return this.api.call("denyIdentityToken", { sessionId, requestId, action, ...(reason ? { reason } : {}) });
    }

    async revokeIdentityToken(sessionId, resource) {
        return this.api.call("revokeIdentityToken", resource ? { sessionId, resource } : { sessionId });
    }

    /** Identity sessions: the caller's connected sessions (no token material). */
    async listIdentityTokens() {
        return this.api.call("listIdentityTokens", {});
    }

    /** Identity sessions: the caller's pending token approval requests, from every session they own. */
    async listIdentityTokenRequests() {
        return this.api.call("listIdentityTokenRequests", {});
    }

    /** Identity sessions: the calls made as the owner in this session's tree (times, tool, host, resource, outcome, step). */
    async listIdentityToolCalls(sessionId) {
        return this.api.call("listIdentityToolCalls", { sessionId });
    }

    async getIdentityTokenRevokeStatus() {
        return this.api.call("getIdentityTokenRevokeStatus", {});
    }

    /** Owner-bound emergency stop (admin): whether user tokens and calls made as users are stopped. */
    async getIdentityTokenStop() {
        return this.api.call("getIdentityTokenStop", {});
    }

    /** Owner-bound emergency stop (admin): stop (true) or resume (false), with an optional reason of at most 200 characters. */
    async setIdentityTokenStop({ stopped, reason } = {}) {
        return this.api.call("setIdentityTokenStop", { stopped, ...(reason !== undefined ? { reason } : {}) });
    }

    async revokeAllIdentityTokens() {
        return this.api.call("revokeAllIdentityTokens", {});
    }

    // ── Durable Signals & Webhooks ──────────────────────────────────────

    async raiseSignal(sessionId, name, opts = {}) {
        return this.api.call("raiseSignal", { sessionId, name, ...opts });
    }

    async getSessionSignalState(sessionId) {
        return this.api.call("getSessionSignalState", { sessionId });
    }

    async createSignalEndpoint(sessionId, signalName, opts = {}) {
        return this.api.call("createSignalEndpoint", { sessionId, signalName, ...opts });
    }

    async listSignalEndpoints(sessionId) {
        return this.api.call("listSignalEndpoints", { sessionId });
    }

    async revokeSignalEndpoint(endpointId) {
        return this.api.call("revokeSignalEndpoint", { endpointId });
    }

    async createWebhookConnector(input) {
        return this.api.call("createWebhookConnector", input);
    }

    async listWebhookConnectors() {
        return this.api.call("listWebhookConnectors");
    }

    async updateWebhookConnector(connectorId, patch) {
        return this.api.call("updateWebhookConnector", { connectorId, ...patch });
    }

    async revokeWebhookConnector(connectorId) {
        return this.api.call("revokeWebhookConnector", { connectorId });
    }

    async createWebhookSessionTemplate(input) {
        return this.api.call("createWebhookSessionTemplate", input);
    }

    async listWebhookSessionTemplates() {
        return this.api.call("listWebhookSessionTemplates");
    }

    async updateWebhookSessionTemplate(templateId, patch) {
        return this.api.call("updateWebhookSessionTemplate", { templateId, ...patch });
    }

    async revokeWebhookSessionTemplate(templateId) {
        return this.api.call("revokeWebhookSessionTemplate", { templateId });
    }

    async createWebhookBinding(input) {
        return this.api.call("createWebhookBinding", input);
    }

    async listWebhookBindings(opts = {}) {
        return this.api.call("listWebhookBindings", opts.connectorId ? { connectorId: opts.connectorId } : {});
    }

    async updateWebhookBinding(bindingId, patch) {
        return this.api.call("updateWebhookBinding", { bindingId, ...patch });
    }

    async revokeWebhookBinding(bindingId) {
        return this.api.call("revokeWebhookBinding", { bindingId });
    }

    async testWebhookBinding(bindingId, samplePayload, opts = {}) {
        return this.api.call("testWebhookBinding", {
            bindingId,
            samplePayload,
            ...(opts.sampleHeaders ? { sampleHeaders: opts.sampleHeaders } : {}),
        });
    }

    async listWebhookReceipts(query = {}) {
        return this.api.call("listWebhookReceipts", { query });
    }

    async getWebhookReceipt(receiptId) {
        return this.api.call("getWebhookReceipt", { receiptId });
    }

    async replayWebhookReceipt(receiptId, opts = {}) {
        return this.api.call("replayWebhookReceipt", { receiptId, confirm: opts.confirm === true });
    }

    async getWebhookMetrics() {
        return this.api.call("getWebhookMetrics");
    }

    async getWebhookRetentionPolicy() {
        return this.api.call("getWebhookRetentionPolicy");
    }

    async updateWebhookRetentionPolicy(patch) {
        return this.api.call("updateWebhookRetentionPolicy", patch);
    }

    // ── Session groups ──────────────────────────────────────────────────

    async listSessionGroups() {
        return this.api.call("listSessionGroups");
    }

    async createSessionGroup(input) {
        return this.api.call("createSessionGroup", { input });
    }

    async updateSessionGroup(groupId, patch) {
        return this.api.call("updateSessionGroup", { groupId, patch });
    }

    async assignSessionsToGroup(groupId, sessionIds) {
        return this.api.call("assignSessionsToGroup", { groupId, sessionIds });
    }

    async moveSessionsToGroup(groupId, sessionIds) {
        return this.api.call("moveSessionsToGroup", { groupId: groupId ?? null, sessionIds });
    }

    async placeSessionsInGroup(sessionIds, groupId) {
        return this.api.call("placeSessionsInGroup", { groupId: groupId ?? null, sessionIds });
    }

    async deleteSessionGroup(groupId) {
        return this.api.call("deleteSessionGroup", { groupId });
    }

    async cancelSessionGroup(groupId, reason) {
        return this.api.call("cancelSessionGroup", { groupId, reason });
    }

    async completeSessionGroup(groupId, options = {}) {
        return this.api.call("completeSessionGroup", { groupId, options });
    }

    async getChildOutcome(childSessionId) {
        return this.api.call("getChildOutcome", { childSessionId });
    }

    async listChildOutcomes(parentSessionId) {
        return this.api.call("listChildOutcomes", { parentSessionId });
    }

    // ── Stats / telemetry ───────────────────────────────────────────────

    async getOrchestrationStats(sessionId) {
        return this.api.call("getOrchestrationStats", { sessionId });
    }

    async getSessionMetricSummary(sessionId) {
        return this.api.call("getSessionMetricSummary", { sessionId });
    }

    async getSessionTokensByModel(sessionId) {
        return this.api.call("getSessionTokensByModel", { sessionId });
    }

    async getSessionTreeStats(sessionId) {
        return this.api.call("getSessionTreeStats", { sessionId });
    }

    async getFleetStats(opts) {
        return this.api.call("getFleetStats", {
            includeDeleted: opts?.includeDeleted,
            since: toIso(opts?.since),
        });
    }

    async getUserStats(opts) {
        return this.api.call("getUserStats", {
            includeDeleted: opts?.includeDeleted,
            since: toIso(opts?.since),
        });
    }

    async getTopEventEmitters(opts = {}) {
        return this.api.call("getTopEventEmitters", {
            since: toIso(opts?.since),
            limit: opts?.limit,
        });
    }

    async getSessionSkillUsage(sessionId, opts) {
        return this.api.call("getSessionSkillUsage", { sessionId, since: toIso(opts?.since) });
    }

    async getSessionTreeSkillUsage(sessionId, opts) {
        return this.api.call("getSessionTreeSkillUsage", { sessionId, since: toIso(opts?.since) });
    }

    async getFleetSkillUsage(opts) {
        return this.api.call("getFleetSkillUsage", {
            includeDeleted: opts?.includeDeleted,
            since: toIso(opts?.since),
        });
    }

    async getFleetRetrievalUsage(opts) {
        return this.api.call("getFleetRetrievalUsage", {
            includeDeleted: opts?.includeDeleted,
            since: toIso(opts?.since),
        });
    }

    async getSessionFactsStats(sessionId) {
        return this.api.call("getSessionFactsStats", { sessionId });
    }

    async getSessionTreeFactsStats(sessionId) {
        return this.api.call("getSessionTreeFactsStats", { sessionId });
    }

    async getSharedFactsStats() {
        return this.api.call("getSharedFactsStats");
    }

    async getFactsTombstoneStats(opts = {}) {
        return this.api.call("getFactsTombstoneStats", { ttlSeconds: opts.ttlSeconds });
    }

    async pruneDeletedSummaries(olderThan) {
        return this.api.call("pruneDeletedSummaries", { olderThan: toIso(olderThan) });
    }

    // ── User profile ────────────────────────────────────────────────────

    async getCurrentUserProfile() {
        return this.api.call("getCurrentUserProfile");
    }

    async setCurrentUserProfileSettings({ settings } = {}) {
        return this.api.call("setCurrentUserProfileSettings", {
            settings: settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {},
        });
    }

    async setCurrentUserGitHubCopilotKey({ key } = {}) {
        return this.api.call("setCurrentUserGitHubCopilotKey", {
            key: typeof key === "string" ? key : null,
        });
    }

    async setSystemGitHubCopilotKey({ key } = {}) {
        return this.api.call("setSystemGitHubCopilotKey", {
            key: typeof key === "string" ? key : null,
        });
    }

    async getSystemGitHubCopilotKeyStatus() {
        return this.api.call("getSystemGitHubCopilotKeyStatus");
    }

    // ── Models ──────────────────────────────────────────────────────────

    async listModels() {
        return this.api.call("listModels");
    }

    async listRuntimeDecisionModels() {
        return this.api.call("listRuntimeDecisionModels");
    }

    // ── Provider budgets (docs/proposals/providers-and-budgets.md) ──────
    // One method per capability in
    // docs/proposals/providers-and-budgets-surface.md. Nothing here decides
    // who may do what: every call carries the signed-in person to the
    // `cms_provider_*` procedures, and the database refuses what they may
    // not do. A refusal arrives as an ApiError with a PROVIDER_* code and a
    // message already written for a person — pass it on, do not rewrite it.
    //
    // The wire calls the provider `name` (it is a path segment); the
    // capability list calls it `provider`. These methods take the wire name
    // so a reader can line them up against the table.

    listProviders() { return this.api.call("listProviders"); }
    listFeatureFlags() { return this.api.call("listFeatureFlags"); }
    getCurrentMotd() { return this.api.call("getCurrentMotd"); }
    dismissMotd(motdId) { return this.api.call("dismissMotd", { motdId }); }
    getMotdImage(motdId, mobile = false, options) { return this.api.call("getMotdImage", { motdId, mobile }, options); }
    listMotds(limit, before) { return this.api.call("listMotds", { limit, before }); }
    createMotd(input, options) { return this.api.call("createMotd", input, options); }
    deleteMotd(motdId) { return this.api.call("deleteMotd", { motdId }); }
    getClusterFeatureFlags() { return this.api.call("getClusterFeatureFlags"); }
    getMyFeatureFlags() { return this.api.call("getMyFeatureFlags"); }
    getUserFeatureFlags(userId) { return this.api.call("getUserFeatureFlags", { userId }); }
    setClusterFeatureFlag(input) { return this.api.call("setClusterFeatureFlag", input); }
    resetClusterFeatureFlag(input) { return this.api.call("resetClusterFeatureFlag", input); }
    setMyFeatureFlag(input) { return this.api.call("setMyFeatureFlag", input); }
    unsetMyFeatureFlag(input) { return this.api.call("unsetMyFeatureFlag", input); }
    setUserFeatureFlag(userId, input) { return this.api.call("setUserFeatureFlag", { ...input, userId }); }
    unsetUserFeatureFlag(userId, input) { return this.api.call("unsetUserFeatureFlag", { ...input, userId }); }
    listFeatureFlagChanges(limit) { return this.api.call("listFeatureFlagChanges", { limit }); }
    listFeatureFlagUsers(query) { return this.api.call("listFeatureFlagUsers", { query }); }
    getProviderStatus(names) { return this.api.call("getProviderStatus", { names: providerNamesParam(names) }); }
    getProviderUsageGrid() { return this.api.call("getProviderUsageGrid"); }
    getProviderUsageSummary({ days, providers } = {}) {
        // The wire carries the provider list as one comma-separated query
        // value; the server splits it. Names never contain commas.
        const list = Array.isArray(providers) ? providers.filter(Boolean).join(",") : (providers || undefined);
        return this.api.call("getProviderUsageSummary", { ...(days ? { days } : {}), ...(list ? { providers: list } : {}) });
    }

    getProviderUsageAgents({ days, providers } = {}) {
        const list = Array.isArray(providers) && providers.length ? providers.join(",") : null;
        return this.api.call("getProviderUsageAgents", { ...(days ? { days } : {}), ...(list ? { providers: list } : {}) });
    }
    createProvider({ name, type, credentials, baseUrl, displayName } = {}) { return this.api.call("createProvider", { name, type, credentials, baseUrl, displayName }); }
    deleteProvider(name) { return this.api.call("deleteProvider", { name }); }
    createMyProvider({ name, type, credentials, baseUrl, displayName } = {}) { return this.api.call("createMyProvider", { name, type, credentials, baseUrl, displayName }); }
    updateMyProviderCredential({ name, credentials } = {}) { return this.api.call("updateMyProviderCredential", { name, credentials }); }
    // Admin-only; the server refuses everyone else. This is the browser's and
    // the CLI's path to the shared rotation — 0.5.47 shipped the op on the
    // HTTP table, the MCP and the agent tools but not here, so the portal's
    // Update Key on a shared row reported "not available on this transport".
    updateSharedProviderCredential({ name, credentials } = {}) { return this.api.call("updateSharedProviderCredential", { name, credentials }); }
    deleteMyProvider(name) { return this.api.call("deleteMyProvider", { name }); }
    clearProviderRoutingDependencies(name) { return this.api.call("clearProviderRoutingDependencies", { name }); }
    setProviderLimit({ name, period, model, tokens } = {}) { return this.api.call("setProviderLimit", { name, period, model: model ?? null, tokens }); }
    removeProviderLimit({ name, period, model } = {}) { return this.api.call("removeProviderLimit", { name, period, model: model ?? undefined }); }
    setProviderAllowance({ name, pct } = {}) { return this.api.call("setProviderAllowance", { name, pct }); }
    setProviderHold({ name, untilUtc, release } = {}) { return this.api.call("setProviderHold", { name, untilUtc: untilUtc ?? null, release: release === true }); }
    getDefaults() { return this.api.call("getDefaults"); }
    getModelDefaults() { return this.api.call("getModelDefaults"); }
    setModelDefault(input) { return this.api.call("setModelDefault", input || {}); }
    setProviderSystemUse({ provider, enabled } = {}) { return this.api.call("setProviderSystemUse", { name: provider, enabled }); }
    getLegacyProviderMigrationStatus() { return this.api.call("getLegacyProviderMigrationStatus"); }
    adoptLegacySystemGitHubCopilotKey({ name, displayName } = {}) { return this.api.call("adoptLegacySystemGitHubCopilotKey", { name, displayName }); }
    setSystemModelDefault(input) { return this.api.call("setSystemModelDefault", input || {}); }
    setSystemSessionModel(input) { return this.api.call("setSystemSessionModel", input || {}); }
    clearSystemSessionModel(agentId) { return this.api.call("clearSystemSessionModel", { agentId }); }
    setClusterDefault(tuple) { return this.api.call("setClusterDefault", defaultTupleParams(tuple)); }
    setMyDefault(tuple) { return this.api.call("setMyDefault", defaultTupleParams(tuple)); }
    getProviderUsage(filters = {}) {
        return this.api.call("getProviderUsage", {
            days: filters.days,
            // "Only my own", resolved server-side from the authenticated
            // caller. A boolean cannot name anybody else, which is why the
            // chart asks this way rather than sending an id.
            mine: filters.mine === true ? true : undefined,
            ownerUserId: filters.ownerUserId ?? undefined,
            provider: filters.provider ?? undefined,
            model: filters.model ?? undefined,
            sessionId: filters.sessionId ?? undefined,
            chargeClass: filters.chargeClass ?? undefined,
            dimension: filters.dimension ?? undefined,
            limit: filters.limit,
        });
    }
    listPausedSessions() { return this.api.call("listPausedSessions"); }

    // ── Events / history ────────────────────────────────────────────────

    async getSessionEvents(sessionId, afterSeq, limit, eventTypes) {
        return this.api.call("getSessionEvents", { sessionId, afterSeq, limit, eventTypes });
    }

    async getCanvasLive(sessionId) {
        return this.api.call("getCanvasLive", { sessionId });
    }

    async getLive(sessionId, topics) {
        return this.api.call("getLive", { sessionId, topics });
    }

    // The canvas KV store (door 1 — signed-in browser).
    async readCanvasKv(sessionId, slot, query = {}) {
        return this.api.call("readCanvasKv", {
            sessionId, slot,
            ...(query.prefix != null ? { prefix: query.prefix } : {}),
            ...(query.limit != null ? { limit: query.limit } : {}),
            ...(query.after != null ? { after: query.after } : {}),
            ...(query.key != null ? { key: query.key } : {}),
        });
    }

    async writeCanvasKv(sessionId, slot, ops) {
        return this.api.call("writeCanvasKv", { sessionId, slot, ops });
    }

    async setCanvasKvAccess(sessionId, slot, access) {
        return this.api.call("setCanvasKvAccess", { sessionId, slot, access });
    }

    async getCanvasShareLink(sessionId, slot) {
        return this.api.call("getCanvasShareLink", { sessionId, slot });
    }

    async resetCanvasShareLink(sessionId, slot) {
        return this.api.call("resetCanvasShareLink", { sessionId, slot: { slot } });
    }

    async removeCanvasShareLink(sessionId, slot) {
        return this.api.call("removeCanvasShareLink", { sessionId, slot: { slot } });
    }

    async getSessionEventsBefore(sessionId, beforeSeq, limit, eventTypes) {
        return this.api.call("getSessionEventsBefore", { sessionId, beforeSeq, limit, eventTypes });
    }

    async getExecutionHistory(sessionId, executionId) {
        return this.api.call("getExecutionHistory", { sessionId, executionId });
    }

    async exportExecutionHistory(sessionId) {
        return this.api.call("exportExecutionHistory", { sessionId });
    }

    // ── Artifacts ───────────────────────────────────────────────────────

    async listArtifacts(sessionId) {
        return this.api.call("listArtifacts", { sessionId });
    }

    async getArtifactMetadata(sessionId, filename) {
        return this.api.call("getArtifactMetadata", { sessionId, filename });
    }

    async deleteArtifact(sessionId, filename) {
        return this.api.call("deleteArtifact", { sessionId, filename });
    }

    async downloadArtifact(sessionId, filename) {
        return this.api.call("downloadArtifact", { sessionId, filename });
    }

    async uploadArtifactContent(sessionId, filename, content, contentType, contentEncoding, ifAbsent = false) {
        return this.api.call("uploadArtifact", { sessionId, filename, content, contentType, contentEncoding, ifAbsent });
    }

    async readArtifactBase64(sessionId, filename, maxBytes) {
        return this.api.call("readArtifactBase64", { sessionId, filename, maxBytes });
    }

    async copyArtifact(fromSessionId, fromFilename, toSessionId, toFilename, options) {
        return this.api.call("copyArtifact", {
            fromSessionId,
            fromFilename,
            toSessionId,
            toFilename,
            // Sent whenever given, blank included: the server compares it exactly and refuses a mismatch.
            ...(options?.expectedSha256 !== undefined ? { expectedSha256: options.expectedSha256 } : {}),
        });
    }

    async setArtifactPinned(sessionId, filename, pinned) {
        return this.api.call("setArtifactPinned", { sessionId, filename, pinned });
    }

    getArtifactExportDirectory() {
        return this.artifactExportDirectory || "Downloads";
    }

    // ── Streaming ───────────────────────────────────────────────────────

    /** `onResubscribe` (optional) runs after a reconnect, to read events missed during the gap. */
    subscribeSession(sessionId, handler, onResubscribe) {
        // The canvas data plane rides the SAME subscription: plane pushes
        // (patch pings off the database's NOTIFY) are mirrored into complete
        // `session.canvas_data`-shaped events, so every consumer keeps its
        // whole-state contract at ~30 ms instead of the 500 ms poll floor.
        // A dual-written tick is suppressed only after the mirror applied
        // its shared planeSeq. A pointer or doc ping proves no data arrived.
        // A server without the plane just never sends canvasLive messages.
        if (!this._canvasMirror) {
            this._canvasMirror = createCanvasLiveMirror({
                fetchSnapshot: (sid) => this.getCanvasLive(sid),
                reset: (sid, update) => {
                    for (const h of this._canvasEmitHandlers?.get(sid) || []) {
                        h({ eventType: "session.canvas_plane_document", sessionId: sid, transient: true, data: update });
                    }
                },
                emit: (sid, update) => {
                    const handlers = this._canvasEmitHandlers?.get(sid);
                    if (!handlers) return;
                    const event = {
                        eventType: "session.canvas_data",
                        sessionId: sid,
                        // TRANSIENT: no seq, never enters history — canvas
                        // state only. See controller.mergeSessionEvent.
                        transient: true,
                        data: {
                            slot: update.slot,
                            dataRev: update.seq,
                            planeSeq: update.seq,
                            payload: update.payload,
                            ...(update.patch ? { patch: update.patch } : {}),
                            sizeBytes: JSON.stringify(update.payload).length,
                        },
                    };
                    for (const h of handlers) {
                        try { h(event); } catch { /* consumer's problem */ }
                    }
                },
            });
            this._canvasEmitHandlers = new Map();
        }
        if (!this._canvasEmitHandlers.has(sessionId)) {
            this._canvasEmitHandlers.set(sessionId, new Set());
        }
        this._canvasEmitHandlers.get(sessionId).add(handler);
        const wrapped = (event) => {
            if (event?.eventType === "session.canvas_data"
                && this._canvasMirror.covers(sessionId, Number(event?.data?.slot) || 1, event?.data?.planeSeq)) {
                return; // this tick (not merely this slot) was already applied
            }
            handler(event);
        };
        const unsubscribeEvents = this.api.subscribeSession(sessionId, wrapped, () => {
            // Re-read even if no new ping follows, without replaying an
            // unchanged tick. The mirror also detects a rebuilt plane row.
            void this._canvasMirror.prime(sessionId, { reconnect: true });
            onResubscribe?.();
        });
        const unsubscribeCanvas = this.api.subscribeCanvasLive(sessionId, (message) => {
            if (message?.kind === "kv") {
                // A KV change: not part of the tick mirror (per-key rev, not
                // the slot seq chain). Surface it as a TRANSIENT event so the
                // canvas frame can post `canvas-kv-change` into the page.
                const handlers = this._canvasEmitHandlers?.get(sessionId);
                if (handlers) {
                    const event = {
                        eventType: "session.canvas_kv",
                        sessionId,
                        transient: true,
                        data: {
                            slot: Number(message.slot) || 1,
                            key: String(message.key ?? ""),
                            rev: Number(message.rev) || 0,
                            op: message.op === "delete" ? "delete" : "put",
                            ...(message.value !== undefined ? { value: message.value } : {}),
                        },
                    };
                    for (const h of handlers) {
                        try { h(event); } catch { /* consumer's problem */ }
                    }
                }
                return;
            }
            this._canvasMirror.onPing(sessionId, message);
            if (message?.kind === "unavailable") {
                // Propagate the release downstream: the reducer holds its own
                // takeover latch (planeSeq) and must also let legacy events
                // resume, or the canvas freezes at the last plane state.
                const handlers = this._canvasEmitHandlers?.get(sessionId);
                if (handlers) {
                    const event = { eventType: "session.canvas_plane_released", sessionId, transient: true };
                    for (const h of handlers) {
                        try { h(event); } catch { /* consumer's problem */ }
                    }
                }
            }
        });
        const unsubscribeLive = this.api.subscribeLive(sessionId, "turn", (message) => {
            if (message?.kind === "signal") return;
            const data = message?.kind === "unavailable" ? { phase: "idle" } : message?.data;
            if (!data || typeof data !== "object") return;
            handler({
                eventType: "assistant.live_tick",
                sessionId,
                transient: true,
                liveSeq: Number(message.seq) || 0,
                liveUpdatedAt: message.updatedAt,
                data,
            });
        });
        const unsubscribeNativeTasks = this.api.subscribeLive(sessionId, "native-tasks", (message) => {
            if (message?.kind === "signal") return;
            const data = message?.kind === "unavailable" ? { phase: "unavailable" } : message?.data;
            if (!data || typeof data !== "object") return;
            handler({
                eventType: "session.native_tasks_tick",
                sessionId,
                transient: true,
                liveSeq: Number(message.seq) || 0,
                liveUpdatedAt: message.updatedAt,
                data,
            });
        });
        return () => {
            unsubscribeEvents();
            unsubscribeCanvas();
            unsubscribeLive();
            unsubscribeNativeTasks();
            const handlers = this._canvasEmitHandlers.get(sessionId);
            if (handlers) {
                handlers.delete(handler);
                if (handlers.size === 0) {
                    this._canvasEmitHandlers.delete(sessionId);
                    this._canvasMirror.forget(sessionId);
                }
            }
        };
    }

    /**
     * The session's artifact changes, from the "artifacts" live topic: `{ [filename]: sha256 }` as a snapshot (the
     * whole map) or a patch (the files that changed; `null` for a deleted file), and `{ kind: "unavailable", data:
     * null }` when the server has no live plane for it or the subscription ended for good. A socket drop the client
     * reconnects from is not forwarded: the reconnect resubscribes and its snapshot carries what changed meanwhile.
     * Subscribed only while a caller holds it, never by subscribeSession. Returns the unsubscribe function.
     */
    subscribeArtifactUpdates(sessionId, handler) {
        if (!sessionId || typeof handler !== "function") return () => {};
        return this.api.subscribeLive(sessionId, "artifacts", (message) => {
            if (message?.kind === "unavailable") {
                if (message.reconnecting === true) return;
                handler({ sessionId, kind: "unavailable", seq: 0, data: null });
                return;
            }
            if (message?.kind !== "snapshot" && message?.kind !== "patch") return;
            const data = message.data;
            if (!data || typeof data !== "object" || Array.isArray(data)) return;
            handler({
                sessionId,
                kind: message.kind,
                seq: Number(message.seq) || 0,
                updatedAt: message.updatedAt,
                data,
            });
        });
    }

    startLogTail(handler) {
        return this.api.subscribeLogs(handler);
    }
}
