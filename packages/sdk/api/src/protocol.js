/**
 * The PilotSwarm Web API protocol: one table describing every JSON operation
 * under `/api/v1`, plus the WebSocket vocabulary and the error envelope.
 *
 * This table is the single source of truth for the contract. The portal
 * server generates its Express routes from it, `ApiClient` builds requests
 * from it, and `docs/api/reference.md` documents it. Operation names are
 * exactly the method names of the portal runtime dispatcher
 * (`packages/app/web/runtime.js`), which stays the single behavior point.
 *
 * Param placement (`in`):
 *   - "path"  — URL path segment (`:name` in the template)
 *   - "query" — query string; `type` drives server-side coercion
 *   - "body"  — JSON request body field
 * Param types: "string" (default) | "number" | "boolean" | "json".
 * "json" query params carry JSON-encoded values (e.g. the paging cursor).
 *
 * Access classification (`access`) — REQUIRED on every operation; the portal
 * runtime enforces it at dispatch (docs/proposals/user-admin-security-model.md):
 *   - "authed"          admission gate only (any admitted caller)
 *   - "session:list"    viewer-scoped listing (non-admins see their visible set)
 *   - "session:create"  create (still subject to session-creation policy)
 *   - "session:read"    requires read access to the session's tree root
 *   - "session:write"   requires write access (owner, shared_write, write grant)
 *   - "session:manage"  owner or admin
 *   - "session:destroy" owner or admin
 *   - "session:share"   owner or admin (visibility + share grants)
 *   - "group:list"      owner-scoped group listing for non-admins
 *   - "group:manage"    group owner or admin
 *   - "facts:read"|"facts:write"  facts data-plane (role/session-scoped)
 *   - "fleet:read"      admin-only observability
 *   - "fleet:admin"     Tier-2 operational surface (admin)
 * Ops whose session resource rides a non-standard param name declare
 * `sessionParam` (e.g. listChildOutcomes → parentSessionId).
 */

export const API_PREFIX = "/api/v1";
export const API_VERSION = 1;

/** WebSocket endpoint path (auth: Bearer header or ["access_token", <token>] subprotocol). */
export const WS_PATH = "/api/v1/ws";

/** WebSocket message vocabulary (same as the legacy /portal-ws, minus theme). */
export const WS_CLIENT_MESSAGES = ["subscribeSession", "unsubscribeSession", "subscribeLive", "unsubscribeLive", "subscribeLogs", "unsubscribeLogs"];
export const WS_SERVER_MESSAGES = ["ready", "subscribedSession", "sessionEvent", "subscribedLive", "live", "subscribedLogs", "logEntry", "error"];

/** Error code used when an SDK web-mode method has no API equivalent. */
export const WEB_MODE_UNSUPPORTED = "WEB_MODE_UNSUPPORTED";

const path = (name) => ({ in: "path", name });
// `strict`: a string query param that is an id. It is carried only as one string; see strictQueryText.
const query = (type = "string", options = {}) => ({ in: "query", type, ...options });
const body = () => ({ in: "body" });

/**
 * @type {Array<{
 *   name: string,
 *   method: "GET"|"POST"|"PUT"|"PATCH"|"DELETE",
 *   path: string,
 *   params?: Record<string, { in: "path"|"query"|"body", name?: string, type?: string, strict?: boolean }>,
 *   summary: string,
 * }>}
 */
export const OPERATIONS = [
    // ── Sessions (client surface) ───────────────────────────────────────
    { name: "listSessions", access: "session:list", method: "GET", path: "/sessions", noStore: true, summary: "List session summaries." },
    { name: "createSession", access: "session:create", method: "POST", path: "/sessions", noStore: true, params: { model: body(), reasoningEffort: body(), contextTier: body(), groupId: body(), visibility: body(), workspace: body(), toolsSandbox: body(), identityId: body() }, summary: "Create a session. Owner is the authenticated principal; visibility defaults to the deployment default. workspace { root, folder? } sets its working folder. toolsSandbox selects Worker (null), Dedicated (profileId), or Shared (sandboxId); an owner-bound identity takes none. Omit identity here: this route requests the configured default. To name an identity, use createSessionWithIdentity (identity on this route is 400 IDENTITY_SELECTOR_INVALID); identityId is deprecated." },
    { name: "createSessionWithIdentity", access: "session:create", method: "POST", path: "/sessions/with-identity", noStore: true, params: { toolsSandbox: body(), model: body(), reasoningEffort: body(), contextTier: body(), groupId: body(), visibility: body(), workspace: body(), identity: body() }, summary: "START-ID: as createSession, with one required identity: the exact registered logical name (an explicit \"default\" is that literal name). Missing, null, empty or malformed identity, or identity with identityId, is 400 IDENTITY_SELECTOR_INVALID / IDENTITY_SELECTOR_CONFLICT before any write. The created root is bound to exactly that name before anything is dispatched; the same session view, with identityId." },
    { name: "readWorkflow", access: "session:read", method: "GET", path: "/sessions/:sessionId/workflow", params: { sessionId: path("sessionId"), runId: query("string", { strict: true }), cursor: query("json"), executionId: query("string", { strict: true }), limit: query("json"), kvRevision: query("json"), kvKey: query("string", { strict: true }), agentVersions: query("json"), definitionRevision: query("json"), stepInput: query("json"), rerunPlan: query("json") }, summary: "Read a durable Workflow session without changing it: its definition (state, current revision, diagnostics; no YAML), graph and runs, and one run (runId, default the live run). Each section of the run holds its newest rows; rows still open are listed apart, however old, and run.pages gives each section's nextCursor. Separate reads: cursor (JSON: a nextCursor given back as it was) reads that section's next, older page; executionId (not with cursor) one node execution's whole input and its whole output or error (each page and view row has an inputPreview beside its outputPreview); limit (a JSON integer, 1 to 200) sets the rows per page; kvRevision (a JSON integer) a revision of the run's variables, and kvKey with it one variable, whole; agentVersions (JSON true, alone) the agent versions publishing the current revision would lock now, locking nothing; definitionRevision (a JSON integer, alone) that revision's YAML as saved and formatted; stepInput (JSON { state, input? }, alone) an agent step's input fields in the current draft and, with input, the draft's YAML with only that step's inputs changed. The two YAML reads are for a caller who may change the workflow. 404 NOT_FOUND unless the session is readable, WORKFLOW_NOT_FOUND for a session that is not a durable Workflow, RUN_NOT_FOUND, EXECUTION_NOT_FOUND, KV_REVISION_NOT_FOUND or DEFINITION_REVISION_NOT_FOUND for a run, execution or revision it does not have; 400 WORKFLOW_CURSOR_INVALID for a cursor that a read of this workflow did not return, WORKFLOW_READ_INVALID for an invalid limit or executionId, or a cursor with an executionId. rerunPlan (JSON { executionId?, mode?: run_again | continue | supply, revision?, outcome?, viaMcp? }, alone; never an output) previews a re-run of an ended Workflow from a step as Start would make it: the chosen visit, revision fit (default the source Workflow's revision), reused and carried counts, warnings, supplyContract and, with outcome, a supply preview; for a decision, supplyContract.outcomeOnly is true and supplyContract.outcomes lists the choices, with no output schema or maxOutputBytes; a revision that does not fit or an outcome that is not valid is still 200. allowed and blockedReason say whether this caller's Start would be taken (viaMcp: true, or originatingSessionId, never reuses an answered approval); a caller who cannot start Workflows reads only revision { target, source, fits }. 400 RERUN_VISIT_REQUIRED, 404 RERUN_VISIT_NOT_FOUND, 409 RERUN_SOURCE_ACTIVE, RERUN_SOURCE_GONE or RERUN_HISTORY_PRUNED, 422 RERUN_NOT_A_WORKFLOW, RERUN_VISIT_NOT_ALLOWED or RERUN_SUPPLY_NOT_ALLOWED." },
    // Stage 2.1: a session's Workflow Definitions, with revisions.
    { name: "listSessionWorkflowDefinitions", access: "session:read", method: "GET", path: "/sessions/:sessionId/workflow-definitions", params: { sessionId: path("sessionId"), includeDeleted: query("json") }, summary: "A session's Workflow Definitions: each with its definitionId, name, current and newest valid revision, its revisions (number, valid, version, who saved it and when; no YAML) and the Workflows started from it (their revision and run status). includeDeleted (JSON true) lists deleted ones too. 404 NOT_FOUND unless the session is readable; SESSION_NOT_FOUND for a Workflow session." },
    { name: "readSessionWorkflowDefinition", access: "session:read", method: "GET", path: "/sessions/:sessionId/workflow-definition", params: { sessionId: path("sessionId"), definitionId: query("string", { strict: true }), name: query("string", { strict: true }), revision: query("json") }, summary: "One of a session's Workflow Definitions, by definitionId (deleted ones too) or by name (its live one), with a revision's YAML, diagnostics and graph (null for a revision with errors) (revision, a JSON integer; default the newest); personCommands says whether the deployment takes a person's save, start and delete, and viewer whether this caller may send them. A caller who may not gets no YAML, and the input schema and diagnostics without what their author wrote. 404 DEFINITION_NOT_FOUND or REVISION_NOT_FOUND." },
    { name: "readSessionWorkflowCard", access: "session:manage", method: "GET", path: "/sessions/:sessionId/workflow-definitions/card", params: { sessionId: path("sessionId"), name: query("string", { strict: true }) }, summary: "Read a package Workflow Definition's interface card (<package>/<name>) in the context of an owning session. Uses the owning session's owner as viewer; requires session:manage (enforced even when ownership enforcement is off) so share-readers cannot probe private user-scope package cards. 404 NOT_FOUND for unreadable sessions, 403 FORBIDDEN for non-owner share-readers, 404 PACKAGE_WORKFLOW_NOT_FOUND if absent." },
    { name: "readWorkflowSkills", access: "authed", method: "GET", path: "/workflow-definitions/skills", params: { name: query("string", { strict: true }) }, summary: "List Workflow authoring skills packaged with this deployment (omit name) or read one skill's Markdown body by exact name (404 WORKFLOW_SKILL_NOT_FOUND when unknown)." },
    { name: "validateWorkflowDefinition", access: "authed", method: "POST", path: "/workflow-definitions/validate", params: { yaml: body() }, summary: "Pure no-write validation of Workflow YAML against this deployment's compiler, scripts posture, and Cluster Decision Default capability. Returns { valid, name, errors, warnings, graph, inputsSchema } with zero DB writes." },
    { name: "saveSessionWorkflowDefinition", access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow-definitions/save", params: { sessionId: path("sessionId"), name: body(), yaml: body(), definitionId: body(), expectedRevision: body(), operationId: body(), originatingSessionId: body() }, summary: "A person saves the next revision of a session's Workflow Definition (every deployment takes a person's workflow commands; 501 WORKFLOW_COMMANDS_UNAVAILABLE only from a client created without them). definitionId and expectedRevision name the revision the edit was based on; without them, the first save of name. A newer revision saved meanwhile refuses it (409 REVISION_STALE, with who saved it and when); a deleted definition 409 DEFINITION_DELETED; a revision with errors is saved with them. The session reads a note about it on its next turn; nothing wakes it. Owner or admin; operationId makes a retry return its first receipt. originatingSessionId inside a Workflow is refused (403 WORKFLOW_DEFINITION_TOOLS_REFUSED)." },
    { name: "startSessionWorkflowDefinition", access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow-definitions/start", params: { sessionId: path("sessionId"), definitionId: body(), name: body(), revision: body(), runAgainOf: body(), inputs: body(), vars: body(), notifyParent: body(), operationId: body(), agentModels: body(), decisionModels: body(), key: body(), workspace: body(), originatingSessionId: body(), rerunFrom: body(), viaMcp: body() }, summary: "A person starts a new Workflow from a revision of a session's Workflow Definition (501 only from a client created without a person's workflow commands): accepts definitionId or name; revision, default the newest valid one; runAgainOf, a Workflow of this definition whose revision is started again (with its Agent model choices unless agentModels is given and its pinned Decision model choices unless decisionModels is given); workspace (optional): omit to capture the owning session's effective workspace and default folders; an object selects another record plus the captured defaults; null selects no workspace record but keeps captured defaults; \"none\" selects no workspace record and no defaults. agentModels (OF-S2-7), optional: agent node id (its key under states:) to { model: provider:model, reasoningEffort?, contextTier? }, checked against that revision and the owning session's catalog (the agent nodes spend as that session's owner, whoever starts it), an effort or tier being one the model lists (400 AGENT_MODELS_INVALID, 422 AGENT_MODEL_UNAVAILABLE); an empty map clears Run again's choices; without it every agent node uses the session's model. decisionModels is the separate Decision-node map: state id to { model }, checked against the exact revision and current eligible Cluster Decision Default catalog; it has no chat reasoning/context fallback. Refused for a session that has ended (409 SESSION_NOT_LIVE), a deleted definition (409 DEFINITION_DELETED) or a revision with errors (422 DEFINITION_INVALID). Owner or admin; operationId names the new Workflow, so a retry returns it. Optional key (1-128 characters, exact, nonblank valid Unicode without NUL) deduplicates starts in the owning session across different operationIds: a repeat returns the original Workflow, run and revision; different start arguments conflict. Use a new key, or omit it, for a deliberate new attempt. originatingSessionId inside a Workflow is refused (403 WORKFLOW_DEFINITION_TOOLS_REFUSED). rerunFrom ({ workflowId, executionId?, mode?: run_again | continue | supply, result?: { outcome, output? }, note? }) re-runs an ended Workflow of this definition from a step, reusing the steps before it: revision defaults to that Workflow's; omit inputs, workspace and runAgainOf (400 RERUN_ARGUMENT_REFUSED); mode supply records the given result of one top-level script, agent or decision step with a required note. Decision supply takes only the outcome. viaMcp: true (an MCP server's call) and originatingSessionId never reuse an answered approval (403 RERUN_APPROVAL_REUSED). Refusals: 404 RERUN_VISIT_NOT_FOUND or WORKFLOW_DELETED, 409 RERUN_SOURCE_ACTIVE, RERUN_SOURCE_GONE, RERUN_HISTORY_PRUNED or WORKFLOW_TOOLS_UNAVAILABLE, 422 RERUN_INCOMPATIBLE, RERUN_VISIT_NOT_ALLOWED, RERUN_SUPPLY_NOT_ALLOWED, RERUN_SUPPLIED_RESULT_INVALID, RERUN_NOT_A_WORKFLOW or RERUN_TOO_LARGE. A server that supports it advertises workflows.rerun: true in its bootstrap." },
    { name: "copySessionWorkflowDefinition", access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow-definitions/copy", params: { sessionId: path("sessionId"), definitionId: body(), name: body(), revision: body(), operationId: body(), originatingSessionId: body() }, summary: "Stage 2.3: a person's Make a copy of a package's locked Workflow Definition in a session (accepts definitionId or name; every deployment takes a person's workflow commands; 501 only from a client created without them): its revision (default the newest) is saved as the session's own, editable definition at revision 1, named as its YAML names it; the session reads a note about it on its next turn. A name the session already has refuses it (409 DEFINITION_EXISTS). Owner or admin. originatingSessionId inside a Workflow is refused (403 WORKFLOW_DEFINITION_TOOLS_REFUSED)." },
    { name: "updateSessionWorkflowPackage", access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow-definitions/update-package", params: { sessionId: path("sessionId"), definitionId: body(), name: body(), operationId: body(), originatingSessionId: body() }, summary: "Stage 2.3: a person takes the package's newer version of a locked Workflow Definition for the session's next Workflow (accepts definitionId or name; 501 only from a client created without a person's workflow commands): it becomes the definition's next revision; running Workflows keep theirs. Owner or admin. originatingSessionId inside a Workflow is refused (403 WORKFLOW_DEFINITION_TOOLS_REFUSED)." },
    { name: "deleteSessionWorkflowDefinition", access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow-definitions/delete", params: { sessionId: path("sessionId"), definitionId: body(), name: body(), operationId: body(), originatingSessionId: body() }, summary: "A person deletes a session's Workflow Definition (accepts definitionId or name, replay-safe by operationId; 501 only from a client created without a person's workflow commands). Refused while one of its Workflows is running (409 DEFINITION_IN_USE, naming them). Its revisions stay, so a finished Workflow keeps its copy. Owner or admin. originatingSessionId inside a Workflow is refused (403 WORKFLOW_DEFINITION_TOOLS_REFUSED)." },
    { name: "updateWorkflow", access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow/commands", params: { sessionId: path("sessionId"), command: body(), originatingSessionId: body() }, summary: "A person's command to a durable Workflow session (every deployment takes it; 501 WORKFLOW_COMMANDS_UNAVAILABLE only from a client created without a person's workflow commands): command is the update_workflow tool's command (operation, operation_id and the operation's arguments), run by the same implementation; the actor is the signed-in caller. Owner or admin only, enforced even while the ownership switch is off. A workflow in a workflow agent state's subtree takes only pause, stop and cancel (403 WORKFLOW_HUMAN_INPUT_DENIED). originatingSessionId (optional): the session the command comes from, when a caller passes one on for an agent; a definition operation from a session inside a Workflow is refused (403 WORKFLOW_DEFINITION_TOOLS_REFUSED). 404 WORKFLOW_NOT_FOUND for a session that is not a durable Workflow; refusals carry their status and details." },
    { name: "sendWorkflowInput", access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow/inputs", params: { sessionId: path("sessionId"), contract: body(), payload: body(), correlation: body(), operationId: body(), ttlSeconds: body(), runId: body(), originatingSessionId: body() }, summary: "Deliver a typed message (payload <= 256 KiB, max depth 64; correlation <= 4 KiB) to a durable Workflow session waiting at an open receive step (501 WORKFLOW_COMMANDS_UNAVAILABLE only when workflow commands are disabled). Owner or admin only, enforced even while the ownership switch is off. Refuses agent-controlled Workflow subtrees (403 WORKFLOW_HUMAN_INPUT_DENIED), calls that declare an originating session via originatingSessionId (403 FORBIDDEN), and contracts accepted only by from:-bound receive steps (409 UNSUPPORTED_CONTRACT). Idempotent by (workflowId, sender, operationId); returns WorkflowInputSendReceipt." },
    { name: "createSessionForWorkflow", access: "session:create", method: "POST", path: "/sessions/for-workflow", noStore: true, params: { ref: body(), model: body(), reasoningEffort: body(), contextTier: body(), groupId: body(), visibility: body(), originatingSessionId: body(), toolsSandbox: body(), identityId: body() }, summary: "Stage 2.3: make a session for a package's Workflow Definition (ref, <package>/<name>): a session (model: default the deployment's) with the definition attached and locked at the package's version, instructions to coordinate it from its interface card, and a first message that asks the session to greet the person and ask for the inputs it needs. originatingSessionId inside a Workflow is refused (403 WORKFLOW_DEFINITION_TOOLS_REFUSED). 404 PACKAGE_WORKFLOW_NOT_FOUND for a definition the caller cannot use." },
    { name: "createSessionForWorkflowWithIdentity", access: "session:create", method: "POST", path: "/sessions/for-workflow/with-identity", noStore: true, params: { toolsSandbox: body(), ref: body(), model: body(), reasoningEffort: body(), contextTier: body(), groupId: body(), visibility: body(), originatingSessionId: body(), identity: body() }, summary: "START-ID: as createSessionForWorkflow, with one required identity: the exact registered logical name (an explicit \"default\" is that literal name). Missing, null, empty or malformed identity, or identity with identityId, is 400 IDENTITY_SELECTOR_INVALID / IDENTITY_SELECTOR_CONFLICT before any write. The created root is bound to exactly that name before anything is dispatched; the same session view, with identityId." },
    { name: "createSessionForAgent", access: "session:create", method: "POST", path: "/sessions/for-agent", noStore: true, params: { agentName: body(), model: body(), reasoningEffort: body(), contextTier: body(), title: body(), splash: body(), splashMobile: body(), initialPrompt: body(), groupId: body(), visibility: body(), workspace: body(), toolsSandbox: body(), identityId: body() }, summary: "Create a session bound to a named agent. workspace { root, folder? } sets its working folder." },
    { name: "createSessionForAgentWithIdentity", access: "session:create", method: "POST", path: "/sessions/for-agent/with-identity", noStore: true, params: { toolsSandbox: body(), agentName: body(), model: body(), reasoningEffort: body(), contextTier: body(), title: body(), splash: body(), splashMobile: body(), initialPrompt: body(), groupId: body(), visibility: body(), workspace: body(), identity: body() }, summary: "START-ID: as createSessionForAgent, with one required identity: the exact registered logical name (an explicit \"default\" is that literal name). Missing, null, empty or malformed identity, or identity with identityId, is 400 IDENTITY_SELECTOR_INVALID / IDENTITY_SELECTOR_CONFLICT before any write. The created root is bound to exactly that name before anything is dispatched; the same session view, with identityId." },
    { name: "getSession", access: "session:read", method: "GET", path: "/sessions/:sessionId", noStore: true, params: { sessionId: path("sessionId") }, summary: "Get one session view (live orchestration status)." },
    { name: "deleteSession", access: "session:destroy", method: "DELETE", path: "/sessions/:sessionId", params: { sessionId: path("sessionId") }, summary: "Cancel and soft-delete a session." },
    { name: "sendMessage", access: "session:write", method: "POST", path: "/sessions/:sessionId/messages", params: { sessionId: path("sessionId"), prompt: body(), options: body() }, summary: "Send a prompt (options: { enqueueOnly?, clientMessageIds?, attachments?: [{filename}] } — attachments reference image artifacts already uploaded to the session)." },
    { name: "sendAnswer", access: "session:write", method: "POST", path: "/sessions/:sessionId/answers", params: { sessionId: path("sessionId"), answer: body(), options: body() }, summary: "Answer a pending input-required question; options.expectedQuestion binds to the observed question and iteration." },
    { name: "sendSessionEvent", access: "session:write", method: "POST", path: "/sessions/:sessionId/events", params: { sessionId: path("sessionId"), eventName: body(), data: body() }, summary: "Send a custom event into the session." },
    { name: "cancelPendingMessage", access: "session:write", method: "POST", path: "/sessions/:sessionId/cancel-pending", params: { sessionId: path("sessionId"), clientMessageIds: body() }, summary: "Cancel queued messages by client message ids." },
    // Identity sessions: the identity owner's tab answers a token approval request; the runtime refuses everyone else (NOT_FOUND).
    { name: "submitIdentityToken", access: "session:write", method: "POST", path: "/sessions/:sessionId/identity-token/submit", params: { sessionId: path("sessionId"), requestId: body(), action: body(), token: body() }, summary: "Identity sessions: hand the owner's resource access token to the pending approval request for exactly that action (validated, sealed, single use, TTL <= 2 min). The response never carries the token." },
    { name: "denyIdentityToken", access: "session:write", method: "POST", path: "/sessions/:sessionId/identity-token/deny", params: { sessionId: path("sessionId"), requestId: body(), action: body(), reason: body() }, summary: "Identity sessions: deny a pending token approval request for exactly that action." },
    { name: "revokeIdentityToken", access: "session:write", method: "POST", path: "/sessions/:sessionId/identity-token/revoke", params: { sessionId: path("sessionId"), resource: body() }, summary: "Identity sessions: revoke the tree's token approvals (every resource of the tree; resource names the audit target). Takes effect at once; a background sweep then removes the rows. Answers state \"revoking\". Audited as identity_token_revoked." },
    { name: "listIdentityTokens", access: "authed", method: "GET", path: "/identity-sessions/tokens", params: {}, summary: "Identity sessions: the caller's connected sessions — each tree that holds the caller's cached token, with approval, expiry and last-use times. Never returns token material." },
    { name: "listIdentityTokenRequests", access: "authed", method: "GET", path: "/identity-sessions/token-requests", params: {}, summary: "Identity sessions: the caller's pending token approval requests from every session they own, including sub-agents and timer sessions, oldest first. Each names the session, its root and parent and the tool call (route template only). Never returns token material, prompt text or titles." },
    { name: "revokeAllIdentityTokens", access: "authed", method: "POST", path: "/identity-sessions/tokens/revoke-all", params: {}, summary: "Identity sessions: revoke every token approval of the caller, in every tree. Takes effect at once (nothing approved before it is used again); a background sweep then removes the rows. Answers state \"revoking\". A token already sent to a service is not recalled. Audited as identity_token_revoked." },
    { name: "listIdentityToolCalls", access: "session:read", method: "GET", path: "/sessions/:sessionId/identity-tool-calls", params: { sessionId: path("sessionId") }, summary: "Identity sessions: the identity owner's view of the tool calls made as them in this session's tree, newest first (at most 200): start and end time, tool, target host, resource key, outcome and Workflow step. Never arguments, bodies, tokens, URL paths, call ids or owner fields. Empty when the deployment does not record them (PILOTSWARM_IDENTITY_TOOL_AUDIT off). Anyone else, admins included, gets NOT_FOUND; a managed session gets IDENTITY_TOKEN_NOT_IDENTITY_TREE." },
    { name: "getIdentityTokenRevokeStatus", access: "authed", method: "GET", path: "/identity-sessions/tokens/revoke-status", params: {}, summary: "Identity sessions: the caller's last revoke: \"none\", \"revoking\" (the sweep is still removing rows) or \"revoked\"." },

    // ── Session sharing (security model) ────────────────────────────────
    { name: "getSessionAccess", access: "session:read", method: "GET", path: "/sessions/:sessionId/access", noStore: true, params: { sessionId: path("sessionId") }, summary: "The caller's effective access to this session's root-resolved tree. The response includes the stored root visibility for compatibility plus isSystem and systemVisibility (read|admin for a system tree, null otherwise); use isSystem + systemVisibility to interpret access, relation, canWrite and canManage." },
    { name: "setSessionVisibility", access: "session:share", method: "PUT", path: "/sessions/:sessionId/visibility", noStore: true, params: { sessionId: path("sessionId"), visibility: body() }, summary: "Set the tree's stored sharing level (private | shared_read | shared_write). Owner or admin. Returns 409 SYSTEM_SESSION_PROTECTED for an authorized system-tree request." },
    { name: "grantSessionShare", access: "session:share", method: "POST", path: "/sessions/:sessionId/shares", noStore: true, params: { sessionId: path("sessionId"), user: body(), access: body() }, summary: "Grant (or update) a targeted share ({ user: { provider, subject, email?, displayName? }, access: read|write }). Owner or admin. Returns 409 SYSTEM_SESSION_PROTECTED for an authorized system-tree request." },
    { name: "revokeSessionShare", access: "session:share", method: "POST", path: "/sessions/:sessionId/shares/revoke", noStore: true, params: { sessionId: path("sessionId"), user: body() }, summary: "Revoke a targeted share ({ user: { provider, subject } }), including a stored grant on a system tree. Owner or admin." },
    { name: "listSessionShares", access: "session:share", method: "GET", path: "/sessions/:sessionId/shares", noStore: true, params: { sessionId: path("sessionId") }, summary: "List targeted shares on this session's tree. Owner or admin." },
    { name: "listAuthzAudit", access: "authz:audit", method: "GET", path: "/management/authz-audit", params: { limit: query("number"), sessionId: query("string") }, summary: "Authz audit records, newest first. Admin fleet-wide; owners for their own sessions (sessionId required)." },

    // ── Session artifacts (JSON surface; binary download is a bespoke route) ──
    { name: "listArtifacts", access: "session:read", method: "GET", path: "/sessions/:sessionId/artifacts", params: { sessionId: path("sessionId") }, summary: "List artifacts for a session." },
    { name: "getArtifactMetadata", access: "session:read", method: "GET", path: "/sessions/:sessionId/artifacts/:filename/meta", params: { sessionId: path("sessionId"), filename: path("filename") }, summary: "Artifact metadata." },
    { name: "downloadArtifact", access: "session:read", method: "GET", path: "/sessions/:sessionId/artifacts/:filename/text", params: { sessionId: path("sessionId"), filename: path("filename") }, summary: "Artifact content as text (JSON envelope). Binary: GET …/download." },
    { name: "uploadArtifact", access: "session:write", method: "PUT", path: "/sessions/:sessionId/artifacts/:filename", params: { sessionId: path("sessionId"), filename: path("filename"), content: body(), contentType: body(), contentEncoding: body(), ifAbsent: body() }, summary: "Upload artifact content (base64 for binary; 2 MB JSON limit)." },
    { name: "deleteArtifact", access: "session:manage", method: "DELETE", path: "/sessions/:sessionId/artifacts/:filename", params: { sessionId: path("sessionId"), filename: path("filename") }, summary: "Delete an artifact." },
    // These three were dispatchable (runtime.js) and access-classified
    // (authz.js RPC_ONLY_ACCESS) but reachable only through the legacy
    // /api/rpc path — every ApiClient.call() of them threw "Unknown API
    // operation" client-side, which silently broke the MCP artifact
    // read-base64/copy/pin actions in web mode. Table rows give them
    // generated routes with the same authz (session:copy gates
    // fromSessionId for read + toSessionId for write by param name).
    { name: "readArtifactBase64", access: "session:read", method: "GET", path: "/sessions/:sessionId/artifacts/:filename/base64", params: { sessionId: path("sessionId"), filename: path("filename"), maxBytes: query("number") }, summary: "Artifact content as base64 (JSON envelope; maxBytes caps the read, truncated flag set when hit)." },
    { name: "copyArtifact", access: "session:copy", method: "POST", path: "/artifacts/copy", params: { fromSessionId: body(), fromFilename: body(), toSessionId: body(), toFilename: body(), expectedSha256: body() }, summary: "Copy an artifact across sessions (read access on the source, write on the target). With expectedSha256, a source whose bytes hash otherwise is refused (409 SHA_MISMATCH) before anything is written or announced." },
    { name: "setArtifactPinned", access: "session:manage", method: "PUT", path: "/sessions/:sessionId/artifacts/:filename/pinned", params: { sessionId: path("sessionId"), filename: path("filename"), pinned: body() }, summary: "Pin/unpin an artifact (pinned artifacts survive retention sweeps)." },

    // ── Management: sessions ────────────────────────────────────────────
    { name: "listSessionsPage", access: "session:list", method: "GET", path: "/management/sessions", noStore: true, params: { limit: query("number"), cursor: query("json"), includeDeleted: query("boolean"), systemFilter: query("string"), viewerOnly: query("boolean"), updatedAfter: query("number") }, summary: "Keyset-paginated session listing, optionally restricted to the authenticated viewer, incremental updatedAfter cutoff, and system or regular sessions." },
    { name: "renameSession", access: "session:manage", method: "PATCH", path: "/management/sessions/:sessionId", params: { sessionId: path("sessionId"), title: body() }, summary: "Rename a session." },
    { name: "cancelSession", access: "session:manage", method: "POST", path: "/management/sessions/:sessionId/cancel", params: { sessionId: path("sessionId") }, summary: "Cancel a session." },
    { name: "completeSession", access: "session:manage", method: "POST", path: "/management/sessions/:sessionId/complete", params: { sessionId: path("sessionId"), reason: body() }, summary: "Mark a session completed." },
    { name: "stopSessionTurn", access: "session:write", method: "POST", path: "/management/sessions/:sessionId/stop-turn", params: { sessionId: path("sessionId"), options: body() }, summary: "Stop the running turn (options: { reason?, timeoutMs?, requestId? }). Outcome stopped | too_late | no_active_turn | timeout (with controlSeq when accepted) | stop_forced (older turns)." },
    { name: "steerSessionTurn", access: "session:write", method: "POST", path: "/management/sessions/:sessionId/steer", params: { sessionId: path("sessionId"), options: body() }, summary: "Steer the running turn (options: { text, requestId, replacesClientMessageId? }); the sessions.steering feature is always on. replacesClientMessageId converts that queued message: a delivered steer replaces it. Outcome accepted (steerId, turn, repeat?) or a refusal: no_turn | legacy_turn | not_found | too_many | request_id_reused | steering_disabled | already_received." },
    { name: "setSessionModel", access: "session:manage", method: "POST", path: "/management/sessions/:sessionId/model", params: { sessionId: path("sessionId"), options: body() }, summary: "Switch the session model ({ model, reasoningEffort?, contextTier? })." },
    { name: "restartSystemSession", access: "fleet:admin", method: "POST", path: "/management/sessions/:agentIdOrSessionId/restart-system", params: { agentIdOrSessionId: path("agentIdOrSessionId"), options: body() }, summary: "Restart a system session (complete | terminate | hard_delete). With startReplacement: false, remove it and start nothing; refused (409 SYSTEM_AGENT_LOADED) while a live worker loads the agent." },
    { name: "exportExecutionHistory", access: "session:manage", method: "POST", path: "/management/sessions/:sessionId/export-execution-history", params: { sessionId: path("sessionId") }, summary: "Export execution history to an artifact; returns artifact meta." },
    { name: "getSessionStatus", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/status", params: { sessionId: path("sessionId") }, summary: "Live custom status + orchestration status." },
    { name: "waitForStatusChange", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/status/wait", params: { sessionId: path("sessionId"), afterVersion: query("number"), timeoutMs: query("number") }, summary: "Long-poll for a status version change (server-capped timeout)." },
    { name: "getLatestResponse", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/latest-response", params: { sessionId: path("sessionId") }, summary: "Latest turn response payload, if any." },
    { name: "getOrchestrationStats", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/orchestration-stats", params: { sessionId: path("sessionId") }, summary: "Orchestration runtime stats." },
    { name: "getExecutionHistory", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/execution-history", params: { sessionId: path("sessionId"), executionId: query("number") }, summary: "Raw execution history events." },
    { name: "getSessionEvents", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/events", params: { sessionId: path("sessionId"), afterSeq: query("number"), limit: query("number"), eventTypes: query("json") }, summary: "Session events ordered ascending by seq. Omit afterSeq for the latest page; pass afterSeq=0 for the first page (oldest first) or afterSeq>0 for forward paging. Optional eventTypes (JSON string array) narrows to those event types server-side." },
    { name: "getSessionEventsBefore", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/events-before", params: { sessionId: path("sessionId"), beforeSeq: query("number"), limit: query("number"), eventTypes: query("json") }, summary: "Older session events for history paging. Optional eventTypes (JSON string array) narrows to those event types server-side (chat transcript paging)." },
    { name: "getCanvasLive", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/canvas-live", params: { sessionId: path("sessionId") }, summary: "The canvas data plane's last-value rows: current doc pointer + latest merged tick per slot. Snapshot source for live canvas subscriptions; empty when the deployment predates the plane." },
    { name: "getLive", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/live", params: { sessionId: path("sessionId"), topics: query("json") }, summary: "Current retained values from the ephemeral live plane, optionally filtered by topic." },
    // The canvas KV store (interactive-canvas-apps Part C). canvas:read and
    // canvas:write are their OWN access classes: both gate on session read
    // (a canvas reader may hold no session write), and whether a read-only
    // viewer may WRITE is decided per request by the canvas policy inside
    // the chokepoint, never by the session class.
    { name: "readCanvasKv", access: "canvas:read", method: "GET", path: "/management/sessions/:sessionId/canvas-kv", params: { sessionId: path("sessionId"), slot: query("number"), prefix: query("string"), limit: query("number"), after: query("string"), key: query("string") }, summary: "Read the canvas KV store: entries under a prefix (cursor-paged, ≤200) or one key, plus `me` (relation, canWrite) and the canvas policy. The page's canvas-kv-ready payload." },
    { name: "writeCanvasKv", access: "canvas:write", method: "POST", path: "/management/sessions/:sessionId/canvas-kv", params: { sessionId: path("sessionId"), slot: body(), ops: body() }, summary: "Write the canvas KV store: ops [{op: put|delete, key, value?, ifMatch?}] (≤50). Each op is answered individually; who may write is the canvas policy × the app's kv.write switch; req/* rows from collaborators are capped to status suggested." },
    { name: "setCanvasKvAccess", access: "session:share", method: "PUT", path: "/management/sessions/:sessionId/canvas-kv/access", params: { sessionId: path("sessionId"), slot: body(), access: body() }, summary: "Set who may write this canvas's KV: owner (default) | readers (anyone the session is read-shared with) | link. Owner or admin." },
    { name: "getCanvasShareLink", access: "session:share", method: "GET", path: "/management/sessions/:sessionId/canvas-share-link", noStore: true, params: { sessionId: path("sessionId"), slot: query("number") }, summary: "Whether a public view link exists for this canvas (never the token itself), with created-at/by." },
    { name: "resetCanvasShareLink", access: "session:share", method: "POST", path: "/management/sessions/:sessionId/canvas-share-link/reset", noStore: true, params: { sessionId: path("sessionId"), slot: body() }, summary: "Mint-or-rotate the ONE public view token for this canvas. Returns the raw token exactly once; the previous link stops working immediately." },
    { name: "removeCanvasShareLink", access: "session:share", method: "POST", path: "/management/sessions/:sessionId/canvas-share-link/remove", noStore: true, params: { sessionId: path("sessionId"), slot: body() }, summary: "Delete the public view link; the canvas returns to unlinked." },
    { name: "getSessionMetricSummary", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/metric-summary", params: { sessionId: path("sessionId") }, summary: "Per-session metric summary." },
    { name: "getSessionFootprint", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/footprint", params: { sessionId: path("sessionId") }, summary: "Session footprint: context/compaction health, event-log and snapshot sizes, and an assessment (ok/elevated/degraded) with a recommendation. Control-plane only; TTL-cached." },
    { name: "getSessionWorkspace", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/workspace", params: { sessionId: path("sessionId") }, summary: "The session's workspace: record, revision, path, status, last error, held-prompt count, adopted repo agents and skills, and the default folders used or left out. turnRevision is the revision the last turn ran under; adopted and defaults are as of it." },
    { name: "setSessionWorkspace", access: "session:manage", method: "PUT", path: "/management/sessions/:sessionId/workspace", params: { sessionId: path("sessionId"), expectedRevision: body(), workspace: body(), options: body() }, summary: "Set ({ root, folder, extra }) or clear (null) the session's workspace. A record without extra keeps the session's extra folders; extra (even {} or null) sets exactly those. expectedRevision must match the current revision. Applied between turns; answers with the new revision or a WORKSPACE_* error code." },
    { name: "retrySessionWorkspace", access: "session:write", method: "POST", path: "/management/sessions/:sessionId/workspace/retry", params: { sessionId: path("sessionId"), options: body() }, summary: "Retry now: interrupt a workspace wait so the held prompts run, or are held again with no model call." },
    { name: "listSessionWorkspaceFolders", access: "session:files", method: "GET", path: "/management/sessions/:sessionId/workspace/folders", params: { sessionId: path("sessionId") }, summary: "The session's folders for the Workspace pane (working folder, then extra folders), whether this deployment serves each one, the file size limit, the names of the roots this deployment serves (roots), and whether the Workspace tab may show git (git). The session's owner only." },
    { name: "sessionWorkspaceFiles", access: "session:files", method: "POST", path: "/management/sessions/:sessionId/workspace/files", params: { sessionId: path("sessionId"), call: body() }, summary: "One file call in one of the session's folders: { op: list|stat|read|find|write|mkdir|move|delete|zip, folder, path, ... } (find: files and folders whose names hold the words of `query`, up to 200). Contents travel as base64; a write with a stale ifMatch answers WORKSPACE_FILES_CONFLICT with the current etag. { op: git, folder, what: status|log|show|file|compare|repos|checkout|restore } reads the folder's git changes and commits, or checks out a commit with an optional stash (checkout and restore are refused while a turn runs; only where the deployment runs git for canvas commands). The session's owner only." },
    { name: "canvasWorkspace", access: "session:files", method: "POST", path: "/management/sessions/:sessionId/canvas-workspace", params: { sessionId: path("sessionId"), slot: body(), call: body() }, summary: "canvas-ws: one call from a canvas app to its session's folders, checked against the workspace block of the app's CANVAS-APP-MANIFEST: { op: info|list|stat|read|write|mkdir|move|delete|zip|watch, path: \"<folder>/<path>\" } or { op: run, command, params }. The session's owner only." },
    { name: "regenerateSession", access: "session:manage", method: "POST", path: "/management/sessions/:sessionId/regenerate", params: { sessionId: path("sessionId"), options: body() }, summary: "Regenerate the session's transcript in place (epoch rebirth): archive, distill, and recreate the Copilot session at a turn boundary. Enqueue-then-observe; outcomes arrive as session.regenerate_* events." },
    { name: "getSessionTokensByModel", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/tokens-by-model", params: { sessionId: path("sessionId") }, summary: "Token totals grouped by model." },
    { name: "getSessionTreeStats", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/tree-stats", params: { sessionId: path("sessionId") }, summary: "Stats rolled up across the spawn tree." },
    { name: "getSessionSkillUsage", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/skill-usage", params: { sessionId: path("sessionId"), since: query("string") }, summary: "Skill usage for one session." },
    { name: "getSessionTreeSkillUsage", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/tree-skill-usage", params: { sessionId: path("sessionId"), since: query("string") }, summary: "Skill usage across the spawn tree." },
    { name: "getSessionFactsStats", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/facts-stats", params: { sessionId: path("sessionId") }, summary: "Facts stats for one session." },
    { name: "getSessionTreeFactsStats", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/tree-facts-stats", params: { sessionId: path("sessionId") }, summary: "Facts stats across the spawn tree." },
    // Retrieval / graph observability (tuner-grade diagnostics; read-only)
    { name: "getSessionRetrievalUsage", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/retrieval-usage", params: { sessionId: path("sessionId"), since: query("string") }, summary: "Retrieval (facts/graph search) usage for one session." },
    { name: "getSessionTreeRetrievalUsage", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/tree-retrieval-usage", params: { sessionId: path("sessionId"), since: query("string") }, summary: "Retrieval usage across the spawn tree." },
    { name: "getSessionGraphNodeUsage", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/graph-node-usage", params: { sessionId: path("sessionId"), since: query("string"), limit: query("number"), nodeKeyLike: query("string"), kind: query("string") }, summary: "Graph node usage for one session." },
    { name: "getSessionGraphEdgeSearchUsage", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/graph-edge-search-usage", params: { sessionId: path("sessionId"), since: query("string"), limit: query("number") }, summary: "Graph edge-search usage for one session." },
    { name: "getSessionGraphSearches", access: "session:read", method: "GET", path: "/management/sessions/:sessionId/graph-searches", params: { sessionId: path("sessionId"), limit: query("number") }, summary: "Recent graph search events for one session." },
    { name: "listChildOutcomes", access: "session:read", sessionParam: "parentSessionId", method: "GET", path: "/management/sessions/:parentSessionId/child-outcomes", params: { parentSessionId: path("parentSessionId") }, summary: "Child outcomes recorded under a parent session." },
    { name: "getChildOutcome", access: "session:read", sessionParam: "childSessionId", method: "GET", path: "/management/child-outcomes/:childSessionId", params: { childSessionId: path("childSessionId") }, summary: "One child outcome." },

    // ── Management: session groups ──────────────────────────────────────
    { name: "listSessionGroups", access: "group:list", method: "GET", path: "/management/session-groups", summary: "List session groups." },
    { name: "createSessionGroup", access: "authed", method: "POST", path: "/management/session-groups", params: { input: body() }, summary: "Create a session group." },
    { name: "updateSessionGroup", access: "group:manage", method: "PATCH", path: "/management/session-groups/:groupId", params: { groupId: path("groupId"), patch: body() }, summary: "Update group title/description." },
    { name: "deleteSessionGroup", access: "group:manage", method: "DELETE", path: "/management/session-groups/:groupId", params: { groupId: path("groupId") }, summary: "Delete a session group. Clears the owner's placements; sessions are untouched." },
    { name: "placeSessionsInGroup", access: "authed", method: "POST", path: "/management/session-groups/place", params: { groupId: body(), sessionIds: body() }, summary: "Place session trees into one of the caller's groups (groupId null = ungroup). Requires read access to each session; changes no shared session data." },
    { name: "assignSessionsToGroup", access: "authed", method: "POST", path: "/management/session-groups/:groupId/assign", params: { groupId: path("groupId"), sessionIds: body() }, summary: "Deprecated alias of placeSessionsInGroup." },
    { name: "cancelSessionGroup", access: "group:manage", method: "POST", path: "/management/session-groups/:groupId/cancel", params: { groupId: path("groupId"), reason: body() }, summary: "Deprecated: Cancel all sessions in a group." },
    { name: "completeSessionGroup", access: "group:manage", method: "POST", path: "/management/session-groups/:groupId/complete", params: { groupId: path("groupId"), options: body() }, summary: "Deprecated: Complete all sessions in a group." },
    { name: "moveSessionsToGroup", access: "authed", method: "POST", path: "/management/session-groups/move", params: { groupId: body(), sessionIds: body() }, summary: "Deprecated alias of placeSessionsInGroup." },

    // ── Management: fleet / users / facts / events ──────────────────────
    { name: "getFleetStats", access: "fleet:read", method: "GET", path: "/management/fleet/stats", params: { since: query("string"), includeDeleted: query("boolean") }, summary: "Fleet-wide stats." },
    { name: "getFleetSkillUsage", access: "fleet:read", method: "GET", path: "/management/fleet/skill-usage", params: { since: query("string"), includeDeleted: query("boolean") }, summary: "Fleet-wide skill usage." },
    { name: "getFleetRetrievalUsage", access: "fleet:read", method: "GET", path: "/management/fleet/retrieval-usage", params: { since: query("string"), includeDeleted: query("boolean") }, summary: "Fleet-wide retrieval usage." },
    { name: "getFleetGraphNodeUsage", access: "fleet:read", method: "GET", path: "/management/fleet/graph-node-usage", params: { since: query("string"), includeDeleted: query("boolean"), limit: query("number"), nodeKeyLike: query("string"), kind: query("string") }, summary: "Fleet-wide graph node usage." },
    { name: "getUserStats", access: "fleet:read", method: "GET", path: "/management/users/stats", params: { since: query("string"), includeDeleted: query("boolean") }, summary: "Per-user stats." },
    { name: "listKnownUsers", access: "authed", method: "GET", path: "/management/users", params: { limit: query("number") }, summary: "Member directory (provider/subject/email/displayName) for share autocomplete; excludes synthetic principals." },
    { name: "getSharedFactsStats", access: "fleet:read", method: "GET", path: "/management/facts/shared-stats", summary: "Shared facts stats." },
    { name: "getFactsTombstoneStats", access: "fleet:read", method: "GET", path: "/management/facts/tombstone-stats", params: { ttlSeconds: query("number") }, summary: "Soft-deleted facts awaiting reconciliation." },
    { name: "getTopEventEmitters", access: "fleet:read", method: "GET", path: "/management/events/top-emitters", params: { since: query("string"), limit: query("number") }, summary: "Noisiest event emitters since a date." },
    { name: "pruneDeletedSummaries", access: "fleet:admin", method: "POST", path: "/management/summaries/prune-deleted", params: { olderThan: body() }, summary: "Prune summaries of deleted sessions." },

    // ── Facts data-plane (Tier 1: any admitted caller) ──────────────────
    { name: "factsCapabilities", access: "authed", method: "GET", path: "/facts/capabilities", summary: "Store capabilities: { search, embedder, graph } — the remote isEnhancedFactStore/isGraphStore." },
    { name: "readFacts", access: "facts:read", method: "GET", path: "/facts", params: { keyPattern: query("string"), scopeKeys: query("json"), tags: query("json"), sessionId: query("string"), agentId: query("string"), limit: query("number"), scope: query("string") }, summary: "Read facts (ReadFactsQuery params)." },
    { name: "storeFact", access: "facts:write", method: "POST", path: "/facts", params: { input: body() }, summary: "Store a fact or facts (StoreFactInput | StoreFactInput[])." },
    { name: "deleteFact", access: "facts:write", method: "POST", path: "/facts/delete", params: { input: body() }, summary: "Delete a fact / pattern (DeleteFactInput). POST because DELETE bodies are unreliable." },
    { name: "searchFacts", access: "facts:read", method: "POST", path: "/facts/search", params: { query: body(), opts: body() }, summary: "Retrieval over facts (lexical | semantic | hybrid). [enhanced]" },
    { name: "similarFacts", access: "facts:read", method: "POST", path: "/facts/similar", params: { scopeKey: body(), opts: body() }, summary: "Semantic nearest-neighbours of a known fact. [enhanced]" },

    // ── Facts operational (Tier 2: admin) ───────────────────────────────
    { name: "getEmbedderStatus", access: "authed", method: "GET", path: "/facts/embedder", summary: "Durable embedder status. [enhanced]" },
    { name: "startFactsEmbedder", access: "fleet:admin", method: "POST", path: "/facts/embedder/start", params: { intervalSeconds: body(), batch: body() }, admin: true, summary: "Start the durable embedder loop. [enhanced, admin]" },
    { name: "stopFactsEmbedder", access: "fleet:admin", method: "POST", path: "/facts/embedder/stop", params: { reason: body() }, admin: true, summary: "Stop the durable embedder loop. [enhanced, admin]" },
    { name: "forcePurgeFacts", access: "fleet:admin", method: "POST", path: "/facts/purge", params: { input: body() }, admin: true, summary: "Force-purge soft-deleted facts (ForcePurgeFactsInput). [admin]" },

    // ── Graph data-plane (Tier 1: any admitted caller) ──────────────────
    { name: "searchGraphNodes", access: "authed", method: "POST", path: "/graph/nodes/search", params: { query: body() }, summary: "Search graph nodes (GraphNodeQuery)." },
    { name: "searchGraphEdges", access: "authed", method: "POST", path: "/graph/edges/search", params: { query: body() }, summary: "Search graph edges (GraphEdgeQuery)." },
    { name: "graphNeighbourhood", access: "authed", method: "POST", path: "/graph/neighbourhood", params: { nodeKey: body(), depth: body(), namespace: body() }, summary: "Expand a subgraph around a node." },
    { name: "upsertGraphNode", access: "authed", method: "POST", path: "/graph/nodes", params: { input: body() }, summary: "Upsert a graph node (GraphNodeInput)." },
    { name: "upsertGraphEdge", access: "authed", method: "POST", path: "/graph/edges", params: { input: body() }, summary: "Upsert a graph edge (GraphEdgeInput)." },
    { name: "deleteGraphNode", access: "authed", method: "POST", path: "/graph/nodes/delete", params: { nodeKey: body(), namespace: body() }, summary: "Delete a graph node." },
    { name: "deleteGraphEdge", access: "authed", method: "POST", path: "/graph/edges/delete", params: { fromKey: body(), toKey: body(), predicateKey: body(), namespace: body() }, summary: "Delete a graph edge." },
    { name: "graphStats", access: "authed", method: "GET", path: "/graph/stats", params: { namespace: query("string") }, summary: "Graph node/edge counts." },
    { name: "listGraphNamespaces", access: "authed", method: "GET", path: "/graph/namespaces", params: { prefix: query("string"), includeArchived: query("boolean"), includeDetails: query("boolean") }, summary: "List graph namespaces (corpora)." },
    { name: "getGraphNamespace", access: "authed", method: "GET", path: "/graph/namespaces/:namespace", params: { namespace: path("namespace") }, summary: "One graph namespace descriptor." },

    // ── Graph operational (Tier 2: admin) ───────────────────────────────
    { name: "upsertGraphNamespace", access: "fleet:admin", method: "POST", path: "/graph/namespaces", params: { input: body() }, admin: true, summary: "Register/update a graph namespace. [admin]" },
    { name: "deleteGraphNamespace", access: "fleet:admin", method: "DELETE", path: "/graph/namespaces/:namespace", params: { namespace: path("namespace") }, admin: true, summary: "Delete a graph namespace and its data. [admin]" },

    // ── Models / agents / policy ────────────────────────────────────────
    { name: "listModels", access: "authed", method: "GET", path: "/models", summary: "Viewer-usable runtime provider instances (`catalogKind=runtime_provider`). Direct PilotSwarmManagementClient.listModels() is the provider-type template catalog (`catalogKind=provider_type`); use listRuntimeModels(viewer) for direct parity." },
    { name: "listRuntimeDecisionModels", access: "authed", method: "GET", path: "/models/decision", summary: "Usable shared runtime Decision models, separate from chat models and personal providers." },
    { name: "getModelsByProvider", access: "authed", method: "GET", path: "/models/by-provider", summary: "Model templates grouped by provider type (catalogKind=provider_type); use listModels for viewer-usable runtime provider instances." },
    { name: "getDefaultModel", access: "authed", method: "GET", path: "/models/default", summary: "The deployment default model." },
    { name: "listBindableIdentities", access: "session:create", method: "GET", path: "/identities/bindable", noStore: true, summary: "The identities the caller may bind a new session to: { identities: [{ id, label, default, description? }] }, default first; description only when the registration gives one. A row adds available: false, unavailableReason and fix only when a bind-time prerequisite fails. Display only: create checks again." },
    { name: "listCreatableAgents", access: "authed", method: "GET", path: "/agents", summary: "Agents sessions can be created for." },
    { name: "listCreatableWorkflows", access: "authed", method: "GET", path: "/workflow-definitions/catalog", summary: "Stage 2.3: the package Workflow Definitions the caller can make a session for (the new-session picker's Workflows group): each with its reference (<package>/<name>), package, version, its card's words (description, when to use it, inputs, how it ends, what it asks) and its suggested model." },
    { name: "getSessionCreationPolicy", access: "authed", method: "GET", path: "/session-creation-policy", summary: "Session creation policy." },

    // ── Agent packages (docs/proposals/agent-packages.md) ───────────────
    // Fixed segments (sources / upload / worker-state) are registered BEFORE
    // the :name routes — Express matches in table order.
    { name: "listAgentPackages", access: "authed", method: "GET", path: "/agent-packages", summary: "Agent packages visible to the caller: shared + own user-scope (admins see all)." },
    { name: "uploadAgentPackage", access: "authed", method: "POST", path: "/agent-packages/upload", params: { files: body(), scope: body() }, summary: "Publish a package from inline files ([{path, contentBase64}], ≤ 2 MB total); validates, canonically packs, and registers as the caller." },
    { name: "listAgentWorkerState", access: "fleet:admin", method: "GET", path: "/agent-packages/worker-state", admin: true, summary: "Per-worker installed package state (fleet adoption). Hard admin gate: the installed map enumerates every package name, including user-scope ones. [admin]" },
    { name: "listWorkers", access: "fleet:admin", method: "GET", path: "/workers", admin: true, summary: "Worker registry (0040): every registered worker with pool, lifecycle phase, liveness, write-once info, health snapshot, and per-domain state. Hard admin gate. [admin]" },
    // A NAME is not a package: scope shadowing means one name can be a shared
    // package AND one-or-more user-scope copies at once. Every :name op below
    // takes an optional `scope` selector ("shared" | "user") so the caller
    // can say WHICH copy it means; without it, resolution walks "own copy,
    // then shared" — which silently targeted the wrong row whenever a caller
    // owned a same-named copy. `ownerProvider`/`ownerSubject` additionally
    // let an ADMIN select another user's copy; for non-admins the user scope
    // always means "mine".
    { name: "getAgentPackage", access: "authed", method: "GET", path: "/agent-packages/:name", params: { name: path("name"), scope: query("string"), ownerProvider: query("string"), ownerSubject: query("string") }, summary: "One package with its full version history. `scope` picks which same-named copy." },
    { name: "getAgentPackageTree", access: "authed", method: "GET", path: "/agent-packages/:name/tree", params: { name: path("name"), semver: query("string"), scope: query("string"), ownerProvider: query("string"), ownerSubject: query("string") }, summary: "File tree of the package tarball (workspace viewer). Defaults to the active version." },
    { name: "getAgentPackageFile", access: "authed", method: "GET", path: "/agent-packages/:name/file", params: { name: path("name"), semver: query("string"), filePath: query("string"), scope: query("string"), ownerProvider: query("string"), ownerSubject: query("string") }, summary: "One file from the package tarball (preview; text size-capped, binary flagged)." },
    { name: "setAgentPackageScope", access: "authed", method: "PUT", path: "/agent-packages/:name/scope", params: { name: path("name"), scope: body(), ownerProvider: body(), ownerSubject: body() }, summary: "Promote (shared) or demote (user). The source copy is implied by the direction: promote moves the caller's (or named owner's) user copy, demote moves the shared one. Creator or admin; running agents unaffected." },
    { name: "setAgentPackageEnabled", access: "authed", method: "PUT", path: "/agent-packages/:name/enabled", params: { name: path("name"), enabled: body(), scope: body(), ownerProvider: body(), ownerSubject: body() }, summary: "Enable/disable a package fleet-wide. Creator or admin. `scope` picks which same-named copy." },
    { name: "pinAgentPackageVersion", access: "authed", method: "PUT", path: "/agent-packages/:name/active", params: { name: path("name"), semver: body(), scope: body(), ownerProvider: body(), ownerSubject: body() }, summary: "Pin the active version (rollback). Creator or admin; fleet converges on the next epoch poll. `scope` picks which same-named copy." },
    { name: "deleteAgentPackage", access: "authed", method: "DELETE", path: "/agent-packages/:name", params: { name: path("name"), scope: query("string"), ownerProvider: query("string"), ownerSubject: query("string") }, summary: "Delete a package: every version and its artifacts. Creator or admin. Live sessions using its agents fail resolution on their next turn. `scope` picks which same-named copy." },
    // Editors: write grants on a SHARED package. No copy selector — editors
    // exist only on the shared copy, so :name is unambiguous. Grant/revoke are
    // owner-or-admin (enforced in SQL, like every other package mutation).
    { name: "grantAgentPackageEditor", access: "authed", method: "POST", path: "/agent-packages/:name/editors", params: { name: path("name"), user: body() }, summary: "Grant a user write access to a SHARED package ({ user: { provider, subject } }): publish, republish into it, pin, enable/disable — not scope, delete, or the editor list. Owner or admin. Revoked when the package is demoted to user scope." },
    { name: "revokeAgentPackageEditor", access: "authed", method: "POST", path: "/agent-packages/:name/editors/revoke", params: { name: path("name"), user: body() }, summary: "Revoke a user's editor grant on a shared package ({ user: { provider, subject } }). Owner or admin; idempotent." },
    { name: "listAgentPackageEditors", access: "authed", method: "GET", path: "/agent-packages/:name/editors", params: { name: path("name") }, summary: "Editors of the shared copy of a package. Visible to anyone who can see the package." },
    { name: "republishAgentPackageVersion", access: "authed", method: "POST", path: "/agent-packages/:name/republish", params: { name: path("name"), semver: body(), targetScope: body(), ownerProvider: body(), ownerSubject: body() }, summary: "Publish an existing version's exact bytes into the same-named package in another scope (user↔shared). THE update path for an already-published shared package — promote can only move a row to an unused name. Creator or admin." },

    // ── Current user profile ────────────────────────────────────────────
    { name: "getCurrentUserProfile", access: "authed", method: "GET", path: "/me/profile", summary: "Profile of the authenticated principal." },
    { name: "setCurrentUserProfileSettings", access: "authed", method: "PATCH", path: "/me/profile/settings", params: { settings: body() }, summary: "Replace profile settings." },
    { name: "setCurrentUserGitHubCopilotKey", access: "authed", method: "PUT", path: "/me/github-copilot-key", params: { key: body() }, summary: "Set (or clear with null) the per-user GitHub Copilot key." },
    { name: "setSystemGitHubCopilotKey", access: "fleet:admin", method: "PUT", path: "/admin/system-github-copilot-key", params: { key: body() }, admin: true, summary: "Set (or clear with null) the System user's GitHub Copilot key, used by ownerless system sessions. [admin]" },
    { name: "getSystemGitHubCopilotKeyStatus", access: "fleet:admin", method: "GET", path: "/admin/system-github-copilot-key", admin: true, summary: "Whether a System GitHub Copilot key is configured and who last changed it. [admin]" },

    // Feature keys are code-defined. Caller identity is stamped by each transport.
    { name: "listFeatureFlags", access: "authed", method: "GET", path: "/management/features/catalog", summary: "List code-defined feature flags and published defaults." },
    { name: "getCurrentMotd", access: "authed", method: "GET", path: "/management/motd/current", summary: "Read the current message, excluding my dismissals." },
    { name: "dismissMotd", access: "authed", method: "POST", path: "/management/motd/:motdId/dismiss", params: { motdId: path("motdId") }, summary: "Dismiss a message for myself permanently." },
    { name: "getMotdImage", access: "authed", method: "GET", path: "/management/motd/:motdId/image", params: { motdId: path("motdId"), mobile: query("boolean") }, summary: "Read a message picture as base64. Mobile falls back to the main picture." },
    { name: "listMotds", access: "authed", method: "GET", path: "/management/motd", params: { limit: query("number"), before: query("string") }, summary: "Read message history and overlap status. Creator identity and dismissal counts are admin-only." },
    { name: "createMotd", access: "fleet:admin", method: "POST", path: "/management/motd", params: { startsAt: body(), endsAt: body(), fromAt: body(), toAt: body(), bodyMd: body(), mobileBodyMd: body(), image: body(), mobileImage: body(), imagePlacement: body(), requestId: body() }, summary: "Create a message. Start defaults to server creation; omit endsAt to keep it until replaced or deleted. [admin]" },
    { name: "deleteMotd", access: "fleet:admin", method: "DELETE", path: "/management/motd/:motdId", params: { motdId: path("motdId") }, summary: "Delete a message and its pictures, without an audit record. [admin]" },
    { name: "listFeatureFlagUsers", access: "fleet:admin", method: "GET", path: "/management/features/users", params: { query: query("string") }, summary: "Find users to manage feature preferences. [admin]" },
    { name: "getClusterFeatureFlags", access: "authed", method: "GET", path: "/management/features/cluster", summary: "Read cluster feature policy." },
    { name: "setClusterFeatureFlag", access: "fleet:admin", method: "PUT", path: "/management/features/cluster/:featureKey", params: { featureKey: path("featureKey"), enabled: body(), allowUserOverride: body(), expectedRevision: body(), requestId: body() }, summary: "Set cluster feature policy atomically. [admin]" },
    { name: "resetClusterFeatureFlag", access: "fleet:admin", method: "DELETE", path: "/management/features/cluster/:featureKey", params: { featureKey: path("featureKey"), expectedRevision: query("string"), requestId: query("string") }, summary: "Reset cluster feature policy to published defaults. [admin]" },
    // Literal me routes precede the parameterized user route.
    { name: "getMyFeatureFlags", access: "authed", method: "GET", path: "/management/users/me/features", summary: "Read my feature preferences and effective values." },
    { name: "setMyFeatureFlag", access: "authed", method: "PUT", path: "/management/users/me/features/:featureKey", params: { featureKey: path("featureKey"), enabled: body(), expectedRevision: body(), requestId: body() }, summary: "Set my preference; locked cluster policy still takes precedence." },
    { name: "unsetMyFeatureFlag", access: "authed", method: "DELETE", path: "/management/users/me/features/:featureKey", params: { featureKey: path("featureKey"), expectedRevision: query("string"), requestId: query("string") }, summary: "Remove my preference and inherit cluster policy." },
    { name: "getUserFeatureFlags", access: "fleet:admin", method: "GET", path: "/management/users/:userId/features", params: { userId: path("userId") }, summary: "Read a user's feature preferences. [admin]" },
    { name: "setUserFeatureFlag", access: "fleet:admin", method: "PUT", path: "/management/users/:userId/features/:featureKey", params: { userId: path("userId"), featureKey: path("featureKey"), enabled: body(), expectedRevision: body(), requestId: body() }, summary: "Set a user's feature preference. [admin]" },
    { name: "unsetUserFeatureFlag", access: "fleet:admin", method: "DELETE", path: "/management/users/:userId/features/:featureKey", params: { userId: path("userId"), featureKey: path("featureKey"), expectedRevision: query("string"), requestId: query("string") }, summary: "Remove a user's preference and restore inheritance. [admin]" },
    { name: "listFeatureFlagChanges", access: "fleet:admin", method: "GET", path: "/management/features/changes", params: { limit: query("number") }, summary: "Read feature-setting audit history. [admin]" },

    // ── Provider budgets (docs/proposals/providers-and-budgets.md) ──────
    // A session runs provider:model and that provider is charged. Every
    // operation carries the caller down to the cms_provider_* procedures,
    // which decide what the caller may do; the admin rows are marked
    // fleet:admin so the door matches the answer the database would give.
    { name: "listProviders", access: "authed", method: "GET", path: "/providers", summary: "Providers the caller can use: every shared one plus their own. Admins also see other people's, marked usableByMe:false." },
    { name: "getProviderStatus", access: "authed", method: "GET", path: "/providers/status", params: { names: query("string") }, summary: "Limits, usage against them, reset times, and the caller's own ceiling where an allowance applies. `names` is a comma-separated list; omit it for all of them." },
    // One read, one table. A meter runs whether or not anybody capped the
    // period, so an uncapped day still reports what was spent on it — which
    // is the fact `getProviderStatus` cannot carry, because it lists limits.
    { name: "getProviderUsageGrid", access: "authed", method: "GET", path: "/providers/usage-grid", summary: "Every provider in the caller's namespace, each followed by its model-scoped limits, with used and quota figures for day, week and month — the caller's own and everyone's. A period with no limit reports its usage against an unlimited quota." },
    { name: "createProvider", access: "fleet:admin", method: "POST", path: "/management/providers", params: { name: body(), type: body(), credentials: body(), baseUrl: body() }, summary: "Create a shared provider — one anyone may spend from. [admin]" },
    { name: "updateSharedProviderCredential", access: "fleet:admin", method: "PUT", path: "/management/providers/:name/credential", params: { name: path("name"), credentials: body() }, summary: "Replace the credential on a shared provider without changing its name, defaults, routing, or usage history. [admin]" },
    { name: "deleteProvider", access: "fleet:admin", method: "DELETE", path: "/management/providers/:name", params: { name: path("name") }, summary: "Remove a shared provider. Its sessions move to their default model; returns how many moved and how many wait on the name. [admin]" },
    { name: "createMyProvider", access: "authed", method: "POST", path: "/me/providers", params: { name: body(), type: body(), credentials: body(), baseUrl: body() }, summary: "Create a provider of your own, on your own credentials. Nobody else sees it." },
    { name: "updateMyProviderCredential", access: "authed", method: "PUT", path: "/me/providers/:name/credential", params: { name: path("name"), credentials: body() }, summary: "Replace the credential on one of your own personal providers without changing its name, defaults, or usage history." },
    { name: "deleteMyProvider", access: "authed", method: "DELETE", path: "/me/providers/:name", params: { name: path("name") }, summary: "Remove one of your own providers. Its sessions move to their default model; returns how many moved and how many wait on the name." },
    { name: "clearProviderRoutingDependencies", access: "authed", method: "POST", path: "/providers/:name/clear-routing", params: { name: path("name") }, summary: "Explicitly clear defaults and system-agent overrides that reference a provider. Shared providers require admin." },
    { name: "setProviderLimit", access: "authed", method: "PUT", path: "/providers/:name/limit", params: { name: path("name"), period: body(), model: body(), tokens: body() }, summary: "Save one limit (day | week | month, all models or one). The same combination replaces what was there. Admin on a shared provider, owner on a personal one." },
    { name: "removeProviderLimit", access: "authed", method: "DELETE", path: "/providers/:name/limit", params: { name: path("name"), period: query("string"), model: query("string") }, summary: "Drop one limit. Returns whether there was one." },
    { name: "setProviderAllowance", access: "fleet:admin", method: "PUT", path: "/management/providers/:name/allowance", params: { name: path("name"), pct: body() }, summary: "The share of each limit one person may use, 1..100. 100 means no per-person ceiling. Shared providers only. [admin]" },
    { name: "setProviderHold", access: "fleet:admin", method: "PUT", path: "/management/providers/:name/hold", params: { name: path("name"), untilUtc: body(), release: body() }, summary: "Pause new turns against a provider. Neither untilUtc nor release = a hold with no end. [admin]" },
    { name: "getDefaults", access: "authed", method: "GET", path: "/defaults", summary: "Compatibility view of configured cluster, user and system model tuples." },
    { name: "getModelDefaults", access: "authed", method: "GET", path: "/model-defaults", summary: "Configured and effective user, cluster-chat, Cluster Decision and system defaults plus per-system-agent overrides." },
    { name: "setModelDefault", access: "authed", method: "PUT", path: "/model-defaults", params: { scope: body(), provider: body(), model: body(), reasoningEffort: body(), contextTier: body() }, summary: "Set or clear a user, cluster-chat or cluster_decision default. Both cluster scopes require admin; cluster_decision accepts only an eligible shared Decision model." },
    { name: "setProviderSystemUse", access: "fleet:admin", method: "PUT", path: "/management/providers/:name/system-use", params: { name: path("name"), enabled: body() }, summary: "Allow or refuse system-session use of the calling admin's personal provider. [admin]" },
    { name: "getLegacyProviderMigrationStatus", access: "fleet:admin", method: "GET", path: "/management/providers/legacy-key-migration", summary: "Aggregate legacy GHCP migration status; never returns credentials. [admin]" },
    { name: "adoptLegacySystemGitHubCopilotKey", access: "fleet:admin", method: "POST", path: "/management/providers/adopt-system-github-key", params: { name: body() }, summary: "Adopt the legacy synthetic System GHCP key into the calling admin's private, system-enabled provider. [admin]" },
    { name: "setSystemModelDefault", access: "fleet:admin", method: "PUT", path: "/management/system-model-default", params: { provider: body(), model: body(), reasoningEffort: body(), contextTier: body(), restartExisting: body() }, summary: "Set or clear the system-session default and optionally restart inheriting sessions. [admin]" },
    { name: "setSystemSessionModel", access: "fleet:admin", method: "PUT", path: "/management/system-sessions/:agentId/model", params: { agentId: path("agentId"), provider: body(), model: body(), reasoningEffort: body(), contextTier: body() }, summary: "Set one persistent system-agent model override. [admin]" },
    { name: "clearSystemSessionModel", access: "fleet:admin", method: "DELETE", path: "/management/system-sessions/:agentId/model", params: { agentId: path("agentId") }, summary: "Clear one persistent system-agent model override. [admin]" },
    { name: "setClusterDefault", access: "fleet:admin", method: "PUT", path: "/management/defaults", params: { provider: body(), model: body(), reasoning: body(), context: body() }, summary: "Deprecated alias for setModelDefault(scope=cluster). [admin]" },
    { name: "setMyDefault", access: "authed", method: "PUT", path: "/me/default", params: { provider: body(), model: body(), reasoning: body(), context: body() }, summary: "The caller's prefill for new sessions. A null provider clears it." },
    { name: "getProviderUsageSummary", access: "authed", method: "GET", path: "/providers/usage-summary", params: { days: query("number"), providers: query("string") }, summary: "The cluster summary from chat turns plus settled inference operations: today / week / month token totals with the input, output and cache split, per-UTC-day and model pivots. `turns`, `sessions` and `turnTokens` stay chat-only; `operations` and `unknownUsageOperations` expose settled non-chat attempts and omitted provider usage. `providers` is a comma-separated list of names; absent means all. Admins see the whole cluster; everyone else sees their own usage." },
    { name: "getProviderUsageAgents", access: "authed", method: "GET", path: "/providers/usage-agents", params: { days: query("number"), providers: query("string") }, summary: "The agent pivot from the same usage rows: tokens, chat turns/sessions, chat-only `turnTokens`, settled operations, unknown usage operations and models per agent over the window (with '(none)' for sessions bound to no agent), plus per-day series. Same viewer scoping and `providers` filter as the usage summary." },
    { name: "getProviderUsage", access: "authed", method: "GET", path: "/providers/usage", params: { days: query("number"), mine: query("boolean"), ownerUserId: query("number"), provider: query("string"), model: query("string"), sessionId: query("string"), chargeClass: query("string"), dimension: query("string"), limit: query("number") }, summary: "Where the tokens went: { totals, daily[], breakdown[] } over one filter set. dimension: session | user | provider | model | agent. Non-admins see only their own rows. `mine` narrows to the caller's own spend, resolved server-side — it carries no id, so it cannot name anybody else." },
    { name: "listPausedSessions", access: "authed", method: "GET", path: "/providers/paused", summary: "Sessions waiting on a limit, allowance, hold, or a provider name that no longer resolves. Admins fleet-wide, everyone else their own." },

    // ── ToolsSandbox management & declarative host administration ─────────
    // Fixed segments (/profiles, /defaults) precede /:sandboxId so Express
    // matches them cleanly in table order.
    { name: "listToolsSandboxProfiles", access: "authed", method: "GET", path: "/tools-sandboxes/profiles", params: { agentId: query("string", { strict: true }) }, summary: "List permitted ToolsSandbox profiles for the deployment (with optional agentId validation) together with effective defaults. enabled is the caller's sessions.tools_sandbox flag; while it is false, notice says how to turn it on, and profiles is empty except for an administrator. A Windows profile gets available false and an unavailableReason only when the workspace provider refuses the caller a folder in time. No answer, or a slow one, changes nothing. A profile can have whenToChoose and whatToExpect, the provider's texts for people." },
    { name: "getToolsSandboxDefaults", access: "authed", method: "GET", path: "/tools-sandboxes/defaults", summary: "Read deployment, user, and effective ToolsSandbox defaults." },
    { name: "setToolsSandboxDefault", access: "authed", method: "PUT", path: "/tools-sandboxes/defaults", strictBody: true, params: { scope: body(), selection: body() }, summary: "Set a user or deployment ToolsSandbox default. Deployment scope requires fleet:admin and cannot select a personal shared sandbox; existing sessions do not change. A sandbox as user default needs the caller's sessions.tools_sandbox flag (FEATURE_DISABLED)." },
    { name: "createToolsSandbox", access: "authed", method: "POST", path: "/tools-sandboxes", strictBody: true, params: { name: body(), profileId: body(), workspace: body(), idempotencyKey: body() }, summary: "Reserve a named shared ToolsSandbox and retain its workspace. Owner-scoped idempotencyKey replays the original receipt; changed inputs conflict (IDEMPOTENCY_CONFLICT). Needs the caller's sessions.tools_sandbox flag (FEATURE_DISABLED)." },
    { name: "listToolsSandboxes", access: "authed", method: "GET", path: "/tools-sandboxes", params: { includeDeleted: query("boolean") }, summary: "List the caller's own named ToolsSandboxes. Never discloses another owner's resources." },
    { name: "getToolsSandbox", access: "authed", method: "GET", path: "/tools-sandboxes/:sandboxId", strictQuery: true, params: { sandboxId: path("sandboxId") }, summary: "Inspect one owned ToolsSandbox (pinned profile, workspace summary, bound sessions, compute state, version, pending cleanup). Non-owners receive 404 NOT_FOUND." },
    { name: "detachToolsSandboxSession", access: "authed", method: "POST", path: "/tools-sandboxes/:sandboxId/sessions/:sessionId/detach", strictBody: true, params: { sandboxId: path("sandboxId"), sessionId: path("sessionId"), version: body() }, summary: "Permanently detach one bound session from an owned named ToolsSandbox. Requires expected version; refuses while calls or writer leases remain active (WORKSPACE_BUSY). A detached session cannot return to Worker." },
    { name: "deleteToolsSandbox", access: "authed", method: "DELETE", path: "/tools-sandboxes/:sandboxId", strictQuery: true, params: { sandboxId: path("sandboxId"), version: query("number", { strictInt: true }) }, summary: "Delete an owned named ToolsSandbox after verifying expected version and zero active/detaching members (SANDBOX_IN_USE)." },
    { name: "stopToolsSandboxCompute", access: "authed", method: "POST", path: "/tools-sandboxes/:sandboxId/stop", strictBody: true, params: { sandboxId: path("sandboxId"), version: body(), originatingSessionId: body() }, summary: "Stop sandbox compute." },
    { name: "restartToolsSandbox", access: "session:manage", humanOnly: true, method: "POST", path: "/sessions/:sessionId/tools-sandbox/restart", strictBody: true, params: { sessionId: path("sessionId"), originatingSessionId: body() }, summary: "Restart the sandbox of a session: end what runs in it, wait until it is gone, and start it again with the same folders and the current version of its profile. The answer comes when it runs or when the start failed. Files in its folders stay; other files can be lost." },
    { name: "retireToolsSandbox", access: "fleet:admin", method: "POST", path: "/tools-sandboxes/:sandboxId/retire", strictBody: true, params: { sandboxId: path("sandboxId"), version: body(), dryRun: body(), reason: body() }, admin: true, summary: "Retire a named shared ToolsSandbox (fleet:admin): preview affected sessions with dryRun, or revoke memberships and schedule compute release. Retiring keeps the files in its folders and deletes files that are only in the sandbox. [admin]" },
    { name: "listAdminContributions", access: "fleet:admin", method: "GET", path: "/admin/extensions", admin: true, summary: "List trusted startup-registered host AdminContributions (serializable declarative views and operation schemas only). [admin]" },
    { name: "invokeAdminOperation", access: "fleet:admin", method: "POST", path: "/admin/extensions/invoke", strictBody: true, params: { operation: body(), input: body() }, admin: true, summary: "Invoke one trusted startup-registered AdminContribution operation with server-side fleet:admin, inputSchema, host authorize(), and outputSchema enforcement. [admin]" },
    // ── Durable Signals & Webhooks ──────────────────────────────────────
    { name: "raiseSignal", access: "session:write", method: "POST", path: "/sessions/:sessionId/signals/:name", params: { sessionId: path("sessionId"), name: path("name"), data: body(), payloadRef: body(), signalId: body(), wake: body() }, summary: "Raise a typed durable signal (SessionSignalV1) into a session." },
    { name: "getSessionSignalState", access: "session:read", method: "GET", path: "/sessions/:sessionId/signals", params: { sessionId: path("sessionId") }, summary: "Read metadata-only durable signal state (active wait/race, buffered signal metadata, last race outcome)." },
    { name: "createSignalEndpoint", access: "session:write", method: "POST", path: "/sessions/:sessionId/signal-endpoints/:signalName", params: { sessionId: path("sessionId"), signalName: path("signalName"), label: body(), hmacSecretRef: body(), wake: body(), expiresInSeconds: body(), maxUses: body(), rateLimitPerMin: body() }, summary: "Mint a revocable capability webhook URL bound to one signal name on this session. Raw token is returned once." },
    { name: "listSignalEndpoints", access: "session:write", method: "GET", path: "/sessions/:sessionId/signal-endpoints", params: { sessionId: path("sessionId") }, summary: "List signal webhook endpoint metadata for a session (never returns raw tokens)." },
    { name: "revokeSignalEndpoint", access: "authed", method: "DELETE", path: "/signal-endpoints/:endpointId", params: { endpointId: path("endpointId") }, summary: "Revoke a signal webhook capability endpoint (owner or admin)." },
    { name: "createWebhookConnector", access: "fleet:admin", method: "POST", path: "/webhooks/connectors", params: { provider: body(), name: body(), enabled: body(), authConfig: body(), allowedEvents: body(), allowUserBindings: body(), allowedRepositories: body(), rateLimitPerMin: body() }, summary: "Create an authenticated GitHub or Azure DevOps webhook connector using secret references. [admin]" },
    { name: "listWebhookConnectors", access: "authed", method: "GET", path: "/webhooks/connectors", summary: "List webhook connectors (admins see all; non-admins see active connectors opted into user bindings)." },
    { name: "updateWebhookConnector", access: "fleet:admin", method: "PATCH", path: "/webhooks/connectors/:connectorId", params: { connectorId: path("connectorId"), name: body(), enabled: body(), authConfig: body(), allowedEvents: body(), allowUserBindings: body(), allowedRepositories: body(), rateLimitPerMin: body(), expectedRevision: body() }, summary: "Update a webhook connector or rotate its secret reference. [admin]" },
    { name: "revokeWebhookConnector", access: "fleet:admin", method: "DELETE", path: "/webhooks/connectors/:connectorId", params: { connectorId: path("connectorId") }, summary: "Immediately disable and revoke a webhook connector. [admin]" },
    { name: "createWebhookSessionTemplate", access: "fleet:admin", method: "POST", path: "/webhooks/templates", params: { name: body(), enabled: body(), config: body() }, summary: "Create an approved webhook session template. [admin]" },
    { name: "listWebhookSessionTemplates", access: "authed", method: "GET", path: "/webhooks/templates", summary: "List approved webhook session templates." },
    { name: "updateWebhookSessionTemplate", access: "fleet:admin", method: "PATCH", path: "/webhooks/templates/:templateId", params: { templateId: path("templateId"), name: body(), enabled: body(), config: body(), expectedRevision: body() }, summary: "Update an approved webhook session template. [admin]" },
    { name: "revokeWebhookSessionTemplate", access: "fleet:admin", method: "DELETE", path: "/webhooks/templates/:templateId", params: { templateId: path("templateId") }, summary: "Revoke an approved webhook session template. [admin]" },
    { name: "createWebhookBinding", access: "authed", method: "POST", path: "/webhooks/bindings", params: { connectorId: body(), name: body(), enabled: body(), eventTypes: body(), filters: body(), actionKind: body(), actionConfig: body(), coalescing: body(), rateLimitPerMin: body() }, summary: "Create a trusted webhook event binding owned by the authenticated caller." },
    { name: "listWebhookBindings", access: "authed", method: "GET", path: "/webhooks/bindings", params: { connectorId: query("string", { strict: true }) }, summary: "List webhook bindings (owner-scoped; admins see all)." },
    { name: "updateWebhookBinding", access: "authed", method: "PATCH", path: "/webhooks/bindings/:bindingId", params: { bindingId: path("bindingId"), name: body(), enabled: body(), eventTypes: body(), filters: body(), actionConfig: body(), coalescing: body(), rateLimitPerMin: body(), expectedRevision: body() }, summary: "Update a webhook binding (owner or admin)." },
    { name: "revokeWebhookBinding", access: "authed", method: "DELETE", path: "/webhooks/bindings/:bindingId", params: { bindingId: path("bindingId") }, summary: "Immediately disable and revoke a webhook binding (owner or admin)." },
    { name: "testWebhookBinding", access: "authed", method: "POST", path: "/webhooks/bindings/:bindingId/test", params: { bindingId: path("bindingId"), samplePayload: body(), sampleHeaders: body() }, summary: "Dry-run normalize and filter a sample webhook payload against a binding without side effects." },
    { name: "listWebhookReceipts", access: "authed", method: "GET", path: "/webhooks/receipts", params: { query: query("json") }, summary: "List redacted webhook delivery receipts (owner-scoped; admins see all)." },
    { name: "getWebhookReceipt", access: "authed", method: "GET", path: "/webhooks/receipts/:receiptId", params: { receiptId: path("receiptId") }, summary: "Get one webhook receipt and its redacted delivery timeline." },
    { name: "replayWebhookReceipt", access: "authed", method: "POST", path: "/webhooks/receipts/:receiptId/replay", params: { receiptId: path("receiptId"), confirm: body() }, summary: "Replay an eligible webhook receipt with explicit confirmation (confirm: true)." },
    { name: "getWebhookMetrics", access: "fleet:read", method: "GET", path: "/webhooks/metrics", summary: "Read bounded fleet webhook ingress, outbox, dead-letter, and retention metrics. [fleet:read]" },
    { name: "getWebhookRetentionPolicy", access: "authed", method: "GET", path: "/webhooks/retention", summary: "Read current webhook receipt and replay retention policy." },
    { name: "updateWebhookRetentionPolicy", access: "fleet:admin", method: "PATCH", path: "/webhooks/retention", params: { terminalReceiptDays: body(), replayWindowDays: body(), dedupeRetentionDays: body(), sweepBatchSize: body(), expectedRevision: body() }, summary: "Update webhook retention policy with revision guard. [admin]" },

    // ── System ──────────────────────────────────────────────────────────
    { name: "getLogConfig", access: "authed", method: "GET", path: "/system/log-config", summary: "Log tail availability." },
    { name: "getWorkerCount", access: "authed", method: "GET", path: "/system/workers", summary: "Live worker count." },
];

const OPERATIONS_BY_NAME = new Map(OPERATIONS.map((op) => [op.name, op]));

export function getOperation(name) {
    return OPERATIONS_BY_NAME.get(name) || null;
}

/**
 * Build the HTTP request for an operation from an rpc-shaped params object
 * (the exact shapes the legacy /api/rpc dispatcher accepts).
 *
 * @returns {{ method: string, path: string, query: URLSearchParams, body: object|null }}
 */
export function buildOperationRequest(name, params = {}) {
    const op = getOperation(name);
    if (!op) throw new Error(`Unknown API operation: ${name}`);
    const safeParams = params && typeof params === "object" ? params : {};

    let resolvedPath = op.path;
    const queryParams = new URLSearchParams();
    let bodyPayload = null;

    for (const [key, spec] of Object.entries(op.params || {})) {
        const value = safeParams[key];
        if (spec.in === "path") {
            const raw = value == null ? "" : String(value);
            if (!raw) throw new Error(`API operation ${name} requires param '${key}'`);
            resolvedPath = resolvedPath.replace(`:${spec.name || key}`, encodeURIComponent(raw));
        } else if (spec.in === "query") {
            if (value === undefined || value === null) continue;
            queryParams.set(key, spec.type === "json" ? JSON.stringify(value) : spec.strict ? strictQueryText(value) : String(value));
        } else {
            if (value === undefined) continue;
            if (!bodyPayload) bodyPayload = {};
            bodyPayload[key] = value;
        }
    }
    if (op.strictBody) {
        const declared = new Set(Object.keys(op.params || {}));
        for (const [key, value] of Object.entries(safeParams)) {
            if (declared.has(key) || value === undefined) continue;
            if (!bodyPayload) bodyPayload = {};
            bodyPayload[key] = value;
        }
    }
    if (op.strictQuery) {
        const declared = new Set(Object.keys(op.params || {}));
        for (const [key, value] of Object.entries(safeParams)) {
            if (declared.has(key) || value === undefined) continue;
            queryParams.set(key, String(value));
        }
    }

    if (resolvedPath.includes("/:")) {
        throw new Error(`API operation ${name} is missing required path params (${op.path})`);
    }
    return { method: op.method, path: `${API_PREFIX}${resolvedPath}`, query: queryParams, body: bodyPayload };
}

/**
 * A strict string query param (an id, `query("string", { strict: true })`)
 * is carried only as one string, both when a client builds the request and
 * when the server reads it. Anything else (a number, a list such as a
 * repeated param, an object) becomes the empty string, which is never an id:
 * the operation then refuses it (400) after its access gate, instead of
 * reading an id coerced from it. A list is never joined into an id. The
 * exact invalid value is not kept; only that it is invalid.
 */
function strictQueryText(value) {
    return typeof value === "string" ? value : "";
}

const STRICT_POSITIVE_INT_RE = /^[1-9][0-9]{0,15}$/;

/** Coerce a query-string value per the declared param type (server side); `strict` as for strictQueryText. */
export function coerceQueryValue(value, type, { strict = false, strictInt = false } = {}) {
    if (value === undefined || value === null) return undefined;
    if (type === "number") {
        if (strictInt) {
            if (typeof value !== "string" || !STRICT_POSITIVE_INT_RE.test(value)) {
                throw Object.assign(new Error("Query parameter must be a positive decimal integer."), { code: "INVALID_INPUT", status: 400 });
            }
            const parsed = Number(value);
            if (!Number.isSafeInteger(parsed) || parsed < 1) {
                throw Object.assign(new Error("Query parameter must be a positive decimal integer."), { code: "INVALID_INPUT", status: 400 });
            }
            return parsed;
        }
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : undefined;
    }
    if (type === "boolean") return value === "true" || value === true;
    if (type === "json") {
        try {
            return JSON.parse(String(value));
        } catch {
            throw Object.assign(new Error("Malformed JSON query parameter"), { code: "INVALID_REQUEST" });
        }
    }
    return strict ? strictQueryText(value) : String(value);
}

/** Path for the raw (streaming) artifact download route. */
export function artifactDownloadPath(sessionId, filename) {
    return `${API_PREFIX}/sessions/${encodeURIComponent(String(sessionId || ""))}/artifacts/${encodeURIComponent(String(filename || ""))}/download`;
}

export class ApiError extends Error {
    constructor(message, { code = "INTERNAL_ERROR", status = 500, candidates = undefined, etag = undefined, size = undefined, details = undefined, fix = undefined,
        sharing = undefined, identityId = undefined, identityLabel = undefined, retryable = undefined, retryAfterMs = undefined } = {}) {
        super(message);
        this.name = "ApiError";
        this.code = code;
        this.status = status;
        if (Array.isArray(candidates)) this.candidates = candidates;
        // Workspace files: a conflict's current etag (null: the file is gone)
        // and a too-large file's size.
        if (etag === null || typeof etag === "string") this.etag = etag;
        if (Number.isFinite(size)) this.size = size;
        // A refusal's details the server marked safe to show (a workflow command's field errors).
        if (details !== undefined && details !== null) this.details = details;
        // An identity selection failure's fixed fix text.
        if (typeof fix === "string" && fix) this.fix = fix;
        // A share refused by the session identity's policy: the typed decision and the identity it belongs to.
        if (sharing && typeof sharing === "object") {
            this.sharing = sharing;
            if (typeof identityId === "string") this.identityId = identityId;
            if (typeof identityLabel === "string") this.identityLabel = identityLabel;
        }
        // ToolsSandbox typed error advice preserved across HTTP.
        if (typeof retryable === "boolean") this.retryable = retryable;
        if (Number.isFinite(retryAfterMs)) this.retryAfterMs = retryAfterMs;
    }
}
